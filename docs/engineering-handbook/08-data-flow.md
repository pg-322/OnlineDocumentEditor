# Chapter 08 — Data Flow & Execution Pipelines

This chapter traces the exact step-by-step execution paths across frontend and backend for every major workflow in the application.

---

## 1. Pipeline 1: Live Collaborative Edit (Keystroke to Peer Screen)

![Live Collaborative Edit & Yjs Persistence Pipeline](diagrams/rendered/06-realtime-collab-pipeline.png)

*Source: [diagrams/mermaid/06-realtime-collab-pipeline.mmd](diagrams/mermaid/06-realtime-collab-pipeline.mmd)*

1. **User Action**: Editor types a character in Quill 2.
2. **Quill → Yjs (`frontend/src/lib/yQuill.js:22-25`)**: Quill fires `text-change(delta, old, "user")`. `onQuill` checks `!applying && source !== "silent"` and executes `ydoc.transact(() => ytext.applyDelta(delta.ops), BINDING)`. Also `TextEditor.js:528-531` emits `user-typing`.
3. **Outbox Batching (`frontend/src/lib/collabSession.js:98-128`)**: `ydoc.on("update")` sees `origin !== REMOTE`, triggers `_local(update)`: pushes update to `this.outbox`, calls `_state("dirty")` (which triggers throttled 400 ms `saveDraft` in `TextEditor.js`), and starts a `30 ms` (`BATCH_MS`) timer.
4. **Transmission (`_flushOutbox` → `_send`)**: Merges queued updates via `Y.mergeUpdates(this.outbox)`, increments `this.inflight`, sets `saveState = "saving"`, and emits `socket.timeout(10000).emit("yjs-update", { documentId, epoch, update }, ack)`.
5. **Server Gatekeeping (`backend/src/sockets/collaborationSocket.js:326-354`)**:
   - Checks `documentId === socket.data.documentId`.
   - Consumes from `bucketsFor(socket).update.take()` (200 burst, 60/sec).
   - Queries fresh permissions via `getDocumentAccess(documentId, socket.data.userId)` (re-checked on *every single edit*). Updates `role-changed` or calls `revoke()` if removed; rejects viewers/commenters with `forbidden`.
6. **Locked Persistence (`backend/src/services/collabService.js:235-326`)**:
   - `withLock` acquires local queue → Redis `SET NX PX` lease → `fencing.acquire()` (`$inc collabFence`).
   - `loadRoom()` rebuilds or catches up `room.ydoc` from `CollabUpdate` rows.
   - Verifies `epoch === room.epoch`.
   - Applies client bytes via `Y.applyUpdate(room.ydoc, buf, "remote")`. If unchanged and no pending structs, verifies `assertHolder` and returns `{ ok: true, relay: false, duplicate: true }`.
   - Runs `assertHolder("append-claim")` → `CollabUpdate.create({ documentId, epoch, seq, update })` → `assertHolder("append-commit", w:"majority")`.
   - Increments `room.seq` and `room.rows`, schedules `materialize` (`1000 ms`), and runs `compactLocked` if `room.rows >= 100`.
7. **Ack & Cluster Relay**:
   - Server sends `{ ok: true }` ack to sender (`CollabSession` calls `_maybeIdle()` → `markAcked()` → clears `localStorage` draft!).
   - Server emits `socket.to(documentId).emit("yjs-update", { documentId, epoch, update })` across `@socket.io/redis-adapter` to all peers on all backend instances.
   - Peers' `CollabSession._onRemote` calls `applyRemote(this.ydoc, update)` (`origin = REMOTE`) → `yQuill.onY` applies `quill.updateContents({ ops: event.delta }, "api")` without echoing back.

---

## 2. Pipeline 2: Offline Editing, Reconnect Sync & Draft Recovery

![Offline Editing, Reconnect Sync & Draft Recovery](diagrams/rendered/08-offline-sync-and-recovery.png)

*Source: [diagrams/mermaid/08-offline-sync-and-recovery.mmd](diagrams/mermaid/08-offline-sync-and-recovery.mmd)*

- **Scenario A (Tab Stays Open Across Disconnect)**:
  1. `socket.on("disconnect")` calls `session.disconnected()` (`synced = false`, increments `generation`, flags `needsPush = true` if `inflight > 0 || outbox.length > 0`).
  2. Quill remains editable (`TextEditor.js:481`). Local edits accumulate in `session.ydoc` and persist every 400 ms to `localStorage` (`ode_draft_v1:<id>`).
  3. On reconnect, `socket.on("connect")` → `session.start()` → `join-document` → `sync()`.
  4. `sync()` exchanges state vectors with `collabService.sync()`: applies server delta to local `ydoc`, then computes `Y.encodeStateAsUpdate(this.ydoc, serverStateVector)` and pushes any offline edits via `_send(missing)`. Once acked, `markAcked()` clears the `localStorage` draft.
