#!/usr/bin/env bash
# Step 6: CVE scan of every final image with Trivy (https://trivy.dev). Needs `trivy` and access to its vulnerability DB (ghcr.io/aquasecurity/trivy-db; pass TRIVY_DB_REPOSITORY for a mirror).
# Records scanner version, DB timestamp, image digest/ID, counts per severity and the full JSON/table reports. Findings are NEVER suppressed here: triage goes in CVE_SCANNING.md's table.
. "$(dirname "$0")/lib.sh"; command -v trivy >/dev/null || { for i in backend renderer frontend nginx mongo redis; do rec add --id cve.$i --status BLOCKED --note "trivy not installed"; done; echo "trivy not found (see docs CVE_SCANNING.md)"; exit 1; }
mkdir -p "$VERIFY_OUT/cve"; trivy --version > "$VERIFY_OUT/cve/trivy-version.txt" 2>&1; cat "$VERIFY_OUT/cve/trivy-version.txt"
declare -A IMG=([backend]=ode-shipped-backend:verify [renderer]=ode-shipped-renderer:verify [frontend]=ode-shipped-frontend:verify [nginx]=nginx:1.27-alpine [mongo]=mongo:7.0 [redis]=redis:7.2-alpine); rc=0
for k in backend renderer frontend nginx mongo redis; do img=${IMG[$k]}; s=$(now)
  if ! docker image inspect "$img" >/dev/null 2>&1; then rec add --id cve.$k --status BLOCKED --note "image $img not present"; continue; fi
  trivy image --quiet --scanners vuln --format json --output "$VERIFY_OUT/cve/$k.json" "$img" > "$VERIFY_OUT/logs/trivy-$k.log" 2>&1; r=$?
  trivy image --quiet --scanners vuln --format table "$img" > "$VERIFY_OUT/cve/$k.txt" 2>>"$VERIFY_OUT/logs/trivy-$k.log"
  if [ $r != 0 ] || [ ! -s "$VERIFY_OUT/cve/$k.json" ]; then rec add --id cve.$k --status BLOCKED --exit $r --log "$VERIFY_OUT/logs/trivy-$k.log" --note "scan could not run (vulnerability DB download blocked?)"; rc=1; continue; fi
  sum=$(node -e "const j=require('$VERIFY_OUT/cve/$k.json'),c={CRITICAL:0,HIGH:0,MEDIUM:0,LOW:0,UNKNOWN:0};for(const r of j.Results||[])for(const v of r.Vulnerabilities||[])c[v.Severity]=(c[v.Severity]||0)+1;console.log('critical='+c.CRITICAL+' high='+c.HIGH+' medium='+c.MEDIUM+' low='+c.LOW+' unknown='+c.UNKNOWN+' id='+(j.Metadata&&j.Metadata.ImageID||'?').slice(0,19))")
  echo "$k ($img): $sum"
  # status: VERIFIED = scan completed with 0 critical/high; PARTIALLY_VERIFIED = scan completed but critical/high findings exist and need triage (CVE_SCANNING.md). Never "clean" by omission.
  st=VERIFIED; case "$sum" in *critical=0\ high=0*) ;; *) st=PARTIALLY_VERIFIED;; esac
  rec add --id cve.$k --status $st --exit $r --cmd "trivy image --scanners vuln $img" --start "$s" --end "$(now)" --log "$VERIFY_OUT/cve/$k.txt" --note "scan completed: $sum; findings still need triage (not suppressed)"
done; exit $rc
