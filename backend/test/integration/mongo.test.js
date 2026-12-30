// REAL MongoDB integration tests (no stand-in models).
//
// Needs a MongoDB server. Either:
//   MONGO_TEST_URI=mongodb://127.0.0.1:27017   (a throw-away database name is created and dropped), or
//   MONGOD_BIN=/path/to/mongod                  (a private mongod is started on a random port with a temp dir).
// With neither, every test is SKIPPED (and reported as skipped, never as passed).
process.env.JWT_SECRET = "test-secret"
process.env.CLIENT_ORIGIN = "http://localhost:3001"
process.env.LOG_LEVEL = "silent"
process.env.COLLAB_MATERIALIZE_MS = "600000"
process.env.VERSION_MIN_INTERVAL_MS = "3600000"

const test = require("node:test")
const assert = require("node:assert/strict")
const { spawn } = require("node:child_process")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const net = require("node:net")

const haveDb = !!(process.env.MONGO_TEST_URI || process.env.MONGOD_BIN)
if (!haveDb) {
  test("real MongoDB integration tests", { skip: "SKIPPED: set MONGO_TEST_URI or MONGOD_BIN to run against a real MongoDB server" }, () => {})
} else {
  run()
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
    s.on("error", reject)
  })
}

function run() {
  const mongoose = require("mongoose")
  const User = require("../../src/models/User")
  const Document = require("../../src/models/Document")
  const Version = require("../../src/models/Version")
  const Comment = require("../../src/models/Comment")
  const CollabUpdate = require("../../src/models/CollabUpdate")
  const { createHttpServer } = require("../../src/server")
  const collab = require("../../src/services/collabService")
  const { makeCaller } = require("../helpers/harness")

  let child, dbDir, current
  const ctx = {
    port: 0,
    models: { Document, Version, Comment, CollabUpdate },
    base: () => `http://127.0.0.1:${ctx.port}`,
    newUser: (name) => User.create({ name, email: `${name}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@x.test`, googleId: `g-${name}-${Math.random().toString(36).slice(2)}` }),
    async start() {
      if (!mongoose.connection.readyState) {
        let uri = process.env.MONGO_TEST_URI
        if (!uri) {
          const port = await freePort()
          dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "ode-mongo-"))
          child = spawn(process.env.MONGOD_BIN, ["--dbpath", dbDir, "--port", String(port), "--bind_ip", "127.0.0.1", "--nounixsocket"], { stdio: ["ignore", "pipe", "pipe"] })
          await new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error("mongod did not start")), 30000)
            child.stdout.on("data", (b) => /waiting for connections/i.test(String(b)) && (clearTimeout(t), resolve()))
            child.on("exit", (c) => reject(new Error("mongod exited " + c)))
          })
          uri = `mongodb://127.0.0.1:${port}`
        }
        const name = "ode_test_" + Date.now()
        await mongoose.connect(uri.replace(/\/?$/, "/") + name, { serverSelectionTimeoutMS: 15000 })
        await Promise.all([User, Document, Version, Comment, CollabUpdate].map((m) => m.init()))
      }
      current = createHttpServer({ limits: { global: { limit: 1e6 }, write: { limit: 1e6 }, share: { limit: 1e6 }, create: { limit: 1e6 }, export: { limit: 1e6 } } })
      await new Promise((r) => current.server.listen(0, r))
      ctx.port = current.server.address().port
    },
    async stop(final = true) {
      await current.io.close()
      collab._resetForTests()
      if (final) {
        await mongoose.connection.dropDatabase()
        await mongoose.disconnect()
        if (child) child.kill("SIGTERM")
        if (dbDir) fs.rmSync(dbDir, { recursive: true, force: true })
      }
    },
    async restart() {
      await ctx.stop(false)
      await ctx.start()
    },
  }
  // scenarios call ctx.stop() in test.after: that is the final teardown.

  require("../scenarios/collabScenarios")(test, ctx)

  /* ---- behaviour only a real database can prove ---- */
  const call = makeCaller(() => ctx.base())

  test("MongoDB: indexes exist and the update log round-trips binary data exactly", async () => {
    const idx = await CollabUpdate.collection.indexes()
    assert.ok(idx.some((i) => i.key.documentId === 1 && i.key.epoch === 1 && i.key._id === 1), "collab index")
    const vidx = await Version.collection.indexes()
    // Phase 4: the former non-unique (documentId, versionNumber:-1) index became a UNIQUE (documentId, versionNumber) index
    assert.ok(vidx.some((i) => i.key.documentId === 1 && i.key.versionNumber === 1 && i.unique), "unique version index")
    assert.ok(idx.some((i) => i.unique && i.key.documentId === 1 && i.key.epoch === 1 && i.key.seq === 1), "unique collab log position (fence)")
    const bytes = Buffer.from([0, 1, 2, 250, 251, 252, 255, 0])
    const doc = await Document.create({ title: "bin", owner: new mongoose.Types.ObjectId() })
    const row = await CollabUpdate.create({ documentId: doc._id, epoch: 0, update: bytes })
    const back = await CollabUpdate.findById(row._id)
    assert.ok(Buffer.from(back.update).equals(bytes))
  })

  test("MongoDB: revision numbers are unique and gapless under parallel checkpoint creation ($inc is atomic)", async () => {
    const owner = await ctx.newUser("par-owner")
    const doc = await Document.create({ title: "par", owner: owner._id, content: { ops: [{ insert: "p\n" }] } })
    const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => call("POST", `/documents/${doc._id}/versions`, { user: owner, body: { name: `cp${i}` } })))
    assert.ok(rs.every((r) => r.status === 201))
    const nums = (await Version.find({ documentId: doc._id })).map((v) => v.versionNumber).sort((a, b) => a - b)
    assert.deepEqual(nums, Array.from({ length: 12 }, (_, i) => i + 1))
  })

  test("MongoDB: Version rows are immutable at the schema level", async () => {
    const owner = await ctx.newUser("imm-owner")
    const doc = await Document.create({ title: "imm", owner: owner._id, content: { ops: [{ insert: "i\n" }] } })
    await call("POST", `/documents/${doc._id}/versions`, { user: owner, body: { name: "keep" } })
    const v = await Version.findOne({ documentId: doc._id })
    v.name = "tampered"
    v.content = { ops: [{ insert: "tampered\n" }] }
    await v.save()
    const back = await Version.findById(v._id)
    assert.equal(back.name, "keep")
    assert.equal(back.content.ops[0].insert, "i\n")
  })

  test("MongoDB: restoreCount increments atomically across concurrent restores and no revision is lost", async () => {
    const owner = await ctx.newUser("rest-owner")
    const doc = await Document.create({ title: "rest", owner: owner._id, content: { ops: [{ insert: "r\n" }] } })
    const cp = await (await call("POST", `/documents/${doc._id}/versions`, { user: owner, body: { name: "base" } })).json()
    const rs = await Promise.all([1, 2, 3, 4].map(() => call("POST", `/documents/${doc._id}/versions/${cp.versionNumber}/restore`, { user: owner })))
    assert.ok(rs.every((r) => r.status === 201))
    assert.equal((await Document.findById(doc._id)).restoreCount, 4)
    const versions = await Version.find({ documentId: doc._id })
    assert.equal(versions.filter((v) => v.kind === "restore").length, 4)
    assert.ok(versions.some((v) => v.name === "base"))
  })

  test("MongoDB: cascade delete removes only that document's revisions, comments and collaboration rows", async () => {
    const o1 = await ctx.newUser("cas-1")
    const o2 = await ctx.newUser("cas-2")
    const a = await Document.create({ title: "A", owner: o1._id, content: { ops: [{ insert: "a\n" }] } })
    const b = await Document.create({ title: "B", owner: o2._id, content: { ops: [{ insert: "b\n" }] } })
    for (const [d, u] of [[a, o1], [b, o2]]) {
      await call("POST", `/documents/${d._id}/versions`, { user: u, body: { name: "cp" } })
      await Comment.create({ documentId: d._id, userId: u._id, text: "c", position: { index: 0, length: 1 } })
      await CollabUpdate.create({ documentId: d._id, epoch: 0, update: Buffer.from([0, 0]) })
    }
    assert.equal((await call("DELETE", `/documents/${a._id}`, { user: o2 })).status, 404, "another user cannot delete it")
    assert.equal((await call("DELETE", `/documents/${a._id}`, { user: o1 })).status, 204)
    const count = (M, d) => M.countDocuments({ documentId: d._id })
    for (const M of [Version, Comment, CollabUpdate]) {
      assert.equal(await count(M, a), 0)
      assert.ok((await count(M, b)) >= 1, "the other user's data is intact")
    }
    assert.ok(await Document.findById(b._id))
  })

  test("MongoDB: membership queries — list shows owned + shared documents only, populate returns author names", async () => {
    const o = await ctx.newUser("list-owner")
    const m = await ctx.newUser("list-member")
    const x = await ctx.newUser("list-stranger")
    const shared = await Document.create({ title: "S", owner: o._id, collaborators: [{ userId: m._id, role: "viewer" }], content: { ops: [{ insert: "s\n" }] } })
    await Document.create({ title: "P", owner: o._id, content: { ops: [{ insert: "p\n" }] } })
    const ids = async (u) => (await (await call("GET", "/documents", { user: u })).json()).map((d) => d.title).sort()
    assert.deepEqual(await ids(o), ["P", "S"])
    assert.deepEqual(await ids(m), ["S"])
    assert.deepEqual(await ids(x), [])
    await call("POST", `/documents/${shared._id}/versions`, { user: o, body: { name: "named" } }).then((r) => r.json())
    const list = await (await call("GET", `/documents/${shared._id}/versions`, { user: m })).json()
    assert.equal(list.versions[0].editedBy.name, "list-owner")
    assert.equal((await call("POST", `/documents/${shared._id}/versions`, { user: m, body: { name: "no" } })).status, 403)
  })
}
