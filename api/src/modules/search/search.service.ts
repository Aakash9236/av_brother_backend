import { createHash } from 'node:crypto';
import { Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../../core/database/prisma.service';
import { RedisService } from '../../core/redis/redis.service';
import { CACHE_KEYS, CACHE_TTL } from '../../shared/constants/cache-keys';
import { ProductsService } from '../products/products.service';
import { ProductQueryDto } from '../products/dto/product.dto';
import { AiSearchQueryDto } from './dto/ai-search.dto';
import { AiQueryParserService } from './ai/ai-query-parser.service';
import { SearchIntentRouter } from './ai/search-intent-router.service';
import {
  AiFilterChip,
  AiParsedSearchIntent,
  CatalogContextSnapshot,
  GroundedSearchConstraints,
  SearchSortMode,
} from './ai/ai-provider.types';
import { AiProviderRegistry } from './ai/ai-provider.registry';
import { CatalogGroundingService } from './ai/catalog-grounding.service';
import { HybridRecoveryInfo, HybridSearchService } from './hybrid/hybrid-search.service';
import { SearchAnalyticsService } from './analytics/search-analytics.service';
import { ProductEmbeddingService } from './semantic/product-embedding.service';

export interface SearchSuggestionItem {
  id: string;
  title: string;
  slug: string;
  coverImageUrl: string | null;
  minPricePaise: number;
  maxDiscountPercent: number;
  avgRating: number;
}

export type ZeroResultRecoveryMeta = HybridRecoveryInfo;

export interface AiSearchResponseMeta {
  route: 'traditional' | 'ai';
  routeReasons: string[];
  usedAi: boolean;
  usedSemantic?: boolean;
  fallbackUsed: boolean;
  fallbackReason?: string;
  originalQuery: string;
  keywords: string;
  semanticQuery: string;
  chips: AiFilterChip[];
  softPreferences: string[];
  appliedFilters: Record<string, string | number | boolean>;
  confidence: number;
  ambiguous: boolean;
  clarificationHint?: string;
  recovery?: ZeroResultRecoveryMeta;
  modelVersion?: string;
  cacheHit: 'results' | 'intent' | 'none';
  latencyMs: number;
}

@Injectable()
export class SearchService {
  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
    private products: ProductsService,
    private router?: SearchIntentRouter,
    private parser?: AiQueryParserService,
    private grounding?: CatalogGroundingService,
    private providers?: AiProviderRegistry,
    private hybridSearch?: HybridSearchService,
    private searchAnalytics?: SearchAnalyticsService,
    @Optional() private embeddings?: ProductEmbeddingService,
  ) {}

  search(query: ProductQueryDto) {
    return this.products.listPublic(query);
  }

  getCapabilities() {
    const vectorBackend = this.embeddings?.hasPgVector()
      ? 'pgvector_hnsw'
      : 'embedding_array_cosine';
    const cacheBackend = this.redis?.isConnected?.() ? 'redis' : 'memory';

    if (!this.providers) {
      return {
        aiSearchEnabled: false,
        llmConfigured: false,
        semanticConfigured: false,
        vectorBackend,
        cacheBackend,
      };
    }
    const caps = this.providers.getCapabilities();
    return {
      aiSearchEnabled: caps.enabled,
      llmConfigured: caps.llmConfigured,
      semanticConfigured: caps.embeddingConfigured,
      llmProvider: caps.llmProvider,
      embeddingProvider: caps.embeddingProvider,
      vectorBackend,
      cacheBackend,
    };
  }

  async bumpCatalogVersion(): Promise<void> {
    await this.redis.incr(CACHE_KEYS.SEARCH_CATALOG_VERSION);
    await this.redis.del(CACHE_KEYS.SEARCH_CATALOG_CONTEXT);
  }

  private async getCatalogVersion(): Promise<string> {
    const val = await this.redis.get(CACHE_KEYS.SEARCH_CATALOG_VERSION);
    return val || '1';
  }

  async aiSearch(query: AiSearchQueryDto) {
    const startedAt = Date.now();
    const rawQ = (query.q || '').trim();
    const dismissedSet = new Set(
      (query.dismissed || '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    );

    const routeDecision = this.router
      ? this.router.routeQuery(rawQ, {
          source: query.source,
          mode: query.mode,
        })
      : { route: 'traditional' as const, reasons: ['router_unavailable'] };

    // Fast traditional path — skips LLM and avoids unnecessary AI cost/latency
    if (routeDecision.route === 'traditional' || !this.parser) {
      const traditionalQuery: ProductQueryDto = {
        ...query,
        q: rawQ || undefined,
        sort: query.sort === 'relevance' ? undefined : query.sort,
      };
      const result = await this.products.listPublic(traditionalQuery);
      const latencyMs = Date.now() - startedAt;

      const aiMeta: AiSearchResponseMeta = {
        route: 'traditional',
        routeReasons: routeDecision.reasons,
        usedAi: false,
        usedSemantic: false,
        fallbackUsed: false,
        originalQuery: rawQ,
        keywords: rawQ,
        semanticQuery: rawQ,
        chips: [],
        softPreferences: [],
        appliedFilters: this.compactAppliedFilters(traditionalQuery),
        confidence: 1,
        ambiguous: false,
        cacheHit: 'none',
        latencyMs,
      };

      this.searchAnalytics?.recordSearchEvent({
        query: rawQ,
        route: 'traditional',
        usedAi: false,
        usedSemantic: false,
        fallbackUsed: false,
        cacheHit: 'none',
        resultCount: result.meta.total,
        zeroResultRecovery: false,
        totalLatencyMs: latencyMs,
        appliedFilters: aiMeta.appliedFilters,
      });

      return {
        ...result,
        meta: {
          ...result.meta,
          ai: aiMeta,
        },
      };
    }

    const catalogVersion = await this.getCatalogVersion();
    const signatureHash = createHash('sha256')
      .update(
        JSON.stringify({
          ...query,
          q: rawQ.toLowerCase(),
          dismissed: Array.from(dismissedSet).sort(),
        }),
      )
      .digest('hex')
      .slice(0, 32);
    const resultCacheKey = CACHE_KEYS.SEARCH_AI_RESULTS(catalogVersion, signatureHash);

    const cachedResult = await this.redis.getJson<{
      success: boolean;
      data: unknown[];
      meta: { page: number; limit: number; total: number; totalPages: number; ai: AiSearchResponseMeta };
    }>(resultCacheKey);
    if (cachedResult) {
      const existingAi = cachedResult.meta.ai;
      const latencyMs = Date.now() - startedAt;
      this.searchAnalytics?.recordSearchEvent({
        query: rawQ,
        route: existingAi.fallbackUsed ? 'ai_fallback' : 'ai_hybrid',
        usedAi: existingAi.usedAi,
        usedSemantic: Boolean(existingAi.usedSemantic),
        fallbackUsed: existingAi.fallbackUsed,
        fallbackReason: existingAi.fallbackReason,
        cacheHit: 'results',
        resultCount: cachedResult.meta.total,
        zeroResultRecovery: Boolean(existingAi.recovery?.occurred),
        totalLatencyMs: latencyMs,
        appliedFilters: existingAi.appliedFilters,
      });

      return {
        ...cachedResult,
        meta: {
          ...cachedResult.meta,
          ai: {
            ...existingAi,
            cacheHit: 'results' as const,
            latencyMs,
          },
        },
      };
    }

    const parseOutcome = await this.parser.parseQuery(rawQ);
    const parsed = parseOutcome.parsed;

    if (!parsed) {
      // Graceful fallback to traditional search + deterministic constraint grounding & hybrid rescue
      const fallbackQuery: ProductQueryDto = {
        ...query,
        q: rawQ || undefined,
        sort: query.sort === 'relevance' ? undefined : query.sort,
      };
      let result: {
        success: boolean;
        data: unknown[];
        meta: {
          page: number;
          limit: number;
          total: number;
          totalPages: number;
          hasNextPage: boolean;
          hasPrevPage: boolean;
        };
      } = await this.products.listPublic(fallbackQuery);
      let usedSemanticFallback = false;
      let fallbackRecovery: HybridRecoveryInfo | undefined;
      let fallbackChips: AiFilterChip[] = [];
      let fallbackSoftPrefs: string[] = [];
      let fallbackAppliedFilters = this.compactAppliedFilters(fallbackQuery);
      let fallbackKeywords = rawQ;
      let fallbackEmbeddingLatencyMs = 0;
      let fallbackHybridSqlLatencyMs = 0;
      let fallbackEmbeddingTokens = 0;
      let fallbackEmbeddingCostUsd = 0;

      if (this.hybridSearch && rawQ) {
        try {
          let effectiveFallbackQuery: ProductQueryDto = {
            ...fallbackQuery,
            q: undefined,
            sort: 'relevance',
          };
          let explicitConstraints: GroundedSearchConstraints = {};
          let inferredConstraints: GroundedSearchConstraints = {};
          let shouldRunHybridFallback = result.meta.total === 0;

          if (this.grounding) {
            const ctx = await this.grounding.getCatalogContext();
            const deterministicIntent = this.grounding.buildDeterministicFallbackIntent(
              rawQ,
              ctx,
            );
            const merged = await this.mergeQueryWithIntent(
              query,
              deterministicIntent,
              dismissedSet,
            );
            explicitConstraints = merged.activeExplicit;
            inferredConstraints = merged.activeInferred;
            fallbackSoftPrefs = merged.activeSoftPreferences;
            fallbackChips = merged.activeChips;
            fallbackKeywords = deterministicIntent.keywords || rawQ;
            effectiveFallbackQuery = {
              ...merged.effectiveQuery,
              inStock:
                query.inStock !== undefined
                  ? query.inStock
                  : dismissedSet.has('instock')
                    ? undefined
                    : Boolean(
                        merged.effectiveQuery.size ||
                          merged.effectiveQuery.color ||
                          merged.effectiveQuery.inStock,
                      ),
            };
            const hasDeterministicConstraints =
              Object.keys(explicitConstraints).length > 0 ||
              Object.keys(inferredConstraints).length > 0 ||
              fallbackSoftPrefs.length > 0;
            if (hasDeterministicConstraints) {
              shouldRunHybridFallback = true;
            }
          }

          if (shouldRunHybridFallback) {
            const semanticFallback = await this.hybridSearch.executeHybridSearch({
              effectiveQuery: effectiveFallbackQuery,
              explicitConstraints,
              inferredConstraints,
              semanticQuery: rawQ,
              softPreferences: fallbackSoftPrefs,
            });
            if (semanticFallback?.response) {
              result = semanticFallback.response;
              usedSemanticFallback = semanticFallback.usedSemantic;
              fallbackRecovery = semanticFallback.recovery;
              fallbackEmbeddingLatencyMs = semanticFallback.embeddingLatencyMs;
              fallbackHybridSqlLatencyMs = semanticFallback.hybridSqlLatencyMs;
              fallbackEmbeddingTokens = semanticFallback.embeddingTokens;
              fallbackEmbeddingCostUsd = semanticFallback.embeddingCostUsd;
              fallbackAppliedFilters = this.compactAppliedFilters(effectiveFallbackQuery);
            }
          }
        } catch {
          // Keep traditional result safely
        }
      }

      const latencyMs = Date.now() - startedAt;

      const aiMeta: AiSearchResponseMeta = {
        route: 'ai',
        routeReasons: routeDecision.reasons,
        usedAi: false,
        usedSemantic: usedSemanticFallback,
        fallbackUsed: true,
        fallbackReason: parseOutcome.fallbackReason || 'ai_unavailable',
        originalQuery: rawQ,
        keywords: fallbackKeywords,
        semanticQuery: rawQ,
        chips: fallbackChips,
        softPreferences: fallbackSoftPrefs,
        appliedFilters: fallbackAppliedFilters,
        confidence: 0,
        ambiguous: false,
        recovery: fallbackRecovery,
        cacheHit: 'none',
        latencyMs,
      };

      this.searchAnalytics?.recordSearchEvent({
        query: rawQ,
        route: 'ai_fallback',
        usedAi: false,
        usedSemantic: usedSemanticFallback,
        fallbackUsed: true,
        fallbackReason: aiMeta.fallbackReason,
        cacheHit: 'none',
        resultCount: result.meta.total,
        zeroResultRecovery: Boolean(fallbackRecovery?.occurred),
        totalLatencyMs: latencyMs,
        aiParseLatencyMs: parseOutcome.latencyMs,
        embeddingLatencyMs: fallbackEmbeddingLatencyMs,
        hybridSqlLatencyMs: fallbackHybridSqlLatencyMs,
        embeddingTokens: fallbackEmbeddingTokens,
        estimatedCostUsd: fallbackEmbeddingCostUsd,
        appliedFilters: aiMeta.appliedFilters,
      });

      return {
        ...result,
        meta: {
          ...result.meta,
          ai: aiMeta,
        },
      };
    }

    const {
      effectiveQuery,
      activeChips,
      activeSoftPreferences,
      activeExplicit,
      activeInferred,
    } = await this.mergeQueryWithIntent(query, parsed, dismissedSet);

    const listQuery: ProductQueryDto = {
      ...effectiveQuery,
      inStock:
        query.inStock !== undefined
          ? query.inStock
          : dismissedSet.has('instock')
            ? undefined
            : Boolean(effectiveQuery.size || effectiveQuery.color || effectiveQuery.inStock),
    };

    let result;
    let usedSemantic = false;
    let embeddingLatencyMs = 0;
    let hybridSqlLatencyMs = 0;
    let embeddingTokens = 0;
    let embeddingCostUsd = 0;
    let recovery: HybridRecoveryInfo | undefined;

    if (this.hybridSearch) {
      const hybrid = await this.hybridSearch.executeHybridSearch({
        effectiveQuery: listQuery,
        explicitConstraints: activeExplicit,
        inferredConstraints: activeInferred,
        semanticQuery: parsed.semanticQuery,
        softPreferences: activeSoftPreferences,
      });
      result = hybrid.response;
      usedSemantic = hybrid.usedSemantic;
      embeddingLatencyMs = hybrid.embeddingLatencyMs;
      hybridSqlLatencyMs = hybrid.hybridSqlLatencyMs;
      embeddingTokens = hybrid.embeddingTokens;
      embeddingCostUsd = hybrid.embeddingCostUsd;
      recovery = hybrid.recovery;
    } else {
      result = await this.products.listPublic({
        ...listQuery,
        sort: listQuery.sort === 'relevance' ? undefined : listQuery.sort,
      });
    }

    const latencyMs = Date.now() - startedAt;

    const aiMeta: AiSearchResponseMeta = {
      route: 'ai',
      routeReasons: routeDecision.reasons,
      usedAi: true,
      usedSemantic,
      fallbackUsed: false,
      originalQuery: rawQ,
      keywords: parsed.keywords,
      semanticQuery: parsed.semanticQuery,
      chips: activeChips,
      softPreferences: activeSoftPreferences,
      appliedFilters: this.compactAppliedFilters(listQuery),
      confidence: parsed.confidence,
      ambiguous: parsed.ambiguous,
      clarificationHint: parsed.clarificationHint,
      recovery,
      modelVersion: parsed.modelVersion,
      cacheHit: parseOutcome.cacheHit ? 'intent' : 'none',
      latencyMs,
    };

    this.searchAnalytics?.recordSearchEvent({
      query: rawQ,
      route: 'ai_hybrid',
      usedAi: true,
      usedSemantic,
      fallbackUsed: false,
      cacheHit: parseOutcome.cacheHit ? 'intent' : 'none',
      resultCount: result.meta.total,
      zeroResultRecovery: Boolean(recovery?.occurred),
      totalLatencyMs: latencyMs,
      aiParseLatencyMs: parseOutcome.latencyMs,
      embeddingLatencyMs,
      hybridSqlLatencyMs,
      llmInputTokens: parseOutcome.cacheHit ? 0 : (parsed.usage?.inputTokens ?? 0),
      llmOutputTokens: parseOutcome.cacheHit ? 0 : (parsed.usage?.outputTokens ?? 0),
      embeddingTokens,
      estimatedCostUsd: (parseOutcome.cacheHit ? 0 : (parsed.usage?.estimatedCostUsd ?? 0)) + embeddingCostUsd,
      provider: parsed.usage?.provider,
      model: parsed.usage?.model ?? parsed.modelVersion,
      appliedFilters: aiMeta.appliedFilters,
    });

    const responsePayload = {
      ...result,
      meta: {
        ...result.meta,
        ai: aiMeta,
      },
    };

    await this.redis.setJson(resultCacheKey, responsePayload, CACHE_TTL.SEARCH_AI_RESULTS);
    return responsePayload;
  }

  async mergeQueryWithIntent(
    manual: AiSearchQueryDto,
    parsed: AiParsedSearchIntent,
    dismissedSet: Set<string>,
  ): Promise<{
    effectiveQuery: ProductQueryDto;
    activeChips: AiFilterChip[];
    activeSoftPreferences: string[];
    activeExplicit: GroundedSearchConstraints;
    activeInferred: GroundedSearchConstraints;
  }> {
    const isDismissed = (chipKey: string, chipId?: string) =>
      dismissedSet.has(chipKey.toLowerCase()) ||
      (chipId ? dismissedSet.has(chipId.toLowerCase()) : false);

    const aiHard: GroundedSearchConstraints = { ...parsed.hardConstraints };
    const activeInferred: GroundedSearchConstraints = { ...parsed.inferredConstraints };

    const stripConstraint = (key: string) => {
      const targetList = [aiHard, activeInferred];
      for (const target of targetList) {
        if (key === 'category') delete target.category;
        else if (key === 'collection') delete target.collection;
        else if (key === 'size') delete target.size;
        else if (key === 'color') delete target.colors;
        else if (key === 'fabric') delete target.fabric;
        else if (key === 'fit') delete target.fit;
        else if (key === 'pattern') delete target.pattern;
        else if (key === 'sleeveLength') delete target.sleeveLength;
        else if (key === 'occasion') delete target.occasion;
        else if (key === 'price') {
          delete target.minPricePaise;
          delete target.maxPricePaise;
        } else if (key === 'minRating') delete target.minRating;
        else if (key === 'minDiscount') delete target.minDiscount;
        else if (key === 'inStock') delete target.inStock;
        else if (key === 'newArrival') delete target.newArrival;
        else if (key === 'bestSeller') delete target.bestSeller;
        else if (key === 'featured') delete target.featured;
      }
    };

    const activeChips: AiFilterChip[] = [];
    for (const chip of parsed.chips) {
      if (isDismissed(chip.key, chip.id)) {
        stripConstraint(chip.key);
        continue;
      }

      if (chip.key === 'category' && manual.category) continue;
      if (chip.key === 'collection' && manual.collection) continue;
      if (chip.key === 'size' && manual.size) continue;
      if (chip.key === 'color' && manual.color) continue;
      if (chip.key === 'fabric' && manual.fabric) continue;
      if (chip.key === 'fit' && manual.fit) continue;
      if (chip.key === 'pattern' && manual.pattern) continue;
      if (chip.key === 'sleeveLength' && manual.sleeveLength) continue;
      if (chip.key === 'occasion' && manual.occasion) continue;
      if (chip.key === 'price' && (manual.minPrice !== undefined || manual.maxPrice !== undefined)) continue;
      if (chip.key === 'minRating' && manual.minRating !== undefined) continue;
      if (chip.key === 'minDiscount' && manual.minDiscount !== undefined) continue;

      activeChips.push(chip);
    }

    const activeSoftPreferences = parsed.softPreferences.filter(
      (pref) => !isDismissed('softPreference', `softPreference:${pref.toLowerCase()}`),
    );

    let resolvedManualColor = manual.color;
    if (manual.color && this.grounding) {
      const ctx: CatalogContextSnapshot = await this.grounding.getCatalogContext();
      const mapped = this.grounding.resolveColors([manual.color], ctx.colors);
      if (mapped.length > 0) {
        resolvedManualColor = mapped.join(',');
      }
    }

    const effectiveQuery: ProductQueryDto = {
      page: manual.page ?? 1,
      limit: manual.limit ?? 20,
      category: manual.category ?? aiHard.category,
      collection: manual.collection ?? aiHard.collection,
      q: parsed.keywords || undefined,
      minPrice: manual.minPrice ?? aiHard.minPricePaise,
      maxPrice: manual.maxPrice ?? aiHard.maxPricePaise,
      size: manual.size ?? aiHard.size,
      color: resolvedManualColor ?? (aiHard.colors?.length ? aiHard.colors.join(',') : undefined),
      fabric: manual.fabric ?? aiHard.fabric,
      fit: manual.fit ?? aiHard.fit,
      pattern: manual.pattern ?? aiHard.pattern,
      sleeveLength: manual.sleeveLength ?? aiHard.sleeveLength,
      occasion: manual.occasion ?? aiHard.occasion,
      minRating: manual.minRating ?? aiHard.minRating,
      minDiscount: manual.minDiscount ?? aiHard.minDiscount,
      inStock: manual.inStock ?? aiHard.inStock,
      newArrival: manual.newArrival ?? aiHard.newArrival,
      bestSeller: manual.bestSeller ?? aiHard.bestSeller,
      featured: manual.featured ?? aiHard.featured,
      sort: (manual.sort ?? parsed.sort ?? 'relevance') as SearchSortMode,
    };

    const activeExplicit: GroundedSearchConstraints = {
      category: effectiveQuery.category,
      collection: effectiveQuery.collection,
      size: effectiveQuery.size,
      colors: effectiveQuery.color ? effectiveQuery.color.split(',') : undefined,
      fabric: effectiveQuery.fabric,
      fit: effectiveQuery.fit,
      pattern: effectiveQuery.pattern,
      sleeveLength: effectiveQuery.sleeveLength,
      occasion: effectiveQuery.occasion,
      minPricePaise: effectiveQuery.minPrice,
      maxPricePaise: effectiveQuery.maxPrice,
      minRating: effectiveQuery.minRating,
      minDiscount: effectiveQuery.minDiscount,
      inStock: effectiveQuery.inStock,
      newArrival: effectiveQuery.newArrival,
      bestSeller: effectiveQuery.bestSeller,
      featured: effectiveQuery.featured,
    };

    for (const k of Object.keys(activeInferred) as (keyof GroundedSearchConstraints)[]) {
      const hasManualOverride =
        (k === 'category' && Boolean(manual.category)) ||
        (k === 'size' && Boolean(manual.size)) ||
        (k === 'colors' && Boolean(manual.color)) ||
        (k === 'fabric' && Boolean(manual.fabric)) ||
        (k === 'fit' && Boolean(manual.fit)) ||
        (k === 'pattern' && Boolean(manual.pattern)) ||
        (k === 'sleeveLength' && Boolean(manual.sleeveLength)) ||
        (k === 'occasion' && Boolean(manual.occasion)) ||
        ((k === 'minPricePaise' || k === 'maxPricePaise') &&
          (manual.minPrice !== undefined || manual.maxPrice !== undefined));
      if (hasManualOverride) {
        delete activeInferred[k];
      } else if (activeInferred[k] !== undefined) {
        delete activeExplicit[k];
      }
    }

    const verifiedChips = activeChips.filter((chip) => {
      if (chip.key === 'softPreference') return true;
      if (chip.key === 'category') return Boolean(effectiveQuery.category);
      if (chip.key === 'collection') return Boolean(effectiveQuery.collection);
      if (chip.key === 'size') return Boolean(effectiveQuery.size);
      if (chip.key === 'color') return Boolean(effectiveQuery.color);
      if (chip.key === 'fabric') return Boolean(effectiveQuery.fabric);
      if (chip.key === 'fit') return Boolean(effectiveQuery.fit);
      if (chip.key === 'pattern') return Boolean(effectiveQuery.pattern);
      if (chip.key === 'sleeveLength') return Boolean(effectiveQuery.sleeveLength);
      if (chip.key === 'occasion') return Boolean(effectiveQuery.occasion);
      if (chip.key === 'price') return effectiveQuery.minPrice !== undefined || effectiveQuery.maxPrice !== undefined;
      if (chip.key === 'minRating') return effectiveQuery.minRating !== undefined;
      if (chip.key === 'minDiscount') return effectiveQuery.minDiscount !== undefined;
      if (chip.key === 'inStock') return Boolean(effectiveQuery.inStock);
      if (chip.key === 'newArrival') return Boolean(effectiveQuery.newArrival);
      if (chip.key === 'bestSeller') return Boolean(effectiveQuery.bestSeller);
      if (chip.key === 'featured') return Boolean(effectiveQuery.featured);
      return true;
    });

    return {
      effectiveQuery,
      activeChips: verifiedChips,
      activeSoftPreferences,
      activeExplicit,
      activeInferred,
    };
  }

  private compactAppliedFilters(q: ProductQueryDto): Record<string, string | number | boolean> {
    const out: Record<string, string | number | boolean> = {};
    const keys: (keyof ProductQueryDto)[] = [
      'category',
      'collection',
      'size',
      'color',
      'fabric',
      'fit',
      'pattern',
      'sleeveLength',
      'occasion',
      'minPrice',
      'maxPrice',
      'minRating',
      'minDiscount',
      'inStock',
      'newArrival',
      'bestSeller',
      'featured',
      'sort',
    ];
    for (const k of keys) {
      const val = q[k];
      if (val !== undefined && val !== '' && val !== false) {
        out[k] = val;
      }
    }
    return out;
  }

  async trendingTerms(): Promise<{ terms: string[] }> {
    return this.redis.cacheOrFetch(
      'search:trending-terms',
      async () => {
        const categories = await this.prisma.category.findMany({
          where: { deletedAt: null, isVisible: true },
          take: 6,
          orderBy: { sortOrder: 'asc' },
          select: { name: true },
        });
        const base = categories.map((c) => c.name);
        const curated = ['Combed Cotton Shirts', 'Relaxed Everyday Tees', 'Belgian Linen', 'Relaxed Trousers'];
        const merged = [...new Set([...base, ...curated])].slice(0, 8);
        return { terms: merged };
      },
      300,
    );
  }

  async suggestions(q: string): Promise<SearchSuggestionItem[]> {
    const trimmed = q.trim();
    if (trimmed.length < 2) return [];

    const normalizedKey = trimmed.toLowerCase().slice(0, 64);
    return this.redis.cacheOrFetch(
      `search:suggestions:${normalizedKey}`,
      async () => {
        try {
          const ranked = await this.prisma.$queryRaw<
            {
              id: string;
              title: string;
              slug: string;
              cover_image_url: string | null;
              min_price_paise: number;
              max_discount_percent: number;
              avg_rating: number;
            }[]
          >`
            SELECT
              id,
              title,
              slug,
              cover_image_url,
              min_price_paise,
              max_discount_percent,
              avg_rating,
              (
                ts_rank(
                  setweight(to_tsvector('english', title), 'A') ||
                  setweight(to_tsvector('english', COALESCE(fabric, '') || ' ' || COALESCE(pattern, '') || ' ' || COALESCE(fit, '') || ' ' || COALESCE(occasion, '')), 'B') ||
                  setweight(to_tsvector('english', COALESCE(description, '')), 'C'),
                  websearch_to_tsquery('english', ${trimmed})
                ) * 2.0 +
                COALESCE(word_similarity(lower(${trimmed}), lower(title || ' ' || COALESCE(fabric, ''))), 0) * 1.6 +
                CASE WHEN lower(title) LIKE lower(${trimmed + '%'}) THEN 1.2 ELSE 0 END
              ) AS score
            FROM products
            WHERE status = 'ACTIVE'
              AND deleted_at IS NULL
              AND (
                to_tsvector('english', title || ' ' || COALESCE(description, '') || ' ' || COALESCE(fabric, '') || ' ' || COALESCE(pattern, '') || ' ' || COALESCE(fit, '') || ' ' || COALESCE(occasion, '')) @@ websearch_to_tsquery('english', ${trimmed})
                OR word_similarity(lower(${trimmed}), lower(title || ' ' || COALESCE(fabric, ''))) >= 0.35
                OR lower(title) LIKE lower(${'%' + trimmed + '%'})
                OR lower(COALESCE(fabric, '')) LIKE lower(${'%' + trimmed + '%'})
              )
            ORDER BY score DESC, view_count DESC
            LIMIT 8
          `;
          if (ranked.length > 0) {
            return ranked.map((m) => ({
              id: m.id,
              title: m.title,
              slug: m.slug,
              coverImageUrl: m.cover_image_url,
              minPricePaise: m.min_price_paise ?? 0,
              maxDiscountPercent: m.max_discount_percent ?? 0,
              avgRating: m.avg_rating ?? 0,
            }));
          }
        } catch {
          // Graceful fallback if pg_trgm extension or FTS syntax fails on partial query
        }

        const fallback = await this.prisma.product.findMany({
          where: {
            status: 'ACTIVE',
            deletedAt: null,
            OR: [
              { title: { contains: trimmed, mode: 'insensitive' } },
              { fabric: { contains: trimmed, mode: 'insensitive' } },
              { pattern: { contains: trimmed, mode: 'insensitive' } },
              { fit: { contains: trimmed, mode: 'insensitive' } },
              { occasion: { contains: trimmed, mode: 'insensitive' } },
              { tags: { has: trimmed.toLowerCase() } },
            ],
          },
          select: {
            id: true,
            title: true,
            slug: true,
            coverImageUrl: true,
            minPricePaise: true,
            maxDiscountPercent: true,
            avgRating: true,
          },
          take: 8,
        });

        return fallback;
      },
      60,
    );
  }
}
