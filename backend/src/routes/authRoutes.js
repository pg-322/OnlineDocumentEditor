const express = require("express")
const { OAuth2Client } = require("google-auth-library")
const { requireAuth, verifyToken, sessionState } = require("../middleware/auth")
const sessions = require("../services/sessions")

const User = require("../models/User")
const AuthNonce = require("../models/AuthNonce")
const crypto = require("crypto")

const router = express.Router()

const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID)

const sha = (v) => crypto.createHash("sha256").update(String(v)).digest("hex")
// GOOGLE_NONCE: "optional" (default: a nonce claim, if present, must be a live issued nonce and is consumed; tokens without one are still accepted),
// "required" (replay protection enforced: tokens without a valid single-use nonce are refused) or "off". Set "required" once real Google sign-in
// has been verified end to end in your environment: that verification could not be done here (no credentials).
// Phase 6: the default is "required" when NODE_ENV=production (and "off" is refused there by config/production.js); "optional" elsewhere.
const nonceMode = () => (["required", "off", "optional"].includes(process.env.GOOGLE_NONCE) ? process.env.GOOGLE_NONCE : process.env.NODE_ENV === "production" ? "required" : "optional")

// Issue a single-use nonce for the browser to pass to Google Identity Services (`nonce` in google.accounts.id.initialize).
router.post("/nonce", async (_req, res) => {
  try {
    const nonce = crypto.randomBytes(32).toString("hex")
    await AuthNonce.create({ _id: sha(nonce) })
    res.setHeader("Cache-Control", "no-store")
    res.json({ nonce })
  } catch (e) { res.status(503).json({ message: "Could not issue a sign-in nonce" }) }
})

router.post("/google", async (req, res) => {
  const audience = process.env.GOOGLE_CLIENT_ID
  // Fail closed: google-auth-library SKIPS the audience check when none is given, which would accept a Google ID token
  // minted for ANY application.
  if (!audience) return res.status(503).json({ message: "Google sign-in is not configured" })
  const { idToken } = req.body || {}
  if (!idToken || typeof idToken !== "string") return res.status(400).json({ message: "idToken is required" })

  let payload
  try {
    const ticket = await client.verifyIdToken({ idToken, audience })
    payload = ticket.getPayload()
  } catch (error) {
    console.error("Google auth rejected:", error.message)
    return res.status(401).json({ message: "Invalid Google token" })
  }
  // Replay protection: the ID token must carry a nonce THIS service issued and has not yet seen (atomic, cluster-wide single use).
  const mode = nonceMode()
  if (mode !== "off") {
    const claim = payload && payload.nonce
    if (claim) {
      let spent = null
      try { spent = await AuthNonce.findOneAndDelete({ _id: sha(claim) }) } catch (e) { return res.status(503).json({ message: "Sign-in temporarily unavailable" }) }
      // The TTL index only deletes in a ~60 s background sweep, so age is enforced here too: a nonce older than 10 minutes is dead immediately.
      if (!spent || Date.now() - new Date(spent.createdAt).getTime() > 10 * 60_000) return res.status(401).json({ message: "Sign-in expired or was already used; please try again" })
    } else if (mode === "required") {
      return res.status(401).json({ message: "Sign-in token has no nonce" })
    }
  }
  const { sub: googleId, name, picture } = payload || {}
  const email = payload && typeof payload.email === "string" ? payload.email.toLowerCase() : ""
  if (!googleId || !email) return res.status(401).json({ message: "Google token has no usable identity" })
  if (payload.email_verified !== true) return res.status(401).json({ message: "Google account email is not verified" })

  try {
    let user = await User.findOne({ googleId })
    if (!user) {
      const byEmail = await User.findOne({ email })
      if (byEmail && byEmail.googleId && byEmail.googleId !== googleId) {
        return res.status(409).json({ message: "This email is already linked to a different Google account" })
      }
      if (byEmail) {
        byEmail.googleId = googleId // first Google sign-in for an account that already exists under this (Google-verified) email
        if (!byEmail.name && name) byEmail.name = name
        if (!byEmail.avatar && picture) byEmail.avatar = picture
        await byEmail.save()
        user = byEmail
      } else {
        try {
          user = await User.create({ googleId, email, name, avatar: picture })
        } catch (e) {
          if (e && e.code === 11000) user = await User.findOne({ googleId }) // two first sign-ins raced
          if (!user) throw e
        }
      }
    } else if ((name && name !== user.name) || (picture && picture !== user.avatar)) {
      user.name = name || user.name
      user.avatar = picture || user.avatar
      await user.save()
    }
    const token = await sessions.create(user, req, res)
    res.setHeader("Cache-Control", "no-store")
    res.json({ token, expiresIn: sessions.ACCESS_SECONDS(), user })
  } catch (error) {
    console.error("Google sign-in failed:", error)
    res.status(500).json({ message: "Sign-in failed" })
  }
})

