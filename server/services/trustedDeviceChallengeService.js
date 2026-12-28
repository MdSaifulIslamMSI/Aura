const crypto = require('crypto');
const User = require('../models/User');
const { deriveAes256GcmKey } = require('../utils/cryptoKdf');
const { getRedisClient, flags: redisFlags, isRedisRequired } = require('../config/redis');
const logger = require('../utils/logger');
const {
    flags: trustedDeviceFlags,
    getCurrentTrustedDeviceKeyEntry,
    getTrustedDeviceSecretsByVersion,
} = require('../config/authTrustedDeviceFlags');
const {
    PASSKEY_METHOD,
    buildAssertionOptions,
    buildRegistrationOptions,
    hasConfiguredWebAuthnBoundary,
    isRecognizedWebAuthnContext,
    normalizeTransports,
    normalizeWebAuthnOrigin,
    normalizeWebAuthnRpId,
    resolveConfiguredEnrollmentOrigin,
    resolveWebAuthnRequestContext,
    verifyWebAuthnAssertion,
    verifyWebAuthnRegistration,
} = require('./webauthnTrustedDeviceService');
const { mirrorVerifiedTrustedDevice } = require('./trustedDeviceV2RuntimeService');
const { isAdminSubject } = require('./mfaPolicyService');
const { hasObservedWebAuthnUserVerification } = require('./trustedDeviceAssuranceService');

const TRUSTED_DEVICE_ID_HEADER = 'x-aura-device-id';
const TRUSTED_DEVICE_LABEL_HEADER = 'x-aura-device-label';
const TRUSTED_DEVICE_SESSION_HEADER = 'x-aura-device-session';
const DEVICE_CHALLENGE_TTL_MS = Math.max(Number(process.env.AUTH_DEVICE_CHALLENGE_TTL_MS || 90_000), 30_000);
const MAX_TRUSTED_DEVICES = Math.max(Number(process.env.AUTH_TRUSTED_DEVICE_LIMIT || 5), 1);
const DEVICE_SESSION_TTL_MS = Math.max(Number(process.env.AUTH_DEVICE_SESSION_TTL_MS || (12 * 60 * 60 * 1000)), 5 * 60 * 1000);
const DEVICE_SESSION_REPROOF_WINDOW_MS = Math.min(
    Math.max(Number(process.env.AUTH_DEVICE_SESSION_REPROOF_WINDOW_MS || (5 * 60 * 1000)), 60_000),
    Math.floor(DEVICE_SESSION_TTL_MS / 2)
);

// Frozen: reproduces the pre-HKDF token key exactly so challenges sealed before
// the migration still verify. Hardcoded salt, Node's DEFAULT scrypt cost
// (N=16384) — do not reuse for new ciphertext.
const TOKEN_KEY_DERIVATION_SALT = 'aura-trusted-device-token';
// Frozen context string. Part of the token format; add a NEW context rather
// than editing this one (see server/utils/cryptoKdf.js FREEZING RULE).
const TOKEN_KEY_HKDF_CONTEXT = 'trusted-device.token.payload';
const BROWSER_KEY_METHOD = 'browser_key';
const TRUSTED_DEVICE_CREDENTIAL_SCOPES = Object.freeze(['recognition', 'mfa', 'admin']);
const TRUSTED_DEVICE_ENROLLMENT_CONTEXTS = Object.freeze([
    'device_recognition',
    'mfa_registration',
    'legacy_admin_snapshot',
    'admin_step_up',
    'operator_bootstrap',
]);
const TRUSTED_DEVICE_ADMIN_ELIGIBILITY = Object.freeze(['none', 'legacy_candidate', 'verified']);
const CHALLENGE_REPLAY_PREFIX = `${redisFlags.redisPrefix}:trusted-device:challenge-used:`;
const DESKTOP_HANDOFF_REQUEST_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const consumedChallengeMemoryStore = new Map();
let consumedChallengeCleanup = null;

const scheduleConsumedChallengeCleanup = () => {
    if (consumedChallengeCleanup) return;
    consumedChallengeCleanup = setInterval(() => {
        const now = Date.now();
        for (const [challengeId, expiresAt] of consumedChallengeMemoryStore.entries()) {
            if (expiresAt <= now) {
                consumedChallengeMemoryStore.delete(challengeId);
            }
        }
    }, 60 * 1000);
    if (typeof consumedChallengeCleanup.unref === 'function') {
        consumedChallengeCleanup.unref();
    }
};

const normalizeDeviceId = (value) => {
    const normalized = String(value || '').trim();
    if (!normalized) return '';
    if (!/^[A-Za-z0-9:_-]{12,128}$/.test(normalized)) return '';
    return normalized;
};

const normalizeDeviceLabel = (value) => {
    const normalized = String(value || '')
        .replace(/\s+/g, ' ')
        .trim();
    return normalized.slice(0, 120);
};

const normalizeChallengeScope = (value = '') => {
    const normalized = String(value || '').trim().toLowerCase();
    if (!normalized) return '';
    if (!/^[a-z0-9:_-]{1,64}$/.test(normalized)) return '';
    return normalized;
};

const normalizeDesktopHandoffBootstrap = (value = null) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;

    const expiresAtMs = new Date(value.expiresAt || '').getTime();
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) return null;

    const requestId = String(value.requestId || '').trim();
    if (!DESKTOP_HANDOFF_REQUEST_ID_REGEX.test(requestId)) return null;

    return {
        requestId,
        expiresAt: new Date(expiresAtMs).toISOString(),
        loginMfaSatisfied: value.loginMfaSatisfied === true,
        adminPasskeySatisfied: value.adminPasskeySatisfied === true,
    };
};

const createTrustedDeviceError = (message, code, statusCode = 409) => {
    const error = new Error(message);
    error.code = code;
    error.statusCode = statusCode;
    return error;
};

const normalizeChallengeId = (value = '') => {
    const normalized = String(value || '').trim();
    return /^[a-f0-9]{32}$/i.test(normalized) ? normalized.toLowerCase() : '';
};

const extractTrustedDeviceContext = (req = {}) => ({
    deviceId: normalizeDeviceId(
        req.get?.(TRUSTED_DEVICE_ID_HEADER)
        || req.headers?.[TRUSTED_DEVICE_ID_HEADER]
        || req.body?.deviceId
        || ''
    ),
    deviceLabel: normalizeDeviceLabel(
        req.get?.(TRUSTED_DEVICE_LABEL_HEADER)
        || req.headers?.[TRUSTED_DEVICE_LABEL_HEADER]
        || req.body?.deviceLabel
        || ''
    ),
});

const getTrustedDeviceSessionToken = (req = {}) => String(
    req.get?.(TRUSTED_DEVICE_SESSION_HEADER)
    || req.headers?.[TRUSTED_DEVICE_SESSION_HEADER]
    || ''
).trim();

const hashTrustedDeviceSessionToken = (deviceSessionToken = '') => {
    const safeToken = String(deviceSessionToken || '').trim();
    if (!safeToken) return '';
    return crypto.createHash('sha256').update(safeToken).digest('hex');
};

const extractTrustedDeviceChallengePayload = (source = {}) => {
    const nested = source?.trustedDeviceChallenge && typeof source.trustedDeviceChallenge === 'object'
        ? source.trustedDeviceChallenge
        : {};
    const credential = nested.credential && typeof nested.credential === 'object'
        ? nested.credential
        : source?.credential && typeof source.credential === 'object'
            ? source.credential
        : source?.trustedDeviceChallengeCredential && typeof source.trustedDeviceChallengeCredential === 'object'
            ? source.trustedDeviceChallengeCredential
            : null;

    return {
        token: String(
            nested.token
            || nested.challengeToken
            || source?.token
            || source?.challengeToken
            || source?.trustedDeviceChallengeToken
            || ''
        ).trim(),
        method: String(
            nested.method
            || nested.challengeMethod
            || source?.method
            || source?.challengeMethod
            || source?.trustedDeviceChallengeMethod
            || ''
        ).trim().toLowerCase(),
        proof: String(
            nested.proof
            || nested.proofBase64
            || source?.proof
            || source?.proofBase64
            || source?.trustedDeviceChallengeProof
            || ''
        ).trim(),
        publicKeySpkiBase64: String(
            nested.publicKeySpkiBase64
            || source?.publicKeySpkiBase64
            || source?.trustedDeviceChallengePublicKeySpkiBase64
            || ''
        ).trim(),
        credential,
    };
};

const buildSessionBinding = ({ authUid = '', authToken = null } = {}) => {
    const sessionStartedAt = Number(authToken?.auth_time || authToken?.iat || 0);
    return `${String(authUid || '').trim()}:${Number.isFinite(sessionStartedAt) ? sessionStartedAt : 0}`;
};

