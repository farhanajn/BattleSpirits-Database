import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Database, Loader2 } from 'lucide-react';
import type { BattleSpiritsCard } from '../types/card';
import type { TenseiSide } from '../utils/cardRules';
import type { ConsolidatedCardGroup } from '../utils/reprintConsolidation';
import { useWikiImagePrefetch } from '../hooks/useWikiImagePrefetch';
import { CardThumbnail } from './CardThumbnail';

const INITIAL_VISIBLE_CARDS = 48;
const LOAD_MORE_STEP = 48;
const SHOW_ALL_SAFE_LIMIT = 240;
const SHOW_ALL_BATCH_STEP = 240;

interface SearchPrefetchMonitorProps {
  cards: BattleSpiritsCard[];
  enabled: boolean;
  subscribeAnchor: (listener: (idx: number) => void) => () => void;
}

const SearchPrefetchMonitor: React.FC<SearchPrefetchMonitorProps> = React.memo(
  ({ cards, enabled, subscribeAnchor }) => {
    const [anchorIndex, setAnchorIndex] = useState(0);

    useEffect(() => {
      setAnchorIndex(0);
    }, [cards]);

    useEffect(() => subscribeAnchor(setAnchorIndex), [subscribeAnchor]);

    useWikiImagePrefetch({
      cards,
      currentIndex: anchorIndex,
      lookahead: 8,
      lookbehind: 2,
      enabled: enabled && cards.length > 0,
    });

    return null;
  }
);
SearchPrefetchMonitor.displayName = 'SearchPrefetchMonitor';

interface SearchCardGridProps {
  groups: ConsolidatedCardGroup[];
  prefetchCards: BattleSpiritsCard[];
  matchedPrintingByCanonicalId: Record<string, string>;
  matchedSideByCanonicalId: Record<string, TenseiSide>;
  activeDeckQtyMap: Record<string, number>;
  isActive: boolean;
  effectiveWikiQuery: string;
  wikiSearchLoading: boolean;
  uniqueWikiPreviewGroups: ConsolidatedCardGroup[];
  uniqueWikiPreviewCount: number;
  isAdmin: boolean;
  adminLoading: boolean;
  onSelectCard: (card: BattleSpiritsCard) => void;
  onAddToDeck: (card: BattleSpiritsCard) => void;
  onRunWikiSearch: () => void;
  onNotify: (message: string) => void;
}

