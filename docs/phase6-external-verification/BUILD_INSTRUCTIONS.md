# Build instructions (shipped Dockerfiles only)
```bash
cd <repository root>
deploy/external-verification/00-preflight.sh            # must end with PREFLIGHT OK
deploy/external-verification/01-build-shipped.sh        # NO_CACHE=1 for a cold build, EXPORT=1 for a transfer archive
```
What `01-build-shipped.sh` does: pulls `node:22-alpine`, `nginx:1.27-alpine`, `mongo:7.0`, `redis:7.2-alpine` (records their registry digests); runs `docker compose -f docker-compose.yml -f deploy/external-verification/compose.shipped.yml build --pull backend1|renderer|frontend` — i.e. contexts `./backend`, `.` + `renderer/Dockerfile`, `./frontend` exactly as shipped; tags the results `ode-shipped-backend:verify`, `ode-shipped-renderer:verify`, `ode-shipped-frontend:verify` with the label `ode.verification.build=shipped-dockerfile`; stops at the first failure (recorded as FAILED); writes `images.json` (image IDs, creation times, Docker/Compose versions, base digests), `build-commands.txt` and per-image build logs.

Guarantees: there is **no fallback** to substitute images (`deploy/local-substitute/` is never referenced); the `:verify` tags can not collide with `ode-*:local` (substitutes) or any production tag; later steps refuse to run unless the label is present (`require_shipped_images`).

The load balancer and render proxy are the stock `nginx:1.27-alpine` image with mounted config (`deploy/nginx-lb.conf`, `deploy/nginx-render-proxy.conf`); MongoDB/Redis/Sentinel are the official images with mounted scripts (`deploy/ha/`). There is no separate "mongo-ha" image in the shipped files (that exists only for substitutes).

Built images have no registry digest until pushed; their identity is the image ID recorded in `images.json`. The frontend bakes `PUBLIC_API_ORIGIN`/`GOOGLE_CLIENT_ID` from `.env` at build time (default `http://localhost:8081`); step 5 builds a second tag `ode-shipped-frontend:tls` for HTTPS origins.

Transfer: `EXPORT=1` → `ode-shipped-images.tar.gz` + SHA-256; load with `gunzip -c … | docker load`.
