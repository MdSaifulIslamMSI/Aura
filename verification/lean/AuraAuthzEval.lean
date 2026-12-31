import Lean.Data.Json
import AuraAuthz

open Lean
open AuraAuthz

namespace AuraAuthzEval

def getObj (j : Json) (key : String) : Json :=
  match j.getObjVal? key with
  | .ok v => v
  | .error _ => Json.mkObj []

def jStr (j : Json) (key : String) (default : String := "") : String :=
  match j.getObjVal? key with
  | .ok (.str s) => s
  | _ => default

def jBool (j : Json) (key : String) (default : Bool := false) : Bool :=
  match j.getObjVal? key with
  | .ok (.bool b) => b
  | _ => default

def jNat (j : Json) (key : String) (default : Nat := 0) : Nat :=
  (Json.getObjValAs? j Nat key).toOption.getD default

def jStrList (j : Json) (key : String) : List String :=
  match j.getObjVal? key with
  | .ok (.arr arr) =>
      arr.toList.filterMap (fun v =>
        match v with
        | .str s => some s
        | _ => none)
  | _ => []

def jObjList (j : Json) (key : String) : List Json :=
  match j.getObjVal? key with
  | .ok (.arr arr) => arr.toList
  | _ => []

def jOptObj (j : Json) (key : String) : Option Json :=
  match j.getObjVal? key with
  | .ok (.null) => none
  | .ok v => some v
  | .error _ => none

def jOptArr (j : Json) (key : String) : Option (List Json) :=
  match j.getObjVal? key with
  | .ok (.arr arr) => some arr.toList
  | .ok (.null) => none
  | _ => none

def jOptBool (j : Json) (key : String) : Option Bool :=
  match j.getObjVal? key with
  | .ok (.bool b) => some b
  | _ => none

def jOptInt (j : Json) (key : String) : Option Int :=
  match j.getObjVal? key with
  | .ok (.num _) => (Json.getObjValAs? j Int key).toOption
  | _ => none

def parseGrant (j : Json) : Grant :=
  { grantId := jStr j "grantId",
    id := jStr j "id",
    permission := jStr j "permission",
    action := jStr j "action",
    permissions := jStrList j "permissions",
    status := jStr j "status",
    active := jBool j "active",
    expiresAt := jNat j "expiresAt" }

def parsePolicy (j : Json) : Policy :=
  { method := jStr j "method",
    path := jStr j "path",
    permission := jStr j "permission",
    role := jStr j "role",
    assurance := jStr j "assurance",
    middleware := jStrList j "middleware" }

def parseUser (j : Json) : User :=
  { isAdmin := jBool j "isAdmin",
    isSeller := jBool j "isSeller",
    adminRoles := jStrList j "adminRoles",
    roles := jStrList j "roles",
    privilegedGrants := (jObjList j "privilegedGrants").map parseGrant }

def parseAuthzRequest (j : Json) : AuthzRequest :=
  let user := (jOptObj j "user").map parseUser
  let policy := (jOptObj j "policy").map parsePolicy
  let policies := (jObjList j "policies").map parsePolicy
  let authSessionGrants :=
    match j.getObjVal? "authSessionGrants" with
    | .ok (.arr arr) => some (arr.toList.map parseGrant)
    | _ => none
  let approvalRequiredFor :=
    match j.getObjVal? "approvalRequiredFor" with
    | .ok (.arr _) => jStrList j "approvalRequiredFor"
    | _ => StaticData.approvalRequiredFor
  { user := user,
    method := jStr j "method",
    path := jStr j "path",
    policy := policy,
    policies := policies,
    authSessionGrants := authSessionGrants,
    userGrants := (jObjList j "userGrants").map parseGrant,
    jitAccessEnabled := jBool j "jitAccessEnabled",
    approvalRequiredFor := approvalRequiredFor,
    now := jNat j "now" }

