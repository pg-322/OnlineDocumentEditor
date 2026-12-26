#!/bin/bash
cd /home/claude/work/backend
export MONGOD_BIN=/home/claude/mm/env/bin/mongod
E=/home/claude/work/evidence
npm test > $E/fin-backend-unit.log 2>&1; echo "backend-unit" >> $E/final.status
for t in coordination cluster observability mongo versionIndex fencing sentinelPremise sentinelClientSupervisor; do
  timeout 900 node --test test/integration/$t.test.js > $E/fin-$t.log 2>&1; echo $t >> $E/final.status
done
B2_EVIDENCE_FILE=$E/b2.4-evidence-final.json timeout 1000 node --test test/integration/sentinelFailover.test.js > $E/fin-sentinelFailover.log 2>&1; echo sentinelFailover >> $E/final.status
echo ALLDONE >> $E/final.status
