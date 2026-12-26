const mongoose = require("mongoose")

const DocumentSchema = new mongoose.Schema({
  title: {
    type: String,
    default: "Untitled Document",
  },

  content: {
    type: Object,
  },

  owner: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
  },

  collaborators: [
    {
      // ref is required for populate("collaborators.userId"): without it a REAL MongoDB returns bare ids and the
      // sharing dialog cannot show names or remove people (in-memory test models hid this until Phase 4).
      userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      role: {
        type: String,
        enum: ["viewer", "editor", "commenter"],
      },
    },
  ],

  version: {
    type: Number,
    default: 1,
  },

  // Incremented every time an older revision is restored. Clients send the
  // value they last saw with each save, so a client that missed a restore can
  // never overwrite it with stale content.
  restoreCount: {
    type: Number,
    default: 0,
  },

  // Highest CollabUpdate.seq (of the current epoch) already reflected in `content`. Lets any
  // backend instance tell whether another instance holds edits that are not yet materialised.
  collabMaterializedSeq: { type: Number, default: 0 },

  // DURABLE FENCING TOKEN (B2). Incremented (majority write) every time a backend acquires the document's Redis lease; every
  // collaboration/restore write is conditional on the writer's token still being the highest. See services/fencing.js.
  collabFence: { type: Number, default: 0 },
  // Highest log position claimed by a fence holder in the current epoch (monotonic, advisory; written only under the fence).
  collabHeadSeq: { type: Number, default: 0 },

  // Per-user "starred" flag (user ids). Never sent to clients as-is.
  starredBy: [{ type: mongoose.Schema.Types.ObjectId, ref: "User" }],

  // Denormalised for the dashboard (kept in sync on every save)
  snippet: { type: String, default: "" },
  wordCount: { type: Number, default: 0 },
}, { timestamps: true })

module.exports = mongoose.model("Document", DocumentSchema)