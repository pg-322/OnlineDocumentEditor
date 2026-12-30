# Chapter 09 — State Management & Internal Data Structures

## 1. CollabSession Client State Machine

![CollabSession Client State Machine](diagrams/rendered/11-state-machine.png)

*Source: [diagrams/mermaid/11-state-machine.mmd](diagrams/mermaid/11-state-machine.mmd)*

---

## 2. State Ownership Matrix

### 2.1 Frontend State Ownership

| State / Ref | Owner | Values / Type | Who Reads It | Who Updates It | Persistence |
|---|---|---|---|---|---|
| `liveToken` | `lib/api.js` | JWT string \| `null` | `apiOnce`, `downloadFile`, `TextEditor` Socket `auth` | `AuthContext.apply()`, `logout()` | **RAM only** (cleared on tab close) |
| `user`, `token`, `loading` | `AuthContext.js` | User object, JWT gate, boolean | `PrivateRoute`, `AppSidebar`, `LoginPage`, `TextEditor`, `useDocuments` | `apply()`, `logout()`, `refresh()` | React state |
| `documents` | `hooks/useDocuments.js` | Array of document summaries (no `content`) | `DocumentsDashboard`, `AppSidebar` | `load()`, `remove()`, `rename()`, `setStar()`, `duplicate()` | React state |
| `phase`, `role`, `title` | `TextEditor.js` | `"loading"\|"ready"\|"error"`, role enum, string | `TextEditor` UI, `EditorStatus`, `ShareModal` | Document fetch `useEffect`, `onRole`, `role-changed`, `onChange` | React state (`title` synced to DB) |
| `conn`, `saveState`, `saveError` | `TextEditor.js` | `"connecting"\|"online"\|"offline"`, `"saved"\|"dirty"\|"saving"\|"error"` | `EditorStatus`, offline banner | Socket events + `CollabSession` `onState` | React state |
| `ydoc`, `epoch`, `synced`, `inflight`, `outbox`, `needsPush`, `generation` | `CollabSession` (`lib/collabSession.js`) | `Y.Doc`, integer, booleans, `Uint8Array[]` | `TextEditor`, `yQuill`, `commentAnchor` | `start()`, `sync()`, `_local()`, `_send()`, `disconnected()`, `reset()` | JS heap (`ydoc` rebuilt on `reset`/`destroy`) |
| `ode_draft_v1:<id>` | `lib/drafts.js` | `{ content, baseUpdatedAt, baseHash, baseContent, epoch, savedAt }` | `TextEditor` on open (`classifyDraft`) | `writeDraftNow()`, `finalFlushRef`, `handleEpochChange` | `window.localStorage` (max 20, 30 days) |
| `ode_view`, `ode_sort`, `ode_layout`, `ode_page`, `ode_sidebar` | `DocumentsDashboard.js`, `TextEditor.js` | UI preferences | Dashboard / Editor chrome | User toggle effects | `window.localStorage` |

### 2.2 Backend State Ownership

| State | Owner | Scope | Lifetime | Authority / Durability |
|---|---|---|---|---|
| `rooms` Map (`documentId -> room`) | `collabService.js` | Per-backend process | While active editors exist or until `discardRoom`/`release` | **Ephemeral cache** of MongoDB `CollabUpdate` log |
| `local` Promise Map & `held` Lease Map | `coordination.js` | Per-backend process | Duration of `withLock` call | Ephemeral queue + active lease tracking for shutdown cleanup |
| `als` (`AsyncLocalStorage`) | `lockContext.js` | Per-async call chain | Duration of `withLock` callback | Carries `{ fence, lost, enforced }` implicitly to `fencing.js` |
| `ode:lock:<docId>` | Redis (`coordination.js`) | Cluster-wide | `LOCK_TTL_MS` (15 s, renewed every 5 s) | Advisory mutual exclusion (ephemeral; rebuilt safely after failover) |
| `buckets` / `connectBuckets` | `collaborationSocket.js` | Per-backend process | Socket lifetime / LRU 5000 | Per-socket & per-IP rate limiting |
| `counters`, `gauges`, `hist` | `utils/metrics.js` | Per-backend process | Process uptime | In-memory operational telemetry |
| `User`, `Session`, `AuthNonce`, `Document`, `CollabUpdate`, `Version`, `Comment` | MongoDB (`models/*.js`) | Cluster-wide | Durable (`Session`: 7d/30d TTL; `AuthNonce`: 600s TTL) | **Sole durable source of truth** (`w:"majority"`, `journal:true`) |

