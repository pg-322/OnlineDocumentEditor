#!/usr/bin/env node
// Phase 5D: cost of the per-request session check. Sequential REST requests against ONE backend (real mongod replica set, redis, sentinels);
// reports client-observed latency and the MongoDB operations each request caused (serverStatus opcounters delta, all three members summed).
// Run the same file from the B3 tree and the 5D tree and compare:   node load/sessionOverhead.js [--n 1500] [--out file.json]
const fs = require("node:fs"), mongoose = require("mongoose")
const { boot, shutdown } = require("./lib")
const argv = process.argv.slice(2), n = +(argv[argv.indexOf("--n") + 1] || 1500), out = argv.includes("--out") ? argv[argv.indexOf("--out") + 1] : null
const pct = (a, p) => a.slice().sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))]
async function ops(inf) {
  const conn = await mongoose.createConnection(inf.mongo.uri("admin")).asPromise()
  try { const s = await conn.db.admin().serverStatus(); const o = s.opcounters; return { query: o.query, command: o.command, insert: o.insert, update: o.update, getmore: o.getmore } } finally { await conn.close() }
}
;(async () => {
  const inf = await boot({ backends: 1, users: 0 })
  try {
    const u = await inf.cl.newUser("overhead"), api = inf.cl.api(0, u)
    const created = await api("POST", "/documents", { title: "overhead" }); const id = (created.body || created.json || created)._id || (created.body || created.json || created).id
    const cases = { "GET /documents/:id (auth + access)": ["GET", `/documents/${id}`], "GET /documents (auth + list)": ["GET", "/documents"], "GET /health (no auth)": ["GET", "/health"] }
    const res = {}
    for (const [name, [m, p]] of Object.entries(cases)) {
      for (let i = 0; i < 50; i++) await api(m, p) // warm-up
      const before = await ops(inf); const lat = []
      for (let i = 0; i < n; i++) { const t = process.hrtime.bigint(); const r = await api(m, p); lat.push(Number(process.hrtime.bigint() - t) / 1e6); if (r.status !== 200) throw new Error(name + " status " + r.status) }
      const after = await ops(inf)
      const d = Object.fromEntries(Object.keys(before).map((k) => [k, +((after[k] - before[k]) / n).toFixed(2)]))
      res[name] = { n, p50: +pct(lat, 0.5).toFixed(2), p95: +pct(lat, 0.95).toFixed(2), p99: +pct(lat, 0.99).toFixed(2), mean: +(lat.reduce((a, b) => a + b, 0) / n).toFixed(2), mongoOpsPerRequest: d }
      console.log(name, JSON.stringify(res[name]))
    }
    if (out) fs.writeFileSync(out, JSON.stringify(res, null, 1))
  } finally { await shutdown(inf) }
})().catch((e) => { console.error(e); process.exit(1) })
