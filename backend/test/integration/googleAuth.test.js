// Phase 5C Google sign-in + logout.
// IMPORTANT (what this is and is NOT): the ID tokens below are signed locally with a throw-away RSA key and the Google signing certificates
// are replaced by that key's public half (OAuth2Client.getFederatedSignonCertsAsync is stubbed). The REAL google-auth-library
// verification code (signature, issuer, audience, expiry) and the REAL application code, MongoDB and Socket.IO run; GOOGLE ITSELF IS
// NOT CONTACTED. This is NOT a real Google sign-in verification (no credentials were available): consent screen, Google's real
// certificates/key rotation, real client-ID configuration and the browser flow remain unverified.
process.env.JWT_SECRET = "cluster-test-secret"
const CLIENT_ID = "test-app-123.apps.googleusercontent.com"
process.env.GOOGLE_CLIENT_ID = CLIENT_ID
process.env.LOG_LEVEL = "silent"
const test = require("node:test")
const assert = require("node:assert/strict")
const crypto = require("node:crypto")
const jwt = require("jsonwebtoken")
const { Cluster, available } = require("../helpers/cluster")
const { until } = require("../helpers/harness")

if (!available()) {
  test("google auth", { skip: "SKIPPED: needs MONGOD_BIN (or MONGO_TEST_URI) and redis-server" }, () => {})
  return
}
const mk = () => crypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
const good = mk(), other = mk()
const pem = (k) => k.publicKey.export({ type: "spki", format: "pem" })

