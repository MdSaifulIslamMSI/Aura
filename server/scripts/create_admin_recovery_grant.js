const readline = require('readline/promises');
const mongoose = require('mongoose');
const { loadLocalEnvFiles } = require('../config/runtimeConfig');
const User = require('../models/User');
const AdminRecoveryGrant = require('../models/AdminRecoveryGrant');
const { validateAdminSecurityConfig } = require('../config/adminSecurityConfig');
const {
    createAdminRecoveryGrant,
    hmacSecurityValue,
    recordAdminSecurityAudit,
    revokeRecoveryGrant,
} = require('../services/adminRecoveryGrantService');
const { isAllowlistedAdmin } = require('../services/adminSecurityStateService');
const { assertPqcKemAvailable, KEM_ALGORITHM } = require('../security/pqc/algorithms');
const { PqcKeyRegistry } = require('../security/pqc/keyRegistry');
const {
    GRANT_ENVELOPE_VERSION,
    describeGrantEnvelope,
    sealGrantEnvelope,
} = require('../security/pqc/adminRecoveryGrantEnvelope');

const parseArgs = (argv = []) => {
    const values = {};
    for (let index = 0; index < argv.length; index += 1) {
        const current = String(argv[index] || '');
        if (!current.startsWith('--')) continue;
        const equalIndex = current.indexOf('=');
        const rawKey = equalIndex === -1 ? current.slice(2) : current.slice(2, equalIndex);
        const inlineValue = equalIndex === -1 ? undefined : current.slice(equalIndex + 1);
        const next = argv[index + 1];
        values[rawKey] = inlineValue !== undefined
            ? inlineValue
            : (next && !String(next).startsWith('--') ? argv[++index] : true);
    }
    return values;
};

const parseDurationSeconds = (value = '10m') => {
    const match = String(value || '').trim().toLowerCase().match(/^(\d+)(s|m)$/);
    if (!match) throw new Error('--expires-in must use seconds or minutes, for example 10m');
    const amount = Number(match[1]);
    const seconds = match[2] === 'm' ? amount * 60 : amount;
    if (seconds < 60 || seconds > 30 * 60) {
        throw new Error('--expires-in must be between 60 seconds and 30 minutes');
    }
    return seconds;
};

const requireText = (args, key) => {
    const value = typeof args[key] === 'string' ? args[key].trim() : '';
    if (!value) throw new Error(`--${key} is required`);
    return value;
};

const redactMessage = (error, sensitiveValues = []) => {
    let message = String(error?.message || error || 'Unknown error');
    for (const value of sensitiveValues) {
        const text = String(value || '');
        if (text.length >= 8) {
            message = message.split(text).join('[redacted]');
        }
    }
    return message.slice(0, 500);
};

const buildGrantEnvelopePayload = ({ user, grant, plaintextToken }) => ({
    token: plaintextToken,
    grantId: grant.grantId,
    subjectUserId: String(user._id),
    method: 'passkey',
    issuedAt: grant.issuedAt,
    expiresAt: grant.expiresAt,
});

const confirmIssue = async (args) => {
    if (String(args.confirm || '').trim() === 'ISSUE') return;
    if (!process.stdin.isTTY) {
        throw new Error('Non-interactive use requires --confirm ISSUE');
    }
    const prompt = readline.createInterface({ input: process.stdin, output: process.stderr });
    try {
        const answer = await prompt.question('Type ISSUE to create this one-time production recovery grant: ');
        if (String(answer || '').trim() !== 'ISSUE') throw new Error('Grant creation cancelled');
    } finally {
        prompt.close();
    }
};

