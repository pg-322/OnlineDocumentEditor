# Chapter 14 — Feature Modification Cookbook

Practical step-by-step engineering recipes grounded in the exact files, functions, and tests of this repository.

## Non-Negotiable Project Invariants (Never Break These)

Before modifying any file, verify your change preserves all 8 system invariants:
1. **Authorize Before Flush/Mutation**: Always run `requireAuth` and `withDocumentAccess` (which checks `"owner collaborators"` *first*) before calling `collab.flush()` or modifying data (`documentAccess.js:15-18`). Strangers must receive `404` (never `403`).
2. **Never Acknowledge Before Majority Persistence**: Socket/REST writes must never return `{ ok: true }` or `2xx` before MongoDB `w: "majority"` persistence succeeds (`collabService.js:276-296`, `db.js`).
3. **Never Run Locked State Mutations Outside `coordination.withLock` + `fencing`**: Any mutation to `CollabUpdate`, `Document.content`, `collabMaterializedSeq`, or `restoreCount` must run inside `withLock(docId)` and guard writes with `fencing.assertHolder` / `fencing.guardedUpdate` (`lockContext.js` fails closed if omitted when Redis is enabled).
4. **Never Reuse a `Y.Doc` Across Epochs**: `Document.restoreCount` defines the epoch. Restores must increment `restoreCount`, delete `< newEpoch` `CollabUpdate` rows, and clients must call `session.reset(newEpoch)` (`collabSession.js:256`).
5. **Keep Quill & `Y.Text` Trailing `\n` and `U+FFFC` Embed Index Alignment**: Quill Deltas always end with `\n` (`seedDelta`), and non-string embeds occupy 1 index slot (`indexText` in `collabService.js:450` and `indexedText` in `rangeHighlight.js:10`).
6. **Never Store Secrets in `localStorage` or Query Strings**: Access JWTs stay in JS RAM (`liveToken` in `lib/api.js`); refresh secrets stay in `HttpOnly`, `Path=/auth` cookies (`sessions.js`).
7. **Keep `EditorToolbar` Isolated from React Re-renders**: `EditorToolbar.js` must stay wrapped in `memo(EditorToolbar)` with stable props so React never overwrites Quill's picker DOM.
8. **Keep PDF Rendering Network-Isolated & Sanitized**: `deltaConverters.js` must escape HTML and restrict URLs; `pdfService.js` must neutralize `http(s)` images and validate `%PDF-` magic bytes from `ode-renderer`.

---

