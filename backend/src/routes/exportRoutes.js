const express = require("express")
const pdfService = require("../services/pdfService")
const { Document: DocxDocument, Packer, Paragraph, TextRun, HeadingLevel } = require("docx")

const { requireAuth } = require("../middleware/auth")
const { withDocumentAccess } = require("../middleware/documentAccess")
const {
  deltaToHtml,
  deltaToMarkdown,
  toLines,
  safeFilename,
} = require("../services/deltaConverters")

const router = express.Router()

const HEADINGS = [
  null,
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
]

function attach(res, contentType, filename) {
  res.setHeader("Content-Type", contentType)
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${filename.replace(/[^\x20-\x7e]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(filename)}`
  )
}

const guard = [requireAuth, withDocumentAccess("read")]

router.get("/:id/pdf", ...guard, async (req, res) => {
  try {
    const pdfBuffer = await pdfService.renderDocument(req.doc)
    attach(res, "application/pdf", safeFilename(req.doc.title, "pdf"))
    res.send(pdfBuffer)
  } catch (err) {
    if (err && (err.code === "BUSY" || err.code === "UNAVAILABLE")) {
      res.setHeader("Retry-After", "5")
      return res.status(503).json({ error: err.code === "BUSY" ? "Export is busy, please try again shortly" : "PDF export is temporarily unavailable, please try again shortly" })
    }
    console.error("PDF export failed:", err && err.message)
    res.status(500).json({ error: "Failed to generate PDF" })
  }
})

router.get("/:id/docx", ...guard, async (req, res) => {
  try {
    const doc = req.doc
    let ordered = 0
    const paragraphs = toLines(doc.content).map((line) => {
      const a = line.attrs || {}
      const children = line.runs.map((r) =>
        r.embed
          ? new TextRun(`[${r.embed.kind}: ${r.embed.value}]`)
          : r.image
          ? new TextRun("[image]")
          : new TextRun({
              text: r.text,
              bold: !!(r.attrs && r.attrs.bold),
              italics: !!(r.attrs && r.attrs.italic),
              underline: r.attrs && r.attrs.underline ? {} : undefined,
              strike: !!(r.attrs && r.attrs.strike),
            })
      )
      const options = { children }
      if (a.header >= 1 && a.header <= 6) options.heading = HEADINGS[a.header]
      if (a.list === "bullet") options.bullet = { level: 0 }
      if (a.list === "ordered") {
        ordered += 1
        children.unshift(new TextRun(`${ordered}. `))
      } else {
        ordered = 0
      }
      return new Paragraph(options)
    })

    const docx = new DocxDocument({ sections: [{ properties: {}, children: paragraphs }] })
    const buffer = await Packer.toBuffer(docx)

    attach(
      res,
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      safeFilename(doc.title, "docx")
    )
    res.send(buffer)
  } catch (err) {
    console.error("DOCX export failed:", err.message)
    res.status(500).json({ error: "Failed to generate DOCX" })
  }
})

router.get("/:id/markdown", ...guard, (req, res) => {
  try {
    attach(res, "text/markdown; charset=utf-8", safeFilename(req.doc.title, "md"))
    res.send(deltaToMarkdown(req.doc.content))
  } catch (err) {
    console.error("Markdown export failed:", err.message)
    res.status(500).json({ error: "Failed to generate Markdown" })
  }
})

module.exports = router
