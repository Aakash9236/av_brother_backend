import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  AiEmbeddingClient,
  AiLlmClient,
  CatalogContextSnapshot,
  EmbeddingBatchResult,
  LlmParseResult,
  RawAiParsePayloadSchema,
} from './ai-provider.types';
import { buildSearchParserMessages, sanitizeSearchQuery } from './prompt-guard.util';

// Approximate per-1M token pricing (USD) for telemetry & cost budgeting
const MODEL_COST_PER_1M: Record<string, { input: number; output: number }> = {
  'gpt-4o-mini': { input: 0.15, output: 0.6 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6 },
  'gpt-4.1-nano': { input: 0.1, output: 0.4 },
  'gemini-2.5-flash': { input: 0.15, output: 0.6 },
  'gemini-2.0-flash': { input: 0.1, output: 0.4 },
  'claude-3-5-haiku-latest': { input: 0.8, output: 4.0 },
  'text-embedding-3-small': { input: 0.02, output: 0 },
  'text-embedding-3-large': { input: 0.13, output: 0 },
  'text-embedding-004': { input: 0.02, output: 0 },
  'gemini-embedding-001': { input: 0.02, output: 0 },
};

export function estimateCostUsd(model: string, inputTokens: number, outputTokens: number): number {
  const pricing = MODEL_COST_PER_1M[model] ?? { input: 0.2, output: 0.6 };
  const cost = (inputTokens * pricing.input + outputTokens * pricing.output) / 1_000_000;
  return Number(cost.toFixed(6));
}

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  const jsonText =
    firstBrace >= 0 && lastBrace > firstBrace
      ? candidate.slice(firstBrace, lastBrace + 1)
      : candidate;
  return JSON.parse(jsonText);
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  maxRetries = 1,
): Promise<Record<string, unknown>> {
  let attempt = 0;
  const startedAt = Date.now();

  while (true) {
    const remaining = Math.max(400, timeoutMs - (Date.now() - startedAt));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remaining);

    try {
      const res = await fetch(url, { ...init, signal: controller.signal });
      clearTimeout(timer);

      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries && Date.now() - startedAt < timeoutMs * 0.7) {
        attempt++;
        await new Promise((r) => setTimeout(r, 150 * attempt));
        continue;
      }

      const text = await res.text();
      if (!res.ok) {
        throw new Error(`AI provider HTTP ${res.status}: ${text.slice(0, 220)}`);
      }
      return JSON.parse(text) as Record<string, unknown>;
    } catch (err) {
      clearTimeout(timer);
      if (attempt < maxRetries && Date.now() - startedAt < timeoutMs * 0.65) {
        attempt++;
        continue;
      }
      throw err;
    }
  }
}

export class OpenAiCompatibleLlmClient implements AiLlmClient {
  readonly providerName: string;
  readonly modelName: string;

  constructor(
    private readonly apiKey: string,
    modelName: string,
    private readonly baseUrl = 'https://api.openai.com/v1',
    providerName = 'openai',
  ) {
    this.modelName = modelName;
    this.providerName = providerName;
  }

  async parseSearchIntent(input: {
    query: string;
    catalogContext: CatalogContextSnapshot;
    timeoutMs: number;
  }): Promise<LlmParseResult> {
    const sanitized = sanitizeSearchQuery(input.query);
    const { system, user } = buildSearchParserMessages(sanitized, input.catalogContext);
    const endpoint = `${this.baseUrl.replace(/\/$/, '')}/chat/completions`;

    const data = await fetchJsonWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.modelName,
          temperature: 0,
          max_tokens: 180,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        }),
      },
      input.timeoutMs,
    );

    const choices = data['choices'] as { message?: { content?: string } }[] | undefined;
    const rawContent = choices?.[0]?.message?.content;
    if (!rawContent) throw new Error('OpenAI-compatible LLM returned empty content');

    const parsedJson = extractJsonObject(rawContent);
    const payload = RawAiParsePayloadSchema.parse(parsedJson);
    const usageRaw = data['usage'] as { prompt_tokens?: number; completion_tokens?: number } | undefined;
    const inputTokens = Number(usageRaw?.prompt_tokens ?? 0);
    const outputTokens = Number(usageRaw?.completion_tokens ?? 0);

    return {
      payload,
      usage: {
        provider: this.providerName,
        model: this.modelName,
        inputTokens,
        outputTokens,
        estimatedCostUsd: estimateCostUsd(this.modelName, inputTokens, outputTokens),
      },
    };
  }
}

