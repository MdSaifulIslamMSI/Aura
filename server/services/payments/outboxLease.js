const crypto = require('crypto');
const PaymentOutboxTask = require('../../models/PaymentOutboxTask');

const parseBoundedLeaseMs = (value, fallback) => {
    const parsed = Number.parseInt(String(value ?? ''), 10);
    if (!Number.isFinite(parsed) || parsed < 10000) return fallback;
    return Math.min(parsed, 30 * 60 * 1000);
};

const OUTBOX_LEASE_MS = parseBoundedLeaseMs(
    process.env.PAYMENT_OUTBOX_LEASE_MS,
    5 * 60 * 1000
);

const makeLeaseToken = () => `outbox_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;

// Atomic claim with lease-expiry takeover: pending tasks due now and
// processing tasks whose lease expired (or legacy rows without lockedAt) are
// claimable. Every takeover rotates leaseToken so a stale worker's later
// finalization write matches zero documents.
const claimOutboxTask = async ({
    workerId,
    now = new Date(),
    leaseMs = OUTBOX_LEASE_MS,
}) => {
    const leaseToken = makeLeaseToken();
    const leaseExpiryCutoff = new Date(now.getTime() - leaseMs);
    const leaseExpiresAt = new Date(now.getTime() + leaseMs);
    return PaymentOutboxTask.findOneAndUpdate(
        {
            $or: [
                { status: 'pending', nextRunAt: { $lte: now } },
                { status: 'processing', leaseExpiresAt: { $lte: now } },
                { status: 'processing', leaseExpiresAt: null, lockedAt: { $lte: leaseExpiryCutoff } },
                { status: 'processing', lockedAt: null },
            ],
        },
        {
            $set: {
                status: 'processing',
                lockedAt: now,
                lockedBy: workerId,
                leaseToken,
                leaseExpiresAt,
            },
        },
        { returnDocument: 'after', sort: { nextRunAt: 1 } }
    );
};

const assertOutboxLeaseHeld = async ({ taskId, leaseToken }) => {
    if (!taskId || !leaseToken) return false;
    const held = await PaymentOutboxTask.exists({
        _id: taskId,
        status: 'processing',
        leaseToken,
    });
    return Boolean(held);
};

const finalizeOutboxTask = async ({ taskId, leaseToken, update }) => {
    if (!taskId || !leaseToken) return false;
    const result = await PaymentOutboxTask.updateOne(
        { _id: taskId, status: 'processing', leaseToken },
        {
            $set: {
                ...update,
                lockedAt: null,
                lockedBy: null,
                leaseToken: null,
                leaseExpiresAt: null,
            },
        }
    );
    return result?.modifiedCount === 1;
};

module.exports = {
    OUTBOX_LEASE_MS,
    claimOutboxTask,
    assertOutboxLeaseHeld,
    finalizeOutboxTask,
};
