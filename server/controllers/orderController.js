const {
    normalizeCommandCenter,
    createCommandId,
    appendOrderStatusEvent,
    resolveOrderItemForCommand,
    notifyOrderOwnerAdminAction,
    cancelOrderByActor,
    getOrderTimelineData,
    DIGITAL_PAYMENT_METHODS,
    getReturnWindowDays,
    isOrderDelivered,
    isPreShipmentOrder,
    isInsideReturnWindow,
    hasActiveCommandRequest,
    applyRefundCancellationSideEffects,
    raiseRefundCancellationAlert,
    dispatchOrderShipment,
    recordShipmentCheckpoint,
} = require('../services/orderService');
const logger = require('../utils/logger');
const { sanitizeProductTitle } = require('../services/catalog/normalizer');
const { checkServiceability } = require('../services/deliveryServiceabilityService');
const { getRequiredIdempotencyKey, getStableUserKey } = require('../services/payments/idempotencyService');
const { placeOrderWithIdempotency } = require('../services/orderPlacementService');
const {
    PRICING_VERSION,
    buildOrderQuote,
} = require('../services/orderPricingService');
const {
    createRefundForIntent,
    scheduleRefundTask,
} = require('../services/payments/paymentService');
const {
    resolveRefundAmounts,
    buildRefundEntry,
    buildRefundMutation,
    getRefundCommandStatus,
} = require('../services/payments/refundState');
const {
    toStoredMinorUnits,
} = require('../services/payments/moneyStorage');
const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const AppError = require('../utils/AppError');
const Order = require('../models/Order');
const Product = require('../models/Product');
const { assessFraudDecision } = require('../services/fraudDecisioningService');
const { applyCartCommands, buildLegacyCartResponse } = require('../services/cartService');
const { recordAuthSecurityEvent } = require('../services/authSecurityTelemetryService');

const ORDER_LIST_DEFAULT_LIMIT = 20;
const ORDER_LIST_MAX_LIMIT = 100;
const ORDER_SORT = Object.freeze({ createdAt: -1, _id: -1 });
const ORDER_STATUS_FILTERS = new Set(['placed', 'processing', 'shipped', 'delivered', 'cancelled']);

const parseBooleanQuery = (value) => ['1', 'true', 'yes'].includes(String(value || '').trim().toLowerCase());

const parseOrderListLimit = (value) => {
    if (value === undefined || value === null || value === '') {
        return ORDER_LIST_DEFAULT_LIMIT;
    }
    const parsed = Number.parseInt(String(value), 10);
    if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new AppError('Order list limit must be a positive integer', 400);
    }
    return Math.min(parsed, ORDER_LIST_MAX_LIMIT);
};

const encodeOrderCursor = (order) => {
    if (!order?.createdAt || !order?._id) return null;
    return Buffer.from(JSON.stringify({
        createdAt: new Date(order.createdAt).toISOString(),
        id: String(order._id),
    })).toString('base64url');
};

const decodeOrderCursor = (cursor) => {
    if (!cursor) return null;
    try {
        const parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
        const createdAt = new Date(parsed?.createdAt);
        const id = String(parsed?.id || '');
        if (!Number.isFinite(createdAt.getTime()) || !mongoose.Types.ObjectId.isValid(id)) {
            throw new Error('invalid cursor');
        }
        return {
            createdAt,
            id: new mongoose.Types.ObjectId(id),
        };
    } catch {
        throw new AppError('Invalid order pagination cursor', 400);
    }
};

const buildCursorFilter = (cursor) => {
    const decoded = decodeOrderCursor(cursor);
    if (!decoded) return null;
    return {
        $or: [
            { createdAt: { $lt: decoded.createdAt } },
            { createdAt: decoded.createdAt, _id: { $lt: decoded.id } },
        ],
    };
};

const mergeFilters = (baseFilter, cursorFilter) => {
    if (!cursorFilter) return baseFilter;
    if (!Object.keys(baseFilter).length) return cursorFilter;
    return { $and: [baseFilter, cursorFilter] };
};

const parseOrderListDate = (value, label) => {
    if (!value) return null;
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) {
        throw new AppError(`Invalid ${label} date filter`, 400);
    }
    return date;
};

const buildAdminOrderFilter = (query = {}) => {
    const filter = {};
    const status = String(query.status || query.orderStatus || '').trim().toLowerCase();
    if (status) {
        if (!ORDER_STATUS_FILTERS.has(status)) {
            throw new AppError('Invalid order status filter', 400);
        }
        filter.orderStatus = status;
    }

    const paymentState = String(query.paymentState || query.paymentStatus || '').trim().toLowerCase();
    if (paymentState) {
        filter.paymentState = paymentState;
    }

    const userId = String(query.user || query.userId || '').trim();
    if (userId) {
        if (!mongoose.Types.ObjectId.isValid(userId)) {
            throw new AppError('Invalid user filter', 400);
        }
        filter.user = new mongoose.Types.ObjectId(userId);
    }

    const createdAfter = parseOrderListDate(query.createdAfter || query.from || query.dateFrom, 'createdAfter');
    const createdBefore = parseOrderListDate(query.createdBefore || query.to || query.dateTo, 'createdBefore');
    if (createdAfter || createdBefore) {
        filter.createdAt = {};
        if (createdAfter) filter.createdAt.$gte = createdAfter;
        if (createdBefore) filter.createdAt.$lte = createdBefore;
    }

    const search = String(query.search || '').trim();
    if (search) {
        if (mongoose.Types.ObjectId.isValid(search)) {
            filter._id = new mongoose.Types.ObjectId(search);
        } else {
            filter.paymentIntentId = search;
        }
    }

    return filter;
};

const buildCustomerOrderFilter = (userId, query = {}) => {
    const filter = { user: userId };
    const status = String(query.status || '').trim().toLowerCase();
    if (status) {
        if (!ORDER_STATUS_FILTERS.has(status)) {
            throw new AppError('Invalid order status filter', 400);
        }
        filter.orderStatus = status;
    }

    const createdAfter = parseOrderListDate(query.createdAfter, 'createdAfter');
    const createdBefore = parseOrderListDate(query.createdBefore, 'createdBefore');
    if (createdAfter || createdBefore) {
        filter.createdAt = {};
        if (createdAfter) filter.createdAt.$gte = createdAfter;
        if (createdBefore) filter.createdAt.$lte = createdBefore;
    }

    const search = String(query.search || '').trim();
    if (search) {
        if (mongoose.Types.ObjectId.isValid(search)) {
            filter._id = new mongoose.Types.ObjectId(search);
        } else {
            filter.paymentIntentId = search;
        }
    }

    return filter;
};

const runOrderListQuery = async ({
    req,
    baseFilter = {},
    populateUser = false,
}) => {
    const limit = parseOrderListLimit(req.query?.limit);
    const cursorFilter = buildCursorFilter(req.query?.cursor);
    const findFilter = mergeFilters(baseFilter, cursorFilter);
    let query = Order.find(findFilter);
    if (populateUser) {
        query = query.populate('user', 'id name email');
    }
    const orders = await query
        .sort(ORDER_SORT)
        .limit(limit + 1)
        .lean();
    const hasMore = orders.length > limit;
    const pageOrders = (hasMore ? orders.slice(0, limit) : orders).map((order) => ({
        ...order,
        orderItems: Array.isArray(order.orderItems)
            ? order.orderItems.map((item) => ({
                ...item,
                title: sanitizeProductTitle(item?.title) || item?.title,
            }))
            : order.orderItems,
    }));
    const pagination = {
        limit,
        hasMore,
        nextCursor: hasMore ? encodeOrderCursor(pageOrders[pageOrders.length - 1]) : null,
    };

    if (parseBooleanQuery(req.query?.includeTotal)) {
        const total = await Order.countDocuments(baseFilter);
        pagination.total = total;
        pagination.pages = Math.ceil(total / limit);
    }

    return {
        success: true,
        orders: pageOrders,
        count: pageOrders.length,
        pagination,
    };
};

const buildFraudRequestMeta = (req) => ({
    ip: req.ip || req.connection?.remoteAddress || '',
    userAgent: req.headers['user-agent'] || '',
    requestId: req.id || req.requestId || req.headers['x-request-id'] || '',
});

const toTimelineDate = (value) => {
    const date = value ? new Date(value) : null;
    return date && Number.isFinite(date.getTime()) ? date : null;
};

const sortTimelineEvents = (events = []) => (
    [...events].sort((a, b) => {
        const aTime = toTimelineDate(a.at)?.getTime() || 0;
        const bTime = toTimelineDate(b.at)?.getTime() || 0;
        return aTime - bTime;
    })
);

