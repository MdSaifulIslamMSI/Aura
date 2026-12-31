/**
 * Pure-unit jest config: runs tests that have no MongoDB/Redis/Redis-cluster
 * dependency without the global tests/setup.js bootstrap (which requires a
 * live database). Usage:
 *
 *   bun run --cwd server test -- --config jest.unit.config.js
 *
 * Intentionally NOT wired into `bun run --cwd server test` — the default config remains the
 * repository contract.
 */
module.exports = {
    rootDir: '.',
    testEnvironment: 'node',
    testMatch: ['**/tests/promptGuardService.test.js'],
};
