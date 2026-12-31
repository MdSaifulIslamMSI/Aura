import AuraAuthz.Basic

namespace AuraAuthz

/-! # Auth Shield models

* `server/security/authShield/policyDecisionPoint.js` (`decide`)
* `server/security/authShield/relationshipAuthz.js` (`can`)
* sensitivity helpers from `server/security/authShield/types.js` -/

def isActionChar (c : Char) : Bool :=
  (('a' : Char) ≤ c && c ≤ ('z' : Char)) ||
  (('0' : Char) ≤ c && c ≤ ('9' : Char)) ||
  c == '*' || c == '_' || c == '.' || c == ':' || c == '-'

/-- Mirrors `normalizeAction` from `authShield/types.js`. -/
def normalizeAction (value : String) : String :=
  String.ofList ((normText value).toList.filter isActionChar)

def normalizeSensitivity (value : String) : String :=
  let n := normText value
  if n == "low" || n == "medium" || n == "high" || n == "critical" then n else "medium"

def sensitivityAtLeast (actual expected : String) : Bool :=
  let rank (v : String) : Nat :=
    match normalizeSensitivity v with
    | "low" => 1
    | "medium" => 2
    | "high" => 3
    | "critical" => 4
    | _ => 2
  rank actual ≥ rank expected

def isHighOrCritical (sensitivity : String) : Bool :=
  sensitivityAtLeast sensitivity "high"

def isCritical (sensitivity : String) : Bool :=
  normalizeSensitivity sensitivity == "critical"

def addUniqueReason (acc : List String) (reason : String) : List String :=
  if reason.isEmpty || acc.contains reason then acc else acc ++ [reason]

def normalizeReasons (reasons : List String) : List String :=
  reasons.foldl addUniqueReason []

structure PdpIdentity where
  userId : String := ""
  roles : List String := []
  hasAdminRole : Bool := false

structure IdentityResult where
  ok : Bool := true
  reasons : List String := []
  identity : PdpIdentity := {}

structure GuardCheck where
  ok : Bool := true
  replayed : Bool := false
  reasons : List String := []

structure RelationshipInput where
  allowed : Bool := true
  reason : String := ""

structure RiskInput where
  level : String := "low"

structure StepUpInput where
  enabled : Bool := false
  fresh : Bool := false
  requiredByPolicy : Bool := false

structure PdpInput where
  identityResult : IdentityResult := {}
  replay : GuardCheck := {}
  dpop : GuardCheck := {}
  device : GuardCheck := {}
  relationship : RelationshipInput := {}
  risk : RiskInput := {}
  stepUp : StepUpInput := {}
  action : String := ""
  sensitivity : String := "medium"
  policyFailure : Bool := false

structure PdpResult where
  decision : String := "allow"
  reasons : List String := []

def adminActionRequired (action : String) : Bool :=
  let normalized := normalizeAction action
  normalized.startsWith "admin." || normalized.startsWith "security."

def firstReasonOr (reasons : List String) (fallback : String) : String :=
  match reasons with
  | [] => fallback
  | r :: _ => if r.isEmpty then fallback else r

/-- Mirrors `decide` in `authShield/policyDecisionPoint.js`. -/
def pdpDecide (input : PdpInput) : PdpResult :=
  let identity := input.identityResult.identity
  let baseReasons := input.identityResult.reasons
  let deny (reason : String) : PdpResult :=
    { decision := "deny", reasons := normalizeReasons (baseReasons ++ [reason]) }
  let step (reason : String) : PdpResult :=
    { decision := "step_up_required", reasons := normalizeReasons (baseReasons ++ [reason]) }
  if baseReasons.contains "identity_missing" then
    deny "identity_missing"
  else if baseReasons.any (fun reason => reason.startsWith "account_") then
    deny "account_not_active"
  else if baseReasons.contains "identity_unverified" && isHighOrCritical input.sensitivity then
    if input.stepUp.enabled then step "identity_unverified" else deny "identity_unverified"
  else if input.relationship.reason == "tenant_mismatch" then
    deny "tenant_mismatch"
  else if !input.replay.ok then
    deny (if input.replay.replayed then "replay_detected" else
      match input.replay.reasons with | [] => "" | r :: _ => r)
  else if !input.dpop.ok then
    deny (firstReasonOr input.dpop.reasons "dpop_denied")
  else if !input.device.ok then
    deny (firstReasonOr input.device.reasons "device_denied")
  else if input.stepUp.requiredByPolicy && input.stepUp.enabled && !input.stepUp.fresh then
    step "stale_or_missing_step_up"
  else if !input.relationship.allowed then
    deny (if input.relationship.reason.isEmpty then "relationship_denied" else input.relationship.reason)
  else if adminActionRequired input.action && !identity.hasAdminRole then
    deny "admin_required"
  else if input.policyFailure && isCritical input.sensitivity then
    deny "policy_engine_failed"
  else if input.risk.level == "critical" && isCritical input.sensitivity then
    deny "critical_risk"
  else if input.risk.level == "high" && isHighOrCritical input.sensitivity && input.stepUp.enabled then
    step "high_risk_step_up_required"
  else
    { decision := "allow", reasons := normalizeReasons (baseReasons ++ ["policy_allow"]) }

