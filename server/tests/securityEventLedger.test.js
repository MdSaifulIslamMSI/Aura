'use strict';

jest.mock('../config/redis', () => {
    const store = new Map();
    const client = {
        sendCommand: async (args) => {
            const [cmd, key, ...rest] = args;
            if (cmd === 'SADD') {
                const set = store.get(key) || new Set();
                set.add(rest[0]);
                store.set(key, set);
                return set.size;
            }
            if (cmd === 'SCARD') return (store.get(key) || new Set()).size;
            if (cmd === 'INCR') {
                const next = Number(store.get(key) || 0) + 1;
                store.set(key, next);
                return next;
            }
            if (cmd === 'GET') return store.get(key) || 0;
            if (cmd === 'PEXPIRE' || cmd === 'SET' || cmd === 'DEL') return 1;
            throw new Error(`unsupported command ${cmd}`);
        },
    };
    return { getRedisClient: () => client, flags: { redisPrefix: 'aura_test' } };
});

const fs = require('fs');
const path = require('path');

// Test-visible ledger stand-in. Prefixed with `mock` so the jest.mock factory
// below may legally close over it under babel-plugin-jest-hoist, and defined
// before the service require so the (lazy) mock factory sees it initialized
// even without hoisting (see server/jest.config.js scoped svix|jose transform).
const mockLedgerState = { seq: 0, lastHash: '', records: [] };

jest.mock('../models/SecurityEventLedgerHead', () => ({
    findOneAndUpdate: jest.fn(async (query, update) => {
        const returningNew = Boolean(update && update.options && update.options.new);
        const previous = { _id: query._id, seq: mockLedgerState.seq, lastHash: mockLedgerState.lastHash };
        if (update && update.$inc) mockLedgerState.seq += update.$inc.seq;
        if (update && update.$set) Object.assign(mockLedgerState, update.$set);
        if (update && update.$set && update.$set.seq !== undefined) mockLedgerState.seq = update.$set.seq;
        return returningNew
            ? { _id: query._id, seq: mockLedgerState.seq, lastHash: mockLedgerState.lastHash }
            : previous;
    }),
}));

jest.mock('../models/SecurityEventLedger', () => ({
    create: jest.fn(async (docs) => {
        const list = Array.isArray(docs) ? docs : [docs];
        list.forEach((doc) => mockLedgerState.records.push(doc));
        return Array.isArray(docs) ? list : list[0];
    }),
    find: jest.fn(() => ({
        sort: () => ({
            limit: () => ({
                lean: async () => mockLedgerState.records.slice().sort((a, b) => a.seq - b.seq),
            }),
        }),
    })),
}));

const {
    appendSecurityEventToLedger,
    canonicalize,
    computeRecordIntegrity,
    isSecurityEventLedgerEnabled,
    verifySecurityEventLedger,
} = require('../services/securityEventLedgerService');

const {
    buildDeviceFingerprintAttestation,
    verifyDeviceFingerprintAttestation,
} = require('../services/deviceFingerprintAttestationService');

const {
    evaluateBehaviorSignals,
    recordAuthObservation,
} = require('../services/authBehaviorBaselineService');

