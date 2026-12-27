const {
    isTrustedSocialProvider,
    normalizeAvatarUrl,
    normalizeProviderIds,
    mergeProviderIds,
    resolveProviderIds,
    resolveEmailVerifiedState,
    markSessionDerivedAuth,
    isSessionDerivedAuth,
} = require('../utils/authIdentity');
const { selectPreferredIdentityUser } = require('../services/authIdentityResolutionService');

describe('auth identity trust boundaries', () => {
    test('matches only exact trusted social provider ids', () => {
        expect(isTrustedSocialProvider('google.com')).toBe(true);
        expect(isTrustedSocialProvider('TWITTER.COM')).toBe(true);
        expect(isTrustedSocialProvider('notgoogle.example')).toBe(false);
        expect(isTrustedSocialProvider('github.com.attacker.example')).toBe(false);
        expect(isTrustedSocialProvider('attacker-twitter.com')).toBe(false);
    });

    test('normalizes bounded https avatars and provider identity lists', () => {
        expect(normalizeAvatarUrl('https://cdn.example.com/avatar.jpg')).toBe('https://cdn.example.com/avatar.jpg');
        expect(normalizeAvatarUrl('http://cdn.example.com/avatar.jpg')).toBe('');
        expect(normalizeAvatarUrl('javascript:alert(1)')).toBe('');
        expect(normalizeAvatarUrl(`https://cdn.example.com/${'a'.repeat(2048)}`)).toBe('');
        expect(normalizeProviderIds(['google.com', 'google.com', '', ' github.com ', 'x'.repeat(65)]))
            .toEqual(['google.com', 'github.com']);
        expect(normalizeProviderIds(Array.from({ length: 20 }, (_, index) => `provider-${index}.example`)))
            .toHaveLength(16);
        expect(mergeProviderIds(['github.com'], ['google.com'], ['github.com', 'password']))
            .toEqual(['github.com', 'google.com', 'password']);
    });

    test('resolves linked provider ids from Firebase token identities without email or phone keys', () => {
        expect(resolveProviderIds({
            authToken: {
                firebase: {
                    sign_in_provider: 'google.com',
                    identities: {
                        'google.com': ['google-uid'],
                        'github.com': ['github-uid'],
                        email: ['user@example.com'],
                        phone: ['+919876543210'],
                    },
                },
            },
        })).toEqual(['google.com', 'github.com']);
    });

    test('never overrides an explicit unverified-email claim', () => {
        expect(resolveEmailVerifiedState({
            authUser: {
                uid: 'uid-social-unverified',
                email: 'unverified@example.test',
                emailVerified: false,
                providerIds: ['twitter.com'],
            },
            user: {
                email: 'unverified@example.test',
                isVerified: true,
            },
        })).toBe(false);
    });

    test('does not infer email verification when claims are absent', () => {
        expect(resolveEmailVerifiedState({
            authUser: {
                uid: 'uid-social-no-claim',
                providerIds: ['twitter.com'],
            },
        })).toBe(false);
    });

    test('lets fresh verified claims win over a stale unverified session snapshot', () => {
        expect(resolveEmailVerifiedState({
            authUser: { emailVerified: true },
            authToken: { email_verified: true },
            authSession: { emailVerified: false },
            user: { isVerified: false },
        })).toBe(true);
    });

    test('keeps a fresh explicit unverified claim authoritative over stored flags', () => {
        expect(resolveEmailVerifiedState({
            authUser: { emailVerified: true },
            authToken: { email_verified: false },
            authSession: { emailVerified: true },
            user: { isVerified: true },
        })).toBe(false);
    });

    test('treats marked synthetic session auth as evidence, not fresh provider claims', () => {
        const syntheticToken = markSessionDerivedAuth({ email_verified: false });
        const syntheticIdentity = markSessionDerivedAuth({ emailVerified: false });
        expect(isSessionDerivedAuth(syntheticToken)).toBe(true);
        expect(isSessionDerivedAuth(syntheticIdentity)).toBe(true);
        expect(Object.keys(syntheticToken)).toEqual(['email_verified']);
        expect(isSessionDerivedAuth({ email_verified: false })).toBe(false);

        expect(resolveEmailVerifiedState({
            authUser: markSessionDerivedAuth({ emailVerified: true }),
            authToken: markSessionDerivedAuth({ email_verified: true }),
            authSession: { emailVerified: false },
            user: { isVerified: true },
        })).toBe(false);
        expect(resolveEmailVerifiedState({
            authUser: markSessionDerivedAuth({ emailVerified: false, isVerified: true }),
            authToken: markSessionDerivedAuth({ email_verified: false }),
            authSession: { emailVerified: true },
            user: { isVerified: false },
        })).toBe(true);
    });

    test('never selects an account already bound to another live identity by email alone', () => {
        const staleEmailOwner = {
            _id: 'victim',
            email: 'recycled@example.test',
            authUid: 'uid-victim',
            isVerified: true,
            createdAt: '2020-01-01T00:00:00.000Z',
        };
        const attackerOwnAccount = {
            _id: 'attacker',
            email: 'attacker@example.test',
            authUid: 'uid-attacker',
            isVerified: true,
            createdAt: '2021-01-01T00:00:00.000Z',
        };

        expect(selectPreferredIdentityUser(
            [staleEmailOwner, attackerOwnAccount],
            { email: 'recycled@example.test', authUid: 'uid-attacker' }
        )).toBe(attackerOwnAccount);

        // The intended claiming shapes still resolve to the email-keyed
        // account: an unbound record and an internal-email stub.
        expect(selectPreferredIdentityUser(
            [{ ...staleEmailOwner, authUid: '' }, attackerOwnAccount],
            { email: 'recycled@example.test', authUid: 'uid-attacker' }
        )).toMatchObject({ _id: 'victim' });
    });
});
