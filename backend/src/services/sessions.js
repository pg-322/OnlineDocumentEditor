// Session management (Phase 6): short-lived access JWT (kept in page memory by the SPA) + rotating refresh token in an HttpOnly cookie.
const crypto = require("crypto")
const jwt = require("jsonwebtoken")
const Session = require("../models/Session")
const User = require("../models/User")
const { allowedOrigins } = require("../config/origins")

const num = (n, d) => { const v = Number(process.env[n]); return Number.isFinite(v) && v > 0 ? v : d }
const ACCESS_SECONDS = () => num("ACCESS_TOKEN_SECONDS", 15 * 60)
const IDLE_MS = () => num("SESSION_IDLE_DAYS", 7) * 86400_000
const ABS_MS = () => num("SESSION_ABSOLUTE_DAYS", 30) * 86400_000
const prod = () => process.env.NODE_ENV === "production"
const sha = (v) => crypto.createHash("sha256").update(String(v)).digest("hex")
const COOKIE = () => (prod() || process.env.COOKIE_SECURE === "1" ? "__Secure-ode_rt" : "ode_rt")
const sameSite = () => (["strict", "lax", "none"].includes(String(process.env.COOKIE_SAMESITE).toLowerCase()) ? String(process.env.COOKIE_SAMESITE).toLowerCase() : "lax")
const secure = () => prod() || process.env.COOKIE_SECURE === "1" || sameSite() === "none"

function issueAccess(user, sid) {
  return jwt.sign({ userId: user._id, email: user.email, tv: user.tokenVersion || 0, ...(sid ? { sid } : {}) }, process.env.JWT_SECRET, { algorithm: "HS256", expiresIn: ACCESS_SECONDS() })
}

function cookieHeader(value, maxAgeMs) {
  const p = [`${COOKIE()}=${value}`, "Path=/auth", "HttpOnly", `SameSite=${sameSite()[0].toUpperCase()}${sameSite().slice(1)}`, `Max-Age=${Math.floor(maxAgeMs / 1000)}`]
  if (secure()) p.push("Secure")
  return p.join("; ")
}
const clearCookie = (res) => res.append("Set-Cookie", cookieHeader("", 0).replace(/^([^=]+)=;/, "$1=;") + "; Expires=Thu, 01 Jan 1970 00:00:00 GMT")

function readCookie(req) {
  const raw = req.headers.cookie || ""
  for (const part of raw.split(";")) { const i = part.indexOf("="); if (i > 0 && part.slice(0, i).trim() === COOKIE()) return part.slice(i + 1).trim() }
  return null
}

/** Start a session; sets the cookie and returns the access token. */
async function create(user, req, res) {
  const sid = crypto.randomBytes(16).toString("hex"), secret = crypto.randomBytes(32).toString("hex"), now = Date.now()
  await Session.create({ _id: sid, userId: user._id, refreshHash: sha(secret), expiresAt: new Date(now + IDLE_MS()), absoluteExpiresAt: new Date(now + ABS_MS()), ua: String(req.get("user-agent") || "").slice(0, 200) })
  res.append("Set-Cookie", cookieHeader(`${sid}.${secret}`, IDLE_MS()))
  return issueAccess(user, sid)
}

/**
 * Rotate the refresh token. Returns { user, token } or { error }. Replay of an already-rotated secret deletes the session (theft detection).
 * The check-and-rotate is one atomic findOneAndUpdate on the current hash, so two concurrent refreshes cannot both succeed.
 */
async function rotate(req, res) {
  const raw = readCookie(req); if (!raw) return { error: "no_session" }
  const [sid, secret] = raw.split("."); if (!sid || !secret || !/^[0-9a-f]{32}$/.test(sid)) return { error: "invalid" }
  const now = new Date(), next = crypto.randomBytes(32).toString("hex")
  const idle = new Date(Math.min(now.getTime() + IDLE_MS(), Number.MAX_SAFE_INTEGER))
  const s = await Session.findOneAndUpdate({ _id: sid, refreshHash: sha(secret), expiresAt: { $gt: now }, absoluteExpiresAt: { $gt: now } },
    [{ $set: { prevHash: "$refreshHash", refreshHash: sha(next), rotatedAt: now, expiresAt: { $min: [idle, "$absoluteExpiresAt"] } } }], { new: true, updatePipeline: true })
  if (!s) {
    // The just-rotated secret arriving again within a few seconds is almost always two tabs refreshing at once (they share one cookie jar):
    // answer "retry" (the browser now holds the new cookie) instead of revoking. Later replays mean the cookie was copied: revoke.
    const raced = await Session.exists({ _id: sid, prevHash: sha(secret), rotatedAt: { $gt: new Date(now.getTime() - num("REFRESH_GRACE_MS", 10_000)) } })
    if (raced) return { error: "race" }
    const reuse = await Session.findOneAndDelete({ _id: sid, prevHash: sha(secret) }) // an old secret came back: assume theft
    clearCookie(res)
    return { error: reuse ? "reuse" : "invalid", userId: reuse && String(reuse.userId) }
  }
  const user = await User.findById(s.userId)
  if (!user) { await Session.deleteOne({ _id: sid }); clearCookie(res); return { error: "invalid" } }
  res.append("Set-Cookie", cookieHeader(`${sid}.${next}`, Math.max(1000, s.expiresAt.getTime() - now.getTime())))
  return { user, token: issueAccess(user, sid) }
}

const endAll = (userId) => Session.deleteMany({ userId })

/** CSRF defence for cookie-authenticated endpoints: a custom header (forces a CORS preflight, which only allowed origins pass) AND an allowed Origin when one is sent. */
function csrfOk(req) {
  if (req.get("x-ode-csrf") !== "1") return false
  const origin = req.get("origin")
  if (origin && !allowedOrigins().includes(origin)) return false
  return true
}

module.exports = { create, rotate, endAll, issueAccess, readCookie, clearCookie, csrfOk, ACCESS_SECONDS, cookieName: COOKIE }
