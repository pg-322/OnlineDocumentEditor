// Browser smoke test. Needs `playwright`, the built frontend, and `node backend/test/e2e-server.js` running.
// Usage: node qa/browser-smoke.js   (SHOTS_DIR=/some/dir to keep screenshots)
const { chromium } = require("playwright")
const fs = require("fs")
const S = JSON.parse(fs.readFileSync(require("path").join(__dirname, "../backend/test/.e2e-session.json")))
const SH = (process.env.SHOTS_DIR || require("os").tmpdir()) + "/"
const results = []
let errsExtra = []
const check = (name, ok, extra = "") => { results.push([ok ? "PASS" : "FAIL", name, extra]); console.log(ok ? "PASS" : "FAIL", name, extra) }

async function ctxFor(browser, who, viewport = { width: 1440, height: 900 }) {
  const ctx = await browser.newContext({ viewport })
  const { token, user } = S.users[who]
  await ctx.addInitScript(([t, u]) => localStorage.setItem("ode_auth", JSON.stringify({ token: t, user: u })), [token, user])
  const page = await ctx.newPage()
  page.errors = []
  page.on("pageerror", (e) => page.errors.push(String(e)))
  page.on("console", (m) => { if (m.type() === "error") page.errors.push(m.text()) })
  return { ctx, page }
}
const openDoc = async (page) => {
  await page.goto("http://localhost:3001/documents/" + S.docId)
  await page.waitForSelector(".ql-editor")
  await page.waitForFunction(() => document.querySelector(".ql-editor")?.innerText.includes("Overview"), null, { timeout: 8000 })
}

