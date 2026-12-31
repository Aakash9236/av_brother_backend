import { ProductsService } from './products.service';

describe('ProductsService DB-Indexed Catalog & Bundles', () => {
  const mockPrisma = {
    product: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn(),
    },
    category: { findMany: jest.fn() },
    collection: { findUnique: jest.fn() },
    cart: { findFirst: jest.fn() },
    shippingConfig: { findFirst: jest.fn().mockResolvedValue(null) },
    review: { groupBy: jest.fn().mockResolvedValue([]) },
  };
  const mockRedis = {
    cacheOrFetch: jest.fn(async (_k: string, fn: () => Promise<unknown>) => fn()),
    del: jest.fn(),
    delPattern: jest.fn(),
  };
  const mockAudit = { log: jest.fn() };

  let service: ProductsService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new ProductsService(
      mockPrisma as never,
      mockRedis as never,
      mockAudit as never,
    );
  });

  it('pushes price_asc, rating_desc, minRating, and minDiscount directly to PostgreSQL', async () => {
    await service.listPublic({
      sort: 'rating_desc',
      minRating: 4,
      minDiscount: 20,
      limit: 12,
      page: 1,
    });

    const findArgs = mockPrisma.product.findMany.mock.calls[0][0];
    expect(findArgs.take).toBe(12);
    expect(findArgs.where.avgRating).toEqual({ gte: 4 });
    expect(findArgs.where.maxDiscountPercent).toEqual({ gte: 20 });
    expect(findArgs.orderBy).toEqual([
      { avgRating: 'desc' },
      { reviewCount: 'desc' },
      { createdAt: 'desc' },
    ]);
  });

  it('fetches complementary in-stock pieces for Complete the Look bundles', async () => {
    mockPrisma.product.findFirst.mockResolvedValue({ id: 'p1', categoryId: 'cat-1', occasion: 'Formal' });
    mockPrisma.product.findMany.mockResolvedValueOnce([
      {
        id: 'p2',
        variants: [{ mrpPaise: 300000, sellingPricePaise: 240000 }],
        reviews: [{ rating: 5 }],
      },
      {
        id: 'p3',
        variants: [{ mrpPaise: 250000, sellingPricePaise: 200000 }],
        reviews: [],
      },
    ]);

    const res = await service.findBundleSuggestions('linen-shirt');
    expect(res).toHaveLength(2);
    expect(res[0]?.discountPercent).toBe(20);
  });

  it('expands generic color tokens like "Blue" to catalog variant color synonyms on traditional queries', async () => {
    const spec = await service.buildPublicQuerySpec({ q: 'Blue jeans' });
    const serialized = JSON.stringify(spec.where);
    expect(serialized).toContain('navy indigo');
    expect(serialized).toContain('midnight navy');
    expect(serialized).toContain('jean');
  });
});
