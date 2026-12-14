---
name: security-audit
description: Full security audit of the whole repository (not just a diff) covering code, dependencies, secrets, Docker, and CI workflows. Use when asked for a security audit, a pre-release security check, or a periodic review.
---

# Repository security audit SOP

1. **Inventory:** list services, languages, entry points (HTTP routes, CLI, queue consumers), and where auth happens.
2. **Automated scans:** run whichever of these are installed, and record any that are missing:
   - Secrets: `gitleaks detect --no-banner --redact`
   - SAST: `semgrep scan --config p/default --config p/owasp-top-ten --quiet`
   - Dependencies: `pnpm audit --prod`
   - Containers and IaC: `trivy fs --severity HIGH,CRITICAL .`, `hadolint Dockerfile*`
   - CI: `actionlint`, plus a manual check of `permissions:`, unpinned actions, and `pull_request_target`
3. **Manual review:** delegate to the **security-reviewer** subagent, pointing it at the highest-risk areas first: auth, payments, file upload and download, outbound HTTP (SSRF), raw SQL, and admin endpoints.
4. **Triage:** remove false positives, and explain each one you drop in a single line.
5. **Report:** write `security-audit-<YYYY-MM-DD>.md` with:
   - a summary (counts by severity, plus an overall risk rating)
   - a findings table (severity, location, issue, exploit scenario, fix, effort)
   - the top 5 fixes in priority order
   - a list of tools that were not available
6. Don't fix anything during an audit unless the user asks. Offer to open one fix branch per CRITICAL or HIGH finding.
