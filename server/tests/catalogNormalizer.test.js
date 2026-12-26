const {
    buildSearchText,
    extractSyntheticEditionTag,
    hasSyntheticTitleSuffix,
    hasSyntheticTitleSuffixInText,
    normalizeAdCampaign,
    normalizeProductRecord,
    normalizeSpecifications,
    detectCatalogSourceType,
    normalizeCategory,
    sanitizeProductTitle,
    sanitizeProductTitleFields,
    sanitizeSyntheticTitleText,
    PLACEHOLDER_IMAGE_PATTERNS,
} = require('../services/catalog/normalizer');

describe('catalog normalizer: buildSearchText', () => {
    test('joins the searchable fields and skips empty ones', () => {
        const text = buildSearchText({
            title: 'Aura Phone',
            brand: 'Aura',
            category: 'Mobiles',
            description: '',
            highlights: ['5G', 'AMOLED'],
            specifications: [{ key: 'RAM', value: '8GB' }],
        });
        expect(text).toBe('Aura Phone | Aura | Mobiles | 5G AMOLED | RAM 8GB');
    });

    test('tolerates missing collections', () => {
        expect(buildSearchText({ title: 'X' })).toBe('X');
        expect(buildSearchText({})).toBe('');
    });
});

describe('catalog normalizer: normalizeSpecifications', () => {
    test('accepts object maps and converts them to key/value pairs', () => {
        expect(normalizeSpecifications({ RAM: '8GB', Color: 'Black' })).toEqual([
            { key: 'RAM', value: '8GB' },
            { key: 'Color', value: 'Black' },
        ]);
    });

    test('drops empty entries and deduplicates case-insensitively', () => {
        const specs = normalizeSpecifications([
            { key: 'RAM', value: '8GB' },
            { name: 'ram', value: '8GB' },
            { key: '', value: 'orphan' },
            { key: 'Color', value: '' },
            { key: 'RAM', value: '12GB' },
        ]);
        expect(specs).toEqual([
            { key: 'RAM', value: '8GB' },
            { key: 'RAM', value: '12GB' },
        ]);
    });

    test('caps the output at 30 specs', () => {
        const specs = normalizeSpecifications(
            Array.from({ length: 40 }, (_, i) => ({ key: 'k' + i, value: 'v' + i }))
        );
        expect(specs).toHaveLength(30);
    });

    test('returns an empty list for non-array non-object input', () => {
        expect(normalizeSpecifications('junk')).toEqual([]);
        expect(normalizeSpecifications()).toEqual([]);
    });
});

describe('catalog normalizer: detectCatalogSourceType', () => {
    test('maps manual to first_party and provider to provider', () => {
        expect(detectCatalogSourceType({ source: 'manual' })).toBe('first_party');
        expect(detectCatalogSourceType({ source: 'provider', sourceRef: 'https://vendor/api' })).toBe('provider');
    });

    test('flags dev-seed references regardless of declared source', () => {
        expect(detectCatalogSourceType({ source: 'batch', sourceRef: 's3://data/catalog_1m.jsonl' })).toBe('dev_seed');
        expect(detectCatalogSourceType({ source: 'batch', sourceRef: 'demo_catalog_2026.json' })).toBe('dev_seed');
        expect(detectCatalogSourceType({ source: 'batch', sourceRef: 'synthetic_catalog.tar' })).toBe('dev_seed');
    });

    test('defaults to batch and reports unknown for unrecognized sources', () => {
        expect(detectCatalogSourceType({})).toBe('batch');
        expect(detectCatalogSourceType({ source: 'partner_feed', sourceRef: 'x.csv' })).toBe('unknown');
    });
});

describe('catalog normalizer: normalizeAdCampaign', () => {
    test('returns a safe inactive default for non-object input', () => {
        const campaign = normalizeAdCampaign('nope');
        expect(campaign).toMatchObject({ isSponsored: false, status: 'inactive', placement: 'all' });
    });

    test('clamps priority, cpc bid, and budgets into valid ranges', () => {
        const campaign = normalizeAdCampaign({
            isSponsored: true,
            priority: 500,
            cpcBid: -5,
            budgetTotal: 999999999,
            budgetSpent: -10,
        });
        expect(campaign.priority).toBe(100);
        expect(campaign.cpcBid).toBe(0);
        expect(campaign.budgetTotal).toBe(100000000);
        expect(campaign.budgetSpent).toBe(0);
    });

    test('rejects invalid or inverted date windows', () => {
        const invalid = normalizeAdCampaign({ startsAt: 'not-a-date', endsAt: '2026-01-01' });
        expect(invalid.isSponsored).toBe(false);

        const inverted = normalizeAdCampaign({ startsAt: '2026-02-01', endsAt: '2026-01-01' });
        expect(inverted.isSponsored).toBe(false);
    });

    test(' whitelists the campaign status', () => {
        expect(normalizeAdCampaign({ status: 'active' }).status).toBe('active');
        expect(normalizeAdCampaign({ status: 'bogus' }).status).toBe('inactive');
    });
});

