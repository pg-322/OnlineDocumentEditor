// Phase 5C comment anchoring on the REAL topology (2 backends, mongod, redis, real sockets, real REST).
// Scope note: the editor (Quill 2, no table module) cannot create tables, so "table cell / row" anchoring is exercised on the
// table-LIKE content a user can actually type (plain-text cells and rows); true table nodes do not exist in the product.
// Embeds (images), headings, lists and nested inline formats DO exist and are covered.
process.env.JWT_SECRET = "cluster-test-secret"
const test = require("node:test")
const assert = require("node:assert/strict")
const Y = require("yjs")
const { Cluster, available, sleep } = require("../helpers/cluster")
const { YClient, until } = require("../helpers/harness")

if (!available()) {
  test("comment anchors", { skip: "SKIPPED: needs MONGOD_BIN (or MONGO_TEST_URI) and redis-server" }, () => {})
  return
}
const b64 = (u8) => Buffer.from(u8).toString("base64")
const anchorOf = (c, index, length) => ({
  start: b64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(c.ytext, index, 0))),
  end: b64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(c.ytext, index + length, -1))),
  epoch: c.epoch,
})
const IMG = "data:image/png;base64,iVBORw0KGgo="
const flat = (c) => c.ytext.toDelta().map((o) => (typeof o.insert === "string" ? o.insert : "￼")).join("")

