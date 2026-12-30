const crypto = require("crypto")
const log = require("../utils/logger")
const metrics = require("../utils/metrics")
const lockContext = require("./lockContext")
const fencing = require("./fencing")

/*
 * Cross-instance coordination.
 *
 *  - withLock(documentId, fn): serialises every operation that reads-modifies-writes the
 *    collaboration state of one document (apply update, sync, materialise, compact,
 *    checkpoint, restore, delete). Two layers:
 *      1. an in-process queue (cheap, keeps one instance from hammering Redis), then
 *      2. a Redis lease  SET ode:lock:<id> <token> NX PX <ttl>  that is renewed while the
 *         operation runs and released with a compare-and-delete script.
 *    Without REDIS_URL / REDIS_SENTINELS only layer 1 exists ("single-instance mode").
 *
 *  A lease is NOT a proof of exclusivity (a paused process can outlive its lease, and a Redis failover can lose the
 *  lock key), so correctness never rests on the lock alone. Right after winning the lease the holder takes a durable
 *  fencing token from MongoDB (Document.collabFence, services/fencing.js) and every durable write is conditional on it;
 *  the unique {documentId, epoch, seq} index remains as a second fence. See B2_VERIFICATION.md.
 *
 *  Redis outage: acquiring fails closed (the operation errors) instead of running unlocked.
 */

const LOCK_TTL_MS = () => Number(process.env.LOCK_TTL_MS || 15000)
const LOCK_WAIT_MS = () => Number(process.env.LOCK_WAIT_MS || 10000)

const RELEASE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`
const RENEW = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`

let redis = null // { pub, sub, lock } when configured
let closed = false // set by shutdown() when Redis was configured: later lock requests fail closed instead of running unlocked
const local = new Map() // in-process queue per document
const held = new Map() // remote leases this process currently holds: key -> token (released on shutdown if still held)

