# Control Gap Tracker

Status: active
Owner: security
Last reviewed: 2026-12-29
Review cadence: 180d

This tracker connects threats to controls, tests, CI gates, logs, alerts, playbooks, and evidence. A control is not production-complete until every column has a concrete artifact. Statuses below reflect a repository and production-contract review on 2026-12-29; they do not claim live production proof where a row says otherwise.

Playbook names in the table refer to files in `security/playbooks/`; all nine were verified present on 2026-12-29.

| Threat | Prevent Control | Test | CI Gate | Log/Event | Alert/Detection | Playbook | Evidence Status |
|---|---|---|---|---|---|---|---|
| Account takeover | Login throttling, production `AUTH_LOCKOUT_MODE=enforce`, MFA/TOTP/passkey, admin MFA contract and step-up, enforced Auth Shield | `bun run security:auth` | Security Gates tests plus `bun run security:controls` | Auth security telemetry (`aura_auth_security_events_total`), auth security outbox | Login-failure alert rule declared; metric/emitter gap tracked by R-008 | `account-takeover.md` | Partial — live admin MFA proof R-001 |
| Tenant data leak | Owner/tenant checks, admin policy; Trust Fabric is staged in shadow mode | `bun run security:idor` | Security Gates tests | Denial telemetry; named alert event emitter not found in repo review | Alert rule declared; metric/emitter gap R-008 | `tenant-data-leak.md` | Partial |
| Upload malware | Magic-byte, MIME, and extension checks; malware scan integration; production upload scan is staged off | `bun run security:malware-runtime` | Security Gates tests; control inventory gate | `aura_upload_security_events_total`; upload telemetry | Malware alert rule declared; metric/emitter gap R-008 | `malware-upload.md` | Partial — production scan staged until 2026-12-31, R-002 |
| Secret leak | Gitleaks and redaction policy | `bun run security:secrets` | Gitleaks job | CI scanner results | CI failure | `secret-leak.md` | Partial |
| Dependency compromise | bun audit, OSV, Trivy, SBOM | `bun run security:deps` | Dependency and SBOM jobs | CI scanner results | CI failure | `dependency-zero-day.md` | Partial |
| SSRF | Central `guardedFetch` with per-hop redirect re-validation, private-IP blocking/DNS pinning, operator-mode adoption across outbound service HTTP, and source-contract tests | Egress/remote-fetch security tests | Security tests and egress source-contract checks | Egress guard logs/metrics; alert rule declared, metric gap R-008 | SSRF alert rule declared; metric gap R-008 | `ssrf-attempt.md` | Closed (R-012) |
| Webhook forgery/replay | Signature, timestamp, and event-ID checks; unique `PaymentEvent.eventId`; claim-before-effect lease with fencing token and dedupe | `bun run security:webhooks` plus `webhookDuplicateDelivery.test.js` | Security tests | Webhook audit/security events; replay alert rule declared, metric gap R-008 | Signature-failure alert rule declared; metric gap R-008 | `production-regression.md` | Closed (R-013) |
| Admin abuse | Admin MFA/passkey/fresh-login policy, sensitive action registry and middleware, Admin Security Recovery V2, audit logs | `bun run security:admin` | Security tests and CODEOWNERS (not required by branch protection) | Admin audit/security events | Admin anomaly review; alert coverage not proven | `admin-abuse.md` | Partial — R-001, R-007, R-015 |
| Runtime compromise | Non-root Dockerfile (`USER bun`); compose lacks read-only filesystem, capability drops, and no-new-privileges; Falco rule file `security/detections/falco-runtime-rules.yml` and notes under `infra/runtime-security/falco/` exist | Trivy image scan and runtime policy review | Trivy image job | Falco deployment is not proven | Runtime detection not proven | `production-regression.md` | Gap — R-005, R-018 |
| Backup destruction | Encrypted/immutable backup target documented; production backup workflow, SSM restore dispatch, and local isolated restore drill | `bun run security:backup-restore-drill` | Manual release evidence | Backup workflow logs | Backup deletion/change alert not proven | `ransomware-backup-restore.md` | Partial — R-006 |
| Missing threat rationale | Assets, trust boundaries, abuse cases, STRIDE, and reviewed risk register | Threat model and risk register review | Evidence Check and docs gates | Review records | High-risk change without review | `production-regression.md` | Partial |
| Service-to-service compromise | Auth Shield and Invisible Fabric trusted edge enforced by production contract; mTLS, service identity, segmentation, and service-account proof missing | Internal API policy tests | Security tests and manual mesh gate | Service authorization denials; named alert event not verified | Internal denial spike not proven | `ssrf-attempt.md` | Partial |
| IaC misconfiguration | Trivy config and Checkov/tfsec/Terrascan report scripts; baseline triage open | `bun run security:iac` | IaC Security Scan | CI IaC scan artifacts | CI failure or accepted-risk expiry | `production-regression.md` | Partial — R-021 |
| Artifact tampering | SBOM, provenance attestation for main pushes, and action/image pin checks; Cosign/Sigstore image verification not implemented | `bun run security:supply-chain-pins` | Supply Chain Integrity and SBOM jobs | Provenance verification record | Signature/provenance failure | `dependency-zero-day.md` | Partial — R-009, R-017 |
| PII leakage or misuse | Classification and data-flow map; field encryption enforced by production contract with KMS envelope AES-256-GCM; account privacy lifecycle behind a fail-closed activation gate; DLP/export/delete evidence missing | `bun run security:logging` plus account privacy tests | Evidence Check and manual review | Privacy job/auth telemetry; `db.sensitive_read` and `dlp.match.detected` emitters not found in repo review | DLP/sensitive-read alerts not proven — R-008 | `tenant-data-leak.md` | Partial — R-019 |
| Vulnerability aging | Scheduled scans, CVE triage, patch SLA policy, exploitability ranking | Weekly review and retest | Dependency/SAST/Trivy gates | Vulnerability review record missing | SLA breach | `dependency-zero-day.md` | Gap — R-020 |
| Abuse/fraud behavior | Rate limits and webhook replay store; auth risk engine in monitor mode, abuse shield blocking staged off | Auth/rate-limit/webhook/business-logic tests | Focused Security Tests | Auth security telemetry; named abuse alert events not found in repo review | Abuse anomaly alert rules declared; metric/emitter gap R-008 | `account-takeover.md` | Partial — R-011, R-014 |
| Security regression depth | Negative test design plan; strict route enforcement coverage checker; auth bypass, tenant, SSRF, upload, permission matrix suites | Security regression suites and `bun run security:routes:coverage:strict` | Focused Security Tests | Security test failures | Fuzz finding or bypass failure | `production-regression.md` | Partial — R-003, R-016 |
| Incident evidence gap | Reviewed incident response document and nine playbooks; tabletop evidence missing | Tabletop drill | Manual release evidence | Incident timeline and evidence bundle | Postmortem action overdue | [Incident Response](./incident-response.md) | Partial — R-015 |
| Known exposure / misconfiguration drift | Nuclei template scans on a local preview or configured target | `bun run security:nuclei` | `nuclei-scan.yml` scheduled and dispatch (non-blocking until baseline is clean) | `nuclei-report.jsonl` / SARIF under the `nuclei` category | Scan report triage | [Nuclei policy](./nuclei-policy.md) | Partial |
| Authenticated surface abuse | Authenticated ZAP scan of staging as a seeded disposable smoke user | `bun run security:zap:auth` | `authenticated-security-testing.yml` scheduled and dispatch (staging only, production origins refused) | `zap-auth-report.html` artifact | Scan report triage | pentest report | Gap — staging is decommissioned, so live target is unavailable |

