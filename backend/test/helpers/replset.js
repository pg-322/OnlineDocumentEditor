// Real MongoDB replica set for failover tests: N mongod processes (default 3, all voting, all data-bearing), nothing mocked.
// Each member keeps its port and data directory so it can be killed, paused (SIGSTOP) and restarted with its data.
const { spawn } = require("node:child_process")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const net = require("node:net")
const { MongoClient } = require(require.resolve("mongodb", { paths: [path.join(__dirname, "../..")] }))

const dead = (child) => !child || child.exitCode !== null || child.signalCode !== null // killed by a signal => exitCode is null
const portOpen = (port) => new Promise((resolve) => { const s = net.connect(port, "127.0.0.1", () => (s.destroy(), resolve(true))); s.on("error", () => resolve(false)) })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)) })
    s.on("error", reject)
  })

class ReplSet {
  constructor({ members = 3, name = "rs0", electionTimeoutMs } = {}) {
    this.name = name
    this.electionTimeoutMs = electionTimeoutMs
    this.n = members
    this.members = [] // { port, dir, child, paused }
    this.dirs = []
  }
  get ports() { return this.members.map((m) => m.port) }
  /** Connection string for the application (all members, replica set name). `extra` = query options. */
  uri(db = "ode_rs", extra = "") {
    return `mongodb://${this.ports.map((p) => "127.0.0.1:" + p).join(",")}/${db}?replicaSet=${this.name}${extra ? "&" + extra : ""}`
  }
  direct(i, opts = {}) {
    return new MongoClient(`mongodb://127.0.0.1:${this.members[i].port}/?directConnection=true`, { serverSelectionTimeoutMS: 3000, ...opts })
  }

