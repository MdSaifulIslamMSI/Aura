const path = require('path');
const { spawnSync } = require('child_process');

const repoRoot = path.resolve(__dirname, '..', '..');
const scriptPath = path.join(repoRoot, 'scripts', 'validate-login-live-readiness.mjs');

const SANITIZED_ENV_KEYS = [
    'AURA_LOGIN_ENVIRONMENT',
    'AURA_CLOUDFRONT_DISTRIBUTION_ID',
    'AURA_WAF_STACK_NAME',
    'METRICS_SECRET',
    'GRAFANA_ADMIN_PASSWORD',
    'AUTH_RISK_ENGINE_MODE',
    'AUTH_SECURITY_OUTBOX_ENABLED',
    'AUTH_RISK_SIGNAL_SECRET',
    'VITE_FIREBASE_ENABLE_MICROSOFT_AUTH',
    'VITE_FIREBASE_ENABLE_APPLE_AUTH',
    'PRIVILEGED_JIT_ACCESS_ENABLED',
];

const cleanEnv = () => {
    const env = { ...process.env };
    for (const key of SANITIZED_ENV_KEYS) delete env[key];
    return env;
};

const readyMonitorEnv = () => ({
    AURA_LOGIN_ENVIRONMENT: 'staging',
    AURA_CLOUDFRONT_DISTRIBUTION_ID: 'E1234567890ABC',
    AURA_WAF_STACK_NAME: 'aura-staging-login-waf',
    METRICS_SECRET: 'metrics-secret',
    GRAFANA_ADMIN_PASSWORD: 'grafana-password',
    AUTH_RISK_ENGINE_MODE: 'monitor',
});

const runScript = (envOverrides = {}, args = []) => spawnSync(
    process.execPath,
    [scriptPath, ...args],
    {
        cwd: repoRoot,
        env: { ...cleanEnv(), ...envOverrides },
        encoding: 'utf8',
    }
);

describe('validate-login-live-readiness script', () => {
    test('empty environment is blocked in strict mode and reports every live blocker', () => {
        const result = runScript({}, ['--strict']);
        expect(result.status).toBe(1);
        expect(result.stdout).toContain('Login live readiness: blocked');
        expect(result.stdout).toContain('AURA_LOGIN_ENVIRONMENT');
        expect(result.stdout).toContain('AURA_CLOUDFRONT_DISTRIBUTION_ID');
        expect(result.stdout).toContain('AURA_WAF_STACK_NAME');
        expect(result.stdout).toContain('METRICS_SECRET');
        expect(result.stdout).toContain('GRAFANA_ADMIN_PASSWORD');
    });

    test('non-strict mode reports blockers without failing the process', () => {
        const result = runScript({});
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('Login live readiness: blocked');
    });

    test('configured staging monitor environment with outbox disabled is ready', () => {
        const result = runScript({
            ...readyMonitorEnv(),
            AUTH_SECURITY_OUTBOX_ENABLED: 'false',
        }, ['--strict']);
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('Login live readiness: ready');
        expect(result.stdout).toContain('VITE_FIREBASE_ENABLE_MICROSOFT_AUTH');
        expect(result.stdout).toContain('VITE_FIREBASE_ENABLE_APPLE_AUTH');
    });

    test('enforce mode is blocked until the outbox is enabled', () => {
        const result = runScript({
            ...readyMonitorEnv(),
            AUTH_RISK_ENGINE_MODE: 'enforce',
            AUTH_SECURITY_OUTBOX_ENABLED: 'false',
            AUTH_RISK_SIGNAL_SECRET: 'risk-signal-secret',
        }, ['--strict']);
        expect(result.status).toBe(1);
        expect(result.stdout).toContain('Login live readiness: blocked');
        expect(result.stdout).toContain('AUTH_SECURITY_OUTBOX_ENABLED=true');
    });

    test('enforce mode with outbox enabled still requires the risk signal secret', () => {
        const result = runScript({
            ...readyMonitorEnv(),
            AUTH_RISK_ENGINE_MODE: 'enforce',
            AUTH_SECURITY_OUTBOX_ENABLED: 'true',
        }, ['--strict']);
        expect(result.status).toBe(1);
        expect(result.stdout).toContain('AUTH_RISK_SIGNAL_SECRET');
    });

    test('enforce mode with outbox and risk signal secret configured is ready', () => {
        const result = runScript({
            ...readyMonitorEnv(),
            AUTH_RISK_ENGINE_MODE: 'enforce',
            AUTH_SECURITY_OUTBOX_ENABLED: 'true',
            AUTH_RISK_SIGNAL_SECRET: 'risk-signal-secret',
        }, ['--strict']);
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('Login live readiness: ready');
    });

    test('invalid risk engine mode is blocked', () => {
        const result = runScript({
            ...readyMonitorEnv(),
            AUTH_RISK_ENGINE_MODE: 'shadow',
        }, ['--strict']);
        expect(result.status).toBe(1);
        expect(result.stdout).toContain('AUTH_RISK_ENGINE_MODE must be one of: off, monitor, enforce.');
    });

    test('privileged JIT enabled emits a warning without blocking monitor mode', () => {
        const result = runScript({
            ...readyMonitorEnv(),
            PRIVILEGED_JIT_ACCESS_ENABLED: 'true',
        }, ['--strict']);
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('Privileged JIT is enabled');
    });
});
