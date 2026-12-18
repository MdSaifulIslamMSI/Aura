const dns = require('dns');
const fs = require('fs');
dns.setDefaultResultOrder('ipv4first');

// Sentry first: the SDK auto-instruments modules required below (express,
// http, mongoose), so env loading + init must run before those requires.
// Guarded: no-op without SENTRY_DSN, never blocks boot.
const { loadLocalEnvFiles } = require('./config/runtimeConfig');
loadLocalEnvFiles();
try {
    require('./utils/sentry').initSentry();
} catch {
    // Sentry must never prevent the API from booting.
}

// Datadog next: dd-trace auto-instruments modules required below (express,
// http, mongoose), so init must run before those requires. Guarded: no-op
// without DATADOG_API_KEY/DD_API_KEY, never blocks boot.
try {
    require('./utils/datadog').initDatadog();
} catch {
    // Datadog must never prevent the API from booting.
}

const crypto = require('crypto');
const express = require('express');
const { rateLimit } = require('express-rate-limit');
const http = require('http');
const path = require('path');
const compression = require('compression');
const helmet = require('helmet');
const cors = require('cors');
const logger = require('./utils/logger');
const mongoSanitize = require('./middleware/securityMiddleware');
const xssSanitizer = require('./middleware/xssSanitizer');
const activityEmailMiddleware = require('./middleware/activityEmailMiddleware');
const adminNotificationMiddleware = require('./middleware/adminNotificationMiddleware');
const { requestId } = require('./middleware/requestId');
const { originProtectionMiddleware } = require('./middleware/originProtectionMiddleware');
const { trustedEdgeMiddleware } = require('./middleware/trustedEdgeMiddleware');
const {
    adminCloakMiddleware,
    blockProductionDebugRoutes,
    honeypotMiddleware,
    internalRouteCloakMiddleware,
} = require('./middleware/invisibleFabricMiddleware');
const { authRiskSignalProducerMiddleware } = require('./middleware/authRiskSignalProducerMiddleware');
const { resolveMarketContextMiddleware } = require('./middleware/marketContext');
const { routeCostClassifier } = require('./middleware/routeCostClassifier');
const { bodySizeGuard } = require('./middleware/bodySizeGuards');
const { budgetRequestTimeout } = require('./middleware/requestTimeouts');
const { loadShedding } = require('./middleware/loadShedding');
const { trafficBudgetPolicy } = require('./middleware/trafficBudgetPolicy');
const { queryBudgetGuard } = require('./middleware/queryBudgetGuard');
const { cachePolicy } = require('./middleware/cachePolicy');
const { attackModeGuard } = require('./middleware/attackModeGuard');
const { abuseShield } = require('./middleware/abuseShield');
const {
    applyApiPermissionsPolicy,
    blockUnsupportedHttpMethods,
} = require('./middleware/httpHardening');
require('colors');

const { notFound, errorHandler } = require('./middleware/errorMiddleware');
const AppError = require('./utils/AppError');

