// Test-only preload (node --require). Never loaded in production.
// When a flag file exists the process SIGSTOPs ITSELF at one precise point of a locked operation, i.e. while it holds
// the document lock and has already decided what it is about to write. The test then lets the lease expire (or deletes
// the Redis lock key), lets another instance act, and finally SIGCONTs this process so the STALE write is attempted.
//
//   <ODE_FREEZE_FLAG>             right before CollabUpdate.create (log append)           [B1/5A]
//   <ODE_FREEZE_FLAG>.materialize right before Document.content is written by materialize  [B2]
//   <ODE_FREEZE_FLAG>.restore     right before a restore bumps Document.restoreCount      [B2]
//
// The hooks match on the write's payload, not on the call site, so they keep working when the application changes
// how the write is expressed (findByIdAndUpdate vs findOneAndUpdate, top-level fields vs $set).
const fs = require("node:fs")
const flag = process.env.ODE_FREEZE_FLAG
if (flag) {
  const freezeIf = (file) => {
    if (fs.existsSync(file)) {
      fs.unlinkSync(file)
      process.kill(process.pid, "SIGSTOP")
    }
  }

  const CollabUpdate = require("../../src/models/CollabUpdate")
  const original = CollabUpdate.create.bind(CollabUpdate)
  CollabUpdate.create = async (...args) => {
    freezeIf(flag)
    return original(...args)
  }

  const Document = require("../../src/models/Document")
  const fieldsOf = (update) => ({ ...(update || {}), ...((update && update.$set) || {}) })
  const isMaterialize = (u) => {
    const f = fieldsOf(u)
    return f.content !== undefined && f.collabMaterializedSeq !== undefined
  }
  const isRestoreBump = (u) => !!(u && u.$inc && u.$inc.restoreCount !== undefined)
  for (const fn of ["findByIdAndUpdate", "findOneAndUpdate"]) {
    const orig = Document[fn].bind(Document)
    Document[fn] = (...args) => {
      const update = fn === "findByIdAndUpdate" ? args[1] : args[1]
      if (isMaterialize(update) && fs.existsSync(flag + ".materialize")) freezeIf(flag + ".materialize")
      else if (isRestoreBump(update) && fs.existsSync(flag + ".restore")) freezeIf(flag + ".restore")
      return orig(...args)
    }
  }
}
