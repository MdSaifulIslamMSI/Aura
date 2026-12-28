const crypto = require('crypto');
const AdminRecoveryGrant = require('../models/AdminRecoveryGrant');
const AdminSecurityAuditLog = require('../models/AdminSecurityAuditLog');
const {
    ADMIN_SECURITY_HASH_PROFILE_ACTIVE,
    resolveAdminSecurityConfig,
} = require('../config/adminSecurityConfig');
const {
    AUTHORITY_TOKEN_BYTES,
    GRANT_TOKEN_BYTES,
} = require('../security/pqc/adminRecoveryGrantEnvelope');

const HASH_PROFILE_V1 = 'v1';
const HASH_PROFILE_V2 = 'v2';
const GRANT_HASH_DOMAIN = 'aura:admin-security:grant-hash:v2';

const normalize = (value) => String(value || '').trim();

// Auxiliary admin hashes (rate-limit keys and audit request metadata) stay on
// legacy HMAC-SHA256 so Redis keys and stored audit records remain stable across
// grant-hash profile rotations. Grant, authority, and session-binding hashes use
// the versioned, purpose-separated helpers below.
const hmacSecurityValue = (value, secret = resolveAdminSecurityConfig().hashSecret) => {
    const normalized = normalize(value);
    if (!normalized || !secret) return '';
    return crypto.createHmac('sha256', secret).update(normalized).digest('hex');
};

const resolveHashSecrets = (config) => {
    const secrets = [];
    for (const candidate of [config.hashSecret, ...(config.hashPreviousSecrets || [])]) {
        const secret = String(candidate || '').trim();
        if (secret && !secrets.includes(secret)) secrets.push(secret);
    }
    return secrets;
};

const computeGrantHash = ({ value, secret, profile, purpose }) => {
    const normalizedValue = normalize(value);
    const normalizedSecret = String(secret || '').trim();
    if (!normalizedValue || !normalizedSecret) return '';
    if (profile === HASH_PROFILE_V1) {
        // Frozen: legacy v1 admin grant/authority hash retained for read-only
        // drain behind ADMIN_SECURITY_HASH_LEGACY_V1_READ. New writes always use
        // the active v2 purpose-separated profile.
        return crypto.createHmac('sha256', normalizedSecret).update(normalizedValue).digest('hex');
    }
    if (profile !== HASH_PROFILE_V2) {
        throw new Error(`Unsupported admin security hash profile: ${profile}`);
    }
    const payload = `${GRANT_HASH_DOMAIN}:${normalize(purpose) || 'unspecified'}:${normalizedValue}`;
    return crypto.createHmac('sha384', normalizedSecret).update(payload).digest('hex');
};

const hashForWrite = (value, purpose, config = resolveAdminSecurityConfig()) => {
    const profile = config.hashProfile || ADMIN_SECURITY_HASH_PROFILE_ACTIVE;
    if (profile !== ADMIN_SECURITY_HASH_PROFILE_ACTIVE) {
        throw new Error(
            `ADMIN_SECURITY_HASH_PROFILE must be ${ADMIN_SECURITY_HASH_PROFILE_ACTIVE} for new admin security hashes`
        );
    }
    const hash = computeGrantHash({
        value,
        secret: config.hashSecret,
        profile,
        purpose,
    });
    return { hash, version: hash ? profile : '' };
};

const hashCandidatesForRead = (value, purpose, config = resolveAdminSecurityConfig()) => {
    if (!normalize(value)) return [];
    const secrets = resolveHashSecrets(config);
    const candidates = new Set();
    for (const secret of secrets) {
        const activeHash = computeGrantHash({
            value,
            secret,
            profile: ADMIN_SECURITY_HASH_PROFILE_ACTIVE,
            purpose,
        });
        if (activeHash) candidates.add(activeHash);
    }
    if (config.hashLegacyV1Read) {
        for (const secret of secrets) {
            const legacyHash = computeGrantHash({ value, secret, profile: HASH_PROFILE_V1, purpose });
            if (legacyHash) candidates.add(legacyHash);
        }
    }
    return [...candidates];
};

const createOpaqueSecret = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');

const buildRateLimitKey = (scope, req = {}) => {
    const principal = normalize(req.user?._id || req.authUid || 'anonymous');
    const network = normalize(req.ip || req.socket?.remoteAddress || 'unknown');
    return hmacSecurityValue(`${scope}:${principal}:${network}`) || 'unconfigured';
};

