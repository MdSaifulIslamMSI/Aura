import AuraAuthz.Basic
import AuraAuthz.AuthShield

namespace AuraAuthz

/-! # Sensitive-action assurance policy model

Mirrors `server/security/sensitiveActionPolicy.js` together with the category
matrix and WebAuthn credential rules it uses. Timestamps are numeric epoch
milliseconds (date-string parsing lives outside this model). -/

structure SensitiveConfig where
  enabled : Bool := true
  rollbackEnabled : Bool := false
  production : Bool := false
  requireWebAuthnForAdminStateChanges : Bool := false
  requireWebAuthnForAdminSecurityChanges : Bool := false
  adminBreakGlassEnabled : Bool := false
  recentAuthWindowMinutes : Nat := 15

structure TrustedDevice where
  method : String := ""
  webauthnCredentialIdBase64Url : String := ""
  credentialId : String := ""
  revokedAt : String := ""
  expiresAt : Nat := 0
  credentialScope : String := ""
  adminEligibility : String := ""
  webauthnUserVerified : Option Bool := none
  webauthnUserVerification : String := ""

structure SensitiveActor where
  _id : String := ""
  id : String := ""
  userId : String := ""
  isAdmin : Bool := false
  role : String := ""
  roles : List String := []
  adminRoles : List String := []
  trustedDevices : List TrustedDevice := []
  amr : List String := []
  webAuthnStepUpUntil : Nat := 0

structure SensitiveContext where
  authAgeSeconds : Option Int := none
  recentAuth : Bool := false
  authFresh : Bool := false
  stepUpFresh : Bool := false
  webAuthnStepUpFresh : Bool := false
  freshWebAuthnStepUp : Bool := false
  webAuthnStepUpUntil : Nat := 0
  authMethod : String := ""
  deviceMethod : String := ""
  amr : List String := []
  breakGlass : Bool := false

structure SensitiveInput where
  action : String := "unknown"
  category : String := ""
  riskLevel : String := "low"
  actor : SensitiveActor := {}
  context : SensitiveContext := {}
  config : SensitiveConfig := {}
  resourceType : String := ""
  resourceTypeHint : String := ""
  now : Nat := 0

structure SensitiveDecision where
  allowed : Bool := false
  reason : String := ""
  requiredAssurance : List String := []
  action : String := "unknown"
  category : String := ""
  riskLevel : String := "low"
  telemetryCode : String := ""
  resourceType : String := ""
  actorUserId : String := ""
  rollbackAllowed : Bool := false

structure CategoryPolicy where
  requiredAssurance : List String := []
  knownCategory : Bool := false
  failClosedInProduction : Bool := false

/-- Mirrors `SENSITIVE_ACTION_CATEGORIES` in `config/sensitiveActionPolicy.js`. -/
def sensitiveKnownCategories : List String :=
  ["ADMIN_STATE_CHANGE", "ADMIN_USER_MANAGEMENT", "ADMIN_SECURITY_CONFIG_CHANGE",
    "PAYMENT_REFUND", "PAYMENT_PAYOUT_CHANGE", "PAYMENT_WEBHOOK_REPLAY_RISK",
    "ORDER_STATUS_CHANGE", "SELLER_APPROVAL_CHANGE", "UPLOAD_WRITE", "MODERATION_ACTION",
    "ACCOUNT_RECOVERY_CHANGE", "PASSWORD_OR_AUTH_FACTOR_CHANGE", "API_KEY_OR_TOKEN_CHANGE",
    "DATA_EXPORT", "DATA_DELETE", "AI_TOOL_ACTION"]

def sensitiveAdminCategories : List String :=
  ["ADMIN_STATE_CHANGE", "ADMIN_USER_MANAGEMENT", "ADMIN_SECURITY_CONFIG_CHANGE",
    "DATA_EXPORT", "DATA_DELETE"]

def sensitiveAdminPaymentCategories : List String :=
  ["PAYMENT_REFUND", "PAYMENT_PAYOUT_CHANGE"]

def sensitiveRecentAuthCategories : List String :=
  ["ADMIN_STATE_CHANGE", "ADMIN_USER_MANAGEMENT", "PAYMENT_REFUND", "PAYMENT_PAYOUT_CHANGE",
    "ACCOUNT_RECOVERY_CHANGE", "PASSWORD_OR_AUTH_FACTOR_CHANGE", "DATA_DELETE"]

def sensitiveFailClosedCategories : List String :=
  ["ADMIN_USER_MANAGEMENT", "ADMIN_SECURITY_CONFIG_CHANGE", "PAYMENT_REFUND",
    "PAYMENT_PAYOUT_CHANGE", "ACCOUNT_RECOVERY_CHANGE", "DATA_DELETE"]

