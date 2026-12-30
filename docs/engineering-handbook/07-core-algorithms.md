# Chapter 07 — Core Algorithms & Distributed Systems Mechanics

This chapter teaches every complex algorithm and distributed-systems mechanism in **Docs / ODE** using a structured 10-part learning framework designed for independent mastery:
**Simple explanation → Why necessary → Real-world analogy → Technical explanation → Actual project implementation → Step-by-step execution → Diagram → Worked example → Common mistakes → Interview explanation.**

---

## 1. Yjs CRDT Synchronization & Idempotent Log Compaction

### 1.1 Simple Explanation
Yjs lets two or more people type in the same document at the same time—even while offline—and automatically merges everyone's text into the exact same final document without anyone overwriting someone else's words.

### 1.2 Why This Concept Is Necessary
In a naive editor where clients send full text (`PUT /documents/:id`), if Alice adds a header at the top and Bob fixes a typo at the bottom simultaneously, whoever saves second wipes out the other person's change. Even sending character indices (`insert "hi" at index 5`) breaks if Alice inserts 3 characters before index 5 while Bob's message is in flight.

### 1.3 Real-World Analogy
Imagine two editors marking up copies of the same printed manuscript using numbered sticky notes tied to *specific existing letters* ("insert 'very ' right after Alice's 4th letter 'g'"), rather than page/line numbers. When they meet, they can apply each other's sticky notes in *any* order and always end up with the exact same manuscript.

### 1.4 Technical Explanation
Yjs implements a **State-Based / Operation-Based Sequence CRDT** (the YATA algorithm). Every character or formatting attribute inside `Y.Text` is an immutable **Item** identified globally by `(clientID, clock)` with pointers to its left and right neighbors at insertion time.
- **Commutativity & Idempotence**: Applying updates `U1` then `U2` produces the identical `Y.Doc` as `U2` then `U1`, and applying `U1` twice is a no-op (`Y.applyUpdate`).
- **State Vectors**: A map `{ clientID -> nextExpectedClock }` (`Y.encodeStateVector(ydoc)`). Diffing two state vectors via `Y.encodeStateAsUpdate(ydoc, remoteStateVector)` transmits *only* the missing operations.

### 1.5 Actual Project Implementation
- **Client**: `frontend/src/lib/collabSession.js` (`CollabSession`: `sync()`, `_local()`, `_flushOutbox()`, `_onRemote`) and `frontend/src/lib/yQuill.js` (`bindQuill`, `applyRemote`).
- **Server**: `backend/src/services/collabService.js` (`loadRoom()`, `sync()`, `applyClientUpdate()`, `compactLocked()`, `seedDelta()`).

### 1.6 Step-by-Step Execution
1. **Local Edit**: `yQuill` translates Quill Delta into `ytext.applyDelta(delta.ops)` (`BINDING` origin). `CollabSession` pushes binary update bytes into `outbox` and batches for `30 ms` (`BATCH_MS`).
2. **Server Persistence**: `collabService.applyClientUpdate` acquires the document lock, loads/catches up `room.ydoc` from `CollabUpdate`, applies the binary update (`"remote"` origin), checks `changed || pending` (to skip duplicate replays), persists to MongoDB `CollabUpdate`, and returns `{ ok: true, relay: true }`.
3. **Reconnect Sync (`yjs-sync`)**: Client sends `Y.encodeStateVector(this.ydoc)`. Server calls `Y.encodeStateAsUpdate(room.ydoc, sv)` and sends back missing server updates + server's `stateVector`. Client applies server updates (`REMOTE` origin) and computes `missing = Y.encodeStateAsUpdate(this.ydoc, res.stateVector)`. If `missing.length > 2` (empty update is 2 bytes), client pushes `missing` back via `yjs-update`.
4. **Compaction (`compactLocked`)**: When `room.rows >= COLLAB_COMPACT_EVERY` (`100`) or when all editors leave across the cluster (`release(..., { clusterEmpty: true })`), the server calls `Y.mergeUpdates(rows)` into a single row at `seq = previousSeq + 1`, inserts it under `assertHolder`, and deletes the old rows.

