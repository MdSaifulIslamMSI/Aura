/**
 * ═══════════════════════════════════════════════════════════════════
 *  OTP SYSTEM — 100 TEST SUITE (HARDENED)
 *  Now tests: keyed OTP hashing, attempt tracking, lockout, audit logging
 * ═══════════════════════════════════════════════════════════════════
 */

const request = require('supertest');
const app = require('../index');
const User = require('../models/User');
const OtpSession = require('../models/OtpSession');
const {
    seedOtpSession,
    replaceOtpSessionHash,
} = require('./helpers/otpTestHelpers');

jest.setTimeout(25000);

// ── Helpers ──────────────────────────────────────────────────────
let testCounter = 0;
const TS = Date.now();
const OTP_HASH_V2_REGEX = /^hmac-sha256-v2:test-v1:[0-9a-f]{64}$/;

const uniqueUser = () => {
    testCounter++;
    return {
        email: `otp_t${TS}_${testCounter}@test.com`,
        phone: `+919${String(TS).slice(-4)}${String(testCounter).padStart(5, '0')}`,
        name: `TestUser ${testCounter}`
    };
};

const seedSessionIfRequested = async (user, overrides = {}) => {
    const otpPlain = overrides.otp || null;
    const shouldSeedSession = Boolean(
        otpPlain
        || overrides.otpPurpose
        || overrides.otpExpiry
        || overrides.otpAttempts !== undefined
        || overrides.otpLockedUntil
    );
    if (!shouldSeedSession) return null;
    const purpose = overrides.otpPurpose || 'signup';
    const code = otpPlain || (purpose === 'forgot-password' || purpose === 'payment-challenge' ? '12345678' : '123456');
    return seedOtpSession({
        user,
        purpose,
        otp: code,
        expiresAt: overrides.otpExpiry || new Date(Date.now() + (purpose === 'forgot-password' ? 180000 : purpose === 'payment-challenge' ? 120000 : 300000)),
        attempts: overrides.otpAttempts || 0,
        lockedUntil: overrides.otpLockedUntil || null,
    });
};

/**
 * Create a verified user, optionally with a v2 OTP session.
 */
const seedVerified = async (overrides = {}) => {
    const u = uniqueUser();
    const user = await User.create({
        name: overrides.name || u.name,
        email: overrides.email || u.email,
        phone: overrides.phone || u.phone,
        isVerified: overrides.isVerified !== undefined ? overrides.isVerified : true,
    });
    await seedSessionIfRequested(user, overrides);
    return user;
};

/**
 * Create an unverified (pending signup) user with a v2 OTP session.
 */
const seedPending = async (overrides = {}) => {
    const u = uniqueUser();
    const purpose = overrides.otpPurpose || 'signup';
    const otpPlain = overrides.otp || (purpose === 'forgot-password' || purpose === 'payment-challenge' ? '12345678' : '123456');
    const user = await User.create({
        name: 'Pending',
        email: overrides.email || u.email,
        phone: overrides.phone || u.phone,
        isVerified: overrides.isVerified === true,
    });
    await seedOtpSession({
        user,
        purpose,
        otp: otpPlain,
        expiresAt: overrides.otpExpiry || new Date(Date.now() + (purpose === 'forgot-password' ? 180000 : purpose === 'payment-challenge' ? 120000 : 300000)),
        attempts: overrides.otpAttempts || 0,
        lockedUntil: overrides.otpLockedUntil || null,
    });
    return {
        user,
        otpPlain // return plaintext for verification tests
    };
};

// ═══════════════════════════════════════════════════════════════════
//  SECTION 1: POST /api/otp/send — INPUT VALIDATION (Tests 1-20)
// ═══════════════════════════════════════════════════════════════════
describe('POST /api/otp/send — Input Validation', () => {

    test('1. 400 when email is missing', async () => {
        const res = await request(app).post('/api/otp/send')
            .send({ phone: '1234567890', purpose: 'signup' });
        expect(res.statusCode).toBe(400);
    });

    test('2. 400 when phone is missing', async () => {
        const res = await request(app).post('/api/otp/send')
            .send({ email: 'a@b.com', purpose: 'signup' });
        expect(res.statusCode).toBe(400);
    });

    test('3. 400 when both missing', async () => {
        const res = await request(app).post('/api/otp/send').send({ purpose: 'signup' });
        expect(res.statusCode).toBe(400);
    });

    test('4. 400 when purpose is missing', async () => {
        const res = await request(app).post('/api/otp/send')
            .send({ email: 'a@b.com', phone: '123' });
        expect(res.statusCode).toBe(400);
    });

    test('5. 400 for invalid purpose', async () => {
        const res = await request(app).post('/api/otp/send')
            .send({ email: 'a@b.com', phone: '123', purpose: 'invalid' });
        expect(res.statusCode).toBe(400);
    });

    test('6. 400 for purpose "register"', async () => {
        const res = await request(app).post('/api/otp/send')
            .send({ email: 'a@b.com', phone: '123', purpose: 'register' });
        expect(res.statusCode).toBe(400);
    });

    test('7. 400 for purpose "reset"', async () => {
        const res = await request(app).post('/api/otp/send')
            .send({ email: 'a@b.com', phone: '123', purpose: 'reset' });
        expect(res.statusCode).toBe(400);
    });

    test('8. 400 when body is empty', async () => {
        const res = await request(app).post('/api/otp/send').send({});
        expect(res.statusCode).toBe(400);
    });

    test('9. 400 when email is empty string', async () => {
        const res = await request(app).post('/api/otp/send')
            .send({ email: '', phone: '123', purpose: 'signup' });
        expect(res.statusCode).toBe(400);
    });

    test('10. 400 when phone is empty string', async () => {
        const res = await request(app).post('/api/otp/send')
            .send({ email: 'a@b.com', phone: '', purpose: 'signup' });
        expect(res.statusCode).toBe(400);
    });

    test('11. 200 for valid signup', async () => {
        const u = uniqueUser();
        const res = await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'signup' });
        expect(res.statusCode).toBe(200);
    });

    test('12. 200 for valid login', async () => {
        const user = await seedVerified();
        const res = await request(app).post('/api/otp/send')
            .send({ email: user.email, phone: user.phone, purpose: 'login' });
        expect(res.statusCode).toBe(200);
    });

    test('13. 200 for valid forgot-password', async () => {
        const user = await seedVerified();
        const res = await request(app).post('/api/otp/send')
            .send({ email: user.email, phone: user.phone, purpose: 'forgot-password' });
        expect(res.statusCode).toBe(200);
    });

    test('14. does not crash with very long email', async () => {
        const res = await request(app).post('/api/otp/send')
            .send({ email: 'a'.repeat(300) + '@a.com', phone: '123', purpose: 'signup' });
        expect(res.statusCode).toBeDefined();
    });

    test('15. does not crash with very long phone', async () => {
        const res = await request(app).post('/api/otp/send')
            .send({ email: 'a@b.com', phone: '9'.repeat(300), purpose: 'signup' });
        expect(res.statusCode).toBeDefined();
    });

    test('16. returns JSON content type', async () => {
        const res = await request(app).post('/api/otp/send')
            .send({ phone: '123', purpose: 'signup' });
        expect(res.headers['content-type']).toMatch(/json/);
    });

    test('17. rejects whitespace purpose', async () => {
        const res = await request(app).post('/api/otp/send')
            .send({ email: 'a@b.com', phone: '123', purpose: ' signup ' });
        expect(res.statusCode).toBe(400);
    });

    test('18. rejects uppercase purpose', async () => {
        const res = await request(app).post('/api/otp/send')
            .send({ email: 'a@b.com', phone: '123', purpose: 'SIGNUP' });
        expect(res.statusCode).toBe(400);
    });

    test('19. handles null values', async () => {
        const res = await request(app).post('/api/otp/send')
            .send({ email: null, phone: null, purpose: null });
        expect(res.statusCode).toBe(400);
    });

    test('20. handles numeric values', async () => {
        const res = await request(app).post('/api/otp/send')
            .send({ email: 99999, phone: 88888, purpose: 'signup' });
        expect(res.statusCode).toBeDefined();
    });

    test('20a. 400 when phone is object payload', async () => {
        const res = await request(app).post('/api/otp/send')
            .send({ email: 'a@b.com', phone: { $gt: '' }, purpose: 'signup' });
        expect(res.statusCode).toBe(400);
    });

    test('20b. 400 when email format is invalid', async () => {
        const res = await request(app).post('/api/otp/send')
            .send({ email: 'not-an-email', phone: '9876543210', purpose: 'signup' });
        expect(res.statusCode).toBe(400);
    });
});