def sensitiveHasAdminRole (actor : SensitiveActor) : Bool :=
  actor.isAdmin ||
    ((actor.role :: (actor.roles ++ actor.adminRoles)).map normText).contains "admin"

/-- Mirrors `getCategoryPolicy`. -/
def sensitiveCategoryPolicy (category : String) (config : SensitiveConfig)
    (actor : SensitiveActor) : CategoryPolicy :=
  let adminActor := sensitiveHasAdminRole actor
  let base := ["authenticated"]
  let withAdmin :=
    if sensitiveAdminCategories.contains category
        || (adminActor && sensitiveAdminPaymentCategories.contains category) then
      base ++ ["admin"]
    else base
  let withRecent :=
    if sensitiveRecentAuthCategories.contains category then
      withAdmin ++ ["recent_auth"]
    else withAdmin
  let withAdminStateWebAuthn :=
    if (category == "ADMIN_STATE_CHANGE" || category == "ADMIN_USER_MANAGEMENT")
        && config.requireWebAuthnForAdminStateChanges then
      withRecent ++ ["webauthn_registered", "fresh_webauthn_step_up"]
    else withRecent
  let withAdminPaymentWebAuthn :=
    if adminActor && (category == "PAYMENT_REFUND" || category == "PAYMENT_PAYOUT_CHANGE")
        && config.requireWebAuthnForAdminStateChanges then
      withAdminStateWebAuthn ++ ["webauthn_registered", "fresh_webauthn_step_up"]
    else withAdminStateWebAuthn
  let withSecurityWebAuthn :=
    if category == "ADMIN_SECURITY_CONFIG_CHANGE"
        && config.requireWebAuthnForAdminSecurityChanges then
      withAdminPaymentWebAuthn ++ ["webauthn_registered", "fresh_webauthn_step_up"]
    else withAdminPaymentWebAuthn
  { requiredAssurance := withSecurityWebAuthn,
    knownCategory := sensitiveKnownCategories.contains category,
    failClosedInProduction := sensitiveFailClosedCategories.contains category }

def observedWebAuthnUserVerification (entry : TrustedDevice) : Bool :=
  match entry.webauthnUserVerified with
  | some true => true
  | some false => false
  | none => normText entry.webauthnUserVerification == "required"

def activeWebAuthnCredential (entry : TrustedDevice) (now : Nat) : Bool :=
  let method := normText entry.method
  let credentialId := firstNonEmpty
    [normalizeId entry.webauthnCredentialIdBase64Url, normalizeId entry.credentialId]
  if method != "webauthn" && credentialId.isEmpty then false
  else if !entry.revokedAt.isEmpty then false
  else if entry.expiresAt > 0 && entry.expiresAt <= now then false
  else true

def hasRegisteredWebAuthnCredential (actor : SensitiveActor) (now : Nat) : Bool :=
  actor.trustedDevices.any (fun entry =>
    activeWebAuthnCredential entry now &&
      (if !actor.isAdmin then true
       else normText entry.credentialScope == "admin"
         && normText entry.adminEligibility == "verified"
         && observedWebAuthnUserVerification entry))

def hasFreshWebAuthnStepUp (actor : SensitiveActor) (context : SensitiveContext)
    (now : Nat) : Bool :=
  if context.webAuthnStepUpFresh || context.freshWebAuthnStepUp then true
  else
    let activeUntil :=
      if context.webAuthnStepUpUntil != 0 then context.webAuthnStepUpUntil
      else actor.webAuthnStepUpUntil
    let methods :=
      ([context.authMethod, context.deviceMethod] ++ context.amr ++ actor.amr).map normText
    activeUntil > now &&
      methods.any (fun method => method == "webauthn" || method == "passkey")

def hasRecentAuth (context : SensitiveContext) (config : SensitiveConfig) : Bool :=
  if context.recentAuth || context.authFresh then true
  else if context.stepUpFresh || context.webAuthnStepUpFresh then true
  else
    match context.authAgeSeconds with
    | some age => age ≥ 0 && age ≤ Int.ofNat (config.recentAuthWindowMinutes * 60)
    | none => false

def sensitiveRequired (input : SensitiveInput) : List String :=
  normalizeReasons (sensitiveCategoryPolicy input.category input.config input.actor).requiredAssurance

def sensitiveActorId (input : SensitiveInput) : String :=
  normalizeId (firstNonEmpty [input.actor._id, input.actor.id, input.actor.userId])

def sensitiveAuthGuard (input : SensitiveInput) : Bool :=
  (sensitiveRequired input).contains "authenticated" && (sensitiveActorId input).isEmpty

def sensitiveAdminGuard (input : SensitiveInput) : Bool :=
  (sensitiveRequired input).contains "admin" && !sensitiveHasAdminRole input.actor

