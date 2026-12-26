# Chapter 12 — Complete Engineering Interview Preparation

This volume contains 30-second, 2-minute, and 5-minute project pitches followed by **160 implementation-grounded technical interview questions** across 20 categories (**A–T**). Every answer cites actual files, functions, and behaviors from this repository; hypothetical scaling questions are explicitly labeled.

---

## Elevator Pitches (Ready to Deliver)

### 30-Second Pitch
"I built **Docs**, a real-time collaborative rich-text document editor engineered for high availability and durability. The frontend uses **React 18, Quill 2, and Yjs CRDT** over WebSockets; the backend runs stateless **Express 5 and Socket.IO** replicas behind Nginx, coordinated by **Redis** pub/sub and leases, with **MongoDB** acting as the durable source of truth via monotonic fencing tokens (`collabFence`) and majority write concerns. It supports offline draft recovery with 3-way OT rebasing, CRDT-anchored threaded comments, immutable version history with epoch-isolated restores, and isolated Chromium PDF export."

### 2-Minute Pitch
"Docs solves the hard consistency and availability problems of collaborative editing without losing acknowledged keystrokes. On the client, Quill 2 is bridged to a `Y.Doc` (`yQuill.js`), batching local binary updates every 30 ms (`CollabSession`) and backing up unsaved edits to `localStorage` every 400 ms (`drafts.js`). On the backend, every incoming `yjs-update` re-checks document permissions against MongoDB, acquires an in-process queue plus a Redis `SET NX PX` lease (`coordination.js`), and obtains a durable MongoDB fencing token (`collabFence` in `fencing.js`). Each update is appended to a `CollabUpdate` log with `w:"majority"` and a partial unique `{documentId, epoch, seq}` index *before* it is acknowledged or relayed across the Redis adapter. `Document.content` is lazily materialized every 1 second and flushed synchronously on REST reads or exports. Restores increment `restoreCount` (creating a new collaboration epoch) so stale clients cannot merge old edits back in, while comments use `Y.RelativePosition` anchors to follow text across concurrent edits and quote-matching to survive restores. Authentication keeps 15-minute access JWTs strictly in JavaScript memory, rotating `HttpOnly` refresh cookies with theft detection, and PDF export delegates HTML rendering to a network-isolated Chromium container (`ode-renderer`)."

### 5-Minute Architecture Deep Dive
Walk through the 2-minute summary, then trace:
1. **Why Redis locks alone are unsafe** (`coordination.js` + `fencing.js` claim-insert-commit pattern + `E11000` unique seq index).
2. **Offline & crash safety** (`CollabSession.sync()` state-vector exchange vs. `classifyDraft()` + `rebaseDraft()` 3-way `Delta.diff`/`transform`).
3. **Comment anchors across edits & restores** (`Y.createRelativePositionFromTypeIndex` with `assoc` `0`/`-1`, `U+FFFC` embed alignment, and `findQuote` migration).
4. **Security & operational hardening** (`sessions.js` `prevHash` + 10s `REFRESH_GRACE_MS`, `production.js` fail-closed checks, `pdfRenderCore.js` SSRF/netns isolation, and `server.js` graceful `SIGTERM` draining).

---

## Category A — Project Overview (Q1–Q8)

### Q1. What problem does this project solve that simple REST auto-saves cannot?
- **Testing**: Systems awareness of concurrency vs. last-write-wins.
- **Short Answer**: REST auto-saves overwrite concurrent edits and lose offline changes; ODE uses Yjs CRDT + an append-only log so concurrent and offline edits merge deterministically.
- **Detailed Explanation**: Replacing `Document.content` via `PUT` causes User B's save to silently clobber User A's edits. Using `Y.Text` (`collabService.js`), every keystroke produces a commutative binary CRDT delta persisted to `CollabUpdate` and merged identically across all replicas.
- **Project Ref**: `backend/src/services/collabService.js`, `frontend/src/lib/collabSession.js`.
- **Follow-up**: *Why keep `Document.content` at all if `CollabUpdate` holds the truth?* **Answer**: `Document.content` serves as a materialized view for fast dashboard snippets (`wordCount`, `snippet`), DOCX/Markdown/PDF exports, and version snapshots (`materialize`, line 119).
- **Misconception**: Thinking Socket.IO alone prevents edit conflicts—WebSockets only transport bytes; Yjs provides conflict resolution.

### Q2. Why is there an explicit "No AI features" rule, and how is it enforced in QA?
- **Testing**: Scope discipline and automated regression checks.
- **Short Answer**: The product intentionally focuses on collaborative durability, HA, and security without AI dependencies; `qa/browser-smoke.js:35` explicitly asserts the rendered dashboard DOM contains no `✨|Rewrite|Summarize` UI.
- **Project Ref**: `README.md:5`, `qa/browser-smoke.js:35`, `backend/package.json`.
- **Follow-up**: *Why might `backend/.env` contain unused third-party API keys locally?* **Answer**: Local developer `.env` files may hold leftover environment keys, but zero `require()` or `import` statements in `backend/src/`, `frontend/src/`, or `renderer/` reference any external AI SDK (`backend/package.json` and `frontend/package.json` list none).
- **Misconception**: Assuming `.env` keys mean an AI service is wired into the application.

### Q3. How does ODE handle document privacy when a non-member requests a document ID?
- **Testing**: Security best practices (IDOR & resource enumeration prevention).
- **Short Answer**: Unauthorized callers always receive HTTP `404 Document not found`, never `403`, so document existence is never leaked.
- **Detailed Explanation**: `withDocumentAccess` (`documentAccess.js:20-22`) returns `404` whenever `!doc || !role`. Similarly, `forComment` (`commentRoutes.js:39-51`) resolves the parent document and delegates to `withDocumentAccess`.
- **Project Ref**: `backend/src/middleware/documentAccess.js`, `backend/src/routes/commentRoutes.js`.
- **Follow-up**: *What if an existing collaborator tries an owner-only action like transfer ownership?* **Answer**: They already know the doc exists, so `shareRoutes.js:154` returns `403`, while strangers still get `404`.
- **Misconception**: Returning `403 Forbidden` to strangers (leaks valid ObjectIds).

### Q4. What roles exist and what can each role do?
- **Testing**: Authorization model understanding.
- **Short Answer**: Four roles: `owner` (full control + rename + delete + share/transfer), `editor` (edit + checkpoint + restore + comment), `commenter` (read + comment/reply/resolve), and `viewer` (read + export + inspect/compare history).
- **Project Ref**: `backend/src/services/access.js`, `backend/src/routes/documentRoutes.js`, `backend/src/routes/versionRoutes.js`.
- **Follow-up**: *Can an editor delete someone else's comment?* **Answer**: No; `commentRoutes.js:189-194` allows deletion only by the comment's author or the document `owner`.
- **Misconception**: Thinking editors can rename or delete the document—both check `owner: req.user.userId` (`documentRoutes.js:124,157`).

### Q5. What happens to a user's workspace if a collaborator is removed or downgraded while editing?
- **Testing**: Real-time authorization enforcement.
- **Short Answer**: `shareRoutes.js` calls `io.revalidateDocument(docId)` across all backend instances, immediately emitting `role-changed` or `access-revoked` and ejecting the socket.
- **Project Ref**: `backend/src/routes/shareRoutes.js:12-15`, `backend/src/sockets/collaborationSocket.js:146-164,233-237`.
- **Follow-up**: *What if the cluster pub/sub message is delayed?* **Answer**: Every `yjs-update` re-queries `getDocumentAccess` from MongoDB (`collaborationSocket.js:337`), plus a 30 s periodic sweep (`SOCKET_REVALIDATE_MS`) re-checks all joined sockets.
- **Misconception**: Checking permissions only at WebSocket handshake/join time.

### Q6. Does the application support Teams, Folders, or Organizations?
- **Testing**: Honest codebase knowledge (not inventing features).
- **Short Answer**: No; sharing is strictly per-document by invited email (`FINAL_PRODUCT_AUDIT.md` §1 Area 8).
- **Project Ref**: `backend/src/models/Document.js`, `frontend/src/ShareModal.js`.
- **Follow-up**: *How would you add workspaces?* **Answer**: Introduce a `Workspace` model with `members: [{ userId, role }]`, reference `workspaceId` on `Document`, and extend `access.js` to resolve inherited workspace roles.
- **Misconception**: Inventing a Workspace/Team model from Google Docs assumptions.

### Q7. How can a developer run and test the full UI locally without Google OAuth or MongoDB?
- **Testing**: Developer workflow familiarity.
- **Short Answer**: Build the frontend (`npm run build`) and run `node backend/test/e2e-server.js`, which serves the SPA on `:3001`, API on `:3000`, and fault-injection controls on `:3002` using in-memory `fakeModels`.
- **Project Ref**: `backend/test/e2e-server.js`, `README.md:40-44`.
- **Follow-up**: *How does `e2e-server.js` simulate network loss?* **Answer**: Port `:3002` exposes `/block?user=<id>`, `/unblock?user=<id>`, and `/restart` (`collab._resetForTests()` + `io.disconnectSockets(true)`).
- **Misconception**: Thinking `npm start` in `backend/` works without MongoDB.

### Q8. What happens when a document is duplicated?
- **Testing**: Route semantics and data isolation.
- **Short Answer**: `POST /documents/:id/duplicate` flushes live edits, copies `content`, `snippet`, and `wordCount` into a new private document owned by the caller, with fresh version history and empty collaborators.
- **Project Ref**: `backend/src/routes/documentRoutes.js:80-97`.
- **Follow-up**: *Can a viewer duplicate a document?* **Answer**: Yes, `withDocumentAccess("read")` permits any reader to make their own private copy.
- **Misconception**: Assuming comments or collaborators are copied onto the duplicate.

---

## Category B — Technology Selection (Q9–Q16)

### Q9. Why was Quill 2 chosen over ProseMirror/TipTap or Slate?
- **Testing**: Library-architecture fit.
- **Short Answer**: Quill's native Delta format (`{ ops: [...] }`) maps 1:1 to `Y.Text`, allowing a tiny 53-line binding (`yQuill.js`) and direct OT via `quill-delta`.
- **Project Ref**: `frontend/src/lib/yQuill.js`, `frontend/src/lib/drafts.js`.
- **Follow-up**: *What is the main downside of Quill 2?* **Answer**: Extending beyond flat block/inline formats (e.g., nested tables) is harder than in ProseMirror, and Quill mutates the DOM outside React.
- **Misconception**: Claiming Quill was chosen because it is a React component (it is pure imperative DOM).

### Q10. Why Yjs CRDT instead of centralized Operational Transformation (OT) for live editing?
- **Testing**: Distributed collaboration theory.
- **Short Answer**: Yjs merges offline and multi-instance updates deterministically without a single central transform coordinator, natively supports `RelativePosition` anchors, and compacts logs idempotently via `Y.mergeUpdates`.
- **Project Ref**: `backend/src/services/collabService.js`, `frontend/src/lib/collabSession.js`.
- **Follow-up**: *Where DOES the project still use OT?* **Answer**: In `drafts.js:128-133` (`rebaseDraft`), which uses `quill-delta`'s `diff()` and `transform()` for 3-way local draft recovery.
- **Misconception**: Thinking CRDTs and OT cannot coexist in the same app.

### Q11. Why Express 5 instead of Express 4 or Fastify?
- **Testing**: Framework knowledge.
- **Short Answer**: Express 5 (`^5.2.1`) natively catches rejected promises in async route handlers and shares `http.Server` seamlessly with Socket.IO, Helmet, CORS, and `express-rate-limit`.
- **Project Ref**: `backend/package.json`, `backend/src/server.js`.
- **Follow-up**: *Why does Express' error handler still have `try/catch` in routes?* **Answer**: Routes catch locally to log domain-specific context or map custom errors (`DiffTooLargeError`, `FENCE_LOST`) cleanly.
- **Misconception**: Saying Express 5 requires `express-async-errors`.

### Q12. Why use both `redis` (`node-redis`) and `ioredis` in `coordination.js`?
- **Testing**: Deep codebase inspection!
- **Short Answer**: `node-redis` handles standalone `REDIS_URL`, whereas `ioredis` is used for `REDIS_SENTINELS` because `node-redis` lacked a pub/sub-capable Sentinel client with `role: "master"` and `failoverDetector`.
- **Detailed Explanation**: `coordination.js:215-253` wraps `ioredis`'s `rawLock` behind a 4-method adapter (`set`, `eval`, `ping`, `quit`, `disconnect`) so `acquireRemote` and `withRemote` work identically across both libraries.
- **Project Ref**: `backend/src/services/coordination.js:181-253`.
- **Follow-up**: *What `ioredis` pitfall did `supervise()` fix?* **Answer**: `ioredis` moves a client to terminal `"end"` state if disconnected during failover; `supervise()` reconnects ended clients with backoff (`coordination.js:194-212`).
- **Misconception**: Thinking having two Redis libraries was accidental bloat.

### Q13. Why MongoDB instead of PostgreSQL?
- **Testing**: Database selection trade-offs.
- **Short Answer**: MongoDB stores Quill Delta JSON, binary `CollabUpdate` buffers, embedded `collaborators`/`replies`, and TTL-indexed `Session`/`AuthNonce` records natively while offering single-doc atomic `findOneAndUpdate` pipelines with `w:"majority"`.
- **Project Ref**: `backend/src/models/*.js`, `backend/src/services/ownership.js`.
- **Follow-up**: *What trade-off does MongoDB introduce here?* **Answer**: No foreign-key cascades (deleting a doc requires manual `Promise.all` cleanup in `documentRoutes.js:169-173`) and explicit `.populate()` calls.
- **Misconception**: Claiming MongoDB was chosen for multi-document ACID transactions (the codebase relies on single-document atomic ops instead).

### Q14. Why run `puppeteer-core` inside a separate `renderer` container rather than in the backend?
- **Testing**: Security & microservice boundary reasoning.
- **Short Answer**: Isolating Chromium in `ode-renderer` removes browser binaries from the API image and guarantees untrusted document HTML renders inside a networkless container without access to `MONGO_URI`, Redis, or `JWT_SECRET`.
- **Project Ref**: `docker-compose.yml:41-74`, `renderer/server.js`, `backend/src/services/pdfService.js`.
- **Follow-up**: *What happens if `PDF_RENDERER_URL` is unset?* **Answer**: `pdfService.js:64` falls back lazily to in-process `pdfRenderCore.js` (used in local dev/unit tests).
- **Misconception**: Thinking `renderer` is only for CPU offloading (primary driver is SSRF/RCE blast-radius isolation).

### Q15. Why CSS Modules + CSS custom properties instead of Tailwind or styled-components?
- **Testing**: Styling architecture & CSP trade-offs.
- **Short Answer**: CSS Modules compile to static CSS with zero runtime overhead, avoid runtime `<style>` injection (cleaner CSP), and pair with CSS custom properties (`tokens.css`) for instant Dark/Paper page theme switching.
- **Project Ref**: `frontend/src/styles/tokens.css`, `frontend/scripts/gen-csp.js`.
- **Follow-up**: *Why does `gen-csp.js` still allow `'unsafe-inline'` in `style-src`?* **Answer**: Quill and Google Identity Services set inline `style="..."` attributes on DOM elements (`gen-csp.js:11`).
- **Misconception**: Thinking `style-src 'unsafe-inline'` weakens `script-src` (scripts remain strict `'self'` + GIS without `'unsafe-inline'`).

### Q16. Why `transports: ["websocket"]` in `socket.io-client`?
- **Testing**: Load-balancing & transport mechanics.
- **Short Answer**: Disabling HTTP long-polling eliminates multi-request handshake affinity, allowing Nginx to load-balance Socket.IO round-robin without sticky sessions (`ip_hash`).
- **Project Ref**: `frontend/src/TextEditor.js:394`, `deploy/nginx-lb.conf:5-6`.
- **Follow-up**: *When might this fail?* **Answer**: Behind hostile corporate proxies that strip `Upgrade: websocket` headers.
- **Misconception**: Thinking Socket.IO always requires sticky sessions even with WebSocket-only mode.

---

## Category C — System Architecture (Q17–Q24)

### Q17. Walk me through the complete architecture from browser request to database.
- **Testing**: End-to-end architectural fluency.
- **Short Answer**: Browser → Nginx LB (`:8080` web / `:8081` API+WS) → static React Nginx or stateless Express/Socket.IO backends → Redis pub/sub & leases → MongoDB `w:"majority"` → isolated `render-proxy` + `ode-renderer` for PDFs.
- **Project Ref**: `docker-compose.yml`, `deploy/nginx-lb.conf`.
- **Follow-up**: *Why are `/metrics` blocked on port 8081?* **Answer**: `nginx-lb.conf:28` returns `404` publicly so internal monitoring scrapes backends on the private Docker network (or via `METRICS_TOKEN`).
- **Misconception**: Thinking the frontend container proxies API requests (the SPA calls `:8081` directly via `REACT_APP_API_BASE_URL`).

### Q18. How does graceful shutdown prevent data loss during a rolling deployment?
- **Testing**: Lifecycle & operational reliability.
- **Short Answer**: On `SIGTERM`, `server.js:215-240` flips `/ready` to `503`, disconnects sockets, flushes all active `Y.Doc` rooms to MongoDB, drains in-flight locked operations (`coordination.drain`), releases Redis leases, and closes MongoDB before exiting `0`.
- **Project Ref**: `backend/src/server.js:214-240`, `docker-compose.yml:13` (`stop_grace_period: 20s`).
- **Follow-up**: *Why must `io.disconnectSockets(true)` run BEFORE `collab.flushAll()` and `coordination.drain()`?* **Answer**: Disconnecting sockets triggers `leaveCurrentDocument` → `collab.release()` (`session-end` snapshot + compaction), so draining afterwards ensures those snapshot/release locks finish cleanly while Redis is still up.
- **Misconception**: Killing Express before flushing active Yjs rooms.

