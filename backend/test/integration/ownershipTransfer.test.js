// Phase 5C ownership transfer on the REAL topology: one mongod, one redis-server, two backend processes, real socket.io clients.
process.env.JWT_SECRET = "cluster-test-secret"
const test = require("node:test")
const assert = require("node:assert/strict")
const { Cluster, available } = require("../helpers/cluster")
const { YClient, until } = require("../helpers/harness")

if (!available()) {
  test("ownership transfer", { skip: "SKIPPED: needs MONGOD_BIN (or MONGO_TEST_URI) and redis-server" }, () => {})
  return
}

test("ownership transfer: validation, authorization, atomicity, live sockets, cross-instance consistency", { timeout: 240000 }, async (t) => {
  const cl = new Cluster()
  t.after(() => cl.stop())
  await cl.startMongo(); await cl.startRedis(); await cl.connectModels()
  await cl.startInstance(0); await cl.startInstance(1)
  const { Document } = cl.M
  const S0 = cl.socketsFor(0), S1 = cl.socketsFor(1)
  let n = 0
  async function fx() {
    n++
    const u = {}
    for (const k of ["owner", "recipient", "editor", "viewer", "outsider", "newbie"]) u[k] = await cl.newUser(k + n)
    const doc = await Document.create({
      title: "Transfer " + n, owner: u.owner._id, content: { ops: [{ insert: "hello\n" }] },
      collaborators: [{ userId: u.recipient._id, role: "commenter" }, { userId: u.editor._id, role: "editor" }, { userId: u.viewer._id, role: "viewer" }],
    })
    const id = String(doc._id)
    const post = (i, who, target, body) => cl.api(i, who)("POST", `/documents/${id}/transfer-ownership`, target === undefined ? body : { userId: String(target._id) })
    const roleOn = async (i, who) => { const r = await cl.api(i, who)("GET", `/documents/${id}`); return r.status === 200 ? r.body.role : r.status }
    return { u, id, post, roleOn }
  }

  await t.test("validation and unauthorized attempts change nothing", async () => {
    const f = await fx(); const { u } = f
    const v = []
    const chk = (label, got, want) => { if (got !== want) v.push(`${label}: ${got} (wanted ${want})`) }
    chk("editor", (await f.post(0, u.editor, u.recipient)).status, 403)
    chk("viewer", (await f.post(1, u.viewer, u.recipient)).status, 403)
    chk("outsider (must not reveal the document)", (await f.post(0, u.outsider, u.recipient)).status, 404)
    chk("anonymous", (await fetch(cl.url(0) + `/documents/${f.id}/transfer-ownership`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userId: String(u.recipient._id) }) })).status, 401)
    chk("missing userId", (await f.post(0, u.owner, undefined, {})).status, 400)
    chk("malformed userId", (await f.post(0, u.owner, undefined, { userId: "nope" })).status, 400)
    chk("to self", (await f.post(0, u.owner, u.owner)).status, 400)
    chk("unknown user", (await f.post(0, u.owner, undefined, { userId: "64b000000000000000000001" })).status, 404)
    chk("bad document id", (await cl.api(0, u.owner)("POST", "/documents/zzz/transfer-ownership", { userId: String(u.recipient._id) })).status, 400)
    chk("missing document", (await cl.api(0, u.owner)("POST", "/documents/64b000000000000000000002/transfer-ownership", { userId: String(u.recipient._id) })).status, 404)
    const d = await Document.findById(f.id)
    chk("owner unchanged", String(d.owner), String(u.owner._id)); chk("collaborators unchanged", d.collaborators.length, 3)
    assert.deepEqual(v, [])
  })

  await t.test("transfer to a collaborator: durable, consistent on both instances, previous owner keeps editing only, live sockets updated on BOTH instances", async () => {
    const f = await fx(); const { u } = f
    const oldOwner0 = await YClient.open(S0, u.owner, f.id)       // old owner on instance 0
    const recipient1 = await YClient.open(S1, u.recipient, f.id)  // recipient on instance 1 (other instance)
    const editor0 = await YClient.open(S0, u.editor, f.id)
    assert.equal(oldOwner0.role, "owner"); assert.equal(recipient1.role, "commenter")
    const r = await f.post(0, u.owner, u.recipient)
    assert.equal(r.status, 200, "transfer must not 500 (regression: Mongoose needs updatePipeline:true for the atomic pipeline update): " + JSON.stringify(r.body))
    assert.equal(r.body.owner, String(u.recipient._id))
    const d = await Document.findById(f.id)
    const roles = Object.fromEntries(d.collaborators.map((c) => [String(c.userId), c.role]))
    const v = []
    if (String(d.owner) !== String(u.recipient._id)) v.push("owner not changed in MongoDB")
    if (roles[String(u.owner._id)] !== "editor") v.push("previous owner is not an editor: " + roles[String(u.owner._id)])
    if (roles[String(u.recipient._id)] !== undefined) v.push("new owner still listed as a collaborator")
    if (roles[String(u.editor._id)] !== "editor" || roles[String(u.viewer._id)] !== "viewer") v.push("other collaborators' roles changed")
    if (d.collaborators.length !== 3) v.push("collaborator count " + d.collaborators.length)
    for (const i of [0, 1]) {
      if ((await f.roleOn(i, u.owner)) !== "editor") v.push(`instance ${i}: old owner role ${await f.roleOn(i, u.owner)}`)
      if ((await f.roleOn(i, u.recipient)) !== "owner") v.push(`instance ${i}: new owner role ${await f.roleOn(i, u.recipient)}`)
    }
    // live sessions on both instances were told (no reconnect needed)
    assert.ok(await until(() => oldOwner0.events.some((e) => e.ev === "role-changed" && e.payload.role === "editor"), 5000), "old owner's live socket (instance 0) was not told")
    assert.ok(await until(() => recipient1.events.some((e) => e.ev === "role-changed" && e.payload.role === "owner"), 5000), "recipient's live socket (instance 1) was not told")
    assert.equal(editor0.events.filter((e) => e.ev === "role-changed").length, 0, "an unaffected collaborator got a spurious role change")
    // previous owner: may still edit, may no longer administer
    oldOwner0.insert(0, "still-editing ")
    assert.equal((await oldOwner0.settled()).ok, true, "previous owner (now editor) can still write")
    assert.equal((await f.post(0, u.owner, u.editor)).status, 403, "previous owner must not be able to transfer again")
    assert.equal((await cl.api(1, u.owner)("POST", `/documents/${f.id}/share`, { email: u.outsider.email, role: "viewer" })).status, 403, "previous owner must not share")
    const del = await cl.api(1, u.owner)("DELETE", `/documents/${f.id}`) // existing behaviour: non-owners get 404 (existence is not revealed)
    assert.ok([403, 404].includes(del.status), "previous owner must not delete, got " + del.status)
    assert.ok(await Document.findById(f.id), "document was deleted by the previous owner")
    // new owner administers from the OTHER instance
    assert.equal((await cl.api(1, u.recipient)("PATCH", `/documents/${f.id}/share/${u.viewer._id}`, { role: "commenter" })).status, 200)
    assert.deepEqual(v, [])
    // revocation: new owner removes the previous owner; the live socket is evicted and cannot write
    assert.equal((await cl.api(0, u.recipient)("DELETE", `/documents/${f.id}/share/${u.owner._id}`)).status, 200)
    assert.ok(await until(() => oldOwner0.events.some((e) => e.ev === "access-revoked"), 5000), "removed ex-owner was not evicted")
    oldOwner0.insert(0, "after-revoke "); await oldOwner0.settled()
    assert.equal(oldOwner0.results.at(-1).ok, false, "evicted ex-owner's write must be refused")
    // reconnect after revocation is refused
    const again = await YClient.open(S0, u.owner, f.id, { sync: false }).catch((e) => ({ role: null, err: e }))
    assert.ok(!again.role, "ex-owner could re-join after being removed")
    for (const c of [oldOwner0, recipient1, editor0]) c.close()
  })

  await t.test("transfer to a non-collaborator works; previous owner becomes editor; reconnecting old owner joins with the new role", async () => {
    const f = await fx(); const { u } = f
    const old = await YClient.open(S1, u.owner, f.id)
    assert.equal((await f.post(1, u.owner, u.newbie)).status, 200)
    const d = await Document.findById(f.id)
    assert.equal(String(d.owner), String(u.newbie._id)); assert.equal(d.collaborators.filter((c) => String(c.userId) === String(u.owner._id)).length, 1)
    old.close()
    const re = await YClient.open(S0, u.owner, f.id)
    assert.equal(re.role, "editor", "reconnecting previous owner must get the editor role on the other instance")
    re.close()
  })

  await t.test("duplicate and racing transfers: exactly one succeeds, no duplicate collaborator entries, a single owner", async () => {
    const f = await fx(); const { u } = f
    const results = await Promise.all([f.post(0, u.owner, u.recipient), f.post(1, u.owner, u.newbie), f.post(0, u.owner, u.editor), f.post(1, u.owner, u.recipient)])
    const codes = results.map((r) => r.status).sort()
    assert.equal(codes.filter((c) => c === 200).length, 1, "exactly one transfer must win: " + codes)
    assert.ok(codes.every((c) => [200, 403, 409].includes(c)), "losers must be explicit refusals: " + codes)
    const d = await Document.findById(f.id)
    const ids = d.collaborators.map((c) => String(c.userId))
    assert.equal(new Set(ids).size, ids.length, "duplicate collaborator entries: " + ids)
    assert.ok(!ids.includes(String(d.owner)), "owner also listed as collaborator")
    assert.equal(d.collaborators.find((c) => String(c.userId) === String(u.owner._id)).role, "editor")
    const first = await f.post(0, u.owner, u.recipient)
    assert.equal(first.status, 403, "the former owner repeating the request is refused")
  })

  await t.test("5D: the LEGACY PATCH role=owner route is atomic too (racing PATCHes and PATCH vs POST: exactly one winner, no stale-owner transfer)", async () => {
    const f = await fx(); const { u } = f
    const patch = (i, who, target) => cl.api(i, who)("PATCH", `/documents/${f.id}/share/${target._id}`, { role: "owner" })
    const results = await Promise.all([patch(0, u.owner, u.recipient), patch(1, u.owner, u.editor), f.post(0, u.owner, u.viewer), patch(1, u.owner, u.recipient), patch(0, u.owner, u.editor), f.post(1, u.owner, u.newbie)])
    const codes = results.map((r) => r.status)
    assert.equal(codes.filter((c) => c === 200).length, 1, "exactly one ownership change may win across both routes and both instances: " + codes)
    assert.ok(codes.every((c) => [200, 403, 404, 409].includes(c)), "losers must be explicit refusals: " + codes)
    const d = await Document.findById(f.id)
    const ids = d.collaborators.map((c) => String(c.userId))
    assert.equal(new Set(ids).size, ids.length, "duplicate collaborator entries: " + ids)
    assert.ok(!ids.includes(String(d.owner)), "owner also listed as collaborator")
    assert.equal(d.collaborators.find((c) => String(c.userId) === String(u.owner._id)).role, "editor")
    // the former owner may not move ownership again through the legacy route
    const again = await patch(0, u.owner, u.recipient)
    assert.ok([403, 404].includes(again.status), "the former owner must be refused, got " + again.status)
    assert.equal(String((await Document.findById(f.id)).owner), String(d.owner), "ownership must not move a second time")
  })
})
