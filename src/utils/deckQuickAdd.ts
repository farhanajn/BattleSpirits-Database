import type {
  BattleSpiritsCard,
  CardColor,
  CardType,
  ColorFilter,
  FilterState,
  GameFormat,
} from '../types/card.ts';
import { getMaxCardCopies, isTokenCard } from './cardRules.ts';
import { getCardFormatLegality } from './deckCardResolution.ts';
import {
  filterCatalogCards,
  filterConsolidatedCatalogCards,
  INITIAL_FILTER_STATE,
  normalizeCardColors,
  normalizeCardCost,
} from './cardFilterNormalization.ts';
import type { ConsolidatedCatalogResult } from './reprintConsolidation.ts';

export type QuickAddCostBucket = 'All' | '0-2' | '3-4' | '5-6' | '7+';

export interface DeckQuickAddQuery {
  search: string;
  color: ColorFilter;
  type: CardType | 'All';
  costBucket: QuickAddCostBucket;
  onlyDeckLegal: boolean;
  matchDeckColors: boolean;
  hideTokens: boolean;
}

export const INITIAL_QUICK_ADD_QUERY: DeckQuickAddQuery = {
  search: '',
  color: 'All',
  type: 'All',
  costBucket: 'All',
  onlyDeckLegal: true,
  matchDeckColors: false,
  hideTokens: true,
};

export interface DeckBuilderUiPreferences {
  rosterViewMode: 'list' | 'images';
  onlyDeckLegal: boolean;
  hideTokens: boolean;
}

export const DECK_BUILDER_PREFS_STORAGE_KEY = 'bsdatabase_deck_builder_prefs_v1';

const DEFAULT_DECK_BUILDER_PREFS: DeckBuilderUiPreferences = {
  rosterViewMode: 'list',
  onlyDeckLegal: true,
  hideTokens: true,
};

export function loadDeckBuilderPreferences(): DeckBuilderUiPreferences {
  try {
    if (typeof localStorage === 'undefined') {
      return { ...DEFAULT_DECK_BUILDER_PREFS };
    }
    const raw = localStorage.getItem(DECK_BUILDER_PREFS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_DECK_BUILDER_PREFS };
    const parsed = JSON.parse(raw) as Partial<DeckBuilderUiPreferences>;
    return {
      rosterViewMode: parsed.rosterViewMode === 'images' ? 'images' : 'list',
      onlyDeckLegal:
        typeof parsed.onlyDeckLegal === 'boolean'
          ? parsed.onlyDeckLegal
          : DEFAULT_DECK_BUILDER_PREFS.onlyDeckLegal,
      hideTokens:
        typeof parsed.hideTokens === 'boolean'
          ? parsed.hideTokens
          : DEFAULT_DECK_BUILDER_PREFS.hideTokens,
    };
  } catch {
    return { ...DEFAULT_DECK_BUILDER_PREFS };
  }
}

export function saveDeckBuilderPreferences(prefs: DeckBuilderUiPreferences): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(DECK_BUILDER_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode access errors
  }
}

export function extractDeckColorsFromEntries(
  resolvedEntries: ReadonlyArray<{ card: BattleSpiritsCard; quantity: number }>
): CardColor[] {
  const counts = new Map<CardColor, number>();
  for (const entry of resolvedEntries) {
    if (!entry?.card || entry.quantity <= 0) continue;
    for (const c of normalizeCardColors(entry.card)) {
      counts.set(c, (counts.get(c) || 0) + entry.quantity);
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .map(([color]) => color);
}

function matchesQuickAddCostBucket(
  card: BattleSpiritsCard,
  bucket: QuickAddCostBucket
): boolean {
  if (bucket === 'All') return true;
  const cost = normalizeCardCost(card.cost);
  if (cost === null) return false;
  switch (bucket) {
    case '0-2':
      return cost >= 0 && cost <= 2;
    case '3-4':
      return cost >= 3 && cost <= 4;
    case '5-6':
      return cost >= 5 && cost <= 6;
    case '7+':
      return cost >= 7;
  }
}

export interface QuickAddCardMatch {
  card: BattleSpiritsCard;
  printingCount: number;
  maxCopies: number;
  isToken: boolean;
  isFormatLegal: boolean;
  isFormatUnknown: boolean;
}

export function searchQuickAddCandidates(params: {
  cards: BattleSpiritsCard[];
  consolidatedCatalog?: ConsolidatedCatalogResult;
  deckFormat: GameFormat;
  deckColors: ReadonlyArray<CardColor>;
  query: DeckQuickAddQuery;
  limit?: number;
}): {
  items: QuickAddCardMatch[];
  totalMatches: number;
} {
  const {
    cards,
    consolidatedCatalog,
    deckFormat,
    deckColors,
    query,
    limit = 48,
  } = params;

  const trimmedSearch = query.search.trim();
  const baseFilterState: FilterState = {
    ...INITIAL_FILTER_STATE,
    search: trimmedSearch,
    format: query.onlyDeckLegal && deckFormat === 'Standard' ? 'Standard' : 'All',
    color: query.color,
    type: query.type === 'All' ? [] : [query.type],
    sortBy: trimmedSearch ? 'relevance' : 'newest',
  };

  let candidatePairs: Array<{ card: BattleSpiritsCard; printingCount: number }>;

  if (consolidatedCatalog && consolidatedCatalog.groups.length > 0) {
    const res = filterConsolidatedCatalogCards(consolidatedCatalog, baseFilterState);
    candidatePairs = res.groups.map((grp, idx) => ({
      card: res.cards[idx] || grp.canonicalCard,
      printingCount: grp.printings.length,
    }));
  } else {
    const filtered = filterCatalogCards(cards, baseFilterState);
    candidatePairs = filtered.map((card) => ({ card, printingCount: 1 }));
  }

  const deckColorSet = new Set<CardColor>(deckColors);
  const items: QuickAddCardMatch[] = [];
  let totalMatches = 0;

  for (const { card, printingCount } of candidatePairs) {
    const isToken = isTokenCard(card);
    if (query.hideTokens && isToken) continue;

    if (!matchesQuickAddCostBucket(card, query.costBucket)) continue;

    const maxCopies = getMaxCardCopies(card);
    const legality = getCardFormatLegality(card, deckFormat);
    const isFormatLegal = legality === 'legal';
    const isFormatUnknown = legality === 'unknown';

    if (query.onlyDeckLegal) {
      if (!isToken && maxCopies === 0) continue; // Hide banned cards when Only Legal is active
      if (deckFormat === 'Standard' && legality === 'illegal') continue;
    }

    if (query.matchDeckColors && deckColorSet.size > 0) {
      const cardColors = normalizeCardColors(card);
      const sharesDeckColor = cardColors.some((c) => deckColorSet.has(c));
      if (!sharesDeckColor) continue;
    }

    totalMatches += 1;
    if (items.length < limit) {
      items.push({
        card,
        printingCount,
        maxCopies,
        isToken,
        isFormatLegal,
        isFormatUnknown,
      });
    }
  }

  return { items, totalMatches };
}
