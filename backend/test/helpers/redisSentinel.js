// Real Redis Sentinel topology for tests: N data nodes (1 primary + replicas) and M `redis-server --sentinel`
// processes, all password protected. Nothing is mocked: every failover observed through this helper was
// performed by a Sentinel process (see failoverEvents(), which reads Sentinel's own `+switch-master` log lines).
const { spawn, spawnSync } = require("node:child_process")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const net = require("node:net")

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const freePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer()
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address()
      s.close(() => resolve(port))
    })
    s.on("error", reject)
  })

function redisBin() {
  if (process.env.REDIS_BIN) return process.env.REDIS_BIN
  const r = spawnSync("which", ["redis-server"])
  return r.status === 0 ? String(r.stdout).trim() : null
}
const available = () => !!redisBin()

async function until(fn, ms, what, step = 50) {
  const end = Date.now() + ms
  let last
  while (Date.now() < end) {
    try {
      const v = await fn()
      if (v) return v
    } catch (e) {
      last = e
    }
    await sleep(step)
  }
  throw new Error(`timeout (${ms}ms) waiting for ${what}${last ? ": " + last.message : ""}`)
}

class RedisSentinel {
  /**
   * @param {object} o
   * @param {number} [o.replicas=2] @param {number} [o.sentinels=3] @param {string} [o.password]
   * @param {string} [o.sentinelPassword] @param {string} [o.masterName="mymaster"]
   * @param {number} [o.downAfterMs=1000] @param {number} [o.failoverTimeoutMs=4000] @param {boolean} [o.aof=true]
   */
  constructor(o = {}) {
    this.nReplicas = o.replicas ?? 2
    this.nSentinels = o.sentinels ?? 3
    this.password = o.password || "data-pw-" + Math.random().toString(36).slice(2)
    this.sentinelPassword = o.sentinelPassword || "sentinel-pw-" + Math.random().toString(36).slice(2)
    this.masterName = o.masterName || "mymaster"
    this.downAfterMs = o.downAfterMs ?? 1000
    this.failoverTimeoutMs = o.failoverTimeoutMs ?? 4000
    this.aof = o.aof ?? true
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), "ode-sentinel-"))
    this.nodes = [] // { port, dir, conf, child, log }
    this.sents = []
    this.clients = new Set()
    this.initialPrimaryPort = null
  }

  _spawn(args, logFile) {
    const fd = fs.openSync(logFile, "a")
    const child = spawn(redisBin(), args, { stdio: ["ignore", fd, fd] })
    fs.closeSync(fd)
    return child
  }

  _nodeConf(n, replicaOf) {
    const lines = [
      `port ${n.port}`,
      "bind 127.0.0.1",
      `dir ${n.dir}`,
      `requirepass ${this.password}`,
      `masterauth ${this.password}`,
      "save \"\"",
      `appendonly ${this.aof ? "yes" : "no"}`,
      "appendfsync always",
      "repl-diskless-sync no", // deterministic full resync through an RDB file
      "repl-diskless-load disabled",
    ]
    if (replicaOf) lines.push(`replicaof 127.0.0.1 ${replicaOf}`)
    fs.writeFileSync(n.conf, lines.join("\n") + "\n")
  }

  async start() {
    if (!available()) throw new Error("redis-server not found")
    for (let i = 0; i < 1 + this.nReplicas; i++) {
      const port = await freePort()
      const d = path.join(this.dir, `data-${i}`)
      fs.mkdirSync(d)
      this.nodes.push({ port, dir: d, conf: path.join(d, "redis.conf"), log: path.join(d, "redis.log"), child: null })
    }
    this.initialPrimaryPort = this.nodes[0].port
    for (let i = 0; i < this.nodes.length; i++) {
      this._nodeConf(this.nodes[i], i === 0 ? null : this.nodes[0].port)
      this.nodes[i].child = this._spawn([this.nodes[i].conf], this.nodes[i].log)
      this._watch(this.nodes[i])
      await until(() => this.ping(i), 10000, `redis node ${i}`)
    }
    await until(async () => (await this.infoRepl(0)).connected_slaves === this.nReplicas, 15000, "replicas attached")
    for (let i = 0; i < this.nSentinels; i++) {
      const port = await freePort()
      const d = path.join(this.dir, `sentinel-${i}`)
      fs.mkdirSync(d)
      const s = { port, dir: d, conf: path.join(d, "sentinel.conf"), log: path.join(d, "sentinel.log"), child: null }
      fs.writeFileSync(
        s.conf,
        [
          `port ${port}`,
          "bind 127.0.0.1",
          `dir ${d}`,
          `requirepass ${this.sentinelPassword}`, // clients (and other sentinels) must authenticate to a Sentinel
          `sentinel monitor ${this.masterName} 127.0.0.1 ${this.initialPrimaryPort} ${Math.floor(this.nSentinels / 2) + 1}`,
          `sentinel auth-pass ${this.masterName} ${this.password}`,
          `sentinel sentinel-pass ${this.sentinelPassword}`,
          `sentinel down-after-milliseconds ${this.masterName} ${this.downAfterMs}`,
          `sentinel failover-timeout ${this.masterName} ${this.failoverTimeoutMs}`,
          `sentinel parallel-syncs ${this.masterName} 1`,
          "sentinel resolve-hostnames no",
        ].join("\n") + "\n"
      )
      this.sents.push(s)
      s.child = this._spawn([s.conf, "--sentinel"], s.log)
      this._watch(s)
      await until(() => this.sentinelPing(i), 10000, `sentinel ${i}`)
    }
    await until(async () => {
      for (let i = 0; i < this.nSentinels; i++) {
        const m = await this.sentinelCmd(i, ["SENTINEL", "MASTER", this.masterName])
        const kv = toObj(m)
        if (Number(kv["num-slaves"]) !== this.nReplicas || Number(kv["num-other-sentinels"]) !== this.nSentinels - 1) return false
      }
      return true
    }, 30000, "sentinels discovered all replicas and peers", 200)
    return this
  }

  _watch(n) {
    n.exited = false
    n.child.on("exit", (code, signal) => {
      n.exited = true
      n.exitCode = code
      n.signalCode = signal
    })
  }

  // ---- raw RESP over a one-shot socket (no client library: the helper must work even when the app's client is broken)
  _cmd(port, args, password, timeoutMs = 1500) {
    return new Promise((resolve, reject) => {
      const s = net.connect(port, "127.0.0.1")
      let buf = Buffer.alloc(0)
      const pending = []
      if (password) pending.push(["AUTH", password])
      pending.push(args)
      let idx = 0
      const results = []
      const timer = setTimeout(() => (s.destroy(), reject(new Error("command timeout"))), timeoutMs)
      const enc = (a) => `*${a.length}\r\n` + a.map((x) => `$${Buffer.byteLength(String(x))}\r\n${x}\r\n`).join("")
      s.on("connect", () => s.write(pending.map(enc).join("")))
      s.on("error", (e) => (clearTimeout(timer), reject(e)))
      s.on("data", (d) => {
        buf = Buffer.concat([buf, d])
        for (;;) {
          const r = parse(buf, 0)
          if (!r) return
          buf = buf.subarray(r.next)
          results.push(r.value)
          idx++
          if (idx === pending.length) {
            clearTimeout(timer)
            s.destroy()
            const last = results[results.length - 1]
            if (last instanceof Error) return reject(last)
            return resolve(last)
          }
        }
      })
    })
  }
  cmd(i, args, timeoutMs) {
    return this._cmd(this.nodes[i].port, args, this.password, timeoutMs)
  }
  cmdPort(port, args, timeoutMs) {
    return this._cmd(port, args, this.password, timeoutMs)
  }
  sentinelCmd(i, args, timeoutMs) {
    return this._cmd(this.sents[i].port, args, this.sentinelPassword, timeoutMs)
  }
  async ping(i) {
    try {
      return (await this.cmd(i, ["PING"])) === "PONG"
    } catch {
      return false
    }
  }
  async sentinelPing(i) {
    try {
      return (await this.sentinelCmd(i, ["PING"])) === "PONG"
    } catch {
      return false
    }
  }
  async infoRepl(i) {
    const txt = await this.cmd(i, ["INFO", "replication"])
    const o = {}
    for (const line of String(txt).split("\r\n")) {
      const m = line.match(/^([^:#]+):(.*)$/)
      if (m) o[m[1]] = /^-?\d+$/.test(m[2]) ? Number(m[2]) : m[2]
    }
    return o
  }
  async role(i) {
    const r = await this.cmd(i, ["ROLE"])
    return r[0]
  }
  alive(i) {
    const n = this.nodes[i]
    return !!n.child && !n.exited
  }
  indexOfPort(port) {
    return this.nodes.findIndex((n) => n.port === Number(port))
  }

  /** What every live sentinel currently believes the primary is: [ {sentinel, host, port} | {sentinel, error} ] */
  async sentinelsView() {
    const out = []
    for (let i = 0; i < this.sents.length; i++) {
      if (this.sents[i].exited || !this.sents[i].child) continue
      try {
        const r = await this.sentinelCmd(i, ["SENTINEL", "get-master-addr-by-name", this.masterName])
        out.push({ sentinel: i, host: r && r[0], port: r && Number(r[1]) })
      } catch (e) {
        out.push({ sentinel: i, error: e.message })
      }
    }
    return out
  }
  /** The primary every live sentinel agrees on, as a data-node index (or -1 if they disagree / not reachable). */
  async primaryIndex() {
    const v = await this.sentinelsView()
    const ports = new Set(v.map((x) => x.port))
    if (!v.length || ports.size !== 1 || v.some((x) => x.error)) return -1
    return this.indexOfPort([...ports][0])
  }
  /** Wait until the sentinels agree on a primary other than `notPort`, which is alive, reports role=master. */
  async waitForNewPrimary(notPort, ms = 30000) {
    const t0 = Date.now()
    const idx = await until(async () => {
      const i = await this.primaryIndex()
      if (i < 0 || this.nodes[i].port === notPort || !this.alive(i)) return false
      return (await this.role(i)) === "master" ? { i } : false // boxed: node index 0 is a valid answer but falsy for until()
    }, ms, `sentinel failover away from port ${notPort}`, 100)
    return { index: idx.i, port: this.nodes[idx.i].port, ms: Date.now() - t0 }
  }
  async waitForReplicasAttached(primaryIdx, count, ms = 30000) {
    return until(async () => (await this.infoRepl(primaryIdx)).connected_slaves >= count, ms, `${count} replicas attached to ${primaryIdx}`, 100)
  }
  /** Wait until data node i is a replica whose link to its master is up. */
  async waitForReplicaSynced(i, ms = 30000) {
    return until(async () => {
      const r = await this.infoRepl(i)
      return r.role === "slave" && r.master_link_status === "up" && r.master_sync_in_progress === 0
    }, ms, `node ${i} synced as replica`, 100)
  }

  sentinelLog(i) {
    return fs.existsSync(this.sents[i].log) ? fs.readFileSync(this.sents[i].log, "utf8").split("\n") : []
  }
  /** Lines every sentinel logged about failover, in the sentinel's own words. */
  failoverEvents() {
    const out = []
    for (let i = 0; i < this.sents.length; i++) {
      for (const l of this.sentinelLog(i)) if (/\+switch-master|\+failover-state-send-slaveof-noone|\+elected-leader|\+promoted-slave|\+odown|\+sdown master/.test(l)) out.push(`s${i}: ${l.replace(/^\d+:X /, "")}`)
    }
    return out
  }
  switchMasterCount() {
    let n = 0
    for (let i = 0; i < this.sents.length; i++) n += this.sentinelLog(i).filter((l) => /\+switch-master/.test(l)).length
    return n
  }

  async kill(i, signal = "SIGKILL") {
    const n = this.nodes[i]
    if (!n.child || n.exited) return
    const done = new Promise((r) => n.child.once("exit", r))
    n.child.kill(signal)
    await done
  }
  async restart(i) {
    const n = this.nodes[i]
    if (!n.exited) throw new Error("node still running")
    n.child = this._spawn([n.conf], n.log)
    this._watch(n)
    await until(() => this.ping(i), 15000, `node ${i} restarted`)
  }
  async killSentinel(i, signal = "SIGKILL") {
    const s = this.sents[i]
    if (!s.child || s.exited) return
    const done = new Promise((r) => s.child.once("exit", r))
    s.child.kill(signal)
    await done
  }
  async restartSentinel(i) {
    const s = this.sents[i]
    if (!s.exited) throw new Error("sentinel still running")
    s.child = this._spawn([s.conf, "--sentinel"], s.log)
    this._watch(s)
    await until(() => this.sentinelPing(i), 15000, `sentinel ${i} restarted`)
  }
  pause(i) {
    this.nodes[i].child.kill("SIGSTOP")
  }
  resume(i) {
    this.nodes[i].child.kill("SIGCONT")
  }
  /** Process state letter from /proc (T = stopped, Z/missing = dead). */
  procState(i) {
    try {
      const stat = fs.readFileSync(`/proc/${this.nodes[i].child.pid}/stat`, "utf8")
      return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3)
    } catch {
      return null
    }
  }

  /** Connection settings in the shape the backend expects (REDIS_SENTINELS etc.). */
  env() {
    return {
      REDIS_SENTINELS: this.sents.map((s) => `127.0.0.1:${s.port}`).join(","),
      REDIS_SENTINEL_NAME: this.masterName,
      REDIS_PASSWORD: this.password,
      REDIS_SENTINEL_PASSWORD: this.sentinelPassword,
    }
  }

  async stop() {
    for (const n of [...this.nodes, ...this.sents]) {
      if (n.child && !n.exited) {
        try {
          n.child.kill("SIGCONT")
        } catch {}
        n.child.kill("SIGKILL")
      }
    }
    await sleep(100)
    try {
      fs.rmSync(this.dir, { recursive: true, force: true })
    } catch {}
  }
}

function toObj(arr) {
  const o = {}
  for (let i = 0; i + 1 < arr.length; i += 2) o[arr[i]] = arr[i + 1]
  return o
}

// minimal RESP2 parser: returns { value, next } or null when incomplete
function parse(buf, at) {
  if (at >= buf.length) return null
  const type = String.fromCharCode(buf[at])
  const eol = buf.indexOf("\r\n", at)
  if (eol < 0) return null
  const line = buf.toString("utf8", at + 1, eol)
  const after = eol + 2
  if (type === "+") return { value: line, next: after }
  if (type === "-") return { value: new Error(line), next: after }
  if (type === ":") return { value: Number(line), next: after }
  if (type === "$") {
    const len = Number(line)
    if (len < 0) return { value: null, next: after }
    if (buf.length < after + len + 2) return null
    return { value: buf.toString("utf8", after, after + len), next: after + len + 2 }
  }
  if (type === "*") {
    const n = Number(line)
    if (n < 0) return { value: null, next: after }
    const arr = []
    let p = after
    for (let i = 0; i < n; i++) {
      const r = parse(buf, p)
      if (!r) return null
      arr.push(r.value)
      p = r.next
    }
    return { value: arr, next: p }
  }
  throw new Error("unexpected RESP type " + type)
}

module.exports = { RedisSentinel, available, redisBin, until, sleep, freePort }
