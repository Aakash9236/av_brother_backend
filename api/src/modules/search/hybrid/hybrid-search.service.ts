import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../core/database/prisma.service';
import { createPaginatedResponse } from '../../../shared/dto/pagination.dto';
import { ProductQueryDto } from '../../products/dto/product.dto';
import { ProductsService } from '../../products/products.service';
import { GroundedSearchConstraints } from '../ai/ai-provider.types';
import { VectorSearchCandidate, VectorSearchService } from '../semantic/vector-search.service';

export interface HybridSearchExecutionInput {
  effectiveQuery: ProductQueryDto;
  explicitConstraints: GroundedSearchConstraints;
  inferredConstraints: GroundedSearchConstraints;
  semanticQuery: string;
  softPreferences: string[];
}

export interface HybridRecoveryInfo {
  occurred: boolean;
  message: string;
  relaxedConstraints: string[];
  preservedConstraints: string[];
  suggestedQuery?: Partial<ProductQueryDto>;
}

export interface HybridSearchResult {
  response: ReturnType<typeof createPaginatedResponse>;
  usedSemantic: boolean;
  embeddingLatencyMs: number;
  hybridSqlLatencyMs: number;
  embeddingTokens: number;
  embeddingCostUsd: number;
  recovery?: HybridRecoveryInfo;
}

const RRF_K = 60;
const WEIGHT_FTS = 1.0;
const WEIGHT_TRGM = 0.8;
const WEIGHT_VECTOR = 1.15;
const WEIGHT_SOFT = 0.45;
const WEIGHT_MERCH = 0.35;

interface EligibleProductSignal {
  id: string;
  title: string;
  shortDescription: string | null;
  fabric: string | null;
  fit: string | null;
  pattern: string | null;
  occasion: string | null;
  tags: string[];
  avgRating: number;
  reviewCount: number;
  viewCount: number;
  isBestSeller: boolean;
  isFeatured: boolean;
}

@Injectable()
export class HybridSearchService {
  private readonly logger = new Logger(HybridSearchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly products: ProductsService,
    private readonly vectorSearch: VectorSearchService,
  ) {}

  /**
   * Computes Reciprocal Rank Fusion scores from strictly separated ordered rank lists.
   * Incompatible raw metrics (ts_rank, pg_trgm, cosine similarity, viewCount) are never added raw.
   */
  computeReciprocalRankFusion(params: {
    eligibleIds: Set<string>;
    ftsOrderedIds: string[];
    trgmOrderedIds: string[];
    vectorOrderedIds: string[];
    softPrefOrderedIds: string[];
    merchOrderedIds: string[];
  }): { id: string; score: number }[] {
    const scores = new Map<string, number>();

    const addRankList = (ids: string[], weight: number) => {
      let rank = 1;
      const seen = new Set<string>();
      for (const id of ids) {
        if (!params.eligibleIds.has(id) || seen.has(id)) continue;
        seen.add(id);
        const contribution = weight / (RRF_K + rank);
        scores.set(id, (scores.get(id) ?? 0) + contribution);
        rank++;
      }
    };

    addRankList(params.ftsOrderedIds, WEIGHT_FTS);
    addRankList(params.trgmOrderedIds, WEIGHT_TRGM);
    addRankList(params.vectorOrderedIds, WEIGHT_VECTOR);
    addRankList(params.softPrefOrderedIds, WEIGHT_SOFT);
    addRankList(params.merchOrderedIds, WEIGHT_MERCH);

    // Ensure every eligible item still gets a baseline merch score if present
    for (const id of params.eligibleIds) {
      if (!scores.has(id)) {
        scores.set(id, 0);
      }
    }

    return Array.from(scores.entries())
      .map(([id, score]) => ({ id, score }))
      .sort((a, b) => b.score - a.score);
  }

  async executeHybridSearch(input: HybridSearchExecutionInput): Promise<HybridSearchResult> {
    const { effectiveQuery, semanticQuery, softPreferences } = input;
    const page = effectiveQuery.page ?? 1;
    const limit = Math.min(effectiveQuery.limit ?? 20, 100);
    const skip = (page - 1) * limit;

    // 1. Embed query if embedding provider is configured (cached in Redis)
    const embeddingOutcome = semanticQuery
      ? await this.vectorSearch.embedSearchQuery(semanticQuery)
      : null;

    const sqlStartedAt = Date.now();

    // 2. Enforce hard constraints FIRST in PostgreSQL (price, size, color, category, stock, status)
    const { where: hardWhere, orderBy: explicitOrderBy } = await this.products.buildPublicQuerySpec(
      effectiveQuery,
      { includeTextFilter: false },
    );

    const eligibleRows = await this.prisma.product.findMany({
      where: hardWhere,
      select: {
        id: true,
        title: true,
        shortDescription: true,
        fabric: true,
        fit: true,
        pattern: true,
        occasion: true,
        tags: true,
        avgRating: true,
        reviewCount: true,
        viewCount: true,
        isBestSeller: true,
        isFeatured: true,
      },
      take: 1000,
    });

    // 3. If hard constraints already yielded 0 products, attempt intelligent zero-result recovery
    if (eligibleRows.length === 0) {
      const recovered = await this.attemptZeroResultRecovery(input, embeddingOutcome?.vector);
      const hybridSqlLatencyMs = Date.now() - sqlStartedAt;
      if (recovered) {
        return {
          response: recovered.response,
          usedSemantic: Boolean(embeddingOutcome?.vector),
          embeddingLatencyMs: embeddingOutcome?.latencyMs ?? 0,
          hybridSqlLatencyMs,
          embeddingTokens: embeddingOutcome?.usage?.inputTokens ?? 0,
          embeddingCostUsd: embeddingOutcome?.usage?.estimatedCostUsd ?? 0,
          recovery: recovered.recovery,
        };
      }

      return {
        response: createPaginatedResponse([], 0, page, limit),
        usedSemantic: Boolean(embeddingOutcome?.vector),
        embeddingLatencyMs: embeddingOutcome?.latencyMs ?? 0,
        hybridSqlLatencyMs,
        embeddingTokens: embeddingOutcome?.usage?.inputTokens ?? 0,
        embeddingCostUsd: embeddingOutcome?.usage?.estimatedCostUsd ?? 0,
      };
    }

    const eligibleIds = new Set(eligibleRows.map((r) => r.id));

    // 4. Retrieve separate rank-ordered signals (FTS, trigram, vector)
    const keywordQuery = (effectiveQuery.q || '').trim();
    const [ftsAndTrgm, vectorHits] = await Promise.all([
      keywordQuery ? this.fetchKeywordAndTrigramRanks(keywordQuery, 150) : Promise.resolve({ fts: [], trgm: [] }),
      embeddingOutcome?.vector
        ? this.vectorSearch.searchSimilarProducts(embeddingOutcome.vector, {
            limit: keywordQuery ? 80 : 20,
            minSimilarity: keywordQuery ? 0.40 : 0.46,
          })
        : Promise.resolve([] as VectorSearchCandidate[]),
    ]);

    const ftsInEligible = ftsAndTrgm.fts.filter((id) => eligibleIds.has(id));
    const trgmInEligible = ftsAndTrgm.trgm.filter((id) => eligibleIds.has(id));
    const vecHitsInEligible = vectorHits.filter((h) => eligibleIds.has(h.productId));

    const hasStrictCatalogFilters = Boolean(
      effectiveQuery.category ||
        effectiveQuery.collection ||
        effectiveQuery.size ||
        effectiveQuery.color ||
        effectiveQuery.fabric ||
        effectiveQuery.fit ||
        effectiveQuery.pattern ||
        effectiveQuery.sleeveLength ||
        effectiveQuery.occasion ||
        effectiveQuery.minPrice !== undefined ||
        effectiveQuery.maxPrice !== undefined ||
        effectiveQuery.minRating !== undefined ||
        effectiveQuery.minDiscount !== undefined ||
        effectiveQuery.newArrival ||
        effectiveQuery.bestSeller ||
        effectiveQuery.featured,
    );
    const isBareGenericBrowse =
      /^(?:clothes|clothing|outfit|outfits|apparel|fashion|wear|dress me|something to wear)\.?$/i.test(
        keywordQuery,
      );

    // On unconstrained lifestyle queries (e.g. "Comfortable outfit for airport travel") with no FTS/trigram hits,
    // prune trailing low-margin similarity scores relative to the top semantic hit so unrelated items aren't dumped.
    let vecInEligible: string[];
    if (
      vecHitsInEligible.length > 0 &&
      !hasStrictCatalogFilters &&
      ftsInEligible.length === 0 &&
      trgmInEligible.length === 0 &&
      !isBareGenericBrowse
    ) {
      const topSim = vecHitsInEligible[0]!.similarity;
      const adaptiveFloor = Math.max(0.42, topSim - 0.025);
      vecInEligible = vecHitsInEligible
        .filter((h) => h.similarity >= adaptiveFloor)
        .slice(0, 18)
        .map((h) => h.productId);
    } else {
      vecInEligible = vecHitsInEligible.map((h) => h.productId);
    }

    // Filter candidate pool when explicit keywords or vector candidates exist;
    // if strict keyword narrowing yields 0 but hard constraints have valid matches,
    // allow semantic/soft-preference fallback or trigger recovery if completely unrelated.
    let candidatePoolIds = new Set<string>();
    const hasSearchTextSignal = Boolean(keywordQuery || embeddingOutcome?.vector);

    if (hasSearchTextSignal) {
      for (const id of ftsInEligible) candidatePoolIds.add(id);
      for (const id of trgmInEligible) candidatePoolIds.add(id);
      for (const id of vecInEligible) candidatePoolIds.add(id);

      // If keyword tokens didn't match literally and no vector hits exist, match soft preferences/tokens gently
      if (candidatePoolIds.size === 0) {
        const softTokenHits = this.matchByLooseTokensAndSoftPrefs(
          eligibleRows,
          keywordQuery,
          softPreferences,
        );
        for (const id of softTokenHits) candidatePoolIds.add(id);
      }

      // If still 0 within eligible pool (e.g. "silk tuxedo" with category=men-t-shirts), trigger recovery
      if (candidatePoolIds.size === 0) {
        const recovered = await this.attemptZeroResultRecovery(input, embeddingOutcome?.vector);
        const hybridSqlLatencyMs = Date.now() - sqlStartedAt;
        if (recovered) {
          return {
            response: recovered.response,
            usedSemantic: Boolean(embeddingOutcome?.vector),
            embeddingLatencyMs: embeddingOutcome?.latencyMs ?? 0,
            hybridSqlLatencyMs,
            embeddingTokens: embeddingOutcome?.usage?.inputTokens ?? 0,
            embeddingCostUsd: embeddingOutcome?.usage?.estimatedCostUsd ?? 0,
            recovery: recovered.recovery,
          };
        }
        return {
          response: createPaginatedResponse([], 0, page, limit),
          usedSemantic: Boolean(embeddingOutcome?.vector),
          embeddingLatencyMs: embeddingOutcome?.latencyMs ?? 0,
          hybridSqlLatencyMs,
          embeddingTokens: embeddingOutcome?.usage?.inputTokens ?? 0,
          embeddingCostUsd: embeddingOutcome?.usage?.estimatedCostUsd ?? 0,
        };
      }
    } else {
      candidatePoolIds = eligibleIds;
    }

    const activePoolRows = eligibleRows.filter((r) => candidatePoolIds.has(r.id));

    // 5. Explicit user sort overrides RRF ranking order while preserving exact filtered candidate set
    if (effectiveQuery.sort && effectiveQuery.sort !== 'relevance') {
      const candidateArray = Array.from(candidatePoolIds);
      const scopedWhere: Prisma.ProductWhereInput = {
        ...hardWhere,
        id: { in: candidateArray },
      };
      const [items, total] = await Promise.all([
        this.prisma.product.findMany({
          where: scopedWhere,
          skip,
          take: limit,
          orderBy: explicitOrderBy,
          include: {
            category: { select: { id: true, name: true, slug: true } },
            images: { orderBy: { sortOrder: 'asc' }, take: 2, select: { url: true, altText: true } },
            variants: {
              where: { isActive: true },
              orderBy: [{ isDefault: 'desc' }, { sellingPricePaise: 'asc' }],
              select: {
                id: true,
                title: true,
                mrpPaise: true,
                sellingPricePaise: true,
                inventory: { select: { quantityAvailable: true } },
                attributes: {
                  select: {
                    attribute: { select: { slug: true, name: true } },
                    attributeValue: { select: { value: true, colorHex: true } },
                  },
                },
              },
            },
            _count: { select: { reviews: { where: { status: 'PUBLISHED' } } } },
          },
        }),
        this.prisma.product.count({ where: scopedWhere }),
      ]);
      // Reuse ProductsService enrichment for pricing/ratings parity
      const enriched = await this.products.loadEnrichedCardsByIds(
        items.map((i) => i.id),
        scopedWhere,
      );
      return {
        response: createPaginatedResponse(enriched, total, page, limit),
        usedSemantic: vecInEligible.length > 0,
        embeddingLatencyMs: embeddingOutcome?.latencyMs ?? 0,
        hybridSqlLatencyMs: Date.now() - sqlStartedAt,
        embeddingTokens: embeddingOutcome?.usage?.inputTokens ?? 0,
        embeddingCostUsd: embeddingOutcome?.usage?.estimatedCostUsd ?? 0,
      };
    }

    // 6. Reciprocal Rank Fusion ranking
    const softPrefOrderedIds = this.rankBySoftPreferences(activePoolRows, softPreferences);
    const merchOrderedIds = [...activePoolRows]
      .sort((a, b) => {
        const scoreA =
          a.avgRating * 2 +
          Math.min(a.reviewCount, 20) * 0.1 +
          (a.isBestSeller ? 1.5 : 0) +
          (a.isFeatured ? 0.8 : 0) +
          Math.log10(Math.max(1, a.viewCount + 1));
        const scoreB =
          b.avgRating * 2 +
          Math.min(b.reviewCount, 20) * 0.1 +
          (b.isBestSeller ? 1.5 : 0) +
          (b.isFeatured ? 0.8 : 0) +
          Math.log10(Math.max(1, b.viewCount + 1));
        return scoreB - scoreA;
      })
      .map((r) => r.id);

    const fused = this.computeReciprocalRankFusion({
      eligibleIds: candidatePoolIds,
      ftsOrderedIds: ftsInEligible,
      trgmOrderedIds: trgmInEligible,
      vectorOrderedIds: vecInEligible,
      softPrefOrderedIds,
      merchOrderedIds,
    });

    const total = fused.length;
    const pageIds = fused.slice(skip, skip + limit).map((f) => f.id);
    const hydrated = await this.products.loadEnrichedCardsByIds(pageIds, hardWhere);

    return {
      response: createPaginatedResponse(hydrated, total, page, limit),
      usedSemantic: vecInEligible.length > 0,
      embeddingLatencyMs: embeddingOutcome?.latencyMs ?? 0,
      hybridSqlLatencyMs: Date.now() - sqlStartedAt,
      embeddingTokens: embeddingOutcome?.usage?.inputTokens ?? 0,
      embeddingCostUsd: embeddingOutcome?.usage?.estimatedCostUsd ?? 0,
    };
  }

