-- GENERATED FILE. Do not edit by hand.
-- Source: server/services/auth/authorizationService.js (ROLE_PERMISSIONS)
--         server/config/privilegedAccessPolicy.js (PRIVILEGED_ACCESS_POLICY.approvalRequiredFor)
-- Regenerate with: bun scripts/security/lean-authz-generate-data.mjs
namespace AuraAuthz.StaticData

def rolePermissions : List (String × List String) := [
  ("user", ["profile:read", "profile:update", "auth:session:*", "auth:trusted_device:*", "auth:recovery_codes:issue", "user:profile:*", "user:account:*", "order:read:self"]),
  ("seller", ["listing:manage:self", "order:read:seller"]),
  ("support", ["support:read", "support:update", "user:read:support"]),
  ("admin", ["admin:*", "user:*", "catalog:*", "order:*", "payment:*"]),
  ("service", ["service:*"])
]

def approvalRequiredFor : List String := ["admin.users.delete", "admin.products.delete", "admin.ops.maintenance", "admin.payments.capture", "admin.payments.expire_stale", "admin.payments.refunds.write"]

end AuraAuthz.StaticData
