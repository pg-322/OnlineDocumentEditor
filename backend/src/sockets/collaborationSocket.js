const { Server } = require("socket.io")

const User = require("../models/User")
const { verifyToken, sessionState } = require("../middleware/auth")
const { getDocumentAccess, canEdit } = require("../services/access")
const collab = require("../services/collabService")
const { allowedOrigins } = require("../config/origins")
const { clientAddress } = require("../utils/clientAddress")
const { TokenBucket } = require("../utils/tokenBucket")
const log = require("../utils/logger")
const metrics = require("../utils/metrics")

const CURSOR_COLORS = ["#30d158", "#0a84ff", "#ff9f0a", "#ff375f", "#64d2ff", "#bf5af2"]

function colorFor(id) {
  const sum = String(id)
    .split("")
    .reduce((acc, ch) => acc + ch.charCodeAt(0), 0)
  return CURSOR_COLORS[sum % CURSOR_COLORS.length]
}

const reply = (ack, payload) => typeof ack === "function" && ack(payload)
const asBytes = (v) => {
  if (!v) return null
  if (Buffer.isBuffer(v)) return v
  if (v instanceof ArrayBuffer) return Buffer.from(v)
  if (ArrayBuffer.isView(v)) return Buffer.from(v.buffer, v.byteOffset, v.byteLength)
  return null
}
const num = (name, fallback) => {
  const v = Number(process.env[name])
  return Number.isFinite(v) && process.env[name] !== undefined && process.env[name] !== "" ? v : fallback
}

/**
 * @param server  http.Server
 * @param options.adapter  optional socket.io adapter factory (Redis adapter) for multi-instance operation
 */
