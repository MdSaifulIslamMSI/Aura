const os = require('os');
const mongoose = require('mongoose');
const fs = require('fs/promises');
const { MongoMemoryServer, MongoMemoryReplSet } = require('mongodb-memory-server');
const { resolveVaultFile } = require('../services/authProfileVault');
const { loadLocalEnvFiles } = require('../config/runtimeConfig');

loadLocalEnvFiles();

// Disable origin verification and health ready token check by default for tests to prevent 403/401 blocks
delete process.env.AURA_CLOUDFRONT_ORIGIN_VERIFY_SECRET;
delete process.env.CLOUDFRONT_ORIGIN_VERIFY_SECRET;
delete process.env.HEALTH_READY_TOKEN;

process.env.ORDER_EMAIL_PROVIDER = 'null';
process.env.OTP_EMAIL_SEND_IN_TEST = 'false';
process.env.AI_MODEL_PROVIDER = 'disabled';
process.env.AI_MODEL_PROVIDER_FALLBACKS = '';

// Tests must never auto-select outbound providers from developer credentials.
for (const key of [
    'GMAIL_USER',
    'GMAIL_APP_PASSWORD',
    'RESEND_API_KEY',
]) {
    delete process.env[key];
}

// Ensure critical environment variables have safe defaults for testing
// especially when running in CI environments without a .env file.
process.env.OTP_FLOW_SECRET = process.env.OTP_FLOW_SECRET || 'test-otp-flow-secret-32-chars-long-min';
process.env.OTP_CHALLENGE_SECRET = process.env.OTP_CHALLENGE_SECRET || 'test-otp-challenge-secret-32-chars';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-key-aura-marketplace';
process.env.FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'test-project-dev';
process.env.OTP_EMAIL_FAIL_CLOSED = process.env.OTP_EMAIL_FAIL_CLOSED || 'false';
process.env.AUTH_REQUIRE_INTERNATIONAL_PHONE_FORMAT = 'false';
process.env.OTP_SMS_PROVIDER = 'mock';
process.env.OTP_SMS_ENABLED = process.env.OTP_SMS_ENABLED || 'true';
process.env.OTP_SMS_FAIL_CLOSED = process.env.OTP_SMS_FAIL_CLOSED || 'true';
process.env.OTP_SMS_SEND_IN_TEST = process.env.OTP_SMS_SEND_IN_TEST || 'true';

// Parallel-worker safety: scope the auth vault file per Jest worker so
// concurrent test files never clobber each other's vault state.
const TEST_JEST_WORKER_ID = process.env.JEST_WORKER_ID || '1';
process.env.AUTH_VAULT_FILE = `auth-vault.test.w${TEST_JEST_WORKER_ID}.json`;

const FALLBACK_TEST_URI = 'mongodb://127.0.0.1:27017/aura_test';

// mongodb >=7.8 resolves its default os adapter via dynamic import(), which
// Jest's CommonJS VM rejects unless --experimental-vm-modules is set. Supply
// the adapter explicitly so test connections send complete handshake metadata.
const MONGO_RUNTIME_ADAPTERS = { os };

const normalizeUri = (uri) => String(uri || '').trim().replace(/\/+$/, '');

// Parallel-worker safety: when multiple Jest workers share one MongoDB
// (TEST_MONGO_URI), give each worker its own database so afterEach cleanups
// in one worker cannot wipe another worker's data. In-memory Mongo URIs are
// per-file instances on random ports and are never passed through this.
const workerScopedMongoUri = (uri) => {
    try {
        const parsed = new URL(uri);
        if (!parsed.protocol.startsWith('mongodb')) {
            return uri;
        }
        const dbName = parsed.pathname.replace(/^\/+/, '');
        const scopedDb = dbName ? `${dbName}_w${TEST_JEST_WORKER_ID}` : `aura_test_w${TEST_JEST_WORKER_ID}`;
        parsed.pathname = `/${scopedDb}`;
        return parsed.toString();
    } catch {
        // Non-standard URI (e.g. multi-host seed list); leave unscoped rather than break connection.
        return uri;
    }
};

const TEST_MONGO_URI = process.env.TEST_MONGO_URI || FALLBACK_TEST_URI;

const parseBoolean = (value, fallback = false) => {
    if (value === undefined || value === null || value === '') return fallback;
    const normalized = String(value).trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
    return fallback;
};

let memoryServer = null;
let memoryReplicaSet = null;

const shouldPreferInMemoryMongo = () => {
    if (process.env.TEST_MONGO_URI) return false;
    return parseBoolean(process.env.TEST_USE_IN_MEMORY_MONGO, true);
};

