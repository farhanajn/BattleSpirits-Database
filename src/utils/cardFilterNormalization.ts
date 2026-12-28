import { ALL_COLORS, ALL_TYPES } from '../data/theme.ts';
import type {
  BattleSpiritsCard,
  CardColor,
  CardType,
  ColorFilter,
  CostBracketFilter,
  FilterState,
  FormatFilter,
  GameFormat,
  ProductSet,
} from '../types/card.ts';
import {
  matchesIndexedSetQuery,
  normalizeSetIdentifier,
  type IndexedSetDirectory,
} from './setMetadataSync.ts';
import {
  evaluateCardSearchMatch,
  type CardSearchEvaluation,
} from './cardSearch.ts';
import { buildCompositeCardIdentityKey } from './cardIdentity.ts';
import { computeCanonicalSetReleaseRank } from './setChronology.ts';
import type { TenseiSide } from './cardRules.ts';
import { extractArtworkFileParam, isPlaceholderArtworkUrl } from './cardCompletion.ts';
import { getManualWikiMapping } from './ManualWikiMapping.ts';
import { doesFileCardNumberConflict, isNonCardArtworkUrlOrFile } from './wikiImageClient.ts';
import type {
  CardPrintingOption,
  ConsolidatedCardGroup,
  ConsolidatedCatalogResult,
} from './reprintConsolidation.ts';

const CARD_NUMBER_COLLATOR = new Intl.Collator('en', {
  numeric: true,
  sensitivity: 'base',
});

function compareCardNumbersAscending(a: string, b: string): number {
  const numA = a || '';
  const numB = b || '';
  return CARD_NUMBER_COLLATOR.compare(numA, numB) || numA.localeCompare(numB);
}

export const COST_BRACKET_OPTIONS: readonly CostBracketFilter[] = [
  'All',
  '0',
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '9',
  '10+',
] as const;

export const INITIAL_FILTER_STATE: FilterState = {
  search: '',
  setQuery: '',
  format: 'All',
  version: 'All',
  color: 'All',
  type: [],
  family: 'All',
  rarity: [],
  setCode: 'All',
  costBracket: 'All',
  keyword: 'All',
  sortBy: 'newest',
};

const JP_COLOR_MAP: Record<string, CardColor> = {
  赤: 'Red',
  紫: 'Purple',
  白: 'White',
  黄: 'Yellow',
  緑: 'Green',
  青: 'Blue',
};

const COLOR_SORT_ORDER: Record<CardColor, number> = {
  Red: 1,
  Purple: 2,
  Green: 3,
  White: 4,
  Yellow: 5,
  Blue: 6,
};

const RARITY_RANK: Record<string, number> = {
  XX: 17,
  XV: 16,
  CX: 15,
  AX: 14,
  NX: 13,
  TX: 12,
  X: 11,
  M: 10,
  TR: 9,
  R: 8,
  PB: 7,
  CP: 6,
  TP: 5,
  P: 4,
  TC: 3,
  U: 2,
  C: 1,
};

const JP_TYPE_MAP: Record<string, CardType> = {
  スピリット: 'Spirit',
  アルティメット: 'Ultimate',
  ブレイヴ: 'Brave',
  ネクサス: 'Nexus',
  マジック: 'Magic',
};

const JP_FAMILY_MAP: Record<string, string> = {
  地竜: 'Terra Dragon',
  星竜: 'Astral Dragon',
  古竜: 'Ancient Dragon',
  皇獣: 'Emperor Beast',
  剣獣: 'Blade Beast',
  想獣: 'Imaginary Beast',
  武装: 'Armed Machine',
  甲獣: 'Armored Beast',
  甲竜: 'Armored Dragon',
  妖蛇: 'Dark Snake',
  闘神: 'Fighting Spirit',
  造兵: 'Artificial Soldier',
  殻人: 'Shellman',
  怪虫: 'Blade Insect',
  魔影: 'Evil Shadow',
  無魔: 'Corpse',
  夜族: 'Nightling',
  呪鬼: 'Karmafiend',
  冥主: 'Netherworld',
  導魔: 'Devotee',
  楽族: 'Song Bird',
  機人: 'Android',
  獣頭: 'Beast Head',
  創界神: 'Grandwalker',
  化神: 'Avatar',
  締皇: 'Rouse Emperor',
  眷属: 'Vassal',
  起幻: 'Phantasprite',
  緋炎: 'Scarlet Flame',
  蒼波: 'Azure Wave',
  碧雷: 'Jade Thunder',
  血晶: 'Blood Crystal',
  銀零: 'Silver Zero',
  金雲: 'Golden Cloud',
  神皇: 'God-King',
  空契約: 'Sky Contract',
  炎契約: 'Flame Contract',
  熱契約: 'Heat Contract',
  雲契約: 'Cloud Contract',
  雷契約: 'Thunder Contract',
  冥契約: 'Dark Contract',
  碧契約: 'Jade Contract',
  銀契約: 'Silver Contract',
  血契約: 'Blood Contract',
  蒼契約: 'Azure Contract',
  刃契約: 'Blade Contract',
  数契約: 'Number Contract',
  極契約: 'Ultimate Contract',
};

export function normalizeSingleColor(raw: unknown): CardColor | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const enMatch = ALL_COLORS.find((c) => c.toLowerCase() === lower);
  if (enMatch) return enMatch;
  if (JP_COLOR_MAP[trimmed]) return JP_COLOR_MAP[trimmed];
  return null;
}

function extractColorsFromToken(raw: unknown, out: CardColor[]): void {
  if (typeof raw !== 'string') return;
  const trimmed = raw.trim();
  if (!trimmed) return;
  const lower = trimmed.toLowerCase();

  if (/^(?:all|omni|rainbow|all colors?|6[\s-]*colors?|全色)$/i.test(lower)) {
    for (const col of ALL_COLORS) {
      if (!out.includes(col)) out.push(col);
    }
    return;
  }

  const direct = normalizeSingleColor(trimmed);
  if (direct) {
    if (!out.includes(direct)) out.push(direct);
    return;
  }

  // Handle delimited strings such as "Red / Blue", "Red, Yellow", "赤・青", "Red & White"
  const parts = trimmed.split(/[/,&・、|]+/).map((p) => p.trim()).filter(Boolean);
  for (const part of parts) {
    const single = normalizeSingleColor(part);
    if (single) {
      if (!out.includes(single)) out.push(single);
      continue;
    }
    // Check standalone English words inside multi-word strings like "Red / Blue"
    const enMatches = part.match(/\b(Red|Purple|White|Yellow|Green|Blue)\b/gi);
    if (enMatches) {
      for (const word of enMatches) {
        const c = normalizeSingleColor(word);
        if (c && !out.includes(c)) out.push(c);
      }
    }
    for (const [jp, en] of Object.entries(JP_COLOR_MAP)) {
      if (part.includes(jp) && !out.includes(en)) {
        out.push(en);
      }
    }
  }
}

