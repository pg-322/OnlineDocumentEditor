// SANDBOX TWIN of deploy/ha/mongo-ha-init.js (node + mongodb driver instead of mongosh, which the substitute image lacks). Same steps, same idempotency.
// Runs inside mongo1 as its healthcheck: localhost exception => first user may be created without auth. Exit 0 only when mongo1 is PRIMARY and both users exist.
const { MongoClient } = require("/app/node_modules/mongodb"); const E = process.env, DB = E.MONGO_DB || "online-document-editor"
const hosts = ["mongo1", "mongo2", "mongo3"].map((h, i) => ({ _id: i, host: `${h}:27017`, priority: i === 0 ? 2 : 1 }))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), L = "mongodb://127.0.0.1:27017/?directConnection=true"
;(async () => {
  let c = await MongoClient.connect(L, { serverSelectionTimeoutMS: 5000 }); const admin = c.db("admin")
  try { await admin.command({ replSetGetStatus: 1 }) } catch (e) { if (e.code === 94) await admin.command({ replSetInitiate: { _id: "rs0", members: hosts } }); else if (e.code !== 13) throw e }
  let primary = false; for (let i = 0; i < 40 && !primary; i++) { primary = (await admin.command({ hello: 1 })).isWritablePrimary; if (!primary) await sleep(500) }
  if (!primary) process.exit(1)
  try { await admin.command({ createUser: E.MONGO_ROOT_USER || "root", pwd: E.MONGO_ROOT_PASSWORD, roles: [{ role: "root", db: "admin" }] }) } catch (e) { if (e.code !== 13 && e.code !== 51003) throw e }
  await c.close(); c = await MongoClient.connect(`mongodb://${E.MONGO_ROOT_USER || "root"}:${E.MONGO_ROOT_PASSWORD}@127.0.0.1:27017/?directConnection=true&authSource=admin`)
  try { await c.db(DB).command({ createUser: E.MONGO_APP_USER || "ode_app", pwd: E.MONGO_APP_PASSWORD, roles: [{ role: "readWrite", db: DB }] }) } catch (e) { if (e.code !== 51003) throw e }
  await c.close(); process.exit(0)
})().catch((e) => { console.error(String(e.message || e)); process.exit(1) })
