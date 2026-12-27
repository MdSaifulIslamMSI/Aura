const User = require('../models/User');
const AppError = require('../utils/AppError');
const logger = require('../utils/logger');
const { saveAuthProfileSnapshot } = require('./authProfileVault');
const { decryptValue } = require('../models/utils/encryptedField');
const { awardLoyaltyPoints, getRewardSnapshotFromUser } = require('./loyaltyService');
const { normalizePhoneE164 } = require('./sms');
const { inspectOtpFlowToken, verifyOtpFlowToken } = require('../utils/otpFlowToken');
const {
    normalizeEmail,
    normalizeUid,
    normalizeText,
    normalizePhone,
    normalizeAvatarUrl,
    PHONE_REGEX,
    buildInternalAuthEmail,
    isInternalAuthEmail,
    buildIdentityQuery,
    resolvePublicEmail,
    normalizeProviderIds,
    mergeProviderIds,
    resolveProviderIds,
    shouldTrustProviderVerification,
    resolveEmailVerifiedState,
} = require('../utils/authIdentity');
const {
    findPreferredIdentityUserLean,
    findPreferredIdentityUserDocument,
} = require('./authIdentityResolutionService');
const { shouldRequireTrustedDevice } = require('../config/authTrustedDeviceFlags');
const { consumeOtpFlowGrant } = require('./otpFlowGrantService');
const {
    AUTH_ASSURANCE_ACTIONS,
    requireAuthAssurance,
} = require('./authAssurancePolicyService');
const { getRecoveryReadiness } = require('./authRecoveryCodeService');
const { isAdminSubject } = require('./mfaPolicyService');

const PROFILE_PROJECTION = 'name email phone avatar providerIds gender dob bio isAdmin adminRoles isVerified isSeller sellerActivatedAt accountState moderation authAssurance authAssuranceAt trustedDevices recoveryCodeState mfa +loginOtpAssuranceExpiresAt addresses cart wishlist loyalty createdAt';
const AUTH_ONLY_PROJECTION = 'name email phone authUid avatar providerIds isAdmin adminRoles isVerified isSeller sellerActivatedAt accountState moderation authAssurance authAssuranceAt trustedDevices recoveryCodeState mfa +loginOtpAssuranceExpiresAt +authAssuranceAuthTime +otpAssuranceSessionId loyalty createdAt';
const SESSION_PROFILE_PROJECTION = 'name email phone avatar providerIds gender dob bio isAdmin adminRoles isVerified isSeller sellerActivatedAt accountState moderation authAssurance authAssuranceAt trustedDevices recoveryCodeState mfa +loginOtpAssuranceExpiresAt loyalty createdAt';

const LOGIN_ASSURANCE_TTL_MS = 10 * 60 * 1000;
const LOGIN_ASSURANCE_FRESH_AUTH_SECONDS = Math.floor(LOGIN_ASSURANCE_TTL_MS / 1000);
const SENSITIVE_ACTION_FRESH_LOGIN_SECONDS = Math.max(
    Number(process.env.AUTH_SENSITIVE_FRESH_LOGIN_MINUTES || 15) * 60,
    60
);

const ADMIN_ALLOWLIST_MISSING_CODE = 'ADMIN_ALLOWLIST_MISSING';
const ADMIN_ALLOWLIST_DENIED_CODE = 'ADMIN_ALLOWLIST_DENIED';

const parseBooleanEnv = (value, fallback = false) => {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'boolean') return value;
    const normalized = String(value).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
    return fallback;
};

const isProductionEnv = (env = process.env) => String(env.NODE_ENV || '')
    .trim()
    .toLowerCase() === 'production';

const parseAdminAllowlistEmails = (value = '') => new Set(
    String(value || '')
        .split(',')
        .map((entry) => normalizeEmail(entry))
        .filter(Boolean)
);

