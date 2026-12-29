#!/usr/bin/env node
// Documentation freshness, metadata, link, and machine-path gate.
//
// Active documentation opts in with a small header block after the title:
//
//   Status: active
//   Owner: security
//   Last reviewed: 2026-12-29
//   Review cadence: 90d
//
// Critical documents listed in config/docs-freshness.json must use that block
// with Status: active and must not exceed their review cadence. Legacy docs
// without metadata are reported as unclassified instead of failing all at once;
// any doc that adopts metadata is validated, and active metadata must stay
// within its review cadence.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_CONFIG_PATH = 'config/docs-freshness.json';
const DAY_MS = 24 * 60 * 60 * 1000;

const VALID_STATUSES = new Set(['active', 'needs-review', 'historical', 'retired']);
const VALID_CADENCE_DAYS = new Set([30, 90, 180, 365]);
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const METADATA_FIELDS = ['Status', 'Owner', 'Last reviewed', 'Review cadence'];
const METADATA_RE = /^(Status|Owner|Last reviewed|Review cadence):\s*(.*?)\s*$/;
const LOCAL_PATH_PATTERNS = [
    { label: 'Windows user path', re: /(^|[^A-Za-z0-9+.-])(?:\/?[A-Za-z]:[\\/])Users[\\/][^\\/\s)]+[\\/]/i },
    { label: 'Unix home path', re: /(^|[\s("'`])\/Users\/[^/\s)]+\// },
    { label: 'Unix home path', re: /(^|[\s("'`])\/home\/[^/\s)]+\// },
    { label: 'file URL', re: /\bfile:\/\/\//i },
];

const toPosix = (value) => value.split(path.sep).join('/');

const parseIsoDate = (value) => {
    if (!ISO_DATE_RE.test(value)) return null;
    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
        date.getUTCFullYear() !== year
        || date.getUTCMonth() !== month - 1
        || date.getUTCDate() !== day
    ) {
        return null;
    }
    return date;
};

const startOfUtcDay = (value) => {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) throw new Error(`Invalid date: ${value}`);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
};

const parseCadence = (value) => {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'none') return { raw: 'none', days: null };
    const match = /^(\d+)d$/.exec(normalized);
    if (!match) return null;
    const days = Number(match[1]);
    if (!VALID_CADENCE_DAYS.has(days)) return null;
    return { raw: `${days}d`, days };
};

export const extractMetadata = (text) => {
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
    const fields = {};
    const duplicates = [];
    let inFence = false;
    let fenceMarker = '';

    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        const trimmed = line.trim();

        if (/^#{2}\s/.test(trimmed)) break;

        const fence = /^(`{3,}|~{3,})/.exec(trimmed);
        if (fence) {
            if (!inFence) {
                inFence = true;
                fenceMarker = fence[1][0];
            } else if (fence[1][0] === fenceMarker) {
                inFence = false;
            }
            continue;
        }
        if (inFence) continue;

        const match = METADATA_RE.exec(trimmed);
        if (!match) continue;
        const [, key, value] = match;
        if (Object.prototype.hasOwnProperty.call(fields, key)) {
            duplicates.push(key);
            continue;
        }
        fields[key] = value;
    }

    const fieldCount = Object.keys(fields).length;
    const hasMetadata = Boolean(
        fields.Owner
        || fields['Last reviewed']
        || fields['Review cadence']
        || fieldCount >= 2,
    );
    return {
        fields: hasMetadata ? fields : {},
        duplicates: hasMetadata ? duplicates : [],
        hasMetadata,
    };
};

export const validateMetadata = (metadata, todayMs, relativePath, addIssue) => {
    const { fields, duplicates } = metadata;
    const result = {};

    for (const field of duplicates) {
        addIssue(relativePath, 'duplicate-metadata', `duplicate metadata field "${field}"`);
    }

    for (const field of METADATA_FIELDS) {
        if (!fields[field]) {
            addIssue(relativePath, 'incomplete-metadata', `metadata is missing "${field}"`);
        }
    }

    const status = (fields.Status || '').trim().toLowerCase();
    if (status && !VALID_STATUSES.has(status)) {
        addIssue(relativePath, 'invalid-status', `Status must be one of ${[...VALID_STATUSES].join(', ')}`);
    }
    result.status = status || null;

    const owner = (fields.Owner || '').trim();
    if (!owner) addIssue(relativePath, 'missing-owner', 'Owner must be non-empty');
    result.owner = owner || null;

    const reviewedRaw = (fields['Last reviewed'] || '').trim();
    const reviewedDate = reviewedRaw ? parseIsoDate(reviewedRaw) : null;
    if (reviewedRaw && !reviewedDate) {
        addIssue(relativePath, 'invalid-last-reviewed', `Last reviewed must be a real YYYY-MM-DD date, got "${reviewedRaw}"`);
    } else if (reviewedDate && reviewedDate.getTime() > todayMs) {
        addIssue(relativePath, 'future-last-reviewed', `Last reviewed ${reviewedRaw} is in the future`);
    }
    result.lastReviewed = reviewedDate ? reviewedRaw : null;

    const cadenceRaw = (fields['Review cadence'] || '').trim();
    const cadence = cadenceRaw ? parseCadence(cadenceRaw) : null;
    if (cadenceRaw && !cadence) {
        addIssue(relativePath, 'invalid-review-cadence', `Review cadence must be one of 30d, 90d, 180d, 365d, none (got "${cadenceRaw}")`);
    }
    if ((status === 'active' || status === 'needs-review') && cadence && cadence.days === null) {
        addIssue(relativePath, 'missing-review-cadence', `Status: ${status} requires a numeric review cadence`);
    }
    result.cadence = cadence ? cadence.raw : null;

    if (status === 'active' && reviewedDate && cadence && cadence.days !== null) {
        const dueMs = reviewedDate.getTime() + cadence.days * DAY_MS;
        result.dueDate = new Date(dueMs).toISOString().slice(0, 10);
        if (todayMs > dueMs) {
            addIssue(
                relativePath,
                'overdue-active-doc',
                `active document review is overdue (last reviewed ${reviewedRaw}, cadence ${cadence.raw}, due ${result.dueDate})`,
            );
        }
    }

    return result;
};

const walkMarkdown = (dir, root) => {
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (entry.name === 'node_modules' || entry.name === '.git') continue;
            out.push(...walkMarkdown(full, root));
        } else if (/\.(md|mdx)$/i.test(entry.name)) {
            out.push(toPosix(path.relative(root, full)));
        }
    }
    return out;
};

const listMarkdownFiles = (root, config) => {
    const files = new Set();
    const docsDir = path.join(root, 'docs');

    try {
        const tracked = execFileSync('git', ['-C', root, 'ls-files', '--', 'docs'], {
            encoding: 'utf8',
            timeout: 15000,
            stdio: ['ignore', 'pipe', 'ignore'],
        });
        const trackedDocs = tracked
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => /\.(md|mdx)$/i.test(line));
        if (trackedDocs.length > 0) trackedDocs.forEach((file) => files.add(toPosix(file)));
        else walkMarkdown(docsDir, root).forEach((file) => files.add(file));
    } catch {
        walkMarkdown(docsDir, root).forEach((file) => files.add(file));
    }

    for (const file of [...(config.rootDocs || []), ...(config.criticalDocs || [])]) {
        if (fs.existsSync(path.join(root, file))) files.add(toPosix(file));
    }
    for (const file of [...(config.retiredDocs || []), ...(config.historicalDocs || [])]) {
        if (fs.existsSync(path.join(root, file))) files.add(toPosix(file));
    }

    return [...files].sort((a, b) => a.localeCompare(b));
};

const isIgnoredDestination = (destination) => (
    /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(destination)
);

const normalizeDestination = (rawDestination) => {
    let destination = rawDestination.trim();
    if (destination.startsWith('<')) {
        const end = destination.indexOf('>');
        destination = end > 0 ? destination.slice(1, end) : destination;
    } else {
        const titleSplit = destination.match(/^(\S+)(?:\s+["'(].*)?$/);
        if (titleSplit) destination = titleSplit[1];
    }
    return destination;
};

const collectLinkDestinations = (text) => {
    const destinations = [];
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
    let inFence = false;
    let fenceMarker = '';

    const consider = (lineNumber, rawDestination) => {
        const normalized = normalizeDestination(rawDestination);
        if (!normalized || isIgnoredDestination(normalized)) return;
        if (/[<>]/.test(normalized) || normalized.includes('{{')) return;
        destinations.push({ lineNumber, destination: normalized });
    };

    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        const trimmed = line.trim();
        const fence = /^(`{3,}|~{3,})/.exec(trimmed);
        if (fence) {
            if (!inFence) {
                inFence = true;
                fenceMarker = fence[1][0];
            } else if (fence[1][0] === fenceMarker) {
                inFence = false;
            }
            continue;
        }
        if (inFence) continue;

        const MD_LINK_RE = /!?\[[^\]]*\]\(((?:[^()\n]|\([^()\n]*\))+)\)/g;
        for (const match of line.matchAll(MD_LINK_RE)) {
            consider(index + 1, match[1]);
        }

        const REF_LINK_RE = /^\s{0,3}\[[^\]]+\]:\s*(\S+)/;
        const refMatch = REF_LINK_RE.exec(line);
        if (refMatch) consider(index + 1, refMatch[1]);

        const HTML_LINK_RE = /\b(?:href|src)=["']([^"']+)["']/gi;
        for (const match of line.matchAll(HTML_LINK_RE)) {
            consider(index + 1, match[1]);
        }
    }

    return destinations;
};

const resolveRelativeTarget = (root, filePath, destination) => {
    const withoutSuffix = destination.split('#')[0].split('?')[0];
    if (!withoutSuffix) return null;
    let decoded = withoutSuffix;
    try {
        decoded = decodeURIComponent(withoutSuffix);
    } catch {
        // Keep the raw destination so the broken-link report still points at it.
    }
    if (decoded.startsWith('/')) {
        return path.join(root, decoded.replace(/^\/+/, ''));
    }
    return path.resolve(path.dirname(path.join(root, filePath)), decoded);
};

const auditContent = (root, relativePath, text, addIssue) => {
    for (const { lineNumber, destination } of collectLinkDestinations(text)) {
        const target = resolveRelativeTarget(root, relativePath, destination);
        if (!target) continue;
        if (!fs.existsSync(target)) {
            addIssue(relativePath, 'broken-relative-link', `broken relative link: ${destination}`, lineNumber);
        }
    }

    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        for (const { label, re } of LOCAL_PATH_PATTERNS) {
            if (re.test(line)) {
                addIssue(relativePath, 'machine-specific-path', `machine-specific ${label} found in documentation`, index + 1);
            }
        }
    }
};

export const auditDocs = ({ root = DEFAULT_ROOT, config, now = new Date() } = {}) => {
    const resolvedRoot = path.resolve(root);
    const loadedConfig = config || JSON.parse(
        fs.readFileSync(path.join(resolvedRoot, DEFAULT_CONFIG_PATH), 'utf8'),
    );
    const todayMs = startOfUtcDay(now);
    const files = listMarkdownFiles(resolvedRoot, loadedConfig);
    const issues = [];
    const addIssue = (file, code, message, line) => {
        issues.push({ file, code, message, ...(line ? { line } : {}) });
    };
    const stats = {
        filesScanned: files.length,
        metadataDocs: 0,
        active: [],
        needsReview: [],
        historical: [],
        retired: [],
        unclassified: [],
        criticalChecked: 0,
    };

    for (const relativePath of files) {
        const fullPath = path.join(resolvedRoot, relativePath);
        if (!fs.existsSync(fullPath)) continue;
        const text = fs.readFileSync(fullPath, 'utf8');

        auditContent(resolvedRoot, relativePath, text, addIssue);

        const metadata = extractMetadata(text);
        if (metadata.hasMetadata) {
            stats.metadataDocs += 1;
            const validated = validateMetadata(metadata, todayMs, relativePath, addIssue);
            if (validated.status === 'active') stats.active.push(relativePath);
            else if (validated.status === 'needs-review') stats.needsReview.push(relativePath);
            else if (validated.status === 'historical') stats.historical.push(relativePath);
            else if (validated.status === 'retired') stats.retired.push(relativePath);
        } else {
            stats.unclassified.push(relativePath);
        }
    }

    for (const criticalDoc of loadedConfig.criticalDocs || []) {
        stats.criticalChecked += 1;
        const fullPath = path.join(resolvedRoot, criticalDoc);
        if (!fs.existsSync(fullPath)) {
            addIssue(criticalDoc, 'missing-critical-doc', 'critical document is missing');
            continue;
        }
        const metadata = extractMetadata(fs.readFileSync(fullPath, 'utf8'));
        if (!metadata.hasMetadata) {
            addIssue(criticalDoc, 'critical-missing-metadata', 'critical document requires Status, Owner, Last reviewed, and Review cadence metadata');
            continue;
        }
        if ((metadata.fields.Status || '').trim().toLowerCase() !== 'active') {
            addIssue(criticalDoc, 'critical-not-active', 'critical document must declare Status: active');
        }
    }

    for (const retiredDoc of loadedConfig.retiredDocs || []) {
        const fullPath = path.join(resolvedRoot, retiredDoc);
        if (!fs.existsSync(fullPath)) {
            addIssue(retiredDoc, 'missing-retired-doc', 'listed retired document is missing');
            continue;
        }
        if (!/\bRETIRED\b/.test(fs.readFileSync(fullPath, 'utf8'))) {
            addIssue(retiredDoc, 'retired-banner-missing', 'retired document must retain a clear RETIRED banner');
        }
    }

    for (const historicalDoc of loadedConfig.historicalDocs || []) {
        const fullPath = path.join(resolvedRoot, historicalDoc);
        if (!fs.existsSync(fullPath)) {
            addIssue(historicalDoc, 'missing-historical-doc', 'listed historical document is missing');
            continue;
        }
        const metadata = extractMetadata(fs.readFileSync(fullPath, 'utf8'));
        if ((metadata.fields.Status || '').trim().toLowerCase() !== 'historical') {
            addIssue(historicalDoc, 'historical-status-missing', 'listed historical document must declare Status: historical');
        }
    }

    issues.sort((a, b) => (
        a.file.localeCompare(b.file)
        || (a.line || 0) - (b.line || 0)
        || a.code.localeCompare(b.code)
        || a.message.localeCompare(b.message)
    ));

    return {
        checkedAt: new Date(todayMs).toISOString().slice(0, 10),
        root: resolvedRoot,
        files,
        issues,
        stats,
    };
};

const parseCliArgs = (argv) => {
    const options = {
        root: process.env.DOCS_CHECK_ROOT ? path.resolve(process.env.DOCS_CHECK_ROOT) : DEFAULT_ROOT,
        now: new Date(),
        json: false,
    };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--json') options.json = true;
        else if (arg === '--root' && argv[index + 1]) {
            options.root = path.resolve(argv[index + 1]);
            index += 1;
        } else if (arg === '--today' && argv[index + 1]) {
            options.now = argv[index + 1];
            index += 1;
        }
    }
    return options;
};

const main = () => {
    const options = parseCliArgs(process.argv.slice(2));
    const result = auditDocs(options);

    if (options.json) {
        console.log(JSON.stringify(result, null, 2));
    } else {
        for (const issue of result.issues) {
            const location = issue.line ? `${issue.file}:${issue.line}` : issue.file;
            console.error(`[docs:check] ${location}: ${issue.message} (${issue.code})`);
        }
        const { stats } = result;
        console.log(
            `[docs:check] scanned ${stats.filesScanned} files; `
            + `critical=${stats.criticalChecked}, active=${stats.active.length}, `
            + `needs-review=${stats.needsReview.length}, historical=${stats.historical.length}, `
            + `retired=${stats.retired.length}, unclassified=${stats.unclassified.length}, `
            + `issues=${result.issues.length}`,
        );
    }

    if (result.issues.length > 0) process.exitCode = 1;
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main();
}
