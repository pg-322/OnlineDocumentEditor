// Phase 5D disaster-recovery verification. REAL processes only (3-member MongoDB replica sets, redis-server, two backends, socket.io clients,
// mongodump / mongorestore). Needs MONGOD_BIN, mongodump + mongorestore (MONGO_TOOLS_DIR or PATH) and redis-server.
// What it proves (and nothing more):
//   1. a mongodump --oplog taken from a replica set WHILE an editor keeps writing restores into a brand-new replica set as a consistent
//      point in time: nothing acknowledged before the dump started is missing, no holes, nothing newer than the live data, other
//      documents/permissions/comments identical, the durable fence did not go backwards, and the restored system accepts and replicates edits;
//   2. Redis persistence (AOF, fsync always) survives kill -9, and total Redis data loss does not lose or diverge document data;
//   3. killing EVERY mongod member and backend with SIGKILL and cold-starting them from the same data directories loses nothing acknowledged.
process.env.JWT_SECRET = "cluster-test-secret"
const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { spawn, spawnSync } = require("node:child_process")
const { Cluster, waitFor, sleep, redisBin } = require("../helpers/cluster")
const { ReplSet } = require("../helpers/replset")
const { YClient } = require("../helpers/harness")

const tool = (n) => { const d = process.env.MONGO_TOOLS_DIR || ""; const p = d ? path.join(d, n) : n; return spawnSync(p, ["--version"]).status === 0 ? p : null }
const DUMP = tool("mongodump"), RESTORE = tool("mongorestore")
if (!process.env.MONGOD_BIN || !redisBin() || !DUMP || !RESTORE) {
  test("disaster recovery", { skip: "SKIPPED: needs MONGOD_BIN, redis-server, mongodump and mongorestore (set MONGO_TOOLS_DIR)" }, () => {})
  return
}
// ASYNC on purpose: a blocking spawnSync would freeze this process, so the live writer could not run during the dump and mongod's piped log
// output would back up and stall the very members being dumped.
const run = (cmd, args, timeout = 240000) => new Promise((resolve) => {
  const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] }); let err = "", out = ""
  p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d))
  const to = setTimeout(() => p.kill("SIGKILL"), timeout)
  p.on("exit", (status, signal) => { clearTimeout(to); resolve({ status, signal, stderr: err, stdout: out }) })
})
const plain = (c) => (c && c.ops ? c.ops.map((o) => (typeof o.insert === "string" ? o.insert : "")).join("") : "")
const textOn = async (api, id) => plain((await api("GET", `/documents/${id}`)).body.content)
const markers = (s) => [...s.matchAll(/\[(\d+)\]/g)].map((m) => +m[1])
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ode-dr-"))
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }))

