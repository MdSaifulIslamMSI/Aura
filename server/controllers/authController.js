const asyncHandler = require('express-async-handler');
const firebaseAdmin = require('../config/firebase');
const User = require('../models/User');
const {
    buildSessionPayload,
    persistAuthSnapshot,
    resolveAuthenticatedSession,
    syncAuthenticatedUser,
    applyLoginAssuranceToSession,
} = require('../services/authSessionService');
const { normalizePhoneE164 } = require('../services/sms');
const { invalidateUserCache, invalidateUserCacheByEmail } = require('../middleware/authMiddleware');
const AppError = require('../utils/AppError');
const {
    TRUSTED_DEVICE_SESSION_HEADER,
    extractTrustedDeviceChallengePayload,
    extractTrustedDeviceContext,
    getTrustedDeviceRegistration,
    getTrustedDeviceSessionToken,
    issueTrustedDeviceBootstrapChallenge,
    hashTrustedDeviceSessionToken,
    issueTrustedDeviceChallenge,
    resolveTrustedDeviceBootstrapSignal,
    shouldReproveTrustedDeviceSession,
    verifyTrustedDeviceChallenge,
    verifyTrustedDeviceSession,
} = require('../services/trustedDeviceChallengeService');
const {
    SESSION_STEP_UP_TTL_MS,
    clearBrowserSessionCookie,
    downgradeSiblingStepUp,
    getBrowserSessionFromRequest,
    refreshBrowserSession,
    revokeBrowserSession,
} = require('../services/browserSessionService');
const {
    buildAuthorizationUrl: buildDuoAuthorizationUrl,
    clearStateCookie: clearDuoStateCookie,
    consumeState: consumeDuoState,
    exchangeCodeForClaims: exchangeDuoCodeForClaims,
} = require('../services/duoOidcService');
const {
    buildAuthorizationUrl: buildKeycloakAuthorizationUrl,
    clearStateCookie: clearKeycloakStateCookie,
    consumeState: consumeKeycloakState,
    exchangeCodeForAuthContext: exchangeKeycloakCodeForAuthContext,
} = require('../services/auth/keycloakOidcService');
const {
    DUO_STEP_UP_ACTIONS,
    assertDuoStepUpReady,
    buildDuoStepUpState,
    requireDuoStepUp,
} = require('../services/duoStepUpService');
const { inspectOtpFlowToken, issueOtpFlowToken } = require('../utils/otpFlowToken');
const { registerOtpFlowGrant } = require('../services/otpFlowGrantService');
const {
    consumeRecoveryCodeForPasswordReset,
    generateRecoveryCodesForUser,
    getPasskeyCount,
} = require('../services/authRecoveryCodeService');
const {
    normalizeEmail,
    normalizeAvatarUrl,
    mergeProviderIds,
    resolveProviderIds,
    resolveEmailVerifiedState,
    markSessionDerivedAuth,
    isSessionDerivedAuth,
} = require('../utils/authIdentity');
const { shouldRequireTrustedDevice } = require('../config/authTrustedDeviceFlags');
const { getLoginRuntimeEnforcementPolicy } = require('../config/loginRuntimeEnforcementPolicy');
const { RISK_LEVELS, evaluateLoginRisk } = require('../services/authRiskEngineService');
const {
    ATTESTATION_COOKIE_NAME,
    attestationCookieOptions,
    buildDeviceFingerprintAttestation,
} = require('../services/deviceFingerprintAttestationService');
const {
    evaluateBehaviorSignals,
    recordAuthObservation,
} = require('../services/authBehaviorBaselineService');
const { extractTrustedLoginRiskSignals } = require('../services/authRiskSignalService');
const { recordAuthSecurityEvent, resolvePersistedAssuranceVerdict } = require('../services/authSecurityTelemetryService');
const { evaluateGeoVelocity } = require('../services/authGeoVelocityService');
const { notifyNewDeviceSignIn } = require('../services/authNewDeviceAlertService');
const {
    startTrafficBudgetCommit,
} = require('../middleware/requestTimeouts');
const { isEnabled: isEmergencyFlagEnabled } = require('../services/emergencyControlService');
const { createMfaChallenge } = require('../services/mfaChallengeService');
const {
    verifyDesktopOwnerAccessAssertion,
} = require('../services/desktopOwnerAccessService');
const {
    createDesktopHandoffAssuranceGrant,
    consumeDesktopHandoffAssuranceGrant,
    inspectDesktopHandoffAssurance,
} = require('../services/desktopHandoffAssuranceService');
const {
    buildPublicMfaPolicy,
    buildDesktopHandoffMfaMarker,
    DESKTOP_HANDOFF_STEP_UP_SENTINEL,
    evaluateLogin: evaluateMfaLoginPolicy,
    isEligiblePasskeyMfaDevice,
    isAdminSubject,
} = require('../services/mfaPolicyService');
const LOGIN_ASSURANCE_TTL_MS = 10 * 60 * 1000;
const PHONE_FACTOR_ASSURANCE_TTL_MS = 10 * 60 * 1000;
const LOGIN_ASSURANCE_FRESH_AUTH_SECONDS = Math.floor(LOGIN_ASSURANCE_TTL_MS / 1000);
const GENERIC_PHONE_FACTOR_VERIFICATION_MESSAGE = 'If account details are valid, verification will proceed.';
const RECOVERY_CODE_VERIFICATION_MIN_MS = process.env.NODE_ENV === 'test' ? 0 : 350;
const LOGIN_RISK_STATE_HIGH = 'login_risk_high';
const MFA_METHOD_REQUIRED_CODE = 'MFA_METHOD_REQUIRED';
const MFA_METHOD_REQUIRED_MESSAGE = 'MFA is required but no allowed verification method is available.';
const DUO_STEP_UP_ACTION_SET = new Set(Object.values(DUO_STEP_UP_ACTIONS));
const DESKTOP_HANDOFF_REQUEST_ID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const resolveFreshLoginAuthTimeSeconds = (authToken = null) => {
    const authTime = Number(authToken?.auth_time || 0);
    if (!Number.isFinite(authTime) || authTime <= 0) return 0;

    const ageSeconds = Math.floor(Date.now() / 1000) - authTime;
    return ageSeconds >= 0 && ageSeconds <= LOGIN_ASSURANCE_FRESH_AUTH_SECONDS
        ? authTime
        : 0;
};

const normalizeDuoStepUpAction = (value) => {
    const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return DUO_STEP_UP_ACTION_SET.has(normalized)
        ? normalized
        : DUO_STEP_UP_ACTIONS.ADMIN_SENSITIVE;
};

const normalizeRelativeReturnTo = (value) => {
    const normalized = typeof value === 'string' ? value.trim() : '';
    if (!normalized || !normalized.startsWith('/') || normalized.startsWith('//')) {
        return '/';
    }
    if (normalized.startsWith('/api/')) {
        return '/';
    }
    return normalized;
};

const buildPublicTrustedDeviceChallenge = ({ challenge = null, user = null } = {}) => {
    if (!challenge || typeof challenge !== 'object') return null;

    const adminAudience = isAdminSubject(user);
    const normalizedScope = String(challenge.scope || '').trim();
    const publicChallenge = { ...challenge };
    delete publicChallenge.scope;
    return {
        ...publicChallenge,
        ...(normalizedScope ? { scope: normalizedScope } : {}),
        audience: adminAudience ? 'admin' : 'public',
        purpose: 'sign_in',
        surface: 'authentication',
        requiredAssurance: 'device_proof',
        ...(adminAudience ? { nextAssurance: 'admin_passkey' } : {}),
        blocking: true,
        exitMode: 'sign_out',
    };
};

const buildLoginMfaPresentation = (mfaPolicy = {}) => {
    const role = String(mfaPolicy?.role || '').trim().toLowerCase();
    const adminAudience = role === 'admin' || role === 'super_admin';
    const allowedMethods = Array.isArray(mfaPolicy?.allowedMethods)
        ? mfaPolicy.allowedMethods.map((method) => String(method || '').trim().toLowerCase()).filter(Boolean)
        : [];
    const passkeyOnly = allowedMethods.length > 0
        && allowedMethods.every((method) => method === 'passkey');
    const adminPasskeyRequired = adminAudience && passkeyOnly;

    return {
        audience: adminAudience ? 'admin' : 'public',
        surface: 'authentication',
        presentationPurpose: 'sign_in',
        blocking: true,
        requiredAssurance: adminPasskeyRequired ? 'admin_passkey' : 'mfa',
        ...(adminAudience && !adminPasskeyRequired ? { nextAssurance: 'admin_passkey' } : {}),
    };
};

const resolveFrontendBaseUrl = () => {
    const candidates = [
        process.env.FRONTEND_URL,
        process.env.APP_PUBLIC_URL,
        process.env.VERCEL_FRONTEND_URL,
        process.env.NETLIFY_FRONTEND_URL,
        process.env.AWS_FRONTEND_URL,
    ];
    const selected = candidates.find((value) => typeof value === 'string' && value.trim());
    return selected ? selected.trim().replace(/\/+$/, '') : '';
};

const buildDuoFrontendRedirect = ({ returnTo = '/', status = 'success', reason = '' } = {}) => {
    const safeReturnTo = normalizeRelativeReturnTo(returnTo);
    const baseUrl = resolveFrontendBaseUrl();
    const redirectUrl = new URL(safeReturnTo, baseUrl || 'http://aura.local');
    redirectUrl.searchParams.set('duo', status);
    if (reason) {
        redirectUrl.searchParams.set('reason', reason);
    }
    const pathWithQuery = `${redirectUrl.pathname}${redirectUrl.search}${redirectUrl.hash}`;
    return baseUrl ? `${baseUrl}${pathWithQuery}` : pathWithQuery;
};

const buildEnterpriseFrontendRedirect = ({ returnTo = '/', status = 'success', reason = '' } = {}) => {
    const safeReturnTo = normalizeRelativeReturnTo(returnTo);
    const baseUrl = resolveFrontendBaseUrl();
    const redirectUrl = new URL(safeReturnTo, baseUrl || 'http://aura.local');
    redirectUrl.searchParams.set('enterprise', status);
    if (reason) {
        redirectUrl.searchParams.set('reason', reason);
    }
    const pathWithQuery = `${redirectUrl.pathname}${redirectUrl.search}${redirectUrl.hash}`;
    return baseUrl ? `${baseUrl}${pathWithQuery}` : pathWithQuery;
};

const canonicalizePhone = (value) => {
    try {
        return normalizePhoneE164(value);
    } catch {
        return '';
    }
};

const normalizePhoneFactorPurpose = (value) => {
    const normalized = String(value || '').trim().toLowerCase();
    if (['signup', 'forgot-password'].includes(normalized)) {
        return normalized;
    }
    return '';
};

const phoneFactorFlowError = () => new AppError(GENERIC_PHONE_FACTOR_VERIFICATION_MESSAGE, 403);

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitForRecoveryCodeVerificationWindow = async (startedAt) => {
    const elapsedMs = Date.now() - startedAt;
    const remainingMs = RECOVERY_CODE_VERIFICATION_MIN_MS - elapsedMs;
    if (remainingMs > 0) {
        await wait(remainingMs);
    }
};

const hasFreshPasskeySession = (req = {}) => {
    const deviceMethod = String(req.authSession?.deviceMethod || '').trim().toLowerCase();
    const amr = Array.isArray(req.authSession?.amr)
        ? req.authSession.amr.map((entry) => String(entry || '').trim().toLowerCase())
        : [];
    const webAuthnStepUpUntilMs = req.authSession?.webAuthnStepUpUntil
        ? new Date(req.authSession.webAuthnStepUpUntil).getTime()
        : 0;

    return (deviceMethod === 'webauthn' || amr.includes('webauthn'))
        && Number.isFinite(webAuthnStepUpUntilMs)
        && webAuthnStepUpUntilMs > Date.now();
};

const BOOTSTRAP_CHALLENGE_SCOPE_OTP_SEND_LOGIN = 'otp-send:login';
const BOOTSTRAP_CHALLENGE_SCOPE_OTP_SEND_FORGOT_PASSWORD = 'otp-send:forgot-password';
const BOOTSTRAP_CHALLENGE_SCOPE_PHONE_FACTOR_FORGOT_PASSWORD = 'phone-factor:forgot-password';
const BOOTSTRAP_CHALLENGE_SCOPE_RESET_PASSWORD = 'reset-password';
const ALLOWED_BOOTSTRAP_CHALLENGE_SCOPES = new Set([
    BOOTSTRAP_CHALLENGE_SCOPE_OTP_SEND_LOGIN,
    BOOTSTRAP_CHALLENGE_SCOPE_OTP_SEND_FORGOT_PASSWORD,
    BOOTSTRAP_CHALLENGE_SCOPE_PHONE_FACTOR_FORGOT_PASSWORD,
    BOOTSTRAP_CHALLENGE_SCOPE_RESET_PASSWORD,
]);

const normalizeBootstrapChallengeScope = (value) => {
    const normalized = String(value || '').trim().toLowerCase();
    return ALLOWED_BOOTSTRAP_CHALLENGE_SCOPES.has(normalized) ? normalized : '';
};

const resolveVerifiedAtMillis = (value) => {
    if (!value) return 0;
    const resolved = new Date(value).getTime();
    return Number.isFinite(resolved) ? resolved : 0;
};

const buildTrustedDeviceBootstrapSignal = async ({
    req,
    user,
    scope = '',
}) => {
    return resolveTrustedDeviceBootstrapSignal({
        req,
        user,
        challengePayload: extractTrustedDeviceChallengePayload(req.body || {}),
        expectedScope: scope,
        requireFreshProof: true,
    });
};

const resolveBootstrapChallengeUser = async ({
    scope = '',
    email = '',
    phone = '',
    flowToken = '',
}) => {
    if (scope === BOOTSTRAP_CHALLENGE_SCOPE_RESET_PASSWORD) {
        try {
            const inspectedFlow = inspectOtpFlowToken(flowToken);
            if (inspectedFlow.purpose !== 'forgot-password') {
                return null;
            }

            const user = await User.findById(inspectedFlow.sub, 'email phone isVerified trustedDevices').lean();
            return user?.isVerified ? user : null;
        } catch {
            return null;
        }
    }

    if (!email) {
        return null;
    }

    const user = await User.findOne(
        { email, isVerified: true },
        'email phone isVerified trustedDevices'
    ).lean();

    if (!user?.isVerified) {
        return null;
    }

    if (phone) {
        const storedPhone = canonicalizePhone(user.phone || '');
        if (storedPhone && storedPhone !== phone) {
            return null;
        }
    }

    return user;
};

const requestBootstrapDeviceChallenge = asyncHandler(async (req, res) => {
    const scope = normalizeBootstrapChallengeScope(req.body?.scope);
    if (!scope) {
        throw new AppError('Invalid trusted device bootstrap scope.', 400);
    }

    const email = normalizeEmail(req.body?.email);
    const phone = canonicalizePhone(req.body?.phone);
    const flowToken = typeof req.body?.flowToken === 'string'
        ? req.body.flowToken.trim()
        : '';
    const user = await resolveBootstrapChallengeUser({
        scope,
        email,
        phone,
        flowToken,
    });

    const issuedDeviceChallenge = user
        ? await issueTrustedDeviceBootstrapChallenge({
            req,
            user,
            scope,
        })
        : null;
    const deviceChallenge = buildPublicTrustedDeviceChallenge({
        challenge: issuedDeviceChallenge,
        user,
    });

    if (deviceChallenge) {
        recordAuthSecurityEvent({
            event: 'trusted_device_challenge',
            outcome: 'issued',
            reason: 'none',
            surface: 'trusted_device',
            req,
            meta: { scope },
        });
    }

    res.json({
        success: true,
        deviceChallenge: deviceChallenge || null,
    });
});

const resolveTrustedDeviceSessionToken = (req = {}) => String(
    req.get?.(TRUSTED_DEVICE_SESSION_HEADER)
    || req.headers?.[TRUSTED_DEVICE_SESSION_HEADER]
    || ''
).trim();

const shouldEnforceRuntimeRiskSessionStepUp = (req = {}) => (
    String(req.authSession?.riskState || '').trim().toLowerCase() === LOGIN_RISK_STATE_HIGH
    && getLoginRuntimeEnforcementPolicy().riskEngineEnforced
);

const resolveLoginRiskInputs = ({ req = {}, user = null } = {}) => {
    const { deviceId } = extractTrustedDeviceContext(req);
    const riskSignal = extractTrustedLoginRiskSignals(req, { deviceId });
    const runtimeSignals = riskSignal.signals || {};

    return {
        user,
        deviceId,
        recentFailureCount: runtimeSignals.recentFailureCount,
        ipReputation: runtimeSignals.ipReputation,
        impossibleTravel: runtimeSignals.impossibleTravel,
        emailVerified: resolveEmailVerifiedState({
            authUser: req.authIdentity || null,
            authToken: req.authToken || null,
            authSession: req.authSession || null,
            fallback: user?.isVerified === true,
        }),
        trustedDeviceRequired: shouldRequireTrustedDevice({ user }),
        riskSignal,
    };
};

const evaluateRuntimeLoginRisk = async ({ req = {}, user = null } = {}) => {
    const policy = getLoginRuntimeEnforcementPolicy();
    if (policy.riskEngineMode === 'off') {
        return {
            policy,
            risk: null,
            forceStepUp: false,
            riskState: 'standard',
            stepUpReason: '',
        };
    }

    const { riskSignal, ...riskInputs } = resolveLoginRiskInputs({ req, user });
    const uid = req.authUid || req.authToken?.uid || user?._id || '';
    const baseline = await recordAuthObservation({ uid, ip: req.ip || '' })
        .then(() => evaluateBehaviorSignals({ uid }))
        .catch(() => ({ enabled: false, distinctIpCount: 0, attempts15m: 0 }));
    // Server-side impossible travel (A2): CloudFront viewer-country against
    // the user's last-seen geography. OR-ed with the edge/client signal so a
    // missing producer can never clear a real detection.
    const geoVelocity = await evaluateGeoVelocity({ uid, req })
        .catch(() => ({ impossibleTravel: false, previous: null }));
    const risk = evaluateLoginRisk({
        ...riskInputs,
        impossibleTravel: Boolean(riskInputs.impossibleTravel || geoVelocity.impossibleTravel),
        distinctIpCount: baseline.distinctIpCount,
    });
    const forceStepUp = Boolean(
        policy.riskEngineEnforced
        && risk.requireStepUp
        && risk.level === RISK_LEVELS.HIGH
    );
    // Deny-on-denylist: an enforced block verdict refuses the login outright
    // instead of merely challenging. Monitor mode still only observes.
    const forceBlock = Boolean(
        policy.riskEngineEnforced
        && risk.block
    );
    const stepUpReason = risk.block ? 'login_risk_block' : 'login_risk_high';

    recordAuthSecurityEvent({
        event: 'login_risk',
        outcome: forceBlock ? 'blocked' : (forceStepUp ? 'required' : 'success'),
        reason: forceBlock ? 'blocked' : (forceStepUp ? 'required' : 'none'),
        surface: 'auth',
        req,
        level: (forceBlock || forceStepUp) ? 'warn' : 'info',
        meta: {
            mode: policy.riskEngineMode,
            enforced: policy.riskEngineEnforced,
            stepUpReason: forceStepUp ? stepUpReason : '',
            score: risk.score,
            riskLevel: risk.level,
            requireStepUp: risk.requireStepUp,
            blockRecommended: risk.block,
            reasons: risk.reasons,
            knownDevice: risk.knownDevice,
            signalSource: riskSignal.source,
            signalTrusted: riskSignal.trusted,
            ignoredUntrustedSignals: riskSignal.ignoredUntrustedHeaders,
            signalTrustReason: riskSignal.reason,
            behaviorBaseline: {
                enabled: baseline.enabled,
                distinctIpCount: baseline.distinctIpCount,
                attempts15m: baseline.attempts15m,
            },
            geoVelocity: {
                impossibleTravel: geoVelocity.impossibleTravel,
            },
        },
    });

    return {
        policy,
        risk,
        forceStepUp,
        forceBlock,
        riskState: forceStepUp ? LOGIN_RISK_STATE_HIGH : 'standard',
        stepUpReason,
    };
};

// Deny-on-denylist gate for the session-establishing flows. Returns true when
// it responds 403 so callers stop. The message is deliberately generic: it
// must not reveal which signal triggered the denial.
const denyBlockedLoginRisk = ({ req = {}, res = null, loginRisk = null } = {}) => {
    if (!loginRisk?.forceBlock || !res) return false;

    recordAuthSecurityEvent({
        event: 'login_risk',
        outcome: 'blocked',
        reason: 'login_risk_block',
        surface: 'auth',
        req,
        level: 'warn',
        meta: {
            score: loginRisk.risk?.score || 0,
            riskLevel: loginRisk.risk?.level || '',
            reasons: loginRisk.risk?.reasons || [],
        },
    });

    res.set('Cache-Control', 'no-store');
    res.status(403).json({
        success: false,
        code: 'LOGIN_RISK_DENIED',
        message: 'Sign-in denied for this request.',
        requestId: req.requestId || '',
    });
    return true;
};

const persistBrowserSessionForUser = async ({
    req,
    res,
    user,
    rotate = false,
    deviceMethod = '',
    stepUpUntil = null,
    webAuthnStepUpUntil = null,
    additionalAmr = [],
    riskState = '',
    resetAssurance = false,
    bindOtpAssurance = false,
} = {}) => {
    if (!user?._id) {
        return null;
    }

    if (!startTrafficBudgetCommit(req, res)) return null;
    const previousSession = req.authSession || null;
    const sessionUser = resetAssurance
        ? {
            ...user,
            authAssurance: '',
            loginOtpAssuranceExpiresAt: null,
        }
        : user;
    const nextSession = await refreshBrowserSession({
        req,
        res,
        currentSession: resetAssurance ? null : previousSession,
        user: sessionUser,
        authUid: req.authUid || '',
        authToken: req.authToken || null,
        deviceMethod,
        stepUpUntil,
        webAuthnStepUpUntil,
        additionalAmr,
        riskState,
        rotate,
    });

    req.authSession = nextSession;
    // SECURITY: the money-movement OTP assurance is anchored to a shareable
    // token claim (auth_time), so bind it to the verifying session as well.
    // hasOtpAssurance then rejects any other session of the account, however
    // it obtained a token with the same auth_time. A rotation of the bound
    // session carries the binding forward; an unrelated session never matches.
    const previousSessionId = String(previousSession?.sessionId || '').trim();
    const boundOtpSessionId = String(user?.otpAssuranceSessionId || '').trim();
    const shouldBindOtpAssurance = Boolean(
        bindOtpAssurance
        || (previousSessionId && boundOtpSessionId && previousSessionId === boundOtpSessionId)
    );
    if (
        shouldBindOtpAssurance
        && String(nextSession?.sessionId || '').trim()
        && String(user?.authAssurance || '').trim() === 'password+otp'
    ) {
        await User.updateOne(
            { _id: user._id },
            { $set: { otpAssuranceSessionId: String(nextSession.sessionId) } }
        );
    }
    // New-device alert (A3): fire-and-forget. The notifier never throws and
    // never delays the login response; alerting failures stay local to it.
    void notifyNewDeviceSignIn({ req, user }).catch(() => undefined);
    if (
        resetAssurance
        && previousSession?.sessionId
        && previousSession.sessionId !== nextSession.sessionId
    ) {
        await revokeBrowserSession(previousSession.sessionId);
    }
    const supersededSessionId = String(req.supersededAuthSessionId || '').trim();
    if (supersededSessionId && supersededSessionId !== nextSession.sessionId) {
        await revokeBrowserSession(supersededSessionId);
        req.supersededAuthSessionId = '';
    }

    return nextSession;
};

