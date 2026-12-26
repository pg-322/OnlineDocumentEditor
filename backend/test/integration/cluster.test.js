// REAL two-backend-instance integration tests.
// Spawns: one mongod, one redis-server and two backend processes (src/server.js), then drives them with real
// socket.io clients. Nothing is mocked. Skipped (visibly) unless MONGOD_BIN (or MONGO_TEST_URI) and a
// redis-server binary (REDIS_BIN or on PATH) are available.
process.env.JWT_SECRET = "cluster-test-secret"
const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")

const { Cluster, available, waitFor, sleep } = require("../helpers/cluster")
const { YClient, until, Y } = require("../helpers/harness")

if (!available()) {
  test("two-instance cluster integration", { skip: "SKIPPED: needs MONGOD_BIN (or MONGO_TEST_URI) and redis-server (REDIS_BIN or PATH)" }, () => {})
  return
}

const plain = (content) => (content && content.ops ? content.ops.map((o) => (typeof o.insert === "string" ? o.insert : "")).join("") : "")
const textOn = async (api, id) => plain((await api("GET", `/documents/${id}`)).body.content)

test("two real backend instances sharing one MongoDB and one Redis", { timeout: 300000 }, async (t) => {
  const cl = new Cluster()
  t.after(() => cl.stop())
  await cl.startMongo()
  await cl.startRedis()
  await cl.connectModels()
  await cl.startInstance(0, { ODE_FREEZE: "1" })
  await cl.startInstance(1)
  const { Document, Version, CollabUpdate } = cl.M
  const S0 = cl.socketsFor(0)
  const S1 = cl.socketsFor(1)

  let n = 0
  async function fixture(extra = {}) {
    const owner = await cl.newUser("owner" + ++n)
    const e1 = await cl.newUser("editor" + n)
    const e2 = await cl.newUser("editor" + n + "b")
    const viewer = await cl.newUser("viewer" + n)
    const doc = await Document.create({
      title: "Cluster doc " + n,
      owner: owner._id,
      content: { ops: [{ insert: "Shared start\n" }] },
      collaborators: [{ userId: e1._id, role: "editor" }, { userId: e2._id, role: "editor" }, { userId: viewer._id, role: "viewer" }],
      ...extra,
    })
    return { owner, e1, e2, viewer, id: String(doc._id), api0: cl.api(0, owner), api1: cl.api(1, owner) }
  }

  await t.test("the share list returns populated names (real populate), so the sharing dialog can label and remove people", async () => {
    const f = await fixture()
    const r = await f.api1("GET", `/documents/${f.id}/share`)
    assert.equal(r.status, 200)
    assert.equal(r.body.owner.name, f.owner.name)
    assert.ok(r.body.collaborators.length === 3 && r.body.collaborators.every((c) => c.user && c.user._id && c.user.name && c.user.email), JSON.stringify(r.body.collaborators))
  })

  await t.test("both instances report ready and expose metrics without sensitive data", async () => {
    for (const i of [0, 1]) {
      const r = await (await fetch(cl.url(i) + "/ready")).json()
      assert.deepEqual({ ready: r.ready, mongo: r.mongo, redis: r.redis }, { ready: true, mongo: "up", redis: "up" })
      const m = await (await fetch(cl.url(i) + "/metrics")).text()
      assert.ok(!/mongodb:|redis:\/\/|secret|token/i.test(m), "metrics must not leak connection strings or secrets")
    }
  })

  await t.test("client A on instance 1 and client B on instance 2 edit concurrently and converge without loss", async () => {
    const f = await fixture()
    const a = await YClient.open(S0, f.e1, f.id)
    const b = await YClient.open(S1, f.e2, f.id)
    assert.equal(a.text(), b.text())
    a.insert(0, "FROM-A ")
    b.insert(b.text().length - 1, " FROM-B")
    await a.settled(); await b.settled()
    assert.ok(await until(() => a.text() === b.text() && a.text().includes("FROM-A") && a.text().includes("FROM-B"), 8000), `no convergence: ${JSON.stringify([a.text(), b.text()])}`)
    // identical on both instances' REST views once materialised, and durable in the shared log
    assert.ok(await until(async () => (await textOn(f.api0, f.id)).includes("FROM-B") && (await textOn(f.api1, f.id)).includes("FROM-A"), 8000))
    assert.equal(await textOn(f.api0, f.id), await textOn(f.api1, f.id))
    const seqs = (await CollabUpdate.find({ documentId: f.id }).sort({ seq: 1 })).map((r) => r.seq)
    assert.equal(new Set(seqs).size, seqs.length, "log positions are unique")
    a.close(); b.close()
  })

  await t.test("updates propagate across instances live (no re-sync) in both directions", async () => {
    const f = await fixture()
    const a = await YClient.open(S0, f.e1, f.id)
    const b = await YClient.open(S1, f.e2, f.id)
    a.insert(0, "ping ")
    await a.settled()
    assert.ok(await until(() => b.text().startsWith("ping "), 5000))
    b.insert(0, "pong ")
    await b.settled()
    assert.ok(await until(() => a.text().startsWith("pong "), 5000))
    a.close(); b.close()
  })

  await t.test("many concurrent writers on both instances: every edit survives and log positions stay unique", async () => {
    const f = await fixture()
    const clients = [await YClient.open(S0, f.e1, f.id), await YClient.open(S1, f.e2, f.id), await YClient.open(S0, f.owner, f.id), await YClient.open(S1, f.owner, f.id)]
    const words = []
    for (let r = 0; r < 12; r++) clients.forEach((c, i) => { const w = `<${i}.${r}>`; words.push(w); c.insert(0, w) })
    await Promise.all(clients.map((c) => c.settled()))
    assert.ok(await until(() => clients.every((c) => words.every((w) => c.text().includes(w))), 15000), "a client is missing an edit")
    assert.equal(new Set(clients.map((c) => c.text())).size, 1)
    const rows = await CollabUpdate.find({ documentId: f.id })
    const seqs = rows.map((r) => r.seq)
    assert.equal(new Set(seqs).size, seqs.length)
    clients.forEach((c) => c.close())
  })

  await t.test("offline edits reconnect to the OTHER instance and merge with edits made meanwhile", async () => {
    const f = await fixture()
    const a = await YClient.open(S0, f.e1, f.id)
    const b = await YClient.open(S1, f.e2, f.id)
    b.goOffline()
    b.insert(0, "OFFLINE-B ")
    a.insert(0, "ONLINE-A ")
    await a.settled()
    // B comes back through instance 1 this time
    b.sockets = S0
    b.s = await S0.client(f.e2)
    b.wire()
    b.live = false
    assert.ok((await b.join()).ok)
    assert.ok((await b.sync()).ok)
    assert.ok(await until(() => a.text() === b.text() && a.text().includes("OFFLINE-B") && a.text().includes("ONLINE-A"), 8000))
    a.close(); b.close()
  })

  await t.test("duplicate and delayed updates are idempotent across instances (stored once)", async () => {
    const f = await fixture()
    const a = await YClient.open(S0, f.e1, f.id)
    const b = await YClient.open(S1, f.e2, f.id)
    const before = await CollabUpdate.countDocuments({ documentId: f.id })
    const doc = new Y.Doc(); Y.applyUpdate(doc, Y.encodeStateAsUpdate(a.ydoc))
    const applyLocal = (u) => Y.applyUpdate(a.ydoc, u, "remote") // a's own editor shows it (no echo back to the sender)
    const sv = Y.encodeStateVector(doc)
    doc.getText("content").insert(0, "ONCE ")
    const upd = Y.encodeStateAsUpdate(doc, sv)
    const send = (c) => c.sockets.emitAck(c.s, "yjs-update", { documentId: f.id, epoch: c.epoch, update: Buffer.from(upd) })
    applyLocal(upd)
    const r1 = await send(a), r2 = await send(b), r3 = await send(a) // same update, three times, two instances
    assert.deepEqual([r1.ok, r2.ok, r3.ok], [true, true, true])
    assert.equal(await CollabUpdate.countDocuments({ documentId: f.id }), before + 1, "stored exactly once")
    assert.ok(await until(() => a.text().startsWith("ONCE ") && b.text().startsWith("ONCE "), 5000))
    assert.equal(a.text().split("ONCE").length, 2, "applied once")
    a.close(); b.close()
  })

  await t.test("role downgrade made on instance 1 takes effect at once for a socket on instance 2", async () => {
    const f = await fixture()
    const b = await YClient.open(S1, f.e2, f.id)
    b.insert(0, "allowed ")
    assert.equal((await b.settled()).ok, true)
    const res = await f.api0("PATCH", `/documents/${f.id}/share/${f.e2._id}`, { role: "viewer" })
    assert.equal(res.status, 200)
    assert.ok(await until(() => b.events.some((e) => e.ev === "role-changed" && e.payload.role === "viewer"), 5000), "role-changed reached the other instance")
    b.insert(0, "forbidden ")
    const r = await b.settled()
    assert.deepEqual([r.ok, r.code], [false, "forbidden"])
    assert.ok(!(await textOn(f.api1, f.id)).includes("forbidden"))
    b.close()
  })

  await t.test("member removed on instance 2 loses a socket held on instance 1", async () => {
    const f = await fixture()
    const a = await YClient.open(S0, f.e1, f.id)
    assert.equal((await f.api1("DELETE", `/documents/${f.id}/share/${f.e1._id}`)).status, 200)
    assert.ok(await until(() => a.events.some((e) => e.ev === "access-revoked"), 5000))
    a.insert(0, "after removal ")
    const r = await a.settled()
    assert.equal(r.ok, false)
    assert.ok(["forbidden", "not-joined"].includes(r.code), "evicted from the room, writes refused: " + r.code)
    assert.ok(!(await textOn(f.api1, f.id)).includes("after removal"))
    assert.equal((await cl.api(0, f.e1)("GET", `/documents/${f.id}`)).status, 404)
    a.close()
  })

  await t.test("document deleted on one instance closes sockets on the other and removes its log", async () => {
    const f = await fixture()
    const a = await YClient.open(S0, f.e1, f.id)
    const b = await YClient.open(S1, f.e2, f.id)
    a.insert(0, "x"); await a.settled()
    assert.ok([200, 204].includes((await f.api1("DELETE", `/documents/${f.id}`)).status))
    assert.ok(await until(() => a.events.some((e) => e.ev === "document-deleted") && b.events.some((e) => e.ev === "document-deleted"), 5000))
    assert.equal(await CollabUpdate.countDocuments({ documentId: f.id }), 0)
    assert.equal(await Document.countDocuments({ _id: f.id }), 0)
    a.insert(0, "y")
    assert.equal((await a.settled()).ok, false)
    a.close(); b.close()
  })

  await t.test("restore with editors on different instances: new epoch everywhere, stale clients refused, revisions unique", async () => {
    const f = await fixture()
    const a = await YClient.open(S0, f.e1, f.id)
    const b = await YClient.open(S1, f.e2, f.id)
    a.insert(0, "first "); await a.settled()
    assert.equal((await f.api0("POST", `/documents/${f.id}/versions`, { name: "v-first" })).status, 201)
    a.insert(0, "second "); await a.settled()
    assert.ok(await until(() => b.text().includes("second"), 5000))
    const list = (await f.api1("GET", `/documents/${f.id}/versions`)).body.versions
    const target = list.find((v) => v.name === "v-first")
    const restored = await f.api1("POST", `/documents/${f.id}/versions/${target.versionNumber}/restore`)
    assert.equal(restored.status, 201, JSON.stringify(restored.body))
    assert.ok(await until(() => a.events.some((e) => e.ev === "document-restored") && b.events.some((e) => e.ev === "document-restored"), 5000), "both instances told")
    const staleEpoch = a.epoch
    a.insert(0, "STALE-A "); b.insert(0, "STALE-B ")
    const ra = await a.settled(), rb = await b.settled()
    assert.deepEqual([ra.code, rb.code], ["stale", "stale"])
    const text = await textOn(f.api0, f.id)
    assert.ok(!text.includes("second") && !text.includes("STALE"), `restored content only, got ${JSON.stringify(text)}`)
    assert.ok(text.includes("first"))
    const doc = await Document.findById(f.id)
    assert.ok(doc.restoreCount > staleEpoch)
    // a fresh session on the other instance joins the new epoch and can write
    const c = await YClient.open(S0, f.e2, f.id)
    assert.equal(c.epoch, doc.restoreCount)
    c.insert(0, "after "); assert.equal((await c.settled()).ok, true)
    assert.ok(await until(async () => (await textOn(f.api1, f.id)).startsWith("after "), 5000))
    // history kept, numbering from 1, no duplicates, restore added a revision
    const nums = (await Version.find({ documentId: f.id })).map((v) => v.versionNumber).sort((x, y) => x - y)
    assert.equal(nums[0], 1)
    assert.equal(new Set(nums).size, nums.length)
    a.close(); b.close(); c.close()
  })

  await t.test("checkpoints created concurrently through both instances never share a revision number", async () => {
    const f = await fixture()
    await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? f.api1 : f.api0)("POST", `/documents/${f.id}/versions`, { name: "cp" + i }).then((r) => assert.equal(r.status, 201))))
    const nums = (await Version.find({ documentId: f.id })).map((v) => v.versionNumber)
    assert.equal(nums.length, 12)
    assert.equal(new Set(nums).size, 12)
  })

  await t.test("comment anchors follow concurrent edits made on the OTHER instance, survive reconnect, and relocate/orphan after a restore", async () => {
    const f = await fixture({ content: { ops: [{ insert: "alpha BETA gamma\nsecond GAMMA line\n" }] } })
    const a = await YClient.open(S0, f.e1, f.id)
    const b = await YClient.open(S1, f.e2, f.id)
    const b64 = (u8) => Buffer.from(u8).toString("base64")
    const anchorOf = (c, index, length) => ({
      start: b64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(c.ytext, index, 0))),
      end: b64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(c.ytext, index + length, -1))),
      epoch: c.epoch,
    })
    const create = async (c, idx, len, text) => {
      const r = await f.api0("POST", "/comments", { documentId: f.id, text, position: { index: idx, length: len }, anchor: anchorOf(c, idx, len), quote: c.text().slice(idx, idx + len) })
      assert.equal(r.status, 201, JSON.stringify(r.body))
      return r.body._id
    }
    const keep = await create(a, 6, 4, "on BETA")
    const gone = await create(a, a.text().indexOf("GAMMA"), 5, "on GAMMA")
    assert.equal((await f.api1("POST", `/comments/${keep}/reply`, { text: "reply from instance 2" })).status, 201)
    // concurrent edits on different instances around the anchored text
    a.insert(0, "A-FRONT "); b.insert(b.text().length - 1, " B-TAIL"); b.insert(12, "mid ")
    await a.settled(); await b.settled()
    assert.ok(await until(() => a.text() === b.text() && a.text().includes("B-TAIL") && a.text().includes("A-FRONT"), 8000))
    const read = async (api) => (await api("GET", `/comments/${f.id}`)).body
    const where = (list, id, c) => { const x = list.find((q) => String(q._id) === String(id)); return { x, text: x.position ? c.text().slice(x.position.index, x.position.index + x.position.length) : null } }
    for (const api of [f.api0, f.api1]) {
      const list = await read(api)
      assert.equal(where(list, keep, a).text, "BETA", "same answer on both instances")
      assert.equal(where(list, gone, a).text, "GAMMA")
    }
    // reconnect through the other instance: anchors still resolve
    b.goOffline(); b.insert(0, "OFFLINE "); a.insert(0, "ONLINE "); await a.settled()
    b.sockets = S0; b.s = await S0.client(f.e2); b.wire(); b.live = false
    assert.ok((await b.join()).ok); assert.ok((await b.sync()).ok)
    assert.ok(await until(() => a.text() === b.text(), 8000))
    assert.equal(where(await read(f.api1), keep, a).text, "BETA")
    // version containing only BETA, then restore it: the BETA comment is relocated, the GAMMA one is orphaned (kept)
    a.del(a.text().indexOf("second GAMMA line"), "second GAMMA line".length); await a.settled()
    assert.equal((await f.api0("POST", `/documents/${f.id}/versions`, { name: "no-gamma" })).status, 201)
    const target = (await f.api1("GET", `/documents/${f.id}/versions`)).body.versions.find((v) => v.name === "no-gamma")
    assert.equal((await f.api1("POST", `/documents/${f.id}/versions/${target.versionNumber}/restore`)).status, 201)
    const fresh = await YClient.open(S1, f.e1, f.id)
    for (const api of [f.api0, f.api1]) {
      const list = await read(api)
      assert.equal(where(list, keep, fresh).text, "BETA", "relocated by its quoted text after the restore")
      const g = list.find((q) => String(q._id) === String(gone))
      assert.equal(g.orphaned, true)
      assert.equal(g.text, "on GAMMA")
      assert.equal(list.find((q) => String(q._id) === String(keep)).replies.length, 1, "replies intact")
    }
    a.close(); b.close(); fresh.close()
  })

  await t.test("concurrent restores through both instances: every request succeeds, epochs and revision numbers stay unique", async () => {
    const f = await fixture()
    const a = await YClient.open(S0, f.e1, f.id)
    a.insert(0, "v1 "); await a.settled()
    assert.equal((await f.api0("POST", `/documents/${f.id}/versions`, { name: "one" })).status, 201)
    a.insert(0, "v2 "); await a.settled()
    assert.equal((await f.api0("POST", `/documents/${f.id}/versions`, { name: "two" })).status, 201)
    const versions = (await f.api0("GET", `/documents/${f.id}/versions`)).body.versions
    const one = versions.find((v) => v.name === "one").versionNumber
    const before = (await Document.findById(f.id)).restoreCount
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => (i % 2 ? f.api1 : f.api0)("POST", `/documents/${f.id}/versions/${one}/restore`)))
    assert.deepEqual(results.map((r) => r.status), Array(6).fill(201))
    assert.equal((await Document.findById(f.id)).restoreCount, before + 6, "each restore is its own epoch step")
    const nums = (await Version.find({ documentId: f.id })).map((v) => v.versionNumber)
    assert.equal(new Set(nums).size, nums.length)
    assert.ok(await until(async () => (await textOn(f.api1, f.id)).includes("v1") && !(await textOn(f.api1, f.id)).includes("v2"), 5000))
    a.close()
  })

  await t.test("an acknowledged edit survives killing the instance that accepted it; the client continues on the other instance", async () => {
    const f = await fixture()
    const a = await YClient.open(S0, f.e1, f.id)
    a.insert(0, "SURVIVES "); assert.equal((await a.settled()).ok, true)
    await cl.stopInstance(0, "SIGKILL")
    assert.ok(await until(() => !a.s.connected, 5000))
    // materialised view is stale (instance 0 died before its debounce?) -- either way the log has it:
    const b = await YClient.open(S1, f.e2, f.id)
    assert.ok(b.text().startsWith("SURVIVES "), "edit recovered from the shared log")
    assert.ok(await until(async () => (await textOn(f.api1, f.id)).startsWith("SURVIVES "), 5000), "REST on the surviving instance sees it")
    // the dead instance comes back and rejoins the cluster
    await cl.startInstance(0, { ODE_FREEZE: "1" })
    a.sockets = S0; a.s = await S0.client(f.e1); a.wire(); a.live = false
    assert.ok((await a.join()).ok); assert.ok((await a.sync()).ok)
    b.insert(0, "AFTER "); await b.settled()
    assert.ok(await until(() => a.text().startsWith("AFTER SURVIVES "), 5000))
    a.close(); b.close()
  })

  await t.test("FENCING: an instance paused while holding the lock cannot write with its stale log position", async () => {
    const f = await fixture()
    const a = await YClient.open(S0, f.e1, f.id) // instance 0 (has the freeze hook)
    const b = await YClient.open(S1, f.e2, f.id)
    const rowsBefore = await CollabUpdate.find({ documentId: f.id }).sort({ seq: 1 })
    fs.writeFileSync(cl.instances[0].freezeFlag, "1")
    a.insert(0, "A-STALE ")
    await waitFor(() => cl.procState(0) === "T", 10000, "instance 0 to freeze inside the locked region")
    // instance 0 is frozen holding the lease (its renewal timer is frozen too). Instance 1 must wait for the
    // lease to expire, then take a NEWER lock and use the log position instance 0 had already chosen.
    b.insert(0, "B-NEWER ")
    const rb = await b.settled()
    assert.equal(rb.ok, true, "instance 1 obtained the lock after the lease expired")
    const afterB = await CollabUpdate.find({ documentId: f.id }).sort({ seq: 1 })
    assert.equal(afterB.length, rowsBefore.length + 1)
    // wake instance 0: its pending write uses the old position and must be rejected by the unique fence
    process.kill(cl.instances[0].child.pid, "SIGCONT")
    await a.settled()
    assert.deepEqual([a.results.at(-1).ok, a.results.at(-1).code], [false, "persist"], "stale write rejected, and NOT acknowledged")
    const stored = (await CollabUpdate.find({ documentId: f.id })).map((r) => Buffer.from(r.update).toString("latin1")).join("")
    assert.ok(!stored.includes("A-STALE"), "the fenced update was not stored")
    assert.equal(new Set(afterB.map((r) => r.seq)).size, afterB.length)
    const m = await (await fetch(cl.url(0) + "/metrics")).json()
    assert.ok(m.counters.collab_fence_conflicts_total >= 1, "fence conflict counted")
    // The client re-sends through a properly locked request (sync is the universal retry): nothing is lost.
    a.live = true
    const s = await a.sync()
    assert.ok(s.ok)
    assert.ok(await until(() => a.text() === b.text() && a.text().includes("A-STALE") && a.text().includes("B-NEWER"), 8000))
    assert.ok(await until(async () => { const x = await textOn(f.api1, f.id); return x.includes("A-STALE") && x.includes("B-NEWER") }, 8000))
    a.close(); b.close()
  })

  await t.test("Redis outage: writes fail closed (never falsely acknowledged); recovery resumes live relay without duplicates", async () => {
    const f = await fixture()
    const a = await YClient.open(S0, f.e1, f.id)
    const b = await YClient.open(S1, f.e2, f.id)
    a.insert(0, "BEFORE "); await a.settled()
    assert.ok(await until(() => b.text().startsWith("BEFORE "), 5000))
    await cl.killRedis()
    for (const i of [0, 1]) {
      assert.ok(await until(async () => (await fetch(cl.url(i) + "/ready")).status === 503, 8000), `instance ${i} reports not ready`)
    }
    a.insert(0, "DURING-OUTAGE ")
    const r = await a.settled()
    assert.equal(r.ok, false, "no acknowledgement without the lock")
    assert.ok(!(await CollabUpdate.find({ documentId: f.id })).some((row) => Buffer.from(row.update).toString("latin1").includes("DURING-OUTAGE")), "nothing stored while unlocked")
    await cl.startRedis()
    for (const i of [0, 1]) assert.ok(await until(async () => (await fetch(cl.url(i) + "/ready")).status === 200, 20000), `instance ${i} ready again`)
    // resend through the universal retry; the same update must not be applied twice
    a.live = true
    await waitFor(async () => (await a.sync()).ok === true, 15000, "sync after redis recovery")
    assert.ok(await until(() => b.text().includes("DURING-OUTAGE") && b.text() === a.text(), 8000))
    assert.equal(b.text().split("DURING-OUTAGE").length, 2)
    // live relay between instances works again
    b.insert(0, "LIVE-AGAIN "); await b.settled()
    assert.ok(await until(() => a.text().startsWith("LIVE-AGAIN "), 8000), "cross-instance pub/sub recovered")
    a.close(); b.close()
  })
})