/-! ## Relationship authorization (`relationshipAuthz.can`) -/

structure RelIdentity where
  userId : String := ""
  roles : List String := []
  hasAdminRole : Bool := false
  tenantId : String := ""

structure RelResource where
  resourceType : String := ""
  ownerId : String := ""
  userId : String := ""
  buyerId : String := ""
  sellerId : String := ""
  tenantId : String := ""

structure RelContext where
  allowAuthenticatedWithoutResource : Bool := false

structure RelResult where
  allowed : Bool := false
  reason : String := ""
  relation : String := ""

def relRoleText (role : String) : String := (trimStr role).toLower

def relHasRole (identity : RelIdentity) (role : String) : Bool :=
  identity.roles.map relRoleText |>.contains (relRoleText role)

def relSame (normalizedUserId : String) (right : String) : Bool :=
  !normalizedUserId.isEmpty && normalizedUserId == normalizeId right

/-- Mirrors `can` in `authShield/relationshipAuthz.js`. -/
def relCan (identity : RelIdentity) (action : String)
    (resource : Option RelResource) (context : RelContext := {}) : RelResult :=
  let normalizedAction := normalizeAction action
  let userId := normalizeId identity.userId
  if userId.isEmpty then
    { allowed := false, reason := "identity_missing", relation := "" }
  else
    match resource with
    | none =>
        if context.allowAuthenticatedWithoutResource then
          { allowed := true, reason := "authenticated_allowed", relation := "authenticated" }
        else
          { allowed := false, reason := "resource_missing", relation := "" }
    | some res =>
        if !identity.tenantId.isEmpty && !res.tenantId.isEmpty
            && normalizeId identity.tenantId != normalizeId res.tenantId then
          { allowed := false, reason := "tenant_mismatch", relation := "" }
        else if normalizedAction.startsWith "payment.refund"
            && relHasRole identity "support" && !identity.hasAdminRole then
          { allowed := false, reason := "support_cannot_refund", relation := "support" }
        else
          let self := relSame userId res.ownerId || relSame userId res.userId
          let buyer := self || relSame userId res.buyerId
          let seller := relSame userId res.sellerId
          let admin := identity.hasAdminRole || relHasRole identity "admin"
          if normalizedAction.startsWith "admin." || normalizedAction.startsWith "security." then
            if admin then { allowed := true, reason := "admin_allowed", relation := "admin" }
            else { allowed := false, reason := "admin_required", relation := "" }
          else if normalizedAction.startsWith "auth." then
            if res.ownerId.isEmpty || self || admin then
              { allowed := true,
                reason := if self then "self_allowed" else "auth_user_allowed",
                relation := if self then "self" else "authenticated" }
            else { allowed := false, reason := "self_required", relation := "" }
          else if normalizedAction.startsWith "payment." || res.resourceType == "payment"
              || res.resourceType == "refund" then
            if buyer then { allowed := true, reason := "buyer_allowed", relation := "buyer" }
            else if admin then { allowed := true, reason := "admin_allowed", relation := "admin" }
            else { allowed := false, reason := "payment_relationship_denied", relation := "" }
          else if normalizedAction.startsWith "order." then
            if buyer then { allowed := true, reason := "buyer_allowed", relation := "buyer" }
            else if seller then { allowed := true, reason := "seller_allowed", relation := "seller" }
            else if admin then { allowed := true, reason := "admin_allowed", relation := "admin" }
            else { allowed := false, reason := "order_relationship_denied", relation := "" }
          else if normalizedAction.startsWith "listing." then
            if seller || self then
              { allowed := true, reason := "seller_allowed", relation := "seller" }
            else if admin then { allowed := true, reason := "admin_allowed", relation := "admin" }
            else { allowed := false, reason := "listing_relationship_denied", relation := "" }
          else if normalizedAction.startsWith "review." || normalizedAction.startsWith "upload." then
            if self || admin then
              { allowed := true,
                reason := if self then "owner_allowed" else "admin_allowed",
                relation := if self then "owner" else "admin" }
            else { allowed := false, reason := "owner_required", relation := "" }
          else if context.allowAuthenticatedWithoutResource then
            { allowed := true, reason := "authenticated_allowed", relation := "authenticated" }
          else if self then { allowed := true, reason := "owner_allowed", relation := "owner" }
          else if admin then { allowed := true, reason := "admin_allowed", relation := "admin" }
          else { allowed := false, reason := "relationship_denied", relation := "" }

