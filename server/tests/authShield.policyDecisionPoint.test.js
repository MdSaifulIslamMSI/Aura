const { decide } = require('../security/authShield/policyDecisionPoint');
const { buildAuthShieldError, toSafeErrorBody } = require('../security/authShield/errors');

describe('authShield policy decision point', () => {
    test('missing identity fails closed and maps to a 401 authentication error', () => {
        const result = decide({
            identityResult: { reasons: ['identity_missing'], identity: {} },
            relationship: { allowed: true },
            replay: { ok: true },
            dpop: { ok: true },
            device: { ok: true },
            risk: { level: 'low' },
            stepUp: { enabled: false, fresh: true },
            action: 'listing.update',
            sensitivity: 'medium',
        });

        expect(result.decision).toBe('deny');
        expect(result.reasons).toContain('identity_missing');

        const error = buildAuthShieldError(result);
        expect(error.statusCode).toBe(401);
        expect(error.code).toBe('AUTHENTICATION_REQUIRED');
        expect(error.message).toBe('Authentication required.');
        expect(toSafeErrorBody(result)).toMatchObject({
            code: 'AUTHENTICATION_REQUIRED',
            error: 'Authentication required.',
        });
    });

    test('non-identity denials keep the 403 authorization error contract', () => {
        const result = decide({
            identityResult: {
                reasons: [],
                identity: { userId: 'u1', roles: ['user'], hasAdminRole: false },
            },
            relationship: { allowed: true },
            replay: { ok: true },
            dpop: { ok: true },
            device: { ok: true },
            risk: { level: 'low' },
            stepUp: { enabled: false, fresh: true },
            action: 'admin.user.role.update',
            sensitivity: 'critical',
        });

        expect(result.decision).toBe('deny');
        const error = buildAuthShieldError(result);
        expect(error.statusCode).toBe(403);
        expect(error.code).toBe('AUTH_SHIELD_DENIED');
    });

    test('critical stale step-up returns step_up_required before allow', () => {
        const result = decide({
            identityResult: {
                reasons: [],
                identity: { userId: 'admin-1', hasAdminRole: true, roles: ['admin'] },
            },
            relationship: { allowed: true },
            replay: { ok: true },
            dpop: { ok: true },
            device: { ok: true },
            risk: { level: 'low' },
            stepUp: { requiredByPolicy: true, enabled: true, fresh: false },
            action: 'admin.user.role.update',
            sensitivity: 'critical',
        });

        expect(result.decision).toBe('step_up_required');
    });
});
