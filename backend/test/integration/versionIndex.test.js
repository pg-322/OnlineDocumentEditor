// REAL MongoDB: revision-number uniqueness + the migration script. Needs MONGOD_BIN or MONGO_TEST_URI.
process.env.JWT_SECRET = "cluster-test-secret"
process.env.LOG_LEVEL = "silent"
const test = require("node:test")
const assert = require("node:assert/strict")
const { Cluster } = require("../helpers/cluster")
const { run, analyze, INDEX_NAME } = require("../../scripts/migrate-version-index")

if (!(process.env.MONGO_TEST_URI || process.env.MONGOD_BIN)) {
  test("revision-number integrity", { skip: "SKIPPED: set MONGOD_BIN or MONGO_TEST_URI" }, () => {})
  return
}

test("revision-number integrity on a real MongoDB", { timeout: 120000 }, async (t) => {
  const cl = new Cluster()
  t.after(() => cl.stop())
  await cl.startMongo()
  await cl.connectModels()
  const { Version, Document } = cl.M
  const db = cl.mongoose.connection.db
  const versions = db.collection("versions")
  const { createVersion } = require("../../src/services/versionService")
  const mk = async (extra = {}) => Document.create({ title: "d", owner: (await cl.newUser("u"))._id, content: { ops: [{ insert: "x\n" }] }, ...extra })
  const quiet = []
  const out = (m) => quiet.push(m)

  await t.test("the schema builds a unique (documentId, versionNumber) index and the database enforces it", async () => {
    await Version.init()
    const idx = (await versions.indexes()).find((i) => i.name === INDEX_NAME)
    assert.ok(idx && idx.unique)
    const d = await mk()
    await Version.create({ documentId: d._id, content: { ops: [] }, versionNumber: 1 })
    await assert.rejects(() => Version.create({ documentId: d._id, content: { ops: [] }, versionNumber: 1 }), /E11000|duplicate/i)
    await Version.create({ documentId: (await mk())._id, content: { ops: [] }, versionNumber: 1 }) // other documents may reuse the number
  })

  await t.test("60 revisions created in parallel get 60 distinct numbers 1..60", async () => {
    const d = await mk()
    const made = await Promise.all(Array.from({ length: 60 }, (_, i) => createVersion(d._id, { ops: [{ insert: "v" + i + "\n" }] }, { userId: d.owner, kind: i % 3 ? "auto" : "checkpoint", name: i % 3 ? undefined : "cp" })))
    const nums = made.map((v) => v.versionNumber).sort((a, b) => a - b)
    assert.deepEqual(nums, Array.from({ length: 60 }, (_, i) => i + 1))
  })

  await t.test("migration: report-only finds legacy duplicates, refuses --apply, then --renumber resolves them without deleting history", async () => {
    await versions.dropIndex(INDEX_NAME)
    const d = await mk({ version: 3 }) // counter (3) lags behind the highest revision (4)
    const now = Date.now()
    const rows = [
      { versionNumber: 1, content: { ops: [{ insert: "first\n" }] }, createdAt: new Date(now - 4000) },
      { versionNumber: 2, content: { ops: [{ insert: "second-A\n" }] }, createdAt: new Date(now - 3000) },
      { versionNumber: 2, content: { ops: [{ insert: "second-B (duplicate)\n" }] }, createdAt: new Date(now - 2000) },
      { versionNumber: 4, content: { ops: [{ insert: "fourth\n" }] }, createdAt: new Date(now - 1000), restoredFrom: 2, kind: "restore" },
    ].map((r) => ({ documentId: d._id, kind: "auto", ...r }))
    await versions.insertMany(rows)

    const report = await run(db, { out })
    assert.equal(report.exitCode, 2)
    assert.equal(report.report.duplicates.length, 1)
    assert.ok(report.report.lagging.some((l) => String(l.documentId) === String(d._id)), "lagging counter detected")
    assert.equal(report.report.ambiguousRestores.length, 1, "restore row pointing at the duplicated number is flagged")
    assert.equal(report.report.indexExists, false)

    const refused = await run(db, { apply: true, out })
    assert.equal(refused.applied, false)
    assert.equal(refused.exitCode, 2)
    assert.equal(await versions.countDocuments({ documentId: d._id }), 4, "nothing changed")
    assert.equal((await versions.indexes()).some((i) => i.name === INDEX_NAME), false)

    const done = await run(db, { apply: true, renumberDuplicates: true, out })
    assert.equal(done.applied, true)
    assert.equal(done.renumbered, 1)
    const after = await versions.find({ documentId: d._id }).sort({ versionNumber: 1 }).toArray()
    assert.equal(after.length, 4, "no revision deleted")
    assert.deepEqual(after.map((v) => v.versionNumber), [1, 2, 4, 5])
    const moved = after.find((v) => v.versionNumber === 5)
    assert.equal(moved.originalVersionNumber, 2)
    assert.equal(moved.content.ops[0].insert, "second-B (duplicate)\n", "content untouched; the LATER duplicate was renumbered")
    assert.equal(after.find((v) => v.versionNumber === 2).content.ops[0].insert, "second-A\n")
    assert.equal((await db.collection("versionmigrationlog").countDocuments({ documentId: d._id })), 1)
    assert.ok((await Document.findById(d._id)).version >= 6, "counter now above every revision, so new numbers cannot collide")
    assert.equal((await versions.indexes()).filter((i) => i.name === INDEX_NAME && i.unique).length, 1)
    // the next revision continues after the highest number
    assert.equal((await createVersion(d._id, { ops: [{ insert: "n\n" }] }, { userId: d.owner })).versionNumber, 6)

    const again = await run(db, { apply: true, renumberDuplicates: true, out })
    assert.deepEqual([again.applied, again.renumbered, again.exitCode], [true, 0, 0], "re-running is a no-op")
  })

  await t.test("rollback restores original numbers from the audit log and drops the unique index", async () => {
    const r = await run(db, { rollback: true, out })
    assert.equal(r.rolledBack, 1)
    assert.equal((await versions.indexes()).some((i) => i.name === INDEX_NAME), false)
    const dup = await versions.aggregate([{ $group: { _id: { d: "$documentId", n: "$versionNumber" }, c: { $sum: 1 } } }, { $match: { c: { $gt: 1 } } }]).toArray()
    assert.equal(dup.length, 1, "the original duplicate is back (history exactly as before the migration)")
    assert.equal(await versions.countDocuments({ originalVersionNumber: { $exists: true } }), 0)
  })

  await t.test("a clean database: apply creates the index, a second apply changes nothing", async () => {
    await versions.deleteMany({})
    const d = await mk()
    await createVersion(d._id, { ops: [{ insert: "a\n" }] }, { userId: d.owner })
    const first = await run(db, { apply: true, out })
    assert.deepEqual([first.applied, first.exitCode], [true, 0])
    const second = await run(db, { apply: true, out })
    assert.deepEqual([second.applied, second.exitCode], [true, 0])
    assert.equal((await analyze(db)).indexExists, true)
  })
})
