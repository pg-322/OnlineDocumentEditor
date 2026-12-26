/**
 * Thin fetch wrapper: adds the bearer token, parses JSON, and throws an
 * Error carrying a user-presentable message plus the HTTP status.
 */
export class ApiError extends Error {
  constructor(message, status) {
    super(message)
    this.name = "ApiError"
    this.status = status
  }
}

// Phase 6: the short-lived access token lives ONLY in page memory (never localStorage). AuthContext keeps it fresh through the HttpOnly refresh cookie.
let liveToken = null, refresher = null
export const setLiveToken = (t) => { liveToken = t }
export const getLiveToken = () => liveToken
export const setRefresher = (fn) => { refresher = fn }

export async function api(apiBaseUrl, token, path, opts = {}) {
  const r = await apiOnce(apiBaseUrl, token, path, opts)
  return r
}

async function apiOnce(apiBaseUrl, token, path, { method = "GET", body, signal, retried = false } = {}) {
  token = liveToken || token
  let res
  try {
    res = await fetch(`${apiBaseUrl}${path}`, {
      method,
      signal,
      headers: {
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    })
  } catch (e) {
    if (e.name === "AbortError") throw e
    throw new ApiError("Can't reach the server. Check your connection and try again.", 0)
  }

  if (res.status === 401 && !retried && refresher && (await refresher())) return apiOnce(apiBaseUrl, token, path, { method, body, signal, retried: true })
  if (res.status === 204) return null

  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const fallback =
      res.status === 401
        ? "Your session has expired. Please sign in again."
        : res.status === 403
          ? "You don't have permission to do that."
          : res.status === 404
            ? "That document couldn't be found."
            : "Something went wrong. Please try again."
    throw new ApiError(data.message || data.error || fallback, res.status)
  }
  return data
}

export async function downloadFile(apiBaseUrl, token, path, fallbackName) {
  const doFetch = () => fetch(`${apiBaseUrl}${path}`, { headers: { Authorization: `Bearer ${liveToken || token}` } }).catch(() => null)
  let res = await doFetch()
  if (res && res.status === 401 && refresher && (await refresher())) res = await doFetch()
  if (!res) throw new ApiError("Can't reach the server.", 0)
  if (!res.ok) {
    const data = await res.json().catch(() => ({}))
    throw new ApiError(data.error || data.message || "Export failed.", res.status)
  }

  const disposition = res.headers.get("Content-Disposition") || ""
  const match = /filename\*=UTF-8''([^;]+)/i.exec(disposition)
  const name = match ? decodeURIComponent(match[1]) : fallbackName

  const url = URL.createObjectURL(await res.blob())
  const a = document.createElement("a")
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export const userIdOf = (user) => (user && (user._id || user.id)) || null
