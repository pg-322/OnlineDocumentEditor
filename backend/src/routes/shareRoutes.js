const express = require("express")
const mongoose = require("mongoose")

const Document = require("../models/Document")
const User = require("../models/User")
const { requireAuth } = require("../middleware/auth")
const { transferOwnership } = require("../services/ownership")

const router = express.Router()

/** Re-check live sockets after a sharing change, before responding (every update is re-checked anyway). */
async function revalidate(req, documentId) {
  const io = req.app.get("io")
  if (io && io.revalidateDocument) await io.revalidateDocument(documentId).catch(() => {})
}

router.param("id", (req, res, next, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    return res.status(400).json({ message: "Invalid document id" })
  }
  next()
})

// List people with access (owner only)
router.get("/:id/share", requireAuth, async (req, res) => {
  try {
    const doc = await Document.findById(req.params.id)
      .populate("owner", "name email avatar")
      .populate("collaborators.userId", "name email avatar")
    if (!doc || !doc.owner || String(doc.owner._id) !== String(req.user.userId)) {
      return res.status(404).json({ message: "Document not found" })
    }

    res.json({
      owner: doc.owner,
      collaborators: (doc.collaborators || [])
        .filter((c) => c.userId)
        .map((c) => ({ user: c.userId, role: c.role })),
    })
  } catch (err) {
    console.error("Error listing collaborators:", err.message)
    res.status(500).json({ message: "Failed to load collaborators" })
  }
})

// Add collaborator
router.post("/:id/share", requireAuth, async (req, res) => {
  try {
    const { email, role } = req.body || {}
    const ownerId = req.user.userId

    const doc = await Document.findById(req.params.id)
    if (!doc) {
      return res.status(404).json({ message: "Document not found" })
    }

    if (!doc.owner || doc.owner.toString() !== ownerId) {
      return res.status(403).json({ message: "Only owner can share" })
    }

    // Fail closed: an unrecognised role used to be silently granted as "editor" (and "commenter" could not be chosen at all).
    if (typeof email !== "string" || !email.trim()) {
      return res.status(400).json({ message: "A valid email is required" })
    }
    if (role !== undefined && !["viewer", "commenter", "editor"].includes(role)) {
      return res.status(400).json({ message: "Role must be editor, commenter or viewer" })
    }

    const user = await User.findOne({ email: email.trim().toLowerCase() })
    if (!user) {
      return res.status(404).json({ message: "User not found" })
    }

    if (user._id.toString() === ownerId) {
      return res.status(400).json({ message: "You already own this document" })
    }

    const already = (doc.collaborators || []).find(
      (c) => c.userId && c.userId.toString() === user._id.toString()
    )
    if (already) {
      return res.status(400).json({ message: "Already collaborator" })
    }

    doc.collaborators.push({
      userId: user._id,
      role: role || "editor", // omitted role keeps the historical default (editor)
    })

    await doc.save()
    await revalidate(req, doc._id)

    res.json({ message: "Collaborator added" })
  } catch (err) {
    console.error("Error sharing document:", err)
    res.status(500).json({ message: "Failed to share document" })
  }
})

// Change a collaborator's role, or transfer ownership (owner only).
//   role: viewer | commenter | editor   change the collaborator's access
//   role: owner                         make this existing collaborator the owner; the caller becomes an editor
router.patch("/:id/share/:userId", requireAuth, async (req, res) => {
  try {
    const role = req.body && req.body.role
    if (!["viewer", "commenter", "editor", "owner"].includes(role)) {
      return res.status(400).json({ message: "Role must be owner, editor, commenter or viewer" })
    }
    const doc = await Document.findById(req.params.id)
    if (!doc) return res.status(404).json({ message: "Document not found" })
    if (!doc.owner || doc.owner.toString() !== req.user.userId) {
      return res.status(403).json({ message: "Only owner can modify sharing" })
    }
    if (req.params.userId === req.user.userId) {
      return res.status(400).json({ message: "The owner's own role cannot be changed" })
    }
    const entry = (doc.collaborators || []).find((c) => c.userId && c.userId.toString() === req.params.userId)
    if (!entry) return res.status(404).json({ message: "Collaborator not found" })

    if (role === "owner") {
      // Ownership moves to an existing collaborator; the previous owner keeps editing rights. ATOMIC (Phase 5D): conditional on the caller
      // still being the owner, so a stale/duplicate/racing request cannot move ownership twice or after the caller lost it.
      const moved = await transferOwnership(doc._id, req.user.userId, entry.userId)
      if (!moved) return res.status(409).json({ message: "Ownership changed concurrently; reload and try again" })
      await revalidate(req, doc._id)
      return res.json({ message: "Ownership transferred", role: "owner" })
    }

    entry.role = role
    await doc.save()
    await revalidate(req, doc._id)
    res.json({ message: "Role updated", role })
  } catch (err) {
    console.error("Error updating role:", err)
    res.status(500).json({ message: "Failed to update role" })
  }
})

// Transfer ownership (owner only): atomic, see services/ownership.js. The recipient must be an existing user (a collaborator or not).
router.post("/:id/transfer-ownership", requireAuth, async (req, res) => {
  try {
    const target = req.body && req.body.userId
    if (!target || !mongoose.Types.ObjectId.isValid(String(target))) {
      return res.status(400).json({ message: "A valid recipient userId is required" })
    }
    const caller = String(req.user.userId)
    if (String(target) === caller) return res.status(400).json({ message: "You already own this document" })

    const doc = await Document.findById(req.params.id)
    if (!doc) return res.status(404).json({ message: "Document not found" })
    const entry = (doc.collaborators || []).find((c) => c.userId && c.userId.toString() === caller)
    if (!doc.owner || doc.owner.toString() !== caller) {
      // Non-owners learn nothing about the document beyond what their own role already shows.
      return res.status(entry ? 403 : 404).json({ message: entry ? "Only the owner can transfer ownership" : "Document not found" })
    }
    const recipient = await User.findById(target)
    if (!recipient) return res.status(404).json({ message: "Recipient not found" })

    const updated = await transferOwnership(req.params.id, caller, target)
    if (!updated) return res.status(409).json({ message: "Ownership changed concurrently; reload and try again" })
    await revalidate(req, updated._id) // live sockets on EVERY instance re-check their role (old owner -> editor, new owner -> owner)
    res.json({ message: "Ownership transferred", owner: String(updated.owner), previousOwnerRole: "editor" })
  } catch (err) {
    console.error("Error transferring ownership:", err.message)
    res.status(500).json({ message: "Failed to transfer ownership" })
  }
})

// Remove collaborator
router.delete("/:id/share/:userId", requireAuth, async (req, res) => {
  try {
    const ownerId = req.user.userId

    const doc = await Document.findById(req.params.id)
    if (!doc) {
      return res.status(404).json({ message: "Document not found" })
    }

    if (!doc.owner || doc.owner.toString() !== ownerId) {
      return res.status(403).json({ message: "Only owner can modify sharing" })
    }

    doc.collaborators = (doc.collaborators || []).filter(
      (c) => !c.userId || c.userId.toString() !== req.params.userId
    )

    await doc.save()
    // Evict the removed user's live sockets right away (they are also re-checked on every update).
    await revalidate(req, doc._id)

    res.json({ message: "Collaborator removed" })
  } catch (err) {
    console.error("Error removing collaborator:", err)
    res.status(500).json({ message: "Failed to remove collaborator" })
  }
})

module.exports = router