  private async fetchKeywordAndTrigramRanks(
    keywordQuery: string,
    limit: number,
  ): Promise<{ fts: string[]; trgm: string[] }> {
    const clean = keywordQuery.trim();
    if (!clean) return { fts: [], trgm: [] };

    try {
      const [ftsRows, trgmRows] = await Promise.all([
        this.prisma.$queryRaw<{ id: string }[]>`
          SELECT id
          FROM products
          WHERE status = 'ACTIVE'
            AND deleted_at IS NULL
            AND (
              setweight(to_tsvector('english', title), 'A') ||
              setweight(to_tsvector('english', COALESCE(fabric, '') || ' ' || COALESCE(pattern, '') || ' ' || COALESCE(fit, '') || ' ' || COALESCE(occasion, '') || ' ' || array_to_string(tags, ' ')), 'B') ||
              setweight(to_tsvector('english', COALESCE(short_description, '') || ' ' || COALESCE(description, '')), 'C')
            ) @@ websearch_to_tsquery('english', ${clean})
          ORDER BY ts_rank_cd(
            setweight(to_tsvector('english', title), 'A') ||
            setweight(to_tsvector('english', COALESCE(fabric, '') || ' ' || COALESCE(pattern, '') || ' ' || COALESCE(fit, '') || ' ' || COALESCE(occasion, '') || ' ' || array_to_string(tags, ' ')), 'B') ||
            setweight(to_tsvector('english', COALESCE(short_description, '') || ' ' || COALESCE(description, '')), 'C'),
            websearch_to_tsquery('english', ${clean})
          ) DESC
          LIMIT ${limit}
        `,
        this.prisma.$queryRaw<{ id: string }[]>`
          SELECT id
          FROM products
          WHERE status = 'ACTIVE'
            AND deleted_at IS NULL
            AND (
              word_similarity(lower(${clean}), lower(title)) >= 0.30
              OR word_similarity(lower(${clean}), lower(COALESCE(fabric, '') || ' ' || COALESCE(occasion, ''))) >= 0.32
              OR lower(title) LIKE lower(${'%' + clean + '%'})
            )
          ORDER BY GREATEST(
            word_similarity(lower(${clean}), lower(title)),
            word_similarity(lower(${clean}), lower(COALESCE(fabric, '') || ' ' || COALESCE(occasion, '')))
          ) DESC
          LIMIT ${limit}
        `,
      ]);

      return {
        fts: ftsRows.map((r) => r.id),
        trgm: trgmRows.map((r) => r.id),
      };
    } catch (err) {
      this.logger.warn(
        `Postgres FTS/trigram query failed, falling back to Prisma token match: ${err instanceof Error ? err.message : String(err)}`,
      );
      const tokens = clean.split(/\s+/).filter((t) => t.length >= 2).slice(0, 5);
      if (tokens.length === 0) return { fts: [], trgm: [] };
      const rows = await this.prisma.product.findMany({
        where: {
          status: 'ACTIVE',
          deletedAt: null,
          OR: tokens.flatMap((t) => [
            { title: { contains: t, mode: 'insensitive' as const } },
            { fabric: { contains: t, mode: 'insensitive' as const } },
            { occasion: { contains: t, mode: 'insensitive' as const } },
            { tags: { has: t.toLowerCase() } },
          ]),
        },
        select: { id: true },
        take: limit,
      });
      return { fts: rows.map((r) => r.id), trgm: [] };
    }
  }

