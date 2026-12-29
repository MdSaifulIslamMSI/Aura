'use strict';

const { generateHybridSigningKey } = require('../security/pqc/keyMaterial');
const hybridSignature = require('../security/pqc/hybridSignature');
const {
    computeRecordIntegrity,
    computePqcSignedMessage,
} = require('../services/securityEventLedgerService');

// This suite reloads the service with jest.resetModules() to exercise PQC key
// rotation. The fresh module graph would otherwise pick up a second, unconnected
// Mongoose instance and buffer every startSession() call for 10s. Model access
// is mocked below; only the session needs a stand-in.
jest.mock('mongoose', () => ({
    startSession: jest.fn(async () => ({
        withTransaction: async (fn) => fn(),
        endSession: async () => {},
    })),
}));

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

const loadService = () => {
    jest.resetModules();
    // eslint-disable-next-line global-require
    return require('../services/securityEventLedgerService');
};

describe('securityEventLedgerService PQ signatures', () => {
    const originalEnv = {};
    ENV_KEYS.forEach((key) => { originalEnv[key] = process.env[key]; });

    beforeEach(() => {
        ENV_KEYS.forEach((key) => delete process.env[key]);
        process.env.SECURITY_EVENT_LEDGER_ENABLED = 'true';
        process.env.SECURITY_EVENT_LEDGER_SECRET = 'ledger-pqc-test-secret';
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

    test('require mode signs every record with Ed25519+ML-DSA-65', async () => {
        const signingKey = generateHybridSigningKey();
        process.env.SECURITY_EVENT_LEDGER_PQC_MODE = 'require';
        process.env.SECURITY_EVENT_LEDGER_PQC_SIGNING_KEY_REF = JSON.stringify(signingKey);

        const service = loadService();
        const first = await service.appendSecurityEventToLedger({ event: 'a', requestId: 'r1' });
        const second = await service.appendSecurityEventToLedger({ event: 'b', requestId: 'r2' });

        expect(first.pqc).toMatchObject({ mode: 'require', signed: true, keyId: signingKey.keyId });
        expect(second.pqc.signed).toBe(true);
        expect(mockLedgerState.records[0].pqcSignature.startsWith('pqcsig1.')).toBe(true);
        expect(mockLedgerState.records[0].pqcKeyId).toBe(signingKey.keyId);
        expect(mockLedgerState.records[0].pqcAlgorithm).toBe('Ed25519+ML-DSA-65');

        const outcome = await service.verifySecurityEventLedger({});
        expect(outcome.verified).toBe(true);
        expect(outcome.pqc).toMatchObject({ mode: 'require', checked: 2, unsigned: 0 });
    });

    test('detects a tampered PQ signature even when the HMAC chain is intact', async () => {
        const signingKey = generateHybridSigningKey();
        process.env.SECURITY_EVENT_LEDGER_PQC_MODE = 'require';
        process.env.SECURITY_EVENT_LEDGER_PQC_SIGNING_KEY_REF = JSON.stringify(signingKey);

        const service = loadService();
        await service.appendSecurityEventToLedger({ event: 'a', requestId: 'r1' });
        await service.appendSecurityEventToLedger({ event: 'b', requestId: 'r2' });

        const record = mockLedgerState.records[0];
        record.pqcSignature = record.pqcSignature.slice(0, -4)
            + (record.pqcSignature.endsWith('AAAA') ? 'BBBB' : 'AAAA');

        const outcome = await service.verifySecurityEventLedger({});
        expect(outcome.verified).toBe(false);
        expect(outcome.reason).toBe('pqc_signature_mismatch');
        expect(outcome.brokenAt).toBe(1);
    });

    test('require mode blocks an unsigned append without consuming a sequence number', async () => {
        process.env.SECURITY_EVENT_LEDGER_PQC_MODE = 'require';

        const service = loadService();
        const outcome = await service.appendSecurityEventToLedger({ event: 'a', requestId: 'r1' });

        expect(outcome.appended).toBe(false);
        expect(outcome.error).toBe('pqc_signing_unavailable');
        expect(mockLedgerState.records).toHaveLength(0);
        expect(mockLedgerState.seq).toBe(0);

        // Once the key is available, the chain must start at seq 1 rather than
        // inheriting a hole from the blocked attempt.
        const signingKey = generateHybridSigningKey();
        process.env.SECURITY_EVENT_LEDGER_PQC_SIGNING_KEY_REF = JSON.stringify(signingKey);
        const appended = await service.appendSecurityEventToLedger({ event: 'b', requestId: 'r2' });
        expect(appended).toMatchObject({ appended: true, seq: 1 });

        const verified = await service.verifySecurityEventLedger({});
        expect(verified.verified).toBe(true);
    });

    test('verifies records signed under a previous key during rotation', async () => {
        const oldKey = generateHybridSigningKey();
        const newKey = generateHybridSigningKey();
        process.env.SECURITY_EVENT_LEDGER_PQC_MODE = 'require';
        process.env.SECURITY_EVENT_LEDGER_PQC_SIGNING_KEY_REF = JSON.stringify(oldKey);

        const before = loadService();
        await before.appendSecurityEventToLedger({ event: 'before', requestId: 'r1' });

        process.env.SECURITY_EVENT_LEDGER_PQC_SIGNING_KEY_REF = JSON.stringify(newKey);
        process.env.SECURITY_EVENT_LEDGER_PQC_PREVIOUS_KEY_REFS = JSON.stringify(oldKey);
        const after = loadService();
        await after.appendSecurityEventToLedger({ event: 'after', requestId: 'r2' });

        const outcome = await after.verifySecurityEventLedger({});
        expect(outcome.verified).toBe(true);
        expect(outcome.pqc.checked).toBe(2);
    });

    test('off mode keeps the legacy HMAC path and reports unsigned records', async () => {
        process.env.SECURITY_EVENT_LEDGER_PQC_MODE = 'off';
        const service = loadService();
        await service.appendSecurityEventToLedger({ event: 'a', requestId: 'r1' });
        await service.appendSecurityEventToLedger({ event: 'b', requestId: 'r2' });

        expect(mockLedgerState.records[0].pqcSignature).toBeUndefined();
        const outcome = await service.verifySecurityEventLedger({});
        expect(outcome.verified).toBe(true);
        expect(outcome.pqc).toMatchObject({ mode: 'off', checked: 0, unsigned: 2 });
    });

    test('defaults to require mode and blocks unsigned appends without a signing key reference', async () => {
        const service = loadService();
        expect(service.resolveLedgerPqcMode()).toBe('require');
        const outcome = await service.appendSecurityEventToLedger({ event: 'a', requestId: 'r1' });

        expect(outcome).toMatchObject({
            enabled: true,
            appended: false,
            error: 'pqc_signing_unavailable',
            pqc: { mode: 'require', signed: false },
        });
        expect(mockLedgerState.records).toHaveLength(0);
        expect(mockLedgerState.seq).toBe(0);
    });

    test('default mode signs and verifies when a signing key reference is configured', async () => {
        const signingKey = generateHybridSigningKey();
        process.env.SECURITY_EVENT_LEDGER_PQC_SIGNING_KEY_REF = JSON.stringify(signingKey);

        const service = loadService();
        expect(service.resolveLedgerPqcMode()).toBe('require');
        const appended = await service.appendSecurityEventToLedger({ event: 'a', requestId: 'r1' });
        expect(appended).toMatchObject({
            appended: true,
            pqc: { mode: 'require', signed: true, keyId: signingKey.keyId },
        });
        expect(mockLedgerState.records[0].pqcSignature.startsWith('pqcsig1.')).toBe(true);

        const verified = await service.verifySecurityEventLedger({});
        expect(verified.verified).toBe(true);
        expect(verified.pqc).toMatchObject({ mode: 'require', checked: 1, unsigned: 0 });
    });

    test('require mode rejects unsigned records by default unless a floor permits a prefix', async () => {
        process.env.SECURITY_EVENT_LEDGER_PQC_MODE = 'off';
        const offline = loadService();
        await offline.appendSecurityEventToLedger({ event: 'a', requestId: 'r1' });
        await offline.appendSecurityEventToLedger({ event: 'b', requestId: 'r2' });

        const signingKey = generateHybridSigningKey();
        process.env.SECURITY_EVENT_LEDGER_PQC_MODE = 'require';
        process.env.SECURITY_EVENT_LEDGER_PQC_SIGNING_KEY_REF = JSON.stringify(signingKey);
        const verifier = loadService();

        const strict = await verifier.verifySecurityEventLedger({});
        expect(strict.verified).toBe(false);
        expect(strict.reason).toBe('pqc_signature_missing');
        expect(strict.brokenAt).toBe(1);

        const floorStillEnforced = await verifier.verifySecurityEventLedger({ pqcRequiredFromSeq: 2 });
        expect(floorStillEnforced.verified).toBe(false);
        expect(floorStillEnforced.reason).toBe('pqc_signature_missing');
        expect(floorStillEnforced.brokenAt).toBe(2);

        const permitted = await verifier.verifySecurityEventLedger({ pqcRequiredFromSeq: 3 });
        expect(permitted.verified).toBe(true);
        expect(permitted.pqc).toMatchObject({ mode: 'require', checked: 0, unsigned: 2 });

        process.env.SECURITY_EVENT_LEDGER_PQC_REQUIRED_FROM_SEQ = '3';
        const envPermitted = await verifier.verifySecurityEventLedger({});
        expect(envPermitted.verified).toBe(true);

        process.env.SECURITY_EVENT_LEDGER_PQC_REQUIRED_FROM_SEQ = 'not-a-number';
        const invalid = await verifier.verifySecurityEventLedger({});
        expect(invalid.verified).toBe(false);
        expect(invalid.reason).toBe('pqc_config_invalid');

        delete process.env.SECURITY_EVENT_LEDGER_PQC_REQUIRED_FROM_SEQ;
        process.env.SECURITY_EVENT_LEDGER_PQC_MODE = 'bogus';
        process.env.SECURITY_EVENT_LEDGER_PQC_SIGNING_KEY_REF = '';
        const invalidMode = await verifier.verifySecurityEventLedger({});
        expect(invalidMode.verified).toBe(false);
        expect(invalidMode.reason).toBe('pqc_config_invalid');
    });

    test('rejects stored PQC key metadata that does not match the signature token', async () => {
        const signingKey = generateHybridSigningKey();
        process.env.SECURITY_EVENT_LEDGER_PQC_MODE = 'require';
        process.env.SECURITY_EVENT_LEDGER_PQC_SIGNING_KEY_REF = JSON.stringify(signingKey);
        const service = loadService();
        await service.appendSecurityEventToLedger({ event: 'a', requestId: 'r1' });

        const record = mockLedgerState.records[0];
        record.pqcKeyId = 'pqc-00000000000000000000000000000000';
        const keyMismatch = await service.verifySecurityEventLedger({});
        expect(keyMismatch.verified).toBe(false);
        expect(keyMismatch.reason).toBe('pqc_metadata_mismatch');
        expect(keyMismatch.brokenAt).toBe(1);

        record.pqcKeyId = signingKey.keyId;
        record.pqcAlgorithm = 'Ed25519+RSA-2048';
        const algorithmMismatch = await service.verifySecurityEventLedger({});
        expect(algorithmMismatch.verified).toBe(false);
        expect(algorithmMismatch.reason).toBe('pqc_metadata_mismatch');
    });

    test('rejects a signature keyId that is not among the loaded verification keys', async () => {
        const signingKey = generateHybridSigningKey();
        process.env.SECURITY_EVENT_LEDGER_PQC_MODE = 'require';
        process.env.SECURITY_EVENT_LEDGER_PQC_SIGNING_KEY_REF = JSON.stringify(signingKey);
        const service = loadService();
        await service.appendSecurityEventToLedger({ event: 'a', requestId: 'r1' });

        const record = mockLedgerState.records[0];
        const segments = record.pqcSignature.split('.');
        segments[1] = 'pqc-11111111111111111111111111111111';
        record.pqcSignature = segments.join('.');
        record.pqcKeyId = segments[1];

        const outcome = await service.verifySecurityEventLedger({});
        expect(outcome.verified).toBe(false);
        expect(outcome.reason).toBe('pqc_key_unavailable');
        expect(outcome.brokenAt).toBe(1);
    });

    test('verifies legacy v1 PQC-signed records using the v1 message and context', async () => {
        const signingKey = generateHybridSigningKey();
        const payload = {
            event: 'legacy-pq',
            requestId: 'legacy-1',
            metadata: { nested: { version: 1 } },
        };
        const integrity = computeRecordIntegrity({
            seq: 1,
            prevHash: 'genesis',
            payload,
            integrityVersion: 1,
        });
        const signed = hybridSignature.sign(
            computePqcSignedMessage({
                seq: 1,
                prevHash: 'genesis',
                hash: integrity.hash,
                payload,
                integrityVersion: 1,
            }),
            signingKey,
            { context: 'aura:security-event-ledger:v1' }
        );
        mockLedgerState.seq = 1;
        mockLedgerState.lastHash = integrity.hash;
        mockLedgerState.records.push({
            seq: 1,
            eventId: 'legacy-1:1',
            prevHash: 'genesis',
            hash: integrity.hash,
            signature: integrity.signature,
            payload,
            pqcSignature: hybridSignature.serializeSignature(signed),
            pqcKeyId: signed.keyId,
            pqcAlgorithm: signed.alg,
        });

        process.env.SECURITY_EVENT_LEDGER_PQC_MODE = 'require';
        process.env.SECURITY_EVENT_LEDGER_PQC_SIGNING_KEY_REF = JSON.stringify(signingKey);
        const service = loadService();
        const outcome = await service.verifySecurityEventLedger({});
        expect(outcome.verified).toBe(true);
        expect(outcome.pqc.checked).toBe(1);
    });
});
