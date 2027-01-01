# Login Staging and Production Activation

This is the operator runbook for turning the repo-owned login architecture work into staging, then production, without changing enforcement faster than the telemetry can explain.

## Preconditions

| Area | Required before staging | Required before production |
|---|---|---|
| AWS access | Fresh `aws login` session and the target CloudFront distribution id. | Same, plus reviewed WAF metrics from staging. |
| WAF | CloudFormation template validates in `us-east-1`. | Web ACL association has a tested rollback path. |
| Observability | `METRICS_SECRET` and `GRAFANA_ADMIN_PASSWORD` are set for the overlay. | Alerts are tuned from staging traffic. |
| Microsoft/Apple | Microsoft is configured in Firebase and exposed in the CloudFront frontend; Apple still needs Apple Developer credentials before its frontend flag is enabled. | Provider callback domains, legal copy, and browser smoke are reviewed. |
| Runtime enforcement | `AUTH_RISK_ENGINE_MODE=monitor`, outbox enabled only in staging first, and `AUTH_RISK_SIGNAL_SECRET` provisioned before any enforce dry run. | Risk enforcement only after threshold review, signed edge/server signals, support runbook approval, and confirmation of whether an outbox publisher exists; JIT remains off until an approval workflow exists. |
| OTP hash keying | `OTP_HASH_SECRET` dedicated to OTP hashing (or `OTP_HASH_KMS_KEY_ID`), `OTP_HASH_SECRET_VERSION` set, optional previous keys in `OTP_HASH_PREVIOUS_SECRETS`. | Same keys present in `/aura/prod` SSM and passed by the production env audit; rotation/KMS procedure reviewed. |

## Local Preflight

```powershell
bun run security:login-live-readiness
bun run security:login-next10
bun run security:login-gates
```

For a real staging activation, set the target context before the readiness check:

```powershell
$env:AURA_LOGIN_ENVIRONMENT = 'staging'
$env:AURA_CLOUDFRONT_DISTRIBUTION_ID = 'E123EXAMPLE'
$env:AURA_WAF_STACK_NAME = 'aura-login-security-staging'
$env:AUTH_RISK_ENGINE_MODE = 'monitor'
$env:AUTH_SECURITY_OUTBOX_ENABLED = 'true'
$env:AUTH_RISK_SIGNAL_SECRET = '<long-random-login-risk-signal-secret>'
$env:PRIVILEGED_JIT_ACCESS_ENABLED = 'false'
$env:VITE_FIREBASE_ENABLE_MICROSOFT_AUTH = 'true'
$env:VITE_FIREBASE_ENABLE_APPLE_AUTH = 'true'
bun run security:login-live-readiness -- --strict
```

## AWS WAF Activation

Refresh AWS access first. The previous live discovery attempt failed with an expired AWS session, so do not treat any cloud state as verified until this succeeds:

```powershell
aws login
aws sts get-caller-identity --region us-east-1
```

Validate and deploy the CloudFront-scoped Web ACL in `us-east-1`:

```powershell
aws cloudformation validate-template --template-body file://infra/aws/waf-login-security-cloudfront.yml --region us-east-1
aws cloudformation deploy --stack-name $env:AURA_WAF_STACK_NAME --template-file infra/aws/waf-login-security-cloudfront.yml --region us-east-1 --parameter-overrides EnvironmentName=$env:AURA_LOGIN_ENVIRONMENT
aws cloudformation describe-stacks --stack-name $env:AURA_WAF_STACK_NAME --region us-east-1
```

Attach the resulting Web ACL ARN to CloudFront through the distribution config. CloudFront uses the distribution `WebACLId` field for this path; do not use `AWS::WAFv2::WebACLAssociation` for CloudFront.

## Observability Activation

Start with staging or EC2 only after `METRICS_SECRET` and `GRAFANA_ADMIN_PASSWORD` are present:

```powershell
docker compose -f infra/aws/docker-compose.ec2.yml -f infra/observability/docker-compose.ec2.yml config
docker compose -f infra/aws/docker-compose.ec2.yml -f infra/observability/docker-compose.ec2.yml up -d prometheus grafana
```

