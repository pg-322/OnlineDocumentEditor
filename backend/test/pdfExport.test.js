// Phase 5C PDF export: asserts on the CONTENT of the generated PDF (pdftotext / pdfinfo / pdfimages), not on HTTP status.
process.env.JWT_SECRET = "test-secret"
process.env.CLIENT_ORIGIN = "http://localhost:3001"
process.env.LOG_LEVEL = "silent"
process.env.COLLAB_MATERIALIZE_MS = "600000"
const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { execFileSync, spawnSync } = require("node:child_process")
const { createStore, install, oid } = require("./helpers/fakeModels")
const store = createStore()
install(store)
const { createHttpServer } = require("../src/server")
const collab = require("../src/services/collabService")
const { makeCaller } = require("./helpers/harness")

const have = (bin) => spawnSync("which", [bin]).status === 0
if (!have("pdftotext") || !have("pdfinfo") || !have("pdfimages")) {
  test("pdf export content", { skip: "SKIPPED: needs poppler-utils (pdftotext, pdfinfo, pdfimages)" }, () => {})
  return
}

let srv, port
// PDF_TEST_REMOTE=1 runs this WHOLE file through the standalone renderer service (HTTP, bearer token, response validation) instead of in-process.
let rendererSrv
if (process.env.PDF_TEST_REMOTE) {
  test.before(async () => {
    process.env.RENDERER_TOKEN = process.env.PDF_RENDERER_TOKEN = "r".repeat(40)
    rendererSrv = require("../../renderer/server").createServer()
    await new Promise((r) => rendererSrv.listen(0, "127.0.0.1", r))
    process.env.PDF_RENDERER_URL = `http://127.0.0.1:${rendererSrv.address().port}`
  })
  test.after(() => { rendererSrv && rendererSrv.close(); delete process.env.PDF_RENDERER_URL })
}
const call = makeCaller(() => `http://127.0.0.1:${port}`)
const user = (name) => { const u = { _id: oid(), email: `${name}@x.test`, name }; store.db.users.push(u); return u }
const owner = user("owner"), viewer = user("viewer"), stranger = user("stranger")
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ode-pdf-"))
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAIAAADZF8uwAAAAE0lEQVR4nGM4ISdHEDGMKhqMigA8TZJBDwvBggAAAABJRU5ErkJggg=="

async function make(title, ops, collaborators = []) {
  return store.Document.create({ title, owner: owner._id, content: { ops }, collaborators })
}
async function pdf(doc, who = owner) {
  const r = await call("GET", `/export/${doc._id}/pdf`, { user: who })
  const buf = Buffer.from(await r.arrayBuffer())
  return { status: r.status, type: r.headers.get("content-type"), buf }
}
function inspect(buf, name = "x") {
  const f = path.join(tmp, name + ".pdf"); fs.writeFileSync(f, buf)
  const info = execFileSync("pdfinfo", [f]).toString()
  const text = execFileSync("pdftotext", ["-layout", f, "-"]).toString()
  const images = execFileSync("pdfimages", ["-list", f]).toString().split("\n").slice(2).filter(Boolean).length
  return { pages: +info.match(/Pages:\s+(\d+)/)[1], text, images, flat: text.replace(/\s+/g, " ") }
}

test.before(async () => {
  srv = createHttpServer({ limits: { global: { limit: 1e6 }, export: { limit: 1e6 }, write: { limit: 1e6 }, share: { limit: 1e6 }, create: { limit: 1e6 } } })
  await new Promise((r) => srv.server.listen(0, r))
  port = srv.server.address().port
})
test.after(async () => { await srv.io.close(); collab._resetForTests(); fs.rmSync(tmp, { recursive: true, force: true }) })