def sensitiveRecentGuard (input : SensitiveInput) : Bool :=
  (sensitiveRequired input).contains "recent_auth" &&
    !hasRecentAuth input.context input.config

def sensitiveWebAuthnGuard (input : SensitiveInput) : Bool :=
  (sensitiveRequired input).contains "webauthn_registered" &&
    !hasRegisteredWebAuthnCredential input.actor input.now

def sensitiveFreshStepUpGuard (input : SensitiveInput) : Bool :=
  (sensitiveRequired input).contains "fresh_webauthn_step_up" &&
    !hasFreshWebAuthnStepUp input.actor input.context input.now

/-- Mirrors the production fail-closed guard in `evaluateSensitiveActionPolicy`:
in production the category must be known, must require authentication, and any
fail-closed category must carry more than the bare `authenticated` requirement. -/
def sensitiveProductionGuard (input : SensitiveInput) : Bool :=
  let policy := sensitiveCategoryPolicy input.category input.config input.actor
  let required := policy.requiredAssurance
  input.config.production &&
    (!policy.knownCategory ||
      !required.contains "authenticated" ||
      (policy.failClosedInProduction && required.length < 2))

def buildSensitiveDecision (input : SensitiveInput) (allowed : Bool) (reason : String)
    (rollback : Bool := false) (rt : String := input.resourceType) : SensitiveDecision :=
  let required := sensitiveRequired input
  let finalReason := if reason.isEmpty then (if allowed then "allowed" else "denied") else reason
  let rawTelemetryReason := if reason.isEmpty then "unknown" else reason
  { allowed := allowed, reason := finalReason, requiredAssurance := required,
    action := input.action, category := input.category, riskLevel := input.riskLevel,
    telemetryCode := "security.policy." ++ (if allowed then "allowed" else "denied")
      ++ "." ++ rawTelemetryReason,
    resourceType := rt, actorUserId := sensitiveActorId input, rollbackAllowed := rollback }

@[simp] theorem buildSensitiveDecision_allowed (input : SensitiveInput) (allowed : Bool)
    (reason : String) (rollback : Bool) (rt : String) :
    (buildSensitiveDecision input allowed reason rollback rt).allowed = allowed := rfl

@[simp] theorem buildSensitiveDecision_requiredAssurance (input : SensitiveInput) (allowed : Bool)
    (reason : String) (rollback : Bool) (rt : String) :
    (buildSensitiveDecision input allowed reason rollback rt).requiredAssurance
      = sensitiveRequired input := rfl

@[simp] theorem buildSensitiveDecision_rollbackAllowed (input : SensitiveInput) (allowed : Bool)
    (reason : String) (rollback : Bool) (rt : String) :
    (buildSensitiveDecision input allowed reason rollback rt).rollbackAllowed = rollback := rfl

@[simp] theorem buildSensitiveDecision_resourceType (input : SensitiveInput) (allowed : Bool)
    (reason : String) (rollback : Bool) (rt : String) :
    (buildSensitiveDecision input allowed reason rollback rt).resourceType = rt := rfl

theorem buildSensitiveDecision_reason_of_nonempty (input : SensitiveInput) (allowed : Bool)
    (reason : String) (rollback : Bool) (rt : String) (h : reason.isEmpty = false) :
    (buildSensitiveDecision input allowed reason rollback rt).reason = reason := by
  unfold buildSensitiveDecision
  dsimp only
  rw [ite_eq_right (not_true_of_eq_false h)]

/-- Mirrors `evaluateSensitiveActionPolicy`. -/
def evaluateSensitiveActionPolicy (input : SensitiveInput) : SensitiveDecision :=
  let config := input.config
  if !config.enabled then
    buildSensitiveDecision input true "sensitive_action_policy_disabled"
  else if config.rollbackEnabled then
    buildSensitiveDecision input true "rollback_override" true
  else if sensitiveAuthGuard input then
    buildSensitiveDecision input false "sensitive_action_authentication_required"
  else if sensitiveAdminGuard input then
    buildSensitiveDecision input false "admin_assurance_required"
  else if sensitiveRecentGuard input then
    buildSensitiveDecision input false "webauthn_recent_auth_required"
  else if sensitiveWebAuthnGuard input then
    if config.adminBreakGlassEnabled && input.context.breakGlass then
      buildSensitiveDecision input true "break_glass_allowed" true
    else
      buildSensitiveDecision input false "webauthn_registration_required"
  else if sensitiveFreshStepUpGuard input then
    buildSensitiveDecision input false "webauthn_step_up_required"
  else if sensitiveProductionGuard input then
    buildSensitiveDecision input false "policy_missing_required_assurance"
  else
    buildSensitiveDecision input true "allowed" false
      (if input.resourceType.isEmpty then input.resourceTypeHint else input.resourceType)

