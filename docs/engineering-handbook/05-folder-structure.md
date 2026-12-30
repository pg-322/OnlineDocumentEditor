# Chapter 05 — Complete Folder & File Structure

## 1. Verified Repository Tree

```text
p6/
├── .github/workflows/ci.yml           # CI pipeline: backend unit, real DB/Redis integration, frontend test+build, compose smoke
├── docker-compose.yml                 # Production-style stack: lb, frontend, backend1/2, render-proxy, renderer, mongo, redis
├── docker-compose.ha.yml              # HA overlay: 3-member Mongo rs0 + 1+2 Redis + 3 Sentinels
├── README.md, RUNBOOKS.md, CHANGELOG.md, FINAL_PRODUCT_AUDIT.md, PHASE*_VERIFICATION.md
├── backend/
│   ├── Dockerfile                     # Node 22 Alpine API image (no Chromium; uses tini)
│   ├── package.json, package-lock.json
│   ├── .env.example, .env
│   ├── scripts/
│   │   └── migrate-version-index.js   # CLI migration for unique (documentId, versionNumber) index + rollback
│   ├── src/
│   │   ├── server.js                  # Express app factory, HTTP + Socket.IO wiring, startServer, shutdown
│   │   ├── config/
│   │   │   ├── db.js                  # Mongoose connect with explicit w:majority, journal:true, readConcern:majority
│   │   │   ├── origins.js             # allowedOrigins() parser from CLIENT_ORIGIN / SOCKET_URL
│   │   │   └── production.js          # Fail-closed startup guard for NODE_ENV=production
│   │   ├── middleware/
│   │   │   ├── auth.js                # verifyToken, sessionState, requireAuth
│   │   │   └── documentAccess.js      # withDocumentAccess(need): auth-before-flush, role check, 404 stealth
│   │   ├── models/
│   │   │   ├── AuthNonce.js           # SHA-256 single-use OAuth nonce (TTL 600s)
│   │   │   ├── CollabUpdate.js        # Append-only Yjs binary log per epoch, unique partial {documentId, epoch, seq}
│   │   │   ├── Comment.js             # Comments + Yjs RelativePosition anchor + quote + resolved + replies[]
│   │   │   ├── Document.js            # Title, materialized Delta content, owner, collaborators[], collabFence, restoreCount
│   │   │   ├── Session.js             # Refresh session store (refreshHash, prevHash, TTL expiresAt, absoluteExpiresAt)
│   │   │   ├── User.js                # googleId, email, name, avatar, tokenVersion
│   │   │   └── Version.js             # Immutable revision snapshots (auto/checkpoint/restore), unique versionNumber
│   │   ├── routes/
│   │   │   ├── authRoutes.js          # POST /nonce, /google, /refresh, /logout
│   │   │   ├── commentRoutes.js       # POST /, GET /:documentId, POST /:id/reply, PATCH /:id/resolve, DELETE /:id
│   │   │   ├── documentRoutes.js      # GET /, POST /, GET /:id, POST /:id/duplicate, PUT /:id/star, PUT/PATCH/DELETE /:id
│   │   │   ├── exportRoutes.js        # GET /:id/pdf, /:id/docx, /:id/markdown
│   │   │   ├── shareRoutes.js         # GET/POST /:id/share, PATCH/DELETE /:id/share/:userId, POST /:id/transfer-ownership
│   │   │   └── versionRoutes.js       # GET /:id/versions, /:n, /:n/compare, POST /:id/versions, POST /:n/restore
│   │   ├── services/
│   │   │   ├── access.js              # getDocumentAccess, canEdit, canComment
│   │   │   ├── collabService.js       # Yjs room cache, sync, applyClientUpdate, materialize, compact, comment anchors
│   │   │   ├── coordination.js        # Local queue + Redis/Sentinel NX PX lease + fail-closed shutdown/drain
│   │   │   ├── deltaConverters.js     # toLines, deltaToHtml, deltaToMarkdown, deltaToPlainText, safeFilename
│   │   │   ├── diffService.js         # diffDeltas (diffWordsWithSpace, 2M char cap, 4s timeout)
│   │   │   ├── documentStore.js       # snapshotStored helper
│   │   │   ├── fencing.js             # acquire, holder, fenceFilter, assertHolder, guardedUpdate
│   │   │   ├── lockContext.js         # AsyncLocalStorage propagation of active document lock & fence token
│   │   │   ├── ownership.js           # Atomic single-doc aggregation pipeline ownership transfer
│   │   │   ├── pdfRenderCore.js       # Headless Chromium PDF render, concurrency queue, SSRF & netns isolation
│   │   │   ├── pdfService.js          # buildHtml + remote renderer HTTP client / local fallback
│   │   │   ├── presenceService.js     # Legacy in-memory presence map (superseded in socket by fetchSockets)
│   │   │   ├── sessions.js            # Cookie issuance, atomic refresh rotation, reuse detection, CSRF check
│   │   │   ├── textStats.js           # plainText, isBlank, stats, snippetOf, sameContent
│   │   │   └── versionService.js      # createVersion ($inc atomic), autoSnapshot policy, latestVersion
│   │   ├── sockets/
│   │   │   └── collaborationSocket.js # Socket.IO auth, TokenBuckets, room join/sync/update/cursors, cluster calls
│   │   └── utils/
│   │       ├── clientAddress.js       # proxy-addr IP extractor for TRUST_PROXY
│   │       ├── logger.js              # JSON-lines logger with sensitive key scrubbing
│   │       ├── metrics.js             # In-process counters/gauges/histograms + Prometheus exposition
│   │       └── tokenBucket.js         # In-memory TokenBucket rate limiter
│   ├── load/                          # B3 load & fault-injection suite (loadtest.js, failures.js, soak.js, lib.js, etc.)
│   └── test/                          # 13 unit/in-process tests, e2e-server.js, helpers/, 18 real-DB integration tests
├── frontend/
│   ├── Dockerfile, nginx.conf, security-headers.inc, scripts/gen-csp.js
│   ├── package.json, package-lock.json, .env.example, .env
│   ├── public/                        # index.html (GIS script + CSP meta/manifest), icons
│   └── src/
│       ├── index.js, App.js           # Root mount + AuthProvider + ToastProvider + Router
│       ├── AuthContext.js             # In-memory JWT + /auth/refresh under navigator.locks + signOut
│       ├── LoginPage.js               # Google Sign-In button + nonce fetch + blocked/failed/unconfigured UI
│       ├── DocumentsDashboard.js      # Document library grid/list, search, filter, sort, duplicate, star, delete
│       ├── ShareModal.js              # Collaborator invite, role selector, ownership transfer confirmation
│       ├── TextEditor.js              # Master editor view: Quill, CollabSession, drafts, comments, history, export
│       ├── hooks/useDocuments.js      # Document list CRUD hook with optimistic star rollback
│       ├── components/                # AppSidebar, EditorStatus, EditorToolbar, FindReplaceBar, HistoryPanel, RecoveryDialog, SidePanel, VersionViewer
│       ├── components/ui/             # Avatar, Dialog/ConfirmDialog, Menu/MenuItem, ToastProvider/useToast
│       ├── lib/                       # api.js, collabSession.js, commentAnchor.js, drafts.js, format.js, rangeHighlight.js, textOf.js, yQuill.js
│       ├── styles/                    # tokens.css, editor.css, *.module.css
│       └── __tests__/                 # 7 Jest + React Testing Library test suites
├── renderer/
│   ├── Dockerfile, package.json, server.js  # Isolated HTTP -> pdfRenderCore.js service
├── deploy/
│   ├── nginx-lb.conf, nginx-render-proxy.conf, mongo-init.js
│   ├── ha/                            # mongo-ha-init.js, redis-node.sh, sentinel.sh
│   ├── local-substitute/              # Offline Docker build substitutes
│   └── external-verification/         # 00-preflight..06-trivy scripts, TLS & partition test harnesses
├── docs/
│   ├── phase6-external-verification/  # External host verification guides
│   └── engineering-handbook/          # This complete engineering handbook
└── qa/                                # 15 end-to-end Playwright, cluster, HA failover, resilience, TLS scripts
```

