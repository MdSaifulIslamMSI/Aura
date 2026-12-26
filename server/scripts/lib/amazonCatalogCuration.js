'use strict';

/**
 * Pure curation helpers for building an Aura catalog from public Amazon
 * product metadata hosted on Hugging Face. No network or database I/O here.
 */

const AMAZON_REVIEWS_DATASET = 'McAuley-Lab/Amazon-Reviews-2023';
const AMAZON_REVIEWS_SOURCE_URL = `https://huggingface.co/datasets/${AMAZON_REVIEWS_DATASET}`;
const LAPTOP_DATASET = 'naga-jay/amazon-laptop-product-catalog';
const LAPTOP_DATASET_SOURCE_URL = `https://huggingface.co/datasets/${LAPTOP_DATASET}`;
// Source metadata prices are USD; the storefront, market filters, and checkout
// all treat Product.price as the platform base currency (INR).
const CATALOG_SOURCE_CURRENCY = 'USD';
const CATALOG_BASE_CURRENCY = 'INR';
const DEFAULT_USD_TO_INR_RATE = 92.88405;
// Real Amazon listings never sell for under a dollar; $0.01-$0.99 rows are
// placeholder/credit metadata that convert to implausible INR prices (e.g.
// 0.93 rupees). Reject them at curation, hosting, and import boundaries.
const MIN_SOURCE_PRICE_USD = 1;
const { isMobileDeviceSubcategory } = require('../../utils/catalogRelevance');

const DEFAULT_FINAL_TARGETS = Object.freeze({
    'Mobiles': 750,
    'Laptops': 300,
    'Electronics': 750,
    "Men's Fashion": 700,
    "Women's Fashion": 700,
    'Footwear': 600,
    'Home & Kitchen': 750,
    'Gaming & Accessories': 700,
    'Books': 750,
});

const SOURCE_FILES = Object.freeze({
    cell: 'meta_Cell_Phones_and_Accessories.jsonl',
    electronics: 'meta_Electronics.jsonl',
    clothing: 'meta_Clothing_Shoes_and_Jewelry.jsonl',
    home: 'meta_Home_and_Kitchen.jsonl',
    video_games: 'meta_Video_Games.jsonl',
    books: 'meta_Books.jsonl',
});

const ENTITY_MAP = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    '#39': "'",
    '#x27': "'",
    '#x2F': '/',
};

const decodeEntities = (value) => value
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, entity) => {
        const mapped = ENTITY_MAP[entity] || ENTITY_MAP[entity.toLowerCase()];
        if (mapped) return mapped;
        if (/^#x/i.test(entity)) {
            const code = Number.parseInt(entity.slice(2), 16);
            return Number.isFinite(code) ? String.fromCodePoint(code) : match;
        }
        if (/^#\d+$/.test(entity)) {
            const code = Number.parseInt(entity.slice(1), 10);
            return Number.isFinite(code) ? String.fromCodePoint(code) : match;
        }
        return match;
    });

const cleanText = (value) => {
    if (value === null || value === undefined) return '';
    if (Array.isArray(value)) {
        return value
            .map((entry) => cleanText(entry))
            .filter(Boolean)
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim();
    }
    if (typeof value === 'object') return '';
    let text = String(value);
    text = text.replace(/<[^>]+>/g, ' ');
    text = decodeEntities(text);
    text = text.replace(/[\u200B-\u200D\uFEFF]/g, ' ');
    return text.replace(/\s+/g, ' ').trim();
};

const truncateText = (value, maxLength) => {
    const text = String(value || '');
    if (!Number.isFinite(maxLength) || maxLength <= 0 || text.length <= maxLength) return text;
    const sliced = text.slice(0, maxLength - 1);
    const lastSpace = sliced.lastIndexOf(' ');
    const cut = lastSpace > maxLength * 0.75 ? sliced.slice(0, lastSpace) : sliced;
    return `${cut.trim()}…`;
};

