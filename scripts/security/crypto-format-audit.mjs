#!/usr/bin/env node
// Audits crypto-format-registry.json against the actual repository.
//
// The failure this exists to prevent: a key-derivation format ships, is frozen
// "for reads only" in a code comment, and then sits there forever at whatever
// cost it was written with. Every one of those paths is individually invisible —
// the comment looks like diligence — and collectively they are the dominant
// source of long-lived crypto debt.
//
// So the registry is not documentation. This script makes it load-bearing:
//
//   1. Every registered format must point at a file that exists. A registry that
//      drifts from the code is worse than none, because it reads as verified.
//   2. Every LEGACY_READ format must declare retireAfter AND migrationTrigger.
//      "Frozen for reads only" without a retirement route is a permanent
//      liability and is rejected here.
//   3. Every legacy key-derivation site found in production code must be
//      registered. An unregistered frozen derivation is a hard failure.
//   4. A LEGACY_READ format whose retireAfter has passed is a hard failure.
//      Once the admin-security v1 grant-hash deadline passes, its legacy read
//      branch and the ADMIN_SECURITY_HASH_LEGACY_V1_READ=true default/template
//      must be gone too; changing the registry status alone is not a drain.
//
// Usage: node scripts/security/crypto-format-audit.mjs [--json] [--root <dir>] [--now <ISO date>]
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultRoot = path.resolve(scriptDir, '..', '..');
const REGISTRY_RELATIVE_PATH = 'config/security/crypto-format-registry.json';

const VALID_STATUSES = new Set(['ACTIVE', 'LEGACY_READ', 'RETIRED']);

const parseArgs = (argv) => {
    let root = defaultRoot;
    let json = false;
    let now = null;
    for (let i = 0; i < argv.length; i += 1) {
        if (argv[i] === '--root') {
            root = path.resolve(argv[i + 1] || defaultRoot);
            i += 1;
        } else if (argv[i] === '--now') {
            now = argv[i + 1];
            if (!now) throw new Error('--now requires an ISO date or timestamp');
            i += 1;
        } else if (argv[i] === '--json') {
            json = true;
        }
    }
    return { root, now, json: json || !argv.includes('--quiet') };
};

const ADMIN_GRANT_HASH_V1_ID = 'hmac.admin-security.grant-hash.v1';
const ADMIN_GRANT_HASH_V1_DEFAULT_IMPLEMENTATION = 'server/services/adminRecoveryGrantService.js';
// Fallback only if the registry entry or its tombstone drops retireAfter; the
// registry date wins when present so the deadline has one documented source.
const ADMIN_GRANT_HASH_V1_FALLBACK_RETIRE_AFTER = '2027-03-31';
const ADMIN_HASH_CONFIG_RELATIVE = 'server/config/adminSecurityConfig.js';
// Files that must stop defaulting to or forcing the v1 read flag after the
// dated drain deadline. Missing files in a temp fixture root are ignored.
const ADMIN_LEGACY_FLAG_FILES = [
    ADMIN_HASH_CONFIG_RELATIVE,
    'server/.env.example',
    'config/environments/production.example.env',
    'config/environments/staging.example.env',
    'scripts/staging/03b-put-admin-security-ssm-params.sh',
    'scripts/staging/07-deploy-compose.sh',
];
const ADMIN_LEGACY_READ_PATH_MARKERS = [
    { label: 'HASH_PROFILE_V1', regex: /\bHASH_PROFILE_V1\b/ },
    { label: 'hashLegacyV1Read', regex: /\bhashLegacyV1Read\b/ },
    { label: 'Frozen v1 grant-hash branch', regex: /Frozen:\s*legacy v1 admin grant/i },
];

const endOfIsoDay = (value) => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || '').trim());
    if (!match) return null;
    const isoDate = `${match[1]}-${match[2]}-${match[3]}`;
    const date = new Date(`${isoDate}T23:59:59.999Z`);
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== isoDate) return null;
    return date;
};

const resolveAuditNow = (now) => {
    if (now === undefined || now === null || now === '') return new Date();
    const date = now instanceof Date ? new Date(now.getTime()) : new Date(now);
    if (Number.isNaN(date.getTime())) throw new Error(`Invalid audit clock value: ${now}`);
    return date;
};

