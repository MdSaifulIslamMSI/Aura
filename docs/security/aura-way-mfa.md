# Aura Way MFA

Status: active
Owner: security
Last reviewed: 2026-12-29
Review cadence: 180d

Aura MFA is a feature-flagged second-factor layer for login and sensitive actions. It supports passkeys, authenticator app TOTP, and single-use recovery codes. Production contract (`config/environments/production.example.env`) sets `MFA_ENABLED=true`, `MFA_TOTP_ENABLED=true`, `MFA_PASSKEY_ENABLED=true`, `MFA_RECOVERY_CODES_ENABLED=true`, `MFA_REQUIRED_FOR_ADMINS=true`, `AUTH_REQUIRE_MFA_FOR_ADMIN=true`, `MFA_REQUIRED_FOR_SELLERS=false`, and `AUTH_LOCKOUT_MODE=enforce`; deploy/rollback scripts and production compose files force the MFA/admin/lockout values on. Code defaults remain off for isolated/local runs.

Production activation remains **NO-GO** solely because the CloudFront default hostname accepts legacy TLS 1.0/1.1 (R-028). Live production admin MFA/passkey enrollment proof remains open under R-001.

## Factors

- Passkey: WebAuthn credential verified through the trusted-device challenge service; only verified, active, correctly scoped credentials are eligible.
- TOTP: RFC 6238 six-digit SHA-256 authenticator code with a 30-second period and plus/minus one-step window. Secrets are encrypted at rest with versioned v2 HKDF-derived AES-256-GCM (legacy v1 decrypt and best-effort forward re-encryption supported), hidden from default Mongo projections, and protected by an atomic time-step replay guard.
- Recovery code: one-time backup code stored only as an HMAC digest.

## Policy

- Buyers can enroll voluntarily when MFA is enabled.
- Admin and seller requirements are controlled by `MFA_REQUIRED_FOR_ADMINS` and `MFA_REQUIRED_FOR_SELLERS`. Production requires admin MFA; seller MFA remains staged off until 2026-12-31 in `config/security/control-inventory.json` pending enrollment/recovery evidence.
- High-risk login policy can require MFA when the account has an enrolled factor.
- Sensitive actions call `requireFreshMfa` / `sensitiveActionMiddleware` and receive a step-up challenge when the current session is stale; if no allowed factor is available the request is blocked with `MFA_METHOD_REQUIRED` rather than bypassed.
- Admin lockout recovery uses [Admin Security Recovery V2](./admin-security-recovery-v2.md), never a bypass or database edit. The live production recovery-grant browser drill passed on 2026-12-28 with cleanup verified.

## Session Safety

MFA challenge responses do not create final browser sessions. A final browser session is issued or refreshed only after a valid factor proof consumes the one-time challenge. Recovery-code verification records `mfa.recovery.used` failure on an invalid code and success only after the code and challenge are consumed.

## Operations

- Architecture: [Aura Way MFA Implementation](./aura-way-mfa-implementation.md)
- TOTP storage and replay details: [TOTP Authenticator](./totp-authenticator.md)
- Recovery procedure: [MFA Recovery Runbook](./mfa-recovery-runbook.md)
- Admin step-up: [Admin Step-Up MFA](./admin-step-up-mfa.md)
- Verification matrix and rollout: [Aura MFA Staging Rollout Verification](./aura-mfa-staging-rollout-verification.md)
