import { AlertTriangle, Check, CloudOff, Eye, Loader2, Pencil } from "lucide-react"
import { timeAgo } from "../lib/format"
import styles from "../styles/TextEditor.module.css"

/** One pill that answers "is my work safe?": offline > error > saving > unsaved > saved. */
export default function EditorStatus({ conn, saveState, saveError, lastSaved, readOnly, onRetry }) {
  let icon
  let label
  let tone = ""
  let title

  if (readOnly) {
    icon = <Eye size={13} />
    label = "View only"
    title = "You can read this document but not edit it."
  } else if (conn !== "online") {
    icon = <CloudOff size={13} />
    label = conn === "connecting" ? "Connecting…" : saveState === "dirty" ? "Offline · changes kept" : "Offline"
    tone = styles.warn
    title = "Not connected to the server. Edits are kept here and merge automatically when you reconnect."
  } else if (saveState === "error") {
    icon = <AlertTriangle size={13} />
    label = "Couldn’t save"
    tone = styles.bad
    title = `${saveError || "Save failed"}. Retrying automatically.`
  } else if (saveState === "saving") {
    icon = <Loader2 size={13} className={styles.spin} />
    label = "Saving…"
  } else if (saveState === "dirty") {
    icon = <Pencil size={13} />
    label = "Unsaved changes"
  } else {
    icon = <Check size={13} />
    label = "Saved"
    tone = styles.ok
    title = lastSaved ? `Last saved ${timeAgo(lastSaved)}` : "All changes saved"
  }

  return (
    <div className={`${styles.status} ${tone}`} role="status" aria-live="polite" title={title}>
      {icon}
      <span>{label}</span>
      {saveState === "error" && conn === "online" && !readOnly && (
        <button type="button" className={styles.statusRetry} onClick={onRetry}>
          Retry
        </button>
      )}
    </div>
  )
}
