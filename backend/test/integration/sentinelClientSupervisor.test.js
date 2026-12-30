// B2.3 — deterministic test for the ioredis "end" race. Real redis-server primary + 2 replicas + 3 Sentinels (password auth),
// the application's own coordination module connected through REDIS_SENTINELS-style configuration (no backend process, no MongoDB:
// lock keys here are not document ids, so no fencing token is involved).
//
// ioredis' failover detector calls connector.disconnect() when "+switch-master" arrives. If a client is at that moment in the
// middle of re-resolving the primary, the in-flight connect throws "Connection is closed" and the client becomes "end" (terminal).
// This test provokes exactly that call while the primary is down and requires that coordination recovers on its own.
process.env.LOG_LEVEL = "silent"
const test = require("node:test")
const assert = require("node:assert/strict")
const { RedisSentinel, available, until, sleep } = require("../helpers/redisSentinel")

if (!available()) {
  test("sentinel client supervisor", { skip: "SKIPPED: needs redis-server (REDIS_BIN or PATH)" }, () => {})
  return
}

test("coordination clients that ioredis ends during a failover are reconnected, resubscribed and usable", { timeout: 180000 }, async (t) => {
  const rs = new RedisSentinel()
  const coordination = require("../../src/services/coordination")
  const metrics = require("../../src/utils/metrics")
  t.after(async () => { await coordination.shutdown().catch(() => {}); await rs.stop() })
  await rs.start()
  const cfg = coordination.resolveConfig(null, { REDIS_SENTINELS: rs.env().REDIS_SENTINELS, REDIS_SENTINEL_NAME: rs.masterName, REDIS_PASSWORD: rs.password, REDIS_SENTINEL_PASSWORD: rs.sentinelPassword })
  const r = await coordination.init(cfg)
  assert.equal(r.enabled, true)
  assert.equal(coordination.mode(), "sentinel")
  assert.equal(await coordination.withLock("plain-key", async () => "locked"), "locked")

  const got = []
  r.sub.on("message", (ch, msg) => got.push(`${ch}:${msg}`))
  await r.sub.subscribe("b2-chan")
  await r.pub.publish("b2-chan", "before")
  await until(() => got.includes("b2-chan:before"), 5000, "pub/sub before failover")

  const ended = { sub: 0, pub: 0 }
  r.sub.on("end", () => ended.sub++)
  r.pub.on("end", () => ended.pub++)

  const p = await rs.primaryIndex()
  const oldPort = rs.nodes[p].port
  await rs.kill(p)
  // while the clients are re-resolving the dead primary, do what the failover detector does
  const stop = Date.now() + 8000
  while ((ended.sub === 0 || ended.pub === 0) && Date.now() < stop) {
    for (const c of [r.sub, r.pub]) try { c.connector.disconnect() } catch {}
    await sleep(40)
  }
  assert.ok(ended.sub > 0 && ended.pub > 0, `the race was provoked: clients reached the terminal state (sub=${ended.sub}, pub=${ended.pub})`)

  const promoted = await rs.waitForNewPrimary(oldPort)
  assert.notEqual(promoted.port, oldPort)
  await until(async () => (await coordination.ping()).ok === true, 30000, "coordination ready again after the clients had ended")
  assert.equal(await coordination.withLock("plain-key", async () => "locked-after"), "locked-after", "lock works on the new primary")
  await until(async () => { await r.pub.publish("b2-chan", "after"); await sleep(100); return got.includes("b2-chan:after") }, 15000, "subscription restored: a message published through the new primary arrives")
  assert.ok((metrics.snapshot().counters || metrics.snapshot())["redis_client_restarts_total"] > 0, "restart counted")

  // shutdown must not be undone by the supervisor
  await coordination.shutdown()
  await sleep(1500)
  assert.equal(r.sub.status, "end")
  assert.equal(coordination.isEnabled(), false)
})
