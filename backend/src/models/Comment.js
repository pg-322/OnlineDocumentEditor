const mongoose = require("mongoose")

const CommentSchema = new mongoose.Schema(
  {
    documentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Document",
    },

    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },

    text: String,

    // Last plain-text range the author selected (legacy field; kept for old clients and as a fallback).
    position: {
      index: Number,
      length: Number,
    },

    // Durable anchor: Yjs relative positions (base64), valid for one collaboration epoch. They follow the
    // characters through concurrent inserts/deletes on every client. `quote` is the selected text, used to
    // re-anchor after a restore (new epoch) or to explain an orphaned comment.
    anchor: {
      start: String,
      end: String,
      epoch: Number,
    },
    quote: { type: String, maxlength: 400 },

    // Resolve / re-open (Google Docs style). A resolved thread is kept (never deleted) and can be re-opened.
    resolved: { type: Boolean, default: false },
    resolvedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    resolvedAt: Date,

    replies: [
      {
        // ref is required for populate("replies.userId"): without it a REAL MongoDB returns bare ids and every reply shows "Unknown user"
        // (the in-memory test models cannot reveal this; found by the final browser test against a real database).
        userId: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        text: String,
        createdAt: {
          type: Date,
          default: Date.now
        },
      },
    ],
  },
  { timestamps: true }
)

module.exports = mongoose.model("Comment", CommentSchema)