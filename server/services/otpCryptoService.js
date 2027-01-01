const crypto = require('crypto');
const AppError = require('../utils/AppError');
const { isProduction } = require('../utils/cryptoKdf');

// OTP hashing contract (v2):
//   hmac-sha256-v2:<keyId>:<hex>
//
// The MAC covers the OTP plus the full verification binding (user, canonical
// identity, purpose, expiry and per-session random contextId). A stored hash
// copied onto another session/user/purpose/expiry therefore never verifies, and
// legacy formats (hmac-sha256:<hex>, sha256:<salt>:<hex>, bcrypt) are rejected
// outright instead of being accepted during a migration window.
//
// Keys come from a versioned env pepper (OTP_HASH_SECRET +
// OTP_HASH_SECRET_VERSION, with older keys listed in
// OTP_HASH_PREVIOUS_SECRETS as keyId:secret or bare secret) or from AWS KMS
// GenerateMac/VerifyMac when OTP_HASH_KMS_KEY_ID is configured.

const OTP_HASH_PREFIX_V2 = 'hmac-sha256-v2:';
const OTP_HASH_FORMAT_REGEX = /^hmac-sha256-v2:([A-Za-z0-9._-]{1,96}):([0-9a-f]{64})$/;
const KMS_ALGORITHM = 'HMAC_SHA_256';
const KMS_KEY_LABEL_PREFIX = 'kms-';

const TEST_OTP_HASH_SECRET = 'aura-test-otp-hash-secret';
const TEST_OTP_HASH_SECRET_VERSION = 'test-v1';

const trim = (value) => String(value ?? '').trim();

const parsePreviousKeyEntry = (entry) => {
    const raw = trim(entry);
    if (!raw) return null;
    const separatorIndex = raw.indexOf(':');
    if (separatorIndex > 0) {
        const keyId = trim(raw.slice(0, separatorIndex));
        const secret = trim(raw.slice(separatorIndex + 1));
        if (!keyId || !secret) return null;
        if (!/^[A-Za-z0-9._-]{1,96}$/.test(keyId)) return null;
        return { keyId, secret, source: 'previous' };
    }
    return {
        keyId: `legacy-otp-${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 8)}`,
        secret: raw,
        source: 'previous',
    };
};

const buildKmsKeyLabel = (kmsKeyId) => (
    `${KMS_KEY_LABEL_PREFIX}${crypto.createHash('sha256').update(trim(kmsKeyId)).digest('hex').slice(0, 16)}`
);

const readOtpHashConfig = (env = process.env) => {
    const secret = trim(env.OTP_HASH_SECRET);
    const version = trim(env.OTP_HASH_SECRET_VERSION) || 'v1';
    const previousRaw = trim(env.OTP_HASH_PREVIOUS_SECRETS);
    const kmsKeyId = trim(env.OTP_HASH_KMS_KEY_ID);
    const isTest = trim(env.NODE_ENV).toLowerCase() === 'test';

    return {
        secret,
        version,
        previousRaw,
        kmsKeyId,
        isTest,
    };
};

const getPreviousKeyEntries = (config) => {
    if (!config.previousRaw) return [];
    return config.previousRaw
        .split(',')
        .map(parsePreviousKeyEntry)
        .filter(Boolean);
};

const getHasherConfig = (env = process.env) => {
    const config = readOtpHashConfig(env);
    if (config.kmsKeyId) {
        return {
            mode: 'kms',
            kmsKeyId: config.kmsKeyId,
            keyId: buildKmsKeyLabel(config.kmsKeyId),
            previousEntries: getPreviousKeyEntries(config),
        };
    }
    if (config.secret) {
        return {
            mode: 'env',
            keyId: config.version,
            secret: config.secret,
            previousEntries: getPreviousKeyEntries(config),
        };
    }
    if (config.isTest) {
        return {
            mode: 'env',
            keyId: TEST_OTP_HASH_SECRET_VERSION,
            secret: TEST_OTP_HASH_SECRET,
            previousEntries: getPreviousKeyEntries(config),
        };
    }
    throw new AppError('OTP hash secret is not configured', 500);
};

