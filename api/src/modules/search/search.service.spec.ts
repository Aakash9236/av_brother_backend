import { SearchService } from './search.service';
import { SearchIntentRouter } from './ai/search-intent-router.service';
import { CatalogGroundingService } from './ai/catalog-grounding.service';

describe('SearchService', () => {
  const mockPrisma = {
    $queryRaw: jest.fn(),
    product: { findMany: jest.fn() },
    category: { findMany: jest.fn() },
    collection: { findMany: jest.fn() },
    attribute: { findMany: jest.fn() },
  };
  const mockRedis = {
    cacheOrFetch: jest.fn(async (_key: string, fn: () => Promise<unknown>) => fn()),
    get: jest.fn().mockResolvedValue('1'),
    getJson: jest.fn().mockResolvedValue(null),
    setJson: jest.fn().mockResolvedValue(undefined),
    incr: jest.fn().mockResolvedValue(2),
    del: jest.fn().mockResolvedValue(undefined),
  };
  const mockProducts = {
    listPublic: jest.fn().mockResolvedValue({
      success: true,
      data: [{ id: 'p1', title: 'Belgian Linen Mandarin Shirt' }],
      meta: { page: 1, limit: 20, total: 1, totalPages: 1 },
    }),
  };
  const mockParser = {
    parseQuery: jest.fn(),
  };
  const mockProviders = {
    getCapabilities: jest.fn().mockReturnValue({
      enabled: true,
      llmConfigured: true,
      embeddingConfigured: false,
      llmProvider: 'openai',
      embeddingProvider: null,
    }),
  };

  const mockHybrid = {
    executeHybridSearch: jest.fn(),
  };
  const mockAnalytics = {
    recordSearchEvent: jest.fn(),
  };

  let service: SearchService;
  let router: SearchIntentRouter;
  let grounding: CatalogGroundingService;

  beforeEach(() => {
    jest.clearAllMocks();
    router = new SearchIntentRouter();
    grounding = new CatalogGroundingService(mockPrisma as never, mockRedis as never);
    jest.spyOn(grounding, 'getCatalogContext').mockResolvedValue({
      categories: [{ slug: 'men-shirts', name: 'Shirts', parentSlug: 'men' }],
      collections: [],
      sizes: ['S', 'M', 'L', 'XL'],
      colors: ['Espresso Black', 'Ivory Cream'],
      fabrics: ['Belgian-Indian Linen Blend'],
      fits: ['Regular Fit'],
      patterns: ['Solid'],
      sleeveLengths: ['Full Sleeves'],
      occasions: ['Formal & Occasion Wear'],
      minCatalogPricePaise: 129900,
      maxCatalogPricePaise: 1899900,
    });
    service = new SearchService(
      mockPrisma as never,
      mockRedis as never,
      mockProducts as never,
      router,
      mockParser as never,
      grounding,
      mockProviders as never,
      mockHybrid as never,
      mockAnalytics as never,
    );
  });

  it('ignores single-character queries cleanly', async () => {
    expect(await service.suggestions('a')).toEqual([]);
    expect(mockPrisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('returns trigram-ranked suggestions with pricing & rating metadata', async () => {
    mockPrisma.$queryRaw.mockResolvedValue([
      {
        id: 'p1',
        title: 'Belgian Linen Mandarin Shirt',
        slug: 'belgian-linen-mandarin-shirt',
        cover_image_url: 'https://cdn.example.com/shirt.jpg',
        min_price_paise: 279900,
        max_discount_percent: 25,
        avg_rating: 4.8,
      },
    ]);

    const res = await service.suggestions('linnen');
    expect(res).toEqual([
      {
        id: 'p1',
        title: 'Belgian Linen Mandarin Shirt',
        slug: 'belgian-linen-mandarin-shirt',
        coverImageUrl: 'https://cdn.example.com/shirt.jpg',
        minPricePaise: 279900,
        maxDiscountPercent: 25,
        avgRating: 4.8,
      },
    ]);
  });

  it('falls back gracefully to Prisma ILIKE if raw SQL fails', async () => {
    mockPrisma.$queryRaw.mockRejectedValue(new Error('pg_trgm unavailable'));
    mockPrisma.product.findMany.mockResolvedValue([
      {
        id: 'p2',
        title: '260 GSM Heavyweight Tee',
        slug: '260-gsm-tee',
        coverImageUrl: null,
        minPricePaise: 139900,
        maxDiscountPercent: 30,
        avgRating: 4.9,
      },
    ]);

    const res = await service.suggestions('260 gsm');
    expect(res).toHaveLength(1);
    expect(res[0]?.slug).toBe('260-gsm-tee');
  });

  it('routes simple keywords directly to traditional search without calling AI parser', async () => {
    const res = await service.aiSearch({ q: 'Kurti' });
    expect(mockParser.parseQuery).not.toHaveBeenCalled();
    expect(mockProducts.listPublic).toHaveBeenCalledWith(expect.objectContaining({ q: 'Kurti' }));
    expect(res.meta.ai.route).toBe('traditional');
    expect(res.meta.ai.usedAi).toBe(false);
  });

  it('applies AI-extracted filters, enforces manual overrides, and respects dismissed chips', async () => {
    mockHybrid.executeHybridSearch.mockResolvedValue({
      response: {
        success: true,
        data: [{ id: 'p1', title: 'Belgian Linen Mandarin Shirt' }],
        meta: { page: 1, limit: 20, total: 1, totalPages: 1 },
      },
      usedSemantic: true,
      embeddingLatencyMs: 28,
      hybridSqlLatencyMs: 14,
      embeddingTokens: 10,
      embeddingCostUsd: 0.000001,
    });

    mockParser.parseQuery.mockResolvedValue({
      parsed: {
        originalQuery: 'linen shirt for summer wedding under 3000 in size L',
        keywords: 'linen shirt',
        semanticQuery: 'linen shirt summer wedding',
        hardConstraints: {
          category: 'men-shirts',
          fabric: 'Linen',
          occasion: 'Formal & Occasion Wear',
          maxPricePaise: 300000,
          size: 'L',
        },
        inferredConstraints: { occasion: 'Formal & Occasion Wear' },
        softPreferences: ['summer'],
        chips: [
          { id: 'fabric:Linen', key: 'fabric', label: 'Linen', value: 'Linen', source: 'explicit', removable: true },
          { id: 'size:L', key: 'size', label: 'Size L', value: 'L', source: 'explicit', removable: true },
          { id: 'price:-300000', key: 'price', label: 'Under ₹3,000', value: '-300000', source: 'explicit', removable: true },
        ],
        confidence: 0.91,
        ambiguous: false,
        modelVersion: 'openai:gpt-4o-mini',
        usage: {
          provider: 'openai',
          model: 'gpt-4o-mini',
          inputTokens: 280,
          outputTokens: 70,
          estimatedCostUsd: 0.000084,
        },
      },
      cacheHit: false,
      latencyMs: 120,
    });

    const res = await service.aiSearch({
      q: 'linen shirt for summer wedding under 3000 in size L',
      dismissed: 'size',
      color: 'black',
    });

    const hybridArg = mockHybrid.executeHybridSearch.mock.calls[0][0];
    expect(hybridArg.effectiveQuery.fabric).toBe('Linen');
    expect(hybridArg.effectiveQuery.maxPrice).toBe(300000);
    expect(hybridArg.effectiveQuery.size).toBeUndefined(); // dismissed chip removed!
    expect(hybridArg.effectiveQuery.color).toBe('Espresso Black'); // manual color resolved!
    expect(hybridArg.effectiveQuery.inStock).toBe(true); // SKU stock enforced!
    expect(hybridArg.inferredConstraints).toEqual({ occasion: 'Formal & Occasion Wear' });
    expect(hybridArg.explicitConstraints.occasion).toBeUndefined();
    expect(res.meta.ai?.usedAi).toBe(true);
    expect(res.meta.ai?.usedSemantic).toBe(true);
    expect(res.meta.ai?.chips?.map((c: { key: string }) => c.key)).not.toContain('size');
    expect(mockAnalytics.recordSearchEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        route: 'ai_hybrid',
        usedAi: true,
        usedSemantic: true,
        llmInputTokens: 280,
      }),
    );
  });

  it('falls back cleanly to traditional search when AI parser fails or is unconfigured', async () => {
    mockParser.parseQuery.mockResolvedValue({
      parsed: null,
      cacheHit: false,
      latencyMs: 10,
      fallbackReason: 'llm_not_configured',
    });

    const res = await service.aiSearch({
      q: 'Breathable linen shirt under ₹3,000',
    });

    expect(res.meta.ai.fallbackUsed).toBe(true);
    expect(res.meta.ai.fallbackReason).toBe('llm_not_configured');
    expect(mockProducts.listPublic).toHaveBeenCalledWith(
      expect.objectContaining({ q: 'Breathable linen shirt under ₹3,000' }),
    );
  });

  it('applies deterministic constraints + hybrid rescue when LLM fails or times out', async () => {
    jest.spyOn(grounding, 'getCatalogContext').mockResolvedValueOnce({
      categories: [{ slug: 'men-jeans', name: 'Jeans & Trousers', parentSlug: 'men' }],
      collections: [],
      sizes: ['S', 'M', 'L', 'XL'],
      colors: ['Midnight Navy', 'Espresso Black'],
      fabrics: ['Stretch Cotton Denim'],
      fits: ['Slim Fit'],
      patterns: ['Solid'],
      sleeveLengths: [],
      occasions: ['Casual Wear'],
      minCatalogPricePaise: 129900,
      maxCatalogPricePaise: 1899900,
    });
    mockParser.parseQuery.mockResolvedValue({
      parsed: null,
      cacheHit: false,
      latencyMs: 25000,
      fallbackReason: 'The operation was aborted due to timeout',
    });
    mockProducts.listPublic.mockResolvedValueOnce({
      success: true,
      data: [],
      meta: { page: 1, limit: 20, total: 0, totalPages: 0 },
    });
    mockHybrid.executeHybridSearch.mockResolvedValueOnce({
      response: {
        success: true,
        data: [{ id: 'jean-1', title: 'Selvedge Denim Trousers' }],
        meta: { page: 1, limit: 20, total: 1, totalPages: 1 },
      },
      usedSemantic: true,
      embeddingLatencyMs: 25,
      hybridSqlLatencyMs: 18,
      embeddingTokens: 12,
      embeddingCostUsd: 0,
    });

    const res = await service.aiSearch({
      q: 'Slim navy trousers under ₹4,500',
    });

    expect(res.meta.ai.fallbackUsed).toBe(true);
    expect(res.meta.ai.usedAi).toBe(false);
    expect(res.meta.ai.usedSemantic).toBe(true);
    expect(mockHybrid.executeHybridSearch).toHaveBeenCalledWith(
      expect.objectContaining({
        explicitConstraints: expect.objectContaining({
          category: 'men-jeans',
          colors: ['Midnight Navy'],
          maxPricePaise: 450000,
        }),
        effectiveQuery: expect.objectContaining({
          category: 'men-jeans',
          color: 'Midnight Navy',
          maxPrice: 450000,
          inStock: true,
        }),
      }),
    );
    expect(res.data).toHaveLength(1);
    expect(res.meta.ai.chips.map((c: { key: string }) => c.key)).toEqual(
      expect.arrayContaining(['category', 'color', 'price']),
    );
  });
});
