const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const mongoose = require('mongoose');
const AdminRecoveryGrant = require('../models/AdminRecoveryGrant');
const User = require('../models/User');
const {
    GRANT_ENVELOPE_AAD,
    GRANT_ENVELOPE_CONTEXT,
    assertEnvelopeTokenSyntax,
    describeGrantEnvelope,
    openGrantEnvelope,
    sealGrantEnvelope,
} = require('../security/pqc/adminRecoveryGrantEnvelope');
const {
    getPqcCapabilities,
} = require('../security/pqc/algorithms');
const hybridKem = require('../security/pqc/hybridKem');
const {
    generateHybridKemKey,
    toPublicRecord,
} = require('../security/pqc/keyMaterial');
const { exchangeAdminRecoveryGrant } = require('../services/adminRecoveryGrantService');
const {
    parseArgs: parseCreateArgs,
    parseDurationSeconds,
} = require('../scripts/create_admin_recovery_grant');
const {
    parseArgs: parseDecryptArgs,
} = require('../scripts/decrypt_admin_recovery_grant');

const repoRoot = path.resolve(__dirname, '..', '..');
const createScript = path.join(repoRoot, 'server', 'scripts', 'create_admin_recovery_grant.js');
const decryptScript = path.join(repoRoot, 'server', 'scripts', 'decrypt_admin_recovery_grant.js');
const CLI_HASH_SECRET = 'a8F4q2L9v7X3m6K1p5R0t8W2z4N7c9B6Y1D3';

const baseGrantPayload = (overrides = {}) => ({
    token: crypto.randomBytes(48).toString('base64url'),
    grantId: crypto.randomUUID(),
    subjectUserId: '69ad4858d9d5e7f7bf8626cb',
    method: 'passkey',
    issuedAt: new Date('2026-12-28T10:00:00.000Z'),
    expiresAt: new Date('2026-12-28T10:10:00.000Z'),
    ...overrides,
});

const flipFirstChar = (value) => `${value[0] === 'A' ? 'B' : 'A'}${value.slice(1)}`;

const makeKeyFileRefs = (tempDir, label, record) => {
    const privatePath = path.join(tempDir, `${label}-private.json`);
    const publicPath = path.join(tempDir, `${label}-public.json`);
    fs.writeFileSync(privatePath, JSON.stringify(record));
    fs.writeFileSync(publicPath, JSON.stringify(toPublicRecord(record)));
    if (process.platform !== 'win32') {
        fs.chmodSync(privatePath, 0o600);
        fs.chmodSync(publicPath, 0o644);
    }
    return {
        privatePath,
        publicPath,
        privateRef: `file:${privatePath}`,
        publicRef: `file:${publicPath}`,
    };
};

const resolveTestMongoUri = () => {
    const { connection } = mongoose;
    return `mongodb://${connection.host}:${connection.port}/${connection.name}`;
};

