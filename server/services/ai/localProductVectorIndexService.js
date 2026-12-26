const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const Product = require('../../models/Product');
const logger = require('../../utils/logger');
const { embedText, getGatewayConfig, getModelGatewayHealth } = require('./modelGatewayService');
const { sanitizeProductTitleFields } = require('../catalog/normalizer');

const INDEX_DIRECTORY = path.resolve(__dirname, '../../.assistant');
const INDEX_FILE = path.join(INDEX_DIRECTORY, 'product-vector-index.json');
const INDEX_VERSION = 1;
const MAX_BACKFILL_BATCH = 100;
const DEFAULT_QUERY_EMBED_CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_QUERY_EMBED_CACHE_ENTRIES = Number(process.env.ASSISTANT_QUERY_EMBED_CACHE_MAX || 500);
const queryEmbeddingCache = new Map();

let indexCache = null;
let loadPromise = null;
let writePromise = Promise.resolve();
let rebuildPromise = null;
const scheduledRefreshes = new Set();

const safeString = (value, fallback = '') => String(value === undefined || value === null ? fallback : value).trim();
const uniq = (values = []) => [...new Set((Array.isArray(values) ? values : []).map((entry) => safeString(entry)).filter(Boolean))];
const toPositiveNumber = (value, fallback) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};
const getQueryEmbeddingCacheTtlMs = () => toPositiveNumber(process.env.ASSISTANT_QUERY_EMBED_CACHE_TTL_MS, DEFAULT_QUERY_EMBED_CACHE_TTL_MS);

const ensureDirectory = async () => {
    await fs.promises.mkdir(INDEX_DIRECTORY, { recursive: true });
};

const createEmptyIndex = () => ({
    version: INDEX_VERSION,
    embeddingModel: getGatewayConfig().embedModel,
    updatedAt: new Date().toISOString(),
    entries: {},
});

const normalizeSpecification = (spec = {}) => {
    const key = safeString(spec?.key || '');
    const value = safeString(spec?.value || '');
    if (!key || !value) return '';
    return `${key}: ${value}`;
};

const buildProductIndexText = (rawProduct = {}) => {
    const product = sanitizeProductTitleFields(rawProduct);
    const blocks = [
        safeString(product?.title || product?.displayTitle || ''),
        safeString(product?.brand || ''),
        safeString(product?.category || ''),
        safeString(product?.subCategory || ''),
        safeString(product?.description || ''),
        ...(Array.isArray(product?.highlights) ? product.highlights.map((entry) => safeString(entry)) : []),
        ...(Array.isArray(product?.specifications) ? product.specifications.map((entry) => normalizeSpecification(entry)) : []),
    ].filter(Boolean);

    return blocks.join('\n');
};

const computeProductHash = (product = {}) => crypto
    .createHash('sha256')
    .update(JSON.stringify({
        id: safeString(product?.id || ''),
        updatedAt: product?.updatedAt ? new Date(product.updatedAt).toISOString() : '',
        isPublished: Boolean(product?.isPublished),
        price: Number(product?.price || 0),
        originalPrice: Number(product?.originalPrice || 0),
        discountPercentage: Number(product?.discountPercentage || 0),
        stock: Number(product?.stock || 0),
        rating: Number(product?.rating || 0),
        ratingCount: Number(product?.ratingCount || 0),
        image: safeString(product?.image || ''),
        text: buildProductIndexText(product),
    }))
    .digest('hex');

const readIndexFromDisk = async () => {
    await ensureDirectory();
    try {
        const raw = await fs.promises.readFile(INDEX_FILE, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return {
                ...createEmptyIndex(),
                ...parsed,
                entries: parsed.entries && typeof parsed.entries === 'object' ? parsed.entries : {},
            };
        }
    } catch (error) {
        if (error.code !== 'ENOENT') {
            logger.warn('assistant.vector_index.read_failed', { error: error.message });
        }
    }
    return createEmptyIndex();
};

const persistIndex = async (index = createEmptyIndex()) => {
    const payload = JSON.stringify({
        ...index,
        updatedAt: new Date().toISOString(),
        embeddingModel: getGatewayConfig().embedModel,
    });

    writePromise = writePromise
        .catch(() => undefined)
        .then(async () => {
            await ensureDirectory();
            await fs.promises.writeFile(INDEX_FILE, payload, 'utf8');
        });

    await writePromise;
};

const ensureIndex = async () => {
    if (indexCache) return indexCache;
    if (!loadPromise) {
        loadPromise = readIndexFromDisk()
            .then((index) => {
                indexCache = index;
                return indexCache;
            })
            .finally(() => {
                loadPromise = null;
            });
    }
    return loadPromise;
};