  async spawnMember(i) {
    const m = this.members[i]
    m.child = spawn(process.env.MONGOD_BIN, ["--replSet", this.name, "--dbpath", m.dir, "--port", String(m.port), "--bind_ip", "127.0.0.1", "--nounixsocket", "--oplogSize", "64"], { stdio: ["ignore", "pipe", "pipe"] })
    m.paused = false
    m.log = m.log || []
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`mongod ${i} did not start`)), 30000)
      m.child.stdout.on("data", (b) => { const s = String(b); m.log.push(...s.split("\n").filter(Boolean)); if (/waiting for connections/i.test(s)) (clearTimeout(t), resolve()) })
      m.child.once("exit", (c) => reject(new Error(`mongod ${i} exited ${c}`)))
    })
    m.child.removeAllListeners("exit")
  }

  /** Start all members, initiate the replica set and wait for exactly one primary and N-1 secondaries. */
  async start() {
    for (let i = 0; i < this.n; i++) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ode-rs${i}-`))
      this.dirs.push(dir)
      this.members.push({ port: await freePort(), dir, child: null, paused: false })
    }
    await Promise.all(this.members.map((_, i) => this.spawnMember(i)))
    const c = this.direct(0)
    await c.connect()
    this.initiatedAt = Date.now()
    this.config = { _id: this.name, members: this.members.map((m, i) => ({ _id: i, host: `127.0.0.1:${m.port}`, priority: i === 0 ? 2 : 1 })) }
    await c.db("admin").command({ replSetInitiate: this.config })
    await c.close()
    await this.waitForPrimary(30000)
    this.electionMs = Date.now() - this.initiatedAt
    await this.waitForSecondaries(30000)
    if (this.electionTimeoutMs) await this.setElectionTimeout(this.electionTimeoutMs)
    return this
  }

  /** Per-member state via directConnection hello (null for unreachable members). */
  async states() {
    return Promise.all(this.members.map(async (m, i) => {
      if (dead(m.child) || m.paused) return null
      const c = this.direct(i, { serverSelectionTimeoutMS: 1500 })
      try { await c.connect(); const h = await c.db("admin").command({ hello: 1 }); return { i, primary: !!h.isWritablePrimary, secondary: !!h.secondary } } catch { return null } finally { await c.close().catch(() => {}) }
    }))
  }
  async primaryIndex() { const s = (await this.states()).filter((x) => x && x.primary); return s.length === 1 ? s[0].i : -1 }
  async waitForPrimary(ms = 30000, not = -1) {
    const end = Date.now() + ms
    while (Date.now() < end) { const p = await this.primaryIndex(); if (p >= 0 && p !== not) return p; await sleep(100) }
    throw new Error("no primary elected in time")
  }
  async waitForSecondaries(ms = 30000, count = this.n - 1) {
    const end = Date.now() + ms
    while (Date.now() < end) { if ((await this.states()).filter((x) => x && x.secondary).length >= count) return; await sleep(150) }
    throw new Error("secondaries did not become available")
  }

  /** Ask the primary to step down (replSetStepDown). Returns { from, to, electionMs } (time until a different primary accepts writes). */
  async stepDown() {
    const from = await this.primaryIndex()
    const c = this.direct(from)
    await c.connect()
    const t0 = Date.now()
    await c.db("admin").command({ replSetStepDown: 30, secondaryCatchUpPeriodSecs: 10 }).catch(() => {}) // the connection is closed by the server
    await c.close().catch(() => {})
    const to = await this.waitForPrimary(30000, from)
    return { from, to, t0, electionMs: Date.now() - t0 }
  }
  /** Record which member is primary every `ms` until stop(); returns the timeline and the longest span without a primary. */
  sample(ms = 200) {
    const timeline = []
    let running = true
    const loop = (async () => { while (running) { const t = Date.now(); const s = await this.states(); const prim = s.filter((x) => x && x.primary).map((x) => x.i); timeline.push({ t, primary: prim.length === 1 ? prim[0] : -1 }); await sleep(ms) } })()
    return { async stop() { running = false; await loop; return timeline } }
  }
  static noPrimarySpans(timeline) {
    const spans = []; let start = null
    for (const p of timeline) { if (p.primary === -1 && start === null) start = p.t; if (p.primary !== -1 && start !== null) { spans.push({ from: start, to: p.t, ms: p.t - start }); start = null } }
    if (start !== null) spans.push({ from: start, to: timeline.at(-1).t, ms: timeline.at(-1).t - start })
    return spans
  }
  /** mongod's own election counters (serverStatus().electionMetrics) for member i. */
  async electionMetrics(i) {
    const c = this.direct(i); await c.connect()
    try { return (await c.db("admin").command({ serverStatus: 1 })).electionMetrics || {} } finally { await c.close() }
  }
  async electionMetricsAll() { const out = {}; for (let k = 0; k < this.n; k++) { if (!dead(this.members[k].child) && !this.members[k].paused) out[k] = await this.electionMetrics(k) } return out }
  /** Replica set state transitions mongod logged for member i: [{ oldState, newState }]. */
  stateTransitions(i) {
    const out = []
    for (const l of this.members[i].log || []) { try { const j = JSON.parse(l); if (j.id === 21358 && j.attr) out.push({ oldState: j.attr.oldState, newState: j.attr.newState }) } catch {} }
    return out
  }
  logLines(i, re) { return (this.members[i].log || []).filter((l) => re.test(l)) }

  /** replSetReconfig of settings.electionTimeoutMillis (applied after the first election so the set comes up quickly). */
  async setElectionTimeout(ms) {
    const p = await this.primaryIndex()
    const c = this.direct(p); await c.connect()
    const conf = (await c.db("admin").command({ replSetGetConfig: 1 })).config
    conf.version += 1
    conf.settings.electionTimeoutMillis = ms
    await c.db("admin").command({ replSetReconfig: conf })
    await c.close()
  }
  /** Force an immediate election in favour of member i (replSetStepUp). */
  async stepUp(i, timeoutMs = 60000) {
    const end = Date.now() + timeoutMs
    for (;;) {
      const c = this.direct(i, { serverSelectionTimeoutMS: 5000 })
      try {
        await c.connect()
        await c.db("admin").command({ replSetStepUp: 1 })
        break
      } catch (e) {
        // restarted members need a moment to see each other; "Election failed" (code 125) / not yet a secondary are retried
        if (Date.now() > end || !/Election failed|NotYetInitialized|not.*secondary|NotWritablePrimary|ECONN|selection/i.test(String(e.message))) throw e
        await sleep(500)
      } finally { await c.close().catch(() => {}) }
    }
    return this.waitForPrimary(30000)
  }
  async kill(i, signal = "SIGKILL") {
    const m = this.members[i]
    if (dead(m.child)) return null
    if (m.paused) { m.child.kill("SIGCONT"); m.paused = false }
    const pid = m.child.pid
    const done = new Promise((r) => m.child.once("exit", (code, sig) => r({ code, sig })))
    const t0 = Date.now()
    m.child.kill(signal)
    const exit = await done
    const procGone = !fs.existsSync(`/proc/${pid}`)
    const portClosed = !(await portOpen(m.port))
    const ev = { member: i, pid, signalSent: signal, exitCode: exit.code, exitSignal: exit.sig, waitedMs: Date.now() - t0, procGone, portClosed }
    this.killEvidence = (this.killEvidence || []).concat(ev)
    return ev
  }
  async restart(i) { await this.kill(i); await this.spawnMember(i) }
  pause(i) { this.members[i].child.kill("SIGSTOP"); this.members[i].paused = true }
  resume(i) { this.members[i].child.kill("SIGCONT"); this.members[i].paused = false }

  async stop() {
    for (const m of this.members) { try { if (!dead(m.child)) { if (m.paused) m.child.kill("SIGCONT"); m.child.kill("SIGKILL") } } catch {} }
    await sleep(300)
    for (const d of this.dirs) fs.rmSync(d, { recursive: true, force: true })
  }
}

module.exports = { ReplSet, sleep }