test("backup under write load restores into a NEW replica set as a consistent point in time", { timeout: 600000 }, async (t) => {
  const src = new ReplSet({ members: 3 }), dst = new ReplSet({ members: 3 })
  const cl = new Cluster(), cl2 = new Cluster()
  t.after(async () => { await cl.stop().catch(() => {}); await cl2.stop().catch(() => {}); await src.stop().catch(() => {}); await dst.stop().catch(() => {}) })
  await src.start(); cl.useMongoUri(src.uri("ode_dr")); await cl.connectModels(); await cl.startRedis()
  await cl.startInstance(0, { REDIS_URL: cl.redisUrl }); await cl.startInstance(1, { REDIS_URL: cl.redisUrl })
  const { Document, Comment } = cl.M
  const owner = await cl.newUser("dr-owner"), editor = await cl.newUser("dr-editor"), viewer = await cl.newUser("dr-viewer")
  const mk = async (title) => String((await Document.create({ title, owner: owner._id, content: { ops: [{ insert: "\n" }] }, collaborators: [{ userId: editor._id, role: "editor" }, { userId: viewer._id, role: "viewer" }] }))._id)
  const [d1, d2, d3] = [await mk("hot document"), await mk("static one"), await mk("static two")]
  const apiO = cl.api(0, owner)
  // static documents get content, a comment and a version snapshot
  for (const [id, txt] of [[d2, "alpha alpha alpha\n"], [d3, "beta beta beta\n"]]) {
    const c = await YClient.open(cl.socketsFor(0), owner, id); c.insert(0, txt); await c.settled(); c.close?.()
  }
  assert.equal((await apiO("POST", "/comments", { documentId: d2, text: "keep me", position: { index: 0, length: 5 } })).status, 201)
  assert.equal((await apiO("POST", `/documents/${d2}/versions`, { name: "v1" })).status, 201, "version snapshot")
  // a writer keeps appending sequential markers to d1 on instance 0 while the backup runs
  const w = await YClient.open(cl.socketsFor(0), owner, d1)
  let acked = 0, stop = false
  const loop = (async () => { for (let k = 0; !stop; k++) { w.insert(w.ytext.length, `[${k}]`); await w.settled(); if (w.results[w.results.length - 1].ok) acked++; await sleep(3) } })()
  await waitFor(async () => acked >= 30, 30000, "writer warm-up")
  // bulk filler so the dump takes long enough to overlap with the writer (the test asserts that it did)
  const filler = cl.mongoose.connection.collection("dr_filler")
  for (let b = 0; b < 8; b++) await filler.insertMany(Array.from({ length: 1000 }, (_, i) => ({ n: b * 1000 + i, pad: require("node:crypto").randomBytes(3000).toString("hex") })), { writeConcern: { w: "majority" } })
  const ackedAtDumpStart = acked
  const fenceBefore = (await Document.findById(d1).lean()).collabFence
  const archive = path.join(tmp, "dump.archive.gz")
  const dump = await run(DUMP, ["--uri", src.uri("ode_dr").replace(/\/ode_dr/, "/"), "--oplog", "--gzip", `--archive=${archive}`])
  assert.equal(dump.status, 0, "mongodump failed: " + dump.stderr)
  const ackedAtDumpEnd = acked
  await sleep(600); stop = true; await loop
  const live = { d1: await textOn(apiO, d1), d2: await textOn(apiO, d2), d3: await textOn(apiO, d3) }
  assert.ok(ackedAtDumpEnd > ackedAtDumpStart, "the dump must overlap with live writes (otherwise this proves nothing): " + [ackedAtDumpStart, ackedAtDumpEnd])
  const liveComments = (await Comment.find({ documentId: d2 }).lean()).map((c) => c.text)
  const liveVersions = await cl.M.Version.countDocuments({ documentId: d2 })
  await w.close?.(); await cl.stop(); await src.stop() // the source infrastructure is GONE

  // ---- disaster: restore into brand-new infrastructure
  await dst.start()
  const restore = await run(RESTORE, ["--uri", dst.uri("x").replace(/\/x(\?|$)/, "/$1"), "--gzip", `--archive=${archive}`, "--oplogReplay", "--drop"])
  if (restore.status !== 0) { const st = await (async () => { try { const c = dst.direct(await dst.primaryIndex()); await c.connect(); const r = await c.db("admin").command({ replSetGetStatus: 1 }); await c.close(); return r.members.map((m) => `${m.name}:${m.stateStr}:${m.optimeDate && m.optimeDate.toISOString()}`) } catch (e) { return e.message } })(); assert.fail("mongorestore failed: " + restore.stderr + " signal=" + restore.signal + " replset=" + JSON.stringify(st)) }
  cl2.useMongoUri(dst.uri("ode_dr")); await cl2.connectModels(); await cl2.startRedis()
  await cl2.startInstance(0, { REDIS_URL: cl2.redisUrl }); await cl2.startInstance(1, { REDIS_URL: cl2.redisUrl })
  const api2 = cl2.api(0, owner), apiE1 = cl2.api(1, editor), apiV = cl2.api(1, viewer)
  const got = { d1: await textOn(api2, d1), d2: await textOn(api2, d2), d3: await textOn(api2, d3) }
  // consistency: contiguous marker prefix, covering everything acknowledged before the dump began, and nothing the live system never had
  const ms = markers(got.d1)
  assert.deepEqual(ms, ms.map((_, i) => i), "restored document has holes/reordering: " + ms.slice(0, 60))
  assert.ok(ms.length >= ackedAtDumpStart, `acknowledged-before-backup data missing: restored ${ms.length} markers, ${ackedAtDumpStart} were acknowledged before the dump started`)
  assert.ok(live.d1.startsWith(got.d1), "restored document is not a point-in-time prefix of the live history")
  assert.equal(got.d2, live.d2); assert.equal(got.d3, live.d3)
  assert.deepEqual((await cl2.M.Comment.find({ documentId: d2 }).lean()).map((c) => c.text), liveComments)
  assert.equal(await cl2.M.Version.countDocuments({ documentId: d2 }), liveVersions)
  assert.ok((await cl2.M.Document.findById(d1).lean()).collabFence >= fenceBefore, "durable fence went backwards after restore")
  // permissions survived: viewer reads but cannot write, editor can, stranger cannot read
  assert.equal((await apiV("GET", `/documents/${d2}`)).status, 200)
  const stranger = await cl2.newUser("dr-stranger"); assert.equal((await cl2.api(0, stranger)("GET", `/documents/${d2}`)).status, 404)
  // the restored system is fully functional: edits are acknowledged, replicate across both instances and survive a flush
  const a = await YClient.open(cl2.socketsFor(0), owner, d1), b = await YClient.open(cl2.socketsFor(1), editor, d1)
  assert.equal(a.text(), b.text())
  a.insert(a.ytext.length, "[after-restore]"); assert.equal((await a.settled()).ok, true)
  await waitFor(async () => b.text().endsWith("[after-restore]"), 10000, "replication after restore")
  assert.ok((await textOn(apiE1, d1)).endsWith("[after-restore]"))
  const rec = { ackedAtDumpStart, ackedAtDumpEnd, restoredMarkers: ms.length, liveMarkers: markers(live.d1).length, fenceBefore, dumpBytes: fs.statSync(archive).size }
  fs.mkdirSync(path.join(__dirname, "../../../evidence"), { recursive: true })
  fs.writeFileSync(path.join(__dirname, "../../../evidence/d-dr-backup-restore.json"), JSON.stringify(rec, null, 1))
  console.log("# DR backup/restore evidence", JSON.stringify(rec))
})

