const mongoose = require('mongoose');
const logger = require('../../utils/logger');

const TRANSACTION_OPTIONS = {
    readConcern: { level: 'snapshot' },
    writeConcern: { w: 'majority' },
};

const isUnsupportedTransactionError = (error) => {
    const message = String(error?.message || '').toLowerCase();
    return (
        message.includes('transaction numbers are only allowed on a replica set member or mongos')
        || message.includes('transactions are not supported')
        || message.includes('does not support retryable writes')
    );
};

const mustRequireTransactions = () => (
    String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production'
    || String(process.env.TEST_REQUIRE_TRANSACTION_MONGO || '').trim().toLowerCase() === 'true'
);

// A standalone Mongo (local dev, CI regression mongod) cannot transact. Keep
// payment flows functional there by serializing the callback in-process, which
// preserves single-process race safety. Production and transaction-sensitive
// tests set mustRequireTransactions() and fail closed instead.
let fallbackTail = Promise.resolve();

const runSerializedFallback = async (task) => {
    const previous = fallbackTail;
    let release;
    fallbackTail = new Promise((resolve) => { release = resolve; });
    await previous;
    try {
        return await task(null);
    } finally {
        release();
    }
};

const runInMongoTransaction = async (task, { label = 'payment' } = {}) => {
    let session = null;
    try {
        session = await mongoose.startSession();
        let result;
        await session.withTransaction(async () => {
            result = await task(session);
        }, TRANSACTION_OPTIONS);
        return result;
    } catch (error) {
        if (!isUnsupportedTransactionError(error) || mustRequireTransactions()) {
            throw error;
        }
        logger.warn('payment.transactions_unavailable', {
            label,
            error: error?.message || 'unknown',
            fallback: 'serialized_single_process',
        });
    } finally {
        if (session) {
            try {
                await session.endSession();
            } catch {
                // Session cleanup must never mask the transaction outcome.
            }
        }
    }
    return runSerializedFallback(task);
};

module.exports = {
    runInMongoTransaction,
    isUnsupportedTransactionError,
    TRANSACTION_OPTIONS,
};
