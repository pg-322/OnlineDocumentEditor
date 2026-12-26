#!/bin/bash
cd /home/claude/work/backend
export MONGOD_BIN=/home/claude/mm/env/bin/mongod
E=/home/claude/work/evidence
npm test > $E/reg-backend-unit.log 2>&1; echo "backend-unit done" >> $E/regress.status
for t in coordination cluster observability mongo versionIndex fencing sentinelPremise sentinelClientSupervisor replset; do
  timeout 1200 node --test test/integration/$t.test.js > $E/reg-$t.log 2>&1; echo "$t done" >> $E/regress.status
done
