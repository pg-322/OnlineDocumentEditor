const express = require("express")
const mongoose = require("mongoose")

const Version = require("../models/Version")
const Document = require("../models/Document")
const { requireAuth } = require("../middleware/auth")
const collab = require("../services/collabService")
const log = require("../utils/logger")
const { withDocumentAccess } = require("../middleware/documentAccess")
const { createVersion, autoSnapshot, withLock } = require("../services/versionService")
const fencing = require("../services/fencing")
const { diffDeltas, DiffTooLargeError } = require("../services/diffService")
const { snippetOf, stats } = require("../services/textStats")

/*
 * Version history. Mounted at /documents, so paths are /documents/:id/versions...
 *   read   (owner/editor/commenter/viewer): list, inspect, compare
 *   edit   (owner/editor):                  create checkpoint, restore
 * Revisions are immutable: there is no update or delete endpoint.
 */
const router = express.Router()

router.param("id", (req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) return res.status(404).json({ message: "Document not found" })
  next()
})

const PAGE_DEFAULT = 30
const PAGE_MAX = 100
const MAX_NAME = 80

function parseVersionNumber(req, res, next) {
  const n = Number(req.params.n)
  if (!Number.isInteger(n) || n < 0) {
    return res.status(400).json({ message: "Invalid version number" })
  }
  req.versionNumber = n
  next()
}

const meta = (v) => {
  const o = typeof v.toObject === "function" ? v.toObject() : { ...v }
  delete o.content
  return o
}

const read = [requireAuth, withDocumentAccess("read")]
const edit = [requireAuth, withDocumentAccess("edit")]

async function findVersion(documentId, number, { withContent = false } = {}) {
  let q = Version.findOne({ documentId, versionNumber: number }).populate("editedBy", "name avatar")
  if (!withContent) q = q.select("-content")
  return q
}

// List revisions, newest first. Cursor: ?before=<versionNumber>
router.get("/:id/versions", ...read, async (req, res) => {
  try {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || PAGE_DEFAULT, 1), PAGE_MAX)
    const filter = { documentId: req.doc._id }
    const before = parseInt(req.query.before, 10)
    if (Number.isInteger(before)) filter.versionNumber = { $lt: before }

    const rows = await Version.find(filter)
      .sort({ versionNumber: -1, createdAt: -1 })
      .limit(limit + 1)
      .select("-content")
      .populate("editedBy", "name avatar")

    res.json({
      versions: rows.slice(0, limit).map(meta),
      hasMore: rows.length > limit,
    })
  } catch (err) {
    console.error("List versions failed:", err.message)
    res.status(500).json({ message: "Failed to load version history" })
  }
})

// Inspect one revision (includes content; does not touch the live document)
router.get("/:id/versions/:n", ...read, parseVersionNumber, async (req, res) => {
  try {
    const v = await findVersion(req.doc._id, req.versionNumber, { withContent: true })
    if (!v) return res.status(404).json({ message: "Version not found" })
    res.json(typeof v.toObject === "function" ? v.toObject() : v)
  } catch (err) {
    console.error("Get version failed:", err.message)
    res.status(500).json({ message: "Failed to load version" })
  }
})

// Compare revision :n with another revision (?to=<number>) or the current document (?to=current, default)
router.get("/:id/versions/:n/compare", ...read, parseVersionNumber, async (req, res) => {
  try {
    const from = await findVersion(req.doc._id, req.versionNumber, { withContent: true })
    if (!from) return res.status(404).json({ message: "Version not found" })

    let toDelta
    let toMeta
    const to = req.query.to === undefined ? "current" : req.query.to
    if (to === "current") {
      toDelta = req.doc.content
      toMeta = { current: true, updatedAt: req.doc.updatedAt }
    } else {
      const m = Number(to)
      if (!Number.isInteger(m) || m < 0) return res.status(400).json({ message: "Invalid comparison target" })
      const other = await findVersion(req.doc._id, m, { withContent: true })
      if (!other) return res.status(404).json({ message: "Comparison version not found" })
      toDelta = other.content
      toMeta = meta(other)
    }

    const result = diffDeltas(from.content, toDelta)
    res.json({ from: meta(from), to: toMeta, ...result })
  } catch (err) {
    if (err instanceof DiffTooLargeError) return res.status(413).json({ message: err.message })
    console.error("Compare versions failed:", err.message)
    res.status(500).json({ message: "Failed to compare versions" })
  }
})

