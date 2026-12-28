const firebaseAdmin = require('../config/firebase');
const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const User = require('../models/User');
const AppError = require('../utils/AppError');
const logger = require('../utils/logger');
const { getRedisClient, flags: redisFlags } = require('../config/redis');
const {
    normalizeEmail,
    normalizeUid,
    normalizeText,
    normalizePhone,
    normalizeAvatarUrl,
    PHONE_REGEX,
    buildInternalAuthEmail,
    buildIdentityQuery,
    isInternalAuthEmail,
    markSessionDerivedAuth,
    isSessionDerivedAuth,
    resolveEmailVerifiedState,
    resolveProviderIds,
} = require('../utils/authIdentity');
const {
    TRUSTED_DEVICE_SESSION_HEADER,
    extractTrustedDeviceContext,
    getTrustedDeviceRegistration,
    verifyTrustedDeviceSession,
} = require('../services/trustedDeviceChallengeService');
const browserSessionService = require('../services/browserSessionService');
const { verifyDpopProof } = require('../utils/dpop');
const { getPrivilegedAccessPolicy } = require('../config/privilegedAccessPolicy');
const { getActiveGrantsForUser } = require('../services/auth/privilegedAccessGrantService');
const {
    getBrowserSessionFromRequest,
    resolveSessionIdFromRequest,
    revokeBrowserSession,
    touchBrowserSession,
} = browserSessionService;
const getGlobalSessionRevokedAfter = typeof browserSessionService.getGlobalSessionRevokedAfter === 'function'
    ? browserSessionService.getGlobalSessionRevokedAfter
    : async () => 0;
const { csrfTokenValidator } = require('./csrfMiddleware');
const { resolveAdminSecurityConfig } = require('../config/adminSecurityConfig');
const {
    ADMIN_SECURITY_STATES,
    resolveAdminSecurityState,
} = require('../services/adminSecurityStateService');
const { isRequestExecutionClosed } = require('./requestTimeouts');
const {
    shouldRequireTrustedDevice,
} = require('../config/authTrustedDeviceFlags');
const { getLoginRuntimeEnforcementPolicy } = require('../config/loginRuntimeEnforcementPolicy');
const { getCachedAdaptiveSecuritySignal } = require('../services/healthService');
const { findPreferredIdentityUserLean } = require('../services/authIdentityResolutionService');
const { recordAuthSecurityEvent } = require('../services/authSecurityTelemetryService');
const {
    DUO_STEP_UP_ACTIONS,
    requireDuoStepUp,
} = require('../services/duoStepUpService');
const { getAuthAdapter } = require('../services/auth/authProviderAdapter');
const {
    evaluateAuthorization,
    hasRole,
} = require('../services/auth/authorizationService');
const { evaluateSensitiveActionRequest } = require('../security/sensitiveActionPolicy');
const { recordSensitiveActionDecision } = require('../services/securityAuditService');
const { hashSecurityValue } = require('../security/redactSecurityMetadata');
const { hasObservedWebAuthnUserVerification } = require('../services/trustedDeviceAssuranceService');
const { shadowCompareTrustedDeviceRequest } = require('../services/trustedDeviceV2RuntimeService');
const {
    evaluateLogin,
    isAdminSubject,
    isDesktopHandoffAdminMfaSatisfied,
    isVerifiedAdminPasskeyDevice,
} = require('../services/mfaPolicyService');

// Redis-backed token cache.
// Replaces the in-process Map which broke horizontal scaling:
// token invalidation on one instance was invisible to all others,
// meaning revoked/suspended tokens could be served indefinitely.
//
// When Redis is unavailable the functions degrade gracefully to a
// no-cache path (every request hits Mongo) — correct behavior in
// all cases, just slower. No silent security regression on fallback.

const CACHE_BUFFER_SECONDS = 60;
const AUTH_CACHE_PREFIX = `${redisFlags.redisPrefix}:auth:cache:`;
const AUTH_REVOCATION_PREFIX = `${redisFlags.redisPrefix}:auth:revoked_after:`;
const SESSION_USER_CACHE_TTL_SECONDS = Math.max(Number(process.env.AUTH_SESSION_USER_CACHE_TTL_SECONDS || 60), 5);
const parsedRevocationCacheTtl = Number(process.env.AUTH_REVOCATION_CACHE_TTL_SECONDS || 7 * 24 * 60 * 60);
const AUTH_REVOCATION_CACHE_TTL_SECONDS = Number.isFinite(parsedRevocationCacheTtl) && parsedRevocationCacheTtl > 0
    ? Math.max(Math.trunc(parsedRevocationCacheTtl), 60)
    : 7 * 24 * 60 * 60;
const DESKTOP_HANDOFF_REQUEST_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DESKTOP_HANDOFF_GRANT_ID_REGEX = /^[A-Za-z0-9_-]{43}$/;

const getCachedUser = async (uid) => {
    try {
        const client = getRedisClient();
        if (!client) return null;
        const raw = await client.get(`${AUTH_CACHE_PREFIX}${uid}`);
        if (!raw) return null;
        return JSON.parse(raw);
    } catch (err) {
        logger.warn('auth.cache_read_failed', { uid, error: err?.message });
        return null;
    }
};

const setCachedUser = async (uid, user, tokenExp) => {
    try {
        const client = getRedisClient();
        if (!client) return;
        const ttlSeconds = Math.max((tokenExp - CACHE_BUFFER_SECONDS) - Math.floor(Date.now() / 1000), 1);
        await client.setEx(`${AUTH_CACHE_PREFIX}${uid}`, ttlSeconds, JSON.stringify(user));
    } catch (err) {
        logger.warn('auth.cache_write_failed', { uid, error: err?.message });
    }
};

const parseRevokedAfterMs = (value) => {
    if (value === undefined || value === null || value === '') return 0;
    const raw = typeof value === 'number' ? value : Number(value);
    const parsed = Number.isFinite(raw) && raw > 0
        ? raw
        : new Date(value).getTime();
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
};

const getCachedAuthTokensRevokedAfterMs = async (uid = '') => {
    const normalizedUid = normalizeUid(uid);
    if (!normalizedUid) return 0;

    try {
        const client = getRedisClient();
        if (!client) return 0;
        const raw = await client.get(`${AUTH_REVOCATION_PREFIX}${normalizedUid}`);
        return parseRevokedAfterMs(raw);
    } catch (err) {
        logger.warn('auth.revocation_cache_read_failed', { uid: normalizedUid, error: err?.message });
        return 0;
    }
};

const cacheUserAuthTokensRevokedAfter = async (uid = '', revokedAfter = null) => {
    const normalizedUid = normalizeUid(uid);
    if (!normalizedUid) return true;
    const revokedAfterMs = parseRevokedAfterMs(revokedAfter);
    if (!revokedAfterMs) return true;

    try {
        const client = getRedisClient();
        if (!client) return true;
        await client.setEx(
            `${AUTH_REVOCATION_PREFIX}${normalizedUid}`,
            AUTH_REVOCATION_CACHE_TTL_SECONDS,
            String(revokedAfterMs)
        );
        return true;
    } catch (err) {
        logger.warn('auth.revocation_cache_write_failed', { uid: normalizedUid, error: err?.message });
        return false;
    }
};

const getSessionUserCacheUid = (session = {}) => normalizeUid(
    session.firebaseUid
    || session.authUid
    || ''
);

const getCachedUserForBrowserSession = async (session = {}) => {
    const cacheUid = getSessionUserCacheUid(session);
    if (!cacheUid) return null;
    const cachedUser = await getCachedUser(cacheUid);
    if (!cachedUser) return null;
    if (String(cachedUser._id || '') !== String(session.userId || '')) {
        return null;
    }
    return cachedUser;
};

const setCachedUserForBrowserSession = async (session = {}, user = null) => {
    const cacheUid = getSessionUserCacheUid(session);
    if (!cacheUid || !user) return;
    const sessionExp = Number(session.firebaseExpiresAtSeconds || 0);
    const fallbackExp = Math.floor(Date.now() / 1000) + SESSION_USER_CACHE_TTL_SECONDS + CACHE_BUFFER_SECONDS;
    await setCachedUser(cacheUid, user, Number.isFinite(sessionExp) && sessionExp > 0 ? sessionExp : fallbackExp);
};

// Projection for auth — excludes cart/wishlist arrays (large payloads)
// Only selects what auth middleware and admin check actually need
const AUTH_PROJECTION = {
    name: 1,
    email: 1,
    authUid: 1,
    phone: 1,
    avatar: 1,
    providerIds: 1,
    trustedDevices: 1,
    recoveryCodeState: 1,
    isAdmin: 1,
    adminRoles: 1,
    isVerified: 1,
    authAssurance: 1,
    authAssuranceAt: 1,
    authAssuranceAuthTime: 1,
    otpAssuranceSessionId: 1,
    authTokensRevokedAfter: 1,
    adminSecurityVersion: 1,
    loginOtpAssuranceExpiresAt: 1,
    isSeller: 1,
    accountState: 1,
    softDeleted: 1,
    'moderation.suspendedUntil': 1,
};
const parseBooleanEnv = (value, fallback = false) => {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'boolean') return value;
    const normalized = String(value).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
    return fallback;
};

