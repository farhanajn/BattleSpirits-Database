import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Plus,
  Minus,
  Copy,
  Check,
  Trash2,
  AlertTriangle,
  Download,
  Loader2,
  FileText,
  ClipboardPaste,
  X,
  FileDown,
  FileJson,
  FileSpreadsheet,
  Share2,
  Link2,
  Shuffle,
  Search,
  LayoutGrid,
  List,
  Maximize2,
  Cloud,
  Upload,
} from 'lucide-react';
import {
  BattleSpiritsCard,
  BattleSymbolKind,
  CardType,
  Deck,
  DeckEntry,
  GameFormat,
} from '../types/card';
import { ALL_TYPES, COLOR_META } from '../data/theme';
import { CardArtwork } from './CardArtwork';
import { SymbolIcon } from './SymbolIcon';
import { DeckCompositionChart } from './DeckCompositionChart';
import { DeckCostChart } from './DeckCostChart';
import { DeckStatsPanel } from './DeckStatsPanel';
import { DeckD3Charts } from './DeckD3Charts';
import { DeckQuickAddPanel } from './DeckQuickAddPanel';
import { TestHandPanel } from './TestHandPanel';
import { useWikiImagePrefetch } from '../hooks/useWikiImagePrefetch';
import { buildShareDeckUrl } from '../utils/deckShare';
import { getMaxCardCopies, isRevivalCard, isTokenCard } from '../utils/cardRules';
import {
  extractDeckColorsFromEntries,
  loadDeckBuilderPreferences,
  saveDeckBuilderPreferences,
} from '../utils/deckQuickAdd';
import type { ConsolidatedCatalogResult } from '../utils/reprintConsolidation';
import {
  buildDeckTextString,
  buildLocalRecoveredDeckEntries,
  getDeckImageExportPreflight,
  inspectDeckRecoveryInput,
} from '../utils/deckDataExporter';
import {
  applyImportLineCandidateSelections,
  buildImportedDeckEntries,
} from '../utils/decklistImport';
import {
  aggregateDeckEntriesWithSourceIndex,
  formatCloudSyncOversizedWarning,
  getCardFormatLegality,
  getVerifiedCardFormats,
  inspectDeckCloudSyncLimits,
  inspectDecksCloudSyncLimits,
  type DeckCardResolutionCatalog,
  type IndexedPreservedDeckEntry,
  type IndexedResolvedDeckSummary,
  type RemovePreservedDeckEntryTarget,
  type ResolvedDeckSummary,
} from '../utils/deckCardResolution';

const EMPTY_DECK_SUMMARY: ResolvedDeckSummary = {
  rawTotalCards: 0,
  resolvedTotalCards: 0,
  unresolvedTotalCards: 0,
  ambiguousTotalCards: 0,
  rows: [],
  resolutions: [],
  unresolvedEntries: [],
  ambiguousEntries: [],
};

const EMPTY_INDEXED_DECK_SUMMARY: IndexedResolvedDeckSummary = {
  summary: EMPTY_DECK_SUMMARY,
  indexedResolutions: [],
  indexedAmbiguousEntries: [],
  indexedUnresolvedEntries: [],
  indexedPreservedEntries: [],
};

function doRawEntriesMatchSnapshot(
  current: DeckEntry[],
  snapshot: ReadonlyArray<DeckEntry>
): boolean {
  if (!Array.isArray(current) || !Array.isArray(snapshot)) return false;
  if (current.length !== snapshot.length) return false;
  for (let i = 0; i < current.length; i++) {
    const a = current[i];
    const b = snapshot[i];
    if (!a || !b) return false;
    if (a.cardId !== b.cardId) return false;
    if (!Object.is(a.quantity, b.quantity)) return false;
  }
  return true;
}

export const MAX_DECK_IMPORT_FILE_BYTES = 2 * 1024 * 1024;
const SUPPORTED_IMPORT_FILE_EXTENSIONS = ['.json', '.csv', '.txt'] as const;

export function validateDeckImportFile(
  file: { name?: string; size?: number } | null | undefined
): string | null {
  if (!file) {
    return 'No file selected.';
  }
  const lowerName = (file.name || '').trim().toLowerCase();
  const hasSupportedExt = SUPPORTED_IMPORT_FILE_EXTENSIONS.some((ext) =>
    lowerName.endsWith(ext)
  );
  if (!hasSupportedExt) {
    return 'Unsupported file type. Upload a .json, .csv, or .txt deck backup or decklist file.';
  }
  const size = Number(file.size ?? 0);
  if (!Number.isFinite(size) || size < 0) {
    return 'Unable to verify the selected file size.';
  }
  if (size === 0) {
    return 'The selected file is empty.';
  }
  if (size > MAX_DECK_IMPORT_FILE_BYTES) {
    const sizeMb = (size / (1024 * 1024)).toFixed(2);
    return `File is too large (${sizeMb} MB). Maximum supported file size is 2 MB.`;
  }
  return null;
}

export async function readAndValidateDeckImportFile(
  file: { name?: string; size?: number; text?: () => Promise<string> } | null | undefined
): Promise<{ content?: string; filename?: string; error?: string }> {
  const fileErr = validateDeckImportFile(file);
  if (fileErr) {
    return { filename: file?.name || undefined, error: fileErr };
  }
  if (!file || typeof file.text !== 'function') {
    return {
      filename: file?.name || undefined,
      error: `Unable to read "${file?.name || 'file'}". Please check file permissions or paste its contents directly.`,
    };
  }
  try {
    const content = await file.text();
    return { content, filename: file.name };
  } catch {
    return {
      filename: file.name,
      error: `Unable to read "${file.name}". Please check file permissions or paste its contents directly.`,
    };
  }
}

export function getDeckLegalityStatusInfo(params: {
  activeFormat: GameFormat;
  resolvedTotalCards: number;
  preservedTotalCards: number;
  hasViolations: boolean;
  unverifiedFormatCount: number;
}): {
  label: string;
  tone: 'violation' | 'incomplete' | 'review' | 'unverified' | 'legal';
} {
  const shortFormat = params.activeFormat === 'Standard' ? 'STD' : 'ETN';
  if (params.hasViolations) {
    return { label: 'Format / Copy Violation', tone: 'violation' };
  }
  if (params.resolvedTotalCards < 40) {
    return {
      label: `Need ${40 - params.resolvedTotalCards} more`,
      tone: 'incomplete',
    };
  }
  if (params.preservedTotalCards > 0) {
    return {
      label: 'Needs review (unresolved/ambiguous)',
      tone: 'review',
    };
  }
  if (params.unverifiedFormatCount > 0) {
    return {
      label: `Legality unverified (${shortFormat})`,
      tone: 'unverified',
    };
  }
  return {
    label: `Legal (${shortFormat})`,
    tone: 'legal',
  };
}

function formatPreservedDiagnosticLabel(item: IndexedPreservedDeckEntry): string {
  if (item.resolution.status === 'ambiguous') {
    const count = item.resolution.candidates.length;
    if (item.resolution.reason === 'direct_id_collision') {
      return `Ambiguous · ID Collision (${count} candidates)`;
    }
    return `Ambiguous · Multiple Candidates (${count})`;
  }
  switch (item.resolution.reason) {
    case 'dangling_alias':
      return item.resolution.attemptedAliasTargetId
        ? `Unresolved · Dangling Alias (${item.resolution.attemptedAliasTargetId})`
        : 'Unresolved · Dangling Alias';
    case 'identity_mismatch':
      return item.resolution.attemptedAliasTargetId
        ? `Unresolved · Identity Mismatch (${item.resolution.attemptedAliasTargetId})`
        : 'Unresolved · Identity Mismatch';
    default:
      return 'Unresolved · Missing from Catalog';
  }
}

interface DeckBuilderViewProps {
  decks: Deck[];
  activeDeckId: string;
  cardsById: Record<string, BattleSpiritsCard>;
  allCards?: BattleSpiritsCard[];
  consolidatedCatalog?: ConsolidatedCatalogResult;
  resolutionCatalog?: DeckCardResolutionCatalog;
  isActive?: boolean;
  onSelectDeck: (deckId: string) => void;
  onCreateDeck: (
    name: string,
    format: GameFormat,
    archetype: string
  ) => void;
  onChangeDeckFormat: (deckId: string, format: GameFormat) => void;
  onRemoveIllegalCards: (deckId: string) => void;
  onDeleteDeck: (deckId: string) => void;
  onUpdateCardQty: (cardId: string, delta: number) => void;
  onResolveAmbiguousEntry?: (
    deckId: string,
    rawCardId: string,
    chosenCanonicalCardId: string
  ) => void;
  onRemovePreservedEntry?: (
    deckId: string,
    target: RemovePreservedDeckEntryTarget
  ) => boolean | void;
  onImportDeckEntries: (options: {
    mode: 'replace' | 'merge' | 'new';
    entries: DeckEntry[];
    newDeckName?: string;
    newDeckFormat?: GameFormat;
    newDeckArchetype?: string;
  }) => void;
  onInspectCard: (card: BattleSpiritsCard) => void;
  onBrowseCatalog: () => void;
  cloudUserEmail?: string | null;
  cloudSyncing?: boolean;
  onSignInGoogle?: () => void;
  onSyncNow?: () => void;
  onNotify?: (message: string) => void;
  initialImporting?: boolean;
  initialImportText?: string;
  initialImportFileName?: string | null;
  initialImportMode?: 'replace' | 'merge' | 'new';
  initialImportFileError?: string | null;
}

