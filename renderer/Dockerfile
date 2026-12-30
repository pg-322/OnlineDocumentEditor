# syntax=docker/dockerfile:1
# Isolated PDF renderer (Phase 6). Runs untrusted-document rendering in its own container: see docker-compose.yml for the
# runtime hardening (internal network without gateway, read-only root, tmpfs, cap_drop ALL, limits). NOT built in the sandbox
# (registries unreachable): deploy/local-substitute/build-renderer.sh builds a SUBSTITUTE image instead.
FROM node:22-alpine AS deps
WORKDIR /app
ENV PUPPETEER_SKIP_DOWNLOAD=1
COPY renderer/package.json renderer/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

FROM node:22-alpine
RUN apk add --no-cache chromium font-noto font-noto-emoji tini
ENV NODE_ENV=production PORT=3100 PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium HOME=/tmp
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY renderer/package.json renderer/server.js ./
COPY backend/src/services/pdfRenderCore.js ./pdfRenderCore.js
# root-owned, read-only code; the process runs as an unprivileged uid with a tmpfs /tmp
USER 10001:10001
EXPOSE 3100
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3100/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.js"]
