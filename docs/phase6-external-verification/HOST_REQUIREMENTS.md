# Host requirements
**Machine A (build + test host)** — Linux x86-64 (or arm64), real Docker (not rootless for the partition tests), root or sudo.
| Requirement | Why | Check |
|---|---|---|
| Docker Engine with `docker compose` v2 **>= 2.24** (files use `!reset`/`!override`); tested engine 29.9.2 | everything | `docker version`, `docker compose version` |
| Engine support for network option `com.docker.network.bridge.gateway_mode_ipv4=isolated` (renderer isolation) | `docker-compose.yml` render network | `02-verify-images.sh` asserts it is applied |
| Outbound HTTPS to Docker Hub (`registry-1.docker.io`, `auth.docker.io`, `production.cloudflare.docker.com`) | base images `node:22-alpine`, `nginx:1.27-alpine`, `mongo:7.0`, `redis:7.2-alpine` | `00-preflight.sh` expects HTTP 401 from `/v2/` |
| npm registry access | `npm ci` in `backend/` and `frontend/`, and inside the Dockerfiles | – |
| Node.js 22 + npm | the `qa/*.js` scripts, regression, frontend build | `node -v` |
| `openssl`, `curl`, `bash` 4+ | scripts | – |
| `pdftotext` (poppler-utils) | `qa/deploy-e2e.js`, `qa/browser-deploy.js` | `apt install poppler-utils` |
| Playwright + Chromium, installed globally (`npm i -g playwright && npx playwright install --with-deps chromium`) and `NODE_PATH=$(npm root -g)` | `qa/browser-deploy.js` (BLOCKED if missing) | – |
| `mongod` >= 7 and `mongodump` tools (`MONGOD_BIN`, `MONGO_TOOLS_DIR`) and `redis-server` >= 7 on the host | backend integration tests start REAL mongod/redis processes; without them tests SKIP (reported PARTIALLY_VERIFIED, never VERIFIED) | – |
| Chromium/Chrome on the host (`PUPPETEER_EXECUTABLE_PATH`) | backend PDF tests | – |
| `iptables` (legacy or nft) + `nsenter` + `bridge-nf-call-iptables=1` (`modprobe br_netfilter`) | partition tests (`/proc/sys/net/bridge/bridge-nf-call-iptables` must be 1) | `04-partition.sh` self-checks and reports BLOCKED if rules are ineffective |
| `trivy` >= 0.50 and access to its DB (`ghcr.io/aquasecurity/trivy-db`) | CVE scan | `trivy --version` |
| >= 15 GB free disk, >= 8 GB RAM, >= 4 CPUs | images + 15 containers + node_modules | `00-preflight.sh` checks disk |
| Free ports 8080, 8081 (and 8443, 8444 for TLS, 127.0.0.1:27018 for the test-only Mongo publication) | lb / TLS proxy | `ss -ltn` |

**Two machines.** Build on A, test on B: `EXPORT=1 01-build-shipped.sh` on A, copy `ode-shipped-images.tar.gz` (+ `.sha256`) and the repository to B, `gunzip -c ode-shipped-images.tar.gz | docker load`, compare `docker image inspect --format '{{.Id}}'` with `images.json`, then continue from step 2 (step 3 and later require `.env` and `deploy/ha/mongo-keyfile`: run `00-preflight.sh` on B). B still needs registry access only for `node:22-alpine` (probe image) and npm.

**Credentials needed only for:** real Google tests (an OAuth web client + a Google account; see GOOGLE_OAUTH_TESTS.md). Nothing else needs credentials; preflight generates random local secrets into `.env`.

**Impact warning.** Step 3 and `mongo-init-verify.sh` run `docker compose down -v` for the compose project `ode` (removes its volumes) — use a host/project where that is acceptable. Steps 4–5 are disruptive only to the running test stack.