module.exports = function collaborationSocket(server, { adapter } = {}) {
  const io = new Server(server, {
    cors: { origin: allowedOrigins(), methods: ["GET", "POST"] },
    // Documents may embed base64 images inside updates; keep headroom.
    maxHttpBufferSize: 10 * 1024 * 1024,
  })
  const clustered = !!adapter
  if (adapter) io.adapter(adapter)

  // Per-socket rate buckets live here (not in socket.data) so socket.data stays plain JSON and can
  // be read from other instances via fetchSockets().
  const buckets = new Map()
  const bucketsFor = (socket) => buckets.get(socket.id)

  // ---- connection-level rate limiting (per client address) ----
  const connectBuckets = new Map()
  const connectLimit = () => ({ capacity: num("SOCKET_CONNECT_BURST", 60), refillPerSec: num("SOCKET_CONNECT_PER_SEC", 2) })

  io.use((socket, next) => {
    const addr = clientAddress(socket.request) || "unknown"
    let bucket = connectBuckets.get(addr)
    if (!bucket) {
      bucket = new TokenBucket(connectLimit())
      connectBuckets.set(addr, bucket)
      if (connectBuckets.size > 5000) connectBuckets.delete(connectBuckets.keys().next().value)
    }
    if (bucket.take()) {
      metrics.inc("socket_rate_limited_total")
      log.warn("socket.rate_limited", { address: addr, kind: "connect" })
      return next(new Error("rate_limited"))
    }
    next()
  })

  // Every connection must present a valid JWT in the handshake.
  io.use(async (socket, next) => {
    const payload = verifyToken(socket.handshake.auth && socket.handshake.auth.token)
    if (!payload || !payload.userId) {
      metrics.inc("auth_failures_total")
      log.warn("socket.auth_failed", { address: clientAddress(socket.request) })
      return next(new Error("unauthorized"))
    }
    try { // the session must still be live (account exists, not logged out)
      if ((await sessionState(payload)) !== "ok") {
        metrics.inc("auth_failures_total")
        log.warn("socket.session_ended", { address: clientAddress(socket.request) })
        return next(new Error("unauthorized"))
      }
    } catch (err) {
      log.error("socket.session_check_failed", { error: err })
      return next(new Error("unauthorized")) // fail closed
    }
    socket.data.userId = String(payload.userId)
    buckets.set(socket.id, {
      update: new TokenBucket({ capacity: num("SOCKET_UPDATE_BURST", 200), refillPerSec: num("SOCKET_UPDATE_PER_SEC", 60) }),
      cursor: new TokenBucket({ capacity: 60, refillPerSec: 30 }),
      // yjs-sync does DB reads and a state diff: bound it per socket (generous: clients sync on join, resync and every 30 s).
      sync: new TokenBucket({ capacity: num("SOCKET_SYNC_BURST", 60), refillPerSec: num("SOCKET_SYNC_PER_SEC", 10) }),
    })
    next()
  })

  // Presence is computed across the whole cluster (fetchSockets goes through the adapter).
  async function broadcastPresence(documentId) {
    try {
      const seen = new Map()
      for (const s of await io.in(documentId).fetchSockets()) {
        const u = s.data && s.data.user
        if (u) seen.set(u.id, u)
      }
      io.to(documentId).emit("users-present", Array.from(seen.values()))
    } catch (err) {
      log.warn("collab.presence_failed", { documentId, error: err })
    }
  }

  function leaveCurrentDocument(socket, reason = "left") {
    const previous = socket.data.documentId
    if (!previous) return
    socket.leave(previous)
    socket.to(previous).emit("cursor-remove", socket.id)
    socket.data.documentId = null
    socket.data.role = null
    metrics.add("collab_sessions", -1)
    broadcastPresence(previous)
    log.info("collab.leave", { documentId: previous, userId: socket.data.userId, reason })

    // No local editors left: persist the view and free memory. Only when no instance has
    // editors left either does the session-end snapshot / compaction happen.
    const room = io.sockets.adapter.rooms.get(previous)
    if (!room || room.size === 0) {
      Promise.resolve(clustered ? io.in(previous).fetchSockets() : [])
        .then((remote) => collab.release(previous, socket.data.userId, { clusterEmpty: remote.length === 0 }))
        .catch((err) => log.error("collab.release_failed", { documentId: previous, error: err }))
    }
  }

  /** Remove a socket from a document room because it lost access. */
  function revoke(socket, documentId, why) {
    if (socket.data.documentId !== documentId) return
    metrics.inc("access_revoked_total")
    log.warn("collab.access_revoked", { documentId, userId: socket.data.userId, why })
    socket.emit("access-revoked", { documentId })
    leaveCurrentDocument(socket, "revoked")
  }

  /** Re-check the sockets of this instance that are in a document room against the database. */
  async function revalidateLocal(documentId) {
    const id = String(documentId)
    const ids = Array.from(io.sockets.adapter.rooms.get(id) || [])
    for (const sid of ids) {
      const socket = io.sockets.sockets.get(sid)
      if (!socket || socket.data.documentId !== id) continue
      try {
        const { role } = await getDocumentAccess(id, socket.data.userId)
        if (!role) revoke(socket, id, "no-access")
        else if (role !== socket.data.role) {
          log.info("collab.role_changed", { documentId: id, userId: socket.data.userId, from: socket.data.role, to: role })
          socket.data.role = role
          socket.emit("role-changed", { documentId: id, role })
        }
      } catch (err) {
        log.error("collab.revalidate_failed", { documentId: id, error: err })
      }
    }
  }

  function closeLocal(documentId) {
    const id = String(documentId)
    for (const sid of Array.from(io.sockets.adapter.rooms.get(id) || [])) {
      const socket = io.sockets.sockets.get(sid)
      if (!socket) continue
      socket.emit("document-deleted", { documentId: id })
      socket.leave(id)
      if (socket.data.documentId === id) metrics.add("collab_sessions", -1)
      socket.data.documentId = null
      socket.data.role = null
    }
  }

  // Cluster-wide fan-out of "re-check / close this document". Every instance acts on ITS OWN sockets
  // (per-socket state lives with the owning instance); the caller waits for the acknowledgements.
  const clusterCall = async (event, id) => {
    try {
      await io.serverSideEmitWithAck(event, id) // resolves when every other instance acknowledged (adapter timeout otherwise)
    } catch (err) {
      metrics.inc("cluster_ack_timeouts_total")
      log.warn("cluster.ack_incomplete", { event, documentId: id, error: err })
    }
  }
  if (clustered) {
    io.on("ode:revalidate", (id, ack) => {
      revalidateLocal(id).finally(() => typeof ack === "function" && ack())
    })
    io.on("ode:close", (id, ack) => {
      closeLocal(id)
      if (typeof ack === "function") ack()
    })
  }

  /**
   * Redis pub/sub is at-most-once: relays published while THIS instance's subscriber was down are gone for good. When the subscriber
   * reconnects, every local client in a document is asked to run the normal yjs-sync (state-vector exchange): it pulls what it missed
   * and pushes anything of its own the server lacks. Sync is idempotent, so a spurious request costs one round trip.
   */
  io.resyncLocalClients = (reason = "redis-subscriber-reconnected") => {
    let n = 0
    for (const socket of io.sockets.sockets.values()) {
      if (!socket.data.documentId) continue
      socket.emit("collab-resync", { documentId: socket.data.documentId })
      n++
    }
    metrics.inc("collab_resync_requests_total", n)
    log.info("collab.resync_requested", { reason, clients: n })
    return n
  }

  /** Logout: close every socket of this user on THIS instance. */
  function endLocalSessions(userId) {
    const uid = String(userId)
    for (const socket of Array.from(io.sockets.sockets.values())) {
      if (socket.data.userId !== uid) continue
      socket.emit("session-ended", {})
      socket.disconnect(true)
    }
  }
  if (clustered) io.on("ode:logout", (uid, ack) => { endLocalSessions(uid); if (typeof ack === "function") ack() })
  /** Close the user's live sockets on every backend instance (their JWTs are already refused by tokenVersion). */
  io.endUserSessions = async (userId) => {
    endLocalSessions(userId)
    if (clustered) await clusterCall("ode:logout", String(userId))
  }

  /** Re-check every socket in a document room, on every backend instance. */
  io.revalidateDocument = async (documentId) => {
    const id = String(documentId)
    await revalidateLocal(id)
    if (clustered) await clusterCall("ode:revalidate", id)
  }

  /** The document was deleted: tell everyone (on every instance) and empty the room. */
  io.closeDocument = async (documentId) => {
    const id = String(documentId)
    closeLocal(id)
    if (clustered) await clusterCall("ode:close", id)
    log.info("collab.document_deleted", { documentId: id })
  }

  // Defence in depth: a periodic sweep catches changes made while this process
  // wasn't told (e.g. direct database edits).
  const sweepMs = num("SOCKET_REVALIDATE_MS", 30000)
  const sweep = setInterval(() => {
    const docs = new Set()
    for (const s of io.sockets.sockets.values()) if (s.data.documentId) docs.add(s.data.documentId)
    docs.forEach((d) => revalidateLocal(d))
  }, sweepMs)
  if (sweep.unref) sweep.unref()
  io.on("close", () => clearInterval(sweep))

  io.on("connection", (socket) => {
    metrics.inc("socket_connections_total")
    metrics.add("socket_connections", 1)
    log.info("socket.connected", { socketId: socket.id, userId: socket.data.userId })

    socket.on("join-document", async (payload, ack) => {
      try {
        const documentId = payload && payload.documentId
        const { doc, role } = await getDocumentAccess(documentId, socket.data.userId)
        if (!role) {
          metrics.inc("authz_denied_total")
          log.warn("collab.join_denied", { documentId: String(documentId), userId: socket.data.userId })
          return reply(ack, { ok: false, error: "Document not found" })
        }

        leaveCurrentDocument(socket, "switched")

        const profile = await User.findById(socket.data.userId).select("name avatar")
        socket.data.user = {
          id: socket.data.userId,
          name: (profile && profile.name) || "Guest",
          avatar: profile && profile.avatar,
          color: colorFor(socket.data.userId),
        }
        socket.data.documentId = String(documentId)
        socket.data.role = role

        socket.join(socket.data.documentId)
        metrics.add("collab_sessions", 1)
        metrics.inc("collab_joins_total")
        broadcastPresence(socket.data.documentId)
        log.info("collab.join", { documentId: socket.data.documentId, userId: socket.data.userId, role })
        reply(ack, { ok: true, role, restoreCount: (doc && doc.restoreCount) || 0 })
      } catch (err) {
        log.error("collab.join_failed", { error: err })
        reply(ack, { ok: false, error: "Could not join document" })
      }
    })

    // Initial / reconnect synchronisation: the client sends its Yjs state vector
    // and receives everything it is missing. Readers (viewers) may sync.
    socket.on("yjs-sync", async ({ documentId, epoch, stateVector } = {}, ack) => {
      try {
        if (documentId !== socket.data.documentId) return reply(ack, { ok: false, code: "not-joined", error: "Not joined to this document" })
        const syncWait = bucketsFor(socket).sync.take()
        if (syncWait) {
          metrics.inc("socket_rate_limited_total")
          return reply(ack, { ok: false, code: "rate", error: "Too many sync requests, slowing down", retryAfterMs: syncWait })
        }
        const { role } = await getDocumentAccess(documentId, socket.data.userId)
        if (!role) {
          revoke(socket, documentId, "no-access")
          return reply(ack, { ok: false, code: "forbidden", error: "Document not found" })
        }
        socket.data.role = role
        const res = await collab.sync(documentId, typeof epoch === "number" ? epoch : undefined, asBytes(stateVector))
        if (res.ok) log.info("collab.sync", { documentId, userId: socket.data.userId, epoch: res.epoch })
        else log.warn("collab.sync_refused", { documentId, userId: socket.data.userId, code: res.code })
        reply(ack, res)
      } catch (err) {
        log.error("collab.sync_failed", { documentId: String(documentId), error: err })
        reply(ack, { ok: false, code: "error", error: "Synchronisation failed" })
      }
    })

    // One Yjs update from an editor. Authorisation is re-checked against the
    // database for EVERY update, the update is stored before it is acknowledged
    // or relayed, and failures are reported (never a false "saved").
    socket.on("yjs-update", async ({ documentId, epoch, update } = {}, ack) => {
      try {
        if (documentId !== socket.data.documentId) return reply(ack, { ok: false, code: "not-joined", error: "Not joined to this document" })

        const wait = bucketsFor(socket).update.take()
        if (wait) {
          metrics.inc("socket_rate_limited_total")
          log.warn("socket.rate_limited", { userId: socket.data.userId, kind: "update" })
          return reply(ack, { ok: false, code: "rate", error: "Too many changes, slowing down", retryAfterMs: wait })
        }

        const { role } = await getDocumentAccess(documentId, socket.data.userId)
        if (!role) {
          revoke(socket, documentId, "no-access")
          return reply(ack, { ok: false, code: "forbidden", error: "You no longer have access to this document" })
        }
        if (role !== socket.data.role) {
          socket.data.role = role
          socket.emit("role-changed", { documentId, role })
        }
        if (!canEdit(role)) {
          metrics.inc("authz_denied_total")
          log.warn("collab.update_denied", { documentId, userId: socket.data.userId, role })
          return reply(ack, { ok: false, code: "forbidden", error: "You do not have permission to edit" })
        }
        if (typeof epoch !== "number") return reply(ack, { ok: false, code: "invalid", error: "Missing epoch" })

        const bytes = asBytes(update)
        const res = await collab.applyClientUpdate(documentId, epoch, bytes, socket.data.userId)
        if (!res.ok) {
          if (res.code === "stale") log.info("collab.update_stale", { documentId, userId: socket.data.userId, epoch })
          if (res.relay) socket.to(documentId).emit("yjs-update", { documentId, epoch, update: bytes }) // stored but not acknowledged (fenced): peers must still see the log
          const { relay: _relay, ...refusal } = res
          return reply(ack, refusal)
        }
        if (res.relay) socket.to(documentId).emit("yjs-update", { documentId, epoch, update: bytes })
        reply(ack, { ok: true })
      } catch (err) {
        log.error("collab.update_failed", { documentId: String(documentId), error: err })
        reply(ack, { ok: false, code: "error", error: "Update failed" })
      }
    })

    // Replaced by yjs-update. Old cached clients get a clear message instead of silence.
    socket.on("save-document", (_payload, ack) =>
      reply(ack, { ok: false, code: "upgrade", error: "This version of the app is out of date. Reload the page." })
    )

    socket.on("user-typing", ({ documentId } = {}) => {
      if (documentId !== socket.data.documentId || !canEdit(socket.data.role)) return
      socket.to(documentId).emit("user-typing", socket.data.user)
    })

    socket.on("cursor-move", ({ documentId, range } = {}) => {
      if (documentId !== socket.data.documentId || !socket.data.user) return
      if (bucketsFor(socket).cursor.take()) return
      if (range && !(Number.isInteger(range.index) && Number.isInteger(range.length))) return
      socket.to(documentId).emit("cursor-update", {
        cursorId: socket.id,
        range: range ? { index: range.index, length: range.length } : null,
        user: { name: socket.data.user.name, color: socket.data.user.color },
      })
    })

    socket.on("disconnect", (reason) => {
      log.info("socket.disconnected", { socketId: socket.id, userId: socket.data.userId, reason })
      metrics.add("socket_connections", -1)
      leaveCurrentDocument(socket, "disconnect")
      buckets.delete(socket.id)
    })
  })

  return io
}
