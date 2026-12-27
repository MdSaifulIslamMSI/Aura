const AppError = require('../../utils/AppError');
const Order = require('../../models/Order');
const PaymentIntent = require('../../models/PaymentIntent');
const PaymentEvent = require('../../models/PaymentEvent');
const PaymentMethod = require('../../models/PaymentMethod');
const PaymentOutboxTask = require('../../models/PaymentOutboxTask');
const os = require('os');
const WORKER_ID = `${os.hostname()}-${process.pid}`;
const {
    buildOrderQuote,
} = require('../orderPricingService');
const { getPaymentProvider } = require('./providerFactory');
const { assessFraudDecision } = require('../fraudDecisioningService');
const { hashSignalValue } = require('../../utils/signalHash');
const {
    DIGITAL_METHODS,
    INTENT_EXPIRY_MINUTES,
    MAX_OUTBOX_RETRIES,
    OUTBOX_POLL_MS,
    PAYMENT_SECURITY_MAX_ACTIVE_INTENTS,
    PAYMENT_SECURITY_MAX_CONFIRM_ATTEMPTS,
    PAYMENT_SECURITY_MAX_CONFIRM_FAILURES,
    PAYMENT_SECURITY_CONFIRM_LOCK_MINUTES,
    PAYMENT_ORDER_CLAIM_LOCK_MINUTES,
    PAYMENT_STATUSES,
} = require('./constants');
const {
    hashPayload,
    makeIntentId,
    makeEventId,
    roundCurrency,
    normalizeCurrencyCode,
    normalizeMethod,
    mapPaymentMethodToProviderType,
    mapProviderTypeToPaymentMethod,
} = require('./helpers');
const {
    buildPaymentIntentMinorUnits,
} = require('./moneyStorage');
const {
    diff,
    buildSecurityState,
    setSecurityState,
    assertQuoteMatches,
    isIntentExpired,
    assertConfirmNotLocked,
} = require('./securityGuards');
const {
    calculateRefundable,
    calculatePresentmentRefundable,
    resolveRefundAmounts,
    buildRefundEntry,
    buildRefundMutation,
    getRefundCommandStatus,
} = require('./refundState');
const {
    scheduleCaptureTask,
    scheduleRefundTask,
    updateOrderCommandRefundEntry,
    getRefundEntryStatus,
    getPaymentOutboxStats,
} = require('./outboxState');
const { runInMongoTransaction } = require('./mongoTransaction');
const {
    claimWebhookEvent,
    finalizeWebhookClaim,
    releaseWebhookClaim,
} = require('./webhookEventClaim');
const {
    claimOutboxTask,
    assertOutboxLeaseHeld,
    finalizeOutboxTask,
} = require('./outboxLease');
const {
    getNetbankingBankCatalog,
    lookupNetbankingBankName,
    normalizeNetbankingBankCode,
    resolveNetbankingBank,
} = require('./netbankingCatalog');
const { getPaymentCapabilities } = require('./paymentCapabilities');
const { resolvePaymentMarketContext } = require('./paymentMarketCatalog');
const { flags } = require('../../config/paymentFlags');
const { verifyPaymentChallengeToken } = require('../../utils/paymentChallengeToken');
const {
    isEnabled: isEmergencyFlagEnabled,
    isConfigStoreReady: isEmergencyConfigStoreReady,
    requirePaymentAllowed,
} = require('../emergencyControlService');
const logger = require('../../utils/logger');
const { withCronMonitor } = require('../../utils/sentry');

const ESCROW_PAYMENT_PURPOSE = 'marketplace_escrow';

const appendPaymentEvent = async ({
    eventId = makeEventId('evt'),
    intentId,
    source,
    type,
    payload,
    session = null,
}) => {
    const payloadHash = hashPayload(payload);
    const doc = {
        eventId,
        intentId,
        source,
        type,
        payloadHash,
        payload,
        receivedAt: new Date(),
    };
    if (!session) {
        return PaymentEvent.create(doc);
    }
    const [created] = await PaymentEvent.create([doc], { session });
    return created;
};

const isDuplicateEventKeyError = (error) => (
    error?.code === 11000
    || (Array.isArray(error?.writeErrors) && error.writeErrors.some((entry) => entry?.code === 11000))
);

const ensurePaymentsEnabled = async () => {
    if (!flags.paymentsEnabled) {
        throw new AppError('Payments are currently disabled', 503);
    }
    if (process.env.NODE_ENV === 'test' && !isEmergencyConfigStoreReady()) {
        return;
    }
    await requirePaymentAllowed();
};

const PAYMENT_FX_SETTLEMENT_TOLERANCE_PCT = (() => {
    const raw = Number.parseFloat(String(process.env.PAYMENT_FX_SETTLEMENT_TOLERANCE_PCT || '5'));
    if (!Number.isFinite(raw) || raw < 0) return 5;
    return Math.min(raw, 25);
})();

// SECURITY (BUG-R2-C1-A2-H1): the tolerance is one-sided. A provider settling
// ABOVE the expected base amount costs the merchant nothing, so that direction
// keeps the generous configured window. Settling BELOW it is the only direction
// an attacker can time for profit, so it gets its own, far tighter cap. The old
// symmetric 5% default let a buyer settle up to 5% light and still book as fully
// paid, which is a direct, repeatable transfer out of the merchant's balance.
// Operators can tune this without touching the over-settlement window.
const PAYMENT_FX_SETTLEMENT_UNDER_TOLERANCE_PCT = (() => {
    const raw = Number.parseFloat(String(process.env.PAYMENT_FX_SETTLEMENT_UNDER_TOLERANCE_PCT || '1'));
    if (!Number.isFinite(raw) || raw < 0) return 1;
    return Math.min(raw, Math.min(PAYMENT_FX_SETTLEMENT_TOLERANCE_PCT, 25));
})();

const hasBasePricingSnapshot = (intent = {}) => (
    Boolean(String(intent?.fxTimestamp || '').trim())
    || Boolean(intent?.metadata?.pricingLock)
    || Number(intent?.baseAmount || 0) > 0
    || Number(intent?.settlementAmount || 0) > 0
);

const hasPresentmentPricingSnapshot = (intent = {}) => (
    Boolean(String(intent?.fxTimestamp || '').trim())
    || Boolean(intent?.metadata?.pricingLock)
    || Number(intent?.displayAmount || 0) > 0
);

const getIntentSettlementCurrency = (intent = {}) => (
    normalizeCurrencyCode(intent?.settlementCurrency || intent?.currency || 'INR')
);

const getIntentSettlementAmount = (intent = {}) => (
    roundCurrency(
        Number(intent?.settlementAmount ?? intent?.amount ?? 0),
        getIntentSettlementCurrency(intent)
    )
);

const getIntentPresentmentCurrency = (intent = {}) => (
    normalizeCurrencyCode(
        hasPresentmentPricingSnapshot(intent)
            ? (intent?.displayCurrency || intent?.currency || intent?.settlementCurrency || 'INR')
            : (intent?.currency || intent?.settlementCurrency || 'INR')
    )
);

const getIntentPresentmentAmount = (intent = {}) => (
    roundCurrency(
        Number(
            hasPresentmentPricingSnapshot(intent)
                ? (intent?.displayAmount ?? intent?.amount ?? intent?.settlementAmount ?? 0)
                : (intent?.amount ?? intent?.settlementAmount ?? 0)
        ),
        getIntentPresentmentCurrency(intent)
    )
);

const getVerifiedSettlementAmount = (intent = {}) => {
    const providerBaseCurrency = normalizeCurrencyCode(
        intent?.providerBaseCurrency || intent?.metadata?.providerSettlement?.currency || ''
    );
    const settlementCurrency = getIntentSettlementCurrency(intent);
    const providerBaseAmount = Number(
        intent?.providerBaseAmount ?? intent?.metadata?.providerSettlement?.amount ?? NaN
    );

    if (
        providerBaseCurrency
        && providerBaseCurrency === settlementCurrency
        && Number.isFinite(providerBaseAmount)
        && providerBaseAmount >= 0
    ) {
        return roundCurrency(providerBaseAmount, settlementCurrency);
    }

    return getIntentSettlementAmount(intent);
};

const assertPresentmentQuoteMatchesIntent = ({
    intent,
    presentmentTotalPrice,
    presentmentCurrency,
}) => {
    if (presentmentTotalPrice === undefined || presentmentTotalPrice === null) return;

    if (diff(getIntentPresentmentAmount(intent), presentmentTotalPrice) > 0.01) {
        throw new AppError('Payment presentment amount mismatch with latest quote', 409);
    }

    const normalizedCurrency = normalizeCurrencyCode(presentmentCurrency || intent.currency || 'INR');
    if (normalizedCurrency !== getIntentPresentmentCurrency(intent)) {
        throw new AppError('Payment presentment currency mismatch with latest quote', 409);
    }
};

const assertSettlementWithinTolerance = ({
    expectedAmount,
    actualAmount,
    currency,
    failureMessage,
    underSettlementFailureMessage,
}) => {
    const normalizedCurrency = normalizeCurrencyCode(currency || 'INR');
    const expected = roundCurrency(expectedAmount, normalizedCurrency);
    const actual = roundCurrency(actualAmount, normalizedCurrency);
    if (expected <= 0 || actual <= 0) return;

    // Only the under-settlement direction can be timed for profit, so it is the
    // only direction that gets the tight window. See
    // PAYMENT_FX_SETTLEMENT_UNDER_TOLERANCE_PCT.
    const underSettled = actual < expected;
    const tolerancePct = underSettled
        ? PAYMENT_FX_SETTLEMENT_UNDER_TOLERANCE_PCT
        : PAYMENT_FX_SETTLEMENT_TOLERANCE_PCT;
    const allowedVariance = Math.max(
        0.01,
        roundCurrency((expected * tolerancePct) / 100, normalizedCurrency)
    );

    if (diff(expected, actual) > allowedVariance) {
        throw new AppError(
            (underSettled ? underSettlementFailureMessage : null)
                || failureMessage
                || `Provider settlement variance exceeds the allowed ${tolerancePct}% threshold`,
            409
        );
    }
};

const registerConfirmFailure = async ({
    intent,
    reason,
    providerOrderId = '',
    providerPaymentId = '',
}) => {
    const current = buildSecurityState(intent);
    const failedConfirmAttempts = current.failedConfirmAttempts + 1;
    const totalConfirmFailures = current.totalConfirmFailures + 1;

    const shouldLock = failedConfirmAttempts >= PAYMENT_SECURITY_MAX_CONFIRM_FAILURES;
    const lockedUntil = shouldLock
        ? new Date(Date.now() + (PAYMENT_SECURITY_CONFIRM_LOCK_MINUTES * 60 * 1000))
        : null;

    setSecurityState(intent, {
        failedConfirmAttempts: shouldLock ? 0 : failedConfirmAttempts,
        totalConfirmFailures,
        lastConfirmFailedAt: new Date().toISOString(),
        lastConfirmFailureReason: String(reason || 'unknown_failure'),
        lockedUntil: lockedUntil ? lockedUntil.toISOString() : null,
    });

    intent.attemptCount = Number(intent.attemptCount || 0) + 1;
    await intent.save();

    try {
        await appendPaymentEvent({
            intentId: intent.intentId,
            source: 'api',
            type: 'intent.confirm_failed',
            payload: {
                reason,
                providerOrderId,
                providerPaymentId,
                failedConfirmAttempts: shouldLock ? PAYMENT_SECURITY_MAX_CONFIRM_FAILURES : failedConfirmAttempts,
                totalConfirmFailures,
                lockedUntil: lockedUntil ? lockedUntil.toISOString() : null,
            },
        });
    } catch (eventError) {
        logger.warn('payment.confirm_failure_event_failed', {
            intentId: intent.intentId,
            reason,
            error: eventError.message,
        });
    }
};

const normalizeRazorpayWalletCode = (value = '') => (
    String(value || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '')
);

const buildRazorpayDisplayConfig = ({ blockName, instruments = [], showDefaultBlocks = false }) => {
    const filteredInstruments = instruments.filter((instrument) => instrument?.method);
    if (filteredInstruments.length === 0) return null;

    return {
        display: {
            blocks: {
                saved_method: {
                    name: blockName,
                    instruments: filteredInstruments,
                },
            },
            sequence: ['block.saved_method'],
            preferences: {
                show_default_blocks: Boolean(showDefaultBlocks),
            },
        },
    };
};

const resolveRazorpaySavedMethodCheckout = ({ savedMethod = null, paymentMethod, paymentContext = {} }) => {
    const type = String(savedMethod?.type || '').trim().toLowerCase();
    const provider = String(savedMethod?.provider || '').trim().toLowerCase();
    const normalizedMethod = normalizeMethod(paymentMethod);
    const prefill = {};
    let config = null;
    let reuseMode = '';

    if (provider && provider !== 'razorpay') {
        return { prefill, config, reuseMode };
    }

    if (normalizedMethod === 'UPI' && type === 'upi') {
        prefill.method = 'upi';
        config = buildRazorpayDisplayConfig({
            blockName: 'Continue with saved UPI',
            instruments: [{ method: 'upi' }],
        });
        reuseMode = 'saved_upi_preferred';
    } else if (normalizedMethod === 'WALLET' && type === 'wallet') {
        const walletCode = normalizeRazorpayWalletCode(
            savedMethod?.metadata?.walletCode || savedMethod?.providerMethodId || savedMethod?.brand
        );
        prefill.method = 'wallet';
        config = buildRazorpayDisplayConfig({
            blockName: walletCode ? `Continue with ${savedMethod?.brand || walletCode}` : 'Continue with saved wallet',
            instruments: [{
                method: 'wallet',
                ...(walletCode ? { wallets: [walletCode] } : {}),
            }],
        });
        reuseMode = walletCode ? 'saved_wallet_instrument' : 'saved_wallet_preferred';
    } else if (normalizedMethod === 'CARD' && type === 'card') {
        const customerId = String(
            savedMethod?.metadata?.razorpayCustomerId || savedMethod?.metadata?.customerId || ''
        ).trim();
        prefill.method = 'card';
        config = buildRazorpayDisplayConfig({
            blockName: 'Continue with saved card',
            instruments: [{ method: 'card' }],
            showDefaultBlocks: true,
        });
        return {
            prefill,
            config,
            reuseMode: customerId ? 'saved_card_customer' : 'saved_card_preferred',
            customerId,
            rememberCustomer: Boolean(customerId),
        };
    }

    if (normalizedMethod === 'NETBANKING') {
        const preferredBankCode = normalizeNetbankingBankCode(
            paymentContext?.netbanking?.bankCode
                || savedMethod?.metadata?.bankCode
                || savedMethod?.providerMethodId
        );
        if (preferredBankCode) {
            prefill.method = 'netbanking';
            const preferredBankName = lookupNetbankingBankName(
                preferredBankCode,
                paymentContext?.netbanking?.bankName || savedMethod?.metadata?.bankName || savedMethod?.brand
            );
            config = buildRazorpayDisplayConfig({
                blockName: `Continue with ${preferredBankName}`,
                instruments: [{
                    method: 'netbanking',
                    banks: [preferredBankCode],
                }],
            });
            reuseMode = savedMethod?._id ? 'saved_netbanking_bank' : 'selected_netbanking_bank';
        }
    }

    return { prefill, config, reuseMode };
};

const buildCheckoutPayload = ({
    provider,
    providerOrder,
    providerOrderId,
    amount,
    currency,
    user,
    paymentMethod,
    paymentContext = {},
    savedMethod = null,
}) => {
    if (provider && typeof provider.buildCheckoutPayload === 'function') {
        return provider.buildCheckoutPayload({
            providerOrder,
            providerOrderId,
            amount,
            currency,
            user,
            paymentMethod,
            paymentContext,
            savedMethod,
        });
    }

    if (!process.env.RAZORPAY_KEY_ID) {
        throw new AppError('Razorpay checkout key is not configured on the server', 503);
    }

    const checkoutPayload = {
        key: process.env.RAZORPAY_KEY_ID,
        orderId: providerOrderId,
        amount,
        currency,
        name: 'Aura Marketplace',
        description: 'Aura Secure Checkout',
        prefill: {
            name: user?.name || '',
            email: user?.email || '',
            contact: user?.phone || '',
        },
        theme: { color: '#06b6d4' },
        notes: {
            marketCountryCode: paymentContext?.market?.countryCode || '',
            marketCurrency: paymentContext?.market?.currency || '',
            settlementCurrency: paymentContext?.market?.settlementCurrency || currency,
        },
    };

    const razorpaySavedCheckout = resolveRazorpaySavedMethodCheckout({
        savedMethod,
        paymentMethod,
        paymentContext,
    });
    checkoutPayload.prefill = {
        ...checkoutPayload.prefill,
        ...razorpaySavedCheckout.prefill,
    };
    if (razorpaySavedCheckout.config) {
        checkoutPayload.config = razorpaySavedCheckout.config;
    }
    if (razorpaySavedCheckout.customerId) {
        checkoutPayload.customer_id = razorpaySavedCheckout.customerId;
    }
    if (razorpaySavedCheckout.rememberCustomer) {
        checkoutPayload.remember_customer = true;
    }
    if (razorpaySavedCheckout.reuseMode) {
        checkoutPayload.savedMethodReuse = {
            mode: razorpaySavedCheckout.reuseMode,
            methodId: String(savedMethod?._id || ''),
            type: String(savedMethod?.type || ''),
            providerMethodId: String(savedMethod?.providerMethodId || ''),
        };
        checkoutPayload.notes.savedMethodReuse = razorpaySavedCheckout.reuseMode;
    }

    return checkoutPayload;
};

