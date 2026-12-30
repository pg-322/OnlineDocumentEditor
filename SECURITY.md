# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in this project, please report it responsibly by opening a private security advisory on GitHub or contacting the repository owner directly rather than filing a public issue with exploit details.

## Secret Management

- Never commit `.env`, `.env.*`, API keys, OAuth client secrets, JWT signing secrets, TLS private keys, or MongoDB keyfiles.
- Use `backend/.env.example` and `frontend/.env.example` as templates for local configuration.
- Rotate any credential that was ever placed in a local environment file if there is any chance it was exposed or shared.
- In production, inject secrets via a dedicated secret manager or container orchestration environment variables.

## Authentication & Session Security

- Access tokens are short-lived JWTs; session refresh uses an HTTP-only cookie flow with CSRF header protection (`X-ODE-CSRF`).
- `JWT_SECRET` must be a long, cryptographically random string (e.g., `openssl rand -hex 48`).
- Google OAuth client IDs should be restricted to authorized origins in the Google Cloud Console.
- Configure `CLIENT_ORIGIN` strictly to the frontend origin(s) allowed to call the API and Socket.IO server.

## Database & Coordination Security

- Never expose MongoDB or Redis directly to the public internet.
- Enable authentication and TLS for MongoDB replica sets and Redis / Redis Sentinel deployments.
- Use `deploy/ha/mongo-keyfile` only as a locally generated, non-committed secret file with strict permissions (`chmod 400`).

## Supported Development Setup

Only the current `frontend/`, `backend/`, and `renderer/` architecture is actively maintained. The legacy `client/` and `server/` directories are retained on the repository strictly to preserve historical context and prior commits.

## Notice

This repository does not claim any third-party security certification or external penetration test approval.
