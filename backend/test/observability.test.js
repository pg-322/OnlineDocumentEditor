// /health, /ready, /metrics and the metrics the collaboration code emits (in-memory models; the dependency
// FAILURE/RECOVERY behaviour against real MongoDB and Redis is in test/integration/observability.test.js).
process.env.JWT_SECRET = "obs-secret-DO-NOT-LEAK"
process.env.CLIENT_ORIGIN = "http://localhost:3001"
process.env.LOG_LEVEL = "silent"
process.env.COLLAB_MATERIALIZE_MS = "600000"
process.env.MONGO_URI = "mongodb://user:pa55word-DO-NOT-LEAK@db.internal:27017/x"
process.env.REDIS_URL = "redis://:redis-pass-DO-NOT-LEAK@cache.internal:6379"
process.env.GOOGLE_CLIENT_ID = "google-client-DO-NOT-LEAK.apps.googleusercontent.com"

const test = require("node:test")
const assert = require("node:assert/strict")
const { createStore, install, oid } = require("./helpers/fakeModels")
const store = createStore()
install(store)
const { createApp, createHttpServer, state } = require("../src/server")
const collab = require("../src/services/collabService")
const metrics = require("../src/utils/metrics")
const { makeCaller, makeSockets, YClient, until, tokenFor } = require("./helpers/harness")
const { io: connect } = require("socket.io-client")

const opened = []
const serve = async (options) => {
  const srv = createHttpServer({ limits: { global: { limit: 1e6 }, write: { limit: 1e6 }, share: { limit: 1e6 }, create: { limit: 1e6 }, auth: { limit: 1e6 } }, ...options })
  await new Promise((r) => srv.server.listen(0, r))
  srv.base = `http://127.0.0.1:${srv.server.address().port}`
  opened.push(srv)
  return srv
}
const shut = async (srv) => { const p = srv.io.close(); srv.server.closeAllConnections && srv.server.closeAllConnections(); await p }
const get = async (base, path, headers = {}) => {
  const r = await fetch(base + path, { headers })
  const body = await r.text()
  let json = null
  try { json = JSON.parse(body) } catch { /* text */ }
  return { status: r.status, body, json, type: r.headers.get("content-type") }
}
const counter = (name) => metrics.snapshot().counters[name] || 0
const gauge = (name) => metrics.snapshot().gauges[name] || 0

test.afterEach(async () => {
  state.shuttingDown = false
  store.failCollabCreate = false
  while (opened.length) await shut(opened.pop()).catch(() => {}) // never leave a listener behind, even when an assertion failed
})

test("/health reports process liveness only: no dependency calls, no data, never 503 because of a dependency", async () => {
  let called = 0
  const checks = { mongo: async () => { called++; return false }, redis: async () => { called++; return false } }
  const srv = await serve({ checks })
  const r = await get(srv.base, "/health")
  assert.equal(r.status, 200)
  assert.equal(r.json.ok, true)
  assert.equal(typeof r.json.uptimeSec, 'number')
  assert.deepEqual(Object.keys(r.json).sort(), ["ok", "uptimeSec"])
  assert.equal(called, 0, "liveness must not touch dependencies")
  await shut(srv)
})

test("/ready: 200 only when MongoDB is up, Redis is up (or not configured) and the process is not shutting down", async () => {
  const cases = [
    { mongo: true, redis: true, status: 200, redisLabel: "up" },
    { mongo: true, redis: null, status: 200, redisLabel: "not-configured" },
    { mongo: false, redis: true, status: 503, redisLabel: "up" },
    { mongo: true, redis: false, status: 503, redisLabel: "down" },
    { mongo: false, redis: false, status: 503, redisLabel: "down" },
  ]
  for (const c of cases) {
    const srv = await serve({ checks: { mongo: async () => c.mongo, redis: async () => c.redis } })
    const r = await get(srv.base, "/ready")
    assert.equal(r.status, c.status, JSON.stringify(c))
    assert.equal(r.json.ready, c.status === 200)
    assert.equal(r.json.mongo, c.mongo ? "up" : "down")
    assert.equal(r.json.redis, c.redisLabel)
    await shut(srv)
  }
})

