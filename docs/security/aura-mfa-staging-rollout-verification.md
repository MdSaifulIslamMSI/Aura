# Aura MFA Staging Rollout Verification

Status: active
Owner: security
Last reviewed: 2026-12-29
Review cadence: 180d

> **Environment note (2026-12-29):** AWS staging is decommissioned, so staging-only rollout steps are not executable. This checklist is retained (filename unchanged for link continuity) as the isolated/pre-production and production verification matrix.
>
> Production activation remains **NO-GO** solely because the CloudFront default hostname accepts legacy TLS 1.0/1.1 (see [TLS edge readiness](./pqc-tls-edge-readiness.md) and R-028). Production contract already requires MFA and admin MFA; live admin MFA/passkey roster proof remains open under R-001.

## Preflight

1. Fetch the latest default branch and confirm the Aura Way MFA foundation is present before rollout work is merged:

```sh
git fetch origin
git merge-base --is-ancestor 714f5965 origin/main
```

The command exits `0` when the foundation commit is in `origin/main`. If it exits non-zero, open or merge the MFA foundation branch before treating rollout as a production-ready follow-up.

2. Confirm the production contract still requires MFA, admin MFA, lockout enforcement, and field encryption:

```sh
rg -n "MFA_ENABLED=true|MFA_TOTP_ENABLED=true|MFA_PASSKEY_ENABLED=true|MFA_RECOVERY_CODES_ENABLED=true|MFA_REQUIRED_FOR_ADMINS=true|AUTH_REQUIRE_MFA_FOR_ADMIN=true|AUTH_LOCKOUT_MODE=enforce|FIELD_ENCRYPTION_ENABLED=true" config/environments/production.example.env
```

Production boot refuses `AUTH_REQUIRE_MFA_FOR_ADMIN=false`, `MFA_REQUIRED_FOR_ADMINS=false` while admin MFA is required, and lockout mode `off`/unset/invalid. Deploy/rollback scripts (`infra/aws/deploy-release.sh`, `infra/aws/rollback-backend.sh`) and production compose files force MFA, TOTP, passkey, admin-required, and lockout-enforce values on.

`config/auth.example.env` and `config/environments/staging.example.env` keep MFA off for local/isolated examples; they are not the production contract. Production activation remains NO-GO solely on legacy CloudFront TLS (R-028); do not run production mutations without explicit approval.

3. Do not write real MFA secrets to committed files. Use the secret manager, host parameters, or isolated local env files that are never committed.

## Required Secrets

Set these in isolated/pre-production or production secret storage before enabling TOTP/recovery codes:

```sh
MFA_SECRET_ENCRYPTION_KEY=<strong-key-managed-in-secret-manager>
AUTH_RECOVERY_CODE_SECRET=<strong-key-managed-in-secret-manager>
```

`MFA_SECRET_ENCRYPTION_KEY` must be at least 32 strong characters and must not be a placeholder, repeated character, or weak/password-like value. Generate one locally with:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Keep the key stable for the environment. Rotating it without a migration makes existing encrypted TOTP secrets unreadable; the v2 ciphertext migration handles format upgrades, not key replacement.

## Isolated Pre-Production Flags

Use production-like flags in an isolated/local test environment:

```sh
MFA_ENABLED=true
MFA_TOTP_ENABLED=true
MFA_PASSKEY_ENABLED=true
MFA_RECOVERY_CODES_ENABLED=true
MFA_REQUIRED_FOR_ADMINS=true
MFA_REQUIRED_FOR_SELLERS=false
MFA_EMAIL_OTP_FALLBACK_ENABLED=false
```

Production contract values (no real secrets here):

```sh
MFA_ENABLED=true
MFA_TOTP_ENABLED=true
MFA_PASSKEY_ENABLED=true
MFA_RECOVERY_CODES_ENABLED=true
MFA_REQUIRED_FOR_ADMINS=true
MFA_REQUIRED_FOR_SELLERS=false
AUTH_REQUIRE_MFA_FOR_ADMIN=true
AUTH_LOCKOUT_MODE=enforce
```

Admin MFA is already required in production. `MFA_REQUIRED_FOR_SELLERS=false` is a staged control expiring 2026-12-31 in `config/security/control-inventory.json`.

## Manual Test Matrix

Run these flows against an isolated/pre-production environment (or an approved production drill) where the flags above are set. Never use a production account or real user data for destructive testing.

| Flow | Steps | Expected proof |
| --- | --- | --- |
| Normal user login | Sign in with a non-admin test account that has no enrolled factor while MFA is enabled and optional | Session is created normally when the account has no enrolled factor |
| Authenticator setup with QR | Open Security Center, start authenticator setup, scan QR with an authenticator app, enter the six-digit code | TOTP becomes enabled and recovery codes are issued |
| Authenticator setup with manual key | Start setup again for a fresh test account, copy manual setup key into the authenticator app, enter the six-digit code | Manual setup succeeds without QR dependency |
| Recovery-code storage | Save the issued recovery codes outside the browser | Codes are visible once and active count matches the issued set |
| MFA login | Logout, login with primary credentials, complete TOTP challenge | No final session exists until the six-digit proof succeeds |
| Recovery-code login | Logout, login with primary credentials, choose recovery code, enter one saved code | Login succeeds and active recovery-code count decreases |
| Recovery-code replay | Repeat login with the same recovery code and a fresh challenge | Reused code is rejected as invalid or already used |
| TOTP replay | Reuse the same six-digit TOTP code within its acceptance window | Replay is rejected with the same generic invalid-code error |
| Passkey enrollment | Register a test passkey from Security Center | Passkey appears in MFA status and can be used for login/step-up |
| Admin step-up | Login as an admin with `MFA_REQUIRED_FOR_ADMINS=true`, try an admin destructive/payment action | Server returns a fresh MFA step-up challenge before mutation |

