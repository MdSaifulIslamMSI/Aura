'use strict';

/**
 * Download curated Amazon product images, normalize them with sharp, upload
 * them to the owned frontend S3 bucket under catalog/products/, and emit the
 * final hosted catalog JSONL consumed by import_curated_catalog.js.
 *
 * Run locally with an AWS profile that can PutObject to the frontend bucket:
 *   AWS_PROFILE=aura-new-admin node server/scripts/host_catalog_images.js
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const sharp = require('sharp');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const {
    CATALOG_BASE_CURRENCY,
    CATALOG_SOURCE_CURRENCY,
    DEFAULT_FINAL_TARGETS,
    DEFAULT_USD_TO_INR_RATE,
    MIN_SOURCE_PRICE_USD,
    isMobileDeviceSubcategory,
    normalizeAmazonImageUrl,
} = require('./lib/amazonCatalogCuration');

const FINAL_TARGETS = {
    ...DEFAULT_FINAL_TARGETS,
    ...(process.env.CATALOG_TARGETS ? JSON.parse(process.env.CATALOG_TARGETS) : {}),
};
const INPUT_PATH = path.resolve(process.env.CURATED_INPUT || path.join('output', 'catalog', 'amazon-reviews-2023-raw.jsonl'));
const OUTPUT_PATH = path.resolve(process.env.CURATED_OUTPUT || path.join('output', 'catalog', 'amazon-reviews-2023-hosted.jsonl'));
const AWS_REGION = process.env.AWS_REGION || 'ap-south-1';
const BUCKET = process.env.CATALOG_IMAGE_BUCKET || 'aura-frontend-517353742644-ap-south-1';
const KEY_PREFIX = (process.env.CATALOG_IMAGE_PREFIX || 'catalog/products').replace(/^\/+|\/+$/g, '');
const IMAGE_BASE_URL = (process.env.CATALOG_IMAGE_BASE_URL || 'https://dip82eloip5zb.cloudfront.net/catalog/products').replace(/\/+$/, '');
const CONCURRENCY = Math.max(1, Number(process.env.IMAGE_CONCURRENCY || 12));
const IMAGE_MAX_EDGE = Math.max(200, Number(process.env.IMAGE_MAX_EDGE || 700));
const VERIFY_SAMPLE_PER_CATEGORY = Math.max(0, Number(process.env.VERIFY_SAMPLE_PER_CATEGORY || 2));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const buildImageFetchCandidates = (rawUrl) => {
    const normalized = normalizeAmazonImageUrl(rawUrl);
    if (!normalized) return [];
    const candidates = [normalized];
    try {
        const parsed = new URL(normalized);
        const filename = path.posix.basename(parsed.pathname);
        const extensionMatch = filename.match(/(\.[a-z0-9]+)$/i);
        if (!extensionMatch) return candidates;
        const extension = extensionMatch[1];
        const base = filename.slice(0, -extension.length);
        const suffixMatch = base.match(/(\._[^/]*_)$/);
        let resizedBase = null;
        if (!suffixMatch) {
            resizedBase = `${base}._AC_SL720_`;
        } else if (/^\._AC_/i.test(suffixMatch[1])) {
            resizedBase = `${base.slice(0, -suffixMatch[1].length)}._AC_SL720_`;
        } else if (/^\._SL\d/i.test(suffixMatch[1])) {
            resizedBase = `${base.slice(0, -suffixMatch[1].length)}._SL720_`;
        } else if (/^\._AC_UL/i.test(suffixMatch[1])) {
            resizedBase = `${base.slice(0, -suffixMatch[1].length)}._AC_UL720_`;
        }
        if (resizedBase) {
            const resizedUrl = new URL(normalized);
            resizedUrl.pathname = parsed.pathname.replace(filename, `${resizedBase}${extension}`);
            resizedUrl.search = '';
            candidates.unshift(resizedUrl.toString());
        }
    } catch {
        // Use the original candidate only.
    }
    return [...new Set(candidates)];
};

const optimizeImage = async (buffer) => sharp(buffer, { failOn: 'error', limitInputPixels: 40_000_000 })
    .rotate()
    .flatten({ background: '#ffffff' })
    .resize({ width: IMAGE_MAX_EDGE, height: IMAGE_MAX_EDGE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 80, mozjpeg: true })
    .toBuffer({ resolveWithObject: true });

const downloadAndOptimize = async (rawUrl) => {
    const candidates = buildImageFetchCandidates(rawUrl);
    if (!candidates.length) throw new Error('no valid source image url');
    let lastError = null;
    for (const candidateUrl of candidates) {
        for (let attempt = 1; attempt <= 3; attempt += 1) {
            try {
                const response = await fetch(candidateUrl, {
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
                        Accept: 'image/avif,image/webp,image/jpeg,image/png,image/*;q=0.8,*/*;q=0.5',
                    },
                    signal: AbortSignal.timeout(25000),
                });
                if (!response.ok) {
                    const error = new Error(`image HTTP ${response.status}`);
                    if ([429, 500, 502, 503, 504].includes(response.status) && attempt < 3) {
                        await sleep(300 * attempt);
                        continue;
                    }
                    throw error;
                }
                const contentType = String(response.headers.get('content-type') || '');
                if (!contentType.startsWith('image/')) throw new Error(`unexpected content-type ${contentType}`);
                const arrayBuffer = await response.arrayBuffer();
                const buffer = Buffer.from(arrayBuffer);
                if (buffer.length < 500 || buffer.length > 20 * 1024 * 1024) throw new Error(`invalid image size ${buffer.length}`);
                const optimized = await optimizeImage(buffer);
                if (!optimized.data || optimized.data.length < 500) throw new Error('optimized image too small');
                return { ...optimized, sourceCandidate: candidateUrl, originalBytes: buffer.length };
            } catch (error) {
                lastError = error;
                if (attempt < 3) await sleep(250 * attempt);
            }
        }
    }
    throw lastError || new Error('image download failed');
};

