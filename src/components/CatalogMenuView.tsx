import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Calendar,
  Clock,
  ExternalLink,
  Layers,
  LayoutGrid,
  LayoutList,
  Search,
  Shuffle,
} from 'lucide-react';
import type { User } from 'firebase/auth';
import {
  BattleSpiritsCard,
  FormatFilter,
  ProductSet,
} from '../types/card';
import { COLOR_META } from '../data/theme';
import { CardArtwork } from './CardArtwork';
import { CardThumbnail } from './CardThumbnail';
import { SymbolIcon } from './SymbolIcon';
import { useWikiImagePrefetch } from '../hooks/useWikiImagePrefetch';
import { useAdmin } from '../hooks/useAdmin';
import type { ConsolidatedCardGroup } from '../utils/reprintConsolidation';
import {
  buildSetSearchTokens,
  matchesIndexedSetQuery,
  normalizeSetIdentifier,
  resolveFeaturedCardForSet,
} from '../utils/setMetadataSync';
import { getCardMemberSetCodes } from '../utils/cardFilterNormalization';
import {
  DEFAULT_FEATURED_MODE,
  FeaturedCardsMode,
  getDailyRotationWindow,
  getLocalCalendarDateKey,
  getMillisecondsUntilNextDailyRotation,
  parseLocalDateKeyStartMs,
  selectFeaturedCards,
} from '../utils/featuredCards';
import {
  readCachedSharedFeaturedConfig,
  subscribeToLocalSharedFeaturedConfig,
} from '../utils/featuredConfigCache';
import {
  resolveSetReleaseInfo,
  selectLatestReleasedProductSet,
} from '../utils/setChronology';
import { isPlaceholderArtworkUrl } from '../utils/cardCompletion';

const DISPLAY_MONTH_ABBR = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

const GENERIC_YEAR_ONLY_RE = /^\d{4}$/;

/**
 * Resolves a human-readable release date for Catalog Menu display without mutating
 * catalog metadata. Falls back to OFFICIAL_SET_RELEASE_DATES (via resolveSetReleaseInfo)
 * only when set.releaseDate is missing, empty, or a generic four-digit year.
 */
export function resolveCatalogDisplayReleaseDate(
  set: Pick<ProductSet, 'setCode' | 'releaseDate'>
): string {
  const raw = (set.releaseDate || '').trim();
  if (raw && !GENERIC_YEAR_ONLY_RE.test(raw)) {
    return raw;
  }

  const official = resolveSetReleaseInfo(set.setCode);
  if (official.source === 'official_date') {
    const isoMatch = official.releaseDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (isoMatch) {
      const year = isoMatch[1];
      const monthIdx = Number(isoMatch[2]) - 1;
      const day = Number(isoMatch[3]);
      const monthAbbr = DISPLAY_MONTH_ABBR[monthIdx];
      if (monthAbbr && day >= 1 && day <= 31) {
        return `${monthAbbr} ${day}, ${year}`;
      }
    }
  }

  return raw;
}