const establishSessionCookie = asyncHandler(async (req, res, next) => {
    const hasBearerProof = String(req.headers?.authorization || '').startsWith('Bearer ');
    if (
        !req.user?._id
        || !req.authToken
        || (req.authSession?.sessionId && !hasBearerProof)
    ) {
        return next();
    }

    const authSession = await persistBrowserSessionForUser({
        req,
        res,
        user: req.user,
        rotate: false,
    });
    if (!authSession) return undefined;

    // Phase 5B: attest the observed device fingerprint so later requests can
    // prove it (defeats fingerprint rotation for limiter/lockout keys).
    try {
        const attestation = buildDeviceFingerprintAttestation({
            fingerprint: req.headers?.['x-device-fingerprint'] || '',
            sessionId: authSession?.sessionId || req.authSession?.sessionId || '',
        });
        if (attestation.enabled && attestation.attestation) {
            res.cookie(
                ATTESTATION_COOKIE_NAME,
                attestation.attestation,
                attestationCookieOptions({ req })
            );
        }
    } catch {
        // Attestation must never break session establishment.
    }

    return next();
});

const resolveDeviceChallengeState = async ({
    req,
    authUser = {},
    authToken = null,
    authUid = '',
    user = null,
    forceStepUp = false,
    requireTrustedDevice = false,
    allowDeviceEnrollment = true,
    stepUpReason = 'trusted_device_required',
    riskDecision = null,
}) => {
    if (!forceStepUp && !requireTrustedDevice && !shouldRequireTrustedDevice({ user })) {
        return { status: 'authenticated', deviceChallenge: null };
    }

    const { deviceId, deviceLabel } = extractTrustedDeviceContext(req);
    if (!deviceId) {
        recordAuthSecurityEvent({
            event: 'step_up_required',
            outcome: 'blocked',
            reason: forceStepUp || requireTrustedDevice ? 'required' : 'trusted_device_missing',
            surface: 'trusted_device',
            req,
            meta: {
                statusCode: 400,
                stepUpReason: forceStepUp ? stepUpReason : (requireTrustedDevice ? 'desktop_handoff' : ''),
                riskScore: riskDecision?.score,
                riskLevel: riskDecision?.level,
            },
        });
        throw new AppError('Trusted device identity is required for this account. Refresh and try again.', 400);
    }

    const trustedDeviceSession = verifyTrustedDeviceSession({
        user,
        authUid,
        authToken,
        deviceId,
        deviceSessionToken: resolveTrustedDeviceSessionToken(req),
    }, { includeMetadata: true });

    if (
        trustedDeviceSession.success
        && !shouldReproveTrustedDeviceSession(trustedDeviceSession)
    ) {
        return { status: 'authenticated', deviceChallenge: null };
    }

    if (!allowDeviceEnrollment) {
        const registration = getTrustedDeviceRegistration(user, deviceId);
        const registrationMethod = String(registration?.method || '').trim().toLowerCase();
        const hasWebAuthnCredential = Boolean(
            String(registration?.webauthnCredentialIdBase64Url || '').trim()
        );
        const isBrowserKeyRegistration = Boolean(
            registration
            && !hasWebAuthnCredential
            && (!registrationMethod || registrationMethod === 'browser_key')
        );

        if (!isBrowserKeyRegistration) {
            if (req.authSession?.sessionId) {
                await revokeBrowserSession(req.authSession.sessionId);
            }
            const error = new AppError(
                'Aura Desktop must start a fresh browser sign-in because this device registration is no longer active.',
                401
            );
            error.code = 'DESKTOP_HANDOFF_FRESH_SIGN_IN_REQUIRED';
            throw error;
        }
    }

    const issuedDeviceChallenge = await issueTrustedDeviceChallenge({
        req,
        user,
        authUid,
        authToken,
        deviceId,
        deviceLabel,
        allowEnrollment: allowDeviceEnrollment,
        postDeviceMfaRequired: forceStepUp,
        postDeviceMfaReason: forceStepUp ? stepUpReason : '',
    });
    const deviceChallenge = buildPublicTrustedDeviceChallenge({
        challenge: issuedDeviceChallenge,
        user,
    });

    recordAuthSecurityEvent({
        event: 'trusted_device_challenge',
        outcome: 'required',
        reason: forceStepUp || requireTrustedDevice ? 'required' : 'trusted_device_required',
        surface: 'trusted_device',
        req,
        meta: {
            mode: deviceChallenge?.mode || '',
            method: deviceChallenge?.method || '',
            stepUpReason: forceStepUp ? stepUpReason : (requireTrustedDevice ? 'desktop_handoff' : ''),
            riskScore: riskDecision?.score,
            riskLevel: riskDecision?.level,
            riskReasons: riskDecision?.reasons,
        },
    });

    return {
        status: 'device_challenge_required',
        deviceChallenge,
    };
};

const buildRequestAuthUser = (req) => {
    const identity = req.authIdentity || {};
    const authUser = {
        ...req.user,
        uid: req.authUid || identity.uid || '',
        email: identity.email || req.authToken?.email || req.user?.email || '',
        displayName: identity.displayName || req.authToken?.name || req.user?.name || '',
        phoneNumber: identity.phoneNumber || req.authToken?.phone_number || req.user?.phone || '',
        avatar: normalizeAvatarUrl(
            identity.avatar || req.authToken?.picture || req.user?.avatar || ''
        ),
        emailVerified: resolveEmailVerifiedState({
            authUser: identity,
            authToken: req.authToken || null,
            authSession: req.authSession || null,
            authUid: req.authUid || '',
            user: req.user || null,
        }),
        signInProvider: req.authToken?.firebase?.sign_in_provider || '',
        providerIds: resolveProviderIds({
            authUser: {
                ...identity,
                providerIds: mergeProviderIds(identity.providerIds, req.user?.providerIds),
            },
            authToken: req.authToken || null,
            authSession: req.authSession || null,
        }),
    };
    return isSessionDerivedAuth(req.authIdentity) ? markSessionDerivedAuth(authUser) : authUser;
};

const isEstablishedDesktopHandoffSession = (req = {}) => {
    const amr = Array.isArray(req.authSession?.amr)
        ? req.authSession.amr.map((entry) => String(entry || '').trim().toLowerCase())
        : [];
    return Boolean(
        req.authSession?.sessionId
        && amr.includes('desktop_handoff')
        && String(req.authSession?.deviceMethod || '').trim().toLowerCase() === 'browser_key'
    );
};

// The handoff marker is a hash of the target device id and is treated as a
// credential by mfaPolicyService.resolveDesktopHandoffMfaBinding, so it must not
// reach the log pipeline verbatim. The family name is enough to distinguish
// "marker present" from "marker missing" when triaging assurance divergence.
const summarizeAmrForLog = (amr = []) => (Array.isArray(amr) ? amr : [])
    .map((entry) => {
        const normalized = String(entry || '').trim().toLowerCase();
        if (
            normalized.startsWith('desktop_handoff_mfa:')
            || normalized.startsWith('desktop_handoff_admin_mfa:')
        ) {
            return 'desktop_handoff_mfa_marker';
        }
        return normalized;
    })
    .filter(Boolean);

const resolveLoginMfaState = async ({
    req,
    user,
    loginRisk = null,
    deviceBinding = null,
    session = req?.authSession || null,
} = {}) => {
    const deviceId = String(
        deviceBinding?.deviceId
        || session?.deviceId
        || extractTrustedDeviceContext(req)?.deviceId
        || ''
    ).trim();
    const effectiveSession = deviceId
        ? { ...(session || {}), deviceId }
        : session;
    const mfaPolicy = evaluateMfaLoginPolicy({
        user,
        context: {
            forceStepUp: Boolean(loginRisk?.forceStepUp),
            risk: loginRisk?.risk || null,
            riskState: loginRisk?.riskState || '',
            stepUpReason: loginRisk?.stepUpReason || '',
            session: effectiveSession,
            deviceId,
        },
    });

    if (!mfaPolicy.mfaRequired) {
        return {
            status: 'authenticated',
            mfaChallenge: null,
            mfaPolicy: null,
            // `mfaPolicy` is null once the policy is satisfied, which is the
            // normal case on a successful MFA login. Callers that audit the
            // response against the persisted record still need to know whether
            // the policy applied at all, or the exact regression this field
            // exists for reads as "MFA was never required".
            policyRequired: Boolean(mfaPolicy.policyRequired),
            mfaBlocked: false,
            mfaError: null,
        };
    }

    const mfaPresentation = buildLoginMfaPresentation(mfaPolicy);
    const publicMfaPolicy = {
        ...buildPublicMfaPolicy(mfaPolicy),
        ...mfaPresentation,
    };
    if (mfaPolicy.block) {
        recordAuthSecurityEvent({
            event: 'mfa.policy.blocked',
            outcome: 'failure',
            reason: mfaPolicy.reason || 'blocked',
            surface: 'mfa',
            req,
            meta: { errorCode: MFA_METHOD_REQUIRED_CODE },
        });
        return {
            status: 'mfa_challenge_required',
            mfaChallenge: null,
            mfaPolicy: publicMfaPolicy,
            policyRequired: true,
            mfaBlocked: true,
            mfaError: {
                code: MFA_METHOD_REQUIRED_CODE,
                message: MFA_METHOD_REQUIRED_MESSAGE,
            },
        };
    }

    const issuedMfaChallenge = await createMfaChallenge({
        user,
        purpose: 'login',
        policy: mfaPolicy,
        req,
        deviceBinding,
    });
    const mfaChallenge = {
        ...issuedMfaChallenge,
        ...mfaPresentation,
    };

    recordAuthSecurityEvent({
        event: 'mfa.challenge.created',
        outcome: 'required',
        reason: mfaPolicy.reason || 'required',
        surface: 'mfa',
        req,
        meta: { purpose: 'login', preferredMethod: mfaPolicy.preferredMethod || '' },
    });

    return {
        status: 'mfa_challenge_required',
        mfaChallenge,
        mfaPolicy: publicMfaPolicy,
        policyRequired: true,
        mfaBlocked: false,
        mfaError: null,
    };
};

