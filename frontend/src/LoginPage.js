import { useEffect, useRef, useState } from "react"
import { useNavigate } from "react-router-dom"
import { FileText, ShieldCheck, Users, History } from "lucide-react"
import { useAuth } from "./AuthContext"
import styles from "./styles/LoginPage.module.css"

const GOOGLE_CLIENT_ID = process.env.REACT_APP_GOOGLE_CLIENT_ID
const API_BASE_URL = process.env.REACT_APP_API_BASE_URL || "http://localhost:3000"

/**
 * Renders the Google Sign-In button. The Google script loads asynchronously,
 * so wait for it instead of assuming it is ready on first render.
 */
function useGoogleButton(containerRef, onCredential) {
  const handler = useRef(onCredential)
  handler.current = onCredential
  const [state, setState] = useState(GOOGLE_CLIENT_ID ? "loading" : "unconfigured")

  useEffect(() => {
    if (!GOOGLE_CLIENT_ID) return
    let tries = 0
    const timer = setInterval(() => {
      tries += 1
      if (window.google && window.google.accounts && containerRef.current) {
        clearInterval(timer)
        // Replay protection: ask the backend for a single-use nonce and have Google embed it in the ID token. If the request fails the
        // button still works (the backend decides whether a missing nonce is acceptable: GOOGLE_NONCE).
        const setup = async () => {
          let nonce
          try {
            const r = await fetch(`${API_BASE_URL}/auth/nonce`, { method: "POST" })
            if (r.ok) nonce = (await r.json()).nonce
          } catch (_) { /* proceed without */ }

          if (!containerRef.current) return

          window.google.accounts.id.initialize({
            client_id: GOOGLE_CLIENT_ID,
            ...(nonce ? { nonce } : {}),
            callback: (response) => response.credential && Promise.resolve(handler.current(response.credential)).finally(() => setup()), // a nonce is single-use: get a fresh one
          })

          window.google.accounts.id.renderButton(containerRef.current, {
            type: "standard",
            theme: "filled_black",
            size: "large",
            shape: "rectangular",
            text: "continue_with",
            width: 280,
          })
          setState("ready")
          setTimeout(() => {
            if (containerRef.current && containerRef.current.children.length === 0) {
              setState("blocked")
            }
          }, 1500)
        }
        setup()
      } else if (tries > 100) {
        clearInterval(timer)
        setState("failed")
      }
    }, 100)
    return () => clearInterval(timer)
  }, [containerRef])

  return state
}

export default function LoginPage() {
  const { loginWithGoogleIdToken, user } = useAuth()
  const navigate = useNavigate()
  const [error, setError] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const buttonRef = useRef(null)

  useEffect(() => {
    if (user) navigate("/", { replace: true })
  }, [user, navigate])

  const state = useGoogleButton(buttonRef, async (credential) => {
    try {
      setSubmitting(true)
      setError("")
      await loginWithGoogleIdToken(credential)
      navigate("/", { replace: true })
    } catch (e) {
      setError(e.message)
    } finally {
      setSubmitting(false)
    }
  })

  return (
    <div className={styles.page}>
      <main className={styles.card}>
        <span className={styles.logo}>
          <FileText size={26} strokeWidth={2} />
        </span>
        <h1>Welcome to Docs</h1>
        <p className={styles.sub}>Write, review and ship documents together, in real time.</p>

        <div className={styles.buttonSlot}>
          {state === "loading" && <div className="spinner" aria-label="Loading sign-in" />}
          <div ref={buttonRef} className={styles.google} hidden={state !== "ready"} />
          {state === "failed" && (
            <div className={styles.notice} role="alert">
              Google sign-in couldn’t load. Check your connection or ad blocker, then{" "}
              <button type="button" className={styles.link} onClick={() => window.location.reload()}>
                reload
              </button>
              .
            </div>
          )}
          {state === "blocked" && (
            <div className={styles.notice} role="alert">
              Google sign-in button could not render.
              <ul style={{ margin: "6px 0 0 16px", padding: 0, textAlign: "left", fontSize: "12px", lineHeight: "1.4" }}>
                <li>Disable AdBlocker or Brave Shields for localhost</li>
                <li>Add <code>{window.location.origin}</code> to Google Cloud Console <b>Authorized JavaScript origins</b></li>
              </ul>
            </div>
          )}
          {state === "unconfigured" && (
            <div className={styles.notice} role="alert">
              Sign-in isn’t configured. Set <code>REACT_APP_GOOGLE_CLIENT_ID</code> in <code>frontend/.env</code>.
            </div>
          )}
        </div>

        {submitting && <div className={styles.status} role="status">Signing you in…</div>}
        {error && (
          <div className={styles.error} role="alert">
            {error}
          </div>
        )}

        <ul className={styles.features} aria-label="Highlights">
          <li>
            <Users size={14} /> Live collaboration with presence
          </li>
          <li>
            <History size={14} /> Autosave that never loses a word
          </li>
          <li>
            <ShieldCheck size={14} /> Private by default, shared by invitation
          </li>
        </ul>
      </main>
    </div>
  )
}
