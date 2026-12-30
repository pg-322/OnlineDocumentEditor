const Y = require("yjs")

const Document = require("../models/Document")
const CollabUpdate = require("../models/CollabUpdate")
const { autoSnapshot } = require("./versionService")
const { withLock } = require("./coordination")
const fencing = require("./fencing")
const metrics = require("../utils/metrics")
const { snippetOf, stats } = require("./textStats")
const log = require("../utils/logger")

/*
 * Server-side collaboration state (Yjs).
 *
 * - One in-memory Y.Doc per active document ("room"), rebuilt from the
 *   CollabUpdate log for the document's current epoch (= Document.restoreCount).
 * - Every accepted client update is written to MongoDB BEFORE it is acknowledged
 *   or relayed. If the write fails the in-memory room is discarded (so memory
 *   never runs ahead of the database) and the client is told the save failed.
 * - Document.content (Quill delta JSON) is a *materialised view* of the Y.Text,
 *   refreshed at most every COLLAB_MATERIALIZE_MS while edits arrive, and
 *   synchronously (flush) before anything reads content: REST reads, exports,
 *   checkpoints, restores, duplicates. Revisions (Version) are immutable
 *   snapshots of that view, created by versionService's policy.
 * - Compaction merges the update log into one row every COLLAB_COMPACT_EVERY
 *   updates and when the last editor leaves.
 * - Legacy (Phase 1/2) documents have content but no log: the first load seeds
 *   the Y.Text from Document.content and persists that as the first update.
 */

const MAX_UPDATE_BYTES = 8 * 1024 * 1024
const materializeMs = () => Number(process.env.COLLAB_MATERIALIZE_MS ?? 1000)
const compactEvery = () => Number(process.env.COLLAB_COMPACT_EVERY ?? 100)

const rooms = new Map() // documentId -> room
const key = (id) => String(id)
const toBuffer = (v) => (Buffer.isBuffer(v) ? v : v && v.buffer ? Buffer.from(v.buffer) : Buffer.from(v))

function discardRoom(documentId) {
  const room = rooms.get(key(documentId))
  if (room && room.timer) clearTimeout(room.timer)
  rooms.delete(key(documentId))
}

function seedDelta(content) {
  const ops = content && Array.isArray(content.ops) ? content.ops.slice() : []
  // A Quill document always ends with a newline; keep the shared text identical to it
  // so offsets and formatting of the final line line up.
  if (!ops.length) return [{ insert: "\n" }]
  const last = ops[ops.length - 1]
  if (!(typeof last.insert === "string" && last.insert.endsWith("\n"))) ops.push({ insert: "\n" })
  return ops
}

const isDuplicateKey = (err) => err && (err.code === 11000 || /E11000|duplicate key/i.test(String(err.message)))
const asSeq = (v) => (typeof v === "number" ? v : 0)

/** Apply log rows written by other instances since this room last looked. Caller holds the lock. */
async function catchUp(room) {
  const rows = await CollabUpdate.find({ documentId: room.documentId, epoch: room.epoch, seq: { $gt: room.seq } }).sort({ seq: 1 })
  for (const r of rows) {
    Y.applyUpdate(room.ydoc, toBuffer(r.update), "log")
    room.seq = Math.max(room.seq, asSeq(r.seq))
  }
  if (rows.length) {
    room.rows += rows.length
    room.dirty = true
    metrics.inc("collab_catchup_rows_total", rows.length)
  }
}