const eventSeverityFromState = (state = '') => {
    const normalized = String(state || '').toLowerCase();
    if (normalized.includes('fail') || normalized.includes('blocked')) return 'critical';
    if (normalized.includes('pending') || normalized.includes('retry') || normalized.includes('challenge')) return 'warning';
    return 'ok';
};

const getCommandCenterArray = (order, key) => {
    order.commandCenter = order.commandCenter || {};
    order.commandCenter[key] = Array.isArray(order.commandCenter[key]) ? order.commandCenter[key] : [];
    return order.commandCenter[key];
};

const isOrderFullyRefunded = (order) => (
    Boolean(order?.refundSummary?.fullyRefunded)
    || String(order?.paymentState || '').trim().toLowerCase() === 'refunded'
);

const touchCommandCenter = (order) => {
    order.commandCenter = order.commandCenter || {};
    order.commandCenter.lastUpdatedAt = new Date();
};

const buildRestockPlan = (order, restockItems) => {
    const availableByProduct = new Map();
    const productRefs = new Map();
    for (const item of Array.isArray(order?.orderItems) ? order.orderItems : []) {
        const productRef = item?.product ?? item?.productId;
        const productId = String(productRef ?? '').trim();
        const quantity = Number(item?.quantity);
        if (!productId || !Number.isSafeInteger(quantity) || quantity <= 0) continue;
        availableByProduct.set(productId, (availableByProduct.get(productId) || 0) + quantity);
        if (!productRefs.has(productId)) productRefs.set(productId, productRef);
    }

    const requestedByProduct = new Map();
    for (const item of Array.isArray(restockItems) ? restockItems : []) {
        const productId = String(item?.productId ?? '').trim();
        const quantity = Number(item?.quantity);
        if (!productId || !Number.isSafeInteger(quantity) || quantity <= 0) {
            throw new AppError('Each restock item must include a product id and positive quantity', 400);
        }
        const requestedQuantity = (requestedByProduct.get(productId) || 0) + quantity;
        if (requestedQuantity > (availableByProduct.get(productId) || 0)) {
            throw new AppError(`Restock quantity exceeds order quantity for product ${productId}`, 400);
        }
        requestedByProduct.set(productId, requestedQuantity);
    }

    if (requestedByProduct.size === 0) {
        throw new AppError('restockItems must contain at least one item', 400);
    }

    return Array.from(requestedByProduct, ([productId, quantity]) => ({
        productId,
        productRef: productRefs.get(productId),
        quantity,
    }));
};

const isRetryableInventoryTransactionError = (error) => (
    (Array.isArray(error?.errorLabels) && error.errorLabels.includes('TransientTransactionError'))
    || /unable to acquire ix lock|transienttransactionerror|write conflict|lock timeout/i.test(String(error?.message || ''))
);

const persistRefundDecisionWithRestock = async ({
    orderId,
    requestId,
    finalStatus,
    amount,
    finalMessage,
    finalRefundId,
    note,
    processedAt,
    refundEntry = null,
    restockItems,
}) => {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
        const session = await mongoose.startSession();
        session.startTransaction();
        try {
            const txOrder = await Order.findById(orderId).session(session);
            if (!txOrder) {
                throw new AppError('Order not found', 404);
            }

            const txRefunds = getCommandCenterArray(txOrder, 'refunds');
            const txRefund = txRefunds.find((entry) => String(entry?.requestId || '') === String(requestId));
            if (!txRefund) {
                throw new AppError('Refund request not found', 404);
            }

            const currentStatus = String(txRefund.status || 'pending').toLowerCase();
            if (['processed', 'rejected'].includes(currentStatus)) {
                throw new AppError(`Refund request already ${currentStatus}`, 409);
            }

            const dispositionStatus = String(txRefund.inventoryDisposition?.status || '').toLowerCase();
            if (['claimed', 'completed'].includes(dispositionStatus)) {
                throw new AppError('Inventory restock already claimed for this refund request', 409);
            }

            const restockPlan = buildRestockPlan(txOrder, restockItems);
            const shouldRestock = finalStatus === 'processed' && txOrder.orderStatus !== 'cancelled';
            const now = new Date();
            let restocked = 0;

            if (shouldRestock) {
                const productRefs = restockPlan.map(({ productRef }) => productRef);
                const existingProducts = await Product.find({ _id: { $in: productRefs } })
                    .select({ _id: 1 })
                    .session(session)
                    .lean();
                const existingProductIds = new Set(existingProducts.map(({ _id }) => String(_id)));
                if (restockPlan.some(({ productRef }) => !existingProductIds.has(String(productRef)))) {
                    throw new AppError('Inventory product not found for refund restock', 409);
                }

                txRefund.inventoryDisposition = {
                    status: 'claimed',
                    claimId: createCommandId('inv'),
                    items: restockPlan.map(({ productId, quantity }) => ({ productId, quantity })),
                    claimedAt: now,
                    completedAt: null,
                };

                for (const item of restockPlan) {
                    const result = await Product.updateOne(
                        { _id: item.productRef },
                        { $inc: { stock: item.quantity } },
                        { session }
                    );
                    const matchedCount = Number(result?.matchedCount ?? result?.modifiedCount ?? 0);
                    if (matchedCount !== 1) {
                        throw new AppError('Inventory product not found for refund restock', 409);
                    }
                    restocked += 1;
                }

                txRefund.inventoryDisposition.status = 'completed';
                txRefund.inventoryDisposition.completedAt = new Date();
            } else {
                txRefund.inventoryDisposition = {
                    status: 'skipped',
                    claimId: '',
                    items: restockPlan.map(({ productId, quantity }) => ({ productId, quantity })),
                    claimedAt: null,
                    completedAt: now,
                };
            }

            txRefund.status = finalStatus;
            txRefund.amount = amount;
            txRefund.message = finalMessage;
            txRefund.refundId = finalRefundId;
            txRefund.adminNote = note;
            txRefund.updatedAt = new Date();
            if (processedAt) {
                txRefund.processedAt = processedAt;
            }

            if (refundEntry) {
                // SECURITY (BUG-R2-C1-A3-H2): derive the ledger totals from the
                // order read inside this transaction, not from a mutation the
                // handler built against its request-start snapshot. That snapshot
                // predates any refund.processed webhook that landed in between,
                // and refundSummary is a full-snapshot overwrite — so applying the
                // stale mutation silently discarded the webhook's totalRefunded,
                // a lost update on the money ledger. buildRefundMutation is pure,
                // so recomputing here costs nothing and always reflects the state
                // this write actually commits.
                const mutation = buildRefundMutation({ order: txOrder, refundEntry });
                txOrder.refundSummary = mutation.refundSummary;
                txOrder.paymentState = mutation.paymentState;
            }

            touchCommandCenter(txOrder);
            appendOrderStatusEvent(txOrder, {
                status: txOrder.orderStatus || 'placed',
                message: restocked > 0
                    ? `Admin set refund request ${requestId} to ${finalStatus} (${restocked} item(s) restocked)`
                    : `Admin set refund request ${requestId} to ${finalStatus}`,
                actor: 'admin',
            });
            txOrder.markModified('commandCenter');
            await txOrder.save({ session });
            await session.commitTransaction();

            return { order: txOrder, restocked };
        } catch (error) {
            await session.abortTransaction().catch(() => {});
            if (attempt < 3 && isRetryableInventoryTransactionError(error)) {
                await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
                continue;
            }
            throw error;
        } finally {
            session.endSession();
        }
    }
};

// @desc    Quote order pricing
// @route   POST /api/orders/quote
// @access  Private
const quoteOrder = asyncHandler(async (req, res, next) => {
    try {
        const quote = await buildOrderQuote(req.body, {
            checkStock: true,
            market: req.market,
            userId: req.user?._id || null,
        });
        res.json({
            itemsPrice: quote.pricing.itemsPrice,
            couponDiscount: quote.pricing.couponDiscount,
            paymentAdjustment: quote.pricing.paymentAdjustment,
            shippingPrice: quote.pricing.shippingPrice,
            taxPrice: quote.pricing.taxPrice,
            totalPrice: quote.pricing.totalPrice,
            baseAmount: quote.pricing.baseAmount,
            baseCurrency: quote.pricing.baseCurrency,
            displayAmount: quote.pricing.displayAmount,
            displayCurrency: quote.pricing.displayCurrency,
            fxRateLocked: quote.pricing.fxRateLocked,
            fxTimestamp: quote.pricing.fxTimestamp,
            settlementCurrency: quote.pricing.settlementCurrency || 'INR',
            settlementAmount: quote.pricing.settlementAmount ?? quote.pricing.totalPrice,
            charge: quote.pricing.charge || null,
            presentmentCurrency: quote.pricing.presentmentCurrency || quote.pricing.settlementCurrency || 'INR',
            presentmentTotalPrice: quote.pricing.presentmentTotalPrice ?? quote.pricing.totalPrice,
            market: quote.pricing.market || null,
            appliedCoupon: quote.pricing.appliedCoupon,
            deliveryEstimate: quote.pricing.deliveryEstimate,
            priceBreakdown: quote.pricing.priceBreakdown,
            pricingVersion: PRICING_VERSION,
            cartVersion: quote.cart?.version ?? null,
            cart: quote.cart || null,
        });
    } catch (error) {
        if (error instanceof AppError) return next(error);
        return next(new AppError(error.message || 'Failed to quote order', 500));
    }
});

