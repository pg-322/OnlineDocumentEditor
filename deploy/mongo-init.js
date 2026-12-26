// Runs once, on first start of an EMPTY data volume (mongo image entrypoint, via mongosh).
// Creates a least-privilege application user; the application never uses the root account.
const dbName = process.env.MONGO_DB || "online-document-editor"
const appDb = db.getSiblingDB(dbName)
appDb.createUser({
  user: process.env.MONGO_APP_USER || "ode_app",
  pwd: process.env.MONGO_APP_PASSWORD,
  roles: [{ role: "readWrite", db: dbName }],
})
