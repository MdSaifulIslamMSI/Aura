#!/usr/bin/env bun
'use strict';

/**
 * Run a test tier from config/test-tiers.json — the single source of truth
 * for test file lists. Replaces hand-maintained --runTestsByPath lists that
 * drifted between package.json and CI workflows.
 *
 * Usage:
 *   bun scripts/run-test-tier.cjs <surface> <tier> [extra jest args...]
 *   bun scripts/run-test-tier.cjs server regression --forceExit
 *   bun scripts/run-test-tier.cjs server regression --runInBand   (CI)
 *   bun scripts/run-test-tier.cjs server regression --dry-run     (print resolved command)
 *   bun scripts/run-test-tier.cjs server nightly --shard=2/6 --forceExit
 *
 * Fails fast with a clear message if the manifest, tier, or any listed file
 * is missing — stale entries can never silently skip tests.
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { resolveTier, shardFiles, parseShardArg } = require('./lib/test-tier-lib.cjs');

const fail = (message) => {
    console.error(`[run-test-tier] ${message}`);
    process.exit(1);
};

const [surface, tier, ...extraArgs] = process.argv.slice(2);
if (!surface || !tier) {
    fail('Usage: bun scripts/run-test-tier.cjs <surface> <tier> [extra jest args...]');
}

let tierFiles;
let serverDir;
try {
    ({ files: tierFiles, serverDir } = resolveTier(surface, tier));
} catch (error) {
    fail(error.message);
}
if (tierFiles.length === 0) {
    fail(`Tier "${tier}" is empty for surface "${surface}".`);
}

const { shardArgs, shard } = parseShardArg(extraArgs);
let testFiles = tierFiles;
let shardLabel = '';
if (shard) {
    try {
        testFiles = shardFiles(tierFiles, shard.index, shard.count);
    } catch (error) {
        fail(error.message);
    }
    shardLabel = ` (shard ${shard.index}/${shard.count})`;
}

const jestArgs = ['--runTestsByPath', ...testFiles, ...shardArgs];

// A shard's coverage pool is whatever files its slice of suites happens to
// require, so the global thresholds would measure the shard split, not the
// codebase — and one suite added to the tier reshuffles every later file
// across shards. Enforcement belongs to whole-tier coverage runs; sharded
// runs only emit coverage artifacts for the merge step.
if (shard) {
    jestArgs.push('--coverageThreshold={}');
}
const cmd = `bun run --cwd "${serverDir}" test -- ${jestArgs.join(' ')}`;

if (shardArgs.includes('--dry-run')) {
    console.log(`[run-test-tier] dry-run (${testFiles.length} files${shardLabel}):\n  ${cmd}`);
    process.exit(0);
}

console.log(`[run-test-tier] ${surface}/${tier}${shardLabel}: ${testFiles.length} suites`);

// Spawn Jest's CLI through the Bun runtime that is executing this script by
// default. AURA_TEST_RUNTIME=node selects Node instead (the PQC runtime tier
// needs Node 24.7+ native ML-KEM/SLH-DSA crypto that Bun 1.5.0 does not expose).
const jestBin = path.join(serverDir, 'node_modules', 'jest', 'bin', 'jest.js');
if (!fs.existsSync(jestBin)) {
    fail(`Jest CLI not found at ${jestBin}. Run bun install in ${serverDir}.`);
}

const nodeCommand = process.platform === 'win32' ? 'node.exe' : 'node';
const bunCommand = process.versions.bun ? process.execPath : (process.platform === 'win32' ? 'bun.exe' : 'bun');
const jestRuntime = process.env.AURA_TEST_RUNTIME === 'node'
    ? (process.versions.bun ? nodeCommand : process.execPath)
    : bunCommand;
const result = spawnSync(jestRuntime, [jestBin, ...jestArgs], {
    stdio: 'inherit',
    cwd: serverDir,
    env: { ...process.env, NODE_ENV: 'test' },
});

if (result.error) {
    fail(`Failed to spawn jest: ${result.error.message}`);
}
process.exit(result.status ?? 1);
