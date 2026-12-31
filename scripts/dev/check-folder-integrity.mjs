#!/usr/bin/env bun
// Folder integrity gate.
//
// The failure this exists to prevent: work lands on origin/main, but the folder
// you actually edit and run commands in stays on an older commit with an empty
// node_modules. Every test run there then passes against code that is not
// deployed, and every "done" describes a tree nobody else has.
//
// Git will not warn you about this. A stale checkout is a perfectly valid
// checkout, and an empty node_modules is just an unprovisioned directory. So
// this gate asserts the three invariants that were silently false on
// 2026-11-09:
//
//   1. HEAD is not behind origin/main.
//   2. There is exactly one worktree, and no stash holds work elsewhere.
//   3. Every package in bun.lock is installed in node_modules.
//
// Exit 0 = this folder is the canonical, provisioned working copy.
// Exit 1 = at least one invariant is false.
//
// Flags:
//   --strict    Treat local-only warnings (detached HEAD, extraneous packages)
//               as failures. Optional packages Bun skips for this platform are
//               ignored in both modes: they are not load-bearing here.
//               Commits ahead of origin/main stay a warning in both modes:
//               that is local work, not drift.
//   --offline   Skip the network fetch and compare against the cached
//               origin/main ref. Reports the risk instead of hiding it.
//
// Environment:
//   FOLDER_CHECK_ROOT  Override the folder under test (used by fixture tests).
//   FOLDER_CHECK_REF   Override the comparison ref (default: origin/main).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    extractLockedPackages,
    isBunLockfile,
    parseLockfileText,
} from '../../packages/supply-chain-gates/lib/lockfile.mjs';

const scriptRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const repoRoot = process.env.FOLDER_CHECK_ROOT
    ? path.resolve(process.env.FOLDER_CHECK_ROOT)
    : scriptRoot;
const strict = process.argv.includes('--strict');
const offline = process.argv.includes('--offline') || process.env.FOLDER_CHECK_OFFLINE === '1';
const compareRef = process.env.FOLDER_CHECK_REF || 'origin/main';

const failures = [];
const warnings = [];

const line = (status, area, detail) => {
    console.log(`${status.padEnd(6)} ${area.padEnd(20)} ${detail}`);
};
const pass = (area, detail) => line('[PASS]', area, detail);
const warn = (area, detail) => {
    line('[WARN]', area, detail);
    warnings.push(`${area}: ${detail}`);
};
const fail = (area, detail) => {
    line('[FAIL]', area, detail);
    failures.push(`${area}: ${detail}`);
};

const firstLine = (text) => (text || '').trim().split(/\r?\n/)[0] || '';

const git = (...args) => spawnSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
});

const normalizePath = (value) => {
    try {
        return fs.realpathSync.native(value);
    } catch {
        return path.resolve(value);
    }
};

const samePath = (left, right) => {
    const leftNormalized = normalizePath(left);
    const rightNormalized = normalizePath(right);
    return process.platform === 'win32'
        ? leftNormalized.toLowerCase() === rightNormalized.toLowerCase()
        : leftNormalized === rightNormalized;
};

const readJson = (file) => {
    try {
        return { value: JSON.parse(fs.readFileSync(file, 'utf8')) };
    } catch (error) {
        return { error };
    }
};

// ---------------------------------------------------------------------------
// Git invariants
// ---------------------------------------------------------------------------

if (!fs.existsSync(repoRoot)) {
    fail('repository', `${repoRoot} does not exist`);
} else {
    const inside = git('rev-parse', '--is-inside-work-tree');
    if (inside.status !== 0 || inside.stdout.trim() !== 'true') {
        fail('repository', `${repoRoot} is not a git working tree`);
    } else {
        pass('repository', repoRoot);
        checkWorktrees();
        checkStashes();
        checkBranch();
        checkAlignment();
    }
}

function checkWorktrees() {
    const result = git('worktree', 'list', '--porcelain');
    if (result.status !== 0) {
        return fail('worktrees', `cannot list worktrees: ${firstLine(result.stderr)}`);
    }

    const entries = result.stdout
        .trim()
        .split(/\r?\n\r?\n/)
        .filter(Boolean)
        .map((block) => {
            const worktreeLine = block.split(/\r?\n/).find((item) => item.startsWith('worktree '));
            const branchLine = block.split(/\r?\n/).find((item) => item.startsWith('branch '));
            return {
                path: worktreeLine ? worktreeLine.slice('worktree '.length) : '',
                branch: branchLine ? branchLine.slice('branch '.length) : 'detached',
            };
        });

    if (entries.length > 1) {
        const extras = entries
            .filter((entry) => !samePath(entry.path, repoRoot))
            .map((entry) => `${entry.path} (${entry.branch.replace(/^refs\/heads\//, '')})`);
        fail('worktrees', `${entries.length} checkouts exist; only the primary is allowed. Extra: ${extras.join(', ')}`);
        return;
    }

    const primary = entries[0];
    if (primary && !samePath(primary.path, repoRoot)) {
        fail('worktrees', `this folder is not the primary checkout (primary: ${primary.path})`);
        return;
    }

    pass('worktrees', 'primary checkout only');
}

