import * as Y from "yjs"

/**
 * Two-way binding between a Quill editor and a Y.Text.
 *
 * Y.Text uses the same delta format as Quill, so the binding is a thin bridge:
 *  - local Quill edits  -> ytext.applyDelta (tagged with BINDING so we don't echo them back)
 *  - remote Y changes   -> quill.updateContents (applied with source "api")
 * Y.Text mirrors the whole Quill document INCLUDING its final newline (the default
 * `applyDelta` behaviour keeps it; `sanitize:false` would strip it).
 */
export const BINDING = { name: "quill-binding" }

export function bindQuill(quill, ytext) {
  const ydoc = ytext.doc
  let applying = false

  applying = true
  quill.setContents({ ops: ytext.toDelta() }, "silent")
  applying = false

  const onQuill = (delta, _old, source) => {
    if (applying || source === "silent") return
    ydoc.transact(() => ytext.applyDelta(delta.ops), BINDING)
  }
  const onY = (event, transaction) => {
    if (transaction.origin === BINDING) return
    applying = true
    try {
      quill.updateContents({ ops: event.delta }, "api")
    } finally {
      applying = false
    }
  }
  quill.on("text-change", onQuill)
  ytext.observe(onY)

  return {
    destroy() {
      quill.off("text-change", onQuill)
      ytext.unobserve(onY)
    },
  }
}

/** Quill-delta JSON ({ops}) of a Y.Text. */
export const contentOf = (ytext) => ({ ops: ytext.toDelta() })

/** Apply a Y update received from the network (marks it as remote so it is never re-sent). */
export const REMOTE = "remote"
export function applyRemote(ydoc, update) {
  Y.applyUpdate(ydoc, update instanceof Uint8Array ? update : new Uint8Array(update), REMOTE)
}