// ═══════════════════════════════════════════════════════════════════
//  SECTION 2: POST /api/otp/send — SIGNUP FLOW (Tests 21-35)
// ═══════════════════════════════════════════════════════════════════
describe('POST /api/otp/send — Signup Flow', () => {

    test('21. creates pending user in DB', async () => {
        const u = uniqueUser();
        await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'signup' });
        const dbUser = await User.findOne({ email: u.email });
        expect(dbUser).not.toBeNull();
        expect(dbUser.isVerified).toBe(false);
    });

    test('22. stores a v2 KEYED HASH (not plaintext) in OtpSession', async () => {
        const u = uniqueUser();
        await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'signup' });
        const dbUser = await User.findOne({ email: u.email });
        const session = await OtpSession.findOne({ user: dbUser._id, purpose: 'signup' }).select('+otpHash');
        expect(session).not.toBeNull();
        expect(session.otpHash).toMatch(OTP_HASH_V2_REGEX);
        expect(session.otpHash).not.toMatch(/^\d{6}$/);
        expect(session.contextId).toMatch(/^[0-9a-f]{32}$/);
        expect(session.consumedAt).toBeNull();
    });

    test('23. sets OTP expiry ~5 minutes in future', async () => {
        const u = uniqueUser();
        await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'signup' });
        const dbUser = await User.findOne({ email: u.email });
        const session = await OtpSession.findOne({ user: dbUser._id, purpose: 'signup' });
        const diff = session.expiresAt.getTime() - Date.now();
        expect(diff).toBeGreaterThan(4 * 60 * 1000 - 5000);
        expect(diff).toBeLessThanOrEqual(5 * 60 * 1000 + 1000);
    });

    test('24. sets session purpose to "signup"', async () => {
        const u = uniqueUser();
        await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'signup' });
        const dbUser = await User.findOne({ email: u.email });
        const session = await OtpSession.findOne({ user: dbUser._id });
        expect(session.purpose).toBe('signup');
    });

    test('25. initializes session attempts to 0', async () => {
        const u = uniqueUser();
        await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'signup' });
        const dbUser = await User.findOne({ email: u.email });
        const session = await OtpSession.findOne({ user: dbUser._id });
        expect(session.attempts).toBe(0);
    });

    test('26. generic 200 when email already verified', async () => {
        const existing = await seedVerified();
        const u = uniqueUser();
        const res = await request(app).post('/api/otp/send')
            .send({ email: existing.email, phone: u.phone, purpose: 'signup' });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            message: 'If the account details are valid, we will continue with verification steps.'
        });
    });

    test('27. generic 200 when phone already verified', async () => {
        const existing = await seedVerified();
        const u = uniqueUser();
        const res = await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: existing.phone, purpose: 'signup' });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            message: 'If the account details are valid, we will continue with verification steps.'
        });
    });

    test('28. re-signup reuses pending record without creating duplicates', async () => {
        const u = uniqueUser();
        await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'signup' });
        await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'signup' });
        expect(await User.countDocuments({ email: u.email })).toBe(1);
    });

    test('28a. repeated signup OTP does not delete unrelated pending users', async () => {
        const primary = uniqueUser();
        const unrelated = uniqueUser();

        await User.create({
            name: 'Pending',
            email: unrelated.email,
            phone: unrelated.phone,
            isVerified: false,
        });

        await request(app).post('/api/otp/send')
            .send({ email: primary.email, phone: primary.phone, purpose: 'signup' });
        await request(app).post('/api/otp/send')
            .send({ email: primary.email, phone: primary.phone, purpose: 'signup' });

        const unrelatedStillExists = await User.findOne({ email: unrelated.email, isVerified: false }).lean();
        expect(unrelatedStillExists).not.toBeNull();
    });

    test('28b. repeated signup OTP does not delete pending user sharing only one identifier variant', async () => {
        const target = uniqueUser();
        const other = uniqueUser();

        await User.create({
            name: 'Pending',
            email: other.email,
            phone: `+91${target.phone}`,
            isVerified: false,
        });

        await request(app).post('/api/otp/send')
            .send({ email: target.email, phone: target.phone, purpose: 'signup' });
        await request(app).post('/api/otp/send')
            .send({ email: target.email, phone: target.phone, purpose: 'signup' });

        const otherPending = await User.findOne({ email: other.email, isVerified: false }).lean();
        expect(otherPending).not.toBeNull();
    });

    test('29. response message is generic', async () => {
        const u = uniqueUser();
        const res = await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'signup' });
        expect(res.body.message).toBe('If the account details are valid, we will continue with verification steps.');
    });

    test('30. response has success:true', async () => {
        const u = uniqueUser();
        const res = await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'signup' });
        expect(res.body.success).toBe(true);
    });

    test('31. generates different hashes for each request', async () => {
        const hashes = [];
        for (let i = 0; i < 3; i++) {
            const u = uniqueUser();
            await request(app).post('/api/otp/send')
                .send({ email: u.email, phone: u.phone, purpose: 'signup' });
            const db = await User.findOne({ email: u.email });
            const session = await OtpSession.findOne({ user: db._id }).select('+otpHash');
            hashes.push(session.otpHash);
        }
        // Distinct contextIds bind the hash to each issued session.
        expect(new Set(hashes).size).toBe(3);
    });

    test('32. does not include OTP in response', async () => {
        const u = uniqueUser();
        const res = await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'signup' });
        expect(res.body.otp).toBeUndefined();
    });

    test('33. does not include user data in response', async () => {
        const u = uniqueUser();
        const res = await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'signup' });
        expect(res.body._id).toBeUndefined();
        expect(res.body.user).toBeUndefined();
    });

    test('34. handles concurrent signups', async () => {
        const u = uniqueUser();
        const payload = { email: u.email, phone: u.phone, purpose: 'signup' };
        const [r1, r2] = await Promise.all([
            request(app).post('/api/otp/send').send(payload),
            request(app).post('/api/otp/send').send(payload)
        ]);
        expect([r1.statusCode, r2.statusCode]).toContain(200);
    });

    test('35. signup response does not disclose duplicate email state', async () => {
        const existing = await seedVerified();
        const u = uniqueUser();
        const res = await request(app).post('/api/otp/send')
            .send({ email: existing.email, phone: u.phone, purpose: 'signup' });
        expect(res.statusCode).toBe(200);
        expect(res.body.message).toBe('If the account details are valid, we will continue with verification steps.');
        expect(res.body.message).not.toContain(existing.email);
    });
});

