# Test plan (all against the shipped images)
Order, topology and baseline (the baseline columns are SUBSTITUTE-image / application results, not shipped-image results):
| # | Suite | Script / command | Topology | Baseline |
|---|---|---|---|---|
| 1 | Mongo init + replica set (fresh vs restart, idempotent, member down, keyfile auth, health) | `mongo-init-verify.sh` | HA mongo1-3 | node twin of the init script only |
| 2 | Renderer hostile-document probes | `deploy/local-substitute/probe-renderer.js` in a client container on `ode_render` | standalone | 16/16 substitute |
| 3 | Stack smoke | `qa/stack-smoke.js` | standalone | 24/24 substitute |
| 4 | Deployment E2E (`RESTART=1`) | `qa/deploy-e2e.js` | standalone | 42/42 substitute |
| 5 | Browser E2E | `qa/browser-deploy.js` | standalone | 15 checks substitute (earlier 8) |
| 6 | HA failover | `qa/ha-failover.js` (`NODE_BIN=node MONGO_SHELL=mongosh`) | HA | 15/15 substitute |
| 7 | HA resilience | `qa/ha-resilience.js` | HA | 54/54 substitute |
| 8 | Backend regression | `run-regression.sh` | host | 245/245, 0 skipped |
| 9 | Frontend regression | same | host | 53/53 |
| 10 | Frontend production build | same | host | compiled |
| – | Image inspection | `02-verify-images.sh` / `qa/inspect-stack.js` | standalone | substitute container-inspect only |
| – | Partitions | `04-partition.sh` (7 scenarios) | HA | harness validated on substitute images only (not a result) |
| – | TLS | `05-tls.sh` | standalone + TLS proxy | none |
| – | Google real | `qa/google-real-verify.js` | any | locally signed tokens only |
| – | CVE | `06-trivy.sh` | images | none |

**Destructive:** suite 1 and the start of step 3 run `docker compose down -v` for project `ode` (also resets the standalone stack volumes) — dedicated host only; see README.md warning.

One command for 1–10: `ODE_VERIFY_ALLOW_RESET=1 deploy/external-verification/03-run-suites.sh` (it stops and marks the rest BLOCKED if a stack never becomes healthy; it never reports skipped tests as passed).

**Invariants every HA/partition suite asserts:** an acknowledged edit is present exactly once afterwards; fencing value never decreases; revisions are unique; a stale-restore-epoch write is refused; clients reconnect; the stack recovers without manual repair; readiness (`/ready`) is false while a backend cannot reach its stores.

**Known adjustments you may need:** the existing scripts were written against substitute images; they now take `NODE_BIN`, `MONGO_SHELL` and `COMPOSE_FILE` so they work on shipped images, but a shipped-image-specific failure is possible and must be fixed in the test **only if the test is wrong** — never by weakening an assertion. Report real failures as FAILED.