export class GeminiLlmClient implements AiLlmClient {
  readonly providerName = 'gemini';

  constructor(
    private readonly apiKey: string,
    readonly modelName = 'gemini-2.5-flash',
    private readonly baseUrl = 'https://generativelanguage.googleapis.com/v1beta',
  ) {}

  async parseSearchIntent(input: {
    query: string;
    catalogContext: CatalogContextSnapshot;
    timeoutMs: number;
  }): Promise<LlmParseResult> {
    const sanitized = sanitizeSearchQuery(input.query);
    const { system, user } = buildSearchParserMessages(sanitized, input.catalogContext);
    const endpoint = `${this.baseUrl.replace(/\/$/, '')}/models/${encodeURIComponent(this.modelName)}:generateContent`;

    const data = await fetchJsonWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: user }] }],
          generationConfig: {
            temperature: 0,
            responseMimeType: 'application/json',
          },
        }),
      },
      input.timeoutMs,
    );

    const candidates = data['candidates'] as
      | { content?: { parts?: { text?: string }[] } }[]
      | undefined;
    const rawContent = candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawContent) throw new Error('Gemini LLM returned empty content');

    const payload = RawAiParsePayloadSchema.parse(extractJsonObject(rawContent));
    const usageRaw = data['usageMetadata'] as
      | { promptTokenCount?: number; candidatesTokenCount?: number }
      | undefined;
    const inputTokens = Number(usageRaw?.promptTokenCount ?? 0);
    const outputTokens = Number(usageRaw?.candidatesTokenCount ?? 0);

    return {
      payload,
      usage: {
        provider: this.providerName,
        model: this.modelName,
        inputTokens,
        outputTokens,
        estimatedCostUsd: estimateCostUsd(this.modelName, inputTokens, outputTokens),
      },
    };
  }
}

export class AnthropicLlmClient implements AiLlmClient {
  readonly providerName = 'anthropic';

  constructor(
    private readonly apiKey: string,
    readonly modelName = 'claude-3-5-haiku-latest',
    private readonly baseUrl = 'https://api.anthropic.com/v1',
  ) {}

  async parseSearchIntent(input: {
    query: string;
    catalogContext: CatalogContextSnapshot;
    timeoutMs: number;
  }): Promise<LlmParseResult> {
    const sanitized = sanitizeSearchQuery(input.query);
    const { system, user } = buildSearchParserMessages(sanitized, input.catalogContext);
    const endpoint = `${this.baseUrl.replace(/\/$/, '')}/messages`;

    const data = await fetchJsonWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': this.apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: this.modelName,
          max_tokens: 700,
          temperature: 0,
          system,
          messages: [{ role: 'user', content: user }],
        }),
      },
      input.timeoutMs,
    );

    const content = data['content'] as { type?: string; text?: string }[] | undefined;
    const rawContent = content?.find((c) => c.type === 'text')?.text;
    if (!rawContent) throw new Error('Anthropic LLM returned empty content');

    const payload = RawAiParsePayloadSchema.parse(extractJsonObject(rawContent));
    const usageRaw = data['usage'] as { input_tokens?: number; output_tokens?: number } | undefined;
    const inputTokens = Number(usageRaw?.input_tokens ?? 0);
    const outputTokens = Number(usageRaw?.output_tokens ?? 0);

    return {
      payload,
      usage: {
        provider: this.providerName,
        model: this.modelName,
        inputTokens,
        outputTokens,
        estimatedCostUsd: estimateCostUsd(this.modelName, inputTokens, outputTokens),
      },
    };
  }
}

export class OpenAiCompatibleEmbeddingClient implements AiEmbeddingClient {
  readonly providerName: string;
  readonly modelName: string;
  readonly dimensions: number;

  constructor(
    private readonly apiKey: string,
    modelName: string,
    dimensions: number,
    private readonly baseUrl = 'https://api.openai.com/v1',
    providerName = 'openai',
  ) {
    this.modelName = modelName;
    this.dimensions = dimensions;
    this.providerName = providerName;
  }