## Current Hard Gates

- Tests: `bun run test`
- Control inventory: `bun run security:controls`
- Dependency audit: `bun run security:deps`
- Secret scan: `bun run security:gitleaks` or `bun run security:secrets`
- SAST: `bun run security:semgrep`
- Filesystem/container scan: `bun run security:trivy`, `bun run security:trivy:image`
- IaC evidence scan: `bun run security:iac`
- Supply-chain pin check: `bun run security:supply-chain-pins`
- Header/CORS/CSRF/auth/upload/security tests: root `security:*` scripts
- Route enforcement coverage: `bun run security:routes:coverage:strict`
- Evidence file presence: `bun run security:evidence`

## Baseline Run

See [baseline-scan-results.md](./baseline-scan-results.md) for the latest local baseline command results and scanner availability gaps.

## Scheduled Live Scans (non-blocking until baselines are clean)

- `nuclei-scan.yml` — Nuclei template scan of a local preview or configured target. Reports all findings, uploads SARIF, and exits zero until the triaged baseline in `nuclei-exceptions.json` is clean; then promotes to a blocking gate via `security:nuclei:strict` (see [nuclei-policy.md](./nuclei-policy.md)).
- `authenticated-security-testing.yml` — authenticated ZAP scan of staging as a seeded smoke user. Requires `vars.STAGING_URL`, `secrets.SMOKE_USER_EMAIL/PASSWORD`, and `vars.ZAP_AUTH_FIREBASE_API_KEY` (or `vars.VITE_FIREBASE_API_KEY`); skips quietly when unconfigured. AWS staging is decommissioned, so this workflow cannot provide live coverage until an isolated target is restored and configured.
