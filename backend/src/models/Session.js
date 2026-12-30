// Refresh sessions (Phase 6). One document per signed-in browser. The refresh secret is NEVER stored: only its SHA-256 (refreshHash).
// Rotation moves refreshHash to prevHash; presenting prevHash again means the cookie was copied/replayed -> the session is deleted (theft detection).
// A TTL index removes expired sessions; a session id (sid) is also embedded in access tokens so deleting the document ends them at once.
const mongoose = require("mongoose")
const schema = new mongoose.Schema(
  {
    _id: { type: String }, // sid
    userId: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    refreshHash: { type: String, required: true },
    prevHash: { type: String, default: null },
    createdAt: { type: Date, default: Date.now },
    rotatedAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true, index: { expires: 0 } },
    absoluteExpiresAt: { type: Date, required: true },
    ua: { type: String, maxlength: 200 },
  },
  { versionKey: false }
)
module.exports = mongoose.models.Session || mongoose.model("Session", schema)
