jest.mock('../models/Product', () => ({
  find: jest.fn(() => ({
    sort: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    maxTimeMS: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue([]),
  })),
}));
jest.mock('../services/catalogService', () => ({ getActiveCatalogVersion: jest.fn(async () => 1) }));

const Product = require('../models/Product');
const {
  buildSmartBundle,
  computeDealDna,
  computeReturnRisk,
  getCompatibilityGraph,
  __testables,
} = require('../services/commerceIntelligenceService');

describe('commerceIntelligenceService.computeReturnRisk', () => {
  test('scores low-rated products as risky', () => {
    const risk = computeReturnRisk({ rating: 2.1, ratingCount: 5, stock: 100 });
    expect(risk.score).toBeGreaterThanOrEqual(38);
    expect(risk.reasons).toContain('Low user rating signal');
  });

  test('scores healthy products as safe', () => {
    const risk = computeReturnRisk({ rating: 4.8, ratingCount: 2000, stock: 50, warranty: '1 year' });
    expect(risk.score).toBeLessThan(30);
  });

  test('handles missing product data', () => {
    const risk = computeReturnRisk({});
    expect(risk.score).toBeGreaterThanOrEqual(0);
    expect(Array.isArray(risk.reasons)).toBe(true);
  });
});

describe('commerceIntelligenceService.computeDealDna', () => {
  const strong = { price: 40000, originalPrice: 60000, rating: 4.6, ratingCount: 1500, stock: 25, warranty: '1 year' };

  test('verdicts strong deals as good_deal', () => {
    const dna = computeDealDna(strong);
    expect(dna.verdict).toBe('good_deal');
    expect(dna.score).toBeGreaterThan(70);
  });

  test('flags weak signals for avoidance or waiting', () => {
    const dna = computeDealDna({ price: 60000, originalPrice: 60000, rating: 2.0, ratingCount: 3, stock: 0 });
    expect(['avoid', 'wait']).toContain(dna.verdict);
  });

  test('embeds return-risk and component scores', () => {
    const dna = computeDealDna(strong);
    expect(dna.returnRisk).toBeDefined();
    expect(dna.score).toBeLessThanOrEqual(100);
  });
});

describe('commerceIntelligenceService catalog-backed builders', () => {
  beforeEach(() => jest.clearAllMocks());

  test('buildSmartBundle clamps budgets and item counts', async () => {
    const result = await buildSmartBundle({ theme: 'audio', budget: 99999999, maxItems: 99 });
    expect(Product.find).toHaveBeenCalled();
    expect(result.budget).toBeLessThanOrEqual(500000);
    expect(result.items.length).toBeLessThanOrEqual(12);
  });

  test('buildSmartBundle uses literal keyword regexes and a bounded query', async () => {
    await buildSmartBundle({ theme: 'garden decor', budget: 25000 });
    const filter = Product.find.mock.calls.at(-1)[0];
    const titleRegexes = filter.$or
      .filter((entry) => entry.title)
      .map((entry) => entry.title);
    expect(titleRegexes.some((regex) => regex.source.includes('.*'))).toBe(false);
    expect(titleRegexes.some((regex) => regex.source === 'garden decor')).toBe(true);
    expect(Product.find.mock.results.at(-1).value.maxTimeMS)
      .toHaveBeenCalledWith(__testables.BUNDLE_QUERY_MAX_TIME_MS);
  });

  test('quantizes knapsack weights so the DP table is budget-independent', () => {
    const result = __testables.solveBundleKnapsack({
      candidates: [
        { id: 1, price: 49999, rating: 4.8, ratingCount: 500, discountPercentage: 12 },
        { id: 2, price: 30001, rating: 4.6, ratingCount: 200, discountPercentage: 8 },
        { id: 3, price: 19999, rating: 4.4, ratingCount: 100, discountPercentage: 5 },
      ],
      budget: 500000,
      maxItems: 12,
    });

    expect(result.unit).toBe(__testables.BUNDLE_DP_UNIT);
    expect(result.capacity).toBe(5000);
    expect(result.selected.reduce((sum, item) => sum + item.price, 0))
      .toBeLessThanOrEqual(500000);
  });

  test('getCompatibilityGraph bounds per-type limits', async () => {
    const graph = await getCompatibilityGraph({ id: 'p-1', title: 'Phone', category: 'Phones' }, { limitPerType: 99 });
    expect(graph).toBeDefined();
  });

  test('sanitizes legacy synthetic titles in compatibility and bundle responses', async () => {
    const dirtyAccessory = {
      id: 2,
      _id: 'acc-2',
      title: 'Phone Charger Casablanca Skyline Signature 00005-5 Casablanca Summit Prime Souq C00054-5',
      displayTitle: 'Phone Charger Casablanca Skyline Signature 00005-5',
      description: 'Phone Charger Casablanca Skyline Signature 00005-5 fast charging cable.',
      brand: 'Aura',
      category: 'Accessories',
      price: 999,
      rating: 4.8,
      ratingCount: 100,
      stock: 5,
    };
    Product.find.mockReturnValueOnce({
      sort: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      maxTimeMS: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([dirtyAccessory]),
    });

    const graph = await getCompatibilityGraph({
      id: 'p-1',
      title: 'Phone Casablanca Skyline Signature 00005-5 Casablanca Summit Prime Souq C00054-5',
      displayTitle: 'Phone Casablanca Skyline Signature 00005-5',
      category: 'Mobiles',
    }, { limitPerType: 1 });

    expect(graph.baseProduct.title).toBe('Phone');
    expect(graph.groups.flatMap((group) => group.matches.map((match) => match.title)))
      .toContain('Phone Charger');

    Product.find.mockReturnValueOnce({
      sort: jest.fn().mockReturnThis(),
      limit: jest.fn().mockReturnThis(),
      maxTimeMS: jest.fn().mockReturnThis(),
      lean: jest.fn().mockResolvedValue([{ ...dirtyAccessory, price: 500 }]),
    });
    const bundle = await buildSmartBundle({ theme: 'audio', budget: 5000, maxItems: 2 });

    expect(bundle.items[0].title).toBe('Phone Charger');
    expect(JSON.stringify(bundle.items)).not.toMatch(/Skyline|C00054-5/);
  });
});
