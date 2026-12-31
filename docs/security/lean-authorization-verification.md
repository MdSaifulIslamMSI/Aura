# Lean 4 authorization verification

Date: 2026-12-31  
Toolchain: `leanprover/lean4:v4.37.1`

This document describes the Lean 4 model, machine-checked theorems, and
differential conformance harness for Aura's server-side authentication and
authorization decision core, including the fixes for the seven findings from
the initial end-to-end review.

## Scope and honest boundary

**Verified in Lean:**

- The server authorization policy evaluator (`authorizationService.js`):
  role/permission resolution, wildcard permission matching, policy matching,
  universal fail-closed behavior for unmatched routes, privileged JIT approval
  grants, and the generated live policy table (113 entries).
- The resource authorization evaluators (`security/authorizationPolicy.js`
  and `security/resourceAuthorizationService.js`), including ownership,
  strict tenant checks, unowned-resource denial, explicit public-resource
  allowance, support redaction, unified admin override, inactive resources,
  and audit/redaction flags.
- The Auth Shield policy decision point (`authShield/policyDecisionPoint.js`)
  and relationship authorization (`authShield/relationshipAuthz.js`),
  including fail-closed denial for `identity_missing`.
- Sensitive-action assurance policy (`security/sensitiveActionPolicy.js` and
  `config/sensitiveActionPolicy.js`), including category policy, known
  category checks, recent-auth windows, WebAuthn credential eligibility,
  break-glass, fresh step-up, and the production fail-closed guard.

**Conformance-checked against the real JS:** the compiled Lean evaluator and
the live server JS modules are run on the same 3,507 deterministic vectors
(curated boundary cases plus seeded random combinations) and compared field by
field.

**Not proven by Lean:** JWT/session issuance and verification, password
hashing, Firebase Admin SDK behavior, Stripe webhook verification, LiveKit
token issuance, database state, network/middleware wiring, Socket.IO
authorization, rate limiting, secrets handling, or frontend route/UI guards.
The Auth Shield error mapper (`authShield/errors.js`, which translates an
`identity_missing` deny into HTTP 401 `AUTHENTICATION_REQUIRED`) is checked by
Jest, not modeled in Lean. The Lean proofs establish properties of the modeled
decision functions and the live policy data, and the differential harness pins
the model to the current JS implementations; neither replaces integration
tests, runtime security testing, or a full system proof.

## Findings fixed (2026-12-31)

1. **Unmatched routes / admin-gated non-admin routes.** `evaluateAuthorization`
   now denies every unmatched route (`AUTHZ_NO_POLICY_MATCH`, 403), with
   `no_policy_match_admin` under `/api/admin` and `no_policy_match` elsewhere.
   All 16 admin-gated routes outside `/api/admin` (orders, products, support,
   observability) have explicit policies in `ADMIN_GATED_NON_ADMIN_ROUTE_POLICIES`.
2. **Caller-supplied permissions.** `getUserPermissions` ignores
   `user.permissions`; permissions are derived only from server-owned role
   mappings.
3. **Unowned resources.** `verifyResourceAuthorization` denies unowned
   resources with `owner_missing` unless the resource is explicitly public
   (`isPublic === true` or normalized `visibility === 'public'`), which is
   allowed as `resource_public` without audit.
4. **Admin override / tenant consistency.** Both resource evaluators use
   unified `hasRole(actor, 'admin')` semantics (`isAdmin`, `role`, `roles`,
   `adminRoles`, normalized). `verifyResourceAuthorization` now requires both
   tenants to be present and equal when `requireTenantMatch` is set (default
   `true`; `requireObjectOwnership` passes `options.requireTenantMatch !== false`).
5. **Sensitive-action production guard.** `getCategoryPolicy` reports
   `knownCategory`; in production `evaluateSensitiveActionPolicy` denies when
   the category is unknown, `authenticated` is not required, or a fail-closed
   category has fewer than two required assurances
   (`policy_missing_required_assurance`).
6. **Auth Shield missing identity.** The PDP denies `identity_missing`
   instead of deferring to allow; `buildAuthShieldError` and
   `toSafeErrorBody` map it to 401 `AUTHENTICATION_REQUIRED` /
   `Authentication required.`
7. **Sensitive-action middleware test fixture.** The allow-path fixture now
   uses an admin-scoped, verified WebAuthn credential so the test exercises
   the intended assurance path.

## How to run

```sh
bun run security:authz:lean
```

The command:

1. Runs `bun scripts/security/lean-authz-generate-data.mjs --check` to confirm
   the generated Lean data modules match the live server policy modules.
2. Runs `lake build` in `verification/lean` (library + native JSONL evaluator).
3. Generates deterministic vectors, runs the Lean evaluator and live JS
   evaluators, and exits non-zero on any mismatch.