const resolveAdminAccessState = (user = null, env = process.env) => {
    const productionDefault = isProductionEnv(env);
    const strictAccessEnabled = parseBooleanEnv(env.ADMIN_STRICT_ACCESS_ENABLED, true);
    const required = parseBooleanEnv(env.ADMIN_REQUIRE_ALLOWLIST, productionDefault);
    const allowlist = parseAdminAllowlistEmails(env.ADMIN_ALLOWLIST_EMAILS);
    const configured = allowlist.size > 0;
    const isAdmin = isAdminSubject(user);
    const actorEmail = normalizeEmail(user?.email || '');
    const allowlisted = Boolean(actorEmail && allowlist.has(actorEmail));
    const shouldEnforceOptionalAllowlist = configured || required;

    let locked = false;
    let reason = '';
    let code = '';
    let message = '';

    if (strictAccessEnabled && isAdmin && required && !configured) {
        locked = true;
        reason = 'allowlist_missing';
        code = ADMIN_ALLOWLIST_MISSING_CODE;
        message = 'Admin access is locked: allowlist is not configured';
    } else if (strictAccessEnabled && isAdmin && shouldEnforceOptionalAllowlist && !allowlisted) {
        locked = true;
        reason = 'allowlist_denied';
        code = ADMIN_ALLOWLIST_DENIED_CODE;
        message = 'Admin access denied for this account';
    }

    return {
        strictAccessEnabled,
        required,
        configured,
        allowed: !strictAccessEnabled || !isAdmin || !shouldEnforceOptionalAllowlist || allowlisted,
        locked,
        reason,
        code,
        message,
    };
};

const canonicalizePhone = (value) => {
    const normalized = normalizePhone(value);
    if (!normalized || !PHONE_REGEX.test(normalized)) return '';
    try {
        return normalizePhoneE164(normalized);
    } catch {
        return '';
    }
};

const buildPhoneLookupCandidates = (value) => {
    const candidates = new Set();
    const normalizedInput = normalizePhone(value);
    const canonicalPhone = canonicalizePhone(value);

    if (canonicalPhone) {
        candidates.add(canonicalPhone);
        const canonicalDigits = canonicalPhone.replace(/\D/g, '');
        if (canonicalDigits) {
            candidates.add(canonicalDigits);
            if (canonicalDigits.length > 10) {
                candidates.add(canonicalDigits.slice(-10));
            }
        }
    }

    if (normalizedInput) {
        candidates.add(normalizedInput);
        const normalizedDigits = normalizedInput.replace(/\D/g, '');
        if (normalizedDigits) {
            candidates.add(normalizedDigits);
            if (normalizedDigits.length > 10) {
                candidates.add(normalizedDigits.slice(-10));
            }
        }
    }

    return Array.from(candidates).filter(Boolean);
};

const getDuplicateField = (error) => {
    if (!error || error.code !== 11000) return null;
    if (error.keyPattern?.authUid) return 'authUid';
    if (error.keyPattern?.email) return 'email';
    if (error.keyPattern?.phone) return 'phone';
    return null;
};

const resolveAccountEmail = ({ email = '', authUid = '' } = {}) => (
    normalizeEmail(email) || buildInternalAuthEmail(authUid)
);

const buildUserBootstrapPayload = ({ email, authUid = '', authUser = {} }) => {
    const safeUid = normalizeUid(authUid || authUser.uid || authUser.authUid);
    const safeEmail = resolveAccountEmail({
        email: email || authUser.email,
        authUid: safeUid,
    });
    const safeName = normalizeText(authUser.name || authUser.displayName) || safeEmail.split('@')[0] || 'Aura User';
    const safeAvatar = normalizeAvatarUrl(authUser.avatar || authUser.picture || '');
    const providerIds = resolveProviderIds({ authUser });
    const safePhone = canonicalizePhone(authUser.phone || authUser.phoneNumber || authUser.phone_number || '');

    const setOnInsert = {
        email: safeEmail,
        name: safeName,
        isVerified: safeUid
            ? Boolean(authUser.isVerified ?? authUser.emailVerified ?? true)
            : Boolean(authUser.isVerified ?? authUser.emailVerified),
    };

    if (safeUid) {
        setOnInsert.authUid = safeUid;
    }

    if (safeAvatar) {
        setOnInsert.avatar = safeAvatar;
    }

    if (providerIds.length > 0) {
        setOnInsert.providerIds = providerIds;
    }

    if (safePhone) {
        setOnInsert.phone = safePhone;
    }

    return { safeEmail, safeUid, setOnInsert };
};

const bootstrapUserRecord = async ({ email, authUid = '', authUser = {}, projection = PROFILE_PROJECTION, lean = true }) => {
    const { safeEmail, safeUid, setOnInsert } = buildUserBootstrapPayload({ email, authUid, authUser });
    const identityQuery = buildIdentityQuery({ email: safeEmail, authUid: safeUid });
    if (!identityQuery) return null;

    const queryOptions = {
        returnDocument: 'after',
        upsert: true,
        setDefaultsOnInsert: true,
        projection,
        ...(lean ? { lean: true } : {}),
    };

    try {
        return await User.findOneAndUpdate(
            identityQuery,
            { $setOnInsert: setOnInsert },
            queryOptions
        );
    } catch (error) {
        if (getDuplicateField(error) !== 'phone') {
            throw error;
        }
        const { phone: _phone, ...withoutPhone } = setOnInsert;
        return User.findOneAndUpdate(
            identityQuery,
            { $setOnInsert: withoutPhone },
            queryOptions
        );
    }
};

