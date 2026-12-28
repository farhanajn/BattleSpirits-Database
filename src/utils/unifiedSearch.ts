import type { BattleSpiritsCard, FormatFilter, ProductSet } from '../types/card.ts';
import {
  matchesIndexedSetQuery,
  naturalCompareSetCodes,
  normalizeSetIdentifier,
  type IndexedSetDirectory,
} from './setMetadataSync.ts';
import {
  getCardMemberSetCodes,
  matchesFormatFilter,
  resolveSearchSetIntent,
} from './cardFilterNormalization.ts';
import { computeCanonicalSetReleaseRank } from './setChronology.ts';

export const UNIFIED_SEARCH_PLACEHOLDER =
  'Search cards, IDs, families, keywords, effects, set codes, or set names...';

export type UnifiedSetMatchReason =
  | 'exact_code'
  | 'exact_name'
  | 'code_prefix'
  | 'name_phrase'
  | 'name_token'
  | 'metadata';

export interface UnifiedMatchedSet {
  set: ProductSet;
  cardCount: number;
  hasStaticCards: boolean;
  matchReason: UnifiedSetMatchReason;
  score: number;
}

export interface UnifiedSetMatchOptions {
  format?: FormatFilter;
  knownSetCodes?: Set<string>;
  cardCountsBySetCode?: Map<string, number>;
  limit?: number;
}

const CARD_ID_OR_NUMBER_QUERY_RE =
  /^[A-Z0-9]{1,8}-[A-Z0-9()]+(?:-[A-Z0-9()]+){0,3}$/i;

/**
 * Preserves legacy URL deep links that used `?setq=...`.
 * - `?setq=BS75` (no `?q=`) folds into the unified `search` field.
 * - `?setq=BS75&q=Dragon` preserves both so no deep-link constraint is lost.
 */
export function parseUnifiedSearchUrlParams(params: URLSearchParams): {
  search: string;
  setQuery: string;
} {
  const rawSearch = params.get('q') || '';
  const rawSetQuery = params.get('setq') || '';
  if (!rawSearch && rawSetQuery) {
    return { search: rawSetQuery, setQuery: '' };
  }
  return { search: rawSearch, setQuery: rawSetQuery };
}

/**
 * Counts offline/static catalog cards per normalized set code, including the
 * TOKENS and REVIVAL virtual hubs (matching CatalogMenuView aggregation).
 */
export function computeCardCountsBySetCode(
  cards: readonly BattleSpiritsCard[]
): Map<string, number> {
  const counts = new Map<string, number>();
  const seenIdsBySet = new Map<string, Set<string>>();
  let tokenCount = 0;
  let revivalCount = 0;

  for (const card of cards) {
    if (card.isToken === true) tokenCount++;
    if (card.isRevival === true) revivalCount++;

    const memberCodes = getCardMemberSetCodes(card);
    const dedupeKey = card.id || '';
    for (const code of memberCodes) {
      if (dedupeKey) {
        let seen = seenIdsBySet.get(code);
        if (!seen) {
          seen = new Set<string>();
          seenIdsBySet.set(code, seen);
        }
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
      }
      counts.set(code, (counts.get(code) || 0) + 1);
    }
  }

  counts.set('TOKENS', tokenCount);
  counts.set('REVIVAL', revivalCount);
  return counts;
}

function normalizePhraseForSetMatch(raw: string): string {
  return (raw || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u2010-\u2015\u2212:–—]+/g, ' ')
    .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9faf\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasPhraseBoundary(hayPhrase: string, needlePhrase: string): boolean {
  if (!hayPhrase || !needlePhrase) return false;
  return hayPhrase === needlePhrase || ` ${hayPhrase} `.includes(` ${needlePhrase} `);
}

/**
 * Matches expansions/sets for the unified global search bar without breaking
 * exact card ID / printed card number queries (e.g. `BS09-X35`, `BS77-001`).
 */
