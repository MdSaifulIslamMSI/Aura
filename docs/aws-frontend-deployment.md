# AWS Frontend Deployment

> **Path status:** this page documents the standalone low-spend S3 website path.
> The canonical production AWS lane is S3 behind CloudFront, managed by
> [`deploy-frontend-aws.yml`](../.github/workflows/deploy-frontend-aws.yml) and
> [`bootstrap-frontend-cloudfront.ps1`](../infra/aws/bootstrap-frontend-cloudfront.ps1).
> CloudFront proxies `/api`, `/health`, `/socket.io`, and `/uploads`; the plain
> S3 website path does not. That distribution is also the shared backend edge.
> [`deploy-netlify.yml`](../.github/workflows/deploy-netlify.yml) is preview-only
> and never mutates production.

This path hosts the Vite frontend as a static S3 website. It is intentionally low spend: no EC2, no Amplify app, no CloudFront distribution, and no Route 53 zone by default.

## What It Creates

- One S3 bucket named `aura-frontend-<account-id>-<region>` unless `-BucketName` is passed.
- S3 static website hosting with `index.html` as both the index and SPA fallback error document.
- Public read access for built static objects only.
- Server-side encryption, bucket owner enforced object ownership, lifecycle cleanup for incomplete uploads, and cost tags.
- Optional AWS Budget email alerts when `-BudgetEmail` is provided.

## Bootstrap

Run this once from the repository root:

```powershell
npm run aws:frontend:bootstrap -- -BudgetEmail you@example.com
```

Then create the GitHub OIDC deploy role:

```powershell
npm run aws:frontend:oidc
```

Add the printed values to GitHub repository variables:

```text
AWS_REGION=ap-south-1
AWS_FRONTEND_BUCKET=aura-frontend-<account-id>-ap-south-1
AWS_FRONTEND_DEPLOY_ROLE_ARN=arn:aws:iam::<account-id>:role/aura-github-actions-frontend-deploy
```

Production workflows require these AWS variables explicitly; checked-in account, bucket, distribution, and role fallbacks are not used for release deploys.

## Deploy Locally

The deploy script builds the same multi-host frontend bundle used by CI. Netlify and Vercel use their same-origin proxy rewrites for `/api`, `/health`, `/uploads`, and `/socket.io`; S3 website hosting cannot proxy those paths, so the same bundle resolves the configured hosted backend directly when it is running from the S3 website URL.

```powershell
npm run aws:frontend:deploy
```

Use `-BackendOrigin` to point the release at a durable HTTPS backend edge:

```powershell
npm run aws:frontend:deploy -- -BackendOrigin https://api.example.com
```

## GitHub Actions

The single authoritative production storefront workflow is [`deploy-frontend-aws.yml`](../.github/workflows/deploy-frontend-aws.yml). It builds `app/dist` once, captures a manifest-backed rollback snapshot under `_aura-rollback/<sha>/`, publishes that artifact to the S3 origin bucket behind CloudFront, invalidates the distribution, and verifies the app shell is served. It runs from the production command center (`frontend-aws`, with `frontend-multihost` and `storefront` kept as aliases) and from confirmed main-push dispatches.

The former six-host production topology is retired. `deploy-netlify.yml` now only builds ephemeral Netlify/Vercel previews, and the Netlify, Vercel-storefront, Render, Cloudflare Pages, and GitHub Pages production deploy/rollback workflows and hook scripts have been removed. `rollback-frontend-aws.yml` is the only frontend production rollback workflow.

## Security headers and CSP

The CloudFront distribution serves the canonical frontend security headers from
[`app/config/vercelRoutingContract.mjs`](../app/config/vercelRoutingContract.mjs).
[`scripts/aws/render-cloudfront-security-config.mjs`](../scripts/aws/render-cloudfront-security-config.mjs)
renders that contract into the two CloudFront pieces the bootstrap converges:

- A custom response headers policy (`aura-frontend-response-headers`) for
  `Strict-Transport-Security`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
  `X-Content-Type-Options: nosniff`, `Cross-Origin-Opener-Policy`,
  `Cross-Origin-Resource-Policy`, and `Permissions-Policy`. It also strips
  `x-amz-server-side-encryption` and `x-amz-version-id` from static responses.
- A `viewer-response` CloudFront Function (`aura-frontend-security-headers`) on the
  default cache behavior that injects the full `Content-Security-Policy`.

The CSP is not stored in the response headers policy because CloudFront caps
`ResponseHeadersPolicy.ContentSecurityPolicy` at 1,783 characters; the canonical
policy is over 3,000 characters because `form-action` and `connect-src` enumerate
the exact desktop-auth loopback ports. CloudFront rejects the longer value with
`TooLongCSPInResponseHeadersPolicy`.

Re-run `infra/aws/bootstrap-frontend-cloudfront.ps1 -BackendOrigin <origin>` after
changing the canonical security headers or CSP so it regenerates the function code
and policy config and updates the distribution. `npm run security:csp-drift`, the
production smoke test, and the blocking served-header contract check fail if the
live edge omits, shortens, or drifts from the canonical CSP.

## Backend CORS

The backend no longer ships a hardcoded hosted-origin allowlist (`server/config/corsFlags.js`
resolves production origins exclusively from env), so every production storefront lane must be
present in the backend runtime config. `infra/aws/bootstrap-instance-user-data.sh` seeds
`/opt/aura/shared/base.env` with the full lane list under `CORS_ORIGIN`; keep it in sync when
adding a lane:

```text
CORS_ORIGIN=https://aurapilot.vercel.app,https://aurapilot.netlify.app,https://dip82eloip5zb.cloudfront.net,https://aura-storefront.onrender.com,https://aurapilot.aws.app,https://aura-storefront.pages.dev,https://mdsaifulislammsi.github.io,https://aura-mdsaifulislammsiss-projects.vercel.app
```

Existing instances do not re-run bootstrap: update `/opt/aura/shared/base.env` on the host and
restart the stack (or fold the update into the next `deploy-release.sh` run) **before** deploying
a backend built from this change, otherwise direct-call lanes lose CORS. If the resolved
allowlist would be empty, `assertProductionCorsConfig()` fails the boot instead of silently
breaking origins.

Additional per-lane variables (`AWS_FRONTEND_URL`, `NETLIFY_FRONTEND_URL`,
`VERCEL_FRONTEND_URL`) are still collected by `corsFlags.js` and can extend the allowlist without
touching `CORS_ORIGIN`:

```text
AWS_FRONTEND_URL=http://aura-frontend-<account-id>-ap-south-1.s3-website.ap-south-1.amazonaws.com
```

If you manage backend config through Parameter Store, add that value to `server/.env.aws-secrets` and run:

```powershell
npm run aws:ssm:sync
```

## Cost Notes

S3 website hosting has no always-on compute cost. The main spend drivers are stored data, requests, and outbound transfer. The bootstrap script keeps versioning suspended and sets incomplete multipart upload cleanup. For HTTPS or a custom domain, add CloudFront and ACM later as a deliberate upgrade rather than the default.
