# Complete Mermaid Diagram Source Collection

All architectural, sequence, data-flow, state, testing, and debugging diagrams for **Docs / Online Document Editor (ODE)**.

## Diagram 1: High-Level System & Deployment Architecture

- Source: [`diagrams/mermaid/01-system-architecture.mmd`](diagrams/mermaid/01-system-architecture.mmd)
- Rendered PNG: [`diagrams/rendered/01-system-architecture.png`](diagrams/rendered/01-system-architecture.png)

```mermaid
flowchart LR
    Browser["Browser Client\n(React 18 + Quill 2 + Yjs)"]
    LB["Nginx Load Balancer\n(:8080 Web, :8081 API/WS)"]
    FE["Frontend Container\n(Nginx Static SPA + CSP)"]
    BE1["Backend Instance 1\n(Express 5 + Socket.IO)"]
    BE2["Backend Instance 2\n(Express 5 + Socket.IO)"]
    Redis["Redis / Sentinel HA\n(Pub/Sub Adapter + Leases)"]
    Mongo["MongoDB 7.0 / rs0\n(w:majority + readConcern:majority)"]
    RP["Render Proxy\n(Nginx :3100)"]
    Renderer["Isolated PDF Renderer\n(Chromium, internal net, no egress)"]

    Browser -->|HTTP :8080| LB
    Browser -->|REST & WSS :8081| LB
    LB --> FE
    LB --> BE1
    LB --> BE2
    BE1 <-->|Pub/Sub + SET NX PX| Redis
    BE2 <-->|Pub/Sub + SET NX PX| Redis
    BE1 <-->|Mongoose + Fencing| Mongo
    BE2 <-->|Mongoose + Fencing| Mongo
    BE1 -->|POST /render + Bearer| RP
    BE2 -->|POST /render + Bearer| RP
    RP -->|proxy_pass :3100| Renderer
```

---

## Diagram 2: Technology Stack & Library Interaction Map

- Source: [`diagrams/mermaid/02-tech-stack-architecture.mmd`](diagrams/mermaid/02-tech-stack-architecture.mmd)
- Rendered PNG: [`diagrams/rendered/02-tech-stack-architecture.png`](diagrams/rendered/02-tech-stack-architecture.png)

```mermaid
flowchart TB
    subgraph Client["Frontend SPA (React 18.3 + CRA 5)"]
      RRouter["react-router-dom 7.0"]
      Quill["Quill 2.0.3 + quill-cursors 4.1"]
      YjsC["yjs 13.6.33 (CRDT)"]
      SIOClient["socket.io-client 4.8.1"]
      DraftLS["localStorage Drafts + FNV-1a Hash"]
    end
    subgraph Server["Backend API & Socket Tier (Node 22 + Express 5.2)"]
      Exp["express 5.2 + helmet 8.3 + cors + rate-limit"]
      AuthLib["google-auth-library 10.6 + jsonwebtoken 9.0"]
      SIOServer["socket.io 4.8.3 + @socket.io/redis-adapter 8.3"]
      YjsS["yjs 13.6.29 (Server Room Y.Doc)"]
      ExportLibs["docx 9.6.1 + diff 8.0.4 + deltaConverters"]
    end
    subgraph DataInfra["Coordination, Persistence & Rendering"]
      Mongoose["mongoose 9.3 -> MongoDB 7.0"]
      RedisClients["redis 5.11 / ioredis 5.10 -> Redis 7.2"]
      RendererSvc["ode-renderer (puppeteer-core 25.16 + Chromium)"]
    end
    Quill <-->|yQuill bindQuill| YjsC
    YjsC <-->|yjs-update / yjs-sync| SIOClient
    SIOClient <-->|WebSocket| SIOServer
    SIOServer <--> YjsS
    YjsS --> Mongoose
    Exp --> AuthLib
    Exp --> ExportLibs
    ExportLibs -->|HTML| RendererSvc
    SIOServer <--> RedisClients
```

---

## Diagram 3: Frontend React Component Hierarchy

