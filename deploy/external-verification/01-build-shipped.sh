#!/usr/bin/env bash
# Step 1: build the images from the SHIPPED Dockerfiles with the shipped build contexts. NO fallback, NO substitutes.
# Tags are ode-shipped-<name>:verify (never :local / :latest / a production tag). Stops at the first failure.
# Env: NO_CACHE=1 (build without cache), EXPORT=1 (also write a transfer archive), PUBLIC_API_ORIGIN / PUBLIC_WEB_ORIGIN (compiled into the SPA; default http://localhost:8081 / 8080).
. "$(dirname "$0")/lib.sh"; load_env; set -e
export COMPOSE_FILE="docker-compose.yml:$SHIPPED_OVERRIDE"
BASES="node:22-alpine nginx:1.27-alpine mongo:7.0 redis:7.2-alpine"
log "docker $(docker version --format '{{.Server.Version}}'), compose $(docker compose version --short)"
: > "$VERIFY_OUT/build-commands.txt"
for b in $BASES; do cmd="docker pull $b"; echo "$cmd" >> "$VERIFY_OUT/build-commands.txt"; log "$cmd"
  docker pull "$b" > "$VERIFY_OUT/logs/pull-$(echo $b | tr ':/' '__').log" 2>&1 || { rec add --id build.base-images --status FAILED --cmd "$cmd" --log "$VERIFY_OUT/logs/pull-$(echo $b | tr ':/' '__').log"; echo "FAILED: $cmd"; exit 1; }; done
rec add --id build.base-images --status VERIFIED --cmd "docker pull $BASES" --note "digests in images.json"
declare -A ITEM=([backend1]=build.backend [renderer]=build.renderer [frontend]=build.frontend)
for svc in backend1 renderer frontend; do
  cmd="docker compose -f docker-compose.yml -f $SHIPPED_OVERRIDE build ${NO_CACHE:+--no-cache} --pull $svc"; echo "$cmd" >> "$VERIFY_OUT/build-commands.txt"
  s=$(now); log "START $cmd"; set +e; docker compose build ${NO_CACHE:+--no-cache} --pull "$svc" > "$VERIFY_OUT/logs/build-$svc.log" 2>&1; rc=$?; set -e
  echo "exit=$rc" >> "$VERIFY_OUT/build-commands.txt"; log "END $svc rc=$rc"
  if [ $rc != 0 ]; then rec add --id "${ITEM[$svc]}" --status FAILED --exit $rc --cmd "$cmd" --start "$s" --end "$(now)" --log "$VERIFY_OUT/logs/build-$svc.log"; echo "BUILD FAILED for $svc (see $VERIFY_OUT/logs/build-$svc.log). Not substituting anything."; exit 1; fi
  rec add --id "${ITEM[$svc]}" --status VERIFIED --exit 0 --cmd "$cmd" --start "$s" --end "$(now)" --log "$VERIFY_OUT/logs/build-$svc.log" --note "built from the shipped Dockerfile"
done
require_shipped_images
node - "$VERIFY_OUT" <<'JS'
const { execSync } = require("child_process"), fs = require("fs"); const out = process.argv[2]
const sh = (c) => execSync(c, { encoding: "utf8" }).trim()
const imgs = []
for (const tag of ["ode-shipped-backend:verify", "ode-shipped-renderer:verify", "ode-shipped-frontend:verify"]) imgs.push({ tag, id: sh(`docker image inspect ${tag} --format '{{.Id}}'`), created: sh(`docker image inspect ${tag} --format '{{.Created}}'`), size: +sh(`docker image inspect ${tag} --format '{{.Size}}'`), labels: JSON.parse(sh(`docker image inspect ${tag} --format '{{json .Config.Labels}}'`)) })
for (const base of ["node:22-alpine", "nginx:1.27-alpine", "mongo:7.0", "redis:7.2-alpine"]) imgs.push({ tag: base, id: sh(`docker image inspect ${base} --format '{{.Id}}'`), digest: sh(`docker image inspect ${base} --format '{{index .RepoDigests 0}}'`), created: sh(`docker image inspect ${base} --format '{{.Created}}'`) })
fs.writeFileSync(out + "/images.json", JSON.stringify({ recorded: new Date().toISOString(), docker: sh("docker version --format '{{.Server.Version}}'"), compose: sh("docker compose version --short"), note: "ode-shipped-* are built from the shipped Dockerfiles and have no registry digest until pushed; their image IDs are the content-addressed identity. Base images carry registry digests.", images: imgs }, null, 2))
JS
log "images recorded in $VERIFY_OUT/images.json"; cat "$VERIFY_OUT/images.json" | node -e "const j=JSON.parse(require('fs').readFileSync(0));for(const i of j.images)console.log(i.tag.padEnd(30),i.id.slice(0,19),i.digest||'')"
if [ "${EXPORT:-0}" = 1 ]; then f="$VERIFY_OUT/ode-shipped-images.tar.gz"; log "exporting to $f"; docker save $SHIPPED_IMAGES $BASES | gzip > "$f"; sha256sum "$f" | tee "$f.sha256"; echo "On the other machine:  gunzip -c ode-shipped-images.tar.gz | docker load   (image IDs must match images.json)"; fi
