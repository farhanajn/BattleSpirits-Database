import type { BattleSpiritsCard, Deck, DeckEntry, GameFormat } from '../types/card.ts';
import type { SharedDeckEntryPayload } from './deckShare.ts';
import {
  areSameCardIdentity,
  buildCompositeCardIdentityKey,
  extractCardTenseiSideHint,
  isSyntheticCardNumber,
  resolveCanonicalIdentitySetCode,
  type CardIdentityInput,
} from './cardIdentity.ts';
import {
  getMaxCardCopies,
  isPlaceholderSetCode,
  isRevivalCard,
  isTokenCard,
} from './cardRules.ts';
import {
  compactCardNumber,
  normalizeCardName,
} from './decklistImport.ts';
import { normalizeReprintBaseName } from './reprintConsolidation.ts';
import { normalizeSetIdentifier } from './setMetadataSync.ts';

export interface ExpectedCardIdentity extends CardIdentityInput {
  cardNumber: string;
  name: string;
  setCode?: string;
  isRevival?: boolean;
  isToken?: boolean;
  tenseiSide?: 'A' | 'B';
}

export interface LegacyIdAliasEntry {
  legacyId: string;
  canonicalCardId: string;
  expectedIdentity: ExpectedCardIdentity;
  source?: 'bundled_cards' | 'public_cards_json' | 'preset_decks' | 'synthetic_fixture';
}

export interface DirectIdCollisionEntry {
  collidingId: string;
  canonicalCardId: string;
  canonicalIdentity: ExpectedCardIdentity;
  legacyTargetCardId?: string;
  legacyIdentity: ExpectedCardIdentity;
}

export interface DeckCardResolutionCatalog {
  cardsById: Record<string, BattleSpiritsCard>;
  allCards?: BattleSpiritsCard[];
  legacyIdAliases?: Record<string, LegacyIdAliasEntry>;
  collidingDirectIds?: Record<string, DirectIdCollisionEntry>;
}

export type DeckEntryResolutionSource =
  | 'direct_canonical'
  | 'legacy_alias'
  | 'shared_payload_verified';

export type DeckEntryAmbiguousReason =
  | 'direct_id_collision'
  | 'multiple_candidates';

export type DeckEntryUnresolvedReason =
  | 'missing_card_id'
  | 'dangling_alias'
  | 'identity_mismatch';

export type DeckEntryResolution =
  | {
      status: 'resolved';
      rawCardId: string;
      quantity: number;
      card: BattleSpiritsCard;
      canonicalCardId: string;
      resolutionSource: DeckEntryResolutionSource;
      wasAliased: boolean;
    }
  | {
      status: 'ambiguous';
      rawCardId: string;
      quantity: number;
      reason: DeckEntryAmbiguousReason;
      candidates: BattleSpiritsCard[];
    }
  | {
      status: 'unresolved';
      rawCardId: string;
      quantity: number;
      reason: DeckEntryUnresolvedReason;
      attemptedAliasTargetId?: string;
    };

export interface AggregatedResolvedDeckRow {
  canonicalCardId: string;
  card: BattleSpiritsCard;
  quantity: number;
  sourceCardIds: string[];
  hasLegacyAliasSource: boolean;
}

export interface ResolvedDeckSummary {
  rawTotalCards: number;
  resolvedTotalCards: number;
  unresolvedTotalCards: number;
  ambiguousTotalCards: number;
  rows: AggregatedResolvedDeckRow[];
  resolutions: DeckEntryResolution[];
  unresolvedEntries: Extract<DeckEntryResolution, { status: 'unresolved' }>[];
  ambiguousEntries: Extract<DeckEntryResolution, { status: 'ambiguous' }>[];
}

export interface DeckQtyUpdateResult {
  entries: DeckEntry[];
  changed: boolean;
  previousQty: number;
  nextQty: number;
  canonicalCardId?: string;
  maxCopies?: number;
  blockedReason?: 'token' | 'banned' | 'max_copies' | 'unresolved' | 'ambiguous' | 'invalid_card_id';
}

export type DeckCardFormatLegality = 'legal' | 'illegal' | 'unknown';

export function getVerifiedCardFormats(
  card?: Pick<BattleSpiritsCard, 'formats'> | null
): GameFormat[] {
  if (!card || !Array.isArray(card.formats)) return [];
  return card.formats.filter(
    (fmt): fmt is GameFormat => fmt === 'Standard' || fmt === 'Eternal'
  );
}

export function getCardFormatLegality(
  card: Pick<BattleSpiritsCard, 'formats'> | null | undefined,
  format: GameFormat
): DeckCardFormatLegality {
  const verifiedFormats = getVerifiedCardFormats(card);
  if (verifiedFormats.length === 0) {
    return 'unknown';
  }
  if (format === 'Eternal') {
    return verifiedFormats.includes('Eternal') || verifiedFormats.includes('Standard')
      ? 'legal'
      : 'unknown';
  }
  return verifiedFormats.includes('Standard') ? 'legal' : 'illegal';
}

export interface RemoveIllegalDeckCardsResult {
  entries: DeckEntry[];
  removedCount: number;
  clampedCount: number;
  preservedUnresolvedCount: number;
  preservedAmbiguousCount: number;
  preservedUnknownFormatCount: number;
}

export interface StripTokenEntriesResult {
  entries: DeckEntry[];
  strippedCount: number;
  preservedUnresolvedCount: number;
  preservedAmbiguousCount: number;
}

export interface SharedDeckEntryResolution {
  payload: SharedDeckEntryPayload;
  resolution: DeckEntryResolution;
}

export interface ResolvedSharedDeckResult {
  entries: SharedDeckEntryResolution[];
  summary: ResolvedDeckSummary;
  matchedEntries: SharedDeckEntryResolution[];
  unresolvedEntries: SharedDeckEntryResolution[];
  ambiguousEntries: SharedDeckEntryResolution[];
}

declare const PERSISTABLE_SHARED_DECK_BRAND: unique symbol;

export interface PersistableSharedDeckResult extends ResolvedSharedDeckResult {
  readonly [PERSISTABLE_SHARED_DECK_BRAND]: true;
}

const verifiedPersistableSharedResultStore = new WeakSet<object>();

export function isVerifiedPersistableSharedResult(
  value: unknown
): value is PersistableSharedDeckResult {
  return Boolean(
    value &&
      typeof value === 'object' &&
      verifiedPersistableSharedResultStore.has(value as object)
  );
}

function normalizeExpectedNameCompatibility(
  card: Pick<BattleSpiritsCard, 'name' | 'jpName' | 'aliases'>,
  expectedName?: string,
  expectedJpName?: string
): boolean {
  const cleanExpected = normalizeReprintBaseName(expectedName || '');
  if (cleanExpected && cleanExpected !== 'unknown card') {
    const cleanCard = normalizeReprintBaseName(card.name || '');
    if (cleanCard === cleanExpected) {
      return true;
    }
    if (
      Array.isArray(card.aliases) &&
      card.aliases.some((alias) => normalizeReprintBaseName(alias) === cleanExpected)
    ) {
      return true;
    }
    if (
      card.jpName &&
      normalizeCardName(card.jpName) === normalizeCardName(expectedName || '')
    ) {
      return true;
    }
    return false;
  }

  if (expectedJpName && card.jpName) {
    return normalizeCardName(card.jpName) === normalizeCardName(expectedJpName);
  }

  return true;
}

export function verifyCardMatchesExpectedIdentity(
  card: BattleSpiritsCard | undefined,
  expected: ExpectedCardIdentity
): boolean {
  if (!card) return false;

  if (!areSameCardIdentity(card, expected)) {
    return false;
  }

  if (expected.tenseiSide) {
    const actualSide = extractCardTenseiSideHint(card);
    if (actualSide !== expected.tenseiSide) {
      return false;
    }
  }

  if (typeof expected.isToken === 'boolean' && isTokenCard(card) !== expected.isToken) {
    return false;
  }

  if (typeof expected.isRevival === 'boolean' && isRevivalCard(card) !== expected.isRevival) {
    return false;
  }

  if (!normalizeExpectedNameCompatibility(card, expected.name, expected.jpName)) {
    return false;
  }

  return true;
}

function dedupeCardsById(cards: (BattleSpiritsCard | undefined)[]): BattleSpiritsCard[] {
  const seen = new Set<string>();
  const out: BattleSpiritsCard[] = [];
  for (const card of cards) {
    if (!card || !card.id || seen.has(card.id)) continue;
    seen.add(card.id);
    out.push(card);
  }
  return out;
}

function getAllCatalogCards(catalog: DeckCardResolutionCatalog): BattleSpiritsCard[] {
  if (Array.isArray(catalog.allCards)) {
    return catalog.allCards;
  }
  return Object.values(catalog.cardsById || {});
}

function sanitizePositiveQuantity(rawQty: number): number {
  const num = Number(rawQty);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.round(num));
}

