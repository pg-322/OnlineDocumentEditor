process.env.JWT_SECRET = "test-secret"
process.env.CLIENT_ORIGIN = "http://localhost:3001"
process.env.LOG_LEVEL = "silent"
process.env.COLLAB_MATERIALIZE_MS = "600000" // tests flush explicitly

const test = require("node:test")
const assert = require("node:assert/strict")

const { createStore, install, oid } = require("./helpers/fakeModels")
const store = createStore()
install(store)
const { createHttpServer } = require("../src/server")
const { makeCaller, makeSockets, until, delta, YClient, Y } = require("./helpers/harness")
const collab = require("../src/services/collabService")

let server, base, io
const call = makeCaller(() => base)
const sockets = makeSockets(() => base)
let owner, editor, viewer, commenter, stranger, doc

const INTERVAL_LONG = "3600000"
const setInterval_ = (v) => { process.env.VERSION_MIN_INTERVAL_MS = v }
const versionsOf = (d = doc) => store.db.versions.filter((v) => String(v.documentId) === String(d._id))
const docRow = (d = doc) => store.db.documents.find((x) => String(x._id) === String(d._id))

async function newDoc(title, content, extra = {}) {
  return store.Document.create({
    title, owner: owner._id, content,
    collaborators: [
      { userId: editor._id, role: "editor" },
      { userId: viewer._id, role: "viewer" },
      { userId: commenter._id, role: "commenter" },
    ],
    ...extra,
  })
}
async function joined(user, d = doc) {
  const c = await YClient.open(sockets, user, d._id)
  assert.equal(c.role !== null, true)
  return c
}
// Replace the whole shared text (like the old full-document save), wait for the
// server to acknowledge it, then materialise Document.content deterministically.
async function save(c, text, d = doc) {
  const str = typeof text === "string" ? text : text.ops.map((o) => o.insert).join("")
  c.setText(str.endsWith("\n") ? str : str + "\n")
  const res = await c.settled()
  await collab.flush(d._id)
  return res
}

test.before(async () => {
  const mk = (n) => ({ _id: oid(), email: `${n}@x.test`, name: n })
  ;[owner, editor, viewer, commenter, stranger] = ["owner", "editor", "viewer", "commenter", "stranger"].map(mk)
  store.db.users.push(owner, editor, viewer, commenter, stranger)
  ;({ server, io } = createHttpServer())
  await new Promise((r) => server.listen(0, r))
  base = `http://127.0.0.1:${server.address().port}`
})
test.after(async () => { sockets.closeAll(); await io.close(); server.close() })

/* ---------------------------------------------------------------- permissions */

test("every version route requires authentication", async () => {
  doc = await newDoc("Perm", delta("hello"))
  const id = doc._id
  for (const [m, p] of [
    ["GET", `/documents/${id}/versions`],
    ["GET", `/documents/${id}/versions/1`],
    ["GET", `/documents/${id}/versions/1/compare`],
    ["POST", `/documents/${id}/versions`],
    ["POST", `/documents/${id}/versions/1/restore`],
  ]) assert.equal((await call(m, p)).status, 401, `${m} ${p}`)
})

test("permissions: strangers 404; viewers/commenters read-only; editors and owners write", async () => {
  doc = await newDoc("Perm2", delta("hello"))
  const id = doc._id
  const cp = await call("POST", `/documents/${id}/versions`, { user: editor, body: { name: "First" } })
  assert.equal(cp.status, 201)

  for (const u of [stranger]) {
    assert.equal((await call("GET", `/documents/${id}/versions`, { user: u })).status, 404)
    assert.equal((await call("GET", `/documents/${id}/versions/2`, { user: u })).status, 404)
    assert.equal((await call("GET", `/documents/${id}/versions/2/compare`, { user: u })).status, 404)
    assert.equal((await call("POST", `/documents/${id}/versions`, { user: u, body: { name: "x" } })).status, 404)
    assert.equal((await call("POST", `/documents/${id}/versions/2/restore`, { user: u })).status, 404)
  }
  const vn = (await cp.json()).versionNumber
  for (const u of [viewer, commenter]) {
    assert.equal((await call("GET", `/documents/${id}/versions`, { user: u })).status, 200, "may inspect history")
    assert.equal((await call("GET", `/documents/${id}/versions/${vn}`, { user: u })).status, 200)
    assert.equal((await call("GET", `/documents/${id}/versions/${vn}/compare`, { user: u })).status, 200)
    assert.equal((await call("POST", `/documents/${id}/versions`, { user: u, body: { name: "no" } })).status, 403)
    assert.equal((await call("POST", `/documents/${id}/versions/${vn}/restore`, { user: u })).status, 403)
  }
  assert.equal((await call("POST", `/documents/${id}/versions`, { user: owner, body: { name: "Owner cp" } })).status, 201)
  assert.equal((await call("GET", `/documents/not-an-id/versions`, { user: owner })).status, 404)
  assert.equal((await call("GET", `/documents/${id}/versions/abc`, { user: owner })).status, 400)
})

