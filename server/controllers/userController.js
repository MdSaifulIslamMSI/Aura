const asyncHandler = require('express-async-handler');
const User = require('../models/User');
const Product = require('../models/Product');
const Order = require('../models/Order');
const Listing = require('../models/Listing');
const { saveAuthProfileSnapshot } = require('../services/authProfileVault');
const { decryptValue } = require('../models/utils/encryptedField');
const { awardLoyaltyPoints, getUserRewards, getRewardSnapshotFromUser } = require('../services/loyaltyService');
const { toProfilePayload } = require('../services/authSessionService');
const { invalidateUserCache, invalidateUserCacheByEmail } = require('../middleware/authMiddleware');
const logger = require('../utils/logger');
const AppError = require('../utils/AppError');
const { buildProductImageDeliveryUrl } = require('../services/productImageResolver');
const { buildDisplayPair } = require('../services/markets/marketPricing');
const { sanitizeProductTitle } = require('../services/catalog/normalizer');
const {
    getCartSnapshot: getDedicatedCartSnapshot,
    buildLegacyCartResponse: buildDedicatedLegacyCartResponse,
} = require('../services/cartService');
const {
    AVATAR_UPLOAD_MAX_BYTES,
    AVATAR_UPLOAD_ALLOWED_MIME,
} = require('../utils/avatarValidation');
const { validateImageDataUriUpload } = require('../services/uploadSecurityPipeline');
const { normalizeAvatarImage } = require('../services/avatarImageService');
const {
    deleteAvatarMedia,
    promoteAvatarMedia,
    quarantineAvatarMedia,
} = require('../services/avatarMediaStorageService');
const { normalizePhoneE164 } = require('../services/sms');
const { computePhoneBlindIndexV2 } = require('../services/blindIndexService');
const { recordAuthSecurityEvent } = require('../services/authSecurityTelemetryService');
const {
    normalizeAvatarUrl,
    mergeProviderIds,
    resolveProviderIds,
} = require('../utils/authIdentity');

const PROFILE_PROJECTION = 'name email phone avatar avatarMedia providerIds gender dob bio isAdmin adminRoles isVerified isSeller sellerActivatedAt accountState moderation addresses wishlist wishlistRevision wishlistSyncedAt loyalty createdAt updatedAt __v';
const AUTH_ONLY_PROJECTION = 'name email phone avatar providerIds isAdmin adminRoles isVerified isSeller sellerActivatedAt accountState moderation loyalty';

const PHONE_REGEX = /^\+?\d{10,15}$/;
const PHONE_FACTOR_PROOF_FRESH_SECONDS = 10 * 60;
const MAX_SAVED_ADDRESSES = 20;

const normalizePhone = (value) => (
    typeof value === 'string' ? value.trim().replace(/[\s\-()]/g, '') : ''
);

const canonicalizePhone = (value) => {
    const normalized = normalizePhone(value);
    if (!normalized || !PHONE_REGEX.test(normalized)) return '';
    try {
        return normalizePhoneE164(normalized);
    } catch {
        return '';
    }
};

const normalizeText = (value) => (
    typeof value === 'string' ? value.trim() : ''
);

const normalizeAddressText = (value) => normalizeText(value).replace(/\s+/g, ' ');

const buildAddressFingerprint = (address = {}) => [
    normalizeAddressText(address.type).toLowerCase(),
    normalizeAddressText(address.name).toLowerCase(),
    normalizePhone(address.phone).replace(/\D/g, ''),
    normalizeAddressText(address.address).toLowerCase(),
    normalizeAddressText(address.city).toLowerCase(),
    normalizeAddressText(address.state).toLowerCase(),
    normalizeAddressText(address.pincode),
].join('|');

const normalizeEmail = (value) => (
    typeof value === 'string' ? value.trim().toLowerCase() : ''
);

const resolveFreshAuthTimeSeconds = (authToken = null) => {
    const authTimeSeconds = Number(authToken?.auth_time || 0);
    if (!Number.isFinite(authTimeSeconds) || authTimeSeconds <= 0) {
        return 0;
    }

    const ageSeconds = Math.floor(Date.now() / 1000) - authTimeSeconds;
    return ageSeconds >= 0 && ageSeconds <= PHONE_FACTOR_PROOF_FRESH_SECONDS
        ? authTimeSeconds
        : 0;
};

const requireFreshPhoneProofForProfileChange = async ({ req = {}, nextPhone = '' } = {}) => {
    const safeEmail = normalizeEmail(req.user?.email);
    const normalizedNextPhone = normalizePhone(nextPhone);
    const canonicalNextPhone = canonicalizePhone(normalizedNextPhone);
    if (!safeEmail || !normalizedNextPhone) return;

    const currentUser = await User.findOne({ email: safeEmail }, 'phone').lean();
    // .lean() bypasses the encrypted-field getter; decryptValue is a no-op on plaintext.
    const currentPhone = canonicalizePhone(decryptValue(currentUser?.phone) || '');
    if (currentPhone && currentPhone === canonicalNextPhone) {
        return;
    }

    const verifiedPhone = canonicalizePhone(req.authToken?.phone_number || '');
    if (!verifiedPhone || verifiedPhone !== canonicalNextPhone) {
        throw new AppError('Firebase phone verification is required before changing your phone number.', 403);
    }

    if (!resolveFreshAuthTimeSeconds(req.authToken)) {
        throw new AppError('Fresh phone verification is required before changing your phone number.', 401);
    }
};

const toPlainObject = (value = {}) => {
    if (!value || typeof value !== 'object') return {};
    if (typeof value.toObject === 'function') {
        return value.toObject();
    }
    if (value._doc && typeof value._doc === 'object') {
        return value._doc;
    }
    return value;
};

const hydrateWishlistWithLiveProducts = async (wishlistItems = []) => {
    if (!Array.isArray(wishlistItems) || wishlistItems.length === 0) return [];

    const normalizedItems = wishlistItems
        .map((item) => normalizeWishlistItemPayload(item))
        .filter((item) => Number.isFinite(item.id) && item.id > 0);

    if (normalizedItems.length === 0) return [];

    const itemIds = [...new Set(normalizedItems.map((item) => Number(item.id)))];
    const liveProducts = await Product.find({ id: { $in: itemIds } })
        .select('id title price originalPrice discountPercentage image stock brand rating ratingCount deliveryTime category')
        .lean();

    const productById = new Map(
        (liveProducts || []).map((product) => [Number(product.id), product])
    );

    return normalizedItems.map((item) => {
        const live = productById.get(Number(item.id));
        if (!live) return item;

        return {
            ...item,
            title: sanitizeProductTitle(normalizeText(live.title)) || item.title,
            price: Number(live.price ?? item.price ?? 0),
            originalPrice: Number(live.originalPrice ?? item.originalPrice ?? live.price ?? item.price ?? 0),
            discountPercentage: Number(live.discountPercentage ?? item.discountPercentage ?? 0),
            image: buildProductImageDeliveryUrl(normalizeText(live.image) || item.image),
            brand: normalizeText(live.brand) || item.brand,
            rating: Number(live.rating ?? item.rating ?? 0),
            ratingCount: Math.max(0, Number(live.ratingCount ?? item.ratingCount ?? 0)),
            stock: Math.max(0, Number(live.stock ?? item.stock ?? 0)),
            deliveryTime: normalizeText(live.deliveryTime) || item.deliveryTime,
            category: normalizeText(live.category) || item.category,
        };
    });
};