- **Scenario B (Tab Closed / Crashed Before Sync)**:
  1. Reopening `/documents/:id` loads `GET /documents/:id` (note: `withDocumentAccess` calls `collab.flush(id)` first so `doc.content` includes all committed `CollabUpdate` rows).
  2. `classifyDraft(found, serverDoc)` compares content, `epoch`, and `baseHash`:
     - `identical`: clears draft silently.
     - `recover`: server hasn't changed; `recoverDraft()` computes `current.diff(draft)` and applies via `q.updateContents(change, "user")`.
     - `stale` (`newer-server`): automatically creates a safety checkpoint (`POST /documents/:id/versions`) of current server content, then computes `rebaseDraft(Delta, baseOps, draftOps, currentOps)` (3-way OT transform) and applies the rebased diff!

---

## 3. Pipeline 3: Authentication, Session Refresh & Logout

![Phase 6 HttpOnly Refresh Rotation & Theft Detection](diagrams/rendered/12-session-security-flow.png)

*Source: [diagrams/mermaid/12-session-security-flow.mmd](diagrams/mermaid/12-session-security-flow.mmd)*

1. **Sign-In**: `LoginPage` fetches `POST /auth/nonce` → Google GIS returns `credential` → `POST /auth/google` verifies Google signature + `audience` + consumes `AuthNonce` atomically → upserts `User` → `sessions.create()` inserts `Session` with `sha256(secret)` and sets `Set-Cookie: __Secure-ode_rt=<sid>.<secret>; Path=/auth; HttpOnly; SameSite=Lax`, returning a 15-minute access JWT kept solely in JS RAM (`liveToken`).
2. **Proactive & Reactive Refresh**: Every 12 minutes (`AuthContext.js:32-33`) or on any HTTP `401` (`api.js:42`), `AuthContext.refresh()` runs under `navigator.locks("ode-refresh")` sending `POST /auth/refresh` with `credentials: "include"` and `X-ODE-CSRF: "1"`.
3. **Global Logout**: `signOut()` calls `POST /auth/logout` (`keepalive: true`), which clears the cookie, increments `User.tokenVersion`, deletes all `Session` rows for that user, and calls `io.endUserSessions(userId)` across all backend instances to emit `"session-ended"` and disconnect every live WebSocket.

---

## 4. Pipeline 4: Version Checkpoint, Diff Comparison & Epoch-Bumping Restore

![Version Restore & Collaboration Epoch Transition Sequence](diagrams/rendered/10-version-restore-epoch-flow.png)

*Source: [diagrams/mermaid/10-version-restore-epoch-flow.mmd](diagrams/mermaid/10-version-restore-epoch-flow.mmd)*

1. **Checkpoint (`POST /documents/:id/versions`)**: Under `withLock`, flushes pending collab edits (`flushLocked`), verifies fencing token (`assertHolder(..., { durable: false })`), and calls `createVersion` (`Document.findByIdAndUpdate($inc: { version: 1 })` → `Version.create` with `versionNumber = doc.version - 1`).
2. **Compare (`GET /documents/:id/versions/:n/compare?to=current|m`)**: Flushes live edits via `withDocumentAccess("read")`, loads source/target Deltas, runs `diffDeltas()` (`diffWordsWithSpace`), returns segments + word stats.
3. **Restore (`POST /documents/:id/versions/:n/restore`)**:
   - Acquires `withLock`, flushes pending edits, checks optional `expectedRestoreCount`, asserts fencing holder.
   - Calls `autoSnapshot(..., "pre-restore")` so current work is never lost.
   - Executes atomic `fencing.guardedUpdate` setting `content`, `snippet`, `wordCount`, and `$inc: { restoreCount: 1 }`.
   - Creates a `kind: "restore"` `Version` row and calls `collab.startEpochLocked` (discards server room, deletes `CollabUpdate` rows with `epoch < newEpoch`).
   - Emits `"document-restored"` to the Socket.IO room across all instances.
   - Connected clients call `handleEpochChange(newEpoch)` (`TextEditor.js:249-272`): stash any unsaved edits as a recoverable draft, destroy `yQuill` binding, call `session.reset(newEpoch)` (destroying old `Y.Doc` and creating a fresh one), and re-sync cleanly in the new epoch.

