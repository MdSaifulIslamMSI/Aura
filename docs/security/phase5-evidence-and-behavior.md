# Phase 5B — Evidence Integrity & Behavioral Baseline

Phase 5A made brute force painful. Phase 5B closes the attacker's two
remaining advantages: **erasing their own evidence** and **staying invisible
across requests**.

## 1. Tamper-evident security event ledger

`writeSecurityEvent` now (optionally) streams every security event into a
durable Mongo ledger: `server/models/SecurityEventLedger.js` +
`server/services/securityEventLedgerService.js`.

- Each record carries `seq`, `integrityVersion`, `prevHash`, `hash`, `signature`.
  The chain head (`seq` + `lastHash`) lives in one counter document. Reserving
  `seq`, inserting the record, and advancing `lastHash` run in one transaction
  (`readConcern: snapshot`, `writeConcern: majority`), so concurrent writers
  cannot fork the chain.
- New records use `integrityVersion: 2`: `hash` and `signature` are
  HMAC-SHA256 (`SECURITY_EVENT_LEDGER_SECRET`) over
  `v2|seq|prevHash|canonicalPayload` and `...|hash`, where the payload is
  recursively canonicalized so nested fields (including event metadata) are
  covered. Legacy v1 records without `integrityVersion` remain verifiable with
  the frozen legacy canonicalizer and message format; they never covered
  nested payload fields and should be aged out. Unknown/malformed versions fail
  verification.
- Optional hybrid Ed25519+ML-DSA-65 signatures (`pqcSignature`, `pqcKeyId`,
  `pqcAlgorithm`) sign the versioned record value under
  `aura:security-event-ledger:v2` (or the legacy `:v1` context for v1 records).
  Verification cross-checks stored metadata and fails closed on key/signature
  mismatches. `require` mode blocks unsigned appends and fails verification on
  unsigned records by default; a positive
  `SECURITY_EVENT_LEDGER_PQC_REQUIRED_FROM_SEQ` explicitly permits an unsigned
  prefix below that sequence.
- Editing, deleting, or reordering records in the database breaks the chain;
  `server/scripts/verify-security-event-ledger.mjs` replays and validates it
  (exit 1 on tampering, gap, or misconfiguration).
  `.github/workflows/security-ledger-integrity.yml` runs it daily at 04:17 UTC
  through SSM inside the production backend container; the same command can be
  run manually.
- Flag: `SECURITY_EVENT_LEDGER_ENABLED=true` + `SECURITY_EVENT_LEDGER_SECRET`.
  Off by default; append is fire-and-forget and never changes request outcomes.
- Limitation, stated honestly: an attacker who compromises the *app runtime*
  (and therefore the env secret) can re-sign records. The ledger defeats
  database-only tampering and log-pipeline loss; full external-key anchoring
  (KMS/WORM sink) is the documented next step.

## 2. Signed device fingerprint attestation

`server/services/deviceFingerprintAttestationService.js`.

- At session establishment (`establishSessionCookie`), the server signs the
  observed `x-device-fingerprint` + session id + expiry (30 days) into an
  httpOnly cookie (`aura_dfa`), HMAC'd with `DEVICE_FP_ATTEST_SECRET`
  (falls back to `AUTH_RISK_SIGNAL_SECRET`).
- The lockout gate's identity resolution prefers the attested fingerprint and
  only falls back to the raw header when no valid attestation exists. A client
  rotating its fingerprint header mid-session no longer fragments limiter or
  lockout keys, and cannot poison device-trust decisions with forged values.
- Flag: `SIGNED_DEVICE_FINGERPRINT_ENABLED=true` (off by default).

## 3. Cross-request behavioral baseline

`server/services/authBehaviorBaselineService.js`.

- Every login-risk evaluation records an observation per account in Redis:
  distinct source IPs over a 1-hour window (SADD+PEXPIRE) and attempt velocity
  over 15 minutes (INCR+PEXPIRE).
- The evaluation then feeds `distinctIpCount` into `evaluateLoginRisk`, which
  adds an `ip_diversity` signal (20 points at ≥3 distinct IPs in the window) —
  so multi-IP stuffing campaigns surface in the risk score even when each
  individual request looks clean.
- Flag: `AUTH_BEHAVIOR_BASELINE_ENABLED=true` (off by default). Redis failures
  fail open exactly like the lockout evaluation.

## 4. CSP drift guard

The CSP is hand-maintained in four places (`app/index.html`, `vercel.json`,
`netlify.toml`, Helmet config in `server/index.js`). They had already drifted
(`frame-ancestors` was header-only — correct per spec, since meta tags ignore
it). `scripts/security/check-csp-drift.mjs` now parses all four copies and
compares them directive-by-directive as sorted source sets (spec-aware:
`frame-ancestors` is stripped from the meta copy before comparison). Wired
into CI as `npm run security:csp-drift` in the Repo hygiene job.

Note: `img-src https:` (beaconing channel) is intentionally **not** tightened
in this phase — `User.avatar` accepts arbitrary durable URLs, so host
allowlisting requires a production asset audit first. Follow-up: audit live
asset hosts, allowlist them in all four copies, and rely on this new drift
gate to keep the policy pinned.

## Rollout

All three behavior flags default to off; each can be enabled independently and
reverted instantly by unsetting. The CSP drift guard is a pure CI check and
active immediately.

## Tests

`server/tests/securityEventLedger.test.js` covers ledger chain build and
tamper detection (payload edit → `integrity_mismatch` at the edited seq),
recursive v2 canonicalization (nested metadata tamper, v2→v1 downgrade, and
legacy v1 verification), attestation sign/verify (rotation, session binding,
forged signature, disabled flag), baseline IP diversity and flag-off
inertness, and wiring contracts including a live CSP drift run;
`server/tests/securityEventLedgerPqc.test.js` covers PQ signature
verification, metadata/key binding, require-mode floors, and config failures.
