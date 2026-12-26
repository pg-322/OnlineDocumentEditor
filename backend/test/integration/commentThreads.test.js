// Final product audit: comment threads on the REAL topology (2 backends, mongod, redis, real sockets, real REST).
// Why this exists: reply authors were "Unknown user" on a real database because the reply schema had no `ref: "User"`
// (in-memory models cannot show that), and comment changes must reach collaborators on the OTHER backend instance.
process.env.JWT_SECRET = "cluster-test-secret"
const test = require("node:test")
const assert = require("node:assert/strict")
const { Cluster, available } = require("../helpers/cluster")
const { until } = require("../helpers/harness")

if (!available()) {
  test("comment threads", { skip: "SKIPPED: needs MONGOD_BIN (or MONGO_TEST_URI) and redis-server" }, () => {})
  return
}

test("replies carry their author, resolve/delete work across instances, and changes are announced to the other instance", { timeout: 120000 }, async (t) => {
  const cl = new Cluster()
  t.after(() => cl.stop())
  await cl.startMongo(); await cl.startRedis(); await cl.connectModels()
  await cl.startInstance(0); await cl.startInstance(1)
  const { Document, Comment } = cl.M
  const owner = await cl.newUser("own"), editor = await cl.newUser("edi"), viewer = await cl.newUser("vie"), stranger = await cl.newUser("str")
  const doc = await Document.create({ title: "threads", owner: owner._id, content: { ops: [{ insert: "hello world\n" }] }, collaborators: [{ userId: editor._id, role: "editor" }, { userId: viewer._id, role: "viewer" }] })
  const id = String(doc._id)
  const apiOwner = cl.api(0, owner), apiEditor = cl.api(1, editor), apiViewer = cl.api(1, viewer), apiStranger = cl.api(1, stranger)

  // the owner (instance 0) listens; the other instance does the changes
  const S0 = cl.socketsFor(0)
  const sock = await S0.client(owner)
  assert.equal((await S0.emitAck(sock, "join-document", { documentId: id })).ok, true)
  const seen = []
  sock.on("comments-changed", (e) => seen.push(e.kind))

  const created = await apiOwner("POST", "/comments", { documentId: id, text: "first", position: { index: 0, length: 5 } })
  assert.equal(created.status, 201)
  const cid = created.body._id
  assert.equal((await apiEditor("POST", `/comments/${cid}/reply`, { text: "reply from instance 1" })).status, 201)
  assert.equal((await apiViewer("POST", `/comments/${cid}/reply`, { text: "nope" })).status, 403)

  const list = await apiViewer("GET", `/comments/${id}`)
  assert.equal(list.status, 200)
  const reply = list.body[0].replies[0]
  assert.equal(reply.userId && reply.userId.name, editor.name, "the reply must name its author (populate needs the ref)")
  assert.equal(typeof reply.userId, "object")

  // resolve through instance 1, read through instance 0
  assert.equal((await apiViewer("PATCH", `/comments/${cid}/resolve`, { resolved: true })).status, 403)
  assert.equal((await apiStranger("PATCH", `/comments/${cid}/resolve`, { resolved: true })).status, 404)
  assert.equal((await apiEditor("PATCH", `/comments/${cid}/resolve`, { resolved: true })).status, 200)
  const after = (await apiOwner("GET", `/comments/${id}`)).body[0]
  assert.equal(after.resolved, true)
  assert.equal(String(after.resolvedBy), String(editor._id))
  assert.equal((await apiOwner("PATCH", `/comments/${cid}/resolve`, { resolved: false })).status, 200)
  assert.equal((await apiOwner("GET", `/comments/${id}`)).body[0].resolved, false)

  // delete: an editor who is not the author may not; the owner may
  assert.equal((await apiEditor("DELETE", `/comments/${cid}`)).status, 403)
  assert.equal((await apiOwner("DELETE", `/comments/${cid}`)).status, 204)
  assert.equal(await Comment.countDocuments({ documentId: doc._id }), 0)
  assert.equal((await apiOwner("DELETE", `/comments/${cid}`)).status, 404)
  assert.equal((await apiOwner("POST", "/comments/not-an-id/reply", { text: "x" })).status, 404)

  // every change made on instance 1 reached the owner's socket on instance 0 (socket.io redis adapter)
  assert.ok(await until(() => ["created", "reply", "resolved", "reopened", "deleted"].every((k) => seen.includes(k)), 5000), `announcements seen: ${seen.join(",")}`)
  sock.disconnect()
})