Requires Lean 4.37.1 (`elan` toolchain or `lean`/`lake` on `PATH`) and the
repository's server dependencies (`server/node_modules`).

To regenerate the policy data modules after changing server policy tables:

```sh
bun scripts/security/lean-authz-generate-data.mjs
```

## Layout

| Path | Purpose |
| --- | --- |
| `verification/lean/lean-toolchain` | Pins Lean 4.37.1 |
| `verification/lean/lakefile.toml` | Library `AuraAuthz` and executable `aura-authz-eval` |
| `verification/lean/AuraAuthz/StaticData.lean` | Generated `ROLE_PERMISSIONS` (5 roles) and `approvalRequiredFor` (6 permissions) |
| `verification/lean/AuraAuthz/PolicyData.lean` | Generated 113 `AUTHORIZATION_POLICY` entries in source order |
| `verification/lean/AuraAuthz/Basic.lean` | Normalization, permission/role matching, grants, policy resolution, `evaluateAuthorization` |
| `verification/lean/AuraAuthz/Theorems.lean` | Core authorization, route/admin-surface, JIT, and live-policy-data theorems |
| `verification/lean/AuraAuthz/Resource.lean` | Resource authorization and resource-service models + theorems |
| `verification/lean/AuraAuthz/AuthShield.lean` | PDP and relationship authorization models + theorems |
| `verification/lean/AuraAuthz/SensitiveAction.lean` | Sensitive-action policy model + theorems |
| `verification/lean/AuraAuthz.lean` | Library root importing all modules |
| `verification/lean/AuraAuthzEval.lean` | JSONL evaluator used by the differential harness |
| `scripts/security/lean-authz-generate-data.mjs` | Extracts live JS policy data into Lean; supports `--check` |
| `scripts/security/lean-authz-verify.mjs` | Build, drift-check, and differential conformance harness |

The model contains no `sorry`, `admit`, custom `axiom`, or `unsafe`
declarations. Finite policy-data checks use `native_decide`, which relies on
Lean's native evaluation axiom (`Lean.ofReduceBool`) in addition to Lean's
standard `propext`/`Classical.choice`/`Quot.sound`; structural theorems such
as `evaluateAuthorization_allowed_iff` depend only on the standard axioms.

## Modeled decision functions

### Central authorization (`Basic.lean`)

`evaluateAuthorization` mirrors `server/services/auth/authorizationService.js`:

- Explicit `policy` overrides policy lookup; otherwise the first matching
  policy in the supplied list (live table by default in JS) is resolved by
  normalized method and segment-wise route matching.
- Every unmatched route is denied fail-closed with 403
  `AUTHZ_NO_POLICY_MATCH`: reason `no_policy_match_admin` under `/api/admin`
  and `no_policy_match` elsewhere. All admin-gated routes—including the 16
  routes mounted outside `/api/admin/`—carry explicit policies.
- A matched policy checks role first, then permission, then JIT approval when
  enabled for an approval-gated permission.
- Permissions come only from role mappings (`ROLE_PERMISSIONS`); an explicit
  `user.permissions` field is ignored by `getUserPermissions`.
- Grants are active when status is `approved`/`active` (or `active === true`
  when status is empty), permission matches, and numeric expiry is in the
  future. `authSessionGrants` models JS `authSession.privilegedGrants` truthiness:
  `some []` blocks fallback to user grants; `none` falls back to user grants.

### Resource authorization (`Resource.lean`)

- `evaluateResourceAuthorization` mirrors `security/authorizationPolicy.js`:
  actor id required, resource required, required role, optional strict tenant
  match (both tenants must be non-empty and equal when required), owner allow,
  admin override via unified `hasRole(actor, 'admin')` semantics, and denial
  reasons.
- `verifyResourceAuthorization` mirrors `security/resourceAuthorizationService.js`:
  actor id, inactive resource (`deleted`, `disabled`, `state` values), role,
  strict tenant conflict (`requireTenantMatch` defaults to `true`; both
  tenants must be non-empty and equal), owner match, support redaction
  (allowed + `redacted` + audit), admin override via unified `hasRole`
  semantics, owner mismatch, explicit public-resource allow (`resource_public`),
  and unowned denial (`owner_missing`). `requireObjectOwnership` forwards
  `requireTenantMatch: options.requireTenantMatch !== false`.

### Auth Shield (`AuthShield.lean`)

- `pdpDecide` mirrors `authShield/policyDecisionPoint.js` branch order:
  `identity_missing` denial, `account_*` denial, high/critical unverified
  identity, tenant mismatch, replay/dpop/device guards, stale step-up,
  relationship denial, admin action requiring admin role, critical policy
  failure, critical risk, high-risk step-up, final allow. Reasons are
  normalized (empty removed, duplicates removed, order preserved).