### Q19. Why does `nginx-lb.conf` configure `/export/` separately from `/`?
- **Testing**: Real production proxy debugging insight!
- **Short Answer**: `export` uses `proxy_next_upstream error timeout` (excluding `http_503`) because `503` from the PDF renderer means "queue busy", not "backend dead"; retrying or counting `503` toward `max_fails` would mark healthy backends down (`nginx-lb.conf:30-43`).
- **Project Ref**: `deploy/nginx-lb.conf:30-43`.
- **Follow-up**: *What happens on `/` for non-export routes?* **Answer**: `proxy_next_upstream error timeout http_502 http_503` retries another backend if a backend is draining (`/ready` / `503`).
- **Misconception**: Putting the same `proxy_next_upstream` rule on all routes.

### Q20. What does `GET /ready` check, and how does it differ from `GET /health`?
- **Testing**: Kubernetes/Docker probe design.
- **Short Answer**: `/health` is a fast liveness check returning `200 { ok: true }` with zero I/O; `/ready` pings MongoDB, verifies Redis lock + subscriber readiness (when configured), and checks `!state.shuttingDown`, returning `503` if any fail.
- **Project Ref**: `backend/src/server.js:97-113`, `coordination.js:304-316`.
- **Follow-up**: *Why does `coordination.ping()` check `redis.sub` readiness in addition to `redis.lock.ping()`?* **Answer**: If `sub` isn't ready, the instance would silently miss cross-instance relays (`coordination.js:309-311`).
- **Misconception**: Putting DB pings inside `/health` (causes container restart loops during transient DB elections).

### Q21. Why does `config/production.js` refuse to boot under `NODE_ENV=production`?
- **Testing**: Fail-closed configuration posture.
- **Short Answer**: To prevent deploying insecure defaults: it aborts if `JWT_SECRET` < 32 chars or is a placeholder, `CLIENT_ORIGIN` is unset or `*`, `GOOGLE_NONCE=off`, or `COOKIE_SAMESITE=none` without `TLS_TERMINATED=1`.
- **Project Ref**: `backend/src/config/production.js`, `backend/src/server.js:251-258`.
- **Follow-up**: *Why doesn't a missing `GOOGLE_CLIENT_ID` crash startup?* **Answer**: `server.js:252` filters it out into a warning so non-auth health checks/tooling can inspect the process while `/auth/google` fails closed with `503`.
- **Misconception**: Assuming missing `GOOGLE_CLIENT_ID` allows unauthenticated logins.

### Q22. How does `clientAddress.js` fix Socket.IO rate limiting behind a load balancer?
- **Testing**: Reverse-proxy networking internals.
- **Short Answer**: Behind Nginx, `socket.handshake.address` is always the LB's internal IP, causing one rate-limit bucket to throttle *all* users; `clientAddress.js` uses `proxy-addr` honoring `TRUST_PROXY` (e.g. `1` hop).
- **Project Ref**: `backend/src/utils/clientAddress.js`, `backend/src/sockets/collaborationSocket.js:58`.
- **Follow-up**: *What happens if `TRUST_PROXY` is unset?* **Answer**: `trustFn` returns `() => false`, ignoring `X-Forwarded-For` so clients cannot spoof IPs.
- **Misconception**: Reading `req.headers['x-forwarded-for']` directly without `TRUST_PROXY` hop validation (trivial IP spoofing vulnerability).

### Q23. How does the backend ensure `Version.versionNumber` uniqueness across instances?
- **Testing**: Concurrency & database constraints.
- **Short Answer**: `versionService.createVersion()` atomically increments `Document.version` (`$inc: { version: 1 }`), assigns `doc.version - 1`, and `VersionSchema` enforces a unique compound index `{ documentId: 1, versionNumber: 1 }`.
- **Project Ref**: `backend/src/services/versionService.js:41-61`, `backend/src/models/Version.js:41`.
- **Follow-up**: *How do legacy Phase 1 databases migrate safely?* **Answer**: Via `backend/scripts/migrate-version-index.js` (`--apply --renumber`), which preserves earliest numbers, renumbers later duplicates, logs to `versionmigrationlog`, and supports `--rollback`.
- **Misconception**: Computing `latestVersion + 1` in JS and saving (race condition under concurrent checkpoints/autosaves).

### Q24. How do REST routes and WebSocket rooms stay consistent?
- **Testing**: Cross-protocol architecture.
- **Short Answer**: `createHttpServer` attaches the Socket.IO server via `app.set("io", io)` (`server.js:169`), letting REST routes broadcast `comments-changed`, `document-restored`, `revalidateDocument`, `closeDocument`, and `endUserSessions` across all instances.
- **Project Ref**: `backend/src/server.js:165-170`, `backend/src/routes/*.js`.
- **Follow-up**: *How does `io.revalidateDocument` reach sockets connected to OTHER backend instances?* **Answer**: Through `io.serverSideEmitWithAck("ode:revalidate", id)` over `@socket.io/redis-adapter` (`collaborationSocket.js:181-197`).
- **Misconception**: Thinking `io.to(room).emit()` only reaches clients on the local Node process.

---

## Category D — Folder & Module Structure (Q25–Q32)

### Q25. Why are there both `backend/src/services/` and `backend/src/routes/`?
- **Testing**: Separation of concerns.
- **Short Answer**: Routes handle HTTP parsing, status codes, and Express middleware; services encapsulate transport-agnostic domain logic reused by both HTTP routes and Socket.IO handlers (`collabService`, `access`, `versionService`).
- **Project Ref**: `backend/src/routes/`, `backend/src/services/`.
- **Follow-up**: *Give an example of a service shared by REST and WebSockets.* **Answer**: `access.js` (`getDocumentAccess`) and `collabService.js` (`flush`, `applyClientUpdate`, `sync`).
- **Misconception**: Putting Mongoose queries directly inside `collaborationSocket.js` everywhere.

### Q26. What is the difference between `backend/test/` and `backend/test/integration/`?
- **Testing**: Test boundary hygiene.
- **Short Answer**: `backend/test/*.test.js` runs in-process against `helpers/fakeModels.js` (no external DB needed); `backend/test/integration/*.test.js` spawns real `mongod` replica sets and `redis-server`/Sentinel clusters.
- **Project Ref**: `backend/test/helpers/fakeModels.js`, `backend/test/integration/mongo.test.js`.
- **Follow-up**: *Name a real bug that `fakeModels.js` hid until real-DB testing caught it.* **Answer**: Missing `ref: "User"` on `Comment.replies.userId` (`Comment.js:40-42`) and `Document.collaborators.userId` (`Document.js:20-22`), because `fakeModels.js` hardcoded `.populate()` lookups!
- **Misconception**: Assuming unit tests with in-memory mocks validate Mongoose `populate()` schemas or Mongo indexes.

### Q27. Why does `renderer/` copy `backend/src/services/pdfRenderCore.js` in its Dockerfile?
- **Testing**: Build context & dependency isolation.
- **Short Answer**: `renderer/server.js` runs standalone with only `puppeteer-core` (`renderer/package.json`), avoiding pulling Express/Mongoose/Yjs into the Chromium container while sharing the exact SSRF/netns core code during local dev (`../backend/src/services/pdfRenderCore`).
- **Project Ref**: `renderer/Dockerfile:17`, `renderer/server.js:10`.
- **Follow-up**: *Why does `backend/Dockerfile` pass `PUPPETEER_SKIP_DOWNLOAD=1 --omit=optional`?* **Answer**: So the API image omits `puppeteer-core` and Chromium entirely.
- **Misconception**: Thinking `renderer/` has its own duplicated copy of rendering logic in Git.

### Q28. What is `backend/src/services/presenceService.js` and is it currently used?
- **Testing**: Dead/legacy code audit accuracy!
- **Short Answer**: It is a 44-line legacy in-memory `activeUsers` map; live presence in `collaborationSocket.js:102-113` actually uses cluster-wide `io.in(documentId).fetchSockets()` instead.
- **Project Ref**: `backend/src/services/presenceService.js`, `backend/src/sockets/collaborationSocket.js:102-113`.
- **Follow-up**: *Why would `presenceService.js` fail in production?* **Answer**: Per-process memory maps cannot see users connected to `backend2`.
- **Misconception**: Claiming `presenceService.js` powers multi-instance presence.

### Q29. What lives inside `backend/load/` vs. `qa/`?
- **Testing**: Verification tooling knowledge.
- **Short Answer**: `backend/load/` runs high-concurrency load, soak, and 12 real-process fault-injection benchmarks (`loadtest.js`, `failures.js`); `qa/` runs Playwright browser smokes and Compose/HA stack end-to-end checks (`stack-smoke.js`, `ha-failover.js`).
- **Project Ref**: `backend/load/failures.js`, `qa/stack-smoke.js`.
- **Follow-up**: *Why does `load/lib.js` disable rate limits by default?* **Answer**: To benchmark backend/Mongo/Redis capacity rather than testing `express-rate-limit` rejections (`keepSocketLimits` opts back in).
- **Misconception**: Confusing unit tests with `qa/` smoke scripts.

### Q30. Where does `frontend/scripts/gen-csp.js` run and why is it dynamic?
- **Testing**: Build-time security config.
- **Short Answer**: It runs during `frontend/Dockerfile` stage 1 (`node scripts/gen-csp.js > ode-csp.inc`) to inject the compiled `REACT_APP_API_BASE_URL` and `REACT_APP_SOCKET_URL` (plus their `ws:`/`wss:` equivalents) into Nginx's `Content-Security-Policy` `connect-src`.
- **Project Ref**: `frontend/scripts/gen-csp.js`, `frontend/Dockerfile:16`.
- **Follow-up**: *Why must `security-headers.inc` be included inside each Nginx `location` block?* **Answer**: Nginx drops inherited server/parent `add_header` directives whenever a `location` defines its own `add_header` (like `Cache-Control`).
- **Misconception**: Putting `add_header` once at `server {}` level and assuming `/static/` keeps CSP headers.

### Q31. Why is `frontend/src/lib/` separated from `frontend/src/components/`?
- **Testing**: Frontend modularity & testability.
- **Short Answer**: `lib/` contains framework-agnostic pure JS engines (`CollabSession`, `yQuill`, `commentAnchor`, `drafts`, `rangeHighlight`, `api`) that can be unit-tested in Jest without mounting React components or Quill DOM.
- **Project Ref**: `frontend/src/lib/`, `frontend/src/__tests__/collab.test.js`.
- **Follow-up**: *Give an example.* **Answer**: `collab.test.js` tests `CollabSession`, `bindQuill`, and `rebaseDraft` using a lightweight `FakeQuill` without rendering `TextEditor`.
- **Misconception**: Stuffing Yjs/draft logic directly inside React component files.

### Q32. What is `frontend/src/components/ui/`?
- **Testing**: UI primitive design.
- **Short Answer**: A small, zero-external-UI-kit library of accessible primitives (`Dialog`/`ConfirmDialog`, `Menu`/`MenuItem`, `ToastProvider`/`useToast`, `Avatar`) styled with `ui.module.css` and `tokens.css`.
- **Project Ref**: `frontend/src/components/ui/`.
- **Follow-up**: *How does `Dialog.js` trap keyboard focus?* **Answer**: Intercepts `Tab`/`Shift+Tab` in capture phase across focusable selectors inside `ref.current` and restores `document.activeElement` (`opener`) on unmount.
- **Misconception**: Assuming Radix UI or Material UI is installed.

---

## Category E — React Internals (Q33–Q40)

### Q33. How do you prevent React re-renders from breaking Quill's DOM toolbar?
- **Testing**: Controlled vs. third-party imperative DOM integration.
- **Short Answer**: `EditorToolbar.js` wraps static toolbar JSX in `export default memo(EditorToolbar)` with stable props (`toolbarRef`, `className`), so React never reconciles the picker DOM Quill constructs inside `toolbarRef`.
- **Project Ref**: `frontend/src/components/EditorToolbar.js:1-57`.
- **Follow-up**: *What happens on React 18 `StrictMode` double-mount in dev?* **Answer**: `TextEditor.js:286-331` saves `pristineToolbar = toolbarEl.innerHTML` and restores it plus clears `container.innerHTML` & `ql-*` classes in the `useEffect` cleanup.
- **Misconception**: Putting `disabled={!canEdit}` props onto buttons inside `EditorToolbar` (would re-render and wipe Quill pickers).

### Q34. Why does `EditorRoute` in `App.js` pass `key={id}` to `<TextEditor key={id} />`?
- **Testing**: React reconciliation & lifecycle mastery.
- **Short Answer**: Passing `key={id}` forces React to fully unmount the old `TextEditor` and mount a clean instance when switching documents via the sidebar, guaranteeing Quill, `CollabSession`, sockets, and timers never leak state across documents.
- **Project Ref**: `frontend/src/App.js:71-74`.
- **Follow-up**: *What happens to an unsaved final edit when switching documents?* **Answer**: `TextEditor`'s cleanup runs `finalFlushRef.current(q)` (saving a backup draft if unsaved), calls `session.sendNow()`, and delays `socket.disconnect()` by 600 ms (`TextEditor.js:567,577`).
- **Misconception**: Thinking React Router automatically remounts a component when only `:id` param changes.

### Q35. Why does `NewDocument` in `App.js` use `const started = useRef(false)`?
- **Testing**: React 18 `StrictMode` side-effect safety.
- **Short Answer**: In development `StrictMode`, effects run twice; `started.current` ensures `POST /documents` is invoked only once instead of creating two blank documents.
- **Project Ref**: `frontend/src/App.js:37-49`.
- **Follow-up**: *Why not use an `AbortController` instead?* **Answer**: Aborting a `POST /documents` HTTP request does not prevent the server from having already created the first document in MongoDB.
- **Misconception**: Relying on `AbortController` to stop server-side side effects of `POST` requests.

### Q36. How did `TextEditor.js` avoid stale closures inside Socket.IO / `CollabSession` callbacks?
- **Testing**: React hooks & ref patterns.
- **Short Answer**: Long-lived callbacks read mutable refs (`quillRef`, `collabRef`, `editableRef`, `epochRef`, `loadCommentsRef`, `recoveryRef`) instead of capturing stale React state variables from initial mount.
- **Project Ref**: `frontend/src/TextEditor.js:122-135,173`.
- **Follow-up**: *Why use `useRef` + `useState` together for `role` / `editableRef`?* **Answer**: `setRole` triggers UI re-renders (banners, Share button), while `editableRef` gives synchronous `onSynced`/`beforeunload` callbacks immediate truth without re-creating the socket effect.
- **Misconception**: Putting `role` or `comments` into the socket `useEffect` dependency array (would tear down and reconnect the WebSocket on every comment or role change).

### Q37. How does `useDocuments` implement optimistic UI updates for starring?
- **Testing**: Optimistic React state + rollback.
- **Short Answer**: `setStar` updates `documents` state immediately, awaits `PUT /documents/:id/star`, and rolls back to `!starred` before rethrowing if the API fails; `DocumentsDashboard` also guards against double-clicks with a `busy[id]` map.
- **Project Ref**: `frontend/src/hooks/useDocuments.js:44-56`, `frontend/src/DocumentsDashboard.js:117-137`.
- **Follow-up**: *Why does `PUT /:id/star` pass `{ timestamps: false }` to Mongoose?* **Answer**: Starring a document is personal and must not bump `updatedAt` ("Last modified") for other collaborators (`documentRoutes.js:106`).
- **Misconception**: Ignoring rollback on optimistic state mutations.

### Q38. Why does `LoginPage.js` poll `window.google.accounts` with `setInterval`?
- **Testing**: Asynchronous third-party script loading.
- **Short Answer**: `<script src="https://accounts.google.com/gsi/client" async defer>` loads asynchronously after React mounts; `useGoogleButton` polls every 100 ms up to 10 s (`tries > 100`), awaits `/auth/nonce`, initializes GIS, renders the button, and checks after 1.5 s if an ad-blocker hid the iframe.
- **Project Ref**: `frontend/src/LoginPage.js:14-68`.
- **Follow-up**: *What bug occurred if `renderButton` ran before `init()` finished fetching the nonce?* **Answer**: Calling `renderButton` before `initialize` caused GIS to silently render an empty container.
- **Misconception**: Assuming `window.google` is always defined on initial `useEffect`.

### Q39. How does `TextEditor.js` compute the Document Outline without blocking typing?
- **Testing**: React performance & debouncing.
- **Short Answer**: `useOutline` (`SidePanel.js:9-52`) debounces `quill.on("text-change")` by 250 ms and scans `quill.getContents().ops` for `op.attributes.header`, recording heading level, text, and character offset.
- **Project Ref**: `frontend/src/components/SidePanel.js:9-52`.
- **Follow-up**: *How are embeds accounted for when computing `index`?* **Answer**: Non-string `op.insert` increments `index` by `1` (`SidePanel.js:20`), keeping jump offsets exact.
- **Misconception**: Parsing HTML DOM `<h1>` tags directly instead of Delta ops.

### Q40. How does `focusComment` prevent jumping to a slightly stale position right after a remote edit?
- **Testing**: Debugging subtle async UI race conditions.
- **Short Answer**: Because `commentsLive` memoization throttles re-resolution by 250 ms (`anchorTick`), clicking a comment calls `withLivePositions([clicked], collabRef.current)` synchronously at click time (`TextEditor.js:873`).
- **Project Ref**: `frontend/src/TextEditor.js:869-880`.
- **Follow-up**: *How was this discovered?* **Answer**: Code comment notes an intermittent failure in `browser-smoke-cluster` right after remote edits.
- **Misconception**: Using `clicked.position` blindly from initial fetch without live CRDT resolution.

