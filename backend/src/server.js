require("dotenv").config()

const crypto = require("crypto")
const express = require("express")
const http = require("http")
const cors = require("cors")
const helmet = require("helmet")
const { rateLimit } = require("express-rate-limit")

const connectDB = require("./config/db")
const collaborationSocket = require("./sockets/collaborationSocket")
const { allowedOrigins } = require("./config/origins")
const log = require("./utils/logger")
const metrics = require("./utils/metrics")
const coordination = require("./services/coordination")
const collab = require("./services/collabService")

const env = (name, fallback) => {
  const v = Number(process.env[name])
  return process.env[name] !== undefined && process.env[name] !== "" && Number.isFinite(v) ? v : fallback
}

/** Per-client-address HTTP limits (window in ms, max requests). Override with env or createApp({ limits }). */
function defaultLimits() {
  return {
    global: { windowMs: 60_000, limit: env("RATE_LIMIT_GLOBAL", 600) },
    auth: { windowMs: 15 * 60_000, limit: env("RATE_LIMIT_AUTH", 30) }, // sign-in / nonce / logout attempts
    refresh: { windowMs: 15 * 60_000, limit: env("RATE_LIMIT_REFRESH", 600) }, // session renewals: every open tab renews every ~12 min; many users may share one NAT address
    create: { windowMs: 10 * 60_000, limit: env("RATE_LIMIT_CREATE", 60) },
    share: { windowMs: 15 * 60_000, limit: env("RATE_LIMIT_SHARE", 100) },
    export: { windowMs: 10 * 60_000, limit: env("RATE_LIMIT_EXPORT", 30) },
    write: { windowMs: 60_000, limit: env("RATE_LIMIT_WRITE", 120) }, // comments, checkpoints, restore, duplicate
  }
}

const limiter = ({ windowMs, limit }, what, skip) =>
  rateLimit({
    skip,
    windowMs,
    limit,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: { message: `Too many ${what} requests. Please wait a moment and try again.` },
  })

/** Default dependency checks for /ready. Each returns true/false and never throws. */
function defaultChecks() {
  return {
    mongo: async () => {
      try {
        const mongoose = require("mongoose")
        if (mongoose.connection.readyState !== 1) return false
        await Promise.race([mongoose.connection.db.admin().ping(), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 1500))])
        return true
      } catch {
        return false
      }
    },
    redis: async () => {
      const r = await coordination.ping()
      return r.configured ? r.ok : null // null = not configured (single-instance mode)
    },
  }
}

const safeEqual = (a, b) => { const x = crypto.createHash("sha256").update(a).digest(), y = crypto.createHash("sha256").update(b).digest(); return crypto.timingSafeEqual(x, y) }

const state = { shuttingDown: false, startedAt: Date.now() }

