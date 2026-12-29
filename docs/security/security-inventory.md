# Security Inventory

Status: needs-review
Owner: security
Last reviewed: 2026-05-25
Review cadence: 180d

> **Review overdue.** Last reviewed 2026-05-25; this document may not reflect the current code, configuration, or production state. Verify before relying on it operationally.

This inventory records what is visible in the repository at the time of the zero-trust architecture branch. "Present" means code, config, tests, or docs exist in this repo; it does not prove live production activation.

| Area | Present? | Current Protection | Missing | Risk |
|---|---:|---|---|---|
| Auth | Yes | Firebase token verification, browser session service, CSRF middleware, trusted-device/WebAuthn signals, Duo step-up tests, admin access policy, auth telemetry | Prove production MFA/passkey enforcement and refresh-token rotation from live config | High |
| Uploads | Yes | Upload token checks, size/MIME/extension checks, magic-byte verification, unsafe filename block, malware scan integration, upload telemetry, runtime malware validation script | Prove production ClamAV/YARA availability and quarantine storage policy | Critical |
| API | Yes | Helmet/CSP, CORS allowlist, request IDs, body limits, Redis-backed rate limiting, origin protection, timeout middleware, validation helpers | Per-route proof matrix for every public/admin/AI/search endpoint | High |
| Database | Partial | Mongoose models, owner checks in security tests, Redis health checks, production DB contract audits, local isolated restore drill | DB-level RLS is not applicable to Mongo; document app-layer tenant guarantees, managed-backup restore evidence, DB audit export | High |
| CI/CD | Yes | Existing security workflow, free scanner workflow, dependency audit scripts, secret scan script, Semgrep, Trivy, ZAP, Hadolint, Checkov/tfsec/Terrascan reports, SBOM, supply-chain pin check, security test suites | Cosign signature verification before deploy, external staging DAST URL, explicit high-risk manual review proof | Critical |
| Logs | Yes | Request IDs, HTTP request logs, auth security events, upload security telemetry, admin notifications, Prometheus metrics | SIEM export proof, tamper-resistant storage, alert delivery evidence | High |
| Runtime | Partial | Dockerfile, compose files, observability compose, edge assets, Trivy image scan script | Non-root/read-only/container capability proof and Falco runtime detection deployment | High |
| Incident Response | Partial | Incident and emergency docs, rollback workflows, status-watch workflow | Security-specific playbooks mapped to every critical alert | High |
| Threat Modeling | Yes | Assets, trust boundaries, abuse cases, STRIDE matrix, risk register mapping | Review cadence evidence | High |
| Zero Trust Internal | Partial | Service mesh policy, egress/SSRF policy targets, least-privilege requirements | mTLS/service identity deployment proof | High |
| Data Governance | Partial | Data classification, PII map, DLP/tokenization policy | DLP test, export/delete test, field-level encryption review | High |
| Vulnerability Management | Partial | Patch SLA and review cadence policy | Weekly review records and retest artifacts | High |

## Default-Off Security Flags

These flags ship `false`. That is a deliberate operational choice, not an oversight:
each one is staged behind an activation gate so it can be enabled after evidence
exists, and each has an owner. Do not enable any of them as a code change — enabling
them is a production decision with a readiness requirement.

| Flag | Default | Controls | Enable when | Owner |
| --- | --- | --- | --- | --- |
| `MFA_ENABLED`, `MFA_TOTP_ENABLED`, `MFA_PASSKEY_ENABLED` | `false` | Customer/seller MFA. Admin step-up is enforced separately and is not covered by this flag. | Staging rollout verification is complete and passkey recovery is proven. See `admin-step-up-mfa.md`, `aura-mfa-staging-rollout-verification.md`. | Security owner |
| `MFA_REQUIRED_FOR_ADMINS`, `MFA_REQUIRED_FOR_SELLERS` | `false` | Makes MFA mandatory rather than available. | After `MFA_ENABLED=true` is proven and an account-recovery path exists for locked-out sellers. | Security owner |
| `SECURITY_EVENT_LEDGER_ENABLED` | `false` | Tamper-evident hash-chained security event ledger. Without it, a database attacker can alter or delete audit rows undetected. | `SECURITY_EVENT_LEDGER_SECRET` is provisioned and `.github/workflows/security-ledger-integrity.yml` runs `server/scripts/verify-security-event-ledger.mjs` daily at 04:17 UTC through SSM. See `phase5-evidence-and-behavior.md`. | Platform owner |
| `FIELD_ENCRYPTION_ENABLED` | `false` | AES-256-GCM field-level encryption via KMS envelope keys. Phone numbers currently rely on the blind-index scheme in `server/models/User.js`; plaintext values may exist where this is off. | KMS key and previous-key rotation path are provisioned and `server/services/fieldEncryptionService.js` is load-tested. | Data owner |

`SECURITY_EVENT_LEDGER_ENABLED` and `FIELD_ENCRYPTION_ENABLED` are the two with real
audit-forensics and data-at-rest exposure while off. Neither is asserted at startup,
so a production deploy with them unset starts cleanly. That is intentional for
rollout; it also means the posture is invisible unless someone checks.

## Edge

