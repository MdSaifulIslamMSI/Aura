#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
source "$SCRIPT_DIR/lib/common.sh"

need_cmd git
need_cmd tar
need_env AWS_REGION
ensure_state
validate_staging_admin_security_phase

release_sha="$(git -C "$REPO_ROOT" rev-parse HEAD)"
[[ "$release_sha" =~ ^[0-9a-f]{40}$ ]] || die "Staging deploy requires a full lowercase source commit SHA"
[[ "$STAGING_SWAP_GB" =~ ^[1-9][0-9]*$ ]] || die "STAGING_SWAP_GB must be a positive integer"

[ -f "$STATE_DIR/ssh_config" ] || die "Missing $STATE_DIR/ssh_config. Run 06-render-ssh-config.sh first."
if [ -z "${STAGING_BACKEND_IMAGE:-}" ] && [ ! -f "$REPO_ROOT/server/Dockerfile" ]; then
  die "Missing Dockerfile or STAGING_BACKEND_IMAGE. Provide one."
fi
backend_image="${STAGING_BACKEND_IMAGE:-aura-staging-backend:local}"
build_backend_locally="${STAGING_BUILD_BACKEND_LOCALLY:-}"
if [ -z "$build_backend_locally" ]; then
  if [ -z "${STAGING_BACKEND_IMAGE:-}" ]; then
    build_backend_locally=true
  else
    build_backend_locally=false
  fi
fi
if [ "$build_backend_locally" = "true" ]; then
  need_cmd docker
  need_cmd gzip
fi

ssm_get() {
  local name="$1"
  aws_cli ssm get-parameter --region "$AWS_REGION" --name "$STAGING_SSM_PREFIX/$name" --with-decryption --query 'Parameter.Value' --output text
}

ssm_get_optional() {
  local name="$1"
  aws_cli ssm get-parameter --region "$AWS_REGION" --name "$STAGING_SSM_PREFIX/$name" --with-decryption --query 'Parameter.Value' --output text 2>/dev/null || true
}

require_contract_value() {
  local name="$1"
  local actual="$2"
  local expected="$3"
  [ "$actual" = "$expected" ] || die "$name does not match the requested staging admin security phase"
}

append_env_if_set() {
  local key="$1"
  local value="${2:-}"
  [ -n "$value" ] || return 0
  printf '%s=%s\n' "$key" "$value" >> "$env_file"
}

staging_api_url="$(state_get staging_api_base_url)"
staging_base_url="$(state_get staging_base_url)"
staging_health_url="$(state_get staging_health_url)"
bucket="$(state_get bucket)"
[ -n "$bucket" ] || bucket="$STAGING_BUCKET_NAME"
if staging_admin_security_enabled; then
  staging_api_url="$STAGING_API_BASE_URL"
  staging_base_url="$STAGING_BASE_URL"
  staging_health_url="$STAGING_HEALTH_URL"
fi

database_url="$(ssm_get DATABASE_URL)"
mongo_uri="$(ssm_get MONGO_URI)"
if [[ "$mongo_uri" == *"replicaSet="* && "$mongo_uri" != *"replicaSet=rs0"* ]]; then
  die "MONGO_URI must not select a replica set other than rs0 for isolated staging"
fi
if [[ "$mongo_uri" != *"replicaSet=rs0"* ]]; then
  if [[ "$mongo_uri" == *"?"* ]]; then
    mongo_uri="${mongo_uri}&replicaSet=rs0"
  else
    mongo_uri="${mongo_uri}?replicaSet=rs0"
  fi
