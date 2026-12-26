import * as Y from "yjs"
import { REMOTE, applyRemote } from "./yQuill"

const RETRY_MS = [2000, 5000, 10000, 30000]
const BATCH_MS = 30
const ACK_TIMEOUT_MS = 10000

const bytes = (v) => (v instanceof Uint8Array ? v : new Uint8Array(v))

/**
 * Client side of the collaboration protocol for ONE document (see backend
 * services/collabService.js and sockets/collaborationSocket.js).
 *
 *  - Owns a Y.Doc. Local edits are batched (30 ms) and sent as `yjs-update`.
 *  - An update counts as saved only when the server acknowledges it, and the
 *    server acknowledges only after it has stored it in MongoDB.
 *  - Anything that might not have reached the server (offline, timeouts,
 *    rate limiting, server errors) is recovered by `sync()`: it sends our
 *    state vector, applies what we are missing and pushes what the server is
 *    missing. Yjs updates are idempotent, so duplicates/reordering are safe.
 *  - An epoch (= restoreCount) change means the document was restored; the
 *    session must be reset to a fresh Y.Doc (old updates must never be merged
 *    into the restored document).
 *
 * `socket` only needs: on/off/emit/timeout(ms).emit/connected.
 */
export class CollabSession {
  constructor(socket, documentId, handlers = {}) {
    this.socket = socket
    this.documentId = String(documentId)
    this.h = handlers
    this.epoch = null
    this.role = null
    this.synced = false
    this.inflight = 0
    this.needsPush = false
    this.outbox = []
    this.batchTimer = null
    this.retryTimer = null
    this.retryIndex = 0
    this.idleWaiters = []
    this.destroyed = false
    this.firstSyncDone = false
    this.generation = 0
    // F1 (B3): relays can be lost (Redis pub/sub is at-most-once). Three independent recoveries, all via the idempotent sync():
    //  1. the server asks for it ("collab-resync", sent when its Redis subscriber reconnects),
    //  2. gap detection: an update that depends on one we never received leaves Yjs "pending structs",
    //  3. a low-frequency anti-entropy sync while connected and idle (handlers.antiEntropyMs; 0 disables).
    this.antiEntropyMs = handlers.antiEntropyMs === undefined ? 30000 : handlers.antiEntropyMs
    this.resyncTimer = null
    this._newDoc()

    this._onRemote = ({ documentId: d, epoch, update }) => {
      if (d !== this.documentId || epoch !== this.epoch || !update) return
      applyRemote(this.ydoc, update)
      const st = this.ydoc.store
      if (st.pendingStructs || st.pendingDs) this._resyncSoon() // gap: something this update depends on never reached us
      // nothing of ours is pending, so the editor now shows exactly what the server has: refresh the recovery base
      if (this.idle && this.h.onBase) this.h.onBase()
    }
    socket.on("yjs-update", this._onRemote)
    this._onResync = (p) => {
      if (p && p.documentId && String(p.documentId) !== this.documentId) return
      this._resyncSoon()
    }
    socket.on("collab-resync", this._onResync)
    if (this.antiEntropyMs > 0) {
      this.aeTimer = setInterval(() => {
        const hidden = typeof document !== "undefined" && document.hidden
        if (!hidden && !this.blocked && this.synced && this.idle && this.socket.connected) this.sync()
      }, this.antiEntropyMs)
    }
  }

