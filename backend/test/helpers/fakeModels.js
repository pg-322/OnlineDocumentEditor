// In-memory stand-ins for the Mongoose models so access-control, versioning and
// socket logic can be tested without a MongoDB server. They implement only the
// query surface the application code uses. They are NOT a database: query
// semantics, indexes, validation and transactions are not exercised.
// Real-database behaviour is covered separately by test/integration (real mongod).
const mongoose = require("mongoose")
const path = require("path")

const oid = () => new mongoose.Types.ObjectId()
const same = (a, b) => a != null && b != null && String(a) === String(b)

// ---- minimal filter matcher -------------------------------------------------
function getPath(obj, p) {
  return p.split(".").reduce((acc, k) => {
    if (acc === undefined || acc === null) return undefined
    if (Array.isArray(acc)) return acc.map((x) => x && x[k])
    return acc[k]
  }, obj)
}
function valueMatches(actual, expected) {
  if (expected && typeof expected === "object" && !(expected instanceof mongoose.Types.ObjectId) && !Array.isArray(expected)) {
    if ("$lt" in expected) return actual < expected.$lt
    if ("$gt" in expected) return actual > expected.$gt
    if ("$in" in expected) return expected.$in.some((e) => same(actual, e))
  }
  if (Array.isArray(actual)) return actual.some((a) => same(a, expected))
  return same(actual, expected)
}
function matches(doc, filter = {}) {
  return Object.entries(filter).every(([k, v]) => {
    if (k === "$or") return v.some((f) => matches(doc, f))
    return valueMatches(getPath(doc, k), v)
  })
}

function sorter(spec) {
  const keys = Object.entries(spec)
  return (a, b) => {
    for (const [k, dir] of keys) {
      const x = a[k] instanceof Date ? a[k].getTime() : a[k]
      const y = b[k] instanceof Date ? b[k].getTime() : b[k]
      if (x < y) return -dir
      if (x > y) return dir
    }
    return 0
  }
}

function decorate(obj) {
  if (!obj) return null
  const def = (name, value) => Object.defineProperty(obj, name, { value, enumerable: false, configurable: true, writable: true })
  def("toObject", () => ({ ...obj }))
  def("save", async () => obj)
  def("populate", async () => obj)
  return obj
}

