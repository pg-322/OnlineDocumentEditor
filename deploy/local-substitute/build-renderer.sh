#!/bin/sh
# SUBSTITUTE renderer image (see mkimage.py). Contents: node, sh, unshare, Chromium (+ its libs, fonts), the renderer app. Nothing else.
set -e
ROOT=$(cd "$(dirname "$0")/../.." && pwd); APP=$(mktemp -d)
cp "$ROOT/renderer/server.js" "$ROOT/renderer/package.json" "$ROOT/backend/src/services/pdfRenderCore.js" "$APP/"; cp -r "$ROOT/renderer/node_modules" "$APP/node_modules"
CH=/opt/pw-browsers/chromium-1243/chrome-linux64
python3 "$ROOT/deploy/local-substitute/mkimage.py" ode-renderer:local \
  --bin /opt/node22/bin/node --bin /usr/bin/dash --bin /usr/bin/unshare --bin $CH/chrome \
  --dir $CH:/opt/chrome --dir "$APP":/app --dir /usr/share/fonts/truetype/dejavu --dir /usr/share/fonts/truetype/liberation --dir /etc/fonts --dir /usr/bin/dash:/usr/bin/sh \
  --lib '/usr/lib/x86_64-linux-gnu/nss/*.so' --lib '/usr/lib/x86_64-linux-gnu/libnss*.so*' --lib '/usr/lib/x86_64-linux-gnu/libfontconfig.so*' \
  --env PUPPETEER_EXECUTABLE_PATH=/opt/chrome/chrome --env NODE_ENV=production --env PORT=3100 --env HOME=/tmp \
  --user 10001:10001 --workdir /app --entrypoint '["/opt/node22/bin/node","/app/server.js"]'
rm -rf "$APP"
