import AuraAuthz.Basic

namespace AuraAuthz

/-! # Resource authorization models

Two server modules make object-level authorization decisions:

* `server/security/authorizationPolicy.js` (`evaluateResourceAuthorization`)
* `server/security/resourceAuthorizationService.js` (`verifyResourceAuthorization`)

Both are modelled here with their exact branch order. Time/expiry fields that
those modules do not read are intentionally absent. -/

structure Actor where
  _id : String := ""
  id : String := ""
  userId : String := ""
  isAdmin : Bool := false
  role : String := ""
  roles : List String := []
  adminRoles : List String := []
  tenantId : String := ""
  storeId : String := ""
  sellerId : String := ""

structure Resource where
  present : Bool := true
  ownerId : String := ""
  userId : String := ""
  tenantId : String := ""
  storeId : String := ""
  sellerId : String := ""

structure ResourceAuthInput where
  actor : Actor := {}
  resource : Resource := {}
  action : String := ""
  requiredRole : String := ""
  allowOwner : Bool := true
  allowAdmin : Bool := false
  requireTenantMatch : Bool := false

structure SecurityDecision where
  allowed : Bool := false
  reasonCode : String := ""
  actorUserId : String := ""
  actorRole : String := ""
  targetOwnerId : String := ""
  tenantId : String := ""
  actorTenantId : String := ""
  action : String := ""
  requiredRole : String := ""
  ownerMatched : Bool := false
  tenantMatched : Bool := false
  adminOverride : Bool := false

def securityHasRole (actor : Actor) (role : String) : Bool :=
  let expected := normText role
  if expected.isEmpty then true
  else if expected == "admin" && actor.isAdmin then true
  else
    let roles := (actor.role :: (actor.roles ++ actor.adminRoles)).map normText
    roles.contains expected

def actorIdOf (actor : Actor) : String :=
  normalizeId (firstNonEmpty [actor._id, actor.id, actor.userId])

def actorTenantOf (actor : Actor) : String :=
  normalizeId (firstNonEmpty [actor.tenantId, actor.storeId, actor.sellerId])

def resourceOwnerOf (resource : Resource) : String :=
  normalizeId (firstNonEmpty [resource.ownerId, resource.userId])

def resourceTenantOf (resource : Resource) : String :=
  normalizeId (firstNonEmpty [resource.tenantId, resource.storeId, resource.sellerId])

def actorRoleOf (actor : Actor) : String :=
  normText (if actor.role.isEmpty then (if actor.isAdmin then "admin" else "user") else actor.role)

def ownerMatches (input : ResourceAuthInput) : Bool :=
  let targetOwnerId := resourceOwnerOf input.resource
  !targetOwnerId.isEmpty && targetOwnerId == actorIdOf input.actor

def tenantMatches (input : ResourceAuthInput) : Bool :=
  let actorTenantId := actorTenantOf input.actor
  let resourceTenantId := resourceTenantOf input.resource
  !actorTenantId.isEmpty && !resourceTenantId.isEmpty && actorTenantId == resourceTenantId

/-- A non-present resource mirrors JS `null` / `{}` and carries no fields. -/
def effectiveResource (resource : Resource) : Resource :=
  if resource.present then resource else {}

def buildSecurityDecision (allowed : Bool) (reasonCode : String) (input : ResourceAuthInput)
    (ownerMatched tenantMatched adminOverride : Bool) : SecurityDecision :=
  { allowed := allowed, reasonCode := reasonCode,
    actorUserId := actorIdOf input.actor,
    actorRole := actorRoleOf input.actor,
    targetOwnerId := resourceOwnerOf (effectiveResource input.resource),
    tenantId := resourceTenantOf (effectiveResource input.resource),
    actorTenantId := actorTenantOf input.actor,
    action := input.action,
    requiredRole := input.requiredRole,
    ownerMatched := ownerMatched,
    tenantMatched := tenantMatched,
    adminOverride := adminOverride }

