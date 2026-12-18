import React, { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  ExternalLink,
  Minus,
  Plus,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import { ALL_COLORS, ALL_TYPES, COLOR_META } from '../data/theme';
import type {
  BattleSpiritsCard,
  CardColor,
  CardType,
  GameFormat,
} from '../types/card';
import type { ConsolidatedCatalogResult } from '../utils/reprintConsolidation';
import {
  INITIAL_QUICK_ADD_QUERY,
  type DeckQuickAddQuery,
  type QuickAddCostBucket,
  searchQuickAddCandidates,
} from '../utils/deckQuickAdd';
import { CardArtwork } from './CardArtwork';
import { SymbolIcon } from './SymbolIcon';

const QUICK_ADD_PAGE_STEP = 24;
const COST_BUCKETS: readonly QuickAddCostBucket[] = ['All', '0-2', '3-4', '5-6', '7+'];

export interface DeckQuickAddPanelProps {
  deckName: string;
  deckFormat: GameFormat;
  totalDeckCards: number;
  deckColors: ReadonlyArray<CardColor>;
  allCards: BattleSpiritsCard[];
  consolidatedCatalog?: ConsolidatedCatalogResult;
  activeDeckQtyMap: Record<string, number>;
  onlyDeckLegal: boolean;
  hideTokens: boolean;
  onChangeOnlyDeckLegal: (next: boolean) => void;
  onChangeHideTokens: (next: boolean) => void;
  onUpdateCardQty: (cardId: string, delta: number) => void;
  onInspectCard: (card: BattleSpiritsCard) => void;
  onOpenFullSearch: () => void;
  onClose: () => void;
}

const DeckQuickAddPanelInner: React.FC<DeckQuickAddPanelProps> = ({
  deckName,
  deckFormat,
  totalDeckCards,
  deckColors,
  allCards,
  consolidatedCatalog,
  activeDeckQtyMap,
  onlyDeckLegal,
  hideTokens,
  onChangeOnlyDeckLegal,
  onChangeHideTokens,
  onUpdateCardQty,
  onInspectCard,
  onOpenFullSearch,
  onClose,
}) => {
  const [searchText, setSearchText] = useState('');
  const deferredSearch = useDeferredValue(searchText);
  const [color, setColor] = useState<DeckQuickAddQuery['color']>('All');
  const [type, setType] = useState<CardType | 'All'>('All');
  const [costBucket, setCostBucket] = useState<QuickAddCostBucket>('All');
  const [matchDeckColors, setMatchDeckColors] = useState(false);
  const [visibleLimit, setVisibleLimit] = useState(QUICK_ADD_PAGE_STEP);
  const searchInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const timer = setTimeout(() => {
      searchInputRef.current?.focus();
    }, 40);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    setVisibleLimit(QUICK_ADD_PAGE_STEP);
  }, [
    deferredSearch,
    color,
    type,
    costBucket,
    matchDeckColors,
    onlyDeckLegal,
    hideTokens,
    deckFormat,
  ]);

  const effectiveMatchDeckColors = matchDeckColors && deckColors.length > 0;

  const query = useMemo<DeckQuickAddQuery>(
    () => ({
      search: deferredSearch,
      color,
      type,
      costBucket,
      onlyDeckLegal,
      matchDeckColors: effectiveMatchDeckColors,
      hideTokens,
    }),
    [
      deferredSearch,
      color,
      type,
      costBucket,
      onlyDeckLegal,
      effectiveMatchDeckColors,
      hideTokens,
    ]
  );

  const { items, totalMatches } = useMemo(
    () =>
      searchQuickAddCandidates({
        cards: allCards,
        consolidatedCatalog,
        deckFormat,
        deckColors,
        query,
        limit: visibleLimit,
      }),
    [
      allCards,
      consolidatedCatalog,
      deckFormat,
      deckColors,
      query,
      visibleLimit,
    ]
  );

  const hasCustomFilters =
    searchText.trim().length > 0 ||
    color !== 'All' ||
    type !== 'All' ||
    costBucket !== 'All' ||
    matchDeckColors ||
    onlyDeckLegal !== INITIAL_QUICK_ADD_QUERY.onlyDeckLegal ||
    hideTokens !== INITIAL_QUICK_ADD_QUERY.hideTokens;

  const handleReset = () => {
    setSearchText('');
    setColor('All');
    setType('All');
    setCostBucket('All');
    setMatchDeckColors(false);
    onChangeOnlyDeckLegal(true);
    onChangeHideTokens(true);
    searchInputRef.current?.focus();
  };

  return (
    <section
      aria-label={`Quick add cards to ${deckName}`}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          if (searchText.trim().length > 0 && document.activeElement === searchInputRef.current) {
            setSearchText('');
          } else {
            onClose();
          }
        }
      }}
      className="bg-white border border-slate-200 rounded-2xl overflow-hidden shadow-sm"
    >
      {/* Header */}
      <div className="px-3.5 sm:px-4 py-3 border-b border-slate-100 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3 className="font-display text-sm font-bold text-slate-900 truncate">
              Quick Add Cards
            </h3>
            <span className="font-mono text-[11px] font-semibold text-slate-500 tabular-nums shrink-0">
              {totalDeckCards}/40+ in {deckFormat}
            </span>
          </div>
          <p className="text-[11px] text-slate-500 truncate">
            Search offline cards and tap + / - to edit &ldquo;{deckName}&rdquo; without leaving this view.
          </p>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={onOpenFullSearch}
            className="min-h-[40px] px-3 rounded-xl border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
          >
            <ExternalLink className="w-3.5 h-3.5" />
            <span>Full Search</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close Quick Add Cards"
            className="min-h-[40px] min-w-[40px] rounded-xl border border-slate-200 bg-white text-slate-500 hover:text-slate-900 hover:bg-slate-100 flex items-center justify-center cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Search & Filter Controls */}
      <div className="p-3 sm:p-4 border-b border-slate-100 space-y-2.5">
        <div className="relative">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            ref={searchInputRef}
            type="search"
            value={searchText}
            onChange={(e) => setSearchText(e.target.value)}
            placeholder="Search name, card ID (BS01-001), family, keyword, or effect..."
            aria-label="Quick add card search"
            className="w-full min-h-[44px] pl-9 pr-10 rounded-xl border border-slate-200 bg-slate-50 focus:bg-white text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-red-600"
          />
          {searchText && (
            <button
              type="button"
              onClick={() => {
                setSearchText('');
                searchInputRef.current?.focus();
              }}
              aria-label="Clear quick add search"
              className="min-h-[40px] min-w-[40px] flex items-center justify-center absolute right-0.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>

        {/* Thumb-friendly Color Bar */}
        <div
          role="group"
          aria-label="Quick add attribute filter"
          className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5"
        >
          <button
            type="button"
            onClick={() => setColor('All')}
            aria-pressed={color === 'All'}
            className={`min-h-[38px] px-3 rounded-lg text-xs font-semibold border whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
              color === 'All'
                ? 'bg-slate-900 text-white border-slate-900'
                : 'bg-white text-slate-700 border-slate-200 hover:border-slate-300'
            }`}
          >
            All
          </button>
          <button
            type="button"
            onClick={() => setColor((prev) => (prev === 'Multicolor' ? 'All' : 'Multicolor'))}
            aria-pressed={color === 'Multicolor'}
            className={`min-h-[38px] px-2.5 rounded-lg text-xs font-semibold border whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
              color === 'Multicolor'
                ? 'bg-slate-900 text-white border-slate-900'
                : 'bg-white text-slate-700 border-slate-200 hover:border-slate-300'
            }`}
          >
            <span className="inline-flex items-center -space-x-1">
              <SymbolIcon color="Red" size="xs" variant="gem" />
              <SymbolIcon color="Blue" size="xs" variant="gem" />
            </span>
            <span>Multi</span>
          </button>
          {ALL_COLORS.map((c) => {
            const active = color === c;
            const meta = COLOR_META[c];
            return (
              <button
                key={c}
                type="button"
                onClick={() => setColor((prev) => (prev === c ? 'All' : c))}
                aria-pressed={active}
                className={`min-h-[38px] px-2.5 rounded-lg text-xs font-semibold border whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                  active
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-white border-slate-200 hover:border-slate-300'
                }`}
              >
                <SymbolIcon color={c} size="xs" variant="gem" />
                <span className={active ? 'text-white' : meta.text}>{c}</span>
              </button>
            );
          })}
        </div>

        {/* Type, Cost, Legality & Deck Colors Row */}
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Quick add card type filter"
            value={type}
            onChange={(e) => setType(e.target.value as CardType | 'All')}
            className="min-h-[36px] px-2.5 rounded-lg border border-slate-200 bg-white text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-red-600 cursor-pointer"
          >
            <option value="All">All Types</option>
            {ALL_TYPES.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>

          <div
            role="group"
            aria-label="Quick add cost filter"
            className="inline-flex items-center gap-0.5 p-0.5 bg-slate-100 rounded-lg"
          >
            {COST_BUCKETS.map((bucket) => (
              <button
                key={bucket}
                type="button"
                onClick={() => setCostBucket(bucket)}
                aria-pressed={costBucket === bucket}
                className={`min-h-[32px] px-2 rounded-md text-[11px] font-semibold tabular-nums transition-colors cursor-pointer ${
                  costBucket === bucket
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {bucket === 'All' ? 'Any Cost' : bucket}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => onChangeOnlyDeckLegal(!onlyDeckLegal)}
            aria-pressed={onlyDeckLegal}
            className={`min-h-[36px] px-2.5 rounded-lg border text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
              onlyDeckLegal
                ? 'bg-sky-700 text-white border-sky-700'
                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
            }`}
          >
            {onlyDeckLegal && <Check className="w-3.5 h-3.5" />}
            <span>{deckFormat === 'Standard' ? 'Standard Legal' : 'Playable Only'}</span>
          </button>

          {deckColors.length > 0 && (
            <button
              type="button"
              onClick={() => setMatchDeckColors((v) => !v)}
              aria-pressed={effectiveMatchDeckColors}
              className={`min-h-[36px] px-2.5 rounded-lg border text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
                effectiveMatchDeckColors
                  ? 'bg-slate-900 text-white border-slate-900'
                  : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
              }`}
            >
              <span>Deck Colors ({deckColors.slice(0, 2).join('/')})</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => onChangeHideTokens(!hideTokens)}
            aria-pressed={!hideTokens}
            className={`min-h-[36px] px-2.5 rounded-lg border text-xs font-semibold inline-flex items-center gap-1 cursor-pointer transition-colors ${
              !hideTokens
                ? 'bg-slate-900 text-white border-slate-900'
                : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
            }`}
          >
            <span>{hideTokens ? 'Show Tokens' : 'Including Tokens'}</span>
          </button>

          {hasCustomFilters && (
            <button
              type="button"
              onClick={handleReset}
              className="min-h-[36px] px-2.5 rounded-lg text-xs font-semibold text-red-700 hover:bg-red-50 inline-flex items-center gap-1 cursor-pointer ml-auto"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reset</span>
            </button>
          )}
        </div>
      </div>

      {/* Results Header */}
      <div className="px-3.5 sm:px-4 py-2 bg-slate-50/50 border-b border-slate-100 flex items-center justify-between text-[11px] text-slate-500">
        <span className="font-mono tabular-nums">
          {totalMatches === 0
            ? '0 matching cards'
            : `Showing ${items.length} of ${totalMatches} matches`}
        </span>
        {searchText !== deferredSearch && (
          <span className="text-slate-400">Updating...</span>
        )}
      </div>

      {/* Results List */}
      {items.length === 0 ? (
        <div className="p-6 text-center space-y-2.5">
          <p className="text-xs text-slate-500">
            No cards matched those filters in the offline catalog.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-2">
            {hasCustomFilters && (
              <button
                type="button"
                onClick={handleReset}
                className="min-h-[38px] px-3.5 rounded-xl border border-slate-200 bg-white text-xs font-semibold text-slate-800 hover:bg-slate-50 cursor-pointer"
              >
                Reset Quick Filters
              </button>
            )}
            <button
              type="button"
              onClick={onOpenFullSearch}
              className="min-h-[38px] px-3.5 rounded-xl bg-slate-900 text-white text-xs font-semibold hover:bg-slate-800 cursor-pointer"
            >
              Open Full Search Tab
            </button>
          </div>
        </div>
      ) : (
        <div className="max-h-[26rem] sm:max-h-[30rem] overflow-y-auto divide-y divide-slate-100">
          {items.map((item) => {
            const { card, printingCount, maxCopies, isToken, isFormatUnknown } = item;
            const currentQty = activeDeckQtyMap[card.id] || 0;
            const meta = COLOR_META[card.color] || COLOR_META.Red;
            const isBanned = !isToken && maxCopies === 0;
            const canIncrement = !isToken && !isBanned && currentQty < maxCopies;

            return (
              <div
                key={`quick-add-${card.id}`}
                className={`px-3 sm:px-4 py-2.5 flex items-center justify-between gap-2.5 ${
                  currentQty > 0 ? 'bg-emerald-50/35' : ''
                }`}
              >
                <button
                  type="button"
                  onClick={() => onInspectCard(card)}
                  className="min-w-0 flex-1 flex items-center gap-2.5 text-left min-h-[44px] cursor-pointer group focus:outline-none focus-visible:ring-2 focus-visible:ring-red-600 rounded-lg"
                >
                  <div className="w-9 h-12 rounded-md bg-slate-950 overflow-hidden shrink-0 border border-slate-200">
                    <CardArtwork
                      card={card}
                      fit="contain"
                      className="w-full h-full bg-slate-950"
                    />
                  </div>
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <SymbolIcon color={card.color} size="xs" variant="gem" />
                      <span className="text-xs sm:text-sm font-semibold text-slate-900 truncate group-hover:text-red-700">
                        {card.name}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-500 flex flex-wrap items-center gap-1">
                      <span className="font-mono">{card.cardNumber}</span>
                      <span aria-hidden="true">·</span>
                      <span className={`font-semibold ${meta.text}`}>{card.color}</span>
                      <span>{card.subtypeLabel || card.type}</span>
                      <span aria-hidden="true">·</span>
                      <span className="font-mono tabular-nums">Cost {card.cost}</span>
                      {printingCount > 1 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{printingCount} printings</span>
                        </>
                      )}
                      {isToken ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-slate-600 font-semibold">Token</span>
                        </>
                      ) : isBanned ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-red-700 font-semibold">Banned</span>
                        </>
                      ) : card.restriction && card.restriction !== 'Unlimited' ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-amber-700 font-semibold">
                            {card.restriction}
                          </span>
                        </>
                      ) : deckFormat === 'Standard' && !item.isFormatLegal ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="text-amber-700 font-semibold">
                            {isFormatUnknown ? 'Unverified' : 'ETN Only'}
                          </span>
                        </>
                      ) : null}
                    </div>
                  </div>
                </button>

                <div className="shrink-0">
                  {isToken || isBanned ? (
                    <span className="text-[11px] font-semibold text-slate-400 px-2">
                      {isToken ? 'Outside Deck' : 'Banned'}
                    </span>
                  ) : currentQty === 0 ? (
                    <button
                      type="button"
                      onClick={() => onUpdateCardQty(card.id, 1)}
                      aria-label={`Add ${card.name} to deck`}
                      className="min-h-[44px] px-3.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>Add</span>
                    </button>
                  ) : (
                    <div className="flex items-center border border-slate-200 rounded-xl overflow-hidden bg-white">
                      <button
                        type="button"
                        onClick={() => onUpdateCardQty(card.id, -1)}
                        aria-label={`Remove one ${card.name}`}
                        className="min-h-[44px] min-w-[40px] flex items-center justify-center text-slate-700 hover:bg-slate-100 cursor-pointer"
                      >
                        <Minus className="w-3.5 h-3.5" />
                      </button>
                      <span className="px-2 font-mono text-xs font-bold tabular-nums min-w-[1.5rem] text-center text-slate-900">
                        {currentQty}
                      </span>
                      <button
                        type="button"
                        onClick={() => onUpdateCardQty(card.id, 1)}
                        disabled={!canIncrement}
                        aria-label={`Add one ${card.name}`}
                        className="min-h-[44px] min-w-[40px] flex items-center justify-center text-slate-700 hover:bg-slate-100 disabled:opacity-35 cursor-pointer"
                      >
                        <Plus className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}

          {items.length < totalMatches && (
            <div className="p-3 text-center bg-slate-50/40">
              <button
                type="button"
                onClick={() => setVisibleLimit((prev) => prev + QUICK_ADD_PAGE_STEP)}
                className="min-h-[40px] px-4 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-800 cursor-pointer"
              >
                Show {Math.min(QUICK_ADD_PAGE_STEP, totalMatches - items.length)} More Results
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
};

export const DeckQuickAddPanel = React.memo(DeckQuickAddPanelInner);
DeckQuickAddPanel.displayName = 'DeckQuickAddPanel';
