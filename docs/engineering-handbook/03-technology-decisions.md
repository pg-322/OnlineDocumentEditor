# Chapter 03 — Technology Decisions & Comparative Trade-offs

> **Note on Epistemic Honesty**: Where the repository comments or verification documents explicitly state a reason (e.g. `README.md`, `coordination.js`, `fencing.js`, `pdfRenderCore.js`), it is cited as a **Verified Fact**. Where historical choice discussions are absent (e.g. React vs Vue, Express vs Fastify), this chapter provides an **Engineering Rationale** explaining why the chosen technology fits and what trade-offs exist.

---

## 1. Frontend Stack Comparisons

### 1.1 React 18 vs. Vue 3 vs. Angular

| Dimension | React 18 (Chosen) | Vue 3 | Angular |
|---|---|---|---|
| **Imperative DOM Integration** | `useRef` + `useEffect` + `React.memo()` cleanly isolate Quill's mutable DOM (`EditorToolbar.js`, `TextEditor.js`) from React reconciliation. | `onMounted` + `ref` works similarly; `v-pre` can skip template compilation. | Component encapsulation + `ElementRef` works, but heavy zone/DI lifecycle adds boilerplate around non-Angular libraries. |
| **Ecosystem & Hiring** | Largest ecosystem; standard CRA/RTL testing (`@testing-library/react`). | Simpler SFC ergonomics, smaller ecosystem for niche rich-text wrappers. | Batteries-included framework (RxJS, DI, router), steeper onboarding curve. |
| **Disadvantages in ODE** | Manual memoization (`React.memo` on `EditorToolbar`) and careful `useEffect` dependency arrays (`TextEditor.js` has 12+ effects with ref bridges) are required to avoid stale closures and double-mounts under `StrictMode`. | Template reactivity avoids some `useCallback`/ref boilerplate. | Heavyweight for a 3-route SPA (`/login`, `/`, `/documents/:id`). |
| **Cost to Replace** | **High**: Rewrite all 16 UI components, `AuthContext`, `useDocuments`, and 7 Jest test suites. | — | — |

### 1.2 JavaScript (ES Modules) vs. TypeScript

| Dimension | Plain JavaScript (Chosen) | TypeScript |
|---|---|---|
| **Velocity & Simplicity** | Zero type-compilation step; shares idioms directly with the CommonJS Node backend; relies on JSDoc comments for module contracts (`collabSession.js`, `drafts.js`, `api.js`). | Catches shape mismatches (`Delta`, `Comment.anchor`, `CollabSession` callbacks) at compile time. |
| **Disadvantages Observed** | Payload shape bugs (such as `replies.userId` missing `ref` or `position` shapes) are only caught at runtime or in tests; `TextEditor.js` (1,275 lines) relies on discipline for ref/state contracts. | Adds `tsconfig.json`, build config, and type definitions for `quill`, `quill-cursors`, and `yjs`. |
| **Cost to Replace** | **Moderate**: Incremental adoption possible via `allowJs` + `checkJs` or file-by-file `.ts`/`.tsx` migration. | — |

### 1.3 Create React App (`react-scripts 5.0.1` / Webpack 5) vs. Vite

| Dimension | CRA 5 / Webpack 5 (Chosen) | Vite (Rollup + esbuild) |
|---|---|---|
| **Behavior in ODE** | Out-of-the-box Jest (`react-scripts test`), ESLint (`CI=true`), and `INLINE_RUNTIME_CHUNK=false` support (`frontend/Dockerfile:15`) needed for strict script CSP (`gen-csp.js`). | Dramatically faster HMR and production builds; uses Vitest instead of Jest. |
| **Disadvantages** | CRA is officially unmaintained/deprecated by React; required `overrides` in `frontend/package.json` (`serialize-javascript`, `postcss`, `nth-check`, `svgo`, `webpack-dev-middleware`) to patch transitive CVEs; requires Jest `transformIgnorePatterns` for ESM `yjs`/`lib0`. | Would require replacing Jest test setup and verifying CSP inline-script policy. |
| **Recommendation** | Migrate to Vite + Vitest in a future maintenance cycle to eliminate CRA's unmaintained Webpack 4/5 dependency chain. | — |

### 1.4 CSS Modules + Design Tokens vs. Tailwind CSS vs. Styled-Components

