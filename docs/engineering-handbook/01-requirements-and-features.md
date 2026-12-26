# Chapter 01 — Requirements, Constraints & Design Principles

## 1. Functional Requirements (Verified Against Source)

| ID | Category | Requirement | Implementation Reference |
|---|---|---|---|
| **FR-01** | Authentication | Users authenticate via Google Identity Services ID tokens verified server-side with audience check and optional/required single-use nonce. | `backend/src/routes/authRoutes.js`, `AuthNonce.js` |
| **FR-02** | Session Lifecycle | Access tokens expire quickly (default 900 s / 15 min) in memory; refresh occurs via rotating `HttpOnly` cookie with CSRF header protection and theft revocation. | `backend/src/services/sessions.js`, `frontend/src/AuthContext.js` |
| **FR-03** | Document Library | Authenticated users list owned and shared documents (excluding full `content` body), create, rename (owner only), star per-user, duplicate (private copy), and delete (owner only, cascading versions/comments/collab log). | `backend/src/routes/documentRoutes.js`, `frontend/src/DocumentsDashboard.js` |
| **FR-04** | Role-Based Access Control | Four strict roles: `owner`, `editor`, `commenter`, `viewer`. Non-members receive HTTP `404` (never `403` to avoid leaking document existence). | `backend/src/services/access.js`, `backend/src/middleware/documentAccess.js` |
| **FR-05** | Ownership Transfer | Owners can atomically transfer ownership to another user; previous owner becomes an `editor`. | `backend/src/services/ownership.js`, `backend/src/routes/shareRoutes.js` |
| **FR-06** | Live Collaboration | Multiple editors edit concurrently via Yjs binary CRDT updates over Socket.IO, seeing live presence avatars, typing indicators, and remote cursors. | `frontend/src/lib/collabSession.js`, `backend/src/sockets/collaborationSocket.js` |
| **FR-07** | Durable Persistence | Every accepted Yjs update is persisted to `CollabUpdate` with majority write concern before acknowledgement or broadcast; materialized lazily to `Document.content`. | `backend/src/services/collabService.js`, `backend/src/config/db.js` |
| **FR-08** | Version History & Restore | Immutable snapshots (`auto`, `checkpoint`, `restore`) with unique `versionNumber` per document, word-level diffs, and epoch-incrementing restores that reset active editing sessions. | `backend/src/routes/versionRoutes.js`, `backend/src/services/versionService.js`, `diffService.js` |
| **FR-09** | Threaded Comments | Commenters/editors/owners create comments anchored via Yjs `RelativePosition`, reply, resolve/re-open, and delete (author or owner only). | `backend/src/routes/commentRoutes.js`, `frontend/src/lib/commentAnchor.js` |
| **FR-10** | Offline Draft Safety | Unsaved client edits are backed up to `localStorage` and classified (`identical`, `recover`, `stale`) on reopen with 3-way OT merge when possible. | `frontend/src/lib/drafts.js`, `frontend/src/components/RecoveryDialog.js` |
| **FR-11** | Rich Editing & Search | Quill 2 formatting toolbar, image embeds (<= 2.5 MB data URIs), outline sidebar, find & replace with CSS Custom Highlight API, page/flow layout toggle. | `frontend/src/TextEditor.js`, `FindReplaceBar.js`, `rangeHighlight.js` |
| **FR-12** | Multi-Format Export | Export readable documents to PDF (Chromium), Word (`.docx`), and Markdown (`.md`) after flushing pending collaborative edits. | `backend/src/routes/exportRoutes.js`, `deltaConverters.js`, `pdfService.js` |

---

## 2. Non-Functional Requirements