const assertDesktopHandoffMfaReady = ({ req, user } = {}) => {
    const policy = evaluateMfaLoginPolicy({
        user,
        context: {
            session: req?.authSession || null,
            deviceId: extractTrustedDeviceContext(req)?.deviceId || '',
        },
    });
    if (!policy.mfaRequired) return;

    const error = new AppError('Desktop handoff requires the current MFA checkpoint to be completed.', 403);
    error.code = 'DESKTOP_HANDOFF_MFA_REQUIRED';
    error.requiresMfa = true;
    throw error;
};

const prepareDesktopHandoff = asyncHandler(async (req, res) => {
    const requestId = typeof req.body?.requestId === 'string'
        ? req.body.requestId.trim()
        : '';
    if (!DESKTOP_HANDOFF_REQUEST_ID_REGEX.test(requestId)) {
        throw new AppError('Desktop sign-in request is invalid.', 400);
    }

    const resolved = await resolveAuthenticatedSession({
        authUser: buildRequestAuthUser(req),
        authToken: req.authToken || null,
        authUid: req.authUid || '',
        authSession: req.authSession || null,
    });
    const user = resolved.user;
    const deviceState = await resolveDeviceChallengeState({
        req,
        authUser: buildRequestAuthUser(req),
        authToken: req.authToken || null,
        authUid: req.authUid || '',
        user,
        requireTrustedDevice: true,
        stepUpReason: 'desktop_handoff',
    });
    const mfaState = deviceState.status === 'authenticated'
        ? await resolveLoginMfaState({ req, user })
        : { status: deviceState.status, mfaChallenge: null, mfaPolicy: null, mfaBlocked: false, mfaError: null };

    if (mfaState.status === 'authenticated') {
        inspectDesktopHandoffAssurance({
            requestId,
            user,
            authUid: req.authUid || req.authToken?.uid || '',
            authToken: req.authToken || null,
            authSession: req.authSession || null,
            deviceId: extractTrustedDeviceContext(req).deviceId,
            deviceSessionToken: resolveTrustedDeviceSessionToken(req),
        });
    }

    const status = mfaState.status === 'authenticated'
        ? 'handoff_ready'
        : mfaState.status;
    recordAuthSecurityEvent({
        event: 'desktop_handoff_preflight',
        outcome: status === 'handoff_ready' ? 'success' : 'required',
        reason: status === 'handoff_ready' ? 'none' : status,
        surface: 'auth',
        req,
        meta: { requestId, status },
    });

    res.json({
        ...resolved.payload,
        success: true,
        status,
        handoffReady: status === 'handoff_ready',
        deviceChallenge: deviceState.deviceChallenge || null,
        mfaChallenge: mfaState.mfaChallenge || null,
        requiresMfa: Boolean(mfaState.mfaPolicy?.mfaRequired || mfaState.mfaChallenge),
        mfaPolicy: mfaState.mfaPolicy || null,
        mfaBlocked: Boolean(mfaState.mfaBlocked),
        mfaError: mfaState.mfaError || null,
    });
});

const getSession = asyncHandler(async (req, res) => {
    const resolved = await resolveAuthenticatedSession({
        authUser: buildRequestAuthUser(req),
        authToken: req.authToken || null,
        authUid: req.authUid || '',
        authSession: req.authSession || null,
    });

    const loginRisk = await evaluateRuntimeLoginRisk({ req, user: resolved.user });
    if (denyBlockedLoginRisk({ req, res, loginRisk })) return;
    const establishedDesktopHandoffSession = isEstablishedDesktopHandoffSession(req);
    const deviceState = await resolveDeviceChallengeState({
        req,
        authUser: buildRequestAuthUser(req),
        authToken: req.authToken || null,
        authUid: req.authUid || '',
        user: resolved.user,
        requireTrustedDevice: establishedDesktopHandoffSession,
        allowDeviceEnrollment: !establishedDesktopHandoffSession,
        forceStepUp: shouldEnforceRuntimeRiskSessionStepUp(req) || loginRisk.forceStepUp,
        stepUpReason: 'login_risk_high',
        riskDecision: loginRisk.risk,
    });
    const mfaState = deviceState.status === 'authenticated'
        ? await resolveLoginMfaState({ req, user: resolved.user, loginRisk })
        : { status: deviceState.status, mfaChallenge: null, mfaPolicy: null };
    const status = mfaState.status;

    recordAuthSecurityEvent({
        event: 'session_check',
        outcome: status === 'authenticated' ? 'success' : 'required',
        reason: status === 'authenticated' ? 'none' : status,
        surface: 'auth',
        req,
        // `status` is the policy verdict. `persistedAal` is what the stored
        // record actually carries, so a session that reports authenticated
        // while sitting at aal1 is visible without opening Redis.
        meta: { status, persistedAal: req.authSession?.aal || '' },
    });

    res.json({
        ...resolved.payload,
        status,
        deviceChallenge: deviceState.deviceChallenge || null,
        mfaChallenge: mfaState.mfaChallenge || null,
        requiresMfa: Boolean(mfaState.mfaPolicy?.mfaRequired || mfaState.mfaChallenge),
        mfaPolicy: mfaState.mfaPolicy || null,
        mfaBlocked: Boolean(mfaState.mfaBlocked),
        mfaError: mfaState.mfaError || null,
    });
});

const startEnterpriseLogin = asyncHandler(async (req, res) => {
    const authorizationUrl = await buildKeycloakAuthorizationUrl({
        req,
        res,
        returnTo: normalizeRelativeReturnTo(req.query?.returnTo || '/'),
        loginHint: req.query?.loginHint,
    });

    recordAuthSecurityEvent({
        event: 'enterprise_oidc_login',
        outcome: 'success',
        reason: 'none',
        surface: 'auth',
        req,
        meta: { provider: 'keycloak' },
    });

    return res.redirect(302, authorizationUrl);
});

const completeEnterpriseLogin = asyncHandler(async (req, res) => {
    const state = typeof req.query?.state === 'string' ? req.query.state.trim() : '';
    const code = typeof req.query?.code === 'string' ? req.query.code.trim() : '';
    const providerError = typeof req.query?.error === 'string' ? req.query.error.trim() : '';
    clearKeycloakStateCookie(res, req);

    if (providerError) {
        recordAuthSecurityEvent({
            event: 'enterprise_oidc_login',
            outcome: 'failure',
            reason: 'provider_error',
            surface: 'auth',
            req,
            meta: { statusCode: 401, provider: 'keycloak' },
        });
        throw new AppError('Enterprise login was not completed.', 401);
    }
    if (!state || !code) {
        recordAuthSecurityEvent({
            event: 'enterprise_oidc_login',
            outcome: 'failure',
            reason: 'missing_code_or_state',
            surface: 'auth',
            req,
            meta: { statusCode: 422, provider: 'keycloak' },
        });
        throw new AppError('Enterprise login callback is missing required parameters.', 422);
    }

    const statePayload = consumeKeycloakState({ req, state });
    const verifiedAccess = await exchangeKeycloakCodeForAuthContext({ code, statePayload });
    const authUid = verifiedAccess.authUid || verifiedAccess.authToken?.uid || '';
    const email = normalizeEmail(verifiedAccess.identity?.email || verifiedAccess.authToken?.email || '');
    if (!authUid || !email) {
        throw new AppError('Enterprise identity is missing a stable subject or email.', 422);
    }

    const authTime = Number(verifiedAccess.authToken?.auth_time || verifiedAccess.authToken?.iat || Math.floor(Date.now() / 1000));
    const displayName = verifiedAccess.identity?.displayName
        || verifiedAccess.identity?.name
        || verifiedAccess.authToken?.name
        || email.split('@')[0];
    const authUser = {
        uid: authUid,
        email,
        name: displayName,
        displayName,
        emailVerified: Boolean(verifiedAccess.identity?.emailVerified || verifiedAccess.authToken?.email_verified),
        providerIds: ['keycloak'],
        signInProvider: 'keycloak',
    };
    const authToken = {
        ...verifiedAccess.authToken,
        uid: authUid,
        email,
        name: displayName,
        email_verified: authUser.emailVerified,
        auth_time: authTime,
        firebase: {
            ...(verifiedAccess.authToken?.firebase || {}),
            sign_in_provider: 'keycloak',
        },
    };

    const user = await syncAuthenticatedUser({
        authUser,
        email,
        name: displayName,
        awardLoginPoints: true,
    });

    req.user = user;
    req.authUid = authUid;
    req.authProvider = 'keycloak';
    req.authToken = authToken;
    req.authIdentity = {
        uid: authUid,
        email,
        displayName,
        emailVerified: authUser.emailVerified,
        providerIds: ['keycloak'],
    };

    await invalidateUserCache(authUid);
    await invalidateUserCacheByEmail(email);
    const tokenAmr = Array.isArray(authToken.amr) ? authToken.amr : [];
    const authSession = await refreshBrowserSession({
        req,
        res,
        user,
        authUid,
        authToken,
        rotate: false,
        additionalAmr: Array.from(new Set(['keycloak', ...tokenAmr])),
        riskState: user?.isAdmin ? 'privileged' : user?.isSeller ? 'heightened' : 'standard',
    });
    req.authSession = authSession;

    recordAuthSecurityEvent({
        event: 'enterprise_oidc_login',
        outcome: 'success',
        reason: 'none',
        surface: 'auth',
        req,
        meta: { provider: 'keycloak' },
    });

    return res.redirect(302, buildEnterpriseFrontendRedirect({
        returnTo: statePayload.returnTo || '/',
        status: 'success',
    }));
});

const startDuoLogin = asyncHandler(async (req, res) => {
    const authorizationUrl = await buildDuoAuthorizationUrl({
        req,
        res,
        returnTo: normalizeRelativeReturnTo(req.query?.returnTo || '/'),
    });

    recordAuthSecurityEvent({
        event: 'duo_oidc_login',
        outcome: 'success',
        reason: 'none',
        surface: 'auth',
        req,
        meta: { provider: 'duo_oidc' },
    });

    return res.redirect(302, authorizationUrl);
});

const startDuoStepUp = asyncHandler(async (req, res) => {
    const action = normalizeDuoStepUpAction(req.query?.action);
    assertDuoStepUpReady({ action });

    if (!req.authSession?.sessionId || !req.user?._id) {
        const error = new AppError('Duo step-up requires an active browser session.', 401);
        error.code = 'DUO_SESSION_REQUIRED';
        throw error;
    }

    const returnTo = normalizeRelativeReturnTo(req.query?.returnTo || '/');
    const authorizationUrl = await buildDuoAuthorizationUrl({
        req,
        res,
        returnTo,
        stateContext: buildDuoStepUpState({
            req,
            action,
            returnTo,
        }),
    });

    recordAuthSecurityEvent({
        event: 'duo_step_up',
        outcome: 'required',
        reason: action,
        surface: 'auth',
        req,
        meta: {
            provider: 'duo_oidc',
            action,
        },
    });

    return res.redirect(302, authorizationUrl);
});

const loadDuoStepUpUser = async (statePayload = {}) => {
    const userId = String(statePayload.userId || '').trim();
    if (!userId) {
        return null;
    }

    return User.findById(
        userId,
        'name email phone avatar gender dob bio isAdmin adminRoles isVerified isSeller sellerActivatedAt accountState moderation authAssurance authAssuranceAt trustedDevices recoveryCodeState +loginOtpAssuranceExpiresAt loyalty createdAt'
    ).lean();
};