const parsePositiveIntEnv = (value, fallback) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
    return Math.trunc(parsed);
};
const normalizeName = (value, fallbackEmail = '') => {
    const raw = typeof value === 'string' ? value.trim() : '';
    if (raw) return raw;
    const emailPrefix = (fallbackEmail || '').split('@')[0] || '';
    return emailPrefix || 'Aura User';
};
const resolveFirebaseUserRecordEmail = (userRecord = null) => {
    const directEmail = normalizeEmail(userRecord?.email || '');
    if (directEmail) return directEmail;

    if (!Array.isArray(userRecord?.providerData)) {
        return '';
    }

    for (const providerEntry of userRecord.providerData) {
        const providerEmail = normalizeEmail(providerEntry?.email || '');
        if (providerEmail) {
            return providerEmail;
        }
    }

    return '';
};
const resolveFirebaseUserRecordPhone = (userRecord = null) => {
    const rawPhone = normalizePhone(userRecord?.phoneNumber || '');
    return PHONE_REGEX.test(rawPhone) ? rawPhone : '';
};
const resolveFirebaseUserRecordName = (userRecord = null) => {
    const directName = normalizeText(userRecord?.displayName || '');
    if (directName) return directName;
    for (const providerEntry of Array.isArray(userRecord?.providerData) ? userRecord.providerData : []) {
        const providerName = normalizeText(providerEntry?.displayName || '');
        if (providerName) return providerName;
    }
    return '';
};
const resolveFirebaseUserRecordAvatar = (userRecord = null) => {
    const directAvatar = normalizeAvatarUrl(userRecord?.photoURL || '');
    if (directAvatar) return directAvatar;
    for (const providerEntry of Array.isArray(userRecord?.providerData) ? userRecord.providerData : []) {
        const providerAvatar = normalizeAvatarUrl(providerEntry?.photoURL || '');
        if (providerAvatar) return providerAvatar;
    }
    return '';
};
const resolveDecodedTokenIdentity = async (decodedToken = null) => {
    const uid = normalizeText(decodedToken?.uid || '');
    const identity = {
        uid,
        email: normalizeEmail(decodedToken?.email || ''),
        phone: normalizePhone(decodedToken?.phone_number || ''),
        name: normalizeText(decodedToken?.name || ''),
        avatar: normalizeAvatarUrl(decodedToken?.picture || ''),
        emailVerified: Boolean(decodedToken?.email_verified),
        providerIds: resolveProviderIds({ authToken: decodedToken }),
    };

    if (identity.phone && !PHONE_REGEX.test(identity.phone)) {
        identity.phone = '';
    }

    const signInProvider = normalizeText(decodedToken?.firebase?.sign_in_provider || '').toLowerCase();
    const isFederatedProvider = Boolean(signInProvider)
        && !['password', 'phone', 'custom', 'anonymous'].includes(signInProvider);
    const needsRecordLookup = Boolean(uid) && (
        !identity.email
        || (isFederatedProvider && (!identity.name || !identity.avatar))
    );
    if (!needsRecordLookup) {
        return identity;
    }

    try {
        const firebaseUserRecord = await firebaseAdmin.auth().getUser(uid);
        const fallbackEmail = resolveFirebaseUserRecordEmail(firebaseUserRecord);
        const fallbackName = resolveFirebaseUserRecordName(firebaseUserRecord);
        const fallbackAvatar = resolveFirebaseUserRecordAvatar(firebaseUserRecord);
        const fallbackProviderIds = resolveProviderIds({
            authToken: decodedToken,
            authUser: { providerData: firebaseUserRecord?.providerData || [] },
        });

        return {
            ...identity,
            email: identity.email || fallbackEmail,
            phone: resolveFirebaseUserRecordPhone(firebaseUserRecord) || identity.phone,
            name: identity.name || fallbackName || normalizeName('', fallbackEmail),
            avatar: identity.avatar || fallbackAvatar,
            emailVerified: Boolean(firebaseUserRecord?.emailVerified ?? identity.emailVerified),
            providerIds: fallbackProviderIds,
        };
    } catch (error) {
        logger.warn('auth.user_record_lookup_failed', {
            uid,
            error: error?.message || 'unknown',
        });
        return identity;
    }
};

const isProductionEnv = (env = process.env) => String(env.NODE_ENV || '')
    .trim()
    .toLowerCase() === 'production';

const resolveAdminAccessPolicy = (env = process.env) => {
    const productionDefault = isProductionEnv(env);

    return {
        strictAccessEnabled: parseBooleanEnv(env.ADMIN_STRICT_ACCESS_ENABLED, true),
        requireEmailVerified: parseBooleanEnv(env.ADMIN_REQUIRE_EMAIL_VERIFIED, true),
        requireSecondFactor: parseBooleanEnv(env.ADMIN_REQUIRE_2FA, productionDefault),
        requirePasskey: parseBooleanEnv(env.ADMIN_REQUIRE_PASSKEY, productionDefault),
        requireAllowlist: parseBooleanEnv(env.ADMIN_REQUIRE_ALLOWLIST, productionDefault),
        freshLoginMinutes: parsePositiveIntEnv(env.ADMIN_REQUIRE_FRESH_LOGIN_MINUTES, 30),
    };
};

const adminAccessPolicy = resolveAdminAccessPolicy();
const AUTH_REQUIRE_OTP_FOR_ALL_PROTECTED = parseBooleanEnv(process.env.AUTH_REQUIRE_OTP_FOR_ALL_PROTECTED, false);
const ADMIN_STRICT_ACCESS_ENABLED = adminAccessPolicy.strictAccessEnabled;
const ADMIN_REQUIRE_EMAIL_VERIFIED = adminAccessPolicy.requireEmailVerified;
const ADMIN_REQUIRE_2FA = adminAccessPolicy.requireSecondFactor;
const ADMIN_REQUIRE_PASSKEY = adminAccessPolicy.requirePasskey;
const ADMIN_REQUIRE_ALLOWLIST = adminAccessPolicy.requireAllowlist;
const ADMIN_REQUIRE_FRESH_LOGIN_MINUTES = adminAccessPolicy.freshLoginMinutes;
const SENSITIVE_ACTION_FRESH_LOGIN_MINUTES = parsePositiveIntEnv(process.env.AUTH_SENSITIVE_FRESH_LOGIN_MINUTES, 15);
const DEGRADED_ACTION_FRESH_LOGIN_MINUTES = parsePositiveIntEnv(process.env.AUTH_DEGRADED_FRESH_LOGIN_MINUTES, 5);
const REQUIRE_CRYPTO_DEVICE_FOR_SENSITIVE_ACTIONS = parseBooleanEnv(process.env.AUTH_REQUIRE_CRYPTO_DEVICE_FOR_SENSITIVE_ACTIONS, true);
const AUTH_ADAPTIVE_SECURITY_ENABLED = parseBooleanEnv(process.env.AUTH_ADAPTIVE_SECURITY_ENABLED, true);
const PHONE_FACTOR_PROOF_FRESH_SECONDS = 10 * 60;
const ADMIN_ALLOWLIST_EMAILS = new Set(
    String(process.env.ADMIN_ALLOWLIST_EMAILS || '')
        .split(',')
        .map((email) => normalizeEmail(email))
        .filter(Boolean)
);

const resolvePhishingResistantAdminPolicy = (env = process.env) => {
    const productionDefault = isProductionEnv(env);
    const stateChangeFlag = env.AUTH_REQUIRE_WEBAUTHN_FOR_ADMIN_STATE_CHANGES
        ?? env.AUTH_REQUIRE_WEBAUTHN_STEP_UP_FOR_ADMIN_STATE_CHANGES;

    return {
        requireWebAuthnForAdminLogin: parseBooleanEnv(
            env.AUTH_REQUIRE_WEBAUTHN_FOR_ADMIN_LOGIN,
            productionDefault
        ),
        requireWebAuthnForAdminStateChanges: parseBooleanEnv(
            stateChangeFlag,
            productionDefault
        ),
        requireWebAuthnForAdminSecurityChanges: parseBooleanEnv(
            env.AUTH_REQUIRE_WEBAUTHN_FOR_ADMIN_SECURITY_CHANGES,
            productionDefault
        ),
        adminEnrollmentGraceDays: parsePositiveIntEnv(
            env.AUTH_WEBAUTHN_ADMIN_ENROLLMENT_GRACE_DAYS,
            0
        ),
        adminBreakGlassEnabled: parseBooleanEnv(
            env.AUTH_WEBAUTHN_ADMIN_BREAK_GLASS_ENABLED,
            false
        ),
        requireWebAuthnStepUpForStateChangingAdminActions: parseBooleanEnv(
            stateChangeFlag,
            productionDefault
        ),
    };
};

const phishingResistantAdminPolicy = resolvePhishingResistantAdminPolicy();

const recordLoginFailure = (req, reason, statusCode = 401) => {
    recordAuthSecurityEvent({
        event: 'login_failure',
        outcome: 'failure',
        reason,
        surface: 'auth',
        req,
        meta: { statusCode },
    });
};

const recordStepUpRequired = (req, reason, statusCode = 403) => {
    recordAuthSecurityEvent({
        event: 'step_up_required',
        outcome: 'required',
        reason,
        surface: 'auth',
        req,
        meta: { statusCode },
    });
};

const recordAdminBlock = (req, reason, statusCode = 403) => {
    recordAuthSecurityEvent({
        event: 'admin_access_blocked',
        outcome: 'blocked',
        reason,
        surface: 'admin',
        req,
        meta: { statusCode },
    });
};

const enforceAdminAuthorizationPolicy = async (req, user) => {
    let authSession = req.authSession || null;
    if (getPrivilegedAccessPolicy().jitAccessEnabled) {
        try {
            const activeGrants = await getActiveGrantsForUser(user?._id);
            // Only override the session when the store yields grants so the
            // user-embedded fallback in evaluateAuthorization still applies.
            if (activeGrants.length > 0) {
                authSession = { ...(authSession || {}), privilegedGrants: activeGrants };
            }
        } catch (hydrationError) {
            // Fail-closed posture: with JIT enabled, hydration failure simply
            // means no grants are visible, so approval-required routes deny.
            logger.warn('admin_access.jit_grant_hydration_failed', {
                requestId: req.requestId || '',
                error: hydrationError?.message || 'unknown error',
            });
        }
    }

    const decision = evaluateAuthorization({
        user,
        method: req.method,
        path: req.originalUrl || req.path || req.url || '',
        authSession,
    });
    req.authzDecision = decision;

    if (decision.allowed) {
        if (decision.reason === 'jit_grant_satisfied') {
            logger.info('privileged_action.executed', {
                requestId: req.requestId || '',
                actorUser: String(user?._id || ''),
                path: req.originalUrl,
                grantId: decision.grantId || '',
                permission: decision.permission || '',
            });
        }
        return decision;
    }

    logger.warn('admin_access.blocked_authorization_policy', {
        requestId: req.requestId || '',
        path: req.originalUrl,
        permission: decision.permission,
        reason: decision.reason,
        code: decision.code,
    });
    recordAdminBlock(req, decision.reason || 'authorization_policy_denied', decision.statusCode || 403);
    const error = new AppError(decision.message || 'Admin authorization denied by policy', decision.statusCode || 403);
    error.code = decision.code;
    error.authzDecision = decision;
    throw error;
};
const CSRF_STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const isStateChangingRequest = (req = {}) => (
    CSRF_STATE_CHANGING_METHODS.has(String(req.method || 'GET').trim().toUpperCase())
);

const isDuplicatePhoneError = (error) => (
    Boolean(error?.code === 11000 && (error?.keyPattern?.phone || String(error?.message || '').includes('phone')))
);

const getSuspendedUntilDate = (user) => {
    const raw = user?.moderation?.suspendedUntil;
    if (!raw) return null;
    const parsed = new Date(raw);
    return Number.isFinite(parsed.getTime()) ? parsed : null;
};

