const mongoose = require('mongoose');
const Order = require('../models/Order');
const User = require('../models/User');
const PaymentIntent = require('../models/PaymentIntent');
const PaymentOutboxTask = require('../models/PaymentOutboxTask');
const { PAYMENT_STATUSES } = require('../services/payments/constants');
const {
    scheduleRefundTask,
    updateOrderCommandRefundEntry,
    getPaymentOutboxStats,
} = require('../services/payments/outboxState');
const {
    claimOutboxTask,
    assertOutboxLeaseHeld,
    finalizeOutboxTask,
} = require('../services/payments/outboxLease');

const makeUser = async (overrides = {}) => User.create({
    name: 'Outbox User',
    email: `outbox-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.com`,
    phone: `+91${Math.floor(1000000000 + Math.random() * 9000000000)}`,
    isVerified: true,
    ...overrides,
});

const makeIntent = async ({ userId, intentId = `pi_${Math.random().toString(36).slice(2, 10)}` } = {}) => PaymentIntent.create({
    intentId,
    user: userId,
    provider: 'simulated',
    providerOrderId: `sim_order_${Math.random().toString(36).slice(2, 10)}`,
    amount: 1999,
    currency: 'INR',
    method: 'CARD',
    status: PAYMENT_STATUSES.AUTHORIZED,
    expiresAt: new Date(Date.now() + 30 * 60 * 1000),
    metadata: {},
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
});

const makeOrder = async ({ userId } = {}) => Order.create({
    user: userId,
    orderItems: [{
        title: 'Outbox Product',
        quantity: 1,
        image: 'https://example.com/product.jpg',
        price: 1999,
        product: new mongoose.Types.ObjectId(),
    }],
    shippingAddress: {
        address: '221B Baker Street',
        city: 'London',
        postalCode: '10001',
        country: 'India',
    },
    paymentMethod: 'CARD',
    itemsPrice: 1999,
    taxPrice: 0,
    shippingPrice: 0,
    totalPrice: 1999,
    paymentState: PAYMENT_STATUSES.AUTHORIZED,
    commandCenter: {
        refunds: [{
            requestId: 'refund_req_1',
            status: 'pending',
            amount: 499,
            reason: 'damage',
            message: '',
            refundId: '',
            createdAt: new Date('2026-03-06T00:00:00.000Z'),
            updatedAt: null,
            processedAt: null,
        }],
        lastUpdatedAt: new Date('2026-03-06T00:00:00.000Z'),
    },
});