const completeDuoStepUp = async ({ req, res, statePayload = {}, claims = {} } = {}) => {
    const action = normalizeDuoStepUpAction(statePayload.duoAction);
    const currentSession = await getBrowserSessionFromRequest(req);
    const currentSessionId = String(currentSession?.sessionId || '').trim();
    const expectedSessionId = String(statePayload.sessionId || '').trim();
    const expectedUserId = String(statePayload.userId || '').trim();
    const expectedEmail = normalizeEmail(statePayload.email);
    const claimEmail = normalizeEmail(claims.email);

    if (!currentSessionId || !expectedSessionId || currentSessionId !== expectedSessionId) {
        recordAuthSecurityEvent({
            event: 'duo_step_up',
            outcome: 'failure',
            reason: 'session_binding_mismatch',
            surface: 'auth',
            req,
            meta: { statusCode: 401, action },
        });
        const error = new AppError('Duo step-up session binding could not be verified.', 401);
        error.code = 'DUO_SESSION_BINDING_MISMATCH';
        throw error;
    }

    const user = await loadDuoStepUpUser(statePayload);
    const currentUserId = String(currentSession.userId || '').trim();
    const resolvedUserId = String(user?._id || '').trim();
    const currentEmail = normalizeEmail(currentSession.email);
    const userEmail = normalizeEmail(user?.email);
    if (
        !resolvedUserId
        || resolvedUserId !== expectedUserId
        || currentUserId !== expectedUserId
        || !expectedEmail
        || !claimEmail
        || claimEmail !== expectedEmail
        || (currentEmail && currentEmail !== expectedEmail)
        || (userEmail && userEmail !== expectedEmail)
    ) {
        recordAuthSecurityEvent({
            event: 'duo_step_up',
            outcome: 'failure',
            reason: 'identity_binding_mismatch',
            surface: 'auth',
            req,
            meta: { statusCode: 401, action },
        });
        const error = new AppError('Duo step-up identity binding could not be verified.', 401);
        error.code = 'DUO_IDENTITY_BINDING_MISMATCH';
        throw error;
    }

    const stepUpUntil = new Date(Date.now() + SESSION_STEP_UP_TTL_MS);
    const authSession = await refreshBrowserSession({
        req,
        res,
        currentSession,
        user,
        authUid: currentSession.firebaseUid || '',
        authToken: null,
        rotate: true,
        additionalAmr: ['duo', 'duo_oidc'],
        stepUpUntil,
        riskState: currentSession.riskState || (user?.isAdmin ? 'privileged' : user?.isSeller ? 'heightened' : 'standard'),
    });
    req.authSession = authSession;

    await invalidateUserCache(currentSession.firebaseUid || '');
    await invalidateUserCacheByEmail(expectedEmail);

    recordAuthSecurityEvent({
        event: 'duo_step_up',
        outcome: 'success',
        reason: 'none',
        surface: 'auth',
        req,
        meta: {
            provider: 'duo_oidc',
            action,
            sessionRotated: true,
        },
    });

    return res.redirect(302, buildDuoFrontendRedirect({
        returnTo: statePayload.returnTo || '/',
        status: 'step-up',
    }));
};

const completeDuoLogin = asyncHandler(async (req, res) => {
    const state = typeof req.query?.state === 'string' ? req.query.state.trim() : '';
    const code = typeof req.query?.code === 'string' ? req.query.code.trim() : '';
    const duoError = typeof req.query?.error === 'string' ? req.query.error.trim() : '';
    clearDuoStateCookie(res, req);

    if (duoError) {
        recordAuthSecurityEvent({
            event: 'duo_oidc_login',
            outcome: 'failure',
            reason: 'provider_error',
            surface: 'auth',
            req,
            meta: { statusCode: 401 },
        });
        throw new AppError('Duo login was not completed.', 401);
    }
    if (!state || !code) {
        recordAuthSecurityEvent({
            event: 'duo_oidc_login',
            outcome: 'failure',
            reason: 'missing_code_or_state',
            surface: 'auth',
            req,
            meta: { statusCode: 422 },
        });
        throw new AppError('Duo login callback is missing required parameters.', 422);
    }

    const statePayload = consumeDuoState({ req, state });
    const claims = await exchangeDuoCodeForClaims({ code, statePayload });
    if (statePayload.stepUp === true) {
        return completeDuoStepUp({ req, res, statePayload, claims });
    }

    const email = normalizeEmail(claims.email);
    const authUid = `duo:${claims.sub}`;
    const authTime = Number(claims.auth_time || claims.iat || Math.floor(Date.now() / 1000));
    // SECURITY (CWE-290): never fabricate the IdP's email-verification
    // attestation. Deployments whose Duo tokens omit email_verified fail
    // closed at syncAuthenticatedUser's verification gate — the same
    // semantics the Keycloak path already implements.
    // Strict `=== true`, not Boolean(): a non-conformant IdP that sends the STRING
    // "false" would otherwise be read as verified, which is a fail-open on
    // malformed input for the attestation this whole callback exists to convey.
    const emailVerified = claims.email_verified === true;
    const authUser = {
        uid: authUid,
        email,
        name: claims.name || claims.preferred_username || email.split('@')[0],
        displayName: claims.name || claims.preferred_username || email.split('@')[0],
        emailVerified,
        providerIds: ['duo_oidc'],
        signInProvider: 'duo_oidc',
    };
    const authToken = {
        uid: authUid,
        email,
        name: authUser.name,
        email_verified: emailVerified,
        auth_time: authTime,
        iat: Number(claims.iat || authTime),
        exp: Number(claims.exp || (authTime + 3600)),
        firebase: {
            sign_in_provider: 'duo_oidc',
            sign_in_second_factor: 'duo',
        },
    };

    const user = await syncAuthenticatedUser({
        authUser,
        email,
        name: authUser.name,
        awardLoginPoints: true,
    });

    await invalidateUserCache(authUid);
    await invalidateUserCacheByEmail(email);
    const authSession = await refreshBrowserSession({
        req,
        res,
        user,
        authUid,
        authToken,
        rotate: false,
        additionalAmr: ['duo', 'duo_oidc'],
        riskState: user?.isAdmin ? 'privileged' : user?.isSeller ? 'heightened' : 'standard',
    });
    req.authSession = authSession;

    recordAuthSecurityEvent({
        event: 'duo_oidc_login',
        outcome: 'success',
        reason: 'none',
        surface: 'auth',
        req,
        meta: { provider: 'duo_oidc' },
    });

    return res.redirect(302, buildDuoFrontendRedirect({
        returnTo: statePayload.returnTo || '/',
        status: 'success',
    }));
});

const syncSession = asyncHandler(async (req, res) => {
    const authUser = buildRequestAuthUser(req);
    const flowToken = typeof req.body?.flowToken === 'string'
        ? req.body.flowToken.trim()
        : '';
    const { deviceId } = extractTrustedDeviceContext(req);
    const deviceSessionHash = hashTrustedDeviceSessionToken(getTrustedDeviceSessionToken(req));
    const requestedEmail = authUser.emailVerified
        ? normalizeEmail(req.body?.email || authUser.email || req.authToken?.email || '')
        : '';
    const authUid = req.authUid || req.authToken?.uid || '';

    if (await isEmergencyFlagEnabled('DISABLE_SIGNUP', { failClosed: false })) {
        const identityClauses = [
            ...(requestedEmail ? [{ email: requestedEmail }] : []),
            ...(authUid ? [{ authUid }] : []),
        ];
        const existingUserQuery = identityClauses.length > 0
            ? User.findOne({ $or: identityClauses }, '_id')
            : null;
        const existingUser = existingUserQuery && typeof existingUserQuery.lean === 'function'
            ? await existingUserQuery.lean()
            : await existingUserQuery;

        if (!existingUser) {
            const error = new AppError('Signup is temporarily unavailable. Please try again later.', 503);
            error.code = 'FEATURE_TEMPORARILY_DISABLED';
            error.feature = 'signup';
            throw error;
        }
    }

    if (!startTrafficBudgetCommit(req, res)) return undefined;
    let user = await syncAuthenticatedUser({
        authUser,
        email: req.body?.email,
        name: req.body?.name,
        phone: req.body?.phone,
        // Validated display hint only; providerIds in the body are intentionally
        // ignored so client input can never grant provider-email trust.
        avatar: req.body?.avatar,
        awardLoginPoints: true,
    });

    if (flowToken) {
        user = await applyLoginAssuranceToSession({
            user,
            flowToken,
            authToken: req.authToken || null,
            authUid: req.authUid || req.authToken?.uid || '',
            deviceId,
            deviceSessionHash,
            phone: req.body?.phone,
        });
    }

    const requestDeviceContext = extractTrustedDeviceContext(req);
    const existingDeviceSession = verifyTrustedDeviceSession({
        user,
        authUid: req.authUid || req.authToken?.uid || '',
        authToken: req.authToken || null,
        deviceId: requestDeviceContext.deviceId,
        deviceSessionToken: resolveTrustedDeviceSessionToken(req),
    });
    const requiresDesktopHandoffTargetBootstrap = (
        req.authToken?.desktop_handoff === true
        && !existingDeviceSession.success
    );
    if (requiresDesktopHandoffTargetBootstrap && !requestDeviceContext.deviceId) {
        throw new AppError('Aura Desktop must provide its local trusted-device identity.', 400);
    }
    const existingTargetRegistration = req.authToken?.desktop_handoff === true
        ? getTrustedDeviceRegistration(user, requestDeviceContext.deviceId)
        : null;
    if (
        !existingDeviceSession.success
        && existingTargetRegistration
        && (
            String(existingTargetRegistration.method || '').trim().toLowerCase() === 'webauthn'
            || String(existingTargetRegistration.webauthnCredentialIdBase64Url || '').trim()
        )
    ) {
        const error = new AppError(
            'Aura Desktop must rotate its legacy trusted-device identity before continuing.',
            409
        );
        error.code = 'DESKTOP_TARGET_IDENTITY_ROTATION_REQUIRED';
        throw error;
    }
    const desktopHandoffGrant = requiresDesktopHandoffTargetBootstrap
        ? await consumeDesktopHandoffAssuranceGrant({
            authToken: req.authToken || null,
            authUid: req.authUid || req.authToken?.uid || '',
            desktopHandoffRequestId: req.body?.desktopHandoffRequestId || '',
            user,
        })
        : null;

    if (desktopHandoffGrant && !existingDeviceSession.success) {
        let challenge;
        try {
            challenge = await issueTrustedDeviceChallenge({
                user,
                authUid: req.authUid || req.authToken?.uid || '',
                authToken: req.authToken || null,
                deviceId: requestDeviceContext.deviceId,
                deviceLabel: requestDeviceContext.deviceLabel,
                req,
                challengeScope: 'desktop_handoff_target',
                desktopHandoffBootstrap: {
                    expiresAt: desktopHandoffGrant.bootstrapExpiresAt,
                    requestId: desktopHandoffGrant.requestId,
                    loginMfaSatisfied: desktopHandoffGrant.loginMfaSatisfied,
                    adminPasskeySatisfied: desktopHandoffGrant.adminPasskeySatisfied,
                },
            });
        } catch (error) {
            const statusCode = Number(error?.statusCode || 0);
            if (statusCode >= 400 && statusCode < 500) {
                throw error;
            }

            const unavailable = new AppError(
                'Aura Desktop could not start the target device proof. Start a fresh browser sign-in and try again.',
                503
            );
            unavailable.code = 'DESKTOP_HANDOFF_TARGET_CHALLENGE_UNAVAILABLE';
            throw unavailable;
        }
        const deviceChallenge = buildPublicTrustedDeviceChallenge({ challenge, user });
        const sessionPayload = buildSessionPayload({
            authUser,
            authToken: req.authToken || null,
            authUid: req.authUid || '',
            authSession: null,
            user,
            status: 'device_challenge_required',
            deviceChallenge,
        });

        recordAuthSecurityEvent({
            event: 'desktop_handoff_target_device_challenge',
            outcome: 'required',
            reason: 'target_device_proof_required',
            surface: 'auth',
            req,
            meta: { requestId: req.body?.desktopHandoffRequestId || '', mode: challenge.mode },
        });

        return res.json({
            ...sessionPayload,
            requiresMfa: false,
            mfaBlocked: false,
            mfaError: null,
            desktopHandoff: {
                targetDeviceProofRequired: true,
            },
        });
    }

    await invalidateUserCache(req.authUid || '');
    await invalidateUserCacheByEmail(user?.email || authUser.email || '');

    const loginRisk = await evaluateRuntimeLoginRisk({ req, user });
    if (denyBlockedLoginRisk({ req, res, loginRisk })) return undefined;
    const deviceState = await resolveDeviceChallengeState({
        req,
        authUser,
        authToken: req.authToken || null,
        authUid: req.authUid || '',
        user,
        forceStepUp: loginRisk.forceStepUp,
        stepUpReason: loginRisk.stepUpReason || 'login_risk_high',
        riskDecision: loginRisk.risk,
    });
    const mfaState = deviceState.status === 'authenticated'
        ? await resolveLoginMfaState({ req, user, loginRisk })
        : { status: deviceState.status, mfaChallenge: null, mfaPolicy: null };
    const status = mfaState.status;

    if (status === 'authenticated') {
        await persistBrowserSessionForUser({
            req,
            res,
            user,
            rotate: Boolean(req.authSession?.sessionId),
            // Only the session that completed the login-assurance ceremony in
            // THIS request (flowToken verified above) may carry the
            // account-level OTP window forward as session step-up, and only
            // while that ceremony's own TTL is live and bound to this token.
            stepUpUntil: flowToken ? (user?.loginOtpAssuranceExpiresAt || null) : null,
            additionalAmr: (
                String(user?.authAssurance || '').trim() === 'password+otp'
                && Number(user?.authAssuranceAuthTime || 0) > 0
                && Number(req.authToken?.auth_time || 0) === Number(user.authAssuranceAuthTime)
                && new Date(user?.loginOtpAssuranceExpiresAt || 0).getTime() > Date.now()
            ) ? ['otp'] : [],
            riskState: loginRisk.riskState,
            bindOtpAssurance: Boolean(flowToken),
        });
    }

    recordAuthSecurityEvent({
        event: 'login_session',
        outcome: status === 'authenticated' ? 'success' : 'required',
        reason: status === 'authenticated' ? 'none' : status,
        surface: 'auth',
        req,
        meta: { status },
    });

    const sessionPayload = buildSessionPayload({
        authUser,
        authToken: req.authToken || null,
        authUid: req.authUid || '',
        authSession: status === 'authenticated' ? (req.authSession || null) : null,
        user,
        status,
        deviceChallenge: deviceState.deviceChallenge || null,
        mfaChallenge: mfaState.mfaChallenge || null,
        mfaPolicy: mfaState.mfaPolicy || null,
    });

    res.json({
        ...sessionPayload,
        requiresMfa: Boolean(mfaState.mfaPolicy?.mfaRequired || mfaState.mfaChallenge),
        mfaBlocked: Boolean(mfaState.mfaBlocked),
        mfaError: mfaState.mfaError || null,
    });
});

