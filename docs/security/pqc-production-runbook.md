# PQC Production Runbook

Status: active
Owner: security
Last reviewed: 2026-12-29
Review cadence: 180d

Use this checklist for production hardening and rollout planning. Do not deploy experimental OQS/liboqs TLS directly to production without staging evidence and rollback approval.

This runbook does not claim complete end-to-end PQC. Provider, browser/WebPKI, payment, email, hosted database, app-store, AI provider, and SDK cryptography remain ecosystem-dependent.

## A. Server SSH Hardening

- Install or upgrade to OpenSSH 10+ where supported.
- Verify supported hybrid key exchange:

```sh
ssh -Q kex | grep -E "mlkem|sntrup"
```

- Prefer:
  - `mlkem768x25519-sha256`
  - `sntrup761x25519-sha512`
- Disable root login.
- Disable password login.
- Use hardware or security keys where possible.
- Keep emergency rollback console access.

## B. TLS Hardening

- Use TLS 1.3 minimum where compatible.
- Disable TLS 1.0 and 1.1.
- Disable weak ciphers.
- Enable HSTS after domain ownership and rollback paths are confirmed.
- Rotate certificates.
- Keep origin certificate private keys short-lived and rotatable.

## C. Nginx Example

Do not force this into production automatically. Apply only after staging validation.

```nginx
ssl_protocols TLSv1.3;
ssl_prefer_server_ciphers off;
ssl_session_timeout 1d;
ssl_session_cache shared:TLS:10m;
ssl_session_tickets off;
add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
```

## D. Caddy Example

Do not force this into production automatically. Apply only after staging validation.

```caddyfile
example.com {
  tls {
    protocols tls1.3
  }
  header {
    Strict-Transport-Security "max-age=31536000; includeSubDomains"
  }
  reverse_proxy localhost:5000
}
```

## E. Internal Service Encryption

- Prefer TLS for MongoDB and Redis if production architecture supports it.
- Rotate credentials.
- Avoid long-lived static secrets.
- Use sops, age, or Step CA only where appropriate and documented.

## F. Verification Commands

```sh
npm run security:pqc
npm run security:pqc:proof
ssh -Q kex
openssl version -a
openssl list -kem-algorithms
semgrep scan --config security/semgrep/pqc-crypto-policy.yml
trivy fs .
osv-scanner -r .
gitleaks detect
```

`openssl list -kem-algorithms` is available only when the local OpenSSL/provider stack exposes KEM algorithms.

## G. Rollback

- Revert proxy config.
- Keep TLS 1.3 classical secure fallback.
- Do not roll back CI policy unless a false positive is documented with owner, reason, and expiry.
- Re-run `npm run security:pqc` and `npm run security:pqc:proof` after rollback.

## H. Deployment Proof Links

- Controlled-surface matrix: `docs/security/pqc-controlled-surface-matrix.md`
- SSH hardening: `docs/security/pqc-ssh-hardening.md`
- TLS edge readiness: `docs/security/pqc-tls-edge-readiness.md`
- OpenSSL/OQS lab: `docs/security/pqc-openssl-oqs-lab-results.md`
- Internal services: `docs/security/internal-service-encryption-readiness.md`
- Backup key-agility: `docs/security/pqc-backup-key-agility.md`
- Release signing: `docs/security/pqc-release-signing-readiness.md`
- Provider limitations: `docs/security/pqc-provider-dependency-register.md`

## I. Application-Layer Runtime PQC Rollout

This section covers the fail-closed-by-default application-layer PQC runtime in `server/security/pqc/`. Field encryption and the security event ledger default to `require`; disabled surfaces stay inert, and an enabled surface without key material fails closed. It does not change edge TLS, provider cryptography, or JWT/payment signing. Those remain tracked separately.

### I.1 Preflight

- Confirm the runtime is Node.js 24.7+ with OpenSSL 3.5+. Capability is probed, not inferred from the major version.
- Run the runtime policy gate before changing any environment variable:

```sh
npm run security:pqc:runtime:strict
npm run security:pqc:cbom:strict
npm --prefix server run admin:recovery:drill
npm --prefix server test -- --runTestsByPath tests/pqcPrimitives.test.js tests/fieldEncryptionPqc.test.js tests/adminRecoveryGrantPqc.test.js tests/adminRecoveryGrantDrill.test.js tests/securityEventLedgerPqc.test.js tests/tlsPostureProbe.test.js --forceExit
```

- Confirm the target secret store can hold an SSM SecureString or a mounted 0600 file.
- Keep a rollback window and the previous deployment configuration.

### I.2 Generate and store keys

```sh
# Field-encryption KEM key: 3,647 bytes compact
npm run security:pqc:keygen -- --type hybrid-kem --compact \
  --out ./secrets/field-kem.json --public-out ./config/public/field-kem.pub.json

# Ledger signing key: 5,787 bytes compact
npm run security:pqc:keygen -- --type hybrid-signature --compact \
  --out ./secrets/ledger-signing.json --public-out ./config/public/ledger-signing.pub.json

# Offline checkpoint anchor: 369 bytes
npm run security:pqc:keygen -- --type slh-dsa --out ./secrets/checkpoint-slh.json

# Operator recovery-grant transport KEM key (never the field-encryption key):
npm run security:pqc:keygen -- --type hybrid-kem --compact \
  --out ./secrets/admin-recovery-grant-kem.json \
  --public-out ./config/public/admin-recovery-grant-kem.pub.json

# KMS-wrapped operator KEM key: --kms-key-id requires --compact and writes
# only the KMS ciphertext envelope to --out (the public record is still written):
npm run security:pqc:keygen -- --type hybrid-kem --compact \
  --kms-key-id alias/aura-prod-pqc-operator \
  --out ./secrets/admin-recovery-grant-kem.kms.json \
  --public-out ./config/public/admin-recovery-grant-kem.pub.json
```

`--compact` omits the public keys from the stored record. The registry derives them from the private keys and rejects any mismatch, so validation is unchanged. This is required for SSM: the full hybrid-signature record is 8,460 bytes, above the 8,192-byte Advanced limit, while the compact record is 5,787 bytes. It is also required for KMS wrapping: the compact JSON record for hybrid-kem is 3,599 bytes (3,647 bytes pretty-printed on disk) and fits KMS `Encrypt`'s 4,096-byte plaintext limit, while compact hybrid-signature is 5,739 bytes and does not fit. Compact SLH-DSA fits as well.

KMS custody notes:

- `--kms-key-id <id|alias|arn>` calls KMS `Encrypt` and writes only the versioned `aura.pqc.kms-wrapped-key` envelope to `--out`. New wraps use version 2 with the fixed `EncryptionContext` `{ purpose: 'aura.pqc.kms-wrapped-key', schema: 'v2' }`. The plaintext private record is never written to disk or printed, stdout contains metadata only (`kmsWrapped`, `kmsKeyId`, `storage`, `keyId`), and a KMS error aborts before writing any file.
- Load the envelope with `kms:ssm:<parameter>`, `kms:file:<path>`, or `kms:env:<NAME>` (where the environment variable holds the wrapped envelope JSON). `kms:` references also work for runtime field-encryption and ledger key references. Malformed envelopes, unsupported or non-integer versions, non-canonical base64url fields, wrong keys, mismatched `EncryptionContext`, or denied KMS calls fail closed; there is no plaintext fallback.
- Version 2 envelopes require the same `EncryptionContext` at decrypt time. Legacy version 1 envelopes remain readable without an `EncryptionContext` for migration; rotate them to a fresh version 2 wrap when convenient.
- Wrapping needs `kms:Encrypt`. Loading/decrypting needs `kms:Decrypt`, plus `ssm:GetParameter` when the envelope is stored in SSM (and the SecureString KMS decrypt permission if separately encrypted). A KMS key backed by a custom key store/CloudHSM uses the same API.
- The envelope records the canonical key ARN returned by KMS when available so alias retargeting does not break existing envelopes. Do not disable or delete the KMS key while an envelope or unexpired grant may still need decryption.

SSM SecureString limits are measured in UTF-8 bytes, not characters:

| Record | Full | Compact | Standard (4,096) | Advanced (8,192) |
| --- | ---: | ---: | --- | --- |
| hybrid-kem | 5,296 | 3,647 | compact only | yes |
| hybrid-signature | 8,460 | 5,787 | no | yes |
| slh-dsa | 369 | — | yes | yes |

