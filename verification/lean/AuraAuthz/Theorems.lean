import AuraAuthz.Basic
import AuraAuthz.PolicyData

namespace AuraAuthz

@[simp] theorem emptyDecision_allowed (allowed : Bool) (reason code : String)
    (statusCode : Nat) (message : String) :
    (emptyDecision allowed reason code statusCode message).allowed = allowed := rfl

@[simp] theorem policyDecision_allowed (allowed : Bool) (reason code : String)
    (statusCode : Nat) (message : String) (policy : Policy) (jitRequired : Bool)
    (grantId : String) :
    (policyDecision allowed reason code statusCode message policy jitRequired grantId).allowed
      = allowed := rfl

/-! # Route/segment lemmas -/

theorem matchRoutePart_empty {p : String} (h : matchRoutePart p "" = true) : p = "" := by
  unfold matchRoutePart at h
  by_cases hp : p.startsWith ":" = true
  · simp [hp] at h
  · simp [hp] at h
    exact h

theorem matchRoutePart_literal {p lit : String} (h : matchRoutePart p lit = true) :
    p = lit ∨ p.startsWith ":" = true := by
  unfold matchRoutePart at h
  by_cases hp : p.startsWith ":" = true
  · exact Or.inr hp
  · left
    simp [hp] at h
    exact h

theorem matchRouteParts_admin_prefix {ps qs : List String} {rest : List String}
    (h : matchRouteParts ps qs = true)
    (hq : qs = "" :: "api" :: "admin" :: rest) :
    ∃ a b tail, ps = "" :: a :: b :: tail ∧
      (a = "api" ∨ a.startsWith ":" = true) ∧
      (b = "admin" ∨ b.startsWith ":" = true) := by
  subst hq
  cases ps with
  | nil => simp [matchRouteParts] at h
  | cons p0 ps1 =>
    cases ps1 with
    | nil => simp [matchRouteParts] at h
    | cons p1 ps2 =>
      cases ps2 with
      | nil => simp [matchRouteParts] at h
      | cons p2 ps3 =>
        simp only [matchRouteParts, Bool.and_eq_true] at h
        obtain ⟨h0, h1, h2, _⟩ := h
        have e0 := matchRoutePart_empty h0
        have e1 := matchRoutePart_literal h1
        have e2 := matchRoutePart_literal h2
        exact ⟨p1, p2, ps3, by simp [e0], e1, e2⟩

theorem isAdminRequestPath_spec {path : String} (h : isAdminRequestPath path = true) :
    ∃ rest, (normalizeRequestPath path).splitOn "/" = "" :: "api" :: "admin" :: rest := by
  unfold isAdminRequestPath at h
  split at h
  · rename_i rest heq
    exact ⟨rest, heq⟩
  · cases h

theorem routePatternMatchesPath_implies_couldMatchAdmin {pattern path : String}
    (hm : routePatternMatchesPath pattern path = true)
    (ha : isAdminRequestPath path = true) : couldMatchAdminPath pattern = true := by
  obtain ⟨rest, hrest⟩ := isAdminRequestPath_spec ha
  unfold routePatternMatchesPath at hm
  unfold couldMatchAdminPath
  by_cases hnp : (normalizeRequestPath pattern).isEmpty = true
  · simp [hnp] at hm
    have hpathEmpty : normalizeRequestPath path = "" := hm
    rw [hpathEmpty] at hrest
    have hsplit : String.splitOn "" "/" = [""] := by native_decide
    rw [hsplit] at hrest
    cases hrest
  · simp [hnp] at hm
    rw [hrest] at hm
    obtain ⟨a, b, tail, hsplit, ha', hb'⟩ := matchRouteParts_admin_prefix hm rfl
    rw [hsplit]
    simp only [Bool.and_eq_true, Bool.or_eq_true, beq_iff_eq]
    constructor
    · rcases ha' with rfl | hpre
      · exact Or.inr rfl
      · exact Or.inl hpre
    · rcases hb' with rfl | hpre
      · exact Or.inr rfl
      · exact Or.inl hpre

