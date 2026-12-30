# Chapter 00 — Project Overview & Fundamentals

**Docs / Online Document Editor (ODE)** is a full-stack, multi-user, real-time collaborative rich-text document editor engineered for durability, horizontal scalability, and strict server-side authorization.

> **Epistemic Tagging Used Throughout This Handbook**  
> - **Verified Implementation Fact**: Directly observed in repository source files, configs, or tests.  
> - **Code-Based Inference**: Engineering deduction directly supported by code structure/comments.  
> - **Recommendation**: Suggested future improvement beyond the current codebase.  
> - **Unknown Historical Decision**: Original author intent not recorded in the repo; explained via engineering rationale.

---

## 1. What the Project Is and What Problem It Solves

**Verified Implementation Fact**: ODE (`README.md`, `frontend/public/index.html`) is a browser-based collaborative document editor (analogous to Google Docs) with:
- A **React 18 + Quill 2** dark macOS-inspired frontend (`frontend/src/TextEditor.js`, `frontend/src/styles/tokens.css`).
- An **Express 5 + Socket.IO + Mongoose 9** backend (`backend/src/server.js`) backed by **MongoDB 7.0** (with optional replica-set majority durability) and **Redis 7.2** (optional standalone or 3-Sentinel HA coordination).
- An **isolated Chromium PDF renderer** (`renderer/server.js`, `backend/src/services/pdfRenderCore.js`).
- **Explicit exclusion of AI features** (`README.md` line 5: *"No AI features."*, verified in `qa/browser-smoke.js` line 35 which asserts no `✨|Rewrite|Summarize` UI exists).

### The Core Problem It Solves
Building a collaborative document editor exposes four hard distributed-systems problems that naive CRUD + WebSocket apps fail on:
1. **Concurrent Editing Convergence**: Two users editing the same sentence simultaneously must converge to identical document state without overwriting each other. ODE solves this with **Yjs CRDT** (`Y.Doc` / `Y.Text`) over Socket.IO (`collabService.js`, `collabSession.js`).
2. **Crash & Failover Durability**: In-memory edits cannot vanish if a backend crashes or is load-balanced across multiple instances. ODE appends every Yjs update to MongoDB (`CollabUpdate`) with `w: "majority"` and `journal: true` **before** acknowledging or relaying it (`collabService.js:272-296`), guarded by Redis leases + MongoDB monotonic fencing tokens (`fencing.js`).
3. **Offline Continuity & Recovery**: Network drops or accidental tab closures must not lose keystrokes. ODE buffers updates in the client `Y.Doc` and throttled `localStorage` drafts (`drafts.js`), then performs Yjs state-vector synchronization or three-way Operational Transformation (`rebaseDraft`) on reopen.
4. **Live Access Control & Structural Integrity**: Role downgrades, collaborator removals, and document restores must take effect immediately across all backend instances without stale editors overwriting restored state (`restoreCount` collaboration epochs).

---

## 2. Target Users & Main Use Cases

| Persona | Primary Needs | Supported Workflows in ODE |
|---|---|---|
| **Author / Document Owner** | Create, title, edit, organize, share, transfer ownership, delete | `DocumentsDashboard.js`, `NewDocument`, `ShareModal.js`, `documentRoutes.js` |
| **Collaborating Editor** | Real-time co-editing, live cursors/presence, checkpoints, restore, export | `TextEditor.js`, `CollabSession`, `HistoryPanel.js`, `VersionViewer.js`, `exportRoutes.js` |
| **Reviewer / Commenter** | Highlight text, create threaded comments, reply, resolve/re-open | `SidePanel.js` (`CommentCard`), `commentAnchor.js`, `commentRoutes.js` |
| **Read-Only Viewer** | Read live updates, view outline/comments/history, compare versions, export | `withDocumentAccess("read")`, read-only Quill mode (`EditorStatus.js`) |
| **Platform / SRE Operator** | Deploy horizontally, survive Redis/Mongo failovers, monitor `/ready` & `/metrics` | `docker-compose.yml`, `docker-compose.ha.yml`, `RUNBOOKS.md`, `server.js` |

---

## 3. Four Perspectives on the Application

### 3.1 Normal User Perspective
A user signs in with Google (`LoginPage.js`), lands on a dark workspace library (`DocumentsDashboard.js`) supporting search, sort, grid/list layout, starring, and duplicating. Clicking a document opens a distraction-free rich-text editor (`TextEditor.js`) with A4 page rhythm or continuous flow, dark or paper page theme, live collaborator avatars/cursors, inline Find & Replace, an auto-generated Outline, threaded Comments anchored to exact phrases, immutable Version History with word-level diffs, and one-click export to PDF, Word (`.docx`), or Markdown (`.md`).

### 3.2 Frontend Developer Perspective
The frontend is a React 18 Single-Page Application (CRA 5 + React Router 7 + CSS Modules) built around strict DOM/state separation:
- **In-memory security**: Access JWTs never touch `localStorage` (`lib/api.js` `liveToken`); sessions renew transparently via an `HttpOnly` rotating refresh cookie (`AuthContext.js`).
- **Imperative editor isolation**: Quill mutates its own DOM inside `mountRef`, while `EditorToolbar.js` is wrapped in `React.memo()` with no changing props so React reconciliation never destroys Quill's generated pickers.
- **Protocol engine**: `CollabSession` (`lib/collabSession.js`) encapsulates the Socket.IO connection, 30 ms update batching (`outbox`), exponential backoff retries (`[2000, 5000, 10000, 30000]` ms), generation counters to ignore stale callbacks across reconnects/resets, and anti-entropy sync.