const issueDesktopHandoffToken = asyncHandler(async (req, res) => {
    const requestId = typeof req.body?.requestId === 'string'
        ? req.body.requestId.trim()
        : '';

    if (!DESKTOP_HANDOFF_REQUEST_ID_REGEX.test(requestId)) {
        throw new AppError('Desktop sign-in request is invalid.', 400);
    }

    const authUid = req.authUid || req.authToken?.uid || '';
    if (!authUid) {
        throw new AppError('Desktop sign-in requires an authenticated Firebase user.', 401);
    }

    assertDesktopHandoffMfaReady({ req, user: req.user });
    const { deviceId } = extractTrustedDeviceContext(req);
    const assuranceGrant = await createDesktopHandoffAssuranceGrant({
        requestId,
        user: req.user,
        authUid,
        authToken: req.authToken || null,
        authSession: req.authSession || null,
        deviceId,
        deviceSessionToken: resolveTrustedDeviceSessionToken(req),
    });

    let customToken = '';
    try {
        customToken = await firebaseAdmin.auth().createCustomToken(authUid, {
            ...assuranceGrant.claims,
        });
    } catch (error) {
        const wrapped = new AppError('Desktop browser sign-in is not available on this backend.', 503);
        wrapped.code = 'DESKTOP_HANDOFF_UNAVAILABLE';
        throw wrapped;
    }

    recordAuthSecurityEvent({
        event: 'desktop_handoff_token',
        outcome: 'issued',
        reason: 'none',
        surface: 'auth',
        req,
        meta: { requestId },
    });

    res.json({
        success: true,
        customToken,
        expiresInSeconds: Math.max(
            Math.floor((new Date(assuranceGrant.expiresAt).getTime() - Date.now()) / 1000),
            1
        ),
    });
});

const issueDesktopOwnerAccessToken = asyncHandler(async (req, res) => {
    const requestId = typeof req.body?.requestId === 'string'
        ? req.body.requestId.trim()
        : '';
    let verification = null;

    try {
        verification = await verifyDesktopOwnerAccessAssertion({
            requestId,
            issuedAt: req.body?.issuedAt,
            nonce: req.body?.nonce,
            signature: req.body?.signature,
        });
    } catch (error) {
        recordAuthSecurityEvent({
            event: 'desktop_owner_access_token',
            outcome: 'denied',
            reason: error?.code || 'verification_failed',
            surface: 'auth',
            req,
            meta: { requestId },
        });

        const wrapped = new AppError('Desktop owner access could not be verified.', error?.statusCode || 403);
        wrapped.code = error?.code || 'DESKTOP_OWNER_ACCESS_INVALID';
        throw wrapped;
    }

    let customToken = '';
    try {
        customToken = await firebaseAdmin.auth().createCustomToken(verification.ownerUid, {
            desktop_owner_access: true,
            desktop_request_id: requestId,
        });
    } catch (error) {
        const wrapped = new AppError('Desktop owner access is not available on this backend.', 503);
        wrapped.code = 'DESKTOP_OWNER_ACCESS_UNAVAILABLE';
        throw wrapped;
    }

    recordAuthSecurityEvent({
        event: 'desktop_owner_access_token',
        outcome: 'issued',
        reason: 'owner_access',
        surface: 'auth',
        req,
        meta: {
            keyFingerprint: verification.keyFingerprint,
            requestId,
        },
    });

    res.json({
        success: true,
        customToken,
        expiresInSeconds: 60 * 60,
    });
});

const completePhoneFactorLogin = asyncHandler(async (req, res) => {
    const authUser = buildRequestAuthUser(req);
    const tokenEmail = normalizeEmail(req.authToken?.email || authUser.email);
    const requestEmail = normalizeEmail(req.body?.email);
    const requestPhone = canonicalizePhone(req.body?.phone);
    const verifiedTokenPhone = canonicalizePhone(req.authToken?.phone_number || authUser.phoneNumber);

    if (!requestEmail) {
        throw new AppError('Email is required', 400);
    }
    if (!requestPhone) {
        throw new AppError('Valid phone number is required', 400);
    }
    if (!tokenEmail || tokenEmail !== requestEmail) {
        throw new AppError('Email in request does not match authenticated account', 400);
    }
    if (!verifiedTokenPhone) {
        throw new AppError('Firebase phone verification is required before completing login.', 403);
    }
    if (verifiedTokenPhone !== requestPhone) {
        throw new AppError('Verified phone number does not match the requested login phone.', 403);
    }

    const freshAuthTimeSeconds = resolveFreshLoginAuthTimeSeconds(req.authToken);
    if (!freshAuthTimeSeconds) {
        throw new AppError('Fresh login is required before secure access can be granted.', 401);
    }

    const existingUser = await User.findOne(
        { email: tokenEmail },
        'name email phone avatar gender dob bio isAdmin adminRoles isVerified isSeller sellerActivatedAt accountState moderation loyalty createdAt'
    )
        .select('+loginEmailOtpVerifiedAt')
        .lean();

    if (!existingUser) {
        throw new AppError('User profile missing from login database. Please sign in again to recover your account.', 404);
    }

    const emailOtpVerifiedAt = existingUser.loginEmailOtpVerifiedAt
        ? new Date(existingUser.loginEmailOtpVerifiedAt).getTime()
        : 0;
    const emailOtpStillFresh = Number.isFinite(emailOtpVerifiedAt)
        && emailOtpVerifiedAt > 0
        && (Date.now() - emailOtpVerifiedAt) <= LOGIN_ASSURANCE_TTL_MS;

    if (!emailOtpStillFresh) {
        if (emailOtpVerifiedAt > 0) {
            await User.updateOne(
                { email: tokenEmail },
                { $set: { loginEmailOtpVerifiedAt: null } }
            );
        }
        throw new AppError(
            emailOtpVerifiedAt > 0
                ? 'Email OTP verification expired. Please restart secure sign-in.'
                : 'Email OTP verification is required before completing phone factor login.',
            403
        );
    }

    const storedPhone = canonicalizePhone(existingUser.phone || '');
    if (storedPhone && storedPhone !== requestPhone) {
        throw new AppError('Phone number does not match your registered account.', 403);
    }

    const updatedUser = await User.findOneAndUpdate(
        { email: tokenEmail },
        {
            $set: {
                phone: storedPhone || requestPhone,
                isVerified: Boolean(existingUser.isVerified || req.authToken?.email_verified),
                authAssurance: 'password+otp',
                authAssuranceAt: new Date(),
                authAssuranceAuthTime: freshAuthTimeSeconds,
                loginEmailOtpVerifiedAt: null,
                loginOtpVerifiedAt: new Date(),
                loginOtpAssuranceExpiresAt: new Date(Date.now() + LOGIN_ASSURANCE_TTL_MS),
            },
        },
        {
            returnDocument: 'after',
            projection: 'name email phone avatar gender dob bio isAdmin adminRoles isVerified isSeller sellerActivatedAt accountState moderation loyalty createdAt',
            lean: true,
        }
    );

    await persistAuthSnapshot(updatedUser);
    await invalidateUserCache(req.authUid || '');
    await invalidateUserCacheByEmail(tokenEmail);

    await persistBrowserSessionForUser({
        req,
        res,
        user: updatedUser,
        rotate: Boolean(req.authSession?.sessionId),
        stepUpUntil: updatedUser?.loginOtpAssuranceExpiresAt || null,
        additionalAmr: ['otp'],
        bindOtpAssurance: true,
    });

    recordAuthSecurityEvent({
        event: 'login_session',
        outcome: 'success',
        reason: 'none',
        surface: 'auth',
        req,
        meta: { factor: 'phone' },
    });

    res.json(buildSessionPayload({
        authUser: {
            ...authUser,
            email: tokenEmail,
            phoneNumber: requestPhone,
            phone: requestPhone,
        },
        authToken: req.authToken || null,
        authUid: req.authUid || '',
        authSession: req.authSession || null,
        user: updatedUser,
    }));
});