const enforceUserAccountAccess = (user) => {
    if (!user) {
        throw new AppError('User profile missing from login database. Please sign in again to recover your account.', 404);
    }

    if (user.softDeleted || user.accountState === 'deleted') {
        throw new AppError('Your account is not active. Contact support for account recovery.', 403);
    }

    // As per new strict chat policy: Suspended users CAN log in to negotiate
    // via Appeals Chat. They are only blocked at the commercial API level
    // using the new requireActiveAccount middleware below.
};

const bootstrapUserRecord = async ({ decodedToken, email, authUid = '', authIdentity = null }) => {
    const safeUid = normalizeUid(authUid || authIdentity?.uid || decodedToken?.uid || '');
    const safeEmail = normalizeEmail(email) || buildInternalAuthEmail(safeUid);
    const identityName = normalizeText(authIdentity?.displayName || authIdentity?.name || '');
    const safeName = normalizeName(identityName || decodedToken?.name, safeEmail);
    const safeAvatar = normalizeAvatarUrl(
        authIdentity?.avatar || authIdentity?.picture || decodedToken?.picture || ''
    );
    const providerIds = resolveProviderIds({
        authUser: authIdentity || {},
        authToken: decodedToken,
    });
    const tokenPhone = normalizePhone(decodedToken?.phone_number || '');
    const safePhone = PHONE_REGEX.test(tokenPhone) ? tokenPhone : '';
    const identityQuery = buildIdentityQuery({ email: safeEmail, authUid: safeUid });

    if (!identityQuery) {
        throw new AppError('Authenticated account is missing identity', 401);
    }

    // SECURITY (BUG-R2-C2-A2-H2): this upsert is keyed on {authUid, email}, so it
    // would MATCH a stale record whose email was released and later re-registered
    // by somebody else. $setOnInsert then no-ops and that record is handed
    // straight to the new holder — the same takeover the resolver now refuses,
    // reached one layer down. Bootstrap only ever runs once the resolver found no
    // selectable candidate, so a foreign-bound record here is exactly the stale
    // email shape. Refuse it rather than mint a second account on the address:
    // silently duplicating the email would also re-open the OTP identity-resolution
    // ambiguity the resolver just closed.
    if (safeUid && safeEmail && !isInternalAuthEmail(safeEmail)) {
        const foreignBound = await User.exists({
            email: safeEmail,
            authUid: { $exists: true, $nin: [safeUid, null, ''] },
        });
        if (foreignBound) {
            throw new AppError(
                'This email is already linked to another sign-in identity. Contact support to re-link it.',
                409
            );
        }
    }

    const buildUpdate = (includePhone) => ({
        $setOnInsert: {
            email: safeEmail,
            ...(safeUid ? { authUid: safeUid } : {}),
            name: safeName,
            ...(safeAvatar ? { avatar: safeAvatar } : {}),
            ...(providerIds.length > 0 ? { providerIds } : {}),
            isVerified: safeUid
                ? Boolean(decodedToken?.email_verified ?? true)
                : Boolean(decodedToken?.email_verified),
            authAssurance: 'none',
            ...(includePhone ? { phone: safePhone } : {}),
        },
    });

    try {
        return await User.findOneAndUpdate(
            identityQuery,
            buildUpdate(true),
            { returnDocument: 'after', upsert: true, setDefaultsOnInsert: true, projection: AUTH_PROJECTION, lean: true }
        );
    } catch (error) {
        if (!isDuplicatePhoneError(error)) throw error;
        return User.findOneAndUpdate(
            identityQuery,
            buildUpdate(false),
            { returnDocument: 'after', upsert: true, setDefaultsOnInsert: true, projection: AUTH_PROJECTION, lean: true }
        );
    }
};


const resolveAuthTimeSeconds = (authToken = null) => {
    const authTime = Number(authToken?.auth_time || 0);
    return Number.isFinite(authTime) && authTime > 0 ? authTime : 0;
};

const resolveOtpAssuranceExpiryMillis = (user = null) => {
    if (!user?.loginOtpAssuranceExpiresAt) return 0;
    const expiresAt = new Date(user.loginOtpAssuranceExpiresAt).getTime();
    return Number.isFinite(expiresAt) ? expiresAt : 0;
};

const hasOtpAssurance = (req) => {
    if (String(req.user?.authAssurance || '').trim() !== 'password+otp') {
        return false;
    }

    const requiredAuthTime = Number(req.user?.authAssuranceAuthTime || 0);
    const currentAuthTime = resolveAuthTimeSeconds(req.authToken);
    const expiresAt = resolveOtpAssuranceExpiryMillis(req.user);
    // auth_time is shared by every token of one sign-in session, so it alone
    // cannot prove THIS session/device performed the ceremony. The window must
    // therefore name the session that completed it, and an unbound window is
    // refused outright: falling back to auth_time alone re-opens the exact hole
    // the binding closes (BUG-R2-C2-A5-H4), because every ceremony path now
    // binds — syncSession when the session is minted, verifyDeviceChallenge
    // when a deferred device challenge completes it.
    const boundSessionId = String(req.user?.otpAssuranceSessionId || '').trim();

    return requiredAuthTime > 0
        && currentAuthTime > 0
        && requiredAuthTime === currentAuthTime
        && expiresAt > Date.now()
        && Boolean(boundSessionId)
        && String(req.authSession?.sessionId || '').trim() === boundSessionId;
};

const enforceOtpAssurance = (req) => {
    if (!hasOtpAssurance(req)) {
        throw new AppError('OTP verification required for this action', 403);
    }
};

const isAdminSecurityContinuationPath = (req = {}) => {
    const method = String(req.method || '').trim().toUpperCase();
    const path = String(req.originalUrl || req.path || '')
        .toLowerCase()
        .split('?', 1)[0]
        .replace(/\/+$/, '');
    if (method === 'GET' && path === '/api/admin/security/status') return true;
    return method === 'POST' && new Set([
        '/api/admin/security/recovery/exchange',
        '/api/admin/security/passkeys/enrollment/options',
        '/api/admin/security/passkeys/enrollment/verify',
        '/api/admin/security/passkeys/challenge/options',
        '/api/admin/security/passkeys/challenge/verify',
    ]).has(path);
};

const isTrustedDeviceBypassPath = (req = {}) => {
    const path = String(req.originalUrl || '').toLowerCase();
    return isAdminSecurityContinuationPath(req)
        || path.startsWith('/api/auth/session')
        || path.startsWith('/api/auth/exchange')
        || path.startsWith('/api/auth/sync')
        || path.startsWith('/api/auth/verify-device')
        || path.startsWith('/api/auth/logout');
};

const isLoginContinuationPath = (req = {}) => {
    const path = String(req.originalUrl || req.path || '').toLowerCase();
    return isAdminSecurityContinuationPath(req)
        || path.startsWith('/api/auth/session')
        || path.startsWith('/api/auth/exchange')
        || path.startsWith('/api/auth/sync')
        || path.startsWith('/api/auth/verify-device')
        || path.startsWith('/api/auth/logout')
        || path.startsWith('/api/auth/mfa/totp/verify-login')
        || path.startsWith('/api/auth/mfa/passkey/login/')
        || path.startsWith('/api/auth/mfa/recovery/verify')
        || path.startsWith('/api/auth/complete-phone-factor-login')
        || path.startsWith('/api/auth/duo/')
        || path.startsWith('/api/auth/enterprise/');
};

const getTrustedDeviceSessionToken = (req = {}) => String(
    req.get?.(TRUSTED_DEVICE_SESSION_HEADER)
    || req.headers?.[TRUSTED_DEVICE_SESSION_HEADER]
    || ''
).trim();

const getTrustedDeviceSessionVerification = (req = {}) => {
    if (req._trustedDeviceSessionVerification) {
        return req._trustedDeviceSessionVerification;
    }

    const { deviceId } = extractTrustedDeviceContext(req);
    const deviceSessionToken = getTrustedDeviceSessionToken(req);

    if (!deviceId || !deviceSessionToken) {
        req._trustedDeviceSessionVerification = { success: false, reason: 'Trusted device verification missing' };
        return req._trustedDeviceSessionVerification;
    }

    req._trustedDeviceSessionVerification = verifyTrustedDeviceSession({
        user: req.user,
        authUid: req.authUid || '',
        authToken: req.authToken || null,
        deviceId,
        deviceSessionToken,
    });
    return req._trustedDeviceSessionVerification;
};

const getRequestTrustedDeviceRegistration = (req = {}) => {
    const { deviceId } = extractTrustedDeviceContext(req);
    return getTrustedDeviceRegistration(req.user, deviceId);
};

const isAdminQualifiedWebAuthnRegistration = (user = {}, registration = null) => {
    if (!registration) return false;
    const method = String(
        registration.method
        || (registration.webauthnCredentialIdBase64Url ? 'webauthn' : '')
    ).trim().toLowerCase();
    if (method !== 'webauthn') return false;
    if (!hasObservedWebAuthnUserVerification(registration)) return false;
    if (!isAdminSubject(user)) return true;
    // Admin state changes must be backed by an active credential explicitly
    // enrolled for the admin scope. A recognition-grade or revoked device can
    // still be a login convenience, but it is not admin assurance.
    return isVerifiedAdminPasskeyDevice(registration);
};

const hasVerifiedAdminPasskeyCredential = (user = {}) => (
    Array.isArray(user?.trustedDevices)
    && user.trustedDevices.some((device) => isVerifiedAdminPasskeyDevice(device))
);

const hasActiveWebAuthnSessionStepUp = (req = {}) => {
    const stepUpUntilMs = req.authSession?.webAuthnStepUpUntil
        ? new Date(req.authSession.webAuthnStepUpUntil).getTime()
        : 0;
    return Number.isFinite(stepUpUntilMs) && stepUpUntilMs > Date.now();
};

const hasTrustedDeviceSecondFactor = (req = {}) => {
    if (!shouldRequireTrustedDevice({ user: req.user })) {
        return false;
    }

    if (!getTrustedDeviceSessionVerification(req).success) {
        return false;
    }

    return isAdminQualifiedWebAuthnRegistration(
        req.user,
        getRequestTrustedDeviceRegistration(req)
    );
};

const hasSessionSecondFactor = (req = {}) => {
    const sessionAmr = Array.isArray(req.authSession?.amr)
        ? req.authSession.amr.map((entry) => String(entry || '').trim().toLowerCase())
        : [];

    return isDesktopHandoffAdminMfaSatisfied(req.authSession)
        || sessionAmr.some((entry) => (
        entry === 'firebase_mfa'
        || entry === 'webauthn'
    ));
};

const getTokenAmr = (req = {}) => (
    Array.isArray(req.authToken?.amr)
        ? req.authToken.amr.map((entry) => String(entry || '').trim().toLowerCase()).filter(Boolean)
        : []
);