const DeckBuilderViewInner: React.FC<DeckBuilderViewProps> = ({
  decks,
  activeDeckId,
  cardsById,
  allCards,
  consolidatedCatalog,
  resolutionCatalog,
  isActive = true,
  onSelectDeck,
  onCreateDeck,
  onChangeDeckFormat,
  onRemoveIllegalCards,
  onDeleteDeck,
  onUpdateCardQty,
  onResolveAmbiguousEntry,
  onRemovePreservedEntry,
  onImportDeckEntries,
  onInspectCard,
  onBrowseCatalog,
  cloudUserEmail,
  cloudSyncing = false,
  onSignInGoogle,
  onSyncNow,
  onNotify,
  initialImporting = false,
  initialImportText = '',
  initialImportFileName = null,
  initialImportMode = 'replace',
  initialImportFileError = null,
}) => {
  const [creating, setCreating] = useState(false);
  const [newDeckName, setNewDeckName] = useState('');
  const [newDeckFormat, setNewDeckFormat] = useState<GameFormat>('Standard');
  const [newArchetype, setNewArchetype] = useState('');
  const [importing, setImporting] = useState(initialImporting);
  const [importText, setImportText] = useState(initialImportText);
  const [importFileName, setImportFileName] = useState<string | null>(initialImportFileName);
  const [importFileError, setImportFileError] = useState<string | null>(initialImportFileError);
  const [isDraggingImportFile, setIsDraggingImportFile] = useState(false);
  const [selectedImportCandidates, setSelectedImportCandidates] = useState<
    Record<number, string>
  >({});
  const [importMode, setImportMode] = useState<'replace' | 'merge' | 'new'>(initialImportMode);
  const [importDeckName, setImportDeckName] = useState('');
  const [importDeckFormat, setImportDeckFormat] = useState<GameFormat | null>(null);
  const importTextareaRef = useRef<HTMLTextAreaElement>(null);
  const importFileInputRef = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  const [showTextExport, setShowTextExport] = useState(false);
  const [showExportOptions, setShowExportOptions] = useState(false);
  const [showImageLossWarning, setShowImageLossWarning] = useState(false);
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const [shareCopied, setShareCopied] = useState(false);
  const [lastExportedFormat, setLastExportedFormat] = useState<'json' | 'csv' | null>(null);
  const [textFormatMode, setTextFormatMode] = useState<'grouped' | 'compact'>('grouped');
  const [downloading, setDownloading] = useState(false);
  const [downloaded, setDownloaded] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmRemovePreserved, setConfirmRemovePreserved] = useState<{
    deckId: string;
    target: RemovePreservedDeckEntryTarget;
  } | null>(null);
  const [testingHand, setTestingHand] = useState(false);

  const [deckSearchQuery, setDeckSearchQuery] = useState('');
  const [initialUiPrefs] = useState(() => loadDeckBuilderPreferences());
  const [rosterViewMode, setRosterViewMode] = useState<'list' | 'images'>(
    initialUiPrefs.rosterViewMode
  );
  const [quickAddOnlyLegal, setQuickAddOnlyLegal] = useState<boolean>(
    initialUiPrefs.onlyDeckLegal
  );
  const [quickAddHideTokens, setQuickAddHideTokens] = useState<boolean>(
    initialUiPrefs.hideTokens
  );
  const [quickAddOpen, setQuickAddOpen] = useState(false);
  const [mobileWorkspaceTab, setMobileWorkspaceTab] = useState<'roster' | 'stats' | 'all'>('roster');
  const [fullDeckGalleryOpen, setFullDeckGalleryOpen] = useState(false);

  useEffect(() => {
    saveDeckBuilderPreferences({
      rosterViewMode,
      onlyDeckLegal: quickAddOnlyLegal,
      hideTokens: quickAddHideTokens,
    });
  }, [rosterViewMode, quickAddOnlyLegal, quickAddHideTokens]);

  const handleCloseQuickAdd = useCallback(() => {
    setQuickAddOpen(false);
  }, []);

  const activeDeck = decks.find((d) => d.id === activeDeckId) || decks[0];
  const activeFormat: GameFormat = activeDeck?.format || 'Eternal';
  const fallbackCardsList = useMemo(
    () => (allCards ? allCards : Object.values(cardsById)),
    [allCards, cardsById]
  );
  const allCardsList = allCards ?? fallbackCardsList;

  const filteredDecks = useMemo(() => {
    const q = deckSearchQuery.trim().toLowerCase();
    if (!q) return decks;
    return decks.filter(
      (d) =>
        d.name.toLowerCase().includes(q) ||
        (d.archetype || '').toLowerCase().includes(q)
    );
  }, [decks, deckSearchQuery]);

  const effectiveResolutionCatalog = useMemo<DeckCardResolutionCatalog>(
    () =>
      resolutionCatalog ?? {
        cardsById,
        allCards: allCardsList,
      },
    [resolutionCatalog, cardsById, allCardsList]
  );

  const effectiveImportMode: 'replace' | 'merge' | 'new' = activeDeck ? importMode : 'new';
  const targetImportFormat: GameFormat =
    effectiveImportMode === 'new' ? importDeckFormat || activeFormat : activeFormat;

  const recoveryInspection = useMemo(
    () =>
      inspectDeckRecoveryInput(importText, effectiveResolutionCatalog, {
        filename: importFileName ?? undefined,
        preferredFormat: targetImportFormat,
      }),
    [importText, effectiveResolutionCatalog, importFileName, targetImportFormat]
  );

  const recoveredDeck =
    !importFileError && !recoveryInspection.error
      ? recoveryInspection.recoveredDeck ?? null
      : null;

  const importPreview = useMemo(() => {
    if (
      importFileError ||
      recoveryInspection.error ||
      recoveryInspection.format !== 'plain-text' ||
      !recoveryInspection.textImportPreview
    ) {
      return null;
    }
    return applyImportLineCandidateSelections(
      recoveryInspection.textImportPreview,
      selectedImportCandidates
    );
  }, [importFileError, recoveryInspection, selectedImportCandidates]);

  const resolvedNewImportFormat: GameFormat =
    importDeckFormat || recoveredDeck?.format || importPreview?.detectedFormat || 'Eternal';

  const detectedSourceFormat: GameFormat | undefined =
    recoveredDeck?.format ?? importPreview?.detectedFormat;
  const hasFormatMismatchWarning = Boolean(
    !importFileError &&
      !recoveryInspection.error &&
      (effectiveImportMode === 'replace' || effectiveImportMode === 'merge') &&
      activeDeck &&
      detectedSourceFormat &&
      detectedSourceFormat !== activeFormat
  );

  const safeDeckEntries = Array.isArray(activeDeck?.entries) ? activeDeck.entries : [];
  const activeIndexedDeckSummary = useMemo(
    () =>
      activeDeck
        ? aggregateDeckEntriesWithSourceIndex(safeDeckEntries, effectiveResolutionCatalog)
        : EMPTY_INDEXED_DECK_SUMMARY,
    [activeDeck, safeDeckEntries, effectiveResolutionCatalog]
  );
  const activeDeckSummary = activeIndexedDeckSummary.summary;

  useEffect(() => {
    if (!confirmRemovePreserved) return;
    if (
      !activeDeck ||
      activeDeck.id !== confirmRemovePreserved.deckId ||
      !doRawEntriesMatchSnapshot(
        safeDeckEntries,
        confirmRemovePreserved.target.expectedEntriesSnapshot
      )
    ) {
      setConfirmRemovePreserved(null);
      onNotify?.('Preserved entry changed before removal — please review the updated entry.');
    }
  }, [confirmRemovePreserved, activeDeck, safeDeckEntries, onNotify]);

  const resolvedEntries = useMemo(
    () =>
      activeDeckSummary.rows.map((row) => ({
        cardId: row.canonicalCardId,
        quantity: row.quantity,
        card: row.card,
      })),
    [activeDeckSummary]
  );
  const activeDeckQtyMap = useMemo(() => {
    const map: Record<string, number> = {};
    for (const entry of resolvedEntries) {
      map[entry.cardId] = (map[entry.cardId] || 0) + entry.quantity;
    }
    return map;
  }, [resolvedEntries]);
  const deckColors = useMemo(
    () => extractDeckColorsFromEntries(resolvedEntries),
    [resolvedEntries]
  );
  const unresolvedEntries = activeDeckSummary.unresolvedEntries;
  const ambiguousEntries = activeDeckSummary.ambiguousEntries;
  const preservedEntries = useMemo(
    () => [...ambiguousEntries, ...unresolvedEntries],
    [ambiguousEntries, unresolvedEntries]
  );
  const indexedPreservedEntries = activeIndexedDeckSummary.indexedPreservedEntries;
  const preservedTotalCards =
    activeDeckSummary.ambiguousTotalCards + activeDeckSummary.unresolvedTotalCards;

  const getMaxCopies = (card: BattleSpiritsCard) => getMaxCardCopies(card);

  const formatIllegalEntries = resolvedEntries.filter(
    ({ card }) =>
      activeFormat === 'Standard' && getCardFormatLegality(card, activeFormat) === 'illegal'
  );

  const unverifiedFormatEntries = resolvedEntries.filter(
    ({ card }) => getCardFormatLegality(card, activeFormat) === 'unknown'
  );

  const restrictionViolations = resolvedEntries.filter(
    ({ card, quantity }) => quantity > getMaxCopies(card)
  );

  const hasViolations = formatIllegalEntries.length > 0 || restrictionViolations.length > 0;

  const totalCards = activeDeckSummary.rawTotalCards;
  const resolvedTotalCards = activeDeckSummary.resolvedTotalCards;
  const targetMin = 40;
  const progressPct = Math.min(100, Math.round((resolvedTotalCards / targetMin) * 100));

  const [selectedCostBucket, setSelectedCostBucket] = useState<number | null>(null);

  const deckCardsForPrefetch = useMemo(
    () => resolvedEntries.map((entry) => entry.card),
    [resolvedEntries]
  );

  useWikiImagePrefetch({
    cards: deckCardsForPrefetch,
    currentIndex: 0,
    lookahead: fullDeckGalleryOpen ? 16 : 8,
    lookbehind: 0,
    enabled:
      isActive &&
      deckCardsForPrefetch.length > 0 &&
      (rosterViewMode === 'images' || fullDeckGalleryOpen),
  });

  const typeCounts = ALL_TYPES.reduce((acc, type) => {
    acc[type] = resolvedEntries
      .filter((e) => e.card.type === type)
      .reduce((sum, e) => sum + e.quantity, 0);
    return acc;
  }, {} as Record<CardType, number>);

  const handleCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newDeckName.trim();
    if (!trimmed) return;
    onCreateDeck(
      trimmed,
      newDeckFormat,
      newArchetype.trim() || `${newDeckFormat} Build`
    );
    setNewDeckName('');
    setNewArchetype('');
    setCreating(false);
  };

  const imageExportPreflight = useMemo(
    () => getDeckImageExportPreflight(activeDeckSummary),
    [activeDeckSummary]
  );

  const buildDecklistText = (mode: 'grouped' | 'compact' = textFormatMode) => {
    if (!activeDeck) return '';
    return buildDeckTextString(activeDeck, resolvedEntries, {
      mode,
      summary: activeDeckSummary,
    });
  };

  const copyTextToClipboard = async (text: string): Promise<boolean> => {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        // fall through to textarea fallback for sandboxed iframes
      }
    }
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.setAttribute('readonly', '');
      textarea.style.position = 'fixed';
      textarea.style.left = '-9999px';
      document.body.appendChild(textarea);
      textarea.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(textarea);
      return ok;
    } catch {
      return false;
    }
  };

  const handleCopyList = async () => {
    if (!activeDeck || totalCards === 0) return;
    const text = buildDecklistText(textFormatMode);
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopied(true);
      onNotify?.(
        preservedTotalCards > 0
          ? `Copied ${activeDeck.name} deck list (${resolvedTotalCards} resolved, ${preservedTotalCards} preserved) to clipboard`
          : `Copied ${activeDeck.name} deck list to clipboard`
      );
      setTimeout(() => setCopied(false), 2000);
    } else {
      setShowTextExport(true);
      onNotify?.('Select and copy the deck list text below');
    }
  };

  const executeDownloadImage = async () => {
    if (!activeDeck || !imageExportPreflight.canExportImage || downloading) return;
    setShowImageLossWarning(false);
    setDownloading(true);
    try {
      const { exportDecklistImage } = await import('../utils/deckImageExporter');
      const filename = await exportDecklistImage(activeDeck, resolvedEntries, {
        summary: activeDeckSummary,
      });
      setDownloaded(true);
      onNotify?.(
        preservedTotalCards > 0
          ? `Saved ${filename} (${preservedTotalCards} unresolved/ambiguous entries omitted)`
          : `Saved ${filename}`
      );
      setTimeout(() => setDownloaded(false), 2400);
    } catch {
      onNotify?.('Could not generate decklist image');
    } finally {
      setDownloading(false);
    }
  };

  const handleDownloadImage = async () => {
    if (!activeDeck || !imageExportPreflight.canExportImage || downloading) return;
    if (imageExportPreflight.requiresLossWarning) {
      setShowImageLossWarning(true);
      setShowExportOptions(false);
      setShowTextExport(false);
      setShareUrl(null);
      return;
    }
    await executeDownloadImage();
  };

  const handleExportDeckFile = async (fileFormat: 'json' | 'csv') => {
    if (!activeDeck || totalCards === 0) return;
    try {
      const { exportDeckAsFile } = await import('../utils/deckDataExporter');
      const filename = exportDeckAsFile(activeDeck, resolvedEntries, fileFormat, {
        summary: activeDeckSummary,
      });
      setLastExportedFormat(fileFormat);
      onNotify?.(
        preservedTotalCards > 0
          ? `Exported ${filename} (including ${preservedTotalCards} preserved unresolved/ambiguous entries)`
          : `Exported ${filename}`
      );
      setTimeout(() => setLastExportedFormat(null), 2400);
    } catch {
      onNotify?.(`Could not export ${fileFormat.toUpperCase()} file`);
    }
  };

  const handleShareDeck = async () => {
    if (!activeDeck || totalCards === 0) return;
    const url = buildShareDeckUrl(activeDeck, resolvedEntries, {
      summary: activeDeckSummary,
    });
    setShareUrl(url);
    setShowExportOptions(false);
    setShowTextExport(false);
    setShowImageLossWarning(false);
    const ok = await copyTextToClipboard(url);
    if (ok) {
      setShareCopied(true);
      onNotify?.(`Copied shareable link for "${activeDeck.name}"`);
      setTimeout(() => setShareCopied(false), 2600);
    } else {
      onNotify?.('Shareable deck link generated below');
    }
  };

  const updateImportTextValue = (nextText: string, filename: string | null = null) => {
    setImportText(nextText);
    setImportFileName(filename);
    setImportFileError(null);
    setSelectedImportCandidates({});
  };

  const handleLoadImportFile = async (file: File | null | undefined) => {
    const result = await readAndValidateDeckImportFile(file);
    if (result.error || typeof result.content !== 'string') {
      setImportFileError(result.error || 'Unable to read the selected file.');
      setImportFileName(result.filename ?? null);
      return;
    }
    updateImportTextValue(result.content, result.filename ?? null);
    onNotify?.(`Loaded "${result.filename || 'deck file'}" for recovery preview`);
  };

  const handlePasteFromClipboard = async () => {
    if (navigator.clipboard?.readText) {
      try {
        const clip = await navigator.clipboard.readText();
        if (clip.trim()) {
          updateImportTextValue(clip, null);
          onNotify?.('Pasted deck list from clipboard');
          return;
        }
      } catch {
        // clipboard read denied inside iframe; focus textarea instead
      }
    }
    importTextareaRef.current?.focus();
    onNotify?.('Paste your deck list text directly into the box');
  };

  const canApplyImport = Boolean(
    !importFileError &&
      !recoveryInspection.error &&
      recoveryInspection.format !== 'empty' &&
      ((recoveredDeck && recoveredDeck.entries.length > 0) ||
        (importPreview && importPreview.totalMatchedCards > 0))
  );

  const handleApplyImport = () => {
    if (!canApplyImport) return;

    const existingEntries = activeDeck ? activeDeck.entries : [];

    if (recoveredDeck && recoveredDeck.entries.length > 0) {
      const { entries, cappedCards: mergeCappedCards } = buildLocalRecoveredDeckEntries({
        recoveredEntries: recoveredDeck.entries,
        existingEntries,
        mode: effectiveImportMode,
        catalog: effectiveResolutionCatalog,
      });

      const resolvedFormat: GameFormat =
        effectiveImportMode === 'new' ? resolvedNewImportFormat : activeFormat;
      const resolvedName =
        importDeckName.trim() ||
        recoveredDeck.name ||
        `Imported ${resolvedFormat} Deck`;
      const combinedCapped = Array.from(
        new Set([...recoveredDeck.cappedCards, ...mergeCappedCards])
      );

      onImportDeckEntries({
        mode: effectiveImportMode,
        entries,
        newDeckName: resolvedName,
        newDeckFormat: resolvedFormat,
        newDeckArchetype: recoveredDeck.archetype,
      });

      if (combinedCapped.length > 0) {
        onNotify?.(
          `Applied restriction/3-copy cap to: ${combinedCapped.slice(0, 3).join(', ')}${
            combinedCapped.length > 3 ? ` +${combinedCapped.length - 3} more` : ''
          }`
        );
      }
    } else if (importPreview && importPreview.aggregatedEntries.length > 0) {
      const { entries, cappedCards } = buildImportedDeckEntries(
        importPreview.aggregatedEntries,
        existingEntries,
        effectiveImportMode,
        effectiveResolutionCatalog
      );

      const resolvedFormat: GameFormat =
        effectiveImportMode === 'new' ? resolvedNewImportFormat : activeFormat;

      const resolvedName =
        importDeckName.trim() ||
        importPreview.detectedDeckName ||
        `Imported ${resolvedFormat} Deck`;

      onImportDeckEntries({
        mode: effectiveImportMode,
        entries,
        newDeckName: resolvedName,
        newDeckFormat: resolvedFormat,
        newDeckArchetype: 'Imported List',
      });

      if (cappedCards.length > 0) {
        onNotify?.(
          `Applied restriction/3-copy cap to: ${cappedCards.slice(0, 3).join(', ')}${
            cappedCards.length > 3 ? ` +${cappedCards.length - 3} more` : ''
          }`
        );
      }
    } else {
      return;
    }

    setImportText('');
    setImportFileName(null);
    setImportFileError(null);
    setSelectedImportCandidates({});
    setImportDeckName('');
    setImportDeckFormat(null);
    setImporting(false);
  };

  const libraryCloudLimitReport = useMemo(() => inspectDecksCloudSyncLimits(decks), [decks]);
  const activeDeckCloudLimitReport = useMemo(
    () => (activeDeck ? inspectDeckCloudSyncLimits(activeDeck) : null),
    [activeDeck]
  );
  const cloudLimitBannerMessage = useMemo(() => {
    if (activeDeckCloudLimitReport?.exceedsLimits) {
      return formatCloudSyncOversizedWarning(activeDeckCloudLimitReport);
    }
    if (libraryCloudLimitReport.hasOversizedDecks) {
      return formatCloudSyncOversizedWarning(libraryCloudLimitReport);
    }
    return '';
  }, [activeDeckCloudLimitReport, libraryCloudLimitReport]);
  const recoveredDeckCloudLimitReport = useMemo(
    () =>
      recoveredDeck
        ? inspectDeckCloudSyncLimits({
            id: 'recovery-preview',
            name: recoveredDeck.name,
            entries: recoveredDeck.entries,
          })
        : null,
    [recoveredDeck]
  );
  const deckLegalityStatus = getDeckLegalityStatusInfo({
    activeFormat,
    resolvedTotalCards,
    preservedTotalCards,
    hasViolations,
    unverifiedFormatCount: unverifiedFormatEntries.length,
  });
  const deckStatusLabel = deckLegalityStatus.label;

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="font-display text-2xl font-bold text-slate-900">Deck Builder</h1>
            {cloudUserEmail ? (
              <button
                type="button"
                onClick={onSyncNow}
                disabled={cloudSyncing}
                className={`min-h-[28px] px-2.5 rounded-lg border text-[11px] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60 ${
                  !cloudSyncing && libraryCloudLimitReport.hasOversizedDecks
                    ? 'bg-amber-50 border-amber-200 text-amber-900 hover:bg-amber-100'
                    : 'bg-emerald-50 border-emerald-200 text-emerald-800 hover:bg-emerald-100'
                }`}
                title={
                  !cloudSyncing && cloudLimitBannerMessage
                    ? cloudLimitBannerMessage
                    : `Synced with ${cloudUserEmail}`
                }
              >
                {cloudSyncing ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : libraryCloudLimitReport.hasOversizedDecks ? (
                  <AlertTriangle className="w-3 h-3" />
                ) : (
                  <Cloud className="w-3 h-3" />
                )}
                <span>
                  {cloudSyncing
                    ? 'Syncing Cloud...'
                    : libraryCloudLimitReport.hasOversizedDecks
                    ? 'Partial Cloud Sync'
                    : 'Saved to Google Cloud'}
                </span>
              </button>
            ) : (
              onSignInGoogle && (
                <button
                  type="button"
                  onClick={onSignInGoogle}
                  className="min-h-[28px] px-2.5 rounded-lg bg-white border border-slate-200 text-slate-700 hover:bg-slate-50 text-[11px] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Cloud className="w-3 h-3 text-slate-500" />
                  <span>Sign in with Google to Back Up Decks</span>
                </button>
              )
            )}
          </div>
          <p className="text-sm text-slate-500">
            Build for Standard (Block A cards only) or Eternal (all-era cards), 40+ cards, max 3 copies unless restricted.
          </p>
        </div>

        <div
          className={
            activeDeck
              ? 'grid grid-cols-3 sm:flex sm:flex-wrap items-center gap-2 shrink-0'
              : 'flex flex-wrap items-center gap-2 shrink-0'
          }
        >
          {activeDeck && (
            <button
              type="button"
              onClick={() => {
                setTestingHand((v) => !v);
                setImporting(false);
                setCreating(false);
              }}
              aria-pressed={testingHand}
              className={`min-h-[44px] px-2.5 sm:px-4 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1.5 sm:gap-2 transition-colors cursor-pointer border whitespace-nowrap ${
                testingHand
                  ? 'bg-red-600 text-white border-red-600 hover:bg-red-700'
                  : 'bg-white text-slate-800 border-slate-200 hover:bg-slate-50'
              }`}
            >
              <Shuffle className="w-4 h-4 shrink-0" />
              <span>Test Hand</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setImporting((v) => !v);
              setCreating(false);
              setTestingHand(false);
              if (!activeDeck) setImportMode('new');
            }}
            className={`min-h-[44px] px-2.5 sm:px-4 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1.5 sm:gap-2 transition-colors cursor-pointer border whitespace-nowrap ${
              importing
                ? 'bg-red-50 text-red-700 border-red-200'
                : 'bg-white text-slate-800 border-slate-200 hover:bg-slate-50'
            }`}
          >
            <ClipboardPaste className="w-4 h-4 shrink-0" />
            <span>Import List</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setCreating((v) => !v);
              setImporting(false);
              setTestingHand(false);
            }}
            className="min-h-[44px] px-2.5 sm:px-4 rounded-xl bg-slate-900 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 sm:gap-2 hover:bg-slate-800 transition-colors shrink-0 cursor-pointer whitespace-nowrap"
          >
            <Plus className="w-4 h-4 shrink-0" />
            <span>New Deck</span>
          </button>
        </div>
      </div>

      {cloudLimitBannerMessage && (
        <div
          role="status"
          aria-live="polite"
          className="p-3 rounded-xl bg-amber-50 border border-amber-200 flex items-start gap-2 text-xs text-amber-950"
        >
          <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
          <span>{cloudLimitBannerMessage}</span>
        </div>
      )}

      {importing && (
        <div className="p-4 sm:p-5 rounded-2xl bg-white border border-slate-200 space-y-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h2 className="font-display text-base font-bold text-slate-900">
                Import / Recover Deck
              </h2>
              <p className="text-xs text-slate-500">
                Upload or paste a{' '}
                <code className="font-mono text-slate-700">.json</code>,{' '}
                <code className="font-mono text-slate-700">.csv</code>, Stage 5 annotated{' '}
                <code className="font-mono text-slate-700">.txt</code> backup, or a plain-text deck list (max 2 MB).
              </p>
            </div>
            <button
              type="button"
              onClick={() => setImporting(false)}
              className="min-h-[36px] min-w-[36px] rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 flex items-center justify-center cursor-pointer"
              aria-label="Close import panel"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Import Mode + Target Deck Settings */}
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
            <div className="sm:col-span-5">
              <div className="text-xs font-semibold text-slate-600 mb-1">Import Target</div>
              <div className="grid grid-cols-3 gap-1 p-1 bg-slate-100 rounded-xl">
                {(
                  [
                    { id: 'replace' as const, label: 'Replace Deck', disabled: !activeDeck },
                    { id: 'merge' as const, label: 'Merge Into', disabled: !activeDeck },
                    { id: 'new' as const, label: 'New Deck', disabled: false },
                  ]
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={opt.disabled}
                    onClick={() => setImportMode(opt.id)}
                    className={`min-h-[36px] px-2 rounded-lg text-xs font-semibold transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                      effectiveImportMode === opt.id
                        ? 'bg-white text-slate-900 shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {effectiveImportMode === 'new' ? (
              <>
                <div className="sm:col-span-5">
                  <label
                    htmlFor="import-deck-name"
                    className="block text-xs font-semibold text-slate-600 mb-1"
                  >
                    New Deck Name
                  </label>
                  <input
                    id="import-deck-name"
                    type="text"
                    value={importDeckName}
                    onChange={(e) => setImportDeckName(e.target.value)}
                    placeholder={
                      recoveredDeck?.name ||
                      importPreview?.detectedDeckName ||
                      'e.g., Imported Red Dragon'
                    }
                    className="w-full min-h-[44px] px-3 rounded-xl border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-red-600"
                  />
                </div>
                <div className="sm:col-span-2">
                  <div className="text-xs font-semibold text-slate-600 mb-1">Format</div>
                  <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-xl">
                    {(['Standard', 'Eternal'] as GameFormat[]).map((fmt) => {
                      const activeFmt = resolvedNewImportFormat;
                      return (
                        <button
                          key={fmt}
                          type="button"
                          onClick={() => setImportDeckFormat(fmt)}
                          className={`min-h-[36px] px-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                            activeFmt === fmt
                              ? fmt === 'Standard'
                                ? 'bg-sky-700 text-white shadow-sm'
                                : 'bg-amber-700 text-white shadow-sm'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          {fmt === 'Standard' ? 'STD' : 'ETN'}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </>
            ) : (
              <div className="sm:col-span-7 flex items-center min-h-[44px] px-3 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-600">
                {effectiveImportMode === 'replace' ? (
                  <span>
                    Will replace entries in{' '}
                    <strong className="text-slate-900">{activeDeck?.name}</strong> (keeping{' '}
                    <strong className="text-slate-900">{activeFormat}</strong>)
                  </span>
                ) : (
                  <span>
                    Will merge entries into{' '}
                    <strong className="text-slate-900">{activeDeck?.name}</strong> (keeping{' '}
                    <strong className="text-slate-900">{activeFormat}</strong> &amp; preserving unresolved rows)
                  </span>
                )}
              </div>
            )}
          </div>

          {/* Drag-and-drop & File Upload */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDraggingImportFile(true);
            }}
            onDragLeave={() => setIsDraggingImportFile(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDraggingImportFile(false);
              const droppedFile = e.dataTransfer?.files?.[0];
              if (droppedFile) {
                void handleLoadImportFile(droppedFile);
              }
            }}
            className={`p-3 rounded-xl border border-dashed transition-colors flex flex-wrap items-center justify-between gap-2.5 ${
              isDraggingImportFile
                ? 'border-red-500 bg-red-50/60'
                : 'border-slate-300 bg-slate-50/70'
            }`}
          >
            <div className="text-xs text-slate-600 min-w-0">
              {importFileName ? (
                <span>
                  Loaded file:{' '}
                  <strong className="font-mono text-slate-900">{importFileName}</strong>
                </span>
              ) : (
                <span>
                  Drop a <code className="font-mono">.json</code>,{' '}
                  <code className="font-mono">.csv</code>, or{' '}
                  <code className="font-mono">.txt</code> deck file here (max 2 MB)
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <input
                ref={importFileInputRef}
                type="file"
                accept=".json,.csv,.txt,application/json,text/csv,text/plain"
                onChange={(e) => {
                  const chosen = e.target.files?.[0];
                  if (chosen) {
                    void handleLoadImportFile(chosen);
                  }
                  e.target.value = '';
                }}
                className="sr-only"
                aria-label="Upload deck backup file"
              />
              <button
                type="button"
                onClick={() => importFileInputRef.current?.click()}
                className="min-h-[34px] px-3 rounded-lg bg-white border border-slate-200 hover:bg-slate-100 text-xs font-semibold text-slate-800 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>Upload File</span>
              </button>
            </div>
          </div>

          {/* Paste Textarea */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="decklist-import-textarea"
                className="text-xs font-semibold text-slate-700"
              >
                Deck Backup or List Text
              </label>
              <div className="flex items-center gap-2">
                {(importText || importFileName || importFileError) && (
                  <button
                    type="button"
                    onClick={() => updateImportTextValue('', null)}
                    className="text-xs font-semibold text-slate-500 hover:text-slate-800 cursor-pointer"
                  >
                    Clear
                  </button>
                )}
                <button
                  type="button"
                  onClick={handlePasteFromClipboard}
                  className="min-h-[32px] px-2.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <ClipboardPaste className="w-3.5 h-3.5" />
                  <span>Paste Clipboard</span>
                </button>
              </div>
            </div>
            <textarea
              ref={importTextareaRef}
              id="decklist-import-textarea"
              value={importText}
              onChange={(e) => updateImportTextValue(e.target.value, null)}
              rows={6}
              placeholder={`// Paste JSON backup, CSV backup, Stage 5 annotated export, or plain decklist:\n3x Petristar [26RBS01-001]\n3 RP26-01 The ThunderEmperorDragon Siegwurm\n2x Flame Dance (26RBS01-085)`}
              className="w-full p-3 rounded-xl border border-slate-200 bg-slate-50/50 font-mono text-xs text-slate-800 leading-relaxed focus:bg-white focus:outline-none focus:ring-2 focus:ring-red-600"
            />
          </div>

          {(importFileError || recoveryInspection.error) && (
            <div
              role="alert"
              className="p-3 rounded-xl bg-red-50 border border-red-200 flex items-start gap-2 text-xs text-red-900"
            >
              <AlertTriangle className="w-4 h-4 text-red-700 shrink-0 mt-0.5" />
              <span>{importFileError || recoveryInspection.error}</span>
            </div>
          )}

          {hasFormatMismatchWarning && detectedSourceFormat && (
            <div
              role="alert"
              className="p-3 rounded-xl bg-amber-50 border border-amber-200 flex items-start gap-2 text-xs text-amber-950"
            >
              <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
              <span>
                <strong>Format mismatch:</strong> source deck is{' '}
                <strong>{detectedSourceFormat}</strong>, while &ldquo;{activeDeck?.name}&rdquo; is{' '}
                <strong>{activeFormat}</strong>. Confirming in {effectiveImportMode} mode keeps{' '}
                &ldquo;{activeDeck?.name}&rdquo; in <strong>{activeFormat}</strong> (switch Import Target to New Deck to create a {detectedSourceFormat} deck).
              </span>
            </div>
          )}

          {/* Structured Backup Recovery Preview (JSON / CSV / Stage 5 Annotated Text) */}
          {recoveredDeck && (
            <div className="p-3.5 rounded-xl bg-emerald-50/60 border border-emerald-200 space-y-2 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-semibold text-emerald-950">
                  Recovery Preview:{' '}
                  {recoveryInspection.format === 'json'
                    ? 'JSON Deck Backup'
                    : recoveryInspection.format === 'csv'
                    ? 'CSV Deck Backup'
                    : 'Stage 5 Annotated Text Export'}
                </div>
                <span className="font-mono text-[11px] font-bold text-emerald-900 tabular-nums">
                  {recoveredDeck.summary.rawTotalCards} cards ({recoveredDeck.entries.length} entries)
                </span>
              </div>
              <div className="text-[11px] text-emerald-900 flex flex-wrap gap-x-4 gap-y-1">
                <span>
                  Name: <strong>{recoveredDeck.name}</strong>
                </span>
                <span>
                  Source Format: <strong>{recoveredDeck.format}</strong>
                </span>
                <span>
                  Archetype: <strong>{recoveredDeck.archetype}</strong>
                </span>
              </div>
              <div className="text-[11px] text-slate-700 flex flex-wrap gap-x-4 gap-y-1">
                <span>
                  Resolved: <strong className="font-mono">{recoveredDeck.summary.resolvedTotalCards}</strong>
                </span>
                <span>
                  Preserved Ambiguous:{' '}
                  <strong className="font-mono">{recoveredDeck.preservedAmbiguousCount}</strong>
                </span>
                <span>
                  Preserved Unresolved:{' '}
                  <strong className="font-mono">{recoveredDeck.preservedUnresolvedCount}</strong>
                </span>
              </div>
              {recoveredDeck.cappedCards.length > 0 && (
                <div className="text-[11px] text-amber-800">
                  Copy limit / Token / Banned rules applied to:{' '}
                  {recoveredDeck.cappedCards.join(', ')}
                </div>
              )}
              {recoveredDeckCloudLimitReport?.exceedsLimits && (
                <div className="pt-1 text-[11px] text-amber-900 flex items-start gap-1.5">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-700 shrink-0 mt-0.5" />
                  <span>{formatCloudSyncOversizedWarning(recoveredDeckCloudLimitReport)}</span>
                </div>
              )}
            </div>
          )}

          {/* Live Automatic Match Preview for Standard Plain-Text Lists */}
          {importPreview && importPreview.totalParsedLines > 0 && (
            <div className="space-y-3 pt-2 border-t border-slate-100">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-xs font-semibold text-slate-900">
                  Match Preview:{' '}
                  <span className="font-mono text-emerald-700 tabular-nums">
                    {importPreview.totalMatchedCards} cards
                  </span>{' '}
                  ({importPreview.matchedLines.length} matched
                  {importPreview.unmatchedLines.length > 0 && (
                    <span className="text-amber-700">
                      , {importPreview.unmatchedLines.length} unmatched
                    </span>
                  )}
                  )
                </div>
              </div>

              {importPreview.lines.some(
                (line) =>
                  Array.isArray(line.ambiguousCandidates) &&
                  line.ambiguousCandidates.length > 0
              ) && (
                <div className="p-3 rounded-xl bg-amber-50/70 border border-amber-200 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-semibold text-amber-950">
                      Duplicate Card Number Disambiguation
                    </span>
                    <span className="text-[11px] text-amber-800">
                      Unresolved ambiguous lines are excluded from resolved imports until you select a printing.
                    </span>
                  </div>

                  {importPreview.lines
                    .filter(
                      (line) =>
                        Array.isArray(line.ambiguousCandidates) &&
                        line.ambiguousCandidates.length > 0
                    )
                    .map((line) => {
                      const selectedCard = line.matchedCard;
                      return (
                        <div
                          key={`ambig-import-${line.lineNumber}`}
                          className="p-2.5 rounded-xl bg-white border border-amber-200 space-y-2 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="min-w-0">
                              <span className="font-mono font-bold text-slate-900">
                                Line {line.lineNumber} (×{line.quantity}):
                              </span>{' '}
                              <span className="font-mono text-slate-700">{line.rawText}</span>
                            </div>
                            <span
                              className={`text-[11px] font-semibold ${
                                selectedCard ? 'text-emerald-700' : 'text-amber-800'
                              }`}
                            >
                              {selectedCard
                                ? `Selected: ${selectedCard.name} (${selectedCard.setCode})`
                                : 'Needs printing selection (excluded until chosen)'}
                            </span>
                          </div>
                          {!selectedCard && line.reason && (
                            <div className="text-[11px] text-amber-900">{line.reason}</div>
                          )}

                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            {line.ambiguousCandidates!.map((candidate) => {
                              const isChosen = selectedCard?.id === candidate.id;
                              const candIsToken = isTokenCard(candidate);
                              const candMax = getMaxCardCopies(candidate);
                              const candIsBanned = !candIsToken && candMax === 0;
                              const candLegality = getCardFormatLegality(
                                candidate,
                                targetImportFormat
                              );
                              return (
                                <div
                                  key={`import-cand-${line.lineNumber}-${candidate.id}`}
                                  className={`p-2 rounded-xl border flex items-center justify-between gap-2 ${
                                    isChosen
                                      ? 'border-emerald-400 bg-emerald-50/50'
                                      : 'border-slate-200 bg-slate-50/50'
                                  }`}
                                >
                                  <button
                                    type="button"
                                    onClick={() => onInspectCard(candidate)}
                                    className="min-w-0 flex-1 flex items-center gap-2 text-left cursor-pointer group"
                                  >
                                    <div className="w-9 h-12 rounded-md bg-slate-950 overflow-hidden shrink-0 border border-slate-200">
                                      <CardArtwork
                                        card={candidate}
                                        fit="contain"
                                        className="w-full h-full bg-slate-950"
                                      />
                                    </div>
                                    <div className="min-w-0 space-y-0.5">
                                      <div className="text-xs font-semibold text-slate-900 truncate group-hover:text-red-700">
                                        {candidate.name}
                                      </div>
                                      <div className="text-[10px] font-mono text-slate-600 truncate">
                                        {candidate.cardNumber} · {candidate.setCode} ·{' '}
                                        {isRevivalCard(candidate) ? 'Revival' : 'Original'}
                                      </div>
                                      <div className="text-[10px] text-slate-500 truncate">
                                        {candidate.setName}
                                        {candIsToken
                                          ? ' · Token'
                                          : candIsBanned
                                          ? ' · Banned'
                                          : candidate.restriction &&
                                            candidate.restriction !== 'Unlimited'
                                          ? ` · ${candidate.restriction}`
                                          : ''}
                                        {targetImportFormat === 'Standard' &&
                                        candLegality === 'illegal'
                                          ? ' · ETN Only'
                                          : candLegality === 'unknown'
                                          ? ' · Legality unverified'
                                          : ''}
                                      </div>
                                    </div>
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setSelectedImportCandidates((prev) => ({
                                        ...prev,
                                        [line.lineNumber]: candidate.id,
                                      }))
                                    }
                                    className={`min-h-[32px] px-2.5 rounded-lg text-[11px] font-semibold shrink-0 cursor-pointer ${
                                      isChosen
                                        ? 'bg-emerald-700 text-white'
                                        : 'bg-slate-900 hover:bg-slate-800 text-white'
                                    }`}
                                    aria-label={`Choose ${candidate.name} (${candidate.setCode}) for line ${line.lineNumber}`}
                                  >
                                    {isChosen ? 'Selected' : 'Select'}
                                  </button>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })}
                </div>
              )}

              {importPreview.matchedLines.length > 0 && (
                <div className="max-h-56 overflow-y-auto rounded-xl border border-slate-200 divide-y divide-slate-100 bg-white">
                  {importPreview.matchedLines.map((line) => {
                    const card = line.matchedCard!;
                    const importFormatLegality = getCardFormatLegality(card, targetImportFormat);
                    const isIllegalStd =
                      targetImportFormat === 'Standard' && importFormatLegality === 'illegal';
                    const isUnverifiedFormat = importFormatLegality === 'unknown';
                    return (
                      <div
                        key={`match-${line.lineNumber}`}
                        className="px-3 py-2 flex items-center justify-between gap-3 text-xs"
                      >
                        <button
                          type="button"
                          onClick={() => onInspectCard(card)}
                          className="min-w-0 flex-1 flex items-center gap-2 text-left cursor-pointer hover:underline"
                        >
                          <SymbolIcon color={card.color} size="xs" variant="gem" />
                          <span className="font-semibold text-slate-900 truncate">
                            {card.name}
                          </span>
                          <span className="font-mono text-[11px] text-slate-500 shrink-0">
                            {card.cardNumber}
                          </span>
                          {isTokenCard(card) ? (
                            <span className="text-[11px] font-semibold text-slate-600 shrink-0">
                              (Token · Outside Deck)
                            </span>
                          ) : isIllegalStd ? (
                            <span className="text-[11px] font-semibold text-amber-700 shrink-0">
                              (ETN Only)
                            </span>
                          ) : isUnverifiedFormat && (
                            <span className="text-[11px] font-semibold text-slate-500 shrink-0">
                              (Legality unverified)
                            </span>
                          )}
                        </button>
                        <div className="flex items-center gap-2.5 shrink-0">
                          <span className="text-[11px] text-slate-500">
                            {line.confidence === 'exact-number'
                              ? 'By Number'
                              : line.confidence === 'exact-name'
                              ? 'By Name'
                              : 'Fuzzy Name'}
                          </span>
                          <span className="font-mono font-bold text-slate-900 tabular-nums">
                            ×{line.quantity}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {importPreview.unmatchedLines.length > 0 && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 space-y-1.5">
                  <div className="text-xs font-semibold text-amber-900">
                    Unmatched Lines ({importPreview.unmatchedLines.length})
                  </div>
                  <ul className="space-y-1 text-[11px] text-amber-900/90 font-mono">
                    {importPreview.unmatchedLines.map((line) => (
                      <li key={`unmatched-${line.lineNumber}`} className="truncate">
                        Line {line.lineNumber}: {line.rawText}
                        {line.blockedByAmbiguousNumber
                          ? ' (excluded until ambiguous number printing selected)'
                          : ''}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={() => setImporting(false)}
              className="min-h-[44px] px-4 rounded-xl border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleApplyImport}
              disabled={!canApplyImport}
              className="min-h-[44px] px-5 rounded-xl bg-red-600 text-white text-xs font-semibold hover:bg-red-700 disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer"
            >
              {recoveredDeck
                ? effectiveImportMode === 'new'
                  ? `Recover Deck (${recoveredDeck.summary.rawTotalCards} Cards)`
                  : effectiveImportMode === 'merge'
                  ? `Merge Backup (${recoveredDeck.summary.rawTotalCards} Cards)`
                  : `Restore Deck (${recoveredDeck.summary.rawTotalCards} Cards)`
                : effectiveImportMode === 'new'
                ? `Create Deck (${importPreview?.totalMatchedCards || 0} Cards)`
                : effectiveImportMode === 'merge'
                ? `Add ${importPreview?.totalMatchedCards || 0} Cards`
                : `Import ${importPreview?.totalMatchedCards || 0} Cards`}
            </button>
          </div>
        </div>
      )}

      {creating && (
        <form
          onSubmit={handleCreateSubmit}
          className="p-4 rounded-2xl bg-white border border-slate-200 grid grid-cols-1 sm:grid-cols-12 gap-3 items-end"
        >
          <div className="sm:col-span-4">
            <label htmlFor="new-deck-name" className="block text-xs font-semibold text-slate-600 mb-1">
              Deck Name
            </label>
            <input
              id="new-deck-name"
              type="text"
              value={newDeckName}
              onChange={(e) => setNewDeckName(e.target.value)}
              placeholder="e.g., Olym Thunderbolt Control"
              className="w-full min-h-[44px] px-3 rounded-xl border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-red-600"
              required
            />
          </div>
          <div className="sm:col-span-2">
            <div className="block text-xs font-semibold text-slate-600 mb-1">Format</div>
            <div className="grid grid-cols-2 gap-1 p-1 bg-slate-100 rounded-xl">
              {(['Standard', 'Eternal'] as GameFormat[]).map((fmt) => (
                <button
                  key={fmt}
                  type="button"
                  onClick={() => setNewDeckFormat(fmt)}
                  className={`min-h-[36px] px-2 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                    newDeckFormat === fmt
                      ? fmt === 'Standard'
                        ? 'bg-sky-700 text-white shadow-sm'
                        : 'bg-amber-700 text-white shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {fmt === 'Standard' ? 'STD' : 'ETN'}
                </button>
              ))}
            </div>
          </div>
          <div className="sm:col-span-4">
            <label htmlFor="new-deck-arch" className="block text-xs font-semibold text-slate-600 mb-1">
              Archetype
            </label>
            <input
              id="new-deck-arch"
              type="text"
              value={newArchetype}
              onChange={(e) => setNewArchetype(e.target.value)}
              placeholder="e.g., Contract Saga"
              className="w-full min-h-[44px] px-3 rounded-xl border border-slate-200 text-sm focus:outline-none focus:ring-2 focus:ring-red-600"
            />
          </div>
          <div className="sm:col-span-2 flex gap-2">
            <button
              type="submit"
              className="flex-1 min-h-[44px] px-4 rounded-xl bg-red-600 text-white text-xs font-semibold hover:bg-red-700 cursor-pointer"
            >
              Create
            </button>
            <button
              type="button"
              onClick={() => setCreating(false)}
              className="min-h-[44px] px-3 rounded-xl border border-slate-200 text-xs font-semibold text-slate-600 hover:bg-slate-50 cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </form>
      )}

      {/* Saved Decks Library */}
      {decks.length > 0 && (
        <div className="bg-white border border-slate-200 rounded-2xl p-3 sm:p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
            <div className="flex items-center gap-2">
              <span className="text-xs font-bold text-slate-900">Saved Decks</span>
              <span className="font-mono text-xs font-semibold text-slate-500 tabular-nums">
                ({decks.length})
              </span>
            </div>

            {decks.length >= 4 && (
              <div className="relative w-full sm:w-56">
                <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="search"
                  value={deckSearchQuery}
                  onChange={(e) => setDeckSearchQuery(e.target.value)}
                  placeholder="Filter decks..."
                  aria-label="Filter deck lists"
                  className="w-full min-h-[38px] pl-8 pr-2.5 rounded-xl border border-slate-200 bg-slate-50 focus:bg-white text-xs text-slate-800 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-red-600"
                />
              </div>
            )}
          </div>

          {filteredDecks.length === 0 ? (
            <div className="py-4 px-2 text-xs text-slate-500 text-center">
              No decks matching &ldquo;{deckSearchQuery.trim()}&rdquo;.
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
              {filteredDecks.map((deck) => {
                const isSelected = deck.id === activeDeck?.id;
                const entriesList = Array.isArray(deck.entries) ? deck.entries : [];
                const count = entriesList.reduce(
                  (s, e) => s + Math.max(0, Math.round(Number(e?.quantity) || 0)),
                  0
                );
                const fmtShort =
                  (deck.format || 'Eternal') === 'Standard' ? 'STD' : 'ETN';
                return (
                  <button
                    key={deck.id}
                    type="button"
                    onClick={() => {
                      onSelectDeck(deck.id);
                      setSelectedCostBucket(null);
                      setConfirmDeleteId(null);
                      setConfirmRemovePreserved(null);
                      setShareUrl(null);
                      setShowImageLossWarning(false);
                    }}
                    className={`min-h-[44px] px-3.5 py-2.5 rounded-xl text-left border transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-slate-900 text-white border-slate-900 shadow-sm'
                        : 'bg-white text-slate-800 border-slate-200 hover:border-slate-300'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold truncate">{deck.name}</span>
                      <span
                        className={`font-mono text-[10px] font-bold shrink-0 ${
                          isSelected
                            ? 'text-slate-300'
                            : fmtShort === 'STD'
                            ? 'text-sky-700'
                            : 'text-amber-700'
                        }`}
                      >
                        {fmtShort}
                      </span>
                    </div>
                    <div
                      className={`mt-0.5 text-[11px] font-mono tabular-nums truncate ${
                        isSelected ? 'text-slate-300' : 'text-slate-500'
                      }`}
                    >
                      {count}/40+ cards · {deck.archetype}
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {!activeDeck && (
        <div className="p-8 rounded-2xl bg-white border border-slate-200 text-center space-y-3">
          <h2 className="font-display text-lg font-bold text-slate-900">No Decks Yet</h2>
          <p className="text-sm text-slate-500">
            Create a Standard or Eternal deck to start adding Battle Spirits cards.
          </p>
          <button
            type="button"
            onClick={() => setCreating(true)}
            className="min-h-[44px] px-5 rounded-xl bg-slate-900 text-white text-xs font-semibold inline-flex items-center gap-2 hover:bg-slate-800 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>Create New Deck</span>
          </button>
        </div>
      )}

      {activeDeck && testingHand && (
        <TestHandPanel
          deckId={activeDeck.id}
          deckName={activeDeck.name}
          resolvedEntries={resolvedEntries}
          onInspectCard={onInspectCard}
          onClose={() => setTestingHand(false)}
        />
      )}

      {activeDeck && (
        <div className="space-y-4">
          {/* Mobile Compact Deck Bar & Workspace Switcher */}
          <div className="lg:hidden bg-white border border-slate-200 rounded-2xl p-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2.5">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h2 className="font-display text-base font-bold text-slate-900 truncate">
                    {activeDeck.name}
                  </h2>
                  <button
                    type="button"
                    onClick={() =>
                      onChangeDeckFormat(
                        activeDeck.id,
                        activeFormat === 'Standard' ? 'Eternal' : 'Standard'
                      )
                    }
                    aria-label={`Switch format from ${activeFormat}`}
                    className={`min-h-[28px] px-2 rounded-lg text-[10px] font-mono font-bold text-white shrink-0 cursor-pointer ${
                      activeFormat === 'Standard' ? 'bg-sky-700' : 'bg-amber-700'
                    }`}
                  >
                    {activeFormat === 'Standard' ? 'STD' : 'ETN'}
                  </button>
                </div>
                <div className="flex items-center gap-2 text-[11px] mt-0.5">
                  <span className="font-mono font-bold tabular-nums text-slate-900">
                    {totalCards}/40+
                  </span>
                  <span aria-hidden="true" className="text-slate-300">·</span>
                  <span
                    className={`font-semibold truncate ${
                      deckLegalityStatus.tone === 'legal'
                        ? 'text-emerald-700'
                        : deckLegalityStatus.tone === 'unverified'
                        ? 'text-slate-600'
                        : 'text-amber-700'
                    }`}
                  >
                    {deckStatusLabel}
                  </span>
                </div>
              </div>

              <button
                type="button"
                onClick={() => {
                  setQuickAddOpen((v) => !v);
                  if (mobileWorkspaceTab === 'stats') {
                    setMobileWorkspaceTab('roster');
                  }
                }}
                aria-expanded={quickAddOpen}
                className={`min-h-[40px] px-3 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer transition-colors ${
                  quickAddOpen
                    ? 'bg-slate-900 text-white'
                    : 'bg-red-600 text-white hover:bg-red-700'
                }`}
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{quickAddOpen ? 'Hide Add' : 'Quick Add'}</span>
              </button>
            </div>

            <div
              role="group"
              aria-label="Mobile deck workspace view"
              className="grid grid-cols-3 gap-1 p-1 bg-slate-100 rounded-xl"
            >
              {[
                { id: 'roster' as const, label: `Roster (${totalCards})` },
                { id: 'stats' as const, label: 'Stats & Export' },
                { id: 'all' as const, label: 'Show All' },
              ].map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setMobileWorkspaceTab(tab.id)}
                  aria-pressed={mobileWorkspaceTab === tab.id}
                  className={`min-h-[36px] px-2 rounded-lg text-xs font-semibold transition-colors cursor-pointer tabular-nums ${
                    mobileWorkspaceTab === tab.id
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
            <div
              className={`lg:col-span-5 space-y-4 order-2 lg:order-1 ${
                mobileWorkspaceTab === 'roster' ? 'hidden lg:block' : ''
              }`}
            >
              <div className="p-4 rounded-2xl bg-white border border-slate-200 space-y-5">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <h2 className="font-display text-lg font-bold text-slate-900 truncate">
                    {activeDeck.name}
                  </h2>
                  <p className="text-xs text-slate-500">
                    {activeDeck.archetype} · Updated {activeDeck.updatedAt}
                  </p>
                </div>

                <div className="text-right shrink-0">
                  <div className="font-mono text-xl font-bold tabular-nums text-slate-900">
                    {totalCards}
                    <span className="text-sm font-normal text-slate-400"> / 40+</span>
                  </div>
                  <div
                    className={`text-[11px] font-semibold ${
                      deckLegalityStatus.tone === 'legal'
                        ? 'text-emerald-700'
                        : deckLegalityStatus.tone === 'unverified'
                        ? 'text-slate-600'
                        : 'text-amber-700'
                    }`}
                  >
                    {deckStatusLabel}
                  </div>
                </div>
              </div>

              {/* Deck Format Controls */}
              <div className="space-y-2.5 pt-1">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-xs font-semibold text-slate-600">Target Format</span>
                  <div className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-xl">
                    {(['Standard', 'Eternal'] as GameFormat[]).map((fmt) => (
                      <button
                        key={fmt}
                        type="button"
                        onClick={() => onChangeDeckFormat(activeDeck.id, fmt)}
                        className={`min-h-[36px] px-3 rounded-lg text-xs font-semibold transition-colors cursor-pointer whitespace-nowrap ${
                          activeFormat === fmt
                            ? fmt === 'Standard'
                              ? 'bg-sky-700 text-white shadow-sm'
                              : 'bg-amber-700 text-white shadow-sm'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {fmt}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {hasViolations && (
                <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 space-y-2.5 text-xs text-amber-950">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                    <div className="space-y-1">
                      {formatIllegalEntries.length > 0 && (
                        <p>
                          <span className="font-semibold">
                            {formatIllegalEntries.length} card
                            {formatIllegalEntries.length === 1 ? '' : 's'} not legal in Standard:
                          </span>{' '}
                          {formatIllegalEntries.map((e) => e.card.name).join(', ')}.
                        </p>
                      )}
                      {restrictionViolations.length > 0 && (
                        <p>
                          <span className="font-semibold">Restriction limit exceeded:</span>{' '}
                          {restrictionViolations
                            .map((e) =>
                              isTokenCard(e.card)
                                ? `${e.card.name} (Token — outside deck)`
                                : `${e.card.name} (${e.card.restriction})`
                            )
                            .join(', ')}
                          .
                        </p>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => onRemoveIllegalCards(activeDeck.id)}
                      className="min-h-[36px] px-3 rounded-lg bg-amber-700 text-white font-semibold hover:bg-amber-800 cursor-pointer"
                    >
                      Fix / Remove Illegal
                    </button>
                    {formatIllegalEntries.length > 0 && activeFormat === 'Standard' && (
                      <button
                        type="button"
                        onClick={() => onChangeDeckFormat(activeDeck.id, 'Eternal')}
                        className="min-h-[36px] px-3 rounded-lg bg-white border border-amber-300 text-amber-900 font-semibold hover:bg-amber-100 cursor-pointer"
                      >
                        Switch to Eternal
                      </button>
                    )}
                  </div>
                </div>
              )}

              {unverifiedFormatEntries.length > 0 && (
                <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 flex items-start gap-2 text-xs text-slate-700">
                  <AlertTriangle className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
                  <p>
                    <span className="font-semibold">
                      Legality unverified for {unverifiedFormatEntries.length} card
                      {unverifiedFormatEntries.length === 1 ? '' : 's'}:
                    </span>{' '}
                    {unverifiedFormatEntries.map((e) => e.card.name).join(', ')}. Format metadata
                    is missing or unverified, so these entries are preserved.
                  </p>
                </div>
              )}

              <div className="h-2 rounded-full bg-slate-100 overflow-hidden">
                <div
                  className={`h-full transition-all duration-300 ${
                    resolvedTotalCards >= targetMin && preservedTotalCards === 0 && !hasViolations
                      ? 'bg-emerald-600'
                      : 'bg-red-600'
                  }`}
                  style={{ width: `${progressPct}%` }}
                />
              </div>

              <DeckStatsPanel resolvedEntries={resolvedEntries} totalCards={resolvedTotalCards} />

              <DeckCostChart
                resolvedEntries={resolvedEntries}
                totalCards={resolvedTotalCards}
                selectedCostBucket={selectedCostBucket}
                onSelectCostBucket={setSelectedCostBucket}
              />

              <DeckD3Charts
                resolvedEntries={resolvedEntries}
                totalCards={resolvedTotalCards}
                selectedCostBucket={selectedCostBucket}
                onSelectCostBucket={setSelectedCostBucket}
                showCostCurve={false}
              />

              <DeckCompositionChart typeCounts={typeCounts} totalCards={resolvedTotalCards} />

              <div className="space-y-2.5 pt-2 border-t border-slate-100">
                <div className="grid grid-cols-2 sm:flex sm:flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleDownloadImage}
                    disabled={!imageExportPreflight.canExportImage || downloading}
                    title={
                      !imageExportPreflight.canExportImage && preservedTotalCards > 0
                        ? 'Visual PNG requires resolved cards — use Export Deck (JSON/CSV), Share, or Text Format to preserve unresolved entries'
                        : undefined
                    }
                    className="sm:flex-1 sm:min-w-[140px] min-h-[44px] px-3 sm:px-4 rounded-xl bg-red-600 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 sm:gap-2 hover:bg-red-700 disabled:opacity-45 cursor-pointer whitespace-nowrap"
                  >
                    {downloading ? (
                      <Loader2 className="w-4 h-4 animate-spin shrink-0" />
                    ) : downloaded ? (
                      <Check className="w-4 h-4 shrink-0" />
                    ) : (
                      <Download className="w-4 h-4 shrink-0" />
                    )}
                    <span>
                      {downloading
                        ? 'Generating PNG...'
                        : downloaded
                        ? 'Image Saved'
                        : 'Download Decklist'}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={handleCopyList}
                    disabled={totalCards === 0}
                    className="sm:flex-1 sm:min-w-[140px] min-h-[44px] px-3 sm:px-4 rounded-xl bg-slate-900 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 sm:gap-2 hover:bg-slate-800 disabled:opacity-45 cursor-pointer whitespace-nowrap"
                  >
                    {copied ? <Check className="w-4 h-4 shrink-0" /> : <Copy className="w-4 h-4 shrink-0" />}
                    <span>{copied ? 'Copied Deck List' : 'Copy Deck List'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleShareDeck}
                    disabled={totalCards === 0}
                    className={`min-h-[44px] px-3.5 rounded-xl border text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-45 ${
                      shareUrl
                        ? 'border-sky-700 bg-sky-700 text-white'
                        : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                    aria-label="Generate shareable link for this deck"
                  >
                    {shareCopied ? <Check className="w-4 h-4" /> : <Share2 className="w-4 h-4" />}
                    <span>{shareCopied ? 'Link Copied' : 'Share Deck'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowExportOptions((v) => !v);
                      setShowTextExport(false);
                      setShowImageLossWarning(false);
                      setShareUrl(null);
                    }}
                    disabled={totalCards === 0}
                    className={`min-h-[44px] px-3.5 rounded-xl border text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-45 ${
                      showExportOptions
                        ? 'border-slate-900 bg-slate-900 text-white'
                        : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                    aria-expanded={showExportOptions}
                    aria-label="Export deck as JSON or CSV file"
                  >
                    <FileDown className="w-4 h-4" />
                    <span>Export Deck</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setShowTextExport((v) => !v);
                      setShowExportOptions(false);
                      setShowImageLossWarning(false);
                      setShareUrl(null);
                    }}
                    disabled={totalCards === 0}
                    className="min-h-[44px] px-3 rounded-xl border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 disabled:opacity-45 text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer shrink-0"
                    aria-expanded={showTextExport}
                    aria-label="Preview text deck list format"
                  >
                    <FileText className="w-4 h-4" />
                    <span>{showTextExport ? 'Hide Text' : 'Text Format'}</span>
                  </button>
                </div>

                {!imageExportPreflight.canExportImage && imageExportPreflight.warningMessage && (
                  <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 flex items-start gap-2 text-xs text-amber-950">
                    <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                    <p>{imageExportPreflight.warningMessage}</p>
                  </div>
                )}

                {showImageLossWarning && imageExportPreflight.requiresLossWarning && (
                  <div
                    role="alertdialog"
                    aria-label="Visual image export omits unresolved or ambiguous entries"
                    className="p-3.5 rounded-xl bg-amber-50 border border-amber-300 space-y-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-start gap-2 text-xs text-amber-950">
                        <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                        <div className="space-y-1">
                          <div className="font-semibold">
                            Visual Image Will Omit {imageExportPreflight.omittedTotalCards} Preserved Card
                            {imageExportPreflight.omittedTotalCards === 1 ? '' : 's'}
                          </div>
                          <p className="text-[11px] text-amber-900/90 leading-relaxed">
                            {imageExportPreflight.warningMessage}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowImageLossWarning(false)}
                        className="min-h-[28px] min-w-[28px] rounded-lg text-amber-700 hover:bg-amber-100 flex items-center justify-center cursor-pointer shrink-0"
                        aria-label="Dismiss visual export warning"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => handleExportDeckFile('json')}
                        className="min-h-[38px] px-3 rounded-lg bg-white border border-amber-300 hover:bg-amber-100 text-amber-950 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <FileJson className="w-3.5 h-3.5 text-amber-700" />
                        <span>Download JSON (Lossless)</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleExportDeckFile('csv')}
                        className="min-h-[38px] px-3 rounded-lg bg-white border border-amber-300 hover:bg-amber-100 text-amber-950 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-700" />
                        <span>Download CSV (Lossless)</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setShowImageLossWarning(false);
                          setShowTextExport(true);
                        }}
                        className="min-h-[38px] px-3 rounded-lg bg-white border border-amber-300 hover:bg-amber-100 text-amber-950 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <FileText className="w-3.5 h-3.5 text-slate-700" />
                        <span>Preview Text Export</span>
                      </button>
                      <button
                        type="button"
                        onClick={executeDownloadImage}
                        disabled={downloading}
                        className="min-h-[38px] px-3 rounded-lg bg-amber-700 hover:bg-amber-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5" />
                        <span>Export PNG Anyway</span>
                      </button>
                    </div>
                  </div>
                )}

                {shareUrl && totalCards > 0 && (
                  <div className="p-3 rounded-xl bg-sky-50 border border-sky-200 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-sky-950">
                        <Link2 className="w-3.5 h-3.5 text-sky-700 shrink-0" />
                        <span>Shareable Deck Link Ready</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setShareUrl(null)}
                        className="min-h-[28px] min-w-[28px] rounded-lg text-sky-700 hover:bg-sky-100 flex items-center justify-center cursor-pointer"
                        aria-label="Close share deck link"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <p className="text-[11px] text-sky-900/80">
                      Anyone who opens this link will be prompted to import &ldquo;{activeDeck.name}&rdquo; automatically
                      {preservedTotalCards > 0
                        ? ` (${preservedTotalCards} unresolved/ambiguous card${preservedTotalCards === 1 ? '' : 's'} preserved with raw IDs).`
                        : '.'}
                    </p>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        readOnly
                        value={shareUrl}
                        onFocus={(e) => e.target.select()}
                        aria-label="Shareable deck URL"
                        className="flex-1 min-w-0 min-h-[38px] px-2.5 rounded-lg bg-white border border-sky-200 font-mono text-[11px] text-slate-800 focus:outline-none focus:ring-2 focus:ring-sky-600"
                      />
                      <button
                        type="button"
                        onClick={handleShareDeck}
                        className="min-h-[38px] px-3 rounded-lg bg-sky-700 hover:bg-sky-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer"
                      >
                        {shareCopied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                        <span>{shareCopied ? 'Copied' : 'Copy Link'}</span>
                      </button>
                    </div>
                  </div>
                )}

                {showExportOptions && totalCards > 0 && (
                  <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="text-xs font-semibold text-slate-800">
                          Export Deck for Offline Storage
                        </div>
                        <div className="text-[11px] text-slate-500">
                          Download {activeDeck.name} ({totalCards} cards
                          {preservedTotalCards > 0 ? ` · ${preservedTotalCards} preserved` : ''}) as JSON backup or CSV spreadsheet.
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setShowExportOptions(false)}
                        className="min-h-[32px] min-w-[32px] rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-200/60 flex items-center justify-center cursor-pointer"
                        aria-label="Close export options"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => handleExportDeckFile('json')}
                        className="min-h-[44px] px-3.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-100 text-slate-800 text-xs font-semibold inline-flex items-center justify-center gap-2 cursor-pointer"
                      >
                        {lastExportedFormat === 'json' ? (
                          <Check className="w-4 h-4 text-emerald-600" />
                        ) : (
                          <FileJson className="w-4 h-4 text-amber-600" />
                        )}
                        <span>
                          {lastExportedFormat === 'json' ? 'JSON Downloaded' : 'Download JSON (.json)'}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleExportDeckFile('csv')}
                        className="min-h-[44px] px-3.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-100 text-slate-800 text-xs font-semibold inline-flex items-center justify-center gap-2 cursor-pointer"
                      >
                        {lastExportedFormat === 'csv' ? (
                          <Check className="w-4 h-4 text-emerald-600" />
                        ) : (
                          <FileSpreadsheet className="w-4 h-4 text-emerald-600" />
                        )}
                        <span>
                          {lastExportedFormat === 'csv' ? 'CSV Downloaded' : 'Download CSV (.csv)'}
                        </span>
                      </button>
                    </div>
                  </div>
                )}

                {showTextExport && totalCards > 0 && (
                  <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold text-slate-600">
                        Export Format
                      </span>
                      <div className="inline-flex items-center gap-1 p-0.5 bg-slate-200/80 rounded-lg">
                        {[
                          { id: 'grouped' as const, label: 'Name + [Number]' },
                          { id: 'compact' as const, label: 'Qty Number Name' },
                        ].map((opt) => (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => setTextFormatMode(opt.id)}
                            className={`min-h-[28px] px-2.5 rounded-md text-[11px] font-semibold transition-colors cursor-pointer ${
                              textFormatMode === opt.id
                                ? 'bg-white text-slate-900 shadow-sm'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <textarea
                      readOnly
                      value={buildDecklistText(textFormatMode)}
                      rows={Math.min(12, Math.max(4, resolvedEntries.length + preservedEntries.length + 4))}
                      onFocus={(e) => e.target.select()}
                      aria-label="Exportable Battle Spirits deck list text"
                      className="w-full p-2.5 rounded-lg bg-white border border-slate-200 font-mono text-[11px] text-slate-800 leading-relaxed focus:outline-none focus:ring-2 focus:ring-red-600"
                    />
                  </div>
                )}

                {confirmDeleteId === activeDeck.id ? (
                  <div className="p-3 rounded-xl bg-red-50 border border-red-200 flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-red-900">
                      Delete &ldquo;{activeDeck.name}&rdquo;?
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(null)}
                        className="min-h-[36px] px-3 rounded-lg bg-white border border-slate-200 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmDeleteId(null);
                          onDeleteDeck(activeDeck.id);
                        }}
                        className="min-h-[36px] px-3 rounded-lg bg-red-600 text-white text-xs font-semibold hover:bg-red-700 cursor-pointer"
                      >
                        Confirm Delete
                      </button>
                    </div>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteId(activeDeck.id)}
                    className="w-full min-h-[44px] px-4 rounded-xl border border-slate-200 text-slate-600 hover:text-red-700 hover:border-red-200 hover:bg-red-50 text-xs font-semibold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer"
                  >
                    <Trash2 className="w-4 h-4" />
                    <span>Delete Deck</span>
                  </button>
                )}
              </div>
            </div>
          </div>

          <div
            className={`lg:col-span-7 order-1 lg:order-2 ${
              mobileWorkspaceTab === 'stats' ? 'hidden lg:block' : ''
            }`}
          >
            <div className="bg-white border border-slate-200 rounded-2xl overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-slate-900">
                  Deck Roster ({resolvedEntries.length} unique
                  {preservedEntries.length > 0 ? ` · ${preservedTotalCards} preserved` : ''})
                </h3>
                <div className="flex flex-wrap items-center gap-2">
                  {resolvedEntries.length > 0 && (
                    <>
                      <div
                        role="group"
                        aria-label="Deck roster view mode"
                        className="inline-flex items-center gap-1 p-1 bg-slate-100 rounded-xl"
                      >
                        <button
                          type="button"
                          onClick={() => setRosterViewMode('list')}
                          className={`min-h-[34px] px-2.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap ${
                            rosterViewMode === 'list'
                              ? 'bg-white text-slate-900 shadow-sm'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          <List className="w-3.5 h-3.5" />
                          <span>List</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setRosterViewMode('images')}
                          className={`min-h-[34px] px-2.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer whitespace-nowrap ${
                            rosterViewMode === 'images'
                              ? 'bg-white text-slate-900 shadow-sm'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          <LayoutGrid className="w-3.5 h-3.5" />
                          <span>Full Images</span>
                        </button>
                      </div>
                      <button
                        type="button"
                        onClick={() => setFullDeckGalleryOpen(true)}
                        className="min-h-[38px] px-3 rounded-xl border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                        title="Open full visual card decklist"
                      >
                        <Maximize2 className="w-3.5 h-3.5" />
                        <span className="hidden sm:inline">View Full Visual</span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => setQuickAddOpen((v) => !v)}
                    aria-expanded={quickAddOpen}
                    className={`min-h-[40px] px-3 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap transition-colors ${
                      quickAddOpen
                        ? 'bg-slate-900 text-white'
                        : 'text-red-700 bg-red-50 hover:bg-red-100'
                    }`}
                  >
                    {quickAddOpen ? (
                      <>
                        <X className="w-3.5 h-3.5" />
                        <span>Close Quick Add</span>
                      </>
                    ) : (
                      <span>+ Add Cards</span>
                    )}
                  </button>
                </div>
              </div>

              {quickAddOpen && (
                <div className="p-3 sm:p-4 border-b border-slate-100 bg-slate-50/40">
                  <DeckQuickAddPanel
                    deckName={activeDeck.name}
                    deckFormat={activeFormat}
                    totalDeckCards={totalCards}
                    deckColors={deckColors}
                    allCards={allCardsList}
                    consolidatedCatalog={consolidatedCatalog}
                    activeDeckQtyMap={activeDeckQtyMap}
                    onlyDeckLegal={quickAddOnlyLegal}
                    hideTokens={quickAddHideTokens}
                    onChangeOnlyDeckLegal={setQuickAddOnlyLegal}
                    onChangeHideTokens={setQuickAddHideTokens}
                    onUpdateCardQty={onUpdateCardQty}
                    onInspectCard={onInspectCard}
                    onOpenFullSearch={onBrowseCatalog}
                    onClose={handleCloseQuickAdd}
                  />
                </div>
              )}

              {totalCards === 0 ? (
                <div className="p-8 text-center space-y-3">
                  <p className="text-sm text-slate-500">
                    This deck is currently empty. Add cards inline with Quick Add, open full search, or import a text deck list.
                  </p>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <button
                      type="button"
                      onClick={() => setQuickAddOpen(true)}
                      className="min-h-[44px] px-5 rounded-xl bg-red-600 text-white text-xs font-semibold hover:bg-red-700 inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <Plus className="w-4 h-4" />
                      <span>Quick Add Cards</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setImportMode('replace');
                        setImporting(true);
                        setTimeout(() => importTextareaRef.current?.focus(), 60);
                      }}
                      className="min-h-[44px] px-4 rounded-xl border border-slate-200 bg-white text-slate-800 text-xs font-semibold hover:bg-slate-50 inline-flex items-center gap-2 cursor-pointer"
                    >
                      <ClipboardPaste className="w-4 h-4" />
                      <span>Import Deck List</span>
                    </button>
                    <button
                      type="button"
                      onClick={onBrowseCatalog}
                      className="min-h-[44px] px-4 rounded-xl border border-slate-200 bg-white text-slate-700 text-xs font-semibold hover:bg-slate-50 inline-flex items-center gap-2 cursor-pointer"
                    >
                      <Search className="w-4 h-4" />
                      <span>Search Card Database</span>
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  {resolvedEntries.length > 0 &&
                    (rosterViewMode === 'images' ? (
                      <div className="p-3 sm:p-4 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-3">
                        {resolvedEntries.map(({ card, quantity }) => {
                          const maxCopies = getMaxCopies(card);
                          const formatLegality = getCardFormatLegality(card, activeFormat);
                          const isIllegalInStd =
                            activeFormat === 'Standard' && formatLegality === 'illegal';
                          const isUnknownFormat = formatLegality === 'unknown';
                          const isOverRestricted = quantity > maxCopies;

                          return (
                            <div
                              key={card.id}
                              className={`rounded-2xl border overflow-hidden flex flex-col bg-white ${
                                isIllegalInStd || isOverRestricted
                                  ? 'border-amber-300 ring-1 ring-amber-200'
                                  : 'border-slate-200'
                              }`}
                            >
                              <button
                                type="button"
                                onClick={() => onInspectCard(card)}
                                className="relative aspect-[5/7] w-full bg-slate-950 overflow-hidden cursor-pointer group focus:outline-none focus-visible:ring-2 focus-visible:ring-red-600"
                                title={`Inspect ${card.name}`}
                              >
                                <CardArtwork
                                  card={card}
                                  fit="contain"
                                  className="w-full h-full bg-slate-950"
                                />
                                <div className="absolute top-2 right-2 px-2 py-0.5 rounded-lg bg-slate-950/90 text-white font-mono text-xs font-bold tabular-nums shadow-md border border-white/15">
                                  ×{quantity}
                                </div>
                              </button>
                              <div className="p-2 flex flex-col gap-1.5 bg-white border-t border-slate-100">
                                <button
                                  type="button"
                                  onClick={() => onInspectCard(card)}
                                  className="text-left text-xs font-semibold text-slate-900 truncate hover:text-red-700 cursor-pointer"
                                >
                                  {card.name}
                                </button>
                                {isUnknownFormat && (
                                  <span className="text-[10px] font-medium text-slate-500">
                                    Legality unverified
                                  </span>
                                )}
                                <div className="flex items-center justify-between gap-1">
                                  <span className="font-mono text-[10px] text-slate-500 truncate">
                                    {card.cardNumber}
                                  </span>
                                  <div className="flex items-center border border-slate-200 rounded-lg overflow-hidden shrink-0">
                                    <button
                                      type="button"
                                      onClick={() => onUpdateCardQty(card.id, -1)}
                                      className="min-h-[40px] min-w-[40px] flex items-center justify-center text-slate-700 hover:bg-slate-100 cursor-pointer"
                                      aria-label={`Remove one ${card.name}`}
                                    >
                                      <Minus className="w-3.5 h-3.5" />
                                    </button>
                                    <span className="px-1.5 font-mono text-[11px] font-bold tabular-nums">
                                      {quantity}
                                    </span>
                                    <button
                                      type="button"
                                      onClick={() => onUpdateCardQty(card.id, 1)}
                                      disabled={quantity >= maxCopies}
                                      className="min-h-[40px] min-w-[40px] flex items-center justify-center text-slate-700 hover:bg-slate-100 disabled:opacity-35 cursor-pointer"
                                      aria-label={`Add one ${card.name}`}
                                    >
                                      <Plus className="w-3.5 h-3.5" />
                                    </button>
                                  </div>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <ul className="divide-y divide-slate-100">
                        {resolvedEntries.map(({ card, quantity }) => {
                          const meta = COLOR_META[card.color] || COLOR_META.Red;
                          const verifiedFormats = getVerifiedCardFormats(card);
                          const formatLegality = getCardFormatLegality(card, activeFormat);
                          const maxCopies = getMaxCopies(card);
                          const isIllegalInStd =
                            activeFormat === 'Standard' && formatLegality === 'illegal';
                          const isUnknownFormat = formatLegality === 'unknown';
                          const isOverRestricted = quantity > maxCopies;

                          const reductionEntries = (
                            Object.entries(card.reduction || {}) as [BattleSymbolKind, number][]
                          ).filter(([, n]) => n > 0);
                          const rawRowColors =
                            card.colors && card.colors.length > 0
                              ? card.colors
                              : card.secondaryColor
                              ? [card.color, card.secondaryColor]
                              : [card.color];
                          const rowColors = Array.from(
                            new Set(rawRowColors.filter((c) => Boolean(c && COLOR_META[c])))
                          );
                          if (rowColors.length === 0) rowColors.push('Red');

                          return (
                            <li
                              key={card.id}
                              className={`px-3 sm:px-4 py-2.5 flex items-center justify-between gap-3 ${
                                isIllegalInStd || isOverRestricted ? 'bg-amber-50/50' : ''
                              }`}
                            >
                              <button
                                type="button"
                                onClick={() => onInspectCard(card)}
                                className="min-w-0 flex-1 flex items-center gap-3 text-left min-h-[44px] cursor-pointer"
                              >
                                <div
                                  className="w-9 h-9 rounded-lg flex flex-col items-center justify-center font-mono text-xs font-bold text-white shrink-0 tabular-nums"
                                  style={{ backgroundColor: meta.hex }}
                                >
                                  <span>{card.cost}</span>
                                </div>
                                <div className="min-w-0">
                                  <div className="text-sm font-semibold text-slate-900 truncate flex items-center gap-1.5">
                                    {rowColors.slice(0, 3).map((c) => (
                                      <SymbolIcon key={c} color={c} size="xs" variant="gem" />
                                    ))}
                                    <span className="truncate">{card.name}</span>
                                  </div>
                                  <div className="text-xs text-slate-500 flex flex-wrap items-center gap-1">
                                    <span className="font-mono">{card.cardNumber}</span>
                                    <span>·</span>
                                    <span className={`font-semibold ${meta.text}`}>
                                      {rowColors.length > 2
                                        ? `${rowColors.length}-Color`
                                        : rowColors.join('/')}
                                    </span>
                                    <span>{card.subtypeLabel || card.type}</span>
                                    {reductionEntries.length > 0 && (
                                      <>
                                        <span>·</span>
                                        <span className="inline-flex items-center gap-0.5 align-middle">
                                          {reductionEntries.map(([rColor, count]) =>
                                            Array.from({ length: Math.min(count, 4) }).map((_, i) => (
                                              <SymbolIcon
                                                key={`${rColor}-${i}`}
                                                color={rColor}
                                                size="xs"
                                                variant="reduction"
                                              />
                                            ))
                                          )}
                                        </span>
                                      </>
                                    )}
                                    <span>·</span>
                                    <span>{card.rarity}</span>
                                    <span>·</span>
                                    <span
                                      className={
                                        isIllegalInStd
                                          ? 'text-amber-700 font-semibold'
                                          : isUnknownFormat
                                          ? 'text-slate-500 font-semibold'
                                          : verifiedFormats.includes('Standard')
                                          ? 'text-sky-700 font-semibold'
                                          : 'text-amber-700 font-semibold'
                                      }
                                    >
                                      {isIllegalInStd
                                        ? 'ETN Only (Illegal in STD)'
                                        : isUnknownFormat
                                        ? 'Legality unverified'
                                        : verifiedFormats.includes('Standard')
                                        ? 'STD/ETN'
                                        : 'ETN'}
                                    </span>
                                    {card.restriction && card.restriction !== 'Unlimited' && (
                                      <>
                                        <span> · </span>
                                        <span className="text-red-700 font-semibold">
                                          {card.restriction}
                                        </span>
                                      </>
                                    )}
                                  </div>
                                </div>
                              </button>

                              <div className="flex items-center border border-slate-200 rounded-xl overflow-hidden shrink-0 bg-white">
                                <button
                                  type="button"
                                  onClick={() => onUpdateCardQty(card.id, -1)}
                                  className="min-h-[44px] min-w-[44px] flex items-center justify-center text-slate-700 hover:bg-slate-100 cursor-pointer"
                                  aria-label={`Remove one ${card.name}`}
                                >
                                  <Minus className="w-4 h-4" />
                                </button>
                                <span className="px-2 font-mono text-sm font-bold tabular-nums min-w-[1.75rem] text-center">
                                  {quantity}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => onUpdateCardQty(card.id, 1)}
                                  disabled={quantity >= maxCopies}
                                  className="min-h-[44px] min-w-[44px] flex items-center justify-center text-slate-700 hover:bg-slate-100 disabled:opacity-35 cursor-pointer"
                                  aria-label={`Add one ${card.name}`}
                                >
                                  <Plus className="w-4 h-4" />
                                </button>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    ))}

                  {indexedPreservedEntries.length > 0 && (
                    <section
                      aria-label="Preserved unresolved and ambiguous entries"
                      className={`${
                        resolvedEntries.length > 0 ? 'border-t border-slate-200' : ''
                      } divide-y divide-amber-200/70 bg-amber-50/40`}
                    >
                      <div className="px-4 py-3 bg-amber-50/80 flex flex-wrap items-center justify-between gap-2">
                        <div className="space-y-0.5">
                          <div className="text-xs font-semibold text-amber-950">
                            Preserved Unresolved / Ambiguous Entries ({preservedTotalCards}{' '}
                            {preservedTotalCards === 1 ? 'card' : 'cards'})
                          </div>
                          <div className="text-[11px] text-amber-900">
                            {preservedTotalCards} saved card{preservedTotalCards === 1 ? '' : 's'} preserved while catalog entries remain unresolved or ambiguous.
                          </div>
                        </div>
                        <span className="text-[11px] font-medium text-amber-800">
                          Resolve or remove preserved rows before finalizing legality
                        </span>
                      </div>
                      {indexedPreservedEntries.map((item) => {
                        const displayRawId = item.rawCardId.trim() || '(empty card ID)';
                        const isConfirming =
                          confirmRemovePreserved?.deckId === activeDeck.id &&
                          confirmRemovePreserved.target.sourceEntryIndex === item.sourceEntryIndex;
                        const handleRequestRemove = () => {
                          setConfirmRemovePreserved({
                            deckId: activeDeck.id,
                            target: {
                              sourceEntryIndex: item.sourceEntryIndex,
                              expectedRawCardId: item.rawCardId,
                              expectedQuantity: item.rawQuantity,
                              expectedEntriesSnapshot: safeDeckEntries.map((entry) => ({
                                cardId: entry.cardId,
                                quantity: entry.quantity,
                              })),
                            },
                          });
                        };

                        return (
                          <div
                            key={`preserved-${item.sourceEntryIndex}-${item.resolution.status}-${item.rawCardId}`}
                            className="px-4 py-3 space-y-2.5 text-xs"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="min-w-0 space-y-0.5">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="font-mono font-bold text-slate-900 truncate">
                                    {displayRawId}
                                  </span>
                                  <span className="font-mono font-bold text-slate-900 tabular-nums">
                                    ×{item.quantity}
                                  </span>
                                  <span className="text-[10px] font-mono text-slate-500">
                                    Row #{item.sourceEntryIndex + 1}
                                  </span>
                                </div>
                                <div
                                  className={`text-[11px] font-semibold ${
                                    item.resolution.status === 'ambiguous'
                                      ? 'text-amber-800'
                                      : 'text-slate-600'
                                  }`}
                                >
                                  {formatPreservedDiagnosticLabel(item)}
                                </div>
                              </div>

                              <div className="flex items-center gap-2 shrink-0">
                                {item.resolution.status === 'unresolved' && (
                                  <button
                                    type="button"
                                    onClick={() => onUpdateCardQty(item.rawCardId, -1)}
                                    className="min-h-[34px] px-2.5 rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-100 text-[11px] font-semibold cursor-pointer"
                                    aria-label={`Decrement one preserved ${displayRawId}`}
                                  >
                                    -1
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={handleRequestRemove}
                                  className="min-h-[34px] px-2.5 rounded-lg border border-red-200 bg-white text-red-700 hover:bg-red-50 text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                                  aria-label={`Remove preserved entry ${displayRawId} at row ${item.sourceEntryIndex + 1}`}
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                  <span>Remove</span>
                                </button>
                              </div>
                            </div>

                            {isConfirming && confirmRemovePreserved && (
                              <div
                                role="alertdialog"
                                aria-label={`Confirm removal of preserved entry ${displayRawId}`}
                                className="p-2.5 rounded-xl bg-red-50 border border-red-200 flex flex-wrap items-center justify-between gap-2"
                              >
                                <span className="text-[11px] font-semibold text-red-900">
                                  Remove &ldquo;{displayRawId}&rdquo; (×{item.quantity}, Row #{item.sourceEntryIndex + 1})?
                                </span>
                                <div className="flex items-center gap-2">
                                  <button
                                    type="button"
                                    onClick={() => setConfirmRemovePreserved(null)}
                                    className="min-h-[32px] px-2.5 rounded-lg bg-white border border-slate-200 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      const pending = confirmRemovePreserved;
                                      setConfirmRemovePreserved(null);
                                      onRemovePreservedEntry?.(pending.deckId, pending.target);
                                    }}
                                    className="min-h-[32px] px-3 rounded-lg bg-red-600 text-white text-[11px] font-semibold hover:bg-red-700 cursor-pointer"
                                  >
                                    Confirm Remove
                                  </button>
                                </div>
                              </div>
                            )}

                            {item.resolution.status === 'ambiguous' && (
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                                {item.resolution.candidates.map((candidate) => {
                                  const candidateIsToken = isTokenCard(candidate);
                                  const candidateMaxCopies = getMaxCardCopies(candidate);
                                  const candidateIsBanned =
                                    !candidateIsToken && candidateMaxCopies === 0;
                                  const candidateLegality = getCardFormatLegality(
                                    candidate,
                                    activeFormat
                                  );
                                  const candidateRestrictionLabel = candidateIsToken
                                    ? 'Token · Outside Deck'
                                    : candidateIsBanned
                                    ? 'Banned (0 copies)'
                                    : candidate.restriction &&
                                      candidate.restriction !== 'Unlimited'
                                    ? candidate.restriction
                                    : 'Max 3 copies';

                                  return (
                                    <div
                                      key={`cand-${item.sourceEntryIndex}-${candidate.id}`}
                                      className="p-2 rounded-xl border border-amber-200 bg-white flex items-center justify-between gap-2.5"
                                    >
                                      <button
                                        type="button"
                                        onClick={() => onInspectCard(candidate)}
                                        className="min-w-0 flex-1 flex items-center gap-2.5 text-left cursor-pointer group"
                                        title={`Inspect ${candidate.name}`}
                                      >
                                        <div className="w-10 h-14 rounded-lg bg-slate-950 overflow-hidden shrink-0 border border-slate-200">
                                          <CardArtwork
                                            card={candidate}
                                            fit="contain"
                                            className="w-full h-full bg-slate-950"
                                          />
                                        </div>
                                        <div className="min-w-0 space-y-0.5">
                                          <div className="text-xs font-semibold text-slate-900 truncate group-hover:text-red-700">
                                            {candidate.name}
                                          </div>
                                          <div className="text-[10px] font-mono text-slate-500 truncate">
                                            {candidate.cardNumber} · {candidate.setCode}
                                          </div>
                                          <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-semibold">
                                            <span
                                              className={
                                                candidateIsToken
                                                  ? 'text-slate-600'
                                                  : candidateIsBanned
                                                  ? 'text-red-700'
                                                  : candidate.restriction &&
                                                    candidate.restriction !== 'Unlimited'
                                                  ? 'text-amber-700'
                                                  : 'text-emerald-700'
                                              }
                                            >
                                              {candidateRestrictionLabel}
                                            </span>
                                            {activeFormat === 'Standard' &&
                                              candidateLegality === 'illegal' && (
                                                <span className="text-amber-700">· ETN Only</span>
                                              )}
                                          </div>
                                        </div>
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() =>
                                          onResolveAmbiguousEntry?.(
                                            activeDeck.id,
                                            item.rawCardId,
                                            candidate.id
                                          )
                                        }
                                        className="min-h-[34px] px-2.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-semibold shrink-0 cursor-pointer"
                                        aria-label={`Select ${candidate.name} (${candidate.cardNumber}) for ${displayRawId}`}
                                      >
                                        Use Card
                                      </button>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </section>
                  )}
                </>
              )}
            </div>
          </div>
          </div>
        </div>
      )}

      {/* Fullscreen Full-Image Decklist Viewer */}
      {fullDeckGalleryOpen && activeDeck && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/92 backdrop-blur-md flex flex-col"
          role="dialog"
          aria-modal="true"
          aria-labelledby="full-deck-gallery-title"
          onClick={() => setFullDeckGalleryOpen(false)}
        >
          <div
            className="px-4 sm:px-6 py-3.5 border-b border-white/10 flex items-center justify-between gap-3 shrink-0"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="min-w-0">
              <h2
                id="full-deck-gallery-title"
                className="font-display text-base sm:text-lg font-bold text-white truncate"
              >
                {activeDeck.name}
              </h2>
              <p className="text-xs text-slate-400 font-mono tabular-nums">
                {activeDeck.format} · {totalCards} total cards · {resolvedEntries.length} unique
              </p>
            </div>
            <button
              type="button"
              onClick={() => setFullDeckGalleryOpen(false)}
              className="min-h-[40px] min-w-[40px] rounded-xl bg-white/10 text-white hover:bg-white/20 flex items-center justify-center shrink-0 cursor-pointer"
              aria-label="Close full image decklist"
            >
              <X className="w-5 h-5" />
            </button>
          </div>
          <div
            className="flex-1 overflow-y-auto p-4 sm:p-6"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="max-w-7xl mx-auto grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 sm:gap-4">
              {resolvedEntries.map(({ card, quantity }) => (
                <button
                  key={`full-${card.id}`}
                  type="button"
                  onClick={() => {
                    setFullDeckGalleryOpen(false);
                    onInspectCard(card);
                  }}
                  className="group relative aspect-[5/7] rounded-2xl overflow-hidden bg-slate-900 border border-white/10 hover:border-white/35 transition-all cursor-pointer text-left"
                >
                  <CardArtwork
                    card={card}
                    fit="contain"
                    className="w-full h-full bg-slate-950"
                  />
                  <div className="absolute top-2 right-2 px-2.5 py-0.5 rounded-lg bg-slate-950/90 text-white font-mono text-xs font-bold tabular-nums shadow-lg border border-white/15">
                    ×{quantity}
                  </div>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export const DeckBuilderView = React.memo(DeckBuilderViewInner);
DeckBuilderView.displayName = 'DeckBuilderView';
