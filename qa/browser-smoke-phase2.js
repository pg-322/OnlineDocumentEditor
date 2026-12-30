// Phase 2 browser smoke: dashboard star/duplicate, version history, compare, restore, draft recovery.
// Needs `playwright`, the built frontend, and a FRESH `node backend/test/e2e-server.js` running.
// Usage: node qa/browser-smoke-phase2.js   (SHOTS_DIR=/some/dir to keep screenshots)
const { chromium } = require("playwright")
const fs = require("fs")
const S = JSON.parse(fs.readFileSync(require("path").join(__dirname, "../backend/test/.e2e-session.json")))
const SH = (process.env.SHOTS_DIR || require("os").tmpdir()) + "/p2-"
const API = "http://localhost:3000"
const results = []
const check = (name, ok, extra = "") => { results.push(ok); console.log(ok ? "PASS" : "FAIL", name, extra) }
const api = async (who, path, opts = {}) => {
  const r = await fetch(API + path, { ...opts, headers: { "Content-Type": "application/json", Authorization: "Bearer " + S.users[who].token } , body: opts.body && JSON.stringify(opts.body) })
  return { status: r.status, body: await r.json().catch(() => null) }
}
async function ctxFor(browser, who, viewport = { width: 1440, height: 900 }, init) {
  const ctx = await browser.newContext({ viewport })
  const { token, user } = S.users[who]
  await ctx.addInitScript(([t, u]) => localStorage.setItem("ode_auth", JSON.stringify({ token: t, user: u })), [token, user])
  if (init) await ctx.addInitScript(init.fn, init.arg)
  const page = await ctx.newPage()
  page.errors = []
  page.on("pageerror", (e) => page.errors.push(String(e)))
  page.on("console", (m) => { if (m.type() === "error") page.errors.push(m.text()) })
  return { ctx, page }
}
const url = () => "http://localhost:3001/documents/" + S.docId
const openDoc = async (page) => {
  await page.goto(url())
  await page.waitForSelector(".ql-editor")
  await page.waitForFunction(() => document.querySelector(".ql-editor")?.innerText.includes("Overview"), null, { timeout: 8000 })
  await page.waitForTimeout(600)
}
const openHistory = async (page) => {
  await page.click("button[aria-label*='Toggle outline']")
  await page.click("[role=tab]:has-text('History')")
}
// NB: "Unsaved changes" also contains "saved", so match the start of the status text exactly.
const waitSaved = (page) => page.waitForFunction(() => [...document.querySelectorAll("[role=status]")].some((e) => /^\s*Saved/.test(e.innerText)), null, { timeout: 25000 })
const editorText = (page) => page.innerText(".ql-editor")
const draftKey = "ode_draft_v1:" + S.docId
// Test-only control port of backend/test/e2e-server.js: cut a user off from the server / restart collaboration state.
const control = (path, who) => fetch("http://localhost:3002" + path + (who ? "?user=" + S.users[who].user._id : ""))
const waitOnline = (page, ms = 20000) => page.waitForFunction(() => [...document.querySelectorAll("[role=status]")].some((e) => /^\s*(Saved|Saving)/.test(e.innerText)), null, { timeout: ms })
const waitOffline = (page) => page.waitForFunction(() => [...document.querySelectorAll("[role=status]")].some((e) => /Offline|Connecting/.test(e.innerText)), null, { timeout: 10000 })

