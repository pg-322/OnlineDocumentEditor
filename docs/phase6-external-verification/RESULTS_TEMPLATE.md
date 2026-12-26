# Results template
Machine-readable: `deploy/external-verification/results-template.json` (42 items, all `UNTESTED`; regenerate with `node deploy/external-verification/record.js template`). Each real run writes `evidence/external-verification/<run>/results.jsonl` (one record per item: id, status, command, start/end, exit code, passed/failed/skipped, log path, note) and `node record.js report` merges it with `images.json` into `results.json` and `REPORT.md`. Items with no record stay UNTESTED — a missing result is never a pass.

| Status | Meaning |
|---|---|
| VERIFIED | ran on the shipped images, exit 0, 0 failed, > 0 passed, 0 skipped |
| PARTIALLY_VERIFIED | ran but with skips, or only part of the item could be exercised (reason in `note`); skips are never counted as passed |
| FAILED | ran and failed (log referenced) |
| BLOCKED | could not run (missing tool/registry/credentials/stack unhealthy) |
| UNTESTED | not run |

Report skeleton (`REPORT.md` is generated; add the sections below by hand): 1) image table (tag, image ID, base digests, built time, Docker/Compose version); 2) per-group results with log paths; 3) **Substitute vs shipped**: the "Substitute baseline" column is earlier substitute-image/application evidence and must never be read as a shipped-image result; 4) CVE triage table; 5) open FAILED/BLOCKED/UNTESTED items; 6) decision: production-ready only if everything is VERIFIED or an accepted, documented PARTIALLY_VERIFIED.
Records must not contain secrets: scripts never print `.env` values or tokens; review logs before sharing.
