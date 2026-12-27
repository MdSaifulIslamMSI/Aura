jest.mock('../middleware/authMiddleware', () => ({
    protect: (req, res, next) => {
        req.user = {
            _id: '69aa0000000000000000admin',
            email: 'admin@example.com',
            isAdmin: true,
        };
        req.authToken = {
            email_verified: true,
            auth_time: Math.floor(Date.now() / 1000),
        };
        return next();
    },
    admin: (req, res, next) => next(),
}));

jest.mock('../services/healthService', () => ({
    getCachedHealthSnapshot: jest.fn(),
}));

jest.mock('../services/healthDisclosureService', () => ({
    buildHealthMetadata: jest.fn(() => ({
        service: 'aura-marketplace-api',
        version: '1.0.0-test',
        environment: 'test',
    })),
}));

const express = require('express');
const request = require('supertest');
const adminOpsRoutes = require('../routes/adminOpsRoutes');
const { errorHandler, notFound } = require('../middleware/errorMiddleware');
const { getCachedHealthSnapshot } = require('../services/healthService');

const buildTestApp = () => {
    const app = express();
    app.use(express.json());
    app.use('/api/admin/ops', adminOpsRoutes);
    app.use(notFound);
    app.use(errorHandler);
    return app;
};

const healthySnapshot = () => ({
    cacheState: 'hit',
    core: {
        dbConnected: true,
        redisConnected: true,
        mongoReplicaSet: true,
        mongoDeployment: { connected: true, replicaSet: true },
    },
    services: {
        paymentQueue: { status: 'healthy', workerRunning: true },
        emailQueue: { status: 'healthy', workerRunning: true },
        catalog: { status: 'healthy', activeVersion: 'v2026.12', staleData: false },
        reconciliation: { status: 'healthy', workerRunning: true },
        fx: { status: 'healthy' },
        ai: { chatQuota: { mode: 'redis', distributed: true } },
        realtime: {
            socket: { activeRingingVideoSessions: 1, activeConnectedVideoSessions: 2 },
            videoCalls: { activeRinging: 1, activeConnected: 2, endedRecently: 0 },
        },
    },
});

describe('Admin ops health route integration', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        getCachedHealthSnapshot.mockResolvedValue(healthySnapshot());
    });

    test('GET /api/admin/ops/health returns dashboard-ready detailed health', async () => {
        const res = await request(buildTestApp()).get('/api/admin/ops/health');

        expect(res.statusCode).toBe(200);
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.body).toMatchObject({
            status: 'ok',
            service: 'aura-marketplace-api',
            version: '1.0.0-test',
            environment: 'test',
            db: 'connected',
            redis: { connected: true },
            queues: {
                paymentOutbox: { status: 'healthy', workerRunning: true },
                orderEmail: { status: 'healthy', workerRunning: true },
            },
            catalog: { status: 'healthy', activeVersion: 'v2026.12', staleData: false },
            topology: {
                splitRuntimeReady: true,
                workerGaps: [],
                mongo: { connected: true, replicaSet: true },
            },
            startup: {
                asyncStartupComplete: false,
                asyncStartupHealthy: true,
            },
        });
        expect(typeof res.body.timestamp).toBe('string');
    });

    test('GET /api/admin/ops/health reports degraded status with details instead of failing', async () => {
        getCachedHealthSnapshot.mockResolvedValue({
            cacheState: 'miss',
            core: {
                dbConnected: true,
                redisConnected: false,
                mongoDeployment: { connected: true, replicaSet: true },
            },
            services: {
                paymentQueue: { status: 'down' },
                emailQueue: { status: 'healthy' },
                catalog: { activeVersion: 'v2026.11', staleData: true },
            },
        });

        const res = await request(buildTestApp()).get('/api/admin/ops/health');

        expect(res.statusCode).toBe(200);
        expect(res.body).toMatchObject({
            status: 'degraded',
            db: 'connected',
            redis: { connected: false },
            queues: {
                paymentOutbox: { status: 'down' },
                orderEmail: { status: 'healthy' },
            },
            catalog: { activeVersion: 'v2026.11', staleData: true },
        });
    });
});
