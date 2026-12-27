const {
    ADMIN_SECURITY_STATES,
    resolveAdminSecurityState,
} = require('../services/adminSecurityStateService');
const { buildDesktopHandoffMfaMarker } = require('../services/mfaPolicyService');

const now = Date.now();
const env = {
    NODE_ENV: 'test',
    ADMIN_SECURITY_STATE_ENGINE_V2: 'true',
    ADMIN_PASSKEY_ENROLLMENT: 'true',
    ADMIN_PASSKEY_CHALLENGE: 'true',
    ADMIN_RECOVERY_GRANTS: 'true',
    ADMIN_ASSURANCE_ENFORCEMENT: 'true',
    ADMIN_SECURITY_HASH_SECRET: 'a8F4q2L9v7X3m6K1p5R0t8W2z4N7c9B6Y1D3',
    ADMIN_REQUIRE_ALLOWLIST: 'true',
    ADMIN_ALLOWLIST_EMAILS: 'owner@example.com',
    MFA_ENABLED: 'true',
    MFA_PASSKEY_ENABLED: 'true',
    AUTH_WEBAUTHN_RP_ID: 'localhost',
    AUTH_WEBAUTHN_ORIGIN: 'http://localhost:5173',
    AUTH_WEBAUTHN_USER_VERIFICATION: 'required',
};

const passkey = {
    deviceId: 'device-admin-1234',
    method: 'webauthn',
    credentialScope: 'admin',
    adminEligibility: 'verified',
    webauthnCredentialIdBase64Url: 'credential-id',
    webauthnUserVerification: 'required',
    webauthnUserVerified: true,
    webauthnUserVerifiedAt: new Date(now - 1000),
    revokedAt: null,
    expiresAt: null,
};

const user = {
    _id: '507f1f77bcf86cd799439011',
    email: 'owner@example.com',
    isAdmin: true,
    isVerified: true,
    accountState: 'active',
    softDeleted: false,
    trustedDevices: [],
};

const request = (overrides = {}) => ({
    user,
    authIdentity: { emailVerified: true },
    authToken: { auth_time: Math.floor(now / 1000) },
    authSession: {
        sessionId: 'session-1',
        authTimeSeconds: Math.floor(now / 1000),
        deviceId: passkey.deviceId,
        amr: [],
    },
    ...overrides,
});

