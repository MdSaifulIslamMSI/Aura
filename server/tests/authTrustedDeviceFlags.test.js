const ORIGINAL_ENV = {
    NODE_ENV: process.env.NODE_ENV,
    AUTH_DEVICE_CHALLENGE_MODE: process.env.AUTH_DEVICE_CHALLENGE_MODE,
    AUTH_LATTICE_CHALLENGE_MODE: process.env.AUTH_LATTICE_CHALLENGE_MODE,
    AUTH_DEVICE_CHALLENGE_SECRET: process.env.AUTH_DEVICE_CHALLENGE_SECRET,
    AUTH_DEVICE_CHALLENGE_SECRET_VERSION: process.env.AUTH_DEVICE_CHALLENGE_SECRET_VERSION,
    AUTH_DEVICE_CHALLENGE_PREVIOUS_SECRETS: process.env.AUTH_DEVICE_CHALLENGE_PREVIOUS_SECRETS,
    AUTH_DEVICE_CHALLENGE_ALLOW_VAULT_FALLBACK: process.env.AUTH_DEVICE_CHALLENGE_ALLOW_VAULT_FALLBACK,
    AUTH_VAULT_SECRET: process.env.AUTH_VAULT_SECRET,
    AUTH_VAULT_SECRET_VERSION: process.env.AUTH_VAULT_SECRET_VERSION,
    ADMIN_REQUIRE_PASSKEY: process.env.ADMIN_REQUIRE_PASSKEY,
    AUTH_WEBAUTHN_RP_ID: process.env.AUTH_WEBAUTHN_RP_ID,
    AUTH_WEBAUTHN_ORIGIN: process.env.AUTH_WEBAUTHN_ORIGIN,
    AUTH_WEBAUTHN_LEGACY_ORIGINS: process.env.AUTH_WEBAUTHN_LEGACY_ORIGINS,
    AUTH_WEBAUTHN_USER_VERIFICATION: process.env.AUTH_WEBAUTHN_USER_VERIFICATION,
    AUTH_WEBAUTHN_AUTHENTICATOR_ATTACHMENT: process.env.AUTH_WEBAUTHN_AUTHENTICATOR_ATTACHMENT,
};

const loadFlags = () => {
    jest.resetModules();
    // eslint-disable-next-line global-require
    return require('../config/authTrustedDeviceFlags');
};