### 3.3 Software Architect Perspective
ODE is a **stateless-application, shared-log, fenced-writer** distributed system:
- **Single Source of Truth**: MongoDB is the sole durable store (`Document`, `CollabUpdate`, `Version`, `Comment`, `User`, `Session`, `AuthNonce`).
- **Ephemeral Coordination**: Redis provides Socket.IO pub/sub (`@socket.io/redis-adapter`) and short-lived mutual exclusion leases (`SET ode:lock:<id> NX PX 15000`). Because Redis leases are *advisory* under GC pauses or failover, correctness is enforced in MongoDB via a monotonically increasing `Document.collabFence` token and a partial unique index `{ documentId, epoch, seq }` on `CollabUpdate`.
- **Fail-Closed Design**: If Redis is configured and unreachable, locks fail closed (`coordination.js`); if `NODE_ENV=production` lacks strong secrets or explicit origins, `production.js` refuses to boot; if `PDF_RENDERER_URL` is configured, HTML rendering happens in an isolated container with no network egress (`render` network `internal: true`).

### 3.4 Technical Interviewer Perspective
This codebase demonstrates deep mastery of:
- **CRDT vs OT**: Using Yjs CRDT for live multi-user text and `Y.RelativePosition` for comment anchors, while using Quill Delta `diff`/`transform` (OT) for three-way offline draft rebasing.
- **Split-Brain Prevention**: Why Redis Redlock/leases alone are insufficient (Kleppmann fencing tokens) and how `assertHolder` claim/commit writes prevent stale writers.
- **Security Depth**: Rotating refresh tokens with `prevHash` theft detection and 10 s multi-tab race grace, single-use OAuth nonces, CSP generation (`gen-csp.js`), and SSRF-hardened Chromium PDF rendering.

---

## 4. Feature-to-Code Mapping Table

| Feature | Frontend Entry | Backend Route / Socket | Core Service / Model |
|---|---|---|---|
| **Google Sign-In & Nonce** | `LoginPage.js`, `AuthContext.js` | `POST /auth/nonce`, `POST /auth/google` | `authRoutes.js`, `AuthNonce.js`, `User.js`, `sessions.js` |
| **Session Refresh & Logout** | `AuthContext.js`, `lib/api.js` | `POST /auth/refresh`, `POST /auth/logout` | `sessions.js`, `Session.js`, `middleware/auth.js`, `collaborationSocket.js` |
| **Document Library CRUD** | `DocumentsDashboard.js`, `hooks/useDocuments.js`, `App.js` (`NewDocument`) | `GET/POST /documents`, `GET/PUT/PATCH/DELETE /documents/:id`, `PUT /:id/star`, `POST /:id/duplicate` | `documentRoutes.js`, `Document.js`, `access.js`, `documentAccess.js` |
| **Real-Time Co-Editing** | `TextEditor.js`, `lib/collabSession.js`, `lib/yQuill.js` | Socket events: `join-document`, `yjs-sync`, `yjs-update`, `collab-resync` | `collaborationSocket.js`, `collabService.js`, `CollabUpdate.js`, `coordination.js`, `fencing.js` |
| **Presence & Live Cursors** | `TextEditor.js` (`quill-cursors`, `Avatar.js`) | Socket events: `user-typing`, `cursor-move`, `users-present`, `cursor-update`, `cursor-remove` | `collaborationSocket.js` (cluster-wide `io.in(id).fetchSockets()`) |
| **Sharing & Ownership Transfer** | `ShareModal.js` | `GET/POST /documents/:id/share`, `PATCH/DELETE /:id/share/:userId`, `POST /:id/transfer-ownership` | `shareRoutes.js`, `ownership.js`, `collaborationSocket.js` (`revalidateDocument`) |
| **Threaded & Anchored Comments** | `SidePanel.js`, `lib/commentAnchor.js`, `TextEditor.js` | `POST /comments`, `GET /comments/:documentId`, `POST /:id/reply`, `PATCH /:id/resolve`, `DELETE /:id` | `commentRoutes.js`, `Comment.js`, `collabService.js` (`resolveComments`, `findQuote`) |
| **Version History, Diff & Restore** | `HistoryPanel.js`, `VersionViewer.js`, `TextEditor.js` | `GET /versions`, `GET /versions/:n`, `GET /versions/:n/compare`, `POST /versions`, `POST /versions/:n/restore` | `versionRoutes.js`, `versionService.js`, `diffService.js`, `Version.js` |
| **Offline Draft Recovery** | `TextEditor.js`, `RecoveryDialog.js`, `lib/drafts.js` | N/A (client `localStorage` + `POST /versions` before stale recovery) | `drafts.js` (`hashContent`, `classifyDraft`, `rebaseDraft`) |
| **Find & Replace** | `FindReplaceBar.js`, `lib/rangeHighlight.js` | N/A (client-side Quill + CSS Custom Highlight API) | `rangeHighlight.js` (`CSS.highlights`, `inlineFormatAt`) |
| **Export (PDF / DOCX / MD)** | `TextEditor.js` (`exportAs`), `lib/api.js` (`downloadFile`) | `GET /export/:id/pdf`, `GET /export/:id/docx`, `GET /export/:id/markdown` | `exportRoutes.js`, `deltaConverters.js`, `pdfService.js`, `pdfRenderCore.js`, `renderer/server.js` |
| **Observability & Ops** | N/A | `GET /health`, `GET /ready`, `GET /metrics` | `server.js`, `utils/logger.js`, `utils/metrics.js` |

---

## Cross-References
- Next: [Chapter 01 — Requirements, Constraints & Design Principles](01-requirements-and-features.md)
- Source Lookup: [references/feature-to-code-map.md](references/feature-to-code-map.md)