export function resolveDeckEntryCard(
  entryOrCardId: DeckEntry | string,
  catalog: DeckCardResolutionCatalog
): DeckEntryResolution {
  const rawCardId =
    typeof entryOrCardId === 'string' ? entryOrCardId : String(entryOrCardId?.cardId || '');
  const quantity =
    typeof entryOrCardId === 'string' ? 1 : sanitizePositiveQuantity(entryOrCardId?.quantity ?? 0);

  const trimmedId = rawCardId.trim();
  if (!trimmedId) {
    return {
      status: 'unresolved',
      rawCardId,
      quantity,
      reason: 'missing_card_id',
    };
  }

  const cardsById = catalog.cardsById || {};
  const directCard = cardsById[trimmedId];
  const collisionEntry = catalog.collidingDirectIds?.[trimmedId];
  const aliasEntry = catalog.legacyIdAliases?.[trimmedId];

  // 1) Explicit collision record takes precedence and fails closed when canonical + legacy conflict
  if (collisionEntry) {
    const canonCandidateRaw = cardsById[collisionEntry.canonicalCardId] || directCard;
    const canonVerified = verifyCardMatchesExpectedIdentity(
      canonCandidateRaw,
      collisionEntry.canonicalIdentity
    )
      ? canonCandidateRaw
      : undefined;

    const legacyTargetId =
      collisionEntry.legacyTargetCardId || aliasEntry?.canonicalCardId || '';
    const legacyCandidateRaw = legacyTargetId ? cardsById[legacyTargetId] : undefined;
    const legacyVerified = verifyCardMatchesExpectedIdentity(
      legacyCandidateRaw,
      collisionEntry.legacyIdentity
    )
      ? legacyCandidateRaw
      : undefined;

    if (canonVerified) {
      const candidates = dedupeCardsById([legacyVerified, canonVerified]);
      // True canonical-ID collision: never silently pick one over the other
      if (candidates.length >= 2 || (canonVerified && !legacyVerified)) {
        return {
          status: 'ambiguous',
          rawCardId,
          quantity,
          reason: 'direct_id_collision',
          candidates,
        };
      }
      // If both somehow resolved to the exact same canonical printing record
      return {
        status: 'resolved',
        rawCardId,
        quantity,
        card: canonVerified,
        canonicalCardId: canonVerified.id,
        resolutionSource: 'direct_canonical',
        wasAliased: canonVerified.id !== trimmedId,
      };
    }

    // Stale local direct card failed canonical identity; verified legacy target wins cleanly
    if (legacyVerified) {
      return {
        status: 'resolved',
        rawCardId,
        quantity,
        card: legacyVerified,
        canonicalCardId: legacyVerified.id,
        resolutionSource: 'legacy_alias',
        wasAliased: legacyVerified.id !== trimmedId,
      };
    }

    if (aliasEntry && !legacyCandidateRaw && legacyTargetId) {
      return {
        status: 'unresolved',
        rawCardId,
        quantity,
        reason: 'dangling_alias',
        attemptedAliasTargetId: legacyTargetId,
      };
    }

    return {
      status: 'unresolved',
      rawCardId,
      quantity,
      reason: legacyCandidateRaw ? 'identity_mismatch' : 'missing_card_id',
      ...(legacyTargetId ? { attemptedAliasTargetId: legacyTargetId } : {}),
    };
  }

  // 2) Verified legacy alias (must pass strict identity check against alias target)
  if (aliasEntry) {
    const aliasTarget = cardsById[aliasEntry.canonicalCardId];
    if (!aliasTarget) {
      // Allow direct fallback ONLY if directCard matches the expected alias identity itself
      if (
        directCard &&
        directCard.id === trimmedId &&
        verifyCardMatchesExpectedIdentity(directCard, aliasEntry.expectedIdentity)
      ) {
        return {
          status: 'resolved',
          rawCardId,
          quantity,
          card: directCard,
          canonicalCardId: directCard.id,
          resolutionSource: 'direct_canonical',
          wasAliased: false,
        };
      }
      return {
        status: 'unresolved',
        rawCardId,
        quantity,
        reason: 'dangling_alias',
        attemptedAliasTargetId: aliasEntry.canonicalCardId,
      };
    }

    if (!verifyCardMatchesExpectedIdentity(aliasTarget, aliasEntry.expectedIdentity)) {
      if (
        directCard &&
        directCard.id === trimmedId &&
        verifyCardMatchesExpectedIdentity(directCard, aliasEntry.expectedIdentity)
      ) {
        return {
          status: 'resolved',
          rawCardId,
          quantity,
          card: directCard,
          canonicalCardId: directCard.id,
          resolutionSource: 'direct_canonical',
          wasAliased: false,
        };
      }
      return {
        status: 'unresolved',
        rawCardId,
        quantity,
        reason: 'identity_mismatch',
        attemptedAliasTargetId: aliasEntry.canonicalCardId,
      };
    }

    // Defense in depth: if directCard also exists at trimmedId and is a DIFFERENT card, treat as ambiguous collision
    if (
      directCard &&
      directCard.id !== aliasTarget.id &&
      !areSameCardIdentity(directCard, aliasTarget)
    ) {
      return {
        status: 'ambiguous',
        rawCardId,
        quantity,
        reason: 'direct_id_collision',
        candidates: dedupeCardsById([aliasTarget, directCard]),
      };
    }

    return {
      status: 'resolved',
      rawCardId,
      quantity,
      card: aliasTarget,
      canonicalCardId: aliasTarget.id,
      resolutionSource: 'legacy_alias',
      wasAliased: aliasTarget.id !== trimmedId,
    };
  }

  // 3) Direct canonical lookup
  if (directCard) {
    return {
      status: 'resolved',
      rawCardId,
      quantity,
      card: directCard,
      canonicalCardId: directCard.id,
      resolutionSource: 'direct_canonical',
      wasAliased: directCard.id !== trimmedId,
    };
  }

  // 4) Unresolved
  return {
    status: 'unresolved',
    rawCardId,
    quantity,
    reason: 'missing_card_id',
  };
}

export function resolveDeckEntries(
  entries: DeckEntry[],
  catalog: DeckCardResolutionCatalog
): DeckEntryResolution[] {
  if (!Array.isArray(entries)) return [];
  const resolutions: DeckEntryResolution[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry.cardId !== 'string') continue;
    const qty = sanitizePositiveQuantity(entry.quantity);
    if (qty <= 0) continue;
    resolutions.push(resolveDeckEntryCard({ cardId: entry.cardId, quantity: qty }, catalog));
  }
  return resolutions;
}

export function aggregateDeckEntries(
  entries: DeckEntry[],
  catalog: DeckCardResolutionCatalog
): ResolvedDeckSummary {
  const resolutions = resolveDeckEntries(entries, catalog);
  const rowsByCanonicalId = new Map<string, AggregatedResolvedDeckRow>();
  const unresolvedEntries: Extract<DeckEntryResolution, { status: 'unresolved' }>[] = [];
  const ambiguousEntries: Extract<DeckEntryResolution, { status: 'ambiguous' }>[] = [];

  let rawTotalCards = 0;
  let resolvedTotalCards = 0;
  let unresolvedTotalCards = 0;
  let ambiguousTotalCards = 0;

  for (const res of resolutions) {
    rawTotalCards += res.quantity;

    if (res.status === 'resolved') {
      resolvedTotalCards += res.quantity;
      const existing = rowsByCanonicalId.get(res.canonicalCardId);
      if (existing) {
        existing.quantity += res.quantity;
        if (!existing.sourceCardIds.includes(res.rawCardId)) {
          existing.sourceCardIds.push(res.rawCardId);
        }
        if (res.wasAliased) {
          existing.hasLegacyAliasSource = true;
        }
      } else {
        rowsByCanonicalId.set(res.canonicalCardId, {
          canonicalCardId: res.canonicalCardId,
          card: res.card,
          quantity: res.quantity,
          sourceCardIds: [res.rawCardId],
          hasLegacyAliasSource: res.wasAliased,
        });
      }
    } else if (res.status === 'ambiguous') {
      ambiguousTotalCards += res.quantity;
      ambiguousEntries.push(res);
    } else {
      unresolvedTotalCards += res.quantity;
      unresolvedEntries.push(res);
    }
  }

  return {
    rawTotalCards,
    resolvedTotalCards,
    unresolvedTotalCards,
    ambiguousTotalCards,
    rows: Array.from(rowsByCanonicalId.values()),
    resolutions,
    unresolvedEntries,
    ambiguousEntries,
  };
}

export function applyDeckQtyUpdate(
  entries: DeckEntry[],
  targetCardId: string,
  delta: number,
  catalog: DeckCardResolutionCatalog,
  options?: { enforceMaxCopies?: boolean }
): DeckQtyUpdateResult {
  const safeEntries = Array.isArray(entries) ? entries : [];
  const trimmedTarget = (targetCardId || '').trim();
  if (!trimmedTarget) {
    return {
      entries: safeEntries,
      changed: false,
      previousQty: 0,
      nextQty: 0,
      blockedReason: 'invalid_card_id',
    };
  }

  if (!Number.isFinite(delta) || !Number.isInteger(delta) || delta === 0) {
    return {
      entries: safeEntries,
      changed: false,
      previousQty: 0,
      nextQty: 0,
    };
  }

  const targetResolution = resolveDeckEntryCard({ cardId: trimmedTarget, quantity: 1 }, catalog);

  if (targetResolution.status === 'ambiguous') {
    const rawMatchingQty = safeEntries
      .filter((e) => e && typeof e.cardId === 'string' && e.cardId.trim() === trimmedTarget)
      .reduce((sum, e) => sum + sanitizePositiveQuantity(e.quantity), 0);
    return {
      entries: safeEntries,
      changed: false,
      previousQty: rawMatchingQty,
      nextQty: rawMatchingQty,
      blockedReason: 'ambiguous',
    };
  }

  if (targetResolution.status !== 'resolved') {
    const rawMatchingQty = safeEntries
      .filter((e) => e && typeof e.cardId === 'string' && e.cardId.trim() === trimmedTarget)
      .reduce((sum, e) => sum + sanitizePositiveQuantity(e.quantity), 0);

    // Allow explicit removal/decrement of raw unresolved rows, but never increment
    if (delta < 0 && rawMatchingQty > 0) {
      const nextRawQty = Math.max(0, rawMatchingQty + delta);
      if (nextRawQty === rawMatchingQty) {
        return {
          entries: safeEntries,
          changed: false,
          previousQty: rawMatchingQty,
          nextQty: rawMatchingQty,
        };
      }
      const nextEntries: DeckEntry[] = [];
      let inserted = false;
      for (const entry of safeEntries) {
        if (!entry || typeof entry.cardId !== 'string') continue;
        if (entry.cardId.trim() === trimmedTarget) {
          if (!inserted && nextRawQty > 0) {
            nextEntries.push({ cardId: trimmedTarget, quantity: nextRawQty });
            inserted = true;
          }
        } else {
          nextEntries.push(entry);
        }
      }
      return {
        entries: nextEntries,
        changed: true,
        previousQty: rawMatchingQty,
        nextQty: nextRawQty,
      };
    }

    return {
      entries: safeEntries,
      changed: false,
      previousQty: rawMatchingQty,
      nextQty: rawMatchingQty,
      blockedReason: 'unresolved',
    };
  }

  const canonicalId = targetResolution.canonicalCardId;
  const targetCard = targetResolution.card;
  const enforceMax = options?.enforceMaxCopies !== false;
  const maxCopies = enforceMax ? getMaxCardCopies(targetCard) : 20;

  if (delta > 0 && isTokenCard(targetCard)) {
    const currentResolvedQty = safeEntries.reduce((sum, e) => {
      if (!e || typeof e.cardId !== 'string') return sum;
      const qty = sanitizePositiveQuantity(e.quantity);
      if (qty <= 0) return sum;
      const res = resolveDeckEntryCard({ cardId: e.cardId, quantity: qty }, catalog);
      return res.status === 'resolved' && res.canonicalCardId === canonicalId
        ? sum + qty
        : sum;
    }, 0);
    return {
      entries: safeEntries,
      changed: false,
      previousQty: currentResolvedQty,
      nextQty: currentResolvedQty,
      canonicalCardId: canonicalId,
      maxCopies: 0,
      blockedReason: 'token',
    };
  }

  const resolvedList = safeEntries.map((entry) => {
    if (!entry || typeof entry.cardId !== 'string') return { entry, res: null };
    const qty = sanitizePositiveQuantity(entry.quantity);
    if (qty <= 0) return { entry, res: null };
    return {
      entry: { cardId: entry.cardId, quantity: qty },
      res: resolveDeckEntryCard({ cardId: entry.cardId, quantity: qty }, catalog),
    };
  });

  const previousQty = resolvedList.reduce((sum, item) => {
    if (item.res?.status === 'resolved' && item.res.canonicalCardId === canonicalId) {
      return sum + item.entry.quantity;
    }
    return sum;
  }, 0);

  if (delta > 0 && maxCopies === 0) {
    return {
      entries: safeEntries,
      changed: false,
      previousQty,
      nextQty: previousQty,
      canonicalCardId: canonicalId,
      maxCopies: 0,
      blockedReason: 'banned',
    };
  }

  // Never silently reduce an already at-cap or over-cap entry when attempting to add
  if (delta > 0 && previousQty >= maxCopies) {
    return {
      entries: safeEntries,
      changed: false,
      previousQty,
      nextQty: previousQty,
      canonicalCardId: canonicalId,
      maxCopies,
      blockedReason: 'max_copies',
    };
  }

  // Decrements reduce by the requested delta (even on over-cap, banned, or token legacy entries)
  const nextQty =
    delta < 0
      ? Math.max(0, previousQty + delta)
      : Math.max(0, Math.min(maxCopies, previousQty + delta));

  if (nextQty === previousQty) {
    return {
      entries: safeEntries,
      changed: false,
      previousQty,
      nextQty,
      canonicalCardId: canonicalId,
      maxCopies,
    };
  }

  // Canonicalize only the touched printing rows into canonicalId while preserving all other entries untouched
  const nextEntries: DeckEntry[] = [];
  let inserted = false;
  for (const item of resolvedList) {
    if (!item.res) continue;
    if (item.res.status === 'resolved' && item.res.canonicalCardId === canonicalId) {
      if (!inserted && nextQty > 0) {
        nextEntries.push({ cardId: canonicalId, quantity: nextQty });
        inserted = true;
      }
    } else {
      nextEntries.push({ cardId: item.entry.cardId, quantity: item.entry.quantity });
    }
  }
  if (!inserted && nextQty > 0) {
    nextEntries.push({ cardId: canonicalId, quantity: nextQty });
  }

  return {
    entries: nextEntries,
    changed: true,
    previousQty,
    nextQty,
    canonicalCardId: canonicalId,
    maxCopies,
  };
}

