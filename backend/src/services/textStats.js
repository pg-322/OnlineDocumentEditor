/** Plain-text helpers for Quill deltas. Embeds (images, ...) become U+FFFC. */
const EMBED = "￼"

function plainText(delta) {
  const ops = (delta && Array.isArray(delta.ops) && delta.ops) || []
  return ops.map((op) => (typeof op.insert === "string" ? op.insert : EMBED)).join("")
}

function isBlank(delta) {
  return plainText(delta).replace(/[\s]+/g, "") === ""
}

function stats(delta) {
  const text = plainText(delta).replace(new RegExp(EMBED, "g"), " ")
  const trimmed = text.trim()
  return {
    words: trimmed ? trimmed.split(/\s+/).length : 0,
    chars: Math.max(0, text.replace(/\n$/, "").length),
  }
}

function snippetOf(delta, max = 160) {
  return plainText(delta).replace(new RegExp(EMBED, "g"), " ").replace(/\s+/g, " ").trim().slice(0, max)
}

/** Structural equality of two deltas (undefined / "" count as empty). */
function sameContent(a, b) {
  const ops = (d) => (d && Array.isArray(d.ops) ? d.ops : [])
  return JSON.stringify(ops(a)) === JSON.stringify(ops(b))
}

module.exports = { plainText, isBlank, stats, snippetOf, sameContent, EMBED }
