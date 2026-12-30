# Chapter 10 — Performance & Optimization

This chapter documents the **implemented** performance optimizations found in the repository, their trade-offs, verification harnesses (`backend/load/`), and recommended future optimizations.

---

## 1. Implemented Optimizations Breakdown

| Optimization | Problem Solved | Implemented Solution & File | Trade-Off |
|---|---|---|---|
| **30 ms Client Outbox Batching** | Fast typing generates one Yjs update per keystroke, flooding WebSocket frames and Redis/Mongo locks. | `CollabSession._local()` pushes updates into `this.outbox` and coalesces them via `Y.mergeUpdates(this.outbox)` every `BATCH_MS = 30` ms (`collabSession.js:5,116-128`). | Adds up to 30 ms local buffering latency before transmission. |
| **1000 ms Lazy Server Materialization** | Converting `Y.Text.toDelta()`, computing stats/snippets, and updating `Document.content` on every keystroke batch saturates MongoDB. | `collabService.scheduleMaterialize()` debounces materialization to `COLLAB_MATERIALIZE_MS` (default `1000 ms`), while `flush()`/`flushFor()` materialize synchronously on reads (`collabService.js:32,149-158,332-365`). | `Document.content` lags up to 1 s behind `CollabUpdate` while editing; resolved transparently on REST reads. |
| **Scoped Dashboard Flush (`flushFor`)** | Flushing *all* active rooms on `GET /documents` cost $O(\text{all active rooms})$ locked writes (identified as B3 defect in `documentRoutes.js:40`). | `GET /documents` queries visible IDs first and calls `collab.flushFor(ids)` + `.select("-content")` (`documentRoutes.js:41-46`, `collabService.js:357-360`). | Dashboard queries still pay one lightweight ID query before flushing only the caller's locally active rooms. |
| **Log Compaction (`compactLocked`)** | Unbounded `CollabUpdate` rows slow `loadRoom()` and inflate MongoDB storage. | Every `COLLAB_COMPACT_EVERY` (`100`) updates or on `release(..., { clusterEmpty: true })`, `Y.mergeUpdates()` collapses rows into 1 (`collabService.js:161-184`). | Periodic compaction spike (1 `Y.mergeUpdates` + `deleteMany`) once per 100 updates. |
| **Light Auth Projection** | Unauthorized callers hitting `withDocumentAccess` could trigger `collab.flush` or load large `Document.content` payloads. | `documentAccess.js:16-18` queries `"owner collaborators"` first, only calling `collab.flush(id)` and loading full content if the caller has a role. | Authorized readers incur 2 small DB reads instead of 1 when a room needs flushing. |
| **In-Process Lock Queue (`local` Map)** | Multiple coroutines on the same backend instance polling Redis for the same `docId` waste Redis RTTs. | `coordination.js:110-122` serializes local callers in `local` Promise Map before contending on Redis `SET NX PX`. | None; strictly reduces Redis contention. |
| **Memoized Static Toolbar (`EditorToolbar`)** | React re-renders (selection/word-count/presence updates) would thrash Quill's complex DOM pickers. | `export default memo(EditorToolbar)` (`EditorToolbar.js:57`) with stable props (`toolbarRef`, `className`). | Toolbar markup cannot depend on dynamic React state. |
| **Throttled UI Computations** | Recomputing word counts, document outline, comment anchors, and localStorage drafts on every keystroke freezes typing on long docs. | Throttled/debounced timers in `TextEditor.js` & `SidePanel.js`: Draft save `400 ms`, Anchor resolution `250 ms`, Outline `250 ms`, Word count `200 ms`, Title save `600 ms`, Find/Replace `150 ms`. | Minor UI indicator lag (150–600 ms) during continuous typing. |
| **Size Guards on Hashing & Diffing** | Hashing or diffing multi-megabyte documents blocks the JS thread. | `TextEditor.js:59-60` skips content hashing above `500,000` chars (`MAX_HASH_LENGTH`) and baseContent cloning above `200,000` chars; `diffService.js:4-5` caps diffs at `2,000,000` chars and `4000 ms`. | Very large documents omit 3-way draft base merge and return `413` on diff. |
| **CSS Custom Highlight API** | Highlighting search matches or comment flashes by inserting/removing Quill `<span class="ql-highlight">` attributes pollutes Yjs history and triggers DOM layout thrashing. | `rangeHighlight.js:44-53` uses `CSS.highlights.set(...)` (`::highlight`) which paints zero-mutation ranges directly in the browser compositor. | Gracefully degrades (no highlight, selection fallback) on browsers without `CSS.highlights`. |
| **Bounded PDF Export Queue** | Launching unlimited headless Chromium processes crashes the host with OOM. | `pdfRenderCore.js:29-44` bounds concurrent Chrome launches via `PDF_CONCURRENCY` (`2`), `PDF_QUEUE` (`6`), and `PDF_TIMEOUT_MS` (`30000 ms`), returning `code: "BUSY"` (`503` + `Retry-After: 5`). | Concurrent bursts beyond 8 queued exports receive `503` retryable errors. |
| **Nginx Static Caching & Keepalive** | Repeated static asset downloads and TCP handshakes slow page loads and backend proxying. | `frontend/nginx.conf` caches `/static/` for `1y` (`immutable`) while keeping `/index.html` `no-cache`; `nginx-lb.conf` maintains `keepalive 32` to backends. | Requires cache-busting filenames (handled by CRA Webpack hashes). |

---

## 2. Load Testing & Performance Verification Infrastructure (`backend/load/`)

**Verified Implementation Fact**: The `backend/load/` directory contains a full multi-process benchmark harness (`lib.js` boots 3 backends + 3 Redis/Sentinels + 3-member Mongo replica set with rate limits raised and records `config.limitsRaised`):
- `loadtest.js`: Measures socket edit ack latency (`p50`, `p95`, `p99`, `max`), cross-backend sync delay, REST latency, CPU%, RSS MB, FDs, Redis memory/clients, MongoDB connections, and **load-generator event-loop lag** (`genLagMs`) so test-runner saturation cannot masquerade as server latency.
- `eld-hook.js`: Measures event-loop delay (`monitorEventLoopDelay` / histogram) inside backend processes.
- `progressive.sh` & `summarize.js`: Runs progressive concurrency steps.
- `soak.js` & `soaksummary.js`: Long-running soak testing for memory/FD leak detection.
- `sessionOverhead.js` & `resyncOverhead.js`: Quantifies Phase 6 session verification and post-failover resync costs.

---

## 3. Recommended Future Optimizations (Not Yet Implemented)

1. **External Object Storage for Images**: Move pasted images (`TextEditor.js:289-309`) from 2.5 MB inline base64 Data URIs inside `CollabUpdate` / `Document.content` to signed object-storage URLs (S3/GCS) to shrink Yjs room RAM, MongoDB BSON size, and WebSocket payloads.
2. **Code Splitting (`React.lazy`)**: Lazy-load `TextEditor` (which bundles `quill`, `quill-cursors`, and `yjs`) separately from `DocumentsDashboard` and `LoginPage` so initial login/dashboard bundle size drops significantly.
3. **Web Worker Offloading**: Move FNV-1a content hashing (`drafts.js`) or large Delta diffing off the main thread if document sizes grow past 500k characters.
4. **Centralized Metrics Aggregation**: Export `/metrics` Prometheus scrapes into Prometheus/Grafana rather than querying individual backend instances.

---

## Cross-References
- Previous: [Chapter 09 — State Management & Internal Data Structures](09-state-management.md)
- Next: [Chapter 11 — Testing & Quality Engineering](11-testing-and-quality.md)