export function resolveAmbiguousDeckEntry(
  entries: DeckEntry[],
  rawCardId: string,
  chosenCanonicalCardId: string,
  catalog: DeckCardResolutionCatalog
): DeckQtyUpdateResult {
  const safeEntries = Array.isArray(entries) ? entries : [];
  const trimmedRawId = (rawCardId || '').trim();
  const trimmedChosenId = (chosenCanonicalCardId || '').trim();
  if (!trimmedRawId || !trimmedChosenId) {
    return {
      entries: safeEntries,
      changed: false,
      previousQty: 0,
      nextQty: 0,
      blockedReason: 'invalid_card_id',
    };
  }

  const rawQty = safeEntries
    .filter((e) => e && typeof e.cardId === 'string' && e.cardId.trim() === trimmedRawId)
    .reduce((sum, e) => sum + sanitizePositiveQuantity(e.quantity), 0);

  const chosenCard = catalog.cardsById?.[trimmedChosenId];
  if (!chosenCard) {
    return {
      entries: safeEntries,
      changed: false,
      previousQty: rawQty,
      nextQty: rawQty,
      blockedReason: 'unresolved',
    };
  }

  // Verify BEFORE mutating entries that the selected canonical ID itself resolves
  // directly and unambiguously to chosenCard on future reads.
  const nextReadCheck = resolveDeckEntryCard({ cardId: chosenCard.id, quantity: 1 }, catalog);
  if (nextReadCheck.status === 'ambiguous' || Boolean(catalog.collidingDirectIds?.[chosenCard.id])) {
    return {
      entries: safeEntries,
      changed: false,
      previousQty: rawQty,
      nextQty: rawQty,
      canonicalCardId: chosenCard.id,
      blockedReason: 'ambiguous',
    };
  }
  if (nextReadCheck.status !== 'resolved' || nextReadCheck.canonicalCardId !== chosenCard.id) {
    return {
      entries: safeEntries,
      changed: false,
      previousQty: rawQty,
      nextQty: rawQty,
      blockedReason: 'unresolved',
    };
  }

  if (isTokenCard(chosenCard)) {
    return {
      entries: safeEntries,
      changed: false,
      previousQty: rawQty,
      nextQty: rawQty,
      canonicalCardId: chosenCard.id,
      maxCopies: 0,
      blockedReason: 'token',
    };
  }

  const maxCopies = getMaxCardCopies(chosenCard);
  if (maxCopies === 0) {
    return {
      entries: safeEntries,
      changed: false,
      previousQty: rawQty,
      nextQty: rawQty,
      canonicalCardId: chosenCard.id,
      maxCopies: 0,
      blockedReason: 'banned',
    };
  }

  if (rawQty <= 0) {
    return {
      entries: safeEntries,
      changed: false,
      previousQty: 0,
      nextQty: 0,
      canonicalCardId: chosenCard.id,
      maxCopies,
    };
  }

  const withoutAmbiguous = safeEntries.filter(
    (e) => !e || typeof e.cardId !== 'string' || e.cardId.trim() !== trimmedRawId
  );
  const existingCanonQty = withoutAmbiguous.reduce((sum, entry) => {
    if (!entry || typeof entry.cardId !== 'string') return sum;
    const qty = sanitizePositiveQuantity(entry.quantity);
    if (qty <= 0) return sum;
    const res = resolveDeckEntryCard({ cardId: entry.cardId, quantity: qty }, catalog);
    return res.status === 'resolved' && res.canonicalCardId === chosenCard.id ? sum + qty : sum;
  }, 0);

  if (existingCanonQty >= maxCopies) {
    return {
      entries: withoutAmbiguous,
      changed: withoutAmbiguous.length !== safeEntries.length,
      previousQty: existingCanonQty,
      nextQty: existingCanonQty,
      canonicalCardId: chosenCard.id,
      maxCopies,
    };
  }

  const updated = applyDeckQtyUpdate(withoutAmbiguous, chosenCard.id, rawQty, catalog, {
    enforceMaxCopies: true,
  });
  if (!updated.changed || (updated.blockedReason && updated.blockedReason !== 'max_copies')) {
    return {
      ...updated,
      entries: safeEntries,
      changed: false,
    };
  }
  return updated;
}

export function stripKnownTokenEntries(
  entries: DeckEntry[],
  catalog: DeckCardResolutionCatalog
): StripTokenEntriesResult {
  const safeEntries = Array.isArray(entries) ? entries : [];
  const nextEntries: DeckEntry[] = [];
  let strippedCount = 0;
  let preservedUnresolvedCount = 0;
  let preservedAmbiguousCount = 0;

  for (const entry of safeEntries) {
    if (!entry || typeof entry.cardId !== 'string') continue;
    const qty = sanitizePositiveQuantity(entry.quantity);
    if (qty <= 0) continue;

    const res = resolveDeckEntryCard({ cardId: entry.cardId, quantity: qty }, catalog);
    if (res.status === 'resolved' && isTokenCard(res.card)) {
      strippedCount++;
      continue;
    }
    if (res.status === 'unresolved') {
      preservedUnresolvedCount++;
    } else if (res.status === 'ambiguous') {
      preservedAmbiguousCount++;
    }
    nextEntries.push({ cardId: entry.cardId, quantity: qty });
  }

  return {
    entries: nextEntries,
    strippedCount,
    preservedUnresolvedCount,
    preservedAmbiguousCount,
  };
}

export function removeIllegalDeckCards(
  entries: DeckEntry[],
  format: GameFormat,
  catalog: DeckCardResolutionCatalog
): RemoveIllegalDeckCardsResult {
  const safeEntries = Array.isArray(entries) ? entries : [];
  const nextEntries: DeckEntry[] = [];
  const usedQtyByCanonicalId = new Map<string, number>();

  let removedCount = 0;
  let clampedCount = 0;
  let preservedUnresolvedCount = 0;
  let preservedAmbiguousCount = 0;
  let preservedUnknownFormatCount = 0;

  for (const entry of safeEntries) {
    if (!entry || typeof entry.cardId !== 'string') continue;
    const qty = sanitizePositiveQuantity(entry.quantity);
    if (qty <= 0) continue;

    const res = resolveDeckEntryCard({ cardId: entry.cardId, quantity: qty }, catalog);
    if (res.status === 'unresolved') {
      preservedUnresolvedCount++;
      nextEntries.push({ cardId: entry.cardId, quantity: qty });
      continue;
    }
    if (res.status === 'ambiguous') {
      preservedAmbiguousCount++;
      nextEntries.push({ cardId: entry.cardId, quantity: qty });
      continue;
    }

    const card = res.card;
    if (isTokenCard(card)) {
      removedCount++;
      continue;
    }

    const formatLegality = getCardFormatLegality(card, format);
    if (format === 'Standard' && formatLegality === 'illegal') {
      removedCount++;
      continue;
    }

    const maxCopies = getMaxCardCopies(card);
    if (maxCopies === 0) {
      removedCount++;
      continue;
    }

    const alreadyUsed = usedQtyByCanonicalId.get(res.canonicalCardId) || 0;
    const remainingAllowed = Math.max(0, maxCopies - alreadyUsed);
    if (remainingAllowed <= 0) {
      removedCount++;
      continue;
    }

    const keptQty = Math.min(qty, remainingAllowed);
    if (keptQty < qty) {
      clampedCount++;
    }
    if (formatLegality === 'unknown') {
      preservedUnknownFormatCount++;
    }
    usedQtyByCanonicalId.set(res.canonicalCardId, alreadyUsed + keptQty);
    nextEntries.push({ cardId: entry.cardId, quantity: keptQty });
  }

  return {
    entries: nextEntries,
    removedCount,
    clampedCount,
    preservedUnresolvedCount,
    preservedAmbiguousCount,
    preservedUnknownFormatCount,
  };
}

function getPayloadRevivalFlag(payload: SharedDeckEntryPayload): boolean {
  return (
    Boolean(payload.isRevival) ||
    isRevivalCard({
      name: payload.name,
      cardNumber: payload.cardNumber,
    })
  );
}

function hasMeaningfulPayloadName(payload: SharedDeckEntryPayload): boolean {
  const rawName = (payload.name || '').trim();
  if (!rawName || /^unknown\s*card$/i.test(rawName)) return false;
  if (payload.cardNumber && normalizeCardName(rawName) === normalizeCardName(payload.cardNumber)) {
    return false;
  }
  if (payload.cardId && normalizeCardName(rawName) === normalizeCardName(payload.cardId)) {
    return false;
  }
  return true;
}

function verifySharedPayloadCandidate(
  card: BattleSpiritsCard | undefined,
  payload: SharedDeckEntryPayload
): boolean {
  if (!card) return false;

  // 1) Never cross Original <-> Revival
  const payloadRevival = getPayloadRevivalFlag(payload);
  if (isRevivalCard(card) !== payloadRevival) {
    return false;
  }

  // 2) Card number, Tensei side, and explicit token verification
  const payloadNumReal = Boolean(payload.cardNumber && !isSyntheticCardNumber(payload.cardNumber));
  const payloadSide = extractCardTenseiSideHint({
    id: payload.cardId,
    cardNumber: payload.cardNumber,
  });
  const cardSide = extractCardTenseiSideHint(card);

  if (payloadNumReal) {
    if (compactCardNumber(card.cardNumber || '') !== compactCardNumber(payload.cardNumber || '')) {
      return false;
    }

    // Strict Tensei Side A vs Side B check
    if (payloadSide !== cardSide) {
      return false;
    }

    // Enforce set match only if payload cardNumber encodes a non-placeholder set and card has one
    const payloadSet = resolveCanonicalIdentitySetCode({ cardNumber: payload.cardNumber });
    const cardSet = resolveCanonicalIdentitySetCode(card);
    if (payloadSet && cardSet && payloadSet !== cardSet) {
      // Allow cross-set reprints only when cardNumber matches (already verified above), e.g., BS62-069 reprinted in BS70
      // So do NOT reject BS70 printing of BS62-069 on setCode difference alone.
    }
  } else if (payloadSide && payloadSide !== cardSide) {
    // Synthetic or absent cardNumber must not bypass explicit Side A/B hints in cardId
    return false;
  }

  // Only reject when payload positively identifies as a token but catalog card is NOT a token
  // (SharedDeckEntryPayload lacks isToken/setCode/subtypeLabel, so non-TK tokens like BS60-T01 are allowed)
  const payloadLooksLikeToken = isTokenCard({
    id: payload.cardId,
    cardNumber: payload.cardNumber,
  });
  if (payloadLooksLikeToken && !isTokenCard(card)) {
    return false;
  }

  // 3) Name verification when payload provides a meaningful card name
  if (hasMeaningfulPayloadName(payload)) {
    if (!normalizeExpectedNameCompatibility(card, payload.name)) {
      return false;
    }
  }

  return true;
}

