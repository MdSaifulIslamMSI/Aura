#!/usr/bin/env bun
// Differential conformance harness: Lean authorization model vs live server JS.
//
// Steps:
//   1. Verify generated Lean data modules are in sync with live JS policy data.
//   2. Build the Lean library and native JSONL evaluator (`lake build`).
//   3. Generate deterministic curated + randomized request vectors.
//   4. Run the live JS evaluators and the compiled Lean evaluator on the same
//      vectors and compare decisions field by field.
//
// This checks model-vs-implementation conformance; it does not prove the JS
// runtime, crypto, database, network, or UI layers.
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const leanDir = path.join(root, 'verification', 'lean');
const generator = path.join(root, 'scripts', 'security', 'lean-authz-generate-data.mjs');

const authz = require(path.join(root, 'server', 'services', 'auth', 'authorizationService.js'));
const policyConfig = require(path.join(root, 'server', 'config', 'authorizationPolicy.js'));
const privilegedAccess = require(path.join(root, 'server', 'config', 'privilegedAccessPolicy.js'));
const resourceAuthz = require(path.join(root, 'server', 'security', 'authorizationPolicy.js'));
const resourceService = require(path.join(root, 'server', 'security', 'resourceAuthorizationService.js'));
const pdp = require(path.join(root, 'server', 'security', 'authShield', 'policyDecisionPoint.js'));
const relationship = require(path.join(root, 'server', 'security', 'authShield', 'relationshipAuthz.js'));
const sensitive = require(path.join(root, 'server', 'security', 'sensitiveActionPolicy.js'));
const sensitiveConfigModule = require(path.join(root, 'server', 'config', 'sensitiveActionPolicy.js'));

const ACTUAL_POLICIES = policyConfig.listAuthorizationPolicy();
const DEFAULT_APPROVAL = [...privilegedAccess.PRIVILEGED_ACCESS_POLICY.approvalRequiredFor];
const NOW = 1_700_000_000_000;

function runOrExit(label, command, args, options = {}) {
    const result = spawnSync(command, args, {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        ...options,
    });
    if (result.error) {
        console.error(`[${label}] failed to start: ${result.error.message}`);
        process.exit(1);
    }
    if (result.status !== 0) {
        console.error(`[${label}] exited with status ${result.status}`);
        if (result.stdout) console.error(result.stdout);
        if (result.stderr) console.error(result.stderr);
        process.exit(1);
    }
    return result;
}

// 1. Generated data drift check.
runOrExit('generate-data --check', process.execPath, [generator, '--check'], { cwd: root });

// 2. Lean build.
const lakeCmd = process.platform === 'win32' ? 'lake.exe' : 'lake';
runOrExit('lake build', lakeCmd, ['build'], { cwd: leanDir });

// 3. Build vectors.
const vectors = [];
const add = (kind, input) => vectors.push({ kind, ...input });

function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const rand = mulberry32(0xA0A0A11);
const pick = (items) => items[Math.floor(rand() * items.length)];
const bool = () => rand() < 0.5;

function concretePath(pattern) {
    return String(pattern).replace(/:[^/]+/g, 'id1');
}

function makeGrant(over = {}) {
    return {
        grantId: '',
        id: '',
        permission: '',
        action: '',
        permissions: [],
        status: '',
        active: false,
        expiresAt: 0,
        ...over,
    };
}

function makePolicy(over = {}) {
    return {
        method: 'GET',
        path: '/api/test',
        permission: '',
        role: '',
        assurance: 'authenticated',
        middleware: ['protect'],
        ...over,
    };
}