const cardColorsCache = new WeakMap<
  object,
  { sig: string; colors: CardColor[] }
>();

function getNormalizedCardColorsCached(card: Partial<BattleSpiritsCard>): readonly CardColor[] {
  const colorsField = (card as { colors?: unknown }).colors;
  const sig = `${String(card.color || '')}|${String(card.secondaryColor || '')}|${
    Array.isArray(colorsField) ? colorsField.join('\u0001') : String(colorsField || '')
  }`;
  const cached = cardColorsCache.get(card);
  if (cached && cached.sig === sig) {
    return cached.colors;
  }

  const result: CardColor[] = [];

  if (Array.isArray(card.colors)) {
    for (const c of card.colors) {
      extractColorsFromToken(c, result);
    }
  } else if (typeof (card.colors as unknown) === 'string') {
    extractColorsFromToken(card.colors, result);
  }

  if (card.color) {
    extractColorsFromToken(card.color, result);
  }

  if (card.secondaryColor) {
    extractColorsFromToken(card.secondaryColor, result);
  }

  cardColorsCache.set(card, { sig, colors: result });
  return result;
}

export function normalizeCardColors(card: Partial<BattleSpiritsCard>): CardColor[] {
  return getNormalizedCardColorsCached(card).slice();
}

export function matchesColorFilter(
  card: Partial<BattleSpiritsCard>,
  colorFilter: ColorFilter | ColorFilter[]
): boolean {
  if (!colorFilter) return true;
  const cardColors = getNormalizedCardColorsCached(card);

  if (Array.isArray(colorFilter)) {
    if (colorFilter.length === 0) return true;
    if (colorFilter.some((c) => typeof c === 'string' && c.trim().toLowerCase() === 'all')) {
      return true;
    }

    const wantsMulticolor = colorFilter.some(
      (c) => typeof c === 'string' && /^multi[\s-]*color$/i.test(c.trim())
    );
    const requestedColors: CardColor[] = [];
    for (const item of colorFilter) {
      if (typeof item === 'string' && /^multi[\s-]*color$/i.test(item.trim())) continue;
      extractColorsFromToken(item, requestedColors);
    }

    if (wantsMulticolor && cardColors.length < 2) {
      return false;
    }
    if (requestedColors.length > 0) {
      return requestedColors.some((c) => cardColors.includes(c));
    }
    return wantsMulticolor;
  }

  const trimmed = String(colorFilter).trim();
  if (!trimmed || trimmed.toLowerCase() === 'all') return true;
  if (/^multi[\s-]*color$/i.test(trimmed)) {
    return cardColors.length >= 2;
  }

  const normalizedSingle = normalizeSingleColor(trimmed);
  if (normalizedSingle) {
    return cardColors.includes(normalizedSingle);
  }

  const requestedColors: CardColor[] = [];
  extractColorsFromToken(trimmed, requestedColors);
  if (requestedColors.length === 0) return false;
  return requestedColors.some((c) => cardColors.includes(c));
}

function normalizeStructuredTypeSegment(rawSegment: string): CardType | null {
  const cleaned = rawSegment
    .trim()
    .replace(/\s*(?:\([^)]*\)|【[^】]*】)\s*$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();

  const exactEn = ALL_TYPES.find((t) => t.toLowerCase() === lower);
  if (exactEn) return exactEn;

  if (JP_TYPE_MAP[cleaned]) return JP_TYPE_MAP[cleaned];

  // Structured Battle Spirits card type phrases where the canonical type is the head noun
  // e.g. "Token Spirit", "Contract Spirit", "Contract Nexus", "Token Nexus", "Contract Grandwalker Nexus", "God Brave"
  for (const t of ALL_TYPES) {
    const suffixRe = new RegExp(`(?:^|\\s)${t.toLowerCase()}$`);
    if (suffixRe.test(lower)) {
      return t;
    }
  }

  for (const [jp, en] of Object.entries(JP_TYPE_MAP)) {
    if (cleaned.endsWith(jp)) {
      return en;
    }
  }

  return null;
}

function collectStructuredTypesFromField(rawField: unknown, out: CardType[]): void {
  if (Array.isArray(rawField)) {
    for (const item of rawField) {
      collectStructuredTypesFromField(item, out);
    }
    return;
  }
  if (typeof rawField !== 'string') return;
  const trimmed = rawField.trim();
  if (!trimmed) return;

  const segments = trimmed.split(/[/,&・、|+]+/).map((s) => s.trim()).filter(Boolean);
  for (const segment of segments) {
    const mapped = normalizeStructuredTypeSegment(segment);
    if (mapped && !out.includes(mapped)) {
      out.push(mapped);
    }
  }
}

const cardTypesCache = new WeakMap<object, { sig: string; types: CardType[] }>();

function getNormalizedCardTypesCached(card: Partial<BattleSpiritsCard>): readonly CardType[] {
  const cardWithExtra = card as Partial<BattleSpiritsCard> & { types?: unknown };
  const sig = `${
    Array.isArray(cardWithExtra.types)
      ? cardWithExtra.types.join('\u0001')
      : String(cardWithExtra.types || '')
  }|${String(card.type || '')}|${String(card.subtypeLabel || '')}`;
  const cached = cardTypesCache.get(card);
  if (cached && cached.sig === sig) {
    return cached.types;
  }

  const result: CardType[] = [];
  collectStructuredTypesFromField(cardWithExtra.types, result);
  collectStructuredTypesFromField(card.type, result);
  collectStructuredTypesFromField(card.subtypeLabel, result);

  cardTypesCache.set(card, { sig, types: result });
  return result;
}

export function normalizeCardTypes(card: Partial<BattleSpiritsCard>): CardType[] {
  return getNormalizedCardTypesCached(card).slice();
}

export function matchesTypeFilter(
  card: Partial<BattleSpiritsCard>,
  selectedTypes: CardType[] | CardType | 'All'
): boolean {
  const rawList = Array.isArray(selectedTypes)
    ? selectedTypes
    : selectedTypes
    ? [selectedTypes]
    : [];
  if (rawList.length === 0) return true;
  if (rawList.some((t) => typeof t === 'string' && t.trim().toLowerCase() === 'all')) {
    return true;
  }

  const normalizedRequested: CardType[] = [];
  collectStructuredTypesFromField(rawList, normalizedRequested);
  if (normalizedRequested.length === 0) return false;

  const cardTypes = getNormalizedCardTypesCached(card);
  if (cardTypes.length === 0) return false;
  return normalizedRequested.some((reqType) => cardTypes.includes(reqType));
}

export function canonicalizeFamilyLabel(raw: string): string {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (!trimmed) return '';
  if (/^(?:-|—|–|none|n\/a|nil|null|undefined)$/i.test(trimmed)) return '';
  if (JP_FAMILY_MAP[trimmed]) return JP_FAMILY_MAP[trimmed];
  return trimmed;
}

