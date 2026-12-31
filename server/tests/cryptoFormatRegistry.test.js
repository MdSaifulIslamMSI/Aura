const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const auditScript = path.join(repoRoot, 'scripts', 'security', 'crypto-format-audit.mjs');

const runAudit = (root, extraArgs = []) => spawnSync(process.execPath, [auditScript, '--root', root, ...extraArgs], {
    cwd: repoRoot,
    encoding: 'utf8',
    shell: false,
    timeout: 60000,
});

// A throwaway repo root containing only what the audit needs.
const makeTempRoot = (registry, extraFiles = {}) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crypto-format-audit-'));
    const configDir = path.join(root, 'config', 'security');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
        path.join(configDir, 'crypto-format-registry.json'),
        typeof registry === 'string' ? registry : JSON.stringify(registry)
    );
    for (const [relative, content] of Object.entries(extraFiles)) {
        const target = path.join(root, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
    }
    return root;
};

const baseFormat = {
    id: 'test.format',
    purpose: 'test',
    status: 'ACTIVE',
    implementation: 'server/services/present.js',
};

describe('crypto format lifecycle audit', () => {
    const tempRoots = [];
    const track = (root) => {
        tempRoots.push(root);
        return root;
    };

    afterAll(() => {
        for (const root of tempRoots) {
            fs.rmSync(root, { recursive: true, force: true });
        }
    });

    test('the real repository passes', () => {
        const result = runAudit(repoRoot);
        const report = JSON.parse(
            fs.readFileSync(path.join(repoRoot, 'reports', 'security', 'crypto-format-audit.json'), 'utf8')
        );

        expect(result.status).toBe(0);
        expect(report.status).toBe('pass');
        expect(report.summary.blockers).toBe(0);
    });

    test('registers every legacy KDF the audit can find in production code', () => {
        const report = JSON.parse(
            fs.readFileSync(path.join(repoRoot, 'reports', 'security', 'crypto-format-audit.json'), 'utf8')
        );
        const registered = new Set(report.findings
            .filter((f) => f.code === 'legacy_site_declared')
            .map((f) => f.evidence.file));

        // The frozen derivations the detector must see and the registry must cover.
        // authProfileVault is deliberately absent: its scryptSync call is
        // pinned (four-argument), so it is not a default-cost site. Its legacy
        // fixed-salt risk is handled by rekey-on-read instead.
        // otpFlowToken.js is intentionally absent: its short-lived (5 minute)
        // legacy derivation was deleted and the format retired on 2026-12-31.
        for (const expected of [
            'server/services/fieldEncryptionService.js',
            'server/services/trustedDeviceChallengeService.js',
            'scripts/production/backup-archive-crypto.js',
        ]) {
            expect(registered.has(expected)).toBe(true);
        }
    });

    test('fails when a legacy format has no retirement route', () => {
        const root = track(makeTempRoot({
            formats: [{ ...baseFormat, status: 'LEGACY_READ', evidence: baseFormat.implementation }],
        }, { 'server/services/present.js': 'module.exports = 1;\n' }));

        const result = runAudit(root);
        const report = JSON.parse(
            fs.readFileSync(path.join(root, 'reports', 'security', 'crypto-format-audit.json'), 'utf8')
        );
        expect(result.status).toBe(1);
        expect(report.findings.map((f) => f.code)).toEqual(
            expect.arrayContaining(['legacy_no_retire_date', 'legacy_no_migration_trigger'])
        );
    });

    test('fails when a format points at evidence that does not exist', () => {
        const root = track(makeTempRoot({
            formats: [{ ...baseFormat, evidence: 'server/services/does-not-exist.js' }],
        }));

        const result = runAudit(root);
        expect(result.status).toBe(1);
    });

    test('fails on an unregistered fixed-salt scrypt in production code', () => {
        // The exact shape behind three separate findings: a literal salt and no
        // cost params, so Node's default N=16384 applies silently.
        const root = track(makeTempRoot(
            { formats: [baseFormat] },
            {
                'server/services/present.js': 'module.exports = 1;\n',
                'server/services/sneaky.js': [
                    "const crypto = require('crypto');",
                    "const derive = (s) => crypto.scryptSync(String(s || ''), 'aura-fixed-salt', 32);",
                    'module.exports = { derive };',
                ].join('\n'),
            }
        ));

        const result = runAudit(root);
        const report = JSON.parse(
            fs.readFileSync(path.join(root, 'reports', 'security', 'crypto-format-audit.json'), 'utf8')
        );
        expect(result.status).toBe(1);
        const blocker = report.findings.find((f) => f.code === 'unregistered_legacy_kdf');
        expect(blocker).toBeTruthy();
        expect(blocker.evidence.file).toBe('server/services/sneaky.js');
    });

    test('catches a multi-line bare-SHA256 key derivation', () => {
        // Per-line scanning cannot see this shape (the retired
        // server/utils/otpFlowToken.js legacy derivation had this form).
        const root = track(makeTempRoot(
            { formats: [baseFormat] },
            {
                'server/services/present.js': 'module.exports = 1;\n',
                'server/services/multiline.js': [
                    "const crypto = require('crypto');",
                    "const derive = () => crypto.createHash('sha256')",
                    '    .update(`${process.env.SOME_SECRET}:aura-context`)',
                    "    .digest();",
                    'module.exports = { derive };',
                ].join('\n'),
            }
        ));

        const result = runAudit(root);
        expect(result.status).toBe(1);
    });

    test('does not flag a truncated digest used as an identifier', () => {
        // A keyFingerprint is not key material. Flagging it would train
        // reviewers to ignore the audit.
        const root = track(makeTempRoot(
            { formats: [baseFormat] },
            {
                'server/services/present.js': 'module.exports = 1;\n',
                'server/services/fingerprint.js': [
                    "const crypto = require('crypto');",
                    "const key = process.env.SOME_SECRET;",
                    "const keyFingerprint = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);",
                    'module.exports = { keyFingerprint };',
                ].join('\n'),
            }
        ));

        const result = runAudit(root);
        expect(result.status).toBe(0);
    });

    test('does not scan tests or fixtures for legacy KDF sites', () => {
        const root = track(makeTempRoot(
            { formats: [baseFormat] },
            {
                'server/services/present.js': 'module.exports = 1;\n',
                'server/tests/legacy.test.js': [
                    "const crypto = require('crypto');",
                    "const k = crypto.scryptSync('s', 'aura-salt', 32);",
                ].join('\n'),
                'tests/fixtures/legacy.js': "const crypto = require('crypto');\nconst k = crypto.scryptSync('s', 'aura-salt', 32);\n",
            }
        ));

        const result = runAudit(root);
        expect(result.status).toBe(0);
    });

    test('a registered file with a Frozen marker is accepted', () => {
        const root = track(makeTempRoot(
            {
                formats: [{
                    ...baseFormat,
                    id: 'legacy.format',
                    status: 'LEGACY_READ',
                    implementation: 'server/services/legacy.js',
                    evidence: 'server/services/legacy.js',
                    retireAfter: '2099-01-01',
                    migrationTrigger: 'deleted after one TTL elapses',
                }],
            },
            {
                'server/services/legacy.js': [
                    "const crypto = require('crypto');",
                    "// Frozen: reproduces the pre-migration derivation for reads only.",
                    "const derive = () => crypto.scryptSync('s', 'aura-fixed-salt', 32);",
                    'module.exports = { derive };',
                ].join('\n'),
            }
        ));

        const result = runAudit(root);
        const report = JSON.parse(
            fs.readFileSync(path.join(root, 'reports', 'security', 'crypto-format-audit.json'), 'utf8')
        );
        expect(result.status).toBe(0);
        expect(report.findings.some((f) => f.code === 'legacy_site_declared')).toBe(true);
    });

    test('fails a LEGACY_READ format after its retireAfter deadline and accepts the boundary day', () => {
        const root = track(makeTempRoot(
            {
                formats: [{
                    ...baseFormat,
                    id: 'legacy.expiring',
                    status: 'LEGACY_READ',
                    implementation: 'server/services/present.js',
                    evidence: 'server/services/present.js',
                    retireAfter: '2027-03-31',
                    migrationTrigger: 'retired after the TTL drain',
                }],
            },
            { 'server/services/present.js': 'module.exports = 1;\n' }
        ));

        const beforeDeadline = runAudit(root, ['--now', '2027-03-31T23:59:59.999Z']);
        expect(beforeDeadline.status).toBe(0);

        const afterDeadline = runAudit(root, ['--now', '2027-04-01T00:00:00.000Z']);
        const report = JSON.parse(
            fs.readFileSync(path.join(root, 'reports', 'security', 'crypto-format-audit.json'), 'utf8')
        );
        expect(afterDeadline.status).toBe(1);
        expect(report.status).toBe('fail');
        expect(report.evaluatedAt).toBe('2027-04-01T00:00:00.000Z');
        expect(report.summary.overdueLegacy).toBe(1);
        expect(report.findings).toEqual(expect.arrayContaining([
            expect.objectContaining({
                severity: 'blocker',
                code: 'legacy_retire_overdue',
                evidence: expect.objectContaining({ retireAfter: '2027-03-31' }),
            }),
        ]));
    });

    test('fails an invalid retireAfter date', () => {
        const root = track(makeTempRoot(
            {
                formats: [{
                    ...baseFormat,
                    id: 'legacy.bad-date',
                    status: 'LEGACY_READ',
                    implementation: 'server/services/present.js',
                    evidence: 'server/services/present.js',
                    retireAfter: '2027-02-31',
                    migrationTrigger: 'retired after the TTL drain',
                }],
            },
            { 'server/services/present.js': 'module.exports = 1;\n' }
        ));

        const result = runAudit(root);
        const report = JSON.parse(
            fs.readFileSync(path.join(root, 'reports', 'security', 'crypto-format-audit.json'), 'utf8')
        );
        expect(result.status).toBe(1);
        expect(report.findings.map((f) => f.code)).toContain('legacy_invalid_retire_date');
    });

    test('fails the overdue admin v1 grant-hash drain while the read path or flag remains', () => {
        const registry = {
            formats: [{
                id: 'hmac.admin-security.grant-hash.v1',
                purpose: 'legacy admin hashes',
                status: 'RETIRED',
                implementation: 'server/services/adminRecoveryGrantService.js',
                evidence: 'server/services/adminRecoveryGrantService.js',
                retireAfter: '2027-03-31',
                migrationTrigger: 'flip the drain flag and delete the v1 branch',
            }],
        };
        const root = track(makeTempRoot(registry, {
            'server/services/adminRecoveryGrantService.js': [
                "const HASH_PROFILE_V1 = 'v1';",
                '// Frozen: legacy v1 admin grant/authority hash retained for read-only drain.',
                'if (profile === HASH_PROFILE_V1) return legacyHash();',
                'if (config.hashLegacyV1Read) candidates.push(legacyHash());',
            ].join('\n') + '\n',
            'server/config/adminSecurityConfig.js': 'hashLegacyV1Read: parseBoolean(env.ADMIN_SECURITY_HASH_LEGACY_V1_READ, true),\n',
            'config/environments/production.example.env': 'ADMIN_SECURITY_HASH_LEGACY_V1_READ=true\n',
            'scripts/staging/03b-put-admin-security-ssm-params.sh': 'put_string ADMIN_SECURITY_HASH_LEGACY_V1_READ true\n',
        }));

        const result = runAudit(root, ['--now', '2027-04-01T00:00:00.000Z']);
        const report = JSON.parse(
            fs.readFileSync(path.join(root, 'reports', 'security', 'crypto-format-audit.json'), 'utf8')
        );
        expect(result.status).toBe(1);
        const codes = report.findings.map((f) => f.code);
        expect(codes).toContain('legacy_admin_hash_read_path_present');
        expect(codes).toContain('legacy_admin_hash_flag_enabled');
        const flagFiles = report.findings
            .filter((f) => f.code === 'legacy_admin_hash_flag_enabled')
            .map((f) => f.evidence.file);
        expect(flagFiles).toEqual(expect.arrayContaining([
            'server/config/adminSecurityConfig.js',
            'config/environments/production.example.env',
            'scripts/staging/03b-put-admin-security-ssm-params.sh',
        ]));
    });

    test('passes the admin v1 grant-hash drain only after the branch and true defaults are removed', () => {
        const registry = {
            formats: [{
                id: 'hmac.admin-security.grant-hash.v1',
                purpose: 'legacy admin hashes',
                status: 'RETIRED',
                implementation: 'server/services/adminRecoveryGrantService.js',
                evidence: 'server/services/adminRecoveryGrantService.js',
                retireAfter: '2027-03-31',
                migrationTrigger: 'flip the drain flag and delete the v1 branch',
            }],
        };
        const root = track(makeTempRoot(registry, {
            'server/services/adminRecoveryGrantService.js': "const HASH_PROFILE_V2 = 'v2';\nmodule.exports = { HASH_PROFILE_V2 };\n",
            'server/config/adminSecurityConfig.js': '# ADMIN_SECURITY_HASH_LEGACY_V1_READ=true is no longer read\n',
            'config/environments/production.example.env': 'ADMIN_SECURITY_HASH_LEGACY_V1_READ=false\n',
            'scripts/staging/03b-put-admin-security-ssm-params.sh': 'put_string ADMIN_SECURITY_HASH_LEGACY_V1_READ false\n',
        }));

        const result = runAudit(root, ['--now', '2027-04-01T00:00:00.000Z']);
        expect(result.status).toBe(0);
    });

    test('does not enforce the admin v1 drain checks before the deadline', () => {
        const registry = {
            formats: [{
                id: 'hmac.admin-security.grant-hash.v1',
                purpose: 'legacy admin hashes',
                status: 'LEGACY_READ',
                implementation: 'server/services/adminRecoveryGrantService.js',
                evidence: 'server/services/adminRecoveryGrantService.js',
                retireAfter: '2027-03-31',
                migrationTrigger: 'flip the drain flag and delete the v1 branch',
            }],
        };
        const root = track(makeTempRoot(registry, {
            'server/services/adminRecoveryGrantService.js': "const HASH_PROFILE_V1 = 'v1';\nif (config.hashLegacyV1Read) candidates.push(legacyHash());\n",
            'server/config/adminSecurityConfig.js': 'hashLegacyV1Read: parseBoolean(env.ADMIN_SECURITY_HASH_LEGACY_V1_READ, true),\n',
        }));

        const result = runAudit(root, ['--now', '2026-12-28T12:00:00.000Z']);
        expect(result.status).toBe(0);
    });
});