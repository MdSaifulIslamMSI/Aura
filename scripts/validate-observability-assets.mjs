import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

const paths = {
  dashboard: 'infra/observability/grafana/dashboards/login-security-observability.json',
  accountDashboard: 'infra/observability/grafana/dashboards/account-center-observability.json',
  dashboardProvisioning: 'infra/observability/grafana/provisioning/dashboards/aura-login-security.yml',
  datasourceProvisioning: 'infra/observability/grafana/provisioning/datasources/prometheus.yml',
  alerts: 'infra/observability/prometheus/alerts/login-security.yml',
  accountAlerts: 'infra/observability/prometheus/alerts/account-center.yml',
  prometheusLocal: 'infra/observability/prometheus/prometheus.local.yml',
  prometheusEc2: 'infra/observability/prometheus/prometheus.ec2.yml',
  alertmanagerTemplate: 'infra/observability/alertmanager/alertmanager.template.yml',
  composeLocal: 'infra/observability/docker-compose.local.yml',
  composeEc2: 'infra/observability/docker-compose.ec2.yml',
  activateObservability: 'scripts/production/activate-observability.sh',
  devopsPrometheus: 'observability/prometheus/prometheus.yml',
  devopsPrometheusRules: 'observability/prometheus/rules.yml',
  devopsGrafanaDashboard: 'observability/grafana/dashboards/aura-api-starter.json',
  devopsGrafanaDatasources: 'observability/grafana/provisioning/datasources/datasources.yaml',
  devopsLoki: 'observability/loki/loki.yaml',
  devopsOtel: 'observability/otel/collector.yaml',
  devopsReadme: 'observability/README.md',
};

const read = (relativePath) => {
  const absolutePath = join(repoRoot, relativePath);
  if (!existsSync(absolutePath)) {
    throw new Error(`Missing observability asset: ${relativePath}`);
  }
  return readFileSync(absolutePath, 'utf8');
};

const requireText = (name, text, patterns) => {
  for (const pattern of patterns) {
    if (!pattern.test(text)) {
      throw new Error(`${name} is missing expected pattern: ${pattern}`);
    }
  }
};

const dashboardText = read(paths.dashboard);
const dashboard = JSON.parse(dashboardText);

if (dashboard.uid !== 'aura-login-security') {
  throw new Error('Dashboard uid must be aura-login-security');
}

if (!Array.isArray(dashboard.panels) || dashboard.panels.length < 6) {
  throw new Error('Dashboard must contain at least 6 panels');
}

requireText('dashboard', dashboardText, [
  /aura_auth_security_events_total/,
  /aura_upload_security_events_total/,
  /login_failure/,
  /otp_verify/,
  /csrf_rejected/,
  /admin_access_blocked/,
  /recovery_code/,
  /Trusted Device Verification Success Ratio/,
  /Trusted Device Lifecycle And V2 Drift/,
  /audience/,
  /method/,
  /Upload Security Blocks/,
  /Upload Malware And Scan Failures/,
]);

const accountDashboardText = read(paths.accountDashboard);
const accountDashboard = JSON.parse(accountDashboardText);
if (accountDashboard.uid !== 'aura-account-center') {
  throw new Error('Account Center dashboard uid must be aura-account-center');
}
if (!Array.isArray(accountDashboard.panels) || accountDashboard.panels.length < 10) {
  throw new Error('Account Center dashboard must contain at least 10 panels');
}
requireText('Account Center dashboard', accountDashboardText, [
  /aura_account_operations_total/,
  /aura_account_operation_duration_seconds/,
  /aura_account_privacy_job_transitions_total/,
  /aura_account_product_events_total/,
  /aura_client_diagnostics_total/,
  /aura_account_web_vital_lcp_seconds/,
  /aura_account_web_vital_inp_seconds/,
  /aura_account_web_vital_cls_ratio/,
  /aura_account_migration_pending_documents/,
  /http_request_duration_seconds/,
]);

const alertText = read(paths.alerts);
requireText('Prometheus login security alerts', alertText, [
  /groups:/,
  /aura_auth_security_events_total/,
  /aura_upload_security_events_total/,
  /AuraAuthLoginFailureSpike/,
  /AuraAuthOtpVerifyFailureSpike/,
  /AuraAuthRecoveryCodeAbuse/,
  /AuraAuthAdminAccessBlocked/,
  /AuraAuthCsrfRejectionBurst/,
  /AuraAuthTrustedDeviceVerifyFailureSpike/,
  /AuraAuthAdminTrustedDeviceVerifyFailure/,
  /AuraAuthPublicTrustedDeviceFailureRatio/,
  /AuraAuthTrustedDeviceRevocationFailure/,
  /AuraAuthTrustedDeviceV2ShadowMismatch/,
  /AuraAuthTrustedDeviceV2WriteFailure/,
  /AuraAuthStepUpPressure/,
  /AuraUploadMalwareBlocked/,
  /AuraUploadScanUnavailable/,
  /AuraUploadMimeMismatchBurst/,
]);