fi
jwt_secret="$(ssm_get JWT_SECRET)"
session_secret="$(ssm_get SESSION_SECRET)"
session_hash_secret="$(ssm_get SESSION_HASH_SECRET)"
account_cursor_signing_secret="$(ssm_get ACCOUNT_CURSOR_SIGNING_SECRET)"
observability_hash_secret="$(ssm_get OBSERVABILITY_HASH_SECRET)"
metrics_secret="$(ssm_get METRICS_SECRET)"
postgres_password="$(ssm_get POSTGRES_PASSWORD)"
otp_flow_secret="$(ssm_get OTP_FLOW_SECRET)"
otp_challenge_secret="$(ssm_get OTP_CHALLENGE_SECRET)"
upload_signing_secret="$(ssm_get UPLOAD_SIGNING_SECRET)"
auth_vault_secret="$(ssm_get AUTH_VAULT_SECRET)"
firebase_project_id="$(ssm_get FIREBASE_PROJECT_ID)"
staging_allow_firebase_admin_stub="$(ssm_get STAGING_ALLOW_FIREBASE_ADMIN_STUB)"
firebase_service_account="$(ssm_get_optional FIREBASE_SERVICE_ACCOUNT)"
duo_enabled="$(ssm_get_optional DUO_ENABLED)"
duo_client_id="$(ssm_get_optional DUO_CLIENT_ID)"
duo_client_secret="$(ssm_get_optional DUO_CLIENT_SECRET)"
duo_api_host="$(ssm_get_optional DUO_API_HOST)"
duo_oidc_issuer="$(ssm_get_optional DUO_OIDC_ISSUER)"
duo_discovery_url="$(ssm_get_optional DUO_DISCOVERY_URL)"
duo_redirect_uri="$(ssm_get_optional DUO_REDIRECT_URI)"
duo_oidc_state_secret="$(ssm_get_optional DUO_OIDC_STATE_SECRET)"
duo_fail_closed="$(ssm_get_optional DUO_FAIL_CLOSED)"
cloudfront_origin_verify_secret="$(ssm_get_optional AURA_CLOUDFRONT_ORIGIN_VERIFY_SECRET)"
field_encryption_pqc_mode="$(ssm_get_optional FIELD_ENCRYPTION_PQC_MODE)"
field_encryption_pqc_kem_key_ref="$(ssm_get_optional FIELD_ENCRYPTION_PQC_KEM_KEY_REF)"
field_encryption_pqc_kem_previous_key_refs="$(ssm_get_optional FIELD_ENCRYPTION_PQC_KEM_PREVIOUS_KEY_REFS)"
field_encryption_enabled="$(ssm_get_optional FIELD_ENCRYPTION_ENABLED)"
field_encryption_kms_key_id="$(ssm_get_optional FIELD_ENCRYPTION_KMS_KEY_ID)"
security_event_ledger_pqc_mode="$(ssm_get_optional SECURITY_EVENT_LEDGER_PQC_MODE)"
security_event_ledger_pqc_signing_key_ref="$(ssm_get_optional SECURITY_EVENT_LEDGER_PQC_SIGNING_KEY_REF)"
security_event_ledger_pqc_previous_key_refs="$(ssm_get_optional SECURITY_EVENT_LEDGER_PQC_PREVIOUS_KEY_REFS)"
security_event_ledger_pqc_required_from_seq="$(ssm_get_optional SECURITY_EVENT_LEDGER_PQC_REQUIRED_FROM_SEQ)"
security_event_ledger_enabled="$(ssm_get_optional SECURITY_EVENT_LEDGER_ENABLED)"
security_event_ledger_secret="$(ssm_get_optional SECURITY_EVENT_LEDGER_SECRET)"
order_email_provider=null
otp_email_fail_closed=true
gmail_user=
gmail_app_password=
resend_api_key=
order_email_from_address=
if staging_admin_security_frontend_enabled; then
  order_email_provider="$(ssm_get ORDER_EMAIL_PROVIDER)"
  otp_email_fail_closed="$(ssm_get OTP_EMAIL_FAIL_CLOSED)"
  require_contract_value ORDER_EMAIL_PROVIDER "$order_email_provider" "$STAGING_EMAIL_PROVIDER"
  require_contract_value OTP_EMAIL_FAIL_CLOSED "$otp_email_fail_closed" true
  case "$order_email_provider" in
    gmail)
      gmail_user="$(ssm_get GMAIL_USER)"
      gmail_app_password="$(ssm_get GMAIL_APP_PASSWORD)"
      order_email_from_address="$(ssm_get ORDER_EMAIL_FROM_ADDRESS)"
      normalized_staging_gmail_password="$(printf '%s' "$STAGING_GMAIL_APP_PASSWORD" | tr -d '[:space:]')"
      require_contract_value GMAIL_USER "$gmail_user" "$STAGING_GMAIL_USER"
      require_contract_value GMAIL_APP_PASSWORD "$gmail_app_password" "$normalized_staging_gmail_password"
      require_contract_value ORDER_EMAIL_FROM_ADDRESS "$order_email_from_address" "$STAGING_GMAIL_USER"
      ;;
    resend)
      resend_api_key="$(ssm_get RESEND_API_KEY)"
      order_email_from_address="$(ssm_get ORDER_EMAIL_FROM_ADDRESS)"
      require_contract_value RESEND_API_KEY "$resend_api_key" "$STAGING_RESEND_API_KEY"
      require_contract_value ORDER_EMAIL_FROM_ADDRESS "$order_email_from_address" "$STAGING_EMAIL_FROM_ADDRESS"
      ;;
    *)
      die "Unsupported staging OTP email provider"
      ;;
  esac
fi
cors_origin="${STAGING_CORS_ORIGIN:-$staging_base_url}"

if staging_admin_security_requires_isolated_firebase; then
  require_contract_value FIREBASE_PROJECT_ID "$firebase_project_id" "$STAGING_FIREBASE_PROJECT_ID"
  require_contract_value STAGING_ALLOW_FIREBASE_ADMIN_STUB "$staging_allow_firebase_admin_stub" false
  [ -n "$firebase_service_account" ] || die "FIREBASE_SERVICE_ACCOUNT is required for backend and frontend staging qualification"
  FIREBASE_SERVICE_ACCOUNT_VALUE="$firebase_service_account" node - "$firebase_project_id" <<'NODE'
const projectId = process.argv[2];
let serviceAccount;
try {
  serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_VALUE);
} catch {
  console.error('[staging][error] FIREBASE_SERVICE_ACCOUNT in staging SSM must be valid JSON');
  process.exit(1);
}
if (
  serviceAccount?.type !== 'service_account'
  || serviceAccount?.project_id !== projectId
  || !String(serviceAccount?.private_key || '').includes('BEGIN PRIVATE KEY')
) {
  console.error('[staging][error] FIREBASE_SERVICE_ACCOUNT in staging SSM does not match the isolated staging project');
  process.exit(1);
}
NODE
else
  require_contract_value FIREBASE_PROJECT_ID "$firebase_project_id" aura-staging-smoke
  require_contract_value STAGING_ALLOW_FIREBASE_ADMIN_STUB "$staging_allow_firebase_admin_stub" true
