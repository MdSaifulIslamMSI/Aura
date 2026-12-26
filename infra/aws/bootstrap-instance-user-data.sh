#!/usr/bin/env bash
set -euo pipefail

dnf update -y
dnf install -y docker jq awscli git tar gzip util-linux

# Cap container json-file logs before docker starts: a chatty container on the
# 20GB root volume would otherwise fill the disk (compose files also pin
# per-service logging as a second guard).
cat > /etc/docker/daemon.json <<'EOF'
{
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "5" }
}
EOF

mkdir -p /usr/local/lib/docker/cli-plugins
compose_arch="x86_64"
if [[ "$(uname -m)" == "aarch64" ]]; then
  compose_arch="aarch64"
fi
curl -SL "https://github.com/docker/compose/releases/latest/download/docker-compose-linux-${compose_arch}" -o /usr/local/lib/docker/cli-plugins/docker-compose
chmod +x /usr/local/lib/docker/cli-plugins/docker-compose

systemctl enable --now docker
usermod -aG docker ec2-user || true

if ! swapon --show | grep -q '/swapfile'; then
  if ! fallocate -l 2G /swapfile 2>/dev/null; then
    dd if=/dev/zero of=/swapfile bs=1M count=2048
  fi
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  if ! grep -q '^/swapfile ' /etc/fstab; then
    echo '/swapfile none swap sw 0 0' >> /etc/fstab
  fi
fi

mkdir -p /opt/aura/current /opt/aura/releases /opt/aura/shared

