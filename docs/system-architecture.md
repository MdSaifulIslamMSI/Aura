# System Architecture

Aura runs one static storefront release on one authoritative AWS lane, a
separate static gateway, and one split backend runtime on AWS. The CloudFront
distribution at `dip82eloip5zb.cloudfront.net` is both the storefront host and
the backend edge: S3 serves the build behind origin access control, and the
runtime behaviors forward `/api`, `/socket.io`, `/health`, and `/uploads` to
Caddy on one EC2 host.

Caddy proxies the API container, and the worker runs beside it from the same
immutable image. MongoDB, S3, Parameter Store, and provider APIs sit outside the
host. Netlify and Vercel previews are pull-request artifacts only; they are not
production lanes.

Production runs the commerce assistant without an LLM.

The visual version of this page is
[`docs/assets/readme/system-overview.svg`](assets/readme/system-overview.svg).
If the two disagree, treat the code and deployment configuration linked under
[Authoritative sources](#authoritative-sources) as correct and fix both.

## Runtime at a glance

| Layer | Production reality |
|---|---|
| Storefront artifact | `app/` builds to `app/dist` once. `deploy-frontend-aws.yml` snapshots the live S3 origin, publishes the build, invalidates CloudFront, and verifies the served app shell. |
| AWS CloudFront host | The same distribution as the backend edge. Its S3 default behavior serves the build with a viewer-request SPA rewrite and a viewer-response security headers function; its runtime behaviors forward to Caddy. |
| Preview lanes | `deploy-netlify.yml` publishes ephemeral Netlify and Vercel previews only. They point at the production backend edge and are never promoted to production. |
| Gateway | A separate static Vercel project at `aura-gateway.vercel.app`. It links to the storefront and verified release downloads and carries no API traffic. |
| Backend entrypoint | CloudFront at `dip82eloip5zb.cloudfront.net`, also the storefront host, with TLS, WebSocket support, and origin-secret verification. |
| Compute | One EC2 host running Docker Compose: Caddy, one API container, one worker container, and Redis 7. API and worker use the same immutable image. |
| Transactional store | MongoDB replica set, reached through `MONGO_URI` from Parameter Store. |
| Uploads | S3 when `UPLOAD_STORAGE_DRIVER=s3`. |
| Secrets | AWS Systems Manager Parameter Store under `/aura/prod/*`, rendered to `runtime-secrets.env` on the host. |
| Identity | Firebase Web Auth and Firebase Admin. Authorization is server-side and session-based. |
| Assistant | Deterministic in production: `AI_MODEL_PROVIDER=disabled`, no fallbacks, no model summary. |
| Release | PR gates, main-branch gates, a manual production confirmation, an immutable image, an OIDC/SSM deploy, and automatic restore on failed health checks. |

## Request path

```mermaid
flowchart TB
    Browser["Browser / PWA"]
    Desktop["Electron desktop"]
    Mobile["Capacitor mobile"]

    subgraph EdgeHost["AWS CloudFront · dip82eloip5zb.cloudfront.net"]
        Default["Default behavior<br/>S3 app/dist + SPA rewrite + security headers"]
        Runtime["Runtime behaviors<br/>/api · /health · /socket.io · /uploads"]
    end

    S3Web[("S3 storefront origin<br/>OAC only")]
    Caddy["Caddy<br/>TLS and WebSocket"]
    API["API container<br/>port 5000"]
    Worker["Worker container"]
    Redis[("Redis 7<br/>private Compose network")]
    Mongo[("MongoDB replica set")]
    S3[("S3 uploads")]
    SSM["SSM Parameter Store"]
    Providers["Firebase Admin · Razorpay / Stripe<br/>Resend / Gmail · LiveKit"]
    Webhooks["Courier and provider webhooks<br/>signed inbound"]

    Browser --> EdgeHost
    Desktop --> EdgeHost
    Mobile --> EdgeHost

    Default --> S3Web
    Runtime --> Caddy --> API
    API -->|worker readiness| Worker
    API <--> Mongo
    Worker <--> Mongo
    API <--> Redis
    Worker <--> Redis
    API --> S3
    SSM -.->|rendered at release| API
    SSM -.->|rendered at release| Worker
    API --> Providers
    Worker --> Providers
    Webhooks --> API
```

The gateway is a separate static Vercel project and is not part of this request
path; it only links to the storefront and verified downloads.

The same-origin paths are a hosting contract, not a runtime service. They are
implemented by the CloudFront cache behaviors and functions created by
[`infra/aws/bootstrap-frontend-cloudfront.ps1`](../infra/aws/bootstrap-frontend-cloudfront.ps1)
and configured by [`deploy-frontend-aws.yml`](../.github/workflows/deploy-frontend-aws.yml).

The S3 default behavior serves `app/dist`; the viewer-request function rewrites
extensionless routes such as `/assistant` to `/index.html`, and the
viewer-response function injects the canonical `Content-Security-Policy`. The
`/api`, `/health`, `/socket.io`, and `/uploads` behaviors forward to Caddy.
[`deploy-netlify.yml`](../.github/workflows/deploy-netlify.yml) only builds
ephemeral Netlify and Vercel previews and never mutates production.

The CloudFront edge is the supported backend entrypoint. Protected routes require
the `X-Aura-Origin-Verify` secret; a missing secret fails closed with `503
ORIGIN_PROTECTION_MISCONFIGURED`. Health, metrics, and signed provider and status
webhooks stay exempt so probes and inbound payment events still work. The origin
host is not a client entrypoint; do not send storefront traffic to it directly.

Caddy terminates TLS and proxies to the `api-traffic` upstream on port 5000. The
API's published host port is `127.0.0.1:5000`, for host health checks only.
Socket.IO upgrades through CloudFront and Caddy, and uses the Redis adapter for
cross-process coordination. Redis is required in the split runtime; it is not
just a cache.

## Storefront runtime

```mermaid
flowchart LR
    Shell["App shell<br/>app/src/App.jsx"]
    Providers["Runtime providers<br/>auth · commerce · socket · market<br/>motion · notifications · video · assistant"]
    Routes["Route layer<br/>home · catalog · product · cart<br/>checkout · orders · admin"]
    Services["Client services<br/>API modules · socket client<br/>CSRF · device trust · observability"]
    Resolve["API base resolution<br/>same-origin on the CloudFront storefront<br/>absolute edge on local/desktop shells"]
    Firebase["Firebase Web Auth"]
    State["Browser state<br/>session cookie · CSRF pair<br/>trusted-device material"]

    Shell --> Providers
    Providers --> Routes
    Providers --> Services
    Services --> Resolve
    Services --> Firebase
    Services --> State
```

The same `app/dist` artifact serves the browser, the installable PWA, the Electron
desktop shell, and the Capacitor mobile shells. The hosts differ, not the product
code.

- AWS S3 behind CloudFront is the single authoritative production storefront
  lane. `deploy-frontend-aws.yml` publishes one artifact and
  `rollback-frontend-aws.yml` is the only frontend production rollback workflow.
- Netlify and Vercel previews point at the production backend edge. They are
  frontend pull-request previews, not production lanes or backend staging.
- The Electron shell keeps credentials in the OS keychain and uses a loopback
  auth handoff. The Capacitor shells use a concrete navigation allowlist, never
  a wildcard.

## Backend runtime

```mermaid
flowchart TB
    subgraph EC2["One EC2 host · Docker Compose"]
        Caddy["Caddy<br/>TLS and WebSocket"]
        subgraph APIC["API container"]
            Middleware["Security and platform middleware"]
            HTTP["HTTP routes"]
            Socket["Socket.IO + Redis adapter"]
            Domain["Domain services"]
        end
        subgraph Workerc["Worker container"]
            Jobs["Background jobs"]
        end
        Redis[("Redis 7")]
        Caddy --> Middleware
        Middleware --> HTTP --> Domain
        Middleware --> Socket
        Socket --> Redis
        Domain <--> Redis
        Jobs <--> Redis
    end

    Mongo[("MongoDB replica set")]
    S3[("S3 uploads")]
    SSM["SSM Parameter Store"]
    Providers["External providers"]

    Domain <--> Mongo
    Jobs <--> Mongo
    Domain --> S3
    SSM -.->|rendered at release| Middleware
    SSM -.->|rendered at release| Jobs
    Domain --> Providers
    Jobs --> Providers
```

The API and worker are separate processes from one image:

- **API** runs [`server/scripts/start_api_runtime.js`](../server/scripts/start_api_runtime.js).
  It owns Express routes, middleware, Firebase-authenticated Socket.IO
  entrypoints, browser sessions, uploads, and health endpoints.
- **Worker** runs [`server/scripts/start_worker_runtime.js`](../server/scripts/start_worker_runtime.js).
  It owns the payment outbox, order email, catalog sync, reconciliation,
  analytics and email monitors, and OTP maintenance. It has its own readiness
  probe, surfaced to the API through `WORKER_HEALTH_URL`.

The split keeps HTTP traffic from starving payment and email jobs. It does not
create a second host: both containers, Caddy, and Redis share one failure domain.

### Data and secrets

MongoDB is the transactional store: catalog, carts, orders, payment ledger,
sessions, and idempotency records. `MONGO_URI` must point at a replica-set-capable
deployment.

Redis coordinates rate limits, queues, the Socket.IO adapter, and distributed
security controls. The production Compose stack runs Redis 7 on the private
network.

Uploads use S3 when `UPLOAD_STORAGE_DRIVER=s3`. Runtime secrets come from
Parameter Store under `/aura/prod/*`; the release renders them into
`/opt/aura/shared/runtime-secrets.env` because Compose needs a file. Parameter
Store remains the source of truth, and a release overwrites the rendered file
rather than merging it. `last-known-good` is a rollback pointer, not a runtime
setting.

### Production assistant contract

The AWS production assistant is deterministic. The Compose contract sets:

```text
AI_MODEL_PROVIDER=disabled
AI_MODEL_PROVIDER_FALLBACKS=
ASSISTANT_COMMERCE_REQUIRE_HOSTED_GEMMA=false
ASSISTANT_COMMERCE_MODEL_SUMMARY_ENABLED=false
```

Hosted model keys may exist for other environments or features, but the AWS
production runtime cannot select them while this contract is enforced. Do not
edit the host environment to change model behavior; change the tracked contract,
pass CI, and release through the workflow.

### Health and origin protection

- `GET /health` is the public health probe.
- `GET /health/live` is the liveness variant.
- `GET /health/ready` is protected by `x-health-token` when
  `NODE_ENV=production`.
- The worker exposes its own readiness probe.
- Protected routes require the CloudFront origin secret. Health, metrics, and
  signed provider and status webhooks are exempt.

## State ownership

| Store | Owns | Notes |
|---|---|---|
| MongoDB | Catalog, carts, orders, payment ledger, sessions, idempotency records | Replica set required. `MONGO_URI` comes from Parameter Store. |
| Redis | Rate limits, queues, Socket.IO adapter, distributed security controls | Required in the split runtime. Private Compose network. |
| S3 | User uploads | `UPLOAD_STORAGE_DRIVER=s3`. |
| Parameter Store | Runtime secrets, origin-verification secret, health token, rollback pointer | `/aura/prod/*`; rendered to `runtime-secrets.env`. |
| Browser | Session cookie, CSRF token pair, trusted-device material | Server-side authorization; no client-held authority. |
| Static object storage / CDN | Storefront artifact and release metadata | No API state. |

## Delivery and release

```mermaid
flowchart TD
    PR["PR gates<br/>ci · quality · security"] --> Main["main gates<br/>quality · security"]
    Main --> Gate{"manual production gate<br/>confirm PRODUCTION"}
    Gate --> Build["build once"]
    Build --> Image["backend image<br/>one SHA + digests"]
    Build --> Artifact["app/dist<br/>published to S3 + CloudFront"]
    Image --> Deploy["OIDC → SSM<br/>deploy by SHA"]
    Deploy --> Probe{"health and TLS probe"}
    Probe -->|pass| Live["live"]
    Probe -->|fail| Restore["automatic restore"]
```

Pull requests run the changed-surface CI, quality, and security gates. A merge to
`main` runs the quality and security matrix; `ci.yml` is pull-request only, so a
merge does not re-run it.

Production is never a side effect of a merge. The manual command center requires
`confirm_production=PRODUCTION` and dispatches the selected lane. The backend
release:

1. Resolves one full commit SHA.
2. Builds the image once and packages the image and infrastructure artifacts.
3. Records SHA-256 digests and captures the active SHA.
4. Rejects a same-SHA redeploy so rollback artifacts stay immutable.
5. Uploads under the release SHA, verifies digests on the host, and takes the
   shared release lock.
6. Stages code and environment files, then validates the trust, no-LLM, Compose,
   and health contracts.
7. Activates all state atomically, recreates API and worker, and verifies local
   readiness plus the TLS edge.
8. Restores the previous state automatically if a post-activation check fails.

The production backend deploy uses the `swap` strategy: recreate, brief downtime,
no blue-green claim. `blue-green` remains disabled until an explicit staging drill
sets `AURA_BLUE_GREEN_ENABLED`; it is not a production toggle.

The frontend workflow builds `app/dist` once, captures a manifest-backed
snapshot of the live S3 origin under `_aura-rollback/<sha>/`, publishes the new
artifact, invalidates CloudFront, and probes the served app shell. Publication
is refused if the served headers or shell do not match the release, and rollback
restores the captured snapshot through `rollback-frontend-aws.yml`.

The dependency lane is separate from production release. Policy classifies the
PR, a 7-day release cooldown applies to new versions, and an optional fine-grained
PAT lets CI arm auto-merge. It cannot merge past a failing check or branch
protection.

## Failure domains and operating assumptions

- **One EC2 host is the backend failure domain.** API, worker, Caddy, and Redis
  share it. Losing the host takes the backend down. MongoDB, S3, Parameter Store,
  and CloudFront are external.
- **Deploys recreate containers.** Expect brief downtime on the `swap` path.
  Blue-green is not enabled in production.
- **Redis is required.** Removing it is not a valid degradation strategy for the
  split runtime.
- **The gateway is not in the request path.** It is a static directory and cannot
  proxy API traffic.
- **Preview hosts depend on CORS.** A preview host missing from the backend
  allowlist fails even though the frontend build is correct.
- **Production has no LLM assistant.** Hosted AI providers are optional,
  non-production surfaces.
- **This page is a runtime map, not a network diagram.** VPC layout, WAF planning,
  host hardening, and observability topology live in their own docs.

## Authoritative sources

- [Split runtime deployment](split-runtime-deployment.md)
- [AWS backend deployment](aws-backend-deployment.md)
- [AWS frontend deployment](aws-frontend-deployment.md)
- [CI/CD](ci-cd.md)
- [Environment contract](environment-contract.md)
- [Threat model](security/threat-model.md)
- [`infra/aws/docker-compose.ec2.yml`](../infra/aws/docker-compose.ec2.yml)
- [`infra/aws/bootstrap-frontend-cloudfront.ps1`](../infra/aws/bootstrap-frontend-cloudfront.ps1)
- [`deploy-frontend-aws.yml`](../.github/workflows/deploy-frontend-aws.yml),
  [`rollback-frontend-aws.yml`](../.github/workflows/rollback-frontend-aws.yml)
- [`app/config/vercelRoutingContract.mjs`](../app/config/vercelRoutingContract.mjs)
- [`app/config/hostedFrontendHosts.mjs`](../app/config/hostedFrontendHosts.mjs)
- [`app/src/services/runtimeApiConfig.js`](../app/src/services/runtimeApiConfig.js)
