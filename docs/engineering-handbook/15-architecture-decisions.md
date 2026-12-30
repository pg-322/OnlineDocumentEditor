# Chapter 15 — Architecture Decision Records (ADRs)

Each ADR below documents an architectural decision **verified directly in the codebase**. Where historical rationale is not recorded in comments, it is labeled as an **Engineering Assessment**.

---

## ADR-001: Yjs CRDT (`Y.Text`) Paired with Quill 2 Deltas
- **Context**: Multiple users edit rich-text documents concurrently and offline, requiring deterministic convergence.
- **Chosen Approach**: Store live state as `Y.Doc` (`ydoc.getText("content")`) on client (`yjs@^13.6.33`) and server (`yjs@^13.6.29`), bridged to Quill 2 via `yQuill.js`.
- **Alternatives**: Centralized Operational Transformation (ShareDB), ProseMirror + `y-prosemirror`, last-write-wins JSON saves.
- **Advantages**: Zero-conflict offline merging; `Y.Text` natively speaks Quill Delta (53-line `yQuill.js`); idempotent updates simplify retries and compaction.
- **Disadvantages**: Deleted character tombstones grow `Y.Doc` size within an epoch; mitigated via `compactLocked()` and `restoreCount` epochs.
- **Consequences**: All rich-text features must map cleanly to Quill Delta `{ ops: [...] }`.

## ADR-002: Append-Only `CollabUpdate` Log + Lazy Materialized `Document.content`
- **Context**: Rebuilding or rewriting the entire `Document.content` JSON on every keystroke does not scale and loses concurrent edits.
- **Chosen Approach**: Persist binary Yjs updates in `CollabUpdate` before ack/relay; lazily materialize `Document.content` every `1000 ms` and synchronously (`flush`) before REST reads/exports/restores (`collabService.js`).
- **Alternatives**: Write full `Document.content` on every edit; keep edits only in Redis/RAM and flush periodically.
- **Advantages**: Small fast majority writes on every edit batch; zero data loss on process `SIGKILL`; fast dashboard queries (`select("-content")`).
- **Disadvantages**: Extra read complexity (`flushInner` checks `CollabUpdate` head `seq > collabMaterializedSeq`).

## ADR-003: Advisory Redis Leases + Durable MongoDB Fencing (`collabFence` + Unique `seq`)
- **Context** (`coordination.js`, `fencing.js`, `B2_VERIFICATION.md`): A single-node or Sentinel Redis lease can be lost on failover or outlived by a paused Node process.
- **Chosen Approach**: 3-layer coordination: (1) local Promise queue, (2) Redis `SET NX PX` lease (fail-closed on Redis outage), (3) MongoDB `$inc collabFence` (`w: "majority"`) carried via `AsyncLocalStorage` (`lockContext.js`) + `assertHolder` claim/commit + unique partial index `{ documentId, epoch, seq }`.
- **Alternatives**: Redis Redlock alone; MongoDB-only distributed locks.
- **Advantages**: Survives process freezes, clock skew, and Redis failovers without split-brain log corruption.
- **Disadvantages**: Requires extra MongoDB round-trips (`acquire`, `assertHolder` claim/commit) per locked batch.

## ADR-004: Explicit `w: "majority"`, `journal: true`, `readConcern: "majority"`
- **Context** (`config/db.js:3-12`): Cluster defaults can be weakened (`w: 1`) or return uncommitted reads from a deposed primary.
- **Chosen Approach**: Hardcode majority write/read concern and journaling in `connectionOptions()`.
- **Consequences**: When a replica set loses majority (e.g., 1 of 3 members left), durable writes fail explicitly rather than risking silent rollback on election.

