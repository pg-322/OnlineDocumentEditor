// TEST-ONLY preload (node --require / NODE_OPTIONS): appends event-loop-delay percentiles of THIS backend process every 10 s to
// $ODE_ELD_FILE as JSON lines {t, p50, p99, max} (ms). Not part of the product; used by the soak to fill the "event-loop delay" gap.
const { monitorEventLoopDelay } = require("node:perf_hooks"); const fs = require("node:fs")
const f = process.env.ODE_ELD_FILE && `${process.env.ODE_ELD_FILE}.${process.pid}`
if (f) { const h = monitorEventLoopDelay({ resolution: 10 }); h.enable()
  setInterval(() => { const r = { t: Date.now(), p50: +(h.percentile(50) / 1e6).toFixed(1), p99: +(h.percentile(99) / 1e6).toFixed(1), max: +(h.max / 1e6).toFixed(1) }; h.reset(); try { fs.appendFileSync(f, JSON.stringify(r) + "\n") } catch {} }, 10000).unref() }