test("google sign-in (locally signed ID tokens) and logout across instances", { timeout: 240000 }, async (t) => {
  const cl = new Cluster()
  t.after(() => cl.stop())
  await cl.startMongo(); await cl.startRedis(); await cl.connectModels()
  await cl.startInstance(0); await cl.startInstance(1)
  const { User } = cl.M
  const { createHttpServer } = require("../../src/server")
  const authRoutes = require("../../src/routes/authRoutes")
  authRoutes.googleClient.getFederatedSignonCertsAsync = async () => ({ certs: { k1: pem(good) }, format: "PEM" })
  const srv = createHttpServer({ limits: { global: { limit: 1e6 }, auth: { limit: 1e6 } } })
  await new Promise((r) => srv.server.listen(0, r))
  t.after(() => { srv.io.close(); srv.server.close() })
  const base = `http://127.0.0.1:${srv.server.address().port}`
  const now = Math.floor(Date.now() / 1000)
  const idt = (over = {}, key = good.privateKey, header = {}) => jwt.sign({ iss: "https://accounts.google.com", aud: CLIENT_ID, sub: "g-" + Math.random().toString(36).slice(2), email: `u${Math.random().toString(36).slice(2)}@example.com`, email_verified: true, name: "Gina", picture: "https://example.com/p.png", iat: now, exp: now + 3600, ...over }, key, { algorithm: "RS256", keyid: "k1", ...header })
  const post = (path, body, token) => fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) }, body: JSON.stringify(body) })
  const signin = async (idToken) => { const r = await post("/auth/google", { idToken }); return { status: r.status, body: await r.json().catch(() => ({})) } }

  await t.test("new account: created once, session works", async () => {
    const sub = "g-new-1", email = "new.user@example.com"
    const r = await signin(idt({ sub, email, name: "New User" }))
    assert.equal(r.status, 200, JSON.stringify(r.body))
    assert.ok(r.body.token && r.body.user.email === email)
    assert.equal(await User.countDocuments({ googleId: sub }), 1)
    const me = await fetch(base + "/documents", { headers: { Authorization: "Bearer " + r.body.token } })
    assert.equal(me.status, 200, "the issued session token must work")
  })

  await t.test("existing account: same user, profile refreshed, no duplicate; first Google sign-in links an existing email; email owned by another Google account is refused", async () => {
    const a = await signin(idt({ sub: "g-ex", email: "ex@example.com", name: "Old Name", picture: "https://e/1.png" }))
    const b = await signin(idt({ sub: "g-ex", email: "ex@example.com", name: "New Name", picture: "https://e/2.png" }))
    assert.equal(b.body.user._id, a.body.user._id)
    assert.equal(b.body.user.name, "New Name"); assert.equal(b.body.user.avatar, "https://e/2.png")
    assert.equal(await User.countDocuments({ email: "ex@example.com" }), 1)
    const pre = await User.create({ email: "pre@example.com", name: "Pre" })
    const linked = await signin(idt({ sub: "g-pre", email: "Pre@Example.com" })) // case-insensitive match
    assert.equal(linked.status, 200); assert.equal(linked.body.user._id, String(pre._id))
    assert.equal((await User.findById(pre._id)).googleId, "g-pre")
    const clash = await signin(idt({ sub: "g-attacker", email: "pre@example.com" }))
    assert.equal(clash.status, 409, "an email linked to another Google account must not be taken over"); assert.equal(await User.countDocuments({ googleId: "g-attacker" }), 0)
    const race = await Promise.all([1, 2, 3, 4].map(() => signin(idt({ sub: "g-race", email: "race@example.com" }))))
    assert.ok(race.every((x) => x.status === 200), JSON.stringify(race.map((x) => x.status))); assert.equal(await User.countDocuments({ googleId: "g-race" }), 1, "racing first sign-ins created duplicates")
  })

  await t.test("invalid or expired credentials are refused and create nothing", async () => {
    const before = await User.countDocuments()
    const bad = {
      expired: idt({ exp: now - 3600, iat: now - 7200 }) /* google-auth-library tolerates 5 min of clock skew, so "expired" must be clearly older */,
      "wrong audience (token for another app)": idt({ aud: "someone-else.apps.googleusercontent.com" }),
      "wrong issuer": idt({ iss: "https://evil.example.com" }),
      "signed by an unknown key": idt({}, other.privateKey),
      "unknown kid": idt({}, good.privateKey, { keyid: "nope" }),
      "not yet valid": idt({ iat: now + 7200, exp: now + 10800 }),
      garbage: "not.a.jwt",
      "alg none": Buffer.from('{"alg":"none"}').toString("base64url") + "." + Buffer.from(JSON.stringify({ iss: "https://accounts.google.com", aud: CLIENT_ID, sub: "x", email: "x@e.com", email_verified: true, exp: now + 3600 })).toString("base64url") + ".",
      "HS256 signed with the public key": jwt.sign({ iss: "https://accounts.google.com", aud: CLIENT_ID, sub: "x", email: "x@e.com", email_verified: true }, pem(good), { algorithm: "HS256", expiresIn: 3600 }),
    }
    const v = []
    for (const [name, tok] of Object.entries(bad)) { const r = await signin(tok); if (r.status !== 401) v.push(`${name}: ${r.status}`); if (r.body.token) v.push(`${name}: issued a session token`) }
    const unverified = await signin(idt({ email_verified: false })); if (unverified.status !== 401) v.push("unverified email accepted: " + unverified.status)
    const noEmail = await signin(idt({ email: undefined })); if (noEmail.status !== 401) v.push("missing email accepted: " + noEmail.status)
    const missing = await post("/auth/google", {}); if (missing.status !== 400) v.push("missing idToken: " + missing.status)
    const notString = await post("/auth/google", { idToken: { a: 1 } }); if (notString.status !== 400) v.push("non-string idToken: " + notString.status)
    assert.deepEqual(v, []); assert.equal(await User.countDocuments(), before, "a refused sign-in created an account")
  })

  await t.test("not configured: fails closed instead of skipping the audience check", async () => {
    const keep = process.env.GOOGLE_CLIENT_ID; delete process.env.GOOGLE_CLIENT_ID
    try {
      const r = await signin(idt({ aud: "another-app.apps.googleusercontent.com" }))
      assert.equal(r.status, 503); assert.ok(!r.body.token)
    } finally { process.env.GOOGLE_CLIENT_ID = keep }
  })

  await t.test("logout ends the session everywhere: REST on both instances, new sockets, and live sockets on the OTHER instance", async () => {
    const s = await signin(idt({ sub: "g-out", email: "out@example.com" }))
    const token = s.body.token, user = s.body.user
    const S1 = cl.socketsFor(1)
    const live = await S1.client({ _id: user._id, email: user.email })   // harness signs with tv absent == 0 (the account's current version)
    let ended = false; live.on("session-ended", () => (ended = true))
    const disc = new Promise((r) => live.on("disconnect", r))
    for (const i of [0, 1]) assert.equal((await fetch(cl.url(i) + "/documents", { headers: { Authorization: "Bearer " + token } })).status, 200)
    const out = await fetch(cl.url(0) + "/auth/logout", { method: "POST", headers: { Authorization: "Bearer " + token } })
    assert.equal(out.status, 200)
    for (const i of [0, 1]) assert.equal((await fetch(cl.url(i) + "/documents", { headers: { Authorization: "Bearer " + token } })).status, 401, `instance ${i} still accepts the logged-out token`)
    await Promise.race([disc, new Promise((_, rej) => setTimeout(() => rej(new Error("live socket on instance 1 was not closed by logout on instance 0")), 6000))])
    assert.ok(ended, "client was not told the session ended")
    await assert.rejects(S1.client({ _id: user._id, email: user.email }), "a new socket with the old token must be refused")
    assert.equal((await fetch(cl.url(1) + "/auth/logout", { method: "POST", headers: { Authorization: "Bearer " + token } })).status, 401, "logout twice with a dead token")
    const again = await signin(idt({ sub: "g-out", email: "out@example.com" }))   // signing in again gives a working session
    assert.equal(again.status, 200)
    for (const i of [0, 1]) assert.equal((await fetch(cl.url(i) + "/documents", { headers: { Authorization: "Bearer " + again.body.token } })).status, 200)
    assert.notEqual(again.body.token, token)
  })

  await t.test("a token for a deleted account is refused", async () => {
    const s = await signin(idt({ sub: "g-del", email: "del@example.com" }))
    await User.deleteOne({ googleId: "g-del" })
    assert.equal((await fetch(cl.url(0) + "/documents", { headers: { Authorization: "Bearer " + s.body.token } })).status, 401)
  })

  await t.test("Phase 6: sign-in starts a cookie session (HttpOnly refresh cookie + short-lived access token); production defaults to a REQUIRED nonce", async () => {
    const r = await post("/auth/google", { idToken: idt({ sub: "g-p6", email: "p6@example.com" }) }); const body = await r.json()
    assert.equal(r.status, 200); const c = r.headers.getSetCookie().find((x) => /ode_rt=/.test(x))
    assert.ok(c && /HttpOnly/.test(c) && /Path=\/auth/.test(c) && /SameSite=Lax/.test(c), "refresh cookie must be HttpOnly, path-scoped and SameSite: " + c)
    assert.equal(jwt.decode(body.token).exp - jwt.decode(body.token).iat, 900); assert.ok(jwt.decode(body.token).sid); assert.equal(body.expiresIn, 900)
    assert.ok(!JSON.stringify(body).includes(c.split(";")[0].split("=")[1]), "refresh secret must not be in the body")
    assert.match(r.headers.get("cache-control") || "", /no-store/)
    // production default: nonce REQUIRED (no GOOGLE_NONCE set); GOOGLE_NONCE=off is refused by the production config check
    const prev = { n: process.env.NODE_ENV, g: process.env.GOOGLE_NONCE }
    process.env.NODE_ENV = "production"; delete process.env.GOOGLE_NONCE
    try {
      const noNonce = await post("/auth/google", { idToken: idt({ sub: "g-p6b", email: "p6b@example.com" }) })
      assert.equal(noNonce.status, 401, "production must refuse a token without a nonce by default")
      const n = (await (await post("/auth/nonce", {})).json()).nonce
      const withNonce = await post("/auth/google", { idToken: idt({ sub: "g-p6b", email: "p6b@example.com", nonce: n }) })
      assert.equal(withNonce.status, 200); assert.match(withNonce.headers.getSetCookie().find((x) => /ode_rt=/.test(x)), /^__Secure-ode_rt=.*Secure/)
      const { productionProblems } = require("../../src/config/production")
      assert.ok(productionProblems({ JWT_SECRET: "a".repeat(40), CLIENT_ORIGIN: "https://x.test", GOOGLE_CLIENT_ID: "id", GOOGLE_NONCE: "off" }).some((p) => /GOOGLE_NONCE=off/.test(p)))
    } finally { process.env.NODE_ENV = prev.n; if (prev.g === undefined) delete process.env.GOOGLE_NONCE; else process.env.GOOGLE_NONCE = prev.g }
  })

  await t.test("Phase 6: a nonce older than 10 minutes is refused even before MongoDB's TTL sweep deletes it", async () => {
    const crypto = require("crypto"), AuthNonce = require("../../src/models/AuthNonce")
    const old = "stale-nonce-" + Math.random().toString(36).slice(2), fresh = "fresh-nonce-" + Math.random().toString(36).slice(2)
    await AuthNonce.collection.insertOne({ _id: crypto.createHash("sha256").update(old).digest("hex"), createdAt: new Date(Date.now() - 11 * 60_000) })
    await AuthNonce.collection.insertOne({ _id: crypto.createHash("sha256").update(fresh).digest("hex"), createdAt: new Date(Date.now() - 9 * 60_000) })
    const a = await post("/auth/google", { idToken: idt({ sub: "g-old", email: "old@example.com", nonce: old }) }); assert.equal(a.status, 401, "11-minute-old nonce")
    const b = await post("/auth/google", { idToken: idt({ sub: "g-fresh", email: "fresh@example.com", nonce: fresh }) }); assert.equal(b.status, 200, "9-minute-old nonce still valid")
  })

  await t.test("5D replay protection: a nonce is single use (also across instances), unissued/forged nonces are refused, GOOGLE_NONCE=required refuses tokens without one", async () => {
    const issue = async () => (await (await post("/auth/nonce", {})).json()).nonce
    const n1 = await issue()
    assert.match(n1, /^[0-9a-f]{64}$/)
    const first = await signin(idt({ sub: "g-nonce", email: "nonce@example.com", nonce: n1 }))
    assert.equal(first.status, 200, JSON.stringify(first.body))
    // the SAME token (captured by an attacker) replayed against this instance AND against the other backend process
    const stolen = idt({ sub: "g-nonce", email: "nonce@example.com", nonce: n1 })
    assert.equal((await signin(stolen)).status, 401, "replayed nonce was accepted by instance A")
    // a SECOND app instance (own server and sockets, same MongoDB, same stubbed Google certificates): single use must hold cluster-wide
    const srv2 = createHttpServer({ limits: { global: { limit: 1e6 }, auth: { limit: 1e6 } } })
    await new Promise((r) => srv2.server.listen(0, r))
    try {
      const n3 = await issue()
      const tok = idt({ sub: "g-x", email: "x@example.com", nonce: n3 })
      const viaB = await fetch(`http://127.0.0.1:${srv2.server.address().port}/auth/google`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: tok }) })
      assert.equal(viaB.status, 200, "premise: instance B accepts a fresh nonce")
      assert.equal((await signin(tok)).status, 401, "a nonce spent on instance B was accepted again on instance A")
    } finally { srv2.io.close(); srv2.server.close() }
    // the nonce is stored hashed (the raw value must not be recoverable from the database)
    const AuthNonce = require("../../src/models/AuthNonce")
    assert.equal(await AuthNonce.countDocuments({ _id: n1 }), 0)
    // a nonce this service never issued
    assert.equal((await signin(idt({ sub: "g-nonce2", email: "n2@example.com", nonce: "f".repeat(64) }))).status, 401)
    assert.equal(await User.countDocuments({ googleId: "g-nonce2" }), 0, "no account may be created by a refused sign-in")
    // two simultaneous uses of one nonce: exactly one wins
    const n2 = await issue()
    const race = await Promise.all([1, 2, 3, 4].map(() => signin(idt({ sub: "g-race", email: "race@example.com", nonce: n2 }))))
    assert.equal(race.filter((r) => r.status === 200).length, 1, race.map((r) => r.status).join())
    // required mode
    process.env.GOOGLE_NONCE = "required"
    try {
      assert.equal((await signin(idt({ sub: "g-req", email: "req@example.com" }))).status, 401, "token without nonce must be refused in required mode")
      assert.equal((await signin(idt({ sub: "g-req", email: "req@example.com", nonce: await issue() }))).status, 200)
    } finally { delete process.env.GOOGLE_NONCE }
    // off mode ignores nonces entirely (documented escape hatch)
    process.env.GOOGLE_NONCE = "off"
    try { assert.equal((await signin(idt({ sub: "g-off", email: "off@example.com", nonce: "whatever" }))).status, 200) } finally { delete process.env.GOOGLE_NONCE }
  })
})
