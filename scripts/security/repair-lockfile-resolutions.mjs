#!/usr/bin/env bun
// Repair a Bun lockfile whose registry entries lost their sha512 integrity
// metadata. Fetches the registry metadata for each pinned version and fills
// the integrity hash in place. NO version is changed; entries that already
// carry sha512 integrity are left untouched.
//
// Usage: bun scripts/security/repair-lockfile-resolutions.mjs [--write]
//   Without --write: dry run, reports what would be repaired.

import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    isBunLockfile,
    parseBunPackageId,
    parseLockfileText,
} from '../../packages/supply-chain-gates/lib/lockfile.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const WRITE = process.argv.includes('--write');
const REGISTRY = 'https://registry.npmjs.org';
const FETCH_TIMEOUT_MS = 20000;
const FETCH_RETRIES = 3;
const FETCH_CONCURRENCY = 10;

const WORKSPACES = ['bun.lock', 'app/bun.lock', 'server/bun.lock'];

const fail = (messages) => {
    for (const message of messages) console.error(`[security:repair-lockfile] ${message}`);
    process.exit(1);
};

const fetchMetadata = async (name) => {
    const url = `${REGISTRY}/${encodeURIComponent(name).replace(/^%40/, '@')}`;
    let lastError = null;
    for (let attempt = 1; attempt <= FETCH_RETRIES; attempt += 1) {
        try {
            const response = await fetch(url, {
                headers: { accept: 'application/vnd.npm.install-v1+json' },
                signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
            });
            if (!response.ok) throw new Error(`registry responded ${response.status}`);
            return await response.json();
        } catch (error) {
            lastError = error;
            await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
        }
    }
    throw new Error(`registry lookup failed for ${name}: ${lastError?.message}`);
};

const repairLockfile = async (lockfilePath) => {
    const fullPath = join(repoRoot, lockfilePath);
    const lock = parseLockfileText(readFileSync(fullPath, 'utf8'), lockfilePath);
    if (!isBunLockfile(lock)) {
        fail([`${lockfilePath}: expected a Bun text lockfile.`]);
    }
    const repairs = [];
    const queue = [];

    for (const [entryPath, raw] of Object.entries(lock.packages || {})) {
        if (!Array.isArray(raw)) continue;
        const meta = raw.slice(1).find((value) => value && typeof value === 'object' && !Array.isArray(value)) || {};
        if (meta.bundled === true) continue;
        const parsed = parseBunPackageId(String(raw[0] || ''));
        if (parsed.spec.startsWith('file:')) continue;
        if (raw.slice(1).some((value) => typeof value === 'string' && /^sha512-/.test(value))) continue;
        if (!parsed.version || !parsed.name) {
            fail([`${lockfilePath}: "${entryPath}" has neither sha512 integrity nor a registry version to repair from.`]);
        }
        queue.push({ entryPath, raw, name: parsed.name, version: parsed.version });
    }

    console.log(`[security:repair-lockfile] ${lockfilePath}: ${queue.length} entr(ies) need sha512 integrity.`);

    const workers = Array.from({ length: Math.min(FETCH_CONCURRENCY, queue.length || 1) }, async () => {
        while (queue.length) {
            const item = queue.shift();
            const packument = await fetchMetadata(item.name);
            const manifest = packument?.versions?.[item.version];
            if (!manifest?.dist?.tarball || !manifest?.dist?.integrity) {
                fail([`${lockfilePath}: "${item.entryPath}" — registry has no dist metadata for ${item.name}@${item.version}.`]);
            }
            const expectedTarball = `/${item.name}/-/${item.name.startsWith('@') ? item.name.split('/')[1] : item.name}-${item.version}.tgz`;
            const tarball = new URL(manifest.dist.tarball);
            if (tarball.hostname !== 'registry.npmjs.org' || tarball.pathname !== expectedTarball) {
                fail([`${lockfilePath}: "${item.entryPath}" — registry tarball ${manifest.dist.tarball} does not match the official registry path for ${item.name}@${item.version}.`]);
            }
            if (!/^sha512-/.test(String(manifest.dist.integrity))) {
                fail([`${lockfilePath}: "${item.entryPath}" — registry integrity is not sha512 for ${item.name}@${item.version}.`]);
            }
            item.raw.push(manifest.dist.integrity);
            repairs.push(item.entryPath);
        }
    });
    await Promise.all(workers);

    if (WRITE && repairs.length) {
        writeFileSync(fullPath, `${JSON.stringify(lock, null, 2)}\n`);
    }
    console.log(`[security:repair-lockfile] ${lockfilePath}: ${repairs.length} entr(ies) ${WRITE ? 'repaired and written' : 'would be repaired (dry run)'}.`);
    return repairs.length;
};

let total = 0;
for (const lockfilePath of WORKSPACES) total += await repairLockfile(lockfilePath);
if (!total) {
    console.log('[security:repair-lockfile] Nothing to repair — all registry entries carry sha512 integrity.');
} else if (!WRITE) {
    console.log('[security:repair-lockfile] Re-run with --write to apply.');
} else {
    console.log(`[security:repair-lockfile] DONE — ${total} entr(ies) repaired across the lockfiles. Run the registry lint to verify.`);
}