const parsePrice = (value) => {
    if (typeof value === 'number') {
        return Number.isFinite(value) && value > 0 && value <= 100000 ? Number(value.toFixed(2)) : null;
    }
    if (value === null || value === undefined) return null;
    const text = String(value).trim().replace(/[$,\s]/g, '');
    if (!text) return null;
    const parsed = Number(text);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 100000) return null;
    return Number(parsed.toFixed(2));
};

const normalizeUsdToInrRate = (value, fallback = DEFAULT_USD_TO_INR_RATE) => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const convertUsdPriceToInr = (priceUsd, rate = DEFAULT_USD_TO_INR_RATE) => {
    const amount = Number(priceUsd);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    return Number((amount * normalizeUsdToInrRate(rate)).toFixed(2));
};

const toFiniteNumber = (value, fallback = 0) => {
    if (value === null || value === undefined || value === '') return fallback;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
};

const parseLooseValue = (value) => {
    if (value === null || value === undefined) return null;
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!trimmed || trimmed === 'None' || trimmed === 'null') return null;
    try {
        return JSON.parse(trimmed);
    } catch {
        return value;
    }
};

const normalizeStore = (value) => {
    let store = cleanText(value);
    if (!store) return '';
    const visitStore = store.match(/^Visit the (.+?) Store$/i);
    if (visitStore) store = visitStore[1].trim();
    store = store.replace(/\s*\((?:author|contributor|editor|illustrator)\)\s*$/i, '').trim();
    store = store.replace(/^by\s+/i, '').trim();
    return store;
};

const isUsableBrand = (value) => {
    const brand = cleanText(value);
    if (brand.length < 2 || brand.length > 90) return false;
    return !/^(generic|unknown|n\/a|na|none|unbranded|no brand)$/i.test(brand);
};

const extractAuthor = (store) => {
    const cleaned = cleanText(store);
    if (!cleaned) return '';
    const first = cleaned.split(',')[0] || '';
    return first.replace(/\s*\((?:author|contributor|editor|illustrator)\)\s*/gi, '').trim();
};

const normalizePublisher = (value) => {
    let publisher = cleanText(value);
    if (!publisher) return '';
    publisher = publisher.split(';')[0].trim();
    publisher = publisher
        .replace(/\s*\([^()]*(?:19|20)\d{2}[^()]*\)\s*$/i, '')
        .replace(/\s*\((?:[^()]*)\)\s*$/, '')
        .trim();
    return publisher;
};

const extractBrand = (record, { category, details }) => {
    const detailBrand = cleanText(details?.Brand || details?.['Brand Name'] || details?.Manufacturer);
    if (category === 'Books') {
        const publisher = normalizePublisher(details?.Publisher);
        const author = extractAuthor(record.store);
        if (isUsableBrand(publisher)) return publisher;
        if (isUsableBrand(author)) return author;
        return isUsableBrand(detailBrand) ? detailBrand : '';
    }
    const store = normalizeStore(record.store);
    if (isUsableBrand(store)) return store;
    return isUsableBrand(detailBrand) ? detailBrand : '';
};

const SKIPPED_SPEC_KEYS = /^(customer reviews|best sellers rank|pricing|asin|date first available|is discontinued(?: by manufacturer)?|upc|ean)$/i;
const SPEC_KEY_MAX = 60;
const SPEC_VALUE_MAX = 240;
const SPEC_LIMIT = 14;