const hasTokenAmr = (req = {}, acceptedValues = []) => {
    const accepted = new Set(acceptedValues
        .map((entry) => String(entry || '').trim().toLowerCase())
        .filter(Boolean));
    return accepted.size > 0 && getTokenAmr(req).some((entry) => accepted.has(entry));
};

const hasTokenSecondFactor = (req = {}) => hasTokenAmr(req, [
    'firebase_mfa',
    'mfa',
    'otp',
    'totp',
    'sms',
    'webauthn',
    'passkey',
]);

const hasSessionPasskeyAmr = (req = {}) => {
    const sessionAmr = Array.isArray(req.authSession?.amr)
        ? req.authSession.amr.map((entry) => String(entry || '').trim().toLowerCase())
        : [];

    return sessionAmr.some((entry) => entry === 'webauthn' || entry === 'passkey');
};

const hasSessionTrustedDeviceBinding = (req = {}) => {
    const requestDeviceId = String(extractTrustedDeviceContext(req)?.deviceId || '').trim();
    const sessionDeviceId = String(req.authSession?.deviceId || '').trim();

    if (!requestDeviceId || !sessionDeviceId || requestDeviceId !== sessionDeviceId) {
        return false;
    }

    return getTrustedDeviceSessionVerification(req).success;
};

const hasActiveSessionStepUp = (req = {}) => {
    const stepUpUntilMs = req.authSession?.stepUpUntil
        ? new Date(req.authSession.stepUpUntil).getTime()
        : 0;
    if (!Number.isFinite(stepUpUntilMs) || stepUpUntilMs <= Date.now()) {
        return false;
    }

    const sessionAal = String(req.authSession?.aal || '').trim().toLowerCase();
    const sessionDeviceMethod = String(req.authSession?.deviceMethod || '').trim().toLowerCase();
    return sessionAal === 'aal2'
        || sessionDeviceMethod === 'webauthn'
        || hasSessionSecondFactor(req);
};

const enforceTrustedDevice = (req) => {
    if (!shouldRequireTrustedDevice({ user: req.user }) || isTrustedDeviceBypassPath(req)) {
        return;
    }

    const verification = getTrustedDeviceSessionVerification(req);

    if (!verification.success) {
        recordStepUpRequired(req, verification.reason || 'trusted_device_required');
        throw new AppError('Trusted device verification required for this account', 403);
    }
};

const enforceCompletedLoginMfa = (req = {}) => {
    if (isLoginContinuationPath(req)) return;

    const tokenAmr = getTokenAmr(req);
    const firebaseSecondFactor = String(
        req.authToken?.firebase?.sign_in_second_factor || ''
    ).trim();
    const sessionAmr = Array.isArray(req.authSession?.amr)
        ? req.authSession.amr
        : [];
    const policy = evaluateLogin({
        user: req.user,
        context: {
            session: {
                ...(req.authSession || {}),
                amr: Array.from(new Set([
                    ...sessionAmr,
                    ...tokenAmr,
                    ...(firebaseSecondFactor ? ['firebase_mfa'] : []),
                ])),
            },
            deviceId: extractTrustedDeviceContext(req)?.deviceId || '',
        },
    });

    if (!policy.mfaRequired) return;

    recordStepUpRequired(req, 'login_mfa_required');
    const error = new AppError('Complete the required multi-factor sign-in before accessing this resource.', 403);
    error.code = 'MFA_LOGIN_REQUIRED';
    error.mfaRequired = true;
    error.allowedMethods = policy.allowedMethods;
    throw error;
};

const normalizePath = (value) => String(value || '').trim().toLowerCase();

const resolveExactRequestPath = (req = {}) => {
    const normalized = normalizePath(req.originalUrl || req.path || '').split('?', 1)[0];
    if (!normalized || normalized === '/') return normalized || '/';
    return normalized.replace(/\/+$/, '');
};

const isDesktopHandoffContinuationPath = (req = {}) => {
    const method = String(req.method || '').trim().toUpperCase();
    const path = resolveExactRequestPath(req);
    return method === 'POST' && (
        path === '/api/auth/sync'
        || path === '/api/auth/verify-device'
        || path === '/api/auth/logout'
    );
};

const isDesktopHandoffSyncContinuationPath = (req = {}) => (
    String(req.method || '').trim().toUpperCase() === 'POST'
    && resolveExactRequestPath(req) === '/api/auth/sync'
);

const enforceValidDesktopHandoffAssuranceClaims = (req = {}) => {
    const requestId = String(req.authToken?.desktop_request_id || '').trim();
    const grantId = String(req.authToken?.desktop_handoff_grant_id || '').trim();
    const grantExpiresAtSeconds = Number(req.authToken?.desktop_handoff_grant_exp || 0);
    if (
        !DESKTOP_HANDOFF_REQUEST_ID_REGEX.test(requestId)
        || !DESKTOP_HANDOFF_GRANT_ID_REGEX.test(grantId)
        || !Number.isFinite(grantExpiresAtSeconds)
        || grantExpiresAtSeconds <= Math.floor(Date.now() / 1000)
    ) {
        const error = new AppError('Desktop handoff assurance claims are invalid or expired.', 401);
        error.code = 'DESKTOP_HANDOFF_ASSURANCE_CLAIMS_INVALID';
        throw error;
    }
};

const isDesktopHandoffTargetSession = (req = {}) => {
    const session = req.authSession || null;
    const sessionAmr = Array.isArray(session?.amr)
        ? session.amr.map((entry) => String(entry || '').trim().toLowerCase())
        : [];
    const sessionDeviceMethod = String(session?.deviceMethod || '').trim().toLowerCase();

    return Boolean(
        session?.sessionId
        && sessionAmr.includes('desktop_handoff')
        && sessionDeviceMethod === 'browser_key'
    );
};

const hasDesktopHandoffTargetSessionBinding = (req = {}) => {
    const requestDeviceId = String(extractTrustedDeviceContext(req)?.deviceId || '').trim();
    const sessionDeviceId = String(req.authSession?.deviceId || '').trim();
    return Boolean(
        isDesktopHandoffTargetSession(req)
        && requestDeviceId
        && requestDeviceId === sessionDeviceId
    );
};

const hasCompletedDesktopHandoffTargetProof = (req = {}) => (
    hasDesktopHandoffTargetSessionBinding(req)
    && getTrustedDeviceSessionVerification(req).success
);

const isDesktopHandoffDeviceRecoveryPath = (req = {}) => {
    const method = String(req.method || '').trim().toUpperCase();
    const path = resolveExactRequestPath(req);
    return (method === 'GET' && path === '/api/auth/session')
        || (method === 'POST' && path === '/api/auth/verify-device')
        || (method === 'POST' && path === '/api/auth/logout');
};

const enforceDesktopHandoffTokenQuarantine = (req = {}) => {
    const handoffToken = req.authToken?.desktop_handoff === true;
    const handoffSession = isDesktopHandoffTargetSession(req);
    const handoffSessionBinding = hasDesktopHandoffTargetSessionBinding(req);
    if (!handoffToken && !handoffSession) return;
    if (hasCompletedDesktopHandoffTargetProof(req)) return;

    const path = resolveExactRequestPath(req);
    const logoutOnly = String(req.method || '').trim().toUpperCase() === 'POST'
        && path === '/api/auth/logout';
    if (logoutOnly) return;
    if (handoffSession) {
        if (handoffToken && isDesktopHandoffSyncContinuationPath(req)) {
            enforceValidDesktopHandoffAssuranceClaims(req);
            return;
        }
        if (handoffSessionBinding && isDesktopHandoffDeviceRecoveryPath(req)) return;

        const error = new AppError('Aura Desktop must reprove this device before accessing protected resources.', 401);
        error.code = 'DESKTOP_HANDOFF_DEVICE_REPROOF_REQUIRED';
        throw error;
    }

    enforceValidDesktopHandoffAssuranceClaims(req);

    if (isDesktopHandoffContinuationPath(req)) return;

    const error = new AppError('Complete Aura Desktop target-device proof before accessing this resource.', 403);
    error.code = 'DESKTOP_HANDOFF_TARGET_PROOF_REQUIRED';
    throw error;
};

const hasBearerAuthorizationHeader = (req = {}) => String(req.headers?.authorization || '').startsWith('Bearer ');

const shouldBypassCookieSessionCsrf = (req = {}) => {
    const path = normalizePath(req.originalUrl || req.path || '');
    return path.startsWith('/api/auth/');
};

const resolveRequestSensitivity = (req = {}) => {
    const method = String(req.method || 'GET').trim().toUpperCase();
    const path = normalizePath(req.originalUrl || req.path || '');

    if (!path || path.startsWith('/health')) return 'bypass';
    if (path.startsWith('/api/auth/')) return 'bypass';
    if (isAdminSecurityContinuationPath(req)) return 'bypass';
    if (path.startsWith('/api/admin/')) return 'privileged';
    if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return 'standard';
    if (path.startsWith('/api/payments/')) return 'sensitive';
    if (path.startsWith('/api/orders/')) return 'sensitive';
    if (path.startsWith('/api/listings/')) return 'sensitive';
    if (path.startsWith('/api/uploads/')) return 'sensitive';
    if (path.startsWith('/api/support/') && path.includes('/video/')) return 'sensitive';
    return 'standard';
};

const resolveRuntimeRiskStateForPosture = (req = {}) => {
    const riskState = String(
        req.authSession?.riskState
        || (isAdminSubject(req.user) ? 'privileged' : req.user?.isSeller ? 'heightened' : 'standard')
    ).trim().toLowerCase() || 'standard';

    if (riskState.startsWith('login_risk_') && !getLoginRuntimeEnforcementPolicy().riskEngineEnforced) {
        return 'standard';
    }

    return riskState;
};

const resolveTrustedDeviceMethod = (req = {}) => {
    const sessionMethod = String(req.authSession?.deviceMethod || '').trim().toLowerCase();
    if (sessionMethod === 'webauthn' || sessionMethod === 'browser_key') {
        return sessionMethod;
    }

    const candidateDeviceId = String(
        extractTrustedDeviceContext(req)?.deviceId
        || req.authSession?.deviceId
        || ''
    ).trim();

    if (!candidateDeviceId || !Array.isArray(req.user?.trustedDevices)) {
        return '';
    }

    const registration = req.user.trustedDevices.find((entry) => String(entry?.deviceId || '').trim() === candidateDeviceId);
    const registrationMethod = String(
        registration?.method
        || (registration?.webauthnCredentialIdBase64Url ? 'webauthn' : '')
    ).trim().toLowerCase();

    if (registrationMethod === 'webauthn' || registrationMethod === 'browser_key') {
        return registrationMethod;
    }

    return '';
};

