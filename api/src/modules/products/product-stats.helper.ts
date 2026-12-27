import { Prisma, PrismaClient } from '@prisma/client';

type DbClient = PrismaClient | Prisma.TransactionClient;

/**
 * Recomputes and persists denormalized pricing & review metrics on `products`
 * so catalog filtering and sorting execute directly via PostgreSQL B-tree indexes.
 */
export async function syncProductDenormStats(prisma: DbClient, productId: string): Promise<void> {
  const [variants, reviewStats] = await Promise.all([
    prisma.productVariant.findMany({
      where: { productId, isActive: true },
      select: { mrpPaise: true, sellingPricePaise: true },
    }),
    prisma.review.aggregate({
      where: { productId, status: 'PUBLISHED' },
      _avg: { rating: true },
      _count: { rating: true },
    }),
  ]);

  let minPricePaise = 0;
  let maxDiscountPercent = 0;
  if (variants.length > 0) {
    minPricePaise = Math.min(...variants.map((v) => v.sellingPricePaise));
    maxDiscountPercent = Math.max(
      ...variants.map((v) =>
        v.mrpPaise > v.sellingPricePaise && v.mrpPaise > 0
          ? Math.round(((v.mrpPaise - v.sellingPricePaise) / v.mrpPaise) * 100)
          : 0,
      ),
    );
  }

  const avgRating = reviewStats._avg.rating ? Number(reviewStats._avg.rating.toFixed(2)) : 0;
  const reviewCount = reviewStats._count.rating ?? 0;

  await prisma.product.updateMany({
    where: { id: productId },
    data: { minPricePaise, maxDiscountPercent, avgRating, reviewCount },
  });
}
