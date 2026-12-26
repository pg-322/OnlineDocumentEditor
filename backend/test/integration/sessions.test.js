// Phase 6 session security: refresh-cookie sessions, rotation, reuse detection, expiry, revocation, CSRF, cookie attributes, multi-socket logout,
// all across SEPARATE backend processes sharing MongoDB + Redis. Sessions are started through the migration endpoint (a legacy bearer token is
// exchanged once for a cookie session) because the instances are real processes whose Google certificates cannot be stubbed; the Google
// sign-in path that also issues the cookie is covered in googleAuth.test.js.
process.env.JWT_SECRET = "cluster-test-secret"
process.env.LOG_LEVEL = "silent"
const test = require("node:test")
const assert = require("node:assert/strict")
const jwt = require("jsonwebtoken")
const { io: connect } = require("socket.io-client")
const mongoose = require("mongoose")
const { Cluster, available } = require("../helpers/cluster")
if (!available()) { test("sessions", { skip: "SKIPPED: needs MONGOD_BIN (or MONGO_TEST_URI) and redis-server" }, () => {}); return }

test("session security across backend instances", { timeout: 280000 }, async (t) => {
  const cl = new Cluster(); t.after(() => cl.stop())
  await cl.startMongo(); await cl.startRedis(); await cl.connectModels()
  await cl.startInstance(0); await cl.startInstance(1); await cl.startInstance(2, { ACCESS_TOKEN_SECONDS: "2" }); await cl.startInstance(3, { LEGACY_TOKENS: "off" }); await cl.startInstance(4, { COOKIE_SECURE: "1" })
  const ORIGIN = "http://localhost:3001" // CLIENT_ORIGIN of the cluster instances
  const call = async (i, path, { method = "POST", bearer, cookie, headers = {} } = {}) => {
    const r = await fetch(cl.url(i) + path, { method, headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: "Bearer " + bearer } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: method === "GET" ? undefined : "{}" })
    return { status: r.status, body: await r.json().catch(() => ({})), setCookie: (r.headers.getSetCookie && r.headers.getSetCookie()) || [] }
  }
  const csrf = { "X-ODE-CSRF": "1" }
  const ck = (r) => { const c = r.setCookie.find((x) => /ode_rt=/.test(x)); return c ? c.split(";")[0] : null }
  const start = async (i, user) => { const r = await call(i, "/auth/refresh", { bearer: cl.token(user), headers: csrf }); assert.equal(r.status, 200, JSON.stringify(r.body)); return { token: r.body.token, cookie: ck(r), raw: r } }
  const docs = (i, token) => call(i, "/documents", { method: "GET", bearer: token })
  const sockets = (i, token) => new Promise((res, rej) => { const s = connect(cl.url(i), { transports: ["websocket"], auth: { token }, reconnection: false }); s.on("connect", () => res(s)); s.on("connect_error", rej) })
  const closed = (s, ms = 6000) => new Promise((res, rej) => { if (s.disconnected) return res(); s.once("disconnect", res); setTimeout(() => rej(new Error("socket was not closed")), ms) })

  await t.test("CSRF: refresh needs the custom header and an allowed Origin; no session -> 401", async () => {
    const u = await cl.newUser("csrf")
    assert.equal((await call(0, "/auth/refresh", { bearer: cl.token(u) })).status, 403, "missing X-ODE-CSRF must be refused")
    assert.equal((await call(0, "/auth/refresh", { bearer: cl.token(u), headers: { ...csrf, Origin: "http://evil.example" } })).status, 403, "foreign Origin must be refused")
    assert.equal((await call(0, "/auth/refresh", { headers: csrf })).status, 401, "no cookie and no legacy token")
    assert.equal((await call(0, "/auth/refresh", { bearer: cl.token(u), headers: { ...csrf, Origin: ORIGIN } })).status, 200, "an allowed Origin passes")
    const pre = await fetch(cl.url(0) + "/auth/refresh", { method: "OPTIONS", headers: { Origin: "http://evil.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "x-ode-csrf" } })
    assert.ok(!pre.headers.get("access-control-allow-origin"), "CORS preflight from a foreign origin must not be allowed")
    const ok = await fetch(cl.url(0) + "/auth/refresh", { method: "OPTIONS", headers: { Origin: ORIGIN, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "x-ode-csrf" } })
    assert.equal(ok.headers.get("access-control-allow-origin"), ORIGIN); assert.equal(ok.headers.get("access-control-allow-credentials"), "true")
  })

  await t.test("cookie attributes (default and secure deployment)", async () => {
    const u = await cl.newUser("attr")
    const a = (await start(0, u)).raw.setCookie.find((x) => /^ode_rt=/.test(x))
    assert.match(a, /HttpOnly/); assert.match(a, /Path=\/auth/); assert.match(a, /SameSite=Lax/); assert.match(a, /Max-Age=\d+/); assert.doesNotMatch(a, /Secure/, "Secure only when configured/production (plain-HTTP dev)")
    assert.doesNotMatch(a, /Domain=/)
    const b = (await start(4, u)).raw.setCookie.find((x) => /ode_rt=/.test(x))
    assert.match(b, /^__Secure-ode_rt=/); assert.match(b, /Secure/); assert.match(b, /HttpOnly/); assert.match(b, /SameSite=Lax/)
    const s = await start(0, u); const dec = jwt.decode(s.token)
    assert.ok(dec.sid && dec.exp - dec.iat === 900, "access token carries a session id and lives 15 minutes by default")
    assert.ok(!JSON.stringify(s.raw.body).includes(s.cookie.split("=")[1]), "the refresh secret must never appear in a JSON body")
  })

  await t.test("rotation: new secret each time, old secret rejected, new access token works on ANOTHER instance; reuse kills the session, its access tokens and its sockets", async () => {
    const u = await cl.newUser("rot"); const s0 = await start(0, u)
    const r1 = await call(1, "/auth/refresh", { cookie: s0.cookie, headers: csrf }) // refresh on a different backend
    assert.equal(r1.status, 200); const c1 = ck(r1); assert.notEqual(c1.split("=")[1], s0.cookie.split("=")[1], "refresh secret must rotate")
    assert.equal((await docs(0, r1.body.token)).status, 200, "rotated access token works on another instance")
    const sock = await sockets(0, r1.body.token)
    const early = await call(0, "/auth/refresh", { cookie: s0.cookie, headers: csrf }) // within the grace window: benign tab race, NOT revoked
    assert.equal(early.status, 409); assert.equal(early.body.retry, true); assert.equal((await docs(1, r1.body.token)).status, 200, "a benign race must not end the session")
    await mongoose.connection.collection("sessions").updateOne({ _id: s0.cookie.split("=")[1].split(".")[0] }, { $set: { rotatedAt: new Date(Date.now() - 60_000) } })
    const replay = await call(0, "/auth/refresh", { cookie: s0.cookie, headers: csrf }) // the OLD cookie comes back later (stolen/copied)
    assert.equal(replay.status, 401, "old refresh secret must be refused")
    assert.equal((await call(0, "/auth/refresh", { cookie: c1, headers: csrf })).status, 401, "reuse detection: the whole session (incl. the legitimate holder's newest secret) is revoked")
    assert.equal((await docs(1, r1.body.token)).status, 401, "access tokens of the revoked session stop working on every instance")
    await closed(sock)
  })

  await t.test("concurrent refresh with the same cookie: exactly one wins", async () => {
    const u = await cl.newUser("race"); const s = await start(0, u)
    const rs = await Promise.all([0, 1, 0, 1].map((i) => call(i, "/auth/refresh", { cookie: s.cookie, headers: csrf })))
    assert.equal(rs.filter((r) => r.status === 200).length, 1, JSON.stringify(rs.map((r) => r.status)))
    assert.ok(rs.every((r) => r.status === 200 || r.status === 409), "losers get a retry hint, not a revocation")
    const again = await call(0, "/auth/refresh", { cookie: rs.map(ck).find(Boolean), headers: csrf }); assert.equal(again.status, 200, "the session survives the race")
  })

  await t.test("expiry: an expired access token is refused; the cookie session still renews it", async () => {
    const u = await cl.newUser("exp"); const s = await start(2, u)
    assert.equal((await docs(2, s.token)).status, 200)
    await new Promise((r) => setTimeout(r, 3500))
    assert.equal((await docs(2, s.token)).status, 401, "expired access token")
    const r = await call(2, "/auth/refresh", { cookie: s.cookie, headers: csrf }); assert.equal(r.status, 200); assert.equal((await docs(2, r.body.token)).status, 200)
  })

  await t.test("absolute/idle expiry of the refresh session is enforced server-side", async () => {
    const u = await cl.newUser("idle"); const s = await start(0, u); const sid = s.cookie.split("=")[1].split(".")[0]
    await mongoose.connection.collection("sessions").updateOne({ _id: sid }, { $set: { absoluteExpiresAt: new Date(Date.now() - 1000) } })
    assert.equal((await call(0, "/auth/refresh", { cookie: s.cookie, headers: csrf })).status, 401, "absolute lifetime exceeded")
    const s2 = await start(0, u), sid2 = s2.cookie.split("=")[1].split(".")[0]
    await mongoose.connection.collection("sessions").updateOne({ _id: sid2 }, { $set: { expiresAt: new Date(Date.now() - 1000) } })
    assert.equal((await call(0, "/auth/refresh", { cookie: s2.cookie, headers: csrf })).status, 401, "idle lifetime exceeded")
  })

  await t.test("logout: ends all sessions, kills sockets on both instances, old tokens and cookies are dead; works with just the cookie", async () => {
    const u = await cl.newUser("out"); const a = await start(0, u), b = await start(1, u)
    const legacy = cl.token(u)
    const sA = await sockets(0, a.token), sB = await sockets(1, b.token), sA2 = await sockets(0, a.token)
    const csrfOut = await call(0, "/auth/logout", { cookie: a.cookie }) // cookie only, no CSRF header, no bearer
    assert.equal(csrfOut.status, 403, "cookie-only logout without the CSRF header must be refused")
    const out = await call(1, "/auth/logout", { cookie: a.cookie, headers: csrf }) // access token not presented: cookie alone suffices
    assert.equal(out.status, 200, JSON.stringify(out.body)); assert.ok(out.setCookie.some((c) => /ode_rt=;/.test(c) && /Max-Age=0/.test(c)), "cookie is cleared")
    await Promise.all([closed(sA), closed(sB), closed(sA2)])
    for (const [i, tk] of [[0, a.token], [1, b.token], [0, legacy], [1, legacy]]) assert.equal((await docs(i, tk)).status, 401, "every earlier token is dead on every instance")
    for (const c of [a.cookie, b.cookie]) assert.equal((await call(0, "/auth/refresh", { cookie: c, headers: csrf })).status, 401)
    assert.equal(await mongoose.connection.collection("sessions").countDocuments({ userId: u._id }), 0)
    await assert.rejects(sockets(0, a.token), "a new socket with the old token is refused")
  })

  await t.test("legacy 7-day tokens: accepted for migration by default, refused when LEGACY_TOKENS=off; a forged/alg-none token never works", async () => {
    const u = await cl.newUser("leg")
    assert.equal((await docs(0, cl.token(u))).status, 200)
    assert.equal((await docs(3, cl.token(u))).status, 401, "LEGACY_TOKENS=off refuses sid-less tokens")
    assert.equal((await call(3, "/auth/refresh", { bearer: cl.token(u), headers: csrf })).status, 401, "and no migration either")
    const none = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url") + "." + Buffer.from(JSON.stringify({ userId: String(u._id) })).toString("base64url") + "."
    assert.equal((await docs(0, none)).status, 401)
    const forged = jwt.sign({ userId: String(u._id) }, "wrong-secret"); assert.equal((await docs(0, forged)).status, 401)
  })
})