---

## 2. Critical File Responsibilities & Fragility Warnings

| File | Key Exports | Who Uses It | What Breaks If Modified Incorrectly |
|---|---|---|---|
| `backend/src/services/collabService.js` | `sync`, `applyClientUpdate`, `flush`, `flushLocked`, `startEpochLocked`, `release`, `drop`, `compact`, `resolveComments`, `anchorFor` | `collaborationSocket.js`, `documentAccess.js`, `documentRoutes.js`, `versionRoutes.js`, `commentRoutes.js` | Breaking `discardRoom` on error lets stale memory diverge from MongoDB; breaking `seedDelta` trailing `\n` misaligns Quill/Yjs character offsets; breaking `seq` breaks fencing. |
| `backend/src/services/coordination.js` | `withLock`, `init`, `ping`, `shutdown`, `drain`, `resolveConfig` | `collabService.js`, `versionService.js`, `server.js` | Allowing fallback to unlocked execution when Redis is down causes split-brain document corruption. Removing `safePublisher` proxy crashes Node on unhandled Redis pub rejections. |
| `backend/src/services/fencing.js` | `acquire`, `assertHolder`, `guardedUpdate`, `FenceLostError` | `coordination.js`, `collabService.js`, `versionRoutes.js` | Weakening `WRITE_CONCERN` or skipping `assertHolder` allows paused processes to overwrite newer edits or stale epochs. |
| `backend/src/services/sessions.js` | `create`, `rotate`, `endAll`, `csrfOk`, `readCookie`, `clearCookie` | `authRoutes.js`, `middleware/auth.js` | Removing `csrfOk` opens cookie refresh/logout to CSRF; removing `REFRESH_GRACE_MS` breaks multi-tab concurrent refreshes. |
| `frontend/src/lib/collabSession.js` | `CollabSession` | `TextEditor.js`, `collab.test.js` | Incrementing `generation` incorrectly causes stale socket acks after reconnect/reset to corrupt `inflight` count or `Epoch`. |
| `frontend/src/lib/yQuill.js` | `bindQuill`, `contentOf`, `applyRemote`, `BINDING`, `REMOTE` | `TextEditor.js`, `collabSession.js`, `collab.test.js` | Removing `applying` guard or `BINDING`/`REMOTE` origin checks causes infinite update echo loops between Quill and Yjs. |
| `frontend/src/components/EditorToolbar.js` | `memo(EditorToolbar)` | `TextEditor.js` | Removing `React.memo` causes React re-renders to overwrite the DOM pickers Quill constructs inside `toolbarRef`, breaking dropdowns/formatting. |
| `backend/src/models/Comment.js` | `Comment` Mongoose model | `commentRoutes.js`, `documentRoutes.js` | Removing `ref: "User"` from `replies.userId` causes `.populate("replies.userId")` to return raw IDs on real MongoDB ("Unknown user" bug documented in `FINAL_PRODUCT_AUDIT.md`). |

