import React, { useEffect, useMemo, useState } from 'react';
import {
  Shuffle,
  RotateCcw,
  Layers,
  Award,
  Eye,
  X,
  Undo2,
  Trash2,
  ArrowDownToLine,
  ShieldAlert,
  BarChart3,
  ChevronDown,
  ChevronUp,
  FastForward,
  Search,
} from 'lucide-react';
import { BattleSpiritsCard, BattleSymbolKind } from '../types/card';
import { COLOR_META } from '../data/theme';
import { CardArtwork } from './CardArtwork';
import { SymbolIcon } from './SymbolIcon';
import {
  advancePlaytestTurn,
  applyBattleSpiritsRedraw,
  calculateOpeningHandProbabilities,
  dealOpeningHand,
  getContractCardsInDeck,
  HandCardInstance,
  moveHandCardToTrash,
  pickPeekedCardToHand,
  restoreTrashCardToHand,
  returnHandCardToBottom,
  returnPeekedToBottom,
  revealTopCards,
  takeLifeCardToHand,
  TestHandState,
} from '../utils/testHand';

interface TestHandPanelProps {
  deckId: string;
  deckName: string;
  resolvedEntries: { card: BattleSpiritsCard; quantity: number }[];
  onInspectCard: (card: BattleSpiritsCard) => void;
  onClose?: () => void;
}

const DEFAULT_LIFE_COUNT = 5;
const MAX_UNDO_HISTORY = 20;

function getMinCost(card: BattleSpiritsCard): number {
  const totalRed = (
    Object.values(card.reduction || {}) as (number | undefined)[]
  ).reduce<number>((sum, val) => sum + (Number(val) || 0), 0);
  const cost = Number.isFinite(Number(card.cost)) ? Number(card.cost) : 0;
  return Math.max(0, cost - totalRed);
}

