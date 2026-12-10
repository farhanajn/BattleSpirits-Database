import type {
  BattleSpiritsCard,
  CardType,
  Deck,
  DeckEntry,
  GameFormat,
} from '../types/card.ts';
import {
  extractCardTenseiSideHint,
  resolveCanonicalIdentitySetCode,
} from './cardIdentity.ts';
import {
  getMaxCardCopies,
  isPlaceholderSetCode,
  isRevivalCard,
  isTokenCard,
} from './cardRules.ts';
import {
  aggregateDeckEntries,
  getCardFormatLegality,
  getVerifiedCardFormats,
  resolveDeckEntries,
  resolveDeckEntryCard,
  type AggregatedResolvedDeckRow,
  type DeckCardFormatLegality,
  type DeckCardResolutionCatalog,
  type DeckEntryResolution,
  type ResolvedDeckSummary,
} from './deckCardResolution.ts';
import {
  encodeTextMetaValue,
  parseDeckMetadataLine,
  parseDecklistText,
  parsePreservedTextMetadataLine,
  parseResolvedTextMetadataLine,
  verifyResolvedTextMetadataCard,
  type DecklistImportResult,
  type PreservedTextMetadata,
  type ResolvedTextMetadata,
} from './decklistImport.ts';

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

export type DeckRecoveryDetectedFormat =
  | 'empty'
  | 'annotated-text'
  | 'json'
  | 'csv'
  | 'plain-text';

export interface DeckRecoveryInspectionResult {
  format: DeckRecoveryDetectedFormat;
  error?: string;
  recoveredDeck?: RecoveredExportedDeck;
  textImportPreview?: DecklistImportResult;
}

export function stripUtf8Bom(raw: string): string {
  return String(raw ?? '').replace(/^\uFEFF/, '');
}

const ALL_EXPORT_TYPES: CardType[] = ['Spirit', 'Ultimate', 'Brave', 'Nexus', 'Magic'];

const TYPE_ORDER: Record<CardType, number> = {
  Spirit: 0,
  Ultimate: 1,
  Brave: 2,
  Nexus: 3,
  Magic: 4,
};

