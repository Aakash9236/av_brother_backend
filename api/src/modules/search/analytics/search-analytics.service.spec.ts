import { SearchAnalyticsService } from './search-analytics.service';

describe('SearchAnalyticsService', () => {
  const mockPrisma = {
    searchAnalyticsLog: {
      create: jest.fn().mockResolvedValue({ id: 'log-1' }),
      findMany: jest.fn(),
    },
  };

  let service: SearchAnalyticsService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new SearchAnalyticsService(mockPrisma as never);
  });

  it('records telemetry asynchronously without blocking or throwing on DB failure', async () => {
    mockPrisma.searchAnalyticsLog.create.mockRejectedValueOnce(new Error('DB transient error'));

    expect(() =>
      service.recordSearchEvent({
        query: '  Linen Shirt under 3000  ',
        route: 'ai_hybrid',
        usedAi: true,
        usedSemantic: true,
        fallbackUsed: false,
        cacheHit: 'none',
        resultCount: 4,
        zeroResultRecovery: false,
        totalLatencyMs: 245,
        aiParseLatencyMs: 180,
        embeddingLatencyMs: 35,
        hybridSqlLatencyMs: 20,
        llmInputTokens: 400,
        llmOutputTokens: 90,
        embeddingTokens: 12,
        estimatedCostUsd: 0.00012,
        provider: 'openai',
        model: 'gpt-4o-mini',
      }),
    ).not.toThrow();

    await new Promise((r) => setTimeout(r, 10));
    expect(mockPrisma.searchAnalyticsLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          query: 'Linen Shirt under 3000',
          normalizedQuery: 'linen shirt under 3000',
          route: 'ai_hybrid',
          totalLatencyMs: 245,
        }),
      }),
    );
  });

  it('computes percentiles, cache hit ratio, cost totals, and zero-result queries', async () => {
    mockPrisma.searchAnalyticsLog.findMany.mockResolvedValue([
      {
        normalizedQuery: 'kurti',
        route: 'traditional',
        cacheHit: 'none',
        resultCount: 5,
        zeroResultRecovery: false,
        totalLatencyMs: 18,
        aiParseLatencyMs: 0,
        embeddingLatencyMs: 0,
        hybridSqlLatencyMs: 0,
        llmInputTokens: 0,
        llmOutputTokens: 0,
        embeddingTokens: 0,
        estimatedCostUsd: 0,
      },
      {
        normalizedQuery: 'linen shirt wedding',
        route: 'ai_hybrid',
        cacheHit: 'intent',
        resultCount: 3,
        zeroResultRecovery: false,
        totalLatencyMs: 65,
        aiParseLatencyMs: 5,
        embeddingLatencyMs: 25,
        hybridSqlLatencyMs: 30,
        llmInputTokens: 0,
        llmOutputTokens: 0,
        embeddingTokens: 8,
        estimatedCostUsd: 0.000001,
      },
      {
        normalizedQuery: 'neon space jacket',
        route: 'ai_hybrid',
        cacheHit: 'none',
        resultCount: 0,
        zeroResultRecovery: true,
        totalLatencyMs: 310,
        aiParseLatencyMs: 220,
        embeddingLatencyMs: 40,
        hybridSqlLatencyMs: 45,
        llmInputTokens: 350,
        llmOutputTokens: 80,
        embeddingTokens: 10,
        estimatedCostUsd: 0.00011,
      },
    ]);

    const summary = await service.getSummary(7);
    expect(summary.totalSearches).toBe(3);
    expect(summary.routeBreakdown).toEqual({ traditional: 1, aiHybrid: 2, aiFallback: 0 });
    expect(summary.cacheHitRatio).toBeCloseTo(1 / 3, 3);
    expect(summary.zeroResultCount).toBe(1);
    expect(summary.zeroResultRecoveryCount).toBe(1);
    expect(summary.costMetrics.totalLlmInputTokens).toBe(350);
    expect(summary.costMetrics.totalEstimatedCostUsd).toBeCloseTo(0.000111, 6);
    expect(summary.topZeroResultQueries).toEqual([{ query: 'neon space jacket', count: 1 }]);
  });
});