const shouldFallbackToInMemoryMongo = () => parseBoolean(process.env.TEST_FALLBACK_TO_IN_MEMORY_MONGO, true);
const shouldRequireTransactionMongo = () => parseBoolean(process.env.TEST_REQUIRE_TRANSACTION_MONGO, false);
// Single source of truth: DB-less test files live in config/test-tiers.json
// (consumed also by scripts/run-test-tier.mjs).
const NO_DB_TEST_FILES = new Set(require('../../config/test-tiers.json').server.noDbFiles);

const shouldSkipDbSetup = () => {
    if (parseBoolean(process.env.TEST_SKIP_DB_SETUP, false)) {
        return true;
    }
    const testPath = expect.getState().testPath || '';
    return NO_DB_TEST_FILES.has(testPath.split(/[\\/]/).pop());
};

const isTransactionCapableUri = (uri) => {
    const normalized = normalizeUri(uri);
    if (!normalized) return false;
    return normalized.startsWith('mongodb+srv://')
        || /replicaSet=/i.test(normalized)
        || parseBoolean(process.env.TEST_MONGO_TRANSACTION_CAPABLE, false);
};

// Parallel Jest workers can collide on the random in-memory Mongo port
// ("Port already in use"). Retry a few times — each attempt binds a fresh
// port — before surfacing the error to the fallback path in beforeAll.
const isPortCollisionError = (error) => /already in use|EADDRINUSE/i.test(String(error?.message || ''));

// Workers also contend for the mongodb-memory-server binary download lock.
// mongodb-memory-server locks ~/.cache/mongodb-binaries/<version>.lock so only
// one process fetches the binary; a worker that arrives while another holds it
// can fail with "Cannot unlock file ... because it is not locked by this
// process". That is contention, not a broken install, so it is retryable for
// exactly the same reason a port collision is. Without this the whole shard
// goes red on infrastructure timing rather than on a real failure — observed on
// PR #654, where abuseShield and attackModeGuard failed this way and passed
// unchanged on rerun.
const isBinaryLockContentionError = (error) => {
    const message = String(error?.message || error || '');
    return /UnableToUnlockLockfileError|Cannot unlock file|mongodb-binaries.*\.lock/i.test(message);
};

// Backoff matters here: an immediate retry can re-collide with the process
// still holding the lock.
const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const isRetryableStartupError = (error) => isPortCollisionError(error) || isBinaryLockContentionError(error);

const startInMemoryMongo = async (attempts = 4) => {
    const startReplSet = async () => {
        memoryReplicaSet = await MongoMemoryReplSet.create({
            binary: { version: '7.0.11' },
            replSet: {
                count: 1,
                storageEngine: 'wiredTiger',
            },
            instanceOpts: [{ dbName: 'aura_test', launchTimeout: 30000 }],
        });
    };

    const startServer = async () => {
        memoryServer = await MongoMemoryServer.create({
            binary: { version: '7.0.11' },
            instance: { dbName: 'aura_test', launchTimeout: 30000 },
        });
    };

    if (shouldRequireTransactionMongo()) {
        if (!memoryReplicaSet) {
            for (let attempt = 1; ; attempt += 1) {
                try {
                    await startReplSet();
                    break;
                } catch (error) {
                    memoryReplicaSet = null;
                    if (!isRetryableStartupError(error) || attempt >= attempts) throw error;
                    await delay(attempt * 2000);
                }
            }
        }
        return memoryReplicaSet.getUri();
    }

    if (!memoryServer) {
        for (let attempt = 1; ; attempt += 1) {
            try {
                await startServer();
                break;
            } catch (error) {
                memoryServer = null;
                if (!isRetryableStartupError(error) || attempt >= attempts) throw error;
                await delay(attempt * 2000);
            }
        }
    }
    return memoryServer.getUri();
};

const dropLegacyUserOtpTtlIndex = async () => {
    try {
        const collection = mongoose.connection.collection('users');
        const indexes = await collection.indexes();
        const otpTtlIndex = indexes.find(
            (index) => index.key?.otpExpiry === 1 && Number(index.expireAfterSeconds) === 0
        );

        if (otpTtlIndex?.name) {
            await collection.dropIndex(otpTtlIndex.name);
        }
    } catch (error) {
        const message = String(error?.message || '').toLowerCase();
        const missingNamespace = message.includes('ns does not exist') || message.includes('namespace not found');
        if (!missingNamespace) {
            throw error;
        }
    }
};

