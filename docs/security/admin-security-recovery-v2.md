# Admin security recovery V2

This design removes the circular admin lockout without weakening the existing admin checkpoint. A recovery grant can authorize one passkey enrollment ceremony; it can never authorize an admin route. Admin access still requires a short-lived, server-side passkey or Duo assurance after a fresh sign-in.

## Security invariants

- All `/api/admin/*` business routes remain protected by `protect` and `admin` on the backend.
- The frontend renders state returned by `GET /api/admin/security/status`; it never writes or infers `adminVerified`.
- A general MFA boolean, TOTP AMR, owner email, or admin role alone cannot satisfy admin assurance.
- Recovery grant issuance is offline and emits only a sealed `pqc1` envelope sealed to the operator's X25519+ML-KEM-768 hybrid KEM public key (`HKDF-SHA256` + AES-256-GCM, grant-specific context/AAD). The command never prints the plaintext token; the operator decrypts the envelope locally. MongoDB stores only keyed hashes (versioned, purpose-separated for grant/authority/session/identity fields; stable auxiliary HMAC for request metadata) and envelope metadata — never the token or envelope.
- Grant exchange requires an active, verified, allowlisted admin, a fresh primary sign-in, and a browser session. The resulting HttpOnly authority is bound to that user, `adminSecurityVersion`, and browser session.
- Recovery authority permits only passkey enrollment. It cannot call an admin business route and is not accepted by the `admin` middleware.
- Passkey verification requires observed WebAuthn user verification, the configured RP ID/origin, admin credential scope, and verified admin eligibility.
- Enrollment, MFA synchronization, grant consumption, the token revocation marker, and `adminSecurityVersion` advancement share one MongoDB transaction. Production already requires a writable replica set.
- Successful recovery revokes every browser session and Firebase refresh token, clears both cookies, and forces a new sign-in. The recovered session never becomes an admin session.
- Rate limits are Redis-backed, keyed with HMAC identities, and fail closed in production.
- Audit records are append-only. Update and delete model operations are rejected.

## State contract

The status endpoint returns one of:

- `NOT_AUTHENTICATED`
- `ACCOUNT_DISABLED`
- `EMAIL_VERIFICATION_REQUIRED`
- `NOT_AUTHORIZED_AS_ADMIN`
- `PRIMARY_REAUTH_REQUIRED`
- `ADMIN_RECOVERY_REQUIRED`
- `ADMIN_ENROLLMENT_REQUIRED`
- `ADMIN_CHALLENGE_REQUIRED`
- `ADMIN_VERIFIED`
- `ADMIN_PROVIDER_UNAVAILABLE`
- `ADMIN_SECURITY_CONFIGURATION_ERROR`

Only `ADMIN_VERIFIED` permits the UI to render admin content, and only the backend `admin` middleware permits the corresponding API request.

## Feature flags

All new entry points are off by default.

| Flag | Purpose |
|---|---|
| `ADMIN_SECURITY_STATE_ENGINE_V2` | Enables the authoritative V2 state engine. |
| `ADMIN_PASSKEY_ENROLLMENT` | Enables recovery-authorized passkey enrollment. |
| `ADMIN_PASSKEY_CHALLENGE` | Enables passkey admin challenge endpoints. |
| `ADMIN_DUO_PROVIDER` | Advertises configured Duo as an admin challenge option. |
| `ADMIN_RECOVERY_GRANTS` | Enables one-time recovery grant exchange. |
| `ADMIN_ASSURANCE_ENFORCEMENT` | Enforces the V2 state in the central admin middleware. It cannot be false in production while V2 is enabled. |
| `ADMIN_ACTION_BOUND_ASSURANCE` | Publishes the action-bound assurance policy to clients. |
| `ADMIN_LEGACY_FACTOR_READ` | Temporarily recognizes current legacy admin candidates; disable after migration evidence. |
| `ADMIN_RECOVERY_TWO_PERSON_REQUIRED` | Requires a distinct second operator for offline grant issuance. |
| `VITE_ADMIN_SECURITY_STATE_ENGINE_V2` | Enables the frontend checkpoint only after the backend is live. |