// @desc    Create new order
// @route   POST /api/orders
// @access  Private
const addOrderItems = asyncHandler(async (req, res, next) => {
    const userId = req.user?._id;
    if (!userId) {
        return next(new AppError('User not found / Not authorized', 401));
    }

    try {
        const idempotencyKey = getRequiredIdempotencyKey(req);
        const userKey = getStableUserKey(req);
        const result = await placeOrderWithIdempotency({
            body: req.body,
            user: req.user,
            userId,
            authUid: req.authUid || '',
            requestId: req.requestId,
            idempotencyKey,
            userKey,
            market: req.market,
        });

        res.status(result.statusCode).json(result.response);
    } catch (error) {
        if (error instanceof AppError) {
            return next(error);
        }

        return next(new AppError(error.message || 'Order creation failed', 500));
    }
});

// @desc    Get trust timeline for a specific order
// @route   GET /api/orders/:id/timeline
// @access  Private
const getMyOrderTimeline = asyncHandler(async (req, res, next) => {
    const {
        order,
        paymentIntent,
        paymentEvents,
        emailNotification,
    } = await getOrderTimelineData(req.params.id, req.user._id);

    const timeline = [];
    const pushEvent = (event) => {
        const at = toTimelineDate(event?.at);
        if (!at) return;
        timeline.push({
            at,
            stage: event.stage || 'system',
            type: event.type || 'info',
            title: event.title || 'Event',
            detail: event.detail || '',
            severity: event.severity || 'ok',
            meta: event.meta || {},
        });
    };

    pushEvent({
        at: order.createdAt,
        stage: 'order',
        type: 'order_created',
        title: 'Order Placed',
        detail: `Order created with ${order.orderItems?.length || 0} item(s).`,
        severity: 'ok',
    });

    pushEvent({
        at: order.createdAt,
        stage: 'payment',
        type: 'payment_method_selected',
        title: 'Payment Method Selected',
        detail: order.paymentMethod || 'Unknown payment method',
        severity: 'ok',
    });

    if (order.paymentAuthorizedAt) {
        pushEvent({
            at: order.paymentAuthorizedAt,
            stage: 'payment',
            type: 'payment_authorized',
            title: 'Payment Authorized',
            detail: order.paymentProvider ? `Provider: ${order.paymentProvider}` : 'Authorization accepted',
            severity: 'ok',
        });
    }

    if (order.paymentCapturedAt) {
        pushEvent({
            at: order.paymentCapturedAt,
            stage: 'payment',
            type: 'payment_captured',
            title: 'Payment Captured',
            detail: 'Amount capture confirmed by provider.',
            severity: 'ok',
        });
    }

    if (order.paymentState && ['failed', 'expired'].includes(String(order.paymentState).toLowerCase())) {
        pushEvent({
            at: order.updatedAt || order.createdAt,
            stage: 'payment',
            type: 'payment_failed',
            title: 'Payment Issue Detected',
            detail: `Payment state: ${order.paymentState}`,
            severity: 'critical',
        });
    }

    if (order.isPaid && order.paidAt) {
        pushEvent({
            at: order.paidAt,
            stage: 'payment',
            type: 'payment_confirmed',
            title: 'Payment Confirmed',
            detail: 'Order marked as paid.',
            severity: 'ok',
        });
    }

    if (paymentIntent) {
        pushEvent({
            at: paymentIntent.createdAt,
            stage: 'risk',
            type: 'risk_evaluated',
            title: 'Risk Evaluation Complete',
            detail: `Decision: ${paymentIntent.riskSnapshot?.decision || 'allow'} (${paymentIntent.riskSnapshot?.score ?? 0})`,
            severity: eventSeverityFromState(paymentIntent.riskSnapshot?.decision || 'allow'),
            meta: {
                decision: paymentIntent.riskSnapshot?.decision || 'allow',
                score: paymentIntent.riskSnapshot?.score ?? 0,
                factors: paymentIntent.riskSnapshot?.factors || [],
            },
        });

        if (paymentIntent.challenge?.required) {
            pushEvent({
                at: paymentIntent.challenge.createdAt,
                stage: 'risk',
                type: 'risk_challenge_required',
                title: 'Security Challenge Required',
                detail: `Challenge status: ${paymentIntent.challenge?.status || 'pending'}`,
                severity: eventSeverityFromState(paymentIntent.challenge?.status || 'pending'),
            });

            if (paymentIntent.challenge?.verifiedAt) {
                pushEvent({
                    at: paymentIntent.challenge.verifiedAt,
                    stage: 'risk',
                    type: 'risk_challenge_verified',
                    title: 'Security Challenge Verified',
                    detail: 'Challenge verification completed successfully.',
                    severity: 'ok',
                });
            }
        }
    }

    paymentEvents.forEach((event) => {
        pushEvent({
            at: event.receivedAt || event.createdAt,
            stage: 'payment',
            type: event.type || 'payment_event',
            title: `Gateway Event: ${event.type || 'unknown'}`,
            detail: `Source: ${event.source || 'system'}`,
            severity: eventSeverityFromState(event.type || ''),
            meta: {
                source: event.source || 'system',
                eventId: event.eventId || '',
            },
        });
    });

    if (emailNotification) {
        pushEvent({
            at: emailNotification.createdAt,
            stage: 'email',
            type: 'email_queued',
            title: 'Order Email Queued',
            detail: `Recipient: ${emailNotification.recipientEmail}`,
            severity: eventSeverityFromState(emailNotification.status || 'pending'),
        });

        (emailNotification.attempts || []).forEach((attempt) => {
            pushEvent({
                at: attempt.at,
                stage: 'email',
                type: `email_attempt_${attempt.status}`,
                title: `Email Attempt #${attempt.attempt}`,
                detail: attempt.errorMessage || `Status: ${attempt.status}`,
                severity: eventSeverityFromState(attempt.status || ''),
            });
        });

        if (emailNotification.sentAt) {
            pushEvent({
                at: emailNotification.sentAt,
                stage: 'email',
                type: 'email_sent',
                title: 'Order Email Delivered',
                detail: 'Confirmation email sent successfully.',
                severity: 'ok',
            });
        } else if (emailNotification.status === 'failed') {
            pushEvent({
                at: emailNotification.lastAttemptAt || emailNotification.updatedAt,
                stage: 'email',
                type: 'email_failed',
                title: 'Email Delivery Failed',
                detail: emailNotification.lastErrorMessage || 'Notification delivery reached terminal failure.',
                severity: 'critical',
            });
        }
    }

    if (order.isDelivered && order.deliveredAt) {
        pushEvent({
            at: order.deliveredAt,
            stage: 'delivery',
            type: 'order_delivered',
            title: 'Order Delivered',
            detail: 'Delivery marked as complete.',
            severity: 'ok',
        });
    }

    if (order.orderStatus === 'cancelled' || order.cancelledAt) {
        pushEvent({
            at: order.cancelledAt || order.updatedAt || order.createdAt,
            stage: 'order',
            type: 'order_cancelled',
            title: 'Order Cancelled',
            detail: order.cancelReason || 'Order was cancelled by customer.',
            severity: 'warning',
        });
    }

    (Array.isArray(order.statusTimeline) ? order.statusTimeline : []).forEach((statusEvent) => {
        pushEvent({
            at: statusEvent.at || order.updatedAt || order.createdAt,
            stage: 'status',
            type: `status_${statusEvent.status || 'updated'}`,
            title: `Status: ${(statusEvent.status || 'updated').toUpperCase()}`,
            detail: statusEvent.message || '',
            severity: eventSeverityFromState(statusEvent.status || ''),
            meta: {
                actor: statusEvent.actor || 'system',
            },
        });
    });

    const commandCenter = normalizeCommandCenter(order);
    commandCenter.refunds.forEach((refund) => {
        pushEvent({
            at: refund.processedAt || refund.createdAt,
            stage: 'command_center',
            type: 'command_refund',
            title: `Refund ${refund.status || 'pending'}`,
            detail: refund.message || refund.reason || 'Refund workflow updated',
            severity: eventSeverityFromState(refund.status || 'pending'),
        });
    });
    commandCenter.replacements.forEach((replacement) => {
        pushEvent({
            at: replacement.processedAt || replacement.createdAt,
            stage: 'command_center',
            type: 'command_replacement',
            title: `Replacement ${replacement.status || 'pending'}`,
            detail: replacement.message || replacement.reason || 'Replacement workflow updated',
            severity: eventSeverityFromState(replacement.status || 'pending'),
        });
    });
    commandCenter.supportChats.forEach((chat) => {
        pushEvent({
            at: chat.createdAt,
            stage: 'command_center',
            type: 'command_support',
            title: `Support ${chat.actor || 'message'}`,
            detail: String(chat.message || '').slice(0, 220) || 'Support thread updated',
            severity: 'ok',
        });
    });
    commandCenter.warrantyClaims.forEach((claim) => {
        pushEvent({
            at: claim.processedAt || claim.createdAt,
            stage: 'command_center',
            type: 'command_warranty',
            title: `Warranty ${claim.status || 'pending'}`,
            detail: claim.resolutionNote || claim.issue || 'Warranty workflow updated',
            severity: eventSeverityFromState(claim.status || 'pending'),
        });
    });

    res.json({
        orderId: String(order._id),
        summary: {
            paymentMethod: order.paymentMethod,
            paymentState: order.paymentState,
            isPaid: order.isPaid,
            isDelivered: order.isDelivered,
            orderStatus: order.orderStatus || 'placed',
            emailStatus: order.confirmationEmailStatus || 'pending',
            totalPrice: order.totalPrice,
        },
        timeline: sortTimelineEvents(timeline),
    });
});