/-! # Reason-normalization lemmas -/

theorem not_true_of_eq_false {b : Bool} (h : b = false) : ¬(b = true) := by
  rw [h]
  decide

theorem mem_addUniqueReason_left {acc : List String} {r x : String} (h : x ∈ acc) :
    x ∈ addUniqueReason acc r := by
  unfold addUniqueReason
  by_cases hc : (r.isEmpty || acc.contains r) = true
  · rw [ite_eq_left hc]
    exact h
  · have hcF : (r.isEmpty || acc.contains r) = false := by
      cases h : (r.isEmpty || acc.contains r) <;> simp_all
    rw [ite_eq_right (not_true_of_eq_false hcF)]
    exact List.mem_append_left [r] h

theorem mem_addUniqueReason_self {acc : List String} {x : String} (hx : x ≠ "") :
    x ∈ addUniqueReason acc x := by
  unfold addUniqueReason
  by_cases hc : (x.isEmpty || acc.contains x) = true
  · rcases (Bool.or_eq_true _ _).mp hc with hEmpty | hContains
    · rw [String.isEmpty_iff.mp hEmpty] at hx
      exact absurd rfl hx
    · rw [ite_eq_left hc]
      exact List.contains_iff_mem.mp hContains
  · have hcF : (x.isEmpty || acc.contains x) = false := by
      cases h : (x.isEmpty || acc.contains x) <;> simp_all
    rw [ite_eq_right (not_true_of_eq_false hcF)]
    exact List.mem_append_right acc (by simp)

theorem mem_foldl_addUniqueReason_left {l : List String} {acc : List String} {x : String}
    (h : x ∈ acc) : x ∈ l.foldl addUniqueReason acc := by
  induction l generalizing acc with
  | nil => exact h
  | cons r rs ih =>
      simp only [List.foldl_cons]
      exact ih (mem_addUniqueReason_left h)

theorem mem_foldl_addUniqueReason_of_mem {reasons : List String} {x : String}
    (hx : x ≠ "") (h : x ∈ reasons) :
    ∀ acc, x ∈ reasons.foldl addUniqueReason acc := by
  induction reasons with
  | nil => cases h
  | cons r rs ih =>
      intro acc
      simp only [List.foldl_cons]
      rcases List.mem_cons.mp h with rfl | hmem
      · exact mem_foldl_addUniqueReason_left (mem_addUniqueReason_self hx)
      · exact ih hmem (addUniqueReason acc r)

theorem mem_normalizeReasons_of_mem {reasons : List String} {x : String}
    (hx : x ≠ "") (h : x ∈ reasons) : x ∈ normalizeReasons reasons :=
  mem_foldl_addUniqueReason_of_mem hx h []

theorem contains_normalizeReasons_of_mem {reasons : List String} {x : String}
    (hx : x ≠ "") (h : x ∈ reasons) :
    (normalizeReasons reasons).contains x = true :=
  List.contains_iff_mem.mpr (mem_normalizeReasons_of_mem hx h)