class LockTimeoutError extends Error {
  constructor(documentId) {
    super("Timed out waiting for the document lock")
    this.code = "LOCK_TIMEOUT"
    this.documentId = String(documentId)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function acquireRemote(key) {
  const client = redis.lock
  const token = crypto.randomBytes(16).toString("hex")
  const deadline = Date.now() + LOCK_WAIT_MS()
  for (let attempt = 0; ; attempt++) {
    const ok = await client.set(key, token, { NX: true, PX: LOCK_TTL_MS() })
    if (ok === "OK") return token
    if (Date.now() > deadline) throw new LockTimeoutError(key)
    metrics.inc("lock_contended_total")
    await sleep(15 + Math.floor(Math.random() * 35) + Math.min(attempt * 5, 100))
  }
}

async function withRemote(documentId, fn) {
  const key = "ode:lock:" + String(documentId)
  const started = Date.now()
  const token = await acquireRemote(key)
  held.set(key, token)
  const release = async () => {
    try {
      await redis.lock.eval(RELEASE, { keys: [key], arguments: [token] })
    } catch (err) {
      log.warn("lock.release_failed", { documentId: String(documentId), error: err })
    } finally {
      if (held.get(key) === token) held.delete(key)
    }
  }
  // The Redis lease only decides who TRIES to work. The durable authority is MongoDB: take the next fencing token now.
  // If it cannot be taken (MongoDB unreachable) we do not run: fail closed.
  let fence
  try {
    fence = await fencing.acquire(documentId)
  } catch (err) {
    metrics.inc("lock_fence_acquire_failures_total")
    log.warn("lock.fence_acquire_failed", { documentId: String(documentId), error: err })
    await release()
    throw err
  }
  metrics.observe("lock_wait_ms", Date.now() - started)
  const ttl = LOCK_TTL_MS()
  let lost = false
  const timer = setInterval(async () => {
    try {
      const r = await redis.lock.eval(RENEW, { keys: [key], arguments: [token, String(ttl)] })
      if (!r) {
        lost = true
        metrics.inc("lock_lost_total")
        log.warn("lock.lost", { documentId: String(documentId) })
      }
    } catch (err) {
      log.warn("lock.renew_failed", { documentId: String(documentId), error: err })
    }
  }, Math.max(200, Math.floor(ttl / 3)))
  if (timer.unref) timer.unref()
  const lock = { get lost() { return lost }, fence, enforced: true }
  try {
    return await lockContext.run(documentId, lock, () => fn(lock))
  } finally {
    clearInterval(timer)
    await release()
  }
}

function withLock(documentId, fn) {
  if (closed) return Promise.reject(new Error("coordination is shut down; refusing to run a locked operation without the lock"))
  const key = String(documentId)
  const prev = local.get(key) || Promise.resolve()
  const body = redis ? () => withRemote(key, fn) : () => { const lock = { lost: false, fence: null, enforced: false }; return lockContext.run(key, lock, () => fn(lock)) }
  const run = prev.catch(() => {}).then(body)
  const tail = run.catch(() => {})
  local.set(key, tail)
  tail.then(() => {
    if (local.get(key) === tail) local.delete(key)
  })
  return run
}

class RedisConfigError extends Error {
  constructor(message) {
    super(message)
    this.code = "REDIS_CONFIG"
  }
}

/**
 * Where is Redis? Exactly one of:
 *   REDIS_URL                                  standalone (as in Phase 4/5A)
 *   REDIS_SENTINELS + REDIS_SENTINEL_NAME      Sentinel: "host:port,host:port,..." and the monitored primary's name
 * plus optional REDIS_PASSWORD / REDIS_USERNAME (data nodes) and REDIS_SENTINEL_PASSWORD / REDIS_SENTINEL_USERNAME (Sentinels).
 * Neither => single-instance mode. BOTH, or Sentinel without a name or with a malformed address => RedisConfigError:
 * there is never a silent fall-back from one mode to another.
 */
function resolveConfig(input, env = process.env) {
  if (input && typeof input === "object") return input // already resolved (tests)
  const url = typeof input === "string" ? input : env.REDIS_URL
  const list = typeof input === "string" ? "" : (env.REDIS_SENTINELS || "").trim()
  if (url && list) throw new RedisConfigError("REDIS_URL and REDIS_SENTINELS are both set; configure exactly one")
  if (!list) return url ? { mode: "standalone", url } : null
  const sentinels = list.split(",").map((x) => x.trim()).filter(Boolean).map((x) => {
    const m = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9._-]+):(\d{1,5})$/.exec(x)
    if (!m || Number(m[2]) < 1 || Number(m[2]) > 65535) throw new RedisConfigError(`REDIS_SENTINELS entry "${x}" is not host:port`)
    return { host: m[1].replace(/^\[|\]$/g, ""), port: Number(m[2]) }
  })
  if (!sentinels.length) throw new RedisConfigError("REDIS_SENTINELS is empty")
  const name = (env.REDIS_SENTINEL_NAME || "").trim()
  if (!name) throw new RedisConfigError("REDIS_SENTINEL_NAME is required with REDIS_SENTINELS")
  return {
    mode: "sentinel",
    sentinels,
    name,
    password: env.REDIS_PASSWORD || undefined,
    username: env.REDIS_USERNAME || undefined,
    sentinelPassword: env.REDIS_SENTINEL_PASSWORD || undefined,
    sentinelUsername: env.REDIS_SENTINEL_USERNAME || undefined,
  }
}

const backoff = (n) => Math.min(n * 100, 3000)

function trackClient(c, name, mode) {
  let wasReady = false
  c.on("error", (err) => {
    metrics.set("redis_up", 0)
    log.warn("redis.error", { client: name, mode, error: err })
  })
  c.on("ready", () => {
    if (wasReady) metrics.inc("redis_reconnects_total")
    wasReady = true
    metrics.set("redis_up", 1)
  })
  return c
}