- Source: [`diagrams/mermaid/03-frontend-component-hierarchy.mmd`](diagrams/mermaid/03-frontend-component-hierarchy.mmd)
- Rendered PNG: [`diagrams/rendered/03-frontend-component-hierarchy.png`](diagrams/rendered/03-frontend-component-hierarchy.png)

```mermaid
flowchart TD
    Index["index.js (createRoot)"] --> App["App.js (AuthProvider + ToastProvider + Router)"]
    App --> Login["LoginPage.js (/login)\nuseGoogleButton + GIS"]
    App --> Priv["PrivateRoute"]
    Priv --> Dash["DocumentsDashboard.js (/)\nuseDocuments + filter/sort/grid"]
    Priv --> NewDoc["NewDocument (/documents/new)"]
    Priv --> Editor["TextEditor.js (/documents/:id)"]
    Dash --> Sidebar1["AppSidebar (variant=library)"]
    Dash --> ConfirmDel["ConfirmDialog (ui/Dialog.js)"]
    Editor --> Sidebar2["AppSidebar (variant=documents)"]
    Editor --> Status["EditorStatus.js"]
    Editor --> Toolbar["EditorToolbar.js (React.memo)"]
    Editor --> FindBar["FindReplaceBar.js"]
    Editor --> SidePanel["SidePanel.js (Outline | Comments | History)"]
    SidePanel --> HistPanel["HistoryPanel.js"]
    Editor --> RecDlg["RecoveryDialog.js"]
    Editor --> VerViewer["VersionViewer.js (Preview | Diff | Restore)"]
    Editor --> ShareMod["ShareModal.js"]
```

---

## Diagram 4: Backend Module Dependency Architecture

- Source: [`diagrams/mermaid/04-module-dependency-map.mmd`](diagrams/mermaid/04-module-dependency-map.mmd)
- Rendered PNG: [`diagrams/rendered/04-module-dependency-map.png`](diagrams/rendered/04-module-dependency-map.png)

```mermaid
flowchart LR
    Entry["server.js\n(createApp, startServer, shutdown)"]
    Config["config/db.js, origins.js, production.js"]
    MW["middleware/auth.js, documentAccess.js"]
    Routes["routes/: auth, document, share, version, comment, export"]
    Socket["sockets/collaborationSocket.js"]
    Collab["services/collabService.js"]
    Coord["services/coordination.js + lockContext.js + fencing.js"]
    Versions["services/versionService.js + diffService.js + ownership.js"]
    Export["services/pdfService.js + pdfRenderCore.js + deltaConverters.js"]
    Sessions["services/sessions.js + access.js + textStats.js"]
    Models["models/: User, Session, AuthNonce, Document, CollabUpdate, Version, Comment"]
    Utils["utils/: logger, metrics, tokenBucket, clientAddress"]

    Entry --> Config
    Entry --> Routes
    Entry --> Socket
    Entry --> Coord
    Routes --> MW
    Routes --> Collab
    Routes --> Versions
    Routes --> Export
    Routes --> Sessions
    Socket --> MW
    Socket --> Collab
    Socket --> Utils
    Collab --> Coord
    Collab --> Versions
    Collab --> Models
    Coord --> Models
    MW --> Sessions
    MW --> Models
```

---

## Diagram 5: Application Initialization & Authentication Sequence

- Source: [`diagrams/mermaid/05-app-initialization-sequence.mmd`](diagrams/mermaid/05-app-initialization-sequence.mmd)
- Rendered PNG: [`diagrams/rendered/05-app-initialization-sequence.png`](diagrams/rendered/05-app-initialization-sequence.png)

