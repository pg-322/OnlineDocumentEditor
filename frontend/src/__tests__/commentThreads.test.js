import { render, screen, fireEvent, waitFor } from "@testing-library/react"
import SidePanel from "../components/SidePanel"

const mk = (over) => ({ _id: "c1", text: "Fix this", userId: { _id: "a1", name: "Ann Author" }, createdAt: new Date().toISOString(), position: { index: 0, length: 3 }, replies: [], ...over })

function renderPanel(props = {}) {
  const handlers = { onResolve: jest.fn().mockResolvedValue(), onDeleteComment: jest.fn().mockResolvedValue(), onReply: jest.fn().mockResolvedValue() }
  render(
    <SidePanel
      quill={null}
      tab="comments"
      onTab={() => {}}
      onClose={() => {}}
      comments={[mk(), mk({ _id: "c2", text: "Already handled", resolved: true, userId: { _id: "b1", name: "Bob" } })]}
      canComment
      draft={null}
      onCommentClick={() => {}}
      currentUserId="a1"
      isOwner={false}
      historyProps={{}}
      {...handlers}
      {...props}
    />
  )
  return handlers
}

test("resolved threads are hidden by default, counted, and can be revealed and re-opened", async () => {
  const h = renderPanel()
  expect(screen.getByText("Fix this")).toBeTruthy()
  expect(screen.queryByText("Already handled")).toBeNull()
  expect(screen.getByText("1", { selector: "span" })).toBeTruthy() // badge counts OPEN threads only
  fireEvent.click(screen.getByRole("button", { name: /Show resolved \(1\)/ }))
  expect(screen.getByText("Already handled")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: /Re-open/ }))
  await waitFor(() => expect(h.onResolve).toHaveBeenCalledWith("c2", false))
})

test("resolving an open thread calls the handler with resolved=true", async () => {
  const h = renderPanel()
  fireEvent.click(screen.getByRole("button", { name: /Resolve/ }))
  await waitFor(() => expect(h.onResolve).toHaveBeenCalledWith("c1", true))
})

test("delete asks for confirmation first, and is offered only to the author or the document owner", async () => {
  const h = renderPanel() // current user a1 authored c1
  fireEvent.click(screen.getByRole("button", { name: "Delete comment by Ann Author" }))
  expect(h.onDeleteComment).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "Delete" }))
  await waitFor(() => expect(h.onDeleteComment).toHaveBeenCalledWith("c1"))
})

test("a non-author, non-owner never sees a delete button", () => {
  renderPanel({ currentUserId: "zzz" })
  expect(screen.queryByRole("button", { name: /Delete comment by/ })).toBeNull()
})

test("the owner can delete a comment written by someone else", () => {
  renderPanel({ currentUserId: "zzz", isOwner: true })
  expect(screen.getByRole("button", { name: "Delete comment by Ann Author" })).toBeTruthy()
})

test("a view-only user can read threads but has no reply / resolve controls", () => {
  renderPanel({ canComment: false, currentUserId: "zzz" })
  expect(screen.getByText("Fix this")).toBeTruthy()
  expect(screen.queryByRole("button", { name: /Resolve/ })).toBeNull()
  expect(screen.queryByRole("button", { name: "Reply" })).toBeNull()
})

test("when every thread is resolved the empty state says so and keeps the toggle", () => {
  renderPanel({ comments: [mk({ resolved: true })] })
  expect(screen.getByText("No open comments")).toBeTruthy()
  expect(screen.getByRole("button", { name: /Show resolved \(1\)/ })).toBeTruthy()
})