test("history is append-only: no update or delete endpoints exist", async () => {
  doc = await newDoc("Immutable", delta("x"))
  const cp = await (await call("POST", `/documents/${doc._id}/versions`, { user: owner, body: { name: "A" } })).json()
  for (const m of ["PUT", "PATCH", "DELETE"]) {
    const r = await call(m, `/documents/${doc._id}/versions/${cp.versionNumber}`, { user: owner, body: { name: "B" } })
    assert.ok([404, 405].includes(r.status), `${m} -> ${r.status}`)
  }
  assert.equal(versionsOf().find((v) => v.versionNumber === cp.versionNumber).name, "A")
})

/* ---------------------------------------------------- checkpoints + listing */

test("named checkpoints: validation, author, ordering, pagination, no content in list", async () => {
  doc = await newDoc("Checkpoints", delta("one two three"))
  const id = doc._id
  assert.equal((await call("POST", `/documents/${id}/versions`, { user: owner, body: {} })).status, 400)
  assert.equal((await call("POST", `/documents/${id}/versions`, { user: owner, body: { name: "   " } })).status, 400)
  assert.equal((await call("POST", `/documents/${id}/versions`, { user: owner, body: { name: "x".repeat(81) } })).status, 400)

  const made = []
  for (const [u, name] of [[owner, "  Draft 1  "], [editor, "Draft 2"], [owner, "Draft 3"]]) {
    const r = await call("POST", `/documents/${id}/versions`, { user: u, body: { name } })
    assert.equal(r.status, 201)
    made.push(await r.json())
  }
  assert.equal(made[0].name, "Draft 1", "name is trimmed")
  assert.equal(made[0].kind, "checkpoint")
  assert.equal(made[0].wordCount, 3)
  assert.equal(made[1].editedBy.name, "editor", "author is recorded from the token")
  assert.ok(made[0].versionNumber < made[1].versionNumber && made[1].versionNumber < made[2].versionNumber)
  assert.equal(made[0].content, undefined)

  const list = await (await call("GET", `/documents/${id}/versions`, { user: viewer })).json()
  assert.deepEqual(list.versions.map((v) => v.name), ["Draft 3", "Draft 2", "Draft 1"], "newest first")
  assert.equal(list.hasMore, false)
  assert.ok(list.versions.every((v) => v.content === undefined))
  assert.ok(list.versions.every((v) => v.createdAt && v.editedBy && v.editedBy.name))

  const p1 = await (await call("GET", `/documents/${id}/versions?limit=2`, { user: owner })).json()
  assert.equal(p1.versions.length, 2)
  assert.equal(p1.hasMore, true)
  const p2 = await (await call("GET", `/documents/${id}/versions?limit=2&before=${p1.versions[1].versionNumber}`, { user: owner })).json()
  assert.deepEqual(p2.versions.map((v) => v.name), ["Draft 1"])
  assert.equal(p2.hasMore, false)

  const one = await (await call("GET", `/documents/${id}/versions/${made[0].versionNumber}`, { user: viewer })).json()
  assert.equal(one.content.ops[0].insert, "one two three\n")
  assert.equal((await call("GET", `/documents/${id}/versions/9999`, { user: owner })).status, 404)
})