const normalizeSavedBankPreference = (savedMethod = {}) => {
    if (String(savedMethod?.type || '').trim().toLowerCase() !== 'bank') return null;

    const bankCode = normalizeNetbankingBankCode(
        savedMethod?.metadata?.bankCode || savedMethod?.providerMethodId
    );
    if (!bankCode) return null;

    return {
        bankCode,
        bankName: lookupNetbankingBankName(bankCode, savedMethod?.metadata?.bankName || savedMethod?.brand),
        source: 'saved_method',
        savedMethodId: String(savedMethod?._id || ''),
        isDefault: Boolean(savedMethod?.isDefault),
    };
};

const decorateStoredPaymentMethod = (method = {}) => {
    if (String(method?.type || '').trim().toLowerCase() !== 'bank') {
        return method;
    }

    const bankCode = normalizeNetbankingBankCode(method?.metadata?.bankCode || method?.providerMethodId);
    if (!bankCode) return method;

    const bankName = lookupNetbankingBankName(bankCode, method?.metadata?.bankName || method?.brand);
    return {
        ...method,
        brand: bankName,
        metadata: {
            ...(method.metadata || {}),
            bankCode,
            bankName,
        },
    };
};

const annotateBankCatalogEntries = (banks = [], savedBanks = []) => {
    const savedByCode = new Map(savedBanks.map((bank) => [bank.bankCode, bank]));

    return (banks || []).map((bank) => {
        const savedBank = savedByCode.get(bank.code);
        return {
            ...bank,
            isSaved: Boolean(savedBank),
            isDefaultSaved: Boolean(savedBank?.isDefault),
            savedMethodId: savedBank?.savedMethodId || '',
        };
    });
};

const buildOrderClaimReuseFilter = (lockKey) => {
    const staleLockCutoff = new Date(Date.now() - (PAYMENT_ORDER_CLAIM_LOCK_MINUTES * 60 * 1000));

    return [
        { 'orderClaim.state': 'none' },
        { 'orderClaim.state': 'locked', 'orderClaim.key': lockKey },
        {
            'orderClaim.state': 'locked',
            $or: [
                { 'orderClaim.lockedAt': { $lte: staleLockCutoff } },
                { 'orderClaim.lockedAt': null },
                { 'orderClaim.lockedAt': { $exists: false } },
            ],
        },
    ];
};

const resolveIntentPaymentContext = async ({
    paymentMethod,
    paymentContext = {},
    savedMethod = null,
    provider = null,
}) => {
    if (paymentMethod !== 'NETBANKING') {
        return {};
    }

    const requestedBankCode = normalizeNetbankingBankCode(paymentContext?.netbanking?.bankCode);
    const savedBank = normalizeSavedBankPreference(savedMethod);

    if (requestedBankCode && savedBank?.bankCode && requestedBankCode !== savedBank.bankCode) {
        throw new AppError('Selected netbanking bank does not match the saved bank preference', 409);
    }

    const resolvedBankCode = requestedBankCode || savedBank?.bankCode;
    if (!resolvedBankCode) {
        throw new AppError('Select a supported netbanking bank before continuing', 400);
    }

    const catalog = await getNetbankingBankCatalog({
        provider,
        allowFallback: false,
    });
    const providerBank = resolveNetbankingBank(catalog, resolvedBankCode);
    if (!providerBank) {
        throw new AppError('Selected bank is not available for netbanking right now', 409);
    }

    return {
        netbanking: {
            bankCode: providerBank.code,
            bankName: providerBank.name,
            source: savedBank?.bankCode === providerBank.code ? 'saved_method' : (paymentContext?.netbanking?.source || 'catalog'),
        },
    };
};

const normalizeProviderMethodSnapshot = (methodInfo = {}) => {
    if (String(methodInfo.type || '').trim().toLowerCase() !== 'bank') {
        return methodInfo;
    }

    const bankCode = normalizeNetbankingBankCode(methodInfo.bankCode || methodInfo.providerMethodId);
    const bankName = lookupNetbankingBankName(bankCode, methodInfo.bankName || methodInfo.brand);
    return {
        ...methodInfo,
        bankCode,
        bankName,
        brand: bankName || methodInfo.brand || bankCode,
        providerMethodId: bankCode || methodInfo.providerMethodId || '',
    };
};

const createPaymentIntent = async ({
    user,
    quotePayload,
    quoteSnapshot,
    paymentMethod,
    savedMethodId,
    paymentContext = {},
    deviceContext = {},
    requestMeta = {},
}) => {
    await ensurePaymentsEnabled();

    const normalizedMethod = normalizeMethod(paymentMethod);
    if (!DIGITAL_METHODS.includes(normalizedMethod)) {
        throw new AppError('Payment intent can only be created for digital methods', 400);
    }

    const activeIntentsCount = await PaymentIntent.countDocuments({
        user: user._id,
        order: null,
        status: {
            $in: [
                PAYMENT_STATUSES.CREATED,
                PAYMENT_STATUSES.CHALLENGE_PENDING,
                PAYMENT_STATUSES.AUTHORIZED,
            ],
        },
        expiresAt: { $gt: new Date() },
    });

    if (activeIntentsCount >= PAYMENT_SECURITY_MAX_ACTIVE_INTENTS) {
        throw new AppError(
            `Too many active payment intents. Complete or wait for existing intents before creating a new one.`,
            429
        );
    }

    const quote = await buildOrderQuote(
        { ...quotePayload, paymentMethod: normalizedMethod },
        {
            checkStock: true,
            market: requestMeta.market || null,
            userId: user._id,
        }
    );
    assertQuoteMatches(quoteSnapshot, quote.pricing);

    let savedMethod = null;
    if (savedMethodId && flags.paymentSavedMethodsEnabled) {
        savedMethod = await PaymentMethod.findOne({ _id: savedMethodId, user: user._id, status: 'active' }).lean();
        if (!savedMethod) {
            throw new AppError('Saved payment method is invalid', 400);
        }
        const expectedSavedType = mapPaymentMethodToProviderType(normalizedMethod);
        if (expectedSavedType && String(savedMethod.type || '').trim().toLowerCase() !== expectedSavedType) {
            throw new AppError('Saved payment method does not match the selected payment rail', 400);
        }
    }

    const risk = await assessFraudDecision({
        action: 'payment_intent',
        user,
        userId: user._id,
        amount: quote.pricing.totalPrice,
        deviceContext,
        requestMeta,
        shippingAddress: quote.normalized.shippingAddress,
        mode: flags.paymentRiskMode,
        subject: { type: 'checkout', id: quote.normalized.cartVersion || quote.normalized.checkoutSource || '' },
        metadata: {
            checkoutSource: quote.normalized.checkoutSource,
            paymentMethod: normalizedMethod,
            couponCode: quote.normalized.couponCode,
            savedMethod: Boolean(savedMethodId),
        },
    });

    if (risk.blocked) {
        throw new AppError('Payment blocked by risk policy. Try COD or contact support.', 403);
    }

    const chargeAmount = roundCurrency(
        quote.pricing.displayAmount ?? quote.pricing.charge?.amount ?? quote.pricing.totalPrice,
        quote.pricing.displayCurrency || quote.pricing.presentmentCurrency || quote.pricing.settlementCurrency || 'INR'
    );
    const chargeCurrency = normalizeCurrencyCode(
        quote.pricing.displayCurrency || quote.pricing.presentmentCurrency || quote.pricing.settlementCurrency || 'INR'
    );
    const baseAmount = roundCurrency(
        quote.pricing.baseAmount ?? quote.pricing.totalPrice,
        quote.pricing.baseCurrency || quote.pricing.settlementCurrency || 'INR'
    );
    const baseCurrency = normalizeCurrencyCode(
        quote.pricing.baseCurrency || quote.pricing.settlementCurrency || 'INR'
    );
    const settlementAmount = roundCurrency(
        quote.pricing.settlementAmount ?? quote.pricing.totalPrice,
        quote.pricing.settlementCurrency || 'INR'
    );
    const settlementCurrency = normalizeCurrencyCode(quote.pricing.settlementCurrency || 'INR');

    const provider = await getPaymentProvider({
        gatewayId: savedMethod?.provider || '',
        amount: chargeAmount,
        currency: chargeCurrency,
        paymentMethod: normalizedMethod,
        bin: String(requestMeta.cardBin || ''),
        userId: user._id,
    });
    const capabilities = await getPaymentCapabilities({ provider, allowFallback: true });
    const resolvedMarketContext = resolvePaymentMarketContext({
        paymentMethod: normalizedMethod,
        paymentContext: {
            ...paymentContext,
            market: {
                countryCode: quote.pricing.market?.countryCode,
                currency: chargeCurrency,
            },
        },
        capabilities,
    });
    const resolvedPaymentContext = await resolveIntentPaymentContext({
        paymentMethod: normalizedMethod,
        paymentContext,
        savedMethod,
        provider,
    });
    const finalPaymentContext = {
        ...resolvedPaymentContext,
        market: resolvedMarketContext.market,
    };
    const intentId = makeIntentId();
    const providerOrder = await provider.createOrder({
        amount: chargeAmount,
        currency: chargeCurrency,
        receipt: intentId,
        paymentMethod: normalizedMethod,
        savedMethod,
        notes: {
            intentId,
            userId: String(user._id),
            checkoutSource: quote.normalized.checkoutSource,
            paymentMethod: normalizedMethod,
            savedMethodId: savedMethod?._id ? String(savedMethod._id) : '',
            netbankingBankCode: resolvedPaymentContext?.netbanking?.bankCode || '',
            marketCountryCode: resolvedMarketContext.market.countryCode,
            marketCurrency: resolvedMarketContext.market.currency,
            settlementAmount: String(settlementAmount),
            settlementCurrency,
        },
    });

    const challengeRequired = flags.paymentChallengeEnabled && risk.challengeRequired;
    const intentStatus = challengeRequired ? PAYMENT_STATUSES.CHALLENGE_PENDING : PAYMENT_STATUSES.CREATED;
    const expiresAt = new Date(Date.now() + (INTENT_EXPIRY_MINUTES * 60 * 1000));
    const intentMinorUnits = buildPaymentIntentMinorUnits({
        amount: chargeAmount,
        currency: chargeCurrency,
        baseAmount,
        baseCurrency,
        displayAmount: chargeAmount,
        displayCurrency: chargeCurrency,
        settlementAmount,
        settlementCurrency,
    });

    const intent = await PaymentIntent.create({
        intentId,
        user: user._id,
        provider: provider.name,
        routingInsights: provider.routingInsights || null,
        providerOrderId: providerOrder.id,
        amount: chargeAmount,
        currency: chargeCurrency,
        amountMinor: intentMinorUnits.amountMinor,
        baseAmount,
        baseCurrency,
        baseAmountMinor: intentMinorUnits.baseAmountMinor,
        displayAmount: chargeAmount,
        displayCurrency: chargeCurrency,
        displayAmountMinor: intentMinorUnits.displayAmountMinor,
        fxRateLocked: Number(quote.pricing.fxRateLocked || 1),
        fxTimestamp: quote.pricing.fxTimestamp || new Date().toISOString(),
        settlementAmount,
        settlementAmountMinor: intentMinorUnits.settlementAmountMinor,
        marketCountryCode: resolvedMarketContext.market.countryCode,
        marketCurrency: resolvedMarketContext.market.currency,
        settlementCurrency,
        providerBaseAmountMinor: intentMinorUnits.providerBaseAmountMinor,
        method: normalizedMethod,
        status: intentStatus,
        riskSnapshot: {
            score: risk.score,
            decision: risk.strictDecision,
            factors: risk.factors,
            mode: risk.mode,
        },
        challenge: {
            required: challengeRequired,
            status: challengeRequired ? 'pending' : 'none',
            verifiedAt: null,
        },
        orderClaim: {
            state: 'none',
            key: '',
            lockedAt: null,
        },
        expiresAt,
        metadata: {
            quotePayload,
            quoteSnapshot,
            shippingAddress: quote.normalized.shippingAddress,
            deliveryOption: quote.normalized.deliveryOption,
            deliverySlot: quote.normalized.deliverySlot,
            couponCode: quote.normalized.couponCode,
            checkoutSource: quote.normalized.checkoutSource,
            // Raw request signals stay out of the money collection: only the
            // truncated hashes used by risk/fraud lookups are persisted
            // (same representation as FraudDecision.requestMeta).
            ipHash: hashSignalValue(requestMeta.ip),
            userAgentHash: hashSignalValue(requestMeta.userAgent),
            deviceContext,
            savedMethodId: savedMethodId || '',
            paymentContext: finalPaymentContext,
            market: resolvedMarketContext.market,
            charge: quote.pricing.charge || null,
            pricingLock: {
                baseAmount,
                baseCurrency,
                displayAmount: chargeAmount,
                displayCurrency: chargeCurrency,
                fxRateLocked: Number(quote.pricing.fxRateLocked || 1),
                fxTimestamp: quote.pricing.fxTimestamp || new Date().toISOString(),
                settlementAmount,
                settlementCurrency,
            },
            netbanking: resolvedPaymentContext?.netbanking || null,
            securityLayer: {
                failedConfirmAttempts: 0,
                totalConfirmFailures: 0,
                lastConfirmFailedAt: null,
                lastConfirmFailureReason: '',
                lockedUntil: null,
            },
        },
    });

    await appendPaymentEvent({
        intentId,
        source: 'api',
        type: 'intent.created',
        payload: {
            providerOrderId: providerOrder.id,
            amount: chargeAmount,
            currency: chargeCurrency,
            settlementAmount,
            settlementCurrency,
            risk,
        },
    });

    return {
        intentId: intent.intentId,
        provider: provider.name,
        providerOrderId: intent.providerOrderId,
        amount: intent.amount,
        currency: intent.currency,
        baseAmount: intent.baseAmount,
        baseCurrency: intent.baseCurrency,
        displayAmount: intent.displayAmount,
        displayCurrency: intent.displayCurrency,
        fxRateLocked: intent.fxRateLocked,
        fxTimestamp: intent.fxTimestamp,
        settlementAmount: intent.settlementAmount,
        settlementCurrency: intent.settlementCurrency,
        status: intent.status,
        riskDecision: risk.strictDecision,
        challengeRequired,
        paymentContext: finalPaymentContext,
        marketContext: resolvedMarketContext.market,
        checkoutPayload: buildCheckoutPayload({
            provider,
            providerOrder,
            providerOrderId: intent.providerOrderId,
            amount: chargeAmount,
            currency: chargeCurrency,
            user,
            paymentMethod: normalizedMethod,
            paymentContext: finalPaymentContext,
            savedMethod,
        }),
    };
};

const markChallengeVerified = async ({ userId, userPhone, intentId, challengeToken }) => {
    const intent = await PaymentIntent.findOne({ intentId, user: userId });
    if (!intent) throw new AppError('Payment intent not found', 404);
    if (!intent.challenge?.required) {
        return {
            intentId: intent.intentId,
            challengeRequired: false,
            status: intent.status,
        };
    }

    const tokenPayload = verifyPaymentChallengeToken(challengeToken);
    if (String(tokenPayload.sub) !== String(userId)) {
        throw new AppError('Challenge token does not belong to this user', 403);
    }
    if (String(tokenPayload.phone || '') !== String(userPhone || '')) {
        throw new AppError('Challenge token phone mismatch', 403);
    }
    if (tokenPayload.intentId && String(tokenPayload.intentId) !== String(intentId)) {
        throw new AppError('Challenge token does not match this payment intent', 403);
    }

    intent.challenge.status = 'verified';
    intent.challenge.verifiedAt = new Date();
    if (intent.status === PAYMENT_STATUSES.CHALLENGE_PENDING) {
        intent.status = PAYMENT_STATUSES.CREATED;
    }
    await intent.save();

    await appendPaymentEvent({
        intentId,
        source: 'api',
        type: 'challenge.verified',
        payload: { userId: String(userId) },
    });

    return {
        intentId: intent.intentId,
        challengeRequired: true,
        status: intent.status,
    };
};

