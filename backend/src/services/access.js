const mongoose = require("mongoose")
const Document = require("../models/Document")

const EDIT_ROLES = ["owner", "editor"]
const COMMENT_ROLES = ["owner", "editor", "commenter"]

/**
 * Resolve what a user may do with a document.
 * Returns { doc, role } where role is one of
 * "owner" | "editor" | "commenter" | "viewer", or null when the document
 * does not exist / the user has no access.
 */
async function getDocumentAccess(documentId, userId, projection) {
  if (!documentId || !userId) return { doc: null, role: null }
  if (!mongoose.Types.ObjectId.isValid(documentId)) {
    return { doc: null, role: null }
  }

  const doc = await Document.findById(documentId, projection)
  if (!doc) return { doc: null, role: null }

  if (doc.owner && doc.owner.toString() === String(userId)) {
    return { doc, role: "owner" }
  }

  const entry = (doc.collaborators || []).find(
    (c) => c.userId && c.userId.toString() === String(userId)
  )
  if (!entry) return { doc, role: null }

  return { doc, role: entry.role || "viewer" }
}

const canEdit = (role) => EDIT_ROLES.includes(role)
const canComment = (role) => COMMENT_ROLES.includes(role)

module.exports = { getDocumentAccess, canEdit, canComment }
