#!/usr/bin/env bash
# Suites 8-10 (host level, no containers): full backend regression (unit + every integration file, separately), frontend tests, frontend production build.
# The backend integration tests start REAL mongod/redis-server processes from the host: set MONGOD_BIN (+ MONGO_TOOLS_DIR) and have redis-server on PATH.
# Without them those tests SKIP; skips are recorded and the suite can then only be PARTIALLY_VERIFIED (never VERIFIED).
. "$(dirname "$0")/lib.sh"
export PUPPETEER_EXECUTABLE_PATH="${PUPPETEER_EXECUTABLE_PATH:-$(command -v chromium || command -v google-chrome || true)}"
s=$(now); P=0; F=0; K=0; rc=0; L="$VERIFY_OUT/logs"
(cd backend && npm ci > "$L/npm-ci-backend.log" 2>&1) || { rec add --id suite.backend-regression --status FAILED --log "$L/npm-ci-backend.log" --note "npm ci failed"; exit 1; }
add() { read p f k <<<"$(rec count "$1" 2>/dev/null || node deploy/external-verification/record.js count "$1")"; P=$((P+p)); F=$((F+f)); K=$((K+k)); }
(cd backend && npm test > "$L/backend-unit.log" 2>&1); r=$?; [ $r != 0 ] && rc=1; add "$L/backend-unit.log"
for f in backend/test/integration/*.test.js; do n=$(basename "$f" .test.js); (cd backend && timeout 1800 node --test "test/integration/$n.test.js" > "$L/int-$n.log" 2>&1); r=$?; [ $r != 0 ] && rc=1; add "$L/int-$n.log"; echo "$n rc=$r"; done
echo "# pass $P" > "$L/backend-regression-summary.log"; echo "# fail $F" >> "$L/backend-regression-summary.log"; echo "# skipped $K" >> "$L/backend-regression-summary.log"
rec add --id suite.backend-regression --from-log "$L/backend-regression-summary.log" --exit $rc --cmd "npm test + each backend/test/integration/*.test.js" --start "$s" --end "$(now)" --note "per-file logs int-*.log; real mongod/redis only if MONGOD_BIN/redis-server were available"
s=$(now); (cd frontend && npm ci > "$L/npm-ci-frontend.log" 2>&1 && CI=true npx react-scripts test --watchAll=false > "$L/frontend-tests.log" 2>&1); r=$?
rec add --id suite.frontend-regression --from-log "$L/frontend-tests.log" --exit $r --cmd "cd frontend && CI=true npx react-scripts test --watchAll=false" --start "$s" --end "$(now)"
s=$(now); (cd frontend && CI=true npm run build > "$L/frontend-build.log" 2>&1); r=$?
if [ $r = 0 ] && grep -q "Compiled successfully" "$L/frontend-build.log"; then rec add --id suite.frontend-build --status VERIFIED --exit 0 --cmd "cd frontend && CI=true npm run build" --start "$s" --end "$(now)" --log "$L/frontend-build.log"
else rec add --id suite.frontend-build --status FAILED --exit $r --cmd "cd frontend && CI=true npm run build" --start "$s" --end "$(now)" --log "$L/frontend-build.log"; fi
