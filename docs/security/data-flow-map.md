# Data Flow Map

Status: active
Owner: security
Last reviewed: 2026-12-29
Review cadence: 180d

This map was reviewed against the current repository, production example contract, and field-encryption models on 2026-12-29. Repository evidence does not prove live production data coverage. Production activation remains NO-GO solely because the CloudFront default hostname accepts legacy TLS 1.0/1.1; see [TLS edge readiness](./pqc-tls-edge-readiness.md) and [risk register R-028](./risk-register.md).

## PII Collected

| Data | Present? | Classification | Purpose | Storage | Access |
|---|---:|---|---|---|---|
| Name | Yes | Confidential | Account, checkout, support | MongoDB, email notifications; address-book names are encrypted at rest | User, support/admin |
| Email | Yes | Confidential | Auth, notifications, support, order email | MongoDB, email provider, audit events; email delivery log `recipientEmail` is encrypted at rest | User, support/admin |
| Phone | Yes | Confidential | OTP, delivery/contact, account recovery | MongoDB, SMS provider; account phone and address phone are encrypted at rest | User, support/admin |
| Address | Yes | Confidential | Order fulfillment | MongoDB/order records; street address is encrypted at rest, city/postal code/country are plaintext by design for courier and pricing checks | User, fulfillment/admin |
| Payment metadata | Yes | Restricted | Payment intent, refunds, reconciliation | MongoDB, Razorpay/Stripe; provider tokens/intent IDs only, no raw card storage in Aura | User, payment/admin |
| Uploaded files | Yes | Confidential or Restricted | Reviews, avatars, listings, AI/media features | Object storage (`OBJECT_STORAGE_BUCKET`) or local uploads in isolated runs, provider payloads | Owner/admin/service |
| Device/IP data | Yes | Confidential | Auth risk, rate limits, audit, fraud prevention | Logs, Redis, MongoDB/security events; client diagnostic IP/user-agent and OTP request metadata are encrypted at rest, telemetry is minimized | Security/admin |

## Data Classification

| Class | Examples | Control |
|---|---|---|
| Public | Public catalog and listing metadata | Integrity monitoring and abuse controls |
| Internal | Aggregated metrics, non-sensitive operational notes | Access controls and retention limits |
| Confidential | Contact data, addresses, device/IP signals, support context | Encryption at rest, redaction, least privilege |
| Restricted | Payment-like metadata, secrets, admin actions, sensitive uploads | Field-level encryption or provider tokenization, audit logs, restricted access |

## Purpose

- Authentication: email, phone, device, IP, session state, MFA factors, recovery codes.
- Order processing: name, address, payment metadata, order records.
- Fraud prevention: IP, device signals, rate-limit and auth-risk events.
- Support: contact details, ticket history, attachments when enabled.
- Legal/compliance: audit logs, security events, retention records, account privacy requests.

## Storage And Processors

- **Database:** MongoDB stores user profile, order, payment metadata, support, admin, status, security-event, privacy-job, and encrypted contact fields. Production contract requires TLS (`MONGO_REQUIRE_TLS=true`) and replica set (`MONGO_REQUIRE_REPLICA_SET=true`).
- **Field encryption:** `FIELD_ENCRYPTION_ENABLED=true` is required by the production contract; boot fails closed unless `ALLOW_PLAINTEXT_AT_REST_IN_PRODUCTION` is explicitly acknowledged. `server/services/fieldEncryptionService.js` uses a KMS data-key envelope with AES-256-GCM and PQC modes that default to fail-closed `require` (disabled surfaces stay inert; enabled surfaces need a key reference). Encrypted schema fields include `User.phone`, address `name`/`phone`/`address`, `Order.shippingAddress.address`, `EmailDeliveryLog.recipientEmail`, `ClientDiagnostic.clientIp`/`userAgent`, `OtpSession.requestMeta` IP/user-agent/location, and `AssistantThreadMessage.content`; `server/scripts/backfill-field-encryption.js` and field-encryption tests exist.
- **Cache and ephemeral state:** Redis stores sessions, MFA challenges, rate-limit counters, and distributed locks/outboxes.
- **Object storage:** S3/object storage holds review media, avatars, listing media, and privacy export artifacts when enabled; local upload storage is for isolated runs.
- **Logs and observability:** Structured request logs, auth/upload security telemetry, auth security outbox, security-event ledger service, Prometheus/Alertmanager assets, and optional Sentry. Alert rule metric mismatch and unproven alert delivery are tracked by R-008.
- **Third-party processors:**
  - Identity/auth: Firebase, legacy bearer/OIDC, Keycloak/Duo OIDC, WebAuthn passkeys, Cloudflare Turnstile.
  - Payments: Razorpay and Stripe provider adapters; provider webhooks are signature-verified and replay-deduplicated. HyperSwitch foundation modules exist under `server/services/payments/foundation/`, but the active provider factory supports Razorpay and Stripe.
  - Email/SMS: Resend or Gmail via `ORDER_EMAIL_PROVIDER`/auto-selection; Twilio SMS.
  - AI/media/realtime: Groq, VoyageAI, Gemini, Ollama, ElevenLabs, and LiveKit, feature-gated by configuration.
  - FX: Open Exchange Rates.
  - Cloud/operations: AWS KMS, SSM Parameter Store, S3, and CloudFront; Prometheus/Alertmanager/Grafana assets exist for observability.