describe('admin recovery grant PQC envelope and tooling', () => {
    let keyA;
    let keyB;
    const previousMongoUri = process.env.MONGO_URI;

    beforeAll(() => {
        keyA = generateHybridKemKey();
        keyB = generateHybridKemKey();
    });

    afterAll(() => {
        if (previousMongoUri === undefined) delete process.env.MONGO_URI;
        else process.env.MONGO_URI = previousMongoUri;
    });

    test('parses CLI options without truncating inline values containing "="', () => {
        const inlineJson = JSON.stringify({ a: 'b=c' });
        expect(parseCreateArgs([
            `--kem-public-key=${inlineJson}`,
            '--expires-in=10m',
            '--confirm',
            'ISSUE',
            '--reason',
            'lost=admin_factor',
        ])).toEqual({
            'kem-public-key': inlineJson,
            'expires-in': '10m',
            confirm: 'ISSUE',
            reason: 'lost=admin_factor',
        });
        expect(parseCreateArgs(['--kem-public-key', 'file:/tmp/key.json'])).toEqual({
            'kem-public-key': 'file:/tmp/key.json',
        });
        expect(() => parseDurationSeconds('31m')).toThrow(/between 60 seconds and 30 minutes/);
        expect(parseDecryptArgs(['--envelope-file=/tmp/one=two.pqc', '--kem-private-key', 'env:KEY']))
            .toEqual({
                'envelope-file': '/tmp/one=two.pqc',
                'kem-private-key': 'env:KEY',
            });
    });

    test('seals and opens a versioned pqc1 grant envelope', () => {
        const payload = baseGrantPayload();
        const envelope = sealGrantEnvelope(payload, { publicKeyRecord: toPublicRecord(keyA) });
        expect(envelope.startsWith('pqc1.')).toBe(true);
        expect(envelope.split('.')).toHaveLength(7);
        expect(describeGrantEnvelope(envelope)).toEqual({
            version: 1,
            algorithm: 'X25519+ML-KEM-768',
            keyId: keyA.keyId,
        });

        const opened = openGrantEnvelope(envelope, { privateKeyRecord: keyA });
        expect(opened.payload).toEqual({
            version: 1,
            kind: 'aura.admin-recovery-grant',
            token: payload.token,
            grantId: payload.grantId,
            subjectUserId: payload.subjectUserId,
            method: 'passkey',
            issuedAt: '2026-12-28T10:00:00.000Z',
            expiresAt: '2026-12-28T10:10:00.000Z',
        });
        expect(opened.envelope).toEqual({
            version: 1,
            algorithm: 'X25519+ML-KEM-768',
            keyId: keyA.keyId,
        });
    });

    test('rejects decryption with the wrong key and tampered ciphertext', () => {
        const payload = baseGrantPayload();
        const envelope = sealGrantEnvelope(payload, { publicKeyRecord: toPublicRecord(keyA) });

        expect(() => openGrantEnvelope(envelope, { privateKeyRecord: keyB }))
            .toThrow(/keyId does not match/);

        const parts = envelope.split('.');
        parts[6] = flipFirstChar(parts[6]);
        expect(() => openGrantEnvelope(parts.join('.'), { privateKeyRecord: keyA }))
            .toThrow();

        const tamperedTag = envelope.split('.');
        tamperedTag[5] = flipFirstChar(tamperedTag[5]);
        expect(() => openGrantEnvelope(tamperedTag.join('.'), { privateKeyRecord: keyA }))
            .toThrow();
    });

    test('rejects truncated, malformed, downgraded, and oversized envelopes', () => {
        const payload = baseGrantPayload();
        const envelope = sealGrantEnvelope(payload, { publicKeyRecord: toPublicRecord(keyA) });
        const parts = envelope.split('.');

        expect(() => assertEnvelopeTokenSyntax('')).toThrow(/non-empty string/);
        expect(() => assertEnvelopeTokenSyntax(payload.token)).toThrow(/pqc1 hybrid format/);
        expect(() => assertEnvelopeTokenSyntax(envelope.replace(/^pqc1\./, 'pqc2.'))).toThrow(/pqc1 hybrid format/);
        expect(() => assertEnvelopeTokenSyntax(envelope.replace(/^pqc1\./, 'rsa1.'))).toThrow(/pqc1 hybrid format/);
        expect(() => assertEnvelopeTokenSyntax(parts.slice(0, 6).join('.'))).toThrow(/7 segments/);
        expect(() => assertEnvelopeTokenSyntax(`${envelope}.AAAA`)).toThrow(/7 segments/);
        expect(() => assertEnvelopeTokenSyntax(envelope.slice(0, 120))).toThrow();
        const malformed = [...parts];
        malformed[1] = `${malformed[1]}!`;
        expect(() => assertEnvelopeTokenSyntax(malformed.join('.'))).toThrow(/malformed segments/);
        expect(() => assertEnvelopeTokenSyntax(`pqc1.${'a'.repeat(20_000)}`)).toThrow(/too large/);
        expect(() => openGrantEnvelope(envelope.slice(0, 120), { privateKeyRecord: keyA })).toThrow();
    });

    test('rejects unsupported payload versions and kinds even under valid encryption', () => {
        const payload = baseGrantPayload();
        const sealWith = (value) => hybridKem.sealValue(value, {
            publicKeyRecord: toPublicRecord(keyA),
            context: GRANT_ENVELOPE_CONTEXT,
            aad: GRANT_ENVELOPE_AAD,
        });

        const wrongVersion = sealWith({
            ...payload,
            version: 2,
            kind: 'aura.admin-recovery-grant',
        });
        expect(() => openGrantEnvelope(wrongVersion, { privateKeyRecord: keyA }))
            .toThrow(/Unsupported admin recovery grant payload version/);

        const wrongKind = sealWith({
            ...payload,
            version: 1,
            kind: 'aura.field-encryption',
        });
        expect(() => openGrantEnvelope(wrongKind, { privateKeyRecord: keyA }))
            .toThrow(/payload kind is not recognized/);

        expect(() => sealGrantEnvelope({ ...payload, token: 'too-short' }, {
            publicKeyRecord: toPublicRecord(keyA),
        })).toThrow(/valid opaque grant token/);
        // The previous 32-byte (43-char) token size and tokens outside the
        // 48-64 byte contract are rejected for new envelopes.
        expect(() => sealGrantEnvelope({
            ...payload,
            token: crypto.randomBytes(32).toString('base64url'),
        }, {
            publicKeyRecord: toPublicRecord(keyA),
        })).toThrow(/valid opaque grant token/);
        expect(() => sealGrantEnvelope({
            ...payload,
            token: crypto.randomBytes(65).toString('base64url'),
        }, {
            publicKeyRecord: toPublicRecord(keyA),
        })).toThrow(/valid opaque grant token/);
        const maxSizeToken = crypto.randomBytes(64).toString('base64url');
        expect(maxSizeToken).toHaveLength(86);
        expect(openGrantEnvelope(
            sealGrantEnvelope({ ...payload, token: maxSizeToken }, {
                publicKeyRecord: toPublicRecord(keyA),
            }),
            { privateKeyRecord: keyA }
        ).payload.token).toBe(maxSizeToken);
        // Non-canonical base64url (length inside 64-86 chars but trailing bits
        // set, or a length that decodes outside 48-64 bytes) must not pass.
        expect(() => sealGrantEnvelope({
            ...payload,
            token: `${payload.token}A`,
        }, {
            publicKeyRecord: toPublicRecord(keyA),
        })).toThrow(/valid opaque grant token/);
        expect(() => sealGrantEnvelope({
            ...payload,
            token: `${'A'.repeat(85)}B`,
        }, {
            publicKeyRecord: toPublicRecord(keyA),
        })).toThrow(/valid opaque grant token/);
        expect(() => sealGrantEnvelope({
            ...payload,
            token: 'A'.repeat(87),
        }, {
            publicKeyRecord: toPublicRecord(keyA),
        })).toThrow(/valid opaque grant token/);
        expect(() => sealGrantEnvelope({
            ...payload,
            expiresAt: payload.issuedAt,
        }, {
            publicKeyRecord: toPublicRecord(keyA),
        })).toThrow(/expiresAt must be after issuedAt/);
    });

    test('separates grant envelopes from field-encryption KEM tokens', () => {
        const payload = baseGrantPayload();
        const grantEnvelope = sealGrantEnvelope(payload, { publicKeyRecord: toPublicRecord(keyA) });
        const fieldToken = hybridKem.sealValue(payload, { publicKeyRecord: toPublicRecord(keyA) });

        expect(() => hybridKem.openValue(grantEnvelope, {
            privateKeyRecord: keyA,
            context: hybridKem.DEFAULT_CONTEXT,
        })).toThrow();
        expect(() => openGrantEnvelope(fieldToken, { privateKeyRecord: keyA })).toThrow();
    });

    test('fails closed when ML-KEM support is unavailable', () => {
        const payload = baseGrantPayload();
        const envelope = sealGrantEnvelope(payload, { publicKeyRecord: toPublicRecord(keyA) });
        const originalEncapsulate = crypto.encapsulate;
        const originalDecapsulate = crypto.decapsulate;
        try {
            crypto.encapsulate = undefined;
            crypto.decapsulate = undefined;
            const capabilities = getPqcCapabilities({ refresh: true });
            expect(capabilities.algorithms.mlKem.available).toBe(false);
            expect(capabilities.hasKemApi).toBe(false);

            expect(() => sealGrantEnvelope(payload, { publicKeyRecord: toPublicRecord(keyA) }))
                .toThrow(/Post-quantum KEM is unavailable/);
            expect(() => openGrantEnvelope(envelope, { privateKeyRecord: keyA }))
                .toThrow(/Post-quantum KEM is unavailable/);
        } finally {
            crypto.encapsulate = originalEncapsulate;
            crypto.decapsulate = originalDecapsulate;
            expect(getPqcCapabilities({ refresh: true }).algorithms.mlKem.available).toBe(true);
        }
    });

    test('issuance CLI fails closed before database mutation without a usable hybrid KEM key', async () => {
        const email = 'admin-recovery-pqc-preflight@example.com';
        await User.deleteMany({ email });
        const user = await User.create({
            name: 'PQC Preflight Admin',
            email,
            authUid: `pqc-preflight-${crypto.randomUUID()}`,
            isAdmin: true,
            isVerified: true,
            accountState: 'active',
        });
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-pqc-preflight-'));
        try {
            const env = {
                ...process.env,
                NODE_ENV: 'test',
                MONGO_URI: 'mongodb://127.0.0.1:1/aura-must-not-be-contacted',
                ADMIN_SECURITY_STATE_ENGINE_V2: 'true',
                ADMIN_PASSKEY_ENROLLMENT: 'true',
                ADMIN_PASSKEY_CHALLENGE: 'true',
                ADMIN_RECOVERY_GRANTS: 'true',
                ADMIN_ASSURANCE_ENFORCEMENT: 'true',
                ADMIN_SECURITY_HASH_SECRET: CLI_HASH_SECRET,
                ADMIN_SECURITY_HASH_PROFILE: 'v2',
                ADMIN_SECURITY_HASH_LEGACY_V1_READ: 'true',
                ADMIN_RECOVERY_TWO_PERSON_REQUIRED: 'false',
                MFA_ENABLED: 'true',
                MFA_PASSKEY_ENABLED: 'true',
                AUTH_WEBAUTHN_RP_ID: 'localhost',
                AUTH_WEBAUTHN_ORIGIN: 'https://localhost',
                AUTH_WEBAUTHN_USER_VERIFICATION: 'required',
                ADMIN_ALLOWLIST_EMAILS: email,
                ADMIN_REQUIRE_ALLOWLIST: 'true',
            };
            const result = spawnSync(process.execPath, [
                createScript,
                '--user-id', String(user._id),
                '--method', 'passkey',
                '--expires-in', '10m',
                '--reason', 'lost_admin_factor',
                '--ticket', 'SEC-PQC-CLI-2',
                '--operator', 'operator-pqc',
                '--kem-public-key', `file:${path.join(tempDir, 'missing-key.json')}`,
                '--confirm', 'ISSUE',
            ], {
                cwd: repoRoot,
                env,
                encoding: 'utf8',
                timeout: 60_000,
            });
            expect(result.status).not.toBe(0);
            expect(result.stdout.trim()).toBe('');
            expect(result.stderr).toMatch(/kem|key|pqc|hybrid/i);
            expect(await AdminRecoveryGrant.countDocuments({ subjectUser: user._id })).toBe(0);
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
            await AdminRecoveryGrant.deleteMany({ subjectUser: user._id });
            await User.deleteMany({ email });
        }
    });

    test('issues a sealed envelope through the CLI and decrypts it via stdin or file', async () => {
        await AdminRecoveryGrant.deleteMany({});
        const email = 'admin-recovery-pqc-cli@example.com';
        await User.deleteMany({ email });
        const user = await User.create({
            name: 'PQC CLI Admin',
            email,
            authUid: `pqc-cli-${crypto.randomUUID()}`,
            isAdmin: true,
            isVerified: true,
            accountState: 'active',
        });

        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-pqc-grant-'));
        const previousEnv = {
            MONGO_URI: process.env.MONGO_URI,
            ADMIN_SECURITY_HASH_SECRET: process.env.ADMIN_SECURITY_HASH_SECRET,
            ADMIN_SECURITY_HASH_PROFILE: process.env.ADMIN_SECURITY_HASH_PROFILE,
            ADMIN_SECURITY_HASH_LEGACY_V1_READ: process.env.ADMIN_SECURITY_HASH_LEGACY_V1_READ,
            ADMIN_SECURITY_HASH_PREVIOUS_SECRETS: process.env.ADMIN_SECURITY_HASH_PREVIOUS_SECRETS,
        };
        try {
            const refsA = makeKeyFileRefs(tempDir, 'key-a', keyA);
            const refsB = makeKeyFileRefs(tempDir, 'key-b', keyB);
            const mongoUri = resolveTestMongoUri();
            process.env.MONGO_URI = mongoUri;
            process.env.ADMIN_SECURITY_HASH_SECRET = CLI_HASH_SECRET;
            process.env.ADMIN_SECURITY_HASH_PROFILE = 'v2';
            process.env.ADMIN_SECURITY_HASH_LEGACY_V1_READ = 'true';
            delete process.env.ADMIN_SECURITY_HASH_PREVIOUS_SECRETS;
            const env = {
                ...process.env,
                NODE_ENV: 'test',
                MONGO_URI: mongoUri,
                ADMIN_SECURITY_STATE_ENGINE_V2: 'true',
                ADMIN_PASSKEY_ENROLLMENT: 'true',
                ADMIN_PASSKEY_CHALLENGE: 'true',
                ADMIN_RECOVERY_GRANTS: 'true',
                ADMIN_ASSURANCE_ENFORCEMENT: 'true',
                ADMIN_SECURITY_HASH_SECRET: CLI_HASH_SECRET,
                ADMIN_SECURITY_HASH_PROFILE: 'v2',
                ADMIN_SECURITY_HASH_LEGACY_V1_READ: 'true',
                ADMIN_RECOVERY_TWO_PERSON_REQUIRED: 'false',
                AUTH_SESSION_ALLOW_MEMORY_FALLBACK: 'false',
                MFA_ENABLED: 'true',
                MFA_PASSKEY_ENABLED: 'true',
                AUTH_WEBAUTHN_RP_ID: 'localhost',
                AUTH_WEBAUTHN_ORIGIN: 'https://localhost',
                AUTH_WEBAUTHN_USER_VERIFICATION: 'required',
                ADMIN_ALLOWLIST_EMAILS: email,
                ADMIN_REQUIRE_ALLOWLIST: 'true',
            };

            const createResult = spawnSync(process.execPath, [
                createScript,
                '--user-id', String(user._id),
                '--method', 'passkey',
                '--expires-in', '10m',
                '--reason', 'lost_admin_factor',
                '--ticket', 'SEC-PQC-CLI-1',
                '--operator', 'operator-pqc',
                '--kem-public-key', refsA.publicRef,
                '--confirm', 'ISSUE',
            ], {
                cwd: repoRoot,
                env,
                encoding: 'utf8',
                timeout: 60_000,
            });
            if (createResult.status !== 0) {
                throw new Error(`create CLI failed (${createResult.status}): ${createResult.stderr}`);
            }
            const stdoutLines = createResult.stdout.trim().split(/\r?\n/);
            expect(stdoutLines).toHaveLength(1);
            const envelope = stdoutLines[0];
            expect(envelope.startsWith('pqc1.')).toBe(true);
            expect(envelope.split('.')).toHaveLength(7);

            const grant = await AdminRecoveryGrant.findOne({ subjectUser: user._id, state: 'active' })
                .select('+tokenHash')
                .lean();
            expect(grant).toBeTruthy();
            expect(grant.tokenHashVersion).toBe('v2');
            expect(grant.operatorHashVersion).toBe('v2');
            expect(grant.ticketHashVersion).toBe('v2');
            expect(grant.envelopeVersion).toBe(1);
            expect(grant.envelopeAlgorithm).toBe('X25519+ML-KEM-768');
            expect(grant.envelopeKeyId).toBe(keyA.keyId);
            expect(JSON.stringify(grant)).not.toContain(envelope);

            const envelopePath = path.join(tempDir, 'grant.pqc');
            fs.writeFileSync(envelopePath, `${envelope}\n`);
            const decryptFromFile = spawnSync(process.execPath, [
                decryptScript,
                '--envelope-file', envelopePath,
                '--kem-private-key', refsA.privateRef,
            ], {
                cwd: repoRoot,
                env,
                encoding: 'utf8',
                timeout: 60_000,
            });
            if (decryptFromFile.status !== 0) {
                throw new Error(`decrypt CLI failed (${decryptFromFile.status}): ${decryptFromFile.stderr}`);
            }
            const token = decryptFromFile.stdout.trim();
            expect(Buffer.from(token, 'base64url')).toHaveLength(48);
            expect(decryptFromFile.stderr).not.toContain(token);
            expect(createResult.stderr).not.toContain(token);
            const metadata = JSON.parse(decryptFromFile.stderr);
            expect(metadata).toMatchObject({
                envelopeVersion: 1,
                algorithm: 'X25519+ML-KEM-768',
                keyId: keyA.keyId,
                grantId: grant.grantId,
                subjectUserId: String(user._id),
                method: 'passkey',
                expired: false,
            });
            expect(JSON.stringify(metadata)).not.toContain(token);

            const decryptFromStdin = spawnSync(process.execPath, [
                decryptScript,
                '--kem-private-key', refsA.privateRef,
            ], {
                cwd: repoRoot,
                env,
                input: envelope,
                encoding: 'utf8',
                timeout: 60_000,
            });
            if (decryptFromStdin.status !== 0) {
                throw new Error(`stdin decrypt CLI failed (${decryptFromStdin.status}): ${decryptFromStdin.stderr}`);
            }
            expect(decryptFromStdin.stdout.trim()).toBe(token);

            const wrongKey = spawnSync(process.execPath, [
                decryptScript,
                '--envelope-file', envelopePath,
                '--kem-private-key', refsB.privateRef,
            ], {
                cwd: repoRoot,
                env,
                encoding: 'utf8',
                timeout: 60_000,
            });
            expect(wrongKey.status).not.toBe(0);
            expect(wrongKey.stdout.trim()).toBe('');
            expect(wrongKey.stderr).not.toContain(token);
            expect(wrongKey.stderr).not.toContain(envelope);

            const exchanged = await exchangeAdminRecoveryGrant({
                plaintextToken: token,
                user,
                sessionId: 'pqc-cli-session',
            });
            expect(exchanged).toBeTruthy();
            expect(exchanged.grant.grantId).toBe(grant.grantId);
        } finally {
            for (const [name, value] of Object.entries(previousEnv)) {
                if (value === undefined) delete process.env[name];
                else process.env[name] = value;
            }
            fs.rmSync(tempDir, { recursive: true, force: true });
            await AdminRecoveryGrant.deleteMany({ subjectUser: user._id });
            await User.deleteMany({ email });
        }
    });
});
