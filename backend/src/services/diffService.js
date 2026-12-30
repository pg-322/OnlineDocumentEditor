const { diffWordsWithSpace } = require("diff")
const { plainText, EMBED } = require("./textStats")

const MAX_COMBINED_CHARS = 2_000_000
const TIMEOUT_MS = 4000

class DiffTooLargeError extends Error {}

const label = (s) => s.replace(new RegExp(EMBED, "g"), "[image]")
const words = (s) => (s.trim() ? s.trim().split(/\s+/).length : 0)

/**
 * Word-level text comparison of two deltas.
 * Returns { segments: [{ type: "equal"|"insert"|"delete", text, replaced? }], stats }.
 * A deletion directly followed by an insertion is a *change*: both segments get
 * replaced: true so the UI can present them as a pair.
 * Formatting-only differences (bold, headings, ...) are not reported.
 */
function diffDeltas(fromDelta, toDelta) {
  const a = plainText(fromDelta)
  const b = plainText(toDelta)
  if (a === b) {
    return { segments: [{ type: "equal", text: label(a) }], stats: { insertedWords: 0, removedWords: 0, changed: 0, identical: true } }
  }
  if (a.length + b.length > MAX_COMBINED_CHARS) {
    throw new DiffTooLargeError("These versions are too large to compare.")
  }

  const parts = diffWordsWithSpace(a, b, { timeout: TIMEOUT_MS })
  if (!parts) throw new DiffTooLargeError("These versions differ too much to compare quickly.")

  const segments = parts.map((p) => ({
    type: p.added ? "insert" : p.removed ? "delete" : "equal",
    text: label(p.value),
  }))

  let insertedWords = 0
  let removedWords = 0
  let changed = 0
  segments.forEach((seg, i) => {
    if (seg.type === "insert") insertedWords += words(seg.text)
    if (seg.type === "delete") {
      removedWords += words(seg.text)
      const next = segments[i + 1]
      if (next && next.type === "insert") {
        seg.replaced = true
        next.replaced = true
        changed += 1
      }
    }
  })

  return {
    segments,
    stats: { insertedWords, removedWords, changed, identical: a === b },
  }
}

module.exports = { diffDeltas, DiffTooLargeError }
