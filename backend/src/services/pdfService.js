// PDF rendering: Quill delta -> HTML (here) -> PDF (pdfRenderCore in-process, or the isolated renderer service when PDF_RENDERER_URL is set).
// Phase 6: in production the backend image contains NO browser; it sends only the generated HTML to a renderer container that has no network
// route to anything (see docker-compose.yml, RUNBOOKS 11) and validates what comes back (status, content type, %PDF- magic, size cap).
const { deltaToHtml, toLines, escapeHtml } = require("./deltaConverters")
let _core
const coreMod = () => (_core ||= require("./pdfRenderCore")) // lazy: remote-renderer deployments never load puppeteer/a browser

const CSS = `
  @page { size: A4; }
  html,body{margin:0;padding:0}
  body{font-family:-apple-system,"Helvetica Neue",Arial,sans-serif;font-size:11.5pt;line-height:1.5;color:#111;overflow-wrap:anywhere;word-break:break-word}
  h1,h2,h3,h4,h5,h6{page-break-after:avoid;break-after:avoid;line-height:1.25}
  h1.doc-title{font-size:20pt;margin:0 0 14px}
  p{margin:0 0 .6em;orphans:3;widows:3}
  img{max-width:100%;max-height:230mm;height:auto;page-break-inside:avoid;break-inside:avoid;display:block;margin:.4em 0}
  blockquote{border-left:3px solid #bbb;margin:.6em 0;padding-left:12px;color:#444;page-break-inside:avoid;break-inside:avoid}
  pre{background:#f4f4f5;padding:10px;border-radius:6px;white-space:pre-wrap;overflow-wrap:anywhere;font-size:10pt;page-break-inside:auto}
  code{font-family:Menlo,Consolas,monospace}
  ul,ol{margin:.3em 0;padding-left:1.6em} li{margin:.15em 0} li.task{list-style:none;margin-left:-1.2em}
  .embed{display:inline-block;border:1px dashed #999;padding:1px 6px;border-radius:4px;color:#555;font-size:10pt}
  .empty{color:#777;font-style:italic}
`

function hasContent(delta) {
  return toLines(delta).some((l) => l.runs.some((r) => r.image || r.embed || (r.text && r.text.trim())))
}

function buildHtml(doc) {
  const body = hasContent(doc.content) ? deltaToHtml(doc.content) : '<p class="empty">This document is empty.</p>'
  // Remote images are never fetched by the renderer (SSRF); they are named instead. Quill stores pasted images as data: URIs, which still render.
  const safe = body.replace(/<img src="(https?:[^"]*)" alt="" \/>/gi, (_, u) => `<span class="embed">[image: ${u}]</span>`)
  return `<!doctype html><html><head><meta charset="utf-8" /><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'" /><style>${CSS}</style></head><body><h1 class="doc-title">${escapeHtml(doc.title || "Untitled document")}</h1>${safe}</body></html>`
}


const RENDERER_URL = () => process.env.PDF_RENDERER_URL || ""
const MAX_PDF = () => parseInt(process.env.PDF_MAX_BYTES, 10) || 50 * 1024 * 1024
let remoteFail = null

// Remote mode: POST the HTML to the renderer service. The response is UNTRUSTED input: status, type, magic and size are checked.
async function renderRemote(html) {
  if (remoteFail) { const e = remoteFail; remoteFail = null; throw e }
  const token = process.env.PDF_RENDERER_TOKEN
  if (!token) throw new Error("PDF_RENDERER_URL is set but PDF_RENDERER_TOKEN is not")
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), (parseInt(process.env.PDF_TIMEOUT_MS, 10) || 30000) + 5000)
  try {
    let res
    try { res = await fetch(RENDERER_URL().replace(/\/$/, "") + "/render", { method: "POST", headers: { "Content-Type": "text/html; charset=utf-8", Authorization: "Bearer " + token }, body: html, signal: ac.signal, redirect: "error" }) }
    catch (e) { throw Object.assign(new Error("PDF renderer unreachable: " + ((e && e.cause && e.cause.code) || (e && e.name) || "error")), { code: "UNAVAILABLE" }) }
    if (res.status === 502 || res.status === 504) throw Object.assign(new Error("PDF renderer unavailable (" + res.status + ")"), { code: "UNAVAILABLE" })
    if (res.status === 503) throw Object.assign(new Error("PDF renderer busy"), { code: "BUSY" })
    if (res.status !== 200) throw new Error("PDF renderer answered " + res.status)
    if (!/^application\/pdf\b/.test(res.headers.get("content-type") || "")) throw new Error("PDF renderer returned an unexpected content type")
    const declared = parseInt(res.headers.get("content-length") || "0", 10)
    if (declared > MAX_PDF()) throw new Error("PDF renderer response too large")
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > MAX_PDF()) throw new Error("PDF renderer response too large")
    if (buf.subarray(0, 5).toString("latin1") !== "%PDF-") throw new Error("PDF renderer returned something that is not a PDF")
    return buf
  } finally { clearTimeout(timer) }
}

const renderHtml = (html) => (RENDERER_URL() ? renderRemote(html) : coreMod().renderHtml(html))
const renderDocument = (doc) => renderHtml(buildHtml(doc))
module.exports = {
  renderDocument, buildHtml, isolationMode: () => (RENDERER_URL() ? "remote" : coreMod().isolationMode()),
  _failNextForTests: (e) => { if (RENDERER_URL()) remoteFail = e; else coreMod()._failNextForTests(e) },
}
