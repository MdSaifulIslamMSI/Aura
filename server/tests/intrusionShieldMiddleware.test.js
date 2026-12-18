const express = require('express');
const request = require('supertest');

const ORIGINAL_ENV = { ...process.env };

const setShieldEnv = (overrides = {}) => {
    process.env = {
        ...ORIGINAL_ENV,
        NODE_ENV: 'test',
        INTRUSION_SHIELD_ENABLED: 'true',
        INTRUSION_SHIELD_STRIKE_THRESHOLD: '2',
        INTRUSION_SHIELD_STRIKE_WINDOW_SECONDS: '600',
        INTRUSION_SHIELD_DENY_TTL_SECONDS: '60',
        ABUSE_SHIELD_BLOCKING_ENABLED: 'false',
        INVISIBLE_FABRIC_ENABLED: 'true',
        INVISIBLE_HONEYPOTS_ENABLED: 'true',
        INVISIBLE_AUDIT_ENABLED: 'true',
        ...overrides,
    };
};

const loadHarness = () => {
    const logger = { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() };
    const metrics = {
        recordTrafficAbuseEvent: jest.fn(),
        recordTrafficBudgetDenied: jest.fn(),
    };
    const audit = { recordSecurityAuditEvent: jest.fn() };
    const securityLogger = { writeSecurityEvent: jest.fn() };
    let harness;

    jest.isolateModules(() => {
        jest.doMock('../utils/logger', () => logger);
        jest.doMock('../config/redis', () => ({
            getRedisClient: () => null,
            flags: { redisPrefix: 'test' },
        }));
        jest.doMock('../metrics/trafficResilienceMetrics', () => metrics);
        jest.doMock('../services/securityAuditService', () => audit);
        jest.doMock('../security/securityEventLogger', () => securityLogger);

        const { abuseShield } = require('../middleware/abuseShield');
        const { honeypotMiddleware } = require('../middleware/invisibleFabricMiddleware');
        const abuseScoreService = require('../services/abuseScoreService');

        const app = express();
        app.use(express.json());
        app.use((req, _res, next) => {
            req.requestId = 'test-request-id';
            next();
        });
        app.use(abuseShield());
        app.use(honeypotMiddleware);
        app.get('/api/products', (_req, res) => res.json({ ok: true }));
        app.post('/api/products', (_req, res) => res.json({ created: true }));

        harness = { app, abuseScoreService, logger, metrics, audit, securityLogger };
    });

    return harness;
};

describe('intrusion shield middleware', () => {
    afterEach(() => {
        process.env = { ...ORIGINAL_ENV };
        jest.resetModules();
        jest.clearAllMocks();
    });

    test('blocks exploit probes and escalates repeat strikes to a temporary denylist', async () => {
        setShieldEnv();
        const harness = loadHarness();
        const attackQuery = "1' UNION SELECT password FROM users--";

        const first = await request(harness.app)
            .get('/api/products')
            .query({ search: attackQuery })
            .set('User-Agent', 'Mozilla/5.0')
            .expect(403);

        expect(first.body).toEqual({
            success: false,
            code: 'SECURITY_POLICY_BLOCKED',
            message: 'Request blocked by security policy.',
            requestId: 'test-request-id',
        });
        expect(first.headers['cache-control']).toBe('no-store');
        expect(harness.metrics.recordTrafficBudgetDenied).toHaveBeenCalledWith(expect.objectContaining({
            reason: 'intrusion_probe',
        }));
        expect(harness.securityLogger.writeSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({
            event: 'intrusion.probe.blocked',
            decision: 'DENY',
            reasonCode: 'sql_injection',
        }), { level: 'warn' });

        await request(harness.app)
            .get('/api/products')
            .query({ search: 'wireless headphones' })
            .set('User-Agent', 'Mozilla/5.0')
            .expect(200);

        await request(harness.app)
            .get('/api/products')
            .query({ search: attackQuery })
            .set('User-Agent', 'Mozilla/5.0')
            .expect(403);

        const denied = await request(harness.app)
            .get('/api/products')
            .query({ search: 'wireless headphones' })
            .set('User-Agent', 'Mozilla/5.0')
            .expect(403);

        expect(denied.body.code).toBe('TEMPORARY_ABUSE_BLOCK');
        expect(harness.abuseScoreService.getMemoryDenylistSnapshot()).toEqual([
            expect.objectContaining({ reason: 'intrusion_probe' }),
        ]);
    });

    test('keeps honeypot responses cloaked while repeated touches earn a denylist ban', async () => {
        setShieldEnv({ INTRUSION_SHIELD_STRIKE_THRESHOLD: '1' });
        const harness = loadHarness();

        const probe = await request(harness.app)
            .get('/.env')
            .set('User-Agent', 'Mozilla/5.0')
            .expect(404);

        expect(probe.body).toEqual({
            status: 'error',
            message: 'Not found',
            requestId: 'test-request-id',
        });
        expect(harness.audit.recordSecurityAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
            event: 'invisible_fabric.honeypot.touched',
            reasonCode: 'honeypot_route_requested',
        }));

        await new Promise((resolve) => setImmediate(resolve));

        const denied = await request(harness.app)
            .get('/api/products')
            .set('User-Agent', 'Mozilla/5.0')
            .expect(403);

        expect(denied.body.code).toBe('TEMPORARY_ABUSE_BLOCK');
        expect(harness.abuseScoreService.getMemoryDenylistSnapshot()).toEqual([
            expect.objectContaining({ reason: 'honeypot_probe' }),
        ]);
    });

    test('does not flag legitimate marketplace requests with apostrophes or normal punctuation', async () => {
        setShieldEnv();
        const harness = loadHarness();

        const created = await request(harness.app)
            .post('/api/products')
            .set('User-Agent', 'Mozilla/5.0')
            .send({
                title: "Men's cotton shirt",
                description: 'Soft & breathable; size L',
                price: 999,
            })
            .expect(200);

        expect(created.body).toEqual({ created: true });

        const searched = await request(harness.app)
            .get('/api/products')
            .query({ search: 'union jack flag' })
            .set('User-Agent', 'Mozilla/5.0')
            .expect(200);

        expect(searched.body).toEqual({ ok: true });
        expect(harness.abuseScoreService.getMemoryDenylistSnapshot()).toEqual([]);
    });
});