const buildAcceptedSessionBindings = ({ authUid = '', authToken = null } = {}) => {
    const normalizedAuthUid = String(authUid || '').trim();
    const candidates = [
        Number(authToken?.auth_time || 0),
        Number(authToken?.iat || 0),
    ];

    return [...new Set(candidates
        .filter((timestamp) => Number.isFinite(timestamp) && timestamp > 0)
        .map((timestamp) => `${normalizedAuthUid}:${timestamp}`))];
};

const sessionBindingMatches = (payloadBinding = '', authContext = {}) => {
    const normalizedPayloadBinding = String(payloadBinding || '').trim();
    if (!normalizedPayloadBinding) return false;
    return buildAcceptedSessionBindings(authContext).includes(normalizedPayloadBinding)
        || normalizedPayloadBinding === buildSessionBinding(authContext);
};

// HKDF with a purpose-bound context. The previous derivation was a single scrypt
// round over a hardcoded salt at Node's default cost, which meant identical
// secrets derived identical keys across deployments and left the key pinned to
// an under-provisioned work factor.
const deriveTokenKey = (secret) => deriveAes256GcmKey({
    secret: String(secret || ''),
    context: TOKEN_KEY_HKDF_CONTEXT,
});

// Frozen legacy derivation, read-only. A wrong key fails the GCM auth tag
// rather than returning garbage, so trying this after HKDF is safe.
const deriveLegacyTokenKey = (secret) => crypto.scryptSync(String(secret || ''), TOKEN_KEY_DERIVATION_SALT, 32);

const encryptPayload = (payload, secret) => {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', deriveTokenKey(secret), iv, { authTagLength: 16 });
    const encoded = Buffer.from(JSON.stringify(payload));
    const ciphertext = Buffer.concat([cipher.update(encoded), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, ciphertext]).toString('base64url');
};

const decryptPayloadWithKey = (encodedToken, key) => {
    const buffer = Buffer.from(String(encodedToken || ''), 'base64url');
    const iv = buffer.subarray(0, 12);
    const tag = buffer.subarray(12, 28);
    const ciphertext = buffer.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plaintext.toString('utf8'));
};

const decryptPayload = (encodedToken, secret) => {
    try {
        return decryptPayloadWithKey(encodedToken, deriveTokenKey(secret));
    } catch {
        // Fall through to the frozen pre-HKDF derivation.
    }
    return decryptPayloadWithKey(encodedToken, deriveLegacyTokenKey(secret));
};

const parseTokenEnvelope = (token) => {
    const rawToken = String(token || '').trim();
    const separatorIndex = rawToken.indexOf('.');
    if (separatorIndex <= 0) {
        return { keyVersion: '', encodedToken: rawToken, legacyToken: rawToken };
    }

    return {
        keyVersion: rawToken.slice(0, separatorIndex),
        encodedToken: rawToken.slice(separatorIndex + 1),
        legacyToken: rawToken,
    };
};

const sealToken = (payload) => {
    const keyEntry = getCurrentTrustedDeviceKeyEntry();
    if (!keyEntry?.secret) {
        throw new Error('Trusted device challenge secret is not configured');
    }

    const encodedToken = encryptPayload(payload, keyEntry.secret);
    return `${keyEntry.version}.${encodedToken}`;
};

const consumeChallengeOnce = async ({ challengeId = '', expiresAt = 0 } = {}) => {
    const normalizedChallengeId = normalizeChallengeId(challengeId);
    if (!normalizedChallengeId) {
        return { success: false, reason: 'Device challenge replay protection missing' };
    }

    const expiresAtMs = Number(expiresAt || 0);
    const ttlMs = Math.max(
        Number.isFinite(expiresAtMs) && expiresAtMs > Date.now()
            ? expiresAtMs - Date.now()
            : DEVICE_CHALLENGE_TTL_MS,
        1000
    );
    const client = getRedisClient();

    if (client) {
        const result = await client.set(
            `${CHALLENGE_REPLAY_PREFIX}${normalizedChallengeId}`,
            '1',
            { NX: true, PX: ttlMs }
        );
        if (result !== 'OK') {
            return { success: false, reason: 'Device challenge already used' };
        }
        return { success: true };
    }

    if (process.env.NODE_ENV === 'production' || isRedisRequired()) {
        logger.error('trusted_device.challenge_replay_store_unavailable');
        return { success: false, reason: 'Device challenge replay protection unavailable' };
    }

    scheduleConsumedChallengeCleanup();
    const existingExpiry = consumedChallengeMemoryStore.get(normalizedChallengeId);
    if (existingExpiry && existingExpiry > Date.now()) {
        return { success: false, reason: 'Device challenge already used' };
    }
    consumedChallengeMemoryStore.set(normalizedChallengeId, Date.now() + ttlMs);
    return { success: true };
};

const openToken = (token) => {
    const { keyVersion, encodedToken, legacyToken } = parseTokenEnvelope(token);
    const secretsByVersion = getTrustedDeviceSecretsByVersion();

    const attempts = [];
    if (keyVersion && secretsByVersion.has(keyVersion)) {
        attempts.push({
            keyVersion,
            secret: secretsByVersion.get(keyVersion),
            candidateToken: encodedToken,
        });
    }

    for (const [candidateVersion, secret] of secretsByVersion.entries()) {
        if (candidateVersion === keyVersion) continue;
        attempts.push({
            keyVersion: candidateVersion,
            secret,
            candidateToken: keyVersion ? encodedToken : legacyToken,
        });
    }

    for (const attempt of attempts) {
        try {
            return {
                payload: decryptPayload(attempt.candidateToken, attempt.secret),
                keyVersion: attempt.keyVersion,
            };
        } catch {
            // Keep trying rotation entries until one succeeds.
        }
    }

    throw new Error('Trusted device token invalid');
};

const buildChallengeMessage = ({ challenge = '', mode = '', deviceId = '' } = {}) => (
    Buffer.from(`aura-device-proof|${String(mode)}|${String(deviceId)}|${String(challenge)}`, 'utf8')
);

const normalizeChallengeMethod = (value) => {
    const normalized = String(value || '').trim().toLowerCase();
    if (normalized === PASSKEY_METHOD) return PASSKEY_METHOD;
    return BROWSER_KEY_METHOD;
};

const normalizeAllowedChallengeMethods = (values = []) => [...new Set(
    (Array.isArray(values) ? values : [])
        .map((value) => String(value || '').trim().toLowerCase())
        .filter((value) => value === PASSKEY_METHOD || value === BROWSER_KEY_METHOD)
)];

const normalizeCredentialScope = (value, fallback = 'recognition') => {
    const normalized = String(value || '').trim().toLowerCase();
    return TRUSTED_DEVICE_CREDENTIAL_SCOPES.includes(normalized) ? normalized : fallback;
};

const normalizeEnrollmentContext = (value, fallback = 'device_recognition') => {
    const normalized = String(value || '').trim().toLowerCase();
    return TRUSTED_DEVICE_ENROLLMENT_CONTEXTS.includes(normalized) ? normalized : fallback;
};

const normalizeAdminEligibility = (value, fallback = 'none') => {
    const normalized = String(value || '').trim().toLowerCase();
    return TRUSTED_DEVICE_ADMIN_ELIGIBILITY.includes(normalized) ? normalized : fallback;
};

const resolveHigherCredentialScope = (left = 'recognition', right = 'recognition') => {
    const scopeRank = { recognition: 0, mfa: 1, admin: 2 };
    const normalizedLeft = normalizeCredentialScope(left);
    const normalizedRight = normalizeCredentialScope(right);
    return scopeRank[normalizedRight] > scopeRank[normalizedLeft] ? normalizedRight : normalizedLeft;
};

const resolveHigherAdminEligibility = (left = 'none', right = 'none') => {
    const eligibilityRank = { none: 0, legacy_candidate: 1, verified: 2 };
    const normalizedLeft = normalizeAdminEligibility(left);
    const normalizedRight = normalizeAdminEligibility(right);
    return eligibilityRank[normalizedRight] > eligibilityRank[normalizedLeft]
        ? normalizedRight
        : normalizedLeft;
};

const getStoredWebAuthnBinding = (device = null) => ({
    origin: String(device?.webauthnOrigin || '').trim(),
    rpId: String(device?.webauthnRpId || '').trim(),
});