```mermaid
sequenceDiagram
    participant Boot as server.js
    participant DB as MongoDB
    participant Coord as coordination.js
    participant Client as AuthContext / LoginPage
    participant Google as Google GSI

    Boot->>DB: connectDB() w:majority, journal:true
    Boot->>Coord: coordination.init() (Standalone or Sentinel)
    Boot->>DB: Check Version unique index (documentId, versionNumber)
    Boot->>Boot: createHttpServer() + server.listen(PORT)
    Note over Client,Google: Browser Cold Start
    Client->>Boot: POST /auth/refresh (credentials:include, X-ODE-CSRF:1)
    Boot-->>Client: 401 No session (or 200 rotated token)
    Client->>Boot: POST /auth/nonce
    Boot->>DB: AuthNonce.create(_id=sha256(nonce))
    Boot-->>Client: { nonce }
    Client->>Google: google.accounts.id.initialize({ client_id, nonce })
    Google-->>Client: ID Token (credential)
    Client->>Boot: POST /auth/google { idToken }
    Boot->>DB: AuthNonce.findOneAndDelete + User upsert + Session.create
    Boot-->>Client: Set-Cookie __Secure-ode_rt + { token (15m), user }
```

---

## Diagram 6: Live Collaborative Edit & Yjs Persistence Pipeline

- Source: [`diagrams/mermaid/06-realtime-collab-pipeline.mmd`](diagrams/mermaid/06-realtime-collab-pipeline.mmd)
- Rendered PNG: [`diagrams/rendered/06-realtime-collab-pipeline.png`](diagrams/rendered/06-realtime-collab-pipeline.png)

```mermaid
sequenceDiagram
    participant Q as Quill 2 Editor
    participant YQ as yQuill + CollabSession
    participant WS as collaborationSocket.js
    participant CS as collabService.js
    participant LK as coordination + fencing
    participant DB as MongoDB

    Q->>YQ: text-change (source: user)
    YQ->>YQ: ytext.applyDelta(ops, BINDING)
    YQ->>YQ: outbox.push(update) -> 30ms batchTimer
    YQ->>WS: emit("yjs-update", { documentId, epoch, update })
    WS->>WS: TokenBucket.take() + getDocumentAccess() + canEdit()
    WS->>CS: applyClientUpdate(docId, epoch, bytes, userId)
    CS->>LK: withLock -> Redis SET NX PX -> fencing.acquire ($inc collabFence)
    CS->>CS: loadRoom() (seed seq=1 if empty) + Y.applyUpdate(room.ydoc, bytes)
    alt Duplicate / no-op update
      CS->>LK: assertHolder(seq, ack-duplicate, w:majority)
      CS-->>WS: { ok: true, relay: false, duplicate: true }
    else New state changes
      CS->>LK: assertHolder(seq, append-claim, w:1)
      CS->>DB: CollabUpdate.create({ documentId, epoch, seq, update })
      CS->>LK: assertHolder(seq, append-commit, w:majority)
      CS->>CS: scheduleMaterialize (1000ms) + compactLocked if rows >= 100
      CS-->>WS: { ok: true, relay: true }
      WS-->>YQ: ack({ ok: true }) & socket.to(docId).emit("yjs-update")
    end
```

---

## Diagram 7: Distributed Lock & Two-Layer MongoDB Fencing Flow

- Source: [`diagrams/mermaid/07-fencing-and-lock-flow.mmd`](diagrams/mermaid/07-fencing-and-lock-flow.mmd)
- Rendered PNG: [`diagrams/rendered/07-fencing-and-lock-flow.png`](diagrams/rendered/07-fencing-and-lock-flow.png)

```mermaid
flowchart TD
    Req["Locked Operation\n(applyClientUpdate / sync / flush / restore)"]
    LocalQ["Layer 1: coordination.js\nIn-process Promise queue (local Map)"]
    RedisL["Layer 2: Redis Lease\nSET ode:lock:docId token NX PX 15000\nRenew every TTL/3; Fail closed if down"]
    FenceAcq["Layer 3a: fencing.acquire(docId)\n$inc collabFence in MongoDB (w:majority)"]
    ALS["lockContext.run(docId, { fence, enforced })\nStored in AsyncLocalStorage"]
    Claim["Layer 3b: assertHolder(append-claim, w:1)\nCheck collabFence == mine AND restoreCount == epoch"]
    Insert["CollabUpdate.create({ docId, epoch, seq, update })\nUnique partial index {documentId, epoch, seq}"]
    Commit["Layer 3c: assertHolder(append-commit, w:majority)\nProves ownership survived until AFTER insert"]
    Ok["Return { ok: true, relay: true }"]
    Lost["FENCE_LOST / E11000\ndiscardRoom() -> Return { ok: false, code: persist }\n(If keptRow in current epoch: relay:true to peers, no ack)"]

    Req --> LocalQ --> RedisL --> FenceAcq --> ALS --> Claim --> Insert --> Commit --> Ok
    Claim -->|matchedCount != 1| Lost
    Insert -->|E11000 dup seq| Lost
    Commit -->|matchedCount != 1| Lost
```

