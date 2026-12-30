process.env.JWT_SECRET = "test-secret"
process.env.CLIENT_ORIGIN = "http://localhost:3001"

const test = require("node:test")
const assert = require("node:assert/strict")
const http = require("node:http")
const jwt = require("jsonwebtoken")

const { createStore, install } = require("./helpers/fakeModels")
const store = createStore()
install(store)

const { createApp } = require("../src/server")

let server, base
const tokenFor = (u) => jwt.sign({ userId: String(u._id), email: u.email }, process.env.JWT_SECRET)
const call = (method, path, { user, body } = {}) =>
  fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(user ? { Authorization: `Bearer ${tokenFor(user)}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })

let owner, editor, viewer, stranger, doc

test.before(async () => {
  const { oid } = require("./helpers/fakeModels")
  const mk = (name) => ({ _id: oid(), email: `${name}@x.test`, name })
  ;[owner, editor, viewer, stranger] = ["owner", "editor", "viewer", "stranger"].map(mk)
  store.db.users.push(owner, editor, viewer, stranger)

  doc = await store.Document.create({
    title: "Spec <b>1</b>",
    owner: owner._id,
    content: {
      ops: [
        { insert: "Heading" }, { insert: "\n", attributes: { header: 1 } },
        { insert: "bold", attributes: { bold: true } }, { insert: " <script>x</script>\n" },
      ],
    },
    collaborators: [
      { userId: editor._id, role: "editor" },
      { userId: viewer._id, role: "viewer" },
    ],
  })

  server = http.createServer(createApp())
  await new Promise((r) => server.listen(0, r))
  base = `http://127.0.0.1:${server.address().port}`
})
test.after(() => server.close())

test("rejects unauthenticated access on every data route", async () => {
  for (const [m, p] of [
    ["GET", "/documents"],
    ["GET", `/documents/${doc._id}`],
    ["GET", `/comments/${doc._id}`],
    ["GET", `/export/${doc._id}/markdown`],
    ["POST", "/comments"],
  ]) {
    assert.equal((await call(m, p)).status, 401, `${m} ${p}`)
  }
})

test("users without access cannot read, comment on, or export a document", async () => {
  assert.equal((await call("GET", `/documents/${doc._id}`, { user: stranger })).status, 404)
  assert.equal((await call("GET", `/comments/${doc._id}`, { user: stranger })).status, 404)
  assert.equal((await call("GET", `/export/${doc._id}/markdown`, { user: stranger })).status, 404)
  const r = await call("POST", "/comments", {
    user: stranger,
    body: { documentId: String(doc._id), text: "hi", position: { index: 0, length: 1 } },
  })
  assert.equal(r.status, 404)
})

test("GET document returns the caller's role", async () => {
  for (const [u, role] of [[owner, "owner"], [editor, "editor"], [viewer, "viewer"]]) {
    const r = await call("GET", `/documents/${doc._id}`, { user: u })
    assert.equal(r.status, 200)
    assert.equal((await r.json()).role, role)
  }
})

test("invalid document ids are rejected, not crashed on", async () => {
  assert.equal((await call("GET", "/documents/not-an-id", { user: owner })).status, 404)
  assert.equal((await call("PATCH", "/documents/not-an-id", { user: owner, body: { title: "x" } })).status, 400)
})

test("PATCH is owner-only and whitelisted to title", async () => {
  const bad = await call("PATCH", `/documents/${doc._id}`, { user: editor, body: { title: "Hijack" } })
  assert.equal(bad.status, 404)

  const ok = await call("PATCH", `/documents/${doc._id}`, {
    user: owner,
    body: { title: "Renamed", owner: String(stranger._id), collaborators: [], content: "wipe" },
  })
  assert.equal(ok.status, 200)
  const stored = store.db.documents.find((d) => String(d._id) === String(doc._id))
  assert.equal(stored.title, "Renamed")
  assert.equal(String(stored.owner), String(owner._id))
  assert.equal(stored.collaborators.length, 2)
  assert.notEqual(stored.content, "wipe")
  await call("PATCH", `/documents/${doc._id}`, { user: owner, body: { title: "Spec <b>1</b>" } })
})

test("creating a document ignores client-supplied owner/collaborators", async () => {
  const r = await call("POST", "/documents", {
    user: owner,
    body: { title: "New", owner: String(stranger._id), collaborators: [{ userId: String(stranger._id), role: "editor" }] },
  })
  assert.equal(r.status, 201)
  const created = await r.json()
  assert.equal(created.owner, String(owner._id))
  assert.deepEqual(created.collaborators, [])
})

test("viewers can read but not write comments; authorship comes from the token", async () => {
  const body = { documentId: String(doc._id), text: "Looks good", position: { index: 0, length: 4 }, userId: String(stranger._id) }
  assert.equal((await call("POST", "/comments", { user: viewer, body })).status, 403)

  const r = await call("POST", "/comments", { user: editor, body })
  assert.equal(r.status, 201)
  const stored = store.db.comments[store.db.comments.length - 1]
  assert.equal(String(stored.userId), String(editor._id), "client supplied userId must be ignored")

  assert.equal((await call("GET", `/comments/${doc._id}`, { user: viewer })).status, 200)

  // replies: access is resolved through the comment's document
  const cid = stored._id
  assert.equal((await call("POST", `/comments/${cid}/reply`, { user: viewer, body: { text: "r" } })).status, 403)
  assert.equal((await call("POST", `/comments/${cid}/reply`, { user: stranger, body: { text: "r" } })).status, 404)
  const rep = await call("POST", `/comments/${cid}/reply`, { user: owner, body: { text: "Thanks" } })
  assert.equal(rep.status, 201)
  assert.equal(String(stored.replies[0].userId), String(owner._id))

  const bad = await call("POST", "/comments", { user: editor, body: { ...body, text: "   " } })
  assert.equal(bad.status, 400)
})

test("markdown export renders formatting and a safe filename", async () => {
  const r = await call("GET", `/export/${doc._id}/markdown`, { user: viewer })
  assert.equal(r.status, 200)
  const disposition = r.headers.get("content-disposition")
  assert.match(disposition, /^attachment; filename="Spec .*\.md"/)
  assert.ok(!/[<>]/.test(disposition), "no raw HTML characters in the header")
  const text = await r.text()
  assert.match(text, /^# Heading/m)
  assert.match(text, /\*\*bold\*\*/)
})

test("docx export returns a zip for a viewer", async () => {
  const r = await call("GET", `/export/${doc._id}/docx`, { user: viewer })
  assert.equal(r.status, 200)
  const buf = Buffer.from(await r.arrayBuffer())
  assert.equal(buf.slice(0, 2).toString(), "PK")
})

test("sharing: only the owner, never to self, only viewer/editor", async () => {
  const body = { email: stranger.email, role: "viewer" }
  assert.equal((await call("POST", `/documents/${doc._id}/share`, { user: editor, body })).status, 403)
  assert.equal((await call("POST", `/documents/${doc._id}/share`, { user: owner, body: { email: owner.email } })).status, 400)
  assert.equal((await call("POST", `/documents/${doc._id}/share`, { user: owner, body })).status, 200)
  assert.equal((await call("POST", `/documents/${doc._id}/share`, { user: owner, body })).status, 400)

  const list = await call("GET", `/documents/${doc._id}/share`, { user: owner })
  assert.equal(list.status, 200)
  assert.equal((await call("GET", `/documents/${doc._id}/share`, { user: editor })).status, 404)

  const rm = await call("DELETE", `/documents/${doc._id}/share/${stranger._id}`, { user: owner })
  assert.equal(rm.status, 200)
})