const recordAdminSecurityAudit = async ({
    event,
    outcome,
    reasonCode = '',
    subjectUser = null,
    grantId = '',
    req = null,
    metadata = {},
    mongoSession = null,
} = {}) => {
    const record = {
        event: normalize(event),
        outcome: normalize(outcome),
        reasonCode: normalize(reasonCode),
        subjectUser: subjectUser || null,
        grantId: normalize(grantId),
        requestId: normalize(req?.requestId || req?.headers?.['x-request-id']),
        ipHash: hmacSecurityValue(req?.ip || req?.socket?.remoteAddress || ''),
        userAgentHash: hmacSecurityValue(req?.headers?.['user-agent'] || ''),
        metadata,
    };
    if (!mongoSession) return AdminSecurityAuditLog.create(record);
    const [created] = await AdminSecurityAuditLog.create([record], { session: mongoSession });
    return created;
};

const createAdminRecoveryGrant = async ({
    user,
    operator,
    secondOperator = '',
    ticket = '',
    reasonCode,
    expiresInSeconds,
    model = AdminRecoveryGrant,
} = {}) => {
    const config = resolveAdminSecurityConfig();
    const normalizedOperator = normalize(operator);
    const normalizedSecondOperator = normalize(secondOperator);
    if (
        config.twoPersonRecoveryRequired
        && (!normalizedSecondOperator || normalizedSecondOperator === normalizedOperator)
    ) {
        throw new Error('A distinct second recovery operator is required by policy');
    }
    const operatorHash = hashForWrite(operator, 'operator', config);
    const secondOperatorHash = hashForWrite(secondOperator, 'second-operator', config);
    const ticketHash = hashForWrite(ticket, 'ticket', config);
    const subjectAuthUidHash = hashForWrite(user?.authUid || '', 'subject-auth-uid', config);
    const plaintextToken = createOpaqueSecret(GRANT_TOKEN_BYTES);
    const tokenHash = hashForWrite(plaintextToken, 'grant-token', config);
    const grantId = crypto.randomUUID();
    const issuedAt = new Date();
    const expiresAt = new Date(issuedAt.getTime() + (Number(expiresInSeconds || config.recoveryGrantTtlSeconds) * 1000));
    await model.updateMany(
        {
            subjectUser: user?._id,
            state: 'active',
        },
        {
            $set: {
                state: 'revoked',
                revokedAt: issuedAt,
            },
            $unset: {
                authorityHash: '',
                authorityHashVersion: '',
                boundSessionHash: '',
                boundSessionHashVersion: '',
                authorityExpiresAt: '',
            },
        }
    );
    const record = await model.create({
        grantId,
        tokenHash: tokenHash.hash,
        tokenHashVersion: tokenHash.version,
        subjectUser: user?._id,
        subjectAuthUidHash: subjectAuthUidHash.hash,
        subjectAuthUidHashVersion: subjectAuthUidHash.version,
        allowedMethods: ['passkey'],
        adminSecurityVersion: Number(user?.adminSecurityVersion || 0),
        operatorHash: operatorHash.hash,
        operatorHashVersion: operatorHash.version,
        secondOperatorHash: secondOperatorHash.hash,
        secondOperatorHashVersion: secondOperatorHash.version,
        ticketHash: ticketHash.hash,
        ticketHashVersion: ticketHash.version,
        reasonCode: normalize(reasonCode),
        issuedAt,
        expiresAt,
    });
    return { grant: record, plaintextToken };
};

