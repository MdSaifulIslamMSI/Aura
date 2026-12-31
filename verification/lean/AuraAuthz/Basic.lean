import AuraAuthz.StaticData

namespace AuraAuthz

/-! # Text normalization helpers

These mirror the normalization performed by the server authorization modules.
They operate on `List Char` so the kernel can evaluate concrete policy data and
so the wildcard matching semantics stay explicit. -/

def isWhitespaceChar (c : Char) : Bool := c.isWhitespace

def dropWhileFront (p : Char → Bool) : List Char → List Char
  | c :: cs => if p c then dropWhileFront p cs else c :: cs
  | [] => []

def trimLeftChars (cs : List Char) : List Char := dropWhileFront isWhitespaceChar cs

def trimRightChars (cs : List Char) : List Char :=
  (trimLeftChars cs.reverse).reverse

def trimStr (s : String) : String :=
  String.ofList (trimRightChars (trimLeftChars s.toList))

def normText (s : String) : String :=
  (trimStr s).toLower

def normUpper (s : String) : String :=
  (trimStr s).toUpper

/-- Mirrors `normalizePermission`: trim, lowercase, map runs of `.` to `:` and
collapse runs of `:` to a single `:`. -/
def collapsePermChars : List Char → List Char → List Char
  | [], acc => acc.reverse
  | c :: cs, acc =>
      let c' : Char := if c == '.' then ':' else c
      match acc with
      | prev :: _ =>
          if c' == ':' && prev == ':' then
            collapsePermChars cs acc
          else
            collapsePermChars cs (c' :: acc)
      | [] => collapsePermChars cs [c']

def normalizePermission (s : String) : String :=
  String.ofList (collapsePermChars (normText s).toList [])

def startsWithChars : List Char → List Char → Bool
  | [], _ => true
  | _ :: _, [] => false
  | p :: ps, c :: cs => p == c && startsWithChars ps cs

/-- Mirrors `permissionMatches`:
* exact normalized match;
* candidate ending in `:*` matches the scope itself or anything under `scope:`;
* any other candidate ending in `*` matches by raw prefix. -/
def permissionMatches (candidate required : String) : Bool :=
  let c := (normalizePermission candidate).toList
  let r := (normalizePermission required).toList
  if c.isEmpty || r.isEmpty then false
  else if c == r then true
  else
    match c.reverse with
    | '*' :: ':' :: preRev =>
        let scope := preRev.reverse
        r == scope || startsWithChars (scope ++ [':']) r
    | '*' :: preRev =>
        startsWithChars preRev.reverse r
    | _ => false

/-- Mirrors `ROLE_ALIASES` in `authorizationService.js`. -/
def roleAliases : List (String × List String) :=
  [ ("admin", ["admin", "ADMIN", "SUPER_ADMIN", "SECURITY_ADMIN"]),
    ("support", ["support", "SUPPORT", "SECURITY_ADMIN", "ADMIN", "SUPER_ADMIN"]),
    ("seller", ["seller"]),
    ("service", ["service", "SERVICE"]),
    ("user", ["user"]) ]

def roleMatches (candidateRole requiredRole : String) : Bool :=
  let c := normText candidateRole
  let r := normText requiredRole
  if c.isEmpty || r.isEmpty then false
  else if c == r then true
  else
    match roleAliases.lookup r with
    | some aliases => aliases.any (fun alias => normText alias == c)
    | none => false

/-- First non-empty string (the server uses JavaScript `||` chains). -/
def firstNonEmpty : List String → String
  | [] => ""
  | x :: xs => if x.isEmpty then firstNonEmpty xs else x

def normalizeId (s : String) : String := trimStr s

/-- A privileged-access grant. `expiresAt` is numeric epoch input; the same
seconds-vs-milliseconds threshold as `getGrantExpiryMillis` is applied. -/
structure Grant where
  grantId : String := ""
  id : String := ""
  permission : String := ""
  action : String := ""
  permissions : List String := []
  status : String := ""
  active : Bool := false
  expiresAt : Nat := 0

def grantIdOf (grant : Grant) : String :=
  if grant.grantId.isEmpty then grant.id else grant.grantId

def getGrantExpiryMillis (grant : Grant) : Nat :=
  if grant.expiresAt > 10_000_000_000 then grant.expiresAt else grant.expiresAt * 1000

def grantHasPermission (grant : Grant) (permission : String) : Bool :=
  let candidates := ([grant.permission, grant.action] ++ grant.permissions).filter (fun s => !s.isEmpty)
  candidates.any (fun candidate => permissionMatches candidate permission)

def grantIsActive (grant : Grant) (permission : String) (now : Nat) : Bool :=
  let status := normText grant.status
  let statusOk := if status.isEmpty then grant.active else (status == "approved" || status == "active")
  statusOk && grantHasPermission grant permission && getGrantExpiryMillis grant > now

def findActiveGrant (grants : List Grant) (permission : String) (now : Nat) : Option Grant :=
  grants.find? (fun grant => grantIsActive grant permission now)

def isPrivilegedApprovalRequired (permission : String) (jitEnabled : Bool)
    (approvalRequiredFor : List String) : Bool :=
  if !jitEnabled || permission.isEmpty then false
  else approvalRequiredFor.any (fun requiredPermission => permissionMatches requiredPermission permission)

structure User where
  isAdmin : Bool := false
  isSeller : Bool := false
  adminRoles : List String := []
  roles : List String := []
  privilegedGrants : List Grant := []

def appendRole (acc : List String) (raw : String) : List String :=
  let normalized := normText raw
  if normalized.isEmpty then acc else acc ++ [normalized]

/-- Mirrors `getUserRoles`. Duplicates are retained (set ordering/deduping has
no effect on membership). -/
def getUserRoles (user : Option User) : List String :=
  match user with
  | none => []
  | some u =>
      let base := ["user"]
        ++ (if u.isAdmin then ["admin"] else [])
        ++ (if u.isSeller then ["seller"] else [])
      let withAdminRoles := u.adminRoles.foldl (fun acc raw =>
        let n := normText raw
        if n.isEmpty then acc
        else
          let acc1 := if n == "security_admin" then acc ++ ["support"] else acc
          if n == "admin" || n == "super_admin" || n == "security_admin" then
            acc1 ++ ["admin"]
          else acc1) base
      u.roles.foldl (fun acc raw => appendRole acc raw) withAdminRoles

def rolePermissionList (role : String) : List String :=
  match StaticData.rolePermissions.lookup (normText role) with
  | some permissions => permissions
  | none => []

/-- Mirrors `getUserPermissions`. Permissions derive exclusively from
server-owned role mappings; caller-supplied permission strings are ignored. -/
def getUserPermissions (user : Option User) : List String :=
  let rolePermissions := (getUserRoles user).flatMap (fun role =>
    (rolePermissionList role).map normText)
  rolePermissions.filter (fun p => !p.isEmpty)

def hasRole (user : Option User) (requiredRole : String) : Bool :=
  (getUserRoles user).any (fun role => roleMatches role requiredRole)

def hasPermission (user : Option User) (requiredPermission : String) : Bool :=
  (getUserPermissions user).any (fun permission => permissionMatches permission requiredPermission)

structure Policy where
  method : String := ""
  path : String := ""
  permission : String := ""
  role : String := ""
  assurance : String := ""
  middleware : List String := []

def beforeQuestionMark (s : String) : String :=
  match s.splitOn "?" with
  | [] => ""
  | x :: _ => x

def dropTrailingSlashes (cs : List Char) : List Char :=
  (dropWhileFront (fun c => c == '/') cs.reverse).reverse

def normalizeRequestPath (value : String) : String :=
  let p := normText (beforeQuestionMark value)
  if p.isEmpty then ""
  else
    let withSlash := if p.startsWith "/" then p else "/" ++ p
    if withSlash.length > 1 then
      String.ofList (dropTrailingSlashes withSlash.toList)
    else withSlash

def normalizeMethod (method : String) : String := normUpper method

def matchRoutePart (p r : String) : Bool :=
  if p.startsWith ":" then !r.isEmpty else p == r

def matchRouteParts : List String → List String → Bool
  | [], [] => true
  | p :: ps, r :: rs => matchRoutePart p r && matchRouteParts ps rs
  | _, _ => false

/-- Segment-equivalent of `routePatternToRegex` after normalization. -/
def routePatternMatchesPath (pattern path : String) : Bool :=
  let np := normalizeRequestPath pattern
  let nr := normalizeRequestPath path
  if np.isEmpty then nr.isEmpty
  else matchRouteParts (np.splitOn "/") (nr.splitOn "/")

/-- Split-segment equivalent of `/^\/api\/admin(?:\/|$)/i`. -/
def isAdminRequestPath (path : String) : Bool :=
  match (normalizeRequestPath path).splitOn "/" with
  | "" :: "api" :: "admin" :: _ => true
  | _ => false

/-- Whether a route pattern could possibly match a path under `/api/admin`. -/
def couldMatchAdminPath (pattern : String) : Bool :=
  match (normalizeRequestPath pattern).splitOn "/" with
  | "" :: a :: b :: _ =>
      (a.startsWith ":" || a == "api") && (b.startsWith ":" || b == "admin")
  | _ => false

def resolveAuthorizationPolicy (method path : String) (policies : List Policy) : Option Policy :=
  let m := normalizeMethod method
  let p := normalizeRequestPath path
  if m.isEmpty || p.isEmpty then none
  else
    policies.find? (fun entry =>
      normalizeMethod entry.method == m && routePatternMatchesPath entry.path path)

structure Decision where
  allowed : Bool := false
  reason : String := ""
  code : String := ""
  statusCode : Nat := 0
  message : String := ""
  permission : String := ""
  role : String := ""
  assurance : String := ""
  jitRequired : Bool := false
  grantId : String := ""
  policyPath : String := ""

def emptyDecision (allowed : Bool) (reason code : String) (statusCode : Nat)
    (message : String) : Decision :=
  { allowed := allowed, reason := reason, code := code, statusCode := statusCode, message := message }

def policyDecision (allowed : Bool) (reason code : String) (statusCode : Nat)
    (message : String) (policy : Policy) (jitRequired : Bool := false)
    (grantId : String := "") : Decision :=
  { allowed := allowed, reason := reason, code := code, statusCode := statusCode, message := message,
    permission := policy.permission, role := policy.role, assurance := policy.assurance,
    jitRequired := jitRequired, grantId := grantId, policyPath := policy.path }

structure AuthzRequest where
  user : Option User := none
  method : String := ""
  path : String := ""
  policy : Option Policy := none
  policies : List Policy := []
  authSessionGrants : Option (List Grant) := none
  userGrants : List Grant := []
  jitAccessEnabled : Bool := false
  approvalRequiredFor : List String := StaticData.approvalRequiredFor
  now : Nat := 0

def effectiveGrants (req : AuthzRequest) : List Grant :=
  match req.authSessionGrants with
  | some grants => grants
  | none => req.userGrants

/-- Mirrors the policy branch of `evaluateAuthorization`. -/
def evalPolicy (req : AuthzRequest) (policy : Policy) : Decision :=
  if policy.role.isEmpty || hasRole req.user policy.role then
    if policy.permission.isEmpty || hasPermission req.user policy.permission then
      let jitRequired := isPrivilegedApprovalRequired policy.permission req.jitAccessEnabled
        req.approvalRequiredFor
      if jitRequired then
        match findActiveGrant (effectiveGrants req) policy.permission req.now with
        | none =>
            policyDecision false "jit_grant_required" "PRIVILEGED_JIT_REQUIRED" 403
              "Just-in-time privileged approval is required for this action" policy true
        | some grant =>
            policyDecision true "jit_grant_satisfied" "AUTHZ_ALLOWED" 200
              "Authorization policy satisfied." policy true (grantIdOf grant)
      else
        policyDecision true "policy_satisfied" "AUTHZ_ALLOWED" 200
          "Authorization policy satisfied." policy
    else
      policyDecision false "permission_required" "AUTHZ_PERMISSION_REQUIRED" 403
        "Required permission is missing" policy
  else
    policyDecision false "role_required" "AUTHZ_ROLE_REQUIRED" 403
      "Required role is missing" policy

/-- Mirrors `evaluateAuthorization` for the supplied policy list. -/
def evaluateAuthorization (req : AuthzRequest) : Decision :=
  match req.policy with
  | some policy => evalPolicy req policy
  | none =>
      match resolveAuthorizationPolicy req.method req.path req.policies with
      | none =>
          if isAdminRequestPath req.path then
            emptyDecision false "no_policy_match_admin" "AUTHZ_NO_POLICY_MATCH" 403
              "No authorization policy matched this admin route."
          else
            emptyDecision false "no_policy_match" "AUTHZ_NO_POLICY_MATCH" 403
              "No authorization policy matched this route."
      | some policy => evalPolicy req policy

end AuraAuthz
