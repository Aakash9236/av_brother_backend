-- Safe, additive migration for AI Semantic Search (pgvector) and Search Telemetry.
-- Never drops or alters existing catalog data.

DO $$
BEGIN
  CREATE TYPE "EmbeddingStatus" AS ENUM ('PENDING', 'READY', 'FAILED', 'STALE');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END
$$;

-- Enable pgvector extension when available on host PostgreSQL (e.g. pgvector/pgvector:pg16)
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS vector;
EXCEPTION
  WHEN insufficient_privilege OR undefined_file OR feature_not_supported THEN NULL;
END
$$;

CREATE TABLE IF NOT EXISTS "product_embeddings" (
  "product_id" UUID NOT NULL,
  "model" VARCHAR(120) NOT NULL,
  "dimensions" INTEGER NOT NULL DEFAULT 768,
  "content_hash" VARCHAR(64) NOT NULL,
  "document_text" TEXT NOT NULL,
  "embedding_array" DOUBLE PRECISION[] NOT NULL DEFAULT ARRAY[]::DOUBLE PRECISION[],
  "status" "EmbeddingStatus" NOT NULL DEFAULT 'PENDING',
  "error_message" VARCHAR(500),
  "attempt_count" INTEGER NOT NULL DEFAULT 0,
  "last_synced_at" TIMESTAMP(3),
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "product_embeddings_pkey" PRIMARY KEY ("product_id"),
  CONSTRAINT "product_embeddings_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "product_embeddings_status_updated_at_idx" ON "product_embeddings"("status", "updated_at");
CREATE INDEX IF NOT EXISTS "product_embeddings_model_dimensions_idx" ON "product_embeddings"("model", "dimensions");

-- Attach native pgvector column and HNSW cosine index if vector extension is installed
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'vector') THEN
    EXECUTE 'ALTER TABLE "product_embeddings" ADD COLUMN IF NOT EXISTS "embedding" vector(768)';
    EXECUTE 'CREATE INDEX IF NOT EXISTS "product_embeddings_embedding_hnsw_idx" ON "product_embeddings" USING hnsw ("embedding" vector_cosine_ops) WITH (m = 16, ef_construction = 64)';
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS "search_analytics_logs" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "query" VARCHAR(300) NOT NULL,
  "normalized_query" VARCHAR(300) NOT NULL,
  "route" VARCHAR(24) NOT NULL,
  "used_ai" BOOLEAN NOT NULL DEFAULT false,
  "used_semantic" BOOLEAN NOT NULL DEFAULT false,
  "fallback_used" BOOLEAN NOT NULL DEFAULT false,
  "fallback_reason" VARCHAR(180),
  "cache_hit" VARCHAR(24) NOT NULL DEFAULT 'none',
  "result_count" INTEGER NOT NULL DEFAULT 0,
  "zero_result_recovery" BOOLEAN NOT NULL DEFAULT false,
  "total_latency_ms" INTEGER NOT NULL DEFAULT 0,
  "ai_parse_latency_ms" INTEGER NOT NULL DEFAULT 0,
  "embedding_latency_ms" INTEGER NOT NULL DEFAULT 0,
  "hybrid_sql_latency_ms" INTEGER NOT NULL DEFAULT 0,
  "llm_input_tokens" INTEGER NOT NULL DEFAULT 0,
  "llm_output_tokens" INTEGER NOT NULL DEFAULT 0,
  "embedding_tokens" INTEGER NOT NULL DEFAULT 0,
  "estimated_cost_usd" DOUBLE PRECISION NOT NULL DEFAULT 0,
  "provider" VARCHAR(40),
  "model" VARCHAR(120),
  "applied_filters" JSONB,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "search_analytics_logs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "search_analytics_logs_created_at_idx" ON "search_analytics_logs"("created_at" DESC);
CREATE INDEX IF NOT EXISTS "search_analytics_logs_route_created_at_idx" ON "search_analytics_logs"("route", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "search_analytics_logs_result_count_created_at_idx" ON "search_analytics_logs"("result_count", "created_at" DESC);
