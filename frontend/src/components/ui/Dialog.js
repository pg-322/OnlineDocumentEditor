import { useEffect, useId, useRef } from "react"
import { X } from "lucide-react"
import styles from "./ui.module.css"

const FOCUSABLE =
  'a[href], button:not(:disabled), textarea:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])'

/**
 * Accessible modal: role=dialog, labelled, focus trapped, Esc / backdrop to
 * close, focus restored to the opener.
 */
export default function Dialog({ title, onClose, children, footer, width = 440, dismissible = true }) {
  const ref = useRef(null)
  const titleId = useId()

  useEffect(() => {
    const opener = document.activeElement
    const node = ref.current
    const first = node && node.querySelector("[data-autofocus]")
    ;(first || node.querySelector(FOCUSABLE) || node).focus()

    const onKey = (e) => {
      if (e.key === "Escape" && dismissible) {
        e.stopPropagation()
        onClose()
      }
      if (e.key === "Tab" && node) {
        const items = Array.from(node.querySelectorAll(FOCUSABLE))
        if (!items.length) return
        const firstEl = items[0]
        const lastEl = items[items.length - 1]
        if (e.shiftKey && document.activeElement === firstEl) {
          e.preventDefault()
          lastEl.focus()
        } else if (!e.shiftKey && document.activeElement === lastEl) {
          e.preventDefault()
          firstEl.focus()
        }
      }
    }
    document.addEventListener("keydown", onKey, true)
    return () => {
      document.removeEventListener("keydown", onKey, true)
      if (opener && opener.focus) opener.focus()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  return (
    <div
      className={styles.backdrop}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && dismissible) onClose()
      }}
    >
      <div
        ref={ref}
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        style={{ maxWidth: width }}
      >
        <div className={styles.dialogHeader}>
          <h2 id={titleId}>{title}</h2>
          {dismissible && (
            <button type="button" className="icon-btn" onClick={onClose} aria-label="Close dialog">
              <X size={16} />
            </button>
          )}
        </div>
        <div className={styles.dialogBody}>{children}</div>
        {footer && <div className={styles.dialogFooter}>{footer}</div>}
      </div>
    </div>
  )
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel = "Confirm",
  destructive = false,
  busy = false,
  onConfirm,
  onCancel,
}) {
  return (
    <Dialog
      title={title}
      onClose={onCancel}
      width={400}
      footer={
        <>
          <button type="button" className="btn" onClick={onCancel} data-autofocus>
            Cancel
          </button>
          <button
            type="button"
            className={`btn ${destructive ? "btn-danger" : "btn-primary"}`}
            onClick={onConfirm}
            disabled={busy}
          >
            {busy ? "Working…" : confirmLabel}
          </button>
        </>
      }
    >
      <p className={styles.confirmText}>{message}</p>
    </Dialog>
  )
}
