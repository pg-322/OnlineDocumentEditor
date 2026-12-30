process.env.JWT_SECRET = "test-secret"
process.env.CLIENT_ORIGIN = "http://localhost:3001"
process.env.LOG_LEVEL = "silent"
process.env.COLLAB_MATERIALIZE_MS = "600000"
process.env.VERSION_MIN_INTERVAL_MS = "0"

const test = require("node:test")
const assert = require("node:assert/strict")

const { createStore, install, oid } = require("./helpers/fakeModels")
const store = createStore()
install(store)
const { createHttpServer } = require("../src/server")
const { makeCaller, makeSockets, delta, YClient } = require("./helpers/harness")

let server, base, io, owner, editor, viewer, stranger, doc
const call = makeCaller(() => base)
const sockets = makeSockets(() => base)

test.before(async () => {
  const mk = (n) => ({ _id: oid(), email: `${n}@x.test`, name: n })
  ;[owner, editor, viewer, stranger] = ["owner", "editor", "viewer", "stranger"].map(mk)
  store.db.users.push(owner, editor, viewer, stranger)
  doc = await store.Document.create({
    title: "Roadmap", owner: owner._id, content: delta("Q4 roadmap for the platform team"),
    snippet: "Q4 roadmap for the platform team", wordCount: 6,
    collaborators: [{ userId: editor._id, role: "editor" }, { userId: viewer._id, role: "viewer" }],
  })
  ;({ server, io } = createHttpServer())
  await new Promise((r) => server.listen(0, r))
  base = `http://127.0.0.1:${server.address().port}`
})
test.after(async () => { sockets.closeAll(); await io.close(); server.close() })

const list = async (u) => (await call("GET", "/documents", { user: u })).json()

test("list: shows snippet + word count, no content, no starredBy leak", async () => {
  const docs = await list(viewer)
  assert.equal(docs.length, 1)
  const d = docs[0]
  assert.equal(d.snippet, "Q4 roadmap for the platform team")
  assert.equal(d.wordCount, 6)
  assert.equal(d.content, undefined)
  assert.equal(d.starredBy, undefined)
  assert.equal(d.starred, false)
})

test("saving keeps the dashboard snippet and word count in sync", async () => {
  const c = await YClient.open(sockets, editor, doc._id)
  c.setText("Updated plan with five words\n")
  assert.equal((await c.settled()).ok, true)
  const d = (await list(owner))[0] // the list refreshes any edits still waiting to be materialised
  assert.equal(d.snippet, "Updated plan with five words")
  assert.equal(d.wordCount, 5)
})

test("star: per user, any member, does not bump 'last modified', strangers refused", async () => {
  const before = (await list(owner))[0].updatedAt
  assert.equal((await call("PUT", `/documents/${doc._id}/star`, { user: viewer, body: { starred: true } })).status, 200)
  assert.equal((await list(viewer))[0].starred, true)
  assert.equal((await list(owner))[0].starred, false, "someone else's star is not mine")
  assert.equal(String((await list(owner))[0].updatedAt), String(before), "starring is not an edit")
  assert.equal((await call("PUT", `/documents/${doc._id}/star`, { user: viewer, body: { starred: false } })).status, 200)
  assert.equal((await list(viewer))[0].starred, false)
  assert.equal((await call("PUT", `/documents/${doc._id}/star`, { user: stranger, body: { starred: true } })).status, 404)
  assert.equal((await call("PUT", `/documents/${doc._id}/star`, { body: { starred: true } })).status, 401)
})

test("duplicate: any reader may copy; copy is private, owned by the caller, with fresh history", async () => {
  await call("POST", `/documents/${doc._id}/versions`, { user: owner, body: { name: "cp" } })
  const r = await call("POST", `/documents/${doc._id}/duplicate`, { user: viewer })
  assert.equal(r.status, 201)
  const copy = await r.json()
  assert.equal(copy.title, "Roadmap (copy)")
  assert.equal(copy.owner, String(viewer._id))
  assert.deepEqual(copy.collaborators, [])
  assert.equal(copy.role, "owner")
  const stored = store.db.documents.find((d) => String(d._id) === copy._id)
  assert.equal(stored.content.ops[0].insert, "Updated plan with five words\n")
  assert.equal(store.db.versions.filter((v) => String(v.documentId) === copy._id).length, 0)
  assert.equal((await call("GET", `/documents/${copy._id}`, { user: owner })).status, 404, "original owner has no access to a viewer's copy")
  assert.equal((await call("POST", `/documents/${doc._id}/duplicate`, { user: stranger })).status, 404)
})

test("deleting a document removes its history and comments (and only those)", async () => {
  const other = await store.Document.create({ title: "Other", owner: owner._id, content: delta("keep") })
  await call("POST", `/documents/${other._id}/versions`, { user: owner, body: { name: "keep me" } })
  await store.Comment.create({ documentId: other._id, userId: owner._id, text: "keep", position: { index: 0, length: 1 } })
  await store.Comment.create({ documentId: doc._id, userId: owner._id, text: "go", position: { index: 0, length: 1 } })

  assert.equal((await call("DELETE", `/documents/${doc._id}`, { user: editor })).status, 404, "only the owner can delete")
  assert.ok(store.db.versions.some((v) => String(v.documentId) === String(doc._id)))

  assert.equal((await call("DELETE", `/documents/${doc._id}`, { user: owner })).status, 204)
  assert.equal(store.db.versions.filter((v) => String(v.documentId) === String(doc._id)).length, 0)
  assert.equal(store.db.comments.filter((c) => String(c.documentId) === String(doc._id)).length, 0)
  assert.equal(store.db.versions.filter((v) => String(v.documentId) === String(other._id)).length, 1)
  assert.equal(store.db.comments.filter((c) => String(c.documentId) === String(other._id)).length, 1)
})

