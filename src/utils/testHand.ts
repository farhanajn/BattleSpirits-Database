import { BattleSpiritsCard } from '../types/card';

export interface HandCardInstance {
  instanceId: string;
  card: BattleSpiritsCard;
}

export interface TestHandState {
  revealedContract: HandCardInstance | null;
  hand: HandCardInstance[];
  library: HandCardInstance[];
  redrawCount: number;
  life?: HandCardInstance[];
  trash?: HandCardInstance[];
  peeked?: HandCardInstance[];
  turnNumber?: number;
}

export interface CardOpeningOdds {
  card: BattleSpiritsCard;
  quantityInPool: number;
  atLeastOneChance: number;
}

export interface OpeningHandProbabilitySummary {
  poolSize: number;
  handSize: number;
  revealedContractRemoved: boolean;
  cost3OrLessChance: number;
  cost4OrLessChance: number;
  spiritOrUltimateChance: number;
  nexusChance: number;
  magicChance: number;
  perCardOdds: CardOpeningOdds[];
}

/**
 * Determines whether a card is a Battle Spirits Contract card
 * (Contract Spirit / Contract Ultimate / Contract Nexus / CX rarity / Soul State).
 */
export function isContractCard(card: BattleSpiritsCard): boolean {
  if (!card) return false;
  if (/\bcontract\b/i.test(card.subtypeLabel || '')) return true;
  if (card.rarity === 'CX') return true;
  if (card.effects?.some((eff) => /\bsoul state\b/i.test(eff.timing || ''))) {
    return true;
  }
  return false;
}

/**
 * Returns unique Contract cards present in the deck entries (preserving deck order).
 */
export function getContractCardsInDeck(
  entries: { card: BattleSpiritsCard; quantity: number }[]
): BattleSpiritsCard[] {
  const seen = new Set<string>();
  const contracts: BattleSpiritsCard[] = [];
  for (const { card, quantity } of entries) {
    if (quantity <= 0 || card.isToken) continue;
    if (isContractCard(card) && !seen.has(card.id)) {
      seen.add(card.id);
      contracts.push(card);
    }
  }
  return contracts;
}

/**
 * Expands deck entries into individual card instances for shuffling & drawing.
 */
export function expandDeckInstances(
  entries: { card: BattleSpiritsCard; quantity: number }[]
): HandCardInstance[] {
  const pool: HandCardInstance[] = [];
  for (const { card, quantity } of entries) {
    if (quantity <= 0 || card.isToken) continue;
    for (let i = 0; i < quantity; i++) {
      pool.push({
        instanceId: `${card.id}__copy_${i + 1}`,
        card,
      });
    }
  }
  return pool;
}

export function shuffleInstances<T>(
  items: T[],
  rng: () => number = Math.random
): T[] {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = copy[i];
    copy[i] = copy[j];
    copy[j] = tmp;
  }
  return copy;
}

/**
 * Deals a 4-card opening hand under Battle Spirits Contract rules:
 * - If a Contract card is chosen (or auto-selected), reveals 1 copy separately
 *   before drawing 4 random cards from the remaining shuffled deck.
 * - Optionally deals `lifeSize` cards (e.g. 5 for full solitaire testing) from the top after drawing.
 */
export function dealOpeningHand(
  entries: { card: BattleSpiritsCard; quantity: number }[],
  options?: {
    preferredContractId?: string | null;
    revealContract?: boolean;
    handSize?: number;
    lifeSize?: number;
    rng?: () => number;
  }
): TestHandState {
  const handSize = options?.handSize ?? 4;
  const lifeSize = Math.max(0, options?.lifeSize ?? 0);
  const rng = options?.rng ?? Math.random;
  const shouldReveal = options?.revealContract ?? true;

  const pool = expandDeckInstances(entries);
  let revealedContract: HandCardInstance | null = null;

  if (shouldReveal) {
    const preferredId = options?.preferredContractId;
    let contractIdx = preferredId
      ? pool.findIndex((item) => item.card.id === preferredId)
      : -1;
    if (contractIdx === -1) {
      contractIdx = pool.findIndex((item) => isContractCard(item.card));
    }
    if (contractIdx !== -1) {
      revealedContract = pool[contractIdx];
      pool.splice(contractIdx, 1);
    }
  }

  const shuffled = shuffleInstances(pool, rng);
  const drawCount = Math.min(handSize, shuffled.length);
  const remainingAfterDraw = shuffled.slice(drawCount);
  const actualLifeCount = Math.min(lifeSize, remainingAfterDraw.length);

  return {
    revealedContract,
    hand: shuffled.slice(0, drawCount),
    library: remainingAfterDraw.slice(actualLifeCount),
    redrawCount: 0,
    life: remainingAfterDraw.slice(0, actualLifeCount),
    trash: [],
    peeked: [],
    turnNumber: 1,
  };
}

