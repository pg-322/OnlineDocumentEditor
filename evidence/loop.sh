#!/bin/bash
cd /home/claude/work/backend
export MONGOD_BIN=/home/claude/mm/env/bin/mongod
for i in "$@"; do
  B2_EVIDENCE_FILE=/home/claude/work/evidence/b2.4-evidence-run$i.json timeout 1000 node --test test/integration/sentinelFailover.test.js > /home/claude/work/evidence/b2.4-run$i.log 2>&1
  echo "run$i done" >> /home/claude/work/evidence/loop.status
done
