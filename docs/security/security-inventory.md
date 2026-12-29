# Security Inventory

Status: active
Owner: security
Last reviewed: 2026-12-29
Review cadence: 180d

This inventory records what is visible in the repository and production example contract as of 2026-12-29. "Verified" means code, configuration, tests, or docs exist in the repository; it does not prove live production activation. Production activation remains **NO-GO** solely because the CloudFront default hostname accepts legacy TLS 1.0/1.1; see [TLS edge readiness](./pqc-tls-edge-readiness.md) and [risk register R-028](./risk-register.md).

## Current Snapshot

| Area | Repo/contract status | Current protection and verified evidence | Remaining gap |
|---|---|---|---|
| Auth | Verified in repo/contract | Firebase and legacy bearer verification, OIDC/Keycloak and Duo paths, browser session service, CSRF middleware, trusted-device/WebAuthn, TOTP/passkey/recovery MFA, sensitive-action middleware, auth telemetry. Production contract sets `MFA_ENABLED=true`, `MFA_TOTP_ENABLED=true`, `MFA_PASSKEY_ENABLED=true`, `MFA_RECOVERY_CODES_ENABLED=true`, `MFA_REQUIRED_FOR_ADMINS=true`, `AUTH_REQUIRE_MFA_FOR_ADMIN=true`, and `AUTH_LOCKOUT_MODE=enforce`. | Live production admin/user MFA and passkey proof remains R-001; production activation is NO-GO on legacy TLS. |
| Admin and recovery | Verified in repo | Admin middleware, sensitive-action registry and fresh-MFA middleware, audit/security events, Admin Security Recovery V2 with PQC `pqc1` grant transport. Live production recovery-grant browser drill passed on 2026-12-28 and cleanup was verified. A recovery grant permits one passkey enrollment ceremony and never authorizes an admin route. | Live access roster and provider exports remain in [Access Review](./access-review.md); branch protection has review/code-owner/environment gaps (R-007). |
| Uploads | Partial | Upload token checks, size/MIME/extension checks, magic-byte verification, unsafe-filename blocking, malware-scan integration, upload telemetry, runtime validation script, and local quarantine behavior. | Production contract keeps `UPLOAD_MALWARE_SCAN_ENABLED=false` staged until 2026-12-31; scanner and quarantine proof in production is R-002. |
| API and edge | Partial | Helmet/CSP, CORS allowlist, request IDs, body limits, Redis-backed distributed rate limiting, validators, Auth Shield enforced (no shadow mode, replay guard on, critical audit fail-closed), Invisible Fabric enabled with trusted-edge header required, and CloudFront as canonical edge. | CloudFront default hostname still accepts legacy TLS 1.0/1.1 (R-028, production NO-GO); live edge/WAF/DAST proof is incomplete (R-010); DNSSEC is not proven in repo. |
| SSRF and egress | Verified in repo | Central `guardedFetch` in `server/security/remoteFetchGuardService.js` with per-hop redirect re-validation, private-IP blocking, and connect-time pinning; operator-mode adoption covers outbound service HTTP; source-contract tests enforce use. R-012 is closed. | New or changed outbound integrations must stay on `guardedFetch` and pass source-contract review. |
| Database and backup | Partial | Mongoose models, owner/admin checks, IDOR and route tests, production contract requires `MONGO_REQUIRE_TLS=true` and `MONGO_REQUIRE_REPLICA_SET=true`; production backup workflow, SSM-dispatched restore script, local isolated restore drill, and `npm run security:backup-restore-drill` exist. | Retained managed-backup restore proof is still missing (R-006); object-by-object owner/tenant matrix is incomplete (R-003, R-016). |
| Field encryption | Verified in repo/contract | Production contract requires `FIELD_ENCRYPTION_ENABLED=true` unless explicit `ALLOW_PLAINTEXT_AT_REST_IN_PRODUCTION` acknowledgement is set; boot fails closed otherwise. `server/services/fieldEncryptionService.js` uses a KMS data-key envelope with AES-256-GCM and PQC modes that default to fail-closed `require` (disabled surfaces stay inert; enabled surfaces fail boot without a key reference). `defineEncryptedField` covers account phone, address name/phone/street address, order shipping street address, email delivery recipient email, client diagnostic IP/user-agent, OTP request metadata, and assistant thread content. The backfill script and field-encryption tests exist. | Live production backfill/ciphertext coverage and KMS rotation evidence are not captured in the repo; privacy lifecycle and DLP gaps remain under R-019. |
| Data governance and privacy | Partial | Classification, PII data-flow map, logging redaction rules, account privacy export/deactivation/deletion routes and services, idempotency and fail-closed activation gate (`ACCOUNT_CENTER_V2_PRIVACY`, policy approval, private bucket, KMS key), plus privacy service tests. | Production example contract does not define the privacy activation/policy variables; live export/delete completion and DLP/sensitive-read evidence are missing (R-019). |
| Runtime | Partial | `server/Dockerfile` runs as non-root `USER node` and Trivy image scanning exists; Falco rule file `security/detections/falco-runtime-rules.yml` and notes under `infra/runtime-security/falco/` exist. | Production compose files have no read-only filesystem, capability drop, seccomp/AppArmor, or no-new-privileges settings; Falco deployment and alert proof are missing (R-005, R-018). |
| Incident response | Verified docs | [Incident Response](./incident-response.md) is current and all nine playbooks under `security/playbooks/` exist; rollback and emergency controls are documented. | Tabletop exercise and postmortem evidence bundle are still missing (R-015). |
| Threat modeling | Verified | Threat model, assets, trust boundaries, abuse cases, STRIDE, and active risk register exist. | Keep review cadence and high-risk change mapping current. |
| Zero trust internal | Partial | Auth Shield enforced as authorization PDP; Invisible Fabric trusted-edge mode enforced by production contract. | mTLS/service identity, network segmentation, service-account inventory, and internal caller tests are not proven. |
| Vulnerability management | Partial | Scheduled dependency and security scanners plus patch-SLA policy exist. | Weekly review records, retest artifacts, and SLA dashboard evidence are missing (R-020). |

