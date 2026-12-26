// MongoDB REPLICA-SET resilience (Phase 5B-1). Real processes only: 3 mongod members (one primary, two secondaries),
// a real redis-server, two real backend processes and real socket.io clients. Nothing is mocked.
// Needs MONGOD_BIN and redis-server. Failover is triggered by replSetStepDown, SIGKILL of the primary, and loss of the majority.
// Every failover test records and ASSERTS its own evidence: which member was primary, which process was stopped (pid, exit signal,
// /proc entry gone, port refusing connections), a timeline of the primary during the test, what mongod itself recorded
// (electionMetrics / log lines), what the backends reported (/ready, warn/error log lines) and whether acknowledged data is still there.
process.env.JWT_SECRET = "cluster-test-secret"
const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")

const { Cluster, redisBin, waitFor } = require("../helpers/cluster")
const { ReplSet, sleep } = require("../helpers/replset")
const { YClient, Y } = require("../helpers/harness")
const { MongoClient } = require(require.resolve("mongodb", { paths: [path.join(__dirname, "../..")] }))

if (!process.env.MONGOD_BIN || !redisBin()) {
  test("MongoDB replica-set resilience", { skip: "SKIPPED: needs MONGOD_BIN and redis-server (REDIS_BIN or PATH)" }, () => {})
  return
}

const plain = (c) => (c && c.ops ? c.ops.map((o) => (typeof o.insert === "string" ? o.insert : "")).join("") : "")
const textOn = async (api, id) => plain((await api("GET", `/documents/${id}`)).body.content)
const ACK_LIMIT_MS = 60000
/** Every wait for an acknowledgement is bounded: a lost/never-sent acknowledgement fails the test instead of hanging it. */
const bounded = (p, ms = 30000, what = "acknowledgement") => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`no ${what} within ${ms}ms`)), ms))])
const levelLines = (cl, i) => (cl.logs.get(i) || []).join("").split("\n").filter((l) => /"level":"(warn|error)"/.test(l))

