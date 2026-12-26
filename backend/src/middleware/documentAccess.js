const { getDocumentAccess, canEdit, canComment } = require("../services/access")
const collab = require("../services/collabService")

/**
 * Loads the document named by :id (or :documentId) and enforces a minimum
 * permission. Sets req.doc and req.role. Unauthorised users get 404 so the
 * existence of a document is not leaked.
 *
 * need: "read" | "comment" | "edit" | "owner"
 */
function withDocumentAccess(need = "read") {
  return async (req, res, next) => {
    try {
      const id = req.params.id || req.params.documentId
      // Authorise FIRST: a user with no access must not be able to trigger flush work (locks, database writes) on someone else's document.
      const first = await getDocumentAccess(id, req.user.userId, "owner collaborators") // light check: no content payload
      if (first.doc && first.role) await collab.flush(id) // collaboration updates are materialised lazily; read/copy/export must see them
      const { doc, role } = first.doc && first.role ? await getDocumentAccess(id, req.user.userId) : first

      if (!doc || !role) {
        return res.status(404).json({ message: "Document not found" })
      }

      const allowed =
        need === "read" ||
        (need === "comment" && canComment(role)) ||
        (need === "edit" && canEdit(role)) ||
        (need === "owner" && role === "owner")

      if (!allowed) {
        return res
          .status(403)
          .json({ message: "You do not have permission to do that" })
      }

      req.doc = doc
      req.role = role
      next()
    } catch (err) {
      console.error("Access check failed:", err.message)
      res.status(500).json({ message: "Failed to check document access" })
    }
  }
}

module.exports = { withDocumentAccess }
