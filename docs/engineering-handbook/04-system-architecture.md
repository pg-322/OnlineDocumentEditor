# Chapter 04 — Complete System Architecture

## 1. High-Level System & Deployment Architecture

![High-Level System & Deployment Architecture](diagrams/rendered/01-system-architecture.png)

*Source: [diagrams/mermaid/01-system-architecture.mmd](diagrams/mermaid/01-system-architecture.mmd)*

**Diagram Explanation**:
- **Public Entry (`deploy/nginx-lb.conf`)**: Only Nginx (`lb`) publishes ports: `:8080` routes web traffic to the `frontend` Nginx container serving the built React SPA; `:8081` load-balances REST and WebSocket (`/socket.io/`) traffic round-robin across `backend1` and `backend2` while blocking `/metrics` publicly (`return 404`) and keeping `/export/` immune from `http_503` upstream failover poisoning.
- **Backend Tier (`backend/src/server.js`)**: Stateless Node 22 containers running Express 5 + Socket.IO 4. Read-only rootfs, dropped Linux capabilities, `tini` PID 1.
- **Coordination & Data Tier**: `mongo` (MongoDB 7.0 standalone or 3-member `rs0` replica set) and `redis` (Redis 7.2 standalone or primary + 2 replicas + 3 Sentinels) live purely on the internal Docker network.
- **Isolated Render Tier**: Backends send HTML to `render-proxy` (`deploy/nginx-render-proxy.conf`), which bridges the `default` network to the `render` network (`internal: true`, `gateway_mode_ipv4=isolated`), reaching `renderer` (`renderer/server.js`) via bearer token authentication.

---

## 2. Backend Entry Point & Initialization Sequence

![Application Boot & Authentication Initialization Sequence](diagrams/rendered/05-app-initialization-sequence.png)

*Source: [diagrams/mermaid/05-app-initialization-sequence.mmd](diagrams/mermaid/05-app-initialization-sequence.mmd)*

### 2.1 Backend Startup (`backend/src/server.js:246-267`)
When executed directly (`require.main === module`):
1. **Environment Load**: Line 1 executes `require("dotenv").config()`.
2. **Secret Validation**: Exits with code `1` if `JWT_SECRET` is missing.
3. **Production Fail-Closed Check**: When `NODE_ENV === "production"`, `config/production.js` validates:
   - `JWT_SECRET` >= 32 chars and not in `PLACEHOLDERS` (`change-me`, `secret`, etc.).
   - `CLIENT_ORIGIN` is explicitly set and not `*`.
   - `GOOGLE_NONCE !== "off"`.
   - If `COOKIE_SAMESITE=none`, `TLS_TERMINATED=1` must be set.
   - Missing `GOOGLE_CLIENT_ID` logs a warning (`config.google_client_id_missing`) rather than crashing (sign-in returns `503`).
4. **MongoDB Connection (`config/db.js`)**: Connects with explicit `{ w: "majority", journal: true, readConcernLevel: "majority" }`. Exits `1` on failure.
5. **`startServer()` (`server.js:177-242`)**:
   - Calls `coordination.init()` to connect Redis (`standalone` via `redis`, `sentinel` via `ioredis`, or `null` single-instance mode).
   - If Redis is enabled, attaches `@socket.io/redis-adapter` with `requestsTimeout = CLUSTER_ACK_TIMEOUT_MS` (5000 ms).
   - Checks `Version.collection.indexes()` for unique `{ documentId: 1, versionNumber: 1 }` and updates metric `version_unique_index` (`1` or `0`), logging a warning if migration is needed.
   - Calls `createHttpServer({ adapter })` (creates Express app + `http.Server` + `collaborationSocket` attached via `app.set("io", io)`).
   - Binds HTTP port (`PORT` or `3000`).
   - Attaches a listener on `redis.sub.on("ready")` so after any Redis subscriber reconnect, local clients receive `"collab-resync"` after `RESYNC_DELAY_MS` (500 ms).
   - Registers `SIGTERM` and `SIGINT` handlers calling `shutdown(sig)`.

### 2.2 Graceful Shutdown (`server.js:214-240`)
1. Sets `state.shuttingDown = true` → `/ready` immediately returns `503` so the load balancer stops routing new traffic.
2. Starts a `SHUTDOWN_TIMEOUT_MS` (15,000 ms) hard kill timer (`process.exit(1)`).
3. Calls `server.close()`, disconnects all Socket.IO clients (`io.disconnectSockets(true)`), and closes idle HTTP keep-alive connections (`server.closeIdleConnections()`).
4. Calls `collab.flushAll()` to materialize active in-memory `Y.Doc` edits to MongoDB.
5. Calls `coordination.drain(5000)` to wait for in-flight locked operations (such as `session-end` snapshots triggered by the socket disconnects).
6. Resets rooms (`collab._resetForTests()`), closes Socket.IO (`io.close()`), closes remaining HTTP connections, calls `coordination.shutdown()` (releases any remaining Redis leases via Lua compare-and-delete and quits Redis clients), and disconnects Mongoose.

---

## 3. Module Dependency Architecture

