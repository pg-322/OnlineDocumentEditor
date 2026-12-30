import * as Y from "yjs"
import Delta from "quill-delta"
import { bindQuill, contentOf } from "../lib/yQuill"
import { CollabSession } from "../lib/collabSession"
import { hashContent, classifyDraft, rebaseDraft } from "../lib/drafts"

/* ------------------------------------------------------------ fake Quill */
class FakeQuill {
  constructor() {
    this.delta = new Delta([{ insert: "\n" }])
    this.handlers = []
  }
  on(ev, fn) {
    if (ev === "text-change") this.handlers.push(fn)
  }
  off(ev, fn) {
    this.handlers = this.handlers.filter((h) => h !== fn)
  }
  getContents() {
    return this.delta
  }
  emit(change, old, source) {
    if (source !== "silent") this.handlers.slice().forEach((h) => h(change, old, source))
  }
  setContents(d, source) {
    const old = this.delta
    this.delta = new Delta(d.ops || d)
    if (!this.delta.length() || !String(this.delta.ops[this.delta.ops.length - 1].insert).endsWith("\n")) this.delta = this.delta.insert("\n")
    this.emit(old.diff(this.delta), old, source)
  }
  updateContents(d, source) {
    const old = this.delta
    const change = new Delta(d.ops || d)
    this.delta = old.compose(change)
    this.emit(change, old, source)
  }
  user(change) {
    this.updateContents(change, "user")
  }
  type(index, text, attrs) {
    this.user(new Delta().retain(index).insert(text, attrs))
  }
  remove(index, len) {
    this.user(new Delta().retain(index).delete(len))
  }
  text() {
    return this.delta.ops.map((o) => (typeof o.insert === "string" ? o.insert : "￼")).join("")
  }
}
const sameDelta = (a, b) => new Delta(a.ops || a).diff(new Delta(b.ops || b)).length() === 0

function exchange(a, b) {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)), "remote")
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)), "remote")
}

/* ----------------------------------------------------------- binding */
describe("Quill <-> Y.Text binding", () => {
  test("local edits reach the shared text; remote changes reach Quill without echoing", () => {
    const ydoc = new Y.Doc()
    ydoc.getText("content").applyDelta([{ insert: "hello\n" }])
    const q = new FakeQuill()
    const updates = []
    ydoc.on("update", (u) => updates.push(u))
    bindQuill(q, ydoc.getText("content"))
    expect(q.text()).toBe("hello\n")
    expect(updates.length).toBe(0) // binding itself changes nothing

    q.type(5, " world")
    expect(ydoc.getText("content").toString()).toBe("hello world\n")
    expect(updates.length).toBe(1)

    const other = new Y.Doc()
    Y.applyUpdate(other, Y.encodeStateAsUpdate(ydoc))
    other.getText("content").insert(0, ">> ")
    const before = updates.length
    Y.applyUpdate(ydoc, Y.encodeStateAsUpdate(other, Y.encodeStateVector(ydoc)), "remote")
    expect(q.text()).toBe(">> hello world\n")
    expect(updates.length).toBe(before + 1) // only the remote application, no echo of a local edit
  })

  test("formatting, embeds and the trailing newline survive the round trip", () => {
    const a = new Y.Doc()
    const b = new Y.Doc()
    a.getText("content").applyDelta([{ insert: "\n" }]) // the server always seeds the trailing newline
    exchange(a, b)
    const qa = new FakeQuill()
    const qb = new FakeQuill()
    bindQuill(qa, a.getText("content"))
    bindQuill(qb, b.getText("content"))
    qa.type(0, "Title", { bold: true })
    qa.type(5, "\n", {})
    qa.user(new Delta().retain(5).retain(1, { header: 1 }))
    qa.user(new Delta().retain(6).insert({ image: "data:image/png;base64,AAAA" }))
    exchange(a, b)
    expect(sameDelta(qb.getContents(), qa.getContents())).toBe(true)
    expect(sameDelta(contentOf(a.getText("content")), qa.getContents())).toBe(true)
    expect(qb.text().endsWith("\n")).toBe(true)
  })

  test("many random concurrent edits from two editors converge to identical content", () => {
    let seed = 12345
    const rnd = (n) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      return seed % n
    }
    const docs = [new Y.Doc(), new Y.Doc()]
    docs[0].getText("content").applyDelta([{ insert: "The quick brown fox\n" }])
    exchange(docs[0], docs[1])
    const qs = docs.map(() => new FakeQuill())
    docs.forEach((d, i) => bindQuill(qs[i], d.getText("content")))
    for (let step = 0; step < 300; step++) {
      const i = rnd(2)
      const q = qs[i]
      const len = q.delta.length() - 1 // never touch the final newline
      const r = rnd(10)
      if (r < 6 || len === 0) q.type(rnd(len + 1), "abcdefgh"[rnd(8)].repeat(1 + rnd(3)), rnd(4) === 0 ? { bold: true } : undefined)
      else if (r < 9) {
        const at = rnd(len)
        q.remove(at, 1 + rnd(Math.min(3, len - at)))
      } else {
        const at = rnd(len)
        q.user(new Delta().retain(at).retain(1 + rnd(Math.min(2, len - at)), { italic: true }))
      }
      if (process.env.DEBUG_FUZZ) {
        const dq = JSON.stringify(qs[i].getContents().ops)
        const dy = JSON.stringify(docs[i].getText("content").toDelta())
        if (!sameDelta(qs[i].getContents(), docs[i].getText("content").toDelta())) throw new Error(`step ${step} editor ${i} r=${r}\nquill ${dq}\nytext ${dy}`)
      }
      if (rnd(5) === 0) exchange(docs[0], docs[1]) // partial syncs while editing continues
    }
    exchange(docs[0], docs[1])
    expect(sameDelta(qs[0].getContents(), qs[1].getContents())).toBe(true)
    expect(sameDelta(qs[0].getContents(), contentOf(docs[0].getText("content")))).toBe(true)
    expect(qs[0].text().endsWith("\n")).toBe(true)
  })
})

