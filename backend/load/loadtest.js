#!/usr/bin/env node
// B3 load test CLI.  Example:  node load/loadtest.js --users 10 --docs 2 --rate 2 --duration 60 --rest 4 --out /tmp/l10.json
// Options (all also readable from env LOAD_<NAME>): users docs rate duration rest restRate reconnectEvery backends warmup out keepSocketLimits
const fs = require("node:fs"), os = require("node:os")
const { boot, shutdown, Sampler, lagMonitor, Editing, Rest, allHist, sleep } = require("./lib")
const a = process.argv.slice(2), opt = {}
for (let i = 0; i < a.length; i++) if (a[i].startsWith("--")) { const k = a[i].slice(2); const v = a[i + 1] && !a[i + 1].startsWith("--") ? a[++i] : "1"; opt[k] = isNaN(v) ? v : +v }
const g = (k, d) => (opt[k] !== undefined ? opt[k] : process.env["LOAD_" + k.toUpperCase()] !== undefined ? +process.env["LOAD_" + k.toUpperCase()] : d)
const cfg = { users: g("users", 10), docs: g("docs", 2), rate: g("rate", 2), duration: g("duration", 60), rest: g("rest", 0), restRate: g("restRate", 1), reconnectEvery: g("reconnectEvery", 0), backends: g("backends", 3), keepSocketLimits: !!g("keepSocketLimits", 0), out: opt.out || process.env.LOAD_OUT }
function pstats(rows) { const f = (get) => { const v = rows.map(get).filter((x) => x != null); return v.length ? { mean: +(v.reduce((x, y) => x + y, 0) / v.length).toFixed(1), max: +Math.max(...v).toFixed(1) } : null }; return f }
;(async () => {
  const hw = { cpus: os.cpus().length, model: os.cpus()[0].model, memGB: +(os.totalmem() / 2 ** 30).toFixed(1), node: process.version, platform: os.platform() + " " + os.release() }
  const inf = await boot(cfg); const smp = new Sampler(inf, 5000); const stopLag = lagMonitor(smp)
  let result
  try {
    const ed = cfg.users > 0 ? new Editing(inf, { users: cfg.users, docs: cfg.docs, rate: cfg.rate, reconnectEvery: cfg.reconnectEvery }) : null
    const rest = cfg.rest > 0 ? new Rest(inf, { users: cfg.rest, rate: cfg.restRate }) : null
    if (ed) await ed.setup(); if (rest) await rest.setup()
    await sleep(2000); smp.start(); const t0 = Date.now()
    if (ed) ed.run(); if (rest) rest.run()
    await sleep(cfg.duration * 1000)
    if (ed) await ed.finish(); if (rest) await rest.finish()
    const secs = (Date.now() - t0) / 1000; await smp.stop()
    const ver = ed ? await ed.verify() : null
    const rows = smp.rows, bePids = [0, 1, 2].slice(0, cfg.backends)
    const res = {
      config: cfg, hardware: hw, processes: { backends: cfg.backends, redis: 3, sentinels: 3, mongod: 3 }, limitsRaised: inf.limits, startedAt: new Date(t0).toISOString(), durationSec: +secs.toFixed(1),
      editing: ed && { editors: ed.clients.length, docs: ed.docs.length, editorsPerDoc: ed.per, sent: ed.sent, ok: ed.ok, failed: ed.fail, failCodes: ed.failCodes, opsPerSec: +(ed.ok / secs).toFixed(1), reconnects: ed.reconnects, ackLatencyMs: ed.ack.summary(), syncDelayMs: ed.sync.summary() },
      rest: rest && { requests: rest.n, reqPerSec: +(rest.n / secs).toFixed(1), allLatencyMs: allHist(rest).summary(), perOp: rest.summary(), statuses: rest.status, unauthorizedWrites: rest.unauthorizedWrites, restoresOk: rest.restoreOk },
      consistency: ver,
      resources: {
        backends: bePids.map((_, i) => ({ i, cpuPct: pstats(rows)((r) => r.be[i] && r.be[i].cpu), rssMb: pstats(rows)((r) => r.be[i] && r.be[i].rssMb), fds: pstats(rows)((r) => r.be[i] && r.be[i].fds) })),
        redis: [0, 1, 2].map((i) => ({ i, cpuPct: pstats(rows)((r) => r.redis[i] && r.redis[i].cpu), usedMb: pstats(rows)((r) => r.redis[i] && r.redis[i].usedMb), clients: pstats(rows)((r) => r.redis[i] && r.redis[i].clients), keys: pstats(rows)((r) => r.redis[i] && r.redis[i].keys) })),
        mongod: [0, 1, 2].map((i) => ({ i, cpuPct: pstats(rows)((r) => r.mongo[i] && r.mongo[i].cpu), rssMb: pstats(rows)((r) => r.mongo[i] && r.mongo[i].rssMb) })),
        mongoConnections: pstats(rows)((r) => r.mongoConn), loadavg1: pstats(rows)((r) => r.loadavg), generatorLagMs: pstats(rows)((r) => r.genLagMs),
      },
      counters: rows.length ? rows[rows.length - 1].be.map((b) => b && { http5xx: b.http5xx, fenceLost: b.fenceLost, persistFail: b.persistFail, redisUp: b.redisUp, redisReconn: b.redisReconn, socketRateLimited: b.sockRL }) : [],
      samples: rows,
    }
    result = res
    if (ed) ed.close()
  } catch (e) { result = { config: cfg, error: String(e && e.stack || e) } }
  stopLag(); await shutdown(inf)
  const slim = { ...result }; delete slim.samples
  console.log(JSON.stringify(slim, null, 1))
  if (cfg.out) fs.writeFileSync(cfg.out, JSON.stringify(result, null, 1))
  process.exit(result.error ? 1 : 0)
})()