## Recovery grant hash profiles

`ADMIN_SECURITY_HASH_SECRET` must be a new random value of at least 32 strong characters with sufficient entropy. Store it in Parameter Store. Do not reuse or print the auth vault secret.

Grant, browser-authority, session-binding, subject, operator, and ticket hashes are versioned and purpose-separated:

- `v2` (active, default): HMAC-SHA384 over `aura:admin-security:grant-hash:v2:<purpose>:<value>`. New grant records and exchanged authorities write `v2` hashes and record their version fields (`tokenHashVersion`, `operatorHashVersion`, `ticketHashVersion`, `subjectAuthUidHashVersion`, `authorityHashVersion`, and `boundSessionHashVersion`).
- `v1` (legacy read-only): raw HMAC-SHA256 kept only for drain. `ADMIN_SECURITY_HASH_PROFILE=v1` is rejected for new writes.
- `ADMIN_SECURITY_HASH_LEGACY_V1_READ` (default `true`): accepts `v1` candidates during grant exchange and authority lookup while old records drain. Set it to `false` after one rotation window (grants live at most 30 minutes; authorities at most 10 minutes) and delete the legacy branch once no `v1` record can remain active.
- `ADMIN_SECURITY_HASH_PREVIOUS_SECRETS`: comma- or newline-separated strong secrets (optional `vN:` labels are stripped) accepted as read candidates during secret rotation. Clear it once no active grant or authority was written under a previous secret.
- Grant and browser-authority tokens are 48 random bytes (64 base64url characters).

Auxiliary hashes (`hmacSecurityValue`, used for Redis rate-limit keys and audit `ipHash`/`userAgentHash`) intentionally remain raw HMAC-SHA256 so existing Redis keys and stored audit records stay valid across grant-hash rotations. They are never used for grant, authority, or session-binding verification.

## Migration

Audit first:

```powershell
npm --prefix server run migrate:admin-security-v2
```

After current backup and restore-test evidence is approved:

```powershell
npm --prefix server run migrate:admin-security-v2 -- --execute --approved-by=<operator> --ticket=<change-ticket>
```

The migration is additive: it initializes missing `adminSecurityVersion` values to `0` and creates indexes for grants and audit events. Rollback leaves these fields and collections in place because older code ignores them.

## Offline grant issuance and decryption

Recovery grant transport uses the shared application-layer PQC runtime (`server/security/pqc/`): X25519+ML-KEM-768 hybrid KEM, HKDF-SHA256, and AES-256-GCM with fixed grant-specific context (`aura:admin-recovery-grant:pqc1:v1`) and AAD (`aura:admin-recovery-grant:pqc1:aad:v1`). The previous RSA-2048 OAEP wrapper has been removed. Issuance and decryption fail closed when native ML-KEM support or the operator key record is unavailable; there is no classical fallback.

### 1. Provision the operator key pair

Generate a dedicated hybrid KEM key pair per operator/escrow location:

```sh
npm run security:pqc:keygen -- --type hybrid-kem --compact \
  --out ./secrets/admin-recovery-grant-kem.json \
  --public-out ./config/public/admin-recovery-grant-kem.pub.json
```

Store the private record in an SSM SecureString or owner-only (`0600`) offline storage. Distribute only the public record to the issuance shell (`file:`, `ssm:`, `env:`, `base64-json:`, or inline JSON). The compact record is 3,647 bytes and fits the SSM Standard tier; keep it under a sibling hierarchy such as `/aura/prod-pqc`, never the runtime parameter prefix. Record only the returned `keyId` in change tickets.

### 2. Issue a sealed envelope

