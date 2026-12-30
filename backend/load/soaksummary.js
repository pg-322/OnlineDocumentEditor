// node load/soaksummary.js <soak.json>  -> trend table (first vs last 5 minutes) + injected events
const r = require(require("path").resolve(process.argv[2])); const rows = r.samples; const T = rows.at(-1).t
const win = (a, b) => rows.filter((x) => x.t >= a && x.t < b)
const mean = (v) => { v = v.filter((x) => x != null && !isNaN(x)); return v.length ? +(v.reduce((x, y) => x + y, 0) / v.length).toFixed(1) : null }
const mx = (v) => { v = v.filter((x) => x != null); return v.length ? Math.max(...v) : null }
const W = [["min 1-5", win(60, 300)], ["min 13-17", win(780, 1020)], ["last 5 min", win(T - 300, T + 1)]]
console.log("duration s:", r.actualDurationSec, "samples:", rows.length)
for (const [n, w] of W) console.log(n.padEnd(11), "be RSS MB mean", [0, 1, 2].map((i) => mean(w.map((x) => x.be[i] && x.be[i].rssMb))).join("/"), "| be fds", [0, 1, 2].map((i) => mean(w.map((x) => x.be[i] && x.be[i].fds))).join("/"), "| be CPU%", [0, 1, 2].map((i) => mean(w.map((x) => x.be[i] && x.be[i].cpu))).join("/"), "| redis keys max", mx(w.flatMap((x) => x.redis.map((y) => y.keys))), "| redis usedMB max", mx(w.flatMap((x) => x.redis.map((y) => y.usedMb))), "| redis clients max", mx(w.flatMap((x) => x.redis.map((y) => y.clients))), "| mongo conns max", mx(w.map((x) => x.mongoConn)), "| mongod RSS", [0, 1, 2].map((i) => mean(w.map((x) => x.mongo[i] && x.mongo[i].rssMb))).join("/"), "| gen lag max", mx(w.map((x) => x.genLagMs)))
console.log("peak RSS per backend MB:", [0, 1, 2].map((i) => mx(rows.map((x) => x.be[i] && x.be[i].rssMb))).join("/"), " peak fds:", [0, 1, 2].map((i) => mx(rows.map((x) => x.be[i] && x.be[i].fds))).join("/"))
const t0 = Date.parse(r.startedAt)
for (const f of r.eld) { const rs = f.rows; const q = (a, b) => rs.filter((x) => (x.t - t0) / 1000 >= a && (x.t - t0) / 1000 < b); const g = (w) => `${mean(w.map((x) => x.p99))}/${mx(w.map((x) => x.max))}`; console.log(f.file, "rows", rs.length, "ELD p99-mean/max ms (incl. 10 ms probe floor): first5", g(q(0, 300)), "last5", g(q(T - 300, T + 9999)), "overall max", mx(rs.map((x) => x.max))) }
for (const i of r.injected) console.log(`min ${i.minute} #${i.n} recoveredAfter ${i.recoveredAfterSec}s ${i.error || ""}`)
console.log("editing", JSON.stringify(r.editing)); console.log("consistency", JSON.stringify(r.consistency), "unauthorizedWrites", r.rest.unauthorizedWrites)
console.log("REST statuses non-2xx/expected:", JSON.stringify(Object.fromEntries(Object.entries(r.rest.statuses).filter(([k]) => !/:(200|201|404)$/.test(k)))))
console.log("final counters", JSON.stringify(rows.at(-1).be.map((b) => b && { fenceLost: b.fenceLost, persistFail: b.persistFail, http5xx: b.http5xx })))
