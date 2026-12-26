# Chapter 11 — Testing & Quality Engineering

## 1. Testing Pyramid Diagram

![Testing & Quality Engineering Pyramid](diagrams/rendered/13-testing-pyramid.png)

*Source: [diagrams/mermaid/13-testing-pyramid.mmd](diagrams/mermaid/13-testing-pyramid.mmd)*

---

## 2. Complete Test Suite Inventory

### 2.1 Frontend Unit & Component Tests (`frontend/src/__tests__/`)
Runner: Jest via `react-scripts test --watchAll=false` (with `jsdom`, `@testing-library/react`, `@testing-library/jest-dom`, and `setupTests.js` polyfilling `globalThis.crypto` for `yjs`/`lib0`).
1. `auth.test.js` (72 lines): Tests cookie refresh on load (`credentials: "include"`, `X-ODE-CSRF`), legacy `ode_auth` migration & removal, `401` no-retry-storm, `409` race retry, `signOut` `/auth/logout` call, and `api()` transparent refresh-on-401.
2. `collab.test.js` (527 lines): Uses `FakeQuill` + `quill-delta` + mocked socket to test `bindQuill` round-trips, trailing `\n` preservation, `CollabSession` 30 ms batching, disconnect/reconnect state-vector sync, stale epoch blocking, forbidden handling, and `rebaseDraft` 3-way OT merges.
3. `anchor.test.js` (70 lines): Tests `makeAnchor`, `resolveAnchor`, edge insertions staying outside, interior insertions growing the anchor, partial/full deletion (`orphaned`), concurrent replica convergence, and `withLivePositions`.
4. `drafts.test.js` (64 lines): Tests `saveDraft`/`loadDraft`/`clearDraft`, corrupt JSON cleanup, `QuotaExceededError` safety, `pruneDrafts` (30-day & 20-cap), and `classifyDraft` verdicts.
5. `commentThreads.test.js` (74 lines): Tests `SidePanel` open/resolved filtering, badge counting open threads only, resolve/re-open handlers, two-step delete confirmation, and author/owner-only delete visibility.
6. `share.test.js` (81 lines): Tests `ShareModal` role selectors, optimistic `PATCH` + rollback on `403`, ownership transfer confirmation dialog, and inviting with `commenter` role.
7. `ui.test.js` (53 lines): Tests `Dialog`/`ConfirmDialog` ARIA modal + Escape handling, `Menu` keyboard/open/close, and `initialsOf`/`findMatches`/`countWords`/`timeAgo`.

### 2.2 Backend Unit / In-Process Tests (`backend/test/*.test.js`)
Runner: `node --test "test/*.test.js"`. Uses `test/helpers/fakeModels.js` (in-memory Mongoose stand-ins) paired with **real Express, real HTTP servers, real Socket.IO, and real Yjs** (`test/helpers/harness.js` `YClient`).
- `converters.test.js`: Pure function tests for `deltaToHtml`, `javascript:` link blocking, `deltaToMarkdown`, `safeFilename`, malformed inputs.
- `api.test.js`: CRUD, role permissions, stranger `404` stealth, XSS escaping in exports.
- `collab.test.js` (via `scenarios/collabScenarios.js`): Multi-client Yjs convergence, offline edits, reconnects, backend restarts.
- `roles.test.js`: Owner-only role changes, live socket `role-changed` downgrade/upgrade, collaborator removal (`access-revoked`), ownership transfer.
- `versions.test.js`: Checkpoint creation, pagination, diff comparison, restore epoch transition (`document-restored`), snapshot interval policies.
- `anchors.test.js`: `Y.RelativePosition` survival across concurrent edits, partial/full deletion orphaning, restore quote re-anchoring.
- `commentsWorkflow.test.js`: Comment create/reply/resolve/re-open/delete permissions, `comments-changed` socket events, malformed IDs returning `404`.
- `dashboard.test.js`: Listing without `content`, per-user `starred`, `duplicate`.
- `security.test.js`: Helmet headers, conditional HSTS (`TLS_TERMINATED=1`), CORS allowlist, separate `/auth/refresh` vs `/auth` rate limiters, 413/400 JSON error formatting, `logger.js` secret scrubbing.
- `observability.test.js`: `/health`, `/ready`, `/metrics` JSON & Prometheus format, `METRICS_TOKEN`.
- `pdfExport.test.js` & `rendererService.test.js`: `buildHtml` SSRF neutralization, remote renderer status/type/magic-byte validation, `renderer/server.js` auth & size limits.
- `hardening5d.test.js`: Production config checks (`production.js`), OAuth nonce replay, `TRUST_PROXY` IP extraction.

