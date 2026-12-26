# Chapter 06 — Complete Frontend Internals

## 1. Component Hierarchy Diagram

![Frontend React Component Hierarchy](diagrams/rendered/03-frontend-component-hierarchy.png)

*Source: [diagrams/mermaid/03-frontend-component-hierarchy.mmd](diagrams/mermaid/03-frontend-component-hierarchy.mmd)*

---

## 2. Entry Point & Routing (`index.js`, `App.js`)

1. **`frontend/src/index.js`**: Calls `createRoot(document.getElementById("root")).render(<React.StrictMode><App /></React.StrictMode>)` and imports `./styles.css`.
2. **`frontend/src/App.js`**: Wraps the app in `<AuthProvider>` → `<ToastProvider>` → `<Router>` (`BrowserRouter`), defining four routes:
   - `/login` → `<LoginPage />`
   - `/` → `<PrivateRoute><DocumentsDashboard /></PrivateRoute>`
   - `/documents/new` → `<PrivateRoute><NewDocument /></PrivateRoute>`
   - `/documents/:id` → `<PrivateRoute><EditorRoute /></PrivateRoute>`
   - `*` → `<Navigate to="/" replace />`
3. **Key Architectural Detail (`EditorRoute`)**:
   ```jsx
   function EditorRoute() {
     const { id } = useParams()
     return <TextEditor key={id} />
   }
   ```
   Using `key={id}` forces React to **completely unmount and remount `TextEditor`** whenever the user navigates between documents via the sidebar (`AppSidebar`), guaranteeing Quill instances, Socket.IO listeners, `CollabSession`, and timers never leak from one document to another.
4. **`NewDocument`**: Uses `const started = useRef(false)` so React 18 `StrictMode` double-invocation in development does not create two duplicate documents on `POST /documents`.

---

## 3. Authentication & HTTP Client (`AuthContext.js`, `LoginPage.js`, `lib/api.js`)

### `AuthContext.js`
- **State Owned**: `user`, `token` (boolean-like gate for effects; the *live* rotating token is stored in `lib/api.js` module variable `liveToken`), `loading`.
- **Cross-Tab Serialization**: Uses `navigator.locks.request("ode-refresh", fn)` (`withLock`) so two tabs refreshing at the same time serialize when supported by the browser.
- **Refresh Scheduling**: On `apply(data)`, sets `liveToken`, updates `user` & `token`, and schedules a proactive renewal timer at `Math.max(5000, ((data.expiresIn || 900) * 0.8) * 1000)` (at 80% of 15 min = 12 minutes).
- **Pre-Phase-6 Migration**: On mount, `refresh()` checks `localStorage.getItem("ode_auth")`; if a legacy JWT is found, it sends `Authorization: Bearer <legacy>` once to `POST /auth/refresh` (which exchanges it for an `HttpOnly` cookie session) and immediately deletes `ode_auth` from `localStorage`.

### `LoginPage.js`
- **`useGoogleButton(containerRef, onCredential)`**: Polls every 100 ms (up to 10 s / 100 tries) for `window.google.accounts`. Once loaded, `setup()` fetches a single-use nonce via `POST /auth/nonce`, awaits completion, calls `window.google.accounts.id.initialize(...)`, then calls `renderButton(...)`. A 1.5 s check detects if `containerRef.current.children.length === 0` (blocked by AdBlocker / Brave Shields / unauthorized origin) and displays an actionable notice (`state === "blocked"`).

### `lib/api.js`
- `api(apiBaseUrl, token, path, opts)` wraps `fetch`: injects `Authorization: Bearer ${liveToken || token}`, handles `204 No Content`, parses JSON errors into `ApiError(message, status)`, and **on `401`** calls `refresher()` once and retries the request transparently with the refreshed `liveToken`.
- `downloadFile(...)` parses `Content-Disposition: filename*=UTF-8''...`, creates an `ObjectURL` blob download link, clicks it, and revokes the URL after 1000 ms.

---

## 4. Document Library (`DocumentsDashboard.js`, `hooks/useDocuments.js`, `AppSidebar.js`)

- **`useDocuments.js`**: Fetches `GET /documents` (which omits `content` for fast payloads), exposes `remove`, `rename`, `setStar` (optimistic update with automatic rollback on error), and `duplicate` (prepends returned copy).
- **`DocumentsDashboard.js`**:
  - Owns `filter` (`all | starred | owned | shared`), `query`, `view` (`grid | list` persisted in `ode_view`), `sort` (`updated | title | created` persisted in `ode_sort`), `drawer` (mobile sidebar), `toDelete`, and per-card `busy` map preventing double-clicks on star/duplicate.
  - Computes `counts` and `visible` via `useMemo`.
  - Renders skeleton cards during loading, retryable error state, context-aware empty states, and `ConfirmDialog` before `DELETE /documents/:id`.

---

## 5. Master Editor Internals (`TextEditor.js` — 1,275 lines)

`TextEditor.js` orchestrates 7 subsystems simultaneously:

1. **Quill Mount & Isolation (`lines 283-334`)**:
   - Captures `pristineToolbar` HTML before instantiating `new Quill(container, { theme: "snow", modules: { toolbar, cursors: true, history: { delay: 800, maxStack: 200, userOnly: true } } })`.
   - Starts disabled (`q.disable()`) until document load + `CollabSession` sync complete.
   - Cleanup restores DOM cleanly (required for React 18 StrictMode double-mount).
   - Custom `imageHandler` reads files <= 2.5 MB (`MAX_IMAGE_BYTES`) as base64 Data URIs via `FileReader` and embeds them via `q.insertEmbed`.
   - `EditorToolbar.js` uses `export default memo(EditorToolbar)` so React never reconciles Quill's mutated toolbar DOM.
