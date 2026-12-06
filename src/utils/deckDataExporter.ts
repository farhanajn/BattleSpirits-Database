import type {
  BattleSpiritsCard,
  CardType,
  Deck,
  DeckEntry,
  GameFormat,
} from '../types/card.ts';
import { extractCardTenseiSideHint } from './cardIdentity.ts';
import { getMaxCardCopies, isRevivalCard, isTokenCard } from './cardRules.ts';
import {
  aggregateDeckEntries,
  getCardFormatLegality,
  getVerifiedCardFormats,
  resolveDeckEntryCard,
  type AggregatedResolvedDeckRow,
  type DeckCardFormatLegality,
  type DeckCardResolutionCatalog,
  type ResolvedDeckSummary,
} from './deckCardResolution.ts';
import { parseDecklistText } from './decklistImport.ts';

export interface ExportableDeckEntry {
  card: BattleSpiritsCard;
  quantity: number;
}

export interface DeckExportOptions {
  summary?: ResolvedDeckSummary;
  catalog?: DeckCardResolutionCatalog;
}

export interface DeckTextExportOptions extends DeckExportOptions {
  mode?: 'grouped' | 'compact';
}

export interface DeckImageExportPreflight {
  canExportImage: boolean;
  requiresLossWarning: boolean;
  resolvedTotalCards: number;
  omittedTotalCards: number;
  omittedAmbiguousCount: number;
  omittedUnresolvedCount: number;
  recommendedAlternatives: ('json' | 'csv' | 'text' | 'share')[];
  warningMessage: string | null;
}

export interface DeckImageExportModelRow {
  canonicalCardId: string;
  card: BattleSpiritsCard;
  quantity: number;
  formatLegality: DeckCardFormatLegality;
  isIllegalInStandard: boolean;
  isUnknownFormat: boolean;
  maxCopies: number;
  isCopyViolation: boolean;
  isToken: boolean;
}

export interface DeckImageExportModel {
  deckName: string;
  deckFormat: GameFormat;
  rows: DeckImageExportModelRow[];
  resolvedTotalCards: number;
  rawTotalCards: number;
  omittedTotalCards: number;
  omittedAmbiguousCount: number;
  omittedUnresolvedCount: number;
  formatViolationsCount: number;
  unknownFormatCount: number;
  copyViolationsCount: number;
  hasViolations: boolean;
  omittedNotice: string | null;
}

export interface RecoveredExportedDeck {
  name: string;
  format: GameFormat;
  archetype: string;
  entries: DeckEntry[];
  summary: ResolvedDeckSummary;
  preservedAmbiguousCount: number;
  preservedUnresolvedCount: number;
  cappedCards: string[];
}

const ALL_EXPORT_TYPES: CardType[] = ['Spirit', 'Ultimate', 'Brave', 'Nexus', 'Magic'];

const TYPE_ORDER: Record<CardType, number> = {
  Spirit: 0,
  Ultimate: 1,
  Brave: 2,
  Nexus: 3,
  Magic: 4,
};

function sanitizePositiveQuantity(rawQty: number): number {
  const num = Number(rawQty);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.round(num));
}

function sortAggregatedRowsForExport(
  rows: AggregatedResolvedDeckRow[]
): AggregatedResolvedDeckRow[] {
  return [...rows].sort((a, b) => {
    const tDiff = (TYPE_ORDER[a.card.type] ?? 99) - (TYPE_ORDER[b.card.type] ?? 99);
    if (tDiff !== 0) return tDiff;
    const aCost = Number.isFinite(a.card.cost) ? a.card.cost : 0;
    const bCost = Number.isFinite(b.card.cost) ? b.card.cost : 0;
    if (aCost !== bCost) return aCost - bCost;
    const numDiff = (a.card.cardNumber || '').localeCompare(b.card.cardNumber || '');
    if (numDiff !== 0) return numDiff;
    const setDiff = (a.card.setCode || '').localeCompare(b.card.setCode || '');
    if (setDiff !== 0) return setDiff;
    return a.canonicalCardId.localeCompare(b.canonicalCardId);
  });
}

