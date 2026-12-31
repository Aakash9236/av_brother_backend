import { z } from 'zod';

export const MAX_SEARCH_QUERY_LENGTH = 300;

export const ALLOWED_SORTS = [
  'relevance',
  'newest',
  'price_asc',
  'price_desc',
  'popular',
  'rating_desc',
  'discount_desc',
] as const;

export type SearchSortMode = (typeof ALLOWED_SORTS)[number];

export interface CatalogCategoryRef {
  slug: string;
  name: string;
  parentSlug: string | null;
}

export interface CatalogContextSnapshot {
  categories: CatalogCategoryRef[];
  collections: { slug: string; name: string }[];
  sizes: string[];
  colors: string[];
  fabrics: string[];
  fits: string[];
  patterns: string[];
  sleeveLengths: string[];
  occasions: string[];
  minCatalogPricePaise: number;
  maxCatalogPricePaise: number;
}

const coerceStringArray =
  (maxLen: number) =>
  (val: unknown): unknown => {
    if (Array.isArray(val)) return val.map((v) => String(v)).slice(0, maxLen);
    if (typeof val === 'string' && val.trim()) {
      return val
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, maxLen);
    }
    return [];
  };

const coerceOptionalString =
  (maxLen: number) =>
  (val: unknown): unknown => {
    if (val === null || val === undefined) return null;
    if (Array.isArray(val)) {
      const first = val.map((v) => String(v).trim()).find(Boolean);
      return first ? first.slice(0, maxLen) : null;
    }
    if (typeof val === 'string') {
      const trimmed = val.trim();
      return trimmed ? trimmed.slice(0, maxLen) : null;
    }
    return null;
  };

const coerceOptionalBool = (val: unknown): unknown => {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') {
    const low = val.trim().toLowerCase();
    if (low === 'true') return true;
    if (low === 'false') return false;
  }
  return null;
};

const coerceFilterObject = (val: unknown): unknown => {
  if (val && typeof val === 'object' && !Array.isArray(val)) return val;
  return {};
};

const coerceOptionalNum = (val: unknown): unknown => {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') return val;
  if (typeof val === 'string') {
    const cleaned = Number(val.replace(/[₹,\s]/g, ''));
    return Number.isFinite(cleaned) ? cleaned : null;
  }
  return null;
};

export const RawAiFiltersSchema = z.object({
  category: z.preprocess(coerceOptionalString(120), z.string().max(120).nullable().optional()),
  collection: z.preprocess(coerceOptionalString(120), z.string().max(120).nullable().optional()),
  size: z.preprocess(coerceOptionalString(40), z.string().max(40).nullable().optional()),
  colors: z.preprocess(coerceStringArray(6), z.array(z.string().max(80)).max(6)).optional().default([]),
  fabric: z.preprocess(coerceOptionalString(120), z.string().max(120).nullable().optional()),
  fit: z.preprocess(coerceOptionalString(80), z.string().max(80).nullable().optional()),
  pattern: z.preprocess(coerceOptionalString(80), z.string().max(80).nullable().optional()),
  sleeveLength: z.preprocess(coerceOptionalString(80), z.string().max(80).nullable().optional()),
  occasion: z.preprocess(coerceOptionalString(100), z.string().max(100).nullable().optional()),
  minPriceInr: z.preprocess(coerceOptionalNum, z.number().finite().nonnegative().max(1_000_000).nullable().optional()),
  maxPriceInr: z.preprocess(coerceOptionalNum, z.number().finite().nonnegative().max(1_000_000).nullable().optional()),
  minRating: z.preprocess(coerceOptionalNum, z.number().finite().min(1).max(5).nullable().optional()),
  minDiscount: z.preprocess(coerceOptionalNum, z.number().finite().min(0).max(95).nullable().optional()),
  inStock: z.preprocess(coerceOptionalBool, z.boolean().nullable().optional()),
  newArrival: z.preprocess(coerceOptionalBool, z.boolean().nullable().optional()),
  bestSeller: z.preprocess(coerceOptionalBool, z.boolean().nullable().optional()),
  featured: z.preprocess(coerceOptionalBool, z.boolean().nullable().optional()),
});

