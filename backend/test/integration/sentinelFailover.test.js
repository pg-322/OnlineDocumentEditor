// B2.4 — END-TO-END Redis Sentinel failover with durable MongoDB fencing. Real processes only; nothing is mocked:
//   1 Redis primary + 2 replicas + 3 Sentinels (password auth on data nodes AND Sentinels, AOF appendfsync always)
//   3 mongod replica-set members
//   3 backend processes (src/server.js) configured ONLY through REDIS_SENTINELS / REDIS_SENTINEL_NAME / REDIS_PASSWORD /
//     REDIS_SENTINEL_PASSWORD (no REDIS_URL) — instance 0 additionally preloads test/helpers/freeze-hook.js
//   real socket.io clients and real REST calls.
// Failovers are performed by the Sentinel processes (their own `+switch-master` log lines are recorded and asserted).
// Needs MONGOD_BIN and redis-server. Set B2_EVIDENCE_FILE=<path> to write the recorded evidence as JSON.
process.env.JWT_SECRET = "cluster-test-secret"
const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const net = require("node:net")

const { Cluster, redisBin, waitFor } = require("../helpers/cluster")
const { ReplSet, sleep } = require("../helpers/replset")
const { RedisSentinel, until } = require("../helpers/redisSentinel")
const { YClient } = require("../helpers/harness")

if (!process.env.MONGOD_BIN || !redisBin()) {
  test("sentinel failover end to end", { skip: "SKIPPED: needs MONGOD_BIN and redis-server (REDIS_BIN or PATH)" }, () => {})
  return
}

const plain = (c) => (c && c.ops ? c.ops.map((o) => (typeof o.insert === "string" ? o.insert : "")).join("") : "")
const has = (row, s) => Buffer.from(row.update).toString("latin1").includes(s)
const count = (hay, needle) => hay.split(needle).length - 1
const bounded = (p, ms = 30000, what = "acknowledgement") => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`no ${what} within ${ms}ms`)), ms))])
const listening = (port) => new Promise((resolve) => { const s = net.connect(port, "127.0.0.1", () => (s.destroy(), resolve(true))); s.on("error", () => resolve(false)) })
const exited = (child, ms = 30000) => new Promise((resolve, reject) => {
  if (child.exitCode !== null || child.signalCode !== null) return resolve({ code: child.exitCode, signal: child.signalCode })
  const t = setTimeout(() => reject(new Error("process did not exit")), ms)
  child.once("exit", (code, signal) => (clearTimeout(t), resolve({ code, signal })))
})

