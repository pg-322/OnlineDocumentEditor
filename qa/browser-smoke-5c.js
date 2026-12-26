// Phase 5C browser smoke (F1 relay recovery + sign-out): TWO real backend instances (separate processes) behind two copies of the SPA,
// one real MongoDB and one real Redis. Browser A talks to instance 0, browser B to instance 1.
//   NODE_PATH=$(npm root -g) MONGOD_BIN=/path/to/mongod node qa/browser-smoke-cluster.js
// It builds the SPA twice (API base differs per build) unless build-cluster-0/1 already exist (FORCE_BUILD=1 rebuilds).
process.env.JWT_SECRET = "cluster-test-secret"
const { chromium } = require("playwright")
const fs = require("fs")
const path = require("path")
const http = require("http")
const { execSync } = require("child_process")
const { Cluster, sleep } = require("../backend/test/helpers/cluster")

const SH = (process.env.SHOTS_DIR || require("os").tmpdir()) + "/"
const FRONT = path.join(__dirname, "../frontend")
const PORTS = { api: [3100, 3110], spa: [3101, 3111] }
const results = []
const check = (name, ok, extra = "") => { results.push([ok ? "PASS" : "FAIL", name]); console.log(ok ? "PASS" : "FAIL", name, extra) }

function build(i) {
  const dir = `build-cluster-${i}`
  if (fs.existsSync(path.join(FRONT, dir, "index.html")) && !process.env.FORCE_BUILD) return dir
  console.log("building SPA for instance", i)
  execSync("npm run build", {
    cwd: FRONT,
    stdio: "ignore",
    env: { ...process.env, CI: "true", BUILD_PATH: dir, REACT_APP_API_BASE_URL: `http://localhost:${PORTS.api[i]}`, REACT_APP_SOCKET_URL: `http://localhost:${PORTS.api[i]}` },
  })
  return dir
}
function serve(dir, port) {
  const root = path.join(FRONT, dir)
  const types = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".svg": "image/svg+xml", ".json": "application/json", ".png": "image/png" }
  return http.createServer((req, res) => {
    let f = path.join(root, decodeURIComponent(req.url.split("?")[0]))
    if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(root, "index.html")
    res.setHeader("Content-Type", types[path.extname(f)] || "application/octet-stream")
    res.end(fs.readFileSync(f))
  }).listen(port)
}

const text = (page) => page.innerText(".ql-editor")
const until = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return true } catch { /* retry */ } await sleep(60) } return false }
const waitSaved = (page, ms = 25000) => page.waitForFunction(() => [...document.querySelectorAll("[role=status]")].some((e) => /^\s*Saved/.test(e.innerText)), null, { timeout: ms })
const editable = (page) => page.getAttribute(".ql-editor", "contenteditable").then((v) => v === "true")

