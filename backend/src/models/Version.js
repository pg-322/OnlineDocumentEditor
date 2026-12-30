const mongoose = require("mongoose")

/**
 * Immutable revision of a document. Rows are only ever inserted (and removed
 * together with their document); restoring an old revision inserts a NEW row.
 *
 * kind: "auto"       automatic snapshot (see services/versionService.js)
 *       "checkpoint" user-named checkpoint
 *       "restore"    created by restoring an earlier revision (restoredFrom)
 */
const VersionSchema = new mongoose.Schema(
  {
    documentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Document",
      required: true,
      immutable: true,
    },
    content: { type: Object, required: true, immutable: true },
    editedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", immutable: true },
    versionNumber: { type: Number, required: true, immutable: true },
    kind: {
      type: String,
      enum: ["auto", "checkpoint", "restore"],
      default: "auto",
      immutable: true,
    },
    name: { type: String, maxlength: 120, immutable: true },
    restoredFrom: { type: Number, immutable: true },
    // set only by scripts/migrate-version-index.js when a duplicate number had to be renumbered
    originalVersionNumber: { type: Number, immutable: true },
    wordCount: { type: Number, default: 0, immutable: true },
    charCount: { type: Number, default: 0, immutable: true },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
)

// UNIQUE per document. Databases written by Phase 1 code may contain duplicate numbers (the old counter
// was not atomic): run `node scripts/migrate-version-index.js` first (see PHASE_4_VERIFICATION.md). Until the
// migration succeeds MongoDB cannot build this index and mongoose logs an index error at startup.
VersionSchema.index({ documentId: 1, versionNumber: 1 }, { unique: true, name: "documentId_1_versionNumber_1" })

module.exports = mongoose.model("Version", VersionSchema)