test("inspecting a revision never changes the live document", async () => {
  doc = await newDoc("Inspect", delta("live text"))
  const cp = await (await call("POST", `/documents/${doc._id}/versions`, { user: owner, body: { name: "snap" } })).json()
  const before = JSON.stringify(docRow().content)
  await call("GET", `/documents/${doc._id}/versions/${cp.versionNumber}`, { user: owner })
  await call("GET", `/documents/${doc._id}/versions/${cp.versionNumber}/compare`, { user: owner })
  assert.equal(JSON.stringify(docRow().content), before)
})

/* --------------------------------------------------------- snapshot policy */

test("policy: first save snapshots; later saves inside the interval and unchanged saves do not", async () => {
  setInterval_(INTERVAL_LONG)
  doc = await newDoc("Policy", undefined)
  const c = await joined(editor)
  assert.equal(versionsOf().length, 0)

  assert.equal((await save(c, "first")).ok, true)
  assert.equal(versionsOf().length, 1, "first save creates the initial revision")
  assert.equal(versionsOf()[0].kind, "auto")

  assert.equal((await save(c, "second")).ok, true)
  assert.equal(versionsOf().length, 1, "changed content inside the interval: no new revision")

  setInterval_("0")
  assert.equal((await save(c, "second")).ok, true)
  assert.equal(versionsOf().length, 2, "interval elapsed + content differs from latest revision")
  assert.equal((await save(c, "second")).ok, true)
  assert.equal(versionsOf().length, 2, "identical content never creates a duplicate")
  assert.equal((await save(c, "third")).ok, true)
  assert.equal(versionsOf().length, 3)

  const nums = versionsOf().map((v) => v.versionNumber)
  assert.deepEqual(nums, [...nums].sort((a, b) => a - b), "numbers strictly increase")
  assert.equal(new Set(nums).size, nums.length, "no duplicate numbers")
})

test("policy: blank documents never get automatic snapshots", async () => {
  setInterval_("0")
  doc = await newDoc("Blank", undefined)
  const c = await joined(editor)
  assert.equal((await save(c, "\n")).ok, true)
  assert.equal((await save(c, { ops: [] })).ok, true)
  assert.equal((await save(c, "   \n\n")).ok, true)
  assert.equal(versionsOf().length, 0)
})

test("policy: leaving the document snapshots the final saved state", async () => {
  setInterval_(INTERVAL_LONG)
  doc = await newDoc("SessionEnd", undefined)
  const a = await joined(editor)
  const b = await joined(owner)
  await save(a, "v1")
  await save(a, "v2 final text")
  assert.equal(versionsOf().length, 1)

  a.s.disconnect()
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(versionsOf().length, 1, "another editor is still connected: no snapshot yet")

  b.s.disconnect()
  assert.ok(await until(() => versionsOf().length === 2), "last editor left: snapshot of the saved state")
  assert.equal(versionsOf()[1].content.ops[0].insert, "v2 final text\n")
})

test("policy: durable across reads - revisions come back from storage with content intact", async () => {
  setInterval_("0")
  doc = await newDoc("Persist", undefined)
  const c = await joined(editor)
  for (const t of ["alpha", "alpha beta", "alpha beta gamma"]) await save(c, t)
  const list = await (await call("GET", `/documents/${doc._id}/versions`, { user: owner })).json()
  assert.equal(list.versions.length, 3)
  const oldest = list.versions[2].versionNumber
  const got = await (await call("GET", `/documents/${doc._id}/versions/${oldest}`, { user: owner })).json()
  assert.equal(got.content.ops[0].insert, "alpha\n")
  assert.deepEqual(list.versions.map((v) => v.wordCount), [3, 2, 1])
})

/* -------------------------------------------------------------- comparison */