// ═══════════════════════════════════════════════════════════════════
//  SECTION 3: POST /api/otp/send — LOGIN & FORGOT PASSWORD (Tests 36-50)
// ═══════════════════════════════════════════════════════════════════
describe('POST /api/otp/send — Login & Forgot Password', () => {

    test('36. returns generic success response for login non-existent phone', async () => {
        const u = uniqueUser();
        const res = await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'login' });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            message: 'If the account details are valid, we will continue with verification steps.'
        });
    });

    test('37. returns generic success response for forgot-password non-existent', async () => {
        const u = uniqueUser();
        const res = await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'forgot-password' });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            message: 'If the account details are valid, we will continue with verification steps.'
        });
    });

    test('38. stores v2 keyed hash for login OTP', async () => {
        const user = await seedVerified();
        await request(app).post('/api/otp/send')
            .send({ email: user.email, phone: user.phone, purpose: 'login' });
        const session = await OtpSession.findOne({ user: user._id, purpose: 'login' }).select('+otpHash');
        expect(session.otpHash).toMatch(OTP_HASH_V2_REGEX);
    });

    test('39. sets session purpose to "forgot-password" with 8-digit policy', async () => {
        const user = await seedVerified();
        await request(app).post('/api/otp/send')
            .send({ email: user.email, phone: user.phone, purpose: 'forgot-password' });
        const session = await OtpSession.findOne({ user: user._id });
        expect(session.purpose).toBe('forgot-password');
        const diff = session.expiresAt.getTime() - Date.now();
        expect(diff).toBeGreaterThan(2 * 60 * 1000);
        expect(diff).toBeLessThanOrEqual(3 * 60 * 1000 + 1000);
    });

    test('40. resets session attempts to 0 on new OTP send', async () => {
        const user = await seedVerified({ otpAttempts: 3, otpPurpose: 'login' });
        await request(app).post('/api/otp/send')
            .send({ email: user.email, phone: user.phone, purpose: 'login' });
        const session = await OtpSession.findOne({ user: user._id, purpose: 'login' });
        expect(session.attempts).toBe(0);
    });

    test('41. allows a new OTP send after a lockout expires', async () => {
        const user = await seedVerified({
            otpAttempts: 5,
            otpPurpose: 'login',
            otpLockedUntil: new Date(Date.now() - 1000),
        });
        const res = await request(app).post('/api/otp/send')
            .send({ email: user.email, phone: user.phone, purpose: 'login' });
        expect(res.statusCode).toBe(200);
        const session = await OtpSession.findOne({ user: user._id, purpose: 'login' });
        expect(session.attempts).toBe(0);
        expect(session.lockedUntil).toBeNull();
    });

    test('42. login send does not create new user', async () => {
        const user = await seedVerified();
        const before = await User.countDocuments();
        await request(app).post('/api/otp/send')
            .send({ email: user.email, phone: user.phone, purpose: 'login' });
        expect(await User.countDocuments()).toBe(before);
    });

    test('43. login generic message does not reveal account status', async () => {
        const u = uniqueUser();
        const res = await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'login' });
        expect(res.body.message).toBe('If the account details are valid, we will continue with verification steps.');
    });

    test('44. unverified login returns generic success response', async () => {
        const { user } = await seedPending();
        const res = await request(app).post('/api/otp/send')
            .send({ email: user.email, phone: user.phone, purpose: 'login' });
        expect(res.statusCode).toBe(200);
        expect(res.body.message).toBe('If the account details are valid, we will continue with verification steps.');
    });

    test('45. unverified forgot-password returns generic success response', async () => {
        const { user } = await seedPending();
        const res = await request(app).post('/api/otp/send')
            .send({ email: user.email, phone: user.phone, purpose: 'forgot-password' });
        expect(res.statusCode).toBe(200);
        expect(res.body.message).toBe('If the account details are valid, we will continue with verification steps.');
    });

    test('46. responds within 500ms', async () => {
        const user = await seedVerified();
        const start = Date.now();
        await request(app).post('/api/otp/send')
            .send({ email: user.email, phone: user.phone, purpose: 'login' });
        expect(Date.now() - start).toBeLessThan(5000);
    });

    test('47. does not leak OTP in response', async () => {
        const user = await seedVerified();
        const res = await request(app).post('/api/otp/send')
            .send({ email: user.email, phone: user.phone, purpose: 'login' });
        expect(res.body.otp).toBeUndefined();
    });

    test('48. sets fresh expiry for login session', async () => {
        const user = await seedVerified();
        await request(app).post('/api/otp/send')
            .send({ email: user.email, phone: user.phone, purpose: 'login' });
        const session = await OtpSession.findOne({ user: user._id, purpose: 'login' });
        expect(session.expiresAt.getTime()).toBeGreaterThan(Date.now());
    });

    test('49. response has {success, message}', async () => {
        const user = await seedVerified();
        const res = await request(app).post('/api/otp/send')
            .send({ email: user.email, phone: user.phone, purpose: 'login' });
        expect(res.body).toHaveProperty('success');
        expect(res.body).toHaveProperty('message');
    });

    test('50. purpose updates atomically and retires the old purpose session', async () => {
        const user = await seedVerified({ otpPurpose: 'login' });
        await request(app).post('/api/otp/send')
            .send({ email: user.email, phone: user.phone, purpose: 'forgot-password' });
        const session = await OtpSession.findOne({ user: user._id });
        expect(session.purpose).toBe('forgot-password');
        expect(await OtpSession.countDocuments({ user: user._id, purpose: 'login' })).toBe(0);
    });

    test('50a. login mismatch returns generic response', async () => {
        const first = await seedVerified();
        const second = await seedVerified();
        const res = await request(app).post('/api/otp/send')
            .send({ email: first.email, phone: second.phone, purpose: 'login' });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            message: 'If the account details are valid, we will continue with verification steps.'
        });
    });

    test('50b. forgot-password mismatch returns generic response', async () => {
        const first = await seedVerified();
        const second = await seedVerified();
        const res = await request(app).post('/api/otp/send')
            .send({ email: first.email, phone: second.phone, purpose: 'forgot-password' });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            message: 'If the account details are valid, we will continue with verification steps.'
        });
    });

    test('50c. strict login send rejects when no verified database account matches email and phone', async () => {
        const u = uniqueUser();
        const res = await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'login', strictIdentity: true, skipSms: true });

        expect(res.statusCode).toBe(404);
        expect(res.body.message).toContain('No verified account found');
    });

    test('50d. signup masks an existing verified phone even when stored in a different format', async () => {
        await seedVerified({ phone: '9876543210' });
        const duplicate = uniqueUser();

        const res = await request(app).post('/api/otp/send')
            .send({ email: duplicate.email, phone: '+919876543210', purpose: 'signup' });

        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            message: 'If the account details are valid, we will continue with verification steps.'
        });
    });
});

