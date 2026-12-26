const { buildProductIndexText, __testables } = require('../services/ai/localProductVectorIndexService');

describe('localProductVectorIndexService helpers', () => {
    test('normalizeRetrievalFilters keeps valid filters and swaps inverted price bounds', () => {
        expect(__testables.normalizeRetrievalFilters({
            category: "Men's Fashion",
            brand: 'Dell',
            minPrice: 5000,
            maxPrice: 2000,
            minRating: 4.7,
            inStock: true,
            sortBy: 'price_asc',
        })).toEqual({
            category: "Men's Fashion",
            brand: 'Dell',
            minPrice: 2000,
            maxPrice: 5000,
            minRating: 4.7,
            inStock: true,
            sortBy: 'price_asc',
            requiredTerms: [],
        });
    });

    test('matchesProductFilters enforces budget, stock, rating, category, and required term constraints', () => {
        expect(__testables.matchesProductFilters({
            category: "Men's Fashion",
            brand: 'Dell',
            price: 1799,
            stock: 8,
            rating: 4.4,
            description: 'Blue cotton shirt with 16 GB smart spec badge',
        }, {
            category: "Men's Fashion",
            brand: 'Dell',
            maxPrice: 2000,
            minRating: 4,
            inStock: true,
            requiredTerms: ['blue', '16 gb'],
        })).toBe(true);

        expect(__testables.matchesProductFilters({
            category: "Men's Fashion",
            brand: 'Dell',
            price: 3200,
            stock: 0,
            rating: 3.8,
            description: 'Red shirt',
        }, {
            category: "Men's Fashion",
            brand: 'Dell',
            maxPrice: 2000,
            minRating: 4,
            inStock: true,
            requiredTerms: ['blue'],
        })).toBe(false);
    });

    test('excludeTitlePattern keeps accessory titles out of filtered retrieval', () => {
        const filters = {
            category: 'Mobiles',
            maxPrice: 30000,
            excludeTitlePattern: /\b(chargers?|cases?|watch(?:es)?)\b/i,
        };

        expect(__testables.matchesProductFilters({
            title: 'iPhone Charger',
            category: 'Mobiles',
            price: 1499,
            stock: 8,
            rating: 4.4,
        }, filters)).toBe(false);
        expect(__testables.matchesProductFilters({
            title: 'Galaxy Watch Active 2',
            category: 'Mobiles',
            price: 12999,
            stock: 2,
            rating: 4.1,
        }, filters)).toBe(false);
        expect(__testables.matchesProductFilters({
            title: 'Galaxy S10',
            category: 'Mobiles',
            price: 15999,
            stock: 4,
            rating: 4.5,
        }, filters)).toBe(true);

        const query = __testables.buildMongoFilterQuery(filters);
        expect(query.$and.some((clause) => (
            Array.isArray(clause.$and)
            && clause.$and.some((inner) => inner?.title?.$not instanceof RegExp)
        ))).toBe(true);
    });

    test('keywordScore uses token matches instead of substring matches', () => {
        expect(__testables.keywordScore('phone', {
            title: 'iPhone Charger',
            category: 'Mobiles',
        })).toBe(0);

        expect(__testables.keywordScore('phone', {
            title: 'Android Phone',
            category: 'Mobiles',
        })).toBeGreaterThan(0);

        expect(__testables.keywordScore('gaming laptop 8 gb', {
            title: 'Gaming Laptop',
            specifications: [{ key: 'Memory', value: '8GB' }],
        })).toBe(1);
    });

    test('buildMongoFilterQuery searches rich catalog fields and normalizes compact specification units', () => {
        const query = __testables.buildMongoFilterQuery({
            requiredTerms: ['8 gb'],
        });
        const requiredTermClause = query.$and.find((clause) => Array.isArray(clause.$or));
        const fields = requiredTermClause.$or.map((clause) => Object.keys(clause)[0]);

        expect(fields).toEqual(expect.arrayContaining([
            'title',
            'displayTitle',
            'subCategory',
            'highlights',
            'specifications.key',
            'specifications.value',
        ]));
        expect(requiredTermClause.$or.find((clause) => clause['specifications.value'])['specifications.value'].test('8GB')).toBe(true);
    });

    test('sortRetrievedResults honors explicit sort preferences over raw score order', () => {
        const results = [
            { product: { id: 1, price: 14000, rating: 4.2, ratingCount: 10 }, score: 0.95 },
            { product: { id: 2, price: 9000, rating: 4.8, ratingCount: 22 }, score: 0.85 },
            { product: { id: 3, price: 11000, rating: 4.6, ratingCount: 30 }, score: 0.9 },
        ];

        expect(__testables.sortRetrievedResults(results, { sortBy: 'rating_desc' }).map((entry) => entry.product.id)).toEqual([2, 3, 1]);
        expect(__testables.sortRetrievedResults(results, { sortBy: 'price_asc' }).map((entry) => entry.product.id)).toEqual([2, 3, 1]);
    });

    test('index text and keyword scoring strip legacy synthetic titles and descriptions', () => {
        const dirty = {
            id: 101,
            title: 'Vintage Book Cover Casablanca Skyline Signature 00005-5 Casablanca Summit Prime Souq C00054-5',
            displayTitle: 'Vintage Book Cover Casablanca Skyline Signature 00005-5',
            description: 'Vintage Book Cover Casablanca Skyline Signature 00005-5 by Aura Living is curated for home decor.',
            brand: 'Aura Living',
            category: 'Home',
        };

        const indexed = buildProductIndexText(dirty);
        expect(indexed).toContain('Vintage Book Cover');
        expect(indexed).toContain('Vintage Book Cover by Aura Living is curated for home decor.');
        expect(indexed).not.toMatch(/Skyline|C00054-5|Casablanca/);
        expect(__testables.keywordScore('casablanca skyline', dirty)).toBe(0);
        expect(__testables.keywordScore('vintage book cover', dirty)).toBeGreaterThan(0);
    });
});