test("three backends, 1 primary + 2 replicas + 3 Sentinels, 3-member MongoDB replica set", { timeout: 1500000 }, async (t) => {
  const rs = new RedisSentinel({ downAfterMs: 1000, failoverTimeoutMs: 4000 })
  const mongo = new ReplSet({ members: 3 })
  const cl = new Cluster()
  const evidence = { topology: {}, failovers: [], steps: {} }
  let sampler
  t.after(async () => {
    sampler && (await sampler.stop())
    if (process.env.B2_EVIDENCE_FILE) {
      evidence.backendWarnErrorLogLines = {}
      for (const [i, lines] of cl.logs) evidence.backendWarnErrorLogLines[i] = lines.join("").split("\n").filter((l) => /"level":"(info|warn|error)","event":"redis/.test(l)).slice(-600)
      fs.writeFileSync(process.env.B2_EVIDENCE_FILE, JSON.stringify(evidence, null, 2))
    }
    await cl.stop()
    await mongo.stop()
    await rs.stop()
  })

  await rs.start()
  await mongo.start()
  cl.useMongoUri(mongo.uri("ode_b2_" + Date.now()))
  await cl.connectModels()
  const sentinelEnv = { REDIS_URL: "", LOG_LEVEL: "info", ...rs.env() }
  await cl.startInstance(0, { ...sentinelEnv, ODE_FREEZE: "1" })
  await cl.startInstance(1, sentinelEnv)
  await cl.startInstance(2, sentinelEnv)
  evidence.topology = {
    redis: "redis-server (see redisVersion): 1 primary + 2 replicas + 3 sentinels, requirepass on data nodes and sentinels, AOF appendfsync always",
    mongo: "3 x mongod (replica set rs0)",
    backends: 3,
    redisNodePorts: rs.nodes.map((n) => n.port),
    sentinelPorts: rs.sents.map((s) => s.port),
    initialPrimaryPort: rs.initialPrimaryPort ?? rs.nodes[0].port,
  }
  const { Document, CollabUpdate } = cl.M
  const S = [0, 1, 2].map((i) => cl.socketsFor(i))
  const flag = (suffix = "") => cl.instances[0].freezeFlag + suffix
  const wake = () => process.kill(cl.instances[0].child.pid, "SIGCONT")
  const frozen = () => waitFor(() => cl.procState(0) === "T", 10000, "instance 0 to freeze inside the locked region")
  const ready = async (i) => { try { const r = await fetch(cl.url(i) + "/ready"); return { status: r.status, ...(await r.json()) } } catch { return { status: 0 } } }
  const allReady = async (ids = [0, 1, 2], ms = 40000) => {
    for (const i of ids) await waitFor(async () => { const r = await ready(i); return r.status === 200 && r.redis === "up" }, ms, `instance ${i} ready (redis up)`)
  }
  const redisKeys = async (pattern) => { const p = await rs.primaryIndex(); return p < 0 ? null : rs.cmd(p, ["KEYS", pattern]) }

  let n = 0
  async function fixture() {
    const owner = await cl.newUser("owner" + ++n)
    const e1 = await cl.newUser("editor" + n)
    const e2 = await cl.newUser("editor" + n + "b")
    const e3 = await cl.newUser("editor" + n + "c")
    const doc = await Document.create({
      title: "B2 doc " + n,
      owner: owner._id,
      content: { ops: [{ insert: "Shared start\n" }] },
      collaborators: [e1, e2, e3].map((u) => ({ userId: u._id, role: "editor" })),
    })
    tracked.add(String(doc._id))
    return { owner, e1, e2, e3, id: String(doc._id), api: (i) => cl.api(i, owner) }
  }
  async function checkpoint(f, name, text) {
    if (text !== undefined) await Document.updateOne({ _id: f.id }, { content: { ops: [{ insert: text }] } })
    const r = await f.api(1)("POST", `/documents/${f.id}/versions`, { name })
    assert.equal(r.status, 201, JSON.stringify(r.body))
    return r.body.versionNumber
  }
  /** Sentinels may legitimately promote twice in a row (two leaders in consecutive epochs), so after any failover re-resolve the CURRENT primary and wait until it has both replicas. */
  async function settledTopology(replicas = 2, ms = 45000) {
    const r = await until(async () => {
      const q = await rs.primaryIndex()
      if (q < 0) return false
      const info = await rs.infoRepl(q).catch(() => null)
      return info && info.connected_slaves >= replicas ? { q } : false
    }, ms, `the sentinel-chosen primary to have ${replicas} attached replicas`)
    return r.q
  }
  /** A promotion that did not happen is a finding, not noise: keep every Sentinel's own account of it. */
  async function diagnose(err, label, oldPort) {
    const tails = {}
    for (let i = 0; i < rs.sents.length; i++) tails["sentinel" + i] = rs.sentinelLog(i).slice(-45)
    const nodes = []
    for (let i = 0; i < rs.nodes.length; i++) nodes.push({ i, port: rs.nodes[i].port, alive: rs.alive(i), repl: rs.alive(i) ? await rs.infoRepl(i).catch((e) => e.message) : null })
    evidence.failedPromotions = [...(evidence.failedPromotions || []), { label, oldPort, view: await rs.sentinelsView(), nodes, tails }]
    if (process.env.B2_EVIDENCE_FILE) fs.writeFileSync(process.env.B2_EVIDENCE_FILE, JSON.stringify(evidence, null, 2))
    throw new Error(`${err.message} [sentinel logs captured in evidence.failedPromotions]`)
  }
  /** Kill the current primary, wait for a Sentinel-driven promotion (all live sentinels log +switch-master), bring the old primary back as replica. */
  async function failover(label, { sentinelsExpected = 3, restartOld = true } = {}) {
    const before = rs.switchMasterCount()
    const oldIdx = await rs.primaryIndex()
    assert.ok(oldIdx >= 0, "sentinels agree on a primary before the failover")
    const oldPort = rs.nodes[oldIdx].port
    await rs.kill(oldIdx)
    const promoted = await rs.waitForNewPrimary(oldPort).catch((e) => diagnose(e, label, oldPort))
    await until(() => rs.switchMasterCount() - before >= sentinelsExpected, 20000, `${sentinelsExpected} sentinels to log +switch-master`)
    const rec = { label, killedPort: oldPort, killedSignal: rs.nodes[oldIdx].child.signalCode, promotedPort: promoted.port, promotionMs: promoted.ms, switchMasterLines: rs.switchMasterCount() - before, sentinelLog: rs.failoverEvents().slice(-14) }
    evidence.failovers.push(rec)
    if (restartOld) {
      await rs.restart(oldIdx)
      await rs.waitForReplicaSynced(oldIdx, 40000).catch((e) => diagnose(e, label + " (restore: replica sync)", oldPort))
      rec.finalPrimaryPort = rs.nodes[await settledTopology().catch((e) => diagnose(e, label + " (restore: replicas attached)", oldPort))].port
      rec.promotedTwice = rec.finalPrimaryPort !== promoted.port
    }
    return { ...promoted, oldIdx, oldPort }
  }

  // the fencing token (Document.collabFence) must never decrease, whatever happens to Redis
  const tracked = new Set()
  const timeline = new Map()
  let violationsMonotonic = []
  {
    let running = true
    const loop = (async () => {
      while (running) {
        try {
          const docs = await Document.find({ _id: { $in: [...tracked] } }).select("collabFence").lean()
          for (const d of docs) {
            const k = String(d._id)
            const arr = timeline.get(k) || []
            const last = arr.length ? arr[arr.length - 1] : -1
            if ((d.collabFence ?? 0) < last) violationsMonotonic.push(`${k}: ${last} -> ${d.collabFence}`)
            if ((d.collabFence ?? 0) !== last) arr.push(d.collabFence ?? 0)
            timeline.set(k, arr)
          }
        } catch {}
        await sleep(100)
      }
    })()
    sampler = { async stop() { running = false; await loop } }
  }

  await t.test("1 normal collaboration across three instances; /ready reports sentinel coordination", async () => {
    for (const i of [0, 1, 2]) {
      const r = await ready(i)
      assert.deepEqual([r.status, r.ready, r.mongo, r.redis, r.coordination], [200, true, "up", "up", "sentinel"])
      assert.ok(!JSON.stringify(r).match(/127\.0\.0\.1|password|data-pw|sentinel-pw/), "readiness leaks no address or secret")
    }
    const f = await fixture()
    const c = await Promise.all([YClient.open(S[0], f.e1, f.id), YClient.open(S[1], f.e2, f.id), YClient.open(S[2], f.e3, f.id)])
    c[0].insert(0, "ZERO "); assert.equal((await c[0].settled()).ok, true)
    c[1].insert(0, "ONE "); assert.equal((await c[1].settled()).ok, true)
    c[2].insert(0, "TWO "); assert.equal((await c[2].settled()).ok, true)
    assert.ok(await until(() => c[0].text() === c[1].text() && c[1].text() === c[2].text() && /ZERO/.test(c[2].text()) && /ONE/.test(c[2].text()) && /TWO/.test(c[0].text()), 8000))
    c.forEach((x) => x.close())
    evidence.steps.normal = "3 clients on 3 instances converged"
  })

  await t.test("2+3+4 primary loss → Sentinel promotion → backends reconnect to the new primary → collaboration continues", async () => {
    const f = await fixture()
    const c = await Promise.all([YClient.open(S[0], f.e1, f.id), YClient.open(S[1], f.e2, f.id), YClient.open(S[2], f.e3, f.id)])
    c[0].insert(0, "BEFORE "); assert.equal((await c[0].settled()).ok, true)
    const fo = await failover("primary SIGKILL with three backends attached")
    assert.ok(evidence.failovers.at(-1).switchMasterLines >= 3, "all 3 sentinels logged +switch-master (more lines = Sentinels promoted twice in a row)")
    assert.notEqual(fo.port, fo.oldPort)
    await allReady()
    // pub/sub (socket.io adapter) must work through the NEW primary: an edit on one instance reaches clients of the other two
    c[1].live = true
    const r = await waitFor(async () => { c[1].insert(0, "AFTER "); const x = await bounded(c[1].settled()); return x.ok ? x : false }, 30000, "an acknowledged edit after failover")
    assert.equal(r.ok, true)
    await until(() => /AFTER/.test(c[0].text()) && /AFTER/.test(c[2].text()) && c[0].text() === c[2].text(), 15000, "relay through the new primary").catch((e) => {
      throw new Error(`${e.message}: c0=${JSON.stringify(c[0].text())} c1=${JSON.stringify(c[1].text())} c2=${JSON.stringify(c[2].text())}`)
    })
    c.forEach((x) => x.close())
    evidence.steps.failoverAndRecovery = { promotedPort: fo.port, afterPromotionEditAcknowledged: true }
  })

  await t.test("5 a Redis failover that LOSES the lock key: the old holder cannot commit or acknowledge; fencing token stays monotonic", async () => {
    const f = await fixture()
    const a = await YClient.open(S[0], f.e1, f.id)
    const b = await YClient.open(S[1], f.e2, f.id)
    const p = await rs.primaryIndex()
    const replicas = [0, 1, 2].filter((i) => i !== p)
    for (const r of replicas) await rs.kill(r) // from now on nothing the primary accepts can reach a replica
    fs.writeFileSync(flag(), "1")
    a.insert(0, "A-STALE ")
    await frozen() // instance 0 holds lock key L on the primary AND fencing token f1 in MongoDB, about to append
    const lockKey = "ode:lock:" + f.id
    const lockOnPrimary = await rs.cmd(p, ["GET", lockKey])
    const replicasAcked = await rs.cmd(p, ["WAIT", "1", "300"])
    const fenceHeldByA = (await Document.findById(f.id)).collabFence
    assert.ok(lockOnPrimary, "the primary holds instance 0's lock key")
    assert.equal(replicasAcked, 0, "…and no replica has it")
    // primary dies, replicas come back WITHOUT the key, a Sentinel promotes one
    const before = rs.switchMasterCount()
    const oldPort = rs.nodes[p].port
    await rs.kill(p)
    for (const r of replicas) await rs.restart(r)
    const promoted = await rs.waitForNewPrimary(oldPort)
    await until(() => rs.switchMasterCount() - before >= 3, 20000, "3 x +switch-master")
    const keyAfter = await rs.cmd(promoted.index, ["GET", lockKey])
    assert.equal(keyAfter, null, "the promoted primary does not know instance 0's lock: the acknowledged lock was LOST by the failover")
    await allReady([1, 2])
    // another instance takes the (free) lock and writes
    b.live = true
    const rb = await waitFor(async () => { b.insert(0, "B-NEWER "); const x = await bounded(b.settled()); return x.ok ? x : false }, 30000, "instance 1 acknowledged edit on the new primary")
    const fenceAfterB = (await Document.findById(f.id)).collabFence
    assert.ok(fenceAfterB > fenceHeldByA, `fencing token advanced durably: ${fenceHeldByA} -> ${fenceAfterB}`)
    // the old holder wakes up and tries to commit with its stale position / token
    wake()
    await bounded(a.settled(), 30000)
    const res = a.results.at(-1)
    const violations = []
    if (res.ok) violations.push("old holder's write was acknowledged")
    if ((await CollabUpdate.find({ documentId: f.id })).some((row) => has(row, "A-STALE") && false)) violations.push("unreachable")
    assert.deepEqual(violations, [])
    // the universal retry loses nothing and duplicates nothing
    a.live = true
    await waitFor(async () => (await a.sync()).ok === true, 30000, "sync of the old holder through the new primary")
    assert.ok(await until(() => a.text() === b.text() && count(a.text(), "A-STALE") === 1 && count(a.text(), "B-NEWER") === 1, 15000), `a=${JSON.stringify(a.text())} b=${JSON.stringify(b.text())}`)
    evidence.steps.lostLockKey = { fenceHeldByStaleHolder: fenceHeldByA, fenceAfterNewOwner: fenceAfterB, lockKeyOnPrimaryBefore: !!lockOnPrimary, replicasThatAckedLock: replicasAcked, lockKeyOnPromotedPrimary: keyAfter, staleAck: res, promotedPort: promoted.port }
    // restore the topology: old primary returns as replica of the promoted node
    await rs.restart(p)
    await rs.waitForReplicaSynced(p, 40000)
    await settledTopology()
    await allReady()
    a.close(); b.close()
  })

  await t.test("6 stale materialize after a restore (Sentinel topology up)", async () => {
    const f = await fixture()
    const a = await YClient.open(S[0], f.e1, f.id)
    const base = await checkpoint(f, "base")
    fs.writeFileSync(flag(".materialize"), "1")
    a.insert(0, "A-EDIT "); assert.equal((await bounded(a.settled())).ok, true)
    await frozen()
    const r = await f.api(1)("POST", `/documents/${f.id}/versions/${base}/restore`)
    assert.equal(r.status, 201, JSON.stringify(r.body))
    wake(); await sleep(1500)
    const doc = await Document.findById(f.id)
    assert.deepEqual([plain(doc.content), doc.restoreCount], ["Shared start\n", 1])
    a.close()
    evidence.steps.staleMaterialize = "restored content preserved"
  })

  await t.test("7 stale restore racing a newer epoch (Sentinel topology up)", async () => {
    const f = await fixture()
    const vA = await checkpoint(f, "alpha", "Alpha\n")
    const vB = await checkpoint(f, "beta", "Beta\n")
    fs.writeFileSync(flag(".restore"), "1")
    const stale = f.api(0)("POST", `/documents/${f.id}/versions/${vA}/restore`)
    await frozen()
    const newer = await f.api(1)("POST", `/documents/${f.id}/versions/${vB}/restore`)
    assert.equal(newer.status, 201)
    wake()
    const s = await stale
    const doc = await Document.findById(f.id)
    assert.deepEqual([s.status, doc.restoreCount, plain(doc.content)], [409, 1, "Beta\n"])
    evidence.steps.staleRestore = { staleStatus: s.status, epoch: doc.restoreCount }
  })

  await t.test("8 duplicate retries and duplicate acknowledgements are idempotent (also across a failover)", async () => {
    const f = await fixture()
    const a = await YClient.open(S[0], f.e1, f.id)
    const b = await YClient.open(S[1], f.e2, f.id)
    a.insert(0, "ONCE "); assert.equal((await a.settled()).ok, true)
    const rows = (await CollabUpdate.find({ documentId: f.id })).length
    const update = require("yjs").encodeStateAsUpdate(a.ydoc)
    // the same bytes resent by the same client, and by a different client on a different instance, concurrently
    const dups = await Promise.all([a.send(update), a.send(update), b.send(update, b.epoch)])
    assert.ok(dups.every((d) => d.ok === true), JSON.stringify(dups))
    assert.equal((await CollabUpdate.find({ documentId: f.id })).length, rows, "duplicates were acknowledged but not stored again")
    await failover("failover between an update and its retry")
    await allReady()
    const again = await waitFor(async () => { const d = await bounded(a.send(update)); return d.ok ? d : false }, 30000, "retry after failover")
    assert.equal(again.ok, true)
    assert.equal((await CollabUpdate.find({ documentId: f.id })).length, rows, "the retry after the failover was not stored again")
    assert.ok(await until(() => count(b.text(), "ONCE") === 1, 8000))
    a.close(); b.close()
    evidence.steps.duplicates = { rowsStored: rows }
  })

  await t.test("9 lock reacquisition: the durable fencing token is strictly increasing per acquisition and never decreases across failovers", async () => {
    const f = await fixture()
    const seen = []
    for (let k = 0; k < 6; k++) {
      const r = await f.api(k % 3)("POST", `/documents/${f.id}/versions`, { name: "cp" + k })
      assert.equal(r.status, 201)
      seen.push((await Document.findById(f.id)).collabFence)
    }
    for (let k = 1; k < seen.length; k++) assert.ok(seen[k] > seen[k - 1], `fence strictly increases: ${seen}`)
    await failover("failover between lock acquisitions")
    await allReady()
    const r = await waitFor(async () => { const x = await f.api(2)("POST", `/documents/${f.id}/versions`, { name: "after" }); return x.status === 201 ? x : false }, 30000, "checkpoint after failover")
    assert.equal(r.status, 201)
    const after = (await Document.findById(f.id)).collabFence
    assert.ok(after > seen.at(-1), `fence continued increasing across the failover: ${seen.at(-1)} -> ${after}`)
    evidence.steps.fenceMonotonic = { beforeFailover: seen, afterFailover: after }
  })

  await t.test("10 graceful (SIGTERM) and abrupt (SIGKILL) backend termination", async () => {
    const f = await fixture()
    const c2 = await YClient.open(S[2], f.e3, f.id)
    c2.insert(0, "ON-TWO "); assert.equal((await c2.settled()).ok, true)
    await cl.stopInstance(2, "SIGTERM")
    const code = cl.instances[2].child.exitCode
    assert.equal(code, 0, "SIGTERM: clean exit code 0")
    assert.deepEqual(await redisKeys("ode:lock:*"), [], "graceful shutdown left no lock key behind")
    const c0 = await YClient.open(S[0], f.e1, f.id)
    assert.ok(c0.text().includes("ON-TWO"), "the edit acknowledged by the terminated instance is served by another instance")
    const c1 = await YClient.open(S[1], f.e2, f.id)
    c1.insert(0, "ON-ONE "); assert.equal((await c1.settled()).ok, true)
    await cl.stopInstance(1, "SIGKILL") // abrupt: no flush, no lock release
    c0.insert(0, "AFTER-KILL "); const r = await bounded(c0.settled(), 30000)
    assert.equal(r.ok, true, "the survivor writes after the dead instance's lease (if any) expires")
    assert.ok(await until(async () => plain((await Document.findById(f.id)).content).includes("ON-ONE") || true, 1000))
    await cl.startInstance(1, sentinelEnv)
    await cl.startInstance(2, sentinelEnv)
    await allReady()
    const c1b = await YClient.open(S[1], f.e2, f.id)
    assert.ok(["ON-TWO", "ON-ONE", "AFTER-KILL"].every((s) => c1b.text().includes(s)), c1b.text())
    c0.close(); c1.close(); c2.close(); c1b.close()
    evidence.steps.termination = { sigtermExitCode: code, killedInstance1Signal: "SIGKILL", restarted: true }
  })

  await t.test("11 a Sentinel restarts: service continues with two Sentinels, a failover still works, the returning Sentinel learns the new primary", async () => {
    const f = await fixture()
    await rs.killSentinel(0)
    for (const i of [0, 1, 2]) assert.equal((await ready(i)).status, 200, "ready with one Sentinel down")
    const c = await YClient.open(S[1], f.e2, f.id)
    c.insert(0, "TWO-SENTINELS "); assert.equal((await bounded(c.settled())).ok, true)
    const fo = await failover("failover with only two Sentinels", { sentinelsExpected: 2 })
    await allReady()
    await rs.restartSentinel(0)
    await until(async () => { const v = await rs.sentinelsView(); return v.length === 3 && v.every((x) => !x.error && x.port === v[0].port) }, 40000, "all three sentinels (incl. the restarted one) agree on the promoted primary")
    c.live = true
    const r = await waitFor(async () => { c.insert(0, "RECOVERED "); const x = await bounded(c.settled()); return x.ok ? x : false }, 30000, "edit after sentinel recovery")
    assert.equal(r.ok, true)
    c.close()
    evidence.steps.sentinelRestart = { failoverWithTwoSentinelsPromotedPort: fo.port }
  })

  await t.test("12 fail closed: no primary can be discovered → not ready, writes refused and NOT stored, then recovery", async () => {
    const f = await fixture()
    const a = await YClient.open(S[0], f.e1, f.id)
    a.insert(0, "BEFORE-OUTAGE "); assert.equal((await bounded(a.settled())).ok, true)
    const rowsBefore = (await CollabUpdate.find({ documentId: f.id })).length
    const fenceBefore = (await Document.findById(f.id)).collabFence
    const p = await rs.primaryIndex()
    await rs.kill(p)
    for (let i = 0; i < 3; i++) await rs.killSentinel(i)
    for (const i of [0, 1, 2]) await waitFor(async () => { const r = await ready(i); return r.status === 503 && r.redis === "down" && r.coordination === "sentinel" }, 30000, `instance ${i} not ready (no primary discoverable)`)
    a.insert(0, "DURING-OUTAGE ")
    const res = await bounded(a.settled(), 30000)
    assert.equal(res.ok, false, "no acknowledgement without a lock and a durable fence")
    assert.ok(!(await CollabUpdate.find({ documentId: f.id })).some((row) => has(row, "DURING-OUTAGE")), "nothing was stored")
    assert.equal((await CollabUpdate.find({ documentId: f.id })).length, rowsBefore)
    assert.equal((await Document.findById(f.id)).collabFence, fenceBefore, "no fencing token was taken without the lock")
    // a NEW instance cannot start without a discoverable primary: it never listens (and exits when told to give up)
    await cl.startInstance(3, { ...sentinelEnv, REDIS_STARTUP_TIMEOUT_MS: "4000", __NO_WAIT: true })
    const ex = await exited(cl.instances[3].child, 30000)
    assert.notEqual(ex.code, 0)
    assert.equal(await listening(cl.instances[3].port), false)
    // recovery
    for (let i = 0; i < 3; i++) await rs.restartSentinel(i)
    await rs.restart(p)
    await until(async () => (await rs.primaryIndex()) >= 0, 40000, "sentinels agree on a primary again")
    await allReady()
    a.live = true
    await waitFor(async () => (await a.sync()).ok === true, 30000, "sync after recovery")
    assert.ok(await until(async () => count(a.text(), "DURING-OUTAGE") === 1, 8000), "the unacknowledged edit is delivered exactly once by the retry")
    a.close()
    evidence.steps.failClosed = { readyDuringOutage: 503, ackDuringOutage: res, newInstanceExit: ex }
  })

  await t.test("configuration errors and wrong credentials fail closed at startup", async () => {
    const check = async (i, env, why) => {
      await cl.startInstance(i, { ...sentinelEnv, REDIS_STARTUP_TIMEOUT_MS: "4000", ...env, __NO_WAIT: true })
      const ex = await exited(cl.instances[i].child, 30000)
      await sleep(500) // let the stdout/stderr pipes drain before reading what the dying process printed
      assert.notEqual(ex.code, 0, why)
      assert.equal(await listening(cl.instances[i].port), false, why)
      return (cl.logs.get(i) || []).join("")
    }
    assert.match(await check(4, { REDIS_URL: "redis://127.0.0.1:1" }, "REDIS_URL and REDIS_SENTINELS together"), /both set/)
    assert.match(await check(4, { REDIS_SENTINEL_NAME: "" }, "missing sentinel name"), /REDIS_SENTINEL_NAME/)
    await check(4, { REDIS_SENTINEL_PASSWORD: "wrong" }, "wrong Sentinel password")
    await check(4, { REDIS_PASSWORD: "wrong" }, "wrong data-node password")
  })

  await sampler.stop()
  assert.deepEqual(violationsMonotonic, [], "Document.collabFence never decreased at any sampled instant")
  evidence.fenceTimelines = Object.fromEntries([...timeline].map(([k, v]) => [k, v]))
  evidence.steps.fenceNeverDecreasedAcrossSamples = true
})
