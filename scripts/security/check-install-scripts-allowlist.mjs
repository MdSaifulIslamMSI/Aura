#!/usr/bin/env bun
// Lifecycle-script allowlist gate.
//
// Bun blocks package lifecycle scripts unless the package is listed in the
// workspace's package.json `trustedDependencies`. This repo runs
// `bun install --frozen-lockfile` in CI with secrets present (GITHUB_TOKEN,
// AWS deploy credentials), so the gate fails when a lockfile contains an
// install-script package that is not trusted — or when a trusted entry has gone
// stale and no longer matches an install-script package.
//
// Implementation lives in the open-source package @aurasec/supply-chain-gates
// (packages/supply-chain-gates) — this wrapper pins this repo's three-workspace
// layout onto it, so CI and the published package execute the same code.

import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkAllowScripts } from '../../packages/supply-chain-gates/lib/allow-scripts-gate.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

const WORKSPACES = [
    { name: 'root', lockfile: 'bun.lock', packageJson: 'package.json' },
    { name: 'app', lockfile: 'app/bun.lock', packageJson: 'app/package.json' },
    { name: 'server', lockfile: 'server/bun.lock', packageJson: 'server/package.json' },
];

const result = checkAllowScripts({
    workspaces: WORKSPACES.map((workspace) => ({
        name: workspace.name,
        lockfile: join(repoRoot, workspace.lockfile),
        packageJson: join(repoRoot, workspace.packageJson),
    })),
});

for (const message of result.logs) console.log(`[security:install-scripts] ${message}`);

if (!result.ok) {
    for (const message of result.errors) console.error(`[security:install-scripts] ${message}`);
    console.error('[security:install-scripts] FAILED — lifecycle scripts must be explicitly allowlisted.');
    process.exit(1);
}

console.log('[security:install-scripts] PASS — every lifecycle script package is explicitly allowlisted.');