- Never commit the private record. On POSIX the generator writes it as `0600`, and the loader parses JSON recursively and rejects group/other-readable files that contain `privateKey` even under nested or escaped property names.
- Store the private record in SSM SecureString or an equivalent operator-controlled secret store. Use `--tier Advanced` for the ledger signing key; the KEM key fits `Standard`.
- Record only the returned `keyId` and algorithm in change tickets. Do not paste key material into tickets, chat, or logs.
- Publish the public record only through the channel that distributes keys to the services that must verify or encrypt.

Example SSM write with compact records:

```sh
aws ssm put-parameter --region "$AWS_REGION" \
  --name /aura/staging-pqc/field-encryption-kem-key \
  --type SecureString --tier Standard \
  --value "file://./secrets/field-kem.json" --overwrite

aws ssm put-parameter --region "$AWS_REGION" \
  --name /aura/staging-pqc/security-ledger-signing-key \
  --type SecureString --tier Advanced \
  --value "file://./secrets/ledger-signing.json" --overwrite
```

Then reference the parameters from the service configuration:

```sh
FIELD_ENCRYPTION_PQC_KEM_KEY_REF=ssm:/aura/staging-pqc/field-encryption-kem-key
SECURITY_EVENT_LEDGER_PQC_SIGNING_KEY_REF=ssm:/aura/staging-pqc/security-ledger-signing-key
```

Keep key records in a **sibling** hierarchy of the runtime parameter prefix (for example `/aura/staging-pqc` next to `/aura/staging`). `infra/aws/render-runtime-secrets.sh` copies every parameter under the staging prefix into `runtime-secrets.env`; a private key record must never be materialized there. `GetParametersByPath` is hierarchy-based, so a sibling path is not returned.

### I.2b Staging activation

Field encryption under `NODE_ENV=production` requires a KMS key. Create a dedicated staging key once (or reuse an approved staging key):

```sh
aws kms create-key --description "aura staging field encryption" \
  --tags TagKey=Environment,TagValue=staging
aws kms create-alias --alias-name alias/aura-staging-field-encryption \
  --target-key-id <key-id-from-previous-command>
```

Key creation requires `kms:CreateKey` and `kms:CreateAlias`. The activation step requires `ssm:PutParameter` on the staging prefix plus `kms:DescribeKey` and `kms:GenerateDataKey` on the selected key. The bootstrap operator role created by `00-create-iam-auth.sh` has the SSM write grant but no KMS grant, so run the key creation and `03d` with credentials that include those KMS actions, or attach the equivalent policy statement first.

`scripts/staging/03d-put-pqc-ssm-params.sh` then provisions everything the runtime needs, retaining existing values on re-runs:

- compact hybrid KEM and hybrid signing keys in `/aura/staging-pqc`;
- `SECURITY_EVENT_LEDGER_SECRET` as a generated SecureString;
- `FIELD_ENCRYPTION_WRAPPED_DEK`, produced with KMS `GenerateDataKey` and stored as a SecureString, so the read-only instance role never needs `ssm:PutParameter` to boot;
- `FIELD_ENCRYPTION_ENABLED=true` and `SECURITY_EVENT_LEDGER_ENABLED=true`, because a PQC mode is inert while its feature flag is off;
- the PQC mode and `ssm:` key-reference parameters under `/aura/staging`.

```sh
AWS_REGION=... STAGING_SSM_PREFIX=/aura/staging \
FIELD_ENCRYPTION_KMS_KEY_ID=alias/aura-staging-field-encryption \
  bash scripts/staging/03d-put-pqc-ssm-params.sh
```

Defaults are `PQC_FIELD_MODE=require` and `PQC_LEDGER_MODE=require`, matching the service defaults. The script refuses field activation without a KMS key. Override the modes explicitly when doing a softer canary:

```sh
PQC_FIELD_MODE=auto PQC_LEDGER_MODE=auto bash scripts/staging/03d-put-pqc-ssm-params.sh
```

`scripts/staging/07-deploy-compose.sh` forwards the PQC modes, key references, feature flags, KMS key ID, and ledger secret into `.env.staging` when they exist. An unconfigured staging deployment imports nothing; because the services default to `require`, enabling a surface without provisioning its key reference fails closed rather than silently writing classical records. After deployment, run the hard-mode gate against the deployed configuration:

```sh
npm run security:pqc:runtime:strict
npm --prefix server test -- --runTestsByPath tests/fieldEncryptionPqc.test.js tests/securityEventLedgerPqc.test.js --forceExit
```