/** Load (or create) the room for the document's current epoch, brought up to date with the log. Caller holds the lock. */
async function loadRoom(documentId) {
  const doc = await Document.findById(documentId).select("content restoreCount")
  if (!doc) {
    discardRoom(documentId)
    return null
  }
  const epoch = doc.restoreCount || 0

  const existing = rooms.get(key(documentId))
  if (existing && existing.epoch === epoch) {
    await catchUp(existing)
    return existing
  }
  if (existing) discardRoom(documentId)

  const ydoc = new Y.Doc()
  const ytext = ydoc.getText("content")
  const rows = await CollabUpdate.find({ documentId, epoch }).sort({ seq: 1, _id: 1 })
  let seq = 0
  for (const r of rows) {
    Y.applyUpdate(ydoc, toBuffer(r.update))
    seq = Math.max(seq, asSeq(r.seq))
  }
  let count = rows.length

  if (!rows.length) {
    const ops = seedDelta(doc.content)
    // NB: applyDelta's default (sanitize) keeps a trailing "\n"; sanitize:false would strip it.
    ydoc.transact(() => ytext.applyDelta(ops), "seed")
    seq = 1
    await fencing.assertHolder(documentId, epoch, seq, "seed-claim", { durable: false }) // a stale holder must not seed (or re-seed) a log
    await CollabUpdate.create({ documentId, epoch, seq, update: Buffer.from(Y.encodeStateAsUpdate(ydoc)) })
    // the seed equals the stored content: nothing to materialise yet
    await fencing.guardedUpdate(documentId, epoch, null, { collabMaterializedSeq: seq }, { timestamps: false, what: "seed-materialized" })
    count = 1
    log.info("collab.seeded", { documentId: key(documentId), epoch })
  } else {
    log.info("collab.loaded", { documentId: key(documentId), epoch, rows: rows.length })
  }

  const room = { documentId: key(documentId), epoch, ydoc, ytext, rows: count, seq, dirty: false, userId: null, timer: null }
  rooms.set(key(documentId), room)
  return room
}

/** Write the Y.Text into Document.content and apply the snapshot policy. Caller holds the lock. */
async function materialize(room) {
  if (room.timer) {
    clearTimeout(room.timer)
    room.timer = null
  }
  await catchUp(room)
  const current = await Document.findById(room.documentId).select("restoreCount collabMaterializedSeq")
  if (!current || (current.restoreCount || 0) !== room.epoch) return null
  if (asSeq(current.collabMaterializedSeq) >= room.seq) {
    room.dirty = false
    return null
  }
  const content = { ops: room.ytext.toDelta() }
  const s = stats(content)
  // ONE atomic conditional write: only if our fencing token is still the highest, the document is still in OUR epoch and
  // the content has not already been materialised past this position. A stale holder (or a holder whose epoch was
  // replaced by a restore) matches nothing and writes nothing.
  const updated = await fencing.guardedUpdate(
    room.documentId,
    room.epoch,
    { $or: [{ collabMaterializedSeq: { $lt: room.seq } }, { collabMaterializedSeq: null }] },
    { content, snippet: snippetOf(content), wordCount: s.words, collabMaterializedSeq: room.seq },
    { select: "updatedAt", what: "materialize" }
  )
  if (!updated) return null
  room.dirty = false
  await autoSnapshot(room.documentId, content, room.userId, "autosave")
  return updated.updatedAt
}

function scheduleMaterialize(room) {
  if (room.timer) return
  room.timer = setTimeout(() => {
    room.timer = null
    withLock(room.documentId, async () => {
      if (rooms.get(room.documentId) === room) await materialize(room)
    }).catch((err) => log.error("collab.materialize_failed", { documentId: room.documentId, error: err }))
  }, materializeMs())
  if (room.timer.unref) room.timer.unref()
}

/** Merge the log into one row. Caller holds the lock. */
async function compactLocked(room) {
  await catchUp(room)
  const rows = await CollabUpdate.find({ documentId: room.documentId, epoch: room.epoch }).sort({ seq: 1, _id: 1 })
  if (rows.length < 2) return
  const merged = Y.mergeUpdates(rows.map((r) => new Uint8Array(toBuffer(r.update))))
  const previousSeq = room.seq
  const seq = previousSeq + 1 // the merged row takes a NEW position, so other instances re-read it once (idempotent)
  try {
    await fencing.assertHolder(room.documentId, room.epoch, seq, "compact-claim", { durable: false })
    await CollabUpdate.create({ documentId: room.documentId, epoch: room.epoch, seq, update: Buffer.from(merged) })
    room.seq = seq
    // only delete the merged-away rows while we still provably own the document (otherwise leave redundant, idempotent rows)
    await fencing.assertHolder(room.documentId, room.epoch, seq, "compact-commit")
  } catch (err) {
    discardRoom(room.documentId)
    throw err
  }
  await CollabUpdate.deleteMany({ documentId: room.documentId, epoch: room.epoch, _id: { $in: rows.map((r) => r._id) } })
  room.rows = 1
  // keep "already materialised" true across the rewrite
  await fencing.guardedUpdate(room.documentId, room.epoch, { collabMaterializedSeq: previousSeq }, { collabMaterializedSeq: seq }, { timestamps: false, what: "compact-materialized" })
  metrics.inc("collab_compactions_total")
  log.info("collab.compacted", { documentId: room.documentId, epoch: room.epoch, merged: rows.length })
}

