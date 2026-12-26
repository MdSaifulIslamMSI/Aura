require('dotenv').config();
const mongoose = require('mongoose');
const Product = require('../models/Product');
const {
    buildSearchText,
    extractSyntheticEditionTag,
    hasSyntheticTitleSuffix,
    hasSyntheticTitleSuffixInText,
    sanitizeProductTitle,
    sanitizeSyntheticTitleText,
} = require('../services/catalog/normalizer');

// Older catalog generator runs appended a synthetic
// "<City> <Collection> <Style> NNNNN-V" suffix to every displayTitle and an
// outer "<City> <Collection> <Style> <Platform> C<NNNNN>-V" batch suffix to
// title. The generator and ingestion path no longer produce them, and the read
// path strips them for display. This script rewrites stored title,
// displayTitle, description, titleKey, and searchText fields, and preserves the
// edition metadata in provenance.editionTag, so search, exact lookups, and index
// queries stop seeing synthetic text too.
//
// Dry-run by default: pass --apply to write. Run with a backup/snapshot in place.

const BATCH_SIZE = 500;

const parseArgs = (argv = []) => {
    const options = { apply: false, batchSize: BATCH_SIZE, sampleLimit: 20 };
    for (const token of argv) {
        if (token === '--apply') {
            options.apply = true;
        } else if (token.startsWith('--batch-size=')) {
            const parsed = Number(token.split('=')[1]);
            if (Number.isInteger(parsed) && parsed > 0) options.batchSize = parsed;
        } else if (token.startsWith('--sample-limit=')) {
            const parsed = Number(token.split('=')[1]);
            if (Number.isInteger(parsed) && parsed >= 0) options.sampleLimit = parsed;
        } else if (token === '--help' || token === '-h') {
            options.help = true;
        } else if (token.startsWith('--')) {
            throw new Error(`Unknown option: ${token}`);
        }
    }
    return options;
};

const buildTitleBackfillUpdate = (product) => {
    if (!product || typeof product !== 'object') return null;
    const titleDirty = typeof product.title === 'string' && hasSyntheticTitleSuffix(product.title);
    const displayDirty = typeof product.displayTitle === 'string' && hasSyntheticTitleSuffix(product.displayTitle);
    const descriptionDirty = typeof product.description === 'string'
        && hasSyntheticTitleSuffixInText(product.description);
    if (!titleDirty && !displayDirty && !descriptionDirty) return null;

    const title = titleDirty ? sanitizeProductTitle(product.title) : product.title;
    if (!title || title.length < 2) return null;

    const displayTitle = displayDirty
        ? sanitizeProductTitle(product.displayTitle)
        : (product.displayTitle || title);
    const description = descriptionDirty
        ? sanitizeSyntheticTitleText(product.description)
        : product.description;
    const nextTitleKey = Product.normalizeTitleKey(title);
    const nextSearchText = buildSearchText({
        title,
        brand: product.brand || '',
        category: product.category || '',
        description: description || '',
        highlights: Array.isArray(product.highlights) ? product.highlights : [],
        specifications: product.specifications || {},
    });
    const editionTag = product?.provenance?.editionTag
        || extractSyntheticEditionTag(product.displayTitle || product.title || '');

    return {
        title,
        ...(product.displayTitle !== undefined ? { displayTitle: displayTitle || title } : {}),
        ...(descriptionDirty ? { description } : {}),
        ...(editionTag && !product?.provenance?.editionTag
            ? { 'provenance.editionTag': editionTag }
            : {}),
        titleKey: nextTitleKey,
        searchText: nextSearchText,
    };
};

const formatBackfillSample = (sample = {}) => {
    let line = `  ${sample.id}: "${sample.from}" -> "${sample.to}"`;
    const displayChanged = sample.displayTitleFrom
        && sample.displayTitleTo
        && sample.displayTitleFrom !== sample.displayTitleTo
        && (sample.displayTitleFrom !== sample.from || sample.displayTitleTo !== sample.to);
    if (displayChanged) {
        line += ` (displayTitle "${sample.displayTitleFrom}" -> "${sample.displayTitleTo}")`;
    }
    if (sample.descriptionCleaned) {
        line += ' (description cleaned)';
    }
    if (sample.editionTag) {
        line += ` [editionTag="${sample.editionTag}"]`;
    }
    return line;
};

const run = async (options) => {
    if (!process.env.MONGO_URI) {
        throw new Error('MONGO_URI is required');
    }

    await mongoose.connect(process.env.MONGO_URI);
    console.log(`[backfill_catalog_titles] mode=${options.apply ? 'APPLY' : 'DRY-RUN'}`);

    const cursor = Product.find({}, {
        _id: 1,
        title: 1,
        displayTitle: 1,
        brand: 1,
        category: 1,
        description: 1,
        highlights: 1,
        specifications: 1,
        provenance: 1,
    }).lean().cursor();

    let scanned = 0;
    let matched = 0;
    let updated = 0;
    let skipped = 0;
    const operations = [];
    const samples = [];

    for await (const product of cursor) {
        scanned += 1;
        const update = buildTitleBackfillUpdate(product);
        if (!update) continue;

        matched += 1;
        if (samples.length < options.sampleLimit) {
            samples.push({
                id: String(product._id),
                from: product.title,
                to: update.title,
                displayTitleFrom: product.displayTitle || '',
                displayTitleTo: update.displayTitle || '',
                descriptionCleaned: Object.prototype.hasOwnProperty.call(update, 'description'),
                editionTag: update['provenance.editionTag'] || null,
            });
        }

        if (!options.apply) continue;

        operations.push({
            updateOne: {
                filter: { _id: product._id },
                update: { $set: update },
            },
        });

        if (operations.length >= options.batchSize) {
            const result = await Product.bulkWrite(operations, { ordered: false });
            updated += Number(result.modifiedCount || 0);
            operations.length = 0;
        }
    }

    if (options.apply && operations.length > 0) {
        const result = await Product.bulkWrite(operations, { ordered: false });
        updated += Number(result.modifiedCount || 0);
    }

    for (const sample of samples) {
        console.log(formatBackfillSample(sample));
    }

    if (options.apply) {
        updated = Math.max(0, updated);
        skipped = matched - updated;
    }

    console.log(JSON.stringify({
        mode: options.apply ? 'apply' : 'dry-run',
        scanned,
        matched,
        updated,
        skipped,
    }));

    await mongoose.disconnect();
    return { scanned, matched, updated, skipped };
};

module.exports = {
    buildTitleBackfillUpdate,
    formatBackfillSample,
    parseArgs,
    run,
};

if (require.main === module) {
    const options = parseArgs(process.argv.slice(2));
    if (options.help) {
        console.log('Usage: node scripts/backfill_catalog_titles.js [--apply] [--batch-size=500] [--sample-limit=20]');
        process.exit(0);
    }

    run(options).catch(async (error) => {
        console.error('[backfill_catalog_titles] failed:', error.message);
        try {
            await mongoose.disconnect();
        } catch {
            // ignore disconnect errors on failure path
        }
        process.exit(1);
    });
}
