// Shared helpers for tests that need the real HTTP + socket.io server.
const jwt = require("jsonwebtoken")
const { io: connect } = require("socket.io-client")
const Y = require("yjs")

function tokenFor(user) {
  return jwt.sign({ userId: String(user._id), email: user.email }, process.env.JWT_SECRET)
}

function makeCaller(getBase) {
  return (method, path, { user, body } = {}) =>
    fetch(getBase() + path, {
      method,
      headers: { "Content-Type": "application/json", ...(user ? { Authorization: `Bearer ${tokenFor(user)}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    })
}

function makeSockets(getBase) {
  const clients = []
  const client = (user) => {
    const s = connect(getBase(), { transports: ["websocket"], auth: { token: tokenFor(user) }, reconnection: false })
    clients.push(s)
    return new Promise((resolve, reject) => {
      s.on("connect", () => resolve(s))
      s.on("connect_error", reject)
    })
  }
  const emitAck = (s, ev, payload) => new Promise((r) => s.emit(ev, payload, r))
  const once = (s, ev, ms = 1000) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout waiting for ${ev}`)), ms)
      s.once(ev, (v) => { clearTimeout(t); resolve(v) })
    })
  return { client, emitAck, once, closeAll: () => clients.forEach((c) => c.disconnect()) }
}

async function until(fn, ms = 2000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return false
}

const delta = (text) => ({ ops: [{ insert: text.endsWith("\n") ? text : text + "\n" }] })

/**
 * A scripted collaboration client: a socket plus a local Y.Doc, speaking the
 * same protocol as the browser (join-document, yjs-sync, yjs-update).
 */
class YClient {
  constructor(sockets, user, documentId) {
    this.sockets = sockets
    this.user = user
    this.documentId = String(documentId)
    this.ydoc = new Y.Doc()
    this.ytext = this.ydoc.getText("content")
    this.epoch = undefined
    this.role = null
    this.live = false
    this.inflight = new Set()
    this.results = []
    this.events = []
    this.ydoc.on("update", (u, origin) => {
      if (origin === "remote") return
      if (this.live) this.send(u)
    })
  }
  static async open(sockets, user, documentId, { join = true, sync = true } = {}) {
    const c = new YClient(sockets, user, documentId)
    c.s = await sockets.client(user)
    c.wire()
    if (join) await c.join()
    if (join && sync) await c.sync()
    return c
  }
  wire() {
    this.s.on("yjs-update", ({ epoch, update }) => {
      if (epoch === this.epoch) Y.applyUpdate(this.ydoc, new Uint8Array(update), "remote")
    })
    for (const ev of ["access-revoked", "role-changed", "document-restored", "document-deleted", "collab-resync"]) {
      this.s.on(ev, (payload) => {
        this.events.push({ ev, payload })
        // what the product client does on a server resync request (frontend/src/lib/collabSession.js); opt-in so older tests are unchanged
        if (ev === "collab-resync" && this.autoResync && this.live) this.sync().catch(() => {})
      })
    }
  }
  async join() {
    const res = await this.sockets.emitAck(this.s, "join-document", { documentId: this.documentId })
    if (res.ok) {
      this.role = res.role
      if (this.epoch === undefined) this.epoch = res.restoreCount
    }
    return res
  }
  /** Exchange state with the server both ways (initial load, reconnect). */
  async sync() {
    const res = await this.sockets.emitAck(this.s, "yjs-sync", {
      documentId: this.documentId,
      epoch: this.epoch,
      stateVector: Buffer.from(Y.encodeStateVector(this.ydoc)),
    })
    if (!res.ok) return res
    this.epoch = res.epoch
    Y.applyUpdate(this.ydoc, new Uint8Array(res.update), "remote")
    this.live = true
    const missing = Y.encodeStateAsUpdate(this.ydoc, new Uint8Array(res.stateVector))
    if (missing.length > 2) this.send(missing)
    await this.settled()
    return res
  }
  send(update, epoch = this.epoch) {
    const p = this.sockets
      .emitAck(this.s, "yjs-update", { documentId: this.documentId, epoch, update: Buffer.from(update) })
      .then((r) => {
        this.results.push(r)
        return r
      })
      .finally(() => this.inflight.delete(p))
    this.inflight.add(p)
    return p
  }
  async settled() {
    while (this.inflight.size) await Promise.all([...this.inflight])
    return this.results[this.results.length - 1]
  }
  text() {
    return this.ytext.toString()
  }
  insert(index, str) {
    this.ydoc.transact(() => this.ytext.insert(index, str))
  }
  del(index, len) {
    this.ydoc.transact(() => this.ytext.delete(index, len))
  }
  setText(str) {
    this.ydoc.transact(() => {
      this.ytext.delete(0, this.ytext.length)
      this.ytext.insert(0, str)
    })
  }
  /** Simulate losing the network: stop sending, drop the socket; local edits keep accumulating. */
  goOffline() {
    this.live = false
    this.s.disconnect()
  }
  async goOnline() {
    await new Promise((resolve, reject) => {
      this.s.once("connect", resolve)
      this.s.once("connect_error", reject)
      this.s.connect()
    })
    this.live = false
    const j = await this.join()
    if (!j.ok) return j
    return this.sync()
  }
  close() {
    this.live = false
    this.s.disconnect()
  }
}

module.exports = { tokenFor, makeCaller, makeSockets, until, delta, YClient, Y }
