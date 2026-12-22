import type { BattleSpiritsCard, CardRarity, GameFormat, ProductSet } from '../types/card.ts';
import {
  buildCompositeCardIdentityKey,
  getCardVersionVariantKey,
  isSyntheticCardNumber,
  resolveCanonicalIdentitySetCode,
} from './cardIdentity.ts';
import { normalizeCardColors, normalizeCardFamilies } from './cardFilterNormalization.ts';
import {
  isPlaceholderSetCode,
  isRevivalCard,
  isTokenCard,
  linkTenseiRebirthPairs,
  type TenseiLinkingResult,
} from './cardRules.ts';
import { normalizeCardNumber } from './decklistImport.ts';
import {
  compareCardPrintingChronology,
  resolveSetReleaseInfo,
} from './setChronology.ts';
import { normalizeSetIdentifier } from './setMetadataSync.ts';

export interface CardPrintingOption {
  card: BattleSpiritsCard;
  cardId: string;
  setCode: string;
  setName: string;
  cardNumber: string;
  rarity: CardRarity;
  formats: GameFormat[];
  isRevival: boolean;
  releaseDateLabel: string;
  releaseSortKey: number;
  isCanonicalOriginal: boolean;
}

export interface TenseiGroupPairInfo {
  pairKey: string;
  sideACanonical: BattleSpiritsCard;
  sideBCanonical: BattleSpiritsCard;
  sideAPrintings: CardPrintingOption[];
  sideBPrintings: CardPrintingOption[];
  /** Maps any confirmed Side A printing cardId -> corresponding Side B printing cardId. */
  sideBBySideACardId: Record<string, string>;
  /** Maps any confirmed Side B printing cardId -> corresponding Side A printing cardId. */
  sideABySideBCardId: Record<string, string>;
}

export interface ConsolidatedCardGroup {
  canonicalId: string;
  canonicalCard: BattleSpiritsCard;
  printings: CardPrintingOption[];
  printingIds: string[];
  setCodes: string[];
  cardNumbers: string[];
  tenseiPair?: TenseiGroupPairInfo;
}

export type UncertainReprintReason =
  | 'missing_or_unverified_effects'
  | 'incomplete_record_needs_review'
  | 'effect_wording_differs'
  | 'jp_name_mismatch'
  | 'stats_or_levels_differ'
  | 'families_differ'
  | 'same_set_different_card_number';

export interface UncertainReprintGroup {
  groupKey: string;
  name: string;
  reasons: UncertainReprintReason[];
  cards: BattleSpiritsCard[];
}

export interface ConsolidatedCatalogResult {
  consolidatedCards: BattleSpiritsCard[];
  groups: ConsolidatedCardGroup[];
  groupByCanonicalId: Record<string, ConsolidatedCardGroup>;
  groupByMemberId: Record<string, ConsolidatedCardGroup>;
  canonicalIdByMemberId: Record<string, string>;
  pairedCatalogCards: BattleSpiritsCard[];
  pairedCatalogGroups: ConsolidatedCardGroup[];
  pairedGroupByCanonicalId: Record<string, ConsolidatedCardGroup>;
  pairedGroupByMemberId: Record<string, ConsolidatedCardGroup>;
  pairedCanonicalIdByMemberId: Record<string, string>;
  tenseiLinking: TenseiLinkingResult;
  uncertainGroups: UncertainReprintGroup[];
  stats: {
    totalInputCards: number;
    consolidatedResultCount: number;
    pairedCatalogCount: number;
    confirmedGroupCount: number;
    consolidatedReprintMembersCount: number;
    uncertainGroupCount: number;
    tenseiConfirmedPairCount: number;
    tenseiUncertainCandidateCount: number;
  };
}