/-! # Sensitive-action assurance theorems -/

theorem sensitiveCategoryPolicy_authenticated_mem (category : String) (config : SensitiveConfig)
    (actor : SensitiveActor) :
    "authenticated" ∈ (sensitiveCategoryPolicy category config actor).requiredAssurance := by
  unfold sensitiveCategoryPolicy
  dsimp only
  repeat (first | split | simp_all)

theorem sensitiveRequired_contains_authenticated (input : SensitiveInput) :
    (sensitiveRequired input).contains "authenticated" = true :=
  contains_normalizeReasons_of_mem (by decide)
    (sensitiveCategoryPolicy_authenticated_mem input.category input.config input.actor)

theorem sensitiveRequired_nonempty (input : SensitiveInput) :
    (sensitiveRequired input).isEmpty = false := by
  have hc := sensitiveRequired_contains_authenticated input
  cases h : sensitiveRequired input with
  | nil => simp [h] at hc
  | cons _ _ => simp

theorem sensitivePolicy_disabled_allows (input : SensitiveInput)
    (hDisabled : input.config.enabled = false) :
    (evaluateSensitiveActionPolicy input).allowed = true ∧
      (evaluateSensitiveActionPolicy input).reason = "sensitive_action_policy_disabled" := by
  unfold evaluateSensitiveActionPolicy
  dsimp only
  rw [ite_eq_left (by rw [hDisabled]; decide)]
  constructor
  · rfl
  · exact buildSensitiveDecision_reason_of_nonempty input true
      "sensitive_action_policy_disabled" false input.resourceType (by decide)

theorem sensitivePolicy_rollback_allows (input : SensitiveInput)
    (hEnabled : input.config.enabled = true)
    (hRollback : input.config.rollbackEnabled = true) :
    (evaluateSensitiveActionPolicy input).allowed = true ∧
      (evaluateSensitiveActionPolicy input).reason = "rollback_override" ∧
      (evaluateSensitiveActionPolicy input).rollbackAllowed = true := by
  unfold evaluateSensitiveActionPolicy
  dsimp only
  rw [ite_eq_right (by rw [hEnabled]; decide)]
  rw [ite_eq_left hRollback]
  refine ⟨rfl, ?_, rfl⟩
  exact buildSensitiveDecision_reason_of_nonempty input true
    "rollback_override" true input.resourceType (by decide)

theorem sensitivePolicy_authentication_required_denies (input : SensitiveInput)
    (hEnabled : input.config.enabled = true)
    (hNoRollback : input.config.rollbackEnabled = false)
    (hAuthGuard : sensitiveAuthGuard input = true) :
    (evaluateSensitiveActionPolicy input).allowed = false ∧
      (evaluateSensitiveActionPolicy input).reason =
        "sensitive_action_authentication_required" := by
  unfold evaluateSensitiveActionPolicy
  dsimp only
  rw [ite_eq_right (by rw [hEnabled]; decide)]
  rw [ite_eq_right (not_true_of_eq_false hNoRollback)]
  rw [ite_eq_left hAuthGuard]
  constructor
  · rfl
  · exact buildSensitiveDecision_reason_of_nonempty input false
      "sensitive_action_authentication_required" false input.resourceType (by decide)

theorem sensitivePolicy_admin_assurance_required_denies (input : SensitiveInput)
    (hEnabled : input.config.enabled = true)
    (hNoRollback : input.config.rollbackEnabled = false)
    (hAuthGuard : sensitiveAuthGuard input = false)
    (hAdminGuard : sensitiveAdminGuard input = true) :
    (evaluateSensitiveActionPolicy input).allowed = false ∧
      (evaluateSensitiveActionPolicy input).reason = "admin_assurance_required" := by
  unfold evaluateSensitiveActionPolicy
  dsimp only
  rw [ite_eq_right (by rw [hEnabled]; decide)]
  rw [ite_eq_right (not_true_of_eq_false hNoRollback)]
  rw [ite_eq_right (not_true_of_eq_false hAuthGuard)]
  rw [ite_eq_left hAdminGuard]
  constructor
  · rfl
  · exact buildSensitiveDecision_reason_of_nonempty input false
      "admin_assurance_required" false input.resourceType (by decide)

