export const CACHE_KEYS = {
  CATEGORY_TREE: 'categories:tree',
  CATEGORY: (slug: string) => `categories:${slug}`,
  PRODUCT: (slug: string) => `products:${slug}`,
  PRODUCT_LIST: (queryHash: string) => `products:list:${queryHash}`,
  CMS_HOMEPAGE: 'cms:homepage',
  OFFERS_ACTIVE: 'offers:active',
  SETTINGS: (key: string) => `settings:${key}`,
  USER_CART: (userId: string) => `cart:user:${userId}`,
  GUEST_CART: (sessionId: string) => `cart:guest:${sessionId}`,
  RECENTLY_VIEWED: (userId: string) => `recently_viewed:${userId}`,
  OTP: (target: string, purpose: string) => `otp:${purpose}:${target}`,
  SEARCH_CATALOG_VERSION: 'search:catalog:version',
  SEARCH_CATALOG_CONTEXT: 'search:catalog:context',
  SEARCH_AI_INTENT: (modelVersion: string, queryHash: string) =>
    `search:ai:intent:${modelVersion}:${queryHash}`,
  SEARCH_AI_EMBEDDING: (modelVersion: string, queryHash: string) =>
    `search:ai:embed:${modelVersion}:${queryHash}`,
  SEARCH_AI_RESULTS: (catalogVersion: string, signatureHash: string) =>
    `search:ai:results:${catalogVersion}:${signatureHash}`,
} as const;

export const CACHE_TTL = {
  CATEGORY_TREE: 600,       // 10 min
  PRODUCT_DETAIL: 120,      // 2 min
  PRODUCT_LIST: 60,         // 1 min
  CMS_HOMEPAGE: 300,        // 5 min
  OFFERS: 300,              // 5 min
  SETTINGS: 3600,           // 1 hour
  OTP: 600,                 // 10 min
  RECENTLY_VIEWED: 2592000, // 30 days
  SEARCH_CATALOG_CONTEXT: 300, // 5 min
  SEARCH_AI_INTENT: 3600,      // 1 hour
  SEARCH_AI_EMBEDDING: 21600,  // 6 hours
  SEARCH_AI_RESULTS: 30,       // 30 sec (invalidated by catalog version bump)
} as const;
