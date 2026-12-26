// Phase 6: the SPA must never persist a credential; it holds a short-lived access token in memory and renews it through the HttpOnly refresh cookie.
import { render, screen, waitFor, act } from "@testing-library/react"
import { AuthProvider, useAuth } from "../AuthContext"
import { api, getLiveToken, setLiveToken } from "../lib/api"

function Probe() {
  const a = useAuth()
  return <div><span data-testid="state">{a.loading ? "loading" : a.user ? "in:" + a.user.email : "out"}</span><button onClick={a.signOut}>out</button></div>
}
const json = (status, body) => ({ ok: status < 300, status, json: async () => body })
let calls
beforeEach(() => { calls = []; window.localStorage.clear(); setLiveToken(null) })

test("cookie session: refresh on load signs in, sends credentials + CSRF header, and stores NOTHING in localStorage", async () => {
  global.fetch = jest.fn(async (url, opts) => { calls.push([url, opts]); return json(200, { token: "ACCESS1", expiresIn: 900, user: { email: "a@x.test" } }) })
  render(<AuthProvider><Probe /></AuthProvider>)
  await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("in:a@x.test"))
  const [url, opts] = calls[0]
  expect(url).toMatch(/\/auth\/refresh$/); expect(opts.credentials).toBe("include"); expect(opts.headers["X-ODE-CSRF"]).toBe("1"); expect(opts.headers.Authorization).toBeUndefined()
  expect(getLiveToken()).toBe("ACCESS1")
  expect(JSON.stringify({ ...window.localStorage })).not.toMatch(/ACCESS1/)
})

test("migration: a legacy stored token is exchanged once and then deleted from localStorage", async () => {
  window.localStorage.setItem("ode_auth", JSON.stringify({ token: "LEGACY.JWT.TOKEN", user: { email: "old@x.test" } }))
  global.fetch = jest.fn(async (url, opts) => { calls.push([url, opts]); return json(200, { token: "ACCESS2", expiresIn: 900, user: { email: "old@x.test" } }) })
  render(<AuthProvider><Probe /></AuthProvider>)
  await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("in:old@x.test"))
  expect(calls[0][1].headers.Authorization).toBe("Bearer LEGACY.JWT.TOKEN")
  expect(window.localStorage.getItem("ode_auth")).toBeNull()
})

test("no session (401): signed out, no retry storm", async () => {
  global.fetch = jest.fn(async () => json(401, { message: "No session" }))
  render(<AuthProvider><Probe /></AuthProvider>)
  await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("out"))
  expect(global.fetch).toHaveBeenCalledTimes(1)
})

test("a 409 (another tab just rotated the cookie) is retried and succeeds", async () => {
  let n = 0
  global.fetch = jest.fn(async () => (++n === 1 ? json(409, { retry: true }) : json(200, { token: "ACCESS3", expiresIn: 900, user: { email: "r@x.test" } })))
  render(<AuthProvider><Probe /></AuthProvider>)
  await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("in:r@x.test"), { timeout: 4000 })
  expect(n).toBe(2)
})

test("sign out calls /auth/logout with credentials + CSRF header and clears the in-memory token", async () => {
  global.fetch = jest.fn(async (url, opts) => { calls.push([url, opts]); return json(200, { token: "ACCESS4", expiresIn: 900, user: { email: "o@x.test" } }) })
  render(<AuthProvider><Probe /></AuthProvider>)
  await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("in:o@x.test"))
  await act(async () => { screen.getByText("out").click() })
  const lo = calls.find(([u]) => /\/auth\/logout$/.test(u))
  expect(lo[1].credentials).toBe("include"); expect(lo[1].headers["X-ODE-CSRF"]).toBe("1"); expect(lo[1].headers.Authorization).toBe("Bearer ACCESS4")
  expect(screen.getByTestId("state").textContent).toBe("out"); expect(getLiveToken()).toBeNull()
})

test("api(): a 401 triggers one refresh and one retry with the new token; a second 401 surfaces", async () => {
  setLiveToken("OLD")
  const seen = []
  global.fetch = jest.fn(async (url, opts) => {
    if (/\/auth\/refresh$/.test(url)) { setLiveToken("NEW"); return json(200, { token: "NEW", expiresIn: 900, user: {} }) }
    seen.push(opts.headers.Authorization); return seen.length === 1 ? json(401, { message: "Session ended" }) : json(200, { ok: 1 })
  })
  const { setRefresher } = require("../lib/api")
  setRefresher(async () => { setLiveToken("NEW"); return true })
  expect(await api("http://x", null, "/documents")).toEqual({ ok: 1 })
  expect(seen).toEqual(["Bearer OLD", "Bearer NEW"])
  setRefresher(async () => true); global.fetch = jest.fn(async () => json(401, { message: "nope" }))
  await expect(api("http://x", null, "/documents")).rejects.toMatchObject({ status: 401 })
  setRefresher(null)
})