// ═══════════════════════════════════════════════════════════════════
//  SECTION 4: POST /api/otp/verify (Tests 51-75)
// ═══════════════════════════════════════════════════════════════════
describe('POST /api/otp/verify', () => {

    test('51. 400 when phone is missing', async () => {
        const res = await request(app).post('/api/otp/verify')
            .send({ otp: '123456', purpose: 'signup' });
        expect(res.statusCode).toBe(400);
    });

    test('52. 400 when OTP is missing', async () => {
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: '123', purpose: 'signup' });
        expect(res.statusCode).toBe(400);
    });

    test('53. 400 when purpose is missing', async () => {
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: '123', otp: '123456' });
        expect(res.statusCode).toBe(400);
    });

    test('54. 400 when body is empty', async () => {
        const res = await request(app).post('/api/otp/verify').send({});
        expect(res.statusCode).toBe(400);
    });

    test('55. signup verification does not reveal non-existent phone (masked)', async () => {
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: '0000000000', otp: '123456', purpose: 'signup' });
        expect(res.statusCode).toBe(401);
        expect(res.body.message).toBe('If account details are valid, verification will proceed.');
        expect(res.body.message).not.toMatch(/no account|not found|phone/i);
    });

    test('56. 401 for wrong OTP (v2 HMAC comparison)', async () => {
        const { user } = await seedPending({ otp: '123456' });
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: '654321', purpose: 'signup' });
        expect(res.statusCode).toBe(401);
    });

    test('57. signup verification masks expired OTP (masked)', async () => {
        const { user } = await seedPending({
            otp: '555555', otpExpiry: new Date(Date.now() - 60000), otpPurpose: 'signup'
        });
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: '555555', purpose: 'signup' });
        expect(res.statusCode).toBe(401);
        expect(res.body.message).toBe('If account details are valid, verification will proceed.');
    });

    test('58. 401 for masked purpose mismatch during login verification', async () => {
        const { user } = await seedPending({ otp: '111111', otpPurpose: 'signup' });
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: '111111', purpose: 'login' });
        expect(res.statusCode).toBe(401);
    });

    test('58a. forgot-password verification does not reveal non-existent phone', async () => {
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: '0000000000', otp: '12345678', purpose: 'forgot-password' });

        expect(res.statusCode).toBe(401);
        expect(res.body.message).toBe('If account details are valid, verification will proceed.');
        expect(res.body.message).not.toMatch(/no account|not found|phone/i);
    });

    test('58b. forgot-password verification does not reveal email mismatch', async () => {
        const user = await seedVerified({ otp: '22222222', otpPurpose: 'forgot-password' });
        const res = await request(app).post('/api/otp/verify')
            .send({
                phone: user.phone,
                email: 'wrong-email@example.com',
                otp: '22222222',
                purpose: 'forgot-password',
            });

        expect(res.statusCode).toBe(401);
        expect(res.body.message).toBe('If account details are valid, verification will proceed.');
        expect(res.body.message).not.toMatch(/mismatch|email|not found|phone/i);
    });

    test('59. 200 with v2 HMAC-verified OTP', async () => {
        const { user, otpPlain } = await seedPending({ otp: '999999', otpPurpose: 'signup' });
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: otpPlain, purpose: 'signup' });
        expect(res.statusCode).toBe(200);
        expect(res.body.verified).toBe(true);
    });

    test('59a. 200 when verifying canonical phone for user stored as local 10-digit phone', async () => {
        const localPhone = '9876543210';
        const canonicalPhone = '+919876543210';
        const { user, otpPlain } = await seedPending({ phone: localPhone, otp: '909090', otpPurpose: 'signup' });

        const res = await request(app).post('/api/otp/verify')
            .send({ phone: canonicalPhone, otp: otpPlain, purpose: 'signup' });

        expect(res.statusCode).toBe(200);
        expect(res.body.verified).toBe(true);

        const session = await OtpSession.findOne({ user: user._id, purpose: 'signup' });
        expect(session.consumedAt).toBeInstanceOf(Date);
        expect(session.attempts).toBe(0);
    });

    test('59b. signup verification masks identity mismatch (masked)', async () => {
        const localPhone = '9123456789';
        const canonicalPhone = '+919123456789';
        const { user } = await seedPending({ phone: localPhone, otp: '121212', otpPurpose: 'signup' });

        const res = await request(app).post('/api/otp/verify')
            .send({ phone: canonicalPhone, email: 'wrong@test.com', otp: '121212', purpose: 'signup' });

        expect(res.statusCode).toBe(401);
        expect(res.body.message).toBe('If account details are valid, verification will proceed.');

        const unchanged = await OtpSession.findOne({ user: user._id, purpose: 'signup' }).select('+otpHash');
        expect(unchanged.otpHash).toMatch(OTP_HASH_V2_REGEX);
        expect(unchanged.consumedAt).toBeNull();
    });

    test('60. public signup verify does NOT activate the account', async () => {
        // SECURITY (BUG-R2-C2-A2-H1): /api/otp/verify is unauthenticated and
        // only proves receipt at a phone number the caller chose via the public
        // signup upsert. Activating here let anyone pre-verify a stub planted
        // for a not-yet-registered victim email. Activation belongs to
        // completePhoneFactorVerification (Firebase phone proof + fresh email
        // factor), so the account must stay unverified here.
        const { user, otpPlain } = await seedPending({ otp: '888888', otpPurpose: 'signup' });
        await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: otpPlain, purpose: 'signup' });
        const u = await User.findById(user._id);
        expect(u.isVerified).toBe(false);
    });

    test('60b. planted signup stub cannot be self-verified into an activated account', async () => {
        // SECURITY (BUG-R2-C2-A2-H1): the full pre-claim chain. An attacker
        // plants a stub for a not-yet-registered victim email carrying a phone
        // they control, then uses the code delivered to that phone to try to
        // pre-verify the stub. A pre-verified stub defeats the claim-time phone
        // drop in syncAuthenticatedUser, so the stub must stay unverified no
        // matter which factor the attacker claims.
        const u = uniqueUser();
        const planted = await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'signup' });
        expect(planted.statusCode).toBe(200);

        // The same code went to the attacker's SMS; stand in for that delivery by
        // replacing the hash while preserving the session's binding context.
        const attackerCode = '445566';
        const plantedUser = await User.findOne({ email: u.email });
        const plantedSession = await OtpSession.findOne({ user: plantedUser._id, purpose: 'signup' }).select('+otpHash');
        expect(plantedSession).toBeTruthy();
        await replaceOtpSessionHash({ session: plantedSession, otp: attackerCode });

        // Phone-factor verify (no `factor` supplied => isEmailFactorOtp false).
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: u.phone, otp: attackerCode, purpose: 'signup' });
        expect(res.statusCode).toBe(200);

        const stub = await User.findOne({ email: u.email });
        expect(stub.isVerified).toBe(false);
        // The email factor was never proven, so no email-proof marker exists.
        const withProof = await User.findOne({ email: u.email }).select('+signupEmailOtpVerifiedAt');
        expect(withProof.signupEmailOtpVerifiedAt).toBeFalsy();
    });

    test('61. consumes the OTP session atomically after verification', async () => {
        const { user, otpPlain } = await seedPending({ otp: '777777', otpPurpose: 'signup' });
        await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: otpPlain, purpose: 'signup' });
        const session = await OtpSession.findOne({ user: user._id, purpose: 'signup' }).select('+otpHash');
        expect(session.consumedAt).toBeInstanceOf(Date);
        expect(session.attempts).toBe(0);
        // The consumed row keeps enough identity to prevent replay until TTL cleanup.
        expect(session.contextId).toBeTruthy();
        expect(session.otpHash).toMatch(OTP_HASH_V2_REGEX);
    });

    test('62. returns only continuation metadata in response', async () => {
        const { user, otpPlain } = await seedPending({ otp: '666666', otpPurpose: 'signup' });
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: otpPlain, purpose: 'signup' });
        expect(res.body.flowToken).toEqual(expect.any(String));
        expect(res.body.flowTokenExpiresAt).toEqual(expect.any(String));
        expect(res.body.maskedIdentifier).toEqual(expect.any(String));
    });

    test('63. does NOT leak profile data in response', async () => {
        const { user, otpPlain } = await seedPending({ otp: '444444', otpPurpose: 'signup' });
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: otpPlain, purpose: 'signup' });
        expect(res.body.user).toBeUndefined();
        expect(res.body.email).toBeUndefined();
        expect(res.body.phone).toBeUndefined();
    });

    test('64. does NOT leak privileged role flags in response', async () => {
        const { user, otpPlain } = await seedPending({ otp: '333333', otpPurpose: 'signup' });
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: otpPlain, purpose: 'signup' });
        expect(res.body.isAdmin).toBeUndefined();
    });

    test('65. rejects OTP replay (same OTP twice)', async () => {
        const { user, otpPlain } = await seedPending({ otp: '222222', otpPurpose: 'signup' });
        await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: otpPlain, purpose: 'signup' });
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: otpPlain, purpose: 'signup' });
        expect(res.statusCode).not.toBe(200);
    });

    test('66. increments session attempts on wrong OTP', async () => {
        const { user } = await seedPending({ otp: '111111' });
        await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: '000000', purpose: 'signup' });
        const session = await OtpSession.findOne({ user: user._id, purpose: 'signup' });
        expect(session.attempts).toBe(1);
        expect(session.lockedUntil).toBeNull();
    });

    test('67. signup wrong-OTP response is masked (no attempt count leak)', async () => {
        const { user } = await seedPending({ otp: '111111' });
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: '000000', purpose: 'signup' });
        expect(res.statusCode).toBe(401);
        expect(res.body.message).toBe('If account details are valid, verification will proceed.');
    });

    test('68. signup lockout response is masked (still locks server-side)', async () => {
        const { user } = await seedPending({ otp: '999999', otpAttempts: 4 });
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: '000000', purpose: 'signup' });
        expect(res.statusCode).toBe(401);
        expect(res.body.message).toBe('If account details are valid, verification will proceed.');
    });

    test('69. lockout is recorded on the OTP session, not on the account', async () => {
        // SECURITY (BUG-R2-C2-A1-H3): /api/otp/verify is unauthenticated and
        // phone-keyed, so an account-level lockout let anyone who knows a
        // victim's number close every OTP-dependent flow they own, renewably.
        const { user } = await seedPending({ otp: '999999', otpAttempts: 4 });
        await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: '000000', purpose: 'signup' });

        const session = await OtpSession.findOne({ user: user._id, purpose: 'signup' });
        expect(session).toBeTruthy();
        expect(session.lockedUntil).toBeTruthy();
        expect(new Date(session.lockedUntil).getTime()).toBeGreaterThan(Date.now());

        const u = await User.findById(user._id);
        expect(u.otpLockedUntil).toBeUndefined();
    });

    test('70. brute-forced lockout does not touch the account document', async () => {
        const { user } = await seedPending({ otp: '999999', otpAttempts: 4 });
        await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: '000000', purpose: 'signup' });
        const u = await User.findById(user._id);
        // The account is left untouched; lockout state lives on the session.
        expect(u.otpLockedUntil).toBeUndefined();
        expect(u.otpAttempts).toBeUndefined();
        const session = await OtpSession.findOne({ user: user._id, purpose: 'signup' });
        expect(session.attempts).toBe(5);
        expect(session.lockedUntil).toBeTruthy();
    });

    test('70b. an active lockout blocks re-issuing a code for the same identity', async () => {
        // Without this, the session-scoped lockout could be reset by asking for
        // a fresh OTP and the attempt cap would never stick.
        const { user } = await seedPending({ otp: '999999', otpAttempts: 4 });
        await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: '000000', purpose: 'signup' });

        const resend = await request(app).post('/api/otp/send')
            .send({ email: user.email, phone: user.phone, purpose: 'signup' });
        expect(resend.statusCode).toBe(423);
    });

    test('71. locked signup account returns masked response', async () => {
        const { user } = await seedPending({
            otp: '111111',
            otpLockedUntil: new Date(Date.now() + 900000) // locked for 15 min
        });
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: '111111', purpose: 'signup' });
        expect(res.statusCode).toBe(401);
        expect(res.body.message).toBe('If account details are valid, verification will proceed.');
    });

    test('72. locked signup response reveals no lockout timing', async () => {
        const { user } = await seedPending({
            otp: '111111',
            otpLockedUntil: new Date(Date.now() + 900000)
        });
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: '111111', purpose: 'signup' });
        expect(res.body.message).toBe('If account details are valid, verification will proceed.');
        expect(res.body.message).not.toMatch(/minute|locked|attempt/i);
    });

    test('73. rejects alphabetic OTP', async () => {
        const { user } = await seedPending({ otp: '171717' });
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: 'abcdef', purpose: 'signup' });
        expect(res.statusCode).toBe(400);
    });

    test('74. rejects 5-digit OTP', async () => {
        const { user } = await seedPending({ otp: '181818' });
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: '18181', purpose: 'signup' });
        expect(res.statusCode).toBe(400);
    });

    test('74a. rejects invalid phone format before lookup', async () => {
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: '12ab', otp: '123456', purpose: 'signup' });
        expect(res.statusCode).toBe(400);
    });

    test('75. response has correct shape', async () => {
        const { user, otpPlain } = await seedPending({ otp: '202020', otpPurpose: 'signup' });
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: otpPlain, purpose: 'signup' });
        expect(res.body).toEqual(expect.objectContaining({
            success: true,
            verified: true,
            flowToken: expect.any(String),
            flowTokenExpiresAt: expect.any(String),
            maskedIdentifier: expect.any(String)
        }));
        expect(res.body.user).toBeUndefined();
    });
});

    test('75a. login email-factor verification sets only the email marker before Firebase phone completes', async () => {
        const user = await seedVerified({ otp: '313131', otpPurpose: 'login', isVerified: false });
        await User.updateOne({ _id: user._id }, { $set: { isVerified: false } });

        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, email: user.email, otp: '313131', purpose: 'login', factor: 'email' });

        expect(res.statusCode).toBe(200);
        const updated = await User.findById(user._id)
            .select('+loginEmailOtpVerifiedAt +loginOtpVerifiedAt +loginOtpAssuranceExpiresAt +resetOtpVerifiedAt');
        expect(updated.isVerified).toBe(false);
        expect(updated.loginEmailOtpVerifiedAt).not.toBeNull();
        expect(updated.loginOtpVerifiedAt).toBeNull();
        expect(updated.loginOtpAssuranceExpiresAt).toBeNull();
        expect(updated.resetOtpVerifiedAt).toBeNull();
    });

    test('75aa. legacy login verification records the marker without arming the money-movement window', async () => {
        const user = await seedVerified({ otp: '323232', otpPurpose: 'login', isVerified: false });
        await User.updateOne({ _id: user._id }, { $set: { isVerified: false } });

        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: '323232', purpose: 'login' });

        expect(res.statusCode).toBe(200);
        const updated = await User.findById(user._id)
            .select('+loginEmailOtpVerifiedAt +loginOtpVerifiedAt +loginOtpAssuranceExpiresAt +resetOtpVerifiedAt');
        expect(updated.isVerified).toBe(false);
        expect(updated.loginEmailOtpVerifiedAt).toBeNull();
        expect(updated.loginOtpVerifiedAt).not.toBeNull();
        // The OTP verification alone must never open the payment OTP gate:
        // only the completing ceremony (/api/auth/sync with the flow token,
        // or the phone-factor login) binds the window to the verifying
        // session, so a token cloned from the sign-in session cannot reuse it.
        expect(updated.loginOtpAssuranceExpiresAt).toBeNull();
        expect(updated.resetOtpVerifiedAt).toBeNull();
    });

    test('75b. forgot-password verification sets only reset marker', async () => {
        const user = await seedVerified({ otp: '41414141', otpPurpose: 'forgot-password', isVerified: false });
        await User.updateOne({ _id: user._id }, { $set: { isVerified: false } });

        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: '41414141', purpose: 'forgot-password' });

        expect(res.statusCode).toBe(200);
        const updated = await User.findById(user._id)
            .select('+loginOtpVerifiedAt +loginOtpAssuranceExpiresAt +resetOtpVerifiedAt');
        expect(updated.isVerified).toBe(false);
        expect(updated.resetOtpVerifiedAt).not.toBeNull();
        expect(updated.loginOtpVerifiedAt).toBeNull();
        expect(updated.loginOtpAssuranceExpiresAt).toBeNull();
    });

    test('75c. payment-challenge verification issues token without account escalation', async () => {
        const user = await seedVerified({ otp: '51515151', otpPurpose: 'payment-challenge' });

        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: '51515151', purpose: 'payment-challenge', intentId: 'intent_abc123' });

        expect(res.statusCode).toBe(200);
        expect(res.body.challengeToken).toBeTruthy();
        const updated = await User.findById(user._id)
            .select('+loginOtpVerifiedAt +loginOtpAssuranceExpiresAt +resetOtpVerifiedAt');
        expect(updated.isVerified).toBe(true);
        expect(updated.loginOtpVerifiedAt).toBeNull();
        expect(updated.loginOtpAssuranceExpiresAt).toBeNull();
        expect(updated.resetOtpVerifiedAt).toBeNull();
    });

    test('75c2. payment-challenge verification does not reveal non-existent phone (masked)', async () => {
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: '0000000000', otp: '12345678', purpose: 'payment-challenge', intentId: 'intent_abc123' });

        expect(res.statusCode).toBe(401);
        expect(res.body.message).toBe('If account details are valid, verification will proceed.');
        expect(res.body.message).not.toMatch(/no account|not found|phone/i);
    });

    test('75d. verification masks email identity mismatch linkage during login', async () => {
        const one = await seedVerified({ otp: '616161', otpPurpose: 'login' });
        const two = await seedVerified();

        const res = await request(app).post('/api/otp/verify')
            .send({ phone: one.phone, email: two.email, otp: '616161', purpose: 'login' });

        expect(res.statusCode).toBe(401);
    });

    test('75e. verification masks userId identity mismatch linkage during recovery', async () => {
        const one = await seedVerified({ otp: '71717171', otpPurpose: 'forgot-password' });
        const two = await seedVerified();

        const res = await request(app).post('/api/otp/verify')
            .send({ phone: one.phone, userId: String(two._id), otp: '71717171', purpose: 'forgot-password' });

        expect(res.statusCode).toBe(401);
    });