def encodeDecision (d : Decision) : Json :=
  Json.mkObj
    [ ("allowed", toJson d.allowed),
      ("reason", toJson d.reason),
      ("code", toJson d.code),
      ("statusCode", toJson d.statusCode),
      ("message", toJson d.message),
      ("permission", toJson d.permission),
      ("role", toJson d.role),
      ("assurance", toJson d.assurance),
      ("jitRequired", toJson d.jitRequired),
      ("grantId", toJson d.grantId),
      ("policyPath", toJson d.policyPath) ]

def parseActor (j : Json) : Actor :=
  { _id := jStr j "_id",
    id := jStr j "id",
    userId := jStr j "userId",
    isAdmin := jBool j "isAdmin",
    role := jStr j "role",
    roles := jStrList j "roles",
    adminRoles := jStrList j "adminRoles",
    tenantId := jStr j "tenantId",
    storeId := jStr j "storeId",
    sellerId := jStr j "sellerId" }

def parseResource (j : Json) : Resource :=
  { present := jBool j "present" (default := true),
    ownerId := jStr j "ownerId",
    userId := jStr j "userId",
    tenantId := jStr j "tenantId",
    storeId := jStr j "storeId",
    sellerId := jStr j "sellerId" }

def parseResourceAuthInput (j : Json) : ResourceAuthInput :=
  { actor := parseActor (getObj j "actor"),
    resource := parseResource (getObj j "resource"),
    action := jStr j "action",
    requiredRole := jStr j "requiredRole",
    allowOwner := jBool j "allowOwner" (default := true),
    allowAdmin := jBool j "allowAdmin",
    requireTenantMatch := jBool j "requireTenantMatch" }

def encodeSecurityDecision (d : SecurityDecision) : Json :=
  Json.mkObj
    [ ("allowed", toJson d.allowed),
      ("reasonCode", toJson d.reasonCode),
      ("actorUserId", toJson d.actorUserId),
      ("actorRole", toJson d.actorRole),
      ("targetOwnerId", toJson d.targetOwnerId),
      ("tenantId", toJson d.tenantId),
      ("actorTenantId", toJson d.actorTenantId),
      ("action", toJson d.action),
      ("requiredRole", toJson d.requiredRole),
      ("ownerMatched", toJson d.ownerMatched),
      ("tenantMatched", toJson d.tenantMatched),
      ("adminOverride", toJson d.adminOverride) ]

def parseServiceActor (j : Json) : ServiceActor :=
  { _id := jStr j "_id",
    id := jStr j "id",
    userId := jStr j "userId",
    isAdmin := jBool j "isAdmin",
    role := jStr j "role",
    roles := jStrList j "roles",
    adminRoles := jStrList j "adminRoles",
    tenantId := jStr j "tenantId" }

def parseServiceResource (j : Json) : ServiceResource :=
  { deleted := jBool j "deleted",
    disabled := jBool j "disabled",
    state := jStr j "state",
    ownerId := jStr j "ownerId",
    userId := jStr j "userId",
    sellerId := jStr j "sellerId",
    tenantId := jStr j "tenantId",
    tenant := jStr j "tenant",
    isPublic := jBool j "isPublic",
    visibility := jStr j "visibility" }

def parseServiceAuthInput (j : Json) : ServiceAuthInput :=
  { actor := parseServiceActor (getObj j "actor"),
    resource := parseServiceResource (getObj j "resource"),
    tenantId := jStr j "tenantId",
    resourceOwnerId := jStr j "resourceOwnerId",
    requiredRole := jStr j "requiredRole",
    allowAdminOverride := jBool j "allowAdminOverride" (default := true),
    supportRedaction := jBool j "supportRedaction" (default := true),
    resourceSensitivity := jStr j "resourceSensitivity" (default := "medium"),
    requireTenantMatch := jBool j "requireTenantMatch" (default := true) }

def encodeServiceDecision (d : ServiceDecision) : Json :=
  Json.mkObj
    [ ("allowed", toJson d.allowed),
      ("reasonCode", toJson d.reasonCode),
      ("redacted", toJson d.redacted),
      ("auditRequired", toJson d.auditRequired),
      ("resourceSensitivity", toJson d.resourceSensitivity) ]