const withSessionOptions = (session, options = {}) => (session ? { ...options, session } : options);

const assertIntentNotLinkedToCancelledOrder = async (intent, session = null) => {
    if (!intent?.order) return;

    const query = Order.findOne({
        _id: intent.order,
        $or: [
            { orderStatus: 'cancelled' },
            { cancelledAt: { $exists: true, $ne: null } },
        ],
    }).select('_id');
    if (session) query.session(session);
    const cancelledOrder = await query.lean();

    if (cancelledOrder) {
        throw new AppError('Cannot confirm payment for a cancelled order', 409);
    }
};

const confirmPaymentIntent = async ({
    userId,
    intentId,
    providerPaymentId,
    providerOrderId,
    providerSignature,
}) => {
    await ensurePaymentsEnabled();

    const intent = await PaymentIntent.findOne({ intentId, user: userId });
    if (!intent) throw new AppError('Payment intent not found', 404);
    await assertIntentNotLinkedToCancelledOrder(intent);

    const cleanPaymentId = String(providerPaymentId || '').trim();
    const cleanOrderId = String(providerOrderId || '').trim();
    const cleanSignature = String(providerSignature || '').trim();

    if (isIntentExpired(intent)) {
        intent.status = PAYMENT_STATUSES.EXPIRED;
        await intent.save();
        throw new AppError('Payment intent expired. Please retry payment.', 409);
    }

    assertConfirmNotLocked(intent);

    if (Number(intent.attemptCount || 0) >= PAYMENT_SECURITY_MAX_CONFIRM_ATTEMPTS) {
        const lockedUntil = new Date(Date.now() + (PAYMENT_SECURITY_CONFIRM_LOCK_MINUTES * 60 * 1000));
        setSecurityState(intent, {
            failedConfirmAttempts: 0,
            lastConfirmFailedAt: new Date().toISOString(),
            lastConfirmFailureReason: 'max_confirm_attempts_exceeded',
            lockedUntil: lockedUntil.toISOString(),
        });
        await intent.save();
        throw new AppError(
            `Maximum confirmation attempts reached for this payment intent. Retry after ${PAYMENT_SECURITY_CONFIRM_LOCK_MINUTES} minutes.`,
            429
        );
    }

    if (intent.challenge?.required && intent.challenge.status !== 'verified') {
        throw new AppError('Payment challenge must be verified before confirmation', 403);
    }

    if (cleanOrderId !== intent.providerOrderId) {
        await registerConfirmFailure({
            intent,
            reason: 'provider_order_mismatch',
            providerOrderId: cleanOrderId,
            providerPaymentId: cleanPaymentId,
        });
        throw new AppError('Payment order mismatch', 400);
    }

    if ([PAYMENT_STATUSES.AUTHORIZED, PAYMENT_STATUSES.CAPTURED].includes(intent.status)) {
        if (intent.providerPaymentId && cleanPaymentId && intent.providerPaymentId !== cleanPaymentId) {
            throw new AppError('Payment intent already confirmed with a different payment reference', 409);
        }

        return {
            intentId: intent.intentId,
            status: intent.status,
            authorizedAt: intent.authorizedAt,
            riskDecision: intent.riskSnapshot?.decision || 'allow',
            providerMethod: intent.metadata?.providerMethodSnapshot || null,
            baseAmount: Number(intent.baseAmount ?? intent.settlementAmount ?? 0),
            baseCurrency: intent.baseCurrency || intent.settlementCurrency || 'INR',
            displayAmount: getIntentPresentmentAmount(intent),
            displayCurrency: getIntentPresentmentCurrency(intent),
            settlementAmount: getIntentSettlementAmount(intent),
            settlementCurrency: getIntentSettlementCurrency(intent),
        };
    }

    const duplicatePaymentRef = await PaymentIntent.findOne({
        _id: { $ne: intent._id },
        provider: intent.provider,
        providerPaymentId: cleanPaymentId,
    }).select('intentId user').lean();

    if (duplicatePaymentRef) {
        await registerConfirmFailure({
            intent,
            reason: 'payment_reference_replay_detected',
            providerOrderId: cleanOrderId,
            providerPaymentId: cleanPaymentId,
        });
        throw new AppError('Payment reference replay detected. Transaction blocked.', 409);
    }

    const provider = await getPaymentProvider({
        gatewayId: intent.provider,
        amount: intent.amount,
        currency: intent.currency,
        paymentMethod: intent.method,
        userId: intent.user,
    });
    const verified = provider.verifySignature({
        orderId: cleanOrderId,
        paymentId: cleanPaymentId,
        signature: cleanSignature,
    });
    if (!verified) {
        await registerConfirmFailure({
            intent,
            reason: 'invalid_signature',
            providerOrderId: cleanOrderId,
            providerPaymentId: cleanPaymentId,
        });
        throw new AppError('Invalid payment signature', 400);
    }

    let payment;
    try {
        payment = await provider.fetchPayment(cleanPaymentId);
    } catch (error) {
        await registerConfirmFailure({
            intent,
            reason: 'provider_fetch_failed',
            providerOrderId: cleanOrderId,
            providerPaymentId: cleanPaymentId,
        });
        throw new AppError('Unable to verify payment with provider right now. Please retry.', 502);
    }

    const status = String(payment.status || '').toLowerCase();
    if (!['captured', 'authorized'].includes(status)) {
        await registerConfirmFailure({
            intent,
            reason: `provider_status_${status || 'unknown'}`,
            providerOrderId: cleanOrderId,
            providerPaymentId: cleanPaymentId,
        });
        throw new AppError(`Provider returned non-authorized status: ${status || 'unknown'}`, 409);
    }

    const nextStatus = status === 'captured' ? PAYMENT_STATUSES.CAPTURED : PAYMENT_STATUSES.AUTHORIZED;

    const methodInfo = normalizeProviderMethodSnapshot(provider.parsePaymentMethod(payment));
    const amountInfo = typeof provider.parsePaymentAmounts === 'function'
        ? provider.parsePaymentAmounts(payment)
        : {
            amount: intent.amount,
            currency: intent.currency,
            baseAmount: null,
            baseCurrency: '',
        };
    const providerConfirmedMethod = mapProviderTypeToPaymentMethod(methodInfo.type);
    if (providerConfirmedMethod !== intent.method) {
        await registerConfirmFailure({
            intent,
            reason: `provider_method_mismatch:${providerConfirmedMethod || 'unknown'}`,
            providerOrderId: cleanOrderId,
            providerPaymentId: cleanPaymentId,
        });
        throw new AppError('Provider payment method does not match the selected checkout method', 409);
    }

    if (amountInfo.currency !== getIntentPresentmentCurrency(intent) || diff(amountInfo.amount, getIntentPresentmentAmount(intent)) > 0.01) {
        await registerConfirmFailure({
            intent,
            reason: 'provider_amount_mismatch',
            providerOrderId: cleanOrderId,
            providerPaymentId: cleanPaymentId,
        });
        throw new AppError('Provider payment amount does not match the locked checkout amount', 409);
    }

    if (
        getIntentPresentmentCurrency(intent) !== getIntentSettlementCurrency(intent)
        && (!amountInfo.baseCurrency || amountInfo.baseAmount === null)
    ) {
        await registerConfirmFailure({
            intent,
            reason: 'provider_settlement_missing',
            providerOrderId: cleanOrderId,
            providerPaymentId: cleanPaymentId,
        });
        throw new AppError('Provider did not return settlement conversion details for this international payment', 409);
    }

    const expectedBankCode = normalizeNetbankingBankCode(
        intent.metadata?.paymentContext?.netbanking?.bankCode || intent.metadata?.netbanking?.bankCode
    );
    if (intent.method === 'NETBANKING' && expectedBankCode && methodInfo.bankCode && expectedBankCode !== methodInfo.bankCode) {
        await registerConfirmFailure({
            intent,
            reason: `provider_bank_mismatch:${methodInfo.bankCode}`,
            providerOrderId: cleanOrderId,
            providerPaymentId: cleanPaymentId,
        });
        throw new AppError('Provider bank does not match the selected netbanking bank', 409);
    }

    if (amountInfo.baseCurrency && amountInfo.baseAmount !== null) {
        if (amountInfo.baseCurrency !== getIntentSettlementCurrency(intent)) {
            await registerConfirmFailure({
                intent,
                reason: 'provider_settlement_currency_mismatch',
                providerOrderId: cleanOrderId,
                providerPaymentId: cleanPaymentId,
            });
            throw new AppError('Provider settlement currency does not match the locked settlement currency', 409);
        }
        try {
            assertSettlementWithinTolerance({
                expectedAmount: getIntentSettlementAmount(intent),
                actualAmount: amountInfo.baseAmount,
                currency: amountInfo.baseCurrency,
                failureMessage: `Provider settlement moved outside the allowed ${PAYMENT_FX_SETTLEMENT_TOLERANCE_PCT}% tolerance window`,
                underSettlementFailureMessage: `Provider settled below the locked amount by more than the allowed ${PAYMENT_FX_SETTLEMENT_UNDER_TOLERANCE_PCT}% window`,
            });
        } catch (error) {
            await registerConfirmFailure({
                intent,
                reason: 'provider_settlement_variance',
                providerOrderId: cleanOrderId,
                providerPaymentId: cleanPaymentId,
            });
            throw error;
        }
    }

    const confirmedEventId = `intent.confirmed:${intent.intentId}`;
    const confirmedEventPayload = {
        providerPaymentId: cleanPaymentId,
        providerOrderId: cleanOrderId,
        status: nextStatus,
        amount: amountInfo.amount,
        currency: amountInfo.currency,
        settlementAmount: amountInfo.baseAmount,
        settlementCurrency: amountInfo.baseCurrency || '',
        securityLayer: {
            maxAttempts: PAYMENT_SECURITY_MAX_CONFIRM_ATTEMPTS,
            maxFailures: PAYMENT_SECURITY_MAX_CONFIRM_FAILURES,
        },
    };

    const executeConfirmTransaction = () => runInMongoTransaction(async (session) => {
        const currentQuery = PaymentIntent.findOne({ _id: intent._id, user: userId });
        if (session) currentQuery.session(session);
        const current = await currentQuery;
        if (!current) throw new AppError('Payment intent not found', 404);

        // Re-check order cancellation inside the atomic boundary: the order may
        // have been cancelled while the provider verification call was in flight.
        await assertIntentNotLinkedToCancelledOrder(current, session);

        if ([PAYMENT_STATUSES.AUTHORIZED, PAYMENT_STATUSES.CAPTURED].includes(current.status)) {
            if (current.providerPaymentId && current.providerPaymentId !== cleanPaymentId) {
                throw new AppError('Payment intent already confirmed with a different payment reference', 409);
            }
            return { intent: current, replayed: true };
        }

        const confirmedAt = new Date();
        const preconditionStatus = current.status;
        const securityLayer = {
            ...buildSecurityState(current),
            failedConfirmAttempts: 0,
            lastConfirmFailedAt: null,
            lastConfirmFailureReason: '',
            lockedUntil: null,
        };
        const metadata = {
            ...(current.metadata || {}),
            providerMethodSnapshot: methodInfo,
            providerSettlement: {
                amount: amountInfo.baseAmount,
                currency: amountInfo.baseCurrency || '',
                international: Boolean(amountInfo.international),
            },
            securityLayer,
        };
        const mutation = {
            $set: {
                providerPaymentId: cleanPaymentId,
                providerMethodId: methodInfo.providerMethodId || '',
                providerBaseAmount: amountInfo.baseAmount,
                providerBaseCurrency: amountInfo.baseCurrency || '',
                status: nextStatus,
                authorizedAt: confirmedAt,
                ...(nextStatus === PAYMENT_STATUSES.CAPTURED ? { capturedAt: confirmedAt } : {}),
                metadata,
            },
            $inc: { attemptCount: 1 },
        };

        const updatedQuery = PaymentIntent.findOneAndUpdate(
            { _id: current._id, user: userId, status: preconditionStatus },
            mutation,
            { returnDocument: 'after', ...(session ? { session } : {}) }
        );
        let updated = await updatedQuery;
        if (!updated) {
            const freshQuery = PaymentIntent.findById(current._id);
            if (session) freshQuery.session(session);
            const fresh = await freshQuery;
            if (fresh && [PAYMENT_STATUSES.AUTHORIZED, PAYMENT_STATUSES.CAPTURED].includes(fresh.status)) {
                if (fresh.providerPaymentId && fresh.providerPaymentId !== cleanPaymentId) {
                    throw new AppError('Payment intent already confirmed with a different payment reference', 409);
                }
                return { intent: fresh, replayed: true };
            }
            throw new AppError('Payment intent state changed concurrently. Please retry confirmation.', 409);
        }

        if (flags.paymentSavedMethodsEnabled && methodInfo.providerMethodId) {
            const methodQuery = PaymentMethod.updateOne(
                {
                    user: userId,
                    providerMethodId: methodInfo.providerMethodId,
                },
                {
                    $set: {
                        user: userId,
                        provider: provider.name,
                        providerMethodId: methodInfo.providerMethodId,
                        type: methodInfo.type,
                        brand: methodInfo.brand,
                        last4: methodInfo.last4,
                        status: 'active',
                        metadata: methodInfo.bankCode ? {
                            bankCode: methodInfo.bankCode,
                            bankName: methodInfo.bankName || methodInfo.brand || '',
                            enrollmentSource: 'checkout',
                        } : {},
                    },
                    $setOnInsert: {
                        fingerprintHash: hashPayload(`${methodInfo.type}|${methodInfo.brand}|${methodInfo.last4}|${methodInfo.providerMethodId}`),
                        isDefault: false,
                    },
                },
                { upsert: true }
            );
            if (session) methodQuery.session(session);
            await methodQuery;
        }

        await appendPaymentEvent({
            eventId: confirmedEventId,
            intentId,
            source: 'api',
            type: 'intent.confirmed',
            payload: confirmedEventPayload,
            session,
        });

        return { intent: updated, replayed: false };
    }, { label: 'payment.confirm' });

    let confirmOutcome;
    try {
        confirmOutcome = await executeConfirmTransaction();
    } catch (error) {
        if (!isDuplicateEventKeyError(error)) throw error;
        const currentQuery = PaymentIntent.findById(intent._id);
        const current = await currentQuery;
        if (current && [PAYMENT_STATUSES.AUTHORIZED, PAYMENT_STATUSES.CAPTURED].includes(current.status)) {
            if (current.providerPaymentId && current.providerPaymentId !== cleanPaymentId) {
                throw new AppError('Payment intent already confirmed with a different payment reference', 409);
            }
            confirmOutcome = { intent: current, replayed: true };
        } else {
            confirmOutcome = await executeConfirmTransaction();
        }
    }

    const confirmedIntent = confirmOutcome.intent;
    return {
        intentId: confirmedIntent.intentId,
        status: confirmedIntent.status,
        authorizedAt: confirmedIntent.authorizedAt,
        riskDecision: confirmedIntent.riskSnapshot?.decision || 'allow',
        providerMethod: confirmedIntent.metadata?.providerMethodSnapshot || methodInfo,
        baseAmount: Number(confirmedIntent.baseAmount ?? confirmedIntent.settlementAmount ?? 0),
        baseCurrency: confirmedIntent.baseCurrency || confirmedIntent.settlementCurrency || 'INR',
        displayAmount: getIntentPresentmentAmount(confirmedIntent),
        displayCurrency: getIntentPresentmentCurrency(confirmedIntent),
        settlementAmount: getIntentSettlementAmount(confirmedIntent),
        settlementCurrency: getIntentSettlementCurrency(confirmedIntent),
    };
};

const getPaymentIntentForUser = async ({ intentId, userId, allowAdmin = false }) => {
    const filter = { intentId };
    if (!allowAdmin) filter.user = userId;

    const intent = await PaymentIntent.findOne(filter)
        .populate('user', 'name email phone')
        .populate('order', '_id totalPrice paymentState createdAt settlementCurrency settlementAmount presentmentCurrency presentmentTotalPrice')
        .lean();
    if (!intent) throw new AppError('Payment intent not found', 404);

    const events = await PaymentEvent.find({ intentId }).sort({ receivedAt: 1 }).lean();
    return { ...intent, events };
};

