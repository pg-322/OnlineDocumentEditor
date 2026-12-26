// Lock lifecycle against a REAL redis-server (no MongoDB needed): shutdown must not strand leases and must fail closed.
process.env.JWT_SECRET = "cluster-test-secret"
const test = require("node:test")
const assert = require("node:assert/strict")
const { Cluster, redisBin, sleep, waitFor } = require("../helpers/cluster")

if (!redisBin()) {
  test("coordination with a real Redis", { skip: "SKIPPED: needs redis-server (REDIS_BIN or PATH)" }, () => {})
  return
}

test("coordination shutdown against a real Redis", { timeout: 60000 }, async (t) => {
  const cl = new Cluster()
  await cl.startRedis()
  const { createClient } = require("redis")
  const rc = createClient({ url: cl.redisUrl })
  await rc.connect()
  const coordination = require("../../src/services/coordination")
  t.after(async () => { await rc.quit().catch(() => {}); await cl.stop() })
  const keys = () => rc.keys("ode:lock:*")

  await t.test("shutdown waits for a running locked operation and its lease is released", async () => {
    await coordination.init(cl.redisUrl)
    let started = false
    const op = coordination.withLock("doc-drain", async () => { started = true; await sleep(700); return "finished" })
    await waitFor(() => started, 5000, "operation start")
    assert.equal((await keys()).length, 1, "lease held while the operation runs")
    await coordination.shutdown() // called WHILE the operation is still running
    assert.equal(await op, "finished", "the operation was allowed to finish")
    assert.deepEqual(await keys(), [], "lease released (before this fix it stayed until the TTL, blocking other instances)")
  })

  await t.test("after shutdown a locked operation is refused, not run unlocked (fail closed)", async () => {
    let ran = false
    await assert.rejects(coordination.withLock("doc-closed", async () => { ran = true }), /shut down/)
    assert.equal(ran, false)
  })

  await t.test("a lease still held after the drain window is released explicitly by shutdown", async () => {
    process.env.SHUTDOWN_DRAIN_MS = "200"
    await coordination.init(cl.redisUrl)
    let started = false
    const op = coordination.withLock("doc-slow", async () => { started = true; await sleep(1500) })
    await waitFor(() => started, 5000, "operation start")
    await coordination.shutdown()
    assert.deepEqual(await keys(), [], "explicit compare-and-delete of our own lease")
    await op.catch(() => {}) // its own late release finds nothing to do and must not throw out of the operation
    delete process.env.SHUTDOWN_DRAIN_MS
  })

  await t.test("a lease belonging to another holder is never deleted by shutdown", async () => {
    await coordination.init(cl.redisUrl)
    await rc.set("ode:lock:foreign", "someone-elses-token", { PX: 20000 })
    await coordination.shutdown()
    assert.deepEqual(await keys(), ["ode:lock:foreign"])
    await rc.del("ode:lock:foreign")
  })
})