const connectDB = require('./config/db');
const { getMongoDeploymentHealth } = require('./config/db');
const productRoutes = require('./routes/productRoutes');
const recommendationRoutes = require('./routes/recommendationRoutes');
const recommendationEventRoutes = require('./routes/recommendationEventRoutes');
const authRoutes = require('./routes/authRoutes');
const accountRoutes = require('./routes/accountRoutes');
const securityRoutes = require('./routes/securityRoutes');
const securityCanaryRoutes = require('./routes/securityCanaryRoutes');
const userRoutes = require('./routes/userRoutes');
const cartRoutes = require('./routes/cartRoutes');
const orderRoutes = require('./routes/orderRoutes');
const checkoutRoutes = require('./routes/checkoutRoutes');
const aiRoutes = require('./routes/aiRoutes');
const otpRoutes = require('./routes/otpRoutes');
// OTP pepper isolation is asserted at startup even though
// cryptoSeparationPolicy already covers the same collision — the dedicated
// assert fails closed with an OTP-specific message if either guard is ever
// relaxed independently.
const { assertOtpHashSecretIsolation } = require('./controllers/otpController');
const listingRoutes = require('./routes/listingRoutes');
const tradeInRoutes = require('./routes/tradeInRoutes');
const priceAlertRoutes = require('./routes/priceAlertRoutes');
const paymentRoutes = require('./routes/paymentRoutes');
const emergencyRoutes = require('./routes/emergencyRoutes');
const i18nRoutes = require('./routes/i18nRoutes');
const marketRoutes = require('./routes/marketRoutes');
const adminEmergencyControlRoutes = require('./routes/adminEmergencyControlRoutes');
const adminPaymentRoutes = require('./routes/adminPaymentRoutes');
const adminOrderEmailRoutes = require('./routes/adminOrderEmailRoutes');
const adminEmailOpsRoutes = require('./routes/adminEmailOpsRoutes');
const adminNotificationRoutes = require('./routes/adminNotificationRoutes');
const adminAnalyticsRoutes = require('./routes/adminAnalyticsRoutes');
const adminCatalogRoutes = require('./routes/adminCatalogRoutes');
const adminUserRoutes = require('./routes/adminUserRoutes');
const adminProductRoutes = require('./routes/adminProductRoutes');
const adminOpsRoutes = require('./routes/adminOpsRoutes');
const adminFraudRoutes = require('./routes/adminFraudRoutes');
const adminAbuseRoutes = require('./routes/adminAbuseRoutes');
const adminPrivilegedAccessRoutes = require('./routes/adminPrivilegedAccessRoutes');
const statusRoutes = require('./routes/statusRoutes');
const adminStatusRoutes = require('./routes/adminStatusRoutes');
const adminSecurityRoutes = require('./routes/adminSecurityRoutes');
const healthRoutes = require('./routes/healthRoutes');
const internalOpsRoutes = require('./routes/internalOpsRoutes');
const observabilityRoutes = require('./routes/observabilityRoutes');
const { buildPrivacySafeRequestLogContext } = require('./utils/requestObservability');
const emailWebhookRoutes = require('./routes/emailWebhookRoutes');
const shippingRoutes = require('./routes/shippingRoutes');
const uploadRoutes = require('./routes/uploadRoutes');
const intelligenceRoutes = require('./routes/intelligenceRoutes');
const supportRoutes = require('./routes/supportRoutes');
const userNotificationRoutes = require('./routes/userNotificationRoutes');
const { serveAvatarMediaAsset, serveReviewMediaAsset } = require('./controllers/uploadAssetController');
const { assertProductionPaymentConfig, assertWebhookConfig, flags: paymentFlags } = require('./config/paymentFlags');
const { assertProductionEmailConfig, flags: emailFlags } = require('./config/emailFlags');
const { assertProductionOtpSmsConfig } = require('./config/otpSmsFlags');
const { assertAuthVaultConfig } = require('./config/authVaultFlags');
const {
    primeFieldEncryption,
    isFieldEncryptionEnabled,
    assertFieldEncryptionConfig,
    assertFieldEncryptionProductionReadiness,
    getFieldEncryptionStatus,
} = require('./services/fieldEncryptionService');
const {
    primeSecurityEventLedgerPqc,
    resolveLedgerPqcMode,
    getSecurityLedgerPqcStatus,
} = require('./services/securityEventLedgerService');
const { assertAuthEnvironmentConfig } = require('./config/authEnvironment');
const { assertTrustedDeviceConfig } = require('./config/authTrustedDeviceFlags');
const { assertAdminSecurityConfig } = require('./config/adminSecurityConfig');
const { assertTrustedDeviceV2RolloutConfig } = require('./config/trustedDeviceV2Rollout');
const { assertCryptoSeparationConfig } = require('./config/cryptoSeparationPolicy');
const { validateMfaEnvironment } = require('./config/mfaConfig');
const { loadCryptoPolicy } = require('./config/cryptoPolicy');
const {
    startPaymentOutboxWorker,
    stopPaymentOutboxWorker,
    getPaymentOutboxStats,
} = require('./services/payments/paymentService');
const {
    startOrderEmailWorker,
    getOrderEmailQueueStats,
} = require('./services/email/orderEmailQueueService');
const {
    startCommerceReconciliationWorker,
    getCommerceReconciliationStatus,
} = require('./services/commerceReconciliationService');
const { startOrderLifecycleWorker } = require('./services/orderLifecycleWorkerService');
const {
    startFxRateScheduler,
    stopFxRateScheduler,
} = require('./services/payments/fxRateService');
const { startAdminAnalyticsMonitor } = require('./services/adminAnalyticsMonitorService');
const { startEmailOpsMonitor } = require('./services/email/emailOpsMonitorService');
const { startStatusMonitorWorker } = require('./services/statusService');
const {
    enforceCatalogStartupCheck,
    startCatalogWorkers,
    getCatalogHealth,
    ensureSystemState,
} = require('./services/catalogService');
const { flags: catalogFlags } = require('./config/catalogFlags');
const {
    assertProductionCorsConfig,
    isOriginAllowed,
    isStagingRuntime: isCorsStagingRuntime,
    allowedOrigins,
} = require('./config/corsFlags');
const { assertSigningSecretsConfig } = require('./config/signingSecrets');
const { assertProductionTurnstileConfig } = require('./config/turnstileFlags');
const { assertAuthRiskSignalConfig } = require('./services/authRiskSignalService');
const {
    getRedisHealth,
    initRedis,
    closeRedis,
    assertProductionRedisConfig,
} = require('./config/redis');
const {
    getCachedHealthSnapshot,
} = require('./services/healthService');
const { checkClamAvReady, getMalwareScanConfig } = require('./services/malwareScanService');
const {
    buildStartupReadinessFailure,
    getReadinessGraceState,
} = require('./services/healthReadinessService');
const {
    buildHealthMetadata,
    buildPublicHealthPayload,
    shouldFailClosedMissingHealthReadyToken,
    shouldExposeDetailedHealth,
} = require('./services/healthDisclosureService');
const { warmChatModel } = require('./services/ai/modelGatewayService');
const { getChatQuotaHealth } = require('./services/chatQuotaService');
const { getTrustedRequestIp } = require('./utils/requestIdentity');
const { applyHttpServerTimeouts } = require('./utils/httpServerTimeouts');
const {
    isSplitRuntimeEnabled,
    shouldRunBackgroundWorkers,
    checkSplitRuntimeWorkerHealth,
} = require('./config/runtimeRoles');
const { syncCriticalIndexes } = require('./services/indexIntegrityService');
const { registry } = require('./migrations');
const { runMigrations } = require('./migrations/runner');
const { createDistributedRateLimit } = require('./middleware/distributedRateLimit');
const { metricsMiddleware } = require('./middleware/metrics');
const { createRequestTimeout } = require('./middleware/requestTimeout');
const {
    createPublicCacheMiddleware,
    publicCacheInvalidationMiddleware,
} = require('./performance/cache');
const {
    performanceMiddleware,
    staticAssetHeaders,
} = require('./performance/middleware');
const { initOtel } = require('./performance/otel');
const {
    emergencyRoutePolicyMiddleware,
    globalEmergencyMiddleware,
    readOnlyMiddleware,
    strictRateLimitMiddleware,
} = require('./middleware/emergencyControlMiddleware');
const metricsRoute = require('./routes/metricsRoute');
const { attachSocketBackplane, getSocketHealth, initializeSocket } = require('./services/socketService');
const { assertInvisibleFabricConfig } = require('./security/invisibleFabric/config');

