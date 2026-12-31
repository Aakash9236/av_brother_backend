import { Injectable, BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ReviewStatus } from '@prisma/client';
import { PrismaService } from '../../core/database/prisma.service';
import { RedisService } from '../../core/redis/redis.service';
import { CACHE_KEYS } from '../../shared/constants/cache-keys';
import { syncProductDenormStats } from '../products/product-stats.helper';

function sanitizeMediaUrls(urls?: string[]): string[] {
  if (!Array.isArray(urls)) return [];
  const valid: string[] = [];
  for (const raw of urls.slice(0, 4)) {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    if (!clean) continue;
    if (/^https?:\/\//i.test(clean) || clean.startsWith('/')) {
      valid.push(clean);
    }
  }
  return valid;
}

@Injectable()
export class ReviewsService {
  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
  ) {}

  async getProductReviews(productId: string, viewerUserId?: string) {
    const reviews = await this.prisma.review.findMany({
      where: { productId, status: ReviewStatus.PUBLISHED },
      include: {
        user: { select: { id: true, name: true, avatarUrl: true } },
        helpfulVotes: viewerUserId
          ? { where: { userId: viewerUserId }, select: { id: true } }
          : false,
      },
      orderBy: [{ helpfulCount: 'desc' }, { createdAt: 'desc' }],
    });

    return reviews.map((review) => {
      const votes = (review as { helpfulVotes?: { id: string }[] }).helpfulVotes;
      const { helpfulVotes: _ignored, ...rest } = review as typeof review & { helpfulVotes?: unknown };
      return {
        ...rest,
        viewerFoundHelpful: Array.isArray(votes) ? votes.length > 0 : false,
      };
    });
  }

  async submitReview(
    userId: string,
    productId: string,
    dto: { rating: number; title?: string; body?: string; mediaUrls?: string[] },
  ) {
    if (dto.rating < 1 || dto.rating > 5) throw new BadRequestException('Rating must be 1-5');

    const existing = await this.prisma.review.findUnique({
      where: { productId_userId: { productId, userId } },
    });
    if (existing) throw new ConflictException('You have already reviewed this product');

    const deliveredOrder = await this.prisma.order.findFirst({
      where: {
        userId,
        status: 'DELIVERED',
        items: { some: { productId } },
      },
    });

    if (!deliveredOrder) {
      throw new BadRequestException('Only verified purchasers can review this product');
    }

    return this.prisma.review.create({
      data: {
        productId,
        userId,
        orderId: deliveredOrder.id,
        rating: dto.rating,
        title: dto.title?.trim() || undefined,
        body: dto.body?.trim() || undefined,
        mediaUrls: sanitizeMediaUrls(dto.mediaUrls),
        isVerifiedPurchase: true,
        status: ReviewStatus.PENDING,
      },
    });
  }

  async toggleHelpful(userId: string, productId: string, reviewId: string) {
    const review = await this.prisma.review.findFirst({
      where: { id: reviewId, productId, status: ReviewStatus.PUBLISHED },
    });
    if (!review) throw new NotFoundException('Review not found');

    return this.prisma.$transaction(async (tx) => {
      const existingVote = await tx.reviewHelpfulVote.findUnique({
        where: { reviewId_userId: { reviewId, userId } },
      });

      let isHelpful = false;
      if (existingVote) {
        await tx.reviewHelpfulVote.delete({ where: { id: existingVote.id } });
        isHelpful = false;
      } else {
        await tx.reviewHelpfulVote.create({ data: { reviewId, userId } });
        isHelpful = true;
      }

      const count = await tx.reviewHelpfulVote.count({ where: { reviewId } });
      await tx.review.update({
        where: { id: reviewId },
        data: { helpfulCount: count },
      });

      return { reviewId, helpfulCount: count, isHelpful };
    });
  }

  listAdmin(status?: ReviewStatus) {
    return this.prisma.review.findMany({
      where: status ? { status } : undefined,
      include: {
        product: { select: { id: true, title: true, slug: true } },
        user: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async moderate(id: string, status: ReviewStatus, adminReply?: string) {
    const updated = await this.prisma.review.update({
      where: { id },
      data: { status, adminReply },
      include: { product: { select: { slug: true } } },
    });
    await syncProductDenormStats(this.prisma, updated.productId);
    await Promise.all([
      updated.product?.slug ? this.redis.del(CACHE_KEYS.PRODUCT(updated.product.slug)) : Promise.resolve(),
      this.redis.delPattern('products:list:*'),
      typeof this.redis.incr === 'function'
        ? this.redis.incr(CACHE_KEYS.SEARCH_CATALOG_VERSION).catch(() => {})
        : Promise.resolve(),
    ]);
    return updated;
  }
}