/**
 * Applies the new Battle Spirits Redraw (Mulligan) rule:
 * Returns ALL drawn (and any currently peeked) cards back to the deck, shuffles the deck,
 * and draws a new 4 random cards (keeping the 1 revealed Contract card out and preserving Life/Trash).
 */
export function applyBattleSpiritsRedraw(
  state: TestHandState,
  handSize: number = 4,
  rng: () => number = Math.random
): TestHandState {
  const combined = [...state.library, ...state.hand, ...(state.peeked || [])];
  const shuffled = shuffleInstances(combined, rng);
  const drawCount = Math.min(handSize, shuffled.length);

  return {
    ...state,
    revealedContract: state.revealedContract,
    hand: shuffled.slice(0, drawCount),
    library: shuffled.slice(drawCount),
    redrawCount: state.redrawCount + 1,
    peeked: [],
  };
}

/**
 * Draws one additional card from the remaining deck into hand.
 */
export function drawNextCard(state: TestHandState): TestHandState {
  if (state.library.length === 0) return state;
  const [nextCard, ...rest] = state.library;
  return {
    ...state,
    hand: [...state.hand, nextCard],
    library: rest,
  };
}

/**
 * Advances playtest by 1 turn and draws 1 card for the Turn Draw step.
 */
export function advancePlaytestTurn(state: TestHandState): TestHandState {
  const nextTurn = (state.turnNumber ?? 1) + 1;
  if (state.library.length === 0) {
    return {
      ...state,
      turnNumber: nextTurn,
    };
  }
  const [nextCard, ...rest] = state.library;
  return {
    ...state,
    hand: [...state.hand, nextCard],
    library: rest,
    turnNumber: nextTurn,
  };
}

/**
 * Reveals the top `count` cards from the deck into `peeked` (e.g. "Reveal Top 3 / 5").
 * Any previously unpicked `peeked` cards are returned to the bottom of the deck first.
 */
export function revealTopCards(state: TestHandState, count: number): TestHandState {
  if (count <= 0) return state;
  const workingLibrary =
    state.peeked && state.peeked.length > 0
      ? [...state.library, ...state.peeked]
      : state.library.slice();
  if (workingLibrary.length === 0) {
    return { ...state, library: workingLibrary, peeked: [] };
  }
  const actualCount = Math.min(count, workingLibrary.length);
  return {
    ...state,
    peeked: workingLibrary.slice(0, actualCount),
    library: workingLibrary.slice(actualCount),
  };
}

/**
 * Picks one card from the revealed top-card tray into hand.
 */
export function pickPeekedCardToHand(
  state: TestHandState,
  instanceId: string
): TestHandState {
  const currentPeeked = state.peeked || [];
  const idx = currentPeeked.findIndex((item) => item.instanceId === instanceId);
  if (idx === -1) return state;
  const picked = currentPeeked[idx];
  const nextPeeked = currentPeeked.filter((_, i) => i !== idx);
  return {
    ...state,
    hand: [...state.hand, picked],
    peeked: nextPeeked,
  };
}

/**
 * Returns all remaining revealed cards in `peeked` to the bottom of the deck.
 */
export function returnPeekedToBottom(state: TestHandState): TestHandState {
  const currentPeeked = state.peeked || [];
  if (currentPeeked.length === 0) return state;
  return {
    ...state,
    library: [...state.library, ...currentPeeked],
    peeked: [],
  };
}

/**
 * Moves a card from hand into Trash.
 */
export function moveHandCardToTrash(
  state: TestHandState,
  instanceId: string
): TestHandState {
  const idx = state.hand.findIndex((item) => item.instanceId === instanceId);
  if (idx === -1) return state;
  const target = state.hand[idx];
  return {
    ...state,
    hand: state.hand.filter((_, i) => i !== idx),
    trash: [target, ...(state.trash || [])],
  };
}

/**
 * Restores a card from Trash back into hand.
 */
export function restoreTrashCardToHand(
  state: TestHandState,
  instanceId: string
): TestHandState {
  const currentTrash = state.trash || [];
  const idx = currentTrash.findIndex((item) => item.instanceId === instanceId);
  if (idx === -1) return state;
  const target = currentTrash[idx];
  return {
    ...state,
    trash: currentTrash.filter((_, i) => i !== idx),
    hand: [...state.hand, target],
  };
}

/**
 * Returns a card from hand to the bottom of the deck.
 */
export function returnHandCardToBottom(
  state: TestHandState,
  instanceId: string
): TestHandState {
  const idx = state.hand.findIndex((item) => item.instanceId === instanceId);
  if (idx === -1) return state;
  const target = state.hand[idx];
  return {
    ...state,
    hand: state.hand.filter((_, i) => i !== idx),
    library: [...state.library, target],
  };
}

/**
 * Takes 1 damage from Life (moves the top Life card into hand).
 */