/* ------------------------------------------------- fake server + socket */
class FakeServer {
  constructor() {
    this.ydoc = new Y.Doc()
    this.ydoc.getText("content").applyDelta([{ insert: "start\n" }])
    this.epoch = 0
    this.role = "editor"
    this.sockets = new Set()
    this.updateBehaviour = [] // queue of { ok:false, ... } | "drop"
    this.stored = 0
  }
  text() {
    return this.ydoc.getText("content").toString()
  }
  handle(socket, ev, payload, ack) {
    const reply = (r) => Promise.resolve().then(() => ack && ack(r))
    if (ev === "join-document") return reply({ ok: true, role: this.role, restoreCount: this.epoch })
    if (ev === "yjs-sync") {
      if (payload.epoch !== this.epoch) return reply({ ok: false, code: "stale", restoreCount: this.epoch })
      return reply({ ok: true, epoch: this.epoch, update: Y.encodeStateAsUpdate(this.ydoc, payload.stateVector), stateVector: Y.encodeStateVector(this.ydoc) })
    }
    if (ev === "yjs-update") {
      const planned = this.updateBehaviour.shift()
      if (planned === "drop") return // no ack: the client must time out
      if (planned) return reply(planned)
      if (payload.epoch !== this.epoch) return reply({ ok: false, code: "stale", restoreCount: this.epoch })
      Y.applyUpdate(this.ydoc, payload.update, "client")
      this.stored += 1
      this.sockets.forEach((s) => s !== socket && s.deliver("yjs-update", { documentId: payload.documentId, epoch: this.epoch, update: payload.update }))
      return reply({ ok: true })
    }
  }
  /** An edit stored on the server whose relay was LOST (nobody is told). Returns the update so a test can deliver it selectively. */
  silentEdit(fn) {
    let captured
    const h = (u) => (captured = u)
    this.ydoc.on("update", h)
    this.ydoc.transact(fn, "other-user")
    this.ydoc.off("update", h)
    return captured
  }
  /** Another user's edit made directly on the server (relayed to connected sockets). */
  remoteEdit(fn) {
    let captured
    const h = (u) => (captured = u)
    this.ydoc.on("update", h)
    this.ydoc.transact(fn, "other-user")
    this.ydoc.off("update", h)
    this.sockets.forEach((s) => s.deliver("yjs-update", { documentId: "d1", epoch: this.epoch, update: captured }))
  }
}
class FakeSocket {
  constructor(server) {
    this.server = server
    this.connected = true
    this.listeners = {}
    server.sockets.add(this)
  }
  on(ev, fn) {
    ;(this.listeners[ev] = this.listeners[ev] || []).push(fn)
  }
  off(ev, fn) {
    this.listeners[ev] = (this.listeners[ev] || []).filter((f) => f !== fn)
  }
  deliver(ev, payload) {
    if (this.connected) (this.listeners[ev] || []).forEach((f) => f(payload))
  }
  emit(ev, payload, ack) {
    if (!this.connected) return
    this.server.handle(this, ev, payload, ack)
  }
  timeout(ms) {
    return {
      emit: (ev, payload, cb) => {
        let done = false
        const t = setTimeout(() => !done && ((done = true), cb(new Error("timeout"))), ms)
        this.emit(ev, payload, (res) => {
          if (done) return
          done = true
          clearTimeout(t)
          cb(null, res)
        })
      },
    }
  }
  disconnect() {
    this.connected = false
  }
  connect() {
    this.connected = true
  }
}

