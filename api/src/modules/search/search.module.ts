import { Module } from '@nestjs/common';
import { AdminSearchController, SearchController } from './search.controller';
import { SearchService } from './search.service';
import { ProductsModule } from '../products/products.module';
import { AiProviderRegistry } from './ai/ai-provider.registry';
import { CatalogGroundingService } from './ai/catalog-grounding.service';
import { AiQueryParserService } from './ai/ai-query-parser.service';
import { SearchIntentRouter } from './ai/search-intent-router.service';
import { ProductEmbeddingService } from './semantic/product-embedding.service';
import { VectorSearchService } from './semantic/vector-search.service';
import { HybridSearchService } from './hybrid/hybrid-search.service';
import { SearchAnalyticsService } from './analytics/search-analytics.service';

@Module({
  imports: [ProductsModule],
  controllers: [SearchController, AdminSearchController],
  providers: [
    SearchService,
    AiProviderRegistry,
    CatalogGroundingService,
    AiQueryParserService,
    SearchIntentRouter,
    ProductEmbeddingService,
    VectorSearchService,
    HybridSearchService,
    SearchAnalyticsService,
  ],
  exports: [
    SearchService,
    AiProviderRegistry,
    CatalogGroundingService,
    ProductEmbeddingService,
    VectorSearchService,
    HybridSearchService,
    SearchAnalyticsService,
  ],
})
export class SearchModule {}