Run this only from an approved production operator shell after confirming the subject's immutable user ID or auth UID. The command preflights admin security configuration, native ML-KEM capability, and the recipient public key before touching the database. It prints a redacted summary to stderr and asks for `ISSUE`; non-interactive use also requires `--confirm ISSUE`.

```powershell
npm --prefix server run admin:recovery:create -- --user-id <mongo-user-id> --method passkey --expires-in 10m --reason lost_admin_factor --ticket <change-ticket> --operator <operator-id> --kem-public-key file:C:\path\to\admin-recovery-grant-kem.pub.json
```

When two-person recovery is enabled, add `--second-operator <distinct-operator-id>`. Standard output contains only the single-line `pqc1` envelope. MongoDB never stores the envelope or token; it stores only the versioned hashes, 48-byte-token hash, and envelope metadata (`envelopeVersion`, `envelopeAlgorithm`, `envelopeKeyId`). If sealing, metadata storage, or the issuance audit fails, the command revokes the newly created grant and exits nonzero without printing any token or envelope.

The sealed payload is versioned (`version: 1`, `kind: "aura.admin-recovery-grant"`) and contains the opaque token, `grantId`, `subjectUserId`, `method`, `issuedAt`, and `expiresAt`.

### 3. Decrypt locally

The operator holding the private key decrypts the envelope on an approved operator shell:

```powershell
npm --prefix server run admin:recovery:decrypt -- --envelope-file C:\path\to\grant.pqc --kem-private-key file:C:\path\to\admin-recovery-grant-kem.json
```

The envelope may also be piped on stdin, and the key reference may come from `ADMIN_RECOVERY_GRANT_KEM_PRIVATE_KEY_REF` instead of `--kem-private-key`. Metadata is written as JSON to stderr; only the decoded token is written to stdout. Never paste the token or envelope into tickets, logs, chat, shell history, or CI output. Decryption fails on a wrong key/keyId, tampered ciphertext or tag, truncated or malformed envelopes, non-`pqc1` prefixes, downgraded payload versions, or missing ML-KEM support.

Deliver the token once to the administrator through the approved out-of-band channel. The administrator signs in normally, opens the admin destination, pastes the grant into the checkpoint, enrolls the passkey, and is signed out. A fresh sign-in and passkey challenge are then required before the console opens.

## Browser-to-API grant exchange evaluation

The browser exchange still accepts the short-lived opaque token over HTTPS; the `pqc1` envelope protects only offline transport to the operator. Application-layer PQC is not yet applied to the browser-to-API leg because:

- Viewer TLS is provider-controlled and classical on some paths today. Hybrid `X25519MLKEM768` is only an optional group where the edge and browser both support it (CloudFront and Vercel accepted it during measurement; Netlify selected classical X25519), and the app cannot force a viewer-side group.
- WebCrypto does not expose ML-KEM in all target browsers, so an application-layer PQC exchange would require either shipping a WASM implementation (new supply-chain and side-channel surface) or failing closed for unsupported browsers.
- The bounded risk is short-lived and single-use: grants expire in at most 30 minutes (default 10), require fresh primary auth and an allowlisted admin, bind to one user, `adminSecurityVersion`, and browser session, and yield only passkey enrollment authority for at most 10 minutes (default 5). A passive TLS capture would need a future quantum break of TLS while the grant is still valid and unused.

Re-evaluate when hybrid TLS is universal across supported edges/browsers or when WebCrypto exposes ML-KEM; until then, TLS 1.3 at the edge plus the token lifetime and binding controls above bound the exposure.

## Verification ladder

Use the dated [staging preflight and evidence checklist](./admin-security-staging-preflight-2026-07-22.md) before any staging activation or production-readiness claim.

1. Run focused backend tests for configuration, states, grants, PQC grant envelopes/CLI, admin route coverage, and passkey enrollment policy:

   ```sh
   npm --prefix server test -- --runTestsByPath tests/adminRecoveryGrant.test.js tests/adminRecoveryGrantPqc.test.js tests/adminSecurityConfig.test.js tests/envContractScripts.test.js --runInBand --forceExit
   npm run security:crypto:formats
   npm run security:pqc:policy
   ```