const canReenrollExistingDevice = ({
    existingDevice,
    credentialScope = 'recognition',
    adminEligibility = 'none',
}) => {
    if (!existingDevice) return false;
    const scopeRank = { recognition: 0, mfa: 1, admin: 2 };
    const existingScope = normalizeCredentialScope(existingDevice.credentialScope);
    const requestedScope = normalizeCredentialScope(credentialScope);
    if (scopeRank[requestedScope] < scopeRank[existingScope]) return false;
    if (
        normalizeAdminEligibility(existingDevice.adminEligibility) === 'verified'
        && !(requestedScope === 'admin' && normalizeAdminEligibility(adminEligibility) === 'verified')
    ) {
        return false;
    }
    return true;
};

const resolveHigherEnrollmentContext = (left = 'device_recognition', right = 'device_recognition') => {
    const contextRank = {
        device_recognition: 0,
        mfa_registration: 1,
        legacy_admin_snapshot: 2,
        admin_step_up: 3,
        operator_bootstrap: 4,
    };
    const normalizedLeft = normalizeEnrollmentContext(left);
    const normalizedRight = normalizeEnrollmentContext(right);
    return contextRank[normalizedRight] > contextRank[normalizedLeft]
        ? normalizedRight
        : normalizedLeft;
};

const issueTrustedDeviceSession = ({
    user,
    authUid = '',
    authToken = null,
    deviceId = '',
    sessionVersion = '',
} = {}) => {
    const normalizedDeviceId = normalizeDeviceId(deviceId);
    const expiresAt = Date.now() + DEVICE_SESSION_TTL_MS;

    return {
        deviceSessionToken: sealToken({
            typ: 'trusted_device_session',
            sub: String(user?._id || ''),
            deviceId: normalizedDeviceId,
            sessionVersion: String(sessionVersion || '').trim(),
            sessionBinding: buildSessionBinding({ authUid, authToken }),
            exp: expiresAt,
        }),
        expiresAt: new Date(expiresAt).toISOString(),
    };
};

const verifyTrustedDeviceSession = ({
    user,
    authUid = '',
    authToken = null,
    deviceId = '',
    deviceSessionToken = '',
} = {}, { includeMetadata = false } = {}) => {
    try {
        const { payload } = openToken(deviceSessionToken);
        const normalizedDeviceId = normalizeDeviceId(deviceId);
        const nowMs = Date.now();

        if (payload?.typ !== 'trusted_device_session') {
            return { success: false, reason: 'Trusted device session type mismatch' };
        }
        if (String(payload?.sub || '') !== String(user?._id || '')) {
            return { success: false, reason: 'Trusted device session subject mismatch' };
        }
        if (payload?.deviceId !== normalizedDeviceId) {
            return { success: false, reason: 'Trusted device session device mismatch' };
        }
        const expiresAtMs = Number(payload?.exp || 0);
        if (!Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs) {
            return { success: false, reason: 'Trusted device session expired' };
        }
        if (!sessionBindingMatches(payload?.sessionBinding, { authUid, authToken })) {
            return { success: false, reason: 'Trusted device session binding mismatch' };
        }

        const registration = getTrustedDeviceRegistration(user, normalizedDeviceId, { includeInactive: true });
        if (!registration) {
            return { success: false, reason: 'Trusted device registration missing' };
        }
        if (registration.revokedAt) {
            return { success: false, reason: 'Trusted device registration revoked' };
        }
        const registrationExpiry = registration.expiresAt ? new Date(registration.expiresAt).getTime() : 0;
        if (Number.isFinite(registrationExpiry) && registrationExpiry > 0 && registrationExpiry <= nowMs) {
            return { success: false, reason: 'Trusted device registration expired' };
        }
        const payloadSessionVersion = String(payload?.sessionVersion || '').trim();
        const registrationSessionVersion = String(registration?.sessionVersion || '').trim();
        if (
            (payloadSessionVersion || registrationSessionVersion)
            && payloadSessionVersion !== registrationSessionVersion
        ) {
            return { success: false, reason: 'Trusted device session superseded' };
        }

        return includeMetadata
            ? {
                success: true,
                deviceId: normalizedDeviceId,
                expiresAt: new Date(expiresAtMs).toISOString(),
                expiresAtMs,
                sessionVersion: registrationSessionVersion,
            }
            : { success: true };
    } catch {
        return { success: false, reason: 'Trusted device session invalid' };
    }
};

const shouldReproveTrustedDeviceSession = (verification = {}, { now = () => Date.now() } = {}) => {
    const nowMs = Number(now());
    const expiresAtMs = Number(verification?.expiresAtMs || 0);
    return Boolean(
        verification?.success
        && Number.isFinite(nowMs)
        && Number.isFinite(expiresAtMs)
        && expiresAtMs > nowMs
        && expiresAtMs - nowMs <= DEVICE_SESSION_REPROOF_WINDOW_MS
    );
};

const verifyTrustedDeviceBootstrapSession = ({
    user,
    deviceId = '',
    deviceSessionToken = '',
} = {}) => {
    try {
        const { payload } = openToken(deviceSessionToken);
        const normalizedDeviceId = normalizeDeviceId(deviceId);

        if (payload?.typ !== 'trusted_device_session') {
            return { success: false, reason: 'Trusted device session type mismatch' };
        }
        if (String(payload?.sub || '') !== String(user?._id || '')) {
            return { success: false, reason: 'Trusted device session subject mismatch' };
        }
        if (payload?.deviceId !== normalizedDeviceId) {
            return { success: false, reason: 'Trusted device session device mismatch' };
        }
        if (Date.now() > Number(payload?.exp || 0)) {
            return { success: false, reason: 'Trusted device session expired' };
        }

        const registration = getTrustedDeviceRegistration(user, normalizedDeviceId, { includeInactive: true });
        if (!registration) {
            return { success: false, reason: 'Trusted device registration missing' };
        }
        if (registration.revokedAt) {
            return { success: false, reason: 'Trusted device registration revoked' };
        }
        const registrationExpiry = registration.expiresAt ? new Date(registration.expiresAt).getTime() : 0;
        if (Number.isFinite(registrationExpiry) && registrationExpiry > 0 && registrationExpiry <= Date.now()) {
            return { success: false, reason: 'Trusted device registration expired' };
        }
        const payloadSessionVersion = String(payload?.sessionVersion || '').trim();
        const registrationSessionVersion = String(registration?.sessionVersion || '').trim();
        if (
            (payloadSessionVersion || registrationSessionVersion)
            && payloadSessionVersion !== registrationSessionVersion
        ) {
            return { success: false, reason: 'Trusted device session superseded' };
        }

        return {
            success: true,
            deviceSessionHash: hashTrustedDeviceSessionToken(deviceSessionToken),
        };
    } catch {
        return { success: false, reason: 'Trusted device session invalid' };
    }
};

const issueTrustedDeviceBootstrapChallenge = async ({
    req = {},
    user = null,
    scope = '',
} = {}) => {
    const { deviceId, deviceLabel } = extractTrustedDeviceContext(req);
    const deviceSessionToken = getTrustedDeviceSessionToken(req);
    const existingDevice = getTrustedDeviceRegistration(user, deviceId);

    if (!user?._id || !deviceId || !deviceSessionToken || !existingDevice) {
        return null;
    }
    if (getTrustedDeviceMethod(existingDevice) !== PASSKEY_METHOD) {
        return null;
    }

    const verification = verifyTrustedDeviceBootstrapSession({
        user,
        deviceId,
        deviceSessionToken,
    });

    if (!verification.success) {
        return null;
    }

    return issueTrustedDeviceChallenge({
        user,
        deviceId,
        deviceLabel,
        req,
        allowEnrollment: false,
        expectedDeviceSessionHash: verification.deviceSessionHash,
        challengeScope: scope,
    });
};