/-! # Policy decision point theorems -/

/-- Missing identity fails closed; the middleware error mapper translates this
reason into a 401 authentication error rather than a generic 403. -/
theorem pdp_identity_missing_denies (input : PdpInput)
    (hMissing : input.identityResult.reasons.contains "identity_missing" = true) :
    (pdpDecide input).decision = "deny" ∧
      (pdpDecide input).reasons.contains "identity_missing" = true := by
  have hContains : (normalizeReasons
      (input.identityResult.reasons ++ ["identity_missing"])).contains
        "identity_missing" = true :=
    contains_normalizeReasons_of_mem (by decide) (by simp)
  unfold pdpDecide
  dsimp only
  rw [ite_eq_left hMissing]
  exact ⟨rfl, hContains⟩

theorem pdp_account_blocked_denies (input : PdpInput)
    (hNoMissing : input.identityResult.reasons.contains "identity_missing" = false)
    (hAccount : input.identityResult.reasons.any (fun r => r.startsWith "account_") = true) :
    (pdpDecide input).decision = "deny" ∧
      (pdpDecide input).reasons.contains "account_not_active" = true := by
  have hContains : (normalizeReasons
      (input.identityResult.reasons ++ ["account_not_active"])).contains
        "account_not_active" = true :=
    contains_normalizeReasons_of_mem (by decide) (by simp)
  unfold pdpDecide
  dsimp only
  rw [ite_eq_right (not_true_of_eq_false hNoMissing)]
  rw [ite_eq_left hAccount]
  exact ⟨rfl, hContains⟩

theorem pdp_tenant_mismatch_denies (input : PdpInput)
    (hNoMissing : input.identityResult.reasons.contains "identity_missing" = false)
    (hNoAccount : input.identityResult.reasons.any (fun r => r.startsWith "account_") = false)
    (hNoUnverified : (input.identityResult.reasons.contains "identity_unverified" &&
      isHighOrCritical input.sensitivity) = false)
    (hTenant : (input.relationship.reason == "tenant_mismatch") = true) :
    (pdpDecide input).decision = "deny" ∧
      (pdpDecide input).reasons.contains "tenant_mismatch" = true := by
  have hContains : (normalizeReasons
      (input.identityResult.reasons ++ ["tenant_mismatch"])).contains
        "tenant_mismatch" = true :=
    contains_normalizeReasons_of_mem (by decide) (by simp)
  unfold pdpDecide
  dsimp only
  rw [ite_eq_right (not_true_of_eq_false hNoMissing)]
  rw [ite_eq_right (not_true_of_eq_false hNoAccount)]
  rw [ite_eq_right (not_true_of_eq_false hNoUnverified)]
  rw [ite_eq_left hTenant]
  exact ⟨rfl, hContains⟩

theorem pdp_replay_detected_denies (input : PdpInput)
    (hNoMissing : input.identityResult.reasons.contains "identity_missing" = false)
    (hNoAccount : input.identityResult.reasons.any (fun r => r.startsWith "account_") = false)
    (hNoUnverified : (input.identityResult.reasons.contains "identity_unverified" &&
      isHighOrCritical input.sensitivity) = false)
    (hNoTenant : (input.relationship.reason == "tenant_mismatch") = false)
    (hReplayOk : input.replay.ok = false)
    (hReplayed : input.replay.replayed = true) :
    (pdpDecide input).decision = "deny" ∧
      (pdpDecide input).reasons.contains "replay_detected" = true := by
  have hContains : (normalizeReasons
      (input.identityResult.reasons ++ ["replay_detected"])).contains
        "replay_detected" = true :=
    contains_normalizeReasons_of_mem (by decide) (by simp)
  unfold pdpDecide
  dsimp only
  rw [ite_eq_right (not_true_of_eq_false hNoMissing)]
  rw [ite_eq_right (not_true_of_eq_false hNoAccount)]
  rw [ite_eq_right (not_true_of_eq_false hNoUnverified)]
  rw [ite_eq_right (not_true_of_eq_false hNoTenant)]
  rw [ite_eq_left (by rw [hReplayOk]; decide)]
  rw [ite_eq_left hReplayed]
  exact ⟨rfl, hContains⟩

