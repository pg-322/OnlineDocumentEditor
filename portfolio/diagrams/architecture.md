# Technical Architecture Diagrams

## 1. High-Level System Architecture

```mermaid
flowchart LR
    Browser["React 18 + Quill 2 + Yjs Client"] -->|HTTPS / REST| Nginx["Nginx Reverse Proxy"]
    Browser <-->|Socket.IO / Yjs Sync| Nginx
    Nginx --> API["Backend (Express 5 + Socket.IO)"]
    API --> Mongo["MongoDB (Mongoose 9)"]
    API -.->|Optional HA Mode| Redis["Redis / Redis Sentinel"]
    API -->|Internal HTTP| Renderer["PDF Renderer Service"]
```

## 2. Authentication & Refresh Flow

```mermaid
sequenceDiagram
    participant C as React Client
    participant A as Express API
    participant G as Google OAuth
    participant M as MongoDB
    C->>A: POST /auth/google (ID token)
    A->>G: Verify ID token
    G-->>A: Verified profile
    A->>M: Upsert user
    A-->>C: Short-lived JWT + HTTP-only refresh cookie
    Note over C,A: On page reload (no token in localStorage)
    C->>A: POST /auth/refresh (Cookie + X-ODE-CSRF: 1)
    A-->>C: New JWT access token
```

## 3. Real-Time Collaboration & Persistence

```mermaid
flowchart TD
    E1["User A Edit (Quill 2)"] --> Y1["Yjs Doc Update"]
    Y1 -->|Socket.IO| S["Backend Collab Handler"]
    S -->|Optional Redis Adapter| S2["Peer Backend Instance"]
    S --> F["MongoDB Fencing Check"]
    F --> DB["Persist Yjs State & Version"]
    S -->|Broadcast| E2["User B (Quill 2 + quill-cursors)"]
    S2 -->|Broadcast| E3["User C"]
```
