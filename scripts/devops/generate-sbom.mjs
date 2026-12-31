#!/usr/bin/env bun
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractLockedPackages, parseLockfileText } from '../../packages/supply-chain-gates/lib/lockfile.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const outputDir = path.join(repoRoot, 'security-reports');
fs.mkdirSync(outputDir, { recursive: true });

const workspaces = [
  { name: 'root', cwd: repoRoot },
  { name: 'app', cwd: path.join(repoRoot, 'app') },
  { name: 'server', cwd: path.join(repoRoot, 'server') },
];

for (const workspace of workspaces) {
  const lockfilePath = path.join(workspace.cwd, 'bun.lock');
  if (!fs.existsSync(lockfilePath)) {
    console.log(`Skipping ${workspace.name}: bun.lock not found`);
    continue;
  }

  const lockfile = parseLockfileText(fs.readFileSync(lockfilePath, 'utf8'), lockfilePath);
  const rootPackagePath = path.join(workspace.cwd, 'package.json');
  const rootPackage = fs.existsSync(rootPackagePath)
    ? JSON.parse(fs.readFileSync(rootPackagePath, 'utf8'))
    : {};
  const sbom = JSON.stringify(buildCycloneDxFromBunLock(lockfile, workspace, rootPackage), null, 2);

  const outputPath = path.join(outputDir, `sbom-${workspace.name}.json`);
  fs.writeFileSync(outputPath, sbom);
  console.log(`Wrote ${path.relative(repoRoot, outputPath)}`);
}

function buildCycloneDxFromBunLock(lockfile, workspace, rootPackage) {
  const components = [];
  const seen = new Set();

  for (const entry of extractLockedPackages(lockfile)) {
    const { name, version } = entry;
    if (!name || !version) continue;

    const key = `${name}@${version}`;
    if (seen.has(key)) continue;
    seen.add(key);

    components.push({
      type: 'library',
      'bom-ref': `pkg:npm/${encodePurlName(name)}@${version}`,
      name,
      version,
      purl: `pkg:npm/${encodePurlName(name)}@${version}`,
    });
  }

  components.sort((left, right) => left.name.localeCompare(right.name) || left.version.localeCompare(right.version));

  const rootName = rootPackage.name || path.basename(workspace.cwd);
  const rootVersion = rootPackage.version || '0.0.0';
  const serialHash = crypto
    .createHash('sha256')
    .update(`${workspace.name}:${rootName}:${rootVersion}`)
    .digest('hex');

  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    serialNumber: `urn:uuid:${[
      serialHash.slice(0, 8),
      serialHash.slice(8, 12),
      serialHash.slice(12, 16),
      serialHash.slice(16, 20),
      serialHash.slice(20, 32),
    ].join('-')}`,
    version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      tools: [
        {
          vendor: 'Aura',
          name: 'bun-lock-cyclonedx',
          version: '1.0.0',
        },
      ],
      component: {
        type: 'application',
        name: rootName,
        version: rootVersion,
      },
    },
    components,
  };
}

function encodePurlName(name) {
  return name
    .split('/')
    .map((part) => encodeURIComponent(part))
    .join('/');
}
