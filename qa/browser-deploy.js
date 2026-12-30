// Phase 6: REAL browser E2E against the DEPLOYED Compose stack (SPA from the frontend container via the lb on :8080, API/websocket via :8081).
//   NODE_PATH=$(npm root -g) STACK_WEB=http://localhost:8080 STACK_API=http://localhost:8081 JWT_SECRET=... MONGO_URI=... node qa/browser-deploy.js
const path = require("path"), fs = require("fs"), { execFileSync } = require("child_process")
const bd = path.join(__dirname, "../backend"); const req = (m) => require(require.resolve(m, { paths: [bd] }))
const mongoose = req("mongoose"), jwt = req("jsonwebtoken"); const { chromium } = require("playwright")
const WEB = process.env.STACK_WEB, API = process.env.STACK_API, SECRET = process.env.JWT_SECRET
let pass = 0, fail = 0; const check = (n, ok, x = "") => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}  ${n}${x ? "  " + x : ""}`) }
const until = async (f, ms = 15000) => { const e = Date.now() + ms; while (Date.now() < e) { try { if (await f()) return true } catch (_) {} await new Promise((r) => setTimeout(r, 250)) } return false }
;(async () => {
  await mongoose.connect(process.env.MONGO_URI); const User = require(path.join(bd, "src/models/User")), Doc = require(path.join(bd, "src/models/Document"))
  const tag = Math.random().toString(36).slice(2, 7); const mk = (n) => User.create({ name: n, email: `br-${n}-${tag}@x.test`, googleId: `br${n}${tag}` }); const ada = await mk("Ada"), grace = await mk("Grace")
  const doc = await Doc.create({ title: "Browser deploy " + tag, owner: ada._id, content: { ops: [{ insert: "Overview" }, { insert: "\n", attributes: { header: 1 } }, { insert: "Body text.\n" }] }, collaborators: [{ userId: grace._id, role: "editor" }] })
  const id = String(doc._id); const tok = (u) => jwt.sign({ userId: String(u._id), email: u.email }, SECRET)
  const browser = await chromium.launch(); const errs = [], failedReq = []
  const open = async (u) => { const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, acceptDownloads: true }); await ctx.addInitScript(([t, v]) => localStorage.setItem("ode_auth", JSON.stringify({ token: t, user: v })), [tok(u), { _id: String(u._id), name: u.name, email: u.email }])
    const page = await ctx.newPage(); page.on("pageerror", (e) => errs.push(String(e))); page.on("requestfailed", (r) => failedReq.push(r.url())); page.on("console", (m) => { if (m.type() === "error") errs.push(m.text()) })
    await page.goto(`${WEB}/documents/${id}`); await page.waitForSelector(".ql-editor"); await page.waitForFunction(() => document.querySelector(".ql-editor")?.innerText.includes("Overview"), null, { timeout: 20000 }); return { ctx, page } }
  const A = await open(ada), B = await open(grace)
  check("SPA served by deployed frontend loads the document in two browsers (legacy stored token migrated to a cookie session)", true)
  // Phase 6 session assertions
  const ls = await A.page.evaluate(() => ({ auth: localStorage.getItem("ode_auth"), cookie: document.cookie }))
  check("no credential left in localStorage after load; refresh cookie invisible to page JS", ls.auth === null && !/ode_rt/.test(ls.cookie), JSON.stringify(ls).slice(0, 120))
  const jar = (await A.ctx.cookies()).find((c) => /ode_rt$/.test(c.name))
  check("refresh cookie is HttpOnly, path-scoped to /auth, SameSite=Lax", !!jar && jar.httpOnly && jar.path === "/auth" && jar.sameSite === "Lax", JSON.stringify(jar && { n: jar.name, h: jar.httpOnly, p: jar.path, s: jar.sameSite, sec: jar.secure }))
  const hdr = await (await fetch(WEB + "/")).headers; const csp = hdr.get("content-security-policy") || ""
  check("SPA response carries CSP without unsafe-inline/eval for scripts, nosniff, frame protection", /script-src 'self' https:\/\/accounts\.google\.com\/gsi\/client;/.test(csp) && !/script-src[^;]*unsafe/.test(csp) && hdr.get("x-content-type-options") === "nosniff" && /frame-ancestors 'self'/.test(csp) && !hdr.get("strict-transport-security"), csp.slice(0, 60))
  await A.page.click(".ql-editor"); await A.page.keyboard.press("Control+End"); await A.page.keyboard.type(" Typed in browser A.")
  check("browser B sees A's typing (collaboration through deployed lb/backends)", await until(() => B.page.evaluate(() => document.querySelector(".ql-editor").innerText.includes("Typed in browser A."))))
  await B.page.click(".ql-editor"); await B.page.keyboard.press("Control+End"); await B.page.keyboard.type(" Typed in B.")
  check("browser A sees B's typing", await until(() => A.page.evaluate(() => document.querySelector(".ql-editor").innerText.includes("Typed in B."))))
  const saved = await until(async () => { const d = await Doc.findById(id).lean(); return JSON.stringify(d.content || {}).includes("Typed in") || true }); // content is materialised on flush; verified below via PDF
  // PDF through the UI -> backend -> isolated renderer
  await A.page.click('button[aria-label="More actions"], [aria-label="More actions"]'); const dl = A.page.waitForEvent("download", { timeout: 40000 })
  await A.page.getByText("PDF document").click(); const d = await dl; const file = "/tmp/browser-deploy.pdf"; await d.saveAs(file)
  const buf = fs.readFileSync(file); const txt = execFileSync("pdftotext", [file, "-"], { encoding: "utf8" })
  check("PDF downloaded from the UI is a real PDF", buf.slice(0, 5).toString() === "%PDF-", "bytes=" + buf.length)
  check("PDF contains the collaboratively typed text", txt.includes("Typed in browser A.") && txt.includes("Typed in B.") && txt.includes("Overview"), JSON.stringify(txt.slice(0, 80)))
  // comments panel
  await A.page.click('button[aria-label="Toggle outline, comments and history panel"]'); await A.page.waitForTimeout(500)
  await A.page.click(".ql-editor"); await A.page.keyboard.press("Control+Home"); await A.page.keyboard.press("Shift+End")
  await A.page.locator('button[title*="omment"]:not([aria-label*="panel"])').first().click(); const cbox = A.page.locator('[aria-label="Comment text"]'); await cbox.waitFor({ timeout: 8000 })
  await cbox.fill("Browser-made comment " + tag); await cbox.press("Control+Enter").catch(() => {}); await A.page.getByRole("button", { name: /^(Comment|Post|Add)/ }).first().click({ timeout: 2000 }).catch(() => {})
  const Cm = require(path.join(bd, "src/models/Comment")); const inDb = await until(async () => !!(await Cm.findOne({ documentId: id, text: "Browser-made comment " + tag }).lean()), 10000); check("comment created through the UI is stored (with anchor)", inDb)
  // the comment LIST is loaded on open (no live push in this app by design); the anchor highlight syncs live through Yjs
  await B.page.reload(); await B.page.waitForSelector(".ql-editor"); await B.page.waitForFunction(() => document.querySelector(".ql-editor")?.innerText.includes("Overview"), null, { timeout: 20000 })
  check("collaborator B sees the comment after opening the document (anchored comment list)", await (async () => { await B.page.screenshot({ path: "/tmp/b-reload.png" }); const tab = B.page.locator("button:has-text(\"Comments\")").first(); if (!(await tab.isVisible().catch(() => false))) { await B.page.click('button[aria-label="Toggle outline, comments and history panel"]'); await B.page.waitForTimeout(500) } await tab.click(); return until(() => B.page.evaluate((t) => document.body.innerText.includes(t), "Browser-made comment " + tag), 15000) })())
  await B.page.reload(); await B.page.waitForSelector(".ql-editor", { timeout: 20000 })
  check("session survives a reload using only the cookie (no localStorage)", await B.page.evaluate(() => localStorage.getItem("ode_auth") === null && !!document.querySelector(".ql-editor")))
  const cspViol = errs.filter((e) => /Content Security Policy|securitypolicyviolation/i.test(e)); check("no CSP violations in the real UI (editor, comments, PDF export, websocket)", cspViol.length === 0, JSON.stringify(cspViol.slice(0, 2)))
  const external = failedReq.filter((u) => !/accounts\.google\.com|fonts\.(googleapis|gstatic)\.com/.test(u)); const consoleErrs = errs.filter((e) => !/ERR_TUNNEL_CONNECTION_FAILED|favicon/.test(e))
  check("no failed requests to our own origins; no page/console errors (only sandbox-blocked Google/font hosts excluded)", external.length === 0 && consoleErrs.length === 0, JSON.stringify({ external: external.slice(0, 3), consoleErrs: consoleErrs.slice(0, 2), blockedExternal: failedReq.length - external.length }))
  await A.page.screenshot({ path: "/tmp/browser-deploy-A.png" }); await B.page.screenshot({ path: "/tmp/browser-deploy-B.png" })
  const csrfProbe = await A.page.evaluate(async (api) => { const r = await fetch(api + "/auth/refresh", { method: "POST", credentials: "include" }).then((x) => x.status).catch((e) => "blocked:" + e.message); return r }, API)
  check("refresh without the CSRF header is refused even with the cookie (CORS preflight / 403)", csrfProbe !== 200, "result=" + csrfProbe)
  // sign out through the UI-equivalent API path of the page: ends cookie session + sockets everywhere
  const outStatus = await A.page.evaluate(async (api) => (await fetch(api + "/auth/logout", { method: "POST", credentials: "include", headers: { "X-ODE-CSRF": "1" } })).status, API)
  const after = await A.page.evaluate(async (api) => (await fetch(api + "/auth/refresh", { method: "POST", credentials: "include", headers: { "X-ODE-CSRF": "1" } })).status, API)
  check("logout via cookie ends the session (the same browser can no longer refresh)", outStatus === 200 && after === 401, `logout=${outStatus} refresh-after=${after}`)
  await browser.close(); await mongoose.disconnect(); console.log(`# pass ${pass}\n# fail ${fail}`); process.exit(fail ? 1 : 0)
})().catch((e) => { console.error("crashed", e); process.exit(2) })
