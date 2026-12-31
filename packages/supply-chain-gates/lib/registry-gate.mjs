// Lockfile registry lint.
//
// Every registry-sourced entry in a lockfile must resolve to the official npm
// registry over HTTPS with a URL whose package path matches the entry, and
// must carry an integrity hash. Anything else (arbitrary hosts, git+ URLs,
// tarball URLs, missing integrity) is exactly how a hand-edited or poisoned
// lockfile smuggles attacker-controlled tarballs past a frozen install.
//
// npm package-lock files record the resolved tarball URL per entry, so the
// host and tarball path are checked directly. Bun bun.lock files record only
// the package id and integrity: the registry is configuration, not lockfile
// metadata. For Bun lockfiles this gate therefore verifies every non-bundled
// entry has a semver package id plus sha512 integrity, only local `file:`
// dependencies are exempt (validated inside the workspace), and the project's
// bunfig.toml / .npmrc registry configuration points at the official registry.
//
// Exceptions: `link:` entries (workspace/file links whose targets live
// outside node_modules, no tarball involved) are skipped, and bundled entries
// are skipped only when their immediate parent declares them in its
// dependencies/optionalDependencies. Bundled packages are packed inside the
// parent's tarball, whose registry source and sha512 are validated here; they
// carry no independent resolved URL or integrity hash of their own.

import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import {
    findBundledParent,
    isBunLockfile,
    isRegistryVersion,
    parseBunPackageId,
    parseLockfileText,
} from './lockfile.mjs';

export const DEFAULT_REGISTRY_HOST = 'registry.npmjs.org';

const expectedTarballPath = (name, version) => {
    const basename = name.startsWith('@') ? name.split('/')[1] : name;
    return `/${name}/-/${basename}-${version}.tgz`;
};

const readOptional = (file, readFileSyncImpl, existsSyncImpl) => {
    try {
        if (!existsSyncImpl(file)) return null;
        return readFileSyncImpl(file, 'utf8');
    } catch {
        return null;
    }
};

const hostOf = (url) => {
    try {
        return new URL(url).hostname;
    } catch {
        return null;
    }
};