const wishlistSnapshotsEqual = (left = [], right = []) => JSON.stringify(left || []) === JSON.stringify(right || []);

const attachMarketPricingToLine = async (item = {}, market = null) => {
    const plainItem = toPlainObject(item);
    if (!market) return plainItem;

    const pricing = await buildDisplayPair({
        amount: Number(plainItem?.price || 0),
        originalAmount: Number(plainItem?.originalPrice || plainItem?.price || 0),
        baseCurrency: market.baseCurrency,
        market,
    });

    return {
        ...plainItem,
        pricing,
        market: {
            countryCode: market.countryCode,
            currency: pricing.displayCurrency,
            language: market.language,
        },
    };
};

const mapItemsWithMarketPricing = async (items = [], market = null) => Promise.all(
    (Array.isArray(items) ? items : []).map((item) => attachMarketPricingToLine(item, market))
);

const buildWishlistResponse = async (userLike = {}, market = null) => ({
    items: await mapItemsWithMarketPricing(userLike?.wishlist || [], market),
    revision: Number(userLike?.wishlistRevision || 0),
    syncedAt: userLike?.wishlistSyncedAt || null,
    market: market ? {
        countryCode: market.countryCode,
        currency: market.currency,
        language: market.language,
    } : null,
});

const parseExpectedRevision = (value) => {
    if (value === undefined || value === null || value === '') return null;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) return Number.NaN;
    return parsed;
};

