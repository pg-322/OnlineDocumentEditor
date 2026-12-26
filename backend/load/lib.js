// B3 load-test library: boots the REAL topology (3 backends, Redis 1+2+3 Sentinels, 3-member MongoDB replica set), drives
// real Socket.IO + REST traffic, samples real process resources and verifies durability afterwards. Nothing is mocked.
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
process.env.JWT_SECRET = process.env.JWT_SECRET || "cluster-test-secret"
const T = path.join(__dirname, "../test/helpers")
const { Cluster, sleep } = require(T + "/cluster")
const { ReplSet } = require(T + "/replset")
const { RedisSentinel } = require(T + "/redisSentinel")
const { YClient } = require(T + "/harness")

class Hist {
  constructor() { this.v = []; this.err = 0 }
  add(ms) { this.v.push(ms) }
  pct(p) { if (!this.v.length) return null; const s = [...this.v].sort((a, b) => a - b); return +s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)].toFixed(1) }
  summary() { return { n: this.v.length, p50: this.pct(50), p95: this.pct(95), p99: this.pct(99), max: this.v.length ? +Math.max(...this.v).toFixed(1) : null } }
}

const HZ = 100
function cpuTicks(pid) { try { const f = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" "); return +f[11] + +f[12] } catch { return null } }
function rssMb(pid) { try { return +(fs.readFileSync(`/proc/${pid}/status`, "utf8").match(/VmRSS:\s+(\d+)/)[1] / 1024).toFixed(1) } catch { return null } }
function fdCount(pid) { try { return fs.readdirSync(`/proc/${pid}/fd`).length } catch { return null } }

async function boot(cfg = {}) {
  const rs = new RedisSentinel({ downAfterMs: cfg.downAfterMs || 1000, failoverTimeoutMs: cfg.failoverTimeoutMs || 4000 })
  const mongo = new ReplSet({ members: 3 })
  const cl = new Cluster()
  await rs.start(); await mongo.start()
  cl.useMongoUri(mongo.uri("ode_b3_" + Date.now()))
  await cl.connectModels()
  const big = String(1e9)
  // Rate limiters are raised so the load measures the backend, not the limiter. This changes behaviour under test and is recorded in every report.
  const limits = {
    RATE_LIMIT_GLOBAL: big, RATE_LIMIT_AUTH: big, RATE_LIMIT_CREATE: big, RATE_LIMIT_SHARE: big, RATE_LIMIT_EXPORT: big, RATE_LIMIT_WRITE: big,
    SOCKET_CONNECT_BURST: big, SOCKET_CONNECT_PER_SEC: big, SOCKET_UPDATE_BURST: big, SOCKET_UPDATE_PER_SEC: big,
    ...(cfg.keepSocketLimits ? { SOCKET_UPDATE_BURST: "200", SOCKET_UPDATE_PER_SEC: "60" } : {}),
  }
  const eld = cfg.eld ? { NODE_OPTIONS: `--require=${path.join(__dirname, "eld-hook.js")}`, ODE_ELD_FILE: `/tmp/ode-eld-${process.pid}` } : {}
  const env = { REDIS_URL: "", LOG_LEVEL: "warn", ...limits, ...eld, ...rs.env(), ...(cfg.env || {}) }
  const n = cfg.backends || 3
  for (let i = 0; i < n; i++) await cl.startInstance(i, { ...env, ...(i === 0 && cfg.freeze ? { ODE_FREEZE: "1" } : {}) })
  return { rs, mongo, cl, env, limits, n }
}
async function shutdown(inf) { await inf.cl.stop().catch(() => {}); await inf.rs.stop().catch(() => {}); await inf.mongo.stop().catch(() => {}) }

