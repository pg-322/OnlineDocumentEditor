// Phase 6: the standalone renderer service and the backend's handling of its (untrusted) responses.
process.env.JWT_SECRET = "test-secret"
process.env.LOG_LEVEL = "silent"
const test = require("node:test")
const assert = require("node:assert/strict")
const http = require("node:http")
const TOKEN = "t".repeat(40)
process.env.RENDERER_TOKEN = TOKEN
process.env.PDF_RENDERER_TOKEN = TOKEN
process.env.RENDERER_MAX_HTML = String(200 * 1024)
const { createServer } = require("../../renderer/server")
const pdfService = require("../src/services/pdfService")
const html = (t) => pdfService.buildHtml({ title: "t", content: { ops: [{ insert: t + "\n" }] } })
const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)))
const post = (port, body, headers = {}) => fetch(`http://127.0.0.1:${port}/render`, { method: "POST", headers: { "Content-Type": "text/html", Authorization: "Bearer " + TOKEN, ...headers }, body })

test("renderer service: contract, authentication and limits", async () => {
  const srv = createServer(); const port = await listen(srv)
  try {
    const ok = await post(port, html("hello renderer"))
    assert.equal(ok.status, 200); assert.match(ok.headers.get("content-type"), /application\/pdf/)
    assert.equal(Buffer.from(await ok.arrayBuffer()).subarray(0, 5).toString(), "%PDF-")
    assert.equal((await post(port, html("x"), { Authorization: "Bearer wrong" })).status, 401)
    assert.equal((await post(port, html("x"), { Authorization: "" })).status, 401)
    assert.equal((await post(port, "{}", { "Content-Type": "application/json" })).status, 415)
    assert.equal((await post(port, "a".repeat(300 * 1024))).status, 413, "oversize input must be refused")
    assert.equal((await fetch(`http://127.0.0.1:${port}/nope`)).status, 404)
    assert.equal((await fetch(`http://127.0.0.1:${port}/render`)).status, 404, "GET /render is not a thing")
    const h = await (await fetch(`http://127.0.0.1:${port}/health`)).json(); assert.equal(h.ok, true)
  } finally { srv.close() }
})

test("renderer service refuses to start without a strong token", () => {
  const { spawnSync } = require("node:child_process")
  const r = spawnSync(process.execPath, ["renderer/server.js"], { cwd: require("node:path").join(__dirname, "../.."), env: { PATH: process.env.PATH, RENDERER_TOKEN: "short" }, encoding: "utf8", timeout: 15000 })
  assert.equal(r.status, 1); assert.match(r.stderr, /RENDERER_TOKEN/)
})

test("backend remote mode renders through the service; a hostile or broken renderer cannot feed the backend garbage", async () => {
  const real = createServer(); const realPort = await listen(real)
  process.env.PDF_RENDERER_URL = `http://127.0.0.1:${realPort}`
  try {
    const buf = await pdfService.renderDocument({ title: "remote", content: { ops: [{ insert: "via service\n" }] } })
    assert.equal(buf.subarray(0, 5).toString(), "%PDF-"); assert.equal(pdfService.isolationMode(), "remote")
    const evil = (handler) => new Promise((r) => { const s = http.createServer(handler); s.listen(0, "127.0.0.1", () => r(s)) })
    const attempt = async (handler) => { const s = await evil(handler); process.env.PDF_RENDERER_URL = `http://127.0.0.1:${s.address().port}`; try { return await pdfService.renderDocument({ title: "t", content: { ops: [{ insert: "x\n" }] } }).then(() => "accepted", (e) => e) } finally { s.close() } }
    const cases = {
      "html instead of pdf (right type)": (q, r) => { r.writeHead(200, { "Content-Type": "application/pdf" }); r.end("<html>not a pdf</html>") },
      "pdf magic but wrong type": (q, r) => { r.writeHead(200, { "Content-Type": "text/html" }); r.end("%PDF-1.4 x") },
      "redirect to an internal address": (q, r) => { r.writeHead(302, { Location: "http://169.254.169.254/" }); r.end() },
      "500": (q, r) => { r.writeHead(500); r.end("stack trace: /secret/path") },
      "oversize": (q, r) => { r.writeHead(200, { "Content-Type": "application/pdf" }); r.end(Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(2 * 1024 * 1024)])) },
    }
    process.env.PDF_MAX_BYTES = String(1024 * 1024)
    for (const [name, h] of Object.entries(cases)) { const out = await attempt(h); assert.notEqual(out, "accepted", name + " was accepted"); assert.ok(out instanceof Error) }
    const busy = await attempt((q, r) => { r.writeHead(503); r.end() }); assert.equal(busy.code, "BUSY", "503 must map to BUSY (-> HTTP 503 to the user)")
    process.env.PDF_RENDERER_URL = "http://127.0.0.1:1"
    await assert.rejects(pdfService.renderDocument({ title: "t", content: { ops: [{ insert: "x\n" }] } }), "renderer down must be an error, not a hang")
    delete process.env.PDF_RENDERER_TOKEN
    process.env.PDF_RENDERER_URL = `http://127.0.0.1:${realPort}`
    await assert.rejects(pdfService.renderDocument({ title: "t", content: { ops: [{ insert: "x\n" }] } }), /PDF_RENDERER_TOKEN/)
  } finally { real.close(); delete process.env.PDF_RENDERER_URL; delete process.env.PDF_MAX_BYTES; process.env.PDF_RENDERER_TOKEN = TOKEN }
})
