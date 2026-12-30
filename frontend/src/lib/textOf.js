/** Plain text of a Quill delta (embeds are skipped). */
export function plainTextOf(delta) {
  const ops = delta && Array.isArray(delta.ops) ? delta.ops : []
  return ops.map((op) => (typeof op.insert === "string" ? op.insert : " ")).join("")
}
