const mongoose = require("mongoose")

/**
 * Connection options that make "saved" mean "survives the loss of the primary".
 * The write concern is requested EXPLICITLY (w:"majority", journaled) instead of inheriting the cluster's default,
 * which an operator can weaken (setDefaultRWConcern / w=1 in a connection string). A weaker value can be chosen on
 * purpose with MONGO_WRITE_CONCERN (a number), and is logged as a warning at startup.
 *
 * Reads use readConcern "majority": the collaboration log is only trusted once it is majority-committed. With the
 * default "local" a re-sent update could be acknowledged as a duplicate of a row that exists on the primary alone
 * (written by an instance that then crashed) and be lost with that primary. See PHASE_5B_VERIFICATION.md.
 */
function connectionOptions(env = process.env) {
  const raw = env.MONGO_WRITE_CONCERN
  const w = raw === undefined || raw === "" || raw === "majority" ? "majority" : Number(raw)
  const opts = { w, journal: true, readConcernLevel: "majority" }
  if (env.MONGO_WTIMEOUT_MS) opts.wtimeoutMS = Number(env.MONGO_WTIMEOUT_MS)
  if (env.MONGO_SERVER_SELECTION_MS) opts.serverSelectionTimeoutMS = Number(env.MONGO_SERVER_SELECTION_MS)
  return opts
}

const connectDB = async () => {
  try {
    const opts = connectionOptions()
    if (opts.w !== "majority") console.warn(`WARNING: MONGO_WRITE_CONCERN=${opts.w}: acknowledged writes may be lost in a failover`)
    await mongoose.connect(process.env.MONGO_URI, opts)

    console.log("MongoDB connected")
  } catch (err) {
    console.error(err)
    process.exit(1)
  }
}

module.exports = connectDB
module.exports.connectionOptions = connectionOptions
