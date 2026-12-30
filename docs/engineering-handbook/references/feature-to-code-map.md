# Feature-to-Code Quick Lookup Map

| Feature / Concern | Frontend File(s) | Backend File(s) | Tests |
|---|---|---|---|
| Google OAuth Sign-In | `LoginPage.js`, `AuthContext.js` | `routes/authRoutes.js`, `models/AuthNonce.js`, `models/User.js` | `integration/googleAuth.test.js` |
| Rotating Cookie Sessions | `AuthContext.js`, `lib/api.js` | `services/sessions.js`, `models/Session.js`, `middleware/auth.js` | `frontend/__tests__/auth.test.js`, `integration/sessions.test.js` |
| Dashboard Library | `DocumentsDashboard.js`, `hooks/useDocuments.js`, `components/AppSidebar.js` | `routes/documentRoutes.js` | `backend/test/dashboard.test.js`, `integration/listFlush.test.js` |
| Live Co-Editing (Yjs) | `TextEditor.js`, `lib/collabSession.js`, `lib/yQuill.js` | `sockets/collaborationSocket.js`, `services/collabService.js`, `models/CollabUpdate.js` | `frontend/__tests__/collab.test.js`, `backend/test/collab.test.js`, `integration/cluster.test.js` |
| Distributed Locks & Fencing | — | `services/coordination.js`, `services/fencing.js`, `services/lockContext.js` | `integration/coordination.test.js`, `integration/fencing.test.js` |
| Presence & Live Cursors | `TextEditor.js` (`quill-cursors`) | `sockets/collaborationSocket.js` | `qa/browser-smoke.js`, `qa/browser-smoke-cluster.js` |
| Sharing & Ownership Transfer | `ShareModal.js` | `routes/shareRoutes.js`, `services/ownership.js`, `services/access.js` | `frontend/__tests__/share.test.js`, `backend/test/roles.test.js`, `integration/ownershipTransfer.test.js` |
| Anchored Threaded Comments | `components/SidePanel.js`, `lib/commentAnchor.js`, `TextEditor.js` | `routes/commentRoutes.js`, `models/Comment.js`, `services/collabService.js` | `frontend/__tests__/anchor.test.js`, `commentThreads.test.js`, `backend/test/anchors.test.js`, `commentsWorkflow.test.js` |
| Version History, Diff & Restore | `components/HistoryPanel.js`, `components/VersionViewer.js` | `routes/versionRoutes.js`, `services/versionService.js`, `services/diffService.js`, `models/Version.js` | `backend/test/versions.test.js`, `integration/versionIndex.test.js` |
| Offline Draft Recovery | `lib/drafts.js`, `components/RecoveryDialog.js`, `TextEditor.js` | — | `frontend/__tests__/drafts.test.js`, `collab.test.js`, `qa/browser-smoke-phase2.js` |
| Find & Replace | `components/FindReplaceBar.js`, `lib/rangeHighlight.js` | — | `frontend/__tests__/ui.test.js`, `qa/browser-smoke-phase2.js` |
| PDF / DOCX / MD Export | `TextEditor.js`, `lib/api.js` (`downloadFile`) | `routes/exportRoutes.js`, `services/deltaConverters.js`, `services/pdfService.js`, `services/pdfRenderCore.js`, `renderer/server.js` | `backend/test/converters.test.js`, `pdfExport.test.js`, `rendererService.test.js` |
| Observability & Health | — | `server.js` (`/health`, `/ready`, `/metrics`), `utils/logger.js`, `utils/metrics.js` | `backend/test/observability.test.js`, `integration/observability.test.js` |
