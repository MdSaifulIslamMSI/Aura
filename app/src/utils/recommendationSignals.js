import { readRecentlyViewed } from '@/utils/recentlyViewed';

const SEARCH_HISTORY_KEY = 'aura_global_search_history';

const CATEGORY_RULES = [
  { category: 'mobiles', pattern: /\bmobile|iphone|android|phone|galaxy|pixel|oneplus\b/i },
  { category: 'laptops', pattern: /\blaptop|macbook|notebook|ultrabook\b/i },
  { category: 'electronics', pattern: /\bearbuds|headphone|speaker|camera|tv|monitor|gadget|electronic\b/i },
  { category: "men's-fashion", pattern: /\bshirt|hoodie|jeans|men|mens|sneaker|jacket\b/i },
  { category: "women's-fashion", pattern: /\bdress|heels|handbag|women|womens|kurti|saree\b/i },
  { category: 'home-kitchen', pattern: /\bair fryer|blender|kitchen|home|furniture|mixer|cookware\b/i },
  { category: 'gaming', pattern: /\bgaming|console|controller|ps5|xbox|gpu\b/i },
  { category: 'books', pattern: /\bbook|novel|biography|exam|guide\b/i },
  { category: 'sports', pattern: /\bfootball|cricket|tennis|gym|sports|dumbbell|yoga\b/i },
];

const readSearchHistory = () => {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(SEARCH_HISTORY_KEY);
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
};

const inferCategoryFromText = (value = '') => {
  const text = String(value || '').trim();
  if (!text) return null;
  const matched = CATEGORY_RULES.find((rule) => rule.pattern.test(text));
  return matched?.category || null;
};

const pushWeightedCategory = (counter, category, weight) => {
  if (!category) return;
  counter.set(category, (counter.get(category) || 0) + weight);
};

const normalizeId = (item = {}) => String(item?.id || item?._id || '').trim();

export const buildRecommendationSignals = ({ cartItems = [], wishlistItems = [] } = {}) => {
  const recentItems = readRecentlyViewed();
  const searchHistory = readSearchHistory();
  const categoryWeights = new Map();
  const sourceLabels = [];

  cartItems.forEach((item) => pushWeightedCategory(categoryWeights, item?.category, 4));
  wishlistItems.forEach((item) => pushWeightedCategory(categoryWeights, item?.category, 3));
  recentItems.forEach((item) => pushWeightedCategory(categoryWeights, item?.category, 2));
  searchHistory.forEach((term) => pushWeightedCategory(categoryWeights, inferCategoryFromText(term), 1));

  if (cartItems.length > 0) sourceLabels.push('cart momentum');
  if (wishlistItems.length > 0) sourceLabels.push('wishlist signal');
  if (recentItems.length > 0) sourceLabels.push('recent browsing');
  if (searchHistory.length > 0) sourceLabels.push('search intent');

  const rankedCategories = [...categoryWeights.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([category]) => category)
    .slice(0, 2);

  const recentQueries = searchHistory.slice(0, 3);
  const excludeIds = new Set(
    [...cartItems, ...wishlistItems, ...recentItems]
      .map((item) => normalizeId(item))
      .filter(Boolean)
  );

  const isColdStart = rankedCategories.length === 0 && recentQueries.length === 0;
  const primaryCategory = rankedCategories[0] || null;

  let eyebrow = 'Recommended for you';
  let title = 'Picked for you';
  let description = "Based on what you've added, saved, viewed and searched.";

  if (cartItems.length > 0 && primaryCategory) {
    eyebrow = 'Based on your cart';
    title = `More ${primaryCategory.replace(/-/g, ' ')} picks for your cart`;
    description = "These picks pair well with what's already in your cart.";
  } else if (wishlistItems.length > 0 && primaryCategory) {
    eyebrow = 'From your wishlist';
    title = `More ${primaryCategory.replace(/-/g, ' ')} picks from your wishlist`;
    description = "More products from the categories you've been saving.";
  } else if (recentItems.length > 0) {
    eyebrow = 'Recently viewed';
    title = 'Continue where you left off';
    description = "Pick up where you left off based on the products you've viewed recently.";
  } else if (recentQueries.length > 0) {
    eyebrow = 'Based on your search';
    title = `More like "${recentQueries[0]}"`;
    description = 'Popular matches related to your recent search.';
  } else if (isColdStart) {
    eyebrow = 'Popular right now';
    title = 'Top-rated picks to get you started';
    description = 'Highly rated products from across the catalog.';
  }

  return {
    recentItems,
    recentQueries,
    rankedCategories,
    primaryCategory,
    excludeIds,
    sourceLabels,
    isColdStart,
    eyebrow,
    title,
    description,
  };
};