export function resolveSharedDeckEntryPayload(
  payload: SharedDeckEntryPayload,
  catalog: DeckCardResolutionCatalog
): DeckEntryResolution {
  const rawCardId = String(payload?.cardId || '');
  const quantity = sanitizePositiveQuantity(payload?.quantity ?? 0);
  const cardsById = catalog.cardsById || {};
  const allCards = getAllCatalogCards(catalog);
  const trimmedId = rawCardId.trim();

  const collisionEntry = trimmedId ? catalog.collidingDirectIds?.[trimmedId] : undefined;
  const aliasEntry = trimmedId ? catalog.legacyIdAliases?.[trimmedId] : undefined;
  const directCard = trimmedId ? cardsById[trimmedId] : undefined;

  const hasVerificationHint =
    Boolean(payload.cardNumber && !isSyntheticCardNumber(payload.cardNumber)) ||
    hasMeaningfulPayloadName(payload);

  // 1) Direct ID lookup ONLY if verified against payload metadata (and not an unverified colliding ID)
  if (directCard && !collisionEntry && !aliasEntry) {
    if (verifySharedPayloadCandidate(directCard, payload)) {
      return {
        status: 'resolved',
        rawCardId,
        quantity,
        card: directCard,
        canonicalCardId: directCard.id,
        resolutionSource: 'direct_canonical',
        wasAliased: directCard.id !== trimmedId,
      };
    }
  }

  // 2) Candidate verification across collidingDirectIds & legacyIdAliases
  if (collisionEntry) {
    const canonCandidateRaw = cardsById[collisionEntry.canonicalCardId] || directCard;
    const canonVerified = verifyCardMatchesExpectedIdentity(
      canonCandidateRaw,
      collisionEntry.canonicalIdentity
    )
      ? canonCandidateRaw
      : undefined;

    const legacyId = collisionEntry.legacyTargetCardId || aliasEntry?.canonicalCardId || '';
    const legacyCandidateRaw = legacyId ? cardsById[legacyId] : undefined;
    const legacyVerified = verifyCardMatchesExpectedIdentity(
      legacyCandidateRaw,
      collisionEntry.legacyIdentity
    )
      ? legacyCandidateRaw
      : undefined;

    // True authoritative canonical collision: fail closed when no hints, disambiguate only with hints
    if (canonVerified) {
      const collisionSet = dedupeCardsById([legacyVerified, canonVerified]);
      if (!hasVerificationHint) {
        return {
          status: 'ambiguous',
          rawCardId,
          quantity,
          reason: 'direct_id_collision',
          candidates: collisionSet,
        };
      }
      const matched = collisionSet.filter((c) => verifySharedPayloadCandidate(c, payload));
      if (matched.length === 1) {
        const chosen = matched[0];
        return {
          status: 'resolved',
          rawCardId,
          quantity,
          card: chosen,
          canonicalCardId: chosen.id,
          resolutionSource: 'shared_payload_verified',
          wasAliased: chosen.id !== trimmedId,
        };
      }
      if (matched.length > 1) {
        return {
          status: 'ambiguous',
          rawCardId,
          quantity,
          reason: 'direct_id_collision',
          candidates: matched,
        };
      }
    } else if (legacyVerified) {
      // Stale local direct doc failed canonical identity -> prefer verified legacy target
      if (verifySharedPayloadCandidate(legacyVerified, payload)) {
        return {
          status: 'resolved',
          rawCardId,
          quantity,
          card: legacyVerified,
          canonicalCardId: legacyVerified.id,
          resolutionSource: hasVerificationHint ? 'shared_payload_verified' : 'legacy_alias',
          wasAliased: legacyVerified.id !== trimmedId,
        };
      }
    }
  } else if (aliasEntry) {
    const aliasTarget = cardsById[aliasEntry.canonicalCardId];
    const aliasVerified =
      aliasTarget && verifyCardMatchesExpectedIdentity(aliasTarget, aliasEntry.expectedIdentity)
        ? aliasTarget
        : undefined;

    if (aliasVerified) {
      const isTrueCollisionWithDirect =
        Boolean(directCard) &&
        directCard!.id !== aliasVerified.id &&
        !areSameCardIdentity(aliasVerified, directCard!);

      if (isTrueCollisionWithDirect && directCard) {
        const collisionSet = dedupeCardsById([aliasVerified, directCard]);
        if (!hasVerificationHint) {
          return {
            status: 'ambiguous',
            rawCardId,
            quantity,
            reason: 'direct_id_collision',
            candidates: collisionSet,
          };
        }
        const matched = collisionSet.filter((c) => verifySharedPayloadCandidate(c, payload));
        if (matched.length === 1) {
          const chosen = matched[0];
          return {
            status: 'resolved',
            rawCardId,
            quantity,
            card: chosen,
            canonicalCardId: chosen.id,
            resolutionSource: 'shared_payload_verified',
            wasAliased: chosen.id !== trimmedId,
          };
        }
        if (matched.length > 1) {
          return {
            status: 'ambiguous',
            rawCardId,
            quantity,
            reason: 'direct_id_collision',
            candidates: matched,
          };
        }
      } else {
        // Stale same-identity directCard duplicate OR unique alias target: prefer canonical aliasTarget
        if (verifySharedPayloadCandidate(aliasVerified, payload)) {
          return {
            status: 'resolved',
            rawCardId,
            quantity,
            card: aliasVerified,
            canonicalCardId: aliasVerified.id,
            resolutionSource: hasVerificationHint ? 'shared_payload_verified' : 'legacy_alias',
            wasAliased: aliasVerified.id !== trimmedId,
          };
        }
      }
    } else {
      // Dangling or identity-mismatched alias: allow direct fallback ONLY if directCard self-verifies
      if (
        directCard &&
        directCard.id === trimmedId &&
        verifyCardMatchesExpectedIdentity(directCard, aliasEntry.expectedIdentity) &&
        verifySharedPayloadCandidate(directCard, payload)
      ) {
        return {
          status: 'resolved',
          rawCardId,
          quantity,
          card: directCard,
          canonicalCardId: directCard.id,
          resolutionSource: hasVerificationHint ? 'shared_payload_verified' : 'direct_canonical',
          wasAliased: false,
        };
      }
      if (!hasVerificationHint) {
        return {
          status: 'unresolved',
          rawCardId,
          quantity,
          reason: aliasTarget ? 'identity_mismatch' : 'dangling_alias',
          attemptedAliasTargetId: aliasEntry.canonicalCardId,
        };
      }
    }
  }

  // 3) Verified exact cardNumber + Revival fallback (never override a real non-matching number with loose name)
  const payloadNumReal = Boolean(payload.cardNumber && !isSyntheticCardNumber(payload.cardNumber));
  if (payloadNumReal) {
    const targetCompact = compactCardNumber(payload.cardNumber);
    const numberCandidates = dedupeCardsById(
      allCards.filter(
        (c) =>
          compactCardNumber(c.cardNumber || '') === targetCompact &&
          verifySharedPayloadCandidate(c, payload)
      )
    );
    if (numberCandidates.length === 1) {
      const chosen = numberCandidates[0];
      return {
        status: 'resolved',
        rawCardId,
        quantity,
        card: chosen,
        canonicalCardId: chosen.id,
        resolutionSource: 'shared_payload_verified',
        wasAliased: chosen.id !== trimmedId,
      };
    }
    if (numberCandidates.length > 1) {
      return {
        status: 'ambiguous',
        rawCardId,
        quantity,
        reason: 'multiple_candidates',
        candidates: numberCandidates,
      };
    }
    return {
      status: 'unresolved',
      rawCardId,
      quantity,
      reason: directCard ? 'identity_mismatch' : 'missing_card_id',
    };
  }

  // 4) Strict Name + Revival fallback ONLY when cardNumber is absent or synthetic
  if (hasMeaningfulPayloadName(payload)) {
    const payloadRevival = getPayloadRevivalFlag(payload);
    const payloadToken = isTokenCard({ id: payload.cardId, cardNumber: payload.cardNumber });
    const payloadSideHint = extractCardTenseiSideHint({
      id: payload.cardId,
      cardNumber: payload.cardNumber,
    });
    const nameCandidates = dedupeCardsById(
      allCards.filter(
        (c) =>
          isRevivalCard(c) === payloadRevival &&
          (!payloadToken || isTokenCard(c)) &&
          (!payloadSideHint || extractCardTenseiSideHint(c) === payloadSideHint) &&
          normalizeExpectedNameCompatibility(c, payload.name)
      )
    );
    if (nameCandidates.length === 1) {
      const chosen = nameCandidates[0];
      return {
        status: 'resolved',
        rawCardId,
        quantity,
        card: chosen,
        canonicalCardId: chosen.id,
        resolutionSource: 'shared_payload_verified',
        wasAliased: chosen.id !== trimmedId,
      };
    }
    if (nameCandidates.length > 1) {
      return {
        status: 'ambiguous',
        rawCardId,
        quantity,
        reason: 'multiple_candidates',
        candidates: nameCandidates,
      };
    }
  }

  return {
    status: 'unresolved',
    rawCardId,
    quantity,
    reason: directCard ? 'identity_mismatch' : 'missing_card_id',
  };
}

function summarizeSharedDeckEntries(
  entries: SharedDeckEntryResolution[]
): ResolvedSharedDeckResult {
  const resolutions: DeckEntryResolution[] = entries.map((item) => item.resolution);
  const rowsByCanonicalId = new Map<string, AggregatedResolvedDeckRow>();
  const unresolvedRes: Extract<DeckEntryResolution, { status: 'unresolved' }>[] = [];
  const ambiguousRes: Extract<DeckEntryResolution, { status: 'ambiguous' }>[] = [];
  const matchedEntries: SharedDeckEntryResolution[] = [];
  const unresolvedEntries: SharedDeckEntryResolution[] = [];
  const ambiguousEntries: SharedDeckEntryResolution[] = [];

  let rawTotalCards = 0;
  let resolvedTotalCards = 0;
  let unresolvedTotalCards = 0;
  let ambiguousTotalCards = 0;

  for (const item of entries) {
    const res = item.resolution;
    rawTotalCards += res.quantity;
    if (res.status === 'resolved') {
      resolvedTotalCards += res.quantity;
      matchedEntries.push(item);
      const existing = rowsByCanonicalId.get(res.canonicalCardId);
      if (existing) {
        existing.quantity += res.quantity;
        if (!existing.sourceCardIds.includes(res.rawCardId)) {
          existing.sourceCardIds.push(res.rawCardId);
        }
        if (res.wasAliased) {
          existing.hasLegacyAliasSource = true;
        }
      } else {
        rowsByCanonicalId.set(res.canonicalCardId, {
          canonicalCardId: res.canonicalCardId,
          card: res.card,
          quantity: res.quantity,
          sourceCardIds: [res.rawCardId],
          hasLegacyAliasSource: res.wasAliased,
        });
      }
    } else if (res.status === 'ambiguous') {
      ambiguousTotalCards += res.quantity;
      ambiguousRes.push(res);
      ambiguousEntries.push(item);
    } else {
      unresolvedTotalCards += res.quantity;
      unresolvedRes.push(res);
      unresolvedEntries.push(item);
    }
  }

  return {
    entries,
    summary: {
      rawTotalCards,
      resolvedTotalCards,
      unresolvedTotalCards,
      ambiguousTotalCards,
      rows: Array.from(rowsByCanonicalId.values()),
      resolutions,
      unresolvedEntries: unresolvedRes,
      ambiguousEntries: ambiguousRes,
    },
    matchedEntries,
    unresolvedEntries,
    ambiguousEntries,
  };
}

