const { AsyncLocalStorage } = require("node:async_hooks")

/*
 * Which document lock (and which durable fencing token) is the CURRENT async call chain running under?
 *
 * coordination.withLock() runs the locked function inside run(); every persistence call made on that call chain
 * (even through helpers that were never passed the lock) can ask current(documentId) for its fencing token.
 * A write that needs a token and finds none is refused (fail closed) while Redis coordination is enforced.
 */
const als = new AsyncLocalStorage()
let enforcing = false

module.exports = {
  /** Run fn with `lock` registered for documentId (nested locks on other documents stay visible). */
  run(documentId, lock, fn) {
    const parent = als.getStore()
    const map = new Map(parent || [])
    map.set(String(documentId), lock)
    return als.run(map, fn)
  },
  current(documentId) {
    const map = als.getStore()
    return map ? map.get(String(documentId)) : undefined
  },
  /** coordination sets this when Redis (standalone or Sentinel) is configured: from then on unfenced writes are refused. */
  setEnforcing(v) {
    enforcing = !!v
  },
  isEnforcing: () => enforcing,
}
