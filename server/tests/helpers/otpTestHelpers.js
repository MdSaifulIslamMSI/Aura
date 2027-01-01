const crypto = require('crypto');
const OtpSession = require('../../models/OtpSession');
const otpCrypto = require('../../services/otpCryptoService');
const { getOtpPolicy } = require('../../services/otpPolicyService');

const normalizeOtpTestPhone = (value) => {
    const raw = String(value || '').trim().replace(/[\s\-()]/g, '');
    if (!raw) return '';
    const digits = raw.replace(/\D/g, '');
    if (raw.startsWith('+')) return `+${digits}`;
    if (digits.length > 10) return `+${digits}`;
    return `+91${digits}`;
};

const buildOtpHashFixture = async ({
    user,
    purpose = 'signup',
    otp = '123456',
    expiresAt,
    contextId,
    identityKey,
} = {}) => {
    if (!user) throw new Error('buildOtpHashFixture requires a user');
    const policy = getOtpPolicy(purpose);
    if (!policy) throw new Error(`Unsupported OTP purpose: ${purpose}`);
    const resolvedExpiry = expiresAt || new Date(Date.now() + policy.ttlMs);
    const resolvedContextId = contextId || crypto.randomBytes(16).toString('hex');
    const resolvedIdentityKey = identityKey || normalizeOtpTestPhone(user.phone);
    const otpHash = await otpCrypto.hashOtp(otp, {
        userId: user._id,
        identityKey: resolvedIdentityKey,
        purpose,
        expiresAt: resolvedExpiry,
        contextId: resolvedContextId,
    });
    return {
        identityKey: resolvedIdentityKey,
        contextId: resolvedContextId,
        expiresAt: resolvedExpiry,
        otpHash,
    };
};

const seedOtpSession = async ({
    user,
    purpose = 'signup',
    otp = '123456',
    expiresAt,
    contextId,
    attempts = 0,
    lockedUntil = null,
    identityKey,
    requestMeta = {},
} = {}) => {
    const fixture = await buildOtpHashFixture({
        user,
        purpose,
        otp,
        expiresAt,
        contextId,
        identityKey,
    });
    return OtpSession.create({
        identityKey: fixture.identityKey,
        user: user._id,
        purpose,
        otpHash: fixture.otpHash,
        contextId: fixture.contextId,
        expiresAt: fixture.expiresAt,
        attempts,
        lockedUntil,
        requestMeta,
    });
};

const replaceOtpSessionHash = async ({ session, otp, expiresAt } = {}) => {
    if (!session) throw new Error('replaceOtpSessionHash requires a session');
    const fixture = await buildOtpHashFixture({
        user: { _id: session.user, phone: session.identityKey },
        purpose: session.purpose,
        otp,
        expiresAt: expiresAt || session.expiresAt,
        contextId: session.contextId,
        identityKey: session.identityKey,
    });
    session.otpHash = fixture.otpHash;
    await OtpSession.updateOne({ _id: session._id }, { $set: { otpHash: fixture.otpHash } });
    return session;
};

module.exports = {
    normalizeOtpTestPhone,
    buildOtpHashFixture,
    seedOtpSession,
    replaceOtpSessionHash,
};
