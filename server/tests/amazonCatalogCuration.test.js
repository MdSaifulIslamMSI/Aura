'use strict';

const {
    AMAZON_REVIEWS_SOURCE_URL,
    LAPTOP_DATASET_SOURCE_URL,
    MIN_SOURCE_PRICE_USD,
    buildCuratedCandidate,
    classifyAmazonCategory,
    cleanText,
    convertUsdPriceToInr,
    extractHighlights,
    extractSpecifications,
    isMobileDeviceSubcategory,
    normalizePublisher,
    parsePrice,
    pickImageUrl,
} = require('../scripts/lib/amazonCatalogCuration');
const { normalizeProductRecord } = require('../services/catalog/normalizer');
const { resolveRelevanceTier } = require('../utils/catalogRelevance');

const makeRecord = (overrides = {}) => ({
    parent_asin: 'B0BYBG1PPD',
    title: 'Gateway 15.6" FHD Ultra Slim Budget Notebook, Intel Pentium, 4GB RAM, 128GB Storage',
    average_rating: 4.1,
    rating_number: 15,
    features: [
        '15.6" FHD IPS display with narrow bezels for clear everyday viewing.',
        'Intel Pentium processor with 4GB RAM and fast 128GB storage.',
    ],
    description: '<p>Built for everyday work and study, this Gateway notebook pairs a bright 15.6-inch FHD display with an Intel Pentium processor, 4GB of memory, and 128GB of storage.</p>',
    price: '189.99',
    images: [{ hi_res: 'https://m.media-amazon.com/images/I/61YO0u4-21L._AC_SL1500_.jpg' }],
    store: 'Gateway',
    categories: ['Electronics', 'Computers & Accessories', 'Computers & Tablets', 'Laptops', 'Traditional Laptops'],
    details: {
        'Standing screen display size': '15.6 Inches',
        'Max Screen Resolution': '1920 x 1080 Pixels',
        Processor: '3.1 GHz pentium',
        RAM: '4 GB DDR4',
        'Hard Drive': '128 GB eMMC',
        Brand: 'Gateway',
    },
    ...overrides,
});

describe('amazonCatalogCuration helpers', () => {
    test('cleanText strips markup, decodes entities and collapses whitespace', () => {
        expect(cleanText('<p>Hello&nbsp;<b>World</b> &amp; friends</p>\n  now')).toBe('Hello World & friends now');
        expect(cleanText(['One', ['Two', 'Three']])).toBe('One Two Three');
        expect(cleanText(null)).toBe('');
    });

    test('parsePrice rejects non-positive and non-numeric values', () => {
        expect(parsePrice(189.99)).toBe(189.99);
        expect(parsePrice('$1,299.50')).toBe(1299.5);
        expect(parsePrice('')).toBeNull();
        expect(parsePrice('free')).toBeNull();
        expect(parsePrice(0)).toBeNull();
        expect(parsePrice(-5)).toBeNull();
    });

    test('convertUsdPriceToInr converts source prices into the INR base currency', () => {
        expect(convertUsdPriceToInr(189.99)).toBe(17647.04);
        expect(convertUsdPriceToInr(33.18)).toBe(3081.89);
        expect(convertUsdPriceToInr(189.99, 80)).toBe(15199.2);
        expect(convertUsdPriceToInr(189.99, 'invalid')).toBe(17647.04);
        expect(convertUsdPriceToInr(0)).toBeNull();
        expect(convertUsdPriceToInr(-5)).toBeNull();
    });

    test('extractSpecifications keeps brand and real detail fields without inventing a manufacturer', () => {
        const specs = extractSpecifications({
            Brand: 'Gateway',
            RAM: '4 GB DDR4',
            'Hard Drive': '128 GB eMMC',
        }, { brand: 'Gateway', categories: ['Electronics', 'Computers & Tablets', 'Laptops'] });
        expect(specs).toEqual([
            { key: 'Brand', value: 'Gateway' },
            { key: 'RAM', value: '4 GB DDR4' },
            { key: 'Hard Drive', value: '128 GB eMMC' },
        ]);
        expect(specs.some((entry) => entry.key === 'Manufacturer')).toBe(false);
    });

    test('extractHighlights drops pricing noise and caps the list', () => {
        const highlights = extractHighlights([
            'Pricing: The strikethrough price is the list price.',
            'Long battery life for all-day classes and remote work.',
            'Compact chassis with USB-C and HDMI ports.',
        ]);
        expect(highlights).toEqual([
            'Long battery life for all-day classes and remote work.',
            'Compact chassis with USB-C and HDMI ports.',
        ]);
    });

    test('normalizePublisher drops edition and date noise from book publishers', () => {
        expect(normalizePublisher('Little, Brown and Company; 1st edition (May 8, 2012)')).toBe('Little, Brown and Company');
        expect(normalizePublisher('Central Avenue Publishing (January 24, 2023)')).toBe('Central Avenue Publishing');
        expect(normalizePublisher('Make Community, LLC; 2nd edition (September 22, 2015)')).toBe('Make Community, LLC');
        expect(normalizePublisher('')).toBe('');
    });

    test('pickImageUrl only accepts real Amazon image hosts and upgrades http', () => {
        expect(pickImageUrl([{ hi_res: 'http://m.media-amazon.com/images/I/abc._AC_SL1500_.jpg' }]))
            .toBe('https://m.media-amazon.com/images/I/abc._AC_SL1500_.jpg');
        expect(pickImageUrl({ hi_res: ['https://example.com/fake.jpg'] })).toBe('');
        expect(pickImageUrl([{ thumb: 'not-a-url' }])).toBe('');
    });
});