## Recipe 1: Add a New Quill Rich-Text Format (e.g., Superscript/Subscript Alignment or Custom Embed)
- **Inspect**: `frontend/src/components/EditorToolbar.js`, `frontend/src/lib/rangeHighlight.js`, `backend/src/services/collabService.js`, `backend/src/services/deltaConverters.js`, `backend/src/routes/exportRoutes.js`, `backend/test/converters.test.js`.
- **Procedure**:
  1. Add the Quill toolbar button/select inside `EditorToolbar.js` (keeping `memo(EditorToolbar)` intact — **Invariant #7**).
  2. Verify whether `rangeHighlight.js` (`INLINE_FORMATS`) should preserve the attribute during Find & Replace. If adding a *custom non-string embed*, verify `indexText()` (`collabService.js:450`), `indexedText()` (`rangeHighlight.js:10`), and `useOutline()` (`SidePanel.js:20`) all count it as length `1` (**Invariant #5**).
  3. Update `runToHtml` / `deltaToHtml` / `runToMarkdown` in `backend/src/services/deltaConverters.js` (escaping all attributes via `escapeHtml` / `safeUrl` — **Invariant #8**) and `Paragraph` / `TextRun` mapping in `exportRoutes.js:55-80`.
  4. Update `pdfService.js` `CSS` if special PDF styling is required.
- **Tests**: Add assertions to `backend/test/converters.test.js` and `frontend/src/__tests__/collab.test.js` (Delta round-trip through Yjs).
- **Regression Risk**: Forgetting `deltaConverters.js` silently drops formatting in PDF/Markdown exports; unescaped attributes introduce XSS/SSRF in PDF rendering.

---

## Recipe 2: Add a New Document Role Permission or Action
- **Inspect**: `backend/src/services/access.js`, `backend/src/middleware/documentAccess.js`, `backend/src/models/Document.js`, `backend/src/routes/shareRoutes.js`, `backend/src/sockets/collaborationSocket.js`, `frontend/src/lib/collabSession.js`, `frontend/src/ShareModal.js`.
- **Procedure**:
  1. Update `EDIT_ROLES` / `COMMENT_ROLES` or add a helper like `canExport(role)` in `access.js`.
  2. Enforce it in `withDocumentAccess(need)` (`documentAccess.js:24-34`) and inside Socket.IO handlers (`collaborationSocket.js`).
  3. Update `Document.js` `collaborators.role` enum and **both** `POST` (`shareRoutes.js:65`) and `PATCH` (`shareRoutes.js:106`) role whitelists (preserve fail-closed `400` on unknown roles).
  4. Update `ShareModal.js` dropdowns, `TextEditor.js` derived flags (`canEdit`, `canComment`), and `CollabSession.canEdit` (`collabSession.js:87-89`).
- **Tests**: Update `backend/test/roles.test.js` and `frontend/src/__tests__/share.test.js`.
- **Regression Risk**: Failing to enforce server-side in *both* REST routes and `collaborationSocket.js` opens privilege escalation.

---

## Recipe 3: Add a New REST API Endpoint
- **Inspect**: `backend/src/server.js`, `backend/src/routes/*.js`, `backend/src/middleware/auth.js`, `backend/src/middleware/documentAccess.js`.
- **Procedure**:
  1. Add the route in the appropriate `routes/*.js` file (or create a new router and mount it in `server.js:142-147`).
  2. Attach `requireAuth` and `withDocumentAccess("read"|"comment"|"edit"|"owner")` (**Invariant #1** — note: validate `:id` via `mongoose.Types.ObjectId.isValid` consistently; `documentRoutes` `PUT/PATCH/DELETE` & `shareRoutes` return `400`, while `withDocumentAccess` & `versionRoutes` return `404`).
  3. If it mutates state, attach the `write` (or dedicated) `limiter(...)` in `server.js:126-140`, and wrap any collaboration/epoch mutation in `withLock` + `fencing` (**Invariant #3**).
  4. Never trust `userId` from `req.body`; always read `req.user.userId`.
  5. If the route affects live editors (like comments or sharing), emit an event via `req.app.get("io")` (or `io.revalidateDocument` / `io.to(docId).emit(...)`).
- **Tests**: Add route permission + validation tests in `backend/test/api.test.js` (including `401` unauthenticated, `404` stranger).

---

## Recipe 4: Add a New Socket.IO Real-Time Event
- **Inspect**: `backend/src/sockets/collaborationSocket.js`, `frontend/src/lib/collabSession.js`, `frontend/src/TextEditor.js`, `backend/src/utils/tokenBucket.js`.
- **Procedure**:
  1. On the server (`collaborationSocket.js`), inside `io.on("connection")`, validate `payload.documentId === socket.data.documentId`.
  2. Add a `TokenBucket` entry in `buckets.set(socket.id, ...)` if high-frequency (keep buckets in the local `buckets` Map rather than `socket.data` so `socket.data` stays JSON-serializable for cluster `fetchSockets()`!), and re-check `getDocumentAccess` if state-mutating.
  3. Emit via `socket.to(documentId).emit(...)` (automatically fanned out across instances by `@socket.io/redis-adapter`).
  4. On the frontend, subscribe in `CollabSession` (protocol events) or `TextEditor.js` (UI events) and unsubscribe in cleanup (`destroy()` or `socket.off()`).
- **Tests**: Add a `YClient` test in `backend/test/socket.test.js` and `frontend/src/__tests__/collab.test.js`.

---

## Recipe 5: Modify Local Draft Classification or Recovery Behavior
- **Inspect**: `frontend/src/lib/drafts.js`, `frontend/src/components/RecoveryDialog.js`, `frontend/src/TextEditor.js:212-272,363-369,721-764`.
- **Procedure**:
  1. Update `saveDraft`, `classifyDraft`, or `rebaseDraft` in `drafts.js` (keep `PREFIX = "ode_draft_v1:"` or bump version if schema breaks compatibility).
  2. Update `RecoveryDialog.js` copy/buttons if a new recovery verdict kind is added.
  3. Ensure `markAcked()` clears the draft only after `CollabSession.idle` confirms server persistence.
- **Tests**: `frontend/src/__tests__/drafts.test.js` and `frontend/src/__tests__/collab.test.js`.
- **Regression Risk**: Auto-applying a stale draft without creating a pre-recovery checkpoint (`TextEditor.js:734`) risks overwriting collaborators' work silently.

---

## Recipe 6: Modify Snapshot Interval or Compaction Thresholds
- **Inspect**: `backend/src/services/versionService.js`, `backend/src/services/collabService.js`.
- **Procedure**:
  - **Runtime override (no code change)**: Set `VERSION_MIN_INTERVAL_MS` (default `300000` = 5 min), `COLLAB_MATERIALIZE_MS` (default `1000` ms), `COLLAB_COMPACT_EVERY` (default `100` updates).
  - **Code change**: Modify `autoSnapshot` rules in `versionService.js:68-79` or `compactLocked` trigger in `collabService.js:305-311`.
- **Tests**: `backend/test/versions.test.js`, `backend/test/collab.test.js`.

---

## Recipe 7: Add a New Frontend Keyboard Shortcut
- **Inspect**: `frontend/src/TextEditor.js:81-91,892-910`, `frontend/src/components/FindReplaceBar.js`, `frontend/src/components/SidePanel.js`.
- **Procedure**:
  1. Add the shortcut entry to `SHORTCUTS` array (`TextEditor.js:81-91`) so it appears in the Shortcuts dialog (`Cmd/Ctrl+/`).
  2. Add the key check inside `onKey` (`TextEditor.js:893-907`), calling `e.preventDefault()`.
  3. Check conflicts with Quill's built-in shortcuts (`Cmd+B/I/U/K/Z`) and browser shortcuts.

---

## Recipe 8: Add a New Export Format (e.g., Plain Text `.txt` or HTML `.html`)
- **Inspect**: `backend/src/services/deltaConverters.js`, `backend/src/routes/exportRoutes.js`, `frontend/src/TextEditor.js:1021-1030`.
- **Procedure**:
  1. Note `deltaToPlainText` already exists in `deltaConverters.js:178-182`!
  2. Add `router.get("/:id/txt", ...guard, (req, res) => ...)` in `exportRoutes.js` using `attach(res, "text/plain; charset=utf-8", safeFilename(req.doc.title, "txt"))`.
  3. Add `<MenuItem onSelect={() => exportAs("txt", "Plain text")}>` in `TextEditor.js`.
- **Tests**: Add route assertions in `backend/test/api.test.js` and `backend/test/converters.test.js`.

---

## Recipe 9: Update CSP or Nginx Security Headers
- **Inspect**: `frontend/scripts/gen-csp.js`, `frontend/security-headers.inc`, `frontend/nginx.conf`, `deploy/nginx-lb.conf`.
- **Procedure**:
  1. Update directive strings in `gen-csp.js` (e.g. adding a new font or connect origin).
  2. Remember Nginx's `add_header` inheritance trap (`frontend/security-headers.inc:1`): include `ode-security-headers.inc` inside **every** `location` block that sets `Cache-Control` or other headers.
- **Validation**: Rebuild frontend image or test `node frontend/scripts/gen-csp.js` output and verify via `qa/browser-deploy.js`.

---

## Recipe 10: Add a New Operational Metric Counter/Gauge
- **Inspect**: `backend/src/utils/metrics.js`, `backend/src/server.js:116-124`.
- **Procedure**:
  1. Call `metrics.inc("...")`, `metrics.set("...", v)`, or `metrics.observe("...", ms)` in the target service.
  2. **Strict Rule (`metrics.js:3-5`)**: Metric names must be static strings; never embed user IDs, document IDs, or emails into metric names or values so `/metrics` leaks zero PII.
- **Tests**: Add assertions in `backend/test/observability.test.js`.

---

## Cross-References
- Previous: [Chapter 13 — Developer Operations & Troubleshooting Guide](13-developer-operations.md)
- Next: [Chapter 15 — Architecture Decision Records (ADRs)](15-architecture-decisions.md)
