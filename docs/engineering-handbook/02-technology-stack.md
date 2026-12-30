# Chapter 02 — Complete Technology Stack Analysis

This chapter documents every runtime, framework, library, and infrastructure component verified in `package.json`, lockfiles, Dockerfiles, and source imports.

---

## 1. Technology Stack Architecture Diagram

![Technology Stack Architecture](diagrams/rendered/02-tech-stack-architecture.png)

*Source: [diagrams/mermaid/02-tech-stack-architecture.mmd](diagrams/mermaid/02-tech-stack-architecture.mmd)*

This diagram illustrates how client libraries (`Quill 2` ↔ `yjs` ↔ `socket.io-client`) synchronize over WebSockets with backend coordination (`@socket.io/redis-adapter`, `redis`/`ioredis`, `yjs`) and persist durably to MongoDB via `mongoose`, while REST requests pass through Express security middleware and export converters into either `docx` or the isolated `ode-renderer` service.

---

## 2. Frontend Technology Inventory (`frontend/package.json`)

| Name | Version (`package.json`) | Category | Where Used | Purpose in Project |
|---|---|---|---|---|
| **React** (`react`, `react-dom`) | `^18.3.1` | UI Framework | `frontend/src/index.js`, all `.js` UI files | Concurrent `createRoot` rendering, component tree, hooks (`useState`, `useEffect`, `useCallback`, `useMemo`, `useRef`, `useId`). |
| **React Router DOM** (`react-router-dom`) | `^7.0.1` | Client Routing | `App.js`, `LoginPage.js`, `DocumentsDashboard.js`, `TextEditor.js`, `AppSidebar.js` | Declarative routes (`/login`, `/`, `/documents/new`, `/documents/:id`), `PrivateRoute` guard, `NavLink`, programmatic `useNavigate()`. |
| **Create React App** (`react-scripts`) | `^5.0.1` | Build & Dev Toolchain | `package.json` scripts, `Dockerfile` | Bundles via Webpack 5 + Babel, runs ESLint (`eslint-config-react-app`) with warnings-as-errors when `CI=true`, runs Jest tests. |
| **Quill** (`quill`) | `^2.0.3` | Rich-Text Editor Engine | `TextEditor.js`, `VersionViewer.js`, `EditorToolbar.js` | Snow theme WYSIWYG editor, Delta model (`ops`), formatting/lists/embeds/history modules. |
| **Quill Cursors** (`quill-cursors`) | `^4.1.0` | Editor Plugin | `TextEditor.js` (`Quill.register("modules/cursors", QuillCursors)`) | Renders remote collaborator carets and selection highlights with user name/color tags. |
| **Yjs** (`yjs`) | `^13.6.33` | CRDT Engine | `lib/collabSession.js`, `lib/yQuill.js`, `lib/commentAnchor.js` | Conflict-free Replicated Data Type (`Y.Doc`, `Y.Text`), state vectors, incremental binary updates, `RelativePosition` anchors. |
| **Socket.IO Client** (`socket.io-client`) | `^4.8.1` | Realtime Transport | `TextEditor.js`, `lib/collabSession.js` | WebSocket-only (`transports: ["websocket"]`) client with ack timeouts, dynamic `auth` callback, and automatic reconnection. |
| **Lucide React** (`lucide-react`) | `^0.469.0` | Icon Library | All UI components | Tree-shakeable crisp vector icons matching macOS dark aesthetic. |
| **UUID** (`uuid`) | `^11.0.3` | Utility | Declared dependency (`package.json`) | Standard UUID generation utility (present in dependencies; note Yjs uses `crypto.getRandomValues` internally). |
| **Web Vitals** (`web-vitals`) | `^2.1.4` | Telemetry | Declared dependency (`package.json`) | Standard CRA performance measurement package. |
| **Testing Library + Jest DOM** | `@testing-library/react` `^13.4.0`, `jest-dom` `^5.17.0`, `user-event` `^13.5.0` | Testing | `frontend/src/__tests__/*.test.js`, `setupTests.js` | Component & DOM testing in jsdom. |

---

## 3. Backend Technology Inventory (`backend/package.json`)