@[simp] theorem buildSecurityDecision_allowed (allowed : Bool) (reasonCode : String)
    (input : ResourceAuthInput) (ownerMatched tenantMatched adminOverride : Bool) :
    (buildSecurityDecision allowed reasonCode input ownerMatched tenantMatched adminOverride).allowed
      = allowed := rfl

/-- Mirrors `evaluateResourceAuthorization` from `security/authorizationPolicy.js`. -/
def evaluateResourceAuthorization (input : ResourceAuthInput) : SecurityDecision :=
  let targetOwnerId := resourceOwnerOf input.resource
  if (actorIdOf input.actor).isEmpty then
    buildSecurityDecision false "actor_missing" input false false false
  else if input.resource.present then
    if input.requiredRole.isEmpty || securityHasRole input.actor input.requiredRole then
      let tenantMatched := !input.requireTenantMatch || tenantMatches input
      if input.requireTenantMatch && !tenantMatches input then
        buildSecurityDecision false "tenant_mismatch" input false tenantMatched false
      else
        let ownerMatched := ownerMatches input
        if input.allowOwner && ownerMatched then
          buildSecurityDecision true "owner_allowed" input ownerMatched tenantMatched false
        else if input.allowAdmin && securityHasRole input.actor "admin" then
          buildSecurityDecision true "admin_allowed" input ownerMatched tenantMatched true
        else
          buildSecurityDecision false
            (if !targetOwnerId.isEmpty then "owner_mismatch" else "owner_missing")
            input ownerMatched tenantMatched false
    else
      buildSecurityDecision false "role_missing" input false false false
  else
    buildSecurityDecision false "resource_missing" input false false false

/-! ## `verifyResourceAuthorization` model (`security/resourceAuthorizationService.js`) -/

structure ServiceActor where
  _id : String := ""
  id : String := ""
  userId : String := ""
  isAdmin : Bool := false
  role : String := ""
  roles : List String := []
  adminRoles : List String := []
  tenantId : String := ""

structure ServiceResource where
  deleted : Bool := false
  disabled : Bool := false
  state : String := ""
  ownerId : String := ""
  userId : String := ""
  sellerId : String := ""
  tenantId : String := ""
  tenant : String := ""
  isPublic : Bool := false
  visibility : String := ""

structure ServiceAuthInput where
  actor : ServiceActor := {}
  resource : ServiceResource := {}
  tenantId : String := ""
  resourceOwnerId : String := ""
  requiredRole : String := ""
  allowAdminOverride : Bool := true
  supportRedaction : Bool := true
  resourceSensitivity : String := "medium"
  requireTenantMatch : Bool := true

structure ServiceDecision where
  allowed : Bool := false
  reasonCode : String := ""
  redacted : Bool := false
  auditRequired : Bool := false
  resourceSensitivity : String := ""

def svcRoleText (role : String) : String := (trimStr role).toLower

def serviceHasRole (actor : ServiceActor) (role : String) : Bool :=
  let expected := normText role
  if expected.isEmpty then true
  else if expected == "admin" && actor.isAdmin then true
  else
    let roles := (actor.role :: (actor.roles ++ actor.adminRoles)).map svcRoleText
    roles.contains expected

def isExplicitlyPublicResource (resource : ServiceResource) : Bool :=
  resource.isPublic || normText resource.visibility == "public"

def sameId (left right : String) : Bool :=
  !left.isEmpty && !right.isEmpty && left == right

def svcActorIdOf (actor : ServiceActor) : String :=
  firstNonEmpty [actor._id, actor.id, actor.userId]

def svcActorTenantOf (input : ServiceAuthInput) : String :=
  firstNonEmpty [input.actor.tenantId, input.tenantId]

def svcResourceTenantOf (resource : ServiceResource) : String :=
  firstNonEmpty [resource.tenantId, resource.tenant]

