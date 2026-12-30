// B3 open issue F1: a client connected to an instance whose Redis subscriber was down misses the cross-instance relay
// (pub/sub is at-most-once) and used to stay behind until it happened to resync. REAL topology, nothing mocked.
// Missed relay is made deterministic: instance 1 is SIGSTOPped, every pub/sub connection is killed server-side, an edit is made on
// instance 0 (stored + acknowledged + published to nobody on instance 1), then instance 1 resumes and resubscribes.
process.env.JWT_SECRET = "cluster-test-secret"
const test = require("node:test")
const assert = require("node:assert/strict")
const { Cluster, available, sleep } = require("../helpers/cluster")
const { YClient, until } = require("../helpers/harness")

if (!available()) {
  test("relay recovery", { skip: "SKIPPED: needs MONGOD_BIN (or MONGO_TEST_URI) and redis-server" }, () => {})
  return
}
const count = (s, m) => s.split(m).length - 1

test("F1: missed relays are recovered by a server resync request; no duplicated or divergent acknowledged updates", { timeout: 240000 }, async (t) => {
  const cl = new Cluster()
  t.after(() => cl.stop())
  await cl.startMongo(); await cl.startRedis(); await cl.connectModels()
  await cl.startInstance(0); await cl.startInstance(1)
  const { CollabUpdate, Document } = cl.M
  const S0 = cl.socketsFor(0), S1 = cl.socketsFor(1)
  const { createClient } = require("redis")
  const admin = createClient({ url: cl.redisUrl }); admin.on("error", () => {}); await admin.connect()
  t.after(() => admin.disconnect().catch(() => {}))
  let n = 0
  async function fx() {
    n++
    const a = await cl.newUser("a" + n), b = await cl.newUser("b" + n)
    const doc = await Document.create({ title: "relay " + n, owner: a._id, content: { ops: [{ insert: "base\n" }] }, collaborators: [{ userId: b._id, role: "editor" }] })
    const id = String(doc._id)
    const A = await YClient.open(S0, a, id), B = await YClient.open(S1, b, id)
    A.autoResync = B.autoResync = true
    return { id, A, B }
  }
  const durableCount = async (id, m) => (await CollabUpdate.find({ documentId: id })).filter((r) => Buffer.from(r.update).toString("latin1").includes(m)).length

  await t.test("missed relay while instance 1 is frozen and every pub/sub connection is killed", async () => {
    const f = await fx()
    f.A.insert(f.A.ytext.length, "BEFORE ")
    assert.ok(await until(() => f.B.text().includes("BEFORE"), 5000), "sanity: relay works before the outage")
    process.kill(cl.instances[1].child.pid, "SIGSTOP")
    try {
      await admin.sendCommand(["CLIENT", "KILL", "TYPE", "pubsub"])
      f.A.insert(f.A.ytext.length, "MISSED ")
      const ack = await f.A.settled()
      assert.equal(ack.ok, true, "the edit is stored and acknowledged on instance 0")
      await sleep(600)
    } finally { process.kill(cl.instances[1].child.pid, "SIGCONT") }
    const converged = await until(() => f.B.text() === f.A.text() && f.B.text().includes("MISSED"), 12000)
    assert.ok(converged, `client B stayed behind after its instance recovered: A=${JSON.stringify(f.A.text())} B=${JSON.stringify(f.B.text())}`)
    assert.equal(count(f.B.text(), "MISSED"), 1, "duplicated update"); assert.equal(count(f.A.text(), "MISSED"), 1)
    assert.equal(await durableCount(f.id, "MISSED"), 1, "durable log must hold the acknowledged update exactly once")
    f.B.insert(f.B.ytext.length, "AFTER ")  // and the relay path is healthy again in both directions
    assert.ok(await until(() => f.A.text().includes("AFTER"), 6000), "relay broken after recovery")
    assert.equal(f.A.text(), f.B.text())
    f.A.close(); f.B.close()
  })

  await t.test("real Redis outage: fail closed while down, then both clients converge with nothing lost or duplicated", async () => {
    const f = await fx()
    f.A.insert(f.A.ytext.length, "PRE ")
    assert.ok(await until(() => f.B.text().includes("PRE"), 5000))
    await cl.killRedis()
    await sleep(1500)
    f.A.insert(f.A.ytext.length, "DURING ")           // coordination is down: this must NOT be acknowledged
    await f.A.settled()
    const during = f.A.results.at(-1)
    assert.equal(during.ok, false, "write acknowledged while the coordination service was down")
    await cl.startRedis()
    await until(async () => { try { return (await fetch(cl.url(0) + "/ready")).status === 200 && (await fetch(cl.url(1) + "/ready")).status === 200 } catch { return false } }, 60000)
    f.A.live = true; f.B.live = true
    await sleep(1500)
    await f.A.sync(); await f.A.settled()                // product client retries via sync after a failed ack
    f.B.insert(f.B.ytext.length, "POST ")
    await f.B.settled()
    const ok = await until(() => f.A.text() === f.B.text() && f.A.text().includes("DURING") && f.A.text().includes("POST"), 20000)
    assert.ok(ok, `no convergence after the outage: A=${JSON.stringify(f.A.text())} B=${JSON.stringify(f.B.text())}`)
    for (const m of ["PRE", "DURING", "POST"]) { assert.equal(count(f.A.text(), m), 1, "dup/lost " + m); assert.equal(await durableCount(f.id, m), 1, "durable dup/lost " + m) }
    f.A.close(); f.B.close()
  })
})
