// Final-audit browser test: comment threads (live sync, resolve / re-open, delete) and comment-only invitations,
// with TWO real backend instances, one real MongoDB and one real Redis (same harness as qa/browser-smoke-cluster.js).
//   NODE_PATH=$(npm root -g) MONGOD_BIN=/path/to/mongod node qa/browser-comments.js
// Needs the SPA builds written by the cluster smoke (frontend/build-cluster-0 and -1); builds them itself if missing (FORCE_BUILD=1 rebuilds).
process.env.JWT_SECRET = "cluster-test-secret"
const { chromium } = require("playwright")
const fs = require("fs")
const path = require("path")
const http = require("http")
const { execSync } = require("child_process")
const { Cluster, sleep } = require("../backend/test/helpers/cluster")

const SH = (process.env.SHOTS_DIR || require("os").tmpdir()) + "/"
const FRONT = path.join(__dirname, "../frontend")
const PORTS = { api: [3200, 3210], spa: [3201, 3211] }
const results = []
const check = (name, ok, extra = "") => { results.push([ok ? "PASS" : "FAIL", name]); console.log(ok ? "PASS" : "FAIL", name, extra) }

function build(i) {
  const dir = `build-comments-${i}`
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
// editors show "Saved"; viewers and commenters (who cannot edit) show "View only"
const waitSaved = (page, ms = 25000) => page.waitForFunction(() => [...document.querySelectorAll("[role=status]")].some((e) => /^\s*(Saved|View only)/.test(e.innerText)), null, { timeout: ms })
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return true } catch { /* retry */ } await sleep(80) } return false }