theorem resolveAuthorizationPolicy_some {method path : String} {policies : List Policy}
    {policy : Policy}
    (h : resolveAuthorizationPolicy method path policies = some policy) :
    policy ∈ policies ∧ normalizeMethod policy.method = normalizeMethod method ∧
      routePatternMatchesPath policy.path path = true := by
  simp only [resolveAuthorizationPolicy] at h
  split at h
  · cases h
  · rename_i hNotEmpty
    have hPred := List.find?_some h
    have hMem := List.mem_of_find?_eq_some h
    simp only [Bool.and_eq_true, beq_iff_eq] at hPred
    exact ⟨hMem, hPred.1, hPred.2⟩

/-! # `evaluateAuthorization` properties -/

theorem evaluateAuthorization_noPolicy_admin_denies (req : AuthzRequest)
    (hPolicy : req.policy = none)
    (hResolve : resolveAuthorizationPolicy req.method req.path req.policies = none)
    (hAdmin : isAdminRequestPath req.path = true) :
    (evaluateAuthorization req).allowed = false := by
  simp [evaluateAuthorization, hPolicy, hResolve, hAdmin]

theorem evaluateAuthorization_noPolicy_nonAdmin_denies (req : AuthzRequest)
    (hPolicy : req.policy = none)
    (hResolve : resolveAuthorizationPolicy req.method req.path req.policies = none)
    (hNotAdmin : isAdminRequestPath req.path = false) :
    (evaluateAuthorization req).allowed = false := by
  simp [evaluateAuthorization, hPolicy, hResolve, hNotAdmin]

/-- Every unmatched route is denied, whether or not it sits under `/api/admin`. -/
theorem evaluateAuthorization_noPolicy_denies (req : AuthzRequest)
    (hPolicy : req.policy = none)
    (hResolve : resolveAuthorizationPolicy req.method req.path req.policies = none) :
    (evaluateAuthorization req).allowed = false := by
  unfold evaluateAuthorization
  simp only [hPolicy, hResolve]
  split
  · rfl
  · rfl

theorem evaluateAuthorization_allowed_iff (req : AuthzRequest) :
    (evaluateAuthorization req).allowed = true ↔
      match req.policy with
      | some policy => (evalPolicy req policy).allowed = true
      | none =>
          match resolveAuthorizationPolicy req.method req.path req.policies with
          | some policy => (evalPolicy req policy).allowed = true
          | none => False := by
  unfold evaluateAuthorization
  cases h : req.policy with
  | some policy => simp
  | none =>
      simp only
      cases hResolve : resolveAuthorizationPolicy req.method req.path req.policies with
      | some policy => simp
      | none =>
          simp only
          split <;> simp

theorem evalPolicy_allowed_iff (req : AuthzRequest) (policy : Policy) :
    (evalPolicy req policy).allowed = true ↔
      (policy.role = "" ∨ hasRole req.user policy.role = true) ∧
      (policy.permission = "" ∨ hasPermission req.user policy.permission = true) ∧
      (isPrivilegedApprovalRequired policy.permission req.jitAccessEnabled
          req.approvalRequiredFor = false ∨
        (findActiveGrant (effectiveGrants req) policy.permission req.now).isSome = true) := by
  unfold evalPolicy
  by_cases hRole : (policy.role.isEmpty || hasRole req.user policy.role) = true
  · have hRoleProp : policy.role = "" ∨ hasRole req.user policy.role = true := by
      rcases (Bool.or_eq_true _ _).mp hRole with h | h
      · exact Or.inl (String.isEmpty_iff.mp h)
      · exact Or.inr h
    by_cases hPerm : (policy.permission.isEmpty || hasPermission req.user policy.permission) = true
    · have hPermProp : policy.permission = "" ∨ hasPermission req.user policy.permission = true := by
        rcases (Bool.or_eq_true _ _).mp hPerm with h | h
        · exact Or.inl (String.isEmpty_iff.mp h)
        · exact Or.inr h
      by_cases hJit : isPrivilegedApprovalRequired policy.permission req.jitAccessEnabled
          req.approvalRequiredFor = true
      · cases hGrant : findActiveGrant (effectiveGrants req) policy.permission req.now with
        | none => simp [hRole, hPerm, hJit, hRoleProp, hPermProp]
        | some g => simp [hRole, hPerm, hJit, hRoleProp, hPermProp]
      · simp [hRole, hPerm, hJit, hRoleProp, hPermProp]
    · have hPermNot : ¬(policy.permission = "" ∨
          hasPermission req.user policy.permission = true) := by
        intro h
        apply hPerm
        rcases h with h0 | h0
        · rw [h0]
          simp [String.isEmpty_iff]
        · simp [h0]
      simp [hRole, hPerm, hRoleProp, hPermNot]
  · have hRoleNot : ¬(policy.role = "" ∨ hasRole req.user policy.role = true) := by
      intro h
      apply hRole
      rcases h with h0 | h0
      · rw [h0]
        simp [String.isEmpty_iff]
      · simp [h0]
    simp [hRole, hRoleNot]

