// Real multi-process test cluster: one mongod, one redis-server, N backend processes (src/server.js).
// Nothing here is mocked. Needs MONGOD_BIN (or MONGO_TEST_URI) and a redis-server binary (REDIS_BIN or PATH).
const { spawn, spawnSync } = require("node:child_process")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const net = require("node:net")
const { io: connect } = require("socket.io-client")
const jwt = require("jsonwebtoken")

const SECRET = "cluster-test-secret"
const backendDir = path.join(__dirname, "../..")

const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
    s.on("error", reject)
  })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function redisBin() {
  if (process.env.REDIS_BIN) return process.env.REDIS_BIN
  const r = spawnSync("which", ["redis-server"])
  return r.status === 0 ? String(r.stdout).trim() : null
}
const available = () => !!((process.env.MONGO_TEST_URI || process.env.MONGOD_BIN) && redisBin())

async function waitFor(fn, ms, what) {
  const end = Date.now() + ms
  let last
  while (Date.now() < end) {
    try {
      const v = await fn()
      if (v) return v
    } catch (e) {
      last = e
    }
    await sleep(40)
  }
  throw new Error(`timeout waiting for ${what}${last ? ": " + last.message : ""}`)
}

class Cluster {
  constructor() {
    this.dirs = []
    this.procs = new Set()
    this.instances = []
    this.logs = new Map()
  }

  /** Use an externally managed MongoDB (e.g. a ReplSet from helpers/replset.js) instead of a private standalone mongod. */
  useMongoUri(uri) {
    this.mongoUri = uri
    this.externalMongo = true
  }

