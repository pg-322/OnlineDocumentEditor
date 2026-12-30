# Chapter 13 — Developer Operations & Troubleshooting Guide

## 1. Local Development Setup (`README.md`)

### Prerequisites
- **Node.js 18+** (CI and Docker images use **Node 22**).
- **MongoDB** (local `mongod` or Atlas URI; replica set `rs0` recommended for production).
- **Google OAuth Web Client ID** (Authorized JavaScript Origins must include `http://localhost:3001` and `http://localhost:3000`).
- **Optional**: Redis 7.2+ (only required when running >1 backend instance), Chromium (only required for local PDF export without `PDF_RENDERER_URL`).

### Quick Start
```bash
# 1. Configure environment files
cp backend/.env.example backend/.env      # MONGO_URI, JWT_SECRET, GOOGLE_CLIENT_ID, CLIENT_ORIGIN
cp frontend/.env.example frontend/.env    # REACT_APP_GOOGLE_CLIENT_ID, REACT_APP_API_BASE_URL, REACT_APP_SOCKET_URL

# 2. Start Backend (http://localhost:3000)
cd backend && npm install && npm start

# 3. Start Frontend on port 3001 (avoids port 3000 collision with backend)
cd frontend && npm install && PORT=3001 npm start
```

### Local Browser Smoke Harness (No MongoDB or Google Credentials Required)
```bash
cd frontend && npm run build
cd ../backend && node test/e2e-server.js
# Serves built SPA on http://localhost:3001, API on :3000, fault-control on :3002
# Pre-seeded users saved in backend/test/.e2e-session.json (Ada, Grace, Alan)
```

---

## 2. Production Docker Compose & High-Availability Operations

### Standard Production Topology (`docker-compose.yml`)
```bash
cp .env.example .env   # Set MONGO_ROOT_PASSWORD, MONGO_APP_PASSWORD, REDIS_PASSWORD, JWT_SECRET, PDF_RENDERER_TOKEN
docker compose up -d --build --wait
# Web: http://localhost:8080 | API/WS: http://localhost:8081
```
- **Rolling Restarts**: Always stop one backend at a time with `SIGTERM` (`docker compose stop backend1`) so `server.js` drains connections, flushes rooms, and releases Redis leases cleanly; wait for `GET /ready == 200` before stopping `backend2`.

### High-Availability Overlay (`docker-compose.ha.yml`)
```bash
openssl rand -base64 756 > deploy/ha/mongo-keyfile && chmod 400 deploy/ha/mongo-keyfile
# Add REDIS_SENTINEL_PASSWORD to .env
docker compose -f docker-compose.yml -f docker-compose.ha.yml up -d
```
Deploys 3-member MongoDB replica set `rs0`, 1+2 Redis nodes, and 3 Redis Sentinels (`mymaster`, quorum 2).

### Version Index Migration (`backend/scripts/migrate-version-index.js`)
Before running Phase 4+ code against a Phase 1 database:
```bash
cd backend
node scripts/migrate-version-index.js                    # Inspect only (exit 2 = issues found)
node scripts/migrate-version-index.js --apply            # Create unique index (refuses if duplicates exist)
node scripts/migrate-version-index.js --apply --renumber # Keep earliest, renumber duplicates, log to versionmigrationlog
node scripts/migrate-version-index.js --rollback         # Undo renumbering & drop unique index
```

---

## 3. Debugging Decision Tree

![Production & Development Debugging Decision Tree](diagrams/rendered/14-debugging-decision-tree.png)

*Source: [diagrams/mermaid/14-debugging-decision-tree.mmd](diagrams/mermaid/14-debugging-decision-tree.mmd)*

---

## 4. Common Errors & Troubleshooting Cookbook

| Symptom | Root Cause | Diagnostic Command / Check | Fix |
|---|---|---|---|
| **Login card shows no Google button / unclickable** | Origin missing in Google Cloud Console, Brave Shields / AdBlocker blocking `accounts.google.com/gsi`, or `REACT_APP_GOOGLE_CLIENT_ID` unset. | Open DevTools Console (`[GSI_LOGGER]` or `ERR_BLOCKED_BY_CLIENT`); check `frontend/.env`. | Disable Shields/AdBlocker on localhost, add `http://localhost:3001` & `http://localhost:3000` to Authorized JavaScript Origins, restart frontend. |
| **API CORS errors or `403 Forbidden` on `/auth/refresh`** | `CLIENT_ORIGIN` mismatch or missing `X-ODE-CSRF: 1` header. | Check `backend/.env` `CLIENT_ORIGIN` includes exact browser origin (`http://localhost:3001`). | Set comma-separated origins in `CLIENT_ORIGIN`; never use `*`. |
| **Production server exits immediately on boot** | `config/production.js` fail-closed check failed. | Read stderr (`Refusing to start in production: ...`). | Ensure `JWT_SECRET` >= 32 chars (non-placeholder), explicit `CLIENT_ORIGIN`, `GOOGLE_NONCE` != `off`, `TLS_TERMINATED=1` if `COOKIE_SAMESITE=none`. |
| **`GET /ready` returns `503` (`redis: "down"`)** | Redis unreachable, Sentinel quorum lost, or `-failover-abort-no-good-slave`. | Check `SENTINEL get-master-addr-by-name mymaster` & `sub.status`. | Restore Redis/Sentinels; if Sentinels returned > `10 * down-after-ms` after primary died, restart old Redis primary (`RUNBOOKS.md` §4). |
| **Edits fail with `code: "persist"` & `collab_fence_lost_total` rises** | Backend paused past `LOCK_TTL_MS`, Redis failover lost lease, or Mongo primary stepped down. | Inspect `/metrics` and Mongo `rs.status()`. | Transient during failover; client `CollabSession` retries automatically via `sync()`. Check host GC/CPU pauses if chronic. |
| **PDF export returns `503`** | `ode-renderer` busy (`PDF_CONCURRENCY=2`, `QUEUE=6`), unreachable, or Chromium missing locally. | `curl render-proxy:3100/health` or check `PUPPETEER_EXECUTABLE_PATH`. | Retry after `Retry-After: 5`; verify `PDF_RENDERER_URL` & `PDF_RENDERER_TOKEN` match `RENDERER_TOKEN`. |
| **Replies show `"Unknown user"`** | Historical schema bug if `replies.userId` lacks `ref: "User"`. | Inspect `Comment.js` line 42. | Verified fixed in `Comment.js` (`ref: "User"` present). |

---

## Cross-References
- Previous: [Chapter 12 — Complete Engineering Interview Preparation](12-interview-preparation.md)
- Next: [Chapter 14 — Feature Modification Cookbook](14-feature-modification-guide.md)
- Command Sheet: [references/command-reference.md](references/command-reference.md)
