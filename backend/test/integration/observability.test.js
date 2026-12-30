// Observability against REAL dependencies: real mongod, real redis-server, real backend processes.
// Dependency failure and recovery, graceful shutdown, startup failures, metrics from a live process.
process.env.JWT_SECRET = "cluster-test-secret"
const test = require("node:test")
const assert = require("node:assert/strict")
const net = require("node:net")

const { Cluster, available, waitFor, sleep } = require("../helpers/cluster")
const { YClient, until } = require("../helpers/harness")

if (!available()) {
  test("observability with real dependencies", { skip: "SKIPPED: needs MONGOD_BIN (or MONGO_TEST_URI) and redis-server" }, () => {})
  return
}
if (process.env.MONGO_TEST_URI && !process.env.MONGOD_BIN) {
  test("observability with real dependencies", { skip: "SKIPPED: the MongoDB outage tests need MONGOD_BIN (they stop and restart mongod)" }, () => {})
  return
}

const status = async (cl, i, p) => { try { const r = await fetch(cl.url(i) + p); return { status: r.status, json: await r.json().catch(() => null) } } catch { return { status: 0, json: null } } }
const listening = (port) => new Promise((resolve) => { const s = net.connect(port, "127.0.0.1", () => (s.destroy(), resolve(true))); s.on("error", () => resolve(false)) })
const exited = (child, ms = 20000) => new Promise((resolve, reject) => {
  if (child.exitCode !== null) return resolve({ code: child.exitCode, signal: child.signalCode })
  const t = setTimeout(() => reject(new Error("process did not exit")), ms)
  child.once("exit", (code, signal) => { clearTimeout(t); resolve({ code, signal }) })
})
const plain = (c) => (c && c.ops ? c.ops.map((o) => (typeof o.insert === "string" ? o.insert : "")).join("") : "")