theorem evalPolicy_jitRequired_without_grant_denies (req : AuthzRequest) (policy : Policy)
    (hJit : isPrivilegedApprovalRequired policy.permission req.jitAccessEnabled
      req.approvalRequiredFor = true)
    (hGrant : findActiveGrant (effectiveGrants req) policy.permission req.now = none) :
    (evalPolicy req policy).allowed = false := by
  unfold evalPolicy
  by_cases hRole : (policy.role.isEmpty || hasRole req.user policy.role) = true
  · by_cases hPerm : (policy.permission.isEmpty || hasPermission req.user policy.permission) = true
    · simp [hRole, hPerm, hJit, hGrant]
    · simp [hRole, hPerm]
  · simp [hRole]

theorem evalPolicy_jitRequired_with_grant_allows (req : AuthzRequest) (policy : Policy)
    (grant : Grant)
    (hRole : (policy.role.isEmpty || hasRole req.user policy.role) = true)
    (hPerm : (policy.permission.isEmpty || hasPermission req.user policy.permission) = true)
    (hJit : isPrivilegedApprovalRequired policy.permission req.jitAccessEnabled
      req.approvalRequiredFor = true)
    (hGrant : findActiveGrant (effectiveGrants req) policy.permission req.now = some grant) :
    (evalPolicy req policy).allowed = true := by
  unfold evalPolicy
  simp [hRole, hPerm, hJit, hGrant]

/-! # Actual policy data checks -/

def policyEntryWellFormed (policy : Policy) : Bool :=
  !(normalizeMethod policy.method).isEmpty &&
  !(normalizeRequestPath policy.path).isEmpty &&
  !policy.permission.isEmpty &&
  !policy.role.isEmpty &&
  !policy.assurance.isEmpty &&
  normText policy.permission == policy.permission &&
  policy.middleware.contains "protect"

def policyCouldMatchAdminRoleOk (policy : Policy) : Bool :=
  !(couldMatchAdminPath policy.path) || policy.role == "admin"

/-- Admin-role policies are gated by the `admin` middleware (which consults
`evaluateAuthorization`). Admin-gated routes outside `/api/admin` carry that
middleware too, so `couldMatchAdminPath` is no longer required for every
admin-role policy. -/
def policyAdminRoleHasAdminMiddleware (policy : Policy) : Bool :=
  policy.role != "admin" || policy.middleware.contains "admin"

def routeShape (path : String) : List String :=
  ((normalizeRequestPath path).splitOn "/").map
    (fun segment => if segment.startsWith ":" then ":" else segment)

def policyNoDuplicateShape (policy : Policy) : Bool :=
  let shape := routeShape policy.path
  let method := normalizeMethod policy.method
  (PolicyData.entries.filter (fun other =>
    normalizeMethod other.method == method && routeShape other.path == shape)).length == 1

def canonicalAdminUser : Option User := some { isAdmin := true }

def canonicalRegularUser : Option User := some {}

def policyAdminSatisfied : Bool :=
  PolicyData.entries.all (fun policy =>
    policy.role != "admin" ||
      (hasRole canonicalAdminUser policy.role && hasPermission canonicalAdminUser policy.permission))

