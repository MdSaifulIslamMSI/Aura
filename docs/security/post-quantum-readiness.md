# Post-Quantum Cybersecurity Readiness

## 1. Honest Security Statement

No app can be 100% secure. This project targets maximum practical free/open-source post-quantum readiness: standards-aligned hybrid migration, crypto-agility, rollback safety, CI enforcement, and production runbooks.

The project does not implement custom cryptography. Experimental post-quantum work stays in staging or lab mode until there is deliberate approval and evidence.

## 2. Threat Model

- Harvest-now-decrypt-later collection of encrypted traffic.
- Harvest-now-decrypt-later collection of encrypted data at rest, including database dumps and backups.
- Future quantum attacks against RSA and elliptic-curve public-key cryptography.
- Retrospective forgery or alteration of long-lived audit records after a future signature break.
- Long-lived secrets that outlive current classical cryptographic assumptions.
- TLS traffic capture before future key compromise.
- Server administration compromise through weak SSH posture.
- Long-lived JWT, certificate, or signature keys that are difficult to rotate.
- Key-material compromise or operator error during rotation, including removal of a previous key before old ciphertext is retired.

## 3. Current Safe Areas

- Symmetric crypto such as AES-256-GCM and ChaCha20-Poly1305 remains appropriate with sound key management. Grover's algorithm reduces a 256-bit key to roughly 128-bit security, which remains infeasible.
- HMAC-SHA256 token and session integrity likewise retains roughly 128-bit post-quantum security; symmetric MACs do not need a PQ signature replacement. The PQC work targets asymmetric key establishment, asymmetric signatures, and long-lived key material.
- Password hashing with bcrypt, argon2id, or approved scrypt parameters remains appropriate.
- Short-lived tokens reduce blast radius while JWT/WebPKI ecosystems evolve.
- TLS 1.3 hardening is production-ready now.

## 4. Migration Target

- ML-KEM for key encapsulation.
- ML-DSA and SLH-DSA for signatures when ecosystem support is production-ready.
- Hybrid key exchange first, not direct replacement of stable production crypto.
- Config-driven crypto-agility through `config/security/post-quantum-policy.json`.
- Application-layer composition uses only standardized FIPS 203/204/205 primitives, with explicit domain separation and both hybrid components required. No custom primitive is invented; the composition is documented, tested, and versioned on the wire.

## 5. Free Software Stack

- OpenSSL 3.5+
- OpenSSH 10+
- Open Quantum Safe liboqs
- OQS Provider
- Nginx, Caddy, or HAProxy
- Step CA
- Semgrep CE
- CodeQL
- Trivy
- OSV-Scanner
- Gitleaks
- cryptodeps
- Local Node.js scanner scripts

## 6. What Is Production-Ready Now

- OpenSSH 10+ hybrid PQ key exchange where the host platform supports it.
- TLS 1.3 hardening for public and internal service edges.
- Crypto inventory and policy reporting.
- CI policy guardrails for forbidden new crypto.
- Secret scanning and dependency vulnerability scanning.

## 7. What Should Remain Staging/Lab Only

- OQS Provider TLS experiments.
- PQ certificate and private PKI experiments.
- ML-DSA or SLH-DSA application-signing experiments.
- Custom protocol integrations.

## 8. Third-Party Limitations

- Firebase and other auth providers control parts of token and transport cryptography.
- Stripe, Razorpay, and Resend cryptography is partly outside direct project control.
- Browser/WebPKI and JWT ecosystems do not yet provide universal production PQ signatures.
- Hosted databases and SDK internal crypto may remain classical until vendors support hybrid/PQ options.

## 9. Rollback Plan

- All PQC experimental settings must stay behind config.
- Production can fall back to normal TLS 1.3.
- CI scanning stays active during rollback.
- No data migration should depend on experimental PQ keys.
- Rollback proxy or lab configuration without weakening the policy scripts.

## 10. Acceptance Criteria

- Inventory report generated.
- Policy check passes.
- Deployment proof report generated.
- Controlled-surface matrix reviewed.
- No new forbidden crypto.
- Documentation and runbooks are complete.
- Tests pass.
- CI is green.

## 11. Controlled-Surface Deployment Proof

Aura is PQC-ready and crypto-agile, but it is not 100% quantum-proof. Practical deployment proof is limited to surfaces Aura can control directly:

- OpenSSH hybrid KEX readiness where OpenSSH 10+ is available.
- TLS 1.3 hardening at Aura-controlled edge templates.
- OpenSSL 3.5+ / OQS lab evidence without production replacement.
- Internal MongoDB/Redis/service-to-service encryption readiness.
- Backup encryption key-agility and non-destructive restore proof.
- Release artifact signing readiness for future PQ signatures.
- Provider limitation tracking for browser/WebPKI, Firebase, Stripe, Razorpay, Resend, hosted databases, AI providers, app stores, and SDK crypto.
- Maturity scorecard that separates repo-owned proof from provider-dependent full end-to-end coverage.

Primary evidence:

- `docs/security/pqc-controlled-surface-matrix.md`
- `docs/security/pqc-ssh-hardening.md`
- `docs/security/pqc-tls-edge-readiness.md`
- `docs/security/pqc-openssl-oqs-lab-results.md`
- `docs/security/internal-service-encryption-readiness.md`
- `docs/security/pqc-backup-key-agility.md`
- `docs/security/pqc-release-signing-readiness.md`
- `docs/security/pqc-provider-dependency-register.md`
- `docs/security/pqc-maturity-scorecard.md`
- `reports/security/pqc-deployment-proof.json`
- `reports/security/pqc-maturity-scorecard.json`

Run:

```sh
npm run security:pqc:proof
npm run security:pqc:scorecard
```

## 12. Application-Layer Runtime PQC

Aura now has an application-layer PQC runtime in `server/security/pqc/` with fail-closed defaults. It uses only the standardized primitives shipped by Node.js 24.7+ / OpenSSL 3.5+: FIPS 203 ML-KEM, FIPS 204 ML-DSA, and FIPS 205 SLH-DSA. No new dependency and no custom cryptographic primitive was added; the hybrid composition combines standardized primitives as documented below.

The runtime defaults to `require`. Field encryption and the security event ledger default to `require` mode: disabling a surface keeps it inert, but enabling either surface without key material fails closed instead of silently writing classical records. Explicit `off` remains available as an operator rollback.

### 12.1 Constructions

| Purpose | Construction | Standard | Notes |
| --- | --- | --- | --- |
| Field-encryption key encapsulation | X25519 + ML-KEM-768 | FIPS 203, RFC 7748 | Both shared secrets are required and combined with HKDF-SHA256. The transcript (ephemeral public key, ML-KEM ciphertext, recipient public keys) is bound into the KDF salt. The concatenation and HKDF inputs are an application-layer combiner over standardized primitives, not a standardized hybrid-KEM combiner and not a FIPS-validated module. |
| Field-encryption payload protection | AES-256-GCM | NIST SP 800-38D | 12-byte IV, 16-byte tag, context-bound AAD. |
| Ledger signatures | Ed25519 + ML-DSA-65 | FIPS 204, RFC 8032 | Both signatures must verify. The existing HMAC chain remains in place. |
| Admin recovery grant transport | X25519 + ML-KEM-768 -> HKDF-SHA256 -> AES-256-GCM | FIPS 203, RFC 7748, NIST SP 800-38D | Versioned `pqc1` envelope with grant-specific context/AAD; fail-closed with no RSA fallback. |
| Offline checkpoint signatures | SLH-DSA-SHA2-128s | FIPS 205 | Reserved for long-lived offline anchors. Signing is intentionally slow and is not used on request paths. |

Key IDs are the SHA-256 fingerprint of the public key bundle, truncated to 128 bits (128-bit preimage resistance, roughly 64-bit birthday collision resistance). Key IDs are lookup labels, not a trust anchor. A record whose key ID does not match its public keys is rejected, and base64url key material, envelope, and signature fields must be canonical.

### 12.2 Field encryption modes

`FIELD_ENCRYPTION_PQC_MODE` accepts:

| Mode | Behavior | Failure behavior |
| --- | --- | --- |
| `off` | Classical v1 encryption (explicit rollback). If a key reference is configured, the key is still loaded for decrypt-only reads of existing PQ records. | No PQ dependency for new writes. |
| `auto` | Uses PQ when native ML-KEM and the key reference are available at priming; otherwise writes classical v1. | Degrades only at priming when the runtime or key material is unavailable. Once primed, encryption failures propagate instead of falling back to classical v1, and an existing PQ record is never silently downgraded. |
| `key-wrap` | Each record embeds a PQ-wrapped per-process AES-256-GCM data key. Rotation and restart need no extra secret store. | Fails startup if PQ capability or key material is missing. |
| `per-record` | Each record performs a fresh hybrid encapsulation. | Fails startup if PQ capability or key material is missing. |
| `require` (default) | Same effective behavior as `per-record`, but the configuration is treated as a hard production requirement. When field encryption is enabled without a key reference, startup fails closed; a disabled field-encryption surface stays inert. | Fails startup if field encryption is enabled and PQ capability or key material is missing. |

