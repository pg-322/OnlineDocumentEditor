import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import ShareModal from "../ShareModal"

const people = () => ({
  owner: { _id: "o1", name: "Olive Owner", email: "o@x.test" },
  collaborators: [
    { user: { _id: "u1", name: "Eddie Editor", email: "e@x.test" }, role: "editor" },
    { user: { _id: "u2", name: "Vera Viewer", email: "v@x.test" }, role: "viewer" },
  ],
})

let calls
function mockServer(handler) {
  calls = []
  global.fetch = jest.fn(async (url, opts = {}) => {
    const path = url.replace("http://api", "")
    const method = opts.method || "GET"
    const body = opts.body ? JSON.parse(opts.body) : undefined
    calls.push({ method, path, body })
    const [status, json] = handler({ method, path, body })
    return { ok: status < 400, status, json: async () => json }
  })
}
const open = () => render(<ShareModal documentId="d1" token="t" apiBaseUrl="http://api" onClose={() => {}} />)

test("shows each collaborator's role in a selector; the owner row is fixed", async () => {
  mockServer(() => [200, people()])
  open()
  const sel = await screen.findByLabelText("Permission for Eddie Editor")
  expect(sel.value).toBe("editor")
  expect(screen.getByLabelText("Permission for Vera Viewer").value).toBe("viewer")
  expect(screen.getByText("Owner")).toBeTruthy()
  expect(screen.queryByLabelText("Permission for Olive Owner")).toBeNull()
})

test("changing a role calls PATCH, updates immediately and confirms", async () => {
  mockServer(({ method }) => (method === "PATCH" ? [200, { role: "viewer" }] : [200, people()]))
  open()
  fireEvent.change(await screen.findByLabelText("Permission for Eddie Editor"), { target: { value: "viewer" } })
  await waitFor(() => expect(calls.some((c) => c.method === "PATCH" && c.path === "/documents/d1/share/u1" && c.body.role === "viewer")).toBe(true))
  await waitFor(() => expect(screen.getByLabelText("Permission for Eddie Editor").value).toBe("viewer"))
  expect((await screen.findByRole("status")).textContent).toMatch(/Eddie Editor can now view/)
})

test("a failed change shows the server's message and restores the real role", async () => {
  mockServer(({ method }) => (method === "PATCH" ? [403, { message: "Only owner can modify sharing" }] : [200, people()]))
  open()
  fireEvent.change(await screen.findByLabelText("Permission for Eddie Editor"), { target: { value: "viewer" } })
  expect((await screen.findByRole("alert")).textContent).toMatch(/Only owner can modify sharing/)
  await waitFor(() => expect(screen.getByLabelText("Permission for Eddie Editor").value).toBe("editor"))
})

test("ownership transfer asks for confirmation first, then PATCHes role=owner", async () => {
  mockServer(({ method }) => (method === "PATCH" ? [200, { role: "owner" }] : [200, people()]))
  open()
  fireEvent.change(await screen.findByLabelText("Permission for Eddie Editor"), { target: { value: "owner" } })
  expect(calls.some((c) => c.method === "PATCH")).toBe(false) // nothing sent yet
  expect(screen.getByRole("alertdialog").textContent).toMatch(/become an editor/)
  fireEvent.click(screen.getByText("Transfer ownership"))
  await waitFor(() => expect(calls.some((c) => c.method === "PATCH" && c.body.role === "owner")).toBe(true))
  expect(await screen.findByText(/is now the owner/)).toBeTruthy()
})

test("cancelling the ownership confirmation sends nothing", async () => {
  mockServer(() => [200, people()])
  open()
  fireEvent.change(await screen.findByLabelText("Permission for Vera Viewer"), { target: { value: "owner" } })
  fireEvent.click(screen.getByText("Cancel"))
  expect(screen.queryByRole("alertdialog")).toBeNull()
  expect(calls.some((c) => c.method === "PATCH")).toBe(false)
})

test("an invitation can be sent with the comment-only permission", async () => {
  mockServer(({ method }) => (method === "POST" ? [200, { message: "Collaborator added" }] : [200, people()]))
  open()
  await screen.findByLabelText("Permission for Eddie Editor")
  fireEvent.change(screen.getByLabelText("Invite by email"), { target: { value: "new@x.test" } })
  fireEvent.change(screen.getByLabelText("Permission"), { target: { value: "commenter" } })
  fireEvent.click(screen.getByRole("button", { name: "Invite" }))
  await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.path === "/documents/d1/share" && c.body.role === "commenter" && c.body.email === "new@x.test")).toBe(true))
})