const readTextIfPresent = (root, relativePath) => {
    const absolute = path.join(root, relativePath);
    if (!existsSync(absolute)) return null;
    try {
        return readFileSync(absolute, 'utf8');
    } catch {
        return null;
    }
};

const findAdminLegacyFlagSites = (content) => {
    const sites = [];
    const lines = content.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
        if (!line.includes('ADMIN_SECURITY_HASH_LEGACY_V1_READ')) continue;
        if (/\btrue\b/i.test(line)) {
            sites.push({ line: index + 1, text: trimmed.slice(0, 160) });
        }
    }
    return sites;
};

// Markers that a derivation is frozen for reads only. A site carrying one of
// these must appear in the registry as LEGACY_READ (or RETIRED).
// The `m` flag matters: this is tested against whole-file content, so without
// it `^` anchors at offset 0 only and no frozen marker is ever detected.
const LEGACY_KDF_MARKERS = [
    { label: 'frozen-derivation', regex: /^\s*(?:\/\/|\*)?\s*(?:Frozen|frozen)\s*:/m },
];

const LEGACY_KDF_PATTERNS = [
    {
        id: 'scrypt-literal-salt',
        // scryptSync(<anything-without-comma>, '<literal>', keylen) with no
        // options object: a fixed salt and Node's default cost. Note the first
        // argument class is [^,]+ and not [^,()]+ — real call sites pass
        // expressions like String(s || ''), which a paren-free class silently
        // skips. This exact shape is behind three separate findings.
        regex: /scryptSync\(\s*[^,]+,\s*(['"`][^'"`]*['"`])\s*,\s*\d+\s*[,)]/,
        recommendation: 'scrypt with a literal salt and no explicit cost params. Use a per-record random salt and pin {N,r,p,maxmem}, or derive via HKDF (server/utils/cryptoKdf.js).',
    },
    {
        id: 'bare-sha256-kdf',
        // createHash('sha256'|'sha512').update(<secret-ish>) used as a key
        // derivation. Single compression round: no extract step, no salt, no
        // work factor, so an operator-chosen secret is dictionary-attackable
        // against a captured ciphertext via the GCM auth-tag oracle.
        regex: /createHash\(\s*['"](?:sha256|sha512)['"]\s*\)\s*\.update\(\s*[^)]*(?:SECRET|secret|_KEY|\bKEY\b|\bkey\b|getSecret|password|PASSWORD|process\.env)/,
        recommendation: 'A bare SHA-256 over a secret is not a KDF (no extract step, no work factor). Use HKDF for high-entropy secrets or scrypt for passphrase input.',
    },
];

const PRODUCTION_PREFIXES = ['server/', 'scripts/production/', 'infra/', 'desktop/', 'gateway/', 'app/src/'];

const EXCLUDED_PARTS = new Set([
    'node_modules', 'tests', 'test', '__tests__', 'dist', 'build', 'coverage',
    '.git', 'reports', 'fixtures', 'scripts/security', 'docs',
]);

const isProductionPath = (relativePath) => {
    if (EXCLUDED_PARTS.has(relativePath.split('/').pop())) return false;
    if (/(?:^|\/)(?:tests?|__tests__|fixtures)\//i.test(relativePath)) return false;
    if (/\.test\.[cm]?[jt]sx?$/.test(relativePath)) return false;
    if (/^scripts\/i18n\//.test(relativePath)) return false;
    return PRODUCTION_PREFIXES.some((prefix) => relativePath.startsWith(prefix));
};

const walk = (dir, out = []) => {
    let entries;
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    } catch {
        return out;
    }
    for (const entry of entries) {
        if (entry.name.startsWith('.') && entry.name !== '.github') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (EXCLUDED_PARTS.has(entry.name)) continue;
            walk(full, out);
        } else if (/\.(?:[cm]?js|ts)$/.test(entry.name)) {
            out.push(full);
        }
    }
    return out;
};

// Detection runs against whole-file content rather than line by line: the OTP
// flow-token legacy derivation is
//     createHash('sha256')
//         .update(`${getSecret()}:${CONTEXT}`)
//         .digest();
// which a per-line scan cannot see. Identifier uses are excluded explicitly,
// since a truncated digest (keyFingerprint, correlation id, content bucket) is
// not key material — the same distinction the PQC allowlist already draws for
// catalogArtworkService.js and productImageResolver.js.
const SECRET_ARGUMENT = /(?:SECRET|secret|_KEY|\bKEY\b|\bkey\b|getSecret|password|PASSWORD|process\.env)/;
const IDENTIFIER_USE = /\.\s*slice\s*\(|\bFingerprint\b|\bfingerprint\b|\bCorrelationId\b|\bcorrelationId\b/;

const findLegacyKdfSites = (content) => {
    const sites = [];
    const lineAt = (index) => content.slice(0, index).split(/\r?\n/).length;

    // The signal is NOT "literal salt" — it is "three-argument scrypt", which
    // means no options object and therefore Node's default N=16384 regardless of
    // whether the salt is a string literal, a named constant, or a parameter.
    // Matching the literal form alone missed three of the four real sites in
    // this repo, because two pass a constant and one passes a variable.
    // A pinned four-argument call correctly does not match.
    const scryptRe = /scryptSync\(\s*[^,]+,\s*[^,]+,\s*[^,)]+\s*\)/g;
    for (const match of content.matchAll(scryptRe)) {
        sites.push({ line: lineAt(match.index), pattern: 'scrypt-literal-salt', text: match[0].trim().slice(0, 160) });
    }

    // Bare SHA-256/SHA-512 key derivation, possibly spanning several lines.
    // `.digest()` with no encoding argument is the common form and must match,
    // so the encoding argument is optional. Group 3 captures everything between
    // .update(...) and .digest(, group 4 everything after it — the identifier
    // tell (.slice(0,16) into a keyFingerprint) lives in group 4.
    const hashRe = /createHash\(\s*['"](?:sha256|sha512)['"]\s*\)([\s\S]{0,240}?)\.update\(\s*([^)]{0,200}?)\)\s*([\s\S]{0,160}?)\.digest\(\s*(?:['"][^'"]*['"]\s*)?\)([\s\S]{0,160}?)(?:;|\n\s*\n)/g;
    for (const match of content.matchAll(hashRe)) {
        const argument = match[2] || '';
        const surrounding = `${match[3] || ''}${match[4] || ''}`;
        if (!SECRET_ARGUMENT.test(argument)) continue;
        if (IDENTIFIER_USE.test(surrounding)) continue;
        sites.push({
            line: lineAt(match.index),
            pattern: 'bare-sha256-kdf',
            text: `${match[0]}...`.trim().slice(0, 160).replace(/\s+/g, ' '),
        });
    }

    return sites;
};

export const auditCryptoFormats = ({ root = defaultRoot, now } = {}) => {
    const registryPath = path.join(root, REGISTRY_RELATIVE_PATH);
    const evaluatedAt = resolveAuditNow(now);
    const evaluatedAtIso = evaluatedAt.toISOString();
    const findings = [];
    const add = (severity, code, message, evidence) => findings.push({ severity, code, message, evidence });
    let overdueLegacy = 0;

    let registry;
    try {
        registry = JSON.parse(readFileSync(registryPath, 'utf8'));
    } catch (error) {
        return {
            status: 'fail',
            evaluatedAt: evaluatedAtIso,
            findings: [{
                severity: 'blocker',
                code: 'registry_unreadable',
                message: `Cannot read ${REGISTRY_RELATIVE_PATH}: ${error.message}`,
                evidence: { file: REGISTRY_RELATIVE_PATH },
            }],
            summary: { total: 0, active: 0, legacyRead: 0, retired: 0, overdueLegacy: 0, blockers: 1 },
        };
    }

    const formats = Array.isArray(registry.formats) ? registry.formats : [];

    // 1. Registry integrity: evidence must exist, ids unique, statuses valid.
    const seenIds = new Set();
    for (const format of formats) {
        const evidence = format?.evidence || format?.implementation;
        if (!format?.id) {
            add('blocker', 'registry_missing_id', 'A registry entry has no id.', { file: REGISTRY_RELATIVE_PATH });
            continue;
        }
        if (seenIds.has(format.id)) {
            add('blocker', 'registry_duplicate_id', `Duplicate registry id "${format.id}".`, { file: REGISTRY_RELATIVE_PATH });
        }
        seenIds.add(format.id);

        if (!VALID_STATUSES.has(format.status)) {
            add('blocker', 'registry_bad_status', `Format "${format.id}" has invalid status "${format.status}".`, { file: REGISTRY_RELATIVE_PATH });
        }
        if (!evidence) {
            add('blocker', 'registry_missing_evidence', `Format "${format.id}" declares no implementation/evidence file.`, { file: REGISTRY_RELATIVE_PATH });
        } else if (!existsSync(path.join(root, evidence))) {
            add('blocker', 'registry_phantom_evidence', `Format "${format.id}" points at ${evidence}, which does not exist. A registry that drifts from the code reads as verified when it is not.`, { file: evidence });
        }

        const retireDeadline = format.retireAfter ? endOfIsoDay(format.retireAfter) : null;
        if (format.retireAfter && !retireDeadline) {
            add('blocker', 'legacy_invalid_retire_date', `Format "${format.id}" has an invalid retireAfter date "${format.retireAfter}"; use YYYY-MM-DD.`, { file: REGISTRY_RELATIVE_PATH });
        }

        // 2. Every legacy format needs a retirement route, and that route has a deadline.
        if (format.status === 'LEGACY_READ') {
            if (!format.retireAfter) {
                add('blocker', 'legacy_no_retire_date', `LEGACY_READ format "${format.id}" has no retireAfter date. A frozen derivation with no end date is a permanent liability.`, { file: evidence });
            }
            if (!format.migrationTrigger) {
                add('blocker', 'legacy_no_migration_trigger', `LEGACY_READ format "${format.id}" has no migrationTrigger. State the concrete mechanism that retires it.`, { file: evidence });
            }
            if (retireDeadline && evaluatedAt > retireDeadline) {
                overdueLegacy += 1;
                add(
                    'blocker',
                    'legacy_retire_overdue',
                    `LEGACY_READ format "${format.id}" passed its retireAfter deadline (${format.retireAfter}) on ${evaluatedAtIso}. Retire the read path and mark the entry RETIRED.`,
                    { file: evidence, retireAfter: format.retireAfter }
                );
            }
        }
    }

    // 2b. Dated admin-security v1 grant-hash drain. A status flip or hidden flag
    // is not enough: after the deadline the frozen read branch and every
    // default/template that enables v1 reads must be gone.
    const adminLegacy = formats.find((f) => f?.id === ADMIN_GRANT_HASH_V1_ID);
    const adminRetireAfter = adminLegacy?.retireAfter || ADMIN_GRANT_HASH_V1_FALLBACK_RETIRE_AFTER;
    const adminRetireDeadline = endOfIsoDay(adminRetireAfter);
    if (!adminRetireDeadline) {
        add('blocker', 'legacy_invalid_retire_date', `Admin v1 grant-hash deadline "${adminRetireAfter}" is invalid; use YYYY-MM-DD.`, { file: REGISTRY_RELATIVE_PATH });
    } else if (evaluatedAt > adminRetireDeadline) {
        const implementation = String(
            adminLegacy?.implementation || ADMIN_GRANT_HASH_V1_DEFAULT_IMPLEMENTATION
        ).split(path.sep).join('/');
        const implementationText = readTextIfPresent(root, implementation);
        if (implementationText) {
            const marker = ADMIN_LEGACY_READ_PATH_MARKERS.find((entry) => entry.regex.test(implementationText));
            if (marker) {
                add(
                    'blocker',
                    'legacy_admin_hash_read_path_present',
                    `Admin v1 grant-hash read path (${marker.label}) is still present in ${implementation} after the ${adminRetireAfter} drain deadline. New grants already write v2; delete the v1 read branch.`,
                    { file: implementation, marker: marker.label, retireAfter: adminRetireAfter }
                );
            }
        }
        for (const relative of ADMIN_LEGACY_FLAG_FILES) {
            const content = readTextIfPresent(root, relative);
            if (!content) continue;
            const sites = findAdminLegacyFlagSites(content);
            if (sites.length) {
                add(
                    'blocker',
                    'legacy_admin_hash_flag_enabled',
                    `ADMIN_SECURITY_HASH_LEGACY_V1_READ still defaults to or is forced true in ${relative} after the ${adminRetireAfter} drain deadline. Remove the v1 read default/override.`,
                    { file: relative, line: sites[0].line, retireAfter: adminRetireAfter }
                );
            }
        }
    }

    // 3. Unregistered legacy KDF sites in production code.
    const files = walk(root);
    const scanned = [];
    const legacySites = [];
    for (const absolute of files) {
        const relative = path.relative(root, absolute).split(path.sep).join('/');
        if (!isProductionPath(relative)) continue;
        let content;
        try {
            content = readFileSync(absolute, 'utf8');
        } catch {
            continue;
        }
        scanned.push(relative);
        const frozenMarker = LEGACY_KDF_MARKERS.some((m) => m.regex.test(content));
        for (const site of findLegacyKdfSites(content)) {
            legacySites.push({ ...site, file: relative, fileContent: content, fileHasFrozenMarker: frozenMarker });
        }
    }

    const registeredFiles = new Set(formats.map((f) => String(f.implementation || '').split(path.sep).join('/')));

    for (const site of legacySites) {
        // Tolerated only when the file is BOTH registered in the registry AND
        // carries an explicit "Frozen:" marker. Requiring both means a new file
        // cannot smuggle in a fixed-salt derivation by naming a variable
        // "legacy" — the declaration has to exist in the registry too.
        const isDeclaredLegacy = registeredFiles.has(site.file) && site.fileHasFrozenMarker;

        if (isDeclaredLegacy) {
            add('info', 'legacy_site_declared', `Declared legacy derivation: ${site.file}:${site.line} (${site.pattern}).`, { file: site.file, line: site.line });
        } else {
            add('blocker', 'unregistered_legacy_kdf', `Unregistered legacy key derivation at ${site.file}:${site.line} (${site.pattern}). ${LEGACY_KDF_PATTERNS.find((p) => p.id === site.pattern).recommendation} Register it in ${REGISTRY_RELATIVE_PATH} if it is a deliberate frozen read path.`, { file: site.file, line: site.line });
        }
    }

    const summary = {
        total: formats.length,
        active: formats.filter((f) => f?.status === 'ACTIVE').length,
        legacyRead: formats.filter((f) => f?.status === 'LEGACY_READ').length,
        retired: formats.filter((f) => f?.status === 'RETIRED').length,
        overdueLegacy,
        filesScanned: scanned.length,
        blockers: findings.filter((f) => f.severity === 'blocker').length,
    };

    return { status: summary.blockers > 0 ? 'fail' : 'pass', evaluatedAt: evaluatedAtIso, findings, summary };
};

export const renderCryptoFormatAuditMarkdown = (result) => {
    const lines = [
        '# Crypto format lifecycle audit',
        '',
        `Status: **${result.status}**`,
        '',
        `- Evaluated at: ${result.evaluatedAt ?? 'unknown'}`,
        `- Formats registered: ${result.summary.total}`,
        `- Active: ${result.summary.active}`,
        `- Legacy (read-only): ${result.summary.legacyRead}`,
        `- Retired: ${result.summary.retired}`,
        `- Overdue legacy formats: ${result.summary.overdueLegacy ?? 0}`,
        `- Production files scanned: ${result.summary.filesScanned ?? 0}`,
        '',
    ];
    if (result.findings.length) {
        lines.push('## Findings', '');
        for (const finding of result.findings) {
            lines.push(`- \`${finding.severity}\` **${finding.code}** — ${finding.message}`);
        }
        lines.push('');
    }
    return `${lines.join('\n')}\n`;
};

const main = () => {
    const options = parseArgs(process.argv.slice(2));
    const result = auditCryptoFormats({ root: options.root, now: options.now });
    const reportDir = path.join(options.root, 'reports', 'security');
    mkdirSync(reportDir, { recursive: true });
    writeFileSync(path.join(reportDir, 'crypto-format-audit.json'), `${JSON.stringify(result, null, 2)}\n`);
    writeFileSync(path.join(reportDir, 'crypto-format-audit.md'), renderCryptoFormatAuditMarkdown(result));

    console.log(`[crypto-format-audit] ${result.status}: ${result.summary.total} format(s), ${result.summary.legacyRead} legacy (${result.summary.overdueLegacy} overdue), ${result.summary.blockers} blocker(s).`);
    for (const finding of result.findings.filter((f) => f.severity === 'blocker')) {
        console.error(`  blocker ${finding.code}: ${finding.message}`);
    }
    if (result.status === 'fail') process.exit(1);
};

const runMain = () => {
    try {
        main();
    } catch (error) {
        console.error(`[crypto-format-audit] ${error.message}`);
        process.exit(2);
    }
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    runMain();
}