describe('securityEventLedgerService', () => {
    const ENV_KEYS = [
        'SECURITY_EVENT_LEDGER_ENABLED',
        'SECURITY_EVENT_LEDGER_SECRET',
        'SECURITY_EVENT_LEDGER_PQC_MODE',
        'SECURITY_EVENT_LEDGER_PQC_SIGNING_KEY_REF',
        'SECURITY_EVENT_LEDGER_PQC_PREVIOUS_KEY_REFS',
        'SECURITY_EVENT_LEDGER_PQC_REQUIRED_FROM_SEQ',
        'PQC_SIGNING_KEY_REF',
        'PQC_SIGNING_PREVIOUS_KEY_REFS',
    ];
    const originalEnv = {};
    ENV_KEYS.forEach((key) => { originalEnv[key] = process.env[key]; });

    beforeEach(() => {
        ENV_KEYS.forEach((key) => delete process.env[key]);
        process.env.SECURITY_EVENT_LEDGER_ENABLED = 'true';
        process.env.SECURITY_EVENT_LEDGER_SECRET = 'ledger-test-secret';
        // These tests pin classical HMAC chain behavior; default-require mode is
        // covered by securityEventLedgerPqc.test.js.
        process.env.SECURITY_EVENT_LEDGER_PQC_MODE = 'off';
        mockLedgerState.seq = 0;
        mockLedgerState.lastHash = '';
        mockLedgerState.records.length = 0;
    });

    afterEach(() => {
        Object.entries(originalEnv).forEach(([key, value]) => {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        });
    });

    it('reports disabled when the flag is off', async () => {
        process.env.SECURITY_EVENT_LEDGER_ENABLED = 'false';
        const outcome = await appendSecurityEventToLedger({ event: 'x' });
        expect(outcome.enabled).toBe(false);
        expect(isSecurityEventLedgerEnabled()).toBe(false);
    });

    it('appends chained, signed records and verifies them', async () => {
        await appendSecurityEventToLedger({ event: 'a', requestId: 'r1' });
        await appendSecurityEventToLedger({ event: 'b', requestId: 'r2' });
        await appendSecurityEventToLedger({ event: 'c', requestId: 'r3' });

        expect(mockLedgerState.records).toHaveLength(3);
        expect(mockLedgerState.records[0].prevHash).toBe('genesis');
        expect(mockLedgerState.records[1].prevHash).toBe(mockLedgerState.records[0].hash);

        const outcome = await verifySecurityEventLedger({});
        expect(outcome.verified).toBe(true);
        expect(outcome.checked).toBe(3);
    });

    it('detects payload tampering', async () => {
        await appendSecurityEventToLedger({ event: 'a', requestId: 'r1' });
        await appendSecurityEventToLedger({ event: 'b', requestId: 'r2' });

        mockLedgerState.records[1].payload.event = 'tampered';

        const outcome = await verifySecurityEventLedger({});
        expect(outcome.verified).toBe(false);
        expect(outcome.reason).toBe('integrity_mismatch');
        expect(outcome.brokenAt).toBe(2);
    });

    it('canonicalizes payloads deterministically regardless of key order', () => {
        expect(canonicalize({ a: 1, b: 2 })).toBe(canonicalize({ b: 2, a: 1 }));
    });

    it('computeRecordIntegrity binds seq, prevHash, and payload', () => {
        const first = computeRecordIntegrity({ seq: 1, prevHash: 'genesis', payload: { event: 'x' } });
        const second = computeRecordIntegrity({ seq: 2, prevHash: first.hash, payload: { event: 'x' } });
        expect(first.hash).not.toBe(second.hash);
        expect(first.signature).toBeTruthy();
    });

    it('writes v2 records and detects tampering inside nested payload metadata', async () => {
        await appendSecurityEventToLedger({
            event: 'nested',
            requestId: 'r1',
            metadata: { actor: { id: 'original' }, tags: ['a', 'b'] },
        });
        expect(mockLedgerState.records[0].integrityVersion).toBe(2);

        expect((await verifySecurityEventLedger({})).verified).toBe(true);

        mockLedgerState.records[0].payload.metadata.actor.id = 'tampered';
        const outcome = await verifySecurityEventLedger({});
        expect(outcome.verified).toBe(false);
        expect(outcome.reason).toBe('integrity_mismatch');
        expect(outcome.brokenAt).toBe(1);
    });

    it('rejects a v2 record downgraded to the legacy integrity version', async () => {
        await appendSecurityEventToLedger({ event: 'downgrade', requestId: 'r1' });
        mockLedgerState.records[0].integrityVersion = 1;

        const outcome = await verifySecurityEventLedger({});
        expect(outcome.verified).toBe(false);
        expect(outcome.reason).toBe('integrity_mismatch');
    });

    it('rejects records with an unsupported integrity version', async () => {
        await appendSecurityEventToLedger({ event: 'unknown-version', requestId: 'r1' });
        mockLedgerState.records[0].integrityVersion = 3;

        const outcome = await verifySecurityEventLedger({});
        expect(outcome.verified).toBe(false);
        expect(outcome.reason).toBe('integrity_version_unsupported');
    });

    it('still verifies legacy v1 records written without an integrityVersion field', async () => {
        const legacyPayload = {
            event: 'legacy',
            requestId: 'legacy-1',
            metadata: { nested: { ignoredByV1: true } },
        };
        const integrity = computeRecordIntegrity({
            seq: 1,
            prevHash: 'genesis',
            payload: legacyPayload,
            integrityVersion: 1,
        });
        mockLedgerState.seq = 1;
        mockLedgerState.lastHash = integrity.hash;
        mockLedgerState.records.push({
            seq: 1,
            eventId: 'legacy-1:1',
            prevHash: 'genesis',
            hash: integrity.hash,
            signature: integrity.signature,
            payload: legacyPayload,
        });

        const outcome = await verifySecurityEventLedger({});
        expect(outcome.verified).toBe(true);
        expect(outcome.checked).toBe(1);
    });
});

