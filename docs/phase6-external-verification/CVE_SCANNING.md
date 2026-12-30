# Container CVE scanning
Run after the build: `deploy/external-verification/06-trivy.sh` (Trivy, vulnerability scanner only; install from https://trivy.dev; DB from `ghcr.io/aquasecurity/trivy-db`, mirror with `TRIVY_DB_REPOSITORY`). Offline hosts: pre-download the DB (`trivy image --download-db-only`) and pass `--skip-db-update`.
Images scanned: `ode-shipped-backend:verify`, `ode-shipped-renderer:verify`, `ode-shipped-frontend:verify`, `nginx:1.27-alpine` (lb + render-proxy), `mongo:7.0`, `redis:7.2-alpine`.
Recorded per image (`evidence/external-verification/<run>/cve/`): `trivy-version.txt` (scanner + DB version/timestamp appear in `trivy --version`), `<name>.json` (full data: package, installed and fixed versions, severity, advisory id), `<name>.txt` (table), image ID/digest, counts. Status: VERIFIED = scan completed with 0 critical/high; PARTIALLY_VERIFIED = scan completed, critical/high present → triage required; BLOCKED = scan could not run.

## Triage table (fill in; do not delete findings, document each)
| Image | CVE / package | Severity | Installed → fixed | Exposure (runtime / build-only / unreachable) | Decision (fix / accept / mitigate) | Reason |
|---|---|---|---|---|---|---|
| | | | | | | |
Guidance: build-stage-only packages in multi-stage images do not ship; OS packages without a fixed version may be accepted with a note and a re-scan date; every accepted HIGH/CRITICAL needs an owner and expiry. Remediation: bump the base tag/digest, `apk upgrade` in the Dockerfile, rebuild, rescan — then **rerun the suites affected by the changed image** (the image ID changes).
Limits: Trivy covers OS and language-package CVEs known to its DB at scan time; it does not find misconfigurations in application code. Existing npm audit results are in PHASE6_DEPENDENCY_AUDIT.md. No scan result exists yet — none was run.