const getVerificationEnvKeys = (env = process.env) => {
    const config = readOtpHashConfig(env);
    const keys = new Map();
    if (config.secret) {
        keys.set(config.version, config.secret);
    } else if (config.isTest) {
        keys.set(TEST_OTP_HASH_SECRET_VERSION, TEST_OTP_HASH_SECRET);
    }
    for (const entry of getPreviousKeyEntries(config)) {
        if (!keys.has(entry.keyId)) {
            keys.set(entry.keyId, entry.secret);
        }
    }
    return { keys, version: config.version };
};

const buildOtpBindingMessage = ({
    otp,
    userId,
    identityKey,
    purpose,
    expiresAt,
    contextId,
} = {}) => {
    const normalizedOtp = trim(otp);
    const normalizedUserId = trim(userId);
    const normalizedIdentity = trim(identityKey);
    const normalizedPurpose = trim(purpose);
    const normalizedContextId = trim(contextId);
    const expiryMs = expiresAt instanceof Date ? expiresAt.getTime() : Number(expiresAt);

    if (
        !normalizedOtp
        || !normalizedUserId
        || !normalizedIdentity
        || !normalizedPurpose
        || !Number.isFinite(expiryMs)
        || !normalizedContextId
    ) {
        throw new AppError('OTP hash binding is incomplete', 500);
    }

    return JSON.stringify({
        v: 2,
        otp: normalizedOtp,
        userId: normalizedUserId,
        identityKey: normalizedIdentity,
        purpose: normalizedPurpose,
        expiresAt: expiryMs,
        contextId: normalizedContextId,
    });
};

const loadKmsModule = () => require('@aws-sdk/client-kms');

const createKmsClient = () => {
    const { KMSClient } = loadKmsModule();
    return new KMSClient({});
};

const generateKmsMacHex = async ({ kmsKeyId, message, kmsClient = null }) => {
    const { GenerateMacCommand } = loadKmsModule();
    const client = kmsClient || createKmsClient();
    const response = await client.send(new GenerateMacCommand({
        KeyId: kmsKeyId,
        MacAlgorithm: KMS_ALGORITHM,
        Message: Buffer.from(message, 'utf8'),
    }));
    const mac = response?.Mac ? Buffer.from(response.Mac) : null;
    if (!mac || mac.length !== 32) {
        throw new AppError('KMS GenerateMac returned an invalid MAC', 500);
    }
    return mac.toString('hex');
};

const verifyKmsMacHex = async ({ kmsKeyId, message, macHex, kmsClient = null }) => {
    const { VerifyMacCommand } = loadKmsModule();
    const client = kmsClient || createKmsClient();
    const response = await client.send(new VerifyMacCommand({
        KeyId: kmsKeyId,
        MacAlgorithm: KMS_ALGORITHM,
        Message: Buffer.from(message, 'utf8'),
        Mac: Buffer.from(String(macHex), 'hex'),
    }));
    return response?.MacValid === true;
};

const computeEnvMacHex = (secret, message) => (
    crypto.createHmac('sha256', secret).update(message).digest('hex')
);

const generateOtpCode = (digits) => {
    const numericDigits = Number(digits);
    if (!Number.isInteger(numericDigits) || numericDigits < 4 || numericDigits > 9) {
        throw new Error('OTP digit length must be an integer between 4 and 9');
    }
    // Full code space 0..10^digits-1, zero-padded. No fixed leading digit.
    return String(crypto.randomInt(0, 10 ** numericDigits)).padStart(numericDigits, '0');
};