export function normalizeCardFamilies(rawFamilies: unknown): string[] {
  const rawEntries: string[] = [];
  if (Array.isArray(rawFamilies)) {
    for (const item of rawFamilies) {
      if (typeof item === 'string') rawEntries.push(item);
    }
  } else if (typeof rawFamilies === 'string') {
    rawEntries.push(rawFamilies);
  }

  const result: string[] = [];
  const seenKeys = new Set<string>();

  for (const entry of rawEntries) {
    const parts = entry.split(/[,/・、／]+/);
    for (const part of parts) {
      const canonical = canonicalizeFamilyLabel(part);
      if (!canonical) continue;
      const key = canonical.toLowerCase();
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        result.push(canonical);
      }
    }
  }

  return result;
}

const cardFamiliesCache = new WeakMap<
  object,
  { sig: string; families: string[] }
>();

function getNormalizedCardFamiliesCached(
  card: Partial<BattleSpiritsCard>
): readonly string[] {
  const rawFamilies = card.families;
  const sig = Array.isArray(rawFamilies)
    ? rawFamilies.join('\u0001')
    : String(rawFamilies || '');
  const cached = cardFamiliesCache.get(card);
  if (cached && cached.sig === sig) {
    return cached.families;
  }
  const normalized = normalizeCardFamilies(rawFamilies);
  cardFamiliesCache.set(card, { sig, families: normalized });
  return normalized;
}

export function extractAvailableFamilies(cards: Partial<BattleSpiritsCard>[]): string[] {
  const byKey = new Map<string, string>();
  for (const card of cards) {
    for (const family of getNormalizedCardFamiliesCached(card)) {
      const key = family.toLowerCase();
      if (!byKey.has(key)) {
        byKey.set(key, family);
      }
    }
  }
  return Array.from(byKey.values()).sort((a, b) =>
    a.localeCompare(b, 'en', { sensitivity: 'base' })
  );
}

export function matchesFamilyFilter(
  card: Partial<BattleSpiritsCard>,
  selectedFamily: string | string[] | 'All'
): boolean {
  if (!selectedFamily) return true;
  const cardFamilies = getNormalizedCardFamiliesCached(card);

  if (Array.isArray(selectedFamily)) {
    if (selectedFamily.length === 0) return true;
    if (selectedFamily.some((f) => typeof f === 'string' && f.trim().toLowerCase() === 'all')) {
      return true;
    }
    const targetKeys = selectedFamily
      .map((f) => canonicalizeFamilyLabel(String(f || '')).toLowerCase())
      .filter(Boolean);
    if (targetKeys.length === 0) return false;
    return cardFamilies.some((cf) => targetKeys.includes(cf.toLowerCase()));
  }

  const trimmed = String(selectedFamily).trim();
  if (!trimmed || trimmed.toLowerCase() === 'all') return true;
  const targetCanonical = canonicalizeFamilyLabel(trimmed);
  if (!targetCanonical) return false;
  const targetKey = targetCanonical.toLowerCase();
  return cardFamilies.some((f) => f.toLowerCase() === targetKey);
}

export function normalizeCardCost(rawCost: unknown): number | null {
  if (typeof rawCost === 'number') {
    if (!Number.isFinite(rawCost) || !Number.isInteger(rawCost) || rawCost < 0 || rawCost > 99) {
      return null;
    }
    return rawCost;
  }
  if (typeof rawCost === 'string') {
    const trimmed = rawCost.trim();
    if (!trimmed || !/^\d+$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 99) return null;
    return parsed;
  }
  return null;
}

export function matchesCostBracket(
  card: Partial<BattleSpiritsCard>,
  bracket: FilterState['costBracket']
): boolean {
  if (!bracket) return true;
  const trimmed = String(bracket).trim();
  if (!trimmed || trimmed.toLowerCase() === 'all') return true;
  const cost = normalizeCardCost(card.cost);
  if (cost === null) return false;
  if (trimmed === '10+') return cost >= 10;
  if (/^[0-9]$/.test(trimmed)) {
    return cost === Number.parseInt(trimmed, 10);
  }
  return false;
}

export function normalizeCardForCatalog(card: BattleSpiritsCard): BattleSpiritsCard {
  const normalizedColors = normalizeCardColors(card);
  const normalizedTypes = normalizeCardTypes(card);
  const normalizedFamilies = normalizeCardFamilies(card.families);
  const parsedCost = normalizeCardCost(card.cost);

  const primaryColor: CardColor =
    normalizedColors[0] || normalizeSingleColor(card.color) || 'Red';
  const secondaryColor =
    normalizedColors.length >= 2 ? normalizedColors[1] : undefined;

  const hasManual = Boolean(getManualWikiMapping(card));
  const rawArt = (card.artworkImage || '').trim();
  const artFileParam = extractArtworkFileParam(rawArt);
  const isInvalidArt =
    Boolean(rawArt) &&
    !hasManual &&
    (isPlaceholderArtworkUrl(rawArt) ||
      ((rawArt.startsWith('http') || rawArt.startsWith('/images/') || /[?&]file=/i.test(rawArt)) &&
        isNonCardArtworkUrlOrFile(rawArt)) ||
      (artFileParam && doesFileCardNumberConflict(artFileParam, card.cardNumber)));

  const sanitizedGallery = Array.isArray(card.galleryImages)
    ? card.galleryImages.filter((g) => {
        const u = (g?.url || '').trim();
        if (!u) return false;
        if (isPlaceholderArtworkUrl(u)) return false;
        if ((u.startsWith('http') || u.startsWith('/images/') || /[?&]file=/i.test(u)) && isNonCardArtworkUrlOrFile(u)) {
          return false;
        }
        return true;
      })
    : undefined;

  return {
    ...card,
    color: primaryColor,
    ...(secondaryColor ? { secondaryColor } : { secondaryColor: undefined }),
    colors: normalizedColors.length > 0 ? normalizedColors : undefined,
    type: normalizedTypes[0] || card.type || 'Spirit',
    families: normalizedFamilies,
    cost: parsedCost !== null ? parsedCost : Number.NaN,
    keywords: Array.isArray(card.keywords)
      ? Array.from(
          new Set(card.keywords.map((k) => (typeof k === 'string' ? k.trim() : '')).filter(Boolean))
        )
      : [],
    ...(isInvalidArt
      ? {
          artworkImage: '',
          artworkVerified: false,
          artworkStatus: card.artworkStatus === 'verified' ? 'missing' : (card.artworkStatus || 'missing'),
        }
      : {}),
    ...(Array.isArray(card.galleryImages)
      ? { galleryImages: sanitizedGallery && sanitizedGallery.length > 0 ? sanitizedGallery : undefined }
      : {}),
  };
}

export interface SearchSetIntent {
  exactSetCode?: string;
  paddedSetNum?: string;
  rawDigits?: string;
}