- `relCan` mirrors `authShield/relationshipAuthz.js`: missing identity,
  resource-missing/authenticated-without-resource, tenant mismatch, support
  refund restriction, admin/security actions, auth actions, payment/refund
  resources, orders, listings, reviews/uploads, and fallback relations.

### Sensitive-action policy (`SensitiveAction.lean`)

`evaluateSensitiveActionPolicy` mirrors `security/sensitiveActionPolicy.js`:
disabled and rollback overrides, authentication, admin assurance, recent-auth
window, registered WebAuthn credential (including credential scope,
admin eligibility, and observed user verification), break-glass, fresh
WebAuthn step-up, the production fail-closed guard (unknown category, missing
`authenticated` assurance, or a fail-closed category with fewer than two
required assurances), and final allow with `resourceType` fallback.

## Machine-checked theorems

### Core authorization and live policy data

- `evaluateAuthorization_allowed_iff` — complete characterization of allowed
  decisions (explicit policy or a resolved matched policy; unmatched routes
  yield `False`).
- `evalPolicy_allowed_iff` — allowed iff role condition, permission condition,
  and JIT condition (not required or an active grant exists) hold.
- `evaluateAuthorization_noPolicy_denies` — every unmatched route is denied,
  whether or not it is under `/api/admin`.
- `evaluateAuthorization_noPolicy_admin_denies` /
  `evaluateAuthorization_noPolicy_nonAdmin_denies` — branch-specific unmatched
  deny theorems.
- `admin_surface_non_admin_denied` — **central result**: with the live policy
  table, any request whose normalized path is under `/api/admin` is denied for
  every actor without the `admin` role, regardless of method, path parameters,
  JIT grants, or explicit permission strings.
- `policyData_wellFormed`, `policyData_wellFormed_spec` — all 113 live policy
  entries have normalized non-empty method/path/permission/role/assurance,
  normalized permission text, and include `protect` middleware.
- `policyData_adminSurfaceRole` — policies that can match `/api/admin` have
  role `admin`.
- `policyData_adminRoleHasAdminMiddleware` — every `admin`-role policy carries
  the `admin` middleware, covering the admin-gated routes outside `/api/admin`.
- `policyData_uniqueShapes` — no duplicate `(method, route shape)` entries.
- `policyData_adminSatisfied` / `policyData_userSatisfied` /
  `policyData_regularUserDeniedAdminPolicies` — canonical admin satisfies all
  admin policies; canonical regular user satisfies all user policies and no
  admin policy.
- `evalPolicy_jitRequired_without_grant_denies` /
  `evalPolicy_jitRequired_with_grant_allows` — JIT approval gating.

### Resource authorization

- `evaluateResourceAuthorization_allowed_iff` and
  `verifyResourceAuthorization_allowed_iff` — complete allowed-decision
  characterizations for both evaluators (including unified admin override and
  explicit public-resource allowance).
- Denial theorems for missing actor, missing/inactive resource, missing role,
  strict tenant mismatch, and non-owner/non-admin denial
  (`evaluateResourceAuthorization_non_owner_non_admin_denied`).
- `verifyResourceAuthorization_unowned_denies` — unowned resources without an
  explicit public marker are denied with `owner_missing`.
- `verifyResourceAuthorization_public_allowed` — explicitly public unowned
  resources are allowed as `resource_public` with `auditRequired = false`.
- `verifyResourceAuthorization_support_redacted_audit` — support-redacted
  access is allowed, redacted, and audit-required.
- `verifyResourceAuthorization_admin_override_audit` — admin override is
  allowed and audit-required.

### Auth Shield

- `pdp_identity_missing_denies` — missing identity yields `deny` with reason
  `identity_missing` (replaces the previous deferred-to-auth allow theorem).
- `pdp_account_blocked_denies`, `pdp_tenant_mismatch_denies`,
  `pdp_replay_detected_denies`, `pdp_dpop_denied_denies`,
  `pdp_step_up_required`, `pdp_admin_action_requires_admin`,
  `pdp_policy_failure_critical_denies` — branch-level PDP guarantees.
- `relCan_identity_missing_denies`, `relCan_tenant_mismatch_denies`,
  `relCan_support_cannot_refund`, `relCan_admin_action_requires_admin`,
  `relCan_payment_requires_buyer_or_admin` — relationship authorization
  guarantees.

### Sensitive actions

- `sensitiveCategoryPolicy_authenticated_mem`,
  `sensitiveRequired_contains_authenticated`, `sensitiveRequired_nonempty` —
  every category policy requires `authenticated`.
- Branch theorems for disabled, rollback, authentication required, admin
  assurance, recent auth, WebAuthn registration, break-glass, fresh step-up,
  production-guard denial, and final allow.