const app = express();
const {
    DESKTOP_AUTH_LOOPBACK_CONNECT_SOURCES,
    DESKTOP_AUTH_LOOPBACK_FORM_ACTION_SOURCES,
} = require('../config/desktopAuthLoopback.cjs');
initOtel();
const JSON_BODY_LIMIT = process.env.JSON_BODY_LIMIT || '256kb';
const AUTH_BODY_LIMIT = process.env.AUTH_BODY_LIMIT || '64kb';
// Diagnostics ingestion is unauthenticated and append-only. Keep its body far
// below the generic JSON limit: even a fully populated 20-event batch is small,
// so a larger request is either a bug or log-amplification traffic.
const DIAGNOSTICS_BODY_LIMIT = process.env.DIAGNOSTICS_BODY_LIMIT || '64kb';
// Large-payload routes (base64 data-URI uploads in JSON bodies) keep their
// scoped parsers; everything else no longer accepts 12 MB JSON bodies.
const LARGE_JSON_BODY_LIMIT = process.env.LARGE_JSON_BODY_LIMIT || '10mb';
const runtimeNodeEnv = process.env.NODE_ENV || 'production';
const STAGING_HEALTH_SSM_PREFIX = '/aura/staging';
const toWebSocketOrigin = (origin = '') => String(origin || '').replace(/\/+$/, '').replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
// Single-sourced from the routing contract (regenerated by
// app/scripts/sync_vercel_configs.mjs into config/backend-origin.json), so the
// backend CSP follows a future backend-origin swap without hand edits. The
// read is fault-tolerant: deployments whose image predates the file boot with
// same-origin-only connect-src rather than crashing (the CSP drift gate keeps
// the file present in every maintained image).
let productionBackendCspSources = isCorsStagingRuntime ? [] : [];
try {
    const productionBackendOrigin = JSON.parse(
        fs.readFileSync(path.join(__dirname, '..', 'config', 'backend-origin.json'), 'utf8')
    ).origin;
    productionBackendCspSources = [productionBackendOrigin, toWebSocketOrigin(productionBackendOrigin)];
} catch (error) {
    logger.warn('server.backend_origin_contract_missing', { error: error.message });
}
const cspConnectSources = Array.from(new Set([
    "'self'",
    ...allowedOrigins,
    ...productionBackendCspSources,
    ...DESKTOP_AUTH_LOOPBACK_CONNECT_SOURCES,
    ...allowedOrigins.map(toWebSocketOrigin),
    'https://api.github.com',
    'https://api.stripe.com',
    'https://js.stripe.com',
    'https://hooks.stripe.com',
    'https://checkout.razorpay.com',
    'https://api.razorpay.com',
    'https://*.razorpay.com',
    'https://*.googleapis.com',
    'https://securetoken.googleapis.com',
    'https://identitytoolkit.googleapis.com',
    'https://firebaseinstallations.googleapis.com',
    'https://firebaselogging.googleapis.com',
    'https://www.google.com',
    'https://www.gstatic.com',
    'https://www.recaptcha.net',
    'https://challenges.cloudflare.com',
    'https://*.firebaseio.com',
    'https://*.firebaseapp.com',
    'https://*.web.app',
    'https://*.livekit.cloud',
    'wss://*.livekit.cloud',
    'https://www.datadoghq-browser-agent.com',
    'https://browser-intake-us5-datadoghq.com',
].filter(Boolean)));
const contentSecurityPolicyDirectives = {
    defaultSrc: ["'self'"],
    baseUri: ["'self'"],
    objectSrc: ["'none'"],
    frameAncestors: ["'none'"],
    formAction: ["'self'", ...DESKTOP_AUTH_LOOPBACK_FORM_ACTION_SOURCES],
    scriptSrc: [
        "'self'",
        'https://apis.google.com',
        'https://accounts.google.com',
        'https://checkout.razorpay.com',
        'https://js.stripe.com',
        'https://www.google.com',
        'https://www.gstatic.com',
        'https://www.recaptcha.net',
        'https://challenges.cloudflare.com',
        'https://www.datadoghq-browser-agent.com',
    ],
    styleSrc: ["'self'", 'https://fonts.googleapis.com'],
    styleSrcElem: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
    styleSrcAttr: ["'unsafe-inline'"],
    fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
    imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
    connectSrc: cspConnectSources,
    frameSrc: [
        "'self'",
        'https://accounts.google.com',
        'https://checkout.razorpay.com',
        'https://js.stripe.com',
        'https://hooks.stripe.com',
        'https://www.google.com',
        'https://www.recaptcha.net',
        'https://challenges.cloudflare.com',
        'https://*.firebaseapp.com',
        'https://*.web.app',
        'https://app.powerbi.com',
    ],
    workerSrc: ["'self'", 'blob:'],
    manifestSrc: ["'self'"],
};
const splitRuntimeEnabled = isSplitRuntimeEnabled();
const metricsEnabled = String(process.env.METRICS_ENABLED || 'true').trim().toLowerCase() !== 'false';
const rawMetricsPath = String(process.env.METRICS_PATH || '/metrics').trim() || '/metrics';
const metricsPath = rawMetricsPath.startsWith('/') ? rawMetricsPath : `/${rawMetricsPath}`;
logger.info('config.split_runtime_env_check', { 
    raw: process.env.SPLIT_RUNTIME_ENABLED, 
    parsed: splitRuntimeEnabled,
});
const requirePublishedCatalog = String(
    process.env.CATALOG_READINESS_REQUIRE_PUBLISHED || (runtimeNodeEnv === 'production' ? 'true' : 'false')
).trim().toLowerCase() !== 'false';
const runtimeStartupState = {
    asyncStartupComplete: false,
    asyncStartupError: '',
    asyncStartupCompletedAt: null,
    asyncStartupFailedAt: null,
};
const HEALTH_READY_TOKEN = String(process.env.HEALTH_READY_TOKEN || '').trim();

const safeTimingEqual = (candidate = '', expected = '') => {
    const candidateBuffer = Buffer.from(String(candidate));
    const expectedBuffer = Buffer.from(String(expected));
    return candidateBuffer.length === expectedBuffer.length
        && crypto.timingSafeEqual(candidateBuffer, expectedBuffer);
};

const requireHealthReadyAccess = (req, res, next) => {
    if (!HEALTH_READY_TOKEN) {
        if (shouldFailClosedMissingHealthReadyToken({
            healthReadyToken: HEALTH_READY_TOKEN,
            runtimeNodeEnv,
        })) {
            res.set('Cache-Control', 'no-store');
            return res.status(503).json({
                ready: false,
                reason: 'health_ready_token_not_configured',
                timestamp: new Date().toISOString(),
            });
        }
        return next();
    }

    const providedToken = String(req.get('x-health-token') || '').trim();
    if (!providedToken || !safeTimingEqual(providedToken, HEALTH_READY_TOKEN)) {
        res.set('Cache-Control', 'no-store');
        return res.status(401).json({
            ready: false,
            reason: 'health_ready_token_required',
            timestamp: new Date().toISOString(),
        });
    }

    return next();
};

const getSplitRuntimeWorkerGaps = ({
    paymentQueue = {},
    emailQueue = {},
    catalog = {},
    reconciliation = {},
}) => {
    const gaps = [];
    if (paymentFlags.paymentsEnabled && !paymentQueue?.workerRunning) gaps.push('payment_outbox_worker');
    if (emailFlags.orderEmailsEnabled && !emailQueue?.workerRunning) gaps.push('order_email_worker');
    if (catalogFlags.catalogImportsEnabled && !catalog?.workers?.importWorkerRunning) gaps.push('catalog_import_worker');
    if (catalogFlags.catalogSyncEnabled && !catalog?.workers?.syncWorkerRunning) gaps.push('catalog_sync_worker');
    if (String(process.env.COMMERCE_RECONCILIATION_ENABLED || 'true').trim().toLowerCase() !== 'false'
        && !reconciliation?.workerRunning) {
        gaps.push('commerce_reconciliation_worker');
    }
    return gaps;
};

app.disable('x-powered-by');
app.set('etag', 'weak');
// Production contract pins a single trusted edge hop (see
// audit_login_production_env_contract.js). Multi-hop deployments must
// terminate extra proxies before this app so req.ip still sees the client.
app.set('trust proxy', 1);