/* ------------------------------------------------------------------ */

/** Current epoch + server state for a joining client. */
function sync(documentId, epoch, stateVector) {
  return withLock(documentId, async () => {
    const room = await loadRoom(documentId)
    if (!room) return { ok: false, code: "missing", error: "Document not found" }
    if (typeof epoch === "number" && epoch !== room.epoch) {
      return { ok: false, code: "stale", error: "This document was restored to an earlier version.", restoreCount: room.epoch }
    }
    let sv
    try {
      sv = stateVector && stateVector.length ? new Uint8Array(stateVector) : undefined
      return {
        ok: true,
        epoch: room.epoch,
        update: Buffer.from(Y.encodeStateAsUpdate(room.ydoc, sv)),
        stateVector: Buffer.from(Y.encodeStateVector(room.ydoc)),
      }
    } catch {
      return { ok: false, code: "invalid", error: "Invalid state vector" }
    }
  })
}

/**
 * After a FENCED append (token lost between insert and commit): if the document has meanwhile moved to a newer epoch the row
 * we just inserted belongs to a dead epoch and is removed (nobody reads it, but it must not linger). A row in the CURRENT
 * epoch is left alone: another instance may already have applied it, and Yjs updates are idempotent, so it is harmless;
 * it is simply never acknowledged by us.
 */
async function discardDeadEpochRow(documentId, epoch, row) {
  try {
    const cur = await Document.findById(documentId).select("restoreCount").lean()
    if (cur && (cur.restoreCount || 0) !== epoch) {
      await CollabUpdate.deleteOne({ _id: row._id })
      return true
    }
  } catch (err) {
    log.warn("collab.dead_epoch_row_cleanup_failed", { documentId: key(documentId), error: err })
  }
  return false
}

/**
 * Apply and durably store one client update.
 * Returns { ok:true, relay:boolean } | { ok:false, code, error, restoreCount? }.
 * Duplicate updates are acknowledged but neither stored nor relayed again.
 */