export function matchSetsForUnifiedQuery(
  rawQuery: string,
  indexedSetDirectory: IndexedSetDirectory,
  options: UnifiedSetMatchOptions = {}
): UnifiedMatchedSet[] {
  const trimmed = (rawQuery || '').trim();
  if (!trimmed) return [];

  const strippedPrefix = trimmed.replace(/^set\s+/i, '').trim();
  if (!strippedPrefix) return [];

  const format: FormatFilter = options.format || 'All';
  const knownSetCodes = options.knownSetCodes || (() => {
    const set = new Set<string>(['TOKENS', 'REVIVAL']);
    for (const code of indexedSetDirectory.byCode.keys()) {
      set.add(code);
    }
    return set;
  })();

  const qLower = strippedPrefix.toLowerCase();
  const qCompact = qLower.replace(/[\s-]+/g, '');
  const qCompactUpper = qCompact.toUpperCase();
  const qPhrase = normalizePhraseForSetMatch(strippedPrefix);
  const qTokens = qPhrase ? qPhrase.split(' ').filter(Boolean) : [];
  const normalizedQueryCode = normalizeSetIdentifier(strippedPrefix);

  const setIntent = resolveSearchSetIntent(
    trimmed,
    knownSetCodes,
    indexedSetDirectory.numericSetCodes
  );

  // Allow 1-char queries only when they explicitly resolve as a numeric set intent (e.g. "9" or "set 9")
  if (strippedPrefix.length < 2 && !setIntent) {
    return [];
  }

  // Guard: exact card numbers / card IDs (e.g. BS09-X35, BS77-001, 26RBS01-001) should not
  // emit unrelated set matches unless the query itself is an actual known set code (e.g. RP26-STD).
  const isKnownExactSetCode = Boolean(
    normalizedQueryCode && indexedSetDirectory.byCode.has(normalizedQueryCode)
  );
  if (!isKnownExactSetCode && !setIntent && CARD_ID_OR_NUMBER_QUERY_RE.test(strippedPrefix)) {
    return [];
  }

  const cardCounts = options.cardCountsBySetCode;
  const totalSets = indexedSetDirectory.sets.length;
  const seenCodes = new Set<string>();
  const matches: (UnifiedMatchedSet & { releaseRank: number })[] = [];

  for (let idx = 0; idx < indexedSetDirectory.sets.length; idx++) {
    const set = indexedSetDirectory.sets[idx];
    const codeNorm = normalizeSetIdentifier(set.setCode) || set.setCode.trim().toUpperCase();
    if (!codeNorm || codeNorm === 'BSS01' || seenCodes.has(codeNorm)) continue;

    // Skip synthetic filter pseudo-sets unless explicitly typed by exact code
    if (
      (codeNorm === 'TOKENS' || codeNorm === 'REVIVAL') &&
      normalizedQueryCode !== codeNorm &&
      qCompactUpper !== codeNorm
    ) {
      continue;
    }

    if (!matchesFormatFilter(set.formats, format)) continue;

    const codeCompactUpper = codeNorm.replace(/[\s-]+/g, '').toUpperCase();
    const namePhrase = normalizePhraseForSetMatch(set.name || '');
    const nameTokens = namePhrase ? namePhrase.split(' ').filter(Boolean) : [];

    let matchReason: UnifiedSetMatchReason | null = null;
    let score = 0;

    if (
      codeNorm === normalizedQueryCode ||
      codeCompactUpper === qCompactUpper ||
      (setIntent?.exactSetCode &&
        normalizeSetIdentifier(setIntent.exactSetCode) === codeNorm)
    ) {
      matchReason = 'exact_code';
      score = 1000;
    } else if (namePhrase && qPhrase && namePhrase === qPhrase) {
      matchReason = 'exact_name';
      score = 920;
    } else if (
      setIntent?.rawDigits &&
      (codeNorm === setIntent.rawDigits.toUpperCase() ||
        (setIntent.paddedSetNum &&
          new RegExp(`(?:^|[^0-9])${setIntent.paddedSetNum}$`, 'i').test(codeNorm)))
    ) {
      matchReason = 'code_prefix';
      score = codeNorm === setIntent.rawDigits.toUpperCase() ? 980 : 840;
    } else if (
      qCompactUpper.length >= 2 &&
      /^[A-Z0-9]+$/.test(qCompactUpper) &&
      /\d/.test(qCompactUpper) &&
      codeCompactUpper.startsWith(qCompactUpper)
    ) {
      matchReason = 'code_prefix';
      score = 860;
    } else if (
      qCompactUpper.length >= 3 &&
      /^(?:26R|BS|SD|CB|CBX|BSC|PB|PC|RP|PX)[A-Z0-9]*$/i.test(qCompactUpper) &&
      codeCompactUpper.startsWith(qCompactUpper)
    ) {
      matchReason = 'code_prefix';
      score = 820;
    } else if (
      namePhrase &&
      qPhrase &&
      qPhrase.length >= 2 &&
      hasPhraseBoundary(namePhrase, qPhrase)
    ) {
      matchReason = 'name_phrase';
      score = 760;
    } else if (
      qTokens.length > 0 &&
      qTokens.every((qt) =>
        nameTokens.some((nt) => nt === qt || (qt.length >= 3 && nt.startsWith(qt)))
      )
    ) {
      matchReason = 'name_token';
      score = 660;
    } else if (
      !setIntent &&
      qLower.length >= 3 &&
      matchesIndexedSetQuery(set, strippedPrefix, indexedSetDirectory.tokensByCode)
    ) {
      // Avoid noisy metadata hits from generic short fragments unless it actually matches tagline/jpName/blockLabel
      const metaHay = `${set.jpName || ''} ${set.tagline || ''} ${set.blockLabel || ''}`.toLowerCase();
      if (metaHay.includes(qLower) || (qCompact.length >= 3 && metaHay.replace(/[\s-]+/g, '').includes(qCompact))) {
        matchReason = 'metadata';
        score = 560;
      }
    }

    if (!matchReason) continue;

    seenCodes.add(codeNorm);
    const cardCount = cardCounts ? cardCounts.get(codeNorm) || 0 : 0;
    const releaseRank = computeCanonicalSetReleaseRank(
      codeNorm,
      set,
      Math.max(0, totalSets - idx)
    );

    matches.push({
      set,
      cardCount,
      hasStaticCards: cardCount > 0,
      matchReason,
      score,
      releaseRank,
    });
  }

  matches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.hasStaticCards !== b.hasStaticCards) return a.hasStaticCards ? -1 : 1;
    if (b.releaseRank !== a.releaseRank) return b.releaseRank - a.releaseRank;
    return naturalCompareSetCodes(a.set.setCode, b.set.setCode);
  });

  const sliced =
    typeof options.limit === 'number' && options.limit > 0
      ? matches.slice(0, options.limit)
      : matches;

  return sliced.map(({ releaseRank: _releaseRank, ...rest }) => rest);
}