Confirm the startup logs show `field_encryption.pqc_primed` with `effectiveMode=per-record` and `security_ledger.pqc_primed` with `effectiveMode=sign`, and that new field records start with `pqc1.`. If either is absent, do not treat the rollout as active.

#### Backfill existing plaintext

Enabling field encryption changes new writes only. Existing rows stay readable through dual-read, but they remain plaintext until rewritten. After the startup checks pass, run the backfill on the staging host with the runtime environment (or locally with equivalent KMS/SSM credentials):

```sh
# Count work first. This performs no writes.
MONGO_URI=... AWS_REGION=... AWS_PARAMETER_STORE_PATH_PREFIX=/aura/staging \
FIELD_ENCRYPTION_ENABLED=true \
FIELD_ENCRYPTION_KMS_KEY_ID=alias/aura-staging-field-encryption \
FIELD_ENCRYPTION_PQC_MODE=require \
FIELD_ENCRYPTION_PQC_KEM_KEY_REF=ssm:/aura/staging-pqc/field-encryption-kem-key \
  node server/scripts/backfill-field-encryption.js --dry-run

# Apply the same command without --dry-run after reviewing the counts.
```

The backfill is idempotent: it skips values that `fieldEncryptionService.isEncrypted()` recognizes, which covers classical `v1.`, PQC `pqc1.`, and key-wrap `v2.kw.` records. Re-running cannot double-encrypt a field. It also computes missing blind indexes from plaintext before encryption, so equality lookups keep working.

### I.3 Staged field-encryption rollout

1. **Key first (default `require`)**: provision `FIELD_ENCRYPTION_PQC_KEM_KEY_REF` before enabling field encryption. With no mode set, the service defaults to `require`, primes `per-record` PQ envelopes, and fails startup if the key cannot load. When field encryption is disabled, the default stays inert.
2. **Optional observe-only**: set `FIELD_ENCRYPTION_PQC_MODE=off` with the key reference set. New writes stay classical v1; existing PQ records can be decrypted. Verify the service starts and health/status shows the key loaded in decrypt-only mode.
3. **Optional canary writes**: set `FIELD_ENCRYPTION_PQC_MODE=auto` with the same key reference. When PQ is available at priming this becomes effective `per-record`; when it is not available at priming, writes stay classical v1 until restart. Once primed, an encryption-time PQ failure fails the write instead of falling back to classical v1. Verify a canary record starts with `pqc1.` and decrypts.
4. **Explicit envelope**: choose `key-wrap` when you need the per-process DEK embedded in each record, or `per-record`/`require` for a fresh encapsulation per record.
5. **Hard requirement**: `require` is the default. It fails startup if field encryption is enabled and PQ capability or key material is unavailable.
6. Keep `FIELD_ENCRYPTION_PQC_KEM_PREVIOUS_KEY_REFS` populated during every rotation so old records remain readable.

### I.4 Ledger rollout

1. Set `SECURITY_EVENT_LEDGER_PQC_SIGNING_KEY_REF` before enabling the ledger. With no mode set, the service defaults to `require`; a ledger-enabled instance without a loadable signing key blocks unsigned appends and does not silently downgrade.
2. Confirm new records carry `integrityVersion: 2`, `pqcSignature`, `pqcKeyId`, and `pqcAlgorithm`, and that verification still passes for the HMAC chain.
3. If the ledger already contains unsigned records, set `SECURITY_EVENT_LEDGER_PQC_REQUIRED_FROM_SEQ` to the first sequence that must be signed. When unset in `require` mode every record must be signed (the default is fail-closed); a positive floor explicitly permits an unsigned prefix below it. Do not set it ahead of records you have not verified, and note that invalid values fail verification with `pqc_config_invalid`.
4. `SECURITY_EVENT_LEDGER_PQC_MODE=require` is the default; `auto` and `off` remain explicit canary/rollback overrides. In `require`, unsigned appends are blocked instead of silently downgraded.
5. Legacy v1 records (no `integrityVersion`) verify with the frozen v1 canonicalizer and context but never covered nested payload fields; age them out or re-anchor rather than treating them as v2-equivalent. Verification cross-checks stored PQ metadata and fails closed on `pqc_metadata_mismatch`, `pqc_key_unavailable`, or `pqc_signature_mismatch`.
6. Keep previous signing keys listed during rotation.

