// B2.1 / B2.2 — stale-writer hazards on the REAL persistence paths.
// One mongod, one redis-server, two backend processes (instance 0 carries test/helpers/freeze-hook.js), real socket.io
// clients and real REST calls. Nothing is mocked. A "stale holder" is produced the way production produces it: the process
// is SIGSTOPped inside a locked operation, its Redis lease is lost (TTL expiry, or the lock key vanishing as in a Sentinel
// failover that lost it), another instance takes the lock and acts, and then the stale process is resumed.
//
// Every test collects ALL violations first and asserts once, so a failing run shows every broken guarantee at once.
process.env.JWT_SECRET = "cluster-test-secret"
const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")

const { Cluster, available, waitFor, sleep } = require("../helpers/cluster")
const { YClient, until } = require("../helpers/harness")

if (!available()) {
  test("fencing integration", { skip: "SKIPPED: needs MONGOD_BIN (or MONGO_TEST_URI) and redis-server (REDIS_BIN or PATH)" }, () => {})
  return
}

const plain = (content) => (content && content.ops ? content.ops.map((o) => (typeof o.insert === "string" ? o.insert : "")).join("") : "")
const has = (row, s) => Buffer.from(row.update).toString("latin1").includes(s)

test("stale lock holders cannot persist, materialise, restore or acknowledge (durable MongoDB fencing)", { timeout: 300000 }, async (t) => {
  const cl = new Cluster()
  t.after(() => cl.stop())
  await cl.startMongo()
  await cl.startRedis()
  await cl.connectModels()
  await cl.startInstance(0, { ODE_FREEZE: "1" })
  await cl.startInstance(1)
  const { Document, CollabUpdate } = cl.M
  const S0 = cl.socketsFor(0)
  const S1 = cl.socketsFor(1)
  const flag = (suffix = "") => cl.instances[0].freezeFlag + suffix
  const wake = () => process.kill(cl.instances[0].child.pid, "SIGCONT")
  const frozen = () => waitFor(() => cl.procState(0) === "T", 10000, "instance 0 to freeze inside the locked region")
  const LEASE_MS = 1500

  const { createClient } = require("redis")
  const redis = createClient({ url: cl.redisUrl })
  redis.on("error", () => {}) // the server is killed by cl.stop() during teardown
  await redis.connect()
  t.after(() => redis.disconnect().catch(() => {}))

  let n = 0
  async function fixture() {
    const owner = await cl.newUser("owner" + ++n)
    const e1 = await cl.newUser("editor" + n)
    const e2 = await cl.newUser("editor" + n + "b")
    const doc = await Document.create({
      title: "Fence doc " + n,
      owner: owner._id,
      content: { ops: [{ insert: "Shared start\n" }] },
      collaborators: [{ userId: e1._id, role: "editor" }, { userId: e2._id, role: "editor" }],
    })
    return { owner, e1, e2, id: String(doc._id), api0: cl.api(0, owner), api1: cl.api(1, owner) }
  }
  async function checkpoint(f, name, text) {
    if (text !== undefined) await Document.updateOne({ _id: f.id }, { content: { ops: [{ insert: text }] } })
    const r = await f.api1("POST", `/documents/${f.id}/versions`, { name })
    assert.equal(r.status, 201, JSON.stringify(r.body))
    return r.body.versionNumber
  }

  await t.test("H1 a holder that lost its lease during a restore cannot insert an old-epoch row or acknowledge it", async () => {
    const f = await fixture()
    const a = await YClient.open(S0, f.e1, f.id)
    const base = await checkpoint(f, "base")
    fs.writeFileSync(flag(), "1")
    a.insert(0, "A-STALE ")
    await frozen() // holds the lease, epoch already checked (0), about to append
    const r = await f.api1("POST", `/documents/${f.id}/versions/${base}/restore`) // waits out the lease, then epoch 0 -> 1
    assert.equal(r.status, 201, JSON.stringify(r.body))
    wake()
    await a.settled()
    const res = a.results.at(-1)
    const violations = []
    if (res.ok) violations.push(`stale write ACKNOWLEDGED ok (${JSON.stringify(res)})`)
    const old = (await CollabUpdate.find({ documentId: f.id, epoch: 0 })).filter((x) => has(x, "A-STALE"))
    if (old.length) violations.push(`old-epoch row with the stale update was PERSISTED (${old.length})`)
    const doc = await Document.findById(f.id)
    if (doc.restoreCount !== 1) violations.push(`epoch is ${doc.restoreCount}, expected 1`)
    if (plain(doc.content) !== "Shared start\n") violations.push(`content is ${JSON.stringify(plain(doc.content))}`)
    assert.deepEqual(violations, [])
    a.close()
  })

  await t.test("H2 a stale materialize cannot overwrite content written by a restore", async () => {
    const f = await fixture()
    const a = await YClient.open(S0, f.e1, f.id)
    const base = await checkpoint(f, "base")
    fs.writeFileSync(flag(".materialize"), "1")
    a.insert(0, "A-EDIT ")
    assert.equal((await a.settled()).ok, true, "the edit itself is accepted and stored in the log")
    await frozen() // materialize holds the lease and is about to write the (old) text into Document.content
    const r = await f.api1("POST", `/documents/${f.id}/versions/${base}/restore`)
    assert.equal(r.status, 201, JSON.stringify(r.body))
    wake()
    await sleep(1500) // let the stale materialize (and anything it triggers) run to completion
    const doc = await Document.findById(f.id)
    const violations = []
    if (plain(doc.content) !== "Shared start\n") violations.push(`restored content was overwritten by a stale materialize: ${JSON.stringify(plain(doc.content))}`)
    if (doc.restoreCount !== 1) violations.push(`epoch is ${doc.restoreCount}, expected 1`)
    assert.deepEqual(violations, [])
    a.close()
  })

  await t.test("H3 a stale restore cannot bump the epoch or overwrite the content of a newer restore", async () => {
    const f = await fixture()
    const vAlpha = await checkpoint(f, "alpha", "Alpha\n")
    const vBeta = await checkpoint(f, "beta", "Beta\n")
    fs.writeFileSync(flag(".restore"), "1")
    const stale = f.api0("POST", `/documents/${f.id}/versions/${vAlpha}/restore`) // instance 0 freezes right before its epoch bump
    await frozen()
    const newer = await f.api1("POST", `/documents/${f.id}/versions/${vBeta}/restore`) // takes the lock after the lease expires
    assert.equal(newer.status, 201, JSON.stringify(newer.body))
    assert.equal(newer.body.restoreCount, 1)
    wake()
    const s = await stale
    const doc = await Document.findById(f.id)
    const violations = []
    if (s.status === 201) violations.push(`stale restore reported success (${JSON.stringify(s.body)})`)
    if (doc.restoreCount !== 1) violations.push(`epoch is ${doc.restoreCount}, expected 1 (stale restore bumped it)`)
    if (plain(doc.content) !== "Beta\n") violations.push(`content is ${JSON.stringify(plain(doc.content))}, expected the newer restore's "Beta"`)
    assert.deepEqual(violations, [])
  })

  await t.test("H4 a Redis failover that loses the lock key does not authorise the old owner to commit or acknowledge", async () => {
    const f = await fixture()
    const a = await YClient.open(S0, f.e1, f.id)
    const b = await YClient.open(S1, f.e2, f.id)
    fs.writeFileSync(flag(), "1")
    a.insert(0, "A-STALE ")
    await frozen()
    // What a Sentinel promotion that lost the unreplicated lock key looks like to the application: the key is simply gone.
    assert.equal(await redis.del("ode:lock:" + f.id), 1, "instance 0's lock key existed and is now gone")
    assert.ok((await b.sync()).ok, "a second instance takes the lock at once (no waiting for the TTL) and loads the document")
    wake()
    await a.settled()
    const res = a.results.at(-1)
    const violations = []
    if (res.ok) violations.push(`old owner's write ACKNOWLEDGED ok after another instance took the lock (${JSON.stringify(res)})`)
    assert.deepEqual(violations, [])
    // the universal retry (sync) loses nothing and does not duplicate
    a.live = true
    assert.ok((await a.sync()).ok)
    assert.ok(await until(() => a.text() === b.text() && a.text().split("A-STALE").length === 2, 8000), `a=${JSON.stringify(a.text())} b=${JSON.stringify(b.text())}`)
    a.close()
    b.close()
  })
})