export function resolveSearchSetIntent(
  rawQuery: string,
  knownSetCodes: Set<string>,
  numericSetCodes?: Set<string>
): SearchSetIntent | null {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return null;

  const explicitSetPrefix = /^set\s+/i.test(q);
  const numOnly = q.match(/^(?:set\s*)?(\d{1,4})$/i);
  if (numOnly) {
    const rawDigits = numOnly[1];
    const padded = rawDigits.length <= 2 ? rawDigits.padStart(2, '0') : rawDigits;
    const unpadded = String(Number(rawDigits));
    const exactNumCode = knownSetCodes.has(rawDigits)
      ? rawDigits
      : knownSetCodes.has(padded)
      ? padded
      : knownSetCodes.has(unpadded)
      ? unpadded
      : numericSetCodes?.has(rawDigits)
      ? rawDigits
      : numericSetCodes?.has(padded)
      ? padded
      : undefined;

    if (rawDigits.length <= 2 || exactNumCode || explicitSetPrefix) {
      return {
        ...(exactNumCode ? { exactSetCode: exactNumCode } : {}),
        paddedSetNum: rawDigits.length <= 2 ? padded : rawDigits,
        rawDigits,
      };
    }
  }

const CANONICAL_SET_CODE_RE =
  /^(?:26R(?:BS|SD|CB|EB|DB)\d{1,2}|(?:BS|SD|CBX|CB|BSC|PB|PC)\d{1,3}|RP26(?:-STD)?|PX26(?:-STD)?|RPX26)$/i;

  const stripped = q.replace(/^set\s+/i, '').trim();
  const compact = stripped.replace(/[\s-]+/g, '').toUpperCase();
  const shortCodeMatch = compact.match(/^(BS|SD|CB|BSC|PB|PC|RP|PX)(\d{1})$/);
  const candidate = shortCodeMatch
    ? `${shortCodeMatch[1]}0${shortCodeMatch[2]}`
    : compact;

  if (knownSetCodes.has(candidate) || CANONICAL_SET_CODE_RE.test(candidate)) {
    return { exactSetCode: normalizeSetIdentifier(candidate) || candidate };
  }
  return null;
}

export function getCardNumberPrefix(cardNumber: string): string {
  const m = (cardNumber || '').trim().match(/^([A-Z0-9]+)-/i);
  return m ? normalizeSetIdentifier(m[1]) : '';
}

export function matchesFormatFilter(formats: GameFormat[], filter: FormatFilter): boolean {
  if (filter === 'All') return true;
  if (filter === 'Standard') return formats.includes('Standard');
  return !formats.includes('Standard') && formats.includes('Eternal');
}

export interface CatalogFilterContext {
  knownSetCodes?: Set<string>;
  indexedSetDirectory?: IndexedSetDirectory;
  setLookupByCode?: Map<string, ProductSet>;
  releaseRankBySetCode?: Map<string, number>;
  /** When true and filters.sortBy is 'number' during a text search, strictly sort by Set & Number instead of Relevance. */
  preserveRequestedSort?: boolean;
  precomputedSearchSetIntent?: SearchSetIntent | null;
  precomputedSetQIntent?: SearchSetIntent | null;
  precomputedTargetSetNorm?: string;
  precomputedSetQuery?: string;
  precomputedSetQueryCompact?: string;
  precomputedRaritiesSet?: Set<string> | null;
  precomputedKeywordLower?: string;
  precomputedSearchTrimmed?: string;
  precomputedSearchSetPrefixed?: boolean;
}

export function getCardMemberSetCodes(
  card: Pick<BattleSpiritsCard, 'setCode' | 'originalSetCode' | 'associatedSetCodes'>
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const add = (raw?: string) => {
    if (!raw) return;
    const norm = normalizeSetIdentifier(raw);
    if (!norm || norm === 'BSS01' || seen.has(norm)) return;
    seen.add(norm);
    result.push(norm);
  };
  add(card.setCode);
  add(card.originalSetCode);
  if (Array.isArray(card.associatedSetCodes)) {
    for (const code of card.associatedSetCodes) {
      add(code);
    }
  }
  return result;
}

export function matchesCardSetMembership(
  card: Pick<BattleSpiritsCard, 'setCode' | 'originalSetCode' | 'associatedSetCodes'>,
  setCode: string
): boolean {
  const target = normalizeSetIdentifier(setCode || '');
  if (!target || target === 'BSS01') return false;
  return getCardMemberSetCodes(card).includes(target);
}

function matchesSetIntent(card: BattleSpiritsCard, intent: SearchSetIntent): boolean {
  const cardSetUpper = normalizeSetIdentifier(card.setCode);
  const cardPrefix = getCardNumberPrefix(card.cardNumber);
  if (intent.exactSetCode) {
    const normIntent = normalizeSetIdentifier(intent.exactSetCode);
    if (normIntent === 'TOKENS') return Boolean(card.isToken);
    if (normIntent === 'REVIVAL') return Boolean(card.isRevival);
    if (matchesCardSetMembership(card, normIntent)) {
      return true;
    }
  }
  if (intent.rawDigits && cardSetUpper === intent.rawDigits.toUpperCase()) {
    return true;
  }
  if (intent.paddedSetNum) {
    const endRegex = new RegExp(`(?:^|[^0-9])${intent.paddedSetNum}$`, 'i');
    return (
      cardSetUpper === intent.paddedSetNum ||
      endRegex.test(cardSetUpper) ||
      endRegex.test(cardPrefix)
    );
  }
  return false;
}

function prepareFilterEvaluationContext(
  filters: FilterState,
  baseContext: CatalogFilterContext,
  knownSetCodes: Set<string>
): CatalogFilterContext {
  const numericSetCodes = baseContext.indexedSetDirectory?.numericSetCodes;
  const rawSearch = (filters.search || '').trim();
  const q = rawSearch.toLowerCase();
  const setQ = (filters.setQuery || '').trim().toLowerCase();
  const searchSetIntent =
    baseContext.precomputedSearchSetIntent !== undefined
      ? baseContext.precomputedSearchSetIntent
      : q
      ? resolveSearchSetIntent(q, knownSetCodes, numericSetCodes)
      : null;
  const setQIntent =
    baseContext.precomputedSetQIntent !== undefined
      ? baseContext.precomputedSetQIntent
      : setQ
      ? resolveSearchSetIntent(setQ, knownSetCodes, numericSetCodes)
      : null;

  const normalizedRarities = (filters.rarity || [])
    .map((r) => String(r || '').trim().toUpperCase())
    .filter(Boolean);

  return {
    ...baseContext,
    knownSetCodes,
    precomputedSearchSetIntent: searchSetIntent,
    precomputedSetQIntent: setQIntent,
    precomputedTargetSetNorm:
      filters.setCode !== 'All' ? normalizeSetIdentifier(filters.setCode) : '',
    precomputedSetQuery: setQ,
    precomputedSetQueryCompact: setQ ? setQ.replace(/[\s-]+/g, '') : '',
    precomputedRaritiesSet:
      normalizedRarities.length > 0 ? new Set(normalizedRarities) : null,
    precomputedKeywordLower:
      filters.keyword && filters.keyword !== 'All'
        ? filters.keyword.trim().toLowerCase()
        : '',
    precomputedSearchTrimmed: rawSearch,
    precomputedSearchSetPrefixed: rawSearch ? /^set\s+/i.test(rawSearch) : false,
  };
}

