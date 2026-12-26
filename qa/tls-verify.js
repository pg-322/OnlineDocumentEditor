#!/usr/bin/env node
// Automated TLS-edge checks against https://localhost:8443 (SPA) and :8444 (API) with the test CA. Prints PASS/FAIL, "# pass/# fail" and "RESULT tls.<id> <STATUS>" lines.
// Env: CA_FILE (default deploy/external-verification/tls/certs/ca.crt), EXPECT_HSTS=0|1 (what the backend is configured to do), WEB=https://localhost:8443 API=https://localhost:8444
// Cookie attributes need a REAL Google sign-in: see qa/google-real-verify.js. This script does NOT claim to verify them.
const https = require("https"), fs = require("fs"), path = require("path")
const CA = fs.readFileSync(process.env.CA_FILE || path.join(__dirname, "../deploy/external-verification/tls/certs/ca.crt")), WEB = new URL(process.env.WEB || "https://localhost:8443"), API = new URL(process.env.API || "https://localhost:8444"), HSTS = process.env.EXPECT_HSTS === "1"
let pass = 0, fail = 0; const groups = {}; const check = (g, n, ok, x = "") => { ok ? pass++ : (fail++, (groups[g] = "FAILED")); groups[g] = groups[g] || "VERIFIED"; console.log(`${ok ? "PASS" : "FAIL"}  [${g}] ${n}${x ? "  " + x : ""}`) }
const req = (u, { method = "GET", headers = {}, body } = {}) => new Promise((res, rej) => { const r = https.request({ host: u.hostname, port: u.port, path: (u.pathname || "/") + (u.search || ""), method, headers, ca: CA, servername: "localhost" }, (m) => { const sk = m.socket; let b = ""; m.on("data", (c) => (b += c)); m.on("end", () => res({ status: m.statusCode, headers: m.headers, body: b, tls: sk })) }); r.on("error", rej); if (body) r.write(body); r.end() })
const at = (base, p) => new URL(p, base)
;(async () => {
  let r; try { r = await req(at(WEB, "/")) } catch (e) { check("tls.https", "HTTPS handshake with the test CA", false, String(e.message)); console.log("RESULT tls.https FAILED"); console.log(`# pass ${pass}\n# fail ${fail}`); process.exit(1) }
  const cert = r.tls.getPeerCertificate(), days = (new Date(cert.valid_to) - Date.now()) / 864e5
  check("tls.https", "SPA served over HTTPS (status 200)", r.status === 200, `status=${r.status}`); check("tls.https", "protocol is TLS 1.2 or 1.3", /TLSv1\.[23]/.test(r.tls.getProtocol()), r.tls.getProtocol())
  check("tls.https", "certificate chains to the test CA and is not expired", r.tls.authorized === true && days > 0, `authorized=${r.tls.authorized} days_left=${days.toFixed(1)}`); check("tls.https", "certificate SAN includes localhost", /DNS:localhost/.test(cert.subjectaltname || ""), cert.subjectaltname)
  const csp = r.headers["content-security-policy"] || ""
  check("tls.csrf-cors-csp", "SPA has a Content-Security-Policy", !!csp); check("tls.csrf-cors-csp", "CSP: default-src 'self', no script 'unsafe-eval'/'unsafe-inline', connect-src allows the API origin", /default-src 'self'/.test(csp) && !/script-src[^;]*'unsafe-(eval|inline)'/.test(csp) && csp.includes(API.origin), csp.slice(0, 200))
  const a = await req(at(API, "/health")); const h = a.headers["strict-transport-security"]
  check("tls.hsts", `API over HTTPS ${HSTS ? "sends" : "does NOT send"} Strict-Transport-Security (TLS_TERMINATED=${HSTS ? 1 : 0})`, HSTS ? /max-age=\d+/.test(h || "") : !h, h || "(absent)"); check("tls.hsts", "SPA nginx does not send HSTS itself (the app decides)", !r.headers["strict-transport-security"] || HSTS, r.headers["strict-transport-security"] || "(absent)")
  const pf = (origin) => req(at(API, "/auth/refresh"), { method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "x-ode-csrf,content-type" } })
  const ok = await pf(WEB.origin), bad = await pf("https://evil.example")
  check("tls.csrf-cors-csp", "CORS: allowlisted origin is echoed with credentials", ok.headers["access-control-allow-origin"] === WEB.origin && ok.headers["access-control-allow-credentials"] === "true", ok.headers["access-control-allow-origin"]); check("tls.csrf-cors-csp", "CORS: foreign origin gets no Access-Control-Allow-Origin", !bad.headers["access-control-allow-origin"], String(bad.headers["access-control-allow-origin"]))
  const post = (headers, p = "/auth/refresh") => req(at(API, p), { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: "{}" })
  const noCsrf = await post({ Origin: WEB.origin }), foreign = await post({ Origin: "https://evil.example", "X-ODE-CSRF": "1" }), good = await post({ Origin: WEB.origin, "X-ODE-CSRF": "1" })
  check("tls.csrf-cors-csp", "CSRF: refresh without X-ODE-CSRF header is rejected (403)", noCsrf.status === 403, `status=${noCsrf.status}`); check("tls.csrf-cors-csp", "CSRF: refresh from a non-allowlisted Origin is rejected (403)", foreign.status === 403, `status=${foreign.status}`)
  check("tls.csrf-cors-csp", "refresh with header + allowed Origin but NO cookie is 401 (not 403/5xx)", good.status === 401, `status=${good.status}`)
  const lo = await post({ Origin: WEB.origin }, "/auth/logout"); check("tls.csrf-cors-csp", "CSRF: cookie-style logout without the header is rejected (403)", lo.status === 403, `status=${lo.status}`)
  console.log("\nNOT covered here (manual): Secure/HttpOnly/SameSite cookie attributes after a real sign-in (qa/google-real-verify.js), certificate renewal/expiry procedure (TLS_SETUP.md).")
  for (const [g, s] of Object.entries(groups)) console.log(`RESULT ${g} ${s}`)
  console.log(`# pass ${pass}\n# fail ${fail}`); process.exit(fail ? 1 : 0)
})().catch((e) => { console.log("FAIL  harness error: " + e.stack); console.log(`# pass ${pass}\n# fail ${fail + 1}`); process.exit(1) })