### I.5 Rotation

1. Generate the replacement key with the same type.
2. Add the old reference to the previous-reference variable and deploy the new current reference.
3. Verify `previousKeys` is non-zero and old records/signatures still verify.
4. Re-encrypt or age out old records.
5. Remove the previous reference only after the old key is no longer needed.

### I.6 Rollback

- Field encryption: explicitly set `FIELD_ENCRYPTION_PQC_MODE=off`, but **retain the key reference** until existing `pqc1.` / `v2.kw.` records are re-encrypted or retired. Removing the key makes those records unreadable.
- Ledger: explicitly set `SECURITY_EVENT_LEDGER_PQC_MODE=off`, but retain the key reference for verification. The HMAC chain remains the baseline integrity control.
- Do not delete private keys during an incident. Revoke only after the affected data is migrated.
- Do not relax policy checks or allowlists to make a rollback pass.

### I.7 Failure modes

| Symptom | Meaning | Action |
| --- | --- | --- |
| `field_encryption.pqc_unavailable` at startup with `auto` | Native ML-KEM or the key reference is unavailable | Fix Node/OpenSSL or the key reference and restart; until then writes remain classical v1. |
| Field write fails with `auto` after priming | Priming succeeded but PQ encapsulation or encryption failed at write time | Fix the runtime/key and retry; there is no classical v1 fallback once primed. |
| Startup failure with `key-wrap`, `per-record`, or `require` (including the default) | Enabled surface's hard mode cannot load PQ capability or key material | Restore capability/key material or roll back the mode explicitly. |
| `security_ledger.pqc_signing_blocked` | `require` mode (the default) could not sign | Fix the key or explicitly roll back to `auto` with an incident record. |
| Old records unreadable after a change | Previous key reference was removed too early | Restore the old key reference and re-run verification. |
| `keyId does not match` | Key record corruption or a swapped public key | Regenerate/restore the correct record; do not bypass the check. |
| `KMS Encrypt failed` during `pqc-keygen --kms-key-id` | Missing `kms:Encrypt`, key unavailable, or input over 4,096 bytes | Fix the KMS permission/key or use a compact record; no output file was written. Never fall back to plaintext storage. |
| `KMS Decrypt failed` for a `kms:` key reference | Missing `kms:Decrypt`, wrong/disabled KMS key, missing/mismatched `EncryptionContext` on a v2 envelope, malformed/unsupported envelope, or KMS unavailable | Restore the permission/key/context and load the original envelope; do not fall back to a plaintext key. |
| `Grant envelope sealing failed` / `Grant envelope metadata could not be stored` / `Grant issuance audit failed` | The issuance CLI revoked the new grant; no token or envelope was released | Fix the capability, key, database, or audit failure and reissue; never restore a plaintext or RSA issuance path. |
| `Admin recovery grant decryption failed` | Wrong key/`keyId`, tampered/malformed envelope, or native ML-KEM unavailable | Use the matching operator private key and the original envelope; do not bypass syntax or capability checks. |
| Existing recovery grants or authorities stop matching after rotation | `ADMIN_SECURITY_HASH_PREVIOUS_SECRETS` removed too early or legacy v1 read disabled before drain | Restore the previous-secret list and/or `ADMIN_SECURITY_HASH_LEGACY_V1_READ=true`, wait one full TTL window (30m grants / 10m authorities), then drain again. |

### I.8 CBOM and evidence

Generate the CycloneDX 1.6 CBOM:

```sh
npm run security:pqc:cbom:strict
```

Artifacts:

- `reports/security/cbom.json`
- `reports/security/cbom.md`
- `reports/security/pqc-runtime-status.json`
- `reports/security/pqc-runtime-status.md`

The CI job `pqc-runtime` in `.github/workflows/post-quantum-security.yml` runs the runtime tests, default-require status, a generated-key hard-mode check, and the CBOM gate.

### I.9 Admin recovery grant envelopes

Offline admin recovery grants are transported as versioned `pqc1` envelopes sealed to an operator-held X25519+ML-KEM-768 hybrid KEM key (`HKDF-SHA256` + AES-256-GCM). RSA-2048 OAEP transport has been removed; there is no classical fallback.