/**
 * Resolves a deck's entries into a canonical Stage 1-4 `ResolvedDeckSummary` for export.
 *
 * Priority:
 * 1. Explicit `options.summary` from Stage 1-4 `aggregateDeckEntries`.
 * 2. Authoritative `aggregateDeckEntries(deck.entries, options.catalog)` when `catalog` is provided.
 * 3. Backward-compatible fallback consolidating `resolvedEntries` and preserving unaccounted raw `deck.entries`.
 */
export function resolveDeckSummaryForExport(
  deck: Deck,
  resolvedEntries: ExportableDeckEntry[] = [],
  options?: DeckExportOptions
): ResolvedDeckSummary {
  if (options?.summary) {
    return {
      ...options.summary,
      rows: sortAggregatedRowsForExport(options.summary.rows),
    };
  }

  const safeDeckEntries = Array.isArray(deck?.entries) ? deck.entries : [];

  if (options?.catalog) {
    const computed = aggregateDeckEntries(safeDeckEntries, options.catalog);
    return {
      ...computed,
      rows: sortAggregatedRowsForExport(computed.rows),
    };
  }

  // Fallback for legacy 2-arg callers (consolidates duplicate canonical IDs & drops <=0/NaN qty)
  const rowsByCanonicalId = new Map<string, AggregatedResolvedDeckRow>();
  let resolvedTotalCards = 0;

  for (const item of Array.isArray(resolvedEntries) ? resolvedEntries : []) {
    if (!item?.card?.id) continue;
    const qty = sanitizePositiveQuantity(item.quantity);
    if (qty <= 0) continue;
    resolvedTotalCards += qty;

    const existing = rowsByCanonicalId.get(item.card.id);
    if (existing) {
      existing.quantity += qty;
    } else {
      rowsByCanonicalId.set(item.card.id, {
        canonicalCardId: item.card.id,
        card: item.card,
        quantity: qty,
        sourceCardIds: [item.card.id],
        hasLegacyAliasSource: false,
      });
    }
  }

  const resolutions = [] as ResolvedDeckSummary['resolutions'];
  const unresolvedEntries: ResolvedDeckSummary['unresolvedEntries'] = [];
  const ambiguousEntries: ResolvedDeckSummary['ambiguousEntries'] = [];

  const validRawEntries = safeDeckEntries
    .filter((e): e is DeckEntry => Boolean(e && typeof e.cardId === 'string'))
    .map((e) => ({ cardId: e.cardId, quantity: sanitizePositiveQuantity(e.quantity) }))
    .filter((e) => e.quantity > 0);

  const rawTotal = validRawEntries.reduce((sum, e) => sum + e.quantity, 0);
  const directMatchedQty = validRawEntries
    .filter((e) => rowsByCanonicalId.has(e.cardId.trim()))
    .reduce((sum, e) => sum + e.quantity, 0);

  let unresolvedTotalCards = 0;
  if (
    resolvedTotalCards < rawTotal &&
    (resolvedTotalCards === 0 || directMatchedQty === resolvedTotalCards)
  ) {
    for (const raw of validRawEntries) {
      const trimmed = raw.cardId.trim();
      if (!trimmed || !rowsByCanonicalId.has(trimmed)) {
        const res = {
          status: 'unresolved' as const,
          rawCardId: raw.cardId,
          quantity: raw.quantity,
          reason: 'missing_card_id' as const,
        };
        unresolvedEntries.push(res);
        unresolvedTotalCards += raw.quantity;
      }
    }
  }

  const sortedRows = sortAggregatedRowsForExport(Array.from(rowsByCanonicalId.values()));
  for (const row of sortedRows) {
    resolutions.push({
      status: 'resolved',
      rawCardId: row.canonicalCardId,
      quantity: row.quantity,
      card: row.card,
      canonicalCardId: row.canonicalCardId,
      resolutionSource: 'direct_canonical',
      wasAliased: false,
    });
  }
  for (const unres of unresolvedEntries) {
    resolutions.push(unres);
  }

  return {
    rawTotalCards: resolvedTotalCards + unresolvedTotalCards,
    resolvedTotalCards,
    unresolvedTotalCards,
    ambiguousTotalCards: 0,
    rows: sortedRows,
    resolutions,
    unresolvedEntries,
    ambiguousEntries,
  };
}

export function getDeckImageExportPreflight(
  summary: ResolvedDeckSummary
): DeckImageExportPreflight {
  const omittedAmbiguousCount = summary.ambiguousTotalCards;
  const omittedUnresolvedCount = summary.unresolvedTotalCards;
  const omittedTotalCards = omittedAmbiguousCount + omittedUnresolvedCount;
  const canExportImage = summary.rows.length > 0 && summary.resolvedTotalCards > 0;
  const requiresLossWarning = canExportImage && omittedTotalCards > 0;

  let warningMessage: string | null = null;
  if (requiresLossWarning) {
    const parts: string[] = [];
    if (omittedAmbiguousCount > 0) {
      parts.push(`${omittedAmbiguousCount} ambiguous`);
    }
    if (omittedUnresolvedCount > 0) {
      parts.push(`${omittedUnresolvedCount} unresolved`);
    }
    warningMessage =
      `Visual decklist image can only render verified cards (${summary.resolvedTotalCards} cards). ` +
      `${omittedTotalCards} preserved card${omittedTotalCards === 1 ? '' : 's'} (${parts.join(' and ')}) ` +
      `cannot be preserved in a PNG image and will be omitted. Export JSON, CSV, Text, or a Share Link to preserve all card IDs.`;
  } else if (!canExportImage && omittedTotalCards > 0) {
    warningMessage =
      `This deck currently contains only unresolved or ambiguous entries (${omittedTotalCards} cards). ` +
      `Use JSON, CSV, Text, or Share Link to export without losing card IDs.`;
  }

  return {
    canExportImage,
    requiresLossWarning,
    resolvedTotalCards: summary.resolvedTotalCards,
    omittedTotalCards,
    omittedAmbiguousCount,
    omittedUnresolvedCount,
    recommendedAlternatives: ['json', 'csv', 'text', 'share'],
    warningMessage,
  };
}

export function buildDeckImageExportModel(
  deck: Deck,
  resolvedEntries: ExportableDeckEntry[] = [],
  options?: DeckExportOptions
): DeckImageExportModel {
  const summary = resolveDeckSummaryForExport(deck, resolvedEntries, options);
  const deckFormat: GameFormat = deck.format === 'Standard' ? 'Standard' : 'Eternal';

  const rows: DeckImageExportModelRow[] = summary.rows.map((row) => {
    const formatLegality = getCardFormatLegality(row.card, deckFormat);
    const isIllegalInStandard = deckFormat === 'Standard' && formatLegality === 'illegal';
    const isUnknownFormat = formatLegality === 'unknown';
    const token = isTokenCard(row.card);
    const maxCopies = getMaxCardCopies(row.card);
    const isCopyViolation = row.quantity > maxCopies;

    return {
      canonicalCardId: row.canonicalCardId,
      card: row.card,
      quantity: row.quantity,
      formatLegality,
      isIllegalInStandard,
      isUnknownFormat,
      maxCopies,
      isCopyViolation,
      isToken: token,
    };
  });

  const formatViolationsCount = rows.filter((r) => r.isIllegalInStandard).length;
  const unknownFormatCount = rows.filter((r) => r.isUnknownFormat).length;
  const copyViolationsCount = rows.filter((r) => r.isCopyViolation).length;
  const omittedTotalCards = summary.ambiguousTotalCards + summary.unresolvedTotalCards;

  const omittedNotice =
    omittedTotalCards > 0
      ? `Note: ${omittedTotalCards} unresolved/ambiguous card${omittedTotalCards === 1 ? '' : 's'} omitted from image (use JSON/CSV/Text to recover)`
      : null;

  return {
    deckName: deck.name,
    deckFormat,
    rows,
    resolvedTotalCards: summary.resolvedTotalCards,
    rawTotalCards: summary.rawTotalCards,
    omittedTotalCards,
    omittedAmbiguousCount: summary.ambiguousTotalCards,
    omittedUnresolvedCount: summary.unresolvedTotalCards,
    formatViolationsCount,
    unknownFormatCount,
    copyViolationsCount,
    hasViolations: formatViolationsCount > 0 || copyViolationsCount > 0,
    omittedNotice,
  };
}