const resolveTrustedDeviceBootstrapSignal = async ({
    req = {},
    user = null,
    challengePayload = {},
    expectedScope = '',
    requireFreshProof = false,
} = {}) => {
    const { deviceId, deviceLabel } = extractTrustedDeviceContext(req);
    const deviceSessionToken = getTrustedDeviceSessionToken(req);
    const existingDevice = getTrustedDeviceRegistration(user, deviceId);

    if (!user?._id || !deviceId || !deviceSessionToken || !existingDevice) {
        if (requireFreshProof && hasPasskeyTrustedDevice(user)) {
            return {
                required: true,
                verified: false,
                deviceId: '',
                deviceSessionHash: '',
                method: '',
                reason: 'Fresh trusted device verification is required.',
            };
        }

        return {
            required: false,
            verified: false,
            deviceId: '',
            deviceSessionHash: '',
            method: '',
            reason: '',
        };
    }

    const sessionVerification = verifyTrustedDeviceBootstrapSession({
        user,
        deviceId,
        deviceSessionToken,
    });

    if (!sessionVerification.success) {
        return {
            required: false,
            verified: false,
            deviceId: '',
            deviceSessionHash: '',
            method: '',
            reason: '',
        };
    }
    if (getTrustedDeviceMethod(existingDevice) !== PASSKEY_METHOD) {
        return {
            required: false,
            verified: false,
            deviceId: '',
            deviceSessionHash: '',
            method: '',
            reason: '',
        };
    }

    const normalizedChallenge = extractTrustedDeviceChallengePayload(challengePayload);
    const hasFreshProof = Boolean(
        normalizedChallenge.token
        && (normalizedChallenge.proof || normalizedChallenge.credential)
    );

    if (!hasFreshProof) {
        if (requireFreshProof) {
            return {
                required: true,
                verified: false,
                deviceId: '',
                deviceSessionHash: '',
                method: '',
                reason: 'Fresh trusted device verification is required.',
            };
        }

        return {
            required: false,
            verified: true,
            deviceId,
            deviceSessionHash: sessionVerification.deviceSessionHash,
            method: '',
            reason: '',
        };
    }

    const challengeVerification = await verifyTrustedDeviceChallenge({
        user,
        token: normalizedChallenge.token,
        method: normalizedChallenge.method,
        proof: normalizedChallenge.proof,
        publicKeySpkiBase64: normalizedChallenge.publicKeySpkiBase64,
        credential: normalizedChallenge.credential,
        deviceId,
        deviceLabel,
        deviceSessionToken,
        expectedScope,
    });

    if (!challengeVerification.success) {
        return {
            required: true,
            verified: false,
            deviceId: '',
            deviceSessionHash: '',
            method: '',
            reason: `Fresh trusted device verification failed: ${challengeVerification.reason}`,
        };
    }

    return {
        required: true,
        verified: true,
        deviceId,
        deviceSessionHash: sessionVerification.deviceSessionHash,
        method: challengeVerification.method || '',
        reason: '',
    };
};

const verifyRsaPssSignature = ({ publicKeySpkiBase64 = '', signatureBase64 = '', message }) => {
    const publicKeyDer = Buffer.from(String(publicKeySpkiBase64 || ''), 'base64');
    const signature = Buffer.from(String(signatureBase64 || ''), 'base64');
    if (!publicKeyDer.length || !signature.length) return false;

    return crypto.verify(
        'sha256',
        message,
        {
            key: publicKeyDer,
            format: 'der',
            type: 'spki',
            padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
            saltLength: 32,
        },
        signature
    );
};

const getTrustedDeviceMethod = (device = {}) => {
    const normalizedMethod = normalizeChallengeMethod(device?.method);
    if (normalizedMethod === PASSKEY_METHOD && device?.webauthnCredentialIdBase64Url) {
        return PASSKEY_METHOD;
    }
    if (device?.webauthnCredentialIdBase64Url) {
        return PASSKEY_METHOD;
    }
    return BROWSER_KEY_METHOD;
};

const sanitizeTrustedDevice = (device = {}) => ({
    deviceId: normalizeDeviceId(device.deviceId),
    label: normalizeDeviceLabel(device.label),
    method: getTrustedDeviceMethod(device),
    algorithm: String(device.algorithm || 'RSA-PSS-SHA256'),
    authenticatorAttachment: String(device.authenticatorAttachment || ''),
    webauthnCredentialIdBase64Url: String(device.webauthnCredentialIdBase64Url || ''),
    webauthnTransports: normalizeTransports(device.webauthnTransports),
    webauthnCounter: Number(device.webauthnCounter || 0),
    webauthnUserVerification: String(device.webauthnUserVerification || ''),
    webauthnUserVerified: device.webauthnUserVerified === true,
    webauthnUserVerifiedAt: device.webauthnUserVerifiedAt
        ? new Date(device.webauthnUserVerifiedAt).toISOString()
        : null,
    webauthnAaguid: String(device.webauthnAaguid || ''),
    webauthnRpId: String(device.webauthnRpId || ''),
    webauthnOrigin: String(device.webauthnOrigin || ''),
    webauthnBackupEligible: Boolean(device.webauthnBackupEligible),
    webauthnBackedUp: Boolean(device.webauthnBackedUp),
    webauthnBackupStateObservedAt: device.webauthnBackupStateObservedAt
        ? new Date(device.webauthnBackupStateObservedAt).toISOString()
        : null,
    credentialScope: normalizeCredentialScope(device.credentialScope),
    enrollmentContext: normalizeEnrollmentContext(device.enrollmentContext),
    adminEligibility: normalizeAdminEligibility(device.adminEligibility),
    adminEligibleAt: device.adminEligibleAt ? new Date(device.adminEligibleAt).toISOString() : null,
    createdAt: device.createdAt ? new Date(device.createdAt).toISOString() : null,
    lastSeenAt: device.lastSeenAt ? new Date(device.lastSeenAt).toISOString() : null,
    lastVerifiedAt: device.lastVerifiedAt ? new Date(device.lastVerifiedAt).toISOString() : null,
});

function isTrustedDeviceRegistrationActive(device = null, now = Date.now()) {
    if (!device || device.revokedAt) return false;
    const expiresAt = device.expiresAt ? new Date(device.expiresAt).getTime() : 0;
    return !Number.isFinite(expiresAt) || expiresAt <= 0 || expiresAt > now;
}

function getTrustedDeviceRegistration(user = null, deviceId = '', { includeInactive = false } = {}) {
    const normalizedDeviceId = normalizeDeviceId(deviceId);
    if (!user || !normalizedDeviceId || !Array.isArray(user.trustedDevices)) {
        return null;
    }

    return user.trustedDevices.find((entry) => (
        normalizeDeviceId(entry?.deviceId) === normalizedDeviceId
        && (includeInactive || isTrustedDeviceRegistrationActive(entry))
    )) || null;
}

const hasPasskeyTrustedDevice = (user = null) => (
    Array.isArray(user?.trustedDevices)
    && user.trustedDevices.some((entry) => (
        isTrustedDeviceRegistrationActive(entry)
        && getTrustedDeviceMethod(entry) === PASSKEY_METHOD
    ))
);

const isTrustedDeviceRegisteredForUser = (user = null, deviceId = '') => Boolean(
    getTrustedDeviceRegistration(user, deviceId)
);