function applyClientUpdate(documentId, epoch, bytes, userId) {
  return withLock(documentId, async (lock) => {
    try {
      if (!bytes || !bytes.length || bytes.length > MAX_UPDATE_BYTES) {
        return { ok: false, code: "invalid", error: "Invalid update" }
      }
      const buf = Buffer.from(bytes)
      const room = await loadRoom(documentId)
      if (!room) return { ok: false, code: "missing", error: "Document not found" }
      if (epoch !== room.epoch) {
        metrics.inc("collab_updates_stale_total")
        return { ok: false, code: "stale", error: "This document was restored to an earlier version.", restoreCount: room.epoch }
      }

      let changed = false
      const mark = () => {
        changed = true
      }
      room.ydoc.on("update", mark)
      try {
        Y.applyUpdate(room.ydoc, new Uint8Array(buf), "remote")
      } catch {
        discardRoom(documentId) // partial application is possible: rebuild from the log
        metrics.inc("collab_updates_invalid_total")
        return { ok: false, code: "invalid", error: "Invalid update" }
      } finally {
        room.ydoc.off("update", mark)
      }

      const pending = room.ydoc.store.pendingStructs !== null || room.ydoc.store.pendingDs !== null
      if (!changed && !pending) {
        // "already stored" is only worth acknowledging if we still provably own this epoch of the document
        await fencing.assertHolder(documentId, epoch, room.seq, "ack-duplicate")
        metrics.inc("collab_updates_duplicate_total")
        return { ok: true, relay: false, duplicate: true }
      }

      let row = null
      const seq = room.seq + 1
      try {
        if (lock && lock.lost) throw Object.assign(new Error("lock lost"), { code: "LOCK_LOST" }) // early exit only: the Redis flag is never the authority
        await fencing.assertHolder(documentId, epoch, seq, "append-claim", { durable: false }) // atomic: token current AND epoch current, else nothing is inserted
        row = await CollabUpdate.create({ documentId, epoch, seq, update: buf })
        await fencing.assertHolder(documentId, epoch, seq, "append-commit") // acknowledge only if we owned the document until AFTER the insert
      } catch (err) {
        discardRoom(documentId) // memory must not run ahead of the database
        let keptRow = false // a row that stayed in the CURRENT epoch although we could not acknowledge it
        if (row && err && err.code === "FENCE_LOST") keptRow = !(await discardDeadEpochRow(documentId, epoch, row))
        if (isDuplicateKey(err) || (err && (err.code === "LOCK_LOST" || err.code === "FENCE_LOST"))) {
          // FENCED: another instance stored this log position (our lease expired while we were paused).
          // The write is rejected; we do NOT retry here because we no longer hold the lock. The client
          // keeps the change unacknowledged and re-sends it through a fresh, properly locked request.
          metrics.inc("collab_fence_conflicts_total")
          log.warn("collab.fence_conflict", { documentId: key(documentId), epoch })
        } else {
          log.error("collab.persist_failed", { documentId: key(documentId), epoch, error: err })
        }
        metrics.inc("collab_persist_failures_total")
        // keptRow: the update IS in the log (valid, idempotent) but was not acknowledged. Other clients must still see what
        // the log contains, so it is relayed; the sender keeps it unacknowledged and its next sync finds it already stored.
        return { ok: false, code: "persist", error: "The server could not store this change", ...(keptRow ? { relay: true } : {}) }
      }

      room.seq += 1
      room.rows += 1
      room.dirty = true
      room.userId = userId
      metrics.inc("collab_updates_applied_total")
      metrics.observe("collab_update_bytes", buf.length)
      scheduleMaterialize(room)
      if (room.rows >= compactEvery()) {
        try {
          await compactLocked(room)
        } catch (err) {
          log.warn("collab.compact_failed", { documentId: key(documentId), error: err })
        }
      }
      return { ok: true, relay: true }
    } catch (err) {
      if (err && err.code === "FENCE_LOST") {
        // ownership could not be proven before the write was acknowledged: refuse, the client re-sends under a fresh lock
        discardRoom(documentId)
        metrics.inc("collab_fence_conflicts_total")
        metrics.inc("collab_persist_failures_total")
        return { ok: false, code: "persist", error: "The server could not store this change" }
      }
      metrics.inc("collab_updates_failed_total")
      log.error("collab.apply_failed", { documentId: key(documentId), error: err })
      return { ok: false, code: "error", error: "The server could not apply this change" }
    }
  })
}

/**
 * Bring Document.content up to date with the stored log, if anything is pending, whichever
 * instance accepted the edits. Caller holds the lock. Returns the room it used (or null).
 */
async function flushInner(documentId) {
  const doc = await Document.findById(documentId).select("restoreCount collabMaterializedSeq")
  if (!doc) return null
  const epoch = doc.restoreCount || 0
  const room = rooms.get(key(documentId))
  const head = await CollabUpdate.findOne({ documentId, epoch }).sort({ seq: -1 }).select("seq")
  const behind = asSeq(head && head.seq) > asSeq(doc.collabMaterializedSeq)
  if (!behind && !(room && room.epoch === epoch && room.dirty)) return room || null
  const loaded = await loadRoom(documentId)
  if (loaded) await materialize(loaded)
  if (!room && loaded) discardRoom(documentId) // we only loaded it to materialise another instance's edits
  return loaded
}

/** Make Document.content reflect all accepted updates (from any instance). */
async function flush(documentId) {
  await withLock(documentId, () => flushInner(documentId))
}

/** Materialise every locally active room (cheap: only active documents). */
async function flushAll() {
  await Promise.all(Array.from(rooms.values()).map((r) => flush(r.documentId)))
}