// @desc    Get post-purchase command center state for an order
// @route   GET /api/orders/:id/command-center
// @access  Private
const getMyOrderCommandCenter = asyncHandler(async (req, res, next) => {
    const order = await Order.findOne({ _id: req.params.id, user: req.user._id }).lean();
    if (!order) {
        return next(new AppError('Order not found', 404));
    }

    const commandCenter = normalizeCommandCenter(order);
    res.json({
        orderId: String(order._id),
        paymentState: order.paymentState || 'pending',
        isDelivered: Boolean(order.isDelivered),
        summary: {
            totalPrice: Number(order.totalPrice || 0),
            items: Array.isArray(order.orderItems) ? order.orderItems.length : 0,
            deliveryOption: order.deliveryOption || 'standard',
        },
        actionAvailability: {
            canRequestRefund: !isOrderFullyRefunded(order)
                && !hasActiveCommandRequest(order, 'refunds')
                && isInsideReturnWindow(order),
            canRequestReplacement: (['shipped', 'delivered'].includes(String(order.orderStatus || '')) || isOrderDelivered(order))
                && !isOrderFullyRefunded(order)
                && isInsideReturnWindow(order),
            canOpenWarrantyClaim: true,
            canOpenSupportChat: true,
            canCancelOrder: !order.isDelivered && order.orderStatus !== 'cancelled',
        },
        commandCenter,
    });
});

// @desc    Create refund request in command center
// @route   POST /api/orders/:id/command-center/refund
// @access  Private
const createOrderRefundRequest = asyncHandler(async (req, res, next) => {
    const order = await Order.findOne({ _id: req.params.id, user: req.user._id }).lean();
    if (!order) {
        return next(new AppError('Order not found', 404));
    }

    const requestId = createCommandId('rfnd');
    const now = new Date();
    const reason = String(req.body.reason || '').trim();
    const requestedAmount = Number(req.body.amount);

    // Policy gates: one active request per order, return window for delivered
    // orders, and the amount is capped at what is actually still refundable.
    if (!isInsideReturnWindow(order)) {
        return next(new AppError(
            `Refunds for delivered orders must be requested within ${getReturnWindowDays()} day(s) of delivery.`,
            409
        ));
    }
    if (hasActiveCommandRequest(order, 'refunds')) {
        return next(new AppError('An active refund request already exists for this order', 409));
    }

    const orderTotal = Number(order.totalPrice || 0);
    const alreadyRefunded = Number(order.refundSummary?.totalRefunded || 0);
    const refundableTotal = Math.max(0, orderTotal - alreadyRefunded);
    if (refundableTotal <= 0) {
        return next(new AppError('This order has already been fully refunded', 409));
    }
    const amount = Number.isFinite(requestedAmount) && requestedAmount > 0
        ? Math.min(requestedAmount, refundableTotal)
        : refundableTotal;
    const fraudDecision = await assessFraudDecision({
        action: 'order_refund_request',
        user: req.user,
        userId: req.user._id,
        order,
        amount,
        reason,
        requestMeta: buildFraudRequestMeta(req),
        subject: { type: 'order', id: order._id },
        metadata: {
            paymentMethod: order.paymentMethod,
            paymentState: order.paymentState,
            orderStatus: order.orderStatus,
        },
    });

    if (fraudDecision.blocked) {
        return next(new AppError(fraudDecision.message || 'Refund request blocked by fraud policy.', 403));
    }

    const requiresFraudReview = Boolean(fraudDecision.reviewRequired || fraudDecision.holdRequired);

    await Order.updateOne(
        { _id: order._id, user: req.user._id },
        {
            $push: {
                'commandCenter.refunds': {
                    requestId,
                    amount,
                    amountMinor: toStoredMinorUnits(
                        amount,
                        order.settlementCurrency || order.refundSummary?.settlementCurrency || 'INR'
                    ),
                    reason,
                    status: 'pending',
                    message: requiresFraudReview
                        ? 'Refund request received for fraud review'
                        : 'Refund request received',
                    fraudDecisionId: fraudDecision.auditId || fraudDecision.decisionId,
                    riskDecision: fraudDecision.strictDecision,
                    riskScore: fraudDecision.score,
                    riskFactors: fraudDecision.factors,
                    createdAt: now,
                },
            },
            $set: { 'commandCenter.lastUpdatedAt': now },
        }
    );

    // Auto-execution is limited to pre-shipment cancellations-style refunds;
    // once an order has shipped, every refund request goes through admin
    // review via the command-center admin endpoint.
    const canProcessAutomatically = isPreShipmentOrder(order)
        && Boolean(order.paymentIntentId)
        && DIGITAL_PAYMENT_METHODS.has(String(order.paymentMethod || '').toUpperCase());

    let message = requiresFraudReview
        ? 'Refund request submitted for fraud review'
        : canProcessAutomatically
            ? 'Refund request submitted'
            : 'Refund request submitted for admin review';

    if (canProcessAutomatically && !requiresFraudReview) {
        // SECURITY (BUG-R2-C1-A4-H1): write the outbox task BEFORE the provider
        // call. createRefundForIntent is at-least-once around an irreversible
        // mutation with no transaction spanning provider success and the ledger
        // write, so a process death inside that window used to leave the money
        // moved, the ledger short, and NO task scheduled — because the task was
        // only ever written in the catch below, which a SIGTERM never reaches.
        // Nothing could then reconcile or even notice. Writing first means a
        // crash leaves a pending task that re-runs this exact requestId and
        // ADOPTS the refund the provider already executed (createRefundForIntent
        // reconciles provider state by requestId before calling the provider).
        // Idempotent either way: on success the entry becomes 'processed', and on
        // a terminal failure 'rejected' — both are in the outbox skip list, so the
        // pre-written task simply retires.
        await scheduleRefundTask({
            intentId: order.paymentIntentId,
            amount,
            reason,
            orderId: order._id,
            requestId,
            actorUserId: req.user._id,
        });
        let refundProcessed = false;
        try {
            const refundResult = await createRefundForIntent({
                actorUserId: req.user._id,
                isAdmin: false,
                intentId: order.paymentIntentId,
                amount,
                reason,
                requestId,
            });

            const refundStatus = getRefundCommandStatus(refundResult.status);
            await Order.updateOne(
                { _id: order._id, user: req.user._id, 'commandCenter.refunds.requestId': requestId },
                {
                    $set: {
                        'commandCenter.refunds.$.status': refundStatus,
                        'commandCenter.refunds.$.message': refundStatus === 'processed'
                            ? `Refund processed (${refundResult.status})`
                            : `Refund ${refundStatus} (${refundResult.status})`,
                        'commandCenter.refunds.$.refundId': refundResult.refundId || '',
                        'commandCenter.refunds.$.processedAt': refundStatus === 'processed' ? new Date() : null,
                        'commandCenter.lastUpdatedAt': new Date(),
                    },
                }
            );
            message = refundStatus === 'processed'
                ? 'Refund processed successfully'
                : `Refund ${refundStatus}`;
            refundProcessed = refundStatus === 'processed';
        } catch (error) {
            const isTransient = Number(error?.statusCode || 500) >= 500;
            if (isTransient) {
                await scheduleRefundTask({
                    intentId: order.paymentIntentId,
                    amount,
                    reason,
                    orderId: order._id,
                    requestId,
                    actorUserId: req.user._id,
                });
            }
            await Order.updateOne(
                { _id: order._id, user: req.user._id, 'commandCenter.refunds.requestId': requestId },
                {
                    $set: {
                        'commandCenter.refunds.$.status': isTransient ? 'pending' : 'rejected',
                        'commandCenter.refunds.$.message': error.message || 'Automatic refund failed',
                        'commandCenter.refunds.$.processedAt': new Date(),
                        'commandCenter.lastUpdatedAt': new Date(),
                    },
                }
            );
            message = isTransient
                ? 'Refund queued for retry due to provider issue'
                : 'Refund request rejected';
        }

        // A full refund on a pre-shipment order must also stop fulfilment and
        // unwind the commerce side effects. The provider refund is
        // irreversible, so the money is already gone at this point; if the
        // order were left `placed` the buyer would be refunded AND the order
        // would still ship.
        //
        // This runs OUTSIDE the provider try/catch on purpose: a failure to
        // stop fulfilment is not a failed refund. The money is back, so
        // reporting "refund rejected" would be wrong, and the order would be
        // left shippable without anyone being told.
        if (refundProcessed && amount >= refundableTotal) {
            try {
                const sideEffects = await applyRefundCancellationSideEffects({
                    order,
                    reason: `Refunded before dispatch: ${reason || 'customer request'}`,
                    actor: 'customer',
                });
                if (sideEffects.applied && sideEffects.warnings.length === 0) {
                    message = 'Refund processed successfully; the order was cancelled and will not ship.';
                } else if (sideEffects.applied) {
                    // The order is cancelled, but an unwind (restock, coupon
                    // release, points clawback) did not complete. That is
                    // operational debt, not a security failure - but it must
                    // be visible, and it must not be swallowed.
                    logger.warn('order.refund_cancellation_side_effects_incomplete', {
                        orderId: String(order._id),
                        requestId,
                        warnings: sideEffects.warnings,
                    });
                    message = 'Refund processed successfully; the order was cancelled but some side effects need review.';
                }
            } catch (error) {
                await raiseRefundCancellationAlert({
                    order,
                    requestId,
                    reason: error?.message || 'unknown',
                }).catch(() => {});
                message = 'Refund processed successfully, but the order could not be cancelled automatically. Support has been notified.';
            }
        }
    }

    const updatedOrder = await Order.findById(order._id).lean();
    res.status(201).json({
        success: true,
        message,
        commandCenter: normalizeCommandCenter(updatedOrder),
        refundSummary: updatedOrder?.refundSummary || null,
    });
});

