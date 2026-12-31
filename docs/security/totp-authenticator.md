# TOTP Authenticator MFA

Status: active
Owner: security
Last reviewed: 2026-12-29
Review cadence: 180d

Aura TOTP MFA implements RFC 6238 six-digit codes with SHA-256 and a 30-second period. Verification accepts the current time step plus or minus one step (`TOTP_WINDOW=1`) with timing-safe comparison, and an atomic replay guard records `mfa.totp.lastUsedTimeStep` so a code cannot be reused within its acceptance window. Replayed codes receive the same generic invalid-code error as a wrong code.

## Enrollment

1. Client calls `/api/auth/mfa/totp/setup` (authenticated and passing the auth-factor sensitive-action/fresh-MFA policy).
2. Server generates a random 160-bit base32 secret (20 random bytes).
3. Server stores only the encrypted pending secret (`mfa.totp.pendingSecretEncrypted`).
4. Client retrieves the QR code and manual setup key through the TOTP setup flow (`GET /api/auth/mfa/totp/qr`).
5. User submits a current authenticator code to `POST /api/auth/mfa/totp/verify-setup`.
6. Server verifies the code, promotes the pending secret to the active `mfa.totp.secretEncrypted`, clears the pending setup, and returns recovery codes when needed. A valid code is required before the pending secret becomes active.

Disabling TOTP uses `POST /api/auth/mfa/totp/disable` behind the auth-factor sensitive-action/fresh-MFA policy.

## Storage

- New ciphertext uses versioned `v2` AES-256-GCM format: `v2.<iv>.<tag>.<ciphertext>` with base64url components, a random 12-byte IV, and a 16-byte authentication tag.
- The `v2` encryption key is derived from `MFA_SECRET_ENCRYPTION_KEY` using HKDF-SHA256 with the frozen `mfa.totp.secret` domain context. Read paths also try the legacy key candidate so earlier ciphertext remains readable.
- Legacy `v1` ciphertext (pre-HKDF) is decrypted only with the configured legacy key derivation. After a successful verification, the service best-effort re-encrypts the secret to `v2`; a failed re-encryption retries on the next successful read.
- Hidden fields: `mfa.totp.secretEncrypted` and `mfa.totp.pendingSecretEncrypted` are `select: false`.
- Recovery codes are HMAC digests only, using `AUTH_RECOVERY_CODE_SECRET`.

## Configuration

Production contract (see `config/environments/production.example.env`):

```sh
MFA_ENABLED=true
MFA_TOTP_ENABLED=true
MFA_RECOVERY_CODES_ENABLED=true
MFA_REQUIRED_FOR_ADMINS=true
```

`MFA_SECRET_ENCRYPTION_KEY` must be a strong secret of at least 32 characters (not a placeholder, repeated character, or weak/password-like value) and must come from the secret manager/SSM Parameter Store; never commit a real key. The key is required whenever `MFA_TOTP_ENABLED=true`. In code defaults, MFA/TOTP/passkey/admin-requirement flags default to `false` for isolated runs; production contract, deploy/rollback scripts (`infra/aws/deploy-release.sh`, `infra/aws/rollback-backend.sh`), and production compose files force MFA/TOTP/passkey/admin-MFA values on.

If `MFA_TOTP_ENABLED=true` while `MFA_ENABLED=false`, validation warns that TOTP has no effect.

## Rotation

Starting setup again creates a new pending TOTP secret. The active secret changes only after the user verifies a valid code for the pending secret. Keep `MFA_SECRET_ENCRYPTION_KEY` stable; rotating the key without a planned migration makes existing encrypted secrets unreadable.

## Verification

```sh
bun run --cwd server test -- --runTestsByPath tests/totpMfaService.test.js tests/mfaRolloutSmoke.test.js --forceExit
```
