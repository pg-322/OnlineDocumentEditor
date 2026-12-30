// Durable comment anchors (Yjs relative positions): in-memory models, real HTTP + socket server, real Yjs documents.
// The same behaviour is exercised against real MongoDB / two instances in test/integration.
process.env.JWT_SECRET = "test-secret"
process.env.CLIENT_ORIGIN = "http://localhost:3001"
process.env.LOG_LEVEL = "silent"
process.env.COLLAB_MATERIALIZE_MS = "600000"
process.env.VERSION_MIN_INTERVAL_MS = "3600000"

const test = require("node:test")
const assert = require("node:assert/strict")
const { createStore, install, oid } = require("./helpers/fakeModels")
const store = createStore()
install(store)
const { createHttpServer } = require("../src/server")
const collab = require("../src/services/collabService")
const { makeCaller, makeSockets, YClient, until, Y } = require("./helpers/harness")

let srv, port, doc
const call = makeCaller(() => `http://127.0.0.1:${port}`)
const sockets = makeSockets(() => `http://127.0.0.1:${port}`)
const mk = (n) => { const u = { _id: oid(), email: n + "@x.test", name: n }; store.db.users.push(u); return u }
const ada = mk("ada"), grace = mk("grace")
const json = async (r) => ({ status: r.status, body: await r.json().catch(() => null) })

const b64 = (u8) => Buffer.from(u8).toString("base64")
/** What the browser does when the user selects [index, index+length) and presses "Comment". */
const anchorOf = (c, index, length) => ({
  start: b64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(c.ytext, index, 0))),
  end: b64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(c.ytext, index + length, -1))),
  epoch: c.epoch,
})
const textOf = (c, p) => c.text().slice(p.index, p.index + p.length)

async function freshDoc(text = "alpha BETA gamma delta\n") {
  const d = await store.Document.create({ title: "A", owner: ada._id, content: { ops: [{ insert: text }] }, collaborators: [{ userId: grace._id, role: "editor" }] })
  doc = String(d._id)
  return d
}
async function comment(c, index, length, text = "note") {
  const quote = c.text().slice(index, index + length)
  const res = await json(await call("POST", "/comments", { user: ada, body: { documentId: doc, text, position: { index, length }, anchor: anchorOf(c, index, length), quote } }))
  assert.equal(res.status, 201, JSON.stringify(res.body))
  return String(res.body._id)
}
const list = async (who = ada) => (await json(await call("GET", `/comments/${doc}`, { user: who }))).body
const find = (arr, id) => arr.find((c) => String(c._id) === id)

test.before(async () => {
  srv = createHttpServer({ limits: { global: { limit: 1e6 }, write: { limit: 1e6 }, share: { limit: 1e6 }, create: { limit: 1e6 } } })
  await new Promise((r) => srv.server.listen(0, r))
  port = srv.server.address().port
})
test.after(async () => { sockets.closeAll(); await srv.io.close(); collab._resetForTests() })

test("anchor follows the text through concurrent inserts before, after and around it", async () => {
  await freshDoc()
  const a = await YClient.open(sockets, ada, doc)
  const g = await YClient.open(sockets, grace, doc)
  const id = await comment(a, 6, 4) // "BETA"
  a.insert(0, "0123 "); g.insert(g.text().length - 1, " tail") // before (by one user) and after (by another), concurrently
  await a.settled(); await g.settled()
  assert.ok(await until(() => a.text() === g.text(), 3000))
  const c = find(await list(), id)
  assert.equal(c.orphaned, false)
  assert.equal(textOf(a, c.position), "BETA")
  // typing INSIDE the selection grows it; typing right at either edge does not
  a.insert(c.position.index + 2, "xx"); await a.settled()
  let c2 = find(await list(), id)
  assert.equal(textOf(a, c2.position), "BExxTA")
  a.insert(c2.position.index, ">>"); a.insert(c2.position.index + c2.position.length + 2, "<<"); await a.settled()
  const c3 = find(await list(), id)
  assert.equal(textOf(a, c3.position), "BExxTA", "edge insertions are outside the anchored text")
  a.close(); g.close()
})

test("partial deletion shrinks the anchor; deleting the whole selection orphans it but keeps the comment and its replies", async () => {
  await freshDoc()
  const a = await YClient.open(sockets, ada, doc)
  const id = await comment(a, 6, 4)
  assert.equal((await json(await call("POST", `/comments/${id}/reply`, { user: ada, body: { text: "a reply" } }))).status, 201)
  a.del(6, 2); await a.settled() // "TA" remains
  assert.equal(textOf(a, find(await list(), id).position), "TA")
  const rest = find(await list(), id).position
  a.del(rest.index, rest.length); await a.settled()
  const c = find(await list(), id)
  assert.equal(c.orphaned, true)
  assert.equal(c.position, null)
  assert.equal(c.text, "note")
  assert.equal(c.quote, "BETA", "the original text is kept to explain what the comment was about")
  assert.equal(c.replies.length, 1)
  assert.equal(c.replies[0].text, "a reply")
  a.close()
})