theorem pdp_dpop_denied_denies (input : PdpInput)
    (hNoMissing : input.identityResult.reasons.contains "identity_missing" = false)
    (hNoAccount : input.identityResult.reasons.any (fun r => r.startsWith "account_") = false)
    (hNoUnverified : (input.identityResult.reasons.contains "identity_unverified" &&
      isHighOrCritical input.sensitivity) = false)
    (hNoTenant : (input.relationship.reason == "tenant_mismatch") = false)
    (hReplayOk : input.replay.ok = true)
    (hDpopOk : input.dpop.ok = false)
    (hDpopReasons : input.dpop.reasons = []) :
    (pdpDecide input).decision = "deny" ∧
      (pdpDecide input).reasons.contains "dpop_denied" = true := by
  have hContains : (normalizeReasons
      (input.identityResult.reasons ++ ["dpop_denied"])).contains
        "dpop_denied" = true :=
    contains_normalizeReasons_of_mem (by decide) (by simp)
  unfold pdpDecide
  dsimp only
  rw [ite_eq_right (not_true_of_eq_false hNoMissing)]
  rw [ite_eq_right (not_true_of_eq_false hNoAccount)]
  rw [ite_eq_right (not_true_of_eq_false hNoUnverified)]
  rw [ite_eq_right (not_true_of_eq_false hNoTenant)]
  rw [ite_eq_right (by rw [hReplayOk]; decide)]
  rw [ite_eq_left (by rw [hDpopOk]; decide)]
  rw [hDpopReasons]
  dsimp only [firstReasonOr]
  exact ⟨rfl, hContains⟩

theorem pdp_step_up_required (input : PdpInput)
    (hNoMissing : input.identityResult.reasons.contains "identity_missing" = false)
    (hNoAccount : input.identityResult.reasons.any (fun r => r.startsWith "account_") = false)
    (hNoUnverified : (input.identityResult.reasons.contains "identity_unverified" &&
      isHighOrCritical input.sensitivity) = false)
    (hNoTenant : (input.relationship.reason == "tenant_mismatch") = false)
    (hReplayOk : input.replay.ok = true)
    (hDpopOk : input.dpop.ok = true)
    (hDeviceOk : input.device.ok = true)
    (hStepRequired : input.stepUp.requiredByPolicy = true)
    (hStepEnabled : input.stepUp.enabled = true)
    (hStepFresh : input.stepUp.fresh = false) :
    (pdpDecide input).decision = "step_up_required" ∧
      (pdpDecide input).reasons.contains "stale_or_missing_step_up" = true := by
  have hContains : (normalizeReasons
      (input.identityResult.reasons ++ ["stale_or_missing_step_up"])).contains
        "stale_or_missing_step_up" = true :=
    contains_normalizeReasons_of_mem (by decide) (by simp)
  have hStep : (input.stepUp.requiredByPolicy && input.stepUp.enabled &&
      !input.stepUp.fresh) = true := by simp [hStepRequired, hStepEnabled, hStepFresh]
  unfold pdpDecide
  dsimp only
  rw [ite_eq_right (not_true_of_eq_false hNoMissing)]
  rw [ite_eq_right (not_true_of_eq_false hNoAccount)]
  rw [ite_eq_right (not_true_of_eq_false hNoUnverified)]
  rw [ite_eq_right (not_true_of_eq_false hNoTenant)]
  rw [ite_eq_right (by rw [hReplayOk]; decide)]
  rw [ite_eq_right (by rw [hDpopOk]; decide)]
  rw [ite_eq_right (by rw [hDeviceOk]; decide)]
  rw [ite_eq_left hStep]
  exact ⟨rfl, hContains⟩