describe('amazonCatalogCuration classification', () => {
    test('splits clothing records into fashion and footwear buckets', () => {
        expect(classifyAmazonCategory({
            source: 'clothing',
            record: { title: 'Cotton T-shirt', categories: ['Clothing, Shoes & Jewelry', 'Men', 'Clothing', 'Shirts'] },
        })).toBe("Men's Fashion");
        expect(classifyAmazonCategory({
            source: 'clothing',
            record: { title: 'Running Sandals', categories: ['Clothing, Shoes & Jewelry', 'Women', 'Shoes', 'Sandals'] },
        })).toBe('Footwear');
        expect(classifyAmazonCategory({
            source: 'clothing',
            record: { title: 'Shoe care kit', categories: ['Clothing, Shoes & Jewelry', 'Men', 'Shoes', 'Shoe Care & Cleaning'] },
        })).toBeNull();
        expect(classifyAmazonCategory({
            source: 'clothing',
            record: { title: 'Gift card', categories: ['Clothing, Shoes & Jewelry', 'Novelty & More'] },
        })).toBeNull();
    });

    test('excludes phone cases from Mobiles but keeps chargers and phones', () => {
        expect(classifyAmazonCategory({
            source: 'cell',
            record: { title: 'Phone case', categories: ['Cell Phones & Accessories', 'Cases, Holsters & Sleeves', 'Basic Cases'] },
        })).toBeNull();
        expect(classifyAmazonCategory({
            source: 'cell',
            record: { title: 'USB-C wall charger', categories: ['Cell Phones & Accessories', 'Accessories', 'Chargers'] },
        })).toBe('Mobiles');
    });

    test('recognizes laptops from the laptop dataset and official electronics', () => {
        expect(classifyAmazonCategory({
            source: 'laptops',
            record: { title: 'Gateway 15.6" Notebook', categories: ['Electronics', 'Computers & Accessories', 'Computers & Tablets', 'Laptops'] },
        })).toBe('Laptops');
        expect(classifyAmazonCategory({
            source: 'electronics',
            record: { title: 'Laptop carrying case', categories: ['Electronics', 'Computers & Accessories', 'Laptop Accessories', 'Bags, Cases & Sleeves'] },
        })).toBe('Electronics');
        expect(classifyAmazonCategory({
            source: 'electronics',
            record: { title: 'Samsung 4GB DDR4 SODIMM RAM Module Laptop Memory', categories: ['Electronics', 'Computers & Accessories', 'Computer Components', 'Internal Components', 'Memory'] },
        })).toBe('Electronics');
        expect(classifyAmazonCategory({
            source: 'electronics',
            record: { title: 'HP 15.6 inch Touchscreen Laptop, AMD Ryzen 5', categories: ['Electronics', 'Computers & Accessories', 'Computers & Tablets', 'Laptops', 'Traditional Laptops'] },
        })).toBe('Laptops');
        expect(classifyAmazonCategory({
            source: 'electronics',
            record: {
                title: 'HP 15.6" FHD Laptop, Intel Core i3, 16GB RAM, HD Webcam, Backlit Keyboard, Long Battery Life',
                categories: ['Electronics', 'Computers & Accessories', 'Computers & Tablets', 'Laptops', 'Traditional Laptops'],
            },
        })).toBe('Laptops');
    });

    test('isMobileDeviceSubcategory separates real devices from phone accessories', () => {
        expect(isMobileDeviceSubcategory('Cell Phones')).toBe(true);
        expect(isMobileDeviceSubcategory('Cell Phones > Prepaid Phones')).toBe(true);
        expect(isMobileDeviceSubcategory('Wearable Technology > Smartwatches')).toBe(true);
        expect(isMobileDeviceSubcategory('Accessories > Smartwatch Accessories > Smartwatch Bands')).toBe(false);
        expect(isMobileDeviceSubcategory('Accessories > Maintenance, Upkeep & Repairs > Screen Protectors')).toBe(false);
        expect(isMobileDeviceSubcategory('')).toBe(false);
    });
});