### 1.7 Diagram
![Live Collaborative Edit & Yjs Persistence Pipeline](diagrams/rendered/06-realtime-collab-pipeline.png)

### 1.8 Worked Example
- Initial text: `"hi\n"` (server seed `(client=S, clock=0..2)`).
- Alice (offline) inserts `"!"` after `'i'` → `(client=A, clock=0)`, local text `"hi!\n"`, state vector `{ S:3, A:1 }`.
- Bob (online) inserts `"Oh "` at index 0 → `(client=B, clock=0..2)`, server text `"Oh hi\n"`, state vector `{ S:3, B:3 }`.
- Alice reconnects and sends `{ S:3, A:1 }` in `yjs-sync`. Server returns only `{ B:0..2 }` (`"Oh "`) + server SV `{ S:3, B:3 }`. Alice applies `"Oh "`, computes `missing = { A:0 }` (`"!"`), and sends it. Both converge to `"Oh hi!\n"`.

### 1.9 Common Mistakes
- **Forgetting Quill's trailing `\n`**: `seedDelta()` (`collabService.js:45-53`) appends `\n` if missing, and `ytext.applyDelta(ops)` keeps default `sanitize: true` so `Y.Text` and Quill indices match 1:1.
- **Forgetting `Buffer.from(v.buffer, v.byteOffset, v.byteLength)`**: `asBytes()` (`collaborationSocket.js:23-29`) slices exact bounds; reading `v.buffer` directly corrupts sliced views.
- **Deleting old `CollabUpdate` rows before inserting the compacted row**: `compactLocked()` inserts first and deletes only after `assertHolder(..., "compact-commit")`.

### 1.10 Interview Explanation
"We use Yjs `Y.Text` paired directly with Quill 2 Deltas (`yQuill.js` is just 53 lines). Clients batch edits for 30 ms and sync via compact state vectors on reconnect (`yjs-sync`), skipping empty 2-byte diffs. On the server, updates are written idempotently to an append-only `CollabUpdate` log and compacted every 100 updates via `Y.mergeUpdates`—inserting the merged snapshot before deleting old rows so crashes leave redundant idempotent data rather than data loss."

---

## 2. Three-Way Operational Transformation (OT) for Offline Draft Rebasing

### 2.1 Simple Explanation
When you edit offline, close the browser, and reopen it later *after* teammates edited the same document, three-way rebasing automatically slides your offline edits into the right spots on top of your teammates' newer text instead of overwriting their work.

### 2.2 Why This Concept Is Necessary
While a tab stays open, `Y.Doc` in RAM holds CRDT item IDs and merges automatically. Once the tab closes, `localStorage` only saves plain Quill Delta JSON (`{ ops: [...] }`), which has **no Yjs CRDT clocks or item IDs**. Applying `current.diff(draft)` directly would erase teammates' newer edits.

### 2.3 Real-World Analogy
You download v1 of a recipe, cross out "salt" and write "sea salt" offline. Meanwhile, your co-chef adds a new "Prep" paragraph at the top of the recipe (v2). Instead of replacing v2 with your v1 copy (deleting the Prep paragraph), a smart assistant looks at what *you* changed relative to v1 and applies only that change at the shifted line in v2.

### 2.4 Technical Explanation
Operational Transformation (`Delta.transform(otherDelta, priority)`) shifts positional `retain`/`insert`/`delete` operations in `mine = base.diff(draft)` against concurrent operations in `theirs = base.diff(current)`. Setting `priority = true` resolves same-index ties cleanly so `current.compose(theirs.transform(mine, true))` integrates both diffs.

### 2.5 Actual Project Implementation
- `frontend/src/lib/drafts.js`: `saveDraft`, `hashContent` (canonical key-sorted JSON + FNV-1a 32-bit hash), `classifyDraft`, and `rebaseDraft(Delta, baseOps, draftOps, currentOps)`.
- `frontend/src/TextEditor.js`: `writeDraftNow` (throttled `400 ms`), `markAcked` (`lines 224-234`), `recoverDraft` (`lines 721-756`).