const flushPromises = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

function setup(roleOverride) {
  const server = new FakeServer()
  if (roleOverride) server.role = roleOverride
  const socket = new FakeSocket(server)
  const events = { states: [], idle: 0, stale: [], synced: 0, forbidden: 0 }
  const session = new CollabSession(socket, "d1", {
    onState: (s) => events.states.push(s.save),
    onIdle: () => events.idle++,
    onStale: (n) => events.stale.push(n),
    onSynced: () => events.synced++,
    onForbidden: () => events.forbidden++,
  })
  return { server, socket, session, events }
}

describe("CollabSession (client protocol)", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  test("joins, loads the server text and becomes idle", async () => {
    const { session, events } = setup()
    session.start()
    await flushPromises()
    expect(session.ytext.toString()).toBe("start\n")
    expect(session.synced).toBe(true)
    expect(session.idle).toBe(true)
    expect(events.synced).toBe(1)
  })

  test("a local edit is batched, sent, acknowledged only after the server stored it, then idle", async () => {
    const { session, server, events } = setup()
    session.start()
    await flushPromises()
    session.ydoc.transact(() => session.ytext.insert(0, "A"))
    session.ydoc.transact(() => session.ytext.insert(1, "B"))
    expect(session.idle).toBe(false)
    expect(server.text()).toBe("start\n")
    jest.advanceTimersByTime(40) // batch window
    await flushPromises()
    expect(server.text()).toBe("ABstart\n")
    expect(server.stored).toBe(1) // two keystrokes, one network update
    expect(session.idle).toBe(true)
    expect(events.states[events.states.length - 1]).toBe("saved")
  })

  test("flush() resolves true when stored and false while offline with pending edits", async () => {
    const { session, socket } = setup()
    session.start()
    await flushPromises()
    session.ydoc.transact(() => session.ytext.insert(0, "x"))
    await expect(session.flush()).resolves.toBe(true)
    socket.disconnect()
    session.disconnected()
    session.ydoc.transact(() => session.ytext.insert(0, "y"))
    await expect(session.flush()).resolves.toBe(false)
    expect(session.idle).toBe(false)
  })

  test("offline edits merge with edits others made meanwhile, after reconnection", async () => {
    const { session, socket, server } = setup()
    session.start()
    await flushPromises()
    socket.disconnect()
    session.disconnected()
    session.ydoc.transact(() => session.ytext.insert(0, "mine "))
    session.ydoc.transact(() => session.ytext.insert(session.ytext.length - 1, " tail"))
    server.remoteEdit(() => server.ydoc.getText("content").insert(5, " theirs"))
    expect(server.text()).toBe("start theirs\n")
    expect(session.ytext.toString()).toBe("mine start tail\n")

    socket.connect()
    session.start()
    await flushPromises()
    jest.advanceTimersByTime(40)
    await flushPromises()
    expect(server.text()).toBe(session.ytext.toString())
    for (const part of ["mine ", "theirs", "tail", "start"]) expect(server.text()).toContain(part)
    expect(session.idle).toBe(true)
  })

  test("an unacknowledged update is retried by resync and nothing is duplicated", async () => {
    const { session, server, events } = setup()
    session.start()
    await flushPromises()
    server.updateBehaviour.push("drop") // the ack is lost
    session.ydoc.transact(() => session.ytext.insert(0, "once "))
    jest.advanceTimersByTime(40)
    await flushPromises()
    jest.advanceTimersByTime(10000) // ack timeout
    await flushPromises()
    expect(events.states).toContain("error")
    jest.advanceTimersByTime(2000) // first retry
    await flushPromises()
    jest.advanceTimersByTime(40)
    await flushPromises()
    expect(server.text()).toBe("once start\n")
    expect(session.idle).toBe(true)
  })

  test("server-side persistence failure is surfaced (error state) and retried until it succeeds", async () => {
    const { session, server, events } = setup()
    session.start()
    await flushPromises()
    server.updateBehaviour.push({ ok: false, code: "persist", error: "The server could not store this change" })
    session.ydoc.transact(() => session.ytext.insert(0, "keep "))
    jest.advanceTimersByTime(40)
    await flushPromises()
    expect(events.states).toContain("error")
    expect(session.idle).toBe(false)
    expect(server.text()).toBe("start\n")
    jest.advanceTimersByTime(2100)
    await flushPromises()
    jest.advanceTimersByTime(40)
    await flushPromises()
    expect(server.text()).toBe("keep start\n")
    expect(session.idle).toBe(true)
  })

  test("rate limiting backs off quietly and then delivers", async () => {
    const { session, server, events } = setup()
    session.start()
    await flushPromises()
    server.updateBehaviour.push({ ok: false, code: "rate", retryAfterMs: 700 })
    session.ydoc.transact(() => session.ytext.insert(0, "slow "))
    jest.advanceTimersByTime(40)
    await flushPromises()
    expect(events.states).not.toContain("error")
    jest.advanceTimersByTime(800)
    await flushPromises()
    jest.advanceTimersByTime(40)
    await flushPromises()
    expect(server.text()).toBe("slow start\n")
  })

  test("a stale epoch is reported and not retried; reset() starts from the restored content", async () => {
    const { session, server, events } = setup()
    session.start()
    await flushPromises()
    // someone restores the document
    server.epoch = 1
    server.ydoc = new Y.Doc()
    server.ydoc.getText("content").applyDelta([{ insert: "restored\n" }])
    session.ydoc.transact(() => session.ytext.insert(0, "old-epoch typing "))
    jest.advanceTimersByTime(40)
    await flushPromises()
    expect(events.stale).toEqual([1])
    expect(server.text()).toBe("restored\n")
    jest.advanceTimersByTime(60000)
    await flushPromises()
    expect(server.stored).toBe(0) // no retry storm, nothing merged into the restored text

    session.reset(1)
    await flushPromises()
    expect(session.epoch).toBe(1)
    expect(session.ytext.toString()).toBe("restored\n")
    expect(server.text()).toBe("restored\n")
  })

  test("viewers synchronise but never send edits", async () => {
    const { session, server } = setup("viewer")
    session.start()
    await flushPromises()
    expect(session.ytext.toString()).toBe("start\n")
    session.ydoc.transact(() => session.ytext.insert(0, "nope"))
    jest.advanceTimersByTime(100)
    await flushPromises()
    expect(server.text()).toBe("start\n")
    expect(server.stored).toBe(0)
  })

  test("a forbidden answer (role lost) is reported and not retried", async () => {
    const { session, server, events } = setup()
    session.start()
    await flushPromises()
    server.updateBehaviour.push({ ok: false, code: "forbidden", error: "You do not have permission to edit" })
    session.ydoc.transact(() => session.ytext.insert(0, "x"))
    jest.advanceTimersByTime(40)
    await flushPromises()
    expect(events.forbidden).toBe(1)
    jest.advanceTimersByTime(60000)
    await flushPromises()
    expect(server.stored).toBe(0)
  })
})

