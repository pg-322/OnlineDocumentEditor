// Final product audit: comment resolve / re-open / delete, live "comments-changed" notification, and share-role validation.
// In-memory models (same approach as roles.test.js); the endpoints use no database features beyond find/save/delete.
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
const { makeCaller, makeSockets, until } = require("./helpers/harness")

let srv, port, doc
const call = makeCaller(() => `http://127.0.0.1:${port}`)
const sockets = makeSockets(() => `http://127.0.0.1:${port}`)
const user = (name) => { const u = { _id: oid(), email: `${name}@x.test`, name }; store.db.users.push(u); return u }
const owner = user("owner"), editor = user("editor"), commenter = user("commenter"), viewer = user("viewer"), stranger = user("stranger"), invitee = user("invitee")

test.before(async () => {
  srv = createHttpServer({ limits: { global: { limit: 1e6 }, share: { limit: 1e6 }, write: { limit: 1e6 }, create: { limit: 1e6 } } })
  await new Promise((r) => srv.server.listen(0, r))
  port = srv.server.address().port
  doc = await store.Document.create({
    title: "Comments", owner: owner._id, content: { ops: [{ insert: "hello world\n" }] },
    collaborators: [{ userId: editor._id, role: "editor" }, { userId: commenter._id, role: "commenter" }, { userId: viewer._id, role: "viewer" }],
  })
})
test.after(async () => { sockets.closeAll(); await srv.io.close(); collab._resetForTests() })

const newComment = async (who, text = "note") => {
  const r = await call("POST", "/comments", { user: who, body: { documentId: String(doc._id), text, position: { index: 0, length: 5 } } })
  assert.equal(r.status, 201)
  return String((await r.json())._id)
}

test("resolve / re-open: commenters and up may, viewers and strangers may not; nothing is deleted", async () => {
  const id = await newComment(editor)
  const resolve = (who, resolved) => call("PATCH", `/comments/${id}/resolve`, { user: who, body: { resolved } })
  assert.equal((await resolve(viewer, true)).status, 403)
  assert.equal((await resolve(stranger, true)).status, 404, "a stranger learns nothing")
  assert.equal((await call("PATCH", `/comments/${id}/resolve`, { body: { resolved: true } })).status, 401)
  assert.equal((await resolve(commenter, "yes")).status, 400, "resolved must be a boolean")
  assert.equal((await resolve(commenter, true)).status, 200)
  const stored = store.db.comments.find((c) => String(c._id) === id)
  assert.equal(stored.resolved, true)
  assert.equal(String(stored.resolvedBy), String(commenter._id))
  const list = await (await call("GET", `/comments/${doc._id}`, { user: viewer })).json()
  assert.equal(list.find((c) => c._id === id).resolved, true, "a resolved thread is still returned")
  assert.equal((await resolve(owner, false)).status, 200)
  assert.equal(stored.resolved, false)
  assert.equal(stored.resolvedBy, undefined)
})

test("delete: only the author or the document owner; others cannot erase a comment", async () => {
  const id = await newComment(commenter)
  assert.equal((await call("DELETE", `/comments/${id}`, { user: editor })).status, 403, "an editor cannot delete someone else's comment")
  assert.equal((await call("DELETE", `/comments/${id}`, { user: viewer })).status, 403)
  assert.equal((await call("DELETE", `/comments/${id}`, { user: stranger })).status, 404)
  assert.equal((await call("DELETE", `/comments/${id}`, {})).status, 401)
  assert.equal((await call("DELETE", `/comments/${id}`, { user: commenter })).status, 204, "the author may")
  assert.equal(store.db.comments.some((c) => String(c._id) === id), false)
  assert.equal((await call("DELETE", `/comments/${id}`, { user: commenter })).status, 404, "already gone")

  const second = await newComment(editor)
  assert.equal((await call("DELETE", `/comments/${second}`, { user: owner })).status, 204, "the document owner may delete any comment")
})

