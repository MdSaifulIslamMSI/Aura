const { getRedisClient, flags: redisFlags } = require('../config/redis');
const { normalizeRoutePath } = require('../config/trafficBudgets');
const { scanRequestForAttackSignatures } = require('../security/intrusionDetector');

const memoryDenylist = new Map();
const DENYLIST_PREFIX = `${redisFlags.redisPrefix}:traffic:deny:`;

// Per-identity probe strikes are bounded exactly like the adaptive rate-limit
// buckets so a spoofed-identity flood cannot grow this map without limit.
const memoryStrikes = new Map();
const STRIKE_PREFIX = `${redisFlags.redisPrefix}:security:strike:`;
const MAX_MEMORY_STRIKES = 20000;

const normalizeIdentity = (value = '') => String(value || '').trim().replace(/[^A-Za-z0-9:._-]/g, '').slice(0, 160);

const pruneMemoryStrikes = (now = Date.now()) => {
    if (memoryStrikes.size < MAX_MEMORY_STRIKES) return;
    for (const [key, entry] of memoryStrikes) {
        if (!entry || Number(entry.resetAt || 0) <= now) memoryStrikes.delete(key);
        if (memoryStrikes.size < MAX_MEMORY_STRIKES) return;
    }
    while (memoryStrikes.size >= MAX_MEMORY_STRIKES) {
        const oldest = memoryStrikes.keys().next().value;
        if (oldest === undefined) break;
        memoryStrikes.delete(oldest);
    }
};

const scoreRequest = (req = {}) => {
    const path = normalizeRoutePath(req.originalUrl || req.path || '/');
    const userAgent = String(req.headers?.['user-agent'] || '').toLowerCase();
    const method = String(req.method || 'GET').toUpperCase();
    const reasons = [];
    let score = 0;

    if (!userAgent) {
        score += 15;
        reasons.push('missing_user_agent');
    }
    if (/(?:sqlmap|nikto|masscan|zgrab|curl\/7|python-requests)/i.test(userAgent)) {
        score += 35;
        reasons.push('scanner_like_user_agent');
    }
    if (path.length > 220) {
        score += 15;
        reasons.push('long_path');
    }
    if (/[<>{}]|\.\.\//.test(path)) {
        score += 30;
        reasons.push('suspicious_path_tokens');
    }
    if (method !== 'GET' && req.body && typeof req.body === 'object') {
        const honeypot = String(req.body.website || req.body.companyUrl || '').trim();
        if (honeypot) {
            score += 40;
            reasons.push('honeypot_field_present');
        }
    }

    const attackSignatures = scanRequestForAttackSignatures(req);
    if (attackSignatures.matched) {
        score += 100;
        reasons.push(...attackSignatures.categories.map((category) => `attack_signature:${category}`));
    }

    const cappedScore = Math.min(score, 100);
    return {
        score: cappedScore,
        reasons,
        attackCategories: attackSignatures.categories,
        action: score >= 75 ? 'block' : (score >= 40 ? 'throttle' : 'observe'),
    };
};

const recordAbuseStrike = async ({ identity, windowSeconds = 600 } = {}) => {
    const safeIdentity = normalizeIdentity(identity);
    const ttl = Math.max(Number(windowSeconds) || 600, 1);
    const fallbackResetAt = Date.now() + (ttl * 1000);
    if (!safeIdentity) return { count: 0, resetAt: fallbackResetAt };

    const client = getRedisClient();
    if (client) {
        try {
            const key = `${STRIKE_PREFIX}${safeIdentity}`;
            const count = Number(await client.incr(key));
            if (Number.isFinite(count) && count > 0) {
                if (count === 1) await client.expire(key, ttl);
                return { count, resetAt: fallbackResetAt };
            }
        } catch {
            // Fall through to the process-local strike counter.
        }
    }

    const now = Date.now();
    const existing = memoryStrikes.get(safeIdentity);
    const entry = existing && Number(existing.resetAt || 0) > now
        ? existing
        : { count: 0, resetAt: now + (ttl * 1000) };
    entry.count += 1;
    pruneMemoryStrikes(now);
    memoryStrikes.set(safeIdentity, entry);
    return { count: entry.count, resetAt: entry.resetAt };
};

const denylistKey = (identity) => `${DENYLIST_PREFIX}${normalizeIdentity(identity)}`;

const addTemporaryDeny = async ({ identity, ttlSeconds = 900, reason = 'manual' } = {}) => {
    const safeIdentity = normalizeIdentity(identity);
    if (!safeIdentity) return false;
    const expiresAt = Date.now() + (Math.max(Number(ttlSeconds || 900), 1) * 1000);
    memoryDenylist.set(safeIdentity, { reason, expiresAt });
    const client = getRedisClient();
    if (client) {
        await client.setEx(denylistKey(safeIdentity), Math.max(Number(ttlSeconds || 900), 1), JSON.stringify({ reason }));
    }
    return true;
};

const removeTemporaryDeny = async (identity) => {
    const safeIdentity = normalizeIdentity(identity);
    if (!safeIdentity) return false;
    memoryDenylist.delete(safeIdentity);
    const client = getRedisClient();
    if (client) {
        await client.del(denylistKey(safeIdentity));
    }
    return true;
};

const isDenied = async (identity) => {
    const safeIdentity = normalizeIdentity(identity);
    if (!safeIdentity) return false;
    const memoryEntry = memoryDenylist.get(safeIdentity);
    if (memoryEntry && memoryEntry.expiresAt > Date.now()) return true;
    if (memoryEntry) memoryDenylist.delete(safeIdentity);
    const client = getRedisClient();
    if (!client) return false;
    return Boolean(await client.get(denylistKey(safeIdentity)));
};

const getMemoryDenylistSnapshot = () => [...memoryDenylist.entries()]
    .filter(([, value]) => value.expiresAt > Date.now())
    .map(([identity, value]) => ({
        identity,
        reason: value.reason,
        expiresAt: new Date(value.expiresAt).toISOString(),
    }));

module.exports = {
    addTemporaryDeny,
    getMemoryDenylistSnapshot,
    isDenied,
    normalizeIdentity,
    recordAbuseStrike,
    removeTemporaryDeny,
    scoreRequest,
};
