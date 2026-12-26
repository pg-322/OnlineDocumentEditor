// Prints a markdown table of result JSON files:  node load/summarize.js <dir>
const fs = require("fs"), path = require("path"); const dir = process.argv[2]
const rows = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort((a, b) => (parseInt(a.split("-")[1]) - parseInt(b.split("-")[1])) || a.localeCompare(b))
console.log("| run | users/docs | ops/s | ok/failed | reconn | ack p50/p95/p99 ms | sync p50/p95/p99 ms | REST req/s, p50/p95/p99 ms | backend CPU% mean/max | backend RSS MB max | mongod CPU% max | gen lag max ms | consistency (missing/dup/diverged) |")
console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|")
for (const f of rows) { const r = require(path.resolve(dir, f)); if (r.error) { console.log(`| ${f} | ERROR | ${r.error.split("\n")[0]} |`); continue }
  const e = r.editing, s = r.rest, R = r.resources, c = r.consistency
  const cpu = R.backends.map((b) => b.cpuPct && b.cpuPct.mean), cmx = R.backends.map((b) => b.cpuPct && b.cpuPct.max), rss = R.backends.map((b) => b.rssMb && b.rssMb.max)
  console.log(`| ${f.replace(".json", "")} | ${e ? e.editors + "/" + e.docs : "-"} | ${e ? e.opsPerSec : "-"} | ${e ? e.ok + "/" + e.failed : "-"} | ${e ? e.reconnects : "-"} | ${e ? [e.ackLatencyMs.p50, e.ackLatencyMs.p95, e.ackLatencyMs.p99].join("/") : "-"} | ${e ? [e.syncDelayMs.p50, e.syncDelayMs.p95, e.syncDelayMs.p99].join("/") : "-"} | ${s ? s.reqPerSec + ", " + [s.allLatencyMs.p50, s.allLatencyMs.p95, s.allLatencyMs.p99].join("/") : "-"} | ${cpu.join("/")} (max ${Math.max(...cmx)}) | ${Math.max(...rss)} | ${Math.max(...R.mongod.map((m) => (m.cpuPct && m.cpuPct.max) || 0))} | ${R.generatorLagMs && R.generatorLagMs.max} | ${c ? c.missingAcked + "/" + c.duplicated + "/" + c.diverged : "-"} |`) }