describe('admin security state engine', () => {
    test('requires supervised recovery when no approved admin factor exists', () => {
        const result = resolveAdminSecurityState({ req: request(), user, env, now });
        expect(result.state).toBe(ADMIN_SECURITY_STATES.ADMIN_RECOVERY_REQUIRED);
        expect(result.actions.allowAdminAccess).toBe(false);
    });

    test('allows enrollment only after a session-bound recovery authority exists', () => {
        const result = resolveAdminSecurityState({
            req: request(),
            user,
            env,
            now,
            recoveryAuthorityActive: true,
        });
        expect(result.state).toBe(ADMIN_SECURITY_STATES.ADMIN_ENROLLMENT_REQUIRED);
        expect(result.actions.canEnrollPasskey).toBe(true);
    });

    test('allows recovery enrollment to replace an existing unusable admin passkey', () => {
        const factorUser = { ...user, trustedDevices: [passkey] };
        const result = resolveAdminSecurityState({
            req: request({ user: factorUser }),
            user: factorUser,
            env,
            now,
            recoveryAuthorityActive: true,
        });

        expect(result.state).toBe(ADMIN_SECURITY_STATES.ADMIN_ENROLLMENT_REQUIRED);
        expect(result.adminSecurity.approvedPasskeyCount).toBe(1);
        expect(result.actions.canChallengePasskey).toBe(true);
        expect(result.actions.canEnrollPasskey).toBe(true);
        expect(result.actions.allowAdminAccess).toBe(false);
    });

    test('requires a challenge when an approved factor exists without fresh proof', () => {
        const factorUser = { ...user, trustedDevices: [passkey] };
        const result = resolveAdminSecurityState({ req: request({ user: factorUser }), user: factorUser, env, now });
        expect(result.state).toBe(ADMIN_SECURITY_STATES.ADMIN_CHALLENGE_REQUIRED);
        expect(result.actions.canChallengePasskey).toBe(true);
    });

    test('only offers the passkey challenge when the current browser holds an approved passkey', () => {
        const factorUser = { ...user, trustedDevices: [passkey] };
        const mismatch = resolveAdminSecurityState({
            req: request({
                user: factorUser,
                authSession: {
                    sessionId: 'session-1',
                    authTimeSeconds: Math.floor(now / 1000),
                    deviceId: 'device-other-browser-1',
                    amr: [],
                },
            }),
            user: factorUser,
            env,
            now,
        });
        expect(mismatch.state).toBe(ADMIN_SECURITY_STATES.ADMIN_CHALLENGE_REQUIRED);
        expect(mismatch.actions.canChallengePasskey).toBe(false);
        expect(mismatch.actions.canExchangeRecoveryGrant).toBe(true);

        const headerMatch = resolveAdminSecurityState({
            req: request({
                user: factorUser,
                headers: { 'x-aura-device-id': passkey.deviceId },
                authSession: {
                    sessionId: 'session-1',
                    authTimeSeconds: Math.floor(now / 1000),
                    deviceId: 'device-other-browser-1',
                    amr: [],
                },
            }),
            user: factorUser,
            env,
            now,
        });
        expect(headerMatch.actions.canChallengePasskey).toBe(true);
    });

    test('accepts only a current session-bound approved passkey assurance', () => {
        const factorUser = { ...user, trustedDevices: [passkey] };
        const req = request({
            user: factorUser,
            authSession: {
                sessionId: 'session-1',
                authTimeSeconds: Math.floor(now / 1000),
                deviceId: passkey.deviceId,
                amr: ['mfa', 'webauthn', 'passkey', 'admin_assurance'],
                webAuthnStepUpUntil: new Date(now + 60_000).toISOString(),
            },
        });
        const result = resolveAdminSecurityState({ req, user: factorUser, env, now });
        expect(result.state).toBe(ADMIN_SECURITY_STATES.ADMIN_VERIFIED);
        expect(result.adminSecurity.passkeyAssuranceActive).toBe(true);
    });

    test('does not upgrade device-level WebAuthn proof into admin assurance', () => {
        const factorUser = { ...user, trustedDevices: [passkey] };
        const req = request({
            user: factorUser,
            authSession: {
                sessionId: 'session-1',
                authTimeSeconds: Math.floor(now / 1000),
                deviceId: passkey.deviceId,
                amr: ['mfa', 'webauthn', 'passkey'],
                webAuthnStepUpUntil: new Date(now + 60_000).toISOString(),
            },
        });
        const result = resolveAdminSecurityState({ req, user: factorUser, env, now });
        expect(result.state).toBe(ADMIN_SECURITY_STATES.ADMIN_CHALLENGE_REQUIRED);
        expect(result.adminSecurity.passkeyAssuranceActive).toBe(false);
        expect(result.actions.allowAdminAccess).toBe(false);
    });

    test('does not treat a general TOTP AMR as admin verification', () => {
        const req = request({
            authSession: {
                sessionId: 'session-1',
                authTimeSeconds: Math.floor(now / 1000),
                amr: ['mfa', 'totp'],
                stepUpUntil: new Date(now + 60_000).toISOString(),
            },
        });
        const result = resolveAdminSecurityState({ req, user, env, now });
        expect(result.state).toBe(ADMIN_SECURITY_STATES.ADMIN_RECOVERY_REQUIRED);
        expect(result.verified).toBe(false);
    });

    test('does not let Duo substitute for the required admin passkey policy', () => {
        const req = request({
            authSession: {
                sessionId: 'session-1',
                authTimeSeconds: Math.floor(now / 1000),
                amr: ['mfa', 'duo'],
                stepUpUntil: new Date(now + 60_000).toISOString(),
            },
        });
        const duoEnv = {
            ...env,
            ADMIN_REQUIRE_PASSKEY: 'true',
            ADMIN_DUO_PROVIDER: 'true',
            DUO_ENABLED: 'true',
            DUO_CLIENT_ID: 'client-id',
            DUO_CLIENT_SECRET: 'client-secret',
            DUO_API_HOST: 'api.example.duosecurity.com',
            DUO_REDIRECT_URI: 'http://localhost:5173/auth/duo/callback',
        };
        const result = resolveAdminSecurityState({ req, user, env: duoEnv, now });
        expect(result.state).toBe(ADMIN_SECURITY_STATES.ADMIN_RECOVERY_REQUIRED);
        expect(result.verified).toBe(false);
    });

    test('requires fresh primary authentication before recovery or challenge', () => {
        const req = request({
            authToken: { auth_time: Math.floor((now - (20 * 60_000)) / 1000) },
            authSession: {
                sessionId: 'session-1',
                authTimeSeconds: Math.floor((now - (20 * 60_000)) / 1000),
                amr: [],
            },
        });
        const result = resolveAdminSecurityState({ req, user, env, now });
        expect(result.state).toBe(ADMIN_SECURITY_STATES.PRIMARY_REAUTH_REQUIRED);
    });

    const desktopSession = ({
        deviceId = 'device-desktop-1234',
        authAgeMs = 60_000,
        marker = buildDesktopHandoffMfaMarker(deviceId, { admin: true }),
    } = {}) => ({
        sessionId: 'session-desktop',
        authTimeSeconds: Math.floor((now - authAgeMs) / 1000),
        deviceId,
        deviceMethod: 'browser_key',
        amr: ['desktop_handoff', 'device_binding', 'mfa', marker],
    });

    test('accepts a target-proved admin desktop handoff as admin assurance', () => {
        const factorUser = { ...user, trustedDevices: [passkey] };
        const req = request({
            user: factorUser,
            authToken: { auth_time: Math.floor((now - 60_000) / 1000) },
            authSession: desktopSession(),
        });

        const result = resolveAdminSecurityState({ req, user: factorUser, env, now });

        expect(result.state).toBe(ADMIN_SECURITY_STATES.ADMIN_VERIFIED);
        expect(result.reason).toBe('desktop_handoff_assurance_active');
        expect(result.adminSecurity.desktopHandoffAssuranceActive).toBe(true);
        expect(result.actions.allowAdminAccess).toBe(true);
    });

    test('rejects the desktop handoff proof once the assurance window has elapsed', () => {
        const factorUser = { ...user, trustedDevices: [passkey] };
        const shortAssuranceEnv = {
            ...env,
            ADMIN_ASSURANCE_TTL_SECONDS: '120',
            ADMIN_RECOVERY_FRESH_AUTH_SECONDS: '600',
        };
        const req = request({
            user: factorUser,
            authToken: { auth_time: Math.floor((now - (5 * 60_000)) / 1000) },
            authSession: desktopSession({ authAgeMs: 5 * 60_000 }),
        });

        const result = resolveAdminSecurityState({ req, user: factorUser, env: shortAssuranceEnv, now });

        expect(result.state).toBe(ADMIN_SECURITY_STATES.ADMIN_CHALLENGE_REQUIRED);
        expect(result.adminSecurity.desktopHandoffAssuranceActive).toBe(false);
    });

    test('does not accept a generic desktop handoff marker as admin assurance', () => {
        const factorUser = { ...user, trustedDevices: [passkey] };
        const req = request({
            user: factorUser,
            authToken: { auth_time: Math.floor((now - 60_000) / 1000) },
            authSession: desktopSession({
                marker: buildDesktopHandoffMfaMarker('device-desktop-1234'),
            }),
        });

        const result = resolveAdminSecurityState({ req, user: factorUser, env, now });

        expect(result.state).toBe(ADMIN_SECURITY_STATES.ADMIN_CHALLENGE_REQUIRED);
        expect(result.adminSecurity.desktopHandoffAssuranceActive).toBe(false);
    });

    test('does not accept a desktop marker bound to another device', () => {
        const factorUser = { ...user, trustedDevices: [passkey] };
        const req = request({
            user: factorUser,
            authToken: { auth_time: Math.floor((now - 60_000) / 1000) },
            authSession: desktopSession({
                deviceId: 'device-desktop-1234',
                marker: buildDesktopHandoffMfaMarker('device-other-5678', { admin: true }),
            }),
        });

        const result = resolveAdminSecurityState({ req, user: factorUser, env, now });

        expect(result.state).toBe(ADMIN_SECURITY_STATES.ADMIN_CHALLENGE_REQUIRED);
        expect(result.adminSecurity.desktopHandoffAssuranceActive).toBe(false);
    });

    test('desktop handoff proof dies with the approved admin passkey', () => {
        const revokedPasskey = { ...passkey, revokedAt: new Date(now - 1000) };
        const revokedUser = {
            ...user,
            trustedDevices: [
                revokedPasskey,
                {
                    deviceId: 'device-desktop-1234',
                    method: 'browser_key',
                    revokedAt: null,
                    expiresAt: null,
                },
            ],
        };
        const req = request({
            user: revokedUser,
            authToken: { auth_time: Math.floor((now - 60_000) / 1000) },
            authSession: desktopSession(),
        });

        const result = resolveAdminSecurityState({ req, user: revokedUser, env, now });

        expect(result.state).toBe(ADMIN_SECURITY_STATES.ADMIN_RECOVERY_REQUIRED);
        expect(result.adminSecurity.desktopHandoffAssuranceActive).toBe(false);
    });
});