const SearchCardGridInner: React.FC<SearchCardGridProps> = ({
  groups,
  prefetchCards,
  matchedPrintingByCanonicalId,
  matchedSideByCanonicalId,
  activeDeckQtyMap,
  isActive,
  effectiveWikiQuery,
  wikiSearchLoading,
  uniqueWikiPreviewGroups,
  uniqueWikiPreviewCount,
  isAdmin,
  adminLoading,
  onSelectCard,
  onAddToDeck,
  onRunWikiSearch,
  onNotify,
}) => {
  const [visibleCount, setVisibleCount] = useState<number>(INITIAL_VISIBLE_CARDS);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const anchorListenersRef = useRef<Set<(idx: number) => void>>(new Set());
  const currentAnchorRef = useRef(0);

  useEffect(() => {
    setVisibleCount(INITIAL_VISIBLE_CARDS);
    currentAnchorRef.current = 0;
    anchorListenersRef.current.forEach((fn) => fn(0));
  }, [groups]);

  const subscribeAnchor = useCallback((listener: (idx: number) => void) => {
    anchorListenersRef.current.add(listener);
    return () => {
      anchorListenersRef.current.delete(listener);
    };
  }, []);

  const handleHoverIndex = useCallback((idx: number) => {
    if (currentAnchorRef.current === idx) return;
    currentAnchorRef.current = idx;
    anchorListenersRef.current.forEach((fn) => fn(idx));
  }, []);

  const handleVisibleIndex = useCallback((idx: number) => {
    if (Math.abs(currentAnchorRef.current - idx) < 2) return;
    currentAnchorRef.current = idx;
    anchorListenersRef.current.forEach((fn) => fn(idx));
  }, []);

  const hasMore = visibleCount < groups.length;

  useEffect(() => {
    if (!isActive || !hasMore) return;
    const el = sentinelRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting || entry.intersectionRatio > 0) {
            setVisibleCount((prev) => Math.min(groups.length, prev + LOAD_MORE_STEP));
            break;
          }
        }
      },
      { rootMargin: '600px 0px' }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [isActive, hasMore, groups.length, visibleCount]);

  const visibleGroups = hasMore ? groups.slice(0, visibleCount) : groups;
  const remainingCount = Math.max(0, groups.length - visibleGroups.length);
  const canShowAllDirectly = remainingCount <= SHOW_ALL_SAFE_LIMIT;
  const nextBatchStep = Math.min(remainingCount, SHOW_ALL_BATCH_STEP);
  const handleExpandBatch = useCallback(() => {
    setVisibleCount((prev) =>
      groups.length - prev <= SHOW_ALL_SAFE_LIMIT
        ? groups.length
        : Math.min(groups.length, prev + SHOW_ALL_BATCH_STEP)
    );
  }, [groups.length]);

  return (
    <div className="space-y-4">
      <SearchPrefetchMonitor
        cards={prefetchCards}
        enabled={isActive}
        subscribeAnchor={subscribeAnchor}
      />

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
        <p aria-live="polite" className="font-mono tabular-nums">
          Showing {visibleGroups.length} of {groups.length} matching{' '}
          {groups.length === 1 ? 'card' : 'cards'}
        </p>
        {remainingCount > 0 && (
          <button
            type="button"
            onClick={handleExpandBatch}
            className="text-xs font-semibold text-red-700 hover:underline cursor-pointer whitespace-nowrap"
          >
            {canShowAllDirectly ? `Show all ${groups.length}` : `Show +${nextBatchStep} more`}
          </button>
        )}
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-3 sm:gap-4">
        {visibleGroups.map((group, idx) => (
          <CardThumbnail
            key={group.canonicalId}
            card={group.canonicalCard}
            deckQty={activeDeckQtyMap[group.canonicalCard.id] || 0}
            printings={group.printings}
            tenseiPair={group.tenseiPair}
            preferredPrintingId={matchedPrintingByCanonicalId[group.canonicalId]}
            preferredSide={matchedSideByCanonicalId[group.canonicalId]}
            activeDeckQtyMap={activeDeckQtyMap}
            onSelect={onSelectCard}
            onAddToDeck={onAddToDeck}
            index={idx}
            onHoverIndex={handleHoverIndex}
            onVisibleIndex={handleVisibleIndex}
            eager={idx < 8}
          />
        ))}
      </div>

      {remainingCount > 0 && (
        <div ref={sentinelRef} className="pt-2 flex flex-wrap items-center justify-center gap-2.5">
          <button
            type="button"
            onClick={() =>
              setVisibleCount((prev) => Math.min(groups.length, prev + LOAD_MORE_STEP))
            }
            className="min-h-[44px] px-6 rounded-xl bg-white border border-slate-200 text-xs font-semibold text-slate-800 hover:bg-slate-50 transition-colors cursor-pointer"
          >
            Load More Cards ({remainingCount} remaining)
          </button>
          <button
            type="button"
            onClick={handleExpandBatch}
            className="min-h-[44px] px-5 rounded-xl bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 transition-colors cursor-pointer"
          >
            {canShowAllDirectly ? `Show All (${groups.length})` : `Load +${nextBatchStep} More`}
          </button>
        </div>
      )}

      {effectiveWikiQuery.length >= 2 && (
        <div className="pt-2 border-t border-slate-200/80 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-slate-500">
              Need missing cards or promos (e.g. PX25, PX26) from Battle Spirits Wiki?
            </span>
            <button
              type="button"
              disabled={wikiSearchLoading}
              onClick={onRunWikiSearch}
              className="min-h-[34px] px-3.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-800 inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {wikiSearchLoading ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Database className="w-3.5 h-3.5 text-indigo-700" />
              )}
              <span>Search Live Wiki for More</span>
            </button>
          </div>

          {uniqueWikiPreviewCount > 0 && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex items-center gap-2 text-xs font-bold text-slate-900">
                  <Database className="w-4 h-4 text-indigo-700" />
                  <span>
                    Battle Spirits Wiki Results (Live Preview · Not Yet Imported)
                  </span>
                </div>
                <span className="font-mono text-xs text-slate-500 tabular-nums">
                  {uniqueWikiPreviewCount} preview card(s)
                </span>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 xl:grid-cols-4 gap-3 sm:gap-4">
                {uniqueWikiPreviewGroups.map((grp) => (
                  <CardThumbnail
                    key={`wiki-preview-${grp.canonicalId}`}
                    card={grp.canonicalCard}
                    printings={grp.printings}
                    deckQty={0}
                    onSelect={onSelectCard}
                    onAddToDeck={() =>
                      onNotify(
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
      )}
    </div>
  );
};

export const SearchCardGrid = React.memo(SearchCardGridInner);
SearchCardGrid.displayName = 'SearchCardGrid';