### 2.6 Step-by-Step Execution
1. Every time `CollabSession` confirms idle (`markAcked`), `TextEditor` clears `ode_draft_v1:<id>`, hashes content (`MAX_HASH_LENGTH = 500,000` chars), and saves `ackedContentRef` if `< MAX_BASE_LENGTH` (`200,000` chars).
2. On unsaved changes, `writeDraftNow` saves `{ content, baseHash, baseContent, epoch, savedAt }` to `localStorage`.
3. On document reopen (`TextEditor.js:365-368`), `classifyDraft(found, serverDoc)` checks:
   - `identical` → clear draft.
   - `draft.epoch !== server.restoreCount` → `stale` (`reason: "restored"`).
   - `hashContent(server.content) === draft.baseHash` → `recover` (safe fast-forward).
   - Otherwise → `stale` (`reason: "newer-server"`).
4. If the user clicks **"Merge my changes"** in `RecoveryDialog`: `TextEditor.js:734` creates a safety checkpoint (`POST /versions`), then computes `rebaseDraft(Delta, base.ops, draft.ops, current.ops)` and applies it via `q.updateContents(change, "user")` so it travels over Yjs to all collaborators.

### 2.7 Diagram
![Offline Editing, Reconnect Sync & Draft Recovery](diagrams/rendered/08-offline-sync-and-recovery.png)

### 2.8 Worked Example
- `base`: `"Hello world\n"`
- `draft` (your offline tab): `"Hello brave world\n"` → `mine = retain(6).insert("brave ")`
- `current` (teammate saved): `"Hi! Hello world\n"` → `theirs = insert("Hi! ")`
- `theirs.transform(mine, true)` shifts `retain(6)` by `+4` → `retain(10).insert("brave ")`.
- Applying to `current` produces `"Hi! Hello brave world\n"`.

### 2.9 Common Mistakes
- **Hashing uncanonical JSON**: `{ bold: true, italic: true }` vs `{ italic: true, bold: true }` would falsely look `stale` without `canonical()` sorting keys (`drafts.js:80-84`).
- **Auto-applying stale drafts silently**: ODE locks the editor and requires explicit confirmation in `RecoveryDialog` (`dismissible={false}`), saving a checkpoint first.

### 2.10 Interview Explanation
"While live tabs use Yjs CRDTs, closed-tab `localStorage` drafts store plain Quill Delta JSON alongside an FNV-1a hash and optional `baseContent` of the last server-confirmed state. On reopen, `classifyDraft` detects if the server moved ahead; if so, `rebaseDraft` runs 3-way OT (`theirs.transform(mine, true)`) after saving a safety checkpoint so the user's offline edits merge cleanly onto teammates' work."

---

## 3. Durable Comment Anchors (`Y.RelativePosition`) & Cross-Epoch Re-Anchoring

### 3.1 Simple Explanation
Comments stay pinned to the exact phrase you highlighted even while other people insert or delete paragraphs above it—and if someone restores an older version of the document, the server finds the quoted phrase again so comments aren't lost.

### 3.2 Why This Concept Is Necessary
Storing `{ index: 120, length: 10 }` breaks immediately when another user types 5 characters at index 10: the comment highlight drifts to the wrong words.

### 3.3 Real-World Analogy
Instead of writing "the 5th word on page 2" (which breaks if a paragraph is added on page 1), you clip physical tags onto the *first* letter and *last* letter of the word itself. Wherever that word moves on the page, the two tags move with it.

### 3.4 Technical Explanation
`Y.createRelativePositionFromTypeIndex(ytext, index, assoc)` encodes a reference to the underlying CRDT item ID rather than an integer offset:
- `start` uses `assoc = 0` (sticks to the character *at* `index`: insertions right before `index` push `start` right, staying outside the comment).
- `end` uses `assoc = -1` (sticks to the character *before* `index + length`: insertions right after `end` stay outside, while insertions *inside* `[start, end)` expand the range).
- Because image embeds take **1 index unit** in Quill and `Y.Text` while `ytext.toString()` omits them, `indexText()` (`collabService.js:450-453`) maps non-string inserts to `\uFFFC` (`EMBED`) so indices never drift after images.

