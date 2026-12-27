const crypto = require('crypto');
const logger = require('../utils/logger');
const { writeSecurityEvent } = require('../security/securityEventLogger');
const { getRedisClient, flags: redisFlags } = require('../config/redis');
const {
    normalizeEmail,
    resolveProviderIds,
    resolveEmailVerifiedState,
} = require('../utils/authIdentity');
const { extractTrustedDeviceContext } = require('./trustedDeviceChallengeService');
const { verifyDpopProof } = require('../utils/dpop');
const { isAdminSubject, resolveDesktopHandoffMfaBinding } = require('./mfaPolicyService');

const SESSION_COOKIE_NAME = String(process.env.AUTH_SESSION_COOKIE_NAME || 'aura_sid').trim() || 'aura_sid';
const SESSION_PREFIX = `{${redisFlags.redisPrefix}:auth}:session:`;
const GLOBAL_SESSION_REVOKED_AFTER_KEY = `{${redisFlags.redisPrefix}:auth}:session:global_revoked_after`;
const NODE_ENV = String(process.env.NODE_ENV || 'development').trim().toLowerCase();
const IS_PRODUCTION = NODE_ENV === 'production';
const SESSION_IDLE_TTL_MS = Math.max(Number(process.env.AUTH_SESSION_IDLE_TTL_MS || (8 * 60 * 60 * 1000)), 5 * 60 * 1000);
const SESSION_ABSOLUTE_TTL_MS = Math.max(Number(process.env.AUTH_SESSION_ABSOLUTE_TTL_MS || (7 * 24 * 60 * 60 * 1000)), SESSION_IDLE_TTL_MS);

// Concurrent-session control (A4): cap live sessions per user and evict the
// oldest beyond the cap. Bounded below at 1 so a misconfigured zero can never
// lock every session out.
const MAX_ACTIVE_SESSIONS_PER_USER = Math.max(
    Number(process.env.AUTH_MAX_ACTIVE_SESSIONS || 10),
    1
);
const SESSION_TOUCH_INTERVAL_MS = Math.max(Number(process.env.AUTH_SESSION_TOUCH_INTERVAL_MS || (5 * 60 * 1000)), 30 * 1000);
const SESSION_STEP_UP_TTL_MS = Math.max(Number(process.env.AUTH_SESSION_STEP_UP_TTL_MS || (10 * 60 * 1000)), 60 * 1000);
const MAX_PUBLIC_SESSION_RESULTS = 20;
const MAX_TRACKED_SESSION_IDS = 100;
const GLOBAL_SESSION_REVOCATION_CACHE_MS = Math.max(
    Number(process.env.AUTH_GLOBAL_SESSION_REVOCATION_CACHE_MS || 1000),
    100
);
const SESSION_DEFAULT_SAME_SITE = String(process.env.AUTH_SESSION_SAME_SITE || 'lax').trim().toLowerCase();
const SESSION_ADMIN_HOSTS = new Set(
    String(process.env.AUTH_SESSION_ADMIN_HOSTS || '')
        .split(',')
        .map((value) => String(value || '').trim().toLowerCase())
        .filter(Boolean)
);
// Hosts of known cross-site frontends (e.g. the hosted SPA on Vercel or
// Netlify calling the CloudFront API) that are allowed to receive
// SameSite=None session cookies. Anything not listed here gets the default
// Lax/Strict posture: an unlisted origin must never be able to mint a
// SameSite=None session by simply differing from the request host.
const SESSION_CROSS_SITE_COOKIE_HOSTS = new Set(
    String(process.env.AUTH_CROSS_SITE_COOKIE_ORIGINS || '')
        .split(',')
        .map((value) => String(value || '').trim().toLowerCase())
        .filter(Boolean)
);

const inMemorySessionStore = new Map();
let inMemoryGlobalSessionRevokedAfter = 0;
let globalSessionRevocationCacheExpiresAt = 0;

const parseBooleanEnv = (value, fallback = false) => {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'boolean') return value;
    const normalized = String(value).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
    return fallback;
};

const isMemorySessionFallbackAllowed = () => parseBooleanEnv(
    process.env.AUTH_SESSION_ALLOW_MEMORY_FALLBACK,
    !IS_PRODUCTION
);

const shouldSetSecureSessionCookie = () => parseBooleanEnv(
    process.env.AUTH_SESSION_COOKIE_SECURE,
    IS_PRODUCTION
);

const normalizeText = (value) => (typeof value === 'string' ? value.trim() : '');
const normalizeUserId = (value) => String(value || '').trim();
const getUserSessionsKey = (userId) => `{${redisFlags.redisPrefix}:auth}:user_sessions:${normalizeUserId(userId)}`;
const getPublicSessionId = (sessionId = '') => crypto
    .createHash('sha256')
    .update(String(sessionId || '').trim())
    .digest('base64url');