const reconcileUserPhoneIndexes = async () => {
    try {
        const collection = mongoose.connection.collection('users');
        const indexes = await collection.indexes();
        const singleFieldPhoneIndexes = indexes.filter((index) => index.key?.phone === 1 && Object.keys(index.key || {}).length === 1);

        for (const index of singleFieldPhoneIndexes) {
            const isDesiredPartial = index.name === 'phone_1_partial_unique_nonempty';
            if (!isDesiredPartial) {
                await collection.dropIndex(index.name);
            }
        }

        const refreshedIndexes = await collection.indexes();
        const hasDesiredPartial = refreshedIndexes.some((index) => index.name === 'phone_1_partial_unique_nonempty');
        if (!hasDesiredPartial) {
            await collection.createIndex(
                { phone: 1 },
                {
                    name: 'phone_1_partial_unique_nonempty',
                    unique: true,
                    partialFilterExpression: {
                        $and: [
                            { phone: { $exists: true } },
                            { phone: { $type: 'string' } },
                            { phone: { $gt: '' } },
                        ],
                    },
                }
            );
        }
    } catch (error) {
        const message = String(error?.message || '').toLowerCase();
        const missingNamespace = message.includes('ns does not exist') || message.includes('namespace not found');
        if (!missingNamespace) {
            throw error;
        }
    }
};

beforeAll(async () => {
    if (shouldSkipDbSetup()) {
        return;
    }

    const primaryUri = process.env.MONGO_URI;
    if (process.env.TEST_MONGO_URI && primaryUri && normalizeUri(TEST_MONGO_URI) === normalizeUri(primaryUri)) {
        throw new Error('Unsafe test configuration: TEST_MONGO_URI resolves to primary MONGO_URI.');
    }

    let connectUri = TEST_MONGO_URI;
    let inMemoryStartError = null;
    if (shouldPreferInMemoryMongo()) {
        try {
            connectUri = await startInMemoryMongo();
        } catch (error) {
            inMemoryStartError = error;
            connectUri = TEST_MONGO_URI;
        }
    }

    if (mongoose.connection.readyState === 0) {
        if (connectUri === TEST_MONGO_URI) {
            connectUri = workerScopedMongoUri(connectUri);
        }
        try {
            await mongoose.connect(connectUri, {
                serverSelectionTimeoutMS: 5000,
                runtimeAdapters: MONGO_RUNTIME_ADAPTERS,
            });
        } catch (error) {
            if (!shouldFallbackToInMemoryMongo() || inMemoryStartError) {
                const rootCause = inMemoryStartError
                    ? `In-memory Mongo unavailable (${inMemoryStartError.message}); fallback DB connection failed (${connectUri}): ${error.message}`
                    : `Test DB connection failed (${connectUri}): ${error.message}`;
                throw new Error(`${rootCause}. Set TEST_MONGO_URI to a reachable test MongoDB, or fix mongodb-memory-server.`);
            }
            connectUri = await startInMemoryMongo();
            await mongoose.connect(connectUri, {
                serverSelectionTimeoutMS: 5000,
                runtimeAdapters: MONGO_RUNTIME_ADAPTERS,
            });
        }
    }

    if (shouldRequireTransactionMongo() && !memoryReplicaSet && !isTransactionCapableUri(connectUri)) {
        throw new Error(
            'Transaction-sensitive tests require a replica-set MongoDB. Set TEST_MONGO_URI to a transaction-capable instance, use mongodb+srv, or run with TEST_USE_IN_MEMORY_MONGO=true and TEST_REQUIRE_TRANSACTION_MONGO=true.'
        );
    }

    await dropLegacyUserOtpTtlIndex();
    await reconcileUserPhoneIndexes();
}, 30000); // Increase timeout to 30s for slow connections

afterEach(async () => {
    if (shouldSkipDbSetup()) {
        return;
    }
    if (mongoose.connection.readyState !== 1) {
        return;
    }
    const collections = mongoose.connection.collections;
    const names = Object.keys(collections);
    await Promise.all(names.map(async (name) => {
        try {
            await collections[name].deleteMany({});
        } catch (error) {
            const message = String(error?.message || '').toLowerCase();
            const missingNamespace = message.includes('ns does not exist') || message.includes('namespace not found');
            if (!missingNamespace) {
                throw error;
            }
        }
    }));
    try {
        await fs.unlink(resolveVaultFile());
    } catch (error) {
        const code = String(error?.code || '');
        if (code !== 'ENOENT') {
            throw error;
        }
    }
}, 30000);

afterAll(async () => {
    if (shouldSkipDbSetup()) {
        return;
    }
    await mongoose.connection.close();
    if (memoryServer) {
        await memoryServer.stop();
        memoryServer = null;
    }
    if (memoryReplicaSet) {
        await memoryReplicaSet.stop();
        memoryReplicaSet = null;
    }
}, 30000);

// Exported so the retry classification above can be unit tested directly. This
// file is Jest's setupFilesAfterEach entry, so the exports are inert at runtime.
module.exports = {
    isBinaryLockContentionError,
    isPortCollisionError,
    isRetryableStartupError,
};
