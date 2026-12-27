import { BadRequestException, ConflictException } from '@nestjs/common';
import { ReviewStatus } from '@prisma/client';
import { ReviewsService } from './reviews.service';

jest.mock('../products/product-stats.helper', () => ({
  syncProductDenormStats: jest.fn().mockResolvedValue(undefined),
}));

describe('ReviewsService', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mockPrisma: Record<string, any> = {
    review: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    order: { findFirst: jest.fn() },
    reviewHelpfulVote: {
      findUnique: jest.fn(),
      create: jest.fn(),
      delete: jest.fn(),
      count: jest.fn(),
    },
    $transaction: jest.fn((cb: (tx: unknown) => Promise<unknown>): Promise<unknown> => cb(mockPrisma)),
  };

  const mockRedis = {
    del: jest.fn().mockResolvedValue(undefined),
    delPattern: jest.fn().mockResolvedValue(undefined),
  };

  let service: ReviewsService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new ReviewsService(mockPrisma as never, mockRedis as never);
  });

  it('rejects review when user has no delivered order for product', async () => {
    mockPrisma.review.findUnique.mockResolvedValue(null);
    mockPrisma.order.findFirst.mockResolvedValue(null);

    await expect(service.submitReview('u1', 'p1', { rating: 5, title: 'Great' })).rejects.toThrow(
      BadRequestException,
    );
  });

  it('sanitizes and saves up to 4 valid photo URLs on verified buyer review', async () => {
    mockPrisma.review.findUnique.mockResolvedValue(null);
    mockPrisma.order.findFirst.mockResolvedValue({ id: 'ord-1' });
    mockPrisma.review.create.mockImplementation(({ data }: { data: unknown }) => Promise.resolve(data));

    const res = await service.submitReview('u1', 'p1', {
      rating: 5,
      title: 'Perfect 260 GSM weight',
      mediaUrls: [
        'https://cdn.example.com/1.jpg',
        'javascript:alert(1)',
        'https://cdn.example.com/2.jpg',
        'https://cdn.example.com/3.jpg',
        'https://cdn.example.com/4.jpg',
        'https://cdn.example.com/5.jpg',
      ],
    });

    expect(res.mediaUrls).toEqual([
      'https://cdn.example.com/1.jpg',
      'https://cdn.example.com/2.jpg',
      'https://cdn.example.com/3.jpg',
    ]);
  });

  it('prevents duplicate review per product per user', async () => {
    mockPrisma.review.findUnique.mockResolvedValue({ id: 'r1' });

    await expect(service.submitReview('u1', 'p1', { rating: 4 })).rejects.toThrow(ConflictException);
  });

  it('toggles helpful vote and invalidates caches on review publish', async () => {
    mockPrisma.review.findFirst.mockResolvedValue({ id: 'r1', productId: 'p1', status: ReviewStatus.PUBLISHED });
    mockPrisma.reviewHelpfulVote.findUnique.mockResolvedValue(null);
    mockPrisma.reviewHelpfulVote.count.mockResolvedValue(1);
    mockPrisma.review.update.mockResolvedValue({ id: 'r1', productId: 'p1', product: { slug: 'linen-shirt' } });

    const helpful = await service.toggleHelpful('u1', 'p1', 'r1');
    expect(helpful).toEqual({ reviewId: 'r1', helpfulCount: 1, isHelpful: true });

    await service.moderate('r1', ReviewStatus.PUBLISHED, 'Thank you!');
    expect(mockRedis.del).toHaveBeenCalledWith('products:linen-shirt');
    expect(mockRedis.delPattern).toHaveBeenCalledWith('products:list:*');
  });
});
