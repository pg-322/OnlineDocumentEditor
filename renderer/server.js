// Standalone PDF renderer service (Phase 6). Runs in its OWN container on a network that has no route to the database, Redis, the metadata
// service or the internet (docker-compose.yml: `render` network is `internal: true`; only the backends share it). The container is non-root,
// read-only, capability-free, resource-limited and holds no application secrets: its only secret is the shared bearer token below.
// Contract: POST /render with a complete HTML document (text/html, <= RENDERER_MAX_HTML bytes) -> 200 application/pdf | 4xx/5xx JSON.
// The caller is not trusted blindly either: the HTML is still rendered with JS off, a data:-only request policy and (when allowed) a netns.
const http = require("node:http")
const crypto = require("node:crypto")
const fs = require("node:fs")
const path = require("node:path")
const core = require(fs.existsSync(path.join(__dirname, "pdfRenderCore.js")) ? "./pdfRenderCore" : "../backend/src/services/pdfRenderCore")

const TOKEN = process.env.RENDERER_TOKEN || ""
const MAX_HTML = parseInt(process.env.RENDERER_MAX_HTML, 10) || 12 * 1024 * 1024
const PORT = parseInt(process.env.PORT, 10) || 3100
const safeEq = (a, b) => crypto.timingSafeEqual(crypto.createHash("sha256").update(a).digest(), crypto.createHash("sha256").update(b).digest())
const log = (o) => process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), ...o }) + "\n")
const json = (res, code, body) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(body)) }

function createServer() {
  if (TOKEN.length < 32) { console.error("RENDERER_TOKEN must be set (>= 32 characters)"); process.exit(1) }
  const server = http.createServer(async (req, res) => {
    const url = (req.url || "").split("?")[0]
    if (req.method === "GET" && url === "/health") return json(res, 200, { ok: true, isolation: core.isolationMode() })
    if (req.method !== "POST" || url !== "/render") return json(res, 404, { error: "not found" })
    if (!safeEq(req.headers.authorization || "", "Bearer " + TOKEN)) return json(res, 401, { error: "unauthorized" })
    if (!/^text\/html\b/i.test(req.headers["content-type"] || "")) return json(res, 415, { error: "text/html required" })
    const declared = parseInt(req.headers["content-length"] || "0", 10)
    if (declared > MAX_HTML) return json(res, 413, { error: "too large" })
    const chunks = []; let size = 0, over = false
    req.on("data", (c) => { size += c.length; if (size > MAX_HTML) { over = true; req.destroy() } else chunks.push(c) })
    req.on("error", () => {})
    req.on("end", async () => {
      if (over) return
      const t0 = Date.now()
      try {
        const pdf = await core.renderHtml(Buffer.concat(chunks).toString("utf8"))
        res.writeHead(200, { "Content-Type": "application/pdf", "Content-Length": pdf.length, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" })
        res.end(pdf)
        log({ level: "info", msg: "render.ok", bytesIn: size, bytesOut: pdf.length, ms: Date.now() - t0 })
      } catch (e) {
        if (e && e.code === "BUSY") return json(res, 503, { error: "busy" })
        log({ level: "error", msg: "render.failed", ms: Date.now() - t0, reason: String(e && e.message).slice(0, 200) })
        json(res, 500, { error: "render failed" }) // no internals leak to the caller
      }
    })
  })
  server.requestTimeout = 60000; server.headersTimeout = 10000; server.keepAliveTimeout = 5000
  server.maxHeadersCount = 50
  return server
}

module.exports = { createServer }
if (require.main === module) {
  const server = createServer()
  server.listen(PORT, "0.0.0.0", () => log({ level: "info", msg: "renderer.listening", port: PORT, isolation: core.isolationMode() }))
  const stop = () => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 15000).unref() }
  process.on("SIGTERM", stop); process.on("SIGINT", stop)
}