const extractSpecifications = (detailsInput, { brand = '', categories = [] } = {}) => {
    const details = parseLooseValue(detailsInput);
    const source = details && typeof details === 'object' && !Array.isArray(details) ? details : {};
    const output = [];
    const seen = new Set();

    const pushSpec = (rawKey, rawValue) => {
        const key = cleanText(rawKey).slice(0, SPEC_KEY_MAX);
        if (!key || SKIPPED_SPEC_KEYS.test(key)) return;
        let value = '';
        if (typeof rawValue === 'boolean') value = rawValue ? 'Yes' : 'No';
        else if (typeof rawValue === 'number' && Number.isFinite(rawValue)) value = String(rawValue);
        else if (typeof rawValue === 'string') value = cleanText(rawValue);
        else return;
        value = value.slice(0, SPEC_VALUE_MAX);
        if (!value || value.length < 2) return;
        if (/^(the strikethrough price|savings represents|list price|price|pricing)/i.test(value)) return;
        const dedupe = `${key.toLowerCase()}::${value.toLowerCase()}`;
        if (seen.has(dedupe)) return;
        seen.add(dedupe);
        output.push({ key, value });
    };

    if (isUsableBrand(brand)) pushSpec('Brand', brand);
    for (const [key, value] of Object.entries(source)) {
        if (output.length >= SPEC_LIMIT) break;
        pushSpec(key, value);
    }
    const department = cleanText(categories.slice(1, 4).join(' > '));
    if (department && output.length < 3) pushSpec('Department', department);
    return output.slice(0, SPEC_LIMIT);
};

const NOISE_HIGHLIGHT = /^(pricing|the strikethrough price|savings represents|list price)\b/i;

const extractHighlights = (featuresInput, { limit = 6 } = {}) => {
    let features = parseLooseValue(featuresInput);
    if (typeof features === 'string') features = [features];
    if (!Array.isArray(features)) return [];
    const output = [];
    const seen = new Set();
    for (const entry of features) {
        const text = cleanText(entry);
        if (!text || text.length < 4 || text.length > 360) continue;
        if (NOISE_HIGHLIGHT.test(text)) continue;
        const cleaned = truncateText(text, 300);
        const key = cleaned.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        output.push(cleaned);
        if (output.length >= limit) break;
    }
    return output;
};

const isAmazonImageUrl = (value) => {
    try {
        const parsed = new URL(String(value || '').trim());
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
        if (!/(^|\.)m\.media-amazon\.com$/i.test(parsed.hostname)) return false;
        return /^\/images\/I\//.test(parsed.pathname);
    } catch {
        return false;
    }
};

const normalizeAmazonImageUrl = (value) => {
    if (!isAmazonImageUrl(value)) return '';
    const parsed = new URL(String(value).trim());
    parsed.protocol = 'https:';
    return parsed.toString();
};

const pickImageUrl = (imagesInput) => {
    const images = parseLooseValue(imagesInput);
    const candidates = [];
    const collectEntry = (entry) => {
        if (typeof entry === 'string') {
            candidates.push(entry);
            return;
        }
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
            candidates.push(entry.hi_res, entry.large, entry.thumb);
        }
    };
    if (Array.isArray(images)) {
        for (const entry of images) {
            if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
                collectEntry({ hi_res: entry.hi_res, large: entry.large, thumb: entry.thumb });
            } else {
                collectEntry(entry);
            }
        }
    } else if (images && typeof images === 'object') {
        if (Array.isArray(images.hi_res)) candidates.push(...images.hi_res);
        if (Array.isArray(images.large)) candidates.push(...images.large);
        if (Array.isArray(images.thumb)) candidates.push(...images.thumb);
    }
    for (const candidate of candidates) {
        const normalized = normalizeAmazonImageUrl(candidate);
        if (normalized) return normalized;
    }
    return '';
};

const getCategoryPaths = (record) => {
    const categories = parseLooseValue(record.categories);
    if (!Array.isArray(categories)) return [];
    return categories.map((entry) => cleanText(entry)).filter(Boolean);
};

