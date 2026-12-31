import { Injectable } from '@nestjs/common';
import { ProductStatus } from '@prisma/client';
import { PrismaService } from '../../../core/database/prisma.service';
import { RedisService } from '../../../core/redis/redis.service';
import { CACHE_KEYS, CACHE_TTL } from '../../../shared/constants/cache-keys';
import {
  AiFilterChip,
  AiParsedSearchIntent,
  AiTokenUsage,
  CatalogContextSnapshot,
  GroundedSearchConstraints,
  RawAiFilters,
  RawAiParsePayload,
  SearchSortMode,
} from './ai-provider.types';

export const COLOR_FAMILY_SYNONYMS: Record<string, string[]> = {
  black: ['espresso black', 'black', 'charcoal'],
  white: ['ivory cream', 'warm ivory', 'white', 'ivory'],
  ivory: ['ivory cream', 'warm ivory'],
  cream: ['ivory cream', 'warm ivory'],
  blue: ['navy indigo', 'midnight navy', 'blue', 'indigo'],
  navy: ['navy indigo', 'midnight navy'],
  indigo: ['navy indigo', 'midnight navy'],
  beige: ['sand beige', 'sandstone beige', 'camel tan'],
  sand: ['sand beige', 'sandstone beige'],
  tan: ['camel tan', 'sandstone beige'],
  camel: ['camel tan'],
  brown: ['camel tan', 'espresso black'],
  green: ['olive sage', 'olive moss'],
  olive: ['olive sage', 'olive moss'],
  red: ['burgundy wine'],
  maroon: ['burgundy wine'],
  wine: ['burgundy wine'],
  burgundy: ['burgundy wine'],
  grey: ['charcoal slate'],
  gray: ['charcoal slate'],
  charcoal: ['charcoal slate'],
};

const OCCASION_SYNONYMS: { match: RegExp; targetKeywords: string[] }[] = [
  { match: /\b(wedding|reception|cocktail|black tie|gala|formal|ceremony|suit)\b/i, targetKeywords: ['formal', 'occasion'] },
  { match: /\b(festive|diwali|puja|ethnic|wedding guest|sangeet|mehendi|eid|traditional)\b/i, targetKeywords: ['festive', 'ethnic'] },
  { match: /\b(office|work|business|smart casual|meeting|interview|corporate)\b/i, targetKeywords: ['smart casual', 'office'] },
  { match: /\b(winter|lounge|cold|chilly|cozy)\b/i, targetKeywords: ['winter', 'lounge', 'casual'] },
  { match: /\b(casual|everyday|daily|weekend|brunch|vacation|beach|summer)\b/i, targetKeywords: ['casual'] },
];

const CATEGORY_SYNONYMS: { match: RegExp; slugs: string[] }[] = [
  { match: /\b(t-shirt|tshirt|t-shirts|tshirts|tee|tees|polo)\b/i, slugs: ['men-t-shirts'] },
  { match: /\b(hoodie|hoodies|sweatshirt|sweatshirts|pullover|fleece)\b/i, slugs: ['men-hoodies', 'women-winter'] },
  { match: /\b(jean|jeans|denim|trouser|trousers|chino|chinos|pant|pants)\b/i, slugs: ['men-jeans'] },
  { match: /\b(suit|suits|blazer|blazers|bandhgala|tuxedo)\b/i, slugs: ['men-suits'] },
  { match: /\b(kurti|kurtis|lahnga|lehenga|ethnic)\b/i, slugs: ['lahnga-and-kurti'] },
  { match: /\b(dress|dresses|blouse|blouses|co-ord|top|tops)\b/i, slugs: ['women-shirts', 'women'] },
  { match: /\b(shirt|shirts|overshirt)\b/i, slugs: ['men-shirts', 'women-shirts'] },
  { match: /\b(jacket|outerwear|winter|coat)\b/i, slugs: ['women-winter', 'men-hoodies'] },
  { match: /\b(kid|kids|junior|child|children)\b/i, slugs: ['kids-essentials', 'kids'] },
];

