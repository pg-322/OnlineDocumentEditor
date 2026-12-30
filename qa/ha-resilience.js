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
// ---- Phase 6 HA resilience test (SUBSTITUTE images; real containers; NEVER deletes volumes): backend loss (docker kill + graceful stop), per-component restarts,
// full-stack graceful stop/start and full-stack SIGKILL ("power loss") + start. Every ACKNOWLEDGED write must be present exactly once afterwards.
const compose = (a) => execSync(`docker compose ${a}`, { stdio: "pipe", encoding: "utf8" })
const running = () => ["backend1", "backend2"].filter((b) => { try { sh(`docker compose exec -T ${b} ${NODE} -e 0`); return true } catch (_) { return false } })
const inB = (b, js) => sh(`docker compose exec -T ${b} ${NODE} -e "${js.replace(/"/g, '\\"')}"`)
const dbState = (id) => { const b = running()[0]; return JSON.parse(inB(b, `const m=require('mongoose');const D=require('/app/src/models/Document'),V=require('/app/src/models/Version'),C=require('/app/src/models/Comment');(async()=>{await m.connect(process.env.MONGO_URI);const d=await D.findById('${id}').lean();const v=(await V.find({documentId:d._id}).select('versionNumber').lean()).map(x=>x.versionNumber);const c=await C.countDocuments({documentId:d._id});console.log(JSON.stringify({owner:String(d.owner),collabs:(d.collaborators||[]).map(x=>[String(x.userId),x.role]),restore:d.restoreCount||0,fence:d.collabFence||0,head:d.collabHeadSeq||0,versions:v,comments:c}));process.exit(0)})()`).split("\n").pop()) }
const directStatus = (b, p, t) => { try { return +inB(b, `fetch('http://127.0.0.1:3000${p}',{headers:{Authorization:'Bearer ${t}'}}).then(r=>{console.log(r.status);process.exit(0)}).catch(()=>{console.log(0);process.exit(0)})`).split("\n").pop() } catch (_) { return -1 } }
const mkUser = (name) => JSON.parse(inB("backend1", `const m=require('mongoose'),jwt=require('jsonwebtoken');const U=require('/app/src/models/User');(async()=>{await m.connect(process.env.MONGO_URI);const t=Math.random().toString(36).slice(2,7);const u=await U.create({name:'${name}',email:'${name}-'+t+'@x.test',googleId:'${name}'+t});console.log(JSON.stringify({id:String(u._id),email:u.email,tok:jwt.sign({userId:String(u._id),email:u.email},process.env.JWT_SECRET)}));process.exit(0)})()`).split("\n").pop())
const mongoOk = () => { const m = mongoPrimary(); return m && m.length === 3 && m.filter((x) => x[1] === "PRIMARY").length === 1 && m.filter((x) => x[1] === "SECONDARY").length === 2 }
const fullyHealthy = async (ms = 240000) => until(async () => readyBackends() && mongoOk() && !!sentMaster(), ms)
;(async () => {
  const U1 = mkUser("own"), U2 = mkUser("edt"), U3 = mkUser("vic"), U4 = mkUser("new")
  check("HA stack healthy before the test", await fullyHealthy(60000))
  const cr = await http("POST", "/documents", { t: U1.tok, body: { title: "HA resilience " + Date.now() } }); const id = cr.json && (cr.json._id || cr.json.id); check("create document", !!id)
  const sh1 = await http("POST", `/documents/${id}/share`, { t: U1.tok, body: { email: U2.email, role: "editor" } }); check("share with editor", sh1.status < 300, "status=" + sh1.status)
  const A = new Peer(id, U1.tok), B = new Peer(id, U2.tok); await A.open(); await B.open()
  let n = 0, stop = false, opens = 0
  const origOpen = Peer.prototype.open; Peer.prototype.open = async function () { opens++; return origOpen.call(this) }
  // baseline revision + restore (epoch 1) BEFORE tracked writes so the restore does not erase tracked content
  await A.write("base"); const cp = await http("POST", `/documents/${id}/versions`, { t: U1.tok, body: { name: "cp1" } }); check("checkpoint created", cp.status < 300, "status=" + cp.status)
  await A.write("junk"); const rs = await http("POST", `/documents/${id}/versions/1/restore`, { t: U1.tok, body: {} }); check("restore to checkpoint (epoch bump)", rs.status < 300, "status=" + rs.status)
  await sleep(1500); A.acked = []; B.acked = []; await A.open(); await B.open()
  const cm = await http("POST", "/comments", { t: U1.tok, body: { documentId: id, text: "resilience comment", position: { index: 0, length: 0 } } }); check("comment created", cm.status < 300, "status=" + cm.status)
  const loop = (async () => { while (!stop) { n++; await Promise.all([A.write("a" + n), B.write("b" + n)]); await sleep(150) } })()
  const rate = async (label, ms = 60000) => { const b0 = A.acked.length + B.acked.length; const ok = await until(() => A.acked.length + B.acked.length > b0 + 6, ms); check(`acknowledged writes resume: ${label}`, ok, `acked ${b0} -> ${A.acked.length + B.acked.length}`); return ok }
  await sleep(4000); check("baseline acknowledged writes", A.acked.length + B.acked.length >= 10)
  const s0 = dbState(id); check("restore epoch is 1 and a checkpoint/comment exist", s0.restore === 1 && s0.versions.length >= 1 && s0.comments === 1, JSON.stringify(s0))
  let lastFence = s0.fence; const fenceOk = (label) => { const s = dbState(id); check(`fencing value monotonic (${label})`, s.fence >= lastFence, `${lastFence} -> ${s.fence}`); lastFence = s.fence; return s }

  // ===== backend loss: abrupt (docker kill) =====
  const o0 = opens; let t0 = Date.now(); sh("docker kill $(docker compose ps -q backend1)")
  const viaLb = await until(async () => (await http("GET", `/documents/${id}`, { t: U1.tok })).status === 200, 30000); check("lb serves REST from the surviving backend after docker kill backend1", viaLb, `${Date.now() - t0} ms`)
  await rate("after abrupt backend1 kill"); check("clients reconnected (new socket sessions opened)", opens > o0, `reopens=${opens - o0}`)
  const lo = await http("POST", "/auth/logout", { t: U3.tok }); check("session revocation (logout) while backend1 is down", lo.status < 300, "status=" + lo.status)
  check("revoked token refused by the surviving backend via lb", (await http("GET", "/documents", { t: U3.tok })).status === 401)
  compose("start backend1"); check("killed backend1 rejoins and is ready", await until(() => readyBackends(), 120000))
  check("revoked token ALSO refused by the restarted backend1 (DB-backed revocation)", directStatus("backend1", "/documents", U3.tok) === 401)
  const sc = await new Promise((res) => { const s = connect(API, { transports: ["websocket"], auth: { token: U3.tok }, reconnection: false }); s.on("connect", () => { s.close(); res("connected") }); s.on("connect_error", () => res("refused")) }); check("revoked token cannot open a socket", sc === "refused", sc)
  fenceOk("after abrupt backend kill")

  // ===== backend loss: graceful (docker stop = SIGTERM) =====
  const o1 = opens; compose("stop backend2"); check("lb serves REST with backend2 gracefully stopped", await until(async () => (await http("GET", `/documents/${id}`, { t: U1.tok })).status === 200, 30000))
  await rate("after graceful backend2 stop"); compose("start backend2"); check("backend2 rejoins and is ready", await until(() => readyBackends(), 120000)); fenceOk("after graceful backend stop")

  // ===== per-component restarts (graceful `docker restart`) =====
  const rp = (sentMaster() || "").split("\n")[0]; const replica = ["redis1", "redis2", "redis3"].find((r) => r !== rp.replace(/.*redis/, "redis")) || "redis3"
  const mp = mongoPrimary() || []; const mSec = (mp.find((x) => x[1] === "SECONDARY") || ["mongo2"])[0]
  for (const [label, svc] of [["MongoDB secondary", mSec], ["Redis primary", rp.replace(/.*redis/, "redis")], ["Redis replica", replica], ["Sentinel", "sentinel1"]]) {
    compose(`restart ${svc}`); check(`${label} (${svc}) restart: stack fully healthy again`, await fullyHealthy(180000)); await rate(`after ${label} restart`, 90000); fenceOk(label)
  }
  compose("restart backend1"); check("backend1 graceful restart: ready", await until(() => readyBackends(), 120000)); await rate("after backend1 restart"); fenceOk("backend restart")
  stop = true; await loop; await sleep(500)
  const verify = async (label) => { const r = new Peer(id, U1.tok); await r.open(); const text = r.text.toString(), miss = [], dup = []; const all = [...A.acked, ...B.acked]
    for (const t of all) { const c = text.split(`[${t}]`).length - 1; if (c === 0) miss.push(t); if (c > 1) dup.push(t) }
    const s = dbState(id); check(`${label}: ${all.length} ACKNOWLEDGED writes present exactly once`, miss.length === 0 && dup.length === 0, `missing=${miss.length} duplicated=${dup.length}`)
    check(`${label}: revisions unique, comment kept, restore epoch intact`, new Set(s.versions).size === s.versions.length && s.versions.length >= 1 && s.comments === 1 && s.restore === 1, JSON.stringify({ v: s.versions, c: s.comments, e: s.restore }))
    check(`${label}: owner and collaborators unchanged`, s.owner === U1.id && s.collabs.some((c) => c[0] === U2.id && c[1] === "editor") && s.collabs.length === 1, JSON.stringify(s)); return s }
  let snap = await verify("after backend loss + component restarts")

  // ===== full stack: graceful stop (no volume removal) =====
  for (const mode of ["graceful stop (SIGTERM)", "SIGKILL of every container (power-loss style)"]) {
    const before = dbState(id), accBefore = A.acked.length + B.acked.length; t0 = Date.now()
    if (mode.startsWith("graceful")) compose("stop"); else sh("docker kill $(docker compose ps -q) ; true")
    await sleep(3000); compose("start"); const healthy = await fullyHealthy(300000); check(`full stack after ${mode}: MongoDB 3 members healthy + Sentinel master + both backends ready`, healthy, `${Math.round((Date.now() - t0) / 1000)} s`)
    const after = dbState(id); check(`full stack after ${mode}: fence not lower than before, same epoch/owner`, after.fence >= before.fence && after.restore === before.restore && after.owner === before.owner, `fence ${before.fence} -> ${after.fence}`)
    A.s?.close(); B.s?.close(); A.live = B.live = false; stop = false
    const wr = new Peer(id, U1.tok); await wr.open(); await wr.write("post-" + mode.slice(0, 4) + n++); check(`collaboration resumes after ${mode}`, wr.acked.length === 1); A.acked.push(...wr.acked)
    snap = await verify(`after ${mode}`)
  }
  // stale-epoch write refused, session-bound access control and atomic ownership transfer still hold after the restarts
  const st = connect(API, { transports: ["websocket"], auth: { token: U2.tok }, reconnection: false }); await new Promise((r, j) => { st.on("connect", r); st.on("connect_error", j) }); const jn = await ack(st, "join-document", { documentId: id }); const stale = await ack(st, "yjs-update", { documentId: id, epoch: (jn.restoreCount || 0) - 1, update: Buffer.from(Y.encodeStateAsUpdate(new Y.Doc())) }); st.close()
  check("stale restore-epoch write is refused", stale && stale.ok !== true, JSON.stringify(stale))
  check("viewer-less access control: unrelated user cannot read the document", (await http("GET", `/documents/${id}`, { t: U4.tok })).status >= 400)
  const tr = await http("POST", `/documents/${id}/transfer-ownership`, { t: U1.tok, body: { userId: U2.id } }); const ds = dbState(id); check("ownership transfer after restarts is atomic (single owner = recipient)", tr.status < 300 && ds.owner === U2.id, `status=${tr.status} owner=${ds.owner === U2.id ? "recipient" : "other"}`)
  console.log(`# pass ${pass}\n# fail ${fail}`); process.exit(fail ? 1 : 0)
})().catch((e) => { console.log("FAIL  harness error: " + (e && e.stack || e)); console.log(`# pass ${pass}\n# fail ${fail + 1}`); process.exit(1) })
