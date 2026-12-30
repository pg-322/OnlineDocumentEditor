// Atomic ownership transfer (Phase 5C route, shared with the legacy PATCH route in Phase 5D).
// ONE majority-acknowledged single-document update, conditional on `from` STILL being the owner, computed from the live document
// (so a concurrent share/unshare is never overwritten and a duplicate/racing/stale transfer from any instance cannot succeed twice).
// The previous owner stays on the document as an editor; every other collaborator is untouched. Returns the updated doc or null.
const mongoose = require("mongoose")
const Document = require("../models/Document")

async function transferOwnership(documentId, fromId, toId) {
  const to = new mongoose.Types.ObjectId(String(toId))
  const from = new mongoose.Types.ObjectId(String(fromId))
  return Document.findOneAndUpdate(
    { _id: documentId, owner: from },
    [
      {
        $set: {
          owner: to,
          collaborators: {
            $concatArrays: [
              { $filter: { input: { $ifNull: ["$collaborators", []] }, cond: { $and: [{ $ne: ["$$this.userId", to] }, { $ne: ["$$this.userId", from] }] } } },
              [{ userId: from, role: "editor" }],
            ],
          },
        },
      },
    ],
    { new: true, updatePipeline: true, writeConcern: { w: "majority" } }
  )
}

module.exports = { transferOwnership }