| Quality Attribute | Target / Implemented Behavior | Evidence |
|---|---|---|
| **Durability** | Zero loss of acknowledged edits across primary stepdown, primary `SIGKILL`, Redis failover, or backend `SIGKILL`. | `db.js` (`w:"majority"`, `journal:true`, `readConcernLevel:"majority"`), `fencing.js`, `RUNBOOKS.md` |
| **Availability & Fail-Closed Safety** | Readiness endpoint `/ready` reports `503` if MongoDB or Redis (when configured) is down or shutting down. Coordination outages fail closed rather than allowing split-brain writes. | `server.js:101-113`, `coordination.js:110-122` |
| **Horizontal Scalability** | Stateless backend replicas behind Nginx round-robin LB using WebSocket-only transport, Redis adapter pub/sub, and distributed per-document locks. | `deploy/nginx-lb.conf`, `docker-compose.yml` |
| **Security & Isolation** | Helmet headers, strict CORS allowlist, per-route & per-socket TokenBucket rate limiting, `TRUST_PROXY` resolution, strict SPA CSP (`gen-csp.js`), and network-isolated Chromium PDF container. | `server.js`, `frontend/scripts/gen-csp.js`, `renderer/Dockerfile`, `pdfRenderCore.js` |
| **Observability** | Structured JSON-lines logs with sensitive-key scrubbing (`logger.js`), JSON and Prometheus `/metrics` endpoints (`metrics.js`). | `backend/src/utils/logger.js`, `metrics.js` |
| **Bounded Resource Usage** | 1 MB HTTP JSON limit, 10 MB socket frame limit, 8 MB Yjs update limit, 2 MB diff char limit / 4 s timeout, PDF concurrency queue (`MAX=2, QUEUE=6, TIMEOUT=30s`), 20-draft localStorage cap. | `server.js`, `collabService.js`, `diffService.js`, `pdfRenderCore.js`, `drafts.js` |

---

## 3. System Constraints & Current Limitations

**Verified Implementation Fact** (`FINAL_PRODUCT_AUDIT.md`, `RUNBOOKS.md`, source inspection):
1. **No Team / Workspace Hierarchy**: Collaboration is strictly per-document by invited user email. Users must have signed in at least once so a `User` record exists (`shareRoutes.js:69-72`, `ShareModal.js:144`).
2. **Embedded Images as Data URIs**: Images are read via `FileReader.readAsDataURL` up to 2.5 MB (`TextEditor.js:57,300-306`) and embedded inside Quill Deltas / Yjs updates rather than uploaded to object storage (S3/GCS).
3. **Single-Region / At-Most-Once Redis Pub/Sub**: If a backend's Redis subscriber disconnects temporarily, relays published during that gap are not replayed by Redis; ODE compensates via `collab-resync` on subscriber `'ready'`, Yjs pending-struct gap detection, and 30 s anti-entropy sync (`collabSession.js:45-72`).
4. **In-Process Metrics**: `/metrics` stores counters/gauges per backend instance in memory (`metrics.js`) and must be scraped per-instance internally (`nginx-lb.conf` blocks public `/metrics` with `404`).
5. **External Verification Status**: As recorded in `FINAL_PRODUCT_AUDIT.md`, real Google OAuth consent screen flows, shipped Docker images on a registry-enabled host, real iptables partitions, TLS termination, and Trivy scans remain unverified inside the offline sandbox.

---

## 4. Core Engineering Challenges & Design Principles

### Design Principles Derived from the Codebase
1. **Acknowledge Only After Durable Commit**: Neither HTTP nor Socket.IO handlers ever optimistically confirm a write before MongoDB majority persistence succeeds.
2. **Memory Never Runs Ahead of the Database**: On any persistence or fencing failure, `collabService.discardRoom(documentId)` drops the in-memory `Y.Doc` immediately so the next operation rebuilds strictly from MongoDB (`collabService.js:257,280,316`).
3. **Never Trust Advisory Locks Alone**: Redis leases prevent lock contention in the common case, while MongoDB `collabFence` + partial unique `(documentId, epoch, seq)` index guarantee correctness even if a lease expires mid-GC-pause (`fencing.js`).
4. **Fail Closed on Security & Coordination**: Missing `JWT_SECRET`, wildcard `CLIENT_ORIGIN`, `GOOGLE_NONCE=off` in production, unreachable Redis when configured, or missing `AsyncLocalStorage` lock context (`lockContext.isEnforcing()`) all refuse execution explicitly.
5. **Preserve Resource Existence Privacy**: Strangers without document access receive `404 Document not found` across document, version, and comment routes (`withDocumentAccess`, `forComment`).
6. **Immutable History & Monotonic Epochs**: Versions are never edited or deleted (except when the parent document is deleted); restores increment `restoreCount` so old collaboration logs and stale clients cannot corrupt the restored timeline.

---

## Cross-References
- Previous: [Chapter 00 — Project Overview & Fundamentals](00-project-overview.md)
- Next: [Chapter 02 — Complete Technology Stack Analysis](02-technology-stack.md)