/** Materialise only the locally active rooms among `documentIds` (a list shows the caller's documents, not everyone's). */
async function flushFor(documentIds) {
  const wanted = new Set(documentIds.map((id) => key(id)))
  await Promise.all(Array.from(rooms.values()).filter((r) => wanted.has(key(r.documentId))).map((r) => flush(r.documentId)))
}

/** Same as flush, for callers that already hold the document lock. */
async function flushLocked(documentId) {
  await flushInner(documentId)
}

/**
 * Start a new epoch after a restore. Caller holds the lock and has already
 * written the restored content + incremented restoreCount. Old-epoch rows are
 * removed; every instance notices the new epoch on its next locked operation and
 * connected clients are told to resync (document-restored).
 */
async function startEpochLocked(documentId, newEpoch) {
  discardRoom(documentId)
  await CollabUpdate.deleteMany({ documentId, epoch: { $lt: newEpoch } })
  metrics.inc("collab_epoch_changes_total")
  log.info("collab.epoch_changed", { documentId: key(documentId), epoch: newEpoch })
}

/**
 * A local socket group left. Always persist the view and free this instance's memory.
 * Only when NO instance has editors left (clusterEmpty) take the session-end snapshot and compact the log.
 */
function release(documentId, userId, { clusterEmpty = true } = {}) {
  return withLock(documentId, async () => {
    try {
      const room = await flushInner(documentId)
      if (clusterEmpty) {
        const doc = await Document.findById(documentId).select("content")
        if (doc) await autoSnapshot(documentId, doc.content, userId, "session-end")
        if (room) await compactLocked(room)
      }
    } finally {
      discardRoom(documentId)
    }
  })
}

/** Document deleted: forget everything about it. */
function drop(documentId) {
  return withLock(documentId, async () => {
    discardRoom(documentId)
    await CollabUpdate.deleteMany({ documentId })
  })
}

/** Test/ops helper: compact now. */
function compact(documentId) {
  return withLock(documentId, async () => {
    const room = await loadRoom(documentId)
    if (room) await compactLocked(room)
  })
}

/* ------------------------------------------------------------------ */
/* Comment anchors (Yjs relative positions)                            */
/* ------------------------------------------------------------------ */

const toB64 = (u8) => Buffer.from(u8).toString("base64")
const fromB64 = (s) => new Uint8Array(Buffer.from(String(s), "base64"))
const QUOTE_MAX = 400

/** True when `s` decodes to a Yjs relative position (cheap shape check for client-supplied anchors). */
function validRelative(s) {
  if (typeof s !== "string" || !s || s.length > 512 || !/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return false
  try {
    const bytes = fromB64(s)
    const rel = Y.decodeRelativePosition(bytes)
    // must be exactly a relative position: re-encoding reproduces the input byte for byte
    return toB64(Y.encodeRelativePosition(rel)) === s && (!!rel.item || !!rel.tname || !!rel.type)
  } catch {
    return false
  }
}

/** Resolve one relative position against a room; null when it no longer exists. */
function resolveRel(room, b64) {
  try {
    const abs = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(fromB64(b64)), room.ydoc)
    return abs && abs.type === room.ytext ? abs.index : null
  } catch {
    return null
  }
}

/**
 * The text of a room in YJS INDEX SPACE: every embed (image, video, ...) occupies exactly one index in a Y.Text but contributes
 * nothing to ytext.toString(), so toString() offsets drift by the number of embeds before them. Embeds become U+FFFC here.
 */
const EMBED = "\uFFFC"
function indexText(ytext) {
  return ytext.toDelta().map((o) => (typeof o.insert === "string" ? o.insert : EMBED)).join("")
}

/** Build an anchor for a plain-text range from the server's current text (used for legacy comments / API callers). */
function anchorForRange(room, index, length) {
  const len = room.ytext.length
  const start = Math.max(0, Math.min(index, len))
  const end = Math.max(start, Math.min(index + length, len))
  return {
    anchor: {
      start: toB64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(room.ytext, start, 0))),
      end: toB64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(room.ytext, end, -1))),
      epoch: room.epoch,
    },
    quote: indexText(room.ytext).slice(start, end).slice(0, QUOTE_MAX),
  }
}