export function takeLifeCardToHand(state: TestHandState): TestHandState {
  const currentLife = state.life || [];
  if (currentLife.length === 0) return state;
  const [lostLife, ...remainingLife] = currentLife;
  return {
    ...state,
    life: remainingLife,
    hand: [...state.hand, lostLife],
  };
}

function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  if (k === 0 || k === n) return 1;
  const effectiveK = Math.min(k, n - k);
  let result = 1;
  for (let i = 1; i <= effectiveK; i++) {
    result = (result * (n - effectiveK + i)) / i;
  }
  return result;
}

/**
 * Exact hypergeometric probability of drawing at least 1 success in `sampleSize` draws
 * without replacement from a pool of size `populationSize` containing `successCount` targets.
 */
export function hypergeometricAtLeastOne(
  populationSize: number,
  successCount: number,
  sampleSize: number
): number {
  if (populationSize <= 0 || successCount <= 0 || sampleSize <= 0) return 0;
  if (successCount >= populationSize) return 1;
  const effectiveSample = Math.min(sampleSize, populationSize);
  const missCount = populationSize - successCount;
  if (missCount < effectiveSample) return 1;
  const pZero = choose(missCount, effectiveSample) / choose(populationSize, effectiveSample);
  return Math.max(0, Math.min(1, 1 - pZero));
}

/**
 * Computes exact hypergeometric opening hand probabilities for key turn-1 buckets and individual deck cards,
 * properly accounting for the 1 revealed Contract card removed before the 4-card draw.
 */
export function calculateOpeningHandProbabilities(
  entries: { card: BattleSpiritsCard; quantity: number }[],
  options?: {
    preferredContractId?: string | null;
    revealContract?: boolean;
    handSize?: number;
  }
): OpeningHandProbabilitySummary {
  const requestedHandSize = options?.handSize ?? 4;
  const shouldReveal = options?.revealContract ?? true;

  const pool = expandDeckInstances(entries);
  let revealedContractId: string | null = null;

  if (shouldReveal) {
    const preferredId = options?.preferredContractId;
    let contractIdx = preferredId
      ? pool.findIndex((item) => item.card.id === preferredId)
      : -1;
    if (contractIdx === -1) {
      contractIdx = pool.findIndex((item) => isContractCard(item.card));
    }
    if (contractIdx !== -1) {
      revealedContractId = pool[contractIdx].card.id;
      pool.splice(contractIdx, 1);
    }
  }

  const poolSize = pool.length;
  const handSize = Math.min(requestedHandSize, poolSize);

  let cost3OrLessCount = 0;
  let cost4OrLessCount = 0;
  let spiritOrUltimateCount = 0;
  let nexusCount = 0;
  let magicCount = 0;

  const groupedByCardId = new Map<
    string,
    { card: BattleSpiritsCard; quantityInPool: number }
  >();

  for (const item of pool) {
    const c = item.card;
    const numericCost = Number.isFinite(Number(c.cost)) ? Number(c.cost) : 99;
    if (numericCost <= 3) cost3OrLessCount++;
    if (numericCost <= 4) cost4OrLessCount++;
    if (c.type === 'Spirit' || c.type === 'Ultimate') spiritOrUltimateCount++;
    if (c.type === 'Nexus') nexusCount++;
    if (c.type === 'Magic') magicCount++;

    const existing = groupedByCardId.get(c.id);
    if (existing) {
      existing.quantityInPool += 1;
    } else {
      groupedByCardId.set(c.id, { card: c, quantityInPool: 1 });
    }
  }

  const perCardOdds: CardOpeningOdds[] = Array.from(groupedByCardId.values())
    .map((entry) => ({
      card: entry.card,
      quantityInPool: entry.quantityInPool,
      atLeastOneChance: hypergeometricAtLeastOne(
        poolSize,
        entry.quantityInPool,
        handSize
      ),
    }))
    .sort(
      (a, b) =>
        b.atLeastOneChance - a.atLeastOneChance ||
        (Number(a.card.cost) || 0) - (Number(b.card.cost) || 0) ||
        a.card.name.localeCompare(b.card.name)
    );

  return {
    poolSize,
    handSize,
    revealedContractRemoved: Boolean(revealedContractId),
    cost3OrLessChance: hypergeometricAtLeastOne(poolSize, cost3OrLessCount, handSize),
    cost4OrLessChance: hypergeometricAtLeastOne(poolSize, cost4OrLessCount, handSize),
    spiritOrUltimateChance: hypergeometricAtLeastOne(
      poolSize,
      spiritOrUltimateCount,
      handSize
    ),
    nexusChance: hypergeometricAtLeastOne(poolSize, nexusCount, handSize),
    magicChance: hypergeometricAtLeastOne(poolSize, magicCount, handSize),
    perCardOdds,
  };
}