export function resolveSharedDeckPayload(
  payloadEntries: SharedDeckEntryPayload[],
  catalog: DeckCardResolutionCatalog
): ResolvedSharedDeckResult {
  const safePayloads = Array.isArray(payloadEntries) ? payloadEntries : [];
  const entries: SharedDeckEntryResolution[] = [];

  for (const payload of safePayloads) {
    if (!payload) continue;
    const qty = sanitizePositiveQuantity(payload.quantity);
    if (qty <= 0) continue;
    const normalizedPayload: SharedDeckEntryPayload = {
      ...payload,
      quantity: qty,
    };
    const resolution = resolveSharedDeckEntryPayload(normalizedPayload, catalog);
    entries.push({ payload: normalizedPayload, resolution });
  }

  return summarizeSharedDeckEntries(entries);
}

function isMeaningfulPersistableName(rawName?: string): boolean {
  const clean = normalizeReprintBaseName(rawName || '');
  if (!clean) return false;
  if (
    clean === 'unknown card' ||
    clean === 'unknown' ||
    clean === 'unset' ||
    clean === 'none' ||
    clean === 'n/a'
  ) {
    return false;
  }
  return true;
}

function isMeaningfulPersistableJpName(rawJpName?: string): boolean {
  const clean = normalizeCardName(rawJpName || '');
  if (!clean) return false;
  if (
    clean === 'unknown card' ||
    clean === 'unknown' ||
    clean === 'unset' ||
    clean === 'none' ||
    clean === 'n/a'
  ) {
    return false;
  }
  return true;
}

export function isExactSamePersistableCard(
  a: BattleSpiritsCard,
  b: BattleSpiritsCard
): boolean {
  // Require explicit, meaningful, non-placeholder setCode on both records (never infer from cardNumber)
  const explicitSetRawA = (a.setCode || '').normalize('NFKC');
  const explicitSetRawB = (b.setCode || '').normalize('NFKC');
  if (isPlaceholderSetCode(explicitSetRawA) || isPlaceholderSetCode(explicitSetRawB)) {
    return false;
  }
  const explicitSetA = normalizeSetIdentifier(explicitSetRawA);
  const explicitSetB = normalizeSetIdentifier(explicitSetRawB);
  if (
    !explicitSetA ||
    !explicitSetB ||
    isPlaceholderSetCode(explicitSetA) ||
    isPlaceholderSetCode(explicitSetB) ||
    explicitSetA !== explicitSetB
  ) {
    return false;
  }

  if (!areSameCardIdentity(a, b)) {
    return false;
  }

  const synthA = isSyntheticCardNumber(a.cardNumber);
  const synthB = isSyntheticCardNumber(b.cardNumber);
  if (synthA !== synthB) {
    return false;
  }
  if (!synthA && compactCardNumber(a.cardNumber || '') !== compactCardNumber(b.cardNumber || '')) {
    return false;
  }

  if (isRevivalCard(a) !== isRevivalCard(b)) {
    return false;
  }
  if (extractCardTenseiSideHint(a) !== extractCardTenseiSideHint(b)) {
    return false;
  }
  if (isTokenCard(a) !== isTokenCard(b)) {
    return false;
  }

  const hasEnglishA = isMeaningfulPersistableName(a.name);
  const hasEnglishB = isMeaningfulPersistableName(b.name);
  const englishNamesMatch =
    hasEnglishA &&
    hasEnglishB &&
    normalizeExpectedNameCompatibility(a, b.name) &&
    normalizeExpectedNameCompatibility(b, a.name);

  const hasJpA = isMeaningfulPersistableJpName(a.jpName);
  const hasJpB = isMeaningfulPersistableJpName(b.jpName);
  const jpNamesMatch =
    hasJpA && hasJpB && normalizeCardName(a.jpName) === normalizeCardName(b.jpName);

  if (!englishNamesMatch && !jpNamesMatch) {
    return false;
  }
  if (hasEnglishA && hasEnglishB && !englishNamesMatch) {
    return false;
  }
  if (hasJpA && hasJpB && !jpNamesMatch) {
    return false;
  }

  return true;
}

/**
 * Performs a post-save hintless readback check on every resolved shared-deck entry.
 *
 * Ensures that saving only `{ cardId, quantity }` (DeckEntry) will still resolve
 * unambiguously through ordinary `resolveDeckEntryCard` on reload, editing, and export.
 * If the proposed canonical ID is itself a colliding key in `collidingDirectIds` (Case C)
 * or fails hintless readback, searches for a unique, exact, non-colliding canonical ID
 * representing the identical card identity. If none exists, fails closed to `ambiguous`
 * rather than reporting the entry as successfully imported.
 */
export function verifyPersistableSharedDeckResolution(
  sharedResolution: ResolvedSharedDeckResult,
  catalog: DeckCardResolutionCatalog
): PersistableSharedDeckResult {
  const safeEntries = Array.isArray(sharedResolution?.entries) ? sharedResolution.entries : [];
  const pool = dedupeCardsById([
    ...getAllCatalogCards(catalog),
    ...Object.values(catalog.cardsById || {}),
  ]);

  const verifiedEntries: SharedDeckEntryResolution[] = safeEntries.map((item) => {
    const res = item.resolution;
    if (res.status !== 'resolved') {
      return item;
    }

    const proposedId = res.canonicalCardId;
    const readback = resolveDeckEntryCard(
      { cardId: proposedId, quantity: res.quantity },
      catalog
    );

    const proposedIdSurvivesReadback =
      !catalog.collidingDirectIds?.[proposedId] &&
      readback.status === 'resolved' &&
      readback.canonicalCardId === proposedId &&
      (readback.card === res.card ||
        (readback.card.id === res.card.id && areSameCardIdentity(readback.card, res.card)) ||
        isExactSamePersistableCard(readback.card, res.card));

    if (proposedIdSurvivesReadback) {
      return item;
    }

    // Proposed ID collides or fails hintless readback (e.g., Case C colliding canonical ID).
    // Search for a unique, exact-identity, non-colliding canonical catalog record.
    const verifiedAlternatives = dedupeCardsById(
      pool.filter((cand) => {
        if (!cand?.id || cand.id === proposedId) return false;
        if (catalog.collidingDirectIds?.[cand.id]) return false;
        if (catalog.legacyIdAliases?.[cand.id]) return false;
        if (!isExactSamePersistableCard(cand, res.card)) return false;
        if (!verifySharedPayloadCandidate(cand, item.payload)) return false;

        const altReadback = resolveDeckEntryCard(
          { cardId: cand.id, quantity: res.quantity },
          catalog
        );
        return (
          altReadback.status === 'resolved' &&
          altReadback.canonicalCardId === cand.id &&
          isExactSamePersistableCard(altReadback.card, res.card)
        );
      })
    );

    if (verifiedAlternatives.length === 1) {
      const chosen = verifiedAlternatives[0];
      return {
        payload: item.payload,
        resolution: {
          status: 'resolved',
          rawCardId: res.rawCardId,
          quantity: res.quantity,
          card: chosen,
          canonicalCardId: chosen.id,
          resolutionSource: res.resolutionSource,
          wasAliased: chosen.id !== res.rawCardId.trim(),
        },
      };
    }

    const ambiguousCandidates =
      verifiedAlternatives.length > 1
        ? verifiedAlternatives
        : readback.status === 'ambiguous'
        ? dedupeCardsById([...readback.candidates, res.card])
        : [res.card];

    return {
      payload: item.payload,
      resolution: {
        status: 'ambiguous',
        rawCardId: res.rawCardId,
        quantity: res.quantity,
        reason: readback.status === 'ambiguous' ? readback.reason : 'direct_id_collision',
        candidates: ambiguousCandidates,
      },
    };
  });

  const base = summarizeSharedDeckEntries(verifiedEntries);
  const stamped = base as PersistableSharedDeckResult;
  verifiedPersistableSharedResultStore.add(stamped);
  return stamped;
}

export interface DeckEntryResolutionWithSourceIndex {
  sourceEntryIndex: number;
  rawCardId: string;
  rawQuantity: number;
  quantity: number;
  resolution: DeckEntryResolution;
}

export interface IndexedAmbiguousDeckEntry {
  sourceEntryIndex: number;
  rawCardId: string;
  rawQuantity: number;
  quantity: number;
  resolution: Extract<DeckEntryResolution, { status: 'ambiguous' }>;
}

export interface IndexedUnresolvedDeckEntry {
  sourceEntryIndex: number;
  rawCardId: string;
  rawQuantity: number;
  quantity: number;
  resolution: Extract<DeckEntryResolution, { status: 'unresolved' }>;
}

export type IndexedPreservedDeckEntry =
  | IndexedAmbiguousDeckEntry
  | IndexedUnresolvedDeckEntry;

export interface IndexedResolvedDeckSummary {
  summary: ResolvedDeckSummary;
  indexedResolutions: DeckEntryResolutionWithSourceIndex[];
  indexedAmbiguousEntries: IndexedAmbiguousDeckEntry[];
  indexedUnresolvedEntries: IndexedUnresolvedDeckEntry[];
  indexedPreservedEntries: IndexedPreservedDeckEntry[];
}

export function resolveDeckEntriesWithSourceIndex(
  entries: DeckEntry[],
  catalog: DeckCardResolutionCatalog
): DeckEntryResolutionWithSourceIndex[] {
  if (!Array.isArray(entries)) return [];
  const resolutions: DeckEntryResolutionWithSourceIndex[] = [];
  for (let sourceEntryIndex = 0; sourceEntryIndex < entries.length; sourceEntryIndex++) {
    const entry = entries[sourceEntryIndex];
    if (!entry || typeof entry.cardId !== 'string') continue;
    const qty = sanitizePositiveQuantity(entry.quantity);
    if (qty <= 0) continue;
    resolutions.push({
      sourceEntryIndex,
      rawCardId: entry.cardId,
      rawQuantity: entry.quantity,
      quantity: qty,
      resolution: resolveDeckEntryCard({ cardId: entry.cardId, quantity: qty }, catalog),
    });
  }
  return resolutions;
}

export function aggregateDeckEntriesWithSourceIndex(
  entries: DeckEntry[],
  catalog: DeckCardResolutionCatalog
): IndexedResolvedDeckSummary {
  const indexedResolutions = resolveDeckEntriesWithSourceIndex(entries, catalog);
  const summary = aggregateDeckEntries(entries, catalog);
  const indexedAmbiguousEntries: IndexedAmbiguousDeckEntry[] = [];
  const indexedUnresolvedEntries: IndexedUnresolvedDeckEntry[] = [];

  for (const item of indexedResolutions) {
    if (item.resolution.status === 'ambiguous') {
      indexedAmbiguousEntries.push({
        sourceEntryIndex: item.sourceEntryIndex,
        rawCardId: item.rawCardId,
        rawQuantity: item.rawQuantity,
        quantity: item.quantity,
        resolution: item.resolution,
      });
    } else if (item.resolution.status === 'unresolved') {
      indexedUnresolvedEntries.push({
        sourceEntryIndex: item.sourceEntryIndex,
        rawCardId: item.rawCardId,
        rawQuantity: item.rawQuantity,
        quantity: item.quantity,
        resolution: item.resolution,
      });
    }
  }

  return {
    summary,
    indexedResolutions,
    indexedAmbiguousEntries,
    indexedUnresolvedEntries,
    indexedPreservedEntries: [...indexedAmbiguousEntries, ...indexedUnresolvedEntries],
  };
}

export interface RemovePreservedDeckEntryTarget {
  sourceEntryIndex: number;
  expectedRawCardId: string;
  expectedQuantity: number;
  expectedEntriesSnapshot: ReadonlyArray<DeckEntry>;
}

