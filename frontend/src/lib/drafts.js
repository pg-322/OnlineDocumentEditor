/**
 * Local draft backup for unsaved edits (survives refresh / crash / closed tab).
 *
 * A draft is only ever *offered* back to the user (see classifyDraft); it is
 * never applied automatically, and it is removed only after the server has
 * confirmed a save that contains it, or the user discards it.
 */
const PREFIX = "ode_draft_v1:"
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
const MAX_DRAFTS = 20

const valid = (d) => d && typeof d === "object" && d.content && Array.isArray(d.content.ops)

const MAX_BASE_CHARS = 1_000_000 // keep drafts small: the merge base is optional

export function saveDraft(docId, { content, baseUpdatedAt, baseHash, baseContent, epoch }) {
  try {
    const record = { content, baseUpdatedAt: baseUpdatedAt || null, baseHash: baseHash || null, epoch: epoch || 0, savedAt: Date.now() }
    // The last server-confirmed content lets recovery MERGE the draft into newer server content
    // instead of replacing it (see rebaseDraft).
    if (baseContent && Array.isArray(baseContent.ops) && JSON.stringify(baseContent).length < MAX_BASE_CHARS) record.baseContent = baseContent
    window.localStorage.setItem(PREFIX + docId, JSON.stringify(record))
    return true
  } catch {
    return false // quota exceeded / storage unavailable: the server copy is still authoritative
  }
}

export function loadDraft(docId) {
  try {
    const raw = window.localStorage.getItem(PREFIX + docId)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!valid(parsed)) {
      clearDraft(docId)
      return null
    }
    return parsed
  } catch {
    return null
  }
}

export function clearDraft(docId) {
  try {
    window.localStorage.removeItem(PREFIX + docId)
  } catch {
    /* nothing to clear */
  }
}

/** Drop drafts older than 30 days and keep at most 20 (newest). */
export function pruneDrafts(now = Date.now()) {
  try {
    const entries = []
    for (let i = 0; i < window.localStorage.length; i++) {
      const key = window.localStorage.key(i)
      if (!key || !key.startsWith(PREFIX)) continue
      let savedAt = 0
      try {
        savedAt = JSON.parse(window.localStorage.getItem(key)).savedAt || 0
      } catch {
        /* corrupt entry: treated as oldest */
      }
      entries.push({ key, savedAt })
    }
    entries.sort((a, b) => b.savedAt - a.savedAt)
    entries.forEach((e, i) => {
      if (i >= MAX_DRAFTS || now - e.savedAt > MAX_AGE_MS) window.localStorage.removeItem(e.key)
    })
  } catch {
    /* ignore */
  }
}

/**
 * Order-independent fingerprint of a Quill delta (attribute key order is not significant).
 * Used to tell "the server still has exactly the content this draft was based on".
 */
function canonical(v) {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]"
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}"
  return JSON.stringify(v)
}
export function hashContent(content) {
  const str = canonical(Array.isArray(content && content.ops) ? content.ops : [])
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return `${str.length}:${h.toString(16)}`
}

const opsOf = (d) => (d && Array.isArray(d.ops) ? d.ops : [])
export const sameContent = (a, b) => JSON.stringify(opsOf(a)) === JSON.stringify(opsOf(b))

/**
 * Decide what to do with a draft found when a document is opened.
 *   none       no draft
 *   identical  draft equals the server copy: nothing to recover (clear it)
 *   recover    server is unchanged since the draft's base: draft is strictly newer
 *   stale      server changed (or was restored) since the draft's base:
 *              recovering would replace newer server content, so warn first
 */
export function classifyDraft(draft, server) {
  if (!valid(draft)) return { kind: "none" }
  if (sameContent(draft.content, server.content)) return { kind: "identical" }
  if ((draft.epoch || 0) !== (server.restoreCount || 0)) return { kind: "stale", reason: "restored" }
  // Phase 3 drafts carry a fingerprint of the last server-confirmed content: if the server
  // still has exactly that, nobody else has changed anything and the draft is safe to recover.
  if (draft.baseHash) {
    return hashContent(server.content) === draft.baseHash ? { kind: "recover" } : { kind: "stale", reason: "newer-server" }
  }
  const t = (v) => (v ? new Date(v).getTime() : NaN)
  if (t(draft.baseUpdatedAt) !== t(server.updatedAt)) return { kind: "stale", reason: "newer-server" }
  return { kind: "recover" }
}

/**
 * Three-way merge for recovering a draft when the server moved on:
 *   base    = content the server last confirmed before the user's unsaved edits
 *   draft   = what the user had on screen
 *   current = what the server (and everybody else) has now
 * Returns the delta to apply to `current` so that the user's own edits land on top of
 * everyone else's changes, instead of discarding them.
 */
export function rebaseDraft(Delta, baseOps, draftOps, currentOps) {
  const base = new Delta(baseOps)
  const mine = base.diff(new Delta(draftOps))
  const theirs = base.diff(new Delta(currentOps))
  return theirs.transform(mine, true)
}
