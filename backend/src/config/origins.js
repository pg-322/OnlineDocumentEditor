/**
 * Allowed browser origins for REST CORS and socket.io CORS.
 * CLIENT_ORIGIN accepts a comma-separated list. SOCKET_URL is honoured as a
 * legacy fallback (it was used for this purpose in earlier versions).
 */
function allowedOrigins() {
  const raw =
    process.env.CLIENT_ORIGIN ||
    process.env.SOCKET_URL ||
    "http://localhost:3001,http://localhost:3000"
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
}

module.exports = { allowedOrigins }
