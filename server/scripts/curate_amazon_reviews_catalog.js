'use strict';

/**
 * Curate a balanced, high-quality raw catalog from public Hugging Face Amazon
 * product metadata without downloading the full multi-gigabyte datasets.
 *
 * - Core categories stream ranged JSONL chunks from McAuley-Lab/Amazon-Reviews-2023
 *   and keep rows that pass strict quality checks.
 * - Laptops page through the filtered naga-jay/amazon-laptop-product-catalog
 *   dataset-server rows until the laptop target is filled.
 *
 * Usage:
 *   node server/scripts/curate_amazon_reviews_catalog.js --out output/catalog/raw.jsonl
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
    AMAZON_REVIEWS_DATASET,
    AMAZON_REVIEWS_SOURCE_URL,
    CATALOG_BASE_CURRENCY,
    CATALOG_SOURCE_CURRENCY,
    DEFAULT_FINAL_TARGETS,
    DEFAULT_USD_TO_INR_RATE,
    LAPTOP_DATASET,
    LAPTOP_DATASET_SOURCE_URL,
    MIN_SOURCE_PRICE_USD,
    SOURCE_FILES,
    buildCuratedCandidate,
    cleanText,
    isMobileDeviceSubcategory,
    normalizeUsdToInrRate,
} = require('./lib/amazonCatalogCuration');

const HF_TREE_URL = `https://huggingface.co/api/datasets/${AMAZON_REVIEWS_DATASET}/tree/main/raw/meta_categories?limit=100`;
const HF_FILE_BASE = `https://huggingface.co/datasets/${AMAZON_REVIEWS_DATASET}/resolve/main/raw/meta_categories/`;
const DATASETS_SERVER_FILTER = 'https://datasets-server.huggingface.co/filter';
const CHUNK_BYTES = Number(process.env.CATALOG_CHUNK_BYTES || 2 * 1024 * 1024);
const COLLECT_BUFFER_RATIO = Number(process.env.CATALOG_COLLECT_BUFFER_RATIO || 1.18);
const USD_TO_INR_RATE = normalizeUsdToInrRate(process.env.CATALOG_USD_TO_INR_RATE, DEFAULT_USD_TO_INR_RATE);
const MIN_TARGET_OVERRIDES = process.env.CATALOG_TARGETS ? JSON.parse(process.env.CATALOG_TARGETS) : null;
const FINAL_TARGETS = { ...DEFAULT_FINAL_TARGETS, ...(MIN_TARGET_OVERRIDES || {}) };
const BUFFER_TARGETS = Object.fromEntries(
    Object.entries(FINAL_TARGETS).map(([category, target]) => [category, Math.ceil(target * COLLECT_BUFFER_RATIO)])
);

const SOURCE_CONFIGS = [
    {
        key: 'cell', file: SOURCE_FILES.cell, categories: ['Mobiles'], workers: 6,
        maxScanBytes: 4096 * 1024 * 1024,
    },
    {
        key: 'electronics', file: SOURCE_FILES.electronics, categories: ['Electronics', 'Laptops'], workers: 2,
        maxScanBytes: 120 * 1024 * 1024,
    },
    {
        key: 'clothing', file: SOURCE_FILES.clothing,
        categories: ["Men's Fashion", "Women's Fashion", 'Footwear'], workers: 3,
        maxScanBytes: 620 * 1024 * 1024,
    },
    {
        key: 'home', file: SOURCE_FILES.home, categories: ['Home & Kitchen'], workers: 2,
        maxScanBytes: 120 * 1024 * 1024,
    },
    {
        key: 'video_games', file: SOURCE_FILES.video_games, categories: ['Gaming & Accessories'], workers: 2,
        maxScanBytes: 110 * 1024 * 1024,
    },
    {
        key: 'books', file: SOURCE_FILES.books, categories: ['Books'], workers: 2,
        maxScanBytes: 90 * 1024 * 1024,
    },
];

const MOBILE_SUBCATEGORY_CAPS = [
    { key: 'stands_grips', pattern: /(^| > )(stands|grips)( >|$)/, cap: 70 },
    { key: 'screen_protectors', pattern: /screen protectors/, cap: 90 },
    { key: 'replacement_parts', pattern: /replacement parts/, cap: 90 },
];
const MOBILE_ACCESSORY_CAP = Math.max(0, Number(process.env.CATALOG_MOBILE_ACCESSORY_CAP || 300));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const parseArgs = () => {
    const args = process.argv.slice(2);
    const outIndex = args.indexOf('--out');
    if (outIndex >= 0 && args[outIndex + 1]) return args[outIndex + 1];
    return process.env.CURATED_RAW_OUTPUT || path.join('output', 'catalog', 'amazon-reviews-2023-raw.jsonl');
};

const fetchWithRetry = async (url, options, { attempts = 5, label = '' } = {}) => {
    let lastError = null;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
        try {
            const response = await fetch(url, {
                ...options,
                signal: AbortSignal.timeout(options?.timeoutMs || 60000),
                headers: {
                    'User-Agent': 'AuraCatalogCuration/1.0 (+https://github.com/MdSaifulIslamMSI/Aura)',
                    Accept: '*/*',
                    ...(options?.headers || {}),
                },
            });
            if (response.ok) return response;
            if ([408, 425, 429, 500, 502, 503, 504].includes(response.status) && attempt < attempts) {
                await sleep(500 * attempt + Math.floor(Math.random() * 250));
                continue;
            }
            const text = await response.text().catch(() => '');
            throw new Error(`${label || 'fetch'} HTTP ${response.status}: ${text.slice(0, 160)}`);
        } catch (error) {
            lastError = error;
            if (attempt >= attempts) break;
            await sleep(600 * attempt + Math.floor(Math.random() * 300));
        }
    }
    throw lastError || new Error(`${label || 'fetch'} failed`);
};

