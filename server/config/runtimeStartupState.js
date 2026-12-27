// Mutated by the HTTP runtime during boot and read by admin-only health
// reporting. Kept in a module so /api/admin/ops/health can report the same
// startup state as the detailed /health payload without exposing it publicly.
const runtimeStartupState = {
    asyncStartupComplete: false,
    asyncStartupError: '',
    asyncStartupCompletedAt: null,
    asyncStartupFailedAt: null,
};

module.exports = { runtimeStartupState };
