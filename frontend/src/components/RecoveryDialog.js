import { History, TriangleAlert } from "lucide-react"
import Dialog from "./ui/Dialog"
import { countWords } from "../lib/format"
import { plainTextOf } from "../lib/textOf"
import styles from "../styles/RecoveryDialog.module.css"

const REASONS = {
  "newer-server": "The saved document has changed since this draft was made (for example, a collaborator saved edits).",
  restored: "The document was restored to an earlier version after this draft was made.",
}

/**
 * Shown when unsaved local edits are found for a document. The user must
 * choose explicitly; nothing is applied or deleted automatically.
 */
export default function RecoveryDialog({ draft, kind, reason, serverContent, busy, waiting, onRecover, onDiscard }) {
  const draftText = plainTextOf(draft.content)
  const stale = kind === "stale"
  const merge = stale && reason === "newer-server" && !!(draft.baseContent && draft.baseContent.ops)
  const savedAt = draft.savedAt ? new Date(draft.savedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "earlier"

  return (
    <Dialog
      title="Recover unsaved changes?"
      dismissible={false}
      width={520}
      onClose={onDiscard}
      footer={
        <>
          <button type="button" className="btn" onClick={onDiscard} disabled={busy}>
            Discard draft
          </button>
          <button type="button" className="btn btn-primary" onClick={onRecover} disabled={busy || waiting} data-autofocus title={waiting ? "Waiting for the connection to the server" : undefined}>
            {busy ? "Recovering…" : waiting ? "Connecting…" : merge ? "Merge my changes" : stale ? "Recover anyway" : "Recover draft"}
          </button>
        </>
      }
    >
      <div className={styles.lead}>
        <History size={16} />
        <span>
          Unsaved edits from <strong>{savedAt}</strong> were found on this device. They never reached the server.
        </span>
      </div>

      {stale && (
        <div className={styles.warn} role="alert">
          <TriangleAlert size={14} />
          <span>
            {REASONS[reason] || REASONS["newer-server"]}{" "}
            {merge
              ? "Recovering merges your unsaved edits into the current text, so other people’s changes are kept."
              : "Recovering will replace the current saved text with your draft."}{" "}
            The current version is saved as a checkpoint first, so you can get it back from History.
          </span>
        </div>
      )}

      <div className={styles.cols}>
        <div>
          <div className={styles.label}>Your draft · {countWords(draftText).toLocaleString()} words</div>
          <pre className={styles.preview}>{draftText.trim().slice(0, 600) || "(empty)"}</pre>
        </div>
        <div>
          <div className={styles.label}>Saved on server · {countWords(plainTextOf(serverContent)).toLocaleString()} words</div>
          <pre className={styles.preview}>{plainTextOf(serverContent).trim().slice(0, 600) || "(empty)"}</pre>
        </div>
      </div>
    </Dialog>
  )
}