function evaluateCardFiltersAndSearch(
  card: BattleSpiritsCard,
  filters: FilterState,
  context: CatalogFilterContext = {}
): { matched: boolean; searchEval: CardSearchEvaluation } {
  const emptyEval: CardSearchEvaluation = { matched: false, score: 0 };
  if (normalizeSetIdentifier(card.setCode || '') === 'BSS01') {
    return { matched: false, searchEval: emptyEval };
  }

  const formatMatches = matchesFormatFilter(
    Array.isArray(card.formats) ? card.formats : ['Eternal'],
    filters.format
  );
  if (!formatMatches) return { matched: false, searchEval: emptyEval };

  if (filters.version === 'Original' && card.isRevival) {
    return { matched: false, searchEval: emptyEval };
  }
  if (filters.version === 'Revival' && !card.isRevival) {
    return { matched: false, searchEval: emptyEval };
  }

  if (filters.setCode !== 'All') {
    const targetSetNorm =
      context.precomputedTargetSetNorm ?? normalizeSetIdentifier(filters.setCode);
    if (targetSetNorm === 'TOKENS') {
      if (!card.isToken) return { matched: false, searchEval: emptyEval };
    } else if (targetSetNorm === 'REVIVAL') {
      if (!card.isRevival) return { matched: false, searchEval: emptyEval };
    } else if (!matchesCardSetMembership(card, targetSetNorm)) {
      return { matched: false, searchEval: emptyEval };
    }
  }

  const raritiesSet = context.precomputedRaritiesSet;
  if (raritiesSet !== undefined) {
    if (
      raritiesSet !== null &&
      !raritiesSet.has((card.rarity || '').trim().toUpperCase())
    ) {
      return { matched: false, searchEval: emptyEval };
    }
  } else if (filters.rarity && filters.rarity.length > 0) {
    const cardRarity = (card.rarity || '').trim().toUpperCase();
    if (!filters.rarity.some((r) => String(r || '').trim().toUpperCase() === cardRarity)) {
      return { matched: false, searchEval: emptyEval };
    }
  }

  if (
    !matchesCostBracket(card, filters.costBracket) ||
    !matchesTypeFilter(card, filters.type) ||
    !matchesColorFilter(card, filters.color) ||
    !matchesFamilyFilter(card, filters.family)
  ) {
    return { matched: false, searchEval: emptyEval };
  }

  const keywordLower =
    context.precomputedKeywordLower !== undefined
      ? context.precomputedKeywordLower
      : filters.keyword && filters.keyword !== 'All'
      ? filters.keyword.trim().toLowerCase()
      : '';
  if (
    keywordLower &&
    !(card.keywords || []).some((k) => k.trim().toLowerCase() === keywordLower)
  ) {
    return { matched: false, searchEval: emptyEval };
  }

  const knownSetCodes = context.knownSetCodes || new Set<string>(['TOKENS', 'REVIVAL']);
  const numericSetCodes = context.indexedSetDirectory?.numericSetCodes;
  const setLookup = context.setLookupByCode || context.indexedSetDirectory?.byCode;
  const matchedSet = setLookup?.get((card.setCode || '').toUpperCase());

  const setQ =
    context.precomputedSetQuery !== undefined
      ? context.precomputedSetQuery
      : (filters.setQuery || '').trim().toLowerCase();
  if (setQ) {
    const setQCompact =
      context.precomputedSetQueryCompact !== undefined
        ? context.precomputedSetQueryCompact
        : setQ.replace(/[\s-]+/g, '');
    const setQIntent =
      context.precomputedSetQIntent !== undefined
        ? context.precomputedSetQIntent
        : resolveSearchSetIntent(setQ, knownSetCodes, numericSetCodes);
    if (setQIntent) {
      if (!matchesSetIntent(card, setQIntent)) {
        return { matched: false, searchEval: emptyEval };
      }
    } else {
      const indexedMatch =
        matchedSet && context.indexedSetDirectory
          ? matchesIndexedSetQuery(matchedSet, setQ, context.indexedSetDirectory.tokensByCode)
          : false;
      const setHay = `${card.setCode || ''} ${card.setName || ''} ${matchedSet?.jpName || ''} ${matchedSet?.tagline || ''}`.toLowerCase();
      const setHayCompact = setHay.replace(/[\s-]+/g, '');
      if (
        !indexedMatch &&
        !setHay.includes(setQ) &&
        !(setQCompact.length >= 2 && setHayCompact.includes(setQCompact))
      ) {
        return { matched: false, searchEval: emptyEval };
      }
    }
  }

  const rawSearch =
    context.precomputedSearchTrimmed !== undefined
      ? context.precomputedSearchTrimmed
      : (filters.search || '').trim();
  if (!rawSearch) {
    return { matched: true, searchEval: { matched: true, score: 0 } };
  }

  const searchSetIntent =
    context.precomputedSearchSetIntent !== undefined
      ? context.precomputedSearchSetIntent
      : resolveSearchSetIntent(rawSearch, knownSetCodes, numericSetCodes);
  const matchedSetIntent = searchSetIntent ? matchesSetIntent(card, searchSetIntent) : false;

  if (searchSetIntent) {
    if (!matchedSetIntent) {
      // Allow literal card-name matches when query wasn't prefixed with "set "
      const isSetPrefixed =
        context.precomputedSearchSetPrefixed !== undefined
          ? context.precomputedSearchSetPrefixed
          : /^set\s+/i.test(rawSearch);
      if (isSetPrefixed) {
        return { matched: false, searchEval: emptyEval };
      }
    } else {
      const evalWithSet = evaluateCardSearchMatch(card, rawSearch, {
        matchedSet,
        matchedSetIntent: true,
      });
      return { matched: true, searchEval: evalWithSet };
    }
  }

  const searchEval = evaluateCardSearchMatch(card, rawSearch, {
    matchedSet,
    matchedSetIntent: false,
  });

  if (!searchEval.matched) {
    return { matched: false, searchEval: emptyEval };
  }

  return { matched: true, searchEval };
}