function formatOddsPercent(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

export const TestHandPanel: React.FC<TestHandPanelProps> = ({
  deckId,
  deckName,
  resolvedEntries,
  onInspectCard,
  onClose,
}) => {
  const contractCards = useMemo(
    () => getContractCardsInDeck(resolvedEntries),
    [resolvedEntries]
  );

  const totalPlayableCards = useMemo(
    () =>
      resolvedEntries.reduce(
        (sum, e) => (e.card.isToken ? sum : sum + e.quantity),
        0
      ),
    [resolvedEntries]
  );

  const [selectedContractId, setSelectedContractId] = useState<string>('');
  const [revealContract, setRevealContract] = useState(true);
  const [undoStack, setUndoStack] = useState<TestHandState[]>([]);
  const [trashOpen, setTrashOpen] = useState(false);
  const [oddsOpen, setOddsOpen] = useState(false);
  const [handState, setHandState] = useState<TestHandState>(() =>
    dealOpeningHand(resolvedEntries, {
      preferredContractId: contractCards[0]?.id || null,
      revealContract: true,
      handSize: 4,
      lifeSize: DEFAULT_LIFE_COUNT,
    })
  );

  // Sync preferred Contract card and reset simulated hand when switching decks or card pool
  useEffect(() => {
    const nextContractId = contractCards.some((c) => c.id === selectedContractId)
      ? selectedContractId
      : contractCards[0]?.id || '';
    if (nextContractId !== selectedContractId) {
      setSelectedContractId(nextContractId);
    }
    setUndoStack([]);
    setTrashOpen(false);
    setHandState(
      dealOpeningHand(resolvedEntries, {
        preferredContractId: nextContractId || null,
        revealContract,
        handSize: 4,
        lifeSize: DEFAULT_LIFE_COUNT,
      })
    );
  }, [deckId, totalPlayableCards, contractCards.length]);

  const applyPlaytestTransition = (updater: (prev: TestHandState) => TestHandState) => {
    setHandState((prev) => {
      const next = updater(prev);
      if (next === prev) return prev;
      setUndoStack((hist) => [...hist.slice(-(MAX_UNDO_HISTORY - 1)), prev]);
      return next;
    });
  };

  const handleDealNewHand = (overrideContractId?: string, overrideReveal?: boolean) => {
    const nextId = overrideContractId !== undefined ? overrideContractId : selectedContractId;
    const nextReveal = overrideReveal !== undefined ? overrideReveal : revealContract;
    setUndoStack([]);
    setTrashOpen(false);
    setHandState(
      dealOpeningHand(resolvedEntries, {
        preferredContractId: nextId || null,
        revealContract: nextReveal,
        handSize: 4,
        lifeSize: DEFAULT_LIFE_COUNT,
      })
    );
  };

  const handleRedraw = () => {
    if (handState.hand.length === 0 && handState.library.length === 0) return;
    applyPlaytestTransition((prev) => applyBattleSpiritsRedraw(prev, 4));
  };

  const handleNextTurnDraw = () => {
    applyPlaytestTransition((prev) => advancePlaytestTurn(prev));
  };

  const handleRevealTop = (count: number) => {
    applyPlaytestTransition((prev) => revealTopCards(prev, count));
  };

  const handleTakeLife = () => {
    applyPlaytestTransition((prev) => takeLifeCardToHand(prev));
  };

  const handleUndo = () => {
    if (undoStack.length === 0) return;
    const previous = undoStack[undoStack.length - 1];
    setUndoStack((hist) => hist.slice(0, -1));
    setHandState(previous);
  };

  const handleContractChoice = (contractId: string) => {
    setSelectedContractId(contractId);
    setRevealContract(true);
    handleDealNewHand(contractId, true);
  };

  const handleToggleRevealContract = () => {
    const next = !revealContract;
    setRevealContract(next);
    handleDealNewHand(selectedContractId, next);
  };

  const handMetrics = useMemo(() => {
    const turnOnePlayable = handState.hand.filter((h) => h.card.cost <= 3).length;
    const avgCost =
      handState.hand.length > 0
        ? (
            handState.hand.reduce((sum, h) => sum + h.card.cost, 0) /
            handState.hand.length
          ).toFixed(1)
        : '0.0';
    const spiritsOrUlt = handState.hand.filter(
      (h) => h.card.type === 'Spirit' || h.card.type === 'Ultimate'
    ).length;
    const nexusCount = handState.hand.filter((h) => h.card.type === 'Nexus').length;
    return { turnOnePlayable, avgCost, spiritsOrUlt, nexusCount };
  }, [handState.hand]);

  const openingOdds = useMemo(
    () =>
      calculateOpeningHandProbabilities(resolvedEntries, {
        preferredContractId: selectedContractId || null,
        revealContract,
        handSize: 4,
      }),
    [resolvedEntries, selectedContractId, revealContract]
  );

  const lifeCards = handState.life || [];
  const trashCards = handState.trash || [];
  const peekedCards = handState.peeked || [];
  const turnNumber = handState.turnNumber ?? 1;

  const renderHandCardTile = (
    item: HandCardInstance,
    keyId: string,
    isContractSlot: boolean = false
  ) => {
    const { card, instanceId } = item;
    const meta = COLOR_META[card.color] || COLOR_META.Red;
    const minCost = getMinCost(card);
    const reductionEntries = (
      Object.entries(card.reduction || {}) as [BattleSymbolKind, number][]
    ).filter(([, n]) => n > 0);

    return (
      <div
        key={keyId}
        className={`rounded-xl border overflow-hidden flex flex-col ${
          isContractSlot
            ? 'border-amber-400 bg-amber-50/40 ring-1 ring-amber-300/60'
            : 'border-slate-200 bg-white hover:border-slate-300 hover:shadow-sm'
        }`}
      >
        <button
          type="button"
          onClick={() => onInspectCard(card)}
          className="group text-left flex-1 flex flex-col cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-600"
        >
          <div className="relative aspect-[5/7] w-full bg-slate-950 overflow-hidden">
            <CardArtwork
              card={card}
              fit="contain"
              className="w-full h-full bg-slate-950 transition-transform duration-200 group-hover:scale-[1.02]"
            />
            <div
              className="absolute top-1.5 left-1.5 w-6 h-6 rounded-md flex items-center justify-center font-mono text-xs font-bold text-white shadow tabular-nums"
              style={{ backgroundColor: meta.hex }}
            >
              {card.cost}
            </div>
            {isContractSlot && (
              <div className="absolute bottom-1.5 inset-x-1.5 py-0.5 px-1.5 rounded bg-amber-600/95 text-white text-[10px] font-bold text-center tracking-tight">
                Revealed Contract
              </div>
            )}
          </div>
          <div className="p-2 flex-1 flex flex-col justify-between gap-1">
            <div className="min-w-0">
              <div className="text-xs font-bold text-slate-900 line-clamp-2 leading-snug group-hover:text-red-700 transition-colors">
                {card.name}
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-1 text-[10px] text-slate-500 font-mono tabular-nums">
                <SymbolIcon color={card.color} size="xs" variant="gem" />
                <span className={meta.text}>{card.subtypeLabel || card.type}</span>
              </div>
            </div>

            <div className="pt-1 border-t border-slate-100 flex items-center justify-between gap-1 text-[10px] font-mono tabular-nums text-slate-500">
              <span>Min {minCost}</span>
              {reductionEntries.length > 0 && (
                <span className="inline-flex items-center gap-0.5">
                  {reductionEntries.slice(0, 2).map(([sym, count]) =>
                    Array.from({ length: Math.min(count, 3) }).map((_, i) => (
                      <SymbolIcon
                        key={`${sym}-${i}`}
                        color={sym}
                        size="xs"
                        variant="reduction"
                      />
                    ))
                  )}
                </span>
              )}
            </div>
          </div>
        </button>

        {!isContractSlot && (
          <div className="px-1.5 py-1 border-t border-slate-100 bg-slate-50/70 grid grid-cols-2 gap-1">
            <button
              type="button"
              onClick={() =>
                applyPlaytestTransition((prev) => moveHandCardToTrash(prev, instanceId))
              }
              aria-label={`Move ${card.name} to Trash`}
              className="min-h-[30px] px-1.5 rounded-lg text-[10px] font-semibold text-slate-600 hover:text-red-700 hover:bg-red-50 inline-flex items-center justify-center gap-1 transition-colors cursor-pointer whitespace-nowrap"
            >
              <Trash2 className="w-3 h-3 shrink-0" />
              <span>Trash</span>
            </button>
            <button
              type="button"
              onClick={() =>
                applyPlaytestTransition((prev) => returnHandCardToBottom(prev, instanceId))
              }
              aria-label={`Return ${card.name} to bottom of deck`}
              className="min-h-[30px] px-1.5 rounded-lg text-[10px] font-semibold text-slate-600 hover:text-slate-900 hover:bg-slate-200/70 inline-flex items-center justify-center gap-1 transition-colors cursor-pointer whitespace-nowrap"
            >
              <ArrowDownToLine className="w-3 h-3 shrink-0" />
              <span>Bottom</span>
            </button>
          </div>
        )}
      </div>
    );
  };

  return (
    <section
      aria-label="Test Opening Hand Simulator"
      className="p-4 sm:p-5 rounded-2xl bg-white border border-slate-200 space-y-4"
    >
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
            <span className="font-semibold text-red-700">Playtest Simulator</span>
            <span aria-hidden="true">·</span>
            <span className="font-medium text-slate-700">{deckName}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono font-semibold text-slate-700 tabular-nums">
              Turn {turnNumber}
            </span>
            {handState.redrawCount > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono font-semibold text-amber-700 tabular-nums">
                  Redraw #{handState.redrawCount}
                </span>
              </>
            )}
          </div>
          <h2 className="font-display text-base sm:text-lg font-bold text-slate-900">
            Opening Hand &amp; Solitaire Draw ({handState.hand.length} in Hand
            {contractCards.length > 0 && revealContract ? ' + 1 Contract' : ''})
          </h2>
          <p className="text-xs text-slate-500">
            Simulate Battle Spirits Redraws, Turn draws, top-deck reveals, 5-Life damage draws, and Trash cycling.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => handleDealNewHand()}
            disabled={totalPlayableCards === 0}
            className="min-h-[44px] px-3.5 rounded-xl bg-slate-900 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 hover:bg-slate-800 disabled:opacity-40 cursor-pointer whitespace-nowrap"
          >
            <Shuffle className="w-4 h-4" />
            <span>New Game</span>
          </button>

          <button
            type="button"
            onClick={handleRedraw}
            disabled={totalPlayableCards === 0 || handState.hand.length === 0}
            className="min-h-[44px] px-3.5 rounded-xl bg-red-600 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 hover:bg-red-700 disabled:opacity-40 cursor-pointer whitespace-nowrap"
            title="Return all drawn cards to the deck, shuffle, and draw 4 new cards"
          >
            <RotateCcw className="w-4 h-4" />
            <span>Redraw (New Rule)</span>
          </button>

          <button
            type="button"
            onClick={handleNextTurnDraw}
            disabled={handState.library.length === 0}
            className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white text-slate-800 text-xs font-semibold inline-flex items-center justify-center gap-1.5 hover:bg-slate-50 disabled:opacity-40 cursor-pointer whitespace-nowrap"
          >
            <FastForward className="w-3.5 h-3.5" />
            <span>Next Turn (+1)</span>
          </button>

          <button
            type="button"
            onClick={() => handleRevealTop(3)}
            disabled={handState.library.length === 0 && peekedCards.length === 0}
            className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white text-slate-800 text-xs font-semibold inline-flex items-center justify-center gap-1.5 hover:bg-slate-50 disabled:opacity-40 cursor-pointer whitespace-nowrap"
          >
            <Search className="w-3.5 h-3.5" />
            <span>Reveal Top 3</span>
          </button>

          <button
            type="button"
            onClick={() => handleRevealTop(5)}
            disabled={handState.library.length === 0 && peekedCards.length === 0}
            className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white text-slate-800 text-xs font-semibold inline-flex items-center justify-center gap-1.5 hover:bg-slate-50 disabled:opacity-40 cursor-pointer whitespace-nowrap"
          >
            <Search className="w-3.5 h-3.5" />
            <span>Reveal Top 5</span>
          </button>

          <button
            type="button"
            onClick={handleUndo}
            disabled={undoStack.length === 0}
            aria-label="Undo last playtest action"
            className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white text-slate-700 text-xs font-semibold inline-flex items-center justify-center gap-1 hover:bg-slate-50 disabled:opacity-40 cursor-pointer whitespace-nowrap"
          >
            <Undo2 className="w-3.5 h-3.5" />
            <span>Undo</span>
          </button>

          {onClose && (
            <button
              type="button"
              onClick={onClose}
              className="min-h-[44px] min-w-[44px] rounded-xl border border-slate-200 text-slate-500 hover:text-slate-800 hover:bg-slate-50 flex items-center justify-center cursor-pointer"
              aria-label="Close Test Hand simulator"
            >
              <X className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>

      {/* Contract Selection Bar when deck has Contract card(s) */}
      {contractCards.length > 0 && (
        <div className="p-3 rounded-xl bg-amber-50/70 border border-amber-200/80 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <div className="flex items-start sm:items-center gap-2 text-xs text-amber-950">
            <Award className="w-4 h-4 text-amber-700 shrink-0 mt-0.5 sm:mt-0" />
            <div>
              <span className="font-semibold">Contract Card Rule: </span>
              <span>
                1 copy of your Contract card starts revealed outside your 4-card hand (extra copies stay in deck).
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {contractCards.length > 1 && (
              <select
                value={selectedContractId}
                onChange={(e) => handleContractChoice(e.target.value)}
                aria-label="Choose starting Contract card"
                className="min-h-[38px] px-2.5 rounded-lg bg-white border border-amber-300 text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-amber-600"
              >
                {contractCards.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({c.cardNumber})
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              onClick={handleToggleRevealContract}
              aria-pressed={revealContract}
              className={`min-h-[38px] px-3 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 border cursor-pointer whitespace-nowrap ${
                revealContract
                  ? 'bg-amber-700 text-white border-amber-700'
                  : 'bg-white text-amber-900 border-amber-300 hover:bg-amber-100'
              }`}
            >
              <Eye className="w-3.5 h-3.5" />
              <span>{revealContract ? '1 Contract Revealed' : 'Reveal Contract'}</span>
            </button>
          </div>
        </div>
      )}

      {totalPlayableCards === 0 ? (
        <div className="py-8 px-4 rounded-xl bg-slate-50 border border-slate-200 text-center text-xs text-slate-500">
          Add cards to this deck first to simulate a 4-card opening hand.
        </div>
      ) : (
        <div className="space-y-4">
          {/* Metrics + Life & Trash Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-2 text-xs">
            <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200/70 flex items-center justify-between">
              <span className="text-slate-500">In Hand</span>
              <span className="font-mono font-bold text-slate-900 tabular-nums">
                {handState.hand.length} {handState.revealedContract ? '+ 1 Contract' : 'cards'}
              </span>
            </div>
            <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200/70 flex items-center justify-between">
              <span className="text-slate-500">Cost ≤ 3 Plays</span>
              <span className="font-mono font-bold text-emerald-700 tabular-nums">
                {handMetrics.turnOnePlayable}/{handState.hand.length}
              </span>
            </div>
            <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200/70 flex items-center justify-between">
              <span className="text-slate-500">Avg. Cost</span>
              <span className="font-mono font-bold text-slate-900 tabular-nums">
                {handMetrics.avgCost}
              </span>
            </div>
            <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200/70 flex items-center justify-between">
              <span className="text-slate-500">Deck Left</span>
              <span className="font-mono font-bold text-slate-900 tabular-nums inline-flex items-center gap-1">
                <Layers className="w-3.5 h-3.5 text-slate-400" />
                {handState.library.length}
              </span>
            </div>
            <div className="col-span-2 lg:col-span-1 p-2 rounded-xl bg-slate-50 border border-slate-200/70 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <ShieldAlert className="w-3.5 h-3.5 text-red-600 shrink-0" />
                <span className="text-slate-500">Life</span>
                <span className="font-mono font-bold text-slate-900 tabular-nums">
                  {lifeCards.length}
                </span>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={handleTakeLife}
                  disabled={lifeCards.length === 0}
                  className="min-h-[30px] px-2 rounded-lg bg-white border border-slate-200 text-[11px] font-semibold text-red-700 hover:bg-red-50 disabled:opacity-40 cursor-pointer whitespace-nowrap"
                >
                  Take 1 Life
                </button>
                <button
                  type="button"
                  onClick={() => setTrashOpen((v) => !v)}
                  aria-expanded={trashOpen}
                  className="min-h-[30px] px-2 rounded-lg bg-white border border-slate-200 text-[11px] font-semibold text-slate-700 hover:bg-slate-100 cursor-pointer whitespace-nowrap font-mono tabular-nums"
                >
                  Trash ({trashCards.length})
                </button>
              </div>
            </div>
          </div>

          {/* Top-Deck Revealed Cards Tray */}
          {peekedCards.length > 0 && (
            <div className="p-3 sm:p-4 rounded-xl bg-sky-50/60 border border-sky-200 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-xs font-bold text-sky-950">
                    Revealed Top {peekedCards.length}{' '}
                    {peekedCards.length === 1 ? 'Card' : 'Cards'}
                  </h3>
                  <p className="text-[11px] text-sky-800">
                    Pick search targets into your hand or return the remaining cards to the bottom of your deck.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => applyPlaytestTransition((prev) => returnPeekedToBottom(prev))}
                  className="min-h-[36px] px-3 rounded-lg bg-sky-900 text-white text-xs font-semibold hover:bg-sky-800 cursor-pointer whitespace-nowrap"
                >
                  Rest {peekedCards.length} to Bottom
                </button>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2.5">
                {peekedCards.map((item) => (
                  <div
                    key={`peek-${item.instanceId}`}
                    className="rounded-xl border border-sky-200 bg-white overflow-hidden flex flex-col"
                  >
                    <button
                      type="button"
                      onClick={() => onInspectCard(item.card)}
                      className="text-left flex-1 flex flex-col cursor-pointer"
                    >
                      <div className="relative aspect-[5/7] w-full bg-slate-950">
                        <CardArtwork card={item.card} fit="contain" className="w-full h-full" />
                        <span className="absolute top-1 left-1 px-1.5 py-0.5 rounded bg-slate-900/90 text-white font-mono text-[10px] font-bold tabular-nums">
                          {item.card.cost}
                        </span>
                      </div>
                      <div className="p-2 text-[11px] font-bold text-slate-900 line-clamp-2">
                        {item.card.name}
                      </div>
                    </button>
                    <div className="p-1.5 border-t border-sky-100 bg-sky-50/40">
                      <button
                        type="button"
                        onClick={() =>
                          applyPlaytestTransition((prev) =>
                            pickPeekedCardToHand(prev, item.instanceId)
                          )
                        }
                        className="w-full min-h-[34px] px-2 rounded-lg bg-white border border-sky-200 hover:bg-sky-100 text-[11px] font-semibold text-sky-900 cursor-pointer whitespace-nowrap"
                      >
                        Add to Hand
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Card Slots: Revealed Contract (if any) + Hand Cards */}
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-5 gap-3 items-stretch">
            {handState.revealedContract &&
              renderHandCardTile(
                handState.revealedContract,
                `contract-${handState.revealedContract.instanceId}`,
                true
              )}

            {handState.hand.map((item, idx) =>
              renderHandCardTile(
                item,
                `hand-${item.instanceId}-${idx}-${handState.redrawCount}`,
                false
              )
            )}
          </div>

          {/* Trash Drawer */}
          {trashOpen && (
            <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-bold text-slate-900">
                  Trash Zone ({trashCards.length})
                </h3>
                <button
                  type="button"
                  onClick={() => setTrashOpen(false)}
                  className="text-xs font-semibold text-slate-600 hover:text-slate-900 cursor-pointer"
                >
                  Hide
                </button>
              </div>
              {trashCards.length === 0 ? (
                <p className="text-xs text-slate-500">
                  No cards in Trash yet. Use &ldquo;Trash&rdquo; beneath any card in hand.
                </p>
              ) : (
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                  {trashCards.map((item) => (
                    <div
                      key={`trash-${item.instanceId}`}
                      className="p-2 rounded-lg bg-white border border-slate-200 flex items-center justify-between gap-2 text-xs"
                    >
                      <button
                        type="button"
                        onClick={() => onInspectCard(item.card)}
                        className="min-w-0 text-left font-semibold text-slate-900 hover:text-red-700 truncate cursor-pointer"
                      >
                        {item.card.name}
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          applyPlaytestTransition((prev) =>
                            restoreTrashCardToHand(prev, item.instanceId)
                          )
                        }
                        className="min-h-[30px] px-2.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-[11px] font-semibold text-slate-700 shrink-0 cursor-pointer whitespace-nowrap"
                      >
                        To Hand
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Exact Hypergeometric Opening Hand Odds Drawer */}
          <div className="rounded-xl border border-slate-200 bg-slate-50/70 overflow-hidden">
            <button
              type="button"
              onClick={() => setOddsOpen((v) => !v)}
              aria-expanded={oddsOpen}
              className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-xs font-semibold text-slate-800 hover:bg-slate-100/70 transition-colors cursor-pointer"
            >
              <span className="inline-flex items-center gap-2">
                <BarChart3 className="w-4 h-4 text-red-700" />
                <span>
                  Opening 4-Card Hand Odds (Pool: {openingOdds.poolSize}
                  {openingOdds.revealedContractRemoved ? ', excl. 1 revealed Contract' : ''})
                </span>
              </span>
              {oddsOpen ? (
                <ChevronUp className="w-4 h-4 text-slate-500 shrink-0" />
              ) : (
                <ChevronDown className="w-4 h-4 text-slate-500 shrink-0" />
              )}
            </button>

            {oddsOpen && (
              <div className="p-3.5 pt-2 border-t border-slate-200 space-y-3 bg-white">
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-xs">
                  <div className="p-2 rounded-lg bg-slate-50 border border-slate-200/80">
                    <div className="text-[11px] text-slate-500">≥1 Cost ≤ 3 Play</div>
                    <div className="font-mono font-bold text-emerald-700 tabular-nums mt-0.5">
                      {formatOddsPercent(openingOdds.cost3OrLessChance)}
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-slate-50 border border-slate-200/80">
                    <div className="text-[11px] text-slate-500">≥1 Cost ≤ 4 Play</div>
                    <div className="font-mono font-bold text-slate-900 tabular-nums mt-0.5">
                      {formatOddsPercent(openingOdds.cost4OrLessChance)}
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-slate-50 border border-slate-200/80">
                    <div className="text-[11px] text-slate-500">≥1 Spirit / Ult</div>
                    <div className="font-mono font-bold text-slate-900 tabular-nums mt-0.5">
                      {formatOddsPercent(openingOdds.spiritOrUltimateChance)}
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-slate-50 border border-slate-200/80">
                    <div className="text-[11px] text-slate-500">≥1 Nexus</div>
                    <div className="font-mono font-bold text-slate-900 tabular-nums mt-0.5">
                      {formatOddsPercent(openingOdds.nexusChance)}
                    </div>
                  </div>
                  <div className="p-2 rounded-lg bg-slate-50 border border-slate-200/80">
                    <div className="text-[11px] text-slate-500">≥1 Magic</div>
                    <div className="font-mono font-bold text-slate-900 tabular-nums mt-0.5">
                      {formatOddsPercent(openingOdds.magicChance)}
                    </div>
                  </div>
                </div>

                {openingOdds.perCardOdds.length > 0 && (
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1.5 max-h-48 overflow-y-auto pr-1">
                    {openingOdds.perCardOdds.map(({ card, quantityInPool, atLeastOneChance }) => (
                      <div
                        key={`odds-${card.id}`}
                        className="px-2.5 py-1.5 rounded-lg border border-slate-200/80 flex items-center justify-between gap-2 text-xs"
                      >
                        <button
                          type="button"
                          onClick={() => onInspectCard(card)}
                          className="min-w-0 text-left font-medium text-slate-800 hover:text-red-700 truncate cursor-pointer"
                        >
                          <span className="font-mono text-[11px] text-slate-400 mr-1">
                            ×{quantityInPool}
                          </span>
                          {card.name}
                        </button>
                        <span className="font-mono font-bold text-slate-900 tabular-nums shrink-0">
                          {formatOddsPercent(atLeastOneChance)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
            <span>
              Tap any card to open full card details &amp; rulings.
              {handState.redrawCount > 0 &&
                ' Shuffled previous drawn hand back into deck before drawing.'}
            </span>
            <span className="font-mono tabular-nums">
              {handMetrics.spiritsOrUlt} Spirits/Ult · {handMetrics.nexusCount} Nexus in hand
            </span>
          </div>
        </div>
      )}
    </section>
  );
};
