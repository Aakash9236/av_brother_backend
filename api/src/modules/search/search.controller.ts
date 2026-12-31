import { Body, Controller, Get, Header, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { SearchService } from './search.service';
import { ProductQueryDto } from '../products/dto/product.dto';
import { AiSearchQueryDto } from './dto/ai-search.dto';
import { Public } from '../../core/decorators/public.decorator';
import { JwtAuthGuard } from '../../core/guards/jwt-auth.guard';
import { RolesGuard } from '../../core/guards/roles.guard';
import { Roles } from '../../core/decorators/roles.decorator';
import { ProductEmbeddingService } from './semantic/product-embedding.service';
import { SearchAnalyticsService } from './analytics/search-analytics.service';

@ApiTags('Search')
@Controller('search')
export class SearchController {
  constructor(private search: SearchService) {}

  @Get()
  @Public()
  @Header('Cache-Control', 'public, max-age=20, stale-while-revalidate=60')
  find(@Query() query: ProductQueryDto) {
    return this.search.search(query);
  }

  @Get('ai')
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60000 }, short: { limit: 5, ttl: 1000 } })
  @Header('Cache-Control', 'public, max-age=15, stale-while-revalidate=45')
  aiFindGet(@Query() query: AiSearchQueryDto) {
    return this.search.aiSearch(query);
  }

  @Post('ai')
  @Public()
  @Throttle({ default: { limit: 30, ttl: 60000 }, short: { limit: 5, ttl: 1000 } })
  aiFindPost(@Body() body: AiSearchQueryDto) {
    return this.search.aiSearch(body);
  }

  @Get('capabilities')
  @Public()
  @Header('Cache-Control', 'public, max-age=60, stale-while-revalidate=120')
  capabilities() {
    return this.search.getCapabilities();
  }

  @Get('suggestions')
  @Public()
  @Header('Cache-Control', 'public, max-age=30, stale-while-revalidate=120')
  suggestions(@Query('q') q: string) {
    return this.search.suggestions(q || '');
  }

  @Get('trending')
  @Public()
  @Header('Cache-Control', 'public, max-age=120, stale-while-revalidate=600')
  trending() {
    return this.search.trendingTerms();
  }
}

@ApiTags('Admin - Search & AI')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('SUPER_ADMIN', 'PRODUCT_MANAGER', 'MARKETING_MANAGER')
@Controller('admin/search')
export class AdminSearchController {
  constructor(
    private readonly embeddings: ProductEmbeddingService,
    private readonly analytics: SearchAnalyticsService,
  ) {}

  @Get('analytics')
  analyticsSummary(@Query('days') days = '7') {
    return this.analytics.getSummary(Number(days) || 7);
  }

  @Get('embeddings/status')
  embeddingsStatus() {
    return this.embeddings.getHealthSummary();
  }

  @Post('embeddings/reindex')
  reindexEmbeddings(@Body() body?: { force?: boolean; limit?: number }) {
    return this.embeddings.reindexCatalog({
      force: Boolean(body?.force),
      limit: body?.limit,
    });
  }
}