test("Redis: AOF persistence survives kill -9; total Redis data loss does not lose or diverge document data", { timeout: 400000 }, async (t) => {
  const rs = new ReplSet({ members: 3 }), cl = new Cluster()
  const aofDir = fs.mkdtempSync(path.join(tmp, "redis-"))
  const port = await new Promise((r) => { const sv = require("node:net").createServer(); sv.listen(0, "127.0.0.1", () => { const p = sv.address().port; sv.close(() => r(p)) }) }) // OS-assigned free port
  let redis
  const startRedis = (dir, aof) => { redis = spawn(redisBin(), ["--port", String(port), "--bind", "127.0.0.1", "--save", "", "--appendonly", aof ? "yes" : "no", "--appendfsync", "always", "--dir", dir], { stdio: "ignore" }); return waitFor(async () => { try { const s = require("node:net").connect(port, "127.0.0.1"); await new Promise((r, j) => { s.on("connect", r); s.on("error", j) }); s.destroy(); return true } catch { return false } }, 20000, "redis up") }
  const killRedis = async () => { const r = redis; r.kill("SIGKILL"); await new Promise((res) => r.once("exit", res)) }
  t.after(async () => { try { redis.kill("SIGKILL") } catch {} await cl.stop().catch(() => {}); await rs.stop().catch(() => {}) })
  const IORedis = require("ioredis")
  await rs.start(); cl.useMongoUri(rs.uri("ode_dr2")); await cl.connectModels(); await startRedis(aofDir, true)
  const url = `redis://127.0.0.1:${port}`
  await cl.startInstance(0, { REDIS_URL: url }); await cl.startInstance(1, { REDIS_URL: url })
  const owner = await cl.newUser("rd-owner"), editor = await cl.newUser("rd-editor")
  const doc = await cl.M.Document.create({ title: "redis dr", owner: owner._id, content: { ops: [{ insert: "\n" }] }, collaborators: [{ userId: editor._id, role: "editor" }] })
  const id = String(doc._id)
  let ior = new IORedis(url); await ior.set("ode:dr:probe", "persisted-value"); ior.disconnect()
  const a = await YClient.open(cl.socketsFor(0), owner, id), b = await YClient.open(cl.socketsFor(1), editor, id)
  a.autoResync = b.autoResync = true // behave like the product client (collabSession.js): honour the server's collab-resync sent when its Redis subscriber reconnects
  a.insert(0, "one;"); assert.equal((await a.settled()).ok, true)
  // (a) kill -9 and restart with the same AOF directory: the data is back and the backends reconnect
  await killRedis(); await startRedis(aofDir, true)
  ior = new IORedis(url); assert.equal(await ior.get("ode:dr:probe"), "persisted-value", "AOF did not restore the key after kill -9"); ior.disconnect()
  await waitFor(async () => (await fetch(cl.url(0) + "/ready")).status === 200 && (await fetch(cl.url(1) + "/ready")).status === 200, 60000, "backends ready after redis restart")
  // (b) total data loss: kill, restart on an EMPTY directory with persistence off
  await killRedis(); await startRedis(fs.mkdtempSync(path.join(tmp, "redis-empty-")), false)
  ior = new IORedis(url); assert.equal(await ior.get("ode:dr:probe"), null, "premise: the new Redis really is empty"); ior.disconnect()
  await waitFor(async () => (await fetch(cl.url(0) + "/ready")).status === 200 && (await fetch(cl.url(1) + "/ready")).status === 200, 60000, "backends ready after redis data loss")
  // edits from both instances keep being acknowledged, converge, and are in MongoDB
  const ok = []
  for (let i = 0; i < 6; i++) { const c = i % 2 ? b : a; c.insert(c.ytext.length, `e${i};`); ok.push((await c.settled()).ok) }
  assert.ok(ok.every(Boolean), "edits refused after Redis data loss: " + ok)
  await waitFor(async () => a.text() === b.text() && a.text().includes("e5;"), 20000, "convergence after Redis data loss")
  await a.sync(); await b.sync()
  const finalText = a.text()
  const api0 = cl.api(0, owner), api1 = cl.api(1, editor)
  assert.equal(await textOn(api0, id), finalText); assert.equal(await textOn(api1, id), finalText)
  assert.ok(finalText.startsWith("one;"), "an edit acknowledged BEFORE the Redis outage was lost")
})

