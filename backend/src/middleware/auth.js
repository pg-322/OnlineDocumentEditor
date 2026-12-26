const jwt = require("jsonwebtoken")
const User = require("../models/User")
const Session = require("../models/Session")

/** Verify a JWT and return its payload, or null when invalid/missing. */
function verifyToken(token) {
  if (!token || !process.env.JWT_SECRET) return null
  try {
    return jwt.verify(token, process.env.JWT_SECRET, { algorithms: ["HS256"] })
  } catch {
    return null
  }
}

function tokenFromHeader(req) {
  const header = req.headers.authorization || ""
  return header.startsWith("Bearer ") ? header.slice(7) : null
}

/**
 * Is this (already signature-verified) token still a live session? The account must exist and the token must carry the account's
 * current tokenVersion (logout increments it). Tokens issued before tokenVersion existed count as version 0.
 * Returns "ok" | "gone" | "ended".
 */
async function sessionState(decoded) {
  const [u, live] = await Promise.all([
    User.findById(decoded.userId).select("tokenVersion"),
    decoded.sid ? Session.exists({ _id: decoded.sid, userId: decoded.userId }) : Promise.resolve(true), // deleted session (logout / refresh-token reuse) ends its access tokens at once
  ])
  if (!u) return "gone"
  if (!live) return "ended"
  if (!decoded.sid && process.env.LEGACY_TOKENS === "off") return "ended" // pre-Phase-6 7-day tokens, accepted only during the migration window
  return (decoded.tv || 0) === (u.tokenVersion || 0) ? "ok" : "ended"
}

/** Express middleware: requires a valid, un-revoked Bearer token, sets req.user. */
async function requireAuth(req, res, next) {
  const token = tokenFromHeader(req)
  if (!token) return res.status(401).json({ message: "No token provided" })

  const decoded = verifyToken(token)
  if (!decoded || !decoded.userId) {
    return res.status(401).json({ message: "Invalid token" })
  }
  try {
    const state = await sessionState(decoded)
    if (state !== "ok") return res.status(401).json({ message: state === "ended" ? "Session ended, please sign in again" : "Invalid token" })
  } catch (err) {
    console.error("Session check failed:", err.message)
    return res.status(503).json({ message: "Could not verify session" }) // fail closed
  }
  req.user = decoded
  next()
}

module.exports = { requireAuth, verifyToken, sessionState }