const uploadAssetLimiter = createDistributedRateLimit({
    allowInMemoryFallback: true,
    name: 'upload_asset_read',
    windowMs: 5 * 60 * 1000,
    max: process.env.NODE_ENV === 'development' ? 600 : 240,
    message: { status: 'error', message: 'Too many media requests, please try again later.' },
    keyGenerator: (req) => getTrustedRequestIp(req),
});

const healthReadyLimiter = createDistributedRateLimit({
    allowInMemoryFallback: true,
    name: 'health_ready',
    windowMs: 60 * 1000,
    // Per-IP budget must tolerate k8s/CloudFront/ALB probers sharing a few
    // egress IPs; 30/min flapped readiness during autoscale events.
    max: 120,
    message: { status: 'error', message: 'Too many readiness checks, please try again later.' },
    keyGenerator: (req) => getTrustedRequestIp(req),
});

const invisibleFabricProbeRateLimit = rateLimit({
    windowMs: 60 * 1000,
    limit: process.env.NODE_ENV === 'development' ? 600 : 180,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
    message: { status: 'error', message: 'Too many requests. Please try again later.' },
});

const authRiskSignalProducerRateLimit = rateLimit({
    windowMs: 5 * 60 * 1000,
    limit: process.env.NODE_ENV === 'development' ? 5000 : 3000,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    skip: () => process.env.NODE_ENV === 'test',
    message: { status: 'error', message: 'Too many requests. Please try again later.' },
});

const buildLiveHealthPayload = ({ exposeDetails = false } = {}) => {
    const timestamp = new Date().toISOString();
    const startupHealthy = !runtimeStartupState.asyncStartupError;

    // Public liveness carries no internals. Service/version/environment, split
    // runtime topology, and async-startup internals stay behind the same
    // x-health-token gate that /health and /api/health already use; the client
    // banner only derives a status from `alive`, so it needs none of this.
    const payload = {
        alive: true,
        status: startupHealthy ? 'ok' : 'degraded',
        timestamp,
    };

    if (!exposeDetails) return payload;

    return {
        ...payload,
        ...buildHealthMetadata(),
        uptime: process.uptime(),
        topology: {
            splitRuntimeEnabled,
        },
        startup: {
            asyncStartupComplete: runtimeStartupState.asyncStartupComplete,
            asyncStartupHealthy: startupHealthy,
            asyncStartupCompletedAt: runtimeStartupState.asyncStartupCompletedAt,
            asyncStartupFailedAt: runtimeStartupState.asyncStartupFailedAt,
        },
    };
};

// Fast-path liveness route for the frontend banner. Register it before the
// heavy middleware stack so health polling stays cheap.
app.get('/health/live', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.set('Content-Security-Policy', "default-src 'self'");
    res.json(buildLiveHealthPayload({
        exposeDetails: shouldExposeDetailedHealth({
            req,
            healthReadyToken: HEALTH_READY_TOKEN,
            runtimeNodeEnv,
        }),
    }));
});

// Request ID for tracing
app.use(requestId);
app.use(blockUnsupportedHttpMethods);
app.use(routeCostClassifier);
app.use(budgetRequestTimeout());
app.use(performanceMiddleware());

// Prometheus metrics â€” register before any other middleware so durations
// include the full request lifecycle (auth, rate-limit, route handlers).
app.use(metricsMiddleware);

// Request timeout â€” kills connections that hang longer than REQUEST_TIMEOUT_MS.
// Exempt: /health, /metrics, streaming AI routes, file uploads.
app.use(createRequestTimeout());

// Create HTTP server
const server = http.createServer(app);

// Initialize WebSockets
initializeSocket(server);

// JSON HTTP Logging Pipeline
app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
        const duration = Date.now() - start;
        logger.info('HTTP Request', {
            ...buildPrivacySafeRequestLogContext(req),
            status: res.statusCode,
            durationMs: duration,
        });
    });
    next();
});

app.use(originProtectionMiddleware);
app.use(trustedEdgeMiddleware);
app.use(authRiskSignalProducerRateLimit, authRiskSignalProducerMiddleware);
app.use(loadShedding());

app.use(helmet({
    contentSecurityPolicy: {
        useDefaults: false,
        directives: contentSecurityPolicyDirectives,
    },
    crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
    crossOriginResourcePolicy: { policy: 'same-site' },
    referrerPolicy: { policy: 'no-referrer' },
    // `preload` opts the apex domain into the browser preload list, so a
    // first-ever visit over plain HTTP is impossible rather than merely
    // discouraged. It is intentionally gated: preload submission is hard to
    // undo, so operators opt in explicitly once every hostname serves HTTPS.
    strictTransportSecurity: process.env.HSTS_ENABLE_PRELOAD === 'true'
        ? { maxAge: 63072000, includeSubDomains: true, preload: true }
        : { maxAge: 31536000, includeSubDomains: true },
}));
app.use(applyApiPermissionsPolicy);
app.use(compression());
app.use(cors({
    origin: (origin, callback) => {
        if (isOriginAllowed(origin)) {
            return callback(null, true);
        }
        return callback(new AppError('Origin not allowed by CORS policy', 403));
    },
    credentials: true,
    exposedHeaders: ['X-CSRF-Token', 'X-Request-Id', 'X-Cache', 'Server-Timing'],
}));
app.use(bodySizeGuard());
const captureRawBody = (req, res, buf) => {
    req.rawBody = buf.toString('utf8');
};
app.use(['/api/auth', '/api/otp'], express.json({
    limit: AUTH_BODY_LIMIT,
    verify: captureRawBody,
}));
app.use(['/api/auth', '/api/otp'], express.urlencoded({
    extended: false,
    limit: AUTH_BODY_LIMIT,
    parameterLimit: 25,
}));
// Only webhook signature verification needs the exact request bytes; capturing
// rawBody globally held every large JSON body twice (buffer + string).
app.use(['/api/payments/webhooks', '/api/status/webhooks', '/api/email-webhooks', '/api/shipping/webhooks'], express.json({
    limit: JSON_BODY_LIMIT,
    verify: captureRawBody,
}));
app.use(['/api/uploads', '/api/listings', '/api/ai'], express.json({
    limit: LARGE_JSON_BODY_LIMIT,
}));
app.use(['/api/uploads', '/api/listings', '/api/ai'], express.urlencoded({
    extended: false,
    limit: LARGE_JSON_BODY_LIMIT,
    parameterLimit: 100,
}));
// Must run before the generic JSON parser below: body-parser marks the request
// as parsed, so the later 256kb parser will not re-parse it at the looser limit.
app.use('/api/observability/client-diagnostics', express.json({
    limit: DIAGNOSTICS_BODY_LIMIT,
}));
app.use(express.json({
    limit: JSON_BODY_LIMIT,
}));
app.use(express.urlencoded({
    extended: false,
    limit: JSON_BODY_LIMIT,
    parameterLimit: 100,
}));
app.use(resolveMarketContextMiddleware);