function createStore() {
  const db = { users: [], documents: [], versions: [], comments: [], collab: [], sessions: [] }
  const userView = (id) => {
    const u = db.users.find((x) => same(x._id, id))
    return u ? { _id: u._id, name: u.name, email: u.email, avatar: u.avatar } : id
  }

  class Query {
    constructor(run, { single = false } = {}) {
      this.run = run
      this.single = single
      this.ops = { select: null, sort: null, limit: null, populate: [] }
    }
    select(s) { this.ops.select = s; return this }
    sort(s) { this.ops.sort = s; return this }
    limit(n) { this.ops.limit = n; return this }
    populate(p) { this.ops.populate.push(p); return this }
    then(res, rej) { return Promise.resolve().then(() => this.exec()).then(res, rej) }
    exec() {
      let r = this.run()
      const { select, sort, limit, populate } = this.ops
      if (Array.isArray(r)) {
        r = r.slice()
        if (sort) r.sort(sorter(sort))
        if (limit) r = r.slice(0, limit)
        if (this.single) r = r[0] || null
      }
      const transform = (item) => {
        if (!item || (!select && !populate.length)) return item
        const copy = decorate({ ...item })
        if (typeof select === "string") {
          select.split(/\s+/).filter((f) => f.startsWith("-")).forEach((f) => delete copy[f.slice(1)])
          const inc = select.split(/\s+/).filter((f) => f && !f.startsWith("-"))
          if (inc.length) Object.keys(copy).forEach((k) => k !== "_id" && !inc.includes(k) && delete copy[k])
        }
        for (const p of populate) {
          if (p === "owner" || p === "userId" || p === "editedBy") copy[p] = userView(copy[p])
          else if (p === "collaborators.userId") copy.collaborators = (copy.collaborators || []).map((c) => ({ ...c, userId: userView(c.userId) }))
          else if (p === "replies.userId") copy.replies = (copy.replies || []).map((c) => ({ ...c, userId: userView(c.userId) }))
        }
        return copy
      }
      return Array.isArray(r) ? r.map(transform) : transform(r)
    }
  }

  // Minimal aggregation-pipeline evaluator: just the operators services/ownership.js uses ($set/$concatArrays/$filter/$ifNull/$and/$ne).
  function evalExpr(e, doc, ctx) {
    if (typeof e === "string") {
      if (e.startsWith("$$this")) return e === "$$this" ? ctx : e.slice(7).split(".").reduce((o, k) => (o == null ? o : o[k]), ctx)
      if (e.startsWith("$")) return doc[e.slice(1)]
      return e
    }
    if (Array.isArray(e)) return e.map((x) => evalExpr(x, doc, ctx))
    if (e && typeof e === "object" && e.constructor === Object) {
      const k = Object.keys(e)[0]
      if (k === "$ifNull") { const v = evalExpr(e[k][0], doc, ctx); return v == null ? evalExpr(e[k][1], doc, ctx) : v }
      if (k === "$concatArrays") return e[k].reduce((a, x) => a.concat(evalExpr(x, doc, ctx)), [])
      if (k === "$filter") return evalExpr(e[k].input, doc, ctx).filter((it) => evalExpr(e[k].cond, doc, it))
      if (k === "$and") return e[k].every((x) => evalExpr(x, doc, ctx))
      if (k === "$ne") return !same(evalExpr(e[k][0], doc, ctx), evalExpr(e[k][1], doc, ctx))
      if (k && k.startsWith("$")) throw new Error("fake pipeline: unsupported operator " + k)
      return Object.fromEntries(Object.entries(e).map(([kk, v]) => [kk, evalExpr(v, doc, ctx)]))
    }
    return e
  }

  function applyUpdate(doc, upd, options = {}) {
    if (Array.isArray(upd)) {
      if (!options.updatePipeline) throw new Error("pipeline update needs updatePipeline:true (as real Mongoose does)")
      for (const stage of upd) { if (!stage.$set) throw new Error("fake pipeline: only $set"); for (const [f, ex] of Object.entries(stage.$set)) doc[f] = evalExpr(ex, doc, null) }
      if (options.timestamps !== false) doc.updatedAt = new Date()
      return
    }
    for (const [k, v] of Object.entries(upd)) {
      if (k === "$inc") for (const f of Object.keys(v)) doc[f] = (doc[f] || 0) + v[f]
      else if (k === "$addToSet") for (const f of Object.keys(v)) { doc[f] = doc[f] || []; if (!doc[f].some((x) => same(x, v[f]))) doc[f].push(v[f]) }
      else if (k === "$pull") for (const f of Object.keys(v)) doc[f] = (doc[f] || []).filter((x) => !same(x, v[f]))
      else doc[k] = v
    }
    if (options.timestamps !== false) doc.updatedAt = new Date()
  }

  const User = {
    findOne: (q) => new Query(() => decorate(db.users.find((u) => matches(u, q)) || null)),
    findById: (id) => new Query(() => decorate(db.users.find((u) => same(u._id, id)) || null)),
  }

  const Document = {
    findById: (id) => new Query(() => decorate(db.documents.find((d) => same(d._id, id)) || null)),
    find: (q) => new Query(() => db.documents.filter((d) => matches(d, q))),
    create: async (data) => {
      const now = new Date()
      const d = decorate({
        _id: oid(), title: "Untitled Document", collaborators: [], version: 1, restoreCount: 0,
        starredBy: [], snippet: "", wordCount: 0, createdAt: now, updatedAt: now, ...data,
      })
      db.documents.push(d)
      return d
    },
    findOneAndUpdate: (q, upd, opts) => new Query(() => {
      const d = db.documents.find((x) => matches(x, q))
      if (d) applyUpdate(d, upd, opts)
      return decorate(d || null)
    }),
    findOneAndDelete: (q) => new Query(() => {
      const i = db.documents.findIndex((x) => matches(x, q))
      return i < 0 ? null : db.documents.splice(i, 1)[0]
    }),
    findByIdAndUpdate: (id, upd, opts) => new Query(() => {
      const d = db.documents.find((x) => same(x._id, id))
      if (!d) return null
      applyUpdate(d, upd, opts)
      return decorate(d)
    }),
  }

  const Version = {
    findOne: (q) => new Query(() => {
      const list = db.versions.filter((v) => matches(v, q))
      return list.length ? list[list.length - 1] : null
    }),
    find: (q) => new Query(() => db.versions.filter((v) => matches(v, q))),
    create: async (data) => {
      const v = decorate({ _id: oid(), createdAt: new Date(), kind: "auto", ...data })
      db.versions.push(v)
      return v
    },
    deleteMany: async (q) => {
      const before = db.versions.length
      db.versions = db.versions.filter((v) => !matches(v, q))
      store.db.versions = db.versions
      return { deletedCount: before - db.versions.length }
    },
  }
  // findOne should return the latest match under the requested sort
  const baseFindOne = Version.findOne
  Version.findOne = (q) => {
    const query = baseFindOne(q)
    query.run = () => {
      const list = db.versions.filter((v) => matches(v, q))
      const sort = query.ops.sort
      if (sort) list.sort(sorter(sort))
      return list[0] || null
    }
    if (!query.ops.sort) query.run = () => { const l = db.versions.filter((v) => matches(v, q)); return l[l.length - 1] || null }
    return query
  }

  const Comment = {
    create: async (data) => { const c = decorate({ _id: oid(), replies: [], createdAt: new Date(), ...data }); db.comments.push(c); return c },
    find: (q) => new Query(() => db.comments.filter((c) => matches(c, q))),
    findById: (id) => new Query(() => {
      const c = db.comments.find((x) => same(x._id, id))
      if (c) c.replies = c.replies || []
      return decorate(c || null)
    }),
    findByIdAndUpdate: (id, upd) => new Query(() => {
      const c = db.comments.find((x) => same(x._id, id))
      if (c) Object.assign(c, upd)
      return decorate(c || null)
    }),
    deleteOne: async (q) => {
      const i = db.comments.findIndex((c) => matches(c, q))
      if (i >= 0) db.comments.splice(i, 1)
      return { deletedCount: i >= 0 ? 1 : 0 }
    },
    deleteMany: async (q) => {
      const before = db.comments.length
      db.comments = db.comments.filter((c) => !matches(c, q))
      store.db.comments = db.comments
      return { deletedCount: before - db.comments.length }
    },
  }

  const CollabUpdate = {
    find: (q) => new Query(() => db.collab.filter((c) => matches(c, q))),
    findOne: (q) => new Query(() => db.collab.filter((c) => matches(c, q)), { single: true }),
    create: async (data) => {
      const c = decorate({ _id: oid(), createdAt: new Date(), epoch: 0, ...data })
      if (store.failCollabCreate) throw new Error("simulated persistence failure")
      // mirrors the partial unique index {documentId, epoch, seq}
      if (typeof c.seq === "number" && db.collab.some((x) => same(x.documentId, c.documentId) && x.epoch === c.epoch && x.seq === c.seq)) {
        const e = new Error("E11000 duplicate key error"); e.code = 11000; throw e
      }
      db.collab.push(c)
      return c
    },
    deleteMany: async (q) => {
      const before = db.collab.length
      db.collab = db.collab.filter((c) => !matches(c, q))
      store.db.collab = db.collab
      return { deletedCount: before - db.collab.length }
    },
  }

  // Refresh sessions (Phase 6). Enough of the Mongoose surface for services/sessions.js and middleware/auth.js, including the single
  // aggregation-pipeline update that rotates a refresh token. NOT a database: used by the single-process browser harness (test/e2e-server.js).
  const evalSessionField = (e, row) => {
    if (typeof e === "string" && e.startsWith("$")) return row[e.slice(1)]
    if (e && typeof e === "object" && !(e instanceof Date) && "$min" in e) return e.$min.map((x) => evalSessionField(x, row)).reduce((a, b) => (a <= b ? a : b))
    return e
  }
  const Session = {
    create: async (data) => { const s = decorate({ ...data }); db.sessions.push(s); return s },
    exists: async (q) => { const s = db.sessions.find((x) => matches(x, q)); return s ? { _id: s._id } : null },
    findById: (id) => new Query(() => decorate(db.sessions.find((x) => x._id === id) || null)),
    findOneAndUpdate: async (q, upd) => {
      const s = db.sessions.find((x) => matches(x, q))
      if (!s) return null
      const set = (Array.isArray(upd) ? upd[0].$set : upd.$set) || {}
      const before = { ...s }
      for (const [k, v] of Object.entries(set)) s[k] = evalSessionField(v, before)
      return decorate(s)
    },
    findOneAndDelete: async (q) => {
      const i = db.sessions.findIndex((x) => matches(x, q))
      return i >= 0 ? db.sessions.splice(i, 1)[0] : null
    },
    deleteOne: async (q) => {
      const i = db.sessions.findIndex((x) => matches(x, q))
      if (i >= 0) db.sessions.splice(i, 1)
      return { deletedCount: i >= 0 ? 1 : 0 }
    },
    deleteMany: async (q) => {
      const before = db.sessions.length
      db.sessions = db.sessions.filter((x) => !matches(x, q))
      store.db.sessions = db.sessions
      return { deletedCount: before - db.sessions.length }
    },
  }

  const store = { db, User, Document, Version, Comment, CollabUpdate, Session, failCollabCreate: false }
  return store
}

function install(store) {
  const stub = (rel, exports) => {
    const file = require.resolve(path.join("../../src", rel))
    require.cache[file] = { id: file, filename: file, loaded: true, exports, children: [], paths: [] }
  }
  stub("models/User", store.User)
  stub("models/Document", store.Document)
  stub("models/Version", store.Version)
  stub("models/Comment", store.Comment)
  stub("models/CollabUpdate", store.CollabUpdate)
  stub("models/Session", store.Session)
}

module.exports = { createStore, install, oid }
