import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react"
import { getLiveToken, setLiveToken, setRefresher } from "./lib/api"

const AuthContext = createContext(null)

const STORAGE_KEY = "ode_auth"

const API_BASE_URL =
  process.env.REACT_APP_API_BASE_URL || "http://localhost:3000"

const SOCKET_URL =
  process.env.REACT_APP_SOCKET_URL || API_BASE_URL || "http://localhost:3000"

// Phase 6 session model: the server keeps the session in an HttpOnly, path-scoped refresh cookie that page scripts cannot read. The page only ever holds
// a 15-minute access token IN MEMORY (module variable in lib/api.js), renewed through POST /auth/refresh (credentials + X-ODE-CSRF header).
// localStorage no longer holds any credential; a pre-Phase-6 stored token is exchanged once for a cookie session and then deleted.
const CSRF = { "X-ODE-CSRF": "1" }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const withLock = (fn) => (navigator.locks && navigator.locks.request ? navigator.locks.request("ode-refresh", fn) : fn()) // one refresh at a time across tabs

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null)
  const [token, setToken] = useState(null) // stable for the whole sign-in (gates UI/effects); the CURRENT access token is lib/api.js getLiveToken()
  const [loading, setLoading] = useState(true)
  const timer = useRef(null)

  const apply = useCallback((data) => {
    setLiveToken(data.token)
    setUser(data.user)
    setToken((prev) => prev || data.token)
    clearTimeout(timer.current)
    const ms = Math.max(5000, ((data.expiresIn || 900) * 0.8) * 1000)
    timer.current = setTimeout(() => { refresh() }, ms) // eslint-disable-line no-use-before-define
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  /** Exchange the cookie (or a legacy stored token, once) for a new access token. Returns true on success. */
  const refresh = useCallback(() => withLock(async () => {
    let legacy = null
    try { const raw = window.localStorage.getItem(STORAGE_KEY); legacy = raw && JSON.parse(raw).token } catch { /* ignore */ }
    for (let attempt = 0; attempt < 3; attempt++) {
      let res
      try {
        res = await fetch(`${API_BASE_URL}/auth/refresh`, { method: "POST", credentials: "include", headers: { ...CSRF, ...(legacy ? { Authorization: `Bearer ${legacy}` } : {}) } })
      } catch { await sleep(1000 * (attempt + 1)); continue } // network blip: keep the session, retry
      if (res.status === 409) { await sleep(800); continue } // another tab just rotated the cookie
      if (res.ok) {
        apply(await res.json())
        try { window.localStorage.removeItem(STORAGE_KEY) } catch { /* ignore */ }
        return true
      }
      if (res.status === 401 || res.status === 403) break
      await sleep(1000)
    }
    return false
  }), [apply])

  useEffect(() => {
    setRefresher(async () => {
      const ok = await refresh()
      if (!ok) { clearTimeout(timer.current); setLiveToken(null); setUser(null); setToken(null) }
      return ok
    })
    let cancelled = false
    refresh().finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true; clearTimeout(timer.current); setRefresher(null) }
  }, [refresh])

  const handleAuthSuccess = (data) => { apply(data); try { window.localStorage.removeItem(STORAGE_KEY) } catch { /* ignore */ } }

  const logout = useCallback(() => {
    clearTimeout(timer.current)
    setLiveToken(null)
    setUser(null)
    setToken(null)
    try { window.localStorage.removeItem(STORAGE_KEY) } catch { /* ignore */ }
  }, [])

  /** User-initiated sign out: ends every session of the account on the server (all backend instances, live sockets, the refresh cookie), then locally. */
  const signOut = useCallback(() => {
    const live = getLiveToken() || token
    fetch(`${API_BASE_URL}/auth/logout`, { method: "POST", credentials: "include", keepalive: true, headers: { ...CSRF, ...(live ? { Authorization: `Bearer ${live}` } : {}) } }).catch(() => {})
    logout()
  }, [token, logout])

  const loginWithGoogleIdToken = async (idToken) => {
    const res = await fetch(`${API_BASE_URL}/auth/google`, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ idToken }),
    })

    if (!res.ok) {
      const errorBody = await res.json().catch(() => ({}))
      const message =
        errorBody.message || "Failed to authenticate with Google"
      throw new Error(message)
    }

    const data = await res.json()
    handleAuthSuccess(data)
  }

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        loading,
        loginWithGoogleIdToken,
        logout,
        signOut,
        apiBaseUrl: API_BASE_URL,
        socketUrl: SOCKET_URL,
      }}
    >
      {children}
    </AuthContext.Provider>
  )
}

export function useAuth() {
  const ctx = useContext(AuthContext)
  if (!ctx) {
    throw new Error("useAuth must be used within an AuthProvider")
  }
  return ctx
}