class Sampler {
  constructor(inf, every = 5000) { this.inf = inf; this.every = every; this.rows = []; this.prev = {}; this.t = null }
  start() { this.t0 = Date.now(); this.t = setInterval(() => this.tick().catch(() => {}), this.every); return this }
  async stop() { clearInterval(this.t); await this.tick().catch(() => {}) }
  async tick() {
    const { cl, rs, mongo } = this.inf; const now = Date.now(); const row = { t: Math.round((now - this.t0) / 1000), be: [] }
    for (let i = 0; i < this.inf.n; i++) {
      const pid = cl.instances[i] && cl.instances[i].child && cl.instances[i].child.pid; if (!pid) { row.be.push(null); continue }
      const tk = cpuTicks(pid); const p = this.prev[i]; let cpu = null
      if (tk != null && p) cpu = +(((tk - p.tk) / HZ) / ((now - p.now) / 1000) * 100).toFixed(1)
      if (tk != null) this.prev[i] = { tk, now }
      let m = {}; try { const r = await fetch(cl.url(i) + "/metrics", { signal: AbortSignal.timeout(2000) }); m = await r.json() } catch {}
      const c = m.counters || {}, ga = m.gauges || {}
      row.be.push({ cpu, rssMb: rssMb(pid), fds: fdCount(pid), rooms: ga.collab_active_rooms, http5xx: c.http_5xx_total || 0, fenceLost: c.collab_fence_lost_total || 0, persistFail: c.collab_persist_failures_total || 0, redisUp: ga.redis_up, redisReconn: c.redis_reconnects_total || 0, sockRL: c.socket_rate_limited_total || 0, lockWait: (m.histograms || {}).lock_wait_ms })
    }
    row.redis = []
    for (let i = 0; i < rs.nodes.length; i++) {
      const pid = rs.nodes[i].child && rs.nodes[i].child.pid; const tk = pid && cpuTicks(pid); const k = "r" + i; const p = this.prev[k]; let cpu = null
      if (tk != null && p) cpu = +(((tk - p.tk) / HZ) / ((now - p.now) / 1000) * 100).toFixed(1)
      if (tk != null) this.prev[k] = { tk, now }
      let used = null, clients = null, keys = null, role = null
      try { const info = String(await rs.cmd(i, ["INFO"])); used = +(info.match(/used_memory:(\d+)/) || [])[1] / 1048576; clients = +(info.match(/connected_clients:(\d+)/) || [])[1]; role = (info.match(/role:(\w+)/) || [])[1]; const ks = info.match(/db0:keys=(\d+)/); keys = ks ? +ks[1] : 0 } catch {}
      row.redis.push({ role, cpu, rssMb: pid ? rssMb(pid) : null, usedMb: used != null ? +used.toFixed(1) : null, clients, keys })
    }
    row.mongo = []
    for (let i = 0; i < mongo.members.length; i++) {
      const pid = mongo.members[i].child && mongo.members[i].child.pid; const tk = pid && cpuTicks(pid); const k = "m" + i; const p = this.prev[k]; let cpu = null
      if (tk != null && p) cpu = +(((tk - p.tk) / HZ) / ((now - p.now) / 1000) * 100).toFixed(1)
      if (tk != null) this.prev[k] = { tk, now }
      row.mongo.push({ cpu, rssMb: pid ? rssMb(pid) : null })
    }
    try { const ss = await cl.mongoose.connection.db.admin().serverStatus(); row.mongoConn = ss.connections && ss.connections.current } catch {}
    row.loadavg = os.loadavg()[0]
    // event-loop delay of the LOAD GENERATOR itself (so a saturated generator is visible rather than silently inflating latency)
    row.genLagMs = this.lag || 0
    this.rows.push(row)
  }
}
function lagMonitor(s) { let last = Date.now(); const t = setInterval(() => { const n = Date.now(); s.lag = Math.max(0, n - last - 100); last = n }, 100); return () => clearInterval(t) }