// @desc    Create replacement request in command center
// @route   POST /api/orders/:id/command-center/replace
// @access  Private
const createOrderReplacementRequest = asyncHandler(async (req, res, next) => {
    const order = await Order.findOne({ _id: req.params.id, user: req.user._id });
    if (!order) {
        return next(new AppError('Order not found', 404));
    }
    if (order.orderStatus === 'cancelled' || order.cancelledAt) {
        return next(new AppError('Cancelled orders cannot be replaced', 409));
    }
    if (isOrderFullyRefunded(order)) {
        return next(new AppError('Fully refunded orders cannot be replaced', 409));
    }
    const replacementEligible = ['shipped', 'delivered'].includes(String(order.orderStatus || ''))
        || isOrderDelivered(order);
    if (!replacementEligible) {
        return next(new AppError('Replacements are available once the order has shipped', 409));
    }
    if (!isInsideReturnWindow(order)) {
        return next(new AppError(
            `Replacements for delivered orders must be requested within ${getReturnWindowDays()} day(s) of delivery.`,
            409
        ));
    }

    const targetOrderItem = resolveOrderItemForCommand(order, req.body, { strict: true });
    if (!targetOrderItem) {
        return next(new AppError('No order item found for replacement', 400));
    }

    const activeReplacementExists = (order.commandCenter?.replacements || []).some((replacement) => {
        const sameProduct = String(replacement.itemProductId || '') === String(targetOrderItem.product || '');
        const active = ['pending', 'approved', 'shipped'].includes(String(replacement.status || '').toLowerCase());
        return sameProduct && active;
    });
    if (activeReplacementExists) {
        return next(new AppError('An active replacement request already exists for this item', 409));
    }

    const requestedQuantity = Number(req.body.quantity);
    const quantity = Number.isFinite(requestedQuantity) && requestedQuantity > 0
        ? Math.min(Math.floor(requestedQuantity), Number(targetOrderItem.quantity || 1))
        : 1;

    const itemProductId = String(targetOrderItem.product || targetOrderItem.productId || '');
    const itemTitle = targetOrderItem.title || String(req.body.itemTitle || '').trim() || 'Unknown item';

    // Requests never touch stock or fabricate fulfillment state — stock is
    // decremented and tracking is assigned only when an admin dispatches the
    // replacement via the command-center admin endpoint.
    const requestId = createCommandId('rplc');
    const now = new Date();
    const message = 'Replacement request submitted. Awaiting admin approval.';
    await Order.updateOne(
        { _id: order._id, user: req.user._id },
        {
            $push: {
                'commandCenter.replacements': {
                    requestId,
                    reason: String(req.body.reason || '').trim(),
                    itemProductId,
                    itemTitle,
                    quantity,
                    status: 'pending',
                    message,
                    createdAt: now,
                },
            },
            $set: { 'commandCenter.lastUpdatedAt': now },
        }
    );

    const updatedOrder = await Order.findById(order._id).lean();
    res.status(201).json({
        success: true,
        message,
        commandCenter: normalizeCommandCenter(updatedOrder),
    });
});

// @desc    Post customer support message in command center
// @route   POST /api/orders/:id/command-center/support
// @access  Private
const createOrderSupportMessage = asyncHandler(async (req, res, next) => {
    const order = await Order.findOne({ _id: req.params.id, user: req.user._id });
    if (!order) {
        return next(new AppError('Order not found', 404));
    }

    const messageId = createCommandId('msg');
    const now = new Date();
    await Order.updateOne(
        { _id: order._id, user: req.user._id },
        {
            $push: {
                'commandCenter.supportChats': {
                    messageId,
                    actor: 'customer',
                    message: String(req.body.message || '').trim(),
                    createdAt: now,
                },
            },
            $set: { 'commandCenter.lastUpdatedAt': now },
        }
    );

    const updatedOrder = await Order.findById(order._id).lean();
    res.status(201).json({
        success: true,
        message: 'Support message sent',
        commandCenter: normalizeCommandCenter(updatedOrder),
    });
});

// @desc    Create warranty claim in command center
// @route   POST /api/orders/:id/command-center/warranty
// @access  Private
const createOrderWarrantyClaim = asyncHandler(async (req, res, next) => {
    const order = await Order.findOne({ _id: req.params.id, user: req.user._id });
    if (!order) {
        return next(new AppError('Order not found', 404));
    }

    const targetOrderItem = resolveOrderItemForCommand(order, req.body);
    if (!targetOrderItem) {
        return next(new AppError('No order item found for warranty claim', 400));
    }
    const itemProductId = String(targetOrderItem.product || targetOrderItem.productId || '');
    const itemTitle = targetOrderItem.title || String(req.body.itemTitle || '').trim() || 'Unknown item';

    const claimId = createCommandId('wrnty');
    const now = new Date();
    await Order.updateOne(
        { _id: order._id, user: req.user._id },
        {
            $push: {
                'commandCenter.warrantyClaims': {
                    claimId,
                    issue: String(req.body.issue || '').trim(),
                    itemProductId,
                    itemTitle,
                    status: 'pending',
                    createdAt: now,
                },
            },
            $set: { 'commandCenter.lastUpdatedAt': now },
        }
    );

    const updatedOrder = await Order.findById(order._id).lean();
    res.status(201).json({
        success: true,
        message: 'Warranty claim submitted',
        commandCenter: normalizeCommandCenter(updatedOrder),
    });
});

