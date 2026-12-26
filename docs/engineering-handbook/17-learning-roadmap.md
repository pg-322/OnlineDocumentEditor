# Chapter 17 — Progressive Learning Roadmap

Follow this 7-level roadmap to move from high-level familiarity to full architectural mastery of **Docs / Online Document Editor (ODE)**.

---

## Level 1 — Understand the Application (Product & User Flows)
- **Goal**: Operate the app locally and map every UI feature to its user workflow.
- **Read**: [Chapter 00](00-project-overview.md), [Chapter 01](01-requirements-and-features.md), `README.md`.
- **Practice**: Boot the app with `backend/test/e2e-server.js`, sign in as Ada/Grace, edit a doc, add comments, create checkpoints, compare diffs, restore a version, and export PDF/DOCX/MD.

## Level 2 — Understand the Technologies
- **Goal**: Explain why React 18, Quill 2, Yjs, Socket.IO, Express 5, Mongoose 9, Redis, and isolated Chromium were chosen over alternatives.
- **Read**: [Chapter 02](02-technology-stack.md), [Chapter 03](03-technology-decisions.md).
- **Checkpoint**: Explain why `Y.Text` + Quill 2 shrinks the binding (`yQuill.js`) to 53 lines, and why Redis leases alone cannot prevent split-brain writes.

## Level 3 — Understand the System Architecture
- **Goal**: Trace container boundaries, startup/shutdown lifecycles, middleware pipelines, and module boundaries.
- **Read**: [Chapter 04](04-system-architecture.md), [Chapter 05](05-folder-structure.md), Diagrams 01–05.
- **Inspect**: `backend/src/server.js`, `docker-compose.yml`, `deploy/nginx-lb.conf`, `frontend/src/App.js`.

## Level 4 — Understand Internal Implementation & Algorithms
- **Goal**: Trace every line of `CollabSession`, `yQuill`, `collabService`, `coordination`, `fencing`, `sessions`, `commentAnchor`, and `drafts`.
- **Read**: [Chapter 06](06-frontend-internals.md), [Chapter 07](07-core-algorithms.md), [Chapter 08](08-data-flow.md), [Chapter 09](09-state-management.md), [Chapter 10](10-performance.md).
- **Exercise**: Trace a single keystroke from `Quill` → `yQuill` → `CollabSession` → `collaborationSocket` → `collabService` → `fencing` → `MongoDB` → `@socket.io/redis-adapter` → peer `Quill`.

## Level 5 — Debug & Modify Confidently
- **Goal**: Diagnose `/ready` 503s, `FENCE_LOST`, GSI sign-in issues, and test failures without assistance; implement small changes safely.
- **Read**: [Chapter 11](11-testing-and-quality.md), [Chapter 13](13-developer-operations.md), [Chapter 14](14-feature-modification-guide.md).
- **Exercise**: Complete Recipe 8 (add `.txt` export using existing `deltaToPlainText`) and write a unit test in `backend/test/converters.test.js`.

## Level 6 — Design & Extend Independently
- **Goal**: Architect major extensions (e.g., S3 image uploads, Team/Workspace RBAC, Web Worker diffing, or Vite migration) while preserving durability, fencing, and CSP invariants.
- **Read**: [Chapter 15](15-architecture-decisions.md), `FINAL_PRODUCT_AUDIT.md`, `RUNBOOKS.md`.

## Level 7 — Explain Everything in Technical Interviews
- **Goal**: Deliver crisp 30-second, 2-minute, and 5-minute architecture explanations and handle deep-dive systems/frontend/security follow-ups.
- **Study**: [Chapter 12 — Complete Engineering Interview Preparation](12-interview-preparation.md) (all 160 Q&As across Categories A–T).

---

## Cross-References
- Previous: [Chapter 16 — Glossary](16-glossary.md)
- Handbook Home: [README.md](README.md)
