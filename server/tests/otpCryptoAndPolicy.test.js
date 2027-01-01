const crypto = require('crypto');

const mockKmsState = {
    calls: { generate: [], verify: [] },
    expectedKeyId: 'arn:aws:kms:us-east-1:111122223333:key/otp-hmacro-key',
    key: Buffer.from('kms-test-hmac-key-material'),
    failGenerate: false,
    failVerify: false,
};

jest.mock('@aws-sdk/client-kms', () => {
    const nodeCrypto = require('crypto');
    class KMSClient {
        async send(command) {
            if (command.type === 'GenerateMac') {
                mockKmsState.calls.generate.push(command.input);
                if (mockKmsState.failGenerate) throw new Error('kms generate failed');
                if (command.input.KeyId !== mockKmsState.expectedKeyId) {
                    throw new Error('unexpected KMS key id');
                }
                const mac = nodeCrypto.createHmac('sha256', mockKmsState.key)
                    .update(Buffer.from(command.input.Message))
                    .digest();
                return { Mac: mac };
            }
            if (command.type === 'VerifyMac') {
                mockKmsState.calls.verify.push(command.input);
                if (mockKmsState.failVerify) throw new Error('kms verify failed');
                if (command.input.KeyId !== mockKmsState.expectedKeyId) {
                    return { MacValid: false };
                }
                const expected = nodeCrypto.createHmac('sha256', mockKmsState.key)
                    .update(Buffer.from(command.input.Message))
                    .digest();
                const actual = Buffer.from(command.input.Mac);
                const valid = actual.length === expected.length
                    && nodeCrypto.timingSafeEqual(actual, expected);
                return { MacValid: valid };
            }
            throw new Error(`unexpected KMS command: ${command.type}`);
        }
    }
    class GenerateMacCommand {
        constructor(input) {
            this.type = 'GenerateMac';
            this.input = input;
        }
    }
    class VerifyMacCommand {
        constructor(input) {
            this.type = 'VerifyMac';
            this.input = input;
        }
    }
    return { KMSClient, GenerateMacCommand, VerifyMacCommand };
});

const otpCrypto = require('../services/otpCryptoService');
const otpPolicy = require('../services/otpPolicyService');

const OTP_HASH_ENV_KEYS = [
    'OTP_HASH_SECRET',
    'OTP_HASH_SECRET_VERSION',
    'OTP_HASH_PREVIOUS_SECRETS',
    'OTP_HASH_KMS_KEY_ID',
];

const futureExpiry = () => new Date(Date.now() + 5 * 60 * 1000);

const buildBinding = (overrides = {}) => ({
    otp: '123456',
    userId: '507f1f77bcf86cd799439011',
    identityKey: '+919876543210',
    purpose: 'login',
    expiresAt: futureExpiry(),
    contextId: 'a'.repeat(32),
    ...overrides,
});

