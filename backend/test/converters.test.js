const test = require("node:test")
const assert = require("node:assert/strict")
const { deltaToHtml, deltaToMarkdown, safeFilename } = require("../src/services/deltaConverters")

const delta = {
  ops: [
    { insert: "Title" }, { insert: "\n", attributes: { header: 2 } },
    { insert: "Hello " }, { insert: "world", attributes: { italic: true, link: "https://e.test" } }, { insert: "\n" },
    { insert: "one" }, { insert: "\n", attributes: { list: "ordered" } },
    { insert: "two" }, { insert: "\n", attributes: { list: "ordered" } },
    { insert: "bullet" }, { insert: "\n", attributes: { list: "bullet" } },
  ],
}

test("deltaToHtml escapes text and maps structure", () => {
  const html = deltaToHtml({ ops: [{ insert: "<img src=x onerror=alert(1)>\n" }] })
  assert.ok(!html.includes("<img"))
  assert.match(html, /&lt;img/)
  const full = deltaToHtml(delta)
  assert.match(full, /<h2>Title<\/h2>/)
  assert.match(full, /<ol>\s*<li>one<\/li>\s*<li>two<\/li>\s*<\/ol>/)
  assert.match(full, /<ul>/)
})

test("deltaToHtml blocks javascript: links", () => {
  const html = deltaToHtml({ ops: [{ insert: "x", attributes: { link: "javascript:alert(1)" } }, { insert: "\n" }] })
  assert.ok(!html.includes("javascript:"))
})

test("deltaToMarkdown numbers lists and keeps links", () => {
  const md = deltaToMarkdown(delta)
  assert.match(md, /## Title/)
  assert.match(md, /\[\*world\*\]\(https:\/\/e\.test\)/)
  assert.match(md, /1\. one\n2\. two\n- bullet/)
})

test("safeFilename strips unsafe characters", () => {
  assert.equal(safeFilename('a/b:"c"\r\n', "pdf"), "a b c.pdf")
  assert.equal(safeFilename("", "md"), "document.md")
})

test("converters tolerate empty / malformed content", () => {
  assert.equal(deltaToHtml(""), "")
  assert.equal(deltaToMarkdown(undefined), "\n")
})