export interface RemovePreservedDeckEntryResult {
  entries: DeckEntry[];
  removed: boolean;
  removedEntry?: DeckEntry;
  blockedReason?: 'entry_verification_failed';
}

export function removePreservedDeckEntry(
  entries: DeckEntry[],
  target: RemovePreservedDeckEntryTarget,
  catalog: DeckCardResolutionCatalog
): RemovePreservedDeckEntryResult {
  const safeReturnEntries = Array.isArray(entries) ? entries : [];
  const failClosed = (): RemovePreservedDeckEntryResult => ({
    entries: safeReturnEntries,
    removed: false,
    blockedReason: 'entry_verification_failed',
  });

  // 1) Strict full-snapshot verification (no pre-comparison sanitization, trimming, rounding, or coercion)
  if (
    !Array.isArray(entries) ||
    !target ||
    !Array.isArray(target.expectedEntriesSnapshot) ||
    !Number.isInteger(target.sourceEntryIndex) ||
    target.sourceEntryIndex < 0 ||
    target.sourceEntryIndex >= entries.length ||
    entries.length !== target.expectedEntriesSnapshot.length
  ) {
    return failClosed();
  }

  for (let i = 0; i < entries.length; i++) {
    const current = entries[i];
    const expected = target.expectedEntriesSnapshot[i];
    if (
      !current ||
      typeof current !== 'object' ||
      !expected ||
      typeof expected !== 'object'
    ) {
      return failClosed();
    }
    if (
      typeof current.cardId !== 'string' ||
      typeof expected.cardId !== 'string' ||
      current.cardId !== expected.cardId
    ) {
      return failClosed();
    }
    if (
      typeof current.quantity !== 'number' ||
      typeof expected.quantity !== 'number' ||
      !Object.is(current.quantity, expected.quantity)
    ) {
      return failClosed();
    }
  }

  const targetEntry = entries[target.sourceEntryIndex];
  if (
    typeof target.expectedQuantity !== 'number' ||
    !Object.is(targetEntry.quantity, target.expectedQuantity)
  ) {
    return failClosed();
  }

  if (
    typeof target.expectedRawCardId !== 'string' ||
    targetEntry.cardId.trim() !== target.expectedRawCardId.trim()
  ) {
    return failClosed();
  }

  // 2) Separate eligibility verification (positive quantity and current status remains ambiguous/unresolved)
  if (
    !Number.isFinite(targetEntry.quantity) ||
    targetEntry.quantity <= 0 ||
    sanitizePositiveQuantity(targetEntry.quantity) <= 0
  ) {
    return failClosed();
  }

  const currentResolution = resolveDeckEntryCard(
    {
      cardId: targetEntry.cardId,
      quantity: sanitizePositiveQuantity(targetEntry.quantity),
    },
    catalog
  );

  if (
    currentResolution.status !== 'ambiguous' &&
    currentResolution.status !== 'unresolved'
  ) {
    return failClosed();
  }

  const nextEntries = entries.filter((_, idx) => idx !== target.sourceEntryIndex);
  return {
    entries: nextEntries,
    removed: true,
    removedEntry: targetEntry,
  };
}

export type AmbiguousResolutionOutcomeKind =
  | 'full'
  | 'partial_cap'
  | 'already_at_cap'
  | 'blocked'
  | 'unchanged_failed';

export interface AmbiguousDeckResolutionOutcome extends DeckQtyUpdateResult {
  outcome: AmbiguousResolutionOutcomeKind;
  requestedQty: number;
  retainedAdded: number;
  discardedQty: number;
  message: string;
}

export function formatBlockedPreservedDeckMessage(params: {
  blockedReason?: string;
  card?: BattleSpiritsCard;
  cardLabel?: string;
  maxCopies?: number;
  rawCardId?: string;
}): string {
  const reason = params.blockedReason;
  const card = params.card;
  const trimmedRaw = params.rawCardId?.trim() || '';
  const displayLabel =
    card?.name || params.cardLabel || (trimmedRaw ? `"${trimmedRaw}"` : 'Card');
  const maxCopies = params.maxCopies ?? (card ? getMaxCardCopies(card) : 3);

  switch (reason) {
    case 'invalid_card_id':
      return 'Card ID is invalid or empty — original preserved entry kept unchanged.';
    case 'unresolved':
      return `Cannot safely verify ${displayLabel} in the current catalog (missing card, dangling alias, or identity mismatch) — original preserved entry kept unchanged.`;
    case 'ambiguous':
      return `${displayLabel} still resolves ambiguously or collides with another card ID on readback — original preserved entry kept unchanged.`;
    case 'token':
      return `${displayLabel} is a Token card and is placed outside the main deck (0 copies allowed) — original preserved entry kept unchanged.`;
    case 'banned':
      return `${displayLabel} is Banned (0 copies allowed) — original preserved entry kept unchanged.`;
    case 'max_copies': {
      const restrictionNote =
        card?.restriction && card.restriction !== 'Unlimited'
          ? ` (${card.restriction})`
          : '';
      return `Maximum copy limit (${maxCopies} ${maxCopies === 1 ? 'copy' : 'copies'})${restrictionNote} reached for ${displayLabel} — original preserved entry kept unchanged.`;
    }
    case 'entry_verification_failed':
      return 'This preserved entry changed before removal — please review the updated entry (no changes made).';
    default:
      return 'Unable to update preserved entry — original preserved entry kept unchanged.';
  }
}

export function resolveAmbiguousDeckEntryWithOutcome(
  entries: DeckEntry[],
  rawCardId: string,
  chosenCanonicalCardId: string,
  catalog: DeckCardResolutionCatalog
): AmbiguousDeckResolutionOutcome {
  const safeEntries = Array.isArray(entries) ? entries : [];
  const trimmedRawId = typeof rawCardId === 'string' ? rawCardId.trim() : '';
  const requestedQty = trimmedRawId
    ? safeEntries
        .filter((e) => e && typeof e.cardId === 'string' && e.cardId.trim() === trimmedRawId)
        .reduce((sum, e) => sum + sanitizePositiveQuantity(e.quantity), 0)
    : 0;

  const trimmedChosenId =
    typeof chosenCanonicalCardId === 'string' ? chosenCanonicalCardId.trim() : '';
  const chosenCard = trimmedChosenId ? catalog.cardsById?.[trimmedChosenId] : undefined;

  const result = resolveAmbiguousDeckEntry(
    safeEntries,
    rawCardId,
    chosenCanonicalCardId,
    catalog
  );

  if (result.blockedReason) {
    return {
      ...result,
      entries: safeEntries,
      changed: false,
      outcome: 'blocked',
      requestedQty,
      retainedAdded: 0,
      discardedQty: 0,
      message: formatBlockedPreservedDeckMessage({
        blockedReason: result.blockedReason,
        card: chosenCard,
        maxCopies: result.maxCopies,
        rawCardId: chosenCanonicalCardId || rawCardId,
      }),
    };
  }

  if (!result.changed) {
    return {
      ...result,
      entries: safeEntries,
      changed: false,
      outcome: 'unchanged_failed',
      requestedQty,
      retainedAdded: 0,
      discardedQty: 0,
      message: formatBlockedPreservedDeckMessage({
        blockedReason: undefined,
        card: chosenCard,
        maxCopies: result.maxCopies,
        rawCardId: chosenCanonicalCardId || rawCardId,
      }),
    };
  }

  const retainedAdded = Math.max(0, result.nextQty - result.previousQty);
  const discardedQty = Math.max(0, requestedQty - retainedAdded);
  const resolvedCard =
    (result.canonicalCardId ? catalog.cardsById?.[result.canonicalCardId] : undefined) ||
    chosenCard;
  const cardName = resolvedCard?.name || result.canonicalCardId || trimmedChosenId || 'Card';
  const maxCopies = result.maxCopies ?? (resolvedCard ? getMaxCardCopies(resolvedCard) : 3);
  const restrictionNote =
    resolvedCard?.restriction && resolvedCard.restriction !== 'Unlimited'
      ? ` · ${resolvedCard.restriction}`
      : '';

  if (retainedAdded === 0 && discardedQty > 0) {
    return {
      ...result,
      outcome: 'already_at_cap',
      requestedQty,
      retainedAdded,
      discardedQty,
      message: `${cardName} is already at its limit (${result.nextQty}/${maxCopies}${restrictionNote}) — 0 additional copies added, ${discardedQty} excess duplicate ${discardedQty === 1 ? 'copy' : 'copies'} cleared.`,
    };
  }

  if (retainedAdded > 0 && discardedQty > 0) {
    return {
      ...result,
      outcome: 'partial_cap',
      requestedQty,
      retainedAdded,
      discardedQty,
      message: `Added ${retainedAdded} ${retainedAdded === 1 ? 'copy' : 'copies'} of ${cardName} (${result.nextQty}/${maxCopies}${restrictionNote}); ${discardedQty} excess ${discardedQty === 1 ? 'copy' : 'copies'} discarded due to copy limit.`,
    };
  }

  return {
    ...result,
    outcome: 'full',
    requestedQty,
    retainedAdded,
    discardedQty,
    message: `Resolved ${retainedAdded} ${retainedAdded === 1 ? 'copy' : 'copies'} as ${cardName} (${result.nextQty}/${maxCopies}${restrictionNote}).`,
  };
}

// ============================================================================
// STAGE 8.1 — Runtime Alias & Collision Catalog Verification (Pure / Read-Only)
// ============================================================================

export type RuntimeCatalogVerificationIssueCode =
  | 'map_key_mismatch'
  | 'dangling_alias_target'
  | 'self_referential_alias'
  | 'alias_chain_detected'
  | 'alias_cycle_detected'
  | 'alias_identity_mismatch'
  | 'undocumented_alias_direct_collision'
  | 'invalid_collision_identities'
  | 'collision_canonical_missing'
  | 'collision_canonical_identity_mismatch'
  | 'collision_legacy_missing'
  | 'collision_legacy_identity_mismatch'
  | 'collision_not_failing_closed'
  | 'deterministic_resolution_failed'
  | 'shared_readback_failed';

export interface RuntimeCatalogVerificationIssue {
  code: RuntimeCatalogVerificationIssueCode;
  severity: 'error' | 'warning';
  affectedId: string;
  targetId?: string;
  message: string;
}

export interface RuntimeAliasCollisionVerificationResult {
  valid: boolean;
  checkedAliasCount: number;
  checkedCollisionCount: number;
  checkedCardCount: number;
  issues: RuntimeCatalogVerificationIssue[];
  affectedIds: string[];
  errorCount: number;
  warningCount: number;
}

function summarizeResolutionFingerprint(res: DeckEntryResolution): string {
  if (res.status === 'resolved') {
    return `resolved:${res.canonicalCardId}:${res.resolutionSource}:${res.wasAliased ? '1' : '0'}`;
  }
  if (res.status === 'ambiguous') {
    return `ambiguous:${res.reason}:${res.candidates.map((c) => c.id).join(',')}`;
  }
  return `unresolved:${res.reason}:${res.attemptedAliasTargetId || ''}`;
}