const exchangeAdminRecoveryGrant = async ({
    plaintextToken,
    user,
    sessionId,
    model = AdminRecoveryGrant,
    now = new Date(),
} = {}) => {
    const config = resolveAdminSecurityConfig();
    const tokenCandidates = hashCandidatesForRead(plaintextToken, 'grant-token', config);
    if (!tokenCandidates.length) return null;
    const authority = createOpaqueSecret(AUTHORITY_TOKEN_BYTES);
    const authorityHash = hashForWrite(authority, 'authority', config);
    const boundSessionHash = hashForWrite(sessionId, 'session', config);
    const authorityExpiresAt = new Date(now.getTime() + (config.recoveryAuthorityTtlSeconds * 1000));
    const grant = await model.findOneAndUpdate(
        {
            tokenHash: { $in: tokenCandidates },
            subjectUser: user?._id,
            adminSecurityVersion: Number(user?.adminSecurityVersion || 0),
            state: 'active',
            expiresAt: { $gt: now },
        },
        {
            $set: {
                state: 'exchanged',
                exchangedAt: now,
                boundSessionHash: boundSessionHash.hash,
                boundSessionHashVersion: boundSessionHash.version,
                authorityHash: authorityHash.hash,
                authorityHashVersion: authorityHash.version,
                authorityExpiresAt,
            },
        },
        { returnDocument: 'after' }
    ).select('+authorityHash +boundSessionHash');

    if (!grant) return null;
    return { grant, authority, authorityExpiresAt };
};

const getActiveRecoveryAuthority = async ({
    authority,
    user,
    sessionId,
    model = AdminRecoveryGrant,
    now = new Date(),
} = {}) => {
    if (!authority || !user?._id || !sessionId) return null;
    const config = resolveAdminSecurityConfig();
    const authorityCandidates = hashCandidatesForRead(authority, 'authority', config);
    const sessionCandidates = hashCandidatesForRead(sessionId, 'session', config);
    if (!authorityCandidates.length || !sessionCandidates.length) return null;
    return model.findOne({
        authorityHash: { $in: authorityCandidates },
        boundSessionHash: { $in: sessionCandidates },
        subjectUser: user._id,
        adminSecurityVersion: Number(user.adminSecurityVersion || 0),
        state: { $in: ['exchanged', 'consuming'] },
        expiresAt: { $gt: now },
        authorityExpiresAt: { $gt: now },
    }).select('+authorityHash +boundSessionHash');
};

const reserveRecoveryGrant = async ({ grantId, user, model = AdminRecoveryGrant, now = new Date() } = {}) => (
    model.findOneAndUpdate(
        {
            grantId,
            subjectUser: user?._id,
            adminSecurityVersion: Number(user?.adminSecurityVersion || 0),
            state: 'exchanged',
            expiresAt: { $gt: now },
            authorityExpiresAt: { $gt: now },
        },
        { $set: { state: 'consuming', consumingAt: now } },
        { returnDocument: 'after' }
    )
);

const releaseReservedRecoveryGrant = async ({ grantId, model = AdminRecoveryGrant } = {}) => (
    model.updateOne(
        { grantId, state: 'consuming' },
        { $set: { state: 'exchanged', consumingAt: null } }
    )
);

const revokeRecoveryGrant = async ({ grantId, user = null, model = AdminRecoveryGrant, now = new Date() } = {}) => {
    const filter = {
        grantId,
        state: { $in: ['active', 'exchanged', 'consuming'] },
    };
    if (user?._id) filter.subjectUser = user._id;
    return model.updateOne(
        filter,
        {
            $set: { state: 'revoked', revokedAt: now },
            $unset: {
                authorityHash: '',
                authorityHashVersion: '',
                boundSessionHash: '',
                boundSessionHashVersion: '',
                authorityExpiresAt: '',
            },
        }
    );
};

const consumeReservedRecoveryGrant = async ({
    grantId,
    user,
    mongoSession = null,
    model = AdminRecoveryGrant,
    now = new Date(),
} = {}) => model.findOneAndUpdate(
    {
        grantId,
        subjectUser: user?._id,
        adminSecurityVersion: Number(user?.adminSecurityVersion || 0),
        state: 'consuming',
    },
    {
        $set: {
            state: 'consumed',
            consumedAt: now,
        },
        $unset: {
            authorityHash: '',
            authorityHashVersion: '',
            boundSessionHash: '',
            boundSessionHashVersion: '',
            authorityExpiresAt: '',
        },
    },
    { returnDocument: 'after', session: mongoSession || undefined }
);

module.exports = {
    buildRateLimitKey,
    consumeReservedRecoveryGrant,
    createAdminRecoveryGrant,
    createOpaqueSecret,
    exchangeAdminRecoveryGrant,
    getActiveRecoveryAuthority,
    hmacSecurityValue,
    recordAdminSecurityAudit,
    releaseReservedRecoveryGrant,
    reserveRecoveryGrant,
    revokeRecoveryGrant,
};
