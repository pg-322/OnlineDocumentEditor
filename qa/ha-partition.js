// Phase 6 network-partition test (SIMULATED partitions via host iptables on the compose bridge; real containers; never deletes volumes). See docs/phase6-external-verification/NETWORK_PARTITION_TESTS.md.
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
let SKIP = null // member whose (isolated, stale) view must not be used while it is partitioned
const mongoPrimaryNode = () => { for (const m of ["mongo1", "mongo2", "mongo3"].filter((x) => x !== SKIP)) { try { const o = sh(`docker compose exec -T ${m} ${NODE} -e "const {MongoClient}=require('/app/node_modules/mongodb');MongoClient.connect('mongodb://root:${E.MONGO_ROOT_PASSWORD}@127.0.0.1:27017/?directConnection=true&authSource=admin',{serverSelectionTimeoutMS:4000}).then(async c=>{const s=await c.db('admin').command({replSetGetStatus:1});console.log(JSON.stringify(s.members.map(x=>[x.name.split(':')[0],x.stateStr])));process.exit(0)}).catch(()=>process.exit(1))"`); return JSON.parse(o) } catch (_) {} } return null }
const mongoPrimaryShell = () => { for (const m of ["mongo1", "mongo2", "mongo3"].filter((x) => x !== SKIP)) { try { const o = sh(`docker compose exec -T ${m} mongosh --quiet "mongodb://${E.MONGO_ROOT_USER || "root"}:${E.MONGO_ROOT_PASSWORD}@127.0.0.1:27017/?directConnection=true&authSource=admin" --eval "print(JSON.stringify(rs.status().members.map(x=>[x.name.split(':')[0],x.stateStr])))"`); return JSON.parse(o.split("\n").pop()) } catch (_) {} } return null }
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
// ---- network-partition helpers: iptables DOCKER-USER rules between container IPs on the compose network (SIMULATED partitions, applied on the Docker HOST; needs root).
// Rules carry the comment "ode-partition" so partition-cleanup.sh can always remove them. Every scenario SELF-CHECKS that the rule really blocks traffic before it is trusted.
const NET = process.env.COMPOSE_NET || "ode_default", TAG = "ode-partition", HOLD = +(process.env.PARTITION_HOLD_S || 25) * 1000
const cidOf = (svc) => sh(`docker compose ps -q ${svc}`).split("\n")[0]
const ipOf = (svc) => sh(`docker inspect -f '{{(index .NetworkSettings.Networks "${NET}").IPAddress}}' ${cidOf(svc)}`)
const PORT = (svc) => (svc === "lb" ? 8081 : svc.startsWith("mongo") ? 27017 : svc.startsWith("sentinel") ? 26379 : svc.startsWith("redis") ? 6379 : 3000)
const reach = (from, to) => { try { const pid = sh(`docker inspect -f '{{.State.Pid}}' ${cidOf(from)}`); sh(`nsenter -t ${pid} -n bash -c 'timeout 3 bash -c "</dev/tcp/${ipOf(to)}/${PORT(to)}"'`); return true } catch (_) { return false } } // runs the HOST's bash inside the container's network namespace: works for any image
const rules = []
const rule = (op, a, b) => sh(`iptables ${op} DOCKER-USER -s ${a} -d ${b} -m comment --comment ${TAG} -j DROP`)
const block = (a, b) => { const A = ipOf(a), B = ipOf(b); rule("-I", A, B); rule("-I", B, A); rules.push([A, B]) }
const ALL = ["mongo1", "mongo2", "mongo3", "redis1", "redis2", "redis3", "sentinel1", "sentinel2", "sentinel3", "backend1", "backend2", "lb"]
const isolate = (svc) => { for (const o of ALL) if (o !== svc) block(svc, o) }
const heal = () => { for (const [A, B] of rules.splice(0)) { for (const [x, y] of [[A, B], [B, A]]) { try { rule("-D", x, y) } catch (_) {} } } }
process.on("exit", () => { try { heal(); execSync(`iptables -S DOCKER-USER | grep ${TAG} | sed 's/^-A/-D/' | while read -r r; do iptables $r; done`, { stdio: "ignore", shell: "/bin/bash" }) } catch (_) {} })
process.on("SIGINT", () => process.exit(130)); process.on("SIGTERM", () => process.exit(143))
const readyOne = (b) => { try { return sh(`docker compose exec -T ${b} ${NODE} -e "fetch('http://127.0.0.1:3000/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"`) === "" } catch (_) { return false } }
const redisMaster = () => (sentMaster() || "").split("\n")[0]
;(async () => {
  const U1 = mkUser("own"), U2 = mkUser("edt")
  const results = {}
  check("HA stack healthy before the partition tests", await fullyHealthy(60000))
  check("iptables DOCKER-USER chain usable (root on the Docker host)", (() => { try { sh("iptables -S DOCKER-USER"); return true } catch (_) { return false } })())
  const cr = await http("POST", "/documents", { t: U1.tok, body: { title: "HA partition " + Date.now() } }); const id = cr.json && (cr.json._id || cr.json.id); check("create document", !!id)
  check("share with editor", (await http("POST", `/documents/${id}/share`, { t: U1.tok, body: { email: U2.email, role: "editor" } })).status < 300)
  const A = new Peer(id, U1.tok), B = new Peer(id, U2.tok); await A.open(); await B.open()
  await A.write("base"); check("checkpoint", (await http("POST", `/documents/${id}/versions`, { t: U1.tok, body: { name: "cp1" } })).status < 300); await A.write("junk")
  check("restore (epoch 1)", (await http("POST", `/documents/${id}/versions/1/restore`, { t: U1.tok, body: {} })).status < 300); await sleep(1500); A.acked = []; B.acked = []; await A.open(); await B.open()
  let n = 0, stop = false; const loop = (async () => { while (!stop) { n++; await Promise.all([A.write("a" + n), B.write("b" + n)]); await sleep(150) } })()
  const total = () => A.acked.length + B.acked.length
  const grew = async (label, by = 6, ms = 90000) => { const b0 = total(); const ok = await until(() => total() > b0 + by, ms); check(`acknowledged writes ${label}`, ok, `${b0} -> ${total()}`); return ok }
  await sleep(4000); let lastFence = dbState(id).fence
  const verify = async (label) => { const r = new Peer(id, U1.tok); await r.open(); const text = r.text.toString(), all = [...A.acked, ...B.acked], miss = all.filter((t) => !text.includes(`[${t}]`)), dup = all.filter((t) => text.split(`[${t}]`).length - 1 > 1)
    check(`${label}: ${all.length} ACKNOWLEDGED writes present exactly once (no false durable ack, none lost)`, miss.length === 0 && dup.length === 0, `missing=${miss.length} duplicated=${dup.length}`)
    const s = dbState(id); check(`${label}: fencing value monotonic`, s.fence >= lastFence, `${lastFence} -> ${s.fence}`); lastFence = s.fence
    check(`${label}: revisions unique, restore epoch still 1`, new Set(s.versions).size === s.versions.length && s.restore === 1, JSON.stringify({ v: s.versions, e: s.restore }))
    const st = connect(API, { transports: ["websocket"], auth: { token: U2.tok }, reconnection: false }); await new Promise((r, j) => { st.on("connect", r); st.on("connect_error", j) }); const jn = await ack(st, "join-document", { documentId: id }); const stale = await ack(st, "yjs-update", { documentId: id, epoch: (jn.restoreCount || 0) - 1, update: Buffer.from(Y.encodeStateAsUpdate(new Y.Doc())) }); st.close()
    check(`${label}: stale-epoch write refused`, stale && stale.ok !== true, JSON.stringify(stale)) }
  const scenario = async (sid, title, impact, body) => {
    const f0 = fail; console.log(`\n=== SCENARIO ${sid}: ${title}\n    expected impact: ${impact}`)
    try { const ok = await body(); if (ok === "BLOCKED") { console.log(`RESULT partition.${sid} BLOCKED`); return } } catch (e) { check(`${sid}: scenario threw`, false, String(e && e.message || e)) }
    heal(); SKIP = null; const healed = await fullyHealthy(300000); check(`${sid}: stack fully healthy after connectivity returns (no manual repair)`, healed); await grew(`resume after ${sid} heal`); await verify(sid)
    console.log(`RESULT partition.${sid} ${fail === f0 ? "VERIFIED" : "FAILED"}`) }
  const mustBlock = (a, b, label) => { if (!reach(a, b)) { console.log(`BLOCKED: ${a} cannot reach ${b} even before blocking (nsenter/bash missing, or the stack is unhealthy)`); return false } block(a, b); const bad = reach(a, b) || reach(b, a); if (bad) { heal(); console.log(`BLOCKED: iptables rule did not stop ${label} traffic (is br_netfilter / bridge-nf-call-iptables enabled? see TROUBLESHOOTING.md)`); return false } return true }
  const mustIsolate = (svc) => { if (!ALL.filter((o) => o !== svc).some((o) => reach(svc, o))) { console.log(`BLOCKED: ${svc} cannot reach any peer even before isolation (nsenter/bash missing, or stack unhealthy)`); return false } isolate(svc); const bad = ALL.filter((o) => o !== svc).some((o) => reach(svc, o)); if (bad) { heal(); console.log("BLOCKED: isolation rules ineffective (see TROUBLESHOOTING.md)"); return false } return true }
  const only = (process.env.SCENARIOS || "mongo-primary,mongo-secondary,redis-primary,redis-replica,sentinel-quorum-loss,backend-mongo,backend-redis").split(",")
  const run = (sid, ...rest) => (only.includes(sid) ? scenario(sid, ...rest) : null)

  await run("mongo-primary", "isolate the MongoDB PRIMARY from everything", "election among the 2 remaining members (~10 s); writes pause then resume; the old primary rejoins as a SECONDARY after healing", async () => {
    const mp = mongoPrimary(), p = mp.find((x) => x[1] === "PRIMARY")[0]; if (!mustIsolate(p)) return "BLOCKED"; SKIP = p; console.log(`    isolated ${p}`)
    check("a different member became PRIMARY", await until(() => { const m = mongoPrimary(); return m && m.some((x) => x[1] === "PRIMARY" && x[0] !== p) }, 90000)); await grew("resume on the new primary while the old one is isolated"); await sleep(HOLD) })
  await run("mongo-secondary", "isolate one MongoDB SECONDARY", "no impact on availability (majority of 2/3 remains); w:majority writes keep being acknowledged", async () => {
    const s = mongoPrimary().find((x) => x[1] === "SECONDARY")[0]; if (!mustIsolate(s)) return "BLOCKED"; console.log(`    isolated ${s}`); await grew("keep flowing with a secondary isolated", 6, 60000); await sleep(HOLD) })
  await run("redis-primary", "isolate the Redis PRIMARY", "Sentinel promotes a replica (~6-10 s); collaboration coordination pauses then resumes; old primary is demoted to replica after healing", async () => {
    const p = redisMaster().replace(/.*redis/, "redis"); if (!mustIsolate(p)) return "BLOCKED"; console.log(`    isolated ${p}`)
    check("Sentinel promoted a different Redis primary", await until(() => { const m = redisMaster(); return m && !m.includes(p) }, 90000), redisMaster()); await grew("resume after promotion", 6, 120000); await sleep(HOLD) })
  await run("redis-replica", "isolate one Redis REPLICA", "no impact on writes; replica resyncs after healing", async () => {
    const p = redisMaster().replace(/.*redis/, "redis"), r = ["redis1", "redis2", "redis3"].find((x) => x !== p); if (!mustIsolate(r)) return "BLOCKED"; console.log(`    isolated ${r}`); await grew("keep flowing with a replica isolated", 6, 60000); await sleep(HOLD) })
  await run("sentinel-quorum-loss", "isolate two of three Sentinels, THEN the Redis primary", "quorum (2) lost: NO promotion can happen; coordination is unavailable and writes must fail closed (no false acknowledgements); full recovery after healing", async () => {
    if (!mustIsolate("sentinel2") || !mustIsolate("sentinel3")) return "BLOCKED"; const p = redisMaster().replace(/.*redis/, "redis"), before = redisMaster(); if (!mustIsolate(p)) return "BLOCKED"
    await sleep(HOLD + 20000); check("no promotion without Sentinel quorum (master unchanged as seen by the surviving sentinel)", redisMaster() === before || redisMaster().includes(p), `${before} -> ${redisMaster()}`) })
  await run("backend-mongo", "partition backend1 <-> all MongoDB members", "backend1 /ready turns 503 (readiness is truthful), the load balancer serves from backend2; backend1 rejoins after healing", async () => {
    for (const m of ["mongo1", "mongo2", "mongo3"]) if (!mustBlock("backend1", m, "backend1<->" + m)) return "BLOCKED"
    check("backend1 reports NOT ready while it cannot reach MongoDB", await until(() => !readyOne("backend1"), 90000)); await grew("resume through backend2", 6, 90000); await sleep(HOLD)
    check("backend2 stayed ready", readyOne("backend2")) })
  await run("backend-redis", "partition backend1 <-> Redis and Sentinels", "backend1 loses coordination: /ready 503; clients served by backend2; no un-fenced writes; rejoin after healing", async () => {
    for (const m of ["redis1", "redis2", "redis3", "sentinel1", "sentinel2", "sentinel3"]) if (!mustBlock("backend1", m, "backend1<->" + m)) return "BLOCKED"
    check("backend1 reports NOT ready while it cannot reach Redis/Sentinel", await until(() => !readyOne("backend1"), 90000)); await grew("resume through backend2", 6, 90000); await sleep(HOLD) })
  stop = true; await loop
  console.log(`# pass ${pass}\n# fail ${fail}`); process.exit(fail ? 1 : 0)
})().catch((e) => { console.log("FAIL  harness error: " + (e && e.stack || e)); console.log(`# pass ${pass}\n# fail ${fail + 1}`); process.exit(1) })