// Security: Data Sanitization
app.use(mongoSanitize());
app.use(xssSanitizer);
app.use(cachePolicy());
app.use(queryBudgetGuard());
app.use(trafficBudgetPolicy());
app.use(abuseShield());
app.use(activityEmailMiddleware);
app.use(adminNotificationMiddleware);
app.get(/^\/uploads\/reviews\/(.+)$/, uploadAssetLimiter, serveReviewMediaAsset);
app.get(/^\/uploads\/avatars\/(.+)$/, uploadAssetLimiter, serveAvatarMediaAsset);
// Do not mount the uploads directory as static files: it would expose every
// object on disk, including quarantined media. Only the two controllers above
// may serve assets. Unknown upload paths must not fall through to the SPA.
app.use('/uploads', uploadAssetLimiter, (req, res, next) => next(new AppError('Upload not found', 404)));

// Rate Limiting â€” strict for production, disabled in test
if (process.env.NODE_ENV !== 'test') {
    const limiter = createDistributedRateLimit({
        allowInMemoryFallback: true,
        name: 'global',
        windowMs: 15 * 60 * 1000,
        max: process.env.NODE_ENV === 'development' ? 500 : 600,
        message: { status: 'error', message: 'Too many requests, please try again later.' },
        skip: (req) => {
            const path = String(req.path || req.originalUrl || '').trim().toLowerCase();
            return path === '/health'
                || path.startsWith('/api/health')
                || path === metricsPath
                || path.startsWith('/api/email-webhooks')
                || path.startsWith('/api/observability');
        },
        keyGenerator: (req) => getTrustedRequestIp(req),
    });
    app.use(limiter);
}

app.use(publicCacheInvalidationMiddleware());
app.use(createPublicCacheMiddleware());
app.use(honeypotMiddleware);
app.use(blockProductionDebugRoutes);
app.use('/api/admin', invisibleFabricProbeRateLimit);
app.use('/api/internal', invisibleFabricProbeRateLimit);
app.use('/api/observability', invisibleFabricProbeRateLimit);
app.use(adminCloakMiddleware);
app.use(internalRouteCloakMiddleware);

// Routes
app.use(securityCanaryRoutes);
app.use('/api/health', healthRoutes);
app.use('/api/emergency', emergencyRoutes);
app.use(globalEmergencyMiddleware);
app.use(readOnlyMiddleware);
app.use(strictRateLimitMiddleware);
app.use(emergencyRoutePolicyMiddleware);
app.use(attackModeGuard());