  /** Debounced sync request (several triggers in a burst cost one round trip). */
  _resyncSoon() {
    if (this.destroyed || this.blocked || this.resyncTimer) return
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = null
      if (!this.destroyed && !this.blocked && this.synced && this.socket.connected) this.sync()
    }, 150)
  }

  get ytext() {
    return this.ydoc.getText("content")
  }
  get canEdit() {
    return this.role === "owner" || this.role === "editor"
  }
  /** Everything we typed has been stored by the server. */
  get idle() {
    return this.synced && this.inflight === 0 && !this.needsPush && this.outbox.length === 0
  }

  _newDoc() {
    if (this.ydoc) this.ydoc.destroy()
    this.ydoc = new Y.Doc()
    this._onLocal = (update, origin) => {
      if (origin === REMOTE || this.destroyed) return
      this._local(update)
    }
    this.ydoc.on("update", this._onLocal)
  }

  _state(save, error = "") {
    this.h.onState && this.h.onState({ save, error, synced: this.synced })
  }

  _local(update) {
    if (!this.canEdit) return // viewers/commenters never send; the editor is read-only for them anyway
    if (!this.synced || !this.socket.connected) {
      this.needsPush = true // sync() will push everything the server is missing
      this._state("dirty")
      return
    }
    this.outbox.push(update)
    this._state("dirty")
    if (!this.batchTimer) this.batchTimer = setTimeout(() => this._flushOutbox(), BATCH_MS)
  }

  _flushOutbox() {
    clearTimeout(this.batchTimer)
    this.batchTimer = null
    if (!this.outbox.length) return
    const merged = this.outbox.length === 1 ? this.outbox[0] : Y.mergeUpdates(this.outbox)
    this.outbox = []
    this._send(merged)
  }

  _send(update) {
    const gen = this.generation
    this.inflight += 1
    this._state("saving")
    this.socket.timeout(ACK_TIMEOUT_MS).emit("yjs-update", { documentId: this.documentId, epoch: this.epoch, update }, (err, res) => {
      if (gen !== this.generation || this.destroyed) return
      this.inflight = Math.max(0, this.inflight - 1)
      if (err || !res) return this._failed("The server didn’t respond")
      if (res.ok) return this._maybeIdle()
      if (res.code === "stale") { this.blocked = true; return this.h.onStale && this.h.onStale(res.restoreCount) }
      if (res.code === "forbidden") {
        this.blocked = true // never auto-resend what the server refused
        this.needsPush = false
        this._state("error", res.error || "You don’t have permission to edit")
        return this.h.onForbidden && this.h.onForbidden(res.error)
      }
      if (res.code === "rate") return this._failed("Too many changes at once", Math.max(500, res.retryAfterMs || 0), true)
      this._failed(res.error || "The server could not store this change")
    })
  }

  _failed(message, delay, quiet = false) {
    this.needsPush = true
    if (!quiet) this._state("error", message)
    clearTimeout(this.retryTimer)
    const wait = delay || RETRY_MS[Math.min(this.retryIndex, RETRY_MS.length - 1)]
    if (!delay) this.retryIndex += 1
    this.retryTimer = setTimeout(() => this.sync(), wait)
  }

  _maybeIdle() {
    if (!this.idle) return
    this.retryIndex = 0
    this._state("saved")
    this.h.onIdle && this.h.onIdle()
    const w = this.idleWaiters
    this.idleWaiters = []
    w.forEach((fn) => fn(true))
  }

  /** (Re)join the document room and synchronise. Call on every socket connect. */
  start() {
    if (this.destroyed) return
    this.blocked = false // a fresh join re-evaluates role and epoch
    this.synced = false
    this.inflight = 0 // acks from a previous connection will never arrive (disconnected() flagged needsPush)
    this.socket.timeout(ACK_TIMEOUT_MS).emit("join-document", { documentId: this.documentId }, (err, res) => {
      if (this.destroyed) return
      if (err || !res) return this._failed("Couldn’t join the document", undefined, true)
      if (!res.ok) return this.h.onJoinError && this.h.onJoinError(res.error)
      this.role = res.role
      this.h.onRole && this.h.onRole(res.role)
      if (this.epoch === null) this.epoch = res.restoreCount || 0
      else if ((res.restoreCount || 0) !== this.epoch) return this.h.onStale && this.h.onStale(res.restoreCount || 0)
      this.sync()
    })
  }

  /** Called when the socket drops. Local edits keep accumulating in the Y.Doc. */
  disconnected() {
    this.synced = false
    clearTimeout(this.retryTimer)
    if (this.inflight > 0 || this.outbox.length) this.needsPush = true
    this.inflight = 0
    this.generation += 1
    if (this.needsPush) this._state("dirty")
  }

  sync() {
    if (this.destroyed || !this.socket.connected) return
    clearTimeout(this.retryTimer)
    const gen = this.generation
    this.socket
      .timeout(ACK_TIMEOUT_MS)
      .emit("yjs-sync", { documentId: this.documentId, epoch: this.epoch, stateVector: Y.encodeStateVector(this.ydoc) }, (err, res) => {
        if (gen !== this.generation || this.destroyed) return
        if (err || !res) return this._failed("Couldn’t synchronise", undefined, true)
        if (!res.ok) {
          if (res.code === "stale") { this.blocked = true; return this.h.onStale && this.h.onStale(res.restoreCount) }
          if (res.code === "forbidden") { this.blocked = true; return this.h.onRevoked && this.h.onRevoked() }
          return this._failed(res.error || "Couldn’t synchronise")
        }
        applyRemote(this.ydoc, res.update)
        this.synced = true
        // Push whatever the server is missing (offline edits, refused/unacknowledged updates).
        if (this.canEdit) {
          const missing = Y.encodeStateAsUpdate(this.ydoc, bytes(res.stateVector))
          if (missing.length > 2) {
            this.needsPush = false
            this._send(missing)
          } else {
            this.needsPush = false
          }
        }
        const first = !this.firstSyncDone
        this.firstSyncDone = true
        this.h.onSynced && this.h.onSynced({ first, epoch: this.epoch })
        this._maybeIdle()
      })
  }

  /** Resolve true once everything typed so far is stored on the server (false on timeout/offline). */
  flush(timeoutMs = ACK_TIMEOUT_MS) {
    this._flushOutbox()
    if (this.idle) return Promise.resolve(true)
    if (!this.socket.connected) return Promise.resolve(false)
    if (this.needsPush && this.synced) this.sync()
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.idleWaiters = this.idleWaiters.filter((f) => f !== done)
        resolve(false)
      }, timeoutMs)
      const done = (v) => {
        clearTimeout(t)
        resolve(v)
      }
      this.idleWaiters.push(done)
    })
  }

  /** Last-chance send used when the page is closing (no ack awaited). */
  sendNow() {
    this._flushOutbox()
  }

  /** The document was restored: drop the old Y.Doc and start from the server's new epoch. */
  reset(epoch) {
    this.generation += 1
    clearTimeout(this.batchTimer)
    clearTimeout(this.retryTimer)
    this.batchTimer = null
    this.outbox = []
    this.inflight = 0
    this.needsPush = false
    this.synced = false
    this.epoch = epoch
    this._newDoc()
    this.h.onReset && this.h.onReset()
    if (this.socket.connected) this.start()
  }

  destroy() {
    this.destroyed = true
    clearTimeout(this.batchTimer)
    clearTimeout(this.retryTimer)
    this.socket.off("yjs-update", this._onRemote)
    this.socket.off("collab-resync", this._onResync)
    clearInterval(this.aeTimer)
    clearTimeout(this.resyncTimer)
    this.idleWaiters.forEach((fn) => fn(false))
    this.idleWaiters = []
    if (this.ydoc) this.ydoc.destroy()
  }
}
