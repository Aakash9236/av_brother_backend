import { HybridSearchService } from './hybrid-search.service';

describe('HybridSearchService', () => {
  const mockPrisma = {
    $queryRaw: jest.fn(),
    product: {
      findMany: jest.fn(),
      count: jest.fn(),
    },
  };

  const mockProducts = {
    buildPublicQuerySpec: jest.fn().mockImplementation(async (q) => ({
      where: { status: 'ACTIVE', deletedAt: null, ...(q.maxPrice ? { maxPriceMarker: q.maxPrice } : {}) },
      orderBy: { createdAt: 'desc' },
    })),
    loadEnrichedCardsByIds: jest.fn(),
    listPublic: jest.fn(),
  };

  const mockVectorSearch = {
    embedSearchQuery: jest.fn(),
    searchSimilarProducts: jest.fn(),
  };

  let service: HybridSearchService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new HybridSearchService(
      mockPrisma as never,
      mockProducts as never,
      mockVectorSearch as never,
    );
  });

  it('merges FTS, trigram, and vector ranks via RRF without duplicates', () => {
    const eligibleIds = new Set(['p1', 'p2', 'p3']);
    const fused = service.computeReciprocalRankFusion({
      eligibleIds,
      ftsOrderedIds: ['p2', 'p1', 'p2'], // duplicate p2 must not double-count
      trgmOrderedIds: ['p1', 'p3'],
      vectorOrderedIds: ['p1', 'p2', 'p999'], // p999 outside hard constraints must be excluded
      softPrefOrderedIds: ['p1'],
      merchOrderedIds: ['p3', 'p2', 'p1'],
    });

    expect(fused.map((f) => f.id)).not.toContain('p999');
    expect(new Set(fused.map((f) => f.id)).size).toBe(3);
    // p1 appears rank 2 in FTS + rank 1 in trigram, vector, softPref => highest RRF score
    expect(fused[0]?.id).toBe('p1');
  });

  it('enforces hard constraints before vector ranking and prevents out-of-constraint items', async () => {
    mockVectorSearch.embedSearchQuery.mockResolvedValue({
      vector: [0.1, 0.2],
      model: 'text-embedding-3-small',
      dimensions: 768,
      cacheHit: false,
      latencyMs: 25,
    });
    // Only p2 passed hard constraints (e.g., under ₹3,000 + size L + in stock)
    mockPrisma.product.findMany.mockResolvedValue([
      {
        id: 'p2',
        title: 'Linen Shirt Under 3000',
        shortDescription: 'Breathable linen',
        fabric: 'Linen',
        fit: 'Regular Fit',
        pattern: 'Solid',
        occasion: 'Formal & Occasion Wear',
        tags: ['linen'],
        avgRating: 4.7,
        reviewCount: 5,
        viewCount: 50,
        isBestSeller: true,
        isFeatured: false,
      },
    ]);
    mockPrisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    // Vector returns p-expensive FIRST, then p2
    mockVectorSearch.searchSimilarProducts.mockResolvedValue([
      { productId: 'p-expensive', similarity: 0.98 },
      { productId: 'p2', similarity: 0.81 },
    ]);
    mockProducts.loadEnrichedCardsByIds.mockResolvedValue([{ id: 'p2', title: 'Linen Shirt Under 3000' }]);

    const res = await service.executeHybridSearch({
      effectiveQuery: { q: 'linen shirt', maxPrice: 300000, size: 'L', inStock: true, sort: 'relevance', page: 1, limit: 12 },
      explicitConstraints: { maxPricePaise: 300000, size: 'L', inStock: true },
      inferredConstraints: {},
      semanticQuery: 'breathable linen shirt under 3000',
      softPreferences: ['breathable'],
    });

    expect(res.response.data).toEqual([{ id: 'p2', title: 'Linen Shirt Under 3000' }]);
    expect(mockProducts.loadEnrichedCardsByIds).toHaveBeenCalledWith(['p2'], expect.any(Object));
  });

  it('recovers gracefully from zero results by relaxing inferred occasion while preserving explicit price & size', async () => {
    mockVectorSearch.embedSearchQuery.mockResolvedValue(null);
    // Initial eligible hard-constraint set is empty
    mockPrisma.product.findMany.mockResolvedValueOnce([]);
    // Recovery plan 1 (drop keywords, keep all filters) -> 0
    // Recovery plan 2 (drop inferred occasion, keep category + maxPrice + size + inStock) -> 2 products
    mockPrisma.product.count.mockResolvedValueOnce(0).mockResolvedValueOnce(2);
    mockProducts.listPublic.mockResolvedValue({
      success: true,
      data: [{ id: 'p-alt', title: 'Classic Linen Shirt' }],
      meta: { page: 1, limit: 12, total: 2, totalPages: 1 },
    });

    const res = await service.executeHybridSearch({
      effectiveQuery: {
        q: 'linen shirt',
        category: 'men-shirts',
        occasion: 'Formal & Occasion Wear',
        maxPrice: 300000,
        size: 'L',
        inStock: true,
        page: 1,
        limit: 12,
      },
      explicitConstraints: { category: 'men-shirts', maxPricePaise: 300000, size: 'L', inStock: true },
      inferredConstraints: { occasion: 'Formal & Occasion Wear' },
      semanticQuery: 'breathable linen shirt',
      softPreferences: ['breathable'],
    });

    expect(res.recovery?.occurred).toBe(true);
    expect(res.recovery?.relaxedConstraints).toContain('Formal & Occasion Wear');
    expect(res.recovery?.preservedConstraints).toEqual(
      expect.arrayContaining(['men shirts', 'Size L', 'Under ₹3,000', 'In Stock']),
    );
    expect(res.response.data).toHaveLength(1);
  });

  it('tightens broad lifestyle vector clusters relative to top match so unrelated tail products are excluded', async () => {
    mockVectorSearch.embedSearchQuery.mockResolvedValue({
      vector: [0.2, 0.3],
      model: 'nomic-embed-text',
      dimensions: 768,
      cacheHit: false,
      latencyMs: 18,
    });
    mockPrisma.product.findMany.mockResolvedValue([
      { id: 'p1', title: 'Relaxed Linen Pants', shortDescription: 'Comfortable travel pants', fabric: 'Linen', fit: 'Relaxed', pattern: 'Solid', occasion: 'Casual', tags: ['travel'], avgRating: 4.8, reviewCount: 4, viewCount: 20, isBestSeller: true, isFeatured: false },
      { id: 'p2', title: 'Supima Relaxed Tee', shortDescription: 'Breathable cotton', fabric: 'Cotton', fit: 'Relaxed', pattern: 'Solid', occasion: 'Casual', tags: ['comfort'], avgRating: 4.6, reviewCount: 3, viewCount: 15, isBestSeller: false, isFeatured: false },
      { id: 'p3', title: 'Wool Tailored Coat', shortDescription: 'Formal coat', fabric: 'Wool', fit: 'Tailored', pattern: 'Solid', occasion: 'Formal', tags: [], avgRating: 4.5, reviewCount: 2, viewCount: 10, isBestSeller: false, isFeatured: false },
    ]);
    mockPrisma.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    mockVectorSearch.searchSimilarProducts.mockResolvedValue([
      { productId: 'p1', similarity: 0.56 },
      { productId: 'p2', similarity: 0.545 },
      { productId: 'p3', similarity: 0.48 },
    ]);
    mockProducts.loadEnrichedCardsByIds.mockImplementation(async (ids: string[]) =>
      ids.map((id) => ({ id, title: id })),
    );

    const res = await service.executeHybridSearch({
      effectiveQuery: { q: 'comfortable outfit airport travel', sort: 'relevance', page: 1, limit: 20 },
      explicitConstraints: {},
      inferredConstraints: {},
      semanticQuery: 'Comfortable outfit for airport travel.',
      softPreferences: ['Comfortable'],
    });

    const loadedIds = mockProducts.loadEnrichedCardsByIds.mock.calls[0]?.[0] as string[];
    expect(loadedIds).toEqual(expect.arrayContaining(['p1', 'p2']));
    expect(loadedIds).not.toContain('p3');
    expect(res.response.data).toHaveLength(2);
  });
});
