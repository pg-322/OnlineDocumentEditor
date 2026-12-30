#!/usr/bin/env node
/*
 * Revision-number integrity migration.
 *
 * Goal: make (documentId, versionNumber) UNIQUE on the `versions` collection.
 *
 * Phase 1 databases may contain duplicate numbers (the old counter was not atomic), so the index cannot
 * simply be created. This script NEVER deletes a revision and never changes a revision's content.
 *
 *   node scripts/migrate-version-index.js                 report only (default). Exit 0 = clean, 2 = problems found.
 *   node scripts/migrate-version-index.js --apply         create the unique index, and raise Document.version if it
 *                                                          lags behind the highest revision number. Refuses (exit 2)
 *                                                          while duplicate numbers exist.
 *   node scripts/migrate-version-index.js --apply --renumber
 *                                                          additionally resolve duplicates: the EARLIEST revision keeps
 *                                                          its number, each later duplicate gets a new number above the
 *                                                          document's maximum. The original number is kept on the row
 *                                                          (`originalVersionNumber`) and in the `versionmigrationlog`
 *                                                          collection.
 *   node scripts/migrate-version-index.js --rollback      undo renumbering from the log (drops the unique index first).
 *
 * Re-runnable: a second run finds nothing to do. MONGO_URI selects the database.
 * Rollback considerations are documented in PHASE_4_VERIFICATION.md.
 */
const mongoose = require("mongoose")

const INDEX_NAME = "documentId_1_versionNumber_1"
const LOG = "versionmigrationlog"

async function analyze(db) {
  const versions = db.collection("versions")
  const docs = db.collection("documents")

  const duplicates = await versions
    .aggregate([
      { $group: { _id: { documentId: "$documentId", versionNumber: "$versionNumber" }, ids: { $push: "$_id" }, n: { $sum: 1 } } },
      { $match: { n: { $gt: 1 } } },
    ])
    .toArray()

  const invalid = await versions
    .find({ $or: [{ versionNumber: { $not: { $type: "number" } } }, { versionNumber: { $lt: 1 } }] }, { projection: { documentId: 1, versionNumber: 1 } })
    .toArray()
  const nonInteger = (await versions.find({ versionNumber: { $type: "number" } }, { projection: { versionNumber: 1 } }).toArray()).filter((v) => !Number.isInteger(v.versionNumber))

  const maxima = await versions.aggregate([{ $group: { _id: "$documentId", max: { $max: "$versionNumber" } } }]).toArray()
  const lagging = []
  const orphans = []
  for (const m of maxima) {
    const d = await docs.findOne({ _id: m._id }, { projection: { version: 1 } })
    if (!d) orphans.push(String(m._id))
    else if ((d.version || 1) < m.max + 1) lagging.push({ documentId: m._id, counter: d.version || 1, needs: m.max + 1 })
  }

  // revisions made by "restore" point at a number; ambiguous when that number is duplicated
  const dupKeys = new Set(duplicates.map((d) => `${d._id.documentId}:${d._id.versionNumber}`))
  const ambiguousRestores = dupKeys.size
    ? (await versions.find({ restoredFrom: { $exists: true } }, { projection: { documentId: 1, restoredFrom: 1 } }).toArray()).filter((v) => dupKeys.has(`${v.documentId}:${v.restoredFrom}`)).map((v) => String(v._id))
    : []

  const indexes = await versions.indexes().catch(() => [])
  const unique = indexes.find((i) => i.unique && i.key && i.key.documentId === 1 && i.key.versionNumber === 1)
  return { duplicates, invalid, nonInteger, lagging, orphans, ambiguousRestores, indexExists: !!unique, total: await versions.countDocuments() }
}

const problems = (r) => r.duplicates.length + r.invalid.length + r.nonInteger.length

