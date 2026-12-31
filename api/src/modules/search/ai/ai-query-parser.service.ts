import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '../../../core/redis/redis.service';
import { CACHE_KEYS, CACHE_TTL } from '../../../shared/constants/cache-keys';
import { AiProviderRegistry } from './ai-provider.registry';
import { AiParsedSearchIntent } from './ai-provider.types';
import { CatalogGroundingService } from './catalog-grounding.service';
import { sanitizeSearchQuery } from './prompt-guard.util';

export interface AiQueryParseOutcome {
  parsed: AiParsedSearchIntent | null;
  cacheHit: boolean;
  latencyMs: number;
  fallbackReason?: string;
}

@Injectable()
export class AiQueryParserService {
  private readonly logger = new Logger(AiQueryParserService.name);
  private readonly inflightParses = new Map<string, Promise<AiQueryParseOutcome>>();
  private consecutiveFailures = 0;
  private circuitOpenUntilMs = 0;

  private static readonly CIRCUIT_FAILURE_THRESHOLD = 3;
  private static readonly CIRCUIT_COOLDOWN_MS = 15_000;

  constructor(
    private readonly providers: AiProviderRegistry,
    private readonly grounding: CatalogGroundingService,
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {}

  resetCircuit(): void {
    this.consecutiveFailures = 0;
    this.circuitOpenUntilMs = 0;
  }

  async parseQuery(rawQuery: string): Promise<AiQueryParseOutcome> {
    const startedAt = Date.now();
    const sanitized = sanitizeSearchQuery(rawQuery);
    if (!sanitized) {
      return {
        parsed: null,
        cacheHit: false,
        latencyMs: Date.now() - startedAt,
        fallbackReason: 'empty_query',
      };
    }

    const llm = this.providers.getLlmClient();
    if (!llm) {
      return {
        parsed: null,
        cacheHit: false,
        latencyMs: Date.now() - startedAt,
        fallbackReason: 'llm_not_configured',
      };
    }

    const modelVersion = `${llm.providerName}:${llm.modelName}`;
    const normalizedForKey = sanitized.toLowerCase();
    const queryHash = createHash('sha256').update(normalizedForKey).digest('hex').slice(0, 32);
    const cacheKey = CACHE_KEYS.SEARCH_AI_INTENT(modelVersion, queryHash);

    const cached = await this.redis.getJson<AiParsedSearchIntent>(cacheKey);
    if (cached) {
      this.consecutiveFailures = 0;
      return {
        parsed: { ...cached, originalQuery: rawQuery.trim() },
        cacheHit: true,
        latencyMs: Date.now() - startedAt,
      };
    }

    if (Date.now() < this.circuitOpenUntilMs) {
      return {
        parsed: null,
        cacheHit: false,
        latencyMs: Date.now() - startedAt,
        fallbackReason: 'circuit_open_fast_fallback',
      };
    }

    const existingInflight = this.inflightParses.get(cacheKey);
    if (existingInflight) {
      const shared = await existingInflight;
      return {
        ...shared,
        parsed: shared.parsed ? { ...shared.parsed, originalQuery: rawQuery.trim() } : null,
      };
    }

    const runPromise = (async (): Promise<AiQueryParseOutcome> => {
      try {
        const catalogContext = await this.grounding.getCatalogContext();
        const timeoutMs = this.config.get<number>('app.aiSearch.llmTimeoutMs', 3500);
        const result = await llm.parseSearchIntent({
          query: sanitized,
          catalogContext,
          timeoutMs,
        });

        const grounded = this.grounding.groundParsedPayload({
          originalQuery: rawQuery.trim(),
          raw: result.payload,
          ctx: catalogContext,
          usage: result.usage,
          modelVersion,
        });

        this.consecutiveFailures = 0;
        this.circuitOpenUntilMs = 0;
        await this.redis.setJson(cacheKey, grounded, CACHE_TTL.SEARCH_AI_INTENT);

        return {
          parsed: grounded,
          cacheHit: false,
          latencyMs: Date.now() - startedAt,
        };
      } catch (err) {
        this.consecutiveFailures += 1;
        if (this.consecutiveFailures >= AiQueryParserService.CIRCUIT_FAILURE_THRESHOLD) {
          this.circuitOpenUntilMs = Date.now() + AiQueryParserService.CIRCUIT_COOLDOWN_MS;
        }
        const reason = err instanceof Error ? err.message : String(err);
        this.logger.warn(`AI query parse failed; falling back to traditional search: ${reason}`);
        return {
          parsed: null,
          cacheHit: false,
          latencyMs: Date.now() - startedAt,
          fallbackReason: reason.slice(0, 160),
        };
      } finally {
        this.inflightParses.delete(cacheKey);
      }
    })();

    this.inflightParses.set(cacheKey, runPromise);
    return runPromise;
  }
}