const validatePaymentIntentForOrder = async ({
    userId,
    paymentIntentId,
    paymentMethod,
    baseAmount,
    baseCurrency,
    displayAmount,
    displayCurrency,
    totalPrice,
    presentmentTotalPrice,
    presentmentCurrency,
    session = null,
    claimForOrder = false,
    claimKey = '',
}) => {
    const normalizedMethod = normalizeMethod(paymentMethod);
    if (!DIGITAL_METHODS.includes(normalizedMethod)) {
        return { paymentIntent: null, isPaid: false, paymentState: 'pending' };
    }

    if (!paymentIntentId) {
        throw new AppError('paymentIntentId is required for digital checkout', 400);
    }

    const findIntentQuery = PaymentIntent.findOne({ intentId: paymentIntentId, user: userId });
    const intent = session ? await findIntentQuery.session(session) : await findIntentQuery;
    if (!intent) throw new AppError('Payment intent not found for this user', 404);
    if (isIntentExpired(intent)) throw new AppError('Payment intent expired. Please retry payment.', 409);

    if (baseAmount !== undefined && baseAmount !== null) {
        const normalizedBaseCurrency = normalizeCurrencyCode(
            baseCurrency || intent.baseCurrency || intent.settlementCurrency || intent.currency || 'INR'
        );
        const explicitBaseCurrency = hasBasePricingSnapshot(intent)
            ? normalizeCurrencyCode(intent.baseCurrency || intent.settlementCurrency || '')
            : '';
        if (explicitBaseCurrency && explicitBaseCurrency !== normalizedBaseCurrency) {
            throw new AppError('Payment base currency mismatch with latest quote', 409);
        }

        const legacyCurrency = normalizeCurrencyCode(intent.currency || '');
        const lockedBaseAmount = hasBasePricingSnapshot(intent)
            ? (Number(intent.baseAmount || 0) > 0
                ? intent.baseAmount
                : Number(intent.settlementAmount || 0) > 0
                    ? intent.settlementAmount
                    : null)
            : null;
        const comparableBaseAmount = lockedBaseAmount !== null
            ? lockedBaseAmount
            : (legacyCurrency && legacyCurrency === normalizedBaseCurrency ? intent.amount : null);

        if (
            comparableBaseAmount !== undefined
            && comparableBaseAmount !== null
            && diff(Number(comparableBaseAmount), Number(baseAmount)) > 0.01
        ) {
            throw new AppError('Payment base amount mismatch with latest quote', 409);
        }
    }

    if (displayAmount !== undefined && displayAmount !== null) {
        if (diff(getIntentPresentmentAmount(intent), displayAmount) > 0.01) {
            throw new AppError('Payment display amount mismatch with latest quote', 409);
        }
    }
    if (displayCurrency) {
        const normalizedDisplayCurrency = normalizeCurrencyCode(displayCurrency);
        if (normalizedDisplayCurrency !== getIntentPresentmentCurrency(intent)) {
            throw new AppError('Payment display currency mismatch with latest quote', 409);
        }
    }

    assertPresentmentQuoteMatchesIntent({
        intent,
        presentmentTotalPrice,
        presentmentCurrency,
    });
    assertSettlementWithinTolerance({
        expectedAmount: totalPrice,
        actualAmount: getVerifiedSettlementAmount(intent),
        currency: getIntentSettlementCurrency(intent),
        failureMessage: 'Payment settlement amount moved outside the allowed tolerance for this order quote',
    });
    if (intent.method !== normalizedMethod) {
        throw new AppError('Payment method mismatch for intent', 409);
    }

    if (![PAYMENT_STATUSES.AUTHORIZED, PAYMENT_STATUSES.CAPTURED].includes(intent.status)) {
        throw new AppError('Payment is not authorized for order placement', 400);
    }

    if (claimForOrder) {
        const lockKey = String(claimKey || makeEventId('claim')).trim();
        const claimQuery = PaymentIntent.findOneAndUpdate(
            {
                _id: intent._id,
                $and: [
                    { $or: [{ order: null }, { order: { $exists: false } }] },
                    { $or: buildOrderClaimReuseFilter(lockKey) },
                ],
            },
            {
                $set: {
                    orderClaim: {
                        state: 'locked',
                        key: lockKey,
                        lockedAt: new Date(),
                    },
                },
            },
            { returnDocument: 'after' }
        );
        const claimedIntent = session ? await claimQuery.session(session) : await claimQuery;
        if (!claimedIntent) {
            throw new AppError('Payment intent is already being used for another order', 409);
        }
        const isPaid = claimedIntent.status === PAYMENT_STATUSES.CAPTURED;
        return {
            paymentIntent: claimedIntent,
            isPaid,
            paymentState: claimedIntent.status,
            claimKey: lockKey,
        };
    }

    const isPaid = intent.status === PAYMENT_STATUSES.CAPTURED;
    return {
        paymentIntent: intent,
        isPaid,
        paymentState: intent.status,
    };
};

const linkIntentToOrder = async ({ intentId, orderId, session = null, claimKey = '' }) => {
    if (!intentId) return null;
    const query = PaymentIntent.findOneAndUpdate(
        {
            intentId,
            $and: [
                { $or: [{ order: null }, { order: orderId }] },
                {
                    $or: [
                        { 'orderClaim.state': 'none' },
                        { 'orderClaim.state': 'locked', 'orderClaim.key': String(claimKey || '') },
                        {
                            order: orderId,
                            'orderClaim.state': 'consumed',
                            'orderClaim.key': String(claimKey || ''),
                        },
                    ],
                },
            ],
        },
        {
            $set: {
                order: orderId,
                orderClaim: {
                    state: 'consumed',
                    key: String(claimKey || ''),
                    lockedAt: new Date(),
                },
            },
        },
        { returnDocument: 'after' }
    );
    return session ? query.session(session) : query;
};

const releaseIntentOrderClaim = async ({ intentId, claimKey, session = null }) => {
    const cleanIntentId = String(intentId || '').trim();
    const cleanClaimKey = String(claimKey || '').trim();
    if (!cleanIntentId || !cleanClaimKey) return null;

    const query = PaymentIntent.findOneAndUpdate(
        {
            intentId: cleanIntentId,
            $or: [{ order: null }, { order: { $exists: false } }],
            'orderClaim.state': 'locked',
            'orderClaim.key': cleanClaimKey,
        },
        {
            $set: {
                orderClaim: {
                    state: 'none',
                    key: '',
                    lockedAt: null,
                },
            },
        },
        { returnDocument: 'after' }
    );

    return session ? query.session(session) : query;
};

// SECURITY (BUG-R2-C1-A2-H1): record what the provider ACTUALLY settled, not
// only the locked expectation. settlementAmount on the order is the quote's
// figure; when a provider settles inside — but below — its tolerance window the
// two diverge, and the order previously recorded only the quote. That is the
// book falsification: the books assert the full list total was received when it
// was not, and that same field is what refund caps and settlement
// reconciliation compute against. Only written when there is a real variance,
// so a clean settlement leaves no noise.
const buildProviderSettlementFields = (intent) => {
    const settledAmount = getVerifiedSettlementAmount(intent);
    const expectedAmount = getIntentSettlementAmount(intent);
    const settlementCurrency = getIntentSettlementCurrency(intent);

    if (!Number.isFinite(settledAmount)
        || !Number.isFinite(expectedAmount)
        || expectedAmount <= 0
        || diff(settledAmount, expectedAmount) <= 0) {
        return {};
    }

    return {
        'providerSettlement.amount': settledAmount,
        'providerSettlement.currency': settlementCurrency,
        'providerSettlement.varianceAmount': roundCurrency(settledAmount - expectedAmount, settlementCurrency),
        'providerSettlement.variancePct': Number((((settledAmount - expectedAmount) / expectedAmount) * 100).toFixed(4)),
        'providerSettlement.recordedAt': new Date(),
    };
};

const applyOrderPaymentCapture = async (intent, session = null) => {
    if (!intent?.order) return false;

    const result = await Order.updateOne(
        {
            _id: intent.order,
            orderStatus: { $ne: 'cancelled' },
            cancelledAt: null,
            paymentState: { $nin: [PAYMENT_STATUSES.PARTIALLY_REFUNDED, PAYMENT_STATUSES.REFUNDED] },
        },
        {
            $set: {
                paymentState: PAYMENT_STATUSES.CAPTURED,
                paymentCapturedAt: intent.capturedAt || new Date(),
                isPaid: true,
                paidAt: intent.capturedAt || new Date(),
                ...buildProviderSettlementFields(intent),
            },
        },
        withSessionOptions(session)
    );
    return result?.matchedCount === undefined ? true : result.matchedCount === 1;
};

const acquireCaptureLock = async (intent) => {
    const lockId = makeEventId('capture_lock');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 2 * 60 * 1000);
    const lockedIntent = await PaymentIntent.findOneAndUpdate(
        {
            _id: intent._id,
            $or: [
                { 'metadata.captureLock.locked': { $ne: true } },
                { 'metadata.captureLock.expiresAt': { $lte: now } },
            ],
        },
        {
            $set: {
                'metadata.captureLock': {
                    locked: true,
                    lockId,
                    startedAt: now,
                    expiresAt,
                },
            },
        },
        { returnDocument: 'after' }
    ).lean();

    if (!lockedIntent) {
        throw new AppError('A capture is already in progress for this payment', 409);
    }

    return lockId;
};

const releaseCaptureLock = async ({ intentId, lockId }) => {
    if (!intentId || !lockId) return;
    await PaymentIntent.updateOne(
        {
            intentId,
            'metadata.captureLock.lockId': lockId,
        },
        {
            $unset: {
                'metadata.captureLock': '',
            },
        }
    );
};

const ensureCancelledCaptureRefund = async (intent, session = null) => {
    if (!intent?.order) return false;

    const cancelledOrder = await findCancelledOrderForIntent(intent, session);
    if (!cancelledOrder) return false;

    const currentPaymentState = String(cancelledOrder.paymentState || '');
    const paymentState = [PAYMENT_STATUSES.PARTIALLY_REFUNDED, PAYMENT_STATUSES.REFUNDED]
        .includes(currentPaymentState)
        ? currentPaymentState
        : PAYMENT_STATUSES.CAPTURED;

    await Order.updateOne(
        {
            _id: intent.order,
            $or: [
                { orderStatus: 'cancelled' },
                { cancelledAt: { $exists: true, $ne: null } },
            ],
        },
        {
            $set: {
                paymentState,
                paymentCapturedAt: intent.capturedAt || new Date(),
                isPaid: false,
                paidAt: null,
            },
        },
        withSessionOptions(session)
    );

    if (!cancelledOrder.refundSummary?.fullyRefunded) {
        const requestId = `capture-after-cancel:${intent.intentId}`;
        const existingTaskQuery = PaymentOutboxTask.findOne({
            taskType: 'refund',
            intentId: intent.intentId,
            'payload.requestId': requestId,
        });
        if (session) existingTaskQuery.session(session);
        const existingTask = await existingTaskQuery.lean();
        if (!existingTask) {
            await scheduleRefundTask({
                intentId: intent.intentId,
                amount: intent.amount,
                amountMode: 'charge',
                reason: 'order_cancelled_after_capture',
                orderId: intent.order,
                requestId,
                session,
            });
        }
    }

    return true;
};

const reconcileCapturedOrder = async (intent, session = null) => {
    if (!intent?.order) return false;

    const orderQuery = Order.findById(intent.order)
        .select('isPaid paymentState orderStatus cancelledAt');
    if (session) orderQuery.session(session);
    const order = await orderQuery.lean();
    if (!order) return false;

    const isCancelled = order.orderStatus === 'cancelled'
        || Boolean(order.cancelledAt);
    if (isCancelled) return ensureCancelledCaptureRefund(intent, session);
    if (order.isPaid && order.paymentState === PAYMENT_STATUSES.CAPTURED) return false;
    if ([PAYMENT_STATUSES.PARTIALLY_REFUNDED, PAYMENT_STATUSES.REFUNDED].includes(order.paymentState)) {
        return false;
    }

    const applied = await applyOrderPaymentCapture(intent, session);
    if (applied) return false;

    const currentOrderQuery = Order.findById(intent.order)
        .select('orderStatus cancelledAt paymentState');
    if (session) currentOrderQuery.session(session);
    const currentOrder = await currentOrderQuery.lean();
    if (!currentOrder) return false;
    if (currentOrder.orderStatus === 'cancelled' || currentOrder.cancelledAt) {
        return ensureCancelledCaptureRefund(intent, session);
    }
    if ([PAYMENT_STATUSES.PARTIALLY_REFUNDED, PAYMENT_STATUSES.REFUNDED].includes(currentOrder.paymentState)) {
        return false;
    }
    throw new AppError('Order payment state changed during capture reconciliation', 409);
};

const applyRefundWebhookToOrder = async ({ intent, parsedEvent }) => {
    if (parsedEvent?.eventType !== 'refund.processed' || !intent?.order) return false;

    // The refundSummary rewrite below is a full-snapshot overwrite, exactly
    // like createRefundForIntent's. Both writers must serialize on the same
    // intent refund lock or the loser's entry changes are silently discarded
    // (lost update on the money ledger). Lock contention with an in-flight
    // creation surfaces as an error; the provider's at-least-once retry then
    // converges once the creator releases the lock.
    const refundLockId = await acquireRefundLock(intent);
    try {
        return await applyRefundWebhookToOrderLocked({ intent, parsedEvent });
    } finally {
        await releaseRefundLock({ intentId: intent.intentId, lockId: refundLockId }).catch((error) => {
            logger.warn('payment.refund_lock_release_failed', {
                intentId: intent.intentId,
                reason: error?.message || 'unknown',
            });
        });
    }
};

const applyRefundWebhookToOrderLocked = async ({ intent, parsedEvent }) => {
    const order = await Order.findById(intent.order).lean();
    const refunds = Array.isArray(order?.refundSummary?.refunds)
        ? order.refundSummary.refunds
        : [];
    const refundIndex = refunds.findIndex((refund) => (
        String(refund?.refundId || '') === String(parsedEvent.refundId || '')
    ));
    if (refundIndex < 0) return false;

    const existingRefund = refunds[refundIndex];
    if (getRefundCommandStatus(existingRefund?.status) === 'processed') return false;

    const refundEntry = {
        ...existingRefund,
        status: 'processed',
    };
    const orderWithoutPendingRefund = {
        ...order,
        refundSummary: {
            ...(order.refundSummary || {}),
            refunds: refunds.filter((_, index) => index !== refundIndex),
        },
    };
    const mutation = buildRefundMutation({
        order: orderWithoutPendingRefund,
        refundEntry,
    });
    await Order.updateOne({
        _id: order._id,
        // Belt-and-braces: only apply when the matched entry is still pending,
        // so a stale webhook snapshot can never resurrect a processed status.
        'refundSummary.refunds': {
            $elemMatch: {
                refundId: String(parsedEvent.refundId),
                status: { $ne: 'processed' },
            },
        },
    }, {
        $set: {
            refundSummary: mutation.refundSummary,
            paymentState: mutation.paymentState,
        },
    });
    await Order.updateOne(
        {
            _id: order._id,
            'commandCenter.refunds.refundId': String(parsedEvent.refundId),
        },
        {
            $set: {
                'commandCenter.refunds.$.status': 'processed',
                'commandCenter.refunds.$.processedAt': new Date(),
                'commandCenter.refunds.$.message': 'Refund processed',
                'commandCenter.lastUpdatedAt': new Date(),
            },
        }
    );
    return true;
};