describe('authTrustedDeviceFlags', () => {
    afterEach(() => {
        for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
            if (value === undefined) {
                delete process.env[key];
            } else {
                process.env[key] = value;
            }
        }
        jest.resetModules();
    });

    test('fails closed when trusted-device mode is enabled without a dedicated secret or explicit fallback', () => {
        process.env.NODE_ENV = 'production';
        process.env.AUTH_DEVICE_CHALLENGE_MODE = 'privileged';
        delete process.env.AUTH_DEVICE_CHALLENGE_SECRET;
        delete process.env.AUTH_DEVICE_CHALLENGE_ALLOW_VAULT_FALLBACK;
        process.env.AUTH_VAULT_SECRET = 'vault-secret-0123456789abcdef0123456789';
        process.env.AUTH_VAULT_SECRET_VERSION = 'vault-v1';

        const { assertTrustedDeviceConfig } = loadFlags();

        expect(() => assertTrustedDeviceConfig()).toThrow(/AUTH_DEVICE_CHALLENGE_SECRET is required/);
    });

    test('fails closed when production admin passkeys have no fixed WebAuthn boundary', () => {
        process.env.NODE_ENV = 'production';
        process.env.AUTH_DEVICE_CHALLENGE_MODE = 'admin';
        process.env.AUTH_DEVICE_CHALLENGE_SECRET = 'test-only-device-challenge-value-not-credential';
        process.env.ADMIN_REQUIRE_PASSKEY = 'true';
        delete process.env.AUTH_WEBAUTHN_RP_ID;
        delete process.env.AUTH_WEBAUTHN_ORIGIN;

        const { assertTrustedDeviceConfig } = loadFlags();

        expect(() => assertTrustedDeviceConfig()).toThrow(/AUTH_WEBAUTHN_RP_ID and AUTH_WEBAUTHN_ORIGIN/);
    });

    test('allows an explicit production-mode staging passkey disable without a WebAuthn boundary', () => {
        process.env.NODE_ENV = 'production';
        process.env.AUTH_DEVICE_CHALLENGE_MODE = 'off';
        process.env.ADMIN_REQUIRE_PASSKEY = 'false';
        delete process.env.AUTH_WEBAUTHN_RP_ID;
        delete process.env.AUTH_WEBAUTHN_ORIGIN;

        const { assertTrustedDeviceConfig } = loadFlags();

        expect(() => assertTrustedDeviceConfig()).not.toThrow();
    });

    test('validates production legacy WebAuthn origins for exact HTTPS host bindings', () => {
        process.env.NODE_ENV = 'production';
        process.env.AUTH_DEVICE_CHALLENGE_MODE = 'admin';
        process.env.AUTH_DEVICE_CHALLENGE_SECRET = 'trusted-device-challenge-value-not-a-credential-2026';
        process.env.ADMIN_REQUIRE_PASSKEY = 'true';
        process.env.AUTH_WEBAUTHN_RP_ID = 'store.example.com';
        process.env.AUTH_WEBAUTHN_ORIGIN = 'https://store.example.com';
        process.env.AUTH_WEBAUTHN_USER_VERIFICATION = 'required';
        process.env.AUTH_WEBAUTHN_LEGACY_ORIGINS = 'https://legacy.example.com';

        let flags = loadFlags();
        expect(() => flags.assertTrustedDeviceConfig()).not.toThrow();
        expect(flags.flags.authWebAuthnLegacyOrigins).toEqual(['https://legacy.example.com']);

        process.env.AUTH_WEBAUTHN_LEGACY_ORIGINS = 'http://legacy.example.com';
        flags = loadFlags();
        expect(() => flags.assertTrustedDeviceConfig()).toThrow(/exact HTTPS origins/);

        process.env.AUTH_WEBAUTHN_LEGACY_ORIGINS = 'https://store.example.com';
        flags = loadFlags();
        expect(() => flags.assertTrustedDeviceConfig()).toThrow(/distinct host-bound HTTPS origins/);

        process.env.AUTH_WEBAUTHN_LEGACY_ORIGINS = 'https://legacy.example.com,https://legacy.example.com';
        flags = loadFlags();
        expect(() => flags.assertTrustedDeviceConfig()).toThrow(/must not contain duplicate origins/);
    });

    test('allows an explicit vault fallback when challenge mode is enabled', () => {
        process.env.NODE_ENV = 'production';
        process.env.AUTH_DEVICE_CHALLENGE_MODE = 'admin';
        delete process.env.AUTH_DEVICE_CHALLENGE_SECRET;
        process.env.AUTH_DEVICE_CHALLENGE_ALLOW_VAULT_FALLBACK = 'true';
        process.env.AUTH_VAULT_SECRET = 'vault-secret-ABCDEFGHIJKLMNOPQRSTUVWXYZ12';
        process.env.AUTH_VAULT_SECRET_VERSION = 'vault-v3';
        process.env.AUTH_WEBAUTHN_RP_ID = 'app.example.test';
        process.env.AUTH_WEBAUTHN_ORIGIN = 'https://app.example.test';
        process.env.AUTH_WEBAUTHN_USER_VERIFICATION = 'required';

        const {
            assertTrustedDeviceConfig,
            getCurrentTrustedDeviceKeyEntry,
        } = loadFlags();

        expect(() => assertTrustedDeviceConfig()).not.toThrow();
        expect(getCurrentTrustedDeviceKeyEntry()).toMatchObject({
            version: 'vault-v3',
            source: 'auth_vault',
        });
    });

    test('builds current and previous trusted-device rotation entries', () => {
        process.env.NODE_ENV = 'production';
        process.env.AUTH_DEVICE_CHALLENGE_MODE = 'always';
        process.env.AUTH_DEVICE_CHALLENGE_SECRET = 'trusted-device-secret-ABCDEFGHIJKLMNOPQRSTUVWXYZ12';
        process.env.AUTH_DEVICE_CHALLENGE_SECRET_VERSION = 'td-v2';
        process.env.AUTH_DEVICE_CHALLENGE_PREVIOUS_SECRETS = 'td-v1:trusted-device-secret-legacy-ABCDEFGHIJKLMNOPQRSTUVWXYZ';

        const { getTrustedDeviceKeyEntries } = loadFlags();

        expect(getTrustedDeviceKeyEntries()).toEqual([
            {
                version: 'td-v2',
                secret: 'trusted-device-secret-ABCDEFGHIJKLMNOPQRSTUVWXYZ12',
                source: 'trusted_device',
            },
            {
                version: 'td-v1',
                secret: 'trusted-device-secret-legacy-ABCDEFGHIJKLMNOPQRSTUVWXYZ',
                source: 'previous',
            },
        ]);
    });

    test('requires the admin trusted-device gate for role-only admin subjects', () => {
        process.env.AUTH_DEVICE_CHALLENGE_MODE = 'admin';
        const { shouldRequireTrustedDevice } = loadFlags();

        expect(shouldRequireTrustedDevice({
            user: { isAdmin: false, adminRoles: ['SECURITY_ADMIN'] },
        })).toBe(true);
        expect(shouldRequireTrustedDevice({
            user: { isAdmin: false, adminRoles: [] },
        })).toBe(false);
    });
});