## Edge

- CloudFront (`https://dip82eloip5zb.cloudfront.net`) is the canonical production origin. The AWS deploy script persists the canonical WebAuthn origin/RP ID and the legacy Vercel passkey origin (`https://aurapilot.vercel.app`) for continuity during origin migration.
- CloudFront's default hostname still accepts legacy TLS 1.0/1.1 under its default certificate; this is the sole production activation blocker (see [TLS edge readiness](./pqc-tls-edge-readiness.md) and R-028).
- Helmet/CSP, CORS allowlist, request IDs, body limits, Redis-backed rate limiting, Auth Shield (enabled, non-shadow, replay guard, critical audit fail-closed), and Invisible Fabric with trusted-edge enforcement are configured in the production contract and code.
- Turnstile readiness scripts and tests exist; live bot/WAF/DAST coverage is not proven in repository evidence (R-010). DNSSEC is not proven in repo.

## Identity

- Auth supports Firebase and legacy bearer verification, Keycloak/Duo OIDC paths, browser session cookies with CSRF protection, trusted-device/WebAuthn, and MFA (passkey, TOTP, single-use recovery codes).
- TOTP secrets use `v2` AES-256-GCM ciphertext with an HKDF-derived key (`mfa.totp.secret` context); legacy ciphertext is decrypted with the pre-HKDF key and re-encrypted best-effort after a successful read. Recovery codes are stored only as HMAC digests. See [TOTP Authenticator](./totp-authenticator.md).
- Production contract and deploy/rollback scripts force MFA on, including admin MFA (`MFA_REQUIRED_FOR_ADMINS=true`, `AUTH_REQUIRE_MFA_FOR_ADMIN=true`) and `AUTH_LOCKOUT_MODE=enforce`. Production boot refuses `AUTH_REQUIRE_MFA_FOR_ADMIN=false`, `MFA_REQUIRED_FOR_ADMINS=false` while admin MFA is required, and lockout mode `off`/unset/invalid.
- Admin Security Recovery V2 uses a single-use offline-issued `pqc1` grant that authorizes only one passkey enrollment ceremony; it never authorizes an admin route. Live production browser drill passed on 2026-12-28 and cleanup was verified; see [Admin Security Recovery V2](./admin-security-recovery-v2.md).
- Fresh-MFA step-up is layered onto sensitive actions via `server/middleware/requireFreshMfa.js` and `sensitiveActionMiddleware`; see [Admin Step-Up MFA](./admin-step-up-mfa.md).

## Supply Chain

- GitHub `main` protection queried via API on 2026-12-29: nine required status checks, stale approving reviews dismissed, force pushes and branch deletion blocked.
- Remaining branch-protection gaps: zero required approving reviews, code-owner review disabled, admin enforcement off, strict status checks off, and deployment environments returned no protection rules or deployment branch policy. `.github/CODEOWNERS` exists but approval is not enforced (R-007).
- Repository gates cover Semgrep SAST, npm audit/OSV dependency scanning, Gitleaks secret scanning, Trivy filesystem/container scanning, SBOM generation, and workflow/image pin checks. Cosign/Sigstore image verification is not implemented and provenance is partial (R-009, R-017).

## Monitoring

