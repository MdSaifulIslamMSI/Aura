const crypto = require('crypto');
const cbor = require('cbor');

const sha256 = (input) => crypto.createHash('sha256').update(input).digest();
const toBase64Url = (input) => Buffer.from(input).toString('base64url');

const createEcKeyPair = () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
        namedCurve: 'prime256v1',
    });
    return {
        privateKey,
        publicJwk: publicKey.export({ format: 'jwk' }),
        publicKeySpkiBase64: Buffer.from(
            publicKey.export({ format: 'der', type: 'spki' })
        ).toString('base64'),
    };
};

const buildClientData = ({
    type,
    challenge,
    origin,
    crossOrigin = false,
    topOrigin,
}) => Buffer.from(JSON.stringify({
    type,
    challenge,
    origin,
    crossOrigin,
    ...(topOrigin ? { topOrigin } : {}),
}), 'utf8');

const buildCoseEcKey = ({ publicJwk, algorithm = -7 }) => cbor.encode(new Map([
    [1, 2],
    [3, algorithm],
    [-1, 1],
    [-2, Buffer.from(publicJwk.x, 'base64url')],
    [-3, Buffer.from(publicJwk.y, 'base64url')],
]));

const buildRegistrationAuthData = ({
    rpId,
    credentialId,
    publicJwk,
    algorithm = -7,
    backupEligible = false,
    backedUp = false,
    userVerified = true,
    credentialLengthOverride,
    aaguid = null,
}) => {
    const flags = 0x01
        | (userVerified ? 0x04 : 0)
        | 0x40
        | (backupEligible ? 0x08 : 0)
        | (backedUp ? 0x10 : 0);
    const signCount = Buffer.alloc(4);
    const credentialLength = Buffer.alloc(2);
    credentialLength.writeUInt16BE(
        credentialLengthOverride === undefined ? credentialId.length : credentialLengthOverride,
        0
    );
    const aaguidBytes = aaguid ? Buffer.from(aaguid) : Buffer.alloc(16);
    if (aaguidBytes.length !== 16) throw new Error('test aaguid must be 16 bytes');
    return Buffer.concat([
        sha256(Buffer.from(rpId, 'utf8')),
        Buffer.from([flags]),
        signCount,
        aaguidBytes,
        credentialLength,
        credentialId,
        buildCoseEcKey({ publicJwk, algorithm }),
    ]);
};

const buildRegistrationCredential = ({
    challenge,
    origin,
    rpId,
    credentialId,
    rawId = credentialId,
    publicJwk,
    type = 'public-key',
    format = 'none',
    attestationStatement = {},
    algorithm = -7,
    backupEligible = false,
    backedUp = false,
    userVerified = true,
    crossOrigin = false,
    credentialLengthOverride,
    aaguid = null,
}) => {
    const clientData = buildClientData({
        type: 'webauthn.create',
        challenge,
        origin,
        crossOrigin,
    });
    const attestationObject = cbor.encode({
        fmt: format,
        attStmt: attestationStatement,
        authData: buildRegistrationAuthData({
            rpId,
            credentialId,
            publicJwk,
            algorithm,
            backupEligible,
            backedUp,
            userVerified,
            credentialLengthOverride,
            aaguid,
        }),
    });
    return {
        id: toBase64Url(rawId),
        rawIdBase64Url: toBase64Url(rawId),
        type,
        authenticatorAttachment: 'platform',
        response: {
            clientDataJSONBase64Url: toBase64Url(clientData),
            attestationObjectBase64Url: toBase64Url(attestationObject),
            transports: ['internal'],
        },
    };
};

const buildAssertionCredential = ({
    challenge,
    origin,
    rpId,
    credentialId,
    privateKey,
    signCount = 1,
    userHandle = null,
    type = 'public-key',
    backupEligible = false,
    backedUp = false,
    userVerified = true,
    crossOrigin = false,
    trailingBytes = Buffer.alloc(0),
}) => {
    const clientData = buildClientData({
        type: 'webauthn.get',
        challenge,
        origin,
        crossOrigin,
    });
    const flags = 0x01
        | (userVerified ? 0x04 : 0)
        | (backupEligible ? 0x08 : 0)
        | (backedUp ? 0x10 : 0);
    const signCountBuffer = Buffer.alloc(4);
    signCountBuffer.writeUInt32BE(signCount, 0);
    const authenticatorData = Buffer.concat([
        sha256(Buffer.from(rpId, 'utf8')),
        Buffer.from([flags]),
        signCountBuffer,
        trailingBytes,
    ]);
    const signature = crypto.sign('sha256', Buffer.concat([
        authenticatorData,
        sha256(clientData),
    ]), privateKey);
    return {
        id: toBase64Url(credentialId),
        rawIdBase64Url: toBase64Url(credentialId),
        type,
        response: {
            clientDataJSONBase64Url: toBase64Url(clientData),
            authenticatorDataBase64Url: toBase64Url(authenticatorData),
            signatureBase64Url: toBase64Url(signature),
            userHandleBase64Url: userHandle ? toBase64Url(userHandle) : '',
        },
    };
};