test("compare: inserted, removed and changed text; to=current and to=<version>", async () => {
  setInterval_("0")
  doc = await newDoc("Compare", undefined)
  const c = await joined(editor)
  await save(c, "The quick brown fox jumps over the dog")
  const v1 = versionsOf()[0].versionNumber
  await save(c, "The quick red fox leaps over the lazy dog today")
  const v2 = versionsOf()[1].versionNumber

  const r = await call("GET", `/documents/${doc._id}/versions/${v1}/compare?to=${v2}`, { user: viewer })
  assert.equal(r.status, 200)
  const body = await r.json()
  const text = (type) => body.segments.filter((s) => s.type === type).map((s) => s.text.trim()).join("|")
  assert.match(text("delete"), /brown/)
  assert.match(text("delete"), /jumps/)
  assert.match(text("insert"), /red/)
  assert.match(text("insert"), /leaps/)
  assert.match(text("insert"), /lazy/)
  assert.match(text("insert"), /today/)
  assert.ok(body.segments.some((s) => s.replaced), "a replaced word is flagged as a change")
  assert.ok(body.stats.changed >= 2)
  assert.ok(body.stats.insertedWords >= 4 && body.stats.removedWords >= 2)
  assert.equal(body.stats.identical, false)
  assert.equal(body.segments.map((s) => (s.type === "delete" ? "" : s.text)).join(""), "The quick red fox leaps over the lazy dog today\n", "equal+insert segments rebuild the newer text")
  assert.equal(body.segments.map((s) => (s.type === "insert" ? "" : s.text)).join(""), "The quick brown fox jumps over the dog\n", "equal+delete segments rebuild the older text")

  const cur = await (await call("GET", `/documents/${doc._id}/versions/${v1}/compare`, { user: owner })).json()
  assert.equal(cur.to.current, true)
  assert.ok(cur.stats.insertedWords > 0)

  const same = await (await call("GET", `/documents/${doc._id}/versions/${v2}/compare?to=${v2}`, { user: owner })).json()
  assert.equal(same.stats.identical, true)
  assert.equal(same.stats.insertedWords + same.stats.removedWords, 0)

  assert.equal((await call("GET", `/documents/${doc._id}/versions/${v1}/compare?to=nope`, { user: owner })).status, 400)
  assert.equal((await call("GET", `/documents/${doc._id}/versions/${v1}/compare?to=9999`, { user: owner })).status, 404)
  assert.equal((await call("GET", `/documents/${doc._id}/versions/9999/compare`, { user: owner })).status, 404)
})

test("compare handles empty documents and embeds", async () => {
  doc = await newDoc("EmptyCmp", undefined)
  const empty = await (await call("POST", `/documents/${doc._id}/versions`, { user: owner, body: { name: "empty" } })).json()
  assert.deepEqual(docRow().content ?? null, docRow().content ?? null)
  const stored = versionsOf().find((v) => v.name === "empty")
  assert.deepEqual(stored.content, { ops: [] }, "an empty document checkpoints as empty content")
  assert.equal(empty.wordCount, 0)

  docRow().content = { ops: [{ insert: "text " }, { insert: { image: "data:image/png;base64,AAA" } }, { insert: "\n" }] }
  const r = await (await call("GET", `/documents/${doc._id}/versions/${empty.versionNumber}/compare`, { user: owner })).json()
  assert.ok(r.segments.some((s) => s.type === "insert" && s.text.includes("[image]")))
})

test("compare refuses inputs that are too large", async () => {
  const big = "word ".repeat(250_000) // 1.25 MB each side
  doc = await newDoc("TooBig", delta(big))
  const cp = await (await call("POST", `/documents/${doc._id}/versions`, { user: owner, body: { name: "big" } })).json()
  docRow().content = delta(big + "extra ".repeat(250_000))
  const r = await call("GET", `/documents/${doc._id}/versions/${cp.versionNumber}/compare`, { user: owner })
  assert.equal(r.status, 413)
})

/* ----------------------------------------------------------------- restore */

test("restore adds a new revision and keeps every earlier one untouched", async () => {
  setInterval_("0")
  doc = await newDoc("Restore", undefined)
  const c = await joined(editor)
  await save(c, "original text")
  await save(c, "edited text")
  await save(c, "final text")
  const before = JSON.parse(JSON.stringify(versionsOf()))
  assert.equal(before.length, 3)
  const target = before[0]

  const r = await call("POST", `/documents/${doc._id}/versions/${target.versionNumber}/restore`, { user: owner })
  assert.equal(r.status, 201)
  const out = await r.json()
  assert.equal(out.version.kind, "restore")
  assert.equal(out.version.restoredFrom, target.versionNumber)
  assert.equal(out.version.editedBy.name, "owner")
  assert.equal(out.restoreCount, 1)

  assert.equal(docRow().content.ops[0].insert, "original text\n", "live content is the restored content")
  const after = versionsOf()
  assert.equal(after.length, before.length + 1, "exactly one new revision (current state was already snapshotted)")
  assert.deepEqual(JSON.parse(JSON.stringify(after.slice(0, before.length))), before, "no earlier revision was modified or removed")
  assert.ok(out.version.versionNumber > Math.max(...before.map((v) => v.versionNumber)))
  assert.deepEqual(after[after.length - 1].content, target.content)
})