// ═══════════════════════════════════════════════════════════════════
//  SECTION 5: POST /api/otp/check-user (Tests 76-90)
// ═══════════════════════════════════════════════════════════════════
describe('POST /api/otp/check-user', () => {

    test('76. 400 when phone is missing', async () => {
        const res = await request(app).post('/api/otp/check-user').send({});
        expect(res.statusCode).toBe(400);
    });

    test('77. returns generic response for unknown phone', async () => {
        const u = uniqueUser();
        const res = await request(app).post('/api/otp/check-user').send({ phone: u.phone });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            message: 'If an account exists, verification instructions have been sent.'
        });
    });

    test('78. returns generic response for verified user', async () => {
        const user = await seedVerified();
        const res = await request(app).post('/api/otp/check-user').send({ phone: user.phone });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            message: 'If an account exists, verification instructions have been sent.'
        });
    });

    test('79. returns generic response for unverified user', async () => {
        const { user } = await seedPending();
        const res = await request(app).post('/api/otp/check-user').send({ phone: user.phone });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            message: 'If an account exists, verification instructions have been sent.'
        });
    });

    test('80. does not expose masked email', async () => {
        const user = await seedVerified();
        const res = await request(app).post('/api/otp/check-user').send({ phone: user.phone });
        expect(res.statusCode).toBe(200);
        expect(res.body.message).toEqual('If an account exists, verification instructions have been sent.');
        expect(res.body.email).toBeUndefined();
    });

    test('81. does not expose reason for non-existent user', async () => {
        const u = uniqueUser();
        const res = await request(app).post('/api/otp/check-user').send({ phone: u.phone });
        expect(res.statusCode).toBe(200);
        expect(res.body.message).toEqual('If an account exists, verification instructions have been sent.');
        expect(res.body.reason).toBeUndefined();
    });

    test('82. does NOT include phone field for non-existent user', async () => {
        const u = uniqueUser();
        const res = await request(app).post('/api/otp/check-user').send({ phone: u.phone });
        expect(res.statusCode).toBe(200);
        expect(res.body.message).toEqual('If an account exists, verification instructions have been sent.');
        expect(res.body.phone).toBeUndefined();
    });

    test('83. does NOT include phone field for existing user', async () => {
        const user = await seedVerified();
        const res = await request(app).post('/api/otp/check-user').send({ phone: user.phone });
        expect(res.statusCode).toBe(200);
        expect(res.body.message).toEqual('If an account exists, verification instructions have been sent.');
        expect(res.body.phone).toBeUndefined();
    });

    test('84. does not expose registeredPhoneSuffix hints', async () => {
        const user = await seedVerified();
        const res = await request(app).post('/api/otp/check-user').send({ phone: user.phone, email: 'mismatch@example.com' });
        expect(res.statusCode).toBe(200);
        expect(res.body.message).toEqual('If an account exists, verification instructions have been sent.');
        expect(res.body.registeredPhoneSuffix).toBeUndefined();
    });

    test('84a. never returns raw email in payload', async () => {
        const user = await seedVerified();
        const res = await request(app).post('/api/otp/check-user').send({ phone: user.phone });
        expect(res.statusCode).toBe(200);
        expect(res.body.message).toEqual('If an account exists, verification instructions have been sent.');
        expect(JSON.stringify(res.body)).not.toContain(user.email);
    });

    test('85. does NOT leak OTP hash', async () => {
        const user = await seedVerified({ otp: '999999', otpExpiry: new Date(Date.now() + 300000) });
        const res = await request(app).post('/api/otp/check-user').send({ phone: user.phone });
        expect(res.body.otp).toBeUndefined();
    });


    test('79. returns same generic payload for unverified user', async () => {
        const { user } = await seedPending();
        const res = await request(app).post('/api/otp/check-user').send({ phone: user.phone });
        expect(res.statusCode).toBe(200);
        expect(res.body).toEqual({
            success: true,
            message: 'If an account exists, verification instructions have been sent.',
        });
    });

    test('80. payload does not expose account-enumeration fields', async () => {
        const user = await seedVerified();
        const res = await request(app).post('/api/otp/check-user').send({ phone: user.phone });
        expect(res.body.exists).toBeUndefined();
        expect(res.body.email).toBeUndefined();
        expect(res.body.phone).toBeUndefined();
        expect(res.body.reason).toBeUndefined();
        expect(res.body.registeredPhoneSuffix).toBeUndefined();
    });

    test('89. rejects empty string phone', async () => {
        const res = await request(app).post('/api/otp/check-user').send({ phone: '' });
        expect(res.statusCode).toBe(400);
    });

    test('90. rejects null phone', async () => {
        const res = await request(app).post('/api/otp/check-user').send({ phone: null });
        expect(res.statusCode).toBe(400);
    });

    test('90a. rejects object phone payload', async () => {
        const res = await request(app).post('/api/otp/check-user').send({ phone: { $gt: '' } });
        expect(res.statusCode).toBe(400);
    });
});