const upsertTrustedDevice = async ({
    userId,
    deviceId,
    deviceLabel = '',
    method = BROWSER_KEY_METHOD,
    algorithm = 'RSA-PSS-SHA256',
    publicKeySpkiBase64 = '',
    replaceExistingKey = false,
    webauthnCredentialIdBase64Url = '',
    webauthnTransports = [],
    webauthnCounter = 0,
    webauthnUserVerification = '',
    webauthnUserVerified = false,
    webauthnUserVerifiedAt = null,
    webauthnAaguid = '',
    webauthnRpId = '',
    webauthnOrigin = '',
    webauthnBackupEligible = false,
    webauthnBackedUp = false,
    webauthnBackupStateObservedAt = null,
    authenticatorAttachment = '',
    credentialScope = 'recognition',
    enrollmentContext = 'device_recognition',
    adminEligibility = 'none',
    mongoSession = null,
}) => {
    const normalizedDeviceId = normalizeDeviceId(deviceId);
    const normalizedLabel = normalizeDeviceLabel(deviceLabel) || 'Trusted browser';
    const normalizedPublicKey = String(publicKeySpkiBase64 || '').trim();
    const normalizedMethod = normalizeChallengeMethod(method);
    const now = new Date();

    const userQuery = User.findById(
        userId,
        'trustedDevices isAdmin adminRoles authUid email __v'
    );
    if (mongoSession) userQuery.session(mongoSession);
    const user = await userQuery.lean();
    if (!user) {
        throw new Error('Trusted device user not found');
    }
    const currentDevices = Array.isArray(user?.trustedDevices) ? [...user.trustedDevices] : [];
    const existingIndex = currentDevices.findIndex((entry) => normalizeDeviceId(entry?.deviceId) === normalizedDeviceId);
    const existingDevice = existingIndex >= 0 ? currentDevices[existingIndex] : null;
    const replacingRegistration = replaceExistingKey || !isTrustedDeviceRegistrationActive(existingDevice);
    const requestedCredentialScope = normalizedMethod === PASSKEY_METHOD
        ? normalizeCredentialScope(credentialScope)
        : 'recognition';
    const requestedAdminEligibility = normalizedMethod === PASSKEY_METHOD
        ? normalizeAdminEligibility(adminEligibility)
        : 'none';
    const observedUserVerification = normalizedMethod === PASSKEY_METHOD
        && webauthnUserVerified === true;
    if (
        normalizedMethod === PASSKEY_METHOD
        && !observedUserVerification
        && (requestedCredentialScope !== 'recognition' || requestedAdminEligibility !== 'none')
    ) {
        throw new Error('Observed WebAuthn user verification is required for MFA or admin enrollment');
    }
    if (
        requestedAdminEligibility === 'verified'
        && (
            requestedCredentialScope !== 'admin'
            || !observedUserVerification
            || String(webauthnUserVerification || '').trim().toLowerCase() !== 'required'
        )
    ) {
        throw new Error('Admin passkeys require observed WebAuthn user verification');
    }
    const nextCredentialScope = replacingRegistration
        ? requestedCredentialScope
        : resolveHigherCredentialScope(existingDevice?.credentialScope, requestedCredentialScope);
    const nextAdminEligibility = replacingRegistration
        ? requestedAdminEligibility
        : resolveHigherAdminEligibility(existingDevice?.adminEligibility, requestedAdminEligibility);
    const nextEnrollmentContext = replacingRegistration
        ? normalizeEnrollmentContext(enrollmentContext)
        : resolveHigherEnrollmentContext(existingDevice?.enrollmentContext, enrollmentContext);
    if (
        normalizedMethod === PASSKEY_METHOD
        && !observedUserVerification
        && (nextCredentialScope !== 'recognition' || nextAdminEligibility !== 'none')
    ) {
        throw new Error('Observed WebAuthn user verification is required to retain MFA or admin assurance');
    }
    if (
        nextAdminEligibility === 'verified'
        && (
            nextCredentialScope !== 'admin'
            || !observedUserVerification
            || String(webauthnUserVerification || '').trim().toLowerCase() !== 'required'
        )
    ) {
        throw new Error('Admin passkeys require observed WebAuthn user verification');
    }
    const assuranceUpgraded = Boolean(
        existingDevice
        && (
            nextCredentialScope !== normalizeCredentialScope(existingDevice.credentialScope)
            || nextAdminEligibility !== normalizeAdminEligibility(existingDevice.adminEligibility)
        )
    );
    const sessionVersion = !replacingRegistration && !assuranceUpgraded && existingDevice?.sessionVersion
        ? String(existingDevice.sessionVersion)
        : crypto.randomBytes(16).toString('hex');

    const nextRecord = {
        deviceId: normalizedDeviceId,
        deviceIdHash: String(existingDevice?.deviceIdHash || ''),
        userAgentHash: String(existingDevice?.userAgentHash || ''),
        label: normalizedLabel,
        method: normalizedMethod,
        algorithm,
        createdAt: replacingRegistration ? now : (existingDevice?.createdAt || now),
        lastSeenAt: now,
        lastVerifiedAt: now,
        sessionVersion,
        expiresAt: replacingRegistration ? null : (existingDevice?.expiresAt || null),
        revokedAt: null,
        publicKeySpkiBase64: replaceExistingKey || existingIndex < 0
            ? normalizedPublicKey
            : String(existingDevice?.publicKeySpkiBase64 || normalizedPublicKey),
        webauthnCredentialIdBase64Url: normalizedMethod === PASSKEY_METHOD
            ? String(webauthnCredentialIdBase64Url || existingDevice?.webauthnCredentialIdBase64Url || '')
            : '',
        webauthnTransports: normalizedMethod === PASSKEY_METHOD
            ? normalizeTransports(webauthnTransports.length ? webauthnTransports : existingDevice?.webauthnTransports)
            : [],
        webauthnCounter: normalizedMethod === PASSKEY_METHOD
            ? Number(
                replacingRegistration
                    ? (webauthnCounter || 0)
                    : (webauthnCounter || existingDevice?.webauthnCounter || 0)
            )
            : 0,
        webauthnUserVerification: normalizedMethod === PASSKEY_METHOD
            ? String(webauthnUserVerification || existingDevice?.webauthnUserVerification || 'required')
            : '',
        webauthnUserVerified: normalizedMethod === PASSKEY_METHOD
            ? observedUserVerification
            : null,
        webauthnUserVerifiedAt: normalizedMethod === PASSKEY_METHOD && observedUserVerification
            ? (webauthnUserVerifiedAt || now)
            : null,
        webauthnAaguid: normalizedMethod === PASSKEY_METHOD
            ? String(webauthnAaguid || existingDevice?.webauthnAaguid || '')
            : '',
        webauthnRpId: normalizedMethod === PASSKEY_METHOD
            ? String(webauthnRpId || existingDevice?.webauthnRpId || '')
            : '',
        webauthnOrigin: normalizedMethod === PASSKEY_METHOD
            ? String(webauthnOrigin || existingDevice?.webauthnOrigin || '')
            : '',
        webauthnBackupEligible: normalizedMethod === PASSKEY_METHOD
            ? (webauthnBackupStateObservedAt
                ? Boolean(webauthnBackupEligible)
                : Boolean(existingDevice?.webauthnBackupEligible))
            : false,
        webauthnBackedUp: normalizedMethod === PASSKEY_METHOD
            ? (webauthnBackupStateObservedAt
                ? Boolean(webauthnBackedUp)
                : Boolean(existingDevice?.webauthnBackedUp))
            : false,
        webauthnBackupStateObservedAt: normalizedMethod === PASSKEY_METHOD
            ? (webauthnBackupStateObservedAt || existingDevice?.webauthnBackupStateObservedAt || null)
            : null,
        authenticatorAttachment: normalizedMethod === PASSKEY_METHOD
            ? String(authenticatorAttachment || existingDevice?.authenticatorAttachment || '')
            : '',
        credentialScope: nextCredentialScope,
        enrollmentContext: nextEnrollmentContext,
        adminEligibility: nextAdminEligibility,
        adminEligibleAt: nextAdminEligibility === 'verified'
            ? (existingDevice?.adminEligibleAt || now)
            : null,
        legacyAdminCandidateAt: nextAdminEligibility === 'legacy_candidate'
            ? (existingDevice?.legacyAdminCandidateAt || now)
            : (existingDevice?.legacyAdminCandidateAt || null),
    };

    if (existingIndex >= 0) {
        currentDevices.splice(existingIndex, 1, nextRecord);
    } else {
        currentDevices.push(nextRecord);
    }

    const sortByRecentVerification = (left, right) => (
        new Date(right?.lastVerifiedAt || 0).getTime() - new Date(left?.lastVerifiedAt || 0).getTime()
    );
    const sortedActiveDevices = currentDevices
        .filter((entry) => isTrustedDeviceRegistrationActive(entry))
        .sort(sortByRecentVerification);
    const protectedDeviceIds = new Set(
        sortedActiveDevices
            .filter((entry) => (
                getTrustedDeviceMethod(entry) === PASSKEY_METHOD
                && normalizeCredentialScope(entry?.credentialScope) === 'admin'
                && normalizeAdminEligibility(entry?.adminEligibility) === 'verified'
                && hasObservedWebAuthnUserVerification(entry)
            ))
            .map((entry) => normalizeDeviceId(entry?.deviceId))
            .filter(Boolean)
    );
    protectedDeviceIds.add(normalizedDeviceId);
    if (protectedDeviceIds.size > MAX_TRUSTED_DEVICES) {
        throw createTrustedDeviceError(
            'Trusted-device limit reached. Revoke an old device before adding Aura Desktop.',
            'TRUSTED_DEVICE_LIMIT_PRESERVES_ADMIN_PASSKEY'
        );
    }
    const activeDevices = [
        ...sortedActiveDevices.filter((entry) => protectedDeviceIds.has(normalizeDeviceId(entry?.deviceId))),
        ...sortedActiveDevices.filter((entry) => !protectedDeviceIds.has(normalizeDeviceId(entry?.deviceId))),
    ].slice(0, MAX_TRUSTED_DEVICES);
    const inactiveDevices = currentDevices
        .filter((entry) => !isTrustedDeviceRegistrationActive(entry))
        .sort((left, right) => (
            new Date(right?.revokedAt || right?.expiresAt || 0).getTime()
            - new Date(left?.revokedAt || left?.expiresAt || 0).getTime()
        ))
        .slice(0, MAX_TRUSTED_DEVICES);
    const trimmedDevices = activeDevices.concat(inactiveDevices);

    const persistence = await User.updateOne(
        { _id: userId, __v: Number(user.__v || 0) },
        {
            $set: { trustedDevices: trimmedDevices },
            $inc: { __v: 1 },
        },
        { session: mongoSession || undefined }
    );
    const writeConfirmed = Number(persistence?.modifiedCount || persistence?.nModified || 0) > 0;
    if (!writeConfirmed) {
        const error = new Error('Trusted device state changed. Request a new challenge and try again.');
        error.code = 'TRUSTED_DEVICE_STATE_CHANGED';
        throw error;
    }

    await mirrorVerifiedTrustedDevice({
        user,
        device: nextRecord,
        provenance: replacingRegistration ? 'v2_enrollment' : 'v2_reverification',
        mongoSession,
    });

    return {
        trustedDevice: sanitizeTrustedDevice(nextRecord),
        sessionVersion,
    };
};