theorem sensitivePolicy_recent_auth_required_denies (input : SensitiveInput)
    (hEnabled : input.config.enabled = true)
    (hNoRollback : input.config.rollbackEnabled = false)
    (hAuthGuard : sensitiveAuthGuard input = false)
    (hAdminGuard : sensitiveAdminGuard input = false)
    (hRecentGuard : sensitiveRecentGuard input = true) :
    (evaluateSensitiveActionPolicy input).allowed = false ∧
      (evaluateSensitiveActionPolicy input).reason = "webauthn_recent_auth_required" := by
  unfold evaluateSensitiveActionPolicy
  dsimp only
  rw [ite_eq_right (by rw [hEnabled]; decide)]
  rw [ite_eq_right (not_true_of_eq_false hNoRollback)]
  rw [ite_eq_right (not_true_of_eq_false hAuthGuard)]
  rw [ite_eq_right (not_true_of_eq_false hAdminGuard)]
  rw [ite_eq_left hRecentGuard]
  constructor
  · rfl
  · exact buildSensitiveDecision_reason_of_nonempty input false
      "webauthn_recent_auth_required" false input.resourceType (by decide)

theorem sensitivePolicy_webauthn_registration_required_denies (input : SensitiveInput)
    (hEnabled : input.config.enabled = true)
    (hNoRollback : input.config.rollbackEnabled = false)
    (hAuthGuard : sensitiveAuthGuard input = false)
    (hAdminGuard : sensitiveAdminGuard input = false)
    (hRecentGuard : sensitiveRecentGuard input = false)
    (hWebAuthnGuard : sensitiveWebAuthnGuard input = true)
    (hNoBreakGlass : (input.config.adminBreakGlassEnabled && input.context.breakGlass) = false) :
    (evaluateSensitiveActionPolicy input).allowed = false ∧
      (evaluateSensitiveActionPolicy input).reason = "webauthn_registration_required" := by
  unfold evaluateSensitiveActionPolicy
  dsimp only
  rw [ite_eq_right (by rw [hEnabled]; decide)]
  rw [ite_eq_right (not_true_of_eq_false hNoRollback)]
  rw [ite_eq_right (not_true_of_eq_false hAuthGuard)]
  rw [ite_eq_right (not_true_of_eq_false hAdminGuard)]
  rw [ite_eq_right (not_true_of_eq_false hRecentGuard)]
  rw [ite_eq_left hWebAuthnGuard]
  rw [ite_eq_right (not_true_of_eq_false hNoBreakGlass)]
  constructor
  · rfl
  · exact buildSensitiveDecision_reason_of_nonempty input false
      "webauthn_registration_required" false input.resourceType (by decide)

theorem sensitivePolicy_break_glass_allows (input : SensitiveInput)
    (hEnabled : input.config.enabled = true)
    (hNoRollback : input.config.rollbackEnabled = false)
    (hAuthGuard : sensitiveAuthGuard input = false)
    (hAdminGuard : sensitiveAdminGuard input = false)
    (hRecentGuard : sensitiveRecentGuard input = false)
    (hWebAuthnGuard : sensitiveWebAuthnGuard input = true)
    (hBreakGlass : (input.config.adminBreakGlassEnabled && input.context.breakGlass) = true) :
    (evaluateSensitiveActionPolicy input).allowed = true ∧
      (evaluateSensitiveActionPolicy input).reason = "break_glass_allowed" ∧
      (evaluateSensitiveActionPolicy input).rollbackAllowed = true := by
  unfold evaluateSensitiveActionPolicy
  dsimp only
  rw [ite_eq_right (by rw [hEnabled]; decide)]
  rw [ite_eq_right (not_true_of_eq_false hNoRollback)]
  rw [ite_eq_right (not_true_of_eq_false hAuthGuard)]
  rw [ite_eq_right (not_true_of_eq_false hAdminGuard)]
  rw [ite_eq_right (not_true_of_eq_false hRecentGuard)]
  rw [ite_eq_left hWebAuthnGuard]
  rw [ite_eq_left hBreakGlass]
  refine ⟨rfl, ?_, rfl⟩
  exact buildSensitiveDecision_reason_of_nonempty input true
    "break_glass_allowed" true input.resourceType (by decide)

theorem sensitivePolicy_webauthn_step_up_required_denies (input : SensitiveInput)
    (hEnabled : input.config.enabled = true)
    (hNoRollback : input.config.rollbackEnabled = false)
    (hAuthGuard : sensitiveAuthGuard input = false)
    (hAdminGuard : sensitiveAdminGuard input = false)
    (hRecentGuard : sensitiveRecentGuard input = false)
    (hWebAuthnGuard : sensitiveWebAuthnGuard input = false)
    (hStepUpGuard : sensitiveFreshStepUpGuard input = true) :
    (evaluateSensitiveActionPolicy input).allowed = false ∧
      (evaluateSensitiveActionPolicy input).reason = "webauthn_step_up_required" := by
  unfold evaluateSensitiveActionPolicy
  dsimp only
  rw [ite_eq_right (by rw [hEnabled]; decide)]
  rw [ite_eq_right (not_true_of_eq_false hNoRollback)]
  rw [ite_eq_right (not_true_of_eq_false hAuthGuard)]
  rw [ite_eq_right (not_true_of_eq_false hAdminGuard)]
  rw [ite_eq_right (not_true_of_eq_false hRecentGuard)]
  rw [ite_eq_right (not_true_of_eq_false hWebAuthnGuard)]
  rw [ite_eq_left hStepUpGuard]
  constructor
  · rfl
  · exact buildSensitiveDecision_reason_of_nonempty input false
      "webauthn_step_up_required" false input.resourceType (by decide)

