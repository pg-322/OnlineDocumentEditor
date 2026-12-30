const express = require("express")
const mongoose = require("mongoose")
const router = express.Router()

const Document = require("../models/Document")
const Version = require("../models/Version")
const Comment = require("../models/Comment")
const { requireAuth } = require("../middleware/auth")
const collab = require("../services/collabService")
const { withDocumentAccess } = require("../middleware/documentAccess")

const MAX_TITLE = 200

function cleanTitle(value) {
  if (typeof value !== "string") return null
  return value.trim().slice(0, MAX_TITLE)
}

function plainOf(doc) {
  return typeof doc.toObject === "function" ? doc.toObject() : { ...doc }
}

/** Client view of a document: never leak other users' stars. */
function clientView(doc, userId, extra = {}) {
  const { starredBy, ...rest } = plainOf(doc)
  const starred = (starredBy || []).some((id) => String(id) === String(userId))
  return { ...rest, starred, ...extra }
}

function withRole(doc, role, userId) {
  return clientView(doc, userId, { role })
}

// List documents where the user is owner or collaborator
router.get("/", requireAuth, async (req, res) => {
  try {
    const userId = req.user.userId
    const visible = { $or: [{ owner: userId }, { "collaborators.userId": userId }] }
    // snippets / "last modified" reflect edits made in the last second -- but only for THIS caller's documents
    // (flushing every active room made one list call cost O(all active rooms) locked writes; B3 defect)
    const ids = await Document.find(visible).select("_id")
    await collab.flushFor(ids.map((d) => d._id))

    const documents = await Document.find(visible)
      .select("-content") // listing never needs the full body
      .sort({ updatedAt: -1 })

    res.json(documents.map((d) => clientView(d, userId)))
  } catch (error) {
    console.error("Error fetching documents:", error)
    res.status(500).json({ message: "Failed to fetch documents" })
  }
})

// Create document (only the title is accepted from the client)
router.post("/", requireAuth, async (req, res) => {
  try {
    const title = cleanTitle(req.body && req.body.title)

    const document = await Document.create({
      ...(title ? { title } : {}),
      owner: req.user.userId,
      collaborators: [],
    })

    res.status(201).json(clientView(document, req.user.userId))
  } catch (error) {
    console.error("Error creating document:", error)
    res.status(500).json({ message: "Failed to create document" })
  }
})

// Get single document (includes the caller's role)
router.get("/:id", requireAuth, withDocumentAccess("read"), (req, res) => {
  res.json(withRole(req.doc, req.role, req.user.userId))
})

// Duplicate a document the caller can read. The copy is owned by the caller,
// private, and starts with fresh history.
router.post("/:id/duplicate", requireAuth, withDocumentAccess("read"), async (req, res) => {
  try {
    const source = req.doc
    const title = `${source.title || "Untitled document"} (copy)`.slice(0, MAX_TITLE)
    const copy = await Document.create({
      title,
      content: source.content,
      snippet: source.snippet,
      wordCount: source.wordCount,
      owner: req.user.userId,
      collaborators: [],
    })
    res.status(201).json(clientView(copy, req.user.userId, { role: "owner" }))
  } catch (error) {
    console.error("Error duplicating document:", error)
    res.status(500).json({ message: "Failed to duplicate document" })
  }
})

// Star / unstar for the calling user only (does not change "last modified")
router.put("/:id/star", requireAuth, withDocumentAccess("read"), async (req, res) => {
  try {
    const starred = !!(req.body && req.body.starred)
    await Document.findByIdAndUpdate(
      req.params.id,
      starred ? { $addToSet: { starredBy: req.user.userId } } : { $pull: { starredBy: req.user.userId } },
      { timestamps: false }
    )
    res.json({ starred })
  } catch (error) {
    console.error("Error starring document:", error)
    res.status(500).json({ message: "Failed to update star" })
  }
})

// Rename document (owner only). Body is whitelisted to `title`.
async function updateDocument(req, res) {
  try {
    const title = cleanTitle(req.body && req.body.title)
    if (title === null) {
      return res.status(400).json({ message: "A string title is required" })
    }

    const document = await Document.findOneAndUpdate(
      { _id: req.params.id, owner: req.user.userId },
      { title },
      { returnDocument: "after" }
    )

    if (!document) {
      return res
        .status(404)
        .json({ message: "Document not found or not authorized" })
    }

    res.json(withRole(document, "owner", req.user.userId))
  } catch (error) {
    console.error("Error updating document:", error)
    res.status(500).json({ message: "Failed to update document" })
  }
}

function validId(req, res, next) {
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
    return res.status(400).json({ message: "Invalid document id" })
  }
  next()
}

router.put("/:id", requireAuth, validId, updateDocument)
router.patch("/:id", requireAuth, validId, updateDocument)

// Delete document (owner only)
router.delete("/:id", requireAuth, validId, async (req, res) => {
  try {
    const document = await Document.findOneAndDelete({
      _id: req.params.id,
      owner: req.user.userId,
    })

    if (!document) {
      return res
        .status(404)
        .json({ message: "Document not found or not authorized" })
    }

    // History and comments belong to the document and go with it.
    const io = req.app.get("io")
    if (io && io.closeDocument) await io.closeDocument(document._id).catch(() => {})
    await Promise.all([
      Version.deleteMany({ documentId: document._id }),
      Comment.deleteMany({ documentId: document._id }),
      collab.drop(document._id),
    ])

    res.status(204).send()
  } catch (error) {
    console.error("Error deleting document:", error)
    res.status(500).json({ message: "Failed to delete document" })
  }
})

module.exports = router