Confirm `/metrics` is protected, Prometheus can scrape with `x-metrics-key`, and Grafana loads the login security dashboard before any production switch.

## Provider Activation

Enable providers in Firebase first, then expose completed providers in the app with:

```powershell
$env:VITE_FIREBASE_ENABLE_MICROSOFT_AUTH = 'true'
$env:VITE_FIREBASE_ENABLE_APPLE_AUTH = 'true'
```

Microsoft requires the app id, secret, tenant/callback setup, authorized Firebase redirect URI, and browser smoke after deployment. Apple requires the Service ID, Team ID, Key ID, private key, domains, and callback URL. Keep provider frontend flags off until the matching console setup is complete.

## Runtime Enforcement Decisions

| Control | Staging default | Production default | Promotion rule |
|---|---|---|---|
| Login risk engine | `AUTH_RISK_ENGINE_MODE=monitor` | `monitor` | Move to `enforce` only after threshold review and support runbook approval. |
| Auth security outbox | `AUTH_SECURITY_OUTBOX_ENABLED=true` | `false` until observed | Enabling writes `pending` outbox rows only; there is no publisher worker in this repository yet. See "Outbox behavior" below before treating it as an external event stream. |
| Privileged JIT access | `PRIVILEGED_JIT_ACCESS_ENABLED=false` | `false` | Enable only after approval workflow, audit review, and break-glass ownership exist. |

### Staged Login Risk Enforcement

`AUTH_RISK_ENGINE_MODE=monitor` evaluates login risk and records telemetry, but it never changes the `/api/auth/sync` response. Use this first in staging with `AUTH_SECURITY_OUTBOX_ENABLED=true` and review `login_risk`, `trusted_device_challenge`, and `step_up_required` events.

`AUTH_RISK_ENGINE_MODE=enforce` keeps low and medium decisions on the normal session path. High-risk decisions that recommend step-up return the existing `device_challenge_required` response and persist `session.riskState=login_risk_high` until the trusted-device challenge succeeds. The runtime uses the current trusted-device headers plus optional trusted edge/server signals: `X-Aura-Login-Failure-Count`, `X-Aura-IP-Reputation`, and `X-Aura-Impossible-Travel`.

Those signal headers are ignored unless they arrive with a fresh HMAC signature in `X-Aura-Login-Risk-Signature` and timestamp in `X-Aura-Login-Risk-Timestamp`. The signature secret is `AUTH_RISK_SIGNAL_SECRET`; rotate with `AUTH_RISK_SIGNAL_PREVIOUS_SECRETS`. The signed payload is bound to method, path, trusted device id, normalized signal values, and timestamp. The API now strips spoofed unsigned copies on `/api/auth/sync`, preserves valid upstream signatures, and can sign server-derived exact-match IP reputation from `AUTH_RISK_IP_DENYLIST` / `AUTH_RISK_IP_WATCHLIST`. Keep unsigned client-supplied copies stripped at the edge anyway so logs and downstream tools do not confuse attacker input with trusted signals.

Rollback is environment-only for these controls: set `AUTH_RISK_ENGINE_MODE=off`, `AUTH_SECURITY_OUTBOX_ENABLED=false`, and `PRIVILEGED_JIT_ACCESS_ENABLED=false`, then redeploy the affected service. `off` stops risk evaluation, and monitor/off mode treats any stored `login_risk_high` session posture as standard so already-signed-in users are not stuck behind the staged gate.

### Outbox behavior and current limitation

- With `AUTH_SECURITY_OUTBOX_ENABLED=true`, `recordAuthSecurityEvent` calls `enqueueAuthSecurityEvent`, which inserts an `AuthSecurityEventOutbox` document with `status: "pending"` and TTL-based retention.
- **There is no outbox publisher or drain worker in this repository.** Rows remain `pending` until the TTL index deletes them; they are read in-process by the account-security activity and admin overview services. Enabling the flag does not deliver events to an external broker, SIEM, or alerting pipeline.
- `scripts/validate-login-live-readiness.mjs` therefore treats `AUTH_SECURITY_OUTBOX_ENABLED=true` as a prerequisite for `AUTH_RISK_ENGINE_MODE=enforce`, but that check only verifies the flag and `AUTH_RISK_SIGNAL_SECRET`. Before promising external delivery, add and operate a publisher worker with retry/alerting, or document that the outbox is in-app-only.
- Production remains `AUTH_SECURITY_OUTBOX_ENABLED=false` until the limited scope above is accepted; staging may set it to `true` to populate in-app activity views.