| Dimension | CSS Modules + CSS Variables (Chosen) | Tailwind CSS | styled-components (CSS-in-JS) |
|---|---|---|---|
| **CSP Compatibility** | **Excellent**: Compiles to static `.css` files served by Nginx with zero runtime `<style>` tag injection (`style-src 'self'` works for app CSS; `'unsafe-inline'` in `gen-csp.js` is only needed for Quill/GIS inline attributes). | **Excellent**: Static CSS output, fast utility authoring. | **Poor for strict CSP**: Injects runtime `<style>` tags unless configured with nonces. |
| **Runtime Overhead** | Zero JS runtime cost; theme switching (`dark` vs `paper` page via `document.documentElement.dataset.page`) happens via pure CSS variables (`tokens.css`). | Zero runtime cost. | Runtime style serialization overhead during typing/re-renders. |
| **Maintainability** | Scoped per component (`*.module.css`), zero naming collisions, clear design tokens. | Can clutter JSX with long utility chains. | Tightly couples styles to React components. |

---

## 2. Rich-Text & Collaboration Architecture Comparisons

### 2.1 Quill 2 (`quill@^2.0.3`) vs. ProseMirror / TipTap / Slate

| Dimension | Quill 2 (Chosen) | ProseMirror / TipTap | Slate |
|---|---|---|---|
| **Data Model Alignment with Yjs** | **1:1 Delta Match**: Quill's native format is `{ ops: [...] }` Delta, and `Y.Text` natively speaks Quill Delta (`ytext.applyDelta(delta.ops)`, `ytext.toDelta()`). Result: `frontend/src/lib/yQuill.js` is **only 53 lines of code**! | Requires `y-prosemirror` tree-to-`Y.XmlFragment` mapping, custom schema plugins, and heavier sync bindings. | Requires `slate-yjs` and custom normalization rules; historically more fragile across browser IMEs. |
| **Batteries Included** | Snow theme toolbar, clipboard, history, snow CSS, and `quill-cursors` work out of the box. | TipTap provides polished React components; raw ProseMirror requires building all UI. | Headless; must build toolbar, theme, and cursor overlays manually. |
| **Disadvantages in ODE** | Fixed flat document model (no nested tables/multi-column blocks out of the box); toolbar DOM must be shielded from React (`EditorToolbar.js` `memo`). | Superior extensibility for complex block editors (Notion-style). | — |

### 2.2 Yjs CRDT vs. Operational Transformation (OT / ShareDB)

| Dimension | Yjs CRDT (Chosen) | Centralized OT (e.g., ShareDB) |
|---|---|---|
| **Offline & Peer Convergence** | Mathematical CRDT convergence: arbitrary offline edits, reordered messages, and multi-instance relays converge identically without a single central transformation server. `Y.applyUpdate` is **idempotent**. | Requires strict total ordering through a central transform server; offline divergence requires complex client-side composition/rebasing. |
| **Comment Anchoring** | `Y.RelativePosition` attaches directly to character item IDs (`commentAnchor.js`), automatically surviving concurrent inserts/deletes. | Requires transforming comment offsets against every operation on the server and all clients. |
| **Log Compaction** | `Y.mergeUpdates()` (`collabService.js:165`) collapses 100+ binary updates into 1 compact binary state update idempotently. | Snapshot + op log trimming must carefully coordinate version numbers. |
| **Disadvantages / Memory** | Yjs keeps deleted item metadata (tombstones) inside `Y.Doc` for convergence; mitigated in ODE by `compactLocked`, `release()` memory eviction when rooms empty, and `restoreCount` epochs. | Smaller per-character metadata overhead in very long-lived documents. |

### 2.3 Socket.IO 4 vs. Raw WebSockets (`ws`) vs. Server-Sent Events (SSE)

| Dimension | Socket.IO 4 (Chosen) | Raw `ws` | SSE + HTTP POST |
|---|---|---|---|
| **Protocol Ergonomics** | Built-in rooms (`io.in(docId)`), per-emit **acknowledgement callbacks with timeouts** (`socket.timeout(10000).emit(...)`), connection middleware, and `@socket.io/redis-adapter` (`fetchSockets()`, `serverSideEmitWithAck()`). | Must hand-build framing, rooms, request-response correlation IDs, reconnect backoff, and Redis pub/sub fan-out. | Unidirectional server→client; every keystroke batch requires separate HTTP POSTs. |
| **Load Balancing Trade-off** | ODE explicitly configures `transports: ["websocket"]` (`TextEditor.js:394`), eliminating HTTP long-polling and avoiding sticky-session (`ip_hash`) requirements in Nginx (`deploy/nginx-lb.conf:5`). | Same WebSocket-only advantage. | Works over standard HTTP/2 without upgrade headers. |

---

## 3. Backend, Storage & Rendering Comparisons

### 3.1 Express 5 vs. Fastify vs. NestJS