fi

auth_device_challenge_mode=off
admin_require_passkey=false
if staging_admin_security_enabled; then
  admin_security_rollout_phase="$(ssm_get ADMIN_SECURITY_ROLLOUT_PHASE)"
  auth_device_challenge_mode="$(ssm_get AUTH_DEVICE_CHALLENGE_MODE)"
  auth_device_challenge_allow_vault_fallback="$(ssm_get AUTH_DEVICE_CHALLENGE_ALLOW_VAULT_FALLBACK)"
  auth_device_challenge_secret="$(ssm_get AUTH_DEVICE_CHALLENGE_SECRET)"
  auth_device_challenge_secret_version="$(ssm_get AUTH_DEVICE_CHALLENGE_SECRET_VERSION)"
  admin_require_2fa="$(ssm_get ADMIN_REQUIRE_2FA)"
  admin_require_passkey="$(ssm_get ADMIN_REQUIRE_PASSKEY)"
  admin_require_allowlist="$(ssm_get ADMIN_REQUIRE_ALLOWLIST)"
  admin_allowlist_emails="$(ssm_get ADMIN_ALLOWLIST_EMAILS)"
  auth_session_allow_memory_fallback="$(ssm_get AUTH_SESSION_ALLOW_MEMORY_FALLBACK)"
  mfa_enabled="$(ssm_get MFA_ENABLED)"
  mfa_passkey_enabled="$(ssm_get MFA_PASSKEY_ENABLED)"
  auth_webauthn_rp_id="$(ssm_get AUTH_WEBAUTHN_RP_ID)"
  auth_webauthn_origin="$(ssm_get AUTH_WEBAUTHN_ORIGIN)"
  auth_webauthn_user_verification="$(ssm_get AUTH_WEBAUTHN_USER_VERIFICATION)"
  admin_security_state_engine_v2="$(ssm_get ADMIN_SECURITY_STATE_ENGINE_V2)"
  admin_passkey_enrollment="$(ssm_get ADMIN_PASSKEY_ENROLLMENT)"
  admin_passkey_challenge="$(ssm_get ADMIN_PASSKEY_CHALLENGE)"
  admin_duo_provider="$(ssm_get ADMIN_DUO_PROVIDER)"
  admin_recovery_grants="$(ssm_get ADMIN_RECOVERY_GRANTS)"
  admin_assurance_enforcement="$(ssm_get ADMIN_ASSURANCE_ENFORCEMENT)"
  admin_action_bound_assurance="$(ssm_get ADMIN_ACTION_BOUND_ASSURANCE)"
  admin_legacy_factor_read="$(ssm_get ADMIN_LEGACY_FACTOR_READ)"
  admin_recovery_two_person_required="$(ssm_get ADMIN_RECOVERY_TWO_PERSON_REQUIRED)"
  admin_security_hash_secret="$(ssm_get ADMIN_SECURITY_HASH_SECRET)"
  admin_security_hash_previous_secrets="$(ssm_get_optional ADMIN_SECURITY_HASH_PREVIOUS_SECRETS)"
  admin_security_hash_profile="$(ssm_get ADMIN_SECURITY_HASH_PROFILE)"
  admin_security_hash_legacy_v1_read="$(ssm_get ADMIN_SECURITY_HASH_LEGACY_V1_READ)"

  expected_backend_enabled=false
  expected_duo_provider=false
  if staging_admin_security_backend_enabled; then
    expected_backend_enabled=true
    expected_duo_provider="$STAGING_ADMIN_DUO_PROVIDER"
  fi
  require_contract_value ADMIN_SECURITY_ROLLOUT_PHASE "$admin_security_rollout_phase" "$STAGING_ADMIN_SECURITY_PHASE"
  require_contract_value AUTH_DEVICE_CHALLENGE_MODE "$auth_device_challenge_mode" admin
  require_contract_value AUTH_DEVICE_CHALLENGE_ALLOW_VAULT_FALLBACK "$auth_device_challenge_allow_vault_fallback" false
  require_contract_value ADMIN_REQUIRE_2FA "$admin_require_2fa" true
  require_contract_value ADMIN_REQUIRE_PASSKEY "$admin_require_passkey" true
  require_contract_value ADMIN_REQUIRE_ALLOWLIST "$admin_require_allowlist" true
  require_contract_value ADMIN_ALLOWLIST_EMAILS "$admin_allowlist_emails" "$STAGING_ADMIN_ALLOWLIST_EMAILS"
  require_contract_value AUTH_SESSION_ALLOW_MEMORY_FALLBACK "$auth_session_allow_memory_fallback" false
  require_contract_value MFA_ENABLED "$mfa_enabled" true
  require_contract_value MFA_PASSKEY_ENABLED "$mfa_passkey_enabled" true
  require_contract_value AUTH_WEBAUTHN_RP_ID "$auth_webauthn_rp_id" "$STAGING_API_HOST"
  require_contract_value AUTH_WEBAUTHN_ORIGIN "$auth_webauthn_origin" "$(staging_admin_security_origin)"
  require_contract_value AUTH_WEBAUTHN_USER_VERIFICATION "$auth_webauthn_user_verification" required
  require_contract_value ADMIN_SECURITY_STATE_ENGINE_V2 "$admin_security_state_engine_v2" "$expected_backend_enabled"
  require_contract_value ADMIN_PASSKEY_ENROLLMENT "$admin_passkey_enrollment" "$expected_backend_enabled"
  require_contract_value ADMIN_PASSKEY_CHALLENGE "$admin_passkey_challenge" "$expected_backend_enabled"
  require_contract_value ADMIN_DUO_PROVIDER "$admin_duo_provider" "$expected_duo_provider"
  require_contract_value ADMIN_RECOVERY_GRANTS "$admin_recovery_grants" "$expected_backend_enabled"
  require_contract_value ADMIN_ASSURANCE_ENFORCEMENT "$admin_assurance_enforcement" "$expected_backend_enabled"
  require_contract_value ADMIN_ACTION_BOUND_ASSURANCE "$admin_action_bound_assurance" "$expected_backend_enabled"
  require_contract_value ADMIN_LEGACY_FACTOR_READ "$admin_legacy_factor_read" true
  require_contract_value ADMIN_RECOVERY_TWO_PERSON_REQUIRED "$admin_recovery_two_person_required" "$STAGING_ADMIN_RECOVERY_TWO_PERSON_REQUIRED"
  [ "${#admin_security_hash_secret}" -ge 32 ] || die "ADMIN_SECURITY_HASH_SECRET is not strong enough for staging qualification"
  require_contract_value ADMIN_SECURITY_HASH_PROFILE "$admin_security_hash_profile" v2
  require_contract_value ADMIN_SECURITY_HASH_LEGACY_V1_READ "$admin_security_hash_legacy_v1_read" true
  [ "${#auth_device_challenge_secret}" -ge 32 ] || die "AUTH_DEVICE_CHALLENGE_SECRET is not strong enough for staging qualification"
  [ -n "$auth_device_challenge_secret_version" ] || die "AUTH_DEVICE_CHALLENGE_SECRET_VERSION is required for staging qualification"
  if [ "$expected_duo_provider" = "true" ]; then
    require_contract_value DUO_ENABLED "$duo_enabled" true
    require_contract_value DUO_FAIL_CLOSED "$duo_fail_closed" true
    [ -n "$duo_client_id" ] || die "DUO_CLIENT_ID is required when the staging admin Duo provider is enabled"
    [ -n "$duo_client_secret" ] || die "DUO_CLIENT_SECRET is required when the staging admin Duo provider is enabled"
    [ -n "$duo_redirect_uri" ] || die "DUO_REDIRECT_URI is required when the staging admin Duo provider is enabled"
    if [ -n "$duo_oidc_issuer" ] || [ -n "$duo_discovery_url" ]; then
      [ -n "$duo_oidc_issuer" ] || die "DUO_OIDC_ISSUER is required for staging Duo OIDC qualification"
      [ -n "$duo_discovery_url" ] || die "DUO_DISCOVERY_URL is required for staging Duo OIDC qualification"
    else
      [ -n "$duo_api_host" ] || die "DUO_API_HOST is required for staging Duo Web SDK qualification"
    fi
  fi
