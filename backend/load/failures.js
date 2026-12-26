#!/usr/bin/env node
// B3.3 failure injection against REAL processes under live editing + REST load.
//   node load/failures.js [--only 1,3] [--users 12] [--docs 4] [--rate 2] --out evidence/b3/failures.json
const fs = require("node:fs")
const { boot, shutdown, Sampler, Editing, Rest, sleep } = require("./lib")
const a = process.argv.slice(2), o = {}
for (let i = 0; i < a.length; i++) if (a[i].startsWith("--")) o[a[i].slice(2)] = a[i + 1]
const users = +(o.users || 12), docs = +(o.docs || 4), rate = +(o.rate || 2)
const only = o.only ? o.only.split(",").map(Number) : null

const ready = async (inf, i) => { try { const r = await fetch(inf.cl.url(i) + "/ready", { signal: AbortSignal.timeout(2500) }); const b = await r.json().catch(() => ({})); return { status: r.status, coordination: b.coordination } } catch { return { status: 0 } } }
async function until(fn, ms, what) { const t0 = Date.now(); for (; ;) { try { const v = await fn(); if (v) return Date.now() - t0 } catch { } if (Date.now() - t0 > ms) throw new Error("timeout: " + what); await sleep(300) } }
let lastReady = []
const allReady = (inf) => until(async () => { lastReady = []; let ok = true; for (let i = 0; i < inf.n; i++) { const r = await ready(inf, i); lastReady.push(r); if (r.status !== 200) ok = false } return ok }, 90000, "all backends ready").catch(async (e) => { try { const rs = global.__inf.rs; const roles = []; for (let i = 0; i < rs.nodes.length; i++) roles.push(rs.alive(i) ? await rs.role(i).catch(() => "?") : "dead"); const pi = await rs.primaryIndex().catch(() => "x"); const lg = (global.__inf.cl.logs.get(0) || []).join("").split("\n").filter((x) => x.startsWith("{")); const ev = {}; for (const x of lg.slice(-400)) { try { const j = JSON.parse(x); const k = j.event + "|" + j.client + "|" + String(j.error).slice(0, 70); ev[k] = (ev[k] || 0) + 1 } catch { } } const rep = await rs.sentinelCmd(0, ["SENTINEL", "replicas", "mymaster"]).catch((x) => String(x)); const infos = []; for (let i = 0; i < rs.nodes.length; i++) infos.push(rs.alive(i) ? String(await rs.cmd(i, ["INFO", "replication"]).catch(() => "?")).replace(/\r/g, "").split("\n").filter((l) => /role|master_link|slave_priority|master_port|repl_offset/.test(l)) : "dead"); require("fs").writeFileSync("/home/claude/b3/evidence/b3/diag-5.json", JSON.stringify({ rep: String(rep).slice(0, 3000), infos, roles, pi, lastReady, ev, slog: [0, 1, 2].map((i) => String(rs.sentinelLog(i)).split("\n").slice(-25).join("\n")), sentinels: await rs.sentinelsView().catch((x) => String(x)) }, null, 1)) } catch (x) { console.log("diag failed", x.message) } throw new Error(e.message + " " + JSON.stringify(lastReady)) })
async function healRedis(inf) { const { rs } = inf; for (let i = 0; i < rs.nodes.length; i++) if (!rs.alive(i)) await rs.restart(i); for (let i = 0; i < 3; i++) { try { await rs.restartSentinel(i) } catch { } } await until(async () => (await rs.primaryIndex()) >= 0, 60000, "redis primary") }
async function healBackends(inf) { for (let i = 0; i < inf.n; i++) { const c = inf.cl.instances[i].child; if (!c || c.exitCode !== null || c.signalCode) await inf.cl.startInstance(i, { ...inf.env, ...(i === 0 ? { ODE_FREEZE: "1" } : {}) }) } }
async function healMongo(inf) { const m = inf.mongo; for (let i = 0; i < m.members.length; i++) { const ch = m.members[i].child; if (!ch || ch.exitCode !== null || ch.signalCode) await m.spawnMember(i) } await m.waitForPrimary(60000); await m.waitForSecondaries(60000) }

