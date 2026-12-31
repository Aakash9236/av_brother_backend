import { SearchIntentRouter } from './search-intent-router.service';

describe('SearchIntentRouter', () => {
  let router: SearchIntentRouter;

  beforeEach(() => {
    router = new SearchIntentRouter();
  });

  it.each(['Kurti', 'Cotton', 'Blue jeans', 'Hoodie', 'Linen shirt'])(
    'routes simple keyword query "%s" to traditional search without invoking LLM',
    (query) => {
      const decision = router.routeQuery(query);
      expect(decision.route).toBe('traditional');
    },
  );

  it.each([
    'Find a breathable linen shirt for a summer wedding under ₹3,000 in size L.',
    'Comfortable outfit for airport travel',
    'Linen shirt for a summer wedding',
    'Premium casual outfit for office',
    'Black oversized hoodie under ₹2,000',
    'Festive evening wear',
    'Looking for slim chinos below 4k',
  ])('routes natural-language query "%s" to AI search', (query) => {
    const decision = router.routeQuery(query);
    expect(decision.route).toBe('ai');
    expect(decision.reasons.length).toBeGreaterThan(0);
  });

  it('routes multi-word voice search queries to AI search', () => {
    const decision = router.routeQuery('black linen shirt', { source: 'voice' });
    expect(decision.route).toBe('ai');
    expect(decision.reasons).toContain('voice_search_phrase');
  });

  it('respects explicit traditional or ai mode overrides', () => {
    expect(router.routeQuery('Black hoodie under 2000', { mode: 'traditional' }).route).toBe('traditional');
    expect(router.routeQuery('Kurti', { mode: 'ai' }).route).toBe('ai');
  });

  it('routes natural-language sort intents like "cheapest cotton tees" and "top rated hoodies" to AI search', () => {
    const cheap = router.routeQuery('cheapest cotton tees');
    const rated = router.routeQuery('top rated hoodies');
    expect(cheap.route).toBe('ai');
    expect(cheap.reasons).toContain('sort_expression');
    expect(rated.route).toBe('ai');
    expect(rated.reasons).toContain('sort_expression');
  });
});