  async startMongo() {
    if (this.externalMongo) return
    if (process.env.MONGO_TEST_URI) {
      this.mongoUri = process.env.MONGO_TEST_URI.replace(/\/?$/, "/") + "ode_cluster_" + Date.now()
      return
    }
    // Restartable: the port and data directory are kept so a stopped mongod comes back with the same data.
    const first = !this.mongoPort
    if (first) {
      this.mongoPort = await freePort()
      this.mongoDir = fs.mkdtempSync(path.join(os.tmpdir(), "ode-cl-mongo-"))
      this.dirs.push(this.mongoDir)
    }
    this.mongo = spawn(process.env.MONGOD_BIN, ["--dbpath", this.mongoDir, "--port", String(this.mongoPort), "--bind_ip", "127.0.0.1", "--nounixsocket"], { stdio: ["ignore", "pipe", "pipe"] })
    this.procs.add(this.mongo)
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("mongod did not start")), 30000)
      this.mongo.stdout.on("data", (b) => /waiting for connections/i.test(String(b)) && (clearTimeout(t), resolve()))
      this.mongo.on("exit", (c) => reject(new Error("mongod exited " + c)))
    })
    if (first) this.mongoUri = `mongodb://127.0.0.1:${this.mongoPort}/ode_cluster_${Date.now()}`
  }
  async killMongo() {
    // SIGKILL with w:1 writes can lose the last <100 ms of data (journal not yet synced). That is MongoDB
    // durability, not an application property, so make everything written so far durable first; the test is
    // about the OUTAGE (process gone, connections refused), not about unsynced journal data.
    await this.mongoose.connection.db.admin().command({ fsync: 1 }).catch(() => {})
    const m = this.mongo
    m.removeAllListeners("exit")
    const done = new Promise((res) => m.once("exit", res))
    m.kill("SIGKILL")
    await done
    this.procs.delete(m)
  }

  async startRedis() {
    if (!this.redisPort) this.redisPort = await freePort()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ode-cl-redis-"))
    this.dirs.push(dir)
    this.redis = spawn(redisBin(), ["--port", String(this.redisPort), "--bind", "127.0.0.1", "--save", "", "--appendonly", "no", "--dir", dir], { stdio: "ignore" })
    this.procs.add(this.redis)
    await waitFor(
      () =>
        new Promise((resolve) => {
          const s = net.connect(this.redisPort, "127.0.0.1", () => (s.destroy(), resolve(true)))
          s.on("error", () => resolve(false))
        }),
      10000,
      "redis"
    )
    this.redisUrl = `redis://127.0.0.1:${this.redisPort}`
  }
  async killRedis() {
    const r = this.redis
    r.kill("SIGKILL")
    await new Promise((res) => r.once("exit", res))
    this.procs.delete(r)
  }

  /** Start (or restart) backend instance `i`. env overrides allowed. */
  async startInstance(i, env = {}) {
    const inst = (this.instances[i] = this.instances[i] || { port: null })
    if (!inst.port) inst.port = await freePort()
    const flag = path.join(os.tmpdir(), `ode-freeze-${process.pid}-${i}`)
    inst.freezeFlag = flag
    const args = []
    if (env.ODE_FREEZE) args.push("--require", path.join(__dirname, "freeze-hook.js"))
    args.push(path.join(backendDir, "src/server.js"))
    const child = spawn(process.execPath, args, {
      cwd: backendDir,
      env: {
        ...process.env,
        PORT: String(inst.port),
        MONGO_URI: this.mongoUri,
        REDIS_URL: this.redisUrl,
        JWT_SECRET: SECRET,
        CLIENT_ORIGIN: "http://localhost:3001",
        LOG_LEVEL: process.env.CLUSTER_LOG_LEVEL || "silent",
        COLLAB_MATERIALIZE_MS: "250",
        VERSION_MIN_INTERVAL_MS: "3600000",
        SOCKET_REVALIDATE_MS: "600000",
        RATE_LIMIT_GLOBAL: "1000000",
        RATE_LIMIT_WRITE: "1000000",
        RATE_LIMIT_SHARE: "1000000",
        RATE_LIMIT_CREATE: "1000000",
        LOCK_TTL_MS: "1500",
        CLUSTER_ACK_TIMEOUT_MS: "2000",
        ODE_FREEZE_FLAG: flag,
        ...env,
        __NO_WAIT: undefined,
      },
      stdio: ["ignore", "pipe", "pipe"],
    })
    inst.child = child
    const lines = []
    this.logs.set(i, lines)
    child.stdout.on("data", (b) => lines.push(String(b)))
    child.stderr.on("data", (b) => lines.push(String(b)))
    this.procs.add(child)
    child.on("exit", () => this.procs.delete(child))
    if (env.__NO_WAIT) return inst
    await waitFor(async () => (await fetch(this.url(i) + "/ready")).status === 200, 20000, `instance ${i} ready`)
    return inst
  }
  url(i) {
    return `http://127.0.0.1:${this.instances[i].port}`
  }
  async stopInstance(i, signal = "SIGKILL") {
    const c = this.instances[i].child
    if (!c || c.exitCode !== null) return
    const done = new Promise((r) => c.once("exit", r))
    c.kill(signal)
    await done
  }
  /** Process state letter from /proc ("T" = stopped). */
  procState(i) {
    try {
      return fs.readFileSync(`/proc/${this.instances[i].child.pid}/stat`, "utf8").split(") ")[1][0]
    } catch {
      return "?"
    }
  }

  // ---- data helpers (run in the test process against the SAME mongod) ----
  async connectModels() {
    process.env.JWT_SECRET = SECRET
    this.mongoose = require("mongoose")
    await this.mongoose.connect(this.mongoUri, { serverSelectionTimeoutMS: 15000 })
    this.M = {
      User: require("../../src/models/User"),
      Document: require("../../src/models/Document"),
      Version: require("../../src/models/Version"),
      Comment: require("../../src/models/Comment"),
      CollabUpdate: require("../../src/models/CollabUpdate"),
    }
    await Promise.all(Object.values(this.M).map((m) => m.init()))
  }
  newUser(name) {
    return this.M.User.create({ name, email: `${name}-${Math.random().toString(36).slice(2, 8)}@x.test`, googleId: `g-${name}-${Math.random().toString(36).slice(2)}` })
  }
  token(user) {
    return jwt.sign({ userId: String(user._id), email: user.email }, SECRET)
  }
  api(i, user) {
    return (method, p, body) =>
      fetch(this.url(i) + p, {
        method,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.token(user)}` },
        body: body ? JSON.stringify(body) : undefined,
      }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }))
  }
  socket(i, user) {
    const s = connect(this.url(i), { transports: ["websocket"], auth: { token: this.token(user) }, reconnection: false })
    this.sockets = this.sockets || []
    this.sockets.push(s)
    return new Promise((resolve, reject) => {
      s.on("connect", () => resolve(s))
      s.on("connect_error", reject)
    })
  }

  /** {client, emitAck} in the shape YClient expects, bound to backend instance i. */
  socketsFor(i) {
    return { client: (user) => this.socket(i, user), emitAck: (s, ev, payload) => new Promise((r) => s.emit(ev, payload, r)) }
  }

  dumpLogs() {
    for (const [i, lines] of this.logs) console.error(`--- instance ${i} log ---\n` + lines.join("").slice(-6000))
  }

  async stop() {
    if (process.env.CLUSTER_DEBUG) this.dumpLogs()
    for (const s of this.sockets || []) s.disconnect()
    if (this.mongoose) await this.mongoose.disconnect().catch(() => {})
    for (const p of this.procs) p.kill("SIGKILL")
    await sleep(200)
    for (const d of this.dirs) fs.rmSync(d, { recursive: true, force: true })
  }
}

module.exports = { Cluster, available, waitFor, sleep, redisBin }
