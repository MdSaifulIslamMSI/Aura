const { verifyResourceAuthorization } = require('../../security/resourceAuthorizationService');

describe('resourceAuthorizationService', () => {
    test('tenant mismatch denies', () => {
        const decision = verifyResourceAuthorization({
            actor: { _id: 'user-1', tenantId: 'tenant-a', role: 'user' },
            resource: { id: 'resource-1', tenantId: 'tenant-b', ownerId: 'user-1' },
        });

        expect(decision.allowed).toBe(false);
        expect(decision.reasonCode).toBe('tenant_mismatch');
    });

    test('owner mismatch denies', () => {
        const decision = verifyResourceAuthorization({
            actor: { _id: 'user-1', tenantId: 'tenant-a', role: 'user' },
            resource: { id: 'resource-1', tenantId: 'tenant-a', ownerId: 'user-2' },
            allowAdminOverride: false,
        });

        expect(decision.allowed).toBe(false);
        expect(decision.reasonCode).toBe('owner_mismatch');
    });

    test('support can access redacted data by default', () => {
        const decision = verifyResourceAuthorization({
            actor: { _id: 'support-1', tenantId: 'tenant-a', role: 'support' },
            resource: { id: 'resource-1', tenantId: 'tenant-a', ownerId: 'user-2' },
        });

        expect(decision.allowed).toBe(true);
        expect(decision.redacted).toBe(true);
        expect(decision.auditRequired).toBe(true);
    });

    test('admin override is allowed and audited', () => {
        const decision = verifyResourceAuthorization({
            actor: { _id: 'admin-1', tenantId: 'tenant-a', role: 'admin' },
            resource: { id: 'resource-1', tenantId: 'tenant-a', ownerId: 'user-2' },
        });

        expect(decision.allowed).toBe(true);
        expect(decision.reasonCode).toBe('admin_override');
        expect(decision.auditRequired).toBe(true);
    });

    test('deleted resource blocks', () => {
        const decision = verifyResourceAuthorization({
            actor: { _id: 'user-1', tenantId: 'tenant-a', role: 'user' },
            resource: { id: 'resource-1', tenantId: 'tenant-a', ownerId: 'user-1', deleted: true },
        });

        expect(decision.allowed).toBe(false);
        expect(decision.reasonCode).toBe('resource_inactive');
    });

    test('unowned resources are denied unless explicitly public', () => {
        const unowned = verifyResourceAuthorization({
            actor: { _id: 'user-1', tenantId: 'tenant-a', role: 'user' },
            resource: { id: 'resource-1', tenantId: 'tenant-a' },
        });
        const publicFlag = verifyResourceAuthorization({
            actor: { _id: 'user-1', tenantId: 'tenant-a', role: 'user' },
            resource: { id: 'resource-1', tenantId: 'tenant-a', isPublic: true },
        });
        const publicVisibility = verifyResourceAuthorization({
            actor: { _id: 'user-1', tenantId: 'tenant-a', role: 'user' },
            resource: { id: 'resource-1', tenantId: 'tenant-a', visibility: 'public' },
        });

        expect(unowned).toMatchObject({ allowed: false, reasonCode: 'owner_missing', auditRequired: true });
        expect(publicFlag).toMatchObject({ allowed: true, reasonCode: 'resource_public', auditRequired: false });
        expect(publicVisibility).toMatchObject({ allowed: true, reasonCode: 'resource_public', auditRequired: false });
    });

    test('admin override recognizes every admin role representation', () => {
        const byIsAdmin = verifyResourceAuthorization({
            actor: { _id: 'admin-1', tenantId: 'tenant-a', isAdmin: true },
            resource: { id: 'resource-1', tenantId: 'tenant-a', ownerId: 'user-2' },
        });
        const byRoles = verifyResourceAuthorization({
            actor: { _id: 'admin-2', tenantId: 'tenant-a', roles: ['ADMIN'] },
            resource: { id: 'resource-1', tenantId: 'tenant-a', ownerId: 'user-2' },
        });
        const byAdminRoles = verifyResourceAuthorization({
            actor: { _id: 'admin-3', tenantId: 'tenant-a', adminRoles: ['admin'] },
            resource: { id: 'resource-1', tenantId: 'tenant-a', ownerId: 'user-2' },
        });

        for (const decision of [byIsAdmin, byRoles, byAdminRoles]) {
            expect(decision).toMatchObject({
                allowed: true,
                reasonCode: 'admin_override',
                auditRequired: true,
            });
        }
    });

    test('tenant matching requires both tenants to be present and equal', () => {
        const missingActorTenant = verifyResourceAuthorization({
            actor: { _id: 'user-1', role: 'user' },
            resource: { id: 'resource-1', tenantId: 'tenant-a', ownerId: 'user-1' },
        });
        const missingResourceTenant = verifyResourceAuthorization({
            actor: { _id: 'user-1', tenantId: 'tenant-a', role: 'user' },
            resource: { id: 'resource-1', ownerId: 'user-1' },
        });
        const optedOut = verifyResourceAuthorization({
            actor: { _id: 'user-1', role: 'user' },
            resource: { id: 'resource-1', tenantId: 'tenant-a', ownerId: 'user-1' },
            requireTenantMatch: false,
        });

        expect(missingActorTenant).toMatchObject({ allowed: false, reasonCode: 'tenant_mismatch' });
        expect(missingResourceTenant).toMatchObject({ allowed: false, reasonCode: 'tenant_mismatch' });
        expect(optedOut).toMatchObject({ allowed: true, reasonCode: 'owner_match' });
    });
});