const FOOTWEAR_CATEGORY_PATTERN = /shoe|boot|sandal|sneaker|heel|loafer|slipper|clog|oxford|footwear|mule/i;
const FOOTWEAR_EXCLUDE_PATTERN = /accessor|jewelry|watch|care|cleaner|insole|laces/i;
const CELL_PHONE_CASE_PATTERN = /cases|holsters|sleeves|bags/i;
const LAPTOP_TITLE_PATTERN = /\b(laptop|notebook|chromebook|macbook|ultrabook)\b/i;
const LAPTOP_PATH_PATTERN = /laptop|chromebook|notebook/i;
const LAPTOP_ACCESSORY_PATTERN = /accessor|case|sleeve|bag|backpack|stand|cooler|cooling|\bpad\b|charger|adapter|dock|battery|keyboard|\bmouse\b|monitor|webcam|\bhub\b|docking|skin\b|decal|replacement|screen protector|privacy|cover|mount|holder|\block\b|stylus|\bpen\b|cleaner|riser|cable|splitter|docking station/i;
const COMPUTER_ROOT_CATEGORY_PATTERN = /^computers? & accessories$/;

const classifyAmazonCategory = ({ source, record }) => {
    const path = getCategoryPaths(record);
    const lower = path.map((entry) => entry.toLowerCase());
    const title = cleanText(record.title);

    if (source === 'laptops') {
        const subPath = lower.slice(1);
        const isAccessoryPath = subPath.some((entry) => /accessor/.test(entry) && !COMPUTER_ROOT_CATEGORY_PATTERN.test(entry));
        const looksLikeLaptopPath = subPath.some((entry) => LAPTOP_PATH_PATTERN.test(entry));
        if (looksLikeLaptopPath && !isAccessoryPath) return 'Laptops';
        if (LAPTOP_TITLE_PATTERN.test(title) && !isAccessoryPath && !LAPTOP_ACCESSORY_PATTERN.test(title)) {
            return 'Laptops';
        }
        return null;
    }
    if (source === 'cell') {
        const subPath = lower.slice(1);
        if (subPath.some((entry) => CELL_PHONE_CASE_PATTERN.test(entry))) return null;
        if (subPath.some((entry) => /trade-in|buy box widget/i.test(entry))) return null;
        return 'Mobiles';
    }
    if (source === 'home') {
        return lower[0] === 'home & kitchen' ? 'Home & Kitchen' : null;
    }
    if (source === 'video_games') {
        return lower[0] === 'video games' ? 'Gaming & Accessories' : null;
    }
    if (source === 'books') {
        return lower[0] === 'books' ? 'Books' : null;
    }
    if (source === 'clothing') {
        const subPath = lower.slice(1);
        if (!subPath.length) return null;
        const hasFootwearPath = subPath.some((entry) => FOOTWEAR_CATEGORY_PATTERN.test(entry));
        if (hasFootwearPath) {
            const isShoeCareOrAccessory = subPath.some((entry) => FOOTWEAR_EXCLUDE_PATTERN.test(entry));
            return isShoeCareOrAccessory ? null : 'Footwear';
        }
        if (subPath[0] === 'men') return "Men's Fashion";
        if (subPath[0] === 'women') return "Women's Fashion";
        return null;
    }
    if (source === 'electronics') {
        const subPath = lower.slice(1);
        const nonRootPathText = subPath
            .filter((entry) => !COMPUTER_ROOT_CATEGORY_PATTERN.test(entry))
            .join(' ');
        const isLaptopPath = subPath.some((entry) => LAPTOP_PATH_PATTERN.test(entry));
        const isLaptopTitle = LAPTOP_TITLE_PATTERN.test(title);
        const isPathAccessory = LAPTOP_ACCESSORY_PATTERN.test(nonRootPathText);
        const isComponentPath = /internal components|data storage|external components|computer components/i.test(nonRootPathText);
        if (isLaptopPath && !isPathAccessory && !isComponentPath) {
            return 'Laptops';
        }
        if (
            isLaptopTitle
            && !isPathAccessory
            && !isComponentPath
            && !LAPTOP_ACCESSORY_PATTERN.test(title)
            && subPath.includes('computers & tablets')
        ) {
            return 'Laptops';
        }
        return 'Electronics';
    }
    return null;
};

const stableStockFor = (externalId) => {
    let hash = 0;
    for (let index = 0; index < externalId.length; index += 1) {
        hash = ((hash * 31) + externalId.charCodeAt(index)) >>> 0;
    }
    return 24 + (hash % 67);
};

