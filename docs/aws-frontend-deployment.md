# AWS Frontend Deployment

Status: active
Owner: platform
Last reviewed: 2026-12-29
Review cadence: 180d

AWS S3 behind CloudFront is the single authoritative production storefront lane,
managed by [`deploy-frontend-aws.yml`](../.github/workflows/deploy-frontend-aws.yml),
[`rollback-frontend-aws.yml`](../.github/workflows/rollback-frontend-aws.yml), and
[`bootstrap-frontend-cloudfront.ps1`](../infra/aws/bootstrap-frontend-cloudfront.ps1).
CloudFront proxies `/api`, `/health`, `/socket.io`, and `/uploads` to the backend
edge, so the storefront is served at `https://dip82eloip5zb.cloudfront.net` with
no separate proxy lane. [`deploy-netlify.yml`](../.github/workflows/deploy-netlify.yml)
is preview-only and never mutates production.

## What It Creates

- One private S3 origin bucket named `aura-frontend-<account-id>-<region>` unless
  `-BucketName` is passed, reached through CloudFront origin access control.
- One CloudFront distribution that also serves as the shared backend edge.
- A viewer-request function (`aura-frontend-spa-rewrite`) that rewrites
  extensionless routes such as `/assistant` to `/index.html`.
- A viewer-response function (`aura-frontend-security-headers`) that injects the
  canonical `Content-Security-Policy`, paired with a response headers policy
  (`aura-frontend-response-headers`) for the remaining security headers.
- Runtime cache behaviors for `/api`, `/api/*`, `/socket.io`, `/socket.io/*`,
  `/health`, `/health/*`, and `/uploads/*` forwarding to the configured backend
  origin.

## Bootstrap

Run this once from the repository root to create or converge the S3 bucket and
CloudFront distribution:

```powershell
npm run aws:frontend:bootstrap -- -BudgetEmail you@example.com
powershell -ExecutionPolicy Bypass -File .\infra\aws\bootstrap-frontend-cloudfront.ps1 -BackendOrigin https://<backend-origin>
```

Then create the GitHub OIDC deploy role:

```powershell
npm run aws:frontend:oidc
```

Add the printed values to GitHub repository variables:

```text
AWS_REGION=ap-south-1
AWS_FRONTEND_BUCKET=aura-frontend-<account-id>-ap-south-1
AWS_FRONTEND_DISTRIBUTION_ID=<cloudfront-distribution-id>
AWS_FRONTEND_PUBLIC_URL=https://<cloudfront-domain>
AWS_FRONTEND_DEPLOY_ROLE_ARN=arn:aws:iam::<account-id>:role/aura-github-actions-frontend-deploy
```

Production workflows require these AWS variables explicitly; checked-in account,
bucket, distribution, and role fallbacks are not used for release deploys.

## Deploy Locally

The deploy script builds `app/dist` with the configured backend origin and
publishes it to the CloudFront S3 origin. It is for local verification; route
production changes through `deploy-frontend-aws.yml`.

```powershell
npm run aws:frontend:deploy
```

Use `-BackendOrigin` to point a local release at a durable HTTPS backend edge:

```powershell
npm run aws:frontend:deploy -- -BackendOrigin https://api.example.com
```

## GitHub Actions

[`deploy-frontend-aws.yml`](../.github/workflows/deploy-frontend-aws.yml) builds
`app/dist` once, captures a manifest-backed rollback snapshot under
`_aura-rollback/<sha>/`, publishes that artifact to the S3 origin bucket behind
CloudFront, invalidates the distribution, and verifies the app shell is served.
It runs from the production command center (`frontend-aws`, with
`frontend-multihost` and `storefront` kept as aliases) and from confirmed
main-push dispatches.

The former multi-host production topology is retired. Netlify and Vercel
previews are built by `deploy-netlify.yml` and never promoted. The Netlify,
Vercel-storefront, Render, Cloudflare Pages, and GitHub Pages production
deploy/rollback workflows and hook scripts have been removed.
`rollback-frontend-aws.yml` is the only frontend production rollback workflow.

## Security headers and CSP

The CloudFront distribution serves the canonical frontend security headers from
[`app/config/vercelRoutingContract.mjs`](../app/config/vercelRoutingContract.mjs).
[`scripts/aws/render-cloudfront-security-config.mjs`](../scripts/aws/render-cloudfront-security-config.mjs)
renders that contract into the two CloudFront pieces the bootstrap converges:

- A custom response headers policy (`aura-frontend-response-headers`) for
  `Strict-Transport-Security`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`,
  `X-Content-Type-Options: nosniff`, `Cross-Origin-Opener-Policy`, and
  `Permissions-Policy`. It also strips `x-amz-server-side-encryption` and
  `x-amz-version-id` from static responses.
- A `viewer-response` CloudFront Function (`aura-frontend-security-headers`) on the
  default cache behavior that injects the full `Content-Security-Policy` and
  `Cross-Origin-Resource-Policy`. The resource policy is `cross-origin` for
  `/catalog/` media so preview hosts can embed hosted catalog images, and the
  canonical `same-site` value for everything else.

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

Production storefront traffic is same-origin through CloudFront, so the backend
CORS allowlist only needs to admit configured preview and local origins. Production
origins are resolved from environment configuration in
[`server/config/corsFlags.js`](../server/config/corsFlags.js) rather than a
hardcoded hosted list. Add or remove preview origins in the backend runtime
configuration (Parameter Store for the AWS host) and redeploy the backend before a
new preview host depends on it.

## Cost Notes

The storefront has no always-on compute cost: it is S3 storage plus CloudFront
requests and transfer. The backend EC2 host, MongoDB, Redis, and provider APIs are
tracked separately in the backend deployment documentation.