/** node-redis clients against one standalone URL (unchanged from Phase 4). */
async function connectStandalone(url) {
  const { createClient } = require("redis")
  const make = (name, extra = {}) => trackClient(createClient({ url, ...extra, socket: { reconnectStrategy: backoff } }), name, "standalone")
  const pub = make("pub")
  const sub = pub.duplicate()
  sub.on("error", () => {})
  // The lock client must FAIL FAST while Redis is unreachable (no offline command queue): a lock that
  // silently waits for a reconnect, or falls back to "no lock", would be unsafe.
  const lock = make("lock", { disableOfflineQueue: true })
  await Promise.all([pub.connect(), sub.connect(), lock.connect()])
  return { pub, sub, lock, mode: "standalone" }
}

/**
 * ioredis moves a client to the TERMINAL state "end" when its connector is told to disconnect while a connection attempt is in
 * flight (its failover detector does exactly that when "+switch-master" arrives while the client is still re-resolving the
 * primary after the old one died). An ended client never recovers by itself, so coordination would be lost until a restart.
 * Supervise: any client that ends while we are not shutting down is connected again, with back-off, until it is ready.
 */
function supervise(c, name) {
  let attempts = 0
  c.on("ready", () => { attempts = 0 })
  c.on("end", () => {
    if (closed) return
    const delay = backoff(++attempts)
    metrics.inc("redis_client_restarts_total")
    log.warn("redis.client_ended", { client: name, mode: "sentinel", retryInMs: delay })
    const timer = setTimeout(() => { if (!closed) c.connect().catch(() => {}) }, delay)
    if (timer.unref) timer.unref()
  })
  return c
}

/**
 * ioredis clients that find the CURRENT primary through the Sentinels (node-redis has no pub/sub-capable Sentinel client).
 *  - role "master": a connection is only used if the node says it is a primary (a returning old primary is refused);
 *  - failoverDetector: the client subscribes to the Sentinels' +switch-master and reconnects to the new primary;
 *  - the lock client has no offline queue and at most one retry: while no primary is known, lock operations FAIL.
 */
async function connectSentinel(cfg) {
  const Redis = require("ioredis")
  const base = {
    sentinels: cfg.sentinels,
    name: cfg.name,
    role: "master",
    password: cfg.password,
    username: cfg.username,
    sentinelPassword: cfg.sentinelPassword,
    sentinelUsername: cfg.sentinelUsername,
    failoverDetector: true,
    sentinelRetryStrategy: backoff,
    retryStrategy: backoff,
    connectTimeout: 3000,
    lazyConnect: true,
  }
  const pub = trackClient(new Redis({ ...base, maxRetriesPerRequest: null }), "pub", "sentinel")
  const sub = new Redis({ ...base, maxRetriesPerRequest: null })
  sub.on("error", (err) => log.warn("redis.error", { client: "sub", mode: "sentinel", error: err }))
  for (const ev of ["ready", "reconnecting", "close", "end"]) sub.on(ev, () => log.info("redis.sub_state", { state: ev, status: sub.status }))
  const rawLock = trackClient(new Redis({ ...base, enableOfflineQueue: false, maxRetriesPerRequest: 1 }), "lock", "sentinel")
  supervise(pub, "pub")
  supervise(sub, "sub")
  supervise(rawLock, "lock")
  await Promise.all([pub.connect(), sub.connect(), rawLock.connect()])
  // Same four calls the lock code uses on a node-redis client.
  const lock = {
    set: (k, v, o) => rawLock.set(k, v, "PX", o.PX, ...(o.NX ? ["NX"] : [])),
    eval: (script, { keys, arguments: args }) => rawLock.eval(script, keys.length, ...keys, ...args),
    ping: () => rawLock.ping(),
    quit: () => rawLock.quit(),
    disconnect: () => rawLock.disconnect(),
  }
  return { pub, sub, lock, mode: "sentinel" }
}