describe('deviceFingerprintAttestationService', () => {
    const originalEnv = {
        SIGNED_DEVICE_FINGERPRINT_ENABLED: process.env.SIGNED_DEVICE_FINGERPRINT_ENABLED,
        DEVICE_FP_ATTEST_SECRET: process.env.DEVICE_FP_ATTEST_SECRET,
        AUTH_RISK_SIGNAL_SECRET: process.env.AUTH_RISK_SIGNAL_SECRET,
    };

    beforeEach(() => {
        process.env.SIGNED_DEVICE_FINGERPRINT_ENABLED = 'true';
        process.env.DEVICE_FP_ATTEST_SECRET = 'dfp-test-secret';
        delete process.env.AUTH_RISK_SIGNAL_SECRET;
    });

    afterEach(() => {
        Object.entries(originalEnv).forEach(([key, value]) => {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        });
    });

    it('builds an attestation that verifies against the same fingerprint and session', () => {
        const { enabled, attestation } = buildDeviceFingerprintAttestation({
            fingerprint: 'fp-abc-123',
            sessionId: 'session-1',
        });
        expect(enabled).toBe(true);
        expect(attestation).toContain('.');

        const outcome = verifyDeviceFingerprintAttestation({
            attestation,
            fingerprint: 'fp-abc-123',
            sessionId: 'session-1',
        });
        expect(outcome.trusted).toBe(true);
        expect(outcome.fingerprint).toBe('fp-abc-123');
    });

    it('rejects a rotated fingerprint that does not match the attestation', () => {
        const { attestation } = buildDeviceFingerprintAttestation({
            fingerprint: 'fp-real',
            sessionId: 'session-1',
        });
        const outcome = verifyDeviceFingerprintAttestation({
            attestation,
            fingerprint: 'fp-rotated',
            sessionId: 'session-1',
        });
        expect(outcome.trusted).toBe(false);
    });

    it('rejects a different session binding', () => {
        const { attestation } = buildDeviceFingerprintAttestation({
            fingerprint: 'fp-abc-123',
            sessionId: 'session-1',
        });
        const outcome = verifyDeviceFingerprintAttestation({
            attestation,
            fingerprint: 'fp-abc-123',
            sessionId: 'session-2',
        });
        expect(outcome.trusted).toBe(false);
    });

    it('rejects a tampered signature', () => {
        const { attestation } = buildDeviceFingerprintAttestation({
            fingerprint: 'fp-abc-123',
            sessionId: 'session-1',
        });
        const [payload] = attestation.split('.');
        const outcome = verifyDeviceFingerprintAttestation({
            attestation: `${payload}.forged-signature`,
            fingerprint: 'fp-abc-123',
            sessionId: 'session-1',
        });
        expect(outcome.trusted).toBe(false);
    });

    it('is disabled when the flag is off', () => {
        process.env.SIGNED_DEVICE_FINGERPRINT_ENABLED = 'false';
        const outcome = buildDeviceFingerprintAttestation({ fingerprint: 'fp', sessionId: 's' });
        expect(outcome.enabled).toBe(false);
        expect(outcome.attestation).toBe('');
    });
});

describe('authBehaviorBaselineService', () => {
    const originalEnv = { AUTH_BEHAVIOR_BASELINE_ENABLED: process.env.AUTH_BEHAVIOR_BASELINE_ENABLED };

    beforeEach(() => {
        process.env.AUTH_BEHAVIOR_BASELINE_ENABLED = 'true';
    });

    afterEach(() => {
        Object.entries(originalEnv).forEach(([key, value]) => {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        });
    });

    it('tracks distinct source IPs across observations', async () => {
        const uid = 'baseline-user-1';
        await recordAuthObservation({ uid, ip: '1.1.1.1' });
        await recordAuthObservation({ uid, ip: '2.2.2.2' });
        await recordAuthObservation({ uid, ip: '3.3.3.3' });
        await recordAuthObservation({ uid, ip: '1.1.1.1' });

        const signals = await evaluateBehaviorSignals({ uid });
        expect(signals.enabled).toBe(true);
        expect(signals.distinctIpCount).toBe(3);
        expect(signals.attempts15m).toBe(4);
    });

    it('is inert when the flag is off', async () => {
        process.env.AUTH_BEHAVIOR_BASELINE_ENABLED = 'false';
        const uid = 'baseline-user-2';
        const recorded = await recordAuthObservation({ uid, ip: '1.1.1.1' });
        expect(recorded.enabled).toBe(false);
        const signals = await evaluateBehaviorSignals({ uid });
        expect(signals.enabled).toBe(false);
        expect(signals.distinctIpCount).toBe(0);
    });
});

describe('phase 5B wiring contracts', () => {
    const serverRoot = path.join(__dirname, '..');

    it('streams security events into the ledger from the logger', () => {
        const source = fs.readFileSync(path.join(serverRoot, 'security', 'securityEventLogger.js'), 'utf8');
        expect(source).toContain('appendSecurityEventToLedger');
    });

    it('issues the attestation at session establishment and prefers it in the lockout gate', () => {
        const controller = fs.readFileSync(path.join(serverRoot, 'controllers', 'authController.js'), 'utf8');
        const gate = fs.readFileSync(path.join(serverRoot, 'middleware', 'loginLockoutGate.js'), 'utf8');
        expect(controller).toContain('buildDeviceFingerprintAttestation');
        expect(controller).toContain('evaluateBehaviorSignals');
        expect(gate).toContain('resolveTrustedDeviceFingerprint');
    });

    it('keeps the four CSP copies in sync', () => {
        const script = path.join(serverRoot, '..', 'scripts', 'security', 'check-csp-drift.mjs');
        const outcome = require('child_process').spawnSync('node', [script], { encoding: 'utf8' });
        expect(outcome.status).toBe(0);
    });
});