function isUsableHeroArtworkUrl(rawUrl?: string | null): boolean {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return false;
  if (isPlaceholderArtworkUrl(trimmed)) return false;
  if (/^\/(?!\/)/.test(trimmed)) return true;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return Boolean(parsed.hostname);
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Returns true only when a card carries usable, non-placeholder, non-broken artwork
 * suitable for the homepage latest-release hero slot.
 */
export function hasEligibleHeroArtwork(
  card?: BattleSpiritsCard | null
): card is BattleSpiritsCard {
  if (!card) return false;
  if (
    card.artworkStatus === 'missing' ||
    card.artworkStatus === 'unavailable' ||
    card.artworkStatus === 'broken'
  ) {
    return false;
  }
  if (card.artworkVerified === false) return false;
  return isUsableHeroArtworkUrl(card.artworkImage);
}

/**
 * Resolves the hero featured card strictly within latestSet.
 * Never falls back to a card from another set; returns null when the selected set
 * has no eligible local card artwork so the UI renders a set-specific placeholder.
 */
export function resolveLatestSetFeaturedCard(
  latestSet: Pick<ProductSet, 'setCode' | 'featuredCardId'> | null | undefined,
  cards: BattleSpiritsCard[],
  cardsById: Record<string, BattleSpiritsCard>
): BattleSpiritsCard | null {
  return resolveFeaturedCardForSet(latestSet, {
    cardsById,
    cards,
    isEligible: hasEligibleHeroArtwork,
  });
}

interface SetHeroPlaceholderProps {
  release: ProductSet;
  releaseDateLabel: string;
  onOpenSet: (setCode: string) => void;
}

const SetHeroPlaceholder: React.FC<SetHeroPlaceholderProps> = ({
  release,
  releaseDateLabel,
  onOpenSet,
}) => {
  const isStandard = release.formats.includes('Standard');
  return (
    <button
      type="button"
      onClick={() => onOpenSet(release.setCode)}
      data-testid="latest-set-hero-placeholder"
      aria-label={`Browse ${release.setCode}: ${release.name}`}
      className="lg:col-span-6 relative min-h-[220px] sm:min-h-[280px] lg:h-full w-full text-left group overflow-hidden cursor-pointer bg-gradient-to-br from-slate-900 via-slate-800 to-slate-950 text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-red-600"
    >
      <div
        aria-hidden="true"
        className={`absolute inset-0 pointer-events-none ${
          isStandard
            ? 'bg-[radial-gradient(circle_at_top_right,rgba(14,165,233,0.22),transparent_60%)]'
            : 'bg-[radial-gradient(circle_at_top_right,rgba(245,158,11,0.22),transparent_60%)]'
        }`}
      />
      <div className="relative h-full min-h-[220px] sm:min-h-[280px] p-6 sm:p-8 flex flex-col justify-between gap-6">
        <div className="flex items-center justify-between gap-3">
          <span className="font-mono text-xs font-semibold tracking-wide text-slate-200 bg-white/10 border border-white/15 px-2.5 py-1 rounded-lg">
            {release.setCode}
          </span>
          <span className="text-[11px] font-medium text-slate-300">
            {release.productType}
          </span>
        </div>

        <div className="flex flex-col items-start gap-3">
          <div className="w-11 h-11 rounded-2xl bg-white/10 border border-white/15 flex items-center justify-center text-slate-200 group-hover:bg-white/15 transition-colors">
            <Layers className="w-5 h-5" aria-hidden="true" />
          </div>
          <div className="space-y-1 max-w-md">
            <div className="font-display text-lg sm:text-xl font-bold leading-snug text-white">
              {release.name}
            </div>
            <div className="text-xs text-slate-300">
              {releaseDateLabel ? `${releaseDateLabel} · ` : ''}
              No offline card artwork available yet
            </div>
          </div>
        </div>
      </div>
    </button>
  );
};

type SetCategoryTab =
  | 'all'
  | 'booster'
  | 'starter'
  | 'collab'
  | 'supplementary'
  | 'pb'
  | 'pc'
  | 'standard'
  | 'tokens'
  | 'revival'
  | 'promo';

type SetViewMode = 'list' | 'grid';

interface CatalogMenuViewProps {
  productSets: ProductSet[];
  cards: BattleSpiritsCard[];
  cardsById: Record<string, BattleSpiritsCard>;
  groupByMemberId?: Record<string, ConsolidatedCardGroup>;
  activeDeckQtyMap: Record<string, number>;
  activeFormat: FormatFilter;
  currentUser?: User | null;
  authReady?: boolean;
  isAdmin?: boolean;
  adminLoading?: boolean;
  sharedFeaturedMode?: FeaturedCardsMode;
  onChangeSharedFeaturedMode?: (mode: FeaturedCardsMode) => Promise<void>;
  onNotify?: (message: string) => void;
  rotationNowMs?: number;
  onChangeFormat: (format: FormatFilter) => void;
  onOpenSetInSearch: (setCode: string) => void;
  onOpenSearch: () => void;
  onSelectCard: (card: BattleSpiritsCard) => void;
  onAddToDeck: (card: BattleSpiritsCard) => void;
  isActive?: boolean;
}

const INITIAL_DIRECTORY_LIMIT = 48;
const DIRECTORY_LOAD_STEP = 48;

const CatalogMenuViewInner: React.FC<CatalogMenuViewProps> = ({
  productSets,
  cards,
  cardsById,
  groupByMemberId,
  activeDeckQtyMap,
  activeFormat,
  currentUser = null,
  authReady = false,
  isAdmin: parentIsAdmin,
  adminLoading: parentAdminLoading = false,
  sharedFeaturedMode: controlledFeaturedMode,
  onChangeSharedFeaturedMode,
  onNotify,
  rotationNowMs,
  onChangeFormat,
  onOpenSetInSearch,
  onOpenSearch,
  onSelectCard,
  onAddToDeck,
  isActive = true,
}) => {
  const { isAdmin: verifiedHookAdmin, loading: hookAdminLoading } = useAdmin(
    currentUser,
    authReady
  );
  const canManageFeaturedMode = Boolean(
    authReady &&
      currentUser &&
      !hookAdminLoading &&
      !parentAdminLoading &&
      verifiedHookAdmin &&
      (parentIsAdmin === undefined || parentIsAdmin === true)
  );

  const [setCategory, setSetCategory] = useState<SetCategoryTab>('all');
  const [setQuery, setSetQuery] = useState('');
  const [setViewMode, setSetViewMode] = useState<SetViewMode>('list');
  const [visibleGridLimit, setVisibleGridLimit] = useState(INITIAL_DIRECTORY_LIMIT);
  const directoryLoadMoreRef = React.useRef<HTMLDivElement | null>(null);
  const [internalFeaturedMode, setInternalFeaturedMode] = useState<FeaturedCardsMode>(
    () => readCachedSharedFeaturedConfig().mode ?? DEFAULT_FEATURED_MODE
  );
  const [updatingFeaturedMode, setUpdatingFeaturedMode] = useState(false);
  const [liveDateKey, setLiveDateKey] = useState<string>(() =>
    getLocalCalendarDateKey(rotationNowMs ?? Date.now())
  );

  const featuredMode = controlledFeaturedMode ?? internalFeaturedMode;
  const effectiveNowMs = rotationNowMs ?? parseLocalDateKeyStartMs(liveDateKey);

  useEffect(() => {
    if (controlledFeaturedMode !== undefined) return;
    return subscribeToLocalSharedFeaturedConfig((cfg) => {
      setInternalFeaturedMode(cfg.mode);
    });
  }, [controlledFeaturedMode]);

  useEffect(() => {
    if (rotationNowMs !== undefined) return;
    let timerId: ReturnType<typeof setTimeout> | null = null;
    const syncLocalDate = () => {
      const nextKey = getLocalCalendarDateKey(Date.now());
      setLiveDateKey((prev) => (prev === nextKey ? prev : nextKey));
    };
    const scheduleNextMidnight = () => {
      const delayMs = getMillisecondsUntilNextDailyRotation(Date.now());
      timerId = setTimeout(() => {
        syncLocalDate();
        scheduleNextMidnight();
      }, delayMs);
    };
    const handleVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        syncLocalDate();
      }
    };
    scheduleNextMidnight();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibility);
    }
    return () => {
      if (timerId !== null) clearTimeout(timerId);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibility);
      }
    };
  }, [rotationNowMs]);

  useEffect(() => {
    setSetCategory('all');
    setVisibleGridLimit(INITIAL_DIRECTORY_LIMIT);
  }, [activeFormat]);

  const dailyWindow = useMemo(() => getDailyRotationWindow(effectiveNowMs), [effectiveNowMs]);

  const formatFilteredSets = useMemo(() => {
    return productSets.filter((s) => {
      if (activeFormat === 'All') return true;
      if (activeFormat === 'Standard') return s.formats.includes('Standard');
      return !s.formats.includes('Standard') && s.formats.includes('Eternal');
    });
  }, [productSets, activeFormat]);

  const referenceReleaseDate = rotationNowMs !== undefined ? rotationNowMs : liveDateKey;

  const latestSet = useMemo(() => {
    const dynamicLatest = selectLatestReleasedProductSet(productSets, {
      format: activeFormat,
      referenceDate: referenceReleaseDate,
    });
    if (dynamicLatest) return dynamicLatest;

    // Documented fallback if no eligible dated released product set can be determined.
    return activeFormat === 'Standard'
      ? productSets.find((s) => s.isLatestStandard) || formatFilteredSets[0] || productSets[0]
      : productSets.find((s) => s.isLatestEternal) || formatFilteredSets[0] || productSets[0];
  }, [productSets, activeFormat, referenceReleaseDate, formatFilteredSets]);

  const verifiedCardBySetCode = useMemo(() => {
    const map = new Map<string, BattleSpiritsCard>();
    for (const card of cards) {
      if (!card.setCode || !hasEligibleHeroArtwork(card)) continue;
      const code = normalizeSetIdentifier(card.setCode) || card.setCode.trim().toUpperCase();
      if (code && !map.has(code)) {
        map.set(code, card);
      }
    }
    return map;
  }, [cards]);

  const latestFeaturedCard = useMemo(() => {
    if (!latestSet) return null;
    const code = normalizeSetIdentifier(latestSet.setCode) || latestSet.setCode.trim().toUpperCase();
    return resolveFeaturedCardForSet(latestSet, {
      cardsById,
      isEligible: hasEligibleHeroArtwork,
      fallbackSameSetCard: code ? verifiedCardBySetCode.get(code) || null : null,
    });
  }, [latestSet, cardsById, verifiedCardBySetCode]);

  const handleChangeFeaturedMode = async (nextMode: FeaturedCardsMode) => {
    if (!canManageFeaturedMode || updatingFeaturedMode || nextMode === featuredMode) {
      return;
    }
    setUpdatingFeaturedMode(true);
    try {
      if (onChangeSharedFeaturedMode) {
        await onChangeSharedFeaturedMode(nextMode);
      } else {
        const { updateSharedFeaturedMode } = await import('../utils/featuredConfigSync');
        const updated = await updateSharedFeaturedMode(nextMode, currentUser);
        setInternalFeaturedMode(updated.mode);
      }
      onNotify?.(
        `Shared Featured Cards mode updated to ${nextMode === 'latest' ? 'Latest' : 'Random'} for all users.`
      );
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Unable to update Featured Cards mode.';
      onNotify?.(message);
    } finally {
      setUpdatingFeaturedMode(false);
    }
  };

  const featuredCards = useMemo(() => {
    return selectFeaturedCards(cards, {
      mode: featuredMode,
      format: activeFormat,
      count: 8,
      window: dailyWindow,
      productSets,
      groupByMemberId,
    });
  }, [cards, featuredMode, activeFormat, dailyWindow, productSets, groupByMemberId]);

  const catalogPrefetchList = useMemo(
    () =>
      latestFeaturedCard
        ? [latestFeaturedCard, ...featuredCards.filter((c) => c.id !== latestFeaturedCard.id)]
        : featuredCards,
    [latestFeaturedCard, featuredCards]
  );

  useWikiImagePrefetch({
    cards: catalogPrefetchList,
    currentIndex: 0,
    lookahead: 8,
    lookbehind: 0,
    enabled: isActive && catalogPrefetchList.length > 0,
  });

  const setTokensByCode = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const s of formatFilteredSets) {
      map.set(s.setCode.toUpperCase(), buildSetSearchTokens(s));
    }
    return map;
  }, [formatFilteredSets]);

  const filteredDirectorySets = useMemo(() => {
    const q = setQuery.trim().toLowerCase();
    return formatFilteredSets.filter((s) => {
      if (s.setCode.toUpperCase() === 'BSS01') return false;
      if (
        setCategory === 'booster' &&
        s.category !== 'Booster' &&
        s.category !== 'Standard Booster'
      ) {
        return false;
      }
      if (
        setCategory === 'starter' &&
        s.category !== 'Starter Deck' &&
        s.category !== 'Standard Starter'
      ) {
        return false;
      }
      if (setCategory === 'collab' && s.category !== 'Collab Booster') return false;
      if (setCategory === 'supplementary' && s.category !== 'Supplementary') return false;
      if (setCategory === 'pb' && s.category !== 'Premium Bandai') return false;
      if (setCategory === 'pc' && s.category !== 'Premium Card Set') return false;
      if (setCategory === 'tokens' && s.category !== 'Token' && s.setCode !== 'TOKENS') {
        return false;
      }
      if (
        setCategory === 'revival' &&
        s.category !== 'Revival' &&
        s.setCode !== 'REVIVAL' &&
        s.setCode !== 'BSC22'
      ) {
        return false;
      }
      if (setCategory === 'standard' && !s.formats.includes('Standard')) {
        return false;
      }
      if (setCategory === 'promo' && s.category !== 'Promo') return false;

      if (q && !matchesIndexedSetQuery(s, q, setTokensByCode)) {
        return false;
      }
      return true;
    });
  }, [formatFilteredSets, setCategory, setQuery, setTokensByCode]);

  const normalizeSetKey = (raw: string) => normalizeSetIdentifier(raw);

  // Single O(N) pass to compute available cards per set for the active format
  const cardCountsBySet = useMemo(() => {
    const counts: Record<string, number> = {};
    const seenIdsBySet = new Map<string, Set<string>>();
    let tokenCount = 0;
    let revivalCount = 0;

    for (const c of cards) {
      if (c.isToken) tokenCount++;
      if (c.isRevival) revivalCount++;

      const formatMatches =
        activeFormat === 'All'
          ? true
          : activeFormat === 'Standard'
          ? c.formats.includes('Standard')
          : !c.formats.includes('Standard') && c.formats.includes('Eternal');

      if (!formatMatches) continue;
      const memberCodes = getCardMemberSetCodes(c);
      const dedupeKey = c.id || '';
      for (const normCode of memberCodes) {
        if (dedupeKey) {
          let seen = seenIdsBySet.get(normCode);
          if (!seen) {
            seen = new Set<string>();
            seenIdsBySet.set(normCode, seen);
          }
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);
        }
        counts[normCode] = (counts[normCode] || 0) + 1;
      }
      const rawCode = c.setCode;
      const rawNorm = normalizeSetKey(rawCode);
      if (rawCode && rawCode !== rawNorm && counts[rawNorm] !== undefined) {
        counts[rawCode] = counts[rawNorm];
      }
    }

    counts.TOKENS = tokenCount;
    counts.REVIVAL = revivalCount;
    return counts;
  }, [cards, activeFormat]);

  const displayedSets = filteredDirectorySets.slice(0, visibleGridLimit);
  const remainingGridSets = Math.max(0, filteredDirectorySets.length - displayedSets.length);

  useEffect(() => {
    if (!isActive || remainingGridSets <= 0) return;
    const el = directoryLoadMoreRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting || entry.intersectionRatio > 0) {
            setVisibleGridLimit((n) => Math.min(filteredDirectorySets.length, n + DIRECTORY_LOAD_STEP));
            break;
          }
        }
      },
      { rootMargin: '500px 0px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [isActive, remainingGridSets, filteredDirectorySets.length]);

  const formatSummary =
    activeFormat === 'Standard'
      ? 'Standard Format: 2026+ releases with Block A+ icons (26RBS, 26RSD, RP26, PX26, Tokens).'
      : activeFormat === 'Eternal'
      ? 'Eternal Era (BS01–BS77, SD01–SD70, CB01–CB34, CBX01, BSC01–BSC51, PB01–PB50, PC01–PC12 & Promos).'
      : 'Offline English Catalog: BS01–BS77, Collab (CB), Supplementary (BSC), PB, PC, SD, 26R Standard, Tokens & Promos.';

  const categoryTabs: { id: SetCategoryTab; label: string }[] =
    activeFormat === 'Standard'
      ? [
          { id: 'all', label: 'All Standard Sets' },
          { id: 'booster', label: '26R Boosters' },
          { id: 'starter', label: '26R Starters' },
          { id: 'tokens', label: 'Tokens' },
          { id: 'promo', label: 'Standard Promos' },
        ]
      : activeFormat === 'Eternal'
      ? [
          { id: 'all', label: 'All Eternal Sets' },
          { id: 'booster', label: 'BS01–BS77' },
          { id: 'collab', label: 'Collab (CB)' },
          { id: 'supplementary', label: 'Supplementary (BSC)' },
          { id: 'pb', label: 'Premium Bandai (PB)' },
          { id: 'pc', label: 'Premium Card (PC)' },
          { id: 'starter', label: 'SD01–SD70' },
          { id: 'revival', label: 'Revival' },
          { id: 'promo', label: 'Eternal Promos' },
        ]
      : [
          { id: 'all', label: 'All Sets' },
          { id: 'booster', label: 'Boosters' },
          { id: 'collab', label: 'Collab (CB)' },
          { id: 'supplementary', label: 'Supplementary (BSC)' },
          { id: 'pb', label: 'Premium Bandai (PB)' },
          { id: 'pc', label: 'Premium Card (PC)' },
          { id: 'starter', label: 'Starter Decks' },
          { id: 'standard', label: 'Standard (26R)' },
          { id: 'revival', label: 'Revival' },
          { id: 'tokens', label: 'Tokens' },
          { id: 'promo', label: 'Promos' },
        ];

  return (
    <div className="space-y-8">
      {/* Workspace Format Switcher (Standard vs Eternal) */}
      <section className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-2 border-b border-slate-200/80">
        <div className="space-y-0.5">
          <div className="text-xs font-semibold text-slate-500">Format &amp; Offline Catalog</div>
          <p className="text-xs sm:text-sm text-slate-700">{formatSummary}</p>
        </div>

        <div
          role="group"
          aria-label="Filter catalog by format"
          className="inline-flex items-center gap-1 p-1 bg-slate-200/80 rounded-xl self-start sm:self-auto shrink-0"
        >
          {(['All', 'Standard', 'Eternal'] as FormatFilter[]).map((fmt) => {
            const active = activeFormat === fmt;
            return (
              <button
                key={fmt}
                type="button"
                onClick={() => onChangeFormat(fmt)}
                aria-pressed={active}
                className={`min-h-[44px] px-3.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                  active
                    ? fmt === 'Standard'
                      ? 'bg-sky-700 text-white shadow-sm'
                      : fmt === 'Eternal'
                      ? 'bg-amber-700 text-white shadow-sm'
                      : 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {fmt === 'All' ? 'All Formats' : fmt}
              </button>
            );
          })}
        </div>
      </section>

      {/* Main Menu Focal Anchor: Latest Product / Set Reveal */}
      <section className="bg-white border border-slate-200 rounded-3xl overflow-hidden">
        <div className="grid grid-cols-1 lg:grid-cols-12 items-stretch">
          <div className="lg:col-span-6 p-5 sm:p-8 flex flex-col justify-between gap-6">
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-slate-500">
                <span
                  className={`font-semibold ${
                    activeFormat === 'Standard'
                      ? 'text-sky-700'
                      : activeFormat === 'Eternal'
                      ? 'text-amber-700'
                      : 'text-slate-900'
                  }`}
                >
                  {activeFormat === 'Standard'
                    ? 'Latest Standard Release'
                    : activeFormat === 'Eternal'
                    ? 'Latest Eternal Release'
                    : 'Latest Release'}
                </span>
                <span aria-hidden="true">·</span>
                <span className="font-mono font-semibold text-slate-800">{latestSet.setCode}</span>
                <span aria-hidden="true">·</span>
                <span>{latestSet.blockLabel}</span>
                <span aria-hidden="true">·</span>
                <span>{resolveCatalogDisplayReleaseDate(latestSet)}</span>
              </div>

              <h1 className="font-display text-2xl sm:text-4xl font-bold tracking-tight text-slate-900 [text-wrap:balance]">
                {latestSet.name}
              </h1>

              <p className="text-sm sm:text-base text-slate-600 leading-relaxed max-w-xl">
                {latestSet.tagline}
              </p>

              <div className="pt-1 flex flex-wrap items-center gap-3 text-xs text-slate-500">
                <div className="flex flex-wrap items-center gap-2">
                  {latestSet.colors.map((c) => (
                    <span key={c} className="inline-flex items-center gap-1">
                      <SymbolIcon color={c} size="xs" variant="gem" />
                      <span className={`font-semibold ${COLOR_META[c].text}`}>{c}</span>
                    </span>
                  ))}
                </div>
                <span aria-hidden="true">·</span>
                <span>Legal in {latestSet.formats.join(' & ')}</span>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => onOpenSetInSearch(latestSet.setCode)}
                className="min-h-[44px] px-5 rounded-xl bg-red-600 text-white text-sm font-semibold inline-flex items-center gap-2 hover:bg-red-700 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <span>Open {latestSet.setCode} Cards</span>
                <ArrowRight className="w-4 h-4" />
              </button>

              <button
                type="button"
                onClick={onOpenSearch}
                className="min-h-[44px] px-4 rounded-xl bg-slate-100 text-slate-800 text-sm font-semibold inline-flex items-center gap-2 hover:bg-slate-200 transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                <Search className="w-4 h-4" />
                <span>Search Cards</span>
              </button>

              <a
                href={latestSet.wikiUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="min-h-[44px] px-3.5 rounded-xl border border-slate-200 text-slate-700 text-xs font-semibold inline-flex items-center gap-1.5 hover:bg-slate-50 transition-colors whitespace-nowrap shrink-0"
              >
                <span>Wiki</span>
                <ExternalLink className="w-3.5 h-3.5" />
              </a>
            </div>
          </div>

          {latestFeaturedCard ? (
            <button
              type="button"
              onClick={() => onSelectCard(latestFeaturedCard)}
              className="lg:col-span-6 relative min-h-[220px] sm:min-h-[280px] lg:h-full text-left group overflow-hidden cursor-pointer focus:outline-none focus-visible:ring-2 focus-visible:ring-red-600"
            >
              <CardArtwork card={latestFeaturedCard} eager className="w-full h-full" />
              <div className="absolute inset-x-0 bottom-0 p-4 sm:p-6 bg-gradient-to-t from-black/85 via-black/45 to-transparent text-white">
                <div className="text-[11px] font-mono text-amber-300 font-semibold">
                  {latestFeaturedCard.cardNumber} · {latestFeaturedCard.rarity} ·{' '}
                  {latestFeaturedCard.formats.includes('Standard') ? 'STD & ETN' : 'ETN Only'}
                </div>
                <div className="font-display text-lg sm:text-xl font-bold leading-snug">
                  {latestFeaturedCard.name}
                </div>
              </div>
            </button>
          ) : (
            <SetHeroPlaceholder
              release={latestSet}
              releaseDateLabel={resolveCatalogDisplayReleaseDate(latestSet)}
              onOpenSet={onOpenSetInSearch}
            />
          )}
        </div>
      </section>

      {/* Daily Local Rotation Featured Cards Preview (Random or Latest) */}
      <section className="space-y-3.5" aria-label="Featured Cards">
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3">
          <div>
            <h2 className="font-display text-lg sm:text-xl font-bold text-slate-900">
              {activeFormat === 'Standard'
                ? 'Standard Format Highlights'
                : activeFormat === 'Eternal'
                ? 'Eternal Format Highlights'
                : 'Featured Cards'}
            </h2>
            <p className="text-xs sm:text-sm text-slate-500">
              {featuredMode === 'random'
                ? `Daily local rotation (${dailyWindow.dateLabel}) — tap any card for English effects, artworks, and deck controls.`
                : `Newest imported cards (${dailyWindow.dateLabel}) — tap any card for English effects and details.`}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto shrink-0">
            <span
              data-testid="featured-rotation-schedule"
              className="text-xs font-medium text-slate-500 inline-flex items-center gap-1.5 px-2 py-1"
            >
              {featuredMode === 'latest' ? (
                <Clock className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              ) : (
                <Shuffle className="w-3.5 h-3.5 text-slate-400 shrink-0" />
              )}
              <span>
                {featuredMode === 'latest' ? 'Latest Mode' : 'Daily Rotation'} · {dailyWindow.dateLabel}
              </span>
            </span>

            {canManageFeaturedMode && (
              <div
                role="group"
                aria-label="Featured cards display mode"
                className="inline-flex items-center gap-1 p-1 bg-slate-200/80 rounded-xl"
              >
                <button
                  type="button"
                  disabled={updatingFeaturedMode}
                  onClick={() => void handleChangeFeaturedMode('random')}
                  aria-pressed={featuredMode === 'random'}
                  className={`min-h-[44px] px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap disabled:opacity-60 ${
                    featuredMode === 'random'
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Shuffle className="w-3.5 h-3.5" />
                  <span>Random</span>
                </button>
                <button
                  type="button"
                  disabled={updatingFeaturedMode}
                  onClick={() => void handleChangeFeaturedMode('latest')}
                  aria-pressed={featuredMode === 'latest'}
                  className={`min-h-[44px] px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap disabled:opacity-60 ${
                    featuredMode === 'latest'
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Clock className="w-3.5 h-3.5" />
                  <span>Latest</span>
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={() => onOpenSetInSearch(latestSet.setCode)}
              className="min-h-[44px] px-3 rounded-xl text-xs font-semibold text-red-700 hover:bg-red-50 inline-flex items-center gap-1 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <span>Explore {latestSet.setCode}</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 sm:gap-4">
          {(() => {
            const seenKeys = new Set<string>();
            return featuredCards.map((card, idx) => {
              const grp = groupByMemberId?.[card.id];
              const baseKey = grp?.canonicalId || card.id;
              const renderKey = seenKeys.has(baseKey)
                ? `${baseKey}__${card.id}__${idx}`
                : baseKey;
              seenKeys.add(renderKey);
              const isSideBFeatured = Boolean(
                grp?.tenseiPair?.sideBPrintings.some((p) => p.cardId === card.id)
              );
              return (
                <CardThumbnail
                  key={renderKey}
                  card={card}
                  deckQty={activeDeckQtyMap[card.id] || 0}
                  printings={grp?.printings}
                  tenseiPair={grp?.tenseiPair}
                  preferredPrintingId={grp?.tenseiPair ? card.id : undefined}
                  preferredSide={isSideBFeatured ? 'B' : undefined}
                  activeDeckQtyMap={activeDeckQtyMap}
                  onSelect={onSelectCard}
                  onAddToDeck={onAddToDeck}
                  eager={idx < 4}
                />
              );
            });
          })()}
        </div>
      </section>

      {/* Dedicated Product Sets Directory: List View & Grid View */}
      <section id="catalog-product-sets" className="space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-3">
          <div>
            <h2 className="font-display text-lg sm:text-xl font-bold text-slate-900">
              All Product Sets Directory ({filteredDirectorySets.length})
            </h2>
            <p className="text-xs sm:text-sm text-slate-500">
              Browse release dates and taglines across all booster, Collab, Supplementary, PB, PC, Starter, Tokens, and Promo sets. Click any set to open its cards in Search.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 w-full lg:w-auto">
            <div className="relative flex-1 sm:w-64 lg:w-72">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={setQuery}
                onChange={(e) => {
                  setSetQuery(e.target.value);
                  setVisibleGridLimit(INITIAL_DIRECTORY_LIMIT);
                }}
                placeholder="Filter sets by code, name, date, tagline..."
                className="w-full min-h-[44px] pl-9 pr-3 rounded-xl bg-white border border-slate-200 text-xs sm:text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-red-600"
              />
            </div>

            <div
              role="group"
              aria-label="Product set view mode"
              className="inline-flex items-center gap-1 p-1 bg-slate-200/80 rounded-xl shrink-0"
            >
              <button
                type="button"
                onClick={() => setSetViewMode('list')}
                aria-pressed={setViewMode === 'list'}
                className={`min-h-[44px] px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap ${
                  setViewMode === 'list'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <LayoutList className="w-3.5 h-3.5" />
                <span>List View</span>
              </button>
              <button
                type="button"
                onClick={() => setSetViewMode('grid')}
                aria-pressed={setViewMode === 'grid'}
                className={`min-h-[44px] px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap ${
                  setViewMode === 'grid'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <LayoutGrid className="w-3.5 h-3.5" />
                <span>Grid</span>
              </button>
            </div>
          </div>
        </div>

        <div className="relative">
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-1 pr-10">
            {categoryTabs.map((tab) => {
              const active = setCategory === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => {
                    setSetCategory(tab.id);
                    setVisibleGridLimit(INITIAL_DIRECTORY_LIMIT);
                  }}
                  aria-pressed={active}
                  className={`min-h-[44px] px-3.5 rounded-xl text-xs font-semibold whitespace-nowrap shrink-0 border transition-colors cursor-pointer ${
                    active
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-700 border-slate-200 hover:border-slate-300'
                  }`}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-[#F7F8FA] via-[#F7F8FA]/80 to-transparent"
          />
        </div>

        {displayedSets.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-2xl p-8 text-center text-sm text-slate-500">
            No expansion sets match your current category or search query.
          </div>
        ) : setViewMode === 'list' ? (
          <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
            {/* Desktop Table Column Header */}
            <div className="hidden md:grid md:grid-cols-12 gap-4 px-5 py-2.5 bg-slate-50 border-b border-slate-200 text-[11px] font-semibold text-slate-500">
              <div className="md:col-span-4">Product Set</div>
              <div className="md:col-span-5">Set Tagline</div>
              <div className="md:col-span-2">Release Date</div>
              <div className="md:col-span-1 text-right">Cards</div>
            </div>

            <div className="divide-y divide-slate-100">
              {displayedSets.map((set) => {
                const dbCount =
                  cardCountsBySet[set.setCode] || cardCountsBySet[normalizeSetKey(set.setCode)] || 0;
                const hasStandard = set.formats.includes('Standard');
                return (
                  <button
                    key={set.setCode}
                    type="button"
                    onClick={() => onOpenSetInSearch(set.setCode)}
                    className="w-full px-4 sm:px-5 py-3.5 text-left hover:bg-slate-50/90 transition-colors cursor-pointer group grid grid-cols-1 md:grid-cols-12 gap-2 md:gap-4 md:items-center"
                  >
                    {/* Set Code, Format & Name */}
                    <div className="md:col-span-4 min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-medium text-slate-500">
                        <span className="font-mono font-bold text-slate-900 bg-slate-100 px-1.5 py-0.5 rounded">
                          {set.setCode}
                        </span>
                        <span
                          className={
                            hasStandard
                              ? 'text-sky-700 font-semibold'
                              : 'text-amber-700 font-semibold'
                          }
                        >
                          {hasStandard ? 'Standard & Eternal' : 'Eternal Only'}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="truncate">{set.productType}</span>
                      </div>
                      <div className="mt-1 font-display text-sm sm:text-base font-bold text-slate-900 group-hover:text-red-700 transition-colors line-clamp-2 leading-snug">
                        {set.name}
                      </div>
                      {set.jpName && (
                        <div className="text-[11px] text-slate-500 line-clamp-2 leading-snug mt-0.5">
                          {set.jpName}
                        </div>
                      )}
                    </div>

                    {/* Tagline & Colors */}
                    <div className="md:col-span-5 min-w-0 space-y-1.5">
                      <p className="text-xs text-slate-600 leading-relaxed">
                        {set.tagline}
                      </p>
                      {set.colors.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1">
                          {set.colors.map((c) => (
                            <SymbolIcon key={c} color={c} size="xs" variant="gem" />
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Release Date */}
                    <div className="md:col-span-2 flex items-center gap-1.5 text-xs font-medium text-slate-700">
                      <Calendar className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                      <span className="font-mono tabular-nums">
                        {resolveCatalogDisplayReleaseDate(set)}
                      </span>
                    </div>

                    {/* Card Count & Open Indicator */}
                    <div className="md:col-span-1 flex items-center justify-between md:justify-end gap-1.5 pt-1 md:pt-0 border-t border-slate-100 md:border-t-0">
                      <span className="font-mono text-xs font-semibold text-slate-600 tabular-nums whitespace-nowrap">
                        {dbCount > 0 ? `${dbCount}` : set.totalCardsInSet || '—'}
                        <span className="md:hidden font-sans font-normal text-slate-500">
                          {' '}
                          {dbCount === 1 ? 'card' : 'cards'}
                        </span>
                      </span>
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-red-700 md:text-slate-400 md:group-hover:text-red-700 transition-colors shrink-0">
                        <span className="md:hidden">Open Cards</span>
                        <ArrowRight className="w-4 h-4" />
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-4">
            {displayedSets.map((set) => {
              const dbCount =
                cardCountsBySet[set.setCode] || cardCountsBySet[normalizeSetKey(set.setCode)] || 0;
              const hasStandard = set.formats.includes('Standard');
              const setKey = normalizeSetIdentifier(set.setCode) || set.setCode.trim().toUpperCase();
              const setArtworkCard = resolveFeaturedCardForSet(set, {
                cardsById,
                isEligible: hasEligibleHeroArtwork,
                fallbackSameSetCard: setKey ? verifiedCardBySetCode.get(setKey) || null : null,
              });
              return (
                <button
                  key={set.setCode}
                  type="button"
                  onClick={() => onOpenSetInSearch(set.setCode)}
                  className="group bg-white border border-slate-200 hover:border-slate-300 rounded-2xl overflow-hidden text-left flex flex-col transition-colors cursor-pointer"
                >
                  <div className="p-3.5 sm:p-4 flex-1 flex flex-col justify-between gap-3">
                    <div className="flex items-start gap-3 min-w-0">
                      <div className="w-[72px] sm:w-20 aspect-[5/7] shrink-0 rounded-xl overflow-hidden border border-slate-200 bg-slate-950">
                        {setArtworkCard ? (
                          <CardArtwork
                            card={setArtworkCard}
                            fit="contain"
                            className="w-full h-full bg-slate-950"
                          />
                        ) : (
                          <div
                            data-testid="set-grid-artwork-placeholder"
                            aria-hidden="true"
                            className={`w-full h-full flex flex-col items-center justify-center gap-1 p-1.5 text-center text-white bg-gradient-to-br from-slate-900 via-slate-800 to-slate-950 ${
                              hasStandard ? 'ring-1 ring-inset ring-sky-400/25' : 'ring-1 ring-inset ring-amber-400/25'
                            }`}
                          >
                            <Layers className="w-4 h-4 text-slate-300 shrink-0" />
                            <span className="font-mono text-[10px] font-bold tracking-tight text-slate-100 leading-tight break-all line-clamp-2">
                              {set.setCode}
                            </span>
                          </div>
                        )}
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] font-medium text-slate-500">
                          <span className="font-mono font-bold text-slate-900">{set.setCode}</span>
                          <span aria-hidden="true">·</span>
                          <span
                            className={
                              hasStandard
                                ? 'text-sky-700 font-semibold'
                                : 'text-amber-700 font-semibold'
                            }
                          >
                            {hasStandard ? 'Standard & Eternal' : 'Eternal Only'}
                          </span>
                        </div>
                        <div className="mt-0.5 text-[11px] font-mono tabular-nums text-slate-500">
                          {resolveCatalogDisplayReleaseDate(set)}
                        </div>
                        <h3 className="mt-1 font-display text-sm sm:text-base font-bold text-slate-900 group-hover:text-red-700 transition-colors line-clamp-2 leading-snug">
                          {set.name}
                        </h3>
                        <p className="mt-1 text-xs text-slate-600 line-clamp-2 leading-relaxed">
                          {set.tagline}
                        </p>
                      </div>
                    </div>

                    <div className="pt-2 border-t border-slate-100 flex items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {set.colors.map((c) => (
                          <SymbolIcon key={c} color={c} size="xs" variant="gem" />
                        ))}
                      </div>
                      <span className="font-mono text-xs text-slate-500 tabular-nums shrink-0 inline-flex items-center gap-1">
                        <span>{dbCount > 0 ? `${dbCount} cards` : set.productType}</span>
                        <ArrowRight className="w-3.5 h-3.5 text-slate-400 group-hover:text-red-700 transition-colors" />
                      </span>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        )}

        {remainingGridSets > 0 && (
          <div
            ref={directoryLoadMoreRef}
            className="pt-2 flex flex-wrap items-center justify-center gap-2.5"
          >
            <button
              type="button"
              onClick={() => setVisibleGridLimit((n) => n + DIRECTORY_LOAD_STEP)}
              className="min-h-[44px] px-6 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-800 hover:bg-slate-50 transition-colors cursor-pointer"
            >
              Show More Sets ({remainingGridSets} remaining)
            </button>
            <button
              type="button"
              onClick={() => setVisibleGridLimit(filteredDirectorySets.length)}
              className="min-h-[44px] px-5 rounded-xl bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 transition-colors cursor-pointer"
            >
              Show All ({filteredDirectorySets.length})
            </button>
          </div>
        )}
      </section>
    </div>
  );
};

export const CatalogMenuView = React.memo(CatalogMenuViewInner);
CatalogMenuView.displayName = 'CatalogMenuView';
