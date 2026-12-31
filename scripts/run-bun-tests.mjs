#!/usr/bin/env bun
// Run explicit test files under `bun test`.
//
// Bun test treats positional arguments as substring filters, not exact paths.
// Expanding the requested globs ourselves and passing the resolved files keeps
// the run scoped to the intended suites. If no file matches, fail instead of
// letting bun test fall back to discovering the whole repository.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const extraArgs = [];
const patterns = [];
for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--') {
        extraArgs.push(...args.slice(i + 1));
        break;
    }
    patterns.push(args[i]);
}

if (patterns.length === 0) {
    console.error('[run-bun-tests] usage: bun scripts/run-bun-tests.mjs <glob> [more globs...] [-- extra bun test args]');
    process.exit(1);
}

const containsWildcard = (value) => /[*?[\]{}]/.test(value);
const normalize = (value) => value.split(path.sep).join('/');

const globToRegExp = (pattern) => {
    const normalized = normalize(pattern);
    let source = '^';
    for (let i = 0; i < normalized.length; i += 1) {
        const char = normalized[i];
        if (char === '*') {
            if (normalized[i + 1] === '*') {
                i += 1;
                if (normalized[i + 1] === '/') {
                    i += 1;
                    source += '(?:.*/)?';
                } else {
                    source += '.*';
                }
            } else {
                source += '[^/]*';
            }
        } else if (char === '?') {
            source += '[^/]';
        } else if (char === '{') {
            const close = normalized.indexOf('}', i);
            if (close === -1) {
                source += '\\{';
            } else {
                const options = normalized.slice(i + 1, close).split(',').map((option) => option.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
                source += `(?:${options.join('|')})`;
                i = close;
            }
        } else {
            source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        }
    }
    source += '$';
    return new RegExp(source);
};

const walk = (directory, files) => {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue;
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(fullPath, files);
        else if (entry.isFile()) files.push(normalize(path.relative(repoRoot, fullPath)));
    }
};

const allFiles = [];
walk(repoRoot, allFiles);

const selected = new Set();
for (const pattern of patterns) {
    const normalized = normalize(pattern);
    if (!containsWildcard(normalized)) {
        const absolute = path.resolve(repoRoot, normalized);
        if (!fs.existsSync(absolute)) {
            console.error(`[run-bun-tests] No test file found for pattern: ${pattern}`);
            process.exit(1);
        }
        selected.add(normalize(path.relative(repoRoot, absolute)));
        continue;
    }
    const matcher = globToRegExp(normalized);
    const matches = allFiles.filter((file) => matcher.test(file));
    if (matches.length === 0) {
        console.error(`[run-bun-tests] No test files matched pattern: ${pattern}`);
        process.exit(1);
    }
    for (const match of matches) selected.add(match);
}

const testFiles = [...selected].sort().map((file) => `./${file}`);
const command = process.versions.bun ? process.execPath : (process.platform === 'win32' ? 'bun.exe' : 'bun');
const result = spawnSync(command, ['test', ...testFiles, ...extraArgs], {
    cwd: repoRoot,
    stdio: 'inherit',
    env: process.env,
});
if (result.error) {
    console.error(`[run-bun-tests] Failed to spawn bun test: ${result.error.message}`);
    process.exit(1);
}
process.exit(result.status ?? 1);