function buildSafeFilenameBase(deck: Deck): string {
  const slug = (deck.name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const fmt = (deck.format || 'Eternal') === 'Standard' ? 'std' : 'etn';
  const dateStamp = new Date().toISOString().slice(0, 10);
  return `${slug || 'battle-spirits-deck'}-${fmt}-${dateStamp}`;
}

export function buildDeckJsonString(
  deck: Deck,
  resolvedEntries: ExportableDeckEntry[] = [],
  options?: DeckExportOptions
): string {
  const summary = resolveDeckSummaryForExport(deck, resolvedEntries, options);
  const sortedRows = summary.rows;

  const payload = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    deck: {
      id: deck.id,
      name: deck.name,
      format: deck.format || 'Eternal',
      archetype: deck.archetype,
      ...(deck.category ? { category: deck.category } : {}),
      updatedAt: deck.updatedAt,
      totalCards: summary.rawTotalCards,
      resolvedTotalCards: summary.resolvedTotalCards,
      unresolvedTotalCards: summary.unresolvedTotalCards,
      ambiguousTotalCards: summary.ambiguousTotalCards,
      uniqueCards: sortedRows.length,
    },
    cards: sortedRows.map(({ canonicalCardId, card, quantity }) => {
      const verifiedFormats = getVerifiedCardFormats(card);
      const tenseiSide = extractCardTenseiSideHint(card);
      return {
        status: 'resolved' as const,
        quantity,
        cardId: canonicalCardId,
        cardNumber: card.cardNumber,
        name: card.name,
        jpName: card.jpName || '',
        type: card.type,
        color: card.color,
        colors:
          card.colors && card.colors.length > 0
            ? card.colors
            : card.secondaryColor
            ? [card.color, card.secondaryColor]
            : [card.color],
        cost: card.cost,
        rarity: card.rarity,
        setCode: card.setCode,
        setName: card.setName,
        restriction: card.restriction || 'Unlimited',
        formats: verifiedFormats,
        version: isRevivalCard(card) ? 'Revival' : 'Original',
        ...(tenseiSide ? { tenseiSide } : {}),
      };
    }),
    ambiguousEntries: summary.ambiguousEntries.map((entry) => ({
      status: 'ambiguous' as const,
      cardId: entry.rawCardId,
      rawCardId: entry.rawCardId,
      quantity: entry.quantity,
      reason: entry.reason,
      candidateIds: entry.candidates.map((c) => c.id),
      candidates: entry.candidates.map((c) => ({
        cardId: c.id,
        cardNumber: c.cardNumber,
        name: c.name,
        setCode: c.setCode,
        version: isRevivalCard(c) ? 'Revival' : 'Original',
      })),
    })),
    unresolvedEntries: summary.unresolvedEntries.map((entry) => ({
      status: 'unresolved' as const,
      cardId: entry.rawCardId,
      rawCardId: entry.rawCardId,
      quantity: entry.quantity,
      reason: entry.reason,
      ...(entry.attemptedAliasTargetId
        ? { attemptedAliasTargetId: entry.attemptedAliasTargetId }
        : {}),
    })),
  };

  return JSON.stringify(payload, null, 2);
}

