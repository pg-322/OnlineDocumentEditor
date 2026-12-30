process.env.JWT_SECRET = "test-secret"
process.env.CLIENT_ORIGIN = "http://localhost:3001"
process.env.LOG_LEVEL = "info"
process.env.COLLAB_MATERIALIZE_MS = "600000"

const test = require("node:test")
const assert = require("node:assert/strict")

const { createStore, install, oid } = require("./helpers/fakeModels")
const store = createStore()
install(store)
const log = require("../src/utils/logger")
const { createHttpServer } = require("../src/server")
const collab = require("../src/services/collabService")
const { makeCaller, makeSockets, YClient, tokenFor, Y } = require("./helpers/harness")

const lines = []
const restoreSink = log.setSink((l) => lines.push(JSON.parse(l)))
test.after(() => restoreSink())

let owner, editor, viewer
const servers = []
async function boot(options, env = {}) {
  Object.assign(process.env, env)
  const s = createHttpServer(options)
  await new Promise((r) => s.server.listen(0, r))
  s.base = `http://127.0.0.1:${s.server.address().port}`
  servers.push(s)
  return s
}
test.before(() => {
  const mk = (n) => ({ _id: oid(), email: `${n}@secret-mail.test`, name: n })
  ;[owner, editor, viewer] = ["owner", "editor", "viewer"].map(mk)
  store.db.users.push(owner, editor, viewer)
})
test.after(async () => {
  for (const s of servers) await s.io.close()
  collab._resetForTests()
})

/* ---------------------------------------------------------- headers, CORS, errors */

test("security headers are set and the framework banner is hidden", async () => {
  const s = await boot()
  const r = await fetch(s.base + "/health")
  assert.equal(r.status, 200)
  assert.equal(r.headers.get("x-content-type-options"), "nosniff")
  assert.equal(r.headers.get("x-powered-by"), null)
  assert.ok(r.headers.get("content-security-policy"))
  assert.equal(r.headers.get("x-frame-options"), "SAMEORIGIN")
  // Phase 6: HSTS is sent ONLY when TLS is really terminated in front of the service (TLS_TERMINATED=1), never over a plain-HTTP deployment.
  assert.equal(r.headers.get("strict-transport-security"), null, "no HSTS without TLS_TERMINATED=1")
  process.env.TLS_TERMINATED = "1"
  try {
    const t = await boot(); const h = (await fetch(t.base + "/health")).headers.get("strict-transport-security")
    assert.match(h || "", /max-age=31536000; includeSubDomains/)
  } finally { delete process.env.TLS_TERMINATED }
})

test("CORS only allows configured origins", async () => {
  const s = await boot()
  const ok = await fetch(s.base + "/health", { headers: { Origin: "http://localhost:3001" } })
  assert.equal(ok.headers.get("access-control-allow-origin"), "http://localhost:3001")
  const bad = await fetch(s.base + "/health", { headers: { Origin: "https://evil.example" } })
  assert.equal(bad.headers.get("access-control-allow-origin"), null)
})