fi

env_file="$STATE_DIR/.env.staging"
cat > "$env_file" <<ENV
APP_ENV=staging
NODE_ENV=production
AURA_APP_BUILD_SHA=$release_sha
FIREBASE_PROJECT_ID=$firebase_project_id
STAGING_ALLOW_FIREBASE_ADMIN_STUB=$staging_allow_firebase_admin_stub
PAYMENTS_ENABLED=false
PAYMENT_WEBHOOKS_ENABLED=false
PAYMENT_CHALLENGE_ENABLED=false
OTP_SMS_ENABLED=false
ORDER_EMAILS_ENABLED=false
REDIS_ENABLED=true
DISTRIBUTED_SECURITY_CONTROLS_ENABLED=false
AUTH_DEVICE_CHALLENGE_MODE=$auth_device_challenge_mode
ADMIN_REQUIRE_PASSKEY=$admin_require_passkey
PORT=$STAGING_BACKEND_PORT
BACKEND_PORT=$STAGING_BACKEND_PORT
STAGING_SSM_PREFIX=$STAGING_SSM_PREFIX
AWS_PARAMETER_STORE_PATH_PREFIX=$STAGING_SSM_PREFIX
AWS_REGION=$AWS_REGION
S3_BUCKET=$bucket
AWS_S3_BUCKET=$bucket
UPLOAD_STORAGE_DRIVER=s3
AWS_S3_AVATAR_BUCKET=$bucket
AWS_S3_AVATAR_PREFIX=avatar-media
AWS_S3_REVIEW_BUCKET=$bucket
AWS_S3_REVIEW_PREFIX=review-media
DATABASE_URL=$database_url
MONGO_URI=$mongo_uri
MONGO_REQUIRE_TLS=false
MONGO_REQUIRE_REPLICA_SET=true
REDIS_URL=redis://redis:6379
POSTGRES_PASSWORD=$postgres_password
JWT_SECRET=$jwt_secret
SESSION_SECRET=$session_secret
SESSION_HASH_SECRET=$session_hash_secret
ACCOUNT_CURSOR_SIGNING_SECRET=$account_cursor_signing_secret
OBSERVABILITY_HASH_SECRET=$observability_hash_secret
METRICS_SECRET=$metrics_secret
OTP_FLOW_SECRET=$otp_flow_secret
OTP_CHALLENGE_SECRET=$otp_challenge_secret
UPLOAD_SIGNING_SECRET=$upload_signing_secret
AUTH_VAULT_SECRET=$auth_vault_secret
AUTH_VAULT_SECRET_VERSION=staging-v1
CORS_ORIGIN=$cors_origin
STAGING_BASE_URL=$staging_base_url
STAGING_API_BASE_URL=$staging_api_url
STAGING_HEALTH_URL=$staging_health_url
UPLOAD_MALWARE_SCAN_ENABLED=false
UPLOAD_MALWARE_SCAN_FAIL_CLOSED=true
CLAMAV_ENABLED=false
YARA_ENABLED=false
STAGING_BACKEND_PORT=$STAGING_BACKEND_PORT
STAGING_BACKEND_IMAGE=$backend_image
ENV
if staging_admin_security_requires_isolated_firebase; then
  append_env_if_set FIREBASE_SERVICE_ACCOUNT "$firebase_service_account"
