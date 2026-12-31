# AV Atelier AI-Powered Search Architecture & Operations Guide

## 1. Architecture Overview

The AV Atelier search pipeline routes customer queries intelligently while preserving PostgreSQL as the source of truth for eligibility, pricing, variants, and real-time inventory:

```text
Customer Query
  ├── Keystroke Autocomplete ──▶ GET /v1/search/suggestions (Postgres FTS + pg_trgm + Redis, 0 LLM calls)
  └── Query Submit / Voice   ──▶ GET|POST /v1/search/ai
                                   ├── SearchIntentRouter (deterministic <1ms)
                                   │     ├── Simple Keywords ("Kurti", "Hoodie") ──▶ Traditional Search
                                   │     └── NL / Price / Size / Occasion       ──▶ AiQueryParserService
                                   │           ├── Redis Intent Cache (1h TTL)
                                   │           ├── Provider-Independent LLM (OpenAI / Gemini / Anthropic / Compatible)
                                   │           ├── Zod Schema + CatalogGroundingService (live DB taxonomy)
                                   │           └── HybridSearchService
                                   │                 ├── Hard Constraints SQL FIRST (price, size, color, stock, status)
                                   │                 ├── Query Embedding (Redis 6h cache) + pgvector HNSW Cosine
                                   │                 ├── Postgres FTS + pg_trgm
                                   │                 ├── Reciprocal Rank Fusion (k=60, deduplicated)
                                   │                 └── Zero-Result Recovery (relaxes soft/inferred traits first)
                                   └── SearchAnalyticsService (non-blocking latency, cache & USD cost telemetry)
```

---

## 2. External AI Provider Configuration

All AI keys live exclusively on the backend (`Backend/api/.env` and Docker worker `env_file: api/.env`) and are **never exposed to the frontend**.

| Variable | Default | Description |
| :--- | :--- | :--- |
| `AI_SEARCH_ENABLED` | `true` | Master toggle for AI query understanding & embeddings |
| `AI_LLM_PROVIDER` | `auto` | `auto \| openai \| gemini \| anthropic \| openai-compatible \| disabled` |
| `AI_LLM_MODEL` | provider default | e.g. `gpt-4o-mini`, `gemini-2.5-flash`, `claude-3-5-haiku-latest` |
| `AI_LLM_BASE_URL` | `""` | Custom OpenAI-compatible base URL (OpenRouter, vLLM, Ollama, Azure) |
| `AI_LLM_API_KEY` | `""` | Generic LLM key (or set `OPENAI_API_KEY`, `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`) |
| `AI_EMBEDDING_PROVIDER` | `auto` | `auto \| openai \| gemini \| openai-compatible \| disabled` |
| `AI_EMBEDDING_MODEL` | provider default | e.g. `text-embedding-3-small`, `text-embedding-004` |
| `AI_EMBEDDING_BASE_URL` | `""` | Custom OpenAI-compatible embeddings endpoint |
| `AI_EMBEDDING_API_KEY` | falls back to LLM key | Embedding API credential |
| `AI_EMBEDDING_DIMENSIONS` | `768` | Vector dimensionality (matches pgvector `vector(768)` HNSW index) |
| `AI_LLM_TIMEOUT_MS` | `3500` | Strict LLM timeout before falling back to traditional search |
| `AI_EMBEDDING_TIMEOUT_MS` | `4000` | Strict embedding timeout before continuing with keyword search |
| `WORKER_EMBEDDING_CONCURRENCY` | `3` | BullMQ worker concurrency for background embedding generation |

> **Graceful Degradation:** When no AI keys are configured or an external AI provider times out, `GET /v1/search/ai` automatically degrades to traditional PostgreSQL search (`fallbackUsed: true`) without errors.

---

## 3. PostgreSQL `pgvector` & BullMQ Synchronization

- **Docker Compose**: `Backend/docker-compose.yml` and `Backend/docker-compose.prod.yml` use `pgvector/pgvector:pg16` with `CREATE EXTENSION IF NOT EXISTS vector;` in `Backend/scripts/init-db.sql`.
- **Migration**: `20261228010000_ai_search_pgvector_analytics` adds `product_embeddings` and `search_analytics_logs` non-destructively, and attaches `embedding vector(768)` + an HNSW cosine index (`m=16, ef_construction=64`) whenever `vector` extension is available on PostgreSQL.
- **Sync Lifecycle**:
  1. Product, variant, review, category, or inventory mutations increment `search:catalog:version` in Redis and publish `PRODUCT_EMBEDDING_SYNC` / `PRODUCT_EMBEDDING_DELETE` events to `outbox_events`.
  2. `OutboxService` deduplicates consecutive events per product and dispatches jobs to BullMQ `product-embedding-queue` (`jobId` deduplicated by product + model + `sha256` `contentHash`).
  3. `Backend/worker` generates embeddings with rate-limiting (`20 req/sec`) and exponential-backoff retries, publishing results to `product-embedding-results`, which `ProductEmbeddingService` commits into PostgreSQL.
  4. Unchanged products (`contentHash + model + dimensions` match `READY`) are skipped automatically.

---

## 4. Admin Monitoring & Operations

Protected by JWT + RBAC (`SUPER_ADMIN`, `PRODUCT_MANAGER`, `MARKETING_MANAGER`):

- `GET /v1/admin/search/analytics?days=7` — Search volume, route breakdown, cache hit ratio, traditional & AI P50/P95 latency, token usage, estimated USD cost, and top zero-result queries.
- `GET /v1/admin/search/embeddings/status` — `pgvector` active status, BullMQ connectivity, and `READY` / `PENDING` / `FAILED` / `STALE` counts.
- `POST /v1/admin/search/embeddings/reindex` — Cleans up archived/deleted stale rows and queues missing/outdated product embeddings (`{ "force": false, "limit": 500 }`).

---

## 5. Benchmarking & Verification

```bash
# Backend unit tests
cd Backend && pnpm test

# Backend integration / e2e tests
cd Backend && pnpm test:e2e

# Frontend search routing unit tests & build/typecheck
cd Frontend && pnpm type-check && node --experimental-strip-types --test e2e/search-intent.test.mjs

# Live concurrency & latency benchmark
cd Backend && node scripts/benchmark-search.mjs
```
