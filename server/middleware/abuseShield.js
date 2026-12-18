const { ROUTE_CLASSES, getTrafficBudget } = require('../config/trafficBudgets');
const { recordTrafficAbuseEvent, recordTrafficBudgetDenied } = require('../metrics/trafficResilienceMetrics');
const { addTemporaryDeny, isDenied, recordAbuseStrike, scoreRequest } = require('../services/abuseScoreService');
const { getIntrusionShieldConfig } = require('../security/intrusionDetector');
const { writeSecurityEvent } = require('../security/securityEventLogger');
const { getTrustedRequestIp } = require('../utils/requestIdentity');
const logger = require('../utils/logger');

const blockingEnabled = () => String(process.env.ABUSE_SHIELD_BLOCKING_ENABLED || 'false').trim().toLowerCase() === 'true';
const denylistEnabled = () => String(process.env.ABUSE_SHIELD_DENYLIST_ENABLED || 'true').trim().toLowerCase() !== 'false';

const abuseShield = () => async (req, res, next) => {
    const budget = req.trafficBudget || getTrafficBudget(req.trafficRouteClass);
    if (budget.routeClass === ROUTE_CLASSES.HEALTH) return next();
    const identity = getTrustedRequestIp(req);
    if (denylistEnabled() && await isDenied(identity)) {
        recordTrafficBudgetDenied({ routeClass: budget.routeClass, reason: 'abuse_denylist' });
        logger.warn('traffic.abuse_denylist_denied', {
            requestId: req.requestId || '',
            routeClass: budget.routeClass,
            path: req.originalUrl || req.path,
        });
        res.set('Cache-Control', 'no-store');
        return res.status(403).json({
            success: false,
            code: 'TEMPORARY_ABUSE_BLOCK',
            message: 'Request blocked by temporary traffic protection.',
            requestId: req.requestId || '',
        });
    }

    const result = scoreRequest(req);
    req.abuseScore = result.score;
    req.abuseAction = result.action;
    const attackCategories = Array.isArray(result.attackCategories) ? result.attackCategories : [];
    if (result.score > 0) {
        recordTrafficAbuseEvent({ routeClass: budget.routeClass, action: result.action });
        logger.warn('traffic.abuse_score_observed', {
            requestId: req.requestId || '',
            routeClass: budget.routeClass,
            action: result.action,
            score: result.score,
            reasons: result.reasons,
        });
    }

    const intrusionConfig = getIntrusionShieldConfig();
    if (intrusionConfig.enabled && attackCategories.length > 0) {
        recordTrafficBudgetDenied({ routeClass: budget.routeClass, reason: 'intrusion_probe' });
        writeSecurityEvent({
            event: 'intrusion.probe.blocked',
            req,
            action: 'intrusion.probe',
            riskScore: Math.max(Number(result.score) || 0, 100),
            decision: 'DENY',
            reasonCode: attackCategories[0],
            metadata: {
                categories: attackCategories,
                routeClass: budget.routeClass,
            },
        }, { level: 'warn' });

        try {
            const strike = await recordAbuseStrike({
                identity,
                windowSeconds: intrusionConfig.strikeWindowSeconds,
            });
            if (strike.count >= intrusionConfig.strikeThreshold) {
                await addTemporaryDeny({
                    identity,
                    ttlSeconds: intrusionConfig.denyTtlSeconds,
                    reason: 'intrusion_probe',
                });
                logger.warn('security.intrusion_probe.denylisted', {
                    requestId: req.requestId || '',
                    routeClass: budget.routeClass,
                    categories: attackCategories,
                    strikeCount: strike.count,
                    ttlSeconds: intrusionConfig.denyTtlSeconds,
                });
            }
        } catch (error) {
            // The probe is still refused; escalation failure must never turn
            // the request into a 500 or let it through.
            logger.warn('security.intrusion_probe.strike_failed', {
                requestId: req.requestId || '',
                categories: attackCategories,
                error: error?.message || 'unknown',
            });
        }

        res.set('Cache-Control', 'no-store');
        return res.status(403).json({
            success: false,
            code: 'SECURITY_POLICY_BLOCKED',
            message: 'Request blocked by security policy.',
            requestId: req.requestId || '',
        });
    }

    if (blockingEnabled() && result.action === 'block') {
        recordTrafficBudgetDenied({ routeClass: budget.routeClass, reason: 'abuse_score' });
        res.set('Cache-Control', 'no-store');
        return res.status(403).json({
            success: false,
            code: 'ABUSE_SHIELD_BLOCKED',
            message: 'Request blocked by traffic protection.',
            requestId: req.requestId || '',
        });
    }

    return next();
};

module.exports = { abuseShield };
