#!/bin/sh
# SUBSTITUTE images for the Compose stack. The shipped Dockerfiles cannot be built in the sandbox (every registry refuses the egress proxy).
# These images carry the same application code/config but glibc binaries from the build host - they are NOT the shipped Alpine/official images.
set -e
H=$(cd "$(dirname "$0")" && pwd); ROOT=$H/../..; MK="python3 $H/mkimage.py"; NODE=/opt/node22/bin/node; T=$(mktemp -d); CB=/home/claude/mm/env/bin
if [ "$1" = nginx ]; then ONLY=1; fi
SH="--bin /usr/bin/dash --dir /usr/bin/dash:/usr/bin/sh"
mkdir -p $T/be && cp -r $ROOT/backend/src $ROOT/backend/scripts $ROOT/backend/package.json $ROOT/backend/package-lock.json $T/be/
(cd $T/be && npm ci --omit=dev --omit=optional --no-audit --no-fund >/dev/null 2>&1)
$MK ode-backend:local --bin $NODE --bin /usr/bin/wget $SH --dir $T/be:/app --env NODE_ENV=production --env PORT=3000 --user 10001:10001 --workdir /app --entrypoint '["/opt/node22/bin/node","src/server.js"]'
mkdir -p $T/mg $T/dbdir && cp $H/etc/mongo-*.js $T/mg/ && cp -r $T/be/node_modules $T/mg/node_modules
$MK ode-mongo:local --bin $NODE --bin $CB/mongod $SH --dir $CB/mongod:/usr/bin/mongod --dir $T/mg:/app --dir $T/dbdir:/data/db --workdir /app --entrypoint '["/opt/node22/bin/node","/app/mongo-entry.js"]'
mkdir -p $T/mh && cp $H/etc/mongo-ha-init.js $T/mh/ && cp -r $T/be/node_modules $T/mh/node_modules
$MK ode-mongo-ha:local --bin $NODE --bin /usr/bin/cp --bin /usr/bin/chmod --bin $CB/mongod $SH --dir $CB/mongod:/usr/bin/mongod --dir $T/mh:/app --dir $T/dbdir:/data/db --workdir /app --entrypoint '["/usr/bin/mongod"]'
$MK ode-redis:local --bin /usr/bin/redis-server --bin /usr/bin/redis-cli $SH --workdir /data --entrypoint '["/usr/bin/redis-server"]'
mkdir -p $T/ng/conf.d && cp $CB/../etc/nginx/mime.types $T/ng/mime.types && cp $H/etc/nginx-base.conf $T/ng/nginx.conf
$MK ode-lb:local --bin /home/claude/mm/env/sbin/nginx --bin /usr/bin/wget $SH --dir $T/ng:/etc/nginx --entrypoint '["/home/claude/mm/env/sbin/nginx","-p","/tmp","-c","/etc/nginx/nginx.conf"]'
mkdir -p $T/fe/conf.d && cp $T/ng/mime.types $T/ng/nginx.conf $T/fe/ && cp $ROOT/frontend/nginx.conf $T/fe/conf.d/default.conf && cp $ROOT/frontend/security-headers.inc $T/fe/ode-security-headers.inc && (cd $ROOT/frontend && REACT_APP_API_BASE_URL=${PUBLIC_API_ORIGIN:-http://localhost:8081} node scripts/gen-csp.js) > $T/fe/ode-csp.inc
$MK ode-frontend:local --bin /home/claude/mm/env/sbin/nginx --bin /usr/bin/wget $SH --dir $T/fe:/etc/nginx --dir $ROOT/frontend/build:/usr/share/nginx/html --entrypoint '["/home/claude/mm/env/sbin/nginx","-p","/tmp","-c","/etc/nginx/nginx.conf"]'
rm -rf $T