test("malformed comment ids are 404, not a server error", async () => {
  for (const [m, p, b] of [["POST", "/comments/not-an-id/reply", { text: "x" }], ["PATCH", "/comments/not-an-id/resolve", { resolved: true }], ["DELETE", "/comments/not-an-id"]]) {
    assert.equal((await call(m, p, { user: owner, body: b })).status, 404, `${m} ${p}`)
  }
})

test("replies still work through the shared access path (and notify)", async () => {
  const id = await newComment(owner)
  assert.equal((await call("POST", `/comments/${id}/reply`, { user: viewer, body: { text: "r" } })).status, 403)
  assert.equal((await call("POST", `/comments/${id}/reply`, { user: stranger, body: { text: "r" } })).status, 404)
  assert.equal((await call("POST", `/comments/${id}/reply`, { user: commenter, body: { text: "  " } })).status, 400)
  assert.equal((await call("POST", `/comments/${id}/reply`, { user: commenter, body: { text: "ok" } })).status, 201)
})

test("every collaborator in the document room is told when comments change; outsiders are not", async () => {
  const ed = await sockets.client(editor), vw = await sockets.client(viewer), out = await sockets.client(stranger)
  for (const s of [ed, vw]) assert.equal((await sockets.emitAck(s, "join-document", { documentId: String(doc._id) })).ok, true)
  assert.equal((await sockets.emitAck(out, "join-document", { documentId: String(doc._id) })).ok, false)
  const seen = { ed: [], vw: [], out: [] }
  ed.on("comments-changed", (e) => seen.ed.push(e)); vw.on("comments-changed", (e) => seen.vw.push(e)); out.on("comments-changed", (e) => seen.out.push(e))

  const id = await newComment(owner, "live")
  await call("POST", `/comments/${id}/reply`, { user: commenter, body: { text: "reply" } })
  await call("PATCH", `/comments/${id}/resolve`, { user: owner, body: { resolved: true } })
  await call("DELETE", `/comments/${id}`, { user: owner })
  assert.ok(await until(() => seen.ed.length === 4 && seen.vw.length === 4, 2000), `got ${seen.ed.length}/${seen.vw.length}`)
  assert.deepEqual(seen.ed.map((e) => e.kind), ["created", "reply", "resolved", "deleted"])
  assert.equal(seen.ed[0].documentId, String(doc._id))
  assert.equal(seen.out.length, 0, "a user outside the room receives nothing")
})

test("sharing: an unknown role is refused (it used to be granted as editor); commenter can be chosen at invite time", async () => {
  const share = (body) => call("POST", `/documents/${doc._id}/share`, { user: owner, body })
  for (const role of ["admin", "owner", "EDITOR", "", 5, null, {}]) {
    assert.equal((await share({ email: invitee.email, role })).status, 400, `role ${JSON.stringify(role)}`)
  }
  assert.equal((await share({ email: 123, role: "viewer" })).status, 400, "non-string email is a 400, not a 500")
  assert.equal((await share({ role: "viewer" })).status, 400)
  assert.equal((await share({ email: "   ", role: "viewer" })).status, 400)
  const stored = store.db.documents.find((d) => String(d._id) === String(doc._id))
  assert.equal(stored.collaborators.some((c) => String(c.userId) === String(invitee._id)), false, "nothing was granted by the refused requests")
  assert.equal((await share({ email: ` ${invitee.email.toUpperCase()} `, role: "commenter" })).status, 200)
  assert.equal(stored.collaborators.find((c) => String(c.userId) === String(invitee._id)).role, "commenter")
})

test("sharing: an omitted role keeps the historical default (editor)", async () => {
  const extra = user("extra")
  assert.equal((await call("POST", `/documents/${doc._id}/share`, { user: owner, body: { email: extra.email } })).status, 200)
  const stored = store.db.documents.find((d) => String(d._id) === String(doc._id))
  assert.equal(stored.collaborators.find((c) => String(c.userId) === String(extra._id)).role, "editor")
})