;(async () => {
  const servers = [serve(build(0), PORTS.spa[0]), serve(build(1), PORTS.spa[1])]
  const cl = new Cluster()
  let browser
  try {
    await cl.startMongo(); await cl.startRedis(); await cl.connectModels()
    for (const i of [0, 1]) cl.instances[i] = { port: PORTS.api[i] }
    const origins = PORTS.spa.map((p) => `http://localhost:${p}`).join(",")
    for (const i of [0, 1]) await cl.startInstance(i, { CLIENT_ORIGIN: origins, COLLAB_MATERIALIZE_MS: "300" })
    const ada = await cl.newUser("Ada"), grace = await cl.newUser("Grace")
    const doc = await cl.M.Document.create({ title: "5C spec", owner: ada._id, content: { ops: [{ insert: "Overview" }, { insert: "\n", attributes: { header: 1 } }, { insert: "Body text.\n" }] }, collaborators: [{ userId: grace._id, role: "editor" }] })
    const id = String(doc._id)
    browser = await chromium.launch()
    const open = async (user, i, tokenOverride) => {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
      await ctx.addInitScript(([t, u]) => localStorage.setItem("ode_auth", JSON.stringify({ token: t, user: u })), [tokenOverride || cl.token(user), { _id: String(user._id), name: user.name, email: user.email }])
      const page = await ctx.newPage()
      page.errors = []; page.on("pageerror", (e) => page.errors.push(String(e)))
      await page.goto(`http://localhost:${PORTS.spa[i]}/documents/${id}`)
      await page.waitForSelector(".ql-editor")
      await page.waitForFunction(() => document.querySelector(".ql-editor")?.innerText.includes("Overview"), null, { timeout: 15000 })
      await waitSaved(page)
      return { ctx, page }
    }

    // F1: a relay is lost because instance 1's Redis subscriber is down; the REAL product client in browser B must catch up on its own.
    const A = await open(ada, 0), B = await open(grace, 1)
    check("both browsers connected (different instances)", (await editable(A.page)) && (await editable(B.page)))
    const { createClient } = require("../backend/node_modules/redis")
    const admin = createClient({ url: cl.redisUrl }); admin.on("error", () => {}); await admin.connect()
    process.kill(cl.instances[1].child.pid, "SIGSTOP")
    try {
      await admin.sendCommand(["CLIENT", "KILL", "TYPE", "pubsub"])
      await A.page.click(".ql-editor"); await A.page.keyboard.press("Control+End"); await A.page.keyboard.type(" MISSED-RELAY")
      await waitSaved(A.page)
      await sleep(800)
      check("B has NOT received it yet (relay really lost while instance 1 was frozen)", !(await text(B.page)).includes("MISSED-RELAY"))
    } finally { process.kill(cl.instances[1].child.pid, "SIGCONT") }
    const caught = await until(async () => (await text(B.page)).includes("MISSED-RELAY"), 15000)
    check("F1: browser B catches up after the instance recovers, without a reload", caught, caught ? "" : JSON.stringify(await text(B.page)))
    check("no duplicate after catch-up", ((await text(B.page)).match(/MISSED-RELAY/g) || []).length === 1)
    check("browsers identical", (await text(A.page)) === (await text(B.page)))
    await B.page.click(".ql-editor"); await B.page.keyboard.press("Control+End"); await B.page.keyboard.type(" B-AFTER")
    check("relay path healthy again (B -> A)", await until(async () => (await text(A.page)).includes("B-AFTER"), 10000))
    await admin.disconnect()

    // 5D: PDF export through the real UI (menu -> download), asserting on the PDF's CONTENT, not just that a file arrived.
    {
      const [dl] = await Promise.all([A.page.waitForEvent("download", { timeout: 90000 }), (async () => { await A.page.click("button[aria-label='More actions']"); await A.page.click("text=PDF document") })()])
      const pdfPath = SH + "5d-export.pdf"; await dl.saveAs(pdfPath)
      const head = fs.readFileSync(pdfPath).subarray(0, 5).toString()
      const txt = execSync(`pdftotext -layout "${pdfPath}" -`).toString()
      check("PDF export via the UI downloads a real PDF containing the title, heading and text", head === "%PDF-" && /5C spec/.test(txt) && /Overview/.test(txt) && /Body text\./.test(txt) && /A-TYPED|MISSED-RELAY|B-AFTER/.test(txt), JSON.stringify(txt.slice(0, 160)))
      check("PDF filename comes from the document title", /5C spec/.test(dl.suggestedFilename()) && dl.suggestedFilename().endsWith(".pdf"), dl.suggestedFilename())
      await A.page.keyboard.press("Escape")
    }

    // 5D: ownership transfer with two LIVE browsers on different instances (the product has no transfer button; the API is driven directly).
    {
      const share = (page) => page.locator("button:has-text('Share')").count()
      check("before transfer: the owner (A) sees Share, the editor (B) does not", (await share(A.page)) > 0 && (await share(B.page)) === 0)
      const r = await fetch(`http://localhost:${PORTS.api[0]}/documents/${id}/transfer-ownership`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + cl.token(ada) }, body: JSON.stringify({ userId: String(grace._id) }) })
      check("transfer accepted (200)", r.status === 200, String(r.status))
      check("live, without reload: B (other instance) becomes owner and sees Share", await until(async () => (await share(B.page)) > 0, 15000))
      check("live, without reload: A is demoted to editor (Share gone) but can still type", await until(async () => (await share(A.page)) === 0, 15000) && (await editable(A.page)))
      const again = await fetch(`http://localhost:${PORTS.api[0]}/documents/${id}/transfer-ownership`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + cl.token(ada) }, body: JSON.stringify({ userId: String(grace._id) }) })
      check("the former owner can no longer transfer (refused)", [403, 404].includes(again.status), String(again.status))
      const d = await cl.M.Document.findById(id).lean()
      check("durable state: Grace owns it, Ada is an editor", String(d.owner) === String(grace._id) && d.collaborators.some((c) => String(c.userId) === String(ada._id) && c.role === "editor"))
    }

    // Sign-out: the button ends the session on the server; another device with the same account is cut off on the OTHER instance.
    const oldToken = cl.token(ada)
    const other = await open(ada, 1)
    const status = async (i, tok) => (await fetch(`http://localhost:${PORTS.api[i]}/documents`, { headers: { Authorization: "Bearer " + tok } })).status
    check("token valid before sign-out on both instances", (await status(0, oldToken)) === 200 && (await status(1, oldToken)) === 200)
    await A.page.click("button[aria-label='Sign out']")
    check("signed-out browser lost its local session", await until(async () => (await A.page.evaluate(() => localStorage.getItem("ode_auth"))) === null, 8000))
    check("the old token is refused by BOTH instances", await until(async () => (await status(0, oldToken)) === 401 && (await status(1, oldToken)) === 401, 8000))
    await other.page.keyboard.press("End"); await sleep(1500)
    check("the account's other device is not editable any more / redirected to sign-in", await until(async () => !(await editable(other.page).catch(() => false)) || /sign in|login/i.test(await other.page.innerText("body").catch(() => "")), 10000))
    await A.page.screenshot({ path: SH + "5c-signed-out.png" })
    check("no uncaught page errors in the primary browsers", A.page.errors.length === 0 && B.page.errors.length === 0, JSON.stringify([A.page.errors, B.page.errors]).slice(0, 300))
  } catch (e) { check("script ran to completion", false, String(e && e.stack || e)) } finally {
    if (browser) await browser.close()
    await cl.stop(); servers.forEach((s) => s.close())
    const failed = results.filter((r) => r[0] === "FAIL").length
    console.log(`\n${results.length - failed}/${results.length} checks passed`)
    process.exit(failed ? 1 : 0)
  }
})()
