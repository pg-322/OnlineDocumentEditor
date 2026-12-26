// PDF render core (Phase 5D, split out in Phase 6): takes a COMPLETE HTML string, returns a PDF Buffer. Used in-process (dev/test, or a host that
// can create a network namespace) and by the standalone renderer service (renderer/server.js) that production deploys in its own container.
// Layers (each independent): container/network (deployment), kernel netns (below, when permitted), browser-process network block, page lockdown.
const puppeteer = require("puppeteer-core")
// OS-level boundary (preferred): Chromium runs inside its own EMPTY network namespace (`unshare -n`: no interfaces, not even a working loopback),
// so no code path in the browser can reach any host, enforced by the kernel rather than by browser flags. Needs CAP_SYS_ADMIN/user namespaces;
// when unavailable (e.g. the Compose container drops all capabilities) it falls back to the in-browser layers below and logs once.
// CDP then runs over stdio pipes (a debugging port would be unreachable across namespaces). PDF_NETNS=off disables, =require refuses to render without it.
const fs = require("fs"), os = require("os"), path = require("path"), { spawnSync } = require("child_process")
let netns // { mode: "netns"|"flags", wrapper?: string }
function isolation() {
  if (netns) return netns
  const want = process.env.PDF_NETNS || "auto"
  if (want !== "off") {
    const ok = process.platform === "linux" && spawnSync("unshare", ["-n", "true"], { stdio: "ignore" }).status === 0
    if (ok) {
      const wrapper = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ode-chrome-")), "chrome-netns.sh")
      fs.writeFileSync(wrapper, `#!/bin/sh\nexec unshare -n -- "$ODE_REAL_CHROME" "$@"\n`, { mode: 0o700 })
      return (netns = { mode: "netns", wrapper })
    }
    if (want === "require") throw new Error("PDF_NETNS=require but a network namespace cannot be created here")
    console.warn(JSON.stringify({ level: "warn", msg: "pdf.netns_unavailable", note: "PDF renderer relies on in-browser network blocking only; use a container egress policy" }))
  }
  return (netns = { mode: "flags" })
}

const CHROME = () => process.env.PUPPETEER_EXECUTABLE_PATH || process.env.CHROME_BIN || "/usr/bin/chromium"

const MAX = () => Math.max(1, parseInt(process.env.PDF_CONCURRENCY, 10) || 2)
const QUEUE = () => Math.max(0, parseInt(process.env.PDF_QUEUE, 10) || 6)
const TIMEOUT_MS = () => parseInt(process.env.PDF_TIMEOUT_MS, 10) || 30000
let running = 0
const waiting = []
let failNext = null
function acquire() {
  if (running < MAX()) { running++; return Promise.resolve() }
  if (waiting.length >= QUEUE()) return Promise.reject(Object.assign(new Error("PDF renderer busy"), { code: "BUSY" }))
  return new Promise((resolve) => waiting.push(resolve))
}
function release() {
  const next = waiting.shift()
  if (next) next() // hand the slot over
  else running--
}

async function renderHtml(html) {
  await acquire()
  let timer, browser
  try {
    if (failNext) { const e = failNext; failNext = null; throw e }
    const work = (async () => {
      const iso = isolation()
      if (iso.mode === "netns") process.env.ODE_REAL_CHROME = CHROME()
      browser = await puppeteer.launch({
        executablePath: iso.mode === "netns" ? iso.wrapper : CHROME(), headless: true, pipe: iso.mode === "netns",
        // --no-sandbox is required for non-root containers without user namespaces; compensated by: JS off, network blocked, escaped input.
        args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--disable-extensions",
          // Process-level network boundary (defence in depth under request interception): every hostname fails to resolve and any IP literal
          // is sent to a closed local proxy port, so even a bug in the page-level filter cannot reach another host.
          "--host-resolver-rules=MAP * ~NOTFOUND", "--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=<-loopback>", "--disable-features=NetworkService,Translate"],
      })
      const page = await browser.newPage()
      await page.setJavaScriptEnabled(false)
      await page.setRequestInterception(true)
      page.on("request", (req) => { const u = req.url(); if (u.startsWith("data:") || u === "about:blank") req.continue(); else req.abort("blockedbyclient") })
      await page.setContent(html, { waitUntil: "load" })
      const pdf = await page.pdf({ format: "A4", printBackground: true, margin: { top: "18mm", bottom: "18mm", left: "16mm", right: "16mm" } })
      return Buffer.from(pdf)
    })()
    work.catch(() => {}) // a late failure after a timeout must not become an unhandled rejection
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("PDF render timed out")), TIMEOUT_MS()) })
    return await Promise.race([work, timeout])
  } finally {
    clearTimeout(timer)
    if (browser) { try { await browser.close() } catch (_) { try { browser.process()?.kill("SIGKILL") } catch (_) {} } } // also kills a render that timed out
    release()
  }
}


module.exports = { renderHtml, isolationMode: () => isolation().mode, _failNextForTests: (e) => { failNext = e } }