function escapeCsvCell(value: string | number): string {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function buildDeckCsvString(
  deck: Deck,
  resolvedEntries: ExportableDeckEntry[] = [],
  options?: DeckExportOptions
): string {
  const summary = resolveDeckSummaryForExport(deck, resolvedEntries, options);
  const sortedRows = summary.rows;
  const deckFormat = deck.format || 'Eternal';

  const headers = [
    'Deck Name',
    'Format',
    'Quantity',
    'Card Number',
    'Card Name',
    'Japanese Name',
    'Type',
    'Colors',
    'Cost',
    'Rarity',
    'Set Code',
    'Set Name',
    'Restriction',
    'Legal Formats',
    'Version',
    'Status',
    'Card ID',
    'Resolution Notes',
  ];

  const resolvedCsvRows = sortedRows.map(({ canonicalCardId, card, quantity }) => {
    const colorsList =
      card.colors && card.colors.length > 0
        ? card.colors
        : card.secondaryColor
        ? [card.color, card.secondaryColor]
        : [card.color];
    const verifiedFormats = getVerifiedCardFormats(card);
    const formatsLabel = verifiedFormats.length > 0 ? verifiedFormats.join(' / ') : 'Unverified';
    const tenseiSide = extractCardTenseiSideHint(card);

    return [
      deck.name,
      deckFormat,
      quantity,
      card.cardNumber,
      card.name,
      card.jpName || '',
      card.type,
      colorsList.join(' / '),
      card.cost,
      card.rarity,
      card.setCode,
      card.setName,
      card.restriction || 'Unlimited',
      formatsLabel,
      isRevivalCard(card) ? 'Revival' : 'Original',
      'Resolved',
      canonicalCardId,
      tenseiSide ? `Tensei Side ${tenseiSide}` : '',
    ]
      .map(escapeCsvCell)
      .join(',');
  });

  const ambiguousCsvRows = summary.ambiguousEntries.map((entry) =>
    [
      deck.name,
      deckFormat,
      entry.quantity,
      '',
      `Ambiguous Entry (${entry.rawCardId})`,
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      'Ambiguous',
      entry.rawCardId,
      `${entry.reason}; candidates=${entry.candidates.map((c) => c.id).join(' | ')}`,
    ]
      .map(escapeCsvCell)
      .join(',')
  );

  const unresolvedCsvRows = summary.unresolvedEntries.map((entry) =>
    [
      deck.name,
      deckFormat,
      entry.quantity,
      '',
      `Unresolved Entry (${entry.rawCardId})`,
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      '',
      'Unresolved',
      entry.rawCardId,
      entry.attemptedAliasTargetId
        ? `${entry.reason}; target=${entry.attemptedAliasTargetId}`
        : entry.reason,
    ]
      .map(escapeCsvCell)
      .join(',')
  );

  return [
    headers.map(escapeCsvCell).join(','),
    ...resolvedCsvRows,
    ...ambiguousCsvRows,
    ...unresolvedCsvRows,
  ].join('\r\n');
}

function formatCardNameForTextExport(card: BattleSpiritsCard): string {
  const needsExplicitRevivalTag =
    isRevivalCard(card) &&
    !/(?:revival|\brv\b)/i.test(card.name || '') &&
    !/-RV(?:$|[A-Z0-9])/i.test(card.cardNumber || '');
  return needsExplicitRevivalTag ? `${card.name} (Revival)` : card.name;
}

export function buildDeckTextString(
  deck: Deck,
  resolvedEntries: ExportableDeckEntry[] = [],
  options?: DeckTextExportOptions
): string {
  const mode = options?.mode || 'grouped';
  const summary = resolveDeckSummaryForExport(deck, resolvedEntries, options);
  const activeFormat: GameFormat = deck.format === 'Standard' ? 'Standard' : 'Eternal';
  const hasPreserved =
    summary.ambiguousEntries.length > 0 || summary.unresolvedEntries.length > 0;

  const lines: string[] = [];

  if (mode === 'compact') {
    lines.push(`// ${deck.name} (${activeFormat} · ${summary.rawTotalCards} cards)`);
    if (hasPreserved) {
      lines.push(
        `// Breakdown: ${summary.resolvedTotalCards} resolved · ${summary.ambiguousTotalCards} ambiguous · ${summary.unresolvedTotalCards} unresolved (preserved)`
      );
    }
    for (const row of summary.rows) {
      const displayName = formatCardNameForTextExport(row.card);
      lines.push(`${row.quantity} ${row.card.cardNumber} ${displayName}`);
    }
  } else {
    lines.push(`// ${deck.name} [${activeFormat}] (${summary.rawTotalCards} cards)`);
    if (hasPreserved) {
      lines.push(
        `// Breakdown: ${summary.resolvedTotalCards} resolved · ${summary.ambiguousTotalCards} ambiguous · ${summary.unresolvedTotalCards} unresolved (preserved)`
      );
    }
    for (const type of ALL_EXPORT_TYPES) {
      const items = summary.rows.filter((row) => row.card.type === type);
      if (items.length === 0) continue;
      const typeQty = items.reduce((s, item) => s + item.quantity, 0);
      lines.push('');
      lines.push(`// ${type} (${typeQty})`);
      for (const { card, quantity } of items) {
        const displayName = formatCardNameForTextExport(card);
        lines.push(`${quantity}x ${displayName} [${card.cardNumber}]`);
      }
    }
  }

  if (summary.ambiguousEntries.length > 0) {
    lines.push('');
    lines.push(`// Ambiguous (Preserved — Requires Disambiguation) (${summary.ambiguousTotalCards})`);
    for (const entry of summary.ambiguousEntries) {
      const candidateList = entry.candidates.map((c) => c.id).join(', ');
      lines.push(
        `// [AMBIGUOUS] ${entry.quantity}x cardId=${entry.rawCardId}${
          candidateList ? ` (candidates: ${candidateList})` : ''
        }`
      );
    }
  }

  if (summary.unresolvedEntries.length > 0) {
    lines.push('');
    lines.push(`// Unresolved (Preserved) (${summary.unresolvedTotalCards})`);
    for (const entry of summary.unresolvedEntries) {
      lines.push(
        `// [UNRESOLVED] ${entry.quantity}x cardId=${entry.rawCardId}${
          entry.attemptedAliasTargetId ? ` (aliasTarget: ${entry.attemptedAliasTargetId})` : ''
        }`
      );
    }
  }

  return lines.join('\n');
}

function finalizeRecoveredDeckEntries(
  rawEntries: { cardId: string; quantity: number; isPreservedRaw?: boolean }[],
  catalog: DeckCardResolutionCatalog
): { entries: DeckEntry[]; cappedCards: string[] } {
  const entries: DeckEntry[] = [];
  const cappedCards: string[] = [];
  const usedQtyByCanonicalId = new Map<string, number>();

  for (const item of rawEntries) {
    const rawId = String(item.cardId || '');
    const qty = sanitizePositiveQuantity(item.quantity);
    if (!rawId.trim() || qty <= 0) continue;

    if (item.isPreservedRaw) {
      entries.push({ cardId: rawId, quantity: qty });
      continue;
    }

    const res = resolveDeckEntryCard({ cardId: rawId, quantity: qty }, catalog);
    if (res.status !== 'resolved') {
      entries.push({ cardId: rawId, quantity: qty });
      continue;
    }

    const maxCopies = getMaxCardCopies(res.card);
    if (maxCopies === 0) {
      const label = isTokenCard(res.card)
        ? `${res.card.name} (Token — outside deck)`
        : `${res.card.name} (Banned)`;
      if (!cappedCards.includes(label)) cappedCards.push(label);
      continue;
    }

    const used = usedQtyByCanonicalId.get(res.canonicalCardId) || 0;
    const remaining = Math.max(0, maxCopies - used);
    if (remaining <= 0) {
      if (!cappedCards.includes(res.card.name)) cappedCards.push(res.card.name);
      continue;
    }
    const kept = Math.min(qty, remaining);
    if (kept < qty && !cappedCards.includes(res.card.name)) {
      cappedCards.push(res.card.name);
    }
    usedQtyByCanonicalId.set(res.canonicalCardId, used + kept);

    const existingIdx = entries.findIndex((e) => e.cardId === res.canonicalCardId);
    if (existingIdx >= 0) {
      entries[existingIdx] = {
        cardId: res.canonicalCardId,
        quantity: entries[existingIdx].quantity + kept,
      };
    } else {
      entries.push({ cardId: res.canonicalCardId, quantity: kept });
    }
  }

  return { entries, cappedCards };
}

export function recoverDeckFromJsonString(
  jsonString: string,
  catalog: DeckCardResolutionCatalog
): RecoveredExportedDeck | null {
  try {
    const parsed = JSON.parse(jsonString) as {
      deck?: { name?: string; format?: string; archetype?: string };
      cards?: Array<{ cardId?: string; quantity?: number }>;
      ambiguousEntries?: Array<{ rawCardId?: string; cardId?: string; quantity?: number }>;
      unresolvedEntries?: Array<{ rawCardId?: string; cardId?: string; quantity?: number }>;
    };
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.cards)) {
      return null;
    }

    const rawItems: { cardId: string; quantity: number; isPreservedRaw?: boolean }[] = [];

    for (const c of parsed.cards) {
      if (!c || typeof c !== 'object') continue;
      const id = String(c.cardId || '');
      const qty = sanitizePositiveQuantity(Number(c.quantity ?? 0));
      if (id.trim() && qty > 0) {
        rawItems.push({ cardId: id, quantity: qty });
      }
    }

    for (const amb of Array.isArray(parsed.ambiguousEntries) ? parsed.ambiguousEntries : []) {
      if (!amb || typeof amb !== 'object') continue;
      const id = String(amb.rawCardId ?? amb.cardId ?? '');
      const qty = sanitizePositiveQuantity(Number(amb.quantity ?? 0));
      if (id.trim() && qty > 0) {
        rawItems.push({ cardId: id, quantity: qty, isPreservedRaw: true });
      }
    }

    for (const unres of Array.isArray(parsed.unresolvedEntries) ? parsed.unresolvedEntries : []) {
      if (!unres || typeof unres !== 'object') continue;
      const id = String(unres.rawCardId ?? unres.cardId ?? '');
      const qty = sanitizePositiveQuantity(Number(unres.quantity ?? 0));
      if (id.trim() && qty > 0) {
        rawItems.push({ cardId: id, quantity: qty, isPreservedRaw: true });
      }
    }

    const { entries, cappedCards } = finalizeRecoveredDeckEntries(rawItems, catalog);
    const summary = aggregateDeckEntries(entries, catalog);
    const format: GameFormat = parsed.deck?.format === 'Standard' ? 'Standard' : 'Eternal';

    return {
      name: String(parsed.deck?.name || 'Recovered Deck'),
      format,
      archetype: String(parsed.deck?.archetype || `${format} Build`),
      entries,
      summary,
      preservedAmbiguousCount: summary.ambiguousTotalCards,
      preservedUnresolvedCount: summary.unresolvedTotalCards,
      cappedCards,
    };
  } catch {
    return null;
  }
}

