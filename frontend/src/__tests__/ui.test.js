import { render, screen, fireEvent } from "@testing-library/react"
import Dialog, { ConfirmDialog } from "../components/ui/Dialog"
import Menu, { MenuItem } from "../components/ui/Menu"
import { initialsOf } from "../components/ui/Avatar"
import { findMatches } from "../lib/rangeHighlight"
import { countWords, timeAgo } from "../lib/format"

test("Dialog is an accessible modal that closes on Escape", () => {
  const onClose = jest.fn()
  render(
    <Dialog title="Share" onClose={onClose}>
      <button>Inside</button>
    </Dialog>
  )
  const dialog = screen.getByRole("dialog", { name: "Share" })
  expect(dialog).toHaveAttribute("aria-modal", "true")
  fireEvent.keyDown(document, { key: "Escape" })
  expect(onClose).toHaveBeenCalled()
})

test("ConfirmDialog calls confirm / cancel", () => {
  const onConfirm = jest.fn()
  const onCancel = jest.fn()
  render(<ConfirmDialog title="Delete?" message="Gone forever" confirmLabel="Delete" destructive onConfirm={onConfirm} onCancel={onCancel} />)
  fireEvent.click(screen.getByRole("button", { name: "Delete" }))
  expect(onConfirm).toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
  expect(onCancel).toHaveBeenCalled()
})

test("Menu opens, selects an item and closes", () => {
  const onSelect = jest.fn()
  render(
    <Menu label="Actions" trigger="…">
      <MenuItem onSelect={onSelect}>Open</MenuItem>
    </Menu>
  )
  const trigger = screen.getByRole("button", { name: "Actions" })
  expect(trigger).toHaveAttribute("aria-expanded", "false")
  fireEvent.click(trigger)
  fireEvent.click(screen.getByRole("menuitem", { name: "Open" }))
  expect(onSelect).toHaveBeenCalled()
  expect(screen.queryByRole("menu")).toBeNull()
})

test("helpers", () => {
  expect(initialsOf("Ada Lovelace")).toBe("AL")
  expect(initialsOf("")).toBe("?")
  expect(findMatches("Foo foo FOO", "foo")).toEqual([0, 4, 8])
  expect(findMatches("Foo foo FOO", "foo", true)).toEqual([4])
  expect(countWords("  two words ")).toBe(2)
  expect(timeAgo(new Date().toISOString())).toBe("just now")
})