;(async () => {
  const browser = await chromium.launch()

  // ---- A. dashboard star + duplicate ----
  const A = await ctxFor(browser, "ada")
  globalThis.__debugPages = { A }
  await A.page.goto("http://localhost:3001/")
  await A.page.waitForSelector("text=Engineering spec")
  await A.page.click("button[aria-label*='star' i] >> nth=0")
  await A.page.waitForSelector("button[aria-pressed='true']", { timeout: 4000 })
  check("dashboard: star toggles (aria-pressed)", true)
  const listed = await api("ada", "/documents")
  check("dashboard: star persisted server-side", JSON.stringify(listed.body).includes('"starred":true'))
  await A.page.click("button[aria-label*='More' i], button[aria-label*='actions' i] >> nth=0").catch(() => {})
  await A.page.click("[role=menuitem]:has-text('Duplicate')").catch(() => {})
  await A.page.waitForSelector("text=Engineering spec (copy)", { timeout: 6000 }).then(() => check("dashboard: duplicate appears", true)).catch(() => check("dashboard: duplicate appears", false))
  await A.page.screenshot({ path: SH + "dashboard.png" })
  const copy = (await api("grace", "/documents")).body
  check("duplicate not shared with Grace", !JSON.stringify(copy).includes("(copy)"))

  // ---- B. history + checkpoint + compare + restore ----
  await openDoc(A.page)
  const G = await ctxFor(browser, "grace")
  globalThis.__debugPages.G = G
  await openDoc(G.page)
  await openHistory(A.page)
  await A.page.waitForSelector("text=No history yet", { timeout: 5000 }).then(() => check("history: empty state", true)).catch(() => check("history: empty state", false))
  await A.page.click("button:has-text('Save checkpoint')")
  await A.page.fill("#cp-name", "Baseline")
  await A.page.click("[role=dialog] button:has-text('Save checkpoint')")
  await A.page.waitForSelector("li:has-text('Baseline')", { timeout: 6000 }).then(() => check("history: named checkpoint listed", true)).catch(() => check("history: named checkpoint listed", false))
  const rowText = await A.page.innerText("li:has-text('Baseline')")
  check("history row shows author and time", /Ada Lovelace/.test(rowText) && /(now|ago|min|sec|just)/i.test(rowText), rowText.replace(/\n/g, " | "))
  await A.page.screenshot({ path: SH + "history-panel.png" })

  await A.page.click(".ql-editor p >> nth=0")
  await A.page.keyboard.press("End")
  await A.page.keyboard.type(" ADDED-AFTER-CHECKPOINT")
  await waitSaved(A.page)
  await A.page.click("li:has-text('Baseline') button")
  await A.page.waitForSelector("[role=dialog] [role=tab]:has-text('Changes')")
  await A.page.click("[role=dialog] [role=tab]:has-text('Preview')")
  await A.page.waitForFunction(() => document.querySelector("[role=dialog] .ql-editor")?.innerText.includes("Overview"), null, { timeout: 5000 })
  const prev = await A.page.innerText("[role=dialog] .ql-editor")
  check("viewer: preview shows old content, not the new edit", prev.includes("Overview") && !prev.includes("ADDED-AFTER-CHECKPOINT"))
  check("viewing a version didn't change the document", (await editorText(A.page)).includes("ADDED-AFTER-CHECKPOINT"))
  await A.page.click("[role=dialog] [role=tab]:has-text('Changes')")
  await A.page.selectOption("select[aria-label='Compare with']", "current")
  await A.page.waitForSelector("[role=dialog] ins", { timeout: 5000 }).catch(async (e) => { await A.page.screenshot({ path: SH + "compare-fail.png" }); console.log(await A.page.innerText("[role=dialog]")); throw e })
  const ins = await A.page.innerText("[role=dialog] ins")
  check("compare: inserted text highlighted", /ADDED-AFTER-CHECKPOINT/.test(ins), ins)
  await A.page.screenshot({ path: SH + "compare.png" })

  await A.page.click("button:has-text('Restore this version')")
  await A.page.waitForSelector("text=Restore as new version")
  const confirmText = await A.page.innerText("[role=dialog]:has-text('Restore version') >> nth=-1")
  check("restore confirm names the revision and says it creates a new version", /Baseline/.test(confirmText) && /creates a new version/i.test(confirmText), confirmText.replace(/\n/g, " ").slice(0, 160))
  await A.page.screenshot({ path: SH + "restore-confirm.png" })
  const before = (await api("ada", `/documents/${S.docId}/versions`)).body.versions.length
  await A.page.click("button:has-text('Restore as new version')")
  await A.page.waitForFunction(() => !document.querySelector(".ql-editor").innerText.includes("ADDED-AFTER-CHECKPOINT"), null, { timeout: 6000 })
    .then(() => check("restore: owner's editor shows restored content", true)).catch(() => check("restore: owner's editor shows restored content", false))
  await G.page.waitForFunction(() => !document.querySelector(".ql-editor").innerText.includes("ADDED-AFTER-CHECKPOINT"), null, { timeout: 6000 })
    .then(() => check("restore: collaborator's open editor updated live", true)).catch(() => check("restore: collaborator's open editor updated live", false))
  const after = (await api("ada", `/documents/${S.docId}/versions`)).body.versions
  check("restore: history grew, nothing deleted", after.length > before && after.some((v) => v.name === "Baseline") && after.some((v) => v.kind === "restore"), `${before} -> ${after.length}`)
  const srv = (await api("ada", `/documents/${S.docId}`)).body
  check("restore: server content has no post-checkpoint edit", !JSON.stringify(srv.content).includes("ADDED-AFTER-CHECKPOINT"))
  await A.page.screenshot({ path: SH + "after-restore.png" })

  // deletions are visibly marked: the restore revision vs the snapshot taken just before it
  await A.page.click("li:has-text('Restored from version') button")
  await A.page.click("[role=dialog] [role=tab]:has-text('Changes')")
  await A.page.waitForSelector("[role=dialog] del", { timeout: 5000 })
  const delText = await A.page.innerText("[role=dialog] del")
  const delStyle = await A.page.$eval("[role=dialog] del", (e) => getComputedStyle(e).textDecorationLine)
  check("compare: removed text marked (strikethrough)", /ADDED-AFTER-CHECKPOINT/.test(delText) && delStyle.includes("line-through"), delText)
  await A.page.screenshot({ path: SH + "compare-delete.png" })
  await A.page.keyboard.press("Escape")
  // switching revisions updates the comparison
  await A.page.click("li:has-text('Baseline') button")
  await A.page.click("[role=dialog] [role=tab]:has-text('Preview')")
  await A.page.waitForFunction(() => document.querySelector("[role=dialog] h2")?.innerText.includes("Baseline"))
  check("switching revision updates the viewer", (await A.page.innerText("[role=dialog] h2")).includes("Baseline"))
  await A.page.keyboard.press("Escape")

  // stale client must not overwrite the restore: Grace types after restore -> still fine (she adopted epoch)
  await G.page.click(".ql-editor p >> nth=1")
  await G.page.keyboard.press("End")
  await G.page.keyboard.type(" GRACE-AFTER-RESTORE")
  await waitSaved(G.page)
  check("editing after a restore saves normally", JSON.stringify((await api("ada", `/documents/${S.docId}`)).body.content).includes("GRACE-AFTER-RESTORE"))

  // ---- C. viewer permissions ----
  const V = await ctxFor(browser, "alan")
  await openDoc(V.page)
  await openHistory(V.page)
  await V.page.waitForSelector("li:has-text('Baseline')", { timeout: 6000 })
  check("viewer: sees history", true)
  check("viewer: no Save checkpoint button", (await V.page.locator("button:has-text('Save checkpoint')").count()) === 0)
  await V.page.click("li:has-text('Baseline') button")
  await V.page.waitForSelector("[role=dialog] [role=tab]:has-text('Changes')")
  check("viewer: no Restore button", (await V.page.locator("button:has-text('Restore this version')").count()) === 0)
  const vr = await api("alan", `/documents/${S.docId}/versions/1/restore`, { method: "POST" })
  check("viewer: restore API 403", vr.status === 403)

  // ---- D. draft backup + recovery ----
  // D1: edits the server has NOT confirmed are backed up locally and cleared once it confirms.
  // (Saves are now immediate, so the unconfirmed window is produced by cutting Grace off from the server.)
  await control("/block", "grace")
  await waitOffline(G.page)
  await G.page.click(".ql-editor p >> nth=0")
  await G.page.keyboard.press("End")
  await G.page.keyboard.type(" DRAFT-WINDOW")
  await G.page.waitForFunction((k) => (localStorage.getItem(k) || "").includes("DRAFT-WINDOW"), draftKey, { timeout: 5000 })
    .then(() => check("draft written while edits are unconfirmed (offline)", true)).catch(() => check("draft written while edits are unconfirmed (offline)", false))
  check("offline: editor stays editable and says changes are kept", (await G.page.getAttribute(".ql-editor", "contenteditable")) === "true" && (await G.page.locator("text=kept here").count()) > 0)
  await G.page.screenshot({ path: SH + "offline.png" })
  await control("/unblock", "grace")
  await waitSaved(G.page)
  await G.page.waitForFunction((k) => localStorage.getItem(k) === null, draftKey, { timeout: 5000 })
    .then(() => check("draft cleared after server confirmed (reconnected)", true)).catch(() => check("draft cleared after server confirmed (reconnected)", false))
  check("offline edit reached the server after reconnect", JSON.stringify((await api("ada", `/documents/${S.docId}`)).body.content).includes("DRAFT-WINDOW"))

  // D2: valid newer draft -> Recover
  const cur = (await api("ada", `/documents/${S.docId}`)).body
  const mkDraft = (content, base, epoch) => ({ key: draftKey, value: JSON.stringify({ content, baseUpdatedAt: base, epoch, savedAt: Date.now() }) })
  const withExtra = { ops: [...cur.content.ops.slice(0, -1), { insert: "RECOVERED-LOCAL-TEXT\n" }] }
  const d2 = mkDraft(withExtra, cur.updatedAt, cur.restoreCount || 0)
  const R = await ctxFor(browser, "ada", undefined, { fn: ({ key, value }) => { if (!sessionStorage.getItem("seeded")) { localStorage.setItem(key, value); sessionStorage.setItem("seeded", "1") } }, arg: d2 })
  await R.page.goto(url())
  await R.page.waitForSelector("[role=dialog]:has-text('Recover unsaved changes')", { timeout: 8000 })
  check("recovery: dialog offered for newer draft", true)
  check("recovery: editor locked until the user decides", (await R.page.getAttribute(".ql-editor", "contenteditable")) !== "true")
  check("recovery: no stale warning for a clean draft", (await R.page.locator("[role=dialog] [role=alert]").count()) === 0)
  await R.page.screenshot({ path: SH + "recovery.png" })
  await R.page.click("button:has-text('Recover draft')")
  await R.page.waitForFunction(() => document.querySelector(".ql-editor").innerText.includes("RECOVERED-LOCAL-TEXT"), null, { timeout: 5000 })
  await waitSaved(R.page)
  check("recovery: draft applied and saved to server", JSON.stringify((await api("ada", `/documents/${S.docId}`)).body.content).includes("RECOVERED-LOCAL-TEXT"))
  await R.page.waitForTimeout(300)
  check("recovery: draft cleared after save", (await R.page.evaluate((k) => localStorage.getItem(k), draftKey)) === null)

  // D3: stale draft (server moved on) -> warning, Discard keeps server content
  const cur2 = (await api("ada", `/documents/${S.docId}`)).body
  const stale = mkDraft({ ops: [{ insert: "OLD-DRAFT-SHOULD-NOT-WIN\n" }] }, "2020-01-01T00:00:00.000Z", cur2.restoreCount || 0)
  const D = await ctxFor(browser, "ada", undefined, { fn: ({ key, value }) => { if (!sessionStorage.getItem("seeded")) { localStorage.setItem(key, value); sessionStorage.setItem("seeded", "1") } }, arg: stale })
  await D.page.goto(url())
  await D.page.waitForSelector("[role=dialog]:has-text('Recover unsaved changes')", { timeout: 8000 })
  check("stale draft: warning shown", (await D.page.locator("[role=dialog] [role=alert]").count()) > 0)
  await D.page.screenshot({ path: SH + "recovery-stale.png" })
  await D.page.click("button:has-text('Discard draft')")
  await D.page.waitForTimeout(500)
  check("discard: editor unlocked with server content untouched", (await D.page.getAttribute(".ql-editor", "contenteditable")) === "true" && !(await editorText(D.page)).includes("OLD-DRAFT-SHOULD-NOT-WIN"))
  check("discard: draft removed", (await D.page.evaluate((k) => localStorage.getItem(k), draftKey)) === null)

  // D4: stale draft -> Recover anyway keeps a checkpoint of the server version
  const nBefore = (await api("ada", `/documents/${S.docId}/versions`)).body.versions.length
  const E = await ctxFor(browser, "ada", undefined, { fn: ({ key, value }) => { if (!sessionStorage.getItem("seeded")) { localStorage.setItem(key, value); sessionStorage.setItem("seeded", "1") } }, arg: stale })
  await E.page.goto(url())
  await E.page.waitForSelector("[role=dialog]:has-text('Recover unsaved changes')", { timeout: 8000 })
  await E.page.click("button:has-text('Recover anyway')")
  await E.page.waitForFunction(() => document.querySelector(".ql-editor").innerText.includes("OLD-DRAFT-SHOULD-NOT-WIN"), null, { timeout: 5000 })
  await waitSaved(E.page)
  const vs = (await api("ada", `/documents/${S.docId}/versions`)).body.versions
  check("stale recover: server version kept as checkpoint first", vs.some((v) => v.name === "Before recovering local draft") && vs.length > nBefore)

  // ---- F. collaboration (Yjs): concurrency, offline merge, restart, revocation, drafts ----
  // F1: truly concurrent typing in two browsers at different places: nothing is overwritten
  await A.page.goto(url()); await A.page.waitForSelector(".ql-editor"); await A.page.waitForTimeout(800)
  await G.page.goto(url()); await G.page.waitForSelector(".ql-editor"); await G.page.waitForTimeout(800)
  await A.page.click(".ql-editor p >> nth=0"); await A.page.keyboard.press("Home")
  await G.page.click(".ql-editor p >> nth=0"); await G.page.keyboard.press("End")
  await Promise.all([A.page.keyboard.type("ADA-FRONT ", { delay: 15 }), G.page.keyboard.type(" GRACE-BACK", { delay: 15 })])
  await waitSaved(A.page); await waitSaved(G.page)
  for (const p of [A.page, G.page]) await p.waitForFunction(() => /ADA-FRONT/.test(document.querySelector(".ql-editor").innerText) && /GRACE-BACK/.test(document.querySelector(".ql-editor").innerText), null, { timeout: 8000 })
  const srvF1 = JSON.stringify((await api("ada", `/documents/${S.docId}`)).body.content)
  check("F1 concurrent typing: both edits visible to both users and persisted", srvF1.includes("ADA-FRONT") && srvF1.includes("GRACE-BACK") && (await editorText(A.page)) === (await editorText(G.page)))

  // F2: offline edits merge with edits made online meanwhile
  await control("/block", "grace")
  await waitOffline(G.page)
  await G.page.click(".ql-editor p >> nth=0"); await G.page.keyboard.press("End")
  await G.page.keyboard.type(" OFFLINE-GRACE")
  await A.page.click(".ql-editor p >> nth=0"); await A.page.keyboard.press("Home")
  await A.page.keyboard.type("ONLINE-ADA ")
  await A.page.waitForTimeout(400)
  check("F2 offline edit is NOT visible to the other user yet", !(await editorText(A.page)).includes("OFFLINE-GRACE"))
  await control("/unblock", "grace")
  await waitSaved(G.page); await waitSaved(A.page)
  for (const p of [A.page, G.page]) await p.waitForFunction(() => /OFFLINE-GRACE/.test(document.querySelector(".ql-editor").innerText) && /ONLINE-ADA/.test(document.querySelector(".ql-editor").innerText), null, { timeout: 15000 })
  const srvF2 = JSON.stringify((await api("ada", `/documents/${S.docId}`)).body.content)
  check("F2 reconnect merged offline + online edits for both users and the server", srvF2.includes("OFFLINE-GRACE") && srvF2.includes("ONLINE-ADA") && (await editorText(A.page)) === (await editorText(G.page)))

  // F3: backend restart (in-memory collaboration state dropped, sockets cut): clients reconnect, nothing lost
  await control("/restart")
  await waitSaved(A.page); await waitSaved(G.page)
  await A.page.click(".ql-editor p >> nth=0"); await A.page.keyboard.press("End")
  await A.page.keyboard.type(" AFTER-RESTART")
  await G.page.waitForFunction(() => /AFTER-RESTART/.test(document.querySelector(".ql-editor").innerText), null, { timeout: 20000 })
    .then(() => check("F3 backend restart: clients reconnect and keep collaborating", true)).catch(() => check("F3 backend restart: clients reconnect and keep collaborating", false))
  await waitSaved(A.page)
  const srvF3 = JSON.stringify((await api("ada", `/documents/${S.docId}`)).body.content)
  check("F3 earlier edits survived the restart", srvF3.includes("ADA-FRONT") && srvF3.includes("OFFLINE-GRACE") && srvF3.includes("AFTER-RESTART"))

  // F4: crash while offline, then reopen after others edited: the draft is offered (stale warning), nothing silently overwritten
  const nBeforeCrash = (await api("ada", `/documents/${S.docId}/versions`)).body.versions.length
  await control("/block", "grace")
  await waitOffline(G.page)
  await G.page.click(".ql-editor p >> nth=0"); await G.page.keyboard.press("End")
  await G.page.keyboard.type(" CRASHED-OFFLINE")
  await G.page.waitForFunction((k) => (localStorage.getItem(k) || "").includes("CRASHED-OFFLINE"), draftKey, { timeout: 5000 })
  const stateAfterCrash = await G.ctx.storageState()
  await G.ctx.close() // "browser crash": nothing was ever sent
  await A.page.click(".ql-editor p >> nth=0"); await A.page.keyboard.press("End")
  await A.page.keyboard.type(" ADA-WHILE-GRACE-OFFLINE")
  await waitSaved(A.page)
  await control("/unblock", "grace")
  const G2ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, storageState: stateAfterCrash })
  const G2 = { ctx: G2ctx, page: await G2ctx.newPage() }
  G2.page.errors = []; G2.page.on("pageerror", (e) => G2.page.errors.push(String(e)))
  await G2.page.goto(url())
  await G2.page.waitForSelector("[role=dialog]:has-text('Recover unsaved changes')", { timeout: 10000 })
  check("F4 crash recovery: draft offered after others edited (stale warning)", (await G2.page.locator("[role=dialog] [role=alert]").count()) > 0)
  await G2.page.screenshot({ path: SH + "recovery-after-crash.png" })
  // the crashed draft carries its merge base, so recovery MERGES (button reads "Merge my changes")
  check("F4 recovery offers a merge (draft has a base)", (await G2.page.locator("button:has-text('Merge my changes')").count()) === 1)
  await G2.page.click("button:has-text('Merge my changes')")
  await G2.page.waitForFunction(() => /CRASHED-OFFLINE/.test(document.querySelector(".ql-editor").innerText), null, { timeout: 10000 })
  await waitSaved(G2.page)
  const vs4 = (await api("ada", `/documents/${S.docId}/versions`)).body.versions
  check("F4 recovered text saved and the pre-recovery server version kept as a checkpoint", JSON.stringify((await api("ada", `/documents/${S.docId}`)).body.content).includes("CRASHED-OFFLINE") && vs4.length > nBeforeCrash && vs4.some((v) => v.name === "Before recovering local draft"))
  check("F4 recovery preserved the other user's concurrent edit", JSON.stringify((await api("ada", `/documents/${S.docId}`)).body.content).includes("ADA-WHILE-GRACE-OFFLINE"))

  // F5: permissions change under an open session
  await G2.page.waitForTimeout(300)
  const roleRes = await api("ada", `/documents/${S.docId}/share/${S.users.grace.user._id}`, { method: "PATCH", body: { role: "viewer" } })
  check("F5 owner can downgrade a collaborator (PATCH share)", roleRes.status === 200)
  await G2.page.waitForFunction(() => document.querySelector(".ql-editor")?.getAttribute("contenteditable") === "false", null, { timeout: 8000 })
    .then(() => check("F5 downgraded user's open editor becomes read-only immediately", true)).catch(() => check("F5 downgraded user's open editor becomes read-only immediately", false))
  const sneaky = await api("grace", `/documents/${S.docId}`)
  check("F5 downgraded user still reads the document", sneaky.status === 200 && sneaky.body.role === "viewer")
  await api("ada", `/documents/${S.docId}/share/${S.users.grace.user._id}`, { method: "DELETE" })
  await G2.page.waitForURL("http://localhost:3001/", { timeout: 8000 })
    .then(() => check("F5 removed user is sent away from the document at once", true)).catch(() => check("F5 removed user is sent away from the document at once", false))
  check("F5 removed user gets 404 from the API", (await api("grace", `/documents/${S.docId}`)).status === 404)
  await api("ada", `/documents/${S.docId}/share`, { method: "POST", body: { email: S.users.grace.user.email, role: "editor" } })
  G2.ctx.close()

  // ---- E. mobile ----
  const M = await ctxFor(browser, "ada", { width: 390, height: 780 })
  await openDoc(M.page).catch(() => {})
  await M.page.waitForSelector(".ql-editor")
  await M.page.click("button[aria-label*='Toggle outline']")
  await M.page.click("[role=tab]:has-text('History')")
  await M.page.waitForTimeout(600)
  await M.page.screenshot({ path: SH + "mobile-history.png" })
  check("mobile: no horizontal overflow with history open", !(await M.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)))

  const errs = [A, G, V, R, D, E, M, G2].flatMap((x) => x.page.errors).filter((e) => !/ERR_TUNNEL_CONNECTION_FAILED|status of 40[34]/.test(e))
  check("no unexpected console/page errors", errs.length === 0, errs.slice(0, 3).join(" | "))
  await browser.close()
  console.log("\nSUMMARY", results.filter(Boolean).length, "pass,", results.filter((r) => !r).length, "fail")
})().catch(async (e) => {
  console.error("HARNESS ERROR", e)
  for (const [k, v] of Object.entries(globalThis.__debugPages || {})) await v.page.screenshot({ path: SH + "debug-" + k + ".png" }).catch(() => {})
  process.exit(1)
})