def svcOwnerIdOf (input : ServiceAuthInput) : String :=
  firstNonEmpty [input.resourceOwnerId, input.resource.ownerId, input.resource.userId,
    input.resource.sellerId]

def serviceResourceInactive (resource : ServiceResource) : Bool :=
  resource.deleted || resource.disabled || resource.state == "deleted"
    || resource.state == "disabled"

/-- Strict tenant check: when `requireTenantMatch` is set (the default),
both tenants must be present and equal. -/
def serviceTenantConflict (input : ServiceAuthInput) : Bool :=
  input.requireTenantMatch &&
    !(!(svcActorTenantOf input).isEmpty &&
      !(svcResourceTenantOf input.resource).isEmpty &&
      sameId (svcActorTenantOf input) (svcResourceTenantOf input.resource))

def verifyResourceAuthorization (input : ServiceAuthInput) : ServiceDecision :=
  let actor := input.actor
  let actorId := svcActorIdOf actor
  let actorRole := svcRoleText actor.role
  if actorId.isEmpty then
    { allowed := false, reasonCode := "actor_missing", redacted := false, auditRequired := true }
  else if serviceResourceInactive input.resource then
    { allowed := false, reasonCode := "resource_inactive", redacted := false, auditRequired := true }
  else if input.requiredRole.isEmpty || serviceHasRole actor input.requiredRole then
    if serviceTenantConflict input then
      { allowed := false, reasonCode := "tenant_mismatch", redacted := false, auditRequired := true }
    else
      let ownerId := svcOwnerIdOf input
      if !ownerId.isEmpty && sameId actorId ownerId then
        { allowed := true, reasonCode := "owner_match", redacted := false, auditRequired := false }
      else if actorRole == "support" && input.supportRedaction then
        { allowed := true, reasonCode := "support_redacted", redacted := true,
          auditRequired := true, resourceSensitivity := input.resourceSensitivity }
      else if input.allowAdminOverride && serviceHasRole actor "admin" then
        { allowed := true, reasonCode := "admin_override", redacted := false, auditRequired := true }
      else if !ownerId.isEmpty then
        { allowed := false, reasonCode := "owner_mismatch", redacted := false, auditRequired := true }
      else if isExplicitlyPublicResource input.resource then
        { allowed := true, reasonCode := "resource_public", redacted := false, auditRequired := false }
      else
        { allowed := false, reasonCode := "owner_missing", redacted := false, auditRequired := true }
  else
    { allowed := false, reasonCode := "role_missing", redacted := false, auditRequired := true }

/-! # Resource authorization theorems -/

