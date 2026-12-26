# Online Document Editor

A real-time collaborative rich-text document editor built with **React 18**, **Quill 2**, **Yjs CRDTs**, **Socket.IO**, **Node.js / Express 5**, **MongoDB / Mongoose 9**, **Redis / Redis Sentinel**, and **Docker**.

> **Portfolio Case Study:** See [`portfolio/README.md`](./portfolio/README.md) for the engineering overview, architecture diagrams, and verified metrics.

---

## Key Features

- **Real-time Collaboration:** Yjs CRDT synchronization over Socket.IO with live collaborator cursors (`quill-cursors`).
- **Rich Text Editing:** Quill 2 toolbar, comments, and anchored comments.
- **Authentication & Security:** Google OAuth, short-lived JWT access tokens, HTTP-only refresh cookies with `X-ODE-CSRF` protection, Helmet headers, CORS allowlisting, and HTTP/socket rate limiting.
- **Persistence & Versioning:** MongoDB / Mongoose 9 storage with version history and fencing tokens.
- **Export:** Markdown, DOCX, and PDF rendering via the dedicated `renderer/` microservice.
- **High Availability Ready:** Optional standalone Redis or Redis Sentinel coordination (`docker-compose.ha.yml`).

---

## Repository Structure

```text
frontend/                  React 18 + Quill 2 + Yjs client
backend/                   Express 5 + Socket.IO + Mongoose 9 API server
renderer/                  Dedicated PDF rendering microservice
deploy/                    Docker Compose, Nginx, MongoDB init, HA configs
qa/                        Automated browser, smoke, and HA QA scripts
docs/                      Engineering documentation & publication audits
evidence/                  Sanitized verification artifacts
portfolio/                 Recruiter-facing case study & Mermaid diagrams
docker-compose.yml         Local multi-service stack
docker-compose.ha.yml      High-availability stack configuration
SECURITY.md                Security policy and secret management guidance
client/, server/           Legacy directories preserved from earlier commits
```

---

## Prerequisites

- Node.js 18+ and npm
- MongoDB (local or Docker)
- Optional: Redis or Redis Sentinel for multi-instance coordination
- Optional: Docker & Docker Compose

---

## Environment Configuration

Copy the example templates and fill in placeholder values locally. **Never commit `.env` files.**

```bash
cp backend/.env.example backend/.env
cp frontend/.env.example frontend/.env
```

Key backend variables:
- `PORT`, `CLIENT_ORIGIN`
- `MONGO_URI`
- `JWT_SECRET` (generate with `openssl rand -hex 48`)
- `GOOGLE_CLIENT_ID`
- Optional: `REDIS_URL` **or** `REDIS_SENTINELS` + `REDIS_SENTINEL_NAME`

Key frontend variables:
- `REACT_APP_GOOGLE_CLIENT_ID`
- `REACT_APP_API_BASE_URL`
- `REACT_APP_SOCKET_URL`

---

## Local Development

```bash
# Backend
cd backend && npm ci && npm run dev

# Frontend (in another terminal)
cd frontend && npm ci && npm start
```

---

## Running Tests & Builds

```bash
# Frontend tests (7/7 suites, 61/61 tests passing)
cd frontend && CI=true npm test -- --watchAll=false

# Frontend production build
cd frontend && npm run build

# Backend security suite (11/11 tests passing)
cd backend && node --test test/security.test.js

# Full backend test suite
cd backend && npm test
```

See [`docs/PUBLICATION_VERIFICATION.md`](./docs/PUBLICATION_VERIFICATION.md) for verified results and known limitations.

---

## Docker Setup

```bash
docker compose up --build
```

For high-availability Redis Sentinel + multi-instance setup, see `docker-compose.ha.yml` and `deploy/ha/`.

---

## Security

See [`SECURITY.md`](./SECURITY.md) and [`docs/PUBLICATION_AUDIT.md`](./docs/PUBLICATION_AUDIT.md).