Wire formats are self-describing:

- Classical v1: `v1.<keyVersion>.<iv>.<tag>.<ciphertext>`
- Per-record PQ: `pqc1.<keyId>.<epk>.<kemCiphertext>.<iv>.<tag>.<ciphertext>`
- Key-wrap PQ: `v2.kw.<wrappedToken>.<iv>.<tag>.<ciphertext>`

Decryption dispatches on the prefix, so v1 records remain readable while new records use PQ. Rotation loads the current key plus `FIELD_ENCRYPTION_PQC_KEM_PREVIOUS_KEY_REFS` for dual-read. PQC envelope fields require strict canonical base64url; non-canonical encodings and unknown envelope version prefixes (for example `pqc2.` or `v3.`) are rejected rather than normalized or returned as plaintext.

### 12.3 Security event ledger signatures

The ledger keeps its HMAC-SHA256 chain as the primary integrity control. New records carry `integrityVersion: 2` and bind the recursively canonical JSON payload in the HMAC message `v2|seq|prevHash|payload`; the record signature is the HMAC over `...|hash`. Nested fields (including event metadata objects) are therefore covered; the legacy v1 canonicalizer used a top-level key array that silently omitted nested fields.

Legacy v1 records without `integrityVersion` remain verifiable for chain continuity using the frozen legacy canonicalizer and message format. They do not gain nested-field coverage retroactively, so v1 records should be aged out or re-anchored rather than treated as equivalent to v2. Unknown or malformed `integrityVersion` values fail verification.

When enabled, each record also receives `pqcSignature`, `pqcKeyId`, and `pqcAlgorithm`, signing the canonical `{integrityVersion, seq, prevHash, hash, payload}` value under the v2 context `aura:security-event-ledger:v2`. A legacy v1 record with a PQ signature is verified under the v1 message format and context `aura:security-event-ledger:v1`.

`SECURITY_EVENT_LEDGER_PQC_MODE` accepts `off`, `auto`, and `require` and defaults to `require`:

- `off`: existing behavior (explicit rollback). A configured key reference still loads for verification only.
- `auto`: signs when key material loads; otherwise continues with the HMAC chain.
- `require` (default): refuses to append an unsigned event when the ledger is enabled. If the key reference is missing or the key cannot load, the append is blocked rather than silently downgraded. A disabled ledger stays inert and does not require key material at boot.

Verification checks the HMAC chain first, then verifies every present PQ signature and cross-checks stored `pqcKeyId`/`pqcAlgorithm` metadata against the signature. A missing signing key returns `pqc_key_unavailable`, metadata mismatch returns `pqc_metadata_mismatch`, and an invalid signature returns `pqc_signature_mismatch`. In `require` mode every record must be signed by default; `SECURITY_EVENT_LEDGER_PQC_REQUIRED_FROM_SEQ` may set a positive floor below which an unsigned prefix is explicitly permitted. Invalid floor values fail closed with `pqc_config_invalid`.

### 12.4 Key management and rotation

The registry accepts `file:`, `ssm:`, `env:`, `base64-json:`, inline JSON, inline key records, and `kms:` references. A `kms:` reference (for example `kms:ssm:/aura/prod-pqc/admin-recovery-grant-kem`, `kms:file:/path/to/key.kms.json`, or `kms:env:<NAME>`) loads a versioned `aura.pqc.kms-wrapped-key` envelope from `ssm:`, `file:`, or `env:` storage and decrypts it in memory through AWS KMS `Decrypt`. It is only accepted for private records, fails closed on malformed envelopes or KMS errors, and never falls back to plaintext. A KMS key backed by a custom key store/CloudHSM uses the same API. Private-key files must not be group/other readable on POSIX; the registry fails closed if they are. Permission detection parses JSON recursively so escaped or nested private-key fields cannot bypass the check. New KMS wraps use envelope version 2 and the fixed KMS `EncryptionContext` `{ purpose: 'aura.pqc.kms-wrapped-key', schema: 'v2' }`; version 2 unwraps send the same context, while legacy version 1 envelopes remain readable without a context for migration. Unsupported or non-integer versions are rejected. Key material can be rotated by pointing the current reference at a new key and listing old keys in the previous-reference variable. Old ciphertext and old signatures remain verifiable while new writes use the new key.

Generate keys with:

```sh
npm run security:pqc:keygen -- --type hybrid-kem --compact --out ./secrets/field-kem.json --public-out ./config/public/field-kem.pub.json
npm run security:pqc:keygen -- --type hybrid-signature --compact --out ./secrets/ledger-signing.json
npm run security:pqc:keygen -- --type slh-dsa --out ./secrets/checkpoint-slh.json
npm run security:pqc:keygen -- --type hybrid-kem --compact --out ./secrets/admin-recovery-grant-kem.json --public-out ./config/public/admin-recovery-grant-kem.pub.json
# KMS-wrapped operator key: --kms-key-id requires --compact; writes only the KMS envelope to --out
npm run security:pqc:keygen -- --type hybrid-kem --compact --kms-key-id alias/aura-prod-pqc-operator --out ./secrets/admin-recovery-grant-kem.kms.json --public-out ./config/public/admin-recovery-grant-kem.pub.json
```

The private record is written with owner-only permissions on POSIX and is never printed. Store it in SSM SecureString, a KMS-wrapped envelope, or an equivalent operator-controlled secret store; never commit it. Wrapping needs `kms:Encrypt`; loading a `kms:` record needs `kms:Decrypt` (plus `ssm:GetParameter` for `kms:ssm:` storage), and the envelope binds the canonical KMS key ARN returned by Encrypt when available so alias retargeting does not break old envelopes.

Use `--compact` for SSM and KMS: the full hybrid-signature record is 8,460 bytes, above the 8,192-byte Advanced limit, while the compact record is 5,787 bytes on disk. The compact KEM record is 3,647 bytes on disk (3,599 bytes compact JSON) and fits both the SSM Standard tier and direct KMS `Encrypt`'s 4,096-byte plaintext limit. Compact SLH-DSA also fits KMS, while compact hybrid-signature (5,739 bytes compact JSON) does not and must remain in SSM Advanced or offline storage. The loader derives the omitted public keys and rejects any mismatch. Store key records under a sibling hierarchy such as `/aura/staging-pqc`, not under the runtime parameter prefix, so the deploy renderer never copies private JSON into `runtime-secrets.env`.

Staging activation is scripted in `scripts/staging/03d-put-pqc-ssm-params.sh`. It also enables the field-encryption and ledger feature flags, generates the ledger HMAC secret, and pre-creates the KMS-wrapped field-encryption DEK. A PQC mode alone is inert while its feature flag is off, and the production field-encryption contract rejects a local master key, so a KMS key is required.

### 12.5 Verification and CBOM

```sh
npm run security:pqc:runtime:strict
npm run security:pqc:cbom:strict
npm run security:pqc:policy
npm --prefix server run admin:recovery:drill
npm --prefix server test -- --runTestsByPath tests/pqcPrimitives.test.js tests/fieldEncryptionPqc.test.js tests/adminRecoveryGrantPqc.test.js tests/adminRecoveryGrantDrill.test.js tests/securityEventLedgerPqc.test.js tests/tlsPostureProbe.test.js --forceExit
```

`security:pqc:runtime:strict` validates native capability, mode values, key references, key loading, rotation references, and performs an ephemeral KEM/signature round-trip. It exits 0 for an unconfigured deployment where both surfaces are disabled (the default `require` modes stay inert), and nonzero for an invalid configuration or an enabled hard-mode surface whose key reference is missing or unloadable.

`security:pqc:cbom:strict` emits a CycloneDX 1.6 CBOM to `reports/security/cbom.json` and `reports/security/cbom.md`. It fails if policy identifiers drift from the runtime constants, if required modules are missing, or if the policy default mode is not `require`.

### 12.6 Default-require behavior and rollback

- Field-encryption and ledger PQC modes default to `require`. Disabled surfaces stay inert, while enabled surfaces fail closed when their key reference is missing. Admin recovery grant transport is fail-closed PQ and has no classical fallback.
- `auto` is the canary mode: it exercises PQ when available and falls back only at priming when the runtime or key material is absent. A primed process propagates encryption-time failures rather than writing a classical fallback.
- `key-wrap`, `per-record`, and `require` fail closed. `off` is an explicit rollback choice.
- To roll back field encryption, set `FIELD_ENCRYPTION_PQC_MODE=off` but retain the key reference until existing PQ records are re-encrypted or retired. Removing the key makes existing PQ records unreadable.
- To roll back ledger signatures, set `SECURITY_EVENT_LEDGER_PQC_MODE=off` but retain the key reference for verification. The HMAC chain remains valid on its own.
- Do not weaken policy checks, allowlists, or CI gates during rollback.

### 12.7 Residual risks