theorem evaluateResourceAuthorization_allowed_iff (input : ResourceAuthInput) :
    (evaluateResourceAuthorization input).allowed = true ↔
      (actorIdOf input.actor).isEmpty = false ∧
      input.resource.present = true ∧
      (input.requiredRole.isEmpty = true ∨
        securityHasRole input.actor input.requiredRole = true) ∧
      (input.requireTenantMatch = false ∨ tenantMatches input = true) ∧
      ((input.allowOwner = true ∧ ownerMatches input = true) ∨
       (input.allowAdmin = true ∧ securityHasRole input.actor "admin" = true)) := by
  unfold evaluateResourceAuthorization
  dsimp only
  by_cases hActor : (actorIdOf input.actor).isEmpty = true
  · simp [hActor]
  · have hActorF : (actorIdOf input.actor).isEmpty = false := by
      cases h : (actorIdOf input.actor).isEmpty <;> simp_all
    by_cases hPresent : input.resource.present = true
    · by_cases hRole : (input.requiredRole.isEmpty ||
          securityHasRole input.actor input.requiredRole) = true
      · have hRoleProp : input.requiredRole = "" ∨
            securityHasRole input.actor input.requiredRole = true := by
          rcases (Bool.or_eq_true _ _).mp hRole with h | h
          · exact Or.inl (String.isEmpty_iff.mp h)
          · exact Or.inr h
        by_cases hReq : input.requireTenantMatch = true
        · by_cases hMatch : tenantMatches input = true
          · have hMismatch : (input.requireTenantMatch && !tenantMatches input) = false := by
              simp [hReq, hMatch]
            have hTenantProp : input.requireTenantMatch = false ∨
                tenantMatches input = true := Or.inr hMatch
            by_cases hOwner : (input.allowOwner && ownerMatches input) = true
            · have hOwnerProp : input.allowOwner = true ∧ ownerMatches input = true := by
                simpa [Bool.and_eq_true] using hOwner
              simp [hActorF, hPresent, hRole, hMismatch, hOwnerProp, hRoleProp,
                hTenantProp]
            · have hOwnerNot : ¬(input.allowOwner = true ∧ ownerMatches input = true) := by
                intro h
                apply hOwner
                simpa [Bool.and_eq_true] using h
              by_cases hAdmin : (input.allowAdmin && securityHasRole input.actor "admin") = true
              · have hAdminProp : input.allowAdmin = true ∧ securityHasRole input.actor "admin" = true := by
                  simpa [Bool.and_eq_true] using hAdmin
                simp [hActorF, hPresent, hRole, hMismatch, hOwner, hAdminProp,
                  hRoleProp, hTenantProp]
              · have hAdminNot : ¬(input.allowAdmin = true ∧ securityHasRole input.actor "admin" = true) := by
                  intro h
                  apply hAdmin
                  simpa [Bool.and_eq_true] using h
                simp [hActorF, hPresent, hRole, hMismatch, hOwner, hAdmin, hOwnerNot,
                  hAdminNot, hRoleProp, hTenantProp]
          · have hMatchF : tenantMatches input = false := by
              cases h : tenantMatches input <;> simp_all
            have hMismatch : (input.requireTenantMatch && !tenantMatches input) = true := by
              simp [hReq, hMatchF]
            have hTenantNot : ¬(input.requireTenantMatch = false ∨
                tenantMatches input = true) := by
              intro h
              rcases h with h0 | h0
              · rw [hReq] at h0
                cases h0
              · rw [hMatchF] at h0
                cases h0
            simp [hActorF, hPresent, hRole, hMismatch, hRoleProp, hTenantNot]
        · have hReqF : input.requireTenantMatch = false := by
            cases h : input.requireTenantMatch <;> simp_all
          have hMismatch : (input.requireTenantMatch && !tenantMatches input) = false := by
            simp [hReqF]
          have hTenantProp : input.requireTenantMatch = false ∨
              tenantMatches input = true := Or.inl hReqF
          by_cases hOwner : (input.allowOwner && ownerMatches input) = true
          · have hOwnerProp : input.allowOwner = true ∧ ownerMatches input = true := by
              simpa [Bool.and_eq_true] using hOwner
            simp [hActorF, hPresent, hRole, hMismatch, hOwnerProp, hRoleProp,
              hTenantProp]
          · have hOwnerNot : ¬(input.allowOwner = true ∧ ownerMatches input = true) := by
              intro h
              apply hOwner
              simpa [Bool.and_eq_true] using h
            by_cases hAdmin : (input.allowAdmin && securityHasRole input.actor "admin") = true
            · have hAdminProp : input.allowAdmin = true ∧ securityHasRole input.actor "admin" = true := by
                simpa [Bool.and_eq_true] using hAdmin
              simp [hActorF, hPresent, hRole, hMismatch, hOwner, hAdminProp,
                hRoleProp, hTenantProp]
            · have hAdminNot : ¬(input.allowAdmin = true ∧ securityHasRole input.actor "admin" = true) := by
                intro h
                apply hAdmin
                simpa [Bool.and_eq_true] using h
              simp [hActorF, hPresent, hRole, hMismatch, hOwner, hAdmin, hOwnerNot,
                hAdminNot, hRoleProp, hTenantProp]
      · have hRoleEmpty : input.requiredRole.isEmpty = false := by
          cases h : input.requiredRole.isEmpty <;> simp_all
        have hNoRole : securityHasRole input.actor input.requiredRole = false := by
          cases h : securityHasRole input.actor input.requiredRole <;> simp_all
        have hRoleNot : ¬(input.requiredRole = "" ∨
            securityHasRole input.actor input.requiredRole = true) := by
          intro h
          rcases h with h0 | h0
          · rw [h0] at hRoleEmpty
            simp at hRoleEmpty
          · rw [hNoRole] at h0
            cases h0
        simp [hActorF, hPresent, hRole]
        intro h
        exfalso
        exact hRoleNot h
    · have hPresentNot : input.resource.present ≠ true := by
        intro h
        apply hPresent
        exact h
      simp [hActorF, hPresent]