const hasCryptographicTrustedDeviceBinding = (req = {}) => {
    const method = resolveTrustedDeviceMethod(req);
    if (method !== 'webauthn' && method !== 'browser_key') {
        return false;
    }

    return hasSessionTrustedDeviceBinding(req) || getTrustedDeviceSessionVerification(req).success;
};

const hasActivePasskeySessionStepUp = (req = {}) => {
    if (!hasActiveSessionStepUp(req) || !hasActiveWebAuthnSessionStepUp(req)) {
        return false;
    }

    const sessionDeviceMethod = String(req.authSession?.deviceMethod || '').trim().toLowerCase();
    if (sessionDeviceMethod === 'webauthn') {
        return hasSessionTrustedDeviceBinding(req)
            && isAdminQualifiedWebAuthnRegistration(
                req.user,
                getRequestTrustedDeviceRegistration(req)
            );
    }

    if (!hasSessionPasskeyAmr(req)) return false;
    return isAdminSubject(req.user)
        ? hasVerifiedAdminPasskeyCredential(req.user)
        : true;
};

const hasPasskeySecondFactor = (req = {}) => {
    if (isDesktopHandoffAdminMfaSatisfied(req.authSession)) {
        return true;
    }

    const firebaseSecondFactor = String(req.authToken?.firebase?.sign_in_second_factor || '')
        .trim()
        .toLowerCase();
    if (firebaseSecondFactor === 'webauthn' || firebaseSecondFactor === 'passkey') {
        return true;
    }

    if (hasTokenAmr(req, ['webauthn', 'passkey'])) {
        return true;
    }

    if (hasActivePasskeySessionStepUp(req)) {
        return true;
    }

    return resolveTrustedDeviceMethod(req) === 'webauthn'
        && getTrustedDeviceSessionVerification(req).success
        && isAdminQualifiedWebAuthnRegistration(
            req.user,
            getRequestTrustedDeviceRegistration(req)
        );
};

const hasFreshWebAuthnSessionStepUp = (req = {}) => {
    // A generic step-up (OTP, TOTP, recovery code) must never satisfy an
    // admin WebAuthn requirement. The WebAuthn-specific expiry is set only by
    // a passkey ceremony and is the authoritative signal here.
    if (!hasActiveSessionStepUp(req) || !hasActiveWebAuthnSessionStepUp(req)) {
        return false;
    }

    const sessionDeviceMethod = String(req.authSession?.deviceMethod || '').trim().toLowerCase();
    if (sessionDeviceMethod === 'webauthn') {
        return hasSessionTrustedDeviceBinding(req)
            && isAdminQualifiedWebAuthnRegistration(
                req.user,
                getRequestTrustedDeviceRegistration(req)
            );
    }

    const sessionAmr = Array.isArray(req.authSession?.amr)
        ? req.authSession.amr.map((entry) => String(entry || '').trim().toLowerCase())
        : [];
    if (!sessionAmr.some((entry) => entry === 'webauthn' || entry === 'passkey')) {
        return false;
    }
    return isAdminSubject(req.user)
        ? hasVerifiedAdminPasskeyCredential(req.user)
        : true;
};

const buildAdminStepUpError = ({ message, code }) => {
    const error = new AppError(message, 403);
    error.code = code;
    error.feature = 'admin_webauthn_step_up';
    return error;
};

const recordSensitiveActionPolicyForRequest = (req = {}, options = {}) => {
    const decision = evaluateSensitiveActionRequest(req, options);
    req.sensitiveActionDecision = decision;
    recordSensitiveActionDecision({ req, decision });
    return decision;
};

const buildAdminStepUpErrorFromDecision = (decision = {}) => {
    if (decision.reason === 'webauthn_registration_required') {
        return buildAdminStepUpError({
            code: 'ADMIN_WEBAUTHN_REGISTRATION_REQUIRED',
            message: 'Admin state changes require a registered WebAuthn credential.',
        });
    }

    if (decision.reason === 'webauthn_step_up_required') {
        return buildAdminStepUpError({
            code: 'ADMIN_WEBAUTHN_STEP_UP_REQUIRED',
            message: 'Admin state changes require fresh WebAuthn step-up verification.',
        });
    }

    if (decision.reason === 'webauthn_recent_auth_required') {
        return buildAdminStepUpError({
            code: 'ADMIN_WEBAUTHN_RECENT_AUTH_REQUIRED',
            message: 'Admin state changes require recent re-authentication.',
        });
    }

    return buildAdminStepUpError({
        code: 'ADMIN_ASSURANCE_REQUIRED',
        message: 'Additional admin assurance is required for this action.',
    });
};

const enforceAdminWebAuthnStepUpForStateChange = (req = {}) => {
    if (!phishingResistantAdminPolicy.requireWebAuthnStepUpForStateChangingAdminActions
        || !isStateChangingRequest(req)) {
        return;
    }

    const actorEmail = normalizeEmail(req.user?.email || req.authToken?.email || '');
    const decision = recordSensitiveActionPolicyForRequest(req, {
        context: {
            recentAuth: true,
            webAuthnStepUpFresh: hasFreshWebAuthnSessionStepUp(req),
            freshWebAuthnStepUp: hasFreshWebAuthnSessionStepUp(req),
            stepUpUntil: req.authSession?.stepUpUntil,
            amr: req.authSession?.amr || req.authToken?.amr || [],
        },
    });

    if (!decision.allowed) {
        const missingRegistered = decision.reason === 'webauthn_registration_required';
        logger.warn(missingRegistered
            ? 'admin_access.blocked_missing_registered_webauthn'
            : 'admin_access.blocked_missing_fresh_webauthn_step_up', {
            requestId: req.requestId || '',
            email: actorEmail,
            path: req.originalUrl,
            reason: decision.reason,
        });
        recordAdminBlock(req, decision.reason);
        throw buildAdminStepUpErrorFromDecision(decision);
    }
};

const resolveAuthAgeSeconds = (req = {}) => {
    const sessionAuthTime = Number(req.authSession?.authTimeSeconds || 0);
    if (Number.isFinite(sessionAuthTime) && sessionAuthTime > 0) {
        return Math.max(Math.floor(Date.now() / 1000) - sessionAuthTime, 0);
    }

    const tokenAuthTime = resolveAuthTimeSeconds(req.authToken);
    return tokenAuthTime > 0
        ? Math.max(Math.floor(Date.now() / 1000) - tokenAuthTime, 0)
        : Number.POSITIVE_INFINITY;
};

const buildRequestPosture = (req = {}, options = {}) => {
    const freshnessMinutes = parsePositiveIntEnv(
        options?.freshnessMinutes,
        SENSITIVE_ACTION_FRESH_LOGIN_MINUTES
    );
    const authAgeSeconds = resolveAuthAgeSeconds(req);
    const trustedDeviceSessionVerified = getTrustedDeviceSessionVerification(req).success;
    const deviceBound = hasSessionTrustedDeviceBinding(req) || trustedDeviceSessionVerified;
    const cryptoBound = hasCryptographicTrustedDeviceBinding(req);
    const freshByAuthAge = Number.isFinite(authAgeSeconds) && authAgeSeconds <= (freshnessMinutes * 60);
    const freshByStepUp = hasActiveSessionStepUp(req);
    const riskState = resolveRuntimeRiskStateForPosture(req);
    const trustedDeviceRequired = shouldRequireTrustedDevice({ user: req.user });
    const elevatedAssurance = Boolean(
        hasOtpAssurance(req)
        || hasSessionSecondFactor(req)
        || hasTokenSecondFactor(req)
        || req.authToken?.firebase?.sign_in_second_factor
        || (String(req.authSession?.aal || '').trim().toLowerCase() === 'aal2')
    );

    return {
        sensitivity: options?.sensitivity || resolveRequestSensitivity(req),
        fresh: freshByAuthAge || freshByStepUp,
        authAgeSeconds,
        authFreshnessWindowSeconds: freshnessMinutes * 60,
        stepUpFresh: freshByStepUp,
        deviceBound,
        cryptoBound,
        trustedDeviceRequired,
        cryptoTrustedDeviceRequired: Boolean(trustedDeviceRequired && REQUIRE_CRYPTO_DEVICE_FOR_SENSITIVE_ACTIONS),
        riskState,
        riskHigh: riskState !== 'standard',
        elevatedAssurance,
        continuousAccess: Boolean(
            (freshByAuthAge || freshByStepUp)
            && (!trustedDeviceRequired || deviceBound)
            && (riskState === 'standard' || elevatedAssurance)
        ),
    };
};

const getAdaptiveSecuritySignalForRequest = async (req = {}) => {
    if (req._adaptiveSecuritySignal) {
        return req._adaptiveSecuritySignal;
    }

    req._adaptiveSecuritySignal = AUTH_ADAPTIVE_SECURITY_ENABLED
        ? await getCachedAdaptiveSecuritySignal()
        : {
            status: 'ok',
            mode: 'standard',
            degradedSignals: [],
            restrictSensitiveActions: false,
            requireStepUpForSensitiveActions: false,
            evaluatedAt: new Date().toISOString(),
            cacheState: 'disabled',
        };

    return req._adaptiveSecuritySignal;
};

const enforceContinuousAccessPosture = async (req) => {
    const sensitivity = resolveRequestSensitivity(req);
    if (sensitivity === 'bypass' || sensitivity === 'standard') {
        req.authzPosture = buildRequestPosture(req, { sensitivity });
        return;
    }

    const adaptiveSignal = await getAdaptiveSecuritySignalForRequest(req);
    const freshnessMinutes = adaptiveSignal.requireStepUpForSensitiveActions
        ? DEGRADED_ACTION_FRESH_LOGIN_MINUTES
        : SENSITIVE_ACTION_FRESH_LOGIN_MINUTES;
    const posture = buildRequestPosture(req, { sensitivity, freshnessMinutes });
    req.authzPosture = {
        ...posture,
        adaptiveSecurity: adaptiveSignal,
    };

    if (adaptiveSignal.restrictSensitiveActions) {
        logger.warn('auth.posture.blocked_system_restricted', {
            requestId: req.requestId || '',
            path: req.originalUrl,
            sensitivity,
            degradedSignals: adaptiveSignal.degradedSignals,
        });
        recordStepUpRequired(req, 'adaptive_security_unavailable', 503);
        throw new AppError('Sensitive actions are temporarily restricted while platform dependencies recover.', 503);
    }

    if (!posture.fresh) {
        recordStepUpRequired(req, 'fresh_login_required', 401);
        throw new AppError(`Recent re-authentication required within ${freshnessMinutes} minutes for this action.`, 401);
    }

    if (posture.trustedDeviceRequired && !posture.deviceBound) {
        recordStepUpRequired(req, 'trusted_device_required');
        throw new AppError('Trusted device verification required for this action.', 403);
    }

    if (posture.cryptoTrustedDeviceRequired && !posture.cryptoBound) {
        recordStepUpRequired(req, 'crypto_trusted_device_required');
        throw new AppError('A cryptographically verified trusted device is required for this action.', 403);
    }

    if (posture.riskHigh && !posture.elevatedAssurance) {
        recordStepUpRequired(req, 'stronger_session_required');
        throw new AppError('A stronger verified session is required for this action.', 403);
    }

    if (adaptiveSignal.requireStepUpForSensitiveActions && !posture.elevatedAssurance) {
        recordStepUpRequired(req, 'degraded_step_up_required');
        throw new AppError('Sensitive actions require step-up verification while the system is degraded.', 403);
    }
};

