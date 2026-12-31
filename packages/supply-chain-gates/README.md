# @aurasec/supply-chain-gates

Three fail-closed CI gates that block poisoned dependencies from reaching your install step. Zero runtime dependencies; runs on Bun >= 1.5 (or Node >= 20 for npm consumers). Reads Bun `bun.lock` (JSONC text lockfiles) and legacy npm `package-lock.json` v3 lockfiles.

```sh
bunx --bun @aurasec/supply-chain-gates allow-scripts
bunx --bun @aurasec/supply-chain-gates registry
bunx --bun @aurasec/supply-chain-gates freshness
```

## Why this exists

Modern supply-chain attacks don't need to hack your code — they wait for you to install theirs. Three patterns drove the 2025–2026 npm worm waves:

1. **Poisoned lifecycle scripts.** A transitive dependency ships a `postinstall` script that runs during `bun install --frozen-lockfile` or `npm ci` — often in CI, where secrets (cloud tokens, `GITHUB_TOKEN`) are in scope. Bun blocks install scripts unless the package is listed in `trustedDependencies`; this gate keeps that list complete and non-stale.
2. **Hand-edited or hijacked lockfiles.** A lockfile entry that points at a random host, a `git+` URL, or lacks an integrity hash is how attacker-controlled tarballs sneak past a frozen install.
3. **Same-day malicious releases.** Poisoned versions are usually yanked from the registry within days — but automation that merges dependency bumps the moment they appear installs them before anyone notices.

Each gate here turns one of those patterns into a hard build failure. All three were built for and run in production CI ([Aura](https://github.com/MdSaifulIslamMSI/Aura)) since 2026; the registry gate caught a real regression where 871 lockfile entries lost their integrity hashes.

## The gates

### `allow-scripts` — every install script needs a human decision

Fails unless every package with an install script is explicitly trusted by the workspace:

- **Bun lockfiles (`bun.lock`):** packages marked `hasInstallScript` must be listed in `package.json`'s `trustedDependencies` array.
- **npm lockfiles (`package-lock.json`):** packages with `hasInstallScript: true` must be allowlisted in the legacy `allowScripts` map (`{ "esbuild": true }`).

It also fails when an allowlist entry covers no install-script package in the lockfile anymore — stale entries rot the list until it stops meaning anything.

### `registry` — every lockfile entry must be the official registry

For every installed package it requires an official-registry source and `sha512-` integrity (sha1 is rejected):

- **npm lockfiles:** `resolved` must be an `https://` URL on `registry.npmjs.org` (configurable), the tarball path must match `name@version` (`/@scope/name/-/name-version.tgz`), and `inBundle: true` entries are exempt only when their immediate parent declares them in `bundleDependencies`/`bundledDependencies`. `link:` entries are skipped.
- **Bun lockfiles:** every non-bundled entry must have a semver package id plus `sha512-` integrity; local `file:` dependencies are allowed only when they resolve inside the workspace, and bundled entries are exempt only when declared by their parent's dependencies. Because Bun records the registry as configuration rather than lockfile metadata, nearby `bunfig.toml` (`[install] registry`) and `.npmrc` registry settings must point at the official registry.

Anything else — arbitrary hosts, mismatched tarball paths, missing hashes, non-registry protocols, escaping local paths — fails.

### `freshness` — changed dependency versions must age before they can ship

Compares your lockfiles against a base git revision (a PR's merge-base, a push's previous SHA, or `HEAD~1`), finds every **new or changed** `name@version`, and asks the npm registry how long ago that version was published. Anything younger than the cooldown window (default **7 days**) fails — unless it has an explicit, **expiring** allowlist entry. When comparing across the Bun migration boundary, `bun.lock` and `package-lock.json` are accepted as fallbacks for each other.

The allowlist is fail-closed: every entry needs a `reason` and an `expires` date, and expired entries fail the build themselves.

```jsonc
// lockfile-freshness-allowlist.json
{
  "allowed": [
    { "name": "left-pad", "reason": "critical security fix, reviewed", "expires": "2026-11-01T00:00:00Z" }
  ]
}
```

Base revision resolution order: `--base` flag → `$GITHUB_BASE_REF` (pull_request events: merge-base with `origin/<ref>`) → `$GITHUB_EVENT_BEFORE` (push events: that SHA) → `HEAD~1`. Requires the `git` CLI; nothing else.

## Usage

```sh
# Single project (defaults to ./bun.lock and ./package.json, or ./package-lock.json if no bun.lock)
aurasec-supply-chain allow-scripts
aurasec-supply-chain registry
aurasec-supply-chain freshness

# Monorepo: repeat --lockfile / --package-json pairs in order
aurasec-supply-chain allow-scripts \
  --lockfile bun.lock --package-json package.json \
  --lockfile app/bun.lock --package-json app/package.json \
  --lockfile server/bun.lock --package-json server/package.json
```

`aurasec-supply-chain` defaults to `bun.lock` when present and falls back to `package-lock.json` for legacy workspaces. Full flag reference: `aurasec-supply-chain --help`. Flags accept `--flag=value` or `--flag value`; unknown flags are a usage error (exit 2). Exit codes: **0** pass, **1** gate failure, **2** usage error.

### GitHub Actions

```yaml
jobs:
  supply-chain-integrity:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0   # freshness compares against the merge-base
      - uses: oven-sh/setup-bun@v2
        with:
          bun-version: 1.5.0
      - name: Lifecycle scripts are allowlisted
        run: bunx --bun @aurasec/supply-chain-gates allow-scripts \
          --lockfile bun.lock --package-json package.json
      - name: Lockfiles resolve only to the official registry
        run: bunx --bun @aurasec/supply-chain-gates registry \
          --lockfile bun.lock
      - name: Changed versions clear the release cooldown
        run: bunx --bun @aurasec/supply-chain-gates freshness \
          --lockfile bun.lock \
          --allowlist lockfile-freshness-allowlist.json
        env:
          GITHUB_BASE_REF: ${{ github.base_ref }}
          GITHUB_EVENT_BEFORE: ${{ github.event.before }}
```

For maximum pinning discipline, commit a lockfile for the tool itself or run it from a vendored copy with `bun` or `node`.

## Development

```sh
bun test
```

Bun lockfiles are JSONC (comments and trailing commas are valid); parse them through `lib/lockfile.mjs` instead of `JSON.parse`.

## API

The gate logic is importable directly — each module takes injectable I/O (filesystem, `git`, `fetch`, clock) so checks are deterministic in tests:

```js
import { checkAllowScripts } from '@aurasec/supply-chain-gates/lib/allow-scripts-gate.mjs';
import { checkRegistry } from '@aurasec/supply-chain-gates/lib/registry-gate.mjs';
import { checkFreshness } from '@aurasec/supply-chain-gates/lib/freshness-gate.mjs';

// each returns { ok: boolean, logs: string[], errors: string[] }
```

## Security

Report vulnerabilities privately via [GitHub security advisories](https://github.com/MdSaifulIslamMSI/Aura/security/advisories) rather than public issues. See the repo's `SECURITY.md`.

## License

[Apache-2.0](./LICENSE)