// ---------------------------------------------------------------------------
// Authorization vectors
// ---------------------------------------------------------------------------
{
    const users = (permission) => [
        { isAdmin: true },
        {},
        { roles: ['support'] },
        { isSeller: true },
        { adminRoles: ['security_admin'] },
        { permissions: [permission] },
    ];

    // Every live policy against representative actors.
    for (const policy of ACTUAL_POLICIES) {
        const path = concretePath(policy.path);
        for (const user of users(policy.permission)) {
            add('evaluateAuthorization', {
                user,
                method: policy.method,
                path,
                policies: ACTUAL_POLICIES,
                jitAccessEnabled: false,
                approvalRequiredFor: DEFAULT_APPROVAL,
                now: NOW,
            });
        }
        // JIT enabled with no grants for every live policy.
        add('evaluateAuthorization', {
            user: { isAdmin: true },
            method: policy.method,
            path,
            policies: ACTUAL_POLICIES,
            jitAccessEnabled: true,
            approvalRequiredFor: DEFAULT_APPROVAL,
            now: NOW,
        });
        // JIT enabled with a matching approved grant for approval-gated policies.
        if (DEFAULT_APPROVAL.some((p) => authz.__private.permissionMatches(p, policy.permission))) {
            add('evaluateAuthorization', {
                user: { isAdmin: true },
                method: policy.method,
                path,
                policies: ACTUAL_POLICIES,
                userGrants: [makeGrant({
                    grantId: 'g-ok',
                    permission: policy.permission,
                    status: 'approved',
                    expiresAt: NOW + 60_000,
                })],
                jitAccessEnabled: true,
                approvalRequiredFor: DEFAULT_APPROVAL,
                now: NOW,
            });
        }
    }

    // Route normalization variants on representative live routes.
    const routeSamples = [
        { method: 'GET', path: '/api/admin/notifications/summary', user: { isAdmin: true } },
        { method: 'GET', path: '/api/auth/session', user: { roles: ['user'] } },
        { method: 'PUT', path: '/api/users/profile', user: {} },
    ];
    for (const sample of routeSamples) {
        const variants = [
            { method: sample.method.toLowerCase(), path: sample.path },
            { method: `  ${sample.method.toLowerCase()}  `, path: sample.path },
            { method: sample.method, path: sample.path.toUpperCase() },
            { method: sample.method, path: `${sample.path}?x=1&y=2` },
            { method: sample.method, path: `${sample.path}/` },
            { method: sample.method, path: `${sample.path}///` },
            { method: sample.method, path: sample.path.replace(/^\//, '') },
            { method: sample.method, path: `  ${sample.path}  ` },
            { method: 'POST', path: sample.path },
            { method: '', path: sample.path },
        ];
        for (const variant of variants) {
            add('evaluateAuthorization', {
                user: sample.user,
                method: variant.method,
                path: variant.path,
                policies: ACTUAL_POLICIES,
                approvalRequiredFor: DEFAULT_APPROVAL,
                now: NOW,
            });
        }
    }

    // Unmatched routes (fail closed for both admin and non-admin paths).
    const unmatchedPaths = [
        '/api/admin',
        '/api/admin/',
        '/api/admin/not-a-real-route',
        '/API/ADMIN/Unknown?x=1',
        '/api/adminx',
        '/api/administrator',
        '/api/unknown',
        '/health',
        '/',
        '',
        'api/admin/ghost',
        '  /api/admin/ghost  ',
    ];
    for (const p of unmatchedPaths) {
        for (const user of [{ isAdmin: true }, {}]) {
            for (const policies of [ACTUAL_POLICIES, []]) {
                add('evaluateAuthorization', {
                    user,
                    method: 'GET',
                    path: p,
                    policies,
                    approvalRequiredFor: DEFAULT_APPROVAL,
                    now: NOW,
                });
            }
        }
    }

    // Custom route-pattern matching behavior.
    const routeCases = [
        ['/api/custom/:id', '/api/custom/abc'],
        ['/api/custom/:id', '/api/custom'],
        ['/api/custom/:id', '/api/custom/abc/def'],
        ['/api/custom/:id/', '/api/custom/abc/'],
        ['/api/custom/:id', '/api/custom/abc/'],
        ['/api/custom/:id', '/api/custom/abc?x=1'],
        ['/api/custom/:id', '/API/CUSTOM/ABC'],
        ['api/custom/:id', '/api/custom/abc'],
        ['/api/custom/*', '/api/custom/a*b'],
        ['/api/custom/a.b', '/api/custom/a.b'],
        ['/api/custom/a.b', '/api/custom/axb'],
        ['/api/custom//x', '/api/custom//x'],
        ['/api/custom/:id', '/api/custom/'],
        ['', '/'],
        ['/api/custom/:id', ''],
    ];
    for (const [pattern, requestPath] of routeCases) {
        add('evaluateAuthorization', {
            user: { permissions: ['custom:read'] },
            method: 'GET',
            path: requestPath,
            policies: [makePolicy({ method: 'GET', path: pattern, permission: 'custom:read', role: '' })],
            approvalRequiredFor: DEFAULT_APPROVAL,
            now: NOW,
        });
    }
    add('evaluateAuthorization', {
        user: { permissions: ['custom:read'] },
        method: 'GET',
        path: '/api/custom/abc',
        policies: [makePolicy({ method: 'POST', path: '/api/custom/:id', permission: 'custom:read', role: '' })],
        approvalRequiredFor: DEFAULT_APPROVAL,
        now: NOW,
    });
    // Explicit policy override, including on an admin path.
    for (const requestPath of ['/api/admin/unmatched', '/api/unknown']) {
        add('evaluateAuthorization', {
            user: {},
            method: 'GET',
            path: requestPath,
            policy: makePolicy({
                method: 'GET',
                path: '/override/:id',
                permission: '',
                role: 'user',
                assurance: 'override',
            }),
            policies: [],
            approvalRequiredFor: DEFAULT_APPROVAL,
            now: NOW,
        });
    }

    // Caller-supplied explicit permissions must be ignored; decisions derive
    // from role mappings only. `requiredPermission` empty still allows.
    const requiredPermissions = [
        'custom:read', 'custom.read', 'custom:*', 'custom*', 'custom:read:*',
        'custom:read:write', 'CUSTOM:READ', ' custom:read ', 'custom::read',
        'custom...read', '*', ':*', '',
    ];
    const candidatePermissions = [
        'custom:read', 'custom.read', 'custom:*', 'custom*', 'custom:read:*',
        'custom:read:write', 'custom:rea', 'custom', 'CUSTOM:READ', ' custom:read ',
        'custom...read', 'custom::read', '*', 'other:*', '', 'custom:write*', 'custom:read*',
    ];
    for (const requiredPermission of requiredPermissions) {
        for (const candidatePermission of candidatePermissions) {
            add('evaluateAuthorization', {
                user: { permissions: [candidatePermission] },
                method: 'GET',
                path: '/api/perm-test',
                policies: [makePolicy({
                    method: 'GET',
                    path: '/api/perm-test',
                    permission: requiredPermission,
                    role: '',
                })],
                approvalRequiredFor: DEFAULT_APPROVAL,
                now: NOW,
            });
        }
    }

    // Role/alias grid.
    const requiredRoles = ['admin', 'support', 'seller', 'service', 'user', 'SUPER_ADMIN', 'security_admin', 'unknown', ''];
    const roleUsers = [
        {},
        { isAdmin: true },
        { isSeller: true },
        { roles: ['admin'] },
        { roles: ['SUPPORT'] },
        { roles: ['support'] },
        { roles: ['service'] },
        { roles: ['seller'] },
        { adminRoles: ['super_admin'] },
        { adminRoles: ['security_admin'] },
        { adminRoles: ['SECURITY_ADMIN'] },
        { roles: ['  admin  '] },
        { roles: [''] },
        { roles: ['user'], adminRoles: ['super_admin'], isSeller: true },
    ];
    for (const requiredRole of requiredRoles) {
        for (const user of roleUsers) {
            add('evaluateAuthorization', {
                user,
                method: 'GET',
                path: '/api/role-test',
                policies: [makePolicy({
                    method: 'GET',
                    path: '/api/role-test',
                    permission: '',
                    role: requiredRole,
                })],
                approvalRequiredFor: DEFAULT_APPROVAL,
                now: NOW,
            });
        }
    }

    // JIT grant / expiry / status / fallback grid.
    const jitPolicy = makePolicy({
        method: 'POST',
        path: '/api/jit-test',
        permission: 'admin.users.delete',
        role: '',
    });
    const jitBase = {
        user: { isAdmin: true },
        method: 'POST',
        path: '/api/jit-test',
        policies: [jitPolicy],
        jitAccessEnabled: true,
        approvalRequiredFor: DEFAULT_APPROVAL,
        now: NOW,
    };
    const grantVariants = [
        {},
        { userGrants: [] },
        { userGrants: [makeGrant({ grantId: 'g1', permission: 'admin.users.delete', status: 'approved', expiresAt: NOW + 1000 })] },
        { userGrants: [makeGrant({ id: 'id1', permission: 'admin.users.delete', status: 'active', expiresAt: NOW + 1000 })] },
        { userGrants: [makeGrant({ grantId: '', id: '', permission: 'admin.users.delete', status: 'approved', expiresAt: NOW + 1000 })] },
        { userGrants: [makeGrant({ grantId: 'g1', permission: 'admin.users.delete', status: ' APPROVED ', expiresAt: NOW + 1000 })] },
        { userGrants: [makeGrant({ grantId: 'g1', permission: 'admin.users.delete', status: 'pending', expiresAt: NOW + 1000 })] },
        { userGrants: [makeGrant({ grantId: 'g1', permission: 'admin.users.delete', status: 'denied', expiresAt: NOW + 1000 })] },
        { userGrants: [makeGrant({ grantId: 'g1', permission: 'admin.users.delete', status: '', active: true, expiresAt: NOW + 1000 })] },
        { userGrants: [makeGrant({ grantId: 'g1', permission: 'admin.users.delete', status: '', active: false, expiresAt: NOW + 1000 })] },
        { userGrants: [makeGrant({ grantId: 'g1', action: 'admin.users.delete', status: 'approved', expiresAt: NOW + 1000 })] },
        { userGrants: [makeGrant({ grantId: 'g1', permissions: ['admin:*'], status: 'approved', expiresAt: NOW + 1000 })] },
        { userGrants: [makeGrant({ grantId: 'g1', permissions: ['admin.users.*'], status: 'approved', expiresAt: NOW + 1000 })] },
        { userGrants: [makeGrant({ grantId: 'g1', permission: 'admin.users.delete', status: 'approved', expiresAt: 1_700_000_100 })] },
        { userGrants: [makeGrant({ grantId: 'g1', permission: 'admin.users.delete', status: 'approved', expiresAt: 1_699_999_999 })] },
        { userGrants: [makeGrant({ grantId: 'g1', permission: 'admin.users.delete', status: 'approved', expiresAt: NOW + 1 })] },
        { userGrants: [makeGrant({ grantId: 'g1', permission: 'admin.users.delete', status: 'approved', expiresAt: NOW })] },
        { userGrants: [makeGrant({ grantId: 'g1', permission: 'admin.users.delete', status: 'approved', expiresAt: 0 })] },
        { userGrants: [makeGrant({ grantId: 'g1', permission: 'other:perm', status: 'approved', expiresAt: NOW + 1000 })] },
        {
            userGrants: [makeGrant({ grantId: 'ug', permission: 'admin.users.delete', status: 'approved', expiresAt: NOW + 1000 })],
            authSessionGrants: [makeGrant({ grantId: 'sg', permission: 'admin.users.delete', status: 'approved', expiresAt: NOW + 1000 })],
        },
        {
            userGrants: [makeGrant({ grantId: 'ug', permission: 'admin.users.delete', status: 'approved', expiresAt: NOW + 1000 })],
            authSessionGrants: [],
        },
        {
            userGrants: [makeGrant({ grantId: 'ug', permission: 'admin.users.delete', status: 'approved', expiresAt: NOW + 1000 })],
            authSessionGrants: [makeGrant({ grantId: 'sg', permission: 'other', status: 'approved', expiresAt: NOW + 1000 })],
        },
        {
            userGrants: [makeGrant({ grantId: 'ug', permission: 'admin.users.delete', status: 'approved', expiresAt: NOW + 1000 })],
            authSessionGrants: [makeGrant({ grantId: 'sg', permission: 'admin.users.delete', status: 'approved', expiresAt: NOW + 1000 })],
        },
    ];
    for (const variant of grantVariants) add('evaluateAuthorization', { ...jitBase, ...variant });
    add('evaluateAuthorization', { ...jitBase, jitAccessEnabled: false });
    add('evaluateAuthorization', { ...jitBase, approvalRequiredFor: [] });
    add('evaluateAuthorization', { ...jitBase, approvalRequiredFor: ['custom:*'], policies: [makePolicy({ method: 'POST', path: '/api/jit-test', permission: 'custom:thing', role: '' })] });
    add('evaluateAuthorization', { ...jitBase, policies: [makePolicy({ method: 'POST', path: '/api/jit-test', permission: '', role: '' })] });
}

// ---------------------------------------------------------------------------
// Resource authorization vectors
// ---------------------------------------------------------------------------
function makeActor(over = {}) {
    return {
        _id: '', id: '', userId: '', isAdmin: false, role: '',
        roles: [], adminRoles: [], tenantId: '', storeId: '', sellerId: '',
        ...over,
    };
}
function makeResource(over = {}) {
    return {
        present: true,
        ownerId: '', userId: '', tenantId: '', storeId: '', sellerId: '',
        ...over,
    };
}
function addResource(over = {}) {
    add('evaluateResourceAuthorization', {
        actor: makeActor(over.actor),
        resource: makeResource(over.resource),
        action: over.action ?? 'read',
        requiredRole: over.requiredRole ?? '',
        allowOwner: over.allowOwner ?? true,
        allowAdmin: over.allowAdmin ?? false,
        requireTenantMatch: over.requireTenantMatch ?? false,
    });
}
{
    addResource({ actor: {} });
    addResource({ actor: { _id: 'u1' }, resource: { present: false } });
    addResource({ actor: { _id: 'u1' }, resource: { ownerId: 'u1' } });
    addResource({ actor: { _id: 'u1' }, resource: { ownerId: 'u2' } });
    addResource({ actor: { _id: 'u1' }, resource: { ownerId: '' } });
    addResource({ actor: { _id: 'u1' }, resource: { userId: 'u1' } });
    addResource({ actor: { _id: 'u1' }, resource: { ownerId: 'u2', userId: 'u1' } });
    addResource({ actor: { id: 'u1', userId: 'u2' }, resource: { ownerId: 'u2' } });
    addResource({ actor: { _id: ' ', id: 'u1' }, resource: { ownerId: 'u1' } });
    addResource({ actor: { _id: 'u1' }, resource: { ownerId: 'u1' }, allowOwner: false });
    addResource({ actor: { _id: 'u1' }, resource: { ownerId: 'u2' }, allowAdmin: true, actorIsAdmin: true });
    addResource({ actor: { _id: 'u1', isAdmin: true }, resource: { ownerId: 'u2' }, allowAdmin: true });
    addResource({ actor: { _id: 'u1', isAdmin: true }, resource: { ownerId: 'u2' }, allowAdmin: false });
    addResource({ actor: { _id: 'u1', role: 'admin' }, resource: { ownerId: 'u2' }, allowAdmin: true });
    addResource({ actor: { _id: 'u1', roles: ['ADMIN'] }, resource: { ownerId: 'u2' }, allowAdmin: true });
    addResource({ actor: { _id: 'u1', adminRoles: ['admin'] }, resource: { ownerId: 'u2' }, allowAdmin: true });
    addResource({ actor: { _id: 'u1', role: 'support', roles: ['admin'] }, resource: { ownerId: 'u2' }, allowAdmin: true });
    addResource({ actor: { _id: 'u1' }, resource: { ownerId: 'u2' }, requiredRole: 'admin' });
    addResource({ actor: { _id: 'u1', isAdmin: true }, resource: { ownerId: 'u2' }, requiredRole: 'admin' });
    addResource({ actor: { _id: 'u1', roles: ['ADMIN'] }, resource: { ownerId: 'u2' }, requiredRole: 'admin' });
    addResource({ actor: { _id: 'u1', adminRoles: ['admin'] }, resource: { ownerId: 'u2' }, requiredRole: 'admin' });
    addResource({ actor: { _id: 'u1', role: '  ADMIN ' }, resource: { ownerId: 'u2' }, requiredRole: 'admin' });
    addResource({ actor: { _id: 'u1' }, resource: { ownerId: 'u2' }, requiredRole: '  ' });
    addResource({ actor: { _id: 'u1' }, resource: { ownerId: 'u2' }, requiredRole: 'support' });
    addResource({ actor: { _id: 'u1', roles: ['support'] }, resource: { ownerId: 'u2' }, requiredRole: 'support' });
    addResource({
        actor: { _id: 'u1', tenantId: 't1' },
        resource: { ownerId: 'u1', tenantId: 't2' },
        requireTenantMatch: true,
    });
    addResource({
        actor: { _id: 'u1', tenantId: 't1' },
        resource: { ownerId: 'u1', tenantId: 't1' },
        requireTenantMatch: true,
    });
    addResource({
        actor: { _id: 'u1', tenantId: 't1' },
        resource: { ownerId: 'u1', tenantId: '' },
        requireTenantMatch: true,
    });
    addResource({
        actor: { _id: 'u1', storeId: 's1' },
        resource: { ownerId: 'u1', sellerId: 's1' },
        requireTenantMatch: true,
    });
    addResource({
        actor: { _id: 'u1', tenantId: 't1', storeId: 's1' },
        resource: { ownerId: 'u1', tenantId: 't2', storeId: 's1' },
        requireTenantMatch: true,
    });
    addResource({
        actor: { _id: 'u1' },
        resource: { ownerId: 'u1', tenantId: 't1' },
        requireTenantMatch: false,
    });

    // Deterministic random grid.
    const ids = ['', ' ', 'u1', 'u2', 'U1'];
    const tenants = ['', ' ', 't1', 't2', 'T1'];
    const roles = ['', 'user', 'admin', 'support', ' ADMIN ', 'seller'];
    const roleLists = [[], ['admin'], ['support'], ['ADMIN'], ['seller'], ['user', 'admin']];
    const requiredRoles = ['', 'admin', 'support', 'user', ' ADMIN '];
    for (let i = 0; i < 260; i++) {
        addResource({
            actor: {
                _id: pick(ids),
                id: pick(ids),
                userId: pick(ids),
                isAdmin: bool(),
                role: pick(roles),
                roles: pick(roleLists),
                adminRoles: pick(roleLists),
                tenantId: pick(tenants),
                storeId: pick(tenants),
                sellerId: pick(tenants),
            },
            resource: {
                present: rand() < 0.9,
                ownerId: pick(ids),
                userId: pick(ids),
                tenantId: pick(tenants),
                storeId: pick(tenants),
                sellerId: pick(tenants),
            },
            action: pick(['read', 'write', 'delete', '']),
            requiredRole: pick(requiredRoles),
            allowOwner: bool(),
            allowAdmin: bool(),
            requireTenantMatch: bool(),
        });
    }
}

// ---------------------------------------------------------------------------
// Resource service verification vectors
// ---------------------------------------------------------------------------
function makeServiceActor(over = {}) {
    return {
        _id: '', id: '', userId: '', isAdmin: false,
        role: '', roles: [], adminRoles: [], tenantId: '', ...over,
    };
}
function makeServiceResource(over = {}) {
    return {
        deleted: false, disabled: false, state: '',
        ownerId: '', userId: '', sellerId: '', tenantId: '', tenant: '',
        isPublic: false, visibility: '',
        ...over,
    };
}
function addService(over = {}) {
    add('verifyResourceAuthorization', {
        actor: makeServiceActor(over.actor),
        resource: makeServiceResource(over.resource),
        tenantId: over.tenantId ?? '',
        resourceOwnerId: over.resourceOwnerId ?? '',
        requiredRole: over.requiredRole ?? '',
        allowAdminOverride: over.allowAdminOverride ?? true,
        supportRedaction: over.supportRedaction ?? true,
        resourceSensitivity: over.resourceSensitivity ?? 'medium',
        requireTenantMatch: over.requireTenantMatch ?? true,
    });
}
{
    addService({});
    addService({ actor: { _id: 'u1' }, resource: { deleted: true } });
    addService({ actor: { _id: 'u1' }, resource: { disabled: true } });
    addService({ actor: { _id: 'u1' }, resource: { state: 'deleted' } });
    addService({ actor: { _id: 'u1' }, resource: { state: 'disabled' } });
    addService({ actor: { _id: 'u1' }, resource: { state: 'DELETED' } });
    addService({ actor: { _id: 'u1' }, requiredRole: 'admin' });
    addService({ actor: { _id: 'u1', role: ' ADMIN ' }, requiredRole: 'admin' });
    addService({ actor: { _id: 'u1', roles: ['Support'] }, requiredRole: 'support' });
    addService({ actor: { _id: 'u1' }, requiredRole: '  ' });
    addService({ actor: { _id: 'u1', tenantId: 't1' }, resource: { tenantId: 't2' } });
    addService({ actor: { _id: 'u1' }, tenantId: 't1', resource: { tenantId: 't2' } });
    addService({ actor: { _id: 'u1', tenantId: 't1' }, resource: { tenant: 't2' } });
    addService({ actor: { _id: 'u1', tenantId: 't1' }, resource: { tenant: 't1' } });
    addService({ actor: { _id: 'u1', tenantId: 't1' }, resource: {} });
    addService({ actor: { _id: 'u1' }, resource: { tenantId: 't1' } });
    // Strict tenant matching requires both tenants; opting out skips the check.
    addService({ actor: { _id: 'u1' }, resource: { ownerId: 'u1' } });
    addService({ actor: { _id: 'u1' }, resource: { ownerId: 'u1' }, requireTenantMatch: false });
    addService({ actor: { _id: 'u1' }, resourceOwnerId: 'u1' });
    addService({ actor: { _id: 'u1' }, resourceOwnerId: 'u1', requireTenantMatch: false });
    addService({ actor: { _id: 'u1', tenantId: 't1' }, resource: { ownerId: 'u1', tenantId: 't1' } });
    addService({ actor: { _id: 'u1', tenantId: 't1' }, resource: { ownerId: 'u1', tenantId: '' }, requireTenantMatch: false });
    addService({ actor: { _id: 'u1' }, resource: { ownerId: 'u1' }, supportRedaction: true, resourceSensitivity: 'high', requireTenantMatch: false });
    addService({ actor: { _id: 'u1', role: ' Support ' }, resource: { ownerId: 'u2' }, resourceSensitivity: 'critical', requireTenantMatch: false });
    addService({ actor: { _id: 'u1', role: 'support' }, resource: { ownerId: 'u2' }, supportRedaction: false, requireTenantMatch: false });
    addService({ actor: { _id: 'u1', role: 'support' }, resource: { ownerId: 'u2' }, allowAdminOverride: true, requireTenantMatch: false });
    addService({ actor: { _id: 'u1', role: ' ADMIN ' }, resource: { ownerId: 'u2' }, requireTenantMatch: false });
    addService({ actor: { _id: 'u1', role: 'admin' }, resource: { ownerId: 'u2' }, allowAdminOverride: false, requireTenantMatch: false });
    addService({ actor: { _id: 'u1', role: 'admin' }, resource: { ownerId: 'u2' }, supportRedaction: true, requireTenantMatch: false });
    addService({ actor: { _id: 'u1' }, resource: { ownerId: 'u2' }, requireTenantMatch: false });
    // Admin override recognizes isAdmin / roles / adminRoles.
    addService({ actor: { _id: 'u1', isAdmin: true }, resource: { ownerId: 'u2' }, requireTenantMatch: false });
    addService({ actor: { _id: 'u1', roles: [' ADMIN '] }, resource: { ownerId: 'u2' }, requireTenantMatch: false });
    addService({ actor: { _id: 'u1', adminRoles: ['admin'] }, resource: { ownerId: 'u2' }, requireTenantMatch: false });
    addService({ actor: { _id: 'u1', isAdmin: true }, resource: { ownerId: 'u2' }, allowAdminOverride: false, requireTenantMatch: false });
    // Unowned resources are denied unless explicitly public.
    addService({ actor: { _id: 'u1' }, resource: {}, requireTenantMatch: false });
    addService({ actor: { _id: 'u1' }, resource: { isPublic: false, visibility: '' }, requireTenantMatch: false });
    addService({ actor: { _id: 'u1' }, resource: { visibility: 'private' }, requireTenantMatch: false });
    addService({ actor: { _id: 'u1' }, resource: { isPublic: true }, requireTenantMatch: false });
    addService({ actor: { _id: 'u1' }, resource: { visibility: 'public' }, requireTenantMatch: false });
    addService({ actor: { _id: 'u1' }, resource: { visibility: ' PUBLIC ' }, requireTenantMatch: false });
    addService({ actor: { _id: 'u1' }, resource: { isPublic: true, ownerId: 'u2' }, requireTenantMatch: false });
    addService({ actor: { _id: 'u1' }, resource: { isPublic: true, deleted: true }, requireTenantMatch: false });
    addService({ actor: { _id: 'u1', tenantId: 't1' }, resource: { isPublic: true, tenantId: 't2' } });
    addService({ actor: { _id: 'u1' }, resource: { isPublic: true, tenantId: 't1' } });
    addService({ actor: { _id: 'u1' }, resource: { isPublic: true }, requireTenantMatch: false, supportRedaction: false });
    addService({ actor: { _id: 'u1', role: 'support' }, resource: { isPublic: true }, requireTenantMatch: false });
    addService({ actor: { _id: 'u1', role: 'admin' }, resource: { isPublic: true }, requireTenantMatch: false });
    addService({ actor: { _id: 'u1' }, resource: { ownerId: 'u1' }, requiredRole: 'admin', requireTenantMatch: false });
    addService({ actor: { _id: 'u1', role: 'admin' }, resource: { ownerId: 'u1' }, requiredRole: 'admin', requireTenantMatch: false });
    addService({ actor: { _id: 'u1', isAdmin: true }, resource: { ownerId: 'u2' }, requiredRole: 'admin', requireTenantMatch: false });
    addService({ actor: { _id: 'u1', roles: ['admin'] }, resource: { ownerId: 'u2' }, requiredRole: 'admin', requireTenantMatch: false });
    addService({ actor: { _id: 'u1', adminRoles: ['admin'] }, resource: { ownerId: 'u2' }, requiredRole: 'admin', requireTenantMatch: false });
    addService({ actor: { _id: ' u1 ' }, resourceOwnerId: 'u1', requireTenantMatch: false });
    addService({ actor: { _id: ' ' }, resource: {} });
    addService({ actor: { _id: 'u1' }, resource: { ownerId: 'u2', tenantId: 't1' }, tenantId: 't2' });

    const ids = ['', ' ', 'u1', 'u2', ' u1 '];
    const tenants = ['', ' ', 't1', 't2'];
    const roles = ['', 'user', 'admin', ' ADMIN ', 'support', ' Support ', 'seller'];
    const roleLists = [[], ['admin'], ['support'], [' ADMIN '], ['user', 'admin']];
    for (let i = 0; i < 260; i++) {
        addService({
            actor: {
                _id: pick(ids), id: pick(ids), userId: pick(ids),
                isAdmin: bool(),
                role: pick(roles), roles: pick(roleLists), adminRoles: pick(roleLists),
                tenantId: pick(tenants),
            },
            resource: {
                deleted: rand() < 0.1, disabled: rand() < 0.1,
                state: pick(['', 'active', 'deleted', 'disabled', 'DELETED']),
                ownerId: pick(ids), userId: pick(ids), sellerId: pick(ids),
                tenantId: pick(tenants), tenant: pick(tenants),
                isPublic: rand() < 0.15,
                visibility: pick(['', 'public', ' PUBLIC ', 'private', ' ']),
            },
            tenantId: pick(tenants),
            resourceOwnerId: pick(ids),
            requiredRole: pick(['', 'admin', 'support', 'user']),
            allowAdminOverride: bool(),
            supportRedaction: bool(),
            resourceSensitivity: pick(['low', 'medium', 'high', 'critical', '']),
            requireTenantMatch: rand() < 0.7,
        });
    }
}

// ---------------------------------------------------------------------------
// Auth Shield PDP vectors
// ---------------------------------------------------------------------------
function makeGuard(over = {}) {
    return { ok: true, replayed: false, reasons: [], ...over };
}
function makePdp(over = {}) {
    return {
        identityResult: {
            ok: true,
            reasons: [],
            identity: { userId: '', roles: [], hasAdminRole: false },
            ...(over.identityResult || {}),
        },
        replay: makeGuard(over.replay),
        dpop: makeGuard(over.dpop),
        device: makeGuard(over.device),
        relationship: { allowed: true, reason: '', ...(over.relationship || {}) },
        risk: { level: 'low', ...(over.risk || {}) },
        stepUp: { enabled: false, fresh: false, requiredByPolicy: false, ...(over.stepUp || {}) },
        action: over.action ?? '',
        sensitivity: over.sensitivity ?? 'medium',
        policyFailure: over.policyFailure ?? false,
    };
}
function addPdp(over = {}) {
    add('pdpDecide', makePdp(over));
}
{
    // Curated branch coverage.
    const baseReasonsVariants = [
        [], ['', 'r1', 'r1', ''], ['identity_missing'], ['account_suspended'],
        ['identity_unverified'], ['tenant_mismatch'], ['r1', 'r2'],
    ];
    for (const reasons of baseReasonsVariants) {
        addPdp({ identityResult: { reasons: [...reasons, 'identity_missing'] } });
    }
    for (const reason of ['account_suspended', 'account_disabled', 'account_', 'ACCOUNT_X', 'xaccount_y', '']) {
        addPdp({ identityResult: { reasons: [reason, 'r1', 'r1'] } });
    }
    for (const sensitivity of ['low', 'medium', 'high', 'critical', 'HIGH', ' high ', 'unknown', 'toString']) {
        for (const enabled of [false, true]) {
            addPdp({
                identityResult: { reasons: ['identity_unverified', 'r1', 'r1'] },
                sensitivity,
                stepUp: { enabled },
            });
        }
    }
    for (const reason of ['tenant_mismatch', 'Tenant_Mismatch', 'other', '']) {
        addPdp({ relationship: { allowed: false, reason } });
    }
    for (const replayed of [false, true]) {
        for (const reasons of [[], [''], ['', 'r2'], ['r1', 'r2'], ['r1', 'r1']]) {
            addPdp({ replay: { ok: false, replayed, reasons }, identityResult: { reasons: ['base'] } });
        }
    }
    for (const reasons of [[], [''], ['', 'r2'], ['r1', 'r2']]) {
        addPdp({ dpop: { ok: false, reasons }, identityResult: { reasons: ['base'] } });
        addPdp({ device: { ok: false, reasons }, identityResult: { reasons: ['base'] } });
    }
    for (const requiredByPolicy of [false, true]) {
        for (const enabled of [false, true]) {
            for (const fresh of [false, true]) {
                addPdp({
                    stepUp: { requiredByPolicy, enabled, fresh },
                    relationship: { allowed: false, reason: '' },
                });
            }
        }
    }
    for (const action of [
        'admin.users.delete', 'security.config', 'ADMIN.X', ' admin.x ', 'admin:x',
        'admin.', 'security.', 'auth.login', 'payment.refund', ' admin.x!',
    ]) {
        for (const hasAdminRole of [false, true]) {
            addPdp({
                action,
                identityResult: { identity: { userId: 'u1', roles: [], hasAdminRole } },
            });
        }
    }
    for (const sensitivity of ['low', 'medium', 'high', 'critical', 'CRITICAL', 'critical ']) {
        for (const policyFailure of [false, true]) {
            addPdp({ policyFailure, sensitivity });
        }
    }
    for (const level of ['low', 'medium', 'high', 'critical', 'unknown', 'HIGH']) {
        for (const sensitivity of ['low', 'high', 'critical', 'HIGH']) {
            for (const enabled of [false, true]) {
                addPdp({ risk: { level }, sensitivity, stepUp: { enabled } });
            }
        }
    }
    // Final allow + base reason normalization.
    addPdp({ identityResult: { reasons: ['', 'r1', 'r1', 'r2', ''] } });

    // Random combinations.
    const reasonPool = [
        '', 'r1', 'r2', 'identity_missing', 'account_suspended', 'account_disabled',
        'identity_unverified', 'tenant_mismatch',
    ];
    const reasonArrays = [
        [], [''], ['r1'], ['r1', 'r1'], ['', 'r1', 'r2'], ['r1', ''], ['r1', 'r2', 'r1'],
    ];
    const actions = [
        '', 'admin.users.delete', 'security.config', 'auth.login', 'payment.refund',
        'order.read', 'ADMIN.X', ' admin.x ', 'review.write',
    ];
    const sensitivities = ['low', 'medium', 'high', 'critical', 'HIGH', 'critical ', 'unknown'];
    for (let i = 0; i < 280; i++) {
        const identityReasons = reasonArrays[Math.floor(rand() * reasonArrays.length)].slice();
        if (rand() < 0.2) identityReasons.push(pick(reasonPool));
        addPdp({
            identityResult: {
                ok: bool(),
                reasons: identityReasons,
                identity: {
                    userId: pick(['', 'u1']),
                    roles: pick([[], ['admin'], ['support']]),
                    hasAdminRole: bool(),
                },
            },
            replay: { ok: bool() || rand() < 0.5, replayed: bool(), reasons: pick(reasonArrays) },
            dpop: { ok: bool() || rand() < 0.5, replayed: bool(), reasons: pick(reasonArrays) },
            device: { ok: bool() || rand() < 0.5, replayed: bool(), reasons: pick(reasonArrays) },
            relationship: {
                allowed: bool() || rand() < 0.5,
                reason: pick(['', 'tenant_mismatch', 'custom_reason', ' ', 'Tenant_Mismatch']),
            },
            risk: { level: pick(['low', 'medium', 'high', 'critical', 'unknown']) },
            stepUp: { enabled: bool(), fresh: bool(), requiredByPolicy: bool() },
            action: pick(actions),
            sensitivity: pick(sensitivities),
            policyFailure: bool(),
        });
    }
}

// ---------------------------------------------------------------------------
// Relationship authorization vectors
// ---------------------------------------------------------------------------
function makeRelResource(over = {}) {
    return {
        resourceType: '', ownerId: '', userId: '', buyerId: '', sellerId: '', tenantId: '',
        ...over,
    };
}
function addRel(over = {}) {
    add('relationshipCan', {
        identity: {
            userId: '', roles: [], hasAdminRole: false, tenantId: '',
            ...(over.identity || {}),
        },
        action: over.action ?? '',
        resource: over.resource === undefined ? makeRelResource() : over.resource,
        context: { allowAuthenticatedWithoutResource: false, ...(over.context || {}) },
    });
}
{
    addRel({});
    addRel({ identity: { userId: 'u1' }, resource: null });
    addRel({ identity: { userId: 'u1' }, resource: null, context: { allowAuthenticatedWithoutResource: true } });
    addRel({ identity: { userId: 'u1', tenantId: 't1' }, resource: { tenantId: 't2' } });
    addRel({ identity: { userId: 'u1', tenantId: 't1' }, resource: { tenantId: 't1' } });
    addRel({ identity: { userId: 'u1', tenantId: 't1' }, resource: {} });
    addRel({ identity: { userId: 'u1' }, resource: { tenantId: 't2' } });
    addRel({ identity: { userId: 'u1', tenantId: ' ' }, resource: { tenantId: ' ' } });
    addRel({
        identity: { userId: 'u1', roles: ['support'] },
        action: 'payment.refund',
        resource: { ownerId: 'u1' },
    });
    addRel({
        identity: { userId: 'u1', roles: ['support'], hasAdminRole: true },
        action: 'payment.refund',
        resource: { ownerId: 'u2' },
    });
    addRel({
        identity: { userId: 'u1', roles: ['support'], hasAdminRole: true },
        action: 'payment.refund',
        resource: { ownerId: 'u2' },
    });
    for (const action of ['admin.users.delete', 'security.config', 'ADMIN.X', ' admin.x ']) {
        for (const admin of [
            { hasAdminRole: true },
            { roles: ['admin'] },
            { roles: [' ADMIN '] },
            {},
        ]) {
            addRel({ identity: { userId: 'u1', ...admin }, action, resource: {} });
        }
    }
    for (const ownerId of ['', 'u1', 'u2']) {
        for (const admin of [{}, { hasAdminRole: true }]) {
            addRel({
                identity: { userId: 'u1', ...admin },
                action: 'auth.session.read',
                resource: { ownerId },
            });
        }
    }
    for (const action of ['payment.capture', 'order.read', 'listing.update', 'review.write', 'upload.create', 'other.action']) {
        for (const resource of [
            { ownerId: 'u1' },
            { userId: 'u1' },
            { buyerId: 'u1' },
            { sellerId: 'u1' },
            { ownerId: 'u2' },
            { resourceType: 'payment' },
            { resourceType: 'refund' },
        ]) {
            for (const admin of [{}, { hasAdminRole: true }]) {
                addRel({ identity: { userId: 'u1', ...admin }, action, resource });
            }
        }
    }
    addRel({
        identity: { userId: 'u1' },
        action: 'unknown.action',
        resource: { ownerId: 'u2' },
        context: { allowAuthenticatedWithoutResource: true },
    });
    addRel({
        identity: { userId: 'u1', roles: ['support'] },
        action: 'payment.refund.x',
        resource: { buyerId: 'u1' },
    });
    addRel({
        identity: { userId: ' u1 ' },
        action: 'payment.refund',
        resource: { ownerId: 'u1' },
    });

    const ids = ['', ' ', 'u1', 'u2', ' u1 '];
    const tenants = ['', ' ', 't1', 't2'];
    const actions = [
        '', 'admin.users.delete', 'security.config', 'auth.session.read',
        'payment.capture', 'payment.refund', 'order.read', 'listing.update',
        'review.write', 'upload.create', 'unknown.action', 'ADMIN.X', ' admin.x ',
    ];
    const roleLists = [[], ['support'], ['admin'], [' ADMIN '], ['user', 'support']];
    for (let i = 0; i < 280; i++) {
        addRel({
            identity: {
                userId: pick(ids),
                roles: pick(roleLists),
                hasAdminRole: bool(),
                tenantId: pick(tenants),
            },
            action: pick(actions),
            resource: rand() < 0.08 ? null : {
                resourceType: pick(['', 'payment', 'refund', 'order', 'listing']),
                ownerId: pick(ids),
                userId: pick(ids),
                buyerId: pick(ids),
                sellerId: pick(ids),
                tenantId: pick(tenants),
            },
            context: { allowAuthenticatedWithoutResource: bool() },
        });
    }
}

// ---------------------------------------------------------------------------
// Sensitive action policy vectors
// ---------------------------------------------------------------------------
function makeDevice(over = {}) {
    const entry = {
        method: 'webauthn',
        webauthnCredentialIdBase64Url: 'cred-1',
        credentialId: '',
        revokedAt: '',
        expiresAt: 0,
        credentialScope: 'admin',
        adminEligibility: 'verified',
        webauthnUserVerified: true,
        webauthnUserVerification: '',
        ...over,
    };
    if (entry.webauthnUserVerified === undefined) delete entry.webauthnUserVerified;
    return entry;
}
function makeSensConfig(over = {}) {
    return {
        enabled: true,
        rollbackEnabled: false,
        production: false,
        requireWebAuthnForAdminStateChanges: false,
        requireWebAuthnForAdminSecurityChanges: false,
        adminBreakGlassEnabled: false,
        recentAuthWindowMinutes: 15,
        ...over,
    };
}
function makeSensActor(over = {}) {
    return {
        _id: '', id: '', userId: '',
        isAdmin: false, role: '', roles: [], adminRoles: [],
        trustedDevices: [], amr: [], webAuthnStepUpUntil: 0,
        ...over,
    };
}
function makeSensContext(over = {}) {
    const context = {
        authAgeSeconds: undefined,
        recentAuth: false,
        authFresh: false,
        stepUpFresh: false,
        webAuthnStepUpFresh: false,
        freshWebAuthnStepUp: false,
        webAuthnStepUpUntil: 0,
        authMethod: '',
        deviceMethod: '',
        amr: [],
        breakGlass: false,
        ...over,
    };
    if (context.authAgeSeconds === undefined) delete context.authAgeSeconds;
    return context;
}
function addSensitive(over = {}) {
    add('evaluateSensitiveActionPolicy', {
        action: over.action ?? 'test.action',
        category: over.category ?? 'ORDER_STATUS_CHANGE',
        riskLevel: over.riskLevel ?? 'low',
        actor: makeSensActor(over.actor),
        context: makeSensContext(over.context),
        config: makeSensConfig(over.config),
        resourceType: over.resourceType ?? '',
        resourceTypeHint: over.resourceTypeHint ?? '',
        now: over.now ?? NOW,
    });
}
{
    const categories = [
        ...Object.values(sensitiveConfigModule.SENSITIVE_ACTION_CATEGORIES),
        '',
        'UNKNOWN_CATEGORY',
    ];

    // Category x config matrix, fully satisfied to exercise requiredAssurance.
    for (const category of categories) {
        for (const isAdmin of [false, true]) {
            for (const stateChanges of [false, true]) {
                for (const securityChanges of [false, true]) {
                    addSensitive({
                        category,
                        actor: {
                            _id: 'u1',
                            isAdmin,
                            role: isAdmin ? 'admin' : 'user',
                            roles: isAdmin ? ['admin'] : ['user'],
                            trustedDevices: [makeDevice()],
                        },
                        context: { recentAuth: true, webAuthnStepUpFresh: true },
                        config: {
                            requireWebAuthnForAdminStateChanges: stateChanges,
                            requireWebAuthnForAdminSecurityChanges: securityChanges,
                        },
                    });
                }
            }
        }
    }

    // Disabled / rollback precedence and resourceType behavior.
    for (const config of [
        { enabled: false },
        { rollbackEnabled: true },
        { enabled: false, rollbackEnabled: true },
    ]) {
        for (const resourceType of ['', 'payment']) {
            addSensitive({
                category: 'PAYMENT_REFUND',
                actor: { _id: 'u1', isAdmin: true, role: 'admin' },
                config,
                resourceType,
                resourceTypeHint: 'hint',
            });
        }
    }

    // Authentication / actor id fallback.
    for (const actor of [
        {},
        { _id: '', id: '', userId: '' },
        { _id: ' ', id: 'u2' },
        { id: 'u2' },
        { userId: 'u3' },
        { _id: 'u1' },
    ]) {
        addSensitive({ actor, context: { recentAuth: true } });
    }

    // Admin assurance via isAdmin / role / roles / adminRoles.
    for (const actor of [
        { _id: 'u1' },
        { _id: 'u1', isAdmin: true },
        { _id: 'u1', role: 'admin' },
        { _id: 'u1', roles: [' ADMIN '] },
        { _id: 'u1', adminRoles: ['admin'] },
        { _id: 'u1', role: 'support', adminRoles: ['super_admin'] },
        { _id: 'u1', roles: ['admin'], isAdmin: false, trustedDevices: [makeDevice({ credentialScope: '', adminEligibility: '' })] },
    ]) {
        addSensitive({
            category: 'ADMIN_STATE_CHANGE',
            actor,
            context: { recentAuth: true, webAuthnStepUpFresh: true },
        });
    }

    // Recent-auth sources and age boundaries.
    for (const context of [
        { recentAuth: true },
        { authFresh: true },
        { stepUpFresh: true },
        { webAuthnStepUpFresh: true },
        { authAgeSeconds: 0 },
        { authAgeSeconds: 1 },
        { authAgeSeconds: 899 },
        { authAgeSeconds: 900 },
        { authAgeSeconds: 901 },
        { authAgeSeconds: -1 },
        {},
    ]) {
        addSensitive({
            category: 'PAYMENT_REFUND',
            actor: { _id: 'u1', role: 'user' },
            context,
            config: { recentAuthWindowMinutes: 15 },
        });
    }
    for (const minutes of [0, 1]) {
        for (const age of [-1, 0, 1, 59, 60, 61]) {
            addSensitive({
                category: 'PAYMENT_REFUND',
                actor: { _id: 'u1', role: 'user' },
                context: { authAgeSeconds: age },
                config: { recentAuthWindowMinutes: minutes },
            });
        }
    }

    // WebAuthn credential eligibility grid.
    const credentialEntries = [
        makeDevice(),
        makeDevice({ method: 'WEBAUTHN' }),
        makeDevice({ method: ' webauthn ' }),
        makeDevice({ method: 'passkey' }),
        makeDevice({ method: '' }),
        makeDevice({ method: '', webauthnCredentialIdBase64Url: '' }),
        makeDevice({ method: '', credentialId: 'cred-2' }),
        makeDevice({ method: 'passkey', webauthnCredentialIdBase64Url: '', credentialId: '' }),
        makeDevice({ revokedAt: '2024-01-01' }),
        makeDevice({ revokedAt: ' ' }),
        makeDevice({ expiresAt: NOW - 1 }),
        makeDevice({ expiresAt: NOW }),
        makeDevice({ expiresAt: NOW + 1 }),
        makeDevice({ expiresAt: 1000 }),
        makeDevice({ credentialScope: '' }),
        makeDevice({ credentialScope: ' ADMIN ' }),
        makeDevice({ adminEligibility: '' }),
        makeDevice({ adminEligibility: ' VERIFIED ' }),
        makeDevice({ webauthnUserVerified: false, webauthnUserVerification: 'required' }),
        makeDevice({ webauthnUserVerified: true, webauthnUserVerification: '' }),
        makeDevice({ webauthnUserVerified: undefined, webauthnUserVerification: 'required' }),
        makeDevice({ webauthnUserVerified: undefined, webauthnUserVerification: ' Required ' }),
        makeDevice({ webauthnUserVerified: undefined, webauthnUserVerification: '' }),
    ];
    for (const entry of credentialEntries) {
        for (const isAdmin of [true, false]) {
            addSensitive({
                category: 'ADMIN_STATE_CHANGE',
                actor: {
                    _id: 'u1',
                    isAdmin,
                    role: 'admin',
                    trustedDevices: [entry],
                },
                context: { recentAuth: true, webAuthnStepUpFresh: true },
                config: { requireWebAuthnForAdminStateChanges: true },
            });
        }
    }
    addSensitive({
        category: 'ADMIN_STATE_CHANGE',
        actor: { _id: 'u1', isAdmin: true, role: 'admin', trustedDevices: [] },
        context: { recentAuth: true, webAuthnStepUpFresh: true },
        config: { requireWebAuthnForAdminStateChanges: true, adminBreakGlassEnabled: true },
    });

    // Break-glass matrix.
    for (const enabled of [false, true]) {
        for (const breakGlass of [false, true]) {
            addSensitive({
                category: 'ADMIN_STATE_CHANGE',
                actor: { _id: 'u1', isAdmin: true, role: 'admin', trustedDevices: [] },
                context: { recentAuth: true, webAuthnStepUpFresh: true, breakGlass },
                config: {
                    requireWebAuthnForAdminStateChanges: true,
                    adminBreakGlassEnabled: enabled,
                },
            });
        }
    }

    // Fresh WebAuthn step-up grid.
    for (const flags of [
        { webAuthnStepUpFresh: true },
        { freshWebAuthnStepUp: true },
        {},
    ]) {
        for (const contextUntil of [0, NOW - 1, NOW, NOW + 1]) {
            for (const actorUntil of [0, NOW - 1, NOW, NOW + 1]) {
                for (const methods of [
                    {},
                    { authMethod: 'webauthn' },
                    { authMethod: 'PASSKEY' },
                    { deviceMethod: 'passkey' },
                    { amr: ['otp', 'webauthn'] },
                ]) {
                    addSensitive({
                        category: 'ADMIN_STATE_CHANGE',
                        actor: {
                            _id: 'u1', isAdmin: true, role: 'admin',
                            trustedDevices: [makeDevice()],
                            amr: [],
                            webAuthnStepUpUntil: actorUntil,
                        },
                        context: {
                            recentAuth: true,
                            webAuthnStepUpUntil: contextUntil,
                            ...flags,
                            ...methods,
                        },
                        config: { requireWebAuthnForAdminStateChanges: true },
                    });
                }
            }
        }
    }
    for (const amr of [[], ['webauthn'], ['passkey'], ['otp', 'passkey']]) {
        addSensitive({
            category: 'ADMIN_STATE_CHANGE',
            actor: {
                _id: 'u1', isAdmin: true, role: 'admin',
                trustedDevices: [makeDevice()], amr,
            },
            context: { recentAuth: true },
            config: { requireWebAuthnForAdminStateChanges: true },
        });
    }

    // Production fail-closed / resourceType fallback. Unknown categories must
    // deny in production even when every assurance guard is satisfied.
    for (const category of [
        'ADMIN_USER_MANAGEMENT', 'ADMIN_SECURITY_CONFIG_CHANGE', 'PAYMENT_REFUND',
        'ORDER_STATUS_CHANGE', '', 'UNKNOWN_CATEGORY',
    ]) {
        addSensitive({
            category,
            actor: {
                _id: 'u1', isAdmin: true, role: 'admin',
                trustedDevices: [makeDevice()],
            },
            context: { recentAuth: true, webAuthnStepUpFresh: true },
            config: { production: true, requireWebAuthnForAdminStateChanges: true, requireWebAuthnForAdminSecurityChanges: true },
            resourceType: '',
            resourceTypeHint: 'fallback_type',
        });
    }
    for (const [resourceType, resourceTypeHint] of [['', ''], ['', 'hint'], ['payment', 'hint'], [' ', 'hint']]) {
        addSensitive({
            category: 'ORDER_STATUS_CHANGE',
            actor: { _id: 'u1' },
            context: { recentAuth: true },
            resourceType,
            resourceTypeHint,
        });
    }

    // Random combinations.
    const categoryPool = [...categories];
    const devicePool = credentialEntries;
    for (let i = 0; i < 320; i++) {
        const category = pick(categoryPool);
        const isAdmin = bool();
        const actor = {
            _id: pick(['', ' ', 'u1']),
            id: pick(['', 'u2']),
            userId: pick(['', 'u3']),
            isAdmin,
            role: pick(['', 'user', 'admin', ' ADMIN ', 'support']),
            roles: pick([[], ['admin'], [' ADMIN '], ['user'], ['support']]),
            adminRoles: pick([[], ['admin'], ['super_admin']]),
            trustedDevices: rand() < 0.25 ? [] : [pick(devicePool)],
            amr: pick([[], ['webauthn'], ['passkey'], ['otp'], ['otp', 'webauthn']]),
            webAuthnStepUpUntil: pick([0, NOW - 1, NOW, NOW + 1]),
        };
        const context = {
            authAgeSeconds: pick([undefined, -1, 0, 1, 899, 900, 901, 3600]),
            recentAuth: bool(),
            authFresh: bool(),
            stepUpFresh: bool(),
            webAuthnStepUpFresh: bool(),
            freshWebAuthnStepUp: bool(),
            webAuthnStepUpUntil: pick([0, NOW - 1, NOW, NOW + 1]),
            authMethod: pick(['', 'webauthn', 'passkey', 'otp', 'PASSKEY']),
            deviceMethod: pick(['', 'webauthn', 'passkey', 'otp']),
            amr: pick([[], ['webauthn'], ['passkey'], ['otp']]),
            breakGlass: bool(),
        };
        addSensitive({
            action: pick(['test.action', 'admin.state.change', 'payment.refund.create', '']),
            category,
            riskLevel: pick(['low', 'medium', 'high', 'critical']),
            actor,
            context,
            config: {
                enabled: rand() < 0.9,
                rollbackEnabled: rand() < 0.15,
                production: bool(),
                requireWebAuthnForAdminStateChanges: bool(),
                requireWebAuthnForAdminSecurityChanges: bool(),
                adminBreakGlassEnabled: bool(),
                recentAuthWindowMinutes: pick([0, 1, 15, 30]),
            },
            resourceType: pick(['', 'payment', 'user']),
            resourceTypeHint: pick(['', 'user', 'hint']),
        });
    }
}

// 4. Run JS and Lean evaluators.
const realDateNow = Date.now;

function runJs(vector) {
    switch (vector.kind) {
    case 'evaluateAuthorization': {
        const authSession = Object.prototype.hasOwnProperty.call(vector, 'authSessionGrants')
            && Array.isArray(vector.authSessionGrants)
            ? { privilegedGrants: vector.authSessionGrants }
            : null;
        const userForJs = vector.user == null
            ? null
            : { ...vector.user, privilegedGrants: vector.userGrants ?? [] };
        const decision = authz.evaluateAuthorization({
            user: userForJs,
            method: vector.method ?? '',
            path: vector.path ?? '',
            policy: vector.policy ?? null,
            policies: Array.isArray(vector.policies) ? vector.policies : [],
            authSession,
            privilegedAccessPolicy: {
                jitAccessEnabled: vector.jitAccessEnabled === true,
                approvalRequiredFor: Array.isArray(vector.approvalRequiredFor)
                    ? vector.approvalRequiredFor
                    : DEFAULT_APPROVAL,
            },
            now: vector.now ?? 0,
        });
        return {
            allowed: decision.allowed,
            reason: decision.reason,
            code: decision.code,
            statusCode: decision.statusCode,
            message: decision.message,
            permission: decision.permission,
            role: decision.role,
            assurance: decision.assurance,
            jitRequired: decision.jitRequired,
            grantId: decision.grantId,
            policyPath: decision.policy?.path || '',
        };
    }
    case 'evaluateResourceAuthorization': {
        const resource = vector.resource?.present === false ? null : {
            present: true,
            ownerId: vector.resource?.ownerId ?? '',
            userId: vector.resource?.userId ?? '',
            tenantId: vector.resource?.tenantId ?? '',
            storeId: vector.resource?.storeId ?? '',
            sellerId: vector.resource?.sellerId ?? '',
        };
        return resourceAuthz.evaluateResourceAuthorization({
            actor: vector.actor ?? {},
            resource,
            action: vector.action ?? '',
            requiredRole: vector.requiredRole ?? '',
            allowOwner: vector.allowOwner ?? true,
            allowAdmin: vector.allowAdmin ?? false,
            requireTenantMatch: vector.requireTenantMatch ?? false,
        });
    }
    case 'verifyResourceAuthorization': {
        const decision = resourceService.verifyResourceAuthorization({
            actor: vector.actor ?? {},
            resource: vector.resource ?? {},
            tenantId: vector.tenantId ?? '',
            resourceOwnerId: vector.resourceOwnerId ?? '',
            requiredRole: vector.requiredRole ?? '',
            allowAdminOverride: vector.allowAdminOverride ?? true,
            supportRedaction: vector.supportRedaction ?? true,
            resourceSensitivity: vector.resourceSensitivity ?? 'medium',
            requireTenantMatch: vector.requireTenantMatch ?? true,
        });
        return {
            allowed: decision.allowed,
            reasonCode: decision.reasonCode,
            redacted: decision.redacted,
            auditRequired: decision.auditRequired,
            resourceSensitivity: decision.resourceSensitivity ?? '',
        };
    }
    case 'pdpDecide': {
        return pdp.decide({
            identityResult: {
                ok: vector.identityResult?.ok ?? true,
                reasons: vector.identityResult?.reasons ?? [],
                identity: vector.identityResult?.identity ?? {},
            },
            replay: {
                ok: vector.replay?.ok ?? true,
                replayed: vector.replay?.replayed ?? false,
                reasons: vector.replay?.reasons ?? [],
            },
            dpop: {
                ok: vector.dpop?.ok ?? true,
                replayed: vector.dpop?.replayed ?? false,
                reasons: vector.dpop?.reasons ?? [],
            },
            device: {
                ok: vector.device?.ok ?? true,
                replayed: vector.device?.replayed ?? false,
                reasons: vector.device?.reasons ?? [],
            },
            relationship: {
                allowed: vector.relationship?.allowed ?? true,
                reason: vector.relationship?.reason ?? '',
            },
            risk: { level: vector.risk?.level ?? 'low' },
            stepUp: {
                enabled: vector.stepUp?.enabled ?? false,
                fresh: vector.stepUp?.fresh ?? false,
                requiredByPolicy: vector.stepUp?.requiredByPolicy ?? false,
            },
            action: vector.action ?? '',
            sensitivity: vector.sensitivity ?? 'medium',
            policyFailure: vector.policyFailure ?? false,
        });
    }
    case 'relationshipCan': {
        const resource = vector.resource === null ? null : {
            type: vector.resource?.resourceType ?? '',
            ownerId: vector.resource?.ownerId ?? '',
            userId: vector.resource?.userId ?? '',
            buyerId: vector.resource?.buyerId ?? '',
            sellerId: vector.resource?.sellerId ?? '',
            tenantId: vector.resource?.tenantId ?? '',
        };
        return relationship.can(
            vector.identity ?? {},
            vector.action ?? '',
            resource,
            { allowAuthenticatedWithoutResource: vector.context?.allowAuthenticatedWithoutResource ?? false },
        );
    }
    case 'evaluateSensitiveActionPolicy': {
        const actor = vector.actor ?? {};
        const actorForJs = {
            _id: actor._id ?? '',
            id: actor.id ?? '',
            userId: actor.userId ?? '',
            isAdmin: actor.isAdmin ?? false,
            role: actor.role ?? '',
            roles: actor.roles ?? [],
            adminRoles: actor.adminRoles ?? [],
            trustedDevices: (actor.trustedDevices ?? []).map((entry) => {
                const copy = {
                    method: entry.method ?? '',
                    webauthnCredentialIdBase64Url: entry.webauthnCredentialIdBase64Url ?? '',
                    credentialId: entry.credentialId ?? '',
                    revokedAt: entry.revokedAt ?? '',
                    expiresAt: entry.expiresAt ?? 0,
                    credentialScope: entry.credentialScope ?? '',
                    adminEligibility: entry.adminEligibility ?? '',
                    webauthnUserVerification: entry.webauthnUserVerification ?? '',
                };
                if (entry.webauthnUserVerified === true || entry.webauthnUserVerified === false) {
                    copy.webauthnUserVerified = entry.webauthnUserVerified;
                }
                return copy;
            }),
            amr: actor.amr ?? [],
            webAuthnStepUpUntil: actor.webAuthnStepUpUntil ?? 0,
        };
        const context = vector.context ?? {};
        const contextForJs = {
            recentAuth: context.recentAuth ?? false,
            authFresh: context.authFresh ?? false,
            stepUpFresh: context.stepUpFresh ?? false,
            webAuthnStepUpFresh: context.webAuthnStepUpFresh ?? false,
            freshWebAuthnStepUp: context.freshWebAuthnStepUp ?? false,
            webAuthnStepUpUntil: context.webAuthnStepUpUntil ?? 0,
            authMethod: context.authMethod ?? '',
            deviceMethod: context.deviceMethod ?? '',
            amr: context.amr ?? [],
            breakGlass: context.breakGlass ?? false,
        };
        if (typeof context.authAgeSeconds === 'number') {
            contextForJs.authAgeSeconds = context.authAgeSeconds;
        }
        const config = vector.config ?? {};
        const configForJs = {
            enabled: config.enabled ?? true,
            rollbackEnabled: config.rollbackEnabled ?? false,
            production: config.production ?? false,
            requireWebAuthnForAdminStateChanges: config.requireWebAuthnForAdminStateChanges ?? false,
            requireWebAuthnForAdminSecurityChanges: config.requireWebAuthnForAdminSecurityChanges ?? false,
            adminBreakGlassEnabled: config.adminBreakGlassEnabled ?? false,
            recentAuthWindowMinutes: config.recentAuthWindowMinutes ?? 15,
        };
        const resource = vector.resourceTypeHint ? { type: vector.resourceTypeHint } : {};
        Date.now = () => vector.now ?? 0;
        try {
            return sensitive.evaluateSensitiveActionPolicy({
                action: vector.action ?? 'unknown',
                category: vector.category ?? '',
                riskLevel: vector.riskLevel ?? 'low',
                actor: actorForJs,
                context: contextForJs,
                resource,
                resourceType: vector.resourceType ?? '',
                config: configForJs,
                env: {},
            });
        } finally {
            Date.now = realDateNow;
        }
    }
    default:
        throw new Error(`unknown kind: ${vector.kind}`);
    }
}

// Execute Lean evaluator.
const exeName = process.platform === 'win32' ? 'aura-authz-eval.exe' : 'aura-authz-eval';
const exePath = path.join(leanDir, '.lake', 'build', 'bin', exeName);
const tempDir = mkdtempSync(path.join(tmpdir(), 'aura-lean-authz-'));
const inputPath = path.join(tempDir, 'vectors.jsonl');
try {
    writeFileSync(inputPath, `${vectors.map((v) => JSON.stringify(v)).join('\n')}\n`, 'utf8');
    const leanRun = runOrExit('lean evaluator', exePath, [inputPath]);
    const leanLines = leanRun.stdout.split(/\r?\n/).filter((line) => line.trim() !== '');
    if (leanLines.length !== vectors.length) {
        console.error(`[compare] output count mismatch: lean=${leanLines.length} vectors=${vectors.length}`);
        if (leanRun.stderr) console.error(leanRun.stderr);
        process.exit(1);
    }

    function deepEqual(a, b) {
        if (a === b) return true;
        if (typeof a !== typeof b) return false;
        if (a === null || b === null) return false;
        if (Array.isArray(a) || Array.isArray(b)) {
            if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
            return a.every((value, index) => deepEqual(value, b[index]));
        }
        if (typeof a === 'object') {
            const keysA = Object.keys(a).sort();
            const keysB = Object.keys(b).sort();
            if (!deepEqual(keysA, keysB)) return false;
            return keysA.every((key) => deepEqual(a[key], b[key]));
        }
        return false;
    }

    const counts = new Map();
    const failures = [];
    for (let i = 0; i < vectors.length; i++) {
        const vector = vectors[i];
        const jsOut = runJs(vector);
        let leanOut;
        try {
            leanOut = JSON.parse(leanLines[i]);
        } catch (error) {
            failures.push({ index: i, kind: vector.kind, error: `invalid Lean JSON: ${error.message}`, line: leanLines[i] });
            continue;
        }
        counts.set(vector.kind, (counts.get(vector.kind) || 0) + 1);
        if (!deepEqual(jsOut, leanOut)) {
            failures.push({ index: i, kind: vector.kind, js: jsOut, lean: leanOut, vector });
            if (failures.length >= 12) break;
        }
    }

    if (failures.length > 0) {
        console.error(`FAIL: ${failures.length} mismatch(es) (showing up to 12)`);
        for (const failure of failures) {
            console.error(JSON.stringify(failure, null, 2));
        }
        process.exit(1);
    }

    const total = vectors.length;
    const summary = [...counts.entries()].map(([kind, count]) => `${kind}=${count}`).join(', ');
    console.log(`OK: ${total} differential vectors matched (${summary})`);
} finally {
    Date.now = realDateNow;
    rmSync(tempDir, { recursive: true, force: true });
}