test("errors are consistent JSON without stack traces; oversize and malformed bodies are rejected", async () => {
  const s = await boot()
  const call = makeCaller(() => s.base)
  const big = await call("POST", "/documents", { user: owner, body: { title: "x".repeat(2 * 1024 * 1024) } })
  assert.equal(big.status, 413)
  const body = await big.json()
  assert.deepEqual(Object.keys(body), ["message"])

  const bad = await fetch(s.base + "/documents", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${tokenFor(owner)}` }, body: "{not json" })
  assert.equal(bad.status, 400)
  const t = await bad.text()
  assert.equal(/at .*\.js|node_modules|stack/i.test(t), false)

  const nf = await fetch(s.base + "/nope")
  assert.equal(nf.status, 404)
  assert.deepEqual(await nf.json(), { message: "Not found" })
  assert.equal((await fetch(s.base + "/documents")).status, 401)
})

/* ------------------------------------------------------------------ HTTP rate limits */

test("Phase 6: session refresh has its own limit and is not throttled by the strict sign-in limit (shared NAT address)", async () => {
  const s = await boot({ limits: { auth: { limit: 2 }, refresh: { limit: 6 }, global: { limit: 1000 } } })
  const post = (p) => fetch(s.base + p, { method: "POST", headers: { "Content-Type": "application/json", "X-ODE-CSRF": "1" }, body: "{}" })
  const nonce = []; for (let i = 0; i < 4; i++) nonce.push((await post("/auth/google")).status)
  assert.ok(nonce.includes(429), "sign-in attempts are limited: " + nonce)
  const refresh = []; for (let i = 0; i < 6; i++) refresh.push((await post("/auth/refresh")).status)
  assert.ok(!refresh.includes(429), "refresh must not be throttled by the sign-in limit: " + refresh)
  assert.equal((await post("/auth/refresh")).status, 429, "but refresh is bounded by its own limit")
})

test("HTTP rate limits: normal use passes, bursts are refused with 429 JSON and standard headers", async () => {
  const s = await boot({ limits: { create: { limit: 3 }, auth: { limit: 4 }, global: { limit: 1000 } } })
  const call = makeCaller(() => s.base)

  const created = []
  for (let i = 0; i < 3; i++) created.push((await call("POST", "/documents", { user: owner, body: { title: `d${i}` } })).status)
  assert.deepEqual(created, [201, 201, 201])
  const limited = await call("POST", "/documents", { user: owner, body: { title: "one too many" } })
  assert.equal(limited.status, 429)
  assert.ok((await limited.json()).message)
  assert.ok(limited.headers.get("ratelimit") || limited.headers.get("ratelimit-policy") || limited.headers.get("retry-after"))
  // other endpoints are unaffected by the creation limit
  assert.equal((await call("GET", "/documents", { user: owner })).status, 200)

  const statuses = []
  for (let i = 0; i < 6; i++) statuses.push((await fetch(s.base + "/auth/google", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status)
  assert.equal(statuses.filter((x) => x === 429).length, 2, `sign-in limited after 4 attempts: ${statuses}`)
  assert.equal((await fetch(s.base + "/health")).status, 200, "health checks are never limited")
})

test("HTTP rate limits: the global limit protects every route", async () => {
  const s = await boot({ limits: { global: { limit: 5 } } })
  const call = makeCaller(() => s.base)
  const out = []
  for (let i = 0; i < 8; i++) out.push((await call("GET", "/documents", { user: owner })).status)
  assert.equal(out.filter((x) => x === 200).length, 5)
  assert.equal(out.filter((x) => x === 429).length, 3)
})

/* ---------------------------------------------------------------- socket rate limits */

test("socket limits: edits at a human pace pass; a flood is told to slow down; connection bursts are refused", async () => {
  const s = await boot({}, { SOCKET_UPDATE_BURST: "10", SOCKET_UPDATE_PER_SEC: "5", SOCKET_CONNECT_BURST: "6", SOCKET_CONNECT_PER_SEC: "0.001" })
  const sockets = makeSockets(() => s.base)
  const doc = await store.Document.create({ title: "rl", owner: owner._id, content: { ops: [{ insert: "\n" }] }, collaborators: [{ userId: editor._id, role: "editor" }] })
  const c = await YClient.open(sockets, editor, doc._id)

  // human pace: a few updates, each acknowledged
  for (let i = 0; i < 5; i++) {
    c.insert(0, "k")
    assert.equal((await c.settled()).ok, true)
  }
  // flood: 40 updates without waiting
  for (let i = 0; i < 40; i++) c.insert(0, "f")
  await c.settled()
  const codes = c.results.map((r) => r.code).filter(Boolean)
  assert.ok(codes.includes("rate"), "flood is rate limited")
  assert.ok(c.results.find((r) => r.code === "rate").retryAfterMs > 0)
  // after backing off, a resync delivers everything that was refused (nothing is lost)
  await new Promise((r) => setTimeout(r, 1500))
  await c.sync()
  const check = await YClient.open(sockets, owner, doc._id)
  assert.equal(check.text(), c.text())
  assert.ok(check.text().split("f").length - 1 === 40, "all 40 flooded characters were eventually stored")

  // connection flood (this address already used 3 connections)
  let refused = 0
  for (let i = 0; i < 8; i++) {
    try {
      await sockets.client(owner)
    } catch (e) {
      if (/rate_limited/.test(e.message)) refused++
    }
  }
  assert.ok(refused >= 1, "connection burst is refused")
  sockets.closeAll()
  for (const k of ["SOCKET_UPDATE_BURST", "SOCKET_UPDATE_PER_SEC", "SOCKET_CONNECT_BURST", "SOCKET_CONNECT_PER_SEC"]) delete process.env[k]
})

/* ------------------------------------------------------------------------ logging */

test("structured logs cover collaboration events and never contain document text, tokens or e-mail addresses", async () => {
  lines.length = 0
  const s = await boot()
  const sockets = makeSockets(() => s.base)
  const call = makeCaller(() => s.base)
  const SECRET_TEXT = "TOP-SECRET-PARAGRAPH-1234"
  const doc = await store.Document.create({
    title: "log", owner: owner._id, content: { ops: [{ insert: "seed\n" }] },
    collaborators: [{ userId: editor._id, role: "editor" }, { userId: viewer._id, role: "viewer" }],
  })
  const e = await YClient.open(sockets, editor, doc._id)
  const v = await YClient.open(sockets, viewer, doc._id)
  e.insert(0, SECRET_TEXT)
  await e.settled()
  v.insert(0, "nope")
  assert.equal((await v.settled()).code, "forbidden")
  const cp = await (await call("POST", `/documents/${doc._id}/versions`, { user: owner, body: { name: "cp" } })).json()
  await call("POST", `/documents/${doc._id}/versions/${cp.versionNumber}/restore`, { user: owner })
  await call("DELETE", `/documents/${doc._id}/share/${editor._id}`, { user: owner })
  const f = await YClient.open(sockets, owner, doc._id)
  store.failCollabCreate = true
  f.insert(0, "x")
  await f.settled()
  store.failCollabCreate = false
  const w = new Y.Doc()
  w.getText("content").insert(0, "x")
  sockets.closeAll()
  await new Promise((r) => setTimeout(r, 200))

  const events = new Set(lines.map((l) => l.event))
  for (const ev of ["socket.connected", "collab.join", "collab.sync", "collab.update_denied", "version.restored", "collab.epoch_changed", "collab.access_revoked", "collab.persist_failed", "socket.disconnected", "collab.leave"]) {
    assert.ok(events.has(ev), `missing log event ${ev}; saw ${[...events].join(", ")}`)
  }
  const dump = JSON.stringify(lines)
  assert.equal(dump.includes(SECRET_TEXT), false, "document text must not be logged")
  assert.equal(dump.includes("secret-mail.test"), false, "e-mail addresses must not be logged")
  assert.equal(dump.includes(tokenFor(owner)), false)
  assert.ok(lines.every((l) => l.t && l.level && l.event))
})

test("logger drops sensitive field names and truncates long strings", () => {
  const out = []
  const restore = log.setSink((l) => out.push(JSON.parse(l)))
  log.info("x", { token: "abc", password: "p", content: "c", update: "u", email: "e@x", ok: "yes", long: "z".repeat(500), n: 3 })
  restore()
  assert.deepEqual(Object.keys(out[0]).sort(), ["event", "level", "long", "n", "ok", "t"])
  assert.ok(out[0].long.length <= 201)
})

test("SECURITY (5D): the socket connect limiter keys on the REAL client address behind a trusted proxy (not on the proxy), and ignores spoofed headers without TRUST_PROXY", async () => {
  const { io: connect } = require("socket.io-client")
  const open = (base, ip) => new Promise((resolve) => {
    const c = connect(base, { auth: { token: tokenFor(owner) }, extraHeaders: { "x-forwarded-for": ip }, transports: ["websocket"], reconnection: false })
    c.on("connect", () => resolve({ ok: true, c }))
    c.on("connect_error", (e) => { c.close(); resolve({ ok: false, why: e.message }) })
  })
  // behind ONE trusted proxy: 12 distinct end users arriving through the same proxy connection address must not share one bucket
  process.env.TRUST_PROXY = "1"
  const behind = await boot({}, { SOCKET_CONNECT_BURST: "3", SOCKET_CONNECT_PER_SEC: "0.001" })
  const users = await Promise.all(Array.from({ length: 12 }, (_, i) => open(behind.base, `203.0.113.${i + 1}`)))
  const refused = users.filter((r) => !r.ok)
  users.forEach((r) => r.c && r.c.close())
  assert.deepEqual(refused.map((r) => r.why), [], "distinct end users behind the proxy were throttled as one client")
  // ...while one abusive end user is still throttled
  const same = []
  for (let i = 0; i < 6; i++) same.push(await open(behind.base, "198.51.100.7"))
  same.forEach((r) => r.c && r.c.close())
  assert.ok(same.filter((r) => !r.ok && /rate_limited/.test(r.why)).length >= 3, "one end user must still be rate limited")
  // WITHOUT a trusted proxy a client-supplied X-Forwarded-For must not mint fresh buckets
  delete process.env.TRUST_PROXY
  const direct = await boot({}, { SOCKET_CONNECT_BURST: "3", SOCKET_CONNECT_PER_SEC: "0.001" })
  const spoof = []
  for (let i = 0; i < 8; i++) spoof.push(await open(direct.base, `192.0.2.${i + 1}`))
  spoof.forEach((r) => r.c && r.c.close())
  assert.ok(spoof.filter((r) => !r.ok && /rate_limited/.test(r.why)).length >= 3, "spoofed X-Forwarded-For bypassed the limiter")
  for (const k of ["SOCKET_CONNECT_BURST", "SOCKET_CONNECT_PER_SEC"]) delete process.env[k]
})

test("SECURITY (5D): a flood of yjs-sync requests from one socket is rate limited (each costs database reads) and recovers", async () => {
  const s = await boot({}, { SOCKET_SYNC_BURST: "5", SOCKET_SYNC_PER_SEC: "5" })
  const sockets = makeSockets(() => s.base)
  const doc = await store.Document.create({ title: "syncflood", owner: owner._id, content: { ops: [{ insert: "hi\n" }] }, collaborators: [{ userId: viewer._id, role: "viewer" }] })
  const c = await YClient.open(sockets, viewer, doc._id) // the join sync consumed 1 token
  const res = []
  for (let i = 0; i < 30; i++) res.push(await c.sync())
  const limited = res.filter((r) => r.ok === false && r.code === "rate")
  assert.ok(limited.length >= 10, "sync flood was not limited: " + res.filter((r) => r.ok).length + " accepted")
  assert.ok(limited[0].retryAfterMs > 0)
  await new Promise((r) => setTimeout(r, 1500))
  assert.equal((await c.sync()).ok, true, "a normal client must be served again after backing off")
  sockets.closeAll()
  for (const k of ["SOCKET_SYNC_BURST", "SOCKET_SYNC_PER_SEC"]) delete process.env[k]
})
