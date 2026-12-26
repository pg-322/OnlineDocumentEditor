const Document = require("../models/Document")
const lockContext = require("./lockContext")
const metrics = require("../utils/metrics")
const log = require("../utils/logger")

/*
 * Durable fencing authority (Phase 5B / B2).
 *
 *  Redis gives MUTUAL EXCLUSION IN THE COMMON CASE (a lease). It is never the authority for what may be written:
 *  a lease can be lost while its holder is paused, and a Redis failover can drop an acknowledged lock key (and any
 *  Redis-side counter) and hand the same token value out again (see test/integration/sentinelPremise.test.js).
 *
 *  The authority is Document.collabFence in MongoDB, a counter that only ever grows:
 *    - every successful lock acquisition does  $inc collabFence  (w:"majority") and the holder keeps the returned value;
 *    - every durable write the holder makes is a CONDITIONAL, SINGLE-DOCUMENT (hence atomic) MongoDB update whose
 *      filter contains  collabFence == <my token>  and  restoreCount == <the epoch I am working in>;
 *    - once any other holder has acquired, the counter is larger, so every later write of the old holder matches 0 documents.
 *
 *  What is and is not guaranteed is written down in B2_VERIFICATION.md ("Fencing model").
 */

class FenceLostError extends Error {
  constructor(documentId, what, detail) {
    super(`fencing token is no longer current (${what})`)
    this.code = "FENCE_LOST"
    this.documentId = String(documentId)
    this.what = what
    if (detail) this.detail = detail
  }
}

const WRITE_CONCERN = { w: "majority" }
const epochFilter = (epoch) => (epoch ? epoch : { $in: [0, null] }) // documents created before restoreCount existed have no field

/** Take the next fencing token for a document (called by coordination right after the Redis lease is won). null = no such document. */
async function acquire(documentId) {
  if (!/^[0-9a-f]{24}$/i.test(String(documentId))) return null // a lock on something that is not a document has nothing to fence
  const d = await Document.findOneAndUpdate(
    { _id: documentId },
    { $inc: { collabFence: 1 } },
    { returnDocument: "after", projection: { collabFence: 1 }, timestamps: false, writeConcern: WRITE_CONCERN }
  )
  return d ? d.collabFence : null
}

/** The lock context of this call chain, or an error when coordination is enforced and there is none (fail closed). */
function holder(documentId, what = "write") {
  const lock = lockContext.current(documentId)
  if (lock) return lock
  if (lockContext.isEnforcing()) throw new FenceLostError(documentId, what, "no lock held by this call chain")
  return null
}

/** Filter fragment that makes an update conditional on the caller still holding the highest fencing token. */
function fenceFilter(documentId, what) {
  const lock = holder(documentId, what)
  if (!lock || !lock.enforced) return {}
  return { collabFence: lock.fence == null ? -1 : lock.fence } // -1 matches nothing: no document existed when the lock was taken
}

function lost(documentId, what, detail) {
  metrics.inc("collab_fence_lost_total")
  log.warn("fence.lost", { documentId: String(documentId), what, detail })
  return new FenceLostError(documentId, what, detail)
}

/**
 * Atomic proof of ownership: succeeds only if, at the instant MongoDB executes it, the caller's token is still the
 * highest AND the document is still in `epoch`. $max on collabHeadSeq makes it a real, majority-acknowledged write
 * (not a read): it is used right before a log row is inserted ("claim") and right before it is acknowledged ("commit").
 */
async function assertHolder(documentId, epoch, seq, what, { durable = true } = {}) {
  const lock = holder(documentId, what)
  if (!lock || !lock.enforced) return
  const r = await Document.updateOne(
    { _id: documentId, collabFence: lock.fence == null ? -1 : lock.fence, restoreCount: epochFilter(epoch) },
    { $max: { collabHeadSeq: seq || 0 } },
    // A CLAIM (durable:false) only has to prove ownership at this instant: the write that acknowledges (the commit) and the token
    // acquisition are majority writes, so a claim made on a deposed primary can never lead to an acknowledgement. A claim that
    // waited for a majority would also stall every insert behind it while a majority is unavailable.
    { timestamps: false, writeConcern: durable ? WRITE_CONCERN : { w: 1 } }
  )
  if (r.matchedCount !== 1) throw lost(documentId, what, { epoch, seq })
}

/**
 * Conditional single-document update: filter + (fence, epoch). Returns the updated document, or null when the extra
 * filter simply did not match (e.g. nothing to do). Throws FenceLostError when the fencing token is no longer current;
 * returns null with `stale: "epoch"` semantics through the caller when only the epoch moved (see staleEpoch()).
 */
async function guardedUpdate(documentId, epoch, extraFilter, update, { select = "_id", what = "update", timestamps } = {}) {
  const lock = holder(documentId, what)
  const filter = { _id: documentId, restoreCount: epochFilter(epoch), ...(extraFilter || {}), ...(lock && lock.enforced ? fenceFilter(documentId, what) : {}) }
  const doc = await Document.findOneAndUpdate(filter, update, { returnDocument: "after", projection: select, writeConcern: WRITE_CONCERN, ...(timestamps === false ? { timestamps: false } : {}) })
  if (doc) return doc
  if (lock && lock.enforced) {
    // Diagnose (read only, decisions below are all "do not write"): token lost, epoch moved, or nothing to do?
    const now = await Document.findById(documentId).select("collabFence restoreCount").lean()
    if (!now) return null
    if ((now.collabFence ?? 0) !== lock.fence) throw lost(documentId, what, { mine: lock.fence, current: now.collabFence })
  }
  return null
}

module.exports = { FenceLostError, acquire, holder, fenceFilter, assertHolder, guardedUpdate, epochFilter, WRITE_CONCERN }