const ensureUserLean = async ({ email, authUid = '', authUser = {}, projection = PROFILE_PROJECTION }) => {
    const safeUid = normalizeUid(authUid || authUser.uid || authUser.authUid);
    const safeEmail = resolveAccountEmail({
        email: email || authUser.email,
        authUid: safeUid,
    });
    const existing = await findPreferredIdentityUserLean({
        email: safeEmail,
        authUid: safeUid,
        projection,
    });
    if (existing) return existing;

    return bootstrapUserRecord({
        email: safeEmail,
        authUid: safeUid,
        authUser,
        projection,
        lean: true,
    });
};

const ensureUserDocument = async ({ email, authUid = '', authUser = {} }) => {
    const safeUid = normalizeUid(authUid || authUser.uid || authUser.authUid);
    const safeEmail = resolveAccountEmail({
        email: email || authUser.email,
        authUid: safeUid,
    });
    let user = await findPreferredIdentityUserDocument({
        email: safeEmail,
        authUid: safeUid,
    });
    if (user) return user;

    await bootstrapUserRecord({
        email: safeEmail,
        authUid: safeUid,
        authUser,
        projection: '_id',
        lean: true,
    });

    user = await findPreferredIdentityUserDocument({
        email: safeEmail,
        authUid: safeUid,
    });
    return user;
};

const persistAuthSnapshot = async (user) => {
    const publicEmail = resolvePublicEmail(user?.email);
    if (!publicEmail) return;
    await saveAuthProfileSnapshot({
        name: user.name,
        email: publicEmail,
        // .lean() reads carry encrypted phone; decryptValue is a no-op on hydrated docs.
        phone: decryptValue(user.phone),
        avatar: user.avatar || '',
        gender: user.gender || '',
        dob: user.dob || null,
        bio: user.bio || '',
        isVerified: Boolean(user.isVerified),
        isAdmin: Boolean(user.isAdmin),
        isSeller: Boolean(user.isSeller),
    });
};

const toRoleState = (user = null) => ({
    isAdmin: isAdminSubject(user),
    isSeller: Boolean(user?.isSeller),
    isVerified: Boolean(user?.isVerified),
    adminRoles: Array.isArray(user?.adminRoles) ? user.adminRoles : [],
});

