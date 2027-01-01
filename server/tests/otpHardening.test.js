process.env.OTP_EMAIL_SEND_IN_TEST = 'true';
process.env.OTP_EMAIL_FAIL_CLOSED = 'true';
process.env.OTP_EMAIL_CONTEXT_ENABLED = 'false';
process.env.OTP_EMAIL_TTL_MINUTES = '5';

jest.mock('../services/emailService', () => ({
    sendOtpEmail: jest.fn(),
    buildOtpEmailContext: jest.fn(() => ({})),
}));

const crypto = require('crypto');
const request = require('supertest');
const app = require('../index');
const User = require('../models/User');
const OtpSession = require('../models/OtpSession');
const { sendOtpEmail } = require('../services/emailService');
const { seedOtpSession, buildOtpHashFixture } = require('./helpers/otpTestHelpers');

jest.setTimeout(25000);

let testCounter = 0;
const TS = Date.now();
const OTP_HASH_V2_REGEX = /^hmac-sha256-v2:[A-Za-z0-9._-]+:[0-9a-f]{64}$/;
const GENERIC_OTP_VERIFICATION_MESSAGE = 'If account details are valid, verification will proceed.';

const uniqueIdentity = () => {
    testCounter += 1;
    return {
        email: `otp_hard_${TS}_${testCounter}@test.com`,
        phone: `+919${String(TS).slice(-4)}${String(testCounter).padStart(5, '0')}`,
    };
};

const createVerifiedUser = async () => {
    const identity = uniqueIdentity();
    return User.create({
        name: 'Hardened User',
        email: identity.email,
        phone: identity.phone,
        isVerified: true,
    });
};

const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
};

beforeEach(() => {
    jest.clearAllMocks();
    sendOtpEmail.mockResolvedValue({ provider: 'mock', providerMessageId: 'msg_ok' });
});

describe('OTP send policy and hard TTL cap', () => {
    test.each([
        ['signup', 6, 5],
        ['login', 6, 5],
        ['forgot-password', 8, 3],
        ['payment-challenge', 8, 2],
    ])('purpose %s issues %i digits and stores a %i minute expiry', async (purpose, digits, ttlMinutes) => {
        const identity = uniqueIdentity();
        if (purpose !== 'signup') {
            await User.create({
                name: 'Policy User',
                email: identity.email,
                phone: identity.phone,
                isVerified: true,
            });
        }
        const before = Date.now();
        const res = await request(app)
            .post('/api/otp/send')
            .send({
                email: identity.email,
                phone: identity.phone,
                purpose,
                skipSms: true,
            });
        const after = Date.now();

        expect(res.statusCode).toBe(200);
        expect(sendOtpEmail).toHaveBeenCalledTimes(1);
        const payload = sendOtpEmail.mock.calls[0][0];
        expect(payload.purpose).toBe(purpose);
        expect(payload.ttlMinutes).toBe(ttlMinutes);
        expect(payload.otp).toMatch(new RegExp(`^\\d{${digits}}$`));

        const user = await User.findOne({ email: identity.email });
        const session = await OtpSession.findOne({ user: user._id, purpose }).select('+otpHash');
        expect(session).not.toBeNull();
        expect(session.otpHash).toMatch(OTP_HASH_V2_REGEX);
        expect(session.contextId).toMatch(/^[0-9a-f]{32}$/);
        expect(session.consumedAt).toBeNull();
        expect(session.expiresAt.getTime())
            .toBeGreaterThanOrEqual(before + ttlMinutes * 60 * 1000 - 1500);
        expect(session.expiresAt.getTime())
            .toBeLessThanOrEqual(after + ttlMinutes * 60 * 1000 + 1500);
    });

    test('forgot-password issues and verifies an 8-digit code end to end', async () => {
        const user = await createVerifiedUser();
        const sendRes = await request(app)
            .post('/api/otp/send')
            .send({
                email: user.email,
                phone: user.phone,
                purpose: 'forgot-password',
                skipSms: true,
            });
        expect(sendRes.statusCode).toBe(200);
        const { otp } = sendOtpEmail.mock.calls[0][0];
        expect(otp).toMatch(/^\d{8}$/);

        const wrongLength = await request(app)
            .post('/api/otp/verify')
            .send({ phone: user.phone, otp: otp.slice(0, 6), purpose: 'forgot-password' });
        expect(wrongLength.statusCode).toBe(400);

        const verifyRes = await request(app)
            .post('/api/otp/verify')
            .send({ phone: user.phone, otp, purpose: 'forgot-password' });
        expect(verifyRes.statusCode).toBe(200);
        expect(verifyRes.body.verified).toBe(true);
    });
});

