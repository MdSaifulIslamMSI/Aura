# TLS 1.3 And Hybrid-PQC Edge Readiness

Status: active
Owner: security
Last reviewed: 2026-12-29
Review cadence: 90d

TLS 1.3-only operation is a hardening target, not a claim that production currently meets it. Browser/WebPKI hybrid PQC support is provider and ecosystem dependent; do not force experimental OQS/liboqs into production.

## Production Findings And Remediation (2026-10-16)

- `dip82eloip5zb.cloudfront.net` negotiated TLS 1.0 and 1.1 and served HTTP 200 with a certificate-verified, legacy-capable client. The previous TLS 1.2 floor report was incorrect: OpenSSL's local `ERR_SSL_NO_PROTOCOLS_AVAILABLE` had been treated as server rejection.
- `scripts/security/tls-posture-probe.cjs` now relaxes client cipher security only on diagnostic legacy sockets and requires certificate-chain and hostname verification for accepted handshakes. Only an explicit peer protocol-version alert counts as reported rejection; pre-handshake alerts are unauthenticated. Certificate, client, and network failures remain inconclusive and fail the gate. Runtime TLS settings are not relaxed.
- The backend origin rejects TLS 1.0/1.1. Both public endpoints completed certificate-verified TLS 1.3 handshakes offering only `X25519MLKEM768`. This demonstrates optional hybrid key exchange, not mandatory PQC or post-quantum certificate authentication.
- CloudFront's default certificate uses the TLS 1.0 viewer policy regardless of a claimed `MinimumProtocolVersion`. The account has no registered domain, hosted zone, or ACM certificate in `us-east-1`. An owned custom domain, validated ACM certificate, alias/DNS rollout, and supported modern viewer policy are required before legacy rejection can be enforced there. A `TLSv1.3_2025` policy requires a custom certificate; `TLSv1.3_2021` is not a valid policy.
- CloudFront's origin protocol API supports versions only up to TLS 1.2, not viewer-policy names. Disable all legacy origin protocols and keep HTTPS-only with the `TLSv1.2` minimum: do not submit unsupported TLS 1.3 values, and do not infer the negotiated origin protocol or full-path PQC from that minimum. Changing this provider limitation requires a separate supported architecture decision.
- All four audited S3 buckets now have an append-only `DenyInsecureTransport` policy over the bucket and its objects. AWS service principals are excluded because service-to-service network context can be redacted. Existing CloudFront grants are preserved; no new public access is granted. The utility defaults to dry-run, requires an expected account owner for apply, rereads before writing, and verifies readback. S3 has no conditional policy write, so operators must serialize changes. An HTTPS-only policy is incompatible with HTTP-only S3 website endpoints; private CloudFront REST origins continue to work.

## Re-probe (2026-12-28)

A fresh `node scripts/security/tls-posture-probe.cjs --json` run (report at `reports/security/tls-edge-posture.json`) measured all four audited edges:

| Edge | Lowest accepted TLS | Legacy TLS | TLS 1.3 hybrid KEX (`X25519MLKEM768`) |
| --- | --- | --- | --- |
| `dip82eloip5zb.cloudfront.net` (backend edge) | TLS 1.0 | accepted (blocker) | selected, `TLS_AES_128_GCM_SHA256` |
| `aurapilot.vercel.app` (storefront) | TLSv1.2 | rejected | selected, `TLS_AES_128_GCM_SHA256` |
| `aura-gateway.vercel.app` (gateway) | TLSv1.2 | rejected | selected, `TLS_AES_128_GCM_SHA256` |
| `aurapilot.netlify.app` (storefront) | TLSv1.2 | rejected | selected, `TLS_AES_128_GCM_SHA256` |

- The pure-group `X25519MLKEM768` handshake is now accepted by every audited edge, including Netlify (the 2026-11 probe had observed a classical X25519 fallback there). The Netlify expectation in `config/security/tls-edge-posture.json` is now `pqcHybridKexExpected: true`.
- The overall posture status remains **fail**: CloudFront still accepts TLS 1.0 and 1.1 (`legacy_tls_accepted`, `minimum_regressed`) because of the default-certificate viewer policy described above. `minExpected` stays TLSv1.2 and the CloudFront target stays in the probe.
- `requirePqcHybridKex` is now `true`: all four audited edges select hybrid, so the hybrid requirement passes for every edge. The overall gate remains **fail** solely because CloudFront still accepts TLS 1.0/1.1 under its default-certificate viewer policy; this tightening does not weaken or bypass the open R-028 finding.
- These measurements show negotiated key exchange capability, not post-quantum certificate authentication or full-path PQC.

Do not lower `minExpected`, remove the CloudFront target, or mark a failed gate green while the default-certificate exposure remains unresolved.

AWS references:
- [ViewerCertificate constraints](https://docs.aws.amazon.com/cloudfront/latest/APIReference/API_ViewerCertificate.html)
- [Supported viewer policies](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/secure-connections-supported-viewer-protocols-ciphers.html)
- [OriginSslProtocols values](https://docs.aws.amazon.com/cloudfront/latest/APIReference/API_OriginSslProtocols.html)

The reusable S3 remediation is `node scripts/security/enforce-s3-https.mjs --help`. Re-running it without `--apply` checks current policy without changing AWS. The backend and frontend bootstraps use the same append-only policy helper so later provisioning does not silently remove the denial.

## Production-Ready Controls

- Require TLS 1.3 where Aura directly terminates TLS.
- Avoid legacy protocol versions and known weak ciphers.
- Use HSTS after domain ownership and rollback paths are confirmed.
- Keep certificate private keys short-lived and rotatable.
- Keep provider-managed certificates documented in the provider dependency register.

## Lab/Staging Only

- OQS Provider experiments.
- liboqs proxy experiments.
- PQ certificate chains not accepted by mainstream browser/WebPKI clients.
- Any custom TLS protocol wrapper or non-standard PQ handshake.

## Verification

```sh
node scripts/security/tls-config-readiness.mjs --json --markdown
node scripts/security/tls-endpoint-pqc-readiness.mjs --json --markdown
npm run security:pqc:proof
```

The configuration checker fails TLS termination configurations that enable legacy protocols or lack an enforceable TLS 1.3 minimum. The default-certificate CloudFront exposure is recorded above but its stricter configuration check is deferred until the edge is remediated; the live posture probe still fails while that edge accepts legacy TLS. Plain internal HTTP templates are recorded as not TLS-terminating because they sit behind a separate edge or private-network control; this is not proof that the internal hop is encrypted.

Run `npm run security:tls:posture` for fresh edge measurements. The corrected probe is expected to fail while CloudFront accepts legacy TLS. Report generation is evidence collection, not a deployment. Accepted handshakes require valid certificate chains and hostnames, but pre-handshake protocol alerts are unauthenticated. These probes do not establish HTTP behavior or the protocol on a different network hop.

Set `PQC_TLS_TARGET_URL` only for an explicitly approved read-only staging or production endpoint probe. The endpoint report validates negotiated TLS version, legacy protocol rejection, certificate metadata, and HSTS header presence without storing certificate bodies or response bodies. It does not prove browser/WebPKI PQC support.

## Rollback

1. Restore the previous edge config.
2. Keep stable TLS 1.3 enabled.
3. Remove only the experimental hybrid/OQS setting that caused the regression.
4. Re-run the TLS checker and the aggregate PQC proof.