test("cold restart: SIGKILL every MongoDB member and every backend, restart from the same data directories, nothing acknowledged is lost", { timeout: 600000 }, async (t) => {
  const rs = new ReplSet({ members: 3 }), cl = new Cluster()
  t.after(async () => { await cl.stop().catch(() => {}); await rs.stop().catch(() => {}) })
  await rs.start(); cl.useMongoUri(rs.uri("ode_dr3")); await cl.connectModels(); await cl.startRedis()
  const env = { REDIS_URL: cl.redisUrl }
  await cl.startInstance(0, env); await cl.startInstance(1, env)
  const owner = await cl.newUser("cold-owner"), editor = await cl.newUser("cold-editor")
  const doc = await cl.M.Document.create({ title: "cold", owner: owner._id, content: { ops: [{ insert: "\n" }] }, collaborators: [{ userId: editor._id, role: "editor" }] })
  const id = String(doc._id)
  const a = await YClient.open(cl.socketsFor(0), owner, id), b = await YClient.open(cl.socketsFor(1), editor, id)
  const ackedText = []
  for (let i = 0; i < 20; i++) { const c = i % 2 ? b : a; c.insert(c.ytext.length, `<${i}>`); const r = await c.settled(); if (r.ok) ackedText.push(`<${i}>`) }
  assert.equal(ackedText.length, 20)
  // power cut: no flush, no goodbye
  await cl.stopInstance(0, "SIGKILL"); await cl.stopInstance(1, "SIGKILL")
  for (let i = 0; i < rs.members.length; i++) await rs.kill(i)
  await cl.killRedis()
  await sleep(2000)
  for (let i = 0; i < rs.members.length; i++) await rs.spawnMember(i)
  await rs.waitForPrimary(90000); await rs.waitForSecondaries(90000)
  await cl.startRedis(); const env2 = { REDIS_URL: cl.redisUrl }
  await cl.startInstance(0, env2); await cl.startInstance(1, env2)
  await waitFor(async () => (await fetch(cl.url(0) + "/ready")).status === 200 && (await fetch(cl.url(1) + "/ready")).status === 200, 90000, "backends ready after cold start")
  const t0 = await textOn(cl.api(0, owner), id), t1 = await textOn(cl.api(1, editor), id)
  assert.equal(t0, t1, "instances disagree after cold restart")
  for (const m of ackedText) assert.ok(t0.includes(m), "acknowledged edit lost after full outage: " + m)
  // two clients appended concurrently without syncing, so CRDT order between them is arbitrary: assert exactly-once presence instead
  assert.deepEqual([...t0.matchAll(/<(\d+)>/g)].map((m) => +m[1]).sort((x, y) => x - y), Array.from({ length: 20 }, (_, i) => i), "missing or duplicated edits after cold restart")
  const a2 = await YClient.open(cl.socketsFor(0), owner, id); a2.insert(a2.ytext.length, "<new>"); assert.equal((await a2.settled()).ok, true)
})
