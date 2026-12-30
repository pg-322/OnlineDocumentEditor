#!/bin/bash
cd /home/claude/work/backend
export MONGOD_BIN=/home/claude/mm/env/bin/mongod
E=/home/claude/work/evidence
for t in replset fencing; do timeout 1500 node --test test/integration/$t.test.js > $E/reg2-$t.log 2>&1; echo "$t done" >> $E/regress2.status; done
