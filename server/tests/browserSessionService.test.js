describe('browserSessionService', () => {
    const originalEnv = { ...process.env };

    const createResponseStub = () => {
        const headers = new Map();
        return {
            getHeader: (name) => headers.get(name),
            setHeader: (name, value) => headers.set(name, value),
        };
    };

    const getCookieMaxAge = (res) => {
        const [cookie = ''] = res.getHeader('Set-Cookie') || [];
        const match = cookie.match(/(?:^|;\s*)Max-Age=(\d+)/);
        return match ? Number(match[1]) : null;
    };

    afterEach(() => {
        process.env = { ...originalEnv };
        jest.resetModules();
        jest.clearAllMocks();
    });

    test('creates opaque browser sessions with hardened cookies and assurance metadata', async () => {
        process.env.AUTH_SESSION_ADMIN_HOSTS = 'admin.aura.local';
        process.env.AUTH_SESSION_COOKIE_SECURE = 'true';

        let browserSessionService;

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => null,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({
                    deviceId: 'device-admin-1',
                    deviceLabel: 'Admin Browser',
                }),
            }));

            browserSessionService = require('../services/browserSessionService');
        });

        const nowSeconds = Math.floor(Date.now() / 1000);
        const req = {
            headers: {
                host: 'admin.aura.local',
                'x-forwarded-proto': 'https',
            },
            secure: true,
        };
        const res = createResponseStub();
        const passkeyStepUpUntil = new Date(Date.now() + 5 * 60 * 1000).toISOString();

        const session = await browserSessionService.createBrowserSession({
            req,
            res,
            user: {
                _id: '507f1f77bcf86cd799439011',
                email: 'admin@example.com',
                name: 'Admin User',
                phone: '+919876543210',
                isAdmin: true,
                isSeller: false,
                isVerified: true,
                authAssurance: 'password+otp',
                loginOtpAssuranceExpiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
            },
            authUid: 'firebase-admin-1',
            authToken: {
                email: 'admin@example.com',
                email_verified: true,
                name: 'Admin User',
                phone_number: '+919876543210',
                auth_time: nowSeconds - 30,
                iat: nowSeconds - 30,
                exp: nowSeconds + 3600,
                firebase: {
                    sign_in_provider: 'password',
                },
            },
            deviceMethod: 'webauthn',
            stepUpUntil: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
            webAuthnStepUpUntil: passkeyStepUpUntil,
            additionalAmr: ['otp', 'webauthn'],
        });

        const storedSession = await browserSessionService.getBrowserSession(session.sessionId);
        const setCookieHeader = res.getHeader('Set-Cookie');

        expect(session.sessionId).toBeTruthy();
        expect(session.userId).toBe('507f1f77bcf86cd799439011');
        expect(session.scope).toBe('admin');
        expect(session.deviceId).toBe('device-admin-1');
        expect(session.deviceMethod).toBe('webauthn');
        expect(session.aal).toBe('aal2');
        expect(session.amr).toEqual(expect.arrayContaining(['password', 'otp', 'webauthn']));
        expect(session.webAuthnStepUpUntil).toBe(passkeyStepUpUntil);
        expect(storedSession).toMatchObject({
            sessionId: session.sessionId,
            firebaseUid: 'firebase-admin-1',
            email: 'admin@example.com',
        });
        expect(setCookieHeader).toEqual(expect.arrayContaining([
            expect.stringContaining('aura_sid='),
        ]));
        expect(setCookieHeader[0]).toContain('HttpOnly');
        expect(setCookieHeader[0]).toContain('Secure');
        expect(setCookieHeader[0]).toContain('SameSite=Strict');

        const otpStepUpUntil = new Date(Date.now() + 9 * 60 * 1000).toISOString();
        const refreshedIssuedAt = nowSeconds + 60;
        const refreshedExpiresAt = nowSeconds + 7200;
        const refreshedSession = await browserSessionService.refreshBrowserSession({
            req,
            currentSession: session,
            user: {
                _id: '507f1f77bcf86cd799439011',
                email: 'admin@example.com',
                isAdmin: true,
            },
            authUid: 'firebase-admin-1',
            authToken: {
                auth_time: nowSeconds - 15,
                iat: refreshedIssuedAt,
                exp: refreshedExpiresAt,
                firebase: {
                    sign_in_provider: 'password',
                },
            },
            stepUpUntil: otpStepUpUntil,
            additionalAmr: ['otp', 'mfa'],
        });

        expect(refreshedSession.stepUpUntil).toBe(otpStepUpUntil);
        expect(refreshedSession.webAuthnStepUpUntil).toBe(passkeyStepUpUntil);
        expect(refreshedSession.authTimeSeconds).toBe(nowSeconds - 15);
        expect(refreshedSession.issuedAtSeconds).toBe(refreshedIssuedAt);
        expect(refreshedSession.firebaseExpiresAtSeconds).toBe(refreshedExpiresAt);
        // SECURITY (BUG-R2-C2-A5-H2): a second factor is ceremony evidence, not
        // lineage state. `webauthn` was only on the previous session's amr and is
        // deliberately not inherited through rotation; `otp`/`mfa` come from the
        // ceremony this refresh actually performed. The passkey window still
        // rides along on webAuthnStepUpUntil, so aal2 is unaffected.
        expect(refreshedSession.amr).toEqual(expect.arrayContaining(['otp', 'mfa']));
        expect(refreshedSession.amr).not.toContain('webauthn');
        expect(refreshedSession.aal).toBe('aal2');
    });

    test('does not carry a second factor across rotation of a stolen session', async () => {
        let service;
        // A passkey ceremony mints `webauthn`; an attacker who steals that
        // session and rotates it must not keep satisfying hasSessionSecondFactor
        // (and therefore ADMIN_REQUIRE_2FA / ADMIN_REQUIRE_PASSKEY).
        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => null,
                flags: { redisPrefix: 'test' },
            }));
            service = require('../services/browserSessionService');
        });

        const nowSeconds = Math.floor(Date.now() / 1000);
        const req = { headers: { host: 'admin.aura.local', 'x-forwarded-proto': 'https' }, secure: true };
        const previousSession = {
            sessionId: 'stolen-session',
            amr: ['password', 'webauthn', 'mfa', 'totp'],
            deviceMethod: 'webauthn',
            webAuthnStepUpUntil: null,
            stepUpUntil: null,
            authTimeSeconds: nowSeconds - 60,
            issuedAtSeconds: nowSeconds - 60,
            firebaseExpiresAtSeconds: nowSeconds + 3600,
            createdAtSeconds: nowSeconds - 60,
            absoluteExpiresAtSeconds: nowSeconds + 3600,
            lastSeenAtSeconds: nowSeconds - 60,
        };

        const rotated = await service.refreshBrowserSession({
            req,
            currentSession: previousSession,
            user: { _id: '507f1f77bcf86cd799439011', email: 'admin@example.com', isAdmin: true },
            authUid: 'firebase-admin-1',
            authToken: {
                auth_time: nowSeconds - 60,
                iat: nowSeconds,
                exp: nowSeconds + 3600,
                firebase: { sign_in_provider: 'password' },
            },
        });

        expect(rotated.amr).not.toContain('webauthn');
        expect(rotated.amr).not.toContain('mfa');
        expect(rotated.amr).not.toContain('totp');
        expect(rotated.aal).toBe('aal1');
        // The transport method is lineage state and does carry over — what did not
        // carry over is the claim that a second factor was verified.
        expect(rotated.deviceMethod).toBe('webauthn');
    });

    test('keeps a live admin passkey assurance across an implicit refresh but drops it on rotation', async () => {
        let service;
        let evaluateLogin;

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => null,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({
                    deviceId: 'admin-device-refresh',
                    deviceLabel: 'Admin Browser',
                }),
            }));
            service = require('../services/browserSessionService');
            ({ evaluateLogin } = require('../services/mfaPolicyService'));
        });

        const nowSeconds = Math.floor(Date.now() / 1000);
        const stepUpUntil = new Date(Date.now() + 5 * 60 * 1000).toISOString();
        const req = {
            headers: { host: 'admin.aura.local', 'x-forwarded-proto': 'https' },
            secure: true,
        };
        const user = {
            _id: '507f1f77bcf86cd799439097',
            email: 'admin-refresh@example.com',
            isAdmin: true,
            trustedDevices: [{
                deviceId: 'admin-device-refresh',
                method: 'webauthn',
                webauthnCredentialIdBase64Url: 'admin-credential-refresh',
                webauthnUserVerified: true,
                credentialScope: 'admin',
                adminEligibility: 'verified',
            }],
        };
        const authToken = {
            auth_time: nowSeconds - 30,
            iat: nowSeconds - 30,
            exp: nowSeconds + 3600,
            firebase: { sign_in_provider: 'password' },
        };
        const env = {
            MFA_ENABLED: 'true',
            MFA_PASSKEY_ENABLED: 'true',
            MFA_REQUIRED_FOR_ADMINS: 'true',
        };

        const session = await service.createBrowserSession({
            req,
            user,
            authUid: 'firebase-admin-refresh',
            authToken,
            deviceMethod: 'webauthn',
            stepUpUntil,
            webAuthnStepUpUntil: stepUpUntil,
            additionalAmr: ['webauthn', 'passkey', 'mfa'],
        });

        // `/api/auth/session` re-persists the cookie session through
        // establishSessionCookie. That is an implicit refresh of the same
        // session, not a new ceremony, and must not erase the factor the live
        // step-up window still backs.
        const refreshed = await service.refreshBrowserSession({
            req,
            currentSession: session,
            user,
            authUid: 'firebase-admin-refresh',
            authToken,
        });

        expect(refreshed.sessionId).toBe(session.sessionId);
        expect(refreshed.amr).toEqual(expect.arrayContaining(['webauthn', 'passkey', 'mfa']));
        expect(evaluateLogin({ env, user, context: { session: refreshed } })).toMatchObject({
            mfaRequired: false,
            satisfied: true,
        });

        // A rotation mints a new session id and must re-earn its factors even
        // while the old window is still live.
        const rotated = await service.refreshBrowserSession({
            req,
            currentSession: session,
            user,
            authUid: 'firebase-admin-refresh',
            authToken,
            rotate: true,
        });

        expect(rotated.sessionId).not.toBe(session.sessionId);
        expect(rotated.amr).not.toContain('webauthn');
        expect(rotated.amr).not.toContain('passkey');
        expect(rotated.amr).not.toContain('mfa');
        expect(evaluateLogin({ env, user, context: { session: rotated } })).toMatchObject({
            mfaRequired: true,
            satisfied: false,
        });
    });

    test('keeps a device-bound desktop handoff MFA across refresh and rotation', async () => {
        let service;
        let evaluateLogin;
        let buildDesktopHandoffMfaMarker;

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => null,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({
                    deviceId: 'desktop-handoff-device',
                    deviceLabel: 'Aura Desktop',
                }),
            }));
            service = require('../services/browserSessionService');
            ({ evaluateLogin, buildDesktopHandoffMfaMarker } = require('../services/mfaPolicyService'));
        });

        const nowSeconds = Math.floor(Date.now() / 1000);
        const req = {
            headers: { host: 'admin.aura.local', 'x-forwarded-proto': 'https' },
            secure: true,
        };
        const user = {
            _id: '507f1f77bcf86cd799439099',
            email: 'desktop-handoff@example.com',
            isAdmin: true,
        };
        const authToken = {
            auth_time: nowSeconds - 30,
            iat: nowSeconds - 30,
            exp: nowSeconds + 3600,
            firebase: { sign_in_provider: 'custom' },
        };
        const env = {
            MFA_ENABLED: 'true',
            MFA_PASSKEY_ENABLED: 'true',
            MFA_REQUIRED_FOR_ADMINS: 'true',
        };
        const marker = buildDesktopHandoffMfaMarker('desktop-handoff-device', { admin: true });
        const session = await service.createBrowserSession({
            req,
            user,
            authUid: 'firebase-desktop-handoff',
            authToken,
            deviceMethod: 'browser_key',
            additionalAmr: ['desktop_handoff', 'device_binding', 'mfa', marker],
        });

        // The handoff session has no step-up window to carry the factor; the
        // device-bound marker is the evidence. Every `/api/auth/session`
        // re-persist must not downgrade it back to an MFA challenge.
        const refreshed = await service.refreshBrowserSession({
            req,
            currentSession: session,
            user,
            authUid: 'firebase-desktop-handoff',
            authToken,
        });

        expect(refreshed.sessionId).toBe(session.sessionId);
        expect(refreshed.amr).toEqual(expect.arrayContaining(['desktop_handoff', 'device_binding', 'mfa', marker]));
        expect(refreshed.aal).toBe('aal2');
        expect(evaluateLogin({ env, user, context: { session: refreshed } })).toMatchObject({
            mfaRequired: false,
            satisfied: true,
        });

        const rotated = await service.refreshBrowserSession({
            req,
            currentSession: session,
            user,
            authUid: 'firebase-desktop-handoff',
            authToken,
            rotate: true,
        });

        expect(rotated.sessionId).not.toBe(session.sessionId);
        expect(rotated.amr).toEqual(expect.arrayContaining(['mfa', marker]));
        expect(evaluateLogin({ env, user, context: { session: rotated } })).toMatchObject({
            mfaRequired: false,
            satisfied: true,
        });
    });

    test('drops a desktop handoff MFA marker that is not bound to the session device', async () => {
        let service;
        let evaluateLogin;
        let buildDesktopHandoffMfaMarker;

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => null,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({
                    deviceId: 'desktop-handoff-device',
                    deviceLabel: 'Aura Desktop',
                }),
            }));
            service = require('../services/browserSessionService');
            ({ evaluateLogin, buildDesktopHandoffMfaMarker } = require('../services/mfaPolicyService'));
        });

        const nowSeconds = Math.floor(Date.now() / 1000);
        const req = {
            headers: { host: 'admin.aura.local', 'x-forwarded-proto': 'https' },
            secure: true,
        };
        const user = {
            _id: '507f1f77bcf86cd79943909a',
            email: 'desktop-handoff-unbound@example.com',
            isAdmin: true,
        };
        const authToken = {
            auth_time: nowSeconds - 30,
            iat: nowSeconds - 30,
            exp: nowSeconds + 3600,
            firebase: { sign_in_provider: 'custom' },
        };
        const env = {
            MFA_ENABLED: 'true',
            MFA_PASSKEY_ENABLED: 'true',
            MFA_REQUIRED_FOR_ADMINS: 'true',
        };
        const foreignMarker = buildDesktopHandoffMfaMarker('some-other-device', { admin: true });
        const session = await service.createBrowserSession({
            req,
            user,
            authUid: 'firebase-desktop-handoff-unbound',
            authToken,
            deviceMethod: 'browser_key',
            additionalAmr: ['desktop_handoff', 'device_binding', 'mfa', foreignMarker],
        });

        const refreshed = await service.refreshBrowserSession({
            req,
            currentSession: session,
            user,
            authUid: 'firebase-desktop-handoff-unbound',
            authToken,
        });

        expect(refreshed.amr).toContain(foreignMarker);
        expect(refreshed.amr).not.toContain('mfa');
        expect(refreshed.aal).toBe('aal1');
        expect(evaluateLogin({ env, user, context: { session: refreshed } })).toMatchObject({
            mfaRequired: true,
            satisfied: false,
        });
    });

    test.each([
        ['near its absolute deadline', 10 * 1000],
        ['after its absolute deadline', -1000],
    ])('caps a refreshed cookie by the session record when it is %s', async (_label, remainingMs) => {
        process.env.AUTH_SESSION_IDLE_TTL_MS = String(5 * 60 * 1000);
        process.env.AUTH_SESSION_ABSOLUTE_TTL_MS = String(5 * 60 * 1000);

        let browserSessionService;

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => null,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({
                    deviceId: 'device-cookie-deadline',
                    deviceLabel: 'Cookie Deadline Browser',
                }),
            }));
            browserSessionService = require('../services/browserSessionService');
        });

        const nowSeconds = Math.floor(Date.now() / 1000);
        const req = {
            headers: { host: 'localhost:5173' },
            secure: false,
        };
        const user = {
            _id: '507f1f77bcf86cd799439098',
            email: 'cookie-deadline@example.com',
            name: 'Cookie Deadline User',
            isAdmin: false,
            isSeller: false,
            isVerified: true,
        };
        const authToken = {
            email: user.email,
            email_verified: true,
            auth_time: nowSeconds - 30,
            iat: nowSeconds - 30,
            exp: nowSeconds + 3600,
            firebase: { sign_in_provider: 'password' },
        };
        const originalSession = await browserSessionService.createBrowserSession({
            req,
            user,
            authUid: 'firebase-cookie-deadline',
            authToken,
        });
        const expectedAbsoluteExpiresAtMs = Date.now() + remainingMs;
        const currentSession = {
            ...originalSession,
            createdAt: new Date(expectedAbsoluteExpiresAtMs - (5 * 60 * 1000)).toISOString(),
            absoluteExpiresAt: new Date(expectedAbsoluteExpiresAtMs).toISOString(),
        };
        const res = createResponseStub();

        const refreshedSession = await browserSessionService.refreshBrowserSession({
            req,
            res,
            currentSession,
            user,
            authUid: 'firebase-cookie-deadline',
            authToken,
        });

        expect(new Date(refreshedSession.absoluteExpiresAt).getTime()).toBe(expectedAbsoluteExpiresAtMs);
        if (remainingMs > 0) {
            expect(getCookieMaxAge(res)).toBeGreaterThan(0);
            expect(getCookieMaxAge(res)).toBeLessThanOrEqual(Math.floor(remainingMs / 1000));
        } else {
            expect(getCookieMaxAge(res)).toBe(0);
        }
    });

    test('atomic session touch preserves a concurrently refreshed Firebase expiry snapshot', async () => {
        const redisData = new Map();
        const redisClient = {
            setEx: jest.fn(async (key, _ttl, value) => redisData.set(key, value)),
            get: jest.fn(async (key) => redisData.get(key) || null),
            del: jest.fn(async (key) => redisData.delete(key)),
            sAdd: jest.fn().mockResolvedValue(1),
            sRem: jest.fn().mockResolvedValue(1),
            expire: jest.fn().mockResolvedValue(1),
            eval: jest.fn(async (_script, { keys, arguments: args }) => {
                const raw = redisData.get(keys[0]);
                if (!raw) return null;
                const record = JSON.parse(raw);
                record.lastSeenAt = args[0];
                record.idleExpiresAt = args[1];
                const serialized = JSON.stringify(record);
                redisData.set(keys[0], serialized);
                return serialized;
            }),
        };
        let browserSessionService;

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => redisClient,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({
                    deviceId: 'device-atomic-touch',
                    deviceLabel: 'Atomic Touch Browser',
                }),
            }));
            browserSessionService = require('../services/browserSessionService');
        });

        const nowSeconds = Math.floor(Date.now() / 1000);
        const user = {
            _id: '507f1f77bcf86cd799439099',
            email: 'atomic-touch@example.com',
            name: 'Atomic Touch User',
            isAdmin: false,
            isSeller: false,
            isVerified: true,
        };
        const originalSession = await browserSessionService.createBrowserSession({
            req: { headers: { host: 'app.aura.local' } },
            user,
            authUid: 'firebase-atomic-touch',
            authToken: {
                email: user.email,
                email_verified: true,
                auth_time: nowSeconds - 30,
                iat: nowSeconds - 30,
                exp: nowSeconds + 3600,
                firebase: { sign_in_provider: 'password' },
            },
        });
        const refreshedExpiry = nowSeconds + 7200;
        await browserSessionService.refreshBrowserSession({
            req: { headers: { host: 'app.aura.local' } },
            currentSession: originalSession,
            user,
            authUid: 'firebase-atomic-touch',
            authToken: {
                email: user.email,
                email_verified: true,
                auth_time: nowSeconds - 10,
                iat: nowSeconds + 30,
                exp: refreshedExpiry,
                firebase: { sign_in_provider: 'password' },
            },
        });

        const touched = await browserSessionService.touchBrowserSession({
            ...originalSession,
            lastSeenAt: new Date(Date.now() - (10 * 60 * 1000)).toISOString(),
        });
        const stored = await browserSessionService.getBrowserSession(originalSession.sessionId);

        expect(redisClient.eval).toHaveBeenCalledTimes(1);
        expect(touched.firebaseExpiresAtSeconds).toBe(refreshedExpiry);
        expect(stored.firebaseExpiresAtSeconds).toBe(refreshedExpiry);
        expect(stored.issuedAtSeconds).toBe(nowSeconds + 30);
    });

    test('does not infer AAL2 from a WebAuthn transport when UV was not observed', async () => {
        let browserSessionService;

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => null,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({
                    deviceId: 'device-public-no-uv',
                    deviceLabel: 'Public passkey',
                }),
            }));
            browserSessionService = require('../services/browserSessionService');
        });

        const nowSeconds = Math.floor(Date.now() / 1000);
        const session = await browserSessionService.createBrowserSession({
            req: { headers: { host: 'app.aura.local' } },
            res: createResponseStub(),
            user: {
                _id: '507f1f77bcf86cd799439012',
                email: 'public@example.com',
                authAssurance: 'password',
            },
            authUid: 'firebase-public-1',
            authToken: {
                auth_time: nowSeconds,
                iat: nowSeconds,
                exp: nowSeconds + 3600,
                firebase: { sign_in_provider: 'password' },
            },
            deviceMethod: 'webauthn',
            stepUpUntil: new Date(0),
            additionalAmr: ['device_binding'],
        });

        expect(session.deviceMethod).toBe('webauthn');
        expect(session.aal).toBe('aal1');
        expect(session.amr).toContain('device_binding');
        expect(session.amr).not.toContain('webauthn');
    });

    test('uses persisted user provider ids for session identity and social AMR', async () => {
        let browserSessionService;

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => null,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({
                    deviceId: 'device-social-google',
                    deviceLabel: 'Google Browser',
                }),
            }));
            browserSessionService = require('../services/browserSessionService');
        });

        const nowSeconds = Math.floor(Date.now() / 1000);
        const session = await browserSessionService.createBrowserSession({
            req: { headers: { host: 'app.aura.local' } },
            res: createResponseStub(),
            user: {
                _id: '507f1f77bcf86cd799439013',
                email: 'social@example.com',
                name: 'Social User',
                avatar: 'https://cdn.example.com/social-avatar.jpg',
                providerIds: ['google.com'],
                authAssurance: 'none',
            },
            authUid: 'firebase-social-google',
            authToken: {
                email: 'social@example.com',
                email_verified: true,
                auth_time: nowSeconds,
                iat: nowSeconds,
                exp: nowSeconds + 3600,
            },
        });

        expect(session.providerIds).toEqual(['google.com']);
        expect(session.amr).toContain('social_google');
        expect(session.email).toBe('social@example.com');
        expect(session.displayName).toBe('Social User');
    });

    test('rotates and revokes opaque browser sessions', async () => {
        let browserSessionService;

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => null,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({
                    deviceId: 'device-seller-1',
                    deviceLabel: 'Seller Browser',
                }),
            }));

            browserSessionService = require('../services/browserSessionService');
        });

        const nowSeconds = Math.floor(Date.now() / 1000);
        const req = {
            headers: {
                host: 'localhost:5173',
            },
            secure: false,
        };

        const firstSession = await browserSessionService.createBrowserSession({
            req,
            user: {
                _id: '507f1f77bcf86cd799439012',
                email: 'seller@example.com',
                name: 'Seller User',
                phone: '+919876543211',
                isAdmin: false,
                isSeller: true,
                isVerified: true,
                authAssurance: 'none',
            },
            authUid: 'firebase-seller-1',
            authToken: {
                email: 'seller@example.com',
                email_verified: true,
                name: 'Seller User',
                phone_number: '+919876543211',
                auth_time: nowSeconds - 60,
                iat: nowSeconds - 60,
                exp: nowSeconds + 3600,
                firebase: {
                    sign_in_provider: 'google.com',
                },
            },
        });

        const rotatedSession = await browserSessionService.refreshBrowserSession({
            req,
            currentSession: firstSession,
            user: {
                _id: '507f1f77bcf86cd799439012',
                email: 'seller@example.com',
                name: 'Seller User',
                phone: '+919876543211',
                isAdmin: false,
                isSeller: true,
                isVerified: true,
                authAssurance: 'none',
            },
            authUid: 'firebase-seller-1',
            authToken: {
                email: 'seller@example.com',
                email_verified: true,
                name: 'Seller User',
                phone_number: '+919876543211',
                auth_time: nowSeconds - 10,
                iat: nowSeconds - 10,
                exp: nowSeconds + 3600,
                firebase: {
                    sign_in_provider: 'google.com',
                },
            },
            deviceMethod: 'browser_key',
            rotate: true,
        });

        expect(rotatedSession.sessionId).not.toBe(firstSession.sessionId);
        expect(rotatedSession.scope).toBe('seller');
        expect(rotatedSession.deviceMethod).toBe('browser_key');
        expect(rotatedSession.aal).toBe('aal1');
        expect(rotatedSession.amr).toEqual(expect.arrayContaining(['social_google', 'device_binding']));
        expect(rotatedSession.amr).not.toContain('trusted_device');
        await expect(browserSessionService.getBrowserSession(firstSession.sessionId)).resolves.toBeNull();

        await browserSessionService.revokeBrowserSession(rotatedSession.sessionId);
        await expect(browserSessionService.getBrowserSession(rotatedSession.sessionId)).resolves.toBeNull();
    });

    test('revokes all opaque browser sessions for a user after credential reset', async () => {
        let browserSessionService;

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => null,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({
                    deviceId: 'device-reset-session-1',
                    deviceLabel: 'Reset Session Browser',
                }),
            }));

            browserSessionService = require('../services/browserSessionService');
        });

        const nowSeconds = Math.floor(Date.now() / 1000);
        const req = {
            headers: {
                host: 'localhost:5173',
            },
            secure: false,
        };
        const targetUser = {
            _id: '507f1f77bcf86cd799439022',
            email: 'reset-session@example.com',
            name: 'Reset Session',
            phone: '+919876543221',
            isAdmin: false,
            isSeller: false,
            isVerified: true,
            authAssurance: 'none',
        };
        const otherUser = {
            ...targetUser,
            _id: '507f1f77bcf86cd799439023',
            email: 'other-session@example.com',
        };
        const authToken = {
            email: targetUser.email,
            email_verified: true,
            name: targetUser.name,
            phone_number: targetUser.phone,
            auth_time: nowSeconds - 60,
            iat: nowSeconds - 60,
            exp: nowSeconds + 3600,
            firebase: {
                sign_in_provider: 'password',
            },
        };

        const firstSession = await browserSessionService.createBrowserSession({
            req,
            user: targetUser,
            authUid: 'firebase-reset-session',
            authToken,
        });
        const secondSession = await browserSessionService.createBrowserSession({
            req,
            user: targetUser,
            authUid: 'firebase-reset-session',
            authToken,
        });
        const otherSession = await browserSessionService.createBrowserSession({
            req,
            user: otherUser,
            authUid: 'firebase-other-session',
            authToken: {
                ...authToken,
                email: otherUser.email,
            },
        });

        const result = await browserSessionService.revokeBrowserSessionsForUser(targetUser._id);

        expect(result.revoked).toBe(2);
        await expect(browserSessionService.getBrowserSession(firstSession.sessionId)).resolves.toBeNull();
        await expect(browserSessionService.getBrowserSession(secondSession.sessionId)).resolves.toBeNull();
        await expect(browserSessionService.getBrowserSession(otherSession.sessionId)).resolves.toMatchObject({
            sessionId: otherSession.sessionId,
            userId: otherUser._id,
        });
    });

    test('uses variadic Redis DEL arguments when revoking all sessions for a user', async () => {
        process.env.NODE_ENV = 'production';
        delete process.env.AUTH_SESSION_ALLOW_MEMORY_FALLBACK;

        let browserSessionService;
        const redisClient = {
            sMembers: jest.fn().mockResolvedValue(['sid-one', 'sid-two']),
            del: jest.fn(async (...keys) => {
                if (keys.some((key) => typeof key !== 'string')) {
                    throw new TypeError('"arguments[1]" must be of type "string | Buffer", got object instead.');
                }
                return keys.length;
            }),
        };

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => redisClient,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({}),
            }));

            browserSessionService = require('../services/browserSessionService');
        });

        const result = await browserSessionService.revokeBrowserSessionsForUser('507f1f77bcf86cd799439024');

        expect(result).toEqual({ revoked: 2 });
        expect(redisClient.del).toHaveBeenCalledWith(
            '{test:auth}:session:sid-one',
            '{test:auth}:session:sid-two',
            '{test:auth}:user_sessions:507f1f77bcf86cd799439024'
        );
    });

    test('flattens Redis scanIterator key batches when revoking sessions for a user', async () => {
        process.env.NODE_ENV = 'production';
        delete process.env.AUTH_SESSION_ALLOW_MEMORY_FALLBACK;

        let browserSessionService;
        const targetUserId = '507f1f77bcf86cd799439025';
        const targetKey = '{test:auth}:session:sid-scan-target';
        const otherKey = '{test:auth}:session:sid-scan-other';
        const redisClient = {
            sMembers: jest.fn().mockResolvedValue([]),
            scanIterator: jest.fn(async function* scanIterator() {
                yield [targetKey, otherKey];
            }),
            get: jest.fn(async (key) => {
                if (typeof key !== 'string') {
                    throw new TypeError('"arguments[1]" must be of type "string | Buffer", got object instead.');
                }
                if (key === targetKey) return JSON.stringify({ userId: targetUserId });
                if (key === otherKey) return JSON.stringify({ userId: '507f1f77bcf86cd799439026' });
                return null;
            }),
            del: jest.fn(async (...keys) => {
                if (keys.some((key) => typeof key !== 'string')) {
                    throw new TypeError('"arguments[1]" must be of type "string | Buffer", got object instead.');
                }
                return keys.length;
            }),
        };

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => redisClient,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({}),
            }));

            browserSessionService = require('../services/browserSessionService');
        });

        const result = await browserSessionService.revokeBrowserSessionsForUser(targetUserId);

        expect(result).toEqual({ revoked: 1 });
        expect(redisClient.get).toHaveBeenCalledWith(targetKey);
        expect(redisClient.get).toHaveBeenCalledWith(otherKey);
        expect(redisClient.del).toHaveBeenCalledWith(targetKey);
    });

    test('uses SameSite=None for secure loopback frontends talking to a remote API origin', async () => {
        process.env.AUTH_SESSION_COOKIE_SECURE = 'true';

        let browserSessionService;

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => null,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({
                    deviceId: 'device-loopback-1',
                    deviceLabel: 'Loopback Browser',
                }),
            }));

            browserSessionService = require('../services/browserSessionService');
        });

        const nowSeconds = Math.floor(Date.now() / 1000);
        const req = {
            headers: {
                host: 'api.aura-aws.internal',
                origin: 'http://localhost:4173',
                'x-forwarded-proto': 'https',
            },
            secure: true,
        };
        const res = createResponseStub();

        await browserSessionService.createBrowserSession({
            req,
            res,
            user: {
                _id: '507f1f77bcf86cd799439013',
                email: 'loopback@example.com',
                name: 'Loopback User',
                phone: '+919876543212',
                isAdmin: false,
                isSeller: false,
                isVerified: true,
                authAssurance: 'none',
            },
            authUid: 'firebase-loopback-1',
            authToken: {
                email: 'loopback@example.com',
                email_verified: true,
                name: 'Loopback User',
                phone_number: '+919876543212',
                auth_time: nowSeconds - 15,
                iat: nowSeconds - 15,
                exp: nowSeconds + 3600,
                firebase: {
                    sign_in_provider: 'password',
                },
            },
        });

        const setCookieHeader = res.getHeader('Set-Cookie');

        expect(setCookieHeader).toEqual(expect.arrayContaining([
            expect.stringContaining('aura_sid='),
        ]));
        expect(setCookieHeader[0]).toContain('Secure');
        expect(setCookieHeader[0]).toContain('SameSite=None');
    });

    test('never grants SameSite=None to an unlisted origin, even when the env default says none', async () => {
        // Regression: the AWS bootstrap set AUTH_SESSION_SAME_SITE=none, and
        // resolveSameSite fell through to that default after the allowlist
        // refused the origin — handing an attacker page the None session the
        // allowlist just denied. None is granted only by the allowlist.
        process.env.AUTH_SESSION_COOKIE_SECURE = 'true';
        process.env.AUTH_SESSION_SAME_SITE = 'none';

        let browserSessionService;

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => null,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({
                    deviceId: 'device-unlisted-1',
                    deviceLabel: 'Unlisted Browser',
                }),
            }));

            browserSessionService = require('../services/browserSessionService');
        });

        const nowSeconds = Math.floor(Date.now() / 1000);
        const req = {
            headers: {
                host: 'api.aura-aws.internal',
                origin: 'https://evil-example.com',
                'x-forwarded-proto': 'https',
            },
            secure: true,
        };
        const res = createResponseStub();

        await browserSessionService.createBrowserSession({
            req,
            res,
            user: {
                _id: '507f1f77bcf86cd799439014',
                email: 'unlisted@example.com',
                name: 'Unlisted User',
                phone: '+919****3213',
                isAdmin: false,
                isSeller: false,
                isVerified: true,
                authAssurance: 'none',
            },
            authUid: 'firebase-unlisted-1',
            authToken: {
                email: 'unlisted@example.com',
                email_verified: true,
                name: 'Unlisted User',
                phone_number: '+919****3213',
                auth_time: nowSeconds - 15,
                iat: nowSeconds - 15,
                exp: nowSeconds + 3600,
                firebase: {
                    sign_in_provider: 'password',
                },
            },
        });

        const setCookieHeader = res.getHeader('Set-Cookie');

        expect(setCookieHeader[0]).toContain('Secure');
        expect(setCookieHeader[0]).toContain('SameSite=Lax');
        expect(setCookieHeader[0]).not.toContain('SameSite=None');
    });

    test('uses SameSite=None for secure hosted frontends talking to a different API origin', async () => {
        process.env.AUTH_SESSION_COOKIE_SECURE = 'true';
        // The hosted SPA origin must be explicitly allowlisted for cross-site
        // SameSite=None; unlisted origins never earn None.
        process.env.AUTH_CROSS_SITE_COOKIE_ORIGINS = 'aurapilot.vercel.app';

        let browserSessionService;

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => null,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({
                    deviceId: 'device-hosted-1',
                    deviceLabel: 'Hosted Browser',
                }),
            }));

            browserSessionService = require('../services/browserSessionService');
        });

        const nowSeconds = Math.floor(Date.now() / 1000);
        const req = {
            headers: {
                host: 'api.aura-aws.internal',
                origin: 'https://aurapilot.vercel.app',
                'x-forwarded-proto': 'https',
            },
            secure: true,
        };
        const res = createResponseStub();

        await browserSessionService.createBrowserSession({
            req,
            res,
            user: {
                _id: '507f1f77bcf86cd799439014',
                email: 'hosted@example.com',
                name: 'Hosted User',
                phone: '+919876543213',
                isAdmin: false,
                isSeller: false,
                isVerified: true,
                authAssurance: 'none',
            },
            authUid: 'firebase-hosted-1',
            authToken: {
                email: 'hosted@example.com',
                email_verified: true,
                name: 'Hosted User',
                phone_number: '+919876543213',
                auth_time: nowSeconds - 15,
                iat: nowSeconds - 15,
                exp: nowSeconds + 3600,
                firebase: {
                    sign_in_provider: 'google.com',
                },
            },
        });

        const setCookieHeader = res.getHeader('Set-Cookie');

        expect(setCookieHeader).toEqual(expect.arrayContaining([
            expect.stringContaining('aura_sid='),
        ]));
        expect(setCookieHeader[0]).toContain('Secure');
        expect(setCookieHeader[0]).toContain('SameSite=None');
    });

    test('does not mint SameSite=None sessions for unlisted remote origins', async () => {
        process.env.AUTH_SESSION_COOKIE_SECURE = 'true';
        // A phishing page on an arbitrary public host must never earn a
        // SameSite=None session cookie by simply differing from the API host.
        process.env.AUTH_CROSS_SITE_COOKIE_ORIGINS = 'aurapilot.vercel.app';

        let browserSessionService;

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => null,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({
                    deviceId: 'device-attacker-1',
                    deviceLabel: 'Attacker Browser',
                }),
            }));

            browserSessionService = require('../services/browserSessionService');
        });

        const nowSeconds = Math.floor(Date.now() / 1000);
        const res = createResponseStub();

        await browserSessionService.createBrowserSession({
            req: {
                headers: {
                    host: 'api.aura-aws.internal',
                    origin: 'https://evil.example',
                    'x-forwarded-proto': 'https',
                },
                secure: true,
            },
            res,
            user: {
                _id: '507f1f77bcf86cd799439018',
                email: 'attacker@example.com',
                name: 'Attacker User',
                phone: '+919****3217',
                isAdmin: false,
                isSeller: false,
                isVerified: true,
                authAssurance: 'none',
            },
            authUid: 'firebase-attacker-1',
            authToken: {
                email: 'attacker@example.com',
                email_verified: true,
                name: 'Attacker User',
                phone_number: '+919****3217',
                auth_time: nowSeconds - 15,
                iat: nowSeconds - 15,
                exp: nowSeconds + 3600,
                firebase: {
                    sign_in_provider: 'password',
                },
            },
        });

        const setCookieHeader = res.getHeader('Set-Cookie');

        expect(setCookieHeader[0]).toContain('aura_sid=');
        expect(setCookieHeader[0]).toContain('Secure');
        expect(setCookieHeader[0]).not.toContain('SameSite=None');
    });

    test('stores trusted social sessions as email-verified when the persisted profile is verified', async () => {
        let browserSessionService;

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => null,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({
                    deviceId: 'device-social-1',
                    deviceLabel: 'Social Browser',
                }),
            }));

            browserSessionService = require('../services/browserSessionService');
        });

        const nowSeconds = Math.floor(Date.now() / 1000);
        const req = {
            headers: {
                host: 'localhost:5173',
            },
            secure: false,
        };

        const session = await browserSessionService.createBrowserSession({
            req,
            user: {
                _id: '507f1f77bcf86cd799439015',
                email: 'social-admin@example.com',
                name: 'Social Admin',
                phone: '+919876543214',
                isAdmin: true,
                isSeller: false,
                isVerified: true,
                authAssurance: 'none',
            },
            authUid: 'firebase-social-admin',
            authToken: {
                email: 'social-admin@example.com',
                email_verified: false,
                name: 'Social Admin',
                phone_number: '+919876543214',
                auth_time: nowSeconds - 30,
                iat: nowSeconds - 30,
                exp: nowSeconds + 3600,
                firebase: {
                    sign_in_provider: 'twitter.com',
                },
            },
        });

        expect(session.email).toBe('');
        expect(session.emailVerified).toBe(false);
        expect(session.amr).toEqual(expect.arrayContaining(['social_x']));

        const storedSession = await browserSessionService.getBrowserSession(session.sessionId);
        expect(storedSession.email).toBe('');
        expect(storedSession.emailVerified).toBe(false);
    });

    test('falls back to in-memory session storage when Redis rejects a session write', async () => {
        let browserSessionService;
        let logger;
        const redisClient = {
            setEx: jest.fn().mockRejectedValue(new Error('redis write failed')),
            get: jest.fn().mockResolvedValue(null),
            del: jest.fn().mockResolvedValue(1),
        };

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => redisClient,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../utils/logger', () => ({
                info: jest.fn(),
                warn: jest.fn(),
                error: jest.fn(),
                debug: jest.fn(),
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({
                    deviceId: 'device-redis-fallback-1',
                    deviceLabel: 'Redis Fallback Browser',
                }),
            }));

            browserSessionService = require('../services/browserSessionService');
            logger = require('../utils/logger');
        });

        const nowSeconds = Math.floor(Date.now() / 1000);
        const req = {
            headers: {
                host: 'localhost:4173',
            },
            secure: false,
        };

        const session = await browserSessionService.createBrowserSession({
            req,
            user: {
                _id: '507f1f77bcf86cd799439016',
                email: 'fallback@example.com',
                name: 'Fallback User',
                phone: '+919876543215',
                isAdmin: false,
                isSeller: false,
                isVerified: true,
                authAssurance: 'none',
            },
            authUid: 'firebase-redis-fallback',
            authToken: {
                email: 'fallback@example.com',
                email_verified: true,
                name: 'Fallback User',
                phone_number: '+919876543215',
                auth_time: nowSeconds - 15,
                iat: nowSeconds - 15,
                exp: nowSeconds + 3600,
                firebase: {
                    sign_in_provider: 'google.com',
                },
            },
        });

        const storedSession = await browserSessionService.getBrowserSession(session.sessionId);

        expect(redisClient.setEx).toHaveBeenCalled();
        expect(storedSession).toMatchObject({
            sessionId: session.sessionId,
            firebaseUid: 'firebase-redis-fallback',
            email: 'fallback@example.com',
        });
        expect(logger.warn).toHaveBeenCalledWith(
            'browser_session.persist_failed_memory_fallback',
            expect.objectContaining({
                sessionId: session.sessionId,
                error: 'redis write failed',
            })
        );

        await browserSessionService.revokeBrowserSession(session.sessionId);
        await expect(browserSessionService.getBrowserSession(session.sessionId)).resolves.toBeNull();
    });

    test('surfaces an unavailable required session store instead of treating the session as missing', async () => {
        process.env.NODE_ENV = 'production';
        process.env.AUTH_SESSION_ALLOW_MEMORY_FALLBACK = 'false';

        let browserSessionService;
        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => null,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../utils/logger', () => ({
                info: jest.fn(),
                warn: jest.fn(),
                error: jest.fn(),
                debug: jest.fn(),
            }));
            browserSessionService = require('../services/browserSessionService');
        });

        await expect(browserSessionService.getBrowserSession('browser-session-required-store'))
            .rejects.toMatchObject({ code: 'AUTH_SESSION_STORE_UNAVAILABLE' });
    });

    test('surfaces required Redis read failures instead of treating the session as missing', async () => {
        process.env.NODE_ENV = 'production';
        process.env.AUTH_SESSION_ALLOW_MEMORY_FALLBACK = 'false';

        let browserSessionService;
        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => ({
                    get: jest.fn().mockRejectedValue(new Error('redis read failed')),
                }),
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../utils/logger', () => ({
                info: jest.fn(),
                warn: jest.fn(),
                error: jest.fn(),
                debug: jest.fn(),
            }));
            browserSessionService = require('../services/browserSessionService');
        });

        await expect(browserSessionService.getBrowserSession('browser-session-redis-failure'))
            .rejects.toMatchObject({ code: 'AUTH_SESSION_STORE_UNAVAILABLE' });
    });

    test('sets Secure on production cookies even when proxy headers are missing', async () => {
        process.env.NODE_ENV = 'production';
        process.env.AUTH_SESSION_ALLOW_MEMORY_FALLBACK = 'true';
        delete process.env.AUTH_SESSION_COOKIE_SECURE;
        // Cross-site SPA origin must be allowlisted to receive SameSite=None.
        process.env.AUTH_CROSS_SITE_COOKIE_ORIGINS = 'app.example.com';

        let browserSessionService;

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => null,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({}),
            }));

            browserSessionService = require('../services/browserSessionService');
        });

        const nowSeconds = Math.floor(Date.now() / 1000);
        const res = createResponseStub();

        await browserSessionService.createBrowserSession({
            req: {
                headers: {
                    host: 'api.example.com',
                    origin: 'https://app.example.com',
                },
                secure: false,
            },
            res,
            user: {
                _id: '507f1f77bcf86cd799439017',
                email: 'prod-cookie@example.com',
                name: 'Prod Cookie',
                phone: '+919876543216',
                isAdmin: false,
                isSeller: false,
                isVerified: true,
                authAssurance: 'none',
            },
            authUid: 'firebase-prod-cookie',
            authToken: {
                email: 'prod-cookie@example.com',
                email_verified: true,
                name: 'Prod Cookie',
                phone_number: '+919876543216',
                auth_time: nowSeconds - 15,
                iat: nowSeconds - 15,
                exp: nowSeconds + 3600,
                firebase: {
                    sign_in_provider: 'password',
                },
            },
        });

        const setCookieHeader = res.getHeader('Set-Cookie');

        expect(setCookieHeader[0]).toContain('Secure');
        expect(setCookieHeader[0]).toContain('SameSite=None');
    });

    test('fails closed in production when Redis rejects a session write', async () => {
        process.env.NODE_ENV = 'production';
        delete process.env.AUTH_SESSION_ALLOW_MEMORY_FALLBACK;

        let browserSessionService;
        let logger;
        const redisClient = {
            setEx: jest.fn().mockRejectedValue(new Error('redis write failed')),
            get: jest.fn().mockResolvedValue(null),
            del: jest.fn().mockResolvedValue(1),
        };

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => redisClient,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../utils/logger', () => ({
                info: jest.fn(),
                warn: jest.fn(),
                error: jest.fn(),
                debug: jest.fn(),
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({}),
            }));

            browserSessionService = require('../services/browserSessionService');
            logger = require('../utils/logger');
        });

        const nowSeconds = Math.floor(Date.now() / 1000);

        await expect(browserSessionService.createBrowserSession({
            req: {
                headers: {
                    host: 'api.example.com',
                    origin: 'https://app.example.com',
                },
                secure: false,
            },
            user: {
                _id: '507f1f77bcf86cd799439018',
                email: 'prod-failclosed@example.com',
                name: 'Prod Fail Closed',
                phone: '+919876543217',
                isAdmin: false,
                isSeller: false,
                isVerified: true,
                authAssurance: 'none',
            },
            authUid: 'firebase-prod-failclosed',
            authToken: {
                email: 'prod-failclosed@example.com',
                email_verified: true,
                name: 'Prod Fail Closed',
                phone_number: '+919876543217',
                auth_time: nowSeconds - 15,
                iat: nowSeconds - 15,
                exp: nowSeconds + 3600,
                firebase: {
                    sign_in_provider: 'password',
                },
            },
        })).rejects.toThrow('redis write failed');

        expect(logger.error).toHaveBeenCalledWith(
            'browser_session.persist_failed_no_fallback',
            expect.objectContaining({
                error: 'redis write failed',
            })
        );
    });

    test('fails closed in production when the global revocation marker cannot be read', async () => {
        process.env.NODE_ENV = 'production';
        delete process.env.AUTH_SESSION_ALLOW_MEMORY_FALLBACK;

        let browserSessionService;
        const redisClient = {
            get: jest.fn().mockRejectedValue(new Error('redis read failed')),
        };

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => redisClient,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({}),
            }));

            browserSessionService = require('../services/browserSessionService');
        });

        await expect(browserSessionService.getGlobalSessionRevokedAfter())
            .rejects.toThrow('redis read failed');
    });

    test('fails closed in production when the global revocation marker cannot be written', async () => {
        process.env.NODE_ENV = 'production';
        delete process.env.AUTH_SESSION_ALLOW_MEMORY_FALLBACK;

        let browserSessionService;
        const redisClient = {
            set: jest.fn().mockRejectedValue(new Error('redis write failed')),
        };

        jest.isolateModules(() => {
            jest.doMock('../config/redis', () => ({
                getRedisClient: () => redisClient,
                flags: { redisPrefix: 'test' },
            }));
            jest.doMock('../services/trustedDeviceChallengeService', () => ({
                extractTrustedDeviceContext: jest.fn().mockReturnValue({}),
            }));

            browserSessionService = require('../services/browserSessionService');
        });

        await expect(browserSessionService.setGlobalSessionRevokedAfter())
            .rejects.toThrow('redis write failed');
    });
});
