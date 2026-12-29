const ENV_KEYS = [
    'FIELD_ENCRYPTION_ENABLED',
    'FIELD_ENCRYPTION_KMS_KEY_ID',
    'FIELD_ENCRYPTION_MASTER_KEY',
    'FIELD_ENCRYPTION_KEY_VERSION',
    'FIELD_ENCRYPTION_PREVIOUS_KEYS',
    'FIELD_ENCRYPTION_PQC_MODE',
    'FIELD_ENCRYPTION_PQC_KEM_KEY_REF',
    'FIELD_ENCRYPTION_PQC_KEM_PREVIOUS_KEY_REFS',
    'PQC_KEM_KEY_REF',
    'PQC_KEM_PREVIOUS_KEY_REFS',
];

const loadService = () => {
    jest.resetModules();
    // eslint-disable-next-line global-require
    return require('../services/fieldEncryptionService');
};

describe('fieldEncryptionService', () => {
    const previousNodeEnv = process.env.NODE_ENV;

    beforeEach(() => {
        process.env.NODE_ENV = 'test';
        ENV_KEYS.forEach((key) => delete process.env[key]);
        // Classical v1 expectations in this suite opt out explicitly; the
        // default fail-closed require mode is covered separately below.
        process.env.FIELD_ENCRYPTION_PQC_MODE = 'off';
    });

    afterEach(() => {
        process.env.NODE_ENV = previousNodeEnv;
        ENV_KEYS.forEach((key) => delete process.env[key]);
    });

    test('is a pass-through no-op when not enabled', async () => {
        const service = loadService();
        const primed = await service.primeFieldEncryption();

        expect(primed.enabled).toBe(false);
        expect(service.encrypt('home address line')).toBe('home address line');
        expect(service.decrypt('home address line')).toBe('home address line');
        expect(service.isEncrypted('home address line')).toBe(false);
    });

    test('leaves disabled field encryption inert without a key ref under the require default', async () => {
        delete process.env.FIELD_ENCRYPTION_PQC_MODE;
        const service = loadService();

        const primed = await service.primeFieldEncryption();
        expect(primed.enabled).toBe(false);
        expect(service.getPqcStatus().configuredMode).toBe('require');
        expect(service.encrypt('still plaintext')).toBe('still plaintext');
    });

    test('round-trips with a local master key and fresh IVs per record', async () => {
        process.env.FIELD_ENCRYPTION_ENABLED = 'true';
        process.env.FIELD_ENCRYPTION_MASTER_KEY = 'a'.repeat(48);

        const service = loadService();
        await service.primeFieldEncryption();

        const first = service.encrypt('MG Road apartment 42');
        const second = service.encrypt('MG Road apartment 42');

        expect(first).not.toBe(second);
        expect(service.isEncrypted(first)).toBe(true);
        expect(first.split('.')).toHaveLength(5);
        expect(first.startsWith('v1.')).toBe(true);
        expect(service.decrypt(first)).toBe('MG Road apartment 42');
        expect(service.decrypt(second)).toBe('MG Road apartment 42');
    });

    test('passes empty values through and tolerates legacy plaintext on decrypt', async () => {
        process.env.FIELD_ENCRYPTION_ENABLED = 'true';
        process.env.FIELD_ENCRYPTION_MASTER_KEY = 'b'.repeat(48);

        const service = loadService();
        await service.primeFieldEncryption();

        expect(service.encrypt('')).toBe('');
        expect(service.encrypt(null)).toBe(null);
        expect(service.decrypt('')).toBe('');
        expect(service.decrypt(null)).toBe(null);
        expect(service.decrypt('plaintext stored before rollout')).toBe('plaintext stored before rollout');
    });

    test('rejects a local master key in production', async () => {
        process.env.NODE_ENV = 'production';
        process.env.FIELD_ENCRYPTION_ENABLED = 'true';
        process.env.FIELD_ENCRYPTION_MASTER_KEY = 'c'.repeat(48);

        const service = loadService();
        await expect(service.primeFieldEncryption()).rejects.toThrow(/not allowed in production/);
    });

    test('requires key material when enabled without configuration', async () => {
        process.env.FIELD_ENCRYPTION_ENABLED = 'true';

        const service = loadService();
        await expect(service.primeFieldEncryption()).rejects.toThrow(/requires FIELD_ENCRYPTION_KMS_KEY_ID/);
    });

    test('fails closed on writes when enabled but not primed', async () => {
        process.env.FIELD_ENCRYPTION_ENABLED = 'true';
        process.env.FIELD_ENCRYPTION_MASTER_KEY = 'd'.repeat(48);

        const service = loadService();
        expect(() => service.encrypt('value')).toThrow(/not primed|key material/);
    });

    test('supports key rotation through previous keys', async () => {
        process.env.FIELD_ENCRYPTION_ENABLED = 'true';
        process.env.FIELD_ENCRYPTION_MASTER_KEY = 'e'.repeat(48);
        process.env.FIELD_ENCRYPTION_KEY_VERSION = 'ka';

        const service = loadService();
        await service.primeFieldEncryption();
        const oldCiphertext = service.encrypt('rotate me');

        process.env.FIELD_ENCRYPTION_MASTER_KEY = 'f'.repeat(48);
        process.env.FIELD_ENCRYPTION_KEY_VERSION = 'kb';
        process.env.FIELD_ENCRYPTION_PREVIOUS_KEYS = `ka:${'e'.repeat(48)}`;
        jest.resetModules();
        // eslint-disable-next-line global-require
        const rotated = require('../services/fieldEncryptionService');
        await rotated.primeFieldEncryption();

        expect(rotated.decrypt(oldCiphertext)).toBe('rotate me');
        const newCiphertext = rotated.encrypt('rotate me');
        expect(Buffer.from(newCiphertext.split('.')[1], 'base64url').toString('utf8')).toBe('kb');
    });

    test('returns null for tampered ciphertext', async () => {
        process.env.FIELD_ENCRYPTION_ENABLED = 'true';
        process.env.FIELD_ENCRYPTION_MASTER_KEY = '0'.repeat(48);

        const service = loadService();
        await service.primeFieldEncryption();
        const ciphertext = service.encrypt('tamper target');
        const parts = ciphertext.split('.');
        parts[4] = Buffer.from('tampered').toString('base64url');

        expect(service.decrypt(parts.join('.'))).toBeNull();
    });

    test('primes from KMS and persists the wrapped data key for later boots', async () => {
        const generated = Buffer.alloc(32, 7);
        let storedParameter = null;
        jest.mock('@aws-sdk/client-kms', () => ({
            __kmsCalls: { generate: 0, decrypt: 0 },
            GenerateDataKeyCommand: class {
                constructor(input) {
                    this.input = input;
                }
            },
            DecryptCommand: class {
                constructor(input) {
                    this.input = input;
                }
            },
            KMSClient: class {
                // eslint-disable-next-line class-methods-use-this
                async send(command) {
                    // eslint-disable-next-line global-require
                    const mod = require('@aws-sdk/client-kms');
                    if (command.constructor.name === 'GenerateDataKeyCommand') {
                        mod.__kmsCalls.generate += 1;
                        return { Plaintext: generated, CiphertextBlob: Buffer.from('wrapped-kms-blob') };
                    }
                    mod.__kmsCalls.decrypt += 1;
                    return { Plaintext: generated };
                }
            },
        }));
        jest.mock('@aws-sdk/client-ssm', () => ({
            __ssm: null,
            GetParameterCommand: class {
                constructor(input) {
                    this.input = input;
                }
            },
            PutParameterCommand: class {
                constructor(input) {
                    this.input = input;
                }
            },
            SSMClient: class {
                // eslint-disable-next-line class-methods-use-this
                async send(command) {
                    if (command.constructor.name === 'GetParameterCommand') {
                        if (!storedParameter) {
                            const error = new Error('ParameterNotFound');
                            error.name = 'ParameterNotFound';
                            throw error;
                        }
                        return { Parameter: { Value: JSON.stringify(storedParameter) } };
                    }
                    storedParameter = JSON.parse(command.input.Value);
                    return { Version: 1 };
                }
            },
        }));

        process.env.FIELD_ENCRYPTION_ENABLED = 'true';
        process.env.FIELD_ENCRYPTION_KMS_KEY_ID = 'alias/aura-field-encryption';

        const service = loadService();
        const primed = await service.primeFieldEncryption();
        expect(primed.enabled).toBe(true);

        const ciphertext = service.encrypt('kms protected value');
        expect(service.decrypt(ciphertext)).toBe('kms protected value');

        const kmsModule = require('@aws-sdk/client-kms');
        expect(kmsModule.__kmsCalls.generate).toBe(1);
        expect(storedParameter).toBeTruthy();
        expect(storedParameter.wrapped).toBeTruthy();
        expect(JSON.stringify(storedParameter)).not.toMatch(Buffer.from(generated).toString('base64'));
        jest.dontMock('@aws-sdk/client-ssm');
        jest.dontMock('@aws-sdk/client-kms');
    });

    test('recovers the same data key after a restart (records stay readable)', async () => {
        const generated = Buffer.alloc(32, 9);
        let storedParameter = null;
        let decryptCalls = 0;
        jest.mock('@aws-sdk/client-kms', () => ({
            GenerateDataKeyCommand: class {},
            DecryptCommand: class {},
            KMSClient: class {
                // eslint-disable-next-line class-methods-use-this
                async send(command) {
                    if (command.constructor.name === 'DecryptCommand') {
                        decryptCalls += 1;
                        return { Plaintext: generated };
                    }
                    return { Plaintext: generated, CiphertextBlob: Buffer.from('wrapped-v1') };
                }
            },
        }));
        jest.mock('@aws-sdk/client-ssm', () => ({
            GetParameterCommand: class {
                constructor(input) {
                    this.input = input;
                }
            },
            PutParameterCommand: class {
                constructor(input) {
                    this.input = input;
                }
            },
            SSMClient: class {
                // eslint-disable-next-line class-methods-use-this
                async send(command) {
                    if (command.constructor.name === 'GetParameterCommand') {
                        if (!storedParameter) {
                            const error = new Error('ParameterNotFound');
                            error.name = 'ParameterNotFound';
                            throw error;
                        }
                        return { Parameter: { Value: JSON.stringify(storedParameter) } };
                    }
                    storedParameter = JSON.parse(command.input.Value);
                    return { Version: 1 };
                }
            },
        }));

        process.env.FIELD_ENCRYPTION_ENABLED = 'true';
        process.env.FIELD_ENCRYPTION_KMS_KEY_ID = 'alias/aura-field-encryption';

        const boot1 = loadService();
        await boot1.primeFieldEncryption();
        const boot1Ciphertext = boot1.encrypt('survives the restart');

        // Fresh process (fresh kernel state): must recover the persisted DEK.
        const boot2 = loadService();
        await boot2.primeFieldEncryption();
        expect(boot2.decrypt(boot1Ciphertext)).toBe('survives the restart');
        expect(decryptCalls).toBe(1);
        jest.dontMock('@aws-sdk/client-ssm');
        jest.dontMock('@aws-sdk/client-kms');
    });

    test('adopts the stored wrapped DEK when losing the first-boot race', async () => {
        const generated = Buffer.alloc(32, 5);
        const storedParameter = { keyVersion: 'kwinner', wrapped: 'w' };
        jest.mock('@aws-sdk/client-kms', () => ({
            GenerateDataKeyCommand: class {},
            DecryptCommand: class {},
            KMSClient: class {
                // eslint-disable-next-line class-methods-use-this
                async send(command) {
                    if (command.constructor.name === 'DecryptCommand') {
                        return { Plaintext: generated };
                    }
                    return { Plaintext: generated, CiphertextBlob: Buffer.from('wrapped-loser') };
                }
            },
        }));
        jest.mock('@aws-sdk/client-ssm', () => ({
            GetParameterCommand: class {
                constructor(input) {
                    this.input = input;
                }
            },
            PutParameterCommand: class {
                constructor(input) {
                    this.input = input;
                }
            },
            SSMClient: class {
                // eslint-disable-next-line class-methods-use-this
                async send(command) {
                    if (command.constructor.name === 'GetParameterCommand') {
                        if (storedParameter) return { Parameter: { Value: JSON.stringify(storedParameter) } };
                        const error = new Error('ParameterNotFound');
                        error.name = 'ParameterNotFound';
                        throw error;
                    }
                    const error = new Error('parameter already exists');
                    error.name = 'ParameterAlreadyExists';
                    throw error;
                }
            },
        }));

        process.env.FIELD_ENCRYPTION_ENABLED = 'true';
        process.env.FIELD_ENCRYPTION_KMS_KEY_ID = 'alias/aura-field-encryption';

        const service = loadService();
        const primed = await service.primeFieldEncryption();
        expect(primed.keyVersion).toBe('kwinner');
        jest.dontMock('@aws-sdk/client-ssm');
        jest.dontMock('@aws-sdk/client-kms');
    });
});