theorem sensitivePolicy_final_allows (input : SensitiveInput)
    (hEnabled : input.config.enabled = true)
    (hNoRollback : input.config.rollbackEnabled = false)
    (hAuthGuard : sensitiveAuthGuard input = false)
    (hAdminGuard : sensitiveAdminGuard input = false)
    (hRecentGuard : sensitiveRecentGuard input = false)
    (hWebAuthnGuard : sensitiveWebAuthnGuard input = false)
    (hStepUpGuard : sensitiveFreshStepUpGuard input = false)
    (hProductionGuard : sensitiveProductionGuard input = false) :
    (evaluateSensitiveActionPolicy input).allowed = true ∧
      (evaluateSensitiveActionPolicy input).reason = "allowed" ∧
      (evaluateSensitiveActionPolicy input).resourceType =
        (if input.resourceType.isEmpty then input.resourceTypeHint else input.resourceType) := by
  unfold evaluateSensitiveActionPolicy
  dsimp only
  rw [ite_eq_right (by rw [hEnabled]; decide)]
  rw [ite_eq_right (not_true_of_eq_false hNoRollback)]
  rw [ite_eq_right (not_true_of_eq_false hAuthGuard)]
  rw [ite_eq_right (not_true_of_eq_false hAdminGuard)]
  rw [ite_eq_right (not_true_of_eq_false hRecentGuard)]
  rw [ite_eq_right (not_true_of_eq_false hWebAuthnGuard)]
  rw [ite_eq_right (not_true_of_eq_false hStepUpGuard)]
  rw [ite_eq_right (not_true_of_eq_false hProductionGuard)]
  refine ⟨rfl, ?_, rfl⟩
  exact buildSensitiveDecision_reason_of_nonempty input true
    "allowed" false _ (by decide)

theorem sensitivePolicy_production_guard_denies (input : SensitiveInput)
    (hEnabled : input.config.enabled = true)
    (hNoRollback : input.config.rollbackEnabled = false)
    (hAuthGuard : sensitiveAuthGuard input = false)
    (hAdminGuard : sensitiveAdminGuard input = false)
    (hRecentGuard : sensitiveRecentGuard input = false)
    (hWebAuthnGuard : sensitiveWebAuthnGuard input = false)
    (hStepUpGuard : sensitiveFreshStepUpGuard input = false)
    (hProductionGuard : sensitiveProductionGuard input = true) :
    (evaluateSensitiveActionPolicy input).allowed = false ∧
      (evaluateSensitiveActionPolicy input).reason = "policy_missing_required_assurance" := by
  unfold evaluateSensitiveActionPolicy
  dsimp only
  rw [ite_eq_right (by rw [hEnabled]; decide)]
  rw [ite_eq_right (not_true_of_eq_false hNoRollback)]
  rw [ite_eq_right (not_true_of_eq_false hAuthGuard)]
  rw [ite_eq_right (not_true_of_eq_false hAdminGuard)]
  rw [ite_eq_right (not_true_of_eq_false hRecentGuard)]
  rw [ite_eq_right (not_true_of_eq_false hWebAuthnGuard)]
  rw [ite_eq_right (not_true_of_eq_false hStepUpGuard)]
  rw [ite_eq_left hProductionGuard]
  constructor
  · rfl
  · exact buildSensitiveDecision_reason_of_nonempty input false
      "policy_missing_required_assurance" false input.resourceType (by decide)

/-- An unknown category in production always triggers the fail-closed guard. -/
theorem sensitiveProductionGuard_unknown_category (input : SensitiveInput)
    (hProd : input.config.production = true)
    (hUnknown : sensitiveKnownCategories.contains input.category = false) :
    sensitiveProductionGuard input = true := by
  unfold sensitiveProductionGuard
  dsimp only
  unfold sensitiveCategoryPolicy
  dsimp only
  rw [hProd]
  rw [hUnknown]
  simp

/-! ## Assurance implications for allowed decisions -/