def parseGuardCheck (j : Json) : GuardCheck :=
  { ok := jBool j "ok" (default := true),
    replayed := jBool j "replayed",
    reasons := jStrList j "reasons" }

def parsePdpIdentity (j : Json) : PdpIdentity :=
  { userId := jStr j "userId",
    roles := jStrList j "roles",
    hasAdminRole := jBool j "hasAdminRole" }

def parseIdentityResult (j : Json) : IdentityResult :=
  { ok := jBool j "ok" (default := true),
    reasons := jStrList j "reasons",
    identity := parsePdpIdentity (getObj j "identity") }

def parseRelationshipInput (j : Json) : RelationshipInput :=
  { allowed := jBool j "allowed" (default := true),
    reason := jStr j "reason" }

def parseRiskInput (j : Json) : RiskInput :=
  { level := jStr j "level" (default := "low") }

def parseStepUpInput (j : Json) : StepUpInput :=
  { enabled := jBool j "enabled",
    fresh := jBool j "fresh",
    requiredByPolicy := jBool j "requiredByPolicy" }

def parsePdpInput (j : Json) : PdpInput :=
  { identityResult := parseIdentityResult (getObj j "identityResult"),
    replay := parseGuardCheck (getObj j "replay"),
    dpop := parseGuardCheck (getObj j "dpop"),
    device := parseGuardCheck (getObj j "device"),
    relationship := parseRelationshipInput (getObj j "relationship"),
    risk := parseRiskInput (getObj j "risk"),
    stepUp := parseStepUpInput (getObj j "stepUp"),
    action := jStr j "action",
    sensitivity := jStr j "sensitivity" (default := "medium"),
    policyFailure := jBool j "policyFailure" }

def encodePdpResult (r : PdpResult) : Json :=
  Json.mkObj
    [ ("decision", toJson r.decision),
      ("reasons", toJson r.reasons) ]

def parseRelIdentity (j : Json) : RelIdentity :=
  { userId := jStr j "userId",
    roles := jStrList j "roles",
    hasAdminRole := jBool j "hasAdminRole",
    tenantId := jStr j "tenantId" }

def parseRelResource (j : Json) : RelResource :=
  { resourceType := jStr j "resourceType",
    ownerId := jStr j "ownerId",
    userId := jStr j "userId",
    buyerId := jStr j "buyerId",
    sellerId := jStr j "sellerId",
    tenantId := jStr j "tenantId" }

def parseRelContext (j : Json) : RelContext :=
  { allowAuthenticatedWithoutResource := jBool j "allowAuthenticatedWithoutResource" }

def encodeRelResult (r : RelResult) : Json :=
  Json.mkObj
    [ ("allowed", toJson r.allowed),
      ("reason", toJson r.reason),
      ("relation", toJson r.relation) ]

def parseTrustedDevice (j : Json) : TrustedDevice :=
  { method := jStr j "method",
    webauthnCredentialIdBase64Url := jStr j "webauthnCredentialIdBase64Url",
    credentialId := jStr j "credentialId",
    revokedAt := jStr j "revokedAt",
    expiresAt := jNat j "expiresAt",
    credentialScope := jStr j "credentialScope",
    adminEligibility := jStr j "adminEligibility",
    webauthnUserVerified := jOptBool j "webauthnUserVerified",
    webauthnUserVerification := jStr j "webauthnUserVerification" }

def parseSensitiveActor (j : Json) : SensitiveActor :=
  { _id := jStr j "_id",
    id := jStr j "id",
    userId := jStr j "userId",
    isAdmin := jBool j "isAdmin",
    role := jStr j "role",
    roles := jStrList j "roles",
    adminRoles := jStrList j "adminRoles",
    trustedDevices := (jObjList j "trustedDevices").map parseTrustedDevice,
    amr := jStrList j "amr",
    webAuthnStepUpUntil := jNat j "webAuthnStepUpUntil" }