const buildSyntheticAuthTokenFromSession = (session = {}) => {
    const providerIds = Array.isArray(session?.providerIds)
        ? session.providerIds.map((providerId) => String(providerId || '').trim()).filter(Boolean)
        : [];
    const primaryProviderId = providerIds[0] || '';
    const signInSecondFactor = hasSessionSecondFactor({ authSession: session })
        ? (String(session?.deviceMethod || '').trim() || 'trusted_device')
        : '';

    return markSessionDerivedAuth({
        uid: String(session?.firebaseUid || '').trim(),
        email: String(session?.email || '').trim(),
        email_verified: Boolean(session?.emailVerified),
        name: String(session?.displayName || '').trim(),
        phone_number: String(session?.phoneNumber || '').trim(),
        auth_time: Number(session?.authTimeSeconds || 0) || 0,
        iat: Number(session?.issuedAtSeconds || 0) || 0,
        exp: Number(session?.firebaseExpiresAtSeconds || 0) || 0,
        firebase: {
            sign_in_provider: primaryProviderId,
            ...(signInSecondFactor ? { sign_in_second_factor: signInSecondFactor } : {}),
        },
    });
};

const buildSyntheticAuthIdentityFromSession = (session = {}) => markSessionDerivedAuth({
    uid: String(session?.firebaseUid || '').trim(),
    email: String(session?.email || '').trim(),
    displayName: String(session?.displayName || '').trim(),
    phoneNumber: String(session?.phoneNumber || '').trim(),
    emailVerified: Boolean(session?.emailVerified),
    providerIds: Array.isArray(session?.providerIds)
        ? session.providerIds.map((providerId) => String(providerId || '').trim()).filter(Boolean)
        : [],
});

const getTokenIssuedMs = (token = {}) => {
    const candidates = [
        Number(token?.auth_time || 0) * 1000,
        Number(token?.iat || 0) * 1000,
    ];
    return candidates.find((value) => Number.isFinite(value) && value > 0) || 0;
};

const getUserAuthTokensRevokedAfterMs = (user = {}) => {
    const revokedAfterMs = new Date(user?.authTokensRevokedAfter || 0).getTime();
    return Number.isFinite(revokedAfterMs) && revokedAfterMs > 0 ? revokedAfterMs : 0;
};

const enforceUserScopedTokenRevocation = async (req = {}, token = {}, user = {}) => {
    const cacheRevokedAfterMs = await getCachedAuthTokensRevokedAfterMs(token?.uid || user?.authUid || '');
    const revokedAfterMs = Math.max(getUserAuthTokensRevokedAfterMs(user), cacheRevokedAfterMs);
    if (!revokedAfterMs) return;

    const issuedMs = getTokenIssuedMs(token);
    if (issuedMs && issuedMs > revokedAfterMs) return;

    logger.warn('auth.user_session_revocation_rejected_token', {
        requestId: req.requestId || '',
        uid: String(token?.uid || user?.authUid || ''),
        userId: String(user?._id || ''),
        revokedAfter: new Date(revokedAfterMs).toISOString(),
    });
    recordLoginFailure(req, 'user_session_revoked');
    throw new AppError('Not authorized, session revoked', 401);
};

const enforceGlobalSessionRevocationForToken = async (req = {}, token = {}) => {
    const revokedAfterMs = await getGlobalSessionRevokedAfter();
    if (!revokedAfterMs) return;
    const issuedMs = getTokenIssuedMs(token);
    if (issuedMs && issuedMs > revokedAfterMs) return;

    logger.warn('auth.global_session_revocation_rejected_token', {
        requestId: req.requestId || '',
        uid: String(token?.uid || ''),
        revokedAfter: new Date(revokedAfterMs).toISOString(),
    });
    recordLoginFailure(req, 'global_session_revoked');
    throw new AppError('Not authorized, session revoked', 401);
};

const scheduleBrowserSessionTouch = (req, res, session) => {
    if (!session?.sessionId || req._browserSessionTouchScheduled || typeof res?.once !== 'function') {
        return;
    }

    if (String(req.headers?.['sec-fetch-site'] || '').trim().toLowerCase() === 'cross-site') {
        return;
    }

    req._browserSessionTouchScheduled = true;
    res.once('finish', () => {
        if (Number(res.statusCode || 200) >= 400) {
            return;
        }

        // A route may refresh or rotate the browser session after authentication.
        // Never persist the stale snapshot captured by the middleware, and never
        // recreate a session that the route has replaced or revoked.
        const latestSession = req.authSession;
        if (
            !latestSession?.sessionId
            || latestSession.sessionId !== session.sessionId
        ) {
            return;
        }

        touchBrowserSession(latestSession)
            .then((touchedSession) => {
                if (
                    touchedSession?.sessionId
                    && req.authSession?.sessionId === touchedSession.sessionId
                ) {
                    req.authSession = touchedSession;
                }
            })
            .catch((error) => {
                logger.warn('auth.session_touch_failed', {
                    sessionId: latestSession.sessionId,
                    error: error?.message || 'unknown',
                });
            });
    });
};

const authenticateWithBrowserSession = async (req, res) => {
    const sessionId = resolveSessionIdFromRequest(req);
    if (!sessionId) {
        return false;
    }

    const session = await getBrowserSessionFromRequest(req);
    if (!session?.sessionId) {
        recordLoginFailure(req, 'session_expired');
        throw new AppError('Not authorized, session expired', 401);
    }

    // Verify DPoP proof if session is bound or globally required
    if (session.dpopJwk || process.env.AUTH_DPOP_REQUIRED === 'true') {
        const verification = await verifyDpopProof(req, session.dpopJwk);
        if (!verification.success) {
            recordLoginFailure(req, 'dpop_verification_failed');
            throw new AppError(`Not authorized, DPoP validation failed: ${verification.reason}`, 401);
        }
    }

    let user = await getCachedUserForBrowserSession(session);
    if (!user) {
        user = await User.findById(session.userId, AUTH_PROJECTION).lean();
        if (user) {
            await setCachedUserForBrowserSession(session, user);
        }
    }
    if (!user) {
        await revokeBrowserSession(session.sessionId);
        recordLoginFailure(req, 'session_user_not_found');
        throw new AppError('Not authorized, session expired', 401);
    }

    enforceUserAccountAccess(user);

    const syntheticAuthToken = buildSyntheticAuthTokenFromSession(session);
    await enforceUserScopedTokenRevocation(req, syntheticAuthToken, user);

    req.authSession = session;
    req.authUid = String(req.authSession?.firebaseUid || '').trim();
    req.authToken = syntheticAuthToken;
    req.authIdentity = buildSyntheticAuthIdentityFromSession(req.authSession);
    req.user = user;
    scheduleBrowserSessionTouch(req, res, session);

    return true;
};

const attachMatchingBrowserSessionContext = async (req, res, user = null) => {
    if (!hasBearerAuthorizationHeader(req)) {
        return;
    }

    const sessionId = resolveSessionIdFromRequest(req);
    if (!sessionId) {
        return;
    }

    let session = null;
    try {
        session = await getBrowserSessionFromRequest(req);
    } catch (error) {
        logger.warn('auth.session_context_read_failed', {
            requestId: req.requestId || '',
            error: error?.message || 'unknown',
        });
        return;
    }

    if (!session?.sessionId) {
        return;
    }

    const requestUid = normalizeUid(req.authUid || '');
    const sessionUid = normalizeUid(session.firebaseUid || session.authUid || '');
    const requestUserId = String(user?._id || '').trim();
    const sessionUserId = String(session.userId || '').trim();
    const sameUser = Boolean(
        (!requestUid || !sessionUid || requestUid === sessionUid)
        && (!requestUserId || !sessionUserId || requestUserId === sessionUserId)
    );

    if (!sameUser) {
        logger.warn('auth.session_context_ignored_mismatch', {
            requestId: req.requestId || '',
            sessionId: session.sessionId,
        });
        return;
    }

    if (session.dpopJwk || process.env.AUTH_DPOP_REQUIRED === 'true') {
        const verification = await verifyDpopProof(req, session.dpopJwk);
        if (!verification.success) {
            logger.warn('auth.session_context_dpop_failed', {
                requestId: req.requestId || '',
                sessionId: session.sessionId,
                reason: verification.reason || 'invalid',
            });
            return;
        }
    }

    req.authSession = session;
    scheduleBrowserSessionTouch(req, res, session);
};

const enforceCookieSessionCsrf = async (req, res) => {
    const method = String(req.method || 'GET').trim().toUpperCase();
    if (!CSRF_STATE_CHANGING_METHODS.has(method)) {
        return;
    }
    if (!req.authSession?.sessionId || hasBearerAuthorizationHeader(req)) {
        return;
    }
    if (shouldBypassCookieSessionCsrf(req)) {
        return;
    }

    await new Promise((resolve, reject) => {
        csrfTokenValidator(req, res, (error) => {
            if (error) {
                reject(error);
                return;
            }
            resolve();
        });
    });
};

const finalizeProtectedRequest = async (req, res, next) => {
    enforceDesktopHandoffTokenQuarantine(req);
    const { deviceId } = extractTrustedDeviceContext(req);
    await shadowCompareTrustedDeviceRequest({
        user: req.user,
        deviceId,
        req,
    });
    if (AUTH_REQUIRE_OTP_FOR_ALL_PROTECTED) {
        enforceOtpAssurance(req);
    }
    enforceTrustedDevice(req);
    enforceCompletedLoginMfa(req);
    await enforceContinuousAccessPosture(req);
    await enforceCookieSessionCsrf(req, res);
    if (isRequestExecutionClosed(req, res)) {
        return undefined;
    }
    return next();
};

