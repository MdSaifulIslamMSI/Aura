# AGENTS.md — Aura Marketplace

High-signal project instructions for this repository. Follow existing code conventions, act decisively on reversible local work, and confirm before shared or irreversible actions.

## 1. Stack & Repo Map

- **Root**: Bun workspace orchestrator (`bun` 1.5+ runtime/package manager/tooling with scripts for tests, security, quality, mobile, desktop, deployment). Lockfiles are `bun.lock` (root, `app/`, `server/`, `packages/route-security-matrix/`); never hand-edit them — run `bun install`. Never hardcode machine-specific absolute paths in committed files.
- **`app/`**: React, Vite, Tailwind, Radix, Zustand, React Router, FormatJS (`react-intl`), Framer Motion, Firebase, Socket.IO client, LiveKit, Sentry, Capacitor 9 (Android/iOS). Tests: Vitest, Playwright, ESLint.
  - Key dirs under `app/src/`: `components`, `config`, `context`, `hooks`, `i18n`, `lib`, `pages`, `security`, `services`, `store`, `styles`, `utils`.
- **`server/`**: Express, Mongoose (MongoDB), Redis, Socket.IO, Firebase Admin, Stripe, AWS SDK (S3/KMS/SSM), LiveKit, Zod, Helmet, `prom-client`, Sentry. Entry: `index.js`, `workerProcess.js`. Tests: Jest (`NODE_ENV=test`) executed under Bun.
- **`desktop/`**: Electron wrapper and `bun test` checks (`scripts/run-bun-tests.mjs`).
- **`gateway/`**: Gateway/proxy surface.
- **`infra/`**, **`.github/workflows/`**, **`scripts/`**: AWS/cloud automation, CI/CD, validation, security, and dev gates.
- **`docs/security/threat-model.md`**: Living threat model. Point-in-time reports live in `security-reports/`.
- **Generated / local-only (do not hand-edit)**: `node_modules/`, `app/node_modules/`, `app/dist/`, `desktop-release/`, `generated/`, `output/`, `.run-logs/`, `*.log`, `hs_err_pid*.log`, `replay_pid*.log`.
- **Sensitive env files (do not edit unless asked)**: `.env.local`, `.student-pack.local.env`, `app/.env*`, `server/.env*` (especially `server/.env.aws-secrets`).

## 2. Core Commands

```sh
# Root
bun run test                                # server regression tier (stable, --runInBand)
bun run build                               # cd app && bun install --frozen-lockfile && bun run build
bun run ci:doctor
bun run backend:doctor
bun run folder:check:strict                 # canonical checkout/node_modules/stash gate
bun run quality:actions                     # actionlint for .github/workflows
bun run observability:validate
bun run mobile:doctor
bun run dev:on | dev:off | dev:off:force

# Frontend (app/)
bun run --cwd app dev | build | test | lint | test:e2e | i18n:check | backend:doctor

# Backend (server/)
bun run --cwd server test
bun run --cwd server test -- --runTestsByPath tests/<name>.test.js
```

Explicit exception: `npm-publish.yml` installs and tests on Bun, but retains `actions/setup-node` and the npm CLI solely for `npm publish --provenance` because Bun 1.5.0 lacks npm provenance/OIDC trusted-publishing flags. Package metadata keeps `engines.node >= 20` for npm consumers; see `docs/adr/0006-bun-runtime-and-toolchain.md`.

## 3. Verification Ladder

Run the smallest check that actually exercises the changed surface, then widen only when risk warrants it. State which environment ran the check and note any skipped verification or residual risk.

