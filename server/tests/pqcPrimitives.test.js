'use strict';

const crypto = require('crypto');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const algorithms = require('../security/pqc/algorithms');
const keyMaterial = require('../security/pqc/keyMaterial');
const kem = require('../security/pqc/hybridKem');
const signature = require('../security/pqc/hybridSignature');
const {
    PqcKeyRegistry,
    KMS_PREFIX,
    recordContainsPrivateKeyMaterial,
} = require('../security/pqc/keyRegistry');
const {
    KMS_WRAPPED_KEY_KIND,
    KMS_WRAPPED_KEY_VERSION,
    KMS_ENCRYPTION_CONTEXT,
    decodeKmsKeyEnvelope,
    unwrapKeyRecordFromKms,
    wrapKeyRecordWithKms,
} = require('../security/pqc/kmsKeyCustody');

const capabilities = algorithms.getPqcCapabilities();
const describeWithPqc = capabilities.fullyAvailable ? describe : describe.skip;

jest.setTimeout(60000);

describeWithPqc('PQC primitives', () => {
    let kemKey;
    let signingKey;
    let slhKey;

    beforeAll(() => {
        kemKey = keyMaterial.generateHybridKemKey();
        signingKey = keyMaterial.generateHybridSigningKey();
        slhKey = keyMaterial.generateSlhDsaKey();
    });

    describe('hybrid KEM', () => {
        test('seals and opens a value with context and AAD binding', () => {
            const token = kem.sealToken('MG Road apartment 42', {
                publicKeyRecord: kemKey,
                context: 'test:field-encryption',
                aad: 'record-42',
            });

            expect(token.startsWith('pqc1.')).toBe(true);
            expect(kem.openToken(token, {
                privateKeyRecord: kemKey,
                context: 'test:field-encryption',
                aad: 'record-42',
            })).toBe('MG Road apartment 42');
        });

        test('rejects a changed AAD, context, ciphertext, or key', () => {
            const token = kem.sealToken('sensitive', {
                publicKeyRecord: kemKey,
                context: 'test:field-encryption',
                aad: 'record-42',
            });

            expect(() => kem.openToken(token, {
                privateKeyRecord: kemKey,
                context: 'test:field-encryption',
                aad: 'record-43',
            })).toThrow();

            expect(() => kem.openToken(token, {
                privateKeyRecord: kemKey,
                context: 'test:other',
                aad: 'record-42',
            })).toThrow();

            const tampered = token.slice(0, -4) + (token.endsWith('AAAA') ? 'BBBB' : 'AAAA');
            expect(() => kem.openToken(tampered, {
                privateKeyRecord: kemKey,
                context: 'test:field-encryption',
                aad: 'record-42',
            })).toThrow();

            const otherKey = keyMaterial.generateHybridKemKey();
            expect(() => kem.openToken(token, {
                privateKeyRecord: otherKey,
                context: 'test:field-encryption',
                aad: 'record-42',
            })).toThrow(/keyId/i);
        });

        test('wraps and unwraps a 32-byte data key under a separate context', () => {
            const dataKey = crypto.randomBytes(32);
            const wrapped = kem.wrapDataKey(dataKey, { publicKeyRecord: kemKey });
            expect(kem.unwrapDataKey(wrapped, { privateKeyRecord: kemKey }).equals(dataKey)).toBe(true);
            expect(() => kem.wrapDataKey(crypto.randomBytes(16), { publicKeyRecord: kemKey }))
                .toThrow(/32 bytes/);
        });

        test('reports envelope dimensions without decrypting', () => {
            const token = kem.sealToken('hello', { publicKeyRecord: kemKey });
            expect(kem.describeEnvelope(token)).toMatchObject({
                v: 1,
                alg: algorithms.KEM_ALGORITHM,
                keyId: kemKey.keyId,
                ephemeralPublicKeyBytes: kem.X25519_PUBLIC_DER_BYTES,
                mlKemCiphertextBytes: kem.ML_KEM_768_CIPHERTEXT_BYTES,
            });
        });

        test('rejects non-canonical base64url envelope fields', () => {
            const token = kem.sealToken('canonical', { publicKeyRecord: kemKey });
            expect(() => kem.parseEnvelope(`${token}!`)).toThrow(/canonical base64url/);
            expect(() => kem.describeEnvelope(`${token}!`)).toThrow(/canonical base64url/);
            expect(() => kem.openToken(`${token}!`, { privateKeyRecord: kemKey }))
                .toThrow(/canonical base64url/);
        });

        test('rejects non-canonical base64url key material', () => {
            expect(keyMaterial.fromBase64Url('AA', 'test').equals(Buffer.alloc(1))).toBe(true);
            expect(() => keyMaterial.fromBase64Url('AB', 'test')).toThrow(/canonical base64url/);
            expect(() => keyMaterial.fromBase64Url('AA==', 'test')).toThrow(/canonical base64url/);
            expect(() => keyMaterial.fromBase64Url('A A', 'test')).toThrow(/canonical base64url/);
            const malformed = {
                ...kemKey,
                x25519: {
                    ...kemKey.x25519,
                    privateKey: `${kemKey.x25519.privateKey}!`,
                },
            };
            expect(() => keyMaterial.loadKemKeyRecord(malformed)).toThrow(/canonical base64url/);
        });
    });

    describe('hybrid signatures', () => {
        test('requires both Ed25519 and ML-DSA-65 to verify', () => {
            const signed = signature.sign('ledger-entry', signingKey, { context: 'test:ledger' });
            const token = signature.serializeSignature(signed);

            const result = signature.verify('ledger-entry', token, signingKey, { context: 'test:ledger' });
            expect(result).toMatchObject({ valid: true, ed25519: true, mlDsa: true, keyId: signingKey.keyId });
        });

        test('rejects a changed message or context', () => {
            const signed = signature.sign('ledger-entry', signingKey, { context: 'test:ledger' });
            expect(signature.verify('ledger-entry-2', signed, signingKey, { context: 'test:ledger' }).valid).toBe(false);
            expect(signature.verify('ledger-entry', signed, signingKey, { context: 'test:other' }).valid).toBe(false);
        });

        test('rejects a tampered ML-DSA component', () => {
            const signed = signature.sign('ledger-entry', signingKey, { context: 'test:ledger' });
            const raw = Buffer.from(signed.mlDsa, 'base64url');
            raw[0] ^= 0xff;
            const tampered = { ...signed, mlDsa: raw.toString('base64url') };
            const result = signature.verify('ledger-entry', tampered, signingKey, { context: 'test:ledger' });
            expect(result.valid).toBe(false);
            expect(result.ed25519).toBe(true);
            expect(result.mlDsa).toBe(false);
        });

        test('SLH-DSA signs and verifies long-lived checkpoints', () => {
            const signed = signature.signSlhDsa('checkpoint', slhKey, { context: 'test:checkpoint' });
            expect(signature.verifySlhDsa('checkpoint', signed, slhKey, { context: 'test:checkpoint' }).valid).toBe(true);
            expect(signature.verifySlhDsa('checkpoint', signed, slhKey, { context: 'test:other' }).valid).toBe(false);
            expect(() => signature.verifySlhDsa('checkpoint', [], slhKey))
                .toThrow(/must be a token string or object/);
        });

        test('rejects non-canonical base64url signature spellings', () => {
            const signed = signature.sign('ledger-entry', signingKey, { context: 'test:ledger' });
            const token = signature.serializeSignature(signed);
            expect(() => signature.parseSignature(`${token}!`)).toThrow(/canonical base64url/);
            expect(() => signature.verify('ledger-entry', `${token}!`, signingKey, { context: 'test:ledger' }))
                .toThrow(/canonical base64url/);
        });
    });

    describe('key registry', () => {
        let directory;

        beforeAll(() => {
            directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-pqc-'));
        });

        afterAll(() => {
            fs.rmSync(directory, { recursive: true, force: true });
        });

        test('loads inline JSON and base64 JSON references', async () => {
            const registry = new PqcKeyRegistry();
            const inline = await registry.load('hybrid-kem', JSON.stringify(kemKey));
            expect(inline.keyId).toBe(kemKey.keyId);

            const encoded = `base64-json:${Buffer.from(JSON.stringify(signingKey)).toString('base64')}`;
            const decoded = await registry.load('hybrid-signature', encoded);
            expect(decoded.keyId).toBe(signingKey.keyId);
        });

        test('loads a file reference and exposes only metadata in status', async () => {
            const filePath = path.join(directory, 'kem.json');
            fs.writeFileSync(filePath, JSON.stringify(kemKey), { mode: 0o600 });
            const registry = new PqcKeyRegistry();
            const loaded = await registry.load('hybrid-kem', `file:${filePath}`);

            expect(loaded.keyId).toBe(kemKey.keyId);
            const status = JSON.stringify(registry.getStatus());
            expect(status).not.toContain(kemKey.x25519.privateKey);
            expect(status).not.toContain(kemKey.mlKem.privateKey);
        });

        test('loads public-only records for verification', async () => {
            const registry = new PqcKeyRegistry();
            const publicRecord = keyMaterial.toPublicRecord(signingKey);
            const loaded = await registry.loadPublic('hybrid-signature', publicRecord);
            expect(loaded.keyId).toBe(signingKey.keyId);
            expect(loaded.publicKeys.ed25519.asymmetricKeyType).toBe('ed25519');
        });

        test('loadPublic strips private material from a full key record', async () => {
            const registry = new PqcKeyRegistry();
            const loaded = await registry.loadPublic('hybrid-signature', signingKey);
            const serialized = JSON.stringify(loaded.publicRecord);
            expect(loaded.keyId).toBe(signingKey.keyId);
            expect(serialized).not.toContain(signingKey.ed25519.privateKey);
            expect(serialized).not.toContain(signingKey.mlDsa.privateKey);
        });

        test('loads an SSM SecureString reference through an injected client', async () => {
            const sent = [];
            const ssmClient = {
                send: jest.fn(async (command) => {
                    sent.push(command.input);
                    return { Parameter: { Value: JSON.stringify(signingKey) } };
                }),
            };
            const registry = new PqcKeyRegistry({ ssmClient });
            const loaded = await registry.load('hybrid-signature', 'ssm:/aura/test/pqc/ledger-signing');

            expect(loaded.keyId).toBe(signingKey.keyId);
            expect(loaded.source).toBe('ssm');
            expect(sent[0]).toMatchObject({
                Name: '/aura/test/pqc/ledger-signing',
                WithDecryption: true,
            });
            const status = JSON.stringify(registry.getStatus());
            expect(status).not.toContain(signingKey.mlDsa.privateKey);
        });

        test('loads current plus previous keys for rotation', async () => {
            const newer = keyMaterial.generateHybridKemKey();
            const registry = new PqcKeyRegistry();
            const rotated = await registry.loadRotated('hybrid-kem', newer, [kemKey]);

            expect(rotated.current.keyId).toBe(newer.keyId);
            expect(rotated.previous.map((entry) => entry.keyId)).toContain(kemKey.keyId);
        });

        test('fails closed on an ambiguous reference', async () => {
            const registry = new PqcKeyRegistry();
            await expect(registry.load('hybrid-kem', 'just-a-string')).rejects.toThrow(/ambiguous/i);
        });

        test('detects escaped and nested private-key properties in parsed key records', () => {
            const escaped = JSON.parse('{"outer":{"priv\\u0061teKey":"secret"}}');
            expect(recordContainsPrivateKeyMaterial(escaped)).toBe(true);
            expect(recordContainsPrivateKeyMaterial({ nested: [{ deeper: { privateKey: '' } }] })).toBe(true);
            expect(recordContainsPrivateKeyMaterial(keyMaterial.toPublicRecord(kemKey))).toBe(false);
        });

        const permissionTest = process.platform === 'win32' ? test.skip : test;
        permissionTest('rejects group/other-readable private key files on POSIX', async () => {
            const filePath = path.join(directory, 'world-readable-kem.json');
            fs.writeFileSync(filePath, JSON.stringify(kemKey), { mode: 0o644 });
            const registry = new PqcKeyRegistry();
            await expect(registry.load('hybrid-kem', `file:${filePath}`)).rejects.toThrow(/chmod 600/);

            const escapedPath = path.join(directory, 'world-readable-escaped-kem.json');
            const escapedJson = JSON.stringify(kemKey).replace(/"privateKey"/g, '"priv\\u0061teKey"');
            fs.writeFileSync(escapedPath, escapedJson, { mode: 0o644 });
            await expect(registry.load('hybrid-kem', `file:${escapedPath}`)).rejects.toThrow(/chmod 600/);
        });
    });

    describe('KMS key custody', () => {
        const makeFakeKmsClient = ({ resolvedKeyId = '' } = {}) => {
            const ciphertexts = new Map();
            let sequence = 0;
            const contextMatches = (expected, actual) => {
                const expectedKeys = Object.keys(expected || {}).sort();
                const actualKeys = Object.keys(actual || {}).sort();
                return expectedKeys.length === actualKeys.length
                    && expectedKeys.every((key, index) => (
                        key === actualKeys[index] && expected[key] === actual[key]
                    ));
            };
            const kmsClient = {
                send: jest.fn(async (command) => {
                    if (command.constructor.name === 'EncryptCommand') {
                        const blob = Buffer.from(JSON.stringify({
                            keyId: command.input.KeyId,
                            n: sequence += 1,
                        }));
                        const encryptionContext = command.input.EncryptionContext
                            ? { ...command.input.EncryptionContext }
                            : null;
                        ciphertexts.set(blob.toString('base64'), {
                            plaintext: Buffer.from(command.input.Plaintext),
                            encryptionContext,
                        });
                        return {
                            CiphertextBlob: blob,
                            ...(resolvedKeyId ? { KeyId: resolvedKeyId } : {}),
                        };
                    }
                    if (command.constructor.name === 'DecryptCommand') {
                        const key = Buffer.from(command.input.CiphertextBlob).toString('base64');
                        const entry = ciphertexts.get(key);
                        if (!entry) throw new Error('KMS key unavailable');
                        if (!contextMatches(entry.encryptionContext, command.input.EncryptionContext)) {
                            throw new Error('KMS EncryptionContext mismatch');
                        }
                        return { Plaintext: Buffer.from(entry.plaintext) };
                    }
                    throw new Error(`Unexpected KMS command: ${command.constructor.name}`);
                }),
            };
            return kmsClient;
        };

        const stripPublicKeys = (record) => {
            const copy = JSON.parse(JSON.stringify(record));
            for (const keyName of ['x25519', 'mlKem', 'ed25519', 'mlDsa', 'slhDsa']) {
                if (copy[keyName]) delete copy[keyName].publicKey;
            }
            return copy;
        };

        test('wraps a compact record in a KMS-bound ciphertext envelope and unwraps it', async () => {
            const kmsClient = makeFakeKmsClient();
            const compactKem = stripPublicKeys(kemKey);
            const envelope = await wrapKeyRecordWithKms(compactKem, {
                kmsKeyId: 'alias/aura-operator-kem',
                kmsClient,
            });

            expect(KMS_WRAPPED_KEY_VERSION).toBe(2);
            expect(envelope).toMatchObject({
                version: 2,
                kind: KMS_WRAPPED_KEY_KIND,
                kmsKeyId: 'alias/aura-operator-kem',
            });
            expect(JSON.stringify(envelope)).not.toContain(kemKey.x25519.privateKey);
            expect(JSON.stringify(envelope)).not.toContain(kemKey.mlKem.privateKey);
            const encryptCall = kmsClient.send.mock.calls[0][0];
            expect(encryptCall.constructor.name).toBe('EncryptCommand');
            expect(encryptCall.input.KeyId).toBe('alias/aura-operator-kem');
            expect(encryptCall.input.EncryptionContext).toEqual(KMS_ENCRYPTION_CONTEXT);

            const unwrapped = await unwrapKeyRecordFromKms(JSON.stringify(envelope), { kmsClient });
            expect(unwrapped.keyId).toBe(kemKey.keyId);
            const decryptCall = kmsClient.send.mock.calls[1][0];
            expect(decryptCall.constructor.name).toBe('DecryptCommand');
            expect(decryptCall.input.KeyId).toBe('alias/aura-operator-kem');
            expect(decryptCall.input.EncryptionContext).toEqual(KMS_ENCRYPTION_CONTEXT);
        });

        test('rejects v2 KMS envelopes encrypted under a different EncryptionContext', async () => {
            const { EncryptCommand } = require('@aws-sdk/client-kms');
            const kmsClient = makeFakeKmsClient();
            const encrypted = await kmsClient.send(new EncryptCommand({
                KeyId: 'alias/aura-operator-kem',
                Plaintext: Buffer.from(JSON.stringify(stripPublicKeys(kemKey))),
                EncryptionContext: { purpose: 'other', schema: 'v2' },
            }));
            const envelope = {
                version: 2,
                kind: KMS_WRAPPED_KEY_KIND,
                kmsKeyId: 'alias/aura-operator-kem',
                ciphertext: Buffer.from(encrypted.CiphertextBlob).toString('base64'),
            };

            await expect(unwrapKeyRecordFromKms(JSON.stringify(envelope), { kmsClient }))
                .rejects.toThrow(/KMS Decrypt failed.*EncryptionContext/);
        });

        test('decrypts legacy version 1 KMS envelopes without an EncryptionContext', async () => {
            const { EncryptCommand } = require('@aws-sdk/client-kms');
            const kmsClient = makeFakeKmsClient();
            const encrypted = await kmsClient.send(new EncryptCommand({
                KeyId: 'alias/aura-operator-kem',
                Plaintext: Buffer.from(JSON.stringify(stripPublicKeys(kemKey))),
            }));
            const envelope = {
                version: 1,
                kind: KMS_WRAPPED_KEY_KIND,
                kmsKeyId: 'alias/aura-operator-kem',
                ciphertext: Buffer.from(encrypted.CiphertextBlob).toString('base64'),
            };

            const unwrapped = await unwrapKeyRecordFromKms(JSON.stringify(envelope), { kmsClient });
            expect(unwrapped.keyId).toBe(kemKey.keyId);
            const decryptCall = kmsClient.send.mock.calls[1][0];
            expect(decryptCall.constructor.name).toBe('DecryptCommand');
            expect(decryptCall.input.EncryptionContext).toBeUndefined();
        });

        test('binds the KMS envelope to the canonical key ARN returned by Encrypt', async () => {
            const resolvedKeyId = 'arn:aws:kms:ap-south-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab';
            const kmsClient = makeFakeKmsClient({ resolvedKeyId });
            const envelope = await wrapKeyRecordWithKms(stripPublicKeys(kemKey), {
                kmsKeyId: 'alias/aura-operator-kem',
                kmsClient,
            });
            expect(envelope.kmsKeyId).toBe(resolvedKeyId);

            const unwrapped = await unwrapKeyRecordFromKms(JSON.stringify(envelope), { kmsClient });
            expect(unwrapped.keyId).toBe(kemKey.keyId);
            const decryptCall = kmsClient.send.mock.calls[1][0];
            expect(decryptCall.constructor.name).toBe('DecryptCommand');
            expect(decryptCall.input.KeyId).toBe(resolvedKeyId);
        });

        test('rejects records over the KMS Encrypt plaintext limit and malformed envelopes', async () => {
            const kmsClient = makeFakeKmsClient();
            const oversizedRecord = {
                ...stripPublicKeys(signingKey),
                padding: 'x'.repeat(4096),
            };
            await expect(wrapKeyRecordWithKms(oversizedRecord, {
                kmsKeyId: 'alias/aura-operator-signing',
                kmsClient,
            })).rejects.toThrow(/at most 4096/);
            expect(kmsClient.send).not.toHaveBeenCalled();

            expect(() => decodeKmsKeyEnvelope('{"kind":"other"}')).toThrow(/unsupported version/);
            expect(() => decodeKmsKeyEnvelope(JSON.stringify({
                version: 3,
                kind: KMS_WRAPPED_KEY_KIND,
                kmsKeyId: 'alias/x',
                ciphertext: 'AAAA',
            }))).toThrow(/unsupported version/);
            expect(() => decodeKmsKeyEnvelope(JSON.stringify({
                version: '2',
                kind: KMS_WRAPPED_KEY_KIND,
                kmsKeyId: 'alias/x',
                ciphertext: 'AAAA',
            }))).toThrow(/unsupported version/);
            expect(() => decodeKmsKeyEnvelope(JSON.stringify({
                version: 1,
                kind: KMS_WRAPPED_KEY_KIND,
                kmsKeyId: 'alias/x',
                ciphertext: 'not base64!',
            }))).toThrow(/not valid base64/);
            expect(() => decodeKmsKeyEnvelope(JSON.stringify({
                version: 1,
                kind: KMS_WRAPPED_KEY_KIND,
                kmsKeyId: '',
                ciphertext: 'AAAA',
            }))).toThrow(/KMS key id/);
        });

        test('loads a kms:file reference through an injected KMS client without leaking material', async () => {
            const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-pqc-kms-file-'));
            try {
                const kmsClient = makeFakeKmsClient();
                const envelope = await wrapKeyRecordWithKms(stripPublicKeys(kemKey), {
                    kmsKeyId: 'arn:aws:kms:ap-south-1:111122223333:key/test',
                    kmsClient,
                });
                const envelopePath = path.join(directory, 'operator-kem.kms.json');
                fs.writeFileSync(envelopePath, JSON.stringify(envelope), { mode: 0o600 });

                const registry = new PqcKeyRegistry({ kmsClient });
                const loaded = await registry.load('hybrid-kem', `${KMS_PREFIX}file:${envelopePath}`);
                expect(loaded.keyId).toBe(kemKey.keyId);
                expect(loaded.source).toBe('kms');
                expect(loaded.permissionCheck).toEqual({ checked: false, reason: 'kms-decrypt-required' });

                const status = JSON.stringify(registry.getStatus());
                expect(status).toContain('"source":"kms"');
                expect(status).not.toContain(kemKey.mlKem.privateKey);
                expect(status).not.toContain(envelope.ciphertext);

                // loadPublic is for verifier-held public records; a compact
                // KMS-wrapped private record deliberately does not expose the
                // public half without decrypting it.
                await expect(registry.loadPublic('hybrid-kem', `${KMS_PREFIX}file:${envelopePath}`))
                    .rejects.toThrow(/missing x25519\.publicKey/);
            } finally {
                fs.rmSync(directory, { recursive: true, force: true });
            }
        });

        test('loads a kms:ssm reference with injected SSM and KMS clients', async () => {
            const kmsClient = makeFakeKmsClient();
            const kemEnvelope = await wrapKeyRecordWithKms(stripPublicKeys(kemKey), {
                kmsKeyId: 'alias/aura-operator-kms',
                kmsClient,
            });
            const ssmClient = {
                send: jest.fn(async (command) => {
                    expect(command.input).toMatchObject({
                        Name: '/aura/prod-pqc/admin-recovery-grant-kem',
                        WithDecryption: true,
                    });
                    return { Parameter: { Value: JSON.stringify(kemEnvelope) } };
                }),
            };
            const registry = new PqcKeyRegistry({ ssmClient, kmsClient });
            const loaded = await registry.load(
                'hybrid-kem',
                'kms:ssm:/aura/prod-pqc/admin-recovery-grant-kem'
            );
            expect(loaded.keyId).toBe(kemKey.keyId);
            expect(loaded.source).toBe('kms');
            expect(ssmClient.send).toHaveBeenCalledTimes(1);
        });

        test('loads a kms:env reference holding a raw wrapped envelope', async () => {
            const kmsClient = makeFakeKmsClient();
            const envelope = await wrapKeyRecordWithKms(stripPublicKeys(kemKey), {
                kmsKeyId: 'alias/aura-operator-env',
                kmsClient,
            });
            const previous = process.env.AURA_TEST_KMS_WRAPPED_KEY;
            process.env.AURA_TEST_KMS_WRAPPED_KEY = JSON.stringify(envelope);
            try {
                const registry = new PqcKeyRegistry({ kmsClient });
                const loaded = await registry.load('hybrid-kem', 'kms:env:AURA_TEST_KMS_WRAPPED_KEY');
                expect(loaded.keyId).toBe(kemKey.keyId);
                expect(loaded.sourceDetail).toBe('env:AURA_TEST_KMS_WRAPPED_KEY');
            } finally {
                if (previous === undefined) delete process.env.AURA_TEST_KMS_WRAPPED_KEY;
                else process.env.AURA_TEST_KMS_WRAPPED_KEY = previous;
            }
        });

        test('fails closed on KMS decrypt errors, bad envelopes, and invalid reference forms', async () => {
            const kmsClient = makeFakeKmsClient();
            const envelope = await wrapKeyRecordWithKms(stripPublicKeys(kemKey), {
                kmsKeyId: 'alias/aura-operator-bad',
                kmsClient,
            });
            const tampered = {
                ...envelope,
                ciphertext: Buffer.from('different-ciphertext').toString('base64'),
            };
            await expect(unwrapKeyRecordFromKms(JSON.stringify(tampered), { kmsClient }))
                .rejects.toThrow(/KMS Decrypt failed/);

            const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-pqc-kms-bad-'));
            try {
                const badPath = path.join(directory, 'bad.json');
                fs.writeFileSync(badPath, JSON.stringify({
                    version: 1,
                    kind: KMS_WRAPPED_KEY_KIND,
                    kmsKeyId: 'alias/aura-operator-bad',
                    ciphertext: Buffer.from('unknown-ciphertext').toString('base64'),
                }), { mode: 0o600 });
                const registry = new PqcKeyRegistry({ kmsClient });
                await expect(registry.load('hybrid-kem', `${KMS_PREFIX}file:${badPath}`))
                    .rejects.toThrow(/KMS Decrypt failed/);
            } finally {
                fs.rmSync(directory, { recursive: true, force: true });
            }

            const registry = new PqcKeyRegistry();
            await expect(registry.load('hybrid-kem', 'kms:')).rejects.toThrow(/missing a wrapped key location/);
            await expect(registry.load('hybrid-kem', 'kms:base64-json:AAAA'))
                .rejects.toThrow(/must wrap a KMS-encrypted key envelope/);
        });
    });

    describe('compact key records', () => {
        const stripPublicKeys = (record) => {
            const copy = JSON.parse(JSON.stringify(record));
            for (const keyName of ['x25519', 'mlKem', 'ed25519', 'mlDsa', 'slhDsa']) {
                if (copy[keyName]) delete copy[keyName].publicKey;
            }
            return copy;
        };

        test('loaders derive public keys and preserve key identity', () => {
            const compactKem = stripPublicKeys(kemKey);
            const compactSigning = stripPublicKeys(signingKey);

            const loadedKem = keyMaterial.loadKemKeyRecord(compactKem);
            const loadedSigning = keyMaterial.loadSigningKeyRecord(compactSigning);

            expect(loadedKem.keyId).toBe(kemKey.keyId);
            expect(loadedSigning.keyId).toBe(signingKey.keyId);
            expect(keyMaterial.toPublicRecord(compactKem).mlKem.publicKey).toBe(kemKey.mlKem.publicKey);
            expect(keyMaterial.toPublicRecord(compactSigning).mlDsa.publicKey).toBe(signingKey.mlDsa.publicKey);
        });

        test('compact records fit SSM parameter limits', () => {
            const compactKem = stripPublicKeys(kemKey);
            const compactSigning = stripPublicKeys(signingKey);

            expect(Buffer.byteLength(JSON.stringify(compactKem))).toBeLessThanOrEqual(4096);
            expect(Buffer.byteLength(JSON.stringify(compactSigning))).toBeLessThanOrEqual(8192);
        });

        test('keygen --compact writes a loadable record without public keys', () => {
            const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-pqc-compact-'));
            const script = path.join(__dirname, '..', '..', 'scripts', 'security', 'pqc-keygen.mjs');
            try {
                for (const [type, limit] of [['hybrid-kem', 4096], ['hybrid-signature', 8192]]) {
                    const out = path.join(directory, `${type}.json`);
                    execFileSync(process.execPath, [script, '--type', type, '--compact', '--out', out], {
                        encoding: 'utf8',
                    });
                    const record = JSON.parse(fs.readFileSync(out, 'utf8'));
                    const loaded = type === 'hybrid-kem'
                        ? keyMaterial.loadKemKeyRecord(record)
                        : keyMaterial.loadSigningKeyRecord(record);

                    expect(loaded.keyId).toMatch(/^pqc-[0-9a-f]{32}$/);
                    expect(fs.statSync(out).size).toBeLessThanOrEqual(limit);
                    for (const keyName of ['x25519', 'mlKem', 'ed25519', 'mlDsa']) {
                        if (record[keyName]) expect(record[keyName].publicKey).toBeUndefined();
                    }
                }
            } finally {
                fs.rmSync(directory, { recursive: true, force: true });
            }
        });

        test('keygen requires --compact for --kms-key-id and never writes key material on refusal', () => {
            const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'aura-pqc-kms-cli-'));
            const script = path.join(__dirname, '..', '..', 'scripts', 'security', 'pqc-keygen.mjs');
            try {
                const out = path.join(directory, 'operator-kem.json');
                const result = spawnSync(process.execPath, [
                    script,
                    '--type', 'hybrid-kem',
                    '--kms-key-id', 'alias/aura-operator-kem',
                    '--out', out,
                ], { encoding: 'utf8' });
                expect(result.status).toBe(2);
                expect(result.stderr).toMatch(/requires --compact/);
                expect(fs.existsSync(out)).toBe(false);

                const missingValue = spawnSync(process.execPath, [
                    script,
                    '--type', 'hybrid-kem',
                    '--compact',
                    '--out', out,
                    '--kms-key-id',
                ], { encoding: 'utf8' });
                expect(missingValue.status).toBe(2);
                expect(missingValue.stderr).toMatch(/requires a KMS key id/);
                expect(fs.existsSync(out)).toBe(false);
            } finally {
                fs.rmSync(directory, { recursive: true, force: true });
            }
        });
    });
});

describe('PQC capability reporting', () => {
    test('always returns a complete capability snapshot', () => {
        const snapshot = algorithms.getPqcCapabilities();
        expect(snapshot.algorithms.mlKem.standard).toBe('FIPS 203');
        expect(snapshot.algorithms.mlDsa.standard).toBe('FIPS 204');
        expect(snapshot.algorithms.slhDsa.standard).toBe('FIPS 205');
        expect(typeof snapshot.available).toBe('boolean');
        expect(Array.isArray(snapshot.reasons)).toBe(true);
    });
});
