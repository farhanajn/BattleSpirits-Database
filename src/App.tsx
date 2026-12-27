import React, { Suspense, lazy, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  Search,
  SlidersHorizontal,
  Layers,
  Grid,
  X,
  Loader2,
  Share2,
  AlertTriangle,
  Ban,
  Settings,
  Database,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import {
  BATTLE_SPIRITS_CARDS,
  PRESET_DECKS,
  PRODUCT_SETS,
} from './data/cards';
import { ALL_COLORS, COLOR_META } from './data/theme';
import {
  BattleSpiritsCard,
  CardColor,
  CardRarity,
  CardType,
  ColorFilter,
  Deck,
  DeckEntry,
  FilterState,
  FormatFilter,
  GameFormat,
  ProductSet,
  SortOption,
} from './types/card';
import { SymbolIcon } from './components/SymbolIcon';
import { CardThumbnail } from './components/CardThumbnail';
import { CatalogMenuView } from './components/CatalogMenuView';
import { SearchCardGrid } from './components/SearchCardGrid';
import { UnifiedSetMatchesPanel } from './components/UnifiedSetMatchesPanel';
import { ErrorBoundary } from './components/ErrorBoundary';
import { OfflineIndicator } from './components/PWAControls';
import { AppLogo } from './components/AppLogo';
import {
  UNIFIED_SEARCH_PLACEHOLDER,
  computeCardCountsBySetCode,
  matchSetsForUnifiedQuery,
  parseUnifiedSearchUrlParams,
} from './utils/unifiedSearch';

async function loadModuleWithRetry<T>(loader: () => Promise<T>, retries = 1): Promise<T> {
  try {
    return await loader();
  } catch (err) {
    if (retries <= 0) throw err;
    await new Promise((resolve) => setTimeout(resolve, 400));
    return loadModuleWithRetry(loader, retries - 1);
  }
}

const loadFilterSheetModule = () => loadModuleWithRetry(() => import('./components/FilterSheet'));
const loadCardDetailSheetModule = () =>
  loadModuleWithRetry(() => import('./components/CardDetailSheet'));
const loadDeckBuilderViewModule = () =>
  loadModuleWithRetry(() => import('./components/DeckBuilderView'));
const loadSettingsViewModule = () => loadModuleWithRetry(() => import('./components/SettingsView'));

const FilterControls = lazy(() =>
  loadFilterSheetModule().then((m) => ({ default: m.FilterControls }))
);
const FilterSheet = lazy(() =>
  loadFilterSheetModule().then((m) => ({ default: m.FilterSheet }))
);
const CardDetailSheet = lazy(() =>
  loadCardDetailSheetModule().then((m) => ({ default: m.CardDetailSheet }))
);
const DeckBuilderView = lazy(() =>
  loadDeckBuilderViewModule().then((m) => ({ default: m.DeckBuilderView }))
);
const SettingsView = lazy(() =>
  loadSettingsViewModule().then((m) => ({ default: m.SettingsView }))
);
import {
  isBrowserOffline,
  isCloudWriteCooldownActive,
  isFirestoreOfflineError,
  isFirestorePermissionError,
  isFirestoreQuotaError,
  markCloudQuotaExhausted,
} from './utils/firestoreQuota';
import { getMaxCardCopies, isTokenCard } from './utils/cardRules';
import {
  aggregateDeckEntries,
  applyDeckQtyUpdate,
  formatBlockedPreservedDeckMessage,
  getCardFormatLegality,
  inspectDecksCloudSyncLimits,
  mergeCloudLibraryWithLocalDecks,
  removeIllegalDeckCards,
  removePreservedDeckEntry,
  resolveAmbiguousDeckEntryWithOutcome,
  resolveDeckEntries,
  resolveDeckEntryCard,
  resolveSharedDeckPayload,
  stripKnownTokenEntries,
  verifyPersistableSharedDeckResolution,
  type AmbiguousDeckResolutionOutcome,
  type CloudSyncLibraryLimitReport,
  type DeckCardResolutionCatalog,
  type DeckQtyUpdateResult,
  type DirectIdCollisionEntry,
  type LegacyIdAliasEntry,
  type RemoveIllegalDeckCardsResult,
  type RemovePreservedDeckEntryResult,
  type RemovePreservedDeckEntryTarget,
  type ResolvedDeckSummary,
  type ResolvedSharedDeckResult,
  type SharedDeckEntryResolution,
} from './utils/deckCardResolution';
import { decodeSharedDeck, SharedDeckPayload } from './utils/deckShare';
import {
  buildPersistableSharedDeckEntries,
  compactCardNumber,
  normalizeCardName,
  normalizeCardNumber,
} from './utils/decklistImport';
import {
  areSameCardIdentity,
  buildCompositeCardIdentityKey,
  getCardVersionVariantKey,
  isSyntheticCardNumber,
} from './utils/cardIdentity';
import {
  isStaleSoulMagicHydration,
  loadOfflineSnapshot,
  saveOfflineCards,
  saveOfflineMeta,
} from './utils/offlineCardStore';
import {
  evaluateCardCompleteness,
  extractArtworkFileParam,
  hasJapaneseOnlyEffects,
  isPlaceholderArtworkUrl,
  sanitizeEffectsArray,
} from './utils/cardCompletion';
import {
  getManualWikiMapping,
  resolveManualMappingArtworkUrl,
} from './utils/ManualWikiMapping';
import {
  buildWikiImageUrl,
  doesFileCardNumberConflict,
  isNonCardArtworkUrlOrFile,
} from './utils/wikiImageClient';
import { clearAdminVerificationCache, useAdmin } from './hooks/useAdmin';
import {
  DEFAULT_FEATURED_MODE,
  FeaturedCardsMode,
} from './utils/featuredCards';
import {
  readCachedSharedFeaturedConfig,
  subscribeToLocalSharedFeaturedConfig,
} from './utils/featuredConfigCache';
import {
  loadFastCachedSets,
  normalizeSetIdentifier,
  saveFastCachedSets,
  sortSetsForFilterDropdown,
  synchronizeAndIndexSets,
} from './utils/setMetadataSync';
import {
  consolidateCatalogCards,
  consolidateWikiPreviewCards,
  normalizeReprintBaseName,
} from './utils/reprintConsolidation';
import { computeCanonicalSetReleaseRank } from './utils/setChronology';
import {
  COST_BRACKET_OPTIONS,
  extractAvailableFamilies,
  filterConsolidatedCatalogCards,
  getCardNumberPrefix,
  INITIAL_FILTER_STATE,
  matchesFormatFilter,
  normalizeCardColors,
  normalizeCardCost,
  normalizeCardFamilies,
  normalizeCardForCatalog,
  normalizeCardTypes,
  resolveSearchSetIntent,
  scoreCardSearchMatch,
} from './utils/cardFilterNormalization';

type AppTab = 'catalog' | 'search' | 'decks' | 'settings';

type CardRestrictionValue = NonNullable<BattleSpiritsCard['restriction']>;

interface BanListSnapshot {
  effectiveDate?: string;
  byCardNumber: Record<string, CardRestrictionValue>;
  byName: Record<string, CardRestrictionValue>;
}

const INITIAL_FILTERS: FilterState = INITIAL_FILTER_STATE;

const VALID_TABS: AppTab[] = ['catalog', 'search', 'decks', 'settings'];
const VALID_FORMATS: FormatFilter[] = ['All', 'Standard', 'Eternal'];
const VALID_VERSIONS: FilterState['version'][] = ['All', 'Original', 'Revival'];
const VALID_COLORS: ColorFilter[] = [
  'All',
  'Multicolor',
  'Red',
  'Purple',
  'Green',
  'White',
  'Yellow',
  'Blue',
];
const VALID_TYPES: CardType[] = [
  'Spirit',
  'Ultimate',
  'Brave',
  'Nexus',
  'Magic',
];
const VALID_RARITIES: CardRarity[] = [
  'C',
  'U',
  'R',
  'M',
  'X',
  'XX',
  'CX',
  'NX',
  'AX',
  'TX',
  'TR',
  'TC',
  'TP',
  'XV',
  'PB',
  'CP',
  'P',
];
const VALID_COSTS: readonly FilterState['costBracket'][] = COST_BRACKET_OPTIONS;
const VALID_SORTS: SortOption[] = [
  'relevance',
  'number',
  'newest',
  'rarity-desc',
  'color',
  'cost-asc',
  'cost-desc',
  'bp-desc',
  'name',
];

function computeSetReleaseRank(s: ProductSet, idx: number, total: number): number {
  return computeCanonicalSetReleaseRank(s.setCode, s, Math.max(0, total - idx));
}

export function normalizeSetCodeForClient(rawCode: string): string {
  return normalizeSetIdentifier(rawCode);
}

function parseStateFromUrl(): {
  tab: AppTab;
  filters: FilterState;
  sharedDeck: SharedDeckPayload | null;
} {
  if (typeof window === 'undefined') {
    return { tab: 'catalog', filters: INITIAL_FILTERS, sharedDeck: null };
  }
  const params = new URLSearchParams(window.location.search);
  const rawShare = params.get('share');
  const sharedDeck = rawShare ? decodeSharedDeck(rawShare) : null;

  const rawTabParam = params.get('tab');
  const mappedTab = rawTabParam === 'rules' ? 'settings' : (rawTabParam as AppTab | null);
  const tab: AppTab =
    mappedTab && VALID_TABS.includes(mappedTab)
      ? mappedTab
      : sharedDeck
      ? 'decks'
      : 'catalog';

  const rawFmt = params.get('fmt') as FormatFilter | null;
  const rawVer = params.get('ver') as FilterState['version'] | null;
  const rawColor = params.get('color') as ColorFilter | null;
  const rawType = params.get('type');
  const rawRarity = params.get('rarity');
  const rawCost = params.get('cost') as FilterState['costBracket'] | null;
  const rawSort = params.get('sort') as SortOption | null;

  const parsedTypes = rawType
    ? rawType
        .split(',')
        .map((t) => t.trim())
        .filter((t): t is CardType => VALID_TYPES.includes(t as CardType))
    : [];
  const parsedRarities = rawRarity
    ? rawRarity
        .split(',')
        .map((r) => r.trim())
        .filter((r): r is CardRarity => VALID_RARITIES.includes(r as CardRarity))
    : [];

  const { search: rawSearch, setQuery: rawSetQuery } = parseUnifiedSearchUrlParams(params);
  const resolvedSort: SortOption =
    rawSort && VALID_SORTS.includes(rawSort)
      ? rawSort
      : rawSearch.trim()
      ? 'relevance'
      : 'newest';

  return {
    tab,
    sharedDeck,
    filters: {
      search: rawSearch,
      setQuery: rawSetQuery,
      format: rawFmt && VALID_FORMATS.includes(rawFmt) ? rawFmt : 'All',
      version: rawVer && VALID_VERSIONS.includes(rawVer) ? rawVer : 'All',
      color: rawColor && VALID_COLORS.includes(rawColor) ? rawColor : 'All',
      type: parsedTypes,
      family: params.get('fam')?.trim() || 'All',
      rarity: parsedRarities,
      setCode: (() => {
        const rawSetParam = (params.get('set') || '').trim();
        if (!rawSetParam || rawSetParam.toLowerCase() === 'all') return 'All';
        return normalizeSetIdentifier(rawSetParam) || 'All';
      })(),
      costBracket: rawCost && VALID_COSTS.includes(rawCost) ? rawCost : 'All',
      keyword: params.get('kw') || 'All',
      sortBy: resolvedSort,
    },
  };
}

function buildUrlSearch(tab: AppTab, filters: FilterState): string {
  const params = new URLSearchParams();
  if (tab !== 'catalog') params.set('tab', tab);
  if (filters.format !== 'All') params.set('fmt', filters.format);
  if (filters.version !== 'All') params.set('ver', filters.version);
  if (filters.color !== 'All') params.set('color', filters.color);
  if (filters.type.length > 0) params.set('type', filters.type.join(','));
  if (filters.family !== 'All') params.set('fam', filters.family);
  if (filters.rarity.length > 0) params.set('rarity', filters.rarity.join(','));
  if (filters.setCode !== 'All') params.set('set', filters.setCode);
  if (filters.costBracket !== 'All') params.set('cost', filters.costBracket);
  if (filters.keyword !== 'All') params.set('kw', filters.keyword);
  const defaultSortForQuery: SortOption = filters.search.trim() ? 'relevance' : 'newest';
  if (filters.sortBy !== defaultSortForQuery) params.set('sort', filters.sortBy);
  if (filters.setQuery) params.set('setq', filters.setQuery);
  if (filters.search) params.set('q', filters.search);
  const str = params.toString();
  return str ? `?${str}` : '';
}

const STORAGE_DECKS_KEY = 'bsdatabase_decks_v1';
const STORAGE_ACTIVE_DECK_KEY = 'bsdatabase_active_deck_v1';
const STORAGE_WIKI_CARDS_KEY = 'bsdatabase_wiki_cards_v5';
const BUNDLED_CARD_ID_SET = new Set(BATTLE_SPIRITS_CARDS.map((c) => c.id));
const BUNDLED_CARD_BY_ID = new Map(BATTLE_SPIRITS_CARDS.map((c) => [c.id, c]));

function normalizeBanName(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\u2018\u2019`´]/g, "'")
    .replace(/\s*\(revival\)\s*/gi, '')
    .replace(/\s+/g, ' ');
}

function resolveBanRestriction(
  card: BattleSpiritsCard,
  banList: BanListSnapshot | null
): BattleSpiritsCard['restriction'] {
  if (!banList) return card.restriction || 'Unlimited';
  const codeKey = normalizeCardNumber(card.cardNumber || '');
  if (codeKey && banList.byCardNumber[codeKey]) {
    return banList.byCardNumber[codeKey];
  }
  const compactKey = compactCardNumber(card.cardNumber || '');
  if (compactKey && banList.byCardNumber[compactKey]) {
    return banList.byCardNumber[compactKey];
  }
  const nameKey = normalizeBanName(card.name || '');
  if (nameKey) {
    const verKey = `${nameKey}|${card.isRevival ? 'rv' : 'orig'}`;
    if (banList.byName[verKey]) return banList.byName[verKey];
    if (banList.byName[nameKey]) return banList.byName[nameKey];
  }
  return card.restriction || 'Unlimited';
}

function sanitizeCardTextTemplates(card: BattleSpiritsCard): BattleSpiritsCard {
  const cleanStr = (s: string) =>
    s
      .replace(/SuAdcon\s+([^\]\n]+)/gi, '[Summon/Advent Condition: $1]')
      .replace(/\bSumcon\s+([^\]\n]+)/gi, '[Summon Condition: $1]');

  const safeEffects = Array.isArray(card.effects) ? card.effects : [];
  const hasDirtyEffect = safeEffects.some((e) =>
    /\b(?:SuAdcon|Sumcon)\b/i.test(`${e?.timing || ''} ${e?.text || ''}`)
  );
  if (!hasDirtyEffect) return safeEffects === card.effects ? card : { ...card, effects: safeEffects };

  let extractedSummon = card.summonCondition;
  const cleanedEffects = card.effects.map((e) => {
    const nextText = cleanStr(e.text);
    const nextTiming = cleanStr(e.timing);
    if (!extractedSummon) {
      const m = `${nextTiming}\n${nextText}`.match(
        /\[(?:Summon(?:\/Advent)?|Advent)\s+Condition:\s*([^\]]+)\]/i
      );
      if (m) extractedSummon = m[1].trim();
    }
    return { timing: nextTiming, text: nextText };
  });

  return {
    ...card,
    effects: cleanedEffects,
    summonCondition: extractedSummon,
  };
}

export function shouldHydrateCardDetail(card: BattleSpiritsCard): boolean {
  return (
    !card.isWikiLoaded ||
    card.completionStatus === 'incomplete' ||
    (card.completionStatus === 'partial' && card.effectStatus === 'missing') ||
    (Boolean(card.isWikiLoaded) && isStaleSoulMagicHydration(card))
  );
}

export function mergeCardsIntoMap(
  prev: Record<string, BattleSpiritsCard>,
  incomingCards: BattleSpiritsCard[],
  options?: {
    banList?: BanListSnapshot | null;
    forceRevival?: boolean;
    forceToken?: boolean;
    preferExisting?: boolean;
    preserveSetCode?: boolean;
  }
): { next: Record<string, BattleSpiritsCard>; addedCount: number } {
  const next: Record<string, BattleSpiritsCard> = {};
  for (const [mapKey, existing] of Object.entries(prev)) {
    if (!existing) continue;
    const canonicalKey = existing.id || mapKey;
    if (!next[canonicalKey]) {
      next[canonicalKey] =
        existing.id === canonicalKey ? existing : { ...existing, id: canonicalKey };
    }
  }
  const keyToId = new Map<string, string>();
  const productSetByCode = new Map(
    PRODUCT_SETS.map((s) => [normalizeSetCodeForClient(s.setCode), s])
  );

  const indexCard = (c: BattleSpiritsCard) => {
    const compKey = `comp:${buildCompositeCardIdentityKey(c)}`;
    if (!keyToId.has(compKey)) keyToId.set(compKey, c.id);

    const ver = getCardVersionVariantKey(c);
    const normNum = normalizeCardNumber(c.cardNumber || '');
    const compactNum = compactCardNumber(c.cardNumber || '');
    const normSet = normalizeSetCodeForClient(c.setCode || '');
    if (!isSyntheticCardNumber(normNum) && compactNum) {
      if (normSet) {
        const setNumKey = `num:${compactNum}|${normSet}|${ver}`;
        if (!keyToId.has(setNumKey)) keyToId.set(setNumKey, c.id);
      }
      const nk = `num:${compactNum}|${ver}`;
      if (!keyToId.has(nk)) keyToId.set(nk, c.id);
    }
    const cleanName = normalizeCardName(c.name || '').replace(/\s*\(revival\)\s*$/i, '');
    if (cleanName && normSet) {
      const setNmKey = `name:${cleanName}|${normSet}|${ver}`;
      if (!keyToId.has(setNmKey)) keyToId.set(setNmKey, c.id);
    }
    if (!c.isRevival && c.wikiTitle && normSet) {
      const wkKey = `wiki:${c.wikiTitle.trim().toLowerCase()}|${normSet}|${ver}`;
      if (!keyToId.has(wkKey)) keyToId.set(wkKey, c.id);
    }
  };

  for (const b of BATTLE_SPIRITS_CARDS) indexCard(b);
  for (const existing of Object.values(next)) indexCard(existing);

  let addedCount = 0;

  for (const rawCard of incomingCards) {
    let c = sanitizeCardTextTemplates(rawCard);
    const isRev = options?.forceRevival ?? Boolean(c.isRevival);
    const normNum = normalizeCardNumber(c.cardNumber || '');
    const compactNum = compactCardNumber(c.cardNumber || '');
    const cleanName = normalizeCardName(c.name || '').replace(/\s*\(revival\)\s*$/i, '');
    let normSet = normalizeSetCodeForClient(c.setCode || '');

    // Self-heal cross-set Booster reprint attribution ONLY when setCode is unset/placeholder
    const prefix = getCardNumberPrefix(c.cardNumber || '');
    const cardIdEncodesSet =
      Boolean(normSet) && (c.id || '').toUpperCase().startsWith(`${normSet}-`);
    if (
      !options?.preserveSetCode &&
      !cardIdEncodesSet &&
      prefix &&
      prefix !== normSet &&
      !isRev
    ) {
      const curSet = productSetByCode.get(normSet);
      const prefixSet = productSetByCode.get(prefix);
      if (
        prefixSet &&
        (!normSet || normSet === 'WIKI' || !curSet) &&
        (prefixSet.category === 'Booster' ||
          prefixSet.category === 'Standard Booster' ||
          prefixSet.category === 'Standard Starter')
      ) {
        c = {
          ...c,
          setCode: prefixSet.setCode,
          setName: prefixSet.name,
          blockIcon: prefixSet.blockLabel || c.blockIcon,
          formats: prefixSet.formats.length > 0 ? prefixSet.formats : c.formats,
        };
        normSet = normalizeSetCodeForClient(prefixSet.setCode);
      }
    }

    const candidateForIdentity: BattleSpiritsCard = { ...c, isRevival: isRev };
    const ver = getCardVersionVariantKey(candidateForIdentity);
    const compKey = `comp:${buildCompositeCardIdentityKey(candidateForIdentity)}`;
    const isCompatibleCandidateRecord = (existingRec: BattleSpiritsCard): boolean =>
      areSameCardIdentity(existingRec, candidateForIdentity) &&
      (normalizeReprintBaseName(existingRec.name) ===
        normalizeReprintBaseName(candidateForIdentity.name) ||
        (existingRec.type === candidateForIdentity.type &&
          existingRec.cost === candidateForIdentity.cost));

    const compTarget = keyToId.get(compKey);
    let targetId: string | undefined = undefined;
    if (compTarget) {
      const existingComp = next[compTarget];
      if (!existingComp || isCompatibleCandidateRecord(existingComp)) {
        targetId = compTarget;
      }
    }

    if (!targetId && next[c.id]) {
      if (isCompatibleCandidateRecord(next[c.id])) {
        targetId = c.id;
      } else {
        const suffix = (normSet || 'ALT').toLowerCase().replace(/[^a-z0-9-]+/g, '-');
        let candidateId = `${c.id}-${suffix}`;
        let counter = 2;
        while (
          next[candidateId] &&
          !isCompatibleCandidateRecord(next[candidateId])
        ) {
          candidateId = `${c.id}-${suffix}-${counter++}`;
        }
        c = { ...c, id: candidateId };
        targetId = next[candidateId] ? candidateId : undefined;
      }
    }

    if (!targetId && !isSyntheticCardNumber(normNum) && compactNum) {
      if (normSet) {
        const numTarget = keyToId.get(`num:${compactNum}|${normSet}|${ver}`);
        if (numTarget) {
          const existingNum = next[numTarget];
          if (!existingNum || isCompatibleCandidateRecord(existingNum)) {
            targetId = numTarget;
          }
        }
      }
      if (!targetId) {
        const genericNumTarget = keyToId.get(`num:${compactNum}|${ver}`);
        if (genericNumTarget) {
          const existingCandidate =
            next[genericNumTarget] ||
            BATTLE_SPIRITS_CARDS.find((b) => b.id === genericNumTarget);
          if (existingCandidate && isCompatibleCandidateRecord(existingCandidate)) {
            targetId = genericNumTarget;
          }
        }
      }
    }

    if (!targetId && !isRev && c.wikiTitle && normSet && isSyntheticCardNumber(normNum)) {
      const wkTarget = keyToId.get(`wiki:${c.wikiTitle.trim().toLowerCase()}|${normSet}|${ver}`);
      if (wkTarget) {
        const existingCandidate =
          next[wkTarget] || BATTLE_SPIRITS_CARDS.find((b) => b.id === wkTarget);
        if (!existingCandidate || areSameCardIdentity(existingCandidate, candidateForIdentity)) {
          targetId = wkTarget;
        }
      }
    }
    if (!targetId && cleanName && normSet && isSyntheticCardNumber(normNum)) {
      const nmTarget = keyToId.get(`name:${cleanName}|${normSet}|${ver}`);
      if (nmTarget) {
        const existingCandidate =
          next[nmTarget] || BATTLE_SPIRITS_CARDS.find((b) => b.id === nmTarget);
        if (!existingCandidate || areSameCardIdentity(existingCandidate, candidateForIdentity)) {
          targetId = nmTarget;
        }
      }
    }
    if (!targetId) targetId = c.id;

    const existing = next[targetId];
    if (!existing) addedCount++;

    const incomingRepairedNewer = Boolean(
      c.lastRepairedAt &&
        (!existing?.lastRepairedAt || c.lastRepairedAt > existing.lastRepairedAt)
    );
    const incomingIsStaleSoulMagic = Boolean(
      c.isWikiLoaded && isStaleSoulMagicHydration(c)
    );
    const existingIsStaleSoulMagic = Boolean(
      existing?.isWikiLoaded && isStaleSoulMagicHydration(existing)
    );
    const incomingHydratesExisting = Boolean(
      existing && !existing.isWikiLoaded && c.isWikiLoaded && !incomingIsStaleSoulMagic
    );
    const incomingFixesStaleExisting = Boolean(
      existingIsStaleSoulMagic && c.isWikiLoaded && !incomingIsStaleSoulMagic
    );
    const incomingCompletesExisting = Boolean(
      existing &&
        existing.completionStatus !== 'complete' &&
        c.completionStatus === 'complete' &&
        !incomingIsStaleSoulMagic
    );
    const existingHasEnglishWiki = Boolean(
      existing?.isWikiLoaded &&
        !existingIsStaleSoulMagic &&
        !hasJapaneseOnlyEffects(existing.effects)
    );
    const incomingIsUnhydratedJp = Boolean(
      !c.isWikiLoaded && hasJapaneseOnlyEffects(c.effects)
    );
    const useExistingAsPrimary = Boolean(
      existing &&
        !incomingRepairedNewer &&
        !incomingFixesStaleExisting &&
        (incomingIsStaleSoulMagic ||
          (incomingIsUnhydratedJp && existingHasEnglishWiki) ||
          (options?.preferExisting &&
            !incomingHydratesExisting &&
            !incomingCompletesExisting))
    );
    const primary = useExistingAsPrimary ? existing! : c;
    const secondary = useExistingAsPrimary ? c : existing;

    const primaryColors = normalizeCardColors(primary);
    const secondaryColors = secondary ? normalizeCardColors(secondary) : [];
    const finalColors = primaryColors.length > 0 ? primaryColors : secondaryColors;

    const primaryTypes = normalizeCardTypes(primary);
    const secondaryTypes = secondary ? normalizeCardTypes(secondary) : [];
    const finalType = primaryTypes[0] || secondaryTypes[0] || primary.type || secondary?.type || 'Spirit';

    const primaryFamilies = normalizeCardFamilies(primary.families);
    const secondaryFamilies = secondary ? normalizeCardFamilies(secondary.families) : [];
    const finalFamilies = primaryFamilies.length > 0 ? primaryFamilies : secondaryFamilies;

    const primaryCost = normalizeCardCost(primary.cost);
    const secondaryCost = secondary ? normalizeCardCost(secondary.cost) : null;
    const finalCost =
      !primary.isWikiLoaded &&
      primaryCost === 0 &&
      secondary?.isWikiLoaded &&
      secondaryCost !== null &&
      secondaryCost > 0
        ? secondaryCost
        : primaryCost !== null
        ? primaryCost
        : secondaryCost !== null
        ? secondaryCost
        : Number.NaN;

    const primaryCleanEffects = sanitizeEffectsArray(primary.effects);
    const secondaryCleanEffects = secondary ? sanitizeEffectsArray(secondary.effects) : [];
    const mergedEffects =
      primaryCleanEffects.length > 0 ? primaryCleanEffects : secondaryCleanEffects;

    const isUsableArtUrl = (rawArt?: string | null, status?: BattleSpiritsCard['artworkStatus']) => {
      const clean = (rawArt || '').trim();
      if (!clean || status === 'broken') return false;
      if (isPlaceholderArtworkUrl(clean)) return false;
      if ((clean.startsWith('http') || clean.startsWith('/images/') || /[?&]file=/i.test(clean)) && isNonCardArtworkUrlOrFile(clean)) {
        return false;
      }
      const fParam = extractArtworkFileParam(clean);
      if (fParam && doesFileCardNumberConflict(fParam, primary.cardNumber || secondary?.cardNumber)) {
        return false;
      }
      return true;
    };
    const filterGallery = (list?: BattleSpiritsCard['galleryImages']) =>
      Array.isArray(list)
        ? list.filter((g) => g?.url && !isPlaceholderArtworkUrl(g.url) && (!(/[?&]file=/i.test(g.url) || g.url.startsWith('http') || g.url.startsWith('/images/')) || !isNonCardArtworkUrlOrFile(g.url)))
        : [];

    const primaryArtUsable = isUsableArtUrl(primary.artworkImage, primary.artworkStatus);
    const secondaryArtUsable = Boolean(secondary && isUsableArtUrl(secondary.artworkImage, secondary.artworkStatus));
    const primaryArtVerified =
      primaryArtUsable && Boolean(primary.artworkVerified || primary.artworkStatus === 'verified');
    const secondaryArtVerified =
      secondaryArtUsable && Boolean(secondary?.artworkVerified || secondary?.artworkStatus === 'verified');
    const pickedSecondaryArt = Boolean(
      (!primaryArtVerified && secondaryArtVerified && secondaryArtUsable) ||
        (!primaryArtUsable && secondaryArtUsable)
    );
    const preferredRawArtwork = pickedSecondaryArt
      ? secondary?.artworkImage || ''
      : primaryArtUsable
      ? primary.artworkImage
      : '';

    const primaryCleanGallery = filterGallery(primary.galleryImages);
    const secondaryCleanGallery = filterGallery(secondary?.galleryImages);

    const merged: BattleSpiritsCard = {
      ...(secondary || {}),
      ...primary,
      id: targetId,
      name: primary.name || secondary?.name || c.cardNumber || targetId,
      jpName: primary.jpName || secondary?.jpName || '',
      cardNumber: primary.cardNumber || secondary?.cardNumber || 'WIKI',
      setCode:
        options?.preserveSetCode && existing?.setCode && existing.setCode !== 'WIKI'
          ? existing.setCode
          : primary.setCode || secondary?.setCode || 'BS01',
      setName:
        options?.preserveSetCode && existing?.setName && existing.setCode !== 'WIKI'
          ? existing.setName
          : primary.setName || secondary?.setName || 'Battle Spirits',
      color: finalColors[0] || 'Red',
      secondaryColor: finalColors.length >= 2 ? finalColors[1] : undefined,
      cost: finalCost,
      rarity: primary.rarity || secondary?.rarity || 'C',
      formats:
        Array.isArray(primary.formats) && primary.formats.length > 0
          ? primary.formats
          : Array.isArray(secondary?.formats) && secondary.formats.length > 0
          ? secondary.formats
          : ['Eternal'],
      type: finalType,
      subtypeLabel: primary.subtypeLabel ?? secondary?.subtypeLabel,
      isRevival: isRev,
      isToken: options?.forceToken ?? primary.isToken ?? secondary?.isToken,
      colors: finalColors.length > 0 ? finalColors : undefined,
      families: finalFamilies,
      levels: primary.levels && primary.levels.length > 0 ? primary.levels : secondary?.levels,
      braveCondition: primary.braveCondition ?? secondary?.braveCondition,
      braveBonusBp: primary.braveBonusBp ?? secondary?.braveBonusBp,
      summonCondition: primary.summonCondition ?? secondary?.summonCondition,
      symbols:
        primary.symbols && Object.keys(primary.symbols).length > 0
          ? primary.symbols
          : secondary?.symbols || {},
      reduction:
        primary.reduction && Object.keys(primary.reduction).length > 0
          ? primary.reduction
          : secondary?.reduction || {},
      effects: mergedEffects,
      keywords: primary.keywords && primary.keywords.length > 0 ? primary.keywords : secondary?.keywords || [],
      flavorText: primary.flavorText || secondary?.flavorText || '',
      illustrator: primary.illustrator || secondary?.illustrator || '',
      artworkImage: '',
      galleryImages:
        primaryCleanGallery.length > 0
          ? primaryCleanGallery
          : secondaryCleanGallery.length > 0
          ? secondaryCleanGallery
          : undefined,
      rulings: primary.rulings && primary.rulings.length > 0 ? primary.rulings : secondary?.rulings || [],
      wikiTitle: primary.wikiTitle || secondary?.wikiTitle,
      isWikiLoaded: Boolean(
        (primary.isWikiLoaded && !isStaleSoulMagicHydration(primary)) ||
          (secondary?.isWikiLoaded && !isStaleSoulMagicHydration(secondary))
      ),
      artworkVerified: pickedSecondaryArt ? secondaryArtVerified : primaryArtVerified,
      artworkStatus: pickedSecondaryArt
        ? secondary?.artworkStatus
        : primaryArtUsable
        ? primary.artworkStatus
        : primary.artworkStatus === 'verified'
        ? 'missing'
        : primary.artworkStatus ?? secondary?.artworkStatus,
      effectStatus:
        mergedEffects.length > 0
          ? hasJapaneseOnlyEffects(mergedEffects)
            ? 'unavailable'
            : 'verified'
          : primary.effectStatus === 'no_printed_effect' ||
            secondary?.effectStatus === 'no_printed_effect'
          ? 'no_printed_effect'
          : primary.effectStatus ?? secondary?.effectStatus,
      effectVerified:
        (mergedEffects.length > 0 && !hasJapaneseOnlyEffects(mergedEffects)) ||
        primary.effectStatus === 'no_printed_effect' ||
        secondary?.effectStatus === 'no_printed_effect',
      createdAt: primary.createdAt ?? secondary?.createdAt,
      importedAt: primary.importedAt ?? secondary?.importedAt,
    };

    const manualMapping = getManualWikiMapping(merged);
    const manualArtworkUrl = manualMapping
      ? resolveManualMappingArtworkUrl(merged, manualMapping)
      : null;

    if (manualMapping && manualArtworkUrl) {
      if (manualMapping.wikiTitle) {
        merged.wikiTitle = manualMapping.wikiTitle;
      }
      merged.artworkImage = manualArtworkUrl;
      merged.artworkVerified = true;
      merged.artworkStatus = 'verified';
      if (merged.galleryImages && merged.galleryImages.length > 0) {
        const mappedRest = merged.galleryImages
          .map((g) => ({
            ...g,
            url: buildWikiImageUrl(merged, g.url),
          }))
          .filter((g) => g.url && g.url !== manualArtworkUrl);
        merged.galleryImages = [
          {
            url: manualArtworkUrl,
            caption: manualMapping.notes || `${merged.cardNumber} — Verified Artwork`,
          },
          ...mappedRest,
        ];
      }
    } else {
      merged.artworkImage = preferredRawArtwork
        ? buildWikiImageUrl(merged, preferredRawArtwork)
        : '';
      if (merged.galleryImages && merged.galleryImages.length > 0) {
        merged.galleryImages = merged.galleryImages.map((g) => ({
          ...g,
          url: buildWikiImageUrl(merged, g.url),
        }));
      }
    }

    const evaluatedComp = evaluateCardCompleteness(merged, {
      hasNoPrintedEffectCategory: merged.effectStatus === 'no_printed_effect',
    });
    merged.artworkVerified = evaluatedComp.artworkVerified;
    merged.artworkStatus = evaluatedComp.artworkStatus;
    merged.effectVerified = evaluatedComp.effectVerified;
    merged.effectStatus = evaluatedComp.effectStatus;
    merged.metadataVerified = evaluatedComp.metadataVerified;
    merged.metadataStatus = evaluatedComp.metadataStatus;
    merged.completionStatus = evaluatedComp.completionStatus;
    merged.unavailableFields = evaluatedComp.unavailableFields;
    merged.failedFields = evaluatedComp.failedFields;
    merged.needsManualReview = evaluatedComp.needsManualReview;

    if (options?.banList) {
      merged.restriction = resolveBanRestriction(merged, options.banList);
    }

    next[targetId] = merged;
    indexCard(merged);
  }

  return { next, addedCount };
}

export const EMPTY_LEGACY_ID_ALIASES: Record<string, LegacyIdAliasEntry> = Object.freeze({});
export const EMPTY_COLLIDING_DIRECT_IDS: Record<string, DirectIdCollisionEntry> = Object.freeze({});

export interface AppProps {
  legacyIdAliases?: Record<string, LegacyIdAliasEntry>;
  collidingDirectIds?: Record<string, DirectIdCollisionEntry>;
}

export function buildDeckResolutionCatalog(params: {
  cardsById: Record<string, BattleSpiritsCard>;
  allCards?: BattleSpiritsCard[];
  legacyIdAliases?: Record<string, LegacyIdAliasEntry>;
  collidingDirectIds?: Record<string, DirectIdCollisionEntry>;
}): DeckCardResolutionCatalog {
  return {
    cardsById: params.cardsById,
    allCards: params.allCards ?? Object.values(params.cardsById),
    legacyIdAliases: params.legacyIdAliases ?? EMPTY_LEGACY_ID_ALIASES,
    collidingDirectIds: params.collidingDirectIds ?? EMPTY_COLLIDING_DIRECT_IDS,
  };
}

export function hydrateSavedDecksFromStorage(
  rawSaved: string | null,
  fallbackDecks: Deck[] = PRESET_DECKS
): Deck[] {
  try {
    if (rawSaved !== null) {
      const parsed = JSON.parse(rawSaved);
      if (Array.isArray(parsed)) {
        return parsed
          .filter((d): d is Record<string, any> => Boolean(d && typeof d === 'object' && d.id))
          .map((d) => ({
            id: String(d.id),
            name: String(d.name || 'Untitled Deck'),
            format: d.format === 'Standard' || d.format === 'Eternal' ? d.format : 'Eternal',
            archetype: String(d.archetype || 'Custom Build'),
            ...(typeof d.folderId === 'string' && d.folderId.trim()
              ? { folderId: d.folderId.trim() }
              : {}),
            ...(typeof d.category === 'string' && d.category.trim()
              ? { category: d.category.trim() }
              : {}),
            updatedAt: String(d.updatedAt || new Date().toISOString().slice(0, 10)),
            entries: Array.isArray(d.entries)
              ? d.entries
                  .filter(
                    (e: any): e is DeckEntry =>
                      Boolean(e && typeof e === 'object' && typeof e.cardId === 'string')
                  )
                  .map((e: DeckEntry) => ({
                    cardId: e.cardId,
                    quantity: Math.max(0, Math.round(Number(e.quantity) || 0)),
                  }))
                  .filter((e: DeckEntry) => e.quantity > 0)
              : [],
          }));
      }
    }
  } catch {
    // ignore storage errors
  }
  return fallbackDecks;
}

export function buildDeckLibrarySyncSignature(decksList: Deck[]): string {
  return JSON.stringify(
    decksList.map((d) => [
      d.id,
      d.name,
      d.format,
      d.archetype || '',
      d.folderId || '',
      d.category || '',
      d.updatedAt || '',
      d.entries.map((e) => [e.cardId, e.quantity]),
    ])
  );
}

export function shouldTriggerCloudAutoSave(params: {
  currentUserUid?: string | null;
  cloudHydratedUid?: string | null;
  writeCooldownActive?: boolean;
  decks: Deck[];
  lastSyncedSignature: string;
}): { shouldSync: boolean; nextSignature: string } {
  const nextSignature = buildDeckLibrarySyncSignature(params.decks);
  if (!params.currentUserUid || params.cloudHydratedUid !== params.currentUserUid) {
    return { shouldSync: false, nextSignature };
  }
  if (params.writeCooldownActive) {
    return { shouldSync: false, nextSignature };
  }
  if (nextSignature === params.lastSyncedSignature) {
    return { shouldSync: false, nextSignature };
  }
  return { shouldSync: true, nextSignature };
}

export function applyAutoStripTokensToDecks(
  decks: Deck[],
  catalog: DeckCardResolutionCatalog,
  options?: { catalogReady?: boolean }
): {
  decks: Deck[];
  changed: boolean;
  strippedCount: number;
  preservedUnresolvedCount: number;
  preservedAmbiguousCount: number;
} {
  if (options?.catalogReady === false) {
    return {
      decks,
      changed: false,
      strippedCount: 0,
      preservedUnresolvedCount: 0,
      preservedAmbiguousCount: 0,
    };
  }

  let changed = false;
  let strippedCount = 0;
  let preservedUnresolvedCount = 0;
  let preservedAmbiguousCount = 0;

  const nextDecks = decks.map((deck) => {
    const result = stripKnownTokenEntries(deck.entries, catalog);
    preservedUnresolvedCount += result.preservedUnresolvedCount;
    preservedAmbiguousCount += result.preservedAmbiguousCount;
    if (result.strippedCount > 0) {
      changed = true;
      strippedCount += result.strippedCount;
      return {
        ...deck,
        entries: result.entries,
      };
    }
    return deck;
  });

  return {
    decks: changed ? nextDecks : decks,
    changed,
    strippedCount,
    preservedUnresolvedCount,
    preservedAmbiguousCount,
  };
}

export function applyRemoveIllegalCardsToDecks(
  decks: Deck[],
  deckId: string,
  catalog: DeckCardResolutionCatalog,
  updatedAt: string = new Date().toISOString().slice(0, 10)
): {
  decks: Deck[];
  changed: boolean;
  removedCount: number;
  clampedCount: number;
  preservedUnresolvedCount: number;
  preservedAmbiguousCount: number;
  preservedUnknownFormatCount: number;
} {
  let changed = false;
  let removedCount = 0;
  let clampedCount = 0;
  let preservedUnresolvedCount = 0;
  let preservedAmbiguousCount = 0;
  let preservedUnknownFormatCount = 0;

  const nextDecks = decks.map((deck) => {
    if (deck.id !== deckId) return deck;
    const result = removeIllegalDeckCards(deck.entries, deck.format, catalog);
    removedCount = result.removedCount;
    clampedCount = result.clampedCount;
    preservedUnresolvedCount = result.preservedUnresolvedCount;
    preservedAmbiguousCount = result.preservedAmbiguousCount;
    preservedUnknownFormatCount = result.preservedUnknownFormatCount;

    if (
      result.removedCount === 0 &&
      result.clampedCount === 0 &&
      result.entries.length === deck.entries.length
    ) {
      return deck;
    }

    changed = true;
    return {
      ...deck,
      updatedAt,
      entries: result.entries,
    };
  });

  return {
    decks: changed ? nextDecks : decks,
    changed,
    removedCount,
    clampedCount,
    preservedUnresolvedCount,
    preservedAmbiguousCount,
    preservedUnknownFormatCount,
  };
}

export function formatRemoveIllegalCardsToastMessage(
  preview: Pick<
    RemoveIllegalDeckCardsResult,
    | 'removedCount'
    | 'clampedCount'
    | 'preservedUnresolvedCount'
    | 'preservedAmbiguousCount'
    | 'preservedUnknownFormatCount'
  > | null
): string {
  if (!preview) {
    return 'Removed banned/illegal cards and enforced restrictions';
  }
  const hasPreservedUnresolvedOrAmbiguous =
    preview.preservedUnresolvedCount > 0 || preview.preservedAmbiguousCount > 0;
  const hasPreservedUnknownFormat = preview.preservedUnknownFormatCount > 0;
  const hasCleanupChanges = preview.removedCount > 0 || preview.clampedCount > 0;

  if (hasPreservedUnresolvedOrAmbiguous && hasPreservedUnknownFormat) {
    return hasCleanupChanges
      ? 'Removed confirmed illegal cards; preserved unresolved, ambiguous, and legality-unverified entries'
      : 'Preserved unresolved, ambiguous, and legality-unverified entries (no confirmed illegal cards found)';
  }
  if (hasPreservedUnresolvedOrAmbiguous) {
    return hasCleanupChanges
      ? 'Removed banned/illegal cards; preserved unresolved/ambiguous entries'
      : 'Preserved unresolved/ambiguous entries (no confirmed illegal cards found)';
  }
  if (hasPreservedUnknownFormat) {
    return hasCleanupChanges
      ? 'Removed confirmed illegal cards; preserved entries with unverified legality'
      : 'Preserved entries with unverified legality (no confirmed illegal cards found)';
  }
  return hasCleanupChanges
    ? 'Removed banned/illegal cards and enforced restrictions'
    : 'No confirmed illegal cards found';
}

export function formatDeckQtyAddToastMessage(
  targetCard: Pick<BattleSpiritsCard, 'name' | 'formats'>,
  targetDeck: Pick<Deck, 'name' | 'format'>,
  nextQty: number,
  maxCopies: number
): string {
  const formatLegality = getCardFormatLegality(targetCard, targetDeck.format);
  if (targetDeck.format === 'Standard' && formatLegality === 'illegal') {
    return `Added ${targetCard.name} (Eternal Only — not legal in Standard)`;
  }
  if (targetDeck.format === 'Standard' && formatLegality === 'unknown') {
    return `Added ${targetCard.name} (Legality unverified in Standard)`;
  }
  return `${targetCard.name} (${nextQty}/${maxCopies}) in ${targetDeck.name}`;
}

export interface SharedDeckImportPlan {
  valid: boolean;
  reason?: 'empty_shared_deck' | 'no_importable_cards' | 'missing_target_deck';
  entries: DeckEntry[];
  cappedCards: string[];
  importedResolvedTotalCards: number;
  importedResolvedRowCount: number;
  preservedUnresolvedTotalCards: number;
  preservedUnresolvedEntryCount: number;
  preservedAmbiguousTotalCards: number;
  preservedAmbiguousEntryCount: number;
  totalResultCards: number;
}

export const MAX_PRESERVED_CARD_ID_LENGTH = 128;
const SHORTENED_ID_HASH_SEPARATOR = '~';

function fnv1a64Hex(input: string, seedOffset: bigint): string {
  const FNV_PRIME_64 = 0x100000001b3n;
  const MASK_64 = 0xffffffffffffffffn;
  let hash = (0xcbf29ce484222325n ^ seedOffset) & MASK_64;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    hash ^= BigInt(code & 0xff);
    hash = (hash * FNV_PRIME_64) & MASK_64;
    hash ^= BigInt((code >> 8) & 0xff);
    hash = (hash * FNV_PRIME_64) & MASK_64;
  }
  hash = ((hash ^ (hash >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK_64;
  hash = ((hash ^ (hash >> 27n)) * 0x94d049bb133111ebn) & MASK_64;
  hash = (hash ^ (hash >> 31n)) & MASK_64;
  return hash.toString(16).padStart(16, '0');
}

function sliceUtf16PrefixSafely(str: string, maxUnits: number): string {
  if (str.length <= maxUnits) return str;
  let end = Math.max(0, maxUnits);
  if (end > 0) {
    const lastCode = str.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  return str.slice(0, end);
}

export function clampPreservedCardId(raw: string, collisionSalt?: number): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.length <= MAX_PRESERVED_CARD_ID_LENGTH && !collisionSalt) {
    return trimmed;
  }
  const hashInput = collisionSalt ? `${collisionSalt}\u0000${trimmed}` : trimmed;
  const hash128 = `${fnv1a64Hex(hashInput, 0n)}${fnv1a64Hex(hashInput, 0x9e3779b97f4a7c15n)}`;
  const suffix = collisionSalt
    ? `${SHORTENED_ID_HASH_SEPARATOR}${collisionSalt}-${hash128}`
    : `${SHORTENED_ID_HASH_SEPARATOR}${hash128}`;
  const maxPrefixLen = Math.max(0, MAX_PRESERVED_CARD_ID_LENGTH - suffix.length);
  const prefix = sliceUtf16PrefixSafely(trimmed, maxPrefixLen);
  return `${prefix}${suffix}`.slice(0, MAX_PRESERVED_CARD_ID_LENGTH);
}

function getPreservedSharedEntryRawSource(item: SharedDeckEntryResolution): string {
  const rawTrimmed = (item.payload.cardId || '').trim();
  if (rawTrimmed) return rawTrimmed;
  const fallback = (item.payload.cardNumber || item.payload.name || '').trim();
  return fallback || 'unresolved-shared-card';
}

function getPreservedSharedEntryCardId(item: SharedDeckEntryResolution): string {
  const rawTrimmed = (item.payload.cardId || '').trim();
  if (rawTrimmed) return clampPreservedCardId(rawTrimmed);
  const fallback = (item.payload.cardNumber || item.payload.name || '').trim();
  return clampPreservedCardId(fallback) || 'unresolved-shared-card';
}

export function buildSharedDeckImportPlan(params: {
  sharedDeck: SharedDeckPayload | null;
  sharedResolution: ResolvedSharedDeckResult | null;
  existingEntries: DeckEntry[];
  mode: 'replace' | 'merge' | 'new';
  catalog: DeckCardResolutionCatalog;
  hasActiveTargetDeck?: boolean;
}): SharedDeckImportPlan {
  const { sharedDeck, sharedResolution, existingEntries, mode, catalog } = params;
  const safeExisting = Array.isArray(existingEntries) ? existingEntries : [];

  if (
    !sharedDeck ||
    !Array.isArray(sharedDeck.entries) ||
    sharedDeck.entries.length === 0 ||
    !sharedResolution ||
    sharedResolution.entries.length === 0
  ) {
    return {
      valid: false,
      reason: 'empty_shared_deck',
      entries: safeExisting,
      cappedCards: [],
      importedResolvedTotalCards: 0,
      importedResolvedRowCount: 0,
      preservedUnresolvedTotalCards: 0,
      preservedUnresolvedEntryCount: 0,
      preservedAmbiguousTotalCards: 0,
      preservedAmbiguousEntryCount: 0,
      totalResultCards: safeExisting.reduce((sum, e) => sum + e.quantity, 0),
    };
  }

  if (mode !== 'new' && params.hasActiveTargetDeck === false) {
    return {
      valid: false,
      reason: 'missing_target_deck',
      entries: safeExisting,
      cappedCards: [],
      importedResolvedTotalCards: 0,
      importedResolvedRowCount: 0,
      preservedUnresolvedTotalCards: 0,
      preservedUnresolvedEntryCount: 0,
      preservedAmbiguousTotalCards: 0,
      preservedAmbiguousEntryCount: 0,
      totalResultCards: safeExisting.reduce((sum, e) => sum + e.quantity, 0),
    };
  }

  // Enforce post-save hintless readback safety so every entry reported as imported
  // stays resolvable after saving `{ cardId, quantity }`.
  const verifiedResolution = verifyPersistableSharedDeckResolution(sharedResolution, catalog);

  const incomingResolvedRows = verifiedResolution.summary.rows.map((row) => ({
    card: row.card,
    quantity: row.quantity,
  }));

  const resolvedImportResult = buildPersistableSharedDeckEntries(
    verifiedResolution,
    mode === 'merge' ? safeExisting : [],
    mode,
    catalog
  );

  const occupiedIdToSourceKey = new Map<string, string>();
  if (mode === 'merge') {
    for (const existingEntry of safeExisting) {
      const existingId = (existingEntry?.cardId || '').trim();
      if (existingId && !occupiedIdToSourceKey.has(existingId)) {
        occupiedIdToSourceKey.set(existingId, existingId);
      }
    }
  }
  for (const resolvedEntry of resolvedImportResult.entries) {
    const resId = (resolvedEntry?.cardId || '').trim();
    if (resId && !occupiedIdToSourceKey.has(resId)) {
      occupiedIdToSourceKey.set(resId, resId);
    }
  }
  // Reserve exact (<= 128 char) preserved IDs first so shortened overlong IDs can never collide with them
  for (const item of verifiedResolution.entries) {
    if (item.resolution.status !== 'unresolved' && item.resolution.status !== 'ambiguous') continue;
    if (item.resolution.quantity <= 0) continue;
    const rawSource = getPreservedSharedEntryRawSource(item);
    if (rawSource.length <= MAX_PRESERVED_CARD_ID_LENGTH && !occupiedIdToSourceKey.has(rawSource)) {
      occupiedIdToSourceKey.set(rawSource, rawSource);
    }
  }

  const isKnownCatalogKey = (candidateId: string): boolean =>
    Boolean(
      catalog.cardsById?.[candidateId] ||
        catalog.legacyIdAliases?.[candidateId] ||
        catalog.collidingDirectIds?.[candidateId]
    );

  const assignedIdByOverlongSource = new Map<string, string>();
  const allocatePreservedId = (item: SharedDeckEntryResolution): string => {
    const rawSource = getPreservedSharedEntryRawSource(item);
    if (rawSource.length <= MAX_PRESERVED_CARD_ID_LENGTH) {
      return getPreservedSharedEntryCardId(item);
    }

    const existingAssignment = assignedIdByOverlongSource.get(rawSource);
    if (existingAssignment) {
      return existingAssignment;
    }

    let attempt = 0;
    let candidate = getPreservedSharedEntryCardId(item);
    while (true) {
      const currentOwner = occupiedIdToSourceKey.get(candidate);
      const collidesWithOther = currentOwner !== undefined && currentOwner !== rawSource;
      if (!collidesWithOther && !isKnownCatalogKey(candidate)) {
        occupiedIdToSourceKey.set(candidate, rawSource);
        assignedIdByOverlongSource.set(rawSource, candidate);
        return candidate;
      }
      attempt += 1;
      candidate = clampPreservedCardId(rawSource, attempt);
    }
  };

  const incomingPreservedEntries: DeckEntry[] = [];
  let preservedUnresolvedTotalCards = 0;
  let preservedUnresolvedEntryCount = 0;
  let preservedAmbiguousTotalCards = 0;
  let preservedAmbiguousEntryCount = 0;

  for (const item of verifiedResolution.entries) {
    if (item.resolution.status === 'unresolved') {
      const qty = item.resolution.quantity;
      if (qty <= 0) continue;
      preservedUnresolvedEntryCount++;
      preservedUnresolvedTotalCards += qty;
      incomingPreservedEntries.push({
        cardId: allocatePreservedId(item),
        quantity: qty,
      });
    } else if (item.resolution.status === 'ambiguous') {
      const qty = item.resolution.quantity;
      if (qty <= 0) continue;
      preservedAmbiguousEntryCount++;
      preservedAmbiguousTotalCards += qty;
      incomingPreservedEntries.push({
        cardId: allocatePreservedId(item),
        quantity: qty,
      });
    }
  }

  const combinedEntries =
    incomingPreservedEntries.length > 0
      ? [...resolvedImportResult.entries, ...incomingPreservedEntries]
      : resolvedImportResult.entries;

  const existingResolutions =
    mode === 'merge' ? resolveDeckEntries(safeExisting, catalog) : [];
  const existingResolvedQty = existingResolutions
    .filter((r) => r.status === 'resolved')
    .reduce((sum, r) => sum + r.quantity, 0);
  const existingPreservedQty = existingResolutions
    .filter((r) => r.status === 'unresolved' || r.status === 'ambiguous')
    .reduce((sum, r) => sum + r.quantity, 0);

  const nextResolvedQty = Math.max(
    0,
    resolvedImportResult.entries.reduce((sum, e) => sum + e.quantity, 0) - existingPreservedQty
  );

  const incomingResolvedStandalone = buildPersistableSharedDeckEntries(
    verifiedResolution,
    [],
    'new',
    catalog
  );
  const incomingResolvedTotal = incomingResolvedStandalone.entries.reduce(
    (sum, e) => sum + e.quantity,
    0
  );

  const importedResolvedTotalCards =
    mode === 'merge'
      ? Math.max(0, nextResolvedQty - existingResolvedQty)
      : incomingResolvedTotal;

  const importedResolvedRowCount =
    mode === 'merge'
      ? incomingResolvedRows.filter((r) => getMaxCardCopies(r.card) > 0).length
      : resolvedImportResult.entries.length;

  const hasAnyImportableIncoming =
    incomingResolvedTotal > 0 || incomingPreservedEntries.length > 0;
  const hasCappedValidCards =
    mode === 'merge' &&
    incomingResolvedRows.some((r) => !isTokenCard(r.card) && getMaxCardCopies(r.card) > 0);

  if (!hasAnyImportableIncoming && !hasCappedValidCards) {
    return {
      valid: false,
      reason: 'no_importable_cards',
      entries: safeExisting,
      cappedCards: resolvedImportResult.cappedCards,
      importedResolvedTotalCards: 0,
      importedResolvedRowCount: 0,
      preservedUnresolvedTotalCards: 0,
      preservedUnresolvedEntryCount: 0,
      preservedAmbiguousTotalCards: 0,
      preservedAmbiguousEntryCount: 0,
      totalResultCards: safeExisting.reduce((sum, e) => sum + e.quantity, 0),
    };
  }

  return {
    valid: true,
    entries: combinedEntries,
    cappedCards: resolvedImportResult.cappedCards,
    importedResolvedTotalCards,
    importedResolvedRowCount,
    preservedUnresolvedTotalCards,
    preservedUnresolvedEntryCount,
    preservedAmbiguousTotalCards,
    preservedAmbiguousEntryCount,
    totalResultCards: combinedEntries.reduce((sum, e) => sum + e.quantity, 0),
  };
}

export function applySharedDeckImportToDecks(params: {
  decks: Deck[];
  activeDeckId: string;
  sharedDeck: SharedDeckPayload | null;
  mode: 'replace' | 'merge' | 'new';
  catalog: DeckCardResolutionCatalog;
  updatedAt?: string;
  newDeckId?: string;
}): {
  decks: Deck[];
  activeDeckId: string;
  changed: boolean;
  plan: SharedDeckImportPlan;
  targetDeckName: string;
} {
  const { decks, activeDeckId, sharedDeck, mode, catalog } = params;
  const updatedAt = params.updatedAt ?? new Date().toISOString().slice(0, 10);
  const targetDeck = decks.find((d) => d.id === activeDeckId);
  const sharedResolution =
    sharedDeck && Array.isArray(sharedDeck.entries)
      ? resolveSharedDeckPayload(sharedDeck.entries, catalog)
      : null;

  const plan = buildSharedDeckImportPlan({
    sharedDeck,
    sharedResolution,
    existingEntries: mode === 'new' ? [] : targetDeck?.entries ?? [],
    mode,
    catalog,
    hasActiveTargetDeck: mode === 'new' ? true : Boolean(targetDeck),
  });

  if (!plan.valid || !sharedDeck) {
    return {
      decks,
      activeDeckId,
      changed: false,
      plan,
      targetDeckName: targetDeck?.name || sharedDeck?.name || '',
    };
  }

  if (mode === 'new') {
    const newId = params.newDeckId || `deck-${Date.now()}`;
    const fmt: GameFormat = sharedDeck.format === 'Standard' ? 'Standard' : 'Eternal';
    const deckName = (sharedDeck.name || '').trim() || `Imported ${fmt} Deck`;
    const newDeck: Deck = {
      id: newId,
      name: deckName,
      format: fmt,
      archetype: (sharedDeck.archetype || '').trim() || 'Shared Deck',
      updatedAt,
      entries: plan.entries,
    };
    return {
      decks: [newDeck, ...decks],
      activeDeckId: newId,
      changed: true,
      plan,
      targetDeckName: deckName,
    };
  }

  const nextDecks = decks.map((deck) =>
    deck.id === targetDeck!.id
      ? {
          ...deck,
          updatedAt,
          entries: plan.entries,
        }
      : deck
  );

  return {
    decks: nextDecks,
    activeDeckId,
    changed: true,
    plan,
    targetDeckName: targetDeck!.name,
  };
}

export function formatSharedDeckImportToastMessage(params: {
  mode: 'replace' | 'merge' | 'new';
  targetDeckName: string;
  plan: SharedDeckImportPlan;
}): string {
  const { mode, targetDeckName, plan } = params;
  if (!plan.valid) {
    if (plan.reason === 'no_importable_cards') {
      const skippedSummary =
        plan.cappedCards.length > 0 ? ` (${plan.cappedCards.slice(0, 2).join(', ')})` : '';
      return `Shared deck contains no importable cards${skippedSummary} — existing decks unchanged`;
    }
    if (plan.reason === 'missing_target_deck') {
      return 'No active deck selected to update — import canceled';
    }
    return 'Shared deck is empty or invalid — existing decks unchanged';
  }

  const details: string[] = [`${plan.importedResolvedTotalCards} imported`];
  if (plan.preservedAmbiguousTotalCards > 0) {
    details.push(`${plan.preservedAmbiguousTotalCards} ambiguous preserved`);
  }
  if (plan.preservedUnresolvedTotalCards > 0) {
    details.push(`${plan.preservedUnresolvedTotalCards} unresolved preserved`);
  }
  if (plan.cappedCards.length > 0) {
    const cappedPreview = plan.cappedCards.slice(0, 2).join(', ');
    const more = plan.cappedCards.length > 2 ? ` +${plan.cappedCards.length - 2} more` : '';
    details.push(`capped/skipped: ${cappedPreview}${more}`);
  }

  const prefix =
    mode === 'new'
      ? `Imported "${targetDeckName}" (${plan.totalResultCards} cards)`
      : mode === 'replace'
      ? `Replaced "${targetDeckName}" (${plan.totalResultCards} cards)`
      : `Merged into "${targetDeckName}" (${plan.totalResultCards} cards total)`;

  return `${prefix}: ${details.join(' · ')}`;
}

export const EMPTY_DECK_SUMMARY: ResolvedDeckSummary = {
  rawTotalCards: 0,
  resolvedTotalCards: 0,
  unresolvedTotalCards: 0,
  ambiguousTotalCards: 0,
  rows: [],
  resolutions: [],
  unresolvedEntries: [],
  ambiguousEntries: [],
};

export function buildActiveDeckSummary(
  deck: Deck | undefined,
  catalog: DeckCardResolutionCatalog
): ResolvedDeckSummary {
  if (!deck || !Array.isArray(deck.entries)) {
    return EMPTY_DECK_SUMMARY;
  }
  return aggregateDeckEntries(deck.entries, catalog);
}

export function buildActiveDeckQtyMap(
  summary: ResolvedDeckSummary
): Record<string, number> {
  const map: Record<string, number> = {};
  for (const row of summary.rows) {
    map[row.canonicalCardId] = row.quantity;
  }
  return map;
}

export function applyDeckQtyUpdateToDecks(
  decks: Deck[],
  deckId: string,
  targetCardId: string,
  delta: number,
  catalog: DeckCardResolutionCatalog,
  updatedAt: string = new Date().toISOString().slice(0, 10)
): { decks: Deck[]; result: DeckQtyUpdateResult } {
  let matchedResult: DeckQtyUpdateResult = {
    entries: [],
    changed: false,
    previousQty: 0,
    nextQty: 0,
  };

  const nextDecks = decks.map((deck) => {
    if (deck.id !== deckId) return deck;
    const res = applyDeckQtyUpdate(deck.entries, targetCardId, delta, catalog);
    matchedResult = res;
    if (!res.changed) return deck;
    return {
      ...deck,
      updatedAt,
      entries: res.entries,
    };
  });

  return {
    decks: matchedResult.changed ? nextDecks : decks,
    result: matchedResult,
  };
}

export function applyResolveAmbiguousEntryToDecks(
  decks: Deck[],
  deckId: string,
  rawCardId: string,
  chosenCanonicalCardId: string,
  catalog: DeckCardResolutionCatalog,
  updatedAt: string = new Date().toISOString().slice(0, 10)
): { decks: Deck[]; result: AmbiguousDeckResolutionOutcome } {
  let matchedResult: AmbiguousDeckResolutionOutcome = {
    entries: [],
    changed: false,
    previousQty: 0,
    nextQty: 0,
    outcome: 'unchanged_failed',
    requestedQty: 0,
    retainedAdded: 0,
    discardedQty: 0,
    message: formatBlockedPreservedDeckMessage({}),
  };

  const nextDecks = decks.map((deck) => {
    if (deck.id !== deckId) return deck;
    const res = resolveAmbiguousDeckEntryWithOutcome(
      deck.entries,
      rawCardId,
      chosenCanonicalCardId,
      catalog
    );
    matchedResult = res;
    if (!res.changed || res.blockedReason) return deck;
    return {
      ...deck,
      updatedAt,
      entries: res.entries,
    };
  });

  return {
    decks: matchedResult.changed && !matchedResult.blockedReason ? nextDecks : decks,
    result: matchedResult,
  };
}

export function applyRemovePreservedEntryToDecks(
  decks: Deck[],
  deckId: string,
  target: RemovePreservedDeckEntryTarget,
  catalog: DeckCardResolutionCatalog,
  updatedAt: string = new Date().toISOString().slice(0, 10)
): { decks: Deck[]; result: RemovePreservedDeckEntryResult } {
  let matchedResult: RemovePreservedDeckEntryResult = {
    entries: [],
    removed: false,
    blockedReason: 'entry_verification_failed',
  };

  const nextDecks = decks.map((deck) => {
    if (deck.id !== deckId) return deck;
    const res = removePreservedDeckEntry(deck.entries, target, catalog);
    matchedResult = res;
    if (!res.removed || res.blockedReason) return deck;
    return {
      ...deck,
      updatedAt,
      entries: res.entries,
    };
  });

  return {
    decks: matchedResult.removed && !matchedResult.blockedReason ? nextDecks : decks,
    result: matchedResult,
  };
}

export function buildNavigableCards(params: {
  activeTab: AppTab;
  filteredCards: BattleSpiritsCard[];
  activeDeckSummary: ResolvedDeckSummary;
  allCardsList: BattleSpiritsCard[];
  formatFilter: FormatFilter;
}): BattleSpiritsCard[] {
  if (params.activeTab === 'search') {
    return params.filteredCards;
  }
  if (params.activeTab === 'decks') {
    return params.activeDeckSummary.rows.map((row) => row.card);
  }
  if (params.activeTab === 'catalog') {
    const preview: BattleSpiritsCard[] = [];
    for (const c of params.allCardsList) {
      if (matchesFormatFilter(c.formats, params.formatFilter)) {
        preview.push(c);
        if (preview.length >= 8) break;
      }
    }
    return preview;
  }
  return params.filteredCards;
}

export function buildDeckWikiBackupCardsMap(params: {
  decks: Deck[];
  catalog: DeckCardResolutionCatalog;
  bundledCardIds: Set<string>;
  existingBackup?: Record<string, BattleSpiritsCard>;
}): Record<string, BattleSpiritsCard> {
  const toPersist: Record<string, BattleSpiritsCard> = {};
  for (const deck of params.decks) {
    if (!deck || !Array.isArray(deck.entries)) continue;
    for (const entry of deck.entries) {
      if (!entry || typeof entry.cardId !== 'string') continue;
      const qty = Math.max(0, Math.round(Number(entry.quantity) || 0));
      if (qty <= 0) continue;

      const res = resolveDeckEntryCard({ cardId: entry.cardId, quantity: qty }, params.catalog);
      if (res.status === 'resolved') {
        if (!params.bundledCardIds.has(res.canonicalCardId) && res.card) {
          toPersist[res.canonicalCardId] = res.card;
        }
      } else {
        if (res.status === 'ambiguous') {
          for (const candidate of res.candidates) {
            if (candidate?.id && !params.bundledCardIds.has(candidate.id)) {
              toPersist[candidate.id] = candidate;
            }
          }
        }
        const rawTrimmed = entry.cardId.trim();
        const fallbackCard =
          params.existingBackup?.[entry.cardId] ||
          (rawTrimmed ? params.existingBackup?.[rawTrimmed] : undefined);
        if (
          fallbackCard &&
          fallbackCard.id &&
          !params.bundledCardIds.has(fallbackCard.id)
        ) {
          toPersist[fallbackCard.id] = fallbackCard;
        }
      }
    }
  }
  return toPersist;
}

export default function App({
  legacyIdAliases = EMPTY_LEGACY_ID_ALIASES,
  collidingDirectIds = EMPTY_COLLIDING_DIRECT_IDS,
}: AppProps = {}) {
  const initialFromUrl = useMemo(() => parseStateFromUrl(), []);
  const [activeTab, setActiveTab] = useState<AppTab>(initialFromUrl.tab);
  const [visitedTabs, setVisitedTabs] = useState<Record<AppTab, boolean>>(() => ({
    catalog: initialFromUrl.tab === 'catalog',
    search: initialFromUrl.tab === 'search',
    decks: initialFromUrl.tab === 'decks',
    settings: initialFromUrl.tab === 'settings',
  }));
  const scrollYByTabRef = useRef<Partial<Record<AppTab, number>>>({});
  const prevActiveTabRef = useRef<AppTab>(initialFromUrl.tab);
  const skipScrollRestoreRef = useRef<boolean>(false);

  const navigateToTab = useCallback((nextTab: AppTab) => {
    setVisitedTabs((prev) => (prev[nextTab] ? prev : { ...prev, [nextTab]: true }));
    setActiveTab(nextTab);
  }, []);

  const [filters, setFilters] = useState<FilterState>(initialFromUrl.filters);
  const [pendingSharedDeck, setPendingSharedDeck] = useState<SharedDeckPayload | null>(
    initialFromUrl.sharedDeck
  );
  const [banList, setBanList] = useState<BanListSnapshot | null>(null);
  const [filterSheetOpen, setFilterSheetOpen] = useState(false);
  const [selectedCard, setSelectedCard] = useState<BattleSpiritsCard | null>(null);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const [productSets, setProductSets] = useState<ProductSet[]>(() => {
    const cached = loadFastCachedSets();
    return cached
      ? synchronizeAndIndexSets([PRODUCT_SETS, cached.sets]).sets
      : PRODUCT_SETS;
  });
  const [loadingCardsJson, setLoadingCardsJson] = useState(true);
  const [offlineSnapshotLoaded, setOfflineSnapshotLoaded] = useState(false);
  const [wikiSearchResults, setWikiSearchResults] = useState<BattleSpiritsCard[]>([]);
  const [wikiSearchLoading, setWikiSearchLoading] = useState(false);
  const [wikiSearchError, setWikiSearchError] = useState<string | null>(null);
  const [wikiSearchQueryLoaded, setWikiSearchQueryLoaded] = useState('');
  const wikiSearchAbortRef = useRef<AbortController | null>(null);

  // Google Firebase Auth & Cloud Sync State
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const { isAdmin, loading: adminLoading } = useAdmin(currentUser, authReady);
  const [sharedFeaturedMode, setSharedFeaturedMode] = useState<FeaturedCardsMode>(
    () => readCachedSharedFeaturedConfig().mode ?? DEFAULT_FEATURED_MODE
  );
  const [signingIn, setSigningIn] = useState(false);
  const [cloudSyncing, setCloudSyncing] = useState(false);
  const cloudHydratedUidRef = useRef<string | null>(null);
  const lastSyncedLibrarySignatureRef = useRef<string>('');
  const lastWarnedOversizedSigRef = useRef<string>('');
  const decksRef = useRef<Deck[]>([]);

  const buildLibrarySyncSignature = useCallback(
    (decksList: Deck[]) => buildDeckLibrarySyncSignature(decksList),
    []
  );

  const [cardsMap, setCardsMap] = useState<Record<string, BattleSpiritsCard>>(() => {
    const { next: initial } = mergeCardsIntoMap({}, BATTLE_SPIRITS_CARDS);
    try {
      const savedWiki = localStorage.getItem(STORAGE_WIKI_CARDS_KEY);
      if (savedWiki) {
        const parsed = JSON.parse(savedWiki);
        if (parsed && typeof parsed === 'object') {
          const cachedList = Object.values(parsed).filter(
            (c): c is BattleSpiritsCard => Boolean(c && typeof c === 'object')
          );
          const { next } = mergeCardsIntoMap(initial, cachedList);
          return next;
        }
      }
    } catch {
      // ignore storage errors
    }
    return initial;
  });

  const allCardsList = useMemo(() => Object.values(cardsMap), [cardsMap]);

  const resolutionCatalog = useMemo<DeckCardResolutionCatalog>(
    () =>
      buildDeckResolutionCatalog({
        cardsById: cardsMap,
        allCards: allCardsList,
        legacyIdAliases,
        collidingDirectIds,
      }),
    [cardsMap, allCardsList, legacyIdAliases, collidingDirectIds]
  );

  const [decks, setDecks] = useState<Deck[]>(() => {
    try {
      return hydrateSavedDecksFromStorage(
        localStorage.getItem(STORAGE_DECKS_KEY),
        PRESET_DECKS
      );
    } catch {
      return PRESET_DECKS;
    }
  });

  const [activeDeckId, setActiveDeckId] = useState<string>(() => {
    try {
      const savedId = localStorage.getItem(STORAGE_ACTIVE_DECK_KEY);
      if (savedId && decks.some((d) => d.id === savedId)) {
        return savedId;
      }
    } catch {
      // ignore
    }
    return decks[0]?.id || 'deck-std-genesis-pulse';
  });
  const activeDeckIdRef = useRef<string>(activeDeckId);
  activeDeckIdRef.current = activeDeckId;

  // Sync activeTab + filters to URL query string (debounced to avoid blocking typing on slow devices)
  useEffect(() => {
    if (pendingSharedDeck) return;
    const timer = window.setTimeout(() => {
      const nextSearch = buildUrlSearch(activeTab, filters);
      if (window.location.search !== nextSearch) {
        const nextUrl = `${window.location.pathname}${nextSearch}${window.location.hash}`;
        window.history.replaceState(null, '', nextUrl);
      }
    }, 180);
    return () => window.clearTimeout(timer);
  }, [activeTab, filters, pendingSharedDeck]);

  // Global keyboard shortcuts: '/' focuses card search, 'Escape' closes shared-deck prompt
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && pendingSharedDeck) {
        e.preventDefault();
        setPendingSharedDeck(null);
        return;
      }
      if (
        e.key === '/' &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !selectedCard &&
        !filterSheetOpen &&
        !pendingSharedDeck
      ) {
        const target = e.target as HTMLElement | null;
        const tag = target?.tagName;
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          target?.isContentEditable
        ) {
          return;
        }
        e.preventDefault();
        navigateToTab('search');
        window.setTimeout(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select?.();
        }, 20);
      }
    };
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => window.removeEventListener('keydown', handleGlobalKeyDown);
  }, [pendingSharedDeck, selectedCard, filterSheetOpen, navigateToTab]);

  useEffect(() => {
    const onPopState = () => {
      const parsed = parseStateFromUrl();
      navigateToTab(parsed.tab);
      setFilters(parsed.filters);
      setPendingSharedDeck(parsed.sharedDeck);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [navigateToTab]);

  // Preserve per-tab scroll offsets across switches and idle-preload lazy chunks for instant first switch
  useEffect(() => {
    const prevTab = prevActiveTabRef.current;
    if (prevTab !== activeTab && typeof window !== 'undefined') {
      scrollYByTabRef.current[prevTab] = window.scrollY;
      prevActiveTabRef.current = activeTab;
      if (skipScrollRestoreRef.current) {
        skipScrollRestoreRef.current = false;
      } else {
        const targetY = scrollYByTabRef.current[activeTab] ?? 0;
        window.requestAnimationFrame(() => {
          window.scrollTo(0, targetY);
        });
      }
    }
  }, [activeTab]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const warm = () => {
      void loadFilterSheetModule().catch(() => {});
      void loadDeckBuilderViewModule().catch(() => {});
      void loadSettingsViewModule().catch(() => {});
      void loadCardDetailSheetModule().catch(() => {});
    };
    const idleApi = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof idleApi.requestIdleCallback === 'function') {
      const id = idleApi.requestIdleCallback(warm, { timeout: 1500 });
      return () => idleApi.cancelIdleCallback?.(id);
    }
    const timer = window.setTimeout(warm, 900);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    try {
      if (activeDeckId) {
        localStorage.setItem(STORAGE_ACTIVE_DECK_KEY, activeDeckId);
      }
    } catch {
      // ignore
    }
  }, [activeDeckId]);

  // Load 100% offline local /cards.json database (cached by Service Worker for instant offline access)
  useEffect(() => {
    let cancelled = false;
    setLoadingCardsJson(true);

    fetch('/cards.json')
      .then((res) => (res.ok ? res.json() : null))
      .then(
        (
          data: {
            generatedAt?: string;
            sets?: ProductSet[];
            banList?: BanListSnapshot;
            cards?: BattleSpiritsCard[];
          } | null
        ) => {
          if (cancelled || !data) return;

          const nextBanList =
            data.banList && data.banList.byCardNumber ? data.banList : null;
          if (nextBanList) {
            setBanList(nextBanList);
            void saveOfflineMeta({ banList: nextBanList });
          }

          if (Array.isArray(data.sets) || (Array.isArray(data.cards) && data.cards.length > 0)) {
            const incomingCards = Array.isArray(data.cards) ? data.cards : [];
            const incomingSets = Array.isArray(data.sets) ? data.sets : [];
            setProductSets((curr) => {
              const synced = synchronizeAndIndexSets(
                [PRODUCT_SETS, curr, incomingSets],
                incomingCards
              );
              const syncedAt = Date.now();
              saveFastCachedSets(synced.sets, syncedAt);
              void saveOfflineMeta({ productSets: synced.sets, setSyncedAt: syncedAt });
              return synced.sets;
            });
          }

          if (Array.isArray(data.cards) && data.cards.length > 0) {
            setCardsMap((prev) => {
              const { next } = mergeCardsIntoMap(prev, data.cards!, {
                banList: nextBanList,
              });
              if (nextBanList) {
                for (const [id, card] of Object.entries(next)) {
                  const updatedRestriction = resolveBanRestriction(card, nextBanList);
                  if (updatedRestriction !== (card.restriction || 'Unlimited')) {
                    next[id] = { ...card, restriction: updatedRestriction };
                  }
                }
              }
              return next;
            });
          }
        }
      )
      .catch(() => {
        // IndexedDB + bundled fallback handles missing/corrupt response cleanly
      })
      .finally(() => {
        if (!cancelled) setLoadingCardsJson(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    decksRef.current = decks;
    try {
      localStorage.setItem(STORAGE_DECKS_KEY, JSON.stringify(decks));
    } catch {
      // ignore
    }
  }, [decks]);

  // Listen for Firebase Auth state & sync cloud decks on Google sign-in
  useEffect(() => {
    let cancelled = false;
    let unsub: (() => void) | null = null;

    const timer = window.setTimeout(() => {
      void Promise.all([
        import('firebase/auth'),
        import('./firebase'),
        import('./utils/cloudSync'),
      ])
        .then(([authMod, firebaseMod, cloudSyncMod]) => {
          if (cancelled) return;
          unsub = authMod.onAuthStateChanged(firebaseMod.auth, async (user) => {
            if (cancelled) return;
            setCurrentUser(user);
            setAuthReady(true);

            if (!user) {
              cloudHydratedUidRef.current = null;
              lastSyncedLibrarySignatureRef.current = '';
              cloudSyncMod.clearUserCloudCaches();
              clearAdminVerificationCache();
              return;
            }

            if (isCloudWriteCooldownActive() || isBrowserOffline()) {
              lastSyncedLibrarySignatureRef.current = buildLibrarySyncSignature(
                decksRef.current
              );
              cloudHydratedUidRef.current = user.uid;
              return;
            }

            setCloudSyncing(true);
            try {
              await cloudSyncMod.syncUserAccountsOnSignIn(user);
              const cloudLib = await cloudSyncMod.fetchUserCloudLibrary(user.uid);
              const presetIds = new Set(PRESET_DECKS.map((d) => d.id));
              const { mergedDecks, localUnsavedDecks } = mergeCloudLibraryWithLocalDecks({
                cloudDecks: cloudLib.decks,
                localDecks: decksRef.current,
                presetDeckIds: presetIds,
              });

              if (mergedDecks.length > 0) {
                setDecks(mergedDecks);
                if (!mergedDecks.some((d) => d.id === activeDeckIdRef.current)) {
                  setActiveDeckId(mergedDecks[0].id);
                }
              }

              if (localUnsavedDecks.length > 0 && user.emailVerified) {
                await cloudSyncMod.syncAllDecksAndFoldersToCloud(
                  user.uid,
                  [],
                  localUnsavedDecks
                );
              }

              lastSyncedLibrarySignatureRef.current = buildLibrarySyncSignature(
                mergedDecks.length > 0 ? mergedDecks : decksRef.current
              );
              cloudHydratedUidRef.current = user.uid;
            } catch (err) {
              if (isFirestoreQuotaError(err)) {
                markCloudQuotaExhausted();
                lastSyncedLibrarySignatureRef.current = buildLibrarySyncSignature(
                  decksRef.current
                );
                cloudHydratedUidRef.current = user.uid;
                showToast('Firestore daily free-tier quota limit reached — decks remain available locally');
              } else if (isFirestorePermissionError(err)) {
                lastSyncedLibrarySignatureRef.current = buildLibrarySyncSignature(
                  decksRef.current
                );
                cloudHydratedUidRef.current = user.uid;
                showToast('Cloud sync unavailable for this account — decks remain available locally');
              } else if (isFirestoreOfflineError(err)) {
                lastSyncedLibrarySignatureRef.current = buildLibrarySyncSignature(
                  decksRef.current
                );
                cloudHydratedUidRef.current = user.uid;
              } else {
                console.warn('Cloud library sync warning:', err);
              }
            } finally {
              setCloudSyncing(false);
            }
          });
        })
        .catch(() => {
          if (!cancelled) {
            setAuthReady(true);
          }
        });
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (unsub) unsub();
    };
  }, [buildLibrarySyncSignature]);

  // Debounced auto-save decks to Firestore whenever signed-in user edits
  useEffect(() => {
    const decision = shouldTriggerCloudAutoSave({
      currentUserUid: currentUser?.uid,
      cloudHydratedUid: cloudHydratedUidRef.current,
      writeCooldownActive: isCloudWriteCooldownActive(),
      decks,
      lastSyncedSignature: lastSyncedLibrarySignatureRef.current,
    });
    if (!decision.shouldSync || !currentUser || !currentUser.emailVerified) return;

    const currentSignature = decision.nextSignature;
    const uid = currentUser.uid;
    const limitSnapshot = inspectDecksCloudSyncLimits(decks);
    if (
      limitSnapshot.hasOversizedDecks &&
      limitSnapshot.signature &&
      lastWarnedOversizedSigRef.current !== limitSnapshot.signature
    ) {
      lastWarnedOversizedSigRef.current = limitSnapshot.signature;
    }
    const timer = window.setTimeout(() => {
      if (isCloudWriteCooldownActive()) return;
      setCloudSyncing(true);
      void import('./utils/cloudSync')
        .then(({ syncAllDecksAndFoldersToCloud }) =>
          syncAllDecksAndFoldersToCloud(uid, [], decks)
        )
        .then(() => {
          lastSyncedLibrarySignatureRef.current = currentSignature;
        })
        .catch((err) => {
          if (isFirestoreQuotaError(err)) {
            markCloudQuotaExhausted();
            lastSyncedLibrarySignatureRef.current = currentSignature;
            showToast('Firestore daily free-tier quota limit reached (resets tomorrow) — decks saved locally');
          } else if (isFirestorePermissionError(err)) {
            lastSyncedLibrarySignatureRef.current = currentSignature;
            showToast('Cloud sync unavailable for this account — decks saved locally');
          } else if (isFirestoreOfflineError(err)) {
            // Offline — keep changes locally without noisy warnings
          } else {
            console.warn('Cloud auto-save error:', err);
          }
        })
        .finally(() => setCloudSyncing(false));
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [currentUser, decks]);

  const cloudSyncLimitReport = useMemo<CloudSyncLibraryLimitReport>(
    () => inspectDecksCloudSyncLimits(decks),
    [decks]
  );

  const isCatalogHydrated = !loadingCardsJson && offlineSnapshotLoaded;

  // Automatically strip confirmed Token cards from saved decks only after catalog finishes loading
  useEffect(() => {
    if (!isCatalogHydrated) return;
    const preview = applyAutoStripTokensToDecks(decks, resolutionCatalog, {
      catalogReady: isCatalogHydrated,
    });
    if (!preview.changed) return;
    setDecks(
      (prev) =>
        applyAutoStripTokensToDecks(prev, resolutionCatalog, {
          catalogReady: isCatalogHydrated,
        }).decks
    );
  }, [isCatalogHydrated, resolutionCatalog, decks]);

  // Restore full cached Wiki cards, set directory, and banlist from IndexedDB on startup (offline resilience)
  useEffect(() => {
    let cancelled = false;
    loadOfflineSnapshot()
      .then((snapshot) => {
        if (cancelled) return;
        if (snapshot.banList) {
          setBanList((curr) => curr || snapshot.banList!);
        }
        if (snapshot.productSets && snapshot.productSets.length > 0) {
          setProductSets((curr) => {
            const merged = synchronizeAndIndexSets([PRODUCT_SETS, curr, snapshot.productSets!]);
            saveFastCachedSets(merged.sets, snapshot.setSyncedAt || Date.now());
            return merged.sets;
          });
        }
        if (snapshot.cards.length > 0) {
          const safeOfflineCards = snapshot.cards.filter((card) => {
            if (card.isWikiLoaded && isStaleSoulMagicHydration(card)) {
              return false;
            }
            const bundled = BUNDLED_CARD_BY_ID.get(card.id);
            if (!bundled) return true;
            return (
              normalizeCardNumber(bundled.cardNumber || '') ===
                normalizeCardNumber(card.cardNumber || '') &&
              normalizeCardName(bundled.name || '') === normalizeCardName(card.name || '')
            );
          });
          if (safeOfflineCards.length > 0) {
            setCardsMap(
              (prev) =>
                mergeCardsIntoMap(prev, safeOfflineCards, {
                  banList: snapshot.banList || null,
                  preferExisting: true,
                }).next
            );
          }
        }
        setOfflineSnapshotLoaded(true);
      })
      .catch(() => {
        if (!cancelled) setOfflineSnapshotLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Re-use cached set metadata or synchronize missing/stale directory metadata with Wiki server
  useEffect(() => {
    if (typeof window === 'undefined' || navigator.onLine === false) return;
    const SIX_HOURS_MS = 1000 * 60 * 60 * 6;
    const cached = loadFastCachedSets();
    if (
      cached &&
      cached.sets.length > PRODUCT_SETS.length &&
      Date.now() - cached.syncedAt < SIX_HOURS_MS
    ) {
      return;
    }

    let cancelled = false;
    fetch('/api/wiki/directory')
      .then((res) => (res.ok ? res.json() : null))
      .then((payload: { sets?: ProductSet[]; syncedAt?: number } | null) => {
        if (cancelled || !payload || !Array.isArray(payload.sets) || payload.sets.length === 0) {
          return;
        }
        const syncedAt = typeof payload.syncedAt === 'number' ? payload.syncedAt : Date.now();
        setProductSets((curr) => {
          const merged = synchronizeAndIndexSets([PRODUCT_SETS, curr, payload.sets!]);
          saveFastCachedSets(merged.sets, syncedAt);
          void saveOfflineMeta({ productSets: merged.sets, setSyncedAt: syncedAt });
          return merged.sets;
        });
      })
      .catch(() => {
        // Offline or unreachable — existing fast cache / IndexedDB metadata remains active
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const applyImportedCatalogAdditions = useCallback(
    (incomingSets: ProductSet[], incomingCards: BattleSpiritsCard[]) => {
      if (incomingSets.length > 0 || incomingCards.length > 0) {
        setProductSets((curr) => {
          const synced = synchronizeAndIndexSets([PRODUCT_SETS, curr, incomingSets], incomingCards);
          const nowTs = Date.now();
          saveFastCachedSets(synced.sets, nowTs);
          void saveOfflineMeta({ productSets: synced.sets, setSyncedAt: nowTs });
          return synced.sets;
        });
      }
      if (incomingCards.length > 0) {
        setCardsMap((prev) => {
          const { next } = mergeCardsIntoMap(prev, incomingCards, {
            banList,
            preferExisting: true,
            preserveSetCode: true,
          });
          return next;
        });
      }
    },
    [banList]
  );

  // Merge non-destructive server-imported & Firestore-published Wiki catalog additions
  useEffect(() => {
    if (typeof window === 'undefined') return;
    let cancelled = false;

    fetch('/api/catalog/imported')
      .then((res) => (res.ok ? res.json() : null))
      .then((payload: { sets?: ProductSet[]; cards?: BattleSpiritsCard[] } | null) => {
        if (cancelled || !payload) return;
        const sets = Array.isArray(payload.sets) ? payload.sets : [];
        const cards = Array.isArray(payload.cards) ? payload.cards : [];
        if (sets.length > 0 || cards.length > 0) {
          applyImportedCatalogAdditions(sets, cards);
        }
      })
      .catch(() => {
        // Offline / server unavailable — IndexedDB & local bundles handle cleanly
      });

    const cloudTimer = window.setTimeout(() => {
      void import('./utils/catalogCloudSync')
        .then(({ syncPublishedCatalogAdditionsOnStartup }) =>
          syncPublishedCatalogAdditionsOnStartup()
        )
        .then(({ sets, cards }) => {
          if (cancelled) return;
          if (sets.length > 0 || cards.length > 0) {
            applyImportedCatalogAdditions(sets, cards);
          }
        })
        .catch(() => {});
    }, 200);

    return () => {
      cancelled = true;
      window.clearTimeout(cloudTimer);
    };
  }, [applyImportedCatalogAdditions]);

  const activeSelectedCard = useMemo(
    () => (selectedCard ? cardsMap[selectedCard.id] || selectedCard : null),
    [selectedCard, cardsMap]
  );

  // Non-destructive live hydration shared between primary card detail and compare right-hand card
  const hydratedDetailAttemptedRef = useRef<Set<string>>(new Set());
  const requestCardHydration = useCallback(
    (targetCard: BattleSpiritsCard) => {
      if (typeof window === 'undefined' || navigator.onLine === false) return;
      if (!shouldHydrateCardDetail(targetCard)) return;
      if (hydratedDetailAttemptedRef.current.has(targetCard.id)) return;
      hydratedDetailAttemptedRef.current.add(targetCard.id);

      const lookupTitle = (targetCard.wikiTitle || targetCard.name || '').trim();
      if (!lookupTitle) return;

      const qs = new URLSearchParams({ title: lookupTitle });
      if (targetCard.name) qs.set('name', targetCard.name);
      if (targetCard.cardNumber) qs.set('cardNumber', targetCard.cardNumber);
      if (targetCard.setCode) qs.set('setCode', targetCard.setCode);
      if (targetCard.setName) qs.set('setName', targetCard.setName);
      if (targetCard.isRevival !== undefined) {
        qs.set('isRevival', String(Boolean(targetCard.isRevival)));
      }

      fetch(`/api/wiki/card?${qs.toString()}`)
        .then((res) => (res.ok ? res.json() : null))
        .then((payload: { card?: BattleSpiritsCard } | null) => {
          if (!payload?.card || !payload.card.isWikiLoaded) return;
          const hydratedCard: BattleSpiritsCard = {
            ...payload.card,
            id: targetCard.id,
          };
          setCardsMap((prev) => {
            const { next } = mergeCardsIntoMap(prev, [hydratedCard], {
              banList,
              preserveSetCode: true,
            });
            return next;
          });
        })
        .catch(() => {
          // Non-fatal on offline / unreachable Wiki
        });
    },
    [banList]
  );

  useEffect(() => {
    if (!activeSelectedCard) return;
    requestCardHydration(activeSelectedCard);
  }, [activeSelectedCard, requestCardHydration]);

  // Persist all hydrated or fetched card metadata into IndexedDB (debounced) so offline browsing & card details stay complete
  useEffect(() => {
    const timeout = window.setTimeout(() => {
      const toCache = Object.values(cardsMap).filter(
        (c) =>
          (Boolean(c.isWikiLoaded) || !BUNDLED_CARD_ID_SET.has(c.id)) &&
          !(c.isWikiLoaded && isStaleSoulMagicHydration(c))
      );
      if (toCache.length > 0) {
        void saveOfflineCards(toCache);
      }
    }, 650);
    return () => window.clearTimeout(timeout);
  }, [cardsMap]);

  // Persist any non-bundled wiki cards used in saved decks into localStorage as a fast synchronous backup
  useEffect(() => {
    try {
      let existingBackup: Record<string, BattleSpiritsCard> | undefined;
      try {
        const rawExisting = localStorage.getItem(STORAGE_WIKI_CARDS_KEY);
        if (rawExisting) {
          const parsed = JSON.parse(rawExisting);
          if (parsed && typeof parsed === 'object') {
            existingBackup = parsed as Record<string, BattleSpiritsCard>;
          }
        }
      } catch {
        // ignore parse errors
      }
      const toPersist = buildDeckWikiBackupCardsMap({
        decks,
        catalog: resolutionCatalog,
        bundledCardIds: BUNDLED_CARD_ID_SET,
        existingBackup,
      });
      localStorage.setItem(STORAGE_WIKI_CARDS_KEY, JSON.stringify(toPersist));
    } catch {
      // ignore quota errors
    }
  }, [decks, resolutionCatalog]);

  const showToast = useCallback((msg: string) => {
    setToastMsg(msg);
  }, []);

  const handleResetFilters = useCallback(() => {
    setFilters(INITIAL_FILTERS);
  }, []);

  useEffect(() => {
    return subscribeToLocalSharedFeaturedConfig((cfg) => {
      setSharedFeaturedMode(cfg.mode);
    });
  }, []);

  const handleChangeSharedFeaturedMode = useCallback(
    async (nextMode: FeaturedCardsMode) => {
      if (!authReady || adminLoading || !isAdmin || !currentUser) {
        throw new Error('Only authenticated administrators can change the Featured Cards mode.');
      }
      const { updateSharedFeaturedMode } = await import('./utils/featuredConfigSync');
      const updated = await updateSharedFeaturedMode(nextMode, currentUser);
      setSharedFeaturedMode(updated.mode);
    },
    [authReady, adminLoading, isAdmin, currentUser]
  );

  useEffect(() => {
    const handleOfflineReady = () => {
      try {
        const flagKey = 'bsdatabase_sw_cached_notified_v1';
        if (!localStorage.getItem(flagKey)) {
          localStorage.setItem(flagKey, '1');
          setToastMsg('Core card database cached for offline browsing');
        }
      } catch {
        setToastMsg('Core card database cached for offline browsing');
      }
    };
    window.addEventListener('bsdatabase:offline-ready', handleOfflineReady);
    return () => window.removeEventListener('bsdatabase:offline-ready', handleOfflineReady);
  }, []);

  useEffect(() => {
    if (!toastMsg) return;
    const t = setTimeout(() => setToastMsg(null), 2400);
    return () => clearTimeout(t);
  }, [toastMsg]);

  const indexedSetDirectory = useMemo(
    () => synchronizeAndIndexSets([productSets], allCardsList),
    [productSets, allCardsList]
  );

  const syncedProductSets = indexedSetDirectory.sets;

  const availableSets = useMemo(() => {
    const formatMatching = syncedProductSets.filter((s) =>
      matchesFormatFilter(s.formats, filters.format)
    );
    return sortSetsForFilterDropdown(formatMatching).map((s) => ({
      setCode: s.setCode,
      name: s.name,
      category: s.category,
    }));
  }, [syncedProductSets, filters.format]);

  const availableFamilies = useMemo(
    () => extractAvailableFamilies(allCardsList),
    [allCardsList]
  );

  const availableKeywords = useMemo(() => {
    const set = new Set<string>();
    allCardsList.forEach((c) => c.keywords.forEach((k) => set.add(k)));
    return Array.from(set).sort();
  }, [allCardsList]);

  const activeDeck = decks.find((d) => d.id === activeDeckId) || decks[0];
  const activeDeckFormat: GameFormat = activeDeck?.format || 'Eternal';

  const activeDeckSummary = useMemo(
    () => buildActiveDeckSummary(activeDeck, resolutionCatalog),
    [activeDeck, resolutionCatalog]
  );

  const activeDeckQtyMap = useMemo(
    () => buildActiveDeckQtyMap(activeDeckSummary),
    [activeDeckSummary]
  );

  const activeDeckTotal = activeDeckSummary.rawTotalCards;

  const updateFilters = useCallback(
    (nextOrUpdater: FilterState | ((prev: FilterState) => FilterState)) => {
      setFilters((prev) => {
        let next =
          typeof nextOrUpdater === 'function' ? nextOrUpdater(prev) : nextOrUpdater;
        if (next.format !== prev.format) {
          let resolvedSetCode = next.setCode;
          if (resolvedSetCode !== 'All') {
            const matchedSet =
              indexedSetDirectory.byCode.get(resolvedSetCode.toUpperCase()) ||
              indexedSetDirectory.byCode.get(normalizeSetCodeForClient(resolvedSetCode));
            if (!matchedSet || !matchesFormatFilter(matchedSet.formats, next.format)) {
              resolvedSetCode = 'All';
            }
          }
          next = { ...next, setCode: resolvedSetCode };
        }
        return next;
      });
    },
    [indexedSetDirectory]
  );

  const handleFormatSwitch = useCallback(
    (format: FormatFilter) => {
      updateFilters((prev) => ({ ...prev, format }));
    },
    [updateFilters]
  );

  const handleSearchQueryChange = useCallback((nextSearch: string) => {
    setFilters((prev) => {
      const hadQuery = prev.search.trim().length > 0;
      const hasQuery = nextSearch.trim().length > 0;
      let nextSort = prev.sortBy;
      if (!hadQuery && hasQuery && prev.sortBy === 'newest') {
        nextSort = 'relevance';
      } else if (hadQuery && !hasQuery && prev.sortBy === 'relevance') {
        nextSort = 'newest';
      }
      return {
        ...prev,
        search: nextSearch,
        sortBy: nextSort,
      };
    });
  }, []);

  const deferredSearch = useDeferredValue(filters.search);
  const deferredSetQuery = useDeferredValue(filters.setQuery);
  const isSearchPending =
    deferredSearch !== filters.search || deferredSetQuery !== filters.setQuery;

  const deferredFilters = useMemo<FilterState>(
    () =>
      deferredSearch === filters.search && deferredSetQuery === filters.setQuery
        ? filters
        : { ...filters, search: deferredSearch, setQuery: deferredSetQuery },
    [filters, deferredSearch, deferredSetQuery]
  );

  const releaseRankBySetCode = useMemo(() => {
    const map = new Map<string, number>();
    const total = syncedProductSets.length;
    syncedProductSets.forEach((s, idx) => {
      const rank = computeSetReleaseRank(s, idx, total);
      const upper = s.setCode.toUpperCase();
      const norm = normalizeSetIdentifier(s.setCode);
      map.set(upper, rank);
      if (norm) map.set(norm, rank);
    });
    return map;
  }, [syncedProductSets]);

  const knownSetCodes = useMemo(() => {
    const codes = new Set<string>(['TOKENS', 'REVIVAL']);
    for (const code of indexedSetDirectory.byCode.keys()) {
      codes.add(code);
    }
    return codes;
  }, [indexedSetDirectory]);

  const setLookupByCode = indexedSetDirectory.byCode;

  const cardCountsBySetCode = useMemo(
    () => computeCardCountsBySetCode(allCardsList),
    [allCardsList]
  );

  const matchedUnifiedSets = useMemo(() => {
    if (filters.setCode !== 'All') return [];
    const q = deferredSearch.trim();
    if (!q) return [];
    return matchSetsForUnifiedQuery(q, indexedSetDirectory, {
      format: filters.format,
      knownSetCodes,
      cardCountsBySetCode,
    });
  }, [
    filters.setCode,
    filters.format,
    deferredSearch,
    indexedSetDirectory,
    knownSetCodes,
    cardCountsBySetCode,
  ]);

  const consolidatedCatalog = useMemo(
    () => consolidateCatalogCards(allCardsList, syncedProductSets),
    [allCardsList, syncedProductSets]
  );

  const consolidatedFilterResult = useMemo(
    () =>
      filterConsolidatedCatalogCards(consolidatedCatalog, deferredFilters, {
        knownSetCodes,
        indexedSetDirectory,
        setLookupByCode,
        releaseRankBySetCode,
        preserveRequestedSort: true,
      }),
    [consolidatedCatalog, deferredFilters, knownSetCodes, releaseRankBySetCode, setLookupByCode, indexedSetDirectory]
  );

  const filteredCards = consolidatedFilterResult.cards;
  const filteredGroups = consolidatedFilterResult.groups;
  const matchedPrintingByCanonicalId = consolidatedFilterResult.matchedPrintingIdByCanonicalId;
  const matchedSideByCanonicalId = consolidatedFilterResult.matchedSideByCanonicalId;

  const effectiveWikiQuery = useMemo(() => {
    const q = filters.search.trim();
    const sq = filters.setQuery.trim();
    if (q && sq) return `${sq} ${q}`;
    if (q) return q;
    if (sq) return sq;
    if (filters.setCode !== 'All' && filters.setCode !== 'TOKENS' && filters.setCode !== 'REVIVAL') {
      return filters.setCode;
    }
    return '';
  }, [filters.search, filters.setQuery, filters.setCode]);

  const runLiveWikiSearch = useCallback(
    async (queryText: string, format: FormatFilter) => {
      const trimmed = queryText.trim();
      if (trimmed.length < 2) {
        setWikiSearchResults([]);
        setWikiSearchError(null);
        setWikiSearchQueryLoaded('');
        return;
      }

      if (wikiSearchAbortRef.current) {
        wikiSearchAbortRef.current.abort();
      }
      const controller = new AbortController();
      wikiSearchAbortRef.current = controller;

      setWikiSearchLoading(true);
      setWikiSearchError(null);
      try {
        const qs = new URLSearchParams({
          q: trimmed,
          format,
        });
        const res = await fetch(`/api/wiki/search?${qs.toString()}`, {
          signal: controller.signal,
        });
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data?.error || 'Live Wiki search failed');
        }
        const incoming = Array.isArray(data?.cards)
          ? (data.cards as BattleSpiritsCard[]).map((c) => normalizeCardForCatalog(c))
          : [];
        setWikiSearchResults(incoming);
        setWikiSearchQueryLoaded(trimmed);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setWikiSearchError(err instanceof Error ? err.message : 'Unable to reach Battle Spirits Wiki');
        setWikiSearchResults([]);
        setWikiSearchQueryLoaded(trimmed);
      } finally {
        if (!controller.signal.aborted) {
          setWikiSearchLoading(false);
        }
      }
    },
    []
  );

  // Auto-trigger live Wiki fallback search when offline DB finds 0 matches in Search tab
  useEffect(() => {
    if (activeTab !== 'search') return;
    if (isSearchPending) return;
    if (!effectiveWikiQuery || effectiveWikiQuery.length < 2) {
      setWikiSearchResults([]);
      setWikiSearchError(null);
      setWikiSearchQueryLoaded('');
      return;
    }
    if (filteredCards.length > 0) {
      // Clear stale results when query changes and local matches already exist
      if (wikiSearchQueryLoaded !== effectiveWikiQuery && wikiSearchResults.length > 0) {
        setWikiSearchResults([]);
        setWikiSearchQueryLoaded('');
      }
      return;
    }

    const timer = window.setTimeout(() => {
      void runLiveWikiSearch(effectiveWikiQuery, filters.format);
    }, 400);

    return () => {
      window.clearTimeout(timer);
    };
  }, [
    activeTab,
    isSearchPending,
    effectiveWikiQuery,
    filters.format,
    filteredCards.length,
    wikiSearchQueryLoaded,
    wikiSearchResults.length,
    runLiveWikiSearch,
  ]);

  // Consolidate and deduplicate live Wiki preview cards against already-loaded local catalog and preserve relevance ranking
  const consolidatedWikiPreview = useMemo(() => {
    if (wikiSearchResults.length === 0) {
      return { groups: [], cards: [] as BattleSpiritsCard[] };
    }
    const base = consolidateWikiPreviewCards(wikiSearchResults, allCardsList, syncedProductSets);
    const q = filters.search.trim();
    if (q && filters.sortBy === 'relevance' && base.pairedCatalogGroups.length > 1) {
      const sortedGroups = [...base.pairedCatalogGroups].sort((a, b) => {
        const scoreSide = (g: typeof a) => {
          const sA = scoreCardSearchMatch(g.canonicalCard, q);
          const sB = g.tenseiPair
            ? scoreCardSearchMatch(g.tenseiPair.sideBCanonical, q)
            : 0;
          return Math.max(sA, sB);
        };
        const diff = scoreSide(b) - scoreSide(a);
        if (diff !== 0) return diff;
        return (
          (a.canonicalCard.isRevival ? 1 : 0) - (b.canonicalCard.isRevival ? 1 : 0) ||
          a.canonicalCard.cardNumber.localeCompare(b.canonicalCard.cardNumber)
        );
      });
      return { groups: sortedGroups, cards: sortedGroups.map((g) => g.canonicalCard) };
    }
    return { groups: base.pairedCatalogGroups, cards: base.pairedCatalogCards };
  }, [wikiSearchResults, allCardsList, syncedProductSets, filters.search, filters.sortBy]);

  const uniqueWikiPreviewCards = consolidatedWikiPreview.cards;

  const handleRunActiveWikiSearch = useCallback(() => {
    void runLiveWikiSearch(effectiveWikiQuery, filters.format);
  }, [runLiveWikiSearch, effectiveWikiQuery, filters.format]);

  const navigableCards = useMemo(
    () =>
      buildNavigableCards({
        activeTab,
        filteredCards,
        activeDeckSummary,
        allCardsList,
        formatFilter: filters.format,
      }),
    [activeTab, filteredCards, activeDeckSummary, allCardsList, filters.format]
  );

  const activeFilterCount = useMemo(() => {
    let count = 0;
    if (filters.format !== 'All') count++;
    if (filters.version !== 'All') count++;
    if (filters.color !== 'All') count++;
    if (filters.type.length > 0) count++;
    if (filters.family !== 'All') count++;
    if (filters.rarity.length > 0) count++;
    if (filters.setCode !== 'All') count++;
    if (filters.setQuery.trim()) count++;
    if (filters.costBracket !== 'All') count++;
    if (filters.keyword !== 'All') count++;
    return count;
  }, [filters]);

  const activeFilterChips = useMemo(() => {
    const chips: { key: string; label: string; onRemove: () => void }[] = [];
    const trimmedSearch = filters.search.trim();
    if (trimmedSearch) {
      chips.push({
        key: 'search',
        label: `Search: "${trimmedSearch}"`,
        onRemove: () => handleSearchQueryChange(''),
      });
    }
    const trimmedSetQ = filters.setQuery.trim();
    if (trimmedSetQ) {
      chips.push({
        key: 'setQuery',
        label: `Set Query: "${trimmedSetQ}"`,
        onRemove: () => updateFilters((prev) => ({ ...prev, setQuery: '' })),
      });
    }
    if (filters.format !== 'All') {
      chips.push({
        key: 'format',
        label: `Format: ${filters.format}`,
        onRemove: () => handleFormatSwitch('All'),
      });
    }
    if (filters.version !== 'All') {
      chips.push({
        key: 'version',
        label: `Version: ${filters.version === 'Original' ? 'Non-Revival' : 'Revival'}`,
        onRemove: () => updateFilters((prev) => ({ ...prev, version: 'All' })),
      });
    }
    if (filters.color !== 'All') {
      chips.push({
        key: 'color',
        label: `Color: ${filters.color === 'Multicolor' ? 'Multi-Color' : filters.color}`,
        onRemove: () => updateFilters((prev) => ({ ...prev, color: 'All' })),
      });
    }
    for (const cardType of filters.type) {
      chips.push({
        key: `type-${cardType}`,
        label: `Type: ${cardType}`,
        onRemove: () =>
          updateFilters((prev) => ({
            ...prev,
            type: prev.type.filter((item) => item !== cardType),
          })),
      });
    }
    if (filters.costBracket !== 'All') {
      chips.push({
        key: 'costBracket',
        label: `Cost: ${filters.costBracket}`,
        onRemove: () => updateFilters((prev) => ({ ...prev, costBracket: 'All' })),
      });
    }
    for (const rarity of filters.rarity) {
      chips.push({
        key: `rarity-${rarity}`,
        label: `Rarity: ${rarity}`,
        onRemove: () =>
          updateFilters((prev) => ({
            ...prev,
            rarity: prev.rarity.filter((item) => item !== rarity),
          })),
      });
    }
    if (filters.setCode !== 'All') {
      chips.push({
        key: 'setCode',
        label: `Set: ${filters.setCode}`,
        onRemove: () => updateFilters((prev) => ({ ...prev, setCode: 'All' })),
      });
    }
    if (filters.family !== 'All') {
      chips.push({
        key: 'family',
        label: `Family: ${filters.family}`,
        onRemove: () => updateFilters((prev) => ({ ...prev, family: 'All' })),
      });
    }
    if (filters.keyword !== 'All') {
      chips.push({
        key: 'keyword',
        label: `Mechanic: ${filters.keyword}`,
        onRemove: () => updateFilters((prev) => ({ ...prev, keyword: 'All' })),
      });
    }
    return chips;
  }, [filters, handleFormatSwitch, handleSearchQueryChange, updateFilters]);

  const getMaxCopies = (card?: BattleSpiritsCard) => getMaxCardCopies(card);

  const handleUpdateDeckQty = useCallback(
    (cardId: string, delta: number) => {
      if (!activeDeck) {
        showToast('Create a deck in Decks first to add cards');
        return;
      }
      if (!Number.isFinite(delta) || !Number.isInteger(delta) || delta === 0) {
        return;
      }

      const targetDeck = decksRef.current.find((d) => d.id === activeDeck.id) || activeDeck;
      const targetRes = resolveDeckEntryCard({ cardId, quantity: 1 }, resolutionCatalog);
      const preview = applyDeckQtyUpdate(
        targetDeck.entries,
        cardId,
        delta,
        resolutionCatalog
      );

      const targetCard = targetRes.status === 'resolved' ? targetRes.card : undefined;
      if (preview.blockedReason) {
        if (preview.blockedReason === 'invalid_card_id') {
          showToast(formatBlockedPreservedDeckMessage({ blockedReason: 'invalid_card_id' }));
        } else if (preview.blockedReason === 'ambiguous') {
          showToast('Card ID is ambiguous between multiple cards — disambiguate before editing');
        } else if (preview.blockedReason === 'unresolved') {
          showToast('Card record is unavailable — unresolved entry preserved');
        } else if (preview.blockedReason === 'token') {
          showToast(`${targetCard?.name || 'Token'} is a Token card and is used outside the main deck`);
        } else if (preview.blockedReason === 'banned') {
          showToast(`${targetCard?.name || 'Card'} is Banned (0 copies allowed)`);
        } else if (preview.blockedReason === 'max_copies') {
          const maxCopies = preview.maxCopies ?? getMaxCardCopies(targetCard);
          showToast(
            `Max ${maxCopies} ${maxCopies === 1 ? 'copy' : 'copies'} of ${
              targetCard?.name || 'card'
            } allowed`
          );
        } else {
          showToast(
            formatBlockedPreservedDeckMessage({
              blockedReason: preview.blockedReason,
              card: targetCard,
              maxCopies: preview.maxCopies,
              rawCardId: cardId,
            })
          );
        }
        return;
      }

      if (!preview.changed) {
        return;
      }

      setDecks(
        (prev) =>
          applyDeckQtyUpdateToDecks(prev, activeDeck.id, cardId, delta, resolutionCatalog).decks
      );

      if (delta > 0 && targetCard) {
        const maxCopies = preview.maxCopies ?? getMaxCardCopies(targetCard);
        showToast(
          formatDeckQtyAddToastMessage(targetCard, targetDeck, preview.nextQty, maxCopies)
        );
      }
    },
    [activeDeck, resolutionCatalog, showToast]
  );

  const handleResolveAmbiguousEntry = useCallback(
    (deckId: string, rawCardId: string, chosenCanonicalCardId: string) => {
      const liveTargetDeck = decksRef.current.find((d) => d.id === deckId);
      if (!liveTargetDeck) {
        showToast(
          formatBlockedPreservedDeckMessage({ blockedReason: 'entry_verification_failed' })
        );
        return;
      }
      const preview = resolveAmbiguousDeckEntryWithOutcome(
        liveTargetDeck.entries,
        rawCardId,
        chosenCanonicalCardId,
        resolutionCatalog
      );
      if (!preview.changed || preview.blockedReason) {
        showToast(preview.message);
        return;
      }
      setDecks(
        (prev) =>
          applyResolveAmbiguousEntryToDecks(
            prev,
            deckId,
            rawCardId,
            chosenCanonicalCardId,
            resolutionCatalog
          ).decks
      );
      showToast(preview.message);
    },
    [resolutionCatalog, showToast]
  );

  const handleRemovePreservedEntry = useCallback(
    (deckId: string, target: RemovePreservedDeckEntryTarget): boolean => {
      const liveTargetDeck = decksRef.current.find((d) => d.id === deckId);
      if (!liveTargetDeck) {
        showToast(
          formatBlockedPreservedDeckMessage({ blockedReason: 'entry_verification_failed' })
        );
        return false;
      }
      const preview = removePreservedDeckEntry(
        liveTargetDeck.entries,
        target,
        resolutionCatalog
      );
      if (!preview.removed || preview.blockedReason) {
        showToast(
          formatBlockedPreservedDeckMessage({
            blockedReason: preview.blockedReason,
            rawCardId: target.expectedRawCardId,
          })
        );
        return false;
      }
      setDecks(
        (prev) =>
          applyRemovePreservedEntryToDecks(prev, deckId, target, resolutionCatalog).decks
      );
      const trimmedLabel = preview.removedEntry?.cardId?.trim() || '(empty ID)';
      showToast(
        `Removed preserved entry "${trimmedLabel}" (×${
          preview.removedEntry?.quantity ?? target.expectedQuantity
        })`
      );
      return true;
    },
    [resolutionCatalog, showToast]
  );

  const handleQuickAddToDeck = useCallback(
    (card: BattleSpiritsCard) => {
      const current = activeDeckQtyMap[card.id] || 0;
      if (isTokenCard(card)) {
        if (current > 0) {
          handleUpdateDeckQty(card.id, -current);
          showToast(`Removed Token ${card.name} from ${activeDeck?.name}`);
        } else {
          showToast(`${card.name} is a Token card and is used outside the main deck`);
        }
        return;
      }
      const maxCopies = getMaxCardCopies(card);
      if (current >= maxCopies) {
        handleUpdateDeckQty(card.id, -maxCopies);
        showToast(`Removed ${card.name} from ${activeDeck?.name}`);
      } else {
        handleUpdateDeckQty(card.id, 1);
      }
    },
    [activeDeckQtyMap, activeDeck?.name, handleUpdateDeckQty, showToast]
  );

  const handleCreateDeck = useCallback(
    (name: string, format: GameFormat, archetype: string) => {
      const id = `deck-${Date.now()}`;
      const newDeck: Deck = {
        id,
        name,
        format,
        archetype,
        updatedAt: new Date().toISOString().slice(0, 10),
        entries: [],
      };
      setDecks((prev) => [newDeck, ...prev]);
      setActiveDeckId(id);
      showToast(`Created ${format} deck "${name}"`);
    },
    [showToast]
  );

  const handleChangeDeckFormat = useCallback(
    (deckId: string, format: GameFormat) => {
      setDecks((prev) =>
        prev.map((d) =>
          d.id === deckId
            ? { ...d, format, updatedAt: new Date().toISOString().slice(0, 10) }
            : d
        )
      );
      showToast(`Switched deck format to ${format}`);
    },
    [showToast]
  );

  const handleRemoveIllegalCards = useCallback(
    (deckId: string) => {
      const targetDeck = decksRef.current.find((d) => d.id === deckId);
      const preview = targetDeck
        ? removeIllegalDeckCards(targetDeck.entries, targetDeck.format, resolutionCatalog)
        : null;

      setDecks((prev) => applyRemoveIllegalCardsToDecks(prev, deckId, resolutionCatalog).decks);

      if (preview) {
        showToast(formatRemoveIllegalCardsToastMessage(preview));
      } else {
        showToast('Removed banned/illegal cards and enforced restrictions');
      }
    },
    [resolutionCatalog, showToast]
  );

  const handleDeleteDeck = useCallback(
    (deckId: string) => {
      const target = decksRef.current.find((d) => d.id === deckId);
      setDecks((prev) => {
        const filtered = prev.filter((d) => d.id !== deckId);
        if (activeDeckId === deckId) {
          setActiveDeckId(filtered[0]?.id || '');
        }
        return filtered;
      });
      if (target) {
        showToast(`Deleted "${target.name}"`);
      }
      if (currentUser) {
        void import('./utils/cloudSync')
          .then(({ deleteCloudDeck }) => deleteCloudDeck(currentUser.uid, deckId))
          .catch(() => {});
      }
    },
    [activeDeckId, currentUser, showToast]
  );

  const handleImportDeckEntries = useCallback(
    ({
      mode,
      entries,
      newDeckName,
      newDeckFormat,
      newDeckArchetype,
    }: {
      mode: 'replace' | 'merge' | 'new';
      entries: DeckEntry[];
      newDeckName?: string;
      newDeckFormat?: GameFormat;
      newDeckArchetype?: string;
    }) => {
      const today = new Date().toISOString().slice(0, 10);
      if (mode === 'new' || !activeDeck) {
        const id = `deck-${Date.now()}`;
        const fmt: GameFormat = newDeckFormat || 'Eternal';
        const name = (newDeckName || '').trim() || `Imported ${fmt} Deck`;
        const newDeck: Deck = {
          id,
          name,
          format: fmt,
          archetype: (newDeckArchetype || '').trim() || 'Imported List',
          updatedAt: today,
          entries,
        };
        setDecks((prev) => [newDeck, ...prev]);
        setActiveDeckId(id);
        const total = entries.reduce((s, e) => s + e.quantity, 0);
        showToast(`Imported ${total} cards into "${name}"`);
        return;
      }

      setDecks((prev) =>
        prev.map((deck) => {
          if (deck.id !== activeDeck.id) return deck;
          return {
            ...deck,
            updatedAt: today,
            entries,
          };
        })
      );
      const total = entries.reduce((s, e) => s + e.quantity, 0);
      showToast(
        mode === 'replace'
          ? `Replaced "${activeDeck.name}" with ${total} imported cards`
          : `Merged list into "${activeDeck.name}" (${total} cards total)`
      );
    },
    [activeDeck, showToast]
  );

  const sharedDeckResolution = useMemo(() => {
    if (!pendingSharedDeck) return null;
    return verifyPersistableSharedDeckResolution(
      resolveSharedDeckPayload(pendingSharedDeck.entries, resolutionCatalog),
      resolutionCatalog
    );
  }, [pendingSharedDeck, resolutionCatalog]);

  const sharedDeckImportPreview = useMemo(
    () =>
      buildSharedDeckImportPlan({
        sharedDeck: pendingSharedDeck,
        sharedResolution: sharedDeckResolution,
        existingEntries: [],
        mode: 'new',
        catalog: resolutionCatalog,
      }),
    [pendingSharedDeck, sharedDeckResolution, resolutionCatalog]
  );

  const handleConfirmSharedImport = (mode: 'replace' | 'merge' | 'new') => {
    if (!pendingSharedDeck || !sharedDeckResolution) {
      showToast('Shared deck is empty or invalid — existing decks unchanged');
      return;
    }

    const targetDeck = activeDeck
      ? decksRef.current.find((d) => d.id === activeDeck.id) || activeDeck
      : undefined;
    const previewResult = applySharedDeckImportToDecks({
      decks: targetDeck ? [targetDeck] : [],
      activeDeckId: targetDeck?.id || '',
      sharedDeck: pendingSharedDeck,
      mode,
      catalog: resolutionCatalog,
      newDeckId: mode === 'new' ? `deck-${Date.now()}` : undefined,
    });

    if (!previewResult.changed || !previewResult.plan.valid) {
      showToast(
        formatSharedDeckImportToastMessage({
          mode,
          targetDeckName: previewResult.targetDeckName || pendingSharedDeck.name,
          plan: previewResult.plan,
        })
      );
      return;
    }

    const nextNewDeckId = mode === 'new' ? previewResult.activeDeckId : '';
    setDecks((prev) =>
      applySharedDeckImportToDecks({
        decks: prev,
        activeDeckId: targetDeck?.id || '',
        sharedDeck: pendingSharedDeck,
        mode,
        catalog: resolutionCatalog,
        newDeckId: nextNewDeckId || undefined,
      }).decks
    );
    if (mode === 'new' && nextNewDeckId) {
      setActiveDeckId(nextNewDeckId);
    }

    showToast(
      formatSharedDeckImportToastMessage({
        mode,
        targetDeckName: previewResult.targetDeckName,
        plan: previewResult.plan,
      })
    );

    navigateToTab('decks');
    setPendingSharedDeck(null);
  };

  const openSearchTabCallback = useCallback(() => {
    navigateToTab('search');
    setTimeout(() => searchInputRef.current?.focus(), 60);
  }, [navigateToTab]);

  const openSearchTab = () => {
    openSearchTabCallback();
  };

  const openSetInSearch = useCallback(
    (setCode: string) => {
      const normalizedCode = normalizeSetIdentifier(setCode) || setCode.toUpperCase();
      const targetSet =
        indexedSetDirectory.byCode.get(normalizedCode) ||
        indexedSetDirectory.byCode.get(setCode.toUpperCase());
      let nextFormat = filters.format;
      if (targetSet && !matchesFormatFilter(targetSet.formats, nextFormat)) {
        nextFormat = targetSet.formats.includes('Standard') ? 'Standard' : 'Eternal';
      }
      skipScrollRestoreRef.current = true;
      scrollYByTabRef.current.search = 0;
      setFilters({ ...INITIAL_FILTERS, format: nextFormat, setCode: targetSet?.setCode || setCode });
      navigateToTab('search');
      if (typeof window !== 'undefined') {
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    },
    [indexedSetDirectory, filters.format, navigateToTab]
  );

  const activeSetMeta = useMemo(() => {
    if (filters.setCode !== 'All') {
      const norm = normalizeSetIdentifier(filters.setCode) || filters.setCode.toUpperCase();
      return (
        indexedSetDirectory.byCode.get(norm) ||
        indexedSetDirectory.byCode.get(filters.setCode.toUpperCase())
      );
    }
    if (filters.setQuery.trim()) {
      const intent = resolveSearchSetIntent(
        filters.setQuery,
        knownSetCodes,
        indexedSetDirectory.numericSetCodes
      );
      if (intent?.exactSetCode) {
        const meta = setLookupByCode.get(intent.exactSetCode);
        if (meta && matchesFormatFilter(meta.formats, filters.format)) {
          return meta;
        }
      }
    }
    if (filters.search.trim()) {
      const intent = resolveSearchSetIntent(
        filters.search,
        knownSetCodes,
        indexedSetDirectory.numericSetCodes
      );
      if (intent?.exactSetCode) {
        const meta = setLookupByCode.get(intent.exactSetCode);
        if (meta && matchesFormatFilter(meta.formats, filters.format)) {
          return meta;
        }
      }
    }
    return undefined;
  }, [
    filters.setCode,
    filters.setQuery,
    filters.search,
    filters.format,
    indexedSetDirectory,
    knownSetCodes,
    setLookupByCode,
  ]);

  const handleGoogleSignIn = useCallback(async () => {
    if (signingIn) return;
    setSigningIn(true);
    try {
      const { signInWithGoogle } = await import('./firebase');
      const user = await signInWithGoogle();
      if (user) {
        showToast(`Signed in as ${user.displayName || user.email || 'Player'} — Cloud Sync active`);
      }
    } catch (err: any) {
      const code = String(err?.code || '');
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        showToast('Google sign-in cancelled');
      } else if (code === 'auth/unauthorized-domain') {
        showToast('Google sign-in requires an authorized domain in Firebase Authentication settings');
      } else if (code === 'auth/popup-blocked') {
        showToast('Google sign-in popup was blocked by the browser — please allow popups');
      } else {
        showToast('Could not complete Google sign-in — check popup permissions');
      }
    } finally {
      setSigningIn(false);
    }
  }, [signingIn, showToast]);

  const handleGoogleSignOut = useCallback(async () => {
    try {
      const [{ signOutGoogle }, { clearUserCloudCaches }] = await Promise.all([
        import('./firebase'),
        import('./utils/cloudSync'),
      ]);
      clearUserCloudCaches(currentUser?.uid);
      clearAdminVerificationCache(currentUser?.uid);
      await signOutGoogle();
      showToast('Signed out from Google Cloud');
    } catch {
      showToast('Unable to sign out right now');
    }
  }, [currentUser?.uid, showToast]);

  const handleManualCloudSync = useCallback(async () => {
    if (!currentUser || cloudSyncing) return;
    if (!currentUser.emailVerified) {
      showToast('Verify your email address to enable cloud sync — decks remain saved locally');
      return;
    }
    if (isCloudWriteCooldownActive()) {
      showToast('Firestore daily free-tier quota reached (resets tomorrow) — decks saved locally');
      return;
    }
    if (isBrowserOffline()) {
      showToast('You are offline — decks remain saved locally');
      return;
    }
    setCloudSyncing(true);
    try {
      const limitReport = inspectDecksCloudSyncLimits(decksRef.current);
      const { syncAllDecksAndFoldersToCloud } = await import('./utils/cloudSync');
      await syncAllDecksAndFoldersToCloud(currentUser.uid, [], decksRef.current, { force: true });
      lastSyncedLibrarySignatureRef.current = buildLibrarySyncSignature(decksRef.current);
      if (limitReport.hasOversizedDecks) {
        if (limitReport.signature) {
          lastWarnedOversizedSigRef.current = limitReport.signature;
        }
        const plural = limitReport.oversizedDecks.length > 1;
        showToast(
          `Normal entries synced to Google Cloud — oversized local deck${plural ? 's' : ''} kept intact locally (cloud copy clamped to Firestore limits)`
        );
      } else {
        showToast(`Saved ${decksRef.current.length} decks to Google Cloud`);
      }
    } catch (err) {
      if (isFirestoreQuotaError(err)) {
        markCloudQuotaExhausted();
        showToast('Firestore daily free-tier quota limit reached (resets tomorrow) — decks remain saved locally');
      } else if (isFirestorePermissionError(err)) {
        showToast('Cloud sync unavailable for this account — decks remain saved locally');
      } else if (isFirestoreOfflineError(err)) {
        showToast('Cloud is offline — decks remain saved locally');
      } else {
        showToast('Cloud sync failed — please retry');
      }
    } finally {
      setCloudSyncing(false);
    }
  }, [currentUser, cloudSyncing, buildLibrarySyncSignature, showToast]);

  const handleReturnCatalog = useCallback(() => navigateToTab('catalog'), [navigateToTab]);
  const triggerGoogleSignIn = useCallback(() => void handleGoogleSignIn(), [handleGoogleSignIn]);
  const triggerGoogleSignOut = useCallback(() => void handleGoogleSignOut(), [handleGoogleSignOut]);
  const triggerManualCloudSync = useCallback(
    () => void handleManualCloudSync(),
    [handleManualCloudSync]
  );

  const navItems: {
    id: AppTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }[] = [
    { id: 'catalog', label: 'Catalog', icon: Grid },
    { id: 'search', label: 'Search', icon: Search },
    { id: 'decks', label: 'Decks', icon: Layers },
    { id: 'settings', label: 'Settings', icon: Settings },
  ];

  const centerNavItems = navItems.filter((item) => item.id !== 'settings');

  return (
    <div className="min-h-screen flex flex-col bg-[#F7F8FA] text-[#111318]">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[70] focus:px-4 focus:py-2 focus:rounded-xl focus:bg-slate-900 focus:text-white focus:text-xs focus:font-semibold focus:shadow-lg"
      >
        Skip to main content
      </a>

      {/* Compact Sticky Top Bar: 48px on mobile, 64px on desktop */}
      <header className="sticky top-0 z-30 h-12 lg:h-16 bg-white/95 backdrop-blur-md border-b border-slate-200">
        <div className="max-w-7xl mx-auto h-full px-3 sm:px-6 flex items-center justify-between gap-3 sm:gap-6">
          <button
            type="button"
            onClick={handleReturnCatalog}
            aria-label="Battle Spirits Database Home"
            className="inline-flex items-center shrink-0 rounded-xl py-0.5 hover:opacity-90 transition-opacity cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-600/40"
          >
            <AppLogo size="md" alt="Battle Spirits" />
          </button>

          <nav className="hidden lg:flex items-center gap-6" aria-label="Primary Navigation">
            {centerNavItems.map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => (item.id === 'search' ? openSearchTab() : navigateToTab(item.id))}
                  aria-current={active ? 'page' : undefined}
                  className={`py-2 text-sm font-semibold whitespace-nowrap shrink-0 border-b-2 transition-colors inline-flex items-center gap-1.5 cursor-pointer ${
                    active
                      ? 'text-slate-900 border-red-600'
                      : 'text-slate-500 border-transparent hover:text-slate-900'
                  }`}
                >
                  {item.id === 'search' && <Search className="w-3.5 h-3.5" />}
                  <span>{item.label}</span>
                  {item.id === 'decks' && (
                    <span className="font-mono text-xs text-slate-500 tabular-nums">
                      ({decks.length})
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Most-Right Header Button: Settings (contains profile, Google sign-in/out, sync, offline DB, rules) */}
          <div className="flex items-center justify-end shrink-0">
            <button
              type="button"
              onClick={() => navigateToTab('settings')}
              aria-current={activeTab === 'settings' ? 'page' : undefined}
              aria-label="Settings, Profile, Account and Official Rules"
              className={`min-h-[36px] lg:min-h-[40px] px-3 sm:px-3.5 rounded-xl border text-xs font-semibold whitespace-nowrap shrink-0 inline-flex items-center gap-2 transition-colors cursor-pointer ${
                activeTab === 'settings'
                  ? 'bg-slate-900 border-slate-900 text-white'
                  : 'bg-white border-slate-200 text-slate-800 hover:bg-slate-50'
              }`}
            >
              {currentUser?.photoURL ? (
                <img
                  src={currentUser.photoURL}
                  alt={currentUser.displayName || 'Account'}
                  referrerPolicy="no-referrer"
                  className="w-5 h-5 rounded-full object-cover"
                />
              ) : currentUser ? (
                <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
              ) : null}
              <Settings className="w-4 h-4 shrink-0" />
              <span>Settings</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main
        id="main-content"
        tabIndex={-1}
        className="flex-1 w-full max-w-7xl mx-auto px-4 sm:px-6 pt-4 pb-24 lg:py-8 focus:outline-none"
      >
        {visitedTabs.catalog && (
          <div
            hidden={activeTab !== 'catalog'}
            aria-hidden={activeTab !== 'catalog'}
            className={activeTab === 'catalog' ? undefined : 'hidden'}
          >
            <CatalogMenuView
              productSets={syncedProductSets}
              cards={allCardsList}
              cardsById={cardsMap}
              groupByMemberId={consolidatedCatalog.pairedGroupByMemberId}
              activeDeckQtyMap={activeDeckQtyMap}
              activeFormat={filters.format}
              currentUser={currentUser}
              authReady={authReady}
              isAdmin={isAdmin}
              adminLoading={adminLoading}
              sharedFeaturedMode={sharedFeaturedMode}
              onChangeSharedFeaturedMode={isAdmin ? handleChangeSharedFeaturedMode : undefined}
              onNotify={showToast}
              onChangeFormat={handleFormatSwitch}
              onOpenSetInSearch={openSetInSearch}
              onOpenSearch={openSearchTabCallback}
              onSelectCard={setSelectedCard}
              onAddToDeck={handleQuickAddToDeck}
              isActive={activeTab === 'catalog'}
            />
          </div>
        )}

        {visitedTabs.search && (
          <div
            hidden={activeTab !== 'search'}
            aria-hidden={activeTab !== 'search'}
            className={
              activeTab === 'search'
                ? 'grid grid-cols-1 lg:grid-cols-12 gap-6 items-start'
                : 'hidden'
            }
          >
            {/* Desktop Inline Filter Sidebar (Fixed to Viewport with Independent Scroll) */}
            <aside className="hidden lg:flex lg:flex-col lg:col-span-3 sticky top-20 max-h-[calc(100vh-6rem)] bg-white border border-slate-200 rounded-2xl overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between gap-2 shrink-0 bg-white">
                <div className="flex items-center gap-2">
                  <h2 className="font-display text-sm font-bold text-slate-900">Filters</h2>
                  {activeFilterCount > 0 && (
                    <button
                      type="button"
                      onClick={handleResetFilters}
                      className="text-[11px] font-semibold text-red-700 hover:underline cursor-pointer"
                    >
                      Reset ({activeFilterCount})
                    </button>
                  )}
                </div>
                <span className="font-mono text-xs text-slate-500 tabular-nums">
                  {filteredCards.length} / {consolidatedCatalog.pairedCatalogCards.length}
                </span>
              </div>
              <div className="p-4 overflow-y-auto flex-1">
                <Suspense fallback={null}>
                  <FilterControls
                    filters={filters}
                    availableSets={availableSets}
                    availableFamilies={availableFamilies}
                    availableKeywords={availableKeywords}
                    onChange={updateFilters}
                    onReset={handleResetFilters}
                  />
                </Suspense>
              </div>
            </aside>

            {/* Card Search Feed */}
            <section className="lg:col-span-9 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
                <div>
                  <h1 className="font-display text-xl sm:text-2xl font-bold text-slate-900">
                    {activeSetMeta
                      ? `${activeSetMeta.setCode}: ${activeSetMeta.name}`
                      : 'Find a Card'}
                  </h1>
                  <p className="text-xs sm:text-sm text-slate-500">
                    {activeSetMeta
                      ? `${activeSetMeta.blockLabel} · ${activeSetMeta.releaseDate}`
                      : filters.format === 'Standard'
                      ? 'Standard Format: 26RBS, 26RSD, RP26, PX26 & Standard Tokens.'
                      : filters.format === 'Eternal'
                      ? 'Eternal Era: BS01–BS77, SD01–SD70, CB01–CB34, CBX01, BSC01–BSC51, PB01–PB50, PC01–PC12 & Promos.'
                      : 'Search offline English cards across BS01–BS77, Collab, Supplementary, PB, PC, SD, 26R Standard, Tokens, and Promos.'}
                  </p>
                </div>

                <div className="flex flex-wrap items-center justify-between sm:justify-end gap-2">
                  <div
                    role="group"
                    aria-label="Filter search by card version"
                    className="inline-flex items-center gap-1 p-1 bg-slate-200/80 rounded-xl"
                  >
                    {(
                      [
                        { id: 'All', label: 'All' },
                        { id: 'Original', label: 'Non-Revival' },
                        { id: 'Revival', label: 'Revival' },
                      ] as const
                    ).map((ver) => (
                      <button
                        key={ver.id}
                        type="button"
                        onClick={() => updateFilters({ ...filters, version: ver.id })}
                        aria-pressed={filters.version === ver.id}
                        className={`min-h-[36px] px-2.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                          filters.version === ver.id
                            ? ver.id === 'Revival'
                              ? 'bg-emerald-700 text-white shadow-sm'
                              : 'bg-white text-slate-900 shadow-sm'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {ver.label}
                      </button>
                    ))}
                  </div>

                  <div
                    role="group"
                    aria-label="Filter search by format"
                    className="inline-flex items-center gap-1 p-1 bg-slate-200/80 rounded-xl"
                  >
                    {(['All', 'Standard', 'Eternal'] as FormatFilter[]).map((fmt) => (
                      <button
                        key={fmt}
                        type="button"
                        onClick={() => handleFormatSwitch(fmt)}
                        aria-pressed={filters.format === fmt}
                        className={`min-h-[36px] px-3 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                          filters.format === fmt
                            ? fmt === 'Standard'
                              ? 'bg-sky-700 text-white shadow-sm'
                              : fmt === 'Eternal'
                              ? 'bg-amber-700 text-white shadow-sm'
                              : 'bg-white text-slate-900 shadow-sm'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {fmt}
                      </button>
                    ))}
                  </div>
                  <div className="flex items-center gap-2">
                    <label htmlFor="search-header-sort" className="sr-only">
                      Sort cards
                    </label>
                    <select
                      id="search-header-sort"
                      aria-label="Sort cards"
                      value={filters.sortBy}
                      onChange={(e) =>
                        updateFilters({
                          ...filters,
                          sortBy: e.target.value as SortOption,
                        })
                      }
                      className="min-h-[38px] px-2.5 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-red-600 cursor-pointer"
                    >
                      <option value="newest">Sort: Newest Set First</option>
                      <option value="relevance">Sort: Best Match (Relevance)</option>
                      <option value="number">Sort: Set &amp; Number</option>
                      <option value="rarity-desc">Sort: Highest Rarity</option>
                      <option value="color">Sort: Color</option>
                      <option value="cost-asc">Sort: Cost (Low–High)</option>
                      <option value="cost-desc">Sort: Cost (High–Low)</option>
                      <option value="bp-desc">Sort: Highest BP</option>
                      <option value="name">Sort: Name (A–Z)</option>
                    </select>
                    <div className="text-xs font-mono tabular-nums text-slate-500 shrink-0">
                      {filteredCards.length} cards
                    </div>
                  </div>
                </div>
              </div>

              {/* Unified Global Search Input + Mobile Filter Trigger */}
              <div className="flex items-center gap-2">
                <div className="relative flex-1 min-w-0">
                  <Search className="w-4 h-4 text-slate-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    ref={searchInputRef}
                    type="search"
                    value={filters.search}
                    onChange={(e) => handleSearchQueryChange(e.target.value)}
                    placeholder={UNIFIED_SEARCH_PLACEHOLDER}
                    aria-label="Search cards, IDs, families, keywords, effects, set codes, or set names"
                    className="w-full min-h-[44px] pl-10 pr-10 rounded-xl bg-white border border-slate-200 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-red-600"
                  />
                  {filters.search ? (
                    <button
                      type="button"
                      onClick={() => handleSearchQueryChange('')}
                      className="min-h-[44px] min-w-[44px] flex items-center justify-center absolute right-0 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                      aria-label="Clear search"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  ) : (
                    <kbd
                      aria-hidden="true"
                      className="hidden sm:inline-flex items-center justify-center px-1.5 py-0.5 rounded border border-slate-200 bg-slate-50 font-mono text-[11px] font-semibold text-slate-400 absolute right-3 top-1/2 -translate-y-1/2 pointer-events-none"
                    >
                      /
                    </kbd>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => setFilterSheetOpen(true)}
                  className="lg:hidden min-h-[44px] px-3.5 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-800 inline-flex items-center gap-2 shrink-0 hover:bg-slate-50 cursor-pointer"
                >
                  <SlidersHorizontal className="w-4 h-4" />
                  <span>Filter</span>
                  {activeFilterCount > 0 && (
                    <span className="font-mono text-red-700 tabular-nums">
                      ({activeFilterCount})
                    </span>
                  )}
                </button>
              </div>

              {/* Thumb-Friendly Horizontal Attribute Bar */}
              <div
                role="group"
                aria-label="Filter by attribute color"
                className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-1"
              >
                <button
                  type="button"
                  onClick={() => updateFilters((prev) => ({ ...prev, color: 'All' }))}
                  aria-pressed={filters.color === 'All'}
                  className={`min-h-[44px] px-4 rounded-xl text-xs font-semibold whitespace-nowrap shrink-0 border transition-colors cursor-pointer ${
                    filters.color === 'All'
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-700 border-slate-200 hover:border-slate-300'
                  }`}
                >
                  All Colors
                </button>
                <button
                  type="button"
                  onClick={() =>
                    updateFilters((prev) => ({
                      ...prev,
                      color: prev.color === 'Multicolor' ? 'All' : 'Multicolor',
                    }))
                  }
                  aria-pressed={filters.color === 'Multicolor'}
                  className={`min-h-[44px] px-3.5 rounded-xl text-xs font-semibold whitespace-nowrap shrink-0 border inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                    filters.color === 'Multicolor'
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-800 border-slate-200 hover:border-slate-300'
                  }`}
                >
                  <span className="inline-flex items-center -space-x-1">
                    <SymbolIcon color="Red" size="xs" variant="gem" />
                    <SymbolIcon color="Blue" size="xs" variant="gem" />
                  </span>
                  <span>Multi-Color</span>
                </button>
                {ALL_COLORS.map((color) => {
                  const active = filters.color === color;
                  const meta = COLOR_META[color];
                  return (
                    <button
                      key={color}
                      type="button"
                      onClick={() =>
                        updateFilters((prev) => ({
                          ...prev,
                          color: prev.color === color ? 'All' : color,
                        }))
                      }
                      aria-pressed={active}
                      className={`min-h-[44px] px-3.5 rounded-xl text-xs font-semibold whitespace-nowrap shrink-0 border inline-flex items-center gap-1.5 transition-colors cursor-pointer ${
                        active
                          ? 'bg-slate-900 text-white border-slate-900'
                          : 'bg-white border-slate-200 hover:border-slate-300'
                      }`}
                    >
                      <SymbolIcon color={color} size="xs" variant="gem" />
                      <span className={active ? 'text-white' : meta.text}>{color}</span>
                    </button>
                  );
                })}
              </div>

              {/* Active Filters Summary Bar */}
              {activeFilterChips.length > 0 && (
                <div
                  aria-label="Active filters"
                  className="flex flex-wrap items-center gap-1.5 pt-0.5"
                >
                  <span className="text-[11px] font-semibold text-slate-500 mr-1">
                    Active:
                  </span>
                  {activeFilterChips.map((chip) => (
                    <button
                      key={chip.key}
                      type="button"
                      onClick={chip.onRemove}
                      aria-label={`Remove ${chip.label} filter`}
                      className="min-h-[32px] px-2.5 py-1 rounded-lg bg-white border border-slate-200 hover:border-red-300 hover:bg-red-50/60 text-[11px] font-semibold text-slate-800 inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                    >
                      <span>{chip.label}</span>
                      <X className="w-3 h-3 text-slate-400" />
                    </button>
                  ))}
                  {activeFilterChips.length > 1 && (
                    <button
                      type="button"
                      onClick={handleResetFilters}
                      className="min-h-[32px] px-2 py-1 text-[11px] font-semibold text-red-700 hover:underline cursor-pointer"
                    >
                      Clear all
                    </button>
                  )}
                </div>
              )}

              {/* Matching Expansions for Unified Search Queries */}
              {filters.setCode === 'All' &&
                deferredSearch.trim().length > 0 &&
                matchedUnifiedSets.length > 0 && (
                  <UnifiedSetMatchesPanel
                    query={deferredSearch}
                    matchedSets={matchedUnifiedSets}
                    onSelectSet={openSetInSearch}
                  />
                )}

              {/* Local Database Loading / Responsive Card Grid */}
              {loadingCardsJson && allCardsList.length <= BATTLE_SPIRITS_CARDS.length ? (
                <div className="bg-white border border-slate-200 rounded-2xl p-6 flex flex-col items-center justify-center gap-3 text-sm text-slate-600">
                  <AppLogo size="sm" />
                  <div className="flex items-center gap-2.5">
                    <Loader2 className="w-5 h-5 animate-spin text-red-600" />
                    <span>Loading local offline English card database (/cards.json)...</span>
                  </div>
                </div>
              ) : filteredCards.length === 0 ? (
                <div className="space-y-4">
                  <div className="bg-white border border-slate-200 rounded-2xl p-8 text-center space-y-3">
                    <p className="text-sm text-slate-600">
                      {filters.search.trim() || filters.setQuery.trim()
                        ? `No cards in the offline database matched "${[filters.search.trim(), filters.setQuery.trim()].filter(Boolean).join(' · ')}".`
                        : 'No Battle Spirits cards match your current filters.'}
                    </p>
                    <div className="flex flex-wrap items-center justify-center gap-2.5">
                      {(filters.search.trim() || filters.setQuery.trim()) && (
                        <button
                          type="button"
                          onClick={() =>
                            updateFilters((prev) => ({
                              ...prev,
                              search: '',
                              setQuery: '',
                              sortBy: prev.sortBy === 'relevance' ? 'newest' : prev.sortBy,
                            }))
                          }
                          className="min-h-[44px] px-5 rounded-xl border border-slate-200 bg-white text-slate-800 text-xs font-semibold hover:bg-slate-50 cursor-pointer"
                        >
                          Clear Search Query
                        </button>
                      )}
                      {effectiveWikiQuery.length >= 2 && (
                        <button
                          type="button"
                          disabled={wikiSearchLoading}
                          onClick={() => void runLiveWikiSearch(effectiveWikiQuery, filters.format)}
                          className="min-h-[44px] px-5 rounded-xl bg-red-600 text-white text-xs font-semibold hover:bg-red-700 cursor-pointer disabled:opacity-50 inline-flex items-center gap-2"
                        >
                          {wikiSearchLoading ? (
                            <Loader2 className="w-4 h-4 animate-spin" />
                          ) : (
                            <Database className="w-4 h-4" />
                          )}
                          <span>
                            {wikiSearchLoading
                              ? 'Searching Battle Spirits Wiki...'
                              : 'Search Battle Spirits Wiki'}
                          </span>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={handleResetFilters}
                        className="min-h-[44px] px-5 rounded-xl bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 cursor-pointer"
                      >
                        Reset Filters
                      </button>
                    </div>
                    {wikiSearchError && (
                      <p className="text-xs text-red-700">{wikiSearchError}</p>
                    )}
                    {!wikiSearchLoading &&
                      !wikiSearchError &&
                      wikiSearchQueryLoaded === effectiveWikiQuery &&
                      uniqueWikiPreviewCards.length === 0 && (
                        <p className="text-xs text-slate-500">
                          No additional preview cards found on the Battle Spirits Wiki for &ldquo;{effectiveWikiQuery}&rdquo;.
                        </p>
                      )}
                  </div>

                  {uniqueWikiPreviewCards.length > 0 && (
                    <div className="space-y-3">
                      <div className="flex flex-wrap items-center justify-between gap-2 px-1">
                        <div className="inline-flex items-center gap-2 text-xs font-bold text-slate-900">
                          <Database className="w-4 h-4 text-indigo-700" />
                          <span>
                            Battle Spirits Wiki Results (Live Preview · Not Yet Imported)
                          </span>
                        </div>
                        <span className="font-mono text-xs text-slate-500 tabular-nums">
                          {uniqueWikiPreviewCards.length} preview card(s)
                        </span>
                      </div>
                      <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-3 sm:gap-4">
                        {consolidatedWikiPreview.groups.map((grp) => (
                          <CardThumbnail
                            key={`wiki-preview-${grp.canonicalId}`}
                            card={grp.canonicalCard}
                            printings={grp.printings}
                            tenseiPair={grp.tenseiPair}
                            deckQty={0}
                            onSelect={setSelectedCard}
                            onAddToDeck={() =>
                              showToast(
                                isAdmin && !adminLoading
                                  ? 'Live Wiki preview — import via Settings > Admin Tools to add to decks'
                                  : 'Live Wiki preview — not yet imported into the Battle Spirits Database deck catalog'
                              )
                            }
                          />
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className={isSearchPending ? 'opacity-80 transition-opacity' : 'transition-opacity'}>
                  <SearchCardGrid
                    groups={filteredGroups}
                    prefetchCards={filteredCards}
                    matchedPrintingByCanonicalId={matchedPrintingByCanonicalId}
                    matchedSideByCanonicalId={matchedSideByCanonicalId}
                    activeDeckQtyMap={activeDeckQtyMap}
                    isActive={activeTab === 'search'}
                    effectiveWikiQuery={effectiveWikiQuery}
                    wikiSearchLoading={wikiSearchLoading}
                    uniqueWikiPreviewGroups={consolidatedWikiPreview.groups}
                    uniqueWikiPreviewCount={uniqueWikiPreviewCards.length}
                    isAdmin={isAdmin}
                    adminLoading={adminLoading}
                    onSelectCard={setSelectedCard}
                    onAddToDeck={handleQuickAddToDeck}
                    onRunWikiSearch={handleRunActiveWikiSearch}
                    onNotify={showToast}
                  />
                </div>
              )}
            </section>
          </div>
        )}

        {visitedTabs.decks && (
          <div
            hidden={activeTab !== 'decks'}
            aria-hidden={activeTab !== 'decks'}
            className={activeTab === 'decks' ? undefined : 'hidden'}
          >
            <ErrorBoundary
              fallbackTitle="Unable to render Deck Builder"
              resetLabel="Reset Deck View"
              onReset={handleReturnCatalog}
            >
              <Suspense
                fallback={
                  <div className="py-16 flex flex-col items-center justify-center gap-3 text-xs font-semibold text-slate-500">
                    <AppLogo size="xs" />
                    <div className="flex items-center gap-2">
                      <Loader2 className="w-4 h-4 animate-spin text-red-600" />
                      <span>Loading Deck Builder...</span>
                    </div>
                  </div>
                }
              >
                <DeckBuilderView
                  decks={decks}
                  activeDeckId={activeDeck?.id || ''}
                  cardsById={cardsMap}
                  allCards={allCardsList}
                  resolutionCatalog={resolutionCatalog}
                  isActive={activeTab === 'decks'}
                  onSelectDeck={setActiveDeckId}
                  onCreateDeck={handleCreateDeck}
                  onChangeDeckFormat={handleChangeDeckFormat}
                  onRemoveIllegalCards={handleRemoveIllegalCards}
                  onDeleteDeck={handleDeleteDeck}
                  onUpdateCardQty={handleUpdateDeckQty}
                  onResolveAmbiguousEntry={handleResolveAmbiguousEntry}
                  onRemovePreservedEntry={handleRemovePreservedEntry}
                  onImportDeckEntries={handleImportDeckEntries}
                  onInspectCard={setSelectedCard}
                  onBrowseCatalog={openSearchTabCallback}
                  cloudUserEmail={currentUser?.email || null}
                  cloudSyncing={cloudSyncing}
                  onSignInGoogle={triggerGoogleSignIn}
                  onSyncNow={triggerManualCloudSync}
                  onNotify={showToast}
                />
              </Suspense>
            </ErrorBoundary>
          </div>
        )}

        {visitedTabs.settings && (
          <div
            hidden={activeTab !== 'settings'}
            aria-hidden={activeTab !== 'settings'}
            className={activeTab === 'settings' ? undefined : 'hidden'}
          >
            <ErrorBoundary
              fallbackTitle="Unable to render Settings"
              resetLabel="Return to Catalog"
              onReset={handleReturnCatalog}
            >
              <Suspense
                fallback={
                  <div className="py-16 flex flex-col items-center justify-center gap-3 text-xs font-semibold text-slate-500">
                    <AppLogo size="xs" />
                    <div className="flex items-center gap-2">
                      <Loader2 className="w-4 h-4 animate-spin text-red-600" />
                      <span>Loading Settings...</span>
                    </div>
                  </div>
                }
              >
                <SettingsView
                  currentUser={currentUser}
                  authReady={authReady}
                  isAdmin={isAdmin}
                  adminLoading={adminLoading}
                  signingIn={signingIn}
                  cloudSyncing={cloudSyncing}
                  deckCount={decks.length}
                  cloudSyncLimitReport={cloudSyncLimitReport}
                  onSignInGoogle={triggerGoogleSignIn}
                  onSignOutGoogle={triggerGoogleSignOut}
                  onSyncNow={triggerManualCloudSync}
                  onCatalogImported={isAdmin && !adminLoading ? applyImportedCatalogAdditions : undefined}
                  onNotify={showToast}
                />
              </Suspense>
            </ErrorBoundary>
          </div>
        )}
      </main>

      {/* Offline Status Banner */}
      <OfflineIndicator />

      {/* Inline Toast Feedback */}
      {toastMsg && (
        <div
          role="status"
          aria-live="polite"
          className="fixed bottom-16 lg:bottom-6 left-1/2 -translate-x-1/2 z-50 px-4 py-2.5 rounded-xl bg-slate-900 text-white text-xs font-semibold shadow-lg whitespace-nowrap max-w-[90vw] truncate"
        >
          {toastMsg}
        </div>
      )}

      {/* Mobile Fixed Bottom Tab Bar: 52px + safe area */}
      <nav
        aria-label="Mobile Navigation"
        className="lg:hidden fixed bottom-0 left-0 right-0 z-40 bg-white/95 backdrop-blur-md border-t border-slate-200 pb-safe"
      >
        <div className="grid grid-cols-4 h-[52px]">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = activeTab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => (item.id === 'search' ? openSearchTab() : navigateToTab(item.id))}
                aria-current={active ? 'page' : undefined}
                className={`flex flex-col items-center justify-center gap-0.5 transition-colors cursor-pointer ${
                  active ? 'text-red-600' : 'text-slate-500 hover:text-slate-900'
                }`}
              >
                <Icon className="w-5 h-5" />
                <span className="text-[10px] font-semibold tracking-tight">{item.label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      {/* Shared Deck Import Prompt Modal (?share=...) */}
      {pendingSharedDeck && sharedDeckResolution && (
        <div
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/55 backdrop-blur-sm p-0 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="shared-deck-import-title"
          onClick={() => setPendingSharedDeck(null)}
        >
          <div
            className="w-full sm:max-w-lg max-h-[88vh] bg-white rounded-t-3xl sm:rounded-3xl overflow-hidden flex flex-col shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sm:hidden pt-3 pb-1 flex justify-center shrink-0">
              <div className="w-10 h-1.5 bg-slate-300 rounded-full" />
            </div>

            <div className="px-5 py-4 border-b border-slate-100 flex items-start justify-between gap-3 shrink-0">
              <div className="min-w-0">
                <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-sky-700 mb-1">
                  <Share2 className="w-3.5 h-3.5" />
                  <span>Shared Battle Spirits Deck Link</span>
                </div>
                <h2
                  id="shared-deck-import-title"
                  className="font-display text-lg font-bold text-slate-900 truncate"
                >
                  Import &ldquo;{pendingSharedDeck.name}&rdquo;?
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  {pendingSharedDeck.format} Format · {pendingSharedDeck.archetype} ·{' '}
                  <span className="font-mono font-semibold text-slate-700 tabular-nums">
                    {sharedDeckResolution.summary.resolvedTotalCards}/
                    {sharedDeckResolution.summary.rawTotalCards} resolved
                    {sharedDeckResolution.summary.ambiguousTotalCards > 0
                      ? ` · ${sharedDeckResolution.summary.ambiguousTotalCards} ambiguous`
                      : ''}
                    {sharedDeckResolution.summary.unresolvedTotalCards > 0
                      ? ` · ${sharedDeckResolution.summary.unresolvedTotalCards} unresolved`
                      : ''}
                  </span>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setPendingSharedDeck(null)}
                className="min-h-[40px] min-w-[40px] rounded-xl text-slate-500 hover:bg-slate-100 flex items-center justify-center shrink-0 cursor-pointer"
                aria-label="Dismiss shared deck prompt"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="overflow-y-auto flex-1 px-5 py-4 space-y-3">
              {!sharedDeckImportPreview.valid && (
                <div className="p-3 rounded-xl bg-red-50 border border-red-200 flex items-start gap-2 text-xs text-red-950">
                  <AlertTriangle className="w-4 h-4 text-red-700 shrink-0 mt-0.5" />
                  <span>
                    This shared deck link contains no importable cards (empty list or only tokens/banned cards). Existing decks will remain unchanged.
                  </span>
                </div>
              )}

              {sharedDeckImportPreview.valid && sharedDeckImportPreview.cappedCards.length > 0 && (
                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex items-start gap-2 text-xs text-slate-700">
                  <AlertTriangle className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
                  <span>
                    {sharedDeckImportPreview.importedResolvedTotalCards} verified card
                    {sharedDeckImportPreview.importedResolvedTotalCards === 1 ? '' : 's'} will be
                    imported; deck limits/exclusions apply to:{' '}
                    {sharedDeckImportPreview.cappedCards.slice(0, 3).join(', ')}
                    {sharedDeckImportPreview.cappedCards.length > 3
                      ? ` +${sharedDeckImportPreview.cappedCards.length - 3} more`
                      : ''}
                    .
                  </span>
                </div>
              )}

              {sharedDeckResolution.ambiguousEntries.length > 0 && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 flex items-start gap-2 text-xs text-amber-950">
                  <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                  <span>
                    {sharedDeckResolution.ambiguousEntries.length} shared card entr
                    {sharedDeckResolution.ambiguousEntries.length === 1 ? 'y' : 'ies'} (
                    {sharedDeckResolution.summary.ambiguousTotalCards} cards) could not be uniquely
                    verified and will be preserved with their original IDs rather than guessed.
                  </span>
                </div>
              )}

              {sharedDeckResolution.unresolvedEntries.length > 0 && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 flex items-start gap-2 text-xs text-amber-950">
                  <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                  <span>
                    {sharedDeckResolution.unresolvedEntries.length} shared card entr
                    {sharedDeckResolution.unresolvedEntries.length === 1 ? 'y' : 'ies'} (
                    {sharedDeckResolution.summary.unresolvedTotalCards} cards) could not be verified
                    in the catalog and will be preserved with their original IDs.
                  </span>
                </div>
              )}

              <div className="rounded-2xl border border-slate-200 divide-y divide-slate-100 max-h-64 overflow-y-auto">
                {sharedDeckResolution.entries.map(({ payload, resolution }, idx) => {
                  const resolvedCard =
                    resolution.status === 'resolved' ? resolution.card : undefined;
                  const maxC = resolvedCard ? getMaxCardCopies(resolvedCard) : 3;
                  return (
                    <div
                      key={`${payload.cardId}-${payload.cardNumber}-${idx}`}
                      className="px-3 py-2 flex items-center justify-between gap-2 text-xs"
                    >
                      <div className="min-w-0 flex items-center gap-2">
                        {resolvedCard ? (
                          <SymbolIcon color={resolvedCard.color} size="xs" variant="gem" />
                        ) : resolution.status === 'ambiguous' ? (
                          <span className="w-3.5 h-3.5 rounded-full bg-amber-400 shrink-0" />
                        ) : (
                          <span className="w-3.5 h-3.5 rounded-full bg-slate-200 shrink-0" />
                        )}
                        <div className="min-w-0">
                          <div className="font-semibold text-slate-900 truncate">
                            {resolvedCard?.name ||
                              payload.name ||
                              payload.cardNumber ||
                              payload.cardId}
                          </div>
                          <div className="font-mono text-[11px] text-slate-500 flex flex-wrap items-center gap-1.5">
                            <span>
                              {resolvedCard?.cardNumber || payload.cardNumber || payload.cardId}
                            </span>
                            {resolution.status === 'resolved' && resolvedCard ? (
                              <>
                                {resolution.wasAliased && (
                                  <span className="text-sky-700 font-sans font-semibold">
                                    Alias resolved
                                  </span>
                                )}
                                {isTokenCard(resolvedCard) ? (
                                  <span className="text-slate-600 font-sans font-semibold">
                                    Token (Outside Deck)
                                  </span>
                                ) : maxC === 0 ? (
                                  <span className="text-red-700 font-sans font-semibold inline-flex items-center gap-0.5">
                                    <Ban className="w-3 h-3" /> Banned
                                  </span>
                                ) : null}
                                {!isTokenCard(resolvedCard) &&
                                  maxC > 0 &&
                                  resolvedCard.restriction &&
                                  resolvedCard.restriction !== 'Unlimited' && (
                                    <span className="text-red-700 font-sans font-semibold">
                                      {resolvedCard.restriction}
                                    </span>
                                  )}
                              </>
                            ) : resolution.status === 'ambiguous' ? (
                              <span className="text-amber-700 font-sans font-semibold">
                                Ambiguous (preserved ·{' '}
                                {resolution.candidates
                                  .map((c) => c.cardNumber)
                                  .slice(0, 3)
                                  .join(' / ')}
                                )
                              </span>
                            ) : (
                              <span className="text-slate-600 font-sans font-semibold">
                                Unresolved (preserved)
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                      <span className="font-mono font-bold text-slate-900 tabular-nums shrink-0">
                        ×{resolution.quantity}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="px-5 py-3.5 pb-safe border-t border-slate-200 bg-white flex flex-col sm:flex-row sm:items-center justify-end gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setPendingSharedDeck(null)}
                className="min-h-[44px] px-4 rounded-xl border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 cursor-pointer"
              >
                Dismiss
              </button>
              {activeDeck && (
                <>
                  <button
                    type="button"
                    disabled={!sharedDeckImportPreview.valid}
                    onClick={() => handleConfirmSharedImport('merge')}
                    className="min-h-[44px] px-4 rounded-xl border border-slate-200 bg-white text-slate-800 hover:bg-slate-50 disabled:opacity-45 text-xs font-semibold cursor-pointer"
                  >
                    Merge Into Active
                  </button>
                  <button
                    type="button"
                    disabled={!sharedDeckImportPreview.valid}
                    onClick={() => handleConfirmSharedImport('replace')}
                    className="min-h-[44px] px-4 rounded-xl bg-slate-900 text-white hover:bg-slate-800 disabled:opacity-45 text-xs font-semibold cursor-pointer"
                  >
                    Replace Active
                  </button>
                </>
              )}
              <button
                type="button"
                disabled={!sharedDeckImportPreview.valid}
                onClick={() => handleConfirmSharedImport('new')}
                className="min-h-[44px] px-5 rounded-xl bg-red-600 text-white hover:bg-red-700 disabled:opacity-45 text-xs font-semibold cursor-pointer"
              >
                Import as New Deck
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Mobile Filter Bottom Sheet */}
      {filterSheetOpen && (
        <Suspense fallback={null}>
          <FilterSheet
            open={filterSheetOpen}
            resultCount={filteredCards.length}
            filters={filters}
            availableSets={availableSets}
            availableFamilies={availableFamilies}
            availableKeywords={availableKeywords}
            onChange={updateFilters}
            onReset={handleResetFilters}
            onClose={() => setFilterSheetOpen(false)}
          />
        </Suspense>
      )}

      {/* Card Detail Bottom Sheet / Modal */}
      {activeSelectedCard && (
        <Suspense fallback={null}>
          <CardDetailSheet
            card={activeSelectedCard}
            allCards={allCardsList}
            navigableCards={navigableCards}
            reprintGroup={
              consolidatedCatalog.pairedGroupByMemberId[activeSelectedCard.id]
            }
            canonicalIdByMemberId={consolidatedCatalog.pairedCanonicalIdByMemberId}
            deckQty={activeDeckQtyMap[activeSelectedCard.id] || 0}
            activeDeckQtyMap={activeDeckQtyMap}
            activeDeckName={activeDeck?.name || 'Deck'}
            activeDeckFormat={activeDeckFormat}
            onClose={() => setSelectedCard(null)}
            onSelectCard={setSelectedCard}
            onRequestHydrateCard={requestCardHydration}
            onUpdateDeckQty={handleUpdateDeckQty}
          />
        </Suspense>
      )}
    </div>
  );
}