  async embedTexts(input: {
    texts: string[];
    dimensions: number;
    timeoutMs: number;
  }): Promise<EmbeddingBatchResult> {
    if (input.texts.length === 0) {
      return {
        vectors: [],
        usage: {
          provider: this.providerName,
          model: this.modelName,
          inputTokens: 0,
          outputTokens: 0,
          estimatedCostUsd: 0,
        },
      };
    }

    const endpoint = `${this.baseUrl.replace(/\/$/, '')}/embeddings`;
    const body: Record<string, unknown> = {
      model: this.modelName,
      input: input.texts,
    };
    if (this.modelName.startsWith('text-embedding-3')) {
      body['dimensions'] = input.dimensions;
    }

    const data = await fetchJsonWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
      },
      input.timeoutMs,
    );

    const rows = (data['data'] as { index: number; embedding: number[] }[] | undefined) ?? [];
    const sorted = [...rows].sort((a, b) => a.index - b.index);
    if (sorted.length !== input.texts.length) {
      throw new Error(`Embedding count mismatch: expected ${input.texts.length}, got ${sorted.length}`);
    }

    const usageRaw = data['usage'] as { prompt_tokens?: number; total_tokens?: number } | undefined;
    const inputTokens = Number(usageRaw?.prompt_tokens ?? usageRaw?.total_tokens ?? 0);

    return {
      vectors: sorted.map((r) => r.embedding),
      usage: {
        provider: this.providerName,
        model: this.modelName,
        inputTokens,
        outputTokens: 0,
        estimatedCostUsd: estimateCostUsd(this.modelName, inputTokens, 0),
      },
    };
  }
}

export class GeminiEmbeddingClient implements AiEmbeddingClient {
  readonly providerName = 'gemini';

  constructor(
    private readonly apiKey: string,
    readonly modelName = 'text-embedding-004',
    readonly dimensions = 768,
    private readonly baseUrl = 'https://generativelanguage.googleapis.com/v1beta',
  ) {}

  async embedTexts(input: {
    texts: string[];
    dimensions: number;
    timeoutMs: number;
  }): Promise<EmbeddingBatchResult> {
    if (input.texts.length === 0) {
      return {
        vectors: [],
        usage: {
          provider: this.providerName,
          model: this.modelName,
          inputTokens: 0,
          outputTokens: 0,
          estimatedCostUsd: 0,
        },
      };
    }

    const modelPath = `models/${this.modelName}`;
    const endpoint = `${this.baseUrl.replace(/\/$/, '')}/${modelPath}:batchEmbedContents`;
    const data = await fetchJsonWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.apiKey,
        },
        body: JSON.stringify({
          requests: input.texts.map((text) => ({
            model: modelPath,
            content: { parts: [{ text }] },
            outputDimensionality: input.dimensions,
          })),
        }),
      },
      input.timeoutMs,
    );

    const embeddings = (data['embeddings'] as { values?: number[] }[] | undefined) ?? [];
    if (embeddings.length !== input.texts.length) {
      throw new Error(`Gemini embedding count mismatch: expected ${input.texts.length}, got ${embeddings.length}`);
    }

    const approxTokens = input.texts.reduce((acc, t) => acc + Math.ceil(t.length / 4), 0);
    return {
      vectors: embeddings.map((e) => e.values ?? []),
      usage: {
        provider: this.providerName,
        model: this.modelName,
        inputTokens: approxTokens,
        outputTokens: 0,
        estimatedCostUsd: estimateCostUsd(this.modelName, approxTokens, 0),
      },
    };
  }
}

@Injectable()
export class AiProviderRegistry {
  private readonly logger = new Logger(AiProviderRegistry.name);

  constructor(private readonly config: ConfigService) {}

  isEnabled(): boolean {
    return this.config.get<boolean>('app.aiSearch.enabled', true);
  }

