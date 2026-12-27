import { Injectable, NotFoundException, ConflictException } from '@nestjs/common';
import { Prisma, ProductStatus } from '@prisma/client';
import { PrismaService } from '../../core/database/prisma.service';
import { RedisService } from '../../core/redis/redis.service';
import { AuditService } from '../audit/audit.service';
import { CreateProductDto, UpdateProductDto, ProductQueryDto } from './dto/product.dto';
import { generateSlug } from '../../shared/utils/slug.util';
import { CACHE_KEYS, CACHE_TTL } from '../../shared/constants/cache-keys';
import { createPaginatedResponse } from '../../shared/dto/pagination.dto';

const PUBLIC_CARD_INCLUDE = {
  category: { select: { id: true, name: true, slug: true } },
  images: {
    orderBy: { sortOrder: 'asc' as const },
    take: 2,
    select: { url: true, altText: true },
  },
  variants: {
    where: { isActive: true },
    orderBy: [{ isDefault: 'desc' as const }, { sellingPricePaise: 'asc' as const }],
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
  _count: { select: { reviews: { where: { status: 'PUBLISHED' as const } } } },
} satisfies Prisma.ProductInclude;

type RatingStats = {
  averageRating: number;
  reviewCount: number;
  ratingBreakdown: Record<1 | 2 | 3 | 4 | 5, number>;
};

@Injectable()
export class ProductsService {
  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
    private audit: AuditService,
  ) {}

  private async getFreeShippingThresholdPaise(): Promise<number> {
    return this.redis.cacheOrFetch(
      'settings:free-shipping-threshold',
      async () => {
        try {
          const cfg = await this.prisma.siteSettings.findUnique({
            where: { key: 'billing_config' },
            select: { value: true },
          });
          const val = cfg?.value as Record<string, unknown> | null;
          const threshold = Number(val?.freeShippingThresholdPaise);
          return Number.isFinite(threshold) && threshold > 0 ? threshold : 99900;
        } catch {
          return 99900;
        }
      },
      60,
    );
  }

  private async getRatingStatsMap(productIds: string[]): Promise<Map<string, RatingStats>> {
    const statsMap = new Map<string, RatingStats>();
    if (productIds.length === 0) return statsMap;

    const grouped = await this.prisma.review.groupBy({
      by: ['productId', 'rating'],
      where: { productId: { in: productIds }, status: 'PUBLISHED' },
      _count: { rating: true },
    });

    const accum = new Map<
      string,
      { sum: number; count: number; breakdown: Record<1 | 2 | 3 | 4 | 5, number> }
    >();

    for (const row of grouped) {
      const bucket = accum.get(row.productId) ?? {
        sum: 0,
        count: 0,
        breakdown: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 },
      };
      const star = Math.min(5, Math.max(1, row.rating)) as 1 | 2 | 3 | 4 | 5;
      const cnt = row._count.rating;
      bucket.sum += star * cnt;
      bucket.count += cnt;
      bucket.breakdown[star] += cnt;
      accum.set(row.productId, bucket);
    }

    for (const [productId, data] of accum.entries()) {
      statsMap.set(productId, {
        averageRating: data.count > 0 ? Math.round((data.sum / data.count) * 10) / 10 : 0,
        reviewCount: data.count,
        ratingBreakdown: data.breakdown,
      });
    }
    return statsMap;
  }

  private computePricingMeta(
    variant: { mrpPaise: number; sellingPricePaise: number } | undefined,
    freeShippingThresholdPaise: number,
  ) {
    const sellingPricePaise = variant?.sellingPricePaise ?? 0;
    const mrpPaise = variant?.mrpPaise ?? 0;
    const discountPercent =
      mrpPaise > sellingPricePaise && mrpPaise > 0
        ? Math.round(((mrpPaise - sellingPricePaise) / mrpPaise) * 100)
        : 0;
    return {
      discountPercent,
      freeDelivery: sellingPricePaise >= freeShippingThresholdPaise,
      freeShippingThresholdPaise,
    };
  }

  private async enrichProductCards<
    T extends { id: string; variants?: { mrpPaise: number; sellingPricePaise: number }[] },
  >(items: T[]) {
    const [freeThresholdPaise, statsMap] = await Promise.all([
      this.getFreeShippingThresholdPaise(),
      this.getRatingStatsMap(items.map((p) => p.id)),
    ]);

    return items.map((item) => {
      const stats = statsMap.get(item.id);
      const pricing = this.computePricingMeta(item.variants?.[0], freeThresholdPaise);
      return {
        ...item,
        averageRating: stats?.averageRating ?? 0,
        reviewCount: stats?.reviewCount ?? 0,
        ratingBreakdown: stats?.ratingBreakdown ?? { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 },
        ...pricing,
      };
    });
  }

  private cleanOptionalSpec(value?: string | null): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  async getPublicFilterOptions() {
    return this.redis.cacheOrFetch(
      'products:filter-options',
      async () => {
        const [products, freeShippingThresholdPaise] = await Promise.all([
          this.prisma.product.findMany({
            where: { status: ProductStatus.ACTIVE, deletedAt: null },
            select: {
              fabric: true,
              fit: true,
              pattern: true,
              sleeveLength: true,
              occasion: true,
            },
          }),
          this.getFreeShippingThresholdPaise(),
        ]);

        const collect = (picker: (p: (typeof products)[number]) => string | null) =>
          Array.from(
            new Set(
              products
                .map(picker)
                .filter((v): v is string => Boolean(v && v.trim()))
                .map((v) => v.trim()),
            ),
          ).sort((a, b) => a.localeCompare(b));

        return {
          fabrics: collect((p) => p.fabric),
          fits: collect((p) => p.fit),
          patterns: collect((p) => p.pattern),
          sleeveLengths: collect((p) => p.sleeveLength),
          occasions: collect((p) => p.occasion),
          freeShippingThresholdPaise,
        };
      },
      120,
    );
  }

  async listPublic(query: ProductQueryDto) {
    const cacheKey = `products:list:${JSON.stringify(query)}`;
    return this.redis.cacheOrFetch(
      cacheKey,
      async () => this.executeListPublic(query),
      20,
    );
  }

  private async executeListPublic(query: ProductQueryDto) {
    const page = query.page ?? 1;
    const limit = Math.min(query.limit ?? 20, 100);
    const skip = (page - 1) * limit;

    const where: Prisma.ProductWhereInput = {
      status: ProductStatus.ACTIVE,
      deletedAt: null,
    };

    if (query.category) {
      where.category = {
        OR: [{ slug: query.category }, { parent: { slug: query.category } }],
      };
    }

    if (query.collection) {
      where.collectionProducts = { some: { collection: { slug: query.collection } } };
    }

    if (query.q && query.q.trim()) {
      const cleanQ = query.q.trim();
      const tokens = cleanQ.split(/\s+/).filter((t) => t.length >= 2).slice(0, 5);
      if (tokens.length > 1) {
        where.AND = tokens.map((token) => ({
          OR: [
            { title: { contains: token, mode: 'insensitive' } },
            { shortDescription: { contains: token, mode: 'insensitive' } },
            { fabric: { contains: token, mode: 'insensitive' } },
            { fit: { contains: token, mode: 'insensitive' } },
            { pattern: { contains: token, mode: 'insensitive' } },
            { occasion: { contains: token, mode: 'insensitive' } },
            { category: { name: { contains: token, mode: 'insensitive' } } },
            { tags: { has: token.toLowerCase() } },
          ],
        }));
      } else {
        let fuzzyIds: string[] = [];
        try {
          const trigramRows = await this.prisma.$queryRaw<{ id: string }[]>`
            SELECT id
            FROM products
            WHERE status = 'ACTIVE'
              AND deleted_at IS NULL
              AND (
                word_similarity(lower(${cleanQ}), lower(title)) >= 0.35
                OR word_similarity(lower(${cleanQ}), lower(COALESCE(fabric, ''))) >= 0.38
              )
            ORDER BY word_similarity(lower(${cleanQ}), lower(title)) DESC
            LIMIT 40
          `;
          fuzzyIds = trigramRows.map((r) => r.id);
        } catch {
          // pg_trgm unavailable or skipped gracefully
        }

        where.OR = [
          { title: { contains: cleanQ, mode: 'insensitive' } },
          { shortDescription: { contains: cleanQ, mode: 'insensitive' } },
          { fabric: { contains: cleanQ, mode: 'insensitive' } },
          { fit: { contains: cleanQ, mode: 'insensitive' } },
          { pattern: { contains: cleanQ, mode: 'insensitive' } },
          { occasion: { contains: cleanQ, mode: 'insensitive' } },
          { category: { name: { contains: cleanQ, mode: 'insensitive' } } },
          { tags: { has: cleanQ.toLowerCase() } },
          ...(fuzzyIds.length > 0 ? [{ id: { in: fuzzyIds } }] : []),
        ];
      }
    }

    if (query.featured) where.isFeatured = true;
    if (query.newArrival) where.isNewArrival = true;
    if (query.bestSeller) where.isBestSeller = true;
    if (query.fabric) where.fabric = { contains: query.fabric, mode: 'insensitive' };
    if (query.fit) where.fit = { contains: query.fit, mode: 'insensitive' };
    if (query.pattern) where.pattern = { contains: query.pattern, mode: 'insensitive' };
    if (query.sleeveLength) where.sleeveLength = { contains: query.sleeveLength, mode: 'insensitive' };
    if (query.occasion) where.occasion = { contains: query.occasion, mode: 'insensitive' };

    const variantFilter: Prisma.ProductVariantWhereInput = { isActive: true };
    if (query.minPrice !== undefined || query.maxPrice !== undefined) {
      variantFilter.sellingPricePaise = {
        ...(query.minPrice !== undefined && { gte: query.minPrice }),
        ...(query.maxPrice !== undefined && { lte: query.maxPrice }),
      };
    }
    if (query.inStock) {
      variantFilter.inventory = { quantityAvailable: { gt: 0 } };
    }
    if (query.size || query.color) {
      const attrConditions: Prisma.VariantAttributeWhereInput[] = [];
      if (query.size) {
        attrConditions.push({
          attribute: { slug: 'size' },
          attributeValue: { value: { equals: query.size, mode: 'insensitive' } },
        });
      }
      if (query.color) {
        attrConditions.push({
          attribute: { slug: 'color' },
          attributeValue: { value: { equals: query.color, mode: 'insensitive' } },
        });
      }
      variantFilter.AND = attrConditions.map((c) => ({ attributes: { some: c } }));
    }

    if (Object.keys(variantFilter).length > 1) {
      where.variants = { some: variantFilter };
    }

    let orderBy: Prisma.ProductOrderByWithRelationInput | Prisma.ProductOrderByWithRelationInput[] = { createdAt: 'desc' };
    if (query.sort === 'popular') orderBy = { viewCount: 'desc' };
    else if (query.sort === 'newest') orderBy = { createdAt: 'desc' };
    else if (query.sort === 'price_asc') orderBy = { minPricePaise: 'asc' };
    else if (query.sort === 'price_desc') orderBy = { minPricePaise: 'desc' };
    else if (query.sort === 'rating_desc') orderBy = [{ avgRating: 'desc' }, { reviewCount: 'desc' }, { createdAt: 'desc' }];
    else if (query.sort === 'discount_desc') orderBy = [{ maxDiscountPercent: 'desc' }, { createdAt: 'desc' }];

    if (query.minRating !== undefined) {
      where.avgRating = { gte: query.minRating };
    }
    if (query.minDiscount !== undefined) {
      where.maxDiscountPercent = { gte: query.minDiscount };
    }

    const [items, total] = await Promise.all([
      this.prisma.product.findMany({
        where,
        skip,
        take: limit,
        orderBy,
        include: PUBLIC_CARD_INCLUDE,
      }),
      this.prisma.product.count({ where }),
    ]);

    const resultItems = await this.enrichProductCards(items);
    return createPaginatedResponse(resultItems, total, page, limit);
  }

  async findBySlug(slug: string) {
    return this.redis.cacheOrFetch(
      CACHE_KEYS.PRODUCT(slug),
      async () => {
        const product = await this.prisma.product.findFirst({
          where: { slug, status: ProductStatus.ACTIVE, deletedAt: null },
          include: {
            category: { select: { id: true, name: true, slug: true, parent: { select: { id: true, name: true, slug: true } } } },
            images: { orderBy: { sortOrder: 'asc' } },
            attributes: { include: { attribute: true, attributeValue: true } },
            variants: {
              where: { isActive: true },
              orderBy: [{ isDefault: 'desc' }, { sellingPricePaise: 'asc' }],
              include: {
                inventory: { select: { quantityAvailable: true } },
                attributes: { include: { attribute: true, attributeValue: true } },
                images: { orderBy: { sortOrder: 'asc' } },
              },
            },
            reviews: {
              where: { status: 'PUBLISHED' },
              orderBy: { createdAt: 'desc' },
              take: 10,
              include: { user: { select: { id: true, name: true, avatarUrl: true } } },
            },
          },
        });
        if (!product) throw new NotFoundException('Product not found');

        const [freeThresholdPaise, statsMap] = await Promise.all([
          this.getFreeShippingThresholdPaise(),
          this.getRatingStatsMap([product.id]),
        ]);
        const stats = statsMap.get(product.id);
        const pricing = this.computePricingMeta(product.variants[0], freeThresholdPaise);

        return {
          ...product,
          averageRating: stats?.averageRating ?? 0,
          reviewCount: stats?.reviewCount ?? product.reviews.length,
          ratingBreakdown: stats?.ratingBreakdown ?? { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 },
          ...pricing,
        };
      },
      CACHE_TTL.PRODUCT_DETAIL,
    );
  }

  async findBundleSuggestions(slug: string) {
    return this.redis.cacheOrFetch(
      `products:bundle:${slug}`,
      async () => {
        const product = await this.prisma.product.findFirst({
          where: { slug, deletedAt: null },
          select: { id: true, categoryId: true, occasion: true },
        });
        if (!product) throw new NotFoundException('Product not found');

        const complementary = await this.prisma.product.findMany({
          where: {
            id: { not: product.id },
            categoryId: { not: product.categoryId },
            status: ProductStatus.ACTIVE,
            deletedAt: null,
            variants: { some: { isActive: true, inventory: { quantityAvailable: { gt: 0 } } } },
            ...(product.occasion ? { OR: [{ occasion: product.occasion }, { isBestSeller: true }] } : {}),
          },
          orderBy: [{ isBestSeller: 'desc' }, { avgRating: 'desc' }],
          take: 3,
          include: PUBLIC_CARD_INCLUDE,
        });

        const items =
          complementary.length >= 2
            ? complementary
            : await this.prisma.product.findMany({
                where: {
                  id: { not: product.id },
                  status: ProductStatus.ACTIVE,
                  deletedAt: null,
                  variants: { some: { isActive: true, inventory: { quantityAvailable: { gt: 0 } } } },
                },
                orderBy: [{ isBestSeller: 'desc' }, { avgRating: 'desc' }],
                take: 3,
                include: PUBLIC_CARD_INCLUDE,
              });

        return this.enrichProductCards(items);
      },
      120,
    );
  }

  async findRelated(slug: string) {
    return this.redis.cacheOrFetch(
      `products:related:${slug}`,
      async () => {
        const product = await this.prisma.product.findFirst({
          where: { slug, deletedAt: null },
          select: { id: true, categoryId: true },
        });
        if (!product) throw new NotFoundException('Product not found');

        const related = await this.prisma.product.findMany({
          where: {
            categoryId: product.categoryId,
            id: { not: product.id },
            status: ProductStatus.ACTIVE,
            deletedAt: null,
          },
          take: 4,
          include: PUBLIC_CARD_INCLUDE,
        });
        return this.enrichProductCards(related);
      },
      60,
    );
  }

  // ─── Admin Methods ─────────────────────────────────────────
  async listAdmin(page = 1, limit = 20, status?: ProductStatus, q?: string) {
    const where: Prisma.ProductWhereInput = { deletedAt: null };
    if (status) where.status = status;
    if (q) {
      where.OR = [
        { title: { contains: q, mode: 'insensitive' } },
        { variants: { some: { sku: { contains: q, mode: 'insensitive' } } } },
      ];
    }

    const [items, total] = await Promise.all([
      this.prisma.product.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          category: { select: { id: true, name: true } },
          variants: {
            include: { inventory: { select: { quantityAvailable: true, quantityOnHand: true } } },
          },
        },
      }),
      this.prisma.product.count({ where }),
    ]);

    return createPaginatedResponse(items, total, page, limit);
  }

  async findByIdAdmin(id: string) {
    const product = await this.prisma.product.findFirst({
      where: { id, deletedAt: null },
      include: {
        category: true,
        images: { orderBy: { sortOrder: 'asc' } },
        attributes: { include: { attribute: true, attributeValue: true } },
        variants: {
          include: {
            inventory: true,
            attributes: { include: { attribute: true, attributeValue: true } },
          },
        },
      },
    });
    if (!product) throw new NotFoundException('Product not found');
    return product;
  }

  async create(dto: CreateProductDto, adminUserId?: string) {
    const slug = dto.slug ? generateSlug(dto.slug) : generateSlug(dto.title);
    const existing = await this.prisma.product.findUnique({ where: { slug } });
    if (existing) throw new ConflictException(`Product slug "${slug}" already exists`);

    const product = await this.prisma.product.create({
      data: {
        categoryId: dto.categoryId,
        title: dto.title,
        slug,
        description: dto.description,
        shortDescription: dto.shortDescription,
        coverImageUrl: dto.coverImageUrl,
        status: dto.status ?? ProductStatus.DRAFT,
        isFeatured: dto.isFeatured ?? false,
        isNewArrival: dto.isNewArrival ?? false,
        isBestSeller: dto.isBestSeller ?? false,
        tags: dto.tags ?? [],
        metaTitle: dto.metaTitle,
        metaDescription: dto.metaDescription,
        hsnCode: this.cleanOptionalSpec(dto.hsnCode) ?? '6205',
        fabric: this.cleanOptionalSpec(dto.fabric),
        pattern: this.cleanOptionalSpec(dto.pattern),
        sleeveLength: this.cleanOptionalSpec(dto.sleeveLength),
        neckType: this.cleanOptionalSpec(dto.neckType),
        fit: this.cleanOptionalSpec(dto.fit),
        occasion: this.cleanOptionalSpec(dto.occasion),
        washCare: this.cleanOptionalSpec(dto.washCare),
        netQuantity: dto.netQuantity?.trim() || '1 N',
        countryOfOrigin: dto.countryOfOrigin?.trim() || 'India',
        sortOrder: dto.sortOrder ?? 0,
      },
      include: { category: true },
    });

    await this.redis.delPattern('products:*');
    await this.audit.log({
      adminUserId,
      action: 'CREATE',
      resource: 'products',
      resourceId: product.id,
      newValues: { title: product.title, slug: product.slug },
    });

    return product;
  }

  async update(id: string, dto: UpdateProductDto, adminUserId?: string) {
    const existing = await this.prisma.product.findFirst({ where: { id, deletedAt: null } });
    if (!existing) throw new NotFoundException('Product not found');

    const updated = await this.prisma.product.update({
      where: { id },
      data: {
        ...dto,
        slug: dto.slug ? generateSlug(dto.slug) : undefined,
        hsnCode: this.cleanOptionalSpec(dto.hsnCode),
        fabric: this.cleanOptionalSpec(dto.fabric),
        pattern: this.cleanOptionalSpec(dto.pattern),
        sleeveLength: this.cleanOptionalSpec(dto.sleeveLength),
        neckType: this.cleanOptionalSpec(dto.neckType),
        fit: this.cleanOptionalSpec(dto.fit),
        occasion: this.cleanOptionalSpec(dto.occasion),
        washCare: this.cleanOptionalSpec(dto.washCare),
        netQuantity: dto.netQuantity !== undefined ? dto.netQuantity.trim() || '1 N' : undefined,
        countryOfOrigin: dto.countryOfOrigin !== undefined ? dto.countryOfOrigin.trim() || 'India' : undefined,
      },
    });

    await this.redis.del(CACHE_KEYS.PRODUCT(existing.slug));
    if (updated.slug !== existing.slug) {
      await this.redis.del(CACHE_KEYS.PRODUCT(updated.slug));
    }
    await this.redis.delPattern('products:list:*');
    await this.redis.del('products:filter-options');

    await this.audit.log({
      adminUserId,
      action: 'UPDATE',
      resource: 'products',
      resourceId: id,
      oldValues: { title: existing.title, status: existing.status },
      newValues: dto as unknown as Record<string, unknown>,
    });

    return updated;
  }

  async remove(id: string, adminUserId?: string) {
    const existing = await this.prisma.product.findFirst({ where: { id, deletedAt: null } });
    if (!existing) throw new NotFoundException('Product not found');

    await this.prisma.product.update({
      where: { id },
      data: { deletedAt: new Date(), status: ProductStatus.ARCHIVED },
    });

    await this.redis.del(CACHE_KEYS.PRODUCT(existing.slug));
    await this.redis.delPattern('products:list:*');
    await this.redis.del('products:filter-options');
    await this.audit.log({
      adminUserId,
      action: 'DELETE',
      resource: 'products',
      resourceId: id,
      oldValues: { title: existing.title },
    });

    return { deleted: true };
  }

  async addImage(productId: string, url: string, altText?: string, isCover = false) {
    const product = await this.prisma.product.findFirst({ where: { id: productId, deletedAt: null } });
    if (!product) throw new NotFoundException('Product not found');

    const image = await this.prisma.$transaction(async (tx) => {
      if (isCover) {
        await tx.productImage.updateMany({ where: { productId }, data: { isCover: false } });
        await tx.product.update({ where: { id: productId }, data: { coverImageUrl: url } });
      }
      return tx.productImage.create({
        data: { productId, url, altText, isCover },
      });
    });

    await this.redis.del(CACHE_KEYS.PRODUCT(product.slug));
    return image;
  }

  async removeImage(productId: string, imageId: string) {
    await this.prisma.productImage.deleteMany({ where: { id: imageId, productId } });
    return { deleted: true };
  }
}
