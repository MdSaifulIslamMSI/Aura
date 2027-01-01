# OTP System Architecture (End to End)

This document maps the OTP platform that runs behind `/api/otp/*` and its
alias `/api/auth/otp/*`. It covers the public OTP endpoints, the abuse and
admission controls, delivery channels, persistence, cryptography, and every
post-verification consumer:

- signup (account activation)
- login (session sync, `password+otp` assurance, payment/order step-up)
- forgot password (password reset and session revocation)
- payment challenge (checkout OTP confirmation)
- recovery-code path into the same password reset consumer

The behavior described here is derived from the runtime source under
`server/` and `app/`. Where the implementation and a doc disagree, the code
wins.

Adjacent authentication systems (Firebase phone OTP, ALIEN OTP / WebAuthn
action shield, TOTP MFA) are listed in
[section 9](#9-adjacent-auth-systems-not-backend-otp) so they are not confused
with the purpose-scoped numeric OTP (6 or 8 digits) described below.

---

## 1. End-to-end component architecture

```mermaid
flowchart TB
  subgraph CLIENT["Client surfaces"]
    direction TB
    LOGIN_UI["Login, Signup, Forgot Password UI<br/>app/src/pages/Login/useLoginController.js"]
    PAY_UI["Checkout and ListingDetail payment challenge UI<br/>app/src/pages/Checkout, ListingDetail"]
    OTP_CLIENT["otpApi client<br/>app/src/services/api/authApi.js"]
    AUTH_CLIENT["authApi session sync and phone-factor client"]
    FB_CLIENT["Firebase JS SDK<br/>email-password sign-in, phone OTP, ID tokens"]
    POW_SOLVER["Browser Web Crypto PoW solver<br/>SHA-256 prefix nonce search"]
    CSRF_CLIENT["csrfTokenManager<br/>session-bound write CSRF"]
    DEVICE_CLIENT["deviceTrustClient<br/>trusted-device challenge proof"]
    TS_WIDGET["Cloudflare Turnstile widget"]
  end

  subgraph API["Express API surface"]
    direction TB
    MOUNT["server/index.js<br/>/api/otp mount and /api/auth mount"]
    OTP_ROUTER["server/routes/otpRoutes.js"]
    AUTH_ROUTER["server/routes/authRoutes.js<br/>/sync, complete-phone-factor-*,<br/>bootstrap-device-challenge, recovery-codes/verify"]
    PAY_ROUTER["server/routes/paymentRoutes.js<br/>intents challenge complete and confirm"]
    GATE["Router guards<br/>adaptiveRateLimit action=otp<br/>loginLockoutGate surface=otp"]
    LIMITS["Per-route guards<br/>requireTurnstile, otpLimiter, otpVictimLimiter,<br/>verifyLimiter, reset password limiters,<br/>checkUserLimiter, beginAtomicOtpResponse"]
    ERR_REC["authFailureRecorder surface=otp"]
  end

  subgraph CORE["OTP core - server/controllers/otpController.js"]
    direction TB
    H_CHALLENGE["getOtpChallenge"]
    H_SEND["sendOtp"]
    H_VERIFY["verifyOtp"]
    H_RESET["resetPasswordWithOtp"]
    H_CHECK["checkUserExists"]
    POW_SRV["powChallenge util<br/>identity-bound signed challenge, 60s TTL"]
    POLICY["otpPolicyService<br/>per-purpose digits + TTL, 10 min hard cap"]
    HASH["hashOtp and compareOtp<br/>v2 context-bound HMAC, versioned key / KMS"]
    FLOW_TKN["otpFlowToken util<br/>v1 AES-256-GCM token, 5 min TTL"]
    GRANT_SVC["otpFlowGrantService<br/>register, reserve, consume, release"]
    PAY_TKN["paymentChallengeToken util<br/>HMAC signed token, 10 min TTL"]
    DELIVER["Delivery orchestration<br/>emailService and sms service"]
    AUDIT["audit and recordAuthSecurityEvent"]
  end

  subgraph CONSUMERS["Post-verification consumers"]
    direction TB
    SYNC_SVC["syncSession and applyLoginAssuranceToSession<br/>authController.js and authSessionService.js"]
    ASSURE_POLICY["authAssurancePolicyService<br/>AUTH_SYNC_ELEVATED_LOGIN, PASSWORD_RESET_FINALIZE"]
    PHONE_FACTOR["completePhoneFactorLogin and<br/>completePhoneFactorVerification"]
    RECOVERY["verifyBackupRecoveryCode<br/>factor=recovery-code"]
    PAY_FLOW["paymentController completeChallenge<br/>paymentService.markChallengeVerified"]
    SESSION_SVC["browserSessionService<br/>Redis browser sessions and step-up binding"]
    OTP_GATE["requireOtpAssurance middleware<br/>payments and orders routes"]
    MAINT_WORKER["otpSignupMaintenanceService<br/>started by workerProcess.js"]
  end

  subgraph STATE["State and stores"]
    MONGO["MongoDB<br/>User, OtpSession, OtpFlowGrant, PaymentIntent"]
    REDIS["Redis<br/>rate limits, lockout counters, browser sessions,<br/>user cache, token revocation markers"]
    VAULT["Auth profile vault<br/>server/data encrypted with AUTH_VAULT_SECRET"]
  end

  subgraph EXT["External services"]
    FIREBASE["Firebase Auth<br/>client ID tokens and Admin SDK"]
    EMAIL_P["Email provider<br/>Gmail, Resend, or Null"]
    SMS_P["SMS provider<br/>Twilio or mock, optional WhatsApp first"]
    TS_SVC["Cloudflare Turnstile siteverify"]
    HIBP["Have I Been Pwned range API"]
  end

  LOGIN_UI --> OTP_CLIENT
  LOGIN_UI --> AUTH_CLIENT
  PAY_UI --> OTP_CLIENT
  PAY_UI --> PAY_ROUTER
  OTP_CLIENT --> POW_SOLVER
  OTP_CLIENT --> DEVICE_CLIENT
  OTP_CLIENT --> TS_WIDGET
  OTP_CLIENT --> MOUNT
  CSRF_CLIENT --> AUTH_CLIENT
  FB_CLIENT --> AUTH_CLIENT
  FB_CLIENT --> FIREBASE
  LOGIN_UI --> FB_CLIENT
  AUTH_CLIENT --> MOUNT

  MOUNT --> OTP_ROUTER
  MOUNT --> AUTH_ROUTER
  AUTH_ROUTER --> OTP_ROUTER
  PAY_ROUTER --> OTP_GATE
  OTP_GATE --> PAY_FLOW

  OTP_ROUTER --> GATE
  GATE --> LIMITS
  LIMITS --> H_CHALLENGE
  LIMITS --> H_SEND
  LIMITS --> H_VERIFY
  LIMITS --> H_RESET
  LIMITS --> H_CHECK
  OTP_ROUTER --> ERR_REC
  GATE --> REDIS
  LIMITS --> REDIS
  LIMITS --> TS_SVC

  H_CHALLENGE --> POW_SRV
  H_SEND --> POW_SRV
  H_SEND --> POLICY
  H_SEND --> HASH
  H_SEND --> DELIVER
  H_SEND --> FIREBASE
  H_SEND --> MONGO
  H_SEND --> VAULT
  H_VERIFY --> POLICY
  H_VERIFY --> HASH
  H_VERIFY --> FLOW_TKN
  H_VERIFY --> GRANT_SVC
  H_VERIFY --> PAY_TKN
  H_VERIFY --> MONGO
  H_VERIFY --> VAULT
  H_CHECK --> MONGO
  H_RESET --> HIBP
  H_RESET --> FLOW_TKN
  H_RESET --> GRANT_SVC
  H_RESET --> FIREBASE
  H_RESET --> SESSION_SVC
  H_RESET --> MONGO
  H_RESET --> VAULT
  H_SEND --> AUDIT
  H_VERIFY --> AUDIT
  H_RESET --> AUDIT
  DELIVER --> EMAIL_P
  DELIVER --> SMS_P
  GRANT_SVC --> MONGO

  AUTH_ROUTER --> SYNC_SVC
  AUTH_ROUTER --> PHONE_FACTOR
  AUTH_ROUTER --> RECOVERY
  SYNC_SVC --> ASSURE_POLICY
  SYNC_SVC --> FLOW_TKN
  SYNC_SVC --> GRANT_SVC
  SYNC_SVC --> SESSION_SVC
  SYNC_SVC --> MONGO
  SYNC_SVC --> VAULT
  SYNC_SVC -->|"arms bound step-up window"| OTP_GATE
  PHONE_FACTOR --> FLOW_TKN
  PHONE_FACTOR --> GRANT_SVC
  PHONE_FACTOR --> SESSION_SVC
  PHONE_FACTOR --> MONGO
  PHONE_FACTOR --> VAULT
  RECOVERY --> FLOW_TKN
  RECOVERY --> GRANT_SVC
  RECOVERY --> MONGO
  PAY_FLOW -->|"verifyPaymentChallengeToken"| PAY_TKN
  PAY_FLOW --> MONGO
  SESSION_SVC --> REDIS
  SESSION_SVC --> MONGO
  MAINT_WORKER --> MONGO

  style CLIENT fill:#eef6ff,stroke:#3b82f6
  style API fill:#f5f3ff,stroke:#8b5cf6
  style CORE fill:#fff7ed,stroke:#f97316
  style CONSUMERS fill:#ecfdf5,stroke:#10b981
  style STATE fill:#f8fafc,stroke:#64748b
  style EXT fill:#fef2f2,stroke:#ef4444
```

---

## 2. Request admission pipeline

`server/routes/otpRoutes.js` puts the shared adaptive limiter and distributed
lockout gate ahead of every OTP route, then adds per-route middleware before
the controller. After admission, `beginAtomicOtpResponse` calls
`startTrafficBudgetCommit` so the request-timeout layer cannot emit a timeout
while OTP/password state is committing.

```mermaid
flowchart LR
  subgraph SHARED["Router level - every OTP route"]
    direction LR
    G1["adaptiveRateLimit action=otp<br/>20 per 5 min"] --> G2["loginLockoutGate surface=otp<br/>monitor or enforce mode"]
  end

  subgraph R_CHALLENGE["POST /api/otp/challenge"]
    direction LR
    E1["checkUserLimiter<br/>20 per 5 min IP"] --> H1["getOtpChallenge"]
  end

  subgraph R_SEND["POST /api/otp/send"]
    direction LR
    E2["requireTurnstile otp_send"] --> E3["otpLimiter<br/>3 per 1 min IP"] --> E4["otpVictimLimiter<br/>5 per 10 min victim email and phone"] --> E5["beginAtomicOtpResponse"] --> H2["sendOtp"]
  end

  subgraph R_VERIFY["POST /api/otp/verify"]
    direction LR
    E6["requireTurnstile otp_verify"] --> E7["verifyLimiter<br/>5 per 5 min IP"] --> E8["beginAtomicOtpResponse"] --> H3["verifyOtp"]
  end

  subgraph R_RESET["POST /api/otp/reset-password"]
    direction LR
    E9["resetPasswordScannerRateLimit"] --> E10["requireTurnstile otp_reset_password"] --> E11["resetPasswordNetworkLimiter<br/>40 per 15 min IP"] --> E12["resetPasswordLimiter<br/>5 per 15 min flowToken or IP"] --> E13["beginAtomicOtpResponse"] --> H4["resetPasswordWithOtp"]
  end

  subgraph R_CHECK["POST /api/otp/check-user"]
    direction LR
    E14["requireTurnstile otp_check_user"] --> E15["checkUserLimiter<br/>20 per 5 min IP"] --> H5["checkUserExists"]
  end

  REQ["Incoming request"] --> G1
  G2 --> E1
  G2 --> E2
  G2 --> E6
  G2 --> E9
  G2 --> E14
  H1 --> ERR["authFailureRecorder surface=otp<br/>counts 401-class responses"]
  H2 --> ERR
  H3 --> ERR
  H4 --> ERR
  H5 --> ERR
```

The `auth` router also mounts `otpRoutes` at `/otp`
(`router.use('/otp', otpRoutes)` in `server/routes/authRoutes.js`), so both
`/api/otp/*` and `/api/auth/otp/*` hit the exact same stack.

---

## 3. Backend OTP send and verify sequence

This is the default backend-OTP flow used by login, signup, forgot-password,
payment-challenge, and as the fallback when Firebase phone OTP is
unavailable. The generated code uses the per-purpose digit length and TTL from
`otpPolicyService`, and the same code is delivered to both email and SMS unless
`skipSms` or `OTP_SMS_ENABLED=false`.

The SPA fetches a PoW challenge and solves it before every `/send` (outside
tests); the server verifies the solution only when `OTP_POW_REQUIRED=true`.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant UI as Login UI and otpApi
    participant Edge as otpRoutes middleware
    participant TS as Cloudflare Turnstile
    participant OTP as otpController
    participant PoW as powChallenge util
    participant Mongo as MongoDB User and OtpSession
    participant Deliver as Email and SMS services
    participant Flow as otpFlowToken and OtpFlowGrant
    participant Audit as Audit and security events
    participant Redis as Redis rate limits and lockout

    User->>UI: Enter email, phone, password or OTP
    UI->>Edge: POST /api/otp/challenge email, phone
    Edge->>Redis: checkUserLimiter 20 per 5 min IP
    Edge->>OTP: getOtpChallenge
    OTP->>PoW: generatePowChallenge ip, email, phone
    PoW-->>OTP: powToken and difficulty, 60s TTL
    OTP-->>UI: powToken and difficulty
    UI->>UI: Solve SHA-256(powToken + "." + nonce) until prefix zero

    UI->>Edge: POST /api/otp/send email, phone, purpose, powToken, powNonce, turnstile, credentialProofToken
    Edge->>TS: siteverify Turnstile token
    Edge->>Redis: otpLimiter 3 per 1 min IP and otpVictimLimiter 5 per 10 min
    Edge->>OTP: beginAtomicOtpResponse then sendOtp
    OTP->>PoW: verifyPowChallenge when OTP_POW_REQUIRED=true
    alt purpose signup
        OTP->>Mongo: reject existing verified email or phone with generic 200
        OTP->>Mongo: upsert pending User stub isVerified=false
    else purpose login, forgot-password, payment-challenge
        opt login with OTP_LOGIN_REQUIRE_CREDENTIAL_PROOF
            OTP->>OTP: verify credentialProofToken via Firebase Admin password provider and fresh auth_time
        end
        OTP->>Mongo: find verified User by email or phoneHashV2 blind index
        OTP->>Mongo: optional vault or credential recovery when flags enabled
    end
    OTP->>Mongo: block if active OtpSession lockout exists for this identity and purpose
    OTP->>Mongo: delete other-purpose OtpSession rows for this user and identity
    OTP->>OTP: getOtpPolicy(purpose) digits + TTL; generateOtpCode uses crypto.randomInt(0, 10^digits) padded
    OTP->>OTP: hashOtp -> hmac-sha256-v2:<keyId>:<hex> over v2 binding with random contextId
    OTP->>Mongo: upsert OtpSession identityKey + purpose + user with contextId, consumedAt=null, attempts=0, lockedUntil=null, encrypted requestMeta
    OTP->>Deliver: sendOtpEmail and sendOtpSms (per-purpose ttlMinutes) when enabled
    Deliver-->>OTP: delivery result per channel
    alt delivery fails closed or no channel delivered without override
        OTP->>Mongo: conditional rollback deletes only issued session (_id + contextId + otpHash); delete pending signup stub only if no replacement active session remains
        OTP-->>UI: 503 unable to deliver verification code
    else at least one channel succeeds or non-production fail-open override
        OTP->>Audit: SEND_OK and otp_challenge issued
        OTP-->>UI: 200 generic message after minimum 350 ms response window
    end

    User->>UI: Enter policy-length OTP (6 signup/login, 8 forgot-password/payment-challenge)
    UI->>Edge: POST /api/otp/verify phone, otp, purpose, email, factor, userId, intentId
    Edge->>TS: siteverify Turnstile token
    Edge->>Redis: verifyLimiter 5 per 5 min IP
    Edge->>OTP: verifyOtp
    OTP->>Mongo: find User by phoneHashV2 blind index, check email and userId identity
    OTP->>Mongo: find OtpSession by identityKey + purpose; no legacy User fallback
    alt expired lockout that has elapsed
        OTP->>Mongo: conditionally reset attempts=0, lockedUntil=null on that session before comparing
    end
    OTP->>OTP: validate code length against purpose; compare v2 context-bound HMAC (timing-safe / KMS VerifyMac)
    alt wrong code
        OTP->>Mongo: atomic $inc attempts bounded by attempts < 5; on 5th failure set session.lockedUntil now + 15 min
        OTP->>Audit: VERIFY_WRONG or VERIFY_LOCKOUT
        OTP-->>UI: masked generic 401, authFailureRecorder records failure
    else code matches
        OTP->>Mongo: conditional findOneAndUpdate sets session.consumedAt (single-use; exactly one concurrent verify wins)
        OTP->>Mongo: set verification markers by purpose and factor, never set isVerified for signup
        OTP->>Flow: issueOtpFlowToken AES-256-GCM v1, 5 min TTL, signal bond, nextStep
        OTP->>Flow: registerOtpFlowGrant for login and forgot-password, supersede prior active grants
        opt purpose payment-challenge
            OTP->>OTP: issuePaymentChallengeToken HMAC, 10 min, sub + phone + intentId
        end
        OTP->>Audit: VERIFY_OK and otp_verify success
        OTP-->>UI: flowToken, flowTokenExpiresAt, maskedIdentifier, nextFactor phone for email factor, challengeToken for payment
    end
```

### OTP session and lockout semantics

- OTP sessions live in `OtpSession` with unique indexes on
  `{ identityKey, purpose }` and `{ user, purpose }`, plus a TTL index on
  `expiresAt` (`server/models/OtpSession.js`). Each row stores a required
  random `contextId` bound into the v2 hash and `consumedAt` (default `null`).
- Per-purpose policy (`server/services/otpPolicyService.js`): `signup` and
  `login` use 6 digits / 5 minutes; `forgot-password` uses 8 digits / 3
  minutes; `payment-challenge` uses 8 digits / 2 minutes. `MAX_OTP_TTL_MINUTES`
  is 10 and is a hard ceiling enforced by `clampTtlMinutes` and the delivery
  flag parsers.
- `requestMeta.ip`, `userAgent`, and `location` are encrypted at rest;
  `credentialUid`, `deviceId`, `deviceSessionHash`, and `deviceMethod` stay
  plaintext for signal bonding.
- Five wrong attempts lock only that `(identityKey, purpose)` session for
  15 minutes. Wrong-attempt increments are atomic and bounded by
  `attempts < 5`; the fifth sets `lockedUntil`. The lockout is deliberately
  **not** written account-wide, so an unauthenticated attacker cannot close a
  victim's other OTP flows.
- While a session is locked, `sendOtp` refuses to mint a new code (423) and
  `verifyOtp` rejects the attempt; once the lockout has elapsed, a fresh send
  resets the session slot and verify conditionally resets the attempt budget
  before comparing, so an unexpired code can be used again after the lockout
  window. The lockout cannot be cleared by simply requesting a new OTP while
  it is active.
- Successful verification atomically transitions `consumedAt` from `null` to a
  timestamp using a conditional update that re-checks user, purpose,
  `contextId`, stored hash, expiry, attempt count, and lockout state. The row is
  retained until TTL cleanup and a second/replayed/concurrent verify is
  rejected.
- Only `OtpSession` is consulted. The legacy `User.otp`, `otpExpiry`,
  `otpPurpose`, `otpAttempts`, and `otpLockedUntil` fields are no longer
  written or read, and legacy hash formats are rejected outright.
- Errors for login, forgot-password, signup, and payment-challenge
  verification are masked to one generic 401 message (including wrong-code,
  expired-session, already-consumed, and session-lockout outcomes).
  Enumeration-sensitive outcomes in `sendOtp` and `checkUserExists` return
  uniform 200 responses with a minimum 350 ms window
  (`docs/otp-api-contract.md`).

---

## 4. Dual-channel email + Firebase phone factor flow

When Firebase phone OTP is available, the login UI runs a two-leg flow:
email OTP sent by the backend (`factor: 'email'`, `skipSms: true`) followed by
a Firebase phone SMS challenge. The server treats the Firebase phone proof as
a second factor bound to the email OTP marker
(`loginEmailOtpVerifiedAt` / `signupEmailOtpVerifiedAt` /
`resetEmailOtpVerifiedAt`) and, on login, the email-factor flow token.

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant UI as Login UI and useLoginController
    participant FB as Firebase Client SDK and reCAPTCHA
    participant API as OTP API /api/otp
    participant AuthAPI as Auth API /api/auth
    participant Admin as Firebase Admin SDK
    participant DB as MongoDB User

    User->>UI: Submit signup, signin, or forgot-password with email and phone
    alt signin mode
        UI->>FB: signInWithEmailAndPassword in temp app for credentialProofToken
    end
    UI->>FB: Start Firebase phone OTP challenge with reCAPTCHA
    FB-->>User: Firebase sends SMS verification code
    UI->>API: POST /send with skipSms=true, strictIdentity for login, credentialProofToken for login
    API-->>UI: 200 generic, email OTP delivered only
    User->>UI: Enter email OTP
    UI->>API: POST /verify with factor=email and email
    API->>DB: set loginEmailOtpVerifiedAt, signupEmailOtpVerifiedAt, or resetEmailOtpVerifiedAt
    API-->>UI: flowToken and nextFactor=phone
    User->>UI: Enter Firebase SMS code
    UI->>FB: Complete phone challenge and get credential plus fresh ID token with phone_number
    alt login purpose
        UI->>AuthAPI: POST /api/auth/sync with Firebase token and login flowToken after signInWithCredential
        AuthAPI->>Admin: verify ID token, auth_time at most 10 min old
        AuthAPI->>AuthAPI: flowToken factor=email requires phone_number claim matching requested phone
        AuthAPI->>DB: set authAssurance=password+otp, loginOtpVerifiedAt, loginOtpAssuranceExpiresAt now + 10 min
        AuthAPI-->>UI: session with additionalAmr otp and bound step-up window
    else signup purpose
        UI->>AuthAPI: POST /api/auth/complete-phone-factor-verification purpose=signup
        AuthAPI->>Admin: protectPhoneFactorProof verifies ID token, auth_time, phone_number claim
        AuthAPI->>AuthAPI: require fresh signupEmailOtpVerifiedAt at most 10 min
        AuthAPI->>DB: set isVerified=true, authAssurance=otp, clear signupEmailOtpVerifiedAt
        UI->>FB: createUserWithEmailAndPassword
        UI->>AuthAPI: POST /api/auth/sync to create session
    else forgot-password purpose
        UI->>AuthAPI: POST /api/auth/complete-phone-factor-verification purpose=forgot-password
        AuthAPI->>Admin: protectPhoneFactorProof verifies ID token, auth_time, phone_number claim
        AuthAPI->>AuthAPI: require fresh resetEmailOtpVerifiedAt and trusted-device bootstrap scope phone-factor:forgot-password when required
        AuthAPI->>DB: set resetOtpVerifiedAt=now, authAssurance=otp, clear resetEmailOtpVerifiedAt
        AuthAPI->>AuthAPI: issue forgot-password flowToken factor=otp nextStep=reset-password and register grant
        AuthAPI-->>UI: flowToken
        UI->>API: POST /api/otp/reset-password with flowToken and new password
    end
```

Notes:

- In the current SPA, the login path completes through `/api/auth/sync` with
  the email-factor flow token from the first leg; `applyLoginAssuranceToSession`
  enforces the fresh Firebase phone claim when `factor === 'email'`.
- Signup activation (`isVerified: true`) happens only in
  `completePhoneFactorVerification`, never in `/api/otp/verify`; the same
  handler issues the forgot-password refresh/session update proof for the
  password-reset leg.
- The server also exposes `POST /api/auth/complete-phone-factor-login`
  (`protect`, `phoneFactorCompletionLimiter`, fresh `auth_time` at most
  10 minutes, matching email and phone, fresh `loginEmailOtpVerifiedAt`) which
  performs the same account assurance update and session persistence for
  callers that use it directly.
- `complete-phone-factor-verification` uses `protectPhoneFactorProof`, which
  requires a bearer Firebase ID token carrying a valid `phone_number` claim no
  more than 10 minutes old.

---

## 5. Post-verification consumers

### 5.1 Login assurance and session sync (`/api/auth/sync`)

```mermaid
sequenceDiagram
    autonumber
    participant UI as AuthContext and authApi
    participant Guard as protect, limits, CSRF
    participant Sync as authController.syncSession
    participant Assurance as applyLoginAssuranceToSession
    participant Policy as authAssurancePolicyService
    participant Grant as OtpFlowGrant service
    participant DB as MongoDB User
    participant Session as browserSessionService and Redis
    participant Admin as Firebase Admin SDK

    UI->>Guard: POST /api/auth/sync with Firebase ID token, flowToken, email, phone
    Guard->>Guard: verify ID token, authGuardRateLimit, authSyncLimiter, beginAtomicAuthResponse, CSRF unless bearer
    Guard->>Sync: syncSession
    Sync->>DB: syncAuthenticatedUser upserts profile and email verification state
    opt flowToken present
        Sync->>Assurance: applyLoginAssuranceToSession user, flowToken, authToken, device bond, phone
        Assurance->>Assurance: verify purpose=login, subject=user, nextStep=auth-sync, signal bond
        Assurance->>Admin: check token auth_time freshness at most 10 min
        opt flow factor is email
            Assurance->>Assurance: require phone_number claim in token matching request phone
        end
        Assurance->>Policy: requireAuthAssurance AUTH_SYNC_ELEVATED_LOGIN
        Policy-->>Assurance: allowed when fresh auth and bond requirements pass
        Assurance->>Grant: consumeOtpFlowGrant tokenId from active to consumed
        Grant-->>Assurance: consumed, or 401/409 for expired, superseded, reserved, consumed
        Assurance->>DB: set authAssurance=password+otp, authAssuranceAt, authAssuranceAuthTime, loginOtpVerifiedAt, loginOtpAssuranceExpiresAt now + 10 min
        Assurance-->>Sync: updated user
    end
    Sync->>Sync: evaluate login risk, trusted-device challenge, MFA policy
    alt status authenticated
        Sync->>Session: persistBrowserSessionForUser stores session in Redis with stepUpUntil, riskState, and additionalAmr otp only when assurance matches auth_time and TTL
        Sync->>DB: bind otpAssuranceSessionId to the new sessionId when bindOtpAssurance and authAssurance=password+otp
        Session-->>UI: session cookie and profile with bound step-up window
    else device challenge or MFA required
        Sync-->>UI: challenge payload, step-up window not armed
    end
```

`stepUpUntil` and `additionalAmr: ['otp']` are armed only on the request that
presents a valid flow token, and only while the `password+otp` assurance window
matches the presented Firebase `auth_time`.

`requireOtpAssurance` (`server/middleware/authMiddleware.js`) gates payment
and order routes. It accepts a request only when all of these hold:

1. `User.authAssurance === 'password+otp'`
2. `User.authAssuranceAuthTime === authToken.auth_time` (both non-zero)
3. `User.loginOtpAssuranceExpiresAt` is in the future
4. `User.otpAssuranceSessionId` is non-empty and equals
   `req.authSession.sessionId`

The session binding prevents another session sharing the same `auth_time`
from reusing the money-movement window.

### 5.2 Password reset finalization (OTP and recovery code)

`POST /api/otp/reset-password` accepts a `forgot-password` flow token produced
by either the default OTP path (`factor: 'otp'`), the dual-channel
phone-factor completion, or the backup recovery-code path
(`factor: 'recovery-code'`).

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant UI as Login UI and otpApi
    participant Edge as otpRoutes middleware
    participant TS as Cloudflare Turnstile
    participant OTP as resetPasswordWithOtp
    participant Policy as authAssurancePolicyService
    participant Grant as OtpFlowGrant service
    participant Admin as Firebase Admin SDK
    participant HIBP as HIBP range API
    participant DB as MongoDB User
    participant Sess as browserSessionService
    participant Redis as Redis
    participant Vault as auth profile vault

    User->>UI: Set new password with flowToken
    UI->>Edge: POST /api/otp/reset-password flowToken, password, trustedDeviceChallenge
    Edge->>Edge: resetPasswordScannerRateLimit
    Edge->>TS: siteverify Turnstile token
    Edge->>Redis: resetPasswordNetworkLimiter 40 per 15 min IP and resetPasswordLimiter 5 per 15 min flowToken or IP
    Edge->>OTP: resetPasswordWithOtp
    OTP->>OTP: validatePasswordPolicy and detectWeakPasswordPatterns
    OTP->>HIBP: checkPwnedPassword k-anonymity range request
    OTP->>OTP: inspectOtpFlowToken and load User by token sub
    OTP->>DB: load verified user, resetOtpVerifiedAt, trusted devices, passkeys, mfa
    OTP->>OTP: resolveTrustedDeviceBootstrapSignal scope=reset-password
    OTP->>OTP: verifyOtpFlowToken purpose=forgot-password, factor otp or recovery-code, nextStep=reset-password, signal bond
    OTP->>OTP: require resetOtpVerifiedAt fresh at most 10 min
    OTP->>Policy: requireAuthAssurance PASSWORD_RESET_FINALIZE
    Policy-->>OTP: allowed when fresh reset session and required trusted-device or passkey step-up bond is present
    OTP->>Grant: reserveOtpFlowGrant active to reserved
    Grant-->>OTP: reserved, or conflict on superseded, reserved, consumed
    OTP->>Admin: getUserByEmail and updateUser uid with new password
    alt Firebase lookup or update fails
        OTP->>Grant: releaseReservedOtpFlowGrant reserved to active, or consume on auth/user-not-found
        OTP-->>UI: 404 or 503 with public OTP_RESET_* code
    else password updated
        OTP->>Grant: consumeReservedOtpFlowGrant reserved to consumed
        OTP->>Sess: revokeBrowserSessionsForUser, fallback revokeAllBrowserSessions
        OTP->>DB: revoke trustedDevices and passkeys, clear resetOtpVerifiedAt, authAssurance=password, authTokensRevokedAfter=now
        OTP->>DB: revokeTrustedDeviceV2ForUser reason=password_reset
        OTP->>Redis: cacheUserAuthTokensRevokedAfter uid and revokedAt
        OTP->>Admin: revokeRefreshTokens uid
        OTP->>Vault: saveAuthProfileSnapshot
        OTP-->>UI: success with optional sessionCleanupPending flag
    end
```

Recovery-code entry point (escape hatch for a lost device):

1. `POST /api/auth/recovery-codes/verify` (`server/controllers/authController.js`
   `verifyBackupRecoveryCode`) consumes a backup code through
   `server/services/authRecoveryCodeService.js`.
2. `consumeRecoveryCodeForPasswordReset` sets `resetOtpVerifiedAt` and returns
   the user.
3. The handler issues a `forgot-password` flow token with
   `factor: 'recovery-code'`, `nextStep: 'reset-password'`, and an **empty**
   signal bond (so device loss does not block recovery), then registers an
   `OtpFlowGrant` with `currentStep: 'recovery-code-verified'`.
4. Sibling session step-up is downgraded while the verify-to-reset window is
   open. The reset-password consumer above then runs the same grant,
   policy, Firebase update, and revocation path.

### 5.3 Payment challenge consumption

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant Checkout as Checkout or ListingDetail UI
    participant PayAPI as Payment API
    participant OTP as OTP API
    participant PaySvc as paymentService.markChallengeVerified
    participant DB as MongoDB PaymentIntent

    Note over Checkout,PayAPI: Payment intent was created with challenge.required=true by risk policy
    User->>Checkout: Request payment challenge OTP
    Checkout->>OTP: POST /send purpose=payment-challenge email, phone
    OTP-->>User: Email and SMS OTP delivered
    User->>Checkout: Enter OTP
    Checkout->>OTP: POST /verify purpose=payment-challenge, intentId, phone, otp
    OTP->>OTP: verify session, mark it consumed, sign challengeToken HMAC valid 10 min with sub, phone, intentId
    OTP-->>Checkout: challengeToken, challengeExpiresAt, flowToken
    Checkout->>PayAPI: POST /api/payments/intents/:intentId/challenge/complete challengeToken
    PayAPI->>PayAPI: protect, requireActiveAccount, requireOtpAssurance, rate limits
    PayAPI->>PaySvc: markChallengeVerified userId, userPhone, intentId, challengeToken
    PaySvc->>PaySvc: verifyPaymentChallengeToken signature, exp, purpose, sub, phone, intentId
    PaySvc->>DB: challenge.status=verified, verifiedAt=now, status CHALLENGE_PENDING to CREATED
    PaySvc-->>Checkout: challenge verified, provider checkout may open
    Note over PaySvc,DB: confirmPaymentIntent rejects unless challenge.status=verified
```

The payment challenge has two independent gates:

- The challenge OTP proves possession of the account phone and mints a
  short-lived HMAC `challengeToken` bound to `(sub, phone, intentId)`. The
  checkout flow supplies `intentId` at verify time, and
  `markChallengeVerified` rejects a token/intent mismatch. The intent must
  have been created with `challenge.required=true` for the verification to be
  enforced.
- Completing the challenge and confirming payment both require
  `requireOtpAssurance`, i.e. an authenticated session that completed the
  login OTP ceremony within its bound 10-minute window.

`payment-challenge` has no `OtpFlowGrant` (`nextStep` is empty), so its flow
token is informational; the challenge token and `PaymentIntent.challenge`
state are the enforcement mechanism.

---

## 6. Flow token and one-time grant lifecycle

`verifyOtp` (and the phone-factor / recovery-code handlers) mints a
`v1.<base64url>` flow token encrypted with AES-256-GCM using a key derived by
HKDF from `OTP_FLOW_SECRET` (context `otp.flow.token.payload`). Payload fields:
`typ: "otp_flow"`, `jti` (token id), `sub` (user id), `purpose`, `factor`,
`iat`, `exp` (5 minutes), `nextStep`, and optional `bond` (`deviceId`,
`deviceSessionHash`, `deviceMethod`, `authUid`, `sessionId`, `riskState`).
For backwards compatibility, `inspectOtpFlowToken` also accepts legacy
HMAC-signed tokens without the `v1` prefix.

For `login` (`nextStep: "auth-sync"`) and `forgot-password`
(`nextStep: "reset-password"`), the `jti` is also registered as a server-side
one-time `OtpFlowGrant`:

```mermaid
stateDiagram-v2
    [*] --> active: registerOtpFlowGrant on verifyOtp, phone-factor, or recovery-code
    active --> superseded: new grant registered for same user, purpose, nextStep
    active --> reserved: reserveOtpFlowGrant in reset-password
    active --> consumed: consumeOtpFlowGrant in auth sync
    reserved --> consumed: consumeReservedOtpFlowGrant after Firebase password update
    reserved --> active: releaseReservedOtpFlowGrant on transient failure
    consumed --> [*]
    superseded --> [*]
    active --> [*]: TTL index deletes at expiresAt
    reserved --> [*]: TTL index deletes at expiresAt
```

Grant guards (`server/services/otpFlowGrantService.js`):

- Token signature/decryption and claim checks happen first
  (`inspectOtpFlowToken`, `verifyOtpFlowToken`): purpose, subject, factor,
  next step, and signal bond.
- `jti` must exist in `OtpFlowGrant` with matching user, purpose, factor, and
  `nextStep`; unknown, expired, superseded, reserved, or consumed grants fail
  with 401/409.
- Only one active grant can exist per `(user, purpose, nextStep)`; issuing a
  new one marks older active grants `superseded`.
- Reset reserves the grant before mutating Firebase, then consumes it only
  after the password update succeeds, releasing on transient lookup/update
  failures.

---

## 7. Data model

```mermaid
erDiagram
    USER ||--o{ OTP_SESSION : owns
    USER ||--o{ OTP_FLOW_GRANT : receives
    USER ||--o{ PAYMENT_INTENT : owns

    USER {
        ObjectId id PK "Mongo _id"
        string email
        string phone "encrypted at rest"
        string phoneHashV2 "HMAC blind index for equality lookups"
        string authUid
        boolean isVerified
        string authAssurance "none, password, otp, password+otp, trusted-device, passkey-step-up"
        date authAssuranceAt
        number authAssuranceAuthTime "epoch seconds from Firebase auth_time"
        date loginOtpVerifiedAt
        date loginOtpAssuranceExpiresAt "now + 10 min, bound to session"
        date loginEmailOtpVerifiedAt "select false, email factor proof"
        date signupEmailOtpVerifiedAt "select false, email factor proof"
        date resetEmailOtpVerifiedAt "select false, email factor proof"
        date resetOtpVerifiedAt "select false, fresh 10 min for reset"
        string otp "deprecated legacy field, never written or read"
        date otpExpiry "deprecated legacy field"
        string otpPurpose "deprecated legacy field"
        number otpAttempts "deprecated legacy field"
        date otpLockedUntil "deprecated legacy field"
        string otpAssuranceSessionId "bound verifying session, select false"
        date authTokensRevokedAfter
        object trustedDevices
        object mfa
    }

    OTP_SESSION {
        ObjectId id PK "Mongo _id"
        string identityKey "canonical phone, unique with purpose"
        ObjectId user FK
        string purpose "signup, login, forgot-password, payment-challenge"
        string otpHash "hmac-sha256-v2:<keyId>:<hex>, select false"
        string contextId "random per-issue nonce bound into the hash"
        date expiresAt "TTL index, per-purpose policy (2-5 min; 10 min hard cap)"
        date consumedAt "set once atomically by single-use consume"
        number attempts "atomic increment, max 5"
        date lockedUntil "15 min session lockout"
        date lastSentAt
        object requestMeta "ip, userAgent, location encrypted; device signals plaintext"
    }

    OTP_FLOW_GRANT {
        ObjectId id PK "Mongo _id"
        string tokenId UK "flow token jti"
        ObjectId user FK
        string purpose
        string factor "otp, email, recovery-code"
        string currentStep "issued, otp-verified, email-verified, phone-factor-verified, recovery-code-verified"
        string nextStep "auth-sync, reset-password"
        string state "active, reserved, consumed, superseded"
        date issuedAt
        date reservedAt
        date consumedAt
        date supersededAt
        date expiresAt "TTL index, 5 min"
    }

    PAYMENT_INTENT {
        ObjectId id PK "Mongo _id"
        string intentId UK
        ObjectId user FK
        object challenge "required, status, verifiedAt"
        string status
    }
```

Additional persistence:

- `User.phone` is encrypted at rest; lookups use `phoneHashV2`
  (`computePhoneBlindIndexV2`). Email is plaintext.
- Legacy `User.otp`, `otpExpiry`, `otpPurpose`, `otpAttempts`, and
  `otpLockedUntil` fields still exist in the Mongoose schema for historical
  data but are no longer written or read; `OtpSession` is the only OTP
  session store. Legacy hash formats are rejected without a migration window.
- The auth profile vault writes encrypted snapshots under `server/data/`
  (keyed by `AUTH_VAULT_SECRET`, scrypt v2) on send, verify, phone-factor
  completion, reset, and session sync.
- Both `OtpSession.expiresAt` and `OtpFlowGrant.expiresAt` have MongoDB TTL
  indexes (`expireAfterSeconds: 0`).

---

## 8. Controls, cryptography, and configuration reference

### Purposes and post-verification effects

| Purpose | Code / TTL | Default factor | State after `/verify` | Flow token / grant | Consumer |
| --- | --- | --- | --- | --- | --- |
| `signup` | 6 digits / 5 min | phone keyed code sent to email + SMS | Session marked consumed; sets `authAssurance=otp` for default factor or `signupEmailOtpVerifiedAt` for `factor=email`; **never** sets `isVerified` | Token issued, no grant (`nextStep` empty); email factor returns `nextFactor=phone` | Firebase email signup + `/api/auth/sync`, or `complete-phone-factor-verification` for dual-channel |
| `login` | 6 digits / 5 min | phone keyed code sent to email + SMS | Session marked consumed; default sets `loginOtpVerifiedAt` only (does not arm payment window). Email factor sets `loginEmailOtpVerifiedAt` and returns `nextFactor=phone` | Token `nextStep=auth-sync` + active grant (`currentStep=otp-verified` or `email-verified`) | `POST /api/auth/sync` (or `complete-phone-factor-login`) arms `password+otp` window and session binding |
| `forgot-password` | 8 digits / 3 min | phone keyed code sent to email + SMS | Session marked consumed; default sets `resetOtpVerifiedAt`, `authAssurance=otp`. Email factor sets `resetEmailOtpVerifiedAt`, clears `resetOtpVerifiedAt`, returns `nextFactor=phone` | Token `nextStep=reset-password` + active grant; phone-factor completion issues `factor=otp` grant, recovery code issues `factor=recovery-code` grant | `POST /api/otp/reset-password` |
| `payment-challenge` | 8 digits / 2 min | phone keyed code sent to email + SMS | Session marked consumed | Token issued, no grant; also returns HMAC `challengeToken` valid 10 min | `POST /api/payments/intents/:intentId/challenge/complete`, then `confirmPaymentIntent` |

### Cryptography and secrets

| Concern | Implementation | Secret / config |
| --- | --- | --- |
| OTP code and lifetime | Per-purpose policy: `signup`/`login` 6 digits / 5 min, `forgot-password` 8 digits / 3 min, `payment-challenge` 8 digits / 2 min. `crypto.randomInt(0, 10 ** digits)` zero-padded covers the full `0..10^digits-1` space, including leading zeros. `MAX_OTP_TTL_MINUTES=10` hard cap; email/SMS TTL env fallbacks clamp to 1-10. | `server/services/otpPolicyService.js`, `server/config/otpEmailFlags.js`, `server/config/otpSmsFlags.js` |
| OTP storage hash | `hmac-sha256-v2:<keyId>:<hex>` HMAC-SHA256 over canonical binding JSON `{v:2,otp,userId,identityKey,purpose,expiresAt,contextId}` with `timingSafeEqual` (or KMS `VerifyMac`). Legacy `hmac-sha256:`, `sha256:`, and bcrypt formats are rejected outright; no fallback to shared flow/JWT secrets. Production startup fails closed unless a dedicated `OTP_HASH_SECRET` or `OTP_HASH_KMS_KEY_ID` is configured (`assertOtpHashSecretIsolation`). | `OTP_HASH_SECRET` + `OTP_HASH_SECRET_VERSION` (default `v1`), rotation list `OTP_HASH_PREVIOUS_SECRETS` (`<keyId>:<secret>,...`; bare secrets map to `legacy-otp-<8 hex>`), optional `OTP_HASH_KMS_KEY_ID` for `GenerateMac`/`VerifyMac` with `HMAC_SHA_256` (`kms-<sha256(keyId)[:16]>` label, fail closed). See `docs/login-staging-production-activation.md`. |
| Flow token | `v1.` + base64url(iv, tag, ciphertext) AES-256-GCM, HKDF context `otp.flow.token.payload`, TTL 5 min | `OTP_FLOW_SECRET` |
| Payment challenge token | `base64url(payload).HMAC-SHA256`, TTL 10 min, payload `sub`, `phone`, `intentId`, `purpose` | `OTP_CHALLENGE_SECRET`, `PAYMENT_CHALLENGE_ENABLED` default true |
| Proof of Work | Signed token bound to IP + email + phone, TTL 60 s, difficulty default 3, client solves SHA-256(token + "." + nonce) prefix zeros | `OTP_CHALLENGE_SECRET`, `OTP_POW_DIFFICULTY`, enforced when `OTP_POW_REQUIRED=true` |
| Phone identity | Encrypted field at rest + `phoneHashV2` HMAC blind index | blind index and field encryption config |
| Auth profile vault | Encrypted snapshots on disk under `server/data/`, scrypt v2 with per-record salts | `AUTH_VAULT_SECRET` |

### Rate limits and abuse gates

| Layer | Limit | Key | Store |
| --- | --- | --- | --- |
| Router adaptive limit | 20 per 5 min, action `otp` | actor/request identity | Redis / in-memory fallback non-prod |
| Distributed login lockout gate | monitor or enforce mode, records 401 failures | uid, email, phone, IP, device fingerprint | Redis via `loginLockoutService` |
| `otpLimiter` (send) | 3 per 1 min | IP | Redis, `securityCritical` |
| `otpVictimLimiter` (send) | 5 per 10 min (env override `OTP_SEND_VICTIM_WINDOW_MS`, `OTP_SEND_VICTIM_MAX`) | target email + phone pair, purpose-independent | Redis |
| Signup identifier cap | 5 per 10 min, telemetry from 3 | normalized email + phone pair | Redis, in-memory fallback |
| `verifyLimiter` | 5 per 5 min | IP | Redis |
| OTP session attempts | Atomic increment, 5 failures then 15 min lockout; elapsed lockout resets the attempt budget, active lockout blocks send (423) and verify | `(identityKey, purpose)` session | MongoDB `OtpSession` |
| `checkUserLimiter` / `/challenge` | 20 per 5 min | IP | Redis |
| Reset password scanner | 80 per 15 min (1000 in development) | IP | Redis |
| Reset password network | 40 per 15 min | IP hash | Redis |
| Reset password flow | 5 per 15 min | SHA-256 of `flowToken`, else IP hash | Redis |
| Turnstile | siteverify per request on send, verify, reset-password, check-user | `routeName` flags | Cloudflare Turnstile |

### Delivery

| Channel | Service | Provider selection | Flags and behavior |
| --- | --- | --- | --- |
| Email | `server/services/emailService.js` -> `server/services/email/index.js` | `ORDER_EMAIL_PROVIDER`: `gmail`, `resend`, or `null` (`emailProviderFactory.js`) | Sends purpose-aware HTML/text template with masked IP, device label, approximate location, IST/UTC time, `X-Aura-OTP-Purpose` header, and the controller-supplied per-purpose `ttlMinutes`. `OTP_EMAIL_TTL_MINUTES` fallback default 5, clamped to 1-10; `OTP_EMAIL_FAIL_CLOSED` default true; `OTP_EMAIL_SEND_IN_TEST` default false. Failed email triggers conditional scoped rollback and returns 503 when fail-closed. |
| SMS | `server/services/sms/index.js` -> `smsProviderFactory.js` | `OTP_SMS_PROVIDER`: `mock` default, `twilio` required in production when enabled | `OTP_SMS_ENABLED` default true; `OTP_SMS_FAIL_CLOSED` default true; `OTP_WHATSAPP_ENABLED` default false tries Twilio WhatsApp before SMS; controller supplies per-purpose `ttlMinutes`, `OTP_SMS_TTL_MINUTES` fallback default 5 clamped to 1-10; destination normalized to E.164 with `OTP_SMS_DEFAULT_COUNTRY_CODE` default +91. `skipSms` suppresses SMS for dual-channel email-first sends. Failed SMS triggers conditional scoped rollback and returns 503 when fail-closed. |

When both channels are attempted they receive the **same** generated code;
only one hash is stored in `OtpSession`. If no channel succeeds, the handler
rolls back state and returns 503 unless the explicit non-production
`OTP_ALLOW_FAIL_OPEN_WITHOUT_DELIVERY=true` override is set. A channel failure
with its fail-closed flag enabled also triggers rollback and 503.

### Background maintenance

`server/workerProcess.js` starts `startOtpSignupMaintenanceWorker`
(`server/services/otpSignupMaintenanceService.js`). Every 30 minutes it scans
unverified pending users (`isVerified: false`), groups them by normalized
email/phone, logs duplicate warnings, and deletes duplicates only when
`OTP_SIGNUP_RECONCILE_DELETE_ENABLED=true` (off by default).

---

## 9. Adjacent auth systems (not backend OTP)

These share the word "OTP" or plug into the same auth routes, but are distinct
mechanisms:

- **Firebase phone OTP**: client-side SMS code through the Firebase JS SDK
  with reCAPTCHA. The backend never stores it in `OtpSession`; it verifies the
  resulting Firebase ID token (`phone_number`, fresh `auth_time`) in
  `/complete-phone-factor-*`, `/api/auth/sync`, and `protectPhoneFactorProof`.
  It is the second leg of the dual-channel flow in section 4.
- **ALIEN OTP**: a feature-flagged passkey / WebAuthn signed one-time action
  challenge for sensitive routes (`ALIEN_OTP_ENABLED` default false,
  `server/middleware/alienOtpRequired.js`,
  `server/services/alienOtpChallengeService.js`,
  `server/controllers/alienOtpController.js`, route
  `/api/security/alien-otp/challenge`). Not an email/SMS code. See
  `docs/security/alien-otp.md`.
- **TOTP MFA and backup recovery codes**: `server/controllers/mfaController.js`
  and `server/services/authRecoveryCodeService.js` behind `/api/auth/mfa/*` and
  `/api/auth/recovery-codes*`. Backup recovery codes feed the same
  `forgot-password` flow token and `reset-password` consumer described in
  section 5.2.
- **Trusted-device bootstrap challenge**:
  `POST /api/auth/bootstrap-device-challenge` (Turnstile-protected). The OTP
  client calls it before `send` for `login` and `forgot-password` (scopes
  `otp-send:login`, `otp-send:forgot-password`) and before `reset-password`
  (`reset-password`); the verified device signal is encoded into the flow
  token bond and re-checked by consumers. `complete-phone-factor-verification`
  for forgot-password also checks scope `phone-factor:forgot-password`.

---

## 10. Source map

| Area | Files |
| --- | --- |
| Public OTP routes and limiters | `server/routes/otpRoutes.js`, `server/routes/authRoutes.js`, `server/index.js` |
| OTP handlers and helpers | `server/controllers/otpController.js` |
| OTP session model | `server/models/OtpSession.js` |
| OTP policy and cryptography | `server/services/otpPolicyService.js`, `server/services/otpCryptoService.js`, `server/tests/helpers/otpTestHelpers.js` |
| Flow grant model and service | `server/models/OtpFlowGrant.js`, `server/services/otpFlowGrantService.js` |
| Flow token crypto | `server/utils/otpFlowToken.js` |
| Payment challenge token | `server/utils/paymentChallengeToken.js` |
| Proof of Work | `server/utils/powChallenge.js` |
| Login sync and session consumers | `server/controllers/authController.js`, `server/services/authSessionService.js`, `server/services/authAssurancePolicyService.js`, `server/services/browserSessionService.js`, `server/middleware/authMiddleware.js` |
| Password reset and recovery code | `server/controllers/otpController.js`, `server/controllers/authController.js`, `server/services/authRecoveryCodeService.js` |
| Payment challenge consumer | `server/controllers/paymentController.js`, `server/services/payments/paymentService.js`, `server/routes/paymentRoutes.js` |
| Email and SMS delivery | `server/services/emailService.js`, `server/services/email/index.js`, `server/services/email/emailProviderFactory.js`, `server/services/sms/index.js`, `server/services/sms/smsProviderFactory.js`, `server/config/otpEmailFlags.js`, `server/config/otpSmsFlags.js`, `server/config/emailFlags.js` |
| Abuse and admission middleware | `server/middleware/adaptiveRateLimit.js`, `server/middleware/distributedRateLimit.js`, `server/middleware/loginLockoutGate.js`, `server/middleware/turnstileMiddleware.js` |
| Auth profile vault | `server/services/authProfileVault.js` |
| Signup maintenance worker | `server/services/otpSignupMaintenanceService.js`, `server/workerProcess.js` |
| Frontend flows | `app/src/pages/Login/useLoginController.js`, `app/src/services/api/authApi.js`, `app/src/context/AuthContext.jsx`, `app/src/pages/Checkout/index.jsx`, `app/src/pages/ListingDetail/index.jsx`, `app/src/services/firebasePhoneChallenge.js`, `app/src/utils/precheckCredentials.js` |
| Contracts and related docs | `docs/otp-api-contract.md`, `docs/security/alien-otp.md` |