/**
 * Connect Redis when configured (see resolveConfig). Idempotent. Returns { enabled, pub, sub } for the socket.io adapter.
 * With Redis configured the promise only resolves once a primary is reachable: an instance without its coordination service
 * never starts accepting traffic (REDIS_STARTUP_TIMEOUT_MS > 0 turns an endless wait into a startup error).
 */
async function init(input) {
  const cfg = resolveConfig(input)
  if (redis || !cfg) return { enabled: !!redis, ...(redis || {}) }
  closed = false
  const limit = Number(process.env.REDIS_STARTUP_TIMEOUT_MS || 0)
  const connecting = cfg.mode === "sentinel" ? connectSentinel(cfg) : connectStandalone(cfg.url)
  let clients
  if (limit > 0) {
    let timer
    clients = await Promise.race([
      connecting,
      new Promise((_, rej) => (timer = setTimeout(() => rej(new Error(`Redis (${cfg.mode}) not reachable within ${limit} ms`)), limit))),
    ]).finally(() => clearTimeout(timer))
  } else clients = await connecting
  const { pub, sub, lock, mode } = clients
  redis = { pub, sub, lock, mode }
  lockContext.setEnforcing(true)
  metrics.set("redis_up", 1)
  log.info("redis.connected", { mode })
  return { enabled: true, ...redis, pub: safePublisher(pub) }
}

/**
 * The socket.io Redis adapter calls pub.publish() without awaiting or catching it. While Redis is unreachable
 * those promises reject UNHANDLED and Node terminates the process (found by the real-Redis outage test).
 * A dropped broadcast is recoverable (clients re-sync through yjs-sync); a crashed backend is not.
 */
function safePublisher(pub) {
  return new Proxy(pub, {
    get(target, prop) {
      if (prop === "publish") {
        return (...args) =>
          target.publish(...args).catch((err) => {
            metrics.inc("redis_publish_failures_total")
            log.warn("redis.publish_failed", { error: err })
          })
      }
      const v = target[prop]
      return typeof v === "function" ? v.bind(target) : v
    },
  })
}

async function ping() {
  if (!redis) return { configured: false }
  const mode = redis.mode
  try {
    await Promise.race([redis.lock.ping(), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 1500))])
    // Pub/sub is at-most-once: an instance whose SUBSCRIBER is not (re)subscribed yet would silently miss relays, so it is not ready.
    const subReady = redis.sub.status ? redis.sub.status === "ready" : redis.sub.isReady !== false
    if (!subReady) return { configured: true, ok: false, mode, reason: "subscriber-not-ready" }
    return { configured: true, ok: true, mode }
  } catch {
    return { configured: true, ok: false, mode }
  }
}

/** Wait until no locked operation is queued or running (two consecutive empty checks, so work that is only just being scheduled is seen). */
async function drain(timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  let quiet = 0
  while (Date.now() < deadline) {
    quiet = local.size === 0 ? quiet + 1 : 0
    if (quiet >= 2) return true
    await sleep(50)
  }
  return local.size === 0
}

async function shutdown() {
  // Operations still running here (e.g. the session-end snapshot started by the sockets we just disconnected) hold leases.
  // Closing Redis underneath them used to strand the lease until its TTL expired, blocking the document on every other instance.
  const drained = await drain(Number(process.env.SHUTDOWN_DRAIN_MS || 5000))
  const r = redis
  redis = null
  if (!r) return
  closed = true
  lockContext.setEnforcing(false)
  if (!drained) log.warn("shutdown.drain_timeout", { pending: local.size })
  // Anything still held after the drain window is released explicitly (compare-and-delete: only our own token).
  await Promise.allSettled([...held].map(([key, token]) => r.lock.eval(RELEASE, { keys: [key], arguments: [token] })))
  held.clear()
  await Promise.allSettled([r.pub, r.sub, r.lock].map((c) => c.quit().catch(() => c.disconnect())))
}

module.exports = { withLock, init, ping, shutdown, drain, resolveConfig, RedisConfigError, LockTimeoutError, isEnabled: () => !!redis, mode: () => (redis ? redis.mode : null) }