describe('OTP policy service', () => {
    test('per-purpose digits and TTL stay within the hard ceiling', () => {
        expect(otpPolicy.MAX_OTP_TTL_MINUTES).toBe(10);
        const expected = {
            signup: { digits: 6, ttlMinutes: 5 },
            login: { digits: 6, ttlMinutes: 5 },
            'forgot-password': { digits: 8, ttlMinutes: 3 },
            'payment-challenge': { digits: 8, ttlMinutes: 2 },
        };
        for (const [purpose, config] of Object.entries(expected)) {
            const policy = otpPolicy.getOtpPolicy(purpose);
            expect(policy).not.toBeNull();
            expect(policy.digits).toBe(config.digits);
            expect(policy.ttlMinutes).toBe(config.ttlMinutes);
            expect(policy.ttlMs).toBe(config.ttlMinutes * 60 * 1000);
            expect(policy.ttlMinutes).toBeLessThanOrEqual(otpPolicy.MAX_OTP_TTL_MINUTES);
            expect(policy.regex.test('0'.repeat(config.digits))).toBe(true);
            expect(policy.regex.test('9'.repeat(config.digits))).toBe(true);
            expect(policy.regex.test('9'.repeat(config.digits - 1))).toBe(false);
            expect(policy.regex.test('9'.repeat(config.digits + 1))).toBe(false);
            expect(policy.regex.test('a'.repeat(config.digits))).toBe(false);
        }
        expect(otpPolicy.getOtpPolicy('unknown')).toBeNull();
        expect(otpPolicy.getOtpDigitsForPurpose('payment-challenge')).toBe(8);
        expect(otpPolicy.getOtpDigitsForPurpose('unknown')).toBe(6);
    });

    test('clampTtlMinutes enforces the 10-minute hard cap and fallback bounds', () => {
        expect(otpPolicy.clampTtlMinutes(1)).toBe(1);
        expect(otpPolicy.clampTtlMinutes(3)).toBe(3);
        expect(otpPolicy.clampTtlMinutes(4.9)).toBe(4);
        expect(otpPolicy.clampTtlMinutes(10)).toBe(10);
        expect(otpPolicy.clampTtlMinutes(11)).toBe(10);
        expect(otpPolicy.clampTtlMinutes(999)).toBe(10);
        expect(otpPolicy.clampTtlMinutes(0)).toBe(5);
        expect(otpPolicy.clampTtlMinutes(-4)).toBe(5);
        expect(otpPolicy.clampTtlMinutes(undefined)).toBe(5);
        expect(otpPolicy.clampTtlMinutes('not-a-number', 30)).toBe(10);
    });

    test('email and SMS flags clamp TTL overrides to the hard ceiling', () => {
        const previous = {
            OTP_EMAIL_TTL_MINUTES: process.env.OTP_EMAIL_TTL_MINUTES,
            OTP_SMS_TTL_MINUTES: process.env.OTP_SMS_TTL_MINUTES,
        };
        try {
            process.env.OTP_EMAIL_TTL_MINUTES = '60';
            process.env.OTP_SMS_TTL_MINUTES = '120';
            jest.isolateModules(() => {
                const { flags: emailFlags } = require('../config/otpEmailFlags');
                const { flags: smsFlags } = require('../config/otpSmsFlags');
                expect(emailFlags.otpEmailTtlMinutes).toBe(10);
                expect(smsFlags.otpSmsTtlMinutes).toBe(10);
            });
        } finally {
            Object.entries(previous).forEach(([key, value]) => {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            });
        }
    });
});

