const buildFindOneQuery = (value) => {
    const query = {
        sort: jest.fn(() => query),
        select: jest.fn(() => query),
        lean: jest.fn().mockResolvedValue(value),
    };
    return query;
};

const buildLeanOnlyQuery = (value) => ({
    lean: jest.fn().mockResolvedValue(value),
});

const buildFindQuery = (value) => {
    const query = {
        select: jest.fn(() => query),
        sort: jest.fn(() => query),
        skip: jest.fn(() => query),
        limit: jest.fn(() => query),
        lean: jest.fn(() => query),
        maxTimeMS: jest.fn().mockResolvedValue(value),
    };
    return query;
};

const buildCountQuery = (value) => ({
    maxTimeMS: jest.fn().mockResolvedValue(value),
});

const buildRecordingFindQuery = (value) => {
    const calls = { sort: [], skip: [], limit: [] };
    const query = {
        select: jest.fn(() => query),
        sort: jest.fn((arg) => {
            calls.sort.push(arg);
            return query;
        }),
        skip: jest.fn((arg) => {
            calls.skip.push(arg);
            return query;
        }),
        limit: jest.fn((arg) => {
            calls.limit.push(arg);
            return query;
        }),
        lean: jest.fn(() => query),
        maxTimeMS: jest.fn().mockResolvedValue(value),
    };
    query.calls = calls;
    return query;
};

const loadCatalogService = () => {
    jest.resetModules();

    jest.doMock('../config/catalogFlags', () => ({
        flags: {
            nodeEnv: 'test',
            isProduction: false,
            isTest: true,
            catalogImportsEnabled: true,
            catalogSyncEnabled: true,
            catalogActiveVersionRequired: true,
            catalogPublicDemoFallback: true,
            catalogSearchIndexName: 'products_search_v1',
            catalogSearchCheckOnBoot: false,
            catalogSyncIntervalMs: 15 * 60 * 1000,
            catalogImportWorkerPollMs: 5000,
            catalogDefaultSyncProvider: 'file',
            catalogProviderSourceRef: '',
        },
        parseBoolean: jest.fn(),
    }));

    jest.doMock('../models/Product', () => ({
        syncProductIndexes: jest.fn().mockResolvedValue(undefined),
        findOne: jest.fn(),
        find: jest.fn(),
        countDocuments: jest.fn(),
        aggregate: jest.fn(),
        deleteOne: jest.fn(),
        normalizeTitleKey: jest.fn((value) => value),
        normalizeImageKey: jest.fn((value) => value),
    }));

    jest.doMock('../models/SystemState', () => ({
        findOne: jest.fn(),
        findOneAndUpdate: jest.fn(),
    }));

    jest.doMock('../models/CatalogImportJob', () => ({ countDocuments: jest.fn() }));
    jest.doMock('../models/CatalogSyncCursor', () => ({ findOne: jest.fn() }));
    jest.doMock('../models/CatalogSyncRun', () => ({ countDocuments: jest.fn() }));
    jest.doMock('../utils/logger', () => ({
        warn: jest.fn(),
        info: jest.fn(),
        error: jest.fn(),
    }));
    jest.doMock('../services/catalogSnapshotService', () => ({
        prepareCatalogSnapshotForImport: jest.fn(),
    }));

    const catalogService = require('../services/catalogService');
    const Product = require('../models/Product');
    const SystemState = require('../models/SystemState');

    return {
        catalogService,
        Product,
        SystemState,
    };
};

