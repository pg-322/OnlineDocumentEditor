# Included in EVERY location that sets its own add_header (nginx does NOT inherit server-level add_header into a location that defines any).
add_header X-Content-Type-Options "nosniff" always;
add_header X-Frame-Options "SAMEORIGIN" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
add_header Permissions-Policy "camera=(), microphone=(), geolocation=(), payment=()" always;
add_header Cross-Origin-Opener-Policy "same-origin-allow-popups" always;   # GIS opens a popup; same-origin would break the sign-in window
include /etc/nginx/ode-csp.inc;
# HSTS is deliberately NOT here: it belongs to the TLS-terminating proxy (see deploy/nginx-lb.conf / docs), never to a plain-HTTP listener.
