#!/usr/bin/env node
// B3.4 soak: sustained mixed load (collab editing + REST + periodic client reconnects) with scheduled real failure injection.
//   node load/soak.js --minutes 30 --users 30 --docs 6 --rate 1 --rest 6 --out evidence/b3/soak.json
const fs = require("node:fs"), os = require("node:os")
const { boot, shutdown, Sampler, lagMonitor, Editing, Rest, sleep } = require("./lib")
const F = require("./failures")
const a = process.argv.slice(2), o = {}; for (let i = 0; i < a.length; i++) if (a[i].startsWith("--")) o[a[i].slice(2)] = a[i + 1]
const minutes = +(o.minutes || 30), users = +(o.users || 30), docs = +(o.docs || 6), rate = +(o.rate || 1), restN = +(o.rest || 6)
const schedule = (o.inject || "5:1,10:3,15:7,20:10,25:5").split(",").map((x) => x.split(":").map(Number)) // [minute, scenario#]
;(async () => {
  const inf = await boot({ freeze: true, eld: true }); global.__inf = inf
  const smp = new Sampler(inf, 10000); const stopLag = lagMonitor(smp); smp.start()
  const ed = new Editing(inf, { users, docs, rate, reconnectEvery: 30, recoverMs: 120000, ackTimeoutMs: 8000 }), rest = new Rest(inf, { users: restN, rate: 0.5 })
  await ed.setup(); await rest.setup(); const t0 = Date.now(); ed.run(); rest.run()
  const injected = []
  const log = (m) => console.log(new Date().toISOString(), m)
  log(`soak start: ${minutes} min, ${users} editors / ${docs} docs @ ${rate}/s, ${restN} REST actors @ 0.5/s`)
  let next = 0
  while (Date.now() - t0 < minutes * 60000) {
    await sleep(5000)
    const m = (Date.now() - t0) / 60000
    if (next < schedule.length && m >= schedule[next][0]) {
      const [, n] = schedule[next++]; const sc = F.S.find((x) => x.n === n); const ti = Date.now(); const marks = []; const ctx = { ed, extra: {}, mark: (x) => marks.push({ atSec: +((Date.now() - ti) / 1000).toFixed(1), m: x }) }
      log(`inject #${n} ${sc.name}`)
      try { await sc.f(inf, ctx); await F.healMongo(inf); await F.healRedis(inf); await F.healBackends(inf); await F.allReady(inf); injected.push({ minute: +m.toFixed(1), n, name: sc.name, marks, extra: ctx.extra, recoveredAfterSec: +((Date.now() - ti) / 1000).toFixed(1) }) }
      catch (e) { injected.push({ minute: +m.toFixed(1), n, name: sc.name, marks, error: String(e) }); log("inject failed: " + e.message) }
    }
    if (Math.round((Date.now() - t0) / 1000) % 300 < 5) log(`t=${Math.round((Date.now() - t0) / 60000)}m sent=${ed.sent} ok=${ed.ok} fail=${ed.fail} noAck=${ed.noAck} rest=${rest.n}`)
  }
  await ed.finish(); await rest.finish(); const secs = (Date.now() - t0) / 1000
  await F.healMongo(inf).catch(() => {}); await F.healRedis(inf).catch(() => {}); await F.healBackends(inf).catch(() => {}); await F.allReady(inf).catch(() => {})
  await smp.stop(); stopLag(); const verify = await ed.verify()
  const eld = []; for (const f of fs.readdirSync("/tmp").filter((x) => x.startsWith(`ode-eld-${process.pid}.`))) eld.push({ file: f, rows: fs.readFileSync("/tmp/" + f, "utf8").trim().split("\n").map((l) => JSON.parse(l)) })
  const res = { config: { minutes, users, docs, rate, restActors: restN, rate_rest: 0.5, reconnectEvery: 30, inject: schedule }, hardware: { cpus: os.cpus().length, memGB: +(os.totalmem() / 2 ** 30).toFixed(1) }, actualDurationSec: Math.round(secs), startedAt: new Date(t0).toISOString(),
    editing: { sent: ed.sent, acked: ed.ok, explicitFailures: ed.fail, failCodes: ed.failCodes, noAckTimeouts: ed.noAck, reconnects: ed.reconnects, recoveries: ed.recoveries.length, recoveryFailed: ed.recoveryFailed, ack: ed.ack.summary(), sync: ed.sync.summary() },
    rest: { requests: rest.n, perOp: rest.summary(), statuses: rest.status, unauthorizedWrites: rest.unauthorizedWrites }, consistency: verify, injected, eld, samples: smp.rows }
  fs.writeFileSync(o.out || "soak.json", JSON.stringify(res, null, 1)); log("soak done " + JSON.stringify({ editing: res.editing, consistency: verify, unauth: rest.unauthorizedWrites }))
  await shutdown(inf); process.exit(0)
})().catch((e) => { console.error("SOAK ERROR", e); process.exit(1) })