const loadFileSizes = async () => {
    const response = await fetchWithRetry(HF_TREE_URL, { method: 'GET', timeoutMs: 30000 }, { label: 'huggingface tree' });
    const entries = await response.json();
    const sizes = new Map();
    for (const entry of Array.isArray(entries) ? entries : []) {
        if (entry?.type === 'file' && entry.path) {
            sizes.set(path.posix.basename(entry.path), Number(entry.size || 0));
        }
    }
    return sizes;
};

const runPool = async ({ total, concurrency, worker }) => {
    let nextIndex = 0;
    let stopped = false;
    const stop = () => { stopped = true; };
    const runners = Array.from({ length: Math.max(1, Math.min(concurrency, total)) }, async () => {
        while (!stopped) {
            const index = nextIndex;
            nextIndex += 1;
            if (index >= total) return;
            await worker(index, stop);
        }
    });
    await Promise.all(runners);
};

const main = async () => {
    const startedAt = Date.now();
    const outputPath = path.resolve(parseArgs());
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    const outputStream = fs.createWriteStream(outputPath, { encoding: 'utf8' });
    const fileHash = crypto.createHash('sha256');
    const writeLine = (row) => {
        const line = `${JSON.stringify(row)}\n`;
        fileHash.update(line);
        if (!outputStream.write(line)) {
            // Write stream backpressure is bounded by the tiny manifest summary
            // buffered in Node for a few thousand rows; wait to be safe.
            return new Promise((resolve) => outputStream.once('drain', resolve));
        }
        return undefined;
    };

    const counts = Object.fromEntries(Object.keys(FINAL_TARGETS).map((category) => [category, 0]));
    const mobileCapCounts = Object.fromEntries(MOBILE_SUBCATEGORY_CAPS.map((entry) => [entry.key, 0]));
    let mobileAccessoryCount = 0;
    const seenAsins = new Set();
    const scannedBytesBySource = {};
    const errorsByReason = {};
    const progress = { chunks: 0, rows: 0, candidates: 0, lastLogAt: 0 };

    const logProgress = (force = false) => {
        const now = Date.now();
        if (!force && now - progress.lastLogAt < 5000) return;
        progress.lastLogAt = now;
        const summary = Object.fromEntries(Object.entries(counts).map(([category, value]) => [category, `${value}/${BUFFER_TARGETS[category]}`]));
        console.log(`[curate] chunks=${progress.chunks} rows=${progress.rows} accepted=${progress.candidates} ${JSON.stringify(summary)}`);
    };

    const registerCandidate = async (sourceKey, record) => {
        progress.rows += 1;
        const candidate = buildCuratedCandidate({ source: sourceKey, record, usdToInrRate: USD_TO_INR_RATE });
        if (candidate.error) {
            errorsByReason[candidate.error] = (errorsByReason[candidate.error] || 0) + 1;
            return;
        }
        const row = candidate.product;
        const category = row.category;
        if (!(category in counts)) return;
        if (counts[category] >= BUFFER_TARGETS[category]) return;
        if (seenAsins.has(row.externalId)) return;
        if (category === 'Mobiles') {
            const subCategoryText = String(row.subCategory || '');
            if (!isMobileDeviceSubcategory(subCategoryText)) {
                if (mobileAccessoryCount >= MOBILE_ACCESSORY_CAP) {
                    errorsByReason.MOBILE_ACCESSORY_CAP = (errorsByReason.MOBILE_ACCESSORY_CAP || 0) + 1;
                    return;
                }
                const capEntry = MOBILE_SUBCATEGORY_CAPS.find((entry) => entry.pattern.test(subCategoryText.toLowerCase()));
                if (capEntry && mobileCapCounts[capEntry.key] >= capEntry.cap) {
                    errorsByReason.SUBCATEGORY_CAP = (errorsByReason.SUBCATEGORY_CAP || 0) + 1;
                    return;
                }
                if (capEntry) mobileCapCounts[capEntry.key] += 1;
                mobileAccessoryCount += 1;
            }
        }
        seenAsins.add(row.externalId);
        counts[category] += 1;
        progress.candidates += 1;
        await writeLine(row);
    };

    const sourceDone = (config) => config.categories.every((category) => counts[category] >= BUFFER_TARGETS[category]);

    const sizes = await loadFileSizes();
    console.log('[curate] loaded official file sizes', Object.fromEntries(sizes));

    const processOfficialSource = async (config) => {
        const sizeBytes = sizes.get(config.file);
        if (!sizeBytes) throw new Error(`Missing size for ${config.file}`);
        const maxChunks = Math.max(1, Math.min(
            Math.floor(config.maxScanBytes / CHUNK_BYTES),
            Math.floor(sizeBytes / CHUNK_BYTES)
        ));
        const usedOffsets = new Set();
        const nextOffset = (index) => {
            if (index === 0) return 0;
            for (let attempt = 0; attempt < 40; attempt += 1) {
                const frac = ((index + attempt * 0.731) * 0.6180339887498949 + 0.137) % 1;
                const offset = Math.max(0, Math.min(sizeBytes - CHUNK_BYTES - 1, Math.floor(frac * (sizeBytes - CHUNK_BYTES))));
                if (!usedOffsets.has(offset)) {
                    usedOffsets.add(offset);
                    return offset;
                }
            }
            return Math.max(0, Math.min(sizeBytes - CHUNK_BYTES - 1, Math.floor(((index * 7919) % 100000) / 100000 * (sizeBytes - CHUNK_BYTES))));
        };
        let nextChunkIndex = 0;
        await runPool({
            total: maxChunks,
            concurrency: config.workers,
            worker: async (_ignoredIndex, stop) => {
                if (sourceDone(config)) {
                    stop();
                    return;
                }
                const chunkIndex = nextChunkIndex;
                nextChunkIndex += 1;
                if (chunkIndex >= maxChunks) {
                    stop();
                    return;
                }
                const offset = nextOffset(chunkIndex);
                const rangeEnd = offset + CHUNK_BYTES - 1;
                let buffer;
                try {
                    const response = await fetchWithRetry(`${HF_FILE_BASE}${config.file}`, {
                        method: 'GET',
                        headers: { Range: `bytes=${offset}-${rangeEnd}` },
                        timeoutMs: 60000,
                    }, { label: `${config.file}@${offset}` });
                    if (response.status !== 206 && response.status !== 200) {
                        throw new Error(`Unexpected range status ${response.status}`);
                    }
                    const arrayBuffer = await response.arrayBuffer();
                    buffer = Buffer.from(arrayBuffer);
                } catch (error) {
                    console.warn(`[curate] chunk failure ${config.file}@${offset}: ${error.message}`);
                    return;
                }
                scannedBytesBySource[config.key] = (scannedBytesBySource[config.key] || 0) + buffer.length;
                progress.chunks += 1;
                const text = buffer.toString('utf8');
                const lines = text.split('\n');
                if (offset > 0) lines.shift();
                lines.pop();
                for (const line of lines) {
                    if (!line.trim()) continue;
                    if (sourceDone(config)) break;
                    let record;
                    try {
                        record = JSON.parse(line);
                    } catch {
                        errorsByReason.INVALID_JSON = (errorsByReason.INVALID_JSON || 0) + 1;
                        continue;
                    }
                    await registerCandidate(config.key, record);
                }
                logProgress();
                if (sourceDone(config)) stop();
            },
        });
        console.log(`[curate] source ${config.key} finished`, config.categories.map((category) => `${category}=${counts[category]}`).join(' '));
    };

    const processLaptopSource = async () => {
        const target = BUFFER_TARGETS.Laptops;
        if (counts.Laptops >= target) return;
        const where = '"average_rating" >= 4 AND "rating_number" >= 10';
        let offset = 0;
        const pageSize = 100;
        let processed = 0;
        while (counts.Laptops < target && offset < 7500) {
            const params = new URLSearchParams({
                dataset: LAPTOP_DATASET,
                config: 'default',
                split: 'full',
                where,
                offset: String(offset),
                length: String(pageSize),
            });
            let payload;
            try {
                const response = await fetchWithRetry(`${DATASETS_SERVER_FILTER}?${params.toString()}`, {
                    method: 'GET',
                    timeoutMs: 45000,
                }, { label: `laptops@${offset}` });
                payload = await response.json();
            } catch (error) {
                console.warn(`[curate] laptop page failure offset=${offset}: ${error.message}`);
                break;
            }
            const rows = Array.isArray(payload.rows) ? payload.rows : [];
            if (!rows.length) break;
            for (const wrapper of rows) {
                if (counts.Laptops >= target) break;
                const record = wrapper.row || wrapper;
                processed += 1;
                if (!cleanText(record.parent_asin)) continue;
                await registerCandidate('laptops', record);
            }
            logProgress();
            offset += rows.length;
        }
        console.log(`[curate] laptop source finished Laptops=${counts.Laptops}/${target} processed=${processed}`);
    };

    try {
        await Promise.all(SOURCE_CONFIGS.map((config) => processOfficialSource(config)));
        await processLaptopSource();
    } finally {
        await new Promise((resolve) => outputStream.end(resolve));
    }

    const sha256 = fileHash.digest('hex');
    const totalCollected = Object.values(counts).reduce((sum, value) => sum + value, 0);
    const manifest = {
        generatedAt: new Date().toISOString(),
        outputPath,
        elapsedMs: Date.now() - startedAt,
        finalTargets: FINAL_TARGETS,
        bufferTargets: BUFFER_TARGETS,
        priceConversion: {
            sourceCurrency: CATALOG_SOURCE_CURRENCY,
            baseCurrency: CATALOG_BASE_CURRENCY,
            usdToInrRate: USD_TO_INR_RATE,
            minSourcePriceUsd: MIN_SOURCE_PRICE_USD,
        },
        collected: counts,
        totalCollected,
        scannedBytesBySource,
        rejectedByReason: errorsByReason,
        datasets: [
            { name: AMAZON_REVIEWS_DATASET, url: AMAZON_REVIEWS_SOURCE_URL },
            { name: LAPTOP_DATASET, url: LAPTOP_DATASET_SOURCE_URL },
        ],
        sha256,
        outputBytes: fs.statSync(outputPath).size,
    };
    fs.writeFileSync(`${outputPath}.manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify(manifest, null, 2));
    const shortfalls = Object.entries(BUFFER_TARGETS)
        .filter(([category, target]) => counts[category] < target)
        .map(([category, target]) => `${category} ${counts[category]}/${target}`);
    if (shortfalls.length) {
        console.warn(`[curate] buffer shortfalls: ${shortfalls.join(', ')}`);
    }
};

main().catch((error) => {
    console.error('[curate:fatal]', error);
    process.exitCode = 1;
});