/* ------------------------------------------------ drafts after collaboration */
describe("drafts and collaboration", () => {
  const content = (t) => ({ ops: [{ insert: t + "\n" }] })

  test("a draft whose base matches the server content is a clean recovery; changed server content is stale", () => {
    const base = hashContent(content("agreed"))
    const draft = { content: content("agreed plus unsaved"), baseHash: base, epoch: 0 }
    expect(classifyDraft(draft, { content: content("agreed"), restoreCount: 0 })).toEqual({ kind: "recover" })
    expect(classifyDraft(draft, { content: content("agreed and a colleague's edit"), restoreCount: 0 })).toEqual({ kind: "stale", reason: "newer-server" })
    expect(classifyDraft(draft, { content: content("agreed"), restoreCount: 1 })).toEqual({ kind: "stale", reason: "restored" })
    expect(classifyDraft(draft, { content: content("agreed plus unsaved"), restoreCount: 0 })).toEqual({ kind: "identical" })
  })

  test("the content fingerprint ignores attribute key order but not text", () => {
    const a = { ops: [{ insert: "x", attributes: { bold: true, italic: true } }, { insert: "\n" }] }
    const b = { ops: [{ insert: "x", attributes: { italic: true, bold: true } }, { insert: "\n" }] }
    expect(hashContent(a)).toBe(hashContent(b))
    expect(hashContent(a)).not.toBe(hashContent({ ops: [{ insert: "y\n" }] }))
  })
})

