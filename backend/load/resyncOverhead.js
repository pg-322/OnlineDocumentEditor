#!/usr/bin/env node
// Phase 5D: cost of the Phase 5C resynchronisation mechanisms, measured on the real 3-backend / replica-set / Sentinel topology.
//  (1) idle anti-entropy: ONE client re-running yjs-sync with nothing to exchange (what each client does every 30 s)
//  (2) herd: every client syncs at once (what a server-triggered `collab-resync` after a Redis subscriber reconnect makes all clients do)
// MongoDB opcounters are summed over all members; CPU is the backends' CPU ticks over each phase (/proc).
const fs = require("node:fs"), mongoose = require("mongoose")
const { boot, shutdown, Editing } = require("./lib")
const argv = process.argv.slice(2), arg = (k, d) => (argv.includes("--" + k) ? +argv[argv.indexOf("--" + k) + 1] : d)
const users = arg("users", 50), idle = arg("idle", 300), rounds = arg("rounds", 3), out = argv.includes("--out") ? argv[argv.indexOf("--out") + 1] : null
const pct = (a, p) => a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))]
const ticks = (pid) => { const s = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" "); return +s[11] + +s[12] }
async function ops(inf) {
  const c = await mongoose.createConnection(inf.mongo.uri("admin")).asPromise()
  try { const o = (await c.db.admin().serverStatus()).opcounters; return o.query + o.command + o.insert + o.update + o.getmore } finally { await c.close() }
}
;(async () => {
  const inf = await boot({ backends: 3, users: 0 })
  try {
    const ed = new Editing(inf, { users, docs: Math.max(1, Math.floor(users / 2)), rate: 1 }); await ed.setup()
    const c0 = ed.clients[0], res = {}
    let bg0 = await ops(inf); await new Promise((r) => setTimeout(r, idle * 135)); const bgRate = (await ops(inf) - bg0) / (idle * 135) // background ops/ms with NO syncs (heartbeats, replication, sampler)
    const t0 = Date.now(); let a = await ops(inf); const lat = []
    for (let i = 0; i < idle; i++) { const t = performance.now(); const r = await c0.sync(); if (!r.ok) throw new Error("sync " + r.code); lat.push(performance.now() - t); await new Promise((r) => setTimeout(r, 120)) } // paced below the 10/s per-socket sync limit
    let b = await ops(inf)
    res.idleAntiEntropy = { syncs: idle, p50ms: +pct(lat, 0.5).toFixed(2), p95ms: +pct(lat, 0.95).toFixed(2), p99ms: +pct(lat, 0.99).toFixed(2), mongoOpsPerSync: +((b - a - bgRate * (Date.now() - t0)) / idle).toFixed(2), backgroundOpsPerSecNoSyncs: +(bgRate * 1000).toFixed(1) }
    res.projection = { note: "steady state = clients / 30 s", clients100: { syncsPerSec: +(100 / 30).toFixed(2), mongoOpsPerSec: +((100 / 30) * res.idleAntiEntropy.mongoOpsPerSync).toFixed(1) } }
    res.herd = []
    for (let r = 0; r < rounds; r++) {
      a = await ops(inf); const t = performance.now(); const l = []
      await Promise.all(ed.clients.map(async (c) => { const s = performance.now(); const x = await c.sync(); if (!x.ok) throw new Error("herd sync " + x.code); l.push(performance.now() - s) }))
      const wall = performance.now() - t; b = await ops(inf)
      res.herd.push({ clients: ed.clients.length, wallMs: +wall.toFixed(0), p50ms: +pct(l, 0.5).toFixed(0), p95ms: +pct(l, 0.95).toFixed(0), maxMs: +Math.max(...l).toFixed(0), mongoOpsPerSync: +((b - a - bgRate * wall) / ed.clients.length).toFixed(2) })
    }
    console.log(JSON.stringify(res, null, 1)); if (out) fs.writeFileSync(out, JSON.stringify(res, null, 1))
    await ed.finish().catch(() => {})
  } finally { await shutdown(inf) }
})().catch((e) => { console.error(e); process.exit(1) })
