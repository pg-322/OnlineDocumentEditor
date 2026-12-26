const Version = require("../models/Version")
const Document = require("../models/Document")
const { isBlank, stats, sameContent } = require("./textStats")

/*
 * Snapshot policy (also documented in HANDOFF.md):
 *
 *  1. autosave      - when a save arrives and the content differs from the latest
 *                     revision, and either there is no revision yet or the latest
 *                     is at least VERSION_MIN_INTERVAL_MS old (default 5 min).
 *  2. session-end   - when the last collaborator leaves a document, if the saved
 *                     content differs from the latest revision (no interval).
 *  3. pre-restore   - before a restore overwrites the current content, if that
 *                     content differs from the latest revision.
 *  4. checkpoint    - user-named; always created.
 *  5. restore       - created by a restore; always created.
 *
 * Blank documents never produce automatic snapshots, and unchanged content
 * never produces a duplicate automatic snapshot.
 */
const DEFAULT_MIN_INTERVAL_MS = 5 * 60 * 1000

const minInterval = () => {
  const v = process.env.VERSION_MIN_INTERVAL_MS
  return v !== undefined && v !== "" && !Number.isNaN(Number(v)) ? Number(v) : DEFAULT_MIN_INTERVAL_MS
}

// Serialise writes per document. In-process queue + (when REDIS_URL is set) a Redis lease shared by
// every backend instance; see services/coordination.js.
const { withLock } = require("./coordination")

function latestVersion(documentId) {
  return Version.findOne({ documentId }).sort({ versionNumber: -1, createdAt: -1 })
}

/**
 * Insert a revision with the next (atomically allocated) number.
 * Document.version defaults to 1 (legacy field), so it equals revisions-so-far + 1;
 * after the atomic $inc the new revision's number is version - 1 (first revision = 1).
 */
async function createVersion(documentId, content, { userId, kind = "auto", name, restoredFrom } = {}) {
  const doc = await Document.findByIdAndUpdate(
    documentId,
    { $inc: { version: 1 } },
    { returnDocument: "after", timestamps: false }
  ).select("version")
  if (!doc) return null

  const s = stats(content)
  return Version.create({
    documentId,
    content,
    editedBy: userId,
    versionNumber: doc.version - 1,
    kind,
    ...(name ? { name } : {}),
    ...(restoredFrom !== undefined ? { restoredFrom } : {}),
    wordCount: s.words,
    charCount: s.chars,
  })
}

/**
 * Create an automatic snapshot if the policy says so.
 * reason: "autosave" | "session-end" | "pre-restore"
 * Returns the new revision or null.
 */
async function autoSnapshot(documentId, content, userId, reason = "autosave") {
  if (isBlank(content)) return null

  const latest = await latestVersion(documentId)
  if (latest && sameContent(latest.content, content)) return null

  if (reason === "autosave" && latest) {
    const age = Date.now() - new Date(latest.createdAt).getTime()
    if (age < minInterval()) return null
  }
  return createVersion(documentId, content, { userId, kind: "auto" })
}

module.exports = {
  createVersion,
  autoSnapshot,
  latestVersion,
  withLock,
  minInterval,
  DEFAULT_MIN_INTERVAL_MS,
}