const S = []
const sc = (n, name, f) => S.push({ n, name, f })
sc(1, "kill one backend (SIGKILL) during editing", async (inf, ctx) => { await inf.cl.stopInstance(1, "SIGKILL"); ctx.mark("killed be1"); await sleep(6000); await inf.cl.startInstance(1, { ...inf.env }); ctx.mark("be1 restarted"); await sleep(4000) })
sc(2, "kill a backend while it HOLDS a document lock (frozen mid-locked-write, then SIGKILL)", async (inf, ctx) => {
  const { cl } = inf; fs.writeFileSync(cl.instances[0].freezeFlag, "1")
  await until(() => cl.procState(0) === "T", 20000, "be0 frozen inside the locked region"); ctx.mark("be0 frozen holding a lock")
  await cl.stopInstance(0, "SIGKILL"); try { fs.unlinkSync(cl.instances[0].freezeFlag) } catch { } ctx.mark("be0 killed while holding lock")
  await sleep(8000); await cl.startInstance(0, { ...inf.env, ODE_FREEZE: "1" }); ctx.mark("be0 restarted"); await sleep(3000)
})
sc(3, "kill the Redis primary; Sentinel must promote", async (inf, ctx) => {
  const { rs } = inf; const p = await rs.primaryIndex(); const port = rs.nodes[p].port; await rs.kill(p); ctx.mark("redis primary killed")
  const np = await rs.waitForNewPrimary(port); ctx.extra.promotionMs = np.ms; ctx.extra.newPrimaryPort = np.port; ctx.mark("promoted")
  await allReady(inf); ctx.mark("backends ready again"); await rs.restart(p); await rs.waitForReplicaSynced(p, 60000); await sleep(3000)
})
sc(4, "stop ALL Sentinels for 10 s (Redis primary stays up)", async (inf, ctx) => {
  const { rs } = inf; for (let i = 0; i < 3; i++) await rs.killSentinel(i); ctx.mark("sentinels down"); ctx.extra.readyDuring = await ready(inf, 0); await sleep(10000)
  for (let i = 0; i < 3; i++) await rs.restartSentinel(i); ctx.mark("sentinels back"); await sleep(4000)
})
sc(5, "Sentinels down AND Redis primary killed, Sentinels return after 5 s (promotion possible): app must FAIL CLOSED during the window, then recover", async (inf, ctx) => {
  const { rs } = inf; const p = await rs.primaryIndex(); for (let i = 0; i < 3; i++) await rs.killSentinel(i); await rs.kill(p); ctx.mark("sentinels down + primary killed"); ctx.killTs = Date.now()
  await sleep(5000); ctx.extra.readyDuring = await Promise.all([0, 1, 2].map((i) => ready(inf, i))); ctx.extra.coordinationOutageWindow = [ctx.killTs, Date.now()]
  for (let i = 0; i < 3; i++) await rs.restartSentinel(i); ctx.mark("sentinels back"); await until(async () => (await rs.primaryIndex()) >= 0, 60000, "promotion after sentinels return"); ctx.mark("primary promoted")
  await allReady(inf); ctx.mark("backends ready again"); await rs.restart(p); await rs.waitForReplicaSynced(p, 60000).catch(() => { }); await sleep(3000)
})
sc(12, "Sentinels down AND Redis primary killed, Sentinels return after 14 s (> 10 x down-after): Sentinel refuses to promote; app stays FAIL CLOSED until the old primary is restored", async (inf, ctx) => {
  const { rs } = inf; const p = await rs.primaryIndex(); for (let i = 0; i < 3; i++) await rs.killSentinel(i); await rs.kill(p); ctx.mark("sentinels down + primary killed"); ctx.killTs = Date.now()
  await sleep(14000); for (let i = 0; i < 3; i++) await rs.restartSentinel(i); ctx.mark("sentinels back"); await sleep(25000)
  const roles = []; for (let i = 0; i < rs.nodes.length; i++) roles.push(rs.alive(i) ? await rs.role(i).catch(() => "?") : "dead")
  ctx.extra.rolesAfter25sWithSentinelsBack = roles; ctx.extra.readyAfter25s = await Promise.all([0, 1, 2].map((i) => ready(inf, i))); ctx.extra.coordinationOutageWindow = [ctx.killTs, Date.now()]
  await rs.restart(p); ctx.mark("OPERATOR: old primary restarted"); await allReady(inf); ctx.mark("backends ready again"); await sleep(3000)
})
sc(6, "restart both Redis replicas (one at a time)", async (inf, ctx) => {
  const { rs } = inf; const p = await rs.primaryIndex(); for (let i = 0; i < rs.nodes.length; i++) if (i !== p) { await rs.kill(i); ctx.mark("replica " + i + " killed"); await sleep(3000); await rs.restart(i); await rs.waitForReplicaSynced(i, 60000); ctx.mark("replica " + i + " synced") } await sleep(3000)
})
sc(7, "step down the MongoDB primary", async (inf, ctx) => { const before = await inf.mongo.primaryIndex(); await inf.mongo.stepDown(); ctx.mark("stepDown issued"); await inf.mongo.waitForPrimary(60000, before); ctx.mark("new primary elected"); await healMongo(inf); await sleep(4000) })
sc(8, "restart (SIGKILL) the MongoDB primary member", async (inf, ctx) => { const p = await inf.mongo.primaryIndex(); await inf.mongo.kill(p); ctx.mark("mongo primary member killed"); await inf.mongo.waitForPrimary(60000, p); ctx.mark("new primary elected"); await sleep(3000); await inf.mongo.spawnMember(p); ctx.mark("member restarted"); await healMongo(inf); await sleep(3000) })
sc(9, "disconnect ALL clients mid-edit (network loss), reconnect later", async (inf, ctx) => { for (const c of ctx.ed.clients) { try { c.s.disconnect() } catch { } } ctx.mark("all client sockets dropped"); await sleep(4000) })
sc(10, "rolling restart of all backends (SIGTERM, one at a time) during collaboration", async (inf, ctx) => { for (let i = 0; i < inf.n; i++) { await inf.cl.stopInstance(i, "SIGTERM"); ctx.mark("be" + i + " stopped (SIGTERM)"); await sleep(1500); await inf.cl.startInstance(i, { ...inf.env, ...(i === 0 ? { ODE_FREEZE: "1" } : {}) }); ctx.mark("be" + i + " back"); await sleep(2500) } })
sc(11, "FULL outage: kill every backend, Redis node, Sentinel and MongoDB member, then recover all", async (inf, ctx) => {
  const { rs, mongo, cl } = inf
  for (let i = 0; i < inf.n; i++) await cl.stopInstance(i, "SIGKILL"); for (let i = 0; i < 3; i++) await rs.killSentinel(i); for (let i = 0; i < rs.nodes.length; i++) await rs.kill(i); for (let i = 0; i < mongo.members.length; i++) await mongo.kill(i)
  ctx.mark("EVERYTHING down"); await sleep(8000)
  for (let i = 0; i < mongo.members.length; i++) await mongo.spawnMember(i); await mongo.waitForPrimary(90000); await mongo.waitForSecondaries(90000); ctx.mark("mongo back")
  for (let i = 0; i < rs.nodes.length; i++) await rs.restart(i); for (let i = 0; i < 3; i++) await rs.restartSentinel(i)
  await until(async () => (await rs.primaryIndex()) >= 0, 90000, "redis primary after full outage"); ctx.mark("redis back")
  for (let i = 0; i < inf.n; i++) await cl.startInstance(i, { ...inf.env, ...(i === 0 ? { ODE_FREEZE: "1" } : {}) }); await allReady(inf); ctx.mark("backends ready"); await sleep(4000)
})

  ; module.exports = { S, ready, allReady, healMongo, healRedis, healBackends, until }