export const RawAiParsePayloadSchema = z.object({
  keywords: z
    .preprocess((v) => (Array.isArray(v) ? v.join(' ') : typeof v === 'string' ? v : ''), z.string().max(200))
    .optional()
    .default(''),
  semanticQuery: z
    .preprocess((v) => (Array.isArray(v) ? v.join(' ') : typeof v === 'string' ? v : ''), z.string().max(300))
    .optional()
    .default(''),
  explicitFilters: z.preprocess(coerceFilterObject, RawAiFiltersSchema).optional().default({}),
  inferredFilters: z.preprocess(coerceFilterObject, RawAiFiltersSchema).optional().default({}),
  softPreferences: z.preprocess(coerceStringArray(10), z.array(z.string().max(60)).max(10)).optional().default([]),
  sort: z
    .preprocess((v) => (ALLOWED_SORTS.includes(v as SearchSortMode) ? v : null), z.enum(ALLOWED_SORTS).nullable())
    .optional(),
  confidence: z.preprocess(coerceOptionalNum, z.number().finite().min(0).max(1).nullable()).optional().default(0.7),
  ambiguous: z.preprocess((v) => coerceOptionalBool(v) ?? false, z.boolean()).optional().default(false),
  clarificationHint: z.preprocess(coerceOptionalString(200), z.string().max(200).nullable().optional()),
});

export type RawAiParsePayload = z.infer<typeof RawAiParsePayloadSchema>;
export type RawAiFilters = z.infer<typeof RawAiFiltersSchema>;

export interface GroundedSearchConstraints {
  category?: string;
  collection?: string;
  size?: string;
  colors?: string[];
  fabric?: string;
  fit?: string;
  pattern?: string;
  sleeveLength?: string;
  occasion?: string;
  minPricePaise?: number;
  maxPricePaise?: number;
  minRating?: number;
  minDiscount?: number;
  inStock?: boolean;
  newArrival?: boolean;
  bestSeller?: boolean;
  featured?: boolean;
}

export type ChipFilterKey =
  | 'category'
  | 'collection'
  | 'size'
  | 'color'
  | 'fabric'
  | 'fit'
  | 'pattern'
  | 'sleeveLength'
  | 'occasion'
  | 'price'
  | 'minRating'
  | 'minDiscount'
  | 'inStock'
  | 'newArrival'
  | 'bestSeller'
  | 'featured'
  | 'softPreference';

export interface AiFilterChip {
  id: string;
  key: ChipFilterKey;
  label: string;
  value: string;
  source: 'explicit' | 'inferred' | 'manual';
  removable: boolean;
}

export interface AiTokenUsage {
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}

export interface AiParsedSearchIntent {
  originalQuery: string;
  keywords: string;
  semanticQuery: string;
  hardConstraints: GroundedSearchConstraints;
  inferredConstraints: GroundedSearchConstraints;
  softPreferences: string[];
  chips: AiFilterChip[];
  sort?: SearchSortMode;
  confidence: number;
  ambiguous: boolean;
  clarificationHint?: string;
  usage?: AiTokenUsage;
  modelVersion: string;
}

export interface LlmParseResult {
  payload: RawAiParsePayload;
  usage: AiTokenUsage;
}

export interface EmbeddingBatchResult {
  vectors: number[][];
  usage: AiTokenUsage;
}

export interface AiLlmClient {
  readonly providerName: string;
  readonly modelName: string;
  parseSearchIntent(input: {
    query: string;
    catalogContext: CatalogContextSnapshot;
    timeoutMs: number;
  }): Promise<LlmParseResult>;
}

export interface AiEmbeddingClient {
  readonly providerName: string;
  readonly modelName: string;
  readonly dimensions: number;
  embedTexts(input: {
    texts: string[];
    dimensions: number;
    timeoutMs: number;
  }): Promise<EmbeddingBatchResult>;
}