describe('Atomic single-use consume and context binding', () => {
    test('two concurrent verifies yield exactly one success and consume the session once', async () => {
        const user = await createVerifiedUser();
        const otp = '424242';
        await seedOtpSession({
            user,
            purpose: 'login',
            otp,
            expiresAt: new Date(Date.now() + 5 * 60 * 1000),
        });

        const [first, second] = await Promise.all([
            request(app).post('/api/otp/verify').send({ phone: user.phone, otp, purpose: 'login' }),
            request(app).post('/api/otp/verify').send({ phone: user.phone, otp, purpose: 'login' }),
        ]);

        const ordered = [first, second].sort((a, b) => a.statusCode - b.statusCode);
        expect(ordered.map((res) => res.statusCode)).toEqual([200, 401]);
        expect(ordered[1].body.message).toBe(GENERIC_OTP_VERIFICATION_MESSAGE);
        const session = await OtpSession.findOne({ user: user._id, purpose: 'login' }).select('+otpHash');
        expect(session.consumedAt).toBeInstanceOf(Date);
        expect(session.consumedAt.getTime()).toBeLessThanOrEqual(Date.now() + 1000);
    });

    test('a hash bound to another session context is rejected without consuming the row', async () => {
        const user = await createVerifiedUser();
        const otp = '654321';
        const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
        const fixture = await buildOtpHashFixture({
            user,
            purpose: 'login',
            otp,
            expiresAt,
            contextId: crypto.randomBytes(16).toString('hex'),
        });
        await OtpSession.create({
            identityKey: fixture.identityKey,
            user: user._id,
            purpose: 'login',
            otpHash: fixture.otpHash,
            contextId: crypto.randomBytes(16).toString('hex'),
            expiresAt,
        });

        const res = await request(app)
            .post('/api/otp/verify')
            .send({ phone: user.phone, otp, purpose: 'login' });
        expect(res.statusCode).toBe(401);
        expect(res.body.message).toBe(GENERIC_OTP_VERIFICATION_MESSAGE);

        const session = await OtpSession.findOne({ user: user._id, purpose: 'login' }).select('+otpHash');
        expect(session.attempts).toBe(1);
        expect(session.consumedAt).toBeNull();
    });

    test('legacy hash formats stored in an otherwise valid session are rejected', async () => {
        const legacyFormats = [
            `hmac-sha256:${'a'.repeat(64)}`,
            `sha256:abcdef0123456789:${'b'.repeat(64)}`,
            '$2b$10$abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ01234',
        ];
        for (const legacyHash of legacyFormats) {
            const user = await createVerifiedUser();
            await OtpSession.create({
                identityKey: user.phone,
                user: user._id,
                purpose: 'login',
                otpHash: legacyHash,
                contextId: crypto.randomBytes(16).toString('hex'),
                expiresAt: new Date(Date.now() + 5 * 60 * 1000),
            });

            const res = await request(app)
                .post('/api/otp/verify')
                .send({ phone: user.phone, otp: '123456', purpose: 'login' });
            expect(res.statusCode).toBe(401);
            expect(res.body.message).toBe(GENERIC_OTP_VERIFICATION_MESSAGE);

            const session = await OtpSession.findOne({ user: user._id, purpose: 'login' }).select('+otpHash');
            expect(session.attempts).toBe(1);
            expect(session.consumedAt).toBeNull();
        }
    });
});

