const {
    buildTitleBackfillUpdate,
    formatBackfillSample,
    parseArgs,
} = require('../scripts/backfill_catalog_titles');

describe('catalog title backfill helpers', () => {
    test('defaults to dry-run and parses explicit apply flags', () => {
        expect(parseArgs([])).toEqual({ apply: false, batchSize: 500, sampleLimit: 20 });
        expect(parseArgs(['--apply', '--batch-size=100', '--sample-limit=5'])).toEqual({
            apply: true,
            batchSize: 100,
            sampleLimit: 5,
        });
        expect(() => parseArgs(['--nope'])).toThrow('Unknown option');
    });

    test('rewrites title, titleKey, and searchText for synthetic legacy titles', () => {
        const update = buildTitleBackfillUpdate({
            _id: 'p1',
            title: 'Airpods Max Silver Riyadh Pulse Collective 05179-1',
            displayTitle: 'Airpods Max Silver Riyadh Pulse Collective 05179-1',
            brand: 'Apple',
            category: 'Electronics',
            description: 'Wireless headphones.',
            highlights: ['Noise cancelling'],
            specifications: { Color: 'Silver' },
        });

        expect(update.title).toBe('Airpods Max Silver');
        expect(update.displayTitle).toBe('Airpods Max Silver');
        expect(update.titleKey).toBe('airpods max silver');
        expect(update.searchText).toContain('Airpods Max Silver');
        expect(update.searchText).not.toContain('Collective');
        expect(update.searchText).not.toMatch(/05179-1/);
    });

    test('cleans legacy double-suffix titles, descriptions, and preserves edition metadata', () => {
        const update = buildTitleBackfillUpdate({
            _id: 'p2',
            title: 'Vintage Book Cover Casablanca Skyline Signature 00005-5 Casablanca Summit Prime Souq C00054-5',
            displayTitle: 'Vintage Book Cover Casablanca Skyline Signature 00005-5',
            description: 'Vintage Book Cover Casablanca Skyline Signature 00005-5 by Aura Living is curated for home decor.',
            brand: 'Aura Living',
            category: 'Home & Kitchen',
            highlights: ['Marketplace: Souq'],
            specifications: [{ key: 'Demand City', value: 'Casablanca' }],
        });

        expect(update.title).toBe('Vintage Book Cover');
        expect(update.displayTitle).toBe('Vintage Book Cover');
        expect(update.description).toBe('Vintage Book Cover by Aura Living is curated for home decor.');
        expect(update.titleKey).toBe('vintage book cover');
        expect(update['provenance.editionTag']).toBe('Casablanca Skyline Signature 00005-5');
        expect(update.searchText).toContain('Vintage Book Cover');
        expect(update.searchText).not.toContain('C00054-5');
        expect(update.searchText).not.toContain('Skyline');
    });

    test('formats dry-run samples with title, displayTitle, description, and edition transitions', () => {
        const line = formatBackfillSample({
            id: 'p2',
            from: 'Vintage Book Cover Casablanca Skyline Signature 00005-5 Casablanca Summit Prime Souq C00054-5',
            to: 'Vintage Book Cover',
            displayTitleFrom: 'Vintage Book Cover Casablanca Skyline Signature 00005-5',
            displayTitleTo: 'Vintage Book Cover',
            descriptionCleaned: true,
            editionTag: 'Casablanca Skyline Signature 00005-5',
        });

        expect(line).toContain('"Vintage Book Cover Casablanca Skyline Signature 00005-5 Casablanca Summit Prime Souq C00054-5" -> "Vintage Book Cover"');
        expect(line).toContain('(displayTitle "Vintage Book Cover Casablanca Skyline Signature 00005-5" -> "Vintage Book Cover")');
        expect(line).toContain('(description cleaned)');
        expect(line).toContain('[editionTag="Casablanca Skyline Signature 00005-5"]');

        const singleSuffix = formatBackfillSample({
            id: 'p1',
            from: 'Airpods Max Silver Riyadh Pulse Collective 05179-1',
            to: 'Airpods Max Silver',
            displayTitleFrom: 'Airpods Max Silver Riyadh Pulse Collective 05179-1',
            displayTitleTo: 'Airpods Max Silver',
        });
        expect(singleSuffix).not.toContain('displayTitle');
    });

    test('cleans description-only legacy rows and leaves clean products untouched', () => {
        const update = buildTitleBackfillUpdate({
            _id: 'p3',
            title: 'Vintage Book Cover',
            displayTitle: 'Vintage Book Cover',
            description: 'Vintage Book Cover Casablanca Skyline Signature 00005-5 by Aura Living is curated for home decor.',
            brand: 'Aura Living',
            category: 'Home & Kitchen',
        });

        expect(update.title).toBe('Vintage Book Cover');
        expect(update.description).toBe('Vintage Book Cover by Aura Living is curated for home decor.');

        expect(buildTitleBackfillUpdate({ title: 'Samsung Galaxy S24' })).toBeNull();
        expect(buildTitleBackfillUpdate({
            title: 'Mumbai Skyline Select 00001-1',
        })).toBeNull();
    });
});
