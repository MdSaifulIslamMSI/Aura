# Documentation

Status: active
Owner: platform
Last reviewed: 2026-12-29
Review cadence: 90d

This directory holds Aura Marketplace architecture, security, operations, deployment, and runbook documentation. Point-in-time reports and retired deployment lanes are retained for context, but they are not current operational authority.

## Current Production Status

- **Production activation remains NO-GO** while the CloudFront default hostname still accepts legacy TLS 1.0/1.1. See [risk register R-028](./security/risk-register.md) and [TLS edge readiness](./security/pqc-tls-edge-readiness.md).
- The live production admin recovery-grant browser drill passed on **2026-12-28**, and cleanup was verified. See [admin security recovery V2](./security/admin-security-recovery-v2.md).

## Documentation Metadata Contract

Active operational documents declare a four-field block immediately after the title:

```text
Status: active
Owner: security
Last reviewed: 2026-12-29
Review cadence: 90d
```

| Field | Meaning |
|---|---|
| `Status` | `active`, `needs-review`, `historical`, or `retired`. |
| `Owner` | Team accountable for keeping the document true. |
| `Last reviewed` | UTC date the content was checked against the current repository or live state. |
| `Review cadence` | `30d`, `90d`, `180d`, `365d`, or `none` for historical/retired snapshots. |

Rules:

- `active` documents must include all four fields and must be reviewed before the cadence elapses.
- `needs-review` documents are retained but flagged as overdue; verify their claims before relying on them operationally.
- `historical` documents are dated snapshots and are not maintained as current guidance.
- `retired` documents must keep a clear `RETIRED` banner and are retained only for migration or rollback context.
- Legacy documents without metadata are unclassified. Do not mark a document `active` unless it has actually been reviewed; add metadata when touching a runbook, control, deployment guide, or architecture doc.
- The legacy `Last updated:` line does not satisfy this contract.

## Critical Active Documents

These documents are checked by `npm run docs:check` and must stay within their review cadence.

| Document | Owner | Last reviewed | Cadence |
|---|---|---|---|
| [Documentation Index](./README.md) | platform | 2026-12-29 | 90d |
| [Security Policy](../SECURITY.md) | security | 2026-12-29 | 180d |
| [Security Risk Register](./security/risk-register.md) | security | 2026-12-29 | 90d |
| [Threat Model](./security/threat-model.md) | security | 2026-12-28 | 180d |
| [Admin Security Recovery V2](./security/admin-security-recovery-v2.md) | security | 2026-12-29 | 90d |
| [TLS Edge Readiness](./security/pqc-tls-edge-readiness.md) | security | 2026-12-29 | 90d |
| [PQC Production Runbook](./security/pqc-production-runbook.md) | security | 2026-12-29 | 180d |
| [Passkey Authentication](./security/passkey-authentication.md) | security | 2026-12-27 | 180d |
| [Authenticated DAST Runbook](./security/authenticated-dast-local-runbook.md) | security | 2026-10-11 | 180d |
| [Nuclei Scan Policy](./security/nuclei-policy.md) | security | 2026-10-11 | 180d |
| [Disaster Recovery Runbook](./security/disaster-recovery-runbook.md) | platform | 2026-12-29 | 180d |
| [AWS Frontend Deployment](./aws-frontend-deployment.md) | platform | 2026-12-29 | 180d |
| [AWS Backend Deployment](./aws-backend-deployment.md) | platform | 2026-12-29 | 180d |
| [Emergency Controls](./emergency-controls.md) | platform | 2026-12-29 | 180d |

## Reviewed Security Documents

These security documents were reviewed against the repository and production example contract on 2026-12-29.

| Document | Owner | Last reviewed | Cadence |
|---|---|---|---|
| [Control Gap Tracker](./security/control-gap-tracker.md) | security | 2026-12-29 | 180d |
| [Security Inventory](./security/security-inventory.md) | security | 2026-12-29 | 180d |
| [Data Flow Map](./security/data-flow-map.md) | security | 2026-12-29 | 180d |
| [Security Incident Response](./security/incident-response.md) | security | 2026-12-29 | 180d |
| [Admin Step-Up MFA](./security/admin-step-up-mfa.md) | security | 2026-12-29 | 180d |
| [MFA Recovery Runbook](./security/mfa-recovery-runbook.md) | security | 2026-12-29 | 180d |
| [TOTP Authenticator](./security/totp-authenticator.md) | security | 2026-12-29 | 180d |
| [Aura Way MFA](./security/aura-way-mfa.md) | security | 2026-12-29 | 180d |
| [Aura Way MFA Implementation](./security/aura-way-mfa-implementation.md) | security | 2026-12-29 | 180d |
| [Aura MFA Staging Rollout Verification](./security/aura-mfa-staging-rollout-verification.md) | security | 2026-12-29 | 180d |
| [Negative Test Design Plan](./security/negative-test-design-plan.md) | security | 2026-12-29 | 180d |

## Overdue Review Queue

These documents are explicitly marked `needs-review` with a top-of-file warning. Review them against current code and production evidence before returning them to `active`.

| Document | Owner | Last reviewed |
|---|---|---|
| [Access Review](./security/access-review.md) | security | 2026-12-29 |

## Historical and Retired Documents

- **Historical snapshot:** [Admin security recovery V2 staging preflight](./security/admin-security-staging-preflight-2026-07-22.md) — records staging state on 2026-07-23; superseded by current recovery evidence.
- **Retired storefront lanes:** [Railway](./railway-frontend-deployment.md), [Render](./render-frontend-deployment.md), [Cloudflare Pages](./cloudflare-pages-frontend-deployment.md), and [GitHub Pages](./github-pages-frontend-deployment.md) — retained for historical context only; AWS S3/CloudFront is the single authoritative production storefront lane.

## Verification

```sh
npm run docs:check
npm run test:docs
```

`npm run docs:check` verifies:

- all relative links and local images in tracked documentation,
- no machine-specific absolute paths (Windows user directories, Unix home directories, or local `file:` URLs),
- critical documents have complete metadata and remain `active` within cadence,
- metadata fields are valid, active documents are not overdue, and retired/historical markers are present where registered.

The check runs in the `quality.yml` repo-hygiene job on pull requests, pushes to `main`, and the weekly schedule.

## Review Cadence

- **Every 90 days:** review the [documentation index](./README.md), [risk register](./security/risk-register.md), [admin recovery runbook](./security/admin-security-recovery-v2.md), and [TLS/PQC readiness](./security/pqc-tls-edge-readiness.md).
- **Every 180 days:** review the [security policy](../SECURITY.md), [threat model](./security/threat-model.md), [PQC production runbook](./security/pqc-production-runbook.md), [passkey authentication](./security/passkey-authentication.md), scan runbooks, [disaster recovery runbook](./security/disaster-recovery-runbook.md), AWS deployment guides, and [emergency controls](./emergency-controls.md).
- **Before production activation:** refresh the go/no-go evidence and confirm the production status block at the top of this page.
- **When editing a document:** either keep its existing metadata truthful or update `Last reviewed` after checking the claims against the repository or live state.