function parseCsvRows(csvString: string): string[][] {
  const input = csvString.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (input[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return rows;
}

export function recoverDeckFromCsvString(
  csvString: string,
  catalog: DeckCardResolutionCatalog
): RecoveredExportedDeck | null {
  const rows = parseCsvRows(csvString);
  if (rows.length === 0) return null;

  const headers = rows[0].map((h) => h.trim());
  const idxDeckName = headers.indexOf('Deck Name');
  const idxFormat = headers.indexOf('Format');
  const idxQty = headers.indexOf('Quantity');
  const idxStatus = headers.indexOf('Status');
  const idxCardId = headers.indexOf('Card ID');

  if (idxQty < 0 || idxCardId < 0) return null;

  const rawItems: { cardId: string; quantity: number; isPreservedRaw?: boolean }[] = [];
  let name = 'Recovered Deck';
  let format: GameFormat = 'Eternal';

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    if (r.length === 1 && !r[0].trim()) continue;
    if (idxDeckName >= 0 && r[idxDeckName]?.trim()) {
      name = r[idxDeckName].trim();
    }
    if (idxFormat >= 0 && r[idxFormat]?.trim() === 'Standard') {
      format = 'Standard';
    }
    const cardId = r[idxCardId] ?? '';
    const qty = sanitizePositiveQuantity(Number(r[idxQty] ?? 0));
    const status = (idxStatus >= 0 ? r[idxStatus] : '').trim().toLowerCase();
    if (cardId.trim() && qty > 0) {
      rawItems.push({
        cardId,
        quantity: qty,
        isPreservedRaw: status === 'ambiguous' || status === 'unresolved',
      });
    }
  }

  const { entries, cappedCards } = finalizeRecoveredDeckEntries(rawItems, catalog);
  const summary = aggregateDeckEntries(entries, catalog);

  return {
    name,
    format,
    archetype: `${format} Build`,
    entries,
    summary,
    preservedAmbiguousCount: summary.ambiguousTotalCards,
    preservedUnresolvedCount: summary.unresolvedTotalCards,
    cappedCards,
  };
}

export function recoverDeckFromTextExport(
  text: string,
  catalog: DeckCardResolutionCatalog
): RecoveredExportedDeck {
  const allCards = Array.isArray(catalog.allCards)
    ? catalog.allCards
    : Object.values(catalog.cardsById || {});
  const parsed = parseDecklistText(text, allCards);

  const rawItems: { cardId: string; quantity: number; isPreservedRaw?: boolean }[] =
    parsed.aggregatedEntries.map((item) => ({
      cardId: item.card.id,
      quantity: item.quantity,
    }));

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    const preservedMatch = trimmed.match(
      /^\/\/\s*\[(AMBIGUOUS|UNRESOLVED)\]\s*(\d+)\s*x\s+cardId=(.+?)(?:\s+\((?:candidates|aliasTarget):[^)]*\))?$/i
    );
    if (preservedMatch) {
      const qty = sanitizePositiveQuantity(Number(preservedMatch[2]));
      const cardId = preservedMatch[3];
      if (cardId.trim() && qty > 0) {
        rawItems.push({ cardId, quantity: qty, isPreservedRaw: true });
      }
    }
  }

  const { entries, cappedCards } = finalizeRecoveredDeckEntries(rawItems, catalog);
  const summary = aggregateDeckEntries(entries, catalog);
  const format: GameFormat = parsed.detectedFormat === 'Standard' ? 'Standard' : 'Eternal';

  return {
    name: parsed.detectedDeckName || 'Recovered Deck',
    format,
    archetype: `${format} Build`,
    entries,
    summary,
    preservedAmbiguousCount: summary.ambiguousTotalCards,
    preservedUnresolvedCount: summary.unresolvedTotalCards,
    cappedCards,
  };
}

export function exportDeckAsFile(
  deck: Deck,
  resolvedEntries: ExportableDeckEntry[],
  fileFormat: 'json' | 'csv',
  options?: DeckExportOptions
): string {
  const baseName = buildSafeFilenameBase(deck);
  const filename = `${baseName}.${fileFormat}`;

  const content =
    fileFormat === 'json'
      ? buildDeckJsonString(deck, resolvedEntries, options)
      : `\uFEFF${buildDeckCsvString(deck, resolvedEntries, options)}`;

  const mimeType =
    fileFormat === 'json'
      ? 'application/json;charset=utf-8;'
      : 'text/csv;charset=utf-8;';

  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);

  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  window.setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1500);

  return filename;
}