### 3.5 Actual Project Implementation
- `frontend/src/lib/commentAnchor.js`: `makeAnchor`, `resolveAnchor`, `withLivePositions`.
- `backend/src/routes/commentRoutes.js` & `backend/src/services/collabService.js:419-534`: `validRelative`, `resolveComments`, `anchorForRange`, `findQuote`.

### 3.6 Step-by-Step Execution
1. User selects text `[index, length]` and submits comment. `TextEditor.js:824` computes `makeAnchor(ytext, epoch, index, length)` and `quote` from the user's local `Y.Doc`.
2. `POST /comments` validates base64 round-trip (`validRelative`) and verifies `sent.epoch === currentEpoch` (returning `409` if a restore happened meanwhile).
3. On `GET /comments/:documentId` (`collabService.resolveComments`):
   - **Same epoch**: Resolves `start` (`a`) and `end` (`b`) via `Y.createAbsolutePositionFromRelativePosition`. If `b > a`, returns `{ position: { index: a, length: b - a }, orphaned: false }`. If `b <= a` or `null`, marks `orphaned: true` while keeping `quote`.
   - **Different epoch (post-restore)**: Calls `findQuote(indexText, c.quote, stored.index)` to locate the closest match, builds a fresh-epoch anchor (`anchorForRange`), and persists the upgrade to MongoDB.
4. In the browser, `TextEditor.js:619-640` throttles `withLivePositions` every `250 ms` on `ydoc` `"update"` and resolves synchronously in `focusComment()` (`line 873`) so clicking a comment right after a remote edit jumps to the exact live position.

### 3.7 Diagram
![Durable Comment Anchor & Epoch Re-Anchoring Lifecycle](diagrams/rendered/09-comment-anchor-lifecycle.png)

### 3.8 Worked Example
- Document: `"alpha BETA gamma\n"`, user selects `"BETA"` (`index=6, length=4`).
- `start` binds to `'B'` (`assoc=0`); `end` binds to `'A'` (`assoc=-1`).
- Collaborator inserts `"0123 "` at `0`, another types `"xx"` inside `"BETA"`, another types `"<<"` right after `'A'`.
- Result: `start` resolves to `11`, `end` resolves to `17` → `"BExxTA"`, keeping edge insertions (`">>"`, `"<<"`) outside!

### 3.9 Common Mistakes
- **Using `assoc = 0` for `end`**: Causes typing immediately *after* the commented word to swallow new text into the comment.
- **Using `ytext.toString().slice()` instead of `indexText(ytext)`**: Causes off-by-N drift whenever images appear before a comment.
- **Computing the anchor on the server from raw integers**: Races with concurrent edits while the user is typing their comment in the sidebar.

### 3.10 Interview Explanation
"Comments anchor to Yjs `RelativePosition`s (`assoc=0` at start, `assoc=-1` at end) captured from the author's local `Y.Doc` at selection time and validated server-side. Embeds are normalized to `\uFFFC` so Quill and Yjs indices align 1:1. Across version restores (new `Y.Doc` epochs), the server re-anchors comments automatically via closest-occurrence `quote` matching (`findQuote`), marking deleted spans as `orphaned` without ever deleting thread history."

---

## 4. Distributed Locking & Durable MongoDB Fencing Tokens

### 4.1 Simple Explanation
When multiple backend servers share the same documents, only one server at a time should append to a document's edit log. Redis gives servers a fast "talking stick" (lock), while MongoDB checks a permanent serial number (`collabFence`) so a server that froze and lost the talking stick can never accidentally write out of turn.

### 4.2 Why This Concept Is Necessary
A Redis lease (`SET NX PX 15000`) is **advisory**, not absolute truth:
1. **Process Pause**: Node can pause (GC, CPU starvation) for 16 seconds right before `CollabUpdate.create`. Its Redis lock expires, Server B acquires the lock and writes, and then Server A wakes up and writes stale state.
2. **Redis Failover**: Redis replication is asynchronous; a promoted Redis replica can lose the lock key immediately and hand a fresh lock to Server B while Server A is still working (`sentinelPremise.test.js`).