const putImageWithRetry = async (s3, key, body) => {
    let lastError = null;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
        try {
            await s3.send(new PutObjectCommand({
                Bucket: BUCKET,
                Key: key,
                Body: body,
                ContentType: 'image/jpeg',
                CacheControl: 'public,max-age=31536000,immutable',
            }));
            return;
        } catch (error) {
            lastError = error;
            if (attempt < 4) await sleep(400 * attempt);
        }
    }
    throw lastError || new Error('S3 upload failed');
};

const mulberry32 = (seed) => () => {
    let value = seed += 0x6D2B79F5;
    value = Math.imul(value ^ value >>> 15, value | 1);
    value ^= value + Math.imul(value ^ value >>> 7, value | 61);
    return ((value ^ value >>> 14) >>> 0) / 4294967296;
};

const readInputRows = async () => {
    const rowsByCategory = new Map(Object.keys(FINAL_TARGETS).map((category) => [category, []]));
    const stream = fs.createReadStream(INPUT_PATH, { encoding: 'utf8' });
    const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let totalRows = 0;
    for await (const line of reader) {
        if (!line.trim()) continue;
        const row = JSON.parse(line);
        totalRows += 1;
        if (!rowsByCategory.has(row.category)) continue;
        if (!row.externalId || !row.image) continue;
        if (row.priceCurrency !== CATALOG_BASE_CURRENCY) {
            throw new Error(`Curated catalog row ${row.externalId} must store price in ${CATALOG_BASE_CURRENCY}; re-run curate_amazon_reviews_catalog.js first.`);
        }
        if (Number(row.sourcePriceUsd) < MIN_SOURCE_PRICE_USD) {
            throw new Error(`Curated catalog row ${row.externalId} has implausible source price $${row.sourcePriceUsd}; re-run curate_amazon_reviews_catalog.js first.`);
        }
        rowsByCategory.get(row.category).push(row);
    }
    totalRows += 0;
    return { rowsByCategory, totalRows };
};

