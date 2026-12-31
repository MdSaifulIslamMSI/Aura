#!/usr/bin/env bun
'use strict';

// Bun lockfiles do not record npm deprecation metadata, so this gate reads
// each locked registry version from the official registry's abbreviated
// packument and fails when a deprecated package is present. The registry
// lookup is fail-closed: a network/registry failure is an error, never a pass.

const fs = require('fs');
const path = require('path');

const rootDir = path.resolve(__dirname, '..');
const lockfiles = [
  'bun.lock',
  path.join('app', 'bun.lock'),
  path.join('server', 'bun.lock'),
];
const REGISTRY = 'https://registry.npmjs.org';
const FETCH_TIMEOUT_MS = 20000;
const FETCH_RETRIES = 3;
const FETCH_CONCURRENCY = 8;

// Accepted deprecations: upstream-deprecated packages we intentionally keep
// until a tracked migration lands. Keyed by `${lockfile} :: ${packageKey}`.
// Removing an entry requires completing the migration, not silencing the gate.
const acceptedDeprecations = new Map([
  [
    'server/bun.lock :: prom-client',
    'prom-client is deprecated upstream in favor of @prometheus-io/client. ' +
      'The metrics surface (metrics middleware, telemetry services) spans 8 modules; ' +
      'migration is tracked as dedicated follow-up work, not bundled with dependency refreshes.',
  ],
]);

const fetchPackument = async (name) => {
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
  throw new Error(`registry lookup failed for ${name}: ${lastError?.message || 'unknown error'}`);
};

const main = async () => {
  const { extractLockedPackages, parseLockfileText } = await import(
    '../packages/supply-chain-gates/lib/lockfile.mjs'
  );

  const findings = [];
  const missing = [];
  const occurrences = [];
  const seenOccurrence = new Set();

  for (const lockfile of lockfiles) {
    const absolutePath = path.join(rootDir, lockfile);
    if (!fs.existsSync(absolutePath)) {
      missing.push(lockfile);
      continue;
    }
    const lock = parseLockfileText(fs.readFileSync(absolutePath, 'utf8'), lockfile);
    const lockfileKey = lockfile.split(path.sep).join('/');
    for (const entry of extractLockedPackages(lock)) {
      if (!entry.name || !entry.version) continue;
      if (String(entry.spec || '').startsWith('file:')) continue;
      const occurrenceKey = `${lockfileKey}::${entry.key}::${entry.version}`;
      if (seenOccurrence.has(occurrenceKey)) continue;
      seenOccurrence.add(occurrenceKey);
      occurrences.push({
        lockfile,
        lockfileKey,
        packagePath: entry.key,
        name: entry.name,
        version: entry.version,
      });
    }
  }

  if (missing.length > 0) {
    console.error('[security] Missing expected Bun lockfiles:');
    for (const lockfile of missing) {
      console.error(`- ${lockfile}`);
    }
    process.exit(1);
  }

  const names = [...new Set(occurrences.map((occurrence) => occurrence.name))];
  const packuments = new Map();
  const failures = [];
  const queue = [...names];
  const workers = Array.from({ length: Math.min(FETCH_CONCURRENCY, queue.length || 1) }, async () => {
    while (queue.length) {
      const name = queue.shift();
      try {
        packuments.set(name, await fetchPackument(name));
      } catch (error) {
        failures.push(String(error.message || error));
      }
    }
  });
  await Promise.all(workers);

  if (failures.length > 0) {
    console.error('[security] Unable to verify lockfile deprecations:');
    for (const failure of failures) {
      console.error(`- ${failure}`);
    }
    process.exit(1);
  }

  for (const occurrence of occurrences) {
    const manifest = packuments.get(occurrence.name)?.versions?.[occurrence.version];
    if (!manifest) {
      findings.push({
        ...occurrence,
        message: `registry metadata has no version ${occurrence.name}@${occurrence.version}`,
      });
      continue;
    }
    if (!manifest.deprecated) continue;

    const accepted =
      acceptedDeprecations.get(`${occurrence.lockfileKey} :: ${occurrence.packagePath}`) ||
      acceptedDeprecations.get(`* :: ${occurrence.packagePath}`);
    if (accepted) continue;

    findings.push({
      ...occurrence,
      message: manifest.deprecated,
    });
  }

  if (findings.length > 0) {
    console.error('[security] Deprecated packages are present in Bun lockfiles:');
    for (const finding of findings) {
      console.error(`- ${finding.lockfile.split(path.sep).join('/')} :: ${finding.packagePath}@${finding.version}`);
      console.error(`  ${finding.message}`);
    }
    process.exit(1);
  }

  console.log(
    `[security] Deprecated package gate passed for ${lockfiles.length} Bun lockfiles ` +
    `(${occurrences.length} locked package version(s) checked).`
  );
};

main().catch((error) => {
  console.error(`[security] Deprecated package gate failed: ${error?.stack || error}`);
  process.exit(1);
});
