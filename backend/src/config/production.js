// Fail-closed configuration checks for NODE_ENV=production (Phase 5D). Returns a list of problems; the entry point refuses to start if any.
const PLACEHOLDERS = new Set(["change-me", "changeme", "secret", "password", "test-secret", "your-secret", "jwt-secret"])

function productionProblems(env = process.env) {
  const problems = []
  const secret = env.JWT_SECRET || ""
  if (secret.length < 32 || PLACEHOLDERS.has(secret.toLowerCase())) {
    problems.push("JWT_SECRET must be a random string of at least 32 characters (e.g. `openssl rand -hex 48`); placeholders are refused")
  }
  if (!env.CLIENT_ORIGIN) problems.push("CLIENT_ORIGIN must be set to the public web origin(s) (it defaults to localhost origins otherwise)")
  else if (env.CLIENT_ORIGIN.split(",").some((o) => o.trim() === "*")) problems.push("CLIENT_ORIGIN must list explicit origins, not *")
  if (!env.GOOGLE_CLIENT_ID) problems.push("GOOGLE_CLIENT_ID is not set: Google sign-in will answer 503 (set it, or accept that nobody can sign in)")
  if (env.GOOGLE_NONCE === "off") problems.push("GOOGLE_NONCE=off is refused in production (the default is `required`: single-use nonce replay protection)")
  if (String(env.COOKIE_SAMESITE).toLowerCase() === "none" && env.TLS_TERMINATED !== "1") problems.push("COOKIE_SAMESITE=none needs HTTPS (set TLS_TERMINATED=1 only when TLS is actually terminated in front of the backend)")
  if (env.LEGACY_TOKENS !== "off") console.warn(JSON.stringify({ level: "warn", msg: "config.legacy_tokens_enabled", note: "pre-Phase-6 7-day tokens are still accepted; set LEGACY_TOKENS=off after the migration window (7 days)" }))
  return problems
}

module.exports = { productionProblems }