const issueTrustedDeviceChallenge = async ({
    user,
    authUid = '',
    authToken = null,
    deviceId = '',
    deviceLabel = '',
    req = {},
    allowEnrollment = true,
    forceEnrollment = false,
    expectedDeviceSessionHash = '',
    challengeScope = '',
    credentialScope = 'recognition',
    enrollmentContext = 'device_recognition',
    adminEligibility = 'none',
    postDeviceMfaRequired = false,
    postDeviceMfaReason = '',
    desktopHandoffBootstrap = null,
}) => {
    const normalizedDeviceId = normalizeDeviceId(deviceId);
    if (!user?._id || !normalizedDeviceId) {
        throw new Error('Trusted device challenges require a stable device identifier');
    }

    const existingDevice = forceEnrollment
        ? null
        : getTrustedDeviceRegistration(user, normalizedDeviceId);
    if (!allowEnrollment && !existingDevice) {
        throw new Error('Trusted device registration missing');
    }
    const challenge = crypto.randomBytes(32).toString('base64url');
    const normalizedDesktopHandoffBootstrap = normalizeDesktopHandoffBootstrap(desktopHandoffBootstrap);
    if (desktopHandoffBootstrap && !normalizedDesktopHandoffBootstrap) {
        throw new Error('Desktop handoff bootstrap assurance is invalid or expired');
    }
    const bootstrapExpiresAtMs = normalizedDesktopHandoffBootstrap
        ? new Date(normalizedDesktopHandoffBootstrap.expiresAt).getTime()
        : Number.POSITIVE_INFINITY;
    const expiresAt = Math.min(Date.now() + DEVICE_CHALLENGE_TTL_MS, bootstrapExpiresAtMs);
    const registeredMethod = existingDevice ? getTrustedDeviceMethod(existingDevice) : '';
    const normalizedScope = normalizeChallengeScope(challengeScope);
    const isDesktopHandoffTarget = normalizedScope === 'desktop_handoff_target';
    if (normalizedDesktopHandoffBootstrap && !isDesktopHandoffTarget) {
        throw createTrustedDeviceError(
            'Desktop handoff assurance is valid only for a target-scoped challenge.',
            'DESKTOP_HANDOFF_TARGET_SCOPE_REQUIRED',
            403
        );
    }
    if (isDesktopHandoffTarget) {
        const claimRequestId = String(authToken?.desktop_request_id || '').trim();
        if (
            authToken?.desktop_handoff !== true
            || !normalizedDesktopHandoffBootstrap
            || normalizedDesktopHandoffBootstrap.requestId !== claimRequestId
        ) {
            throw createTrustedDeviceError(
                'Desktop handoff target assurance binding is invalid.',
                'DESKTOP_HANDOFF_TARGET_BINDING_INVALID',
                403
            );
        }
        if (existingDevice && registeredMethod === PASSKEY_METHOD) {
            throw createTrustedDeviceError(
                'Aura Desktop must rotate its legacy trusted-device identity before continuing.',
                'DESKTOP_TARGET_IDENTITY_ROTATION_REQUIRED'
            );
        }
    }
    const hasExistingPasskey = registeredMethod === PASSKEY_METHOD;
    let mode = existingDevice ? 'assert' : 'enroll';
    let webauthnContext;
    let reEnrollmentRequired = false;
    if (mode === 'assert' && hasExistingPasskey) {
        const assertionContext = resolveWebAuthnRequestContext(req, {
            purpose: 'assert',
            storedBinding: getStoredWebAuthnBinding(existingDevice),
        });
        const enrollmentContext = !assertionContext.isAssertionEligible
            ? resolveWebAuthnRequestContext(req, { purpose: 'enroll' })
            : null;
        const canReenroll = Boolean(
            enrollmentContext
            && enrollmentContext.isEnrollmentEligible
            && allowEnrollment
            && !isDesktopHandoffTarget
            && canReenrollExistingDevice({ existingDevice, credentialScope, adminEligibility })
        );
        if (canReenroll) {
            mode = 'enroll';
            webauthnContext = enrollmentContext;
            reEnrollmentRequired = true;
        } else {
            webauthnContext = assertionContext;
        }
    } else {
        webauthnContext = resolveWebAuthnRequestContext(req, { purpose: mode });
    }
    if (
        mode === 'assert'
        && hasExistingPasskey
        && !webauthnContext.isAssertionEligible
    ) {
        throw createTrustedDeviceError(
            webauthnContext.assertionIneligibilityReason
                || 'This passkey cannot be verified on this origin. Enroll a new passkey on the primary storefront origin to continue.',
            'WEBAUTHN_REENROLLMENT_REQUIRED',
            409
        );
    }
    const canOfferWebAuthnEnrollment = !isDesktopHandoffTarget
        && (mode !== 'enroll' || webauthnContext.isEnrollmentEligible);
    const isPasskeyReEnrollment = Boolean(
        mode === 'enroll'
        && hasExistingPasskey
        && existingDevice
    );
    const preferredMethod = mode === 'enroll'
        ? (
            isPasskeyReEnrollment || (
                trustedDeviceFlags.authTrustedDevicePreferWebAuthn && canOfferWebAuthnEnrollment
            )
                ? PASSKEY_METHOD
                : BROWSER_KEY_METHOD
        )
        : registeredMethod || BROWSER_KEY_METHOD;
    const availableMethods = mode === 'enroll'
        ? (
            isPasskeyReEnrollment
                ? [PASSKEY_METHOD]
                : canOfferWebAuthnEnrollment
                    ? (trustedDeviceFlags.authTrustedDevicePreferWebAuthn
                        ? [PASSKEY_METHOD, BROWSER_KEY_METHOD]
                        : [BROWSER_KEY_METHOD, PASSKEY_METHOD])
                    : [BROWSER_KEY_METHOD]
        )
        : [preferredMethod];

    const token = sealToken({
        jti: crypto.randomBytes(16).toString('hex'),
        sub: String(user._id),
        challenge,
        mode,
        deviceId: normalizedDeviceId,
        deviceLabel: normalizeDeviceLabel(deviceLabel),
        preferredMethod,
        registeredMethod,
        allowedMethods: availableMethods,
        webauthnContext,
        sessionBinding: buildSessionBinding({ authUid, authToken }),
        expectedDeviceSessionHash: String(expectedDeviceSessionHash || '').trim(),
        scope: normalizedScope,
        credentialScope: normalizeCredentialScope(credentialScope),
        enrollmentContext: normalizeEnrollmentContext(enrollmentContext),
        adminEligibility: normalizeAdminEligibility(adminEligibility),
        postDeviceMfaRequired: postDeviceMfaRequired === true,
        postDeviceMfaReason: normalizeChallengeScope(postDeviceMfaReason),
        desktopHandoffBootstrap: normalizedDesktopHandoffBootstrap,
        exp: expiresAt,
    });

    const webauthn = availableMethods.includes(PASSKEY_METHOD)
        ? (mode === 'enroll'
            ? {
                registrationOptions: buildRegistrationOptions({
                    challenge,
                    context: webauthnContext,
                    user,
                }),
            }
            : registeredMethod === PASSKEY_METHOD
                ? {
                    assertionOptions: buildAssertionOptions({
                        challenge,
                        context: webauthnContext,
                        credentialIdBase64Url: existingDevice?.webauthnCredentialIdBase64Url || '',
                        transports: existingDevice?.webauthnTransports || [],
                    }),
                }
                : null)
        : null;

    return {
        token,
        challenge,
        mode,
        algorithm: preferredMethod === PASSKEY_METHOD
            ? 'WEBAUTHN'
            : 'RSA-PSS-SHA256',
        deviceId: normalizedDeviceId,
        expiresAt: new Date(expiresAt).toISOString(),
        registered: Boolean(existingDevice),
        registeredLabel: existingDevice ? normalizeDeviceLabel(existingDevice.label) : '',
        preferredMethod,
        availableMethods,
        registeredMethod,
        ...(reEnrollmentRequired ? { reEnrollmentRequired: true } : {}),
        ...(normalizedScope ? { scope: normalizedScope } : {}),
        webauthn,
    };
};