/** Find `quote` in the text, preferring the occurrence closest to `hint`. */
function findQuote(text, quote, hint = 0) {
  if (!quote) return -1
  let best = -1
  let from = 0
  for (;;) {
    const i = text.indexOf(quote, from)
    if (i < 0) break
    if (best < 0 || Math.abs(i - hint) < Math.abs(best - hint)) best = i
    from = i + 1
  }
  return best
}

/**
 * Where is each comment now? Returns Map(commentId -> { position|null, orphaned, anchor?, quote? }).
 *  - anchored in the current epoch: resolve the relative positions (follows concurrent edits);
 *  - orphaned when the selected text was deleted (range collapsed) or an old-epoch anchor's quote is gone;
 *  - after a restore (new epoch) the quote is searched for near the old position and the comment is re-anchored;
 *  - legacy comments (no anchor) are anchored lazily from their stored range.
 * `upgrades` lists comments whose stored anchor/quote should be written back (caller persists).
 */
function resolveComments(documentId, comments) {
  return withLock(documentId, async () => {
    const room = await loadRoom(documentId)
    const result = new Map()
    const upgrades = []
    if (!room) return { resolved: result, upgrades }
    const text = indexText(room.ytext) // same index space as the anchors and stored positions (embeds count as one)
    for (const c of comments) {
      const id = String(c._id)
      const stored = c.position && Number.isInteger(c.position.index) ? { index: c.position.index, length: c.position.length || 0 } : null
      if (c.anchor && c.anchor.start && c.anchor.epoch === room.epoch) {
        const a = resolveRel(room, c.anchor.start)
        const b = resolveRel(room, c.anchor.end)
        if (a !== null && b !== null && b > a) result.set(id, { position: { index: a, length: b - a }, orphaned: false })
        else result.set(id, { position: null, orphaned: true })
      } else if (c.anchor && c.anchor.start) {
        // anchored in an earlier epoch (the document was restored since): relocate by the quoted text
        const at = findQuote(text, c.quote, stored ? stored.index : 0)
        if (at >= 0) {
          const re = anchorForRange(room, at, c.quote.length)
          result.set(id, { position: { index: at, length: c.quote.length }, orphaned: false })
          upgrades.push({ _id: c._id, anchor: re.anchor, quote: c.quote, position: { index: at, length: c.quote.length } })
        } else result.set(id, { position: null, orphaned: true })
      } else if (stored && stored.length > 0 && stored.index + stored.length <= text.length) {
        // legacy comment: freeze its current range into an anchor
        const re = anchorForRange(room, stored.index, stored.length)
        result.set(id, { position: stored, orphaned: false })
        upgrades.push({ _id: c._id, anchor: re.anchor, quote: re.quote })
      } else {
        result.set(id, { position: stored && stored.length > 0 ? stored : null, orphaned: !stored || stored.length === 0 })
      }
    }
    return { resolved: result, upgrades }
  })
}

/** Anchor for a plain-text range, built from the current server text (clients normally send their own). */
function anchorFor(documentId, index, length) {
  return withLock(documentId, async () => {
    const room = await loadRoom(documentId)
    return room ? anchorForRange(room, index, length) : null
  })
}

/** Current epoch of a document's collaboration state (restoreCount). */
async function currentEpoch(documentId) {
  const doc = await Document.findById(documentId).select("restoreCount")
  return doc ? doc.restoreCount || 0 : null
}

/** Number of documents with an in-memory room on this instance. */
const activeRooms = () => rooms.size

/** Forget all in-memory rooms (graceful shutdown / tests). The database is untouched. */
function _resetForTests() {
  for (const id of Array.from(rooms.keys())) discardRoom(id)
}

module.exports = {
  _resetForTests,
  sync,
  applyClientUpdate,
  flush,
  flushAll,
  flushFor,
  flushLocked,
  startEpochLocked,
  release,
  drop,
  compact,
  activeRooms,
  resolveComments,
  anchorFor,
  currentEpoch,
  validRelative,
  _rooms: rooms,
}
