const sameId = (left, right) => {
    if (!left || !right) return false;
    return String(left) === String(right);
};

const hasRole = (actor = {}, role = '') => {
    const normalized = String(role || '').trim().toLowerCase();
    if (!normalized) return true;
    if (normalized === 'admin' && actor.isAdmin === true) return true;
    const roles = [
        actor.role,
        ...(Array.isArray(actor.roles) ? actor.roles : []),
        ...(Array.isArray(actor.adminRoles) ? actor.adminRoles : []),
    ].map((entry) => String(entry || '').trim().toLowerCase());
    return roles.includes(normalized);
};

const isExplicitlyPublicResource = (resource = {}) => (
    resource?.isPublic === true
    || String(resource?.visibility || '').trim().toLowerCase() === 'public'
);

const verifyResourceAuthorization = ({
    actor = {},
    resource = {},
    tenantId = '',
    resourceOwnerId = '',
    requiredRole = '',
    allowAdminOverride = true,
    supportRedaction = true,
    resourceSensitivity = 'medium',
    requireTenantMatch = true,
} = {}) => {
    const actorId = actor?._id || actor?.id || actor?.userId || '';
    const actorTenantId = actor?.tenantId || tenantId || '';
    const resourceTenantId = resource?.tenantId || resource?.tenant || '';
    const ownerId = resourceOwnerId || resource?.ownerId || resource?.userId || resource?.sellerId || '';
    const actorRole = String(actor?.role || '').trim().toLowerCase();

    if (!actorId) {
        return { allowed: false, reasonCode: 'actor_missing', redacted: false, auditRequired: true };
    }
    if (resource?.deleted || resource?.disabled || resource?.state === 'deleted' || resource?.state === 'disabled') {
        return { allowed: false, reasonCode: 'resource_inactive', redacted: false, auditRequired: true };
    }
    if (requiredRole && !hasRole(actor, requiredRole)) {
        return { allowed: false, reasonCode: 'role_missing', redacted: false, auditRequired: true };
    }
    if (requireTenantMatch && !(actorTenantId && resourceTenantId && sameId(actorTenantId, resourceTenantId))) {
        return { allowed: false, reasonCode: 'tenant_mismatch', redacted: false, auditRequired: true };
    }
    if (ownerId && sameId(actorId, ownerId)) {
        return { allowed: true, reasonCode: 'owner_match', redacted: false, auditRequired: false };
    }
    if (actorRole === 'support' && supportRedaction) {
        return {
            allowed: true,
            reasonCode: 'support_redacted',
            redacted: true,
            auditRequired: true,
            resourceSensitivity,
        };
    }
    if (allowAdminOverride && hasRole(actor, 'admin')) {
        return { allowed: true, reasonCode: 'admin_override', redacted: false, auditRequired: true };
    }
    if (ownerId) {
        return { allowed: false, reasonCode: 'owner_mismatch', redacted: false, auditRequired: true };
    }
    if (isExplicitlyPublicResource(resource)) {
        return { allowed: true, reasonCode: 'resource_public', redacted: false, auditRequired: false };
    }

    return { allowed: false, reasonCode: 'owner_missing', redacted: false, auditRequired: true };
};

module.exports = {
    hasRole,
    sameId,
    verifyResourceAuthorization,
};