export function normalizeDeckFormatForExport(rawFormat?: unknown): GameFormat {
  return rawFormat === 'Standard' ? 'Standard' : 'Eternal';
}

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
  const deckFormat: GameFormat = normalizeDeckFormatForExport(deck?.format);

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
  const slug = (deck?.name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const fmt = normalizeDeckFormatForExport(deck?.format) === 'Standard' ? 'std' : 'etn';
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
  const deckFormat = normalizeDeckFormatForExport(deck?.format);

  const payload = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    deck: {
      id: deck.id,
      name: deck.name,
      format: deckFormat,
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
  const deckFormat = normalizeDeckFormatForExport(deck?.format);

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
  const normName = (card.name || '').normalize('NFKC');
  const normNumber = (card.cardNumber || '').normalize('NFKC').trim().toUpperCase();
  const hasRecognizedNameMarker = /[\[(]\s*(?:revival|rv)\s*[\])]/i.test(normName);
  const hasRecognizedNumberMarker = /-RV(?:$|[A-Z0-9])/i.test(normNumber);
  const needsExplicitRevivalTag =
    isRevivalCard(card) && !hasRecognizedNameMarker && !hasRecognizedNumberMarker;
  return needsExplicitRevivalTag ? `${card.name} (Revival)` : card.name;
}

function sanitizeTextExportLineText(value: string): string {
  return String(value ?? '')
    .replace(/\r\n?/g, ' ')
    .replace(/[\n\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function formatVisibleDeckHeaderName(rawName: string): {
  visibleName: string;
  needsDeckMetaComment: boolean;
} {
  const raw = String(rawName ?? '');
  const singleLine = sanitizeTextExportLineText(raw);
  const startsWithRecoveryMarker = /^\s*\[(AMBIGUOUS|UNRESOLVED|RESOLVED|DECK)\]/i.test(
    singleLine
  );
  const visibleBase = singleLine || 'Untitled Deck';
  const visibleName = startsWithRecoveryMarker ? `Deck: ${visibleBase}` : visibleBase;
  const needsDeckMetaComment = raw !== visibleName || startsWithRecoveryMarker;
  return { visibleName, needsDeckMetaComment };
}

export function buildDeckTextString(
  deck: Deck,
  resolvedEntries: ExportableDeckEntry[] = [],
  options?: DeckTextExportOptions
): string {
  const mode = options?.mode || 'grouped';
  const summary = resolveDeckSummaryForExport(deck, resolvedEntries, options);
  const activeFormat: GameFormat = normalizeDeckFormatForExport(deck?.format);
  const hasPreserved =
    summary.ambiguousEntries.length > 0 || summary.unresolvedEntries.length > 0;
  const rawDeckName = typeof deck?.name === 'string' ? deck.name : '';
  const { visibleName: safeHeaderName, needsDeckMetaComment } =
    formatVisibleDeckHeaderName(rawDeckName);

  const lines: string[] = [];

  if (mode === 'compact') {
    lines.push(`// ${safeHeaderName} (${activeFormat} · ${summary.rawTotalCards} cards)`);
    if (hasPreserved) {
      lines.push(
        `// Breakdown: ${summary.resolvedTotalCards} resolved · ${summary.ambiguousTotalCards} ambiguous · ${summary.unresolvedTotalCards} unresolved (preserved)`
      );
    }
    for (const row of summary.rows) {
      const displayName = sanitizeTextExportLineText(formatCardNameForTextExport(row.card));
      const safeCardNumber = sanitizeTextExportLineText(row.card.cardNumber || '');
      lines.push(`${row.quantity} ${safeCardNumber} ${displayName}`);
    }
  } else {
    lines.push(`// ${safeHeaderName} [${activeFormat}] (${summary.rawTotalCards} cards)`);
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
        const displayName = sanitizeTextExportLineText(formatCardNameForTextExport(card));
        const safeCardNumber = sanitizeTextExportLineText(card.cardNumber || '');
        lines.push(`${quantity}x ${displayName} [${safeCardNumber}]`);
      }
    }
  }

  if (summary.ambiguousEntries.length > 0) {
    lines.push('');
    lines.push(`// Ambiguous (Preserved — Requires Disambiguation) (${summary.ambiguousTotalCards})`);
    for (const entry of summary.ambiguousEntries) {
      const candidateList = entry.candidates.map((c) => encodeTextMetaValue(c.id)).join(', ');
      lines.push(
        `// [AMBIGUOUS] ${entry.quantity}x cardId=${encodeTextMetaValue(entry.rawCardId)}${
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
        `// [UNRESOLVED] ${entry.quantity}x cardId=${encodeTextMetaValue(entry.rawCardId)}${
          entry.attemptedAliasTargetId
            ? ` (aliasTarget: ${encodeTextMetaValue(entry.attemptedAliasTargetId)})`
            : ''
        }`
      );
    }
  }

  const shouldEmitDeckMeta =
    needsDeckMetaComment || summary.rows.length > 0 || hasPreserved;

  if (summary.rows.length > 0) {
    lines.push('');
    lines.push('// Canonical Recovery Metadata');
    if (shouldEmitDeckMeta) {
      lines.push(
        `// [DECK] name=${encodeTextMetaValue(rawDeckName)} format=${activeFormat}`
      );
    }
    for (const { canonicalCardId, card, quantity } of summary.rows) {
      const tenseiSide = extractCardTenseiSideHint(card);
      const tokenFlag = isTokenCard(card);
      const exportSetCode = !isPlaceholderSetCode(card.setCode)
        ? (card.setCode || '').trim()
        : resolveCanonicalIdentitySetCode(card) || (card.setCode || '').trim();
      const parts = [
        `// [RESOLVED] ${quantity}x`,
        `cardId=${encodeTextMetaValue(canonicalCardId)}`,
        `cardNumber=${encodeTextMetaValue(card.cardNumber || '')}`,
        `setCode=${encodeTextMetaValue(exportSetCode)}`,
        `version=${isRevivalCard(card) ? 'Revival' : 'Original'}`,
        ...(tenseiSide ? [`tenseiSide=${tenseiSide}`] : []),
        ...(tokenFlag ? ['isToken=true'] : []),
        `name=${encodeTextMetaValue(card.name || '')}`,
      ];
      lines.push(parts.join(' '));
    }
  } else if (shouldEmitDeckMeta) {
    lines.push('');
    lines.push(
      `// [DECK] name=${encodeTextMetaValue(rawDeckName)} format=${activeFormat}`
    );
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
    const normalized = stripUtf8Bom(jsonString);
    const parsed = JSON.parse(normalized) as {
      deck?: { name?: string; format?: string; archetype?: string };
      cards?: Array<{ cardId?: string; quantity?: number }>;
      ambiguousEntries?: Array<{ rawCardId?: string; cardId?: string; quantity?: number }>;
      unresolvedEntries?: Array<{ rawCardId?: string; cardId?: string; quantity?: number }>;
    };
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      !Array.isArray(parsed.cards)
    ) {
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
    const format: GameFormat = normalizeDeckFormatForExport(parsed.deck?.format);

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

function validateAndParseCsvRows(csvString: string): { rows: string[][]; error?: string } {
  const input = stripUtf8Bom(csvString);
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;
  let justClosedQuote = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
          justClosedQuote = true;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (justClosedQuote) {
      if (ch === ',') {
        row.push(cell);
        cell = '';
        justClosedQuote = false;
      } else if (ch === '\r') {
        if (input[i + 1] === '\n') i++;
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
        justClosedQuote = false;
      } else if (ch === '\n') {
        row.push(cell);
        rows.push(row);
        row = [];
        cell = '';
        justClosedQuote = false;
      } else {
        return {
          rows: [],
          error: 'Malformed CSV backup: unexpected character after closing quote.',
        };
      }
      continue;
    }

    if (ch === '"') {
      if (cell.length > 0) {
        return {
          rows: [],
          error: 'Malformed CSV backup: unexpected quote inside an unquoted cell.',
        };
      }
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

  if (inQuotes) {
    return {
      rows: [],
      error: 'Malformed CSV backup: unterminated quoted cell.',
    };
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return { rows };
}

export function recoverDeckFromCsvString(
  csvString: string,
  catalog: DeckCardResolutionCatalog
): RecoveredExportedDeck | null {
  const { rows, error } = validateAndParseCsvRows(csvString);
  if (error || rows.length === 0) return null;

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

function buildDeterministicMismatchCardId(
  rawCardId: string,
  catalog: DeckCardResolutionCatalog
): string {
  const clean = (rawCardId || '').trim() || 'unknown';
  let hash = 0x811c9dc5;
  for (let i = 0; i < clean.length; i++) {
    hash ^= clean.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const suffix = (hash >>> 0).toString(16).padStart(8, '0');
  const maxPrefixLen = Math.max(8, 128 - 'unverified:'.length - 1 - suffix.length);
  const safeSlug = clean.replace(/[^a-zA-Z0-9:_-]+/g, '_').slice(0, maxPrefixLen);
  let candidate = `unverified:${safeSlug}-${suffix}`.slice(0, 128);
  let salt = 1;
  while (
    catalog.cardsById?.[candidate] ||
    catalog.legacyIdAliases?.[candidate] ||
    catalog.collidingDirectIds?.[candidate]
  ) {
    const saltSuffix = `-${salt++}`;
    candidate = `unverified:${safeSlug.slice(0, Math.max(4, maxPrefixLen - saltSuffix.length))}-${suffix}${saltSuffix}`.slice(
      0,
      128
    );
  }
  return candidate;
}

export function recoverDeckFromTextExport(
  text: string,
  catalog: DeckCardResolutionCatalog
): RecoveredExportedDeck {
  const normalizedText = stripUtf8Bom(text);
  const allCards = Array.isArray(catalog.allCards)
    ? catalog.allCards
    : Object.values(catalog.cardsById || {});
  const rawLines = normalizedText.split(/\r\n|\r|\n|\u2028|\u2029/);

  const resolvedMetas: ResolvedTextMetadata[] = [];
  const preservedMetas: PreservedTextMetadata[] = [];
  let explicitDeckName: string | undefined;
  let explicitDeckFormat: GameFormat | undefined;

  for (const rawLine of rawLines) {
    const deckMeta = parseDeckMetadataLine(rawLine);
    if (deckMeta) {
      if (typeof deckMeta.name === 'string' && deckMeta.name.length > 0) {
        explicitDeckName = deckMeta.name;
      }
      if (deckMeta.format) {
        explicitDeckFormat = deckMeta.format;
      }
      continue;
    }

    const resolvedMeta = parseResolvedTextMetadataLine(rawLine);
    if (resolvedMeta) {
      resolvedMetas.push(resolvedMeta);
      continue;
    }

    const preservedMeta = parsePreservedTextMetadataLine(rawLine);
    if (preservedMeta) {
      preservedMetas.push(preservedMeta);
    }
  }

  const parsed = parseDecklistText(normalizedText, allCards);
  const rawItems: { cardId: string; quantity: number; isPreservedRaw?: boolean }[] = [];

  if (resolvedMetas.length > 0) {
    const idCounts = new Map<string, number>();
    for (const card of allCards) {
      if (!card || !card.id) continue;
      idCounts.set(card.id, (idCounts.get(card.id) || 0) + 1);
    }

    for (const meta of resolvedMetas) {
      const cleanId = meta.cardId.trim();
      const idOccurrences = idCounts.get(cleanId) || 0;
      const resolution = resolveDeckEntryCard(
        { cardId: meta.cardId, quantity: meta.quantity },
        catalog
      );

      if (resolution.status !== 'resolved') {
        rawItems.push({
          cardId: meta.cardId,
          quantity: meta.quantity,
          isPreservedRaw: true,
        });
        continue;
      }

      const canonicalOccurrences = idCounts.get(resolution.canonicalCardId) || 0;
      if (
        idOccurrences > 1 ||
        canonicalOccurrences > 1 ||
        !verifyResolvedTextMetadataCard(resolution.card, meta)
      ) {
        rawItems.push({
          cardId: buildDeterministicMismatchCardId(meta.cardId, catalog),
          quantity: meta.quantity,
          isPreservedRaw: true,
        });
        continue;
      }

      rawItems.push({
        cardId: resolution.canonicalCardId,
        quantity: meta.quantity,
      });
    }
  } else {
    for (const item of parsed.aggregatedEntries) {
      rawItems.push({
        cardId: item.card.id,
        quantity: item.quantity,
      });
    }
  }

  for (const preserved of preservedMetas) {
    if (preserved.cardId.trim() && preserved.quantity > 0) {
      rawItems.push({
        cardId: preserved.cardId,
        quantity: preserved.quantity,
        isPreservedRaw: true,
      });
    }
  }

  const { entries, cappedCards } = finalizeRecoveredDeckEntries(rawItems, catalog);
  const summary = aggregateDeckEntries(entries, catalog);
  const format: GameFormat = normalizeDeckFormatForExport(
    explicitDeckFormat ?? parsed.detectedFormat
  );

  return {
    name: explicitDeckName || parsed.detectedDeckName || 'Recovered Deck',
    format,
    archetype: `${format} Build`,
    entries,
    summary,
    preservedAmbiguousCount: summary.ambiguousTotalCards,
    preservedUnresolvedCount: summary.unresolvedTotalCards,
    cappedCards,
  };
}

const STAGE5_ANNOTATED_TEXT_REGEX = /^\s*\/\/\s*\[(DECK|RESOLVED|AMBIGUOUS|UNRESOLVED)\]/m;
const KNOWN_CSV_HEADER_NAMES = new Set([
  'deck name',
  'format',
  'quantity',
  'qty',
  'card number',
  'card name',
  'japanese name',
  'type',
  'colors',
  'cost',
  'rarity',
  'set code',
  'set name',
  'restriction',
  'legal formats',
  'version',
  'status',
  'card id',
  'cardid',
  'resolution notes',
]);

function looksLikeCsvHeaderText(normalizedInput: string): boolean {
  const lines = normalizedInput.split(/\r\n|\r|\n/);
  const firstNonEmpty = lines.find((line) => line.trim().length > 0);
  if (!firstNonEmpty || !firstNonEmpty.includes(',')) return false;

  // Decklist lines starting with quantities like "3x Dragon, Red [BS01-001]" must remain plain text
  const trimmedFirst = firstNonEmpty.trim();
  if (/^\d+\s*[x×]\s+/i.test(trimmedFirst) || /^[x×]\d+\s+/i.test(trimmedFirst)) {
    return false;
  }

  const headerCheck = validateAndParseCsvRows(firstNonEmpty);
  if (headerCheck.error || headerCheck.rows.length === 0) {
    return false;
  }
  const cells = headerCheck.rows[0].map((c) => c.trim().toLowerCase());
  if (cells.length < 2) return false;

  const hasBothRequired = cells.includes('quantity') && cells.includes('card id');
  if (hasBothRequired) return true;

  const knownHeaderMatches = cells.filter((c) => KNOWN_CSV_HEADER_NAMES.has(c)).length;
  return knownHeaderMatches >= 2;
}

export function inspectDeckRecoveryInput(
  rawInput: string,
  catalog: DeckCardResolutionCatalog,
  options?: { filename?: string; preferredFormat?: GameFormat }
): DeckRecoveryInspectionResult {
  const normalizedInput = stripUtf8Bom(rawInput);
  const trimmed = normalizedInput.trim();
  const normalizedFilename = (options?.filename || '').trim().toLowerCase();
  const isCsvFile = normalizedFilename.endsWith('.csv');
  const isJsonFile = normalizedFilename.endsWith('.json');

  // 1. Blank / whitespace-only input
  if (!trimmed) {
    return { format: 'empty' };
  }

  const isJsonShaped = trimmed.startsWith('{') || trimmed.startsWith('[');

  // 2. Stage 5 annotated text (only when not JSON-shaped and not explicit JSON/CSV file upload)
  if (
    !isJsonShaped &&
    !isJsonFile &&
    !isCsvFile &&
    STAGE5_ANNOTATED_TEXT_REGEX.test(normalizedInput)
  ) {
    const recoveredDeck = recoverDeckFromTextExport(normalizedInput, catalog);
    if (recoveredDeck.entries.length === 0) {
      return {
        format: 'annotated-text',
        recoveredDeck,
        error: 'Annotated deck export contains no recoverable card entries.',
      };
    }
    return {
      format: 'annotated-text',
      recoveredDeck,
    };
  }

  // 3. JSON deck backup (JSON-shaped input or .json upload; never falls back to plain-text)
  if (isJsonShaped || isJsonFile) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(normalizedInput);
    } catch {
      return {
        format: 'json',
        error: 'Invalid JSON deck backup: malformed JSON syntax.',
      };
    }

    if (Array.isArray(parsed)) {
      return {
        format: 'json',
        error: 'Invalid JSON deck backup: expected an object with a "cards" array, not a top-level array.',
      };
    }

    if (!parsed || typeof parsed !== 'object') {
      return {
        format: 'json',
        error: 'Invalid JSON deck backup: expected a JSON object containing a "cards" array.',
      };
    }

    const record = parsed as Record<string, unknown>;
    if (!Array.isArray(record.cards)) {
      return {
        format: 'json',
        error: 'Invalid JSON deck backup: missing required "cards" array.',
      };
    }

    const recoveredDeck = recoverDeckFromJsonString(normalizedInput, catalog);
    if (!recoveredDeck) {
      return {
        format: 'json',
        error: 'Invalid JSON deck backup: failed to recover backup structure.',
      };
    }

    if (recoveredDeck.entries.length === 0) {
      return {
        format: 'json',
        recoveredDeck,
        error: 'JSON deck backup contains no card entries to import.',
      };
    }

    return {
      format: 'json',
      recoveredDeck,
    };
  }

  // 4. CSV deck backup (.csv upload or detected CSV header; never falls back to plain-text)
  if (isCsvFile || looksLikeCsvHeaderText(normalizedInput)) {
    const csvCheck = validateAndParseCsvRows(normalizedInput);
    if (csvCheck.error) {
      return {
        format: 'csv',
        error: csvCheck.error,
      };
    }

    if (csvCheck.rows.length === 0) {
      return {
        format: 'csv',
        error: 'Invalid CSV deck backup: file contains no rows.',
      };
    }

    const headers = csvCheck.rows[0].map((h) => h.trim());
    const missingColumns: string[] = [];
    if (!headers.includes('Quantity')) missingColumns.push('Quantity');
    if (!headers.includes('Card ID')) missingColumns.push('Card ID');

    if (missingColumns.length > 0) {
      return {
        format: 'csv',
        error: `Invalid CSV deck backup: missing required column(s): ${missingColumns.join(', ')}.`,
      };
    }

    const recoveredDeck = recoverDeckFromCsvString(normalizedInput, catalog);
    if (!recoveredDeck) {
      return {
        format: 'csv',
        error: 'Invalid CSV deck backup: could not parse CSV deck rows.',
      };
    }

    if (recoveredDeck.entries.length === 0) {
      return {
        format: 'csv',
        recoveredDeck,
        error: 'CSV deck backup contains no valid card rows to import.',
      };
    }

    return {
      format: 'csv',
      recoveredDeck,
    };
  }

  // 5. Standard plain-text decklists
  const allCards = Array.isArray(catalog.allCards)
    ? catalog.allCards
    : Object.values(catalog.cardsById || {});
  const textImportPreview = parseDecklistText(normalizedInput, allCards, options?.preferredFormat);
  return {
    format: 'plain-text',
    textImportPreview,
  };
}

export function buildLocalRecoveredDeckEntries(params: {
  recoveredEntries: DeckEntry[];
  existingEntries: DeckEntry[];
  mode: 'replace' | 'merge' | 'new';
  catalog?: DeckCardResolutionCatalog;
}): { entries: DeckEntry[]; cappedCards: string[] } {
  const safeIncoming = Array.isArray(params.recoveredEntries) ? params.recoveredEntries : [];
  const safeExisting = Array.isArray(params.existingEntries) ? params.existingEntries : [];
  const effectiveCatalog = params.catalog ?? { cardsById: {}, allCards: [] };

  // Replace / New mode: preserve full fidelity (resolved, ambiguous, unresolved, >128-char IDs, >20 qty, >100 rows)
  if (params.mode !== 'merge') {
    const entries: DeckEntry[] = [];
    for (const item of safeIncoming) {
      if (!item || typeof item.cardId !== 'string') continue;
      const qty = sanitizePositiveQuantity(item.quantity);
      if (!item.cardId.trim() || qty <= 0) continue;
      entries.push({
        cardId: item.cardId,
        quantity: qty,
      });
    }
    return {
      entries,
      cappedCards: [],
    };
  }

  // Merge mode: combine resolved canonical counts under copy caps while keeping ALL preserved
  // (ambiguous & unresolved) entries from both existing and incoming decks verbatim without Firestore limits
  const existingResolutions: DeckEntryResolution[] = resolveDeckEntries(
    safeExisting,
    effectiveCatalog
  );
  const incomingResolutions: DeckEntryResolution[] = resolveDeckEntries(
    safeIncoming,
    effectiveCatalog
  );

  const workingQtyByCanonicalId = new Map<string, number>();
  for (const res of existingResolutions) {
    if (res.status === 'resolved') {
      workingQtyByCanonicalId.set(
        res.canonicalCardId,
        (workingQtyByCanonicalId.get(res.canonicalCardId) || 0) + res.quantity
      );
    }
  }

  const touchedCanonicalIds = new Set<string>();
  const addedCanonicalOrder: string[] = [];
  const cappedCards: string[] = [];
  const incomingPreserved: DeckEntry[] = [];

  for (const res of incomingResolutions) {
    if (res.status !== 'resolved') {
      incomingPreserved.push({
        cardId: res.rawCardId,
        quantity: res.quantity,
      });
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

    const prevQty = workingQtyByCanonicalId.get(res.canonicalCardId) || 0;
    const combined = prevQty + res.quantity;
    const clamped = prevQty >= maxCopies ? prevQty : Math.min(maxCopies, combined);
    if (combined > maxCopies && !cappedCards.includes(res.card.name)) {
      cappedCards.push(res.card.name);
    }

    if (clamped > 0) {
      workingQtyByCanonicalId.set(res.canonicalCardId, clamped);
      touchedCanonicalIds.add(res.canonicalCardId);
      if (!addedCanonicalOrder.includes(res.canonicalCardId)) {
        addedCanonicalOrder.push(res.canonicalCardId);
      }
    }
  }

  const entries: DeckEntry[] = [];
  const emittedCanonicalIds = new Set<string>();

  for (const res of existingResolutions) {
    if (res.status !== 'resolved') {
      entries.push({
        cardId: res.rawCardId,
        quantity: res.quantity,
      });
      continue;
    }

    if (!touchedCanonicalIds.has(res.canonicalCardId)) {
      entries.push({
        cardId: res.rawCardId,
        quantity: res.quantity,
      });
      continue;
    }

    if (!emittedCanonicalIds.has(res.canonicalCardId)) {
      const mergedQty = workingQtyByCanonicalId.get(res.canonicalCardId) || 0;
      if (mergedQty > 0) {
        entries.push({
          cardId: res.canonicalCardId,
          quantity: mergedQty,
        });
      }
      emittedCanonicalIds.add(res.canonicalCardId);
    }
  }

  for (const canonicalId of addedCanonicalOrder) {
    if (emittedCanonicalIds.has(canonicalId)) continue;
    const qty = workingQtyByCanonicalId.get(canonicalId) || 0;
    if (qty > 0) {
      entries.push({
        cardId: canonicalId,
        quantity: qty,
      });
      emittedCanonicalIds.add(canonicalId);
    }
  }

  for (const preserved of incomingPreserved) {
    entries.push(preserved);
  }

  return {
    entries,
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