def policyUserSatisfied : Bool :=
  PolicyData.entries.all (fun policy =>
    policy.role == "admin" ||
      (hasRole canonicalRegularUser policy.role && hasPermission canonicalRegularUser policy.permission))

def policyRegularUserDeniedAdminPolicies : Bool :=
  PolicyData.entries.all (fun policy =>
    policy.role != "admin" ||
      (!hasRole canonicalRegularUser policy.role && !hasPermission canonicalRegularUser policy.permission))

theorem policyData_wellFormed : PolicyData.entries.all policyEntryWellFormed = true := by
  native_decide

theorem policyData_wellFormed_spec (policy : Policy) (h : policy ∈ PolicyData.entries) :
    policyEntryWellFormed policy = true :=
  (List.all_eq_true.mp policyData_wellFormed) policy h

theorem policyData_adminSurfaceRole (policy : Policy) (h : policy ∈ PolicyData.entries) :
    couldMatchAdminPath policy.path = true → policy.role = "admin" := by
  have hAll : PolicyData.entries.all policyCouldMatchAdminRoleOk = true := by native_decide
  have hOk := (List.all_eq_true.mp hAll) policy h
  unfold policyCouldMatchAdminRoleOk at hOk
  intro hAdmin
  rw [hAdmin] at hOk
  simp at hOk
  exact hOk

theorem policyData_adminRoleHasAdminMiddleware (policy : Policy)
    (h : policy ∈ PolicyData.entries) :
    policy.role = "admin" → policy.middleware.contains "admin" = true := by
  have hAll : PolicyData.entries.all policyAdminRoleHasAdminMiddleware = true := by
    native_decide
  have hOk := (List.all_eq_true.mp hAll) policy h
  unfold policyAdminRoleHasAdminMiddleware at hOk
  intro hRole
  rw [hRole] at hOk
  simp at hOk
  exact List.contains_iff_mem.mpr hOk

theorem policyData_uniqueShapes : PolicyData.entries.all policyNoDuplicateShape = true := by
  native_decide

theorem policyData_adminSatisfied : policyAdminSatisfied = true := by native_decide

theorem policyData_userSatisfied : policyUserSatisfied = true := by native_decide

theorem policyData_regularUserDeniedAdminPolicies :
    policyRegularUserDeniedAdminPolicies = true := by native_decide

/-- **Admin-surface non-admin denial (central PDP).**

For the live policy table, any request whose normalized path sits under
`/api/admin` is denied by `evaluateAuthorization` for every actor that does not
hold the `admin` role - regardless of method, path parameters, JIT grants, or
explicit permission strings. -/
theorem admin_surface_non_admin_denied (req : AuthzRequest)
    (hPolicy : req.policy = none)
    (hPolicies : req.policies = PolicyData.entries)
    (hNoAdmin : hasRole req.user "admin" = false)
    (hAdminPath : isAdminRequestPath req.path = true) :
    (evaluateAuthorization req).allowed = false := by
  unfold evaluateAuthorization
  simp only [hPolicy]
  cases hResolve : resolveAuthorizationPolicy req.method req.path req.policies with
  | none =>
      simp [hAdminPath]
  | some policy =>
      obtain ⟨hMem, _, hMatch⟩ := resolveAuthorizationPolicy_some hResolve
      rw [hPolicies] at hMem
      have hCould : couldMatchAdminPath policy.path = true :=
        routePatternMatchesPath_implies_couldMatchAdmin hMatch hAdminPath
      have hRole : policy.role = "admin" :=
        policyData_adminSurfaceRole policy hMem hCould
      have hDenied : (evalPolicy req policy).allowed = false := by
        unfold evalPolicy
        have hRoleNonEmpty : policy.role.isEmpty = false := by
          rw [hRole]
          rfl
        have hRoleNotOk : (policy.role.isEmpty || hasRole req.user policy.role) = false := by
          rw [hRoleNonEmpty]
          simp [hRole, hNoAdmin]
        simp [hRoleNotOk]
      simp [hDenied]

end AuraAuthz