/* ---- extra authorization coverage: duplicate + cascade delete ---------- */

test("duplicate never inherits sharing, stars, comments, history or restore state", async () => {
  const src = await store.Document.create({
    title: "Shared source", owner: owner._id, content: delta("source text"),
    collaborators: [{ userId: editor._id, role: "editor" }, { userId: viewer._id, role: "viewer" }],
    starredBy: [owner._id, editor._id], restoreCount: 3, version: 9,
  })
  await store.Comment.create({ documentId: src._id, userId: owner._id, text: "private note", position: { index: 0, length: 1 } })
  await call("POST", `/documents/${src._id}/versions`, { user: owner, body: { name: "cp" } })

  for (const u of [owner, editor, viewer]) {
    const r = await call("POST", `/documents/${src._id}/duplicate`, { user: u })
    assert.equal(r.status, 201)
    const copy = await r.json()
    const row = store.db.documents.find((d) => String(d._id) === copy._id)
    assert.equal(String(row.owner), String(u._id))
    assert.deepEqual(row.collaborators, [], "no collaborators are copied")
    assert.deepEqual(row.starredBy, [], "stars are not copied")
    assert.equal(row.restoreCount, 0)
    assert.equal(row.version, 1)
    assert.equal(copy.starred, false)
    assert.equal(store.db.comments.filter((c) => String(c.documentId) === copy._id).length, 0)
    assert.equal(store.db.versions.filter((v) => String(v.documentId) === copy._id).length, 0)
    // nobody else (including the source's owner / other collaborators) can open the copy
    for (const other of [owner, editor, viewer, stranger].filter((x) => x !== u)) {
      assert.equal((await call("GET", `/documents/${copy._id}`, { user: other })).status, 404)
    }
  }
  // the source is untouched
  const srcRow = store.db.documents.find((d) => String(d._id) === String(src._id))
  assert.equal(srcRow.collaborators.length, 2)
  assert.equal(srcRow.starredBy.length, 2)
})

test("cascade delete: strangers/editors cannot trigger it; only the deleted document's data goes", async () => {
  const mine = await store.Document.create({ title: "Mine", owner: owner._id, content: delta("a"), collaborators: [{ userId: editor._id, role: "editor" }] })
  const theirs = await store.Document.create({ title: "Mine", owner: stranger._id, content: delta("b") })
  for (const d of [mine, theirs]) {
    await call("POST", `/documents/${d._id}/versions`, { user: d === mine ? owner : stranger, body: { name: "cp" } })
    await store.Comment.create({ documentId: d._id, userId: owner._id, text: "c", position: { index: 0, length: 1 } })
  }
  const count = (coll, d) => store.db[coll].filter((x) => String(x.documentId) === String(d._id)).length

  // wrong users, invalid ids, unauthenticated: nothing is deleted
  assert.equal((await call("DELETE", `/documents/${mine._id}`, { user: stranger })).status, 404)
  assert.equal((await call("DELETE", `/documents/${mine._id}`, { user: editor })).status, 404)
  assert.equal((await call("DELETE", `/documents/${mine._id}`)).status, 401)
  assert.equal((await call("DELETE", `/documents/not-an-id`, { user: owner })).status, 400)
  assert.equal((await call("DELETE", `/documents/${theirs._id}`, { user: owner })).status, 404, "owning a doc with the same title grants nothing")
  assert.equal(count("versions", mine), 1)
  assert.equal(count("comments", mine), 1)
  assert.equal(count("versions", theirs), 1)

  assert.equal((await call("DELETE", `/documents/${mine._id}`, { user: owner })).status, 204)
  assert.equal(count("versions", mine), 0)
  assert.equal(count("comments", mine), 0)
  assert.equal(count("versions", theirs), 1, "another owner's history survives")
  assert.equal(count("comments", theirs), 1)
  assert.ok(store.db.documents.some((d) => String(d._id) === String(theirs._id)))
})

test("saving into a deleted document fails cleanly and leaves no orphan history", async () => {
  const gone = await store.Document.create({ title: "Gone", owner: owner._id, content: delta("x"), collaborators: [{ userId: editor._id, role: "editor" }] })
  const s = await sockets.client(editor)
  const j = await sockets.emitAck(s, "join-document", { documentId: String(gone._id) })
  assert.equal(j.ok, true)
  assert.equal((await call("DELETE", `/documents/${gone._id}`, { user: owner })).status, 204)
  const r = await sockets.emitAck(s, "save-document", { documentId: String(gone._id), data: delta("late"), epoch: j.restoreCount })
  assert.equal(r.ok, false)
  s.disconnect()
  await new Promise((res) => setTimeout(res, 200))
  assert.equal(store.db.versions.filter((v) => String(v.documentId) === String(gone._id)).length, 0)
})
