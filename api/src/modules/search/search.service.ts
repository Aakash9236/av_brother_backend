import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/database/prisma.service';
import { RedisService } from '../../core/redis/redis.service';
import { ProductsService } from '../products/products.service';
import { ProductQueryDto } from '../products/dto/product.dto';

export interface SearchSuggestionItem {
  id: string;
  title: string;
  slug: string;
  coverImageUrl: string | null;
  minPricePaise: number;
  maxDiscountPercent: number;
  avgRating: number;
}

@Injectable()
export class SearchService {
  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
    private products: ProductsService,
  ) {}

  search(query: ProductQueryDto) {
    return this.products.listPublic(query);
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
        const curated = ['Combed Cotton Shirts', '260 GSM Heavyweight Tees', 'Belgian Linen', 'Relaxed Trousers'];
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