const hashOtp = async (otp, binding) => {
    const message = buildOtpBindingMessage({ ...(binding || {}), otp });
    const config = getHasherConfig();
    let digestHex;
    if (config.mode === 'kms') {
        digestHex = await generateKmsMacHex({
            kmsKeyId: config.kmsKeyId,
            message,
        });
    } else {
        digestHex = computeEnvMacHex(config.secret, message);
    }
    return `${OTP_HASH_PREFIX_V2}${config.keyId}:${digestHex}`;
};

const parseStoredOtpHash = (storedHash) => {
    if (typeof storedHash !== 'string') return null;
    const match = OTP_HASH_FORMAT_REGEX.exec(storedHash);
    if (!match) return null;
    return { keyId: match[1], digestHex: match[2] };
};

const safeCompareHex = (leftHex, rightHex) => {
    if (!/^[0-9a-f]{64}$/.test(leftHex) || !/^[0-9a-f]{64}$/.test(rightHex)) return false;
    return crypto.timingSafeEqual(Buffer.from(leftHex, 'hex'), Buffer.from(rightHex, 'hex'));
};

const verifyOtpHash = async (otp, storedHash, binding) => {
    const parsed = parseStoredOtpHash(storedHash);
    if (!parsed) {
        // Legacy formats (hmac-sha256:<hex>, sha256:<salt>:<hex>, bcrypt) are
        // intentionally rejected without attempting comparison.
        return false;
    }

    let message;
    try {
        message = buildOtpBindingMessage({ ...(binding || {}), otp });
    } catch {
        return false;
    }

    if (parsed.keyId.startsWith(KMS_KEY_LABEL_PREFIX)) {
        const config = readOtpHashConfig();
        if (!config.kmsKeyId) return false;
        if (parsed.keyId !== buildKmsKeyLabel(config.kmsKeyId)) return false;
        try {
            return await verifyKmsMacHex({
                kmsKeyId: config.kmsKeyId,
                message,
                macHex: parsed.digestHex,
            });
        } catch {
            return false;
        }
    }

    const { keys } = getVerificationEnvKeys();
    const secret = keys.get(parsed.keyId);
    if (!secret) return false;
    return safeCompareHex(parsed.digestHex, computeEnvMacHex(secret, message));
};

const assertOtpHashSecretIsolation = (env = process.env) => {
    if (!isProduction()) return;

    if (trim(env.OTP_HASH_KMS_KEY_ID)) {
        assertOtpHashRotationConfig(env);
        return;
    }

    const dedicated = trim(env.OTP_HASH_SECRET);
    if (!dedicated) {
        throw new AppError(
            'OTP_HASH_SECRET must be configured in production instead of reusing the shared OTP-flow/JWT secret',
            500
        );
    }
    assertOtpHashRotationConfig(env);
};

const assertOtpHashRotationConfig = (env = process.env) => {
    const config = readOtpHashConfig(env);
    const entries = getPreviousKeyEntries(config);
    const seen = new Set();
    for (const entry of entries) {
        if (entry.keyId === config.version && !config.kmsKeyId) {
            throw new AppError('OTP_HASH_PREVIOUS_SECRETS must not reuse the current OTP hash key id', 500);
        }
        if (seen.has(entry.keyId)) {
            throw new AppError('OTP_HASH_PREVIOUS_SECRETS contains a duplicate key id', 500);
        }
        seen.add(entry.keyId);
    }
};

module.exports = {
    OTP_HASH_PREFIX_V2,
    TEST_OTP_HASH_SECRET,
    TEST_OTP_HASH_SECRET_VERSION,
    buildOtpBindingMessage,
    buildKmsKeyLabel,
    parsePreviousKeyEntry,
    parseStoredOtpHash,
    readOtpHashConfig,
    getHasherConfig,
    getVerificationEnvKeys,
    generateOtpCode,
    hashOtp,
    verifyOtpHash,
    assertOtpHashSecretIsolation,
    assertOtpHashRotationConfig,
    __testables: {
        generateKmsMacHex,
        verifyKmsMacHex,
        computeEnvMacHex,
        safeCompareHex,
    },
};