- Structured request/auth/upload telemetry, auth security event outbox, a security event ledger service with verifier workflow, Prometheus/Alertmanager assets, and alert rules exist.
- `SECURITY_EVENT_LEDGER_ENABLED` defaults to `false` and is not set in the production example contract.
- `security/detections/security-alert-rules.yml` queries `aura_security_events_total`, while the server exposes `aura_auth_security_events_total` and `aura_upload_security_events_total`; alert-event emitter coverage and production alert delivery are unproven (R-008).
- The Alertmanager template routes to the Aura status webhook; production notification-route proof is missing (R-008).
- `security/detections/falco-runtime-rules.yml` and `infra/runtime-security/falco/README.md` exist; runtime deployment and alert drill evidence are missing (R-018).
- [Incident Response](./incident-response.md) and all nine files under `security/playbooks/` exist; tabletop exercise evidence is missing (R-015).

## Data

- Field-level encryption protects the restricted identity/contact fields listed in the snapshot at the application layer using a KMS data-key envelope with AES-256-GCM. `server/scripts/backfill-field-encryption.js` and field-encryption tests exist.
- The account privacy lifecycle routes and services implement export, deactivation, deletion request, cancellation, idempotency, and fresh-MFA checks, gated by `requireAccountPrivacyLifecycle`. Mutations fail closed with `503 ACCOUNT_PRIVACY_POLICY_BLOCKED` unless `ACCOUNT_CENTER_V2_PRIVACY`, `ACCOUNT_PRIVACY_POLICY_APPROVED`, policy windows, private bucket, and KMS key configuration are all present.
- The production example contract does not define the privacy activation/policy variables. Backups, managed MongoDB encryption at rest, and object-storage encryption still require provider evidence. See [Data Flow Map](./data-flow-map.md) and [Data Governance](./data-governance.md).

## Code Defaults, Production Contract, And Staged Controls

Several controls ship disabled in code so isolated and development runs start safely. That is not the production posture:

- `server/config/mfaConfig.js` defaults `MFA_ENABLED`, `MFA_TOTP_ENABLED`, `MFA_PASSKEY_ENABLED`, `MFA_REQUIRED_FOR_ADMINS`, and `MFA_REQUIRED_FOR_SELLERS` to `false`; recovery codes default to `true`. `FIELD_ENCRYPTION_ENABLED` also defaults to `false` in code. These defaults let isolated environments run without cloud dependencies.
- `config/environments/production.example.env` sets `MFA_ENABLED=true`, TOTP/passkey/recovery codes enabled, `MFA_REQUIRED_FOR_ADMINS=true`, `AUTH_REQUIRE_MFA_FOR_ADMIN=true`, `MFA_REQUIRED_FOR_SELLERS=false`, `AUTH_LOCKOUT_MODE=enforce`, `AUTH_SHIELD_ENABLED=true`, `AUTH_SHIELD_SHADOW_MODE=false`, `AUTH_SHIELD_REPLAY_GUARD_ENABLED=true`, `AUTH_SHIELD_AUDIT_FAIL_CLOSED_CRITICAL=true`, `INVISIBLE_FABRIC_ENABLED=true`, `INVISIBLE_REQUIRE_TRUSTED_EDGE=true`, and `FIELD_ENCRYPTION_ENABLED=true`.
- `infra/aws/deploy-release.sh`, `infra/aws/rollback-backend.sh`, `infra/aws/docker-compose.ec2.yml`, and `infra/aws/docker-compose.slot.yml` force MFA, passkey, TOTP, admin-MFA-required, and lockout-enforce values on deploy/rollback. `server/config/authEnvironment.js` refuses `AUTH_REQUIRE_MFA_FOR_ADMIN=false` in production and refuses `MFA_REQUIRED_FOR_ADMINS=false` while admin MFA is required, independent of auth provider.
- Staged controls in `config/security/control-inventory.json` remain explicitly dark with an expiry of `2026-12-31`: Auth Shield DPoP, Auth Shield device trust, Auth Shield step-up consumer, ALIEN OTP, Trust Fabric enforcement, seller MFA requirement, `AUTH_DPOP_REQUIRED`, risk-engine enforce mode, abuse-shield blocking, upload malware scanning, and trusted-device V2 writes. `AUTH_RISK_ENGINE_MODE=monitor`, `ABUSE_SHIELD_BLOCKING_ENABLED=false`, `UPLOAD_MALWARE_SCAN_ENABLED=false`, and `AUTH_TRUSTED_DEVICE_V2_WRITE_MODE=off` in the production template match that staging.
- `SECURITY_EVENT_LEDGER_ENABLED` and the account privacy lifecycle flags are not enabled by the production template; both require external configuration and live proof. The security-event ledger verifier workflow and privacy tests exist, but production activation is not evidenced.

## Verification References

- Control inventory: `npm run security:controls`
- Evidence presence: `npm run security:evidence`
- Auth/MFA tests: `npm run security:auth`
- Route enforcement coverage: `npm run security:routes:coverage:strict`
- Restore drill: `npm run security:backup-restore-drill`
- Docs metadata and links: `npm run docs:check`
