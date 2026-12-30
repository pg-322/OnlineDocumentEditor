# Troubleshooting
| Symptom | Likely cause / fix |
|---|---|
| `01` fails at `docker pull` (Forbidden / timeout) | no registry access (proxy, firewall, rate limit): configure a registry mirror or log in (`docker login`); the package never falls back to substitutes |
| Compose: `unknown tag !reset` / `!override` | Compose < 2.24: upgrade the plugin |
| render network error about `gateway_mode_ipv4` | Engine too old for the `isolated` mode: upgrade Docker; do **not** remove the option (renderer isolation would be silently weaker) |
| `mongo1` unhealthy / restarting, log mentions keyfile permissions | `docker-compose.ha.yml` copies the keyfile to `/data/keyfile` (chmod 400, chown mongodb) in the entrypoint; check `deploy/ha/mongo-keyfile` exists, is non-empty and that `docker compose logs mongo1` shows the cp succeeded. UNVERIFIED on the official image: this is the most likely first failure |
| `mongo1` healthcheck never turns healthy | the healthcheck runs `mongosh --file /ha/mongo-ha-init.js` (UNVERIFIED on the official image). Run it by hand: `docker compose exec mongo1 mongosh --file /ha/mongo-ha-init.js`; compare with the node twin `deploy/local-substitute/etc/mongo-ha-init.js` (tested) and fix the mongosh script, not the assertions |
| backends unhealthy in HA | `/ready` needs the Mongo primary AND Sentinel; `docker compose logs backend1`; check `REDIS_SENTINEL_PASSWORD` in `.env` |
| `no-new-privileges` makes an official image fail | note which image; remove only for that service after recording it as a finding (never silently) |
| `02`: "image … not built from the shipped Dockerfile" | run `01` first; the `:verify` images must carry the label |
| `inspect-stack.js` FAIL "renderer cannot reach …: OPEN" | real isolation problem — do not edit the check; inspect `docker network inspect ode_render` |
| probes: `(no pdftotext)` | use the probe image built by `03` (`deploy/external-verification/probe/Dockerfile`), not a bare node image |
| smoke/E2E: `need STACK_API…` | export the variables as in `03-run-suites.sh`; `MONGO_URI` points at the test-only loopback publication `127.0.0.1:27018` (needs `deploy/docker-compose.smoke.yml` in `COMPOSE_FILE`) |
| browser E2E BLOCKED | `npm i -g playwright && npx playwright install --with-deps chromium`; `NODE_PATH=$(npm root -g)` |
| backend integration tests SKIPPED | `MONGOD_BIN`/`MONGO_TOOLS_DIR`/`redis-server` missing → suite is PARTIALLY_VERIFIED |
| partitions BLOCKED "rule did not stop traffic" | `modprobe br_netfilter; sysctl net.bridge.bridge-nf-call-iptables=1`; rootless Docker/remote contexts unsupported; run `partition-cleanup.sh` |
| partitions left rules behind | `sudo deploy/external-verification/partition-cleanup.sh` |
| TLS verify: self-signed errors | pass `CA_FILE`; Node: `NODE_EXTRA_CA_CERTS=…/ca.crt` |
| `.env` contains `CHANGE` | preflight refuses; replace with random secrets (`openssl rand -hex 24`) |
| Docker daemon dies between commands (sandboxes only) | restart with `setsid nohup dockerd … &` |
A failing assertion is a finding: record FAILED with the log, fix the **cause**, rerun the affected suites; do not weaken tests or security settings.