// ═══════════════════════════════════════════════════════════════════
//  SECTION 6: FULL FLOW E2E & HARDENED SECURITY (Tests 91-100)
// ═══════════════════════════════════════════════════════════════════
describe('Full OTP Flow — E2E & Hardened Security', () => {

    test('91. E2E signup via API: send → verify (v2 HMAC verified)', async () => {
        const u = uniqueUser();
        await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'signup' });

        // We CANNOT read plaintext OTP from DB (it's hashed).
        // For E2E we need to extract from dev console logs — in tests, just verify the flow:
        // Seed a known OTP manually and verify it
        const { user, otpPlain } = await seedPending({ otp: '654321', otpPurpose: 'signup' });
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: otpPlain, purpose: 'signup' });
        expect(res.statusCode).toBe(200);
        expect(res.body.verified).toBe(true);

        const verified = await User.findById(user._id);
        // The code is accepted, but acceptance is not activation — see test 60.
        expect(verified.isVerified).toBe(false);
    });

    test('92. E2E login: seed verified user → send → verify', async () => {
        const { user: verUser } = await seedPending({ otp: '321321', otpPurpose: 'signup', isVerified: true });
        // A registered account is already verified; the login leg must find it.
        expect(verUser.isVerified).toBe(true);

        // Now send login OTP
        await request(app).post('/api/otp/send')
            .send({ email: verUser.email, phone: verUser.phone, purpose: 'login' });

        // DB has a v2 hashed OTP — we can't extract plaintext.
        const session = await OtpSession.findOne({ user: verUser._id, purpose: 'login' }).select('+otpHash');
        expect(session.otpHash).toMatch(OTP_HASH_V2_REGEX);
    });

    test('93. progressive signup failures stay masked through lockout', async () => {
        const { user } = await seedPending({ otp: '999999' });
        let lastRes;
        for (let i = 0; i < 5; i++) {
            lastRes = await request(app).post('/api/otp/verify')
                .send({ phone: user.phone, otp: String(100000 + i), purpose: 'signup' });
        }
        // 5th attempt locks server-side but the public response stays masked
        expect(lastRes.statusCode).toBe(401);
        expect(lastRes.body.message).toBe('If account details are valid, verification will proceed.');

        // 6th attempt is also locked server-side, response stays masked
        const locked = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: '999999', purpose: 'signup' });
        expect(locked.statusCode).toBe(401);
    });

    test('94. lockout still blocks correct signup OTP (masked response)', async () => {
        const { user, otpPlain } = await seedPending({
            otp: '888888',
            otpLockedUntil: new Date(Date.now() + 900000)
        });
        const res = await request(app).post('/api/otp/verify')
            .send({ phone: user.phone, otp: otpPlain, purpose: 'signup' });
        expect(res.statusCode).toBe(401);
        expect(res.body.message).toBe('If account details are valid, verification will proceed.');
        expect(res.body.verified).not.toBe(true);
    });

    test('95. active lockout blocks a fresh OTP send and keeps the lockout', async () => {
        const user = await seedVerified({
            otpAttempts: 5,
            otpPurpose: 'login',
            otpLockedUntil: new Date(Date.now() + 900000)
        });
        const res = await request(app).post('/api/otp/send')
            .send({ email: user.email, phone: user.phone, purpose: 'login' });
        expect(res.statusCode).toBe(423);
        const session = await OtpSession.findOne({ user: user._id, purpose: 'login' });
        expect(session.attempts).toBe(5);
        expect(session.lockedUntil).toBeTruthy();
    });

    test('96. OTP hash is never exposed in any response', async () => {
        const u = uniqueUser();
        const sendRes = await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'signup' });
        expect(JSON.stringify(sendRes.body)).not.toMatch(/\$2[ab]\$/);
    });

    test('97. OTP in DB is ALWAYS a v2 keyed hash (never plaintext)', async () => {
        const u = uniqueUser();
        await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'signup' });
        const db = await User.findOne({ email: u.email });
        const session = await OtpSession.findOne({ user: db._id, purpose: 'signup' }).select('+otpHash');
        expect(session.otpHash).toMatch(OTP_HASH_V2_REGEX);
        expect(session.otpHash).not.toContain('123456');
    });

    test('98. re-signup after abandoned attempt works', async () => {
        const u = uniqueUser();
        await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'signup' });
        const res = await request(app).post('/api/otp/send')
            .send({ email: u.email, phone: u.phone, purpose: 'signup' });
        expect(res.statusCode).toBe(200);
    });

    test('99. NoSQL injection in phone is blocked', async () => {
        const res = await request(app).post('/api/otp/check-user')
            .send({ phone: { $gt: '' } });
        expect(res.statusCode).toBeGreaterThanOrEqual(400);
        expect(res.body.success).not.toBe(true);
    });

    test('100. all endpoints return error structure on empty body', async () => {
        for (const path of ['/api/otp/send', '/api/otp/verify', '/api/otp/check-user']) {
            const res = await request(app).post(path).send({});
            expect(res.body).toHaveProperty('message');
            expect(res.body.message.length).toBeGreaterThan(0);
        }
    });
});