test("restore preserves unsnapshotted current content first", async () => {
  setInterval_(INTERVAL_LONG)
  doc = await newDoc("PreRestore", undefined)
  const c = await joined(editor)
  await save(c, "kept v1") // initial snapshot
  await save(c, "unsnapshotted work") // inside interval: not a revision
  assert.equal(versionsOf().length, 1)

  const r = await call("POST", `/documents/${doc._id}/versions/${versionsOf()[0].versionNumber}/restore`, { user: editor })
  assert.equal(r.status, 201)
  const contents = versionsOf().map((v) => v.content.ops[0].insert)
  assert.deepEqual(contents, ["kept v1\n", "unsnapshotted work\n", "kept v1\n"], "pre-restore snapshot keeps the work that was about to be replaced")
  assert.deepEqual(versionsOf().map((v) => v.kind), ["auto", "auto", "restore"])
})

test("restore: unknown version 404, bad number 400, and restoring twice is safe", async () => {
  setInterval_("0")
  doc = await newDoc("Restore2", delta("base"))
  const cp = await (await call("POST", `/documents/${doc._id}/versions`, { user: owner, body: { name: "base" } })).json()
  assert.equal((await call("POST", `/documents/${doc._id}/versions/9999/restore`, { user: owner })).status, 404)
  assert.equal((await call("POST", `/documents/${doc._id}/versions/-1/restore`, { user: owner })).status, 400)
  assert.equal((await call("POST", `/documents/${doc._id}/versions/${cp.versionNumber}/restore`, { user: owner })).status, 201)
  assert.equal((await call("POST", `/documents/${doc._id}/versions/${cp.versionNumber}/restore`, { user: owner })).status, 201)
  assert.equal(docRow().restoreCount, 2)
  assert.equal(versionsOf().filter((v) => v.kind === "restore").length, 2)
})

test("restore broadcasts to open sessions and refuses stale saves from clients that missed it", async () => {
  setInterval_("0")
  doc = await newDoc("Broadcast", undefined)
  const a = await joined(editor)
  const b = await joined(owner)
  await save(a, "version one")
  await save(a, "version two")
  const v1 = versionsOf()[0].versionNumber

  const evt = sockets.once(b.s, "document-restored")
  const r = await call("POST", `/documents/${doc._id}/versions/${v1}/restore`, { user: owner })
  assert.equal(r.status, 201)
  const e = await evt
  assert.equal(e.content.ops[0].insert, "version one\n")
  assert.equal(e.restoreCount, 1)
  assert.equal(e.restoredFrom, v1)

  // client A (stale epoch 0) tries to save its old text
  const stale = await save(a, "version two plus typing")
  assert.equal(stale.ok, false)
  assert.equal(stale.code, "stale")
  assert.equal(docRow().content.ops[0].insert, "version one\n", "restore was not overwritten")

  // a client must start from the restored state (fresh Y.Doc) once it learns the new epoch
  const a2 = await joined(editor)
  assert.equal(a2.epoch, stale.restoreCount)
  assert.equal(a2.text(), "version one\n")
  assert.equal((await save(a2, "continued after restore")).ok, true)
  assert.equal(docRow().content.ops[0].insert, "continued after restore\n")
})

/* ------------------------------------------------------- saves: dedupe etc. */

