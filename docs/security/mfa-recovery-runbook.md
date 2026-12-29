# MFA Recovery Runbook

Status: active
Owner: security
Last reviewed: 2026-12-29
Review cadence: 180d

Production enforces MFA and admin MFA through the environment contract (`MFA_ENABLED=true`, `MFA_REQUIRED_FOR_ADMINS=true`, `AUTH_REQUIRE_MFA_FOR_ADMIN=true`, `AUTH_LOCKOUT_MODE=enforce`; deploy/rollback scripts and production compose files also force these flags). Do not treat MFA as optional during recovery.

## User Self-Service

1. User signs in with the primary provider.
2. If MFA is required and the primary factor is unavailable, user selects recovery code on the MFA challenge.
3. Server verifies and consumes the single-use recovery code, consumes the MFA challenge, rotates the browser session, and returns the authenticated session only after both succeed.
4. User regenerates backup codes from Security Center/Profile Settings after the required fresh-MFA checkpoint enforced by the sensitive-action policy. Regeneration requires an enrolled passkey or TOTP factor and returns new codes once.

Recovery codes are stored only as HMAC digests; plaintext codes are shown once at generation. Each code is single-use.

## Support Handling

- Confirm the account identity through existing support policy before advising on MFA.
- Never ask for a passkey private key, authenticator secret, TOTP code, or unused recovery code.
- If the user has no usable factor, escalate to account recovery policy. Do not bypass MFA from the database, edit user records ad hoc, or ask an operator to disable MFA.
- If recovery codes appear exhausted, ask the user to use another enrolled factor (passkey or TOTP), then regenerate codes from the security center.
- For a locked-out admin, follow [Admin Security Recovery V2](./admin-security-recovery-v2.md). Recovery grants are single-use, offline-issued, and authorize only one passkey enrollment ceremony; they never authorize an admin route.

## Incident Indicators

- `mfa.recovery.used` with `outcome=failure` and `reason=invalid` records a failed recovery-code attempt after a valid challenge was inspected. Invalid or expired challenges fail before this event is emitted.
- `mfa.recovery.used` with `outcome=success` is recorded only after the recovery code and MFA challenge are consumed and the session is persisted; it includes the remaining `activeCount`.
- `mfa.recovery.generated` records recovery-code regeneration.
- Review repeated failures from one account or IP, a recovery-code login from a new location shortly after a password reset, and unexplained drops in active recovery-code count.
- Review `mfa.policy.blocked` and `mfa.step_up.required` events for step-up failures or missing-factor conditions.
- Telemetry is emitted through auth security telemetry/outbox. `security/detections/security-alert-rules.yml` has no dedicated `mfa.recovery.used` alert rule in the current repository, so review these events through log/telemetry queries until alert coverage is added and delivery is proven (R-008).

## Safe Remediation

- Do not set `MFA_ENABLED=false` in production. Production boot refuses disabled admin MFA/lockout configurations, and the deploy/rollback scripts and production compose files force MFA, TOTP, passkey, admin-MFA-required, and lockout-enforce values on. An ad hoc flag flip would also conflict with the validated production contract.
- In isolated/local environments only, flags may be toggled for disposable test stacks; code defaults leave MFA off there.
- Prefer factor rotation and re-enrollment over account-level MFA deletion.
- For an admin with no usable factor, use the single-use Admin Security Recovery V2 grant flow and fresh primary sign-in; revoke sessions after recovery and verify cleanup.
- Preserve audit logs, auth security outbox records, and consumed-code records for incident review.