### 2.3 Real-Database & Cluster Integration Suites (`backend/test/integration/*.test.js`)
Runner: `npm run test:integration` (requires `MONGOD_BIN` or `MONGO_TEST_URI`, plus `redis-server` on `PATH` / `REDIS_BIN`; CI fails if any test is skipped!).
18 suites covering real MongoDB (`mongo.test.js`, `versionIndex.test.js`, `commentAnchors.test.js`, `commentThreads.test.js`, `ownershipTransfer.test.js`, `listFlush.test.js`, `googleAuth.test.js`, `sessions.test.js`), real Redis & Sentinels (`coordination.test.js`, `cluster.test.js`, `fencing.test.js`, `relayRecovery.test.js`, `observability.test.js`, `sentinelClientSupervisor.test.js`, `sentinelFailover.test.js`, `sentinelPremise.test.js`), replica-set failover (`replset.test.js`), and backup/restore (`disasterRecovery.test.js`).

### 2.4 End-to-End Browser & HA Scripts (`qa/`)
- Single-process smoke: `backend/test/e2e-server.js` + `qa/browser-smoke.js` + `qa/browser-smoke-phase2.js` (uses Playwright + `ode_auth` legacy-token init script + `:3002` fault control port `/block`, `/unblock`, `/restart`).
- Cluster browser smokes: `qa/browser-smoke-cluster.js`, `qa/browser-comments.js`.
- Stack & HA verification: `qa/process-stack.js`, `qa/stack-smoke.js`, `qa/browser-deploy.js`, `qa/ha-failover.js`, `qa/ha-resilience.js`, `qa/ha-partition.js`, `qa/tls-verify.js`, `qa/google-real-verify.js`.

---

## 3. Continuous Integration (`.github/workflows/ci.yml`)

CI executes 4 jobs on `ubuntu-22.04` with Node 22:
1. **`backend`**: Installs `poppler-utils`, runs `npm test` with `PUPPETEER_EXECUTABLE_PATH=/usr/bin/google-chrome`, **fails if any test skipped**, runs `npm audit --omit=dev --audit-level=critical`.
2. **`integration`**: Installs `redis-server` + MongoDB `7.0.14`, runs `npm run test:integration`, **fails if any test skipped**.
3. **`frontend`**: Runs `CI=true npx react-scripts test --watchAll=false` and `CI=true npm run build` (ESLint warnings fail the build).
4. **`images`**: Builds `docker compose -f docker-compose.yml -f deploy/docker-compose.smoke.yml` and runs `qa/stack-smoke.js`, verifying `backend1` stops cleanly with exit code `0` and releases all `ode:lock:*` keys in Redis.

---

## 4. Honest Test Execution Report (Current Environment)

- **Executed in This Session (Sandboxed macOS)**:
  - `node --test backend/test/converters.test.js` → **5/5 passed** (`deltaToHtml`, XSS `javascript:` blocking, `deltaToMarkdown`, `safeFilename`, malformed inputs).
  - Full `npm test --prefix backend` and headless Chrome / socket-listening tests failed inside the restricted sandbox due to macOS sandbox port-binding and Keychain (`SecItemCopyMatching failed -50`) restrictions — **not** claimed as passing from this run.
- **Historical Results Recorded in `FINAL_PRODUCT_AUDIT.md`** (archived from prior full-access run):
  - Backend unit: 124 pass, 0 fail, 0 skipped.
  - Frontend unit: 61 pass, 0 fail (7 suites); production build compiled.
  - Real `mongod` + `redis-server` integration (18 files): all passed.
  - Playwright smokes: `browser-smoke-cluster` 31/31, `browser-comments` 25/25, `browser-smoke` 32/32, `browser-smoke-phase2` 51/51.
  - Unverified externally: Real Google OAuth consent flow, shipped Docker images on Docker Hub, `iptables` partitions, TLS, Trivy.

---

## Cross-References
- Previous: [Chapter 10 — Performance & Optimization](10-performance.md)
- Next: [Chapter 12 — Complete Engineering Interview Preparation](12-interview-preparation.md)
