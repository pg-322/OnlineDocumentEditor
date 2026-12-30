#!/usr/bin/env node
// Results recorder for the external verification. Usage:
//   node record.js add --id ID --status VERIFIED|FAILED|BLOCKED|UNTESTED|PARTIALLY_VERIFIED [--exit N] [--log FILE] [--cmd CMD] [--note TEXT] [--start ISO --end ISO] [--passed N --failed N --skipped N]
//   node record.js add --id ID --from-log FILE --exit N --cmd CMD --start ISO --end ISO     (counts + status derived from the log; skips are NEVER counted as passed)
//   node record.js count FILE        -> "passed failed skipped"
//   node record.js template          -> results template JSON on stdout
//   node record.js report [DIR]      -> writes DIR/results.json and DIR/REPORT.md from DIR/results.jsonl + DIR/images.json
const fs = require("fs"), path = require("path")
const STATUSES = ["VERIFIED", "FAILED", "BLOCKED", "UNTESTED", "PARTIALLY_VERIFIED"]
const SUB = "substitute-image baseline (NOT a shipped-image result)"
const ITEMS = [
  ["build.base-images", "Build", "Base images pulled; names + immutable digests recorded", ""],
  ["build.backend", "Build", "backend/Dockerfile builds", ""], ["build.renderer", "Build", "renderer/Dockerfile builds", ""], ["build.frontend", "Build", "frontend/Dockerfile builds (production SPA + CSP)", ""],
  ["images.inspect", "Images", "Automated container/image hardening inspection (02-verify-images.sh)", "container-inspect evidence (substitute)"],
  ["mongo.init", "MongoDB", "Official mongo:7.0 + mongosh init: fresh init, idempotent, member-down, restart/rejoin, keyfile auth", "node twin of the init script on substitute: topology/election/rejoin only"],
  ["suite.renderer-probes", "Suites", "Renderer hostile-document probes (16)", "16/16 " + SUB], ["suite.stack-smoke", "Suites", "Stack smoke (24)", "24/24 " + SUB],
  ["suite.deploy-e2e", "Suites", "Deployment E2E (42)", "42/42 " + SUB], ["suite.browser-e2e", "Suites", "Browser E2E (qa/browser-deploy.js)", "15/15 " + SUB],
  ["suite.ha-failover", "Suites", "HA failover (15)", "15/15 " + SUB], ["suite.ha-resilience", "Suites", "HA resilience (54)", "54/54 " + SUB],
  ["suite.backend-regression", "Suites", "Full backend regression", "245/245, 0 skipped (application code; real mongod/redis processes)"],
  ["suite.frontend-regression", "Suites", "Full frontend regression", "53/53"], ["suite.frontend-build", "Suites", "Frontend production build", "compiled successfully"],
  ["partition.mongo-primary", "Partition", "MongoDB primary isolated", ""], ["partition.mongo-secondary", "Partition", "MongoDB secondary isolated", ""],
  ["partition.redis-primary", "Partition", "Redis primary isolated", ""], ["partition.redis-replica", "Partition", "Redis replica isolated", ""],
  ["partition.sentinel-quorum-loss", "Partition", "Sentinel quorum loss (+ primary loss: no promotion, fail closed)", ""],
  ["partition.backend-mongo", "Partition", "Backend-to-MongoDB partition", ""], ["partition.backend-redis", "Partition", "Backend-to-Redis partition", ""],
  ["tls.https", "TLS", "HTTPS termination + certificate", ""], ["tls.hsts", "TLS", "HSTS only under HTTPS", ""], ["tls.cookies", "TLS", "Secure/HttpOnly/SameSite cookies after a REAL sign-in (manual)", ""],
  ["tls.csrf-cors-csp", "TLS", "CSRF, CORS allowlist, CSP over HTTPS", ""], ["tls.renewal", "TLS", "Certificate renewal/expiry handling (manual)", ""],
  ["google.valid", "Google", "Valid real sign-in", ""], ["google.bad-audience", "Google", "Invalid audience", "locally signed tokens only"], ["google.bad-issuer", "Google", "Invalid issuer", "locally signed tokens only"],
  ["google.bad-signature", "Google", "Invalid signature", "locally signed tokens only"], ["google.expired", "Google", "Expired token", "locally signed tokens only"],
  ["google.missing-nonce", "Google", "Missing nonce (production)", "locally signed tokens only"], ["google.reused-nonce", "Google", "Reused nonce", "locally signed tokens only"],
  ["google.cross-instance-replay", "Google", "Cross-instance nonce replay", "locally signed tokens only (5 instances)"], ["google.unverified-email", "Google", "Unverified-email account linking refused", "locally signed tokens only"],
  ["cve.backend", "CVE", "Trivy scan ode-shipped-backend:verify", ""], ["cve.renderer", "CVE", "Trivy scan ode-shipped-renderer:verify", ""], ["cve.frontend", "CVE", "Trivy scan ode-shipped-frontend:verify", ""],
  ["cve.nginx", "CVE", "Trivy scan nginx:1.27-alpine (lb, render-proxy)", ""], ["cve.mongo", "CVE", "Trivy scan mongo:7.0", ""], ["cve.redis", "CVE", "Trivy scan redis:7.2-alpine", ""],
].map(([id, group, title, substitute_baseline]) => ({ id, group, title, substitute_baseline, status: "UNTESTED", shipped_image_result: true }))