## ADR-005: Collaboration Epochs (`restoreCount`) for Document Restores
- **Context** (`CollabUpdate.js`, `versionRoutes.js`, `collabSession.js`): Restoring an older version cannot simply apply a CRDT update if offline clients hold old-epoch edits that would resurrect deleted text or corrupt state.
- **Chosen Approach**: `Document.restoreCount` acts as an epoch counter. Restores atomically increment `restoreCount`, drop `< newEpoch` `CollabUpdate` rows, broadcast `document-restored`, and clients destroy/recreate a fresh `Y.Doc`.
- **Advantages**: Clean timeline isolation; stale clients receive `code: "stale"` and stash unsaved edits as local drafts.
- **Disadvantages**: Active clients experience a brief reset + resync; comments require quote-based re-anchoring across epochs (`findQuote`).

## ADR-006: In-Memory Access JWT + Rotating `HttpOnly` Refresh Cookie
- **Context** (`AuthContext.js`, `sessions.js`): Pre-Phase-6 stored 7-day JWTs in `localStorage`, exposing credentials to XSS and preventing instant server-side revocation.
- **Chosen Approach**: 15-minute access JWT held only in JS module variable `liveToken`; refresh secret stored in `HttpOnly`, `Path=/auth`, `SameSite=Lax` cookie rotated atomically with `prevHash` theft detection and 10 s `REFRESH_GRACE_MS` multi-tab grace; CSRF header `X-ODE-CSRF: 1` + `Origin` check.
- **Alternatives**: Long-lived `localStorage` JWT; server-side cookie for every API request (would require CSRF tokens on all routes + WebSocket cookie forwarding).

## ADR-007: Isolated Chromium PDF Renderer Container (`ode-renderer`)
- **Context** (`pdfService.js`, `pdfRenderCore.js`, `renderer/server.js`, `docker-compose.yml`): Rendering user-authored HTML in Chromium inside the API container exposes Mongo/Redis secrets and network access to potential Chromium/SSRF vulnerabilities.
- **Chosen Approach**: Strip `puppeteer-core`/Chromium from production backend image; delegate HTML-to-PDF rendering over `render-proxy` to `ode-renderer` on an `internal: true`, `gateway_mode_ipv4=isolated` network with read-only rootfs, `cap_drop: ALL`, JS disabled, `data:`-only interception, and optional `unshare -n` netns.
- **Disadvantages**: Adds 2 containers (`render-proxy`, `renderer`) to the Compose topology.

## ADR-008: WebSocket-Only Socket.IO Transport (No HTTP Long-Polling)
- **Context** (`TextEditor.js:394`, `deploy/nginx-lb.conf:5`): Long-polling requires sticky sessions (`ip_hash`) at the load balancer.
- **Chosen Approach**: Client configures `transports: ["websocket"]`, allowing Nginx to use plain round-robin load balancing across `backend1`/`backend2`.
- **Potential Future Reconsideration**: Enterprise networks with restrictive HTTP proxies blocking WebSocket upgrades might require enabling polling + sticky sessions.

## ADR-009: `Y.RelativePosition` Comment Anchors with `U+FFFC` Embed Alignment
- **Context** (`commentAnchor.js`, `collabService.js:446-468`): Integer offsets break under concurrent editing, and `ytext.toString()` ignores image embeds (which occupy 1 index in Quill and `Y.Text`).
- **Chosen Approach**: Encode `Y.RelativePosition` (`start` assoc `0`, `end` assoc `-1`) and compute `indexText` mapping non-string embeds to `\uFFFC`.
- **Engineering Assessment**: Eliminates off-by-N comment drift after images and keeps anchors pinned across arbitrary concurrent edits.

## ADR-010: Fail-Closed Security & Configuration Guards
- **Context**: Silent fallbacks (to unlocked mode when Redis dies, to `editor` role on unknown invite roles, to weak secrets in prod, or to `403` leaking doc existence) cause catastrophic security/integrity bugs.
- **Chosen Approach**: Fail closed on `productionProblems()`, Redis unavailability, missing `lockContext`, unknown roles (`400`), and unauthorized document IDs (`404`).

---

## Cross-References
- Previous: [Chapter 14 — Feature Modification Cookbook](14-feature-modification-guide.md)
- Next: [Chapter 16 — Glossary](16-glossary.md)
