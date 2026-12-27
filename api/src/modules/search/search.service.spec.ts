import { SearchService } from './search.service';

describe('SearchService', () => {
  const mockPrisma = {
    $queryRaw: jest.fn(),
    product: { findMany: jest.fn() },
    category: { findMany: jest.fn() },
  };
  const mockRedis = {
    cacheOrFetch: jest.fn(async (_key: string, fn: () => Promise<unknown>) => fn()),
  };
  const mockProducts = { listPublic: jest.fn() };

  let service: SearchService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new SearchService(mockPrisma as never, mockRedis as never, mockProducts as never);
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
});