theorem sensitivePolicy_allowed_implies_authentication (input : SensitiveInput)
    (hEnabled : input.config.enabled = true)
    (hNoRollback : input.config.rollbackEnabled = false)
    (hReq : (sensitiveRequired input).contains "authenticated" = true)
    (hAllowed : (evaluateSensitiveActionPolicy input).allowed = true) :
    (sensitiveActorId input).isEmpty = false := by
  cases hEmpty : (sensitiveActorId input).isEmpty with
  | false => rfl
  | true =>
      have hGuard : sensitiveAuthGuard input = true := by
        unfold sensitiveAuthGuard
        rw [Bool.and_eq_true]
        exact ⟨hReq, hEmpty⟩
      have hDenied := (sensitivePolicy_authentication_required_denies input hEnabled
        hNoRollback hGuard).1
      rw [hDenied] at hAllowed
      cases hAllowed

theorem sensitivePolicy_allowed_implies_admin (input : SensitiveInput)
    (hEnabled : input.config.enabled = true)
    (hNoRollback : input.config.rollbackEnabled = false)
    (hReq : (sensitiveRequired input).contains "admin" = true)
    (hAllowed : (evaluateSensitiveActionPolicy input).allowed = true) :
    sensitiveHasAdminRole input.actor = true := by
  have hAuthFalse : sensitiveAuthGuard input = false := by
    cases hAuth : sensitiveAuthGuard input with
    | false => rfl
    | true =>
        have hDenied := (sensitivePolicy_authentication_required_denies input hEnabled
          hNoRollback hAuth).1
        rw [hDenied] at hAllowed
        cases hAllowed
  cases hAdminRole : sensitiveHasAdminRole input.actor with
  | true => rfl
  | false =>
      have hGuard : sensitiveAdminGuard input = true := by
        unfold sensitiveAdminGuard
        rw [Bool.and_eq_true]
        exact ⟨hReq, by rw [hAdminRole]; rfl⟩
      have hDenied := (sensitivePolicy_admin_assurance_required_denies input hEnabled
        hNoRollback hAuthFalse hGuard).1
      rw [hDenied] at hAllowed
      cases hAllowed

theorem sensitivePolicy_allowed_implies_recent_auth (input : SensitiveInput)
    (hEnabled : input.config.enabled = true)
    (hNoRollback : input.config.rollbackEnabled = false)
    (hReq : (sensitiveRequired input).contains "recent_auth" = true)
    (hAllowed : (evaluateSensitiveActionPolicy input).allowed = true) :
    hasRecentAuth input.context input.config = true := by
  have hAuthFalse : sensitiveAuthGuard input = false := by
    cases hAuth : sensitiveAuthGuard input with
    | false => rfl
    | true =>
        have hDenied := (sensitivePolicy_authentication_required_denies input hEnabled
          hNoRollback hAuth).1
        rw [hDenied] at hAllowed
        cases hAllowed
  have hAdminFalse : sensitiveAdminGuard input = false := by
    cases hAdmin : sensitiveAdminGuard input with
    | false => rfl
    | true =>
        have hDenied := (sensitivePolicy_admin_assurance_required_denies input hEnabled
          hNoRollback hAuthFalse hAdmin).1
        rw [hDenied] at hAllowed
        cases hAllowed
  cases hRecent : hasRecentAuth input.context input.config with
  | true => rfl
  | false =>
      have hGuard : sensitiveRecentGuard input = true := by
        unfold sensitiveRecentGuard
        rw [Bool.and_eq_true]
        exact ⟨hReq, by rw [hRecent]; rfl⟩
      have hDenied := (sensitivePolicy_recent_auth_required_denies input hEnabled
        hNoRollback hAuthFalse hAdminFalse hGuard).1
      rw [hDenied] at hAllowed
      cases hAllowed

theorem sensitivePolicy_allowed_implies_webauthn_registered_or_break_glass (input : SensitiveInput)
    (hEnabled : input.config.enabled = true)
    (hNoRollback : input.config.rollbackEnabled = false)
    (hReq : (sensitiveRequired input).contains "webauthn_registered" = true)
    (hAllowed : (evaluateSensitiveActionPolicy input).allowed = true) :
    hasRegisteredWebAuthnCredential input.actor input.now = true ∨
      (input.config.adminBreakGlassEnabled = true ∧ input.context.breakGlass = true) := by
  have hAuthFalse : sensitiveAuthGuard input = false := by
    cases hAuth : sensitiveAuthGuard input with
    | false => rfl
    | true =>
        have hDenied := (sensitivePolicy_authentication_required_denies input hEnabled
          hNoRollback hAuth).1
        rw [hDenied] at hAllowed
        cases hAllowed
  have hAdminFalse : sensitiveAdminGuard input = false := by
    cases hAdmin : sensitiveAdminGuard input with
    | false => rfl
    | true =>
        have hDenied := (sensitivePolicy_admin_assurance_required_denies input hEnabled
          hNoRollback hAuthFalse hAdmin).1
        rw [hDenied] at hAllowed
        cases hAllowed
  have hRecentFalse : sensitiveRecentGuard input = false := by
    cases hRecent : sensitiveRecentGuard input with
    | false => rfl
    | true =>
        have hDenied := (sensitivePolicy_recent_auth_required_denies input hEnabled
          hNoRollback hAuthFalse hAdminFalse hRecent).1
        rw [hDenied] at hAllowed
        cases hAllowed
  cases hCred : hasRegisteredWebAuthnCredential input.actor input.now with
  | true => exact Or.inl rfl
  | false =>
      have hGuard : sensitiveWebAuthnGuard input = true := by
        unfold sensitiveWebAuthnGuard
        rw [Bool.and_eq_true]
        exact ⟨hReq, by rw [hCred]; rfl⟩
      cases hBreakGlass : (input.config.adminBreakGlassEnabled && input.context.breakGlass) with
      | true =>
          exact Or.inr (Bool.and_eq_true _ _ |>.mp hBreakGlass)
      | false =>
          have hDenied := (sensitivePolicy_webauthn_registration_required_denies input
            hEnabled hNoRollback hAuthFalse hAdminFalse hRecentFalse hGuard hBreakGlass).1
          rw [hDenied] at hAllowed
          cases hAllowed