export function verifyRuntimeAliasAndCollisionCatalog(
  catalog: DeckCardResolutionCatalog
): RuntimeAliasCollisionVerificationResult {
  const cardsById = catalog?.cardsById || {};
  const legacyIdAliases = catalog?.legacyIdAliases || {};
  const collidingDirectIds = catalog?.collidingDirectIds || {};
  const readOnlyCatalog: DeckCardResolutionCatalog = {
    cardsById,
    allCards: Array.isArray(catalog?.allCards) ? catalog.allCards : Object.values(cardsById),
    legacyIdAliases,
    collidingDirectIds,
  };

  const issues: RuntimeCatalogVerificationIssue[] = [];
  const pushIssue = (issue: RuntimeCatalogVerificationIssue) => {
    issues.push(issue);
  };

  const aliasEntries = Object.entries(legacyIdAliases);
  for (const [mapKey, aliasEntry] of aliasEntries) {
    const trimmedKey = mapKey.trim();
    const trimmedLegacyId = (aliasEntry?.legacyId || '').trim();
    const trimmedTarget = (aliasEntry?.canonicalCardId || '').trim();

    if (!trimmedKey || !trimmedLegacyId || trimmedLegacyId !== trimmedKey) {
      pushIssue({
        code: 'map_key_mismatch',
        severity: 'error',
        affectedId: mapKey,
        ...(trimmedTarget ? { targetId: trimmedTarget } : {}),
        message: `Alias key "${mapKey}" does not match entry.legacyId "${aliasEntry?.legacyId || ''}".`,
      });
    }

    if (!trimmedTarget) {
      pushIssue({
        code: 'dangling_alias_target',
        severity: 'error',
        affectedId: trimmedKey || mapKey,
        message: `Alias "${mapKey}" has an empty canonicalCardId.`,
      });
      continue;
    }

    if (trimmedKey && trimmedTarget === trimmedKey) {
      pushIssue({
        code: 'self_referential_alias',
        severity: 'error',
        affectedId: trimmedKey,
        targetId: trimmedTarget,
        message: `Alias "${trimmedKey}" points to itself.`,
      });
    }

    // Check multi-hop chains and cycles
    if (trimmedTarget !== trimmedKey && legacyIdAliases[trimmedTarget]) {
      const visited = new Set<string>([trimmedKey]);
      let cursor: string | undefined = trimmedTarget;
      let cycleDetected = false;
      while (cursor && legacyIdAliases[cursor]) {
        if (visited.has(cursor)) {
          cycleDetected = true;
          break;
        }
        visited.add(cursor);
        const nextTarget = (legacyIdAliases[cursor]?.canonicalCardId || '').trim();
        if (!nextTarget) break;
        if (visited.has(nextTarget)) {
          cycleDetected = true;
          break;
        }
        cursor = nextTarget;
      }

      if (cycleDetected) {
        pushIssue({
          code: 'alias_cycle_detected',
          severity: 'error',
          affectedId: trimmedKey,
          targetId: trimmedTarget,
          message: `Alias "${trimmedKey}" participates in an alias cycle via "${trimmedTarget}".`,
        });
      } else {
        pushIssue({
          code: 'alias_chain_detected',
          severity: 'error',
          affectedId: trimmedKey,
          targetId: trimmedTarget,
          message: `Alias "${trimmedKey}" points to another alias "${trimmedTarget}" instead of a canonical card.`,
        });
      }
    }

    const targetCard = cardsById[trimmedTarget];
    if (!targetCard) {
      pushIssue({
        code: 'dangling_alias_target',
        severity: 'error',
        affectedId: trimmedKey,
        targetId: trimmedTarget,
        message: `Alias "${trimmedKey}" references missing target "${trimmedTarget}".`,
      });
    } else if (!verifyCardMatchesExpectedIdentity(targetCard, aliasEntry.expectedIdentity)) {
      pushIssue({
        code: 'alias_identity_mismatch',
        severity: 'error',
        affectedId: trimmedKey,
        targetId: trimmedTarget,
        message: `Target "${trimmedTarget}" does not match expected identity (${aliasEntry.expectedIdentity?.cardNumber || ''} ${aliasEntry.expectedIdentity?.name || ''}).`,
      });
    }

    const directCard = trimmedKey ? cardsById[trimmedKey] : undefined;
    if (
      directCard &&
      targetCard &&
      directCard.id !== targetCard.id &&
      !areSameCardIdentity(directCard, targetCard) &&
      !collidingDirectIds[trimmedKey]
    ) {
      pushIssue({
        code: 'undocumented_alias_direct_collision',
        severity: 'error',
        affectedId: trimmedKey,
        targetId: trimmedTarget,
        message: `Alias "${trimmedKey}" collides with distinct direct card "${directCard.id}" (${directCard.name}) without an entry in collidingDirectIds.`,
      });
    }

    // Verify deterministic resolution & shared/readback behavior
    const firstRes = resolveDeckEntryCard({ cardId: trimmedKey, quantity: 1 }, readOnlyCatalog);
    const secondRes = resolveDeckEntryCard({ cardId: trimmedKey, quantity: 1 }, readOnlyCatalog);
    if (summarizeResolutionFingerprint(firstRes) !== summarizeResolutionFingerprint(secondRes)) {
      pushIssue({
        code: 'deterministic_resolution_failed',
        severity: 'error',
        affectedId: trimmedKey,
        targetId: trimmedTarget,
        message: `Resolution for alias "${trimmedKey}" is non-deterministic.`,
      });
    }

    if (firstRes.status === 'resolved' && !collidingDirectIds[trimmedKey]) {
      const readbackRes = resolveDeckEntryCard(
        { cardId: firstRes.canonicalCardId, quantity: 1 },
        readOnlyCatalog
      );
      if (
        readbackRes.status !== 'resolved' ||
        readbackRes.canonicalCardId !== firstRes.canonicalCardId
      ) {
        pushIssue({
          code: 'deterministic_resolution_failed',
          severity: 'error',
          affectedId: trimmedKey,
          targetId: firstRes.canonicalCardId,
          message: `Canonical readback for "${firstRes.canonicalCardId}" did not resolve back cleanly.`,
        });
      }

      if (!collidingDirectIds[firstRes.canonicalCardId]) {
        const sharedCheck = verifyPersistableSharedDeckResolution(
          resolveSharedDeckPayload(
            [
              {
                cardId: trimmedKey,
                cardNumber: aliasEntry.expectedIdentity?.cardNumber || '',
                name: aliasEntry.expectedIdentity?.name || '',
                quantity: 1,
              },
            ],
            readOnlyCatalog
          ),
          readOnlyCatalog
        );
        const sharedEntryRes = sharedCheck.entries[0]?.resolution;
        if (
          !sharedEntryRes ||
          sharedEntryRes.status !== 'resolved' ||
          sharedEntryRes.canonicalCardId !== firstRes.canonicalCardId
        ) {
          pushIssue({
            code: 'shared_readback_failed',
            severity: 'error',
            affectedId: trimmedKey,
            targetId: firstRes.canonicalCardId,
            message: `Shared payload readback verification failed for alias "${trimmedKey}".`,
          });
        }
      }
    }
  }

  const collisionEntries = Object.entries(collidingDirectIds);
  for (const [mapKey, collisionEntry] of collisionEntries) {
    const trimmedKey = mapKey.trim();
    const trimmedCollidingId = (collisionEntry?.collidingId || '').trim();
    const trimmedCanonId = (collisionEntry?.canonicalCardId || '').trim();
    const aliasEntry = trimmedKey ? legacyIdAliases[trimmedKey] : undefined;
    const trimmedLegacyId = (
      collisionEntry?.legacyTargetCardId ||
      aliasEntry?.canonicalCardId ||
      ''
    ).trim();

    if (!trimmedKey || !trimmedCollidingId || trimmedCollidingId !== trimmedKey) {
      pushIssue({
        code: 'map_key_mismatch',
        severity: 'error',
        affectedId: mapKey,
        ...(trimmedCanonId ? { targetId: trimmedCanonId } : {}),
        message: `Collision key "${mapKey}" does not match entry.collidingId "${collisionEntry?.collidingId || ''}".`,
      });
    }

    const canonIden = collisionEntry?.canonicalIdentity;
    const legacyIden = collisionEntry?.legacyIdentity;
    const hasBothIdentities = Boolean(
      canonIden?.cardNumber?.trim() &&
        canonIden?.name?.trim() &&
        legacyIden?.cardNumber?.trim() &&
        legacyIden?.name?.trim()
    );
    if (
      !hasBothIdentities ||
      (areSameCardIdentity(canonIden, legacyIden) &&
        normalizeReprintBaseName(canonIden.name) === normalizeReprintBaseName(legacyIden.name))
    ) {
      pushIssue({
        code: 'invalid_collision_identities',
        severity: 'error',
        affectedId: trimmedKey || mapKey,
        message: `Collision entry "${trimmedKey || mapKey}" must define two distinct card identities.`,
      });
    }

    const directCard = trimmedKey ? cardsById[trimmedKey] : undefined;
    const canonByTarget = trimmedCanonId ? cardsById[trimmedCanonId] : undefined;
    const canonCandidateRaw = canonByTarget || directCard;
    const legacyCandidateRaw = trimmedLegacyId ? cardsById[trimmedLegacyId] : undefined;

    const canonMatchesCanonIdentity = Boolean(
      canonCandidateRaw &&
        canonIden &&
        verifyCardMatchesExpectedIdentity(canonCandidateRaw, canonIden)
    );
    const canonCandidateIsStaleLegacy = Boolean(
      canonCandidateRaw &&
        legacyIden &&
        verifyCardMatchesExpectedIdentity(canonCandidateRaw, legacyIden)
    );
    const legacyVerified = Boolean(
      legacyCandidateRaw &&
        legacyIden &&
        verifyCardMatchesExpectedIdentity(legacyCandidateRaw, legacyIden)
    );

    if (trimmedLegacyId && !legacyCandidateRaw) {
      pushIssue({
        code: 'collision_legacy_missing',
        severity: 'error',
        affectedId: trimmedKey,
        targetId: trimmedLegacyId,
        message: `Collision entry "${trimmedKey}" references missing legacy target "${trimmedLegacyId}".`,
      });
    } else if (legacyCandidateRaw && legacyIden && !legacyVerified) {
      pushIssue({
        code: 'collision_legacy_identity_mismatch',
        severity: 'error',
        affectedId: trimmedKey,
        targetId: trimmedLegacyId,
        message: `Legacy target "${trimmedLegacyId}" for collision "${trimmedKey}" failed expected identity verification.`,
      });
    }

    if (!canonByTarget && !directCard && !legacyVerified) {
      pushIssue({
        code: 'collision_canonical_missing',
        severity: 'error',
        affectedId: trimmedKey,
        ...(trimmedCanonId ? { targetId: trimmedCanonId } : {}),
        message: `Collision entry "${trimmedKey}" has neither a canonical record nor a verified legacy record in cardsById.`,
      });
    } else if (canonCandidateRaw && !canonMatchesCanonIdentity) {
      if (!(canonCandidateIsStaleLegacy && legacyVerified)) {
        pushIssue({
          code: 'collision_canonical_identity_mismatch',
          severity: 'error',
          affectedId: trimmedKey,
          targetId: trimmedCanonId || trimmedKey,
          message: `Canonical candidate "${trimmedCanonId || trimmedKey}" for collision "${trimmedKey}" failed identity verification.`,
        });
      }
    }

    // Fail-closed & deterministic verification
    const hintless1 = resolveDeckEntryCard({ cardId: trimmedKey, quantity: 1 }, readOnlyCatalog);
    const hintless2 = resolveDeckEntryCard({ cardId: trimmedKey, quantity: 1 }, readOnlyCatalog);
    if (summarizeResolutionFingerprint(hintless1) !== summarizeResolutionFingerprint(hintless2)) {
      pushIssue({
        code: 'deterministic_resolution_failed',
        severity: 'error',
        affectedId: trimmedKey,
        message: `Collision resolution for "${trimmedKey}" is non-deterministic.`,
      });
    }

    if (canonMatchesCanonIdentity && hintless1.status !== 'ambiguous') {
      pushIssue({
        code: 'collision_not_failing_closed',
        severity: 'error',
        affectedId: trimmedKey,
        ...(trimmedCanonId ? { targetId: trimmedCanonId } : {}),
        message: `Collision "${trimmedKey}" did not fail closed as ambiguous when canonical identity matched.`,
      });
    }

    if (!canonMatchesCanonIdentity && !legacyVerified && hintless1.status === 'resolved') {
      pushIssue({
        code: 'collision_not_failing_closed',
        severity: 'error',
        affectedId: trimmedKey,
        message: `Collision "${trimmedKey}" silently resolved even though neither identity verified.`,
      });
    }

    // Hintless shared payload readback must also fail closed when canonical identity matches
    if (canonMatchesCanonIdentity) {
      const sharedHintless = verifyPersistableSharedDeckResolution(
        resolveSharedDeckPayload(
          [{ cardId: trimmedKey, cardNumber: '', name: '', quantity: 1 }],
          readOnlyCatalog
        ),
        readOnlyCatalog
      );
      if (sharedHintless.entries[0]?.resolution.status === 'resolved') {
        pushIssue({
          code: 'collision_not_failing_closed',
          severity: 'error',
          affectedId: trimmedKey,
          message: `Hintless shared payload resolution for collision "${trimmedKey}" resolved without disambiguation.`,
        });
      }
    }
  }

  const affectedIds = Array.from(new Set(issues.map((i) => i.affectedId).filter(Boolean)));
  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;

  return {
    valid: errorCount === 0,
    checkedAliasCount: aliasEntries.length,
    checkedCollisionCount: collisionEntries.length,
    checkedCardCount: Object.keys(cardsById).length,
    issues,
    affectedIds,
    errorCount,
    warningCount,
  };
}