2. Run frontend checkpoint tests and the production frontend build.
3. Run `npm --prefix server run migrate:admin-security-v2` in audit mode against staging.
4. Apply the additive staging migration, then verify grant expiry, replay, cross-user, cross-session, cancellation, and concurrent-consumption behavior.
5. Verify Redis outage causes `503`, not memory fallback, on recovery endpoints.
6. Verify a recovery authority receives `403` on an ordinary admin route.
7. Verify successful recovery revokes the old browser session and refresh token and requires a fresh sign-in.
8. Verify Duo redirect and callback behavior separately if Duo is enabled.
9. Run the normal branch-protection, security, smoke, cost, observability, rollback, reliability, and latency gates.

## Production go/no-go

Production activation is a hard **NO-GO** until every item is evidenced:

- Zero open high or critical findings for the changed auth surface.
- Current database backup plus a successful restore test.
- Redis is healthy and `AUTH_SESSION_ALLOW_MEMORY_FALLBACK=false`.
- Additive migration audit and apply evidence are retained.
- At least two independent owner/admin accounts have working approved factors.
- A backup admin method is tested without using recovery authority as admin access.
- Operator recovery-grant hybrid KEM key pair(s) are provisioned and recorded by `keyId`; `ADMIN_SECURITY_HASH_PROFILE=v2` with `ADMIN_SECURITY_HASH_LEGACY_V1_READ=true` during the drain window is confirmed in Parameter Store.
- Security, SRE, and product owner signoffs are recorded.
- Required branch-protection checks pass on the immutable release commit.
- Backend rollback SHA and frontend rollback deployment are captured.
- Staging and canary evidence show no unexplained recovery, challenge, or provider failures.

## Rollout and rollback

1. Deploy the code with every new backend flag and the frontend flag off.
2. Run the migration audit and apply in staging.
3. Enable the backend flags in staging, validate the full recovery and fresh-sign-in path, then enable the staging UI flag.
4. Repeat the production migration audit. Apply only after the go/no-go list passes.
5. Enable the production backend flags as one reviewed Parameter Store change and redeploy. The deploy performs an image-level admin security contract check before activation.
6. Enable the Vercel UI flag only after the backend status and challenge endpoints are healthy.

Rollback order:

1. Disable `VITE_ADMIN_SECURITY_STATE_ENGINE_V2` and restore the previous frontend deployment.
2. Disable the new recovery/state flags together and redeploy the captured backend rollback SHA.
3. Keep the existing `ADMIN_REQUIRE_2FA`, `ADMIN_REQUIRE_PASSKEY`, allowlist, trusted-device, and Duo protections enabled.
4. Revoke active recovery grants and inspect immutable audit events. Do not delete additive schema fields or collections during incident rollback.
5. Do not re-enable RSA transport or set `ADMIN_SECURITY_HASH_PROFILE=v1`; `v2` hashes are written by the new code and `v1` remains read-only for drain. Retain the operator private key while any unexpired envelope could still be decrypted.

## Monitoring

The existing `aura_auth_security_events_total` counter receives bounded events for recovery exchange, enrollment, and passkey verification. Alert on:

- any sustained rise in `admin.recovery.exchange` failures or rate limits;
- any recovery enrollment with `session_cleanup_pending`;
- any `ADMIN_PROVIDER_UNAVAILABLE` or configuration error;
- repeated grant replay, cross-session, or cross-user rejection;
- Redis unavailability for a security-critical limiter;
- passkey challenge failure rate or p95 route latency above the auth budget.

Use request IDs and immutable audit `grantId` values for correlation. Never add grant plaintext, authority cookies, WebAuthn credential material, raw IPs, or raw user agents to dashboards or alerts.