test("two clients resolve the same anchor to the same characters after arbitrary concurrent edits", async () => {
  const x = new Y.Doc(), y = new Y.Doc()
  const tx = x.getText("content"), ty = y.getText("content")
  tx.insert(0, "the quick brown fox jumps\n")
  Y.applyUpdate(y, Y.encodeStateAsUpdate(x))
  const rel = anchorOf({ ytext: tx, epoch: 0 }, 10, 5) // "brown"
  const abs = (doc, t, a) => {
    const s = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(new Uint8Array(Buffer.from(a.start, "base64"))), doc)
    const e = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(new Uint8Array(Buffer.from(a.end, "base64"))), doc)
    return t.toString().slice(s.index, e.index)
  }
  tx.insert(0, "AAA "); tx.delete(4, 3) // x edits the front
  ty.insert(12, "[mid]"); ty.insert(ty.length - 1, "!!") // y edits elsewhere
  Y.applyUpdate(y, Y.encodeStateAsUpdate(x)); Y.applyUpdate(x, Y.encodeStateAsUpdate(y))
  assert.equal(tx.toString(), ty.toString())
  assert.equal(abs(x, tx, rel), abs(y, ty, rel))
  assert.ok(abs(x, tx, rel).includes("brown") || abs(x, tx, rel).includes("[mid]"))
})

test("an offline client's edits made before the anchored text merge on reconnect without moving the anchor off its text", async () => {
  await freshDoc()
  const a = await YClient.open(sockets, ada, doc)
  const g = await YClient.open(sockets, grace, doc)
  const id = await comment(a, 6, 4)
  g.goOffline()
  g.insert(0, "OFFLINE PREFIX ")
  a.insert(0, "ONLINE ")
  await a.settled()
  await g.goOnline()
  assert.ok(await until(() => a.text() === g.text(), 4000))
  assert.equal(textOf(a, find(await list(), id).position), "BETA")
  a.close(); g.close()
})

test("anchors the server builds itself (API callers without a Yjs document) behave the same; legacy comments are upgraded in place", async () => {
  await freshDoc()
  const a = await YClient.open(sockets, ada, doc)
  const r = await json(await call("POST", "/comments", { user: ada, body: { documentId: doc, text: "via api", position: { index: 6, length: 4 } } }))
  assert.equal(r.status, 201)
  assert.equal(r.body.quote, "BETA")
  const legacy = await store.Comment.create({ documentId: store.db.documents.find((d) => String(d._id) === doc)._id, userId: ada._id, text: "old style", position: { index: 0, length: 5 } }) // Phase <=3 shape
  await list() // first read freezes the legacy comment's stored range into an anchor
  a.insert(0, ">> "); await a.settled()
  const all = await list()
  assert.equal(textOf(a, find(all, String(r.body._id)).position), "BETA")
  assert.equal(textOf(a, find(all, String(legacy._id)).position), "alpha", "legacy comment now tracks its text too")
  assert.equal(find(all, String(legacy._id)).text, "old style")
  assert.ok(store.db.comments.find((c) => String(c._id) === String(legacy._id)).anchor, "anchor persisted")
  a.close()
})

test("malformed or stale anchors are rejected; comment permissions are unchanged", async () => {
  await freshDoc()
  const a = await YClient.open(sockets, ada, doc)
  const good = anchorOf(a, 0, 5)
  const post = (anchor) => call("POST", "/comments", { user: ada, body: { documentId: doc, text: "x", position: { index: 0, length: 5 }, anchor } })
  assert.equal((await post({ ...good, start: "not-base64-!!" })).status, 400)
  assert.equal((await post({ ...good, epoch: "x" })).status, 400)
  assert.equal((await post({ ...good, epoch: good.epoch + 7 })).status, 409)
  assert.equal((await post(good)).status, 201)
  const stranger = mk("stranger")
  assert.equal((await call("POST", "/comments", { user: stranger, body: { documentId: doc, text: "x", position: { index: 0, length: 5 } } })).status, 404)
  a.close()
})

test("after a restore (new epoch) comments are re-anchored by their quoted text, or orphaned when it is gone", async () => {
  await freshDoc("one TWO three\nfour FIVE six\n")
  const a = await YClient.open(sockets, ada, doc)
  const keep = await comment(a, 4, 3, "on TWO")      // text also exists in the restored version
  const gone = await comment(a, 19, 4, "on FIVE")     // will not exist after the restore
  assert.equal((await json(await call("POST", `/documents/${doc}/versions`, { user: ada, body: { name: "base" } }))).status, 201)
  a.insert(0, "NEW LINE\n"); await a.settled()
  // the base version contained both; restore a version that lacks FIVE: edit then checkpoint, then restore the older one
  a.del(a.text().indexOf("FIVE"), 4); await a.settled()
  assert.equal((await json(await call("POST", `/documents/${doc}/versions`, { user: ada, body: { name: "no-five" } }))).status, 201)
  const versions = (await json(await call("GET", `/documents/${doc}/versions`, { user: ada }))).body.versions
  const target = versions.find((v) => v.name === "no-five")
  assert.equal((await json(await call("POST", `/documents/${doc}/versions/${target.versionNumber}/restore`, { user: ada }))).status, 201)
  const after = await list()
  const k = find(after, keep), gn = find(after, gone)
  const fresh = await YClient.open(sockets, ada, doc) // new epoch
  assert.equal(k.orphaned, false)
  assert.equal(textOf(fresh, k.position), "TWO")
  assert.equal(gn.orphaned, true, "its text no longer exists")
  assert.equal(gn.text, "on FIVE", "the comment itself is never lost")
  // and the relocated anchor now follows edits in the NEW epoch
  fresh.insert(0, "zzz "); await fresh.settled()
  assert.equal(textOf(fresh, find(await list(), keep).position), "TWO")
  a.close(); fresh.close()
})
