const User = require('../models/User');
const PaymentIntent = require('../models/PaymentIntent');
const PaymentEvent = require('../models/PaymentEvent');
const { PAYMENT_STATUSES } = require('../services/payments/constants');

// The concurrent-delivery assertions race two webhook inserts against the
// eventId unique index; sync it before the suite and give hooks headroom on
// loaded CI runners.
beforeAll(async () => {
    await PaymentEvent.syncIndexes();
}, 30000);

jest.setTimeout(30000);

const mockVerifyWebhookSignature = jest.fn();
const mockParseWebhook = jest.fn();

jest.mock('../services/payments/providerFactory', () => ({
    getPaymentProvider: jest.fn(async () => ({
        name: 'razorpay',
        verifyWebhookSignature: mockVerifyWebhookSignature,
        parseWebhook: mockParseWebhook,
    })),
}));

const logger = require('../utils/logger');
const { processRazorpayWebhook } = require('../services/payments/paymentService');
const bundleService = require('../services/bundleService');

const makeUser = async (overrides = {}) => User.create({
    name: 'Webhook Dup User',
    email: `webhook-dup-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`,
    phone: `+91${Math.floor(1000000000 + Math.random() * 9000000000)}`,
    isVerified: true,
    ...overrides,
});

const makeIntent = async ({ userId, status = PAYMENT_STATUSES.AUTHORIZED } = {}) => PaymentIntent.create({
    intentId: `pi_${Math.random().toString(36).slice(2, 10)}`,
    user: userId,
    provider: 'razorpay',
    providerOrderId: `order_${Math.random().toString(36).slice(2, 10)}`,
    amount: 1999,
    currency: 'INR',
    method: 'CARD',
    status,
    expiresAt: new Date(Date.now() + 30 * 60 * 1000),
    metadata: {},
    riskSnapshot: { score: 0, decision: 'allow', factors: [], mode: 'shadow' },
    challenge: { required: false, status: 'none', verifiedAt: null },
});

