# Phase 6 external verification package

> **⚠ DESTRUCTIVE STEP — READ BEFORE RUNNING.** Step 3 (`03-run-suites.sh`, which includes `mongo-init-verify.sh`) runs `docker compose down -v` for the **global Compose project name `ode`**. That **permanently deletes every volume of any existing `ode` project on that Docker host** (Mongo, Redis, uploads). Run it **only on a dedicated or disposable Docker host/daemon**. Check that `COMPOSE_PROJECT_NAME` is unset (it would override the project name `ode`). Before step 3 run `docker ps -a`, `docker volume ls`, `docker network ls` and `docker compose -p ode ls`; if anything named `ode_*` holds data you want, STOP. The script refuses to run unless `ODE_VERIFY_ALLOW_RESET=1` is set and shipped images were built; do not bypass either guard. Steps 0, 1, 2, 5, 6 do not delete volumes; step 4 adds/removes iptables rules (root).
> Full runbook: `EXTERNAL_HOST_HANDOFF.md` (repository root).

**Why this exists.** Everything Docker-related in Phase 6 was tested on SUBSTITUTE images (the sandbox could not reach any container registry). The Dockerfiles that actually ship (`backend/`, `renderer/`, `frontend/`), the official `mongo:7.0`, `redis:7.2-alpine`, `nginx:1.27-alpine` images, real TLS, real Google sign-in, network partitions and container CVE scanning have **not** been verified. This package lets someone with a normal Docker host do that, reproducibly, and produces a machine-readable report.

**Status of this package itself.** The scripts were written and syntax-checked in the sandbox and their helper logic was exercised on local fixtures and (for `qa/ha-partition.js` only) against the substitute stack. **None of them has run against the shipped images** — expect to fix small environment-specific problems (see TROUBLESHOOTING.md). Nothing in this package is evidence that the shipped images work.

## The sequence (run from the repository root, as root or a docker-group user; partition tests need root)
| Step | Script | What it does | Needs |
|---|---|---|---|
| 0 | `deploy/external-verification/00-preflight.sh` | host/tool/registry/disk check, creates `.env` + Mongo keyfile if absent, opens a new evidence directory | – |
| 1 | `01-build-shipped.sh` | builds the shipped Dockerfiles as `ode-shipped-*:verify`, records base digests + image IDs (`EXPORT=1` writes a transfer archive) | registry |
| 2 | `02-verify-images.sh` | starts the standalone stack from those images, automated hardening inspection | 1 |
| 3 | `ODE_VERIFY_ALLOW_RESET=1 03-run-suites.sh` | Mongo init → renderer probes → stack smoke → deploy E2E → browser E2E → HA failover → HA resilience → backend/frontend regression → frontend build; writes `results.json` + `REPORT.md` | 1, tools |
| 4 | `04-partition.sh` | 7 simulated network-partition scenarios (root) | 1 |
| 5 | `05-tls.sh` | TLS-terminating proxy checks (HSTS, CORS, CSRF, CSP) | 1 |
| 6 | `06-trivy.sh` | Trivy scan of all six images | trivy + DB |
| – | `qa/google-real-verify.js` | real Google provider checks | credentials |
| end | `node deploy/external-verification/record.js report` | regenerates `results.json`/`REPORT.md` | – |

Evidence goes to `evidence/external-verification/<UTC timestamp>/` (`logs/`, `results.jsonl`, `results.json`, `REPORT.md`, `images.json`, `cve/`). Copy that directory back to whoever continues Phase 6.

Read next: HOST_REQUIREMENTS.md → BUILD_INSTRUCTIONS.md → TEST_PLAN.md. RESULTS_TEMPLATE.md explains the statuses (VERIFIED, FAILED, BLOCKED, UNTESTED, PARTIALLY_VERIFIED). Production readiness may only be claimed when the report shows every item VERIFIED (or an explicitly accepted PARTIALLY_VERIFIED).

**Secrets:** nothing here contains credentials. `.env`, `deploy/ha/mongo-keyfile`, `deploy/external-verification/tls/certs/` and real Google tokens must never be committed or zipped.
