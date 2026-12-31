import { EmbeddingStatus, ProductStatus } from '@prisma/client';
import { ProductEmbeddingService } from './product-embedding.service';
import { VectorSearchService } from './vector-search.service';

describe('ProductEmbeddingService & VectorSearchService', () => {
  const mockPrisma = {
    $queryRaw: jest.fn(),
    $executeRaw: jest.fn(),
    product: { findUnique: jest.fn(), findMany: jest.fn(), count: jest.fn() },
    productEmbedding: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      upsert: jest.fn(),
      update: jest.fn(),
      deleteMany: jest.fn(),
      groupBy: jest.fn(),
    },
  };

  const mockRedis = {
    incr: jest.fn().mockResolvedValue(2),
    getJson: jest.fn().mockResolvedValue(null),
    setJson: jest.fn().mockResolvedValue(undefined),
  };

  const mockEmbeddingClient = {
    providerName: 'openai',
    modelName: 'text-embedding-3-small',
    dimensions: 768,
    embedTexts: jest.fn(),
  };

  const mockProviders = {
    getEmbeddingClient: jest.fn(() => mockEmbeddingClient),
  };

  const mockConfig = {
    get: jest.fn((key: string, def: unknown) => def),
  };

  let embeddingService: ProductEmbeddingService;
  let vectorSearch: VectorSearchService;

  beforeEach(() => {
    jest.clearAllMocks();
    embeddingService = new ProductEmbeddingService(
      mockPrisma as never,
      mockRedis as never,
      mockProviders as never,
      mockConfig as never,
    );
    vectorSearch = new VectorSearchService(
      mockPrisma as never,
      mockRedis as never,
      mockProviders as never,
      mockConfig as never,
      embeddingService,
    );
  });

  it('skips regenerating embeddings when contentHash, model, and dimensions match READY status', async () => {
    mockPrisma.product.findUnique.mockResolvedValue({
      id: 'p1',
      title: 'Belgian Linen Shirt',
      fabric: 'Belgian-Indian Linen Blend',
      fit: 'Regular Fit',
      pattern: 'Solid',
      occasion: 'Formal & Occasion Wear',
      sleeveLength: 'Full Sleeves',
      neckType: 'Spread Collar',
      shortDescription: 'Breathable shirt',
      description: '<p>Crafted linen shirt</p>',
      tags: ['linen'],
      status: ProductStatus.ACTIVE,
      deletedAt: null,
      category: { name: 'Shirts', slug: 'men-shirts', parent: { name: 'Men', slug: 'men' } },
      collectionProducts: [],
      attributes: [],
      variants: [],
    });

    const doc = await embeddingService.buildProductDocument('p1');
    expect(doc?.isActive).toBe(true);
    expect(doc?.documentText).toContain('Title: Belgian Linen Shirt');
    expect(doc?.documentText).toContain('Category: Men > Shirts');
    expect(doc?.documentText).not.toContain('<p>');

    mockPrisma.productEmbedding.findUnique.mockResolvedValue({
      contentHash: doc!.contentHash,
      model: 'text-embedding-3-small',
      dimensions: 768,
      status: EmbeddingStatus.READY,
    });

    const res = await embeddingService.syncProduct('p1');
    expect(res.action).toBe('skipped');
    expect(mockPrisma.productEmbedding.upsert).not.toHaveBeenCalled();
  });

  it('deletes stale embeddings when product becomes archived or soft-deleted', async () => {
    mockPrisma.product.findUnique.mockResolvedValue({
      id: 'p2',
      status: ProductStatus.ARCHIVED,
      deletedAt: null,
      category: null,
      collectionProducts: [],
      attributes: [],
      variants: [],
    });

    const res = await embeddingService.syncProduct('p2');
    expect(res.action).toBe('deleted');
    expect(mockPrisma.productEmbedding.deleteMany).toHaveBeenCalledWith({ where: { productId: 'p2' } });
    expect(mockRedis.incr).toHaveBeenCalled();
  });

  it('ignores stale out-of-order worker results whose contentHash no longer matches', async () => {
    mockPrisma.productEmbedding.findUnique.mockResolvedValue({ contentHash: 'newer-hash' });

    await embeddingService.commitWorkerResult({
      productId: 'p1',
      contentHash: 'older-hash',
      model: 'text-embedding-3-small',
      dimensions: 768,
      status: 'READY',
      embedding: [0.1, 0.2],
      attemptCount: 1,
      latencyMs: 50,
      tokenCount: 20,
      estimatedCostUsd: 0.00001,
    });

    expect(mockPrisma.productEmbedding.update).not.toHaveBeenCalled();
  });

  it('records FAILED status when worker fails permanently', async () => {
    mockPrisma.productEmbedding.findUnique.mockResolvedValue({ contentHash: 'h1' });

    await embeddingService.commitWorkerResult({
      productId: 'p1',
      contentHash: 'h1',
      model: 'text-embedding-3-small',
      dimensions: 768,
      status: 'FAILED',
      errorMessage: '429 rate limit exceeded',
      attemptCount: 4,
      latencyMs: 0,
      tokenCount: 0,
      estimatedCostUsd: 0,
    });

    expect(mockPrisma.productEmbedding.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: EmbeddingStatus.FAILED,
          attemptCount: 4,
        }),
      }),
    );
  });

  it('executes pgvector similarity query when pgvector extension is active', async () => {
    mockPrisma.$queryRaw
      .mockResolvedValueOnce([{ has_ext: true, has_col: true }])
      .mockResolvedValueOnce([
        { product_id: 'p-linen', similarity: 0.89 },
        { product_id: 'p-cotton', similarity: 0.72 },
      ]);

    await embeddingService.detectPgVectorSupport();
    expect(embeddingService.hasPgVector()).toBe(true);

    const vec768 = Array.from({ length: 768 }, () => 0.01);
    const hits = await vectorSearch.searchSimilarProducts(vec768, { limit: 10, minSimilarity: 0.5 });

    expect(hits).toEqual([
      { productId: 'p-linen', similarity: 0.89 },
      { productId: 'p-cotton', similarity: 0.72 },
    ]);
  });

  it('computes exact cosine similarity over embedding_array when pgvector is absent', async () => {
    mockPrisma.$queryRaw.mockResolvedValueOnce([{ has_ext: false, has_col: false }]);
    await embeddingService.detectPgVectorSupport();
    expect(embeddingService.hasPgVector()).toBe(false);

    mockPrisma.productEmbedding.findMany.mockResolvedValue([
      { productId: 'p1', embeddingArray: [1, 0, 0] },
      { productId: 'p2', embeddingArray: [0, 1, 0] },
      { productId: 'p3', embeddingArray: [0.8, 0.6, 0] },
    ]);

    const hits = await vectorSearch.searchSimilarProducts([1, 0, 0], { limit: 5, minSimilarity: 0.5 });
    expect(hits.map((h) => h.productId)).toEqual(['p1', 'p3']);
  });
});
