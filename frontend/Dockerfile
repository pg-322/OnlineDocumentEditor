# syntax=docker/dockerfile:1
# Stage 1: build the React app. REACT_APP_* values are compiled into the static files,
# so they are build arguments (public values only: never put a secret here).
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
ARG REACT_APP_API_BASE_URL
ARG REACT_APP_SOCKET_URL
ARG REACT_APP_GOOGLE_CLIENT_ID
ENV REACT_APP_API_BASE_URL=$REACT_APP_API_BASE_URL \
    REACT_APP_SOCKET_URL=$REACT_APP_SOCKET_URL \
    REACT_APP_GOOGLE_CLIENT_ID=$REACT_APP_GOOGLE_CLIENT_ID \
    CI=true GENERATE_SOURCEMAP=false INLINE_RUNTIME_CHUNK=false
RUN npm run build && node scripts/gen-csp.js > ode-csp.inc

# Stage 2: static files behind nginx (SPA fallback, cache headers, security headers).
FROM nginx:1.27-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY security-headers.inc /etc/nginx/ode-security-headers.inc
COPY --from=build /app/ode-csp.inc /etc/nginx/ode-csp.inc
COPY --from=build /app/build /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1/healthz >/dev/null || exit 1
STOPSIGNAL SIGQUIT
CMD ["nginx", "-g", "daemon off;"]