- Use a dedicated operator key pair, not the field-encryption KEM key. Store the private record in an SSM SecureString, owner-only (`0600`) offline storage, or a KMS-wrapped envelope loaded via `kms:file:`, `kms:ssm:`, or `kms:env:`; distribute only the public record (`file:`, `ssm:`, `env:`, `base64-json:`, or inline JSON) to the issuance shell. KMS custody requires `kms:Decrypt` at decryption time and no plaintext key file. New KMS wraps are version 2 with the fixed `EncryptionContext` above; legacy version 1 envelopes remain readable without a context for migration.
- Grant-specific context and AAD (`aura:admin-recovery-grant:pqc1:v1` / `:aad:v1`) isolate these envelopes from field-encryption ciphertext.
- Rehearse locally before any production drill (required while staging is off; see `docs/security/admin-security-recovery-v2.md` for the full runbook):

  ```sh
  npm --prefix server run admin:recovery:drill
  ```

  The drill uses ephemeral keys, a private temporary directory, and isolated in-memory MongoDB with no cloud calls or production data; it prints a non-secret JSON report and never emits tokens, envelopes, private keys, or the hash secret. A production drill is a live auth mutation and requires explicit approval, a change ticket, a dedicated drill admin, and the full runbook.
- Issue a grant (stdout is only the sealed `pqc1` envelope; grant plaintext is never printed):

  ```sh
  npm --prefix server run admin:recovery:create -- \
    --user-id <mongo-user-id> --method passkey --expires-in 10m \
    --reason lost_admin_factor --ticket <change-ticket> --operator <operator-id> \
    --kem-public-key file:/path/to/admin-recovery-grant-kem.pub.json
  ```

  Add `--second-operator <distinct-id>` when `ADMIN_RECOVERY_TWO_PERSON_REQUIRED=true`; non-interactive shells require `--confirm ISSUE`. The command preflights admin security config, ML-KEM capability, and the public key before creating a grant. If sealing, storing envelope metadata, or the issuance audit fails, the grant is revoked and no token or envelope is released.
- Decrypt locally (metadata to stderr, token to stdout):

  ```sh
  npm --prefix server run admin:recovery:decrypt -- \
    --envelope-file /path/to/grant.pqc \
    --kem-private-key file:/path/to/admin-recovery-grant-kem.json
  ```

  The envelope may be piped on stdin, and `ADMIN_RECOVERY_GRANT_KEM_PRIVATE_KEY_REF` can supply the key reference. Wrong keys/keyIds, tampered ciphertext/tags, truncated/malformed envelopes, non-`pqc1` prefixes, downgraded payload versions, and missing ML-KEM support all fail closed.
- Hash profiles: new grants and authorities write purpose-separated `v2` HMAC-SHA384 hashes; legacy raw HMAC-SHA256 (`v1`) is read-only while `ADMIN_SECURITY_HASH_LEGACY_V1_READ=true`. During `ADMIN_SECURITY_HASH_SECRET` rotation, list old secrets in `ADMIN_SECURITY_HASH_PREVIOUS_SECRETS`; drain grants (max 30 minutes) and authorities (max 10 minutes), then clear the previous list and disable `v1` reads. `ADMIN_SECURITY_HASH_PROFILE=v1` is rejected for writes. The v1 format's registry retirement deadline is 2027-03-31; `npm run security:crypto:formats` fails after the deadline if `v1` remains registered as readable or if the v1 read branch/default flags are still present.
- The browser-to-API exchange still sends the short-lived single-use token over HTTPS. A 2026-12-28 probe found all four audited edges (CloudFront, both Vercel endpoints, and Netlify) select hybrid `X25519MLKEM768`, and `config/security/tls-edge-posture.json` now requires hybrid KEX (`requirePqcHybridKex: true`). CloudFront still accepts TLS 1.0/1.1 under its default certificate, so the edge posture gate remains failing under the owner's R-028 waiver, and the app cannot force a browser-side group. Exposure is bounded by grant TTL, single use, user/session/`adminSecurityVersion` binding, and enrollment-only authority. See `docs/security/admin-security-recovery-v2.md` for the full evaluation.
- Rollback: restore the previous backend release only after confirming whether grants issued under the new format are still active; do not remove the operator private key or disable/delete its KMS key while an unexpired envelope remains undecryptable. Never re-enable an RSA fallback or plaintext key storage.
