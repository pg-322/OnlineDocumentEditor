#!/bin/bash
# B3.2 progressive matrix. Runs strictly sequentially (heavy runs must not overlap). Output: $OUT/<workload>-<users>.json + status.txt
OUT=${OUT:-/home/claude/b3/evidence/b3/progressive}; DUR=${DUR:-45}; mkdir -p $OUT
export MONGOD_BIN=${MONGOD_BIN:-/home/claude/mm/env/bin/mongod}
cd "$(dirname "$0")/.."
run() { name=$1; shift; echo "$(date +%T) START $name $*" >> $OUT/status.txt
  node load/loadtest.js "$@" --duration $DUR --out $OUT/$name.json > $OUT/$name.log 2>&1; rc=$?
  echo "$(date +%T) END $name rc=$rc" >> $OUT/status.txt; return $rc; }
ok() { node -e "const r=require('$OUT/$1.json');if(r.error)process.exit(1);const e=r.editing;const c=r.consistency;if(e&&(e.failed/(e.sent||1)>0.05||c.missingAcked||c.duplicated||c.diverged))process.exit(1);if(r.rest&&r.rest.unauthorizedWrites)process.exit(1)" 2>/dev/null; }
for N in ${LEVELS:-10 25 50 100}; do
  stop=0
  run same-$N --users $N --docs 1 --rate 0.5 || stop=1; ok same-$N || echo "$(date +%T) UNSTABLE same-$N" >> $OUT/status.txt
  run indep-$N --users $N --docs $((N/2)) --rate 1 || stop=1; ok indep-$N || echo "$(date +%T) UNSTABLE indep-$N" >> $OUT/status.txt
  R=$((N/5)); [ $R -lt 2 ] && R=2
  run mixed-$N --users $N --docs $((N/5)) --rate 0.5 --rest $R --restRate 1 --reconnectEvery 20 || stop=1; ok mixed-$N || echo "$(date +%T) UNSTABLE mixed-$N" >> $OUT/status.txt
  if [ $stop = 1 ] || grep -q "UNSTABLE.*-$N" $OUT/status.txt; then echo "$(date +%T) STOP-ESCALATION at $N" >> $OUT/status.txt; break; fi
done
echo "$(date +%T) DONE" >> $OUT/status.txt