describe('Lockout expiry and reconciliation', () => {
    test('an active lockout blocks send and leaves the locked session intact', async () => {
        const user = await createVerifiedUser();
        const lockedUntil = new Date(Date.now() + 5 * 60 * 1000);
        const original = await seedOtpSession({
            user,
            purpose: 'login',
            otp: '111111',
            expiresAt: new Date(Date.now() + 5 * 60 * 1000),
            attempts: 5,
            lockedUntil,
        });

        const res = await request(app)
            .post('/api/otp/send')
            .send({ email: user.email, phone: user.phone, purpose: 'login', skipSms: true });
        expect(res.statusCode).toBe(423);
        expect(sendOtpEmail).not.toHaveBeenCalled();

        const session = await OtpSession.findOne({ user: user._id, purpose: 'login' }).select('+otpHash');
        expect(session.contextId).toBe(original.contextId);
        expect(session.otpHash).toBe(original.otpHash);
        expect(session.lockedUntil.getTime()).toBe(lockedUntil.getTime());
    });

    test('an expired lockout permits a fresh send and resets attempts and lockedUntil', async () => {
        const user = await createVerifiedUser();
        const original = await seedOtpSession({
            user,
            purpose: 'login',
            otp: '111111',
            expiresAt: new Date(Date.now() + 5 * 60 * 1000),
            attempts: 5,
            lockedUntil: new Date(Date.now() - 60 * 1000),
        });

        const res = await request(app)
            .post('/api/otp/send')
            .send({ email: user.email, phone: user.phone, purpose: 'login', skipSms: true });
        expect(res.statusCode).toBe(200);
        expect(sendOtpEmail).toHaveBeenCalledTimes(1);

        const session = await OtpSession.findOne({ user: user._id, purpose: 'login' }).select('+otpHash');
        expect(session.attempts).toBe(0);
        expect(session.lockedUntil).toBeNull();
        expect(session.contextId).not.toBe(original.contextId);
        expect(session.otpHash).not.toBe(original.otpHash);
        expect(session.otpHash).toMatch(OTP_HASH_V2_REGEX);
    });

    test('an expired lockout lets verify reset the attempt budget before comparing', async () => {
        const user = await createVerifiedUser();
        const otp = '777777';
        await seedOtpSession({
            user,
            purpose: 'login',
            otp,
            expiresAt: new Date(Date.now() + 5 * 60 * 1000),
            attempts: 5,
            lockedUntil: new Date(Date.now() - 1000),
        });

        const res = await request(app)
            .post('/api/otp/verify')
            .send({ phone: user.phone, otp, purpose: 'login' });
        expect(res.statusCode).toBe(200);
        expect(res.body.verified).toBe(true);

        const session = await OtpSession.findOne({ user: user._id, purpose: 'login' }).select('+otpHash');
        expect(session.attempts).toBe(0);
        expect(session.lockedUntil).toBeNull();
        expect(session.consumedAt).toBeInstanceOf(Date);
    });

    test('five wrong attempts lock the session for fifteen minutes and reject the next attempt', async () => {
        const user = await createVerifiedUser();
        const otp = '123456';
        await seedOtpSession({
            user,
            purpose: 'login',
            otp,
            expiresAt: new Date(Date.now() + 5 * 60 * 1000),
        });

        for (let attempt = 1; attempt <= 4; attempt += 1) {
            const res = await request(app)
                .post('/api/otp/verify')
                .send({ phone: user.phone, otp: '000000', purpose: 'login' });
            expect(res.statusCode).toBe(401);
        }
        const fifth = await request(app)
            .post('/api/otp/verify')
            .send({ phone: user.phone, otp: '000000', purpose: 'login' });
        // Public responses are intentionally masked for every OTP purpose; the
        // lockout itself must still be recorded on the session.
        expect(fifth.statusCode).toBe(401);
        expect(fifth.body.message).toBe(GENERIC_OTP_VERIFICATION_MESSAGE);

        const locked = await OtpSession.findOne({ user: user._id, purpose: 'login' }).select('+otpHash');
        expect(locked.attempts).toBe(5);
        expect(locked.lockedUntil).toBeInstanceOf(Date);
        const lockMs = locked.lockedUntil.getTime() - Date.now();
        expect(lockMs).toBeGreaterThan(14 * 60 * 1000);
        expect(lockMs).toBeLessThanOrEqual(15 * 60 * 1000 + 1500);

        const stillLocked = await request(app)
            .post('/api/otp/verify')
            .send({ phone: user.phone, otp, purpose: 'login' });
        expect(stillLocked.statusCode).toBe(401);
        expect(stillLocked.body.message).toBe(GENERIC_OTP_VERIFICATION_MESSAGE);
        expect(sendOtpEmail).not.toHaveBeenCalled();
    });
});

describe('Conditional delivery-failure rollback', () => {
    test('a failed older request does not remove a newer concurrent signup session or pending user', async () => {
        const identity = uniqueIdentity();
        const firstEmail = deferred();
        let notifyFirstEmailStarted;
        const firstEmailStarted = new Promise((resolve) => {
            notifyFirstEmailStarted = resolve;
        });
        sendOtpEmail
            .mockImplementationOnce((payload) => {
                notifyFirstEmailStarted(payload);
                return firstEmail.promise;
            })
            .mockResolvedValueOnce({ provider: 'mock', providerMessageId: 'msg_second' });

        const firstRequest = request(app)
            .post('/api/otp/send')
            .send({
                email: identity.email,
                phone: identity.phone,
                purpose: 'signup',
                skipSms: true,
            })
            .then((response) => response);

        await firstEmailStarted;
        const secondRes = await request(app)
            .post('/api/otp/send')
            .send({
                email: identity.email,
                phone: identity.phone,
                purpose: 'signup',
                skipSms: true,
            });
        expect(secondRes.statusCode).toBe(200);
        const secondPayload = sendOtpEmail.mock.calls[1][0];

        const userAfterSecond = await User.findOne({ email: identity.email });
        expect(userAfterSecond).not.toBeNull();
        const sessionAfterSecond = await OtpSession
            .findOne({ user: userAfterSecond._id, purpose: 'signup' })
            .select('+otpHash');
        expect(sessionAfterSecond).not.toBeNull();

        firstEmail.reject(new Error('SMTP timeout'));
        const firstRes = await firstRequest;
        expect(firstRes.statusCode).toBe(503);

        const userAfterRollback = await User.findOne({ email: identity.email });
        expect(userAfterRollback).not.toBeNull();
        const sessionAfterRollback = await OtpSession
            .findOne({ user: userAfterSecond._id, purpose: 'signup' })
            .select('+otpHash');
        expect(sessionAfterRollback).not.toBeNull();
        expect(sessionAfterRollback.contextId).toBe(sessionAfterSecond.contextId);
        expect(sessionAfterRollback.otpHash).toBe(sessionAfterSecond.otpHash);

        const verifyRes = await request(app)
            .post('/api/otp/verify')
            .send({ phone: identity.phone, otp: secondPayload.otp, purpose: 'signup' });
        expect(verifyRes.statusCode).toBe(200);
        expect(verifyRes.body.verified).toBe(true);
    });
});