| Name | Version (`package.json`) | Category | Where Used | Purpose in Project |
|---|---|---|---|---|
| **Node.js** | `22` (`node:22-alpine` in `Dockerfile`, `ci.yml`) | Runtime | All backend, renderer, CLI scripts | Event-driven JS runtime with native `fetch`, `node:test`, `node:async_hooks` (`AsyncLocalStorage`), `node:crypto`. |
| **Express** | `^5.2.1` | Web Framework | `src/server.js`, `src/routes/*.js` | REST routing, JSON parsing (`1mb`), error handling (Express 5 natively catches rejected async route promises). |
| **Mongoose** | `^9.3.0` | MongoDB ODM | `src/config/db.js`, `src/models/*.js`, services | Schema definitions, population, aggregation, atomic `findOneAndUpdate` pipelines, majority write/read concerns. |
| **Socket.IO** | `^4.8.3` | WebSocket Server | `src/sockets/collaborationSocket.js` | Rooms, binary frame transport (`maxHttpBufferSize: 10MB`), handshake auth middleware, ack callbacks, cluster `fetchSockets` & `serverSideEmitWithAck`. |
| **Socket.IO Redis Adapter** (`@socket.io/redis-adapter`) | `^8.3.0` | Cluster Pub/Sub | `src/server.js:181-182` | Bridges Socket.IO rooms, broadcasts, `fetchSockets`, and `serverSideEmitWithAck` across backend replicas. |
| **Yjs** | `^13.6.29` | Server CRDT | `src/services/collabService.js` | Rebuilds server `Y.Doc` from log, validates incoming binary updates, computes state-vector diffs, merges updates during compaction, resolves `RelativePosition`s. |
| **redis** (`node-redis`) & **ioredis** | `^5.11.0` / `^5.10.0` | Redis Clients | `src/services/coordination.js` | `redis` powers standalone Redis mode (`REDIS_URL`); `ioredis` powers Sentinel HA mode (`REDIS_SENTINELS` + `failoverDetector`). |
| **google-auth-library** | `^10.6.1` | OAuth Verification | `src/routes/authRoutes.js` | Verifies Google OAuth2 ID token signatures, expiration, issuer, and `audience` (`GOOGLE_CLIENT_ID`). |
| **jsonwebtoken** | `^9.0.3` | Token Signing | `src/services/sessions.js`, `src/middleware/auth.js` | Signs and verifies HS256 short-lived access JWTs (`sid`, `tv`, `userId`, `email`). |
| **helmet** | `^8.3.0` | HTTP Security | `src/server.js:80` | Sets security headers (`X-Content-Type-Options`, `X-Frame-Options`, CSP, removes `X-Powered-By`, conditional HSTS). |
| **cors** | `^2.8.6` | Cross-Origin Policy | `src/server.js:82`, `config/origins.js` | Strict origin allowlist with `credentials: true` and `X-ODE-CSRF` allowed header. |
| **express-rate-limit** | `^8.7.2` | Rate Limiting | `src/server.js:24-44,126-140` | Per-IP sliding/window quotas (`global`, `auth`, `refresh`, `create`, `share`, `export`, `write`). |
| **proxy-addr** | `^2.0.8` | IP Resolution | `src/utils/clientAddress.js` | Parses `X-Forwarded-For` using `TRUST_PROXY` rules for Socket.IO handshake rate limiting. |
| **diff** | `^8.0.4` | Text Diffing | `src/services/diffService.js` | `diffWordsWithSpace` with 4-second timeout for comparing document revisions. |
| **docx** | `^9.6.1` | Word Generation | `src/routes/exportRoutes.js` | Generates `.docx` OpenXML documents directly from Quill Delta lines and formatting runs. |
| **dotenv** | `^17.3.1` | Configuration | `src/server.js:1` | Loads `.env` environment variables in local development. |
| **puppeteer-core** | `^25.16.0` (optional) | Browser Automation | `src/services/pdfRenderCore.js`, `renderer/package.json` | Drives headless Chromium to render sanitized HTML to A4 PDFs (in-process fallback or isolated `ode-renderer` container). |

---

## 4. Infrastructure & Tooling Stack

| Layer | Technology | Version | Role |
|---|---|---|---|
| **Database** | MongoDB | `7.0` (`mongo:7.0`) | Primary durable document, log, version, comment, user, nonce, and session store; supports 3-member replica set `rs0`. |
| **Coordination** | Redis | `7.2` (`redis:7.2-alpine`) | Distributed advisory leases + Socket.IO pub/sub; supports 1 primary + 2 replicas + 3 Sentinels (`quorum 2`). |
| **Reverse Proxy / Static Web** | Nginx | `1.27` (`nginx:1.27-alpine`) | Load balancer (`deploy/nginx-lb.conf`), frontend SPA static server (`frontend/nginx.conf`), and isolated render proxy (`deploy/nginx-render-proxy.conf`). |
| **Container Init** | `tini` | Alpine pkg | PID 1 signal forwarding & zombie reaping in `backend/Dockerfile` and `renderer/Dockerfile` (Compose also uses `init: true` on `renderer`). |
| **Browser / E2E QA** | Playwright | Used by `qa/browser-*.js` | Automated multi-browser verification (installed externally when running `qa/` browser smokes). |

---

## 5. How the Libraries Interact End-to-End

1. **Keystroke to Storage**: `Quill 2` emits a Delta (`text-change`) → `yQuill.js` applies it to `Y.Text` inside `yjs` → `CollabSession` batches binary updates over `socket.io-client` → `socket.io` server validates JWT via `jsonwebtoken` and checks `TokenBucket` → `collabService.js` acquires a lock via `redis`/`ioredis` and fencing token via `mongoose` → writes binary `CollabUpdate` to MongoDB → `@socket.io/redis-adapter` relays the update to peers on all backend instances → `quill-cursors` & `yQuill` update peer screens.
2. **Export Pipeline**: `exportRoutes.js` flushes pending Yjs updates into `Document.content` → `deltaConverters.js` transforms Delta ops into HTML, Markdown, or structured lines → `.docx` uses `docx`, `.md` returns Markdown directly, and `.pdf` passes strict CSP HTML over internal HTTP (`render-proxy`) to `ode-renderer` running `puppeteer-core` + Chromium.

---

## Cross-References
- Previous: [Chapter 01 — Requirements, Constraints & Design Principles](01-requirements-and-features.md)
- Next: [Chapter 03 — Technology Decisions & Comparative Trade-offs](03-technology-decisions.md)
