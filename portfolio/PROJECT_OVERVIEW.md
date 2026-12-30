# Project Overview — Online Document Editor

1. **Project Name:** Online Document Editor
2. **One-Line Description:** A real-time collaborative rich-text document editor powered by Yjs CRDTs, Socket.IO, Express 5, MongoDB, and optional Redis/Sentinel coordination.
3. **Problem Statement:** Single-writer document editors cause lost updates under concurrent editing, while naive multi-instance WebSocket servers diverge without durable coordination.
4. **Product Goals:** Conflict-free real-time collaboration, role-based access control, anchored comments, revision history, export (Markdown, DOCX, PDF), and horizontally scalable HA deployment.
5. **Main Users:** Teams, students, and engineers collaborating on structured documents.
6. **Major Capabilities:** Rich-text editing (Quill 2), live presence and cursors, comments and anchors, version history, document sharing, and multi-format export.
7. **Technology Stack:**
   - **Frontend:** React 18.3, React Router 7, Quill 2, quill-cursors, Yjs 13.6, Socket.IO client 4.8, lucide-react
   - **Backend:** Node.js (CommonJS), Express 5.2, Mongoose 9.3, Socket.IO 4.8, Yjs 13.6, ioredis 5.10, redis 5.11, `@socket.io/redis-adapter`, Helmet 8, express-rate-limit 8, google-auth-library, jsonwebtoken, docx
   - **PDF Renderer:** Dedicated `renderer/` Node.js microservice
   - **Infrastructure:** Docker, Docker Compose, Nginx, MongoDB, Redis / Redis Sentinel
8. **Architecture Summary:** Monorepo with `frontend/`, `backend/`, `renderer/`, `deploy/`, `qa/`, `docs/`, and `evidence/`.
9. **Backend Design:** Modular Express 5 API with layered rate limiting, structured logging that strips sensitive fields, centralized error handling, and Socket.IO collaboration handlers.
10. **Frontend Design:** React 18 SPA with `AuthProvider` cookie-based session refresh, protected routes, document dashboard, and Quill 2 + Yjs editor.
11. **Real-Time Communication:** Socket.IO rooms per document carrying Yjs sync/update messages and cursor awareness updates; optional `@socket.io/redis-adapter` for cross-instance fan-out.
12. **Persistence Model:** MongoDB via Mongoose 9 stores users, documents, versions, comments, and fencing metadata.
13. **Security Design:** Helmet security headers, strict CORS allowlisting, JWT access tokens with HTTP-only refresh cookie + `X-ODE-CSRF` header, Google OAuth verification, IP-aware socket rate limiting behind `TRUST_PROXY`, and secret-free structured logs.
14. **Testing Approach:** Jest + React Testing Library on frontend (61 tests passing), Node.js native test runner (`node --test`) on backend, and QA scripts under `qa/`.
15. **Deployment Architecture:** Single-instance or HA Docker Compose stacks (`docker-compose.yml`, `docker-compose.ha.yml`) with Nginx proxy and isolated `renderer/` service.
16. **Engineering Challenges:** Preventing split-brain writes across multiple backend instances, rate-limiting expensive Yjs sync bursts, and securing session refresh against CSRF without storing tokens in `localStorage`.
17. **Key Technical Decisions:** Yjs CRDTs over custom OT; MongoDB fencing tokens as durable authority over ephemeral Redis leases; dedicated PDF renderer microservice to isolate headless browser overhead.
18. **Trade-Offs:** `react-scripts` 5 simplifies setup but carries deprecation warnings; single-file CommonJS backend keeps tooling minimal at the cost of no built-in TypeScript checks.
19. **Lessons Learned:** Keep secrets strictly outside Git, validate proxy headers explicitly (`TRUST_PROXY`), and test authorization before flushing collaboration state.
20. **Future Improvements:** Migrate frontend bundler from `react-scripts` to Vite, add live CI badges and automated screenshot capture in Playwright, and expand HA integration testing in CI.