// DELETE bodies are stripped by some proxies and fetch defaults, so the
// wishlist remove endpoint accepts the optimistic-concurrency revision via
// query string (preferred) or If-Match, keeping the body field as a
// deprecated fallback.
const parseDeleteExpectedRevision = (req) => {
    if (req.query?.expectedRevision !== undefined) {
        return parseExpectedRevision(req.query.expectedRevision);
    }
    const ifMatch = String(req.headers?.['if-match'] || '')
        .trim()
        .replace(/^W\//, '')
        .replace(/^"|"$/g, '');
    if (ifMatch !== '') {
        return parseExpectedRevision(ifMatch);
    }
    return parseExpectedRevision(req.body?.expectedRevision);
};

const sendWishlistConflict = async (res, userLike, market = null) => (
    res.status(409).json({
        code: 'wishlist_revision_conflict',
        message: 'Wishlist revision conflict',
        ...(await buildWishlistResponse(userLike, market)),
    })
);

const buildWishlistMutationPayload = (hydratedWishlist = []) => ({
    wishlist: hydratedWishlist,
    wishlistSyncedAt: new Date(),
});

const getEntityMutationConfig = () => {
    return {
        field: 'wishlist',
        revisionField: 'wishlistRevision',
        hydrateItems: hydrateWishlistWithLiveProducts,
        buildMutationPayload: buildWishlistMutationPayload,
        snapshotsEqual: wishlistSnapshotsEqual,
    };
};

const loadFreshUserDocument = async (userId) => {
    if (!userId) return null;
    return User.findById(userId);
};

const commitEntityMutationByRevision = async (user, hydratedItems = [], baseRevision = null) => {
    const config = getEntityMutationConfig();
    const expectedRevision = Number(baseRevision ?? user?.[config.revisionField] ?? 0);
    const persistedUser = await User.findOneAndUpdate(
        {
            _id: user._id,
            [config.revisionField]: expectedRevision,
        },
        {
            $set: config.buildMutationPayload(hydratedItems),
            $inc: { [config.revisionField]: 1 },
        },
        {
            new: true,
        }
    );

    return {
        user: persistedUser,
        hydratedItems,
    };
};

const ensureHydratedUserEntityDocument = async (user) => {
    const config = getEntityMutationConfig();
    let currentUser = user;
    let attempts = 0;

    while (currentUser && attempts < 3) {
        const currentItems = Array.isArray(currentUser?.[config.field]) ? currentUser[config.field] : [];
        const hydratedItems = await config.hydrateItems(currentItems);

        if (config.snapshotsEqual(hydratedItems, currentItems)) {
            return currentUser;
        }

        const { user: persistedUser } = await commitEntityMutationByRevision(currentUser, hydratedItems, Number(currentUser?.[config.revisionField] ?? 0));

        if (persistedUser) {
            return persistedUser;
        }

        currentUser = await loadFreshUserDocument(currentUser._id);
        attempts += 1;
    }

    return currentUser;
};

const persistEntityMutation = async (user, nextItems = []) => {
    const config = getEntityMutationConfig();
    const hydratedItems = await config.hydrateItems(nextItems);
    const { user: persistedUser } = await commitEntityMutationByRevision(user, hydratedItems, Number(user?.[config.revisionField] ?? 0));

    if (persistedUser) {
        return {
            user: persistedUser,
            hydratedItems,
            conflict: false,
        };
    }

    return {
        user: await ensureHydratedUserEntityDocument(await loadFreshUserDocument(user?._id)),
        hydratedItems,
        conflict: true,
    };
};

const buildWishlistLineFromProduct = (productDoc, addedAt = new Date()) => ({
    id: Number(productDoc?.id || 0),
    title: sanitizeProductTitle(normalizeText(productDoc?.title)) || '',
    price: Number(productDoc?.price || 0),
    originalPrice: Number(productDoc?.originalPrice || productDoc?.price || 0),
    discountPercentage: Number(productDoc?.discountPercentage || 0),
    image: buildProductImageDeliveryUrl(normalizeText(productDoc?.image) || ''),
    brand: normalizeText(productDoc?.brand) || '',
    rating: Number(productDoc?.rating || 0),
    ratingCount: Math.max(0, Number(productDoc?.ratingCount || 0)),
    stock: Math.max(0, Number(productDoc?.stock || 0)),
    deliveryTime: normalizeText(productDoc?.deliveryTime) || '',
    category: normalizeText(productDoc?.category) || '',
    addedAt,
});

const mergeWishlistItems = (primaryItems = [], secondaryItems = []) => {
    const mergedById = new Map();
    const orderedIds = [];

    [...primaryItems, ...secondaryItems].forEach((item) => {
        const normalized = normalizeWishlistItemPayload(item);
        const key = Number(normalized.id);
        if (!Number.isFinite(key) || key <= 0) return;

        if (!mergedById.has(key)) {
            orderedIds.push(key);
            mergedById.set(key, normalized);
            return;
        }

        const existing = mergedById.get(key);
        mergedById.set(key, {
            ...existing,
            ...normalized,
            addedAt: existing.addedAt || normalized.addedAt || new Date(),
        });
    });

    return orderedIds.map((id) => mergedById.get(id));
};

const ensureHydratedUserWishlistDocument = async (user) => {
    return ensureHydratedUserEntityDocument(user);
};

const persistWishlistMutation = async (user, nextWishlist = []) => {
    const result = await persistEntityMutation(user, nextWishlist);
    return {
        user: result.user,
        hydratedWishlist: result.hydratedItems,
        conflict: result.conflict,
    };
};

const normalizeWishlistItemPayload = (item = {}) => {
    const normalizedId = Number(item.id);
    const normalizedPrice = Number(item.price || 0);
    const normalizedOriginalPrice = Number(item.originalPrice || item.price || 0);
    return {
        id: Number.isFinite(normalizedId) ? normalizedId : 0,
        title: sanitizeProductTitle(normalizeText(item.title)) || '',
        price: Number.isFinite(normalizedPrice) ? normalizedPrice : 0,
        originalPrice: Number.isFinite(normalizedOriginalPrice) ? normalizedOriginalPrice : 0,
        discountPercentage: Number(item.discountPercentage || 0),
        image: normalizeText(item.image) || '',
        brand: normalizeText(item.brand) || '',
        rating: Number(item.rating || 0),
        ratingCount: Math.max(0, Number(item.ratingCount || 0)),
        stock: Math.max(0, Number(item.stock || 0)),
        deliveryTime: normalizeText(item.deliveryTime) || '',
        category: normalizeText(item.category) || '',
        addedAt: item?.addedAt || new Date(),
    };
};

const requireAuthorizedEmail = (req, next) => {
    const safeEmail = normalizeEmail(req.user?.email);
    if (!safeEmail) {
        next(new AppError('Not authorized', 401));
        return null;
    }
    return safeEmail;
};

const loadLiveProductById = async (productId) => {
    const safeProductId = Number(productId);
    if (!Number.isFinite(safeProductId) || safeProductId <= 0) return null;

    return Product.findOne({ id: safeProductId })
        .select('id title price image stock brand discountPercentage originalPrice rating ratingCount deliveryTime category')
        .lean();
};

const getDuplicateField = (error) => {
    if (!error || error.code !== 11000) return null;
    if (error.keyPattern?.email) return 'email';
    // phoneHash is the blind-index uniqueness constraint on the encrypted phone.
    if (error.keyPattern?.phone || error.keyPattern?.phoneHash) return 'phone';
    return null;
};

const buildUserBootstrapPayload = ({ email, authUser = {} }) => {
    const safeEmail = normalizeEmail(email || authUser.email);
    const safeName = normalizeText(authUser.name) || safeEmail.split('@')[0] || 'Aura User';
    const safeAvatar = normalizeAvatarUrl(authUser.avatar || authUser.picture || '');
    const providerIds = resolveProviderIds({ authUser });
    const rawPhone = normalizePhone(authUser.phone || '');
    const safePhone = PHONE_REGEX.test(rawPhone) ? rawPhone : '';

    const setOnInsert = {
        email: safeEmail,
        name: safeName,
        isVerified: Boolean(authUser.isVerified),
    };

    if (safeAvatar) {
        setOnInsert.avatar = safeAvatar;
    }

    if (providerIds.length > 0) {
        setOnInsert.providerIds = providerIds;
    }

    if (safePhone) {
        setOnInsert.phone = safePhone;
    }

    return { safeEmail, setOnInsert };
};

const bootstrapUserRecord = async ({ email, authUser = {}, projection = PROFILE_PROJECTION, lean = true }) => {
    const { safeEmail, setOnInsert } = buildUserBootstrapPayload({ email, authUser });
    if (!safeEmail) return null;

    const queryOptions = {
        returnDocument: 'after',
        upsert: true,
        setDefaultsOnInsert: true,
        projection,
        ...(lean ? { lean: true } : {}),
    };

    try {
        return await User.findOneAndUpdate(
            { email: safeEmail },
            { $setOnInsert: setOnInsert },
            queryOptions
        );
    } catch (error) {
        if (getDuplicateField(error) !== 'phone') {
            throw error;
        }
        const { phone: _phone, ...withoutPhone } = setOnInsert;
        return User.findOneAndUpdate(
            { email: safeEmail },
            { $setOnInsert: withoutPhone },
            queryOptions
        );
    }
};

const ensureUserLean = async ({ email, authUser = {}, projection = PROFILE_PROJECTION }) => {
    const safeEmail = normalizeEmail(email || authUser.email);
    if (!safeEmail) return null;

    const existing = await User.findOne({ email: safeEmail }, projection).lean();
    if (existing) return existing;

    return bootstrapUserRecord({
        email: safeEmail,
        authUser,
        projection,
        lean: true,
    });
};

const ensureUserDocument = async ({ email, authUser = {} }) => {
    const safeEmail = normalizeEmail(email || authUser.email);
    if (!safeEmail) return null;

    let user = await User.findOne({ email: safeEmail });
    if (user) return user;

    await bootstrapUserRecord({
        email: safeEmail,
        authUser,
        projection: '_id',
        lean: true,
    });

    user = await User.findOne({ email: safeEmail });
    return user;
};

const persistAuthSnapshot = async (user) => {
    if (!user?.email) return;
    await saveAuthProfileSnapshot({
        name: user.name,
        email: user.email,
        // .lean() reads carry encrypted phone; decryptValue is a no-op on hydrated docs.
        phone: decryptValue(user.phone),
        avatar: user.avatar || '',
        gender: user.gender || '',
        dob: user.dob || null,
        bio: user.bio || '',
        isVerified: Boolean(user.isVerified),
        isAdmin: Boolean(user.isAdmin),
        isSeller: Boolean(user.isSeller),
    });
};

// @desc    Authenticated user sync after Firebase login
// @route   POST /api/users/login
// @access  Private (requires Firebase token via protect middleware)
const loginUser = asyncHandler(async (req, res, next) => {
    const { name, phone, email: bodyEmail } = req.body;
    const tokenEmail = normalizeEmail(req.user?.email);
    const requestEmail = normalizeEmail(bodyEmail);

    const normalizedName = normalizeText(name);
    const hasPhoneInput = phone !== undefined && phone !== null && String(phone).trim() !== '';
    const emailVerified = Boolean(req.authToken?.email_verified);

    if (!tokenEmail) {
        return next(new AppError('Email is required', 400));
    }
    if (requestEmail && requestEmail !== tokenEmail) {
        return next(new AppError('Email in request does not match authenticated account', 400));
    }
    if (!emailVerified) {
        return next(new AppError('Email verification is required before login sync', 403));
    }

    let normalizedPhone = '';
    if (hasPhoneInput) {
        if (typeof phone !== 'string') {
            return next(new AppError('Phone number must be a string', 400));
        }
        normalizedPhone = normalizePhone(phone);
        if (!PHONE_REGEX.test(normalizedPhone)) {
            return next(new AppError('Valid phone number is required', 400));
        }
        // SECURITY (CWE-290): store one canonical form per phone identity and
        // refuse a number already linked to another account. Representation
        // variants of one number ("919876543210", "9876543210", "+91...") hash
        // differently but canonicalize to one OTP identity, so a variant on a
        // second account enables cross-account OTP confusion and pre-claiming.
        try {
            normalizedPhone = normalizePhoneE164(normalizedPhone);
        } catch {
            return next(new AppError('Valid phone number is required', 400));
        }
        const canonicalDigits = normalizedPhone.replace(/\D/g, '');
        const candidateHashes = [
            normalizedPhone,
            canonicalDigits,
            canonicalDigits.length > 10 ? canonicalDigits.slice(-10) : '',
        ]
            .map((candidate) => computePhoneBlindIndexV2(candidate))
            .filter(Boolean);
        const phoneConflict = await User.findOne(
            {
                email: { $ne: tokenEmail },
                phoneHashV2: { $in: [...new Set(candidateHashes)] },
            },
            '_id'
        ).lean();
        if (phoneConflict) {
            return next(new AppError('Phone number is already linked to another account', 409));
        }
    }

    let user;
    try {
        const fallbackName = normalizedName || normalizeText(req.user?.name) || tokenEmail.split('@')[0] || 'Aura User';
        const resolvedProviderIds = resolveProviderIds({
            authUser: {
                ...(req.authIdentity || {}),
                providerIds: mergeProviderIds(req.authIdentity?.providerIds, req.user?.providerIds),
            },
            authToken: req.authToken || null,
        });
        const resolvedAvatar = normalizeAvatarUrl(
            req.authIdentity?.avatar || req.authToken?.picture || req.user?.avatar || req.body?.avatar || ''
        );
        const setPayload = {
            name: fallbackName,
            isVerified: emailVerified,
        };
        if (resolvedProviderIds.length > 0) {
            setPayload.providerIds = resolvedProviderIds;
        }
        if (resolvedAvatar && !normalizeText(req.user?.avatar)) {
            setPayload.avatar = resolvedAvatar;
        }
        if (hasPhoneInput) {
            setPayload.phone = normalizedPhone;
        }

        // SECURITY (BUG-R2-C2-A2-H2): this route runs behind protect, which has already
        // resolved the account for this exact token. Keying the write on email
        // alone would reach past that decision — a recycled address that protect
        // refused to resolve would still be matched and overwritten here (name,
        // phone, isVerified) and its profile read back. Write to the account
        // protect actually selected so the two can never disagree.
        const resolvedUserId = String(req.user?._id || '');
        const accountSelector = resolvedUserId
            ? { _id: resolvedUserId }
            : { email: tokenEmail };

        user = await User.findOneAndUpdate(
            accountSelector,
            { $set: setPayload, $setOnInsert: { email: tokenEmail } },
            {
                returnDocument: 'after',
                upsert: true,
                setDefaultsOnInsert: true,
                projection: AUTH_ONLY_PROJECTION,
                lean: true,
            }
        );
    } catch (error) {
        if (getDuplicateField(error) === 'phone') {
            return next(new AppError('Phone number is already linked to another account', 409));
        }
        throw error;
    }

    if (!user) {
        return next(new AppError('Unable to initialize user profile', 500));
    }

    try {
        await awardLoyaltyPoints({
            userId: user._id,
            action: 'daily_login',
        });
        user = await User.findById(user._id, AUTH_ONLY_PROJECTION).lean();
    } catch (rewardError) {
        logger.warn('loyalty.daily_login_award_failed', {
            email: tokenEmail,
            userId: String(user._id || ''),
            error: rewardError.message,
        });
    }

    await persistAuthSnapshot(user);
    await invalidateUserCache(req.authUid);
    await invalidateUserCacheByEmail(user.email);

    res.json({
        _id: user._id,
        name: user.name,
        email: user.email,
        phone: decryptValue(user.phone),
        avatar: user.avatar || '',
        providerIds: Array.isArray(user.providerIds) ? user.providerIds : [],
        isAdmin: user.isAdmin,
        adminRoles: Array.isArray(user.adminRoles) ? user.adminRoles : [],
        isVerified: user.isVerified,
        isSeller: Boolean(user.isSeller),
        sellerActivatedAt: user.sellerActivatedAt || null,
        accountState: user.accountState || 'active',
        moderation: user.moderation || {},
        loyalty: getRewardSnapshotFromUser(user),
    });
});

// @desc    Get user profile
// @route   GET /api/users/profile
// @access  Private
const getUserProfile = asyncHandler(async (req, res, next) => {
    const email = req.user?.email;

    if (!email) {
        return next(new AppError('Not authorized', 401));
    }

    const user = await ensureUserLean({
        email,
        authUser: req.user,
        projection: PROFILE_PROJECTION,
    });

    if (!user) {
        return next(new AppError('Unable to recover user profile', 500));
    }

    const hydratedUser = await ensureHydratedUserWishlistDocument(user);
    const cartSnapshot = await getDedicatedCartSnapshot({
        userId: hydratedUser._id,
        user: hydratedUser,
        market: req.market,
    });
    const legacyCart = buildDedicatedLegacyCartResponse(cartSnapshot, req.market);

    await persistAuthSnapshot(hydratedUser);

    res.set('Cache-Control', 'private, no-store');
    res.set('Vary', 'Authorization, Cookie');
    res.json({
        ...toProfilePayload(hydratedUser, {
            includeCollections: true,
            cart: legacyCart.items,
        }),
        wishlistRevision: Number(hydratedUser.wishlistRevision || 0),
        wishlistSyncedAt: hydratedUser.wishlistSyncedAt || null,
        cartRevision: legacyCart.revision,
        cartSyncedAt: legacyCart.syncedAt,
    });
});

// @desc    Update user profile
// @route   PUT /api/users/profile
// @access  Private
const updateUserProfile = asyncHandler(async (req, res, next) => {
    const requestBody = req.body && typeof req.body === 'object' ? req.body : {};
    const rawVersion = requestBody.version;
    const expectedVersion = rawVersion === undefined || rawVersion === null || rawVersion === ''
        ? undefined
        : Number(rawVersion);
    if (expectedVersion !== undefined && (!Number.isInteger(expectedVersion) || expectedVersion < 0)) {
        return next(new AppError('Invalid profile version', 400));
    }
    const updates = { ...requestBody };
    delete updates.version;
    let clearPhone = false;
    const allowedFields = ['name', 'avatar', 'gender', 'dob', 'bio', 'phone'];
    const blockedFields = Object.keys(updates).filter((key) => !allowedFields.includes(key));

    if (blockedFields.length > 0) {
        recordAuthSecurityEvent({
            event: 'account.profile.updated',
            outcome: 'failure',
            reason: 'blocked_fields',
            surface: 'account_profile',
            req,
            meta: { fields: [...blockedFields].sort() },
        });
        return next(new AppError(`Unsupported profile fields: ${blockedFields.join(', ')}`, 400));
    }

    if (Object.keys(updates).length === 0) {
        return next(new AppError('No fields to update', 400));
    }

    if (updates.name !== undefined) {
        if (typeof updates.name !== 'string') {
            return next(new AppError('Name must be a string', 400));
        }
        updates.name = updates.name.trim();
        if (updates.name.length < 2 || updates.name.length > 50) {
            return next(new AppError('Name must be between 2 and 50 characters', 400));
        }
    }

    if (updates.bio !== undefined) {
        if (typeof updates.bio !== 'string') {
            return next(new AppError('Bio must be a string', 400));
        }
        updates.bio = updates.bio.trim();
        if (updates.bio.length > 200) {
            return next(new AppError('Bio must be 200 characters or fewer', 400));
        }
    }

    if (updates.dob !== undefined) {
        if (updates.dob === '' || updates.dob === null) {
            updates.dob = null;
        } else {
            const normalizedDate = new Date(updates.dob);
            if (Number.isNaN(normalizedDate.getTime()) || normalizedDate.getTime() > Date.now()) {
                return next(new AppError('Date of birth must be a valid date that is not in the future', 400));
            }
            updates.dob = normalizedDate;
        }
    }

    if (updates.phone !== undefined) {
        if (typeof updates.phone !== 'string') {
            return next(new AppError('Phone number must be a string', 400));
        }
        const normalizedPhone = normalizePhone(updates.phone);
        if (!normalizedPhone) {
            delete updates.phone;
            clearPhone = true;
        } else {
            if (!PHONE_REGEX.test(normalizedPhone)) {
                return next(new AppError('Valid phone number is required', 400));
            }
            updates.phone = normalizedPhone;
            try {
                await requireFreshPhoneProofForProfileChange({
                    req,
                    nextPhone: updates.phone,
                });
            } catch (error) {
                recordAuthSecurityEvent({
                    event: 'account.profile.updated',
                    outcome: 'failure',
                    reason: 'phone_proof',
                    surface: 'account_profile',
                    req,
                    meta: { statusCode: Number(error?.statusCode || error?.status || 0) || undefined },
                });
                throw error;
            }
        }
    }

    // Handle avatar updates through the shared normalize -> store pipeline so the
    // legacy PUT /profile path produces the same 512px webp media as the
    // token-based avatar flow instead of persisting raw data URIs in Mongo.
    let promotedAvatar = null;
    let previousAvatarStorageKey = '';
    if (updates.avatar !== undefined) {
        if (typeof updates.avatar !== 'string') {
            return next(new AppError('Avatar must be a string', 400));
        }

        const previousAvatar = await User.findOne(
            { email: req.user.email },
            'avatarMedia'
        ).lean();
        previousAvatarStorageKey = String(previousAvatar?.avatarMedia?.storageKey || '').trim();

        // Empty string is allowed (clears avatar)
        if (updates.avatar === '') {
            updates.avatar = '';
            updates.avatarMedia = null;
        } else {
            const validatedAvatar = await validateImageDataUriUpload({
                dataUrl: updates.avatar,
                fileName: 'avatar',
                allowedMimeTypes: AVATAR_UPLOAD_ALLOWED_MIME,
                maxBytes: AVATAR_UPLOAD_MAX_BYTES,
                purpose: 'avatar',
                userId: String(req.user?._id),
                eventPrefix: 'user.avatar',
                invalidFormatMessage: 'Invalid avatar format. Must be a data URI.',
                unsupportedMessage: 'Unsupported avatar image type. Only JPEG, PNG, and WebP are allowed.',
                oversizedMessage: `Avatar too large. Max upload size is ${Math.floor(AVATAR_UPLOAD_MAX_BYTES / (1024 * 1024))}MB`,
                emptyMessage: 'Avatar data is empty',
                mismatchMessage: 'Avatar content does not match declared image type',
                infectedMessage: 'Avatar failed malware scan',
                scanFailedMessage: 'Avatar malware scan unavailable. Please try again later.',
            });
            const normalized = await normalizeAvatarImage(validatedAvatar.fileBuffer);
            const ownerId = String(req.user?._id || req.authUid || '');
            const pending = await quarantineAvatarMedia({
                fileBuffer: normalized.fileBuffer,
                ownerId,
            });
            try {
                promotedAvatar = await promoteAvatarMedia({ storageKey: pending.storageKey });
            } catch (error) {
                await deleteAvatarMedia({ storageKey: pending.storageKey, quarantine: true }).catch(() => {});
                throw error;
            }
            updates.avatar = promotedAvatar.url;
            updates.avatarMedia = {
                storageKey: promotedAvatar.storageKey,
                storageDriver: promotedAvatar.storageDriver,
                mimeType: 'image/webp',
                sizeBytes: normalized.sizeBytes,
                width: normalized.width,
                height: normalized.height,
                updatedAt: new Date(),
            };
        }
    }

    let user;
    try {
        const profileFilter = { email: req.user.email };
        if (expectedVersion !== undefined) {
            profileFilter.__v = expectedVersion;
        }
        const updateDoc = {
            $set: updates,
            $inc: { __v: 1 },
        };
        if (clearPhone) {
            updateDoc.$unset = { phone: '' };
        }
        user = await User.findOneAndUpdate(
            profileFilter,
            updateDoc,
            { returnDocument: 'after', projection: PROFILE_PROJECTION, lean: true }
        );
    } catch (error) {
        if (promotedAvatar) {
            await deleteAvatarMedia({ storageKey: promotedAvatar.storageKey }).catch(() => {});
        }
        if (getDuplicateField(error) === 'phone') {
            return next(new AppError('This phone number cannot be used', 409));
        }
        throw error;
    }

    if (!user) {
        if (promotedAvatar) {
            await deleteAvatarMedia({ storageKey: promotedAvatar.storageKey }).catch(() => {});
        }
        if (expectedVersion !== undefined && await User.exists({ email: req.user.email })) {
            const conflict = new AppError('Profile changed in another session. Refresh and try again.', 409);
            conflict.code = 'ACCOUNT_PROFILE_VERSION_CONFLICT';
            recordAuthSecurityEvent({
                event: 'account.profile.updated',
                outcome: 'failure',
                reason: 'version_conflict',
                surface: 'account_profile',
                req,
                meta: { optimisticConcurrency: true },
            });
            return next(conflict);
        }
        return next(new AppError('User not found', 404));
    }

    if (previousAvatarStorageKey
        && previousAvatarStorageKey !== String(user.avatarMedia?.storageKey || '').trim()) {
        await deleteAvatarMedia({ storageKey: previousAvatarStorageKey }).catch(() => {});
    }

    await persistAuthSnapshot(user);
    await invalidateUserCache(req.authUid);
    await invalidateUserCacheByEmail(user.email);
    recordAuthSecurityEvent({
        event: 'account.profile.updated',
        outcome: 'success',
        reason: 'user_requested',
        surface: 'account_profile',
        req,
        meta: {
            fields: [...new Set([...Object.keys(updates), ...(clearPhone ? ['phone'] : [])])].sort(),
            optimisticConcurrency: expectedVersion !== undefined,
        },
    });

    res.json({
        ...toProfilePayload(user),
        addresses: user.addresses || [],
    });
});

const DASHBOARD_ORDER_PROJECTION = [
    '_id',
    'createdAt',
    'totalPrice',
    'presentmentTotalPrice',
    'presentmentCurrency',
    'currency',
    'orderStatus',
    'isPaid',
    'isDelivered',
    'paymentMethod',
    'paymentState',
    'paymentProvider',
    'paymentIntentId',
    'orderItems.title',
    'orderItems.image',
    'orderItems.quantity',
    'orderItems.price',
    'shippingAddress.city',
    'commandCenter.refunds',
    'refundSummary',
].join(' ');

const toDashboardOrderPreview = (order = {}) => ({
    _id: order._id,
    createdAt: order.createdAt,
    totalPrice: order.totalPrice,
    presentmentTotalPrice: order.presentmentTotalPrice,
    presentmentCurrency: order.presentmentCurrency,
    currency: order.currency,
    orderStatus: order.orderStatus,
    isPaid: order.isPaid,
    isDelivered: order.isDelivered,
    paymentMethod: order.paymentMethod,
    paymentState: order.paymentState,
    paymentProvider: order.paymentProvider,
    paymentIntentId: order.paymentIntentId,
    orderItems: Array.isArray(order.orderItems) ? order.orderItems.map((item = {}) => ({
        title: sanitizeProductTitle(item.title) || item.title,
        image: item.image,
        quantity: item.quantity,
        price: item.price,
    })) : [],
    shippingAddress: order.shippingAddress?.city ? { city: order.shippingAddress.city } : undefined,
    commandCenter: Array.isArray(order.commandCenter?.refunds) ? { refunds: order.commandCenter.refunds } : undefined,
    refundSummary: order.refundSummary,
});

// @desc    Get profile dashboard (stats + recent orders + listings count)
// @route   GET /api/users/dashboard
// @access  Private
const getProfileDashboard = asyncHandler(async (req, res, next) => {
    const email = req.user?.email;
    if (!email) return next(new AppError('Not authorized', 401));

    const user = await ensureUserLean({
        email,
        authUser: req.user,
        projection: '_id loyalty wishlist lifetimeSpent lifetimeSpentMinor',
    });
    if (!user) return next(new AppError('Unable to recover user profile', 500));

    const [orders, listingStats, cartSnapshot] = await Promise.all([
        Order.find({ user: user._id })
            .select(DASHBOARD_ORDER_PROJECTION)
            .sort({ createdAt: -1 })
            .limit(5)
            .lean(),
        Listing.aggregate([
            { $match: { seller: user._id } },
            { $group: { _id: '$status', count: { $sum: 1 }, totalViews: { $sum: '$views' } } }
        ]),
        getDedicatedCartSnapshot({
            userId: user._id,
            user,
        }),
    ]);

    const totalOrders = await Order.countDocuments({ user: user._id });
    // Gross lifetime spend maintained incrementally at order placement
    // (User.lifetimeSpentMinor); the legacy full-collection $sum aggregate this
    // replaces scanned every order on every dashboard view. The minor-unit
    // accumulator is authoritative; fall back to the legacy float major for
    // users not yet covered by the backfill.
    const totalSpent = Number.isFinite(user.lifetimeSpentMinor) && user.lifetimeSpentMinor > 0
        ? user.lifetimeSpentMinor / 100
        : Number(user.lifetimeSpent || 0);

    const listings = { active: 0, sold: 0, totalViews: 0 };
    listingStats.forEach((s) => {
        if (s._id === 'active') {
            listings.active = s.count;
            listings.totalViews += s.totalViews;
        }
        if (s._id === 'sold') {
            listings.sold = s.count;
        }
    });

    res.set('Cache-Control', 'private, no-store');
    res.set('Vary', 'Authorization, Cookie');
    recordAuthSecurityEvent({
        event: 'account.dashboard.viewed',
        outcome: 'success',
        reason: 'user_requested',
        surface: 'account_profile',
        req,
    });
    res.json({
        success: true,
        stats: {
            totalOrders,
            totalSpent,
            wishlistCount: Array.isArray(user?.wishlist) ? user.wishlist.length : 0,
            cartCount: Number(cartSnapshot?.summary?.totalQuantity || 0),
            listings,
            rewards: getRewardSnapshotFromUser(user),
        },
        recentOrders: orders.slice(0, 5).map(toDashboardOrderPreview)
    });
});

// @desc    Get loyalty rewards snapshot + activity
// @route   GET /api/users/rewards
// @access  Private
const getRewards = asyncHandler(async (req, res, next) => {
    const email = req.user?.email;
    if (!email) return next(new AppError('Not authorized', 401));

    const user = await ensureUserLean({
        email,
        authUser: req.user,
        projection: '_id',
    });
    if (!user) return next(new AppError('Unable to recover user profile', 500));

    const rewards = await getUserRewards({ userId: user._id, limit: 30 });
    res.json({ success: true, rewards });
});

// @desc    List saved addresses
// @route   GET /api/users/addresses
// @access  Private
const getAddresses = asyncHandler(async (req, res, next) => {
    const user = await ensureUserLean({
        email: req.user.email,
        authUser: req.user,
        projection: 'addresses __v',
    });
    if (!user) return next(new AppError('Unable to recover user profile', 500));

    res.set('Cache-Control', 'private, no-store');
    res.json({
        success: true,
        addresses: user.addresses || [],
        version: Number(user.__v || 0),
        maxAddresses: MAX_SAVED_ADDRESSES,
    });
});

// @desc    Add address
// @route   POST /api/users/addresses
// @access  Private
const addAddress = asyncHandler(async (req, res, next) => {
    const { type, name, phone, address, city, state, pincode, isDefault } = req.body;

    const user = await ensureUserDocument({
        email: req.user.email,
        authUser: req.user,
    });
    if (!user) return next(new AppError('Unable to recover user profile', 500));

    if (user.addresses.length >= MAX_SAVED_ADDRESSES) {
        const limitError = new AppError(`You can save up to ${MAX_SAVED_ADDRESSES} addresses`, 409);
        limitError.code = 'ACCOUNT_ADDRESS_LIMIT_REACHED';
        return next(limitError);
    }

    const normalizedAddress = {
        type,
        name: normalizeAddressText(name),
        phone: normalizePhone(phone).replace(/\D/g, ''),
        address: normalizeAddressText(address),
        city: normalizeAddressText(city),
        state: normalizeAddressText(state),
        pincode: normalizeAddressText(pincode),
    };
    const duplicate = user.addresses.some((candidate) => (
        buildAddressFingerprint(candidate) === buildAddressFingerprint(normalizedAddress)
    ));
    if (duplicate) {
        const duplicateError = new AppError('This address is already saved', 409);
        duplicateError.code = 'ACCOUNT_ADDRESS_DUPLICATE';
        return next(duplicateError);
    }

    if (isDefault) {
        user.addresses.forEach((a) => { a.isDefault = false; });
    }

    const makeDefault = user.addresses.length === 0 ? true : Boolean(isDefault);

    user.addresses.push({ ...normalizedAddress, isDefault: makeDefault });

    await user.save();
    await persistAuthSnapshot(user);
    await invalidateUserCache(req.authUid);
    await invalidateUserCacheByEmail(user.email);
    recordAuthSecurityEvent({
        event: 'account.address.added',
        outcome: 'success',
        reason: 'user_requested',
        surface: 'data',
        req,
        meta: { defaultShipping: makeDefault },
    });
    res.status(201).json({
        success: true,
        addresses: user.addresses,
        version: Number(user.__v || 0),
        maxAddresses: MAX_SAVED_ADDRESSES,
    });
});



// @desc    Update address
// @route   PUT /api/users/addresses/:addressId
// @access  Private
const updateAddress = asyncHandler(async (req, res, next) => {
    const user = await ensureUserDocument({
        email: req.user.email,
        authUser: req.user,
    });
    if (!user) return next(new AppError('Unable to recover user profile', 500));

    const addr = user.addresses.id(req.params.addressId);
    if (!addr) return next(new AppError('Address not found', 404));

    const incoming = req.body; // Fully validated by Zod

    if (Object.keys(incoming).length === 0) {
        return next(new AppError('No address fields to update', 400));
    }

    const { isDefault, ...fields } = incoming;
    const fieldsToUpdate = {
        ...fields,
        name: normalizeAddressText(fields.name),
        phone: normalizePhone(fields.phone).replace(/\D/g, ''),
        address: normalizeAddressText(fields.address),
        city: normalizeAddressText(fields.city),
        state: normalizeAddressText(fields.state),
        pincode: normalizeAddressText(fields.pincode),
    };
    const duplicate = user.addresses.some((candidate) => (
        String(candidate._id) !== String(addr._id)
        && buildAddressFingerprint(candidate) === buildAddressFingerprint(fieldsToUpdate)
    ));
    if (duplicate) {
        const duplicateError = new AppError('This address is already saved', 409);
        duplicateError.code = 'ACCOUNT_ADDRESS_DUPLICATE';
        return next(duplicateError);
    }

    if (isDefault === true) {
        user.addresses.forEach((a) => { a.isDefault = false; });
        addr.isDefault = true;
    } else if (isDefault === false && addr.isDefault) {
        // If unsetting default, make another one default if it exists
        if (user.addresses.length > 1) {
            const anotherAddr = user.addresses.find(a => String(a._id) !== String(addr._id));
            if (anotherAddr) anotherAddr.isDefault = true;
        }
        addr.isDefault = false;
    }

    Object.assign(addr, fieldsToUpdate);
    await user.save();
    await persistAuthSnapshot(user);
    await invalidateUserCache(req.authUid);
    await invalidateUserCacheByEmail(user.email);
    recordAuthSecurityEvent({
        event: 'account.address.updated',
        outcome: 'success',
        reason: 'user_requested',
        surface: 'data',
        req,
        meta: { defaultShipping: Boolean(addr.isDefault) },
    });
    res.json({
        success: true,
        addresses: user.addresses,
        version: Number(user.__v || 0),
        maxAddresses: MAX_SAVED_ADDRESSES,
    });
});

// @desc    Delete address
// @route   DELETE /api/users/addresses/:addressId
// @access  Private
const deleteAddress = asyncHandler(async (req, res, next) => {
    const user = await ensureUserDocument({
        email: req.user.email,
        authUser: req.user,
    });
    if (!user) return next(new AppError('Unable to recover user profile', 500));

    const addr = user.addresses.id(req.params.addressId);
    if (!addr) return next(new AppError('Address not found', 404));

    const wasDefault = addr.isDefault;
    user.addresses.pull(req.params.addressId);

    if (wasDefault && user.addresses.length > 0) {
        user.addresses[0].isDefault = true;
    }

    await user.save();
    await persistAuthSnapshot(user);
    await invalidateUserCache(req.authUid);
    await invalidateUserCacheByEmail(user.email);
    recordAuthSecurityEvent({
        event: 'account.address.deleted',
        outcome: 'success',
        reason: 'user_requested',
        surface: 'data',
        req,
        meta: {
            reassignedDefaultShipping: Boolean(wasDefault && user.addresses.length > 0),
        },
    });
    res.json({
        success: true,
        addresses: user.addresses,
        version: Number(user.__v || 0),
        maxAddresses: MAX_SAVED_ADDRESSES,
        historicalOrderAddressesUnaffected: true,
    });
});

// @desc    Get wishlist snapshot
// @route   GET /api/users/wishlist
// @access  Private
const getWishlist = asyncHandler(async (req, res, next) => {
    const safeEmail = requireAuthorizedEmail(req, next);
    if (!safeEmail) return;

    let user = await ensureUserDocument({
        email: safeEmail,
        authUser: req.user,
    });
    if (!user) {
        return next(new AppError('Unable to recover user profile', 500));
    }

    user = await ensureHydratedUserWishlistDocument(user);
    return res.json(await buildWishlistResponse(user, req.market));
});

// @desc    Sync wishlist snapshot (legacy full replacement)
// @route   PUT /api/users/wishlist
// @access  Private
const syncWishlist = asyncHandler(async (req, res, next) => {
    const { wishlistItems } = req.body;
    const expectedRevision = parseExpectedRevision(req.body?.expectedRevision);

    if (!Array.isArray(wishlistItems)) {
        return next(new AppError('wishlistItems must be an array', 400));
    }
    if (Number.isNaN(expectedRevision)) {
        return next(new AppError('expectedRevision must be a non-negative number', 400));
    }

    const safeEmail = requireAuthorizedEmail(req, next);
    if (!safeEmail) return;

    let user = await ensureUserDocument({
        email: safeEmail,
        authUser: req.user,
    });
    if (!user) {
        return next(new AppError('Unable to recover user profile', 500));
    }

    user = await ensureHydratedUserWishlistDocument(user);

    if (expectedRevision !== null && Number(user.wishlistRevision || 0) !== expectedRevision) {
        return sendWishlistConflict(res, user, req.market);
    }

    const { user: persistedUser, conflict } = await persistWishlistMutation(user, wishlistItems);
    if (conflict) {
        return sendWishlistConflict(res, persistedUser || user, req.market);
    }
    return res.json(await buildWishlistResponse(persistedUser, req.market));
});

// @desc    Add wishlist item
// @route   POST /api/users/wishlist/items
// @access  Private
const addWishlistItem = asyncHandler(async (req, res, next) => {
    const productId = Number(req.body?.productId);
    const expectedRevision = parseExpectedRevision(req.body?.expectedRevision);

    if (!Number.isFinite(productId) || productId <= 0) {
        return next(new AppError('productId must be a valid product identifier', 400));
    }
    if (Number.isNaN(expectedRevision)) {
        return next(new AppError('expectedRevision must be a non-negative number', 400));
    }

    const safeEmail = requireAuthorizedEmail(req, next);
    if (!safeEmail) return;

    let user = await ensureUserDocument({
        email: safeEmail,
        authUser: req.user,
    });
    if (!user) {
        return next(new AppError('Unable to recover user profile', 500));
    }

    user = await ensureHydratedUserWishlistDocument(user);

    if (expectedRevision !== null && Number(user.wishlistRevision || 0) !== expectedRevision) {
        return sendWishlistConflict(res, user, req.market);
    }

    const liveProduct = await loadLiveProductById(productId);
    if (!liveProduct) {
        return next(new AppError('Product not found', 404));
    }

    const nextWishlist = Array.isArray(user.wishlist)
        ? user.wishlist.map((item) => normalizeWishlistItemPayload(item))
        : [];
    const existingIndex = nextWishlist.findIndex((item) => Number(item.id) === productId);

    if (existingIndex >= 0) {
        const existingAddedAt = nextWishlist[existingIndex]?.addedAt || new Date();
        nextWishlist[existingIndex] = buildWishlistLineFromProduct(liveProduct, existingAddedAt);
    } else {
        nextWishlist.push(buildWishlistLineFromProduct(liveProduct));
    }

    const { user: persistedUser, hydratedWishlist, conflict } = await persistWishlistMutation(user, nextWishlist);
    if (conflict) {
        return sendWishlistConflict(res, persistedUser || user, req.market);
    }
    const changedItem = hydratedWishlist.find((item) => Number(item.id) === productId) || null;

    return res.status(existingIndex >= 0 ? 200 : 201).json({
        item: changedItem,
        revision: Number(persistedUser.wishlistRevision || 0),
        syncedAt: persistedUser.wishlistSyncedAt || null,
    });
});

// @desc    Remove wishlist item
// @route   DELETE /api/users/wishlist/items/:productId
// @access  Private
const removeWishlistItem = asyncHandler(async (req, res, next) => {
    const productId = Number(req.params.productId);
    const expectedRevision = parseDeleteExpectedRevision(req);

    if (!Number.isFinite(productId) || productId <= 0) {
        return next(new AppError('productId must be a valid product identifier', 400));
    }
    if (Number.isNaN(expectedRevision)) {
        return next(new AppError('expectedRevision must be a non-negative number', 400));
    }

    const safeEmail = requireAuthorizedEmail(req, next);
    if (!safeEmail) return;

    let user = await ensureUserDocument({
        email: safeEmail,
        authUser: req.user,
    });
    if (!user) {
        return next(new AppError('Unable to recover user profile', 500));
    }

    user = await ensureHydratedUserWishlistDocument(user);

    if (expectedRevision !== null && Number(user.wishlistRevision || 0) !== expectedRevision) {
        return sendWishlistConflict(res, user, req.market);
    }

    const currentWishlist = Array.isArray(user.wishlist)
        ? user.wishlist.map((item) => normalizeWishlistItemPayload(item))
        : [];
    const nextWishlist = currentWishlist.filter((item) => Number(item.id) !== productId);

    if (nextWishlist.length === currentWishlist.length) {
        return res.json({
            revision: Number(user.wishlistRevision || 0),
            syncedAt: user.wishlistSyncedAt || null,
        });
    }

    const { user: persistedUser, conflict } = await persistWishlistMutation(user, nextWishlist);
    if (conflict) {
        return sendWishlistConflict(res, persistedUser || user, req.market);
    }
    return res.json({
        revision: Number(persistedUser.wishlistRevision || 0),
        syncedAt: persistedUser.wishlistSyncedAt || null,
    });
});

// @desc    Merge guest wishlist into user wishlist
// @route   POST /api/users/wishlist/merge
// @access  Private
const mergeWishlist = asyncHandler(async (req, res, next) => {
    const incomingItems = req.body?.items;
    const expectedRevision = parseExpectedRevision(req.body?.expectedRevision);

    if (!Array.isArray(incomingItems)) {
        return next(new AppError('items must be an array', 400));
    }
    if (Number.isNaN(expectedRevision)) {
        return next(new AppError('expectedRevision must be a non-negative number', 400));
    }

    const safeEmail = requireAuthorizedEmail(req, next);
    if (!safeEmail) return;

    let user = await ensureUserDocument({
        email: safeEmail,
        authUser: req.user,
    });
    if (!user) {
        return next(new AppError('Unable to recover user profile', 500));
    }

    user = await ensureHydratedUserWishlistDocument(user);

    if (expectedRevision !== null && Number(user.wishlistRevision || 0) !== expectedRevision) {
        return sendWishlistConflict(res, user, req.market);
    }

    const mergedWishlist = mergeWishlistItems(user.wishlist || [], incomingItems);
    const { user: persistedUser, conflict } = await persistWishlistMutation(user, mergedWishlist);
    if (conflict) {
        return sendWishlistConflict(res, persistedUser || user, req.market);
    }
    return res.json(await buildWishlistResponse(persistedUser, req.market));
});

// @desc    Activate seller mode for current user
// @route   POST /api/users/seller/activate
// @access  Private
const activateSellerAccount = asyncHandler(async (req, res, next) => {
    const safeEmail = normalizeEmail(req.user?.email);
    if (!safeEmail) {
        return next(new AppError('Not authorized', 401));
    }

    const acceptTerms = req.body?.acceptTerms;
    if (acceptTerms !== true) {
        return next(new AppError('Seller terms must be accepted to activate seller mode', 400));
    }

    const user = await ensureUserDocument({
        email: safeEmail,
        authUser: req.user,
    });

    if (!user) {
        return next(new AppError('Unable to recover user profile', 500));
    }

    if (!user.isVerified) {
        return next(new AppError('Account verification required before seller activation', 403));
    }

    const normalizedPhone = normalizePhone(user.phone || '');
    if (!PHONE_REGEX.test(normalizedPhone)) {
        return next(new AppError('Valid phone number required before seller activation', 400));
    }

    if (user.dob) {
        const dobTime = new Date(user.dob).getTime();
        if (!Number.isNaN(dobTime)) {
            const ageYears = (Date.now() - dobTime) / (365.2425 * 24 * 60 * 60 * 1000);
            if (ageYears < 18) {
                return next(new AppError('Seller accounts require you to be at least 18 years old', 403));
            }
        }
    }

    if (!user.isSeller) {
        user.isSeller = true;
        user.sellerActivatedAt = new Date();
        await user.save();
    }

    await persistAuthSnapshot(user);
    await invalidateUserCache(req.authUid);
    await invalidateUserCacheByEmail(user.email);

    return res.json({
        success: true,
        message: 'Seller mode activated',
        user: {
            _id: user._id,
            name: user.name,
            email: user.email,
            phone: decryptValue(user.phone),
            isAdmin: Boolean(user.isAdmin),
            adminRoles: Array.isArray(user.adminRoles) ? user.adminRoles : [],
            isVerified: Boolean(user.isVerified),
            isSeller: Boolean(user.isSeller),
            sellerActivatedAt: user.sellerActivatedAt || null,
            loyalty: getRewardSnapshotFromUser(user),
            createdAt: user.createdAt,
        },
    });
});

// @desc    Deactivate seller mode for current user
// @route   POST /api/users/seller/deactivate
// @access  Private
const deactivateSellerAccount = asyncHandler(async (req, res, next) => {
    const safeEmail = normalizeEmail(req.user?.email);
    if (!safeEmail) {
        return next(new AppError('Not authorized', 401));
    }

    const confirmDeactivation = req.body?.confirmDeactivation;
    if (confirmDeactivation !== true) {
        return next(new AppError('confirmDeactivation must be true to continue', 400));
    }

    const user = await ensureUserDocument({
        email: safeEmail,
        authUser: req.user,
    });

    if (!user) {
        return next(new AppError('Unable to recover user profile', 500));
    }

    if (!user.isSeller) {
        return res.json({
            success: true,
            message: 'Seller mode is already inactive',
            user: {
                _id: user._id,
                name: user.name,
                email: user.email,
                phone: decryptValue(user.phone),
                isAdmin: Boolean(user.isAdmin),
                adminRoles: Array.isArray(user.adminRoles) ? user.adminRoles : [],
                isVerified: Boolean(user.isVerified),
                isSeller: false,
                sellerActivatedAt: null,
                loyalty: getRewardSnapshotFromUser(user),
                createdAt: user.createdAt,
            },
        });
    }

    const activeListingCount = await Listing.countDocuments({
        seller: user._id,
        status: 'active',
    });

    if (activeListingCount > 0) {
        return next(new AppError(
            'Cannot deactivate seller mode while active listings exist. Mark them sold or delete them first.',
            409
        ));
    }

    user.isSeller = false;
    user.sellerActivatedAt = null;
    await user.save();

    await persistAuthSnapshot(user);
    await invalidateUserCache(req.authUid);
    await invalidateUserCacheByEmail(user.email);

    return res.json({
        success: true,
        message: 'Seller mode deactivated',
        user: {
            _id: user._id,
            name: user.name,
            email: user.email,
            phone: decryptValue(user.phone),
            isAdmin: Boolean(user.isAdmin),
            adminRoles: Array.isArray(user.adminRoles) ? user.adminRoles : [],
            isVerified: Boolean(user.isVerified),
            isSeller: false,
            sellerActivatedAt: null,
            loyalty: getRewardSnapshotFromUser(user),
            createdAt: user.createdAt,
        },
    });
});

module.exports = {
    loginUser,
    getUserProfile,
    getWishlist,
    syncWishlist,
    addWishlistItem,
    removeWishlistItem,
    mergeWishlist,
    updateUserProfile,
    getProfileDashboard,
    getRewards,
    getAddresses,
    addAddress,
    updateAddress,
    deleteAddress,
    activateSellerAccount,
    deactivateSellerAccount,
};