requireText('Prometheus Account Center alerts', read(paths.accountAlerts), [
  /AuraAccountOperationFailureBurst/,
  /AuraAccountSessionRevocationFailure/,
  /AuraAccountPrivacyJobFailure/,
  /AuraAccountClientErrorBurst/,
  /AuraAccountLcpP75BudgetExceeded/,
  /AuraAccountInpP75BudgetExceeded/,
  /AuraAccountClsP75BudgetExceeded/,
  /AuraAccountMigrationFailure/,
]);

requireText('local Prometheus config', read(paths.prometheusLocal), [
  /rule_files:/,
  /\/etc\/prometheus\/alerts\/\*\.yml/,
  /backend:5000/,
]);

requireText('EC2 Prometheus config', read(paths.prometheusEc2), [
  /http_headers:/,
  /x-metrics-key:/,
  /files:/,
  /\/run\/secrets\/aura_metrics_secret/,
  /x-aura-origin-verify:/,
  /\/run\/secrets\/aura_trusted_edge_secret/,
  /api:5000/,
]);

requireText('Alertmanager config template', read(paths.alertmanagerTemplate), [
  /http_config:/,
  /authorization:/,
  /__ALERTMANAGER_STATUS_WEBHOOK_TOKEN__/,
  /http_headers:/,
  /x-aura-origin-verify:/,
  /\/run\/secrets\/aura_trusted_edge_secret/,
]);

requireText('Grafana datasource provisioning', read(paths.datasourceProvisioning), [
  /uid:\s*prometheus/,
  /url:\s*http:\/\/prometheus:9090/,
]);

requireText('Grafana dashboard provisioning', read(paths.dashboardProvisioning), [
  /Aura Login Security/,
  /\/var\/lib\/grafana\/dashboards/,
]);

requireText('local observability compose', read(paths.composeLocal), [
  /prometheus:/,
  /grafana:/,
  /9090:9090/,
  /3001:3000/,
]);

const composeEc2Text = read(paths.composeEc2);
requireText('EC2 observability compose', composeEc2Text, [
  /127\.0\.0\.1:9090:9090/,
  /127\.0\.0\.1:3001:3000/,
  /GRAFANA_ADMIN_PASSWORD/,
  /\/opt\/aura\/shared\/metrics-secret/,
  /prom\/alertmanager:v0\.28\.0@sha256:d5155cfac40a6d9250ffc97c19db2c5e190c7bc57c6b67125c94903358f8c7d8/,
  /\/opt\/aura\/shared\/trusted-edge-secret:\/run\/secrets\/aura_trusted_edge_secret:ro/,
]);
const trustedEdgeMounts = composeEc2Text.match(/\/opt\/aura\/shared\/trusted-edge-secret:\/run\/secrets\/aura_trusted_edge_secret:ro/g) || [];
if (trustedEdgeMounts.length !== 2) {
  throw new Error('EC2 observability compose must mount the trusted-edge secret for both Prometheus and Alertmanager');
}

requireText('Observability activation script', read(paths.activateObservability), [
  /INVISIBLE_REQUIRE_TRUSTED_EDGE/,
  /INVISIBLE_TRUSTED_EDGE_HEADER/,
  /INVISIBLE_TRUSTED_EDGE_SECRET/,
  /AURA_CLOUDFRONT_ORIGIN_VERIFY_SECRET/,
  /CLOUDFRONT_ORIGIN_VERIFY_SECRET/,
  /\/opt\/aura\/shared\/trusted-edge-secret/,
  /chmod 644 \/opt\/aura\/shared\/trusted-edge-secret/,
  /ALERT_CHANNEL_VERIFIED/,
]);

requireText('DevOps Prometheus config', read(paths.devopsPrometheus), [
  /scrape_configs:/,
  /aura-api/,
  /otel-collector/,
]);

requireText('DevOps Prometheus rules', read(paths.devopsPrometheusRules), [
  /AuraApiDown/,
  /AuraApiHighErrorRate/,
]);

const devopsDashboard = JSON.parse(read(paths.devopsGrafanaDashboard));
if (devopsDashboard.uid !== 'aura-api-starter') {
  throw new Error('DevOps dashboard uid must be aura-api-starter');
}

requireText('DevOps Grafana datasource provisioning', read(paths.devopsGrafanaDatasources), [
  /uid:\s*prometheus/,
  /uid:\s*loki/,
]);

requireText('DevOps Loki config', read(paths.devopsLoki), [
  /auth_enabled:\s*false/,
  /schema_config:/,
]);

requireText('DevOps OpenTelemetry Collector config', read(paths.devopsOtel), [
  /receivers:/,
  /otlp:/,
  /exporters:/,
  /prometheus:/,
]);

requireText('DevOps observability README', read(paths.devopsReadme), [
  /OpenTelemetry Collector/,
  /Prometheus/,
  /Grafana/,
  /Loki/,
]);

console.log('Observability assets OK: Prometheus, Grafana, Loki, and OpenTelemetry assets are wired.');