const arg = (a, k) => { const i = a.indexOf("--" + k); return i < 0 ? undefined : a[i + 1] }
function count(file) {
  const t = fs.readFileSync(file, "utf8"), n = (re) => { const m = [...t.matchAll(re)]; return m.length ? Number(m[m.length - 1][1]) : null }
  let p = n(/^# pass (\d+)/gm), f = n(/^# fail (\d+)/gm), s = n(/^# skipped (\d+)/gm)
  if (p === null) { const j = t.match(/Tests:\s+(?:(\d+) failed, )?(?:(\d+) skipped, )?(\d+) passed/); if (j) { f = +(j[1] || 0); s = +(j[2] || 0); p = +j[3] } }
  if (p === null) { p = (t.match(/^PASS\b/gm) || []).length; f = (t.match(/^FAIL\b/gm) || []).length; s = 0 }
  return [p, f ?? 0, s ?? 0]
}
const cmd = process.argv[2], a = process.argv.slice(3)
if (cmd === "count") console.log(count(a[0]).join(" "))
else if (cmd === "template") console.log(JSON.stringify({ note: "Fill via record.js add; every status must be one of " + STATUSES.join(", "), statuses: STATUSES, items: ITEMS }, null, 2))
else if (cmd === "add") {
  const out = process.env.VERIFY_OUT; if (!out) { console.error("VERIFY_OUT not set"); process.exit(2) }
  const r = { id: arg(a, "id"), at: new Date().toISOString(), cmd: arg(a, "cmd"), start: arg(a, "start"), end: arg(a, "end"), exit_code: arg(a, "exit") === undefined ? undefined : Number(arg(a, "exit")), log: arg(a, "log") || arg(a, "from-log"), note: arg(a, "note") }
  const fl = arg(a, "from-log")
  if (fl) { const [p, f, s] = count(fl); Object.assign(r, { passed: p, failed: f, skipped: s }); r.status = r.exit_code === 0 && f === 0 && p > 0 ? (s > 0 ? "PARTIALLY_VERIFIED" : "VERIFIED") : "FAILED"; if (s > 0) r.note = (r.note ? r.note + "; " : "") + `${s} skipped (never counted as passed)` }
  for (const k of ["passed", "failed", "skipped"]) if (arg(a, k) !== undefined) r[k] = Number(arg(a, k))
  if (arg(a, "status")) r.status = arg(a, "status").replace(/ /g, "_")
  if (!STATUSES.includes(r.status) || !r.id) { console.error("bad status/id", r.status, r.id); process.exit(2) }
  fs.appendFileSync(path.join(out, "results.jsonl"), JSON.stringify(r) + "\n"); console.log(`recorded ${r.id}: ${r.status}`)
} else if (cmd === "report") {
  const dir = a[0] || process.env.VERIFY_OUT; const rf = path.join(dir, "results.jsonl"); const rows = fs.existsSync(rf) ? fs.readFileSync(rf, "utf8").split("\n").filter(Boolean).map(JSON.parse) : []
  const images = fs.existsSync(path.join(dir, "images.json")) ? JSON.parse(fs.readFileSync(path.join(dir, "images.json"), "utf8")) : null
  const items = ITEMS.map((it) => { const last = rows.filter((x) => x.id === it.id).pop(); return last ? { ...it, ...last, substitute_baseline: it.substitute_baseline } : it })
  for (const r of rows) if (!ITEMS.find((i) => i.id === r.id)) items.push({ ...r, group: "Other", title: r.id })
  fs.writeFileSync(path.join(dir, "results.json"), JSON.stringify({ generated: new Date().toISOString(), images, items }, null, 2))
  const tally = {}; for (const i of items) tally[i.status] = (tally[i.status] || 0) + 1
  let md = `# External verification report\n\nGenerated ${new Date().toISOString()}. Results below are for the images built from the SHIPPED Dockerfiles (see images). The "Substitute baseline" column is earlier evidence from substitute images and is NOT a shipped-image result.\n\n`
  md += "Status tally: " + Object.entries(tally).map(([k, v]) => `${k} ${v}`).join(", ") + "\n\n"
  if (images) md += "## Images\n\n| name | image id | digest / base | built |\n|---|---|---|---|\n" + (images.images || []).map((i) => `| ${i.tag} | ${i.id} | ${i.digest || i.base || ""} | ${i.created || ""} |`).join("\n") + `\n\nDocker ${images.docker || "?"}; Compose ${images.compose || "?"}.\n\n`
  let g = ""; for (const it of items) { if (it.group !== g) { g = it.group; md += `\n## ${g}\n\n| id | status | passed/failed/skipped | exit | log | substitute baseline | note |\n|---|---|---|---|---|---|---|\n` }
    md += `| ${it.id} | **${it.status}** | ${it.passed ?? ""}/${it.failed ?? ""}/${it.skipped ?? ""} | ${it.exit_code ?? ""} | ${it.log ? path.relative(dir, it.log) : ""} | ${it.substitute_baseline || ""} | ${(it.note || "").replace(/\|/g, "/")} |\n` }
  md += "\n## Production readiness\n\nThe system may only be called production-ready if every item above is VERIFIED (or a documented, accepted PARTIALLY_VERIFIED) on the shipped images. Any UNTESTED/BLOCKED/FAILED item means it is NOT.\n"
  fs.writeFileSync(path.join(dir, "REPORT.md"), md); console.log("wrote", path.join(dir, "results.json"), "and REPORT.md;", JSON.stringify(tally))
} else { console.error("usage: see header"); process.exit(2) }
