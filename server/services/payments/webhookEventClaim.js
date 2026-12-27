const PaymentEvent = require('../../models/PaymentEvent');
const { makeEventId } = require('./helpers');

const parseBoundedLeaseMs = (value, fallback) => {
    const parsed = Number.parseInt(String(value ?? ''), 10);
    if (!Number.isFinite(parsed) || parsed < 5000) return fallback;
    return Math.min(parsed, 15 * 60 * 1000);
};

const WEBHOOK_CLAIM_LEASE_MS = parseBoundedLeaseMs(
    process.env.PAYMENT_WEBHOOK_CLAIM_LEASE_MS,
    2 * 60 * 1000
);

const isDuplicateEventKeyError = (error) => (
    error?.code === 11000
    || (Array.isArray(error?.writeErrors) && error.writeErrors.some((entry) => entry?.code === 11000))
);

const getLeaseExpiryMs = (event, leaseMs) => {
    if (event?.leaseExpiresAt) {
        const parsed = new Date(event.leaseExpiresAt).getTime();
        if (Number.isFinite(parsed)) return parsed;
    }
    const claimedAt = new Date(event?.claimedAt || event?.receivedAt || event?.createdAt || 0).getTime();
    return (Number.isFinite(claimedAt) ? claimedAt : 0) + leaseMs;
};

const isReplayableTerminalEvent = (event) => {
    const replaySuppressed = event?.processingState === 'suppressed'
        || event?.payload?.processingMeta?.suppressed === true;
    const replayCancellationCompensation = event?.payload?.processingMeta?.reason === 'order_cancelled';
    return { replaySuppressed, replayCancellationCompensation };
};

const buildStaleLeaseFilter = (event, now, leaseMs) => {
    const filter = {
        _id: event._id,
        processingState: event.processingState,
    };
    if (event.processingState === 'received') {
        if (event.leaseToken) {
            filter.leaseToken = event.leaseToken;
        } else {
            filter.$or = [
                { leaseToken: { $exists: false } },
                { leaseToken: null },
                { leaseToken: '' },
            ];
        }
        // Guard against a legacy received row that is still inside the fallback window.
        if (getLeaseExpiryMs(event, leaseMs) > now.getTime()) {
            return null;
        }
    }
    return filter;
};

// Claim-before-effect: insert a unique lease-bearing row with
// processingState 'received' before any payment/order mutation. A duplicate
// delivery either loses the insert and sees a live lease (retryable busy), a
// terminal row (deduped), or takes over an expired/replayable claim atomically.
const claimWebhookEvent = async ({
    eventId,
    intentId,
    type,
    payloadHash,
    payload,
    leaseMs = WEBHOOK_CLAIM_LEASE_MS,
}) => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
        const now = new Date();
        const leaseToken = makeEventId('whclaim');
        const leaseExpiresAt = new Date(now.getTime() + leaseMs);
        try {
            const created = await PaymentEvent.create({
                eventId,
                intentId,
                source: 'webhook',
                type,
                processingState: 'received',
                payloadHash,
                payload,
                receivedAt: now,
                claimedAt: now,
                leaseToken,
                leaseExpiresAt,
                processingAttempts: 1,
            });
            return {
                status: 'claimed',
                event: created,
                leaseToken,
                replay: false,
            };
        } catch (error) {
            if (!isDuplicateEventKeyError(error)) throw error;
        }

        const existing = await PaymentEvent.findOne({ eventId });
        if (!existing) continue;

        const { replaySuppressed, replayCancellationCompensation } = isReplayableTerminalEvent(existing);
        const replayable = replaySuppressed || replayCancellationCompensation;
        const isInFlight = existing.processingState === 'received';

        if (isInFlight) {
            if (getLeaseExpiryMs(existing, leaseMs) > now.getTime()) {
                return { status: 'busy', event: existing };
            }
        } else if (!replayable) {
            return { status: 'deduped', event: existing };
        }

        const takeoverFilter = buildStaleLeaseFilter(existing, now, leaseMs);
        if (!takeoverFilter) {
            return { status: 'busy', event: existing };
        }

        const taken = await PaymentEvent.findOneAndUpdate(
            takeoverFilter,
            {
                $set: {
                    processingState: 'received',
                    leaseToken,
                    leaseExpiresAt,
                    claimedAt: now,
                    receivedAt: now,
                    payloadHash,
                    payload,
                },
                $inc: { processingAttempts: 1 },
            },
            { returnDocument: 'after' }
        );
        if (taken) {
            return {
                status: 'claimed',
                event: taken,
                leaseToken,
                replay: replayable && !isInFlight,
                previous: replayable && !isInFlight
                    ? {
                        processingState: existing.processingState,
                        payload: existing.payload,
                        payloadHash: existing.payloadHash,
                        claimedAt: existing.claimedAt || null,
                        receivedAt: existing.receivedAt,
                    }
                    : null,
            };
        }
    }

    return { status: 'busy', event: null };
};

const finalizeWebhookClaim = async ({
    event,
    leaseToken,
    processingState,
    payload,
    payloadHash,
    session = null,
}) => {
    const update = {
        $set: {
            processingState,
            payload,
            payloadHash,
            leaseToken: '',
            leaseExpiresAt: null,
        },
    };
    const query = PaymentEvent.updateOne(
        { _id: event._id, processingState: 'received', leaseToken },
        update
    );
    const result = session ? await query.session(session) : await query;
    return result?.modifiedCount === 1;
};

const releaseWebhookClaim = async ({ event, leaseToken, restore = null }) => {
    if (!event?._id || !leaseToken) return false;
    if (restore) {
        const result = await PaymentEvent.updateOne(
            {
                _id: event._id,
                processingState: 'received',
                leaseToken,
            },
            {
                $set: {
                    processingState: restore.processingState,
                    payload: restore.payload,
                    payloadHash: restore.payloadHash,
                    claimedAt: restore.claimedAt || null,
                    receivedAt: restore.receivedAt || event.receivedAt,
                    leaseToken: '',
                    leaseExpiresAt: null,
                },
            }
        );
        return result?.modifiedCount === 1;
    }
    const result = await PaymentEvent.deleteOne({
        _id: event._id,
        processingState: 'received',
        leaseToken,
    });
    return result?.deletedCount === 1;
};

module.exports = {
    WEBHOOK_CLAIM_LEASE_MS,
    claimWebhookEvent,
    finalizeWebhookClaim,
    releaseWebhookClaim,
};
