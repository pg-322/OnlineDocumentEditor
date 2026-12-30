// B3 defect regression: GET /documents used to flush (lock + fence + materialise) EVERY active room on the instance, so one
// user's document list cost O(all active rooms) locked operations and stole lock/Mongo capacity from unrelated editors.
// It must touch only rooms of documents the caller can see, and must still return fresh content for those.
process.env.JWT_SECRET = "cluster-test-secret"
const test = require("node:test")
const assert = require("node:assert/strict")
const { Cluster, available } = require("../helpers/cluster")
const { YClient, until } = require("../helpers/harness")

if (!available()) {
  test("list flush scope", { skip: "SKIPPED: needs MONGOD_BIN (or MONGO_TEST_URI) and redis-server" }, () => {})
  return
}

test("GET /documents flushes only the caller's own active rooms", { timeout: 120000 }, async (t) => {
  const cl = new Cluster()
  t.after(() => cl.stop())
  await cl.startMongo(); await cl.startRedis(); await cl.connectModels()
  await cl.startInstance(0)
  const { Document } = cl.M
  const lockOps = async () => {
    const m = await (await fetch(cl.url(0) + "/metrics")).json()
    return ((m.histograms || {}).lock_wait_ms || { count: 0 }).count
  }
  const others = await cl.newUser("others")
  const me = await cl.newUser("me")
  const S = cl.socketsFor(0)
  const clients = []
  for (let i = 0; i < 8; i++) { // 8 unrelated active rooms with unflushed edits
    const d = await Document.create({ title: "other " + i, owner: others._id, content: { ops: [{ insert: "x\n" }] } })
    const c = await YClient.open(S, others, String(d._id)); c.insert(0, "busy" + i); await c.settled(); clients.push(c)
  }
  const mine = await Document.create({ title: "mine", owner: me._id, content: { ops: [{ insert: "start\n" }] } })
  const mc = await YClient.open(S, me, String(mine._id)); mc.insert(0, "FRESHTEXT "); await mc.settled(); clients.push(mc)
  await new Promise((r) => setTimeout(r, 1500)) // let background persistence settle so only the list call is counted
  const before = await lockOps()
  const r = await cl.api(0, me)("GET", "/documents")
  const after = await lockOps()
  assert.equal(r.status, 200)
  assert.equal(r.body.length, 1)
  const used = after - before
  assert.ok(used <= 1, `listing one user's documents performed ${used} locked operations (8 unrelated rooms are active); expected at most 1 (their own)`)
  const text = JSON.stringify(r.body[0])
  assert.ok(text.includes("FRESHTEXT") || (await until(async () => JSON.stringify((await cl.api(0, me)("GET", "/documents")).body[0]).includes("FRESHTEXT"), 5000)), "the caller's own unflushed edit is still reflected in the list")
  clients.forEach((c) => c.close())
})