const verifyHostedImage = async (url) => {
    try {
        const response = await fetch(url, {
            method: 'GET',
            headers: { Range: 'bytes=0-1023', Accept: 'image/jpeg' },
            signal: AbortSignal.timeout(20000),
        });
        await response.arrayBuffer().catch(() => null);
        return {
            url,
            ok: response.ok || response.status === 206,
            status: response.status,
            contentType: response.headers.get('content-type') || '',
        };
    } catch (error) {
        return { url, ok: false, status: 0, error: error.message };
    }
};

const main = async () => {
    const startedAt = Date.now();
    if (!fs.existsSync(INPUT_PATH)) throw new Error(`Curated input not found: ${INPUT_PATH}`);
    fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
    const { rowsByCategory, totalRows } = await readInputRows();
    const random = mulberry32(20261226);
    for (const rows of rowsByCategory.values()) {
        for (let index = rows.length - 1; index > 0; index -= 1) {
            const swap = Math.floor(random() * (index + 1));
            [rows[index], rows[swap]] = [rows[swap], rows[index]];
        }
    }
    // Keep whichever real phones were collected ahead of accessories when the
    // Mobiles category is trimmed to its final target.
    const mobileRows = rowsByCategory.get('Mobiles');
    if (mobileRows) {
        mobileRows.sort((left, right) => Number(isMobileDeviceSubcategory(right.subCategory))
            - Number(isMobileDeviceSubcategory(left.subCategory)));
    }

    const s3 = new S3Client({ region: AWS_REGION });
    const categoryOrder = Object.keys(FINAL_TARGETS);
    const categoryCounts = Object.fromEntries(categoryOrder.map((category) => [category, 0]));
    const cursors = Object.fromEntries(categoryOrder.map((category) => [category, 0]));
    const acceptedRows = [];
    const uploadFailures = [];
    let uploadedObjects = 0;
    let attempted = 0;
    let lastLogAt = 0;

    const logProgress = (force = false) => {
        const now = Date.now();
        if (!force && now - lastLogAt < 5000) return;
        lastLogAt = now;
        const summary = Object.fromEntries(categoryOrder.map((category) => [category, `${categoryCounts[category]}/${FINAL_TARGETS[category]}`]));
        console.log(`[host-images] attempted=${attempted} uploaded=${uploadedObjects} ${JSON.stringify(summary)}`);
    };

    const allDone = () => categoryOrder.every((category) => categoryCounts[category] >= FINAL_TARGETS[category]);
    const pickNextTask = () => {
        for (const category of categoryOrder) {
            if (categoryCounts[category] >= FINAL_TARGETS[category]) continue;
            const rows = rowsByCategory.get(category) || [];
            if (cursors[category] >= rows.length) continue;
            const row = rows[cursors[category]];
            cursors[category] += 1;
            return { category, row };
        }
        return null;
    };

    const worker = async () => {
        while (!allDone()) {
            const task = pickNextTask();
            if (!task) return;
            const { category, row } = task;
            attempted += 1;
            try {
                const optimized = await downloadAndOptimize(row.image);
                const key = `${KEY_PREFIX}/${row.externalId}.jpg`;
                await putImageWithRetry(s3, key, optimized.data);
                uploadedObjects += 1;
                if (categoryCounts[category] >= FINAL_TARGETS[category]) {
                    logProgress();
                    continue;
                }
                categoryCounts[category] += 1;
                acceptedRows.push({
                    ...row,
                    image: `${IMAGE_BASE_URL}/${row.externalId}.jpg`,
                });
            } catch (error) {
                uploadFailures.push({ externalId: row.externalId, category, error: error.message });
                if (uploadFailures.length <= 20) {
                    console.warn(`[host-images] failed ${row.externalId} (${category}): ${error.message}`);
                }
            }
            logProgress();
        }
    };

    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
    logProgress(true);

    acceptedRows.sort((left, right) => {
        const categoryDiff = categoryOrder.indexOf(left.category) - categoryOrder.indexOf(right.category);
        if (categoryDiff !== 0) return categoryDiff;
        return left.externalId.localeCompare(right.externalId);
    });

    const lines = acceptedRows.map((row) => JSON.stringify(row));
    const outputBody = `${lines.join('\n')}\n`;
    fs.writeFileSync(OUTPUT_PATH, outputBody, 'utf8');
    const outputSha256 = crypto.createHash('sha256').update(outputBody).digest('hex');
    const inputSha256 = crypto.createHash('sha256').update(fs.readFileSync(INPUT_PATH)).digest('hex');

    const verificationResults = [];
    for (const category of categoryOrder) {
        const samples = acceptedRows.filter((row) => row.category === category).slice(0, VERIFY_SAMPLE_PER_CATEGORY);
        for (const sample of samples) {
            verificationResults.push(await verifyHostedImage(sample.image));
        }
    }

    const inputManifestPath = `${INPUT_PATH}.manifest.json`;
    const inputManifest = fs.existsSync(inputManifestPath)
        ? JSON.parse(fs.readFileSync(inputManifestPath, 'utf8'))
        : null;

    const manifest = {
        generatedAt: new Date().toISOString(),
        elapsedMs: Date.now() - startedAt,
        inputPath: INPUT_PATH,
        inputRows: totalRows,
        inputSha256,
        outputPath: OUTPUT_PATH,
        outputSha256,
        outputBytes: fs.statSync(OUTPUT_PATH).size,
        finalTargets: FINAL_TARGETS,
        priceConversion: inputManifest?.priceConversion || {
            sourceCurrency: CATALOG_SOURCE_CURRENCY,
            baseCurrency: CATALOG_BASE_CURRENCY,
            usdToInrRate: DEFAULT_USD_TO_INR_RATE,
        },
        counts: categoryCounts,
        totalAccepted: acceptedRows.length,
        totalInputCandidates: Object.values(rowsByCategory).reduce((sum, rows) => sum + rows.length, 0),
        attempted,
        uploadedObjects,
        uploadFailures: uploadFailures.slice(0, 50),
        uploadFailureCount: uploadFailures.length,
        storage: {
            bucket: BUCKET,
            prefix: KEY_PREFIX,
            region: AWS_REGION,
            imageBaseUrl: IMAGE_BASE_URL,
        },
        verification: {
            sampleSize: verificationResults.length,
            failures: verificationResults.filter((result) => !result.ok),
            results: verificationResults,
        },
        sourceManifest: inputManifest,
    };
    fs.writeFileSync(`${OUTPUT_PATH}.manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    console.log(JSON.stringify({
        counts: categoryCounts,
        totalAccepted: acceptedRows.length,
        attempted,
        uploadedObjects,
        uploadFailureCount: uploadFailures.length,
        verificationSampleSize: verificationResults.length,
        verificationFailures: manifest.verification.failures.length,
        outputBytes: manifest.outputBytes,
        elapsedMs: manifest.elapsedMs,
    }, null, 2));
    const shortfalls = categoryOrder.filter((category) => categoryCounts[category] < FINAL_TARGETS[category]);
    if (shortfalls.length) {
        console.warn(`[host-images] shortfalls: ${shortfalls.map((category) => `${category} ${categoryCounts[category]}/${FINAL_TARGETS[category]}`).join(', ')}`);
    }
    if (manifest.verification.failures.length > 0) {
        throw new Error(`Hosted image verification failed for ${manifest.verification.failures.length} sample(s)`);
    }
};

main().catch((error) => {
    console.error('[host-images:fatal]', error);
    process.exitCode = 1;
});