const buildCuratedCandidate = ({ source, record, usdToInrRate = DEFAULT_USD_TO_INR_RATE }) => {
    if (!record || typeof record !== 'object') return { error: 'EMPTY_RECORD' };
    const category = classifyAmazonCategory({ source, record });
    if (!category) return { error: 'UNSUPPORTED_CATEGORY' };

    const externalId = cleanText(record.parent_asin || record.asin).toUpperCase();
    if (!/^[A-Z0-9]{10}$/.test(externalId)) return { error: 'INVALID_ASIN' };

    const path = getCategoryPaths(record);
    const details = parseLooseValue(record.details);
    const detailsObject = details && typeof details === 'object' && !Array.isArray(details) ? details : {};

    const title = cleanText(record.title);
    if (title.length < 8 || title.length > 260) return { error: 'INVALID_TITLE' };

    const description = truncateText(cleanText(record.description), 3000);
    if (description.length < 80) return { error: 'THIN_DESCRIPTION' };

    const brand = extractBrand(record, { category, details: detailsObject });
    if (!isUsableBrand(brand)) return { error: 'MISSING_BRAND' };

    const highlights = extractHighlights(record.features);
    if (highlights.length < 1) return { error: 'THIN_HIGHLIGHTS' };

    const specifications = extractSpecifications(detailsObject, { brand, categories: path });
    if (specifications.length < 3) return { error: 'THIN_SPECIFICATIONS' };

    const image = pickImageUrl(record.images);
    if (!image) return { error: 'MISSING_IMAGE' };

    const sourcePriceUsd = parsePrice(record.price);
    const price = convertUsdPriceToInr(sourcePriceUsd, usdToInrRate);
    if (!sourcePriceUsd || !price) return { error: 'INVALID_PRICE' };
    if (sourcePriceUsd < MIN_SOURCE_PRICE_USD) return { error: 'IMPLAUSIBLE_PRICE' };

    const rating = toFiniteNumber(record.average_rating, 0);
    if (rating < 4 || rating > 5) return { error: 'LOW_RATING' };

    const ratingCount = Math.max(0, Math.trunc(toFiniteNumber(record.rating_number, 0)));
    if (ratingCount < 10) return { error: 'LOW_RATING_COUNT' };

    const subCategory = truncateText(cleanText(path.slice(1).join(' > ')), 100);
    const sourceDataset = source === 'laptops' ? LAPTOP_DATASET_SOURCE_URL : AMAZON_REVIEWS_SOURCE_URL;

    return {
        product: {
            externalId,
            title,
            brand,
            category,
            subCategory,
            price,
            priceCurrency: CATALOG_BASE_CURRENCY,
            sourcePriceUsd,
            rating: Number(rating.toFixed(1)),
            ratingCount,
            description,
            highlights,
            specifications,
            image,
            stock: stableStockFor(externalId),
            sourceDataset,
        },
    };
};

module.exports = {
    AMAZON_REVIEWS_DATASET,
    AMAZON_REVIEWS_SOURCE_URL,
    LAPTOP_DATASET,
    LAPTOP_DATASET_SOURCE_URL,
    DEFAULT_FINAL_TARGETS,
    SOURCE_FILES,
    CATALOG_SOURCE_CURRENCY,
    CATALOG_BASE_CURRENCY,
    DEFAULT_USD_TO_INR_RATE,
    MIN_SOURCE_PRICE_USD,
    buildCuratedCandidate,
    classifyAmazonCategory,
    cleanText,
    convertUsdPriceToInr,
    extractBrand,
    extractHighlights,
    extractSpecifications,
    getCategoryPaths,
    isAmazonImageUrl,
    isMobileDeviceSubcategory,
    isUsableBrand,
    normalizeAmazonImageUrl,
    normalizePublisher,
    normalizeUsdToInrRate,
    normalizeStore,
    parseLooseValue,
    parsePrice,
    pickImageUrl,
    stableStockFor,
    truncateText,
};