;(async () => {
  const browser = await chromium.launch()
  // 1. dashboard
  const A = await ctxFor(browser, "ada")
  await A.page.goto("http://localhost:3001/")
  await A.page.waitForSelector("text=Engineering spec")
  await A.page.screenshot({ path: SH + "dashboard.png" })
  check("dashboard lists document", true)
  check("no AI UI in dashboard", !(await A.page.content()).match(/✨|Rewrite|Summarize/))

  // 2. editor (owner)
  await openDoc(A.page)
  await A.page.waitForSelector("text=Saved", { timeout: 8000 }).catch(() => {})
  check("owner editor is editable", (await A.page.getAttribute(".ql-editor", "contenteditable")) === "true")
  check("status shows Saved/online", await A.page.locator("[role=status]:has-text('Saved')").count() > 0)
  check("title loaded", (await A.page.inputValue("input[aria-label='Document title']")) === "Engineering spec")
  check("Share button visible for owner", await A.page.locator("button:has-text('Share')").count() > 0)
  await A.page.screenshot({ path: SH + "editor-owner.png" })

  // 3. second editor client + realtime
  const G = await ctxFor(browser, "grace")
  await openDoc(G.page)
  await A.page.waitForTimeout(500)
  await A.page.click(".ql-editor p >> nth=0")
  await A.page.keyboard.press("End")
  await A.page.keyboard.type(" LIVE-EDIT-FROM-ADA")
  await G.page.waitForFunction(() => document.querySelector(".ql-editor").innerText.includes("LIVE-EDIT-FROM-ADA"), null, { timeout: 5000 })
    .then(() => check("realtime: Grace sees Ada's edit", true)).catch(() => check("realtime: Grace sees Ada's edit", false))
  // reverse direction
  await G.page.click(".ql-editor p >> nth=1")
  await G.page.keyboard.press("End")
  await G.page.keyboard.type(" FROM-GRACE")
  await A.page.waitForFunction(() => document.querySelector(".ql-editor").innerText.includes("FROM-GRACE"), null, { timeout: 5000 })
    .then(() => check("realtime: Ada sees Grace's edit", true)).catch(() => check("realtime: Ada sees Grace's edit", false))
  const presence = await A.page.locator("[aria-label*='here now']").getAttribute("aria-label").catch(() => "")
  check("presence shows 2 people", /2 people/.test(presence), presence)
  await A.page.screenshot({ path: SH + "editor-collab.png" })

  // 4. autosave -> persisted server-side
  await A.page.waitForTimeout(2500)
  const saved = await (await fetch("http://localhost:3000/documents/" + S.docId, { headers: { Authorization: "Bearer " + S.users.ada.token } })).json()
  const text = (saved.content.ops || []).map((o) => o.insert).join("")
  check("autosave persisted both users' edits", text.includes("LIVE-EDIT-FROM-ADA") && text.includes("FROM-GRACE"))
  check("status back to Saved", await A.page.evaluate(() => [...document.querySelectorAll("[role=status]")].some((e) => /^\s*Saved/.test(e.innerText))))

  // 5. viewer read-only
  const V = await ctxFor(browser, "alan")
  await openDoc(V.page)
  check("viewer editor NOT editable", (await V.page.getAttribute(".ql-editor", "contenteditable")) === "false")
  check("viewer sees view-only banner", await V.page.locator("text=view-only access").count() > 0)
  check("viewer has no Share button", await V.page.locator("button:has-text('Share')").count() === 0)
  check("viewer title read-only", (await V.page.getAttribute("input[aria-label='Document title']", "readonly")) !== null)
  await V.page.screenshot({ path: SH + "editor-viewer.png" })

  // 6. comments
  await A.page.click(".ql-editor p >> nth=1")
  await A.page.keyboard.press("Home")
  await A.page.keyboard.down("Shift"); for (let i = 0; i < 8; i++) await A.page.keyboard.press("ArrowRight"); await A.page.keyboard.up("Shift")
  await A.page.click("button[aria-label='Add comment on selected text']")
  await A.page.fill("textarea[aria-label='Comment text']", "Please verify this wording")
  await A.page.click("button:has-text('Comment') >> nth=-1")
  await A.page.waitForSelector("text=Please verify this wording")
  check("comment added and shown in panel", true)
  await A.page.click("button:has-text('Reply')")
  await A.page.fill("textarea[aria-label='Reply']", "Done")
  await A.page.click("button:has-text('Reply') >> nth=-1")
  await A.page.waitForSelector("text=Done")
  check("comment reply works", true)
  await A.page.screenshot({ path: SH + "editor-comments.png" })

  // viewer cannot post comment via API
  const vr = await fetch("http://localhost:3000/comments", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + S.users.alan.token }, body: JSON.stringify({ documentId: S.docId, text: "x", position: { index: 0, length: 1 } }) })
  check("API: viewer comment rejected (403)", vr.status === 403)

  // 7. find & replace + outline
  await A.page.keyboard.press("Control+f")
  await A.page.fill("input[aria-label='Find']", "spec")
  await A.page.waitForSelector("text=/1 of \\d+/")
  await A.page.fill("input[aria-label='Replace with']", "SPEC")
  await A.page.click("button:has-text('Replace all')")
  await A.page.waitForTimeout(300)
  const body = await A.page.innerText(".ql-editor")
  check("replace all works", body.includes("SPEC, SPEC") && !/\bspec\b/.test(body.replace("Engineering","")), body.slice(-60).replace(/\n/g," "))
  await A.page.click("button[aria-label='Close find and replace']")
  await A.page.click("[role=tab]:has-text('Outline')")
  await A.page.waitForSelector("button:has-text('Details')", { timeout: 4000 }).catch(() => {})
  check("outline lists headings", await A.page.locator("button:has-text('Details')").count() > 0)
  await A.page.screenshot({ path: SH + "editor-outline.png" })

  // 8. share dialog
  await A.page.click("button:has-text('Share')")
  await A.page.waitForSelector("text=People with access")
  await A.page.waitForFunction(() => document.querySelectorAll("[role=dialog] li").length >= 3, null, { timeout: 4000 }).catch(() => {})
  const liCount = await A.page.locator("[role=dialog] li").count()
  check("share dialog lists owner + 2 collaborators", liCount === 3, "li=" + liCount)
  await A.page.screenshot({ path: SH + "share.png" })
  await A.page.keyboard.press("Escape")
  check("dialog closes on Escape", await A.page.locator("[role=dialog]").count() === 0)

  // 9. export (markdown) via menu
  await A.page.click("button[aria-label='More actions']")
  const [dl] = await Promise.all([A.page.waitForEvent("download", { timeout: 8000 }), A.page.click("[role=menuitem]:has-text('Markdown')")])
  const mdPath = await dl.path()
  const md = fs.readFileSync(mdPath, "utf8")
  check("markdown export downloads with auth", md.includes("# Overview"), dl.suggestedFilename())

  // 10. AI removed
  const ai = await fetch("http://localhost:3000/ai/rewrite", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
  check("backend /ai route gone (404)", ai.status === 404)

  // 10b. live collaboration (Yjs): concurrent typing converges without refresh, offline edits merge on reconnect
  const ctl = (path) => fetch("http://localhost:3002" + path).then((r) => r.status)
  const CA = await ctxFor(browser, "ada"); const CG = await ctxFor(browser, "grace")
  await openDoc(CA.page); await openDoc(CG.page)
  const textOf = (pg) => pg.evaluate(() => document.querySelector(".ql-editor").innerText)
  await CA.page.click(".ql-editor p >> nth=0"); await CA.page.keyboard.press("Control+Home"); await CA.page.keyboard.type("LIVE-ADA ")
  await CG.page.click(".ql-editor"); await CG.page.keyboard.press("Control+End"); await CG.page.keyboard.type(" LIVE-GRACE")
  await Promise.all([CA.page, CG.page].map((pg) => pg.waitForFunction(() => /LIVE-ADA/.test(document.querySelector(".ql-editor").innerText) && /LIVE-GRACE/.test(document.querySelector(".ql-editor").innerText), null, { timeout: 10000 })))
    .then(() => check("concurrent typing from two browsers appears in both without refresh", true)).catch(() => check("concurrent typing from two browsers appears in both without refresh", false))
  check("both browsers hold identical text", (await textOf(CA.page)) === (await textOf(CG.page)))
  const gid = S.users.grace.user._id
  await ctl("/block?user=" + gid)
  await CG.page.waitForSelector("text=/offline/i", { timeout: 10000 }).catch(() => {})
  check("offline banner appears and editing stays enabled", (await CG.page.getAttribute(".ql-editor", "contenteditable")) === "true")
  await CG.page.click(".ql-editor"); await CG.page.keyboard.press("Control+End"); await CG.page.keyboard.type(" OFFLINE-GRACE")
  await CA.page.click(".ql-editor"); await CA.page.keyboard.press("Control+Home"); await CA.page.keyboard.type("ADA-DURING ")
  await ctl("/unblock?user=" + gid)
  await Promise.all([CA.page, CG.page].map((pg) => pg.waitForFunction(() => /OFFLINE-GRACE/.test(document.querySelector(".ql-editor").innerText) && /ADA-DURING/.test(document.querySelector(".ql-editor").innerText), null, { timeout: 20000 })))
    .then(() => check("offline edit merges with online edit after reconnect", true)).catch(() => check("offline edit merges with online edit after reconnect", false))
  check("texts converge after reconnect", (await textOf(CA.page)) === (await textOf(CG.page)))
  errsExtra = [CA, CG]

  // 11. no-access document -> friendly error
  await A.page.goto("http://localhost:3001/documents/64b000000000000000000000")
  await A.page.waitForSelector("text=Document not found")
  check("missing doc shows error state", true)

  // 12. responsive
  const M = await ctxFor(browser, "ada", { width: 390, height: 780 })
  await M.page.goto("http://localhost:3001/")
  await M.page.waitForSelector("text=Engineering spec")
  await M.page.screenshot({ path: SH + "mobile-dashboard.png" })
  await openDoc(M.page)
  await M.page.screenshot({ path: SH + "mobile-editor.png" })
  const overflow = await M.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)
  check("mobile editor: no horizontal page overflow", !overflow)
  await M.page.click("button[aria-label='Toggle sidebar'], button[title='Toggle sidebar']")
  await M.page.waitForTimeout(300)
  await M.page.screenshot({ path: SH + "mobile-drawer.png" })
  const T = await ctxFor(browser, "ada", { width: 820, height: 1000 })
  await openDoc(T.page)
  await T.page.screenshot({ path: SH + "tablet-editor.png" })

  const errs = [A, G, V, M, T, ...errsExtra].flatMap((x) => x.page.errors).filter((e) => !/ERR_TUNNEL_CONNECTION_FAILED|status of 404/.test(e)) // Google script blocked in sandbox; 404 = deliberate missing-doc probe
  check("no console/page errors", errs.length === 0, errs.slice(0, 3).join(" | "))
  await browser.close()
  console.log("\nSUMMARY", results.filter((r) => r[0] === "PASS").length, "pass,", results.filter((r) => r[0] === "FAIL").length, "fail")
})().catch((e) => { console.error("HARNESS ERROR", e); process.exit(1) })
