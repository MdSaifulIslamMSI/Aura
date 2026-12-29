# Access Review

Status: needs-review
Owner: security
Last reviewed: 2026-12-29
Review cadence: 180d

> **Review incomplete.** Repository-verifiable configuration was refreshed on 2026-12-29, but external access exports, cloud/database role inventories, secret-rotation records, and owner approval are still missing. Keep this document `needs-review` until those items are attached and the review is signed off.

Run monthly and before major production security releases.

## Scope

- GitHub repository admins, maintainers, deploy keys, and GitHub Actions secrets.
- Cloud provider users, roles, service accounts, and break-glass access.
- Database users and backup readers.
- Object storage readers/writers and CDN origin credentials.
- Payment, email, SMS, AI, observability, and support provider accounts.
- Admin users inside the Aura application.

## Repository-Verified Evidence (2026-12-29)

- **GitHub `main` protection (queried via API):** nine required status checks (`Quality, tests, and coverage`, `javascript-typescript`, `security`, `build-and-smoke`, `Secret Scan`, `SAST`, `Trivy Filesystem Scan`, `Dependency Scan`, `Focused Security Tests`), stale reviews dismissed, and force pushes and branch deletion blocked.
- **Remaining branch-protection gaps:** zero required approving reviews, code-owner review disabled, admin enforcement off, and strict status checks off. `.github/CODEOWNERS` exists and assigns security and automation paths to the repository owner, but GitHub does not require code-owner approval.
- **Deployment environments:** environments returned by the GitHub API report no protection rules or deployment branch policy.
- **Admin MFA contract:** the production example contract requires `MFA_ENABLED=true`, `AUTH_REQUIRE_MFA_FOR_ADMIN=true`, and `MFA_REQUIRED_FOR_ADMINS=true`. Production boot refuses `AUTH_REQUIRE_MFA_FOR_ADMIN=false` and refuses `MFA_REQUIRED_FOR_ADMINS=false` while admin MFA is required. Deploy and rollback scripts also force these flags on. This proves contract intent, not the live admin roster or each admin's enrolled factor.
- **Admin recovery path:** Admin Security Recovery V2 uses a single-use, offline-issued grant that can authorize one passkey enrollment ceremony but never an admin route. The live production browser drill passed on 2026-12-28 and cleanup was verified; see [Admin Security Recovery V2](./admin-security-recovery-v2.md).
- **Production status:** production activation remains NO-GO solely because the CloudFront default hostname accepts legacy TLS 1.0/1.1; see [TLS edge readiness](./pqc-tls-edge-readiness.md) and [risk register R-028](./risk-register.md).

## Review Checklist

| Control | Evidence | Status |
|---|---|---|
| Leavers removed from GitHub/cloud/providers | Access export | Pending |
| Admin users have MFA | Provider/app evidence; production admin MFA contract verified, live roster proof missing | Partial |
| Break-glass account disabled by default | Config/audit entry; Admin Security Recovery V2 contract verified, cloud break-glass inventory missing | Partial |
| CI secrets scoped to least privilege | Secret inventory; SSM key manifest exists, external secret access review missing | Partial |
| Production deploy rights limited | Branch protection and environment rules; nine required checks and blocked force-push/deletion verified, but review, code-owner, and environment protections are incomplete | Partial |
| Database users least privilege | DB role export | Pending |
| Backup access restricted | IAM/storage policy | Pending |
| Service keys rotated per calendar | Rotation log | Pending |

## Required To Close

- Attach GitHub organization/outside-collaborator, cloud IAM, database role, storage, and provider account access exports.
- Attach secret inventory and rotation records.
- Confirm leaver removal, break-glass disablement, and backup access with dated evidence.
- Record reviewer, date, exceptions, follow-up tickets, and next review date below.

## Approval

- Reviewer:
- Date:
- Exceptions:
- Follow-up tickets:
- Next review date:
