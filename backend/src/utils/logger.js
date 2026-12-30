/**
 * Minimal structured (JSON-lines) logger.
 *
 * Never pass document content, Yjs update bytes, tokens or passwords: fields
 * with sensitive names are dropped and long strings are truncated as a
 * second line of defence. Silence with LOG_LEVEL=silent (tests do).
 */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 }
const SENSITIVE = /token|password|secret|authorization|cookie|content|data|update|delta|ops|text|credential|email/i

let sink = (line) => process.stdout.write(line + "\n")

const threshold = () => LEVELS[process.env.LOG_LEVEL || "info"] ?? LEVELS.info

function clean(fields = {}) {
  const out = {}
  for (const [k, v] of Object.entries(fields)) {
    if (SENSITIVE.test(k)) continue
    if (v instanceof Error) out[k] = v.message
    else if (typeof v === "string") out[k] = v.length > 200 ? v.slice(0, 200) + "…" : v
    else if (typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v
    else if (v !== undefined) out[k] = String(v).slice(0, 200)
  }
  return out
}

function log(level, event, fields) {
  if (LEVELS[level] < threshold()) return
  sink(JSON.stringify({ t: new Date().toISOString(), level, event, ...clean(fields) }))
}

module.exports = {
  debug: (e, f) => log("debug", e, f),
  info: (e, f) => log("info", e, f),
  warn: (e, f) => log("warn", e, f),
  error: (e, f) => log("error", e, f),
  /** Test hook: capture log lines instead of writing to stdout. Returns a restore function. */
  setSink(fn) {
    const prev = sink
    sink = fn
    return () => {
      sink = prev
    }
  },
}