describe('OTP crypto service', () => {
    let originalEnv;

    beforeEach(() => {
        originalEnv = {};
        for (const key of [...OTP_HASH_ENV_KEYS, 'NODE_ENV']) {
            originalEnv[key] = process.env[key];
        }
        for (const key of OTP_HASH_ENV_KEYS) delete process.env[key];
        process.env.NODE_ENV = 'test';
        mockKmsState.calls.generate = [];
        mockKmsState.calls.verify = [];
        mockKmsState.failGenerate = false;
        mockKmsState.failVerify = false;
    });

    afterEach(() => {
        for (const [key, value] of Object.entries(originalEnv)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        jest.restoreAllMocks();
    });

    test('generateOtpCode covers the full 0..10^digits-1 space with zero padding', () => {
        const randomIntSpy = jest.spyOn(crypto, 'randomInt');
        randomIntSpy
            .mockReturnValueOnce(0)
            .mockReturnValueOnce(999999)
            .mockReturnValueOnce(42)
            .mockReturnValueOnce(99999999);

        expect(otpCrypto.generateOtpCode(6)).toBe('000000');
        expect(otpCrypto.generateOtpCode(6)).toBe('999999');
        expect(otpCrypto.generateOtpCode(8)).toBe('00000042');
        expect(otpCrypto.generateOtpCode(8)).toBe('99999999');
        expect(randomIntSpy.mock.calls[0]).toEqual([0, 1000000]);
        expect(randomIntSpy.mock.calls[3]).toEqual([0, 100000000]);
        expect(() => otpCrypto.generateOtpCode(3)).toThrow(/between 4 and 9/);
        expect(() => otpCrypto.generateOtpCode(10)).toThrow(/between 4 and 9/);
    });

    test('hashes include the key id and bind user, identity, purpose, expiry and contextId', async () => {
        process.env.OTP_HASH_SECRET = 'unit-test-current-secret';
        process.env.OTP_HASH_SECRET_VERSION = 'v7';
        const binding = buildBinding();
        const hash = await otpCrypto.hashOtp(binding.otp, binding);
        expect(hash).toMatch(/^hmac-sha256-v2:v7:[0-9a-f]{64}$/);

        expect(await otpCrypto.verifyOtpHash(binding.otp, hash, binding)).toBe(true);
        expect(await otpCrypto.verifyOtpHash(binding.otp, hash, buildBinding({ contextId: 'b'.repeat(32) }))).toBe(false);
        expect(await otpCrypto.verifyOtpHash(binding.otp, hash, buildBinding({ userId: '507f1f77bcf86cd799439012' }))).toBe(false);
        expect(await otpCrypto.verifyOtpHash(binding.otp, hash, buildBinding({ identityKey: '+919876543211' }))).toBe(false);
        expect(await otpCrypto.verifyOtpHash(binding.otp, hash, buildBinding({ purpose: 'signup' }))).toBe(false);
        expect(await otpCrypto.verifyOtpHash(binding.otp, hash, buildBinding({ expiresAt: new Date(Date.now() + 60 * 1000) }))).toBe(false);
        expect(await otpCrypto.verifyOtpHash('654321', hash, binding)).toBe(false);
    });

    test('rotation verifies previous env keys until they are removed', async () => {
        const binding = buildBinding();
        process.env.OTP_HASH_SECRET = 'old-secret-value';
        process.env.OTP_HASH_SECRET_VERSION = 'v1';
        const oldHash = await otpCrypto.hashOtp(binding.otp, binding);
        expect(oldHash).toMatch(/^hmac-sha256-v2:v1:/);

        process.env.OTP_HASH_SECRET = 'new-secret-value';
        process.env.OTP_HASH_SECRET_VERSION = 'v2';
        process.env.OTP_HASH_PREVIOUS_SECRETS = 'v1:old-secret-value';
        expect(await otpCrypto.verifyOtpHash(binding.otp, oldHash, binding)).toBe(true);
        const newHash = await otpCrypto.hashOtp(binding.otp, binding);
        expect(newHash).toMatch(/^hmac-sha256-v2:v2:/);
        expect(await otpCrypto.verifyOtpHash(binding.otp, newHash, binding)).toBe(true);

        delete process.env.OTP_HASH_PREVIOUS_SECRETS;
        expect(await otpCrypto.verifyOtpHash(binding.otp, oldHash, binding)).toBe(false);
    });

    test('bare previous secrets map to a deterministic legacy key id and still verify', async () => {
        const binding = buildBinding();
        process.env.OTP_HASH_SECRET = 'current-secret';
        process.env.OTP_HASH_SECRET_VERSION = 'v2';
        process.env.OTP_HASH_PREVIOUS_SECRETS = 'bare-previous-secret';
        const entry = otpCrypto.parsePreviousKeyEntry('bare-previous-secret');
        expect(entry.keyId).toMatch(/^legacy-otp-[0-9a-f]{8}$/);
        const message = otpCrypto.buildOtpBindingMessage({ otp: binding.otp, ...binding });
        const mac = otpCrypto.__testables.computeEnvMacHex(entry.secret, message);
        const stored = `hmac-sha256-v2:${entry.keyId}:${mac}`;
        expect(await otpCrypto.verifyOtpHash(binding.otp, stored, binding)).toBe(true);
    });

    test('legacy hash formats are rejected without fallback', async () => {
        process.env.OTP_HASH_SECRET = 'unit-test-current-secret';
        process.env.OTP_HASH_SECRET_VERSION = 'v1';
        const binding = buildBinding();
        const legacyFormats = [
            `hmac-sha256:${'a'.repeat(64)}`,
            `sha256:abcdef0123456789:${'b'.repeat(64)}`,
            '$2b$10$abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ01234',
            `hmac-sha256-v2:v1:${'c'.repeat(63)}`,
            'plaintext-123456',
            '',
        ];
        for (const stored of legacyFormats) {
            expect(await otpCrypto.verifyOtpHash(binding.otp, stored, binding)).toBe(false);
        }
        const validHash = await otpCrypto.hashOtp(binding.otp, binding);
        const tampered = `${validHash.slice(0, -1)}${validHash.endsWith('a') ? 'b' : 'a'}`;
        expect(await otpCrypto.verifyOtpHash(binding.otp, tampered, binding)).toBe(false);
        expect(await otpCrypto.verifyOtpHash(binding.otp, validHash, { ...binding, contextId: '' })).toBe(false);
    });

    test('KMS mode hashes and verifies with GenerateMac/VerifyMac and fails closed', async () => {
        process.env.OTP_HASH_KMS_KEY_ID = mockKmsState.expectedKeyId;
        const binding = buildBinding();
        const expectedLabel = otpCrypto.buildKmsKeyLabel(mockKmsState.expectedKeyId);
        expect(expectedLabel).toMatch(/^kms-[0-9a-f]{16}$/);

        const hash = await otpCrypto.hashOtp(binding.otp, binding);
        expect(hash).toMatch(new RegExp(`^hmac-sha256-v2:${expectedLabel}:[0-9a-f]{64}$`));
        expect(mockKmsState.calls.generate).toHaveLength(1);
        expect(mockKmsState.calls.generate[0].KeyId).toBe(mockKmsState.expectedKeyId);
        expect(mockKmsState.calls.generate[0].MacAlgorithm).toBe('HMAC_SHA_256');
        expect(Buffer.from(mockKmsState.calls.generate[0].Message).toString('utf8'))
            .toContain(binding.contextId);

        expect(await otpCrypto.verifyOtpHash(binding.otp, hash, binding)).toBe(true);
        expect(mockKmsState.calls.verify).toHaveLength(1);
        expect(mockKmsState.calls.verify[0].MacAlgorithm).toBe('HMAC_SHA_256');

        const tampered = `${hash.slice(0, -1)}${hash.endsWith('0') ? '1' : '0'}`;
        expect(await otpCrypto.verifyOtpHash(binding.otp, tampered, binding)).toBe(false);

        mockKmsState.failGenerate = true;
        await expect(otpCrypto.hashOtp(binding.otp, binding)).rejects.toThrow(/kms generate failed/);
        mockKmsState.failGenerate = false;

        mockKmsState.failVerify = true;
        expect(await otpCrypto.verifyOtpHash(binding.otp, hash, binding)).toBe(false);
        mockKmsState.failVerify = false;

        delete process.env.OTP_HASH_KMS_KEY_ID;
        expect(await otpCrypto.verifyOtpHash(binding.otp, hash, binding)).toBe(false);
    });

    test('production isolation requires a dedicated secret or KMS and rejects bad rotation config', () => {
        process.env.NODE_ENV = 'production';
        expect(() => otpCrypto.assertOtpHashSecretIsolation()).toThrow(/OTP_HASH_SECRET must be configured/);

        process.env.OTP_HASH_SECRET = 'dedicated-production-secret';
        expect(() => otpCrypto.assertOtpHashSecretIsolation()).not.toThrow();

        process.env.OTP_HASH_SECRET_VERSION = 'v2';
        process.env.OTP_HASH_PREVIOUS_SECRETS = 'v2:duplicate-current';
        expect(() => otpCrypto.assertOtpHashSecretIsolation()).toThrow(/must not reuse the current OTP hash key id/);

        process.env.OTP_HASH_PREVIOUS_SECRETS = 'v1:first,v1:second';
        expect(() => otpCrypto.assertOtpHashSecretIsolation()).toThrow(/duplicate key id/);

        delete process.env.OTP_HASH_PREVIOUS_SECRETS;
        delete process.env.OTP_HASH_SECRET;
        process.env.OTP_HASH_KMS_KEY_ID = mockKmsState.expectedKeyId;
        expect(() => otpCrypto.assertOtpHashSecretIsolation()).not.toThrow();

        delete process.env.OTP_HASH_KMS_KEY_ID;
        process.env.NODE_ENV = 'test';
        expect(() => otpCrypto.assertOtpHashSecretIsolation()).not.toThrow();
    });
});