- Node.js/OpenSSL supplies the FIPS 203/204/205 implementations, but the deployment is not a CMVP-validated cryptographic module. This is algorithm alignment, not a FIPS 140 certification claim.
- Key material lives in process memory while in use. For plain records the security boundary is SSM/file permission, IAM, and process isolation; for `kms:` records the stored ciphertext envelope is protected by KMS and plaintext is exposed only to processes allowed `kms:Decrypt`. This is AWS KMS custody, including optional HSM-backed custom key stores, not direct HSM/PKCS#11 integration.
- TLS hybrid key exchange is measured per edge and is provider-controlled. A 2026-12-28 probe found all four audited edges (CloudFront, both Vercel endpoints, and Netlify) select hybrid `X25519MLKEM768`; `requirePqcHybridKex` is now `true` in `config/security/tls-edge-posture.json`. CloudFront still accepts TLS 1.0/1.1 under its default certificate, so the edge posture gate remains failing under the owner's R-028 waiver. The app cannot force a viewer-side group.
- SLH-DSA checkpoint signing is an offline procedure. It is not automated on request paths.
- The X25519 + ML-KEM-768 hybrid combiner is a bespoke application-layer HKDF-SHA256 composition over standardized primitives; it is not an IETF-standardized hybrid combiner and has not been independently audited.
- Key IDs are 128-bit truncated SHA-256 values; birthday collisions are plausible only at large key populations and must not be treated as a trust anchor.
- Legacy ledger v1 records remain verifiable but their HMAC and PQC signatures did not bind nested payload fields; migrate or age them out rather than treating them as v2-equivalent.
- Ledger PQ signatures protect record integrity only if the signing key is not compromised; the HMAC secret remains part of the trust boundary.
- Field encryption hides plaintext but not record length, field presence, or access timing.
- `key-wrap` mode reuses one random DEK per process. AES-GCM with random 96-bit IVs has a birthday-bound limit, so `per-record` is the safer choice for a long-lived process that writes very high record volumes.
- Data in use is outside this layer. Application memory, logs, and crash dumps require separate controls.
- Provider JWT, payment webhook, email, hosted-database, and SDK cryptography remain classical until those providers ship PQ options; see `docs/security/pqc-provider-dependency-register.md`.
- The browser-to-API recovery grant exchange still relies on provider-controlled TLS. The short-lived, single-use, session/user-bound token and enrollment-only authority bound the harvest-now-decrypt-later risk; re-evaluate when hybrid TLS and WebCrypto ML-KEM are universally available.

### 12.8 CI coverage

`.github/workflows/post-quantum-security.yml` runs the PQC primitive and integration suites on Node 24, verifies the default-require runtime status, generates ephemeral keys and verifies a configured hard-mode configuration, and uploads the CBOM plus runtime-status artifacts.

### 12.9 Admin recovery grant transport

Offline admin recovery grant issuance and decryption use `server/security/pqc/adminRecoveryGrantEnvelope.js` on top of the hybrid KEM runtime. Issuance emits only a sealed `pqc1` envelope to the operator public key (`npm --prefix server run admin:recovery:create -- ... --kem-public-key <ref>`); the operator decrypts it locally (`npm --prefix server run admin:recovery:decrypt -- ...`) and only the decoded token goes to stdout, while metadata goes to stderr. Context/AAD domain separation prevents cross-opening as field-encryption ciphertext. ML-KEM capability and the key record are preflighted before any grant is created, and sealing/metadata/audit failures revoke the grant. The old RSA-2048 OAEP wrapper is removed.

Operator private keys can be stored directly in `ssm:`/`file:` storage or wrapped by a KMS key (`pqc-keygen.mjs --kms-key-id`, requiring `--compact`) and loaded through `kms:` references, with no plaintext fallback. The offline rehearsal command `npm --prefix server run admin:recovery:drill` exercises key generation, issuance, decryption, rejection cases, exchange, authority lookup, reservation, and consumption against isolated in-memory MongoDB without cloud calls and prints only a non-secret JSON report; it is the required local rehearsal while AWS staging is off. Production drills require explicit approval and the runbook in `docs/security/admin-security-recovery-v2.md`.

Grant/authority hashing is versioned: active `v2` uses purpose-separated HMAC-SHA384; legacy raw HMAC-SHA256 (`v1`) is readable only during the drain window behind `ADMIN_SECURITY_HASH_LEGACY_V1_READ`, with previous-secret rotation via `ADMIN_SECURITY_HASH_PREVIOUS_SECRETS`. The v1 registry retirement deadline is 2027-03-31, enforced by the dated `security:crypto:formats` gate. See `docs/security/admin-security-recovery-v2.md` and `docs/security/pqc-production-runbook.md` section I.9.
