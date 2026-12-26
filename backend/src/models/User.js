const mongoose = require("mongoose")

const UserSchema = new mongoose.Schema(
  {
    googleId: {
      type: String,
      unique: true,
      index: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      index: true,
    },
    name: String,
    avatar: String,
    // Bumped on logout: every JWT carries the value it was issued under, so one increment ends all sessions on every instance.
    tokenVersion: { type: Number, default: 0 },
  },
  { timestamps: true }
)

module.exports = mongoose.model("User", UserSchema)

