# Complete Source File Index

Every verified application, configuration, deployment, and test file across the repository.

## 1. Backend (`backend/`)
- `backend/src/server.js`: Express app (`createApp`), HTTP+Socket.IO wiring (`createHttpServer`), Redis/Mongo startup (`startServer`), graceful `shutdown`.
- `backend/src/config/db.js`: MongoDB connection with `w:"majority"`, `journal:true`, `readConcernLevel:"majority"`.
- `backend/src/config/origins.js`: Parses `CLIENT_ORIGIN` / `SOCKET_URL` into allowed CORS origins array.
- `backend/src/config/production.js`: Fail-closed `NODE_ENV=production` config validator (`productionProblems`).
- `backend/src/middleware/auth.js`: `verifyToken` (HS256), `sessionState` (User + Session + tokenVersion check), `requireAuth`.
- `backend/src/middleware/documentAccess.js`: `withDocumentAccess(need)` — light projection auth first, `collab.flush`, full doc reload, `404` stealth.
- `backend/src/models/*.js`: `User`, `Session`, `AuthNonce`, `Document`, `CollabUpdate`, `Comment`, `Version`.
- `backend/src/routes/authRoutes.js`: `POST /nonce`, `POST /google`, `POST /refresh`, `POST /logout`.
- `backend/src/routes/documentRoutes.js`: `GET /`, `POST /`, `GET /:id`, `POST /:id/duplicate`, `PUT /:id/star`, `PUT/PATCH /:id`, `DELETE /:id`.
- `backend/src/routes/shareRoutes.js`: `GET/POST /:id/share`, `PATCH/DELETE /:id/share/:userId`, `POST /:id/transfer-ownership`.
- `backend/src/routes/versionRoutes.js`: `GET /:id/versions`, `GET /:id/versions/:n`, `GET /:id/versions/:n/compare`, `POST /:id/versions`, `POST /:id/versions/:n/restore`.
- `backend/src/routes/commentRoutes.js`: `POST /`, `GET /:documentId`, `POST /:id/reply`, `PATCH /:id/resolve`, `DELETE /:id`.
- `backend/src/routes/exportRoutes.js`: `GET /:id/pdf`, `GET /:id/docx`, `GET /:id/markdown`.
- `backend/src/services/access.js`: `getDocumentAccess`, `canEdit`, `canComment`.
- `backend/src/services/collabService.js`: `rooms`, `loadRoom`, `catchUp`, `materialize`, `compactLocked`, `sync`, `applyClientUpdate`, `flush*`, `startEpochLocked`, `release`, `drop`, `resolveComments`, `anchorFor`.
- `backend/src/services/coordination.js`: `withLock`, `init`, `ping`, `drain`, `shutdown`, `resolveConfig`, `safePublisher`, `supervise`.
- `backend/src/services/fencing.js`: `acquire`, `holder`, `fenceFilter`, `assertHolder`, `guardedUpdate`, `FenceLostError`.
- `backend/src/services/lockContext.js`: `AsyncLocalStorage` lock context (`run`, `current`, `setEnforcing`, `isEnforcing`).
- `backend/src/services/sessions.js`: `create`, `rotate`, `endAll`, `issueAccess`, `readCookie`, `clearCookie`, `csrfOk`.
- `backend/src/services/ownership.js`: Atomic aggregation-pipeline `transferOwnership`.
- `backend/src/services/versionService.js`: `createVersion`, `autoSnapshot`, `latestVersion`, `minInterval`.
- `backend/src/services/diffService.js`: `diffDeltas`, `DiffTooLargeError`.
- `backend/src/services/deltaConverters.js`: `toLines`, `deltaToHtml`, `deltaToMarkdown`, `deltaToPlainText`, `safeFilename`, `escapeHtml`.
- `backend/src/services/textStats.js`: `plainText`, `isBlank`, `stats`, `snippetOf`, `sameContent`, `EMBED`.
- `backend/src/services/pdfService.js`: `buildHtml`, `renderRemote`, `renderDocument`.
- `backend/src/services/pdfRenderCore.js`: `renderHtml`, `isolationMode`, concurrency semaphore, Chromium launch flags, `unshare -n` wrapper.
- `backend/src/services/documentStore.js`: `snapshotStored` test/tooling helper.
- `backend/src/services/presenceService.js`: Legacy in-memory presence module.
- `backend/src/sockets/collaborationSocket.js`: Socket.IO server, per-IP connect limiter, JWT handshake auth, per-socket TokenBuckets, room lifecycle, Yjs sync/update, cursors/typing, cluster `serverSideEmitWithAck`, 30 s revalidate sweep.
- `backend/src/utils/*.js`: `clientAddress.js`, `logger.js`, `metrics.js`, `tokenBucket.js`.
- `backend/scripts/migrate-version-index.js`: Unique `(documentId, versionNumber)` migration & rollback CLI.

## 2. Renderer (`renderer/`)
- `renderer/server.js`: Standalone HTTP `/health` & `/render` bearer-authenticated PDF server delegating to `pdfRenderCore.js`.

## 3. Frontend (`frontend/src/`)
- `index.js`, `App.js`: Root mount, `AuthProvider`, `ToastProvider`, `Router`, `PrivateRoute`, `NewDocument`, `EditorRoute`.
- `AuthContext.js`: In-memory access JWT lifecycle, `navigator.locks` refresh, legacy migration, `signOut`.
- `LoginPage.js`: `useGoogleButton` async nonce + GIS render, blocked/failed/unconfigured notices.
- `DocumentsDashboard.js`, `hooks/useDocuments.js`: Library filter/search/sort/view, star/duplicate/delete.
- `ShareModal.js`: Invite form, role dropdown, ownership transfer confirm.
- `TextEditor.js`: Master editor orchestrating Quill 2, `CollabSession`, Socket.IO, draft recovery, comments, history, layout, export.
- `lib/api.js`: `api()`, `downloadFile()`, `liveToken` memory store, transparent 401 refresh retry.
- `lib/collabSession.js`: `CollabSession` class (30 ms outbox, state-vector sync, backoff retries, generation counter, anti-entropy timer).
- `lib/yQuill.js`: `bindQuill`, `contentOf`, `applyRemote`.
- `lib/commentAnchor.js`: `makeAnchor`, `resolveAnchor`, `withLivePositions`.
- `lib/drafts.js`: `saveDraft`, `loadDraft`, `clearDraft`, `pruneDrafts`, `hashContent`, `classifyDraft`, `rebaseDraft`.
- `lib/rangeHighlight.js`: `indexedText`, `findMatches`, `setHighlight`, `clearHighlight`, `scrollToIndex`, `inlineFormatAt`.
- `lib/format.js`, `lib/textOf.js`: `timeAgo`, `countWords`, `plainTextOf`.
- `components/*.js`: `AppSidebar`, `EditorStatus`, `EditorToolbar`, `FindReplaceBar`, `HistoryPanel`, `RecoveryDialog`, `SidePanel`, `VersionViewer`.
- `components/ui/*.js`: `Avatar`, `Dialog`/`ConfirmDialog`, `Menu`/`MenuItem`, `ToastProvider`/`useToast`.
- `scripts/gen-csp.js`: Build-time Nginx CSP generator.