describe('webauthnTrustedDeviceService', () => {
    const challenge = toBase64Url(Buffer.alloc(32, 7));
    const origin = 'https://console.aura.test';
    const rpId = 'console.aura.test';

    beforeEach(() => {
        jest.resetModules();
        process.env.NODE_ENV = 'test';
        delete process.env.AUTH_WEBAUTHN_ORIGIN;
        delete process.env.AUTH_WEBAUTHN_RP_ID;
        delete process.env.AUTH_WEBAUTHN_LEGACY_ORIGINS;
    });

    test('accepts a strict none-attestation registration and records backup state', () => {
        const service = require('../services/webauthnTrustedDeviceService');
        const keyPair = createEcKeyPair();
        const credentialId = crypto.randomBytes(32);
        const result = service.verifyWebAuthnRegistration({
            credential: buildRegistrationCredential({
                challenge,
                origin,
                rpId,
                credentialId,
                publicJwk: keyPair.publicJwk,
                backupEligible: true,
                backedUp: true,
            }),
            expectedChallenge: challenge,
            expectedOrigin: origin,
            expectedRpId: rpId,
        });

        expect(result).toMatchObject({
            algorithm: 'WEBAUTHN-ES256',
            credentialIdBase64Url: toBase64Url(credentialId),
            backupEligible: true,
            backedUp: true,
            userVerified: true,
        });
    });

    test('records a preferred ceremony without UV as user-present rather than MFA', () => {
        const service = require('../services/webauthnTrustedDeviceService');
        const keyPair = createEcKeyPair();
        const credentialId = crypto.randomBytes(32);
        const result = service.verifyWebAuthnAssertion({
            credential: buildAssertionCredential({
                challenge,
                origin,
                rpId,
                credentialId,
                privateKey: keyPair.privateKey,
                userVerified: false,
            }),
            expectedChallenge: challenge,
            expectedOrigin: origin,
            expectedRpId: rpId,
            userVerification: 'preferred',
            storedPublicKeySpkiBase64: keyPair.publicKeySpkiBase64,
            storedCredentialIdBase64Url: toBase64Url(credentialId),
        });

        expect(result).toMatchObject({
            userVerification: 'preferred',
            userVerified: false,
        });
    });

    test.each([
        ['a non-public-key credential', { type: 'password' }, /type must be public-key/i],
        ['an unsupported COSE algorithm', { algorithm: -8 }, /unsupported WebAuthn EC credential/i],
        ['a non-none attestation statement', { format: 'packed', attestationStatement: { sig: Buffer.alloc(64) } }, /none attestation/i],
        ['a cross-origin ceremony', { crossOrigin: true }, /cross-origin/i],
        ['an impossible backup state', { backedUp: true }, /backup state is inconsistent/i],
        ['a malformed credential length', { credentialLengthOverride: 4096 }, /credential ID length is invalid/i],
    ])('rejects registration with %s', (_label, overrides, expectedError) => {
        const service = require('../services/webauthnTrustedDeviceService');
        const keyPair = createEcKeyPair();
        const credentialId = crypto.randomBytes(32);
        expect(() => service.verifyWebAuthnRegistration({
            credential: buildRegistrationCredential({
                challenge,
                origin,
                rpId,
                credentialId,
                publicJwk: keyPair.publicJwk,
                ...overrides,
            }),
            expectedChallenge: challenge,
            expectedOrigin: origin,
            expectedRpId: rpId,
        })).toThrow(expectedError);
    });

    test('rejects registration when rawId does not match the attested credential ID', () => {
        const service = require('../services/webauthnTrustedDeviceService');
        const keyPair = createEcKeyPair();
        expect(() => service.verifyWebAuthnRegistration({
            credential: buildRegistrationCredential({
                challenge,
                origin,
                rpId,
                credentialId: crypto.randomBytes(32),
                rawId: crypto.randomBytes(32),
                publicJwk: keyPair.publicJwk,
            }),
            expectedChallenge: challenge,
            expectedOrigin: origin,
            expectedRpId: rpId,
        })).toThrow(/attested credential ID mismatch/i);
    });

    test('verifies an assertion, user handle, counter, and backup flags together', () => {
        const service = require('../services/webauthnTrustedDeviceService');
        const keyPair = createEcKeyPair();
        const credentialId = crypto.randomBytes(32);
        const userHandle = Buffer.from('507f1f77bcf86cd799439011', 'utf8');
        const result = service.verifyWebAuthnAssertion({
            credential: buildAssertionCredential({
                challenge,
                origin,
                rpId,
                credentialId,
                privateKey: keyPair.privateKey,
                signCount: 5,
                userHandle,
                backupEligible: true,
                backedUp: true,
            }),
            expectedChallenge: challenge,
            expectedOrigin: origin,
            expectedRpId: rpId,
            storedPublicKeySpkiBase64: keyPair.publicKeySpkiBase64,
            storedCredentialIdBase64Url: toBase64Url(credentialId),
            storedCounter: 4,
            expectedUserHandleBase64Url: toBase64Url(userHandle),
        });

        expect(result).toMatchObject({
            counter: 5,
            credentialIdBase64Url: toBase64Url(credentialId),
            backupEligible: true,
            backedUp: true,
        });
    });

    test('rejects an assertion whose signature counter regressed', () => {
        const service = require('../services/webauthnTrustedDeviceService');
        const keyPair = createEcKeyPair();
        const credentialId = crypto.randomBytes(32);
        expect(() => service.verifyWebAuthnAssertion({
            credential: buildAssertionCredential({
                challenge,
                origin,
                rpId,
                credentialId,
                privateKey: keyPair.privateKey,
                signCount: 2,
            }),
            expectedChallenge: challenge,
            expectedOrigin: origin,
            expectedRpId: rpId,
            storedPublicKeySpkiBase64: keyPair.publicKeySpkiBase64,
            storedCredentialIdBase64Url: toBase64Url(credentialId),
            storedCounter: 4,
        })).toThrow(/counter regression detected/i);
    });

    test('accepts always-zero counters (Windows Hello) without regression', () => {
        const service = require('../services/webauthnTrustedDeviceService');
        const keyPair = createEcKeyPair();
        const credentialId = crypto.randomBytes(32);
        const result = service.verifyWebAuthnAssertion({
            credential: buildAssertionCredential({
                challenge,
                origin,
                rpId,
                credentialId,
                privateKey: keyPair.privateKey,
                signCount: 0,
            }),
            expectedChallenge: challenge,
            expectedOrigin: origin,
            expectedRpId: rpId,
            storedPublicKeySpkiBase64: keyPair.publicKeySpkiBase64,
            storedCredentialIdBase64Url: toBase64Url(credentialId),
            storedCounter: 0,
        });

        expect(result.counter).toBe(0);
    });

    test('retains the stored counter when a counter-less authenticator reports 0', () => {
        const service = require('../services/webauthnTrustedDeviceService');
        const keyPair = createEcKeyPair();
        const credentialId = crypto.randomBytes(32);
        const result = service.verifyWebAuthnAssertion({
            credential: buildAssertionCredential({
                challenge,
                origin,
                rpId,
                credentialId,
                privateKey: keyPair.privateKey,
                signCount: 0,
            }),
            expectedChallenge: challenge,
            expectedOrigin: origin,
            expectedRpId: rpId,
            storedPublicKeySpkiBase64: keyPair.publicKeySpkiBase64,
            storedCredentialIdBase64Url: toBase64Url(credentialId),
            // A TPM/Hello event can reset the hardware counter below the last
            // stored value; the 0-report must pass and retain the stored floor
            // rather than throwing regression (2026-10-02 admin lockout).
            storedCounter: 4,
        });

        expect(result.counter).toBe(4);
    });

    test('accepts a counter regression from a synced (backup-eligible) credential', () => {
        const service = require('../services/webauthnTrustedDeviceService');
        const keyPair = createEcKeyPair();
        const credentialId = crypto.randomBytes(32);
        // Synced passkeys (iCloud/Google/Windows account) assert from multiple
        // devices whose counters diverge; per WebAuthn guidance the counter is
        // not a meaningful clone signal for them.
        const result = service.verifyWebAuthnAssertion({
            credential: buildAssertionCredential({
                challenge,
                origin,
                rpId,
                credentialId,
                privateKey: keyPair.privateKey,
                signCount: 1,
                backupEligible: true,
                backedUp: true,
            }),
            expectedChallenge: challenge,
            expectedOrigin: origin,
            expectedRpId: rpId,
            storedPublicKeySpkiBase64: keyPair.publicKeySpkiBase64,
            storedCredentialIdBase64Url: toBase64Url(credentialId),
            storedCounter: 4,
        });

        expect(result.counter).toBe(1);
        expect(result.backupEligible).toBe(true);
    });

    test('still rejects a counter regression from a device-bound credential', () => {
        const service = require('../services/webauthnTrustedDeviceService');
        const keyPair = createEcKeyPair();
        const credentialId = crypto.randomBytes(32);
        expect(() => service.verifyWebAuthnAssertion({
            credential: buildAssertionCredential({
                challenge,
                origin,
                rpId,
                credentialId,
                privateKey: keyPair.privateKey,
                signCount: 2,
                backupEligible: false,
            }),
            expectedChallenge: challenge,
            expectedOrigin: origin,
            expectedRpId: rpId,
            storedPublicKeySpkiBase64: keyPair.publicKeySpkiBase64,
            storedCredentialIdBase64Url: toBase64Url(credentialId),
            storedCounter: 4,
        })).toThrow(/counter regression detected/i);
    });

    test('rejects an assertion with a mismatched user handle', () => {
        const service = require('../services/webauthnTrustedDeviceService');
        const keyPair = createEcKeyPair();
        const credentialId = crypto.randomBytes(32);
        expect(() => service.verifyWebAuthnAssertion({
            credential: buildAssertionCredential({
                challenge,
                origin,
                rpId,
                credentialId,
                privateKey: keyPair.privateKey,
                userHandle: Buffer.from('wrong-user', 'utf8'),
            }),
            expectedChallenge: challenge,
            expectedOrigin: origin,
            expectedRpId: rpId,
            storedPublicKeySpkiBase64: keyPair.publicKeySpkiBase64,
            storedCredentialIdBase64Url: toBase64Url(credentialId),
            expectedUserHandleBase64Url: toBase64Url(Buffer.from('expected-user', 'utf8')),
        })).toThrow(/user handle mismatch/i);
    });

    test('rejects assertion authenticator data with unflagged trailing bytes', () => {
        const service = require('../services/webauthnTrustedDeviceService');
        const keyPair = createEcKeyPair();
        const credentialId = crypto.randomBytes(32);
        expect(() => service.verifyWebAuthnAssertion({
            credential: buildAssertionCredential({
                challenge,
                origin,
                rpId,
                credentialId,
                privateKey: keyPair.privateKey,
                trailingBytes: Buffer.from([0]),
            }),
            expectedChallenge: challenge,
            expectedOrigin: origin,
            expectedRpId: rpId,
            storedPublicKeySpkiBase64: keyPair.publicKeySpkiBase64,
            storedCredentialIdBase64Url: toBase64Url(credentialId),
        })).toThrow(/unexpected trailing bytes/i);
    });

    test('uses configured production origin and ignores the compatibility origin header', () => {
        process.env.NODE_ENV = 'production';
        process.env.AUTH_WEBAUTHN_ORIGIN = 'https://app.example.com';
        process.env.AUTH_WEBAUTHN_RP_ID = 'example.com';
        jest.resetModules();
        const service = require('../services/webauthnTrustedDeviceService');

        const context = service.resolveWebAuthnRequestContext({
            headers: {
                host: 'internal-api.local',
                'x-aura-client-origin': 'https://evil.example.net',
            },
        });

        expect(context.origin).toBe('https://app.example.com');
        expect(context.rpId).toBe('example.com');
        expect(context.isEnrollmentEligible).toBe(true);
    });

    test('marks production enrollment ineligible when the browser origin conflicts with configuration', () => {
        process.env.NODE_ENV = 'production';
        process.env.AUTH_WEBAUTHN_ORIGIN = 'https://app.example.com';
        process.env.AUTH_WEBAUTHN_RP_ID = 'example.com';
        jest.resetModules();
        const service = require('../services/webauthnTrustedDeviceService');

        const context = service.resolveWebAuthnRequestContext({
            headers: { origin: 'https://evil.example.net' },
        });

        expect(context.origin).toBe('https://app.example.com');
        expect(context.isEnrollmentEligible).toBe(false);
        expect(context.enrollmentIneligibilityReason).toMatch(/does not match the browser origin/i);
    });

    describe('authenticator provenance (B1)', () => {
        const ROGUE_AAGUID = Buffer.alloc(16, 9).toString('base64url');

        afterEach(() => {
            delete process.env.FIDO_BLOCKED_AAGUIDS_JSON;
        });

        test('allows absent, zero, and unknown AAGUIDs', () => {
            const service = require('../services/webauthnTrustedDeviceService');
            expect(service.evaluateAuthenticatorProvenance({})).toEqual({
                allowed: true,
                reason: 'aaguid_absent',
            });
            expect(service.evaluateAuthenticatorProvenance({
                aaguid: Buffer.alloc(16).toString('base64url'),
            })).toEqual({ allowed: true, reason: 'not_blocklisted' });
            expect(service.evaluateAuthenticatorProvenance({
                aaguid: ROGUE_AAGUID,
            })).toEqual({ allowed: true, reason: 'not_blocklisted' });
        });

        test('blocks a listed AAGUID with its reason', () => {
            process.env.FIDO_BLOCKED_AAGUIDS_JSON = JSON.stringify({
                [ROGUE_AAGUID]: 'mds compromise 2026-01-01',
            });
            jest.resetModules();
            const service = require('../services/webauthnTrustedDeviceService');
            expect(service.evaluateAuthenticatorProvenance({ aaguid: ROGUE_AAGUID })).toEqual({
                allowed: false,
                reason: 'mds compromise 2026-01-01',
            });
        });

        test('rejects registration from a blocklisted authenticator', () => {
            process.env.FIDO_BLOCKED_AAGUIDS_JSON = JSON.stringify({ [ROGUE_AAGUID]: 'rogue batch' });
            jest.resetModules();
            const service = require('../services/webauthnTrustedDeviceService');
            const keyPair = createEcKeyPair();
            const credentialId = crypto.randomBytes(32);
            expect(() => service.verifyWebAuthnRegistration({
                credential: buildRegistrationCredential({
                    challenge,
                    origin,
                    rpId,
                    credentialId,
                    publicJwk: keyPair.publicJwk,
                    aaguid: Buffer.alloc(16, 9),
                }),
                expectedChallenge: challenge,
                expectedOrigin: origin,
                expectedRpId: rpId,
            })).toThrow(/blocklisted/i);
        });

        test('accepts registration from an unlisted authenticator', () => {
            const service = require('../services/webauthnTrustedDeviceService');
            const keyPair = createEcKeyPair();
            const credentialId = crypto.randomBytes(32);
            const result = service.verifyWebAuthnRegistration({
                credential: buildRegistrationCredential({
                    challenge,
                    origin,
                    rpId,
                    credentialId,
                    publicJwk: keyPair.publicJwk,
                    aaguid: Buffer.alloc(16, 9),
                }),
                expectedChallenge: challenge,
                expectedOrigin: origin,
                expectedRpId: rpId,
            });
            expect(result.aaguid).toBe(ROGUE_AAGUID);
        });

        test('fails closed on a malformed override', () => {
            process.env.FIDO_BLOCKED_AAGUIDS_JSON = 'not-json';
            jest.resetModules();
            const service = require('../services/webauthnTrustedDeviceService');
            expect(() => service.evaluateAuthenticatorProvenance({ aaguid: ROGUE_AAGUID }))
                .toThrow(/must be a JSON object/i);
        });
    });

    test('keeps legacy origin assertions for legacy-bound passkeys while limiting enrollment to the canonical origin', () => {
        process.env.NODE_ENV = 'production';
        process.env.AUTH_WEBAUTHN_ORIGIN = 'https://dip82eloip5zb.cloudfront.net';
        process.env.AUTH_WEBAUTHN_RP_ID = 'dip82eloip5zb.cloudfront.net';
        process.env.AUTH_WEBAUTHN_LEGACY_ORIGINS = 'https://aurapilot.vercel.app';
        jest.resetModules();
        const service = require('../services/webauthnTrustedDeviceService');

        const legacyContext = service.resolveWebAuthnRequestContext({
            headers: { origin: 'https://aurapilot.vercel.app' },
        }, { purpose: 'assert', storedBinding: {} });
        expect(legacyContext).toMatchObject({
            origin: 'https://aurapilot.vercel.app',
            rpId: 'aurapilot.vercel.app',
            isLegacyOrigin: true,
            isAssertionEligible: true,
            isEnrollmentEligible: false,
        });
        expect(legacyContext.enrollmentIneligibilityReason).toMatch(/primary storefront origin/i);

        const legacyEnrollment = service.resolveWebAuthnRequestContext({
            headers: { origin: 'https://aurapilot.vercel.app' },
        }, { purpose: 'enroll' });
        expect(legacyEnrollment).toMatchObject({
            origin: 'https://dip82eloip5zb.cloudfront.net',
            rpId: 'dip82eloip5zb.cloudfront.net',
            isEnrollmentEligible: false,
        });
        expect(legacyEnrollment.enrollmentIneligibilityReason).toMatch(/primary storefront origin/i);

        const canonicalReEnrollment = service.resolveWebAuthnRequestContext({
            headers: { origin: 'https://dip82eloip5zb.cloudfront.net' },
        }, {
            purpose: 'assert',
            storedBinding: {
                origin: 'https://aurapilot.vercel.app',
                rpId: 'aurapilot.vercel.app',
            },
        });
        expect(canonicalReEnrollment).toMatchObject({
            origin: 'https://aurapilot.vercel.app',
            rpId: 'aurapilot.vercel.app',
            isAssertionEligible: false,
        });
        expect(canonicalReEnrollment.assertionIneligibilityReason).toMatch(/Re-enroll a passkey/i);

        const canonicalEnrollment = service.resolveWebAuthnRequestContext({
            headers: { origin: 'https://dip82eloip5zb.cloudfront.net' },
        }, { purpose: 'enroll' });
        expect(canonicalEnrollment).toMatchObject({
            origin: 'https://dip82eloip5zb.cloudfront.net',
            rpId: 'dip82eloip5zb.cloudfront.net',
            isLegacyOrigin: false,
            isEnrollmentEligible: true,
        });
        expect(service.resolveConfiguredEnrollmentOrigin()).toBe('https://dip82eloip5zb.cloudfront.net');
    });

    test('rejects stored passkey origin bindings that do not match the browser or are malformed', () => {
        process.env.NODE_ENV = 'production';
        process.env.AUTH_WEBAUTHN_ORIGIN = 'https://dip82eloip5zb.cloudfront.net';
        process.env.AUTH_WEBAUTHN_RP_ID = 'dip82eloip5zb.cloudfront.net';
        process.env.AUTH_WEBAUTHN_LEGACY_ORIGINS = 'https://aurapilot.vercel.app';
        jest.resetModules();
        const service = require('../services/webauthnTrustedDeviceService');

        const canonicalBindingOnLegacyBrowser = service.resolveWebAuthnRequestContext({
            headers: { origin: 'https://aurapilot.vercel.app' },
        }, {
            purpose: 'assert',
            storedBinding: {
                origin: 'https://dip82eloip5zb.cloudfront.net',
                rpId: 'dip82eloip5zb.cloudfront.net',
            },
        });
        expect(canonicalBindingOnLegacyBrowser.isAssertionEligible).toBe(false);
        expect(canonicalBindingOnLegacyBrowser.assertionIneligibilityReason).toMatch(/does not match the browser origin/i);

        const malformedBinding = service.resolveWebAuthnRequestContext({
            headers: { origin: 'https://dip82eloip5zb.cloudfront.net' },
        }, {
            purpose: 'assert',
            storedBinding: {
                origin: 'https://aurapilot.vercel.app',
                rpId: '',
            },
        });
        expect(malformedBinding.isAssertionEligible).toBe(false);
        expect(malformedBinding.assertionIneligibilityReason).toMatch(/origin binding is invalid/i);

        expect(service.isRecognizedWebAuthnContext({
            origin: 'https://aurapilot.vercel.app',
            rpId: 'aurapilot.vercel.app',
        })).toBe(true);
        expect(service.isRecognizedWebAuthnContext({
            origin: 'https://evil.example.net',
            rpId: 'evil.example.net',
        })).toBe(false);
    });

    test('fails closed when production WebAuthn origin configuration is missing', () => {
        process.env.NODE_ENV = 'production';
        delete process.env.AUTH_WEBAUTHN_ORIGIN;
        delete process.env.AUTH_WEBAUTHN_RP_ID;
        jest.resetModules();
        const service = require('../services/webauthnTrustedDeviceService');

        expect(() => service.resolveWebAuthnRequestContext({
            headers: {
                host: 'app.example.com',
                origin: 'https://app.example.com',
            },
        })).toThrow(/production WebAuthn requires/i);
    });
});