// @desc    Process refund request from command center (admin)
// @route   PATCH /api/orders/:id/command-center/refund/:requestId/admin
// @access  Private/Admin
const processOrderRefundRequestAdmin = asyncHandler(async (req, res, next) => {
    const order = await Order.findById(req.params.id);
    if (!order) {
        return next(new AppError('Order not found', 404));
    }

    const refunds = getCommandCenterArray(order, 'refunds');
    const requestId = String(req.params.requestId || '').trim();
    const refundIndex = refunds.findIndex((entry) => String(entry?.requestId || '') === requestId);
    if (refundIndex < 0) {
        return next(new AppError('Refund request not found', 404));
    }

    const refund = refunds[refundIndex];
    const previousStatus = String(refund.status || 'pending').toLowerCase();
    if (['processed', 'rejected'].includes(previousStatus)) {
        return next(new AppError(`Refund request already ${previousStatus}`, 409));
    }

    const requestedStatus = String(req.body.status || '').trim().toLowerCase();
    const note = String(req.body.note || '').trim();
    const externalReference = String(req.body.externalReference || '').trim();
    const requestedAmount = Number(req.body.amount);
    const amount = Number.isFinite(requestedAmount) && requestedAmount > 0
        ? requestedAmount
        : Number(refund.amount || order.totalPrice || 0);

    if (amount <= 0) {
        return next(new AppError('Invalid refund amount', 400));
    }

    if (req.body.restock === true) {
        try {
            buildRestockPlan(order, req.body.restockItems);
        } catch (error) {
            return next(error);
        }
    }

    // The ledger entry for a manual 'processed' decision. The persistence paths
    // recompute refundSummary/paymentState from a freshly read order (see
    // BUG-R2-C1-A3-H2) rather than accepting a mutation built from the
    // request-start snapshot.
    let refundEntry = null;
    let finalStatus;
    let finalMessage;
    let finalRefundId = String(refund.refundId || externalReference || '');
    let processedAt = null;
    const reasonForProvider = note || String(refund.reason || '').trim() || 'admin_refund_review';

    if (requestedStatus === 'rejected') {
        finalStatus = 'rejected';
        finalMessage = note || 'Refund request rejected by admin review';
        processedAt = new Date();
    } else if (Boolean(order.paymentIntentId) && DIGITAL_PAYMENT_METHODS.has(String(order.paymentMethod || '').toUpperCase())) {
        try {
            const refundResult = await createRefundForIntent({
                actorUserId: req.user._id,
                isAdmin: true,
                intentId: order.paymentIntentId,
                amount,
                reason: reasonForProvider,
                requestId,
            });

            finalStatus = 'processed';
            finalRefundId = String(refundResult?.refundId || finalRefundId || '');
            finalMessage = note || `Refund processed via payment provider (${refundResult?.status || 'processed'})`;
            processedAt = new Date();
        } catch (error) {
            const isTransient = Number(error?.statusCode || 500) >= 500;
            if (isTransient && order.paymentIntentId) {
                await scheduleRefundTask({
                    intentId: order.paymentIntentId,
                    amount,
                    reason: reasonForProvider,
                    orderId: order._id,
                    requestId,
                    actorUserId: req.user._id,
                });
            }
            finalStatus = isTransient ? 'pending' : 'rejected';
            finalMessage = error.message || 'Provider refund failed';
            if (!isTransient) {
                processedAt = new Date();
            }
        }
    } else {
        finalStatus = requestedStatus === 'processed' ? 'processed' : 'approved';
        finalMessage = note || (
            finalStatus === 'processed'
                ? 'Manual refund marked completed by admin'
                : 'Refund approved for manual bank transfer'
        );
        if (externalReference) {
            finalRefundId = externalReference;
        }
        if (finalStatus === 'processed') {
            processedAt = new Date();
            const refundAmounts = resolveRefundAmounts({
                order,
                amount,
                amountMode: 'settlement',
            });
            // SECURITY (BUG-R2-C1-A3-H2): carry the entry, not a finished mutation.
            // Both persistence paths recompute the totals from a freshly read order
            // so a refund.processed webhook landing after this handler loaded the
            // order cannot be discarded by a full-snapshot overwrite.
            refundEntry = buildRefundEntry({
                providerRefund: {
                    id: finalRefundId || createCommandId('manual-rfnd'),
                    status: 'processed',
                },
                refundAmounts,
                reason: reasonForProvider,
                requestId,
                fallbackRefundId: finalRefundId || createCommandId('manual-rfnd'),
                createdAt: processedAt,
            });
        }
    }

    let persistedOrder = order;
    if (req.body.restock === true) {
        const result = await persistRefundDecisionWithRestock({
            orderId: order._id,
            requestId,
            finalStatus,
            amount,
            finalMessage,
            finalRefundId,
            note,
            processedAt,
            refundEntry,
            restockItems: req.body.restockItems,
        });
        persistedOrder = result.order;
    } else {
        refund.status = finalStatus;
        refund.amount = amount;
        refund.message = finalMessage;
        refund.refundId = finalRefundId;
        refund.adminNote = note;
        refund.updatedAt = new Date();
        if (processedAt) {
            refund.processedAt = processedAt;
        }
        if (refundEntry) {
            // SECURITY (BUG-R2-C1-A3-H2): same lost-update hazard without the
            // transaction. `order` was loaded when this handler started, so any
            // refund.processed webhook that landed since then is missing from its
            // refundSummary — and save() writes that whole document back. Re-read
            // and recompute so the totals derive from current state.
            const freshOrder = await Order.findById(order._id).lean();
            if (!freshOrder) {
                throw new AppError('Order not found', 404);
            }
            const mutation = buildRefundMutation({ order: freshOrder, refundEntry });
            order.refundSummary = mutation.refundSummary;
            order.paymentState = mutation.paymentState;
        }

        touchCommandCenter(order);
        appendOrderStatusEvent(order, {
            status: order.orderStatus || 'placed',
            message: `Admin set refund request ${requestId} to ${finalStatus}`,
            actor: 'admin',
        });
        order.markModified('commandCenter');
        await order.save();
    }

    // A full refund on a pre-shipment order must also stop fulfilment and
    // unwind the commerce side effects, on the admin path exactly as on the
    // buyer path. The admin review flow owns inventory disposition through its
    // own explicit item-level restock control, so the blanket restock is
    // skipped here to avoid restoring the same units twice.
    if (finalStatus === 'processed') {
        const refundableTotal = Math.max(
            0,
            Number(order.totalPrice || 0) - Number(order.refundSummary?.totalRefunded || 0)
        );
        if (refundableTotal > 0 && amount >= refundableTotal) {
            try {
                await applyRefundCancellationSideEffects({
                    order,
                    reason: `Refunded before dispatch by admin review: ${note || reasonForProvider}`,
                    actor: 'admin',
                    skipRestock: true,
                });
            } catch (error) {
                await raiseRefundCancellationAlert({
                    order,
                    requestId,
                    reason: error?.message || 'unknown',
                }).catch(() => {});
            }
        }
    }

    await notifyOrderOwnerAdminAction({
        order: persistedOrder,
        req,
        actionKey: 'admin.order.refund_request',
        actionTitle: 'Refund Request Updated by Admin',
        actionSummary: 'An administrator processed your refund workflow update.',
        highlights: [
            `Order ID: ${String(order._id)}`,
            `Request ID: ${requestId}`,
            `Previous status: ${previousStatus}`,
            `Current status: ${finalStatus}`,
            `Refund amount: ${amount} INR`,
            `Reference: ${finalRefundId || 'pending'}`,
            `Admin note: ${note || 'No note provided'}`,
        ],
    });

    return res.json({
        success: true,
        message: finalMessage,
        commandCenter: normalizeCommandCenter(persistedOrder),
        refundSummary: persistedOrder.refundSummary || null,
    });
});

// @desc    Process replacement request from command center (admin)
// @route   PATCH /api/orders/:id/command-center/replace/:requestId/admin
// @access  Private/Admin
const processOrderReplacementRequestAdmin = asyncHandler(async (req, res, next) => {
    const order = await Order.findById(req.params.id);
    if (!order) {
        return next(new AppError('Order not found', 404));
    }

    const replacements = getCommandCenterArray(order, 'replacements');
    const requestId = String(req.params.requestId || '').trim();
    const replacementIndex = replacements.findIndex((entry) => String(entry?.requestId || '') === requestId);
    if (replacementIndex < 0) {
        return next(new AppError('Replacement request not found', 404));
    }

    const replacement = replacements[replacementIndex];
    const previousStatus = String(replacement.status || 'pending').toLowerCase();
    if (['rejected', 'shipped'].includes(previousStatus)) {
        return next(new AppError(`Replacement request already ${previousStatus}`, 409));
    }

    const nextStatus = String(req.body.status || '').trim().toLowerCase();
    const note = String(req.body.note || '').trim();
    const providedTrackingId = String(req.body.trackingId || '').trim();
    const quantity = Math.max(Number(replacement.quantity || 1), 1);
    const itemProductId = String(replacement.itemProductId || '');

    let finalStatus;
    let message;
    let trackingId = String(replacement.trackingId || '');
    let processedAt = null;

    if (nextStatus === 'rejected') {
        finalStatus = 'rejected';
        message = note || 'Replacement request rejected by admin';
        processedAt = new Date();
    } else if (nextStatus === 'approved') {
        finalStatus = 'approved';
        message = note || 'Replacement request approved by admin';
    } else {
        if (!itemProductId) {
            return next(new AppError('Replacement item reference is missing', 409));
        }

        const stockReserved = await Product.findOneAndUpdate(
            { _id: itemProductId, stock: { $gte: quantity } },
            { $inc: { stock: -quantity } },
            { returnDocument: 'after' }
        );

        if (!stockReserved) {
            return next(new AppError('Insufficient stock to dispatch replacement', 409));
        }

        finalStatus = 'shipped';
        trackingId = providedTrackingId || trackingId || createCommandId('trk');
        message = note || 'Replacement dispatched by admin';
        processedAt = new Date();
    }

    replacement.status = finalStatus;
    replacement.message = message;
    replacement.adminNote = note;
    replacement.updatedAt = new Date();
    if (trackingId) {
        replacement.trackingId = trackingId;
    }
    if (processedAt) {
        replacement.processedAt = processedAt;
    }

    if (finalStatus === 'shipped' && order.orderStatus !== 'cancelled' && order.orderStatus !== 'delivered') {
        order.orderStatus = 'processing';
    }

    touchCommandCenter(order);
    appendOrderStatusEvent(order, {
        status: order.orderStatus || 'placed',
        message: `Admin set replacement request ${requestId} to ${finalStatus}`,
        actor: 'admin',
    });
    order.markModified('commandCenter');
    await order.save();

    await notifyOrderOwnerAdminAction({
        order,
        req,
        actionKey: 'admin.order.replacement_request',
        actionTitle: 'Replacement Request Updated by Admin',
        actionSummary: 'An administrator updated your replacement workflow.',
        highlights: [
            `Order ID: ${String(order._id)}`,
            `Request ID: ${requestId}`,
            `Previous status: ${previousStatus}`,
            `Current status: ${finalStatus}`,
            `Tracking ID: ${trackingId || 'pending'}`,
            `Admin note: ${note || 'No note provided'}`,
        ],
    });

    return res.json({
        success: true,
        message,
        commandCenter: normalizeCommandCenter(order),
    });
});

