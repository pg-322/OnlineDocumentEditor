# TLS setup and verification
Compose ships **without TLS** (the lb speaks plain HTTP on 8080/8081). Production must terminate TLS in front of it (cloud LB, Caddy, nginx, Traefik…). Settings the application needs behind TLS:
| Setting | Value | Effect |
|---|---|---|
| `TLS_TERMINATED=1` (backend env) | only when HTTPS is really in front | enables HSTS (max-age, includeSubDomains); never set it for plain HTTP |
| `NODE_ENV=production` | already set | refresh cookie becomes `__Secure-ode_rt` with `Secure`, `HttpOnly`, `Path=/auth`, `SameSite=Lax` |
| `CLIENT_ORIGIN` / `PUBLIC_WEB_ORIGIN` / `PUBLIC_API_ORIGIN` | the `https://` origins | CORS/CSRF allowlist; API origin is compiled into the SPA and its CSP `connect-src` (rebuild the frontend when it changes) |
| `TRUST_PROXY` | number of proxy hops in front of the backend (1 = lb only; 2 with one more TLS hop) | correct client IPs for rate limiting |
| `COOKIE_SAMESITE=none` | refused by `config/production.js` unless `TLS_TERMINATED=1` | only for cross-site deployments |

## Automated verification (self-signed test CA — NOT a production certificate)
`deploy/external-verification/05-tls.sh` generates a CA + server cert (`tls/gen-certs.sh`, SAN localhost/127.0.0.1), builds the frontend for `https://localhost:8444`, adds an nginx TLS proxy (`tls/compose.tls.yml`, ports 8443 SPA / 8444 API+websocket) and runs `qa/tls-verify.js` twice: phase A `TLS_TERMINATED=0` (HSTS must be absent), phase B `TLS_TERMINATED=1` (HSTS must be present). Checks: HTTPS handshake/TLS version/chain/SAN/expiry, CSP (default-src 'self', no script unsafe-eval/inline, connect-src = API origin), HSTS expectation, CORS allowlist (foreign origin gets no ACAO), CSRF (refresh/logout without `X-ODE-CSRF` or from a foreign Origin → 403; with header + allowed Origin but no cookie → 401).

Note: HSTS is emitted by the app whenever `TLS_TERMINATED=1`, including on any plain-HTTP port still reachable; browsers ignore HSTS received over HTTP (RFC 6797) but production should not expose plain HTTP at all (redirect 80→443 at the proxy).

## Manual items (stay UNTESTED until done)
1. **Cookie attributes after a REAL sign-in over HTTPS** — run `qa/google-real-verify.js` with `API=https://…` (reports `tls.cookies`), or inspect devtools → Application → Cookies: `__Secure-ode_rt`, HttpOnly ✔, Secure ✔, SameSite Lax, Path `/auth`; and confirm `localStorage`/`sessionStorage` hold no token.
2. **Certificate renewal/expiry**: with `CERT_DAYS=1 FORCE=1 tls/gen-certs.sh` issue a 1-day cert; after expiry `qa/tls-verify.js` must FAIL on the expiry check; renew (`FORCE=1 tls/gen-certs.sh`), `docker compose restart tls`, rerun → PASS. For a real CA use ACME auto-renewal (certbot/Caddy) and alert on < 14 days left.
3. Real-browser check of mixed content/CSP violations (qa/browser-deploy.js against the HTTPS origins: `STACK_WEB=https://localhost:8443 STACK_API=https://localhost:8444 NODE_EXTRA_CA_CERTS=…/ca.crt`, Playwright needs `ignoreHTTPSErrors` or the CA installed).
4. `style-src 'unsafe-inline'` remains in the SPA CSP (needed by Quill/React inline styles). Removing it needs nonces/hashes for every inline style: not assessed.
