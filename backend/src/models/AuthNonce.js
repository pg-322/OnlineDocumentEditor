// Single-use sign-in nonces (Phase 5D). The _id is SHA-256(nonce): the raw value is never stored. A TTL index removes unused ones.
// Consumption is one atomic findOneAndDelete, so a nonce can be spent exactly once across all backend instances.
const mongoose = require("mongoose")
const schema = new mongoose.Schema({ _id: { type: String }, createdAt: { type: Date, default: Date.now, expires: 600 } }, { versionKey: false })
module.exports = mongoose.models.AuthNonce || mongoose.model("AuthNonce", schema)