if (require.main === module) (async () => {
  const inf = await boot({ freeze: true }); global.__inf = inf; const smp = new Sampler(inf, 5000); smp.start()
  const out = { config: { users, docs, rate, rest: 4 }, startedAt: new Date().toISOString(), scenarios: [] }
  try {
    for (const s of S) {
      if (only && !only.includes(s.n)) continue
      const t0 = Date.now(); const ed = new Editing(inf, { users, docs, rate, recoverMs: 120000, ackTimeoutMs: 8000 }); const rest = new Rest(inf, { users: 4, rate: 1 })
      const marks = []; const ctx = { ed, extra: {}, mark: (m) => marks.push({ atSec: +((Date.now() - t0) / 1000).toFixed(1), m }) }
      let err = null
      try {
        await ed.setup(); await rest.setup(); ed.run(); rest.run(); const t1 = Date.now(); await sleep(6000)
        const okBefore = ed.ok, tInj = Date.now(); await s.f(inf, ctx)
        await sleep(6000) // post-recovery steady state under load
        const okAfterWindow = ed.ok
        await ed.finish(); await rest.finish()
        // make sure infrastructure is whole before verifying durability
        await healMongo(inf).catch((e) => ctx.mark("healMongo: " + e.message)); await healRedis(inf).catch((e) => ctx.mark("healRedis: " + e.message)); await healBackends(inf); await allReady(inf).catch((e) => ctx.mark("allReady: " + e.message))
        const lastFail = Math.max(0, ...ed.failAt, 0); const firstOkAfterInj = ed.okAt.filter((t) => t > tInj)
        const outage = ctx.extra.coordinationOutageWindow
        const okInOutage = outage ? ed.okAt.filter((t) => t > outage[0] + 2500 && t < outage[1]).length : null
        const verify = await ed.verify()
        const recSorted = [...ed.recoveries].sort((x, y) => x - y)
        out.scenarios.push({
          n: s.n, name: s.name, marks, injectedAtSec: +((tInj - t1) / 1000).toFixed(1), edits: { sent: ed.sent, acked: ed.ok, explicitFailures: ed.fail, failCodes: ed.failCodes, noAckTimeouts: ed.noAck },
          clientRecoveries: { n: ed.recoveries.length, failed: ed.recoveryFailed, p50: recSorted[Math.floor(recSorted.length * 0.5)] ?? null, max: recSorted[recSorted.length - 1] ?? null },
          okAcksDuringTotalCoordinationOutage: okInOutage, rest: { requests: rest.n, statuses: rest.status, unauthorizedWrites: rest.unauthorizedWrites }, consistency: verify, extra: ctx.extra,
          counters: await Promise.all([0, 1, 2].map(async (i) => { try { const m = await (await fetch(inf.cl.url(i) + "/metrics")).json(); const c = m.counters || {}; return { fenceLost: c.collab_fence_lost_total || 0, persistFail: c.collab_persist_failures_total || 0, http5xx: c.http_5xx_total || 0, redisReconn: c.redis_reconnects_total || 0, redisRestarts: c.redis_client_restarts_total || 0 } } catch { return null } })),
          pass: verify.missingAcked === 0 && verify.duplicated === 0 && verify.diverged === 0 && rest.unauthorizedWrites === 0 && ed.recoveryFailed === 0 && (okInOutage === null || okInOutage === 0)
        })
        ed.close()
      } catch (e) { err = String(e && e.stack || e); out.scenarios.push({ n: s.n, name: s.name, marks, error: err, pass: false }); try { await ed.finish(); await rest.finish() } catch { }; await healMongo(inf).catch(() => { }); await healRedis(inf).catch(() => { }); await healBackends(inf).catch(() => { }); await allReady(inf).catch(() => { }) }
      const r = out.scenarios.at(-1); console.log(`#${r.n} ${r.pass ? "PASS" : "FAIL"} ${r.name} ${JSON.stringify(r.edits || r.error)} consistency=${JSON.stringify(r.consistency)} recov=${JSON.stringify(r.clientRecoveries)} outageOk=${r.okAcksDuringTotalCoordinationOutage}`)
      fs.writeFileSync(o.out || "failures.json", JSON.stringify(out, null, 1))
    }
  } finally { await smp.stop(); out.samples = smp.rows; fs.writeFileSync(o.out || "failures.json", JSON.stringify(out, null, 1)); await shutdown(inf); process.exit(0) }
})()