const captureIntentNow = async ({ intentId }) => {
    const intent = await PaymentIntent.findOne({ intentId });
    if (!intent) throw new AppError('Capture intent not found', 404);
    if (intent.status === PAYMENT_STATUSES.CAPTURED) {
        await reconcileCapturedOrder(intent);
        return intent;
    }
    if (intent.status !== PAYMENT_STATUSES.AUTHORIZED) {
        throw new AppError(`Capture not allowed from status ${intent.status}`, 400);
    }
    await assertIntentNotLinkedToCancelledOrder(intent);

    const captureLockId = await acquireCaptureLock(intent);

    try {
        const lockedIntent = await PaymentIntent.findOne({ intentId });
        if (!lockedIntent || lockedIntent.metadata?.captureLock?.lockId !== captureLockId) {
            throw new AppError('Capture lock was lost before provider mutation', 409);
        }
        if (lockedIntent.status === PAYMENT_STATUSES.CAPTURED) {
            await reconcileCapturedOrder(lockedIntent);
            return lockedIntent;
        }
        if (lockedIntent.status !== PAYMENT_STATUSES.AUTHORIZED) {
            throw new AppError(`Capture not allowed from status ${lockedIntent.status}`, 400);
        }
        await assertIntentNotLinkedToCancelledOrder(lockedIntent);

        const provider = await getPaymentProvider({
            gatewayId: lockedIntent.provider,
            amount: lockedIntent.amount,
            currency: lockedIntent.currency,
            paymentMethod: lockedIntent.method,
            userId: lockedIntent.user,
        });
        const capturedPayment = await provider.capture({
            paymentId: lockedIntent.providerPaymentId,
            amount: lockedIntent.amount,
            currency: lockedIntent.currency,
        });
        const amountInfo = typeof provider.parsePaymentAmounts === 'function'
            ? provider.parsePaymentAmounts(capturedPayment || {})
            : null;

        const capturedAt = new Date();
        const captureMutation = {
            status: PAYMENT_STATUSES.CAPTURED,
            capturedAt,
        };
        const metadataMutation = {};
        if (amountInfo?.baseCurrency && amountInfo.baseAmount !== null) {
            captureMutation.providerBaseAmount = amountInfo.baseAmount;
            captureMutation.providerBaseCurrency = amountInfo.baseCurrency;
            metadataMutation.providerSettlement = {
                amount: amountInfo.baseAmount,
                currency: amountInfo.baseCurrency,
                international: Boolean(amountInfo.international),
            };
        }

        const mutationUpdate = { $set: { ...captureMutation } };
        if (Object.keys(metadataMutation).length > 0) {
            mutationUpdate.$set.metadata = {
                ...(lockedIntent.metadata || {}),
                ...metadataMutation,
            };
        }
        const capturedIntent = await PaymentIntent.findOneAndUpdate(
            { _id: lockedIntent._id, status: PAYMENT_STATUSES.AUTHORIZED },
            mutationUpdate,
            { returnDocument: 'after' }
        );

        if (!capturedIntent) {
            const current = await PaymentIntent.findOne({ intentId });
            if (current && current.status === PAYMENT_STATUSES.CAPTURED) {
                await reconcileCapturedOrder(current);
                return current;
            }
            throw new AppError('Capture state changed concurrently, retry capture', 409);
        }

        await appendPaymentEvent({
            intentId,
            source: 'system',
            type: 'intent.captured',
            payload: { capturedAt: capturedIntent.capturedAt.toISOString() },
        });
        await reconcileCapturedOrder(capturedIntent);

        return capturedIntent;
    } finally {
        await releaseCaptureLock({ intentId, lockId: captureLockId });
    }
};

const acquireRefundLock = async (intent) => {
    const lockId = makeEventId('refund_lock');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 2 * 60 * 1000);
    const lockedIntent = await PaymentIntent.findOneAndUpdate(
        {
            _id: intent._id,
            $or: [
                { 'metadata.refundLock.locked': { $ne: true } },
                { 'metadata.refundLock.expiresAt': { $lte: now } },
            ],
        },
        {
            $set: {
                'metadata.refundLock': {
                    locked: true,
                    lockId,
                    startedAt: now,
                    expiresAt,
                },
            },
        },
        { returnDocument: 'after' }
    ).lean();

    if (!lockedIntent) {
        throw new AppError('A refund is already in progress for this payment', 409);
    }

    return lockId;
};

const releaseRefundLock = async ({ intentId, lockId }) => {
    if (!intentId || !lockId) return;
    await PaymentIntent.updateOne(
        {
            intentId,
            'metadata.refundLock.lockId': lockId,
        },
        {
            $unset: {
                'metadata.refundLock': '',
            },
        }
    );
};

const resolveRefundAmountsForOrder = ({ order, amount, amountMode }) => {
    const refundable = calculateRefundable(order);
    const presentmentRefundable = calculatePresentmentRefundable(order);
    if (refundable <= 0 || presentmentRefundable <= 0) {
        throw new AppError('No refundable amount remaining', 400);
    }

    let refundAmounts;
    try {
        refundAmounts = resolveRefundAmounts({
            order,
            amount,
            amountMode,
        });
    } catch (error) {
        throw new AppError(error.message || 'Unable to resolve refund amount', 400);
    }

    if (refundAmounts.settlementAmount <= 0 || refundAmounts.presentmentAmount <= 0) {
        throw new AppError('Refund amount must be positive', 400);
    }
    if (refundAmounts.settlementAmount - refundable > 0.01) {
        throw new AppError('Refund amount exceeds refundable settlement balance', 400);
    }
    if (refundAmounts.presentmentAmount - presentmentRefundable > 0.01) {
        throw new AppError('Refund amount exceeds refundable charge balance', 400);
    }

    return refundAmounts;
};

// Buyer-initiated refunds are limited to pre-shipment orders, matching the
// command-center refund policy (orderController.createOrderRefundRequest):
// once an order ships, every refund must pass admin review. Admin/system
// actors (admin route, outbox retries, reconciliation re-drives) are exempt.
// 'cancelled' stays refundable because cancellation is rejected for shipped
// and delivered orders (orderService.cancelOrder), so a cancelled order has
// provably never shipped and its compensation refund must remain automatic.
const BUYER_REFUNDABLE_ORDER_STATUSES = new Set(['placed', 'processing', 'cancelled']);
const isRefundableLifecycleState = (order) => {
    if (!order) return false;
    if (order.isDelivered || order.deliveredAt) return false;
    return BUYER_REFUNDABLE_ORDER_STATUSES.has(String(order.orderStatus || ''));
};

const createRefundForIntent = async ({
    actorUserId,
    isAdmin,
    intentId,
    amount,
    amountMode = 'settlement',
    reason,
    requestId = '',
}) => {
    if (!flags.paymentRefundsEnabled) {
        throw new AppError('Refund operations are disabled', 403);
    }

    const intent = await PaymentIntent.findOne({ intentId }).populate('order');
    if (!intent) throw new AppError('Payment intent not found', 404);
    if (!intent.order) throw new AppError('Refund can only be created after order placement', 400);

    const order = intent.order;
    if (!isAdmin && String(order.user) !== String(actorUserId)) {
        throw new AppError('Not authorized to refund this payment', 403);
    }
    if (!isAdmin && !isRefundableLifecycleState(order)) {
        throw new AppError('Shipped or delivered orders require admin-reviewed refunds', 403);
    }

    if (!intent.providerPaymentId) {
        throw new AppError('Provider payment reference is missing for refund', 400);
    }

    const existingRequestRefund = requestId
        ? (order.refundSummary?.refunds || []).find((refund) => (
            String(refund?.requestId || '') === String(requestId)
        ))
        : null;
    if (existingRequestRefund) {
        return {
            refundId: existingRequestRefund.refundId || '',
            status: existingRequestRefund.status || 'pending',
            amount: existingRequestRefund.amount || 0,
            currency: existingRequestRefund.currency || intent.currency,
            settlementAmount: existingRequestRefund.settlementAmount || 0,
            settlementCurrency: existingRequestRefund.settlementCurrency || intent.settlementCurrency,
            presentmentAmount: existingRequestRefund.presentmentAmount || 0,
            presentmentCurrency: existingRequestRefund.presentmentCurrency || intent.currency,
            intentId,
        };
    }

    resolveRefundAmountsForOrder({ order, amount, amountMode });

    const refundLockId = await acquireRefundLock(intent);

    try {
        const lockedIntent = await PaymentIntent.findOne({ intentId }).populate('order');
        if (!lockedIntent || lockedIntent.metadata?.refundLock?.lockId !== refundLockId) {
            throw new AppError('Refund lock was lost before provider mutation', 409);
        }
        if (!lockedIntent.order) {
            throw new AppError('Refund can only be created after order placement', 400);
        }

        const lockedOrder = lockedIntent.order;
        if (!isAdmin && String(lockedOrder.user) !== String(actorUserId)) {
            throw new AppError('Not authorized to refund this payment', 403);
        }
        if (!isAdmin && !isRefundableLifecycleState(lockedOrder)) {
            throw new AppError('Shipped or delivered orders require admin-reviewed refunds', 403);
        }
        if (!lockedIntent.providerPaymentId) {
            throw new AppError('Provider payment reference is missing for refund', 400);
        }

        const refundAmounts = resolveRefundAmountsForOrder({
            order: lockedOrder,
            amount,
            amountMode,
        });
        const provider = await getPaymentProvider({
            gatewayId: lockedIntent.provider,
            amount: refundAmounts.presentmentAmount,
            currency: lockedIntent.currency,
            paymentMethod: lockedIntent.method,
            userId: lockedIntent.user,
        });
        const refundNotes = {
            reason: reason || 'requested_by_user',
            intentId,
            ...(requestId ? { requestId: String(requestId) } : {}),
        };
        // Reconcile provider state before executing an irreversible refund.
        // A previous attempt (outbox retry, idempotency-key client retry,
        // crash reclaim) may already have executed this requestId at the
        // provider while its local ledger write was lost; re-firing the
        // provider call would move money twice. Refunds are matched by the
        // requestId note stamped on every refund this service creates —
        // manual/dashboard refunds carry no such note and are never adopted.
        // If the reconciliation fetch fails, abort this attempt (fail-closed)
        // so the retry machinery converges instead of executing blind.
        let providerRefund = null;
        if (requestId && typeof provider.fetchRefunds === 'function') {
            let listedRefunds = null;
            try {
                listedRefunds = await provider.fetchRefunds({
                    paymentId: lockedIntent.providerPaymentId,
                });
            } catch (fetchError) {
                // Fail closed, but fail RETRIABLY. The provider maps 4xx to a
                // 400 AppError (e.g. a key without refund-read permission), and
                // the outbox only retries >= 500 — so an unwrapped throw would
                // retire a legitimate customer refund as permanently rejected
                // because of a transient or misconfigured read. 503 keeps the
                // reconciliation requirement intact while letting the retry
                // machinery converge. Still fail-closed: no refund is executed.
                throw new AppError(
                    'Unable to verify provider refund state before refund; the refund was not executed',
                    503
                );
            }
            providerRefund = (Array.isArray(listedRefunds?.items) ? listedRefunds.items : [])
                .find((refund) => String(refund?.notes?.requestId || '') === String(requestId)) || null;
        }
        if (!providerRefund) {
            providerRefund = await provider.refund({
                paymentId: lockedIntent.providerPaymentId,
                amount: refundAmounts.presentmentAmount,
                currency: lockedIntent.currency,
                notes: {
                    // Scope provider idempotency to THIS refund request so a
                    // second, distinct refund of the same amount is not treated
                    // as a retry of the first (Stripe replays the original
                    // response for a repeated key, which moves no money).
                    // Legitimate transport retries that share a requestId keep
                    // the same provider key.
                    idempotencyKey: requestId || makeEventId('refund'),
                    ...refundNotes,
                },
            });
        }

        const replayedRefundId = String(providerRefund?.id || '');
        const alreadyRecorded = replayedRefundId && (lockedOrder.refundSummary?.refunds || []).some((refund) => (
            String(refund?.refundId || '') === replayedRefundId
            && getRefundCommandStatus(refund?.status) === 'processed'
        ));
        if (alreadyRecorded) {
            // Defense in depth: a provider response that replays an
            // already-recorded refund means no new money moved. Advancing the
            // ledger here would under-refund the buyer while marking the order
            // fully refunded, so fail loudly instead of corrupting the totals.
            throw new AppError('Provider replayed an already-recorded refund for this payment', 409);
        }

        const refundEntry = buildRefundEntry({
            providerRefund,
            refundAmounts,
            reason,
            requestId,
            fallbackRefundId: makeEventId('refund'),
        });
        // The pre-call snapshot is stale for the entire provider.refund()
        // network window; rebuilding the full summary from it would clobber
        // any webhook/admin mutation that landed meanwhile. Re-read inside
        // the still-held refund lock before constructing the mutation.
        const freshOrder = await Order.findById(lockedOrder._id).lean();
        if (!freshOrder) {
            throw new AppError('Order not found for refund update', 404);
        }
        const refundMutation = buildRefundMutation({
            order: freshOrder,
            refundEntry,
        });

        await Order.updateOne(
            { _id: lockedOrder._id },
            {
                $set: {
                    refundSummary: refundMutation.refundSummary,
                    paymentState: refundMutation.paymentState,
                },
            }
        );

        lockedIntent.status = refundMutation.paymentState;
        await lockedIntent.save();

        await appendPaymentEvent({
            intentId,
            source: 'api',
            type: 'refund.created',
            payload: refundEntry,
        });

        return {
            refundId: refundEntry.refundId,
            status: refundEntry.status,
            amount: refundEntry.amount,
            currency: lockedIntent.currency,
            settlementAmount: refundEntry.settlementAmount,
            settlementCurrency: refundEntry.settlementCurrency,
            intentId,
        };
    } finally {
        await releaseRefundLock({ intentId, lockId: refundLockId }).catch((error) => {
            logger.warn('payment.refund_lock_release_failed', {
                intentId,
                reason: error?.message || 'unknown',
            });
        });
    }
};

/**
 * Refunds a marketplace ESCROW payment.
 *
 * Escrow intents are not attached to an Order, so createRefundForIntent cannot
 * be used for them. This is the hardened equivalent: it takes the same refund
 * lock, reconciles provider state by requestId before executing an
 * irreversible refund, and stamps an idempotency key on the provider call.
 *
 * The escrow cancel route used to issue a raw provider.refund() with none of
 * that, so a concurrent or retried cancel could move money twice and no
 * provider-side ledger tied the refund back to a request.
 */
const createEscrowRefundForIntent = async ({
    intentId,
    amount,
    reason = 'marketplace_escrow_cancelled',
    requestId = '',
    actorUserId = '',
}) => {
    const intent = await PaymentIntent.findOne({ intentId });
    if (!intent) throw new AppError('Payment intent not found', 404);
    if (!intent.providerPaymentId) {
        throw new AppError('Provider payment reference is missing for refund', 400);
    }
    if (intent.status === PAYMENT_STATUSES.REFUNDED) {
        // Already refunded - adopt the recorded outcome rather than paying twice.
        return {
            refundId: String(intent.metadata?.escrowRefundId || ''),
            status: 'refunded',
            amount: Number(intent.amount || 0),
            currency: intent.currency,
            intentId,
        };
    }

    const refundLockId = await acquireRefundLock(intent);
    try {
        const lockedIntent = await PaymentIntent.findOne({ intentId });
        if (!lockedIntent || lockedIntent.metadata?.refundLock?.lockId !== refundLockId) {
            throw new AppError('Refund lock was lost before provider mutation', 409);
        }
        if (!lockedIntent.providerPaymentId) {
            throw new AppError('Provider payment reference is missing for refund', 400);
        }
        if (lockedIntent.status === PAYMENT_STATUSES.REFUNDED) {
            return {
                refundId: String(lockedIntent.metadata?.escrowRefundId || ''),
                status: 'refunded',
                amount: Number(lockedIntent.amount || 0),
                currency: lockedIntent.currency,
                intentId,
            };
        }
        if (lockedIntent.status !== PAYMENT_STATUSES.CAPTURED) {
            // A stale caller may have observed CAPTURED, but a concurrent
            // expiry/void/webhook can move the intent before we reach the
            // irreversible provider refund. Only captured money is refundable.
            throw new AppError(
                `Escrow refund requires a captured payment (current: ${lockedIntent.status})`,
                409
            );
        }

        const provider = await getPaymentProvider({
            gatewayId: lockedIntent.provider,
            amount: lockedIntent.amount,
            currency: lockedIntent.currency,
            paymentMethod: lockedIntent.method,
            userId: lockedIntent.user,
        });

        // Reconcile provider state before executing an irreversible refund, so a
        // retried cancel cannot move the money a second time. Failing to read
        // the provider state aborts the refund rather than executing blind.
        let providerRefund = null;
        if (requestId && typeof provider.fetchRefunds === 'function') {
            let listedRefunds = null;
            try {
                listedRefunds = await provider.fetchRefunds({
                    paymentId: lockedIntent.providerPaymentId,
                });
            } catch (fetchError) {
                throw new AppError(
                    'Unable to verify provider refund state before refund; the refund was not executed',
                    503
                );
            }
            providerRefund = (Array.isArray(listedRefunds?.items) ? listedRefunds.items : [])
                .find((refund) => String(refund?.notes?.requestId || '') === String(requestId)) || null;
        }
        if (!providerRefund) {
            providerRefund = await provider.refund({
                paymentId: lockedIntent.providerPaymentId,
                amount: Number(amount || lockedIntent.amount || 0),
                currency: lockedIntent.currency,
                notes: {
                    idempotencyKey: requestId || makeEventId('escrow_refund'),
                    reason,
                    intentId,
                    ...(requestId ? { requestId: String(requestId) } : {}),
                    ...(actorUserId ? { cancelledBy: String(actorUserId) } : {}),
                },
            });
        }

        const refundedMetadata = {
            ...(lockedIntent.metadata || {}),
            escrowRefundId: String(providerRefund?.id || ''),
            escrowRefundRequestId: requestId ? String(requestId) : '',
            escrowRefundedAt: new Date().toISOString(),
        };
        const refundedIntent = await PaymentIntent.findOneAndUpdate(
            { _id: lockedIntent._id, status: PAYMENT_STATUSES.CAPTURED },
            {
                $set: {
                    status: PAYMENT_STATUSES.REFUNDED,
                    metadata: refundedMetadata,
                },
            },
            { returnDocument: 'after' }
        );

        if (!refundedIntent) {
            const current = await PaymentIntent.findById(lockedIntent._id);
            if (current?.status === PAYMENT_STATUSES.REFUNDED) {
                // A webhook or parallel reconciliation recorded the refund
                // while the provider call was in flight; adopt its ledger
                // instead of overwriting it with our stale snapshot.
                return {
                    refundId: String(current.metadata?.escrowRefundId || providerRefund?.id || ''),
                    status: 'refunded',
                    amount: Number(amount || current.amount || 0),
                    currency: current.currency,
                    intentId,
                };
            }
            throw new AppError('Escrow refund state changed concurrently; reconcile before retrying', 409);
        }

        return {
            refundId: String(providerRefund?.id || ''),
            status: 'refunded',
            amount: Number(amount || refundedIntent.amount || 0),
            currency: refundedIntent.currency,
            intentId,
        };
    } finally {
        await releaseRefundLock({ intentId, lockId: refundLockId }).catch((error) => {
            logger.warn('payment.escrow_refund_lock_release_failed', {
                intentId,
                reason: error?.message || 'unknown',
            });
        });
    }
};