test("formatting survives: headings, inline styles, links, nested + ordered + task lists, quote, code, image, unsupported embeds are named not dropped", async () => {
  const doc = await make("Formatted <report>", [
    { insert: "Main heading" }, { insert: "\n", attributes: { header: 1 } },
    { insert: "Bold " , attributes: { bold: true } }, { insert: "italic ", attributes: { italic: true } }, { insert: "red text", attributes: { color: "#ff0000" } },
    { insert: " see " }, { insert: "the site", attributes: { link: "https://example.com/x" } }, { insert: "\n" },
    { insert: "Top level A" }, { insert: "\n", attributes: { list: "bullet" } },
    { insert: "Nested child A1" }, { insert: "\n", attributes: { list: "bullet", indent: 1 } },
    { insert: "Nested grandchild A1a" }, { insert: "\n", attributes: { list: "bullet", indent: 2 } },
    { insert: "Step one" }, { insert: "\n", attributes: { list: "ordered" } },
    { insert: "Step two" }, { insert: "\n", attributes: { list: "ordered" } },
    { insert: "Done task" }, { insert: "\n", attributes: { list: "checked" } },
    { insert: "Open task" }, { insert: "\n", attributes: { list: "unchecked" } },
    { insert: "A wise quote" }, { insert: "\n", attributes: { blockquote: true } },
    { insert: "const answer = 42" }, { insert: "\n", attributes: { "code-block": true } },
    { insert: { image: PNG } }, { insert: "\n" },
    { insert: { video: "https://example.com/video.mp4" } }, { insert: "\n" },
    { insert: { formula: "e=mc^2" } }, { insert: "\n" },
    { insert: "Final line\n" },
  ])
  const r = await pdf(doc)
  assert.equal(r.status, 200); assert.equal(r.type, "application/pdf"); assert.equal(r.buf.subarray(0, 5).toString(), "%PDF-")
  const p = inspect(r.buf, "fmt")
  const missing = []
  for (const s of ["Formatted <report>", "Main heading", "Bold italic red text", "the site", "Top level A", "Nested child A1", "Nested grandchild A1a", "Step one", "Step two", "A wise quote", "const answer = 42", "Final line", "https://example.com/video.mp4", "e=mc^2"]) if (!p.flat.includes(s)) missing.push(s)
  assert.deepEqual(missing, [], "text missing from the PDF:\n" + p.text)
  assert.equal(p.images, 1, "the embedded image must be present as an image in the PDF")
  // ordered list numbering and task state are visible
  assert.match(p.flat, /1\.\s*Step one/); assert.match(p.flat, /2\.\s*Step two/)
  assert.match(p.flat, /☑\s*Done task|\[x\]\s*Done task/); assert.match(p.flat, /☐\s*Open task|\[ \]\s*Open task/)
  // nesting is visible as increasing indentation in the laid-out text
  const col = (s) => p.text.split("\n").find((l) => l.includes(s)).search(/\S/)
  assert.ok(col("Nested child A1") > col("Top level A") && col("Nested grandchild A1a") > col("Nested child A1"), "list indentation lost")
})

test("a long document paginates without losing or clipping content", async () => {
  const ops = []
  for (let i = 1; i <= 400; i++) ops.push({ insert: `Paragraph ${i} ` + "lorem ipsum dolor sit amet ".repeat(8) + `END${i}` }, { insert: "\n" })
  ops.push({ insert: "A very long unbroken token: " + "X".repeat(300) + "\n" })
  ops.push({ insert: { image: PNG } }, { insert: "\n" }, { insert: "Last paragraph LASTMARK\n" })
  const doc = await make("Long", ops)
  const r = await pdf(doc); assert.equal(r.status, 200)
  const p = inspect(r.buf, "long")
  assert.ok(p.pages >= 8, `expected a multi-page PDF, got ${p.pages}`)
  const missing = []
  for (let i = 1; i <= 400; i++) if (!p.flat.includes(`END${i}`)) missing.push(i)
  assert.deepEqual(missing, [], "paragraphs missing from the PDF")
  assert.ok(p.flat.includes("LASTMARK"))
  assert.ok(p.flat.replace(/\s/g, "").includes("X".repeat(300)), "a long unbroken token was clipped at the page edge")
})

test("an empty document exports a valid PDF that says so; a title-only doc keeps its title", async () => {
  const empty = await make("Empty one", [{ insert: "\n" }])
  const r = await pdf(empty); assert.equal(r.status, 200)
  const p = inspect(r.buf, "empty")
  assert.equal(p.pages, 1); assert.ok(p.flat.includes("Empty one")); assert.match(p.flat, /This document is empty/i)
  const none = await store.Document.create({ title: "No content at all", owner: owner._id })
  const r2 = await pdf(none); assert.equal(r2.status, 200); assert.ok(inspect(r2.buf, "none").flat.includes("No content at all"))
})

test("permissions: stranger and anonymous are refused, a viewer may export, nothing is generated for the refused", async () => {
  const doc = await make("Secret plan", [{ insert: "TOP-SECRET-CONTENT\n" }], [{ userId: viewer._id, role: "viewer" }])
  const s = await pdf(doc, stranger); assert.equal(s.status, 404); assert.ok(!s.buf.toString().includes("TOP-SECRET"))
  const anon = await call("GET", `/export/${doc._id}/pdf`); assert.equal(anon.status, 401)
  const v = await pdf(doc, viewer); assert.equal(v.status, 200); assert.ok(inspect(v.buf, "perm").flat.includes("TOP-SECRET-CONTENT"))
  const bad = await call("GET", `/export/not-an-id/pdf`, { user: owner }); assert.ok([400, 404].includes(bad.status))
})

test("export failure is a clean JSON error, concurrent exports are bounded, and the service recovers", async () => {
  const pdfService = require("../src/services/pdfService")
  const doc = await make("Fail me", [{ insert: "x\n" }])
  pdfService._failNextForTests(new Error("renderer crashed"))
  const r = await call("GET", `/export/${doc._id}/pdf`, { user: owner })
  assert.equal(r.status, 500); assert.deepEqual(await r.json(), { error: "Failed to generate PDF" })
  assert.equal((await pdf(doc)).status, 200, "service must recover after a failure")
  const many = await Promise.all(Array.from({ length: 14 }, () => call("GET", `/export/${doc._id}/pdf`, { user: owner })))
  const codes = many.map((x) => x.status)
  assert.ok(codes.every((c) => c === 200 || c === 503), "unexpected statuses " + codes)
  assert.ok(codes.filter((c) => c === 200).length >= 3, "bounded concurrency must still serve requests")
})