describe('amazonCatalogCuration candidate building', () => {
    test('builds a publish-ready provider product from a real-shaped record', () => {
        const result = buildCuratedCandidate({ source: 'laptops', record: makeRecord() });
        expect(result.error).toBeUndefined();
        const product = result.product;
        expect(product.externalId).toBe('B0BYBG1PPD');
        expect(product.category).toBe('Laptops');
        expect(product.brand).toBe('Gateway');
        expect(product.price).toBe(17647.04);
        expect(product.priceCurrency).toBe('INR');
        expect(product.sourcePriceUsd).toBe(189.99);
        expect(product.ratingCount).toBe(15);
        expect(product.sourceDataset).toBe(LAPTOP_DATASET_SOURCE_URL);
        expect(product.description).not.toContain('<p>');
        expect(product.specifications.length).toBeGreaterThanOrEqual(3);

        const normalized = normalizeProductRecord({
            raw: { ...product, image: 'https://dip82eloip5zb.cloudfront.net/catalog/products/B0BYBG1PPD.jpg' },
            defaultSource: 'provider',
            catalogVersion: 'catalog-test',
            sourceRef: product.sourceDataset,
            snapshotManifest: { providerName: 'test', sourceUrl: product.sourceDataset, sha256: 'abc' },
        });
        expect(normalized.error).toBeUndefined();
        expect(normalized.product.contentQuality.publishReady).toBe(true);
        expect(normalized.product.contentQuality.syntheticRejected).toBe(false);
        expect(normalized.product.provenance.trustTier).toBe('verified');
        expect(normalized.product.publishGate.status).toBe('approved');
        expect(normalized.product.price).toBe(17647.04);
        expect(normalized.product.originalPrice).toBe(17647.04);
        expect(normalized.product.discountPercentage).toBe(0);
    });

    test('rejects thin, low-rated, unpriced and case-only records', () => {
        expect(buildCuratedCandidate({
            source: 'laptops',
            record: makeRecord({ description: 'Too short.' }),
        }).error).toBe('THIN_DESCRIPTION');
        expect(buildCuratedCandidate({
            source: 'laptops',
            record: makeRecord({ average_rating: 3.4 }),
        }).error).toBe('LOW_RATING');
        expect(buildCuratedCandidate({
            source: 'laptops',
            record: makeRecord({ rating_number: 4 }),
        }).error).toBe('LOW_RATING_COUNT');
        expect(buildCuratedCandidate({
            source: 'laptops',
            record: makeRecord({ price: null }),
        }).error).toBe('INVALID_PRICE');
        expect(MIN_SOURCE_PRICE_USD).toBe(1);
        for (const placeholderPrice of ['0.01', '0.42', '0.99']) {
            expect(buildCuratedCandidate({
                source: 'laptops',
                record: makeRecord({ price: placeholderPrice }),
            }).error).toBe('IMPLAUSIBLE_PRICE');
        }
        expect(buildCuratedCandidate({
            source: 'laptops',
            record: makeRecord({ details: {}, features: [] }),
        }).error).toBe('THIN_HIGHLIGHTS');
        expect(buildCuratedCandidate({
            source: 'laptops',
            record: makeRecord({ parent_asin: 'bad' }),
        }).error).toBe('INVALID_ASIN');
        expect(buildCuratedCandidate({
            source: 'cell',
            record: makeRecord({ categories: ['Cell Phones & Accessories', 'Cases, Holsters & Sleeves'] }),
        }).error).toBe('UNSUPPORTED_CATEGORY');
    });

    test('relevance tier ranks Mobiles devices ahead of accessory subcategories', () => {
        expect(resolveRelevanceTier({ category: 'Mobiles', subCategory: 'Cell Phones' })).toBe(1);
        expect(resolveRelevanceTier({ category: 'Mobiles', subCategory: 'Cell Phones > Prepaid Phones' })).toBe(1);
        expect(resolveRelevanceTier({ category: 'Mobiles', subCategory: 'Accessories > Automobile Accessories > Cradles' })).toBe(0);
        expect(resolveRelevanceTier({ category: 'Electronics', subCategory: 'Cell Phones' })).toBe(0);
        expect(resolveRelevanceTier({ category: 'Mobiles', subCategory: '' })).toBe(0);

        const normalized = normalizeProductRecord({
            raw: {
                title: 'Samsung Galaxy S24 Smartphone',
                brand: 'Samsung',
                category: 'Mobiles',
                subCategory: 'Cell Phones',
                price: 69999,
                description: 'A grounded, factual catalog description for a current-generation smartphone listing.',
                image: 'https://dip82eloip5zb.cloudfront.net/catalog/products/B0TESTPHONE.jpg',
                highlights: ['Flagship camera'],
                specifications: [{ key: 'Brand', value: 'Samsung' }, { key: 'Model', value: 'S24' }, { key: 'Color', value: 'Black' }],
                rating: 4.6,
                ratingCount: 100,
            },
            defaultSource: 'provider',
            catalogVersion: 'catalog-test',
            sourceRef: 'test',
        });
        expect(normalized.product.relevanceTier).toBe(1);
    });

    test('official dataset rows carry the Amazon Reviews dataset source', () => {
        const result = buildCuratedCandidate({
            source: 'home',
            record: makeRecord({
                categories: ['Home & Kitchen', 'Kitchen & Dining', 'Coffee & Espresso Makers'],
                store: 'Visit the BrewMaster Store',
            }),
        });
        expect(result.product.category).toBe('Home & Kitchen');
        expect(result.product.brand).toBe('BrewMaster');
        expect(result.product.sourceDataset).toBe(AMAZON_REVIEWS_SOURCE_URL);
        const book = buildCuratedCandidate({
            source: 'books',
            record: makeRecord({
                categories: ['Books', 'Literature & Fiction'],
                store: '',
                details: { Publisher: 'Picador; Reprint edition (March 1, 2016)', Paperback: '320 pages', Language: 'English' },
            }),
        });
        expect(book.product.category).toBe('Books');
        expect(book.product.brand).toBe('Picador');
    });
});