// @desc    Reply to support thread in command center (admin)
// @route   POST /api/orders/:id/command-center/support/admin-reply
// @access  Private/Admin
const replyOrderSupportMessageAdmin = asyncHandler(async (req, res, next) => {
    const order = await Order.findById(req.params.id);
    if (!order) {
        return next(new AppError('Order not found', 404));
    }

    const replyMessage = String(req.body.message || '').trim();
    const supportChats = getCommandCenterArray(order, 'supportChats');
    supportChats.push({
        messageId: createCommandId('sup'),
        actor: 'support',
        message: replyMessage,
        createdAt: new Date(),
    });

    touchCommandCenter(order);
    appendOrderStatusEvent(order, {
        status: order.orderStatus || 'placed',
        message: 'Admin support replied to customer',
        actor: 'admin',
    });
    order.markModified('commandCenter');
    await order.save();

    await notifyOrderOwnerAdminAction({
        order,
        req,
        actionKey: 'admin.order.support_reply',
        actionTitle: 'Support Reply from Admin Team',
        actionSummary: 'The support team replied to your order conversation.',
        highlights: [
            `Order ID: ${String(order._id)}`,
            `Reply: ${replyMessage.slice(0, 180)}`,
        ],
    });

    return res.status(201).json({
        success: true,
        message: 'Support reply sent',
        commandCenter: normalizeCommandCenter(order),
    });
});

// @desc    Process warranty claim in command center (admin)
// @route   PATCH /api/orders/:id/command-center/warranty/:claimId/admin
// @access  Private/Admin
const processOrderWarrantyClaimAdmin = asyncHandler(async (req, res, next) => {
    const order = await Order.findById(req.params.id);
    if (!order) {
        return next(new AppError('Order not found', 404));
    }

    const claims = getCommandCenterArray(order, 'warrantyClaims');
    const claimId = String(req.params.claimId || '').trim();
    const claimIndex = claims.findIndex((entry) => String(entry?.claimId || '') === claimId);
    if (claimIndex < 0) {
        return next(new AppError('Warranty claim not found', 404));
    }

    const claim = claims[claimIndex];
    const previousStatus = String(claim.status || 'pending').toLowerCase();
    if (['approved', 'rejected'].includes(previousStatus)) {
        return next(new AppError(`Warranty claim already ${previousStatus}`, 409));
    }

    const nextStatus = String(req.body.status || '').trim().toLowerCase();
    const note = String(req.body.note || '').trim();
    const finalStatus = nextStatus;
    const message = note || `Warranty claim moved to ${finalStatus} by admin`;
    const processedAt = ['approved', 'rejected'].includes(finalStatus) ? new Date() : null;

    claim.status = finalStatus;
    claim.resolutionNote = note;
    if (processedAt) {
        claim.processedAt = processedAt;
    }

    touchCommandCenter(order);
    appendOrderStatusEvent(order, {
        status: order.orderStatus || 'placed',
        message: `Admin set warranty claim ${claimId} to ${finalStatus}`,
        actor: 'admin',
    });
    order.markModified('commandCenter');
    await order.save();

    await notifyOrderOwnerAdminAction({
        order,
        req,
        actionKey: 'admin.order.warranty_claim',
        actionTitle: 'Warranty Claim Updated by Admin',
        actionSummary: 'An administrator reviewed your warranty claim request.',
        highlights: [
            `Order ID: ${String(order._id)}`,
            `Claim ID: ${claimId}`,
            `Previous status: ${previousStatus}`,
            `Current status: ${finalStatus}`,
            `Admin note: ${note || 'No note provided'}`,
        ],
    });

    return res.json({
        success: true,
        message,
        commandCenter: normalizeCommandCenter(order),
    });
});

// @desc    Cancel an order and trigger refund if eligible
// @route   POST /api/orders/:id/cancel
// @access  Private
const cancelOrder = asyncHandler(async (req, res) => {
    const { updatedOrder, refundMessage } = await cancelOrderByActor({
        orderId: req.params.id,
        actorUserId: req.user._id,
        actorRole: 'customer',
        cancelReasonInput: req.body?.reason,
    });

    res.status(200).json({
        success: true,
        message: refundMessage
            ? `Order cancelled. ${refundMessage}.`
            : 'Order cancelled successfully.',
        order: updatedOrder,
        commandCenter: normalizeCommandCenter(updatedOrder),
    });
});

// @desc    Cancel any order as admin (stock-safe + refund-safe)
// @route   POST /api/orders/:id/admin-cancel
// @access  Private/Admin
const cancelOrderAdmin = asyncHandler(async (req, res) => {
    const { updatedOrder, refundMessage } = await cancelOrderByActor({
        orderId: req.params.id,
        actorUserId: req.user._id,
        actorRole: 'admin',
        cancelReasonInput: req.body?.reason,
    });

    await notifyOrderOwnerAdminAction({
        order: updatedOrder,
        req,
        actionKey: 'admin.order.cancel',
        actionTitle: 'Order Cancelled by Admin',
        actionSummary: 'An administrator cancelled your order and updated the payment workflow.',
        highlights: [
            `Order ID: ${String(updatedOrder?._id || req.params.id)}`,
            `Order status: ${updatedOrder?.orderStatus || 'cancelled'}`,
            `Reason: ${String(req.body?.reason || 'Cancelled by admin').trim() || 'Cancelled by admin'}`,
            `Refund update: ${refundMessage || 'No automatic refund required'}`,
        ],
    });

    res.status(200).json({
        success: true,
        message: refundMessage
            ? `Order cancelled by admin. ${refundMessage}.`
            : 'Order cancelled by admin.',
        order: updatedOrder,
        commandCenter: normalizeCommandCenter(updatedOrder),
    });
});

const normalizeOrderStatus = (order) => {
    if (order?.orderStatus) return order.orderStatus;
    if (order?.isDelivered) return 'delivered';
    return 'placed';
};

const ALLOWED_ORDER_STATUS_TRANSITIONS = {
    placed: new Set(['processing', 'shipped']),
    processing: new Set(['shipped']),
    shipped: new Set(['delivered']),
    delivered: new Set([]),
    cancelled: new Set([]),
};
const DIGITAL_FULFILLMENT_STATUSES = new Set(['shipped', 'delivered']);
const SETTLED_PAYMENT_STATES = new Set(['captured', 'paid', 'partially_refunded', 'refunded']);

const isDigitalPaymentOrder = (order) => (
    DIGITAL_PAYMENT_METHODS.has(String(order?.paymentMethod || '').toUpperCase())
);

const hasSettledPaymentForFulfillment = (order) => (
    Boolean(order?.isPaid)
    || SETTLED_PAYMENT_STATES.has(String(order?.paymentState || '').trim().toLowerCase())
);