  private matchByLooseTokensAndSoftPrefs(
    rows: EligibleProductSignal[],
    keywordQuery: string,
    softPreferences: string[],
  ): string[] {
    const terms = Array.from(
      new Set(
        [...keywordQuery.toLowerCase().split(/\s+/), ...softPreferences.map((s) => s.toLowerCase())]
          .map((t) => t.trim())
          .filter((t) => t.length >= 3),
      ),
    );
    if (terms.length === 0) return rows.map((r) => r.id);

    const scored: { id: string; hits: number }[] = [];
    for (const r of rows) {
      const hay = `${r.title} ${r.shortDescription ?? ''} ${r.fabric ?? ''} ${r.fit ?? ''} ${r.occasion ?? ''} ${r.tags.join(' ')}`.toLowerCase();
      let hits = 0;
      for (const t of terms) {
        if (hay.includes(t)) hits++;
      }
      if (hits > 0) scored.push({ id: r.id, hits });
    }
    scored.sort((a, b) => b.hits - a.hits);
    return scored.map((s) => s.id);
  }

  private rankBySoftPreferences(
    rows: EligibleProductSignal[],
    softPreferences: string[],
  ): string[] {
    if (!softPreferences || softPreferences.length === 0) return [];
    const tokens = softPreferences.map((s) => s.toLowerCase().trim()).filter(Boolean);
    const scored: { id: string; matches: number }[] = [];
    for (const r of rows) {
      const hay = `${r.title} ${r.shortDescription ?? ''} ${r.fabric ?? ''} ${r.fit ?? ''} ${r.pattern ?? ''} ${r.occasion ?? ''} ${r.tags.join(' ')}`.toLowerCase();
      let matches = 0;
      for (const t of tokens) {
        if (hay.includes(t)) matches++;
      }
      if (matches > 0) scored.push({ id: r.id, matches });
    }
    scored.sort((a, b) => b.matches - a.matches);
    return scored.map((s) => s.id);
  }