---

## Diagram 8: Offline Editing, Reconnect Sync & Draft Recovery Flow

- Source: [`diagrams/mermaid/08-offline-sync-and-recovery.mmd`](diagrams/mermaid/08-offline-sync-and-recovery.mmd)
- Rendered PNG: [`diagrams/rendered/08-offline-sync-and-recovery.png`](diagrams/rendered/08-offline-sync-and-recovery.png)

```mermaid
flowchart TD
    Drop["Socket Disconnects"] --> Disc["session.disconnected()\nsynced=false, needsPush=true, gen++"]
    Disc --> EditOff["User Keeps Typing Offline\nY.Doc accumulates updates + 400ms saveDraft()"]
    EditOff -->|Reconnect| Join["socket connect -> join-document"]
    Join --> Sync["yjs-sync(epoch, Y.encodeStateVector(ydoc))"]
    Sync --> Apply["applyRemote(ydoc, serverUpdate)\nPush missing = Y.encodeStateAsUpdate(ydoc, serverSV)"]
    Apply --> Idle["onIdle -> markAcked() -> clearDraft(docId)"]

    Open["Document Open (GET /documents/:id)"] --> LoadD["loadDraft(docId) from localStorage"]
    LoadD --> Class["classifyDraft(draft, serverDoc)"]
    Class -->|none or identical| Ready["clearDraft -> Enable Editor"]
    Class -->|epoch match & hash match| RecDlg["RecoveryDialog (recover)"]
    Class -->|server changed / restored| StaleDlg["RecoveryDialog (stale)"]
    StaleDlg -->|has baseContent| Rebase["rebaseDraft(Delta, base, draft, current)\n3-way OT transform"]
    RecDlg -->|Recover| ApplyDiff["current.diff(draft) -> q.updateContents(change, user)"]
```

---

## Diagram 9: Durable Comment Anchor & Epoch Re-Anchoring Lifecycle

- Source: [`diagrams/mermaid/09-comment-anchor-lifecycle.mmd`](diagrams/mermaid/09-comment-anchor-lifecycle.mmd)
- Rendered PNG: [`diagrams/rendered/09-comment-anchor-lifecycle.png`](diagrams/rendered/09-comment-anchor-lifecycle.png)

```mermaid
flowchart TD
    Select["User Selects Text [index, length]"] --> Make["makeAnchor(ytext, epoch, index, length)\nstart=RelPos(index, assoc=0), end=RelPos(index+len, assoc=-1)"]
    Make --> Post["POST /comments { position, anchor, quote }"]
    Post --> Validate{"validRelative(start/end)\nand sent.epoch == currentEpoch?"}
    Validate -->|No| Err409["400 Invalid / 409 Restored"]
    Validate -->|Yes| SaveC["Comment.create() + emit comments-changed"]
    SaveC --> GetC["GET /comments/:documentId -> collab.resolveComments()"]
    GetC --> EpochChk{"anchor.epoch == room.epoch?"}
    EpochChk -->|Same Epoch| Live["createAbsolutePositionFromRelativePosition()\nFollows concurrent inserts/deletes"]
    Live -->|e > s| Active["position: {index: s, length: e-s}, orphaned: false"]
    Live -->|e <= s or null| Orphan["position: null, orphaned: true (quote preserved)"]
    EpochChk -->|After Restore (New Epoch)| QuoteSearch["findQuote(indexText, c.quote, hint)"]
    QuoteSearch -->|Found| ReAnchor["anchorForRange() -> upgrade Comment anchor"]
    QuoteSearch -->|Not Found| Orphan
```

---