// Refresh: the HttpOnly cookie (never readable by page scripts) is exchanged for a new short-lived access token and ROTATED. CSRF-protected.
// Migration: a browser that still holds a valid pre-Phase-6 token (no cookie yet) may present it once as Bearer to obtain a cookie session.
router.post("/refresh", async (req, res) => {
  res.setHeader("Cache-Control", "no-store")
  if (!sessions.csrfOk(req)) return res.status(403).json({ message: "Forbidden" })
  try {
    if (!sessions.readCookie(req)) {
      const h = req.headers.authorization || "", decoded = h.startsWith("Bearer ") ? verifyToken(h.slice(7)) : null
      if (decoded && decoded.userId && !decoded.sid && process.env.LEGACY_TOKENS !== "off" && (await sessionState(decoded)) === "ok") {
        const user = await User.findById(decoded.userId)
        const token = await sessions.create(user, req, res)
        return res.json({ token, expiresIn: sessions.ACCESS_SECONDS(), user })
      }
      return res.status(401).json({ message: "No session" })
    }
    const r = await sessions.rotate(req, res)
    if (r.error === "race") return res.status(409).json({ message: "Session was just refreshed, retry", retry: true })
    if (r.error) {
      if (r.error === "reuse" && r.userId) { const io = req.app.get("io"); if (io && io.endUserSessions) await io.endUserSessions(r.userId).catch(() => {}) }
      return res.status(401).json({ message: "Session ended, please sign in again" })
    }
    res.json({ token: r.token, expiresIn: sessions.ACCESS_SECONDS(), user: r.user })
  } catch (err) {
    console.error("Refresh failed:", err.message)
    res.status(503).json({ message: "Could not refresh the session" })
  }
})

// Logout ends EVERY session of the account on every backend instance: all refresh sessions are deleted, tokenVersion is bumped (all older
// access JWTs, including pre-Phase-6 ones, are refused by requireAuth and by the socket handshake) and live sockets of the user are closed
// on all instances. Works with a valid access token OR just the cookie (so a user whose access token expired can still sign out).
router.post("/logout", async (req, res) => {
  try {
    if (!sessions.csrfOk(req) && !(req.headers.authorization || "").startsWith("Bearer ")) return res.status(403).json({ message: "Forbidden" })
    const h = req.headers.authorization || "", decoded = h.startsWith("Bearer ") ? verifyToken(h.slice(7)) : null
    let userId = decoded && decoded.userId && (await sessionState(decoded)) === "ok" ? decoded.userId : null
    if (!userId) {
      const raw = sessions.readCookie(req), sid = raw && raw.split(".")[0]
      const s = sid && /^[0-9a-f]{32}$/.test(sid) ? await require("../models/Session").findById(sid) : null
      if (s) userId = String(s.userId)
    }
    sessions.clearCookie(res)
    if (!userId) return res.status(401).json({ message: "Invalid token" })
    const u = await User.findById(userId)
    if (!u) return res.status(401).json({ message: "Invalid token" })
    u.tokenVersion = (u.tokenVersion || 0) + 1
    await u.save()
    await sessions.endAll(u._id)
    const io = req.app.get("io")
    if (io && io.endUserSessions) await io.endUserSessions(String(u._id)).catch(() => {})
    res.json({ message: "Signed out" })
  } catch (err) {
    console.error("Logout failed:", err.message)
    res.status(500).json({ message: "Failed to sign out" })
  }
})

router.googleClient = client

module.exports = router