describe('catalogService public read policy', () => {
    test('queryProducts stays on published active inventory by default even when demo fallback is configured', async () => {
        const { catalogService, Product, SystemState } = loadCatalogService();
        let capturedFilter = null;

        SystemState.findOne.mockResolvedValue({ activeCatalogVersion: 'live-v2' });
        Product.findOne.mockImplementationOnce(() => buildFindOneQuery(null));
        Product.find.mockImplementation((filter) => {
            capturedFilter = filter;
            return buildFindQuery([]);
        });
        Product.countDocuments.mockReturnValue(buildCountQuery(0));

        const result = await catalogService.queryProducts({ includeSponsored: 'false' });

        expect(Product.syncProductIndexes).not.toHaveBeenCalled();
        expect(Product.findOne).toHaveBeenCalledTimes(1);
        expect(capturedFilter).toMatchObject({
            catalogVersion: 'live-v2',
            isPublished: true,
        });
        expect(result.catalogReadMode).toBe('published_only');
    });

    test('queryProducts only enters demo preview mode when explicitly opted in', async () => {
        const { catalogService, Product, SystemState } = loadCatalogService();
        let capturedFilter = null;

        SystemState.findOne.mockResolvedValue({ activeCatalogVersion: 'live-v2' });
        Product.findOne
            .mockImplementationOnce(() => buildFindOneQuery(null))
            .mockImplementationOnce(() => buildFindOneQuery({ catalogVersion: 'demo-v1' }));
        Product.find.mockImplementation((filter) => {
            capturedFilter = filter;
            return buildFindQuery([]);
        });
        Product.countDocuments.mockReturnValue(buildCountQuery(0));

        const result = await catalogService.queryProducts(
            { includeSponsored: 'false' },
            { allowDemoFallback: true }
        );

        expect(capturedFilter).toMatchObject({
            catalogVersion: 'demo-v1',
            'publishGate.status': 'dev_only',
        });
        expect(result.catalogReadMode).toBe('demo_preview');
    });

    test('getProductByIdentifier does not leak products outside the active public catalog unless explicitly allowed', async () => {
        const { catalogService, Product, SystemState } = loadCatalogService();

        SystemState.findOne.mockResolvedValue({ activeCatalogVersion: 'live-v2' });
        Product.findOne
            .mockImplementationOnce(() => buildFindOneQuery({ _id: 'published-anchor' }))
            .mockImplementationOnce(() => buildLeanOnlyQuery(null))
            .mockImplementationOnce(() => buildLeanOnlyQuery(null))
            .mockImplementationOnce(() => buildLeanOnlyQuery({
                _id: 'dev-product',
                id: 123,
                title: 'Hidden Demo Product',
            }));

        const strictResult = await catalogService.getProductByIdentifier('123');
        const privilegedResult = await catalogService.getProductByIdentifier('123', {
            allowOutsideActiveCatalog: true,
        });

        expect(strictResult).toBeNull();
        expect(privilegedResult).toMatchObject({
            _id: 'dev-product',
            id: 123,
        });
        expect(Product.findOne).toHaveBeenCalledTimes(4);
    });

    test('synchronizes product indexes only when startup explicitly requests it', async () => {
        const { catalogService, Product, SystemState } = loadCatalogService();

        SystemState.findOne.mockResolvedValue({ activeCatalogVersion: 'live-v2' });

        await catalogService.ensureSystemState({ syncIndexes: true });

        expect(Product.syncProductIndexes).toHaveBeenCalledTimes(1);
    });

    test('relevance browse paginates with one stable database sort instead of a limit-sized rerank pool', async () => {
        const { catalogService, Product, SystemState } = loadCatalogService();
        const rows = [
            { _id: 'p1', id: 101, title: 'Lower ranked row returned first by the database', ratingCount: 900, rating: 4.1 },
            { _id: 'p2', id: 102, title: 'Higher completeness row that must not jump ahead', ratingCount: 100, rating: 5 },
        ];
        const recordingQuery = buildRecordingFindQuery(rows);

        SystemState.findOne.mockResolvedValue({ activeCatalogVersion: 'live-v2' });
        Product.findOne.mockImplementationOnce(() => buildFindOneQuery(null));
        Product.find.mockReturnValue(recordingQuery);
        Product.countDocuments.mockReturnValue(buildCountQuery(50));

        const result = await catalogService.queryProducts({
            category: 'Mobiles',
            page: 3,
            limit: 12,
            includeSponsored: 'false',
        });

        expect(recordingQuery.calls.sort).toEqual([{ relevanceTier: -1, ratingCount: -1, _id: -1 }]);
        expect(recordingQuery.calls.skip).toEqual([24]);
        expect(recordingQuery.calls.limit).toEqual([12]);
        expect(result.products.map((product) => product.id)).toEqual([101, 102]);
        expect(result.pages).toBe(5);
    });

    test('regex keyword fallback keeps the same deterministic page slice', async () => {
        const { catalogService, Product, SystemState } = loadCatalogService();
        const recordingQuery = buildRecordingFindQuery([
            { _id: 'p3', id: 201, title: 'Acer Laptop A', ratingCount: 400, rating: 4.4 },
        ]);

        SystemState.findOne.mockResolvedValue({ activeCatalogVersion: 'live-v2' });
        Product.findOne.mockImplementationOnce(() => buildFindOneQuery(null));
        Product.aggregate.mockRejectedValueOnce(new Error('Atlas Search unavailable'));
        Product.find.mockReturnValue(recordingQuery);
        Product.countDocuments.mockReturnValue(buildCountQuery(30));

        const result = await catalogService.queryProducts({
            keyword: 'laptop',
            page: 2,
            limit: 12,
            includeSponsored: 'false',
        });

        expect(recordingQuery.calls.sort).toEqual([{ relevanceTier: -1, ratingCount: -1, _id: -1 }]);
        expect(recordingQuery.calls.skip).toEqual([12]);
        expect(recordingQuery.calls.limit).toEqual([12]);
        expect(result.products.map((product) => product.id)).toEqual([201]);
    });

    test('Atlas relevance search applies the requested page slice after ranking', async () => {
        const { catalogService, Product, SystemState } = loadCatalogService();
        let searchPipeline = null;

        SystemState.findOne.mockResolvedValue({ activeCatalogVersion: 'live-v2' });
        Product.findOne.mockImplementationOnce(() => buildFindOneQuery(null));
        Product.aggregate.mockImplementation((pipeline) => {
            const isProbe = pipeline.length === 2 && pipeline[1]?.$limit === 1;
            if (isProbe) return Promise.resolve([]);
            searchPipeline = pipeline;
            return {
                option: () => ({
                    exec: () => Promise.resolve([{
                        products: [
                            { _id: 'p4', id: 301, title: 'Atlas top result', ratingCount: 50, rating: 4.2 },
                            { _id: 'p5', id: 302, title: 'Atlas second result', ratingCount: 20, rating: 4.8 },
                        ],
                        totalMeta: [{ count: 371 }],
                    }]),
                }),
            };
        });

        const result = await catalogService.queryProducts({
            keyword: 'laptop',
            page: 3,
            limit: 12,
            includeSponsored: 'false',
        });

        expect(searchPipeline).toContainEqual({ $sort: { __score: -1, _id: -1 } });
        const productStages = searchPipeline.find((stage) => stage.$facet).$facet.products;
        expect(productStages[0]).toEqual({ $skip: 24 });
        expect(productStages[1]).toEqual({ $limit: 12 });
        expect(result.products.map((product) => product.id)).toEqual([301, 302]);
        expect(result.page).toBe(3);
        expect(result.pages).toBe(31);
        expect(result.nextCursor).toBeNull();
    });

    test('Atlas keyword search also honors page slices for explicit sort modes', async () => {
        const { catalogService, Product, SystemState } = loadCatalogService();
        let searchPipeline = null;

        SystemState.findOne.mockResolvedValue({ activeCatalogVersion: 'live-v2' });
        Product.findOne.mockImplementationOnce(() => buildFindOneQuery(null));
        Product.aggregate.mockImplementation((pipeline) => {
            const isProbe = pipeline.length === 2 && pipeline[1]?.$limit === 1;
            if (isProbe) return Promise.resolve([]);
            searchPipeline = pipeline;
            return {
                option: () => ({
                    exec: () => Promise.resolve([{
                        products: [{ _id: 'p6', id: 401, title: 'Ranked laptop', ratingCount: 10, rating: 4.6 }],
                        totalMeta: [{ count: 371 }],
                    }]),
                }),
            };
        });

        const result = await catalogService.queryProducts({
            keyword: 'laptop',
            sort: 'rating',
            page: 2,
            limit: 1,
            includeSponsored: 'false',
        });

        expect(searchPipeline).toContainEqual({ $sort: { rating: -1, _id: -1 } });
        const productStages = searchPipeline.find((stage) => stage.$facet).$facet.products;
        expect(productStages[0]).toEqual({ $skip: 1 });
        expect(productStages[1]).toEqual({ $limit: 1 });
        expect(result.products.map((product) => product.id)).toEqual([401]);
        expect(result.nextCursor).toEqual(expect.any(String));
    });
});