- **Outbound HTTP:** Service integrations use the central `guardedFetch` contract with redirect re-validation and private-IP blocking; source-contract tests enforce this for outbound service HTTP. New integrations must not bypass it.

## Retention

| Category | Target Retention | Evidence Needed |
|---|---|---|
| User account | Until deletion request or legal retention need | Approved policy configuration and live export/deactivation/deletion completion proof; account privacy routes/services exist behind a fail-closed activation gate |
| Uploads | Product/support lifetime or explicit deletion policy | Storage lifecycle/deletion configuration |
| Security logs | 90-365 days depending severity | SIEM/log retention configuration; ledger activation and verifier evidence |
| Payment metadata | Per provider/legal requirements | Payment data retention policy and provider configuration proof |
| Backups | Daily 30 days, weekly immutable 90 days target | Managed backup retention/immutability configuration and restore drill record (R-006) |

## DLP And Tokenization

| Control | Requirement | Evidence Status |
|---|---|---|
| PII detection | Scan logs, support exports, uploads, and CI artifacts for accidental PII/secrets | Missing DLP scan report; `dlp.match.detected` alert rule exists but no emitter was found in repo review (R-008, R-019) |
| Redaction | Redact tokens, passwords, cookies, OTPs, API keys, private keys, and payment details | Logging redaction tests via `npm run security:logging` exist |
| Field-level encryption | Use for restricted fields where platform support exists | Implemented and required by production contract; schema map, KMS envelope service, `server/scripts/backfill-field-encryption.js`, and field-encryption tests exist; live production backfill coverage not captured |
| Tokenization | Prefer provider tokens for payment-like data and secrets instead of raw values | Razorpay/Stripe provider intent IDs; no raw card storage in Aura |
| Sensitive-read audit | Log privileged reads of restricted data | No `db.sensitive_read` emitter found in repo review; evidence missing (R-019) |

## User Rights

- **Export:** `POST /api/account/privacy/exports` and request-status routes exist in `server/routes/accountRoutes.js` with async job handling and fresh-MFA checks. All privacy mutations fail closed with `503 ACCOUNT_PRIVACY_POLICY_BLOCKED` unless `ACCOUNT_CENTER_V2_PRIVACY`, `ACCOUNT_PRIVACY_POLICY_APPROVED`, policy windows, private bucket, and KMS key configuration are present. The production example contract does not define those variables; live delivery evidence is missing.
- **Delete:** `POST /api/account/privacy/deletion-requests` and deactivation routes exist with grace-period and cancellation handling; live completion/retention evidence is missing.
- **Correction:** User profile edit and support/admin correction paths exist.
- **Access restriction:** Admin/support process for compromised or disputed accounts; admin lockout recovery uses [Admin Security Recovery V2](./admin-security-recovery-v2.md), never direct database edits.

## Evidence Gaps

- Attach live export/deactivation/deletion workflow proof and approved privacy policy configuration.
- Attach DLP test evidence and sensitive-read audit evidence.
- Capture production field-encryption backfill, ciphertext coverage, and KMS key rotation evidence.
- Capture backup immutability and managed-restore drill evidence (R-006).
- Fix or verify alert rule metric/emitter mapping and alert delivery proof (R-008).

See [Data Governance](./data-governance.md) and [Risk Register](./risk-register.md) for the control policy and open-risk ownership.