fi
# PQC modes default to fail-closed require in the service. Forward explicitly
# provisioned SSM values; an enabled surface without a key reference refuses to
# boot rather than silently downgrading to classical crypto.
append_env_if_set FIELD_ENCRYPTION_PQC_MODE "$field_encryption_pqc_mode"
append_env_if_set FIELD_ENCRYPTION_PQC_KEM_KEY_REF "$field_encryption_pqc_kem_key_ref"
append_env_if_set FIELD_ENCRYPTION_PQC_KEM_PREVIOUS_KEY_REFS "$field_encryption_pqc_kem_previous_key_refs"
append_env_if_set FIELD_ENCRYPTION_ENABLED "$field_encryption_enabled"
append_env_if_set FIELD_ENCRYPTION_KMS_KEY_ID "$field_encryption_kms_key_id"
append_env_if_set SECURITY_EVENT_LEDGER_PQC_MODE "$security_event_ledger_pqc_mode"
append_env_if_set SECURITY_EVENT_LEDGER_PQC_SIGNING_KEY_REF "$security_event_ledger_pqc_signing_key_ref"
append_env_if_set SECURITY_EVENT_LEDGER_PQC_PREVIOUS_KEY_REFS "$security_event_ledger_pqc_previous_key_refs"
append_env_if_set SECURITY_EVENT_LEDGER_PQC_REQUIRED_FROM_SEQ "$security_event_ledger_pqc_required_from_seq"
append_env_if_set SECURITY_EVENT_LEDGER_ENABLED "$security_event_ledger_enabled"
append_env_if_set SECURITY_EVENT_LEDGER_SECRET "$security_event_ledger_secret"
append_env_if_set DUO_ENABLED "$duo_enabled"
append_env_if_set DUO_CLIENT_ID "$duo_client_id"
append_env_if_set DUO_CLIENT_SECRET "$duo_client_secret"
append_env_if_set DUO_API_HOST "$duo_api_host"
append_env_if_set DUO_OIDC_ISSUER "$duo_oidc_issuer"
append_env_if_set DUO_DISCOVERY_URL "$duo_discovery_url"
append_env_if_set DUO_REDIRECT_URI "$duo_redirect_uri"
append_env_if_set DUO_OIDC_STATE_SECRET "$duo_oidc_state_secret"
append_env_if_set DUO_FAIL_CLOSED "$duo_fail_closed"
append_env_if_set AURA_CLOUDFRONT_ORIGIN_VERIFY_SECRET "$cloudfront_origin_verify_secret"
append_env_if_set ORDER_EMAIL_PROVIDER "$order_email_provider"
append_env_if_set OTP_EMAIL_FAIL_CLOSED "$otp_email_fail_closed"
append_env_if_set GMAIL_USER "$gmail_user"
append_env_if_set GMAIL_APP_PASSWORD "$gmail_app_password"
append_env_if_set RESEND_API_KEY "$resend_api_key"
append_env_if_set ORDER_EMAIL_FROM_ADDRESS "$order_email_from_address"
if staging_admin_security_enabled; then
  append_env_if_set ADMIN_SECURITY_ROLLOUT_PHASE "$admin_security_rollout_phase"
  append_env_if_set AUTH_DEVICE_CHALLENGE_ALLOW_VAULT_FALLBACK "$auth_device_challenge_allow_vault_fallback"
  append_env_if_set AUTH_DEVICE_CHALLENGE_SECRET "$auth_device_challenge_secret"
  append_env_if_set AUTH_DEVICE_CHALLENGE_SECRET_VERSION "$auth_device_challenge_secret_version"
  append_env_if_set ADMIN_REQUIRE_2FA "$admin_require_2fa"
  append_env_if_set ADMIN_REQUIRE_ALLOWLIST "$admin_require_allowlist"
  append_env_if_set ADMIN_ALLOWLIST_EMAILS "$admin_allowlist_emails"
  append_env_if_set AUTH_SESSION_ALLOW_MEMORY_FALLBACK "$auth_session_allow_memory_fallback"
  append_env_if_set MFA_ENABLED "$mfa_enabled"
  append_env_if_set MFA_PASSKEY_ENABLED "$mfa_passkey_enabled"
  append_env_if_set AUTH_WEBAUTHN_RP_ID "$auth_webauthn_rp_id"
  append_env_if_set AUTH_WEBAUTHN_ORIGIN "$auth_webauthn_origin"
  append_env_if_set AUTH_WEBAUTHN_USER_VERIFICATION "$auth_webauthn_user_verification"
  append_env_if_set ADMIN_SECURITY_STATE_ENGINE_V2 "$admin_security_state_engine_v2"
  append_env_if_set ADMIN_PASSKEY_ENROLLMENT "$admin_passkey_enrollment"
  append_env_if_set ADMIN_PASSKEY_CHALLENGE "$admin_passkey_challenge"
  append_env_if_set ADMIN_DUO_PROVIDER "$admin_duo_provider"
  append_env_if_set ADMIN_RECOVERY_GRANTS "$admin_recovery_grants"
  append_env_if_set ADMIN_ASSURANCE_ENFORCEMENT "$admin_assurance_enforcement"
  append_env_if_set ADMIN_ACTION_BOUND_ASSURANCE "$admin_action_bound_assurance"
  append_env_if_set ADMIN_LEGACY_FACTOR_READ "$admin_legacy_factor_read"
  append_env_if_set ADMIN_RECOVERY_TWO_PERSON_REQUIRED "$admin_recovery_two_person_required"
  append_env_if_set ADMIN_SECURITY_HASH_SECRET "$admin_security_hash_secret"
  append_env_if_set ADMIN_SECURITY_HASH_PREVIOUS_SECRETS "$admin_security_hash_previous_secrets"
  append_env_if_set ADMIN_SECURITY_HASH_PROFILE "$admin_security_hash_profile"
  append_env_if_set ADMIN_SECURITY_HASH_LEGACY_V1_READ "$admin_security_hash_legacy_v1_read"
