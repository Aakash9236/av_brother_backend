import { Injectable } from '@nestjs/common';

export type SearchRouteDecision = {
  route: 'traditional' | 'ai';
  reasons: string[];
};

const PRICE_INTENT_RE =
  /(₹|rs\.?|inr|\bunder\b|\bbelow\b|\bless\s+than\b|\bwithin\b|\bbudget\b|\babove\b|\bover\b|\bbetween\b|\b\d+(?:\.\d+)?\s*k\b|\b\d{3,5}\s*(?:rupees|inr)?\b)/i;

const SIZE_INTENT_RE =
  /(\bin\s+size\s+(?:xs|s|m|l|xl|xxl)\b|\bsize\s*[:=]?\s*(?:xs|s|m|l|xl|xxl)\b|\b(?:xs|xxl)\s+size\b)/i;

const CONVERSATIONAL_PHRASES_RE =
  /\b(find\s+(?:me|a)|looking\s+for|show\s+me|need\s+a?|want\s+a?|recommend|suggest|what\s+should|outfit\s+for|wear\s+(?:to|for|at)|something\s+(?:for|to|in)|for\s+(?:a|an|my|the)|best\s+for)\b/i;

const LIFESTYLE_OCCASION_RE =
  /\b(wedding|reception|diwali|festive|puja|sangeet|office|workwear|interview|airport|travel|vacation|summer|winter|monsoon|breathable|comfortable|lightweight|minimalist|premium|elegant|evening|party|brunch|date|lounge|chill|formal|casual\s+outfit)\b/i;

const MULTI_ATTR_COLORS_RE =
  /\b(black|white|ivory|cream|navy|blue|beige|sand|tan|camel|olive|green|burgundy|maroon|wine|charcoal|grey|gray)\b/i;

const MULTI_ATTR_FABRICS_RE =
  /\b(linen|cotton|supima|silk|merino|wool|fleece|denim|twill|poplin|oxford|chanderi)\b/i;

const MULTI_ATTR_FITS_RE = /\b(slim|relaxed|oversized|tailored|regular|drop-shoulder)\b/i;

const GARMENT_NOUNS_RE =
  /\b(shirt|shirts|tee|tees|t-shirt|tshirt|hoodie|hoodies|sweatshirt|kurti|lahnga|lehenga|jean|jeans|trouser|trousers|chino|chinos|pant|pants|suit|suits|blazer|blazers|dress|dresses|blouse|jacket|outfit|attire|wear)\b/i;

const SORT_INTENT_RE =
  /\b(cheapest|lowest\s+price|most\s+expensive|highest\s+price|top\s+rated|best\s+rated|highest\s+rated|most\s+popular|best\s+selling|biggest\s+discount|on\s+sale)\b/i;

@Injectable()
export class SearchIntentRouter {
  /**
   * Zero-latency (<1ms) deterministic query router.
   * Prevents invoking LLMs on straightforward keyword searches like "Kurti" or "Blue jeans".
   */
  routeQuery(
    rawQuery: string,
    options?: { source?: 'text' | 'voice'; mode?: 'auto' | 'ai' | 'traditional' },
  ): SearchRouteDecision {
    const mode = options?.mode ?? 'auto';
    const q = rawQuery.trim();

    if (!q) {
      return { route: 'traditional', reasons: ['empty_query'] };
    }
    if (mode === 'traditional') {
      return { route: 'traditional', reasons: ['forced_traditional'] };
    }
    if (mode === 'ai') {
      return { route: 'ai', reasons: ['forced_ai'] };
    }

    const reasons: string[] = [];

    if (PRICE_INTENT_RE.test(q)) reasons.push('price_expression');
    if (SIZE_INTENT_RE.test(q)) reasons.push('size_expression');
    if (SORT_INTENT_RE.test(q)) reasons.push('sort_expression');
    if (CONVERSATIONAL_PHRASES_RE.test(q)) reasons.push('conversational_phrasing');
    if (LIFESTYLE_OCCASION_RE.test(q)) reasons.push('occasion_or_style_intent');

    const attrDimensions = [
      MULTI_ATTR_COLORS_RE.test(q),
      MULTI_ATTR_FABRICS_RE.test(q),
      MULTI_ATTR_FITS_RE.test(q),
      GARMENT_NOUNS_RE.test(q),
    ].filter(Boolean).length;

    if (attrDimensions >= 3) {
      reasons.push('multi_attribute_query');
    }

    const tokens = q.split(/\s+/).filter(Boolean);
    if (tokens.length >= 5) {
      reasons.push('long_natural_language_query');
    }

    if (options?.source === 'voice' && tokens.length >= 2) {
      reasons.push('voice_search_phrase');
    }

    // Simple 1-2 word keyword searches (e.g. "Kurti", "Cotton", "Blue jeans", "Hoodie") stay traditional
    if (reasons.length === 0) {
      return { route: 'traditional', reasons: ['simple_keyword_query'] };
    }

    return { route: 'ai', reasons };
  }
}

