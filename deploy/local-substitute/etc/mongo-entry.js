// SUBSTITUTE for the official mongo image entrypoint (which uses mongosh, not available here). Same behaviour for the parts the stack relies on:
// first start of an EMPTY data dir: start mongod without auth on localhost, create the root user and the app user (same roles as deploy/mongo-init.js), restart with --auth.
const { spawn, spawnSync } = require("child_process"), fs = require("fs"), { MongoClient } = require("/app/node_modules/mongodb")
const E = process.env, DB = E.MONGO_DB || "online-document-editor"
const run = (extra) => spawn("/usr/bin/mongod", ["--dbpath", "/data/db", "--bind_ip_all", ...extra], { stdio: "inherit" })
;(async () => {
  if (!fs.existsSync("/data/db/.ode-initialised")) {
    const m = run(["--bind_ip", "127.0.0.1", "--port", "27017"]); await new Promise((r) => setTimeout(r, 4000))
    const c = await MongoClient.connect("mongodb://127.0.0.1:27017/?directConnection=true"); const admin = c.db("admin")
    await admin.command({ createUser: E.MONGO_INITDB_ROOT_USERNAME, pwd: E.MONGO_INITDB_ROOT_PASSWORD, roles: [{ role: "root", db: "admin" }] })
    await c.db(DB).command({ createUser: E.MONGO_APP_USER, pwd: E.MONGO_APP_PASSWORD, roles: [{ role: "readWrite", db: DB }] })
    await admin.command({ shutdown: 1, force: true }).catch(() => {}); await c.close().catch(() => {}); await new Promise((r) => m.on("exit", r))
    fs.writeFileSync("/data/db/.ode-initialised", "1")
  }
  const m = run(["--auth"]); for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => m.kill("SIGTERM")); m.on("exit", (c) => process.exit(c || 0))
})().catch((e) => { console.error(e); process.exit(1) })