## Critical Session Proof

Verify this sequence with browser devtools or an API client:

```text
Primary login success
-> MFA challenge returned
-> no final aura_sid/session cookie yet
-> MFA proof succeeds
-> final aura_sid/session cookie is created
```

This is the core rollout proof. A challenge response must not create a browser session until a valid one-time MFA proof is consumed.

## Admin Step-Up Proof

Enable this in an isolated/pre-production environment after basic user flows pass (production contract already requires it):

```sh
MFA_REQUIRED_FOR_ADMINS=true
```

Then verify these examples require fresh MFA (verify against the sensitive-action policy for the specific route):

| Action | Expected response before fresh proof |
| --- | --- |
| Admin destructive user action | Fresh MFA challenge |
| Payment, refund, or payout change | Fresh MFA challenge |
| Password or email change | Fresh MFA challenge |
| Disable MFA | Fresh MFA challenge |
| Recovery-code regeneration | Fresh MFA challenge |
| Admin security/ops configuration change | Fresh MFA challenge |

After successful proof, retry the original action and confirm it succeeds only within `MFA_FRESH_WINDOW_SECONDS`.

## Admin Lockout Recovery

Production admin lockout is handled by [Admin Security Recovery V2](./admin-security-recovery-v2.md), not by disabling MFA, editing MongoDB, or deleting MFA metadata.

1. Confirm at least one verified, allowlisted admin with a fresh primary sign-in is available to exercise the documented exchange flow.
2. Follow the V2 runbook: issue a sealed `pqc1` recovery grant offline, exchange it from a fresh primary sign-in in the browser, and complete the one-passkey enrollment ceremony. A recovery grant never authorizes an admin route.
3. Verify cleanup (drill identity removed, allowlist restored, sessions revoked, active grants cleared) and preserve the audit trail and consumed recovery-code records.

In isolated/local disposable environments only, flags may be toggled off to reset the test stack. Never set `MFA_ENABLED=false` in production: the production contract requires MFA, deploy/rollback scripts and production compose files force MFA values on, and production boot refuses unsafe admin-MFA/lockout settings.

## Rollback

Production rollback is not a flag-only `MFA_ENABLED=false` operation. Preserve stored MFA state and metadata; do not purge TOTP secrets, passkeys, or recovery codes.

- Isolated/local environments may toggle `MFA_ENABLED=false`, `MFA_TOTP_ENABLED=false`, or `MFA_PASSKEY_ENABLED=false` for disposable testing.
- In production, factor-specific or contract-level changes require incident commander approval and change control. Deploy/rollback scripts and production compose files force `MFA_ENABLED=true`, `MFA_TOTP_ENABLED=true`, `MFA_PASSKEY_ENABLED=true`, `MFA_REQUIRED_FOR_ADMINS=true`, and `AUTH_LOCKOUT_MODE=enforce`.
- Keep `MFA_RECOVERY_CODES_ENABLED=true` unless incident response explicitly freezes recovery-code use.
- For admin lockout, use [Admin Security Recovery V2](./admin-security-recovery-v2.md); never edit the database or delete MFA state.

## Production Status And Activation Order

- Production contract already requires admin MFA (`MFA_ENABLED=true`, TOTP/passkey/recovery enabled, `MFA_REQUIRED_FOR_ADMINS=true`, `AUTH_REQUIRE_MFA_FOR_ADMIN=true`, `AUTH_LOCKOUT_MODE=enforce`), and deploy/rollback scripts plus production compose files force those values.
- Sellers remain optional (`MFA_REQUIRED_FOR_SELLERS=false`) with a staged control expiring 2026-12-31; enabling seller MFA requires enrollment/recovery evidence and a matching control-inventory update.
- Buyers can enroll voluntarily when MFA is enabled.
- Production activation remains **NO-GO** solely because the CloudFront default hostname accepts legacy TLS 1.0/1.1 (R-028). Live production admin recovery-grant browser drill passed on 2026-12-28 with cleanup verified; live production admin MFA/passkey roster evidence remains open (R-001).
- Before activation, fix the CloudFront TLS issue and retain the edge proof, capture live admin MFA/passkey roster and factor evidence, and re-run `bun run security:controls` and the release security gates.

## Automated Smoke Proof

Run the focused isolated smoke before broad gates:

```sh
bun run --cwd server test -- --runTestsByPath tests/mfaRolloutSmoke.test.js --forceExit
```

Then run the rollout gate:

```sh
bun run security:auth
bun run test
bun run lint
bun run build
```
