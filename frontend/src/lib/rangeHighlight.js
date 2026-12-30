/**
 * Highlights ranges of the Quill document without touching its content, using
 * the CSS Custom Highlight API (::highlight). Browsers without it simply show
 * no highlight; callers fall back to selecting the range.
 */
export const highlightsSupported =
  typeof CSS !== "undefined" && !!CSS.highlights && typeof window !== "undefined" && typeof window.Highlight !== "undefined"

/** Document text where every embed (image, ...) counts as one character, so indexes match Quill's. */
export function indexedText(quill) {
  return quill
    .getContents()
    .ops.map((op) => (typeof op.insert === "string" ? op.insert : "\u0000"))
    .join("")
}

export function findMatches(text, term, matchCase = false) {
  if (!term) return []
  const hay = matchCase ? text : text.toLowerCase()
  const needle = matchCase ? term : term.toLowerCase()
  const out = []
  let i = 0
  while ((i = hay.indexOf(needle, i)) !== -1) {
    out.push(i)
    i += needle.length
  }
  return out
}

export function domRangeFor(quill, index, length) {
  try {
    const [startLeaf, startOffset] = quill.getLeaf(index)
    const [endLeaf, endOffset] = quill.getLeaf(index + length)
    if (!startLeaf || !endLeaf) return null
    const range = document.createRange()
    range.setStart(startLeaf.domNode, startOffset)
    range.setEnd(endLeaf.domNode, endOffset)
    return range
  } catch {
    return null
  }
}

export function setHighlight(name, quill, spans) {
  if (!highlightsSupported) return
  const ranges = spans.map(({ index, length }) => domRangeFor(quill, index, length)).filter(Boolean)
  if (ranges.length) CSS.highlights.set(name, new window.Highlight(...ranges))
  else CSS.highlights.delete(name)
}

export function clearHighlight(name) {
  if (highlightsSupported) CSS.highlights.delete(name)
}

export function scrollToIndex(quill, index) {
  try {
    const [leaf] = quill.getLeaf(index)
    const node = leaf && leaf.domNode
    const el = node && (node.nodeType === 3 ? node.parentElement : node)
    if (el && el.scrollIntoView) el.scrollIntoView({ block: "center", behavior: "smooth" })
  } catch {
    /* nothing to scroll to */
  }
}

const INLINE_FORMATS = ["bold", "italic", "underline", "strike", "color", "background", "link", "font", "size", "script", "code"]

/** Inline formatting at an index, so replacements keep the look of the text they replace. */
export function inlineFormatAt(quill, index) {
  const all = quill.getFormat(index, 1)
  return Object.fromEntries(Object.entries(all).filter(([k]) => INLINE_FORMATS.includes(k)))
}