const releaseEscrowAuthorizationForIntent = async ({
    intentId,
    actorUserId = '',
    reason = 'marketplace_escrow_cancelled',
}) => {
    const intent = await PaymentIntent.findOne({ intentId });
    if (!intent) throw new AppError('Payment intent not found', 404);
    if (String(intent.metadata?.purpose || '') !== ESCROW_PAYMENT_PURPOSE) {
        throw new AppError('Payment intent is not valid for marketplace escrow', 409);
    }
    if ([PAYMENT_STATUSES.EXPIRED, PAYMENT_STATUSES.FAILED, PAYMENT_STATUSES.REFUNDED].includes(intent.status)) {
        return { status: intent.status, providerRelease: 'not_required' };
    }
    if (intent.status === PAYMENT_STATUSES.CAPTURED) {
        // Captured money can only be returned by a refund, never by a void.
        throw new AppError('Captured escrow must be refunded, not released', 409);
    }
    if (![
        PAYMENT_STATUSES.AUTHORIZED,
        PAYMENT_STATUSES.CREATED,
        PAYMENT_STATUSES.CHALLENGE_PENDING,
    ].includes(intent.status)) {
        throw new AppError(`Escrow payment cannot be released from state: ${intent.status}`, 409);
    }

    let providerRelease = 'not_required';
    let providerReference = '';
    if (intent.status === PAYMENT_STATUSES.AUTHORIZED && intent.providerPaymentId) {
        const provider = await getPaymentProvider({
            gatewayId: intent.provider,
            amount: intent.amount,
            currency: intent.currency,
            paymentMethod: intent.method,
            userId: intent.user,
        });

        if (typeof provider.cancelAuthorization === 'function') {
            const canceled = await provider.cancelAuthorization({
                paymentId: intent.providerPaymentId,
                reason: 'requested_by_customer',
                idempotencyKey: `escrow-void-${intent.intentId}`,
            });
            providerRelease = 'canceled';
            providerReference = String(canceled?.id || '');
        } else {
            // Razorpay has no void endpoint; uncaptured authorizations are
            // auto-refunded by the provider after its capture timeout. Record
            // that explicitly so the hold is not mistaken for a local-only
            // release, and so support can explain the refund delay.
            providerRelease = 'provider_auto_refund';
            logger.warn('payment.escrow_authorization_void_unsupported', {
                intentId: intent.intentId,
                provider: intent.provider,
                providerPaymentId: intent.providerPaymentId,
                reason,
            });
        }
    }

    const releasedAt = new Date();
    const released = await PaymentIntent.findOneAndUpdate(
        { _id: intent._id, status: intent.status },
        {
            $set: {
                status: PAYMENT_STATUSES.EXPIRED,
                'metadata.escrowAuthorizationRelease': {
                    mode: providerRelease,
                    providerReference,
                    actorUserId: String(actorUserId || ''),
                    releasedAt,
                },
            },
        },
        { returnDocument: 'after' }
    );

    if (!released) {
        const fresh = await PaymentIntent.findById(intent._id).select('status').lean();
        if (fresh && [PAYMENT_STATUSES.EXPIRED, PAYMENT_STATUSES.FAILED, PAYMENT_STATUSES.REFUNDED].includes(fresh.status)) {
            return { status: fresh.status, providerRelease: 'not_required' };
        }
        throw new AppError('Escrow authorization changed while it was being released', 409);
    }

    return { status: PAYMENT_STATUSES.EXPIRED, providerRelease };
};

const extractWebhookIdentifiers = (event = {}) => {
    const paymentEntity = event.payload?.payment?.entity || {};
    const refundEntity = event.payload?.refund?.entity || {};
    return {
        // Providers whose webhook envelope carries no event id (Razorpay)
        // must still dedupe on a stable key: hash the exact payload so every
        // redelivery/replay of the same body resolves to one PaymentEvent row.
        // A per-delivery random id silently inverted the dedupe semantics and
        // made the unique-index backstop unreachable for the default provider.
        eventId: event.id || `wh_${String(event.event || 'unknown')}_${hashPayload(event)}`,
        paymentId: paymentEntity.id || refundEntity.payment_id || '',
        orderId: paymentEntity.order_id || '',
        eventType: event.event || 'unknown',
        paymentStatus: paymentEntity.status || '',
        refundId: refundEntity.id || '',
        amount: paymentEntity.amount || refundEntity.amount || 0,
        payload: event,
    };
};

const assertWebhookPaymentMatchesIntent = ({
    provider,
    intent,
    parsedEvent,
    parsed,
}) => {
    const eventType = String(parsedEvent?.eventType || '');
    if (!['payment.authorized', 'payment.captured'].includes(eventType)) {
        return;
    }

    const webhookPayment = parsed?.payload?.payment?.entity || null;
    if (!webhookPayment) {
        throw new AppError('Webhook payment payload is missing', 422);
    }

    const eventOrderId = String(webhookPayment.order_id || parsedEvent?.orderId || '').trim();
    const expectedOrderId = String(intent?.providerOrderId || '').trim();
    if (eventOrderId && expectedOrderId && eventOrderId !== expectedOrderId) {
        throw new AppError('Webhook payment order mismatch', 409);
    }

    if (typeof provider.parsePaymentAmounts !== 'function') {
        return;
    }

    const amountInfo = provider.parsePaymentAmounts(webhookPayment) || {};
    const eventCurrency = normalizeCurrencyCode(amountInfo.currency || webhookPayment.currency || '');
    const expectedCurrency = normalizeCurrencyCode(intent?.currency || 'INR');
    if (eventCurrency && expectedCurrency && eventCurrency !== expectedCurrency) {
        throw new AppError('Webhook payment currency mismatch', 409);
    }

    const eventAmount = Number(amountInfo.amount);
    const expectedAmount = Number(intent?.amount || 0);
    if (
        Number.isFinite(eventAmount)
        && Number.isFinite(expectedAmount)
        && eventAmount > 0
        && expectedAmount > 0
        && diff(eventAmount, expectedAmount) > 0.01
    ) {
        throw new AppError('Webhook payment amount mismatch', 409);
    }
};

const assertWebhookRefundMatchesKnownRefund = async ({
    intent,
    parsedEvent,
}) => {
    if (String(parsedEvent?.eventType || '') !== 'refund.processed') {
        return;
    }

    const refundId = String(parsedEvent?.refundId || '').trim();
    if (!refundId) {
        throw new AppError('Webhook refund payload is missing refund id', 422);
    }

    // Escrow intents are deliberately not order-linked (they fund a listing
    // hold, not a cart order). The signature and the payment-id lookup already
    // bind the event to this intent, so the order-refund allowlist below does
    // not apply. A signed refund we did not initiate is still recorded; the
    // provider is the source of truth and rejecting it would only make the
    // webhook retry forever.
    if (String(intent?.metadata?.purpose || '') === ESCROW_PAYMENT_PURPOSE) {
        const recordedRefundId = String(intent?.metadata?.escrowRefundId || '').trim();
        if (recordedRefundId && recordedRefundId !== refundId) {
            logger.warn('payment.webhook_escrow_refund_id_mismatch', {
                intentId: intent.intentId,
                recordedRefundId,
                webhookRefundId: refundId,
            });
        }
        return;
    }

    if (!intent?.order) {
        throw new AppError('Webhook refund is not linked to an order', 409);
    }

    const order = await Order.findById(
        intent.order,
        'refundSummary.refunds'
    ).lean();
    const refundExists = Array.isArray(order?.refundSummary?.refunds)
        && order.refundSummary.refunds.some((refund) => (
            String(refund?.refundId || '').trim() === refundId
        ));

    if (!refundExists) {
        throw new AppError('Webhook refund ID is not recognized', 409);
    }
};

const PAYMENT_STATUS_TRANSITIONS = {
    [PAYMENT_STATUSES.CREATED]: new Set([
        PAYMENT_STATUSES.CREATED,
        PAYMENT_STATUSES.AUTHORIZED,
        PAYMENT_STATUSES.FAILED,
        PAYMENT_STATUSES.EXPIRED,
    ]),
    [PAYMENT_STATUSES.CHALLENGE_PENDING]: new Set([
        PAYMENT_STATUSES.CHALLENGE_PENDING,
        PAYMENT_STATUSES.CREATED,
        PAYMENT_STATUSES.FAILED,
        PAYMENT_STATUSES.EXPIRED,
    ]),
    [PAYMENT_STATUSES.AUTHORIZED]: new Set([
        PAYMENT_STATUSES.AUTHORIZED,
        PAYMENT_STATUSES.CAPTURED,
        PAYMENT_STATUSES.FAILED,
    ]),
    [PAYMENT_STATUSES.CAPTURED]: new Set([
        PAYMENT_STATUSES.CAPTURED,
        PAYMENT_STATUSES.PARTIALLY_REFUNDED,
        PAYMENT_STATUSES.REFUNDED,
    ]),
    [PAYMENT_STATUSES.PARTIALLY_REFUNDED]: new Set([
        PAYMENT_STATUSES.PARTIALLY_REFUNDED,
        PAYMENT_STATUSES.REFUNDED,
    ]),
    [PAYMENT_STATUSES.REFUNDED]: new Set([
        PAYMENT_STATUSES.REFUNDED,
    ]),
    [PAYMENT_STATUSES.FAILED]: new Set([
        PAYMENT_STATUSES.FAILED,
    ]),
    [PAYMENT_STATUSES.EXPIRED]: new Set([
        PAYMENT_STATUSES.EXPIRED,
    ]),
};

const canTransitionPaymentStatus = ({ currentStatus, targetStatus }) => {
    if (!targetStatus) return true;
    const allowedTargets = PAYMENT_STATUS_TRANSITIONS[currentStatus] || new Set([currentStatus]);
    return allowedTargets.has(targetStatus);
};

const mapWebhookEventToPaymentStatus = ({ eventType, currentStatus, purpose }) => {
    if (eventType === 'payment.authorized') return PAYMENT_STATUSES.AUTHORIZED;
    if (eventType === 'payment.captured') return PAYMENT_STATUSES.CAPTURED;
    if (eventType === 'payment.failed') return PAYMENT_STATUSES.FAILED;
    if (eventType === 'refund.processed') {
        // Escrow cancel refunds the whole hold. Leaving the intent at
        // PARTIALLY_REFUNDED would make createEscrowRefundForIntent treat a
        // later retry as unrefunded and call the provider a second time.
        if (purpose === ESCROW_PAYMENT_PURPOSE || currentStatus === PAYMENT_STATUSES.REFUNDED) {
            return PAYMENT_STATUSES.REFUNDED;
        }
        return PAYMENT_STATUSES.PARTIALLY_REFUNDED;
    }
    return null;
};

const shouldSuppressUnsafeWebhookMutations = async () => {
    try {
        const [maintenance, readOnly, paymentDisabled] = await Promise.all([
            isEmergencyFlagEnabled('GLOBAL_MAINTENANCE', { failClosed: true }),
            isEmergencyFlagEnabled('READ_ONLY_MODE', { failClosed: true }),
            isEmergencyFlagEnabled('DISABLE_PAYMENT', { failClosed: true }),
        ]);
        return maintenance || readOnly || paymentDisabled;
    } catch (error) {
        logger.error('payment.webhook_emergency_eval_failed_closed', {
            error: error?.message || 'unknown',
        });
        return true;
    }
};

const findCancelledOrderForIntent = async (intent, session = null) => {
    if (!intent?.order) return null;

    const query = Order.findOne({
        _id: intent.order,
        $or: [
            { orderStatus: 'cancelled' },
            { cancelledAt: { $exists: true, $ne: null } },
        ],
    }).select('_id orderStatus cancelledAt paymentState refundSummary');
    if (session) query.session(session);
    return query.lean();
};

const replayWebhookEventSideEffects = async ({ existingEvent, parsedEvent }) => {
    if (!existingEvent) return;
    if (existingEvent.type === 'payment.captured') {
        const existingIntent = await PaymentIntent.findOne({ intentId: existingEvent.intentId });
        if (existingIntent) await reconcileCapturedOrder(existingIntent);
    }
    if (existingEvent.type === 'refund.processed') {
        const existingIntent = await PaymentIntent.findOne({ intentId: existingEvent.intentId });
        if (existingIntent) await applyRefundWebhookToOrder({ intent: existingIntent, parsedEvent });
    }
};