---

## 5. Pipeline 5: Durable Comment Anchors & Real-Time Thread Sync

![Durable Comment Anchor & Epoch Re-Anchoring Lifecycle](diagrams/rendered/09-comment-anchor-lifecycle.png)

*Source: [diagrams/mermaid/09-comment-anchor-lifecycle.mmd](diagrams/mermaid/09-comment-anchor-lifecycle.mmd)*

- Creating (`POST /comments`), replying (`POST /comments/:id/reply`), resolving (`PATCH /comments/:id/resolve`), and deleting (`DELETE /comments/:id`) all invoke `notifyChanged(req, docId, kind)` which broadcasts `"comments-changed"` to the Socket.IO room (`io.to(docId)`), prompting every open editor tab to reload `GET /comments/:id`.
- On `GET /comments/:documentId`, `collabService.resolveComments()` resolves current-epoch relative positions, upgrades legacy or post-restore comments by matching `c.quote` via `findQuote()`, and persists upgraded anchors silently (`{ timestamps: false }`).

---

## 6. Pipeline 6: Document Export (PDF, DOCX, Markdown)

1. Frontend `exportAs()` (`TextEditor.js:702-714`) flushes local unsaved edits first via `await saveNow()` so the export includes the user's latest keystroke.
2. Backend `exportRoutes.js` runs `[requireAuth, withDocumentAccess("read")]` — which calls `collab.flush(id)` so `req.doc.content` includes all collaborators' committed edits across all instances.
3. **Markdown**: Synchronous `deltaToMarkdown(req.doc.content)`.
4. **DOCX**: Maps `toLines(doc.content)` to `docx` `Paragraph` + `TextRun` (preserving headings 1–6, bullets, ordered numbering, bold/italic/underline/strike, noting images/embeds) and serializes via `Packer.toBuffer(docx)`.
5. **PDF**: `pdfService.buildHtml(req.doc)` converts Delta to escaped HTML, replaces remote `http(s)` image URLs with `[image: URL]` (preventing SSRF), injects strict meta CSP (`default-src 'none'; img-src data:; style-src 'unsafe-inline'`), and sends HTML either to `PDF_RENDERER_URL/render` (isolated `renderer` container) or local `pdfRenderCore.renderHtml()`. Response is validated for HTTP `200`, `application/pdf`, `<= PDF_MAX_BYTES` (50 MB), and `%PDF-` magic bytes before streaming to the browser.

---

## Cross-References
- Previous: [Chapter 07 — Core Algorithms & Implementation](07-core-algorithms.md)
- Next: [Chapter 09 — State Management & Internal Data Structures](09-state-management.md)


---

## 7. Practical Source-Code Tracing Exercises (Follow Along in the Repo)

Use these six guided walkthroughs to trace live features from UI interaction down to database/Redis operations and back.

### Exercise 1: "User types a character in the editor"
1. **Open first**: `frontend/src/TextEditor.js` (line 311 `new Quill`, line 432 `bindQuill`, line 528 `onText`).
2. **Which function receives the change**: Quill fires `"text-change"` with `source === "user"`. Two handlers run:
   - `TextEditor.js:528` (`onText`) emits `"user-typing"` over Socket.IO.
   - `frontend/src/lib/yQuill.js:22` (`onQuill`) verifies `!applying && source !== "silent"` and calls `ydoc.transact(() => ytext.applyDelta(delta.ops), BINDING)`.