describe('webhook duplicate delivery resilience', () => {
    beforeEach(() => {
        jest.spyOn(logger, 'warn').mockImplementation(() => {});
        jest.spyOn(logger, 'error').mockImplementation(() => {});
        mockVerifyWebhookSignature.mockReset().mockReturnValue(true);
        mockParseWebhook.mockReset();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('concurrent deliveries of the same event process exactly once and resolve retryably', async () => {
        const user = await makeUser();
        const intent = await makeIntent({ userId: user._id });

        const eventPayload = {
            id: `evt_dup_race_${Date.now()}`,
            event: 'payment.captured',
            payload: {
                payment: {
                    entity: {
                        id: 'pay_dup_race_1',
                        order_id: intent.providerOrderId,
                        status: 'captured',
                        amount: 1999,
                    },
                },
            },
        };
        mockParseWebhook.mockReturnValue(eventPayload);
        const rawBody = JSON.stringify(eventPayload);

        const [first, second] = await Promise.allSettled([
            processRazorpayWebhook({ signature: 'sig', rawBody }),
            processRazorpayWebhook({ signature: 'sig', rawBody }),
        ]);

        // The winning delivery processes. The losing delivery either sees a
        // live claim (retryable 503 busy) or the already-processed event
        // (deduped); either way it never gets an E11000 500 or double-applies.
        const fulfilled = [first, second]
            .filter((result) => result.status === 'fulfilled')
            .map((result) => result.value);
        const rejected = [first, second].filter((result) => result.status === 'rejected');

        expect(fulfilled.filter((result) => result.deduped === false)).toHaveLength(1);
        expect(fulfilled.filter((result) => result.deduped === true).length + rejected.length).toBe(1);
        if (rejected.length === 1) {
            expect(rejected[0].reason).toMatchObject({
                statusCode: 503,
                message: expect.stringMatching(/already being processed/i),
            });
        }

        const events = await PaymentEvent.find({ eventId: eventPayload.id }).lean();
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
            processingState: 'processed',
            leaseToken: '',
        });

        const refreshedIntent = await PaymentIntent.findById(intent._id).lean();
        expect(refreshedIntent.status).toBe(PAYMENT_STATUSES.CAPTURED);

        const retried = await processRazorpayWebhook({ signature: 'sig', rawBody });
        expect(retried).toMatchObject({ received: true, deduped: true });
        await expect(PaymentEvent.countDocuments({ eventId: eventPayload.id })).resolves.toBe(1);
    });

    test('live claim lease rejects duplicate delivery as busy and expired lease is taken over', async () => {
        const user = await makeUser();
        const intent = await makeIntent({ userId: user._id });

        const eventPayload = {
            id: `evt_dup_lease_${Date.now()}`,
            event: 'payment.captured',
            payload: {
                payment: {
                    entity: {
                        id: 'pay_dup_lease_1',
                        order_id: intent.providerOrderId,
                        status: 'captured',
                        amount: 1999,
                    },
                },
            },
        };
        mockParseWebhook.mockReturnValue(eventPayload);
        const rawBody = JSON.stringify(eventPayload);

        await PaymentEvent.create({
            eventId: eventPayload.id,
            intentId: intent.intentId,
            source: 'webhook',
            type: 'payment.captured',
            processingState: 'received',
            payloadHash: 'hash_live_claim',
            payload: eventPayload,
            receivedAt: new Date(),
            claimedAt: new Date(),
            leaseToken: 'live-claim-lease',
            leaseExpiresAt: new Date(Date.now() + 60 * 1000),
            processingAttempts: 1,
        });

        await expect(processRazorpayWebhook({ signature: 'sig', rawBody })).rejects.toMatchObject({
            statusCode: 503,
            message: expect.stringMatching(/already being processed/i),
        });
        await expect(PaymentIntent.findById(intent._id).lean()).resolves.toMatchObject({
            status: PAYMENT_STATUSES.AUTHORIZED,
        });
        await expect(PaymentEvent.findOne({ eventId: eventPayload.id }).lean()).resolves.toMatchObject({
            processingState: 'received',
            leaseToken: 'live-claim-lease',
        });

        await PaymentEvent.updateOne(
            { eventId: eventPayload.id },
            { $set: { leaseExpiresAt: new Date(Date.now() - 1000) } }
        );

        const processed = await processRazorpayWebhook({ signature: 'sig', rawBody });
        expect(processed).toMatchObject({
            received: true,
            deduped: false,
            intentId: intent.intentId,
        });
        await expect(PaymentIntent.findById(intent._id).lean()).resolves.toMatchObject({
            status: PAYMENT_STATUSES.CAPTURED,
        });
        const event = await PaymentEvent.findOne({ eventId: eventPayload.id }).lean();
        expect(event).toMatchObject({
            processingState: 'processed',
            leaseToken: '',
            processingAttempts: 2,
        });
    });

    test('failed processing releases the claim so provider retry can complete', async () => {
        const user = await makeUser();
        const intent = await makeIntent({ userId: user._id });

        const eventPayload = {
            id: `evt_dup_failure_${Date.now()}`,
            event: 'payment.captured',
            payload: {
                payment: {
                    entity: {
                        id: 'pay_dup_failure_1',
                        order_id: intent.providerOrderId,
                        status: 'captured',
                        amount: 1999,
                    },
                },
            },
        };
        mockParseWebhook.mockReturnValue(eventPayload);
        const rawBody = JSON.stringify(eventPayload);

        const finalizeSpy = jest.spyOn(PaymentEvent, 'updateOne').mockImplementationOnce(() => {
            throw new Error('simulated webhook finalize failure');
        });
        await expect(processRazorpayWebhook({ signature: 'sig', rawBody }))
            .rejects.toThrow('simulated webhook finalize failure');
        finalizeSpy.mockRestore();

        await expect(PaymentEvent.countDocuments({ eventId: eventPayload.id })).resolves.toBe(0);

        const retried = await processRazorpayWebhook({ signature: 'sig', rawBody });
        expect(retried).toMatchObject({
            received: true,
            deduped: false,
            intentId: intent.intentId,
        });
        await expect(PaymentIntent.findById(intent._id).lean()).resolves.toMatchObject({
            status: PAYMENT_STATUSES.CAPTURED,
        });
        const event = await PaymentEvent.findOne({ eventId: eventPayload.id }).lean();
        expect(event).toMatchObject({
            processingState: 'processed',
            leaseToken: '',
        });
    });
});

describe('bundleService regex safety', () => {
    afterEach(() => {
        jest.restoreAllMocks();
    });

    test('user-typed themes with regex metacharacters do not throw', async () => {
        for (const hostileTheme of ['winter [jacket', '*+? deals', 'back\\slash']) {
            await expect(bundleService.generateSmartBundle(hostileTheme, 5000)).resolves.toBeTruthy();
        }
    });
});