theorem pdp_admin_action_requires_admin (input : PdpInput)
    (hNoMissing : input.identityResult.reasons.contains "identity_missing" = false)
    (hNoAccount : input.identityResult.reasons.any (fun r => r.startsWith "account_") = false)
    (hNoUnverified : (input.identityResult.reasons.contains "identity_unverified" &&
      isHighOrCritical input.sensitivity) = false)
    (hNoTenant : (input.relationship.reason == "tenant_mismatch") = false)
    (hReplayOk : input.replay.ok = true)
    (hDpopOk : input.dpop.ok = true)
    (hDeviceOk : input.device.ok = true)
    (hStepGuard : (input.stepUp.requiredByPolicy && input.stepUp.enabled &&
      !input.stepUp.fresh) = false)
    (hRelAllowed : input.relationship.allowed = true)
    (hAdminAction : adminActionRequired input.action = true)
    (hNoAdmin : input.identityResult.identity.hasAdminRole = false) :
    (pdpDecide input).decision = "deny" ∧
      (pdpDecide input).reasons.contains "admin_required" = true := by
  have hContains : (normalizeReasons
      (input.identityResult.reasons ++ ["admin_required"])).contains
        "admin_required" = true :=
    contains_normalizeReasons_of_mem (by decide) (by simp)
  have hAdminGuard : (adminActionRequired input.action &&
      !input.identityResult.identity.hasAdminRole) = true := by
    simp [hAdminAction, hNoAdmin]
  unfold pdpDecide
  dsimp only
  rw [ite_eq_right (not_true_of_eq_false hNoMissing)]
  rw [ite_eq_right (not_true_of_eq_false hNoAccount)]
  rw [ite_eq_right (not_true_of_eq_false hNoUnverified)]
  rw [ite_eq_right (not_true_of_eq_false hNoTenant)]
  rw [ite_eq_right (by rw [hReplayOk]; decide)]
  rw [ite_eq_right (by rw [hDpopOk]; decide)]
  rw [ite_eq_right (by rw [hDeviceOk]; decide)]
  rw [ite_eq_right (not_true_of_eq_false hStepGuard)]
  rw [ite_eq_right (by rw [hRelAllowed]; decide)]
  rw [ite_eq_left hAdminGuard]
  exact ⟨rfl, hContains⟩

theorem pdp_policy_failure_critical_denies (input : PdpInput)
    (hNoMissing : input.identityResult.reasons.contains "identity_missing" = false)
    (hNoAccount : input.identityResult.reasons.any (fun r => r.startsWith "account_") = false)
    (hNoUnverified : (input.identityResult.reasons.contains "identity_unverified" &&
      isHighOrCritical input.sensitivity) = false)
    (hNoTenant : (input.relationship.reason == "tenant_mismatch") = false)
    (hReplayOk : input.replay.ok = true)
    (hDpopOk : input.dpop.ok = true)
    (hDeviceOk : input.device.ok = true)
    (hStepGuard : (input.stepUp.requiredByPolicy && input.stepUp.enabled &&
      !input.stepUp.fresh) = false)
    (hRelAllowed : input.relationship.allowed = true)
    (hNoAdminRequired : (adminActionRequired input.action &&
      !input.identityResult.identity.hasAdminRole) = false)
    (hPolicyFailure : input.policyFailure = true)
    (hCritical : isCritical input.sensitivity = true) :
    (pdpDecide input).decision = "deny" ∧
      (pdpDecide input).reasons.contains "policy_engine_failed" = true := by
  have hContains : (normalizeReasons
      (input.identityResult.reasons ++ ["policy_engine_failed"])).contains
        "policy_engine_failed" = true :=
    contains_normalizeReasons_of_mem (by decide) (by simp)
  have hFailureGuard : (input.policyFailure && isCritical input.sensitivity) = true := by
    simp [hPolicyFailure, hCritical]
  unfold pdpDecide
  dsimp only
  rw [ite_eq_right (not_true_of_eq_false hNoMissing)]
  rw [ite_eq_right (not_true_of_eq_false hNoAccount)]
  rw [ite_eq_right (not_true_of_eq_false hNoUnverified)]
  rw [ite_eq_right (not_true_of_eq_false hNoTenant)]
  rw [ite_eq_right (by rw [hReplayOk]; decide)]
  rw [ite_eq_right (by rw [hDpopOk]; decide)]
  rw [ite_eq_right (by rw [hDeviceOk]; decide)]
  rw [ite_eq_right (not_true_of_eq_false hStepGuard)]
  rw [ite_eq_right (by rw [hRelAllowed]; decide)]
  rw [ite_eq_right (not_true_of_eq_false hNoAdminRequired)]
  rw [ite_eq_left hFailureGuard]
  exact ⟨rfl, hContains⟩

