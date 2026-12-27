-- Enable pg_trgm for typo-tolerant fast product search (gracefully skipped if restricted)
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
EXCEPTION
  WHEN insufficient_privilege OR undefined_file THEN NULL;
END
$$;

-- Denormalized indexed columns on products for O(log N) catalog sort/filter at scale
ALTER TABLE "products"
  ADD COLUMN IF NOT EXISTS "min_price_paise" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "max_discount_percent" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "avg_rating" DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "review_count" INTEGER NOT NULL DEFAULT 0;

-- Order risk scoring for COD & anti-fraud screening
ALTER TABLE "orders"
  ADD COLUMN IF NOT EXISTS "risk_score" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "risk_flags" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- Photo reviews & helpful vote count
ALTER TABLE "reviews"
  ADD COLUMN IF NOT EXISTS "media_urls" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN IF NOT EXISTS "helpful_count" INTEGER NOT NULL DEFAULT 0;

-- Review helpfulness votes table
CREATE TABLE IF NOT EXISTS "review_helpful_votes" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "review_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "review_helpful_votes_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "review_helpful_votes_review_id_fkey" FOREIGN KEY ("review_id") REFERENCES "reviews"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "review_helpful_votes_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "review_helpful_votes_review_id_user_id_key" ON "review_helpful_votes"("review_id", "user_id");
CREATE INDEX IF NOT EXISTS "review_helpful_votes_review_id_idx" ON "review_helpful_votes"("review_id");

-- Customer Q&A table
CREATE TABLE IF NOT EXISTS "product_questions" (
  "id" UUID NOT NULL DEFAULT gen_random_uuid(),
  "product_id" UUID NOT NULL,
  "user_id" UUID NOT NULL,
  "question" VARCHAR(500) NOT NULL,
  "answer" TEXT,
  "answered_by" VARCHAR(120),
  "is_published" BOOLEAN NOT NULL DEFAULT true,
  "helpful_count" INTEGER NOT NULL DEFAULT 0,
  "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "answered_at" TIMESTAMP(3),
  "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "product_questions_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "product_questions_product_id_fkey" FOREIGN KEY ("product_id") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "product_questions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "product_questions_product_id_is_published_created_at_idx" ON "product_questions"("product_id", "is_published", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "product_questions_user_id_idx" ON "product_questions"("user_id");

-- Composite indexes on products & orders
CREATE INDEX IF NOT EXISTS "products_status_deleted_at_min_price_paise_idx" ON "products"("status", "deleted_at", "min_price_paise");
CREATE INDEX IF NOT EXISTS "products_status_deleted_at_max_discount_percent_idx" ON "products"("status", "deleted_at", "max_discount_percent" DESC);
CREATE INDEX IF NOT EXISTS "products_status_deleted_at_avg_rating_idx" ON "products"("status", "deleted_at", "avg_rating" DESC);
CREATE INDEX IF NOT EXISTS "products_status_deleted_at_created_at_idx" ON "products"("status", "deleted_at", "created_at" DESC);
CREATE INDEX IF NOT EXISTS "orders_risk_score_idx" ON "orders"("risk_score");

-- Trigram GIN index on product title / fabric if pg_trgm is available
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS "products_title_trgm_idx" ON "products" USING GIN ("title" gin_trgm_ops)';
    EXECUTE 'CREATE INDEX IF NOT EXISTS "products_fabric_trgm_idx" ON "products" USING GIN (COALESCE("fabric", '''') gin_trgm_ops)';
  END IF;
END
$$;

-- Deterministic backfill of denormalized product pricing & rating stats
UPDATE "products" p
SET
  "min_price_paise" = COALESCE((
    SELECT MIN(pv."selling_price_paise")
    FROM "product_variants" pv
    WHERE pv."product_id" = p."id" AND pv."is_active" = true
  ), 0),
  "max_discount_percent" = COALESCE((
    SELECT MAX(
      CASE
        WHEN pv."mrp_paise" > pv."selling_price_paise" AND pv."mrp_paise" > 0
        THEN ROUND(((pv."mrp_paise" - pv."selling_price_paise")::numeric / pv."mrp_paise") * 100)::integer
        ELSE 0
      END
    )
    FROM "product_variants" pv
    WHERE pv."product_id" = p."id" AND pv."is_active" = true
  ), 0),
  "avg_rating" = COALESCE((
    SELECT ROUND(AVG(r."rating")::numeric, 2)::double precision
    FROM "reviews" r
    WHERE r."product_id" = p."id" AND r."status" = 'PUBLISHED'
  ), 0),
  "review_count" = COALESCE((
    SELECT COUNT(*)::integer
    FROM "reviews" r
    WHERE r."product_id" = p."id" AND r."status" = 'PUBLISHED'
  ), 0);