describe("draft recovery merges instead of overwriting", () => {
  const D = (t) => [{ insert: t + "\n" }]
  test("the user's unsaved edit lands on top of a colleague's newer edit", () => {
    const base = D("shared text")
    const draft = D("shared text + mine")
    const current = D("theirs shared text")
    const change = rebaseDraft(Delta, base, draft, current)
    const merged = new Delta(current).compose(change)
    expect(merged.ops[0].insert).toBe("theirs shared text + mine\n")
  })
  test("overlapping edits keep both sides' insertions", () => {
    const merged = new Delta(D("aYbc")).compose(rebaseDraft(Delta, D("abc"), D("aXbc"), D("aYbc")))
    const text = merged.ops[0].insert
    expect(text).toContain("X")
    expect(text).toContain("Y")
  })
})

describe("CollabSession recovers from lost relays (B3 open issue F1)", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())
  const count = (s, m) => s.split(m).length - 1

  test("server resync request pulls a missed relay; nothing is duplicated", async () => {
    const { session, socket, server } = setup()
    session.start(); await flushPromises()
    server.silentEdit(() => server.ydoc.getText("content").insert(5, " MISSED"))
    expect(session.ytext.toString()).toBe("start\n") // the relay was lost: client is behind
    socket.deliver("collab-resync", { documentId: "d1" })
    jest.advanceTimersByTime(200); await flushPromises()
    expect(session.ytext.toString()).toBe(server.text())
    expect(count(session.ytext.toString(), "MISSED")).toBe(1)
    expect(session.idle).toBe(true)
  })

  test("a resync request for another document is ignored", async () => {
    const { session, socket, server } = setup()
    session.start(); await flushPromises()
    server.silentEdit(() => server.ydoc.getText("content").insert(5, " X"))
    socket.deliver("collab-resync", { documentId: "other" })
    jest.advanceTimersByTime(500); await flushPromises()
    expect(session.ytext.toString()).toBe("start\n")
  })

  test("gap detection: an update whose predecessor was lost triggers a sync that restores both", async () => {
    const { session, socket, server } = setup()
    session.start(); await flushPromises()
    server.silentEdit(() => server.ydoc.getText("content").insert(5, " one"))       // relay lost
    const second = server.silentEdit(() => server.ydoc.getText("content").insert(9, " two")) // depends on the lost one
    socket.deliver("yjs-update", { documentId: "d1", epoch: 0, update: second })     // only this one arrives
    jest.advanceTimersByTime(200); await flushPromises()
    expect(session.ytext.toString()).toBe(server.text())
    expect(session.ytext.toString()).toBe("start one two\n")
  })

  test("periodic anti-entropy catches up a client that never got any signal; disabled when antiEntropyMs=0; not while offline", async () => {
    const mk = (ms) => { const server = new FakeServer(); const socket = new FakeSocket(server); const session = new CollabSession(socket, "d1", { antiEntropyMs: ms }); return { server, socket, session } }
    const a = mk(30000); a.session.start(); await flushPromises()
    a.server.silentEdit(() => a.server.ydoc.getText("content").insert(5, " AE"))
    jest.advanceTimersByTime(29000); await flushPromises()
    expect(a.session.ytext.toString()).toBe("start\n")
    jest.advanceTimersByTime(2000); await flushPromises()
    expect(a.session.ytext.toString()).toBe(a.server.text())
    const off = mk(0); off.session.start(); await flushPromises()
    off.server.silentEdit(() => off.server.ydoc.getText("content").insert(5, " AE"))
    jest.advanceTimersByTime(120000); await flushPromises()
    expect(off.session.ytext.toString()).toBe("start\n")
    const disc = mk(30000); disc.session.start(); await flushPromises()
    disc.socket.disconnect(); disc.session.disconnected()
    disc.server.silentEdit(() => disc.server.ydoc.getText("content").insert(5, " AE"))
    jest.advanceTimersByTime(120000); await flushPromises()
    expect(disc.session.ytext.toString()).toBe("start\n") // nothing sent while disconnected
    a.session.destroy(); off.session.destroy(); disc.session.destroy()
  })

  test("a local edit made while a resync is requested is neither lost nor duplicated", async () => {
    const { session, socket, server } = setup()
    session.start(); await flushPromises()
    server.silentEdit(() => server.ydoc.getText("content").insert(5, " THEIRS"))
    session.ydoc.transact(() => session.ytext.insert(0, "MINE "))
    socket.deliver("collab-resync", { documentId: "d1" })
    jest.advanceTimersByTime(300); await flushPromises(); jest.advanceTimersByTime(100); await flushPromises()
    expect(session.ytext.toString()).toBe(server.text())
    expect(count(server.text(), "MINE")).toBe(1); expect(count(server.text(), "THEIRS")).toBe(1)
  })
})
