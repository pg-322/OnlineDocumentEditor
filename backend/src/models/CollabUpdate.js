const mongoose = require("mongoose")

/**
 * Append-only log of Yjs updates for one document "epoch".
 *
 * epoch === Document.restoreCount at the time the update was written. A restore
 * starts a new epoch: the old epoch's rows are deleted (the pre-restore content
 * is preserved as an immutable Version) and the restored content seeds the new
 * epoch. Rows are periodically merged into one (compaction); because Yjs
 * updates are idempotent a crash between "insert merged" and "delete old rows"
 * only leaves redundant data.
 */
const CollabUpdateSchema = new mongoose.Schema(
  {
    documentId: { type: mongoose.Schema.Types.ObjectId, ref: "Document", required: true },
    epoch: { type: Number, default: 0, required: true },
    update: { type: Buffer, required: true },
    // Position in the document's log for this epoch. Allocated by the lock holder as (last seq + 1).
    // The unique index below is the FENCE: if two instances ever believe they hold the lock, only
    // one of them can store seq N. Rows written by Phase 3 code have no seq (index is partial).
    seq: { type: Number },
  },
  { timestamps: { createdAt: true, updatedAt: false }, writeConcern: { w: "majority" } }
)

CollabUpdateSchema.index({ documentId: 1, epoch: 1, _id: 1 })
CollabUpdateSchema.index({ documentId: 1, epoch: 1, seq: 1 }, { unique: true, partialFilterExpression: { seq: { $type: "number" } } })

module.exports = mongoose.model("CollabUpdate", CollabUpdateSchema)
