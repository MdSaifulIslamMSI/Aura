const {
    buildTitleBackfillUpdate,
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

    test('leaves clean products and empty cleaned titles untouched', () => {
        expect(buildTitleBackfillUpdate({ title: 'Samsung Galaxy S24' })).toBeNull();
        expect(buildTitleBackfillUpdate({
            title: 'Mumbai Skyline Select 00001-1',
        })).toBeNull();
    });
});