const completePhoneFactorVerification = asyncHandler(async (req, res) => {
    const purpose = normalizePhoneFactorPurpose(req.body?.purpose);
    const requestEmail = normalizeEmail(req.body?.email);
    const requestPhone = canonicalizePhone(req.body?.phone);
    const verifiedTokenPhone = canonicalizePhone(req.authToken?.phone_number || '');

    if (!purpose) {
        throw new AppError('Invalid phone factor purpose. Must be signup or forgot-password.', 400);
    }
    if (!requestEmail) {
        throw new AppError('Email is required', 400);
    }
    if (!requestPhone) {
        throw new AppError('Valid phone number is required', 400);
    }
    if (!verifiedTokenPhone) {
        throw new AppError('Firebase phone verification is required before continuing.', 403);
    }
    if (verifiedTokenPhone !== requestPhone) {
        throw new AppError('Verified phone number does not match the requested phone.', 403);
    }

    const freshAuthTimeSeconds = resolveFreshLoginAuthTimeSeconds(req.authToken);
    if (!freshAuthTimeSeconds) {
        throw new AppError('Fresh login is required before secure access can be granted.', 401);
    }

    if (purpose === 'signup') {
        const pendingUser = await User.findOne(
            { email: requestEmail },
            'name email phone avatar gender dob bio isAdmin adminRoles isVerified'
        )
            .select('+signupEmailOtpVerifiedAt')
            .lean();

        if (!pendingUser) {
            throw phoneFactorFlowError();
        }
        if (pendingUser.isVerified) {
            throw phoneFactorFlowError();
        }

        const emailOtpVerifiedAt = resolveVerifiedAtMillis(pendingUser.signupEmailOtpVerifiedAt);
        const emailOtpStillFresh = emailOtpVerifiedAt > 0
            && (Date.now() - emailOtpVerifiedAt) <= PHONE_FACTOR_ASSURANCE_TTL_MS;

        if (!emailOtpStillFresh) {
            if (emailOtpVerifiedAt > 0) {
                await User.updateOne(
                    { email: requestEmail, isVerified: false },
                    { $set: { signupEmailOtpVerifiedAt: null } }
                );
            }
            throw phoneFactorFlowError();
        }

        const storedPhone = canonicalizePhone(pendingUser.phone || '');
        if (storedPhone && storedPhone !== requestPhone) {
            throw phoneFactorFlowError();
        }

        const updatedUser = await User.findOneAndUpdate(
            { email: requestEmail, isVerified: false },
            {
                $set: {
                phone: storedPhone || requestPhone,
                isVerified: true,
                authAssurance: 'otp',
                authAssuranceAt: new Date(),
                authAssuranceAuthTime: null,
                signupEmailOtpVerifiedAt: null,
            },
            },
            {
                returnDocument: 'after',
                projection: 'name email phone avatar gender dob bio isAdmin adminRoles isVerified isSeller sellerActivatedAt accountState moderation loyalty createdAt',
                lean: true,
            }
        );

        if (!updatedUser) {
            throw phoneFactorFlowError();
        }

        await persistAuthSnapshot(updatedUser);
        await invalidateUserCacheByEmail(requestEmail);

        return res.json({
            success: true,
            message: 'Firebase phone verification completed for signup.',
            purpose,
            phone: updatedUser.phone,
        });
    }

    const existingUser = await User.findOne(
        { email: requestEmail, isVerified: true },
        'name email phone avatar gender dob bio isAdmin adminRoles isVerified trustedDevices isSeller sellerActivatedAt accountState moderation loyalty createdAt'
    )
        .select('+resetEmailOtpVerifiedAt')
        .lean();

    if (!existingUser) {
        throw phoneFactorFlowError();
    }

    const emailOtpVerifiedAt = resolveVerifiedAtMillis(existingUser.resetEmailOtpVerifiedAt);
    const emailOtpStillFresh = emailOtpVerifiedAt > 0
        && (Date.now() - emailOtpVerifiedAt) <= PHONE_FACTOR_ASSURANCE_TTL_MS;

    if (!emailOtpStillFresh) {
        if (emailOtpVerifiedAt > 0) {
            await User.updateOne(
                { email: requestEmail, isVerified: true },
                { $set: { resetEmailOtpVerifiedAt: null } }
            );
        }
        throw phoneFactorFlowError();
    }

    const storedPhone = canonicalizePhone(existingUser.phone || '');
    if (storedPhone && storedPhone !== requestPhone) {
        throw phoneFactorFlowError();
    }

    const verifiedBootstrapDeviceSignal = await buildTrustedDeviceBootstrapSignal({
        req,
        user: existingUser,
        scope: BOOTSTRAP_CHALLENGE_SCOPE_PHONE_FACTOR_FORGOT_PASSWORD,
    });
    if (verifiedBootstrapDeviceSignal.required && !verifiedBootstrapDeviceSignal.verified) {
        throw new AppError(verifiedBootstrapDeviceSignal.reason || 'Fresh trusted device verification is required.', 403);
    }

    const updatedUser = await User.findOneAndUpdate(
        { email: requestEmail, isVerified: true },
        {
            $set: {
                phone: storedPhone || requestPhone,
                authAssurance: 'otp',
                authAssuranceAt: new Date(),
                authAssuranceAuthTime: null,
                resetEmailOtpVerifiedAt: null,
                resetOtpVerifiedAt: new Date(),
            },
        },
        {
            returnDocument: 'after',
            projection: 'name email phone avatar gender dob bio isAdmin adminRoles isVerified trustedDevices isSeller sellerActivatedAt accountState moderation loyalty createdAt',
            lean: true,
        }
    );

    if (!updatedUser) {
        throw phoneFactorFlowError();
    }

    await persistAuthSnapshot(updatedUser);
    await invalidateUserCacheByEmail(requestEmail);
    const { tokenState, ...publicFlowPayload } = issueOtpFlowToken({
        userId: updatedUser._id,
        purpose,
        factor: 'otp',
        signalBond: {
            ...(verifiedBootstrapDeviceSignal.deviceId ? { deviceId: verifiedBootstrapDeviceSignal.deviceId } : {}),
            ...(verifiedBootstrapDeviceSignal.deviceSessionHash
                ? { deviceSessionHash: verifiedBootstrapDeviceSignal.deviceSessionHash }
                : {}),
        },
    });
    await registerOtpFlowGrant({
        tokenId: tokenState?.tokenId,
        userId: updatedUser._id,
        purpose,
        factor: 'otp',
        currentStep: 'phone-factor-verified',
        nextStep: tokenState?.nextStep,
        expiresAt: publicFlowPayload.flowTokenExpiresAt,
    });

    return res.json({
        success: true,
        message: 'Firebase phone verification completed for password recovery.',
        purpose,
        phone: updatedUser.phone,
        ...publicFlowPayload,
    });
});

const generateBackupRecoveryCodes = asyncHandler(async (req, res) => {
    const user = await User.findById(req.user?._id, 'trustedDevices recoveryCodeState').lean();
    if (!user?._id) {
        throw new AppError('User not found', 404);
    }
    if (getPasskeyCount(user) <= 0) {
        throw new AppError('Register a passkey before creating backup recovery codes.', 409);
    }
    if (!hasFreshPasskeySession(req)) {
        throw new AppError('Fresh passkey verification is required before creating backup recovery codes.', 403);
    }
    requireDuoStepUp(req, { action: DUO_STEP_UP_ACTIONS.RECOVERY_SENSITIVE });

    const result = await generateRecoveryCodesForUser({ userId: user._id });
    await invalidateUserCache(req.authUid || '');
    await invalidateUserCacheByEmail(req.user?.email || '');

    recordAuthSecurityEvent({
        event: 'recovery_code',
        outcome: 'issued',
        reason: 'none',
        surface: 'recovery',
        req,
        meta: { activeCount: result.recoveryCodeState?.activeCount || 0 },
    });

    res.status(201).json({
        success: true,
        message: 'Backup recovery codes generated. Store them somewhere safe; they will not be shown again.',
        recoveryCodes: result.codes,
        recoveryCodeState: result.recoveryCodeState,
        recoveryReadiness: result.readiness,
    });
});

const verifyBackupRecoveryCode = asyncHandler(async (req, res) => {
    const email = normalizeEmail(req.body?.email);
    const code = String(req.body?.code || '').trim();
    const responseStartedAt = Date.now();

    if (!email || !code) {
        throw new AppError('Email and recovery code are required.', 400);
    }

    const recoveryCandidate = await User.findOne(
        { email, isVerified: true },
        'email'
    ).lean();
    if (!recoveryCandidate?._id) {
        await waitForRecoveryCodeVerificationWindow(responseStartedAt);
        recordAuthSecurityEvent({
            event: 'recovery_code',
            outcome: 'failure',
            reason: 'invalid',
            surface: 'recovery',
            req,
            meta: { statusCode: 401 },
        });
        throw new AppError('Recovery code is invalid or already used.', 401);
    }

    let recoveryResult = null;
    try {
        recoveryResult = await consumeRecoveryCodeForPasswordReset({
            email,
            code,
        });
    } catch (error) {
        await waitForRecoveryCodeVerificationWindow(responseStartedAt);
        recordAuthSecurityEvent({
            event: 'recovery_code',
            outcome: 'failure',
            reason: error?.message || 'invalid',
            surface: 'recovery',
            req,
            meta: { statusCode: error?.statusCode || 401 },
        });
        throw error;
    }

    const { user, recoveryCodeState } = recoveryResult;
    const { tokenState, ...publicFlowPayload } = issueOtpFlowToken({
        userId: user._id,
        purpose: 'forgot-password',
        factor: 'recovery-code',
        nextStep: 'reset-password',
        // Recovery codes are specifically the escape hatch for a lost device.
        // The signed flow token and server-side one-time grant remain replay
        // protected, but the flow must not depend on possession of the device
        // the user is trying to recover from.
        signalBond: {},
    });
    await registerOtpFlowGrant({
        tokenId: tokenState?.tokenId,
        userId: user._id,
        purpose: 'forgot-password',
        factor: 'recovery-code',
        currentStep: 'recovery-code-verified',
        nextStep: tokenState?.nextStep,
        expiresAt: publicFlowPayload.flowTokenExpiresAt,
    });

    await invalidateUserCacheByEmail(user.email || email);

    recordAuthSecurityEvent({
        event: 'recovery_code',
        outcome: 'success',
        reason: 'none',
        surface: 'recovery',
        req,
        meta: { activeCount: recoveryCodeState?.activeCount || 0 },
    });

    // Recovery verification is a high-risk moment: step down any lingering
    // step-up assurance on sibling sessions now. The requester holds no
    // session yet, so every session is a sibling. Password reset revokes
    // everything later; this closes the verify-to-reset window.
    void downgradeSiblingStepUp({
        userId: String(user?._id || ''),
        exceptSessionId: '',
        reason: 'recovery_code_verified',
    }).catch(() => undefined);

    res.json({
        success: true,
        message: 'Recovery code verified. You can now set a new password.',
        ...publicFlowPayload,
        recoveryCodeState,
    });
});