## Diagram 10: Version Restore & Collaboration Epoch Transition Sequence

- Source: [`diagrams/mermaid/10-version-restore-epoch-flow.mmd`](diagrams/mermaid/10-version-restore-epoch-flow.mmd)
- Rendered PNG: [`diagrams/rendered/10-version-restore-epoch-flow.png`](diagrams/rendered/10-version-restore-epoch-flow.png)

```mermaid
sequenceDiagram
    participant UI as VersionViewer.js
    participant Route as versionRoutes.js
    participant Lock as withLock + fencing
    participant Collab as collabService.js
    participant DB as MongoDB
    participant Peers as All Connected Clients

    UI->>Route: POST /documents/:id/versions/:n/restore
    Route->>Lock: withLock(docId)
    Lock->>Collab: flushLocked(docId) (materialize pending updates)
    Lock->>Lock: assertHolder(epoch, restore-claim)
    Lock->>DB: autoSnapshot(pre-restore)
    Lock->>DB: fencing.guardedUpdate($inc restoreCount, content)
    Note over DB: Atomic commit point: epoch changes N -> N+1
    Lock->>DB: createVersion(kind: "restore", restoredFrom: n)
    Lock->>Collab: startEpochLocked(docId, newEpoch)
    Collab->>DB: CollabUpdate.deleteMany({ epoch < newEpoch })
    Route-->>Peers: io.to(docId).emit("document-restored", { restoreCount })
    Peers->>Peers: handleEpochChange() -> stash unsaved draft -> session.reset(newEpoch)
    Peers->>Route: Re-sync on fresh Y.Doc in new epoch
```

---

## Diagram 11: CollabSession Client State Machine

- Source: [`diagrams/mermaid/11-state-machine.mmd`](diagrams/mermaid/11-state-machine.mmd)
- Rendered PNG: [`diagrams/rendered/11-state-machine.png`](diagrams/rendered/11-state-machine.png)

```mermaid
stateDiagram-v2
    [*] --> Joining : socket.connect -> start()
    Joining --> Syncing : join-document ok (role, epoch)
    Joining --> ErrorRetry : timeout / network error
    Syncing --> Saved : yjs-sync ok & no local delta
    Syncing --> Saving : yjs-sync ok & missing.length > 2
    Syncing --> BlockedStale : code == stale (epoch mismatch)
    Syncing --> BlockedRevoked : code == forbidden (onRevoked)
    Saved --> Dirty : local edit -> outbox (30ms batch)
    Dirty --> Saving : _flushOutbox() -> emit yjs-update
    Saving --> Saved : ack ok & idle
    Saving --> BlockedRevoked : code == forbidden (onForbidden)
    Saving --> ErrorRetry : timeout / persist / rate error
    ErrorRetry --> Syncing : backoff timer (2s, 5s, 10s, 30s) -> sync()
    Saved --> OfflineIdle : socket disconnect (conn=offline)
    Dirty --> OfflineDirty : socket disconnect (needsPush=true)
    Saving --> OfflineDirty : socket disconnect (needsPush=true)
    OfflineIdle --> Joining : socket reconnect -> start()
    OfflineDirty --> Joining : socket reconnect -> start()
    BlockedStale --> Joining : handleEpochChange() -> reset(newEpoch)
```

---

## Diagram 12: Phase 6 HttpOnly Refresh Rotation & Theft Detection Flow

- Source: [`diagrams/mermaid/12-session-security-flow.mmd`](diagrams/mermaid/12-session-security-flow.mmd)
- Rendered PNG: [`diagrams/rendered/12-session-security-flow.png`](diagrams/rendered/12-session-security-flow.png)

