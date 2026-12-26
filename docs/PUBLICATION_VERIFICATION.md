# Publication Verification Report

**Date:** 2026-12-26
**Environment:** macOS (local workstation), Node.js

---

## 1. Frontend Verification

| Check | Command | Result |
| --- | --- | --- |
| Unit & component tests | `CI=true npm test -- --watchAll=false` | **PASS** — 7/7 test suites, 61/61 tests passed (2.9s) |
| Production build | `npm run build` | **PASS** — Compiled successfully (`main.2886df14.js` 202.39 kB gzipped, `main.0b32ba87.css` 13.74 kB gzipped) |

*Note:* Non-fatal deprecation warnings from `react-scripts` (`babel-preset-react-app` / `fs.F_OK`) and `ReactDOMTestUtils.act` in `auth.test.js`.

## 2. Backend Verification

| Check | Command | Result |
| --- | --- | --- |
| Security test suite | `node --test test/security.test.js` | **PASS** — 11/11 tests passed (3.7s) |
| Full unit test suite | `npm test` | **PARTIAL** — Most tests ran; `test/rendererService.test.js` failed with HTTP `500` when testing remote PDF rendering without a live headless renderer/Chrome service |

## 3. Security Scan

| Check | Command | Result |
| --- | --- | --- |
| Candidate repo secret scan | `gitleaks detect --source . --no-git --redact --verbose` | **PASS (with 2 documented test-fixture hits)** — 0 real credentials, 0 `.env` files |

## 4. Known Limitations & Skipped Checks

- **Live integration / HA checks:** Full Docker Compose, MongoDB replica set, Redis Sentinel failover, and Playwright/browser E2E screenshot capture were not re-run during this publication step because external services and synthetic OAuth sessions were not started.
- **PDF renderer unit tests:** `backend/test/rendererService.test.js` requires a live Chromium/renderer backend capable of rendering PDFs; without it, the endpoint returns `500`.
- **Legacy remote directories:** `client/` and `server/` from the original GitHub repository were preserved unchanged for history safety and are not part of the active build.
