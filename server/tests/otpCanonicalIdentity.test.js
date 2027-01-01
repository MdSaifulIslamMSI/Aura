const request = require('supertest');
const bcrypt = require('bcryptjs');
const app = require('../index');
const User = require('../models/User');
const OtpSession = require('../models/OtpSession');
const { seedOtpSession } = require('./helpers/otpTestHelpers');

describe('OTP canonical identity enforcement', () => {
    test('login send rejects tail-overlap phone mismatch when canonical identity differs', async () => {
        await User.create({
            name: 'Tail Overlap',
            email: 'tail.overlap@example.com',
            phone: '+14155551234',
            isVerified: true,
        });

        const res = await request(app)
            .post('/api/otp/send')
            .send({
                email: 'tail.overlap@example.com',
                phone: '4155551234',
                purpose: 'login',
            });

        expect(res.statusCode).toBe(200);
        expect(res.body.message).toBe('If the account details are valid, we will continue with verification steps.');
    });

    test('verify attempts update only the canonical identity session', async () => {
        const nowPlusFive = new Date(Date.now() + 5 * 60 * 1000);

        const userA = await User.create({
            name: 'User A',
            email: 'canon.a@example.com',
            phone: '+14155551234',
            isVerified: true,
        });

        const userB = await User.create({
            name: 'User B',
            email: 'canon.b@example.com',
            phone: '+914155551234',
            isVerified: true,
        });

        await seedOtpSession({
            user: userA,
            purpose: 'signup',
            otp: '123456',
            expiresAt: nowPlusFive,
            identityKey: '+14155551234',
        });
        await seedOtpSession({
            user: userB,
            purpose: 'signup',
            otp: '123456',
            expiresAt: nowPlusFive,
            identityKey: '+914155551234',
        });

        const res = await request(app)
            .post('/api/otp/verify')
            .send({ phone: '4155551234', otp: '000000', purpose: 'signup' });

        expect(res.statusCode).toBe(401);

        const sessionA = await OtpSession.findOne({ user: userA._id, purpose: 'signup' });
        const sessionB = await OtpSession.findOne({ user: userB._id, purpose: 'signup' });

        expect(sessionA.attempts).toBe(0);
        expect(sessionB.attempts).toBe(1);
    });

    test('verify rejects a legacy session without identityKey/contextId and does not migrate it', async () => {
        const user = await User.create({
            name: 'Legacy Session',
            email: 'legacy.session@example.com',
            phone: '+14155550000',
            isVerified: false,
        });

        const legacyId = new (require('mongoose').Types.ObjectId)();
        await OtpSession.collection.insertOne({
            _id: legacyId,
            user: user._id,
            purpose: 'signup',
            otpHash: await bcrypt.hash('654321', 8),
            expiresAt: new Date(Date.now() + 5 * 60 * 1000),
            attempts: 0,
            lockedUntil: null,
            lastSentAt: new Date(),
            requestMeta: {},
            createdAt: new Date(),
            updatedAt: new Date(),
        });

        const res = await request(app)
            .post('/api/otp/verify')
            .send({ phone: '+14155550000', otp: '654321', purpose: 'signup' });

        expect(res.statusCode).toBe(401);
        expect(res.body.message).toBe('If account details are valid, verification will proceed.');

        expect(await OtpSession.countDocuments({ identityKey: '+14155550000', purpose: 'signup' })).toBe(0);
        const legacy = await OtpSession.collection.findOne({ _id: legacyId });
        expect(legacy).not.toBeNull();
        expect(legacy.contextId).toBeUndefined();
    }, 15000);
});
