const crypto = require('crypto');
const mongoose = require('mongoose');
const User = require('../models/User');
const Order = require('../models/Order');
const PaymentIntent = require('../models/PaymentIntent');
const PaymentEvent = require('../models/PaymentEvent');
const PaymentMethod = require('../models/PaymentMethod');
const PaymentOutboxTask = require('../models/PaymentOutboxTask');
const {
    validatePaymentIntentForOrder,
    scheduleCaptureTask,
    linkIntentToOrder,
    releaseIntentOrderClaim,
    confirmPaymentIntent,
    createRefundForIntent,
} = require('../services/payments/paymentService');
const { PAYMENT_STATUSES } = require('../services/payments/constants');
const { runInMongoTransaction } = require('../services/payments/mongoTransaction');
const logger = require('../utils/logger');

const makeUser = async (overrides = {}) => User.create({
    name: 'Test User',
    email: `user-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`,
    phone: `+91${Math.floor(1000000000 + Math.random() * 9000000000)}`,
    isVerified: true,
    ...overrides,
});

const makeIntent = async ({
    userId,
    intentId = `pi_${Math.random().toString(36).slice(2, 10)}`,
    amount = 1999,
    settlementAmount = amount,
    method = 'UPI',
    status = PAYMENT_STATUSES.AUTHORIZED,
    expiresAt = new Date(Date.now() + 30 * 60 * 1000),
    order = null,
    orderClaim = { state: 'none', key: '', lockedAt: null },
} = {}) => PaymentIntent.create({
    intentId,
    user: userId,
    provider: 'razorpay',
    providerOrderId: `order_${Math.random().toString(36).slice(2, 10)}`,
    amount,
    currency: 'INR',
    settlementAmount,
    settlementCurrency: 'INR',
    method,
    status,
    expiresAt,
    order,
    orderClaim,
    riskSnapshot: {
        score: 0,
        decision: 'allow',
        factors: [],
        mode: 'shadow',
    },
    challenge: {
        required: false,
        status: 'none',
        verifiedAt: null,
    },
    metadata: {},
});

