import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { auditDocs, extractMetadata } from './check-docs-freshness.mjs';

const TODAY = '2026-12-29';

const writeDoc = (root, relativePath, content) => {
    const fullPath = path.join(root, relativePath);
    mkdirSync(path.dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
};

const withFixture = (callback) => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'aura-docs-check-'));
    try {
        callback(root);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
};

const baseConfig = (overrides = {}) => ({
    schemaVersion: 1,
    rootDocs: [],
    criticalDocs: [],
    retiredDocs: [],
    historicalDocs: [],
    ...overrides,
});

test('extractMetadata reads the contract block after the title', () => {
    const metadata = extractMetadata([
        '# Example',
        '',
        'Status: active',
        'Owner: security',
        'Last reviewed: 2026-12-29',
        'Review cadence: 90d',
        '',
        'Body',
    ].join('\n'));

    assert.equal(metadata.hasMetadata, true);
    assert.deepEqual(metadata.fields, {
        Status: 'active',
        Owner: 'security',
        'Last reviewed': '2026-12-29',
        'Review cadence': '90d',
    });
    assert.deepEqual(metadata.duplicates, []);
});

test('valid active critical document passes', () => {
    withFixture((root) => {
        writeDoc(root, 'docs/critical.md', [
            '# Critical',
            '',
            'Status: active',
            'Owner: security',
            'Last reviewed: 2026-12-20',
            'Review cadence: 90d',
            '',
            'See [sibling](./sibling.md).',
        ].join('\n'));
        writeDoc(root, 'docs/sibling.md', '# Sibling\n');

        const result = auditDocs({
            root,
            config: baseConfig({ criticalDocs: ['docs/critical.md'] }),
            now: TODAY,
        });

        assert.deepEqual(result.issues, []);
        assert.equal(result.stats.active.includes('docs/critical.md'), true);
    });
});

test('critical document missing metadata fails', () => {
    withFixture((root) => {
        writeDoc(root, 'docs/critical.md', '# Critical\n\nLegacy body.\n');

        const result = auditDocs({
            root,
            config: baseConfig({ criticalDocs: ['docs/critical.md'] }),
            now: TODAY,
        });

        assert.equal(result.issues.some((issue) => issue.code === 'critical-missing-metadata'), true);
    });
});

test('active document past its review cadence fails', () => {
    withFixture((root) => {
        writeDoc(root, 'docs/old.md', [
            '# Old',
            '',
            'Status: active',
            'Owner: security',
            'Last reviewed: 2026-01-01',
            'Review cadence: 90d',
        ].join('\n'));

        const result = auditDocs({
            root,
            config: baseConfig({ criticalDocs: ['docs/old.md'] }),
            now: TODAY,
        });

        assert.equal(result.issues.some((issue) => issue.code === 'overdue-active-doc'), true);
    });
});

test('needs-review and historical documents are allowed but reported', () => {
    withFixture((root) => {
        writeDoc(root, 'docs/needs-review.md', [
            '# Needs Review',
            '',
            'Status: needs-review',
            'Owner: security',
            'Last reviewed: 2026-05-25',
            'Review cadence: 180d',
        ].join('\n'));
        writeDoc(root, 'docs/historical.md', [
            '# Historical',
            '',
            'Status: historical',
            'Owner: security',
            'Last reviewed: 2026-07-23',
            'Review cadence: none',
        ].join('\n'));

        const result = auditDocs({
            root,
            config: baseConfig({ historicalDocs: ['docs/historical.md'] }),
            now: TODAY,
        });

        assert.deepEqual(result.issues, []);
        assert.deepEqual(result.stats.needsReview, ['docs/needs-review.md']);
        assert.deepEqual(result.stats.historical, ['docs/historical.md']);
    });
});

test('broken relative links and machine-specific paths fail', () => {
    withFixture((root) => {
        writeDoc(root, 'docs/doc.md', [
            '# Doc',
            '',
            'Broken: [missing](./missing.md).',
            'Absolute: [local](/c:/Users/someone/project/server/index.js).',
        ].join('\n'));

        const result = auditDocs({
            root,
            config: baseConfig(),
            now: TODAY,
        });

        assert.equal(result.issues.some((issue) => issue.code === 'broken-relative-link'), true);
        assert.equal(result.issues.some((issue) => issue.code === 'machine-specific-path'), true);
    });
});

test('links in code fences and external or anchor links are ignored', () => {
    withFixture((root) => {
        writeDoc(root, 'docs/doc.md', [
            '# Doc',
            '',
            '[external](https://example.com) and [anchor](#section).',
            '',
            '```md',
            '[example](./does-not-exist.md)',
            '```',
            '',
            '## Section',
        ].join('\n'));

        const result = auditDocs({
            root,
            config: baseConfig(),
            now: TODAY,
        });

        assert.deepEqual(result.issues, []);
    });
});

test('machine-specific paths inside code fences still fail', () => {
    withFixture((root) => {
        writeDoc(root, 'docs/doc.md', [
            '# Doc',
            '',
            '```sh',
            'cd C:\\Users\\someone\\project',
            '```',
        ].join('\n'));

        const result = auditDocs({
            root,
            config: baseConfig(),
            now: TODAY,
        });

        assert.equal(result.issues.some((issue) => issue.code === 'machine-specific-path'), true);
    });
});

test('a lone Status line is not treated as documentation metadata', () => {
    const metadata = extractMetadata('# Audit\n\nStatus: pass\n\n## Checks\n');
    assert.equal(metadata.hasMetadata, false);
});

test('retired documents require a RETIRED banner', () => {
    withFixture((root) => {
        writeDoc(root, 'docs/retired.md', '# Retired\n\nThis lane is gone.\n');

        const result = auditDocs({
            root,
            config: baseConfig({ retiredDocs: ['docs/retired.md'] }),
            now: TODAY,
        });

        assert.equal(result.issues.some((issue) => issue.code === 'retired-banner-missing'), true);
    });
});
