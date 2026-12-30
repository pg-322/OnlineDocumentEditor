#!/usr/bin/env bash
# Step 5: TLS verification with a TLS-terminating nginx in front of the shipped lb (self-signed test CA). Phase A: TLS_TERMINATED=0 (no HSTS expected); Phase B: TLS_TERMINATED=1 (HSTS expected).
# Builds an extra frontend image (ode-shipped-frontend:tls) compiled for https://localhost:8444. Does not touch the :verify images. No volumes removed.
. "$(dirname "$0")/lib.sh"; load_env; require_shipped_images || exit 1
export COMPOSE_FILE="$STANDALONE_FILES:deploy/external-verification/tls/compose.tls.yml"; L="$VERIFY_OUT/logs"; s=$(now)
bash deploy/external-verification/tls/gen-certs.sh > "$L/tls-certs.log" 2>&1
docker compose build frontend > "$L/tls-frontend-build.log" 2>&1 || { for i in https hsts csrf-cors-csp; do rec add --id tls.$i --status BLOCKED --note "TLS frontend image build failed" --log "$L/tls-frontend-build.log"; done; exit 1; }
res=""; for phase in A B; do
  export TLS_TERMINATED_FLAG=$([ $phase = A ] && echo 0 || echo 1); docker compose up -d --no-build --force-recreate backend1 backend2 frontend tls > "$L/tls-up-$phase.log" 2>&1; wait_healthy 240 || { echo "stack unhealthy in phase $phase"; exit 1; }
  EXPECT_HSTS=$TLS_TERMINATED_FLAG node qa/tls-verify.js > "$L/tls-verify-$phase.log" 2>&1; echo "phase $phase rc=$?"; res="$res $L/tls-verify-$phase.log"
done
for id in https hsts csrf-cors-csp; do st=VERIFIED; for f in $res; do grep -q "^RESULT tls.$id FAILED" "$f" && st=FAILED; grep -q "^RESULT tls.$id " "$f" || st=UNTESTED; done
  rec add --id tls.$id --status $st --cmd "qa/tls-verify.js (phases A,B)" --start "$s" --end "$(now)" --log "$L/tls-verify-B.log" --note "self-signed test CA; nginx TLS proxy in front of lb; automated edge checks only"; done
echo "tls.cookies and tls.renewal remain UNTESTED until performed manually (docs TLS_SETUP.md / GOOGLE_OAUTH_TESTS.md)."
