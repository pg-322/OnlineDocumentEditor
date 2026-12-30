# Chapter 16 — Comprehensive Glossary

## 1. Project-Specific Terminology

- **Collaboration Epoch (`restoreCount`)**: A monotonically increasing integer (`Document.restoreCount`, default `0`) tracking major timeline resets. Every `CollabUpdate`, `CollabSession`, and `Comment.anchor` carries its epoch; restoring an older version increments `restoreCount` so stale edits from an earlier timeline can never merge back in.
- **Materialized View (`Document.content`)**: A snapshot of `Y.Text` converted to Quill Delta JSON stored on the `Document` model, updated asynchronously (`COLLAB_MATERIALIZE_MS = 1000`) during typing and synchronously (`collab.flush()`) before REST reads/exports/restores.
- **Fencing Token (`Document.collabFence`)**: A monotonically increasing counter in MongoDB incremented on every distributed lock acquisition (`fencing.acquire()`). Every durable mutation checks `collabFence == mine` so a paused process whose Redis lease expired cannot corrupt newer state.
- **Claim & Commit (`assertHolder`)**: Two MongoDB checks bracketing a `CollabUpdate` insert (`collabService.js:276-278`): an advisory `w:1` claim before insert and a durable `w:"majority"` commit after insert.
- **Compaction (`compactLocked`)**: Merging all `CollabUpdate` rows of the current epoch into a single row using `Y.mergeUpdates()` every `COLLAB_COMPACT_EVERY` (`100`) updates or when the cluster room empties (`release`).
- **Room (`collabService.js` `rooms` Map)**: An in-memory server object `{ documentId, epoch, ydoc, ytext, rows, seq, dirty, userId, timer }` caching the active `Y.Doc` for a document. Always discarded (`discardRoom`) on persistence errors.
- **Three-Way Draft Rebase (`rebaseDraft`)**: Merging a stale local `localStorage` draft into newer server content via Quill Delta `base.diff(draft)` transformed against `base.diff(current)`.
- **Embed Index Space (`\uFFFC` / `EMBED`)**: Replacing non-string Quill inserts (like `{ image }`) with a single Unicode Object Replacement Character (`U+FFFC`) so JS string offsets match Quill and `Y.Text` index arithmetic.

## 2. Distributed Systems & Database Terminology

- **CRDT (Conflict-free Replicated Data Type)**: Data structures (here `yjs`) whose concurrent updates commute and associate mathematically, guaranteeing identical convergence without central locking (`CollabSession`, `collabService`).
- **State Vector**: A compact Yjs summary `{ clientID -> clock }` exchanged in `yjs-sync` so each side sends *only* missing operations.
- **Tombstone**: Metadata retained inside a CRDT for deleted characters so concurrent edits relative to those positions still resolve deterministically.
- **Write Concern `w: "majority"` & `journal: true`**: MongoDB setting (`db.js`) requiring a write to be persisted to the on-disk journal on a majority of replica-set voting members before returning success.
- **Read Concern `"majority"`**: MongoDB setting ensuring reads only see data majority-committed, preventing uncommitted reads from a soon-to-be-deposed primary.
- **Split-Brain**: Two backend instances both believing they own exclusive write rights to the same document simultaneously; prevented in ODE by `collabFence` + unique `{documentId, epoch, seq}`.
- **Redis Sentinel**: Quorum-based high-availability monitor (`deploy/ha/sentinel.sh`) that detects Redis primary failures and promotes a replica (`mymaster`).
- **Fail Closed**: Refusing requests explicitly (`503` / error ack) when a security check or coordination dependency (Redis/Mongo) is down, rather than degrading unsafely.

## 3. Security, Web & Browser Terminology

- **HttpOnly Cookie**: A cookie (`__Secure-ode_rt`) unreadable by `document.cookie` JavaScript, protecting the refresh secret from XSS exfiltration (`sessions.js`).
- **Refresh Token Rotation & Theft Detection**: Issuing a brand-new refresh secret on every `/auth/refresh` and storing `prevHash`. Replaying an already-rotated secret outside `REFRESH_GRACE_MS` (`10s`) triggers immediate session deletion (`sessions.js:59-61`).
- **CSRF (`X-ODE-CSRF: 1`)**: Custom header checked on `/auth/refresh` and `/auth/logout` forcing a CORS preflight that cross-origin HTML forms cannot forge (`sessions.js:72-77`).
- **CSP (Content Security Policy)**: HTTP header generated at frontend build time (`gen-csp.js`) and injected into PDF HTML (`pdfService.js`), restricting script, style, image, and network origins.
- **SSRF (Server-Side Request Forgery)**: An attack where untrusted document HTML tricks a server-side renderer into fetching internal endpoints; blocked in ODE by rewriting `http(s)` image URLs, disabling JS, intercepting requests, proxy blackholing, `unshare -n`, and `internal: true` Docker networks.
- **CSS Custom Highlight API (`CSS.highlights`)**: Browser API used by `rangeHighlight.js` to highlight Find & Replace matches and clicked comment spans without mutating DOM nodes or Quill state.

## 4. React & Node.js Terminology

- **`React.memo`**: Higher-order component wrapping `EditorToolbar.js` so React skips re-rendering Quill's externally mutated toolbar DOM.
- **`AsyncLocalStorage` (`node:async_hooks`)**: Node.js async context propagation used by `lockContext.js` to carry the active `{ fence, enforced }` token implicitly through `await` boundaries.
- **Token Bucket (`TokenBucket`)**: Rate-limiting algorithm (`utils/tokenBucket.js`) allowing short bursts up to `capacity` while bounding sustained rate to `refillPerSec`.
- **FNV-1a Hash**: Fast non-cryptographic 32-bit hash used in `drafts.js` (`hashContent`) to fingerprint canonicalized Quill Deltas.

---

## Cross-References
- Previous: [Chapter 15 — Architecture Decision Records (ADRs)](15-architecture-decisions.md)
- Next: [Chapter 17 — Progressive Learning Roadmap](17-learning-roadmap.md)