function createApp({ limits: overrides = {}, checks: checkOverrides = {} } = {}) {
  const checks = { ...defaultChecks(), ...checkOverrides }
  const app = express()
  const limits = { ...defaultLimits() }
  for (const k of Object.keys(overrides)) limits[k] = { ...limits[k], ...overrides[k] }

  if (process.env.TRUST_PROXY) app.set("trust proxy", /^\d+$/.test(process.env.TRUST_PROXY) ? Number(process.env.TRUST_PROXY) : process.env.TRUST_PROXY)

  // HSTS only when TLS is really terminated in front of this service (TLS_TERMINATED=1): sending it over plain HTTP is meaningless and a
  // misconfiguration trap. Helmet's other defaults stay on (the API serves JSON only: its CSP is `default-src 'self'`, frame-ancestors 'self', ...).
  app.use(helmet({ hsts: process.env.TLS_TERMINATED === "1" ? { maxAge: 31536000, includeSubDomains: true } : false }))
  // Explicit origin allowlist; credentials are allowed ONLY for those origins (the refresh cookie travels with fetch(..., {credentials:"include"})).
  app.use(cors({ origin: allowedOrigins(), credentials: true, methods: ["GET", "POST", "PUT", "PATCH", "DELETE"], allowedHeaders: ["Content-Type", "Authorization", "X-ODE-CSRF"], maxAge: 600 }))
  app.use(express.json({ limit: "1mb" }))

  app.use((req, res, next) => {
    const started = Date.now()
    res.on("finish", () => {
      metrics.inc("http_requests_total")
      if (res.statusCode >= 500) metrics.inc("http_5xx_total")
      if (res.statusCode === 401 || res.statusCode === 403) metrics.inc("authz_denied_total")
      if (res.statusCode === 429) metrics.inc("http_rate_limited_total")
      metrics.observe("http_request_ms", Date.now() - started)
    })
    next()
  })

  // Liveness: the process is up. No dependency checks, no data.
  app.get("/health", (_req, res) => res.json({ ok: true, uptimeSec: Math.round((Date.now() - state.startedAt) / 1000) }))

  // Readiness: safe to receive traffic? (MongoDB reachable, Redis reachable when configured, not shutting down.)
  app.get("/ready", async (_req, res) => {
    const [mongo, redis] = await Promise.all([checks.mongo(), checks.redis()])
    const ready = !state.shuttingDown && mongo === true && redis !== false
    res.status(ready ? 200 : 503).json({
      ready,
      shuttingDown: state.shuttingDown,
      mongo: mongo ? "up" : "down",
      redis: redis === null ? "not-configured" : redis ? "up" : "down",
      // How cross-instance coordination is provided: "single-instance" (none), "standalone" or "sentinel". When it is
      // "sentinel" and redis is "down", no primary can be reached right now: locked operations fail closed.
      coordination: coordination.mode() || "single-instance",
    })
  })

  // Metrics hold counts only (no ids, emails or content). Optionally protected by METRICS_TOKEN.
  app.get("/metrics", (req, res) => {
    const token = process.env.METRICS_TOKEN
    if (token && !safeEqual(req.get("authorization") || "", `Bearer ${token}`)) return res.status(401).json({ message: "Unauthorized" })
    metrics.set("collab_active_rooms", collab.activeRooms())
    metrics.set("process_uptime_seconds", Math.round((Date.now() - state.startedAt) / 1000))
    metrics.set("process_rss_bytes", process.memoryUsage().rss)
    if (req.query.format === "prometheus" || /text\/plain/.test(req.get("accept") || "")) return res.type("text/plain").send(metrics.prometheus())
    res.json(metrics.snapshot())
  })

  app.use(limiter(limits.global, "API"))
  app.use("/auth/refresh", limiter(limits.refresh, "session refresh"))
  app.use("/auth", limiter(limits.auth, "sign-in", (req) => req.path === "/refresh"))
  app.post("/documents", limiter(limits.create, "document creation"))
  app.use("/documents/:id/share", limiter(limits.share, "sharing"))
  app.use("/documents/:id/transfer-ownership", limiter(limits.share, "sharing"))
  app.use("/export", limiter(limits.export, "export"))
  const write = limiter(limits.write, "write")
  app.post("/documents/:id/duplicate", write)
  app.post("/documents/:id/versions", write)
  app.post("/documents/:id/versions/:n/restore", write)
  app.post("/comments", write)
  app.post("/comments/:id/reply", write)
  app.patch("/comments/:id/resolve", write)
  app.delete("/comments/:id", write)

  app.use("/auth", require("./routes/authRoutes"))
  app.use("/documents", require("./routes/documentRoutes"))
  app.use("/documents", require("./routes/shareRoutes"))
  app.use("/documents", require("./routes/versionRoutes"))
  app.use("/comments", require("./routes/commentRoutes"))
  app.use("/export", require("./routes/exportRoutes"))

  app.use((_req, res) => res.status(404).json({ message: "Not found" }))

  // Consistent JSON errors; never leak stack traces or internals.
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    const status = err.status || err.statusCode
    if (status === 413) return res.status(413).json({ message: "Request body too large" })
    if (status && status >= 400 && status < 500) return res.status(status).json({ message: err.type === "entity.parse.failed" ? "Invalid JSON" : "Bad request" })
    log.error("http.unhandled", { error: err })
    res.status(500).json({ message: "Something went wrong" })
  })

  return app
}

/** App + HTTP server + socket.io, wired together (routes emit through app.get("io")). */
function createHttpServer(options = {}) {
  const app = createApp(options)
  const server = http.createServer(app)
  const io = collaborationSocket(server, { adapter: options.adapter })
  app.set("io", io)
  return { app, server, io }
}

/**
 * Production entry point: MongoDB, optional Redis (adapter + distributed lock), HTTP + sockets,
 * graceful shutdown. Returns { server, io, shutdown }.
 */
