import * as Y from "yjs"
import { makeAnchor, resolveAnchor, withLivePositions } from "../lib/commentAnchor"

const setup = (text) => {
  const ydoc = new Y.Doc()
  const ytext = ydoc.getText("content")
  ytext.insert(0, text)
  return { ydoc, ytext }
}
const slice = (t, p) => t.toString().slice(p.index, p.index + p.length)

test("anchor follows the text through inserts before and after, and grows for inserts inside", () => {
  const { ydoc, ytext } = setup("alpha BETA gamma\n")
  const a = makeAnchor(ytext, 0, 6, 4)
  ytext.insert(0, "XX ")
  ytext.insert(ytext.length - 1, " tail")
  expect(slice(ytext, resolveAnchor(ydoc, ytext, a))).toBe("BETA")
  const p = resolveAnchor(ydoc, ytext, a)
  ytext.insert(p.index + 2, "--")
  expect(slice(ytext, resolveAnchor(ydoc, ytext, a))).toBe("BE--TA")
})

test("text typed exactly at either edge is outside the anchor", () => {
  const { ydoc, ytext } = setup("alpha BETA gamma\n")
  const a = makeAnchor(ytext, 0, 6, 4)
  ytext.insert(6, ">>")
  const p = resolveAnchor(ydoc, ytext, a)
  ytext.insert(p.index + p.length, "<<")
  expect(slice(ytext, resolveAnchor(ydoc, ytext, a))).toBe("BETA")
})

test("deleting the selection yields null (orphaned); a partial delete shrinks it", () => {
  const { ydoc, ytext } = setup("alpha BETA gamma\n")
  const a = makeAnchor(ytext, 0, 6, 4)
  ytext.delete(6, 2)
  expect(slice(ytext, resolveAnchor(ydoc, ytext, a))).toBe("TA")
  const p = resolveAnchor(ydoc, ytext, a)
  ytext.delete(p.index, p.length)
  expect(resolveAnchor(ydoc, ytext, a)).toBeNull()
})

test("two replicas with concurrent edits resolve the same anchor to the same characters", () => {
  const x = setup("the quick brown fox\n")
  const y = { ydoc: new Y.Doc() }
  y.ytext = y.ydoc.getText("content")
  Y.applyUpdate(y.ydoc, Y.encodeStateAsUpdate(x.ydoc))
  const a = makeAnchor(x.ytext, 0, 10, 5)
  x.ytext.insert(0, "AAA ")
  y.ytext.insert(12, "[mid]")
  y.ytext.delete(4, 3)
  Y.applyUpdate(y.ydoc, Y.encodeStateAsUpdate(x.ydoc))
  Y.applyUpdate(x.ydoc, Y.encodeStateAsUpdate(y.ydoc))
  expect(x.ytext.toString()).toBe(y.ytext.toString())
  expect(resolveAnchor(x.ydoc, x.ytext, a)).toEqual(resolveAnchor(y.ydoc, y.ytext, a))
})

test("withLivePositions: current-epoch anchors are re-resolved, other epochs keep the server's answer, orphans are flagged", () => {
  const { ydoc, ytext } = setup("alpha BETA gamma\n")
  const session = { ydoc, ytext, epoch: 3 }
  const live = { _id: "1", anchor: makeAnchor(ytext, 3, 6, 4), position: { index: 6, length: 4 } }
  const oldEpoch = { _id: "2", anchor: makeAnchor(ytext, 1, 0, 5), position: { index: 99, length: 2 } }
  const legacy = { _id: "3", position: { index: 0, length: 5 } }
  ytext.insert(0, "ZZZ ")
  const out = withLivePositions([live, oldEpoch, legacy], session)
  expect(slice(ytext, out[0].position)).toBe("BETA")
  expect(out[1].position).toEqual({ index: 99, length: 2 })
  expect(out[2]).toBe(legacy)
  ytext.delete(out[0].position.index, 4)
  expect(withLivePositions([live], session)[0]).toMatchObject({ position: null, orphaned: true })
})
