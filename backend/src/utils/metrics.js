/*
 * Tiny in-process metrics registry (counters, gauges, simple histograms).
 * Names are fixed strings chosen by the code; labels are limited to a small
 * enum (never document ids, user ids, emails or content), so the output is
 * safe to expose to a monitoring system.
 */
const counters = new Map()
const gauges = new Map()
const hist = new Map()

const inc = (name, by = 1) => counters.set(name, (counters.get(name) || 0) + by)
const set = (name, v) => gauges.set(name, v)
const add = (name, by) => gauges.set(name, (gauges.get(name) || 0) + by)
const observe = (name, v) => {
  const h = hist.get(name) || { count: 0, sum: 0, max: 0 }
  h.count += 1
  h.sum += v
  if (v > h.max) h.max = v
  hist.set(name, h)
}

function snapshot() {
  return {
    counters: Object.fromEntries(counters),
    gauges: Object.fromEntries(gauges),
    histograms: Object.fromEntries(Array.from(hist, ([k, h]) => [k, { count: h.count, sum: Math.round(h.sum), max: Math.round(h.max), avg: h.count ? Math.round(h.sum / h.count) : 0 }])),
  }
}

/** Prometheus text exposition of the same data. */
function prometheus() {
  const lines = []
  for (const [k, v] of counters) lines.push(`# TYPE ode_${k} counter`, `ode_${k} ${v}`)
  for (const [k, v] of gauges) lines.push(`# TYPE ode_${k} gauge`, `ode_${k} ${v}`)
  for (const [k, h] of hist) lines.push(`# TYPE ode_${k} summary`, `ode_${k}_count ${h.count}`, `ode_${k}_sum ${Math.round(h.sum)}`)
  return lines.join("\n") + "\n"
}

const reset = () => { counters.clear(); gauges.clear(); hist.clear() }

module.exports = { inc, set, add, observe, snapshot, prometheus, reset }
