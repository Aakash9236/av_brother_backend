import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../core/database/prisma.service';
import { RedisService } from '../../../core/redis/redis.service';
import { CACHE_KEYS, CACHE_TTL } from '../../../shared/constants/cache-keys';
import { AiProviderRegistry } from '../ai/ai-provider.registry';
import { AiTokenUsage } from '../ai/ai-provider.types';
import { sanitizeSearchQuery } from '../ai/prompt-guard.util';
import { ProductEmbeddingService } from './product-embedding.service';

export interface QueryEmbeddingOutcome {
  vector: number[];
  model: string;
  dimensions: number;
  cacheHit: boolean;
  latencyMs: number;
  usage?: AiTokenUsage;
}

export interface VectorSearchCandidate {
  productId: string;
  similarity: number;
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

@Injectable()
export class VectorSearchService {
  private readonly logger = new Logger(VectorSearchService.name);
  private readonly inflightEmbeddings = new Map<string, Promise<QueryEmbeddingOutcome | null>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly providers: AiProviderRegistry,
    private readonly config: ConfigService,
    private readonly productEmbeddings: ProductEmbeddingService,
  ) {}

  async embedSearchQuery(rawQuery: string): Promise<QueryEmbeddingOutcome | null> {
    const startedAt = Date.now();
    const cleaned = sanitizeSearchQuery(rawQuery);
    if (!cleaned) return null;

    const client = this.providers.getEmbeddingClient();
    if (!client) return null;

    const modelVersion = `${client.providerName}:${client.modelName}:${client.dimensions}`;
    const queryHash = createHash('sha256').update(cleaned.toLowerCase()).digest('hex').slice(0, 32);
    const cacheKey = CACHE_KEYS.SEARCH_AI_EMBEDDING(modelVersion, queryHash);

    const cached = await this.redis.getJson<{ vector: number[]; model: string; dimensions: number }>(
      cacheKey,
    );
    if (cached && Array.isArray(cached.vector) && cached.vector.length > 0) {
      return {
        vector: cached.vector,
        model: cached.model,
        dimensions: cached.dimensions,
        cacheHit: true,
        latencyMs: Date.now() - startedAt,
      };
    }

    const existing = this.inflightEmbeddings.get(cacheKey);
    if (existing) {
      return existing;
    }

    const runPromise = (async (): Promise<QueryEmbeddingOutcome | null> => {
      try {
        const timeoutMs = this.config.get<number>('app.aiSearch.embeddingTimeoutMs', 4000);
        const res = await client.embedTexts({
          texts: [cleaned],
          dimensions: client.dimensions,
          timeoutMs,
        });
        const vector = res.vectors[0];
        if (!vector || vector.length === 0) return null;

        await this.redis.setJson(
          cacheKey,
          { vector, model: res.usage.model, dimensions: vector.length },
          CACHE_TTL.SEARCH_AI_EMBEDDING,
        );

        return {
          vector,
          model: res.usage.model,
          dimensions: vector.length,
          cacheHit: false,
          latencyMs: Date.now() - startedAt,
          usage: res.usage,
        };
      } catch (err) {
        this.logger.warn(
          `Query embedding failed; continuing with keyword/filter search: ${err instanceof Error ? err.message : String(err)}`,
        );
        return null;
      } finally {
        this.inflightEmbeddings.delete(cacheKey);
      }
    })();

    this.inflightEmbeddings.set(cacheKey, runPromise);
    return runPromise;
  }

  /**
   * Retrieves top-K semantically similar ACTIVE products using native pgvector HNSW
   * cosine distance when available, or normalized embedding_array similarity fallback.
   */
  async searchSimilarProducts(
    queryVector: number[],
    options?: { limit?: number; model?: string; minSimilarity?: number },
  ): Promise<VectorSearchCandidate[]> {
    if (!queryVector || queryVector.length === 0) return [];
    const limit = Math.min(200, Math.max(1, options?.limit ?? 80));
    const minSim = options?.minSimilarity ?? 0.2;

    if (this.productEmbeddings.hasPgVector() && queryVector.length === 768) {
      try {
        const vectorLiteral = `[${queryVector.map((n) => (Number.isFinite(n) ? n : 0)).join(',')}]`;
        const rows = await this.prisma.$queryRaw<{ product_id: string; similarity: number }[]>`
          SELECT
            pe.product_id,
            (1 - (pe.embedding <=> ${vectorLiteral}::vector))::double precision AS similarity
          FROM product_embeddings pe
          INNER JOIN products p ON p.id = pe.product_id
          WHERE pe.status = 'READY'
            AND pe.embedding IS NOT NULL
            AND p.status = 'ACTIVE'
            AND p.deleted_at IS NULL
          ORDER BY pe.embedding <=> ${vectorLiteral}::vector ASC
          LIMIT ${limit}
        `;
        return rows
          .filter((r) => Number(r.similarity) >= minSim)
          .map((r) => ({ productId: r.product_id, similarity: Number(r.similarity) }));
      } catch (err) {
        this.logger.warn(
          `pgvector query failed, falling back to embedding_array: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const candidates = await this.prisma.productEmbedding.findMany({
      where: {
        status: 'READY',
        dimensions: queryVector.length,
        product: { status: 'ACTIVE', deletedAt: null },
      },
      select: {
        productId: true,
        embeddingArray: true,
      },
      take: 2000,
    });

    const scored: VectorSearchCandidate[] = [];
    for (const row of candidates) {
      if (!row.embeddingArray || row.embeddingArray.length !== queryVector.length) continue;
      const sim = cosineSimilarity(queryVector, row.embeddingArray);
      if (sim >= minSim) {
        scored.push({ productId: row.productId, similarity: sim });
      }
    }

    scored.sort((a, b) => b.similarity - a.similarity);
    return scored.slice(0, limit);
  }
}