const productProjection = {
    id: 1,
    _id: 1,
    title: 1,
    displayTitle: 1,
    brand: 1,
    category: 1,
    subCategory: 1,
    description: 1,
    highlights: 1,
    specifications: 1,
    price: 1,
    originalPrice: 1,
    discountPercentage: 1,
    image: 1,
    stock: 1,
    rating: 1,
    ratingCount: 1,
    deliveryTime: 1,
    warranty: 1,
    isPublished: 1,
    updatedAt: 1,
};

const toProductSummary = (rawProduct = {}) => {
    const product = sanitizeProductTitleFields(rawProduct);
    return {
        id: Number(product?.id || 0),
        mongoId: safeString(product?._id || ''),
        title: safeString(product?.displayTitle || product?.title || ''),
        displayTitle: safeString(product?.displayTitle || ''),
        brand: safeString(product?.brand || ''),
        category: safeString(product?.category || ''),
        subCategory: safeString(product?.subCategory || ''),
        description: safeString(product?.description || ''),
        highlights: (Array.isArray(product?.highlights) ? product.highlights : [])
            .map((entry) => safeString(entry))
            .filter(Boolean),
        specifications: (Array.isArray(product?.specifications) ? product.specifications : [])
            .map((entry) => ({
                key: safeString(entry?.key || ''),
                value: safeString(entry?.value || ''),
            }))
            .filter((entry) => entry.key || entry.value),
        price: Number(product?.price || 0),
        originalPrice: Number(product?.originalPrice || product?.price || 0),
        discountPercentage: Number(product?.discountPercentage || 0),
        image: safeString(product?.image || ''),
        stock: Math.max(0, Number(product?.stock || 0)),
        rating: Number(product?.rating || 0),
        ratingCount: Math.max(0, Number(product?.ratingCount || 0)),
        deliveryTime: safeString(product?.deliveryTime || ''),
        warranty: safeString(product?.warranty || ''),
    };
};

const normalizeSortBy = (value = '') => {
    const normalized = safeString(value).toLowerCase();
    if (['price_asc', 'price_desc', 'rating_desc', 'relevance'].includes(normalized)) {
        return normalized;
    }
    return '';
};

const MAX_REQUIRED_TERM_CHARS = 40;
const normalizeRetrievalFilters = (filters = {}) => {
    const normalized = {
        category: safeString(filters?.category || '').slice(0, 60),
        brand: safeString(filters?.brand || '').slice(0, 60),
        minPrice: toPositiveNumber(filters?.minPrice, 0),
        maxPrice: toPositiveNumber(filters?.maxPrice, 0),
        minRating: 0,
        inStock: null,
        sortBy: normalizeSortBy(filters?.sortBy || ''),
        requiredTerms: uniq((Array.isArray(filters?.requiredTerms) ? filters.requiredTerms : [])
            .map((entry) => safeString(entry).toLowerCase().slice(0, MAX_REQUIRED_TERM_CHARS))
            .filter(Boolean)).slice(0, 6),
        ...(filters?.excludeTitlePattern instanceof RegExp ? { excludeTitlePattern: filters.excludeTitlePattern } : {}),
    };

    const rawRating = Number(filters?.minRating || 0);
    if (Number.isFinite(rawRating) && rawRating > 0) {
        normalized.minRating = Math.min(5, Math.max(0, rawRating));
    }

    if (typeof filters?.inStock === 'boolean') {
        normalized.inStock = filters.inStock;
    }

    if (normalized.maxPrice > 0 && normalized.minPrice > normalized.maxPrice) {
        [normalized.minPrice, normalized.maxPrice] = [normalized.maxPrice, normalized.minPrice];
    }

    return normalized;
};

const hasActiveRetrievalFilters = (filters = {}) => {
    const normalized = normalizeRetrievalFilters(filters);
    return Boolean(
        normalized.category
        || normalized.brand
        || normalized.minPrice > 0
        || normalized.maxPrice > 0
        || normalized.minRating > 0
        || normalized.inStock !== null
        || normalized.sortBy
        || normalized.requiredTerms.length > 0
        || normalized.excludeTitlePattern instanceof RegExp
    );
};

const tokenize = (value = '') => safeString(value)
    .toLowerCase()
    .replace(/([a-z])([0-9])/gi, '$1 $2')
    .replace(/([0-9])([a-z])/gi, '$1 $2')
    .split(/[^a-z0-9]+/i)
    .map((entry) => safeString(entry))
    .filter(Boolean);

const LEXICAL_QUERY_STOPWORDS = new Set([
    'a', 'an', 'and', 'can', 'could', 'find', 'for', 'give', 'i', 'in', 'is',
    'me', 'my', 'of', 'on', 'please', 'recommend', 'show', 'suggest', 'the',
    'to', 'under', 'up', 'want', 'with', 'you',
]);