;(async () => {
  const servers = [serve(build(0), PORTS.spa[0]), serve(build(1), PORTS.spa[1])]
  const cl = new Cluster()
  let browser
  try {
    await cl.startMongo(); await cl.startRedis(); await cl.connectModels()
    for (const i of [0, 1]) cl.instances[i] = { port: PORTS.api[i] }
    const origins = PORTS.spa.map((p) => `http://localhost:${p}`).join(",")
    for (const i of [0, 1]) await cl.startInstance(i, { CLIENT_ORIGIN: origins, COLLAB_MATERIALIZE_MS: "300" })
    const ada = await cl.newUser("Ada"), grace = await cl.newUser("Grace"), alan = await cl.newUser("Alan"), linus = await cl.newUser("Linus")
    const doc = await cl.M.Document.create({
      title: "Comment threads", owner: ada._id,
      content: { ops: [{ insert: "Overview" }, { insert: "\n", attributes: { header: 1 } }, { insert: "This is the first paragraph of the spec.\n" }, { insert: "Closing words here.\n" }] },
      collaborators: [{ userId: grace._id, role: "editor" }, { userId: alan._id, role: "viewer" }],
    })
    const id = String(doc._id)

    browser = await chromium.launch()
    const open = async (user, i) => {
      const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } })
      await ctx.addInitScript(([t, u]) => localStorage.setItem("ode_auth", JSON.stringify({ token: t, user: u })), [cl.token(user), { _id: String(user._id), name: user.name, email: user.email }])
      const page = await ctx.newPage()
      page.errors = []
      page.on("pageerror", (e) => page.errors.push(String(e)))
      page.on("console", (m) => { if (m.type() === "error") page.errors.push(m.text()) })
      await page.goto(`http://localhost:${PORTS.spa[i]}/documents/${id}`)
      await page.waitForSelector(".ql-editor")
      await page.waitForFunction(() => document.querySelector(".ql-editor")?.innerText.includes("Overview"), null, { timeout: 15000 })
      await waitSaved(page).catch(async (e) => {
        console.log("STATUS TEXTS", JSON.stringify(await page.$$eval("[role=status]", (els) => els.map((x) => x.innerText))), "ERRORS", JSON.stringify(page.errors.slice(0, 5)))
        throw e
      })
      await page.click("button[aria-label='Toggle outline, comments and history panel']").catch(() => {})
      await page.click("button[role=tab]:has-text('Comments')").catch(() => {})
      return { ctx, page }
    }
    const A = await open(ada, 0) // owner, instance 0
    const G = await open(grace, 1) // editor, instance 1
    const V = await open(alan, 1) // viewer, instance 1

    // 1. Ada comments; Grace and Alan (other instance) see it WITHOUT reloading
    const word = async (page, w) => {
      const box = await page.evaluate((x) => {
        const walker = document.createTreeWalker(document.querySelector(".ql-editor"), NodeFilter.SHOW_TEXT)
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const i = n.data.indexOf(x)
          if (i >= 0) { const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + x.length); const b = r.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 } }
        }
        return null
      }, w)
      await page.mouse.dblclick(box.x, box.y)
    }
    await word(A.page, "paragraph")
    await A.page.click("button[aria-label='Add comment on selected text']")
    await A.page.fill("textarea[aria-label='Comment text']", "Please tighten this wording")
    await A.page.click("button:has-text('Comment') >> nth=-1")
    await A.page.waitForSelector("text=Please tighten this wording")
    check("Ada posted a comment", true)
    check("Grace (editor, other instance) sees it live, without reloading", await until(() => G.page.locator("text=Please tighten this wording").count().then((n) => n > 0)))
    check("Alan (viewer, other instance) sees it live, without reloading", await until(() => V.page.locator("text=Please tighten this wording").count().then((n) => n > 0)))
    check("a viewer has no Resolve / Reply controls", (await V.page.locator("button:has-text('Resolve')").count()) === 0 && (await V.page.locator("button:has-text('Reply')").count()) === 0)
    check("a viewer (not the author, not the owner) has no delete button", (await V.page.locator("button[aria-label^='Delete comment by']").count()) === 0)
    check("an editor who is not the author has no delete button", (await G.page.locator("button[aria-label^='Delete comment by']").count()) === 0)
    check("the owner/author has a delete button", (await A.page.locator("button[aria-label^='Delete comment by']").count()) === 1)

    // 2. Grace replies; Ada sees the reply live
    await G.page.click("button:has-text('Reply')")
    await G.page.fill("textarea[aria-label='Reply']", "Done, rewording now")
    await G.page.click("button:has-text('Reply') >> nth=-1")
    check("Ada sees Grace's reply live", await until(() => A.page.locator("text=Done, rewording now").count().then((n) => n > 0)))
    check("the reply names its author (not 'Unknown user')", (await A.page.locator("text=Unknown user").count()) === 0 && (await A.page.locator("aside[aria-label='Document panel'] >> text=Grace").count()) > 0)
    const panelBox = await A.page.locator("aside[aria-label='Document panel']").boundingBox()
    const closeBox = await A.page.locator("button[aria-label='Close panel']").boundingBox()
    check("the panel's close button is fully inside the panel (not clipped)", !!panelBox && !!closeBox && closeBox.x >= panelBox.x && closeBox.x + closeBox.width <= panelBox.x + panelBox.width + 0.5, JSON.stringify({ panelBox, closeBox }))

    // 3. Grace resolves; everyone's open list empties and the badge goes away; "Show resolved" brings it back
    await G.page.click("button:has-text('Resolve')")
    check("after Grace resolves, Ada's panel no longer lists the thread (live)", await until(() => A.page.locator("text=Please tighten this wording").count().then((n) => n === 0)))
    check("Ada's panel shows the 'No open comments' state", await A.page.locator("text=No open comments").count() > 0)
    check("the unresolved-count badge is gone on the Comments tab", (await A.page.locator("button[role=tab]:has-text('Comments') span").count()) === 0)
    await A.page.click("button:has-text('Show resolved (1)')")
    check("'Show resolved' reveals the resolved thread with its reply", (await A.page.locator("text=Please tighten this wording").count()) > 0 && (await A.page.locator("text=Done, rewording now").count()) > 0)
    await A.page.screenshot({ path: SH + "comments-resolved.png" })

    // 4. the owner re-opens it; Grace sees it return
    await A.page.click("button:has-text('Re-open')")
    check("after Ada re-opens, Grace sees the thread again (live)", await until(() => G.page.locator("text=Please tighten this wording").count().then((n) => n > 0)))

    // 5. delete needs a confirmation; then it disappears everywhere
    await A.page.click("button[aria-label^='Delete comment by']")
    check("deleting asks for confirmation first", await A.page.locator("text=Delete this thread?").count() > 0)
    await A.page.click("button:has-text('Cancel') >> nth=-1")
    check("cancelling keeps the thread", (await A.page.locator("text=Please tighten this wording").count()) > 0)
    await A.page.click("button[aria-label^='Delete comment by']")
    await A.page.click("[role=alertdialog] button:has-text('Delete')")
    check("after Ada deletes, the thread is gone for Ada", await until(() => A.page.locator("text=Please tighten this wording").count().then((n) => n === 0)))
    check("and gone for Grace and Alan on the other instance (live)", (await until(() => G.page.locator("text=Please tighten this wording").count().then((n) => n === 0))) && (await until(() => V.page.locator("text=Please tighten this wording").count().then((n) => n === 0))))
    const rows = await cl.M.Comment.countDocuments({ documentId: doc._id })
    check("the comment is really deleted from the database", rows === 0, `rows=${rows}`)

    // 6. invite with the new comment-only permission, then check what that user can do
    await A.page.click("button:has-text('Share')")
    await A.page.waitForSelector("[role=dialog] input#share-email")
    await A.page.fill("input#share-email", linus.email)
    await A.page.selectOption("select[aria-label='Permission']", "commenter")
    await A.page.click("[role=dialog] button:has-text('Invite')")
    await A.page.waitForSelector(`[role=dialog] select[aria-label="Permission for ${linus.name}"]`)
    check("the invited user is listed as 'Can comment' (not silently an editor)", (await A.page.inputValue(`select[aria-label="Permission for ${linus.name}"]`)) === "commenter")
    const stored = (await cl.M.Document.findById(doc._id)).collaborators.find((c) => String(c.userId) === String(linus._id))
    check("the database stores the role commenter", stored && stored.role === "commenter", JSON.stringify(stored && stored.role))
    const L = await open(linus, 0)
    check("the commenter cannot edit the text", (await L.page.getAttribute(".ql-editor", "contenteditable")) !== "true")
    await word(L.page, "Closing")
    check("but the commenter may add a comment (button enabled)", await L.page.locator("button[aria-label='Add comment on selected text']:not([disabled])").count() > 0)

    const errs = [A, G, V, L].flatMap((p) => p.page.errors).filter((e) => !/favicon|Failed to load resource/.test(e))
    check("no unexpected page errors", errs.length === 0, errs.slice(0, 3).join(" | "))
  } catch (e) {
    console.log("HARNESS ERROR", e && e.stack ? e.stack : e)
    check("harness ran to completion", false, String(e && e.message))
  } finally {
    try { if (browser) await browser.close() } catch { /* ignore */ }
    servers.forEach((s) => s.close())
    await cl.stop().catch(() => {})
  }
  const fails = results.filter((r) => r[0] === "FAIL").length
  console.log(`\nSUMMARY ${results.length - fails} pass, ${fails} fail`)
  process.exit(fails ? 1 : 0)
})()