---

## 3. Where-to-Add-X Developer Guide

| Task | Exact Target Location(s) |
|---|---|
| **Add a new React UI modal or toolbar widget** | `frontend/src/components/` (create component + `styles/*.module.css`), import into `TextEditor.js` or `DocumentsDashboard.js`, reuse `components/ui/Dialog.js` or `Menu.js`. |
| **Add a new Quill formatting option** | `frontend/src/components/EditorToolbar.js` (DOM button/select), `backend/src/services/deltaConverters.js` (HTML/Markdown mapping), `backend/src/routes/exportRoutes.js` (DOCX mapping). |
| **Add a new backend REST route** | Create/update router in `backend/src/routes/`, mount in `backend/src/server.js` (with `limiter(...)` if write/sensitive), apply `requireAuth` + `withDocumentAccess(need)`. |
| **Add a new Socket.IO event** | `backend/src/sockets/collaborationSocket.js` (inside `io.on("connection")`, add `TokenBucket` if high-frequency, check `socket.data.documentId` + `getDocumentAccess`), wire client in `frontend/src/lib/collabSession.js` or `TextEditor.js`. |
| **Add a new Mongoose field / model** | `backend/src/models/`, update `backend/test/helpers/fakeModels.js` if unit tests mock it, add integration test in `backend/test/integration/`. |
| **Add frontend unit tests** | `frontend/src/__tests__/*.test.js` (note `setupTests.js` provides `webcrypto`). |
| **Add backend unit / integration tests** | Unit: `backend/test/*.test.js` (using `helpers/fakeModels.js`); Real DB/Redis: `backend/test/integration/*.test.js`. |
| **Modify production CSP / security headers** | `frontend/scripts/gen-csp.js` and `frontend/security-headers.inc` (for static SPA Nginx) and `backend/src/server.js` (`helmet` config for API). |

---

## Cross-References
- Previous: [Chapter 04 — Complete System Architecture](04-system-architecture.md)
- Next: [Chapter 06 — Complete Frontend Internals](06-frontend-internals.md)
- Complete Index: [references/source-file-index.md](references/source-file-index.md)
