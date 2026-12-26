# Docs / Online Document Editor (ODE) — Complete Engineering Handbook

Welcome to the comprehensive engineering textbook for **Docs / Online Document Editor (ODE)**. Every chapter, diagram, file reference, and interview question is reverse-engineered directly from the repository source code.

## Chapters

| # | Chapter | Focus |
|---|---|---|
| 00 | [Project Overview & Fundamentals](00-project-overview.md) | Problem, users, 4 perspectives, feature-to-code map |
| 01 | [Requirements, Constraints & Design Principles](01-requirements-and-features.md) | FRs, NFRs, limitations, engineering principles |
| 02 | [Complete Technology Stack Analysis](02-technology-stack.md) | Exact dependency versions & library interactions |
| 03 | [Technology Decisions & Comparative Trade-offs](03-technology-decisions.md) | React/Vue, Quill/ProseMirror, Yjs/OT, Mongo/Postgres, Redis+Fencing |
| 04 | [Complete System Architecture](04-system-architecture.md) | Topology, boot/shutdown, middleware pipeline, build/deploy |
| 05 | [Complete Folder & File Structure](05-folder-structure.md) | Repository tree, critical files, fragility warnings, "where to add X" |
| 06 | [Complete Frontend Internals](06-frontend-internals.md) | React hierarchy, Quill isolation, AuthContext, CSS & a11y |
| 07 | [Core Algorithms & Implementation](07-core-algorithms.md) | Yjs CRDT sync/compaction, 3-way OT draft rebase, RelativePosition anchors, Myers diff, TokenBucket, Fencing, Token rotation |
| 08 | [Data Flow & Execution Pipelines](08-data-flow.md) | End-to-end keystroke, offline, auth, restore, comment, export flows |
| 09 | [State Management & Internal Data Structures](09-state-management.md) | Ownership matrix, MongoDB schemas, invariants, state machine |
| 10 | [Performance & Optimization](10-performance.md) | Batching, lazy materialization, compaction, Highlight API, load testing |
| 11 | [Testing & Quality Engineering](11-testing-and-quality.md) | Testing pyramid, unit/integration/Playwright/CI suites |
| 12 | [Complete Engineering Interview Preparation](12-interview-preparation.md) | 30s/2m/5m pitches + 160 codebase-grounded interview Q&As |
| 13 | [Developer Operations & Troubleshooting](13-developer-operations.md) | Local dev, Docker/HA ops, debugging tree, troubleshooting |
| 14 | [Feature Modification Cookbook](14-feature-modification-guide.md) | 10 step-by-step modification recipes |
| 15 | [Architecture Decision Records (ADRs)](15-architecture-decisions.md) | Formal ADRs verified from source |
| 16 | [Comprehensive Glossary](16-glossary.md) | Project, distributed-systems, security, React & browser terms |
| 17 | [Progressive Learning Roadmap](17-learning-roadmap.md) | 7-level mastery path |

## Diagrams & References
- [All Mermaid Diagram Sources](ALL_MERMAID_DIAGRAMS.md) (`diagrams/mermaid/` & `diagrams/rendered/`)
- [Source File Index](references/source-file-index.md)
- [Feature-to-Code Map](references/feature-to-code-map.md)
- [Command Reference](references/command-reference.md)
