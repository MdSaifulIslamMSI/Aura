# Admin Step-Up MFA

Status: active
Owner: security
Last reviewed: 2026-12-29
Review cadence: 180d

Admin and privileged routes keep their existing sensitive-action policy and layer fresh MFA on top when `MFA_ENABLED=true`. In the production contract `MFA_ENABLED=true`, `MFA_REQUIRED_FOR_ADMINS=true`, and `AUTH_REQUIRE_MFA_FOR_ADMIN=true`; production boot refuses `AUTH_REQUIRE_MFA_FOR_ADMIN=false` and refuses `MFA_REQUIRED_FOR_ADMINS=false` while admin MFA is required. Deploy and rollback scripts plus the production compose files also force these values on.

## Protected Actions

`server/middleware/sensitiveActionMiddleware.js` evaluates `server/config/sensitiveActionPolicy.js` and then calls `enforceFreshMfa` from `server/middleware/requireFreshMfa.js`. `requireFreshMfa` delegates to `evaluateAction` in `server/services/mfaPolicyService.js`.

Fresh MFA applies wherever the action policy requires it, including:

- Auth factor changes: TOTP setup/verify/disable, passkey register/remove, and recovery-code regeneration.
- Account recovery and password/email recovery changes.
- Admin user state changes, admin payments/refunds, and admin security/ops/status configuration changes.
- Payment refunds, payouts, and saved payment-method changes.
- Account privacy export, deactivation, deletion request, and cancellation routes (explicit `requireFreshMfa`, in addition to the privacy lifecycle gate).

Uploads, order status changes, and AI actions are also classified by the sensitive-action policy and receive a step-up challenge when policy requires fresh MFA.

## Freshness And Errors

- `MFA_FRESH_WINDOW_SECONDS` controls how long a recent MFA proof remains fresh for sensitive actions. Default: 900 seconds (allowed range 60 to 86400).
- `MFA_CHALLENGE_TTL_SECONDS` controls challenge lifetime. Default: 300 seconds (allowed range 60 to 3600).
- If fresh MFA is missing, the server records `mfa.step_up.required`, creates a one-time challenge, and returns HTTP 403 with `code=FRESH_MFA_REQUIRED`, `requiresStepUpMfa=true`, `mfaChallenge`, and `mfaPolicy`.
- If the user has no allowed factor for the action, the server records `mfa.policy.blocked` and returns HTTP 403 `code=MFA_METHOD_REQUIRED` without issuing a challenge or bypassing the action.

Allowed methods come from `mfaPolicyService` and depend on the actor role, action policy, and enrolled factors (passkey, TOTP, recovery code, plus provider factors where configured).

## Operator Flow

1. Client attempts a protected action with an authenticated browser session.
2. Server evaluates the sensitive-action policy and fresh-MFA requirement.
3. If fresh MFA is missing, server returns `requiresStepUpMfa=true` and an `mfaChallenge`.
4. Client verifies an allowed factor through the MFA endpoints (for example `/api/auth/mfa/totp/verify-login`, `/api/auth/mfa/passkey/login/verify`, or `/api/auth/mfa/recovery/verify`); `/api/auth/mfa/step-up` can also create a manual step-up challenge.
5. On valid proof, the server consumes the challenge, refreshes session MFA/step-up assurance metadata, and the client retries the action within the freshness window.

## Rollback

Do not use `MFA_ENABLED=false` as a production rollback. The production example contract, deploy/rollback scripts (`infra/aws/deploy-release.sh`, `infra/aws/rollback-backend.sh`), and production compose files force MFA, TOTP, passkey, admin-MFA-required, and lockout-enforce values on; production boot also refuses `AUTH_REQUIRE_MFA_FOR_ADMIN=false`, `MFA_REQUIRED_FOR_ADMINS=false` while admin MFA is required, and disabled lockout.

For isolated/local environments, MFA code defaults are off so disposable stacks can run without MFA. For production incidents:

- Preserve stored MFA metadata; do not delete TOTP secrets, passkeys, or recovery-code state.
- Use [Admin Security Recovery V2](./admin-security-recovery-v2.md) for admin lockout. Its single-use grant permits one passkey enrollment ceremony and never authorizes an admin route.
- Treat any factor-specific production change as an approved incident/config change with an incident commander and change record, not an ad hoc flag flip or direct database edit.