```mermaid
flowchart TD
    SignIn["POST /auth/google (verified ID token + single-use nonce)"] --> CreateS["sessions.create()\n15m Access JWT (in JS memory only)\nSet-Cookie __Secure-ode_rt (Path=/auth, HttpOnly)"]
    CreateS --> ApiCall["API Call: Authorization Bearer <accessToken>"]
    ApiCall -->|401 Expired| Refresh["POST /auth/refresh\ncredentials: include + X-ODE-CSRF: 1"]
    Refresh --> CSRF{"X-ODE-CSRF==1 and\nOrigin allowed?"}
    CSRF -->|No| Deny403["403 Forbidden"]
    CSRF -->|Yes| Rotate["Atomic Session.findOneAndUpdate\nMatch _id=sid & refreshHash=sha(secret)\nSet prevHash=refreshHash, refreshHash=sha(next)"]
    Rotate -->|Matched| IssueNew["Set-Cookie new secret + new 15m Access JWT"]
    Rotate -->|Not Matched| Grace{"prevHash matched within\nREFRESH_GRACE_MS (10s)?"}
    Grace -->|Yes (Multi-Tab Race)| Retry409["409 { retry: true } -> Client sleeps 800ms & retries"]
    Grace -->|No (Token Replayed)| Theft["Session.findOneAndDelete + clearCookie\nio.endUserSessions() -> 401 Session ended"]
```

---

## Diagram 13: Testing & Quality Engineering Pyramid

- Source: [`diagrams/mermaid/13-testing-pyramid.mmd`](diagrams/mermaid/13-testing-pyramid.mmd)
- Rendered PNG: [`diagrams/rendered/13-testing-pyramid.png`](diagrams/rendered/13-testing-pyramid.png)

```mermaid
flowchart TB
    L4["E2E & Chaos / Load Verification\nqa/*.js (Playwright 2-instance smokes) + backend/load/failures.js (12 fault scenarios)"]
    L3["Cluster & HA Integration Tests (18 files)\nbackend/test/integration/*.test.js (Real mongod replset + 3 Redis + 3 Sentinels)"]
    L2["In-Process API & Socket Tests (13 files)\nbackend/test/*.test.js (node:test + fakeModels + real HTTP/Socket.IO/Yjs)"]
    L1["Frontend Unit & Component Tests (7 suites)\nfrontend/src/__tests__/*.test.js (Jest + React Testing Library + jsdom)"]
    CI["GitHub Actions CI (.github/workflows/ci.yml)\nBackend Unit -> Integration (skips=fail) -> Frontend Test+Build -> Docker Compose Smoke"]

    L1 --> L2 --> L3 --> L4 --> CI
```

---

## Diagram 14: Production & Development Debugging Decision Tree

- Source: [`diagrams/mermaid/14-debugging-decision-tree.mmd`](diagrams/mermaid/14-debugging-decision-tree.mmd)
- Rendered PNG: [`diagrams/rendered/14-debugging-decision-tree.png`](diagrams/rendered/14-debugging-decision-tree.png)

```mermaid
flowchart TD
    Start["Incident or Bug Symptom"] --> Q1{"Login button blank\nor sign-in fails?"}
    Q1 -->|Yes| A1["Check REACT_APP_GOOGLE_CLIENT_ID,\nAdBlocker/Brave Shields, Authorized Origins,\nand backend GOOGLE_NONCE / CLIENT_ORIGIN"]
    Q1 -->|No| Q2{"GET /ready returns 503?"}
    Q2 -->|mongo: down| A2["Check MONGO_URI, replset primary election,\nand majority availability (2 of 3 members)"]
    Q2 -->|redis: down| A3["Check Redis primary & Sentinel quorum;\ncheck -failover-abort-no-good-slave in Sentinel logs"]
    Q2 -->|200 ready| Q3{"Edits fail with persist /\nFENCE_LOST / LOCK_TIMEOUT?"}
    Q3 -->|Yes| A4["Check collab_fence_lost_total in /metrics,\nMongo primary health, Redis lock latency, GC pauses"]
    Q3 -->|No| Q4{"PDF export returns 503?"}
    Q4 -->|Yes| A5["Check render-proxy -> renderer /health,\nPDF_RENDERER_TOKEN, PDF_CONCURRENCY (default 2)"]
    Q4 -->|No| Q5{"Comments / History stale\nor wrong role?"}
    Q5 -->|Yes| A6["Check socket.io Redis adapter pub/sub health,\ncollab.flush(), and Document.restoreCount epoch"]
```

---

