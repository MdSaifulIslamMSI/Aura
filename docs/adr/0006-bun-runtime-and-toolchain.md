# 0006: Bun end-to-end runtime and toolchain

Status: Accepted

## Context

Aura previously ran Node.js and npm across the root scripts, `app/`, `server/`,
`scripts/`, Docker images, Compose stacks, and GitHub Actions. The repository
now standardizes on Bun 1.5.0 as the runtime, package manager, script runner,
and test/tooling host for the server, app, scripts, Docker, Compose, and CI.
Bun writable lockfiles (`bun.lock`) are JSONC, while
`@aurasec/supply-chain-gates` is published to npm and must keep reading both
Bun and legacy npm lockfiles for its consumers.

## Decision

- Pin Bun 1.5.0 in `.bun-version`, `packageManager: "bun@1.5.0"`, and
  `engines.bun: ">=1.5.0"` for root, `app/`, `server/`, and
  `packages/route-security-matrix/`. `bun.lock` is the canonical lockfile in
  those workspaces; `packages/supply-chain-gates/` has no dependencies and no
  lockfile.
- Each installable workspace has a `bunfig.toml` with
  `[install] registry = "https://registry.npmjs.org"`. Install scripts are
  governed by `trustedDependencies` in `package.json` and enforced by the
  `allow-scripts` supply-chain gate. Bun lockfiles are parsed with
  `packages/supply-chain-gates/lib/lockfile.mjs`; do not pass them to
  `JSON.parse` because JSONC comments and trailing commas are valid.
- Docker images use digest-pinned `oven/bun:1.5.0` and
  `oven/bun:1.5.0-alpine`. Compose files, runtime commands, shell scripts,
  workflows, and documentation use `bun` / `bunx --bun`; executable `.js` and
  `.mjs` scripts use `#!/usr/bin/env bun`. Jest and Vitest run under Bun.
- Workflows use `oven-sh/setup-bun` with `bun-version-file: .bun-version`.
  Dependabot tracks the Bun workspaces through `package-ecosystem: bun`.
  Sentry CLI resolves through `bunx --bun @sentry/cli@3.4.2` with
  `SENTRY_CLI_USE_BUNX=1`.
- **Explicit exception:** `.github/workflows/npm-publish.yml` keeps
  `actions/setup-node` and the npm CLI solely for the `npm publish
  --provenance` step because Bun 1.5.0 lacks npm provenance/OIDC
  trusted-publishing flags. Install and tests in that workflow still run on
  Bun. Package manifests keep `engines.node: ">=20"` so the published
  `@aurasec/*` packages remain installable by npm/Node consumers.
- External CLIs (`git`, `docker`, `aws`, `gh`, `tofu`, scanners) and `bash`
  for POSIX shell scripts remain external dependencies; they are not runtime
  or package-manager substitutes.

## Consequences

- Contributors need Bun 1.5+; Node.js is not required for local development
  or CI except the npm publish job.
- Lockfiles must not be hand-edited. Regenerate with `bun install` and verify
  with `bun install --frozen-lockfile`.
- The supply-chain gates support both Bun `bun.lock` (JSONC) and legacy npm
  `package-lock.json` files, including freshness comparisons across the
  migration boundary.
- [ADR 0003](0003-npm10-lockfile-discipline.md) is superseded for this
  repository's own workspaces but remains as historical context for
  `@aurasec/supply-chain-gates` npm-lockfile handling.
