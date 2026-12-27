const request = require('supertest');

const previousTrafficFortressEnabled = process.env.TRAFFIC_FORTRESS_ENABLED;
process.env.TRAFFIC_FORTRESS_ENABLED = 'false';

const app = require('../index');

jest.setTimeout(30000);

describe('Admin Route Surface Security Matrix', () => {
    afterAll(() => {
        if (previousTrafficFortressEnabled === undefined) {
            delete process.env.TRAFFIC_FORTRESS_ENABLED;
        } else {
            process.env.TRAFFIC_FORTRESS_ENABLED = previousTrafficFortressEnabled;
        }
    });

    const cases = [
        ['GET', '/api/admin/security/status'],
        ['POST', '/api/admin/security/recovery/exchange'],
        ['POST', '/api/admin/security/passkeys/enrollment/options'],
        ['POST', '/api/admin/security/passkeys/enrollment/verify'],
        ['POST', '/api/admin/security/passkeys/challenge/options'],
        ['POST', '/api/admin/security/passkeys/challenge/verify'],
        ['GET', '/api/admin/notifications/summary'],
        ['GET', '/api/admin/notifications'],
        ['PATCH', '/api/admin/notifications/read-all'],
        ['PATCH', '/api/admin/notifications/test-notification/read'],

        ['GET', '/api/admin/analytics/overview'],
        ['GET', '/api/admin/analytics/timeseries'],
        ['GET', '/api/admin/analytics/anomalies'],
        ['GET', '/api/admin/analytics/export'],
        ['GET', '/api/admin/analytics/bi-config'],

        ['POST', '/api/admin/catalog/onboarding/validate'],
        ['POST', '/api/admin/catalog/imports'],
        ['GET', '/api/admin/catalog/imports/507f1f77bcf86cd799439011'],
        ['POST', '/api/admin/catalog/imports/507f1f77bcf86cd799439011/publish'],
        ['POST', '/api/admin/catalog/sync/run'],
        ['GET', '/api/admin/catalog/health'],
        ['GET', '/api/admin/catalog/search/relevance-report'],

        ['GET', '/api/admin/email-ops/summary'],
        ['GET', '/api/admin/email-ops/deliveries'],
        ['GET', '/api/admin/email-ops/order-queue'],
        ['GET', '/api/admin/email-ops/order-queue/507f1f77bcf86cd799439011'],
        ['POST', '/api/admin/email-ops/order-queue/507f1f77bcf86cd799439011/retry'],
        ['POST', '/api/admin/email-ops/test-send'],

        ['GET', '/api/admin/order-emails'],
        ['GET', '/api/admin/order-emails/507f1f77bcf86cd799439011'],
        ['POST', '/api/admin/order-emails/507f1f77bcf86cd799439011/retry'],

        ['GET', '/api/admin/users'],
        ['GET', '/api/admin/users/507f1f77bcf86cd799439011'],
        ['POST', '/api/admin/users/507f1f77bcf86cd799439011/warn'],
        ['POST', '/api/admin/users/507f1f77bcf86cd799439011/suspend'],
        ['POST', '/api/admin/users/507f1f77bcf86cd799439011/dismiss-warning'],
        ['POST', '/api/admin/users/507f1f77bcf86cd799439011/reactivate'],
        ['POST', '/api/admin/users/507f1f77bcf86cd799439011/delete'],

        ['GET', '/api/admin/products'],
        ['GET', '/api/admin/products/1001'],
        ['GET', '/api/admin/products/1001/logs'],
        ['POST', '/api/admin/products'],
        ['PATCH', '/api/admin/products/1001/core'],
        ['PATCH', '/api/admin/products/1001/pricing'],
        ['DELETE', '/api/admin/products/1001'],

        ['GET', '/api/admin/payments'],
        ['GET', '/api/admin/payments/ops/overview'],
        ['POST', '/api/admin/payments/ops/expire-stale'],
        ['GET', '/api/admin/payments/refunds/ledger'],
        ['PATCH', '/api/admin/payments/refunds/ledger/507f1f77bcf86cd799439011/req_1/reference'],
        ['GET', '/api/admin/payments/pi_test'],
        ['POST', '/api/admin/payments/pi_test/capture'],
        ['POST', '/api/admin/payments/pi_test/retry-capture'],
        ['POST', '/api/admin/payments/pi_test/refunds'],
        ['GET', '/api/admin/privileged-access/grants'],
        ['POST', '/api/admin/privileged-access/grants'],
        ['POST', '/api/admin/privileged-access/grants/jit_1/approve'],
        ['POST', '/api/admin/privileged-access/grants/jit_1/deny'],
        ['POST', '/api/admin/privileged-access/grants/jit_1/revoke'],

        ['GET', '/api/admin/ops/health'],
        ['GET', '/api/admin/ops/readiness'],
        ['GET', '/api/admin/ops/client-diagnostics'],
        ['GET', '/api/admin/ops/aws-control'],
        ['POST', '/api/admin/ops/smoke'],
        ['POST', '/api/admin/ops/maintenance'],
        ['POST', '/api/admin/ops/aws-control/actions'],
    ];

    test.each(cases)('%s %s should return 401 without token', async (method, url) => {
        const lower = method.toLowerCase();
        let req = request(app)[lower](url);

        if (['post', 'patch', 'delete'].includes(lower)) {
            req = req.send({});
        }

        const res = await req;
        expect(res.statusCode).toBe(401);
    });
});