async function renumber(db, report) {
  const versions = db.collection("versions")
  const docs = db.collection("documents")
  const log = db.collection(LOG)
  let changed = 0
  const byDoc = new Map()
  for (const d of report.duplicates) {
    const k = String(d._id.documentId)
    byDoc.set(k, [...(byDoc.get(k) || []), d])
  }
  for (const [docKey, groups] of byDoc) {
    const documentId = groups[0]._id.documentId
    const maxRow = await versions.find({ documentId }).sort({ versionNumber: -1 }).limit(1).next()
    let next = Math.max(maxRow ? maxRow.versionNumber : 0, 0) + 1
    for (const g of groups) {
      const rows = await versions.find({ _id: { $in: g.ids } }, { projection: { createdAt: 1 } }).toArray()
      rows.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || String(a._id).localeCompare(String(b._id)))
      for (const row of rows.slice(1)) {
        await log.insertOne({ versionId: row._id, documentId, originalVersionNumber: g._id.versionNumber, newVersionNumber: next, at: new Date() })
        await versions.updateOne({ _id: row._id }, { $set: { versionNumber: next, originalVersionNumber: g._id.versionNumber } })
        next += 1
        changed += 1
      }
    }
    await docs.updateOne({ _id: documentId, version: { $lt: next } }, { $set: { version: next } })
    void docKey
  }
  return changed
}

async function run(db, { apply = false, renumberDuplicates = false, rollback = false, out = () => {} } = {}) {
  const versions = db.collection("versions")
  if (rollback) {
    await versions.dropIndex(INDEX_NAME).catch(() => {})
    const entries = await db.collection(LOG).find({}).sort({ at: -1 }).toArray()
    let restored = 0
    for (const e of entries) {
      await versions.updateOne({ _id: e.versionId }, { $set: { versionNumber: e.originalVersionNumber }, $unset: { originalVersionNumber: "" } })
      restored += 1
    }
    if (entries.length) await db.collection(LOG).deleteMany({ _id: { $in: entries.map((e) => e._id) } })
    out(`rolled back ${restored} renumbered revision(s); unique index dropped`)
    return { rolledBack: restored }
  }

  let report = await analyze(db)
  out(`revisions: ${report.total}, duplicate groups: ${report.duplicates.length}, invalid numbers: ${report.invalid.length + report.nonInteger.length}, lagging counters: ${report.lagging.length}, orphan revision sets: ${report.orphans.length}, restore rows pointing at duplicated numbers: ${report.ambiguousRestores.length}, unique index present: ${report.indexExists}`)
  if (!apply) return { report, applied: false, exitCode: problems(report) ? 2 : 0 }

  if (report.invalid.length || report.nonInteger.length) {
    out("refusing: revisions with missing/invalid numbers need manual review (nothing was changed)")
    return { report, applied: false, exitCode: 2 }
  }
  let renumbered = 0
  if (report.duplicates.length) {
    if (!renumberDuplicates) {
      out("refusing: duplicate revision numbers exist. Review them, then re-run with --renumber (earliest keeps its number; later ones get new numbers; originals are logged). Nothing was changed.")
      return { report, applied: false, exitCode: 2 }
    }
    renumbered = await renumber(db, report)
    out(`renumbered ${renumbered} duplicate revision(s); originals recorded in ${LOG} and originalVersionNumber`)
    report = await analyze(db)
  }
  // a counter that lags behind would hand out numbers that already exist
  for (const l of report.lagging) await db.collection("documents").updateOne({ _id: l.documentId, version: { $lt: l.needs } }, { $set: { version: l.needs } })
  await versions.createIndex({ documentId: 1, versionNumber: 1 }, { unique: true, name: INDEX_NAME })
  out("unique index (documentId, versionNumber) is in place")
  return { report: await analyze(db), applied: true, renumbered, exitCode: 0 }
}

module.exports = { analyze, run, INDEX_NAME }

if (require.main === module) {
  const args = new Set(process.argv.slice(2))
  ;(async () => {
    if (!process.env.MONGO_URI) {
      console.error("MONGO_URI is required")
      process.exit(1)
    }
    await mongoose.connect(process.env.MONGO_URI)
    const res = await run(mongoose.connection.db, { apply: args.has("--apply"), renumberDuplicates: args.has("--renumber"), rollback: args.has("--rollback"), out: console.log })
    await mongoose.disconnect()
    process.exit(res.exitCode || 0)
  })().catch((e) => {
    console.error(e.message)
    process.exit(1)
  })
}