app.use('/api/products', productRoutes);
app.use('/api/recommendations', recommendationRoutes);
app.use('/api/recommendation-events', recommendationEventRoutes);
app.use('/api/auth', authRoutes);
app.use('/api/account', accountRoutes);
app.use('/api/security', securityRoutes);
app.use('/api/users', userRoutes);
app.use('/api/cart', cartRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/checkout', checkoutRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api/otp', otpRoutes);
app.use('/api/listings', listingRoutes);
app.use('/api/trade-in', tradeInRoutes);
app.use('/api/price-alerts', priceAlertRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/i18n', i18nRoutes);
app.use('/api/markets', marketRoutes);
app.use('/api/status', statusRoutes);
app.use('/api/admin/security', adminSecurityRoutes);
app.use('/api/admin/emergency-controls', adminEmergencyControlRoutes);
app.use('/api/admin/payments', adminPaymentRoutes);
app.use('/api/admin/order-emails', adminOrderEmailRoutes);
app.use('/api/admin/email-ops', adminEmailOpsRoutes);
app.use('/api/admin/notifications', adminNotificationRoutes);
app.use('/api/admin/analytics', adminAnalyticsRoutes);
app.use('/api/admin/catalog', adminCatalogRoutes);
app.use('/api/admin/users', adminUserRoutes);
app.use('/api/admin/products', adminProductRoutes);
app.use('/api/admin/ops', adminOpsRoutes);
app.use('/api/admin/fraud', adminFraudRoutes);
app.use('/api/admin/abuse', adminAbuseRoutes);
app.use('/api/admin/privileged-access', adminPrivilegedAccessRoutes);
app.use('/api/admin/status', adminStatusRoutes);
app.use('/api/internal', internalOpsRoutes);
app.use('/api/observability', observabilityRoutes);
app.use('/api/email-webhooks', emailWebhookRoutes);
app.use('/api/shipping', shippingRoutes);
app.use('/api/uploads', uploadRoutes);
app.use('/api/intelligence', intelligenceRoutes);
app.use('/api/support', supportRoutes);
app.use('/api/notifications', userNotificationRoutes);
if (metricsEnabled) {
    app.use(metricsPath, metricsRoute);
}

const isStagingRuntime = () => (
    String(process.env.APP_ENV || process.env.SMOKE_TARGET_ENV || '').trim().toLowerCase() === 'staging'
    || String(process.env.STAGING_SSM_PREFIX || process.env.AWS_PARAMETER_STORE_PATH_PREFIX || '').trim() === STAGING_HEALTH_SSM_PREFIX
);

const getStagingStorageFingerprint = () => {
    const bucket = String(process.env.S3_BUCKET || process.env.AWS_S3_BUCKET || process.env.STAGING_BUCKET_NAME || '').toLowerCase();
    if (!bucket) return 'not_ready';
    if (bucket.includes('prod') || bucket.includes('production')) return 'invalid';
    return 'staging';
};

const buildStagingHealthFingerprint = async (core) => {
    if (!isStagingRuntime()) return {};

    const ssmPrefix = String(process.env.STAGING_SSM_PREFIX || process.env.AWS_PARAMETER_STORE_PATH_PREFIX || '').trim();
    const scannerConfig = getMalwareScanConfig();
    const scannerDisabledFailClosed = !scannerConfig.enabled
        && !scannerConfig.clamAvEnabled
        && !scannerConfig.yaraEnabled
        && scannerConfig.failClosed;
    const scannerHealth = scannerDisabledFailClosed
        ? { ready: false, detail: 'scanner disabled in fail-closed mode' }
        : await checkClamAvReady({ timeoutMs: 1000 }).catch((error) => ({
            ready: false,
            detail: error?.message || 'scanner readiness failed',
        }));
    const database = core.dbConnected ? 'staging' : 'not_ready';
    const cache = core.redisConnected ? 'staging' : 'not_ready';
    const storage = getStagingStorageFingerprint();
    const scanner = scannerDisabledFailClosed
        ? 'disabled_fail_closed'
        : (scannerHealth.ready ? 'ready' : 'not_ready');
    const scannerSafe = scanner === 'ready' || scanner === 'disabled_fail_closed';

    return {
        ok: ssmPrefix === STAGING_HEALTH_SSM_PREFIX
            && database === 'staging'
            && cache === 'staging'
            && storage === 'staging'
            && scannerSafe,
        env: 'staging',
        ssmPrefix,
        database,
        cache,
        storage,
        scanner,
    };
};

// Health Check
app.get('/health', async (req, res) => {
    const snapshot = await getCachedHealthSnapshot();
    const { core, services } = snapshot;
    const status = core.dbConnected && core.redisConnected ? 'ok' : 'degraded';
    const uptime = process.uptime();
    const timestamp = new Date().toISOString();
    const exposeDetailedHealth = shouldExposeDetailedHealth({
        req,
        healthReadyToken: HEALTH_READY_TOKEN,
        runtimeNodeEnv,
    });

    res.set('Cache-Control', 'no-store');
    res.set('X-Health-Cache', snapshot.cacheState);
    if (!exposeDetailedHealth) {
        const stagingHealthFingerprint = await buildStagingHealthFingerprint(core);
        return res.status(status === 'ok' ? 200 : 503).json({
            ...buildPublicHealthPayload({
                status,
                core,
                uptime,
                timestamp,
                detailed: false,
            }),
            ...stagingHealthFingerprint,
        });
    }

    const workerGaps = getSplitRuntimeWorkerGaps({
        paymentQueue: services.paymentQueue,
        emailQueue: services.emailQueue,
        catalog: services.catalog,
        reconciliation: services.reconciliation,
    });
    const stagingHealthFingerprint = await buildStagingHealthFingerprint(core);
    const detailedHealthPayload = {
        status,
        ...buildHealthMetadata(),
        db: core.dbConnected ? 'connected' : 'disconnected',
        uptime,
        timestamp,
        ...stagingHealthFingerprint,
        redis: {
            connected: core.redisConnected,
        },
        topology: {
            splitRuntimeEnabled,
            splitRuntimeReady: splitRuntimeEnabled ? workerGaps.length === 0 : true,
            workerGaps,
            mongo: core.mongoDeployment,
        },
        startup: {
            asyncStartupComplete: runtimeStartupState.asyncStartupComplete,
            asyncStartupHealthy: !runtimeStartupState.asyncStartupError,
            asyncStartupCompletedAt: runtimeStartupState.asyncStartupCompletedAt,
            asyncStartupFailedAt: runtimeStartupState.asyncStartupFailedAt,
        },
        queues: {
            paymentOutbox: services.paymentQueue || { status: 'unknown' },
            orderEmail: services.emailQueue || { status: 'unknown' },
        },
        ai: services.ai || {
            chatQuota: {
                mode: 'local',
                distributed: false,
            },
        },
        catalog: services.catalog || { status: 'unknown' },
        reconciliation: services.reconciliation || { status: 'unknown' },
        fx: services.fx || { status: 'unknown' },
        realtime: services.realtime || {
            socket: getSocketHealth(),
            videoCalls: { activeRinging: 0, activeConnected: 0, endedRecently: 0 },
        },
    };

    return res.status(status === 'ok' ? 200 : 503).json(detailedHealthPayload);
});

app.get('/health/ready', healthReadyLimiter, requireHealthReadyAccess, async (req, res) => {
    const mongoose = require('mongoose');
    const dbConnected = mongoose.connection.readyState === 1;
    const redis = getRedisHealth();
    let mongoDeployment = { connected: dbConnected, readyState: mongoose.connection.readyState };
    try {
        // Use a short timeout for the hello command during readiness check to avoid blocking Render
        // 5s is plenty for a warm connection, but prevents a 30s hang if Atlas is handshaking.
        mongoDeployment = await Promise.race([
            getMongoDeploymentHealth(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000))
        ]);
    } catch (error) {
        logger.warn('health.mongo_deployment_check_timeout', { error: error.message, dbConnected });
    }

    if (!dbConnected) {
        return res.status(503).json({
            ready: false,
            reason: 'database_disconnected',
            timestamp: new Date().toISOString(),
        });
    }

    if (splitRuntimeEnabled && !mongoDeployment.replicaSet) {
        return res.status(503).json({
            ready: false,
            reason: 'mongo_not_replica_set',
            timestamp: new Date().toISOString(),
            topology: mongoDeployment,
        });
    }

    if (redis.required && !redis.connected) {
        return res.status(503).json({
            ready: false,
            reason: 'redis_disconnected',
            timestamp: new Date().toISOString(),
        });
    }

    let catalog = null;
    let paymentQueue = { workerRunning: false };
    let emailQueue = { workerRunning: false };
    let reconciliation = { workerRunning: false };
    try {
        [catalog, paymentQueue, emailQueue, reconciliation] = await Promise.all([
            getCatalogHealth(),
            getPaymentOutboxStats(),
            getOrderEmailQueueStats(),
            getCommerceReconciliationStatus(),
        ]);
    } catch {
        catalog = { staleData: true };
    }

    const uptime = process.uptime();
    const { isWithinGracePeriod } = getReadinessGraceState({
        env: process.env,
        runtimeNodeEnv,
        uptime,
    });
    const startupReadinessFailure = buildStartupReadinessFailure({
        runtimeNodeEnv,
        runtimeStartupState,
        isWithinGracePeriod,
        uptime,
    });
    if (startupReadinessFailure) {
        return res.status(503).json(startupReadinessFailure);
    }

    if (catalog?.staleData) {
        if (!isWithinGracePeriod) {
            return res.status(503).json({
                ready: false,
                reason: 'catalog_stale',
                uptime,
                timestamp: new Date().toISOString(),
            });
        }
        logger.warn('health.ready_grace_active', { reason: 'catalog_stale', uptime });
    }

    if (splitRuntimeEnabled) {
        // When workers are delegated, their liveness lives in the worker
        // process, not in this process's local timer flags.
        const workerGaps = shouldRunBackgroundWorkers()
            ? getSplitRuntimeWorkerGaps({ paymentQueue, emailQueue, catalog, reconciliation })
            : await checkSplitRuntimeWorkerHealth();

        if (workerGaps.length > 0) {
            if (!isWithinGracePeriod) {
                return res.status(503).json({
                    ready: false,
                    reason: 'split_runtime_workers_unavailable',
                    workerGaps,
                    uptime,
                    timestamp: new Date().toISOString(),
                });
            }
            logger.warn('health.ready_grace_active', { reason: 'split_runtime_workers_unavailable', workerGaps, uptime });
        }
    }

    if (requirePublishedCatalog && runtimeNodeEnv === 'production') {
        const publishedProductCount = Number(catalog?.quality?.publishedProductCount || 0);
        const isInitialCatalog = !catalog?.activeVersion || catalog.activeVersion === 'legacy-v1' || publishedProductCount <= 0;
        const gateFailed = Number(catalog?.quality?.devOnlyProducts || 0) > 0 || Number(catalog?.quality?.syntheticRejectedProducts || 0) > 0;

        if (isInitialCatalog || gateFailed) {
            if (!isWithinGracePeriod) {
                return res.status(503).json({
                    ready: false,
                    reason: isInitialCatalog ? 'catalog_not_published' : 'catalog_publish_gate_failed',
                    activeVersion: catalog?.activeVersion || 'legacy-v1',
                    publishedProductCount,
                    quality: catalog?.quality || {},
                    uptime,
                    timestamp: new Date().toISOString(),
                });
            }
            logger.warn('health.ready_grace_active', { 
                reason: isInitialCatalog ? 'catalog_not_published' : 'catalog_publish_gate_failed', 
                uptime,
                activeVersion: catalog?.activeVersion || 'legacy-v1'
            });
        }
    }

    return res.json({
        ready: true,
        uptime,
        gracePeriodEnabled: isWithinGracePeriod,
        timestamp: new Date().toISOString(),
        startup: {
            asyncStartupComplete: runtimeStartupState.asyncStartupComplete,
            asyncStartupHealthy: !runtimeStartupState.asyncStartupError,
            asyncStartupCompletedAt: runtimeStartupState.asyncStartupCompletedAt,
            asyncStartupFailedAt: runtimeStartupState.asyncStartupFailedAt,
        },
        ai: {
            chatQuota: getChatQuotaHealth(),
        },
        topology: {
            splitRuntimeEnabled,
            mongo: mongoDeployment,
        },
        realtime: getSocketHealth(),
    });
});

