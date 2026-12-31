import { Injectable, NotFoundException, BadRequestException, ConflictException, Optional } from '@nestjs/common';
import { PrismaService } from '../../core/database/prisma.service';
import { RedisService } from '../../core/redis/redis.service';
import { CACHE_KEYS } from '../../shared/constants/cache-keys';
import { syncProductDenormStats } from '../products/product-stats.helper';
import { OutboxService } from '../outbox/outbox.service';

export interface CreateVariantInput {
  sku: string;
  barcode?: string;
  mrpPaise: number;
  sellingPricePaise: number;
  costPricePaise?: number;
  compareAtPricePaise?: number;
  weightGrams?: number;
  isDefault?: boolean;
  initialStock?: number;
  attributes: { attributeId: string; attributeValueId: string }[];
}

@Injectable()
export class VariantsService {
  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
    @Optional() private outbox?: OutboxService,
  ) {}

  private async notifyVariantSearchSync(productId: string) {
    if (typeof this.redis.incr === 'function') {
      await this.redis.incr(CACHE_KEYS.SEARCH_CATALOG_VERSION).catch(() => {});
    }
    await this.redis.del(CACHE_KEYS.SEARCH_CATALOG_CONTEXT).catch(() => {});
    if (this.outbox) {
      await this.outbox
        .publish({
          aggregateType: 'PRODUCT',
          aggregateId: productId,
          eventType: 'PRODUCT_EMBEDDING_SYNC',
          payload: { productId },
        })
        .catch(() => {});
    }
  }

  async create(productId: string, input: CreateVariantInput) {
    if (input.sellingPricePaise > input.mrpPaise) {
      throw new BadRequestException('Selling price cannot exceed MRP');
    }

    const product = await this.prisma.product.findFirst({ where: { id: productId, deletedAt: null } });
    if (!product) throw new NotFoundException('Product not found');

    const existingSku = await this.prisma.productVariant.findUnique({ where: { sku: input.sku } });
    if (existingSku) throw new ConflictException(`SKU "${input.sku}" already exists`);

    const attrValues = await this.prisma.attributeValue.findMany({
      where: { id: { in: input.attributes.map((a) => a.attributeValueId) } },
    });
    const title = attrValues.map((v) => v.displayValue || v.value).join(' / ') || input.sku;

    const variant = await this.prisma.$transaction(async (tx) => {
      if (input.isDefault) {
        await tx.productVariant.updateMany({ where: { productId }, data: { isDefault: false } });
      }

      const initialQty = Math.max(0, input.initialStock ?? 0);

      const created = await tx.productVariant.create({
        data: {
          productId,
          sku: input.sku,
          barcode: input.barcode,
          title,
          mrpPaise: input.mrpPaise,
          sellingPricePaise: input.sellingPricePaise,
          costPricePaise: input.costPricePaise,
          compareAtPricePaise: input.compareAtPricePaise,
          weightGrams: input.weightGrams,
          isDefault: input.isDefault ?? false,
          attributes: {
            create: input.attributes.map((a) => ({
              attributeId: a.attributeId,
              attributeValueId: a.attributeValueId,
            })),
          },
          inventory: {
            create: {
              quantityOnHand: initialQty,
              quantityReserved: 0,
              quantityAvailable: initialQty,
            },
          },
        },
        include: { inventory: true, attributes: { include: { attribute: true, attributeValue: true } } },
      });

      if (initialQty > 0 && created.inventory) {
        await tx.stockMovement.create({
          data: {
            inventoryId: created.inventory.id,
            type: 'IN',
            quantity: initialQty,
            balanceAfter: initialQty,
            reason: 'Initial stock on variant creation',
          },
        });
      }

      return created;
    });

    await syncProductDenormStats(this.prisma, productId);
    await Promise.all([
      this.redis.del(CACHE_KEYS.PRODUCT(product.slug)),
      this.redis.delPattern('products:list:*'),
      this.notifyVariantSearchSync(productId),
    ]);
    return variant;
  }

  async update(productId: string, variantId: string, input: Partial<CreateVariantInput> & { isActive?: boolean }) {
    const existing = await this.prisma.productVariant.findFirst({
      where: { id: variantId, productId },
      include: { product: { select: { slug: true } } },
    });
    if (!existing) throw new NotFoundException('Variant not found');

    const mrp = input.mrpPaise ?? existing.mrpPaise;
    const selling = input.sellingPricePaise ?? existing.sellingPricePaise;
    if (selling > mrp) throw new BadRequestException('Selling price cannot exceed MRP');

    const updated = await this.prisma.productVariant.update({
      where: { id: variantId },
      data: {
        sku: input.sku,
        barcode: input.barcode,
        mrpPaise: input.mrpPaise,
        sellingPricePaise: input.sellingPricePaise,
        costPricePaise: input.costPricePaise,
        compareAtPricePaise: input.compareAtPricePaise,
        weightGrams: input.weightGrams,
        isDefault: input.isDefault,
        isActive: input.isActive,
      },
      include: { inventory: true },
    });

    await syncProductDenormStats(this.prisma, productId);
    await Promise.all([
      this.redis.del(CACHE_KEYS.PRODUCT(existing.product.slug)),
      this.redis.delPattern('products:list:*'),
      this.notifyVariantSearchSync(productId),
    ]);
    return updated;
  }

  async remove(productId: string, variantId: string) {
    const existing = await this.prisma.productVariant.findFirst({
      where: { id: variantId, productId },
      include: { product: { select: { slug: true } } },
    });
    if (!existing) throw new NotFoundException('Variant not found');

    await this.prisma.productVariant.update({
      where: { id: variantId },
      data: { isActive: false },
    });
    await syncProductDenormStats(this.prisma, productId);
    await Promise.all([
      this.redis.del(CACHE_KEYS.PRODUCT(existing.product.slug)),
      this.redis.delPattern('products:list:*'),
      this.notifyVariantSearchSync(productId),
    ]);
    return { deactivated: true };
  }
}