const tokenizeLexicalQuery = (value = '') => tokenize(value)
    .filter((token) => !LEXICAL_QUERY_STOPWORDS.has(token))
    .filter((token) => token.length > 1 || /^\d+$/.test(token));

const buildSearchableText = (rawProduct = {}) => {
    const product = sanitizeProductTitleFields(rawProduct);
    return [
        product?.title,
        product?.displayTitle,
        product?.brand,
        product?.category,
        product?.subCategory,
        product?.description,
        ...(Array.isArray(product?.highlights) ? product.highlights : []),
        ...(Array.isArray(product?.specifications) ? product.specifications.map((entry) => `${entry?.key || ''} ${entry?.value || ''}`) : []),
    ].map((entry) => safeString(entry).toLowerCase()).join(' ');
};

const matchesFilterText = (needle = '', haystack = '') => {
    const normalizedNeedle = safeString(needle).toLowerCase();
    const normalizedHaystack = safeString(haystack).toLowerCase();
    if (!normalizedNeedle) return true;
    if (!normalizedHaystack) return false;
    return normalizedHaystack === normalizedNeedle || normalizedHaystack.includes(normalizedNeedle);
};

const matchesProductFilters = (product = {}, filters = {}) => {
    const normalized = normalizeRetrievalFilters(filters);
    const price = Number(product?.price || 0);
    const stock = Math.max(0, Number(product?.stock || 0));
    const rating = Number(product?.rating || 0);
    const searchable = buildSearchableText(product);

    if (normalized.excludeTitlePattern instanceof RegExp) {
        const titleText = `${safeString(product?.title)} ${safeString(product?.displayTitle)}`;
        if (normalized.excludeTitlePattern.test(titleText)) {
            return false;
        }
    }
    if (normalized.category && !matchesFilterText(normalized.category, product?.category)) {
        return false;
    }
    if (normalized.brand && !matchesFilterText(normalized.brand, product?.brand)) {
        return false;
    }
    if (normalized.minPrice > 0 && (!Number.isFinite(price) || price < normalized.minPrice)) {
        return false;
    }
    if (normalized.maxPrice > 0 && (!Number.isFinite(price) || price > normalized.maxPrice)) {
        return false;
    }
    if (normalized.minRating > 0 && rating < normalized.minRating) {
        return false;
    }
    if (normalized.inStock === true && stock <= 0) {
        return false;
    }
    if (normalized.inStock === false && stock > 0) {
        return false;
    }
    if (normalized.requiredTerms.length > 0) {
        const missingTerm = normalized.requiredTerms.find((term) => {
            if (searchable.includes(term)) return false;
            const termTokens = tokenize(term);
            return termTokens.some((token) => !searchable.includes(token));
        });
        if (missingTerm) {
            return false;
        }
    }
    return true;
};

const buildProductPreferenceBoost = (product = {}, filters = {}) => {
    const normalized = normalizeRetrievalFilters(filters);
    const price = Math.max(0, Number(product?.price || 0));
    const stock = Math.max(0, Number(product?.stock || 0));
    const rating = Math.max(0, Number(product?.rating || 0));
    let boost = 0;

    if (normalized.inStock === true && stock > 0) {
        boost += 0.08;
    }
    if (normalized.sortBy === 'rating_desc') {
        boost += Math.min(0.18, (rating / 5) * 0.18);
    }
    if (normalized.sortBy === 'price_asc') {
        if (normalized.maxPrice > 0 && price > 0) {
            boost += Math.max(0, 0.16 * (1 - Math.min(price / normalized.maxPrice, 1)));
        } else if (price > 0) {
            boost += Math.max(0, 0.12 - Math.min(0.12, price / 100000));
        }
    }
    if (normalized.sortBy === 'price_desc' && price > 0) {
        boost += Math.min(0.12, price / 100000);
    }
    return boost;
};

const sortRetrievedResults = (results = [], filters = {}) => {
    const normalized = normalizeRetrievalFilters(filters);
    const cloned = [...(Array.isArray(results) ? results : [])];

    if (normalized.sortBy === 'rating_desc') {
        return cloned.sort((left, right) => (
            Number(right?.product?.rating || 0) - Number(left?.product?.rating || 0)
            || Number(right?.product?.ratingCount || 0) - Number(left?.product?.ratingCount || 0)
            || Number(right?.score || 0) - Number(left?.score || 0)
        ));
    }

    if (normalized.sortBy === 'price_asc') {
        return cloned.sort((left, right) => (
            Number(left?.product?.price || Number.MAX_SAFE_INTEGER) - Number(right?.product?.price || Number.MAX_SAFE_INTEGER)
            || Number(right?.score || 0) - Number(left?.score || 0)
        ));
    }

    if (normalized.sortBy === 'price_desc') {
        return cloned.sort((left, right) => (
            Number(right?.product?.price || 0) - Number(left?.product?.price || 0)
            || Number(right?.score || 0) - Number(left?.score || 0)
        ));
    }

    return cloned.sort((left, right) => Number(right?.score || 0) - Number(left?.score || 0));
};

