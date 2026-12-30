// Collaboration scenarios shared by two suites:
//   test/collab.test.js            - against the in-memory model stand-ins (fast, no database)
//   test/integration/mongo.test.js - against a REAL MongoDB server
// They only use the public HTTP/socket surface and the Mongoose model API, so the same
// assertions hold for both. Only the second suite exercises real MongoDB behaviour.
const assert = require("node:assert/strict")
const { makeCaller, makeSockets, until, YClient, Y } = require("../helpers/harness")

module.exports = function registerScenarios(test, ctx) {
  const { Document, Version, Comment, CollabUpdate } = ctx.models
  const call = makeCaller(() => ctx.base())
  const sockets = makeSockets(() => ctx.base())
  const collab = () => require("../../src/services/collabService")
  let owner, editor, viewer, commenter, stranger

  const newDoc = (title, text = "start\n", extra = {}) =>
    Document.create({
      title,
      owner: owner._id,
      content: { ops: [{ insert: text }] },
      collaborators: [
        { userId: editor._id, role: "editor" },
        { userId: viewer._id, role: "viewer" },
        { userId: commenter._id, role: "commenter" },
      ],
      ...extra,
    })
  const rowsOf = (d) => CollabUpdate.find({ documentId: d._id })
  const versionsOf = (d) => Version.find({ documentId: d._id }).sort({ versionNumber: 1 })
  const contentOf = async (d) => (await Document.findById(d._id)).content
  const textOf = (content) => (content.ops || []).map((o) => o.insert).join("")
  const open = (user, d, opts) => YClient.open(sockets, user, d._id, opts)
  const same = async (...clients) => until(() => clients.every((c) => c.text() === clients[0].text()))

  test.before(async () => {
    await ctx.start()
    ;[owner, editor, viewer, commenter, stranger] = await Promise.all(["owner", "editor", "viewer", "commenter", "stranger"].map((n) => ctx.newUser(n)))
  })
  test.after(async () => {
    sockets.closeAll()
    await ctx.stop()
  })

  /* ---------------------------------------------------------- concurrent editing */

  test("concurrent insertions in separate ranges both survive and clients converge", async () => {
    const d = await newDoc("Separate", "hello world\n")
    const a = await open(owner, d)
    const b = await open(editor, d)
    a.insert(0, "AAA ")
    b.insert(b.text().length - 1, " BBB")
    await a.settled()
    await b.settled()
    assert.ok(await same(a, b))
    assert.equal(a.text(), "AAA hello world BBB\n")
    await collab().flush(d._id)
    assert.equal(textOf(await contentOf(d)), "AAA hello world BBB\n")
    a.close()
    b.close()
  })

  test("overlapping edits at the same position and overlapping deletions converge without loss of either insertion", async () => {
    const d = await newDoc("Overlap", "0123456789\n")
    const a = await open(owner, d)
    const b = await open(editor, d)
    a.live = false
    b.live = false // make the edits truly concurrent
    a.insert(5, "<A>")
    b.insert(5, "<B>")
    a.del(1, 3) // "123"
    b.del(2, 3) // "234": overlaps a's deletion on "23"
    a.live = true
    b.live = true
    await a.sync()
    await b.sync()
    await a.sync()
    assert.ok(await same(a, b))
    assert.ok(a.text().includes("<A>") && a.text().includes("<B>"), `both concurrent insertions survive: ${JSON.stringify(a.text())}`)
    assert.equal(a.text().replace("<A>", "").replace("<B>", ""), "056789\n", "the union of the overlapping deletions is applied exactly once")
    await collab().flush(d._id)
    assert.equal(textOf(await contentOf(d)), a.text())
    a.close()
    b.close()
  })

  test("parallel updates from many editors are all persisted (concurrent persistence)", async () => {
    const d = await newDoc("Parallel", "\n")
    const users = [owner, editor, owner, editor, owner, editor]
    const clients = await Promise.all(users.map((u) => open(u, d)))
    clients.forEach((c, i) => c.insert(0, `[c${i}]`))
    await Promise.all(clients.map((c) => c.settled()))
    assert.ok(await same(...clients))
    for (let i = 0; i < clients.length; i++) assert.ok(clients[0].text().includes(`[c${i}]`), `edit ${i} was lost`)
    const rows = await rowsOf(d)
    assert.ok(rows.length >= clients.length, "every update is in the durable log")
    clients.forEach((c) => c.close())
  })

  /* ------------------------------------------------------------ offline / reconnect */

  test("offline edits are kept locally, then merge with concurrent online edits after reconnection", async () => {
    const d = await newDoc("Offline", "base\n")
    const a = await open(owner, d)
    const b = await open(editor, d)
    a.goOffline()
    a.insert(0, "offline-A ")
    a.insert(a.text().length - 1, " tail-A")
    b.insert(4, " online-B")
    await b.settled()
    assert.equal(a.text().includes("online-B"), false, "A has not seen B's edit while offline")
    const res = await a.goOnline()
    assert.equal(res.ok, true)
    await a.settled()
    assert.ok(await same(a, b))
    for (const part of ["offline-A", "tail-A", "online-B", "base"]) assert.ok(a.text().includes(part), `missing ${part}: ${JSON.stringify(a.text())}`)
    await collab().flush(d._id)
    assert.equal(textOf(await contentOf(d)), a.text())
    a.close()
    b.close()
  })

  test("duplicate, delayed and out-of-order updates are safe", async () => {
    const d = await newDoc("Ordering", "x\n")
    const a = await open(owner, d)
    const b = await open(editor, d)
    const ups = []
    a.ydoc.on("update", (u, o) => o !== "remote" && ups.push(u))
    a.live = false
    a.insert(0, "one ")
    a.insert(4, "two ")
    assert.equal(ups.length, 2)
    const send = (u) => sockets.emitAck(a.s, "yjs-update", { documentId: String(d._id), epoch: a.epoch, update: Buffer.from(u) })
    assert.equal((await send(ups[1])).ok, true, "a dependent update that arrives first is accepted (and kept) until its predecessor shows up")
    assert.equal((await send(ups[0])).ok, true)
    assert.equal((await send(ups[0])).ok, true, "a replay is acknowledged")
    const rows = (await rowsOf(d)).length
    assert.equal((await send(ups[1])).ok, true)
    assert.equal((await rowsOf(d)).length, rows, "replays are not stored again")
    assert.ok(await until(() => b.text() === "one two x\n"))
    // A fresh reader reconstructs exactly the same text from the log.
    const c = await open(viewer, d)
    assert.equal(c.text(), "one two x\n")
    ;[a, b, c].forEach((x) => x.close())
  })

  /* ----------------------------------------------------------------- durability */

  test("acknowledged updates survive a backend restart (rebuilt from the update log)", async () => {
    const d = await newDoc("Restart", "persist me\n")
    const a = await open(owner, d)
    a.insert(0, "typed before restart: ")
    assert.equal((await a.settled()).ok, true) // acknowledged => stored
    a.close()
    await ctx.restart() // new server process state; rooms are gone, database remains
    const b = await open(editor, d)
    assert.equal(b.text(), "typed before restart: persist me\n")
    b.insert(b.text().length - 1, "!")
    assert.equal((await b.settled()).ok, true)
    await collab().flush(d._id)
    assert.equal(textOf(await contentOf(d)), "typed before restart: persist me!\n")
    b.close()
  })

  test("a client that crashed before sending can resync later without losing the server state", async () => {
    const d = await newDoc("Crash", "server text\n")
    const a = await open(owner, d)
    a.live = false
    a.insert(0, "never sent ")
    a.close() // "browser crash": the unsent edit is gone from this client's memory
    const b = await open(editor, d)
    assert.equal(b.text(), "server text\n")
    b.insert(0, "after ")
    assert.equal((await b.settled()).ok, true)
    b.close()
  })

  test("the update log is compacted and the document still loads identically", async () => {
    process.env.COLLAB_COMPACT_EVERY = "8"
    try {
      const d = await newDoc("Compact", "c\n")
      const a = await open(owner, d)
      for (let i = 0; i < 20; i++) {
        a.insert(0, `${i}.`)
        await a.settled()
      }
      const before = a.text()
      assert.ok((await rowsOf(d)).length < 20, "rows were merged")
      a.close()
      await ctx.restart()
      const b = await open(editor, d)
      assert.equal(b.text(), before)
      b.close()
    } finally {
      delete process.env.COLLAB_COMPACT_EVERY
    }
  })

  /* --------------------------------------------------------------- authorisation */

  test("viewers and commenters cannot edit; strangers cannot read or write (server-enforced)", async () => {
    const d = await newDoc("Perms", "secret\n")
    const o = await open(owner, d)
    for (const u of [viewer, commenter]) {
      const c = await open(u, d)
      assert.equal(c.text(), "secret\n", "read-only roles can read")
      c.insert(0, "hack")
      const res = await c.settled()
      assert.equal(res.code, "forbidden")
      c.close()
    }
    const s = await sockets.client(stranger)
    assert.equal((await sockets.emitAck(s, "join-document", { documentId: String(d._id) })).ok, false)
    await collab().flush(d._id)
    assert.equal(textOf(await contentOf(d)), "secret\n")
    assert.equal(o.text(), "secret\n")
    o.close()
  })

  test("role downgrade while connected: the next edit is refused and the client is told", async () => {
    const d = await newDoc("Downgrade", "d\n")
    const e = await open(editor, d)
    const o = await open(owner, d)
    e.insert(0, "ok ")
    assert.equal((await e.settled()).ok, true)
    const r = await call("PATCH", `/documents/${d._id}/share/${editor._id}`, { user: owner, body: { role: "viewer" } })
    assert.equal(r.status, 200)
    assert.ok(await until(() => e.events.some((x) => x.ev === "role-changed" && x.payload.role === "viewer")))
    e.insert(0, "blocked ")
    const res = await e.settled()
    assert.equal(res.ok, false)
    assert.equal(res.code, "forbidden")
    assert.equal(o.text(), "ok d\n", "the refused edit never reached other users")
    // still a reader: sees later edits
    o.insert(0, "owner ")
    await o.settled()
    assert.ok(await until(() => e.text().includes("owner ")), "a downgraded user can still read live updates")
    ;[e, o].forEach((x) => x.close())
  })

  test("member removed while connected loses read and write access immediately", async () => {
    const d = await newDoc("Removal", "r\n")
    const e = await open(editor, d)
    const o = await open(owner, d)
    assert.equal((await call("DELETE", `/documents/${d._id}/share/${editor._id}`, { user: owner })).status, 200)
    assert.ok(await until(() => e.events.some((x) => x.ev === "access-revoked")))
    o.insert(0, "after-removal ")
    await o.settled()
    await new Promise((r) => setTimeout(r, 150))
    assert.equal(e.text().includes("after-removal"), false, "no further updates reach the removed user")
    e.insert(0, "x")
    assert.equal((await e.settled()).ok, false)
    const sync = await sockets.emitAck(e.s, "yjs-sync", { documentId: String(d._id), stateVector: Buffer.from(Y.encodeStateVector(new Y.Doc())) })
    assert.equal(sync.ok, false)
    assert.equal((await call("GET", `/documents/${d._id}`, { user: editor })).status, 404)
    ;[e, o].forEach((x) => x.close())
  })

  test("deleting a document with active sockets closes them and removes all collaboration data", async () => {
    const d = await newDoc("Doomed", "bye\n")
    const keep = await newDoc("Keeper", "stay\n")
    const k = await open(owner, keep)
    k.insert(0, "kept ")
    await k.settled()
    const e = await open(editor, d)
    const o = await open(owner, d)
    o.insert(0, "x")
    await o.settled()
    await Comment.create({ documentId: d._id, userId: owner._id, text: "c", position: { index: 0, length: 1 } })
    await call("POST", `/documents/${d._id}/versions`, { user: owner, body: { name: "cp" } })
    assert.ok((await rowsOf(d)).length > 0)

    assert.equal((await call("DELETE", `/documents/${d._id}`, { user: owner })).status, 204)
    assert.ok(await until(() => e.events.some((x) => x.ev === "document-deleted")))
    e.insert(0, "zombie")
    assert.equal((await e.settled()).ok, false)
    assert.equal((await rowsOf(d)).length, 0)
    assert.equal((await versionsOf(d)).length, 0)
    assert.equal((await Comment.find({ documentId: d._id })).length, 0)
    assert.ok((await rowsOf(keep)).length > 0, "another document's collaboration data is untouched")
    assert.equal(k.text(), "kept stay\n")
    ;[e, o, k].forEach((x) => x.close())
  })

  /* ------------------------------------------------- history, restore, epoch */

  test("revisions number from 1; a checkpoint taken right after typing contains that typing", async () => {
    const d = await newDoc("Numbers", "n\n")
    const a = await open(editor, d)
    a.insert(0, "fresh typing ")
    await a.settled() // not yet materialised (long materialise delay in tests)
    const cp = await (await call("POST", `/documents/${d._id}/versions`, { user: editor, body: { name: "now" } })).json()
    // Materialising the typing took the first automatic revision (#1); the checkpoint is #2.
    assert.equal(cp.versionNumber, 2)
    const all = await versionsOf(d)
    assert.deepEqual(all.map((v) => [v.versionNumber, v.kind]), [[1, "auto"], [2, "checkpoint"]])
    const got = await (await call("GET", `/documents/${d._id}/versions/2`, { user: viewer })).json()
    assert.equal(textOf(got.content), "fresh typing n\n")
    const cp2 = await (await call("POST", `/documents/${d._id}/versions`, { user: owner, body: { name: "again" } })).json()
    assert.equal(cp2.versionNumber, 3)
    assert.equal((await call("POST", `/documents/${d._id}/versions`, { user: viewer, body: { name: "no" } })).status, 403)
    assert.equal((await call("POST", `/documents/${d._id}/versions`, { user: commenter, body: { name: "no" } })).status, 403)
    assert.equal((await call("GET", `/documents/${d._id}/versions`, { user: stranger })).status, 404)
    a.close()
  })

  test("restore while another editor has the document open: epoch bumps, stale clients are refused, history is kept", async () => {
    const d = await newDoc("RestoreLive", "original\n")
    const cp = await (await call("POST", `/documents/${d._id}/versions`, { user: owner, body: { name: "orig" } })).json()
    const a = await open(editor, d)
    const b = await open(owner, d)
    a.insert(0, "edited ")
    await a.settled()
    assert.ok(await until(() => b.text() === "edited original\n"))

    const restored = b.events.length
    const r = await call("POST", `/documents/${d._id}/versions/${cp.versionNumber}/restore`, { user: owner })
    assert.equal(r.status, 201)
    const out = await r.json()
    assert.equal(out.restoreCount, 1)
    assert.ok(await until(() => a.events.some((x) => x.ev === "document-restored")))
    assert.ok(b.events.length > restored)

    // A still holds the old epoch: its next update is refused and does not touch the restored text.
    a.insert(0, "stale typing ")
    const res = await a.settled()
    assert.equal(res.ok, false)
    assert.equal(res.code, "stale")
    assert.equal(res.restoreCount, 1)
    // Resyncing with the old epoch is refused too (the client must start a fresh doc).
    assert.equal((await sockets.emitAck(a.s, "yjs-sync", { documentId: String(d._id), epoch: 0, stateVector: Buffer.from(Y.encodeStateVector(a.ydoc)) })).code, "stale")

    const fresh = await open(editor, d)
    assert.equal(fresh.epoch, 1)
    assert.equal(fresh.text(), "original\n")
    fresh.insert(fresh.text().length - 1, " + new")
    assert.equal((await fresh.settled()).ok, true)

    const versions = await versionsOf(d)
    assert.deepEqual(versions.map((v) => v.kind), ["checkpoint", "auto", "restore"], "checkpoint kept, pre-restore snapshot of the live edit, then the restore")
    assert.equal(textOf(versions[1].content), "edited original\n")
    assert.equal(textOf(versions[2].content), "original\n")
    const rows = await rowsOf(d)
    assert.ok(rows.every((x) => x.epoch === 1), "old epoch's update log was retired")
    ;[a, b, fresh].forEach((x) => x.close())
  })

  test("duplicate copies collaborative content, isolates ownership and sharing, and starts a fresh log", async () => {
    const d = await newDoc("Original", "shared text\n")
    const a = await open(editor, d)
    a.insert(0, "live ")
    await a.settled()
    const r = await call("POST", `/documents/${d._id}/duplicate`, { user: viewer })
    assert.equal(r.status, 201)
    const copy = await r.json()
    assert.equal(copy.owner, String(viewer._id))
    assert.deepEqual(copy.collaborators, [])
    const stored = await Document.findById(copy._id)
    assert.equal(textOf(stored.content), "live shared text\n", "unmaterialised collaboration edits are included in the copy")
    assert.equal((await versionsOf({ _id: copy._id })).length, 0)
    assert.equal((await rowsOf({ _id: copy._id })).length, 0)
    assert.equal((await call("GET", `/documents/${copy._id}`, { user: owner })).status, 404)
    a.close()
  })

  test("star and unstar are per user and never alter content or collaboration data", async () => {
    const d = await newDoc("Starry", "s\n")
    const before = (await rowsOf(d)).length
    assert.equal((await call("PUT", `/documents/${d._id}/star`, { user: viewer, body: { starred: true } })).status, 200)
    const mine = await (await call("GET", "/documents", { user: viewer })).json()
    const theirs = await (await call("GET", "/documents", { user: owner })).json()
    assert.equal(mine.find((x) => x._id === String(d._id)).starred, true)
    assert.equal(theirs.find((x) => x._id === String(d._id)).starred, false)
    assert.equal((await call("PUT", `/documents/${d._id}/star`, { user: viewer, body: { starred: false } })).status, 200)
    assert.equal((await call("GET", "/documents", { user: viewer }).then((r) => r.json())).find((x) => x._id === String(d._id)).starred, false)
    assert.equal((await rowsOf(d)).length, before)
    assert.equal((await call("PUT", `/documents/${d._id}/star`, { user: stranger, body: { starred: true } })).status, 404)
  })

  test("export and reads see collaboration edits that were not yet materialised", async () => {
    const d = await newDoc("Fresh", "old\n")
    const a = await open(editor, d)
    a.insert(0, "NEWEST ")
    await a.settled()
    const md = await (await call("GET", `/export/${d._id}/markdown`, { user: viewer })).text()
    assert.ok(md.includes("NEWEST old"), md)
    const got = await (await call("GET", `/documents/${d._id}`, { user: viewer })).json()
    assert.equal(textOf(got.content), "NEWEST old\n")
    a.close()
  })
}
