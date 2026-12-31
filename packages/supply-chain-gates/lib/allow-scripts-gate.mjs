// Lifecycle-script allowlist gate.
//
// Install lifecycle scripts (preinstall/install/postinstall) are an arbitrary
// code execution vector: CI commonly installs with secrets present
// (GITHUB_TOKEN, cloud deploy credentials), so a poisoned transitive lifecycle
// script is the exfiltration vector behind the 2025-2026 npm worm waves.
//
// npm package-lock files record `hasInstallScript: true` and are governed by
// the package.json `allowScripts` map. Bun bun.lock files also record
// `hasInstallScript: true`; Bun enforces package.json `trustedDependencies`
// (it blocks every other lifecycle script unless explicitly trusted). This
// gate parses the lockfile for install-script packages and fails when a
// package is not covered by the workspace's configured allowlist — and also
// when an allowlist entry has no matching install-script package anymore
// (keeps the list honest; remove stale entries).

import { readFileSync, existsSync } from 'node:fs';
import { extractLockedPackages, isBunLockfile, parseLockfileText } from './lockfile.mjs';

/**
 * @param {object} options
 * @param {Array<{ name: string, lockfile: string, packageJson: string }>} options.workspaces
 *   One entry per lockfile to check. `name` is used only in output messages.
 * @param {typeof import('node:fs').readFileSync} [options.readFileSyncImpl] injectable for tests
 * @param {typeof import('node:fs').existsSync} [options.existsSyncImpl] injectable for tests
 * @returns {{ ok: boolean, logs: string[], errors: string[] }}
 */
export const checkAllowScripts = ({ workspaces, readFileSyncImpl = readFileSync, existsSyncImpl = existsSync }) => {
    const logs = [];
    const errors = [];

    for (const workspace of workspaces) {
        const lockfilePath = workspace.lockfile;
        if (!existsSyncImpl(lockfilePath)) {
            errors.push(`${lockfilePath}: lockfile missing.`);
            continue;
        }
        const lock = parseLockfileText(readFileSyncImpl(lockfilePath, 'utf8'), lockfilePath);
        const pkg = JSON.parse(readFileSyncImpl(workspace.packageJson, 'utf8'));
        const bun = isBunLockfile(lock);
        const before = errors.length;

        const scriptPackages = new Map();
        if (bun) {
            for (const entry of extractLockedPackages(lock)) {
                if (!entry.meta || !entry.meta.hasInstallScript) continue;
                const declaredName = entry.name || entry.key;
                if (declaredName) scriptPackages.set(declaredName, entry.key);
            }
            const trusted = Array.isArray(pkg.trustedDependencies)
                ? pkg.trustedDependencies.filter((name) => typeof name === 'string')
                : [];
            const trustedSet = new Set(trusted);
            for (const [name, entryPath] of [...scriptPackages.entries()].sort()) {
                if (!trustedSet.has(name)) {
                    errors.push(
                        `${workspace.name}: install-script package "${name}" (${entryPath}) is not allowlisted.`
                        + ' If its lifecycle script is genuinely needed, add `"' + name + '"` to '
                        + `"trustedDependencies" in ${workspace.packageJson} with a review of what the script does; otherwise investigate.`
                    );
                }
            }
            for (const name of [...trustedSet].sort()) {
                if (!scriptPackages.has(name)) {
                    errors.push(
                        `${workspace.name}: trustedDependencies entry "${name}" covers no install-script package in `
                        + `${lockfilePath} — remove the stale entry.`
                    );
                }
            }
            if (errors.length === before) {
                logs.push(`${workspace.name}: ${scriptPackages.size} install-script package(s), all allowlisted.`);
            }
            continue;
        }

        const allowScripts = pkg.allowScripts && typeof pkg.allowScripts === 'object' ? pkg.allowScripts : {};

        for (const [entryPath, entry] of Object.entries(lock.packages || {})) {
            if (!entry.hasInstallScript) continue;
            const declaredName = typeof entry.name === 'string' && entry.name
                ? entry.name
                : entryPath.split('node_modules/').pop();
            scriptPackages.set(declaredName, entryPath);
        }

        for (const [name, entryPath] of [...scriptPackages.entries()].sort()) {
            const value = allowScripts[name];
            if (value !== true) {
                errors.push(
                    `${workspace.name}: install-script package "${name}" (${entryPath}) is not allowlisted.`
                    + ' If its lifecycle script is genuinely needed, add `"allowScripts": { "' + name + '": true }` to '
                    + workspace.packageJson + ' with a review of what the script does; otherwise investigate.'
                );
            }
        }

        for (const name of Object.keys(allowScripts).sort()) {
            if (!scriptPackages.has(name)) {
                errors.push(
                    `${workspace.name}: allowScripts entry "${name}" covers no install-script package in `
                    + lockfilePath + ' — remove the stale entry.'
                );
            }
        }

        if (errors.length === before) {
            logs.push(`${workspace.name}: ${scriptPackages.size} install-script package(s), all allowlisted.`);
        }
    }

    return { ok: errors.length === 0, logs, errors };
};