fi
chmod 600 "$env_file"

release_tar="$STATE_DIR/release.tar.gz"
backend_image_tar="$STATE_DIR/backend-image.tar.gz"
tar \
  --exclude='server/.assistant' \
  --exclude='server/.codex-runtime' \
  --exclude='server/.env' \
  --exclude='server/.env.*' \
  --exclude='server/.mongodb-binaries' \
  --exclude='server/.vercel' \
  --exclude='server/coverage' \
  --exclude='server/data/catalog_1m.jsonl' \
  --exclude='server/dev-server.log' \
  --exclude='server/evals' \
  --exclude='server/node_modules' \
  --exclude='server/tests' \
  --exclude='server/uploads' \
  --exclude='server/*.log' \
  --exclude='server/*.err.log' \
  --exclude='server/*.out.log' \
  -czf "$release_tar" \
  -C "$REPO_ROOT" \
  server \
  shared \
  infra/staging

if [ "$build_backend_locally" = "true" ]; then
  log "Building staging backend Docker image locally as $backend_image"
  docker build -f "$(node_path "$REPO_ROOT/server/Dockerfile")" -t "$backend_image" "$(node_path "$REPO_ROOT")"
  log "Saving staging backend Docker image artifact"
  docker save "$backend_image" | gzip -c > "$backend_image_tar"
fi

nginx_rendered="$STATE_DIR/nginx.conf"
server_name="$(nginx_staging_server_name "$staging_api_url")"
client_max_body_size="${STAGING_CLIENT_MAX_BODY_SIZE:-25m}"
sed \
  -e "s#__STAGING_BACKEND_PORT__#$STAGING_BACKEND_PORT#g" \
  -e "s#__SERVER_NAME__#$server_name#g" \
  -e "s#__CLIENT_MAX_BODY_SIZE__#$client_max_body_size#g" \
  "$REPO_ROOT/infra/staging/nginx.conf.template" > "$nginx_rendered"

aws_cli s3 cp "$(node_path "$release_tar")" "s3://$bucket/bootstrap/current/release.tar.gz" --region "$AWS_REGION" >/dev/null
aws_cli s3 cp "$(node_path "$env_file")" "s3://$bucket/bootstrap/current/aura-staging.env" --region "$AWS_REGION" >/dev/null
aws_cli s3 cp "$(node_path "$nginx_rendered")" "s3://$bucket/bootstrap/current/aura-staging-nginx.conf" --region "$AWS_REGION" >/dev/null
if [ -f "$backend_image_tar" ]; then
  aws_cli s3 cp "$(node_path "$backend_image_tar")" "s3://$bucket/bootstrap/current/backend-image.tar.gz" --region "$AWS_REGION" >/dev/null
fi
log "Uploaded staging bootstrap artifacts to s3://$bucket/bootstrap/current"

wait_for_ssh aura-staging