2. **Document Load & Draft Classification (`lines 340-384`)**:
   - Fetches `GET /documents/:id` with `AbortController`.
   - Populates initial Quill content silently (`quill.setContents(content, "silent")`), records `epochRef`, `ackedHashRef`, and `ackedContentRef`.
   - For editors (`owner`/`editor`), runs `pruneDrafts()`, `loadDraft(id)`, and `classifyDraft(...)` — offering `RecoveryDialog` if a recoverable or stale draft exists.
3. **Realtime Socket + `CollabSession` (`lines 390-583`)**:
   - Connects Socket.IO with `transports: ["websocket"]` and dynamic `auth: (cb) => cb({ token: getLiveToken() || token })` so reconnects always use the latest rotated access JWT.
   - Registers custom `retryLater()` timer because Socket.IO does not auto-reconnect after server-initiated `io server disconnect` or `connect_error` middleware rejection.
   - Listens for `document-restored`, `role-changed`, `access-revoked`, `document-deleted`, `comments-changed`, `users-present`, `user-typing`, `cursor-update`, `cursor-remove`.
   - Attaches `beforeunload` handler calling `finalFlushRef.current(quill)` to save an emergency `localStorage` draft and call `session.sendNow()`.
4. **Owner-Only Title Auto-Save (`lines 589-602`)**:
   - Debounces `PATCH /documents/:id` by 600 ms when `titleDirtyRef.current && role === "owner"`, updating the sidebar list via `rename(id, title)`.
5. **Live Comment Anchors (`lines 604-640`, `810-880`)**:
   - Re-computes `withLivePositions(comments, collabRef.current)` when `comments`, `collabReady`, or `anchorTick` (throttled every 250 ms on `ydoc` `"update"`) change.
   - On clicking a comment (`focusComment`), resolves positions synchronously against `collabRef.current` (avoiding the 250 ms memo lag), selects the range, scrolls into view, and flashes `comment-flash` via CSS Custom Highlight API for 1600 ms.
6. **A4 Page Rhythm & ResizeObserver (`lines 199-205, 668-696`)**:
   - Measures canvas width via `ResizeObserver`; switches automatically from `pages` to `flow` below `PAGES_MIN_WIDTH` (880 px).
   - Computes whole-number pages (`PAGE_HEIGHT = 1056` px [11 inches at 96 dpi, US Letter height, styled as "A4-style page rhythm" in the comment], `GAP = 32`, `UNIT = 1088`) on `text-change` and `resize` so the page background repeats seamlessly. (Note: exported PDFs in `pdfRenderCore.js` explicitly use `format: "A4"`.)
   - Note on draft merge base sizing: on initial load (`line 359`), `ackedContentRef` checks `JSON.stringify(content).length < MAX_BASE_LENGTH` (`200,000`), whereas `markAcked()` (`lines 230-233`) checks `q.getLength() < MAX_HASH_LENGTH` (`500,000`) and `q.getLength() < MAX_BASE_LENGTH` (`200,000`).
7. **Word/Character Counts & Shortcuts (`lines 642-666, 892-910`)**:
   - Throttles word/char calculation by 200 ms; binds `Cmd/Ctrl+S` (flush), `Cmd/Ctrl+F` (FindReplaceBar), `Cmd/Ctrl+/` (Shortcuts dialog).

---

## 6. Subcomponents & Accessibility (`components/`, `components/ui/`)

- **`EditorStatus.js`**: Displays unified status pill with precedence: `Read-only > Offline/Connecting > Error (+ Retry button) > Saving > Unsaved > Saved`. Uses `role="status"` and `aria-live="polite"`.
- **`FindReplaceBar.js` + `lib/rangeHighlight.js`**: Searches `indexedText(quill)` (mapping embeds to `\u0000` so string indices match Quill offsets!), paints `find-match` and `find-current` via `CSS.highlights` without mutating Quill's DOM, and preserves inline formatting (`inlineFormatAt`) on `Replace` / `Replace All` (iterating matches in reverse so earlier indices stay valid).
- **`SidePanel.js` + `HistoryPanel.js` + `VersionViewer.js`**:
  - `Outline`: Scans Quill Delta ops (250 ms debounce) for `header` attributes and jumps smoothly on click.
  - `Comments`: Supports open/resolved filter (`Show resolved (n)`), inline `CommentCard` reply box (`Cmd/Ctrl+Enter`), resolve/re-open, and inline delete confirmation (shown only to author or document owner).
  - `HistoryPanel` & `VersionViewer`: Keyset-paginated (`?before=<versionNumber>`), read-only Quill preview, word-level Diff tab (`Previous -> This` or `This -> Current`), and two-step `ConfirmDialog` before `restoreVersion`.
- **`ui/Dialog.js` & `ui/Menu.js`**: Full WAI-ARIA compliance — focus trapping (`Tab`/`Shift+Tab`), `Escape` to close, focus restoration to the opener element on unmount, arrow-key menu navigation, `role="dialog"`, `aria-modal="true"`, `aria-labelledby`.
- **CSS Architecture (`styles/tokens.css`, `styles/editor.css`, `*.module.css`)**: All colors/radii/surfaces are CSS custom properties; switching `[data-page="paper"]` on `<html>` flips `--page-bg`, `--page-fg`, and `--page-border` instantaneously without touching React component state in the canvas.

---

## Cross-References
- Previous: [Chapter 05 — Complete Folder & File Structure](05-folder-structure.md)
- Next: [Chapter 07 — Core Algorithms & Implementation](07-core-algorithms.md)
