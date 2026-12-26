// Phase 4 browser smoke: TWO real backend instances (separate processes) behind two copies of the SPA,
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
    const ada = await cl.newUser("Ada"), grace = await cl.newUser("Grace"), alan = await cl.newUser("Alan")
    const doc = await cl.M.Document.create({
      title: "Cluster spec", owner: ada._id,
      content: { ops: [{ insert: "Overview" }, { insert: "\n", attributes: { header: 1 } }, { insert: "This is the first paragraph of the spec.\n" }, { insert: "Closing words here.\n" }] },
      collaborators: [{ userId: grace._id, role: "editor" }, { userId: alan._id, role: "viewer" }],
    })
    const id = String(doc._id)
    const apiAda = [0, 1].map((i) => cl.api(i, ada))

    browser = await chromium.launch()
    const open = async (who, user, i, viewport = { width: 1440, height: 900 }, { waitForSaved = true } = {}) => {
      const ctx = await browser.newContext({ viewport })
      await ctx.addInitScript(([t, u]) => localStorage.setItem("ode_auth", JSON.stringify({ token: t, user: u })), [cl.token(user), { _id: String(user._id), name: user.name, email: user.email }])
      const page = await ctx.newPage()
      page.errors = []
      page.on("pageerror", (e) => page.errors.push(String(e)))
      page.on("console", (m) => { if (m.type() === "error") page.errors.push(m.text()) })
      await page.goto(`http://localhost:${PORTS.spa[i]}/documents/${id}`)
      await page.waitForSelector(".ql-editor")
      await page.waitForFunction(() => document.querySelector(".ql-editor")?.innerText.includes("Overview"), null, { timeout: 15000 })
      if (waitForSaved) await waitSaved(page)
      return { ctx, page, name: who }
    }

    // 1. each browser is served by a different backend instance
    const A = await open("ada", ada, 0)
    const B = await open("grace", grace, 1)
    check("A (instance 0) and B (instance 1) both open the document and can edit", (await editable(A.page)) && (await editable(B.page)))
    const m0 = await (await fetch(`http://localhost:${PORTS.api[0]}/metrics`)).json()
    const m1 = await (await fetch(`http://localhost:${PORTS.api[1]}/metrics`)).json()
    check("each instance holds one live socket (browsers really use different instances)", m0.gauges.socket_connections >= 1 && m1.gauges.socket_connections >= 1, JSON.stringify([m0.gauges.socket_connections, m1.gauges.socket_connections]))

    // 2. concurrent typing across instances
    await A.page.click(".ql-editor"); await A.page.keyboard.press("Control+Home"); await A.page.keyboard.type("A-LIVE ")
    await B.page.click(".ql-editor"); await B.page.keyboard.press("Control+End"); await B.page.keyboard.type(" B-LIVE")
    const both = (page) => page.waitForFunction(() => /A-LIVE/.test(document.querySelector(".ql-editor").innerText) && /B-LIVE/.test(document.querySelector(".ql-editor").innerText), null, { timeout: 15000 })
    await Promise.all([both(A.page), both(B.page)]).then(() => check("concurrent typing on different instances reaches both browsers without refresh", true)).catch(() => check("concurrent typing on different instances reaches both browsers without refresh", false))
    await waitSaved(A.page); await waitSaved(B.page)
    check("both browsers hold identical text", (await text(A.page)) === (await text(B.page)))
    await A.page.screenshot({ path: SH + "cluster-editors.png" })

    // 3. comment anchored to the word "paragraph" by A; it must keep pointing at that word through edits from both instances
    const selectWord = async (page, word) => {
      const box = await page.evaluate((w) => {
        const walker = document.createTreeWalker(document.querySelector(".ql-editor"), NodeFilter.SHOW_TEXT)
        for (let n = walker.nextNode(); n; n = walker.nextNode()) {
          const i = n.data.indexOf(w)
          if (i >= 0) { const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + w.length); const b = r.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 } }
        }
        return null
      }, word)
      await page.mouse.dblclick(box.x, box.y)
    }
    await selectWord(A.page, "paragraph")
    check("A selected the word", (await A.page.evaluate(() => getSelection().toString().trim())) === "paragraph")
    await A.page.click("button[aria-label='Add comment on selected text']")
    await A.page.fill("textarea[aria-label='Comment text']", "Is this wording final?")
    await A.page.click("button:has-text('Comment') >> nth=-1")
    await A.page.waitForSelector("text=Is this wording final?")
    check("A added a comment through the UI", true)
    await B.page.click("button[aria-label='Toggle outline, comments and history panel']").catch(() => {})
    await B.page.click("button[role=tab]:has-text('Comments')").catch(() => {})
    await B.page.reload(); await B.page.waitForSelector(".ql-editor"); await waitSaved(B.page)
    await B.page.click("button[aria-label='Toggle outline, comments and history panel']").catch(() => {})
    await B.page.click("button[role=tab]:has-text('Comments')").catch(() => {})
    check("B (other instance) sees the comment", await B.page.locator("text=Is this wording final?").count() > 0)
    // concurrent edits before the anchored word from BOTH instances, then check the anchor on each
    await A.page.click(".ql-editor"); await A.page.keyboard.press("Control+Home"); await A.page.keyboard.type("MORE-A ")
    await B.page.click(".ql-editor"); await B.page.keyboard.press("Control+Home"); await B.page.keyboard.type("MORE-B ")
    const conv = async () => (await text(A.page)) === (await text(B.page)) && /MORE-A/.test(await text(A.page)) && /MORE-B/.test(await text(A.page))
    check("edits before the anchored word converge", await until(conv, 15000))
    await waitSaved(A.page); await waitSaved(B.page)
    for (const [label, P] of [["A", A], ["B", B]]) {
      await P.page.click("button[role=tab]:has-text('Comments')").catch(() => {})
      await P.page.click("button[aria-label^='Show comment by']")
      await sleep(150)
      const sel = await P.page.evaluate(() => getSelection().toString().trim())
      check(`${label}: clicking the comment selects the same word after concurrent edits`, sel === "paragraph", JSON.stringify(sel))
    }
    const viaApi = await Promise.all(apiAda.map(async (api) => { const c = (await api("GET", `/comments/${id}`)).body[0]; return (await text(A.page)).replace(/\n+/g, "\n").length >= 0 && c.position })) 
    check("server reports an anchored (non-orphaned) comment from both instances", viaApi.every((p) => p && p.length === 9))
    await A.page.screenshot({ path: SH + "cluster-comment.png" })

    // 4. role dropdown in the sharing dialog -> live effect on a browser attached to the OTHER instance
    await A.page.click("button:has-text('Share')")
    await A.page.waitForSelector("[role=dialog] select[aria-label^='Permission for']")
    await sleep(500) // dialog open animation
    check("role selectors fit inside the dialog (desktop)", await A.page.evaluate(() => { const d = document.querySelector("[role=dialog]").getBoundingClientRect(); return [...document.querySelectorAll("[role=dialog] li, [role=dialog] select")].every((e) => { const r = e.getBoundingClientRect(); return r.right <= d.right + 1 && r.left >= d.left - 1 }) }))
    await A.page.screenshot({ path: SH + "cluster-share.png" })
    if (process.env.DEBUG_LABELS) console.log("LABELS", JSON.stringify(await A.page.$$eval("select", (els) => els.map((e) => e.getAttribute("aria-label")))))
    const graceSel = A.page.locator("select[aria-label='Permission for Grace']")
    check("role selector shows Grace as editor", (await graceSel.inputValue()) === "editor")
    await graceSel.selectOption("viewer")
    await A.page.waitForSelector("[role=dialog] [role=status]:has-text('Grace can now view')")
    check("UI confirms the change", true)
    check("B (instance 1) becomes read-only without reloading", await until(async () => !(await editable(B.page)), 10000))
    const before = await text(B.page)
    await B.page.evaluate(() => { const e = document.querySelector(".ql-editor"); e.focus() })
    await B.page.keyboard.type("SNEAKY")
    await sleep(500)
    check("a viewer's typing never reaches the document", !(JSON.stringify((await apiAda[1]("GET", `/documents/${id}`)).body.content)).includes("SNEAKY") && (await text(B.page)) === before)
    await graceSel.selectOption("editor")
    await A.page.waitForSelector("[role=dialog] [role=status]:has-text('Grace can now edit')")
    check("B regains edit rights live after the upgrade", await until(() => editable(B.page), 10000))
    // unauthorized role change via the API is refused server-side
    check("an editor cannot change roles (server-side 403)", (await cl.api(1, grace)("PATCH", `/documents/${id}/share/${alan._id}`, { role: "editor" })).status === 403)
    // share dialog at phone width
    const M = await open("ada-mobile", ada, 0, { width: 390, height: 780 }, { waitForSaved: false })
    await M.page.click("button[aria-label*='Share'], button:has-text('Share')").catch(async () => { await M.page.click("[aria-label='More actions']").catch(() => {}); await M.page.click("text=Share").catch(() => {}) })
    await M.page.waitForSelector("[role=dialog] select[aria-label^='Permission for']", { timeout: 8000 }).catch(() => {})
    await sleep(500)
    check("share dialog with role selectors fits at 390px (no element past the dialog edge, no page overflow)", await M.page.evaluate(() => {
      const d = document.querySelector("[role=dialog]").getBoundingClientRect()
      const inside = [...document.querySelectorAll("[role=dialog] li, [role=dialog] select, [role=dialog] button")].every((e) => { const r = e.getBoundingClientRect(); return r.right <= d.right + 1 && r.left >= d.left - 1 })
      return inside && document.documentElement.scrollWidth <= window.innerWidth + 1
    }))
    await M.page.screenshot({ path: SH + "cluster-share-mobile.png" })
    await M.ctx.close()
    await A.page.keyboard.press("Escape")

    // 5. restore through one instance while browsers on both instances are connected
    const cp = await apiAda[0]("POST", `/documents/${id}/versions`, { name: "before-restore" })
    check("checkpoint created", cp.status === 201)
    await B.page.click(".ql-editor"); await B.page.keyboard.press("Control+End"); await B.page.keyboard.type(" AFTER-CHECKPOINT")
    check("A sees B's post-checkpoint text", await until(async () => /AFTER-CHECKPOINT/.test(await text(A.page)), 15000))
    await waitSaved(B.page)
    const versions = (await apiAda[1]("GET", `/documents/${id}/versions`)).body.versions
    const target = versions.find((v) => v.name === "before-restore")
    const rs = await apiAda[1]("POST", `/documents/${id}/versions/${target.versionNumber}/restore`)
    check("restore (via instance 1) succeeded", rs.status === 201)
    const restoredOn = (page) => page.waitForFunction(() => !/AFTER-CHECKPOINT/.test(document.querySelector(".ql-editor").innerText) && /MORE-/.test(document.querySelector(".ql-editor").innerText), null, { timeout: 20000 })
    await Promise.all([restoredOn(A.page), restoredOn(B.page)]).then(() => check("both browsers (both instances) show the restored content", true)).catch(() => check("both browsers (both instances) show the restored content", false))
    await A.page.click(".ql-editor"); await A.page.keyboard.press("Control+End"); await A.page.keyboard.type(" POST-RESTORE")
    check("editing continues in the new epoch and reaches the other instance", await until(async () => /POST-RESTORE/.test(await text(B.page)), 20000))
    await waitSaved(A.page); await waitSaved(B.page)
    const nums = (await cl.M.Version.find({ documentId: id })).map((v) => v.versionNumber)
    check("revision numbers are unique and start at 1", new Set(nums).size === nums.length && Math.min(...nums) === 1)

    // 6. kill B's backend instance while B keeps typing; restart; B reconnects and everything merges
    await cl.stopInstance(1, "SIGKILL")
    await B.page.click(".ql-editor"); await B.page.keyboard.press("Control+End"); await B.page.keyboard.type(" TYPED-WHILE-DOWN")
    await A.page.click(".ql-editor"); await A.page.keyboard.press("Control+Home"); await A.page.keyboard.type("A-DURING-OUTAGE ")
    check("B shows it is offline but keeps the typed text", await until(() => B.page.evaluate(() => [...document.querySelectorAll("[role=status]")].some((e) => /Offline|Connecting|Reconnect/i.test(e.innerText))), 15000) && /TYPED-WHILE-DOWN/.test(await text(B.page)))
    await cl.startInstance(1, { CLIENT_ORIGIN: origins, COLLAB_MATERIALIZE_MS: "300" })
    const merged = async () => { const a = await text(A.page), b = await text(B.page); return a === b && /TYPED-WHILE-DOWN/.test(a) && /A-DURING-OUTAGE/.test(a) }
    check("after the instance restarts both browsers converge with no lost edit", await until(merged, 60000))
    await waitSaved(B.page, 60000)
    const server = JSON.stringify((await apiAda[0]("GET", `/documents/${id}`)).body.content)
    check("the merged text is persisted", server.includes("TYPED-WHILE-DOWN") && server.includes("A-DURING-OUTAGE"))

    // 7. member removal through the UI is felt on the other instance at once
    await A.page.click("button:has-text('Share')")
    await A.page.click("button[aria-label='Remove Grace']")
    check("B (instance 1) is sent away from the document right away", await B.page.waitForURL(`http://localhost:${PORTS.spa[1]}/`, { timeout: 10000 }).then(() => true).catch(() => false))
    check("removed member gets 404 from the API on their instance", (await cl.api(1, grace)("GET", `/documents/${id}`)).status === 404)
    await A.page.screenshot({ path: SH + "cluster-after-removal.png" })

    const errs = [A, B].flatMap((x) => x.page.errors).filter((e) => !/ERR_TUNNEL|status of 404|Failed to load resource|WebSocket|websocket|net::ERR|socket|disconnect|xhr poll error|ECONNREFUSED/i.test(e))
    check("no unexpected page errors", errs.length === 0, errs.slice(0, 3).join(" | "))
  } catch (e) {
    console.error("HARNESS ERROR", e)
    check("harness ran to completion", false)
  } finally {
    if (browser) await browser.close()
    servers.forEach((s) => s.close())
    await cl.stop()
    console.log("\nSUMMARY", results.filter((r) => r[0] === "PASS").length, "pass,", results.filter((r) => r[0] === "FAIL").length, "fail")
    process.exit(results.some((r) => r[0] === "FAIL") ? 1 : 0)
  }
})()