// ---- Workload: collaborative editing with unique markers -------------------------------------------------------------
// users are spread over `docs` documents (users/docs editors each) and round-robined over the backends. Each editor
// appends a unique marker at `rate` edits/s. ack latency is measured per edit; sync delay = send -> visible in a peer on ANOTHER backend.
class Editing {
  constructor(inf, o) { this.inf = inf; this.o = o; this.ack = new Hist(); this.sync = new Hist(); this.acked = new Map(); this.sent = 0; this.ok = 0; this.fail = 0; this.failCodes = {}; this.reconnects = 0; this.noAck = 0; this.okAt = []; this.failAt = []; this.recoveries = []; this.recoveryFailed = 0; this.docs = []; this.clients = []; this.stopped = false; this.pending = new Map(); this.markers = new Set() }
  async setup() {
    const { cl } = this.inf; const { users, docs } = this.o
    const per = Math.max(1, Math.round(users / docs)); this.per = per
    for (let d = 0; d < docs; d++) {
      const owner = await cl.newUser(`own${d}`); const eds = []
      for (let e = 0; e < per; e++) eds.push(await cl.newUser(`ed${d}_${e}`))
      const doc = await cl.M.Document.create({ title: "load " + d, owner: owner._id, content: { ops: [{ insert: "start\n" }] }, collaborators: eds.map((u) => ({ userId: u._id, role: "editor" })) })
      this.docs.push({ id: String(doc._id), owner, eds, ackedMarkers: [], clients: [] })
    }
    let k = 0
    for (const d of this.docs) for (const u of d.eds) {
      const be = k++ % this.inf.n
      const c = await YClient.open(cl.socketsFor(be), u, d.id); c.be = be; c.u = u; c.doc = d; c.tag = `${d.id.slice(-4)}u${k}`; c.seq = 0; c.unacked = []; c.stuck = false
      c.ydoc.on("update", (_u, origin) => { if (origin === "remote") this.onRemote(c) })
      d.clients.push(c); this.clients.push(c)
    }
  }
  onRemote(c) { // a peer on another backend sees our markers
    const txt = c.text()
    for (const [m, p] of this.pending) if (p.doc === c.doc && p.be !== c.be && !p.seen.has(c) && txt.includes(m)) { p.seen.add(c); if (!p.done) { p.done = true; this.sync.add(performance.now() - p.t0) } }
  }
  async edit(c) {
    const m = `[${c.tag}.${c.seq++}]`; const t0 = performance.now()
    this.pending.set(m, { doc: c.doc, be: c.be, t0, seen: new Set() }); this.sent++
    const before = c.results.length
    c.insert(c.ytext.length, m)
    let r = null
    try {
      await Promise.race([c.settled(), sleep(this.o.ackTimeoutMs || 8000).then(() => { throw new Error("noack") })])
      r = c.results[c.results.length - 1]
    } catch { this.noAck++; c.unacked.push(m); c.stuck = true; setTimeout(() => this.pending.delete(m), 15000).unref(); return }
    if (c.results.length > before && r && r.ok) { this.ok++; this.okAt.push(Date.now()); this.ack.add(performance.now() - t0); c.doc.ackedMarkers.push(m) }
    else { this.fail++; this.failAt.push(Date.now()); const code = (r && r.code) || "none"; this.failCodes[code] = (this.failCodes[code] || 0) + 1; c.unacked.push(m); c.stuck = true }
    setTimeout(() => this.pending.delete(m), 15000).unref()
  }
  // Recovery as a real client does it: (re)connect, join, yjs-sync (which re-sends everything the server has not stored). Edits that were
  // NOT acknowledged only become "acknowledged" once a later sync completes ok; they are never counted before that.
  async recover(c) {
    const t0 = Date.now(); const n = this.inf.n; let tries = 0
    while (!this.stopped || tries === 0) {
      if (Date.now() - t0 > (this.o.recoverMs || 120000)) { this.recoveryFailed++; return false }
      tries++
      try {
        if (!c.s.connected) {
          const be = (c.be + (tries > 1 ? 1 : 0)) % n
          const s = await Promise.race([this.inf.cl.socketsFor(be).client(c.u), sleep(5000).then(() => { throw new Error("connect timeout") })])
          try { c.s.disconnect() } catch {}
          c.s = s; c.be = be; c.wire()
        }
        c.inflight = new Set(); c.live = false
        const j = await Promise.race([c.join(), sleep(8000).then(() => { throw new Error("join timeout") })])
        if (!j.ok) throw new Error("join " + j.code)
        const before = c.results.length
        const sy = await Promise.race([c.sync(), sleep(10000).then(() => { throw new Error("sync timeout") })])
        if (!sy.ok) throw new Error("sync " + sy.code)
        await Promise.race([c.settled(), sleep(10000).then(() => { throw new Error("settle timeout") })])
        if (c.results.slice(before).every((x) => x.ok)) { for (const m of c.unacked) c.doc.ackedMarkers.push(m); c.unacked = []; c.stuck = false; this.recoveries.push(Date.now() - t0); return true }
      } catch { try { c.s.disconnect() } catch {} }
      await sleep(400)
    }
    return false
  }
  async editor(c) {
    const gap = 1000 / this.o.rate
    while (!this.stopped) {
      if (c.stuck || !c.s.connected) { await this.recover(c); if (this.stopped) break }
      const t = performance.now(); await this.edit(c)
      if (this.o.reconnectEvery && Math.random() < 1 / (this.o.reconnectEvery * this.o.rate)) await this.reconnect(c)
      const d = gap - (performance.now() - t); if (d > 0) await sleep(d * (0.5 + Math.random()))
    }
  }
  // network loss: drop the socket, edit locally while offline, reconnect and sync. Offline edits are NOT acked until sync (so they are counted only once acked).
  async reconnect(c) {
    c.live = false; c.s.disconnect(); this.reconnects++
    const off = `[${c.tag}.off${c.seq++}]`; c.insert(c.ytext.length, off); c.unacked.push(off); c.stuck = true
    await sleep(200 + Math.random() * 300)
    await this.recover(c)
  }
  run() { this.runs = this.clients.map((c) => this.editor(c)) }
  async finish() { this.stopped = true; await Promise.all(this.runs) }
  // After load: every client converged AND a fresh client on a DIFFERENT backend (reading the durable log) holds every acknowledged marker exactly once.
  async verify() {
    const out = { docs: this.docs.length, missingAcked: 0, duplicated: 0, diverged: 0, checkedMarkers: 0 }
    await sleep(1500)
    for (const d of this.docs) {
      for (const c of d.clients) { if (!c.live) await c.sync().catch(() => {}); await c.settled() }
      await sleep(300)
      const texts = new Set(d.clients.map((c) => c.text()))
      if (texts.size !== 1) { // allow short extra settle
        await sleep(1500); const t2 = new Set(d.clients.map((c) => c.text())); if (t2.size !== 1) out.diverged++
      }
      const f = await YClient.open(this.inf.cl.socketsFor((d.clients[0].be + 1) % this.inf.n), d.owner, d.id)
      const txt = f.text()
      for (const m of d.ackedMarkers) { out.checkedMarkers++; const n = txt.split(m).length - 1; if (n === 0) out.missingAcked++; else if (n > 1) out.duplicated++ }
      f.close()
    }
    return out
  }
  close() { for (const c of this.clients) { try { c.close() } catch {} } }
}