const protect = asyncHandler(async (req, res, next) => {
    let token;
    const hasBearerAuthorization = Boolean(req.headers.authorization?.startsWith('Bearer '));

    if (hasBearerAuthorization) {
        const supersededSessionId = resolveSessionIdFromRequest(req);
        if (supersededSessionId) {
            req.supersededAuthSessionId = supersededSessionId;
        }
    }

    if (!hasBearerAuthorization) {
        try {
            const authenticatedWithSession = await authenticateWithBrowserSession(req, res);
            if (authenticatedWithSession) {
                return finalizeProtectedRequest(req, res, next);
            }
        } catch (error) {
            if (error instanceof AppError) {
                throw error;
            }
            logger.error('auth.session_verify_failed', { error: error?.message || 'unknown' });
            recordLoginFailure(req, 'session_failed');
            throw new AppError('Not authorized, session failed', 401);
        }
    } else {
        // Fresh Firebase proof must win over any stale browser cookie during
        // auth bootstrap, session exchange, and phone-factor completion.
        req.authSession = null;
    }

    if (req.headers.authorization?.startsWith('Bearer')) {
        try {
            token = req.headers.authorization.split(' ')[1];

            // ── Step 1: Verify Firebase token ──────────────────────
            const verifiedAccess = await getAuthAdapter().verifyAccessToken(token);
            const decodedToken = verifiedAccess.authToken;
            await enforceGlobalSessionRevocationForToken(req, decodedToken);
            const uid = normalizeUid(verifiedAccess.authUid || decodedToken?.uid || '');
            const exp = Number(decodedToken?.exp || 0);
            const authProvider = verifiedAccess.provider || 'legacy';
            const resolvedIdentity = verifiedAccess.identity || await resolveDecodedTokenIdentity(decodedToken);
            const identityUid = normalizeUid(resolvedIdentity.uid || uid);
            const resolvedProviderIds = Array.isArray(resolvedIdentity.providerIds) && resolvedIdentity.providerIds.length > 0
                ? resolvedIdentity.providerIds
                : [authProvider].filter(Boolean);
            const resolvedAvatar = normalizeAvatarUrl(resolvedIdentity.avatar || resolvedIdentity.picture || '');
            req.authUid = uid;
            req.authProvider = authProvider;
            req.authToken = {
                ...decodedToken,
                email: resolvedIdentity.email,
                name: resolvedIdentity.name,
                phone_number: resolvedIdentity.phone,
                email_verified: resolvedIdentity.emailVerified,
                ...(resolvedAvatar ? { picture: resolvedAvatar } : {}),
            };
            req.authIdentity = {
                uid: identityUid || uid,
                email: resolvedIdentity.email,
                displayName: resolvedIdentity.name,
                phoneNumber: resolvedIdentity.phone,
                emailVerified: resolvedIdentity.emailVerified,
                avatar: resolvedAvatar,
                providerIds: resolvedProviderIds,
            };
            const identityEmail = normalizeEmail(resolvedIdentity.email);
            const verifiedEmail = resolvedIdentity.emailVerified === true ? identityEmail : '';
            const accountEmail = verifiedEmail || buildInternalAuthEmail(uid);
            if (!accountEmail && !uid) {
                throw new AppError('Authenticated account is missing identity', 401);
            }

                        // ── Step 2: Check Redis cache first ─────────────────────────────────────
            const cachedUser = await getCachedUser(uid);
            if (cachedUser) {
                const cachedEmail = normalizeEmail(cachedUser.email || '');
                const cacheMatchesResolvedIdentity = verifiedEmail
                    ? cachedEmail === verifiedEmail
                    : normalizeUid(cachedUser.authUid) === uid;

                if (cacheMatchesResolvedIdentity) {
                    await enforceUserScopedTokenRevocation(req, decodedToken, cachedUser);
                    enforceUserAccountAccess(cachedUser);
                    req.user = cachedUser;
                    await attachMatchingBrowserSessionContext(req, res, cachedUser);
                    return finalizeProtectedRequest(req, res, next);
                }

                await invalidateUserCache(uid);
            }

            // ── Step 3: Lean MongoDB query with projection ──────────
            // .lean() returns plain JS object (no Mongoose overhead)
            // AUTH_PROJECTION excludes cart/wishlist (reduces wire transfer)
            const user = await findPreferredIdentityUserLean({
                email: accountEmail,
                authUid: uid,
                projection: AUTH_PROJECTION,
            });

            if (!user) {
                const bootstrappedUser = await bootstrapUserRecord({
                    decodedToken: req.authToken,
                    email: accountEmail,
                    authUid: uid,
                    authIdentity: req.authIdentity,
                });
                enforceUserAccountAccess(bootstrappedUser);
                await setCachedUser(uid, bootstrappedUser, exp);
                req.user = bootstrappedUser;
                await attachMatchingBrowserSessionContext(req, res, bootstrappedUser);
                return finalizeProtectedRequest(req, res, next);
            }

            // ── Step 4: Write to Redis cache for subsequent requests ──────
            await enforceUserScopedTokenRevocation(req, decodedToken, user);
            enforceUserAccountAccess(user);
            await setCachedUser(uid, user, exp);

            req.user = user;
            await attachMatchingBrowserSessionContext(req, res, user);
            return finalizeProtectedRequest(req, res, next);
        } catch (error) {
            if (error instanceof AppError) throw error;
            logger.error('auth.verify_failed', { error: error.message });
            recordLoginFailure(req, 'token_failed');
            throw new AppError('Not authorized, token failed', 401);
        }
    } else {
        recordLoginFailure(req, 'no_session');
        throw new AppError('Not authorized, no session', 401);
    }
});

const requireOtpAssurance = (req, res, next) => {
    enforceOtpAssurance(req);
    return next();
};

const protectPhoneFactorProof = asyncHandler(async (req, res, next) => {
    if (!req.headers.authorization?.startsWith('Bearer')) {
        recordLoginFailure(req, 'no_token');
        throw new AppError('Not authorized, no token', 401);
    }

    try {
        const token = req.headers.authorization.split(' ')[1];
        const verifiedAccess = await getAuthAdapter().verifyAccessToken(token);
        const decodedToken = verifiedAccess.authToken;
        await enforceGlobalSessionRevocationForToken(req, decodedToken);
        const verifiedPhone = normalizePhone(decodedToken?.phone_number || '');

        req.authToken = decodedToken;
        req.authUid = verifiedAccess.authUid || decodedToken?.uid || '';
        req.authProvider = verifiedAccess.provider || 'legacy';
        const tokenAuthTime = resolveAuthTimeSeconds(decodedToken);
        const authAgeSeconds = tokenAuthTime > 0
            ? Math.max(Math.floor(Date.now() / 1000) - tokenAuthTime, 0)
            : Number.POSITIVE_INFINITY;
        const phoneFactorProofFresh = Number.isFinite(authAgeSeconds)
            && authAgeSeconds <= PHONE_FACTOR_PROOF_FRESH_SECONDS;
        req.authzPosture = {
            ...(req.authzPosture || {}),
            sensitivity: 'sensitive',
            fresh: phoneFactorProofFresh,
            authAgeSeconds,
            authFreshnessWindowSeconds: PHONE_FACTOR_PROOF_FRESH_SECONDS,
            stepUpFresh: phoneFactorProofFresh,
            elevatedAssurance: phoneFactorProofFresh,
        };

        if (!verifiedPhone || !PHONE_REGEX.test(verifiedPhone)) {
            recordStepUpRequired(req, 'phone_factor_required');
            throw new AppError('Firebase phone verification is required before continuing.', 403);
        }
        if (!phoneFactorProofFresh) {
            recordStepUpRequired(req, 'fresh_phone_factor_required', 401);
            throw new AppError('Fresh login is required before secure access can be granted.', 401);
        }

        return next();
    } catch (error) {
        if (error instanceof AppError) throw error;
        logger.error('auth.phone_factor_verify_failed', { error: error?.message || 'unknown' });
        recordLoginFailure(req, 'phone_factor_token_failed');
        throw new AppError('Not authorized, token failed', 401);
    }
});

const requireActiveAccount = asyncHandler(async (req, res, next) => {
    if (!req.user) {
        return next(new AppError('Not authorized', 401));
    }

    const suspendedUntil = getSuspendedUntilDate(req.user);
    const isSuspended = req.user.accountState === 'suspended'
        && Boolean(suspendedUntil)
        && suspendedUntil.getTime() > Date.now();

    if (isSuspended) {
        return next(new AppError(
            `Your account is temporarily suspended until ${suspendedUntil.toISOString()}. Contact support for urgent review.`,
            423
        ));
    }
    return next();
});

const isAnonymousIdempotentLogoutRequest = (req = {}) => (
    String(req.method || '').trim().toUpperCase() === 'POST'
    && resolveExactRequestPath(req) === '/api/auth/logout'
);

const clearRequestAuthStateForAnonymousLogout = (req = {}) => {
    delete req.user;
    delete req.authUid;
    delete req.authProvider;
    delete req.authToken;
    delete req.authIdentity;
    delete req.authSession;
    delete req.authzPosture;
    delete req.authzDecision;
    delete req.sensitiveActionDecision;
    delete req.supersededAuthSessionId;
    delete req._trustedDeviceSessionVerification;
};

const protectOptional = asyncHandler(async (req, res, next) => {
    if (!req.headers.authorization?.startsWith('Bearer') && !resolveSessionIdFromRequest(req)) {
        return next();
    }

    if (!isAnonymousIdempotentLogoutRequest(req)) {
        return protect(req, res, next);
    }

    // Logout is anonymous-but-idempotent: a client arriving with a revoked or
    // expired Firebase token (for example right after passkey enrollment
    // rotates tokens) must still be able to clear its local session. Swallow
    // auth failures only on this exact route; when the request does carry a
    // live cookie session, keep req.authSession intact so the route-level
    // cookie-session CSRF validator still enforces CSRF.
    let authError = null;
    let authenticated = false;
    await protect(req, res, (error) => {
        if (error) {
            authError = error;
            return;
        }
        authenticated = true;
    });

    if (res.headersSent || isRequestExecutionClosed(req, res)) {
        return undefined;
    }
    if (authError) {
        logger.debug('auth.optional_logout_auth_ignored', {
            requestId: req.requestId || '',
            code: authError?.code || '',
            error: authError?.message || 'unknown',
        });
        clearRequestAuthStateForAnonymousLogout(req);
        return next();
    }
    if (!authenticated) {
        return undefined;
    }
    return next();
});

// Invalidate a user from Redis cache (call on profile update, logout, suspension, etc.)
const invalidateUserCache = async (uid) => {
    if (!uid) return;
    try {
        const client = getRedisClient();
        if (!client) return;
        await client.del(`${AUTH_CACHE_PREFIX}${uid}`);
    } catch (err) {
        logger.warn('auth.cache_invalidate_failed', { uid, error: err?.message });
    }
};