- DNSSEC: Not proven in repo. Track with DNS provider evidence.
- CDN: Present via Vercel/Netlify/CloudFront-facing docs and routing config.
- WAF: Present as Cloudflare and AWS WAF planning/config assets.
- Bot protection: Partial; Cloudflare/Turnstile readiness scripts and tests exist.
- Rate limiting: Present; Redis-backed distributed rate limiter plus edge rate-limit config.
- Secure headers: Present; Helmet/CSP in `server/index.js` and header security tests.

## Identity

- MFA: Partial; Duo/OIDC and trusted-device/passkey signals exist. Production enforcement needs environment evidence.
- OAuth/OIDC: Present through Firebase auth and Duo OIDC-related tests.
- Passkeys: Partial; WebAuthn trusted-device service exists.
- Session rotation: Partial; browser session service and token/session tests exist.
- Refresh token rotation: Not fully proven from repo inventory.
- RBAC: Present for admin middleware and route tests.
- ABAC: Partial; admin policy and risk/assurance services exist.
- Tenant isolation: Partial; IDOR tests exist, but a full object-by-object route matrix is still required.
- Admin access controls: Present; strict admin policy supports MFA/passkey/allowlist/fresh-login gates.

## App Security

- Input validation: Present across validators with Zod and route validators.
- Output encoding: Partial; frontend escaping is React-default, XSS sanitizer exists server-side.
- SQL injection protection: Not applicable for Mongo paths; NoSQL injection sanitizer exists.
- XSS protection: Present via CSP and XSS sanitizer; keep tests current.
- SSRF protection: Partial; remote media/catalog tests exist, but a single allowlisted egress client remains a target.
- CSRF protection: Present with CSRF middleware and tests.
- Upload scanning: Present through upload security pipeline and malware scan service.
- File quarantine: Partial; failed scans are blocked, but quarantine storage evidence is not yet complete.

## Data

- Encryption at rest: Not proven in repo; must be collected from Mongo/object-store provider.
- TLS in transit: Partial; production DB/TLS evidence needed.
- Row-level security: Not applicable to Mongo; app-layer owner/tenant checks required.
- Audit logs: Partial; auth/upload/admin/support/status audit-style events exist.
- Backups: Documented with configuration checks; managed-provider backup restore still needs retained evidence.
- Restore drill: Local isolated fixture drill exists; real managed-backup restore evidence is still required.
- Retention/deletion: Partial; soft-delete and account governance paths exist.

## Supply Chain

- Protected branch: Must be enabled in GitHub settings; document evidence after activation.
- CODEOWNERS: Added in this branch.
- SAST: Present via Semgrep scripts/workflows.
- SCA: Present via npm audit and OSV/free scanner scripts.
- Secret scanning: Present via Gitleaks scripts/workflows.
- Container scanning: Present via Trivy scripts/workflows.
- SBOM: Added to security-gates workflow in this branch.
- Provenance: Partial; SBOM provenance attestation is configured for main branch pushes.
- Image signing: Policy added; Cosign/Sigstore signature verification remains a release gap.
- IaC scanning: Present via Trivy config plus Checkov, tfsec, and Terrascan report artifacts.
- Action/image pinning: Partial; mutable workflow refs and latest scanner image tags are checked.
- DAST: Present via ZAP baseline with local preview fallback; external staging URL improves live coverage.
- Manual review gate: Partial; CODEOWNERS and branch protection still need GitHub activation.

## Runtime

- Non-root containers: Not proven; server Dockerfile must be reviewed and hardened if needed.
- Read-only filesystem: Not proven.
- Seccomp/AppArmor: Not proven.
- Network policies: Not proven.
- Runtime detection: Falco-style rules exist; deployment and alert evidence still required.
- Container escape detection: Rules exist; tabletop/drill evidence still required.

## Monitoring

- Structured logs: Present in backend logger and request pipeline.
- Auth logs: Present through auth security telemetry.
- Upload logs: Present through upload security telemetry.
- Admin audit logs: Partial; admin actions and notifications exist, but a central admin audit evidence query is needed.
- DB audit logs: Not proven.
- SIEM: Not proven.
- Alerts: Partial; Prometheus alert files exist for login/upload security.
- Incident playbooks: Added in this branch.

## Threat Modeling

- Assets: Present in threat model.
- Trust boundaries: Present in threat model.
- Abuse cases: Present for account takeover, tenant crossing, upload bypass, SSRF, webhooks, signup/OTP abuse, admin misuse, supply-chain tampering, and runtime escape.
- STRIDE: Present in threat model.
- Risk register: Present and mapped to threat areas.

## Zero Trust Internal Security

- mTLS between services: Policy target; production proof missing.
- Service identity: Policy target; service account inventory needed.
- Network segmentation: Policy target; security group/compose/network-policy proof needed.
- Egress control: Partial through SSRF requirements and tests.
- Internal API authorization: Policy target; service caller tests needed.
- Least-privilege service accounts: Policy target; monthly access review required.

## Vulnerability Management

- Scheduled dependency scans: Present in CI; scheduled review evidence needed.
- Weekly vulnerability review: Policy target.
- CVE triage: Policy target.
- Patch SLA: Present in policy.
- Exploitability ranking: Policy target.
- Security backlog: Required for open/accepted findings.
- Retesting after fixes: Required before closing findings.
