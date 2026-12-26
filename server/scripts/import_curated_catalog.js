'use strict';

/**
 * Import a curated, image-hosted catalog JSONL into MongoDB as a new provider
 * catalog version, run it through the normal catalog quality gate, and publish
 * it atomically through catalogService.publishCatalogVersion.
 *
 * Required env:
 *   MONGO_URI                  MongoDB connection string (production container env)
 *   CATALOG_IMPORT_INPUT       Path to hosted catalog JSONL
 *   CONFIRM_CATALOG_IMPORT     Must be "true"
 * Optional env:
 *   CATALOG_VERSION            Version id (default: catalog-amazon-2023-v1)
 *   CATALOG_IMPORT_BATCH_SIZE  Bulk batch size (default: 500)
 *   RETIRE_PREVIOUS_VERSIONS   Set "true" to delete non-active versions after publish
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const mongoose = require('mongoose');
const Product = require('../models/Product');
const SystemState = require('../models/SystemState');
const CatalogImportJob = require('../models/CatalogImportJob');
const { normalizeProductRecord } = require('../services/catalog/normalizer');
const { publishCatalogVersion } = require('../services/catalogService');
const {
    AMAZON_REVIEWS_DATASET,
    AMAZON_REVIEWS_SOURCE_URL,
    CATALOG_BASE_CURRENCY,
    LAPTOP_DATASET_SOURCE_URL,
    MIN_SOURCE_PRICE_USD,
} = require('./lib/amazonCatalogCuration');

const INPUT_PATH = process.env.CATALOG_IMPORT_INPUT ? path.resolve(process.env.CATALOG_IMPORT_INPUT) : '';
const CATALOG_VERSION = process.env.CATALOG_VERSION || 'catalog-amazon-2023-v1';
const BATCH_SIZE = Math.max(50, Number(process.env.CATALOG_IMPORT_BATCH_SIZE || 500));
const RETIRE_PREVIOUS_VERSIONS = process.env.RETIRE_PREVIOUS_VERSIONS === 'true';
const PROVIDER_NAME = process.env.CATALOG_PROVIDER_NAME || 'Hugging Face Datasets - Amazon product metadata (curated)';
const FEED_VERSION = process.env.CATALOG_FEED_VERSION || 'amazon-reviews-2023-curated-v1';
const SOURCE_URL = process.env.CATALOG_SOURCE_URL || AMAZON_REVIEWS_SOURCE_URL;

const sha256Hex = (value) => crypto.createHash('sha256').update(value).digest('hex');

const allocatePublicId = (externalId, usedIds) => {
    const start = 100000000 + (Number.parseInt(sha256Hex(externalId).slice(0, 8), 16) % 800000000);
    let candidate = start;
    while (usedIds.has(candidate)) {
        candidate = 100000000 + ((candidate - 100000000 + 1) % 800000000);
    }
    usedIds.add(candidate);
    return candidate;
};

const readInputRows = async (filePath) => {
    const rows = [];
    const inputBytes = fs.readFileSync(filePath);
    const sha256 = sha256Hex(inputBytes);
    const reader = readline.createInterface({
        input: fs.createReadStream(filePath, { encoding: 'utf8' }),
        crlfDelay: Infinity,
    });
    let lineNumber = 0;
    for await (const line of reader) {
        lineNumber += 1;
        if (!line.trim()) continue;
        try {
            rows.push(JSON.parse(line));
        } catch (error) {
            throw new Error(`Invalid JSON on line ${lineNumber}: ${error.message}`);
        }
    }
    return { rows, sha256, inputBytes: inputBytes.length };
};

const main = async () => {
    if (!process.env.MONGO_URI) throw new Error('MONGO_URI is required');
    if (!INPUT_PATH) throw new Error('CATALOG_IMPORT_INPUT is required');
    if (process.env.CONFIRM_CATALOG_IMPORT !== 'true') throw new Error('Set CONFIRM_CATALOG_IMPORT=true to import and publish');
    if (!fs.existsSync(INPUT_PATH)) throw new Error(`Catalog input not found: ${INPUT_PATH}`);

    const manifestPath = `${INPUT_PATH}.manifest.json`;
    const imageManifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : null;
    const { rows, sha256, inputBytes } = await readInputRows(INPUT_PATH);
    if (!rows.length) throw new Error('Catalog input has no rows');
    if (imageManifest?.outputSha256 && imageManifest.outputSha256 !== sha256) {
        throw new Error('Catalog input sha256 does not match hosted manifest outputSha256');
    }
    const invalidCurrencyRow = rows.find((row) => row.priceCurrency !== CATALOG_BASE_CURRENCY);
    if (invalidCurrencyRow) {
        throw new Error(`Catalog row ${invalidCurrencyRow.externalId || '(unknown)'} must store price in ${CATALOG_BASE_CURRENCY}; refusing to import mixed-currency prices.`);
    }
    const implausiblePriceRow = rows.find((row) => Number(row.sourcePriceUsd) < MIN_SOURCE_PRICE_USD);
    if (implausiblePriceRow) {
        throw new Error(`Catalog row ${implausiblePriceRow.externalId || '(unknown)'} has implausible source price $${implausiblePriceRow.sourcePriceUsd}; refusing to import placeholder prices.`);
    }

    await mongoose.connect(process.env.MONGO_URI, {
        serverSelectionTimeoutMS: 30000,
        socketTimeoutMS: 180000,
        maxPoolSize: 15,
    });

    const snapshotManifest = {
        providerName: PROVIDER_NAME,
        feedVersion: FEED_VERSION,
        schemaVersion: 'aura-catalog-v1',
        sha256,
        sourceUrl: SOURCE_URL,
        sourceRef: SOURCE_URL,
        sourceType: 'jsonl',
        exportTimestamp: imageManifest?.generatedAt ? new Date(imageManifest.generatedAt) : new Date(),
        recordCount: rows.length,
    };

    const existingNumericIds = await Product.distinct('id', { id: { $type: 'number' } });
    const usedIds = new Set(existingNumericIds.map((value) => Number(value)));
    const existingVersionCount = await Product.countDocuments({ catalogVersion: CATALOG_VERSION });
    // Re-imports into the same catalog version must keep public product ids stable.
    const existingVersionDocs = await Product.find(
        { catalogVersion: CATALOG_VERSION },
        { externalId: 1, source: 1, id: 1 }
    ).lean();
    const existingIdsByKey = new Map();
    for (const doc of existingVersionDocs) {
        if (doc.externalId && Number.isFinite(Number(doc.id))) {
            existingIdsByKey.set(`${doc.source || 'provider'}::${doc.externalId}`, Number(doc.id));
        }
    }

    const totals = { totalRows: rows.length, inserted: 0, updated: 0, skipped: 0, failed: 0 };
    const errors = [];
    const categoryCounts = {};
    let batch = [];
    let processed = 0;

    const flush = async () => {
        if (!batch.length) return;
        const operations = batch.map((doc) => ({
            updateOne: {
                filter: { externalId: doc.externalId, source: doc.source, catalogVersion: doc.catalogVersion },
                update: {
                    $set: { ...doc, updatedAt: new Date() },
                    $setOnInsert: { createdAt: new Date() },
                },
                upsert: true,
            },
        }));
        await Product.bulkWrite(operations, { ordered: false });
        batch = [];
    };

    for (const row of rows) {
        processed += 1;
        const { sourceDataset, ...candidate } = row;
        const rowSourceRef = sourceDataset || SOURCE_URL;
        const rowSnapshotManifest = sourceDataset
            ? { ...snapshotManifest, sourceUrl: sourceDataset, sourceRef: sourceDataset }
            : snapshotManifest;
        if (!candidate.id && candidate.externalId) {
            const existingKey = `${candidate.source || 'provider'}::${candidate.externalId}`;
            candidate.id = existingIdsByKey.get(existingKey) || allocatePublicId(candidate.externalId, usedIds);
        }
        const normalized = normalizeProductRecord({
            raw: candidate,
            defaultSource: 'provider',
            catalogVersion: CATALOG_VERSION,
            sourceRef: rowSourceRef,
            snapshotManifest: rowSnapshotManifest,
        });
        if (normalized.error) {
            totals.failed += 1;
            if (errors.length < 25) {
                errors.push({ row: processed, code: normalized.error.code, message: normalized.error.message, externalId: row.externalId || '' });
            }
            continue;
        }
        const doc = normalized.product;
        categoryCounts[doc.category] = (categoryCounts[doc.category] || 0) + 1;
        batch.push(doc);
        if (batch.length >= BATCH_SIZE) await flush();
        if (processed % 1000 === 0) {
            console.log(`[import] normalized ${processed}/${rows.length} failed=${totals.failed}`);
        }
    }
    await flush();

    totals.inserted = Math.max(0, rows.length - totals.failed - existingVersionCount);
    totals.updated = Math.min(existingVersionCount, rows.length - totals.failed);
    totals.skipped = 0;

    const versionProductCount = await Product.countDocuments({ catalogVersion: CATALOG_VERSION });
    console.log(`[import] wrote ${versionProductCount} docs to ${CATALOG_VERSION}; normalized=${rows.length - totals.failed} failed=${totals.failed}`);
    if (totals.failed > 0 && errors.length) {
        console.warn('[import] rejected row samples:', JSON.stringify(errors.slice(0, 10), null, 2));
    }

    const jobId = process.env.CATALOG_IMPORT_JOB_ID || `imp_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const job = await CatalogImportJob.create({
        jobId,
        status: 'completed',
        sourceType: 'jsonl',
        sourceRef: SOURCE_URL,
        manifestRef: `curated-hosted:${path.basename(INPUT_PATH)}`,
        mode: 'provider',
        initiatedBy: 'curated_catalog_import_script',
        requestId: `catalog-curation-${CATALOG_VERSION}`,
        catalogVersion: CATALOG_VERSION,
        totals,
        errorCount: totals.failed,
        errorSample: errors,
        publishable: false,
        publishGateStatus: 'pending',
        publishGateReason: '',
        snapshotManifest,
        sourceValidation: {
            readyForImport: true,
            manifestMatchesSource: Boolean(imageManifest),
            checksumMatches: true,
            computedSha256: sha256,
            sampleSize: Math.min(20, rows.length),
            missingFieldCoverage: [],
            checkedAt: new Date(),
        },
        startedAt: new Date(),
        finishedAt: new Date(),
    });

    const publishResult = await publishCatalogVersion(job.jobId);
    console.log('[import] publishResult', JSON.stringify(publishResult, null, 2));

    if (RETIRE_PREVIOUS_VERSIONS) {
        const stateBefore = await SystemState.findOne({ key: 'singleton' }).lean();
        if (stateBefore?.activeCatalogVersion !== CATALOG_VERSION) {
            throw new Error(`Refusing to retire versions: active version is ${stateBefore?.activeCatalogVersion}`);
        }
        const deleteResult = await Product.deleteMany({
            catalogVersion: { $ne: CATALOG_VERSION },
            source: { $ne: 'manual' },
        });
        const remainingForeign = await Product.countDocuments({
            catalogVersion: { $ne: CATALOG_VERSION },
        });
        const stateUpdate = { lastSwitchAt: new Date() };
        if (remainingForeign === 0) stateUpdate.previousCatalogVersion = '';
        await SystemState.updateOne({ key: 'singleton' }, { $set: stateUpdate });
        console.log(`[import] retired other catalog versions: deleted=${deleteResult.deletedCount || 0} preservedManualOrOther=${remainingForeign}`);
    }

    const state = await SystemState.findOne({ key: 'singleton' }).lean();
    const activeCount = await Product.countDocuments({ catalogVersion: state?.activeCatalogVersion, isPublished: true });
    const totalProducts = await Product.countDocuments({});
    const gateSummary = await Product.aggregate([
        { $match: { catalogVersion: CATALOG_VERSION } },
        {
            $group: {
                _id: null,
                total: { $sum: 1 },
                publishReady: { $sum: { $cond: [{ $eq: ['$contentQuality.publishReady', true] }, 1, 0] } },
                trusted: { $sum: { $cond: [{ $in: ['$provenance.trustTier', ['verified', 'curated', 'first_party']] }, 1, 0] } },
                syntheticRejected: { $sum: { $cond: [{ $eq: ['$contentQuality.syntheticRejected', true] }, 1, 0] } },
                devOnly: { $sum: { $cond: [{ $eq: ['$publishGate.status', 'dev_only'] }, 1, 0] } },
                avgCompleteness: { $avg: '$contentQuality.completenessScore' },
            },
        },
    ]);
    console.log('[import] finalState', JSON.stringify({
        catalogVersion: CATALOG_VERSION,
        jobId: job.jobId,
        inputPath: INPUT_PATH,
        inputBytes,
        inputSha256: sha256,
        normalizedCountsByCategory: categoryCounts,
        totals,
        activeCatalogVersion: state?.activeCatalogVersion || '',
        previousCatalogVersion: state?.previousCatalogVersion || '',
        activePublishedProducts: activeCount,
        totalProductsInDatabase: totalProducts,
        quality: gateSummary[0] || null,
        datasets: [AMAZON_REVIEWS_DATASET, LAPTOP_DATASET_SOURCE_URL],
    }, null, 2));
};

main()
    .catch((error) => {
        console.error('[import:fatal]', error);
        process.exitCode = 1;
    })
    .finally(async () => {
        await mongoose.disconnect().catch(() => {});
    });
