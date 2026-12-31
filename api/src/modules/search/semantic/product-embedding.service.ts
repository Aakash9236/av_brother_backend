import { createHash } from 'node:crypto';
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmbeddingStatus, Prisma, ProductStatus } from '@prisma/client';
import { Queue, Worker } from 'bullmq';
import type Redis from 'ioredis';
import { PrismaService } from '../../../core/database/prisma.service';
import { RedisService } from '../../../core/redis/redis.service';
import { OutboxService } from '../../outbox/outbox.service';
import { CACHE_KEYS } from '../../../shared/constants/cache-keys';
import { AiProviderRegistry } from '../ai/ai-provider.registry';
import { sanitizeCatalogText } from '../ai/prompt-guard.util';

export interface WorkerEmbeddingResult {
  productId: string;
  contentHash: string;
  model: string;
  dimensions: number;
  status: 'READY' | 'FAILED';
  embedding?: number[];
  errorMessage?: string;
  attemptCount: number;
  latencyMs: number;
  tokenCount: number;
  estimatedCostUsd: number;
}

@Injectable()
export class ProductEmbeddingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ProductEmbeddingService.name);
  private hasPgVectorFlag = false;
  private pgVectorColumnDims = 768;
  private jobQueue: Queue | null = null;
  private resultWorker: Worker<WorkerEmbeddingResult> | null = null;
  private readonly inProcessQueue: {
    productId: string;
    contentHash: string;
    documentText: string;
    model: string;
    dimensions: number;
  }[] = [];
  private activeInProcessCount = 0;
  private readonly maxInProcessConcurrency = 2;
  private isShuttingDown = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly providers: AiProviderRegistry,
    private readonly config: ConfigService,
    @Optional() private readonly outbox?: OutboxService,
    @Optional() @Inject('REDIS_CLIENT') private readonly redisClient?: Redis,
  ) {}

  async onModuleInit() {
    if (this.outbox) {
      this.outbox.registerProductEmbeddingHandler(async ({ eventType, productId }) => {
        if (eventType === 'PRODUCT_EMBEDDING_DELETE') {
          await this.deleteEmbeddingForProduct(productId);
        } else {
          await this.syncProduct(productId);
        }
      });
    }
    await this.detectPgVectorSupport();
    this.initBullMqQueuesIfReady();
  }

  async onModuleDestroy() {
    this.isShuttingDown = true;
    this.inProcessQueue.length = 0;
    if (this.resultWorker) {
      await this.resultWorker.close().catch(() => {});
      this.resultWorker = null;
    }
    if (this.jobQueue) {
      await this.jobQueue.close().catch(() => {});
      this.jobQueue = null;
    }
  }

  hasPgVector(): boolean {
    return this.hasPgVectorFlag;
  }

  async detectPgVectorSupport(): Promise<boolean> {
    try {
      const rows = await this.prisma.$queryRaw<{ has_ext: boolean; has_col: boolean }[]>`
        SELECT
          EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') AS has_ext,
          EXISTS (
            SELECT 1
            FROM information_schema.columns
            WHERE table_schema = 'public'
              AND table_name = 'product_embeddings'
              AND column_name = 'embedding'
          ) AS has_col
      `;
      this.hasPgVectorFlag = Boolean(rows[0]?.has_ext && rows[0]?.has_col);
      if (this.hasPgVectorFlag) {
        this.logger.log('pgvector extension + HNSW column detected and active');
      } else {
        this.logger.warn(
          'pgvector extension not detected on current PostgreSQL instance — using embedding_array cosine fallback until pgvector is enabled',
        );
      }
    } catch {
      this.hasPgVectorFlag = false;
    }
    return this.hasPgVectorFlag;
  }

  private initBullMqQueuesIfReady() {
    if (process.env.NODE_ENV === 'test') return;
    if (!this.redisClient || this.redisClient.status !== 'ready') return;

    try {
      const redisUrl = this.config.get<string>('app.redis.url', 'redis://localhost:6379');
      const bullConn = { url: redisUrl, maxRetriesPerRequest: null as null };

      this.jobQueue = new Queue('product-embedding-queue', { connection: bullConn });
      this.resultWorker = new Worker<WorkerEmbeddingResult>(
        'product-embedding-results',
        async (job) => {
          await this.commitWorkerResult(job.data);
          return { committed: true };
        },
        {
          connection: bullConn,
          concurrency: 4,
        },
      );
      this.resultWorker.on('error', (err) => {
        this.logger.warn(`Embedding result consumer error: ${err.message}`);
      });
    } catch (err) {
      this.logger.warn(
        `BullMQ embedding queue initialization skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  getTargetEmbeddingConfig(): { model: string; dimensions: number; provider: string | null } {
    const client = this.providers.getEmbeddingClient();
    const dims = this.config.get<number>('app.aiSearch.embeddingDimensions', 768);
    if (client) {
      return {
        provider: client.providerName,
        model: client.modelName,
        dimensions: client.dimensions,
      };
    }
    return {
      provider: null,
      model: this.config.get<string>('app.aiSearch.embeddingModel', '') || 'text-embedding-3-small',
      dimensions: dims,
    };
  }

  async buildProductDocument(productId: string): Promise<{
    isActive: boolean;
    documentText: string;
    contentHash: string;
  } | null> {
    const product = await this.prisma.product.findUnique({
      where: { id: productId },
      include: {
        category: {
          select: {
            name: true,
            slug: true,
            parent: { select: { name: true, slug: true } },
          },
        },
        collectionProducts: {
          include: { collection: { select: { name: true } } },
        },
        attributes: {
          include: {
            attribute: { select: { name: true } },
            attributeValue: { select: { value: true } },
          },
        },
        variants: {
          where: { isActive: true },
          include: {
            attributes: {
              include: {
                attribute: { select: { slug: true } },
                attributeValue: { select: { value: true } },
              },
            },
          },
        },
      },
    });

    if (!product) return null;
    if (product.deletedAt !== null || product.status !== ProductStatus.ACTIVE) {
      return { isActive: false, documentText: '', contentHash: '' };
    }

    const colors = new Set<string>();
    const sizes = new Set<string>();
    for (const v of product.variants) {
      for (const va of v.attributes) {
        if (va.attribute.slug === 'color') colors.add(va.attributeValue.value);
        if (va.attribute.slug === 'size') sizes.add(va.attributeValue.value);
      }
    }

    const attrParts = product.attributes
      .map((pa) => {
        const val = pa.attributeValue?.value ?? pa.textValue ?? (pa.numberValue !== null ? String(pa.numberValue) : '');
        return val ? `${pa.attribute.name}: ${val}` : '';
      })
      .filter(Boolean);

    const collections = product.collectionProducts
      .map((cp) => cp.collection?.name)
      .filter((n): n is string => Boolean(n));

    const sections = [
      `Title: ${sanitizeCatalogText(product.title, 200)}`,
      product.category
        ? `Category: ${[product.category.parent?.name, product.category.name].filter(Boolean).join(' > ')}`
        : '',
      collections.length > 0 ? `Collections: ${collections.join(', ')}` : '',
      product.fabric ? `Fabric: ${sanitizeCatalogText(product.fabric, 120)}` : '',
      product.fit ? `Fit: ${sanitizeCatalogText(product.fit, 80)}` : '',
      product.pattern ? `Pattern: ${sanitizeCatalogText(product.pattern, 80)}` : '',
      product.occasion ? `Occasion: ${sanitizeCatalogText(product.occasion, 100)}` : '',
      product.sleeveLength ? `Sleeve: ${sanitizeCatalogText(product.sleeveLength, 80)}` : '',
      product.neckType ? `Neckline: ${sanitizeCatalogText(product.neckType, 80)}` : '',
      colors.size > 0 ? `Colors: ${Array.from(colors).sort().join(', ')}` : '',
      sizes.size > 0 ? `Sizes: ${Array.from(sizes).sort().join(', ')}` : '',
      product.tags.length > 0 ? `Tags: ${product.tags.map((t) => sanitizeCatalogText(t, 40)).join(', ')}` : '',
      attrParts.length > 0 ? `Attributes: ${attrParts.join('; ')}` : '',
      product.shortDescription ? `Summary: ${sanitizeCatalogText(product.shortDescription, 350)}` : '',
      product.description ? `Description: ${sanitizeCatalogText(product.description, 900)}` : '',
    ].filter(Boolean);

    const documentText = sections.join('\n').slice(0, 2400);
    const contentHash = createHash('sha256').update(documentText).digest('hex');
    return { isActive: true, documentText, contentHash };
  }

  /**
   * Synchronizes a single product's embedding asynchronously via BullMQ (or bounded async fallback
   * when Redis is offline). Never blocks product CRUD.
   */
  async syncProduct(
    productId: string,
    options?: { force?: boolean },
  ): Promise<{ action: 'skipped' | 'deleted' | 'queued' | 'processed' | 'deferred' }> {
    const doc = await this.buildProductDocument(productId);
    if (!doc || !doc.isActive) {
      await this.deleteEmbeddingForProduct(productId);
      return { action: 'deleted' };
    }

    const target = this.getTargetEmbeddingConfig();
    const existing = await this.prisma.productEmbedding.findUnique({
      where: { productId },
      select: { contentHash: true, model: true, dimensions: true, status: true },
    });

    if (
      !options?.force &&
      existing &&
      existing.status === EmbeddingStatus.READY &&
      existing.contentHash === doc.contentHash &&
      existing.model === target.model &&
      existing.dimensions === target.dimensions
    ) {
      return { action: 'skipped' };
    }

    await this.prisma.productEmbedding.upsert({
      where: { productId },
      update: {
        model: target.model,
        dimensions: target.dimensions,
        contentHash: doc.contentHash,
        documentText: doc.documentText,
        status: EmbeddingStatus.PENDING,
        errorMessage: null,
      },
      create: {
        productId,
        model: target.model,
        dimensions: target.dimensions,
        contentHash: doc.contentHash,
        documentText: doc.documentText,
        status: EmbeddingStatus.PENDING,
      },
    });

    if (this.jobQueue && this.redisClient?.status === 'ready') {
      const jobId = `embed-${productId}-${target.model}-${doc.contentHash.slice(0, 16)}`;
      await this.jobQueue.add(
        'embed-product',
        {
          productId,
          contentHash: doc.contentHash,
          documentText: doc.documentText,
          model: target.model,
          dimensions: target.dimensions,
          provider: target.provider ?? undefined,
        },
        {
          jobId,
          attempts: 4,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: 500,
          removeOnFail: 500,
        },
      );
      return { action: 'queued' };
    }

    // Redis offline fallback: run via bounded in-process queue (max 2 concurrent)
    const client = this.providers.getEmbeddingClient();
    if (!client) {
      return { action: 'deferred' };
    }

    this.enqueueInProcess({
      productId,
      contentHash: doc.contentHash,
      documentText: doc.documentText,
      model: target.model,
      dimensions: target.dimensions,
    });
    return { action: 'processed' };
  }

  private enqueueInProcess(task: {
    productId: string;
    contentHash: string;
    documentText: string;
    model: string;
    dimensions: number;
  }) {
    const existingIdx = this.inProcessQueue.findIndex((t) => t.productId === task.productId);
    if (existingIdx >= 0) {
      this.inProcessQueue[existingIdx] = task;
    } else {
      this.inProcessQueue.push(task);
    }
    this.drainInProcessQueue();
  }

  private drainInProcessQueue() {
    if (this.isShuttingDown) return;
    while (this.activeInProcessCount < this.maxInProcessConcurrency && this.inProcessQueue.length > 0) {
      const next = this.inProcessQueue.shift();
      if (!next) break;
      this.activeInProcessCount++;
      setImmediate(() => {
        this.processInProcess(
          next.productId,
          next.contentHash,
          next.documentText,
          next.model,
          next.dimensions,
        )
          .catch((err) => {
            this.logger.warn(
              `Async in-process embedding failed for ${next.productId}: ${err instanceof Error ? err.message : String(err)}`,
            );
          })
          .finally(() => {
            this.activeInProcessCount = Math.max(0, this.activeInProcessCount - 1);
            this.drainInProcessQueue();
          });
      });
    }
  }

  private async processInProcess(
    productId: string,
    contentHash: string,
    documentText: string,
    model: string,
    dimensions: number,
  ) {
    const client = this.providers.getEmbeddingClient();
    if (!client) return;
    const timeoutMs = this.config.get<number>('app.aiSearch.embeddingTimeoutMs', 4000);
    const startedAt = Date.now();
    try {
      const res = await client.embedTexts({
        texts: [documentText],
        dimensions,
        timeoutMs,
      });
      const vector = res.vectors[0];
      if (!vector || vector.length === 0) throw new Error('Empty embedding vector returned');
      await this.commitWorkerResult({
        productId,
        contentHash,
        model: res.usage.model,
        dimensions: vector.length,
        status: 'READY',
        embedding: vector,
        attemptCount: 1,
        latencyMs: Date.now() - startedAt,
        tokenCount: res.usage.inputTokens,
        estimatedCostUsd: res.usage.estimatedCostUsd,
      });
    } catch (err) {
      await this.commitWorkerResult({
        productId,
        contentHash,
        model,
        dimensions,
        status: 'FAILED',
        errorMessage: err instanceof Error ? err.message.slice(0, 480) : String(err),
        attemptCount: 1,
        latencyMs: Date.now() - startedAt,
        tokenCount: 0,
        estimatedCostUsd: 0,
      });
    }
  }

  async commitWorkerResult(result: WorkerEmbeddingResult): Promise<void> {
    const existing = await this.prisma.productEmbedding.findUnique({
      where: { productId: result.productId },
      select: { contentHash: true },
    });
    // Ignore stale results if product changed again while job was in flight
    if (!existing || existing.contentHash !== result.contentHash) {
      return;
    }

    if (result.status === 'FAILED' || !result.embedding || result.embedding.length === 0) {
      await this.prisma.productEmbedding.update({
        where: { productId: result.productId },
        data: {
          status: EmbeddingStatus.FAILED,
          errorMessage: (result.errorMessage || 'Embedding failed').slice(0, 480),
          attemptCount: result.attemptCount,
        },
      });
      return;
    }

    await this.prisma.productEmbedding.update({
      where: { productId: result.productId },
      data: {
        model: result.model,
        dimensions: result.embedding.length,
        embeddingArray: result.embedding,
        status: EmbeddingStatus.READY,
        errorMessage: null,
        attemptCount: result.attemptCount,
        lastSyncedAt: new Date(),
      },
    });

    if (this.hasPgVectorFlag && result.embedding.length === this.pgVectorColumnDims) {
      const vectorLiteral = `[${result.embedding.map((n) => (Number.isFinite(n) ? n : 0)).join(',')}]`;
      await this.prisma.$executeRaw`
        UPDATE product_embeddings
        SET embedding = ${vectorLiteral}::vector
        WHERE product_id = ${result.productId}::uuid
          AND content_hash = ${result.contentHash}
      `;
    }

    await this.redis.incr(CACHE_KEYS.SEARCH_CATALOG_VERSION);
  }

  async deleteEmbeddingForProduct(productId: string): Promise<void> {
    await this.prisma.productEmbedding.deleteMany({ where: { productId } });
    await this.redis.incr(CACHE_KEYS.SEARCH_CATALOG_VERSION);
  }

  async cleanupStaleEmbeddings(): Promise<number> {
    const deleted = await this.prisma.productEmbedding.deleteMany({
      where: {
        product: {
          OR: [{ deletedAt: { not: null } }, { status: { not: ProductStatus.ACTIVE } }],
        },
      },
    });
    return deleted.count;
  }

  async reindexCatalog(options?: { force?: boolean; limit?: number }): Promise<{
    totalActive: number;
    queued: number;
    skipped: number;
    cleaned: number;
  }> {
    const cleaned = await this.cleanupStaleEmbeddings();
    const products = await this.prisma.product.findMany({
      where: { status: ProductStatus.ACTIVE, deletedAt: null },
      select: { id: true },
      take: options?.limit ?? 500,
    });

    let queued = 0;
    let skipped = 0;
    for (const p of products) {
      const res = await this.syncProduct(p.id, { force: options?.force });
      if (res.action === 'skipped') skipped++;
      else if (res.action === 'queued' || res.action === 'processed') queued++;
    }

    return {
      totalActive: products.length,
      queued,
      skipped,
      cleaned,
    };
  }

  async getHealthSummary() {
    const [activeProducts, grouped] = await Promise.all([
      this.prisma.product.count({ where: { status: ProductStatus.ACTIVE, deletedAt: null } }),
      this.prisma.productEmbedding.groupBy({
        by: ['status'],
        _count: { status: true },
      }),
    ]);

    const statusCounts: Record<string, number> = {
      READY: 0,
      PENDING: 0,
      FAILED: 0,
      STALE: 0,
    };
    for (const row of grouped) {
      statusCounts[row.status] = row._count.status;
    }

    const target = this.getTargetEmbeddingConfig();
    return {
      hasPgVector: this.hasPgVectorFlag,
      activeProducts,
      statusCounts,
      configuredProvider: target.provider,
      configuredModel: target.model,
      configuredDimensions: target.dimensions,
      bullMqConnected: Boolean(this.jobQueue && this.redisClient?.status === 'ready'),
    };
  }
}