---

## Category F — JavaScript & Code Quality (Q41–Q48)

### Q41. Why does `yQuill.js` use `BINDING = { name: "quill-binding" }` and `REMOTE = "remote"`?
- **Testing**: Transaction origin tracking in reactive bindings.
- **Short Answer**: Both `quill.on("text-change")` and `ytext.observe()` fire synchronously/re-entrantly; checking `transaction.origin === BINDING` and `applying` prevents infinite echo loops, while `origin === REMOTE` prevents `CollabSession` from re-sending server updates back to the server.
- **Project Ref**: `frontend/src/lib/yQuill.js`, `frontend/src/lib/collabSession.js:98-101`.
- **Follow-up**: *Why does `yQuill.js` pass `source = "api"` to `quill.updateContents` instead of `"silent"`?* **Answer**: So `TextEditor`'s `counts` and `Outline` listeners see remote text changes (`onText` still ignores it because `source !== "user"`).
- **Misconception**: Thinking `quill.updateContents(..., "silent")` is better (would break live word counts, outline, and page height updates for remote edits!).

### Q42. How does `drafts.js` ensure `{ bold: true, italic: true }` and `{ italic: true, bold: true }` produce the same `baseHash`?
- **Testing**: Canonical serialization & hashing.
- **Short Answer**: `canonical(v)` recursively sorts object keys before `JSON.stringify`, then hashes with 32-bit FNV-1a (`hashContent`) prefixed by byte length (`${str.length}:${h.toString(16)}`).
- **Project Ref**: `frontend/src/lib/drafts.js:80-93`.
- **Follow-up**: *What happens if `localStorage` throws `QuotaExceededError`?* **Answer**: `saveDraft` catches it and returns `false` without throwing (`drafts.js:24-26`), keeping editing uninterrupted.
- **Misconception**: Using `JSON.stringify(delta)` directly (key order differences cause false `stale` warnings).

### Q43. How does `deltaConverters.js` prevent XSS and CSS injection when exporting HTML/PDF?
- **Testing**: Output encoding & sanitization.
- **Short Answer**: `escapeHtml` escapes `& < > "`, `safeUrl` permits only `https:`, `mailto:`, or `data:image/`, `COLOR` regex whitelists hex/`rgb()`/simple names, and `pdfService.buildHtml` strips `http(s)` `<img>` tags into text placeholders while injecting a strict CSP meta tag.
- **Project Ref**: `backend/src/services/deltaConverters.js:8-67`, `backend/src/services/pdfService.js:28-33`.
- **Follow-up**: *Why strip `http(s)` images in PDFs?* **Answer**: Prevents SSRF where Chromium attempts to fetch internal URLs (`pdfService.js:30-31`).
- **Misconception**: Thinking `escapeHtml` on text runs alone blocks `javascript:` hrefs or `style=` injection.

### Q44. Why does `collabService.js` use `Buffer.from(v.buffer, v.byteOffset, v.byteLength)` (`asBytes`)?
- **Testing**: Node `Buffer` / `Uint8Array` memory subtleties.
- **Short Answer**: A `Uint8Array` view might point to a slice inside a larger `ArrayBuffer` (e.g. Socket.IO binary frame); reading `v.buffer` without `byteOffset` and `byteLength` corrupts the Yjs binary update!
- **Project Ref**: `backend/src/sockets/collaborationSocket.js:23-29`.
- **Follow-up**: *What size limit applies to a single Yjs update?* **Answer**: `MAX_UPDATE_BYTES = 8 * 1024 * 1024` (8 MB) in `collabService.js:31` and `maxHttpBufferSize = 10 MB` in Socket.IO.
- **Misconception**: Calling `Buffer.from(view.buffer)` directly (classic Node binary slicing bug).

### Q45. Why are all timers in `collabService`, `coordination`, and `collaborationSocket` `.unref()`'d?
- **Testing**: Node.js event-loop lifecycle.
- **Short Answer**: Calling `timer.unref()` allows Node processes (especially tests and CLI scripts) to exit cleanly without waiting for background sweep, materialize, or renewal intervals to clear.
- **Project Ref**: `backend/src/services/collabService.js:157`, `coordination.js:100`, `collaborationSocket.js:255`.
- **Follow-up**: *Does `unref()` cause shutdown to skip flushing?* **Answer**: No, `SIGTERM` shutdown explicitly awaits `collab.flushAll()` and `coordination.drain()`.
- **Misconception**: Thinking `unref()` cancels a timer.

### Q46. How does `logger.js` prevent accidentally logging document text or secrets?
- **Testing**: Defensive logging practices.
- **Short Answer**: `clean()` strips any key matching `/token|password|secret|authorization|cookie|content|data|update|delta|ops|text|credential|email/i` and truncates strings over 200 characters.
- **Project Ref**: `backend/src/utils/logger.js:9-25`.
- **Follow-up**: *How do tests verify no sensitive data leaks into logs?* **Answer**: `logger.setSink()` captures JSON lines in `security.test.js` and asserts zero emails/tokens/content appear.
- **Misconception**: Relying purely on developers remembering not to log PII.

### Q47. How does `sessions.js` / `server.js` compare bearer tokens like `METRICS_TOKEN` or `RENDERER_TOKEN`?
- **Testing**: Timing side-channel awareness.
- **Short Answer**: Both hash both sides with SHA-256 first (normalizing variable lengths to fixed 32 bytes) and compare via `crypto.timingSafeEqual` (`server.js:66`, `renderer/server.js:15`).
- **Project Ref**: `backend/src/server.js:66`, `renderer/server.js:15`.
- **Follow-up**: *Why hash before `timingSafeEqual`?* **Answer**: `crypto.timingSafeEqual` throws if buffer lengths differ; hashing normalizes length without leaking secret length via early return!
- **Misconception**: Using `===` or checking `a.length === b.length` before `timingSafeEqual` (still leaks length).

### Q48. How does `pdfService.js` validate responses from the remote renderer?
- **Testing**: Zero-trust service-to-service communication.
- **Short Answer**: `renderRemote` treats the response as untrusted: disables redirects (`redirect: "error"`), enforces timeout via `AbortController`, checks HTTP `200`, validates `Content-Type: application/pdf`, enforces `PDF_MAX_BYTES` (50 MB) on both header and body, and verifies the `%PDF-` magic header.
- **Project Ref**: `backend/src/services/pdfService.js:40-62`.
- **Follow-up**: *Why map `503` vs `502/504` differently?* **Answer**: `503` throws `code: "BUSY"` (renderer queue full), while network/502/504 throws `code: "UNAVAILABLE"`, both returning `503` + `Retry-After: 5` to the client.
- **Misconception**: Blindly forwarding whatever bytes a downstream microservice returns.

---

## Category G — Algorithms & Data Structures (Q49–Q56)

### Q49. Explain how Yjs state-vector synchronization works in `yjs-sync`.
- **Testing**: CRDT protocol mechanics.
- **Short Answer**: Each client sends its `Y.encodeStateVector(ydoc)` (`{clientID -> clock}`); the server computes `Y.encodeStateAsUpdate(room.ydoc, clientSV)` (only missing ops) and returns its own `stateVector`, letting the client compute and push `Y.encodeStateAsUpdate(ydoc, serverSV)` back.
- **Project Ref**: `frontend/src/lib/collabSession.js:198-228`, `backend/src/services/collabService.js:189-209`.
- **Follow-up**: *What does `missing.length > 2` check in `collabSession.js:217`?* **Answer**: An empty Yjs v1 update encodes to 2 zero bytes (`0x00, 0x00`); skipping `<= 2` avoids an unnecessary `yjs-update` round-trip when the server already has everything.
- **Misconception**: Thinking `yjs-sync` sends the entire document in both directions every time.

### Q50. Why does `collabService.js` always enforce a trailing `\n` in `seedDelta`?
- **Testing**: Quill Delta & Y.Text invariant.
- **Short Answer**: Quill documents always terminate with `\n` (which carries formatting attributes for the final line). Without it, character indices and final-line formatting drift between Quill and `Y.Text`.
- **Project Ref**: `backend/src/services/collabService.js:45-53,100-101`, `frontend/src/lib/yQuill.js:9-10`.
- **Follow-up**: *Why does line 100 mention `sanitize: false`?* **Answer**: Yjs's `applyDelta(ops)` defaults to `sanitize: true` keeping the trailing newline, whereas `sanitize: false` would strip it.
- **Misconception**: Treating `[{ insert: "" }]` as a valid Quill document state.

### Q51. Explain the 3-way OT merge used in `rebaseDraft()`.
- **Testing**: Operational Transformation mechanics.
- **Short Answer**: `mine = base.diff(draft)` and `theirs = base.diff(current)`; `theirs.transform(mine, true)` transforms the offline user's diff past collaborators' changes so applying the result to `current` preserves both users' edits.
- **Project Ref**: `frontend/src/lib/drafts.js:128-133`, `frontend/src/TextEditor.js:742-748`.
- **Follow-up**: *What happens if `baseContent` was omitted because the doc exceeded `MAX_BASE_LENGTH` (200k chars)?* **Answer**: It falls back to `current.diff(draft)`, replacing server text after first saving a safety checkpoint (`TextEditor.js:734,747`).
- **Misconception**: Thinking Yjs merges a JSON `localStorage` draft (JSON has no Yjs client clocks, so OT on Deltas is required).

### Q52. How do `Y.RelativePosition` comment anchors keep edge typing outside the comment?
- **Testing**: CRDT relative position `assoc` semantics.
- **Short Answer**: `makeAnchor` creates `start` with `assoc = 0` and `end` with `assoc = -1` (`commentAnchor.js:18-19`). Typing at `start` inserts before the anchored character (`start` shifts right); typing at `end` inserts after the last anchored character (`end` stays fixed), while typing inside extends `[start, end)`.
- **Project Ref**: `frontend/src/lib/commentAnchor.js:16-22`, `frontend/src/__tests__/anchor.test.js:23-30`.
- **Follow-up**: *Why do `indexText` and `indexedText` convert embeds to `\uFFFC` / `\u0000`?* **Answer**: Embeds (images) take 1 index slot in Quill and `Y.Text`, whereas `toString()` omits them.
- **Misconception**: Using `assoc = 0` for both `start` and `end` (typing immediately after the commented word would wrongly expand the comment highlight).

### Q53. How do comments survive a version restore if `Y.RelativePosition` only works within one epoch?
- **Testing**: Cross-epoch migration design.
- **Short Answer**: Each comment stores `quote` (up to 400 chars). When `resolveComments` sees `c.anchor.epoch !== room.epoch`, it calls `findQuote(text, c.quote, stored.index)` to locate the nearest matching text and silently upgrades the comment with a new-epoch anchor.
- **Project Ref**: `backend/src/services/collabService.js:471-514`.
- **Follow-up**: *What if the restored version does not contain the quoted text?* **Answer**: It marks `orphaned: true, position: null` and renders the preserved `quote` in the sidebar so discussion history is never lost.
- **Misconception**: Re-using old-epoch `RelativePosition` bytes in a newly seeded `Y.Doc` (new `Y.Doc` has different clientIDs/clocks, so old relative positions fail to resolve).

### Q54. How does `diffService.js` protect the server from DoS on huge comparisons?
- **Testing**: Algorithmic bounding.
- **Short Answer**: Checks `a.length + b.length > 2_000_000` upfront and passes `{ timeout: 4000 }` to `diffWordsWithSpace`, throwing `DiffTooLargeError` (HTTP `413`).
- **Project Ref**: `backend/src/services/diffService.js:4-30`, `backend/src/routes/versionRoutes.js:116`.
- **Follow-up**: *Are formatting-only changes reported in the diff?* **Answer**: No; `diffDeltas` operates on `plainText` (`diffService.js:17-21`).
- **Misconception**: Allowing unbounded Myers diff ($O(ND)$) on arbitrary inputs in the Node event loop.

### Q55. Explain `TokenBucket` complexity and behavior in `utils/tokenBucket.js`.
- **Testing**: Rate-limiting algorithms.
- **Short Answer**: Lazy token bucket using $O(1)$ time/memory: refills `(now - last) / 1000 * refillPerSec` capped at `capacity` on each `take()`, returning `0` if allowed or exact `retryAfterMs` if throttled.
- **Project Ref**: `backend/src/utils/tokenBucket.js`.
- **Follow-up**: *How are Socket.IO rate buckets stored without breaking cross-instance `fetchSockets()`?* **Answer**: Kept in a local `buckets` Map keyed by `socket.id` rather than `socket.data`, keeping `socket.data` JSON-serializable across Redis (`collaborationSocket.js:48-51`).
- **Misconception**: Using `setInterval` timers to refill every user's bucket.

### Q56. Why does `FindReplaceBar` replace matches in reverse order on "Replace All"?
- **Testing**: Index-invalidation awareness.
- **Short Answer**: `[...matches].reverse().forEach(replaceAt)` (`FindReplaceBar.js:86`) replaces from the end of the document backward so changing text length at later indices never invalidates earlier match indices.
- **Project Ref**: `frontend/src/components/FindReplaceBar.js:83-87`.
- **Follow-up**: *How does `replaceAt` preserve bold/italic styling?* **Answer**: Reads `inlineFormatAt(quill, index)` and passes `fmt` into `quill.insertText(index, replacement, fmt, "user")`.
- **Misconception**: Replacing forward without adjusting offsets.

---

## Category H — State Management (Q57–Q64)

### Q57. Explain `CollabSession`'s `generation` counter and why it is critical.
- **Testing**: Asynchronous state-machine safety.
- **Short Answer**: `disconnected()` and `reset(epoch)` increment `this.generation`; async Socket.IO callbacks (`_send`, `sync`) check `if (gen !== this.generation || this.destroyed) return`, preventing stale timeouts/acks from previous connections or epochs from corrupting `inflight` or `synced`.
- **Project Ref**: `frontend/src/lib/collabSession.js:44,131-135,194,201-205,257`.
- **Follow-up**: *What happens to edits made while `synced === false`?* **Answer**: `_local` sets `this.needsPush = true`, and the next `sync()` computes and sends the full state-vector delta.
- **Misconception**: Assuming Socket.IO cancels pending ack callbacks when a socket disconnects.

### Q58. Why does `AuthContext` maintain both React `token` state and module-level `liveToken` in `api.js`?
- **Testing**: React state stability vs. mutable token rotation.
- **Short Answer**: Rotating `token` in React state every 12 minutes would re-trigger `useEffect` hooks in `TextEditor` (tearing down and reconnecting Socket.IO and reloading documents!). Keeping the *live* JWT in `liveToken` lets `api.js` and Socket.IO's `auth` callback use fresh tokens silently while `token` state stays stable for the session.
- **Project Ref**: `frontend/src/AuthContext.js:23,28-30`, `frontend/src/lib/api.js:14-16`, `frontend/src/TextEditor.js:395`.
- **Follow-up**: *Notice line 30: `setToken((prev) => prev || data.token)`!* **Answer**: Yes—once `token` is truthy, subsequent refreshes leave it untouched so downstream effects never re-run!
- **Misconception**: Storing the refreshed JWT in `useState` and passing it into every `useEffect` dependency array.

### Q59. What is `collabMaterializedSeq` vs. `collabHeadSeq` vs. `collabFence` on `Document`?
- **Testing**: Distributed state fields mastery.
- **Short Answer**: `collabFence` is the authoritative monotonic lock generation; `collabHeadSeq` is the advisory highest claimed log sequence under that fence; `collabMaterializedSeq` is the highest `seq` already written to `Document.content`.
- **Project Ref**: `backend/src/models/Document.js:45-51`, `backend/src/services/collabService.js:127-143,337-339`.
- **Follow-up**: *How does `flushInner` know if another backend instance accepted edits that haven't been materialized yet?* **Answer**: It queries the latest `CollabUpdate.seq` for `(documentId, epoch)` and compares `head.seq > doc.collabMaterializedSeq` (`collabService.js:337-338`).
- **Misconception**: Checking only `room.dirty` in local memory (would miss un-materialized edits held on `backend2`).

### Q60. When does `collabService` evict an in-memory `room`?
- **Testing**: Memory management on the backend.
- **Short Answer**: On (1) `release()` when all local sockets leave (`discardRoom` in `finally`), (2) `flushInner()` if a room wasn't already open locally, (3) `startEpochLocked()` / `drop()`, and (4) **immediately** on any invalid update or persistence/fencing error.
- **Project Ref**: `backend/src/services/collabService.js:39-43,257,280,342,394`.
- **Follow-up**: *Why does `release()` take `{ clusterEmpty }`?* **Answer**: Every leaving local group flushes `Document.content` and frees local RAM, whereas `session-end` version snapshot and compaction run only when `io.in(id).fetchSockets()` confirms zero editors remain across the entire cluster (`collaborationSocket.js:128-133`).
- **Misconception**: Keeping every ever-opened `Y.Doc` pinned in server RAM forever.

### Q61. How does `lockContext.js` prevent accidental unfenced writes?
- **Testing**: `AsyncLocalStorage` and fail-closed invariants.
- **Short Answer**: `coordination.withLock` runs callbacks inside `AsyncLocalStorage` (`lockContext.run(docId, lock, fn)`). `fencing.js` reads `lockContext.current(docId)`; if Redis coordination is active (`isEnforcing()`) and a call chain lacks a lock, `holder()` throws `FenceLostError`.
- **Project Ref**: `backend/src/services/lockContext.js`, `backend/src/services/fencing.js:47-52`.
- **Follow-up**: *Can nested locks on TWO different documents coexist in one async call chain?* **Answer**: Yes, `lockContext.run` clones the parent `Map` (`new Map(parent || [])`) so outer document locks remain visible.
- **Misconception**: Passing `fence` explicitly as an argument to every helper function (or failing open if omitted).