@Injectable()
export class CatalogGroundingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async getCatalogContext(): Promise<CatalogContextSnapshot> {
    return this.redis.cacheOrFetch(
      CACHE_KEYS.SEARCH_CATALOG_CONTEXT,
      async () => {
        const [categories, collections, attributes, products] = await Promise.all([
          this.prisma.category.findMany({
            where: { deletedAt: null, isVisible: true },
            select: {
              slug: true,
              name: true,
              parent: { select: { slug: true } },
            },
            orderBy: [{ level: 'asc' }, { sortOrder: 'asc' }],
          }),
          this.prisma.collection.findMany({
            where: { deletedAt: null, isVisible: true },
            select: { slug: true, name: true },
            orderBy: { sortOrder: 'asc' },
          }),
          this.prisma.attribute.findMany({
            where: { slug: { in: ['size', 'color'] } },
            include: { values: { orderBy: { sortOrder: 'asc' }, select: { value: true } } },
          }),
          this.prisma.product.findMany({
            where: { status: ProductStatus.ACTIVE, deletedAt: null },
            select: {
              fabric: true,
              fit: true,
              pattern: true,
              sleeveLength: true,
              occasion: true,
              minPricePaise: true,
            },
          }),
        ]);

        const uniq = (vals: (string | null | undefined)[]) =>
          Array.from(
            new Set(
              vals
                .map((v) => v?.trim())
                .filter((v): v is string => Boolean(v && v.length > 0)),
            ),
          ).sort((a, b) => a.localeCompare(b));

        const sizeValues = attributes.find((a) => a.slug === 'size')?.values.map((v) => v.value) ?? [
          'XS',
          'S',
          'M',
          'L',
          'XL',
          'XXL',
        ];
        const colorValues = attributes.find((a) => a.slug === 'color')?.values.map((v) => v.value) ?? [];

        const prices = products.map((p) => p.minPricePaise).filter((n) => n > 0);

        return {
          categories: categories.map((c) => ({
            slug: c.slug,
            name: c.name,
            parentSlug: c.parent?.slug ?? null,
          })),
          collections,
          sizes: sizeValues,
          colors: colorValues,
          fabrics: uniq(products.map((p) => p.fabric)),
          fits: uniq(products.map((p) => p.fit)),
          patterns: uniq(products.map((p) => p.pattern)),
          sleeveLengths: uniq(products.map((p) => p.sleeveLength)),
          occasions: uniq(products.map((p) => p.occasion)),
          minCatalogPricePaise: prices.length > 0 ? Math.min(...prices) : 0,
          maxCatalogPricePaise: prices.length > 0 ? Math.max(...prices) : 0,
        };
      },
      CACHE_TTL.SEARCH_CATALOG_CONTEXT,
    );
  }

  groundParsedPayload(input: {
    originalQuery: string;
    raw: RawAiParsePayload;
    ctx: CatalogContextSnapshot;
    usage?: AiTokenUsage;
    modelVersion: string;
  }): AiParsedSearchIntent {
    const { originalQuery, raw, ctx, usage, modelVersion } = input;

    const explicit = this.groundFilterObject(raw.explicitFilters, originalQuery, ctx, true);
    const inferred = this.groundFilterObject(raw.inferredFilters, originalQuery, ctx, false);

    // Avoid duplicating identical fields in inferredConstraints when already explicit
    const cleanInferred: GroundedSearchConstraints = { ...inferred };
    for (const key of Object.keys(explicit) as (keyof GroundedSearchConstraints)[]) {
      if (explicit[key] !== undefined) {
        delete cleanInferred[key];
      }
    }

    const combinedHard: GroundedSearchConstraints = {
      ...cleanInferred,
      ...explicit,
    };

    const softPreferences = Array.from(
      new Set(
        (raw.softPreferences ?? [])
          .map((s) => s.trim())
          .filter((s) => s.length >= 2 && s.length <= 50),
      ),
    ).slice(0, 8);

    const chips = this.buildChips(explicit, cleanInferred, softPreferences);
    const isGenericBareQuery =
      /^(?:clothes|clothing|outfit|outfits|apparel|fashion|wear|dress me|something to wear)\.?$/i.test(
        originalQuery.trim(),
      ) && Object.keys(combinedHard).length === 0;
    const isAmbiguous = Boolean(raw.ambiguous) || isGenericBareQuery;
    const clarificationHint =
      raw.clarificationHint?.trim() ||
      (isGenericBareQuery
        ? 'Try adding a category, fabric, color, size, or budget (e.g. "linen shirt under ₹3,000 in size L").'
        : undefined);

    return {
      originalQuery,
      keywords: (raw.keywords ?? '').trim(),
      semanticQuery: (raw.semanticQuery ?? '').trim() || originalQuery,
      hardConstraints: combinedHard,
      inferredConstraints: cleanInferred,
      softPreferences,
      chips,
      sort: raw.sort ?? this.extractSortFromText(originalQuery),
      confidence: Math.min(1, Math.max(0, Number(raw.confidence ?? 0.7))),
      ambiguous: isAmbiguous,
      clarificationHint,
      usage,
      modelVersion,
    };
  }

  private groundFilterObject(
    raw: RawAiFilters | undefined,
    originalQuery: string,
    ctx: CatalogContextSnapshot,
    isExplicit = true,
  ): GroundedSearchConstraints {
    if (!raw) return {};
    const out: GroundedSearchConstraints = {};
    const qLower = originalQuery.toLowerCase();

    if (raw.category) {
      const cat = this.resolveCategory(raw.category, originalQuery, ctx);
      if (cat && (!isExplicit || this.hasCategoryEvidenceInQuery(cat, qLower, ctx))) {
        out.category = cat;
      }
    }
    if (isExplicit && !out.category) {
      // Fallback: if garment noun clearly appears in query (e.g. hoodie, shirt), ground category cleanly
      const catFromQuery = this.resolveCategoryFromTextOnly(originalQuery, ctx);
      if (catFromQuery) out.category = catFromQuery;
    }

    if (raw.collection) {
      const col = this.resolveExactOrContains(
        raw.collection,
        ctx.collections.map((c) => c.slug),
        ctx.collections.map((c) => ({ key: c.slug, aliases: [c.name, c.slug] })),
      );
      if (col) out.collection = col;
    }

    if (raw.size && this.hasSizeEvidenceInQuery(raw.size, qLower)) {
      const sizeMatch = ctx.sizes.find(
        (s) => s.toLowerCase() === raw.size!.trim().toLowerCase(),
      );
      if (sizeMatch) out.size = sizeMatch;
    }
    if (isExplicit && !out.size) {
      const sizeBackstop = this.extractSizeFromText(originalQuery, ctx.sizes);
      if (sizeBackstop) out.size = sizeBackstop;
    }

    if (raw.colors && raw.colors.length > 0 && this.hasColorEvidenceInQuery(raw.colors, qLower)) {
      const resolvedColors = this.resolveColors(raw.colors, ctx.colors).filter((c) =>
        this.colorTokenMatchesQuery(c, qLower),
      );
      if (resolvedColors.length > 0) out.colors = resolvedColors;
    }
    if (isExplicit && (!out.colors || out.colors.length === 0)) {
      const colorBackstop = this.extractColorsFromText(originalQuery, ctx.colors);
      if (colorBackstop.length > 0) out.colors = colorBackstop;
    }

    if (raw.fabric) {
      const fabric = this.resolveCatalogSpecTerm(raw.fabric, ctx.fabrics, [
        'linen',
        'cotton',
        'supima',
        'oxford',
        'silk',
        'merino',
        'wool',
        'fleece',
        'denim',
        'twill',
        'chanderi',
        'poplin',
      ]);
      if (fabric && (!isExplicit || qLower.includes(fabric.toLowerCase().split(' ')[0]!))) {
        out.fabric = fabric;
      }
    }
    if (isExplicit && !out.fabric) {
      const fabricBackstop = this.resolveCatalogSpecTerm(originalQuery, ctx.fabrics, [
        'linen',
        'supima',
        'oxford',
        'merino',
        'chanderi',
        'poplin',
        'silk',
        'denim',
        'fleece',
        'cotton',
        'wool',
      ]);
      if (fabricBackstop) out.fabric = fabricBackstop;
    }

    if (raw.fit) {
      const fit = this.resolveCatalogSpecTerm(raw.fit, ctx.fits, [
        'regular',
        'relaxed',
        'oversized',
        'drop-shoulder',
        'slim',
        'tailored',
      ]);
      if (fit && (!isExplicit || this.hasFitEvidenceInQuery(fit, qLower))) {
        out.fit = fit;
      }
    }

    if (raw.pattern) {
      const pattern = this.resolveCatalogSpecTerm(raw.pattern, ctx.patterns, [
        'solid',
        'striped',
        'embroidered',
        'pleated',
        'washed',
        'checked',
        'printed',
      ]);
      if (pattern) out.pattern = pattern;
    }

    if (raw.sleeveLength) {
      const sleeve = this.resolveCatalogSpecTerm(raw.sleeveLength, ctx.sleeveLengths, [
        'full',
        'half',
        'three-quarter',
        'sleeveless',
      ]);
      if (sleeve) out.sleeveLength = sleeve;
    }

    if (raw.occasion) {
      const occasion = this.resolveOccasion(raw.occasion, ctx.occasions);
      if (occasion && (!isExplicit || this.hasOccasionEvidenceInQuery(qLower))) {
        out.occasion = occasion;
      }
    }

    const hasPriceSignal = /(₹|\brs\.?|\binr\b|\bunder\b|\bbelow\b|\bless\b|\babove\b|\bover\b|\bbetween\b|\bbudget\b|\d{3,6}|\d+(?:\.\d+)?\s*k\b)/i.test(
      originalQuery,
    );
    const isForeignCurrency = /(\$|usd|eur|gbp)/i.test(originalQuery);
    if (hasPriceSignal) {
      if (typeof raw.minPriceInr === 'number' && Number.isFinite(raw.minPriceInr) && raw.minPriceInr > 0) {
        out.minPricePaise = Math.round(raw.minPriceInr * 100);
      }
      if (typeof raw.maxPriceInr === 'number' && Number.isFinite(raw.maxPriceInr) && raw.maxPriceInr > 0) {
        out.maxPricePaise = Math.round(raw.maxPriceInr * 100);
      }

      const queryBounds = !isForeignCurrency
        ? this.extractPriceBoundsPaise(originalQuery)
        : {};

      // Guard against small-LLM min/max swaps, duplicate min=max caps, and hallucinated amounts on explicit queries
      const isUpperCapOnly =
        /\b(under|below|less\s+than|within|up\s*to|upto|max|budget)\b/i.test(originalQuery) &&
        !/\b(above|over|more\s+than|between|from|min)\b/i.test(originalQuery);
      const isLowerBoundOnly =
        /\b(above|over|more\s+than|starting|min)\b/i.test(originalQuery) &&
        !/\b(under|below|less\s+than|within|between|to|max)\b/i.test(originalQuery);

      if (isUpperCapOnly) {
        if (out.maxPricePaise === undefined && out.minPricePaise !== undefined) {
          out.maxPricePaise = out.minPricePaise;
        }
        delete out.minPricePaise;
        if (queryBounds.maxPricePaise !== undefined) {
          out.maxPricePaise = queryBounds.maxPricePaise;
        }
      } else if (isLowerBoundOnly) {
        if (out.minPricePaise === undefined && out.maxPricePaise !== undefined) {
          out.minPricePaise = out.maxPricePaise;
        }
        delete out.maxPricePaise;
        if (queryBounds.minPricePaise !== undefined) {
          out.minPricePaise = queryBounds.minPricePaise;
        }
      } else if (
        isExplicit &&
        out.minPricePaise === undefined &&
        out.maxPricePaise === undefined
      ) {
        if (queryBounds.minPricePaise !== undefined) out.minPricePaise = queryBounds.minPricePaise;
        if (queryBounds.maxPricePaise !== undefined) out.maxPricePaise = queryBounds.maxPricePaise;
      }
    }
    if (
      out.minPricePaise !== undefined &&
      out.maxPricePaise !== undefined &&
      out.minPricePaise > out.maxPricePaise
    ) {
      // Swap corrupted bounds safely
      const tmp = out.minPricePaise;
      out.minPricePaise = out.maxPricePaise;
      out.maxPricePaise = tmp;
    }

    if (typeof raw.minRating === 'number' && raw.minRating >= 1 && raw.minRating <= 5) {
      out.minRating = Math.round(raw.minRating * 10) / 10;
    }
    if (typeof raw.minDiscount === 'number' && raw.minDiscount > 0 && raw.minDiscount <= 95) {
      out.minDiscount = Math.round(raw.minDiscount);
    }

    if (raw.inStock === true || (isExplicit && /\b(?:in\s+stock|ready\s+to\s+ship|available\s+now)\b/i.test(originalQuery))) {
      out.inStock = true;
    }
    if (raw.newArrival === true) out.newArrival = true;
    if (raw.bestSeller === true) out.bestSeller = true;
    if (raw.featured === true) out.featured = true;

    return out;
  }

  private hasSizeEvidenceInQuery(sizeVal: string, qLower: string): boolean {
    const s = sizeVal.trim().toLowerCase();
    if (!s) return false;
    if (new RegExp(`\\bsize\\s*[:=]?\\s*${s}\\b`, 'i').test(qLower)) return true;
    if (new RegExp(`\\bin\\s+${s}\\b`, 'i').test(qLower)) return true;
    if (['xs', 'xxl'].includes(s) && new RegExp(`\\b${s}\\b`, 'i').test(qLower)) return true;
    if (s === 's' && /\bsmall\b/i.test(qLower)) return true;
    if (s === 'm' && /\bmedium\b/i.test(qLower)) return true;
    if (s === 'l' && /\blarge\b/i.test(qLower)) return true;
    return false;
  }

  private hasColorEvidenceInQuery(rawColors: string[], qLower: string): boolean {
    const knownColorWords = [
      ...Object.keys(COLOR_FAMILY_SYNONYMS),
      ...rawColors.map((c) => c.toLowerCase()),
    ];
    return knownColorWords.some((w) => w.length >= 3 && new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(qLower));
  }

  private colorTokenMatchesQuery(canonicalColor: string, qLower: string): boolean {
    const lower = canonicalColor.toLowerCase();
    if (lower.split(/\s+/).some((part) => part.length >= 3 && qLower.includes(part))) {
      return true;
    }
    for (const [family, targets] of Object.entries(COLOR_FAMILY_SYNONYMS)) {
      if (new RegExp(`\\b${family}\\b`, 'i').test(qLower) && targets.some((t) => lower.includes(t) || t === lower)) {
        return true;
      }
    }
    return false;
  }

  private hasFitEvidenceInQuery(fit: string, qLower: string): boolean {
    const lower = fit.toLowerCase();
    if (lower.includes('relaxed') && /\b(oversized|relaxed|loose|baggy)\b/i.test(qLower)) {
      return true;
    }
    return lower
      .split(/\s+/)
      .some(
        (part) =>
          part.length >= 3 &&
          part !== 'fit' &&
          new RegExp(`\\b${part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(qLower),
      );
  }

  private resolveCategoryFromTextOnly(
    originalQuery: string,
    ctx: CatalogContextSnapshot,
  ): string | undefined {
    const queryLower = originalQuery.toLowerCase();
    const prefersWomen = /\b(women|woman|ladies|female|her|kurti|lahnga|lehenga|dress|blouse)\b/i.test(queryLower);
    const prefersKids = /\b(kid|kids|junior|boy|girl|child|children)\b/i.test(queryLower);

    for (const rule of CATEGORY_SYNONYMS) {
      if (rule.match.test(queryLower)) {
        const candidates = rule.slugs.filter((slug) => ctx.categories.some((c) => c.slug === slug));
        if (candidates.length === 0) continue;
        if (prefersWomen) {
          const w = candidates.find((s) => s.includes('women') || s.includes('lahnga'));
          if (w) return w;
        }
        if (prefersKids) {
          const k = candidates.find((s) => s.includes('kids'));
          if (k) return k;
        }
        return candidates[0];
      }
    }
    return undefined;
  }

  private resolveCategory(
    candidate: string,
    originalQuery: string,
    ctx: CatalogContextSnapshot,
  ): string | undefined {
    // Prefer unambiguous garment nouns directly present in originalQuery over noisy small-LLM category guesses
    const fromOriginalQuery = this.resolveCategoryFromTextOnly(originalQuery, ctx);
    if (fromOriginalQuery) return fromOriginalQuery;

    const norm = candidate.trim().toLowerCase();
    const direct = ctx.categories.find(
      (c) => c.slug.toLowerCase() === norm || c.name.toLowerCase() === norm,
    );
    if (direct) return direct.slug;

    const fuzzy = ctx.categories.find(
      (c) => c.name.toLowerCase().includes(norm) || norm.includes(c.name.toLowerCase()),
    );
    return fuzzy?.slug;
  }

  resolveColors(rawColors: string[], catalogColors: string[]): string[] {
    const matched = new Set<string>();
    const lowerCatalog = catalogColors.map((c) => ({ canonical: c, lower: c.toLowerCase() }));

    for (const raw of rawColors) {
      const token = raw.trim().toLowerCase();
      if (!token) continue;

      const exact = lowerCatalog.find((c) => c.lower === token);
      if (exact) {
        matched.add(exact.canonical);
        continue;
      }

      const synTargets = COLOR_FAMILY_SYNONYMS[token];
      if (synTargets) {
        for (const target of synTargets) {
          for (const catColor of lowerCatalog) {
            if (catColor.lower === target || catColor.lower.includes(target)) {
              matched.add(catColor.canonical);
            }
          }
        }
      }

      for (const catColor of lowerCatalog) {
        if (catColor.lower.includes(token) || token.includes(catColor.lower)) {
          matched.add(catColor.canonical);
        }
      }
    }

    return Array.from(matched).slice(0, 5);
  }

  private resolveCatalogSpecTerm(
    candidate: string,
    catalogValues: string[],
    coreTerms: string[],
  ): string | undefined {
    const norm = candidate.trim().toLowerCase();
    if (!norm || catalogValues.length === 0) return undefined;

    // 1. Exact case-insensitive match against live catalog values
    const exact = catalogValues.find((v) => v.toLowerCase() === norm);
    if (exact) return exact;

    // 2. If candidate maps cleanly to a known substring present in catalogValues,
    // return the concise matching keyword so `contains` covers e.g. "Belgian-Indian Linen Blend" & "Silk-Linen Blend"
    for (const core of coreTerms) {
      if (norm.includes(core) || (core === 'oversized' && norm.includes('oversize'))) {
        const searchToken = core === 'oversized' ? 'Relaxed' : core;
        if (catalogValues.some((v) => v.toLowerCase().includes(searchToken.toLowerCase()))) {
          return searchToken === 'Relaxed' ? 'Relaxed' : core.charAt(0).toUpperCase() + core.slice(1);
        }
      }
    }

    // 3. Direct substring overlap with any live catalog value
    const containsMatch = catalogValues.find(
      (v) => v.toLowerCase().includes(norm) || norm.includes(v.toLowerCase()),
    );
    if (containsMatch) {
      return norm.length <= 24 ? candidate.trim() : containsMatch;
    }

    return undefined;
  }

  private resolveOccasion(candidate: string, catalogOccasions: string[]): string | undefined {
    const norm = candidate.trim().toLowerCase();
    if (!norm || catalogOccasions.length === 0) return undefined;

    const casualVariants = catalogOccasions.filter((o) => o.toLowerCase().includes('casual'));
    if (/\b(casual|everyday|weekend)\b/i.test(norm) && casualVariants.length > 1) {
      return 'Casual';
    }

    const exact = catalogOccasions.find((o) => o.toLowerCase() === norm);
    if (exact) return exact;

    const contains = catalogOccasions.find((o) => o.toLowerCase().includes(norm));
    if (contains) return contains;

    for (const rule of OCCASION_SYNONYMS) {
      if (rule.match.test(norm)) {
        for (const kw of rule.targetKeywords) {
          const hit = catalogOccasions.find((o) => o.toLowerCase().includes(kw));
          if (hit) return hit;
        }
      }
    }

    return undefined;
  }

  private hasCategoryEvidenceInQuery(
    slug: string,
    qLower: string,
    ctx: CatalogContextSnapshot,
  ): boolean {
    if (this.resolveCategoryFromTextOnly(qLower, ctx)) return true;
    if (slug === 'men' || slug.startsWith('men-')) {
      if (/\b(men|mens|men's|man|male|him)\b/i.test(qLower)) return true;
    }
    if (slug === 'women' || slug.startsWith('women-') || slug === 'lahnga-and-kurti') {
      if (/\b(women|womens|women's|woman|ladies|female|her)\b/i.test(qLower)) return true;
    }
    if (slug === 'kids' || slug.startsWith('kids-')) {
      if (/\b(kid|kids|junior|child|children|boy|girl)\b/i.test(qLower)) return true;
    }
    const cat = ctx.categories.find((c) => c.slug === slug);
    if (!cat) return false;
    const catWords = `${cat.name} ${cat.slug}`
      .toLowerCase()
      .split(/[\s\-&/]+/)
      .filter((w) => w.length >= 3);
    return catWords.some((w) => new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}s?\\b`, 'i').test(qLower));
  }

  private hasOccasionEvidenceInQuery(qLower: string): boolean {
    return /\b(wedding|reception|cocktail|black tie|gala|formal|ceremony|festive|diwali|puja|ethnic|sangeet|mehendi|eid|traditional|office|work|business|corporate|meeting|interview|casual|everyday|weekend|winter|lounge|party)\b/i.test(
      qLower,
    );
  }

  private extractSizeFromText(query: string, catalogSizes: string[]): string | undefined {
    const sizeMatch = query
      .toLowerCase()
      .match(/(?:\bsize\s*[:=]?\s*|\bin\s+)(xs|s|m|l|xl|xxl)\b|\b(xs|xxl)\b/i);
    const matchedSize = (sizeMatch?.[1] ?? sizeMatch?.[2])?.toLowerCase();
    if (!matchedSize) return undefined;
    return catalogSizes.find((s) => s.toLowerCase() === matchedSize);
  }

  private extractColorsFromText(query: string, catalogColors: string[]): string[] {
    const qLower = query.toLowerCase();
    const colorCandidates = Array.from(
      new Set([
        ...qLower
          .replace(/[^a-z0-9\s-]/g, ' ')
          .split(/\s+/)
          .filter(
            (t) =>
              t.length >= 3 &&
              Object.prototype.hasOwnProperty.call(COLOR_FAMILY_SYNONYMS, t),
          ),
        ...catalogColors.filter((c) => qLower.includes(c.toLowerCase())),
      ]),
    );
    if (colorCandidates.length === 0) return [];
    return this.resolveColors(colorCandidates, catalogColors);
  }

  private resolveExactOrContains(
    candidate: string,
    slugs: string[],
    entries: { key: string; aliases: string[] }[],
  ): string | undefined {
    const norm = candidate.trim().toLowerCase();
    if (slugs.includes(norm)) return norm;
    for (const entry of entries) {
      if (entry.aliases.some((a) => a.toLowerCase() === norm || a.toLowerCase().includes(norm))) {
        return entry.key;
      }
    }
    return undefined;
  }

  buildDeterministicFallbackIntent(
    originalQuery: string,
    ctx: CatalogContextSnapshot,
  ): AiParsedSearchIntent {
    const qLower = originalQuery.toLowerCase();
    const hardConstraints: GroundedSearchConstraints = {};
    const inferredConstraints: GroundedSearchConstraints = {};

    const category = this.resolveCategoryFromTextOnly(originalQuery, ctx);
    if (category) hardConstraints.category = category;

    const canonicalSize = this.extractSizeFromText(originalQuery, ctx.sizes);
    const matchedSize = canonicalSize?.toLowerCase();
    if (canonicalSize) hardConstraints.size = canonicalSize;

    const resolvedColors = this.extractColorsFromText(originalQuery, ctx.colors);
    if (resolvedColors.length > 0) hardConstraints.colors = resolvedColors;

    const fabric = this.resolveCatalogSpecTerm(originalQuery, ctx.fabrics, [
      'linen',
      'supima',
      'oxford',
      'merino',
      'chanderi',
      'poplin',
      'silk',
      'denim',
      'fleece',
      'cotton',
      'wool',
      'twill',
    ]);
    if (fabric) hardConstraints.fabric = fabric;

    const { minPricePaise, maxPricePaise } = this.extractPriceBoundsPaise(originalQuery);
    if (minPricePaise !== undefined) hardConstraints.minPricePaise = minPricePaise;
    if (maxPricePaise !== undefined) hardConstraints.maxPricePaise = maxPricePaise;

    const fit = this.resolveCatalogSpecTerm(originalQuery, ctx.fits, [
      'slim',
      'tailored',
      'relaxed',
      'oversized',
      'drop-shoulder',
      'regular',
    ]);
    if (fit && this.hasFitEvidenceInQuery(fit, qLower)) {
      inferredConstraints.fit = fit;
    }

    const pattern = this.resolveCatalogSpecTerm(originalQuery, ctx.patterns, [
      'embroidered',
      'striped',
      'checked',
      'pleated',
      'printed',
      'washed',
      'solid',
    ]);
    if (pattern && qLower.includes(pattern.toLowerCase().split(' ')[0]!)) {
      inferredConstraints.pattern = pattern;
    }

    const occasion = this.resolveOccasion(originalQuery, ctx.occasions);
    if (occasion) {
      inferredConstraints.occasion = occasion;
    }

    const softPreferenceVocabulary = [
      'breathable',
      'comfortable',
      'lightweight',
      'summer',
      'winter',
      'festive',
      'premium',
      'minimalist',
      'casual',
      'oversized',
      'travel',
      'airport',
      'evening',
      'cozy',
    ];
    const softPreferences = softPreferenceVocabulary
      .filter((word) => new RegExp(`\\b${word}\\b`, 'i').test(originalQuery))
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .slice(0, 6);

    const stopWords = new Set([
      'find',
      'me',
      'a',
      'an',
      'the',
      'for',
      'to',
      'in',
      'on',
      'of',
      'with',
      'under',
      'below',
      'less',
      'than',
      'above',
      'over',
      'between',
      'within',
      'size',
      'rs',
      'inr',
      'outfit',
      'wear',
      'attire',
      'looking',
      'show',
      'need',
      'want',
      'cheapest',
      'lowest',
      'highest',
      'expensive',
      'rated',
      'newest',
      'latest',
      'popular',
      'trending',
      'discount',
      'stock',
      'price',
    ]);
    if (/\b(?:in\s+stock|ready\s+to\s+ship|available\s+now)\b/i.test(originalQuery)) {
      hardConstraints.inStock = true;
    }
    const keywords = originalQuery
      .replace(/₹[\d,.]+(?:\s*k)?/gi, ' ')
      .replace(/\b(?:rs\.?|inr)\s*[\d,.]+(?:\s*k)?/gi, ' ')
      .replace(/[₹.,!?()]/g, ' ')
      .split(/\s+/)
      .filter((t) => {
        const tl = t.toLowerCase();
        if (!tl || stopWords.has(tl)) return false;
        if (/^\d+(?:k)?$/i.test(tl)) return false;
        if (matchedSize && tl === matchedSize) return false;
        return true;
      })
      .join(' ')
      .trim();

    const chips = this.buildChips(hardConstraints, inferredConstraints, softPreferences);

    return {
      originalQuery,
      keywords,
      semanticQuery: originalQuery,
      hardConstraints,
      inferredConstraints,
      softPreferences,
      chips,
      sort: this.extractSortFromText(originalQuery),
      confidence: 0,
      ambiguous: false,
      modelVersion: 'deterministic-fallback',
    };
  }

  private extractSortFromText(originalQuery: string): SearchSortMode | undefined {
    const q = originalQuery.toLowerCase();
    if (/\b(cheapest|lowest\s+price|budget\s+friendly|low\s+to\s+high|affordable\s+first)\b/i.test(q)) {
      return 'price_asc';
    }
    if (/\b(most\s+expensive|highest\s+price|high\s+to\s+low|luxury\s+first)\b/i.test(q)) {
      return 'price_desc';
    }
    if (/\b(top\s+rated|best\s+rated|highest\s+rated|best\s+reviews?)\b/i.test(q)) {
      return 'rating_desc';
    }
    if (/\b(newest|latest|just\s+landed|fresh\s+arrivals?)\b/i.test(q)) {
      return 'newest';
    }
    if (/\b(most\s+popular|best\s+selling|bestsellers?|trending)\b/i.test(q)) {
      return 'popular';
    }
    if (/\b(biggest\s+discount|highest\s+discount|best\s+deals?|maximum\s+discount)\b/i.test(q)) {
      return 'discount_desc';
    }
    return undefined;
  }

  private extractPriceBoundsPaise(originalQuery: string): {
    minPricePaise?: number;
    maxPricePaise?: number;
  } {
    const parseAmount = (numStr: string, kSuffix?: string): number | undefined => {
      const numeric = Number(numStr.replace(/,/g, ''));
      if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
      const inr = kSuffix ? numeric * 1000 : numeric;
      if (inr < 50 || inr > 500000) return undefined;
      return Math.round(inr * 100);
    };

    const betweenMatch = originalQuery.match(
      /(?:between|from)\s*(?:₹|rs\.?|inr)?\s*([\d,]+(?:\.\d+)?)\s*(k)?\s*(?:and|to|-|–)\s*(?:₹|rs\.?|inr)?\s*([\d,]+(?:\.\d+)?)\s*(k)?/i,
    );
    if (betweenMatch) {
      const p1 = parseAmount(betweenMatch[1]!, betweenMatch[2]);
      const p2 = parseAmount(betweenMatch[3]!, betweenMatch[4]);
      if (p1 !== undefined && p2 !== undefined) {
        return {
          minPricePaise: Math.min(p1, p2),
          maxPricePaise: Math.max(p1, p2),
        };
      }
    }

    let minPricePaise: number | undefined;
    let maxPricePaise: number | undefined;

    const maxMatch = originalQuery.match(
      /(?:under|below|less\s+than|within|up\s*to|upto|max|budget(?:\s+of)?)\s*(?:₹|rs\.?|inr)?\s*([\d,]+(?:\.\d+)?)\s*(k)?\b/i,
    );
    if (maxMatch) {
      maxPricePaise = parseAmount(maxMatch[1]!, maxMatch[2]);
    }

    const minMatch = originalQuery.match(
      /(?:above|over|more\s+than|starting(?:\s+at)?|min)\s*(?:₹|rs\.?|inr)?\s*([\d,]+(?:\.\d+)?)\s*(k)?\b/i,
    );
    if (minMatch) {
      minPricePaise = parseAmount(minMatch[1]!, minMatch[2]);
    }

    if (
      minPricePaise !== undefined &&
      maxPricePaise !== undefined &&
      minPricePaise > maxPricePaise
    ) {
      return { minPricePaise: maxPricePaise, maxPricePaise: minPricePaise };
    }
    return { minPricePaise, maxPricePaise };
  }

  private buildChips(
    explicit: GroundedSearchConstraints,
    inferred: GroundedSearchConstraints,
    softPreferences: string[],
  ): AiFilterChip[] {
    const chips: AiFilterChip[] = [];

    const addConstraintChips = (
      src: GroundedSearchConstraints,
      source: 'explicit' | 'inferred',
    ) => {
      if (src.category) {
        chips.push({
          id: `category:${src.category}`,
          key: 'category',
          label: `Category: ${src.category.replace(/-/g, ' ')}`,
          value: src.category,
          source,
          removable: true,
        });
      }
      if (src.collection) {
        chips.push({
          id: `collection:${src.collection}`,
          key: 'collection',
          label: `Collection: ${src.collection.replace(/-/g, ' ')}`,
          value: src.collection,
          source,
          removable: true,
        });
      }
      if (src.fabric) {
        chips.push({
          id: `fabric:${src.fabric}`,
          key: 'fabric',
          label: src.fabric,
          value: src.fabric,
          source,
          removable: true,
        });
      }
      if (src.occasion) {
        chips.push({
          id: `occasion:${src.occasion}`,
          key: 'occasion',
          label: src.occasion,
          value: src.occasion,
          source,
          removable: true,
        });
      }
      if (src.fit) {
        chips.push({
          id: `fit:${src.fit}`,
          key: 'fit',
          label: src.fit,
          value: src.fit,
          source,
          removable: true,
        });
      }
      if (src.pattern) {
        chips.push({
          id: `pattern:${src.pattern}`,
          key: 'pattern',
          label: src.pattern,
          value: src.pattern,
          source,
          removable: true,
        });
      }
      if (src.sleeveLength) {
        chips.push({
          id: `sleeveLength:${src.sleeveLength}`,
          key: 'sleeveLength',
          label: src.sleeveLength,
          value: src.sleeveLength,
          source,
          removable: true,
        });
      }
      if (src.size) {
        chips.push({
          id: `size:${src.size}`,
          key: 'size',
          label: `Size ${src.size}`,
          value: src.size,
          source,
          removable: true,
        });
      }
      if (src.colors && src.colors.length > 0) {
        chips.push({
          id: `color:${src.colors.join(',')}`,
          key: 'color',
          label: `Color: ${src.colors.join(' / ')}`,
          value: src.colors.join(','),
          source,
          removable: true,
        });
      }
      if (src.minPricePaise !== undefined || src.maxPricePaise !== undefined) {
        const fmt = (paise: number) => `₹${Math.round(paise / 100).toLocaleString('en-IN')}`;
        const label =
          src.minPricePaise !== undefined && src.maxPricePaise !== undefined
            ? `${fmt(src.minPricePaise)} – ${fmt(src.maxPricePaise)}`
            : src.maxPricePaise !== undefined
              ? `Under ${fmt(src.maxPricePaise)}`
              : `Above ${fmt(src.minPricePaise!)}`;
        chips.push({
          id: `price:${src.minPricePaise ?? ''}-${src.maxPricePaise ?? ''}`,
          key: 'price',
          label,
          value: `${src.minPricePaise ?? ''}-${src.maxPricePaise ?? ''}`,
          source,
          removable: true,
        });
      }
      if (src.minRating !== undefined) {
        chips.push({
          id: `minRating:${src.minRating}`,
          key: 'minRating',
          label: `${src.minRating}★+`,
          value: String(src.minRating),
          source,
          removable: true,
        });
      }
      if (src.minDiscount !== undefined) {
        chips.push({
          id: `minDiscount:${src.minDiscount}`,
          key: 'minDiscount',
          label: `${src.minDiscount}%+ Off`,
          value: String(src.minDiscount),
          source,
          removable: true,
        });
      }
      if (src.inStock) {
        chips.push({
          id: 'inStock:true',
          key: 'inStock',
          label: 'In Stock Only',
          value: 'true',
          source,
          removable: true,
        });
      }
      if (src.newArrival) {
        chips.push({
          id: 'newArrival:true',
          key: 'newArrival',
          label: 'New Arrivals',
          value: 'true',
          source,
          removable: true,
        });
      }
      if (src.bestSeller) {
        chips.push({
          id: 'bestSeller:true',
          key: 'bestSeller',
          label: 'Best Sellers',
          value: 'true',
          source,
          removable: true,
        });
      }
      if (src.featured) {
        chips.push({
          id: 'featured:true',
          key: 'featured',
          label: 'Featured Edit',
          value: 'true',
          source,
          removable: true,
        });
      }
    };

    addConstraintChips(explicit, 'explicit');
    addConstraintChips(inferred, 'inferred');

    for (const pref of softPreferences.slice(0, 4)) {
      chips.push({
        id: `softPreference:${pref.toLowerCase()}`,
        key: 'softPreference',
        label: pref,
        value: pref,
        source: 'inferred',
        removable: true,
      });
    }

    return chips;
  }
}

