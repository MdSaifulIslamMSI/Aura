const INTERNAL_AUTH_EMAIL_DOMAIN = 'auth.aura.invalid';
const AVATAR_URL_MAX_LENGTH = 2048;
const TRUSTED_SOCIAL_PROVIDER_IDS = new Set([
    'apple.com',
    'facebook.com',
    'github.com',
    'google.com',
    'twitter.com',
    'x.com',
]);

const normalizeEmail = (value) => (
    typeof value === 'string' ? value.trim().toLowerCase() : ''
);

const normalizeUid = (value) => (
    typeof value === 'string' ? value.trim() : ''
);

const normalizeText = (value) => (
    typeof value === 'string' ? value.trim() : ''
);

const PHONE_REGEX = /^\+?\d{10,15}$/;

const normalizePhone = (value) => (
    typeof value === 'string' ? value.trim().replace(/[\s\-()]/g, '') : ''
);

const normalizeAvatarUrl = (value) => {
    const raw = normalizeText(value);
    if (!raw || raw.length > AVATAR_URL_MAX_LENGTH) return '';
    try {
        const parsed = new URL(raw);
        return parsed.protocol === 'https:' ? raw : '';
    } catch {
        return '';
    }
};

const encodeUidForEmail = (uid) => {
    const safeUid = normalizeUid(uid);
    if (!safeUid) return '';
    return Buffer.from(safeUid, 'utf8').toString('base64url');
};

const buildInternalAuthEmail = (uid) => {
    const encodedUid = encodeUidForEmail(uid);
    return encodedUid ? `${encodedUid}@${INTERNAL_AUTH_EMAIL_DOMAIN}` : '';
};

const isInternalAuthEmail = (value) => {
    const email = normalizeEmail(value);
    return Boolean(email) && email.endsWith(`@${INTERNAL_AUTH_EMAIL_DOMAIN}`);
};

const resolvePublicEmail = (value) => (
    isInternalAuthEmail(value) ? '' : normalizeEmail(value)
);

const normalizeProviderIds = (value) => {
    if (!Array.isArray(value)) return [];
    const providerIds = [];
    for (const entry of value) {
        const normalized = normalizeText(entry);
        if (!normalized || normalized.length > 64 || providerIds.includes(normalized)) continue;
        providerIds.push(normalized);
        if (providerIds.length >= 16) break;
    }
    return providerIds;
};

const mergeProviderIds = (...lists) => normalizeProviderIds(
    lists.flatMap((list) => (Array.isArray(list) ? list : []))
);

const resolveProviderIds = ({
    authUser = {},
    authToken = null,
    authSession = null,
} = {}) => {
    const providerIds = [];

    const appendProviderId = (value) => {
        const normalized = normalizeText(value);
        if (normalized && normalized.length <= 64 && !providerIds.includes(normalized) && providerIds.length < 16) {
            providerIds.push(normalized);
        }
    };

    if (Array.isArray(authSession?.providerIds)) {
        authSession.providerIds.forEach(appendProviderId);
    }

    if (Array.isArray(authUser?.providerIds)) {
        authUser.providerIds.forEach(appendProviderId);
    }
    if (Array.isArray(authUser?.providerData)) {
        authUser.providerData.forEach((entry) => appendProviderId(entry?.providerId));
    }

    const firebaseIdentities = authToken?.firebase?.identities;
    if (firebaseIdentities && typeof firebaseIdentities === 'object' && !Array.isArray(firebaseIdentities)) {
        Object.keys(firebaseIdentities).forEach((providerId) => {
            const normalized = normalizeText(providerId).toLowerCase();
            if (normalized === 'email' || normalized === 'phone') return;
            appendProviderId(providerId);
        });
    }

    appendProviderId(authSession?.signInProvider);
    appendProviderId(authUser?.signInProvider);
    appendProviderId(authToken?.firebase?.sign_in_provider);

    return providerIds;
};

const isTrustedSocialProvider = (providerId = '') => (
    TRUSTED_SOCIAL_PROVIDER_IDS.has(normalizeText(providerId).toLowerCase())
);

const shouldTrustProviderVerification = ({
    authUser = {},
    authToken = null,
    authSession = null,
    authUid = '',
    user = null,
} = {}) => {
    const safeUid = normalizeUid(
        authUid
        || authSession?.firebaseUid
        || authUser?.uid
        || authUser?.authUid
        || user?.authUid
    );
    const safeEmail = normalizeEmail(
        authSession?.email
        || authToken?.email
        || authUser?.email
        || user?.email
    );

    if (!safeUid && !safeEmail) {
        return false;
    }

    return resolveProviderIds({ authUser, authToken, authSession }).some(isTrustedSocialProvider);
};

// Synthetic auth objects rebuilt from a stored browser session replay the
// session snapshot taken at login time. They are evidence, but not fresh
// identity-provider claims: a stale session must never override a fresh
// verified token, and a fresh explicit `false` must never be upgraded by a
// stored account flag such as `user.isVerified`.
const SESSION_DERIVED_AUTH_MARKER = Symbol('aura.sessionDerivedAuth');

const markSessionDerivedAuth = (auth = null) => {
    if (!auth || typeof auth !== 'object') return auth;
    Object.defineProperty(auth, SESSION_DERIVED_AUTH_MARKER, {
        value: true,
        enumerable: false,
        configurable: true,
    });
    return auth;
};

const isSessionDerivedAuth = (auth = null) => Boolean(
    auth
    && typeof auth === 'object'
    && auth[SESSION_DERIVED_AUTH_MARKER] === true
);

const resolveEmailVerifiedState = ({
    authUser = {},
    authToken = null,
    authSession = null,
    fallback = false,
} = {}) => {
    const freshClaims = [];
    if (!isSessionDerivedAuth(authToken) && typeof authToken?.email_verified === 'boolean') {
        freshClaims.push(authToken.email_verified);
    }
    if (!isSessionDerivedAuth(authUser) && typeof authUser?.emailVerified === 'boolean') {
        freshClaims.push(authUser.emailVerified);
    }

    if (freshClaims.length > 0) {
        return !freshClaims.includes(false);
    }

    if (typeof authSession?.emailVerified === 'boolean') {
        return authSession.emailVerified;
    }

    if (typeof authUser?.isVerified === 'boolean') {
        return authUser.isVerified;
    }

    return Boolean(fallback);
};

const buildIdentityQuery = ({ email = '', authUid = '' } = {}) => {
    const safeEmail = normalizeEmail(email);
    const safeUid = normalizeUid(authUid);

    if (safeEmail && safeUid) {
        return {
            $or: [
                { authUid: safeUid },
                { email: safeEmail },
            ],
        };
    }

    if (safeUid) {
        return { authUid: safeUid };
    }

    if (safeEmail) {
        return { email: safeEmail };
    }

    return null;
};

module.exports = {
    INTERNAL_AUTH_EMAIL_DOMAIN,
    normalizeEmail,
    normalizeUid,
    normalizeText,
    normalizePhone,
    normalizeAvatarUrl,
    PHONE_REGEX,
    buildInternalAuthEmail,
    isInternalAuthEmail,
    resolvePublicEmail,
    normalizeProviderIds,
    mergeProviderIds,
    resolveProviderIds,
    isTrustedSocialProvider,
    shouldTrustProviderVerification,
    markSessionDerivedAuth,
    isSessionDerivedAuth,
    resolveEmailVerifiedState,
    buildIdentityQuery,
};