/-! # Relationship authorization theorems -/

theorem relCan_identity_missing_denies (identity : RelIdentity) (action : String)
    (resource : Option RelResource) (context : RelContext)
    (hMissing : (normalizeId identity.userId).isEmpty = true) :
    (relCan identity action resource context).allowed = false ∧
      (relCan identity action resource context).reason = "identity_missing" := by
  simp [relCan, hMissing]

theorem relCan_tenant_mismatch_denies (identity : RelIdentity) (action : String)
    (res : RelResource) (context : RelContext)
    (hUser : (normalizeId identity.userId).isEmpty = false)
    (hTenant1 : identity.tenantId.isEmpty = false)
    (hTenant2 : res.tenantId.isEmpty = false)
    (hDiff : (normalizeId identity.tenantId != normalizeId res.tenantId) = true) :
    (relCan identity action (some res) context).allowed = false ∧
      (relCan identity action (some res) context).reason = "tenant_mismatch" := by
  simp [relCan, hUser, hTenant1, hTenant2, hDiff]

theorem relCan_support_cannot_refund (identity : RelIdentity) (action : String)
    (res : RelResource) (context : RelContext)
    (hUser : (normalizeId identity.userId).isEmpty = false)
    (hTenantOk : (!identity.tenantId.isEmpty && !res.tenantId.isEmpty &&
      (normalizeId identity.tenantId != normalizeId res.tenantId)) = false)
    (hRefund : (normalizeAction action).startsWith "payment.refund" = true)
    (hSupport : relHasRole identity "support" = true)
    (hNoAdminRole : identity.hasAdminRole = false) :
    (relCan identity action (some res) context).allowed = false ∧
      (relCan identity action (some res) context).reason = "support_cannot_refund" := by
  simp [relCan, hUser, hTenantOk, hRefund, hSupport, hNoAdminRole]

theorem relCan_admin_action_requires_admin (identity : RelIdentity) (action : String)
    (res : RelResource) (context : RelContext)
    (hUser : (normalizeId identity.userId).isEmpty = false)
    (hTenantOk : (!identity.tenantId.isEmpty && !res.tenantId.isEmpty &&
      (normalizeId identity.tenantId != normalizeId res.tenantId)) = false)
    (hNotRefund : (normalizeAction action).startsWith "payment.refund" = false)
    (hAdminAction : ((normalizeAction action).startsWith "admin." ||
      (normalizeAction action).startsWith "security.") = true)
    (hAdmin : (identity.hasAdminRole || relHasRole identity "admin") = false) :
    (relCan identity action (some res) context).allowed = false ∧
      (relCan identity action (some res) context).reason = "admin_required" := by
  simp [relCan, hUser, hTenantOk, hNotRefund, hAdminAction, hAdmin]

theorem relCan_payment_requires_buyer_or_admin (identity : RelIdentity) (action : String)
    (res : RelResource) (context : RelContext)
    (hUser : (normalizeId identity.userId).isEmpty = false)
    (hTenantOk : (!identity.tenantId.isEmpty && !res.tenantId.isEmpty &&
      (normalizeId identity.tenantId != normalizeId res.tenantId)) = false)
    (hNotRefund : (normalizeAction action).startsWith "payment.refund" = false)
    (hNotAdminAction : ((normalizeAction action).startsWith "admin." ||
      (normalizeAction action).startsWith "security.") = false)
    (hNotAuth : (normalizeAction action).startsWith "auth." = false)
    (hPayment : ((normalizeAction action).startsWith "payment." ||
      res.resourceType == "payment" || res.resourceType == "refund") = true)
    (hNoBuyer : ((relSame (normalizeId identity.userId) res.ownerId ||
      relSame (normalizeId identity.userId) res.userId) ||
      relSame (normalizeId identity.userId) res.buyerId) = false)
    (hAdmin : (identity.hasAdminRole || relHasRole identity "admin") = false) :
    (relCan identity action (some res) context).allowed = false ∧
      (relCan identity action (some res) context).reason = "payment_relationship_denied" := by
  simp [relCan, hUser, hTenantOk, hNotRefund, hNotAdminAction, hNotAuth, hPayment, hNoBuyer,
    hAdmin]

end AuraAuthz