async function startServer({ port = process.env.PORT || 3000 } = {}) {
  let adapter
  const redis = await coordination.init()
  if (redis.enabled) {
    const { createAdapter } = require("@socket.io/redis-adapter")
    adapter = createAdapter(redis.pub, redis.sub, { requestsTimeout: env("CLUSTER_ACK_TIMEOUT_MS", 5000) })
  } else {
    log.warn("redis.not_configured", { note: "single-instance mode: do not run more than one backend instance without REDIS_URL or REDIS_SENTINELS" })
  }

  // Revision numbers must be unique per document; warn loudly if the migration has not been applied.
  try {
    const Version = require("./models/Version")
    await Version.init().catch(() => { })
    const idx = await Version.collection.indexes()
    const ok = idx.some((i) => i.unique && i.key && i.key.documentId === 1 && i.key.versionNumber === 1)
    metrics.set("version_unique_index", ok ? 1 : 0)
    if (!ok) log.warn("version.unique_index_missing", { fix: "run: node scripts/migrate-version-index.js --apply" })
  } catch (err) {
    log.warn("version.index_check_failed", { error: err })
  }

  const { server, io } = createHttpServer({ adapter })
  await new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, resolve)
  })
  log.info("server.listening", { port: Number(port), redis: redis.enabled })
  if (redis.enabled && redis.sub && typeof redis.sub.on === "function") {
    // 'ready' fires again after every reconnect of the subscriber (Redis restart / Sentinel failover): relays published meanwhile were lost.
    // Wait briefly so the adapter has re-subscribed before clients resync, otherwise the next relay could be missed too.
    redis.sub.on("ready", () => {
      const t = setTimeout(() => io.resyncLocalClients && io.resyncLocalClients(), env("RESYNC_DELAY_MS", 500))
      if (t.unref) t.unref()
    })
  }

  let closing = null
  function shutdown(reason = "signal") {
    if (closing) return closing
    state.shuttingDown = true // /ready now answers 503 so the load balancer drains us
    log.info("server.shutdown_begin", { reason })
    closing = (async () => {
      const hard = setTimeout(() => process.exit(1), env("SHUTDOWN_TIMEOUT_MS", 15000))
      if (hard.unref) hard.unref()
      try {
        const httpClosed = new Promise((r) => server.close(() => r())) // stop accepting; resolves once every connection has ended
        io.disconnectSockets(true) // clients reconnect to another instance and re-sync (must happen BEFORE waiting on close)
        if (server.closeIdleConnections) server.closeIdleConnections()
        await collab.flushAll().catch((err) => log.error("shutdown.flush_failed", { error: err })) // materialise before memory goes away
        await coordination.drain(5000) // let session-end work started by the disconnects finish while Redis is still connected
        collab._resetForTests()
        await io.close().catch(() => { })
        if (server.closeAllConnections) server.closeAllConnections() // stragglers (keep-alive) after the flush
        await httpClosed
        await coordination.shutdown()
        await require("mongoose").disconnect().catch(() => { })
      } finally {
        clearTimeout(hard)
        log.info("server.shutdown_done", {})
      }
    })()
    return closing
  }
  return { server, io, shutdown }
}

module.exports = { createApp, createHttpServer, startServer, state }

if (require.main === module) {
  if (!process.env.JWT_SECRET) {
    console.error("JWT_SECRET is required. Copy .env.example to .env and set it.")
    process.exit(1)
  }
  if (process.env.NODE_ENV === "production") {
    const problems = require("./config/production").productionProblems().filter((p) => !p.startsWith("GOOGLE_CLIENT_ID")) // a missing client id is a warning, not a crash
    if (problems.length) {
      for (const p of problems) console.error("Refusing to start in production: " + p)
      process.exit(1)
    }
    if (!process.env.GOOGLE_CLIENT_ID) log.warn("config.google_client_id_missing", { note: "Google sign-in answers 503 until GOOGLE_CLIENT_ID is set" })
  }
  ; (async () => {
    await connectDB()
    const { shutdown } = await startServer()
    for (const sig of ["SIGTERM", "SIGINT"]) process.on(sig, () => shutdown(sig).then(() => process.exit(0)))
  })().catch((err) => {
    log.error("server.start_failed", { error: err })
    process.exit(1)
  })
}