test("SECURITY (5D): document content cannot make the renderer fetch URLs (SSRF); remote images are named, script never runs", async () => {
  const http = require("node:http")
  const hits = []
  const probe = http.createServer((req, res) => { hits.push(req.url); res.writeHead(200, { "content-type": "image/png" }); res.end(Buffer.from(PNG.split(",")[1], "base64")) })
  await new Promise((r) => probe.listen(0, "127.0.0.1", r))
  const url = `http://127.0.0.1:${probe.address().port}/internal-secret.png`
  try {
    const doc = await make("ssrf", [
      { insert: "before\n" }, { insert: { image: url } }, { insert: "\n" },
      { insert: { image: `https://127.0.0.1:${probe.address().port}/tls.png` } }, { insert: "\n" },
      { insert: "after\n" },
    ])
    const r = await pdf(doc)
    assert.equal(r.status, 200)
    await new Promise((r) => setTimeout(r, 500))
    assert.deepEqual(hits, [], "the PDF renderer contacted an internal URL taken from document content: " + hits)
    const p = inspect(r.buf, "ssrf")
    assert.ok(p.flat.includes("[image: " + url + "]"), "the remote image must be named in the PDF, got:\n" + p.text)
    assert.equal(p.images, 0)
  } finally { probe.close() }
})

test("SECURITY (5D): hostile documents (file://, metadata IP, css injection, markup/script text, links, malformed ops) never reach the network or run code, and export still works", async () => {
  const http = require("node:http")
  const hits = []
  const probe = http.createServer((req, res) => { hits.push(req.url); res.end("x") })
  await new Promise((r) => probe.listen(0, "127.0.0.1", r))
  const P = `http://127.0.0.1:${probe.address().port}`
  try {
    const doc = await make("hostile", [
      { insert: { image: "file:///etc/passwd" } }, { insert: "\n" },
      { insert: { image: "http://169.254.169.254/latest/meta-data/" } }, { insert: "\n" },
      { insert: { image: "//localhost/x.png" } }, { insert: "\n" },
      { insert: { image: "javascript:fetch('" + P + "/js')" } }, { insert: "\n" },
      { insert: "css", attributes: { color: `red;background:url(${P}/css)`, background: `url(${P}/bg)` } }, { insert: "\n" },
      { insert: `<script>fetch("${P}/script")</script><img src=x onerror="fetch('${P}/onerror')"><iframe src="${P}/frame"></iframe>`, attributes: { bold: true } }, { insert: "\n" },
      { insert: "link", attributes: { link: `${P}/link` } }, { insert: "\n" },
      { insert: { video: P + "/video.mp4" } }, { insert: { formula: `x"><img src=${P}/formula>` } }, { insert: "\n" },
      { insert: "still here\n" },
    ])
    const r = await pdf(doc)
    assert.equal(r.status, 200)
    await new Promise((r) => setTimeout(r, 800))
    assert.deepEqual(hits, [], "renderer contacted: " + hits)
    const p = inspect(r.buf, "hostile")
    assert.ok(p.flat.includes("still here"))
    assert.ok(p.flat.includes("<script>"), "markup must appear as inert text")
    // malformed content must fail cleanly (JSON error / valid empty-ish PDF), never hang or crash the process
    const bad = await make("malformed", [{ insert: null }, { insert: { image: 5 } }, { nope: 1 }, { insert: "ok\n" }])
    const rb = await pdf(bad)
    assert.ok([200, 500].includes(rb.status), "malformed document status " + rb.status)
  } finally { probe.close() }
})

test("SECURITY (5D): when the kernel allows it, Chromium runs in an EMPTY network namespace (OS-level boundary) and legitimate documents still export", async () => {
  const svc = require("../src/services/pdfService")
  const can = require("node:child_process").spawnSync("unshare", ["-n", "true"], { stdio: "ignore" }).status === 0
  if (!can) return // reported below by the test name only if it ran; the flag layers are still covered by the tests above
  if (process.env.PDF_TEST_REMOTE) return // remote mode: isolation is the renderer container's job
  assert.equal(svc.isolationMode(), "netns", "unshare works on this host but the renderer did not use it")
  const doc = await make("netns", [{ insert: "Heading", attributes: {} }, { insert: "\n", attributes: { header: 1 } }, { insert: { image: PNG } }, { insert: "\n" }, { insert: "legit text\n" }])
  const r = await pdf(doc); assert.equal(r.status, 200)
  const p = inspect(r.buf, "netns"); assert.ok(p.flat.includes("legit text")); assert.equal(p.images, 1)
})