scp -F "$STATE_DIR/ssh_config" "$release_tar" aura-staging:/tmp/aura-staging-release.tar.gz >/dev/null
scp -F "$STATE_DIR/ssh_config" "$env_file" aura-staging:/tmp/aura-staging.env >/dev/null
scp -F "$STATE_DIR/ssh_config" "$nginx_rendered" aura-staging:/tmp/aura-staging-nginx.conf >/dev/null
if [ -f "$backend_image_tar" ]; then
  scp -F "$STATE_DIR/ssh_config" "$backend_image_tar" aura-staging:/tmp/aura-staging-backend-image.tar.gz >/dev/null
fi

remote_env="STAGING_BACKEND_IMAGE='$backend_image' STAGING_BACKEND_PORT='$STAGING_BACKEND_PORT' STAGING_SWAP_GB='$STAGING_SWAP_GB' ENABLE_CERTBOT='$ENABLE_CERTBOT' STAGING_API_HOST='${STAGING_API_HOST:-}' STAGING_ADMIN_EMAIL='${STAGING_ADMIN_EMAIL:-}'"

ssh -F "$STATE_DIR/ssh_config" aura-staging "$remote_env bash -s" <<'REMOTE'
set -euo pipefail
install_runtime() {
  buildx_is_new_enough() {
    local version major minor
    version="$(docker buildx version 2>/dev/null | awk '{print $2}' | sed 's/^v//')"
    major="${version%%.*}"
    minor="${version#*.}"
    minor="${minor%%.*}"
    [ -n "$major" ] && [ -n "$minor" ] || return 1
    [ "$major" -gt 0 ] || [ "$minor" -ge 17 ]
  }

  install_buildx() {
    local arch buildx_arch
    arch="$(uname -m)"
    case "$arch" in
      x86_64) buildx_arch="amd64" ;;
      aarch64|arm64) buildx_arch="arm64" ;;
      *) echo "Unsupported architecture for Docker Buildx: $arch" >&2; exit 1 ;;
    esac
    sudo mkdir -p /usr/local/lib/docker/cli-plugins
    curl -fsSL "https://github.com/docker/buildx/releases/download/v0.17.1/buildx-v0.17.1.linux-$buildx_arch" -o /tmp/docker-buildx
    sudo mv /tmp/docker-buildx /usr/local/lib/docker/cli-plugins/docker-buildx
    sudo chmod +x /usr/local/lib/docker/cli-plugins/docker-buildx
  }

  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1 && command -v nginx >/dev/null 2>&1; then
    buildx_is_new_enough || install_buildx
    return 0
  fi

  if command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update -y
    sudo apt-get install -y ca-certificates curl gnupg jq nginx awscli openssl
    sudo install -m 0755 -d /etc/apt/keyrings
    if [ ! -f /etc/apt/keyrings/docker.gpg ]; then
      curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
      sudo chmod a+r /etc/apt/keyrings/docker.gpg
    fi
    . /etc/os-release
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
    sudo apt-get update -y
    sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  elif command -v dnf >/dev/null 2>&1; then
    sudo dnf install -y docker nginx jq awscli openssl amazon-ssm-agent
    if ! docker compose version >/dev/null 2>&1; then
      sudo mkdir -p /usr/local/lib/docker/cli-plugins
      curl -fsSL "https://github.com/docker/compose/releases/latest/download/docker-compose-linux-$(uname -m)" -o /tmp/docker-compose
      sudo mv /tmp/docker-compose /usr/local/lib/docker/cli-plugins/docker-compose
      sudo chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
    fi
  elif command -v yum >/dev/null 2>&1; then
    sudo yum install -y docker nginx curl jq awscli openssl
  else
    echo "Unsupported staging image: no apt, dnf, or yum found" >&2
    exit 1
  fi

  sudo systemctl enable --now docker
  sudo systemctl enable --now nginx
  sudo systemctl enable --now amazon-ssm-agent 2>/dev/null || true
  buildx_is_new_enough || install_buildx
}

configure_swap() {
  local expected_bytes minimum_bytes actual_bytes file_bytes
  expected_bytes="$((STAGING_SWAP_GB * 1024 * 1024 * 1024))"
  minimum_bytes="$((expected_bytes - 1024 * 1024))"
  actual_bytes="$(sudo swapon --show=SIZE --bytes --noheadings | awk '{ total += $1 } END { print total + 0 }')"
  if (( actual_bytes >= minimum_bytes )); then
    echo "STAGING_SWAP_READY bytes=$actual_bytes"
    return 0
  fi
  if sudo swapon --show=NAME --noheadings | grep -qx '/swapfile'; then
    echo "Active staging swap is smaller than the required ${STAGING_SWAP_GB} GiB." >&2
    return 1
  fi
  file_bytes=0
  if [ -f /swapfile ]; then
    file_bytes="$(sudo stat -c '%s' /swapfile)"
  fi
  if (( file_bytes < expected_bytes )); then
    sudo rm -f /swapfile
    sudo fallocate -l "${STAGING_SWAP_GB}G" /swapfile \
      || sudo dd if=/dev/zero of=/swapfile bs=1M count="$((STAGING_SWAP_GB * 1024))" status=none
  fi
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null
  sudo swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab \
    || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
  actual_bytes="$(sudo swapon --show=SIZE --bytes --noheadings | awk '{ total += $1 } END { print total + 0 }')"
  (( actual_bytes >= minimum_bytes )) || {
    echo "Staging swap did not reach the required ${STAGING_SWAP_GB} GiB." >&2
    return 1
  }
  echo "STAGING_SWAP_READY bytes=$actual_bytes"
}

