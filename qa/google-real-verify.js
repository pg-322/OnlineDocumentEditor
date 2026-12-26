#!/usr/bin/env node
// REAL Google provider verification helper. Needs REAL ID tokens minted by Google for your OAuth web client (see docs GOOGLE_OAUTH_TESTS.md and deploy/external-verification/google/get-token.html).
// It never prints tokens and never stores them. Every case that lacks its input token is reported UNTESTED, never VERIFIED.
// Env: API (default http://localhost:8081), ORIGIN (allowlisted web origin, default http://localhost:8080), and token env vars (each holds ONE raw JWT):
//   TOKEN_VALID        fresh token minted with a nonce obtained from POST $API/auth/nonce (verified Google account)
//   TOKEN_VALID_2      a second fresh token with its own nonce (used for the signature-tamper and cross-instance cases)
//   TOKEN_OTHER_AUD    a real token minted for a DIFFERENT OAuth client id (audience check)
//   TOKEN_EXPIRED      a real token older than ~1 hour
//   TOKEN_NO_NONCE     a real token minted WITHOUT a nonce
//   COMPOSE_FILE       if set, the cross-instance case sends the same token to backend1 then backend2 directly (docker compose exec)
// Not testable with a real provider (reported UNTESTED here, covered only by locally signed tokens in backend/test/integration/googleAuth.test.js): wrong issuer, unverified-email linking.
const { execSync } = require("child_process")
const API = process.env.API || "http://localhost:8081", ORIGIN = process.env.ORIGIN || "http://localhost:8080", E = process.env
const res = {}; const out = (id, st, why) => { res[id] = st; console.log(`${st === "VERIFIED" ? "PASS" : st === "FAILED" ? "FAIL" : st}  ${id}  ${why || ""}`); console.log(`RESULT ${id} ${st}`) }
const post = (p, body, h = {}) => fetch(API + p, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN, "X-ODE-CSRF": "1", ...h }, body: JSON.stringify(body) })
const google = (t) => post("/auth/google", { idToken: t })
const tamper = (t) => { const [h, p, s] = t.split("."); return [h, p, (s[0] === "A" ? "B" : "A") + s.slice(1)].join(".") }
const direct = (b, t) => { try { return JSON.parse(execSync(`docker compose exec -T -e T ${b} node -e "fetch('http://127.0.0.1:3000/auth/google',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({idToken:process.env.T})}).then(r=>{console.log(JSON.stringify({s:r.status}));process.exit(0)})"`, { encoding: "utf8", env: { ...process.env, T: t } }).trim().split("\n").pop()).s } catch (e) { return -1 } }
;(async () => {
  if (!E.TOKEN_VALID) out("google.valid", "UNTESTED", "TOKEN_VALID not provided")
  else {
    const r = await google(E.TOKEN_VALID), b = await r.json().catch(() => ({})), sc = (r.headers.getSetCookie ? r.headers.getSetCookie() : [r.headers.get("set-cookie") || ""]).join("\n")
    const ck = /(__Secure-)?ode_rt=/.test(sc) && /HttpOnly/i.test(sc) && /SameSite=(Lax|Strict)/i.test(sc) && /Path=\/auth/.test(sc) && (!API.startsWith("https") || (/;\s*Secure/i.test(sc) && /__Secure-ode_rt=/.test(sc)))
    out("google.valid", r.status === 200 && typeof b.token === "string" && !!b.user ? "VERIFIED" : "FAILED", `status=${r.status}`)
    out("tls.cookies", ck ? (API.startsWith("https") ? "VERIFIED" : "PARTIALLY_VERIFIED") : "FAILED", `refresh cookie attributes (HttpOnly, SameSite, Path=/auth${API.startsWith("https") ? ", Secure, __Secure- prefix" : "; Secure NOT assertable over plain http"}); token not in body cookie`)
    const again = await google(E.TOKEN_VALID); out("google.reused-nonce", again.status === 401 ? "VERIFIED" : "FAILED", `second use of the same token/nonce -> ${again.status}`)
  }
  if (!E.TOKEN_VALID_2) { out("google.bad-signature", "UNTESTED", "TOKEN_VALID_2 not provided"); out("google.cross-instance-replay", "UNTESTED", "TOKEN_VALID_2 not provided") }
  else {
    const bad = await google(tamper(E.TOKEN_VALID_2)); out("google.bad-signature", bad.status === 401 ? "VERIFIED" : "FAILED", `tampered signature -> ${bad.status}`)
    if (!E.COMPOSE_FILE) out("google.cross-instance-replay", "UNTESTED", "COMPOSE_FILE not set (needs docker compose exec to reach each backend)")
    else { const a = direct("backend1", E.TOKEN_VALID_2), b = direct("backend2", E.TOKEN_VALID_2); out("google.cross-instance-replay", a === 200 && b === 401 ? "VERIFIED" : "FAILED", `backend1 -> ${a}, same token on backend2 -> ${b}`) }
  }
  for (const [env, id, why] of [["TOKEN_OTHER_AUD", "google.bad-audience", "token for another client id"], ["TOKEN_EXPIRED", "google.expired", "expired token"], ["TOKEN_NO_NONCE", "google.missing-nonce", "token without nonce (production must refuse)"]]) {
    if (!E[env]) { out(id, "UNTESTED", env + " not provided"); continue }
    const r = await google(E[env]); out(id, r.status === 401 ? "VERIFIED" : "FAILED", `${why} -> ${r.status}`) }
  out("google.bad-issuer", "UNTESTED", "a real provider cannot mint a token with a foreign issuer; covered only by locally signed tokens")
  out("google.unverified-email", "UNTESTED", "needs a real account whose email_verified=false; covered only by locally signed tokens")
  console.log("\nSummary:", JSON.stringify(res)); process.exit(Object.values(res).includes("FAILED") ? 1 : 0)
})().catch((e) => { console.log("FAIL harness error:", e.message); process.exit(1) })