def parseSensitiveContext (j : Json) : SensitiveContext :=
  { authAgeSeconds := jOptInt j "authAgeSeconds",
    recentAuth := jBool j "recentAuth",
    authFresh := jBool j "authFresh",
    stepUpFresh := jBool j "stepUpFresh",
    webAuthnStepUpFresh := jBool j "webAuthnStepUpFresh",
    freshWebAuthnStepUp := jBool j "freshWebAuthnStepUp",
    webAuthnStepUpUntil := jNat j "webAuthnStepUpUntil",
    authMethod := jStr j "authMethod",
    deviceMethod := jStr j "deviceMethod",
    amr := jStrList j "amr",
    breakGlass := jBool j "breakGlass" }

def parseSensitiveConfig (j : Json) : SensitiveConfig :=
  { enabled := jBool j "enabled" (default := true),
    rollbackEnabled := jBool j "rollbackEnabled",
    production := jBool j "production",
    requireWebAuthnForAdminStateChanges := jBool j "requireWebAuthnForAdminStateChanges",
    requireWebAuthnForAdminSecurityChanges := jBool j "requireWebAuthnForAdminSecurityChanges",
    adminBreakGlassEnabled := jBool j "adminBreakGlassEnabled",
    recentAuthWindowMinutes := jNat j "recentAuthWindowMinutes" (default := 15) }

def parseSensitiveInput (j : Json) : SensitiveInput :=
  { action := jStr j "action" (default := "unknown"),
    category := jStr j "category",
    riskLevel := jStr j "riskLevel" (default := "low"),
    actor := parseSensitiveActor (getObj j "actor"),
    context := parseSensitiveContext (getObj j "context"),
    config := parseSensitiveConfig (getObj j "config"),
    resourceType := jStr j "resourceType",
    resourceTypeHint := jStr j "resourceTypeHint",
    now := jNat j "now" }

def encodeSensitiveDecision (d : SensitiveDecision) : Json :=
  Json.mkObj
    [ ("allowed", toJson d.allowed),
      ("reason", toJson d.reason),
      ("requiredAssurance", toJson d.requiredAssurance),
      ("action", toJson d.action),
      ("category", toJson d.category),
      ("riskLevel", toJson d.riskLevel),
      ("telemetryCode", toJson d.telemetryCode),
      ("resourceType", toJson d.resourceType),
      ("actorUserId", toJson d.actorUserId),
      ("rollbackAllowed", toJson d.rollbackAllowed) ]

def evaluateLine (line : String) : Except String Json := do
  let j ← Json.parse line
  let kind := jStr j "kind"
  match kind with
  | "evaluateAuthorization" =>
      pure (encodeDecision (evaluateAuthorization (parseAuthzRequest j)))
  | "evaluateResourceAuthorization" =>
      pure (encodeSecurityDecision
        (evaluateResourceAuthorization (parseResourceAuthInput j)))
  | "verifyResourceAuthorization" =>
      pure (encodeServiceDecision
        (verifyResourceAuthorization (parseServiceAuthInput j)))
  | "pdpDecide" =>
      pure (encodePdpResult (pdpDecide (parsePdpInput j)))
  | "relationshipCan" =>
      let identity := parseRelIdentity (getObj j "identity")
      let resource := (jOptObj j "resource").map parseRelResource
      let context := parseRelContext (getObj j "context")
      pure (encodeRelResult (relCan identity (jStr j "action") resource context))
  | "evaluateSensitiveActionPolicy" =>
      pure (encodeSensitiveDecision
        (evaluateSensitiveActionPolicy (parseSensitiveInput j)))
  | other => throw s!"unknown kind: {other}"

end AuraAuthzEval

def main (args : List String) : IO UInt32 := do
  let input ←
    match args with
    | path :: _ => IO.FS.readFile path
    | [] => (← IO.getStdin).readToEnd
  let lines := input.splitOn "\n"
  let mut failed := false
  for rawLine in lines do
    let line := AuraAuthz.trimStr rawLine
    if !line.isEmpty then
      match AuraAuthzEval.evaluateLine line with
      | .ok out => IO.println (out.compress)
      | .error err =>
          IO.eprintln s!"error: {err}"
          failed := true
  return if failed then 1 else 0
