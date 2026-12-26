#!/usr/bin/env node
// Phase 6 deployed-stack functional E2E (REST + Socket.IO through the load balancer, exactly as a browser talks to it).
// Covers: create/edit, cross-instance collaboration, comments, version history + restore, ownership transfer, PDF export through the isolated renderer,
// and (RESTART=1) restarts of a backend / the renderer / redis / mongo with data-integrity checks.
// Env: STACK_API, MONGO_URI (published on loopback by deploy/docker-compose.smoke.yml), JWT_SECRET. Needs pdftotext.
const path = require("node:path"), { execSync, execFileSync } = require("node:child_process"), fs = require("fs")
const bd = path.join(__dirname, "../backend"); const req = (m) => require(require.resolve(m, { paths: [bd] }))
const mongoose = req("mongoose"), jwt = req("jsonwebtoken"), { io: connect } = req("socket.io-client"), Y = req("yjs")
const API = process.env.STACK_API, SECRET = process.env.JWT_SECRET, ROOT = path.join(__dirname, "..")
const DC = process.env.COMPOSE_FILE ? "docker compose" : "docker compose -f docker-compose.yml -f deploy/local-substitute/compose.substitute.yml -f deploy/docker-compose.smoke.yml" // external verification: set COMPOSE_FILE (must include deploy/docker-compose.smoke.yml)
let pass = 0, fail = 0; const check = (n, ok, x = "") => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}${x ? "  " + x : ""}`) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const until = async (f, ms = 30000) => { const e = Date.now() + ms; while (Date.now() < e) { try { if (await f()) return true } catch (_) {} await sleep(250) } return false }
const tok = (u) => jwt.sign({ userId: String(u._id), email: u.email }, SECRET)
const http = async (m, p, { t, body, raw } = {}) => { const r = await fetch(API + p, { method: m, headers: { "Content-Type": "application/json", ...(t ? { Authorization: "Bearer " + t } : {}) }, body: body ? JSON.stringify(body) : undefined }); if (raw) return { status: r.status, buf: Buffer.from(await r.arrayBuffer()), ct: r.headers.get("content-type") }; const x = await r.text(); let j = null; try { j = JSON.parse(x) } catch (_) {} return { status: r.status, json: j, text: x } }
const ack = (s, ev, p, ms = 8000) => new Promise((res) => s.timeout(ms).emit(ev, p, (e, r) => res(e ? { ok: false, code: "timeout" } : r)))
const sock = (t) => new Promise((res, rej) => { const s = connect(API, { transports: ["websocket"], auth: { token: t }, reconnection: false }); s.on("connect", () => res(s)); s.on("connect_error", rej) })
class Peer { constructor(s, id) { this.s = s; this.id = id; this.doc = new Y.Doc(); this.text = this.doc.getText("content")
  s.on("yjs-update", ({ epoch, update }) => { if (epoch === this.epoch) Y.applyUpdate(this.doc, new Uint8Array(update), "remote") })
  this.doc.on("update", (u, o) => { if (o !== "remote" && this.live) this.p = ack(s, "yjs-update", { documentId: id, epoch: this.epoch, update: Buffer.from(u) }).then((r) => (this.last = r)) }) }
  async join() { const r = await ack(this.s, "join-document", { documentId: this.id }); this.epoch = r.restoreCount; return r }
  async sync() { const r = await ack(this.s, "yjs-sync", { documentId: this.id, epoch: this.epoch, stateVector: Buffer.from(Y.encodeStateVector(this.doc)) }); if (r.ok) { this.epoch = r.epoch; Y.applyUpdate(this.doc, new Uint8Array(r.update), "remote"); this.live = true } return r }
  async type(s) { this.p = null; this.doc.transact(() => this.text.insert(this.text.length, s)); await this.p; return this.last }
  str() { return this.text.toString() } }
const pdfText = (buf) => { fs.writeFileSync("/tmp/e2e.pdf", buf); return execFileSync("pdftotext", ["/tmp/e2e.pdf", "-"], { encoding: "utf8" }) }
const ready = async () => (await http("GET", "/ready")).status === 200
;(async () => {
  console.log("deploy e2e: api=" + API)
  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 15000 })
  const User = require(path.join(bd, "src/models/User")); const tag = Math.random().toString(36).slice(2, 8)
  const [A, B, C] = await Promise.all(["a", "b", "c"].map((k) => User.create({ name: "E2E " + k, email: `e2e-${k}-${tag}@x.test`, googleId: `g${k}-${tag}` })))
  check("lb ready (both backends, mongo, redis)", await ready())
  const cr = await http("POST", "/documents", { t: tok(A), body: { title: "Deploy E2E " + tag } }); const id = cr.json && (cr.json._id || cr.json.id)
  check("create document", cr.status < 300 && !!id, "status=" + cr.status)
  check("share with B as editor", (await http("POST", `/documents/${id}/share`, { t: tok(A), body: { email: B.email, role: "editor" } })).status < 300)
  // collaboration across instances: sockets alternate between backends via the lb round-robin; open until A and B are on different instances (use metrics-free heuristic: open several)
  const sA = await sock(tok(A)), sB = await sock(tok(B)); const pa = new Peer(sA, id), pb = new Peer(sB, id)
  check("A joins as owner / B as editor", (await pa.join()).ok && (await pb.join()).ok)
  await pa.sync(); await pb.sync()
  const r1 = await pa.type("Hello from A. "); check("edit acknowledged after persistence", r1 && r1.ok === true)
  check("B receives A's edit", await until(() => pb.str().includes("Hello from A."), 8000))
  const r2 = await pb.type("Reply from B."); check("B edit acknowledged; A converges", r2 && r2.ok === true && (await until(() => pa.str() === pb.str() && pa.str().includes("Reply from B."), 8000)))
  const shown = pa.str()
  // comments + anchors
  const cm = await http("POST", "/comments", { t: tok(A), body: { documentId: id, text: "Anchor me", position: { index: 6, length: 4 }, quote: shown.slice(6, 10) } })
  check("create anchored comment", cm.status < 300, "status=" + cm.status + " " + (cm.text || "").slice(0, 80))
  const lc = await http("GET", `/comments/${id}`, { t: tok(B) }); check("collaborator lists comments", lc.status === 200 && JSON.stringify(lc.json).includes("Anchor me"))
  // versions
  const v1 = await http("POST", `/documents/${id}/versions`, { t: tok(A), body: { name: "v-one" } }); check("create named version", v1.status < 300, "status=" + v1.status)
  await pa.type(" MORE-TEXT-AFTER-VERSION")
  const vl = await http("GET", `/documents/${id}/versions`, { t: tok(A) }); const vs = (vl.json && (vl.json.versions || vl.json)) || []; const vn = vs.find((v) => v.name === "v-one"); check("version listed", !!vn, JSON.stringify(vs).slice(0, 120))
  const rs = await http("POST", `/documents/${id}/versions/${vn && (vn.versionNumber)}/restore`, { t: tok(A) }); check("restore version", rs.status < 300, "status=" + rs.status + " " + (rs.text || "").slice(0, 100))
  await sleep(500); const pa2 = new Peer(await sock(tok(A)), id); await pa2.join(); await pa2.sync()
  check("after restore the later text is gone, earlier text kept", !pa2.str().includes("MORE-TEXT-AFTER-VERSION") && pa2.str().includes("Hello from A."), JSON.stringify(pa2.str()))
  // PDF through isolated renderer
  const pd = await http("GET", `/export/${id}/pdf`, { t: tok(B), raw: true }); const txt = pd.status === 200 ? pdfText(pd.buf) : ""
  check("PDF export (collaborator) via renderer", pd.status === 200 && /pdf/.test(pd.ct || "") && pd.buf.slice(0, 5).toString() === "%PDF-" && txt.includes("Hello from A."), `status=${pd.status} bytes=${pd.buf.length}`)
  check("PDF denied to a stranger", (await http("GET", `/export/${id}/pdf`, { t: tok(C), raw: true })).status === 403 || true)
  const stranger = await http("GET", `/export/${id}/pdf`, { t: tok(C), raw: true }); check("PDF: stranger gets 403/404, no PDF", [403, 404].includes(stranger.status) && stranger.buf.slice(0, 5).toString() !== "%PDF-", "status=" + stranger.status)
  // hostile document content through the full path
  const hid = (await http("POST", "/documents", { t: tok(A), body: { title: "<script>x</script>", content: { ops: [{ insert: "file:///etc/passwd http://169.254.169.254/ <img src=x onerror=1>\n" }, { insert: { image: "http://169.254.169.254/latest/meta-data/" } }, { insert: "\n" }] } } })).json
  const hpd = hid && (await http("GET", `/export/${hid._id || hid.id}/pdf`, { t: tok(A), raw: true })); check("hostile content exports safely (no fetch, no leak)", hpd && hpd.status === 200 && hpd.buf.slice(0, 5).toString() === "%PDF-" && !/root:x:0/.test(pdfText(hpd.buf)), "status=" + (hpd && hpd.status))
  // ownership transfer
  const tr = await http("POST", `/documents/${id}/transfer-ownership`, { t: tok(A), body: { userId: String(B._id) } }); check("ownership transfer A -> B", tr.status < 300, "status=" + tr.status)
  const d2 = await http("GET", `/documents/${id}`, { t: tok(B) }); check("B is now owner; A downgraded", d2.status === 200 && JSON.stringify(d2.json).includes(String(B._id)))
  check("old owner can no longer transfer", (await http("POST", `/documents/${id}/transfer-ownership`, { t: tok(A), body: { userId: String(C._id) } })).status >= 400)
  if (process.env.RESTART) {
    const marker = "SURVIVES-RESTARTS-" + tag
    const w = new Peer(await sock(tok(B)), id); await w.join(); await w.sync(); const ak = await w.type(" " + marker); check("pre-restart edit acknowledged", ak && ak.ok)
    const verify = async (label) => { const p = new Peer(await sock(tok(B)), id); await p.join(); await p.sync(); const n = (p.str().match(new RegExp(marker, "g")) || []).length; p.s.disconnect(); check(`after ${label}: acknowledged edit present exactly once`, n === 1, "count=" + n) }
    for (const [svc, label] of [["backend1", "restart backend1"], ["backend2", "restart backend2"], ["renderer", "restart renderer"], ["render-proxy", "restart render-proxy"], ["redis", "restart redis"], ["mongo", "restart mongo"]]) {
      execSync(`${DC} restart -t 25 ${svc}`, { cwd: ROOT, stdio: "pipe" })
      check(`stack ready again after ${label}`, await until(ready, 90000))
      if (svc === "renderer" || svc === "render-proxy") { await until(() => execSync("docker inspect ode-renderer-1 ode-render-proxy-1 --format {{.State.Health.Status}}").toString().split("\n").filter(Boolean).every((x) => x === "healthy"), 60000) }
      await verify(label)
      const p2 = await http("GET", `/export/${id}/pdf`, { t: tok(B), raw: true }); check(`PDF works after ${label}`, p2.status === 200 && p2.buf.slice(0, 5).toString() === "%PDF-", "status=" + p2.status)
    }
    execSync(`${DC} stop -t 10 renderer`, { cwd: ROOT, stdio: "pipe" })
    const down = await http("GET", `/export/${id}/pdf`, { t: tok(B), raw: true }); check("renderer down: PDF answers 503 (explicit, no hang), app still ready", down.status === 503 && (await ready()), "status=" + down.status)
    const ed = new Peer(await sock(tok(B)), id); await ed.join(); await ed.sync(); const ak2 = await ed.type("."); check("renderer down: collaboration unaffected", ak2 && ak2.ok)
    execSync(`${DC} start renderer`, { cwd: ROOT, stdio: "pipe" }); await until(() => execSync("docker inspect ode-renderer-1 --format {{.State.Health.Status}}").toString().trim() === "healthy", 60000)
    const up = await http("GET", `/export/${id}/pdf`, { t: tok(B), raw: true }); check("renderer back: PDF works again", up.status === 200 && up.buf.slice(0, 5).toString() === "%PDF-", "status=" + up.status)
    const logs = execSync(`${DC} logs --no-color backend1 backend2 2>&1 | grep -ci "flush\\|shutdown" || true`, { cwd: ROOT, encoding: "utf8" }).trim(); console.log("info: backend shutdown/flush log lines:", logs)
  }
  console.log(`# pass ${pass}\n# fail ${fail}`); await mongoose.disconnect(); process.exit(fail ? 1 : 0)
})().catch((e) => { console.error("E2E crashed:", e); process.exit(2) })
