const express = require("express")
const mongoose = require("mongoose")
const router = express.Router()

const Comment = require("../models/Comment")
const { requireAuth } = require("../middleware/auth")
const { withDocumentAccess } = require("../middleware/documentAccess")
const collab = require("../services/collabService")

const MAX_COMMENT = 4000

function cleanText(value) {
  if (typeof value !== "string") return ""
  return value.trim().slice(0, MAX_COMMENT)
}

function validPosition(position) {
  return (
    position &&
    Number.isInteger(position.index) &&
    position.index >= 0 &&
    Number.isInteger(position.length) &&
    position.length >= 0
  )
}

/** Tell everyone editing this document (on every backend instance, through the socket.io adapter) that its comments changed. */
function notifyChanged(req, documentId, kind) {
  const io = req.app.get("io")
  if (io) io.to(String(documentId)).emit("comments-changed", { documentId: String(documentId), kind, byUserId: String(req.user.userId) })
}

/** Routes keyed by a COMMENT id: load it, then authorise against its document (strangers get 404, never a hint that it exists). */
function forComment(need) {
  return [
    requireAuth,
    async (req, res, next) => {
      try {
        if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(404).json({ error: "Comment not found" })
        const comment = await Comment.findById(req.params.id)
        if (!comment) return res.status(404).json({ error: "Comment not found" })
        req.comment = comment
        req.params.id = String(comment.documentId) // the access check keys on the document id
        next()
      } catch (err) {
        console.error("Loading comment failed:", err.message)
        res.status(500).json({ error: "Failed to load comment" })
      }
    },
    withDocumentAccess(need),
  ]
}

// Create a comment. documentId comes from the body, so resolve access
// through a small adapter that exposes it as a route param.
router.post(
  "/",
  requireAuth,
  (req, _res, next) => {
    req.params.documentId = req.body && req.body.documentId
    next()
  },
  withDocumentAccess("comment"),
  async (req, res) => {
    try {
      const text = cleanText(req.body.text)
      if (!text) return res.status(400).json({ error: "Comment text is required" })
      if (!validPosition(req.body.position)) {
        return res.status(400).json({ error: "A valid position is required" })
      }

      // Durable anchor. Browsers send Yjs relative positions taken from THEIR document (so the anchor matches
      // what the author actually selected, even with unsynced edits). Other callers get one derived from the
      // server's current text.
      let anchor
      let quote = typeof req.body.quote === "string" ? req.body.quote.slice(0, 400) : undefined
      const sent = req.body.anchor
      if (sent) {
        if (!collab.validRelative(sent.start) || !collab.validRelative(sent.end) || !Number.isInteger(sent.epoch)) {
          return res.status(400).json({ error: "Invalid comment anchor" })
        }
        const epoch = await collab.currentEpoch(req.doc._id)
        if (sent.epoch !== epoch) {
          return res.status(409).json({ error: "The document was restored while you were writing. Reload and select the text again." })
        }
        anchor = { start: sent.start, end: sent.end, epoch: sent.epoch }
      } else {
        const derived = await collab.anchorFor(req.doc._id, req.body.position.index, req.body.position.length)
        if (derived) {
          anchor = derived.anchor
          quote = quote || derived.quote
        }
      }

      let comment = await Comment.create({
        documentId: req.doc._id,
        userId: req.user.userId, // never trust the client for authorship
        text,
        position: {
          index: req.body.position.index,
          length: req.body.position.length,
        },
        ...(anchor ? { anchor } : {}),
        ...(quote ? { quote } : {}),
      })
      comment = await comment.populate("userId", "name avatar")

      notifyChanged(req, req.doc._id, "created")
      res.status(201).json(comment)
    } catch (err) {
      console.error("Error creating comment:", err.message)
      res.status(500).json({ error: "Failed to create comment" })
    }
  }
)

router.get(
  "/:documentId",
  requireAuth,
  withDocumentAccess("read"),
  async (req, res) => {
    try {
      const comments = await Comment.find({ documentId: req.doc._id })
        .populate("userId", "name avatar")
        .populate("replies.userId", "name avatar")

      // Report where each comment is NOW (anchors follow concurrent edits); never hide or drop a comment.
      let out = comments
      try {
        const { resolved, upgrades } = await collab.resolveComments(req.doc._id, comments)
        out = comments.map((c) => {
          const obj = c.toObject ? c.toObject() : { ...c }
          const r = resolved.get(String(c._id))
          if (r) {
            obj.position = r.position
            obj.orphaned = r.orphaned
          }
          return obj
        })
        for (const u of upgrades) {
          const { _id, ...fields } = u
          await Comment.findByIdAndUpdate(_id, fields, { timestamps: false })
        }
      } catch (err) {
        console.error("Error resolving comment anchors:", err.message) // fall back to the stored positions
      }
      res.json(out)
    } catch (err) {
      console.error("Error loading comments:", err.message)
      res.status(500).json({ error: "Failed to load comments" })
    }
  }
)

router.post("/:id/reply", ...forComment("comment"), async (req, res) => {
  try {
    const text = cleanText(req.body && req.body.text)
    if (!text) return res.status(400).json({ error: "Reply text is required" })

    req.comment.replies.push({ userId: req.user.userId, text })
    await req.comment.save()
    notifyChanged(req, req.doc._id, "reply")
    res.status(201).json(req.comment)
  } catch (err) {
    console.error("Error replying to comment:", err.message)
    res.status(500).json({ error: "Failed to reply" })
  }
})

// Resolve or re-open a thread. Anyone who may comment on the document may do it; nothing is deleted.
router.patch("/:id/resolve", ...forComment("comment"), async (req, res) => {
  try {
    const resolved = req.body && req.body.resolved
    if (typeof resolved !== "boolean") return res.status(400).json({ error: "resolved must be true or false" })

    req.comment.resolved = resolved
    req.comment.resolvedBy = resolved ? req.user.userId : undefined
    req.comment.resolvedAt = resolved ? new Date() : undefined
    await req.comment.save()
    notifyChanged(req, req.doc._id, resolved ? "resolved" : "reopened")
    res.json({ resolved: !!req.comment.resolved })
  } catch (err) {
    console.error("Error resolving comment:", err.message)
    res.status(500).json({ error: "Failed to update comment" })
  }
})

// Delete a thread: its author or the document owner only (an editor cannot erase someone else's comment).
router.delete("/:id", ...forComment("read"), async (req, res) => {
  try {
    const isAuthor = req.comment.userId && String(req.comment.userId) === String(req.user.userId)
    if (!isAuthor && req.role !== "owner") {
      return res.status(403).json({ error: "Only the comment's author or the document owner can delete it" })
    }
    await Comment.deleteOne({ _id: req.comment._id })
    notifyChanged(req, req.doc._id, "deleted")
    res.status(204).send()
  } catch (err) {
    console.error("Error deleting comment:", err.message)
    res.status(500).json({ error: "Failed to delete comment" })
  }
})

module.exports = router