const processProviderWebhook = async ({ gatewayId, signature, rawBody }) => {
    const provider = await getPaymentProvider({ gatewayId });
    const valid = provider.verifyWebhookSignature({ rawBody, signature });
    if (!valid) {
        throw new AppError('Invalid webhook signature', 400);
    }

    const parsed = provider.parseWebhook(rawBody);
    const parsedEvent = extractWebhookIdentifiers(parsed);
    const parsedPayloadHash = hashPayload(parsed);

    const existing = await PaymentEvent.findOne({ eventId: parsedEvent.eventId }).lean();
    const replaySuppressed = Boolean(
        existing
        && (existing.processingState === 'suppressed' || existing.payload?.processingMeta?.suppressed === true)
    );
    const replayCancellationCompensation = Boolean(
        existing?.payload?.processingMeta?.reason === 'order_cancelled'
    );
    const replayableExisting = replaySuppressed || replayCancellationCompensation;
    if (existing && !replayableExisting && existing.processingState !== 'received') {
        await replayWebhookEventSideEffects({ existingEvent: existing, parsedEvent });
        return { received: true, deduped: true };
    }

    const intent = await PaymentIntent.findOne({
        $or: [
            { providerOrderId: parsedEvent.orderId },
            { providerPaymentId: parsedEvent.paymentId },
        ],
    });

    if (!intent) {
        throw new AppError('Payment intent not found for webhook', 404);
    }

    assertWebhookPaymentMatchesIntent({
        provider,
        intent,
        parsedEvent,
        parsed,
    });
    await assertWebhookRefundMatchesKnownRefund({
        intent,
        parsedEvent,
    });

    // Claim-before-effect: insert/lease the unique event row before any
    // payment/order mutation. Effects below only run while holding this lease,
    // and the lease token fences finalization so a stale worker cannot write.
    const claim = await claimWebhookEvent({
        eventId: parsedEvent.eventId,
        intentId: intent.intentId,
        type: parsedEvent.eventType,
        payloadHash: parsedPayloadHash,
        payload: parsed,
    });
    if (claim.status === 'deduped') {
        await replayWebhookEventSideEffects({ existingEvent: claim.event, parsedEvent });
        return { received: true, deduped: true };
    }
    if (claim.status === 'busy' || !claim.event) {
        throw new AppError('Payment webhook event is already being processed. Retry shortly.', 503);
    }

    const claimEvent = claim.event;
    const leaseToken = claim.leaseToken;
    const replay = Boolean(claim.replay);
    const restorePrevious = replay ? claim.previous : null;
    let claimFinalized = false;

    const finalizeStandaloneClaim = async (processingState, payload) => {
        const finalized = await finalizeWebhookClaim({
            event: claimEvent,
            leaseToken,
            processingState,
            payload,
            payloadHash: hashPayload(payload),
        });
        if (!finalized) {
            throw new AppError('Payment webhook claim lease was lost before completion. Retry shortly.', 503);
        }
        claimFinalized = true;
    };

    try {
        const currentStatus = intent.status;
        const mapped = mapWebhookEventToPaymentStatus({
            eventType: parsedEvent.eventType,
            currentStatus,
            purpose: String(intent.metadata?.purpose || ''),
        });
        const validTransition = canTransitionPaymentStatus({
            currentStatus,
            targetStatus: mapped,
        });

        if (!validTransition) {
            logger.warn('payment.webhook_transition_discarded', {
                eventId: parsedEvent.eventId,
                eventType: parsedEvent.eventType,
                intentId: intent.intentId,
                currentStatus,
                targetStatus: mapped,
            });

            await finalizeStandaloneClaim('discarded', {
                ...parsed,
                processingMeta: {
                    discarded: true,
                    reason: 'invalid_status_transition',
                    currentStatus,
                    targetStatus: mapped,
                },
            });

            return {
                received: true,
                deduped: false,
                intentId: intent.intentId,
                discarded: true,
                reason: 'invalid_status_transition',
            };
        }

        if (await shouldSuppressUnsafeWebhookMutations()) {
            logger.warn('payment.webhook_mutation_suppressed_by_emergency', {
                eventId: parsedEvent.eventId,
                eventType: parsedEvent.eventType,
                intentId: intent.intentId,
                currentStatus,
                targetStatus: mapped,
            });

            await finalizeStandaloneClaim('suppressed', {
                ...parsed,
                processingMeta: {
                    suppressed: true,
                    reason: 'emergency_payment_mutations_disabled',
                    currentStatus,
                    targetStatus: mapped,
                },
            });

            return {
                received: true,
                deduped: false,
                intentId: intent.intentId,
                suppressed: true,
                reason: 'emergency_payment_mutations_disabled',
            };
        }

        const captureEvent = parsedEvent.eventType === 'payment.captured'
            && mapped === PAYMENT_STATUSES.CAPTURED;
        let cancelledOrderForCapture = null;
        if (captureEvent) {
            cancelledOrderForCapture = await findCancelledOrderForIntent(intent);
            if (cancelledOrderForCapture) {
                logger.warn('payment.webhook_cancelled_order_compensation_required', {
                    eventId: parsedEvent.eventId,
                    eventType: parsedEvent.eventType,
                    intentId: intent.intentId,
                    orderId: String(cancelledOrderForCapture._id),
                    currentStatus,
                    targetStatus: mapped,
                    currentOrderStatus: cancelledOrderForCapture.orderStatus || '',
                });
            }
        }

        // Conditional write: the intent snapshot above was read before the
        // provider assertions ran, and a concurrent confirm/capture may have
        // changed the status meanwhile. The status precondition makes a stale
        // snapshot no-op instead of clobbering newer state (same pattern as
        // captureIntentNow). No status change rides along when the event type
        // maps to nothing.
        const webhookMutation = { $set: {} };
        if (mapped) {
            webhookMutation.$set.status = mapped;
        }
        if (parsedEvent.paymentId) {
            webhookMutation.$set.providerPaymentId = parsedEvent.paymentId;
        }
        const webhookPayment = parsed?.payload?.payment?.entity || null;
        if (webhookPayment && typeof provider.parsePaymentAmounts === 'function') {
            const amountInfo = provider.parsePaymentAmounts(webhookPayment);
            if (amountInfo?.baseCurrency && amountInfo.baseAmount !== null) {
                webhookMutation.$set.providerBaseAmount = amountInfo.baseAmount;
                webhookMutation.$set.providerBaseCurrency = amountInfo.baseCurrency;
                webhookMutation.$set['metadata.providerSettlement'] = {
                    amount: amountInfo.baseAmount,
                    currency: amountInfo.baseCurrency,
                    international: Boolean(amountInfo.international),
                };
            }
        }
        if (parsedEvent.eventType === 'payment.authorized') {
            webhookMutation.$set.authorizedAt = new Date();
        }
        if (parsedEvent.eventType === 'payment.captured') {
            webhookMutation.$set.capturedAt = new Date();
        }
        if (
            parsedEvent.eventType === 'refund.processed'
            && String(intent.metadata?.purpose || '') === ESCROW_PAYMENT_PURPOSE
            && parsedEvent.refundId
        ) {
            // Record the provider refund before the local createEscrowRefund save
            // can run. If the webhook wins the race, the next cancel retry sees
            // REFUNDED and adopts this id instead of issuing a second refund.
            webhookMutation.$set['metadata.escrowRefundId'] = String(parsedEvent.refundId);
            webhookMutation.$set['metadata.escrowRefundedAt'] = new Date().toISOString();
            webhookMutation.$set['metadata.escrowRefundSource'] = 'webhook';
        }

        const mutationResult = await runInMongoTransaction(async (session) => {
            let mutatedIntent = null;
            for (let attempt = 0; attempt < 3 && !mutatedIntent; attempt += 1) {
                const freshQuery = PaymentIntent.findById(intent._id);
                if (session) freshQuery.session(session);
                const fresh = await freshQuery;
                if (!fresh) {
                    throw new AppError('Payment intent not found for webhook', 404);
                }
                if (!canTransitionPaymentStatus({ currentStatus: fresh.status, targetStatus: mapped })) {
                    return {
                        outcome: 'discarded',
                        reason: 'concurrent_status_change',
                        currentStatus: fresh.status,
                        targetStatus: mapped,
                    };
                }
                if (Object.keys(webhookMutation.$set).length === 0) {
                    // Event maps to no status and carries no other fields;
                    // nothing to persist (the previous read-modify-save was a
                    // no-op here too).
                    mutatedIntent = fresh;
                    break;
                }
                const updateQuery = PaymentIntent.findOneAndUpdate(
                    { _id: intent._id, status: fresh.status },
                    webhookMutation,
                    { returnDocument: 'after', ...(session ? { session } : {}) }
                );
                mutatedIntent = await updateQuery;
            }

            if (!mutatedIntent) {
                // Persistently contested write: leave the intent untouched and
                // keep the event on the ledger for reconciliation instead of
                // guessing.
                return {
                    outcome: 'discarded',
                    reason: 'concurrent_status_change_unresolved',
                    currentStatus,
                    targetStatus: mapped,
                };
            }

            const cancelledAfterCapture = captureEvent
                ? await reconcileCapturedOrder(mutatedIntent, session)
                : false;
            const processedPayload = cancelledOrderForCapture
                ? {
                    ...parsed,
                    processingMeta: {
                        compensated: true,
                        reason: 'order_cancelled_after_capture',
                        currentOrderStatus: cancelledOrderForCapture.orderStatus || '',
                    },
                }
                : parsed;
            const finalPayload = replay
                ? {
                    ...processedPayload,
                    processingMeta: {
                        ...(processedPayload.processingMeta || {}),
                        suppressed: false,
                        discarded: false,
                        replayedAt: new Date(),
                    },
                }
                : processedPayload;
            const finalized = await finalizeWebhookClaim({
                event: claimEvent,
                leaseToken,
                processingState: 'processed',
                payload: finalPayload,
                payloadHash: hashPayload(finalPayload),
                session,
            });
            if (!finalized) {
                throw new AppError('Payment webhook claim lease was lost before completion. Retry shortly.', 503);
            }
            return {
                outcome: 'processed',
                mutatedIntent,
                cancelledAfterCapture,
            };
        }, { label: 'payment.webhook' });

        if (mutationResult.outcome === 'discarded') {
            await finalizeStandaloneClaim('discarded', {
                ...parsed,
                processingMeta: {
                    discarded: true,
                    reason: mutationResult.reason,
                    currentStatus: mutationResult.currentStatus,
                    targetStatus: mutationResult.targetStatus,
                },
            });
            return {
                received: true,
                deduped: false,
                intentId: intent.intentId,
                discarded: true,
                reason: mutationResult.reason,
            };
        }

        // The processed marker committed with the intent update. Refund order
        // settlement is idempotent and lock-protected; if it fails here, the
        // provider retry hits the dedupe branch which re-applies it.
        claimFinalized = true;
        if (parsedEvent.eventType === 'refund.processed') {
            await applyRefundWebhookToOrder({ intent: mutationResult.mutatedIntent, parsedEvent });
        }

        return {
            received: true,
            deduped: false,
            ...(replay ? { replayed: true } : {}),
            compensated: mutationResult.cancelledAfterCapture,
            intentId: intent.intentId,
        };
    } catch (error) {
        if (!claimFinalized) {
            try {
                await releaseWebhookClaim({
                    event: claimEvent,
                    leaseToken,
                    restore: restorePrevious,
                });
            } catch (releaseError) {
                logger.error('payment.webhook_claim_release_failed', {
                    eventId: parsedEvent.eventId,
                    intentId: intent.intentId,
                    error: releaseError?.message || 'unknown',
                });
            }
        }
        throw error;
    }
};

const processRazorpayWebhook = async ({ signature, rawBody }) => processProviderWebhook({
    gatewayId: 'razorpay',
    signature,
    rawBody,
});

const processStripeWebhook = async ({ signature, rawBody }) => processProviderWebhook({
    gatewayId: 'stripe',
    signature,
    rawBody,
});

// Terminal capture failures must cancel the stranded order (restock +
// notify), but that order-domain logic lives in orderService, which imports
// this module — so orderService registers its handler here via its require
// side effect and the payment runtime stays cycle-free.
let terminalCaptureFailureHandler = null;
const setTerminalCaptureFailureHandler = (handler) => {
    terminalCaptureFailureHandler = typeof handler === 'function' ? handler : null;
};

const handleTerminalCaptureFailure = async ({ intentId }) => {
    if (!terminalCaptureFailureHandler) {
        logger.warn('payment.capture_terminal_failure_no_handler', { intentId });
        return { handled: false, reason: 'no_handler' };
    }
    try {
        return await terminalCaptureFailureHandler({
            intentId,
            reason: 'Payment capture failed after retries',
        });
    } catch (error) {
        logger.error('payment.capture_terminal_failure_handler_error', {
            intentId,
            error: error.message,
        });
        return { handled: false, reason: 'handler_error', error: error.message };
    }
};

const processOutboxTask = async (task, explicitLeaseToken = null) => {
    const taskId = task?._id;
    const leaseToken = explicitLeaseToken || task?.leaseToken;
    if (!taskId || !leaseToken) {
        throw new AppError('Outbox task must be claimed with a lease before processing', 500);
    }

    const finish = async (update) => {
        const finalized = await finalizeOutboxTask({ taskId, leaseToken, update });
        if (!finalized) {
            logger.warn('payment.outbox_lease_lost', {
                taskId: String(taskId),
                taskType: task.taskType,
                intentId: task.intentId,
            });
        }
        return finalized;
    };

    const leaseHeld = await assertOutboxLeaseHeld({ taskId, leaseToken });
    if (!leaseHeld) {
        logger.warn('payment.outbox_lease_lost_before_processing', {
            taskId: String(taskId),
            taskType: task.taskType,
            intentId: task.intentId,
        });
        return;
    }

    try {
        if (task.taskType === 'capture') {
            await captureIntentNow({ intentId: task.intentId });
            await finish({ status: 'done', lastError: '' });
        } else if (task.taskType === 'refund') {
            // A write-ahead refund task may have been queued before an inline
            // refund succeeded; skip already-resolved requests instead of
            // double-executing or clobbering the resolved entry status.
            // 'approved' is the manual bank-transfer outcome on non-digital
            // orders — it authorizes no provider money movement, so a provider
            // refund task must never execute it.
            const entryStatus = await getRefundEntryStatus({
                orderId: task.payload?.orderId,
                requestId: task.payload?.requestId,
            });
            if (['processed', 'rejected', 'approved'].includes(entryStatus)) {
                await finish({ status: 'done', lastError: '' });
                return;
            }
            const refundResult = await createRefundForIntent({
                actorUserId: task.payload?.actorUserId || null,
                isAdmin: true,
                intentId: task.intentId,
                amount: task.payload?.amount ?? undefined,
                amountMode: task.payload?.amountMode || 'settlement',
                reason: task.payload?.reason || 'queued_refund_retry',
                requestId: task.payload?.requestId || '',
            });

            const refundStatus = getRefundCommandStatus(refundResult.status);
            if (!(await assertOutboxLeaseHeld({ taskId, leaseToken }))) {
                logger.warn('payment.outbox_lease_lost_before_refund_entry_update', {
                    taskId: String(taskId),
                    taskType: task.taskType,
                    intentId: task.intentId,
                });
                return;
            }
            await updateOrderCommandRefundEntry({
                orderId: task.payload?.orderId,
                requestId: task.payload?.requestId,
                status: refundStatus,
                message: refundStatus === 'processed'
                    ? `Refund processed (${refundResult.status})`
                    : `Refund ${refundStatus} (${refundResult.status})`,
                refundId: refundResult.refundId || '',
                processedAt: refundStatus === 'processed' ? new Date() : null,
            });
            if (refundStatus === 'pending') {
                await finish({
                    status: 'pending',
                    lastError: '',
                    nextRunAt: new Date(Date.now() + 60 * 1000),
                });
                return;
            }
            await finish({ status: 'done', lastError: '' });
        } else {
            throw new AppError(`Unsupported outbox task type: ${task.taskType}`, 400);
        }
    } catch (error) {
        // Lock contention (an inline refund or a refund webhook currently
        // holding the intent refund lock) is transient, not terminal: retry
        // with backoff instead of rejecting the customer's refund request.
        const isLockContention = Number(error?.statusCode || 500) === 409
            && /refund.*already in progress/i.test(String(error?.message || ''));
        // SECURITY (BUG-R2-C1-A2-H2): a provider that replayed an
        // already-recorded refund means the money moved on an EARLIER attempt.
        // Retrying cannot change that, and failing the task marks the customer-
        // facing command entry 'rejected' for a refund that was in fact
        // processed — a false denial sitting next to a truthful ledger. Retire
        // the task as done and leave the ledger alone.
        const isReplayedProviderRefund = /provider replayed an already-recorded refund/i
            .test(String(error?.message || ''));
        if (isReplayedProviderRefund) {
            logger.warn('payments.refund_provider_replay_detected', {
                intentId: task.intentId,
                requestId: task.payload?.requestId,
                message: error.message,
            });
            await finish({ status: 'done', lastError: error.message });
            return;
        }
        const isRetryable = Number(error?.statusCode || 500) >= 500 || isLockContention;
        const retryCount = Number(task.retryCount || 0) + 1;
        const lastError = error.message;

        if (!isRetryable || retryCount >= MAX_OUTBOX_RETRIES) {
            // Terminal failure side effects run only after the lease-fenced
            // transition to 'failed' succeeds, so a stale worker cannot reject
            // a refund entry or cancel an order owned by a newer lease holder.
            const finalized = await finish({
                status: 'failed',
                retryCount,
                lastError,
                nextRunAt: new Date(Date.now() + (60 * 60 * 1000)),
            });
            if (!finalized) return;
            if (task.taskType === 'refund') {
                await updateOrderCommandRefundEntry({
                    orderId: task.payload?.orderId,
                    requestId: task.payload?.requestId,
                    status: 'rejected',
                    message: error.message || 'Refund retry exhausted',
                    processedAt: null,
                });
            }
            if (task.taskType === 'capture') {
                await handleTerminalCaptureFailure({ intentId: task.intentId });
            }
        } else {
            const backoffMs = Math.min((2 ** retryCount) * 1000, 5 * 60 * 1000);
            const finalized = await finish({
                status: 'pending',
                retryCount,
                lastError,
                nextRunAt: new Date(Date.now() + backoffMs),
            });
            if (!finalized) return;
            if (task.taskType === 'refund') {
                await updateOrderCommandRefundEntry({
                    orderId: task.payload?.orderId,
                    requestId: task.payload?.requestId,
                    status: 'pending',
                    message: `Retry scheduled: ${error.message || 'provider temporary failure'}`,
                    processedAt: null,
                });
            }
        }
    }
};