export function normalizeReprintBaseName(rawName: string): string {
  return (rawName || '')
    .normalize('NFKC')
    .replace(/[\u2018\u2019`´＇]/g, "'")
    .replace(/[\u201C\u201D＂]/g, '"')
    .replace(/\s*[\[(]\s*(?:Revival|RV)\s*[\])]\s*/gi, ' ')
    .replace(/\s*(?:\((?:[A-Z0-9]+-[A-Z0-9]+(?:\s*[\[(][AB][\])])?|[AB])\)|\[[AB]\])\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function normalizeJpNameForComparison(rawJp: string): string {
  return (rawJp || '')
    .normalize('NFKC')
    .replace(/\s*[（(]?(?:リバイバル|revival)[)）]?\s*/gi, '')
    .replace(/[\s・･\-ー]+/g, '')
    .trim()
    .toLowerCase();
}

export function normalizeEffectTextForComparison(rawText: string): string {
  return (rawText || '')
    .normalize('NFKC')
    .replace(/[\u2018\u2019`´＇]/g, "'")
    .replace(/[\u201C\u201D＂]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\[(Soul Core)\]\(\1\)/gi, '(Soul Core)')
    .replace(/\[LV\s*(\d+)\s*\]\s*\[LV\s*(\d+)\s*\](?:\s*\[LV\s*(\d+)\s*\])?/gi, (_, a, b, c) =>
      c ? `[lv${a}][lv${b}][lv${c}]` : `[lv${a}][lv${b}]`
    )
    .replace(/\(Lv\.?\s*(\d+)\s*[-~–]\s*(\d+)\)/gi, '[lv$1-lv$2]')
    .replace(/\[([a-z0-9\s/+-]+)\]/gi, '[$1]')
    .replace(/[.:;]+(?=\s|$)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function getNormalizedEffectsList(card: BattleSpiritsCard): Array<{ timing: string; text: string }> {
  return (Array.isArray(card.effects) ? card.effects : [])
    .map((eff) => ({
      timing: normalizeEffectTextForComparison(eff.timing || ''),
      text: normalizeEffectTextForComparison(eff.text || ''),
    }))
    .filter((eff) => Boolean(eff.timing || eff.text));
}

function haveEquivalentEffects(a: BattleSpiritsCard, b: BattleSpiritsCard): {
  equivalent: boolean;
  reason?: UncertainReprintReason;
} {
  const aNeedsReview = Boolean(
    a.needsManualReview || a.completionStatus === 'needs_review' || a.completionStatus === 'incomplete'
  );
  const bNeedsReview = Boolean(
    b.needsManualReview || b.completionStatus === 'needs_review' || b.completionStatus === 'incomplete'
  );
  if (aNeedsReview || bNeedsReview) {
    return { equivalent: false, reason: 'incomplete_record_needs_review' };
  }

  const effA = getNormalizedEffectsList(a);
  const effB = getNormalizedEffectsList(b);
  const aVanilla = effA.length === 0 && a.effectStatus === 'no_printed_effect';
  const bVanilla = effB.length === 0 && b.effectStatus === 'no_printed_effect';

  if (aVanilla && bVanilla) {
    return { equivalent: true };
  }

  if (effA.length === 0 || effB.length === 0) {
    return { equivalent: false, reason: 'missing_or_unverified_effects' };
  }

  if (effA.length === effB.length) {
    const exactBlockMatch = effA.every(
      (ea, idx) => ea.timing === effB[idx].timing && ea.text === effB[idx].text
    );
    if (exactBlockMatch) {
      return { equivalent: true };
    }
  }

  // Fallback: compare concatenated normalized timing+text when a single effect split differently across parser revisions
  const joinedA = effA.map((e) => `${e.timing} ${e.text}`.trim()).join(' | ');
  const joinedB = effB.map((e) => `${e.timing} ${e.text}`.trim()).join(' | ');
  if (joinedA === joinedB) {
    return { equivalent: true };
  }

  // Compare pure effect body texts if timing header wording varies only trivially (e.g. "[When Summoned]" vs "When Summoned")
  const textOnlyA = effA.map((e) => `${e.timing} ${e.text}`.replace(/[\[\]()]/g, '').replace(/\s+/g, ' ').trim()).join(' ');
  const textOnlyB = effB.map((e) => `${e.timing} ${e.text}`.replace(/[\[\]()]/g, '').replace(/\s+/g, ' ').trim()).join(' ');
  if (textOnlyA === textOnlyB && textOnlyA.length > 0) {
    return { equivalent: true };
  }

  return { equivalent: false, reason: 'effect_wording_differs' };
}

function serializeSymbolRecord(rec?: Partial<Record<string, number>>): string {
  if (!rec) return '';
  return Object.entries(rec)
    .filter(([, count]) => typeof count === 'number' && count > 0)
    .sort(([kA], [kB]) => kA.localeCompare(kB))
    .map(([k, v]) => `${k}:${v}`)
    .join(',');
}

function serializeLevels(levels?: BattleSpiritsCard['levels']): string {
  if (!Array.isArray(levels) || levels.length === 0) return '';
  return levels
    .map((l) => `${l.level}:${l.cores}:${l.bp}`)
    .sort()
    .join('|');
}

export interface GameplayEquivalenceResult {
  classification: 'confirmed_reprint' | 'uncertain_review' | 'distinct_card';
  reasons: UncertainReprintReason[];
}

/**
 * Evaluates whether two Battle Spirits card records are genuinely identical gameplay reprints.
 * Strictly separates distinct versions (Revival/Original, Token, Side A/B, stat remakes, wording changes)
 * and flags uncertain or incomplete pairs instead of blindly merging.
 */
function getCardStrictVariantSignature(card: BattleSpiritsCard): string {
  let ver = getCardVersionVariantKey(card);
  const numUpper = (card.cardNumber || '')
    .normalize('NFKC')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
  if (/(?:\(A\)|\[A\])$/.test(numUpper) && !ver.includes('side-a')) {
    ver = `${ver}:side-a`;
  } else if (/(?:\(B\)|\[B\])$/.test(numUpper) && !ver.includes('side-b')) {
    ver = `${ver}:side-b`;
  }
  return ver;
}

function compactTenseiBaseNumber(raw?: string): string {
  return (raw || '')
    .normalize('NFKC')
    .trim()
    .toUpperCase()
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s*-\s*/g, '-')
    .replace(/\s+/g, '')
    .replace(/\([AB]\)$|\[[AB]\]$/i, '')
    .replace(/-0+(\d)/g, '-$1');
}

interface CardConsolidationMemo {
  compositeKey?: string;
  baseName?: string;
  sig?: string;
  colors?: string;
  isSynthetic?: boolean;
  compBase?: string;
  setCode?: string;
  cardNumberNorm?: string;
  jpNameNorm?: string;
  reductionKey?: string;
  symbolsKey?: string;
  levelsKey?: string;
  braveCondNorm?: string;
  summonCondNorm?: string;
  familiesKey?: string;
  effectsList?: Array<{ timing: string; text: string }>;
  effectsJoined?: string;
  effectsTextOnly?: string;
}

type ConsolidationMemoMap = Map<BattleSpiritsCard, CardConsolidationMemo>;

function getCardMemo(memoMap: ConsolidationMemoMap | undefined, card: BattleSpiritsCard): CardConsolidationMemo | undefined {
  if (!memoMap) return undefined;
  let memo = memoMap.get(card);
  if (!memo) {
    memo = {};
    memoMap.set(card, memo);
  }
  return memo;
}

function memoBaseName(card: BattleSpiritsCard, memo?: CardConsolidationMemo): string {
  if (memo && memo.baseName !== undefined) return memo.baseName;
  const val = normalizeReprintBaseName(card.name);
  if (memo) memo.baseName = val;
  return val;
}

function memoSig(card: BattleSpiritsCard, memo?: CardConsolidationMemo): string {
  if (memo && memo.sig !== undefined) return memo.sig;
  const val = getCardStrictVariantSignature(card);
  if (memo) memo.sig = val;
  return val;
}

function memoColors(card: BattleSpiritsCard, memo?: CardConsolidationMemo): string {
  if (memo && memo.colors !== undefined) return memo.colors;
  const val = normalizeCardColors(card).join('/');
  if (memo) memo.colors = val;
  return val;
}

function memoIsSynthetic(card: BattleSpiritsCard, memo?: CardConsolidationMemo): boolean {
  if (memo && memo.isSynthetic !== undefined) return memo.isSynthetic;
  const val = isSyntheticCardNumber(card.cardNumber);
  if (memo) memo.isSynthetic = val;
  return val;
}

function memoCompBase(card: BattleSpiritsCard, memo?: CardConsolidationMemo): string {
  if (memo && memo.compBase !== undefined) return memo.compBase;
  const val = memoIsSynthetic(card, memo) ? '' : compactTenseiBaseNumber(card.cardNumber);
  if (memo) memo.compBase = val;
  return val;
}

function memoCompositeKey(card: BattleSpiritsCard, memo?: CardConsolidationMemo): string {
  if (memo && memo.compositeKey !== undefined) return memo.compositeKey;
  const val = buildCompositeCardIdentityKey(card);
  if (memo) memo.compositeKey = val;
  return val;
}

function haveEquivalentEffectsMemo(
  a: BattleSpiritsCard,
  b: BattleSpiritsCard,
  memoA?: CardConsolidationMemo,
  memoB?: CardConsolidationMemo
): {
  equivalent: boolean;
  reason?: UncertainReprintReason;
} {
  const aNeedsReview = Boolean(
    a.needsManualReview || a.completionStatus === 'needs_review' || a.completionStatus === 'incomplete'
  );
  const bNeedsReview = Boolean(
    b.needsManualReview || b.completionStatus === 'needs_review' || b.completionStatus === 'incomplete'
  );
  if (aNeedsReview || bNeedsReview) {
    return { equivalent: false, reason: 'incomplete_record_needs_review' };
  }

  let effA = memoA?.effectsList;
  if (!effA) {
    effA = getNormalizedEffectsList(a);
    if (memoA) memoA.effectsList = effA;
  }
  let effB = memoB?.effectsList;
  if (!effB) {
    effB = getNormalizedEffectsList(b);
    if (memoB) memoB.effectsList = effB;
  }
  const aVanilla = effA.length === 0 && a.effectStatus === 'no_printed_effect';
  const bVanilla = effB.length === 0 && b.effectStatus === 'no_printed_effect';

  if (aVanilla && bVanilla) {
    return { equivalent: true };
  }

  if (effA.length === 0 || effB.length === 0) {
    return { equivalent: false, reason: 'missing_or_unverified_effects' };
  }

  if (effA.length === effB.length) {
    const exactBlockMatch = effA.every(
      (ea, idx) => ea.timing === effB![idx].timing && ea.text === effB![idx].text
    );
    if (exactBlockMatch) {
      return { equivalent: true };
    }
  }

  let joinedA = memoA?.effectsJoined;
  if (joinedA === undefined) {
    joinedA = effA.map((e) => `${e.timing} ${e.text}`.trim()).join(' | ');
    if (memoA) memoA.effectsJoined = joinedA;
  }
  let joinedB = memoB?.effectsJoined;
  if (joinedB === undefined) {
    joinedB = effB.map((e) => `${e.timing} ${e.text}`.trim()).join(' | ');
    if (memoB) memoB.effectsJoined = joinedB;
  }
  if (joinedA === joinedB) {
    return { equivalent: true };
  }

  let textOnlyA = memoA?.effectsTextOnly;
  if (textOnlyA === undefined) {
    textOnlyA = effA.map((e) => `${e.timing} ${e.text}`.replace(/[\[\]()]/g, '').replace(/\s+/g, ' ').trim()).join(' ');
    if (memoA) memoA.effectsTextOnly = textOnlyA;
  }
  let textOnlyB = memoB?.effectsTextOnly;
  if (textOnlyB === undefined) {
    textOnlyB = effB.map((e) => `${e.timing} ${e.text}`.replace(/[\[\]()]/g, '').replace(/\s+/g, ' ').trim()).join(' ');
    if (memoB) memoB.effectsTextOnly = textOnlyB;
  }
  if (textOnlyA === textOnlyB && textOnlyA.length > 0) {
    return { equivalent: true };
  }

  return { equivalent: false, reason: 'effect_wording_differs' };
}

function compareGameplayEquivalenceInternal(
  a: BattleSpiritsCard,
  b: BattleSpiritsCard,
  memoMap?: ConsolidationMemoMap
): GameplayEquivalenceResult {
  const memoA = getCardMemo(memoMap, a);
  const memoB = getCardMemo(memoMap, b);
  // Never consolidate distinct versions or distinct card variants
  if (isRevivalCard(a) !== isRevivalCard(b)) {
    return { classification: 'distinct_card', reasons: [] };
  }
  if (isTokenCard(a) !== isTokenCard(b)) {
    return { classification: 'distinct_card', reasons: [] };
  }
  const sigA = memoSig(a, memoA);
  const sigB = memoSig(b, memoB);
  if (sigA !== sigB) {
    // Allow a bare-number promo/box reprint (e.g. PB34 BS55-TCP06) to consolidate with its
    // explicit Side-A canonical counterpart (e.g. BS55 BS55-TCP06(A)) when base cardNumber matches.
    const baseTenseiNumA = memoCompBase(a, memoA);
    const baseTenseiNumB = memoCompBase(b, memoB);
    const sameNonSidePrefix = sigA.replace(/:side-a$/, '') === sigB.replace(/:side-a$/, '');
    const compatibleBareSideA =
      sameNonSidePrefix &&
      Boolean(baseTenseiNumA) &&
      baseTenseiNumA === baseTenseiNumB &&
      ((sigA.endsWith(':side-a') && !sigB.includes('side-')) ||
        (sigB.endsWith(':side-a') && !sigA.includes('side-')));
    if (!compatibleBareSideA) {
      return { classification: 'distinct_card', reasons: [] };
    }
  }

  // Must share normalized base name
  if (memoBaseName(a, memoA) !== memoBaseName(b, memoB)) {
    return { classification: 'distinct_card', reasons: [] };
  }

  // Fundamental card identity mismatch (different cost / type / colors) = distinct cards
  if (a.type !== b.type || a.cost !== b.cost) {
    return { classification: 'distinct_card', reasons: [] };
  }
  const colorsA = memoColors(a, memoA);
  const colorsB = memoColors(b, memoB);
  if (colorsA !== colorsB) {
    return { classification: 'distinct_card', reasons: [] };
  }

  const reasons: UncertainReprintReason[] = [];

  // Same canonical set + distinct real card numbers (e.g. bundled Wiki vs set table mismatch) -> keep separate & flag
  let setA = memoA?.setCode;
  if (setA === undefined) {
    setA = resolveCanonicalIdentitySetCode(a);
    if (memoA) memoA.setCode = setA;
  }
  let setB = memoB?.setCode;
  if (setB === undefined) {
    setB = resolveCanonicalIdentitySetCode(b);
    if (memoB) memoB.setCode = setB;
  }
  let numA = memoA?.cardNumberNorm;
  if (numA === undefined) {
    numA = normalizeCardNumber(a.cardNumber || '');
    if (memoA) memoA.cardNumberNorm = numA;
  }
  let numB = memoB?.cardNumberNorm;
  if (numB === undefined) {
    numB = normalizeCardNumber(b.cardNumber || '');
    if (memoB) memoB.cardNumberNorm = numB;
  }
  const synA = memoIsSynthetic(a, memoA);
  const synB = memoIsSynthetic(b, memoB);
  const bothRealNums = !synA && !synB;
  if (bothRealNums && setA && setB && setA === setB && numA !== numB) {
    reasons.push('same_set_different_card_number');
  }

  // Check Japanese name if both populated (prevents false merges like Burst Wall vs Zekkou Hyojun)
  let jpA = memoA?.jpNameNorm;
  if (jpA === undefined) {
    jpA = normalizeJpNameForComparison(a.jpName || '');
    if (memoA) memoA.jpNameNorm = jpA;
  }
  let jpB = memoB?.jpNameNorm;
  if (jpB === undefined) {
    jpB = normalizeJpNameForComparison(b.jpName || '');
    if (memoB) memoB.jpNameNorm = jpB;
  }
  if (jpA && jpB && jpA !== jpB) {
    reasons.push('jp_name_mismatch');
  }

  // Check levels, reductions, symbols, brave stats, summon condition
  let redA = memoA?.reductionKey;
  if (redA === undefined) {
    redA = serializeSymbolRecord(a.reduction);
    if (memoA) memoA.reductionKey = redA;
  }
  let redB = memoB?.reductionKey;
  if (redB === undefined) {
    redB = serializeSymbolRecord(b.reduction);
    if (memoB) memoB.reductionKey = redB;
  }
  let symA = memoA?.symbolsKey;
  if (symA === undefined) {
    symA = serializeSymbolRecord(a.symbols);
    if (memoA) memoA.symbolsKey = symA;
  }
  let symB = memoB?.symbolsKey;
  if (symB === undefined) {
    symB = serializeSymbolRecord(b.symbols);
    if (memoB) memoB.symbolsKey = symB;
  }
  let lvlA = memoA?.levelsKey;
  if (lvlA === undefined) {
    lvlA = serializeLevels(a.levels);
    if (memoA) memoA.levelsKey = lvlA;
  }
  let lvlB = memoB?.levelsKey;
  if (lvlB === undefined) {
    lvlB = serializeLevels(b.levels);
    if (memoB) memoB.levelsKey = lvlB;
  }
  let brA = memoA?.braveCondNorm;
  if (brA === undefined) {
    brA = normalizeEffectTextForComparison(a.braveCondition || '');
    if (memoA) memoA.braveCondNorm = brA;
  }
  let brB = memoB?.braveCondNorm;
  if (brB === undefined) {
    brB = normalizeEffectTextForComparison(b.braveCondition || '');
    if (memoB) memoB.braveCondNorm = brB;
  }
  let scA = memoA?.summonCondNorm;
  if (scA === undefined) {
    scA = normalizeEffectTextForComparison(a.summonCondition || '');
    if (memoA) memoA.summonCondNorm = scA;
  }
  let scB = memoB?.summonCondNorm;
  if (scB === undefined) {
    scB = normalizeEffectTextForComparison(b.summonCondition || '');
    if (memoB) memoB.summonCondNorm = scB;
  }
  const statsMatch =
    redA === redB &&
    symA === symB &&
    lvlA === lvlB &&
    (a.braveBonusBp ?? null) === (b.braveBonusBp ?? null) &&
    brA === brB &&
    scA === scB;

  let famsA = memoA?.familiesKey;
  if (famsA === undefined) {
    famsA = normalizeCardFamilies(a.families).sort().join('|').toLowerCase();
    if (memoA) memoA.familiesKey = famsA;
  }
  let famsB = memoB?.familiesKey;
  if (famsB === undefined) {
    famsB = normalizeCardFamilies(b.families).sort().join('|').toLowerCase();
    if (memoB) memoB.familiesKey = famsB;
  }
  const familiesMatch = famsA === famsB;

  const effectCheck = haveEquivalentEffectsMemo(a, b, memoA, memoB);

  // Remade card with different levels AND different families AND different effects -> distinctly different gameplay card (e.g. Siegwurm SD01 vs RP26-STD)
  if (!statsMatch && !familiesMatch && !effectCheck.equivalent && effectCheck.reason === 'effect_wording_differs') {
    return { classification: 'distinct_card', reasons: [] };
  }

  if (!statsMatch) {
    reasons.push('stats_or_levels_differ');
  }
  if (!familiesMatch) {
    reasons.push('families_differ');
  }
  if (!effectCheck.equivalent && effectCheck.reason) {
    reasons.push(effectCheck.reason);
  }

  if (reasons.length > 0) {
    return { classification: 'uncertain_review', reasons };
  }

  // Require both records to represent real distinct printings (synthetic numbers without distinct sets aren't reliable reprints)
  const samePrintingIdentity = memoCompositeKey(a, memoA) === memoCompositeKey(b, memoB);
  if (samePrintingIdentity) {
    return { classification: 'confirmed_reprint', reasons: [] };
  }

  if (synA && synB && setA === setB) {
    return { classification: 'uncertain_review', reasons: ['incomplete_record_needs_review'] };
  }

  return { classification: 'confirmed_reprint', reasons: [] };
}

export function compareGameplayEquivalence(
  a: BattleSpiritsCard,
  b: BattleSpiritsCard
): GameplayEquivalenceResult {
  return compareGameplayEquivalenceInternal(a, b);
}

function buildPrintingOption(
  card: BattleSpiritsCard,
  isCanonicalOriginal: boolean,
  setLookupByCode: Map<string, ProductSet>
): CardPrintingOption {
  const explicitNormSet = normalizeSetIdentifier(card.setCode || '');
  const normSet =
    resolveCanonicalIdentitySetCode(card) ||
    (!isPlaceholderSetCode(explicitNormSet) ? explicitNormSet : '') ||
    'WIKI';
  const matchedSet = setLookupByCode.get(normSet);
  const rel = resolveSetReleaseInfo(normSet, matchedSet);
  const rawSetTrimmed = (card.setCode || '').trim();
  const displaySetCode = !isPlaceholderSetCode(rawSetTrimmed) ? rawSetTrimmed : normSet;

  return {
    card,
    cardId: card.id,
    setCode: displaySetCode,
    setName: card.setName?.trim() || matchedSet?.name || normSet,
    cardNumber: card.cardNumber?.trim() || 'WIKI',
    rarity: card.rarity || 'C',
    formats: Array.isArray(card.formats) && card.formats.length > 0 ? card.formats : ['Eternal'],
    isRevival: isRevivalCard(card),
    releaseDateLabel: rel.releaseDate,
    releaseSortKey: rel.sortKey,
    isCanonicalOriginal,
  };
}

/**
 * Consolidates identical gameplay reprints across sets into a single canonical group
 * sorted chronologically so the oldest official release is ALWAYS the canonical entry.
 * Uncertain, incomplete, Revival/Original, Token, Side-A/B, and mechanically altered cards
 * are never merged and uncertain clusters are surfaced in `uncertainGroups`.
 */
export function consolidateCatalogCards(
  cards: BattleSpiritsCard[],
  productSets: ProductSet[] = []
): ConsolidatedCatalogResult {
  const setLookupByCode = new Map<string, ProductSet>();
  for (const s of productSets) {
    const norm = normalizeSetIdentifier(s.setCode || '') || s.setCode.trim().toUpperCase();
    if (norm) setLookupByCode.set(norm, s);
  }

  // Step 1: Remove only genuine same-card duplicate records (preferring more complete/repaired copy)
  const memoMap: ConsolidationMemoMap = new Map();
  const dedupedByComposite = new Map<string, BattleSpiritsCard>();
  const isMoreComplete = (incoming: BattleSpiritsCard, current: BattleSpiritsCard): boolean => {
    if (!current.isWikiLoaded && incoming.isWikiLoaded) return true;
    if (current.completionStatus !== 'complete' && incoming.completionStatus === 'complete') return true;
    if ((incoming.lastRepairedAt || '') > (current.lastRepairedAt || '')) return true;
    return false;
  };
  for (const card of cards) {
    if (!card || !card.id) continue;
    if (normalizeSetIdentifier(card.setCode || '') === 'BSS01') continue;
    const memo = getCardMemo(memoMap, card);
    const baseKey = memoCompositeKey(card, memo);
    const existing = dedupedByComposite.get(baseKey);
    if (!existing) {
      dedupedByComposite.set(baseKey, card);
      continue;
    }
    const existingMemo = getCardMemo(memoMap, existing);
    const sameCardConcept =
      memoBaseName(existing, existingMemo) === memoBaseName(card, memo) ||
      (existing.type === card.type && existing.cost === card.cost);
    if (sameCardConcept) {
      if (isMoreComplete(card, existing)) {
        dedupedByComposite.set(baseKey, card);
      }
    } else {
      const distinctKey = `${baseKey}|id:${card.id}`;
      const existingDistinct = dedupedByComposite.get(distinctKey);
      if (!existingDistinct || isMoreComplete(card, existingDistinct)) {
        dedupedByComposite.set(distinctKey, card);
      }
    }
  }
  // Step 1B: Enforce strict card.id uniqueness so no group or printings list can ever emit duplicate IDs
  const dedupedById = new Map<string, BattleSpiritsCard>();
  for (const card of dedupedByComposite.values()) {
    const existing = dedupedById.get(card.id);
    if (!existing || isMoreComplete(card, existing)) {
      dedupedById.set(card.id, card);
    }
  }
  const uniqueRecords = Array.from(dedupedById.values());

  // Step 2: Partition by coarse bucket (normalized base name + version variant + type + cost + colors)
  // Cards in different coarse buckets can never be identical reprints.
  // Pre-compute bucket fields once per card instead of normalizing twice across Side-A pre-index and bucketing.
  const sideABareMatchKeys = new Set<string>();
  const bucketFields: Array<{
    card: BattleSpiritsCard;
    baseName: string;
    ver: string;
    colors: string;
    isSynthetic: boolean;
    compBase: string;
  }> = new Array(uniqueRecords.length);

  for (let i = 0; i < uniqueRecords.length; i++) {
    const card = uniqueRecords[i];
    const memo = getCardMemo(memoMap, card);
    const baseName = normalizeReprintBaseName(card.name || card.id);
    if (memo && card.name) memo.baseName = baseName;
    const ver = memoSig(card, memo);
    const colors = memoColors(card, memo);
    const isSynthetic = memoIsSynthetic(card, memo);
    const compBase = isSynthetic ? '' : memoCompBase(card, memo);
    bucketFields[i] = { card, baseName, ver, colors, isSynthetic, compBase };
    if (ver.endsWith(':side-a') && compBase) {
      sideABareMatchKeys.add(
        `${compBase}|${baseName}|${ver.replace(/:side-a$/, '')}|${card.type}|${card.cost}|${colors}`
      );
    }
  }

  const coarseBuckets = new Map<string, BattleSpiritsCard[]>();
  for (let i = 0; i < bucketFields.length; i++) {
    const entry = bucketFields[i];
    let ver = entry.ver;
    if (!ver.includes('side-') && entry.compBase) {
      const bareLookupKey = `${entry.compBase}|${entry.baseName}|${ver}|${entry.card.type}|${entry.card.cost}|${entry.colors}`;
      if (sideABareMatchKeys.has(bareLookupKey)) {
        ver = `${ver}:side-a`;
      }
    }
    const bucketKey = `${entry.baseName}|${ver}|${entry.card.type}|${entry.card.cost}|${entry.colors}`;
    const arr = coarseBuckets.get(bucketKey);
    if (arr) arr.push(entry.card);
    else coarseBuckets.set(bucketKey, [entry.card]);
  }

  const groups: ConsolidatedCardGroup[] = [];
  const collapsedMemberIdsByCanonicalId = new Map<string, string[]>();
  const uncertainGroups: UncertainReprintGroup[] = [];

  for (const [bucketKey, members] of coarseBuckets.entries()) {
    if (members.length === 1) {
      const only = members[0];
      const printing = buildPrintingOption(only, true, setLookupByCode);
      groups.push({
        canonicalId: only.id,
        canonicalCard: only,
        printings: [printing],
        printingIds: [only.id],
        setCodes: [printing.setCode],
        cardNumbers: [printing.cardNumber],
      });
      continue;
    }

    // Connected-component clustering for strictly confirmed identical reprints inside this bucket
    const visited = new Array<boolean>(members.length).fill(false);
    const confirmedClusters: BattleSpiritsCard[][] = [];
    const uncertainReasonsSet = new Set<UncertainReprintReason>();

    for (let i = 0; i < members.length; i++) {
      if (visited[i]) continue;
      const cluster = [members[i]];
      visited[i] = true;

      for (let j = i + 1; j < members.length; j++) {
        if (visited[j]) continue;
        // Require transitivity with all cluster members so inconsistent pairs can't bridge cleanly
        let allConfirmed = true;
        for (const existingMember of cluster) {
          const eq = compareGameplayEquivalenceInternal(existingMember, members[j], memoMap);
          if (eq.classification !== 'confirmed_reprint') {
            allConfirmed = false;
            if (eq.classification === 'uncertain_review') {
              for (const r of eq.reasons) uncertainReasonsSet.add(r);
            }
            break;
          }
        }
        if (allConfirmed) {
          cluster.push(members[j]);
          visited[j] = true;
        }
      }

      confirmedClusters.push(cluster);
    }

    if (uncertainReasonsSet.size > 0 && confirmedClusters.length > 1) {
      uncertainGroups.push({
        groupKey: bucketKey,
        name: members[0].name,
        reasons: Array.from(uncertainReasonsSet),
        cards: [...members].sort((a, b) =>
          compareCardPrintingChronology(a, b, setLookupByCode)
        ),
      });
    }

    for (const cluster of confirmedClusters) {
      const sortedMembers = [...cluster].sort((a, b) =>
        compareCardPrintingChronology(a, b, setLookupByCode)
      );
      const realSetCodesInCluster = new Set(
        sortedMembers
          .filter((card) => !isSyntheticCardNumber(card.cardNumber))
          .map((card) => resolveCanonicalIdentitySetCode(card) || normalizeSetIdentifier(card.setCode || ''))
          .filter(Boolean)
      );
      const displayMembers = sortedMembers.filter((card) => {
        if (!isSyntheticCardNumber(card.cardNumber)) return true;
        const cardSet = resolveCanonicalIdentitySetCode(card) || normalizeSetIdentifier(card.setCode || '');
        return !(cardSet && realSetCodesInCluster.has(cardSet));
      });
      const finalMembers = displayMembers.length > 0 ? displayMembers : sortedMembers;
      const canonicalCard = finalMembers[0];
      const printings = finalMembers.map((card, idx) =>
        buildPrintingOption(card, idx === 0, setLookupByCode)
      );
      collapsedMemberIdsByCanonicalId.set(
        canonicalCard.id,
        Array.from(new Set(sortedMembers.map((c) => c.id)))
      );
      groups.push({
        canonicalId: canonicalCard.id,
        canonicalCard,
        printings,
        printingIds: printings.map((p) => p.cardId),
        setCodes: Array.from(new Set(printings.map((p) => p.setCode))),
        cardNumbers: Array.from(new Set(printings.map((p) => p.cardNumber))),
      });
    }
  }

  const groupByCanonicalId: Record<string, ConsolidatedCardGroup> = {};
  const groupByMemberId: Record<string, ConsolidatedCardGroup> = {};
  const canonicalIdByMemberId: Record<string, string> = {};
  const consolidatedCards: BattleSpiritsCard[] = [];

  let confirmedGroupCount = 0;
  let consolidatedReprintMembersCount = 0;

  for (const group of groups) {
    consolidatedCards.push(group.canonicalCard);
    groupByCanonicalId[group.canonicalId] = group;
    if (group.printings.length > 1) {
      confirmedGroupCount++;
      consolidatedReprintMembersCount += group.printings.length - 1;
    }
    const allMemberIds =
      collapsedMemberIdsByCanonicalId.get(group.canonicalId) || group.printingIds;
    for (const memberId of allMemberIds) {
      groupByMemberId[memberId] = group;
      canonicalIdByMemberId[memberId] = group.canonicalId;
    }
  }

  // Step 3: Link confirmed Tensei / Rebirth Side A + Side B pairs into single paired catalog entries
  const tenseiLinking = linkTenseiRebirthPairs(uniqueRecords);
  const suppressedSideBGroupIds = new Set<string>();
  const claimedSideBGroupIds = new Set<string>();
  const pairedGroupById = new Map<string, ConsolidatedCardGroup>();
  const sideBGroupMemberIdsById = new Map<string, string[]>();

  for (const group of groups) {
    if (suppressedSideBGroupIds.has(group.canonicalId)) continue;

    const sideAPairMatches = group.printings
      .map((p) => ({
        printing: p,
        pair:
          tenseiLinking.sideByCardId[p.cardId] === 'A'
            ? tenseiLinking.pairByCardId[p.cardId]
            : undefined,
      }))
      .filter(
        (
          entry
        ): entry is {
          printing: CardPrintingOption;
          pair: NonNullable<typeof entry.pair>;
        } => Boolean(entry.pair)
      );

    if (sideAPairMatches.length === 0) continue;

    const primaryMatch =
      sideAPairMatches.find((m) => m.printing.cardId === group.canonicalId) ||
      sideAPairMatches[0];
    const sideBGroup = groupByMemberId[primaryMatch.pair.sideBCardId];
    if (!sideBGroup || sideBGroup.canonicalId === group.canonicalId) continue;
    if (claimedSideBGroupIds.has(sideBGroup.canonicalId)) continue;

    const sideBMemberSet = new Set(sideBGroup.printingIds);
    const allMatchSameSideBGroup = sideAPairMatches.every((m) =>
      sideBMemberSet.has(m.pair.sideBCardId)
    );
    if (!allMatchSameSideBGroup) continue;

    const sideBBySideACardId: Record<string, string> = {};
    const sideABySideBCardId: Record<string, string> = {};
    for (const m of sideAPairMatches) {
      sideBBySideACardId[m.pair.sideACardId] = m.pair.sideBCardId;
      sideABySideBCardId[m.pair.sideBCardId] = m.pair.sideACardId;
    }

    const tenseiPair: TenseiGroupPairInfo = {
      pairKey: primaryMatch.pair.pairKey,
      sideACanonical: group.canonicalCard,
      sideBCanonical: sideBGroup.canonicalCard,
      sideAPrintings: group.printings,
      sideBPrintings: sideBGroup.printings,
      sideBBySideACardId,
      sideABySideBCardId,
    };

    pairedGroupById.set(group.canonicalId, {
      ...group,
      tenseiPair,
    });
    const collapsedSideBMemberIds = collapsedMemberIdsByCanonicalId.get(sideBGroup.canonicalId);
    if (collapsedSideBMemberIds && collapsedSideBMemberIds.length > 0) {
      sideBGroupMemberIdsById.set(group.canonicalId, collapsedSideBMemberIds);
    }
    claimedSideBGroupIds.add(sideBGroup.canonicalId);
    suppressedSideBGroupIds.add(sideBGroup.canonicalId);
  }

  const pairedCatalogGroups: ConsolidatedCardGroup[] = [];
  const pairedCatalogCards: BattleSpiritsCard[] = [];
  const pairedGroupByCanonicalId: Record<string, ConsolidatedCardGroup> = {};
  const pairedGroupByMemberId: Record<string, ConsolidatedCardGroup> = {};
  const pairedCanonicalIdByMemberId: Record<string, string> = {};

  for (const group of groups) {
    if (suppressedSideBGroupIds.has(group.canonicalId)) continue;
    const resolvedGroup = pairedGroupById.get(group.canonicalId) || group;
    pairedCatalogGroups.push(resolvedGroup);
    pairedCatalogCards.push(resolvedGroup.canonicalCard);
    pairedGroupByCanonicalId[resolvedGroup.canonicalId] = resolvedGroup;

    const allMemberIds =
      collapsedMemberIdsByCanonicalId.get(resolvedGroup.canonicalId) || resolvedGroup.printingIds;
    for (const memberId of allMemberIds) {
      pairedGroupByMemberId[memberId] = resolvedGroup;
      pairedCanonicalIdByMemberId[memberId] = resolvedGroup.canonicalId;
    }
    if (resolvedGroup.tenseiPair) {
      const sideBMemberIds = sideBGroupMemberIdsById.get(resolvedGroup.canonicalId);
      for (const p of resolvedGroup.tenseiPair.sideBPrintings) {
        pairedGroupByMemberId[p.cardId] = resolvedGroup;
        pairedCanonicalIdByMemberId[p.cardId] = resolvedGroup.canonicalId;
      }
      if (sideBMemberIds) {
        for (const memberId of sideBMemberIds) {
          pairedGroupByMemberId[memberId] = resolvedGroup;
          pairedCanonicalIdByMemberId[memberId] = resolvedGroup.canonicalId;
        }
      }
    }
  }

  return {
    consolidatedCards,
    groups,
    groupByCanonicalId,
    groupByMemberId,
    canonicalIdByMemberId,
    pairedCatalogCards,
    pairedCatalogGroups,
    pairedGroupByCanonicalId,
    pairedGroupByMemberId,
    pairedCanonicalIdByMemberId,
    tenseiLinking,
    uncertainGroups,
    stats: {
      totalInputCards: uniqueRecords.length,
      consolidatedResultCount: consolidatedCards.length,
      pairedCatalogCount: pairedCatalogCards.length,
      confirmedGroupCount,
      consolidatedReprintMembersCount,
      uncertainGroupCount: uncertainGroups.length,
      tenseiConfirmedPairCount: tenseiLinking.stats.confirmedPairCount,
      tenseiUncertainCandidateCount: tenseiLinking.stats.uncertainCandidateCount,
    },
  };
}

/**
 * Consolidates live Wiki preview results (skipping cards already present in the local catalog)
 * so preview results also display clean consolidated entries rather than raw reprint duplicates.
 */
export function consolidateWikiPreviewCards(
  wikiCards: BattleSpiritsCard[],
  localCards: BattleSpiritsCard[],
  productSets: ProductSet[] = []
): ConsolidatedCatalogResult {
  const localIds = new Set(localCards.map((c) => c.id));
  const localCompositeKeys = new Set(
    localCards.map((c) => buildCompositeCardIdentityKey(c))
  );

  const unseen = wikiCards.filter((card) => {
    if (!card || !card.id) return false;
    if (localIds.has(card.id)) return false;
    const compKey = buildCompositeCardIdentityKey(card);
    if (localCompositeKeys.has(compKey)) return false;
    return true;
  });

  return consolidateCatalogCards(unseen, productSets);
}