theorem evaluateResourceAuthorization_actor_missing_denies (input : ResourceAuthInput)
    (h : (actorIdOf input.actor).isEmpty = true) :
    (evaluateResourceAuthorization input).allowed = false := by
  unfold evaluateResourceAuthorization
  simp [h]

theorem evaluateResourceAuthorization_resource_missing_denies (input : ResourceAuthInput)
    (h : input.resource.present = false) :
    (evaluateResourceAuthorization input).allowed = false := by
  unfold evaluateResourceAuthorization
  by_cases hActor : (actorIdOf input.actor).isEmpty = true
  · simp [hActor]
  · simp [hActor, h]

theorem evaluateResourceAuthorization_role_missing_denies (input : ResourceAuthInput)
    (hRole : input.requiredRole.isEmpty = false)
    (hNoRole : securityHasRole input.actor input.requiredRole = false) :
    (evaluateResourceAuthorization input).allowed = false := by
  unfold evaluateResourceAuthorization
  by_cases hActor : (actorIdOf input.actor).isEmpty = true
  · simp [hActor]
  · by_cases hPresent : input.resource.present = true
    · simp [hActor, hPresent, hRole, hNoRole]
    · simp [hActor, hPresent]

theorem evaluateResourceAuthorization_tenant_mismatch_denies (input : ResourceAuthInput)
    (hReq : input.requireTenantMatch = true)
    (hNotMatch : tenantMatches input = false) :
    (evaluateResourceAuthorization input).allowed = false := by
  cases hAllowed : (evaluateResourceAuthorization input).allowed with
  | false => rfl
  | true =>
      have h := (evaluateResourceAuthorization_allowed_iff input).mp hAllowed
      rcases h.2.2.2.1 with hFalse | hTrue
      · rw [hReq] at hFalse
        cases hFalse
      · rw [hNotMatch] at hTrue
        cases hTrue

theorem evaluateResourceAuthorization_non_owner_non_admin_denied (input : ResourceAuthInput)
    (hNoOwner : ¬(input.allowOwner = true ∧ ownerMatches input = true))
    (hNoAdmin : ¬(input.allowAdmin = true ∧ securityHasRole input.actor "admin" = true)) :
    (evaluateResourceAuthorization input).allowed = false := by
  cases hAllowed : (evaluateResourceAuthorization input).allowed with
  | false => rfl
  | true =>
      have h := (evaluateResourceAuthorization_allowed_iff input).mp hAllowed
      rcases h.2.2.2.2 with hOwner | hAdmin
      · exact absurd hOwner hNoOwner
      · exact absurd hAdmin hNoAdmin

/-! # `verifyResourceAuthorization` theorems -/

