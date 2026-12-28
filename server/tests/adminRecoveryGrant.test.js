const crypto = require('crypto');
const AdminRecoveryGrant = require('../models/AdminRecoveryGrant');
const User = require('../models/User');
const {
    consumeReservedRecoveryGrant,
    createAdminRecoveryGrant,
    createOpaqueSecret,
    exchangeAdminRecoveryGrant,
    getActiveRecoveryAuthority,
    hmacSecurityValue,
    reserveRecoveryGrant,
    revokeRecoveryGrant,
} = require('../services/adminRecoveryGrantService');

const BASE_SECRET = 'a8F4q2L9v7X3m6K1p5R0t8W2z4N7c9B6Y1D3';
const ROTATED_SECRET_B = 'K7mQ2vX9pL4nR8sT3wY6zA1cF5hJ0dB9';
const ROTATED_SECRET_C = 'M4tW8qZ2rN6vB1xC9yH3kP7sD5fG0jL2';

describe('admin recovery grants', () => {
    const previousSecret = process.env.ADMIN_SECURITY_HASH_SECRET;
    const previousSecretList = process.env.ADMIN_SECURITY_HASH_PREVIOUS_SECRETS;
    const previousProfile = process.env.ADMIN_SECURITY_HASH_PROFILE;
    const previousLegacyV1Read = process.env.ADMIN_SECURITY_HASH_LEGACY_V1_READ;
    const previousTtl = process.env.ADMIN_RECOVERY_AUTHORITY_TTL_SECONDS;
    const previousTwoPerson = process.env.ADMIN_RECOVERY_TWO_PERSON_REQUIRED;

    beforeAll(() => {
        process.env.ADMIN_SECURITY_HASH_SECRET = BASE_SECRET;
        process.env.ADMIN_RECOVERY_AUTHORITY_TTL_SECONDS = '300';
        process.env.ADMIN_RECOVERY_TWO_PERSON_REQUIRED = 'false';
    });

    afterAll(() => {
        const restore = (name, value) => {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        };
        restore('ADMIN_SECURITY_HASH_SECRET', previousSecret);
        restore('ADMIN_SECURITY_HASH_PREVIOUS_SECRETS', previousSecretList);
        restore('ADMIN_SECURITY_HASH_PROFILE', previousProfile);
        restore('ADMIN_SECURITY_HASH_LEGACY_V1_READ', previousLegacyV1Read);
        restore('ADMIN_RECOVERY_AUTHORITY_TTL_SECONDS', previousTtl);
        restore('ADMIN_RECOVERY_TWO_PERSON_REQUIRED', previousTwoPerson);
    });

    beforeEach(async () => {
        process.env.ADMIN_SECURITY_HASH_SECRET = BASE_SECRET;
        delete process.env.ADMIN_SECURITY_HASH_PREVIOUS_SECRETS;
        process.env.ADMIN_SECURITY_HASH_PROFILE = 'v2';
        process.env.ADMIN_SECURITY_HASH_LEGACY_V1_READ = 'true';
        process.env.ADMIN_RECOVERY_TWO_PERSON_REQUIRED = 'false';
        await AdminRecoveryGrant.deleteMany({});
        await User.deleteMany({ email: /admin-recovery-test/ });
    });

    const createUser = (suffix) => User.create({
        name: `Recovery ${suffix}`,
        email: `admin-recovery-test-${suffix}@example.com`,
        authUid: `recovery-auth-${suffix}`,
        isAdmin: true,
        isVerified: true,
        accountState: 'active',
    });

    const insertLegacyGrant = async (user, token, overrides = {}) => {
        const issuedAt = overrides.issuedAt || new Date();
        const expiresAt = overrides.expiresAt || new Date(issuedAt.getTime() + 600_000);
        return AdminRecoveryGrant.create({
            grantId: crypto.randomUUID(),
            tokenHash: hmacSecurityValue(token, BASE_SECRET),
            subjectUser: user._id,
            subjectAuthUidHash: hmacSecurityValue(user.authUid, BASE_SECRET),
            allowedMethods: ['passkey'],
            adminSecurityVersion: Number(user.adminSecurityVersion || 0),
            operatorHash: hmacSecurityValue('operator-one', BASE_SECRET),
            reasonCode: 'lost_admin_factor',
            issuedAt,
            expiresAt,
            ...overrides,
        });
    };

    test('stores only hashes, exchanges once, and binds authority to subject and session', async () => {
        const user = await createUser('owner');
        const otherUser = await createUser('other');
        const { grant, plaintextToken } = await createAdminRecoveryGrant({
            user,
            operator: 'operator-one',
            ticket: 'SEC-123',
            reasonCode: 'lost_admin_factor',
            expiresInSeconds: 600,
        });

        const stored = await AdminRecoveryGrant.findById(grant._id).select('+tokenHash').lean();
        expect(stored.tokenHash).not.toBe(plaintextToken);
        expect(JSON.stringify(stored)).not.toContain(plaintextToken);

        const crossUser = await exchangeAdminRecoveryGrant({
            plaintextToken,
            user: otherUser,
            sessionId: 'other-session',
        });
        expect(crossUser).toBeNull();

        const exchanged = await exchangeAdminRecoveryGrant({
            plaintextToken,
            user,
            sessionId: 'owner-session',
        });
        expect(exchanged).toBeTruthy();
        expect(exchanged.authority).not.toBe(plaintextToken);

        const replay = await exchangeAdminRecoveryGrant({
            plaintextToken,
            user,
            sessionId: 'owner-session',
        });
        expect(replay).toBeNull();

        const wrongSession = await getActiveRecoveryAuthority({
            authority: exchanged.authority,
            user,
            sessionId: 'wrong-session',
        });
        expect(wrongSession).toBeNull();

        const active = await getActiveRecoveryAuthority({
            authority: exchanged.authority,
            user,
            sessionId: 'owner-session',
        });
        expect(active?.grantId).toBe(grant.grantId);
    });

    test('reserves only once and permanently consumes the grant', async () => {
        const user = await createUser('consume');
        const { grant, plaintextToken } = await createAdminRecoveryGrant({
            user,
            operator: 'operator-one',
            ticket: 'SEC-124',
            reasonCode: 'lost_admin_factor',
            expiresInSeconds: 600,
        });
        await exchangeAdminRecoveryGrant({ plaintextToken, user, sessionId: 'session-one' });

        const first = await reserveRecoveryGrant({ grantId: grant.grantId, user });
        const concurrent = await reserveRecoveryGrant({ grantId: grant.grantId, user });
        expect(first?.state).toBe('consuming');
        expect(concurrent).toBeNull();

        const consumed = await consumeReservedRecoveryGrant({ grantId: grant.grantId, user });
        expect(consumed?.state).toBe('consumed');
        const active = await AdminRecoveryGrant.findById(grant._id)
            .select('+authorityHash +boundSessionHash')
            .lean();
        expect(active.authorityHash).toBeUndefined();
        expect(active.boundSessionHash).toBeUndefined();
    });

    test('rejects expired grants', async () => {
        const user = await createUser('expired');
        const { plaintextToken } = await createAdminRecoveryGrant({
            user,
            operator: 'operator-one',
            ticket: 'SEC-125',
            reasonCode: 'lost_admin_factor',
            expiresInSeconds: 60,
        });
        const exchanged = await exchangeAdminRecoveryGrant({
            plaintextToken,
            user,
            sessionId: 'session-one',
            now: new Date(Date.now() + 120_000),
        });
        expect(exchanged).toBeNull();
    });

    test('revokes a lost pending grant before issuing its replacement', async () => {
        const user = await createUser('replacement');
        const first = await createAdminRecoveryGrant({
            user,
            operator: 'operator-one',
            ticket: 'SEC-125-A',
            reasonCode: 'lost_admin_factor',
            expiresInSeconds: 600,
        });
        const second = await createAdminRecoveryGrant({
            user,
            operator: 'operator-one',
            ticket: 'SEC-125-B',
            reasonCode: 'lost_admin_factor',
            expiresInSeconds: 600,
        });

        const storedFirst = await AdminRecoveryGrant.findById(first.grant._id)
            .select('+authorityHash +boundSessionHash')
            .lean();
        const storedSecond = await AdminRecoveryGrant.findById(second.grant._id)
            .select('+authorityHash +boundSessionHash')
            .lean();
        expect(storedFirst.state).toBe('revoked');
        expect(storedFirst.authorityHash).toBeUndefined();
        expect(storedFirst.boundSessionHash).toBeUndefined();
        expect(storedSecond.state).toBe('active');
        expect(storedSecond.authorityHash).toBeUndefined();

        await expect(exchangeAdminRecoveryGrant({
            plaintextToken: first.plaintextToken,
            user,
            sessionId: 'replaced-session',
        })).resolves.toBeNull();
        await expect(exchangeAdminRecoveryGrant({
            plaintextToken: second.plaintextToken,
            user,
            sessionId: 'replacement-session',
        })).resolves.toBeTruthy();
    });

    test('revocation removes session-bound recovery authority', async () => {
        const user = await createUser('revoked');
        const { grant, plaintextToken } = await createAdminRecoveryGrant({
            user,
            operator: 'operator-one',
            ticket: 'SEC-126',
            reasonCode: 'lost_admin_factor',
            expiresInSeconds: 600,
        });
        const exchanged = await exchangeAdminRecoveryGrant({ plaintextToken, user, sessionId: 'session-one' });
        await revokeRecoveryGrant({ grantId: grant.grantId, user });

        const authority = await getActiveRecoveryAuthority({
            authority: exchanged.authority,
            user,
            sessionId: 'session-one',
        });
        expect(authority).toBeNull();
        const stored = await AdminRecoveryGrant.findById(grant._id)
            .select('+authorityHash +boundSessionHash')
            .lean();
        expect(stored.state).toBe('revoked');
        expect(stored.authorityHash).toBeUndefined();
        expect(stored.boundSessionHash).toBeUndefined();
    });

    test('enforces distinct operators when two-person recovery is required', async () => {
        process.env.ADMIN_RECOVERY_TWO_PERSON_REQUIRED = 'true';
        const user = await createUser('two-person');
        await expect(createAdminRecoveryGrant({
            user,
            operator: 'operator-one',
            secondOperator: 'operator-one',
            ticket: 'SEC-127',
            reasonCode: 'lost_admin_factor',
            expiresInSeconds: 600,
        })).rejects.toThrow('distinct second recovery operator');
        process.env.ADMIN_RECOVERY_TWO_PERSON_REQUIRED = 'false';
    });

    test('writes 48-byte tokens and versioned v2 hashes while keeping auxiliary HMAC stable', async () => {
        const user = await createUser('v2-hash-profile');
        const { grant, plaintextToken } = await createAdminRecoveryGrant({
            user,
            operator: 'operator-one',
            ticket: 'SEC-128',
            reasonCode: 'lost_admin_factor',
            expiresInSeconds: 600,
        });

        expect(Buffer.from(plaintextToken, 'base64url')).toHaveLength(48);
        expect(hmacSecurityValue(plaintextToken, BASE_SECRET)).toBe(
            crypto.createHmac('sha256', BASE_SECRET).update(plaintextToken).digest('hex')
        );

        const stored = await AdminRecoveryGrant.findById(grant._id).select('+tokenHash').lean();
        expect(stored.tokenHashVersion).toBe('v2');
        expect(stored.subjectAuthUidHashVersion).toBe('v2');
        expect(stored.operatorHashVersion).toBe('v2');
        expect(stored.ticketHashVersion).toBe('v2');
        expect(stored.tokenHash).toHaveLength(96);
        expect(stored.tokenHash).not.toBe(hmacSecurityValue(plaintextToken, BASE_SECRET));

        const exchanged = await exchangeAdminRecoveryGrant({
            plaintextToken,
            user,
            sessionId: 'v2-session',
        });
        expect(Buffer.from(exchanged.authority, 'base64url')).toHaveLength(48);
        const bound = await AdminRecoveryGrant.findById(grant._id)
            .select('+authorityHash +boundSessionHash')
            .lean();
        expect(bound.authorityHashVersion).toBe('v2');
        expect(bound.boundSessionHashVersion).toBe('v2');
        expect(bound.authorityHash).toHaveLength(96);
        expect(bound.boundSessionHash).toHaveLength(96);
    });

    test('reads legacy v1 hashes during drain and rejects them once the flag is disabled', async () => {
        const user = await createUser('legacy-read');
        const legacyToken = createOpaqueSecret(48);
        await insertLegacyGrant(user, legacyToken);

        const exchanged = await exchangeAdminRecoveryGrant({
            plaintextToken: legacyToken,
            user,
            sessionId: 'legacy-session',
        });
        expect(exchanged).toBeTruthy();
        const stored = await AdminRecoveryGrant.findById(exchanged.grant._id)
            .select('+authorityHash +boundSessionHash')
            .lean();
        expect(stored.authorityHashVersion).toBe('v2');
        expect(stored.boundSessionHashVersion).toBe('v2');
        const active = await getActiveRecoveryAuthority({
            authority: exchanged.authority,
            user,
            sessionId: 'legacy-session',
        });
        expect(active?.grantId).toBe(exchanged.grant.grantId);

        const drainedUser = await createUser('legacy-drained');
        const drainedToken = createOpaqueSecret(48);
        await insertLegacyGrant(drainedUser, drainedToken);
        process.env.ADMIN_SECURITY_HASH_LEGACY_V1_READ = 'false';

        await expect(exchangeAdminRecoveryGrant({
            plaintextToken: drainedToken,
            user: drainedUser,
            sessionId: 'drained-session',
        })).resolves.toBeNull();

        const { plaintextToken: v2Token } = await createAdminRecoveryGrant({
            user: drainedUser,
            operator: 'operator-one',
            ticket: 'SEC-129',
            reasonCode: 'lost_admin_factor',
            expiresInSeconds: 600,
        });
        await expect(exchangeAdminRecoveryGrant({
            plaintextToken: v2Token,
            user: drainedUser,
            sessionId: 'v2-during-drain',
        })).resolves.toBeTruthy();
    });

    test('rotates hash secrets with previous-secret candidates for grants and authorities', async () => {
        process.env.ADMIN_SECURITY_HASH_SECRET = BASE_SECRET;
        const user = await createUser('rotation');
        const legacyUser = await createUser('rotation-legacy');
        const { plaintextToken } = await createAdminRecoveryGrant({
            user,
            operator: 'operator-one',
            ticket: 'SEC-130',
            reasonCode: 'lost_admin_factor',
            expiresInSeconds: 600,
        });
        const legacyToken = createOpaqueSecret(48);
        await insertLegacyGrant(legacyUser, legacyToken);

        // Rotate to B; grants hashed under A (v2 and legacy v1) still verify.
        process.env.ADMIN_SECURITY_HASH_SECRET = ROTATED_SECRET_B;
        process.env.ADMIN_SECURITY_HASH_PREVIOUS_SECRETS = `v2:${BASE_SECRET}`;
        const exchanged = await exchangeAdminRecoveryGrant({
            plaintextToken,
            user,
            sessionId: 'rotation-session',
        });
        expect(exchanged).toBeTruthy();
        await expect(exchangeAdminRecoveryGrant({
            plaintextToken: legacyToken,
            user: legacyUser,
            sessionId: 'rotation-legacy-session',
        })).resolves.toBeTruthy();

        // Authority written under B remains valid after rotating to C with B previous.
        process.env.ADMIN_SECURITY_HASH_SECRET = ROTATED_SECRET_C;
        process.env.ADMIN_SECURITY_HASH_PREVIOUS_SECRETS = ROTATED_SECRET_B;
        const active = await getActiveRecoveryAuthority({
            authority: exchanged.authority,
            user,
            sessionId: 'rotation-session',
        });
        expect(active?.grantId).toBe(exchanged.grant.grantId);

        // Draining the previous secret invalidates the old authority.
        delete process.env.ADMIN_SECURITY_HASH_PREVIOUS_SECRETS;
        await expect(getActiveRecoveryAuthority({
            authority: exchanged.authority,
            user,
            sessionId: 'rotation-session',
        })).resolves.toBeNull();
    });

    test('refuses to write new hashes or exchange grants when the profile is downgraded to v1', async () => {
        const user = await createUser('profile-downgrade');
        const { plaintextToken } = await createAdminRecoveryGrant({
            user,
            operator: 'operator-one',
            ticket: 'SEC-131',
            reasonCode: 'lost_admin_factor',
            expiresInSeconds: 600,
        });
        process.env.ADMIN_SECURITY_HASH_PROFILE = 'v1';
        await expect(createAdminRecoveryGrant({
            user,
            operator: 'operator-one',
            ticket: 'SEC-131',
            reasonCode: 'lost_admin_factor',
            expiresInSeconds: 600,
        })).rejects.toThrow(/ADMIN_SECURITY_HASH_PROFILE must be v2/);
        await expect(exchangeAdminRecoveryGrant({
            plaintextToken,
            user,
            sessionId: 'downgraded-session',
        })).rejects.toThrow(/ADMIN_SECURITY_HASH_PROFILE must be v2/);
        expect(await AdminRecoveryGrant.countDocuments({ subjectUser: user._id })).toBe(1);
        expect(await AdminRecoveryGrant.countDocuments({ subjectUser: user._id, state: 'active' })).toBe(1);
    });
});