---

## 3. MongoDB Data Schemas & Key Data Structures

### 3.1 `Document` (`backend/src/models/Document.js`)
```js
{
  _id: ObjectId,
  title: String,                 // default "Untitled Document"
  content: { ops: Array },       // Materialised view of Y.Text (Quill Delta)
  owner: ObjectId,               // ref: "User"
  collaborators: [{ userId: ObjectId /* ref: "User" */, role: "viewer"|"editor"|"commenter" }],
  version: Number,               // Atomic counter; next versionNumber = version - 1
  restoreCount: Number,          // Collaboration epoch (0, 1, 2, ...)
  collabMaterializedSeq: Number, // Highest CollabUpdate.seq already reflected in content
  collabFence: Number,           // Monotonic durable fencing token incremented on lock acquire
  collabHeadSeq: Number,         // Advisory highest claimed seq under current fence
  starredBy: [ObjectId],         // Filtered per-user in documentRoutes.clientView()
  snippet: String,               // 160-char plain-text preview for dashboard
  wordCount: Number,             // Denormalized word count
  createdAt: Date, updatedAt: Date
}
```

### 3.2 `CollabUpdate` (`backend/src/models/CollabUpdate.js`)
- Fields: `{ documentId, epoch, update: Buffer, seq: Number, createdAt }`.
- Schema write concern: `{ w: "majority" }`.
- Indexes:
  1. `{ documentId: 1, epoch: 1, _id: 1 }`
  2. `{ documentId: 1, epoch: 1, seq: 1 }` (`unique: true`, `partialFilterExpression: { seq: { $type: "number" } }`).

### 3.3 `Version` (`backend/src/models/Version.js`)
- All fields marked `immutable: true` (except `originalVersionNumber` set only by `migrate-version-index.js` when renumbering legacy duplicates).
- Fields: `{ documentId, content, editedBy, versionNumber, kind: "auto"|"checkpoint"|"restore", name, restoredFrom, originalVersionNumber, wordCount, charCount, createdAt }`.
- Unique index: `{ documentId: 1, versionNumber: 1 }`.

### 3.4 `Comment` (`backend/src/models/Comment.js`)
- Fields: `{ documentId, userId, text, position: { index, length }, anchor: { start, end, epoch }, quote, resolved, resolvedBy, resolvedAt, replies: [{ userId /* ref:"User" */, text, createdAt }], createdAt, updatedAt }`.

### 3.5 `Session` (`backend/src/models/Session.js`) & `AuthNonce` (`AuthNonce.js`)
- `Session`: `{ _id: sid, userId, refreshHash, prevHash, createdAt, rotatedAt, expiresAt (TTL 0), absoluteExpiresAt, ua }`.
- `AuthNonce`: `{ _id: sha256(nonce), createdAt (TTL 600s) }`.

---

## 4. State Consistency Invariants

1. **Epoch Invariant**: Every `CollabUpdate` row, `CollabSession` instance, and `Comment.anchor` carries `epoch` (`Document.restoreCount`). Updates or anchors from an older epoch are never merged into a newer epoch.
2. **Materialization Invariant**: `Document.collabMaterializedSeq <= max(CollabUpdate.seq)`. Whenever any REST endpoint reads document content (`GET /documents/:id`, `duplicate`, `versions`, `export`), `withDocumentAccess` or `flushFor` runs `collab.flush()` first so `Document.content` is never stale relative to acknowledged socket edits.
3. **Room-vs-DB Invariant**: On any failure while writing to `CollabUpdate` or verifying `assertHolder`, `discardRoom(documentId)` immediately deletes the in-memory room so memory never diverges ahead of MongoDB.

---

## Cross-References
- Previous: [Chapter 08 — Data Flow & Execution Pipelines](08-data-flow.md)
- Next: [Chapter 10 — Performance & Optimization](10-performance.md)