- **Docs / instructions only**: Verify every referenced script path and command exists.
- **Frontend (`app/`)**: Targeted Vitest test(s); add `bun run --cwd app lint` / `build` for shared UI or config changes, Playwright/browser smoke for user-facing flows.
- **Backend (`server/`)**: Targeted Jest test(s) with `--runTestsByPath`; use full suite or CI for shared changes.
- **Auth / security / payments**: Run the closest `security:*` or `test:auth:*` script and list any skipped live checks.
- **Desktop / mobile**: Narrow desktop runtime test/build before packaging; `bun run mobile:doctor` or Capacitor sync only when touching native/mobile.
- **Workflows / CI (`.github/workflows/`)**: Always run `bun run quality:actions` **plus** `server/tests/codeScanningHardening.test.js` and `server/tests/envContractScripts.test.js`. Missing `workflow_call` or under-granted callee permissions causes a caller `startup_failure` with zero jobs.
- **Folder integrity**: Run `bun run folder:check:strict` before pushing or when diagnosing stale checkout/dependency drift (the local `scripts/dev/pre-push` hook enforces it; use `--offline` only without network). Don't let unrelated pre-existing stashes/branch work block answering local questions.
- **Broad suites**: This repository is public and standard `ubuntu-latest` runners are free; prefer PR CI or `gh workflow run all-suites.yml --ref <branch>` over straining a local machine for the full matrix. (Remember `--ref main` tests `main`, not an unpushed branch.)

## 4. CI Topology (Non-Obvious Facts)

- **Public repo billing**: Standard GitHub-hosted runners (`ubuntu-latest`) are free/unlimited. Larger runners are billed even on public repos — never switch jobs to larger runners.
- **Workflow triggers**:
  - `ci.yml`: `pull_request`, `workflow_dispatch`, `workflow_call` — **does NOT trigger on `push` to `main`**.
  - `quality.yml`: `pull_request`, `push` to `main`, `workflow_dispatch`, `workflow_call`, weekly cron.
  - `nightly-tests.yml`: daily cron, `workflow_dispatch`, `workflow_call`.
  - `all-suites.yml`: `workflow_dispatch` only (`include_nightly`, `include_quality`).
  - `status-watch.yml`: triggers on `workflow_run` completion of listed workflows (not directly on `push`).
- **Isolated server installs**: Server CI jobs (`ci.yml`, `quality.yml`) run `bun install --frozen-lockfile --cwd server` only — no root install. Never import root-only devDependencies from `server/tests/`. Bun lockfiles are JSONC; parse them with `packages/supply-chain-gates/lib/lockfile.mjs`, never `JSON.parse`.
- **Sharding & freshness**: Check which shard owns a test before trusting a green shard, and confirm run commit SHA/timestamp via `gh pr checks <n> --repo MdSaifulIslamMSI/Aura` or `gh run view <run-id> --repo MdSaifulIslamMSI/Aura --log-failed`.

## 5. Production & Deploy Rules

Deploys require explicit user confirmation.

```sh
gh workflow run deploy-backend-aws.yml --repo MdSaifulIslamMSI/Aura \
  --ref main -f git_ref=main -f deploy_strategy=swap -f skip_healthcheck=false
```

- Default strategy is `swap` (recreate, brief downtime). `blue-green` is refused unless `AURA_BLUE_GREEN_ENABLED` is explicitly set after a staging drill (`infra/aws/deploy-release.sh`, `scripts/staging/17-bluegreen-drill.sh`) — never enable it in prod to force a deploy.
- Never pass `skip_healthcheck=true` on production deploys.
- After deploying: probe the live endpoint directly, diff response shape against pre-deploy (catch over-removal), and if a step succeeded before a later step failed (partial state), check live health before reading logs.

## 6. Authority & No-Go Zones

- **Reversible, local** (edits, tests, reads, local git checks) → act directly.
- **Shared or irreversible** (merging/closing PRs, pushing shared branches, deploying, migrations, purges, modifying secrets or CI secrets) → propose and wait for explicit confirmation.
- **Hard No-Go Zones**:
  - Do not weaken gates to pass: no `--no-verify`, no threshold relaxations, no bypass allowlists or flag flips (including the 7-day `security:lockfile-freshness` cooldown). Fix the input, not the gate.
  - Do not edit secrets, credentials, keys, tokens, or env files unless explicitly asked.
  - Do not run purge/wipe/reset, migrations, prod smoke, live auth, deploy, or cloud activation commands without explicit confirmation.
  - Do not overwrite unrelated dirty working-tree files.
  - Do not commit `app/public/status-snapshot.{json,html}` (rewritten at runtime by `server/services/statusService.js`).
  - Do not pad changes with unrequested refactors or speculative abstractions; mention unrelated bugs instead of silently fixing them.
