// Phase 5D hardening: production config refusal, authorize-before-flush, metrics token.
process.env.JWT_SECRET = "test-secret"
process.env.CLIENT_ORIGIN = "http://localhost:3001"
process.env.LOG_LEVEL = "silent"
process.env.COLLAB_MATERIALIZE_MS = "600000"
const test = require("node:test")
const assert = require("node:assert/strict")
const { createStore, install, oid } = require("./helpers/fakeModels")
const store = createStore()
install(store)
const { createHttpServer } = require("../src/server")
const collab = require("../src/services/collabService")
const { makeCaller } = require("./helpers/harness")
const { productionProblems } = require("../src/config/production")

test("production config: weak/placeholder secrets and missing or wildcard origins are refused", () => {
  const good = { JWT_SECRET: "a".repeat(10) + "Zq9".repeat(8), CLIENT_ORIGIN: "https://app.example.com", GOOGLE_CLIENT_ID: "x.apps.googleusercontent.com" }
  assert.deepEqual(productionProblems(good), [])
  assert.match(productionProblems({ ...good, JWT_SECRET: "change-me" })[0], /JWT_SECRET/)
  assert.match(productionProblems({ ...good, JWT_SECRET: "short" })[0], /JWT_SECRET/)
  assert.match(productionProblems({ ...good, JWT_SECRET: undefined })[0], /JWT_SECRET/)
  assert.ok(productionProblems({ ...good, CLIENT_ORIGIN: "" }).some((p) => /CLIENT_ORIGIN/.test(p)))
  assert.ok(productionProblems({ ...good, CLIENT_ORIGIN: "https://a.com, *" }).some((p) => /not \*/.test(p)))
  assert.ok(productionProblems({ ...good, GOOGLE_CLIENT_ID: "" }).some((p) => /GOOGLE_CLIENT_ID/.test(p)))
})

test("production entry point refuses to start with a placeholder JWT_SECRET (real process, exit code)", () => {
  const { spawnSync } = require("node:child_process")
  const run = (env) => spawnSync(process.execPath, ["src/server.js"], { cwd: require("node:path").join(__dirname, ".."), env: { PATH: process.env.PATH, NODE_ENV: "production", ...env }, timeout: 15000, encoding: "utf8" })
  const bad = run({ JWT_SECRET: "change-me", CLIENT_ORIGIN: "https://app.example.com", MONGO_URI: "mongodb://127.0.0.1:1/x" })
  assert.equal(bad.status, 1); assert.match(bad.stderr, /Refusing to start in production: JWT_SECRET/)
  const nocors = run({ JWT_SECRET: "q".repeat(48), MONGO_URI: "mongodb://127.0.0.1:1/x" })
  assert.equal(nocors.status, 1); assert.match(nocors.stderr, /CLIENT_ORIGIN/)
})

test("authorization happens BEFORE any flush work: a stranger cannot trigger flushes on someone else's document", async () => {
  const srv = createHttpServer({ limits: { global: { limit: 1e6 } } })
  await new Promise((r) => srv.server.listen(0, r))
  const call = makeCaller(() => `http://127.0.0.1:${srv.server.address().port}`)
  const owner = { _id: oid(), email: "o@x.test", name: "o" }, stranger = { _id: oid(), email: "s@x.test", name: "s" }
  store.db.users.push(owner, stranger)
  const doc = await store.Document.create({ title: "private", owner: owner._id, content: { ops: [{ insert: "x\n" }] } })
  const orig = collab.flush; let flushed = 0
  collab.flush = async (...a) => { flushed++; return orig(...a) }
  try {
    assert.equal((await call("GET", `/documents/${doc._id}`, { user: stranger })).status, 404)
    assert.equal((await call("GET", `/export/${doc._id}/markdown`, { user: stranger })).status, 404)
    assert.equal(flushed, 0, "a refused request still caused flush work")
    assert.equal((await call("GET", `/documents/${doc._id}`, { user: owner })).status, 200)
    assert.equal(flushed, 1, "an authorised read must still flush")
  } finally { collab.flush = orig; await srv.io.close(); collab._resetForTests() }
})

test("metrics token: correct token passes, wrong/missing/empty is refused", async () => {
  process.env.METRICS_TOKEN = "tok-1234567890"
  const srv = createHttpServer({})
  await new Promise((r) => srv.server.listen(0, r))
  const base = `http://127.0.0.1:${srv.server.address().port}`
  try {
    assert.equal((await fetch(base + "/metrics")).status, 401)
    assert.equal((await fetch(base + "/metrics", { headers: { authorization: "Bearer nope" } })).status, 401)
    assert.equal((await fetch(base + "/metrics", { headers: { authorization: "Bearer tok-1234567890" } })).status, 200)
  } finally { delete process.env.METRICS_TOKEN; await srv.io.close() }
})