const resolveClientMetadata = (req = {}, previousSession = null) => {
    const userAgent = normalizeText(req.headers?.['user-agent'] || '');
    if (!userAgent) {
        return {
            clientFamily: normalizeText(previousSession?.clientFamily) || 'Unknown browser',
            osFamily: normalizeText(previousSession?.osFamily) || 'Unknown device',
        };
    }

    let clientFamily = 'Other browser';
    if (/edg\//i.test(userAgent)) clientFamily = 'Microsoft Edge';
    else if (/firefox\//i.test(userAgent)) clientFamily = 'Firefox';
    else if (/chrome\//i.test(userAgent) && !/(opr|opera)\//i.test(userAgent)) clientFamily = 'Chrome';
    else if (/safari\//i.test(userAgent) && /version\//i.test(userAgent)) clientFamily = 'Safari';

    let osFamily = 'Other device';
    if (/iphone|ipad|ipod/i.test(userAgent)) osFamily = 'iOS';
    else if (/android/i.test(userAgent)) osFamily = 'Android';
    else if (/windows nt/i.test(userAgent)) osFamily = 'Windows';
    else if (/mac os x|macintosh/i.test(userAgent)) osFamily = 'macOS';
    else if (/linux/i.test(userAgent)) osFamily = 'Linux';

    return { clientFamily, osFamily };
};

const normalizeHost = (value = '') => String(value || '')
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, '');

const LOOPBACK_HOSTS = new Set([
    'localhost',
    '127.0.0.1',
    '::1',
    '[::1]',
]);

const parseOriginContext = (value = '') => {
    const normalized = String(value || '').trim();
    if (!normalized) {
        return {
            protocol: '',
            host: '',
        };
    }

    try {
        const url = new URL(normalized);
        return {
            protocol: String(url.protocol || '').replace(/:$/, '').trim().toLowerCase(),
            host: normalizeHost(url.host || url.hostname || ''),
        };
    } catch {
        return {
            protocol: '',
            host: normalizeHost(normalized),
        };
    }
};

const toIsoOrNull = (value) => {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const toEpochSeconds = (value) => {
    const numeric = Number(value || 0);
    return Number.isFinite(numeric) && numeric > 0 ? Math.trunc(numeric) : 0;
};

const epochSecondsToIso = (value) => {
    const epochSeconds = toEpochSeconds(value);
    if (!epochSeconds) return null;
    return new Date(epochSeconds * 1000).toISOString();
};

const getScopeForUser = (user = null) => {
    if (isAdminSubject(user)) return 'admin';
    if (user?.isSeller) return 'seller';
    return 'consumer';
};

const getStoredTrustedDeviceMethod = (session = null) => {
    const normalized = String(session?.deviceMethod || '').trim().toLowerCase();
    if (normalized === 'webauthn' || normalized === 'browser_key') {
        return normalized;
    }
    return '';
};

const normalizeAmr = (value = []) => {
    const normalized = Array.isArray(value)
        ? value.map((entry) => String(entry || '').trim().toLowerCase()).filter(Boolean)
        : [];
    return Array.from(new Set(normalized));
};

const buildProviderAmr = (providerIds = []) => {
    const [providerId = ''] = Array.isArray(providerIds) ? providerIds : [];
    const normalizedProvider = String(providerId || '').trim().toLowerCase();

    if (normalizedProvider === 'password') return 'password';
    if (normalizedProvider === 'phone') return 'phone';
    if (normalizedProvider === 'google.com') return 'social_google';
    if (normalizedProvider === 'facebook.com') return 'social_facebook';
    if (normalizedProvider === 'github.com') return 'social_github';
    if (normalizedProvider === 'twitter.com' || normalizedProvider === 'x.com') return 'social_x';
    if (normalizedProvider) return `provider_${normalizedProvider.replace(/[^a-z0-9_]/g, '_')}`;
    return 'firebase';
};

// SECURITY (BUG-R2-C2-A5-H2): a second factor is evidence that a ceremony
// happened, not evidence about a session lineage. Inheriting these wholesale
// from the previous session let a stolen session keep satisfying
// hasSessionSecondFactor — and therefore ADMIN_REQUIRE_2FA /
// ADMIN_REQUIRE_PASSKEY — through every rotation of itself. They are now
// re-derived from the ceremony this request actually performed. Nothing is lost
// while the factor is still good: `otp` is re-derived from the bound window
// below, and `aal2` survives the ceremony lifetime through stepUpUntil /
// webAuthnStepUpUntil (which are themselves time-bounded), so an expired factor
// stops counting exactly when it should.
const CEREMONY_BOUND_AMR = new Set([
    'firebase_mfa',
    'webauthn',
    'passkey',
    'mfa',
    'totp',
    'duo',
    'duo_oidc',
]);

const hasActiveAssuranceWindow = (value = null, now = Date.now()) => {
    const expiresAt = value ? new Date(value).getTime() : 0;
    return Number.isFinite(expiresAt) && expiresAt > now;
};

// Recognition-grade evidence (device_binding, the provider amr) is lineage
// state and is inherited; a second factor is not. See CEREMONY_BOUND_AMR.
//
// A refresh of the SAME session carries no new ceremony, so dropping every
// ceremony-bound entry would erase a factor that the session's still-live
// step-up window continues to honor everywhere else (session checks, admin
// policy, sensitive actions). Preserve only the entries that window still
// backs. A rotation mints a new session ID and must re-earn its factors, so
// it keeps the fail-closed behavior.
//
// The desktop handoff is the one exception: its evidence is not the step-up
// window. Its session deliberately carries stepUpUntil = epoch 0, and the
// `mfa` entry is paired with a marker hashed from the target device id that
// survives every refresh. Dropping `mfa` while keeping the marker left
// isLoginMfaSatisfied / isDesktopHandoffAdminMfaSatisfied unable to recognize
// the ceremony that already happened, so each `/api/auth/session` re-persist
// turned a completed handoff back into an MFA challenge. A marker only counts
// when it is bound to this session's own device (the same check the policy
// layer applies), so a replayed or transplanted marker still fails closed.
const resolveInheritedAmr = ({
    previousSession = null,
    sameSessionRefresh = false,
    additionalAmr = [],
} = {}) => {
    const priorAmr = normalizeAmr(previousSession?.amr);
    const handoffBinding = resolveDesktopHandoffMfaBinding(previousSession, priorAmr);
    const desktopHandoffMfaBound = Boolean(handoffBinding.genericBound || handoffBinding.adminBound);
    if (!sameSessionRefresh || normalizeAmr(additionalAmr).length > 0) {
        return priorAmr.filter((entry) => (
            !CEREMONY_BOUND_AMR.has(entry)
            || (entry === 'mfa' && desktopHandoffMfaBound)
        ));
    }

    const now = Date.now();
    const stepUpActive = hasActiveAssuranceWindow(previousSession?.stepUpUntil, now);
    const webAuthnStepUpActive = hasActiveAssuranceWindow(previousSession?.webAuthnStepUpUntil, now);
    return priorAmr.filter((entry) => {
        if (!CEREMONY_BOUND_AMR.has(entry)) return true;
        if (entry === 'mfa' && desktopHandoffMfaBound) return true;
        if (entry === 'firebase_mfa') return false;
        if (entry === 'webauthn' || entry === 'passkey') return webAuthnStepUpActive;
        return stepUpActive;
    });
};

const resolveSyntheticAssurance = ({
    user = null,
    authToken = null,
    previousSession = null,
    deviceMethod = '',
    stepUpUntil = null,
    webAuthnStepUpUntil = null,
    additionalAmr = [],
    sameSessionRefresh = false,
} = {}) => {
    const providerIds = resolveProviderIds({
        authSession: previousSession,
        authUser: user,
        authToken,
    });
    const inheritedAmr = resolveInheritedAmr({
        previousSession,
        sameSessionRefresh,
        additionalAmr,
    });
    const nextAmr = [
        buildProviderAmr(providerIds),
        ...inheritedAmr,
        ...normalizeAmr(additionalAmr),
    ];

    if (Boolean(authToken?.firebase?.sign_in_second_factor)) {
        nextAmr.push('firebase_mfa');
    }
    // `authAssurance === 'password+otp'` is a permanent record of a past
    // ceremony on the account, not proof that THIS sign-in session performed
    // one. Project the `otp` amr only while the ceremony's own TTL is live
    // and the marker is bound to this token's auth_time — the same binding
    // the payment gate enforces in hasOtpAssurance.
    const otpAssuranceBound = Boolean(
        String(user?.authAssurance || '').trim() === 'password+otp'
        && Number(user?.authAssuranceAuthTime || 0) > 0
        && Number(authToken?.auth_time || 0) === Number(user.authAssuranceAuthTime)
        && new Date(user?.loginOtpAssuranceExpiresAt || 0).getTime() > Date.now()
    );
    if (otpAssuranceBound) {
        nextAmr.push('otp');
    }
    // A WebAuthn transport identifies the proof mechanism, not whether the
    // authenticator actually set UV. Callers add the `webauthn` AMR only for
    // an observed UV ceremony; otherwise the passkey is device recognition.
    if (deviceMethod === 'browser_key') {
        nextAmr.push('device_binding');
    } else if (getStoredTrustedDeviceMethod(previousSession) === 'browser_key') {
        nextAmr.push('device_binding');
    }

    const effectiveDeviceMethod = deviceMethod || getStoredTrustedDeviceMethod(previousSession);
    const normalizedAmr = normalizeAmr(nextAmr).filter((entry) => (
        effectiveDeviceMethod !== 'browser_key' || entry !== 'trusted_device'
    ));
    // Step-up freshness must attest a ceremony performed by THIS session (or
    // its direct lineage via previousSession). The user-level OTP login
    // window (loginOtpAssuranceExpiresAt) is account-scoped and must never
    // arm step-up on unrelated sessions of the same account.
    const stepUpExpiry = toIsoOrNull(stepUpUntil)
        || toIsoOrNull(previousSession?.stepUpUntil);
    const hasActiveStepUp = Boolean(
        stepUpExpiry && new Date(stepUpExpiry).getTime() > Date.now()
    );
    const webAuthnStepUpExpiry = toIsoOrNull(webAuthnStepUpUntil)
        || (effectiveDeviceMethod === 'webauthn'
            ? toIsoOrNull(previousSession?.webAuthnStepUpUntil)
            : null);
    const hasActiveWebAuthnStepUp = Boolean(
        webAuthnStepUpExpiry && new Date(webAuthnStepUpExpiry).getTime() > Date.now()
    );
    const hasStrongFactor = normalizedAmr.some((entry) => (
        entry === 'firebase_mfa'
        || entry === 'webauthn'
        || entry === 'passkey'
        || entry === 'mfa'
        || entry === 'otp'
        || entry === 'totp'
        || entry === 'duo'
        || entry === 'duo_oidc'
    ));

    return {
        amr: normalizedAmr,
        aal: (hasStrongFactor || hasActiveStepUp) ? 'aal2' : 'aal1',
        stepUpUntil: hasActiveStepUp ? stepUpExpiry : null,
        webAuthnStepUpUntil: hasActiveWebAuthnStepUp ? webAuthnStepUpExpiry : null,
        deviceMethod: deviceMethod || getStoredTrustedDeviceMethod(previousSession),
    };
};

const resolveRiskState = ({ user = null, previousSession = null, riskState = '' } = {}) => {
    const explicitRiskState = normalizeText(riskState).toLowerCase();
    // Role-based baseline: privileged accounts are permanently risk-elevated.
    // A login-risk verdict (e.g. 'login_risk_high') may RAISE the effective
    // risk above the baseline, but must never CLEAR it — otherwise the
    // elevated-assurance posture depends on which legitimate endpoint minted
    // the session (sync passes the engine value, exchange applies the
    // baseline), an attacker-choosable signal.
    const baseline = isAdminSubject(user)
        ? 'privileged'
        : (user?.isSeller ? 'heightened' : '');
    if (baseline) {
        if (!explicitRiskState || explicitRiskState === 'standard') return baseline;
        return explicitRiskState;
    }
    if (explicitRiskState) return explicitRiskState;
    return String(previousSession?.riskState || 'standard').trim() || 'standard';
};

const getRedisKey = (sessionId = '') => `${SESSION_PREFIX}${String(sessionId || '').trim()}`;

const normalizeRedisKey = (key) => {
    if (typeof key === 'string') return key.trim();
    if (Buffer.isBuffer(key)) return key.toString().trim();
    return '';
};

const deleteRedisKeys = async (redisClient, keys = []) => {
    const normalizedKeys = (Array.isArray(keys) ? keys.flat(Infinity) : [keys])
        .map(normalizeRedisKey)
        .filter(Boolean);
    if (normalizedKeys.length === 0) return 0;

    return redisClient.del(...normalizedKeys);
};

async function* scanRedisKeys(redisClient, pattern) {
    if (typeof redisClient?.scanIterator !== 'function') return;

    for await (const entry of redisClient.scanIterator({ MATCH: pattern, COUNT: 100 })) {
        const keys = Array.isArray(entry) ? entry : [entry];
        for (const key of keys) {
            const normalizedKey = normalizeRedisKey(key);
            if (normalizedKey) yield normalizedKey;
        }
    }
}

const getCookieHeader = (req = {}) => String(
    req.headers?.cookie
    || req.headers?.Cookie
    || ''
);

const parseCookies = (cookieHeader = '') => String(cookieHeader || '')
    .split(';')
    .map((pair) => pair.trim())
    .filter(Boolean)
    .reduce((accumulator, pair) => {
        const separatorIndex = pair.indexOf('=');
        if (separatorIndex <= 0) return accumulator;
        const key = pair.slice(0, separatorIndex).trim();
        const value = pair.slice(separatorIndex + 1).trim();
        if (!key) return accumulator;
        try {
            accumulator[key] = decodeURIComponent(value);
        } catch {
            accumulator[key] = value;
        }
        return accumulator;
    }, {});

const resolveSessionIdFromCookieHeader = (cookieHeader = '') => (
    parseCookies(cookieHeader)[SESSION_COOKIE_NAME] || ''
);

const resolveSessionIdFromRequest = (req = {}) => resolveSessionIdFromCookieHeader(getCookieHeader(req));

const appendSetCookieHeader = (res, serializedCookie) => {
    const existing = res.getHeader('Set-Cookie');
    if (!existing) {
        res.setHeader('Set-Cookie', [serializedCookie]);
        return;
    }
    const nextCookies = Array.isArray(existing) ? [...existing, serializedCookie] : [existing, serializedCookie];
    res.setHeader('Set-Cookie', nextCookies);
};

const serializeCookie = (name, value, options = {}) => {
    const parts = [`${name}=${encodeURIComponent(String(value || ''))}`];
    if (options.maxAge !== undefined) {
        parts.push(`Max-Age=${Math.max(Number(options.maxAge || 0), 0)}`);
    }
    if (options.path) parts.push(`Path=${options.path}`);
    if (options.httpOnly) parts.push('HttpOnly');
    if (options.secure) parts.push('Secure');
    if (options.sameSite) {
        const normalized = String(options.sameSite).trim().toLowerCase();
        if (normalized === 'strict') parts.push('SameSite=Strict');
        else if (normalized === 'none') parts.push('SameSite=None');
        else parts.push('SameSite=Lax');
    }
    if (options.expires) {
        parts.push(`Expires=${new Date(options.expires).toUTCString()}`);
    }
    return parts.join('; ');
};

const isSecureRequest = (req = {}) => {
    if (!shouldSetSecureSessionCookie()) {
        return false;
    }

    if (IS_PRODUCTION) {
        return true;
    }

    const forwardedProto = String(req.headers?.['x-forwarded-proto'] || '').trim().toLowerCase();
    return Boolean(req.secure || forwardedProto === 'https');
};

const shouldUseCrossSiteCookieForOrigin = (req = {}) => {
    const { host: originHost } = parseOriginContext(req.headers?.origin || '');
    const requestHost = normalizeHost(req.headers?.host || req.hostname || '');

    if (!originHost || !requestHost) {
        return false;
    }

    // Same host is never cross-site, whatever the protocol.
    if (originHost === requestHost) {
        return false;
    }

    // Known cross-site frontends (the hosted SPA on Vercel/Netlify calling the
    // CloudFront API) must be allowlisted explicitly. This replaces the old
    // behaviour where ANY origin whose host differed from the request host
    // earned SameSite=None: a phishing page posting credentials to the real
    // API could mint a None session for the victim and then forge cross-site
    // requests carrying it.
    if (SESSION_CROSS_SITE_COOKIE_HOSTS.has(originHost)) {
        return true;
    }

    // Loopback origins serve the desktop runtime and local dev servers, which
    // load the SPA from 127.0.0.1 while the API is remote. This is the only
    // non-allowlisted cross-site case that stays open: a remote attacker page
    // cannot present a loopback Origin, so the phishing vector above remains
    // closed while the desktop bridge keeps working.
    if (LOOPBACK_HOSTS.has(originHost)) {
        return true;
    }

    return false;
};

const resolveSameSite = (req = {}) => {
    const host = normalizeHost(req.headers?.host || req.hostname || '');
    if (host && SESSION_ADMIN_HOSTS.has(host)) {
        return 'strict';
    }
    if (shouldUseCrossSiteCookieForOrigin(req) && isSecureRequest(req)) {
        return 'none';
    }
    // SameSite=None is granted ONLY by the cross-site allowlist above (or the
    // loopback case inside it). The env default must never re-grant it: the
    // AWS bootstrap sets AUTH_SESSION_SAME_SITE=none, and falling through to
    // that default would hand every unlisted origin — including an attacker
    // page — the None session the allowlist just refused.
    if (SESSION_DEFAULT_SAME_SITE === 'strict') {
        return 'strict';
    }
    return 'lax';
};

const getCookieOptions = (req = {}, { absoluteExpiresAt } = {}) => {
    const options = {
        httpOnly: true,
        secure: isSecureRequest(req),
        sameSite: resolveSameSite(req),
        path: '/',
        maxAge: Math.floor(SESSION_ABSOLUTE_TTL_MS / 1000),
    };

    if (absoluteExpiresAt !== undefined) {
        const absoluteExpiresAtMs = new Date(absoluteExpiresAt).getTime();
        options.maxAge = Number.isFinite(absoluteExpiresAtMs)
            ? Math.max(Math.floor((absoluteExpiresAtMs - Date.now()) / 1000), 0)
            : 0;
    }

    return options;
};

const generateSessionId = () => crypto.randomBytes(32).toString('base64url');

const readMemorySessionRecord = (sessionId = '') => {
    const entry = inMemorySessionStore.get(String(sessionId || ''));
    if (!entry) return null;

    if (entry.absoluteExpiresAt <= Date.now() || entry.idleExpiresAt <= Date.now()) {
        inMemorySessionStore.delete(String(sessionId || ''));
        return null;
    }

    return entry.record;
};

const writeMemorySessionRecord = (record = {}) => {
    const absoluteExpiresAt = new Date(record.absoluteExpiresAt).getTime();
    const idleExpiresAt = new Date(record.idleExpiresAt).getTime();

    inMemorySessionStore.set(String(record.sessionId || ''), {
        record,
        absoluteExpiresAt,
        idleExpiresAt,
    });
};

const deleteMemorySessionRecord = (sessionId = '') => {
    inMemorySessionStore.delete(String(sessionId || ''));
};

const deleteMemorySessionRecordsForUser = (userId = '') => {
    const normalizedUserId = normalizeUserId(userId);
    if (!normalizedUserId) return 0;

    let revoked = 0;
    for (const [sessionId, entry] of inMemorySessionStore.entries()) {
        if (normalizeUserId(entry?.record?.userId) === normalizedUserId) {
            inMemorySessionStore.delete(sessionId);
            revoked += 1;
        }
    }
    return revoked;
};

const deleteMemorySessionRecordsForDevices = (userId = '', deviceIds = []) => {
    const normalizedUserId = normalizeUserId(userId);
    const normalizedDeviceIds = new Set(
        (Array.isArray(deviceIds) ? deviceIds : [deviceIds])
            .map(normalizeText)
            .filter(Boolean)
    );
    if (!normalizedUserId || normalizedDeviceIds.size === 0) return 0;

    let revoked = 0;
    for (const [sessionId, entry] of inMemorySessionStore.entries()) {
        const record = entry?.record || {};
        if (
            normalizeUserId(record.userId) === normalizedUserId
            && normalizedDeviceIds.has(normalizeText(record.deviceId))
        ) {
            inMemorySessionStore.delete(sessionId);
            revoked += 1;
        }
    }
    return revoked;
};

const clearMemorySessionRecords = () => {
    const revoked = inMemorySessionStore.size;
    inMemorySessionStore.clear();
    return revoked;
};

const normalizeRevocationMs = (value) => {
    const numeric = Number(value || 0);
    if (Number.isFinite(numeric) && numeric > 0) return Math.trunc(numeric);
    const parsed = new Date(value || 0).getTime();
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
};

const getSessionIssuedMs = (session = {}) => {
    const candidates = [
        Number(session?.createdAt ? new Date(session.createdAt).getTime() : 0),
        Number(session?.issuedAt ? new Date(session.issuedAt).getTime() : 0),
        Number(session?.issuedAtSeconds || 0) * 1000,
        Number(session?.authTimeSeconds || 0) * 1000,
    ];
    return candidates.find((value) => Number.isFinite(value) && value > 0) || 0;
};

const isSessionRevokedByGlobalEpoch = async (session = {}) => {
    const revokedAfterMs = await getGlobalSessionRevokedAfter();
    if (!revokedAfterMs) return false;
    const issuedMs = getSessionIssuedMs(session);
    return !issuedMs || issuedMs <= revokedAfterMs;
};

const getStorageMode = () => {
    if (getRedisClient()) return 'redis';
    return isMemorySessionFallbackAllowed() ? 'memory' : 'unavailable';
};

const calculateTtlSeconds = (record = {}) => {
    const now = Date.now();
    const absoluteExpiresAt = new Date(record.absoluteExpiresAt || 0).getTime();
    const idleExpiresAt = new Date(record.idleExpiresAt || 0).getTime();
    const ttlMs = Math.min(
        Number.isFinite(absoluteExpiresAt) ? Math.max(absoluteExpiresAt - now, 0) : SESSION_ABSOLUTE_TTL_MS,
        Number.isFinite(idleExpiresAt) ? Math.max(idleExpiresAt - now, 0) : SESSION_IDLE_TTL_MS,
    );
    return Math.max(Math.ceil(ttlMs / 1000), 1);
};

const createSessionStoreUnavailableError = (cause = null) => {
    const error = new Error('Browser session store unavailable');
    error.code = 'AUTH_SESSION_STORE_UNAVAILABLE';
    if (cause) error.cause = cause;
    return error;
};

// Enforces the per-user session cap after a successful persist. Keeps the
// just-written session plus the newest others; evicts the oldest overflow.
// Never throws: eviction failures must not break login. Expired sessions met
// along the way are dropped by loadSessionRecord as a side effect.
const enforceSessionCapForUser = async (userId = '', { keepSessionId = '' } = {}) => {
    const normalizedUserId = normalizeUserId(userId);
    if (!normalizedUserId) return { evicted: [] };

    try {
        const trackedIds = await getAllTrackedSessionIdsForUser(normalizedUserId);
        if (trackedIds.length <= MAX_ACTIVE_SESSIONS_PER_USER) return { evicted: [] };

        const live = [];
        for (const sessionId of trackedIds) {
            if (sessionId === keepSessionId) continue;
            // eslint-disable-next-line no-await-in-loop
            const record = await loadSessionRecord(sessionId);
            if (record) live.push(record);
        }

        const allowance = Math.max(MAX_ACTIVE_SESSIONS_PER_USER - 1, 0);
        const overflow = live
            .sort((a, b) => new Date(a.createdAt || 0).getTime() - new Date(b.createdAt || 0).getTime())
            .slice(0, Math.max(live.length - allowance, 0));

        const evicted = [];
        for (const record of overflow) {
            // eslint-disable-next-line no-await-in-loop
            await revokeBrowserSession(record.sessionId);
            evicted.push(record.sessionId);
        }

        if (evicted.length > 0) {
            logger.warn('browser_session.cap_evicted', {
                evicted: evicted.length,
                cap: MAX_ACTIVE_SESSIONS_PER_USER,
            });
        }
        return { evicted };
    } catch (error) {
        logger.warn('browser_session.cap_enforce_failed', { error: error?.message || 'unknown' });
        return { evicted: [], error: error?.message || 'unknown' };
    }
};

// Step-down on signal (A5): clears step-up assurance on a user's OTHER
// sessions when a step-up verification fails. A wrong TOTP code (or similar)
// may be active guessing against the account; sibling sessions must not keep
// riding previously granted step-up. Never throws. Does not touch the
// triggering session itself.
const downgradeSiblingStepUp = async ({ userId = '', exceptSessionId = '', reason = '' } = {}) => {
    const normalizedUserId = normalizeUserId(userId);
    const normalizedExcept = String(exceptSessionId || '').trim();
    if (!normalizedUserId) return { downgraded: [] };

    try {
        const trackedIds = await getAllTrackedSessionIdsForUser(normalizedUserId);
        const downgraded = [];
        for (const sessionId of trackedIds) {
            if (!sessionId || sessionId === normalizedExcept) continue;
            // eslint-disable-next-line no-await-in-loop
            const record = await loadSessionRecord(sessionId);
            const stepUpMs = record?.stepUpUntil ? new Date(record.stepUpUntil).getTime() : 0;
            const webAuthnMs = record?.webAuthnStepUpUntil ? new Date(record.webAuthnStepUpUntil).getTime() : 0;
            if (!record || (stepUpMs <= Date.now() && webAuthnMs <= Date.now())) continue;
            // eslint-disable-next-line no-await-in-loop
            await storeSessionRecord({ ...record, stepUpUntil: null, webAuthnStepUpUntil: null });
            downgraded.push(sessionId);
        }

        if (downgraded.length > 0) {
            writeSecurityEvent({
                event: 'auth.session.step_down',
                outcome: 'success',
                reason: reason || 'step_up_verification_failed',
                surface: 'auth',
                userId: normalizedUserId,
                riskScore: 55,
                decision: 'DEGRADE',
                reasonCode: 'sibling_step_up_cleared',
                metadata: { downgraded: downgraded.length },
            }, { level: 'warn' });
        }
        return { downgraded };
    } catch (error) {
        logger.warn('browser_session.step_down_failed', { error: error?.message || 'unknown' });
        return { downgraded: [], error: error?.message || 'unknown' };
    }
};

const persistSessionRecord = async (record = {}) => {
    const storageMode = getStorageMode();
    if (storageMode === 'memory') {
        writeMemorySessionRecord(record);
        void enforceSessionCapForUser(record.userId, { keepSessionId: record.sessionId }).catch(() => undefined);
        return record;
    }
    if (storageMode === 'unavailable') {
        const error = createSessionStoreUnavailableError();
        logger.error('browser_session.store_unavailable', {
            sessionId: String(record.sessionId || '').trim(),
        });
        throw error;
    }

    const redisClient = getRedisClient();
    const normalizedSessionId = String(record.sessionId || '').trim();

    try {
        const ttlSeconds = calculateTtlSeconds(record);
        await redisClient.setEx(getRedisKey(normalizedSessionId), ttlSeconds, JSON.stringify(record));

        // Track the session ID in the user's active sessions Redis Set
        if (record.userId) {
            const normalizedUserId = normalizeUserId(record.userId);
            const userSessionsKey = getUserSessionsKey(normalizedUserId);
            await redisClient.sAdd(userSessionsKey, normalizedSessionId);
            await redisClient.expire(userSessionsKey, ttlSeconds);
        }

        deleteMemorySessionRecord(normalizedSessionId);
        void enforceSessionCapForUser(record.userId, { keepSessionId: normalizedSessionId }).catch(() => undefined);
        return record;
    } catch (error) {
        if (!isMemorySessionFallbackAllowed()) {
            logger.error('browser_session.persist_failed_no_fallback', {
                sessionId: normalizedSessionId,
                error: error?.message || 'unknown',
            });
            throw error;
        }
        logger.warn('browser_session.persist_failed_memory_fallback', {
            sessionId: normalizedSessionId,
            error: error?.message || 'unknown',
        });
        writeMemorySessionRecord(record);
        return record;
    }
};

const loadSessionRecord = async (sessionId = '') => {
    const normalizedSessionId = String(sessionId || '').trim();
    if (!normalizedSessionId) return null;

    const storageMode = getStorageMode();
    let record = null;

    if (storageMode === 'memory') {
        record = readMemorySessionRecord(normalizedSessionId);
    } else if (storageMode === 'unavailable') {
        logger.error('browser_session.store_unavailable_read', {
            sessionId: normalizedSessionId,
        });
        throw createSessionStoreUnavailableError();
    } else {
        try {
            const raw = await getRedisClient().get(getRedisKey(normalizedSessionId));
            record = raw ? JSON.parse(raw) : null;
        } catch (error) {
            const logPayload = {
                sessionId: normalizedSessionId,
                error: error?.message || 'unknown',
            };
            if (!isMemorySessionFallbackAllowed()) {
                logger.error('browser_session.read_failed_no_fallback', logPayload);
                throw createSessionStoreUnavailableError(error);
            }
            logger.warn('browser_session.read_failed', logPayload);
        }

        if (!record && isMemorySessionFallbackAllowed()) {
            record = readMemorySessionRecord(normalizedSessionId);
        }
    }

    if (!record) return null;

    const now = Date.now();
    const absoluteExpiresAt = new Date(record.absoluteExpiresAt || 0).getTime();
    const idleExpiresAt = new Date(record.idleExpiresAt || 0).getTime();
    if (
        String(record.revokedAt || '').trim()
        || !Number.isFinite(absoluteExpiresAt)
        || !Number.isFinite(idleExpiresAt)
        || absoluteExpiresAt <= now
        || idleExpiresAt <= now
    ) {
        await revokeBrowserSession(normalizedSessionId);
        return null;
    }

    if (await isSessionRevokedByGlobalEpoch(record)) {
        await revokeBrowserSession(normalizedSessionId);
        return null;
    }

    return record;
};

const storeSessionRecord = async (record = {}) => {
    const now = Date.now();
    const absoluteExpiresAt = new Date(record.absoluteExpiresAt || now + SESSION_ABSOLUTE_TTL_MS).getTime();
    const lastSeenAt = new Date(record.lastSeenAt || now).getTime();

    const normalizedRecord = {
        ...record,
        absoluteExpiresAt: new Date(absoluteExpiresAt).toISOString(),
        idleExpiresAt: new Date(Math.min(lastSeenAt + SESSION_IDLE_TTL_MS, absoluteExpiresAt)).toISOString(),
    };

    return persistSessionRecord(normalizedRecord);
};

const buildSessionIdentitySnapshot = ({
    user = null,
    authUid = '',
    authToken = null,
    previousSession = null,
} = {}) => {
    const providerIds = resolveProviderIds({
        authSession: previousSession,
        authUser: user,
        authToken,
    });
    const emailVerified = resolveEmailVerifiedState({
        authToken,
        authSession: previousSession,
        authUid,
        user,
    });
    const email = emailVerified
        ? normalizeEmail(authToken?.email || user?.email || previousSession?.email || '')
        : '';
    const displayName = normalizeText(user?.name || authToken?.name || previousSession?.displayName || '');
    const phoneNumber = normalizeText(previousSession?.phoneNumber || authToken?.phone_number || user?.phone || '');

    return {
        firebaseUid: normalizeText(authUid || previousSession?.firebaseUid || ''),
        email,
        emailVerified,
        displayName,
        phoneNumber,
        providerIds,
        authTimeSeconds: toEpochSeconds(authToken?.auth_time || previousSession?.authTimeSeconds),
        issuedAtSeconds: toEpochSeconds(authToken?.iat || previousSession?.issuedAtSeconds),
        firebaseExpiresAtSeconds: toEpochSeconds(authToken?.exp || previousSession?.firebaseExpiresAtSeconds),
        signInSecondFactor: normalizeText(previousSession?.signInSecondFactor || authToken?.firebase?.sign_in_second_factor),
    };
};

const buildBrowserSessionRecord = ({
    sessionId = '',
    user = null,
    authUid = '',
    authToken = null,
    req = {},
    previousSession = null,
    deviceMethod = '',
    stepUpUntil = null,
    webAuthnStepUpUntil = null,
    additionalAmr = [],
    riskState = '',
    dpopJwk = null,
} = {}) => {
    const now = new Date();
    const previousCreatedAt = previousSession?.createdAt ? new Date(previousSession.createdAt).getTime() : 0;
    const createdAt = previousCreatedAt > 0 ? new Date(previousCreatedAt) : now;
    const identity = buildSessionIdentitySnapshot({
        user,
        authUid,
        authToken,
        previousSession,
    });
    const { deviceId } = extractTrustedDeviceContext(req);
    const sameSessionRefresh = Boolean(
        previousSession?.sessionId
        && String(sessionId || '').trim()
        && String(sessionId).trim() === String(previousSession.sessionId).trim()
    );
    const assurance = resolveSyntheticAssurance({
        user,
        authToken,
        previousSession,
        deviceMethod,
        stepUpUntil,
        webAuthnStepUpUntil,
        additionalAmr,
        sameSessionRefresh,
    });
    const clientMetadata = resolveClientMetadata(req, previousSession);
    const absoluteExpiresAt = new Date(createdAt.getTime() + SESSION_ABSOLUTE_TTL_MS).toISOString();

    return {
        sessionId: String(sessionId || '').trim(),
        userId: String(user?._id || previousSession?.userId || '').trim(),
        firebaseUid: identity.firebaseUid,
        email: identity.email,
        emailVerified: identity.emailVerified,
        displayName: identity.displayName,
        phoneNumber: identity.phoneNumber,
        providerIds: identity.providerIds,
        signInSecondFactor: identity.signInSecondFactor,
        scope: getScopeForUser(user),
        aal: assurance.aal,
        amr: assurance.amr,
        deviceId: deviceId || previousSession?.deviceId || '',
        deviceMethod: assurance.deviceMethod,
        clientFamily: clientMetadata.clientFamily,
        osFamily: clientMetadata.osFamily,
        riskState: resolveRiskState({ user, previousSession, riskState }),
        stepUpUntil: assurance.stepUpUntil,
        webAuthnStepUpUntil: assurance.webAuthnStepUpUntil,
        authTime: epochSecondsToIso(identity.authTimeSeconds),
        authTimeSeconds: identity.authTimeSeconds,
        issuedAt: epochSecondsToIso(identity.issuedAtSeconds),
        issuedAtSeconds: identity.issuedAtSeconds,
        firebaseExpiresAt: epochSecondsToIso(identity.firebaseExpiresAtSeconds),
        firebaseExpiresAtSeconds: identity.firebaseExpiresAtSeconds,
        createdAt: createdAt.toISOString(),
        lastSeenAt: now.toISOString(),
        rotatedAt: now.toISOString(),
        revokedAt: null,
        absoluteExpiresAt,
        dpopJwk: dpopJwk || previousSession?.dpopJwk || null,
    };
};

const setBrowserSessionCookie = (res, sessionId, req = {}, absoluteExpiresAt) => {
    appendSetCookieHeader(res, serializeCookie(
        SESSION_COOKIE_NAME,
        sessionId,
        getCookieOptions(req, { absoluteExpiresAt })
    ));
};

const clearBrowserSessionCookie = (res, req = {}) => {
    appendSetCookieHeader(res, serializeCookie(SESSION_COOKIE_NAME, '', {
        ...getCookieOptions(req),
        expires: new Date(0).toISOString(),
        maxAge: 0,
    }));
};

async function revokeBrowserSession(sessionId = '') {
    const normalizedSessionId = String(sessionId || '').trim();
    if (!normalizedSessionId) return;

    deleteMemorySessionRecord(normalizedSessionId);

    const storageMode = getStorageMode();
    if (storageMode === 'memory' || storageMode === 'unavailable') {
        return;
    }

    try {
        const client = getRedisClient();
        // Load the session first to find the user ID so we can clean up the tracking set
        const raw = await client.get(getRedisKey(normalizedSessionId));
        if (raw) {
            try {
                const record = JSON.parse(raw);
                if (record && record.userId) {
                    const normalizedUserId = normalizeUserId(record.userId);
                    const userSessionsKey = getUserSessionsKey(normalizedUserId);
                    await client.sRem(userSessionsKey, normalizedSessionId);
                }
            } catch (err) { /* ignore parser or redis failures */ }
        }
        await client.del(getRedisKey(normalizedSessionId));
    } catch (error) {
        const logPayload = {
            sessionId: normalizedSessionId,
            error: error?.message || 'unknown',
        };
        if (!isMemorySessionFallbackAllowed()) {
            logger.error('browser_session.revoke_failed_no_fallback', logPayload);
            throw error;
        }
        logger.warn('browser_session.revoke_failed', logPayload);
    }
}

const getAllTrackedSessionIdsForUser = async (userId = '') => {
    const normalizedUserId = normalizeUserId(userId);
    if (!normalizedUserId) return [];

    const storageMode = getStorageMode();
    if (storageMode === 'memory') {
        return Array.from(inMemorySessionStore.entries())
            .filter(([, entry]) => normalizeUserId(entry?.record?.userId) === normalizedUserId)
            .map(([sessionId]) => sessionId);
    }
    if (storageMode === 'unavailable') {
        throw createSessionStoreUnavailableError();
    }

    try {
        return await getRedisClient().sMembers(getUserSessionsKey(normalizedUserId));
    } catch (error) {
        if (!isMemorySessionFallbackAllowed()) {
            throw createSessionStoreUnavailableError(error);
        }
        logger.warn('browser_session.user_inventory_read_failed', {
            error: error?.message || 'unknown',
        });
        return Array.from(inMemorySessionStore.entries())
            .filter(([, entry]) => normalizeUserId(entry?.record?.userId) === normalizedUserId)
            .map(([sessionId]) => sessionId);
    }
};

const getTrackedSessionIdsForUser = async (userId = '') => {
    const sessionIds = await getAllTrackedSessionIdsForUser(userId);
    if (sessionIds.length > MAX_TRACKED_SESSION_IDS) {
        logger.warn('browser_session.user_inventory_capped', {
            tracked: sessionIds.length,
            cap: MAX_TRACKED_SESSION_IDS,
        });
    }
    return sessionIds.slice(0, MAX_TRACKED_SESSION_IDS);
};

const loadOwnedBrowserSessions = async (userId = '') => {
    const normalizedUserId = normalizeUserId(userId);
    if (!normalizedUserId) return [];

    const sessionIds = await getTrackedSessionIdsForUser(normalizedUserId);
    const ownedSessions = [];

    for (const sessionId of sessionIds) {
        const record = await loadSessionRecord(sessionId);
        if (!record) continue;
        if (normalizeUserId(record.userId) !== normalizedUserId) {
            const redisClient = getRedisClient();
            if (redisClient) {
                await redisClient.sRem(getUserSessionsKey(normalizedUserId), sessionId);
            }
            continue;
        }
        ownedSessions.push(record);
    }

    return ownedSessions;
};

const toPublicBrowserSession = (record = {}, currentSessionId = '') => ({
    id: getPublicSessionId(record.sessionId),
    current: Boolean(currentSessionId && record.sessionId === currentSessionId),
    client: normalizeText(record.clientFamily) || 'Unknown browser',
    os: normalizeText(record.osFamily) || 'Unknown device',
    createdAt: toIsoOrNull(record.createdAt),
    lastActiveAt: toIsoOrNull(record.lastSeenAt),
    expiresAt: toIsoOrNull(record.absoluteExpiresAt),
});

const listBrowserSessionsForUser = async (
    userId = '',
    { currentSessionId = '', limit = MAX_PUBLIC_SESSION_RESULTS } = {}
) => {
    const boundedLimit = Math.min(
        Math.max(Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : MAX_PUBLIC_SESSION_RESULTS, 1),
        MAX_PUBLIC_SESSION_RESULTS
    );
    const sessions = await loadOwnedBrowserSessions(userId);

    return sessions
        .sort((left, right) => {
            const leftCurrent = left.sessionId === currentSessionId ? 1 : 0;
            const rightCurrent = right.sessionId === currentSessionId ? 1 : 0;
            if (leftCurrent !== rightCurrent) return rightCurrent - leftCurrent;
            return new Date(right.lastSeenAt || 0).getTime() - new Date(left.lastSeenAt || 0).getTime();
        })
        .slice(0, boundedLimit)
        .map((record) => toPublicBrowserSession(record, currentSessionId));
};

const revokeBrowserSessionForUserByPublicId = async (
    userId = '',
    publicSessionId = '',
    { currentSessionId = '' } = {}
) => {
    const normalizedPublicId = normalizeText(publicSessionId);
    if (!/^[A-Za-z0-9_-]{43}$/.test(normalizedPublicId)) return null;

    const sessions = await loadOwnedBrowserSessions(userId);
    const target = sessions.find((record) => (
        getPublicSessionId(record.sessionId) === normalizedPublicId
    ));
    if (!target) return null;

    await revokeBrowserSession(target.sessionId);
    return {
        revoked: true,
        current: Boolean(currentSessionId && target.sessionId === currentSessionId),
    };
};

const revokeOtherBrowserSessionsForUser = async (userId = '', currentSessionId = '') => {
    const normalizedUserId = normalizeUserId(userId);
    const normalizedCurrentSessionId = normalizeText(currentSessionId);
    if (!normalizedUserId || !normalizedCurrentSessionId) {
        const error = new Error('Current browser session is required');
        error.code = 'AUTH_CURRENT_SESSION_REQUIRED';
        throw error;
    }

    const sessionIds = await getAllTrackedSessionIdsForUser(normalizedUserId);
    let revoked = 0;
    for (const sessionId of sessionIds) {
        if (sessionId === normalizedCurrentSessionId) continue;
        const record = await loadSessionRecord(sessionId);
        if (!record || normalizeUserId(record.userId) !== normalizedUserId) continue;
        await revokeBrowserSession(sessionId);
        revoked += 1;
    }
    return { revoked };
};

async function revokeBrowserSessionsForUser(userId = '') {
    const normalizedUserId = normalizeUserId(userId);
    if (!normalizedUserId) return { revoked: 0 };

    let revoked = deleteMemorySessionRecordsForUser(normalizedUserId);
    const storageMode = getStorageMode();
    if (storageMode === 'memory') {
        return { revoked };
    }
    if (storageMode === 'unavailable') {
        const error = new Error('Browser session store unavailable');
        error.code = 'AUTH_SESSION_STORE_UNAVAILABLE';
        logger.error('browser_session.revoke_user_unavailable', { userId: normalizedUserId });
        throw error;
    }

    const redisClient = getRedisClient();
    const userSessionsKey = getUserSessionsKey(normalizedUserId);
    const keysToDelete = [];

    try {
        // Retrieve all session IDs from the user's sessions set (O(1) lookup)
        const sessionIds = await redisClient.sMembers(userSessionsKey);

        if (sessionIds && sessionIds.length > 0) {
            for (const id of sessionIds) {
                keysToDelete.push(getRedisKey(id));
            }
            keysToDelete.push(userSessionsKey);
            await deleteRedisKeys(redisClient, keysToDelete);
            revoked += sessionIds.length;
        } else {
            // Fallback scan if the tracking set is empty/missing
            if (typeof redisClient.scanIterator === 'function') {
                for await (const key of scanRedisKeys(redisClient, `${SESSION_PREFIX}*`)) {
                    const raw = await redisClient.get(key);
                    if (!raw) continue;
                    let record = null;
                    try {
                        record = JSON.parse(raw);
                    } catch {
                        continue;
                    }
                    if (normalizeUserId(record?.userId) === normalizedUserId) {
                        keysToDelete.push(key);
                    }
                }
                if (keysToDelete.length > 0) {
                    await deleteRedisKeys(redisClient, keysToDelete);
                    revoked += keysToDelete.length;
                }
            }
        }
        return { revoked };
    } catch (error) {
        const logPayload = {
            userId: normalizedUserId,
            error: error?.message || 'unknown',
        };
        if (!isMemorySessionFallbackAllowed()) {
            logger.error('browser_session.revoke_user_failed_no_fallback', logPayload);
            throw error;
        }
        logger.warn('browser_session.revoke_user_failed', logPayload);
        return { revoked };
    }
}

async function revokeBrowserSessionsForDevices(userId = '', deviceIds = []) {
    const normalizedUserId = normalizeUserId(userId);
    const normalizedDeviceIds = new Set(
        (Array.isArray(deviceIds) ? deviceIds : [deviceIds])
            .map(normalizeText)
            .filter(Boolean)
    );
    if (!normalizedUserId || normalizedDeviceIds.size === 0) return { revoked: 0 };

    let revoked = deleteMemorySessionRecordsForDevices(normalizedUserId, [...normalizedDeviceIds]);
    const storageMode = getStorageMode();
    if (storageMode === 'memory') {
        return { revoked };
    }
    if (storageMode === 'unavailable') {
        const error = new Error('Browser session store unavailable');
        error.code = 'AUTH_SESSION_STORE_UNAVAILABLE';
        logger.error('browser_session.revoke_devices_unavailable', {
            userId: normalizedUserId,
            deviceCount: normalizedDeviceIds.size,
        });
        throw error;
    }

    const redisClient = getRedisClient();
    const userSessionsKey = getUserSessionsKey(normalizedUserId);
    const sessionIdsToRemove = [];
    const keysToDelete = [];

    const collectMatchingSession = async (sessionId, key) => {
        const raw = await redisClient.get(key);
        if (!raw) return;
        let record = null;
        try {
            record = JSON.parse(raw);
        } catch {
            return;
        }
        if (
            normalizeUserId(record?.userId) === normalizedUserId
            && normalizedDeviceIds.has(normalizeText(record?.deviceId))
        ) {
            keysToDelete.push(key);
            if (sessionId) sessionIdsToRemove.push(sessionId);
        }
    };

    try {
        const sessionIds = await redisClient.sMembers(userSessionsKey);
        if (sessionIds && sessionIds.length > 0) {
            for (const sessionId of sessionIds) {
                await collectMatchingSession(sessionId, getRedisKey(sessionId));
            }
        } else if (typeof redisClient.scanIterator === 'function') {
            for await (const key of scanRedisKeys(redisClient, `${SESSION_PREFIX}*`)) {
                const sessionId = key.startsWith(SESSION_PREFIX) ? key.slice(SESSION_PREFIX.length) : '';
                await collectMatchingSession(sessionId, key);
            }
        }

        if (keysToDelete.length > 0) {
            await deleteRedisKeys(redisClient, keysToDelete);
            revoked += keysToDelete.length;
        }
        if (sessionIdsToRemove.length > 0 && typeof redisClient.sRem === 'function') {
            await redisClient.sRem(userSessionsKey, sessionIdsToRemove);
        }
        return { revoked };
    } catch (error) {
        const logPayload = {
            userId: normalizedUserId,
            deviceCount: normalizedDeviceIds.size,
            error: error?.message || 'unknown',
        };
        if (!isMemorySessionFallbackAllowed()) {
            logger.error('browser_session.revoke_devices_failed_no_fallback', logPayload);
            throw error;
        }
        logger.warn('browser_session.revoke_devices_failed', logPayload);
        return { revoked };
    }
}

async function setGlobalSessionRevokedAfter(value = new Date()) {
    const revokedAfterMs = normalizeRevocationMs(value) || Date.now();
    inMemoryGlobalSessionRevokedAfter = revokedAfterMs;
    globalSessionRevocationCacheExpiresAt = Date.now() + GLOBAL_SESSION_REVOCATION_CACHE_MS;

    const redisClient = getRedisClient();
    if (!redisClient) {
        return revokedAfterMs;
    }

    try {
        await redisClient.set(GLOBAL_SESSION_REVOKED_AFTER_KEY, String(revokedAfterMs));
    } catch (error) {
        logger.warn('browser_session.global_revocation_write_failed', {
            error: error?.message || 'unknown',
        });
        if (!isMemorySessionFallbackAllowed()) {
            throw error;
        }
    }

    return revokedAfterMs;
}

async function getGlobalSessionRevokedAfter() {
    const redisClient = getRedisClient();
    if (!redisClient) {
        return inMemoryGlobalSessionRevokedAfter;
    }

    if (Date.now() < globalSessionRevocationCacheExpiresAt) {
        return inMemoryGlobalSessionRevokedAfter;
    }

    try {
        const raw = await redisClient.get(GLOBAL_SESSION_REVOKED_AFTER_KEY);
        const revokedAfterMs = normalizeRevocationMs(raw);
        if (revokedAfterMs) {
            inMemoryGlobalSessionRevokedAfter = Math.max(inMemoryGlobalSessionRevokedAfter, revokedAfterMs);
        }
        globalSessionRevocationCacheExpiresAt = Date.now() + GLOBAL_SESSION_REVOCATION_CACHE_MS;
    } catch (error) {
        logger.warn('browser_session.global_revocation_read_failed', {
            error: error?.message || 'unknown',
        });
        globalSessionRevocationCacheExpiresAt = Date.now() + Math.min(GLOBAL_SESSION_REVOCATION_CACHE_MS, 1000);
        if (!isMemorySessionFallbackAllowed()) {
            throw error;
        }
    }

    return inMemoryGlobalSessionRevokedAfter;
}

async function revokeAllBrowserSessions({ revokedAfter = new Date() } = {}) {
    const revokedAfterMs = await setGlobalSessionRevokedAfter(revokedAfter);
    let revoked = clearMemorySessionRecords();
    const storageMode = getStorageMode();

    if (storageMode === 'memory') {
        return { revoked, revokedAfter: new Date(revokedAfterMs).toISOString() };
    }
    if (storageMode === 'unavailable') {
        const error = new Error('Browser session store unavailable');
        error.code = 'AUTH_SESSION_STORE_UNAVAILABLE';
        logger.error('browser_session.revoke_all_unavailable');
        throw error;
    }

    const redisClient = getRedisClient();
    const keysToDelete = [];

    try {
        if (typeof redisClient.scanIterator !== 'function') {
            throw new Error('Redis scanIterator is unavailable');
        }

        for await (const key of scanRedisKeys(redisClient, `${SESSION_PREFIX}*`)) {
            if (key === GLOBAL_SESSION_REVOKED_AFTER_KEY) continue;
            keysToDelete.push(key);
        }

        if (keysToDelete.length > 0) {
            await deleteRedisKeys(redisClient, keysToDelete);
            revoked += keysToDelete.length;
        }
        return { revoked, revokedAfter: new Date(revokedAfterMs).toISOString() };
    } catch (error) {
        const logPayload = { error: error?.message || 'unknown' };
        if (!isMemorySessionFallbackAllowed()) {
            logger.error('browser_session.revoke_all_failed_no_fallback', logPayload);
            throw error;
        }
        logger.warn('browser_session.revoke_all_failed', logPayload);
        return { revoked, revokedAfter: new Date(revokedAfterMs).toISOString() };
    }
}

const createBrowserSession = async ({
    req = {},
    res = null,
    user = null,
    authUid = '',
    authToken = null,
    deviceMethod = '',
    stepUpUntil = null,
    webAuthnStepUpUntil = null,
    additionalAmr = [],
    riskState = '',
} = {}) => {
    let dpopJwk = null;
    const dpopHeader = req.headers?.dpop || req.headers?.DPoP || (typeof req.get === 'function' ? req.get('DPoP') : '');
    if (dpopHeader) {
        const verification = await verifyDpopProof(req);
        if (verification.success) {
            dpopJwk = verification.jwk;
        } else if (process.env.AUTH_DPOP_REQUIRED === 'true') {
            const err = new Error(`DPoP verification failed: ${verification.reason}`);
            err.statusCode = 401;
            throw err;
        }
    }

    const sessionRecord = await storeSessionRecord(buildBrowserSessionRecord({
        sessionId: generateSessionId(),
        user,
        authUid,
        authToken,
        req,
        deviceMethod,
        stepUpUntil,
        webAuthnStepUpUntil,
        additionalAmr,
        riskState,
        dpopJwk,
    }));

    if (res) {
        setBrowserSessionCookie(res, sessionRecord.sessionId, req, sessionRecord.absoluteExpiresAt);
    }

    return sessionRecord;
};

const rotateBrowserSession = async ({
    req = {},
    res = null,
    currentSession = null,
    user = null,
    authUid = '',
    authToken = null,
    deviceMethod = '',
    stepUpUntil = null,
    webAuthnStepUpUntil = null,
    additionalAmr = [],
    riskState = '',
} = {}) => {
    const previousSession = currentSession || null;
    let dpopJwk = previousSession?.dpopJwk || null;

    const dpopHeader = req.headers?.dpop || req.headers?.DPoP || (typeof req.get === 'function' ? req.get('DPoP') : '');
    if (dpopHeader) {
        const verification = await verifyDpopProof(req, dpopJwk);
        if (verification.success) {
            dpopJwk = verification.jwk;
        } else if (process.env.AUTH_DPOP_REQUIRED === 'true' || dpopJwk) {
            const err = new Error(`DPoP verification failed: ${verification.reason}`);
            err.statusCode = 401;
            throw err;
        }
    }

    const nextSession = await storeSessionRecord(buildBrowserSessionRecord({
        sessionId: generateSessionId(),
        user,
        authUid: authUid || previousSession?.firebaseUid || '',
        authToken,
        req,
        previousSession,
        deviceMethod,
        stepUpUntil,
        webAuthnStepUpUntil,
        additionalAmr,
        riskState,
        dpopJwk,
    }));

    if (previousSession?.sessionId) {
        await revokeBrowserSession(previousSession.sessionId);
    }

    if (res) {
        setBrowserSessionCookie(res, nextSession.sessionId, req, nextSession.absoluteExpiresAt);
    }

    return nextSession;
};

const touchBrowserSession = async (sessionRecord = {}) => {
    if (!sessionRecord?.sessionId) return sessionRecord;

    const lastSeenAt = new Date(sessionRecord.lastSeenAt || 0).getTime();
    if (Number.isFinite(lastSeenAt) && (Date.now() - lastSeenAt) < SESSION_TOUCH_INTERVAL_MS) {
        return sessionRecord;
    }

    const now = Date.now();
    const absoluteExpiresAt = new Date(sessionRecord.absoluteExpiresAt || 0).getTime();
    if (!Number.isFinite(absoluteExpiresAt) || absoluteExpiresAt <= now) {
        return null;
    }

    const lastSeenAtIso = new Date(now).toISOString();
    const idleExpiresAtIso = new Date(Math.min(
        now + SESSION_IDLE_TTL_MS,
        absoluteExpiresAt
    )).toISOString();
    const ttlMs = Math.max(
        Math.min(new Date(idleExpiresAtIso).getTime(), absoluteExpiresAt) - now,
        1
    );
    const storageMode = getStorageMode();

    if (storageMode === 'memory') {
        const latestRecord = readMemorySessionRecord(sessionRecord.sessionId);
        if (!latestRecord) return null;
        const nextRecord = {
            ...latestRecord,
            lastSeenAt: lastSeenAtIso,
            idleExpiresAt: idleExpiresAtIso,
        };
        writeMemorySessionRecord(nextRecord);
        return nextRecord;
    }

    if (storageMode === 'unavailable') {
        const error = new Error('Browser session store unavailable');
        error.code = 'AUTH_SESSION_STORE_UNAVAILABLE';
        throw error;
    }

    const redisClient = getRedisClient();
    try {
        const serializedRecord = await redisClient.eval(
            `
local raw = redis.call('GET', KEYS[1])
if not raw then return false end
local decoded, record = pcall(cjson.decode, raw)
if not decoded or type(record) ~= 'table' then
  redis.call('DEL', KEYS[1])
  return false
end
if record['revokedAt'] ~= nil and record['revokedAt'] ~= cjson.null and tostring(record['revokedAt']) ~= '' then
  return false
end
record['lastSeenAt'] = ARGV[1]
record['idleExpiresAt'] = ARGV[2]
local next = cjson.encode(record)
redis.call('SET', KEYS[1], next, 'PX', ARGV[3])
if ARGV[4] ~= '' then
  redis.call('SADD', KEYS[2], ARGV[4])
  redis.call('PEXPIRE', KEYS[2], ARGV[3])
end
return next
`,
            {
                keys: [
                    getRedisKey(sessionRecord.sessionId),
                    getUserSessionsKey(sessionRecord.userId || '_'),
                ],
                arguments: [
                    lastSeenAtIso,
                    idleExpiresAtIso,
                    String(ttlMs),
                    String(sessionRecord.sessionId),
                ],
            }
        );
        if (!serializedRecord) return null;
        return JSON.parse(String(serializedRecord));
    } catch (error) {
        if (!isMemorySessionFallbackAllowed()) {
            logger.error('browser_session.touch_failed_no_fallback', {
                sessionId: sessionRecord.sessionId,
                error: error?.message || 'unknown',
            });
            throw error;
        }

        logger.warn('browser_session.touch_failed_memory_fallback', {
            sessionId: sessionRecord.sessionId,
            error: error?.message || 'unknown',
        });
        const latestRecord = readMemorySessionRecord(sessionRecord.sessionId) || sessionRecord;
        const nextRecord = {
            ...latestRecord,
            lastSeenAt: lastSeenAtIso,
            idleExpiresAt: idleExpiresAtIso,
        };
        writeMemorySessionRecord(nextRecord);
        return nextRecord;
    }
};

const getBrowserSession = async (sessionId = '') => loadSessionRecord(sessionId);

const getBrowserSessionFromRequest = async (req = {}) => {
    const sessionId = resolveSessionIdFromRequest(req);
    return getBrowserSession(sessionId);
};

const refreshBrowserSession = async ({
    req = {},
    res = null,
    currentSession = null,
    user = null,
    authUid = '',
    authToken = null,
    deviceMethod = '',
    stepUpUntil = null,
    webAuthnStepUpUntil = null,
    additionalAmr = [],
    rotate = false,
    riskState = '',
} = {}) => {
    if (!currentSession) {
        return createBrowserSession({
            req,
            res,
            user,
            authUid,
            authToken,
            deviceMethod,
            stepUpUntil,
            webAuthnStepUpUntil,
            additionalAmr,
            riskState,
        });
    }

    if (rotate) {
        return rotateBrowserSession({
            req,
            res,
            currentSession,
            user,
            authUid,
            authToken,
            deviceMethod,
            stepUpUntil,
            webAuthnStepUpUntil,
            additionalAmr,
            riskState,
        });
    }

    let dpopJwk = currentSession?.dpopJwk || null;
    const dpopHeader = req.headers?.dpop || req.headers?.DPoP || (typeof req.get === 'function' ? req.get('DPoP') : '');
    if (dpopHeader) {
        const verification = await verifyDpopProof(req, dpopJwk);
        if (verification.success) {
            dpopJwk = verification.jwk;
        } else if (process.env.AUTH_DPOP_REQUIRED === 'true' || dpopJwk) {
            const err = new Error(`DPoP verification failed: ${verification.reason}`);
            err.statusCode = 401;
            throw err;
        }
    }

    const nextRecord = await storeSessionRecord(buildBrowserSessionRecord({
        sessionId: currentSession.sessionId,
        user,
        authUid: authUid || currentSession.firebaseUid || '',
        authToken,
        req,
        previousSession: currentSession,
        deviceMethod,
        stepUpUntil,
        webAuthnStepUpUntil,
        additionalAmr,
        riskState,
        dpopJwk,
    }));

    if (res) {
        setBrowserSessionCookie(res, nextRecord.sessionId, req, nextRecord.absoluteExpiresAt);
    }

    return nextRecord;
};

module.exports = {
    isSecureRequest,
    SESSION_COOKIE_NAME,
    SESSION_STEP_UP_TTL_MS,
    clearBrowserSessionCookie,
    MAX_ACTIVE_SESSIONS_PER_USER,
    createBrowserSession,
    enforceSessionCapForUser,
    getBrowserSession,
    getAllTrackedSessionIdsForUser,
    getBrowserSessionFromRequest,
    getGlobalSessionRevokedAfter,
    getCookieOptions,
    listBrowserSessionsForUser,
    loadSessionRecord,
    parseCookies,
    refreshBrowserSession,
    resolveSessionIdFromCookieHeader,
    resolveSessionIdFromRequest,
    revokeAllBrowserSessions,
    downgradeSiblingStepUp,
    revokeBrowserSession,
    revokeBrowserSessionForUserByPublicId,
    revokeOtherBrowserSessionsForUser,
    revokeBrowserSessionsForDevices,
    revokeBrowserSessionsForUser,
    rotateBrowserSession,
    setBrowserSessionCookie,
    setGlobalSessionRevokedAfter,
    touchBrowserSession,
};
