// Per-purpose OTP policy.
//
// The code space and lifetime are properties of the purpose, not global
// constants. Higher-risk flows (password reset, payment approval) use a larger
// code space and a shorter lifetime; the 10-minute ceiling is a hard cap that
// no future policy entry may exceed.

const MAX_OTP_TTL_MINUTES = 10;
const MAX_OTP_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000;

const OTP_POLICIES = Object.freeze({
    signup: Object.freeze({ purpose: 'signup', digits: 6, ttlMinutes: 5 }),
    login: Object.freeze({ purpose: 'login', digits: 6, ttlMinutes: 5 }),
    'forgot-password': Object.freeze({ purpose: 'forgot-password', digits: 8, ttlMinutes: 3 }),
    'payment-challenge': Object.freeze({ purpose: 'payment-challenge', digits: 8, ttlMinutes: 2 }),
});

const clampTtlMinutes = (value, fallback = 5) => {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 1) return Math.min(Math.max(Math.trunc(fallback) || 1, 1), MAX_OTP_TTL_MINUTES);
    return Math.min(Math.max(Math.trunc(parsed), 1), MAX_OTP_TTL_MINUTES);
};

const getOtpPolicy = (purpose) => {
    const key = String(purpose || '').trim();
    const base = OTP_POLICIES[key];
    if (!base) return null;
    const ttlMinutes = clampTtlMinutes(base.ttlMinutes);
    return Object.freeze({
        purpose: base.purpose,
        digits: base.digits,
        ttlMinutes,
        ttlMs: ttlMinutes * 60 * 1000,
        regex: new RegExp(`^\\d{${base.digits}}$`),
    });
};

const getOtpDigitsForPurpose = (purpose) => (
    getOtpPolicy(purpose)?.digits || 6
);

module.exports = {
    OTP_POLICIES,
    MAX_OTP_TTL_MINUTES,
    MAX_OTP_ATTEMPTS,
    LOCKOUT_DURATION_MS,
    clampTtlMinutes,
    getOtpPolicy,
    getOtpDigitsForPurpose,
};
