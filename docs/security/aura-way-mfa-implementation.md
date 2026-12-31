# Aura Way MFA Implementation Note

Status: active
Owner: security
Last reviewed: 2026-12-29
Review cadence: 180d

## Scope

This implementation adds feature-flagged MFA to the existing Aura auth stack without replacing Firebase, legacy bearer auth, trusted-device challenges, Duo, or enterprise OIDC. Code defaults leave MFA off for isolated/local runs, while the production example contract requires MFA and admin MFA and production boot refuses unsafe admin-MFA or lockout settings. Production activation remains **NO-GO** solely because the CloudFront default hostname accepts legacy TLS 1.0/1.1 (R-028).

## Server Architecture

- `server/config/mfaConfig.js` resolves and validates MFA flags, challenge TTLs, freshness windows, and the TOTP encryption key (minimum 32 strong characters; rejects placeholders and weak values).
- `server/config/authEnvironment.js` enforces provider-independent production invariants: `AUTH_REQUIRE_MFA_FOR_ADMIN=false` is refused, `MFA_REQUIRED_FOR_ADMINS=false` is refused while admin MFA is required, and `AUTH_LOCKOUT_MODE` off/unset/invalid is refused.
- `server/models/User.js` stores public MFA state, TOTP enrollment metadata, passkey metadata, recovery-code readiness, and `mfa.totp.lastUsedTimeStep`, while marking encrypted TOTP secrets and passkey secret material `select: false`.
- `server/services/mfaPolicyService.js` decides login and sensitive-action MFA requirements by role, risk, available methods, and freshness, and produces public step-up policy data.
- `server/services/mfaChallengeService.js` issues one-time opaque MFA challenges with Redis storage and non-production memory fallback.
- `server/services/totpMfaService.js` implements RFC 6238 SHA-256 TOTP locally with a plus/minus one-step window, timing-safe comparison, an atomic time-step replay guard, and versioned v2 HKDF-derived AES-256-GCM secret encryption with legacy v1 decrypt and best-effort forward re-encryption.
- `server/services/recoveryCodeService.js` and `server/services/authRecoveryCodeService.js` support single-use HMAC-digest recovery codes for MFA login and regeneration after factor enrollment.
- `server/controllers/mfaController.js` owns security-center state, TOTP setup/verify/disable, passkey register/login/remove, step-up challenges, and MFA recovery-code verify/regenerate. Recovery-code verification emits `mfa.recovery.used` failure on an invalid code and success only after code and challenge consumption.
- `server/middleware/requireFreshMfa.js` plugs MFA freshness into sensitive actions through `server/middleware/sensitiveActionMiddleware.js`.
- Admin lockout recovery is a separate path documented in [Admin Security Recovery V2](./admin-security-recovery-v2.md); a recovery grant permits one passkey enrollment ceremony and never authorizes an admin route.

## Auth Flow

1. Primary auth succeeds through Firebase or legacy bearer verification.
2. `/api/auth/sync` loads or creates the user profile.
3. MFA login policy evaluates the user, role, risk state, enabled flags, and enrolled factors.
4. If MFA is not required, Aura creates the final browser session and returns `status: "authenticated"`.
5. If MFA is required, Aura returns `status: "mfa_challenge_required"` with `mfaChallenge` and `mfaPolicy`; no final browser session is minted.
6. The client verifies one allowed factor through `/api/auth/mfa/totp/verify-login`, `/api/auth/mfa/passkey/login/verify`, or `/api/auth/mfa/recovery/verify`.
7. Only after a valid MFA proof does Aura consume the challenge and create or rotate the browser session.

Existing trusted-device challenges still work independently. Challenge responses do not create final sessions before proof.

## Client Architecture

- `app/src/context/authSessionState.js` preserves `mfaChallenge` and `mfaPolicy` and treats `mfa_challenge_required` as unauthenticated.
- `app/src/services/api/authApi.js` exposes MFA security-center, TOTP, passkey, step-up, and recovery-code endpoints.
- `app/src/context/AuthContext.jsx` exposes MFA operations and applies successful MFA session payloads.
- `app/src/components/shared/ProtectedRoute.jsx` blocks protected routes while an MFA challenge is pending.
- `app/src/pages/Profile/index.jsx` fetches MFA security-center state for the settings tab.
- `app/src/pages/Profile/components/SettingsSection.jsx` adds passkey registration, TOTP QR/manual setup, and MFA recovery-code controls.

## Feature Flags

Code defaults in `server/config/mfaConfig.js` keep isolated/local stacks safe without cloud dependencies:

```sh
MFA_ENABLED=false
MFA_TOTP_ENABLED=false
MFA_PASSKEY_ENABLED=false
MFA_RECOVERY_CODES_ENABLED=true
MFA_REQUIRED_FOR_ADMINS=false
MFA_REQUIRED_FOR_SELLERS=false
MFA_EMAIL_OTP_FALLBACK_ENABLED=false
MFA_CHALLENGE_TTL_SECONDS=300
MFA_FRESH_WINDOW_SECONDS=900
MFA_SECRET_ENCRYPTION_KEY=
```