const runOutboxCycle = async () => {
    // Atomically claim up to 20 due tasks. Processing tasks whose lease
    // expired are taken over with a fresh lease token by claimOutboxTask
    // instead of being blindly reset to pending.
    for (let i = 0; i < 20; i += 1) {
        const task = await claimOutboxTask({ workerId: WORKER_ID });
        if (!task) break; // Exhausted queue
        await processOutboxTask(task, task.leaseToken);
    }
};

let outboxTimer = null;
const startPaymentOutboxWorker = () => {
    if (outboxTimer || !flags.paymentsEnabled) return;
    outboxTimer = setInterval(() => {
        withCronMonitor(
            'payment-outbox',
            () => runOutboxCycle(),
            { schedule: { type: 'interval', value: 1, unit: 'minute' } },
        ).catch((error) => {
            logger.error('payment_outbox.cycle_failed', { error: error.message });
        });
    }, OUTBOX_POLL_MS);
};

const stopPaymentOutboxWorker = () => {
    if (outboxTimer) {
        clearInterval(outboxTimer);
        outboxTimer = null;
    }
};

const getPaymentOutboxStatsWithWorker = async () => {
    const stats = await getPaymentOutboxStats();
    return {
        ...stats,
        workerRunning: Boolean(outboxTimer),
    };
};

const listUserPaymentMethods = async ({ userId }) => {
    if (!flags.paymentSavedMethodsEnabled) return [];
    const methods = await PaymentMethod.find({ user: userId, status: 'active' })
        .sort({ isDefault: -1, updatedAt: -1 })
        .lean();
    return methods.map(decorateStoredPaymentMethod);
};

const listPaymentCapabilities = async ({ userId }) => {
    await ensurePaymentsEnabled();

    let provider = null;
    try {
        provider = await getPaymentProvider({
            currency: 'INR',
            paymentMethod: 'CARD',
            userId,
        });
    } catch (error) {
        logger.warn('payment.capabilities_provider_unavailable', {
            userId: String(userId || ''),
            error: error.message,
        });
    }

    const [capabilities, savedMethods] = await Promise.all([
        getPaymentCapabilities({ provider, allowFallback: true }),
        flags.paymentSavedMethodsEnabled ? listUserPaymentMethods({ userId }) : [],
    ]);

    const savedMethodSummary = {
        total: savedMethods.length,
        byType: {
            upi: savedMethods.filter((method) => method.type === 'upi').length,
            card: savedMethods.filter((method) => method.type === 'card').length,
            wallet: savedMethods.filter((method) => method.type === 'wallet').length,
            bank: savedMethods.filter((method) => method.type === 'bank').length,
        },
    };

    return {
        ...capabilities,
        savedMethodSummary,
    };
};

const listNetbankingBanks = async ({ userId }) => {
    await ensurePaymentsEnabled();

    const provider = await getPaymentProvider({
        gatewayId: 'razorpay',
        currency: 'INR',
        paymentMethod: 'NETBANKING',
        userId,
    });
    const [catalog, storedMethods] = await Promise.all([
        getNetbankingBankCatalog({ provider, allowFallback: true }),
        flags.paymentSavedMethodsEnabled
            ? PaymentMethod.find({ user: userId, status: 'active', type: 'bank' })
                .sort({ isDefault: -1, updatedAt: -1 })
                .lean()
            : [],
    ]);

    const savedBanks = storedMethods
        .map(normalizeSavedBankPreference)
        .filter(Boolean);
    const defaultSavedBank = savedBanks.find((bank) => bank.isDefault) || null;

    return {
        ...catalog,
        defaultBankCode: defaultSavedBank?.bankCode || '',
        savedBanks,
        banks: annotateBankCatalogEntries(catalog.banks, savedBanks),
        featuredBanks: annotateBankCatalogEntries(catalog.featuredBanks, savedBanks),
    };
};

const createPaymentMethodSetupIntent = async ({ user, provider = 'stripe', type = 'card' }) => {
    await ensurePaymentsEnabled();
    if (!flags.paymentSavedMethodsEnabled) {
        throw new AppError('Saved payment methods are disabled', 403);
    }

    const normalizedProvider = String(provider || 'stripe').trim().toLowerCase();
    const normalizedType = String(type || 'card').trim().toLowerCase();
    if (normalizedProvider !== 'stripe' || normalizedType !== 'card') {
        throw new AppError('Manual card enrollment is currently supported through Stripe only', 409);
    }

    const stripeProvider = await getPaymentProvider({
        gatewayId: 'stripe',
        paymentMethod: 'CARD',
        userId: user?._id,
    });
    if (typeof stripeProvider.createSetupIntent !== 'function') {
        throw new AppError('Stripe setup intents are unavailable from the configured provider', 503);
    }

    const setupIntent = await stripeProvider.createSetupIntent({
        user,
        metadata: {
            userId: String(user?._id || ''),
            userEmail: String(user?.email || ''),
            setupSource: 'profile',
        },
    });

    return {
        provider: 'stripe',
        type: 'card',
        publishableKey: stripeProvider.publishableKey,
        setupIntentId: setupIntent.id,
        clientSecret: setupIntent.client_secret,
    };
};

const PAYMENT_METHOD_ENROLLMENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const getRecentIntentBinding = async ({ userId, providerMethodId, paymentIntentId = '' }) => {
    const normalizedIntentId = String(paymentIntentId || '').trim();
    const query = {
        user: userId,
        status: { $in: [PAYMENT_STATUSES.AUTHORIZED, PAYMENT_STATUSES.CAPTURED] },
        authorizedAt: { $gte: new Date(Date.now() - PAYMENT_METHOD_ENROLLMENT_MAX_AGE_MS) },
        'metadata.providerMethodSnapshot.providerMethodId': providerMethodId,
    };

    if (normalizedIntentId) {
        query.intentId = normalizedIntentId;
    }

    return PaymentIntent.findOne(query).sort({ authorizedAt: -1 });
};

const upsertManuallyVerifiedPaymentMethod = async ({
    userId,
    providerMethodId,
    payload,
    requestedDefault = false,
}) => {
    const existingMethod = await PaymentMethod.findOne({ user: userId, providerMethodId }).lean();
    const existingDefault = await PaymentMethod.findOne({ user: userId, status: 'active', isDefault: true }).lean();
    const makeDefault = Boolean(requestedDefault) || !existingDefault;

    if (makeDefault) {
        await PaymentMethod.updateMany({ user: userId }, { $set: { isDefault: false } });
    }

    await PaymentMethod.updateOne(
        { user: userId, providerMethodId },
        {
            $set: {
                ...payload,
                isDefault: makeDefault ? true : Boolean(existingMethod?.isDefault),
            },
        },
        { upsert: true }
    );

    const storedMethod = await PaymentMethod.findOne({ user: userId, providerMethodId }).lean();
    return decorateStoredPaymentMethod(storedMethod);
};

const saveSetupIntentPaymentMethod = async ({ userId, method, providerSetupIntentId }) => {
    const normalizedProvider = String(method.provider || 'stripe').trim().toLowerCase();
    if (normalizedProvider !== 'stripe') {
        throw new AppError('Setup intent enrollment is currently supported for Stripe only', 409);
    }

    const stripeProvider = await getPaymentProvider({
        gatewayId: 'stripe',
        paymentMethod: 'CARD',
        userId,
    });
    if (typeof stripeProvider.fetchSetupIntent !== 'function') {
        throw new AppError('Stripe setup intent verification is unavailable from the configured provider', 503);
    }

    let setupIntent;
    try {
        setupIntent = await stripeProvider.fetchSetupIntent(providerSetupIntentId);
    } catch (error) {
        throw new AppError('Unable to verify setup intent with provider right now. Please retry.', 502);
    }

    if (String(setupIntent.status || '').trim().toLowerCase() !== 'succeeded') {
        throw new AppError('Payment method setup is not complete yet', 409);
    }

    if (String(setupIntent.metadata?.userId || '') !== String(userId)) {
        throw new AppError('Unable to establish payment method ownership for this user', 403);
    }

    const providerMethodSnapshot = normalizeProviderMethodSnapshot(
        stripeProvider.parseSetupPaymentMethod(setupIntent || {})
    );
    const providerMethodId = String(providerMethodSnapshot.providerMethodId || '').trim();
    if (!providerMethodId) {
        throw new AppError('Provider setup intent did not return a reusable payment method', 409);
    }
    if (method.providerMethodId && String(method.providerMethodId).trim() !== providerMethodId) {
        throw new AppError('Provider method does not match the verified setup intent', 403);
    }
    if (String(providerMethodSnapshot.type || '').trim().toLowerCase() !== 'card') {
        throw new AppError('Only card payment methods can be enrolled through Stripe setup right now', 409);
    }

    return upsertManuallyVerifiedPaymentMethod({
        userId,
        providerMethodId,
        requestedDefault: Boolean(method.isDefault),
        payload: {
            user: userId,
            provider: 'stripe',
            providerMethodId,
            type: 'card',
            brand: providerMethodSnapshot.brand || method.brand || 'Card',
            last4: providerMethodSnapshot.last4 || method.last4 || '',
            status: 'active',
            fingerprintHash: hashPayload(`${providerMethodId}|card|${providerMethodSnapshot.last4 || method.last4 || ''}`),
            metadata: {
                ...(method.metadata || {}),
                enrollmentSource: 'settings',
                setupIntentId: providerSetupIntentId,
            },
        },
    });
};

const saveNetbankingBankPreference = async ({ userId, method }) => {
    const bankCode = normalizeNetbankingBankCode(method?.metadata?.bankCode || method.providerMethodId);
    if (!bankCode) throw new AppError('bankCode is required for netbanking preferences', 400);

    const provider = await getPaymentProvider({
        gatewayId: 'razorpay',
        currency: 'INR',
        paymentMethod: 'NETBANKING',
        userId,
    });
    const catalog = await getNetbankingBankCatalog({
        provider,
        allowFallback: false,
    });
    const providerBank = resolveNetbankingBank(catalog, bankCode);
    if (!providerBank) {
        throw new AppError('Selected bank is not available for netbanking right now', 409);
    }

    return upsertManuallyVerifiedPaymentMethod({
        userId,
        providerMethodId: providerBank.code,
        requestedDefault: Boolean(method.isDefault),
        payload: {
            user: userId,
            provider: provider.name || 'razorpay',
            providerMethodId: providerBank.code,
            type: 'bank',
            brand: providerBank.name,
            last4: '',
            status: 'active',
            fingerprintHash: hashPayload(`${providerBank.code}|bank|netbanking`),
            metadata: {
                ...(method.metadata || {}),
                enrollmentSource: 'settings',
                bankCode: providerBank.code,
                bankName: providerBank.name,
            },
        },
    });
};

const saveUserPaymentMethod = async ({ userId, method, paymentIntentId = '' }) => {
    if (!flags.paymentSavedMethodsEnabled) {
        throw new AppError('Saved payment methods are disabled', 403);
    }

    const providerSetupIntentId = String(method.providerSetupIntentId || '').trim();
    if (providerSetupIntentId) {
        return saveSetupIntentPaymentMethod({ userId, method, providerSetupIntentId });
    }

    const isManualNetbankingPreference = (
        String(method.type || '').trim().toLowerCase() === 'bank'
        && String(method.metadata?.enrollmentSource || '').trim().toLowerCase() === 'settings'
        && !String(paymentIntentId || method.paymentIntentId || '').trim()
    );
    if (isManualNetbankingPreference) {
        return saveNetbankingBankPreference({ userId, method });
    }

    const providerMethodId = String(method.providerMethodId || '').trim();
    if (!providerMethodId) throw new AppError('providerMethodId is required', 400);

    const bindingIntent = await getRecentIntentBinding({
        userId,
        providerMethodId,
        paymentIntentId,
    });
    if (!bindingIntent || !bindingIntent.providerPaymentId) {
        throw new AppError('Unable to establish payment method ownership for this user', 403);
    }

    const provider = await getPaymentProvider({
        gatewayId: bindingIntent.provider,
        amount: bindingIntent.amount,
        currency: bindingIntent.currency,
        paymentMethod: bindingIntent.method,
        userId: bindingIntent.user,
    });

    let providerPayment;
    try {
        providerPayment = await provider.fetchPayment(bindingIntent.providerPaymentId);
    } catch (error) {
        throw new AppError('Unable to verify payment method with provider right now. Please retry.', 502);
    }

    const providerMethodSnapshot = normalizeProviderMethodSnapshot(provider.parsePaymentMethod(providerPayment || {}));
    if (providerMethodSnapshot.providerMethodId !== providerMethodId) {
        throw new AppError('Unable to establish payment method ownership for this user', 403);
    }

    if (String(providerPayment.order_id || bindingIntent.providerOrderId) !== String(bindingIntent.providerOrderId)) {
        throw new AppError('Unable to establish payment method ownership for this user', 403);
    }

    const payload = {
        user: userId,
        provider: bindingIntent.provider || method.provider || flags.paymentProvider || 'razorpay',
        providerMethodId,
        type: providerMethodSnapshot.type || method.type || 'other',
        brand: providerMethodSnapshot.brand || method.brand || '',
        last4: providerMethodSnapshot.last4 || method.last4 || '',
        status: 'active',
        fingerprintHash: hashPayload(`${providerMethodId}|${providerMethodSnapshot.type || method.type || 'other'}|${providerMethodSnapshot.last4 || method.last4 || ''}`),
        metadata: {
            ...(method.metadata || {}),
            ...(providerMethodSnapshot.bankCode ? {
                bankCode: providerMethodSnapshot.bankCode,
                bankName: providerMethodSnapshot.bankName || providerMethodSnapshot.brand || '',
            } : {}),
        },
    };

    await PaymentMethod.updateOne(
        { user: userId, providerMethodId },
        { $set: payload, $setOnInsert: { isDefault: false } },
        { upsert: true }
    );

    const storedMethod = await PaymentMethod.findOne({ user: userId, providerMethodId }).lean();
    return decorateStoredPaymentMethod(storedMethod);
};

const deleteUserPaymentMethod = async ({ userId, methodId }) => {
    const method = await PaymentMethod.findOne({ _id: methodId, user: userId });
    if (!method) throw new AppError('Payment method not found', 404);
    method.status = 'inactive';
    method.isDefault = false;
    await method.save();
    return { success: true };
};

const setDefaultPaymentMethod = async ({ userId, methodId }) => {
    const method = await PaymentMethod.findOne({ _id: methodId, user: userId, status: 'active' });
    if (!method) throw new AppError('Payment method not found', 404);

    await PaymentMethod.updateMany({ user: userId }, { $set: { isDefault: false } });
    method.isDefault = true;
    await method.save();
    return method.toObject();
};

const listAdminPaymentIntents = async ({ page = 1, limit = 20, status, provider, method }) => {
    const skip = (Math.max(Number(page), 1) - 1) * Math.max(Number(limit), 1);
    const query = {};
    if (status) query.status = status;
    if (provider) query.provider = provider;
    if (method) query.method = method;

    const [items, total] = await Promise.all([
        PaymentIntent.find(query)
            .populate('user', 'name email phone')
            .populate('order', '_id totalPrice paymentState createdAt settlementCurrency settlementAmount presentmentCurrency presentmentTotalPrice')
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(Math.max(Number(limit), 1))
            .lean(),
        PaymentIntent.countDocuments(query),
    ]);

    return { items, total };
};

module.exports = {
    createPaymentIntent,
    confirmPaymentIntent,
    getPaymentIntentForUser,
    processRazorpayWebhook,
    processStripeWebhook,
    validatePaymentIntentForOrder,
    linkIntentToOrder,
    releaseIntentOrderClaim,
    scheduleCaptureTask,
    scheduleRefundTask,
    captureIntentNow,
    createRefundForIntent,
    createEscrowRefundForIntent,
    releaseEscrowAuthorizationForIntent,
    // Exported for the settlement-variance regression suite: the order-side
    // write is otherwise only reachable through capture, and the assertion is
    // about the recorded financial record, not about capture itself.
    reconcileCapturedOrder,
    runOutboxCycle,
    startPaymentOutboxWorker,
    stopPaymentOutboxWorker,
    setTerminalCaptureFailureHandler,
    getPaymentOutboxStats: getPaymentOutboxStatsWithWorker,
    markChallengeVerified,
    listUserPaymentMethods,
    listPaymentCapabilities,
    listNetbankingBanks,
    createPaymentMethodSetupIntent,
    saveUserPaymentMethod,
    deleteUserPaymentMethod,
    setDefaultPaymentMethod,
    listAdminPaymentIntents,
};