const toIsoOrNull = (value) => {
    if (!value) return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

const parseIsoToMillis = (value) => {
    if (!value) return 0;
    const parsed = new Date(value).getTime();
    return Number.isFinite(parsed) ? parsed : 0;
};

const toProfilePayload = (user = null, options = {}) => {
    if (!user) return null;

    const includeCollections = options.includeCollections === true;
    const payload = {
        _id: user._id,
        name: user.name,
        email: resolvePublicEmail(user.email),
        phone: decryptValue(user.phone),
        avatar: user.avatar || '',
        providerIds: normalizeProviderIds(user.providerIds),
        gender: user.gender || '',
        dob: user.dob || null,
        bio: user.bio || '',
        isAdmin: isAdminSubject(user),
        adminRoles: Array.isArray(user.adminRoles) ? user.adminRoles : [],
        isVerified: Boolean(user.isVerified),
        isSeller: Boolean(user.isSeller),
        sellerActivatedAt: user.sellerActivatedAt || null,
        accountState: user.accountState || 'active',
        moderation: {
            warningCount: Number(user.moderation?.warningCount || 0),
            lastWarningAt: user.moderation?.lastWarningAt || null,
            lastWarningReason: user.moderation?.lastWarningReason || '',
            suspensionCount: Number(user.moderation?.suspensionCount || 0),
            suspendedAt: user.moderation?.suspendedAt || null,
            suspendedUntil: user.moderation?.suspendedUntil || null,
            suspensionReason: user.moderation?.suspensionReason || '',
            reactivatedAt: user.moderation?.reactivatedAt || null,
            deletedAt: user.moderation?.deletedAt || null,
            deleteReason: user.moderation?.deleteReason || '',
        },
        loyalty: getRewardSnapshotFromUser(user),
        createdAt: user.createdAt || null,
        updatedAt: user.updatedAt || null,
        version: Number(user.__v || 0),
    };

    if (user.mfa) {
        payload.mfa = {
            enabled: Boolean(user.mfa.enabled),
            defaultMethod: normalizeText(user.mfa.defaultMethod),
            requiredByPolicy: Boolean(user.mfa.requiredByPolicy),
            lastMfaAt: user.mfa.lastMfaAt || null,
            lastMfaMethod: normalizeText(user.mfa.lastMfaMethod),
            totp: {
                enabled: Boolean(user.mfa.totp?.enabled),
                confirmedAt: user.mfa.totp?.confirmedAt || null,
                lastVerifiedAt: user.mfa.totp?.lastVerifiedAt || null,
            },
        };
    }

    if (includeCollections) {
        payload.addresses = user.addresses || [];
        payload.cart = options.cart || user.cart || [];
        payload.wishlist = user.wishlist || [];
    }

    return payload;
};

const buildSessionIdentity = ({
    authUser = {},
    authToken = null,
    authUid = '',
    authSession = null,
    user = null,
} = {}) => {
    const emailVerified = resolveEmailVerifiedState({
        authUser,
        authToken,
        authSession,
        authUid,
        user,
    });
    const email = emailVerified
        ? resolvePublicEmail(authUser.email || authToken?.email || authSession?.email || user?.email)
        : '';
    const phone = canonicalizePhone(authToken?.phone_number || authUser.phoneNumber || authUser.phone || '');
    const providerIds = mergeProviderIds(
        resolveProviderIds({ authUser, authToken, authSession }),
        user?.providerIds
    );

    const toIso = (epochSeconds) => {
        const numeric = Number(epochSeconds || 0);
        if (!Number.isFinite(numeric) || numeric <= 0) return null;
        return new Date(numeric * 1000).toISOString();
    };

    if (authSession?.sessionId) {
        const webAuthnStepUpUntilMs = authSession.webAuthnStepUpUntil
            ? new Date(authSession.webAuthnStepUpUntil).getTime()
            : 0;
        return {
            sessionId: normalizeText(authSession.sessionId),
            uid: normalizeText(authSession.firebaseUid || authUid || authUser.uid),
            email,
            emailVerified,
            displayName: normalizeText(user?.name || authUser.displayName || authUser.name || authToken?.name || authSession.displayName),
            phone: canonicalizePhone(authSession.phoneNumber || authToken?.phone_number || authUser.phoneNumber || authUser.phone || ''),
            providerIds,
            authTime: toIsoOrNull(authSession.authTime) || toIso(authToken?.auth_time),
            issuedAt: toIsoOrNull(authSession.issuedAt) || toIso(authToken?.iat),
            expiresAt: toIsoOrNull(authSession.firebaseExpiresAt) || toIso(authToken?.exp),
            aal: normalizeText(authSession.aal) || 'aal1',
            amr: Array.isArray(authSession.amr) ? authSession.amr : [],
            deviceId: normalizeText(authSession.deviceId),
            deviceMethod: normalizeText(authSession.deviceMethod),
            riskState: normalizeText(authSession.riskState) || 'standard',
            stepUpUntil: toIsoOrNull(authSession.stepUpUntil),
            webAuthnStepUpActive: Number.isFinite(webAuthnStepUpUntilMs)
                && webAuthnStepUpUntilMs > Date.now(),
        };
    }

    return {
        uid: normalizeText(authUid || authUser.uid),
        email,
        emailVerified,
        displayName: normalizeText(user?.name || authUser.displayName || authUser.name || authToken?.name),
        phone: phone || '',
        providerIds,
        authTime: toIso(authToken?.auth_time),
        issuedAt: toIso(authToken?.iat),
        expiresAt: toIso(authToken?.exp),
        webAuthnStepUpActive: false,
    };
};

const toSessionIntelligence = (user = null, session = null) => {
    const assuranceLevel = normalizeText(user?.authAssurance) || 'none';
    const providerIds = Array.isArray(session?.providerIds) ? session.providerIds : [];
    const recoveryReadiness = getRecoveryReadiness(user);
    const adminAccess = resolveAdminAccessState(user);
    const assuranceExpiresAt = toIsoOrNull(user?.loginOtpAssuranceExpiresAt);
    const authTimeMillis = parseIsoToMillis(session?.authTime);
    const stepUpUntilMillis = parseIsoToMillis(session?.stepUpUntil);
    const now = Date.now();
    const authAgeSeconds = authTimeMillis > 0
        ? Math.max(Math.floor((now - authTimeMillis) / 1000), 0)
        : null;
    const stepUpActive = stepUpUntilMillis > now;
    const deviceBound = Boolean(normalizeText(session?.deviceId));
    const strongDeviceBinding = deviceBound && ['browser_key', 'webauthn'].includes(normalizeText(session?.deviceMethod));
    const privilegedAccount = Boolean(isAdminSubject(user) || user?.isSeller);
    const trustedDeviceRequired = shouldRequireTrustedDevice({ user });
    const elevatedAssurance = assuranceLevel === 'password+otp' || normalizeText(session?.aal) === 'aal2' || stepUpActive;
    const freshForSensitiveActions = Boolean(
        stepUpActive
        || (authAgeSeconds !== null && authAgeSeconds <= SENSITIVE_ACTION_FRESH_LOGIN_SECONDS)
    );
    const continuousAccess = Boolean(
        session?.sessionId
        && freshForSensitiveActions
        && (!trustedDeviceRequired || (elevatedAssurance && strongDeviceBinding))
    );

    return {
        assurance: {
            level: assuranceLevel,
            label: assuranceLevel === 'password+otp'
                ? 'Strong verification'
                : assuranceLevel === 'otp'
                    ? 'OTP verified'
                    : assuranceLevel === 'password'
                        ? 'Password verified'
                        : 'Standard session',
            verifiedAt: toIsoOrNull(user?.authAssuranceAt),
            expiresAt: assuranceExpiresAt,
            isRecent: Boolean(
                assuranceExpiresAt
                    ? new Date(assuranceExpiresAt).getTime() > Date.now()
                    : user?.authAssuranceAt
            ),
        },
        readiness: {
            hasVerifiedEmail: Boolean(session?.email && session?.emailVerified),
            hasPhone: Boolean(user?.phone || session?.phone),
            accountState: user?.accountState || 'active',
            isPrivileged: Boolean(isAdminSubject(user) || user?.isSeller),
            hasPasskey: recoveryReadiness.hasPasskey,
            recoveryCodesActiveCount: recoveryReadiness.recoveryCodesActiveCount,
            passkeyRecoveryReady: recoveryReadiness.passkeyRecoveryReady,
            shouldEnrollRecoveryCodes: recoveryReadiness.shouldEnrollRecoveryCodes,
        },
        acceleration: {
            suggestedRoute: providerIds.some((providerId) => /google|facebook|github|twitter|x\.com/i.test(providerId))
                ? 'social'
                : assuranceLevel === 'password+otp'
                    ? 'password+otp'
                    : 'password',
            rememberedIdentifier: Boolean(user?.phone || session?.phone) ? 'email+phone' : 'email',
            suggestedProvider: normalizeText(providerIds[0] || ''),
            providerIds,
        },
        posture: {
            continuousAccess,
            trustedDeviceBound: strongDeviceBinding,
            cryptoDeviceBound: strongDeviceBinding,
            device: {
                id: normalizeText(session?.deviceId),
                method: normalizeText(session?.deviceMethod) || 'none',
            },
            session: {
                cookieBound: Boolean(session?.sessionId),
                riskState: normalizeText(session?.riskState) || 'standard',
                aal: normalizeText(session?.aal) || 'aal1',
                authAgeSeconds,
                freshForSensitiveActions,
                stepUpActive,
                stepUpUntil: session?.stepUpUntil || null,
            },
            policy: {
                privilegedAccount,
                adminAccess,
                elevatedAssurance,
                trustedDeviceRequired,
                sensitiveActionsAllowed: Boolean(
                    freshForSensitiveActions
                    && (!trustedDeviceRequired || strongDeviceBinding)
                    && (!privilegedAccount || elevatedAssurance)
                ),
                reauthRecommended: Boolean(
                    (!freshForSensitiveActions)
                    || (trustedDeviceRequired && !strongDeviceBinding)
                    || (privilegedAccount && !elevatedAssurance)
                ),
            },
        },
        adminAccess,
    };
};

const buildSessionPayload = ({
    authUser = {},
    authToken = null,
    authUid = '',
    authSession = null,
    user = null,
    status = 'authenticated',
    deviceChallenge = null,
    mfaChallenge = null,
    mfaPolicy = null,
    error = null,
} = {}) => {
    const session = buildSessionIdentity({ authUser, authToken, authUid, authSession, user });
    return {
        status,
        deviceChallenge: deviceChallenge || null,
        mfaChallenge: mfaChallenge || null,
        requiresMfa: Boolean(mfaChallenge),
        mfaPolicy: mfaPolicy || null,
        session,
        intelligence: toSessionIntelligence(user, session),
        profile: toProfilePayload(user),
        roles: toRoleState(user),
        error: error ? { message: String(error?.message || error) } : null,
    };
};

const resolveAuthTimeSeconds = (authToken = null) => {
    const authTime = Number(authToken?.auth_time || 0);
    return Number.isFinite(authTime) && authTime > 0 ? authTime : 0;
};

const isFreshLoginAuthTime = (authTimeSeconds) => {
    if (!authTimeSeconds) return false;
    const ageSeconds = Math.floor(Date.now() / 1000) - authTimeSeconds;
    return ageSeconds >= 0 && ageSeconds <= LOGIN_ASSURANCE_FRESH_AUTH_SECONDS;
};

const applyLoginAssuranceToSession = async ({
    user = null,
    flowToken = '',
    authToken = null,
    authUid = '',
    deviceId = '',
    deviceSessionHash = '',
    phone = '',
}) => {
    if (!user?._id || !flowToken) {
        return user;
    }

    const inspectedFlow = inspectOtpFlowToken(flowToken);
    const verifiedFlow = verifyOtpFlowToken({
        token: flowToken,
        expectedPurpose: 'login',
        expectedSubject: user._id,
        expectedSignalBond: {
            ...(inspectedFlow.signalBond.deviceId && deviceId ? { deviceId } : {}),
            ...(inspectedFlow.signalBond.deviceSessionHash && deviceSessionHash ? { deviceSessionHash } : {}),
            ...(inspectedFlow.signalBond.authUid && authUid ? { authUid } : {}),
        },
        expectedNextStep: 'auth-sync',
    });

    const authTimeSeconds = resolveAuthTimeSeconds(authToken);
    const firebaseAuthFresh = isFreshLoginAuthTime(authTimeSeconds);
    if (!firebaseAuthFresh) {
        throw new AppError('Fresh login is required before secure access can be granted.', 401);
    }

    const flowFactor = normalizeText(verifiedFlow.factor || 'otp');
    const verifiedPhone = canonicalizePhone(authToken?.phone_number || '');
    const requestedPhone = canonicalizePhone(phone || user.phone || '');

    if (flowFactor === 'email') {
        if (!verifiedPhone) {
            throw new AppError('Firebase phone verification is required before completing secure sign-in.', 403);
        }
        if (requestedPhone && verifiedPhone !== requestedPhone) {
            throw new AppError('Verified phone number does not match the requested login phone.', 403);
        }
    }

    requireAuthAssurance({
        action: AUTH_ASSURANCE_ACTIONS.AUTH_SYNC_ELEVATED_LOGIN,
        user,
        flow: verifiedFlow,
        authToken,
        deviceSessionHash,
        firebaseAuthFresh,
    });

    const now = new Date();

    await consumeOtpFlowGrant({
        tokenId: verifiedFlow.tokenId,
        userId: user._id,
        purpose: verifiedFlow.purpose,
        factor: verifiedFlow.factor,
        nextStep: verifiedFlow.nextStep,
    });

    return User.findOneAndUpdate(
        { _id: user._id },
        {
            $set: {
                authAssurance: 'password+otp',
                authAssuranceAt: now,
                authAssuranceAuthTime: authTimeSeconds,
                loginEmailOtpVerifiedAt: null,
                loginOtpVerifiedAt: now,
                loginOtpAssuranceExpiresAt: new Date(now.getTime() + LOGIN_ASSURANCE_TTL_MS),
                ...(flowFactor === 'email' && verifiedPhone ? { phone: requestedPhone || verifiedPhone } : {}),
            },
        },
        {
            returnDocument: 'after',
            projection: AUTH_ONLY_PROJECTION,
            lean: true,
        }
    );
};

const syncAuthenticatedUser = async ({
    authUser = {},
    email: bodyEmail,
    name,
    phone,
    avatar,
    awardLoginPoints = true,
}) => {
    const authUid = normalizeUid(authUser?.uid || authUser?.authUid);
    const tokenEmail = normalizeEmail(authUser?.email);
    const providerEmail = isInternalAuthEmail(tokenEmail) ? '' : tokenEmail;
    const requestEmail = normalizeEmail(bodyEmail);
    const normalizedName = normalizeText(name);
    // Provider avatar comes from the server-resolved identity first. The body
    // avatar is only a display fallback for providers whose token/Admin SDK
    // record omitted a photo (for example an X sign-in without email or photo).
    const providerAvatar = normalizeAvatarUrl(authUser?.avatar || authUser?.picture || '')
        || normalizeAvatarUrl(avatar);
    const resolvedProviderIds = resolveProviderIds({ authUser });
    const hasPhoneInput = phone !== undefined && phone !== null && String(phone).trim() !== '';
    const trustProviderVerification = shouldTrustProviderVerification({ authUser, authUid });
    const emailVerified = resolveEmailVerifiedState({ authUser, authUid });
    const verifiedProviderEmail = emailVerified ? providerEmail : '';
    const hasProviderEmail = Boolean(verifiedProviderEmail);
    const accountEmail = resolveAccountEmail({ email: verifiedProviderEmail, authUid });
    const accountVerified = emailVerified || Boolean(
        authUid && (!providerEmail || trustProviderVerification)
    );

    if (!accountEmail) {
        throw new AppError('Authenticated account is missing identity', 400);
    }
    if (requestEmail && hasProviderEmail && requestEmail !== providerEmail) {
        throw new AppError('Email in request does not match authenticated account', 400);
    }
    if (!accountVerified) {
        throw new AppError('Email verification is required before session sync', 403);
    }

    let normalizedPhone = '';
    if (hasPhoneInput) {
        if (typeof phone !== 'string') {
            throw new AppError('Phone number must be a string', 400);
        }
        normalizedPhone = canonicalizePhone(phone);
        if (!normalizedPhone) {
            throw new AppError('Valid phone number is required', 400);
        }

        const phoneConflict = await User.findOne(
            {
                email: { $ne: accountEmail },
                phone: { $in: buildPhoneLookupCandidates(normalizedPhone) },
            },
            'email phone'
        ).lean();

        if (phoneConflict) {
            throw new AppError('Phone number is already linked to another account', 409);
        }
    }

    let user;
    try {
        const fallbackName = normalizedName || normalizeText(authUser?.name || authUser?.displayName) || accountEmail.split('@')[0] || 'Aura User';
        const setPayload = {
            name: fallbackName,
            isVerified: accountVerified,
        };
        const preferredUser = await findPreferredIdentityUserLean({
            email: accountEmail,
            authUid,
            projection: AUTH_ONLY_PROJECTION,
        });
        const mergedProviderIds = mergeProviderIds(resolvedProviderIds, preferredUser?.providerIds);
        if (mergedProviderIds.length > 0) {
            setPayload.providerIds = mergedProviderIds;
        }
        // Never overwrite an avatar the user already has (custom upload or a
        // previously persisted provider photo); only backfill an empty profile.
        if (providerAvatar && !normalizeText(preferredUser?.avatar || '')) {
            setPayload.avatar = providerAvatar;
        }

        // SECURITY (pre-claim takeover, CWE-284/CWE-290): the public signup OTP
        // send (otpController.sendOtp purpose=signup) upserts { email, phone }
        // stubs without any ownership proof, so an unverified, authUid-less
        // stub may carry an attacker-chosen phone. When a verified-email
        // identity claims such a stub, the never-verified phone must not
        // survive onto the now-verified account: the phone-keyed
        // forgot-password flow would otherwise deliver the victim's reset
        // code to the attacker's phone.
        if (
            preferredUser?._id
            && !preferredUser.isVerified
            && !normalizeUid(preferredUser.authUid)
        ) {
            setPayload.phone = '';
        }

        // SECURITY (BUG-R2-C2-A2-H2): refuse BEFORE writing anything. The re-bind
        // guard further down runs after the $set, so without this a rejected
        // recycled-email request would still overwrite the foreign account's name
        // and isVerified — a partial write on a request that ends in a 409. The
        // resolver already filters these records out of selection; this keeps the
        // explicit re-link refusal intact for callers that reach here directly.
        if (
            preferredUser?._id
            && authUid
            && normalizeUid(preferredUser.authUid)
            && normalizeUid(preferredUser.authUid) !== normalizeUid(authUid)
            && !isInternalAuthEmail(preferredUser.email)
        ) {
            throw new AppError(
                'This account is already linked to another sign-in identity. Contact support to re-link it.',
                409
            );
        }

        if (hasPhoneInput) {
            setPayload.phone = normalizedPhone;
        }

        if (preferredUser?._id) {
            user = await User.findOneAndUpdate(
                { _id: preferredUser._id },
                { $set: setPayload },
                {
                    returnDocument: 'after',
                    projection: AUTH_ONLY_PROJECTION,
                    lean: true,
                }
            );
        } else {
            user = await User.findOneAndUpdate(
                buildIdentityQuery({ email: accountEmail, authUid }),
                { $set: setPayload, $setOnInsert: { email: accountEmail, ...(authUid ? { authUid } : {}) } },
                {
                    returnDocument: 'after',
                    upsert: true,
                    setDefaultsOnInsert: true,
                    projection: AUTH_ONLY_PROJECTION,
                    lean: true,
                }
            );
        }
    } catch (error) {
        if (getDuplicateField(error) === 'phone') {
            throw new AppError('Phone number is already linked to another account', 409);
        }
        if (getDuplicateField(error) === 'authUid' || getDuplicateField(error) === 'email') {
            throw new AppError('This social account is already linked to another profile', 409);
        }
        throw error;
    }

    if (user && authUid && user.authUid !== authUid) {
        try {
            // SECURITY (defense in depth): never re-bind an account that
            // already carries a different live authUid and a public email.
            // Such records are stale-email snapshots of another user;
            // re-linking them by email match alone is account theft (the new
            // identity merely owns a recycled address). Claiming stays
            // allowed for unbound accounts (authUid absent) and internal-email
            // stubs, which the selection-layer guard already enforces.
            if (user.authUid && !isInternalAuthEmail(user.email)) {
                throw new AppError('This account is already linked to another sign-in identity. Contact support to re-link it.', 409);
            }
            const conflictingAuthUidOwner = await User.findOne(
                { authUid },
                '_id email authUid isAdmin adminRoles isSeller isVerified loyalty createdAt'
            ).lean();

            if (conflictingAuthUidOwner && String(conflictingAuthUidOwner._id) !== String(user._id)) {
                const canTransferAuthUid = hasProviderEmail
                    && normalizeEmail(user.email) === accountEmail
                    && isInternalAuthEmail(conflictingAuthUidOwner.email);

                if (!canTransferAuthUid) {
                    throw new AppError('This social account is already linked to another profile', 409);
                }

                await User.updateOne(
                    { _id: conflictingAuthUidOwner._id },
                    { $unset: { authUid: 1 } }
                );
            }

            user = await User.findOneAndUpdate(
                { _id: user._id },
                { $set: { authUid } },
                {
                    returnDocument: 'after',
                    projection: AUTH_ONLY_PROJECTION,
                    lean: true,
                }
            );
        } catch (error) {
            if (getDuplicateField(error) === 'authUid') {
                throw new AppError('This social account is already linked to another profile', 409);
            }
            throw error;
        }
    }

    if (user && hasProviderEmail && user.email !== accountEmail) {
        try {
            user = await User.findOneAndUpdate(
                { _id: user._id },
                { $set: { email: accountEmail } },
                {
                    returnDocument: 'after',
                    projection: AUTH_ONLY_PROJECTION,
                    lean: true,
                }
            );
        } catch (error) {
            if (getDuplicateField(error) === 'email') {
                throw new AppError('This social account is already linked to another profile', 409);
            }
            throw error;
        }
    }

    if (!user) {
        throw new AppError('Unable to initialize user profile', 500);
    }

    if (awardLoginPoints) {
        try {
            await awardLoyaltyPoints({
                userId: user._id,
                action: 'daily_login',
            });
            user = await User.findById(user._id, AUTH_ONLY_PROJECTION).lean();
        } catch (rewardError) {
            logger.warn('loyalty.daily_login_award_failed', {
                email: accountEmail,
                userId: String(user._id || ''),
                error: rewardError.message,
            });
        }
    }

    await persistAuthSnapshot(user);
    return user;
};

const resolveAuthenticatedSession = async ({
    authUser = {},
    authToken = null,
    authUid = '',
    authSession = null,
}) => {
    const resolvedAuthUid = normalizeUid(authUid || authUser?.uid);
    const emailVerified = resolveEmailVerifiedState({
        authUser,
        authToken,
        authSession,
        authUid: resolvedAuthUid,
    });
    const email = resolveAccountEmail({
        email: emailVerified ? authToken?.email || authUser?.email : '',
        authUid: resolvedAuthUid,
    });
    if (!email && !resolvedAuthUid) {
        throw new AppError('Authenticated account is missing identity', 401);
    }

    const user = await ensureUserLean({
        email,
        authUid: resolvedAuthUid,
        authUser,
        projection: SESSION_PROFILE_PROJECTION,
    });

    if (!user) {
        throw new AppError('Unable to recover user session', 500);
    }

    await persistAuthSnapshot(user);

    return {
        user,
        payload: buildSessionPayload({
            authUser: {
                ...authUser,
                email: resolvePublicEmail(email),
            },
            authToken,
            authUid: resolvedAuthUid,
            authSession,
            user,
        }),
    };
};

module.exports = {
    PROFILE_PROJECTION,
    AUTH_ONLY_PROJECTION,
    SESSION_PROFILE_PROJECTION,
    PHONE_REGEX,
    normalizePhone,
    normalizeText,
    normalizeEmail,
    getDuplicateField,
    bootstrapUserRecord,
    ensureUserLean,
    ensureUserDocument,
    persistAuthSnapshot,
    toRoleState,
    toProfilePayload,
    toSessionIntelligence,
    buildSessionPayload,
    syncAuthenticatedUser,
    resolveAuthenticatedSession,
    applyLoginAssuranceToSession,
};
