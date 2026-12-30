#!/usr/bin/env node
// Phase 6 HA failover test against the Compose HA overlay (real containers; SUBSTITUTE images in the sandbox). Continuous acknowledged writes through the lb
// while the Redis primary and then the MongoDB primary are KILLED (docker kill). Asserts: writes resume, /ready recovers on both backends, every
// ACKNOWLEDGED write is present exactly once afterwards, the killed nodes rejoin as replicas/secondaries, PDF export still works.
// Env: STACK_API (lb), COMPOSE_FILE (the 4 HA files), REDIS_PASSWORD, REDIS_SENTINEL_PASSWORD, MONGO_ROOT_PASSWORD.
const path = require("node:path"), { execSync, execFileSync } = require("node:child_process")
const bd = path.join(__dirname, "../backend"); const req = (m) => require(require.resolve(m, { paths: [bd] }))
const { io: connect } = req("socket.io-client"), Y = req("yjs"); const API = process.env.STACK_API, E = process.env
let pass = 0, fail = 0; const check = (n, ok, x = "") => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}${x ? "  " + x : ""}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const until = async (f, ms = 60000) => { const e = Date.now() + ms; while (Date.now() < e) { try { if (await f()) return true } catch (_) {} await sleep(300) } return false }
const NODE = process.env.NODE_BIN || "/opt/node22/bin/node" // SUBSTITUTE images keep node here; on the shipped images run with NODE_BIN=node
const sh = (c) => execSync(c, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
const http = async (m, p, { t, body, raw } = {}) => { const r = await fetch(API + p, { method: m, headers: { "Content-Type": "application/json", ...(t ? { Authorization: "Bearer " + t } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000) }).catch((e) => ({ status: 0, text: async () => String(e), arrayBuffer: async () => new ArrayBuffer(0), headers: new Map() })); if (raw) return { status: r.status, buf: Buffer.from(await r.arrayBuffer()) }; const x = await r.text(); let j = null; try { j = JSON.parse(x) } catch (_) {} return { status: r.status, json: j } }
const ack = (s, ev, p, ms = 8000) => new Promise((res) => s.timeout(ms).emit(ev, p, (e, r) => res(e ? { ok: false, code: "timeout" } : r)))
const readyBackends = () => ["backend1", "backend2"].every((b) => { try { return sh(`docker compose exec -T ${b} ${NODE} -e "fetch('http://127.0.0.1:3000/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" ; echo $?`).endsWith("0") } catch (_) { return false } })
const sentMaster = () => { for (const s of ["sentinel1", "sentinel2", "sentinel3"]) { try { const o = sh(`docker compose exec -T ${s} redis-cli -p 26379 -a ${E.REDIS_SENTINEL_PASSWORD} --no-auth-warning SENTINEL get-master-addr-by-name mymaster`).split("\n")[0]; if (o) return o } catch (_) {} } return null }
const mongoPrimaryNode = () => { for (const m of ["mongo1", "mongo2", "mongo3"]) { try { const o = sh(`docker compose exec -T ${m} ${NODE} -e "const {MongoClient}=require('/app/node_modules/mongodb');MongoClient.connect('mongodb://root:${E.MONGO_ROOT_PASSWORD}@127.0.0.1:27017/?directConnection=true&authSource=admin',{serverSelectionTimeoutMS:4000}).then(async c=>{const s=await c.db('admin').command({replSetGetStatus:1});console.log(JSON.stringify(s.members.map(x=>[x.name.split(':')[0],x.stateStr])));process.exit(0)}).catch(()=>process.exit(1))"`); return JSON.parse(o) } catch (_) {} } return null }
const mongoPrimaryShell = () => { for (const m of ["mongo1", "mongo2", "mongo3"]) { try { const o = sh(`docker compose exec -T ${m} mongosh --quiet "mongodb://${E.MONGO_ROOT_USER || "root"}:${E.MONGO_ROOT_PASSWORD}@127.0.0.1:27017/?directConnection=true&authSource=admin" --eval "print(JSON.stringify(rs.status().members.map(x=>[x.name.split(':')[0],x.stateStr])))"`); return JSON.parse(o.split("\n").pop()) } catch (_) {} } return null }
const mongoPrimary = () => (process.env.MONGO_SHELL === "mongosh" ? mongoPrimaryShell() : mongoPrimaryNode())
class Peer { constructor(id, tok) { this.id = id; this.tok = tok; this.doc = new Y.Doc(); this.text = this.doc.getText("content"); this.acked = []; this.failed = 0 }
  async open() { this.s?.close(); this.s = connect(API, { transports: ["websocket"], auth: { token: this.tok }, reconnection: false }); await new Promise((res, rej) => { this.s.on("connect", res); this.s.on("connect_error", rej) })
    this.live = false; this.doc = new Y.Doc(); this.text = this.doc.getText("content"); const j = await ack(this.s, "join-document", { documentId: this.id }); this.epoch = j.restoreCount
    this.s.on("yjs-update", ({ epoch, update }) => { if (epoch === this.epoch) Y.applyUpdate(this.doc, new Uint8Array(update), "remote") })
    this.doc.on("update", (u, o) => { if (o !== "remote" && this.live) this.pend = ack(this.s, "yjs-update", { documentId: this.id, epoch: this.epoch, update: Buffer.from(u) }).then((r) => (this.last = r)) })
    const r = await ack(this.s, "yjs-sync", { documentId: this.id, epoch: this.epoch, stateVector: Buffer.from(Y.encodeStateVector(this.doc)) }); if (!r.ok) throw new Error("sync refused"); this.epoch = r.epoch; Y.applyUpdate(this.doc, new Uint8Array(r.update), "remote"); this.live = true }
  async write(tag) {
    if (!this.s || this.s.disconnected || !this.live) { try { await this.open() } catch (_) { this.failed++; this.live = false; return } }
    this.pend = null; this.last = null; this.doc.transact(() => this.text.insert(this.text.length, `[${tag}]`))
    if (!this.pend) { this.failed++; this.live = false; return } // no update was sent: NEVER count this as acknowledged
    await this.pend
    if (this.last && this.last.ok === true) this.acked.push(tag); else { this.failed++; this.live = false } } } // a failed write leaves un-delivered local state: force a fresh join+sync (as a reconnecting client does) so later updates never depend on a lost one
;(async () => {
  const seed = sh(`docker compose exec -T backend1 ${NODE} -e "
    const mongoose=require('mongoose'),jwt=require('jsonwebtoken');const User=require('/app/src/models/User');
    (async()=>{await mongoose.connect(process.env.MONGO_URI);const t=Math.random().toString(36).slice(2,7);const u=await User.create({name:'HA',email:'ha-'+t+'@x.test',googleId:'ha'+t});
    console.log(JSON.stringify({tok:jwt.sign({userId:String(u._id),email:u.email},process.env.JWT_SECRET)}));process.exit(0)})()"`)
  const tok = JSON.parse(seed.split("\n").pop()).tok
  check("HA stack ready before the test (both backends /ready, coordination via Sentinel)", await readyBackends())
  const cr = await http("POST", "/documents", { t: tok, body: { title: "HA failover " + Date.now() } }); const id = cr.json && (cr.json._id || cr.json.id); check("create document on the replica set", !!id)
  const w = new Peer(id, tok); await w.open(); let n = 0, stop = false; const log = {}
  const loop = (async () => { while (!stop) { n++; await w.write("w" + n); await sleep(150) } })()
  await sleep(4000); check("baseline: writes acknowledged", w.acked.length >= 10, "acked=" + w.acked.length)
  // ---- Redis primary killed
  const m0 = sentMaster(); const beforeR = w.acked.length; log.m0 = m0
  const rp = m0 && m0.split(/\s+/)[0]; check("Sentinel reports a Redis primary (the one that will be killed)", !!rp && /^redis[123]$/.test(rp), m0)
  execSync(`docker kill ode-${rp}-1`, { stdio: "pipe" }); const tKill = Date.now()
  const promoted = await until(() => { const m = sentMaster(); return m && !m.startsWith(rp) }, 90000); const tProm = Date.now() - tKill
  check("Sentinel promoted a replica after the primary was killed", promoted, `new primary=${sentMaster()} after ${(tProm / 1000).toFixed(1)}s`)
  check("backends become ready again on the new primary", await until(readyBackends, 90000))
  const resumed = await until(() => w.acked.length > beforeR + 5, 60000); check("acknowledged writes RESUME after Redis failover", resumed, `acked ${beforeR} -> ${w.acked.length}, unacked/failed during incident=${w.failed}`)
  execSync(`docker compose start ${rp}`, { stdio: "pipe" })
  check("old primary rejoins as a replica (Sentinel demotes it)", await until(() => sh(`docker compose exec -T ${rp} redis-cli -a ${E.REDIS_PASSWORD} --no-auth-warning INFO replication`).includes("role:slave"), 90000))
  // ---- Mongo primary killed
  const mp = mongoPrimary(); const primaryName = mp && mp.find((x) => x[1] === "PRIMARY")[0]; const beforeM = w.acked.length
  check("replica set has one PRIMARY and two SECONDARY", mp && mp.filter((x) => x[1] === "PRIMARY").length === 1 && mp.filter((x) => x[1] === "SECONDARY").length === 2, JSON.stringify(mp))
  execSync(`docker kill ode-${primaryName}-1`, { stdio: "pipe" }); const tk2 = Date.now()
  const elected = await until(() => { const m = mongoPrimary(); const p = m && m.find((x) => x[1] === "PRIMARY"); return p && p[0] !== primaryName }, 90000)
  check("a new MongoDB primary is elected after the primary was killed", elected, `after ${((Date.now() - tk2) / 1000).toFixed(1)}s`)
  check("backends ready again", await until(readyBackends, 90000))
  check("acknowledged writes RESUME after MongoDB failover", await until(() => w.acked.length > beforeM + 5, 90000), `acked ${beforeM} -> ${w.acked.length}`)
  execSync(`docker compose start ${primaryName}`, { stdio: "pipe" })
  check("killed MongoDB member rejoins the set", await until(() => { const m = mongoPrimary(); return m && m.length === 3 && m.every((x) => ["PRIMARY", "SECONDARY"].includes(x[1])) }, 120000), JSON.stringify(mongoPrimary()))
  await sleep(3000); stop = true; await loop; await w.pend
  // ---- durability: every acknowledged write present exactly once
  const r = new Peer(id, tok); await r.open(); const text = r.text.toString(); const miss = [], dup = []
  for (const t of w.acked) { const c = text.split(`[${t}]`).length - 1; if (c === 0) miss.push(t); if (c > 1) dup.push(t) }
  check(`all ${w.acked.length} ACKNOWLEDGED writes survived both failovers exactly once`, miss.length === 0 && dup.length === 0, `missing=${miss.length} duplicated=${dup.length} unacked-or-failed=${w.failed}`)
  const pd = await http("GET", `/export/${id}/pdf`, { t: tok, raw: true }); check("PDF export works after both failovers", pd.status === 200 && pd.buf.slice(0, 5).toString() === "%PDF-", "status=" + pd.status)
  console.log("info:", JSON.stringify(log)); console.log(`# pass ${pass}\n# fail ${fail}`); process.exit(fail ? 1 : 0)
})().catch((e) => { console.error("crashed", e); process.exit(2) })