// ---- Workload: REST (create/rename/duplicate docs, versions + restore, comments, sharing/permissions) --------------------
class Rest {
  constructor(inf, o) { this.inf = inf; this.o = o; this.h = {}; this.status = {}; this.n = 0; this.stopped = false; this.unauthorizedWrites = 0; this.restoreOk = 0 }
  rec(op, ms, st, expect) { (this.h[op] = this.h[op] || new Hist()).add(ms); const k = op + ":" + st; this.status[k] = (this.status[k] || 0) + 1; this.n++; if (!(expect || [200, 201]).includes(st)) this.h[op].err++ }
  async call(api, op, m, p, b, expect) { const t = performance.now(); let r; try { r = await api(m, p, b) } catch { r = { status: 0 } } this.rec(op, performance.now() - t, r.status, expect); return r }
  async setup() {
    const { cl } = this.inf; this.actors = []
    this.outsider = await cl.newUser("outsider")
    for (let i = 0; i < this.o.users; i++) { const u = await cl.newUser("rest" + i); const be = i % this.inf.n; this.actors.push({ u, be, api: cl.api(be, u), out: cl.api((be + 1) % this.inf.n, this.outsider) }) }
  }
  async actor(a) {
    const gap = 1000 / this.o.rate
    const doc = (await this.call(a.api, "doc.create", "POST", "/documents", { title: "rest " + a.u.name })).body
    const id = doc && (doc._id || doc.id); let vn = 0
    while (!this.stopped && id) {
      const t = performance.now()
      const r = Math.random()
      if (r < 0.2) await this.call(a.api, "doc.rename", "PUT", `/documents/${id}`, { title: "t" + Math.random().toString(36).slice(2, 6) })
      else if (r < 0.35) await this.call(a.api, "doc.list", "GET", "/documents")
      else if (r < 0.5) { const v = await this.call(a.api, "version.create", "POST", `/documents/${id}/versions`, { name: "v" + vn }); if (v.status === 201) vn = v.body.versionNumber }
      else if (r < 0.6 && vn) { const x = await this.call(a.api, "version.restore", "POST", `/documents/${id}/versions/${vn}/restore`); if (x.status === 201) this.restoreOk++ }
      else if (r < 0.75) await this.call(a.api, "comment.create", "POST", "/comments", { documentId: id, text: "hello " + this.n, position: { index: 0, length: 1 } })
      else if (r < 0.85) await this.call(a.api, "version.list", "GET", `/documents/${id}/versions`)
      else { // permissions: an outsider must be refused on EVERY write path (any success is an unauthorized write)
        const rr = await this.call(a.out, "authz.outsider.rename", "PUT", `/documents/${id}`, { title: "hijack" }, [403, 404])
        if (rr.status >= 200 && rr.status < 300) this.unauthorizedWrites++
        const rc = await this.call(a.out, "authz.outsider.comment", "POST", "/comments", { documentId: id, text: "x", position: { index: 0, length: 1 } }, [403, 404])
        if (rc.status >= 200 && rc.status < 300) this.unauthorizedWrites++
        const rv = await this.call(a.out, "authz.outsider.restore", "POST", `/documents/${id}/versions/1/restore`, undefined, [403, 404])
        if (rv.status >= 200 && rv.status < 300) this.unauthorizedWrites++
      }
      const d = gap - (performance.now() - t); if (d > 0) await sleep(d * (0.5 + Math.random()))
    }
  }
  run() { this.runs = this.actors.map((a) => this.actor(a)) }
  async finish() { this.stopped = true; await Promise.all(this.runs) }
  summary() { const o = {}; for (const [k, h] of Object.entries(this.h)) o[k] = { ...h.summary(), unexpected: h.err }; return o }
}

function allHist(r) { const h = new Hist(); for (const [k, x] of Object.entries(r.h)) if (!/^authz/.test(k)) for (const v of x.v) h.add(v); return h }

module.exports = { boot, shutdown, Sampler, lagMonitor, Editing, Rest, Hist, allHist, sleep, YClient }
