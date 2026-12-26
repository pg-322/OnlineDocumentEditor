/**
 * Small, dependency-free converters for Quill deltas ({ ops: [...] }).
 * Supports the formats the editor can produce: headings, bold, italic,
 * underline, strike, links, lists, blockquote, code-block, alignment,
 * and images (embedded data/URL images are kept in HTML, noted in Markdown).
 */

const escapeHtml = (s) =>
  String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")

function safeUrl(url) {
  return /^(https?:|mailto:|data:image\/)/i.test(String(url || "")) ? url : "#"
}

/** Split ops into lines: [{ runs: [{text, attrs} | {image}], attrs }] */
function toLines(delta) {
  const ops = (delta && Array.isArray(delta.ops) && delta.ops) || []
  const lines = []
  let runs = []

  for (const op of ops) {
    if (typeof op.insert === "string") {
      const parts = op.insert.split("\n")
      parts.forEach((part, i) => {
        if (part) runs.push({ text: part, attrs: op.attributes || {} })
        if (i < parts.length - 1) {
          lines.push({ runs, attrs: op.attributes || {} })
          runs = []
        }
      })
    } else if (op.insert && op.insert.image) {
      runs.push({ image: op.insert.image })
    } else if (op.insert && typeof op.insert === "object") {
      // Embeds this exporter cannot draw (video, formula, anything else) are NAMED, never silently dropped.
      const kind = Object.keys(op.insert)[0] || "embed"
      const v = op.insert[kind]
      runs.push({ embed: { kind, value: typeof v === "string" ? v : JSON.stringify(v) } })
    }
  }
  if (runs.length) lines.push({ runs, attrs: {} })
  return lines
}

const COLOR = /^(#[0-9a-f]{3,8}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)|[a-z]{3,20})$/i
function runToHtml(run) {
  if (run.embed) return `<span class="embed">[${escapeHtml(run.embed.kind)}: ${escapeHtml(run.embed.value)}]</span>`
  if (run.image) return `<img src="${escapeHtml(safeUrl(run.image))}" alt="" />`
  const a = run.attrs || {}
  let html = escapeHtml(run.text)
  if (a.code) html = `<code>${html}</code>`
  if (a.bold) html = `<strong>${html}</strong>`
  if (a.italic) html = `<em>${html}</em>`
  if (a.underline) html = `<u>${html}</u>`
  if (a.strike) html = `<s>${html}</s>`
  if (a.script === "sub") html = `<sub>${html}</sub>`
  if (a.script === "super") html = `<sup>${html}</sup>`
  const style = []
  if (typeof a.color === "string" && COLOR.test(a.color)) style.push(`color:${a.color}`)
  if (typeof a.background === "string" && COLOR.test(a.background)) style.push(`background-color:${a.background}`)
  if (style.length) html = `<span style="${style.join(";")}">${html}</span>`
  if (a.link) html = `<a href="${escapeHtml(safeUrl(a.link))}">${html}</a>`
  return html
}

function deltaToHtml(delta) {
  const lines = toLines(delta)
  const out = []
  const listStack = [] // open list tags, one per nesting level ("ol" | "ul")
  let codeBuffer = null

  const closeList = (to = 0) => {
    while (listStack.length > to) out.push(`</${listStack.pop()}>`)
  }
  const closeCode = () => {
    if (codeBuffer) out.push(`<pre><code>${codeBuffer.join("\n")}</code></pre>`)
    codeBuffer = null
  }

  for (const line of lines) {
    const inner = line.runs.map(runToHtml).join("")
    const a = line.attrs
    const align = a.align ? ` style="text-align:${escapeHtml(a.align)}"` : ""

    if (a["code-block"]) {
      closeList()
      codeBuffer = codeBuffer || []
      codeBuffer.push(inner)
      continue
    }
    closeCode()

    if (a.list) {
      const tag = a.list === "ordered" ? "ol" : "ul"
      const level = Math.min(Math.max(parseInt(a.indent, 10) || 0, 0), 8)
      closeList(level + 1)
      while (listStack.length < level + 1) { // open missing levels
        const t = listStack.length === level ? tag : "ul"
        out.push(`<${t}>`)
        listStack.push(t)
      }
      if (listStack[level] !== tag) { // same depth, different kind: switch
        out.push(`</${listStack.pop()}>`, `<${tag}>`)
        listStack.push(tag)
      }
      const box = a.list === "checked" ? "☑ " : a.list === "unchecked" ? "☐ " : ""
      out.push(`<li${align}${box ? ' class="task"' : ""}>${box}${inner}</li>`)
      continue
    }
    closeList()

    if (a.header >= 1 && a.header <= 6) {
      out.push(`<h${a.header}${align}>${inner}</h${a.header}>`)
    } else if (a.blockquote) {
      out.push(`<blockquote${align}>${inner}</blockquote>`)
    } else {
      out.push(`<p${align}>${inner || "<br />"}</p>`)
    }
  }
  closeList()
  closeCode()
  return out.join("\n")
}

function runToMarkdown(run) {
  if (run.embed) return `[${run.embed.kind}: ${run.embed.value}]`
  if (run.image) return "![image]()"
  const a = run.attrs || {}
  let text = run.text
  if (a.code) text = "`" + text + "`"
  if (a.bold) text = `**${text}**`
  if (a.italic) text = `*${text}*`
  if (a.strike) text = `~~${text}~~`
  if (a.link) text = `[${text}](${a.link})`
  return text
}

function deltaToMarkdown(delta) {
  const lines = toLines(delta)
  const out = []
  let orderedCounter = 0
  let inCode = false

  for (const line of lines) {
    const a = line.attrs
    const inner = line.runs.map(runToMarkdown).join("")

    if (a["code-block"]) {
      if (!inCode) out.push("```")
      inCode = true
      out.push(line.runs.map((r) => r.text || "").join(""))
      continue
    }
    if (inCode) {
      out.push("```")
      inCode = false
    }

    if (a.list === "ordered") {
      orderedCounter += 1
      out.push(`${orderedCounter}. ${inner}`)
      continue
    }
    orderedCounter = 0

    if (a.list) out.push(`- ${inner}`)
    else if (a.header >= 1 && a.header <= 6) out.push(`${"#".repeat(a.header)} ${inner}`)
    else if (a.blockquote) out.push(`> ${inner}`)
    else out.push(inner)
  }
  if (inCode) out.push("```")
  return out.join("\n") + "\n"
}

function deltaToPlainText(delta) {
  return toLines(delta)
    .map((l) => l.runs.map((r) => r.text || "").join(""))
    .join("\n")
}

/** Safe value for a Content-Disposition filename. */
function safeFilename(title, ext) {
  const base =
    String(title || "document")
      .replace(/[\r\n"\\/:*?<>|]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80) || "document"
  return `${base}.${ext}`
}

module.exports = {
  deltaToHtml,
  deltaToMarkdown,
  deltaToPlainText,
  toLines,
  safeFilename,
  escapeHtml,
}
