// Generates the nginx CSP include from the API origin compiled into the bundle (REACT_APP_API_BASE_URL / REACT_APP_SOCKET_URL). Run at image build time.
//   node scripts/gen-csp.js > ode-csp.inc
const origin = (v) => { try { const u = new URL(v); return u.origin } catch { return null } }
const api = origin(process.env.REACT_APP_API_BASE_URL || ""), sock = origin(process.env.REACT_APP_SOCKET_URL || process.env.REACT_APP_API_BASE_URL || "")
const ws = (o) => (o ? o.replace(/^http/, "ws") : null)
const connect = ["'self'", api, sock, ws(api), ws(sock)].filter(Boolean)
const policy = [
  "default-src 'none'",
  // No 'unsafe-inline'/'unsafe-eval' for scripts: the build uses INLINE_RUNTIME_CHUNK=false; Google Identity Services is the only third-party script.
  "script-src 'self' https://accounts.google.com/gsi/client",
  // React/Quill set inline style attributes, so style-src needs 'unsafe-inline' (documented, scripts stay strict). GIS injects a stylesheet from accounts.google.com.
  "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style",
  "img-src 'self' data: https:", // pasted images are data: URIs; Google profile pictures are https
  "font-src 'self' data:",
  `connect-src ${[...new Set(connect)].join(" ")}`,
  "frame-src https://accounts.google.com/gsi/",
  "manifest-src 'self'", "worker-src 'self'", "base-uri 'self'", "form-action 'self'", "object-src 'none'", "frame-ancestors 'self'",
].join("; ")
process.stdout.write(`add_header Content-Security-Policy "${policy}" always;\n`)