// Serve Frontend
app.use(express.static(path.join(__dirname, 'public'), {
    etag: true,
    setHeaders: staticAssetHeaders,
}));
app.get('{*path}', (req, res, next) => {
    if (req.originalUrl.startsWith('/api/') || req.originalUrl.startsWith('/health') || req.originalUrl.startsWith(metricsPath)) {
        return next();
    }
    res.sendFile(path.resolve(__dirname, 'public', 'index.html'));
});

// Error Handling
app.use(notFound);
app.use(errorHandler);

const PORT = process.env.PORT || 5000;
const NODE_ENV = process.env.NODE_ENV || 'production';

// MFA key-strength contract. validateMfaEnvironment already rejects placeholder
// and short keys; this just promotes its verdict to a hard startup failure so a
// weak MFA_SECRET_ENCRYPTION_KEY cannot quietly ship with TOTP enabled.
const assertMfaCryptoConfig = () => {
    const report = validateMfaEnvironment();
    if (report.ok) return;
    throw new Error(`MFA crypto configuration is invalid: ${report.failures.join('; ')}`);
};

// Surface the crypto policy at boot. This is observational, not enforcement —
// it records which version of config/security/post-quantum-policy.json the
// process is running under so a drift between the file and a deploy is visible
// in logs instead of only in the policy test suite.
const logCryptoPolicyAtStartup = () => {
    try {
        const policy = loadCryptoPolicy({ logger });
        logger.info('crypto_policy.active', {
            policyVersion: policy.policyVersion,
            minimumTlsVersion: policy.minimumTlsVersion,
            allowedSymmetricCrypto: policy.allowedSymmetricCrypto,
            runtimePqc: policy.runtimePqc ? {
                hybridKem: policy.runtimePqc.hybridKem,
                hybridSignature: policy.runtimePqc.hybridSignature,
                defaultMode: policy.runtimePqc.defaultMode,
            } : undefined,
        });
    } catch (error) {
        logger.warn('crypto_policy.unavailable', { reason: error.message });
    }
};

// Record the at-rest encryption posture on every boot. This is what makes a
// plaintext deployment visible in log search instead of only failing a boot check.
const logFieldEncryptionPostureAtStartup = () => {
    const status = getFieldEncryptionStatus();
    if (status.plaintextAtRest) {
        logger.error('field_encryption.plaintext_at_rest', {
            mode: status.mode,
            acknowledged: status.acknowledgedPlaintextAtRest,
            remediation: 'FIELD_ENCRYPTION_ENABLED=true + FIELD_ENCRYPTION_KMS_KEY_ID, then run server/scripts/backfill-field-encryption.js',
        });
        return;
    }
    logger.info('field_encryption.active', {
        mode: status.mode,
        provider: status.provider,
        primed: status.primed,
        pqc: status.pqc,
    });
};

const logSecurityLedgerPqcPostureAtStartup = () => {
    const status = getSecurityLedgerPqcStatus();
    if (status.configuredMode === 'off' && !status.active) return;
    const payload = {
        configuredMode: status.configuredMode,
        effectiveMode: status.effectiveMode,
        active: status.active,
        algorithm: status.algorithm,
        keyId: status.keyId,
        keySource: status.keySource,
        previousKeys: status.previousKeys,
        unavailableReason: status.unavailableReason,
    };
    if (status.configuredMode === 'require' && !status.active) {
        logger.error('security_ledger.pqc_posture', payload);
        return;
    }
    logger.info('security_ledger.pqc_posture', payload);
};