install_runtime
configure_swap
if ! id aura >/dev/null 2>&1; then
  sudo useradd --system --create-home --shell /bin/bash aura
fi
sudo usermod -aG docker aura || true
sudo mkdir -p /opt/aura-staging/src /opt/aura-staging/logs
echo "[staging] Replacing staged release source."
sudo timeout 120s rm -rf /opt/aura-staging/src
sudo mkdir -p /opt/aura-staging/src
sudo timeout 120s tar -xzf /tmp/aura-staging-release.tar.gz -C /opt/aura-staging/src
sudo cp /tmp/aura-staging.env /opt/aura-staging/src/infra/staging/.env.staging
sudo cp /tmp/aura-staging.env /opt/aura-staging/src/infra/staging/.env
sudo chmod 600 /opt/aura-staging/src/infra/staging/.env.staging
sudo chmod 600 /opt/aura-staging/src/infra/staging/.env
sudo timeout 120s chown -R aura:aura /opt/aura-staging
cd /opt/aura-staging/src/infra/staging

existing_backend_container_id="$(sudo timeout 60s docker compose ps -a -q backend || true)"
if [ -n "$existing_backend_container_id" ]; then
  echo "[staging] Quiescing the existing backend before image maintenance."
  sudo timeout 60s docker stop --time 20 "$existing_backend_container_id" >/dev/null \
    || sudo timeout 20s docker kill "$existing_backend_container_id" >/dev/null
fi

existing_scanner_container_id="$(sudo timeout 60s docker compose --profile malware-scan ps -a -q scanner || true)"
if [ -n "$existing_scanner_container_id" ]; then
  echo "[staging] Removing the intentionally disabled malware scanner."
  sudo timeout 60s docker stop --time 20 "$existing_scanner_container_id" >/dev/null \
    || sudo timeout 20s docker kill "$existing_scanner_container_id" >/dev/null
  sudo timeout 60s docker rm --force "$existing_scanner_container_id" >/dev/null
fi
echo "STAGING_SCANNER_DISABLED_FAIL_CLOSED"

backend_image_loaded=false
if [ -f /tmp/aura-staging-backend-image.tar.gz ]; then
  # Preserve every image referenced by a running container while reclaiming
  # stale deploy layers on the deliberately small staging host.
  echo "[staging] Reclaiming stale Docker artifacts."
  sudo timeout 60s docker container prune --force >/dev/null
  sudo timeout 180s docker image prune --all --force >/dev/null
  sudo timeout 180s docker builder prune --all --force >/dev/null
  echo "[staging] Loading the backend image."
  gzip -dc /tmp/aura-staging-backend-image.tar.gz | sudo timeout 1800s docker load
  sudo rm -f /tmp/aura-staging-backend-image.tar.gz
  backend_image_loaded=true
fi
if [ "$backend_image_loaded" = "true" ]; then
  sudo timeout 300s docker compose pull postgres mongo redis || true
elif [ -n "$STAGING_BACKEND_IMAGE" ]; then
  sudo timeout 300s docker compose pull backend postgres mongo redis
else
  sudo timeout 900s docker compose build backend
fi

echo "[staging] Starting data services with the malware scanner disabled."
sudo timeout 300s docker compose up -d --no-build postgres mongo redis

echo "[staging] Starting backend in fail-closed malware-scan mode."
if [ "$backend_image_loaded" = "true" ] || [ -n "$STAGING_BACKEND_IMAGE" ]; then
  sudo timeout 300s docker compose up -d --no-build backend
else
  sudo timeout 300s docker compose up -d backend
fi

sudo docker compose ps
for attempt in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:${STAGING_BACKEND_PORT}/health" >/tmp/aura-staging-local-health.json 2>/dev/null; then
    break
  fi
  if [ "$attempt" -eq 30 ]; then
    sudo docker compose logs --tail=160 backend >&2 || true
    exit 1
  fi
  sleep 5
done
sudo cp /tmp/aura-staging-nginx.conf /etc/nginx/conf.d/aura-staging.conf
sudo nginx -t
sudo systemctl reload nginx
if [ "$ENABLE_CERTBOT" = "true" ]; then
  [ -n "$STAGING_API_HOST" ] || { echo "STAGING_API_HOST is required for Certbot" >&2; exit 1; }
  [ -n "$STAGING_ADMIN_EMAIL" ] || { echo "STAGING_ADMIN_EMAIL is required for Certbot" >&2; exit 1; }
  sudo certbot --nginx -d "$STAGING_API_HOST" --non-interactive --agree-tos -m "$STAGING_ADMIN_EMAIL"
fi
REMOTE

state_set last_deployed_sha "$release_sha"
log "Compose deployment completed for immutable source commit $release_sha without printing secret values"