def serviceAllowedSpec (input : ServiceAuthInput) : Prop :=
  (svcActorIdOf input.actor).isEmpty = false ∧
  serviceResourceInactive input.resource = false ∧
  (input.requiredRole.isEmpty = true ∨
    serviceHasRole input.actor input.requiredRole = true) ∧
  serviceTenantConflict input = false ∧
  (((!(svcOwnerIdOf input).isEmpty &&
      sameId (svcActorIdOf input.actor) (svcOwnerIdOf input)) = true) ∨
    (svcRoleText input.actor.role = "support" ∧ input.supportRedaction = true) ∨
    (input.allowAdminOverride = true ∧ serviceHasRole input.actor "admin" = true) ∨
    ((svcOwnerIdOf input).isEmpty = true ∧
      isExplicitlyPublicResource input.resource = true))

theorem verifyResourceAuthorization_allowed_iff (input : ServiceAuthInput) :
    (verifyResourceAuthorization input).allowed = true ↔ serviceAllowedSpec input := by
  unfold verifyResourceAuthorization serviceAllowedSpec
  dsimp only
  cases hA : (svcActorIdOf input.actor).isEmpty <;>
  cases hI : serviceResourceInactive input.resource <;>
  cases hR : (input.requiredRole.isEmpty ||
      serviceHasRole input.actor input.requiredRole) <;>
  cases hC : serviceTenantConflict input <;>
  cases hO : (!(svcOwnerIdOf input).isEmpty &&
      sameId (svcActorIdOf input.actor) (svcOwnerIdOf input)) <;>
  cases hS : (svcRoleText input.actor.role == "support" && input.supportRedaction) <;>
  cases hAd : (input.allowAdminOverride && serviceHasRole input.actor "admin") <;>
  cases hE : (svcOwnerIdOf input).isEmpty <;>
  cases hP : isExplicitlyPublicResource input.resource <;>
  simp_all [Bool.and_eq_true, Bool.or_eq_true, beq_iff_eq]

theorem verifyResourceAuthorization_actor_missing_denies (input : ServiceAuthInput)
    (h : (svcActorIdOf input.actor).isEmpty = true) :
    (verifyResourceAuthorization input).allowed = false := by
  unfold verifyResourceAuthorization
  simp [h]

theorem verifyResourceAuthorization_inactive_denies (input : ServiceAuthInput)
    (h : serviceResourceInactive input.resource = true) :
    (verifyResourceAuthorization input).allowed = false := by
  unfold verifyResourceAuthorization
  by_cases hActor : (svcActorIdOf input.actor).isEmpty = true
  · simp [hActor]
  · simp [hActor, h]

theorem verifyResourceAuthorization_tenant_mismatch_denies (input : ServiceAuthInput)
    (h : serviceTenantConflict input = true) :
    (verifyResourceAuthorization input).allowed = false := by
  cases hAllowed : (verifyResourceAuthorization input).allowed with
  | false => rfl
  | true =>
      have hs := (verifyResourceAuthorization_allowed_iff input).mp hAllowed
      unfold serviceAllowedSpec at hs
      rw [h] at hs
      exact Bool.noConfusion hs.2.2.2.1

/-- Unowned resources are denied unless explicitly marked public. -/
theorem verifyResourceAuthorization_unowned_denies (input : ServiceAuthInput)
    (hActor : (svcActorIdOf input.actor).isEmpty = false)
    (hActive : serviceResourceInactive input.resource = false)
    (hRole : (input.requiredRole.isEmpty ||
      serviceHasRole input.actor input.requiredRole) = true)
    (hTenant : serviceTenantConflict input = false)
    (hSupport : (svcRoleText input.actor.role == "support" &&
      input.supportRedaction) = false)
    (hAdmin : (input.allowAdminOverride && serviceHasRole input.actor "admin") = false)
    (hOwnerEmpty : (svcOwnerIdOf input).isEmpty = true)
    (hNotPublic : isExplicitlyPublicResource input.resource = false) :
    (verifyResourceAuthorization input).allowed = false ∧
      (verifyResourceAuthorization input).reasonCode = "owner_missing" := by
  unfold verifyResourceAuthorization
  simp [hActor, hActive, hRole, hTenant, hSupport, hAdmin, hOwnerEmpty, hNotPublic]