test("three-member MongoDB replica set under two backend instances", { timeout: 900000 }, async (t) => {
  const rs = new ReplSet({ members: 3 })
  const cl = new Cluster()
  let verifier
  t.after(async () => {
    try { await verifier?.close() } catch {}
    await cl.stop(); await rs.stop()
    // cleanup audit: every mongod this suite started is gone and its port is closed
    for (const m of rs.members) {
      assert.ok(m.child.exitCode !== null || m.child.signalCode !== null, "member process was reaped")
      assert.ok(!fs.existsSync(`/proc/${m.child.pid}`), `mongod pid ${m.child.pid} still exists`)
    }
  })
  await rs.start()
  const dbName = "ode_rs_" + Date.now()
  cl.useMongoUri(rs.uri(dbName))
  await cl.startRedis()
  await cl.connectModels()
  await cl.startInstance(0, { CLUSTER_LOG_LEVEL: "warn" })
  await cl.startInstance(1, { CLUSTER_LOG_LEVEL: "warn" })
  const { Document, Version } = cl.M
  const S0 = cl.socketsFor(0), S1 = cl.socketsFor(1)
  verifier = new MongoClient(rs.uri(dbName), { readConcernLevel: "majority", serverSelectionTimeoutMS: 30000 })
  await verifier.connect()
  const note = (m) => t.diagnostic(m)
  const stage = (m) => process.env.RS_DEBUG && console.error(`[rs ${new Date().toISOString().slice(11, 23)}] ${m}`)

  let n = 0
  async function fixture() {
    const owner = await cl.newUser("owner" + ++n)
    const ed = await cl.newUser("editor" + n)
    const doc = await Document.create({ title: "RS doc " + n, owner: owner._id, content: { ops: [{ insert: "Start\n" }] }, collaborators: [{ userId: ed._id, role: "editor" }] })
    return { owner, ed, id: String(doc._id), api0: cl.api(0, owner), api1: cl.api(1, owner) }
  }
  /** Rows and text of the durable log, read from the CURRENT primary with readConcern "majority" (what survives any failover). */
  async function durableText(id) {
    const d = await Document.findById(id)
    const rows = await verifier.db(dbName).collection("collabupdates").find({ documentId: d._id, epoch: d.restoreCount || 0 }).sort({ seq: 1 }).toArray()
    const y = new Y.Doc()
    for (const r of rows) Y.applyUpdate(y, new Uint8Array(r.update.buffer ? r.update.buffer : r.update))
    return { text: y.getText("content").toString(), rows: rows.length, seqs: rows.map((r) => r.seq) }
  }
  const occurrences = (s, m) => s.split(m).length - 1
  /** Send `count` marked updates, one at a time. A non-acknowledged update is re-sent via sync() exactly as the real client does. */
  async function editStream(c, count, { label, gap = 0, at, fire } = {}) {
    const acked = [], retried = [], lat = [], spans = []
    for (let i = 0; i < count; i++) {
      if (i === at && fire) fire()
      const m = `<${label}#${i}>`
      const t0 = Date.now()
      c.insert(c.text().length - 1, m)
      let r = await Promise.race([c.settled(), sleep(ACK_LIMIT_MS).then(() => ({ ok: false, code: "client-timeout" }))])
      if (!r || !r.ok) {
        retried.push({ i, code: r && r.code, ms: Date.now() - t0 })
        for (let k = 0; k < 40; k++) {
          await sleep(500)
          try { const s = await Promise.race([c.sync(), sleep(15000).then(() => ({ ok: false }))]); if (s && s.ok && (c.results.at(-1) || { ok: true }).ok) { r = { ok: true }; break } } catch {}
        }
      } else acked.push(m)
      lat.push(Date.now() - t0)
      spans.push({ i, from: t0, to: Date.now() })
      if (gap) await sleep(gap)
    }
    return { acked, retried, lat, spans }
  }
  const readyStatuses = async () => Promise.all([0, 1].map(async (i) => { try { return (await fetch(cl.url(i) + "/ready", { signal: AbortSignal.timeout(3000) })).status } catch { return 0 } }))

  await t.test("topology: three voting data-bearing members, one primary, two secondaries, initial election recorded", async () => {
    const states = await rs.states()
    assert.equal(states.filter((s) => s && s.primary).length, 1)
    assert.equal(states.filter((s) => s && s.secondary).length, 2)
    const c = rs.direct(0); await c.connect()
    const conf = (await c.db("admin").command({ replSetGetConfig: 1 })).config
    const rw = await c.db("admin").command({ getDefaultRWConcern: 1, inMemory: true })
    await c.close()
    assert.equal(conf.members.length, 3)
    assert.ok(conf.members.every((m) => m.votes === 1 && !m.arbiterOnly && !m.hidden))
    note(`replica set ${rs.name}: members=${conf.members.length} votes=${conf.members.map((m) => m.votes)} priorities=${conf.members.map((m) => m.priority)} protocolVersion=${conf.protocolVersion} electionTimeoutMillis=${conf.settings.electionTimeoutMillis} initial-election=${rs.electionMs}ms primary=member${await rs.primaryIndex()} cluster default write concern=${JSON.stringify(rw.defaultWriteConcern)} default read concern=${JSON.stringify(rw.defaultReadConcern)}; the APPLICATION requests w:"majority", journal:true, readConcern "majority" explicitly`)
  })

  await t.test("both backends start against the replica set, report ready, and a document is created and edited from both", async () => {
    for (const i of [0, 1]) { const r = await (await fetch(cl.url(i) + "/ready")).json(); assert.deepEqual([r.ready, r.mongo], [true, "up"]) }
    const f = await fixture()
    const a = await YClient.open(S0, f.owner, f.id), b = await YClient.open(S1, f.ed, f.id)
    a.insert(0, "A1 "); b.insert(0, "B1 ")
    await bounded(a.settled()); await bounded(b.settled())
    await waitFor(() => a.text() === b.text() && a.text().includes("A1") && a.text().includes("B1"), 8000, "convergence")
    const d = await durableText(f.id)
    assert.ok(d.text.includes("A1") && d.text.includes("B1"), "durable in the majority-committed log")
    a.close(); b.close()
  })

  await t.test("primary STEPDOWN under three concurrent writers: mongod records the stepdown, the primary changes, every acknowledged update is durable exactly once", async () => {
    const f = await fixture()
    const clients = [await YClient.open(S0, f.owner, f.id), await YClient.open(S0, f.ed, f.id), await YClient.open(S1, f.owner, f.id)]
    const labels = ["w0", "w1", "w2"]
    const before = await rs.primaryIndex()
    const m0 = await rs.electionMetricsAll()
    const transitions0 = rs.stateTransitions(before).length
    const sampler = rs.sample(100)
    const warn0 = [levelLines(cl, 0).length, levelLines(cl, 1).length]
    let step
    const COUNT = 80
    const streams = clients.map((c, k) => editStream(c, COUNT, { label: labels[k], at: k === 0 ? 25 : -1, fire: () => { step = rs.stepDown() } }))
    const results = await Promise.all(streams)
    const sd = await step
    const timeline = await sampler.stop()
    const m1 = await rs.electionMetricsAll()
    const newTransitions = rs.stateTransitions(before).slice(transitions0)
    assert.ok(newTransitions.some((x) => x.oldState === "PRIMARY" && x.newState === "SECONDARY"), "mongod logged PRIMARY -> SECONDARY on the old primary: " + JSON.stringify(newTransitions))
    assert.equal(m1[sd.to].stepUpCmd.successful, m0[sd.to].stepUpCmd.successful + 1, "mongod counted a successful election (stepUpCmd handoff) on the new primary")
    assert.notEqual(sd.to, before, "a different member became primary")
    assert.equal(await rs.primaryIndex(), sd.to)
    const d = await durableText(f.id)
    for (let k = 0; k < clients.length; k++) {
      for (let i = 0; i < COUNT; i++) assert.equal(occurrences(d.text, `<${labels[k]}#${i}>`), 1, `client ${k} update #${i} must be stored exactly once`)
      for (const m of results[k].acked) assert.ok(d.text.includes(m), "an acknowledged update was lost: " + m)
    }
    assert.equal(new Set(d.seqs).size, d.seqs.length, "log positions unique")
    await waitFor(() => clients.every((c) => c.text() === clients[0].text()), 15000, "all instances converged")
    assert.deepEqual(await readyStatuses(), [200, 200])
    const inFlightAtStepdown = results.flatMap((r) => r.spans).filter((s) => s.from <= sd.t0 + sd.electionMs && s.to >= sd.t0).length
    const reTried = results.reduce((a, r) => a + r.retried.length, 0)
    note(`STEPDOWN (replSetStepDown on member${sd.from}): mongod logged ${JSON.stringify(newTransitions)} on member${sd.from} and counted stepUpCmd.successful ${m0[sd.to].stepUpCmd.successful}->${m1[sd.to].stepUpCmd.successful} on member${sd.to}; new primary member${sd.to}; election ${sd.electionMs}ms; ${3 * COUNT} updates from 3 writers (2 on instance 0, 1 on instance 1): ${results.reduce((a, r) => a + r.acked.length, 0)} acknowledged first time, ${reTried} needed a client re-send; ${inFlightAtStepdown} updates were in flight during the election window; max ack latency ${Math.max(...results.flatMap((r) => r.lat))}ms; ${d.rows} durable rows; backend warn/error lines during the test: instance0=${levelLines(cl, 0).length - warn0[0]} instance1=${levelLines(cl, 1).length - warn0[1]}; primaries seen in timeline: ${[...new Set(timeline.map((p) => p.primary))]}`)
    clients.forEach((c) => c.close())
  })

  await t.test("primary KILLED (SIGKILL) during edits: the process really dies, an election happens while writes are in flight, nothing acknowledged is lost, the old primary rejoins without divergence", async () => {
    const f = await fixture()
    const a = await YClient.open(S0, f.owner, f.id)
    const b = await YClient.open(S1, f.ed, f.id)
    const p = await rs.primaryIndex()
    const readyBefore = await readyStatuses()
    const em0 = await rs.electionMetricsAll()
    const sampler = rs.sample(100)
    const readySamples = []
    let readyLoop = true
    const readyPoll = (async () => { while (readyLoop) { readySamples.push({ t: Date.now(), s: await readyStatuses() }); await sleep(250) } })()
    let killed, killEv
    const COUNT = 40
    const [ra, rb] = await Promise.all([
      editStream(a, COUNT, { label: "ka", at: 12, fire: () => { killed = rs.kill(p, "SIGKILL").then((e) => (killEv = e)) } }),
      editStream(b, COUNT, { label: "kb" }),
    ])
    await killed
    const newP = await rs.waitForPrimary(30000, p)
    readyLoop = false; await readyPoll
    const timeline = await sampler.stop()
    // 1. the intended process really died
    assert.equal(killEv.member, p); assert.equal(killEv.exitSignal, "SIGKILL"); assert.ok(killEv.procGone, "pid gone from /proc"); assert.ok(killEv.portClosed, "port refuses connections")
    assert.equal((await rs.states())[p], null, "the old primary does not answer")
    assert.notEqual(newP, p)
    const em1 = await rs.electionMetricsAll()
    assert.ok(Object.keys(em1).filter((k) => +k !== p).some((k) => em1[k].electionTimeout.successful > em0[k].electionTimeout.successful), "mongod counted a successful election-timeout election on a surviving member")
    assert.ok(rs.logLines(newP, /Starting to transition to primary/).length >= 1, "new primary logged its transition to primary")
    // 2. there really was an interval without a primary, and writes were in flight during it
    const gaps = ReplSet.noPrimarySpans(timeline)
    assert.ok(gaps.length >= 1 && Math.max(...gaps.map((g) => g.ms)) >= 1000, "timeline shows an election gap: " + JSON.stringify(gaps))
    const gap = gaps.sort((x, y) => y.ms - x.ms)[0]
    const overlapping = [...ra.spans, ...rb.spans].filter((s) => s.from <= gap.to && s.to >= gap.from)
    assert.ok(overlapping.length >= 1, "at least one update was attempted during the election")
    const slow = Math.max(...[...ra.lat, ...rb.lat])
    assert.ok(slow >= 1000, "an update waited for the election instead of failing fast or skipping it: " + slow + "ms")
    // 3. the application noticed (readiness) and recovered by itself
    const during = readySamples.filter((r) => r.t >= gap.from && r.t <= gap.to)
    assert.ok(during.some((r) => r.s.includes(503)), "a backend reported /ready 503 during the election: " + JSON.stringify(during.map((r) => r.s)))
    assert.deepEqual(await readyStatuses(), [200, 200], "both backends ready again without a restart")
    // 4. durability
    const d = await durableText(f.id)
    for (const [label, r] of [["ka", ra], ["kb", rb]]) {
      for (let i = 0; i < COUNT; i++) assert.equal(occurrences(d.text, `<${label}#${i}>`), 1, `update #${i} stored exactly once`)
      for (const m of r.acked) assert.ok(d.text.includes(m), "an acknowledged update was lost: " + m)
    }
    // 5. the old primary rejoins and converges (rolled-back or unreplicated writes would show as different logs)
    await rs.restart(p)
    await rs.waitForSecondaries(60000)
    const docOid = (await Document.findById(f.id))._id
    await waitFor(async () => {
      const counts = []
      for (let i = 0; i < 3; i++) { const c = rs.direct(i, { readPreference: "secondaryPreferred" }); await c.connect(); counts.push(await c.db(dbName).collection("collabupdates").countDocuments({ documentId: docOid })); await c.close() }
      return new Set(counts).size === 1 && counts[0] === d.rows
    }, 60000, "all three members hold the same log")
    note(`SIGKILL of primary member${p}: pid ${killEv.pid} exitSignal=${killEv.exitSignal} procGone=${killEv.procGone} portClosed=${killEv.portClosed}; new primary member${newP}; no-primary gap ${gap.ms}ms; ${overlapping.length} updates in flight during the gap; slowest update waited ${slow}ms and was then acknowledged durable (the driver's retryable write waited for the election); /ready during the gap: ${JSON.stringify(during.map((r) => r.s)).slice(0, 120)}...; readiness before ${JSON.stringify(readyBefore)}, after [200,200]; ${ra.retried.length + rb.retried.length} client re-sends; ${d.rows} durable rows; old primary restarted and all 3 members hold the same ${d.rows} rows; backend warn/error lines: instance0=${levelLines(cl, 0).length} instance1=${levelLines(cl, 1).length}`)
    a.close(); b.close()
  })

  await t.test("revisions: numbers stay unique and gap-free from two instances through a stepdown AND through a primary kill (requests in flight during the election)", async () => {
    const f = await fixture()
    for (let i = 0; i < 3; i++) assert.equal((await f.api0("POST", `/documents/${f.id}/versions`, { name: "pre" + i })).status, 201)
    const post = (i, tag) => (i % 2 ? f.api1 : f.api0)("POST", `/documents/${f.id}/versions`, { name: tag + i }).catch((e) => ({ status: 0, err: String(e) }))
    // (a) stepdown with concurrent requests
    const stepping = rs.stepDown()
    const resA = await Promise.all(Array.from({ length: 10 }, (_, i) => post(i, "stepdown")))
    const sd = await stepping
    // (b) primary killed, requests issued while there is no primary
    const p = await rs.primaryIndex()
    const sampler = rs.sample(100)
    const killing = rs.kill(p, "SIGKILL")
    await killing
    const t0 = Date.now()
    const resB = await Promise.all(Array.from({ length: 10 }, (_, i) => post(i, "kill")))
    const waited = Date.now() - t0
    await rs.waitForPrimary(30000, p)
    const gaps = ReplSet.noPrimarySpans(await sampler.stop())
    for (let i = 0; i < 3; i++) await f.api1("POST", `/documents/${f.id}/versions`, { name: "post" + i })
    await rs.restart(p); await rs.waitForSecondaries(60000)
    const rows = await Version.find({ documentId: f.id }).lean()
    const nums = rows.map((v) => v.versionNumber).sort((x, y) => x - y)
    assert.equal(new Set(nums).size, nums.length, "no duplicate revision numbers: " + nums)
    assert.deepEqual(nums, nums.map((_, i) => i + 1), "numbers are gap-free: " + nums)
    const doc = await Document.findById(f.id)
    // Document.version is the legacy counter that starts at 1: after N revisions it is N + 1 (see versionService.createVersion).
    assert.equal(doc.version - 1, nums.at(-1), `counter and stored revisions agree: no revision number was burned (counter ${doc.version}, highest revision ${nums.at(-1)})`)
    const idx = await Version.collection.indexes()
    assert.ok(idx.some((x) => x.unique && x.key.documentId === 1 && x.key.versionNumber === 1), "unique (documentId, versionNumber) index present")
    assert.ok(gaps.length >= 1, "there was a no-primary interval while the kill-phase requests ran")
    const ok = (r) => r.filter((x) => x.status === 201).length
    note(`revisions: stepdown member${sd.from}->${sd.to}: ${ok(resA)}/10 concurrent requests 201 (others ${JSON.stringify(resA.filter((x) => x.status !== 201).map((x) => x.status))}); primary member${p} SIGKILLed, 10 requests issued with no primary: ${ok(resB)}/10 returned 201 after ${waited}ms (others ${JSON.stringify(resB.filter((x) => x.status !== 201).map((x) => x.status))}); stored revisions ${nums.length}, numbers ${nums[0]}..${nums.at(-1)} unique and gap-free; Document.version=${doc.version} (= revisions + 1 by design, so no number was burned); statuses of non-201 requests in the kill phase: ${JSON.stringify(resB.filter((x) => x.status !== 201))}`)
  })

  await t.test("restore after failover: new epoch on both instances, stale clients refused, content restored", async () => {
    const f = await fixture()
    const a = await YClient.open(S0, f.owner, f.id), b = await YClient.open(S1, f.ed, f.id)
    a.insert(0, "BEFORE "); await bounded(a.settled())
    assert.equal((await f.api0("POST", `/documents/${f.id}/versions`, { name: "keep" })).status, 201)
    a.insert(0, "AFTER-CHECKPOINT "); await bounded(a.settled())
    const sd = await rs.stepDown()
    const target = (await f.api1("GET", `/documents/${f.id}/versions`)).body.versions.find((v) => v.name === "keep")
    const restored = await f.api1("POST", `/documents/${f.id}/versions/${target.versionNumber}/restore`)
    assert.equal(restored.status, 201, JSON.stringify(restored.body))
    await waitFor(async () => !(await textOn(f.api0, f.id)).includes("AFTER-CHECKPOINT"), 15000, "restored content visible on instance 0")
    assert.ok(!(await textOn(f.api1, f.id)).includes("AFTER-CHECKPOINT"))
    const stale = await a.sockets.emitAck(a.s, "yjs-update", { documentId: f.id, epoch: a.epoch, update: Buffer.from(Y.encodeStateAsUpdate(new Y.Doc())) })
    assert.ok(!stale.ok, "an update from the old epoch is refused")
    const d = await durableText(f.id)
    assert.ok(d.text.includes("BEFORE") && !d.text.includes("AFTER-CHECKPOINT"), "durable log of the new epoch holds the restored text")
    assert.equal((await Document.findById(f.id)).restoreCount, 1)
    note(`restore after stepdown member${sd.from}->${sd.to}: restore 201, restoreCount=1 on both instances, stale update refused (${JSON.stringify({ ok: stale.ok, code: stale.code })}), durable text restored`)
    a.close(); b.close()
  })

  await t.test("MongoDB unavailable (majority lost): no false acknowledgement, readiness drops, the backend recovers WITHOUT a restart, pending updates are delivered", async () => {
    const f = await fixture()
    const a = await YClient.open(S0, f.owner, f.id)
    a.insert(a.text().length - 1, "<baseline>"); assert.equal((await bounded(a.settled())).ok, true)
    const p = await rs.primaryIndex()
    const secondaries = [0, 1, 2].filter((i) => i !== p)
    const ev = []
    for (const i of secondaries) ev.push(await rs.kill(i, "SIGKILL"))
    assert.ok(ev.every((e) => e.exitSignal === "SIGKILL" && e.procGone && e.portClosed), "both secondaries really died")
    const t0 = Date.now()
    a.insert(a.text().length - 1, "<during-outage>")
    const r = await Promise.race([a.settled(), sleep(ACK_LIMIT_MS).then(() => ({ ok: false, code: "client-timeout" }))])
    const ackMs = Date.now() - t0
    assert.equal(r.ok, false, "an update that cannot reach a majority must not be acknowledged as saved")
    await waitFor(async () => (await fetch(cl.url(0) + "/ready")).status === 503, 30000, "readiness 503 during the outage")
    const stateDuring = (await rs.states()).map((s) => s && (s.primary ? "primary" : "secondary"))
    assert.ok(!stateDuring.includes("primary"), "the surviving member stepped down: there is no primary (majority lost): " + JSON.stringify(stateDuring))
    await Promise.all(secondaries.map((i) => rs.restart(i)))
    const tBack = Date.now()
    await rs.waitForPrimary(60000); await rs.waitForSecondaries(60000)
    await waitFor(async () => (await fetch(cl.url(0) + "/ready")).status === 200 && (await fetch(cl.url(1) + "/ready")).status === 200, 60000, "both backends ready again without a restart")
    const recoverMs = Date.now() - tBack
    let ok = false
    for (let k = 0; k < 30 && !ok; k++) { await sleep(500); const s = await Promise.race([a.sync(), sleep(15000).then(() => ({ ok: false }))]); ok = !!(s && s.ok) }
    assert.ok(ok, "client re-sync succeeded after recovery")
    const d = await durableText(f.id)
    assert.ok(d.text.includes("<baseline>") && d.text.includes("<during-outage>"), "the pending update is stored once the database is back")
    assert.equal(occurrences(d.text, "<during-outage>"), 1)
    note(`majority lost (SIGKILL of members ${secondaries}, pids ${ev.map((e) => e.pid)}): states during outage ${JSON.stringify(stateDuring)}; update sent during the outage answered ${JSON.stringify({ ok: r.ok, code: r.code })} after ${ackMs}ms (never acknowledged as saved); /ready 503 during; members restarted -> primary elected and both backends ready after ${recoverMs}ms with no backend restart; the pending update was stored exactly once after the client re-sync`)
    a.close()
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// Durability guarantees: an acknowledgement ("saved") must mean the update survives the loss of the primary.
// ---------------------------------------------------------------------------------------------------------------------
test("acknowledged means majority-durable (write concern and duplicate acknowledgement)", { timeout: 600000 }, async (t) => {
  const note = (m) => t.diagnostic(m)
  async function env({ electionTimeoutMs, freeze0 } = {}) {
    const rs = new ReplSet({ members: 3, electionTimeoutMs })
    const cl = new Cluster()
    await rs.start()
    const dbName = "ode_dur_" + Date.now()
    cl.useMongoUri(rs.uri(dbName))
    await cl.startRedis(); await cl.connectModels()
    await cl.startInstance(0, freeze0 ? { ODE_FREEZE: "1" } : {}); await cl.startInstance(1)
    const verifier = new MongoClient(rs.uri(dbName), { readConcernLevel: "majority", serverSelectionTimeoutMS: 30000 })
    await verifier.connect()
    const owner = await cl.newUser("dur-owner")
    const doc = await cl.M.Document.create({ title: "durability", owner: owner._id, content: { ops: [{ insert: "Start\n" }] } })
    const id = String(doc._id)
    const durable = async () => {
      const d = await cl.M.Document.findById(id).read("primary")
      const rows = await verifier.db(dbName).collection("collabupdates").find({ documentId: d._id, epoch: d.restoreCount || 0 }).sort({ seq: 1 }).toArray()
      const y = new Y.Doc(); for (const r of rows) Y.applyUpdate(y, new Uint8Array(r.update.buffer ? r.update.buffer : r.update))
      return y.getText("content").toString()
    }
    const stop = async () => { await verifier.close().catch(() => {}); await cl.stop(); await rs.stop() }
    return { rs, cl, id, owner, durable, stop, dbName }
  }
  /** The update bytes a client would send for inserting `str` at the end of its text. */
  function makeUpdate(c, str) {
    const sv = Y.encodeStateVector(c.ydoc)
    c.live = false // build the update locally; the test sends it explicitly
    c.insert(c.text().length - 1, str)
    c.live = true
    return Buffer.from(Y.encodeStateAsUpdate(c.ydoc, sv))
  }
  const send = (c, update, ms) => Promise.race([c.sockets.emitAck(c.s, "yjs-update", { documentId: c.documentId, epoch: c.epoch, update }), sleep(ms).then(() => ({ ok: false, code: "no-ack-yet" }))])

  await t.test("the application demands a MAJORITY write acknowledgement even when the cluster default is w:1", async () => {
    const e = await env()
    try {
      // weaken the cluster-wide default exactly like a careless operator could
      const c = e.rs.direct(await e.rs.primaryIndex()); await c.connect()
      await c.db("admin").command({ setDefaultRWConcern: 1, defaultWriteConcern: { w: 1 } }); await c.close()
      const a = await YClient.open(e.cl.socketsFor(0), e.owner, e.id)
      const secondaries = [0, 1, 2].filter((i) => i !== -1 && true)
      const p = await e.rs.primaryIndex()
      for (const i of secondaries.filter((i) => i !== p)) e.rs.pause(i) // replication stops; the primary is alone
      const u = makeUpdate(a, "<needs-majority>")
      const ackPromise = send(a, u, 60000) // the real acknowledgement, awaited (bounded) after replication resumes
      const r = await Promise.race([ackPromise, sleep(5000).then(() => ({ ok: false, code: "no-ack-yet" }))])
      note(`cluster default w:1, secondaries paused: update answered ${JSON.stringify({ ok: r.ok, code: r.code })} within 5s`)
      assert.equal(r.ok, false, "an update that exists only on the primary must not be acknowledged as saved")
      for (const i of secondaries.filter((i) => i !== p)) e.rs.resume(i) // replication resumes: the pending write completes
      const late = await bounded(ackPromise, 60000, "acknowledgement after replication resumed")
      assert.equal(late.ok, true, "the update is acknowledged once the majority is back")
      await waitFor(async () => (await e.durable()).includes("<needs-majority>"), 30000, "update durable after replication resumed")
      a.close()
    } finally { await e.stop() }
  })

  await t.test("a re-sent update is NOT acknowledged as a duplicate of a row that is not yet majority-committed (instance crash, then client resend to another instance)", async () => {
    const e = await env({ electionTimeoutMs: 60000, freeze0: true }) // the primary must stay primary (alone) long enough for the scenario
    try {
      const a = await YClient.open(e.cl.socketsFor(0), e.owner, e.id)
      const b = await YClient.open(e.cl.socketsFor(1), e.owner, e.id)
      const p = await e.rs.primaryIndex()
      const others = [0, 1, 2].filter((i) => i !== p)
      // B2: taking the document's durable fencing token is itself a MAJORITY write, so with the majority already gone the writer would
      // stall BEFORE inserting anything (fail closed, which is what B2 wants but would make this scenario unreachable). To reach the
      // same state - the row exists on the primary ONLY while its acknowledgement is pending - instance 0 takes its token and its lock
      // while the majority is healthy, is paused right before its insert (freeze hook), and only then are the secondaries killed.
      const u = makeUpdate(a, "<uncommitted>")
      fs.writeFileSync(e.cl.instances[0].freezeFlag, "1")
      const pending = send(a, u, 60000)
      await waitFor(() => e.cl.procState(0) === "T", 10000, "instance 0 to pause before its insert")
      // KILL (not SIGSTOP) the secondaries: a stopped process still receives bytes the primary already wrote into its socket buffers,
      // so the row could still replicate. A killed member has no connection; the row exists on the primary ONLY.
      for (const i of others) await e.rs.kill(i, "SIGKILL")
      process.kill(e.cl.instances[0].child.pid, "SIGCONT") // instance 0 inserts the row on the primary and waits for a majority that cannot answer
      const direct = e.rs.direct(p, { readPreference: "primary" }); await direct.connect()
      const docOid = (await e.cl.M.Document.findById(e.id).read("primary"))._id
      await waitFor(async () => (await direct.db(e.dbName).collection("collabupdates").countDocuments({ documentId: docOid }, { readConcern: { level: "local" } })) > 1, 15000, "row visible on the primary only")
      await e.cl.stopInstance(0, "SIGKILL") // the writer dies holding the document lock
      pending.catch(() => {}) // the dead instance will never answer; do not wait for it
      // the client reconnects to instance 1 and re-sends the update it never saw acknowledged (waits for the lease to expire)
      const dbg = process.env.RS_DEBUG ? setInterval(async () => {
        try { const { createClient } = require("redis"); const rc = createClient({ url: e.cl.redisUrl }); await rc.connect(); const ks = await rc.keys("ode:lock:*"); const o = []; for (const k of ks) o.push(k.slice(-6) + " ttl=" + (await rc.pTTL(k))); await rc.quit()
          console.error(`[dbg ${new Date().toISOString().slice(17, 23)}] locks=${JSON.stringify(o)} states=${JSON.stringify((await e.rs.states()).map((s) => s && (s.primary ? "P" : "S")))}`) } catch (er) { console.error("dbg err", er.message) } }, 2000) : null
      const resend = await send(b, u, 20000)
      clearInterval(dbg)
      note(`re-send to instance 1 while the row exists only on the primary: answered ${JSON.stringify({ ok: resend.ok, code: resend.code, duplicate: resend.duplicate })}`)
      // now the primary is lost together with everything that was never replicated
      await e.rs.kill(p, "SIGKILL")
      for (const i of others) await e.rs.restart(i)
      await e.rs.stepUp(others[0]) // immediate election among the survivors (the long election timeout would otherwise delay it)
      const after = await e.durable()
      if (resend.ok) assert.ok(after.includes("<uncommitted>"), "FALSE ACKNOWLEDGEMENT: the update was acknowledged as saved but did not survive the loss of the primary")
      // and once the cluster is healthy the same re-send is acknowledged for real and stays
      let r2 = { ok: false }
      for (let k = 0; k < 20 && !r2.ok; k++) { r2 = await send(b, u, 15000); if (!r2.ok) await sleep(500) }
      assert.equal(r2.ok, true)
      assert.ok((await e.durable()).includes("<uncommitted>"))
      await direct.close().catch(() => {})
      b.close()
    } finally { await e.stop() }
  })
})