## OTP Hash Key Activation and Rotation

The OTP storage hash is `hmac-sha256-v2:<keyId>:<hex>` over a binding that includes the code, user id, canonical phone identity, purpose, expiry, and a random per-session `contextId`. Legacy `hmac-sha256:<hex>`, `sha256:<salt>:<hex>`, and bcrypt formats are rejected outright, and there is no shared-secret fallback to `OTP_FLOW_SECRET` or `JWT_SECRET`. Deploying this format invalidates any in-flight OTP issued by older code; affected users must request a new code.

### Required configuration

| Key | Purpose | Notes |
|---|---|---|
| `OTP_HASH_SECRET` | Dedicated HMAC pepper | Required in production unless KMS mode is configured. Startup calls `assertOtpHashSecretIsolation` from both `server/index.js` and `server/workerProcess.js` and fails closed if missing. |
| `OTP_HASH_SECRET_VERSION` | Key id written into new hashes | Defaults to `v1` when unset. Changing it rotates the stored key id. |
| `OTP_HASH_PREVIOUS_SECRETS` | Comma-separated verification-only keys | Format `<keyId>:<secret>,...`; a bare secret gets a deterministic `legacy-otp-<8 hex>` id. The current key id must not be repeated and duplicate ids are rejected at startup. |
| `OTP_HASH_KMS_KEY_ID` | Optional AWS KMS HMAC key id/ARN | Takes precedence over the env pepper for new hashes. Requires `kms:GenerateMac` and `kms:VerifyMac` with `MacAlgorithm=HMAC_SHA_256`. KMS failures fail closed. |

All four keys are part of `DEFAULT_AWS_PARAMETER_KEYS` (`server/config/ssm-parameter-keys.cjs`) and the env examples. `runtimeConfig.primeAwsParameterStoreEnv` skips missing SSM parameters on boot, so adding the keys to the contract does not break startup before operators create them. Use `bun run security:prod-env-audit` to verify the production env contract without printing secret values.

### Rotation procedure (env pepper)

1. Generate a new secret and choose a new version id (for example `v2`).
2. Move the current `<version>:<secret>` into `OTP_HASH_PREVIOUS_SECRETS` and set `OTP_HASH_SECRET`/`OTP_HASH_SECRET_VERSION` to the new values. Keep older previous entries until their sessions expire.
3. Deploy so both API and worker processes load the same key set. New OTP sends use the new key id; existing sessions verify against the previous entry.
4. Keep the previous entry for at least the 10-minute maximum OTP TTL plus operational buffer (recommended: 24 hours for rollback safety), then remove it in a follow-up deploy.
5. Confirm the startup assertion passes and rotate through the normal reviewed change process. Never paste secret values into tickets, logs, or documentation.

### KMS mode and transition caveats

- Label written to new hashes is `kms-<first 16 hex of sha256(OTP_HASH_KMS_KEY_ID)>`. Verification only accepts the currently configured KMS key label; previous KMS key ids are not supported.
- Env pepper -> KMS: keep `OTP_HASH_SECRET` present for at least the 10-minute maximum TTL after switching so in-flight env-hashed sessions still verify. New sends switch to KMS immediately.
- KMS -> env or KMS key rotation: sessions hashed under the old KMS key id stop verifying as soon as the old key id is removed. Schedule the change during a low-traffic window or accept that affected users (within the 10-minute TTL) must request a fresh code.
- Do not populate `OTP_HASH_KMS_KEY_ID` until the key policy, IAM principal, and `GenerateMac`/`VerifyMac` permissions have been verified in the target account. This repository does not create or modify the KMS key.