/-- Explicitly public, unowned resources are allowed without audit. -/
theorem verifyResourceAuthorization_public_allowed (input : ServiceAuthInput)
    (hActor : (svcActorIdOf input.actor).isEmpty = false)
    (hActive : serviceResourceInactive input.resource = false)
    (hRole : (input.requiredRole.isEmpty ||
      serviceHasRole input.actor input.requiredRole) = true)
    (hTenant : serviceTenantConflict input = false)
    (hSupport : (svcRoleText input.actor.role == "support" &&
      input.supportRedaction) = false)
    (hAdmin : (input.allowAdminOverride && serviceHasRole input.actor "admin") = false)
    (hOwnerEmpty : (svcOwnerIdOf input).isEmpty = true)
    (hPublic : isExplicitlyPublicResource input.resource = true) :
    (verifyResourceAuthorization input).allowed = true ∧
      (verifyResourceAuthorization input).reasonCode = "resource_public" ∧
      (verifyResourceAuthorization input).auditRequired = false := by
  unfold verifyResourceAuthorization
  simp [hActor, hActive, hRole, hTenant, hSupport, hAdmin, hOwnerEmpty, hPublic]

theorem verifyResourceAuthorization_support_redacted_audit (input : ServiceAuthInput)
    (h : (verifyResourceAuthorization input).reasonCode = "support_redacted") :
    (verifyResourceAuthorization input).allowed = true ∧
      (verifyResourceAuthorization input).redacted = true ∧
      (verifyResourceAuthorization input).auditRequired = true := by
  unfold verifyResourceAuthorization at h ⊢
  dsimp only at h ⊢
  cases hA : (svcActorIdOf input.actor).isEmpty <;>
  cases hI : serviceResourceInactive input.resource <;>
  cases hR : (input.requiredRole.isEmpty ||
      serviceHasRole input.actor input.requiredRole) <;>
  cases hC : serviceTenantConflict input <;>
  cases hO : (!(svcOwnerIdOf input).isEmpty &&
      sameId (svcActorIdOf input.actor) (svcOwnerIdOf input)) <;>
  cases hS : (svcRoleText input.actor.role == "support" && input.supportRedaction) <;>
  cases hAd : (input.allowAdminOverride && serviceHasRole input.actor "admin") <;>
  cases hE : (svcOwnerIdOf input).isEmpty <;>
  cases hP : isExplicitlyPublicResource input.resource <;>
  simp_all [Bool.and_eq_true, Bool.or_eq_true, beq_iff_eq]

theorem verifyResourceAuthorization_admin_override_audit (input : ServiceAuthInput)
    (h : (verifyResourceAuthorization input).reasonCode = "admin_override") :
    (verifyResourceAuthorization input).allowed = true ∧
      (verifyResourceAuthorization input).auditRequired = true := by
  unfold verifyResourceAuthorization at h ⊢
  dsimp only at h ⊢
  cases hA : (svcActorIdOf input.actor).isEmpty <;>
  cases hI : serviceResourceInactive input.resource <;>
  cases hR : (input.requiredRole.isEmpty ||
      serviceHasRole input.actor input.requiredRole) <;>
  cases hC : serviceTenantConflict input <;>
  cases hO : (!(svcOwnerIdOf input).isEmpty &&
      sameId (svcActorIdOf input.actor) (svcOwnerIdOf input)) <;>
  cases hS : (svcRoleText input.actor.role == "support" && input.supportRedaction) <;>
  cases hAd : (input.allowAdminOverride && serviceHasRole input.actor "admin") <;>
  cases hE : (svcOwnerIdOf input).isEmpty <;>
  cases hP : isExplicitlyPublicResource input.resource <;>
  simp_all [Bool.and_eq_true, Bool.or_eq_true, beq_iff_eq]

end AuraAuthz
