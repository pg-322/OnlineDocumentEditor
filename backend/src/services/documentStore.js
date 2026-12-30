const Document = require("../models/Document")
const { autoSnapshot, withLock } = require("./versionService")

/** Snapshot whatever is stored right now (used by tests and tooling; the collab service does this itself). */
function snapshotStored(documentId, userId, reason) {
  return withLock(documentId, async () => {
    const doc = await Document.findById(documentId).select("content")
    if (!doc) return null
    return autoSnapshot(documentId, doc.content, userId, reason)
  })
}

module.exports = { snapshotStored }
