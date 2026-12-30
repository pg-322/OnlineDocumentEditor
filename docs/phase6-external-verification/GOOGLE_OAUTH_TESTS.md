# Real Google OAuth verification
Locally signed tokens (`backend/test/integration/googleAuth.test.js`, 10/10) prove the application's checks but **not** Google itself (real certificates/JWKS rotation, consent screen, client configuration). Keep those results separate: they are "locally signed", the table below is "real provider".

## Prerequisites (you supply them — never commit them)
1. Google Cloud project → OAuth consent screen → OAuth client of type *Web application*; add Authorized JavaScript origins: the SPA origin(s) and `http://localhost:3000` (for the token helper).
2. `.env`: `GOOGLE_CLIENT_ID=<client id>` (public value; also compiled into the frontend → rebuild: `01-build-shipped.sh`). `NODE_ENV=production` already makes the nonce **required**.
3. A stack running on the shipped images (`02-verify-images.sh` or `03` leaves one) reachable at `API`.
4. Optional second OAuth client (for the audience case).

## Getting tokens
`POST $API/auth/nonce` → `{nonce}`. Serve `deploy/external-verification/google/get-token.html` (`cd deploy/external-verification/google && python3 -m http.server 3000`) and open `http://localhost:3000/get-token.html?client_id=<id>&nonce=<nonce>`; sign in; copy the shown token into an environment variable (never into a file in the repo). Each valid token needs its **own** nonce; tokens live ~1 hour.

## Test procedure → `qa/google-real-verify.js`
```bash
API=https://api.example.com ORIGIN=https://app.example.com \
TOKEN_VALID=… TOKEN_VALID_2=… TOKEN_OTHER_AUD=… TOKEN_EXPIRED=… TOKEN_NO_NONCE=… \
COMPOSE_FILE="docker-compose.yml:…" node qa/google-real-verify.js
```
| Case | Input | Expected | Automated by |
|---|---|---|---|
| Valid sign-in | `TOKEN_VALID` (fresh, with nonce) | 200, access token in body, refresh cookie `HttpOnly; SameSite; Path=/auth` (+`Secure`/`__Secure-` over HTTPS) | yes (`google.valid`, `tls.cookies`) |
| Reused nonce | same token again | 401 | yes |
| Invalid signature | `TOKEN_VALID_2` with a flipped signature | 401 | yes |
| Cross-instance replay | `TOKEN_VALID_2` sent to backend1 then backend2 directly (`docker compose exec`) | 200 then 401 | yes (needs `COMPOSE_FILE`) |
| Invalid audience | real token minted for another client id | 401 | yes if provided |
| Expired token | real token older than ~1 h | 401 | yes if provided |
| Missing nonce | real token minted without `nonce` | 401 (production) | yes if provided |
| Invalid issuer | cannot be produced with a real provider | – | **UNTESTED with real Google** (locally signed only) |
| Unverified-email linking | needs an account with `email_verified=false` | 401, no account linked | **UNTESTED with real Google** (locally signed only) |

Missing inputs are reported UNTESTED, never VERIFIED. Afterwards also verify manually: sign-out from one browser tab ends all tabs/sockets; nothing token-like in localStorage/sessionStorage; revoked session cannot refresh. Rotate/delete the test tokens; the script never prints or stores them.