3. **What happens next on the client**:
   - `yjs` fires `ydoc.on("update")` (`frontend/src/lib/collabSession.js:98`), sees `origin !== REMOTE`, and calls `this._local(update)`.
   - `_local` pushes the binary update into `this.outbox`, calls `_state("dirty")` (updating `TextEditor`'s `saveState` to `"dirty"` and scheduling a 400 ms `localStorage` draft via `scheduleDraft`), and starts a 30 ms `batchTimer`.
   - `_flushOutbox()` merges queued updates (`Y.mergeUpdates`) and `_send()` sets `saveState = "saving"`, increments `this.inflight`, and sends `socket.timeout(10000).emit("yjs-update", { documentId, epoch, update }, ack)`.
4. **Server reception & gatekeeping**: Open `backend/src/sockets/collaborationSocket.js:326` (`socket.on("yjs-update")`). It verifies `documentId === socket.data.documentId`, checks `bucketsFor(socket).update.take()`, queries `getDocumentAccess(documentId, socket.data.userId)` against MongoDB, checks `canEdit(role)`, and calls `collab.applyClientUpdate(...)`.
5. **Where it is persisted**: Open `backend/src/services/collabService.js:235` (`applyClientUpdate`).
   - Calls `coordination.withLock(documentId, ...)` (`backend/src/services/coordination.js:110`), which queues locally, acquires Redis `SET ode:lock:<id> NX PX 15000` (if Redis configured), and calls `fencing.acquire(documentId)` (`backend/src/services/fencing.js:36` — `$inc: { collabFence: 1 }` with `w: "majority"`).
   - `loadRoom()` rebuilds/catches up `room.ydoc`; `Y.applyUpdate(room.ydoc, buf, "remote")` applies the bytes.
   - Executes `fencing.assertHolder(..., "append-claim", { durable: false })` → `CollabUpdate.create({ documentId, epoch, seq, update })` (`w: "majority"`) → `fencing.assertHolder(..., "append-commit")` (`w: "majority"`).
   - Calls `scheduleMaterialize(room)` (1000 ms later writes `Document.content` via `fencing.guardedUpdate`) and `compactLocked(room)` if `room.rows >= 100`.
6. **How collaborators receive it**: Back in `collaborationSocket.js:361`, if `res.relay` is true, `socket.to(documentId).emit("yjs-update", ...)` publishes through `@socket.io/redis-adapter` to peer tabs. Peers' `CollabSession._onRemote` (`collabSession.js:53`) calls `applyRemote(this.ydoc, update)` (`REMOTE` origin) → `yQuill.onY` (`yQuill.js:26`) calls `quill.updateContents({ ops: event.delta }, "api")`.
7. **Acknowledgement & saved state**: `collaborationSocket.js:362` invokes `reply(ack, { ok: true })`. Sender's `CollabSession._send` (`line 138`) decrements `inflight`, calls `_maybeIdle()`, sets `saveState = "saved"`, fires `onIdle` → `markAcked()` (`TextEditor.js:224`), which clears `ode_draft_v1:<id>` from `localStorage` and updates `ackedHashRef`/`lastSaved`. `EditorStatus.js` displays `"Saved"`.

### Exercise 2: "Owner downgrades an active Editor to Viewer"
1. **Open first**: `frontend/src/ShareModal.js:53` (`changeRole`). Sends `PATCH /documents/:id/share/:userId` with `{ role: "viewer" }`.
2. **Backend route**: `backend/src/routes/shareRoutes.js:103-137` verifies `requireAuth`, checks `doc.owner.toString() === req.user.userId`, validates `role`, updates `entry.role = "viewer"`, saves `doc`, and awaits `revalidate(req, doc._id)`.
3. **Cluster fan-out**: `collaborationSocket.js:233` (`io.revalidateDocument`) runs `revalidateLocal(id)` on the local instance and `io.serverSideEmitWithAck("ode:revalidate", id)` across Redis to all other instances.
4. **Live enforcement**: `revalidateLocal` (`line 146`) re-reads `getDocumentAccess` from MongoDB, updates `socket.data.role = "viewer"`, and emits `"role-changed"` (`{ documentId, role: "viewer" }`).
5. **Frontend reaction**: `TextEditor.js:495` updates `session.role`, sets `editableRef.current = false`, calls `quill.disable()`, updates `EditorStatus` to `"View only"`, and shows a toast. Even if the client ignored this, the next `yjs-update` on the server would hit `if (!canEdit(role))` (`collaborationSocket.js:346`) and return `{ ok: false, code: "forbidden" }`.

### Exercise 3: "User adds a comment and another user resolves it"
1. **Open first**: `frontend/src/TextEditor.js:799` (`startComment`) & `810` (`submitDraft`).
2. **Anchor capture**: Calls `makeAnchor(collabRef.current.ytext, collabRef.current.epoch, index, length)` (`frontend/src/lib/commentAnchor.js:16`) encoding `Y.RelativePosition` (`assoc=0` start, `assoc=-1` end) plus `quote`.
3. **Persistence & broadcast**: `POST /comments` (`backend/src/routes/commentRoutes.js:56-115`) runs `withDocumentAccess("comment")` (flushing collab state first), validates `collab.validRelative()` & `sent.epoch === currentEpoch`, creates `Comment`, and calls `notifyChanged(req, req.doc._id, "created")` (`io.to(docId).emit("comments-changed")`).
4. **Live position resolution**: Collaborator tabs receive `"comments-changed"` (`TextEditor.js:507`), call `loadComments()` → `GET /comments/:documentId` (`commentRoutes.js:117-153`) → `collab.resolveComments()` (`collabService.js:492`), returning live `{ position, orphaned }`. Locally, `TextEditor.js:619` re-resolves via `withLivePositions` within 250 ms of any Yjs edit.
5. **Resolve**: Peer clicks Resolve in `frontend/src/components/SidePanel.js:144` → `PATCH /comments/:id/resolve` (`commentRoutes.js:171`) → `forComment("comment")` → updates `resolved: true, resolvedBy, resolvedAt` → emits `"comments-changed"`.

### Exercise 4: "Editor restores version 2 while collaborators are connected"
1. **Open first**: `frontend/src/components/VersionViewer.js:107` (`doRestore`) → `TextEditor.js:784` (`restoreVersion`), which awaits `saveNow()` first and posts `POST /documents/:id/versions/:n/restore`.
2. **Backend atomic epoch transition**: `backend/src/routes/versionRoutes.js:154-221` acquires `withLock`, calls `collab.flushLocked`, verifies `fencing.assertHolder`, calls `autoSnapshot("pre-restore")`, runs `fencing.guardedUpdate` setting `content` and `$inc: { restoreCount: 1 }`, inserts a `kind: "restore"` `Version`, and calls `collab.startEpochLocked(docId, updated.restoreCount)` (`collabService.js:373`, deleting `< newEpoch` `CollabUpdate` rows).
3. **Broadcast & client reset**: Emits `"document-restored"` to `io.to(docId)` (`versionRoutes.js:202`). Connected clients run `handleEpochChange(newEpoch)` (`TextEditor.js:249`), stashing unsaved local text as a draft, destroying `yQuill`, and calling `session.reset(newEpoch)` (`collabSession.js:256`) to wipe the old `Y.Doc` and sync cleanly on the new epoch.

### Exercise 5: "User edits offline, closes tab, and recovers after others edited"
1. **Offline persistence**: While offline, `TextEditor.js:414-417,212-217` throttles `saveDraft(id, ...)` (`frontend/src/lib/drafts.js:16`) storing `content`, `baseHash` (`hashContent`), `baseContent`, and `epoch` into `localStorage` (`ode_draft_v1:<id>`).
2. **Reopen classification**: On next visit, `TextEditor.js:347-369` loads `GET /documents/:id` and runs `classifyDraft(found, serverDoc)` (`drafts.js:106`). Because `hashContent(server.content) !== draft.baseHash`, it returns `{ kind: "stale", reason: "newer-server" }` and opens `RecoveryDialog.js`.
3. **3-way OT merge**: Clicking **"Merge my changes"** invokes `recoverDraft()` (`TextEditor.js:721`), creates a `"Before recovering local draft"` checkpoint (`POST /versions`), computes `rebaseDraft(Delta, base.ops, draft.ops, current.ops)` (`drafts.js:128`), and applies `q.updateContents(change, "user")`, which syncs through Yjs to everyone.

### Exercise 6: "User exports a document as PDF"
1. **Open first**: `frontend/src/TextEditor.js:702` (`exportAs("pdf", "PDF")`) awaits `saveNow()` then calls `downloadFile(..., "/export/:id/pdf", ...)` (`frontend/src/lib/api.js:60`).
2. **Backend flush & HTML build**: `backend/src/routes/exportRoutes.js:36` runs `[requireAuth, withDocumentAccess("read")]` (calling `collab.flush(id)` first!) then `pdfService.renderDocument(req.doc)` (`backend/src/services/pdfService.js:65`). `buildHtml()` converts Deltas via `deltaConverters.deltaToHtml()`, neutralizes `http(s)` `<img>` tags to prevent SSRF, and wraps in a strict CSP HTML string.
3. **Isolated rendering**: If `PDF_RENDERER_URL` is set, `renderRemote()` POSTs HTML with `Authorization: Bearer ${PDF_RENDERER_TOKEN}` through `render-proxy` (`deploy/nginx-render-proxy.conf`) to `renderer/server.js:19`, which runs `pdfRenderCore.renderHtml()` (`backend/src/services/pdfRenderCore.js:46`) with JS disabled, `data:`-only request interception, DNS/proxy blackhole flags, and optional `unshare -n` netns.
4. **Validation & download**: `renderRemote` verifies `200`, `application/pdf`, size `<= 50 MB`, and `%PDF-` magic bytes; `downloadFile` reads the Blob into a temporary `ObjectURL` and triggers browser download.
