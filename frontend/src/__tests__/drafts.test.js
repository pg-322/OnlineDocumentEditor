import { saveDraft, loadDraft, clearDraft, pruneDrafts, classifyDraft } from "../lib/drafts"

const delta = (t) => ({ ops: [{ insert: t + "\n" }] })

beforeEach(() => window.localStorage.clear())

test("save / load / clear round trip", () => {
  expect(loadDraft("a")).toBeNull()
  expect(saveDraft("a", { content: delta("hi"), baseUpdatedAt: "2026-01-01T00:00:00.000Z", epoch: 2 })).toBe(true)
  const d = loadDraft("a")
  expect(d.content).toEqual(delta("hi"))
  expect(d.epoch).toBe(2)
  expect(typeof d.savedAt).toBe("number")
  clearDraft("a")
  expect(loadDraft("a")).toBeNull()
})

test("corrupt or malformed drafts are ignored and removed", () => {
  window.localStorage.setItem("ode_draft_v1:x", "{not json")
  expect(loadDraft("x")).toBeNull()
  window.localStorage.setItem("ode_draft_v1:y", JSON.stringify({ content: "string" }))
  expect(loadDraft("y")).toBeNull()
  expect(window.localStorage.getItem("ode_draft_v1:y")).toBeNull()
})

test("a full or unavailable storage reports failure instead of throwing", () => {
  const spy = jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("quota", "QuotaExceededError")
  })
  expect(saveDraft("q", { content: delta("big") })).toBe(false)
  spy.mockRestore()
})

test("prune drops old drafts and caps the count", () => {
  const now = Date.now()
  saveDraft("old", { content: delta("o") })
  const raw = JSON.parse(window.localStorage.getItem("ode_draft_v1:old"))
  raw.savedAt = now - 40 * 24 * 3600 * 1000
  window.localStorage.setItem("ode_draft_v1:old", JSON.stringify(raw))
  for (let i = 0; i < 25; i++) saveDraft("d" + i, { content: delta("x" + i) })
  pruneDrafts(now)
  expect(loadDraft("old")).toBeNull()
  const left = Object.keys(window.localStorage).filter((k) => k.startsWith("ode_draft_v1:"))
  expect(left.length).toBe(20)
})

describe("classifyDraft", () => {
  const server = { content: delta("server"), updatedAt: "2026-02-02T10:00:00.000Z", restoreCount: 0 }
  const draft = (over = {}) => ({ content: delta("local"), baseUpdatedAt: "2026-02-02T10:00:00.000Z", epoch: 0, savedAt: 1, ...over })

  test("no draft", () => expect(classifyDraft(null, server).kind).toBe("none"))
  test("identical to the server copy", () => expect(classifyDraft(draft({ content: delta("server") }), server).kind).toBe("identical"))
  test("server unchanged since the draft's base -> recover", () => expect(classifyDraft(draft(), server).kind).toBe("recover"))
  test("same instant in a different format still matches", () =>
    expect(classifyDraft(draft({ baseUpdatedAt: "2026-02-02T15:30:00+05:30" }), server).kind).toBe("recover"))
  test("server saved after the draft's base -> stale, never silently recoverable", () => {
    const r = classifyDraft(draft({ baseUpdatedAt: "2026-02-02T09:00:00.000Z" }), server)
    expect(r).toEqual({ kind: "stale", reason: "newer-server" })
  })
  test("document restored since the draft -> stale", () =>
    expect(classifyDraft(draft(), { ...server, restoreCount: 1 })).toEqual({ kind: "stale", reason: "restored" }))
  test("unknown base is treated as stale", () =>
    expect(classifyDraft(draft({ baseUpdatedAt: null }), server).kind).toBe("stale"))
})