function checkStashes() {
    const result = git('stash', 'list', '--format=%gd %gs');
    if (result.status !== 0) {
        return fail('stashes', `cannot list stashes: ${firstLine(result.stderr)}`);
    }
    const stashes = result.stdout.split(/\r?\n/).filter(Boolean);
    if (stashes.length > 0) {
        return fail('stashes', `${stashes.length} stash entr${stashes.length === 1 ? 'y' : 'ies'} hold work outside the tree (${stashes[0]})`);
    }
    pass('stashes', 'none');
}

function checkBranch() {
    const result = git('symbolic-ref', '--quiet', '--short', 'HEAD');
    if (result.status === 0) {
        return pass('branch', result.stdout.trim());
    }
    if (strict) {
        return fail('branch', 'detached HEAD; check out a branch so commits cannot be orphaned');
    }
    warn('branch', 'detached HEAD; commits made here are easy to lose');
}

function checkAlignment() {
    const [remote, ...rest] = compareRef.split('/');
    const branch = rest.join('/');
    if (!remote || !branch) {
        return fail('alignment', `FOLDER_CHECK_REF must look like origin/main (received: ${compareRef})`);
    }

    if (offline) {
        warn('remote', `offline: comparing against cached ${compareRef}, which may itself be stale`);
    } else {
        const fetch = git('fetch', '--quiet', '--no-tags', remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`);
        if (fetch.status === 0) {
            pass('remote', `fetched ${compareRef}`);
        } else {
            fail('remote', `cannot fetch ${compareRef}: ${firstLine(fetch.stderr) || 'unknown error'} (use --offline to compare cached refs)`);
        }
    }

    const head = git('rev-parse', '--verify', '--quiet', 'HEAD');
    if (head.status !== 0) {
        return fail('alignment', 'HEAD does not resolve to a commit');
    }

    const target = git('rev-parse', '--verify', '--quiet', `${compareRef}^{commit}`);
    if (target.status !== 0) {
        return fail('alignment', `${compareRef} is not available locally; cannot verify`);
    }

    const counts = git('rev-list', '--left-right', '--count', `HEAD...${compareRef}`);
    if (counts.status !== 0) {
        return fail('alignment', `cannot compare HEAD with ${compareRef}: ${firstLine(counts.stderr)}`);
    }

    const [ahead, behind] = counts.stdout.trim().split(/\s+/).map(Number);
    const headSha = head.stdout.trim().slice(0, 8);
    const targetSha = target.stdout.trim().slice(0, 8);

    if (behind > 0) {
        const divergence = ahead > 0 ? `${ahead} ahead and ${behind} behind` : `${behind} commit(s) behind`;
        return fail('alignment', `HEAD ${headSha} is ${divergence} ${compareRef} ${targetSha}; sync before working here`);
    }

    if (ahead > 0) {
        return warn('alignment', `HEAD ${headSha} is ${ahead} commit(s) ahead of ${compareRef} ${targetSha} (local work, not drift)`);
    }

    pass('alignment', `HEAD ${headSha} == ${compareRef} ${targetSha}`);
}

// ---------------------------------------------------------------------------
// Dependency invariants
// ---------------------------------------------------------------------------

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'];

const matchesPlatformValue = (values, actual) => {
    if (values === undefined || values === null) return true;
    const list = (Array.isArray(values) ? values : [values]).map(String);
    const positive = list.filter((value) => !value.startsWith('!'));
    const negative = list
        .filter((value) => value.startsWith('!'))
        .map((value) => value.slice(1));
    if (negative.includes(actual)) return false;
    return positive.length === 0 || positive.includes(actual);
};

const detectLibc = () => {
    if (process.platform !== 'linux') return null;
    return fs.existsSync('/etc/alpine-release') || fs.existsSync('/lib/ld-musl-x86_64.so.1')
        ? 'musl'
        : 'glibc';
};

const platformMatches = (meta) => {
    if (!matchesPlatformValue(meta.os, process.platform)) return false;
    if (!matchesPlatformValue(meta.cpu, process.arch)) return false;
    const libc = detectLibc();
    if (libc && !matchesPlatformValue(meta.libc, libc)) return false;
    return true;
};

const readInstalledPackages = (nodeModules) => {
    const found = [];
    const walk = (directory, prefix) => {
        if (!fs.existsSync(directory)) return;
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
            if (entry.name.startsWith('.')) continue;
            const fullPath = path.join(directory, entry.name);
            if (entry.name.startsWith('@')) {
                if (!entry.isDirectory()) continue;
                for (const scoped of fs.readdirSync(fullPath, { withFileTypes: true })) {
                    if (!scoped.isDirectory()) continue;
                    const relative = `${prefix}${entry.name}/${scoped.name}`;
                    found.push(readInstalledPackage(relative, path.join(fullPath, scoped.name)));
                    walk(path.join(fullPath, scoped.name, 'node_modules'), `${relative}/node_modules/`);
                }
                continue;
            }
            if (!entry.isDirectory()) continue;
            const relative = `${prefix}${entry.name}`;
            found.push(readInstalledPackage(relative, fullPath));
            walk(path.join(fullPath, 'node_modules'), `${relative}/node_modules/`);
        }
    };
    walk(nodeModules, 'node_modules/');
    return found;
};

const readInstalledPackage = (relativePath, fullPath) => {
    const packageJsonPath = path.join(fullPath, 'package.json');
    if (!fs.existsSync(packageJsonPath)) {
        return { path: relativePath, name: '', version: '' };
    }
    try {
        const parsed = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
        return {
            path: relativePath,
            name: typeof parsed.name === 'string' ? parsed.name : '',
            version: typeof parsed.version === 'string' ? parsed.version : '',
        };
    } catch {
        return { path: relativePath, name: '', version: '' };
    }
};

const checkDependencies = ({ label, dir }) => {
    const nodeModules = path.join(dir, 'node_modules');
    if (!fs.existsSync(nodeModules) || !fs.statSync(nodeModules).isDirectory()) {
        return fail(label, 'node_modules is missing; run bun install --frozen-lockfile');
    }

    let installedDirs = 0;
    try {
        installedDirs = fs.readdirSync(nodeModules).length;
    } catch (error) {
        return fail(label, `cannot read node_modules: ${firstLine(error.message)}`);
    }
    if (installedDirs === 0) {
        return fail(label, 'node_modules is empty; run bun install --frozen-lockfile');
    }

    const packageJson = readJson(path.join(dir, 'package.json'));
    if (packageJson.error) {
        return fail(label, `cannot read package.json: ${firstLine(packageJson.error.message)}`);
    }

    const lockfilePath = path.join(dir, 'bun.lock');
    let lock;
    try {
        lock = parseLockfileText(fs.readFileSync(lockfilePath, 'utf8'), lockfilePath);
    } catch (error) {
        return fail(label, `cannot read bun.lock: ${firstLine(error.message)}`);
    }
    if (!isBunLockfile(lock)) {
        return fail(label, 'bun.lock is not a Bun text lockfile');
    }

    const declared = new Set();
    for (const field of DEPENDENCY_FIELDS) {
        for (const name of Object.keys(packageJson.value[field] || {})) {
            declared.add(name);
        }
    }

    const entries = extractLockedPackages(lock);
    const byKey = new Map(entries.map((entry) => [entry.key, entry]));
    const workspace = lock.workspaces?.[''] || {};
    const lockedDeclared = new Set();
    for (const field of DEPENDENCY_FIELDS) {
        for (const name of Object.keys(workspace[field] || {})) {
            lockedDeclared.add(name);
        }
    }
    // Older or hand-authored fixtures may omit workspaces; fall back to the
    // package keys themselves so the declared-dependency invariant still holds.
    if (lockedDeclared.size === 0) {
        for (const entry of entries) {
            if (entry.key === entry.name) lockedDeclared.add(entry.key);
        }
    }

    const unsynced = [...declared].filter((name) => !lockedDeclared.has(name));
    if (unsynced.length > 0) {
        return fail(label, `package.json declares ${unsynced.join(', ')} but bun.lock does not; run bun install`);
    }

    const installed = readInstalledPackages(nodeModules);
    const installedVersions = new Map();
    const installedPairs = new Set();
    for (const pkg of installed) {
        if (!pkg.name) continue;
        if (!installedVersions.has(pkg.name)) installedVersions.set(pkg.name, new Set());
        if (pkg.version) installedVersions.get(pkg.name).add(pkg.version);
        if (pkg.version) installedPairs.add(`${pkg.name}@${pkg.version}`);
    }
    const isInstalled = (entry) => (
        entry.version
            ? installedPairs.has(`${entry.name}@${entry.version}`)
            : installedVersions.has(entry.name)
    );

    const resolveDependencyKey = (parentKey, dependencyName) => {
        for (const candidate of [`${parentKey}/${dependencyName}`, dependencyName]) {
            if (byKey.has(candidate)) return candidate;
        }
        return null;
    };
    const parentsByKey = new Map();
    for (const entry of entries) {
        for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
            for (const dependencyName of Object.keys(entry.meta?.[field] || {})) {
                const dependencyKey = resolveDependencyKey(entry.key, dependencyName);
                if (!dependencyKey) continue;
                if (!parentsByKey.has(dependencyKey)) parentsByKey.set(dependencyKey, new Set());
                parentsByKey.get(dependencyKey).add(entry.key);
            }
        }
    }

    // Bun skips platform-mismatched optional packages and their dependency
    // subtree. Propagate that skip through lockfile edges so platform-specific
    // bindings never read as "missing" on another platform.
    const skipped = new Set();
    for (const entry of entries) {
        if (!platformMatches(entry.meta || {})) skipped.add(entry.key);
        else if (entry.meta?.optional === true && !isInstalled(entry)) skipped.add(entry.key);
    }
    let changed = true;
    while (changed) {
        changed = false;
        for (const entry of entries) {
            if (skipped.has(entry.key)) continue;
            const parents = parentsByKey.get(entry.key);
            if (!parents || parents.size === 0) continue;
            if ([...parents].every((parentKey) => skipped.has(parentKey)) && !isInstalled(entry)) {
                skipped.add(entry.key);
                changed = true;
            }
        }
    }

    const missing = [];
    const mismatched = [];
    let verified = 0;

    for (const entry of entries) {
        if (skipped.has(entry.key)) continue;
        if (isInstalled(entry)) {
            verified += 1;
            continue;
        }
        if (entry.version) {
            const versions = installedVersions.get(entry.name);
            if (versions && versions.size > 0) {
                mismatched.push(`${entry.key} (lock ${entry.version}, installed ${[...versions].join(', ')})`);
                continue;
            }
        }
        missing.push(entry.key);
    }

    if (missing.length > 0) {
        return fail(label, `${missing.length} locked package(s) not installed, e.g. ${missing.slice(0, 3).join(', ')}; run bun install --frozen-lockfile`);
    }

    if (mismatched.length > 0) {
        return fail(label, `${mismatched.length} package(s) differ from bun.lock, e.g. ${mismatched.slice(0, 3).join(', ')}; run bun install --frozen-lockfile`);
    }

    const lockedPairs = new Set(entries.filter((entry) => entry.version).map((entry) => `${entry.name}@${entry.version}`));
    const lockedNames = new Set(entries.filter((entry) => !entry.version).map((entry) => entry.name));
    const extraneous = installed
        .filter((pkg) => {
            if (!pkg.name || !pkg.version) return true;
            if (lockedNames.has(pkg.name)) return false;
            return !lockedPairs.has(`${pkg.name}@${pkg.version}`);
        })
        .map((pkg) => pkg.path);
    if (extraneous.length > 0) {
        const detail = `${extraneous.length} installed package(s) absent from bun.lock, e.g. ${extraneous.slice(0, 3).join(', ')}; run bun install --frozen-lockfile`;
        strict ? fail(label, detail) : warn(label, detail);
    }

    pass(label, `${entries.length} locked, ${verified} verified, ${skipped.size} platform-skipped`);
};

const targets = [
    { label: 'dependencies (root)', dir: repoRoot },
    { label: 'dependencies (app)', dir: path.join(repoRoot, 'app') },
    { label: 'dependencies (server)', dir: path.join(repoRoot, 'server') },
];

for (const target of targets) {
    if (!fs.existsSync(target.dir)) {
        fail(target.label, `${target.dir} does not exist`);
        continue;
    }
    checkDependencies(target);
}

// ---------------------------------------------------------------------------
// Verdict
// ---------------------------------------------------------------------------

console.log('');
if (failures.length > 0) {
    console.error(`folder:check FAILED (${failures.length} problem${failures.length === 1 ? '' : 's'})`);
    failures.forEach((failure, index) => console.error(`  ${index + 1}. ${failure}`));
    if (warnings.length > 0) {
        console.error(`${warnings.length} warning(s) also reported above.`);
    }
    process.exitCode = 1;
} else {
    console.log(`folder:check PASSED${warnings.length > 0 ? ` with ${warnings.length} warning(s)` : ''}`);
}
