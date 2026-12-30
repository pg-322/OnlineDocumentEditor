#!/usr/bin/env node
// End-to-end smoke of a RUNNING production-style stack (docker compose, or the process-level equivalent in qa/process-stack.js).
// Everything goes through the load balancer exactly as a browser would; backends are only touched to read their /metrics.
//
// Env: STACK_API (lb api origin), STACK_WEB (lb web origin), MONGO_URI (to seed two users), JWT_SECRET,
//      BACKEND_METRICS_URLS (comma list; otherwise `docker compose exec backendN wget .../metrics` is used),
//      STOP_BACKEND1_CMD (optional shell command that gracefully stops backend instance 1).
const path = require("node:path")
const { execSync } = require("node:child_process")
const backendDir = path.join(__dirname, "../backend")
const req = (m) => require(require.resolve(m, { paths: [backendDir] }))
const mongoose = req("mongoose")
const jwt = req("jsonwebtoken")
const { io: connect } = req("socket.io-client")
const Y = req("yjs")

const API = process.env.STACK_API, WEB = process.env.STACK_WEB
const SECRET = process.env.JWT_SECRET
if (!API || !WEB || !process.env.MONGO_URI || !SECRET) { console.error("need STACK_API STACK_WEB MONGO_URI JWT_SECRET"); process.exit(2) }

let pass = 0, fail = 0
const check = (name, ok, extra = "") => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(100) } return false }

const tokenFor = (u) => jwt.sign({ userId: String(u._id), email: u.email }, SECRET)
const http = async (method, url, { token, body } = {}) => {
  const r = await fetch(url, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined })
  const text = await r.text()
  let json = null; try { json = JSON.parse(text) } catch {}
  return { status: r.status, text, json, headers: r.headers }
}
const ack = (s, ev, p, ms = 8000) => new Promise((resolve) => s.timeout(ms).emit(ev, p, (err, res) => resolve(err ? { ok: false, code: "timeout" } : res)))

async function backendMetrics(i) {
  const urls = (process.env.BACKEND_METRICS_URLS || "").split(",").filter(Boolean)
  if (urls.length) return (await fetch(urls[i] + "/metrics")).json()
  const out = execSync(`docker compose exec -T backend${i + 1} wget -qO- http://127.0.0.1:3000/metrics`, { cwd: path.join(__dirname, "..") })
  return JSON.parse(String(out))
}
const connCount = async (i) => ((await backendMetrics(i)).counters.socket_connections_total) || 0

function openSocket(user) {
  const s = connect(API, { transports: ["websocket"], auth: { token: tokenFor(user) }, reconnection: false })
  return new Promise((resolve, reject) => { s.on("connect", () => resolve(s)); s.on("connect_error", reject) })
}
/** Open sockets until one lands on instance `want`; returns {socket, instance}. */
async function socketOn(user, want) {
  for (let n = 0; n < 12; n++) {
    const before = [await connCount(0), await connCount(1)]
    const s = await openSocket(user)
    await sleep(150)
    const after = [await connCount(0), await connCount(1)]
    const inst = after[0] > before[0] ? 0 : after[1] > before[1] ? 1 : -1
    if (want === undefined || inst === want) return { socket: s, instance: inst }
    s.disconnect()
  }
  throw new Error("could not land a socket on instance " + want)
}

class Peer {
  constructor(s, docId) { this.s = s; this.docId = docId; this.doc = new Y.Doc(); this.text = this.doc.getText("content"); this.epoch = undefined; this.events = []
    s.on("yjs-update", ({ epoch, update }) => { this.rx = (this.rx || []).concat(epoch); if (epoch === this.epoch) Y.applyUpdate(this.doc, new Uint8Array(update), "remote") })
    for (const ev of ["access-revoked", "role-changed", "document-deleted"]) s.on(ev, (p) => this.events.push(ev))
    this.doc.on("update", (u, origin) => { if (origin !== "remote" && this.live) this.pending = ack(s, "yjs-update", { documentId: docId, epoch: this.epoch, update: Buffer.from(u) }).then((r) => (this.last = r)) }) }
  async join() { const r = await ack(this.s, "join-document", { documentId: this.docId }); this.epoch = r.restoreCount; this.role = r.role; return r }
  async sync(ms) {
    const r = await ack(this.s, "yjs-sync", { documentId: this.docId, epoch: this.epoch, stateVector: Buffer.from(Y.encodeStateVector(this.doc)) }, ms)
    if (!r.ok) return r
    this.epoch = r.epoch; Y.applyUpdate(this.doc, new Uint8Array(r.update), "remote"); this.live = true; return r
  }
  async type(str) { this.pending = null; this.doc.transact(() => this.text.insert(this.text.length, str)); await this.pending; return this.last }
  str() { return this.text.toString() }
}