const invalidateUserCacheByEmail = async (email) => {
    const normalizedEmail = normalizeEmail(email);
    if (!normalizedEmail) return;

    try {
        const client = getRedisClient();
        if (!client) return;

        // Fetch user from DB using the unique email index to get their authUid
        const user = await User.findOne({ email: normalizedEmail }, 'authUid').lean();
        if (user && user.authUid) {
            await invalidateUserCache(user.authUid);
        } else {
            // Fallback scan if user is not in DB or doesn't have authUid
            let cursor = 0;
            do {
                const scanResult = await client.scan(cursor, { MATCH: `${AUTH_CACHE_PREFIX}*`, COUNT: 100 });
                cursor = scanResult.cursor;
                for (const key of scanResult.keys) {
                    try {
                        const raw = await client.get(key);
                        if (!raw) continue;
                        const parsed = JSON.parse(raw);
                        if (normalizeEmail(parsed?.email) === normalizedEmail) {
                            await client.del(key);
                        }
                    } catch { /* skip malformed entries */ }
                }
            } while (cursor !== 0);
        }
    } catch (err) {
        logger.warn('auth.cache_invalidate_by_email_failed', {
            emailHash: hashSecurityValue(normalizedEmail),
            error: err?.message,
        });
    }
};

const resolveFreshAdminUser = async (req) => {
    const actorEmail = normalizeEmail(req.user?.email || req.authToken?.email || '');
    if (!actorEmail) return null;

    const freshUser = await User.findOne({ email: actorEmail }, AUTH_PROJECTION).lean();
    if (!freshUser) return null;

    req.user = freshUser;

    if (req.authUid) {
        const tokenExp = Number(req.authToken?.exp || 0);
        if (tokenExp > 0) {
            await setCachedUser(req.authUid, freshUser, tokenExp);
        } else {
            await invalidateUserCache(req.authUid);
        }
    }

    return freshUser;
};

// Re-reads the privilege and account-state fields that decide admin access.
// The Redis auth cache is deliberately not authoritative here: a demotion or
// suspension must take effect on the next admin request, not when the cache
// entry expires. The cached user is kept for auth-context fields (trusted
// devices, token claims) and only the authorization fields are refreshed.
//
// Synthetic non-ObjectId identities are skipped so middleware unit tests can
// exercise policy with fabricated users; every real request carries an
// ObjectId. A real id with no row means the account was deleted, which is a
// denial rather than a fallback to the stale cached copy.
const refreshAdminPrivilegeState = async (req, user) => {
    const userId = user?._id;
    if (!userId || !mongoose.isValidObjectId(userId)) {
        return user;
    }

    const fresh = await User.findById(userId)
        .select('isAdmin adminRoles accountState softDeleted moderation.suspendedUntil moderation.suspendedAt')
        .lean();
    if (!fresh) return null;

    req.user = { ...user, ...fresh };
    return req.user;
};

const isAdminAccountBlocked = (user) => (
    !user
    || user.softDeleted === true
    || user.accountState === 'deleted'
    || user.accountState === 'suspended'
);

const admin = asyncHandler(async (req, res, next) => {
    let effectiveUser = await refreshAdminPrivilegeState(req, req.user);

    // Admin privilege can change while a session is still active. Re-check Mongo
    // before denying so a stale in-memory auth cache does not block promoted admins.
    if (!hasRole(effectiveUser, 'admin')) {
        effectiveUser = await resolveFreshAdminUser(req);
    }

    if (isAdminAccountBlocked(effectiveUser)) {
        recordAdminBlock(req, 'account_inactive');
        throw new AppError('Admin account is not active', 403);
    }

    if (!hasRole(effectiveUser, 'admin')) {
        recordAdminBlock(req, 'not_admin');
        throw new AppError('Not authorized as an admin', 403);
    }

    await enforceAdminAuthorizationPolicy(req, effectiveUser);

    if (!ADMIN_STRICT_ACCESS_ENABLED) {
        return next();
    }

    const actorEmail = normalizeEmail(req.user?.email || req.authToken?.email || '');
    const adminAuthIdentity = {
        uid: normalizeText(req.authIdentity?.uid || req.authUid || ''),
        email: normalizeEmail(req.authIdentity?.email || req.authToken?.email || req.user?.email || ''),
        emailVerified: req.authIdentity?.emailVerified,
        isVerified: req.user?.isVerified,
        providerIds: Array.isArray(req.authSession?.providerIds)
            ? req.authSession.providerIds
            : [],
        signInProvider: normalizeText(req.authToken?.firebase?.sign_in_provider || ''),
    };
    const emailVerified = resolveEmailVerifiedState({
        authUser: isSessionDerivedAuth(req.authIdentity)
            ? markSessionDerivedAuth(adminAuthIdentity)
            : adminAuthIdentity,
        authToken: req.authToken || null,
        authSession: req.authSession || null,
        authUid: req.authUid || '',
        user: req.user || null,
    });
    const authTime = Number(req.authToken?.auth_time || 0);
    const nowSeconds = Math.floor(Date.now() / 1000);
    const sessionAgeSeconds = authTime > 0 ? (nowSeconds - authTime) : Number.POSITIVE_INFINITY;
    const hasSecondFactor = Boolean(req.authToken?.firebase?.sign_in_second_factor)
        || hasTrustedDeviceSecondFactor(req)
        || hasSessionSecondFactor(req)
        || hasTokenSecondFactor(req);

    if (ADMIN_REQUIRE_EMAIL_VERIFIED && !emailVerified) {
        logger.warn('admin_access.blocked_unverified_email', {
            requestId: req.requestId || '',
            email: actorEmail,
            path: req.originalUrl,
        });
        recordAdminBlock(req, 'unverified_email');
        throw new AppError('Admin access requires verified email identity', 403);
    }

    if (ADMIN_REQUIRE_ALLOWLIST) {
        if (ADMIN_ALLOWLIST_EMAILS.size === 0) {
            logger.error('admin_access.allowlist_missing', {
                requestId: req.requestId || '',
                path: req.originalUrl,
            });
            recordAdminBlock(req, 'allowlist_missing');
            const error = new AppError('Admin access is locked: allowlist is not configured', 403);
            error.code = 'ADMIN_ALLOWLIST_MISSING';
            throw error;
        }
        if (!ADMIN_ALLOWLIST_EMAILS.has(actorEmail)) {
            logger.warn('admin_access.blocked_allowlist', {
                requestId: req.requestId || '',
                email: actorEmail,
                path: req.originalUrl,
            });
            recordAdminBlock(req, 'allowlist_denied');
            const error = new AppError('Admin access denied for this account', 403);
            error.code = 'ADMIN_ALLOWLIST_DENIED';
            throw error;
        }
    } else if (ADMIN_ALLOWLIST_EMAILS.size > 0 && !ADMIN_ALLOWLIST_EMAILS.has(actorEmail)) {
        logger.warn('admin_access.blocked_optional_allowlist', {
            requestId: req.requestId || '',
            email: actorEmail,
            path: req.originalUrl,
        });
        recordAdminBlock(req, 'allowlist_denied');
        const error = new AppError('Admin access denied for this account', 403);
        error.code = 'ADMIN_ALLOWLIST_DENIED';
        throw error;
    }

    const hasFreshServerStepUp = hasActiveSessionStepUp(req);
    if (sessionAgeSeconds > (ADMIN_REQUIRE_FRESH_LOGIN_MINUTES * 60) && !hasFreshServerStepUp) {
        logger.warn('admin_access.blocked_stale_session', {
            requestId: req.requestId || '',
            email: actorEmail,
            path: req.originalUrl,
            sessionAgeSeconds,
            allowedAgeSeconds: ADMIN_REQUIRE_FRESH_LOGIN_MINUTES * 60,
        });
        recordAdminBlock(req, 'fresh_login_required', 401);
        throw new AppError(`Admin session expired. Re-authenticate within ${ADMIN_REQUIRE_FRESH_LOGIN_MINUTES} minutes.`, 401);
    }

    const adminSecurityConfig = resolveAdminSecurityConfig();
    if (adminSecurityConfig.stateEngineV2 && adminSecurityConfig.assuranceEnforcement) {
        const evaluation = resolveAdminSecurityState({ req, user: effectiveUser });
        if (!evaluation.verified) {
            const statusCode = evaluation.state === ADMIN_SECURITY_STATES.PRIMARY_REAUTH_REQUIRED
                ? 401
                : (evaluation.state === ADMIN_SECURITY_STATES.ADMIN_PROVIDER_UNAVAILABLE ? 503 : 403);
            logger.warn('admin_access.blocked_security_state', {
                requestId: req.requestId || '',
                path: req.originalUrl,
                state: evaluation.state,
                reason: evaluation.reason,
            });
            recordAdminBlock(req, evaluation.reason, statusCode);
            const error = new AppError('Complete the required admin security checkpoint.', statusCode);
            error.code = evaluation.state;
            throw error;
        }
    }

    if (ADMIN_REQUIRE_2FA && !hasSecondFactor) {
        logger.warn('admin_access.blocked_missing_second_factor', {
            requestId: req.requestId || '',
            email: actorEmail,
            path: req.originalUrl,
        });
        recordAdminBlock(req, 'second_factor_required');
        throw new AppError('Admin access requires a verified second factor', 403);
    }

    if (ADMIN_REQUIRE_PASSKEY && !hasPasskeySecondFactor(req)) {
        logger.warn('admin_access.blocked_missing_passkey', {
            requestId: req.requestId || '',
            email: actorEmail,
            path: req.originalUrl,
        });
        recordAdminBlock(req, 'passkey_required');
        throw new AppError('Admin access requires passkey verification', 403);
    }

    enforceTrustedDevice(req);
    enforceAdminWebAuthnStepUpForStateChange(req);
    if (isStateChangingRequest(req)) {
        requireDuoStepUp(req, { action: DUO_STEP_UP_ACTIONS.ADMIN_SENSITIVE });
    }

    return next();
});

const seller = (req, res, next) => {
    if (hasRole(req.user, 'seller')) {
        enforceTrustedDevice(req);
        return next();
    }
    throw new AppError('Seller account required. Activate seller mode to continue.', 403);
};

module.exports = {
    protect,
    protectPhoneFactorProof,
    protectOptional,
    requireOtpAssurance,
    requireActiveAccount,
    admin,
    seller,
    cacheUserAuthTokensRevokedAfter,
    invalidateUserCache,
    invalidateUserCacheByEmail,
    isAdminSecurityContinuationPath,
    resolveAdminAccessPolicy,
    resolvePhishingResistantAdminPolicy,
};