if (require.main === module) {
// Production security: Ensure all signing secrets are present before startup
    assertInvisibleFabricConfig();
    assertSigningSecretsConfig();
    assertAuthRiskSignalConfig();
    assertProductionCorsConfig();
    assertProductionTurnstileConfig();
    assertWebhookConfig();
    assertProductionPaymentConfig();
    assertProductionEmailConfig();
assertProductionOtpSmsConfig();
assertProductionRedisConfig();
    assertAuthVaultConfig();
    assertFieldEncryptionConfig();
    assertFieldEncryptionProductionReadiness();
    assertAuthEnvironmentConfig();
    assertTrustedDeviceConfig();
    assertAdminSecurityConfig();
    assertTrustedDeviceV2RolloutConfig();
    assertCryptoSeparationConfig();
    assertOtpHashSecretIsolation();
    assertMfaCryptoConfig();

    connectDB().then(async () => {
        // These are request-path prerequisites, not background warmups:
        // encrypted reads/writes throw while the DEK is unprimed, and
        // security-critical limiters fail closed when required Redis is
        // unavailable. Bind only after both are ready so a request never
        // observes a half-initialized process.
        if (isFieldEncryptionEnabled()) {
            await primeFieldEncryption();
        }
        if (resolveLedgerPqcMode() !== 'off' || process.env.SECURITY_EVENT_LEDGER_PQC_SIGNING_KEY_REF) {
            await primeSecurityEventLedgerPqc();
        }
        await initRedis();

        // Async startup tasks (Catalog, Workers) will run in the background.
        applyHttpServerTimeouts(server);
        const httpServer = server.listen(PORT, '0.0.0.0', () => {
            logger.info(`Server running in ${NODE_ENV} mode on port ${PORT}`.yellow.bold);
            logger.info('server.startup_bind_success', { port: PORT, env: NODE_ENV });
            logCryptoPolicyAtStartup();
            logFieldEncryptionPostureAtStartup();
            logSecurityLedgerPqcPostureAtStartup();

            try {
                startFxRateScheduler();
            } catch (error) {
                logger.error('server.fx_scheduler_start_failed', { error: error.message });
            }

            // Run intensive startup tasks asynchronously
            Promise.resolve()
                .then(() => attachSocketBackplane())
                .then(() => ensureSystemState({ syncIndexes: true }))
                .then(() => syncCriticalIndexes())
                .then((indexSync) => {
                    runtimeStartupState.indexSyncFailures = indexSync.failures;
                })
                // The migration registry only applies when the runner executes —
                // nothing else invokes it, so a merged registry change silently
                // no-ops until someone remembers to run the script by hand
                // (2026-10-02: the 2d statuschecks TTL sat pending after deploy).
                // Boot is the only moment every deployment is guaranteed to pass
                // through; the lock makes concurrent boots safe and failure stays
                // loud rather than fatal so a broken migration cannot take the
                // API down with it.
                .then(() => runMigrations({ registry }))
                .then((result) => {
                    if (result.ok) {
                        logger.info('server.migrations_boot_complete', {
                            applied: result.applied,
                            skipped: result.skipped.length,
                        });
                    } else {
                        logger.warn('server.migrations_boot_skipped', { reason: result.reason });
                    }
                })
                .catch((error) => {
                    logger.error('server.migrations_boot_failed', { error: error.message });
                })
                .then(() => enforceCatalogStartupCheck())
                .then(() => {
                    Promise.resolve()
                        .then(() => warmChatModel({ reason: 'server_async_startup' }))
                        .catch((error) => {
                            logger.warn('server.model_gateway_warmup_failed', { error: error.message });
                        });
                    // Split runtime: the dedicated worker process owns the poll
                    // workers; starting them here too duplicates outbox/email/
                    // reconciliation claims and steals each other's stale locks.
                    if (shouldRunBackgroundWorkers()) {
                        startPaymentOutboxWorker();
                        startOrderEmailWorker();
                        startCommerceReconciliationWorker();
                        startOrderLifecycleWorker();
                        startAdminAnalyticsMonitor();
                        startEmailOpsMonitor();
                        startStatusMonitorWorker();
                        startCatalogWorkers();
                    } else {
                        logger.info('server.workers_delegated_to_worker_process');
                    }
                    runtimeStartupState.asyncStartupComplete = true;
                    runtimeStartupState.asyncStartupError = '';
                    runtimeStartupState.asyncStartupCompletedAt = new Date().toISOString();
                    logger.info('server.async_startup_complete');
                })
                .catch((error) => {
                    runtimeStartupState.asyncStartupComplete = false;
                    runtimeStartupState.asyncStartupError = error.message;
                    runtimeStartupState.asyncStartupFailedAt = new Date().toISOString();
                    logger.error('server.async_startup_failed', { error: error.message });
                });
        });

        // Graceful shutdown — drain in-flight requests before process exit.
        // Render sends SIGTERM ~10s before SIGKILL during rolling deploys,
        // so the default must stay below 10s (overridable for other hosts).
        const GRACEFUL_SHUTDOWN_TIMEOUT_MS = Number(process.env.GRACEFUL_SHUTDOWN_TIMEOUT_MS) || 9000;

        const gracefulShutdown = (signal) => {
            logger.info('server.shutdown_initiated', { signal, timeoutMs: GRACEFUL_SHUTDOWN_TIMEOUT_MS });
            httpServer.close(async () => {
                try {
                    stopPaymentOutboxWorker();
                } catch (err) {
                    logger.warn('server.outbox_worker_stop_failed', { error: err.message });
                }
                try {
                    stopFxRateScheduler();
                } catch (err) {
                    logger.warn('server.fx_scheduler_stop_failed', { error: err.message });
                }
                try {
                    await closeRedis();
                    logger.info('server.redis_closed');
                } catch (err) {
                    logger.warn('server.redis_close_failed', { error: err.message });
                }
                try {
                    const mongoose = require('mongoose');
                    await mongoose.connection.close(false);
                    logger.info('server.mongoose_closed');
                } catch (err) {
                    logger.warn('server.mongoose_close_failed', { error: err.message });
                }
                logger.info('server.shutdown_complete', { signal });
                process.exit(0);
            });
            // Force-exit after timeout to avoid hung connections blocking deploy.
            setTimeout(() => {
                logger.error('server.shutdown_timeout', { signal, timeoutMs: GRACEFUL_SHUTDOWN_TIMEOUT_MS });
                process.exit(1);
            }, GRACEFUL_SHUTDOWN_TIMEOUT_MS).unref();
        };

        process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
        process.on('SIGINT', () => gracefulShutdown('SIGINT'));

        process.on('unhandledRejection', (reason) => {
            // Node's default since v15 is to crash; keeping the process alive
            // let a failed background worker keep serving with half-mutated
            // state. Log, then exit and let the supervisor restart cleanly.
            logger.error('server.unhandled_rejection', {
                reason: reason instanceof Error ? reason.message : String(reason),
                stack: reason instanceof Error ? reason.stack : undefined
            });
            // Give the logger time to write before exiting
            setTimeout(() => process.exit(1), 1000).unref();
        });

        process.on('uncaughtException', (error) => {
            logger.error('server.uncaught_exception', { 
                message: error.message,
                stack: error.stack
            });
            // Give the logger time to write before exiting
            setTimeout(() => process.exit(1), 1000).unref();
        });

    }).catch((error) => {
        logger.error('server.startup_failed', { phase: 'prelisten', error: error.message });
        process.exit(1);
    });
}

module.exports = app;
  