const verifyTrustedDeviceChallenge = async ({
    user,
    authUid = '',
    authToken = null,
    token = '',
    method = '',
    proof = '',
    deviceId = '',
    deviceLabel = '',
    publicKeySpkiBase64 = '',
    credential = null,
    deviceSessionToken = '',
    expectedScope = '',
    mongoSession = null,
}) => {
    let payload;
    try {
        ({ payload } = openToken(token));
    } catch {
        return { success: false, reason: 'Trusted device challenge token invalid' };
    }

    const normalizedDeviceId = normalizeDeviceId(deviceId);
    if (!payload?.sub || String(payload.sub) !== String(user?._id || '')) {
        return { success: false, reason: 'Device challenge subject mismatch' };
    }
    if (!normalizedDeviceId || payload.deviceId !== normalizedDeviceId) {
        return { success: false, reason: 'Device challenge device mismatch' };
    }
    if (!payload.challenge || Date.now() > Number(payload.exp || 0)) {
        return { success: false, reason: 'Device challenge expired' };
    }
    if (!sessionBindingMatches(payload.sessionBinding, { authUid, authToken })) {
        return { success: false, reason: 'Device challenge session binding mismatch' };
    }
    const expectedDeviceSessionHash = String(payload?.expectedDeviceSessionHash || '').trim();
    if (expectedDeviceSessionHash && expectedDeviceSessionHash !== hashTrustedDeviceSessionToken(deviceSessionToken)) {
        return { success: false, reason: 'Device challenge trusted session mismatch' };
    }
    const challengeScope = normalizeChallengeScope(payload?.scope || '');
    const requestedScope = normalizeChallengeScope(expectedScope);
    if (challengeScope !== requestedScope) {
        return { success: false, reason: 'Device challenge scope mismatch' };
    }
    const postDeviceMfaRequired = payload?.postDeviceMfaRequired === true;
    const postDeviceMfaReason = normalizeChallengeScope(payload?.postDeviceMfaReason || '');
    const desktopHandoffBootstrap = normalizeDesktopHandoffBootstrap(payload?.desktopHandoffBootstrap);
    if (requestedScope === 'desktop_handoff_target' && !desktopHandoffBootstrap) {
        return { success: false, reason: 'Desktop handoff target assurance is invalid or expired' };
    }
    if (
        requestedScope === 'desktop_handoff_target'
        && (
            authToken?.desktop_handoff !== true
            || desktopHandoffBootstrap.requestId !== String(authToken?.desktop_request_id || '').trim()
        )
    ) {
        return { success: false, reason: 'Desktop handoff target assurance binding mismatch' };
    }
    const consumeVerifiedChallenge = () => consumeChallengeOnce({
        challengeId: payload?.jti,
        expiresAt: payload?.exp,
    });

    const explicitMethod = String(method || '').trim().toLowerCase();
    if (explicitMethod && explicitMethod !== PASSKEY_METHOD && explicitMethod !== BROWSER_KEY_METHOD) {
        return { success: false, reason: 'Trusted device challenge method not allowed' };
    }
    const requestedMethod = normalizeChallengeMethod(
        explicitMethod
        || (credential ? PASSKEY_METHOD : '')
        || (proof ? BROWSER_KEY_METHOD : '')
        || payload.registeredMethod
        || payload.preferredMethod
        || BROWSER_KEY_METHOD
    );
    const allowedMethods = normalizeAllowedChallengeMethods(payload?.allowedMethods);
    if (!allowedMethods.includes(requestedMethod)) {
        return { success: false, reason: 'Trusted device challenge method not allowed' };
    }
    if (challengeScope === 'desktop_handoff_target' && requestedMethod !== BROWSER_KEY_METHOD) {
        return { success: false, reason: 'Desktop handoff target requires browser-key verification' };
    }

    const message = buildChallengeMessage({
        challenge: payload.challenge,
        mode: payload.mode,
        deviceId: normalizedDeviceId,
    });

    if (requestedMethod === PASSKEY_METHOD) {
        try {
            if (!payload.webauthnContext) {
                return { success: false, reason: 'Trusted device challenge is missing WebAuthn context' };
            }

            if (payload.mode === 'assert') {
                const registeredDevice = getTrustedDeviceRegistration(user, normalizedDeviceId);
                if (!registeredDevice?.publicKeySpkiBase64 || getTrustedDeviceMethod(registeredDevice) !== PASSKEY_METHOD) {
                    return { success: false, reason: 'Trusted passkey registration missing' };
                }
                const sealedOrigin = normalizeWebAuthnOrigin(payload.webauthnContext.origin);
                const sealedRpId = normalizeWebAuthnRpId(payload.webauthnContext.rpId);
                if (!sealedOrigin || !sealedRpId) {
                    return { success: false, reason: 'Trusted device challenge has an invalid WebAuthn context' };
                }
                const storedOrigin = normalizeWebAuthnOrigin(registeredDevice.webauthnOrigin);
                const storedRpId = normalizeWebAuthnRpId(registeredDevice.webauthnRpId);
                if (storedOrigin || storedRpId) {
                    if (
                        !storedOrigin
                        || !storedRpId
                        || storedOrigin !== sealedOrigin
                        || storedRpId !== sealedRpId
                    ) {
                        return {
                            success: false,
                            reason: 'Passkey storefront binding mismatch; enroll a new passkey on this storefront origin',
                        };
                    }
                }
                if (
                    hasConfiguredWebAuthnBoundary()
                    && !isRecognizedWebAuthnContext({ origin: sealedOrigin, rpId: sealedRpId })
                ) {
                    return { success: false, reason: 'Passkey storefront origin is no longer recognized' };
                }

                const assertion = verifyWebAuthnAssertion({
                    credential,
                    expectedChallenge: payload.challenge,
                    expectedOrigin: sealedOrigin,
                    expectedRpId: sealedRpId,
                    userVerification: payload.webauthnContext.userVerification,
                    storedPublicKeySpkiBase64: registeredDevice.publicKeySpkiBase64,
                    storedCredentialIdBase64Url: registeredDevice.webauthnCredentialIdBase64Url,
                    storedCounter: registeredDevice.webauthnCounter,
                    expectedUserHandleBase64Url: Buffer.from(String(user._id), 'utf8').toString('base64url'),
                });
                if (
                    registeredDevice.webauthnBackupStateObservedAt
                    && Boolean(registeredDevice.webauthnBackupEligible) !== Boolean(assertion.backupEligible)
                ) {
                    throw new Error('WebAuthn backup eligibility changed for an existing credential');
                }

                const replayProtection = await consumeVerifiedChallenge();
                if (!replayProtection.success) {
                    return { success: false, reason: replayProtection.reason };
                }

                const shouldUpgradeLegacyAdminCandidate = Boolean(
                    isAdminSubject(user)
                    && challengeScope === 'mfa-passkey-login'
                    && normalizeAdminEligibility(registeredDevice?.adminEligibility) === 'legacy_candidate'
                );
                const shouldApplyPasskeyEnrollmentMetadata = challengeScope === 'mfa-passkey-register';
                const { trustedDevice, sessionVersion } = await upsertTrustedDevice({
                    userId: user._id,
                    deviceId: normalizedDeviceId,
                    deviceLabel: deviceLabel || registeredDevice.label || payload.deviceLabel || '',
                    method: PASSKEY_METHOD,
                    algorithm: String(registeredDevice.algorithm || 'WEBAUTHN'),
                    publicKeySpkiBase64: registeredDevice.publicKeySpkiBase64,
                    replaceExistingKey: false,
                    webauthnCredentialIdBase64Url: registeredDevice.webauthnCredentialIdBase64Url,
                    webauthnTransports: registeredDevice.webauthnTransports || [],
                    webauthnCounter: assertion.counter,
                    webauthnUserVerification: assertion.userVerification,
                    webauthnUserVerified: assertion.userVerified,
                    webauthnUserVerifiedAt: assertion.userVerified ? new Date() : null,
                    webauthnAaguid: registeredDevice.webauthnAaguid || '',
                    webauthnRpId: storedRpId || sealedRpId,
                    webauthnOrigin: storedOrigin || sealedOrigin,
                    webauthnBackupEligible: assertion.backupEligible,
                    webauthnBackedUp: assertion.backedUp,
                    webauthnBackupStateObservedAt: new Date(),
                    authenticatorAttachment: registeredDevice.authenticatorAttachment || '',
                    credentialScope: shouldUpgradeLegacyAdminCandidate
                        ? 'admin'
                        : (shouldApplyPasskeyEnrollmentMetadata
                            ? (payload.credentialScope || 'mfa')
                            : (registeredDevice.credentialScope || 'recognition')),
                    enrollmentContext: shouldUpgradeLegacyAdminCandidate
                        ? 'admin_step_up'
                        : (shouldApplyPasskeyEnrollmentMetadata
                            ? (payload.enrollmentContext || 'mfa_registration')
                            : (registeredDevice.enrollmentContext || 'device_recognition')),
                    adminEligibility: shouldUpgradeLegacyAdminCandidate
                        ? 'verified'
                        : (shouldApplyPasskeyEnrollmentMetadata
                            ? (payload.adminEligibility || 'none')
                            : (registeredDevice.adminEligibility || 'none')),
                    mongoSession,
                });

                return {
                    success: true,
                    mode: 'assert',
                    method: PASSKEY_METHOD,
                    trustedDevice,
                    postDeviceMfaRequired,
                    postDeviceMfaReason,
                    ...(desktopHandoffBootstrap ? { desktopHandoffBootstrap } : {}),
                    ...issueTrustedDeviceSession({
                        user,
                        authUid,
                        authToken,
                        deviceId: normalizedDeviceId,
                        sessionVersion,
                    }),
                };
            }

            const enrollmentOrigin = normalizeWebAuthnOrigin(payload.webauthnContext.origin);
            const enrollmentRpId = normalizeWebAuthnRpId(payload.webauthnContext.rpId);
            const configuredEnrollmentOrigin = resolveConfiguredEnrollmentOrigin();
            if (
                !enrollmentOrigin
                || !enrollmentRpId
                || payload.webauthnContext.isEnrollmentEligible === false
                || (configuredEnrollmentOrigin && enrollmentOrigin !== configuredEnrollmentOrigin)
            ) {
                return {
                    success: false,
                    reason: 'Passkey enrollment must use the configured primary storefront origin',
                };
            }

            const registration = verifyWebAuthnRegistration({
                credential,
                expectedChallenge: payload.challenge,
                expectedOrigin: enrollmentOrigin,
                expectedRpId: enrollmentRpId,
                userVerification: payload.webauthnContext.userVerification,
            });

            const replayProtection = await consumeVerifiedChallenge();
            if (!replayProtection.success) {
                return { success: false, reason: replayProtection.reason };
            }

            const { trustedDevice, sessionVersion } = await upsertTrustedDevice({
                userId: user._id,
                deviceId: normalizedDeviceId,
                deviceLabel: deviceLabel || payload.deviceLabel || 'Trusted passkey device',
                method: PASSKEY_METHOD,
                algorithm: registration.algorithm,
                publicKeySpkiBase64: registration.publicKeySpkiBase64,
                replaceExistingKey: true,
                webauthnCredentialIdBase64Url: registration.credentialIdBase64Url,
                webauthnTransports: registration.transports,
                // Store 0 (unknown baseline), not the attestation counter: platform
                // authenticators like Windows Hello carry a shared per-site counter
                // in the attestation that can exceed the new credential's first
                // assertion, which the verify-path guard would read as a clone
                // signal and lock the account out (2026-10-02 admin lockout). The
                // first assertion establishes the real baseline — the 0-guard in
                // verifyWebAuthnAssertion passes it unconditionally.
                webauthnCounter: 0,
                webauthnUserVerification: registration.userVerification,
                webauthnUserVerified: registration.userVerified,
                webauthnUserVerifiedAt: registration.userVerified ? new Date() : null,
                webauthnAaguid: registration.aaguid,
                webauthnRpId: enrollmentRpId,
                webauthnOrigin: enrollmentOrigin,
                webauthnBackupEligible: registration.backupEligible,
                webauthnBackedUp: registration.backedUp,
                webauthnBackupStateObservedAt: new Date(),
                authenticatorAttachment: registration.authenticatorAttachment,
                credentialScope: payload.credentialScope || 'recognition',
                enrollmentContext: payload.enrollmentContext || 'device_recognition',
                adminEligibility: payload.adminEligibility || 'none',
                mongoSession,
            });

            return {
                success: true,
                mode: 'enroll',
                method: PASSKEY_METHOD,
                trustedDevice,
                postDeviceMfaRequired,
                postDeviceMfaReason,
                ...(desktopHandoffBootstrap ? { desktopHandoffBootstrap } : {}),
                ...issueTrustedDeviceSession({
                    user,
                    authUid,
                    authToken,
                    deviceId: normalizedDeviceId,
                    sessionVersion,
                }),
            };
        } catch (error) {
            return { success: false, reason: error.message || 'Trusted device WebAuthn verification failed' };
        }
    }

    if (payload.mode === 'assert' && payload.registeredMethod === PASSKEY_METHOD) {
        return { success: false, reason: 'Trusted device requires passkey verification for this browser' };
    }

    if (payload.mode === 'assert') {
        const registeredDevice = getTrustedDeviceRegistration(user, normalizedDeviceId);
        if (!registeredDevice?.publicKeySpkiBase64) {
            return { success: false, reason: 'Trusted device registration missing' };
        }

        const valid = verifyRsaPssSignature({
            publicKeySpkiBase64: registeredDevice.publicKeySpkiBase64,
            signatureBase64: proof,
            message,
        });

        if (!valid) {
            return { success: false, reason: 'Trusted device signature invalid' };
        }

        const replayProtection = await consumeVerifiedChallenge();
        if (!replayProtection.success) {
            return { success: false, reason: replayProtection.reason };
        }

        const { trustedDevice, sessionVersion } = await upsertTrustedDevice({
            userId: user._id,
            deviceId: normalizedDeviceId,
            deviceLabel: deviceLabel || registeredDevice.label || payload.deviceLabel || '',
            method: BROWSER_KEY_METHOD,
            algorithm: 'RSA-PSS-SHA256',
            publicKeySpkiBase64: registeredDevice.publicKeySpkiBase64,
            replaceExistingKey: false,
            credentialScope: 'recognition',
            enrollmentContext: 'device_recognition',
            adminEligibility: 'none',
            mongoSession,
        });

        return {
            success: true,
            mode: 'assert',
            method: BROWSER_KEY_METHOD,
            trustedDevice,
            postDeviceMfaRequired,
            postDeviceMfaReason,
            ...(desktopHandoffBootstrap ? { desktopHandoffBootstrap } : {}),
            ...issueTrustedDeviceSession({
                user,
                authUid,
                authToken,
                deviceId: normalizedDeviceId,
                sessionVersion,
            }),
        };
    }

    const normalizedPublicKey = String(publicKeySpkiBase64 || '').trim();
    if (!normalizedPublicKey) {
        return { success: false, reason: 'Trusted device public key missing for enrollment' };
    }

    const enrollmentValid = verifyRsaPssSignature({
        publicKeySpkiBase64: normalizedPublicKey,
        signatureBase64: proof,
        message,
    });

    if (!enrollmentValid) {
        return { success: false, reason: 'Trusted device enrollment signature invalid' };
    }

    const replayProtection = await consumeVerifiedChallenge();
    if (!replayProtection.success) {
        return { success: false, reason: replayProtection.reason };
    }

    const { trustedDevice, sessionVersion } = await upsertTrustedDevice({
        userId: user._id,
        deviceId: normalizedDeviceId,
        deviceLabel: deviceLabel || payload.deviceLabel || 'Trusted browser',
        method: BROWSER_KEY_METHOD,
        algorithm: 'RSA-PSS-SHA256',
        publicKeySpkiBase64: normalizedPublicKey,
        replaceExistingKey: true,
        credentialScope: 'recognition',
        enrollmentContext: 'device_recognition',
        adminEligibility: 'none',
        mongoSession,
    });

    return {
        success: true,
        mode: 'enroll',
        method: BROWSER_KEY_METHOD,
        trustedDevice,
        postDeviceMfaRequired,
        postDeviceMfaReason,
        ...(desktopHandoffBootstrap ? { desktopHandoffBootstrap } : {}),
        ...issueTrustedDeviceSession({
            user,
            authUid,
            authToken,
            deviceId: normalizedDeviceId,
            sessionVersion,
        }),
    };
};

module.exports = {
    TRUSTED_DEVICE_ID_HEADER,
    TRUSTED_DEVICE_LABEL_HEADER,
    TRUSTED_DEVICE_SESSION_HEADER,
    extractTrustedDeviceContext,
    extractTrustedDeviceChallengePayload,
    getTrustedDeviceSessionToken,
    getTrustedDeviceRegistration,
    isTrustedDeviceRegisteredForUser,
    hashTrustedDeviceSessionToken,
    issueTrustedDeviceChallenge,
    issueTrustedDeviceBootstrapChallenge,
    issueTrustedDeviceSession,
    resolveTrustedDeviceBootstrapSignal,
    verifyTrustedDeviceSession,
    verifyTrustedDeviceBootstrapSession,
    normalizeDeviceId,
    shouldReproveTrustedDeviceSession,
    verifyTrustedDeviceChallenge,
};
