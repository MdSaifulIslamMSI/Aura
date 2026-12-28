const path = require('path');
const { spawnSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const drillScript = path.join(repoRoot, 'server', 'scripts', 'drill_admin_recovery_grant.js');

const EXPECTED_CHECKS = [
    'keygen-hybrid-kem',
    'issue-sealed-envelope',
    'database-metadata-only',
    'issue-audit-recorded',
    'decrypt-local',
    'wrong-key-rejected',
    'tampered-envelope-rejected',
    'cross-user-rejected',
    'exchange-once',
    'session-binding',
    'replay-rejected',
    'authority-lookup',
    'reserve-exactly-once',
    'consume-and-clear-authority',
];

describe('local admin recovery grant drill', () => {
    test('exercises the offline grant flow without emitting secrets', () => {
        const result = spawnSync(process.execPath, [drillScript], {
            cwd: repoRoot,
            env: {
                ...process.env,
                DOTENV_CONFIG_QUIET: 'true',
            },
            encoding: 'utf8',
            timeout: 180_000,
            windowsHide: true,
        });
        if (result.error) throw result.error;
        if (result.status !== 0) {
            throw new Error(`drill failed (${result.status}): ${result.stderr}`);
        }

        expect(result.stderr.trim()).toBe('');
        const report = JSON.parse(result.stdout);
        expect(report).toMatchObject({
            drill: 'admin_recovery_grant_local',
            status: 'passed',
            scope: 'ephemeral-keys-temp-files-in-memory-mongo-no-cloud-calls',
            algorithm: 'X25519+ML-KEM-768',
            secretsInOutput: false,
        });
        expect(report.keyId).toMatch(/^pqc-[0-9a-f]{32}$/);
        expect(report.grantId).toMatch(/^[0-9a-f-]{36}$/);
        expect(report.checks).toEqual(EXPECTED_CHECKS);
        expect(result.stdout).not.toMatch(/pqc1\./);
        expect(result.stdout).not.toMatch(/privateKey/i);
        expect(result.stdout).not.toMatch(/"(?:token|envelope|authority|hashSecret)"/);
    }, 240_000);
});