// @desc    Verify trusted device proof
// @route   POST /api/auth/verify-device
// @access  Private
const verifyDeviceChallenge = asyncHandler(async (req, res) => {
    const {
        token,
        method,
        proof,
        publicKeySpkiBase64,
        credential,
    } = req.body;
    if (!token || (!proof && !credential)) {
        throw new AppError('Trusted device token and proof or passkey credential are required', 400);
    }

    const { deviceId, deviceLabel } = extractTrustedDeviceContext(req);
    if (!deviceId) {
        throw new AppError('Trusted device identity is missing', 400);
    }

    if (!startTrafficBudgetCommit(req, res)) return undefined;
    const desktopHandoffTargetProof = req.body?.desktopHandoffTarget === true;
    if (desktopHandoffTargetProof && req.authToken?.desktop_handoff !== true) {
        throw new AppError('Desktop handoff target proof is not authorized for this session.', 403);
    }
    const expectedScope = desktopHandoffTargetProof ? 'desktop_handoff_target' : '';
    const verification = await verifyTrustedDeviceChallenge({
        user: req.user,
        authUid: req.authUid || '',
        authToken: req.authToken || null,
        token,
        method,
        proof,
        deviceId,
        deviceLabel,
        publicKeySpkiBase64,
        credential,
        expectedScope,
    });

    if (!verification.success) {
        recordAuthSecurityEvent({
            event: 'trusted_device_verify',
            outcome: 'failure',
            reason: verification.reason || 'invalid',
            surface: 'trusted_device',
            req,
            meta: { statusCode: 403 },
        });
        throw new AppError(`Trusted device verification failed: ${verification.reason}`, 403);
    }

    await invalidateUserCache(req.authUid || '');
    await invalidateUserCacheByEmail(req.user?.email || '');

    const trustedDevices = Array.isArray(req.user?.trustedDevices)
        ? req.user.trustedDevices.filter((device) => (
            String(device?.deviceId || '').trim() !== String(verification.trustedDevice?.deviceId || '').trim()
        ))
        : [];
    const policyUser = verification.trustedDevice
        ? { ...req.user, trustedDevices: [...trustedDevices, verification.trustedDevice] }
        : req.user;
    const webAuthnProof = verification.method === 'webauthn';
    // A passkey ceremony confers MFA-grade session assurance only when the
    // credential itself is MFA-eligible (mfa/admin scope or mfa.passkeys
    // membership; admins require a verified admin-scope passkey — see
    // mfaPolicyService.isEligiblePasskeyMfaDevice, the same check the
    // mfa-passkey-login flow applies). A recognition-scope enrollment
    // performed during this same login is device recognition, not an
    // independent second factor: it must never mint the `webauthn` amr,
    // aal2, or a step-up window.
    const webAuthnVerified = webAuthnProof
        && Boolean(verification.trustedDevice)
        && isEligiblePasskeyMfaDevice({ user: policyUser, device: verification.trustedDevice })
        && verification.trustedDevice?.webauthnUserVerified === true;
    const desktopHandoffBootstrap = desktopHandoffTargetProof
        ? verification.desktopHandoffBootstrap
        : null;
    const desktopHandoffMfaSatisfied = Boolean(
        desktopHandoffBootstrap?.loginMfaSatisfied
        && (
            !isAdminSubject(policyUser)
            || desktopHandoffBootstrap?.adminPasskeySatisfied
        )
    );
    const desktopHandoffMfaMarker = desktopHandoffMfaSatisfied
        ? buildDesktopHandoffMfaMarker(
            verification.trustedDevice?.deviceId || deviceId,
            { admin: isAdminSubject(policyUser) }
        )
        : '';
    const desktopHandoffAmr = desktopHandoffTargetProof
        ? [
            'desktop_handoff',
            'device_binding',
            ...(desktopHandoffMfaMarker ? ['mfa', desktopHandoffMfaMarker] : []),
        ]
        : [];
    const projectedLoginSession = desktopHandoffTargetProof
        ? {
            deviceId: verification.trustedDevice?.deviceId || deviceId,
            deviceMethod: 'browser_key',
            aal: desktopHandoffMfaMarker ? 'aal2' : 'aal1',
            amr: desktopHandoffAmr,
            stepUpUntil: null,
            webAuthnStepUpUntil: null,
        }
        : (req.authSession || null);
    const loginRisk = verification.postDeviceMfaRequired
        ? {
            forceStepUp: true,
            risk: { level: RISK_LEVELS.HIGH, reasons: [verification.postDeviceMfaReason || 'trusted_device_step_up'] },
            riskState: LOGIN_RISK_STATE_HIGH,
            stepUpReason: verification.postDeviceMfaReason || 'trusted_device_step_up',
        }
        : await evaluateRuntimeLoginRisk({ req, user: policyUser });
    if (denyBlockedLoginRisk({ req, res, loginRisk })) return undefined;
    const mfaState = await resolveLoginMfaState({
        req,
        user: policyUser,
        loginRisk,
        session: projectedLoginSession,
        deviceBinding: {
            deviceId: verification.trustedDevice?.deviceId || '',
            deviceSessionToken: verification.deviceSessionToken || '',
        },
    });

    if (mfaState.status === 'authenticated') {
        const webAuthnStepUpUntil = webAuthnVerified
            ? new Date(Date.now() + SESSION_STEP_UP_TTL_MS)
            : new Date(0);
        const persistedSession = await persistBrowserSessionForUser({
            req,
            res,
            user: policyUser,
            rotate: !desktopHandoffTargetProof && Boolean(req.authSession?.sessionId),
            resetAssurance: desktopHandoffTargetProof,
            deviceMethod: desktopHandoffTargetProof
                ? 'browser_key'
                : (webAuthnProof ? 'webauthn' : 'browser_key'),
            stepUpUntil: desktopHandoffTargetProof
                ? DESKTOP_HANDOFF_STEP_UP_SENTINEL
                : webAuthnStepUpUntil,
            webAuthnStepUpUntil: desktopHandoffTargetProof
                ? DESKTOP_HANDOFF_STEP_UP_SENTINEL
                : webAuthnStepUpUntil,
            additionalAmr: desktopHandoffTargetProof
                ? desktopHandoffAmr
                // `webauthn` names the transport; `mfa` is the completed-factor
                // claim the login policy actually checks
                // (mfaPolicyService.isLoginMfaSatisfied). Minting only the
                // transport rotated the session without the factor and made the
                // response report `authenticated` while the stored session was
                // still mfa_challenge_required.
                : (webAuthnVerified ? ['webauthn', 'mfa'] : ['device_binding']),
            riskState: loginRisk.riskState,
            // SECURITY (BUG-R2-C2-A5-H4): syncSession arms the money-movement OTP
            // window before the device gate, but only mints a session once the
            // status is `authenticated`. On the deferred device-challenge path
            // that left the window live with nothing bound to it, and hasOtpAssurance
            // fell back to auth_time equality — the shareable bearer attribute the
            // binding exists to stop relying on. Completing the challenge proves
            // device possession, so this is the ceremony's real completion point:
            // bind the window to the session it is creating.
            bindOtpAssurance: !desktopHandoffTargetProof
                && String(policyUser?.authAssurance || '').trim() === 'password+otp'
                && Number(policyUser?.authAssuranceAuthTime || 0) > 0
                && Number(policyUser?.authAssuranceAuthTime || 0) === Number(req.authToken?.auth_time || 0)
                && new Date(policyUser?.loginOtpAssuranceExpiresAt || 0).getTime() > Date.now(),
        });
        // This branch is the point where a response and its record can disagree:
        // the verdict above is computed from a projection, while the store is
        // written here. Logging both together makes the desktop MFA loop
        // (`authenticated` over a persisted `aal1`) a queryable event instead of
        // something only a user report can reveal. `policyRequired` is read from
        // the policy itself because a satisfied login returns `mfaPolicy: null`.
        const requiredMfa = Boolean(mfaState.policyRequired);
        const assuranceVerdict = resolvePersistedAssuranceVerdict({
            requiredMfa,
            persistedSession,
        });
        recordAuthSecurityEvent({
            event: 'session_assurance_persisted',
            outcome: assuranceVerdict.assuranceMismatch ? 'failure' : 'success',
            reason: 'none',
            surface: 'trusted_device',
            req,
            level: assuranceVerdict.assuranceMismatch ? 'warn' : 'info',
            meta: {
                responseStatus: 'authenticated',
                requiredMfa,
                persisted: assuranceVerdict.persisted,
                persistedAal: assuranceVerdict.persistedAal,
                amr: summarizeAmrForLog(persistedSession?.amr),
                assuranceMismatch: assuranceVerdict.assuranceMismatch,
            },
        });
    }

    const sessionPayload = buildSessionPayload({
        authUser: buildRequestAuthUser(req),
        authToken: req.authToken || null,
        authUid: req.authUid || '',
        authSession: mfaState.status === 'authenticated' ? (req.authSession || null) : null,
        user: policyUser,
        status: mfaState.status,
        deviceChallenge: null,
        mfaChallenge: mfaState.mfaChallenge,
        mfaPolicy: mfaState.mfaPolicy,
    });

    recordAuthSecurityEvent({
        event: 'trusted_device_verify',
        outcome: 'success',
        reason: 'none',
        surface: 'trusted_device',
        req,
        meta: {
            mode: verification.mode || '',
            method: verification.method || '',
            userVerified: webAuthnVerified,
            nextStatus: mfaState.status,
        },
    });

    const { desktopHandoffBootstrap: _desktopHandoffBootstrap, ...publicVerification } = verification;
    res.json({
        success: true,
        message: verification.mode === 'enroll'
            ? (mfaState.status === 'authenticated'
                ? 'Trusted device registered and verified'
                : 'Trusted device registered. Complete MFA to finish signing in.')
            : (mfaState.status === 'authenticated'
                ? 'Trusted device verified'
                : 'Trusted device verified. Complete MFA to finish signing in.'),
        ...sessionPayload,
        ...publicVerification,
        status: mfaState.status,
        deviceChallenge: null,
        mfaChallenge: mfaState.mfaChallenge,
        mfaPolicy: mfaState.mfaPolicy,
        requiresMfa: Boolean(mfaState.mfaPolicy?.mfaRequired || mfaState.mfaChallenge),
        mfaBlocked: Boolean(mfaState.mfaBlocked),
        mfaError: mfaState.mfaError || null,
    });
});

const logoutSession = asyncHandler(async (req, res) => {
    const existingSession = req.authSession?.sessionId
        ? req.authSession
        : await getBrowserSessionFromRequest(req);

    if (existingSession?.sessionId) {
        await revokeBrowserSession(existingSession.sessionId);
    }
    clearBrowserSessionCookie(res, req);
    res.json({
        success: true,
        status: 'signed_out',
    });
});

module.exports = {
    completeDuoLogin,
    completeEnterpriseLogin,
    establishSessionCookie,
    generateBackupRecoveryCodes,
    getSession,
    issueDesktopHandoffToken,
    prepareDesktopHandoff,
    issueDesktopOwnerAccessToken,
    requestBootstrapDeviceChallenge,
    startDuoStepUp,
    startDuoLogin,
    startEnterpriseLogin,
    verifyBackupRecoveryCode,
    syncSession,
    logoutSession,
    completePhoneFactorLogin,
    completePhoneFactorVerification,
    verifyDeviceChallenge,
};