### Q62. What does `starredBy` on `Document` look like and how is privacy preserved?
- **Testing**: Data projection & privacy.
- **Short Answer**: `starredBy` is an array of `User` ObjectIds; `documentRoutes.clientView()` strips `starredBy` and returns only a per-caller boolean `starred` (`documentRoutes.js:24-28`).
- **Project Ref**: `backend/src/routes/documentRoutes.js:24-28`, `backend/src/models/Document.js:54`.
- **Follow-up**: *Why use `$addToSet` and `$pull`?* **Answer**: Idempotent atomic array updates safe under concurrent clicks.
- **Misconception**: Returning `starredBy` array to the browser.

### Q63. How does `CollabSession` know everything the user typed is durably saved?
- **Testing**: Client save state accuracy.
- **Short Answer**: `get idle()` is true only when `this.synced && this.inflight === 0 && !this.needsPush && this.outbox.length === 0`. Only when `idle` becomes true does `_maybeIdle()` emit `"saved"` and call `markAcked()` to delete the `localStorage` draft.
- **Project Ref**: `frontend/src/lib/collabSession.js:91-93,160-168`, `frontend/src/TextEditor.js:224-234,420-423`.
- **Follow-up**: *What does `saveNow()` (`Cmd+S`) return?* **Answer**: `collabSession.flush()` returns a Promise resolving `true` once `idleWaiters` fires, or `false` on timeout/offline.
- **Misconception**: Marking `"Saved"` immediately on `socket.emit()` without waiting for MongoDB ack.

### Q64. How does `DocumentsDashboard` persist user preferences without backend user-settings endpoints?
- **Testing**: Client storage separation.
- **Short Answer**: Non-sensitive UI preferences (`ode_view`, `ode_sort`, `ode_layout`, `ode_page`, `ode_sidebar`) live in `localStorage` wrapped in `try/catch`, while credentials are strictly banned from `localStorage`.
- **Project Ref**: `frontend/src/DocumentsDashboard.js:37-50,60-68`, `frontend/src/TextEditor.js:66-79`.
- **Follow-up**: *What happens in Safari Private Mode if `localStorage` throws?* **Answer**: Fallback helpers return defaults silently without crashing the UI.
- **Misconception**: Assuming `localStorage` is completely unused after Phase 6 removed `ode_auth`.

---

## Category I — Rendering & Browser Mechanics (Q65–Q72)

### Q65. How does Find & Replace highlight matches without corrupting Quill's Delta or Yjs history?
- **Testing**: Modern browser APIs + rich-text isolation.
- **Short Answer**: `rangeHighlight.js` converts Quill leaf positions to DOM `Range` objects via `quill.getLeaf()` and registers them on `CSS.highlights` (`::highlight(find-match)` / `::highlight(find-current)`), painting highlights purely in CSS without touching the document model.
- **Project Ref**: `frontend/src/lib/rangeHighlight.js:30-53`, `frontend/src/styles/editor.css`.
- **Follow-up**: *What happens on browsers lacking `CSS.highlights`?* **Answer**: `highlightsSupported` checks feature presence; without it, highlights no-op safely while navigation/replacement still work (`focusComment` also calls `q.setSelection`).
- **Misconception**: Applying `{ background: "yellow" }` via `quill.formatText` for search matches (would broadcast search highlights to all collaborators!).