test("/ready flips to 503 as soon as shutdown begins while /health stays 200 (load balancers drain, orchestrators do not kill)", async () => {
  const srv = await serve({ checks: { mongo: async () => true, redis: async () => null } })
  assert.equal((await get(srv.base, "/ready")).status, 200)
  state.shuttingDown = true
  const r = await get(srv.base, "/ready")
  assert.equal(r.status, 503)
  assert.equal(r.json.shuttingDown, true)
  assert.equal((await get(srv.base, "/health")).status, 200)
  await shut(srv)
})

test("default readiness checks tell the truth: with no database connection the service is NOT ready", async () => {
  const srv = await serve() // default checks, mongoose never connected in this process
  const r = await get(srv.base, "/ready")
  assert.equal(r.status, 503)
  assert.equal(r.json.mongo, "down")
  assert.equal(r.json.redis, "not-configured")
  await shut(srv)
})

test("a throwing dependency check must not crash /ready or report healthy", async () => {
  const srv = await serve({ checks: { mongo: async () => true, redis: async () => { throw new Error("boom") } } })
  const r = await get(srv.base, "/ready")
  assert.notEqual(r.status, 200)
  assert.equal((await get(srv.base, "/health")).status, 200)
  await shut(srv)
})

test("/metrics: JSON and Prometheus views, useful gauges, and nothing sensitive", async () => {
  const srv = await serve({ checks: { mongo: async () => true, redis: async () => null } })
  await get(srv.base, "/health"); await get(srv.base, "/nope")
  const j = await get(srv.base, "/metrics")
  assert.equal(j.status, 200)
  assert.match(j.type, /json/)
  for (const k of ["counters", "gauges", "histograms"]) assert.ok(j.json[k])
  assert.ok(j.json.counters.http_requests_total >= 2)
  for (const g of ["collab_active_rooms", "process_uptime_seconds", "process_rss_bytes"]) assert.ok(g in j.json.gauges, g)
  assert.ok(j.json.histograms.http_request_ms.count >= 2)
  const p = await get(srv.base, "/metrics?format=prometheus")
  assert.match(p.type, /text\/plain/)
  assert.match(p.body, /# TYPE ode_http_requests_total counter\node_http_requests_total \d+/)
  const viaAccept = await get(srv.base, "/metrics", { Accept: "text/plain" })
  assert.match(viaAccept.body, /^# TYPE ode_/m)
  // none of the configured secrets / connection strings / hostnames may ever appear in any of the observability outputs
  const everything = [j.body, p.body, (await get(srv.base, "/ready")).body, (await get(srv.base, "/health")).body].join("\n")
  for (const secret of ["DO-NOT-LEAK", "db.internal", "cache.internal", "mongodb://", "redis://", "pa55word"]) assert.ok(!everything.includes(secret), `leaked ${secret}`)
  await shut(srv)
})

test("/metrics can be protected with METRICS_TOKEN (bearer); health and readiness stay open", async () => {
  process.env.METRICS_TOKEN = "scrape-token-1"
  try {
    const srv = await serve({ checks: { mongo: async () => true, redis: async () => null } })
    assert.equal((await get(srv.base, "/metrics")).status, 401)
    assert.equal((await get(srv.base, "/metrics", { Authorization: "Bearer wrong" })).status, 401)
    assert.equal((await get(srv.base, "/metrics", { Authorization: "Bearer scrape-token-1" })).status, 200)
    assert.equal((await get(srv.base, "/health")).status, 200)
    assert.equal((await get(srv.base, "/ready")).status, 200)
    await shut(srv)
  } finally {
    delete process.env.METRICS_TOKEN
  }
})

test("HTTP metrics: requests, 5xx, authorization failures and rate limiting are counted", async () => {
  const srv = await serve({ limits: { global: { limit: 1e6 }, auth: { limit: 1e6 } } })
  const before = { req: counter("http_requests_total"), authz: counter("authz_denied_total") }
  assert.equal((await get(srv.base, "/documents")).status, 401)
  assert.equal((await get(srv.base, "/documents", { Authorization: "Bearer garbage" })).status, 401)
  assert.ok(counter("http_requests_total") >= before.req + 2)
  assert.ok(counter("authz_denied_total") >= before.authz + 2)
  await shut(srv)

  const limited = await serve({ limits: { global: { limit: 3, windowMs: 60000 } } })
  const rl = counter("http_rate_limited_total")
  const statuses = []
  for (let i = 0; i < 6; i++) statuses.push((await get(limited.base, "/documents")).status)
  assert.ok(statuses.includes(429))
  assert.ok(counter("http_rate_limited_total") > rl)
  await shut(limited)
})

test("collaboration metrics: connections, sessions, applied updates, duplicates, persistence failures, authorization failures", async () => {
  const srv = await serve({ checks: { mongo: async () => true, redis: async () => null } })
  const sockets = makeSockets(() => srv.base)
  const owner = { _id: oid(), email: "o@x.test", name: "o" }, viewer = { _id: oid(), email: "v@x.test", name: "v" }, stranger = { _id: oid(), email: "s@x.test", name: "s" }
  store.db.users.push(owner, viewer, stranger)
  const doc = await store.Document.create({ title: "m", owner: owner._id, content: { ops: [{ insert: "hi\n" }] }, collaborators: [{ userId: viewer._id, role: "viewer" }] })
  const id = String(doc._id)
  const c0 = { conns: gauge("socket_connections"), sess: gauge("collab_sessions"), applied: counter("collab_updates_applied_total"), dup: counter("collab_updates_duplicate_total"), pf: counter("collab_persist_failures_total"), denied: counter("authz_denied_total"), authf: counter("auth_failures_total"), joins: counter("collab_joins_total"), tot: counter("socket_connections_total") }

  const a = await YClient.open(sockets, owner, id)
  assert.equal(gauge("socket_connections"), c0.conns + 1)
  assert.equal(gauge("collab_sessions"), c0.sess + 1)
  assert.equal(counter("collab_joins_total"), c0.joins + 1)
  a.insert(0, "x"); await a.settled()
  assert.equal(counter("collab_updates_applied_total"), c0.applied + 1)
  const dupUpdate = Buffer.from(require("yjs").encodeStateAsUpdate(a.ydoc))
  await sockets.emitAck(a.s, "yjs-update", { documentId: id, epoch: a.epoch, update: dupUpdate }) // already applied
  assert.equal(counter("collab_updates_duplicate_total"), c0.dup + 1)

  const v = await YClient.open(sockets, viewer, id)
  v.insert(0, "nope"); await v.settled()
  assert.ok(counter("authz_denied_total") >= c0.denied + 1, "viewer write counted as an authorization failure")
  const s = await sockets.client(stranger)
  const join = await sockets.emitAck(s, "join-document", { documentId: id })
  assert.equal(join.ok, false)
  assert.ok(counter("authz_denied_total") >= c0.denied + 2, "stranger join counted")

  store.failCollabCreate = true
  a.insert(0, "y"); const r = await a.settled()
  store.failCollabCreate = false
  assert.equal(r.code, "persist")
  assert.equal(counter("collab_persist_failures_total"), c0.pf + 1)

  const bad = connect(srv.base, { transports: ["websocket"], auth: { token: "garbage" }, reconnection: false })
  await new Promise((res) => bad.on("connect_error", res))
  bad.close()
  assert.equal(counter("auth_failures_total"), c0.authf + 1)

  a.close(); v.close(); s.disconnect()
  assert.ok(await until(() => gauge("socket_connections") === c0.conns && gauge("collab_sessions") === c0.sess, 3000), "gauges return to baseline after disconnects")
  assert.ok(counter("socket_connections_total") >= c0.tot + 3)
  sockets.closeAll()
  await shut(srv)
  collab._resetForTests()
})

test.after(() => {
  if (process.env.DEBUG_HANDLES) setTimeout(() => console.error("HANDLES", process._getActiveHandles().map((h) => h.constructor.name + (h.remoteAddress ? ":" + h.remotePort : h._idleTimeout ? ":t" + h._idleTimeout : ""))), 500).unref()
})
