import * as Y from "yjs"

/*
 * Durable comment anchors. A comment is attached to Yjs RELATIVE positions (they name the characters,
 * not offsets), so the anchored range follows the text through concurrent inserts and deletes on every
 * client. The start sticks to the first selected character, the end to the last one: text typed right at
 * either edge is outside the comment, text typed inside it extends it.
 */
const toB64 = (u8) => {
  let s = ""
  for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i])
  return btoa(s)
}
const fromB64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))

export function makeAnchor(ytext, epoch, index, length) {
  return {
    start: toB64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(ytext, index, 0))),
    end: toB64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(ytext, index + length, -1))),
    epoch,
  }
}

/** Current { index, length } of an anchor in this document, or null when its text is gone. */
export function resolveAnchor(ydoc, ytext, anchor) {
  try {
    const s = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(fromB64(anchor.start)), ydoc)
    const e = Y.createAbsolutePositionFromRelativePosition(Y.decodeRelativePosition(fromB64(anchor.end)), ydoc)
    if (!s || !e || s.type !== ytext || e.type !== ytext || e.index <= s.index) return null
    return { index: s.index, length: e.index - s.index }
  } catch {
    return null
  }
}

/**
 * Comments as the editor should show them right now: live-resolved against the local document when the
 * anchor belongs to the current epoch, otherwise as the server last resolved them.
 */
export function withLivePositions(comments, session) {
  if (!session || !session.ydoc) return comments
  const ytext = session.ytext
  return comments.map((c) => {
    if (!c.anchor || c.anchor.epoch !== session.epoch) return c
    const pos = resolveAnchor(session.ydoc, ytext, c.anchor)
    return pos ? { ...c, position: pos, orphaned: false } : { ...c, position: null, orphaned: true }
  })
}
