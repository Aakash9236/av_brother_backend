import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../core/database/prisma.service';

export interface RecordSearchEventInput {
  query: string;
  route: 'traditional' | 'ai_hybrid' | 'ai_fallback';
  usedAi: boolean;
  usedSemantic: boolean;
  fallbackUsed: boolean;
  fallbackReason?: string;
  cacheHit: string;
  resultCount: number;
  zeroResultRecovery: boolean;
  totalLatencyMs: number;
  aiParseLatencyMs?: number;
  embeddingLatencyMs?: number;
  hybridSqlLatencyMs?: number;
  llmInputTokens?: number;
  llmOutputTokens?: number;
  embeddingTokens?: number;
  estimatedCostUsd?: number;
  provider?: string;
  model?: string;
  appliedFilters?: Record<string, unknown>;
}

function percentile(sortedAsc: number[], pct: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((pct / 100) * sortedAsc.length) - 1));
  return sortedAsc[idx] ?? 0;
}

@Injectable()
export class SearchAnalyticsService {
  private readonly logger = new Logger(SearchAnalyticsService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Non-blocking fire-and-forget analytics persistence so search P95 latency is unaffected.
   */
  recordSearchEvent(input: RecordSearchEventInput): void {
    const clean = input.query.trim().slice(0, 300);
    if (!clean) return;

    void this.prisma.searchAnalyticsLog
      .create({
        data: {
          query: clean,
          normalizedQuery: clean.toLowerCase(),
          route: input.route,
          usedAi: input.usedAi,
          usedSemantic: input.usedSemantic,
          fallbackUsed: input.fallbackUsed,
          fallbackReason: input.fallbackReason?.slice(0, 180) ?? null,
          cacheHit: input.cacheHit.slice(0, 24),
          resultCount: Math.max(0, input.resultCount),
          zeroResultRecovery: input.zeroResultRecovery,
          totalLatencyMs: Math.max(0, Math.round(input.totalLatencyMs)),
          aiParseLatencyMs: Math.max(0, Math.round(input.aiParseLatencyMs ?? 0)),
          embeddingLatencyMs: Math.max(0, Math.round(input.embeddingLatencyMs ?? 0)),
          hybridSqlLatencyMs: Math.max(0, Math.round(input.hybridSqlLatencyMs ?? 0)),
          llmInputTokens: Math.max(0, input.llmInputTokens ?? 0),
          llmOutputTokens: Math.max(0, input.llmOutputTokens ?? 0),
          embeddingTokens: Math.max(0, input.embeddingTokens ?? 0),
          estimatedCostUsd: Number((input.estimatedCostUsd ?? 0).toFixed(6)),
          provider: input.provider?.slice(0, 40) ?? null,
          model: input.model?.slice(0, 120) ?? null,
          appliedFilters: (input.appliedFilters ?? {}) as Prisma.InputJsonValue,
        },
      })
      .catch((err) => {
        this.logger.debug(`Search telemetry write skipped: ${err instanceof Error ? err.message : String(err)}`);
      });
  }

  async getSummary(days = 7) {
    const windowDays = Math.min(90, Math.max(1, days));
    const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);

    const logs = await this.prisma.searchAnalyticsLog.findMany({
      where: { createdAt: { gte: since } },
      orderBy: { createdAt: 'desc' },
      take: 5000,
    });

    const totalSearches = logs.length;
    const traditional = logs.filter((l) => l.route === 'traditional');
    const aiHybrid = logs.filter((l) => l.route === 'ai_hybrid');
    const aiFallback = logs.filter((l) => l.route === 'ai_fallback');
    const cacheHits = logs.filter((l) => l.cacheHit !== 'none').length;
    const zeroResults = logs.filter((l) => l.resultCount === 0);
    const recoveries = logs.filter((l) => l.zeroResultRecovery).length;

    const tradLatencies = traditional.map((l) => l.totalLatencyMs).sort((a, b) => a - b);
    const aiLatencies = aiHybrid.map((l) => l.totalLatencyMs).sort((a, b) => a - b);

    const avg = (nums: number[]) =>
      nums.length > 0 ? Math.round(nums.reduce((a, b) => a + b, 0) / nums.length) : 0;

    const topQueryCounts = new Map<string, number>();
    const zeroQueryCounts = new Map<string, number>();
    for (const l of logs) {
      topQueryCounts.set(l.normalizedQuery, (topQueryCounts.get(l.normalizedQuery) ?? 0) + 1);
      if (l.resultCount === 0) {
        zeroQueryCounts.set(l.normalizedQuery, (zeroQueryCounts.get(l.normalizedQuery) ?? 0) + 1);
      }
    }

    const toTopList = (map: Map<string, number>, max = 10) =>
      Array.from(map.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, max)
        .map(([query, count]) => ({ query, count }));

    return {
      windowDays,
      totalSearches,
      routeBreakdown: {
        traditional: traditional.length,
        aiHybrid: aiHybrid.length,
        aiFallback: aiFallback.length,
      },
      cacheHitRatio: totalSearches > 0 ? Number((cacheHits / totalSearches).toFixed(4)) : 0,
      zeroResultCount: zeroResults.length,
      zeroResultRecoveryCount: recoveries,
      latencyMetrics: {
        traditionalP50Ms: percentile(tradLatencies, 50),
        traditionalP95Ms: percentile(tradLatencies, 95),
        aiAvgMs: avg(aiLatencies),
        aiP95Ms: percentile(aiLatencies, 95),
        avgAiParseMs: avg(aiHybrid.map((l) => l.aiParseLatencyMs)),
        avgEmbeddingMs: avg(aiHybrid.map((l) => l.embeddingLatencyMs)),
        avgHybridSqlMs: avg(aiHybrid.map((l) => l.hybridSqlLatencyMs)),
      },
      costMetrics: {
        totalLlmInputTokens: logs.reduce((s, l) => s + l.llmInputTokens, 0),
        totalLlmOutputTokens: logs.reduce((s, l) => s + l.llmOutputTokens, 0),
        totalEmbeddingTokens: logs.reduce((s, l) => s + l.embeddingTokens, 0),
        totalEstimatedCostUsd: Number(
          logs.reduce((s, l) => s + l.estimatedCostUsd, 0).toFixed(6),
        ),
      },
      topQueries: toTopList(topQueryCounts, 10),
      topZeroResultQueries: toTopList(zeroQueryCounts, 10),
    };
  }
}
