process.env.JWT_SECRET = "test-secret"
process.env.CLIENT_ORIGIN = "http://localhost:3001"
process.env.LOG_LEVEL = "silent"
process.env.COLLAB_MATERIALIZE_MS = "600000" // tests flush explicitly

const test = require("node:test")
const assert = require("node:assert/strict")
const http = require("node:http")

const { createStore, install, oid } = require("./helpers/fakeModels")
const store = createStore()
install(store)

const collaborationSocket = require("../src/sockets/collaborationSocket")
const collab = require("../src/services/collabService")
const { makeSockets, YClient, until, Y } = require("./helpers/harness")

let server, url, io
const sockets = makeSockets(() => url)
let owner, editor, viewer, stranger, doc

const once = sockets.once
const silent = (s, ev, ms = 300) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms)
    s.once(ev, () => { clearTimeout(t); reject(new Error(`unexpected ${ev}`)) })
  })

test.before(async () => {
  const mk = (n) => ({ _id: oid(), email: `${n}@x.test`, name: n })
  ;[owner, editor, viewer, stranger] = ["owner", "editor", "viewer", "stranger"].map(mk)
  store.db.users.push(owner, editor, viewer, stranger)
  doc = await store.Document.create({
    title: "Shared",
    owner: owner._id,
    content: { ops: [{ insert: "start\n" }] },
    collaborators: [
      { userId: editor._id, role: "editor" },
      { userId: viewer._id, role: "viewer" },
    ],
  })
  server = http.createServer()
  io = collaborationSocket(server)
  await new Promise((r) => server.listen(0, r))
  url = `http://127.0.0.1:${server.address().port}`
})

test.after(async () => {
  sockets.closeAll()
  await io.close()
})

const id = () => String(doc._id)

test("connections without a valid token are refused", async () => {
  await assert.rejects(sockets.client({ _id: "x" }).catch((e) => { throw e }), () => true).catch(() => {})
  const { io: connect } = require("socket.io-client")
  for (const token of [undefined, "garbage"]) {
    await assert.rejects(
      new Promise((resolve, reject) => {
        const s = connect(url, { transports: ["websocket"], auth: { token }, reconnection: false })
        s.on("connect", () => resolve(s))
        s.on("connect_error", reject)
      }),
      /unauthorized/
    )
  }
})

test("a user without access cannot join a document room or sync", async () => {
  const s = await sockets.client(stranger)
  const res = await sockets.emitAck(s, "join-document", { documentId: id() })
  assert.equal(res.ok, false)
  const sync = await sockets.emitAck(s, "yjs-sync", { documentId: id(), stateVector: Buffer.from(Y.encodeStateVector(new Y.Doc())) })
  assert.equal(sync.ok, false)
})

test("legacy document content seeds the shared text; clients receive it on sync", async () => {
  const a = await YClient.open(sockets, owner, id())
  assert.equal(a.text(), "start\n")
  assert.equal(a.role, "owner")
  a.close()
})

test("two independent clients see each other's edits, presence and cursors", async () => {
  const a = await YClient.open(sockets, owner, id(), { join: false })
  const presenceA = once(a.s, "users-present")
  a.wire && (await a.join())
  await presenceA.catch(() => {})
  await a.sync()
  const presence = once(a.s, "users-present")
  const b = new YClient(sockets, editor, id())
  b.s = await sockets.client(editor)
  b.wire()
  assert.equal((await b.join()).role, "editor")
  await b.sync()
  assert.deepEqual((await presence).map((u) => u.name).sort(), ["editor", "owner"])

  a.insert(5, " world")
  await a.settled()
  assert.ok(await until(() => b.text() === "start world\n"), "relay should reach the other editor")

  const cursor = once(a.s, "cursor-update")
  b.s.emit("cursor-move", { documentId: id(), range: { index: 2, length: 0 } })
  const c = await cursor
  assert.equal(c.user.name, "editor")
  assert.equal(c.cursorId, b.s.id)

  const bId = b.s.id
  const removed = once(a.s, "cursor-remove")
  b.close()
  assert.equal(await removed, bId)
  a.close()
})

test("viewers can join and read but cannot push changes (server-side)", async () => {
  const o = await YClient.open(sockets, owner, id())
  const v = await YClient.open(sockets, viewer, id())
  assert.equal(v.role, "viewer")
  assert.equal(v.text(), o.text(), "viewers receive the document")

  const leaked = silent(o.s, "yjs-update")
  v.insert(0, "hack")
  const res = await v.settled()
  await leaked
  assert.equal(res.ok, false)
  assert.equal(res.code, "forbidden")
  await collab.flush(id())
  assert.equal(JSON.stringify(store.db.documents[0].content).includes("hack"), false)
  assert.equal(o.text().includes("hack"), false)
  o.close()
  v.close()
})

test("clients cannot write to a room they did not join (spoofed documentId)", async () => {
  const other = await store.Document.create({ title: "Private", owner: stranger._id, content: { ops: [{ insert: "secret\n" }] } })
  const e = await YClient.open(sockets, editor, id())
  const d = new Y.Doc()
  d.getText("content").insert(0, "pwn")
  const res = await sockets.emitAck(e.s, "yjs-update", { documentId: String(other._id), epoch: 0, update: Buffer.from(Y.encodeStateAsUpdate(d)) })
  assert.equal(res.ok, false)
  const sync = await sockets.emitAck(e.s, "yjs-sync", { documentId: String(other._id), stateVector: Buffer.from(Y.encodeStateVector(new Y.Doc())) })
  assert.equal(sync.ok, false)
  assert.equal(other.content.ops[0].insert, "secret\n")
  e.close()
})

test("editors can persist; invalid payloads are rejected; revisions are throttled", async () => {
  const fresh = await store.Document.create({ title: "Persist", owner: owner._id, content: { ops: [{ insert: "p\n" }] }, collaborators: [{ userId: editor._id, role: "editor" }] })
  const fid = String(fresh._id)
  const e = await YClient.open(sockets, editor, fid)
  const bad = [
    { documentId: fid, epoch: e.epoch, update: Buffer.from([1, 2, 3, 4, 5]) },
    { documentId: fid, epoch: e.epoch, update: null },
    { documentId: fid, epoch: e.epoch, update: "Loading document..." },
    { documentId: fid, update: Buffer.from(Y.encodeStateAsUpdate(new Y.Doc())) }, // no epoch
  ]
  for (const p of bad) assert.equal((await sockets.emitAck(e.s, "yjs-update", p)).ok, false)

  const before = store.db.versions.length
  e.setText("v1\n")
  assert.equal((await e.settled()).ok, true)
  await collab.flush(fid)
  e.setText("v2\n")
  assert.equal((await e.settled()).ok, true)
  await collab.flush(fid)
  assert.equal(fresh.content.ops[0].insert, "v2\n")
  assert.equal(store.db.versions.length - before, 1, "second autosave within the interval must not add a revision")
  e.close()
})

test("a collaborator removed mid-session (no notification) can no longer write", async () => {
  const e = await YClient.open(sockets, editor, id())
  store.db.documents[0].collaborators = store.db.documents[0].collaborators.filter((c) => String(c.userId) !== String(editor._id))
  e.insert(0, "late")
  const res = await e.settled()
  assert.equal(res.ok, false)
  assert.equal(res.code, "forbidden")
  await until(() => e.events.some((x) => x.ev === "access-revoked"))
  assert.ok(e.events.some((x) => x.ev === "access-revoked"), "the socket is evicted from the room")
  await collab.flush(id())
  assert.equal(JSON.stringify(store.db.documents[0].content).includes("late"), false)
  e.close()
})