test("comment anchors stay on the intended content through edits, deletes, embeds, reopen and collaboration", { timeout: 240000 }, async (t) => {
  const cl = new Cluster()
  t.after(() => cl.stop())
  await cl.startMongo(); await cl.startRedis(); await cl.connectModels()
  await cl.startInstance(0); await cl.startInstance(1)
  const { Document } = cl.M
  const S0 = cl.socketsFor(0), S1 = cl.socketsFor(1)
  let n = 0
  async function fx() {
    n++
    const a = await cl.newUser("ca" + n), b = await cl.newUser("cb" + n)
    const doc = await Document.create({ title: "anchors " + n, owner: a._id, content: { ops: [{ insert: "\n" }] }, collaborators: [{ userId: b._id, role: "editor" }] })
    const id = String(doc._id)
    const A = await YClient.open(S0, a, id), B = await YClient.open(S1, b, id)
    A.ytext.applyDelta([
      { insert: "Quarterly report" }, { insert: "\n", attributes: { header: 1 } },
      { insert: "Revenue ", attributes: { bold: true } }, { insert: "grew", attributes: { bold: true, italic: true } }, { insert: " strongly" }, { insert: "\n", attributes: { list: "bullet" } },
      { insert: { image: IMG } }, { insert: "\n" },
      { insert: "Region | Sales\nNorth | 120\nSouth | 95\n" },
    ])
    await A.settled()
    assert.ok(await until(() => B.text() === A.text() && flat(B) === flat(A), 5000), "sanity: B sees the rich content")
    return { id, a, b, A, B, apiA: cl.api(0, a), apiB: cl.api(1, b) }
  }
  const find = (c, s) => flat(c).indexOf(s)
  async function comment(f, label, index, length, viaServer = false) {
    const body = { documentId: f.id, text: label, position: { index, length } }
    if (!viaServer) { body.anchor = anchorOf(f.A, index, length); body.quote = flat(f.A).slice(index, index + length) }
    const r = await f.apiA("POST", "/comments", body)
    assert.equal(r.status, 201, JSON.stringify(r.body))
    return r.body
  }
  async function listed(api, f) {
    const r = await api("GET", `/comments/${f.id}`)
    assert.equal(r.status, 200, JSON.stringify(r.body))
    return Object.fromEntries(r.body.map((c) => [c.text, c]))
  }
  const textAt = (c, pos) => (pos ? flat(c).slice(pos.index, pos.index + pos.length) : null)
  const targets = (f) => ({
    "cell": ["North | 120".slice(0, 5), find(f.A, "North"), 5],
    "row": ["row South", find(f.A, "South | 95\n"), "South | 95\n".length],
    "embed": ["embed", find(f.A, "￼"), 1],
    "nested format": ["nested", find(f.A, "grew"), 4],
    "list item": ["list", find(f.A, "Revenue grew strongly"), "Revenue grew strongly".length],
    "heading": ["heading", find(f.A, "Quarterly"), "Quarterly".length],
  })
  const expectedText = (f, label) => ({ cell: "North", row: "South | 95\n", embed: "￼", "nested format": "grew", "list item": "Revenue grew strongly", heading: "Quarterly" })[label]

  await t.test("every anchor type resolves to its content after concurrent edits on both instances, and on reopen", async () => {
    const f = await fx()
    const T = targets(f); const made = {}
    for (const [label, [key, idx, len]] of Object.entries(T)) { assert.ok(idx >= 0, label + " not found"); made[label] = await comment(f, label, idx, len, label === "heading") }
    // concurrent edits from both instances: before everything, inside the nested format, in the table text, around the embed
    f.B.ytext.insert(0, "PREFIX ")
    f.A.ytext.insert(find(f.A, "grew") + 2, "[IN]")      // inside the bold-italic run
    f.B.ytext.insert(find(f.B, "North"), ">> ")           // immediately before the 'cell' range (outside it)
    f.A.ytext.insert(find(f.A, "￼"), "before-image ")
    await Promise.all([f.A.settled(), f.B.settled()])
    assert.ok(await until(() => flat(f.A) === flat(f.B), 8000), "replicas did not converge")
    const v = []
    for (const [name, api] of [["instance 0", f.apiA], ["instance 1", f.apiB]]) {
      const got = await listed(api, f)
      for (const label of Object.keys(T)) {
        const c = got[label]
        if (!c) { v.push(`${name}: comment '${label}' disappeared`); continue }
        if (c.orphaned) { v.push(`${name}: '${label}' wrongly orphaned`); continue }
        const want = expectedText(f, label); const have = textAt(f.A, c.position)
        const ok = label === "nested format" ? have === "gr[IN]ew" : label === "list item" ? have === "Revenue gr[IN]ew strongly" : have === want
        if (!ok) v.push(`${name}: '${label}' drifted: anchored text is ${JSON.stringify(have)}, expected ${JSON.stringify(label === "nested format" ? "gr[IN]ew" : label === "list item" ? "Revenue gr[IN]ew strongly" : want)}`)
      }
    }
    assert.deepEqual(v, [])
    // reopen: brand-new clients on both instances resolve the very same relative positions to the same characters
    const r0 = await YClient.open(S0, f.a, f.id), r1 = await YClient.open(S1, f.b, f.id)
    for (const label of Object.keys(T)) {
      const c = made[label]; const resolve = (cl) => { const s = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(Buffer.from((c.anchor || (await_anchor[label])).start, "base64")), cl.ydoc); return s && s.index }
      const await_anchor = {}
      const idx0 = resolve(r0), idx1 = resolve(r1)
      assert.equal(idx0, idx1, `'${label}': reopened replicas disagree about the anchor`)
    }
    for (const c of [f.A, f.B, r0, r1]) c.close()
  })

  await t.test("edited and deleted anchored content: shrinks, extends, orphans explicitly, never re-attaches to look-alike text", async () => {
    const f = await fx(); const v = []
    const cell = await comment(f, "cell", find(f.A, "North"), 5)
    const img = await comment(f, "img", find(f.A, "￼"), 1)
    const hdr = await comment(f, "hdr", find(f.A, "Quarterly report"), "Quarterly report".length)
    // partial delete of the heading range shrinks it
    f.A.ytext.delete(find(f.A, "Quarterly report") + 9, 7); await f.A.settled()      // removes " report"
    // delete the embed entirely, delete the cell text entirely
    f.B.ytext.delete(find(f.B, "￼"), 1)
    await f.B.settled()
    assert.ok(await until(() => flat(f.A) === flat(f.B), 6000))
    f.A.ytext.delete(find(f.A, "North"), 5); await f.A.settled()
    assert.ok(await until(() => flat(f.A) === flat(f.B), 6000))
    f.A.ytext.insert(find(f.A, " | 120"), "North")                                      // type look-alike text where it used to be
    await f.A.settled()
    assert.ok(await until(() => flat(f.A) === flat(f.B), 6000))
    for (const [name, api] of [["instance 0", f.apiA], ["instance 1", f.apiB]]) {
      const got = await listed(api, f)
      if (!got.hdr || got.hdr.orphaned || textAt(f.A, got.hdr.position) !== "Quarterly") v.push(`${name}: heading comment should shrink to "Quarterly", got ${JSON.stringify(got.hdr && textAt(f.A, got.hdr.position))} orphaned=${got.hdr && got.hdr.orphaned}`)
      if (!got.img) v.push(`${name}: deleted-embed comment was dropped instead of being flagged`)
      else if (got.img.orphaned !== true) v.push(`${name}: comment on a deleted embed not flagged orphaned (position ${JSON.stringify(got.img.position)})`)
      if (!got.cell) v.push(`${name}: deleted-text comment was dropped`)
      else if (got.cell.orphaned !== true) v.push(`${name}: comment on deleted text silently re-attached to ${JSON.stringify(textAt(f.A, got.cell.position))}`)
    }
    assert.deepEqual(v, [])
    f.A.close(); f.B.close()
  })

  await t.test("text typed at the edges is outside the comment; text typed inside extends it; server-derived anchors behave the same", async () => {
    const f = await fx()
    const viaClient = await comment(f, "c1", find(f.A, "Sales"), 5)
    const viaServer = await comment(f, "c2", find(f.A, "Region"), 6, true)
    assert.ok(viaServer.anchor, "server must derive a durable anchor when the caller sends only a position")
    f.A.ytext.insert(find(f.A, "Sales") + 5, "!"); f.A.ytext.insert(find(f.A, "Sales"), "~"); f.A.ytext.insert(find(f.A, "Region") + 3, "-"); await f.A.settled()
    assert.ok(await until(() => flat(f.A) === flat(f.B), 6000))
    const got = await listed(f.apiB, f)
    assert.equal(textAt(f.A, got.c1.position), "Sales", "edge inserts must stay outside")
    assert.equal(textAt(f.A, got.c2.position), "Reg-ion", "an insert inside must extend the range")
    f.A.close(); f.B.close()
  })

  await t.test("after a restore (new epoch) comments are not silently re-pointed at different text", async () => {
    const f = await fx()
    const c = await comment(f, "pre-restore", find(f.A, "North"), 5)
    const v1 = await f.apiA("POST", `/documents/${f.id}/versions`, { name: "keep" }); assert.equal(v1.status, 201)
    f.A.ytext.insert(0, "NEW TEXT BEFORE "); await f.A.settled()
    const r = await f.apiA("POST", `/documents/${f.id}/versions/${v1.body.versionNumber}/restore`); assert.equal(r.status, 201, JSON.stringify(r.body))
    await sleep(500)
    const fresh = await YClient.open(S1, f.b, f.id)
    for (const api of [f.apiA, f.apiB]) {
      const got = (await listed(api, f))["pre-restore"]
      assert.ok(got, "comment dropped by a restore")
      if (!got.orphaned && got.position) assert.equal(flat(fresh).slice(got.position.index, got.position.index + got.position.length), "North", "comment silently drifted onto other text after restore")
    }
    fresh.close(); f.A.close(); f.B.close()
  })
})
