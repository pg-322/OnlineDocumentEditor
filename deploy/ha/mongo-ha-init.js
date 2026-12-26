// Idempotent replica-set + user bootstrap for mongo1 (MongoDB shell version; the node/driver twin used by the sandbox substitute image is
// deploy/local-substitute/etc/mongo-ha-init.js and implements the same steps). Runs INSIDE the mongo1 container as its healthcheck, so the
// localhost exception applies (keyFile auth is on, the first user may be created from localhost). Exit 0 only when mongo1 is PRIMARY and both users exist.
//   mongosh --quiet --file /ha/mongo-ha-init.js
// UNVERIFIED against the official mongo image in this repo's test environment (no registry access): see PHASE6_VERIFICATION.md.
const E = process.env, DB = E.MONGO_DB || "online-document-editor"
const hosts = ["mongo1", "mongo2", "mongo3"].map((h, i) => ({ _id: i, host: `${h}:27017`, priority: i === 0 ? 2 : 1 }))
try { rs.status() } catch (e) { if (e.codeName === "NotYetInitialized" || e.code === 94) rs.initiate({ _id: "rs0", members: hosts }); else throw e }
let primary = false; for (let i = 0; i < 40 && !primary; i++) { primary = db.hello().isWritablePrimary; if (!primary) sleep(500) }
if (!primary) quit(1)
const admin = db.getSiblingDB("admin")
try { admin.createUser({ user: E.MONGO_ROOT_USER || "root", pwd: E.MONGO_ROOT_PASSWORD, roles: [{ role: "root", db: "admin" }] }) } catch (e) { if (e.code !== 13 && e.code !== 51003) throw e }
const authed = db.getMongo().getDB("admin"); authed.auth(E.MONGO_ROOT_USER || "root", E.MONGO_ROOT_PASSWORD)
try { db.getSiblingDB(DB).createUser({ user: E.MONGO_APP_USER || "ode_app", pwd: E.MONGO_APP_PASSWORD, roles: [{ role: "readWrite", db: DB }] }) } catch (e) { if (e.code !== 51003) throw e }
quit(0)
