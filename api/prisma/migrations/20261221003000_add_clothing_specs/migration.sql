-- AlterTable
ALTER TABLE "products" ADD COLUMN "country_of_origin" VARCHAR(100) NOT NULL DEFAULT 'India',
ADD COLUMN "fabric" VARCHAR(120),
ADD COLUMN "fit" VARCHAR(80),
ADD COLUMN "neck_type" VARCHAR(80),
ADD COLUMN "net_quantity" VARCHAR(50) NOT NULL DEFAULT '1 N',
ADD COLUMN "occasion" VARCHAR(100),
ADD COLUMN "pattern" VARCHAR(100),
ADD COLUMN "sleeve_length" VARCHAR(80),
ADD COLUMN "wash_care" VARCHAR(255);

-- CreateIndex
CREATE INDEX "products_fabric_idx" ON "products"("fabric");

-- CreateIndex
CREATE INDEX "products_fit_idx" ON "products"("fit");

-- CreateIndex
CREATE INDEX "products_pattern_idx" ON "products"("pattern");

-- CreateIndex
CREATE INDEX "products_occasion_idx" ON "products"("occasion");