### 4.3 Real-World Analogy
Think of a hotel room keycard (Redis lease) vs. the front desk's master key ledger (MongoDB `collabFence`). Even if a guest copied an old keycard before checkout or the keycard machine rebooted, the door lock itself advances its internal generation counter (`collabFence`) whenever a new guest checks in—instantly rejecting every older keycard.

### 4.4 Technical Explanation
ODE implements Martin Kleppmann's **fencing token** pattern across three layers:
1. **Local Queue (`coordination.js` `local` Map)**: Serializes coroutines inside the same Node process with zero Redis RTTs.
2. **Redis Lease (`acquireRemote`)**: `SET ode:lock:<id> <16B-token> NX PX 15000`, renewed every `TTL / 3` (`5 s`) via Lua compare-and-expire, released via Lua compare-and-delete (`RELEASE`). If Redis is configured and unreachable (`disableOfflineQueue: true`), locking **fails closed** immediately.
3. **MongoDB Durable Fencing (`fencing.js` + `lockContext.js`)**: Right after winning the Redis lease, `fencing.acquire()` runs `Document.findOneAndUpdate({ _id }, { $inc: { collabFence: 1 } }, { writeConcern: { w: "majority" } })` and stores `{ fence, enforced: true }` in Node's `AsyncLocalStorage` (`lockContext`). Every write is conditional on `collabFence == mine` and `restoreCount == epoch`, backed by a second fence: the partial unique index `{ documentId: 1, epoch: 1, seq: 1 }` on `CollabUpdate`.

### 4.5 Actual Project Implementation
- `backend/src/services/coordination.js`: `withLock`, `withRemote`, `acquireRemote`, `connectStandalone`, `connectSentinel`, `supervise`, `drain`, `shutdown`.
- `backend/src/services/fencing.js`: `acquire`, `holder`, `assertHolder`, `guardedUpdate`, `FenceLostError`.
- `backend/src/services/lockContext.js`: `AsyncLocalStorage` propagation.
- `backend/src/services/collabService.js:272-296`: Claim-Insert-Commit sequence.

### 4.6 Step-by-Step Execution
1. Caller invokes `coordination.withLock(docId, fn)`.
2. Local queue awaits previous promise for `docId`.
3. `acquireRemote` obtains Redis `ode:lock:<docId>` with random 16-byte token.
4. `fencing.acquire(docId)` atomically increments `Document.collabFence` (`w: "majority"`).
5. `lockContext.run(docId, lock, fn)` executes `fn(lock)` with `fence` bound in `AsyncLocalStorage`.
6. Inside `applyClientUpdate`:
   - `assertHolder(..., "append-claim", { durable: false })` (`w: 1`) verifies `collabFence == mine && restoreCount == epoch` and sets `$max: { collabHeadSeq: seq }`.
   - `CollabUpdate.create({ documentId, epoch, seq, update })` inserts under unique `{ documentId, epoch, seq }`.
   - `assertHolder(..., "append-commit")` (`w: "majority"`) verifies ownership survived until *after* the insert.
7. If `FENCE_LOST` or `E11000` occurs: `discardRoom(docId)` clears memory; `discardDeadEpochRow()` deletes the row if the epoch moved; otherwise `keptRow = true` sets `relay: true` so peers still receive the valid idempotent row while the sender gets `{ ok: false, code: "persist" }` and recovers cleanly via `sync()`.

### 4.7 Diagram
![Distributed Lock & Two-Layer MongoDB Fencing Flow](diagrams/rendered/07-fencing-and-lock-flow.png)

### 4.8 Worked Example
1. Backend 0 acquires Redis lock + `collabFence = 5`, claims `seq = 12`, then receives `SIGSTOP` (`fencing.test.js` H4).
2. Redis lock key vanishes (simulating failover); Backend 1 acquires lock + `collabFence = 6` and reads `seq = 11`.
3. Backend 0 wakes (`SIGCONT`) and tries `CollabUpdate.create(seq=12)` or `append-commit`: `assertHolder` matches `0` documents (`collabFence` 5 != 6) → throws `FenceLostError` → Backend 0 discards its room and refuses the ACK!