const main = async () => {
    loadLocalEnvFiles();
    const args = parseArgs(process.argv.slice(2));
    const validation = validateAdminSecurityConfig();
    if (!validation.safe || !validation.config.recoveryGrants || !validation.config.passkeyEnrollment) {
        throw new Error(`Admin recovery is not safely enabled: ${validation.failures.join('; ') || 'feature flags are disabled'}`);
    }
    if (String(args.method || 'passkey').trim().toLowerCase() !== 'passkey') {
        throw new Error('Only --method passkey is supported');
    }

    const operator = requireText(args, 'operator');
    const reasonCode = requireText(args, 'reason');
    const ticket = requireText(args, 'ticket');
    const kemPublicKeyRef = requireText(args, 'kem-public-key');
    const secondOperator = typeof args['second-operator'] === 'string' ? args['second-operator'].trim() : '';
    if (validation.config.twoPersonRecoveryRequired) {
        if (!secondOperator) throw new Error('--second-operator is required by production policy');
        if (operator === secondOperator) {
            throw new Error('The second recovery operator must be distinct');
        }
    }
    const expiresInSeconds = parseDurationSeconds(args['expires-in'] || '10m');
    const userId = String(args['user-id'] || '').trim();
    const authUid = String(args['auth-uid'] || '').trim();
    if (!userId && !authUid) throw new Error('--user-id or --auth-uid is required');
    if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');

    // Preflight the PQC runtime and recipient key before touching the database.
    // There is no classical fallback: a missing ML-KEM implementation fails the
    // command before any grant record is created.
    assertPqcKemAvailable();
    const keyRegistry = new PqcKeyRegistry();
    const publicKeyRecord = await keyRegistry.loadPublic('hybrid-kem', kemPublicKeyRef);

    await mongoose.connect(process.env.MONGO_URI);
    const user = await User.findOne(userId ? { _id: userId } : { authUid })
        .select('_id email authUid isAdmin adminRoles isVerified accountState softDeleted adminSecurityVersion')
        .lean();
    if (!user || !user.isVerified || user.softDeleted || ['suspended', 'deleted'].includes(String(user.accountState || '').toLowerCase())) {
        throw new Error('Recovery subject must be an active verified user');
    }
    if (!isAllowlistedAdmin(user)) {
        throw new Error('Recovery subject must be an allowlisted admin');
    }

    const summary = {
        action: 'create_admin_recovery_grant',
        subjectHash: hmacSecurityValue(String(user._id)),
        emailHash: hmacSecurityValue(user.email),
        method: 'passkey',
        expiresInSeconds,
        reasonCode,
        ticketHash: hmacSecurityValue(ticket),
        twoPersonApproved: Boolean(secondOperator),
        adminSecurityVersion: Number(user.adminSecurityVersion || 0),
        hashProfile: validation.config.hashProfile,
        envelope: {
            version: GRANT_ENVELOPE_VERSION,
            algorithm: KEM_ALGORITHM,
            keyId: publicKeyRecord.keyId,
        },
    };
    console.error(JSON.stringify(summary, null, 2));
    await confirmIssue(args);

    const { grant, plaintextToken } = await createAdminRecoveryGrant({
        user,
        operator,
        secondOperator,
        ticket,
        reasonCode,
        expiresInSeconds,
    });

    const revokeUnreleasedGrant = async () => {
        await revokeRecoveryGrant({ grantId: grant.grantId, user }).catch(() => {});
    };

    let envelope;
    let envelopeMetadata;
    try {
        envelope = sealGrantEnvelope(buildGrantEnvelopePayload({
            user,
            grant,
            plaintextToken,
        }), {
            publicKeyRecord,
        });
        envelopeMetadata = describeGrantEnvelope(envelope);
    } catch (error) {
        await revokeUnreleasedGrant();
        throw new Error(
            `Grant envelope sealing failed; the grant was revoked and no token was released: ${redactMessage(error, [plaintextToken])}`
        );
    }

    try {
        const metadataWrite = await AdminRecoveryGrant.updateOne(
            { _id: grant._id, state: 'active' },
            {
                $set: {
                    envelopeVersion: envelopeMetadata.version,
                    envelopeAlgorithm: envelopeMetadata.algorithm,
                    envelopeKeyId: envelopeMetadata.keyId,
                },
            }
        );
        if (Number(metadataWrite?.matchedCount || 0) !== 1) {
            throw new Error('Grant record was no longer active while storing envelope metadata');
        }
    } catch (error) {
        await revokeUnreleasedGrant();
        throw new Error(
            `Grant envelope metadata could not be stored; the grant was revoked and no token was released: ${redactMessage(error, [plaintextToken])}`
        );
    }

    try {
        await recordAdminSecurityAudit({
            event: 'admin_recovery_grant_issued',
            outcome: 'issued',
            reasonCode,
            subjectUser: user._id,
            grantId: grant.grantId,
            metadata: {
                method: 'passkey',
                expiresAt: grant.expiresAt,
                twoPersonApproved: Boolean(secondOperator),
                hashProfile: validation.config.hashProfile,
                envelope: {
                    version: envelopeMetadata.version,
                    algorithm: envelopeMetadata.algorithm,
                    keyId: envelopeMetadata.keyId,
                },
            },
        });
    } catch (error) {
        await revokeUnreleasedGrant();
        throw new Error('Grant issuance audit failed; the grant was revoked and no token was released');
    }

    console.error(
        `Issued one-time admin recovery grant ${grant.grantId}. The sealed pqc1 envelope below is decryptable only with operator key ${envelopeMetadata.keyId} and will not be shown again.`
    );
    process.stdout.write(`${envelope}\n`);
};

if (require.main === module) {
    main()
        .catch((error) => {
            console.error(redactMessage(error));
            process.exitCode = 1;
        })
        .finally(async () => {
            await mongoose.disconnect().catch(() => {});
        });
}

module.exports = {
    buildGrantEnvelopePayload,
    main,
    parseArgs,
    parseDurationSeconds,
    redactMessage,
    requireText,
};