- `sensitivePolicy_production_guard_denies` — when the production guard fires
  (with earlier guards not firing), the decision is denied with reason
  `policy_missing_required_assurance`.
- `sensitiveProductionGuard_unknown_category` — an unknown category in
  production always triggers the production guard. (In the current category
  matrix the guard is reachable through unknown categories; the missing
  `authenticated` and fail-closed `< 2` clauses are defense-in-depth for
  future matrix changes.)
- `sensitivePolicy_allowed_implies_authentication`,
  `sensitivePolicy_allowed_implies_admin`,
  `sensitivePolicy_allowed_implies_recent_auth`,
  `sensitivePolicy_allowed_implies_webauthn_registered_or_break_glass`,
  `sensitivePolicy_allowed_implies_fresh_webauthn_step_up` — allowed decisions
  (when the policy is enabled and not in rollback) imply the corresponding
  assurance conditions.

## Differential conformance

`bun run security:authz:lean` runs 3,507 vectors:

| Evaluator | Vectors |
| --- | ---: |
| `evaluateAuthorization` | 1,270 |
| `evaluateResourceAuthorization` | 291 |
| `verifyResourceAuthorization` | 315 |
| `pdpDecide` | 420 |
| `relationshipCan` | 400 |
| `evaluateSensitiveActionPolicy` | 811 |

Coverage includes all 113 live policies against representative actors
(including caller-supplied permissions that must be ignored), JIT
grants/status/expiry/fallback cases, route normalization and admin/non-admin
unmatched paths (all denied), permission wildcard grids, role alias grids,
resource tenant/owner/admin/support/public/unowned branches with
`requireTenantMatch` on and off, admin override through `isAdmin`, `role`,
`roles`, and `adminRoles`, PDP guard and reason-normalization branches
(including `identity_missing` deny), relationship action/resource-type
branches, and sensitive-action category/config/WebAuthn/break-glass/recent-auth
combinations including unknown categories in production, plus seeded
randomized vectors. `Date.now` is stubbed in JS for deterministic time checks.
On the last run all 3,507 outputs matched exactly; `lake build` completed with
no warnings.

## Assumptions and trust-boundary notes

- **Numeric grant expiry only.** The Lean model represents `Grant.expiresAt`
  as a non-negative numeric epoch and applies the JS `> 10_000_000_000`
  milliseconds threshold. JS also accepts alternate keys (`expires_at`,
  `expiry`, `expires`) and ISO date strings; those forms are not modeled.
- **Grant arrays only.** JS `normalizeGrantList` also accepts object-map
  grants; Lean and the harness model arrays only.
- **Runtime configuration is explicit.** `getPrivilegedAccessPolicy()` is
  environment-driven; the model and harness pass `jitAccessEnabled` and
  `approvalRequiredFor` explicitly. Sensitive-action config is likewise passed
  explicitly rather than resolved from env.
- **Time is explicit.** Grant and sensitive-action time checks use explicit
  `now` values; the JS harness stubs `Date.now()` for the sensitive-action
  checks that read it directly.
- **Role data is the authority; caller permissions are ignored.**
  `getUserPermissions` derives permissions solely from `ROLE_PERMISSIONS`
  role mappings. An untrusted caller cannot escalate by adding
  `user.permissions`. Actor role/admin-role fields themselves come from
  server-side identity resolution, which is outside the model.
- **Unified resource admin override.** Both resource evaluators treat
  `isAdmin === true` or any trimmed/lowercased `admin` entry in `role`,
  `roles`, or `adminRoles` as admin. Higher-level role aliases (for example
  `super_admin` or `security_admin`) are expanded by `authorizationService`
  role mapping; resource `hasRole` does not itself expand those aliases.
- **Strict tenant semantics.** `verifyResourceAuthorization` requires both
  actor and resource tenant IDs to be non-empty and equal when
  `requireTenantMatch` is true (the default; `requireObjectOwnership` opts out
  only when `options.requireTenantMatch === false`).
  `evaluateResourceAuthorization(requireTenantMatch=true)` likewise requires
  both non-empty and equal.
- **Unmatched routes fail closed.** Both `/api/admin` and non-admin paths are
  denied when no policy matches. Public routes do not invoke the admin
  middleware/PDP and remain outside this model; middleware wiring is not
  proven by Lean.
- **Auth Shield 401 mapping is outside Lean.** The Lean PDP theorem proves the
  deny decision and reason; the translation to HTTP 401
  `AUTHENTICATION_REQUIRED` in `authShield/errors.js` is verified by Jest.
- **Policy `assurance`/`middleware` metadata** is carried in the model and
  data checks but is not an enforcement branch inside `evaluateAuthorization`;
  assurance enforcement happens in other middleware layers outside this model.
