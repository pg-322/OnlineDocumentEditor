# Online Document Editor — Engineering Portfolio Case Study

A real-time collaborative rich-text document editor built with **React 18**, **Quill 2**, **Yjs CRDTs**, **Socket.IO**, **Node.js / Express 5**, **MongoDB / Mongoose 9**, **Redis / Redis Sentinel**, and **Docker**.

## Table of Contents

- [Overview](#overview)
- [Architecture](#architecture)
- [Key Features](#key-features)
- [Verified Metrics](#verified-metrics)
- [Documentation](#documentation)
- [Screenshots](#screenshots)
- [Local Setup](#local-setup)
- [Known Limitations](#known-limitations)

---

## Overview

The Online Document Editor supports multi-user real-time collaborative editing using Yjs CRDT synchronization over Socket.IO, backed by MongoDB for durable persistence and optional Redis / Redis Sentinel coordination for multi-instance deployments with fencing tokens.

For the full deep dive, see [PROJECT_OVERVIEW.md](./PROJECT_OVERVIEW.md).

## Architecture

See [diagrams/architecture.md](./diagrams/architecture.md) for Mermaid diagrams covering:
- High-level system architecture
- Real-time Yjs & Socket.IO collaboration flow
- Authentication & cookie refresh flow
- Redis coordination & MongoDB fencing

## Key Features

- **Real-time Collaboration:** Yjs CRDT document state synced via Socket.IO with live collaborator cursors (`quill-cursors`).
- **Rich Text Editing:** Quill 2 editor with formatting toolbar, comments, and anchored comments.
- **Auth & Security:** Google OAuth verification, short-lived JWT access tokens, HTTP-only refresh cookies with `X-ODE-CSRF` header protection, Helmet headers, CORS allowlisting, and layered HTTP/socket rate limiting.
- **Persistence & Export:** MongoDB/Mongoose 9 models, version history, Markdown/DOCX export, and a dedicated `renderer/` microservice for PDF generation.
- **High Availability Ready:** Optional standalone Redis or Redis Sentinel mode with per-document locks and MongoDB fencing tokens (`docker-compose.ha.yml`).

## Verified Metrics

| Metric | Value | Source |
| --- | --- | --- |
| Frontend test suites | 7/7 passed (61/61 tests) | `CI=true npm test -- --watchAll=false` |
| Frontend gzipped bundle | 202.39 kB JS / 13.74 kB CSS | `npm run build` |
| Backend security tests | 11/11 passed | `node --test test/security.test.js` |
| Candidate repo real secrets | 0 | `gitleaks detect --no-git --redact` |

## Documentation

- [Project Overview](./PROJECT_OVERVIEW.md)
- [Architecture Diagrams](./diagrams/architecture.md)
- [Screenshot Index](./SCREENSHOT_INDEX.md)
- [Publication Audit](../docs/PUBLICATION_AUDIT.md)
- [Publication Verification](../docs/PUBLICATION_VERIFICATION.md)
- [Security Policy](../SECURITY.md)

## Screenshots

See [SCREENSHOT_INDEX.md](./SCREENSHOT_INDEX.md). No fabricated or placeholder screenshots are included; live captures require running the stack locally with MongoDB and synthetic test accounts.

## Local Setup

See the root [README.md](../README.md) for installation, `.env.example` setup, Docker Compose, and test commands.

## Known Limitations

- Live Playwright screenshot capture and full HA/Sentinel failover tests were not executed during the headless publication pass.
- `backend/test/rendererService.test.js` requires a live Chromium/renderer service to pass PDF rendering assertions.