### 4.9 Common Mistakes
- **Trusting `lock.lost` boolean alone**: Redis renewal timers may not fire during a CPU freeze, so `lock.lost` (`coordination.js:101`) is only an early exit; MongoDB `assertHolder` is the true authority (`collabService.js:275`).
- **Falling back to unlocked execution when Redis is down**: Causes silent split-brain; ODE fails closed (`coordination.js:111,187`).
- **Running `assertHolder` as a `findOne` read**: A read can hit a stale deposed primary; `$max: { collabHeadSeq: seq }` forces an atomic conditional write (`fencing.js:69-81`).

### 4.10 Interview Explanation
"Redis `SET NX PX` only provides mutual exclusion in the common case—a GC pause or async Redis failover can violate it. So right after winning the Redis lease, our backend increments a monotonic `collabFence` counter in MongoDB (`w: 'majority'`) stored in `AsyncLocalStorage`. Every `CollabUpdate` append executes Claim (`w:1`) → Insert (under unique `{documentId, epoch, seq}`) → Commit (`w:'majority'`), rejecting any stale holder atomically with `FENCE_LOST`."

---

## 5. Append-Only Log Persistence, Lazy Materialization & Epoch Isolation

### 5.1 Simple Explanation
Instead of rewriting the entire document JSON on every keystroke, the server quickly appends tiny binary edits to a log (`CollabUpdate`), updates the full readable document (`Document.content`) lazily once per second (or on demand), and increments an epoch counter (`restoreCount`) whenever an old version is restored so old edits never leak back.

### 5.2 Why This Concept Is Necessary
1. Rewriting multi-megabyte `Document.content` JSON + word counts on every 30 ms edit batch saturates MongoDB I/O.
2. When restoring version 2 over version 10, an offline user still holding edits from version 10 cannot simply merge their CRDT operations—doing so would resurrect deleted paragraphs from version 10!

### 5.3 Real-World Analogy
An accountant writes every transaction immediately into a sequential ledger book (`CollabUpdate`), updates the summary balance sheet (`Document.content`) once a minute or whenever an auditor asks for a report (`flush`), and if the company rolls back to last quarter's audit (`restore`), opens a brand-new ledger volume (`epoch + 1`) so old receipts aren't mixed into the new volume.

### 5.4 Technical Explanation
- **Durability**: `config/db.js` enforces `{ w: "majority", journal: true, readConcernLevel: "majority" }` so acknowledged writes survive `SIGKILL` of the MongoDB primary, and reads never observe uncommitted data from a soon-to-be-deposed primary.
- **Materialization Guard**: `materialize()` updates `Document.content`, `snippet`, `wordCount`, and `collabMaterializedSeq = room.seq` via `fencing.guardedUpdate` matching `{ collabMaterializedSeq: { $lt: room.seq }, restoreCount: epoch, collabFence: mine }`.
- **Epoch Transition**: `versionRoutes.js` `/restore` atomically sets `content` and `$inc: { restoreCount: 1 }` via `guardedUpdate`, calls `startEpochLocked` (`CollabUpdate.deleteMany({ epoch: { $lt: newEpoch } })`), and emits `"document-restored"`. Clients invoke `handleEpochChange` → `CollabSession.reset(newEpoch)` (destroying old `Y.Doc`).

### 5.5 Actual Project Implementation
- `backend/src/config/db.js`, `backend/src/models/CollabUpdate.js`, `backend/src/services/collabService.js`, `backend/src/routes/versionRoutes.js:154-221`, `frontend/src/TextEditor.js:249-272`.

### 5.6 Step-by-Step Execution
1. Edits write to `CollabUpdate` (`seq = 1, 2, ...`) and call `scheduleMaterialize(room)` (`1000 ms`).
2. When a REST reader (`GET /documents/:id`, `/export`, `/versions`) arrives, `withDocumentAccess` calls `collab.flush(id)`, which checks `CollabUpdate.findOne(...).sort({ seq: -1 }) > doc.collabMaterializedSeq` and materializes synchronously if behind.
3. On restore, `withLock` flushes pending edits, calls `autoSnapshot("pre-restore")`, atomically bumps `restoreCount` (`N -> N+1`), creates a `kind: "restore"` `Version`, deletes `< N+1` `CollabUpdate` rows, and broadcasts `"document-restored"`.