theorem sensitivePolicy_allowed_implies_fresh_webauthn_step_up (input : SensitiveInput)
    (hEnabled : input.config.enabled = true)
    (hNoRollback : input.config.rollbackEnabled = false)
    (hReq : (sensitiveRequired input).contains "fresh_webauthn_step_up" = true)
    (hNoBreakGlass : ¬(input.config.adminBreakGlassEnabled = true ∧
      input.context.breakGlass = true))
    (hAllowed : (evaluateSensitiveActionPolicy input).allowed = true) :
    hasFreshWebAuthnStepUp input.actor input.context input.now = true := by
  have hAuthFalse : sensitiveAuthGuard input = false := by
    cases hAuth : sensitiveAuthGuard input with
    | false => rfl
    | true =>
        have hDenied := (sensitivePolicy_authentication_required_denies input hEnabled
          hNoRollback hAuth).1
        rw [hDenied] at hAllowed
        cases hAllowed
  have hAdminFalse : sensitiveAdminGuard input = false := by
    cases hAdmin : sensitiveAdminGuard input with
    | false => rfl
    | true =>
        have hDenied := (sensitivePolicy_admin_assurance_required_denies input hEnabled
          hNoRollback hAuthFalse hAdmin).1
        rw [hDenied] at hAllowed
        cases hAllowed
  have hRecentFalse : sensitiveRecentGuard input = false := by
    cases hRecent : sensitiveRecentGuard input with
    | false => rfl
    | true =>
        have hDenied := (sensitivePolicy_recent_auth_required_denies input hEnabled
          hNoRollback hAuthFalse hAdminFalse hRecent).1
        rw [hDenied] at hAllowed
        cases hAllowed
  have hWebAuthnFalse : sensitiveWebAuthnGuard input = false := by
    cases hWebAuthn : sensitiveWebAuthnGuard input with
    | false => rfl
    | true =>
        have hNoCredBool : (!hasRegisteredWebAuthnCredential input.actor input.now) = true :=
          ((Bool.and_eq_true _ _).mp hWebAuthn).2
        have hNoCred : hasRegisteredWebAuthnCredential input.actor input.now = false := by
          cases h : hasRegisteredWebAuthnCredential input.actor input.now with
          | false => rfl
          | true => rw [h] at hNoCredBool; cases hNoCredBool
        have hBG : (input.config.adminBreakGlassEnabled && input.context.breakGlass) = false := by
          cases h : (input.config.adminBreakGlassEnabled && input.context.breakGlass) with
          | false => rfl
          | true =>
              exact absurd (Bool.and_eq_true _ _ |>.mp h) hNoBreakGlass
        have hDenied := (sensitivePolicy_webauthn_registration_required_denies input
          hEnabled hNoRollback hAuthFalse hAdminFalse hRecentFalse hWebAuthn hBG).1
        rw [hDenied] at hAllowed
        cases hAllowed
  cases hFresh : hasFreshWebAuthnStepUp input.actor input.context input.now with
  | true => rfl
  | false =>
      have hGuard : sensitiveFreshStepUpGuard input = true := by
        unfold sensitiveFreshStepUpGuard
        rw [Bool.and_eq_true]
        exact ⟨hReq, by rw [hFresh]; rfl⟩
      have hDenied := (sensitivePolicy_webauthn_step_up_required_denies input hEnabled
        hNoRollback hAuthFalse hAdminFalse hRecentFalse hWebAuthnFalse hGuard).1
      rw [hDenied] at hAllowed
      cases hAllowed

end AuraAuthz