![Backend Module Dependency Architecture](diagrams/rendered/04-module-dependency-map.png)

*Source: [diagrams/mermaid/04-module-dependency-map.mmd](diagrams/mermaid/04-module-dependency-map.mmd)*

### Module Boundary Rules
- **Routes (`src/routes/`)**: Own HTTP parameter parsing, request validation, HTTP status codes, and calling `app.get("io")` for cross-instance socket notifications (`comments-changed`, `document-restored`, `revalidateDocument`, `closeDocument`). Never manipulate `Y.Doc` directly; delegate to `collabService`.
- **Middleware (`src/middleware/`)**:
  - `auth.js`: `verifyToken` (HS256) + `sessionState` (verifies `User` exists, `Session` exists if `sid` present, and `tv === user.tokenVersion`). Fails closed with `503` on DB error.
  - `documentAccess.js`: `withDocumentAccess(need)` authorizes against `"owner collaborators"` projection *first* (preventing unauthorized users from triggering `collab.flush`), flushes pending collab edits, reloads full document, and attaches `req.doc` + `req.role`.
- **Services (`src/services/`)**: Contain all domain logic, concurrency locking (`coordination.js` + `lockContext.js` + `fencing.js`), CRDT state (`collabService.js`), versioning (`versionService.js`), diffs (`diffService.js`), sessions (`sessions.js`), ownership transfer (`ownership.js`), and export rendering (`deltaConverters.js`, `pdfService.js`, `pdfRenderCore.js`).
- **Models (`src/models/`)**: Pure Mongoose schema and index definitions.

---

## 4. Middleware Pipeline, Rate Limiting & Error Handling (`server.js`)

Request execution order in `createApp()`:
1. `app.set("trust proxy", ...)` if `TRUST_PROXY` is set.
2. `helmet({ hsts: TLS_TERMINATED === "1" ? ... : false })`.
3. `cors({ origin: allowedOrigins(), credentials: true, methods: [...], allowedHeaders: ["Content-Type", "Authorization", "X-ODE-CSRF"], maxAge: 600 })`.
4. `express.json({ limit: "1mb" })`.
5. Metrics instrumentation middleware (`http_requests_total`, `http_5xx_total`, `authz_denied_total`, `http_rate_limited_total`, `http_request_ms`).
6. Un-rate-limited operational probes: `GET /health` (liveness), `GET /ready` (Mongo ping + Redis ping + `!shuttingDown`), `GET /metrics` (optional `METRICS_TOKEN` constant-time bearer check).
7. **Rate Limiters (`express-rate-limit`)**:
   - Global: 600 req / 60 s (`RATE_LIMIT_GLOBAL`)
   - `/auth/refresh`: 600 req / 15 min (`RATE_LIMIT_REFRESH`) — intentionally separate from `/auth` so NAT-shared users refreshing cookies don't exhaust sign-in quota!
   - `/auth` (excluding `/refresh`): 30 req / 15 min (`RATE_LIMIT_AUTH`)
   - `POST /documents`: 60 req / 10 min (`RATE_LIMIT_CREATE`)
   - `/documents/:id/share` & `/transfer-ownership`: 100 req / 15 min (`RATE_LIMIT_SHARE`)
   - `/export`: 30 req / 10 min (`RATE_LIMIT_EXPORT`)
   - Write routes (`duplicate`, `versions`, `restore`, `comments` POST/reply/resolve/delete): 120 req / 60 s (`RATE_LIMIT_WRITE`).
8. Route mounts: `/auth`, `/documents` (3 routers), `/comments`, `/export`.
9. 404 catch-all (`{ message: "Not found" }`) and 4-arg error handler (`413` body too large, `400` JSON parse errors, `500` generic JSON without stack traces).

---

## 5. Configuration & Build Architecture

- **Frontend Build (`frontend/Dockerfile`, `frontend/scripts/gen-csp.js`)**: Multi-stage build (`node:22-alpine` → `nginx:1.27-alpine`). Public `REACT_APP_*` values are baked into static JS at build time (`CI=true`, `GENERATE_SOURCEMAP=false`, `INLINE_RUNTIME_CHUNK=false`). `gen-csp.js` dynamically generates `/etc/nginx/ode-csp.inc` allowing `connect-src` for both `https:` and `wss:` origins of the configured API/socket URLs, `script-src 'self' https://accounts.google.com/gsi/client`, and `frame-src https://accounts.google.com/gsi/`.
- **Backend Build (`backend/Dockerfile`)**: Installs production dependencies with `PUPPETEER_SKIP_DOWNLOAD=1` and `--omit=optional`, omitting Chromium completely when deployed with the separate `renderer` service.
- **Renderer Build (`renderer/Dockerfile`)**: Installs `chromium`, `font-noto`, `font-noto-emoji`, `tini`, and runs `renderer/server.js` as UID `10001`.

---

## Cross-References
- Previous: [Chapter 03 — Technology Decisions & Comparative Trade-offs](03-technology-decisions.md)
- Next: [Chapter 05 — Complete Folder & File Structure](05-folder-structure.md)