export function filterCatalogCards(
  cards: BattleSpiritsCard[],
  filters: FilterState,
  context: CatalogFilterContext = {}
): BattleSpiritsCard[] {
  const knownSetCodes = (() => {
    if (context.knownSetCodes) return context.knownSetCodes;
    const derived = new Set<string>(['TOKENS', 'REVIVAL']);
    for (const c of cards) {
      if (c.setCode) {
        derived.add(c.setCode.trim().toUpperCase());
        const norm = normalizeSetIdentifier(c.setCode);
        if (norm) derived.add(norm);
      }
    }
    return derived;
  })();

  const effectiveContext = prepareFilterEvaluationContext(
    filters,
    context,
    knownSetCodes
  );
  const q = (filters.search || '').trim().toLowerCase();
  const searchSetIntent = effectiveContext.precomputedSearchSetIntent ?? null;
  const setQIntent = effectiveContext.precomputedSetQIntent ?? null;

  const scoredItems: { card: BattleSpiritsCard; score: number }[] = [];
  const seenKeys = new Set<string>();

  for (const card of cards) {
    const res = evaluateCardFiltersAndSearch(card, filters, effectiveContext);
    if (!res.matched) continue;

    const normalizedName = (card.name || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const identityKey = `${buildCompositeCardIdentityKey(card)}|name:${normalizedName}`;
    if (seenKeys.has(identityKey)) continue;
    seenKeys.add(identityKey);

    scoredItems.push({ card, score: res.searchEval.score });
  }

  const getMaxBp = (c: BattleSpiritsCard) =>
    c.levels && c.levels.length > 0 ? c.levels[c.levels.length - 1].bp : 0;

  const targetExactSet =
    filters.setCode !== 'All'
      ? normalizeSetIdentifier(filters.setCode)
      : setQIntent?.exactSetCode || searchSetIntent?.exactSetCode || '';
  const targetPaddedNum = setQIntent?.paddedSetNum || searchSetIntent?.paddedSetNum || '';

  const getNativePriority = (c: BattleSpiritsCard): number => {
    const prefix = getCardNumberPrefix(c.cardNumber);
    const cardSetNorm = normalizeSetIdentifier(c.setCode);
    if (targetExactSet) {
      if (prefix === targetExactSet) return 0;
      if (cardSetNorm === targetExactSet) return 1;
      return 2;
    }
    if (targetPaddedNum) {
      if (prefix === `BS${targetPaddedNum}`) return 0;
      if (new RegExp(`(?:^|[^0-9])${targetPaddedNum}$`, 'i').test(prefix)) return 1;
      return 2;
    }
    return prefix === cardSetNorm ? 0 : 1;
  };

  const getComparableCost = (c: BattleSpiritsCard): number => {
    const parsed = normalizeCardCost(c.cost);
    return parsed !== null ? parsed : Number.MAX_SAFE_INTEGER;
  };

  const releaseRankBySetCode = effectiveContext.releaseRankBySetCode;
  const localReleaseRankCache = new Map<string, number>();
  const getEffectiveSetReleaseRank = (setCodeRaw: string): number => {
    const rawUpper = (setCodeRaw || '').trim().toUpperCase();
    const cached = localReleaseRankCache.get(rawUpper);
    if (cached !== undefined) return cached;
    const normCode = normalizeSetIdentifier(setCodeRaw) || rawUpper;
    if (releaseRankBySetCode) {
      const fromMap = releaseRankBySetCode.get(normCode) ?? releaseRankBySetCode.get(rawUpper);
      if (fromMap !== undefined) {
        localReleaseRankCache.set(rawUpper, fromMap);
        return fromMap;
      }
    }
    const ps =
      effectiveContext.setLookupByCode?.get(normCode) ??
      effectiveContext.setLookupByCode?.get(rawUpper);
    const rank = computeCanonicalSetReleaseRank(normCode || rawUpper, ps);
    localReleaseRankCache.set(rawUpper, rank);
    return rank;
  };

  const useRelevanceRanking =
    q.length > 0 &&
    (filters.sortBy === 'relevance' ||
      (filters.sortBy === 'number' && !effectiveContext.preserveRequestedSort));

  scoredItems.sort((itemA, itemB) => {
    const a = itemA.card;
    const b = itemB.card;

    if (useRelevanceRanking) {
      const scoreDiff = itemB.score - itemA.score;
      if (scoreDiff !== 0) return scoreDiff;
      return (
        (a.isRevival ? 1 : 0) - (b.isRevival ? 1 : 0) ||
        getNativePriority(a) - getNativePriority(b) ||
        a.cardNumber.localeCompare(b.cardNumber)
      );
    }

    if (filters.sortBy === 'newest') {
      const ra = getEffectiveSetReleaseRank(a.setCode);
      const rb = getEffectiveSetReleaseRank(b.setCode);
      return (
        rb - ra ||
        (q.length > 0 ? itemB.score - itemA.score : 0) ||
        getNativePriority(a) - getNativePriority(b) ||
        compareCardNumbersAscending(a.cardNumber, b.cardNumber) ||
        (a.id || '').localeCompare(b.id || '')
      );
    }
    if (filters.sortBy === 'rarity-desc') {
      return (
        (RARITY_RANK[b.rarity] || 0) - (RARITY_RANK[a.rarity] || 0) ||
        (q.length > 0 ? itemB.score - itemA.score : 0) ||
        a.cardNumber.localeCompare(b.cardNumber)
      );
    }
    if (filters.sortBy === 'color') {
      const colorsA = getNormalizedCardColorsCached(a);
      const colorsB = getNormalizedCardColorsCached(b);
      const ca = colorsA[0] ? COLOR_SORT_ORDER[colorsA[0]] || 99 : 99;
      const cb = colorsB[0] ? COLOR_SORT_ORDER[colorsB[0]] || 99 : 99;
      return (
        ca - cb ||
        colorsA.length - colorsB.length ||
        getComparableCost(a) - getComparableCost(b) ||
        a.cardNumber.localeCompare(b.cardNumber)
      );
    }
    if (filters.sortBy === 'cost-asc') {
      return (
        getComparableCost(a) - getComparableCost(b) ||
        (q.length > 0 ? itemB.score - itemA.score : 0) ||
        a.cardNumber.localeCompare(b.cardNumber)
      );
    }
    if (filters.sortBy === 'cost-desc') {
      const ca = normalizeCardCost(a.cost) ?? -1;
      const cb = normalizeCardCost(b.cost) ?? -1;
      return (
        cb - ca ||
        (q.length > 0 ? itemB.score - itemA.score : 0) ||
        a.cardNumber.localeCompare(b.cardNumber)
      );
    }
    if (filters.sortBy === 'bp-desc') {
      return (
        getMaxBp(b) - getMaxBp(a) ||
        (q.length > 0 ? itemB.score - itemA.score : 0) ||
        a.cardNumber.localeCompare(b.cardNumber)
      );
    }
    if (filters.sortBy === 'name') {
      return a.name.localeCompare(b.name) || a.cardNumber.localeCompare(b.cardNumber);
    }
    return getNativePriority(a) - getNativePriority(b) || a.cardNumber.localeCompare(b.cardNumber);
  });

  return scoredItems.map((item) => item.card);
}

export interface ConsolidatedFilterResult {
  /** One representative card per matching canonical card group (matched printing/side if targeted, otherwise canonical oldest Side A). */
  cards: BattleSpiritsCard[];
  /** Canonical group list in sorted order matching `cards`. */
  groups: ConsolidatedCardGroup[];
  /** Maps canonicalId -> matched printing cardId when a non-canonical printing or Side B specifically matched the active search/filter criteria. */
  matchedPrintingIdByCanonicalId: Record<string, string>;
  /** Maps canonicalId -> automatically selected Tensei/Rebirth side ('A' or 'B') for paired cards. */
  matchedSideByCanonicalId: Record<string, TenseiSide>;
}

/**
 * Filters and searches consolidated card groups across ALL printings (and both Side A & Side B
 * for Tensei/Rebirth paired cards).
 * - Searches and facet filters (set, card number, set name, format, rarity, version, type, cost, etc.)
 *   evaluate every printing and both linked sides.
 * - Consolidated/paired cards appear at most once in results (using canonical oldest Side A by default).
 * - If a query or filter matches Side B more strongly (or exclusively) — e.g. searching "Leo-Breaker" or "BS52-007(B)" —
 *   the SAME paired group is returned with Side B automatically selected in `matchedSideByCanonicalId`.
 * - Ties / shared queries / general browsing default cleanly to Side A.
 */
export function filterConsolidatedCatalogCards(
  consolidated: ConsolidatedCatalogResult,
  filters: FilterState,
  context: CatalogFilterContext = {}
): ConsolidatedFilterResult {
  const knownSetCodes = (() => {
    if (context.knownSetCodes) return context.knownSetCodes;
    const derived = new Set<string>(['TOKENS', 'REVIVAL']);
    for (const group of consolidated.groups) {
      for (const p of group.printings) {
        if (p.setCode) {
          derived.add(p.setCode.trim().toUpperCase());
          const norm = normalizeSetIdentifier(p.setCode);
          if (norm) derived.add(norm);
        }
      }
    }
    return derived;
  })();

  const effectiveContext = prepareFilterEvaluationContext(
    filters,
    context,
    knownSetCodes
  );
  const q = (filters.search || '').trim().toLowerCase();
  const searchSetIntent = effectiveContext.precomputedSearchSetIntent ?? null;
  const setQIntent = effectiveContext.precomputedSetQIntent ?? null;

  interface BestPrintingMatch {
    printing: CardPrintingOption;
    score: number;
    specificity: number;
  }

  const evaluateBestPrintingInList = (
    printingList: CardPrintingOption[]
  ): BestPrintingMatch | null => {
    let best: BestPrintingMatch | null = null;

    for (let i = 0; i < printingList.length; i++) {
      const printing = printingList[i];
      const printingCard = printing.card;
      const res = evaluateCardFiltersAndSearch(printingCard, filters, effectiveContext);
      if (!res.matched) continue;

      const pSetNorm = normalizeSetIdentifier(printingCard.setCode);
      let specificity = 0;
      if (filters.setCode !== 'All' && pSetNorm === normalizeSetIdentifier(filters.setCode)) {
        specificity += 100;
      }
      if (setQIntent && matchesSetIntent(printingCard, setQIntent)) {
        specificity += 90;
      }
      if (searchSetIntent && matchesSetIntent(printingCard, searchSetIntent)) {
        specificity += 80;
      }
      if (res.searchEval.tier === 'exact_card_number') {
        specificity += 120;
      } else if (res.searchEval.tier === 'metadata_match') {
        specificity += 40;
      }

      if (
        !best ||
        res.searchEval.score > best.score ||
        (res.searchEval.score === best.score && specificity > best.specificity)
      ) {
        best = {
          printing,
          score: res.searchEval.score,
          specificity,
        };
      }
    }

    return best;
  };

  interface ScoredGroupMatch {
    group: ConsolidatedCardGroup;
    displayCard: BattleSpiritsCard;
    matchedPrintingId?: string;
    matchedSide?: TenseiSide;
    score: number;
  }

  const scoredItems: ScoredGroupMatch[] = [];
  const seenCanonicalIds = new Set<string>();
  const sourceGroups =
    consolidated.pairedCatalogGroups && consolidated.pairedCatalogGroups.length > 0
      ? consolidated.pairedCatalogGroups
      : consolidated.groups;

  for (const group of sourceGroups) {
    if (seenCanonicalIds.has(group.canonicalId)) continue;

    if (!group.tenseiPair) {
      const best = evaluateBestPrintingInList(group.printings);
      if (!best) continue;

      seenCanonicalIds.add(group.canonicalId);
      const matchedPrintingId =
        best.printing.cardId !== group.canonicalId ? best.printing.cardId : undefined;

      scoredItems.push({
        group,
        displayCard: best.printing.card,
        matchedPrintingId,
        score: best.score,
      });
      continue;
    }

    const bestA = evaluateBestPrintingInList(group.tenseiPair.sideAPrintings);
    const bestB = evaluateBestPrintingInList(group.tenseiPair.sideBPrintings);
    if (!bestA && !bestB) continue;

    let chosenSide: TenseiSide = 'A';
    let chosenMatch: BestPrintingMatch;

    if (!bestA && bestB) {
      chosenSide = 'B';
      chosenMatch = bestB;
    } else if (bestA && !bestB) {
      chosenSide = 'A';
      chosenMatch = bestA;
    } else if (bestA && bestB) {
      // Side B wins only when it clearly outscores Side A (beyond small field-length bonuses <= 500)
      // or achieves higher specificity (e.g. exact card number BS52-007(B) or Side B-specific set/metadata)
      const clearScoreLeadB = bestB.score - bestA.score > 500;
      const tiedScoreHigherSpecB =
        Math.abs(bestB.score - bestA.score) <= 500 && bestB.specificity > bestA.specificity;

      if (clearScoreLeadB || tiedScoreHigherSpecB) {
        chosenSide = 'B';
        chosenMatch = bestB;
      } else {
        chosenSide = 'A';
        chosenMatch = bestA;
      }
    } else {
      continue;
    }

    seenCanonicalIds.add(group.canonicalId);
    const matchedPrintingId =
      chosenMatch.printing.cardId !== group.canonicalId
        ? chosenMatch.printing.cardId
        : undefined;

    scoredItems.push({
      group,
      displayCard: chosenMatch.printing.card,
      matchedPrintingId,
      matchedSide: chosenSide,
      score: chosenMatch.score,
    });
  }

  const getMaxBp = (c: BattleSpiritsCard) =>
    c.levels && c.levels.length > 0 ? c.levels[c.levels.length - 1].bp : 0;

  const targetExactSet =
    filters.setCode !== 'All'
      ? normalizeSetIdentifier(filters.setCode)
      : setQIntent?.exactSetCode || searchSetIntent?.exactSetCode || '';
  const targetPaddedNum = setQIntent?.paddedSetNum || searchSetIntent?.paddedSetNum || '';

  const getNativePriority = (c: BattleSpiritsCard): number => {
    const prefix = getCardNumberPrefix(c.cardNumber);
    const cardSetNorm = normalizeSetIdentifier(c.setCode);
    if (targetExactSet) {
      if (prefix === targetExactSet) return 0;
      if (cardSetNorm === targetExactSet) return 1;
      return 2;
    }
    if (targetPaddedNum) {
      if (prefix === `BS${targetPaddedNum}`) return 0;
      if (new RegExp(`(?:^|[^0-9])${targetPaddedNum}$`, 'i').test(prefix)) return 1;
      return 2;
    }
    return prefix === cardSetNorm ? 0 : 1;
  };

  const getComparableCost = (c: BattleSpiritsCard): number => {
    const parsed = normalizeCardCost(c.cost);
    return parsed !== null ? parsed : Number.MAX_SAFE_INTEGER;
  };

  const releaseRankBySetCode = effectiveContext.releaseRankBySetCode;
  const localReleaseRankCache = new Map<string, number>();
  const getEffectiveSetReleaseRank = (setCodeRaw: string): number => {
    const rawUpper = (setCodeRaw || '').trim().toUpperCase();
    const cached = localReleaseRankCache.get(rawUpper);
    if (cached !== undefined) return cached;
    const normCode = normalizeSetIdentifier(setCodeRaw) || rawUpper;
    if (releaseRankBySetCode) {
      const fromMap = releaseRankBySetCode.get(normCode) ?? releaseRankBySetCode.get(rawUpper);
      if (fromMap !== undefined) {
        localReleaseRankCache.set(rawUpper, fromMap);
        return fromMap;
      }
    }
    const ps =
      effectiveContext.setLookupByCode?.get(normCode) ??
      effectiveContext.setLookupByCode?.get(rawUpper);
    const rank = computeCanonicalSetReleaseRank(normCode || rawUpper, ps);
    localReleaseRankCache.set(rawUpper, rank);
    return rank;
  };

  const useRelevanceRanking =
    q.length > 0 &&
    (filters.sortBy === 'relevance' ||
      (filters.sortBy === 'number' && !effectiveContext.preserveRequestedSort));

  scoredItems.sort((itemA, itemB) => {
    const a = itemA.displayCard;
    const b = itemB.displayCard;

    if (useRelevanceRanking) {
      const scoreDiff = itemB.score - itemA.score;
      if (scoreDiff !== 0) return scoreDiff;
      return (
        (a.isRevival ? 1 : 0) - (b.isRevival ? 1 : 0) ||
        getNativePriority(a) - getNativePriority(b) ||
        compareCardNumbersAscending(a.cardNumber, b.cardNumber) ||
        (a.id || '').localeCompare(b.id || '')
      );
    }

    if (filters.sortBy === 'newest') {
      const ra = getEffectiveSetReleaseRank(a.setCode);
      const rb = getEffectiveSetReleaseRank(b.setCode);
      return (
        rb - ra ||
        (q.length > 0 ? itemB.score - itemA.score : 0) ||
        getNativePriority(a) - getNativePriority(b) ||
        compareCardNumbersAscending(a.cardNumber, b.cardNumber) ||
        (a.id || '').localeCompare(b.id || '')
      );
    }
    if (filters.sortBy === 'rarity-desc') {
      return (
        (RARITY_RANK[b.rarity] || 0) - (RARITY_RANK[a.rarity] || 0) ||
        (q.length > 0 ? itemB.score - itemA.score : 0) ||
        compareCardNumbersAscending(a.cardNumber, b.cardNumber) ||
        (a.id || '').localeCompare(b.id || '')
      );
    }
    if (filters.sortBy === 'color') {
      const colorsA = getNormalizedCardColorsCached(a);
      const colorsB = getNormalizedCardColorsCached(b);
      const ca = colorsA[0] ? COLOR_SORT_ORDER[colorsA[0]] || 99 : 99;
      const cb = colorsB[0] ? COLOR_SORT_ORDER[colorsB[0]] || 99 : 99;
      return (
        ca - cb ||
        colorsA.length - colorsB.length ||
        getComparableCost(a) - getComparableCost(b) ||
        compareCardNumbersAscending(a.cardNumber, b.cardNumber) ||
        (a.id || '').localeCompare(b.id || '')
      );
    }
    if (filters.sortBy === 'cost-asc') {
      return (
        getComparableCost(a) - getComparableCost(b) ||
        (q.length > 0 ? itemB.score - itemA.score : 0) ||
        compareCardNumbersAscending(a.cardNumber, b.cardNumber) ||
        (a.id || '').localeCompare(b.id || '')
      );
    }
    if (filters.sortBy === 'cost-desc') {
      const ca = normalizeCardCost(a.cost) ?? -1;
      const cb = normalizeCardCost(b.cost) ?? -1;
      return (
        cb - ca ||
        (q.length > 0 ? itemB.score - itemA.score : 0) ||
        compareCardNumbersAscending(a.cardNumber, b.cardNumber) ||
        (a.id || '').localeCompare(b.id || '')
      );
    }
    if (filters.sortBy === 'bp-desc') {
      return (
        getMaxBp(b) - getMaxBp(a) ||
        (q.length > 0 ? itemB.score - itemA.score : 0) ||
        compareCardNumbersAscending(a.cardNumber, b.cardNumber) ||
        (a.id || '').localeCompare(b.id || '')
      );
    }
    if (filters.sortBy === 'name') {
      return (
        a.name.localeCompare(b.name) ||
        compareCardNumbersAscending(a.cardNumber, b.cardNumber) ||
        (a.id || '').localeCompare(b.id || '')
      );
    }
    return (
      getNativePriority(a) - getNativePriority(b) ||
      compareCardNumbersAscending(a.cardNumber, b.cardNumber) ||
      (a.id || '').localeCompare(b.id || '')
    );
  });

  const matchedPrintingIdByCanonicalId: Record<string, string> = {};
  const matchedSideByCanonicalId: Record<string, TenseiSide> = {};
  for (const item of scoredItems) {
    if (item.matchedPrintingId) {
      matchedPrintingIdByCanonicalId[item.group.canonicalId] = item.matchedPrintingId;
    }
    if (item.matchedSide) {
      matchedSideByCanonicalId[item.group.canonicalId] = item.matchedSide;
    }
  }

  return {
    cards: scoredItems.map((item) => item.displayCard),
    groups: scoredItems.map((item) => item.group),
    matchedPrintingIdByCanonicalId,
    matchedSideByCanonicalId,
  };
}

export { evaluateCardSearchMatch, scoreCardSearchMatch } from './cardSearch.ts';