// @desc    Update order shipping state (admin)
// @route   PATCH /api/orders/:id/status
// @access  Private/Admin
const updateOrderStatusAdmin = asyncHandler(async (req, res, next) => {
    const order = await Order.findById(req.params.id);
    if (!order) return next(new AppError('Order not found', 404));

    const currentStatus = normalizeOrderStatus(order);
    const nextStatus = String(req.body.status || '').trim();
    const note = String(req.body.note || '').trim();

    if (currentStatus === nextStatus) {
        return res.json({
            success: true,
            message: `Order already in ${nextStatus} state`,
            order,
        });
    }

    const allowed = ALLOWED_ORDER_STATUS_TRANSITIONS[currentStatus] || new Set();
    if (!allowed.has(nextStatus)) {
        return next(new AppError(`Invalid transition from ${currentStatus} to ${nextStatus}`, 409));
    }

    if (
        DIGITAL_FULFILLMENT_STATUSES.has(nextStatus)
        && isDigitalPaymentOrder(order)
        && !hasSettledPaymentForFulfillment(order)
    ) {
        return next(new AppError('Digital payment must be captured before shipping this order.', 409));
    }

    order.orderStatus = nextStatus;
    if (nextStatus === 'delivered') {
        order.isDelivered = true;
        order.deliveredAt = new Date();
    } else if (order.orderStatus !== 'delivered') {
        order.isDelivered = false;
        order.deliveredAt = null;
    }

    order.statusTimeline = Array.isArray(order.statusTimeline) ? order.statusTimeline : [];
    order.statusTimeline.push({
        status: nextStatus,
        message: note || `Order marked ${nextStatus} by admin`,
        actor: 'admin',
        at: new Date(),
    });

    await order.save();

    await notifyOrderOwnerAdminAction({
        order,
        req,
        actionKey: 'admin.order.status_update',
        actionTitle: 'Order Status Updated by Admin',
        actionSummary: 'An administrator updated your order lifecycle state.',
        highlights: [
            `Order ID: ${String(order._id)}`,
            `Previous status: ${currentStatus}`,
            `Current status: ${nextStatus}`,
            `Admin note: ${note || 'No note provided'}`,
        ],
    });

    return res.json({
        success: true,
        message: `Order moved to ${nextStatus}`,
        order,
    });
});

// @desc    Dispatch a shipment for an order (admin fulfillment)
// @route   POST /api/orders/:id/shipments
// @access  Private/Admin
const dispatchOrderShipmentAdmin = asyncHandler(async (req, res, next) => {
    const updatedOrder = await dispatchOrderShipment({
        orderId: req.params.id,
        items: req.body.items || [],
        courier: req.body.courier || '',
        trackingId: req.body.trackingId || '',
        initialStatus: req.body.initialStatus || 'shipped',
        promisedDate: req.body.promisedDate || null,
        requestId: req.requestId || '',
    });

    res.status(201).json({
        success: true,
        message: 'Shipment created',
        shipments: updatedOrder.shipments,
        orderStatus: updatedOrder.orderStatus,
    });
});

// @desc    Append a tracking checkpoint to a shipment (admin/courier)
// @route   POST /api/orders/:id/shipments/:shipmentId/checkpoints
// @access  Private/Admin
const recordShipmentCheckpointAdmin = asyncHandler(async (req, res, next) => {
    const updatedOrder = await recordShipmentCheckpoint({
        orderId: req.params.id,
        shipmentId: req.params.shipmentId,
        status: req.body.status,
        message: req.body.message || '',
        location: req.body.location || '',
        actor: 'admin',
        requestId: req.requestId || '',
    });

    res.status(201).json({
        success: true,
        message: 'Checkpoint recorded',
        shipments: updatedOrder.shipments,
        orderStatus: updatedOrder.orderStatus,
        isDelivered: updatedOrder.isDelivered,
    });
});

// @desc    Check pincode serviceability and delivery promise
// @route   POST /api/orders/serviceability
// @access  Private
const checkOrderServiceability = asyncHandler(async (req, res) => {
    const result = checkServiceability({
        postalCode: req.body.postalCode,
        deliveryOption: req.body.deliveryOption || 'standard',
    });
    res.json({ success: true, serviceability: result });
});

// @desc    Download an owner-scoped order receipt
// @route   GET /api/orders/:id/receipt
// @access  Private
const getMyOrderReceipt = asyncHandler(async (req, res, next) => {
    const order = await Order.findOne({
        _id: req.params.id,
        user: req.user._id,
    }).select(
        'orderItems shippingAddress paymentMethod orderStatus paymentState '
        + 'totalPrice totalPriceMinor presentmentTotalPrice presentmentCurrency '
        + 'isPaid paidAt createdAt'
    ).lean();
    if (!order) return next(new AppError('Order not found', 404));

    const receipt = {
        version: 1,
        orderId: String(order._id),
        issuedAt: new Date().toISOString(),
        orderedAt: order.createdAt,
        status: order.orderStatus,
        payment: {
            method: order.paymentMethod,
            state: order.paymentState || (order.isPaid ? 'paid' : 'pending'),
            paidAt: order.paidAt || null,
        },
        amount: {
            total: Number(order.presentmentTotalPrice ?? order.totalPrice ?? 0),
            totalMinor: Number(order.totalPriceMinor || 0),
            currency: order.presentmentCurrency || 'INR',
        },
        items: (order.orderItems || []).map((item) => ({
            title: sanitizeProductTitle(item.title) || item.title,
            quantity: Number(item.quantity || 0),
            unitPrice: Number(item.price || 0),
            unitPriceMinor: Number(item.priceMinor || 0),
        })),
        shippingAddress: order.shippingAddress,
    };

    res.set('Cache-Control', 'private, no-store');
    res.attachment(`aura-receipt-${String(order._id)}.json`);
    res.json(receipt);
});

// @desc    Reconstruct cart from an owned order
// @route   POST /api/orders/:id/buy-again
// @access  Private
const buyOrderAgain = asyncHandler(async (req, res, next) => {
    const idempotencyKey = getRequiredIdempotencyKey(req);
    const order = await Order.findOne({
        _id: req.params.id,
        user: req.user._id,
    })
        .select('orderItems.product orderItems.quantity')
        .populate('orderItems.product', 'id')
        .lean();
    if (!order) return next(new AppError('Order not found', 404));

    const commands = (order.orderItems || [])
        .map((item) => ({
            type: 'add_item',
            productId: Number(item?.product?.id || 0),
            quantity: Math.max(1, Number(item?.quantity || 1)),
        }))
        .filter((command) => Number.isInteger(command.productId) && command.productId > 0);
    if (commands.length === 0) {
        return next(new AppError('No order items are currently available to buy again', 409));
    }

    const result = await applyCartCommands({
        userId: req.user._id,
        user: req.user,
        expectedVersion: req.body?.expectedCartVersion,
        clientMutationId: `buy-again:${String(order._id)}:${idempotencyKey}`,
        commands,
        market: req.market || null,
    });
    if (result.conflict) {
        return res.status(409).json({
            success: false,
            code: 'CART_VERSION_CONFLICT',
            cart: buildLegacyCartResponse(result.cart, req.market || null),
        });
    }

    recordAuthSecurityEvent({
        event: 'account.order.buy_again',
        outcome: 'success',
        reason: result.duplicate ? 'already_used' : 'user_requested',
        surface: 'data',
        req,
        meta: {
            itemCount: commands.length,
            duplicate: Boolean(result.duplicate),
        },
    });

    res.json({
        success: true,
        duplicate: Boolean(result.duplicate),
        cart: buildLegacyCartResponse(result.cart, req.market || null),
    });
});

// @desc    Get logged in user orders
// @route   GET /api/orders/myorders
// @access  Private
const getMyOrders = asyncHandler(async (req, res) => {
    const response = await runOrderListQuery({
        req,
        baseFilter: buildCustomerOrderFilter(req.user._id, req.query),
    });
    res.json(response);
});

// @desc    Get all orders
// @route   GET /api/orders
// @access  Private/Admin
const getOrders = asyncHandler(async (req, res) => {
    const response = await runOrderListQuery({
        req,
        baseFilter: buildAdminOrderFilter(req.query),
        populateUser: true,
    });
    res.json(response);
});

module.exports = {
    quoteOrder,
    addOrderItems,
    getMyOrderTimeline,
    getMyOrderCommandCenter,
    createOrderRefundRequest,
    createOrderReplacementRequest,
    createOrderSupportMessage,
    createOrderWarrantyClaim,
    processOrderRefundRequestAdmin,
    processOrderReplacementRequestAdmin,
    replyOrderSupportMessageAdmin,
    processOrderWarrantyClaimAdmin,
    dispatchOrderShipmentAdmin,
    recordShipmentCheckpointAdmin,
    checkOrderServiceability,
    cancelOrder,
    cancelOrderAdmin,
    updateOrderStatusAdmin,
    getMyOrderReceipt,
    buyOrderAgain,
    getMyOrders,
    getOrders,
};