const escapeRegExp = (value = '') => safeString(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const buildFlexibleTermRegex = (value = '') => {
    const tokens = tokenize(value).slice(0, 6);
    const pattern = tokens.length > 0
        ? tokens.map((token) => escapeRegExp(token.slice(0, 24))).join('[^a-z0-9]{0,12}')
        : '(?!)';
    return new RegExp(pattern, 'i');
};
const buildLexicalTokenRegex = (token = '') => {
    const escaped = escapeRegExp(token);
    if (!escaped) return /(?!)!/;
    return /^\d+$/.test(token)
        ? new RegExp(`(?:^|[^0-9])${escaped}(?=$|[^0-9])`, 'i')
        : new RegExp(`(?:^|[^a-z])${escaped}(?=$|[^a-z])`, 'i');
};
const buildMongoLexicalFieldClauses = (regex) => ([
    { title: regex },
    { displayTitle: regex },
    { brand: regex },
    { category: regex },
    { subCategory: regex },
    { description: regex },
    { highlights: regex },
    { 'specifications.key': regex },
    { 'specifications.value': regex },
]);

const buildMongoFilterQuery = (filters = {}) => {
    const normalized = normalizeRetrievalFilters(filters);
    const andClauses = [{ isPublished: true }];

    if (normalized.category) {
        andClauses.push({ category: new RegExp(normalized.category.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') });
    }
    if (normalized.brand) {
        andClauses.push({ brand: new RegExp(normalized.brand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') });
    }
    if (normalized.minPrice > 0 || normalized.maxPrice > 0) {
        const priceClause = {};
        if (normalized.minPrice > 0) priceClause.$gte = normalized.minPrice;
        if (normalized.maxPrice > 0) priceClause.$lte = normalized.maxPrice;
        andClauses.push({ price: priceClause });
    }
    if (normalized.minRating > 0) {
        andClauses.push({ rating: { $gte: normalized.minRating } });
    }
    if (normalized.inStock === true) {
        andClauses.push({ stock: { $gt: 0 } });
    }
    if (normalized.inStock === false) {
        andClauses.push({ stock: { $lte: 0 } });
    }
    normalized.requiredTerms.forEach((term) => {
        const regex = buildFlexibleTermRegex(term);
        andClauses.push({
            $or: buildMongoLexicalFieldClauses(regex),
        });
    });
    if (normalized.excludeTitlePattern instanceof RegExp) {
        andClauses.push({
            $and: [
                { title: { $not: normalized.excludeTitlePattern } },
                { displayTitle: { $not: normalized.excludeTitlePattern } },
            ],
        });
    }

    return andClauses.length === 1 ? andClauses[0] : { $and: andClauses };
};

const cosineSimilarity = (left = [], right = []) => {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length === 0 || right.length === 0 || left.length !== right.length) {
        return 0;
    }

    let dot = 0;
    let leftNorm = 0;
    let rightNorm = 0;
    for (let index = 0; index < left.length; index += 1) {
        const a = Number(left[index] || 0);
        const b = Number(right[index] || 0);
        dot += a * b;
        leftNorm += a * a;
        rightNorm += b * b;
    }

    if (leftNorm === 0 || rightNorm === 0) {
        return 0;
    }

    return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
};

const keywordScore = (query = '', rawProduct = {}) => {
    const product = sanitizeProductTitleFields(rawProduct);
    const haystackTokens = new Set(tokenize([
        product?.title,
        product?.displayTitle,
        product?.brand,
        product?.category,
        product?.subCategory,
        product?.description,
        ...(Array.isArray(product?.highlights) ? product.highlights : []),
        ...(Array.isArray(product?.specifications) ? product.specifications.map((entry) => `${entry?.key || ''} ${entry?.value || ''}`) : []),
    ].join(' ')));

    const queryTokens = tokenizeLexicalQuery(query);
    if (queryTokens.length === 0) return 0;

    let score = 0;
    queryTokens.forEach((token) => {
        if (haystackTokens.has(token)) {
            score += 1;
        }
    });
    return score / queryTokens.length;
};

const exactMatchBoost = (query = '', rawProduct = {}) => {
    const product = sanitizeProductTitleFields(rawProduct);
    const normalizedQuery = safeString(query).toLowerCase();
    const title = safeString(product?.title || product?.displayTitle || '').toLowerCase();
    const brand = safeString(product?.brand || '').toLowerCase();
    const category = safeString(product?.category || '').toLowerCase();

    let boost = 0;
    if (title && normalizedQuery && title.includes(normalizedQuery)) {
        boost += 0.45;
    }
    if (brand && normalizedQuery.includes(brand)) {
        boost += 0.2;
    }
    if (category && normalizedQuery.includes(category.toLowerCase())) {
        boost += 0.15;
    }
    return boost;
};

const createQueryEmbeddingCacheKey = (query = '') => `${safeString(getGatewayConfig().embedModel)}::${safeString(query).toLowerCase()}`;

const getCachedQueryEmbedding = (query = '') => {
    const cacheKey = createQueryEmbeddingCacheKey(query);
    const cached = queryEmbeddingCache.get(cacheKey);
    if (!cached) return [];
    if (Number(cached.expiresAt || 0) <= Date.now()) {
        queryEmbeddingCache.delete(cacheKey);
        return [];
    }
    return Array.isArray(cached.embedding) ? cached.embedding : [];
};

const cacheQueryEmbedding = (query = '', embedding = []) => {
    if (!Array.isArray(embedding) || embedding.length === 0) return;
    const cacheKey = createQueryEmbeddingCacheKey(query);
    if (queryEmbeddingCache.has(cacheKey)) {
        queryEmbeddingCache.delete(cacheKey);
    }
    // LRU bound: evict oldest (+ any expired) before insert.
    while (queryEmbeddingCache.size >= Math.max(50, MAX_QUERY_EMBED_CACHE_ENTRIES)) {
        const oldestKey = queryEmbeddingCache.keys().next().value;
        if (oldestKey === undefined) break;
        queryEmbeddingCache.delete(oldestKey);
    }
    queryEmbeddingCache.set(cacheKey, {
        embedding,
        expiresAt: Date.now() + getQueryEmbeddingCacheTtlMs(),
    });
};

const shouldSkipQueryEmbedding = () => {
    const gatewayHealth = getModelGatewayHealth();
    const provider = safeString(gatewayHealth?.activeProvider || gatewayHealth?.provider || '').toLowerCase();
    const breakerState = safeString(gatewayHealth?.breaker?.state || '');
    const errorMessage = safeString(gatewayHealth?.error || '').toLowerCase();
    const embeddingCapability = gatewayHealth?.capabilities?.embeddings;
    if (
        provider === 'disabled'
        || embeddingCapability === false
        || safeString(embeddingCapability).toLowerCase() === 'disabled'
        || errorMessage.includes('model_gateway_disabled')
    ) return true;
    if (breakerState === 'open') return true;
    return errorMessage.includes('quota exceeded') || errorMessage.includes('embed_content');
};

const scheduleForcedIndexRebuild = () => {
    if (shouldSkipQueryEmbedding()) return null;
    if (rebuildPromise) return rebuildPromise;
    rebuildPromise = backfillProductVectorIndex({ force: true })
        .catch((error) => {
            logger.warn('assistant.vector_index.rebuild_failed', {
                error: error.message,
            });
        })
        .finally(() => {
            rebuildPromise = null;
        });
    return rebuildPromise;
};

const upsertProductVectorEntry = async (product = {}, { force = false } = {}) => {
    const safeProductId = Number(product?.id || 0);
    if (!Number.isInteger(safeProductId) || safeProductId <= 0) return null;

    const index = await ensureIndex();
    const entryKey = String(safeProductId);

    if (!product?.isPublished) {
        if (index.entries[entryKey]) {
            delete index.entries[entryKey];
            await persistIndex(index);
        }
        return null;
    }

    const text = buildProductIndexText(product);
    if (!text) return null;

    const hash = computeProductHash(product);
    const existingEntry = index.entries[entryKey];
    if (!force && existingEntry?.hash === hash && Array.isArray(existingEntry?.embedding) && existingEntry.embedding.length > 0) {
        return existingEntry;
    }

    const embedding = await embedText(text, { taskType: 'RETRIEVAL_DOCUMENT' });
    if (!Array.isArray(embedding) || embedding.length === 0) {
        throw new Error('assistant_vector_embedding_failed');
    }

    index.entries[entryKey] = {
        productId: safeProductId,
        mongoId: safeString(product?._id || ''),
        hash,
        indexedAt: new Date().toISOString(),
        embedding,
        summary: toProductSummary(product),
    };
    await persistIndex(index);
    return index.entries[entryKey];
};

const removeProductVectorEntryById = async (identifier) => {
    const normalizedIdentifier = safeString(identifier);
    if (!normalizedIdentifier) return false;

    const index = await ensureIndex();
    let removed = false;
    const numericId = Number(normalizedIdentifier);

    if (Number.isInteger(numericId) && numericId > 0 && index.entries[String(numericId)]) {
        delete index.entries[String(numericId)];
        removed = true;
    }

    Object.entries(index.entries || {}).forEach(([entryKey, entry]) => {
        const entryProductId = safeString(entry?.productId || '');
        const entryMongoId = safeString(entry?.mongoId || entry?.summary?.mongoId || '');
        if (entryKey === normalizedIdentifier || entryProductId === normalizedIdentifier || entryMongoId === normalizedIdentifier) {
            delete index.entries[entryKey];
            removed = true;
        }
    });

    if (removed) {
        await persistIndex(index);
    }
    return removed;
};

const fetchProductForSync = async (identifier) => {
    if (identifier === undefined || identifier === null || identifier === '') return null;

    if (mongoose.isValidObjectId(identifier)) {
        return Product.findById(identifier).select(productProjection).lean();
    }

    const numericId = Number(identifier);
    if (Number.isInteger(numericId) && numericId > 0) {
        return Product.findOne({ id: numericId }).select(productProjection).lean();
    }

    return null;
};

const refreshProductVectorEntryById = async (identifier) => {
    const product = await fetchProductForSync(identifier);
    if (!product) {
        await removeProductVectorEntryById(identifier);
        return null;
    }
    return upsertProductVectorEntry(product, { force: true });
};

const scheduleProductIndexRefreshById = (identifier) => {
    // Product writes must remain cheap and quiet when the model gateway is
    // explicitly disabled. Lexical retrieval reads canonical product fields
    // directly and does not require an embedding index refresh.
    if (shouldSkipQueryEmbedding()) return;
    const key = safeString(identifier);
    if (!key || scheduledRefreshes.has(key)) return;

    scheduledRefreshes.add(key);
    setTimeout(() => {
        refreshProductVectorEntryById(identifier)
            .catch((error) => {
                logger.warn('assistant.vector_index.incremental_sync_failed', {
                    identifier: key,
                    error: error.message,
                });
            })
            .finally(() => {
                scheduledRefreshes.delete(key);
            });
    }, 0);
};

const backfillProductVectorIndex = async ({ limit = 0, force = false } = {}) => {
    const safeLimit = Number.isInteger(Number(limit)) && Number(limit) > 0 ? Number(limit) : 0;
    const batchSize = Math.min(MAX_BACKFILL_BATCH, safeLimit || MAX_BACKFILL_BATCH);
    let processed = 0;
    let updated = 0;
    let skipped = 0;
    let removed = 0;
    let offset = 0;
    const seenPublishedIds = new Set();

    while (true) {
        const remaining = safeLimit > 0 ? Math.max(safeLimit - processed, 0) : batchSize;
        if (safeLimit > 0 && remaining <= 0) {
            break;
        }

        const products = await Product.find({ isPublished: true })
            .sort({ updatedAt: -1, createdAt: -1 })
            .skip(offset)
            .limit(Math.min(batchSize, remaining || batchSize))
            .select(productProjection)
            .lean();

        if (!products.length) {
            break;
        }

        for (const product of products) {
            processed += 1;
            seenPublishedIds.add(String(product.id));
            try {
                const previousHash = indexCache?.entries?.[String(product.id)]?.hash || '';
                const nextHash = computeProductHash(product);
                if (!force && previousHash === nextHash) {
                    skipped += 1;
                    continue;
                }
                await upsertProductVectorEntry(product, { force: true });
                updated += 1;
            } catch (error) {
                logger.warn('assistant.vector_index.backfill_entry_failed', {
                    productId: product.id,
                    error: error.message,
                });
            }
        }

        offset += products.length;
    }

    if (safeLimit === 0) {
        const index = await ensureIndex();
        Object.keys(index.entries || {}).forEach((entryKey) => {
            if (!seenPublishedIds.has(entryKey)) {
                delete index.entries[entryKey];
                removed += 1;
            }
        });
        if (removed > 0) {
            await persistIndex(index);
        }
    }

    return {
        processed,
        updated,
        skipped,
        removed,
        indexPath: INDEX_FILE,
    };
};

const hydrateLexicalCandidates = async (query = '', { limit = 10, filters = {} } = {}) => {
    const tokens = tokenizeLexicalQuery(query);
    const normalizedFilters = normalizeRetrievalFilters(filters);
    const hasFilters = hasActiveRetrievalFilters(normalizedFilters);
    if (tokens.length === 0 && !hasFilters) return [];

    const regexes = tokens.slice(0, 6).map(buildLexicalTokenRegex);
    const mongoQuery = buildMongoFilterQuery(normalizedFilters);
    const broadQuery = regexes.length > 0
        ? {
            ...mongoQuery,
            $or: regexes.flatMap((regex) => buildMongoLexicalFieldClauses(regex)),
        }
        : mongoQuery;
    const strictQuery = regexes.length > 1
        ? {
            $and: [
                ...(Array.isArray(mongoQuery.$and) ? mongoQuery.$and : [mongoQuery]),
                ...regexes.map((regex) => ({ $or: buildMongoLexicalFieldClauses(regex) })),
            ],
        }
        : null;
    const totalCandidateLimit = Math.min(72, Math.max(18, limit * 8));
    const strictCandidateLimit = strictQuery
        ? Math.min(32, Math.max(8, limit * 3))
        : 0;
    const broadCandidateLimit = Math.max(10, totalCandidateLimit - strictCandidateLimit);
    let laneFailureCount = 0;
    const loadCandidateLane = async (queryObject, laneLimit, lane) => {
        try {
            return await Product.find(queryObject)
                .sort({ rating: -1, ratingCount: -1, id: 1 })
                .limit(laneLimit)
                .maxTimeMS(2000)
                .select(productProjection)
                .lean();
        } catch (error) {
            laneFailureCount += 1;
            logger.warn('assistant.vector_index.lexical_lane_failed', {
                lane,
                query: safeString(query).slice(0, 120),
                error: safeString(error?.message || ''),
            });
            return [];
        }
    };

    const strictCandidates = strictQuery
        ? await loadCandidateLane(strictQuery, strictCandidateLimit, 'strict')
        : [];
    const broadCandidates = await loadCandidateLane(broadQuery, broadCandidateLimit, 'broad');
    // Regex lanes can exceed maxTimeMS on large catalogs. Fall back to the
    // index-friendly filter-only query instead of failing the whole turn.
    const filterOnlyCandidates = (laneFailureCount > 0 && strictCandidates.length === 0 && broadCandidates.length === 0)
        ? await loadCandidateLane(mongoQuery, Math.max(10, broadCandidateLimit), 'filter_only')
        : [];
    const candidatesById = new Map();
    [...strictCandidates, ...broadCandidates, ...filterOnlyCandidates].forEach((candidate) => {
        const key = safeString(candidate?.id || candidate?._id || '');
        if (key && !candidatesById.has(key)) candidatesById.set(key, candidate);
    });
    const candidates = [...candidatesById.values()]
        .slice(0, totalCandidateLimit)
        .map((candidate) => sanitizeProductTitleFields(candidate));

    if (!shouldSkipQueryEmbedding()) {
        // Refresh a small inline sample; schedule the rest off the request path
        // so a cold index can't blow the 25s chat timeout with ~40 serial embeds.
        const inlineRefresh = candidates.slice(0, 8);
        for (const candidate of inlineRefresh) {
            try {
                await upsertProductVectorEntry(candidate, { force: false });
            } catch {
                // Keep lexical fallback available even when embedding refresh fails.
            }
        }
        const deferred = candidates.slice(8);
        if (deferred.length > 0) {
            const timer = setImmediate(() => {
                (async () => {
                    for (const candidate of deferred) {
                        try {
                            await upsertProductVectorEntry(candidate, { force: false });
                        } catch { /* background refresh only */ }
                    }
                })();
            });
            timer?.unref?.();
        }
    }

    return candidates;
};

const searchProductVectorIndex = async (query = '', {
    limit = 5,
    filters = {},
} = {}) => {
    const normalizedQuery = safeString(query);
    const normalizedFilters = normalizeRetrievalFilters(filters);
    if (!normalizedQuery && !hasActiveRetrievalFilters(normalizedFilters)) {
        return {
            results: [],
            retrievalHitCount: 0,
            provider: 'vector_store',
            fallbackUsed: false,
            appliedFilters: normalizedFilters,
        };
    }

    const index = await ensureIndex();
    const configuredEmbedModel = safeString(getGatewayConfig().embedModel);
    const indexEmbeddingModel = safeString(index.embeddingModel || '');
    const embeddingModelMismatch = Boolean(indexEmbeddingModel && configuredEmbedModel && indexEmbeddingModel !== configuredEmbedModel);
    if (embeddingModelMismatch) {
        scheduleForcedIndexRebuild();
    }

    const lexicalCandidates = await hydrateLexicalCandidates(normalizedQuery, { limit, filters: normalizedFilters });
    const lexicalById = new Map(lexicalCandidates.map((product) => [String(product.id), product]));

    let queryEmbedding = normalizedQuery ? getCachedQueryEmbedding(normalizedQuery) : [];
    let fallbackUsed = false;
    let fallbackReason = '';
    if (embeddingModelMismatch) {
        fallbackUsed = true;
        fallbackReason = 'embedding_model_mismatch';
        queryEmbedding = [];
    } else if (normalizedQuery && queryEmbedding.length === 0 && !shouldSkipQueryEmbedding()) {
        try {
            queryEmbedding = await embedText(normalizedQuery, { taskType: 'RETRIEVAL_QUERY' });
            cacheQueryEmbedding(normalizedQuery, queryEmbedding);
        } catch (error) {
            fallbackUsed = true;
            fallbackReason = safeString(error?.message || 'query_embedding_failed');
            logger.warn('assistant.vector_index.query_embedding_failed', {
                error: error.message,
            });
        }
    } else if (normalizedQuery && queryEmbedding.length === 0) {
        fallbackUsed = true;
        fallbackReason = 'query_embedding_skipped';
    }

    const allEntries = Object.values(index.entries || {});
    const ranked = allEntries
        .filter((entry) => matchesProductFilters(entry.summary || {}, normalizedFilters))
        .map((entry) => {
        const product = lexicalById.get(String(entry.productId)) || entry.summary || {};
        const lexical = keywordScore(normalizedQuery, product);
        const exact = exactMatchBoost(normalizedQuery, product);
        const semantic = Array.isArray(queryEmbedding) && queryEmbedding.length > 0
            ? cosineSimilarity(queryEmbedding, entry.embedding || [])
            : 0;
        const score = (
            queryEmbedding.length > 0
                ? (semantic * 0.7) + (lexical * 0.2) + exact
                : (lexical * 0.85) + exact
        ) + buildProductPreferenceBoost(product, normalizedFilters);
        return {
            productId: Number(entry.productId || 0),
            score,
        };
        });

    lexicalCandidates.forEach((product) => {
        if (!matchesProductFilters(product, normalizedFilters)) {
            return;
        }
        const existing = ranked.find((entry) => entry.productId === Number(product.id));
        if (!existing) {
            ranked.push({
                productId: Number(product.id),
                score: (
                    (keywordScore(normalizedQuery, product) * (queryEmbedding.length > 0 ? 0.45 : 1))
                    + exactMatchBoost(normalizedQuery, product)
                    + buildProductPreferenceBoost(product, normalizedFilters)
                ),
            });
        }
    });

    const topIds = ranked
        .filter((entry) => Number.isInteger(entry.productId) && entry.productId > 0 && entry.score > 0)
        .sort((left, right) => right.score - left.score)
        .slice(0, Math.max(1, Number(limit || 5)));

    const products = topIds.length > 0
        ? await Product.find({
            id: { $in: topIds.map((entry) => entry.productId) },
            isPublished: true,
        })
            .select(productProjection)
            .lean()
        : [];

    const productMap = new Map(products.map((product) => [Number(product.id), sanitizeProductTitleFields(product)]));

    const results = sortRetrievedResults(topIds
        .map((entry) => ({
            product: productMap.get(Number(entry.productId)) || null,
            score: Number(entry.score || 0),
        }))
        .filter((entry) => entry.product && matchesProductFilters(entry.product, normalizedFilters)), normalizedFilters);

    return {
        results,
        retrievalHitCount: results.length,
        provider: 'vector_store',
        fallbackUsed,
        fallbackReason,
        appliedFilters: normalizedFilters,
    };
};

const getLocalVectorIndexHealth = async () => {
    const index = await ensureIndex();
    const configuredEmbedModel = safeString(getGatewayConfig().embedModel);
    const indexEmbeddingModel = safeString(index.embeddingModel || configuredEmbedModel);
    const embeddingModelMismatch = Boolean(indexEmbeddingModel && configuredEmbedModel && indexEmbeddingModel !== configuredEmbedModel);
    return {
        healthy: !embeddingModelMismatch,
        indexPath: INDEX_FILE,
        indexVersion: index.version || INDEX_VERSION,
        embeddingModel: indexEmbeddingModel,
        configuredEmbeddingModel: configuredEmbedModel,
        embeddingModelMismatch,
        entryCount: Object.keys(index.entries || {}).length,
        updatedAt: safeString(index.updatedAt || ''),
        gateway: getModelGatewayHealth(),
    };
};

const resetIndexCacheForTests = () => {
    indexCache = null;
    loadPromise = null;
    writePromise = Promise.resolve();
    rebuildPromise = null;
    queryEmbeddingCache.clear();
};

module.exports = {
    backfillProductVectorIndex,
    buildProductIndexText,
    getLocalVectorIndexHealth,
    refreshProductVectorEntryById,
    scheduleProductIndexRefreshById,
    searchProductVectorIndex,
    upsertProductVectorEntry,
    __testables: {
        buildMongoFilterQuery,
        buildProductPreferenceBoost,
        hasActiveRetrievalFilters,
        keywordScore,
        matchesProductFilters,
        normalizeRetrievalFilters,
        removeProductVectorEntryById,
        resetIndexCacheForTests,
        sortRetrievedResults,
    },
};