test("duplicate and replayed updates are applied once and not re-stored or re-relayed", async () => {
  setInterval_("0")
  doc = await newDoc("Dedupe", undefined)
  const c = await joined(editor)
  const o = await joined(owner)
  const d = new Y.Doc()
  Y.applyUpdate(d, Y.encodeStateAsUpdate(c.ydoc))
  let captured
  d.on("update", (u) => { captured = u })
  d.getText("content").insert(0, "applied once ")
  const send = () => sockets.emitAck(c.s, "yjs-update", { documentId: String(doc._id), epoch: c.epoch, update: Buffer.from(captured) })
  assert.equal((await send()).ok, true)
  const rows = store.db.collab.length
  assert.equal((await send()).ok, true, "a replay is acknowledged")
  assert.equal(store.db.collab.length, rows, "...but not stored again")
  await collab.flush(doc._id)
  assert.equal(docRow().content.ops[0].insert, "applied once \n")
  assert.ok(await until(() => o.text() === "applied once \n"))
})

test("a failed persistence is reported to the client and may be retried (no false 'saved')", async () => {
  setInterval_("0")
  doc = await newDoc("PersistFail", undefined)
  const c = await joined(editor)
  store.failCollabCreate = true
  c.insert(0, "will fail ")
  const failed = await c.settled()
  store.failCollabCreate = false
  assert.equal(failed.ok, false)
  assert.equal(failed.code, "persist")
  // the client still has the change; resync pushes it
  await c.sync()
  const retried = c.results[c.results.length - 1]
  assert.equal(retried.ok, true)
  await collab.flush(doc._id)
  assert.equal(docRow().content.ops[0].insert, "will fail \n")
})

test("updates without an epoch are refused (never blind-overwrite)", async () => {
  doc = await newDoc("NoEpoch", delta("keep me"))
  const c = await joined(editor)
  const d = new Y.Doc()
  d.getText("content").insert(0, "clobber")
  const res = await sockets.emitAck(c.s, "yjs-update", { documentId: String(doc._id), update: Buffer.from(Y.encodeStateAsUpdate(d)) })
  assert.equal(res.ok, false)
  await collab.flush(doc._id)
  assert.equal(docRow().content.ops[0].insert, "keep me\n")
})

test("the old save-document event is retired with a clear message", async () => {
  doc = await newDoc("Retired", delta("x"))
  const c = await joined(editor)
  const res = await sockets.emitAck(c.s, "save-document", { documentId: String(doc._id), data: delta("clobber"), epoch: 0 })
  assert.equal(res.ok, false)
  assert.equal(res.code, "upgrade")
  assert.equal(docRow().content.ops[0].insert, "x\n")
})

/* ---------------------------------------------------------- large content */

test("large revisions: 4 MB document saves, snapshots, lists without content, compares and restores", async () => {
  setInterval_("0")
  doc = await newDoc("Large", undefined)
  const c = await joined(editor)
  const line = "lorem ipsum dolor sit amet consectetur ".repeat(10) + "\n"
  const big = { ops: [{ insert: line.repeat(10_000) }] } // ~3.9 MB
  assert.ok(JSON.stringify(big).length > 3_800_000)

  const res = await save(c, big)
  assert.equal(res.ok, true)
  assert.equal(versionsOf().length, 1)

  const list = await call("GET", `/documents/${doc._id}/versions`, { user: owner })
  const listText = await list.text()
  assert.ok(listText.length < 2000, "listing stays small because content is excluded")

  const num = versionsOf()[0].versionNumber
  const got = await (await call("GET", `/documents/${doc._id}/versions/${num}`, { user: viewer })).json()
  assert.equal(got.content.ops[0].insert.length, big.ops[0].insert.length)
  assert.equal(got.wordCount, 600_000)

  const cmp = await call("GET", `/documents/${doc._id}/versions/${num}/compare`, { user: owner })
  assert.equal(cmp.status, 200)
  assert.equal((await cmp.json()).stats.identical, true)

  assert.equal((await call("POST", `/documents/${doc._id}/versions/${num}/restore`, { user: owner })).status, 201)
})

test("revision numbers start at 1 and increase by 1", async () => {
  const d = await newDoc("Numbering", delta("one"))
  const a = await (await call("POST", `/documents/${d._id}/versions`, { user: owner, body: { name: "first" } })).json()
  const b = await (await call("POST", `/documents/${d._id}/versions`, { user: owner, body: { name: "second" } })).json()
  assert.equal(a.versionNumber, 1)
  assert.equal(b.versionNumber, 2)
})