describe('catalog normalizer: normalizeCategory and placeholders', () => {
    test('passes through unknown categories and normalizes empty to empty', () => {
        expect(normalizeCategory('')).toBe('');
        expect(typeof normalizeCategory('Misc')).toBe('string');
        expect(normalizeCategory('Misc').length).toBeGreaterThan(0);
    });

    test('classifies known placeholder image hosts', () => {
        expect(PLACEHOLDER_IMAGE_PATTERNS.some((p) => p.test('https://via.placeholder.com/600x600'))).toBe(true);
        expect(PLACEHOLDER_IMAGE_PATTERNS.some((p) => p.test('https://picsum.photos/200'))).toBe(true);
        expect(PLACEHOLDER_IMAGE_PATTERNS.some((p) => p.test('https://placehold.co/600x600'))).toBe(true);
        expect(PLACEHOLDER_IMAGE_PATTERNS.some((p) => p.test('https://dummyimage.com/600x400'))).toBe(true);
        expect(PLACEHOLDER_IMAGE_PATTERNS.some((p) => p.test('https://cdn.aura.dev/img/phone.jpg'))).toBe(false);
    });
});

describe('catalog normalizer: synthetic title suffix cleanup', () => {
    test('strips legacy "<City> <Collection> <Style> <NNNNN-V>" suffixes', () => {
        expect(sanitizeProductTitle('Samsung Galaxy S24 Mumbai Skyline Select 00001-1')).toBe('Samsung Galaxy S24');
        expect(sanitizeProductTitle('Aura Desk Lamp New Delhi Luxe Collective   00012-3')).toBe('Aura Desk Lamp');
        expect(sanitizeProductTitle('Noise Cancelling Headphones Pune Pulse Signature 09876-5 (preview)'))
            .toBe('Noise Cancelling Headphones Pune Pulse Signature 09876-5 (preview)');
    });

    test('removes repeated suffixes and trailing separators', () => {
        expect(sanitizeProductTitle('Aura Runner - Mumbai Skyline Select 00001-1 Delhi Luxe Studio 00002-2'))
            .toBe('Aura Runner');
    });

    test('strips legacy nested batch suffixes including platform and C-prefixed codes', () => {
        expect(sanitizeProductTitle(
            'Vintage Book Cover Casablanca Skyline Signature 00005-5 Casablanca Summit Prime Souq C00054-5'
        )).toBe('Vintage Book Cover');
        expect(sanitizeProductTitle(
            'iPhone 12 Silicone Case With MagSafe Plum Riyadh Latitude Prime 00010-3 Riyadh Summit Prime Jumia C00102-3'
        )).toBe('iPhone 12 Silicone Case With MagSafe Plum');
        expect(sanitizeProductTitle(
            'Aura Desk Lamp New Delhi Luxe Collective 00012-3 New Delhi Luxe Collective Amazon C00012-3'
        )).toBe('Aura Desk Lamp');
        expect(hasSyntheticTitleSuffix(
            'Vintage Book Cover Casablanca Skyline Signature 00005-5 Casablanca Summit Prime Souq C00054-5'
        )).toBe(true);
    });

    test('extracts and sanitizes inline synthetic suffixes in legacy prose', () => {
        const doubleTitle = 'Vintage Book Cover Casablanca Skyline Signature 00005-5 Casablanca Summit Prime Souq C00054-5';
        const description = 'Vintage Book Cover Casablanca Skyline Signature 00005-5 by Aura Living is curated for home decor.';

        expect(extractSyntheticEditionTag(doubleTitle)).toBe('Casablanca Skyline Signature 00005-5');
        expect(extractSyntheticEditionTag('Vintage Book Cover')).toBeNull();
        expect(hasSyntheticTitleSuffixInText(description)).toBe(true);
        expect(sanitizeSyntheticTitleText(description))
            .toBe('Vintage Book Cover by Aura Living is curated for home decor.');
        expect(hasSyntheticTitleSuffixInText('Vintage Book Cover by Aura Living is curated for home decor.'))
            .toBe(false);
    });

    test('leaves genuine product names untouched', () => {
        const untouched = [
            'Samsung Galaxy S24 Ultra',
            'Sony WH-1000XM5 2024',
            'Aura Runner Pro',
            'Apple iPhone 15 (Blue, 128 GB)',
        ];
        for (const title of untouched) {
            expect(sanitizeProductTitle(title)).toBe(title);
            expect(hasSyntheticTitleSuffix(title)).toBe(false);
        }
    });

    test('detects synthetic suffix without mutating the title', () => {
        expect(hasSyntheticTitleSuffix('Aura Lamp Mumbai Skyline Select 00001-1')).toBe(true);
        expect(hasSyntheticTitleSuffix('  Aura   Lamp  Mumbai  Skyline  Select  00001-1  ')).toBe(true);
    });

    test('normalizeProductRecord stores the cleaned title and title key', () => {
        const result = normalizeProductRecord({
            raw: {
                title: 'Aura Desk Lamp Mumbai Skyline Select 00012-3',
                brand: 'Aura Living',
                category: 'Home & Kitchen',
                price: 1499,
                description: 'A grounded, factual catalog description for a desk lamp used in daily workspace setups.',
                warranty: '6 month home care coverage',
                stock: 4,
            },
            defaultSource: 'batch',
            catalogVersion: 'test-version',
            sourceRef: 'server/data/catalog_snapshot.jsonl',
        });

        expect(result.error).toBeUndefined();
        expect(result.product.title).toBe('Aura Desk Lamp');
        expect(result.product.titleKey).toBe('aura desk lamp');
    });

    test('normalizeProductRecord rejects titles that become empty after cleanup', () => {
        for (const title of ['Mumbai Skyline Select 00001-1', 'A Mumbai Skyline Select 00001-1']) {
            const result = normalizeProductRecord({
                raw: { title, price: 100, category: 'Home & Kitchen' },
                defaultSource: 'batch',
                catalogVersion: 'test-version',
            });
            expect(result.error?.code).toBe('INVALID_TITLE');
            expect(result.product).toBeUndefined();
        }
    });

    test('sanitizeProductTitleFields cleans legacy public responses without mutating input', () => {
        const legacy = {
            id: 1,
            title: 'Airpods Max Silver Riyadh Pulse Collective 05179-1',
            displayTitle: 'Airpods Max Silver Riyadh Pulse Collective 05179-1',
            brand: 'Apple',
        };
        const cleaned = sanitizeProductTitleFields(legacy);

        expect(cleaned).not.toBe(legacy);
        expect(cleaned.title).toBe('Airpods Max Silver');
        expect(cleaned.displayTitle).toBe('Airpods Max Silver');
        expect(cleaned.brand).toBe('Apple');
        expect(legacy.title).toBe('Airpods Max Silver Riyadh Pulse Collective 05179-1');

        const clean = { title: 'Samsung Galaxy S24', displayTitle: 'Samsung Galaxy S24' };
        expect(sanitizeProductTitleFields(clean)).toBe(clean);
    });

    test('sanitizeProductTitleFields cleans nested titles and legacy description prose', () => {
        const legacy = {
            id: 2,
            title: 'Vintage Book Cover Casablanca Skyline Signature 00005-5 Casablanca Summit Prime Souq C00054-5',
            displayTitle: 'Vintage Book Cover Casablanca Skyline Signature 00005-5',
            description: 'Vintage Book Cover Casablanca Skyline Signature 00005-5 by Aura Living is curated for home decor.',
        };
        const cleaned = sanitizeProductTitleFields(legacy);

        expect(cleaned.title).toBe('Vintage Book Cover');
        expect(cleaned.displayTitle).toBe('Vintage Book Cover');
        expect(cleaned.description).toBe('Vintage Book Cover by Aura Living is curated for home decor.');
        expect(legacy.title).toContain('Casablanca Skyline Signature 00005-5');
        expect(legacy.description).toContain('Casablanca Skyline Signature 00005-5');

        const descriptionOnly = {
            id: 3,
            title: 'Vintage Book Cover',
            displayTitle: 'Vintage Book Cover',
            description: 'Vintage Book Cover Casablanca Skyline Signature 00005-5 by Aura Living is curated for home decor.',
        };
        expect(sanitizeProductTitleFields(descriptionOnly).description)
            .toBe('Vintage Book Cover by Aura Living is curated for home decor.');
    });
});