### 5.7 Diagram
![Version Restore & Collaboration Epoch Transition Sequence](diagrams/rendered/10-version-restore-epoch-flow.png)

### 5.8 Worked Example
- Document is in `epoch = 0` with text `"v10\n"`. Alice goes offline with `"v10 + unsaved\n"`.
- Bob restores `"v1\n"` → `restoreCount` becomes `1`, `CollabUpdate` rows for `epoch 0` are deleted.
- Alice reconnects and sends `yjs-sync(epoch: 0)` → server sees `0 !== 1` and returns `{ ok: false, code: "stale", restoreCount: 1 }`.
- Alice's `handleEpochChange(1)` stashes `"v10 + unsaved\n"` into `localStorage`, creates a clean `Y.Doc` at `epoch = 1`, syncs `"v1\n"`, and lets Alice decide via `RecoveryDialog`.

### 5.9 Common Mistakes
- **Reusing `Y.Doc` across restores**: Re-merges pre-restore deletions/insertions back into the restored document.
- **Using `readConcern: "local"`**: Can read an uncommitted row on a deposed primary and false-ack a duplicate retry (`config/db.js:9-11`).

### 5.10 Interview Explanation
"We separate fast durable append (`CollabUpdate` with `w:'majority'`) from lazy view materialization (`Document.content` every 1 s, flushed synchronously on REST reads). Restoring a revision atomically increments `Document.restoreCount` (creating a new collaboration epoch), drops older log rows after snapshotting pre-restore state, and forces active clients onto a fresh `Y.Doc` so old edits can never corrupt the restored timeline."

---

## 6. Rotating Refresh Token Security & Theft Detection

### 6.1 Simple Explanation
Access tokens last only 15 minutes and live strictly in browser RAM (never `localStorage`). To keep you logged in, the browser holds a secret `HttpOnly` cookie that changes on every use—if a hacker ever copies and replays an old cookie, the server catches the duplicate and logs out that session everywhere.

### 6.2 Why This Concept Is Necessary
Long-lived JWTs in `localStorage` can be stolen by any XSS script and cannot be revoked cleanly. Static refresh cookies can be copied and used silently alongside the real user.

### 6.3 Real-World Analogy
Imagine a bank vault requiring a single-use paper ticket that is shredded and replaced with a new ticket on every visit. If two people ever show up with yesterday's ticket number, the bank immediately knows a copy was made and locks the vault until the owner re-verifies identity.

### 6.4 Technical Explanation
- **Cookie Scope**: `ode_rt` (prefixed `__Secure-` in prod/HTTPS) has `HttpOnly`, `Path=/auth`, `SameSite=Lax` (configurable), carrying `<32-hex sid>.<64-hex secret>`.
- **Hashed Storage & Atomic Rotation**: `Session` stores only `refreshHash = sha256(secret)` and `prevHash`. `sessions.rotate()` runs one atomic MongoDB aggregation pipeline `findOneAndUpdate`: matching `{ _id: sid, refreshHash: sha(secret), expiresAt: { $gt: now }, absoluteExpiresAt: { $gt: now } }` and setting `prevHash = "$refreshHash"`, `refreshHash = sha(next)`, `rotatedAt = now`.
- **Multi-Tab Race Grace vs. Theft**: Because browser tabs share one cookie jar, two tabs refreshing concurrently can present the just-rotated secret. `sessions.js:57-58` allows a `REFRESH_GRACE_MS` (`10 s`) window returning `409 { retry: true }` (`AuthContext` sleeps `800 ms` and retries). Replaying `prevHash` *after* 10 s atomically deletes the `Session` and invokes `io.endUserSessions(userId)` across all backend instances.

### 6.5 Actual Project Implementation
- `backend/src/services/sessions.js`, `backend/src/models/Session.js`, `backend/src/routes/authRoutes.js`, `backend/src/middleware/auth.js`, `frontend/src/AuthContext.js`, `frontend/src/lib/api.js`.