const checkBunRegistryConfig = ({ lockfilePath, registryHost, readFileSyncImpl, existsSyncImpl }) => {
    const errors = [];
    const lockDir = path.dirname(lockfilePath);
    const bunfigPath = path.join(lockDir, 'bunfig.toml');
    const bunfig = readOptional(bunfigPath, readFileSyncImpl, existsSyncImpl);
    if (bunfig) {
        let section = '';
        for (const rawLine of bunfig.split(/\r?\n/)) {
            const line = rawLine.replace(/#.*$/, '').trim();
            if (!line) continue;
            const sectionMatch = line.match(/^\[([^\]]+)\]$/);
            if (sectionMatch) {
                section = sectionMatch[1].trim();
                continue;
            }
            const registryMatch = line.match(/^registry\s*=\s*["']([^"']+)["']/);
            if (registryMatch && (section === 'install' || section === '')) {
                const host = hostOf(registryMatch[1]);
                if (host !== registryHost) {
                    errors.push(`${bunfigPath}: install.registry points outside https://${registryHost}: ${registryMatch[1]}`);
                }
            }
        }
    }

    const npmrcPath = path.join(lockDir, '.npmrc');
    const npmrc = readOptional(npmrcPath, readFileSyncImpl, existsSyncImpl);
    if (npmrc) {
        for (const rawLine of npmrc.split(/\r?\n/)) {
            const line = rawLine.replace(/[#;].*$/, '').trim();
            if (!line || line.startsWith('//')) continue;
            const eq = line.indexOf('=');
            if (eq === -1) continue;
            const key = line.slice(0, eq).trim();
            const value = line.slice(eq + 1).trim();
            if (key === 'registry' || key.endsWith(':registry')) {
                const host = hostOf(value);
                if (host !== registryHost) {
                    errors.push(`${npmrcPath}: ${key} points outside https://${registryHost}: ${value}`);
                }
            }
        }
    }
    return errors;
};

/**
 * @param {object} options
 * @param {string[]} options.lockfiles lockfile paths to lint
 * @param {string} [options.registryHost] default registry.npmjs.org
 * @param {typeof import('node:fs').readFileSync} [options.readFileSyncImpl] injectable for tests
 * @param {typeof import('node:fs').existsSync} [options.existsSyncImpl] injectable for tests
 * @returns {{ ok: boolean, logs: string[], errors: string[] }}
 */
export const checkRegistry = ({ lockfiles, registryHost = DEFAULT_REGISTRY_HOST, readFileSyncImpl = readFileSync, existsSyncImpl = existsSync }) => {
    const logs = [];
    const errors = [];

    for (const lockfilePath of lockfiles) {
        if (!existsSyncImpl(lockfilePath)) {
            errors.push(`${lockfilePath}: lockfile missing.`);
            continue;
        }
        const lock = parseLockfileText(readFileSyncImpl(lockfilePath, 'utf8'), lockfilePath);
        const before = errors.length;

        if (isBunLockfile(lock)) {
            errors.push(...checkBunRegistryConfig({ lockfilePath, registryHost, readFileSyncImpl, existsSyncImpl }));
            const lockDir = path.dirname(lockfilePath);
            let checked = 0;
            for (const [entryPath, raw] of Object.entries(lock.packages || {})) {
                if (!Array.isArray(raw)) {
                    errors.push(`${lockfilePath}: "${entryPath}" has an invalid Bun lockfile entry.`);
                    continue;
                }
                const meta = raw.slice(1).find((value) => value && typeof value === 'object' && !Array.isArray(value)) || {};
                const parsed = parseBunPackageId(String(raw[0] || ''));
                const integrity = raw.slice(1).find((value) => typeof value === 'string' && value.startsWith('sha')) || '';

                if (meta.bundled === true) {
                    const parent = findBundledParent(lock.packages, entryPath);
                    if (!parent) {
                        errors.push(`${lockfilePath}: "${entryPath}" is marked bundled but is not declared by its parent's dependencies.`);
                    }
                    continue;
                }

                if (parsed.spec.startsWith('file:')) {
                    const target = parsed.spec.slice('file:'.length);
                    const resolvedTarget = path.resolve(lockDir, target);
                    const relative = path.relative(lockDir, resolvedTarget);
                    if (!target || path.isAbsolute(target) || !relative || relative.startsWith('..') || path.isAbsolute(relative)) {
                        errors.push(`${lockfilePath}: "${entryPath}" local file dependency escapes the workspace: ${parsed.spec}`);
                        continue;
                    }
                    if (!existsSyncImpl(resolvedTarget)) {
                        errors.push(`${lockfilePath}: "${entryPath}" local file dependency does not exist: ${parsed.spec}`);
                    }
                    continue;
                }

                if (!isRegistryVersion(parsed.spec)) {
                    errors.push(`${lockfilePath}: "${entryPath}" uses a non-registry source: ${raw[0] || '(invalid id)'}`);
                    continue;
                }
                if (!/^sha512-/.test(String(integrity))) {
                    errors.push(`${lockfilePath}: "${entryPath}" is missing a sha512 integrity hash.`);
                    continue;
                }
                checked += 1;
            }
            if (errors.length === before) {
                logs.push(`${lockfilePath}: ${checked} registry entr(ies) verified (Bun lockfile; sha512 integrity, https://${registryHost} configuration).`);
            }
            continue;
        }

        let checked = 0;
        for (const [entryPath, entry] of Object.entries(lock.packages || {})) {
            // The root entry and link-target entries outside node_modules carry no
            // tarball; only installed packages are validated.
            if (!entryPath || !entryPath.startsWith('node_modules/') || entry.link === true) continue;
            const declaredName = typeof entry.name === 'string' && entry.name
                ? entry.name
                : entryPath.split('node_modules/').pop();

            // npm records packages packed inside a parent tarball with
            // `inBundle: true` and omits their resolved/integrity fields. The
            // parent's validated registry tarball and sha512 cover the bundle,
            // but only exempt entries the parent actually declares; otherwise
            // an arbitrary unresolvable package could bypass this gate by
            // asserting the flag in the lockfile.
            if (entry.inBundle === true) {
                const marker = '/node_modules/';
                const markerIndex = entryPath.lastIndexOf(marker);
                const parentPath = markerIndex === -1 ? '' : entryPath.slice(0, markerIndex);
                const parent = parentPath ? (lock.packages || {})[parentPath] : null;
                const bundled = parent?.bundleDependencies ?? parent?.bundledDependencies;
                if (Array.isArray(bundled) && bundled.includes(declaredName)) continue;
                errors.push(`${lockfilePath}: "${entryPath}" is marked inBundle but is not declared by its parent's bundleDependencies.`);
                continue;
            }

            const resolved = typeof entry.resolved === 'string' ? entry.resolved : '';
            if (!resolved.startsWith('https://')) {
                errors.push(`${lockfilePath}: "${entryPath}" does not resolve over HTTPS to the npm registry: ${resolved || '(no resolved URL)'}`);
                continue;
            }

            let url;
            try {
                url = new URL(resolved);
            } catch {
                errors.push(`${lockfilePath}: "${entryPath}" has an unparseable resolved URL: ${resolved}`);
                continue;
            }
            if (url.hostname !== registryHost) {
                errors.push(`${lockfilePath}: "${entryPath}" resolves outside https://${registryHost}: ${resolved}`);
                continue;
            }
            const version = typeof entry.version === 'string' ? entry.version : '';
            if (version && url.pathname !== expectedTarballPath(declaredName, version)) {
                errors.push(`${lockfilePath}: "${entryPath}" tarball path does not match ${declaredName}@${version}: ${resolved}`);
                continue;
            }
            // sha512 only — accepting weaker legacy digests is exactly what a
            // collision attack against a lockfile needs.
            if (!/^sha512-/.test(String(entry.integrity || ''))) {
                errors.push(`${lockfilePath}: "${entryPath}" is missing a sha512 integrity hash.`);
                continue;
            }
            checked += 1;
        }

        if (errors.length === before) {
            logs.push(`${lockfilePath}: ${checked} registry entr(ies) verified against https://${registryHost}.`);
        }
    }

    return { ok: errors.length === 0, logs, errors };
};