describe('Payment outbox state helpers', () => {
    beforeAll(async () => {
        await PaymentOutboxTask.syncIndexes();
    });

    test('scheduleRefundTask is idempotent per requestId and intentId', async () => {
        const user = await makeUser();
        const intent = await makeIntent({ userId: user._id });
        const order = await makeOrder({ userId: user._id });

        const firstTask = await scheduleRefundTask({
            intentId: intent.intentId,
            amount: 499,
            reason: 'damage',
            orderId: order._id,
            requestId: 'refund_req_1',
            actorUserId: user._id,
        });

        const secondTask = await scheduleRefundTask({
            intentId: intent.intentId,
            amount: 499,
            reason: 'damage',
            orderId: order._id,
            requestId: 'refund_req_1',
            actorUserId: user._id,
        });

        expect(String(secondTask._id)).toBe(String(firstTask._id));

        const persistedTasks = await PaymentOutboxTask.find({
            taskType: 'refund',
            intentId: intent.intentId,
        });
        expect(persistedTasks).toHaveLength(1);
        expect(persistedTasks[0].payload.requestId).toBe('refund_req_1');
    });

    test('concurrent refund scheduling creates one deterministic task', async () => {
        const user = await makeUser();
        const intent = await makeIntent({ userId: user._id });
        const order = await makeOrder({ userId: user._id });

        const [firstTask, secondTask] = await Promise.all([
            scheduleRefundTask({
                intentId: intent.intentId,
                amount: 499,
                reason: 'damage',
                orderId: order._id,
                requestId: 'refund_req_concurrent',
                actorUserId: user._id,
            }),
            scheduleRefundTask({
                intentId: intent.intentId,
                amount: 499,
                reason: 'damage',
                orderId: order._id,
                requestId: 'refund_req_concurrent',
                actorUserId: user._id,
            }),
        ]);

        expect(String(firstTask._id)).toBe(String(secondTask._id));
        await expect(PaymentOutboxTask.find({
            taskType: 'refund',
            intentId: intent.intentId,
            'payload.requestId': 'refund_req_concurrent',
        })).resolves.toHaveLength(1);
    });

    test('updateOrderCommandRefundEntry updates command center refund status and metadata', async () => {
        const user = await makeUser();
        const order = await makeOrder({ userId: user._id });
        const processedAt = new Date('2026-03-06T01:00:00.000Z');

        await updateOrderCommandRefundEntry({
            orderId: order._id,
            requestId: 'refund_req_1',
            status: 'processed',
            message: 'Refund completed',
            refundId: 'rfnd_123',
            processedAt,
        });

        const refreshed = await Order.findById(order._id).lean();
        expect(refreshed.commandCenter.refunds[0]).toMatchObject({
            requestId: 'refund_req_1',
            status: 'processed',
            message: 'Refund completed',
            refundId: 'rfnd_123',
        });
        expect(new Date(refreshed.commandCenter.refunds[0].processedAt).toISOString()).toBe(processedAt.toISOString());
    });

    test('getPaymentOutboxStats summarizes pending processing and failed tasks by type', async () => {
        const user = await makeUser();
        const intent = await makeIntent({ userId: user._id });
        const order = await makeOrder({ userId: user._id });

        await PaymentOutboxTask.create([
            {
                taskType: 'capture',
                intentId: intent.intentId,
                payload: {},
                status: 'pending',
                retryCount: 0,
                nextRunAt: new Date(),
            },
            {
                taskType: 'refund',
                intentId: `${intent.intentId}_refund`,
                payload: { orderId: String(order._id), requestId: 'refund_req_2' },
                status: 'failed',
                retryCount: 2,
                nextRunAt: new Date(),
            },
        ]);

        const stats = await getPaymentOutboxStats();
        expect(stats).toMatchObject({
            status: 'ok',
            pending: expect.any(Number),
            processing: expect.any(Number),
            failed: expect.any(Number),
        });
        expect(stats.taskTypes.capture.pending).toBeGreaterThanOrEqual(1);
        expect(stats.taskTypes.refund.failed).toBeGreaterThanOrEqual(1);
    });

    test('expired processing lease is taken over atomically and stale finalization is fenced', async () => {
        const user = await makeUser();
        const intent = await makeIntent({ userId: user._id });
        const order = await makeOrder({ userId: user._id });
        const staleTask = await PaymentOutboxTask.create({
            taskType: 'refund',
            intentId: intent.intentId,
            payload: {
                orderId: String(order._id),
                requestId: 'refund_req_1',
                amount: 499,
                reason: 'damage',
            },
            status: 'processing',
            lockedAt: new Date(Date.now() - 10 * 60 * 1000),
            lockedBy: 'stale-worker',
            leaseToken: 'stale-lease-token',
            leaseExpiresAt: new Date(Date.now() - 60 * 1000),
            retryCount: 0,
            nextRunAt: new Date(Date.now() - 60 * 1000),
        });

        const claimed = await claimOutboxTask({ workerId: 'fresh-worker' });
        expect(String(claimed._id)).toBe(String(staleTask._id));
        expect(claimed.lockedBy).toBe('fresh-worker');
        expect(claimed.leaseToken).toBeTruthy();
        expect(claimed.leaseToken).not.toBe('stale-lease-token');
        expect(new Date(claimed.leaseExpiresAt).getTime()).toBeGreaterThan(Date.now());

        await expect(finalizeOutboxTask({
            taskId: staleTask._id,
            leaseToken: 'stale-lease-token',
            update: { status: 'done', lastError: '' },
        })).resolves.toBe(false);
        await expect(assertOutboxLeaseHeld({
            taskId: staleTask._id,
            leaseToken: 'stale-lease-token',
        })).resolves.toBe(false);
        await expect(assertOutboxLeaseHeld({
            taskId: staleTask._id,
            leaseToken: claimed.leaseToken,
        })).resolves.toBe(true);
        await expect(PaymentOutboxTask.findById(staleTask._id).lean()).resolves.toMatchObject({
            status: 'processing',
            lockedBy: 'fresh-worker',
            leaseToken: claimed.leaseToken,
        });

        await expect(finalizeOutboxTask({
            taskId: staleTask._id,
            leaseToken: claimed.leaseToken,
            update: { status: 'done', lastError: '' },
        })).resolves.toBe(true);
        await expect(PaymentOutboxTask.findById(staleTask._id).lean()).resolves.toMatchObject({
            status: 'done',
            lockedAt: null,
            lockedBy: null,
            leaseToken: null,
            leaseExpiresAt: null,
        });
    });

    test('runOutboxCycle reclaims an expired processing task and completes it', async () => {
        const { runOutboxCycle } = require('../services/payments/paymentService');
        const user = await makeUser();
        const intent = await makeIntent({ userId: user._id });
        const order = await makeOrder({ userId: user._id });
        await Order.updateOne(
            { _id: order._id, 'commandCenter.refunds.requestId': 'refund_req_1' },
            { $set: { 'commandCenter.refunds.$.status': 'processed' } }
        );
        const task = await PaymentOutboxTask.create({
            taskType: 'refund',
            intentId: intent.intentId,
            payload: {
                orderId: String(order._id),
                requestId: 'refund_req_1',
                amount: 499,
                reason: 'damage',
            },
            status: 'processing',
            lockedAt: new Date(Date.now() - 10 * 60 * 1000),
            lockedBy: 'crashed-worker',
            leaseToken: 'crashed-lease',
            leaseExpiresAt: new Date(Date.now() - 60 * 1000),
            retryCount: 0,
            nextRunAt: new Date(Date.now() - 60 * 1000),
        });

        await runOutboxCycle();

        await expect(PaymentOutboxTask.findById(task._id).lean()).resolves.toMatchObject({
            status: 'done',
            lastError: '',
            lockedAt: null,
            lockedBy: null,
            leaseToken: null,
            leaseExpiresAt: null,
        });
    });
});
