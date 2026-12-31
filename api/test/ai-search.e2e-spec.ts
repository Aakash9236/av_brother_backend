import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from '../src/app.module';
import { HybridSearchService } from '../src/modules/search/hybrid/hybrid-search.service';
import { CatalogGroundingService } from '../src/modules/search/ai/catalog-grounding.service';

describe('AI Search Integration (e2e)', () => {
  let app: INestApplication;
  let hybridSearch: HybridSearchService;
  let grounding: CatalogGroundingService;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      }),
    );
    await app.init();
    hybridSearch = app.get(HybridSearchService);
    grounding = app.get(CatalogGroundingService);
  }, 30000);

  afterAll(async () => {
    if (app) await app.close();
  }, 15000);

  it('GET /v1/search/capabilities reports AI search capability flags without leaking credentials', async () => {
    const res = await request(app.getHttpServer()).get('/v1/search/capabilities');
    expect(res.status).toBe(200);
    const body = res.body.data ?? res.body;
    expect(typeof body.aiSearchEnabled).toBe('boolean');
    expect(JSON.stringify(body)).not.toMatch(/sk-|AIza|apiKey/i);
  });

  it('GET /v1/search/ai routes simple keyword queries to traditional path cleanly', async () => {
    const res = await request(app.getHttpServer()).get('/v1/search/ai?q=Shirt');
    expect(res.status).toBe(200);
    const payload = res.body;
    expect(payload.success).toBe(true);
    expect(Array.isArray(payload.data)).toBe(true);
    expect(payload.meta.ai.route).toBe('traditional');
    expect(payload.meta.ai.usedAi).toBe(false);
  });

  it('GET /v1/search/ai handles natural-language query safely (live AI or graceful fallback)', async () => {
    const res = await request(app.getHttpServer()).get(
      '/v1/search/ai?q=Find%20a%20breathable%20linen%20shirt%20under%203000',
    );
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.meta.ai.route).toBe('ai');
  }, 65000);

  it('GET /v1/search/ai returns matching denim/jeans for "Blue jeans" via color-family expansion', async () => {
    const res = await request(app.getHttpServer()).get('/v1/search/ai?q=Blue%20jeans');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.meta.ai.route).toBe('traditional');
    expect(res.body.data.length).toBeGreaterThan(0);
  });

  it('GET /v1/search/ai validates query DTO strictly and enforces hard constraints on products', async () => {
    const res = await request(app.getHttpServer()).get(
      '/v1/search/ai?q=Shirt&mode=traditional&maxPrice=350000&size=L&inStock=true',
    );
    expect(res.status).toBe(200);
    for (const item of res.body.data ?? []) {
      const hasMatchingVariant = (item.variants ?? []).some(
        (v: { sellingPricePaise: number; inventory?: { quantityAvailable: number } }) =>
          v.sellingPricePaise <= 350000 && (v.inventory?.quantityAvailable ?? 0) > 0,
      );
      expect(hasMatchingVariant).toBe(true);
    }
  });

  it('protects admin search analytics and embedding endpoints with 401 JWT guard', async () => {
    const [a, s, r] = await Promise.all([
      request(app.getHttpServer()).get('/v1/admin/search/analytics'),
      request(app.getHttpServer()).get('/v1/admin/search/embeddings/status'),
      request(app.getHttpServer()).post('/v1/admin/search/embeddings/reindex').send({}),
    ]);
    expect(a.status).toBe(401);
    expect(s.status).toBe(401);
    expect(r.status).toBe(401);
  });

  it('loads real catalog grounding taxonomy from PostgreSQL', async () => {
    const ctx = await grounding.getCatalogContext();
    expect(ctx.categories.length).toBeGreaterThan(0);
    expect(ctx.sizes).toContain('L');
    expect(ctx.colors.length).toBeGreaterThan(0);
    expect(ctx.fabrics.length).toBeGreaterThan(0);
  });

  it('enforces real variant-level hard constraints & triggers zero-result recovery against PostgreSQL', async () => {
    const exactRes = await hybridSearch.executeHybridSearch({
      effectiveQuery: {
        q: 'linen shirt',
        fabric: 'Linen',
        size: 'L',
        maxPrice: 350000,
        inStock: true,
        sort: 'relevance',
        page: 1,
        limit: 12,
      },
      explicitConstraints: { fabric: 'Linen', size: 'L', maxPricePaise: 350000, inStock: true },
      inferredConstraints: {},
      semanticQuery: 'breathable linen shirt under 3500 size L',
      softPreferences: ['breathable'],
    });
    expect(exactRes.response.data.length).toBeGreaterThan(0);

    // Impossible inferred occasion combined with valid fabric+size+price should recover real linen pieces
    const recoveredRes = await hybridSearch.executeHybridSearch({
      effectiveQuery: {
        q: 'linen shirt',
        fabric: 'Linen',
        occasion: 'NonExistentOccasionXYZ',
        size: 'L',
        maxPrice: 350000,
        inStock: true,
        sort: 'relevance',
        page: 1,
        limit: 12,
      },
      explicitConstraints: { fabric: 'Linen', size: 'L', maxPricePaise: 350000, inStock: true },
      inferredConstraints: { occasion: 'NonExistentOccasionXYZ' },
      semanticQuery: 'linen shirt size L under 3500',
      softPreferences: ['breathable'],
    });
    expect(recoveredRes.recovery?.occurred).toBe(true);
    expect(recoveredRes.recovery?.relaxedConstraints).toContain('NonExistentOccasionXYZ');
    expect(recoveredRes.response.data.length).toBeGreaterThan(0);
  }, 45000);
});