  getLlmClient(): AiLlmClient | null {
    if (!this.isEnabled()) return null;

    const configuredProvider = this.config.get<string>('app.aiSearch.llmProvider', 'auto');
    if (configuredProvider === 'disabled') return null;

    const openaiKey = this.config.get<string>('app.aiSearch.openaiApiKey', '');
    const geminiKey = this.config.get<string>('app.aiSearch.geminiApiKey', '');
    const anthropicKey = this.config.get<string>('app.aiSearch.anthropicApiKey', '');
    const genericKey = this.config.get<string>('app.aiSearch.llmApiKey', '');
    const baseUrl = this.config.get<string>('app.aiSearch.llmBaseUrl', '');
    const configuredModel = this.config.get<string>('app.aiSearch.llmModel', '');

    let provider = configuredProvider;
    if (provider === 'auto') {
      if (baseUrl && genericKey) provider = 'openai-compatible';
      else if (openaiKey || genericKey.startsWith('sk-')) provider = 'openai';
      else if (geminiKey) provider = 'gemini';
      else if (anthropicKey) provider = 'anthropic';
      else return null;
    }

    if (provider === 'openai' || provider === 'openai-compatible') {
      const key = openaiKey || genericKey;
      if (!key) return null;
      return new OpenAiCompatibleLlmClient(
        key,
        configuredModel || 'gpt-4o-mini',
        baseUrl || 'https://api.openai.com/v1',
        provider,
      );
    }

    if (provider === 'gemini') {
      const key = geminiKey || genericKey;
      if (!key) return null;
      return new GeminiLlmClient(
        key,
        configuredModel || 'gemini-2.5-flash',
        baseUrl || undefined,
      );
    }

    if (provider === 'anthropic') {
      const key = anthropicKey || genericKey;
      if (!key) return null;
      return new AnthropicLlmClient(
        key,
        configuredModel || 'claude-3-5-haiku-latest',
        baseUrl || undefined,
      );
    }

    this.logger.warn(`Unknown AI_LLM_PROVIDER="${provider}" — AI LLM disabled`);
    return null;
  }

  getEmbeddingClient(): AiEmbeddingClient | null {
    if (!this.isEnabled()) return null;

    const configuredProvider = this.config.get<string>('app.aiSearch.embeddingProvider', 'auto');
    if (configuredProvider === 'disabled') return null;

    const openaiKey = this.config.get<string>('app.aiSearch.openaiApiKey', '');
    const geminiKey = this.config.get<string>('app.aiSearch.geminiApiKey', '');
    const genericKey = this.config.get<string>('app.aiSearch.embeddingApiKey', '');
    const baseUrl = this.config.get<string>('app.aiSearch.embeddingBaseUrl', '');
    const configuredModel = this.config.get<string>('app.aiSearch.embeddingModel', '');
    const dimensions = this.config.get<number>('app.aiSearch.embeddingDimensions', 768);

    let provider = configuredProvider;
    if (provider === 'auto') {
      if (baseUrl && genericKey) provider = 'openai-compatible';
      else if (openaiKey || genericKey.startsWith('sk-')) provider = 'openai';
      else if (geminiKey) provider = 'gemini';
      else return null;
    }

    if (provider === 'openai' || provider === 'openai-compatible') {
      const key = openaiKey || genericKey;
      if (!key) return null;
      return new OpenAiCompatibleEmbeddingClient(
        key,
        configuredModel || 'text-embedding-3-small',
        dimensions,
        baseUrl || 'https://api.openai.com/v1',
        provider,
      );
    }

    if (provider === 'gemini') {
      const key = geminiKey || genericKey;
      if (!key) return null;
      return new GeminiEmbeddingClient(
        key,
        configuredModel || 'text-embedding-004',
        dimensions,
        baseUrl || undefined,
      );
    }

    this.logger.warn(`Unknown AI_EMBEDDING_PROVIDER="${provider}" — embeddings disabled`);
    return null;
  }

  getCapabilities() {
    const llm = this.getLlmClient();
    const emb = this.getEmbeddingClient();
    return {
      enabled: this.isEnabled(),
      llmConfigured: Boolean(llm),
      llmProvider: llm?.providerName ?? null,
      llmModel: llm?.modelName ?? null,
      embeddingConfigured: Boolean(emb),
      embeddingProvider: emb?.providerName ?? null,
      embeddingModel: emb?.modelName ?? null,
      embeddingDimensions: emb?.dimensions ?? this.config.get<number>('app.aiSearch.embeddingDimensions', 768),
      llmTimeoutMs: this.config.get<number>('app.aiSearch.llmTimeoutMs', 3500),
      embeddingTimeoutMs: this.config.get<number>('app.aiSearch.embeddingTimeoutMs', 4000),
    };
  }
}