test("observability with real MongoDB, Redis and backend processes", { timeout: 300000 }, async (t) => {
  const cl = new Cluster()
  t.after(() => cl.stop())
  await cl.startMongo(); await cl.startRedis(); await cl.connectModels()
  await cl.startInstance(0)
  const { Document } = cl.M
  const owner = await cl.newUser("obs-owner"), editor = await cl.newUser("obs-editor")
  const mkDoc = (text = "obs\n") => Document.create({ title: "o", owner: owner._id, content: { ops: [{ insert: text }] }, collaborators: [{ userId: editor._id, role: "editor" }] })

  await t.test("a healthy live instance: /health, /ready (mongo up, redis up) and /metrics with real activity and no secrets", async () => {
    const d = await mkDoc(); const id = String(d._id)
    const c = await YClient.open(cl.socketsFor(0), editor, id)
    c.insert(0, "metric "); assert.equal((await c.settled()).ok, true)
    assert.deepEqual((await status(cl, 0, "/health")).json.ok, true)
    const ready = (await status(cl, 0, "/ready")).json
    assert.deepEqual([ready.ready, ready.mongo, ready.redis], [true, "up", "up"])
    const m = (await status(cl, 0, "/metrics")).json
    assert.ok(m.counters.collab_updates_applied_total >= 1)
    assert.ok(m.gauges.socket_connections >= 1 && m.gauges.collab_sessions >= 1 && m.gauges.collab_active_rooms >= 1)
    assert.equal(m.gauges.redis_up, 1)
    assert.equal(m.gauges.version_unique_index, 1, "the unique revision index is in place")
    assert.ok(m.histograms.lock_wait_ms.count >= 1, "distributed lock waits are measured")
    const raw = await (await fetch(cl.url(0) + "/metrics?format=prometheus")).text()
    const everything = JSON.stringify(m) + raw + JSON.stringify(ready)
    for (const secret of ["cluster-test-secret", cl.mongoUri, cl.redisUrl, "127.0.0.1:" + cl.redisPort, "mongodb://"]) assert.ok(!everything.includes(secret), "leaked: " + secret)
    c.close()
  })

  await t.test("Redis down: /ready says 503 with redis=down, /health stays 200, redis_up gauge drops; recovery restores readiness", async () => {
    await cl.killRedis()
    assert.ok(await until(async () => (await status(cl, 0, "/ready")).status === 503, 10000), "readiness must not stay healthy")
    const r = (await status(cl, 0, "/ready")).json
    assert.deepEqual([r.ready, r.mongo, r.redis], [false, "up", "down"])
    assert.equal((await status(cl, 0, "/health")).status, 200)
    assert.ok(await until(async () => (await status(cl, 0, "/metrics")).json.gauges.redis_up === 0, 10000))
    await cl.startRedis()
    assert.ok(await until(async () => (await status(cl, 0, "/ready")).status === 200, 20000), "ready again after Redis returns")
    assert.ok(await until(async () => (await status(cl, 0, "/metrics")).json.gauges.redis_up === 1, 10000))
  })

  await t.test("MongoDB down: /ready says 503 with mongo=down, /health stays 200, writes are refused (never acknowledged); recovery restores everything", async () => {
    const d = await mkDoc("before outage\n"); const id = String(d._id)
    const c = await YClient.open(cl.socketsFor(0), editor, id)
    c.insert(0, "A "); assert.equal((await c.settled()).ok, true)
    await cl.killMongo()
    assert.ok(await until(async () => (await status(cl, 0, "/ready")).status === 503, 15000), "readiness must not stay healthy")
    const r = (await status(cl, 0, "/ready")).json
    assert.deepEqual([r.ready, r.mongo, r.redis], [false, "down", "up"])
    assert.equal((await status(cl, 0, "/health")).status, 200, "the process is alive even though it cannot serve")
    const before = (await status(cl, 0, "/metrics")).json.counters
    c.insert(0, "DURING-OUTAGE ")
    const res = await c.settled()
    assert.equal(res.ok, false, "an edit that could not be stored is never acknowledged")
    await cl.startMongo()
    assert.ok(await until(async () => (await status(cl, 0, "/ready")).status === 200, 60000), "ready again once MongoDB is back")
    c.live = true
    await waitFor(async () => {
      const r = await Promise.race([c.sync(), sleep(8000).then(() => ({ ok: false, code: "client-timeout" }))])
      if (process.env.CLUSTER_DEBUG) console.error("SYNC", JSON.stringify(r && { ok: r.ok, code: r.code }))
      return r.ok === true
    }, 60000, "sync after MongoDB recovery")
    const stored = JSON.stringify((await cl.M.CollabUpdate.find({ documentId: id })).map((x) => Buffer.from(x.update).toString("latin1")))
    assert.ok(stored.includes("DURING-OUTAGE"), "the edit was stored after recovery (client re-sent it)")
    const after = (await status(cl, 0, "/metrics")).json.counters
    assert.ok((after.collab_persist_failures_total || 0) + (after.collab_updates_failed_total || 0) >= (before.collab_persist_failures_total || 0) + (before.collab_updates_failed_total || 0), "failures are counted, never negative")
    c.close()
  })

  await t.test("graceful shutdown (SIGTERM): readiness drains, sockets are closed, unmaterialised edits are flushed to MongoDB, exit code 0, port released", async () => {
    // materialisation is pushed far into the future so the ONLY way the text reaches Document.content is the shutdown flush
    await cl.startInstance(1, { COLLAB_MATERIALIZE_MS: "600000" })
    const d = await mkDoc("shutdown\n"); const id = String(d._id)
    const c = await YClient.open(cl.socketsFor(1), editor, id)
    c.insert(0, "FLUSHED-ON-SHUTDOWN "); assert.equal((await c.settled()).ok, true)
    assert.ok(!plain((await Document.findById(id)).content).includes("FLUSHED"), "precondition: not yet materialised")
    const child = cl.instances[1].child, port = cl.instances[1].port
    const disconnected = new Promise((r) => c.s.once("disconnect", r))
    child.kill("SIGTERM")
    await disconnected
    const { code } = await exited(child)
    assert.equal(code, 0, "clean exit")
    assert.equal(await listening(port), false, "port released")
    // a gracefully stopped instance must not leave document leases behind: they would block every other instance for LOCK_TTL_MS
    const { createClient } = require("redis")
    const rc = createClient({ url: cl.redisUrl }); await rc.connect()
    const leaked = await rc.keys("ode:lock:*"); await rc.quit()
    assert.deepEqual(leaked, [], "no ode:lock:* lease left in Redis after graceful shutdown")
    assert.ok(plain((await Document.findById(id)).content).includes("FLUSHED-ON-SHUTDOWN"), "edits that were only in memory were materialised before exit")
    // the shared log still has it too, so the other instance serves it
    const other = await YClient.open(cl.socketsFor(0), owner, id)
    assert.ok(other.text().includes("FLUSHED-ON-SHUTDOWN"))
    other.close(); c.close()
  })

  await t.test("removing an instance that has editors on a shared document strands no lease: the other instance serves the document immediately", async () => {
    // Found by the process-level stack smoke: the session-end work started by the shutdown's own socket disconnects still held
    // a document lease when Redis was closed, so every other instance waited out LOCK_TTL_MS (and timed out after LOCK_WAIT_MS).
    await cl.startInstance(1, { COLLAB_MATERIALIZE_MS: "600000" })
    const d = await mkDoc("lease\n"); const id = String(d._id)
    const a = await YClient.open(cl.socketsFor(0), owner, id)
    const b = await YClient.open(cl.socketsFor(1), editor, id)
    a.insert(a.text().length, "from-a "); assert.equal((await a.settled()).ok, true)
    b.insert(b.text().length, "from-b "); assert.equal((await b.settled()).ok, true)
    a.s.disconnect() // instance 0's editor leaves; instance 1's editor is now the last one in the cluster
    const child = cl.instances[1].child
    const gone = new Promise((r) => b.s.once("disconnect", r))
    child.kill("SIGTERM"); await gone
    assert.equal((await exited(child)).code, 0)
    const { createClient } = require("redis")
    const rc = createClient({ url: cl.redisUrl }); await rc.connect()
    const leaked = await rc.keys("ode:lock:*"); await rc.quit()
    assert.deepEqual(leaked, [], "no lease left behind")
    const t0 = Date.now()
    const again = await Promise.race([YClient.open(cl.socketsFor(0), owner, id), sleep(4000).then(() => null)])
    assert.ok(again, "sync on the surviving instance did not wait for a stranded lease")
    assert.ok(Date.now() - t0 < 4000)
    assert.ok(again.text().includes("from-a") && again.text().includes("from-b"), "nothing lost")
    again.close()
  })

  await t.test("startup: an unreachable MongoDB makes the process exit non-zero without ever listening", async () => {
    const dead = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)) }) })
    await cl.startInstance(2, { MONGO_URI: `mongodb://127.0.0.1:${dead}/x?serverSelectionTimeoutMS=1500`, __NO_WAIT: true })
    const { code } = await exited(cl.instances[2].child, 30000)
    assert.notEqual(code, 0)
    assert.equal(await listening(cl.instances[2].port), false)
  })

  await t.test("startup: an unreachable Redis means the instance never accepts traffic (never reports ready)", async () => {
    const dead = await new Promise((resolve) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)) }) })
    await cl.startInstance(3, { REDIS_URL: `redis://127.0.0.1:${dead}`, __NO_WAIT: true })
    await sleep(4000)
    assert.equal(await listening(cl.instances[3].port), false, "must not listen (and so cannot be ready) without its coordination service")
    cl.instances[3].child.kill("SIGKILL")
  })

  await t.test("without REDIS_URL an instance runs in documented single-instance mode: ready reports redis=not-configured", async () => {
    await cl.startInstance(4, { REDIS_URL: "" })
    const r = (await status(cl, 4, "/ready")).json
    assert.deepEqual([r.ready, r.mongo, r.redis], [true, "up", "not-configured"])
    const d = await mkDoc(); const c = await YClient.open(cl.socketsFor(4), editor, String(d._id))
    c.insert(0, "solo "); assert.equal((await c.settled()).ok, true)
    c.close()
  })
})