| Dimension | Express 5 (`^5.2.1`, Chosen) | Fastify | NestJS |
|---|---|---|---|
| **Async Error Handling** | Express 5 automatically forwards rejected async route promises to the error middleware (`server.js:153`), removing manual `try/catch` boilerplate around async handlers while keeping standard `(req, res, next)` middleware. | Native async/await + JSON schema validation, higher raw JSON throughput. | Opinionated TypeScript OOP/DI framework. |
| **Ecosystem Fit** | Seamless integration with `helmet`, `cors`, `express-rate-limit`, and `http.createServer` shared with Socket.IO. | Requires `@fastify/*` adapters. | Overkill for 6 focused route modules. |

### 3.2 MongoDB + Mongoose vs. PostgreSQL

| Dimension | MongoDB 7.0 + Mongoose 9 (Chosen) | PostgreSQL |
|---|---|---|
| **Schema Fit** | Stores variable-shape Quill Delta JSON (`Document.content`, `Version.content`), embedded `collaborators[]` and `replies[]` arrays, binary `Buffer` logs (`CollabUpdate`), and native **TTL indexes** (`Session`, `AuthNonce`). | Would require `JSONB` for Deltas/replies, `BYTEA` for Yjs updates, and external cron/pg_cron for TTL cleanup. |
| **Atomic Conditional Fencing** | Single-document `findOneAndUpdate` with aggregation update pipeline (`ownership.js`, `sessions.js`) and `w: "majority"` / `readConcern: "majority"` (`db.js`) gives linearizable single-doc updates without multi-row transactions. | ACID transactions and `SELECT ... FOR UPDATE` are native and strong for relational joins. |
| **Trade-off** | No multi-document joins (requires explicit `.populate("editedBy")` and cascade deletes in `documentRoutes.js:169-173`). | Better for complex cross-entity analytics or workspaces/orgs. |

### 3.3 Redis Lease + MongoDB Fencing vs. Redis-Only Redlock vs. DB-Only Locking

**Verified Fact** (`coordination.js:18-21`, `fencing.js:7-20`, `B2_VERIFICATION.md`):
- **Why not Redis-only locking (even Redlock)?** Redis replication is asynchronous; a Redis failover can lose an acknowledged lock key, and a paused Node process (GC/CPU stall) can wake up after its 15 s TTL expired and write stale data.
- **Why not MongoDB-only locking?** Polling MongoDB for lock contention under bursty collaborative typing (60 updates/sec) would create heavy database write/read contention.
- **ODE's Hybrid Solution**:
  1. **In-process Promise queue** (`coordination.js` `local` Map) serializes local callers at zero network cost.
  2. **Redis `SET NX PX`** provides fast mutual exclusion in the common case (failing closed if Redis is unreachable).
  3. **MongoDB `collabFence` + partial unique `{documentId, epoch, seq}` index** provides the *durable* fencing authority so stale lease holders are rejected atomically.

### 3.4 Isolated Headless Chromium (`ode-renderer`) vs. In-Process Puppeteer vs. `pdfkit`

| Dimension | Isolated `ode-renderer` Container (Chosen) | In-Process `puppeteer-core` | Pure-JS `pdfkit` |
|---|---|---|---|
| **Visual Fidelity** | Full CSS Paged Media (`@page`), system/Noto emoji fonts, CJK/Unicode text shaping, base64 images, blockquotes, code blocks, checklists. | Same rendering fidelity, **but** embeds Chromium inside the API container with DB/Redis credentials and network access. | Requires manually implementing line-wrapping, pagination, font embedding, and HTML/image layout. |
| **Security Isolation** | **Defense-in-Depth (`docker-compose.yml`, `renderer/server.js`)**: Runs in a separate container on an `internal: true` Docker network (no internet, no Mongo, no Redis), read-only rootfs, `cap_drop: [ALL]`, non-root `10001:10001`, JS disabled, request interception (`data:` only), and `unshare -n` kernel netns when permitted. | Higher blast radius if a Chromium RCE occurs. | Zero browser attack surface. |

### 3.5 `node:test` (Backend) vs. Jest (Frontend)

- **Backend (`node:test`)**: Built into Node 22 with zero external runner dependencies, clean subtest isolation, native ESM/CJS support, and fast execution across unit (`fakeModels.js`) and real-process integration suites (`replset.test.js`, `cluster.test.js`).
- **Frontend (`Jest` + React Testing Library)**: Standard CRA runner integrated with Babel/JSX transforms and `jsdom` DOM simulation (requires `transformIgnorePatterns: ["/node_modules/(?!(yjs|lib0)/)"]` in `frontend/package.json` and `webcrypto` polyfill in `setupTests.js`).

---

## Cross-References
- Previous: [Chapter 02 — Complete Technology Stack Analysis](02-technology-stack.md)
- Next: [Chapter 04 — Complete System Architecture](04-system-architecture.md)
