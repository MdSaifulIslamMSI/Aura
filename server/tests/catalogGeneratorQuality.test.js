const {
    buildEditionMetadata,
    parseCsvLine,
    toProductDocument,
} = require('../generateCatalog');
const { hasSyntheticTitleSuffix } = require('../services/catalog/normalizer');

const sampleRow = {
    OrderID: 'ORD-1001',
    Product: 'Galaxy S24 Smartphone',
    Brand: 'Samsung',
    Category: 'Electronics',
    Platform: 'Amazon',
    City: 'Mumbai',
    Quantity: '2',
    Price: '79999',
    Rating: '4.4',
    Reviews: '120',
    OrderDate: '2025-01-01',
};

describe('catalog generator: product identity comes from the source row', () => {
    test('variant 0 keeps the source product name and brand', () => {
        const doc = toProductDocument({ row: sampleRow, rowNumber: 1, variantIndex: 0 });

        expect(doc.displayTitle).toBe('Samsung Galaxy S24 Smartphone');
        expect(doc.title).toBe('Samsung Galaxy S24 Smartphone');
        expect(doc.brand).toBe('Samsung');
        expect(doc.category).toBe('Mobiles');
        expect(hasSyntheticTitleSuffix(doc.title)).toBe(false);
        expect(doc.titleKey).toBe('samsung galaxy s24 smartphone');
    });

    test('no variant title carries the legacy synthetic suffix', () => {
        for (let variantIndex = 0; variantIndex < 5; variantIndex += 1) {
            const doc = toProductDocument({ row: sampleRow, rowNumber: 7, variantIndex });
            expect(hasSyntheticTitleSuffix(doc.title)).toBe(false);
            expect(hasSyntheticTitleSuffix(doc.displayTitle)).toBe(false);
            expect(doc.title).not.toMatch(/\d{4,8}-\d{1,3}$/);
            expect(doc.title.length).toBeGreaterThan(0);
        }
    });

    test('edition metadata is preserved in provenance instead of title text', () => {
        const doc = toProductDocument({ row: sampleRow, rowNumber: 1, variantIndex: 0 });
        const edition = buildEditionMetadata({ row: sampleRow, rowNumber: 1, variantIndex: 0 });

        expect(edition).toMatchObject({
            city: 'Mumbai',
            editionCode: '00001-1',
        });
        expect(edition.tag).toBe('Mumbai Skyline Select 00001-1');
        expect(doc.provenance.editionTag).toBe(edition.tag);
        expect(doc.title).not.toContain(edition.editionCode);
        expect(doc.title).not.toContain('Skyline');
    });

    test('highlights report only recorded fields', () => {
        const doc = toProductDocument({ row: sampleRow, rowNumber: 1, variantIndex: 0 });

        expect(doc.highlights).toEqual([
            'Category: Mobiles',
            'Marketplace: Amazon',
            'Order city: Mumbai',
            '2 units recorded',
            'Rated 4.4 out of 5',
            '120 customer reviews',
        ]);
        expect(doc.highlights.join(' ')).not.toMatch(/premium|best|top-rated/i);
    });
});

describe('catalog generator: csv parsing and metadata helpers', () => {
    test('parseCsvLine handles quoted fields and escaped quotes', () => {
        expect(parseCsvLine('ORD-1,"Phone, Pro",Samsung,"5.5"" display"'))
            .toEqual(['ORD-1', 'Phone, Pro', 'Samsung', '5.5" display']);
    });

    test('buildEditionMetadata collapses whitespace in the city', () => {
        const edition = buildEditionMetadata({
            row: { ...sampleRow, City: '  New   Delhi ' },
            rowNumber: 12,
            variantIndex: 2,
        });

        expect(edition.city).toBe('New Delhi');
        expect(edition.editionCode).toBe('00012-3');
        expect(edition.tag.startsWith('New Delhi ')).toBe(true);
        expect(edition.tag.endsWith(' 00012-3')).toBe(true);
    });
});
