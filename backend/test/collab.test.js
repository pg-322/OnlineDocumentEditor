process.env.JWT_SECRET = "test-secret"
process.env.CLIENT_ORIGIN = "http://localhost:3001"
process.env.LOG_LEVEL = "silent"
process.env.COLLAB_MATERIALIZE_MS = "600000"
process.env.VERSION_MIN_INTERVAL_MS = "3600000"

const test = require("node:test")
const { createStore, install, oid } = require("./helpers/fakeModels")
const store = createStore()
install(store) // in-memory model stand-ins: NOT a MongoDB test (see test/integration for that)
const { createHttpServer } = require("../src/server")
const collab = require("../src/services/collabService")

let current
async function start() {
  current = createHttpServer({ limits: { global: { limit: 100000 }, write: { limit: 100000 }, share: { limit: 100000 }, create: { limit: 100000 }, export: { limit: 100000 } } })
  await new Promise((r) => current.server.listen(0, r))
  ctx.port = current.server.address().port
}
async function stop() {
  await current.io.close()
  collab._resetForTests()
}
const ctx = {
  port: 0,
  models: { Document: store.Document, Version: store.Version, Comment: store.Comment, CollabUpdate: store.CollabUpdate },
  base: () => `http://127.0.0.1:${ctx.port}`,
  newUser: async (name) => {
    const u = { _id: oid(), email: `${name}@x.test`, name }
    store.db.users.push(u)
    return u
  },
  start,
  stop,
  restart: async () => {
    await stop()
    await start()
  },
}

require("./scenarios/collabScenarios")(test, ctx)
