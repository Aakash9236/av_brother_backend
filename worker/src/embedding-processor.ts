export interface EmbeddingJobPayload {
  productId: string;
  contentHash: string;
  documentText: string;
  model: string;
  dimensions: number;
  provider?: string;
}

export interface EmbeddingResultPayload {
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

function resolveProviderConfig(job: EmbeddingJobPayload): {
  provider: 'openai' | 'openai-compatible' | 'gemini';
  apiKey: string;
  model: string;
  baseUrl?: string;
} | null {
  const configured = (job.provider || process.env['AI_EMBEDDING_PROVIDER'] || 'auto').toLowerCase();
  if (configured === 'disabled') return null;

  const openaiKey = process.env['OPENAI_API_KEY'] || '';
  const geminiKey = process.env['GEMINI_API_KEY'] || '';
  const genericKey = process.env['AI_EMBEDDING_API_KEY'] || process.env['AI_LLM_API_KEY'] || '';
  const baseUrl = process.env['AI_EMBEDDING_BASE_URL'] || '';

  let provider = configured;
  if (provider === 'auto') {
    if (baseUrl && genericKey) provider = 'openai-compatible';
    else if (openaiKey || genericKey.startsWith('sk-')) provider = 'openai';
    else if (geminiKey) provider = 'gemini';
    else return null;
  }

  if (provider === 'openai' || provider === 'openai-compatible') {
    const apiKey = openaiKey || genericKey;
    if (!apiKey) return null;
    return {
      provider,
      apiKey,
      model: job.model || process.env['AI_EMBEDDING_MODEL'] || 'text-embedding-3-small',
      baseUrl: baseUrl || 'https://api.openai.com/v1',
    };
  }

  if (provider === 'gemini') {
    const apiKey = geminiKey || genericKey;
    if (!apiKey) return null;
    return {
      provider: 'gemini',
      apiKey,
      model: job.model || process.env['AI_EMBEDDING_MODEL'] || 'text-embedding-004',
      baseUrl: baseUrl || 'https://generativelanguage.googleapis.com/v1beta',
    };
  }

  return null;
}

export async function generateEmbeddingVector(job: EmbeddingJobPayload): Promise<{
  embedding: number[];
  model: string;
  tokenCount: number;
  estimatedCostUsd: number;
}> {
  const cfg = resolveProviderConfig(job);
  if (!cfg) {
    throw new Error('Embedding provider API key not configured on worker');
  }

  const timeoutMs = Number(process.env['AI_EMBEDDING_TIMEOUT_MS'] || 6000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (cfg.provider === 'gemini') {
      const endpoint = `${cfg.baseUrl!.replace(/\/$/, '')}/models/${encodeURIComponent(cfg.model)}:embedContent`;
      const res = await fetch(endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': cfg.apiKey,
        },
        body: JSON.stringify({
          model: `models/${cfg.model}`,
          content: { parts: [{ text: job.documentText }] },
          outputDimensionality: job.dimensions,
        }),
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`Gemini embedding HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      const data = JSON.parse(text) as { embedding?: { values?: number[] } };
      const vector = data.embedding?.values;
      if (!Array.isArray(vector) || vector.length === 0) {
        throw new Error('Gemini embedding response missing vector values');
      }
      const tokens = Math.ceil(job.documentText.length / 4);
      return {
        embedding: vector,
        model: cfg.model,
        tokenCount: tokens,
        estimatedCostUsd: Number(((tokens * 0.02) / 1_000_000).toFixed(6)),
      };
    }

    const endpoint = `${cfg.baseUrl!.replace(/\/$/, '')}/embeddings`;
    const body: Record<string, unknown> = {
      model: cfg.model,
      input: job.documentText,
    };
    if (cfg.model.startsWith('text-embedding-3')) {
      body['dimensions'] = job.dimensions;
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.apiKey}`,
      },
      body: JSON.stringify(body),
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Embedding HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    const data = JSON.parse(text) as {
      data?: { embedding?: number[] }[];
      usage?: { prompt_tokens?: number; total_tokens?: number };
    };
    const vector = data.data?.[0]?.embedding;
    if (!Array.isArray(vector) || vector.length === 0) {
      throw new Error('Embedding API response missing vector');
    }
    const tokens = Number(data.usage?.prompt_tokens ?? data.usage?.total_tokens ?? 0);
    const rate = cfg.model.includes('large') ? 0.13 : 0.02;
    return {
      embedding: vector,
      model: cfg.model,
      tokenCount: tokens,
      estimatedCostUsd: Number(((tokens * rate) / 1_000_000).toFixed(6)),
    };
  } finally {
    clearTimeout(timer);
  }
}