// Create a named checkpoint of the document as currently saved
router.post("/:id/versions", ...edit, async (req, res) => {
  try {
    const name = typeof req.body?.name === "string" ? req.body.name.trim() : ""
    if (!name) return res.status(400).json({ message: "A checkpoint name is required" })
    if (name.length > MAX_NAME) return res.status(400).json({ message: `Name must be ${MAX_NAME} characters or fewer` })

    const created = await withLock(req.doc._id, async () => {
      await collab.flushLocked(req.doc._id)
      const fresh = await Document.findById(req.doc._id).select("content restoreCount")
      if (!fresh) return null
      await fencing.assertHolder(req.doc._id, fresh.restoreCount || 0, 0, "checkpoint", { durable: false }) // a holder that lost the document must not add history
      return createVersion(req.doc._id, fresh.content || { ops: [] }, {
        userId: req.user.userId,
        kind: "checkpoint",
        name,
      })
    })
    if (!created) return res.status(404).json({ message: "Document not found" })

    const populated = await findVersion(req.doc._id, created.versionNumber)
    res.status(201).json(meta(populated || created))
  } catch (err) {
    if (err && err.code === "FENCE_LOST") return res.status(409).json({ message: "The document is being changed by someone else; no checkpoint was created. Try again." })
    console.error("Create checkpoint failed:", err.message)
    res.status(500).json({ message: "Failed to create checkpoint" })
  }
})

// Restore revision :n. Never rewrites history: the current content is
// snapshotted first (if it is not already a revision) and the restored content
// is added as a NEW revision.
router.post("/:id/versions/:n/restore", ...edit, parseVersionNumber, async (req, res) => {
  try {
    const target = await findVersion(req.doc._id, req.versionNumber, { withContent: true })
    if (!target) return res.status(404).json({ message: "Version not found" })
    const content = target.content

    const outcome = await withLock(req.doc._id, async () => {
      await collab.flushLocked(req.doc._id) // include collaboration updates not yet materialised
      const current = await Document.findById(req.doc._id).select("content restoreCount")
      if (!current) return null
      const epoch = current.restoreCount || 0
      // Optional optimistic check for callers that retry: "restore only if the document is still in the epoch I looked at".
      const expected = req.body && req.body.expectedRestoreCount
      if (Number.isInteger(expected) && expected !== epoch) return { conflict: true, restoreCount: epoch }
      await fencing.assertHolder(req.doc._id, epoch, 0, "restore-claim", { durable: false }) // refuse before taking the pre-restore snapshot

      await autoSnapshot(req.doc._id, current.content, req.user.userId, "pre-restore")

      const s = stats(content)
      // The commit point: ONE atomic conditional update. It matches only if our fencing token is still the highest AND the
      // document is still in the epoch we read. A stale restorer (lost lease, lost Redis lock key, or a restore that
      // overtook us) matches nothing: it neither overwrites the content nor bumps the epoch.
      const updated = await fencing.guardedUpdate(
        req.doc._id,
        epoch,
        null,
        { content, snippet: snippetOf(content), wordCount: s.words, $inc: { restoreCount: 1 } },
        { select: "restoreCount", what: "restore" }
      )
      if (!updated) return { conflict: true, restoreCount: (await Document.findById(req.doc._id).select("restoreCount").lean())?.restoreCount || 0 }

      const version = await createVersion(req.doc._id, content, {
        userId: req.user.userId,
        kind: "restore",
        restoredFrom: req.versionNumber,
      })
      // New collaboration epoch: old updates are dropped (the pre-restore content
      // is an immutable revision) and the restored content seeds the new log.
      await collab.startEpochLocked(req.doc._id, updated.restoreCount)
      log.info("version.restored", { documentId: String(req.doc._id), restoredFrom: req.versionNumber, versionNumber: version.versionNumber, epoch: updated.restoreCount, userId: String(req.user.userId) })
      return { version, restoreCount: updated.restoreCount }
    })
    if (!outcome) return res.status(404).json({ message: "Document not found" })
    if (outcome.conflict) return res.status(409).json({ message: "The document was changed or restored by someone else; nothing was restored. Reload and try again.", restoreCount: outcome.restoreCount })

    // Tell everyone currently editing so nobody keeps (and re-saves) stale text.
    const io = req.app.get("io")
    if (io) {
      io.to(String(req.doc._id)).emit("document-restored", {
        content,
        restoreCount: outcome.restoreCount,
        versionNumber: outcome.version.versionNumber,
        restoredFrom: req.versionNumber,
        byUserId: String(req.user.userId),
      })
    }

    const populated = await findVersion(req.doc._id, outcome.version.versionNumber)
    res.status(201).json({
      version: meta(populated || outcome.version),
      restoreCount: outcome.restoreCount,
    })
  } catch (err) {
    if (err && err.code === "FENCE_LOST") return res.status(409).json({ message: "The document was changed or restored by someone else; nothing was restored. Reload and try again." })
    console.error("Restore failed:", err.message)
    res.status(500).json({ message: "Failed to restore version" })
  }
})

module.exports = router
