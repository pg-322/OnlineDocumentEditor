// Dev/QA harness (NOT used in production): runs the real Express + socket.io
// app against in-memory model stand-ins and serves the built SPA, so the UI can
// be exercised in a browser without MongoDB or Google credentials.
//   node test/e2e-server.js   (needs `npm run build` in ../frontend first)
process.env.JWT_SECRET = "e2e-secret"
process.env.CLIENT_ORIGIN = "http://localhost:3001"
const http = require("node:http")
const fs = require("node:fs")
const path = require("node:path")
const jwt = require("jsonwebtoken")
const { createStore, install, oid } = require("./helpers/fakeModels")

const store = createStore()
install(store)
const { createHttpServer } = require("../src/server")

;(async () => {
  const mk = (name, avatar) => ({ _id: oid(), email: `${name.toLowerCase()}@example.test`, name })
  const [ada, grace, alan] = ["Ada Lovelace", "Grace Hopper", "Alan Turing"].map(mk)
  store.db.users.push(ada, grace, alan)
  const doc = await store.Document.create({
    title: "Engineering spec",
    owner: ada._id,
    content: { ops: [
      { insert: "Overview" }, { insert: "\n", attributes: { header: 1 } },
      { insert: "This is the first paragraph of the spec.\n" },
      { insert: "Details" }, { insert: "\n", attributes: { header: 2 } },
      { insert: "More text to find and replace: spec, spec.\n" },
    ] },
    collaborators: [{ userId: grace._id, role: "editor" }, { userId: alan._id, role: "viewer" }],
  })
  const tok = (u) => jwt.sign({ userId: String(u._id), email: u.email }, process.env.JWT_SECRET, { expiresIn: "1d" })
  const out = {
    docId: String(doc._id),
    users: Object.fromEntries([["ada", ada], ["grace", grace], ["alan", alan]].map(([k, u]) => [k, { token: tok(u), user: { ...u, _id: String(u._id) } }])),
  }
  fs.writeFileSync(path.join(__dirname, ".e2e-session.json"), JSON.stringify(out))

  const { server: api, io } = createHttpServer({ limits: { global: { limit: 100000 }, write: { limit: 100000 }, share: { limit: 100000 }, create: { limit: 100000 }, export: { limit: 100000 }, auth: { limit: 100000 } } })
  api.listen(3000)

  // Test-only control port: simulate network loss for one user and backend restarts.
  const collab = require("../src/services/collabService")
  const blocked = new Set()
  io.use((socket, next) => (blocked.has(socket.data.userId) ? next(new Error("blocked")) : next()))
  http.createServer((req, res) => {
    const u = new URL(req.url, "http://x")
    const uid = u.searchParams.get("user")
    if (u.pathname === "/block") {
      blocked.add(uid)
      io.sockets.sockets.forEach((s) => s.data.userId === uid && s.disconnect(true))
    } else if (u.pathname === "/unblock") blocked.delete(uid)
    else if (u.pathname === "/restart") {
      // forget all in-memory collaboration state (like a process restart) and drop every socket
      collab._resetForTests()
      io.disconnectSockets(true)
    }
    res.end("ok")
  }).listen(3002)

  const build = path.join(__dirname, "../../frontend/build")
  const types = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json" }
  http.createServer((req, res) => {
    let f = path.join(build, decodeURIComponent(req.url.split("?")[0]))
    if (!f.startsWith(build) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(build, "index.html")
    res.setHeader("Content-Type", types[path.extname(f)] || "application/octet-stream")
    fs.createReadStream(f).pipe(res)
  }).listen(3001, () => console.log("e2e ready: app http://localhost:3001  api http://localhost:3000"))
})()