const signRazorpayPayment = ({ orderId, paymentId, secret }) => crypto
    .createHmac('sha256', secret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

const makeOrder = async ({
    userId,
    productId = new mongoose.Types.ObjectId(),
    totalPrice = 1999,
    settlementAmount = totalPrice,
    settlementCurrency = 'INR',
    presentmentTotalPrice = totalPrice,
    presentmentCurrency = 'INR',
    paymentIntentId = '',
    paymentState = PAYMENT_STATUSES.CAPTURED,
    refundSummary = {
        totalRefunded: 0,
        settlementCurrency: 'INR',
        presentmentCurrency: 'INR',
        presentmentTotalRefunded: 0,
        fullyRefunded: false,
        refunds: [],
    },
} = {}) => Order.create({
    user: userId,
    orderItems: [{
        title: 'Test Product',
        quantity: 1,
        image: 'https://example.com/product.jpg',
        price: totalPrice,
        product: productId,
    }],
    shippingAddress: {
        address: '221B Baker Street',
        city: 'London',
        postalCode: '10001',
        country: 'India',
    },
    paymentMethod: 'CARD',
    itemsPrice: totalPrice,
    taxPrice: 0,
    shippingPrice: 0,
    totalPrice,
    settlementAmount,
    settlementCurrency,
    presentmentTotalPrice,
    presentmentCurrency,
    paymentIntentId,
    paymentState,
    isPaid: true,
    paidAt: new Date(),
    refundSummary,
});

describe('Payment Order Integrity', () => {
    test('digital checkout requires paymentIntentId for live payment rails', async () => {
        await expect(validatePaymentIntentForOrder({
            userId: new mongoose.Types.ObjectId(),
            paymentIntentId: '',
            paymentMethod: 'UPI',
            totalPrice: 499,
        })).rejects.toMatchObject({
            statusCode: 400,
            message: expect.stringMatching(/paymentintentid is required/i),
        });
    });

    test('validatePaymentIntentForOrder treats NETBANKING as a first-class digital rail', async () => {
        await expect(validatePaymentIntentForOrder({
            userId: new mongoose.Types.ObjectId(),
            paymentIntentId: '',
            paymentMethod: 'NETBANKING',
            totalPrice: 899,
        })).rejects.toMatchObject({
            statusCode: 400,
            message: expect.stringMatching(/paymentintentid is required/i),
        });

        const user = await makeUser();
        const intent = await makeIntent({
            userId: user._id,
            amount: 1899,
            method: 'NETBANKING',
            status: PAYMENT_STATUSES.AUTHORIZED,
        });

        await expect(validatePaymentIntentForOrder({
            userId: user._id,
            paymentIntentId: intent.intentId,
            paymentMethod: 'NETBANKING',
            totalPrice: 1899,
        })).resolves.toMatchObject({
            paymentIntent: expect.objectContaining({ intentId: intent.intentId, method: 'NETBANKING' }),
            isPaid: false,
            paymentState: PAYMENT_STATUSES.AUTHORIZED,
        });
    });

    test('validatePaymentIntentForOrder remains backward compatible with legacy same-currency intents', async () => {
        const user = await makeUser();
        const intent = await makeIntent({
            userId: user._id,
            amount: 2199,
            method: 'CARD',
            status: PAYMENT_STATUSES.AUTHORIZED,
        });

        await expect(validatePaymentIntentForOrder({
            userId: user._id,
            paymentIntentId: intent.intentId,
            paymentMethod: 'CARD',
            baseAmount: 2199,
            baseCurrency: 'INR',
            displayAmount: 2199,
            displayCurrency: 'INR',
            totalPrice: 2199,
        })).resolves.toMatchObject({
            paymentIntent: expect.objectContaining({ intentId: intent.intentId }),
            paymentState: PAYMENT_STATUSES.AUTHORIZED,
        });
    });

    test('validatePaymentIntentForOrder rejects foreign-user, expired, amount mismatch, method mismatch, and unauthorized intents', async () => {
        const owner = await makeUser();
        const attacker = await makeUser();

        const goodIntent = await makeIntent({ userId: owner._id, amount: 2499, method: 'CARD' });
        await expect(validatePaymentIntentForOrder({
            userId: attacker._id,
            paymentIntentId: goodIntent.intentId,
            paymentMethod: 'CARD',
            totalPrice: 2499,
        })).rejects.toMatchObject({
            statusCode: 404,
            message: expect.stringMatching(/not found/i),
        });

        const expiredIntent = await makeIntent({
            userId: owner._id,
            amount: 2499,
            method: 'CARD',
            expiresAt: new Date(Date.now() - 60 * 1000),
        });
        await expect(validatePaymentIntentForOrder({
            userId: owner._id,
            paymentIntentId: expiredIntent.intentId,
            paymentMethod: 'CARD',
            totalPrice: 2499,
        })).rejects.toMatchObject({
            statusCode: 409,
            message: expect.stringMatching(/expired/i),
        });

        await expect(validatePaymentIntentForOrder({
            userId: owner._id,
            paymentIntentId: goodIntent.intentId,
            paymentMethod: 'CARD',
            totalPrice: 2800,
        })).rejects.toMatchObject({
            statusCode: 409,
            message: expect.stringMatching(/tolerance|amount mismatch/i),
        });

        await expect(validatePaymentIntentForOrder({
            userId: owner._id,
            paymentIntentId: goodIntent.intentId,
            paymentMethod: 'UPI',
            totalPrice: 2499,
        })).rejects.toMatchObject({
            statusCode: 409,
            message: expect.stringMatching(/method mismatch/i),
        });

        const pendingIntent = await makeIntent({
            userId: owner._id,
            amount: 2499,
            method: 'CARD',
            status: PAYMENT_STATUSES.CREATED,
        });
        await expect(validatePaymentIntentForOrder({
            userId: owner._id,
            paymentIntentId: pendingIntent.intentId,
            paymentMethod: 'CARD',
            totalPrice: 2499,
        })).rejects.toMatchObject({
            statusCode: 400,
            message: expect.stringMatching(/not authorized/i),
        });
    });

    test('claimForOrder locks an authorized intent exactly once per claim key and linkIntentToOrder consumes the lock', async () => {
        const user = await makeUser();
        const intent = await makeIntent({
            userId: user._id,
            amount: 1399,
            method: 'UPI',
            status: PAYMENT_STATUSES.AUTHORIZED,
        });

        const firstClaim = await validatePaymentIntentForOrder({
            userId: user._id,
            paymentIntentId: intent.intentId,
            paymentMethod: 'UPI',
            totalPrice: 1399,
            claimForOrder: true,
            claimKey: 'claim-alpha',
        });

        expect(firstClaim.claimKey).toBe('claim-alpha');
        expect(firstClaim.paymentIntent.orderClaim.state).toBe('locked');
        expect(firstClaim.paymentIntent.orderClaim.key).toBe('claim-alpha');

        const idempotentClaim = await validatePaymentIntentForOrder({
            userId: user._id,
            paymentIntentId: intent.intentId,
            paymentMethod: 'UPI',
            totalPrice: 1399,
            claimForOrder: true,
            claimKey: 'claim-alpha',
        });

        expect(idempotentClaim.paymentIntent.orderClaim.key).toBe('claim-alpha');

        await expect(validatePaymentIntentForOrder({
            userId: user._id,
            paymentIntentId: intent.intentId,
            paymentMethod: 'UPI',
            totalPrice: 1399,
            claimForOrder: true,
            claimKey: 'claim-beta',
        })).rejects.toMatchObject({
            statusCode: 409,
            message: expect.stringMatching(/already being used/i),
        });

        const orderId = new mongoose.Types.ObjectId();
        const linked = await linkIntentToOrder({
            intentId: intent.intentId,
            orderId,
            claimKey: 'claim-alpha',
        });

        expect(String(linked.order)).toBe(String(orderId));
        expect(linked.orderClaim.state).toBe('consumed');
        expect(linked.orderClaim.key).toBe('claim-alpha');
    });

    test('stale claim locks can be reclaimed and explicit claim release reopens the intent safely', async () => {
        const user = await makeUser();
        const staleIntent = await makeIntent({
            userId: user._id,
            amount: 1499,
            method: 'CARD',
            orderClaim: {
                state: 'locked',
                key: 'claim-stale',
                lockedAt: new Date(Date.now() - 10 * 60 * 1000),
            },
        });

        const reclaimed = await validatePaymentIntentForOrder({
            userId: user._id,
            paymentIntentId: staleIntent.intentId,
            paymentMethod: 'CARD',
            totalPrice: 1499,
            claimForOrder: true,
            claimKey: 'claim-fresh',
        });

        expect(reclaimed.paymentIntent.orderClaim.state).toBe('locked');
        expect(reclaimed.paymentIntent.orderClaim.key).toBe('claim-fresh');

        const wrongLink = await linkIntentToOrder({
            intentId: staleIntent.intentId,
            orderId: new mongoose.Types.ObjectId(),
            claimKey: 'claim-wrong',
        });
        expect(wrongLink).toBeNull();

        const freshIntent = await makeIntent({
            userId: user._id,
            amount: 1599,
            method: 'CARD',
            orderClaim: {
                state: 'locked',
                key: 'claim-release',
                lockedAt: new Date(),
            },
        });

        const released = await releaseIntentOrderClaim({
            intentId: freshIntent.intentId,
            claimKey: 'claim-release',
        });
        expect(released.orderClaim.state).toBe('none');
        expect(released.orderClaim.key).toBe('');

        await expect(validatePaymentIntentForOrder({
            userId: user._id,
            paymentIntentId: freshIntent.intentId,
            paymentMethod: 'CARD',
            totalPrice: 1599,
            claimForOrder: true,
            claimKey: 'claim-retry',
        })).resolves.toMatchObject({
            paymentIntent: expect.objectContaining({
                intentId: freshIntent.intentId,
                orderClaim: expect.objectContaining({
                    state: 'locked',
                    key: 'claim-retry',
                }),
            }),
        });
    });

    test('scheduleCaptureTask creates one durable pending capture task for authorized intents and is idempotent', async () => {
        const user = await makeUser();
        const intent = await makeIntent({
            userId: user._id,
            amount: 3299,
            method: 'CARD',
            status: PAYMENT_STATUSES.AUTHORIZED,
        });

        const firstTask = await scheduleCaptureTask({ intentId: intent.intentId });
        expect(firstTask).toBeTruthy();
        expect(firstTask.taskType).toBe('capture');
        expect(firstTask.status).toBe('pending');

        const secondTask = await scheduleCaptureTask({ intentId: intent.intentId });
        expect(String(secondTask._id)).toBe(String(firstTask._id));

        const persistedTasks = await PaymentOutboxTask.find({
            taskType: 'capture',
            intentId: intent.intentId,
        });
        expect(persistedTasks).toHaveLength(1);
        expect(persistedTasks[0].status).toBe('pending');
    });

    test('scheduleCaptureTask rejects missing and non-authorized intents and skips already-captured intents', async () => {
        await expect(scheduleCaptureTask({ intentId: 'pi_missing' })).rejects.toMatchObject({
            statusCode: 404,
            message: expect.stringMatching(/not found/i),
        });

        const user = await makeUser();
        const createdIntent = await makeIntent({
            userId: user._id,
            status: PAYMENT_STATUSES.CREATED,
        });
        await expect(scheduleCaptureTask({ intentId: createdIntent.intentId })).rejects.toMatchObject({
            statusCode: 409,
            message: expect.stringMatching(/authorized state/i),
        });

        const capturedIntent = await makeIntent({
            userId: user._id,
            status: PAYMENT_STATUSES.CAPTURED,
        });
        await expect(scheduleCaptureTask({ intentId: capturedIntent.intentId })).resolves.toBeNull();
    });

    test('createRefundForIntent rejects unauthorized refunds and persists partial then full refund state', async () => {
        const owner = await makeUser();
        const outsider = await makeUser();
        const order = await makeOrder({
            userId: owner._id,
            totalPrice: 3000,
        });
        const intent = await makeIntent({
            userId: owner._id,
            amount: 3000,
            method: 'CARD',
            status: PAYMENT_STATUSES.CAPTURED,
            order: order._id,
        });
        intent.providerPaymentId = 'pay_live_123';
        await intent.save();

        await Order.updateOne(
            { _id: order._id },
            { $set: { paymentIntentId: intent.intentId } }
        );

        await expect(createRefundForIntent({
            actorUserId: outsider._id,
            isAdmin: false,
            intentId: intent.intentId,
            amount: 500,
            reason: 'unauthorized_attempt',
        })).rejects.toMatchObject({
            statusCode: 403,
            message: expect.stringMatching(/not authorized/i),
        });

        const originalFetch = global.fetch;
        process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_key';
        process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'rzp_test_secret';
        // Distinct refund ids per call: a real provider never returns the id
        // of an earlier refund for a new refund request, and the service now
        // rejects a provider response that replays an already-recorded id.
        let providerRefundSequence = 0;
        global.fetch = jest.fn().mockImplementation(async () => {
            providerRefundSequence += 1;
            return {
                ok: true,
                json: async () => ({
                    id: `rfnd_live_123_${providerRefundSequence}`,
                    amount: 100000,
                    currency: 'INR',
                    status: 'processed',
                }),
            };
        });

        const firstRefund = await createRefundForIntent({
            actorUserId: owner._id,
            isAdmin: false,
            intentId: intent.intentId,
            amount: 1000,
            reason: 'customer_partial_refund',
        });

        expect(firstRefund.amount).toBe(1000);

        const afterPartialOrder = await Order.findById(order._id).lean();
        const afterPartialIntent = await PaymentIntent.findOne({ intentId: intent.intentId }).lean();
        expect(afterPartialOrder.refundSummary.totalRefunded).toBe(1000);
        expect(afterPartialOrder.refundSummary.fullyRefunded).toBe(false);
        expect(afterPartialOrder.paymentState).toBe(PAYMENT_STATUSES.PARTIALLY_REFUNDED);
        expect(afterPartialIntent.status).toBe(PAYMENT_STATUSES.PARTIALLY_REFUNDED);

        const secondRefund = await createRefundForIntent({
            actorUserId: owner._id,
            isAdmin: false,
            intentId: intent.intentId,
            amount: 2000,
            reason: 'customer_full_refund',
        });

        expect(secondRefund.amount).toBe(2000);

        const afterFullOrder = await Order.findById(order._id).lean();
        const afterFullIntent = await PaymentIntent.findOne({ intentId: intent.intentId }).lean();
        const refundEvents = await PaymentEvent.find({
            intentId: intent.intentId,
            type: 'refund.created',
        }).lean();

        expect(afterFullOrder.refundSummary.totalRefunded).toBe(3000);
        expect(afterFullOrder.refundSummary.fullyRefunded).toBe(true);
        expect(afterFullOrder.paymentState).toBe(PAYMENT_STATUSES.REFUNDED);
        expect(afterFullIntent.status).toBe(PAYMENT_STATUSES.REFUNDED);
        expect(afterFullOrder.refundSummary.refunds).toHaveLength(2);
        expect(refundEvents).toHaveLength(2);

        global.fetch = originalFetch;
    });

    test('createRefundForIntent rejects buyer refunds once an order ships or is delivered', async () => {
        const owner = await makeUser();
        const order = await makeOrder({
            userId: owner._id,
            totalPrice: 3000,
        });
        const intent = await makeIntent({
            userId: owner._id,
            amount: 3000,
            method: 'CARD',
            status: PAYMENT_STATUSES.CAPTURED,
            order: order._id,
        });
        intent.providerPaymentId = 'pay_lifecycle_gate_123';
        await intent.save();
        await Order.updateOne({ _id: order._id }, { $set: { paymentIntentId: intent.intentId, orderStatus: 'shipped' } });

        const originalFetch = global.fetch;
        process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_key';
        process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'rzp_test_secret';
        global.fetch = jest.fn();

        try {
            await expect(createRefundForIntent({
                actorUserId: owner._id,
                isAdmin: false,
                intentId: intent.intentId,
                reason: 'shipped_self_refund',
                requestId: 'refund-shipped-buyer',
            })).rejects.toMatchObject({
                statusCode: 403,
                message: expect.stringMatching(/admin-reviewed refunds/i),
            });
            expect(global.fetch).not.toHaveBeenCalled();

            await Order.updateOne({ _id: order._id }, { $set: { orderStatus: 'delivered', isDelivered: true } });
            await expect(createRefundForIntent({
                actorUserId: owner._id,
                isAdmin: false,
                intentId: intent.intentId,
                reason: 'delivered_self_refund',
                requestId: 'refund-delivered-buyer',
            })).rejects.toMatchObject({
                statusCode: 403,
                message: expect.stringMatching(/admin-reviewed refunds/i),
            });

            const refreshedOrder = await Order.findById(order._id).lean();
            expect(refreshedOrder.refundSummary?.totalRefunded || 0).toBe(0);
            expect(global.fetch).not.toHaveBeenCalled();

            // An administrator may still refund a delivered order.
            global.fetch = jest.fn().mockResolvedValue({
                ok: true,
                json: async () => ({
                    id: 'rfnd_lifecycle_admin',
                    amount: 300000,
                    currency: 'INR',
                    status: 'processed',
                }),
            });
            const adminRefund = await createRefundForIntent({
                actorUserId: owner._id,
                isAdmin: true,
                intentId: intent.intentId,
                reason: 'admin_reviewed_refund',
                requestId: 'refund-delivered-admin',
            });
            expect(adminRefund.amount).toBe(3000);
        } finally {
            global.fetch = originalFetch;
        }
    });

    test('createRefundForIntent rejects a double refund replay after the balance is exhausted', async () => {
        const owner = await makeUser();
        const order = await makeOrder({
            userId: owner._id,
            totalPrice: 3000,
        });
        const intent = await makeIntent({
            userId: owner._id,
            amount: 3000,
            method: 'CARD',
            status: PAYMENT_STATUSES.CAPTURED,
            order: order._id,
        });
        intent.providerPaymentId = 'pay_replay_refund_123';
        await intent.save();

        await Order.updateOne(
            { _id: order._id },
            { $set: { paymentIntentId: intent.intentId } }
        );

        const originalFetch = global.fetch;
        process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_key';
        process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'rzp_test_secret';
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                id: 'rfnd_replay_first',
                amount: 300000,
                currency: 'INR',
                status: 'processed',
            }),
        });

        try {
            await expect(createRefundForIntent({
                actorUserId: owner._id,
                isAdmin: false,
                intentId: intent.intentId,
                amount: 3000,
                reason: 'customer_full_refund',
            })).resolves.toMatchObject({
                amount: 3000,
                intentId: intent.intentId,
            });

            await expect(createRefundForIntent({
                actorUserId: owner._id,
                isAdmin: false,
                intentId: intent.intentId,
                amount: 1,
                reason: 'duplicate_refund_replay',
            })).rejects.toMatchObject({
                statusCode: 400,
                message: expect.stringMatching(/no refundable amount/i),
            });

            const refreshedOrder = await Order.findById(order._id).lean();
            const refundEvents = await PaymentEvent.find({
                intentId: intent.intentId,
                type: 'refund.created',
            }).lean();
            expect(refreshedOrder.refundSummary.totalRefunded).toBe(3000);
            expect(refreshedOrder.refundSummary.refunds).toHaveLength(1);
            expect(refundEvents).toHaveLength(1);
            expect(global.fetch).toHaveBeenCalledTimes(1);
        } finally {
            global.fetch = originalFetch;
        }
    });

    test('two concurrent full refunds only allow one provider mutation', async () => {
        const owner = await makeUser();
        const order = await makeOrder({
            userId: owner._id,
            totalPrice: 3000,
        });
        const intent = await makeIntent({
            userId: owner._id,
            amount: 3000,
            method: 'CARD',
            status: PAYMENT_STATUSES.CAPTURED,
            order: order._id,
        });
        intent.providerPaymentId = 'pay_concurrent_refund_123';
        await intent.save();

        await Order.updateOne(
            { _id: order._id },
            { $set: { paymentIntentId: intent.intentId } }
        );

        const originalFetch = global.fetch;
        let releaseProvider;
        const providerGate = new Promise((resolve) => {
            releaseProvider = resolve;
        });
        process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_key';
        process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'rzp_test_secret';
        global.fetch = jest.fn().mockImplementation(async () => {
            await providerGate;
            return {
                ok: true,
                json: async () => ({
                    id: 'rfnd_concurrent_only_once',
                    amount: 300000,
                    currency: 'INR',
                    status: 'processed',
                }),
            };
        });
        const waitForProviderAttempt = async (firstRefundPromise) => {
            for (let attempt = 0; attempt < 250; attempt += 1) {
                if (global.fetch.mock.calls.length > 0) return;
                const settled = await Promise.race([
                    firstRefundPromise.then(
                        () => ({ status: 'fulfilled' }),
                        (error) => ({ status: 'rejected', error })
                    ),
                    new Promise((resolve) => setTimeout(() => resolve(null), 10)),
                ]);
                if (settled?.status === 'rejected') throw settled.error;
                if (settled?.status === 'fulfilled') {
                    throw new Error('First refund completed before provider attempt');
                }
            }
            throw new Error('Timed out waiting for first refund provider attempt');
        };
        const waitForRefundSettlement = (refundPromise) => Promise.race([
            refundPromise.then(
                (value) => ({ status: 'fulfilled', value }),
                (error) => ({ status: 'rejected', reason: error })
            ),
            new Promise((resolve) => setTimeout(() => resolve({ status: 'pending' }), 1000)),
        ]);

        try {
            const firstRefund = createRefundForIntent({
                actorUserId: owner._id,
                isAdmin: false,
                intentId: intent.intentId,
                amount: 3000,
                reason: 'customer_full_refund',
            });
            await waitForProviderAttempt(firstRefund);
            const secondRefund = createRefundForIntent({
                actorUserId: owner._id,
                isAdmin: false,
                intentId: intent.intentId,
                amount: 3000,
                reason: 'concurrent_duplicate_refund',
            });

            const secondResult = await waitForRefundSettlement(secondRefund);
            if (secondResult.status === 'pending') {
                releaseProvider();
                await Promise.allSettled([firstRefund, secondRefund]);
                throw new Error('Second concurrent refund reached provider instead of failing on the in-progress lock');
            }
            expect(secondResult).toMatchObject({
                status: 'rejected',
                reason: expect.objectContaining({
                    statusCode: 409,
                    message: expect.stringMatching(/refund.*already in progress/i),
                }),
            });

            releaseProvider();
            const results = [
                { status: 'fulfilled', value: await firstRefund },
                secondResult,
            ];
            const fulfilled = results.filter((result) => result.status === 'fulfilled');
            const rejected = results.filter((result) => result.status === 'rejected');

            expect(fulfilled).toHaveLength(1);
            expect(rejected).toHaveLength(1);
            expect(rejected[0].reason).toMatchObject({
                statusCode: 409,
                message: expect.stringMatching(/refund.*already in progress/i),
            });

            const refreshedOrder = await Order.findById(order._id).lean();
            const refundEvents = await PaymentEvent.find({
                intentId: intent.intentId,
                type: 'refund.created',
            }).lean();
            expect(refreshedOrder.refundSummary.totalRefunded).toBe(3000);
            expect(refreshedOrder.refundSummary.refunds).toHaveLength(1);
            expect(refundEvents).toHaveLength(1);
            expect(global.fetch).toHaveBeenCalledTimes(1);
        } finally {
            releaseProvider();
            global.fetch = originalFetch;
        }
    });

    test('confirmPaymentIntent rejects a cancelled linked order before provider verification', async () => {
        const owner = await makeUser();
        const order = await makeOrder({
            userId: owner._id,
            totalPrice: 1999,
            paymentState: PAYMENT_STATUSES.AUTHORIZED,
        });
        await Order.updateOne(
            { _id: order._id },
            {
                $set: {
                    orderStatus: 'cancelled',
                    cancelledAt: new Date('2026-06-14T00:00:00.000Z'),
                    cancelReason: 'Customer cancelled before confirmation',
                    isPaid: false,
                },
            }
        );
        const intent = await makeIntent({
            userId: owner._id,
            amount: 1999,
            method: 'CARD',
            status: PAYMENT_STATUSES.CREATED,
            order: order._id,
        });
        await Order.updateOne(
            { _id: order._id },
            { $set: { paymentIntentId: intent.intentId } }
        );

        const beforeOrder = await Order.findById(order._id).lean();
        const beforeIntent = await PaymentIntent.findOne({ intentId: intent.intentId }).lean();
        const beforeEvents = await PaymentEvent.countDocuments({ intentId: intent.intentId });
        const originalFetch = global.fetch;
        process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_key';
        process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'rzp_test_secret';
        const providerPaymentId = 'pay_cancelled_order_confirm';
        const providerSignature = signRazorpayPayment({
            orderId: intent.providerOrderId,
            paymentId: providerPaymentId,
            secret: process.env.RAZORPAY_KEY_SECRET,
        });
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                id: providerPaymentId,
                amount: 199900,
                currency: 'INR',
                status: 'captured',
                method: 'card',
                card: { network: 'Visa', last4: '4242' },
                card_id: 'card_cancelled_order_confirm',
            }),
        });

        try {
            await expect(confirmPaymentIntent({
                userId: owner._id,
                intentId: intent.intentId,
                providerPaymentId,
                providerOrderId: intent.providerOrderId,
                providerSignature,
            })).rejects.toMatchObject({
                statusCode: 409,
                message: expect.stringMatching(/cancelled order/i),
            });

            const afterOrder = await Order.findById(order._id).lean();
            const afterIntent = await PaymentIntent.findOne({ intentId: intent.intentId }).lean();
            expect(JSON.parse(JSON.stringify(afterOrder))).toEqual(JSON.parse(JSON.stringify(beforeOrder)));
            expect(JSON.parse(JSON.stringify(afterIntent))).toEqual(JSON.parse(JSON.stringify(beforeIntent)));
            await expect(PaymentEvent.countDocuments({ intentId: intent.intentId })).resolves.toBe(beforeEvents);
            expect(global.fetch).not.toHaveBeenCalled();
        } finally {
            global.fetch = originalFetch;
        }
    });

    test('confirmPaymentIntent persists intent, saved method, and deterministic event', async () => {
        const owner = await makeUser();
        const intent = await makeIntent({
            userId: owner._id,
            amount: 1999,
            method: 'CARD',
            status: PAYMENT_STATUSES.CREATED,
        });
        const originalFetch = global.fetch;
        process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_key';
        process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'rzp_test_secret';
        const providerPaymentId = 'pay_confirm_atomic_1';
        const providerMethodId = 'card_confirm_atomic_1';
        const providerSignature = signRazorpayPayment({
            orderId: intent.providerOrderId,
            paymentId: providerPaymentId,
            secret: process.env.RAZORPAY_KEY_SECRET,
        });
        global.fetch = jest.fn().mockResolvedValue({
            ok: true,
            json: async () => ({
                id: providerPaymentId,
                amount: 199900,
                currency: 'INR',
                status: 'captured',
                method: 'card',
                card: { network: 'Visa', last4: '4242' },
                card_id: providerMethodId,
            }),
        });

        try {
            const result = await confirmPaymentIntent({
                userId: owner._id,
                intentId: intent.intentId,
                providerPaymentId,
                providerOrderId: intent.providerOrderId,
                providerSignature,
            });

            expect(result).toMatchObject({
                intentId: intent.intentId,
                status: PAYMENT_STATUSES.CAPTURED,
                providerMethod: expect.objectContaining({
                    providerMethodId,
                    last4: '4242',
                }),
            });

            const persistedIntent = await PaymentIntent.findOne({ intentId: intent.intentId }).lean();
            expect(persistedIntent).toMatchObject({
                status: PAYMENT_STATUSES.CAPTURED,
                providerPaymentId,
                providerMethodId,
                attemptCount: 1,
            });

            const events = await PaymentEvent.find({
                intentId: intent.intentId,
                type: 'intent.confirmed',
            }).lean();
            expect(events).toHaveLength(1);
            expect(events[0]).toMatchObject({
                eventId: `intent.confirmed:${intent.intentId}`,
                processingState: 'processed',
                payload: expect.objectContaining({
                    providerPaymentId,
                    status: PAYMENT_STATUSES.CAPTURED,
                }),
            });

            const savedMethod = await PaymentMethod.findOne({
                user: owner._id,
                providerMethodId,
            }).lean();
            expect(savedMethod).toMatchObject({
                status: 'active',
                type: 'card',
                last4: '4242',
            });
            expect(global.fetch).toHaveBeenCalledTimes(1);
        } finally {
            global.fetch = originalFetch;
        }
    });

    test('concurrent confirmations converge on one deterministic event and one saved method', async () => {
        const owner = await makeUser();
        const intent = await makeIntent({
            userId: owner._id,
            amount: 1999,
            method: 'CARD',
            status: PAYMENT_STATUSES.CREATED,
        });
        const originalFetch = global.fetch;
        process.env.RAZORPAY_KEY_ID = process.env.RAZORPAY_KEY_ID || 'rzp_test_key';
        process.env.RAZORPAY_KEY_SECRET = process.env.RAZORPAY_KEY_SECRET || 'rzp_test_secret';
        const providerPaymentId = 'pay_confirm_concurrent_1';
        const providerMethodId = 'card_confirm_concurrent_1';
        const providerSignature = signRazorpayPayment({
            orderId: intent.providerOrderId,
            paymentId: providerPaymentId,
            secret: process.env.RAZORPAY_KEY_SECRET,
        });
        global.fetch = jest.fn().mockImplementation(async () => ({
            ok: true,
            json: async () => ({
                id: providerPaymentId,
                amount: 199900,
                currency: 'INR',
                status: 'captured',
                method: 'card',
                card: { network: 'Visa', last4: '4242' },
                card_id: providerMethodId,
            }),
        }));

        try {
            const results = await Promise.all([
                confirmPaymentIntent({
                    userId: owner._id,
                    intentId: intent.intentId,
                    providerPaymentId,
                    providerOrderId: intent.providerOrderId,
                    providerSignature,
                }),
                confirmPaymentIntent({
                    userId: owner._id,
                    intentId: intent.intentId,
                    providerPaymentId,
                    providerOrderId: intent.providerOrderId,
                    providerSignature,
                }),
            ]);

            expect(results).toHaveLength(2);
            results.forEach((result) => {
                expect(result).toMatchObject({
                    intentId: intent.intentId,
                    status: PAYMENT_STATUSES.CAPTURED,
                });
            });

            await expect(PaymentEvent.countDocuments({
                eventId: `intent.confirmed:${intent.intentId}`,
            })).resolves.toBe(1);
            await expect(PaymentMethod.countDocuments({
                user: owner._id,
                providerMethodId,
            })).resolves.toBe(1);
            const persistedIntent = await PaymentIntent.findOne({ intentId: intent.intentId }).lean();
            expect(persistedIntent).toMatchObject({
                status: PAYMENT_STATUSES.CAPTURED,
                providerPaymentId,
                attemptCount: 1,
            });
        } finally {
            global.fetch = originalFetch;
        }
    });

    test('runInMongoTransaction fails closed when transactions are required', async () => {
        const previousRequire = process.env.TEST_REQUIRE_TRANSACTION_MONGO;
        process.env.TEST_REQUIRE_TRANSACTION_MONGO = 'true';
        const unsupported = new Error('Transaction numbers are only allowed on a replica set member or mongos');
        const session = {
            withTransaction: jest.fn(async () => { throw unsupported; }),
            endSession: jest.fn(async () => {}),
        };
        const startSpy = jest.spyOn(mongoose, 'startSession').mockResolvedValueOnce(session);
        try {
            await expect(runInMongoTransaction(async () => 'not-run', { label: 'test.fail_closed' }))
                .rejects.toThrow(/Transaction numbers are only allowed/);
            expect(session.endSession).toHaveBeenCalledTimes(1);
        } finally {
            startSpy.mockRestore();
            if (previousRequire === undefined) {
                delete process.env.TEST_REQUIRE_TRANSACTION_MONGO;
            } else {
                process.env.TEST_REQUIRE_TRANSACTION_MONGO = previousRequire;
            }
        }
    });

    test('runInMongoTransaction falls back to serialized execution outside production', async () => {
        const previousRequire = process.env.TEST_REQUIRE_TRANSACTION_MONGO;
        delete process.env.TEST_REQUIRE_TRANSACTION_MONGO;
        const unsupported = new Error('Transaction numbers are only allowed on a replica set member or mongos');
        const session = {
            withTransaction: jest.fn(async () => { throw unsupported; }),
            endSession: jest.fn(async () => {}),
        };
        const startSpy = jest.spyOn(mongoose, 'startSession').mockResolvedValueOnce(session);
        const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
        try {
            let receivedSession = 'unset';
            const result = await runInMongoTransaction(async (fallbackSession) => {
                receivedSession = fallbackSession;
                return 'fallback-result';
            }, { label: 'test.fallback' });
            expect(result).toBe('fallback-result');
            expect(receivedSession).toBeNull();
            expect(session.endSession).toHaveBeenCalledTimes(1);
            expect(warnSpy).toHaveBeenCalledWith(
                'payment.transactions_unavailable',
                expect.objectContaining({ label: 'test.fallback', fallback: 'serialized_single_process' })
            );
        } finally {
            startSpy.mockRestore();
            warnSpy.mockRestore();
            if (previousRequire !== undefined) {
                process.env.TEST_REQUIRE_TRANSACTION_MONGO = previousRequire;
            }
        }
    });
});
