// Role management API + live socket effect (in-memory models; the same endpoints run against real MongoDB in test/integration).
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
const { makeCaller, makeSockets, YClient, until } = require("./helpers/harness")

let srv, port
const call = makeCaller(() => `http://127.0.0.1:${port}`)
const sockets = makeSockets(() => `http://127.0.0.1:${port}`)
const user = (name) => { const u = { _id: oid(), email: `${name}@x.test`, name }; store.db.users.push(u); return u }
const owner = user("owner"), editor = user("editor"), viewer = user("viewer"), commenter = user("commenter"), stranger = user("stranger"), second = user("second")
let doc
const patch = (who, target, role) => call("PATCH", `/documents/${doc._id}/share/${target._id}`, { user: who, body: { role } })

test.before(async () => {
  srv = createHttpServer({ limits: { global: { limit: 1e6 }, share: { limit: 1e6 }, write: { limit: 1e6 }, create: { limit: 1e6 } } })
  await new Promise((r) => srv.server.listen(0, r))
  port = srv.server.address().port
  doc = await store.Document.create({
    title: "Roles", owner: owner._id, content: { ops: [{ insert: "hello\n" }] },
    collaborators: [{ userId: editor._id, role: "editor" }, { userId: viewer._id, role: "viewer" }, { userId: commenter._id, role: "commenter" }, { userId: second._id, role: "editor" }],
  })
})
test.after(async () => { sockets.closeAll(); await srv.io.close(); collab._resetForTests() })

test("only the owner may change roles; every other caller is refused server-side", async () => {
  for (const who of [editor, viewer, commenter, stranger]) assert.equal((await patch(who, viewer, "editor")).status, 403, who.name)
  assert.equal((await call("PATCH", `/documents/${doc._id}/share/${viewer._id}`, { body: { role: "editor" } })).status, 401)
  assert.equal((await patch(owner, viewer, "viewer")).status, 200)
})

test("validation: unknown role, unknown member, owner changing their own role", async () => {
  assert.equal((await patch(owner, viewer, "admin")).status, 400)
  assert.equal((await patch(owner, viewer, undefined)).status, 400)
  assert.equal((await patch(owner, stranger, "editor")).status, 404)
  const self = await patch(owner, owner, "viewer")
  assert.equal(self.status, 400)
  assert.equal((await patch(owner, owner, "owner")).status, 400)
  const list = await (await call("GET", `/documents/${doc._id}/share`, { user: owner })).json()
  assert.equal(String(list.owner._id || list.owner), String(owner._id), "owner unchanged")
})

test("downgrade editor -> viewer is immediate on a live socket and the server refuses its writes", async () => {
  const c = await YClient.open(sockets, second, String(doc._id))
  c.insert(0, "ok "); assert.equal((await c.settled()).ok, true)
  assert.equal((await patch(owner, second, "viewer")).status, 200)
  assert.ok(await until(() => c.events.some((e) => e.ev === "role-changed" && e.payload.role === "viewer"), 2000))
  c.insert(0, "no "); const r = await c.settled()
  assert.deepEqual([r.ok, r.code], [false, "forbidden"])
  // and back up again: editing resumes without reconnecting
  assert.equal((await patch(owner, second, "editor")).status, 200)
  assert.ok(await until(() => c.events.filter((e) => e.ev === "role-changed").length >= 2, 2000))
  c.insert(0, "again "); assert.equal((await c.settled()).ok, true)
  c.close()
})

test("ownership transfer: only to an existing collaborator; old owner becomes editor; new owner gains owner powers", async () => {
  assert.equal((await patch(owner, stranger, "owner")).status, 404)
  assert.equal((await patch(editor, viewer, "owner")).status, 403)
  assert.equal((await patch(owner, editor, "owner")).status, 200)
  const fresh = await store.Document.findById(doc._id)
  assert.equal(String(fresh.owner), String(editor._id))
  const former = fresh.collaborators.find((c) => String(c.userId) === String(owner._id))
  assert.equal(former.role, "editor")
  assert.ok(!fresh.collaborators.some((c) => String(c.userId) === String(editor._id)), "new owner is not also a collaborator")
  assert.equal((await patch(owner, viewer, "editor")).status, 403, "former owner can no longer manage sharing")
  assert.equal((await patch(editor, viewer, "commenter")).status, 200, "new owner can")
  assert.equal(((await (await call("GET", `/documents/${doc._id}`, { user: owner })).json()).role), "editor")
})

test("removing a member evicts their live socket", async () => {
  const c = await YClient.open(sockets, commenter, String(doc._id))
  assert.equal((await call("DELETE", `/documents/${doc._id}/share/${commenter._id}`, { user: editor })).status, 200)
  assert.ok(await until(() => c.events.some((e) => e.ev === "access-revoked"), 2000))
  assert.equal((await call("GET", `/documents/${doc._id}`, { user: commenter })).status, 404)
  c.close()
})