Production contract (`config/environments/production.example.env`):

```sh
MFA_ENABLED=true
MFA_TOTP_ENABLED=true
MFA_PASSKEY_ENABLED=true
MFA_RECOVERY_CODES_ENABLED=true
MFA_REQUIRED_FOR_ADMINS=true
MFA_REQUIRED_FOR_SELLERS=false
MFA_CHALLENGE_TTL_SECONDS=300
MFA_FRESH_WINDOW_SECONDS=900
```

Production also sets `AUTH_REQUIRE_MFA_FOR_ADMIN=true` and `AUTH_LOCKOUT_MODE=enforce`. Deploy/rollback scripts (`infra/aws/deploy-release.sh`, `infra/aws/rollback-backend.sh`) and production compose files force `MFA_ENABLED=true`, `MFA_TOTP_ENABLED=true`, `MFA_PASSKEY_ENABLED=true`, `MFA_REQUIRED_FOR_ADMINS=true`, and `AUTH_LOCKOUT_MODE=enforce`.

`MFA_SECRET_ENCRYPTION_KEY` is required when TOTP is enabled and must come from the secret manager/SSM Parameter Store (never a committed value). Use a high-entropy 32-byte base64/hex value or a strong 32-plus character secret; weak/placeholder values fail validation.

## API Surface

- `GET /api/auth/mfa`
- `POST /api/auth/mfa/step-up`
- `POST /api/auth/mfa/totp/setup`
- `GET /api/auth/mfa/totp/qr`
- `POST /api/auth/mfa/totp/verify-setup`
- `POST /api/auth/mfa/totp/verify-login`
- `POST /api/auth/mfa/totp/disable`
- `POST /api/auth/mfa/passkey/register/options`
- `POST /api/auth/mfa/passkey/register/verify`
- `POST /api/auth/mfa/passkey/login/options`
- `POST /api/auth/mfa/passkey/login/verify`
- `POST /api/auth/mfa/passkey/remove`
- `POST /api/auth/mfa/recovery/regenerate`
- `POST /api/auth/mfa/recovery/verify`

## Rollout

1. Production contract requires admin MFA (admins required, `AUTH_REQUIRE_MFA_FOR_ADMIN=true`, lockout enforced); deploy/rollback scripts and compose files persist those values.
2. AWS staging is decommissioned. Verify MFA in isolated/local environments with production-like flags and a local encryption key, then run the focused smoke (`tests/mfaRolloutSmoke.test.js`) before production-affecting changes.
3. Roll to production admin accounts first with live admin MFA/passkey roster evidence; that live proof remains open under R-001.
4. Sellers remain optional (`MFA_REQUIRED_FOR_SELLERS=false`) with a staged control expiring 2026-12-31; enable only after seller enrollment/recovery evidence and update `config/security/control-inventory.json`.
5. Buyers can enroll voluntarily once MFA is enabled.

Production activation itself remains NO-GO solely on the CloudFront legacy TLS issue (R-028); see [TLS edge readiness](./pqc-tls-edge-readiness.md).
The [MFA rollout verification matrix](./aura-mfa-staging-rollout-verification.md) records isolated and approved-drill checks.

## Rollback

- Do not use `MFA_ENABLED=false` as a production rollback. Production boot refuses `AUTH_REQUIRE_MFA_FOR_ADMIN=false`, `MFA_REQUIRED_FOR_ADMINS=false` while admin MFA is required, and disabled lockout; deploy/rollback scripts and production compose files force MFA/TOTP/passkey/admin-MFA/lockout values on.
- In isolated/local environments only, disable enforcement with `MFA_ENABLED=false`, or disable one factor with `MFA_TOTP_ENABLED=false` / `MFA_PASSKEY_ENABLED=false`.
- Keep recovery codes enabled unless incident response requires a temporary freeze.
- Do not delete stored MFA metadata during rollback; keeping it allows re-enable without forcing re-enrollment.
- Admin lockout recovery uses [Admin Security Recovery V2](./admin-security-recovery-v2.md), not a flag flip or database edit.

## Verification

Focused server:

```sh
bun run --cwd server test -- --runTestsByPath tests/mfaPolicyService.test.js tests/mfaChallengeService.test.js tests/totpMfaService.test.js tests/authRecoveryCodeService.test.js tests/authEnvironment.test.js tests/sensitiveActionMiddleware.test.js tests/authRoutes.integration.test.js --forceExit
```

Isolated smoke:

```sh
bun run --cwd server test -- --runTestsByPath tests/mfaRolloutSmoke.test.js --forceExit
```

Focused app:

```sh
bun run --cwd app test -- authSessionState.test.js authApi.test.js SettingsSection.test.jsx
```

Broad checks:

```sh
bun run security:auth
bun run test
bun run lint
bun run build
```