  /**
   * Relaxes soft/inferred attributes first while strictly preserving explicit
   * price, size, stock, and category constraints whenever possible, and only returns
   * alternatives backed by real catalog matches.
   */
  private async attemptZeroResultRecovery(
    input: HybridSearchExecutionInput,
    queryVector?: number[],
  ): Promise<{
    response: ReturnType<typeof createPaginatedResponse>;
    recovery: HybridRecoveryInfo;
  } | null> {
    const base = input.effectiveQuery;
    const explicit = input.explicitConstraints;
    const inferred = input.inferredConstraints;
    const page = base.page ?? 1;
    const limit = Math.min(base.limit ?? 20, 100);
    const skip = (page - 1) * limit;

    type RelaxationPlan = {
      label: string;
      relaxed: string[];
      candidateQuery: ProductQueryDto;
    };

    const plans: RelaxationPlan[] = [];

    // Plan 1: Drop restrictive keyword string (keep ALL structured constraints + price + size + stock)
    if (base.q) {
      plans.push({
        label: 'exact keyword terms',
        relaxed: ['exact wording'],
        candidateQuery: { ...base, q: undefined },
      });
    }

    // Plan 2: Relax inferred attributes (e.g. inferred occasion/fit/pattern) while preserving ALL explicit requirements
    const inferredRelaxedNames: string[] = [];
    const withoutInferred: ProductQueryDto = { ...base, q: undefined };
    if (inferred.occasion && !explicit.occasion && withoutInferred.occasion) {
      delete withoutInferred.occasion;
      inferredRelaxedNames.push(inferred.occasion);
    }
    if (inferred.fit && !explicit.fit && withoutInferred.fit) {
      delete withoutInferred.fit;
      inferredRelaxedNames.push(inferred.fit);
    }
    if (inferred.pattern && !explicit.pattern && withoutInferred.pattern) {
      delete withoutInferred.pattern;
      inferredRelaxedNames.push(inferred.pattern);
    }
    if (inferred.fabric && !explicit.fabric && withoutInferred.fabric) {
      delete withoutInferred.fabric;
      inferredRelaxedNames.push(inferred.fabric);
    }
    if (inferredRelaxedNames.length > 0) {
      plans.push({
        label: inferredRelaxedNames.join(', '),
        relaxed: inferredRelaxedNames,
        candidateQuery: withoutInferred,
      });
    }

    // Plan 3: Preserve explicit price + size + stock + category, relax secondary style attributes
    const secondaryKeys: { key: keyof ProductQueryDto; label: string }[] = [
      { key: 'pattern', label: String(base.pattern || 'pattern') },
      { key: 'sleeveLength', label: String(base.sleeveLength || 'sleeve length') },
      { key: 'fit', label: String(base.fit || 'fit') },
      { key: 'occasion', label: String(base.occasion || 'occasion') },
      { key: 'color', label: String(base.color || 'color') },
      { key: 'fabric', label: String(base.fabric || 'fabric') },
    ];

    let progressiveQuery: ProductQueryDto = { ...withoutInferred };
    const progressiveRelaxed: string[] = [...inferredRelaxedNames];
    for (const step of secondaryKeys) {
      if (progressiveQuery[step.key]) {
        const nextQuery = { ...progressiveQuery };
        delete nextQuery[step.key];
        progressiveRelaxed.push(step.label);
        plans.push({
          label: progressiveRelaxed.join(', '),
          relaxed: [...progressiveRelaxed],
          candidateQuery: nextQuery,
        });
        progressiveQuery = nextQuery;
      }
    }

    for (const plan of plans) {
      const { where } = await this.products.buildPublicQuerySpec(plan.candidateQuery, {
        includeTextFilter: false,
      });
      const count = await this.prisma.product.count({ where });
      if (count === 0) continue;

      let orderedIds: string[] = [];
      if (queryVector && queryVector.length > 0) {
        const simHits = await this.vectorSearch.searchSimilarProducts(queryVector, {
          limit: 40,
          minSimilarity: 0.35,
        });
        const eligibleSet = new Set(
          (await this.prisma.product.findMany({ where, select: { id: true }, take: 200 })).map((r) => r.id),
        );
        orderedIds = simHits.map((h) => h.productId).filter((id) => eligibleSet.has(id));
      }

      let items;
      if (orderedIds.length > 0) {
        items = await this.products.loadEnrichedCardsByIds(
          orderedIds.slice(skip, skip + limit),
          where,
        );
      } else {
        const fallback = await this.products.listPublic({
          ...plan.candidateQuery,
          sort: plan.candidateQuery.sort === 'relevance' ? 'popular' : plan.candidateQuery.sort,
        });
        items = fallback.data;
      }

      if (items.length === 0) continue;

      const preserved: string[] = [];
      if (plan.candidateQuery.category) preserved.push(plan.candidateQuery.category.replace(/-/g, ' '));
      if (plan.candidateQuery.fabric) preserved.push(plan.candidateQuery.fabric);
      if (plan.candidateQuery.size) preserved.push(`Size ${plan.candidateQuery.size}`);
      if (plan.candidateQuery.maxPrice) {
        preserved.push(`Under ₹${Math.round(plan.candidateQuery.maxPrice / 100).toLocaleString('en-IN')}`);
      }
      if (plan.candidateQuery.inStock) preserved.push('In Stock');

      const summaryTarget = preserved.length > 0 ? preserved.join(' · ') : 'similar pieces';
      return {
        response: createPaginatedResponse(items, Math.max(count, items.length), page, limit),
        recovery: {
          occurred: true,
          message: `No exact matches found. Showing available alternatives matching ${summaryTarget}.`,
          relaxedConstraints: plan.relaxed,
          preservedConstraints: preserved,
          suggestedQuery: plan.candidateQuery,
        },
      };
    }

    return null;
  }
}