cat > /opt/aura/shared/base.env <<'EOF'
NODE_ENV=production
PORT=5000
WORKER_HEALTH_PORT=8080
SPLIT_RUNTIME_ENABLED=true
REDIS_ENABLED=true
REDIS_REQUIRED=true
REDIS_URL=redis://redis:6379
UPLOAD_STORAGE_DRIVER=s3
AWS_REGION=ap-south-1
AWS_PARAMETER_STORE_ENABLED=true
AWS_PARAMETER_STORE_PATH_PREFIX=/aura/prod
AWS_S3_REVIEW_BUCKET=replace-with-your-media-bucket
AWS_S3_REVIEW_PREFIX=review-media
# Strict CORS contract: the backend no longer carries a hardcoded hosted-origin
# fallback (see server/config/corsFlags.js), so every production storefront lane
# must be listed here. Keep in sync when adding a new multihost lane.
CORS_ORIGIN=https://aurapilot.vercel.app,https://aurapilot.netlify.app,https://dip82eloip5zb.cloudfront.net,https://aura-storefront.onrender.com,https://aurapilot.aws.app,https://aura-storefront.pages.dev,https://mdsaifulislammsi.github.io,https://aura-mdsaifulislammsiss-projects.vercel.app
APP_PUBLIC_URL=https://dip82eloip5zb.cloudfront.net
AURA_BACKEND_PUBLIC_HOST=api.aurapilot.example.com
AUTH_SESSION_COOKIE_SECURE=true
# SameSite=None is granted per-request by the cross-site cookie allowlist
# (AUTH_CROSS_SITE_COOKIE_ORIGINS), not by a blanket default: an unlisted
# origin must never be able to mint a None session. Keep this at lax.
AUTH_SESSION_SAME_SITE=lax
# Hosts allowed to receive SameSite=None session cookies. Must mirror the
# cross-site frontends in CORS_ORIGIN; an origin not listed here gets lax.
AUTH_CROSS_SITE_COOKIE_ORIGINS=aurapilot.vercel.app,aurapilot.netlify.app,aura-storefront.onrender.com,aurapilot.aws.app,aura-storefront.pages.dev,mdsaifulislammsi.github.io,aura-mdsaifulislammsiss-projects.vercel.app
AUTH_SESSION_ALLOW_MEMORY_FALLBACK=false
AUTH_DEVICE_CHALLENGE_ALLOW_VAULT_FALLBACK=true
AUTH_WEBAUTHN_RP_ID=dip82eloip5zb.cloudfront.net
AUTH_WEBAUTHN_ORIGIN=https://dip82eloip5zb.cloudfront.net
# Existing passkeys were enrolled on the legacy storefront origin. Keep that
# exact origin verifiable during the continuity window; new passkeys enroll
# only on the canonical CloudFront origin.
AUTH_WEBAUTHN_LEGACY_ORIGINS=https://aurapilot.vercel.app
AUTH_WEBAUTHN_USER_VERIFICATION=required
MFA_ENABLED=true
MFA_PASSKEY_ENABLED=true
MFA_TOTP_ENABLED=true
# The production environment contract refuses to boot unless admin MFA is
# required and the brute-force lockout is armed, for EVERY auth provider.
MFA_REQUIRED_FOR_ADMINS=true
AUTH_LOCKOUT_MODE=enforce
AURA_DESKTOP_OWNER_ACCESS_ENABLED=false
AUTH_RISK_IP_DENYLIST=
AUTH_RISK_IP_WATCHLIST=
PAYMENTS_ENABLED=false
PAYMENT_WEBHOOKS_ENABLED=false
PAYMENT_SAVED_METHODS_ENABLED=false
PAYMENT_REFUNDS_ENABLED=false
PAYMENT_DYNAMIC_ROUTING_ENABLED=false
PAYMENT_CHALLENGE_ENABLED=false
OTP_SMS_ENABLED=false
OTP_WHATSAPP_ENABLED=false
ORDER_EMAILS_ENABLED=false
ORDER_EMAIL_PROVIDER=disabled
COMPOSE_PROFILES=
AI_MODEL_PROVIDER=disabled
AI_MODEL_PROVIDER_FALLBACKS=
ASSISTANT_COMMERCE_REQUIRE_HOSTED_GEMMA=false
ASSISTANT_COMMERCE_MODEL_SUMMARY_ENABLED=false
OLLAMA_BASE_URL=http://ollama:11434
OLLAMA_CHAT_MODEL=llama3.2:1b
OLLAMA_CHAT_MODEL_FALLBACKS=
OLLAMA_EMBED_MODEL=all-minilm
OLLAMA_TIMEOUT_MS=180000
OLLAMA_KEEP_ALIVE=15m
OLLAMA_CONTEXT_LENGTH=1024
OLLAMA_NUM_PARALLEL=1
OLLAMA_MAX_LOADED_MODELS=2
OLLAMA_KV_CACHE_TYPE=q8_0
OLLAMA_NO_CLOUD=1
EOF

metadata_token="$(curl -fsS -X PUT http://169.254.169.254/latest/api/token -H 'X-aws-ec2-metadata-token-ttl-seconds: 21600' || true)"
instance_public_ipv4=""
if [[ -n "${metadata_token}" ]]; then
  instance_public_ipv4="$(curl -fsS -H "X-aws-ec2-metadata-token: ${metadata_token}" http://169.254.169.254/latest/meta-data/public-ipv4 || true)"
fi

if [[ -n "${instance_public_ipv4}" ]]; then
  sed -i "s/^AURA_BACKEND_PUBLIC_HOST=.*/AURA_BACKEND_PUBLIC_HOST=${instance_public_ipv4}.sslip.io/" /opt/aura/shared/base.env
else
  echo "# AURA_BACKEND_PUBLIC_HOST remains the checked-in placeholder until DNS is assigned." >> /opt/aura/shared/base.env
fi

echo "# Deterministic commerce assistant mode is the production default; no model provider or Compose model profile is enabled." >> /opt/aura/shared/base.env
echo "# Re-enabling a model requires an explicit reviewed release contract change." >> /opt/aura/shared/base.env

touch /opt/aura/shared/runtime-secrets.env
touch /opt/aura/shared/release.env
chmod 600 /opt/aura/shared/base.env /opt/aura/shared/runtime-secrets.env /opt/aura/shared/release.env
