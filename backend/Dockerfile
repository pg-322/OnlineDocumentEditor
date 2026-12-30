# syntax=docker/dockerfile:1
# Production image for the Online Document Editor API / Socket.io server.
# Base images are pinned to a major tag; pin by digest for fully reproducible builds.

FROM node:22-alpine AS deps
WORKDIR /app
ENV PUPPETEER_SKIP_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional --no-audit --no-fund && npm cache clean --force

FROM node:22-alpine
# No browser in this image (Phase 6): PDF export is delegated to the isolated `renderer` service (PDF_RENDERER_URL + PDF_RENDERER_TOKEN).
# tini: PID 1 that forwards SIGTERM and reaps children.
RUN apk add --no-cache tini
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node scripts ./scripts
USER node
EXPOSE 3000
# /health is liveness only (no dependency calls); orchestration readiness uses /ready.
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
STOPSIGNAL SIGTERM
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "src/server.js"]