export interface CatalogSourceIdDifference {
  bundledId: string;
  publicCardId: string;
  cardNumber: string;
  name: string;
  setCode: string;
  isRevival: boolean;
  isToken: boolean;
}

export interface CatalogSourceIdDiagnosticResult {
  bundledCount: number;
  publicCount: number;
  matchingIdentityDifferentIdCount: number;
  differences: CatalogSourceIdDifference[];
}

export function diagnoseCatalogSourceIdDifferences(
  bundledCards: ReadonlyArray<BattleSpiritsCard>,
  publicCards: ReadonlyArray<BattleSpiritsCard>
): CatalogSourceIdDiagnosticResult {
  const publicByCompositeKey = new Map<string, BattleSpiritsCard>();
  for (const pubCard of publicCards) {
    if (!pubCard || !pubCard.id) continue;
    const key = buildCompositeCardIdentityKey(pubCard);
    if (!publicByCompositeKey.has(key)) {
      publicByCompositeKey.set(key, pubCard);
    }
  }

  const differences: CatalogSourceIdDifference[] = [];
  for (const bundledCard of bundledCards) {
    if (!bundledCard || !bundledCard.id) continue;
    const key = buildCompositeCardIdentityKey(bundledCard);
    const matchedPublic = publicByCompositeKey.get(key);
    if (
      matchedPublic &&
      matchedPublic.id !== bundledCard.id &&
      areSameCardIdentity(bundledCard, matchedPublic)
    ) {
      differences.push({
        bundledId: bundledCard.id,
        publicCardId: matchedPublic.id,
        cardNumber: matchedPublic.cardNumber || bundledCard.cardNumber || '',
        name: matchedPublic.name || bundledCard.name || '',
        setCode: matchedPublic.setCode || bundledCard.setCode || '',
        isRevival: isRevivalCard(matchedPublic),
        isToken: isTokenCard(matchedPublic),
      });
    }
  }

  return {
    bundledCount: bundledCards.length,
    publicCount: publicCards.length,
    matchingIdentityDifferentIdCount: differences.length,
    differences,
  };
}

// ============================================================================
// STAGE 8.3 — Cloud Sync Limits Inspection & Oversized Local Deck Preservation
// ============================================================================

export const CLOUD_SYNC_MAX_ENTRIES = 100;
export const CLOUD_SYNC_MAX_CARD_ID_LENGTH = 128;
export const CLOUD_SYNC_MAX_QUANTITY = 20;

export type CloudSyncDeckLimitKind =
  | 'entries_over_100'
  | 'card_id_over_128'
  | 'quantity_over_20';

export interface CloudSyncDeckLimitReport {
  deckId: string;
  deckName: string;
  exceedsLimits: boolean;
  entryCount: number;
  overlongCardIdCount: number;
  maxCardIdLength: number;
  overQuantityCount: number;
  maxQuantity: number;
  exceededLimits: CloudSyncDeckLimitKind[];
}

export interface CloudSyncLibraryLimitReport {
  hasOversizedDecks: boolean;
  oversizedDecks: CloudSyncDeckLimitReport[];
  normalDeckCount: number;
  exceededLimitKinds: CloudSyncDeckLimitKind[];
  signature: string;
}

export function inspectDeckCloudSyncLimits(
  deck: Pick<Deck, 'id' | 'name' | 'entries'>
): CloudSyncDeckLimitReport {
  const validEntries = Array.isArray(deck?.entries)
    ? deck.entries.filter((e) => e && typeof e.cardId === 'string' && e.cardId.length > 0 && e.quantity > 0)
    : [];

  let overlongCardIdCount = 0;
  let maxCardIdLength = 0;
  let overQuantityCount = 0;
  let maxQuantity = 0;

  for (const entry of validEntries) {
    const idLen = String(entry.cardId).length;
    if (idLen > maxCardIdLength) maxCardIdLength = idLen;
    if (idLen > CLOUD_SYNC_MAX_CARD_ID_LENGTH) {
      overlongCardIdCount++;
    }
    const qty = Math.round(Number(entry.quantity) || 0);
    if (qty > maxQuantity) maxQuantity = qty;
    if (qty > CLOUD_SYNC_MAX_QUANTITY) {
      overQuantityCount++;
    }
  }

  const exceededLimits: CloudSyncDeckLimitKind[] = [];
  if (validEntries.length > CLOUD_SYNC_MAX_ENTRIES) {
    exceededLimits.push('entries_over_100');
  }
  if (overlongCardIdCount > 0) {
    exceededLimits.push('card_id_over_128');
  }
  if (overQuantityCount > 0) {
    exceededLimits.push('quantity_over_20');
  }

  return {
    deckId: String(deck?.id || ''),
    deckName: String(deck?.name || 'Untitled Deck'),
    exceedsLimits: exceededLimits.length > 0,
    entryCount: validEntries.length,
    overlongCardIdCount,
    maxCardIdLength,
    overQuantityCount,
    maxQuantity,
    exceededLimits,
  };
}

export function inspectDecksCloudSyncLimits(
  decks: ReadonlyArray<Pick<Deck, 'id' | 'name' | 'entries'>>
): CloudSyncLibraryLimitReport {
  const safeDecks = Array.isArray(decks) ? decks : [];
  const reports = safeDecks.map((d) => inspectDeckCloudSyncLimits(d));
  const oversizedDecks = reports.filter((r) => r.exceedsLimits);
  const kindSet = new Set<CloudSyncDeckLimitKind>();
  for (const report of oversizedDecks) {
    for (const kind of report.exceededLimits) {
      kindSet.add(kind);
    }
  }
  const exceededLimitKinds = Array.from(kindSet);
  const signature = oversizedDecks
    .map(
      (d) =>
        `${d.deckId}:${d.exceededLimits.join(',')}:${d.entryCount}:${d.overlongCardIdCount}:${d.overQuantityCount}`
    )
    .join('|');

  return {
    hasOversizedDecks: oversizedDecks.length > 0,
    oversizedDecks,
    normalDeckCount: safeDecks.length - oversizedDecks.length,
    exceededLimitKinds,
    signature,
  };
}

export function formatCloudSyncLimitList(kinds: ReadonlyArray<CloudSyncDeckLimitKind>): string[] {
  const labels: string[] = [];
  if (kinds.includes('entries_over_100')) {
    labels.push(`more than ${CLOUD_SYNC_MAX_ENTRIES} entries`);
  }
  if (kinds.includes('card_id_over_128')) {
    labels.push(`card IDs longer than ${CLOUD_SYNC_MAX_CARD_ID_LENGTH} characters`);
  }
  if (kinds.includes('quantity_over_20')) {
    labels.push(`quantities greater than ${CLOUD_SYNC_MAX_QUANTITY}`);
  }
  return labels;
}

export function formatCloudSyncOversizedWarning(
  report: CloudSyncLibraryLimitReport | CloudSyncDeckLimitReport
): string {
  const isLibrary = 'oversizedDecks' in report;
  const exceededKinds = isLibrary ? report.exceededLimitKinds : report.exceededLimits;
  if (exceededKinds.length === 0) return '';

  const limitLabels = formatCloudSyncLimitList(exceededKinds).join(', ');
  if (isLibrary) {
    const names = report.oversizedDecks.map((d) => `"${d.deckName}"`).join(', ');
    const plural = report.oversizedDecks.length > 1;
    return `Cloud sync limit notice: ${names} ${plural ? 'exceed' : 'exceeds'} Firestore limits (${limitLabels}). Your full local ${plural ? 'decks remain' : 'deck remains'} intact and editable here; any cloud copy may be incomplete or normalized to Firestore limits (100 entries, 128-character card IDs, max quantity 20), while normal-sized decks continue syncing normally.`;
  }

  return `Cloud sync limit notice: "${report.deckName}" exceeds Firestore limits (${limitLabels}). Your full local deck remains intact and editable here; any cloud copy may be incomplete or normalized to Firestore limits (100 entries, 128-character card IDs, max quantity 20), while normal-sized decks continue syncing normally.`;
}

export function mergeCloudLibraryWithLocalDecks(params: {
  cloudDecks: Deck[];
  localDecks: Deck[];
  presetDeckIds: ReadonlySet<string>;
}): {
  mergedDecks: Deck[];
  localUnsavedDecks: Deck[];
  preservedOversizedLocalDeckIds: string[];
} {
  const cloudDecks = Array.isArray(params.cloudDecks) ? params.cloudDecks : [];
  const localDecks = Array.isArray(params.localDecks) ? params.localDecks : [];
  const localById = new Map<string, Deck>();
  for (const localDeck of localDecks) {
    if (localDeck?.id && !localById.has(localDeck.id)) {
      localById.set(localDeck.id, localDeck);
    }
  }

  const preservedOversizedLocalDeckIds: string[] = [];
  const mergedCloudOrPreservedLocal = cloudDecks.map((cloudDeck) => {
    const localMatch = localById.get(cloudDeck.id);
    if (localMatch && inspectDeckCloudSyncLimits(localMatch).exceedsLimits) {
      preservedOversizedLocalDeckIds.push(localMatch.id);
      return localMatch;
    }
    return cloudDeck;
  });

  const cloudDeckIds = new Set(cloudDecks.map((d) => d.id));
  const localUnsavedDecks = localDecks.filter(
    (d) =>
      !cloudDeckIds.has(d.id) &&
      (cloudDecks.length === 0 || !params.presetDeckIds.has(d.id))
  );

  return {
    mergedDecks: [...mergedCloudOrPreservedLocal, ...localUnsavedDecks],
    localUnsavedDecks,
    preservedOversizedLocalDeckIds,
  };
}