;(async () => {
  console.log(`stack smoke: api=${API} web=${WEB}`)
  // --- static site and load balancer
  const idx = await http("GET", WEB + "/")
  check("web: / serves the SPA", idx.status === 200 && /<div id="root">/.test(idx.text))
  const deep = await http("GET", WEB + "/some/client/route")
  check("web: client-side route falls back to index.html", deep.status === 200 && /<div id="root">/.test(deep.text))
  check("web: SPA baked with the public API origin", new RegExp(API.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).test(await (async () => { const m = idx.text.match(/static\/js\/main\.[^"]+\.js/); return m ? (await http("GET", WEB + "/" + m[0])).text : "" })()))
  check("lb: /lb-health", (await http("GET", API + "/lb-health")).status === 200)
  const h = await http("GET", API + "/health"), rd = await http("GET", API + "/ready")
  check("backend via lb: /health 200", h.status === 200 && h.json && h.json.ok === true)
  check("backend via lb: /ready 200 with mongo+redis up", rd.status === 200 && rd.json.mongo === "up" && rd.json.redis === "up", JSON.stringify(rd.json))
  check("lb: /metrics is not exposed publicly", (await http("GET", API + "/metrics")).status === 404)
  check("api: unauthenticated /documents is 401", (await http("GET", API + "/documents")).status === 401)
  const leak = JSON.stringify([h.text, rd.text])
  check("responses contain no connection strings or secrets", !/mongodb:\/\/|redis:\/\/|mongodb\+srv|password|secret/i.test(leak))

  // --- data and API
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 15000 })
  const User = require(path.join(backendDir, "src/models/User"))
  const tag = Math.random().toString(36).slice(2, 8)
  const A = await User.create({ name: "Smoke A", email: `smoke-a-${tag}@x.test`, googleId: `ga-${tag}` })
  const B = await User.create({ name: "Smoke B", email: `smoke-b-${tag}@x.test`, googleId: `gb-${tag}` })
  const created = await http("POST", API + "/documents", { token: tokenFor(A), body: { title: "Stack smoke" } })
  const docId = created.json && (created.json._id || created.json.id)
  check("api: create document through lb", created.status === 201 && !!docId)
  const shared = await http("POST", `${API}/documents/${docId}/share`, { token: tokenFor(A), body: { email: B.email, role: "editor" } })
  check("api: share with editor role", shared.status === 200 || shared.status === 201, `status ${shared.status}`)
  const denied = await http("GET", `${API}/documents/${docId}`, { token: tokenFor(await User.create({ name: "C", email: `smoke-c-${tag}@x.test`, googleId: `gc-${tag}` })) })
  check("api: a stranger cannot read the private document", denied.status === 403 || denied.status === 404, `status ${denied.status}`)

  // --- cross-instance collaboration through the lb
  const sa = await socketOn(A, 0), sb = await socketOn(B, 1)
  check("lb spreads sockets: A on instance 1, B on instance 2", sa.instance === 0 && sb.instance === 1)
  const pa = new Peer(sa.socket, docId), pb = new Peer(sb.socket, docId)
  const ja = await pa.join(), jb = await pb.join()
  check("both peers joined (owner / editor)", ja.ok && jb.ok && ja.role === "owner" && jb.role === "editor", `${ja.role}/${jb.role}`)
  await pa.sync(); await pb.sync()
  const base = pa.str()   // a new document starts with Quill's seed newline
  const r1 = await pa.type("hello from A. ")
  check("edit acknowledged only after persistence (ok:true)", r1 && r1.ok === true)
  const gotB = await until(() => pb.str() === base + "hello from A. ")
  check("B (other instance) receives A's edit", gotB, gotB ? "" : `B epoch=${pb.epoch} A epoch=${pa.epoch} B rx=${JSON.stringify(pb.rx)} B text=${JSON.stringify(pb.str())}`)
  await pb.type("reply from B.")
  check("A (other instance) receives B's edit; both converge", await until(() => pa.str() === pb.str() && pa.str() === base + "hello from A. reply from B."), pa.str())
  const CollabUpdate = require(path.join(backendDir, "src/models/CollabUpdate"))
  check("updates are persisted in MongoDB", (await CollabUpdate.countDocuments({ documentId: docId })) >= 2)

  // --- revocation across instances
  const rm = await http("DELETE", `${API}/documents/${docId}/share/${B._id}`, { token: tokenFor(A) })
  check("api: owner removes B", rm.status === 200 || rm.status === 204, `status ${rm.status}`)
  check("B's socket (other instance) gets access-revoked", await until(() => pb.events.includes("access-revoked"), 8000))
  await http("POST", `${API}/documents/${docId}/share`, { token: tokenFor(A), body: { email: B.email, role: "editor" } })
  pb.s.disconnect()

  // --- graceful removal of backend instance 1 (the one A is connected to)
  if (process.env.STOP_BACKEND1_CMD) {
    const t0 = Date.now()
    try { execSync(process.env.STOP_BACKEND1_CMD, { stdio: "pipe" }) } catch (e) { console.log("stop cmd error", String(e.stderr || e)) }
    console.log(`  (instance 1 stopped in ${Date.now() - t0} ms)`)
    check("A's socket on the stopped instance was disconnected", await until(() => !pa.s.connected, 8000))
    check("lb still ready with one instance", await until(async () => (await http("GET", API + "/ready")).status === 200, 15000))
    const s2 = await openSocket(A); const p2 = new Peer(s2, docId)
    const j2 = await p2.join(); const t1 = Date.now(); const sy2 = await p2.sync(40000); console.log(`  (sync after instance removal took ${Date.now() - t1} ms)`)
    check("after instance removal: reconnect sees all earlier text (nothing lost)", p2.str() === base + "hello from A. reply from B.", `join=${JSON.stringify(j2)} sync.ok=${sy2 && sy2.ok} sync.code=${sy2 && sy2.code} text=${JSON.stringify(p2.str())}`)
    const r2 = await p2.type(" +after")
    check("after instance removal: edits still acknowledged", r2 && r2.ok === true)
    s2.disconnect()
  }
  pa.s.disconnect()
  await mongoose.disconnect()
  console.log(`SUMMARY ${pass} pass, ${fail} fail`)
  process.exit(fail ? 1 : 0)
})().catch((e) => { console.error("HARNESS ERROR", e); process.exit(1) })