### Q66. How does `TextEditor` implement "Pages" layout vs. "Flow" layout?
- **Testing**: Responsive DOM measurement.
- **Short Answer**: `ResizeObserver` tracks `canvasWidth`; below `880 px` (`PAGES_MIN_WIDTH`) it automatically switches to `flow`. In `pages` mode, an effect calculates `Math.max(1, Math.ceil((natural + GAP) / (1056 + 32)))` and snaps `quill.root.style.height` to exact `1056 px` (11-inch US Letter at 96 dpi) page multiples, whereas exported PDFs use `format: "A4"` (`pdfRenderCore.js:67`).
- **Project Ref**: `frontend/src/TextEditor.js:165,199-205,668-696`, `backend/src/services/pdfRenderCore.js:67`.
- **Follow-up**: *Why use `1056 px + 32 px`?* **Answer**: Matches the CSS repeating linear-gradient page-gap rhythm in `editor.css`.
- **Misconception**: Rendering separate `<div class="page">` DOM elements per page (incompatible with Quill's single `contenteditable` root).

### Q67. Why does `TextEditor` wrap `quill.root` cleanups manually on unmount?
- **Testing**: Imperative DOM cleanup in React 18.
- **Short Answer**: Quill adds `.ql-container`, `.ql-snow`, DOM children, and converts toolbar `<select>` elements into `.ql-picker` spans; cleanup removes classes and restores `pristineToolbar` so remounting (or `StrictMode`) never duplicates toolbars.
- **Project Ref**: `frontend/src/TextEditor.js:285-332`.
- **Follow-up**: *Why does `VersionViewer`'s `<Preview>` do the same?* **Answer**: `VersionViewer.js:10-22` instantiates a read-only Quill without a toolbar and resets `host.innerHTML` and `host.className` in cleanup.
- **Misconception**: Thinking React removes DOM nodes created imperatively by third-party libraries inside a `ref` on StrictMode re-runs.

### Q68. How do pasted images work in the editor and in exports?
- **Testing**: End-to-end media handling.
- **Short Answer**: Toolbar `imageHandler` caps files at `2.5 MB`, encodes via `FileReader.readAsDataURL`, and embeds them into the Delta; HTML/PDF exports render `data:image/` URIs directly, DOCX notes `[image]`, and Markdown outputs `![image]()`.
- **Project Ref**: `frontend/src/TextEditor.js:289-309`, `backend/src/services/deltaConverters.js`, `backend/src/routes/exportRoutes.js:60-61`.
- **Follow-up**: *Why `2.5 MB`?* **Answer**: Base64 adds ~33% overhead (~3.3 MB), staying safely under Socket.IO's `10 MB` frame limit, `MAX_UPDATE_BYTES` (`8 MB`), and MongoDB's `16 MB` BSON document limit.
- **Misconception**: Assuming images are uploaded to `/uploads` on the backend.

### Q69. How does `TextEditor` warn users before closing a tab with unsaved edits?
- **Testing**: Browser lifecycle hooks.
- **Short Answer**: A `beforeunload` listener checks `unsavedRef.current && editableRef.current`, writes an emergency `localStorage` draft, triggers `session.sendNow()`, and sets `e.returnValue = ""` to prompt the user.
- **Project Ref**: `frontend/src/TextEditor.js:544-557`.
- **Follow-up**: *Why doesn't `sendNow()` wait for an ack?* **Answer**: Browsers tear down pages immediately during unload; the `localStorage` draft acts as the guaranteed backup if the WebSocket frame doesn't land before the socket closes.
- **Misconception**: Thinking `await saveNow()` works synchronously inside `beforeunload`.

### Q70. How are remote cursors colored and cleaned up?
- **Testing**: Realtime awareness UI.
- **Short Answer**: `collaborationSocket.js:13-20` assigns deterministic colors from a 6-color palette by summing character codes of `userId`; `cursor-move` broadcasts `{ cursorId: socket.id, range, user }`, and `leaveCurrentDocument` emits `cursor-remove` when a user disconnects or switches docs.
- **Project Ref**: `backend/src/sockets/collaborationSocket.js:13-20,119,379-388`, `frontend/src/TextEditor.js:513-518`.
- **Follow-up**: *Are cursor positions persisted in MongoDB?* **Answer**: No, they are purely ephemeral socket broadcasts rate-limited at 60 burst / 30 per sec (`collaborationSocket.js:94`).
- **Misconception**: Storing cursor positions inside `Y.Doc` (would pollute `CollabUpdate` log and version history!).

### Q71. How does `TextEditor` avoid sending duplicate `user-typing` or `cursor-move` events on remote changes?
- **Testing**: Quill `source` parameter distinction.
- **Short Answer**: `onText` checks `if (source !== "user") return`, and `onSelection` checks `if (source === "user" && range ...)`, ignoring `"api"` and `"silent"` updates triggered by Yjs sync.
- **Project Ref**: `frontend/src/TextEditor.js:528-538`.
- **Follow-up**: *How long does the typing indicator remain visible?* **Answer**: A 1-second sweep removes entries older than `2500 ms` (`TextEditor.js:520-526`).
- **Misconception**: Triggering typing indicators on `"api"` updates (would echo remote users back as typing locally).

### Q72. How does `App.js` handle `downloadFile` authentication without exposing tokens in query strings?
- **Testing**: Secure file download patterns.
- **Short Answer**: `downloadFile` (`lib/api.js:60-82`) uses `fetch()` with `Authorization: Bearer <token>` (retrying once on `401` after refresh), creates a Blob `ObjectURL`, and clicks a temporary `<a download>` element rather than navigating to `/export/.../pdf?token=...`.
- **Project Ref**: `frontend/src/lib/api.js:60-82`.
- **Follow-up**: *Why is avoiding `?token=` in URLs important?* **Answer**: Query strings leak JWTs into Nginx access logs, browser history, and `Referer` headers.
- **Misconception**: Using `<a href="/export/...">` directly (fails `requireAuth` since access JWT isn't in a cookie).

---

## Category J — Distributed Coordination, Concurrency & Failover (Q73–Q80)

### Q73. Why is a Redis distributed lock (`SET NX PX`) NOT sufficient for correctness by itself?
- **Testing**: Distributed systems fundamentals (Martin Kleppmann's fencing problem).
- **Short Answer**: A Node process holding a Redis lease can pause (GC/CPU stall) longer than the 15 s TTL, or a Redis primary failover can drop an un-replicated lock key, allowing a second instance to acquire the lock while the first still believes it holds it.
- **Project Ref**: `backend/src/services/coordination.js:18-21`, `backend/src/services/fencing.js:7-18`, `backend/test/integration/sentinelPremise.test.js`.
- **Follow-up**: *How does ODE solve this?* **Answer**: With MongoDB's monotonic `Document.collabFence` token + `assertHolder` claim/commit + unique partial index `{documentId, epoch, seq}`.
- **Misconception**: Believing Redlock or `SET NX PX` provides linearizable mutual exclusion across arbitrary process pauses and async replication.

### Q74. Trace what happens if Backend A pauses mid-update, loses its Redis lease, Backend B writes `seq = 5`, and Backend A wakes up and tries to write `seq = 5`.
- **Testing**: Concrete failure-mode trace.
- **Short Answer**: Backend B already incremented `Document.collabFence` (say from 10 → 11) and inserted `seq = 5`. When Backend A wakes up, either `assertHolder` fails with `FENCE_LOST` (`collabFence` 10 != 11) or `CollabUpdate.create` fails with `E11000` duplicate key. Backend A discards its room and returns `{ ok: false, code: "persist" }`.
- **Project Ref**: `backend/src/services/collabService.js:272-296`, `backend/src/services/fencing.js:72-84`, `backend/src/sockets/collaborationSocket.js:357`.
- **Follow-up**: *What if Backend A inserted `seq = 5` BEFORE Backend B ran `acquire()`, and then paused before `assertHolder("append-commit")`?* **Answer**: `append-commit` throws `FENCE_LOST`; Backend A refuses to ack to the sender (`code: "persist"`), cleans up if the epoch moved (`discardDeadEpochRow`), or sets `keptRow = true` returning `{ ok: false, code: "persist", relay: true }` so `collaborationSocket.js:357` still relays the valid idempotent row to peers while the sender re-syncs cleanly.
- **Misconception**: Retrying the write automatically inside the stale backend without re-acquiring a fresh lock + fence.

### Q75. Why does `coordination.js` disable Redis offline queuing on the `lock` client (`disableOfflineQueue: true` / `enableOfflineQueue: false`)?
- **Testing**: Fail-fast vs. buffering under outages.
- **Short Answer**: If the lock client queued commands while Redis was down, operations would hang silently or execute out-of-order after reconnect; failing fast causes `withLock` to fail closed immediately (`coordination.js:187-189,240`).
- **Project Ref**: `backend/src/services/coordination.js:187-190,236-240`.
- **Follow-up**: *Are `pub` and `sub` configured the same way?* **Answer**: `pub` wraps `publish()` in `safePublisher` Proxy so unhandled rejections don't crash Node (`coordination.js:288-302`), while `redis.sub.on("ready")` triggers `io.resyncLocalClients()` after reconnect.
- **Misconception**: Enabling `enableOfflineQueue: true` on distributed lock clients.

### Q76. Why is `readConcernLevel: "majority"` explicitly set in `config/db.js`?
- **Testing**: MongoDB replica set edge cases (`PHASE_5B_VERIFICATION.md`).
- **Short Answer**: With default `"local"` read concern, a soon-to-be-deposed primary could read an uncommitted `CollabUpdate` row written before a partition, treat a client's re-sent update as a duplicate, ack it, and then roll back the row during failover!
- **Project Ref**: `backend/src/config/db.js:9-16`.
- **Follow-up**: *What happens to writes if only 1 of 3 Mongo members is alive?* **Answer**: `w: "majority"` writes block/timeout or fail explicitly (zero false acks) until a 2-of-3 majority returns.
- **Misconception**: Thinking `w: "majority"` alone prevents stale-primary dirty reads.

### Q77. Explain the "Sentinels return too late" failure mode documented in `RUNBOOKS.md` §4 & `failures.js` #12.
- **Testing**: Deep Sentinel operational behavior.
- **Short Answer**: Sentinel refuses to promote a replica whose `master_link_down_time` exceeds `(time since Sentinel saw primary down) + 10 * down-after-milliseconds`. If all Sentinels and the Redis primary die and Sentinels return >14 s later (with 1 s `down-after`), Sentinel logs `-failover-abort-no-good-slave` and stays fail-closed until the old primary restarts.
- **Project Ref**: `RUNBOOKS.md:45`, `backend/load/failures.js:43-49`.
- **Follow-up**: *How does the application behave during that outage?* **Answer**: `/ready` returns `503` and 0 writes are acknowledged (`okAcksDuringTotalCoordinationOutage === 0`).
- **Misconception**: Assuming Redis Sentinel always promotes a replica regardless of outage sequence.

### Q78. How does ODE recover from Redis Pub/Sub dropping a `yjs-update` broadcast during a failover?
- **Testing**: At-most-once pub/sub compensation.
- **Short Answer**: Three independent mechanisms in `collabSession.js` and `collaborationSocket.js`: (1) server emits `"collab-resync"` when `redis.sub` emits `"ready"`, (2) client detects Yjs `pendingStructs`/`pendingDs` gaps and triggers `_resyncSoon()`, (3) 30 s anti-entropy sync on active visible tabs.
- **Project Ref**: `frontend/src/lib/collabSession.js:45-72`, `backend/src/server.js:205-212`, `backend/src/sockets/collaborationSocket.js:204-214`.
- **Follow-up**: *What is the known limitation if a client stayed connected during a Redis outage and `sub` never restarted?* **Answer**: `RUNBOOKS.md` §6 notes it catches up on its next anti-entropy sync (or page reload).
- **Misconception**: Thinking Redis Pub/Sub guarantees at-least-once delivery across disconnects.

### Q79. How does `ownership.js` transfer ownership without overwriting concurrent collaborator changes?
- **Testing**: Atomic MongoDB aggregation pipeline updates.
- **Short Answer**: `Document.findOneAndUpdate` matches `{ _id: documentId, owner: from }` and uses an aggregation pipeline (`$set` + `$filter` + `$concatArrays`) computed server-side from the live `collaborators` array, removing `to` and adding `from` as `"editor"` in one majority write.
- **Project Ref**: `backend/src/services/ownership.js:8-28`, `backend/src/routes/shareRoutes.js:120-162`.
- **Follow-up**: *What HTTP status is returned if two transfer requests race?* **Answer**: The loser matches 0 documents and returns `409 Ownership changed concurrently`.
- **Misconception**: Reading `doc.collaborators` in JS, mutating the array, and calling `doc.save()` (vulnerable to lost updates and double transfers).

### Q80. Why does `fencing.assertHolder` use `{ w: 1 }` for `"append-claim"` and `{ w: "majority" }` for `"append-commit"`?
- **Testing**: Latency vs. durability optimization in distributed consensus.
- **Short Answer**: A claim only checks current ownership before inserting; waiting for majority replication on the claim would stall inserts behind it while majority is unavailable, whereas `acquire()` and `append-commit` are both `w: "majority"`, so a claim on a deposed primary can never produce a client acknowledgement (`fencing.js:78-81`).
- **Project Ref**: `backend/src/services/fencing.js:72-84`.
- **Follow-up**: *What does `$max: { collabHeadSeq: seq }` achieve?* **Answer**: Converts `assertHolder` from a pure read into an atomic conditional write routed to the primary.
- **Misconception**: Thinking `findOne` is sufficient to prove fence ownership in MongoDB.


---

## Category K — Performance & Optimization (Q81–Q88)

### Q81. How does the editor avoid sending one WebSocket message per keystroke?
- **Testing**: Client batching & latency trade-off.
- **Short Answer**: `CollabSession._local` buffers Yjs updates in `this.outbox` for `BATCH_MS = 30` ms and collapses them via `Y.mergeUpdates(this.outbox)` before sending (`collabSession.js:5,116-128`).
- **Project Ref**: `frontend/src/lib/collabSession.js:5,116-128`.
- **Follow-up**: *What happens on page close?* **Answer**: `sendNow()` calls `_flushOutbox()` immediately without waiting for the 30 ms timer.
- **Misconception**: Debouncing typing by 1–2 seconds (would ruin real-time feel).

### Q82. How does the backend avoid rewriting `Document.content` on every `yjs-update`?
- **Testing**: Write amplification mitigation.
- **Short Answer**: Edits append tiny binary rows to `CollabUpdate` immediately, while `scheduleMaterialize()` debounces converting `Y.Text.toDelta()` + updating `Document.content` to `COLLAB_MATERIALIZE_MS = 1000` ms (`collabService.js:149-158`).
- **Project Ref**: `backend/src/services/collabService.js:32,119-158`.
- **Follow-up**: *How do REST readers avoid seeing 1-second stale `Document.content`?* **Answer**: `withDocumentAccess` calls `collab.flush(id)` and `GET /documents` calls `collab.flushFor(ids)` before reading `Document.content` / `snippet`.
- **Misconception**: Thinking `Document.content` can be up to 1 second stale on `GET /documents/:id` or `/export/.../pdf`.

### Q83. Explain the B3 `GET /documents` flush optimization (`flushFor`).
- **Testing**: $O(N)$ scaling fix found in real codebase comments!
- **Short Answer**: Previously, `GET /documents` flushed *every* active room on the backend instance, making a dashboard refresh cost $O(\text{all active rooms})$ locked writes; now it queries visible IDs first and calls `collab.flushFor(ids)` + `.select("-content")` (`documentRoutes.js:39-46`).
- **Project Ref**: `backend/src/routes/documentRoutes.js:39-46`, `backend/src/services/collabService.js:357-360`.
- **Follow-up**: *Why `.select("-content")` on `GET /documents`?* **Answer**: Dashboard cards only show `title`, `snippet`, `wordCount`, `updatedAt`, and `starred`, avoiding megabytes of Delta JSON/base64 images.
- **Misconception**: Returning full document bodies in list endpoints.

### Q84. How does log compaction keep `loadRoom()` fast without blocking?
- **Testing**: Bounded log replay.
- **Short Answer**: Every `COLLAB_COMPACT_EVERY` (`100`) updates or when the cluster room empties, `compactLocked` runs `Y.mergeUpdates()` into a single `CollabUpdate` row at `seq + 1` and deletes the old rows (`collabService.js:161-184`).
- **Project Ref**: `backend/src/services/collabService.js:33,161-184`.
- **Follow-up**: *Why does the merged row take `previousSeq + 1` instead of overwriting `seq = 1`?* **Answer**: So other backend instances running `catchUp()` (`seq > room.seq`) read the merged row cleanly once (idempotent) without missing anything or hitting `E11000`.
- **Misconception**: Deleting old rows before inserting the merged row (would lose the entire epoch on crash!).

### Q85. How does `TextEditor.js` avoid freezing the main thread on large documents?
- **Testing**: UI throttling & bounded computation.
- **Short Answer**: Word counts (`200 ms`), outline (`250 ms`), comment anchors (`250 ms`), Find & Replace (`150 ms`), and `localStorage` drafts (`400 ms`) are all debounced/throttled, while delta hashing stops above `500,000` chars (`MAX_HASH_LENGTH`).
- **Project Ref**: `frontend/src/TextEditor.js:58-60,219-234,625-666`, `SidePanel.js:38-48`, `FindReplaceBar.js:35-45`.
- **Follow-up**: *What happens to draft recovery if a doc exceeds `MAX_BASE_LENGTH` (`200,000`)?* **Answer**: `ackedContentRef` is `null`, so recovery falls back to diffing against current content instead of 3-way OT rebase.
- **Misconception**: Running synchronous `JSON.stringify` + FNV-1a on every `keydown`.

### Q86. How does `pdfRenderCore.js` prevent Chromium OOM crashes under concurrent PDF export bursts?
- **Testing**: Concurrency bounding & backpressure.
- **Short Answer**: An internal semaphore limits active Chromium instances to `PDF_CONCURRENCY` (`2`) and queued requests to `PDF_QUEUE` (`6`) with a `30 s` timeout, rejecting excess requests immediately with `code: "BUSY"` → HTTP `503` + `Retry-After: 5`.
- **Project Ref**: `backend/src/services/pdfRenderCore.js:29-44,71-76`, `backend/src/routes/exportRoutes.js:42-45`.
- **Follow-up**: *What happens to a hung Chromium process after `TIMEOUT_MS`?* **Answer**: `finally` closes `browser` and falls back to `browser.process()?.kill("SIGKILL")` (`pdfRenderCore.js:75`).
- **Misconception**: Launching one Chromium process per incoming HTTP request unboundedly.

### Q87. Why does `backend/load/lib.js` track `genLagMs` (load-generator event-loop lag)?
- **Testing**: Benchmarking rigor.
- **Short Answer**: To detect if the load-generator process itself became CPU-saturated; otherwise generator event-loop stalls masquerade as high server ACK latency (`lib.js:80-81,85`).
- **Project Ref**: `backend/load/lib.js:80-85`, `backend/load/eld-hook.js`.
- **Follow-up**: *What does `eld-hook.js` measure?* **Answer**: Server-side Node event-loop delay inside the target backend instances.
- **Misconception**: Trusting benchmark p99 latency without monitoring the load generator's own saturation.

### Q88. What is the single biggest performance bottleneck if you had to scale to 10,000-page documents with hundreds of images?
- **Testing**: Identifying real architectural bottlenecks (Hypothetical scaling analysis).
- **Short Answer**: Inline base64 images inside `Document.content` / `CollabUpdate` BSON documents (approaching MongoDB's 16 MB BSON cap) and loading the entire `Y.Doc` in RAM/Browser without chunking.
- **Project Ref**: `frontend/src/TextEditor.js:57`, `backend/src/services/collabService.js:31`.
- **Follow-up**: *How would you fix it?* **Answer**: Upload images to S3/GCS via pre-signed URLs and store only image URLs/asset IDs in Quill Deltas (updating `pdfService.js` to fetch only from a trusted internal CDN/allowlist).
- **Misconception**: Claiming MongoDB can store arbitrary-size `CollabUpdate` buffers without hitting the 16 MB BSON limit.

---

## Category L — Browser Internals & Networking (Q89–Q96)

### Q89. How does `AuthContext` prevent multiple open tabs from colliding on `/auth/refresh`?
- **Testing**: Browser concurrency APIs (`Web Locks API`).
- **Short Answer**: `withLock` wraps `refresh()` in `navigator.locks.request("ode-refresh", fn)`, serializing refreshes in browsers supporting Web Locks, and the backend backs it up with a 10 s `REFRESH_GRACE_MS` `409 retry` window.
- **Project Ref**: `frontend/src/AuthContext.js:19,37-55`, `backend/src/services/sessions.js:57-58`.
- **Follow-up**: *Why keep BOTH `navigator.locks` and backend `REFRESH_GRACE_MS`?* **Answer**: Older browsers or separate browser profiles/races may lack Web Locks, and network timing can still overlap cookie updates.
- **Misconception**: Thinking `localStorage` mutexes are reliable across tabs.

### Q90. Why does `frontend/security-headers.inc` set `Cross-Origin-Opener-Policy: same-origin-allow-popups`?
- **Testing**: COOP/COEP browser security headers.
- **Short Answer**: Google Identity Services opens an OAuth sign-in popup/window that communicates back via `postMessage`; strict `same-origin` COOP would sever the window opener reference and break Google Sign-In (`security-headers.inc:6`).
- **Project Ref**: `frontend/security-headers.inc:6`.
- **Follow-up**: *What does `X-Content-Type-Options: nosniff` protect against?* **Answer**: Prevents browsers from MIME-sniffing uploaded/exported content as executable scripts.
- **Misconception**: Setting `Cross-Origin-Opener-Policy: same-origin` blindly on OAuth apps.

### Q91. How does `HistoryPanel` paginate versions without skipping or duplicating items if new snapshots arrive?
- **Testing**: Cursor/keyset vs. offset pagination.
- **Short Answer**: Uses keyset cursor pagination `?before=<versionNumber>` (`filter.versionNumber = { $lt: before }`) sorted `{ versionNumber: -1 }` fetching `limit + 1` rows to compute `hasMore` cleanly (`versionRoutes.js:57-73`).
- **Project Ref**: `backend/src/routes/versionRoutes.js:57-73`, `frontend/src/components/HistoryPanel.js:49,71`.
- **Follow-up**: *Why `limit + 1` instead of running `Version.countDocuments()`?* **Answer**: Avoids a second index/collection count query just to render the "Load older versions" button.
- **Misconception**: Using `?page=2&limit=30` (`skip`), which duplicates items if a new autosave arrives between page loads.

### Q92. How does `CollabSession` handle `antiEntropyMs` when a user leaves a tab backgrounded?
- **Testing**: Browser visibility & power/network efficiency.
- **Short Answer**: The 30 s anti-entropy interval checks `document.hidden` (`collabSession.js:68-71`) and skips polling while the tab is hidden, avoiding wasted WebSocket syncs on idle background tabs.
- **Project Ref**: `frontend/src/lib/collabSession.js:68-72`.
- **Follow-up**: *When does the tab catch up if it missed something while hidden?* **Answer**: Either via `yjs-update` push while connected, `collab-resync`, or when becoming visible on the next tick.
- **Misconception**: Polling `/documents/:id` with HTTP `setInterval` every few seconds.

### Q93. Why does `TextEditor.js` delay `socket.disconnect()` by 600 ms on unmount (`TextEditor.js:577`)?
- **Testing**: WebSocket flush timing on SPA navigation.
- **Short Answer**: Unmount calls `session.sendNow()` immediately before `socket.disconnect()`. Delaying disconnect by 600 ms gives the WebSocket send buffer a window to transmit the final `yjs-update` frame before tearing down the TCP/WS connection.
- **Project Ref**: `frontend/src/TextEditor.js:567,577`.
- **Follow-up**: *What happens if the user closes the entire browser tab instead of navigating inside the SPA?* **Answer**: `setTimeout` won't complete on tab close, so `beforeunload` saves a `localStorage` draft as well.
- **Misconception**: Calling `socket.disconnect()` synchronously right after `socket.emit()` (frequently drops the final frame).

### Q94. Why does `POST /auth/logout` pass `keepalive: true` on `fetch`?
- **Testing**: Fetch lifecycle during page unload/navigation.
- **Short Answer**: `keepalive: true` (`AuthContext.js:81`) instructs the browser to keep the logout HTTP request alive even if the user navigates away or closes the tab immediately after clicking Sign Out.
- **Project Ref**: `frontend/src/AuthContext.js:81`.
- **Follow-up**: *Why does `signOut()` call `logout()` locally without awaiting the fetch?* **Answer**: Immediate UI responsiveness; even if offline, local tokens are cleared immediately while the server revokes sessions when reachable.
- **Misconception**: Blocking UI sign-out until the network round-trip completes.

### Q95. Why does `Avatar.js` set `referrerPolicy="no-referrer"` on profile `<img>` tags?
- **Testing**: Privacy & third-party CDN quirks.
- **Short Answer**: Google profile image URLs (`lh3.googleusercontent.com`) can reject hotlinks or leak internal document URLs (`/documents/<id>`) in the `Referer` header; `no-referrer` protects both privacy and image loading (`Avatar.js:28`).
- **Project Ref**: `frontend/src/components/ui/Avatar.js:28`.
- **Follow-up**: *What fallback renders if `src` is missing?* **Answer**: `initialsOf(name)` inside a deterministic 6-color avatar circle (`colorForId`).
- **Misconception**: Thinking `referrerPolicy` is just boilerplate.

### Q96. Why does `TextEditor.js` call `socket.connect()` manually inside `retryLater()` on `"io server disconnect"` and `connect_error`?
- **Testing**: Socket.IO reconnection edge cases.
- **Short Answer**: Socket.IO stops auto-reconnecting when the server explicitly calls `socket.disconnect(true)` (`"io server disconnect"`) or when a handshake middleware rejects with an error (`rate_limited` or temporary DB outage). `retryLater()` implements capped linear backoff (`min(5000, 1000 * attempt)`) except on `"unauthorized"`, which logs out (`TextEditor.js:458-487`).
- **Project Ref**: `frontend/src/TextEditor.js:458-487`.
- **Follow-up**: *How does a reconnect get a fresh JWT if the old 15-minute access token expired while offline?* **Answer**: `auth: (cb) => cb({ token: getLiveToken() || token })` is a function re-evaluated on every reconnect attempt (`TextEditor.js:395`).
- **Misconception**: Passing a static string `auth: { token }` to `io()` (every reconnect after 15 min fails with `"unauthorized"`).

---

## Category M — Testing & Quality Engineering (Q97–Q104)

### Q97. Why does CI forbid skipped tests in both `backend` and `integration` jobs?
- **Testing**: CI discipline against silent test degradation.
- **Short Answer**: `.github/workflows/ci.yml:27,54` asserts `! grep -E '^# skipped [1-9]'` because integration tests skip themselves if `MONGOD_BIN`/`MONGO_TEST_URI` is missing; failing on skips guarantees CI never goes green by accidentally skipping real DB/Redis suites.
- **Project Ref**: `.github/workflows/ci.yml:20-27,48-54`, `backend/test/integration/mongo.test.js:21-23`.
- **Follow-up**: *Why are `node:test` integration files guarded with `if (!haveDb) test(..., { skip: ... })`?* **Answer**: So local developers running `npm test` without `mongod` installed get explicit visible skips instead of crashes if they target integration files.
- **Misconception**: Ignoring skipped counts in CI green badges.

### Q98. Explain how `fakeModels.js` works and what its blind spots are.
- **Testing**: Mocking limitations.
- **Short Answer**: `fakeModels.js` intercepts `require` for Mongoose models and emulates `find`, `findOneAndUpdate`, `populate`, `select`, `sort`, and `limit` in plain JS arrays, enabling 13 fast unit suites—but it cannot test MongoDB indexes, `E11000` partial filters, `w:"majority"`, or real `.populate()` `ref` schemas.
- **Project Ref**: `backend/test/helpers/fakeModels.js:1-5`, `FINAL_PRODUCT_AUDIT.md` §2 #2.
- **Follow-up**: *How does the project close those blind spots?* **Answer**: With 18 real-database integration suites (`test/integration/`) and Playwright cluster smokes (`qa/`).
- **Misconception**: Thinking 100% unit-test pass rate with mocks proves production DB correctness.

### Q99. How does `frontend/src/__tests__/collab.test.js` test `CollabSession` deterministically?
- **Testing**: Testing async timers & CRDT protocols.
- **Short Answer**: Uses `FakeQuill` + `quill-delta`, a mocked in-memory Socket.IO bus that can inject delays/failures/disconnects, and real `Y.Doc` instances to verify convergence, ack gating, epoch reset, and `rebaseDraft`.
- **Project Ref**: `frontend/src/__tests__/collab.test.js:1-100`.
- **Follow-up**: *Why did `frontend/package.json` need `"transformIgnorePatterns": ["/node_modules/(?!(yjs|lib0)/)"]`?* **Answer**: `yjs` and `lib0` ship ESM modules, which CRA's default Jest config ignores inside `node_modules` unless explicitly whitelisted for Babel transformation.
- **Misconception**: Mocking `yjs` out of frontend tests (would fail to verify actual CRDT behavior).

### Q100. How does `backend/test/helpers/freeze-hook.js` help test distributed lock expiration?
- **Testing**: Deterministic fault injection!
- **Short Answer**: Preloaded when `ODE_FREEZE=1`, it pauses a backend process mid-locked-write (`SIGSTOP` / freeze flag) so `failures.js` #2 can verify that after its 15 s Redis lease expires and it receives `SIGKILL` (or resumes), fencing prevents corruption.
- **Project Ref**: `backend/load/failures.js:22-27`, `backend/test/helpers/freeze-hook.js`.
- **Follow-up**: *Why test a frozen process in addition to a killed process?* **Answer**: A killed process stops executing; a paused process wakes up and *attempts* to execute a stale write—testing the fencing layer!
- **Misconception**: Only testing `SIGKILL` and assuming `fencing.js` is tested.

### Q101. How does `qa/stack-smoke.js` prove a socket landed on a specific backend instance behind Nginx?
- **Testing**: Load-balanced E2E verification.
- **Short Answer**: `socketOn(user, want)` reads `/metrics` `socket_connections_total` on `backend1` and `backend2` before and after opening each WebSocket until the target instance counter increments (`qa/stack-smoke.js:48-59`).
- **Project Ref**: `qa/stack-smoke.js:35-59`.
- **Follow-up**: *Why does `qa/stack-smoke.js` assert `POST` & edits converge across `backend1` and `backend2`?* **Answer**: Proves `@socket.io/redis-adapter`, Redis locks, and MongoDB fencing work end-to-end across separate processes behind Nginx.
- **Misconception**: Running multi-client tests against a single backend process and calling it cluster-tested.

### Q102. What does `qa/browser-comments.js` verify that unit tests missed?
- **Testing**: Real-browser + real-DB integration value.
- **Short Answer**: Multi-instance real-time `comments-changed` propagation, real MongoDB `replies.userId` population (catching the `"Unknown user"` missing `ref` bug), resolve/re-open toggling, and delete confirmation stability during concurrent updates.
- **Project Ref**: `qa/browser-comments.js`, `FINAL_PRODUCT_AUDIT.md` §2.
- **Follow-up**: *What other bug did `browser-comments` expose?* **Answer**: A concurrent `resolve` finishing while the user had the delete confirmation open used to close the confirmation dialog (`SidePanel.js:103`).
- **Misconception**: Treating E2E browser tests as redundant with Jest unit tests.

### Q103. Why does `frontend/src/setupTests.js` polyfill `globalThis.crypto`?
- **Testing**: jsdom test environment internals.
- **Short Answer**: Jest's `jsdom` environment lacked Web Crypto (`crypto.getRandomValues`), which `yjs`/`lib0` requires to generate random CRDT `clientID`s; `setupTests.js:8-11` assigns Node's `require("crypto").webcrypto`.
- **Project Ref**: `frontend/src/setupTests.js:7-11`.
- **Follow-up**: *What error happens without it?* **Answer**: `TypeError: Cannot read properties of undefined (reading 'getRandomValues')` on `new Y.Doc()`.
- **Misconception**: Thinking `Y.Doc` uses `Math.random()`.

### Q104. How does `ci.yml` verify graceful shutdown of Docker containers?
- **Testing**: Automated operational verification in CI.
- **Short Answer**: After `qa/stack-smoke.js` runs `docker compose stop backend1`, CI checks `docker inspect` exit code `=== "0"` AND `redis-cli keys 'ode:lock:*'` is empty (`ci.yml:98-103`).
- **Project Ref**: `.github/workflows/ci.yml:98-103`.
- **Follow-up**: *Why check `ode:lock:*` in Redis?* **Answer**: Proves `coordination.shutdown()` drained and released every held lease cleanly instead of leaving a 15 s stranded lock blocking other instances.
- **Misconception**: Assuming `docker compose stop` worked just because the container eventually stopped (after `stop_grace_period` SIGKILL, exit code would be `137`).

---

## Category N — Accessibility (Q105–Q112)

### Q105. How does `Dialog.js` implement accessible modal dialogs?
- **Testing**: WAI-ARIA modal pattern.
- **Short Answer**: Sets `role="dialog"`, `aria-modal="true"`, `aria-labelledby={titleId}`, auto-focuses `[data-autofocus]` or first focusable element, traps `Tab`/`Shift+Tab`, closes on `Escape` / backdrop click (when `dismissible`), and restores focus to the opening element on unmount.
- **Project Ref**: `frontend/src/components/ui/Dialog.js:12-78`.
- **Follow-up**: *When is `dismissible={false}` used?* **Answer**: `RecoveryDialog.js:25` sets `dismissible={false}` so users explicitly choose "Recover" or "Discard" rather than accidentally dismissing unsaved work with `Escape`.
- **Misconception**: Leaving background elements tab-accessible while a modal is open.

### Q106. How does `Menu.js` support keyboard navigation?
- **Testing**: WAI-ARIA menu button pattern.
- **Short Answer**: Trigger exposes `aria-haspopup="menu"`, `aria-expanded`, `aria-controls`; opening focuses the first enabled `[role^="menuitem"]`; `ArrowDown`/`ArrowUp` wrap through items, `Escape` closes and refocuses the trigger, and `MenuItem` uses `role="menuitemradio"` + `aria-checked` for sort/layout toggles.
- **Project Ref**: `frontend/src/components/ui/Menu.js:12-106`.
- **Follow-up**: *What happens on `Tab` while the menu is open?* **Answer**: Closes without stealing focus (`close(false)`).
- **Misconception**: Using `<div>` click handlers instead of semantic `<button>` and `role="menu"`/`menuitem`.

### Q107. How do `EditorStatus` and `ToastProvider` announce asynchronous status changes to screen readers?
- **Testing**: ARIA live regions.
- **Short Answer**: `EditorStatus` uses `role="status"` + `aria-live="polite"`; `ToastProvider` uses `aria-live="polite"` on the container and `role="alert"` for error toasts vs `role="status"` for info/success (`Toast.js:32-34`).
- **Project Ref**: `frontend/src/components/EditorStatus.js:40`, `frontend/src/components/ui/Toast.js:32-34`.
- **Follow-up**: *Where else is `aria-live="polite"` used?* **Answer**: On typing indicators (`TextEditor.js:996`) and Find & Replace match counts (`FindReplaceBar.js:116`).
- **Misconception**: Using `role="alert"` for non-urgent `"Saved"` updates (interrupts screen reader users constantly).

### Q108. How does `TextEditor` prevent toolbar Undo/Redo/Comment buttons from stealing editor selection?
- **Testing**: ContentEditable focus preservation.
- **Short Answer**: Buttons attach `onMouseDown={(e) => e.preventDefault()}` (`keepFocus` in `TextEditor.js:926,1062-1072`) so clicking them executes the command without blurring Quill's selection range.
- **Project Ref**: `frontend/src/TextEditor.js:926,1062-1073`.
- **Follow-up**: *What backup exists if selection was already blurred (e.g., keyboard navigation)?* **Answer**: `lastRangeRef` caches the last non-null Quill selection so `startComment` can still anchor to it (`TextEditor.js:534,801`).
- **Misconception**: Calling `quill.focus()` inside `onClick` (the selection was already lost on `mousedown`).

### Q109. How are icon-only buttons made accessible across the app?
- **Testing**: Screen reader labeling.
- **Short Answer**: Every icon-only button carries explicit `aria-label` (and `title`), e.g., `aria-label="Close dialog"`, `aria-label="Delete comment by ..."`, `aria-label="Toggle sidebar"` with `aria-pressed`.
- **Project Ref**: `frontend/src/TextEditor.js:956-965`, `SidePanel.js:168`, `ui/Dialog.js:68`.
- **Follow-up**: *What accessibility gap is noted in `FINAL_PRODUCT_AUDIT.md`?* **Answer**: §5 notes no full screen-reader or keyboard-only audit was run across the entire app beyond existing ARIA labels.
- **Misconception**: Relying solely on `title` attributes for accessibility.

### Q110. How does `SidePanel.js` structure its Outline / Comments / History tabs?
- **Testing**: ARIA tablist semantics.
- **Short Answer**: Uses `role="tablist"`, `role="tab"` with `aria-selected` & `aria-controls`, and `role="tabpanel"` with `aria-labelledby` (`SidePanel.js:241-266`).
- **Project Ref**: `frontend/src/components/SidePanel.js:241-266`.
- **Follow-up**: *How did CSS fix the clipped close button on `SidePanel`?* **Answer**: Widened the panel from `300 px` to `336 px` and prevented flex shrinking on the close button (`FINAL_PRODUCT_AUDIT.md` §2 #6).
- **Misconception**: Rendering tabs as plain buttons without `aria-selected` or `tabpanel` linkage.

### Q111. Why does `EditorStatus.js` include icons and text labels rather than color-coded dots alone?
- **Testing**: WCAG color-independent status communication.
- **Short Answer**: Every state pairs a distinct Lucide icon (`Check`, `Loader2`, `CloudOff`, `AlertTriangle`, `Eye`, `Pencil`) with explicit text (`"Saved"`, `"Saving…"`, `"Offline"`, `"Couldn't save"`, `"View only"`), never relying on color alone.
- **Project Ref**: `frontend/src/components/EditorStatus.js:12-37`.
- **Follow-up**: *What extra aid appears on save failure?* **Answer**: An explicit keyboard-accessible `Retry` button (`statusRetry`) calling `collabRef.current.sync()`.
- **Misconception**: Showing only a green/red circle dot.

### Q112. How does `tokens.css` handle screen-reader-only text (`sr-only`)?
- **Testing**: Standard accessible hiding CSS.
- **Short Answer**: `tokens.css:145-154` defines `.sr-only` with `1px x 1px`, `overflow: hidden`, `clip: rect(0,0,0,0)` instead of `display: none` so screen readers still read it.
- **Project Ref**: `frontend/src/styles/tokens.css:145-154`.
- **Follow-up**: *When is `hidden` attribute used vs `sr-only`?* **Answer**: `hidden` in `LoginPage.js:105` hides the empty Google button container visually and from AT while `state === "loading"`.
- **Misconception**: Using `visibility: hidden` or `display: none` for screen-reader labels.

---

## Category O — Security (Q113–Q120)

### Q113. Explain the full Phase 6 token & cookie security model.
- **Testing**: Modern SPA authentication security (XSS + CSRF defense).
- **Short Answer**: 15-minute HS256 access JWT lives *only* in JS module memory (`liveToken`, invisible to `localStorage` leaks); long-lived refresh secret (`sid.secret`) lives in an `HttpOnly`, `Path=/auth`, `SameSite=Lax` (or `Strict`/`None` + `Secure` in prod) cookie rotated atomically with `prevHash` theft revocation.
- **Project Ref**: `backend/src/services/sessions.js`, `frontend/src/AuthContext.js`, `frontend/src/lib/api.js`.
- **Follow-up**: *Why `Path=/auth` on the refresh cookie?* **Answer**: Restricts the browser from sending the refresh cookie on normal API requests, static asset requests, or WebSocket handshakes; it travels *only* to `/auth/refresh` and `/auth/logout`.
- **Misconception**: Putting the refresh token in `localStorage` or sending `Path=/` cookies on every route.

### Q114. How is CSRF prevented on `/auth/refresh` and `/auth/logout`?
- **Testing**: Cookie-endpoint CSRF defense.
- **Short Answer**: `sessions.csrfOk(req)` requires `X-ODE-CSRF: 1` (triggering a CORS preflight that cross-origin forms/simple requests cannot pass) AND verifies `Origin` (when present) matches `allowedOrigins()`.
- **Project Ref**: `backend/src/services/sessions.js:72-77`, `backend/src/server.js:82`.
- **Follow-up**: *Why does `/auth/logout` accept EITHER `csrfOk` OR a valid `Bearer` header?* **Answer**: Allows programmatic API sign-out while still blocking cross-site cookie-only CSRF logouts (`authRoutes.js:133`).
- **Misconception**: Relying solely on `SameSite=Lax` without a custom header or Origin check.

### Q115. How does ODE prevent Google OAuth ID-token replay attacks?
- **Testing**: OIDC nonce verification.
- **Short Answer**: `LoginPage` requests a 32-byte random nonce from `POST /auth/nonce`, which stores `sha256(nonce)` in `AuthNonce` (600 s TTL); Google embeds it in the ID token; `POST /auth/google` consumes it atomically via `AuthNonce.findOneAndDelete({ _id: sha(claim) })` (cluster-wide single use) and enforces `<= 10 min` age + `email_verified === true`.
- **Project Ref**: `backend/src/routes/authRoutes.js:14-64`, `backend/src/models/AuthNonce.js`.
- **Follow-up**: *Why is `audience: process.env.GOOGLE_CLIENT_ID` explicitly checked upfront (`authRoutes.js:32-35`)?* **Answer**: `google-auth-library`'s `verifyIdToken` skips audience validation if `audience` is falsy, which would accept Google tokens issued for *any* third-party app!
- **Misconception**: Thinking `verifyIdToken` fails closed when `GOOGLE_CLIENT_ID` is undefined.

### Q116. Detail all 4 defense-in-depth layers protecting PDF export from SSRF & RCE.
- **Testing**: Deep container & Chromium hardening.
- **Short Answer**: (1) `pdfService.buildHtml` escapes HTML, replaces `http(s)` `<img>` URLs with text, and injects `default-src 'none'; img-src data:`; (2) `pdfRenderCore` disables JS (`setJavaScriptEnabled(false)`), intercepts requests (`data:`/`about:blank` only), and passes `--host-resolver-rules=MAP * ~NOTFOUND --proxy-server=http://127.0.0.1:9`; (3) Linux `unshare -n` empty network namespace (`PDF_NETNS`); (4) Separate `renderer` container on `internal: true` Docker network with read-only rootfs, `cap_drop: ALL`, non-root `10001`.
- **Project Ref**: `backend/src/services/pdfService.js`, `pdfRenderCore.js`, `docker-compose.yml:41-67`.
- **Follow-up**: *Why does `pdfRenderCore` use `--no-sandbox` inside the container?* **Answer**: Non-root containers with `cap_drop: ALL` lack user namespaces for Chrome's SUID sandbox, compensated by the 4 isolation layers above (`pdfRenderCore.js:56`).
- **Misconception**: Relying solely on `page.setRequestInterception` to block SSRF.

### Q117. What happens on `POST /auth/google` if an email already exists without `googleId` vs. linked to a different `googleId`?
- **Testing**: Account takeover / account linking edge cases.
- **Short Answer**: Verified `email` with no `googleId` links cleanly (`byEmail.googleId = googleId`); if `byEmail.googleId && byEmail.googleId !== googleId`, it rejects with `409` (`authRoutes.js:68-78`) rather than hijacking the account!
- **Project Ref**: `backend/src/routes/authRoutes.js:63,68-84`.
- **Follow-up**: *What if two first-time sign-ins for the same user race concurrently?* **Answer**: Catching `e.code === 11000` (unique `googleId`/`email`) falls back to `User.findOne({ googleId })` (`authRoutes.js:82`).
- **Misconception**: Looking up users only by email without verifying `email_verified === true` or conflicting `googleId`.

### Q118. Why does `Session` store `sha256(secret)` instead of the raw secret, and why is `sid` separate?
- **Testing**: Database breach blast-radius reduction.
- **Short Answer**: If MongoDB or backups leak, attackers cannot forge refresh cookies from `refreshHash`; `sid` is a 32-hex lookup key so `Session.findOneAndUpdate` locates the record in $O(1)$ without scanning hashes.
- **Project Ref**: `backend/src/models/Session.js`, `backend/src/services/sessions.js:36-62`.
- **Follow-up**: *Notice `AuthNonce` does the same!* **Answer**: Yes, `AuthNonce._id = sha256(nonce)` (`AuthNonce.js:1-4`).
- **Misconception**: Storing raw refresh tokens in MongoDB.

### Q119. Why does `backend/src/server.js` separate `/auth/refresh` rate limit (`600 / 15m`) from `/auth` (`30 / 15m`)?
- **Testing**: Practical rate-limiting design.
- **Short Answer**: Users behind a shared corporate/university NAT IP refresh sessions every 12 minutes; putting `/auth/refresh` under the strict brute-force `30 / 15m` login limit would lock legitimate users out (`security.test.js:89-97`).
- **Project Ref**: `backend/src/server.js:27-28,127-128`, `backend/test/security.test.js:89-97`.
- **Follow-up**: *Notice the skip predicate on line 128:* `limiter(limits.auth, "sign-in", (req) => req.path === "/refresh")`! **Answer**: Without that skip function, Express would run *both* limiters on `/auth/refresh`.
- **Misconception**: Mounting a global `/auth` rate limiter without excluding `/refresh`.

### Q120. How does `JWT` revocation work immediately on logout across both REST and WebSockets?
- **Testing**: Stateless JWT revocation problem.
- **Short Answer**: `User.tokenVersion` is incremented AND all `Session` rows for that `userId` are deleted (`authRoutes.js:145-147`). Both `requireAuth` and Socket.IO handshake middleware call `sessionState(decoded)` which verifies `Session.exists` and `tv === user.tokenVersion`, while `io.endUserSessions` disconnects live WebSockets across all instances (`collaborationSocket.js:217-230`).
- **Project Ref**: `backend/src/middleware/auth.js:25-34`, `backend/src/routes/authRoutes.js:128-150`.
- **Follow-up**: *Why keep BOTH `Session.exists` AND `tokenVersion`?* **Answer**: Deleting one `Session` (e.g., on refresh-token theft detection) revokes just that compromised browser's access tokens immediately, while bumping `tokenVersion` revokes *all* sessions (including legacy pre-Phase-6 tokens lacking `sid`) on logout.
- **Misconception**: Claiming JWTs cannot be revoked before expiry.

---

## Category P — Engineering Trade-Offs (Q121–Q128)

### Q121. What is the trade-off of `w: "majority"` + `readConcern: "majority"` in `db.js`?
- **Testing**: CAP theorem / PACELC trade-offs.
- **Short Answer**: Guarantees durability across primary crashes/failovers (`CP` for acknowledged writes), at the cost of higher write latency (majority replica RTT) and complete write unavailability if a majority (e.g., 2 of 3 nodes) is unreachable.
- **Project Ref**: `backend/src/config/db.js:4-20`, `RUNBOOKS.md` §3.
- **Follow-up**: *Can an operator weaken it intentionally?* **Answer**: Setting `MONGO_WRITE_CONCERN=1` weakens it and logs a startup warning (`db.js:25`).
- **Misconception**: Thinking you can get zero data loss on `SIGKILL` failover with `w: 1`.

### Q122. What is the trade-off of failing closed when Redis is unreachable vs. falling back to single-instance mode?
- **Testing**: Availability vs. consistency safety.
- **Short Answer**: Falling back to unlocked/single-instance mode on a multi-instance deployment would cause silent split-brain log corruption (`seq` collisions and lost edits). Failing closed preserves data integrity at the expense of temporary write unavailability until Redis recovers.
- **Project Ref**: `backend/src/services/coordination.js:16,23,187-189`, `RUNBOOKS.md` §4.
- **Follow-up**: *How do clients behave during a temporary Redis outage?* **Answer**: Unacknowledged edits remain in `CollabSession` (`needsPush = true`) and `localStorage` drafts, retrying automatically via `sync()` once `/ready` recovers.
- **Misconception**: Thinking automatic fallback to local locking is "resilient".

### Q123. What is the trade-off of `CollabUpdate` epoch deletion on restore vs. keeping all logs forever?
- **Testing**: Storage & timeline complexity trade-offs.
- **Short Answer**: Deleting `< newEpoch` `CollabUpdate` rows keeps storage bounded and prevents old updates from leaking into the restored `Y.Doc`, while pre-restore content remains preserved forever as an immutable `Version` snapshot (`autoSnapshot(..., "pre-restore")`).
- **Project Ref**: `backend/src/services/collabService.js:368-378`, `backend/src/routes/versionRoutes.js:170-192`.
- **Follow-up**: *Could a user still compare the pre-restore state against the restored state?* **Answer**: Yes, because `autoSnapshot` creates a `Version` row right before incrementing `restoreCount`.
- **Misconception**: Thinking deleting `CollabUpdate` deletes user history.

### Q124. What is the trade-off of client-side `localStorage` drafts vs. server-side "draft" endpoints?
- **Testing**: Offline-first resilience.
- **Short Answer**: `localStorage` survives complete network outages, browser crashes, and backend restarts when the server is unreachable, at the cost of being device/browser-local and limited by storage quota (~5 MB).
- **Project Ref**: `frontend/src/lib/drafts.js`, `frontend/src/TextEditor.js:211-234`.
- **Follow-up**: *How does `drafts.js` stay within quota?* **Answer**: `pruneDrafts` caps at 20 drafts and 30 days, and skips storing `baseContent` above `1,000,000` chars.
- **Misconception**: Assuming server autosaves work when the user's Wi-Fi drops.

### Q125. Why does `diffDeltas` compare plain text instead of formatting attributes?
- **Testing**: UX & algorithmic scope trade-offs.
- **Short Answer**: Word-level text diffing (`diffWordsWithSpace`) is fast, readable (`+words / -words`), and easy to pair into inline replacements; diffing arbitrary nested formatting attributes adds visual noise (`VersionViewer.js:52` states this explicitly to users).
- **Project Ref**: `backend/src/services/diffService.js:17`, `frontend/src/components/VersionViewer.js:52`.
- **Follow-up**: *How could formatting diffs be added later?* **Answer**: Run `quill-delta`'s `Delta.diff()` on the two revisions' `ops` and annotate retained characters whose `attributes` changed.
- **Misconception**: Thinking `diffDeltas` missed formatting by accident.

### Q126. Why does `TextEditor` store `ackedHashRef` (FNV-1a) instead of comparing `updatedAt` timestamps alone?
- **Testing**: Distributed clock & timestamp precision edge cases.
- **Short Answer**: Timestamps can fail if a non-content mutation changes `updatedAt` or if clock skew/rounding occurs; `hashContent` fingerprints canonicalized `ops` so `classifyDraft` knows deterministically whether the server's *content* changed since the draft's base (`drafts.js:110-114`).
- **Project Ref**: `frontend/src/lib/drafts.js:77-118`.
- **Follow-up**: *Notice `documentRoutes.js` `PUT /:id/star` uses `{ timestamps: false }` too!* **Answer**: Yes, starring also avoids polluting `updatedAt`.
- **Misconception**: Relying solely on `updatedAt` equality for content merge safety.

### Q127. Why does `logger.js` drop keys matching `content|data|update|email` instead of redacting inside strings?
- **Testing**: Simplicity vs. completeness in logging.
- **Short Answer**: Key-name filtering + 200-char truncation is zero-allocation regex speed and catches structured fields like `{ update, content, email }`; the trade-off is developers must still avoid embedding PII inside `event` names or `err.message`.
- **Project Ref**: `backend/src/utils/logger.js:8-30`.
- **Follow-up**: *How does `/metrics` enforce the same zero-PII rule?* **Answer**: `metrics.js` permits only fixed counter/gauge/histogram names without dynamic user/doc ID labels.
- **Misconception**: Assuming regex scrubbing guarantees PII can never appear inside an arbitrary third-party error message.

### Q128. What is the trade-off of in-process `metrics.js` vs. pushing metrics to StatsD/OTel?
- **Testing**: Observability architecture trade-offs.
- **Short Answer**: Zero external dependencies and instant `/metrics?format=prometheus` scraping per container; the trade-off is counters reset on process restart and Prometheus must scrape each backend instance individually on the internal network.
- **Project Ref**: `backend/src/utils/metrics.js`, `deploy/nginx-lb.conf:28`.
- **Follow-up**: *Why does `nginx-lb.conf` return `404` for `/metrics`?* **Answer**: Prevents public internet scraping of operational counters/memory RSS.
- **Misconception**: Thinking `/metrics` aggregates counts across `backend1` and `backend2` automatically.

---

## Category Q — Debugging & Operations (Q129–Q136)

### Q129. A user opens `/login` and sees "Welcome to Docs" with NO clickable button. How do you debug it?
- **Testing**: Real-world troubleshooting (verified directly in this repository!).
- **Short Answer**: Inspect `LoginPage.js` `useGoogleButton` state (`loading`, `ready`, `blocked`, `failed`, `unconfigured`), DevTools Console (`[GSI_LOGGER]` or `ERR_BLOCKED_BY_CLIENT`), `frontend/.env` (`REACT_APP_GOOGLE_CLIENT_ID`), AdBlocker/Brave Shields, and Google Cloud Console Authorized JavaScript Origins (`http://localhost:3001`). Ensure `setup()` awaits `POST /auth/nonce` and calls `initialize()` *before* `renderButton()`.
- **Project Ref**: `frontend/src/LoginPage.js:14-68`, `frontend/.env`.
- **Follow-up**: *Why did calling `renderButton` synchronously before `await fetch('/auth/nonce')` + `initialize()` fail?* **Answer**: Google Identity Services requires `google.accounts.id.initialize()` to complete before `renderButton()` is called; calling them out of order caused GIS to leave the container empty, which `setup()` now prevents and catches via the 1.5 s `children.length === 0` `blocked` detector.
- **Misconception**: Blaming the backend `/auth/google` route when the GSI button iframe never rendered on the client.

### Q130. `GET /ready` returns `503` with `{"ready":false,"mongo":"up","redis":"down","coordination":"sentinel"}`. How do you diagnose?
- **Testing**: Production runbook execution (`RUNBOOKS.md` §4).
- **Short Answer**: Check Sentinel quorum (`SENTINEL get-master-addr-by-name mymaster`), Redis primary health, and Sentinel logs for `-failover-abort-no-good-slave`. If Sentinels returned too late after the primary died, restart the old Redis primary node.
- **Project Ref**: `RUNBOOKS.md:7-12,40-46`, `backend/src/services/coordination.js:304-316`.
- **Follow-up**: *Why might `redis` say `"down"` even when `redis.lock.ping()` succeeds?* **Answer**: `coordination.ping()` also requires `redis.sub` to be `"ready"` (`reason: "subscriber-not-ready"`).
- **Misconception**: Removing `/ready` check from the load balancer so traffic hits a broken node.

### Q131. Users report seeing `"The server could not store this change"` (`code: "persist"`) after a spike. Where do you look?
- **Testing**: Metrics-driven debugging.
- **Short Answer**: Inspect `/metrics` for `collab_fence_lost_total`, `lock_contended_total`, `lock_fence_acquire_failures_total`, and `collab_persist_failures_total`, plus MongoDB `rs.status()` (did majority fail?) and Redis latency / backend GC pauses exceeding `LOCK_TTL_MS`.
- **Project Ref**: `backend/src/services/collabService.js:283-295`, `coordination.js:55,80,93`, `RUNBOOKS.md` §0.
- **Follow-up**: *If `collab_fence_lost_total` spiked once during a failover and then plateaued, is data corrupted?* **Answer**: No—rising and plateauing during failover proves stale holders were safely fenced out; clients recover via `sync()`.
- **Misconception**: Treating `collab_fence_lost_total > 0` during a failover as a bug rather than expected safety fencing.

### Q132. Why would `Version` index creation fail at startup on an upgraded database, and how do you fix it?
- **Testing**: Database migration runbook (`scripts/migrate-version-index.js`).
- **Short Answer**: Legacy Phase 1 code lacked atomic version allocation, leaving duplicate `(documentId, versionNumber)` rows. Run `node scripts/migrate-version-index.js` to inspect, then `--apply --renumber` to preserve earliest numbers, renumber duplicates, log to `versionmigrationlog`, and build the unique index.
- **Project Ref**: `backend/scripts/migrate-version-index.js`, `backend/src/server.js:188-197`.
- **Follow-up**: *How do you revert if needed?* **Answer**: `node scripts/migrate-version-index.js --rollback`.
- **Misconception**: Running `db.versions.deleteMany(...)` to drop duplicate versions (violates immutable history).

### Q133. A user on `backend1` says they can't see edits made by a user on `backend2`, even though reloading shows them. What broke?
- **Testing**: Pub/Sub vs. durable DB diagnosis.
- **Short Answer**: Durable persistence (`CollabUpdate` in MongoDB) succeeded (proved by reload), while the **real-time relay** (`@socket.io/redis-adapter` pub/sub) dropped or `redis.sub` isn't subscribed (`RUNBOOKS.md` §6). Check `redis_reconnects_total`, `collab_resync_requests_total`, and `redis.sub_state` logs.
- **Project Ref**: `RUNBOOKS.md:53-55`, `backend/src/sockets/collaborationSocket.js:204-214`.
- **Follow-up**: *Why didn't the 30 s anti-entropy sync fix it immediately?* **Answer**: It *does* fix it within 30 s on active visible tabs (`collabSession.js:68-71`), unless the tab is backgrounded (`document.hidden`).
- **Misconception**: Checking MongoDB writes when reload already shows the edits.

### Q134. Why might PDF export work locally (`npm start`) yet fail with `503` in Docker Compose?
- **Testing**: Environment parity & container isolation debugging.
- **Short Answer**: In Compose, `backend` sets `PDF_RENDERER_URL=http://render-proxy:3100`. `503` means either `render-proxy`/`renderer` is unhealthy, `PDF_RENDERER_TOKEN` mismatches `RENDERER_TOKEN`, or `PDF_CONCURRENCY=2` + `QUEUE=6` is saturated.
- **Project Ref**: `docker-compose.yml:33-34,46-98`, `backend/src/services/pdfService.js:41-53`.
- **Follow-up**: *What happens in `nginx-lb.conf` if `/export/` returns `503`?* **Answer**: `nginx-lb.conf:32-43` passes `503` straight back to the browser without marking `backend1`/`backend2` unhealthy.
- **Misconception**: Installing Chromium inside `backend/Dockerfile` instead of debugging `renderer`/`render-proxy`.

### Q135. How do you verify in production logs that no sensitive document text was leaked?
- **Testing**: Security audit verification.
- **Short Answer**: Backend logs emit JSON lines via `logger.js` filtering `content|text|delta|ops|update|token|email`; verifying logs requires checking only structured event names (`collab.update_applied_total`, `documentId`, `epoch`) appear without payload bodies.
- **Project Ref**: `backend/src/utils/logger.js:8-30`.
- **Follow-up**: *Does `renderer/server.js` log HTML?* **Answer**: No—`renderer/server.js:39,42` logs only `bytesIn`, `bytesOut`, `ms`, and truncated error reason.
- **Misconception**: Logging `req.body` in Express error middleware.

### Q136. After restoring from a `mongodump` backup, is anything needed from Redis?
- **Testing**: Disaster recovery architecture (`RUNBOOKS.md` §7).
- **Short Answer**: No; Redis holds only ephemeral locks and pub/sub subscriptions. MongoDB holds all documents, `CollabUpdate` logs, `collabFence` counters, versions, comments, users, and sessions—so starting Redis empty is 100% safe (`RUNBOOKS.md` §7–8).
- **Project Ref**: `RUNBOOKS.md:57-88`, `backend/test/integration/disasterRecovery.test.js`.
- **Follow-up**: *Why must `collabFence` be backed up with `Document`?* **Answer**: So fencing remains monotonic across restores.
- **Misconception**: Trying to coordinate point-in-time snapshots between Redis RDB/AOF and MongoDB oplog.

---

## Category R — Design Decisions (Q137–Q144)

### Q137. Why does `withDocumentAccess` query `"owner collaborators"` first, then flush, then reload?
- **Testing**: Security-driven query ordering (`documentAccess.js:15-18`).
- **Short Answer**: Authorizing *before* `collab.flush(id)` guarantees an unauthenticated or unauthorized user cannot force the backend to acquire distributed locks and run MongoDB flush writes on someone else's document (DoS amplification prevention).
- **Project Ref**: `backend/src/middleware/documentAccess.js:15-18`.
- **Follow-up**: *Why use `"owner collaborators"` projection on the first query?* **Answer**: Avoids loading multi-megabyte `content` before knowing whether the user has access or whether `flush` is about to overwrite `content` anyway.
- **Misconception**: Loading the whole document and flushing before checking `role`.

### Q138. Why does `collaborationSocket.js` store `userId` in `socket.data` and re-check `getDocumentAccess` on every `yjs-update`?
- **Testing**: Defense against stale session authorization.
- **Short Answer**: Even though `revalidateDocument` broadcasts role changes/revocations, pub/sub messages can lag or drop; re-checking `getDocumentAccess` on every `yjs-update` guarantees a removed or downgraded user can never persist a single unauthorized edit (`collaborationSocket.js:323-350`).
- **Project Ref**: `backend/src/sockets/collaborationSocket.js:323-350`.
- **Follow-up**: *Why doesn't `user-typing` or `cursor-move` query MongoDB?* **Answer**: Ephemeral awareness events only check `socket.data.role` in memory and rate buckets to keep cursor latency near zero (`lines 374-388`).
- **Misconception**: Checking access only once on `join-document`.

### Q139. Why does `commentRoutes.js` accept a client-supplied `anchor` instead of always computing it on the server?
- **Testing**: Concurrent-edit UX accuracy.
- **Short Answer**: While the user types their comment text in the sidebar, other collaborators may be editing earlier lines in the document. Capturing `makeAnchor(collabRef.current.ytext, ...)` on the *browser's* `Y.Doc` at selection time pins the anchor to the exact characters the author actually selected (`commentRoutes.js:72-75`, `TextEditor.js:821-827`).
- **Project Ref**: `backend/src/routes/commentRoutes.js:72-93`, `frontend/src/TextEditor.js:821-827`.
- **Follow-up**: *How does the server validate untrusted client anchors?* **Answer**: `collab.validRelative()` verifies base64 shape + byte-for-byte Yjs decode/re-encode round-trip, and checks `sent.epoch === currentEpoch` (returning `409` if restored).
- **Misconception**: Computing relative positions on the server from raw integer `{ index, length }` (races with concurrent edits!).

### Q140. Why does `TextEditor.js` apply a yellow `COMMENT_BG` highlight with `"user"` origin when submitting a comment?
- **Testing**: Legacy compatibility vs. real-time behavior.
- **Short Answer**: Code comment at `TextEditor.js:56` explains it keeps compatibility with existing commented documents; applying it with `"user"` propagates the highlight through Yjs, while `FINAL_PRODUCT_AUDIT.md` §5 notes as a known limitation that the yellow background persists after resolve/delete.
- **Project Ref**: `frontend/src/TextEditor.js:56,830`, `FINAL_PRODUCT_AUDIT.md` §5.
- **Follow-up**: *How would you improve comment highlights without polluting document content?* **Answer**: Replace `q.formatText(..., { background: COMMENT_BG })` with `rangeHighlight.js` (`CSS.highlights.set("comment-active", ...)`), driven by `commentsLive`!
- **Misconception**: Assuming yellow highlights automatically disappear when a comment is deleted.

### Q141. Why did `CollabUpdate` use a *partial* unique index (`partialFilterExpression: { seq: { $type: "number" } }`)?
- **Testing**: Backward-compatible schema evolution.
- **Short Answer**: Phase 3 `CollabUpdate` rows had no `seq` field (`seq: undefined`); a standard unique index would fail on multiple `null` values in the same `(documentId, epoch)` (`CollabUpdate.js:20-27`).
- **Project Ref**: `backend/src/models/CollabUpdate.js:18-27`.
- **Follow-up**: *When is `seq` allocated?* **Answer**: `room.seq + 1` inside the locked `applyClientUpdate` or `compactLocked` path.
- **Misconception**: Creating `{ unique: true }` without `partialFilterExpression` on optional fields.

### Q142. Why does `versionService.autoSnapshot` check `isBlank(content)` and `sameContent(latest.content, content)`?
- **Testing**: Noise reduction in version history.
- **Short Answer**: Prevents cluttering history with empty newly-created documents or duplicate automatic snapshots when nothing changed (`versionService.js:18-19,68-73`), while still allowing explicit user-named checkpoints (`createVersion`).
- **Project Ref**: `backend/src/services/versionService.js:18-20,68-79`.
- **Follow-up**: *Does `session-end` snapshot wait for `VERSION_MIN_INTERVAL_MS` (`5 min`)?* **Answer**: No—only `reason === "autosave"` enforces the 5-minute interval; `session-end` and `pre-restore` snapshot immediately whenever content differs (`versionService.js:74-77`).
- **Misconception**: Thinking autosaves create snapshots every 1 second alongside `materialize()`.

### Q143. Why does `Comment` schema keep `position: { index, length }` alongside `anchor` and `quote`?
- **Testing**: Graceful degradation & backward compatibility.
- **Short Answer**: Supports legacy comments created before `anchor` existed (which `resolveComments` upgrades lazily on `GET /comments/:documentId`), acts as the `hint` offset for `findQuote()` after a restore, and provides a fallback if anchor resolution fails (`Comment.js:17-21`, `collabService.js:509-522`).
- **Project Ref**: `backend/src/models/Comment.js:17-31`, `backend/src/services/collabService.js:501-522`.
- **Follow-up**: *How are legacy comments upgraded?* **Answer**: On read (`GET /comments/:documentId`), `resolveComments` returns `upgrades[]`, and `commentRoutes.js:140-143` writes `{ anchor, quote }` back with `{ timestamps: false }`.
- **Misconception**: Running a blocking offline migration for legacy comment offsets.

### Q144. Why does `e2e-server.js` still emit `ode_auth` tokens into `.e2e-session.json` while Phase 6 forbids `localStorage` tokens?
- **Testing**: Migration path & test harness mechanics.
- **Short Answer**: `AuthContext.js` includes a one-time legacy migration path (`POST /auth/refresh` accepting `Authorization: Bearer <legacy>` when no cookie exists yet, `authRoutes.js:107-112`), allowing `qa/browser-smoke*.js` to seed `localStorage.ode_auth` and immediately exercise the real cookie exchange (`AuthContext.js:38-49`).
- **Project Ref**: `frontend/src/AuthContext.js:38-49`, `backend/src/routes/authRoutes.js:107-112`, `qa/browser-smoke.js:14`.
- **Follow-up**: *How do you turn off legacy token acceptance after the migration window?* **Answer**: Set `LEGACY_TOKENS=off` in production (`production.js:15`, `auth.js:32`, `authRoutes.js:108`).
- **Misconception**: Thinking `ode_auth` in `qa/browser-smoke.js` means the production app still stores JWTs in `localStorage`.

---

## Category S — Real-World Scenarios (Q145–Q152)

### Q145. Scenario: User A edits offline for 10 minutes, User B restores an older version, then User A reconnects. What happens?
- **Testing**: Epoch isolation + draft safety end-to-end.
- **Short Answer**: User A's `join-document` or `yjs-sync` detects `res.restoreCount !== session.epoch` (or receives `code: "stale"`). `handleEpochChange(newEpoch)` stashes User A's offline work as a local draft (`stashRef`), resets `CollabSession` to a fresh `Y.Doc` in `newEpoch`, syncs the restored document, and opens `RecoveryDialog` warning User A that the doc was restored so they can choose to discard or apply their stashed edits explicitly.
- **Project Ref**: `frontend/src/TextEditor.js:249-272,437-445`, `frontend/src/lib/collabSession.js:183,208`.
- **Follow-up**: *Could User A's offline Yjs update accidentally resurrect deleted paragraphs into the restored doc?* **Answer**: Never, because `epoch` mismatch causes the server to refuse `yjs-sync`/`yjs-update` with `"stale"` and `CollabSession.reset()` destroys the old `Y.Doc`.
- **Misconception**: Merging offline Yjs updates across a version restore without epoch gating.

### Q146. Scenario: A user opens the same document in two browser tabs and their 15-minute access JWT expires simultaneously in both tabs.
- **Testing**: Multi-tab cookie rotation race.
- **Short Answer**: Both tabs fire `POST /auth/refresh`. `navigator.locks("ode-refresh")` serializes them in the same browser profile; even if they hit the server concurrently, Tab 1 rotates `refreshHash -> next` and updates the shared cookie jar, while Tab 2 hits `prevHash` within `REFRESH_GRACE_MS` (10 s), receives `409 { retry: true }`, sleeps 800 ms, and retries cleanly with Tab 1's new cookie—without triggering theft revocation!
- **Project Ref**: `frontend/src/AuthContext.js:19,37-55`, `backend/src/services/sessions.js:54-58`.
- **Follow-up**: *What if an attacker actually stole the old cookie and replayed it 5 minutes later?* **Answer**: `rotatedAt` is >10 s ago, so `sessions.rotate` deletes the `Session`, clears the cookie, and `io.endUserSessions` kicks the legitimate user's sockets too so they re-authenticate safely.
- **Misconception**: Revoking sessions immediately on every `prevHash` hit (breaks multi-tab apps).

### Q147. Scenario: An owner transfers ownership to an editor while the editor has the document open in another tab. What happens?
- **Testing**: Live atomic state propagation.
- **Short Answer**: `ownership.js` atomically sets `owner = editor` and moves old owner into `collaborators` as `"editor"` (`w: "majority"`). `shareRoutes.js` calls `revalidate(req, doc._id)`, triggering `io.revalidateDocument` across all instances: old owner receives `role-changed: "editor"` (Share button disappears) and new owner receives `role-changed: "owner"` (Share button + title editing appear live).
- **Project Ref**: `backend/src/services/ownership.js`, `backend/src/routes/shareRoutes.js:120-162`, `collaborationSocket.js:146-164`.
- **Follow-up**: *Can ownership be transferred via `POST /transfer-ownership` to someone who is NOT yet a collaborator?* **Answer**: Yes, `POST /:id/transfer-ownership` accepts any existing `User._id`, whereas `PATCH /:id/share/:userId` requires an existing collaborator (`shareRoutes.js:117,139-163`).
- **Misconception**: Requiring the new owner to reload the page to gain owner controls.

### Q148. Scenario: You need to add a new feature where commenters can edit their own comment text. How would you build it?
- **Testing**: Feature extension design on the actual codebase.
- **Short Answer**: Add `PATCH /comments/:id` using `...forComment("comment")` checking `String(req.comment.userId) === String(req.user.userId)`, sanitize `cleanText(req.body.text)`, save `editedAt`, call `notifyChanged(req, req.doc._id, "edited")`, add edit UI inside `SidePanel.js` `CommentCard` gated by `currentUserId === authorId`, and add unit/integration tests in `commentsWorkflow.test.js` & `commentThreads.test.js`.
- **Project Ref**: `backend/src/routes/commentRoutes.js`, `frontend/src/components/SidePanel.js`.
- **Follow-up**: *Should an owner be able to edit another user's comment text?* **Answer**: No—impersonating/rewriting someone else's comment violates authorship integrity (owners can delete, not rewrite).
- **Misconception**: Allowing `withDocumentAccess("edit")` on comments without checking `req.comment.userId`.

### Q149. Scenario: An operator sees `http_5xx_total` climbing on `/export/:id/pdf` and users complain PDFs fail. What steps do you take?
- **Testing**: Incident triage.
- **Short Answer**: Check if errors are `503` (busy/unavailable) vs `500` (render crash). `curl` `render-proxy:3100/health` and `renderer:3100/health`, inspect `renderer` container logs (`render.failed`), verify `PDF_RENDERER_TOKEN` matches `RENDERER_TOKEN`, and check `renderer` memory/PID limits (`768m`, `256` pids) in `docker-compose.yml`.
- **Project Ref**: `renderer/server.js`, `backend/src/services/pdfService.js`, `docker-compose.yml:46-99`.
- **Follow-up**: *Why does `renderer` have `init: true` in `docker-compose.yml:52`?* **Answer**: Chromium spawns child processes; without an init reaper, zombie children leak until `pids_limit: 256` blocks new renders!
- **Misconception**: Raising `PDF_CONCURRENCY` blindly to 20 inside a `768m` RAM container (causes OOM kills).

### Q150. Scenario: A document is deleted while two users are actively typing in it. What happens?
- **Testing**: Cascade cleanup & live eviction.
- **Short Answer**: `DELETE /documents/:id` (`documentRoutes.js:153-180`) deletes the `Document` (owner-only), calls `io.closeDocument(doc._id)` across all instances (emitting `"document-deleted"` which navigates both browsers back to `/` via `goHome`), and concurrently deletes `Version`, `Comment`, and `CollabUpdate` rows (`collab.drop`).
- **Project Ref**: `backend/src/routes/documentRoutes.js:153-180`, `backend/src/sockets/collaborationSocket.js:166-177,240-245`.
- **Follow-up**: *What if an in-flight `yjs-update` on `backend2` was waiting on `withLock` during deletion?* **Answer**: `loadRoom()` sees `Document.findById(id) === null`, discards the room, and returns `{ ok: false, code: "missing" }`.
- **Misconception**: Leaving orphaned `CollabUpdate` or `Version` rows behind after `Document` deletion.

### Q151. Scenario: You want to deploy ODE behind HTTPS on `https://docs.example.com` and `https://api.example.com`. What env changes are mandatory?
- **Testing**: Production deployment checklist.
- **Short Answer**: Bake `REACT_APP_API_BASE_URL=https://api.example.com` and `REACT_APP_SOCKET_URL=https://api.example.com` into the frontend build (`gen-csp.js` bakes them into CSP); set backend `CLIENT_ORIGIN=https://docs.example.com`, `TLS_TERMINATED=1`, `COOKIE_SAMESITE=none` (cross-site cookie between `docs.` and `api.`), `GOOGLE_NONCE=required`, `LEGACY_TOKENS=off`, `TRUST_PROXY=1`, and add `https://docs.example.com` to Google Cloud Console Authorized JavaScript Origins.
- **Project Ref**: `backend/src/config/production.js`, `backend/src/services/sessions.js:14-16`, `frontend/Dockerfile:9-16`, `RUNBOOKS.md` §10.
- **Follow-up**: *Why is `COOKIE_SAMESITE=none` needed if `docs.example.com` and `api.example.com` are different origins?* **Answer**: Actually `docs.example.com` and `api.example.com` are **same-site** (`example.com`), so `SameSite=Lax` works for top-level/same-site XHR; `SameSite=None` + `Secure` + `TLS_TERMINATED=1` is required only if hosted on completely different eTLD+1 domains (e.g. `myapp.vercel.app` → `api.render.com`).
- **Misconception**: Changing `REACT_APP_*` in `.env` at container runtime without rebuilding the `frontend` Docker image (`README.md:95`).

### Q152. Scenario: A user clicks "Add comment" while offline. Why is the button disabled?
- **Testing**: Offline vs. online UX boundaries.
- **Short Answer**: `TextEditor.js:1071` sets `disabled={!canComment || offline || !hasSelection}` because comments are persisted via `POST /comments` (not inside `Y.Doc`) and validated against `currentEpoch` on the server.
- **Project Ref**: `frontend/src/TextEditor.js:1071`, `backend/src/routes/commentRoutes.js:82-85`.
- **Follow-up**: *Could offline comments be supported later?* **Answer**: Yes, either by storing comments in a `Y.Map` inside `Y.Doc` or queuing them in `localStorage` with `Y.RelativePosition` anchors and flushing on reconnect.
- **Misconception**: Thinking comments travel over Socket.IO `yjs-update`.

---

## Category T — Advanced Architecture & Redesign (Q153–Q160)

### Q153. How would you redesign the backend if a single document routinely had 500 simultaneous editors? (Hypothetical)
- **Testing**: Scaling limits & architectural evolution.
- **Short Answer**: Currently `withLock(documentId)` serializes every `yjs-update` per document globally across Redis + MongoDB (`collabService.js`). At 500 editors on one doc, lock contention becomes the bottleneck. I would shard write ownership by assigning one **sticky leader backend** per active document (consistent hashing + lease), batching multiple editors' updates into one MongoDB `CollabUpdate` append every 50–100 ms (group commit) while broadcasting relays immediately.
- **Project Ref**: `backend/src/services/coordination.js`, `collabService.js`.
- **Follow-up**: *What happens to durability if you batch server-side before ack?* **Answer**: Either delay ack until the 50 ms group-commit flushes to MongoDB (still zero false acks!) or accept bounded window loss.
- **Misconception**: Assuming adding more backend replicas speeds up writes to a *single* locked document.

### Q154. How would you eliminate inline base64 images from `Document.content` and `CollabUpdate`? (Hypothetical)
- **Testing**: Storage & bandwidth redesign.
- **Short Answer**: Add `POST /documents/:id/assets` returning a pre-signed S3 upload URL + immutable asset ID; store `{ insert: { image: "/assets/<id>" } }` in Quill Delta; proxy authorized `GET /assets/:id` checks via `withDocumentAccess("read")`; and let `pdfService.js` inline authorized assets as `data:` URIs right before sending HTML to `ode-renderer` (keeping `renderer` networkless!).
- **Project Ref**: `frontend/src/TextEditor.js:289-309`, `backend/src/services/pdfService.js:28-33`.
- **Follow-up**: *Why inline the image only during `buildHtml()` rather than giving `renderer` S3 access?* **Answer**: Preserves `renderer`'s zero-egress, zero-credentials security boundary!
- **Misconception**: Allowing `ode-renderer` to fetch arbitrary image URLs directly.

### Q155. How would you migrate `frontend` from CRA (`react-scripts 5`) to Vite safely? (Hypothetical)
- **Testing**: Build & security migration planning.
- **Short Answer**: Replace `react-scripts` with `vite` + `@vitejs/plugin-react` + `vitest`; migrate `process.env.REACT_APP_*` to `import.meta.env.VITE_*`; preserve `INLINE_RUNTIME_CHUNK=false` equivalent (Vite emits external module scripts cleanly for `script-src 'self'`); keep `scripts/gen-csp.js`; and verify `yjs`/`quill` bundling and Jest→Vitest mocks (`vi.fn()`).
- **Project Ref**: `frontend/package.json`, `frontend/Dockerfile`, `frontend/scripts/gen-csp.js`.
- **Follow-up**: *Why keep `gen-csp.js`?* **Answer**: Vite still bakes public API/Socket URLs at build time, so Nginx CSP still needs dynamic `connect-src`.
- **Misconception**: Thinking Vite automatically generates Nginx CSP includes.

### Q156. How would you split `TextEditor.js` (1,275 lines) into cleaner maintainable hooks/modules without breaking refs?
- **Testing**: Refactoring large React components safely.
- **Short Answer**: Extract cohesive custom hooks: `useQuillEditor(mountRef, toolbarRef)`, `useCollabConnection(id, quill, ...)` (owning `CollabSession` + socket + `handleEpochChange`), `useDraftRecovery(id, quill)`, `useDocumentComments(id, collabRef)`, and `usePageLayout(quill, effectiveLayout)`. Keep shared mutable refs passed cleanly or encapsulated inside their owning hook.
- **Project Ref**: `frontend/src/TextEditor.js`.
- **Follow-up**: *What is the main risk when splitting effects into hooks?* **Answer**: Changing mount/cleanup ordering between Quill initialization (`mountRef`) and `CollabSession` binding (`bindQuill`).
- **Misconception**: Moving everything into Redux/Context (Quill and `Y.Doc` are high-frequency mutable objects unsuited for Redux action dispatching on every keystroke).

### Q157. How would you add multi-region active-active support? (Hypothetical)
- **Testing**: Geo-distributed systems thinking.
- **Short Answer**: Global synchronous Redis locks + `w:"majority"` across oceans would add 150–300 ms per edit batch. Instead, use regional document home pinning (route a document's WebSockets to its home region), cross-region async read replicas for viewers, or pure edge CRDT relays backed by globally distributed consensus (e.g. Spanner/CockroachDB or regional Kafka + Yjs).
- **Project Ref**: `backend/src/config/db.js`, `backend/src/services/coordination.js`.
- **Follow-up**: *Which existing design choice in ODE helps multi-region migration?* **Answer**: Yjs CRDT updates are already commutative and idempotent across regions.
- **Misconception**: Stretching a 3-node synchronous MongoDB/Redis cluster across US-EU-APAC without latency consequences.

### Q158. How would you support offline document *creation* and library browsing via Service Worker / IndexedDB? (Hypothetical)
- **Testing**: Progressive Web App (PWA) architecture.
- **Short Answer**: Replace `localStorage` drafts (`drafts.js`) with IndexedDB (`y-indexeddb` or custom store) to remove the 5 MB quota; cache the SPA shell via Workbox (compatible with `worker-src 'self'` in `gen-csp.js:17`); queue offline-created docs with client UUIDs and reconcile on reconnect.
- **Project Ref**: `frontend/src/lib/drafts.js`, `frontend/scripts/gen-csp.js:17`.
- **Follow-up**: *Notice `worker-src 'self'` is already in `gen-csp.js`!* **Answer**: Yes, CSP already permits same-origin Service/Web Workers.
- **Misconception**: Caching `/documents` API responses blindly without handling auth logout cache purging.

### Q159. If you had to add TypeScript incrementally without stopping feature work, where would you start?
- **Testing**: Pragmatic TypeScript migration strategy.
- **Short Answer**: Start with shared domain contracts: `frontend/src/lib/` (`api.ts`, `collabSession.ts`, `drafts.ts`, `commentAnchor.ts`) and `backend/src/services/` (`access.ts`, `fencing.ts`, `deltaConverters.ts`) using `allowJs: true`, then type Mongoose schemas and React props (`SidePanel`, `VersionViewer`, `ShareModal`).
- **Project Ref**: `frontend/src/lib/`, `backend/src/services/`.
- **Follow-up**: *Which recent bug would strict typing + schema validation have caught earlier?* **Answer**: `shareRoutes.js` accepting unknown role strings (caught by runtime validation + Zod/TS enum) and `Comment.js` `replies.userId` population shape.
- **Misconception**: Attempting a "big bang" rewrite of all 76+ files in one PR.

### Q160. What would you improve first if rebuilding ODE from scratch knowing everything in `FINAL_PRODUCT_AUDIT.md`?
- **Testing**: Architectural retrospection & engineering maturity.
- **Short Answer**: (1) Replace CRA 5 with Vite + TypeScript to eliminate unmaintained Webpack overrides and catch payload bugs statically; (2) Move images out of Deltas to object storage; (3) Replace `COMMENT_BG` inline formatting with pure `CSS.highlights` overlay ranges so resolving/deleting comments never dirties document text; (4) Add automated accessibility (`axe-core`) and container-image CI verification on a registry-enabled runner.
- **Project Ref**: `FINAL_PRODUCT_AUDIT.md` §5–6, `frontend/package.json`, `frontend/src/TextEditor.js:56,830`.
- **Follow-up**: *What would you KEEP unchanged?* **Answer**: The core Yjs + append-only `CollabUpdate` log + Redis lease + MongoDB `collabFence` architecture, rotating `HttpOnly` refresh sessions, and isolated `ode-renderer` container boundary.
- **Misconception**: Rewriting the battle-tested fencing/CRDT core instead of addressing the actual documented gaps.

---

## Cross-References
- Previous: [Chapter 11 — Testing & Quality Engineering](11-testing-and-quality.md)
- Next: [Chapter 13 — Developer Operations & Troubleshooting](13-developer-operations.md)
