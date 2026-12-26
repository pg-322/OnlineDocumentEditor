import { createContext, useCallback, useContext, useRef, useState } from "react"
import { CheckCircle2, AlertTriangle, Info, X } from "lucide-react"
import styles from "./ui.module.css"

const ToastCtx = createContext(null)

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([])
  const idRef = useRef(0)

  const dismiss = useCallback((id) => setToasts((t) => t.filter((x) => x.id !== id)), [])

  const push = useCallback(
    (message, { type = "info", duration = 4500 } = {}) => {
      const id = ++idRef.current
      setToasts((t) => [...t.slice(-3), { id, message, type }])
      if (duration) setTimeout(() => dismiss(id), duration)
      return id
    },
    [dismiss]
  )

  const api = useRef({})
  api.current.push = push
  api.current.dismiss = dismiss
  api.current.success = (m, o) => push(m, { ...o, type: "success" })
  api.current.error = (m, o) => push(m, { duration: 7000, ...o, type: "error" })

  return (
    <ToastCtx.Provider value={api.current}>
      {children}
      <div className={styles.toasts} role="region" aria-label="Notifications" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`${styles.toast} ${styles[`toast_${t.type}`]}`} role={t.type === "error" ? "alert" : "status"}>
            {t.type === "success" ? <CheckCircle2 size={16} /> : t.type === "error" ? <AlertTriangle size={16} /> : <Info size={16} />}
            <span>{t.message}</span>
            <button type="button" className="icon-btn" onClick={() => dismiss(t.id)} aria-label="Dismiss notification">
              <X size={14} />
            </button>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  )
}

export function useToast() {
  const ctx = useContext(ToastCtx)
  if (!ctx) throw new Error("useToast must be used within ToastProvider")
  return ctx
}