### 6.6 Step-by-Step Execution
1. `POST /auth/google` verifies Google ID token + `AuthNonce`, creates `Session`, sets `Set-Cookie`, returns 15 m access JWT stored in `api.js` `liveToken`.
2. Proactive timer (at 80% of 15 min = 12 min) or reactive `401` in `apiOnce()` calls `AuthContext.refresh()` under `navigator.locks("ode-refresh")`.
3. `POST /auth/refresh` verifies `csrfOk` (`X-ODE-CSRF: 1` + allowed `Origin`), executes atomic rotation, sets new cookie, returns new 15 m JWT.
4. `POST /auth/logout` clears cookie, increments `User.tokenVersion`, deletes all `Session` docs for `userId`, and closes every live WebSocket across all backend instances (`io.endUserSessions`).

### 6.7 Diagram
![Phase 6 HttpOnly Refresh Rotation & Theft Detection](diagrams/rendered/12-session-security-flow.png)

### 6.8 Worked Example
- Tab A and Tab B both fire `/auth/refresh` with secret `S1` at `t = 0`.
- Tab A's atomic `findOneAndUpdate` swaps `refreshHash: hash(S1) -> hash(S2)`, `prevHash: hash(S1)`, sets cookie `S2`.
- Tab B hits `S1` at `t = 0.05 s`: `rotatedAt` is `< 10 s` ago → server returns `409 { retry: true }`. Tab B waits `800 ms` and sends the browser's updated cookie `S2` → succeeds (`200`, `S3`)!
- If an attacker replays `S1` at `t = 60 s`: `rotatedAt` > `10 s` → `Session.findOneAndDelete` destroys the session and disconnects all sockets!

### 6.9 Common Mistakes
- **Revoking immediately on any `prevHash` reuse without a grace window**: Breaks multi-tab applications (`sessions.test.js:71-77`).
- **Storing refreshed JWT in React state causing `useEffect` reconnect storms**: `AuthContext.js:30` uses `setToken(prev => prev || data.token)` while updating mutable `liveToken`.
- **Omitting `X-ODE-CSRF: 1`**: Would expose `/auth/refresh` to cross-site request forgery when `SameSite=None`.

### 6.10 Interview Explanation
"Access JWTs are 15-minute tokens kept strictly in JS memory (`liveToken`). Sessions live in `HttpOnly`, `Path=/auth` rotating refresh cookies backed by SHA-256 hashes in MongoDB. Rotation uses an atomic single-document `findOneAndUpdate` pipeline: a 10-second `prevHash` grace window handles benign multi-tab races with `409 retry`, while older replays trigger immediate session deletion and cluster-wide WebSocket eviction."

---

## 7. Supporting Algorithms: Word Diffing, Rate Limiting & Delta Converters

| Mechanism | Source | Algorithm & Guards | Complexity & Key Edge Cases |
|---|---|---|---|
| **Word-Level Version Diff** | `backend/src/services/diffService.js` | `diffWordsWithSpace(a, b, { timeout: 4000 })` over `plainText(delta)`. Pairs adjacent `delete` + `insert` with `replaced: true`. | Capped at `MAX_COMBINED_CHARS = 2,000,000` and `4000 ms` (`DiffTooLargeError` → `413`). Fast-path `a === b` check. |
| **Token Bucket Limiter** | `backend/src/utils/tokenBucket.js` | Lazy refill `min(capacity, tokens + dt * refillPerSec)` on `take()`. Returns `0` or exact `retryAfterMs`. | $O(1)$ per check. `connectBuckets` capped at `5000` entries via FIFO eviction (`collaborationSocket.js:63`). |
| **Delta Converters** | `backend/src/services/deltaConverters.js` | `toLines(delta)` splits `\n`, preserves `{ image }` and unknown `{ embed }`. Escapes HTML, restricts URLs (`https:\|mailto:\|data:image/`), whitelists CSS colors, tracks `listStack` up to indent depth 8. | $O(\text{ops})$ linear pass. `safeFilename` strips control/path chars and caps at 80 chars. |

---

## Cross-References
- Previous: [Chapter 06 — Complete Frontend Internals](06-frontend-internals.md)
- Next: [Chapter 08 — Data Flow & Execution Pipelines](08-data-flow.md)
