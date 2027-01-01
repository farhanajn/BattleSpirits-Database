import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  BattleSpiritsCard,
  CardColor,
  GameFormat,
  ProductSet,
  SetCategory,
} from '../src/types/card.ts';
import { getManualWikiMapping } from '../src/utils/ManualWikiMapping.ts';
import { extractTenseiSideInfo } from '../src/utils/cardRules.ts';
import {
  evaluateCardCompleteness,
  extractArtworkFileParam,
  hasMeaningfulEffects,
  isLikelyNonCardWikiTitle,
  isPlaceholderArtworkUrl,
  sanitizeEffectsArray,
} from '../src/utils/cardCompletion.ts';
import { sanitizeCatalogDocumentId, sanitizeCatalogSetCodeId } from '../src/utils/catalogDocumentId.ts';
import {
  CATALOG_BACKUP_SCHEMA_VERSION,
  canonicalJsonStringify,
  isValidCatalogDocId,
  normalizeForDeterministicJson,
  type CatalogBackupBundle,
  type CatalogBackupScope,
  type CatalogImportBatchRecord,
} from '../src/utils/catalogBackupAndRollback.ts';
import {
  ImportSafeguardError,
  isAuthorizedLegacyCompleteUnavailable,
  isAuthorizedLegacyPb39Illustrator,
  validateTranslationProvenance,
  validateVerificationHonesty,
} from '../src/utils/importQualitySafeguards.ts';
import firebaseConfig from '../firebase-applet-config.json' with { type: 'json' };
import {
  classifyWikiPageBundle,
  isStrictSystemWikiTitle,
  type WikiPageClassification,
} from './wikiPageClassifier.ts';
import { doesFileCardNumberConflict, isCardArtworkFile } from './wikiCardLookup.ts';
import {
  batchFetchWikiPages,
  cleanWikitextInline,
  defaultVariant,
  enrichSetMetadata,
  ensureBanListLoaded,
  extractPromoSectionsAndLinkedSets,
  extractTaggedCardTableBlocks,
  fetchWikiJson,
  getSyncedWikiDirectory,
  getWikiRequestStats,
  hydrateCardFromWikitext,
  normalizeRarity,
  parseSetTableRows,
  parseTemplateFields,
  resolveCardRestriction,
  resolvePromoSubSeriesSetCode,
  upsertStoredSetMetadata,
  WIKI_BASE,
  type WikiPageBundle,
} from './wikiService.ts';
import {
  beginImportBatchJournal,
  commitCatalogImportBatchToStorage,
  getDefaultCatalogStateFile,
  getStorageHealthAndRecoveryReport,
  loadCatalogScanStateFromStorage,
  markImportBatchInterrupted,
  resetStorageTrackerForPath,
  resolveCatalogRuntimeDir,
  saveCatalogScanStateToStorage,
  streamChunkedCatalogEntries,
  type StorageRecoveryReport,
} from './catalogStorage.ts';

export {
  getDefaultCatalogStateFile,
  getStorageHealthAndRecoveryReport,
  resolveCatalogRuntimeDir,
  streamChunkedCatalogEntries,
  type StorageRecoveryReport,
};

const DEFAULT_RUNTIME_PROJECT_ID =
  process.env.FIREBASE_PROJECT_ID || firebaseConfig.projectId || 'totemic-day-3xq1s';
const DEFAULT_RUNTIME_DATABASE_ID =
  process.env.FIRESTORE_DATABASE_ID ||
  firebaseConfig.firestoreDatabaseId ||
  'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0';

export type SetScanStatus = 'pending' | 'scanning' | 'completed' | 'failed';
export type ComparisonClassification =
  | 'matched'
  | 'missing'
  | 'uncertain'
  | 'potential_duplicate'
  | 'updated_metadata';

export type SourceCollectionType =
  | 'regular_booster'
  | 'starter_deck'
  | 'px_series'
  | 'promo_list'
  | 'campaign'
  | 'event_prize'
  | 'collab_promo'
  | 'supplementary_other';

export interface SourceCoverageBucket {
  sourceType: SourceCollectionType;
  label: string;
  setsDiscovered: number;
  setsScanned: number;
  setsPending: number;
  setsFailed: number;
  cardsDiscovered: number;
  cardsMatched: number;
  cardsMissing: number;
  cardsImportable: number;
  status: 'complete' | 'partial' | 'pending' | 'failed' | 'unscanned';
}

export interface DiscoveredSetRecord extends ProductSet {
  sources: string[];
  aliases?: string[];
  sourceCollectionType?: SourceCollectionType;
  scanSection?: string;
  cardNumberPrefix?: string;
  categorySweepTitles?: string[];
  isNumberOnly: boolean;
  inBsDatabase: boolean;
  scanStatus: SetScanStatus;
  lastScanAt: string | null;
  lastError: string | null;
  discoveredCount: number;
  existingCount: number;
  missingCount: number;
  updatedCount: number;
  uncertainCount: number;
  duplicateCount: number;
  incompleteCount: number;
  missingArtworkCount: number;
}

export interface DiscoveredCardEntry {
  discoveryKey: string;
  card: BattleSpiritsCard;
  sourceSetCode: string;
  originalSetCode?: string;
  sourceWikiTitle: string;
  alternateNames: string[];
  rawArtworkFile: string;
  hasArtworkHint: boolean;
  incompleteFields: string[];
  parseWarnings: string[];
  classification: ComparisonClassification;
  matchedExistingId?: string;
  matchSignals: string[];
  matchConfidence: number;
  metadataDeltas: string[];
  approvedForImport: boolean;
  imported: boolean;
  importedAt?: string | null;
  wikiPageType?: WikiPageClassification;
  pageTypeReason?: string;
  excludedAsNonCard?: boolean;
  lastRetryAt?: string | null;
  lastRetryOutcome?:
    | 'imported'
    | 'matched_existing'
    | 'updated_metadata'
    | 'reconciled_set_page'
    | 'non_card_excluded'
    | 'still_recoverable'
    | 'needs_review'
    | 'failed';
}

export interface CatalogScanErrorLog {
  setCode: string;
  page?: string;
  message: string;
  timestamp: string;
}

export interface CatalogRetrySummary {
  mode: 'recoverable' | 'single' | 'needs_review' | 'all';
  ranAt: string;
  recoverableFound: number;
  reprocessedCount: number;
  recoveredToReadyCount: number;
  importedCount: number;
  matchedExistingCount: number;
  updatedExistingCount: number;
  extractedFromSetPagesCount: number;
  nonCardExcludedCount: number;
  resolvedCount: number;
  stillRecoverableCount: number;
  needsReviewRemainingCount: number;
  failedAgainCount: number;
  failureReasons: Array<{
    category: RejectionDiagnosticCategory;
    reason: string;
    count: number;
    sampleCardNumbers: string[];
  }>;
  nextCursor?: string | null;
  remainingBatchCount?: number;
}

export interface CatalogDiagnosticsSnapshot {
  rejectedCards: RejectedCatalogCard[];
  failedImports: FailedImportRecord[];
  confirmedDuplicatesCount: number;
  nonCardExcludedCount: number;
  setPagesReconciledCount: number;
  lastRetrySummary: CatalogRetrySummary | null;
  updatedAt: string;
}

export interface GlobalDiscoveryCheckpointState {
  nextSourceIndex: number;
  activeSourceKey: string | null;
  continueParams: Record<string, string>;
  pendingTitlesQueue: string[];
  seenTitlesCount: number;
  completedSources: string[];
  totalGlobalTitlesFound: number;
  processedGlobalTitles: number;
  completed: boolean;
  lastGlobalDiscoveryAt: string | null;
}

export interface ImportProgressState {
  inProgress: boolean;
  totalTargetCount: number;
  processedCount: number;
  remainingCount: number;
  lastCursor: string | null;
  batchSize: number;
  lastBatchAt: string | null;
}

export interface CatalogScanState {
  jobStatus: 'idle' | 'running' | 'paused' | 'completed' | 'failed';
  startedAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
  totalSetsToScan: number;
  scannedSetsCount: number;
  currentSetCode: string | null;
  pendingSetCodes: string[];
  failedSetCodes: string[];
  errorLogs: CatalogScanErrorLog[];
  sets: Record<string, DiscoveredSetRecord>;
  discoveredCards: Record<string, DiscoveredCardEntry>;
  importedCards: Record<string, BattleSpiritsCard>;
  lastFailedImports?: FailedImportRecord[];
  lastRetrySummary?: CatalogRetrySummary | null;
  nonCardExcludedCount?: number;
  setPagesReconciledCount?: number;
  discoveryCheckpoints?: GlobalDiscoveryCheckpointState;
  importProgress?: ImportProgressState;
  failedWikiRequestsCount?: number;
  failedFirestoreWritesCount?: number;
  lastSuccessfulReconciliationAt?: string | null;
}

export interface CatalogDependencies {
  fetchWikiJsonFn?: (params: Record<string, string>) => Promise<Record<string, unknown>>;
  batchFetchPagesFn?: (titles: string[]) => Promise<Map<string, WikiPageBundle>>;
  existingCardsProvider?: () => BattleSpiritsCard[];
  stateFilePath?: string;
}

export interface CatalogOverviewSummary {
  totalWikiSetsDiscovered: number;
  totalSetsInBsDatabase: number;
  setsScanned: number;
  setsPending: number;
  setsFailed: number;
  numberOnlySetsCount: number;
  promoSetsDiscovered: number;
  promoSetsScanned: number;
  promoCardsFound: number;
  promoCardsMissing: number;
  totalWikiCardsDiscovered: number;
  totalUniqueCardsDiscovered: number;
  existingCardsMatched: number;
  missingCards: number;
  eligibleForImportCount: number;
  updatedMetadataCards: number;
  cardsPendingReview: number;
  potentialDuplicates: number;
  incompleteMetadataCards: number;
  missingArtworkCards: number;
  importedCardsCount: number;
  rejectedOrSkippedCount: number;
  remainingToImportCount: number;
  failedWikiRequestsCount: number;
  failedFirestoreWritesCount: number;
  lastSuccessfulReconciliationAt: string | null;
  globalDiscoveryCompleted: boolean;
  globalDiscoveryProcessed: number;
  globalDiscoveryTotal: number;
  coverageComplete: boolean;
  coverageWarning: string | null;
  sourceCoverage: SourceCoverageBucket[];
  jobStatus: CatalogScanState['jobStatus'];
  currentSetCode: string | null;
  scannedSetsCount: number;
  totalSetsToScan: number;
  startedAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
}

export type RejectionDiagnosticCategory =
  | 'confirmed_duplicate'
  | 'invalid_or_unsafe'
  | 'insufficient_identifying_info'
  | 'unsupported_identifier'
  | 'wiki_extraction_error'
  | 'database_write_failure'
  | 'permission_failure'
  | 'temporary_retryable'
  | 'unexpected_error';

export interface RejectedCatalogCard {
  discoveryKey: string;
  cardNumber: string;
  name: string;
  wikiTitle: string;
  originalSetCode: string;
  normalizedSetCode: string;
  reason: string;
  diagnosticCategory: RejectionDiagnosticCategory;
  recoverable: boolean;
  recommendedAction: string;
  missingFields: string[];
  duplicateMatch?: string;
  classification: ComparisonClassification;
  wikiPageType?: WikiPageClassification;
  matchConfidence?: number;
}

export interface PlannedImportScope {
  targetSetCodes: string[];
  setCodes: string[];
  cardIds: string[];
}

export interface ImportValidationReport {
  valid: boolean;
  willAddSets: number;
  willAddCards: number;
  willUpdateMetadata: number;
  skippedUncertain: number;
  skippedDuplicates: number;
  skippedAlreadyImported: number;
  confirmedDuplicatesCount: number;
  skippedInvalid: number;
  manualMappingsProtected: number;
  warnings: string[];
  selectedKeys: string[];
  rejectedCards: RejectedCatalogCard[];
  plannedScope?: PlannedImportScope;
}

export interface FailedImportRecord {
  discoveryKey: string;
  cardNumber: string;
  name: string;
  reason: string;
  diagnosticCategory?: RejectionDiagnosticCategory;
  recoverable?: boolean;
  recommendedAction?: string;
}

export interface ImportExecutionResult {
  addedSetsCount: number;
  addedCardsCount: number;
  updatedMetadataCount: number;
  skippedCount: number;
  confirmedDuplicatesCount: number;
  importedCards: BattleSpiritsCard[];
  importedSets: ProductSet[];
  rejectedCards: RejectedCatalogCard[];
  failedImports: FailedImportRecord[];
  processedInBatch: number;
  totalEligible: number;
  remainingToImport: number;
  nextCursor: string | null;
  batchManifest?: CatalogImportBatchRecord;
}

export function resolveStateFilePath(override?: string): string {
  return override || getDefaultCatalogStateFile();
}

const ALL_COLORS: CardColor[] = ['Red', 'Purple', 'White', 'Yellow', 'Green', 'Blue'];
const CARD_SETS_IGNORE_TITLES = new Set([
  'Card Sets',
  'Banned and Restricted Cards',
  'Battle Spirits Wiki',
  'Main Page',
  'Special:Search',
]);
const GENERIC_PROMO_HUB_CODES = new Set([
  'PROMO',
  'PROMO-PX',
  'PROMO-REG',
  'PROMO-CMP',
  'PROMO-LIM',
  'PROMO-JMP',
  'PROMO-ANM',
  'PROMO-X',
]);

let scanMutex = false;
let setDiscoveryMutex = false;
let globalDiscoveryMutex = false;
let importMutex = false;
let reprocessMutex = false;

export function normalizeCompareText(raw?: string): string {
  return (raw || '')
    .trim()
    .toLowerCase()
    .replace(/[\u2018\u2019\u201C\u201D`´]/g, "'")
    .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeCompareCompact(raw?: string): string {
  return normalizeCompareText(raw).replace(/[^a-z0-9\p{L}\p{N}]/gu, '');
}

export function normalizeCardNumForCompare(raw?: string): string {
  return (raw || '')
    .trim()
    .toUpperCase()
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s+/g, '');
}

/**
 * Generates equivalent normalized comparison keys for a card number
 * (handling hyphenation & zero-padding differences such as SD57-06 vs SD57-006 or PX01 vs PX-01).
 */
export function buildCardNumberCompareKeys(raw?: string, setCodeHint?: string): string[] {
  const base = normalizeCardNumForCompare(raw);
  if (!base || base === 'WIKI') return [];
  const keys = new Set<string>([base]);

  const addWithSideVariants = (num: string) => {
    keys.add(num);
    // Double-sided (A)/(B) equivalents: BS73-TCP01(A) <-> BS73-TCP01A <-> BS73-TCP01, BS73-TCP02(B) <-> BS73-TCP02B
    const parenSide = num.match(/^(.*)\(([AB])\)$/);
    if (parenSide) {
      const [, stem, side] = parenSide;
      keys.add(`${stem}${side}`);
      if (side === 'A') keys.add(stem);
      return;
    }
    const bareSide = num.match(/^([A-Z0-9]+-(?:TCP|TX|TW|TM|T)[0-9]+)([AB])$/);
    if (bareSide) {
      const [, stem, side] = bareSide;
      keys.add(`${stem}(${side})`);
      return;
    }
    if (/^[A-Z0-9]+-(?:TCP|TX|TW|TM)\d+$/.test(num)) {
      keys.add(`${num}(A)`);
      keys.add(`${num}A`);
    }
  };

  addWithSideVariants(base);

  const expandNumber = (candidate: string) => {
    addWithSideVariants(candidate);
    const padMatch = candidate.match(/^([A-Z0-9]+)-([A-Z]*)(\d+)([A-Z]*(?:\([AB]\))?)$/);
    if (padMatch) {
      const [, prefix, midAlpha, digits, suffix] = padMatch;
      const unpadded = String(Number(digits));
      if (unpadded && unpadded !== 'NaN') {
        addWithSideVariants(`${prefix}-${midAlpha}${unpadded}${suffix}`);
        addWithSideVariants(`${prefix}-${midAlpha}${unpadded.padStart(2, '0')}${suffix}`);
        addWithSideVariants(`${prefix}-${midAlpha}${unpadded.padStart(3, '0')}${suffix}`);
      }
      if (!midAlpha && /^(?:PX|P|X)\d+/.test(prefix)) {
        addWithSideVariants(`${prefix}${digits}${suffix}`);
      }
    } else {
      const unhyphenPromo = candidate.match(/^(PX|P|X)(\d{1,3})([A-Z]*)$/);
      if (unhyphenPromo) {
        const [, pfx, digits, sfx] = unhyphenPromo;
        const numStr = String(Number(digits));
        addWithSideVariants(`${pfx}-${digits}${sfx}`);
        addWithSideVariants(`${pfx}${numStr.padStart(2, '0')}${sfx}`);
        addWithSideVariants(`${pfx}-${numStr.padStart(2, '0')}${sfx}`);
      }
    }
  };

  expandNumber(base);

  // Prefixless & shortened promo numbers scoped strictly within same canonical set
  // (e.g., CP02 inside BS45 -> BS45-CP02; 19-16 inside P19 <-> P19-16; PX-05 inside PX19 <-> PX19-05)
  const normSet = setCodeHint ? normalizeSetCode(setCodeHint) : '';
  if (normSet) {
    if (!base.includes('-') && !base.startsWith(normSet)) {
      expandNumber(`${normSet}-${base}`);
    }
    const pSetMatch = normSet.match(/^P(\d{2,3})$/);
    if (pSetMatch) {
      const yr = pSetMatch[1];
      if (base.startsWith(`${yr}-`)) {
        expandNumber(`P${base}`);
      } else if (base.startsWith(`P${yr}-`)) {
        expandNumber(base.slice(1));
      }
    }
    const pxSetMatch = normSet.match(/^PX(\d{2,3})$/);
    if (pxSetMatch) {
      const yr = pxSetMatch[1];
      if (base.startsWith('PX-')) {
        expandNumber(`PX${yr}-${base.slice(3)}`);
      } else if (base.startsWith(`PX${yr}-`)) {
        expandNumber(`PX-${base.slice(pxSetMatch[0].length + 1)}`);
      }
    }
  }

  return Array.from(keys);
}

/**
 * Re-exported canonical deterministic Firestore-safe document ID sanitizer
 * shared with client cloud sync (`src/utils/catalogDocumentId.ts`).
 */
export { sanitizeCatalogDocumentId };

export function isSyntheticCardNumber(cardNumber?: string): boolean {
  const upper = normalizeCardNumForCompare(cardNumber);
  if (!upper || upper === 'WIKI') return true;
  return (
    /-CAT-[A-Z0-9]+$/i.test(upper) ||
    /-ARCHIVE-/i.test(upper) ||
    /^(?:TOKENS|REVIVAL)-/i.test(upper) ||
    /-WIKI$/i.test(upper)
  );
}

/**
 * Extracts canonical Battle Spirits card numbers from Wiki CardTable image filenames or set fields
 * (e.g. "P23-05.png" -> "P23-05", "SD37-012-OG.jpg" -> "SD37-012", "PX26-06.png" -> "PX26-06", "BS73-T001.png" -> "BS73-T001").
 */
export function extractCardNumberFromImageField(rawImage?: string): string | null {
  const cleaned = cleanWikitextInline(String(rawImage || ''))
    .replace(/^(?:File|Image):/i, '')
    .trim();
  if (!cleaned) return null;

  const withoutExt = cleaned.replace(/\.[a-z0-9]{2,5}$/i, '').trim();
  const hyphenatedMatch = withoutExt.match(
    /^((?:26R[A-Z]{2,4}\d{1,3}|27R[A-Z]{2,4}\d{1,3}|BS\d{1,3}|SD\d{1,3}|CBX?\d{1,3}|BSC\d{1,3}|PB\d{1,3}|PC\d{1,3}|LM\d{1,3}[A-Z]?|EX\d{1,3}|CP\d{1,3}|RPX?\d{2}|PX\d{1,3}|P\d{2,3}|SJ\d{1,3}|KA\d{1,3}|HK[A-Z]{2}\d{1,3}|X|GX|KF)-[A-Z]{0,4}\d{1,4}[A-Z]?(?:\([AB]\))?)(?=(?:-(?:OG|RV|ALT|SEC|SP|REVIVAL|BSC\d+|LM\d+|SD\d+|BS\d+|CP\d+|PX\d+|P\d+)|[_\s]|$))/i
  );
  if (hyphenatedMatch) {
    return hyphenatedMatch[1].toUpperCase();
  }

  const standalonePromoMatch = withoutExt.match(/^((?:PX\d{1,3}|EX\d{1,3})[A-Z]?)(?=[_\s-]|$)/i);
  if (standalonePromoMatch) {
    return standalonePromoMatch[1].toUpperCase();
  }

  return null;
}

export function inferCanonicalSetCodeFromCardNumber(
  cardNumber: string,
  fallbackSetCode: string,
  rawSetField?: string
): string {
  const numUpper = normalizeCardNumForCompare(cardNumber);
  const subPromo = resolvePromoSubSeriesSetCode(numUpper, rawSetField || '', fallbackSetCode);
  if (subPromo && subPromo !== fallbackSetCode && !subPromo.endsWith('-ARCHIVE') && subPromo !== 'PROMO') {
    return normalizeSetCode(subPromo) || subPromo;
  }

  const prefixMatch = numUpper.match(
    /^(26R[A-Z]{2,4}\d{1,3}|27R[A-Z]{2,4}\d{1,3}|BS\d{1,3}|SD\d{1,3}|CBX?\d{1,3}|BSC\d{1,3}|PB\d{1,3}|PC\d{1,3}|LM\d{1,3}[A-Z]?|EX\d{1,3}|CP\d{1,3}|PX\d{1,3}|P\d{2,3}|SJ\d{1,3}|KA\d{1,3}|HK[A-Z]{2}\d{1,3})-/i
  );
  if (prefixMatch) {
    return normalizeSetCode(prefixMatch[1]) || prefixMatch[1].toUpperCase();
  }

  const cleanFieldSet = normalizeSetCode(cleanWikitextInline(rawSetField || ''));
  if (
    cleanFieldSet &&
    CANONICAL_SET_CODE_RE.test(cleanFieldSet) &&
    !cleanFieldSet.endsWith('-ARCHIVE')
  ) {
    return cleanFieldSet;
  }

  return normalizeSetCode(fallbackSetCode) || fallbackSetCode;
}

const CANONICAL_SET_CODE_RE =
  /^(?:26R[A-Z]{2,4}\d{1,3}|27R[A-Z]{2,4}\d{1,3}|BS\d{1,3}|SD\d{1,3}|CBX?\d{1,3}|BSC\d{1,3}|PB\d{1,3}|PC\d{1,3}|LM\d{1,3}[A-Z]?|EX\d{1,3}|CP\d{1,3}|PX\d{0,3}|RPX?\d{2}-STD|P\d{2,3}|SJ\d{1,3}|KA\d{1,3}|X\d{1,3}|KFC|EXPROMO|GX|HK[A-Z]{2}\d{1,3}|TOKENS|REVIVAL|\d{1,4})$/i;

export const PROMO_WIKI_TITLE_TO_CODE: Record<string, string> = {
  'promo cards': 'PROMO-X',
  'promo cards/promo x-rares': 'PROMO-PX',
  'promo cards/regular promos': 'PROMO-REG',
  'promo cards/campaign promos': 'PROMO-CMP',
  'promo cards/limited pack promos': 'PROMO-LIM',
  'promo cards/jump promos': 'PROMO-JMP',
  'promo cards/anime promos': 'PROMO-ANM',
  'standard promo cards/regular promos': 'RP26-STD',
  'standard promo cards/promo x-rares': 'PX26-STD',
};

export const PROMO_SLUG_ALIAS_TO_CODE: Record<string, string> = {
  'PROMO-CARDS': 'PROMO-X',
  'PROMO-CARDS-PROMO-X-RARES': 'PROMO-PX',
  'PROMO-CARDS-REGULAR-PROMOS': 'PROMO-REG',
  'PROMO-CARDS-CAMPAIGN-PROMOS': 'PROMO-CMP',
  'PROMO-CARDS-LIMITED-PACK-PROMOS': 'PROMO-LIM',
  'PROMO-CARDS-JUMP-PROMOS': 'PROMO-JMP',
  'PROMO-CARDS-ANIME-PROMOS': 'PROMO-ANM',
  'STANDARD-PROMO-CARDS-REGULAR-PROMOS': 'RP26-STD',
  'STANDARD-PROMO-CARDS-PROMO-X-RARES': 'PX26-STD',
};

const DISTINCT_PROMO_SUBSET_RE =
  /^(?:P\d{2,3}|PX\d*|RPX?\d+-STD|CP\d{2,3}|LM\d{2,3}[A-Z]?|SJ\d{2,3}|EX\d{2,3}|X\d{2,3}|PROMO-(?:REG|CMP|PX|LIM|JMP|ANM|X)|RP26-STD|PX26-STD)$/i;

/**
 * Resolves a legacy promo hub slug/title (e.g. PROMO-CARDS-REGULAR-PROMOS -> PROMO-REG)
 * without collapsing distinct promo sub-sets (P13..P25, PX13..PX26, CP13.., LM13..) or unrelated sets.
 */
export function resolveLegacyPromoHubAlias(
  rawCode: string,
  wikiTitle?: string,
  scanSection?: string
): string | null {
  const upperCode = String(rawCode || '').trim().toUpperCase();
  if (upperCode && PROMO_SLUG_ALIAS_TO_CODE[upperCode]) {
    const mapped = PROMO_SLUG_ALIAS_TO_CODE[upperCode];
    return mapped !== upperCode ? mapped : null;
  }
  const cleanUpperSlug = upperCode
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (cleanUpperSlug && PROMO_SLUG_ALIAS_TO_CODE[cleanUpperSlug]) {
    const mapped = PROMO_SLUG_ALIAS_TO_CODE[cleanUpperSlug];
    return mapped !== upperCode ? mapped : null;
  }
  if (!scanSection && !DISTINCT_PROMO_SUBSET_RE.test(upperCode)) {
    const wtLower = String(wikiTitle || '').trim().toLowerCase();
    const byTitle = wtLower ? PROMO_WIKI_TITLE_TO_CODE[wtLower] : undefined;
    if (byTitle && byTitle !== upperCode && upperCode.includes('PROMO')) {
      return byTitle;
    }
  }
  return null;
}

/**
 * Normalizes spacing/hyphenation/casing variants of set identifiers (e.g. "BS 23", "bs-23" -> "BS23",
 * "26R SD 01" -> "26RSD01", "PX 25" -> "PX25") without collapsing distinct sets ("BS01" vs "SD01" vs "01").
 */
export function normalizeSetCode(rawCode: string): string {
  const rawLower = String(rawCode || '').trim().toLowerCase();
  if (PROMO_WIKI_TITLE_TO_CODE[rawLower]) {
    return PROMO_WIKI_TITLE_TO_CODE[rawLower];
  }
  const rawSlugUpper = String(rawCode || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (PROMO_SLUG_ALIAS_TO_CODE[rawSlugUpper]) {
    return PROMO_SLUG_ALIAS_TO_CODE[rawSlugUpper];
  }

  const cleaned = String(rawCode || '')
    .trim()
    .replace(/^Category:/i, '')
    .replace(/^Standard Promo Cards\//i, 'STD-PROMO-')
    .replace(/^Promo Cards\//i, 'PROMO-');

  if (!cleaned) return '';

  const compact = cleaned.replace(/[\s_-]+/g, '').toUpperCase();
  if (
    compact &&
    /^(?:26R[A-Z]{2,4}\d{1,3}|27R[A-Z]{2,4}\d{1,3}|BS\d{1,3}|SD\d{1,3}|CBX?\d{1,3}|BSC\d{1,3}|PB\d{1,3}|PC\d{1,3}|LM\d{1,3}[A-Z]?|EX\d{1,3}|CP\d{1,3}|PX\d{1,3}|P\d{2,3}|SJ\d{1,3}|KA\d{1,3}|HK[A-Z]{2}\d{1,3})$/i.test(
      compact
    )
  ) {
    return compact;
  }

  return cleaned.toUpperCase();
}

export function sanitizeSetCode(rawTitle: string): string {
  const rawLower = rawTitle.trim().toLowerCase();
  if (PROMO_WIKI_TITLE_TO_CODE[rawLower]) {
    return PROMO_WIKI_TITLE_TO_CODE[rawLower];
  }
  const rawSlugUpper = rawTitle
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (PROMO_SLUG_ALIAS_TO_CODE[rawSlugUpper]) {
    return PROMO_SLUG_ALIAS_TO_CODE[rawSlugUpper];
  }

  const cleaned = rawTitle
    .trim()
    .replace(/^Category:/i, '')
    .replace(/^Standard Promo Cards\//i, 'STD-PROMO-')
    .replace(/^Promo Cards\//i, 'PROMO-');

  const compactUpper = cleaned.replace(/[\s_-]+/g, '').toUpperCase();
  if (
    /^(?:26R[A-Z]{2,4}\d{1,3}|27R[A-Z]{2,4}\d{1,3}|BS\d{1,3}|SD\d{1,3}|CBX?\d{1,3}|BSC\d{1,3}|PB\d{1,3}|PC\d{1,3}|LM\d{1,3}[A-Z]?|EX\d{1,3}|CP\d{1,3}|PX\d{1,3}|P\d{2,3}|SJ\d{1,3}|KA\d{1,3}|HK[A-Z]{2}\d{1,3})$/i.test(
      compactUpper
    )
  ) {
    return compactUpper;
  }

  const directCode = cleaned.match(CANONICAL_SET_CODE_RE);
  if (directCode) {
    return directCode[0].toUpperCase();
  }

  const embedded = cleaned.match(
    /\b(26R[A-Z]{2,4}\d{1,3}|27R[A-Z]{2,4}\d{1,3}|BS\s*\d{2,3}|SD\s*\d{2,3}|CBX?\s*\d{2,3}|BSC\s*\d{2,3}|PB\s*\d{2,3}|PC\s*\d{2,3}|PX\s*\d{2}|CP\s*\d{2}|SJ\s*\d{2}|LM\s*\d{2}[A-Z]?|HK(?:BP|SP)\d+)\b/i
  );
  if (embedded) {
    return normalizeSetCode(embedded[1]);
  }

  const slug = cleaned
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (PROMO_SLUG_ALIAS_TO_CODE[slug]) {
    return PROMO_SLUG_ALIAS_TO_CODE[slug];
  }
  return slug || `SET-${crypto.createHash('sha1').update(rawTitle).digest('hex').slice(0, 8).toUpperCase()}`;
}

export function isNumberOnlySetIdentifier(setCode: string, name?: string): boolean {
  const code = setCode.trim().toUpperCase();
  if (/^\d+$/.test(code)) return true;
  if (/^(?:BS|SD|CB|BSC|PB|PC|LM|EX)\d+$/i.test(code)) {
    const cleanName = (name || '').trim().toUpperCase();
    return !cleanName || cleanName === code;
  }
  return false;
}

export function classifySetSourceCollection(set: {
  setCode: string;
  category?: SetCategory;
  wikiTitle?: string;
  sources?: string[];
  name?: string;
  sourceCollectionType?: SourceCollectionType;
}): SourceCollectionType {
  if (set.sourceCollectionType) return set.sourceCollectionType;
  const code = (set.setCode || '').trim().toUpperCase();
  const title = (set.wikiTitle || set.name || '').toLowerCase();
  const sources = (set.sources || []).join(' ').toLowerCase();

  if (
    code === 'PX' ||
    /^PX\d+/i.test(code) ||
    /^RPX\d+/i.test(code) ||
    code === 'PROMO-PX' ||
    code === 'PROMO-PX-ARCHIVE' ||
    title.includes('promo x-rare')
  ) {
    return 'px_series';
  }
  if (
    /^CP\d+/i.test(code) ||
    code === 'PROMO-CMP' ||
    code === 'PROMO-CAMPAIGN-ARCHIVE' ||
    title.includes('campaign promo')
  ) {
    return 'campaign';
  }
  if (
    /^LM\d+/i.test(code) ||
    /^SJ\d+/i.test(code) ||
    code === 'PROMO-LIM' ||
    code === 'PROMO-JMP' ||
    title.includes('limited pack') ||
    title.includes('jump') ||
    title.includes('memorial pack') ||
    title.includes('mermorial pack') ||
    sources.includes('limited pack')
  ) {
    return 'event_prize';
  }
  if (
    set.category === 'Collab Booster' ||
    /^CB/i.test(code) ||
    /^26RCB/i.test(code)
  ) {
    return 'collab_promo';
  }
  if (
    set.category === 'Promo' ||
    /^P\d{2}$/i.test(code) ||
    /^RP\d+/i.test(code) ||
    /^PROMO/i.test(code) ||
    /^X\d+/i.test(code) ||
    code === 'KFC' ||
    code === 'EXPROMO' ||
    sources.includes('promo')
  ) {
    return 'promo_list';
  }
  if (
    set.category === 'Starter Deck' ||
    set.category === 'Standard Starter' ||
    /^SD\d+/i.test(code) ||
    /^26RSD/i.test(code)
  ) {
    return 'starter_deck';
  }
  if (
    set.category === 'Booster' ||
    set.category === 'Standard Booster' ||
    /^BS\d+/i.test(code) ||
    /^26RBS/i.test(code)
  ) {
    return 'regular_booster';
  }
  return 'supplementary_other';
}

const SOURCE_COVERAGE_META: Array<{ sourceType: SourceCollectionType; label: string }> = [
  { sourceType: 'regular_booster', label: 'Regular Boosters (BS / 26RBS)' },
  { sourceType: 'starter_deck', label: 'Starter & Mega Decks (SD / 26RSD)' },
  { sourceType: 'px_series', label: 'PX Promo X-Rares (PX / PX13–PX26+)' },
  { sourceType: 'promo_list', label: 'Promo Lists (P-Series / RP / X / EX)' },
  { sourceType: 'campaign', label: 'Campaign Promos (CP / Box-Toppers)' },
  { sourceType: 'event_prize', label: 'Event, Magazine & Limited Packs (LM / SJ)' },
  { sourceType: 'collab_promo', label: 'Collaboration Sets & Promos (CB / CBX)' },
  { sourceType: 'supplementary_other', label: 'Supplementary, PB, PC, Revival & Tokens' },
];

function inferSetCategoryAndFormats(
  sectionHeading: string,
  setCode: string,
  wikiTitle: string
): {
  category: SetCategory;
  formats: GameFormat[];
  productType: ProductSet['productType'];
  blockLabel: string;
} {
  const h = sectionHeading.toLowerCase();
  const upper = setCode.toUpperCase();
  const lowerTitle = wikiTitle.toLowerCase();

  const isStandard =
    h.includes('standard') ||
    /^26R/i.test(upper) ||
    upper === 'RP26-STD' ||
    upper === 'PX26-STD' ||
    lowerTitle.includes('standard promo');
  const formats: GameFormat[] = isStandard ? ['Standard', 'Eternal'] : ['Eternal'];

  if (h.includes('starter') || h.includes('mega') || h.includes('trial') || /^SD\d/i.test(upper) || /^26RSD/i.test(upper)) {
    return {
      category: isStandard ? 'Standard Starter' : 'Starter Deck',
      formats,
      productType: lowerTitle.includes('mega') ? 'Mega Deck' : 'Starter Deck',
      blockLabel: isStandard ? 'Standard Format Starter' : 'Eternal Starter / Mega Deck',
    };
  }
  if (h.includes('collab') || /^CB/i.test(upper) || /^26RCB/i.test(upper)) {
    return {
      category: 'Collab Booster',
      formats,
      productType: 'Collab Booster',
      blockLabel: isStandard ? 'Standard Collab' : 'Collab Booster',
    };
  }
  if (h.includes('promo') || lowerTitle.includes('promo')) {
    return {
      category: 'Promo',
      formats,
      productType: 'Promo Set',
      blockLabel: isStandard ? 'Standard Promo' : 'Eternal Promo',
    };
  }
  if (h.includes('premium') || /^PB\d/i.test(upper)) {
    return {
      category: 'Premium Bandai',
      formats,
      productType: 'Premium Bandai',
      blockLabel: 'Premium / Box Set',
    };
  }
  if (/^PC\d/i.test(upper)) {
    return {
      category: 'Premium Card Set',
      formats,
      productType: 'Premium Card Set',
      blockLabel: 'Premium Card Set',
    };
  }
  if (h.includes('supplementary') || h.includes('diva') || /^BSC\d/i.test(upper) || /^26RDB/i.test(upper)) {
    return {
      category: 'Supplementary',
      formats,
      productType: 'Supplementary Set',
      blockLabel: isStandard ? 'Standard Supplementary' : 'Supplementary Set',
    };
  }
  if (h.includes('candy') || h.includes('wafer')) {
    return {
      category: 'Promo',
      formats,
      productType: 'Promo Set',
      blockLabel: 'Candy Toy / Wafer Set',
    };
  }
  return {
    category: isStandard ? 'Standard Booster' : 'Booster',
    formats,
    productType: 'Booster Set',
    blockLabel: isStandard ? 'Standard Format (Block A+)' : 'Eternal Booster',
  };
}

const createDefaultDiscoveryCheckpoint = (): GlobalDiscoveryCheckpointState => ({
  nextSourceIndex: 0,
  activeSourceKey: null,
  continueParams: {},
  pendingTitlesQueue: [],
  seenTitlesCount: 0,
  completedSources: [],
  totalGlobalTitlesFound: 0,
  processedGlobalTitles: 0,
  completed: false,
  lastGlobalDiscoveryAt: null,
});

export function loadCatalogScanStateWithRecovery(
  stateFilePath?: string
): { state: CatalogScanState; recovery: StorageRecoveryReport } {
  return loadCatalogScanStateFromStorage(resolveStateFilePath(stateFilePath));
}

export function loadCatalogScanState(stateFilePath?: string): CatalogScanState {
  return loadCatalogScanStateFromStorage(resolveStateFilePath(stateFilePath)).state;
}

let inMemoryState: CatalogScanState | null = null;
let inMemoryStatePath: string | null = null;

export function saveCatalogScanState(
  state: CatalogScanState,
  stateFilePath?: string,
  options?: { forceCompact?: boolean; createSnapshot?: boolean }
): void {
  const resolved = path.resolve(resolveStateFilePath(stateFilePath));
  if (inMemoryStatePath === resolved) {
    inMemoryState = state;
  }
  saveCatalogScanStateToStorage(state, resolved, options);
}

export function getActiveCatalogState(stateFilePath?: string): CatalogScanState {
  const resolved = path.resolve(resolveStateFilePath(stateFilePath));
  if (!inMemoryState || inMemoryStatePath !== resolved) {
    inMemoryState = loadCatalogScanState(resolved);
    inMemoryStatePath = resolved;
    // Register any previously imported/discovered sets in active wikiService directory
    for (const s of Object.values(inMemoryState.sets)) {
      if (s.inBsDatabase || s.discoveredCount > 0) {
        upsertStoredSetMetadata(s);
      }
    }
  }
  return inMemoryState;
}

export function resetCachedStateForTests(stateFilePath?: string): void {
  resetStorageTrackerForPath(stateFilePath ? path.resolve(stateFilePath) : undefined);
  inMemoryState = null;
  inMemoryStatePath = null;
  scanMutex = false;
}

function getBaselineBsDatabaseCards(deps?: CatalogDependencies): BattleSpiritsCard[] {
  if (deps?.existingCardsProvider) {
    return deps.existingCardsProvider();
  }
  const map = new Map<string, BattleSpiritsCard>();
  try {
    const cardsJsonPath = path.resolve(process.cwd(), 'public', 'cards.json');
    if (fs.existsSync(cardsJsonPath)) {
      const parsed = JSON.parse(fs.readFileSync(cardsJsonPath, 'utf8')) as {
        cards?: BattleSpiritsCard[];
      };
      if (Array.isArray(parsed.cards)) {
        for (const c of parsed.cards) {
          if (c && c.id) map.set(c.id, c);
        }
      }
    }
  } catch {
    // ignore read error; runtime imported cards still apply
  }
  const state = getActiveCatalogState(deps?.stateFilePath);
  for (const c of Object.values(state.importedCards)) {
    if (!c || !c.id) continue;
    const existing = map.get(c.id);
    if (!existing) {
      map.set(c.id, c);
    } else if (c.lastRepairedAt && (!existing.lastRepairedAt || c.lastRepairedAt > existing.lastRepairedAt)) {
      map.set(c.id, c);
    }
  }
  return Array.from(map.values());
}

/**
 * Fully paginates a MediaWiki query list (categorymembers, allpages) without arbitrary limits.
 */
async function fetchPaginatedCategoryMembers(
  cmtitle: string,
  fetchFn: (params: Record<string, string>) => Promise<Record<string, unknown>>,
  cmnamespace = '0'
): Promise<string[]> {
  const titles: string[] = [];
  let cmcontinue = '';
  const visitedCursors = new Set<string>();

  do {
    if (cmcontinue) {
      if (visitedCursors.has(cmcontinue)) break;
      visitedCursors.add(cmcontinue);
    }
    const params: Record<string, string> = {
      action: 'query',
      list: 'categorymembers',
      cmtitle,
      cmlimit: '500',
      cmnamespace,
    };
    if (cmcontinue) params.cmcontinue = cmcontinue;

    const res = (await fetchFn(params)) as {
      continue?: { cmcontinue?: string };
      query?: { categorymembers?: { title?: string }[] };
    };
    for (const item of res.query?.categorymembers || []) {
      const t = (item.title || '').trim();
      if (t && !CARD_SETS_IGNORE_TITLES.has(t)) {
        titles.push(t);
      }
    }
    cmcontinue = res.continue?.cmcontinue || '';
  } while (cmcontinue);

  return titles;
}

async function fetchPaginatedCategoryMembersWithSubcats(
  rootCategory: string,
  fetchFn: (params: Record<string, string>) => Promise<Record<string, unknown>>,
  maxDepth = 1
): Promise<string[]> {
  const collectedTitles = new Set<string>();
  const visitedCategories = new Set<string>();
  const queue: Array<{ cat: string; depth: number }> = [{ cat: rootCategory, depth: 0 }];

  while (queue.length > 0) {
    const { cat, depth } = queue.shift()!;
    const normCat = cat.trim();
    if (!normCat || visitedCategories.has(normCat.toLowerCase())) continue;
    visitedCategories.add(normCat.toLowerCase());

    const pages = await fetchPaginatedCategoryMembers(normCat, fetchFn, '0');
    for (const t of pages) {
      collectedTitles.add(t);
    }

    if (depth < maxDepth) {
      try {
        const subcats = await fetchPaginatedCategoryMembers(normCat, fetchFn, '14');
        for (const sub of subcats) {
          if (sub.startsWith('Category:') && !visitedCategories.has(sub.toLowerCase())) {
            queue.push({ cat: sub, depth: depth + 1 });
          }
        }
      } catch {
        // tolerate missing/disabled subcat query cleanly
      }
    }
  }

  return Array.from(collectedTitles);
}

async function fetchPaginatedAllPagesPrefix(
  apprefix: string,
  fetchFn: (params: Record<string, string>) => Promise<Record<string, unknown>>
): Promise<string[]> {
  const titles: string[] = [];
  let apcontinue = '';
  const visited = new Set<string>();

  do {
    if (apcontinue) {
      if (visited.has(apcontinue)) break;
      visited.add(apcontinue);
    }
    const params: Record<string, string> = {
      action: 'query',
      list: 'allpages',
      apprefix,
      aplimit: '500',
      apnamespace: '0',
    };
    if (apcontinue) params.apcontinue = apcontinue;

    const res = (await fetchFn(params)) as {
      continue?: { apcontinue?: string };
      query?: { allpages?: { title?: string }[] };
    };
    for (const item of res.query?.allpages || []) {
      const t = (item.title || '').trim();
      if (t && !CARD_SETS_IGNORE_TITLES.has(t)) {
        titles.push(t);
      }
    }
    apcontinue = res.continue?.apcontinue || '';
  } while (apcontinue);

  return titles;
}

export function parseCardSetsIndexWikitext(
  wikitext: string
): Array<{
  setCode: string;
  wikiTitle: string;
  subtitleName?: string;
  sectionHeading: string;
  source: string;
}> {
  const results: Array<{
    setCode: string;
    wikiTitle: string;
    subtitleName?: string;
    sectionHeading: string;
    source: string;
  }> = [];
  const seen = new Set<string>();

  const lines = wikitext.split('\n');
  let currentHeading = 'Booster Sets';

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const hdr = line.match(/^={2,4}\s*([^=]+?)\s*={2,4}$/);
    if (hdr) {
      currentHeading = hdr[1].trim();
      continue;
    }

    // Match table caption cells like `! align="center" |'''[[26RBS01]]'''<Br>The Genesis Pulse`
    if (line.startsWith('!') || line.startsWith('|')) {
      const cells = line.split(/!!|\|\||!/).map((c) => c.trim()).filter(Boolean);
      for (const cell of cells) {
        const linkM = cell.match(/\[\[([^\]|#]+)(?:\|([^\]]+))?\]\]/);
        if (!linkM) continue;
        const target = linkM[1].trim();
        if (
          !target ||
          /^(?:File|Image|Category|Template|Special):/i.test(target) ||
          /^BSS\d+/i.test(target) ||
          CARD_SETS_IGNORE_TITLES.has(target)
        ) {
          continue;
        }
        // Extract explicit subtitle if listed cleanly after <br> without inventing names
        let subtitle: string | undefined;
        const brParts = cell.split(/<br\s*\/?>/i);
        if (brParts.length > 1) {
          const cleanedSub = cleanWikitextInline(brParts.slice(1).join(' — ')).trim();
          if (cleanedSub && cleanedSub.length >= 2 && cleanedSub.toUpperCase() !== target.toUpperCase()) {
            subtitle = cleanedSub;
          }
        }
        const setCode = sanitizeSetCode(target);
        if (!setCode || setCode === 'BSS01' || seen.has(target.toLowerCase())) continue;
        seen.add(target.toLowerCase());
        results.push({
          setCode,
          wikiTitle: target,
          subtitleName: subtitle,
          sectionHeading: currentHeading,
          source: 'wiki:Card Sets',
        });
      }
      continue;
    }

    // Bullet lists at bottom of Card Sets (`* [[HKBP1]] - Best Pack 1`, `* [[Call of the Core]]`)
    if (line.startsWith('*')) {
      const linkM = line.match(/\[\[([^\]|#]+)(?:\|([^\]]+))?\]\]/);
      if (!linkM) continue;
      const target = linkM[1].trim();
      if (
        !target ||
        /^(?:File|Image|Category|Template|Special):/i.test(target) ||
        /^BSS\d+/i.test(target) ||
        CARD_SETS_IGNORE_TITLES.has(target)
      ) {
        continue;
      }
      const afterLink = line.slice((linkM.index || 0) + linkM[0].length);
      const trailMatch = afterLink.match(/^\s*[-–:]\s*(.+)$/);
      const subtitle = trailMatch ? cleanWikitextInline(trailMatch[1]).trim() : undefined;
      const setCode = sanitizeSetCode(target);
      if (!setCode || setCode === 'BSS01' || seen.has(target.toLowerCase())) continue;
      seen.add(target.toLowerCase());
      results.push({
        setCode,
        wikiTitle: target,
        subtitleName: subtitle || undefined,
        sectionHeading: currentHeading,
        source: 'wiki:Card Sets',
      });
    }
  }

  return results;
}

/**
 * Discovers ALL Battle Spirits Wiki sets across index pages, paginated categories,
 * promo subpages, and existing BsDatabase sets (preserving number-only sets).
 */
export async function discoverAllWikiSets(
  deps?: CatalogDependencies
): Promise<{
  totalDiscovered: number;
  newlyDiscoveredCount: number;
  numberOnlyCount: number;
  sets: DiscoveredSetRecord[];
  errors: CatalogScanErrorLog[];
}> {
  if (setDiscoveryMutex) {
    throw new Error('Wiki set discovery is already running. Wait for the current run to finish.');
  }
  setDiscoveryMutex = true;
  try {
  const fetchFn = deps?.fetchWikiJsonFn || fetchWikiJson;
  const state = getActiveCatalogState(deps?.stateFilePath);
  const existingDirectory = getSyncedWikiDirectory().sets;
  const existingDirByCode = new Map(
    existingDirectory.map((s) => [s.setCode.toUpperCase(), s])
  );
  const baselineCards = getBaselineBsDatabaseCards(deps);
  const baselineSetCodes = new Set(
    baselineCards.map((c) => (c.setCode || '').trim().toUpperCase()).filter(Boolean)
  );

  consolidateDuplicatePromoHubs(state);

  const errors: CatalogScanErrorLog[] = [];
  const discoveredByCode = new Map<string, DiscoveredSetRecord>();

  const registerDiscovered = (
    input: Partial<ProductSet> & {
      setCode: string;
      wikiTitle: string;
      sourceCollectionType?: SourceCollectionType;
      scanSection?: string;
      cardNumberPrefix?: string;
      categorySweepTitles?: string[];
    },
    sourceLabel: string,
    inBsDatabaseHint: boolean
  ) => {
    const rawCode = input.setCode.trim().toUpperCase();
    const aliasCanonical = resolveLegacyPromoHubAlias(rawCode, input.wikiTitle, input.scanSection);
    const code = aliasCanonical || rawCode;
    if (!code || code === 'BSS01') return;
    const aliasToRecord = aliasCanonical && aliasCanonical !== rawCode ? rawCode : null;

    const existing = state.sets[code] || discoveredByCode.get(code);
    const dirMatch = existingDirByCode.get(code);
    const fallbackDisplayName =
      (input.name && input.name.trim()) ||
      (dirMatch?.name && dirMatch.name.trim()) ||
      code;
    const isNumOnly = isNumberOnlySetIdentifier(code, fallbackDisplayName);
    const inDex = Boolean(inBsDatabaseHint || dirMatch || baselineSetCodes.has(code));
    const resolvedCategory = input.category || dirMatch?.category || 'Booster';
    const resolvedCollectionType = classifySetSourceCollection({
      setCode: code,
      category: resolvedCategory,
      wikiTitle: input.wikiTitle || dirMatch?.wikiTitle || code,
      sources: [sourceLabel],
      name: fallbackDisplayName,
      sourceCollectionType: input.sourceCollectionType || existing?.sourceCollectionType,
    });

    if (!existing) {
      const rec: DiscoveredSetRecord = {
        setCode: code,
        wikiTitle: input.wikiTitle || dirMatch?.wikiTitle || code,
        category: resolvedCategory,
        name: fallbackDisplayName,
        jpName: input.jpName || dirMatch?.jpName || '',
        productType: input.productType || dirMatch?.productType || 'Booster Set',
        releaseDate: input.releaseDate || dirMatch?.releaseDate || 'Wiki Listing',
        formats:
          input.formats && input.formats.length > 0
            ? input.formats
            : dirMatch?.formats || ['Eternal'],
        blockLabel: input.blockLabel || dirMatch?.blockLabel || 'Wiki Set',
        tagline:
          input.tagline ||
          dirMatch?.tagline ||
          `${fallbackDisplayName}${fallbackDisplayName !== code ? ` (${code})` : ''} — Discovered from Battle Spirits Wiki.`,
        featuredCardId:
          input.featuredCardId || dirMatch?.featuredCardId || `${code.toLowerCase()}-001`,
        colors: input.colors || dirMatch?.colors || ALL_COLORS,
        totalCardsInSet: dirMatch?.totalCardsInSet || 0,
        wikiUrl:
          input.wikiUrl ||
          dirMatch?.wikiUrl ||
          `${WIKI_BASE}${encodeURIComponent((input.wikiTitle || code).replace(/ /g, '_'))}`,
        sources: [sourceLabel],
        sourceCollectionType: resolvedCollectionType,
        ...(input.scanSection ? { scanSection: input.scanSection } : {}),
        ...(input.cardNumberPrefix ? { cardNumberPrefix: input.cardNumberPrefix } : {}),
        ...(input.categorySweepTitles?.length ? { categorySweepTitles: input.categorySweepTitles } : {}),
        ...(aliasToRecord ? { aliases: [aliasToRecord] } : {}),
        isNumberOnly: isNumOnly,
        inBsDatabase: inDex,
        scanStatus: 'pending',
        lastScanAt: null,
        lastError: null,
        discoveredCount: 0,
        existingCount: 0,
        missingCount: 0,
        updatedCount: 0,
        uncertainCount: 0,
        duplicateCount: 0,
        incompleteCount: 0,
        missingArtworkCount: 0,
      };
      discoveredByCode.set(code, rec);
    } else {
      const mergedSources = Array.from(new Set([...(existing.sources || []), sourceLabel]));
      const mergedAliases = aliasToRecord
        ? Array.from(new Set([...(existing.aliases || []), aliasToRecord]))
        : existing.aliases;
      const hasDescriptiveExisting =
        existing.name &&
        existing.name.toUpperCase() !== code &&
        !/^(?:Booster Set |Starter \/ Mega Deck )/i.test(existing.name);
      const chosenName = hasDescriptiveExisting
        ? existing.name
        : input.name && input.name.toUpperCase() !== code
        ? input.name
        : existing.name || code;

      const resolvedWikiTitle =
        input.scanSection && input.wikiTitle
          ? input.wikiTitle
          : !existing.wikiTitle || existing.wikiTitle.toUpperCase() === code
          ? input.wikiTitle || existing.wikiTitle || code
          : existing.wikiTitle;

      const updated: DiscoveredSetRecord = {
        ...existing,
        wikiTitle: resolvedWikiTitle,
        wikiUrl:
          input.scanSection && input.wikiTitle
            ? `${WIKI_BASE}${encodeURIComponent(input.wikiTitle.replace(/ /g, '_'))}`
            : existing.wikiUrl,
        name: chosenName,
        sourceCollectionType:
          input.sourceCollectionType ||
          existing.sourceCollectionType ||
          resolvedCollectionType,
        scanSection: input.scanSection || existing.scanSection,
        cardNumberPrefix: input.cardNumberPrefix || existing.cardNumberPrefix,
        categorySweepTitles:
          input.categorySweepTitles?.length
            ? Array.from(new Set([...(existing.categorySweepTitles || []), ...input.categorySweepTitles]))
            : existing.categorySweepTitles,
        ...(mergedAliases?.length ? { aliases: mergedAliases } : {}),
        isNumberOnly: isNumberOnlySetIdentifier(code, chosenName),
        inBsDatabase: existing.inBsDatabase || inDex,
        sources: mergedSources,
      };
      discoveredByCode.set(code, updated);
    }
  };

  // Seed existing BsDatabase directory sets (so pre-existing + number-only sets stay represented)
  for (const s of existingDirectory) {
    registerDiscovered(
      { ...s, wikiTitle: s.wikiTitle || s.setCode },
      'bsdatabase:directory',
      true
    );
  }
  for (const code of baselineSetCodes) {
    if (!discoveredByCode.has(code)) {
      registerDiscovered({ setCode: code, wikiTitle: code, name: code }, 'bsdatabase:cards', true);
    }
  }

  // Source 1: Wiki "Card Sets" master index page
  try {
    const csRes = (await fetchFn({
      action: 'query',
      titles: 'Card Sets',
      prop: 'revisions',
      rvprop: 'content',
      rvslots: 'main',
      redirects: '1',
    })) as {
      query?: {
        pages?: Record<string, { revisions?: { slots?: { main?: { '*'?: string } } }[] }>;
      };
    };
    const csPage = Object.values(csRes.query?.pages || {})[0];
    const csWt = csPage?.revisions?.[0]?.slots?.main?.['*'] || '';
    if (csWt) {
      const parsedLinks = parseCardSetsIndexWikitext(csWt);
      for (const item of parsedLinks) {
        const meta = inferSetCategoryAndFormats(
          item.sectionHeading,
          item.setCode,
          item.wikiTitle
        );
        registerDiscovered(
          {
            setCode: item.setCode,
            wikiTitle: item.wikiTitle,
            name: item.subtitleName || item.wikiTitle,
            category: meta.category,
            formats: meta.formats,
            productType: meta.productType,
            blockLabel: meta.blockLabel,
          },
          item.source,
          false
        );
      }
    }
  } catch (err) {
    errors.push({
      setCode: 'DISCOVERY',
      page: 'Card Sets',
      message: err instanceof Error ? err.message : 'Failed to fetch Card Sets index',
      timestamp: new Date().toISOString(),
    });
  }

  // Source 2: Paginated Wiki Set Categories (including Category:Cards by set & subcategory traversal)
  const categoryQueries: Array<{ title: string; sectionHint: string; traverseSubcats?: boolean }> = [
    { title: 'Category:Cards by set', sectionHint: 'Booster Sets', traverseSubcats: true },
    { title: 'Category:Booster Sets', sectionHint: 'Booster Sets', traverseSubcats: true },
    { title: 'Category:Starter Decks', sectionHint: 'Starter Decks', traverseSubcats: true },
    { title: 'Category:Structure Decks', sectionHint: 'Starter Decks' },
    { title: 'Category:Supplementary Sets', sectionHint: 'Supplementary Sets', traverseSubcats: true },
    { title: 'Category:Collab Boosters', sectionHint: 'Collaboration Booster Sets', traverseSubcats: true },
    { title: 'Category:English Sets', sectionHint: 'English Booster Packs' },
    { title: 'Category:Hong Kong Sets', sectionHint: 'Hong Kong Booster Packs' },
    { title: 'Category:Japanese Sets', sectionHint: 'Booster Sets' },
    { title: 'Category:Sets', sectionHint: 'Booster Sets' },
    { title: 'Category:Card Sets', sectionHint: 'Booster Sets' },
    { title: 'Category:Limited Pack', sectionHint: 'Limited Pack Promo Sets', traverseSubcats: true },
  ];

  for (const cat of categoryQueries) {
    try {
      const members = cat.traverseSubcats
        ? await fetchPaginatedCategoryMembersWithSubcats(cat.title, fetchFn, 1)
        : await fetchPaginatedCategoryMembers(cat.title, fetchFn, '0');
      for (const title of members) {
        if (CARD_SETS_IGNORE_TITLES.has(title) || /^BSS\d+/i.test(title)) continue;
        const code = sanitizeSetCode(title);
        const meta = inferSetCategoryAndFormats(cat.sectionHint, code, title);
        registerDiscovered(
          {
            setCode: code,
            wikiTitle: title,
            name: title,
            category: meta.category,
            formats: meta.formats,
            productType: meta.productType,
            blockLabel: meta.blockLabel,
            ...(cat.title === 'Category:Limited Pack' ? { sourceCollectionType: 'event_prize' as const } : {}),
          },
          `wiki:${cat.title}`,
          false
        );
      }
    } catch (err) {
      errors.push({
        setCode: 'DISCOVERY',
        page: cat.title,
        message: err instanceof Error ? err.message : `Failed to crawl ${cat.title}`,
        timestamp: new Date().toISOString(),
      });
    }
  }

  // Source 3: Paginated Promo & Limited Pack subpages / prefixes
  for (const prefix of ['Promo Cards', 'Standard Promo Cards', 'Limited Pack']) {
    try {
      const promoPages = await fetchPaginatedAllPagesPrefix(prefix, fetchFn);
      for (const title of promoPages) {
        const code = sanitizeSetCode(title);
        const isStd = title.toLowerCase().includes('standard');
        const isLimited = prefix === 'Limited Pack';
        registerDiscovered(
          {
            setCode: code,
            wikiTitle: title,
            name: title,
            category: isLimited ? 'Promo' : 'Promo',
            formats: isStd ? ['Standard', 'Eternal'] : ['Eternal'],
            productType: 'Promo Set',
            blockLabel: isStd ? 'Standard Promo' : isLimited ? 'Limited Pack' : 'Eternal Promo',
            sourceCollectionType: isLimited ? 'event_prize' : undefined,
          },
          `wiki:allpages:${prefix}`,
          false
        );
      }
    } catch (err) {
      errors.push({
        setCode: 'DISCOVERY',
        page: `allpages:${prefix}`,
        message: err instanceof Error ? err.message : `Failed to crawl promo pages (${prefix})`,
        timestamp: new Date().toISOString(),
      });
    }
  }

  // Source 4: Deep-crawl Promo, PX, Campaign, Jump & Limited Pack hub pages to discover PX/PX13..PX26+, P14..P25+, CP13+, SJ/LM sub-sets
  const promoHubTitles = [
    'Promo Cards/Promo X-Rares',
    'Standard Promo Cards/Promo X-Rares',
    'Promo Cards/Regular Promos',
    'Standard Promo Cards/Regular Promos',
    'Promo Cards/Campaign Promos',
    'Promo Cards/Limited Pack Promos',
    'Promo Cards/Jump Promos',
    'Promo Cards/Anime Promos',
    'Promo Cards',
  ];
  for (const hubTitle of promoHubTitles) {
    try {
      const hubRes = (await fetchFn({
        action: 'query',
        titles: hubTitle,
        prop: 'revisions',
        rvprop: 'content',
        rvslots: 'main',
        redirects: '1',
      })) as {
        query?: {
          pages?: Record<string, { revisions?: { slots?: { main?: { '*'?: string } } }[] }>;
        };
      };
      const hubWt = Object.values(hubRes.query?.pages || {})[0]?.revisions?.[0]?.slots?.main?.['*'] || '';
      if (!hubWt) continue;

      const extracted = extractPromoSectionsAndLinkedSets(hubWt, hubTitle);
      for (const item of extracted) {
        registerDiscovered(
          {
            setCode: item.setCode,
            wikiTitle: item.wikiTitle,
            name: item.name,
            category: 'Promo',
            formats: item.formats,
            productType: 'Promo Set',
            blockLabel: item.formats.includes('Standard') ? 'Standard Promo' : 'Eternal Promo',
            sourceCollectionType: item.sourceKind,
            scanSection: item.scanSection,
            cardNumberPrefix: item.cardNumberPrefix,
          },
          `wiki:hub:${hubTitle}`,
          false
        );
      }
    } catch (err) {
      errors.push({
        setCode: 'DISCOVERY',
        page: hubTitle,
        message: err instanceof Error ? err.message : `Failed to crawl promo hub ${hubTitle}`,
        timestamp: new Date().toISOString(),
      });
    }
  }

  // Source 5: Card-level Promo / Campaign / Magazine Category Archives (captures category-only promos omitted from tables)
  const promoCategorySweeps: Array<{
    setCode: string;
    name: string;
    categories: string[];
    sourceCollectionType: SourceCollectionType;
  }> = [
    {
      setCode: 'PROMO-PX-ARCHIVE',
      name: 'Category Archive: Promo X-Rare & PX Cards',
      categories: ['Category:Promo X-Rare', 'Category:PX'],
      sourceCollectionType: 'px_series',
    },
    {
      setCode: 'PROMO-CAT-ARCHIVE',
      name: 'Category Archive: Promo, Magazine & Special Cards',
      categories: ['Category:Promo', 'Category:Magazine', 'Category:Special Rarity'],
      sourceCollectionType: 'promo_list',
    },
    {
      setCode: 'PROMO-CAMPAIGN-ARCHIVE',
      name: 'Category Archive: Campaign Promo Cards',
      categories: ['Category:Campaign Promo'],
      sourceCollectionType: 'campaign',
    },
  ];

  for (const sweep of promoCategorySweeps) {
    try {
      const collected = new Set<string>();
      for (const catTitle of sweep.categories) {
        const members = await fetchPaginatedCategoryMembers(catTitle, fetchFn, '0');
        for (const t of members) {
          if (t && !CARD_SETS_IGNORE_TITLES.has(t) && !t.includes('/')) {
            collected.add(t);
          }
        }
      }
      if (collected.size > 0) {
        registerDiscovered(
          {
            setCode: sweep.setCode,
            wikiTitle: sweep.categories[0],
            name: sweep.name,
            category: 'Promo',
            formats: ['Eternal'],
            productType: 'Promo Set',
            blockLabel: 'Category Card Sweep',
            sourceCollectionType: sweep.sourceCollectionType,
            categorySweepTitles: Array.from(collected),
            totalCardsInSet: collected.size,
          },
          `wiki:${sweep.categories.join('+')}`,
          false
        );
      }
    } catch (err) {
      errors.push({
        setCode: sweep.setCode,
        page: sweep.categories[0],
        message: err instanceof Error ? err.message : `Failed to query promo category sweep ${sweep.setCode}`,
        timestamp: new Date().toISOString(),
      });
    }
  }

  let newlyDiscoveredCount = 0;
  for (const [code, rec] of discoveredByCode.entries()) {
    if (!state.sets[code]) {
      newlyDiscoveredCount++;
    }
    state.sets[code] = rec;
    upsertStoredSetMetadata(rec);
  }
  state.errorLogs = [...state.errorLogs, ...errors].slice(-200);
  saveCatalogScanState(state, deps?.stateFilePath);

  const allSets = Object.values(state.sets);
  return {
    totalDiscovered: allSets.length,
    newlyDiscoveredCount,
    numberOnlyCount: allSets.filter((s) => s.isNumberOnly).length,
    sets: allSets,
    errors,
  };
  } finally {
    setDiscoveryMutex = false;
  }
}

/**
 * Fallback parser for unusual Wiki set page structures:
 * bulleted lists, 2-column tables, or gallery captions.
 */
export function parseUnusualSetListings(
  wikitext: string,
  setMeta: ProductSet,
  options?: { strictNumberOnly?: boolean }
): Array<{ card: BattleSpiritsCard; parseWarning?: string }> {
  const results: Array<{ card: BattleSpiritsCard; parseWarning?: string }> = [];
  const seen = new Set<string>();
  const strictNumberOnly = Boolean(options?.strictNumberOnly);

  const addEntry = (rawNum: string, rawTitle: string, displayNameRaw?: string, warning?: string) => {
    const wikiTitle = rawTitle.trim();
    if (!wikiTitle || /^(?:File|Image|Category|Template|Special):/i.test(wikiTitle)) return;
    const cleanNum = rawNum.trim().replace(/[\u2010-\u2015]/g, '-').replace(/\s+/g, '') || `${setMeta.setCode}-WIKI`;
    const isRevival =
      /\(revival\)/i.test(displayNameRaw || '') ||
      /\(revival\)/i.test(wikiTitle) ||
      /(?:^|-)RV[A-Z0-9]*\d/i.test(cleanNum);
    const key = `${setMeta.setCode}|${cleanNum.toUpperCase()}|${wikiTitle.toLowerCase()}|${isRevival ? 'rv' : 'orig'}`;
    if (seen.has(key)) return;
    seen.add(key);

    const displayName = (displayNameRaw || wikiTitle).trim();
    const id = `${setMeta.setCode.toLowerCase()}-${cleanNum
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')}-${wikiTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .slice(0, 24)}${isRevival ? '-rv' : ''}`;

    results.push({
      parseWarning: warning,
      card: {
        id,
        cardNumber: cleanNum,
        name: displayName,
        jpName: '',
        color: setMeta.colors?.[0] || 'Red',
        type: 'Spirit',
        rarity: setMeta.category === 'Promo' ? 'P' : 'C',
        setCode: setMeta.setCode,
        setName: setMeta.name || setMeta.setCode,
        formats: setMeta.formats?.length ? setMeta.formats : ['Eternal'],
        blockIcon: setMeta.blockLabel || 'Wiki',
        restriction: resolveCardRestriction(cleanNum, displayName, isRevival),
        isRevival,
        cost: 0,
        reduction: {},
        symbols: {},
        families: [],
        effects: [],
        keywords: [],
        flavorText: '',
        illustrator: '',
        artworkImage: '',
        artVariant: defaultVariant('Spirit', setMeta.colors?.[0] || 'Red'),
        wikiTitle,
        wikiUrl: `${WIKI_BASE}${encodeURIComponent(wikiTitle.replace(/ /g, '_'))}`,
        isWikiLoaded: false,
        rulings: [],
      },
    });
  };

  const ACCESSORY_PROSE_RE =
    /\b\d+\s*[-\s]?(?:card\s+sleeves?|sleeves?|cards?|card\s+deck|packs?|boxes?|dice|playmats?|deck\s*box(?:es)?|storage\s*box(?:es)?|life\s*counters?|cores?|tokens?|counters?|sheets?|pages?|rulebooks?)\b/i;

  for (const rawLine of wikitext.split('\n')) {
    const line = rawLine.trim();
    // Bullet / numbered list patterns: `* BS01-001 [[Card]]`, `* BS73-TCP01(A) [[Card]]`, `* [[Card]] (P20-01)`
    if (/^[*#]/.test(line) && line.includes('[[')) {
      const linkM = line.match(/\[\[([^\]|#]+)(?:\|([^\]]+))?\]\]/);
      if (!linkM) continue;
      const before = cleanWikitextInline(line.slice(1, linkM.index)).trim();
      const after = cleanWikitextInline(line.slice((linkM.index || 0) + linkM[0].length)).trim();
      const explicitCodeMatch =
        before.match(/\b([A-Z0-9]{1,10}\s*-[A-Z0-9]{1,10}(?:\([AB]\))?)\b/i) ||
        after.match(/\b([A-Z0-9]{1,10}\s*-[A-Z0-9]{1,10}(?:\([AB]\))?)\b/i);
      if (!explicitCodeMatch && ACCESSORY_PROSE_RE.test(`${before} ${after}`)) {
        continue;
      }
      const numMatch =
        explicitCodeMatch ||
        before.match(/^\s*#?(\d{1,3})\s*(?:[-–:.|]|$)/i);
      if (strictNumberOnly && !numMatch) continue;
      const cardNumber = numMatch
        ? numMatch[1].includes('-')
          ? numMatch[1].replace(/\s+/g, '').toUpperCase()
          : `${setMeta.setCode}-${numMatch[1]}`
        : `${setMeta.setCode}-${String(results.length + 1).padStart(3, '0')}`;
      addEntry(cardNumber, linkM[1], linkM[2] || linkM[1], 'Parsed from bullet/list structure');
      continue;
    }

    // Template rows such as `{{SetRow|BS01-001|Drake Knight|Spirit|Red|C}}`
    const tmplRow = line.match(/^\{\{\s*(?:SetRow|CardRow)\s*\|([^}]+)\}\}/i);
    if (tmplRow) {
      const parts = tmplRow[1].split('|').map((p) => cleanWikitextInline(p).trim());
      if (parts[0] && parts[1]) {
        addEntry(parts[0], parts[1], parts[1], 'Parsed from SetRow/CardRow template');
      }
      continue;
    }

    // Gallery entries inside <gallery>: `BS01-001.jpg|[[Card Name]]` or `26RSD01-X01.png|[[Card]]`
    if (/^[A-Z0-9_() -]+\.(?:png|jpe?g|webp|gif)\|/i.test(line) && line.includes('[[')) {
      const linkM = line.match(/\[\[([^\]|#]+)(?:\|([^\]]+))?\]\]/);
      const numM = line.match(/^([A-Z0-9]+-[A-Z0-9]+(?:\([AB]\))?)/i);
      if (linkM && numM) {
        addEntry(numM[1].toUpperCase(), linkM[1], linkM[2] || linkM[1], 'Parsed from gallery block');
      }
    }
  }

  return results;
}

export function evaluateIncompleteMetadata(card: BattleSpiritsCard, rawArtHint: string): string[] {
  const missing: string[] = [];
  if (!card.jpName?.trim()) missing.push('jpName');
  if (!card.illustrator?.trim()) missing.push('illustrator');
  if (!card.flavorText?.trim()) missing.push('flavorText');
  if (
    !card.isToken &&
    card.type !== 'Magic' &&
    card.type !== 'Nexus' &&
    (!card.families || card.families.length === 0)
  ) {
    missing.push('families');
  }
  if (!hasMeaningfulEffects(card.effects) && card.effectStatus !== 'no_printed_effect') {
    missing.push('effects');
  }
  const hasUsableArt =
    (Boolean(rawArtHint) && !isPlaceholderArtworkUrl(rawArtHint)) ||
    (Boolean(card.artworkImage) &&
      !isPlaceholderArtworkUrl(card.artworkImage) &&
      card.artworkStatus !== 'broken' &&
      card.artworkStatus !== 'unavailable');
  if (!hasUsableArt) {
    missing.push('artwork');
  }
  if (!card.isWikiLoaded) {
    missing.push('wikiVerification');
  }
  return missing;
}

/**
 * Builds deterministic index keys over existing BsDatabase cards for 7-signal comparison.
 */
function buildComparisonIndex(existingCards: BattleSpiritsCard[]) {
  const byNumber = new Map<string, BattleSpiritsCard[]>();
  const byName = new Map<string, BattleSpiritsCard[]>();
  const byCompactName = new Map<string, BattleSpiritsCard[]>();
  const byJpName = new Map<string, BattleSpiritsCard[]>();
  const byWikiTitle = new Map<string, BattleSpiritsCard[]>();

  const pushMap = (map: Map<string, BattleSpiritsCard[]>, k: string, c: BattleSpiritsCard) => {
    if (!k) return;
    const arr = map.get(k);
    if (arr) arr.push(c);
    else map.set(k, [c]);
  };

  for (const c of existingCards) {
    for (const numKey of buildCardNumberCompareKeys(c.cardNumber, c.setCode)) {
      pushMap(byNumber, numKey, c);
    }

    const strippedName = c.name.replace(/\s*\((?:revival|card)\)\s*$/gi, '');
    const nmKey = normalizeCompareText(strippedName);
    pushMap(byName, nmKey, c);

    const compKey = normalizeCompareCompact(strippedName);
    pushMap(byCompactName, compKey, c);

    if (c.jpName) pushMap(byJpName, normalizeCompareCompact(c.jpName), c);
    if (c.wikiTitle) {
      pushMap(byWikiTitle, normalizeCompareText(c.wikiTitle), c);
      const strippedWiki = c.wikiTitle.replace(/\s*\(card\)\s*$/gi, '');
      if (strippedWiki !== c.wikiTitle) {
        pushMap(byWikiTitle, normalizeCompareText(strippedWiki), c);
      }
    }
  }

  return { byNumber, byName, byCompactName, byJpName, byWikiTitle };
}

function buildDiscoveryScanDupSignature(
  entry: Pick<DiscoveredCardEntry, 'sourceSetCode' | 'sourceWikiTitle' | 'card'>
): string {
  const setPart = normalizeSetCode(entry.sourceSetCode || entry.card.setCode || '') || 'UNKNOWN';
  const numPart = normalizeCardNumForCompare(entry.card.cardNumber);
  const titlePart = normalizeCompareText(entry.card.wikiTitle || entry.sourceWikiTitle || entry.card.name);
  return `${setPart}|${numPart}|${Boolean(entry.card.isRevival)}|${titlePart}`;
}

export function classifyDiscoveredCard(
  entry: Omit<
    DiscoveredCardEntry,
    | 'classification'
    | 'matchedExistingId'
    | 'matchSignals'
    | 'matchConfidence'
    | 'metadataDeltas'
    | 'approvedForImport'
  >,
  index: ReturnType<typeof buildComparisonIndex>,
  seenDiscoveryKeysInSet: Map<string, number>
): {
  classification: ComparisonClassification;
  matchedExistingId?: string;
  matchSignals: string[];
  matchConfidence: number;
  metadataDeltas: string[];
} {
  const card = entry.card;
  const numKeys = buildCardNumberCompareKeys(card.cardNumber, card.setCode || entry.sourceSetCode);
  const baseNum = numKeys[0] || normalizeCardNumForCompare(card.cardNumber);
  const syntheticNumber = isSyntheticCardNumber(card.cardNumber);
  const strippedCardName = card.name.replace(/\s*\((?:revival|card)\)\s*$/gi, '');
  const nameKey = normalizeCompareText(strippedCardName);
  const compactKey = normalizeCompareCompact(strippedCardName);
  const jpKey = normalizeCompareCompact(card.jpName);
  const rawWikiTitle = (card.wikiTitle || entry.sourceWikiTitle || '').trim();
  const wikiKey = normalizeCompareText(rawWikiTitle);
  const strippedWikiKey = normalizeCompareText(rawWikiTitle.replace(/\s*\(card\)\s*$/gi, ''));
  const setKey = (card.setCode || '').trim().toUpperCase();

  const candidateScores = new Map<string, { card: BattleSpiritsCard; signals: string[]; score: number }>();
  const addCandidate = (c: BattleSpiritsCard, signal: string, weight: number) => {
    const prev = candidateScores.get(c.id);
    if (!prev) {
      candidateScores.set(c.id, { card: c, signals: [signal], score: weight });
    } else {
      if (!prev.signals.includes(signal)) prev.signals.push(signal);
      prev.score += weight;
    }
  };

  const normSetKey = normalizeSetCode(setKey);
  const isEquivalentCollectionPair = (a: string, b: string, existingCard?: BattleSpiritsCard) =>
    (a.startsWith('PROMO') && b.startsWith('PROMO')) ||
    a === 'PROMO' ||
    b === 'PROMO' ||
    (a === 'TOKENS' && Boolean(existingCard?.isToken)) ||
    (a === 'REVIVAL' && Boolean(existingCard?.isRevival));

  const getCardSideLabel = (item: BattleSpiritsCard): 'A' | 'B' | null => {
    const tenseiInfo = extractTenseiSideInfo(item);
    if (tenseiInfo) return tenseiInfo.side;
    if (/\(\s*B\s*\)$/i.test(item.cardNumber || '') || /\bside\s*b\b/i.test(item.subtypeLabel || '')) {
      return 'B';
    }
    if (/\(\s*A\s*\)$/i.test(item.cardNumber || '') || /\bside\s*a\b/i.test(item.subtypeLabel || '')) {
      return 'A';
    }
    if (/[-_]b$/i.test(item.id || '')) return 'B';
    return null;
  };
  const cardSideLabel = getCardSideLabel(card);

  // Signal 1: Exact or zero-padding-equivalent card number (scoped to same canonical set or virtual collection)
  if (!syntheticNumber) {
    const matchedByNumberIds = new Set<string>();
    for (const k of numKeys) {
      for (const c of index.byNumber.get(k) || []) {
        if (matchedByNumberIds.has(c.id)) continue;
        const cSideLabel = getCardSideLabel(c);
        const cSetNorm = normalizeSetCode(c.setCode || '');
        const cStrippedName = normalizeCompareText(c.name.replace(/\s*\((?:revival|card)\)\s*$/gi, ''));
        const cWikiKey = normalizeCompareText((c.wikiTitle || '').replace(/\s*\(card\)\s*$/gi, ''));
        const cJpKey = normalizeCompareCompact(c.jpName);
        // Never collide or merge opposite Tensei/Rebirth Side A & Side B sharing a card number
        if (cardSideLabel && cSideLabel && cardSideLabel !== cSideLabel) {
          continue;
        }
        if (
          cardSideLabel === 'B' &&
          !cSideLabel &&
          Boolean(nameKey && cStrippedName && nameKey !== cStrippedName) &&
          !(strippedWikiKey && cWikiKey === strippedWikiKey) &&
          !(jpKey && cJpKey === jpKey)
        ) {
          continue;
        }
        // If a promo-prefixed cardNumber (e.g. "P19-22") is cross-listed on a collection page (e.g. BSC51)
        // AND matches name + jpName/wikiTitle + revival state, match it cleanly without collapsing BSC/BS reprints.
        const isPromoPrefixedNum = /^(?:P\d{2,3}|PX\d{2,3}|CP\d{2,3}|SJ\d{2}|LM\d{2}[A-Z]?)-/i.test(
          baseNum
        );
        const exactSameCardCrossListing =
          isPromoPrefixedNum &&
          normalizeCardNumForCompare(c.cardNumber) === baseNum &&
          Boolean(c.isRevival) === Boolean(card.isRevival) &&
          Boolean(nameKey && cStrippedName === nameKey) &&
          Boolean((strippedWikiKey && cWikiKey === strippedWikiKey) || (jpKey && cJpKey === jpKey));

        const sameSet =
          !cSetNorm ||
          !normSetKey ||
          cSetNorm === normSetKey ||
          isEquivalentCollectionPair(normSetKey, cSetNorm, c) ||
          exactSameCardCrossListing;
        if (!sameSet) continue;
        matchedByNumberIds.add(c.id);
        if (Boolean(c.isRevival) === Boolean(card.isRevival)) {
          addCandidate(c, 'cardNumber', 55);
        } else {
          addCandidate(c, 'cardNumber_version_mismatch', 20);
        }
      }
    }

    // Side-aware (B) suffix matching: only match unsuffixed double-sided cardNumber (e.g. BS54-TX04) to BS54-TX04(B)
    // when name / jpName / wikiTitle confirm the Side B identity (never merges Side A and Side B).
    if (/^[A-Z0-9]+-(?:TCP|TX|TW|TM)\d+$/i.test(baseNum)) {
      for (const bk of [`${baseNum}(B)`, `${baseNum}B`]) {
        for (const c of index.byNumber.get(bk) || []) {
          if (matchedByNumberIds.has(c.id)) continue;
          const cSetNorm = normalizeSetCode(c.setCode || '');
          const sameSet =
            !cSetNorm ||
            !normSetKey ||
            cSetNorm === normSetKey ||
            isEquivalentCollectionPair(normSetKey, cSetNorm, c);
          if (!sameSet || Boolean(c.isRevival) !== Boolean(card.isRevival)) continue;
          const cStrippedName = normalizeCompareText(c.name.replace(/\s*\((?:revival|card)\)\s*$/gi, ''));
          const cWikiKey = normalizeCompareText(c.wikiTitle);
          const cJpKey = normalizeCompareCompact(c.jpName);
          const confirmsSideB =
            (nameKey && cStrippedName === nameKey) ||
            (jpKey && cJpKey && cJpKey === jpKey) ||
            (wikiKey && cWikiKey && cWikiKey === wikiKey);
          if (confirmsSideB) {
            matchedByNumberIds.add(c.id);
            addCandidate(c, 'cardNumber', 55);
          }
        }
      }
    }
  }

  // Signal 2: Exact official / normalized name
  for (const c of index.byName.get(nameKey) || []) {
    if (Boolean(c.isRevival) === Boolean(card.isRevival)) {
      addCandidate(c, 'officialName', 35);
    } else {
      addCandidate(c, 'officialName_version_mismatch', 15);
    }
    if (normalizeSetCode(c.setCode || '') === normSetKey) {
      addCandidate(c, 'setCode', 20);
    }
  }
  // Signal 3: Japanese name
  if (jpKey) {
    for (const c of index.byJpName.get(jpKey) || []) {
      addCandidate(c, 'jpName', 30);
      if (normalizeSetCode(c.setCode || '') === normSetKey) {
        addCandidate(c, 'setCode', 20);
      }
    }
  }
  // Signal 4: Set code + Signal 5: Normalized compact name
  for (const c of index.byCompactName.get(compactKey) || []) {
    addCandidate(c, 'normalizedName', 20);
    if (normalizeSetCode(c.setCode || '') === normSetKey) {
      addCandidate(c, 'setCode', 20);
    }
  }
  // Signal 6: Wiki title
  const wikiCandidates = new Map<string, BattleSpiritsCard>();
  for (const c of index.byWikiTitle.get(wikiKey) || []) wikiCandidates.set(c.id, c);
  if (strippedWikiKey && strippedWikiKey !== wikiKey) {
    for (const c of index.byWikiTitle.get(strippedWikiKey) || []) wikiCandidates.set(c.id, c);
  }
  for (const c of wikiCandidates.values()) {
    if (Boolean(c.isRevival) === Boolean(card.isRevival)) {
      addCandidate(c, 'wikiTitle', 25);
    }
    if (normalizeSetCode(c.setCode || '') === normSetKey) {
      addCandidate(c, 'setCode', 20);
    }
  }
  // Signal 7: Alternate names
  for (const alt of entry.alternateNames || []) {
    const altCompact = normalizeCompareCompact(alt.replace(/\s*\((?:revival|card)\)\s*$/gi, ''));
    for (const c of index.byCompactName.get(altCompact) || []) {
      addCandidate(c, 'alternateName', 20);
    }
  }

  const ranked = Array.from(candidateScores.values()).sort((a, b) => b.score - a.score);
  const top = ranked[0];
  const second = ranked[1];

  // Check if this card already matches an existing DB record cleanly BEFORE evaluating scan-internal duplicate noise
  const buildMatchedOrDeltaResult = (matched: { card: BattleSpiritsCard; signals: string[]; score: number }) => {
    const deltas: string[] = [];
    if (!matched.card.jpName?.trim() && card.jpName?.trim()) deltas.push('jpName');
    if (!matched.card.illustrator?.trim() && card.illustrator?.trim()) deltas.push('illustrator');
    if (!matched.card.flavorText?.trim() && card.flavorText?.trim()) deltas.push('flavorText');
    if (
      !hasMeaningfulEffects(matched.card.effects) &&
      matched.card.effectStatus !== 'no_printed_effect' &&
      hasMeaningfulEffects(card.effects)
    ) {
      deltas.push('effects');
    }
    if ((!matched.card.families || matched.card.families.length === 0) && card.families?.length > 0) {
      deltas.push('families');
    }
    if ((matched.card.cost === 0 || matched.card.cost === undefined) && card.cost > 0) {
      deltas.push('cost');
    }

    return {
      classification: (deltas.length > 0 ? 'updated_metadata' : 'matched') as ComparisonClassification,
      matchedExistingId: matched.card.id,
      matchSignals: matched.signals,
      matchConfidence: Math.min(100, matched.score),
      metadataDeltas: deltas,
    };
  };

  if (top) {
    const hasStrongNumber = top.signals.includes('cardNumber');
    const hasNameConfirmation =
      top.signals.includes('officialName') ||
      top.signals.includes('wikiTitle') ||
      top.signals.includes('jpName') ||
      top.signals.includes('alternateName') ||
      normalizeSetCode(top.card.setCode || '') === normSetKey;

    if (hasStrongNumber && hasNameConfirmation) {
      return buildMatchedOrDeltaResult(top);
    }

    const isVirtualArchiveOrigin =
      syntheticNumber ||
      entry.sourceSetCode.endsWith('-ARCHIVE') ||
      (entry.originalSetCode || '').endsWith('-ARCHIVE');

    // Archive / virtual category entries match existing DB cards on strong name/wikiTitle + jpName + revival
    if (
      isVirtualArchiveOrigin &&
      Boolean(top.card.isRevival) === Boolean(card.isRevival) &&
      (top.signals.includes('officialName') || top.signals.includes('wikiTitle')) &&
      (top.signals.includes('jpName') || top.signals.includes('wikiTitle')) &&
      top.score >= 70
    ) {
      return buildMatchedOrDeltaResult(top);
    }

    // Same canonical set + all 3 identity signals (officialName + jpName + wikiTitle) + compatible card slot suffix
    // Handles rarity-variant suffixes (SJ15-07R vs SJ15-07) or set-code typo inside the same set (BS74-AX03 vs BS73-AX03 in BS74).
    const topSetNorm = normalizeSetCode(top.card.setCode || '');
    if (
      !syntheticNumber &&
      Boolean(normSetKey && topSetNorm === normSetKey) &&
      Boolean(top.card.isRevival) === Boolean(card.isRevival) &&
      top.signals.includes('officialName') &&
      top.signals.includes('jpName') &&
      top.signals.includes('wikiTitle')
    ) {
      const slotStem = (numStr: string) => {
        const clean = normalizeCardNumForCompare(numStr).replace(/R$/, '');
        const idx = clean.indexOf('-');
        return idx >= 0 ? clean.slice(idx + 1) : clean;
      };
      if (slotStem(card.cardNumber) === slotStem(top.card.cardNumber)) {
        return buildMatchedOrDeltaResult(top);
      }
    }
  }

  // Scoped scan-internal duplicate detection (exact same setCode + cardNumber + revival + wikiTitle)
  const dupSignature = buildDiscoveryScanDupSignature(entry);
  if ((seenDiscoveryKeysInSet.get(dupSignature) || 0) > 1) {
    return {
      classification: 'potential_duplicate',
      matchSignals: ['duplicate_card_number_in_scan'],
      matchConfidence: 50,
      metadataDeltas: [],
    };
  }

  if (!top) {
    return {
      classification: 'missing',
      matchSignals: [],
      matchConfidence: 0,
      metadataDeltas: [],
    };
  }

  const hasStrongNumber = top.signals.includes('cardNumber');
  const hasSameVersionNumberMatchInSet = numKeys.some((k) =>
    (index.byNumber.get(k) || []).some((c) => {
      if (Boolean(c.isRevival) !== Boolean(card.isRevival)) return false;
      const cSetNorm = normalizeSetCode(c.setCode || '');
      return !cSetNorm || !normSetKey || cSetNorm === normSetKey || isEquivalentCollectionPair(normSetKey, cSetNorm, c);
    })
  );

  // Distinct Revival vs Original counterpart (including reprints that share the exact same cardNumber, e.g. BS12-X01 vs BS12-X01 (Revival))
  if (
    !hasStrongNumber &&
    !hasSameVersionNumberMatchInSet &&
    Boolean(top.card.isRevival) !== Boolean(card.isRevival) &&
    (top.signals.includes('officialName_version_mismatch') || top.signals.includes('cardNumber_version_mismatch'))
  ) {
    return {
      classification: 'missing',
      matchSignals: [],
      matchConfidence: 0,
      metadataDeltas: [],
    };
  }

  // Distinct printing / reprint in a different canonical set with its own non-synthetic cardNumber
  // (e.g. PX01 vs RPX26-01, BS60-CP03 vs SD01-039, BS62-CP02 vs BS12-X04, 26RBS01 vs BS01, BS78-002 vs BS01-002)
  // Same-set name collisions with different card numbers intentionally remain flagged for review.
  if (!syntheticNumber && !hasStrongNumber && !hasSameVersionNumberMatchInSet) {
    const topSetNorm = normalizeSetCode(top.card.setCode || '');
    const distinctSet =
      Boolean(topSetNorm && normSetKey && topSetNorm !== normSetKey && !isEquivalentCollectionPair(normSetKey, topSetNorm, top.card));
    if (distinctSet) {
      return {
        classification: 'missing',
        matchSignals: [],
        matchConfidence: 0,
        metadataDeltas: [],
      };
    }
  }

  // Multiple existing cards in the SAME set/series with nearly tied non-exact scores -> potential_duplicate
  if (
    second &&
    Math.abs(top.score - second.score) <= 10 &&
    top.score >= 45 &&
    !top.signals.includes('cardNumber')
  ) {
    return {
      classification: 'potential_duplicate',
      matchedExistingId: top.card.id,
      matchSignals: top.signals,
      matchConfidence: Math.min(100, top.score),
      metadataDeltas: [],
    };
  }

  if (hasStrongNumber || top.score >= 30) {
    return {
      classification: 'uncertain',
      matchedExistingId: top.card.id,
      matchSignals: top.signals,
      matchConfidence: Math.min(95, top.score),
      metadataDeltas: [],
    };
  }

  return {
    classification: 'missing',
    matchSignals: [],
    matchConfidence: 0,
    metadataDeltas: [],
  };
}

/**
 * Re-compares all currently discovered cards against BsDatabase baseline + imported catalog
 * and updates per-set counters.
 */
export function compareCatalogWithWiki(deps?: CatalogDependencies): {
  overview: CatalogOverviewSummary;
  entries: DiscoveredCardEntry[];
} {
  const state = getActiveCatalogState(deps?.stateFilePath);
  const existingCards = getBaselineBsDatabaseCards(deps);
  const index = buildComparisonIndex(existingCards);

  const dupCounts = new Map<string, number>();
  for (const entry of Object.values(state.discoveredCards)) {
    const sig = buildDiscoveryScanDupSignature(entry);
    dupCounts.set(sig, (dupCounts.get(sig) || 0) + 1);
  }

  // Reset per-set counts
  for (const s of Object.values(state.sets)) {
    s.discoveredCount = 0;
    s.existingCount = 0;
    s.missingCount = 0;
    s.updatedCount = 0;
    s.uncertainCount = 0;
    s.duplicateCount = 0;
    s.incompleteCount = 0;
    s.missingArtworkCount = 0;
  }

  for (const entry of Object.values(state.discoveredCards)) {
    if (entry.excludedAsNonCard) continue;
    const res = classifyDiscoveredCard(entry, index, dupCounts);
    entry.classification = res.classification;
    entry.matchedExistingId = res.matchedExistingId;
    entry.matchSignals = res.matchSignals;
    entry.matchConfidence = res.matchConfidence;
    entry.metadataDeltas = res.metadataDeltas;

    if (entry.imported) {
      entry.classification = 'matched';
    }

    const setRec = state.sets[entry.sourceSetCode];
    if (setRec) {
      setRec.discoveredCount++;
      if (entry.classification === 'matched') setRec.existingCount++;
      else if (entry.classification === 'missing') setRec.missingCount++;
      else if (entry.classification === 'updated_metadata') {
        setRec.existingCount++;
        setRec.updatedCount++;
      } else if (entry.classification === 'uncertain') setRec.uncertainCount++;
      else if (entry.classification === 'potential_duplicate') setRec.duplicateCount++;

      if (entry.incompleteFields.length > 0) setRec.incompleteCount++;
      if (!entry.hasArtworkHint) setRec.missingArtworkCount++;
    }
  }

  state.failedWikiRequestsCount = Math.max(
    state.failedWikiRequestsCount || 0,
    getWikiRequestStats().failedRequests
  );
  state.lastSuccessfulReconciliationAt = new Date().toISOString();
  saveCatalogScanState(state, deps?.stateFilePath);
  return {
    overview: getCatalogOverview(deps),
    entries: Object.values(state.discoveredCards),
  };
}

/**
 * Scans a single Wiki set independently of artwork resolution.
 * Full pagination for categories/subpages, preserves incomplete & artwork-less cards.
 */
export async function scanWikiSetByCode(
  setCodeInput: string,
  deps?: CatalogDependencies
): Promise<{
  set: DiscoveredSetRecord;
  discoveredCount: number;
  warnings: string[];
}> {
  const fetchFn = deps?.fetchWikiJsonFn || fetchWikiJson;
  const batchFetchFn = deps?.batchFetchPagesFn || batchFetchWikiPages;
  const state = getActiveCatalogState(deps?.stateFilePath);
  const rawSetInput = setCodeInput.trim().toUpperCase();
  const code = normalizeSetCode(setCodeInput);

  const findSetRecord = () =>
    state.sets[code] ||
    state.sets[rawSetInput] ||
    Object.values(state.sets).find(
      (s) =>
        normalizeSetCode(s.setCode) === code ||
        normalizeSetCode(s.wikiTitle || '') === code ||
        (s.aliases || []).some((a) => normalizeSetCode(a) === code)
    );

  if (!findSetRecord()) {
    await discoverAllWikiSets(deps);
  }
  const setRec = findSetRecord();
  if (!setRec) {
    throw new Error(`Unknown set code: ${setCodeInput}`);
  }
  const canonicalCode = setRec.setCode;
  if (rawSetInput && rawSetInput !== canonicalCode) {
    setRec.aliases = Array.from(new Set([...(setRec.aliases || []), rawSetInput]));
    const legacyAliasRec = state.sets[rawSetInput];
    if (
      legacyAliasRec &&
      resolveLegacyPromoHubAlias(rawSetInput, legacyAliasRec.wikiTitle, legacyAliasRec.scanSection) ===
        canonicalCode
    ) {
      setRec.sources = Array.from(new Set([...(setRec.sources || []), ...(legacyAliasRec.sources || [])]));
      setRec.aliases = Array.from(
        new Set([...(setRec.aliases || []), rawSetInput, ...(legacyAliasRec.aliases || [])])
      );
      delete state.sets[rawSetInput];
      state.pendingSetCodes = state.pendingSetCodes.filter((c) => c !== rawSetInput);
      state.failedSetCodes = state.failedSetCodes.filter((c) => c !== rawSetInput);
    }
  }

  await ensureBanListLoaded().catch(() => null);

  setRec.scanStatus = 'scanning';
  setRec.lastError = null;
  state.currentSetCode = canonicalCode;
  saveCatalogScanState(state, deps?.stateFilePath);

  const warnings: string[] = [];

  try {
    const rawCardsMap = new Map<string, { card: BattleSpiritsCard; warning?: string }>();
    const addRaw = (c: BattleSpiritsCard, warning?: string) => {
      const resolvedSet = normalizeSetCode(c.setCode || canonicalCode);
      const normalizedCardNum = normalizeCardNumForCompare(c.cardNumber);
      const variantTag = c.isToken ? 'tok' : c.isRevival ? 'rv' : 'orig';
      const dedupeKey = `${resolvedSet}|${normalizedCardNum}|${(c.wikiTitle || c.name).toLowerCase()}|${variantTag}`;
      if (!rawCardsMap.has(dedupeKey)) {
        rawCardsMap.set(dedupeKey, { card: c, warning });
      }
    };

    const wikiTitle = setRec.wikiTitle || canonicalCode;
    const isUmbrellaPromoHub = new Set([
      'PROMO-PX',
      'PROMO-REG',
      'PROMO-CMP',
      'PROMO-X',
      'PROMO-LIM',
      'PROMO-JMP',
      'PROMO-ANM',
    ]).has(canonicalCode);

    if (setRec.categorySweepTitles && setRec.categorySweepTitles.length > 0) {
      for (const title of setRec.categorySweepTitles) {
        const titleHash = crypto
          .createHash('sha1')
          .update(`${canonicalCode}|${title}`)
          .digest('hex')
          .slice(0, 8)
          .toUpperCase();
        const isRev = /\(revival\)/i.test(title);
        const safeId = sanitizeCatalogDocumentId(
          `${canonicalCode}-${title}${isRev ? '-rv' : ''}`,
          `${canonicalCode}-${titleHash}`
        );
        addRaw(
          {
            id: safeId,
            cardNumber: `${canonicalCode}-CAT-${titleHash}`,
            name: title.replace(/\s*\([^)]+\)\s*$/, ''),
            jpName: '',
            color: setRec.colors?.[0] || 'Red',
            type: 'Spirit',
            rarity: 'P',
            setCode: canonicalCode,
            setName: setRec.name || canonicalCode,
            formats: setRec.formats?.length ? setRec.formats : ['Eternal'],
            blockIcon: setRec.blockLabel || 'Wiki',
            restriction: 'Unlimited',
            isRevival: isRev,
            cost: 0,
            reduction: {},
            symbols: {},
            families: [],
            effects: [],
            keywords: [],
            flavorText: '',
            illustrator: '',
            artworkImage: '',
            artVariant: defaultVariant('Spirit', setRec.colors?.[0] || 'Red'),
            wikiTitle: title,
            wikiUrl: `${WIKI_BASE}${encodeURIComponent(title.replace(/ /g, '_'))}`,
            isWikiLoaded: false,
            rulings: [],
          },
          `Discovered from ${wikiTitle}`
        );
      }
    } else {
      const candidateTitles = Array.from(
        new Set([wikiTitle, canonicalCode, rawSetInput].filter(Boolean))
      );
      let wikitext = '';
      for (const titleCandidate of candidateTitles) {
        const pageRes = (await fetchFn({
          action: 'query',
          titles: titleCandidate,
          prop: 'revisions',
          rvprop: 'content',
          rvslots: 'main',
          redirects: '1',
        })) as {
          query?: {
            pages?: Record<
              string,
              { missing?: string; title?: string; revisions?: { slots?: { main?: { '*'?: string } } }[] }
            >;
          };
        };
        const pageObj = Object.values(pageRes.query?.pages || {})[0];
        const fetchedWt = pageObj?.revisions?.[0]?.slots?.main?.['*'] || '';
        if (fetchedWt) {
          wikitext = fetchedWt;
          break;
        }
      }

      if (wikitext) {
        const isSectionScoped = Boolean(setRec.scanSection);
        for (const rowCard of parseSetTableRows(wikitext, setRec, {
          sectionFilter: setRec.scanSection || undefined,
          resolveSubSeriesSets: isSectionScoped || isUmbrellaPromoHub,
        })) {
          addRaw(rowCard);
        }
        // Only run loose bullet/gallery fallback when not scoped to a single promo heading on a shared hub page
        if (!isSectionScoped) {
          for (const loose of parseUnusualSetListings(wikitext, setRec, {
            strictNumberOnly: rawCardsMap.size > 0,
          })) {
            addRaw(loose.card, loose.parseWarning);
          }
          const enriched = enrichSetMetadata(
            setRec,
            wikitext,
            Array.from(rawCardsMap.values()).map((v) => v.card)
          );
          setRec.name = enriched.name || setRec.name;
          setRec.releaseDate = enriched.releaseDate || setRec.releaseDate;
          setRec.tagline = enriched.tagline || setRec.tagline;
          setRec.colors = enriched.colors || setRec.colors;
          setRec.isNumberOnly = isNumberOnlySetIdentifier(setRec.setCode, setRec.name);
        }
      }

      // Fallback/supplemental category enumeration (`Category:<SetCode>` or `Category:<WikiTitle>`) with FULL pagination
      if (
        !setRec.scanSection &&
        (rawCardsMap.size === 0 || canonicalCode === 'TOKENS' || canonicalCode === 'REVIVAL')
      ) {
        const catCandidates =
          canonicalCode === 'REVIVAL'
            ? ['Category:Revival Cards']
            : canonicalCode === 'TOKENS'
            ? ['Category:Token Cards', "Category:Can't put in deck"]
            : Array.from(new Set([`Category:${canonicalCode}`, `Category:${wikiTitle}`]));

        for (const catName of catCandidates) {
          try {
            const catMembers = await fetchPaginatedCategoryMembers(catName, fetchFn, '0');
            for (const title of catMembers) {
              const titleHash = crypto
                .createHash('sha1')
                .update(`${canonicalCode}|${title}`)
                .digest('hex')
                .slice(0, 8)
                .toUpperCase();
              const isRev = canonicalCode === 'REVIVAL' || /\(revival\)/i.test(title);
              const safeId = sanitizeCatalogDocumentId(
                `${canonicalCode}-${title}${isRev ? '-rv' : ''}`,
                `${canonicalCode}-${titleHash}`
              );
              const fallbackCard: BattleSpiritsCard = {
                id: safeId,
                cardNumber: `${canonicalCode}-CAT-${titleHash}`,
                name: title.replace(/\s*\([^)]+\)\s*$/, ''),
                jpName: '',
                color: setRec.colors?.[0] || 'Red',
                type: 'Spirit',
                rarity: setRec.category === 'Promo' ? 'P' : 'C',
                setCode: canonicalCode,
                setName: setRec.name || canonicalCode,
                formats: setRec.formats?.length ? setRec.formats : ['Eternal'],
                blockIcon: setRec.blockLabel || 'Wiki',
                restriction: 'Unlimited',
                isRevival: isRev,
                isToken: canonicalCode === 'TOKENS',
                cost: 0,
                reduction: {},
                symbols: {},
                families: [],
                effects: [],
                keywords: [],
                flavorText: '',
                illustrator: '',
                artworkImage: '',
                artVariant: defaultVariant('Spirit', setRec.colors?.[0] || 'Red'),
                wikiTitle: title,
                wikiUrl: `${WIKI_BASE}${encodeURIComponent(title.replace(/ /g, '_'))}`,
                isWikiLoaded: false,
                rulings: [],
              };
              addRaw(fallbackCard, `Discovered from ${catName}`);
            }
          } catch (catErr) {
            warnings.push(
              `Category lookup failed (${catName}): ${
                catErr instanceof Error ? catErr.message : 'unknown error'
              }`
            );
          }
        }
      }
    }

    // Batch-fetch ALL individual card pages (no arbitrary cap) in 50-item chunks
    const rawList = Array.from(rawCardsMap.values());
    const allTitles = Array.from(
      new Set(
        rawList.map((r) => r.card.wikiTitle).filter((t): t is string => Boolean(t))
      )
    );
    const bundles = allTitles.length > 0 ? await batchFetchFn(allTitles) : new Map<string, WikiPageBundle>();

    const childCardSpecs: Array<{
      rawCard: BattleSpiritsCard;
      warning?: string;
      sourceSetCodeOverride?: string;
    }> = [];
    const childTitlesToFetch = new Set<string>();
    const hatnoteTitleMap = new Map<string, string>();

    for (const { card: rawCard, warning } of rawList) {
      const rawTitle = rawCard.wikiTitle || rawCard.name;
      const bundle = rawTitle ? bundles.get(rawTitle) : undefined;
      const pageAnalysis = bundle?.wikitext
        ? classifyWikiPageBundle(rawTitle, bundle.wikitext, bundle.pageImages || [])
        : isStrictSystemWikiTitle(rawTitle)
        ? {
            classification: 'confirmed_non_card' as const,
            confidence: 99,
            signals: ['strict_system_title'],
            reason: `"${rawTitle}" is a Wiki system page`,
            hasCardTable: false,
            hasSetTable: false,
          }
        : null;

      if (
        pageAnalysis &&
        (pageAnalysis.classification === 'confirmed_set_or_product' ||
          pageAnalysis.classification === 'confirmed_card_list') &&
        bundle?.wikitext
      ) {
        const subSetCode = sanitizeSetCode(rawTitle);
        if (pageAnalysis.classification === 'confirmed_set_or_product' && !state.sets[subSetCode]) {
          const inferredMeta = inferSetCategoryAndFormats('', subSetCode, rawTitle);
          state.sets[subSetCode] = {
            setCode: subSetCode,
            wikiTitle: rawTitle,
            category: inferredMeta.category,
            name: rawTitle,
            jpName: '',
            productType: inferredMeta.productType,
            releaseDate: 'All Eras',
            formats: inferredMeta.formats,
            blockLabel: inferredMeta.blockLabel,
            tagline: `${rawTitle} — Reconciled from Battle Spirits Wiki.`,
            featuredCardId: `${subSetCode.toLowerCase()}-001`,
            colors: ALL_COLORS,
            totalCardsInSet: 0,
            wikiUrl: `${WIKI_BASE}${encodeURIComponent(rawTitle.replace(/ /g, '_'))}`,
            sources: [setRec.wikiTitle || canonicalCode],
            sourceCollectionType: classifySetSourceCollection({
              setCode: subSetCode,
              category: inferredMeta.category,
              wikiTitle: rawTitle,
            }),
            isNumberOnly: isNumberOnlySetIdentifier(subSetCode, rawTitle),
            inBsDatabase: false,
            scanStatus: 'completed',
            lastScanAt: new Date().toISOString(),
            lastError: null,
            discoveredCount: 0,
            existingCount: 0,
            missingCount: 0,
            updatedCount: 0,
            uncertainCount: 0,
            duplicateCount: 0,
            incompleteCount: 0,
            missingArtworkCount: 0,
          };
          upsertStoredSetMetadata(state.sets[subSetCode]);
        }

        const targetChildSetRec = state.sets[subSetCode] || setRec;
        let extractedRows = parseSetTableRows(bundle.wikitext, targetChildSetRec, {
          resolveSubSeriesSets: true,
        });
        if (extractedRows.length === 0) {
          extractedRows = parseUnusualSetListings(bundle.wikitext, targetChildSetRec).map(
            (l) => l.card
          );
        }
        for (const childCard of extractedRows) {
          const childTitle = childCard.wikiTitle || childCard.name;
          if (childTitle && !bundles.has(childTitle)) {
            childTitlesToFetch.add(childTitle);
          }
          childCardSpecs.push({
            rawCard: childCard,
            warning: `Extracted from set/list page "${rawTitle}"`,
            sourceSetCodeOverride: normalizeSetCode(childCard.setCode || subSetCode) || subSetCode,
          });
        }
        state.setPagesReconciledCount = (state.setPagesReconciledCount || 0) + 1;
        continue;
      }

      if (pageAnalysis?.classification === 'confirmed_non_card') {
        if (pageAnalysis.suggestedCardTitle) {
          hatnoteTitleMap.set(rawTitle, pageAnalysis.suggestedCardTitle);
          if (!bundles.has(pageAnalysis.suggestedCardTitle)) {
            childTitlesToFetch.add(pageAnalysis.suggestedCardTitle);
          }
          childCardSpecs.push({
            rawCard: {
              ...rawCard,
              wikiTitle: pageAnalysis.suggestedCardTitle,
              wikiUrl: `${WIKI_BASE}${encodeURIComponent(pageAnalysis.suggestedCardTitle.replace(/ /g, '_'))}`,
            },
            warning: `Resolved via disambiguation hatnote from "${rawTitle}"`,
          });
        } else {
          state.nonCardExcludedCount = (state.nonCardExcludedCount || 0) + 1;
        }
        continue;
      }

      childCardSpecs.push({ rawCard, warning });
    }

    if (childTitlesToFetch.size > 0) {
      const extraBundles = await batchFetchFn(Array.from(childTitlesToFetch));
      for (const [k, v] of extraBundles.entries()) {
        bundles.set(k, v);
      }
    }

    // Remove previous un-imported entries belonging to this scanned set before storing fresh scan entries
    for (const [k, existingEntry] of Object.entries(state.discoveredCards)) {
      if (existingEntry.sourceSetCode === canonicalCode && !existingEntry.imported) {
        delete state.discoveredCards[k];
      }
    }

    const routedChildSetCodes = new Set<string>();

    for (const { rawCard, warning, sourceSetCodeOverride } of childCardSpecs) {
      const rawTitle = rawCard.wikiTitle || rawCard.name;
      const bundle = rawTitle ? bundles.get(rawTitle) : undefined;
      const pageAnalysis = bundle?.wikitext
        ? classifyWikiPageBundle(rawTitle, bundle.wikitext, bundle.pageImages || [])
        : isStrictSystemWikiTitle(rawTitle)
        ? {
            classification: 'confirmed_non_card' as const,
            confidence: 99,
            signals: ['strict_system_title'],
            reason: `"${rawTitle}" is a Wiki system page`,
            hasCardTable: false,
            hasSetTable: false,
          }
        : null;

      // Skip secondary non-card stubs or nested set pages cleanly without importing bogus 1-card stubs
      if (
        pageAnalysis &&
        (pageAnalysis.classification === 'confirmed_non_card' ||
          pageAnalysis.classification === 'confirmed_set_or_product' ||
          pageAnalysis.classification === 'confirmed_card_list')
      ) {
        if (pageAnalysis.classification === 'confirmed_non_card') {
          state.nonCardExcludedCount = (state.nonCardExcludedCount || 0) + 1;
        } else {
          state.setPagesReconciledCount = (state.setPagesReconciledCount || 0) + 1;
        }
        continue;
      }

      let hydrated = rawCard;
      const altNames: string[] = [];
      let rawArtFile = '';

      try {
        if (bundle?.wikitext) {
          hydrated = hydrateCardFromWikitext(
            { ...rawCard, setName: setRec.name || setRec.setCode, needsManualReview: false },
            bundle.wikitext,
            bundle.pageImages || []
          );
          const blocks = extractTaggedCardTableBlocks(bundle.wikitext);
          const chosenBlock =
            (hydrated.isRevival ? blocks.find((b) => b.isRevival) : blocks.find((b) => !b.isRevival)) ||
            blocks[0];
          if (chosenBlock) {
            const fields = parseTemplateFields(chosenBlock.block);
            const rawImg = cleanWikitextInline(fields.image || '').trim();
            if (rawImg && /\.(?:png|jpe?g|webp|gif)/i.test(rawImg)) {
              rawArtFile = rawImg;
            }
            const explicitFieldNum = cleanWikitextInline(
              fields.cardnum || fields.number || fields.cardno || fields.cardnumber || fields.num || ''
            )
              .replace(/\s+/g, '')
              .trim();
            const imageDerivedNum =
              extractCardNumberFromImageField(fields.image) ||
              extractCardNumberFromImageField(fields.bimage) ||
              (bundle.pageImages || [])
                .map((p) => extractCardNumberFromImageField(p))
                .find((n): n is string => Boolean(n)) ||
              '';
            const extractedCardNum = explicitFieldNum || imageDerivedNum;
            const hasSyntheticNum =
              Boolean(setRec.categorySweepTitles?.length) || isSyntheticCardNumber(hydrated.cardNumber);

            const rawRarityField = fields.rarity1 || fields.rarity || '';
            const nextRarity = rawRarityField
              ? normalizeRarity(cleanWikitextInline(rawRarityField))
              : hydrated.rarity;

            if (extractedCardNum && hasSyntheticNum) {
              const cleanedNum = normalizeCardNumForCompare(extractedCardNum);
              const subSet = inferCanonicalSetCodeFromCardNumber(
                cleanedNum,
                hydrated.setCode || sourceSetCodeOverride || canonicalCode,
                cleanWikitextInline(fields.set1 || fields.set || '')
              );
              const finalSet = subSet || hydrated.setCode || sourceSetCodeOverride || canonicalCode;
              hydrated = {
                ...hydrated,
                cardNumber: cleanedNum,
                rarity: nextRarity,
                setCode: finalSet,
                id: sanitizeCatalogDocumentId(
                  `${finalSet}-${cleanedNum}${hydrated.isRevival ? '-rv' : ''}`,
                  `${finalSet}-${cleanedNum}`
                ),
              };
            } else {
              const fallbackSet = hasSyntheticNum
                ? inferCanonicalSetCodeFromCardNumber(
                    hydrated.cardNumber,
                    hydrated.setCode || sourceSetCodeOverride || canonicalCode,
                    cleanWikitextInline(fields.set1 || fields.set || '')
                  )
                : normalizeSetCode(hydrated.setCode || sourceSetCodeOverride || canonicalCode) ||
                  canonicalCode;
              hydrated = {
                ...hydrated,
                rarity: nextRarity,
                setCode: fallbackSet,
              };
            }
            for (const altKey of ['altname', 'alt', 'othername', 'engname', 'name']) {
              const val = cleanWikitextInline(fields[altKey] || '').trim();
              if (val && val !== hydrated.name) altNames.push(val);
            }
          }
        }
      } catch (cardErr) {
        warnings.push(
          `Partial parse for "${rawCard.name}": ${
            cardErr instanceof Error ? cardErr.message : 'unknown'
          }`
        );
      }

      // Preserve JP-only name safely if English display name missing
      if (!hydrated.name?.trim() && hydrated.jpName?.trim()) {
        hydrated = { ...hydrated, name: hydrated.jpName.trim() };
      }

      // Normalize setCode and guarantee Firestore-safe deterministic ID
      const normalizedHydratedSet =
        normalizeSetCode(hydrated.setCode || sourceSetCodeOverride || canonicalCode) || canonicalCode;
      hydrated = {
        ...hydrated,
        setCode: normalizedHydratedSet,
        id: sanitizeCatalogDocumentId(
          hydrated.id || `${normalizedHydratedSet}-${hydrated.cardNumber}${hydrated.isRevival ? '-rv' : ''}`,
          `${normalizedHydratedSet}-${hydrated.wikiTitle || hydrated.name}`
        ),
      };

      // If this scan came from a virtual category-archive sweep or umbrella promo hub, route the card cleanly to its canonical setCode
      let effectiveSourceSet = sourceSetCodeOverride || canonicalCode;
      const isVirtualArchive =
        Boolean(setRec.categorySweepTitles?.length) ||
        isUmbrellaPromoHub ||
        canonicalCode === 'TOKENS' ||
        canonicalCode === 'REVIVAL';
      if (isVirtualArchive) {
        const subSet = inferCanonicalSetCodeFromCardNumber(
          hydrated.cardNumber,
          hydrated.setCode || canonicalCode,
          hydrated.setCode
        );
        if (
          subSet &&
          subSet !== canonicalCode &&
          !subSet.endsWith('-ARCHIVE') &&
          !GENERIC_PROMO_HUB_CODES.has(subSet)
        ) {
          effectiveSourceSet = normalizeSetCode(subSet) || subSet;
          if (!state.sets[effectiveSourceSet]) {
            const inferredMeta = inferSetCategoryAndFormats('', effectiveSourceSet, effectiveSourceSet);
            state.sets[effectiveSourceSet] = {
              setCode: effectiveSourceSet,
              wikiTitle: setRec.wikiTitle || effectiveSourceSet,
              category: inferredMeta.category,
              name: effectiveSourceSet,
              jpName: '',
              productType: inferredMeta.productType,
              releaseDate: hydrated.formats?.includes('Standard') ? '2026+' : 'All Eras',
              formats: hydrated.formats?.length ? hydrated.formats : inferredMeta.formats,
              blockLabel: inferredMeta.blockLabel,
              tagline: `${effectiveSourceSet} — Discovered from Battle Spirits Wiki.`,
              featuredCardId: `${effectiveSourceSet.toLowerCase()}-001`,
              colors: ALL_COLORS,
              totalCardsInSet: 0,
              wikiUrl: `${WIKI_BASE}${encodeURIComponent(setRec.wikiTitle || effectiveSourceSet)}`,
              sources: [setRec.wikiTitle || `hub:${canonicalCode}`],
              sourceCollectionType: classifySetSourceCollection({
                setCode: effectiveSourceSet,
                category: inferredMeta.category,
                wikiTitle: setRec.wikiTitle,
              }),
              isNumberOnly: isNumberOnlySetIdentifier(effectiveSourceSet, effectiveSourceSet),
              inBsDatabase: false,
              scanStatus: 'completed',
              lastScanAt: new Date().toISOString(),
              lastError: null,
              discoveredCount: 0,
              existingCount: 0,
              missingCount: 0,
              updatedCount: 0,
              uncertainCount: 0,
              duplicateCount: 0,
              incompleteCount: 0,
              missingArtworkCount: 0,
            };
            upsertStoredSetMetadata(state.sets[effectiveSourceSet]);
          }
          routedChildSetCodes.add(effectiveSourceSet);
          hydrated = {
            ...hydrated,
            setCode: effectiveSourceSet,
            setName: state.sets[effectiveSourceSet]?.name || effectiveSourceSet,
          };
        }
      } else if (setRec.scanSection && hydrated.setCode !== canonicalCode) {
        hydrated = {
          ...hydrated,
          setCode: canonicalCode,
          setName: setRec.name || canonicalCode,
        };
      }

      if (!rawArtFile && hydrated.artworkImage && !isPlaceholderArtworkUrl(hydrated.artworkImage)) {
        const artParam = extractArtworkFileParam(hydrated.artworkImage);
        if (artParam && isCardArtworkFile(artParam) && !doesFileCardNumberConflict(artParam, hydrated.cardNumber)) {
          rawArtFile = artParam;
        }
      }
      if (!rawArtFile && bundle?.pageImages && bundle.pageImages.length > 0) {
        const compactSyncNum = normalizeCardNumForCompare(hydrated.cardNumber).replace(/[^A-Z0-9]/g, '');
        const usablePageImg = bundle.pageImages.find(
          (f) =>
            isCardArtworkFile(f) &&
            !doesFileCardNumberConflict(f, hydrated.cardNumber) &&
            (!compactSyncNum || f.toUpperCase().replace(/[^A-Z0-9]/g, '').includes(compactSyncNum))
        );
        if (usablePageImg) rawArtFile = usablePageImg;
      }
      if (!rawArtFile && hydrated.galleryImages && hydrated.galleryImages.length > 0) {
        const gUrl = hydrated.galleryImages[0].url || '';
        if (/^https?:\/\//i.test(gUrl) && !isPlaceholderArtworkUrl(gUrl)) {
          rawArtFile = gUrl;
        }
      }

      if (pageAnalysis?.classification === 'confirmed_card') {
        hydrated = {
          ...hydrated,
          ...evaluateCardCompleteness(
            { ...hydrated, needsManualReview: false },
            {
              wikitextEmpty: !bundle?.wikitext,
              hasCardTable: pageAnalysis.hasCardTable,
              wikiPageType: pageAnalysis.classification,
            }
          ),
        };
      } else if (isLikelyNonCardWikiTitle(hydrated.wikiTitle || hydrated.name)) {
        hydrated = {
          ...hydrated,
          isWikiLoaded: false,
          ...evaluateCardCompleteness(hydrated, {
            isNonCardPage: true,
            wikiPageType: 'confirmed_non_card',
          }),
        };
      } else if (!hydrated.completionStatus) {
        hydrated = {
          ...hydrated,
          ...evaluateCardCompleteness(hydrated, {
            wikitextEmpty: !bundle?.wikitext,
            wikiPageType: pageAnalysis?.classification,
          }),
        };
      }

      const incompleteFields = evaluateIncompleteMetadata(hydrated, rawArtFile);
      const discoveryKey = `${effectiveSourceSet}::${normalizeCardNumForCompare(hydrated.cardNumber)}::${hydrated.isRevival ? 'rv' : 'orig'}::${sanitizeCatalogDocumentId(hydrated.wikiTitle || hydrated.name, hydrated.cardNumber, 64)}`;
      const existingEntry = state.discoveredCards[discoveryKey];

      state.discoveredCards[discoveryKey] = {
        discoveryKey,
        card: hydrated,
        sourceSetCode: effectiveSourceSet,
        originalSetCode: rawSetInput || canonicalCode,
        sourceWikiTitle: hydrated.wikiTitle || hydrated.name,
        alternateNames: Array.from(new Set(altNames)),
        rawArtworkFile: rawArtFile,
        hasArtworkHint: Boolean(rawArtFile),
        incompleteFields,
        parseWarnings: warning ? [warning] : [],
        classification: existingEntry?.imported ? 'matched' : 'missing',
        matchedExistingId: existingEntry?.matchedExistingId,
        matchSignals: existingEntry?.matchSignals || [],
        matchConfidence: existingEntry?.matchConfidence || 0,
        metadataDeltas: existingEntry?.metadataDeltas || [],
        approvedForImport: existingEntry?.approvedForImport ?? false,
        imported: existingEntry?.imported ?? false,
        importedAt: existingEntry?.importedAt ?? null,
        wikiPageType:
          pageAnalysis?.classification ||
          (hydrated.isWikiLoaded ? 'confirmed_card' : existingEntry?.wikiPageType),
        pageTypeReason: pageAnalysis?.reason || existingEntry?.pageTypeReason,
      };
    }

    for (const childCode of routedChildSetCodes) {
      const child = state.sets[childCode];
      if (child) {
        child.scanStatus = 'completed';
        child.lastScanAt = new Date().toISOString();
        child.lastError = null;
        state.failedSetCodes = state.failedSetCodes.filter((c) => c !== childCode);
        state.pendingSetCodes = state.pendingSetCodes.filter((c) => c !== childCode);
        upsertStoredSetMetadata(child);
      }
    }

    setRec.scanStatus = 'completed';
    setRec.lastScanAt = new Date().toISOString();
    setRec.lastError = null;
    setRec.totalCardsInSet = Math.max(setRec.totalCardsInSet || 0, childCardSpecs.length);
    state.failedSetCodes = state.failedSetCodes.filter(
      (c) => c !== canonicalCode && c !== rawSetInput
    );
    state.pendingSetCodes = state.pendingSetCodes.filter(
      (c) => c !== canonicalCode && c !== rawSetInput
    );
    upsertStoredSetMetadata(setRec);

    compareCatalogWithWiki(deps);
    return {
      set: state.sets[canonicalCode],
      discoveredCount: childCardSpecs.length,
      warnings,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Set scan failed';
    setRec.scanStatus = 'failed';
    setRec.lastScanAt = new Date().toISOString();
    setRec.lastError = msg;
    state.pendingSetCodes = state.pendingSetCodes.filter((c) => c !== canonicalCode);
    if (!state.failedSetCodes.includes(canonicalCode)) {
      state.failedSetCodes.push(canonicalCode);
    }
    state.errorLogs.push({
      setCode: canonicalCode,
      page: setRec.wikiTitle,
      message: msg,
      timestamp: new Date().toISOString(),
    });
    state.errorLogs = state.errorLogs.slice(-200);
    saveCatalogScanState(state, deps?.stateFilePath);
    throw err;
  } finally {
    state.currentSetCode = null;
    saveCatalogScanState(state, deps?.stateFilePath);
  }
}

const PROMO_SPECIAL_COLLECTION_TYPES = new Set<SourceCollectionType>([
  'px_series',
  'promo_list',
  'campaign',
  'event_prize',
  'collab_promo',
]);

export async function runCatalogScanBatch(
  options: {
    mode: 'all' | 'resume' | 'retry_failed';
    scope?: 'all' | 'promo_special';
    setCodes?: string[];
    maxSetsPerRun?: number;
  },
  deps?: CatalogDependencies
): Promise<{
  overview: CatalogOverviewSummary;
  processedSets: string[];
  failedSets: string[];
}> {
  if (scanMutex) {
    throw new Error('A catalog scan job is already running');
  }
  scanMutex = true;

  const state = getActiveCatalogState(deps?.stateFilePath);
  try {
    if (options.mode === 'all' || Object.keys(state.sets).length === 0) {
      await discoverAllWikiSets(deps);
    }

    const collapsedLegacyCount = consolidateDuplicatePromoHubs(state);

    const scopeIsPromo = options.scope === 'promo_special';
    const matchesScope = (s: DiscoveredSetRecord) =>
      !scopeIsPromo ||
      PROMO_SPECIAL_COLLECTION_TYPES.has(classifySetSourceCollection(s)) ||
      s.category === 'Promo';

    let queue: string[] = [];
    if (options.setCodes && options.setCodes.length > 0) {
      queue = Array.from(
        new Set(
          options.setCodes
            .map((s) => {
              const raw = s.trim().toUpperCase();
              return state.sets[raw] ? raw : resolveLegacyPromoHubAlias(raw) || raw;
            })
            .filter((s) => Boolean(state.sets[s]))
        )
      );
    } else if (options.mode === 'retry_failed') {
      queue = Array.from(
        new Set([
          ...state.failedSetCodes.filter((c) => !state.sets[c] || matchesScope(state.sets[c])),
          ...Object.values(state.sets)
            .filter((s) => s.scanStatus === 'failed' && matchesScope(s))
            .map((s) => s.setCode),
        ])
      );
    } else if (options.mode === 'resume') {
      const savedPending = state.pendingSetCodes.filter(
        (c) => state.sets[c] && state.sets[c].scanStatus !== 'completed' && matchesScope(state.sets[c])
      );
      const allPendingInScope = Object.values(state.sets)
        .filter((s) => s.scanStatus === 'pending' && matchesScope(s))
        .map((s) => s.setCode);
      queue = Array.from(new Set([...savedPending, ...allPendingInScope]));
    } else {
      queue = Object.values(state.sets)
        .filter(
          (s) =>
            matchesScope(s) &&
            (options.mode === 'all' ? (scopeIsPromo ? s.scanStatus !== 'completed' : true) : s.scanStatus === 'pending')
        )
        .map((s) => s.setCode);
      if (scopeIsPromo && queue.length === 0 && options.mode === 'all') {
        queue = Object.values(state.sets)
          .filter(matchesScope)
          .map((s) => s.setCode);
      }
    }

    if (scopeIsPromo && queue.length > 1) {
      const promoPriority = (setCode: string): number => {
        const s = state.sets[setCode];
        if (!s) return 99;
        const t = classifySetSourceCollection(s);
        if (t === 'px_series') return 0;
        if (t === 'promo_list') return 1;
        if (t === 'campaign') return 2;
        if (t === 'event_prize') return 3;
        if (t === 'collab_promo') return 4;
        return 5;
      };
      queue.sort((a, b) => promoPriority(a) - promoPriority(b));
    }

    const otherPendingOutsideScope = scopeIsPromo
      ? Object.values(state.sets)
          .filter((s) => s.scanStatus === 'pending' && !matchesScope(s))
          .map((s) => s.setCode)
      : [];

    const completedSetsInStore = Object.values(state.sets).filter(
      (s) => s.scanStatus === 'completed'
    ).length;

    if (options.mode === 'resume' && queue.length === 0) {
      state.pendingSetCodes = otherPendingOutsideScope;
      state.totalSetsToScan = Object.keys(state.sets).length;
      state.scannedSetsCount = completedSetsInStore;
      state.jobStatus = state.pendingSetCodes.length > 0 ? 'paused' : 'completed';
      if (state.jobStatus === 'completed' && !state.completedAt) {
        state.completedAt = new Date().toISOString();
      }
      if (collapsedLegacyCount > 0 || state.pendingSetCodes.length === 0) {
        saveCatalogScanState(state, deps?.stateFilePath);
      }
      return {
        overview: getCatalogOverview(deps),
        processedSets: [],
        failedSets: [],
      };
    }

    state.jobStatus = 'running';
    if (!state.startedAt || options.mode === 'all') {
      state.startedAt = new Date().toISOString();
      state.completedAt = null;
    }
    state.pendingSetCodes = Array.from(new Set([...queue, ...otherPendingOutsideScope]));
    if (options.mode === 'all') {
      state.scannedSetsCount = 0;
      state.totalSetsToScan = queue.length;
    } else if (options.mode === 'resume') {
      state.scannedSetsCount = completedSetsInStore;
      state.totalSetsToScan = Object.keys(state.sets).length;
    } else {
      state.totalSetsToScan = queue.length;
    }
    saveCatalogScanState(state, deps?.stateFilePath);

    const limit =
      typeof options.maxSetsPerRun === 'number' && options.maxSetsPerRun > 0
        ? Math.min(queue.length, options.maxSetsPerRun)
        : queue.length;
    const toProcess = queue.slice(0, limit);
    const processedSets: string[] = [];
    const failedSets: string[] = [];

    for (const code of toProcess) {
      try {
        await scanWikiSetByCode(code, deps);
        processedSets.push(code);
        state.scannedSetsCount = Object.values(state.sets).filter(
          (s) => s.scanStatus === 'completed'
        ).length;
      } catch {
        failedSets.push(code);
      }
      saveCatalogScanState(state, deps?.stateFilePath);
    }

    const processedOrFailedSet = new Set([...processedSets, ...failedSets]);
    const remainingQueue = queue.filter(
      (c) => !processedOrFailedSet.has(c) && state.sets[c]?.scanStatus === 'pending'
    );
    const remainingOtherPending = state.pendingSetCodes.filter(
      (c) =>
        !processedOrFailedSet.has(c) &&
        !remainingQueue.includes(c) &&
        state.sets[c]?.scanStatus === 'pending'
    );
    state.pendingSetCodes = [...remainingQueue, ...remainingOtherPending];
    if (options.mode === 'resume' || options.mode === 'all') {
      state.totalSetsToScan = Object.keys(state.sets).length;
      state.scannedSetsCount = Object.values(state.sets).filter(
        (s) => s.scanStatus === 'completed'
      ).length;
    }
    state.jobStatus = state.pendingSetCodes.length > 0 ? 'paused' : 'completed';
    if (state.jobStatus === 'completed') {
      state.completedAt = new Date().toISOString();
    }
    saveCatalogScanState(state, deps?.stateFilePath);

    return {
      overview: getCatalogOverview(deps),
      processedSets,
      failedSets,
    };
  } finally {
    scanMutex = false;
  }
}

export function setDiscoveredCardApproval(
  discoveryKey: string,
  approved: boolean,
  deps?: CatalogDependencies
): DiscoveredCardEntry | null {
  const state = getActiveCatalogState(deps?.stateFilePath);
  const entry = state.discoveredCards[discoveryKey];
  if (!entry) return null;
  entry.approvedForImport = approved;
  saveCatalogScanState(state, deps?.stateFilePath);
  return entry;
}

export function validateCatalogImport(
  options?: {
    discoveryKeys?: string[];
    setCodes?: string[];
    includeMissing?: boolean;
    includeApprovedUpdates?: boolean;
  },
  deps?: CatalogDependencies
): ImportValidationReport {
  const state = getActiveCatalogState(deps?.stateFilePath);
  const includeMissing = options?.includeMissing ?? true;
  const includeApprovedUpdates = options?.includeApprovedUpdates ?? true;
  const scopedSetCodes = options?.setCodes?.length
    ? new Set(options.setCodes.map((s) => normalizeSetCode(s)))
    : null;

  let candidates = options?.discoveryKeys?.length
    ? options.discoveryKeys
        .map((k) => state.discoveredCards[k])
        .filter((e): e is DiscoveredCardEntry => Boolean(e))
    : Object.values(state.discoveredCards);

  if (scopedSetCodes) {
    candidates = candidates.filter(
      (e) =>
        scopedSetCodes.has(normalizeSetCode(e.sourceSetCode)) ||
        scopedSetCodes.has(normalizeSetCode(e.card?.setCode))
    );
  }

  const selectedKeys: string[] = [];
  const selectedSetCodes = new Set<string>();
  const warnings: string[] = [];
  const rejectedCards: RejectedCatalogCard[] = [];
  let willAddCards = 0;
  let willUpdateMetadata = 0;
  let skippedUncertain = 0;
  let skippedDuplicates = 0;
  let skippedAlreadyImported = 0;
  let confirmedDuplicatesCount = 0;
  let skippedInvalid = 0;
  let manualMappingsProtected = 0;

  for (const entry of candidates) {
    if (entry.excludedAsNonCard) {
      continue;
    }
    if (entry.imported) {
      skippedAlreadyImported++;
      confirmedDuplicatesCount++;
      continue;
    }

    const explicitListProvided = Boolean(options?.discoveryKeys?.length);
    const hasManualMapping = Boolean(getManualWikiMapping(entry.card));
    if (hasManualMapping) manualMappingsProtected++;

    const buildRejection = (
      reason: string,
      diagnosticCategory: RejectionDiagnosticCategory,
      recoverable: boolean,
      recommendedAction: string,
      missingFields: string[] = []
    ): RejectedCatalogCard => ({
      discoveryKey: entry.discoveryKey,
      cardNumber: entry.card.cardNumber,
      name: entry.card.name,
      wikiTitle: entry.sourceWikiTitle,
      originalSetCode: entry.originalSetCode || entry.sourceSetCode,
      normalizedSetCode: normalizeSetCode(entry.card.setCode || entry.sourceSetCode),
      reason,
      diagnosticCategory,
      recoverable,
      recommendedAction,
      missingFields,
      duplicateMatch: entry.matchedExistingId,
      classification: entry.classification,
      wikiPageType: entry.wikiPageType,
      matchConfidence: entry.matchConfidence,
    });

    if (entry.classification === 'matched') {
      confirmedDuplicatesCount++;
      if (!explicitListProvided && !entry.approvedForImport) {
        continue;
      }
    }

    if (entry.classification === 'potential_duplicate' && !entry.approvedForImport) {
      skippedDuplicates++;
      const hasMatchedExisting = Boolean(entry.matchedExistingId);
      rejectedCards.push(
        buildRejection(
          `Potential duplicate (${entry.matchSignals.join(', ') || 'ambiguous match'})`,
          hasMatchedExisting ? 'confirmed_duplicate' : 'insufficient_identifying_info',
          true,
          hasMatchedExisting
            ? 'Click Reprocess & Retry Recoverable to reconcile duplicate hub/promo aliases, or approve in Review Queue if this is a distinct printing.'
            : 'Review duplicate card number collision in Review Queue or run Reprocess & Retry Recoverable.'
        )
      );
      continue;
    }
    if (entry.classification === 'uncertain' && !entry.approvedForImport) {
      skippedUncertain++;
      rejectedCards.push(
        buildRejection(
          `Uncertain match (${entry.matchSignals.join(', ') || 'ambiguous match'}, confidence ${entry.matchConfidence}%)`,
          'insufficient_identifying_info',
          true,
          'Run Re-evaluate Needs Review to verify prefix/card identity, or approve manually in Review Queue.'
        )
      );
      continue;
    }

    const checkEntrySafety = (): RejectedCatalogCard | null => {
      const targetTitle = entry.sourceWikiTitle || entry.card.wikiTitle || entry.card.name;
      if (
        entry.wikiPageType === 'confirmed_set_or_product' ||
        entry.wikiPageType === 'confirmed_card_list'
      ) {
        return buildRejection(
          entry.pageTypeReason ||
            `Set/list Wiki page "${targetTitle}" cannot be imported as a single card`,
          'invalid_or_unsafe',
          true,
          'Click Reprocess & Retry Recoverable to extract child cards from this set/list page and remove the stub.'
        );
      }

      if (
        entry.wikiPageType === 'confirmed_non_card' ||
        isStrictSystemWikiTitle(targetTitle) ||
        isLikelyNonCardWikiTitle(targetTitle)
      ) {
        return buildRejection(
          entry.pageTypeReason ||
            `Confirmed non-card Wiki article "${targetTitle}" excluded from card import`,
          'invalid_or_unsafe',
          true,
          'Click Reprocess & Retry Recoverable to follow any card hatnote or exclude non-card articles cleanly.'
        );
      }

      const missingReq: string[] = [];
      if (!entry.card.id?.trim()) missingReq.push('id');
      if (!entry.card.cardNumber?.trim()) missingReq.push('cardNumber');
      if (!entry.card.name?.trim() && !entry.card.jpName?.trim()) missingReq.push('name');
      if (!entry.card.setCode?.trim()) missingReq.push('setCode');
      if (missingReq.length > 0) {
        return buildRejection(
          `Missing required identifier field(s): ${missingReq.join(', ')}`,
          'insufficient_identifying_info',
          false,
          'Verify card page on Battle Spirits Wiki has name, card number, and set.',
          missingReq
        );
      }

      if (!/^[a-zA-Z0-9_-]{1,128}$/.test(entry.card.id)) {
        return buildRejection(
          `Unsupported or unsafe document ID "${entry.card.id}"`,
          'unsupported_identifier',
          true,
          'Click Reprocess & Retry Recoverable to regenerate a normalized document ID.'
        );
      }

      // Only reject uncertain_needs_review when card lacks a real non-synthetic cardNumber
      // (valid cards from verified set tables with incomplete optional fields are allowed to import safely).
      const hasSyntheticNumber = isSyntheticCardNumber(entry.card.cardNumber);
      if (
        hasSyntheticNumber &&
        (entry.wikiPageType === 'uncertain_needs_review' || entry.card.needsManualReview)
      ) {
        return buildRejection(
          entry.pageTypeReason ||
            `Unverified synthetic stub "${targetTitle}" needs multi-signal classification check`,
          'insufficient_identifying_info',
          true,
          'Click Reprocess & Retry Recoverable to fetch and classify this Wiki page (set page, hatnote card link, or non-card exclusion).'
        );
      }

      if (entry.card.name.trim().length > 200) {
        return buildRejection(
          'Card name exceeds maximum allowed length (200 chars)',
          'invalid_or_unsafe',
          true,
          'Reprocess to sanitize oversized title metadata.'
        );
      }

      const safeguardViolation = checkImportSafeguards(entry);
      if (safeguardViolation) {
        return buildRejection(
          safeguardViolation,
          'invalid_or_unsafe',
          false,
          'Fix provenance, artwork verification, or duplicate set associations before importing.'
        );
      }
      return null;
    };

    // P6.7.24.16: OFFICIAL_EN_EFFECT_FALSELY_CLAIMED and OFFICIAL_EN_NAME_FALSELY_CLAIMED are now
    // strictly enforced in the runtime import gate after non-destructive Wiki hydration preserves them.
    const STRICT_PROVENANCE_ERROR_CODES = new Set([
      'COMMUNITY_LABELED_OFFICIAL',
      'COMMUNITY_LANGUAGE_MISMATCH',
      'OFFICIAL_JP_LANGUAGE_MISMATCH',
      'OFFICIAL_EN_LANGUAGE_MISMATCH',
      'OFFICIAL_EN_EFFECT_FALSELY_CLAIMED',
      'OFFICIAL_EN_NAME_FALSELY_CLAIMED',
      'OFFICIAL_EN_NOT_RELEASED',
      'JP_NAME_OVERWRITTEN',
      'JP_EFFECTS_OVERWRITTEN',
      'JP_FLAVOR_OVERWRITTEN',
      'DISPLAY_NAME_EMPTY',
    ]);

    const checkImportSafeguards = (targetEntry: DiscoveredCardEntry): string | null => {
      if (Array.isArray(targetEntry.card.associatedSetCodes)) {
        const upper = targetEntry.card.associatedSetCodes.map((s) => String(s || '').trim().toUpperCase());
        if (new Set(upper).size !== upper.length) {
          return `[DUPLICATE_REPRINT_ASSOCIATION] Duplicate values in associatedSetCodes: [${targetEntry.card.associatedSetCodes.join(', ')}]`;
        }
      }
      const honesty = validateVerificationHonesty(targetEntry.card);
      const hardHonesty = honesty.errors.filter((e) => {
        if (e.code === 'COMPLETION_CONTRADICTS_UNAVAILABLE' && isAuthorizedLegacyCompleteUnavailable(targetEntry.card)) {
          return false;
        }
        if (e.code === 'ILLUSTRATOR_STATUS_CONTRADICTION' && isAuthorizedLegacyPb39Illustrator(targetEntry.card)) {
          return false;
        }
        return true;
      });
      if (hardHonesty.length > 0) {
        return `[${hardHonesty[0].code}] ${hardHonesty[0].message}`;
      }
      const previousCard = targetEntry.matchedExistingId
        ? state.importedCards[targetEntry.matchedExistingId]
        : undefined;
      const prov = validateTranslationProvenance(targetEntry.card, { previousCard });
      const hardProv = prov.errors.filter((e) => {
        if (STRICT_PROVENANCE_ERROR_CODES.has(e.code)) return true;
        if (
          (e.code === 'MISSING_EFFECT_LANGUAGE' || e.code === 'MISSING_EFFECT_PROVENANCE') &&
          Boolean(targetEntry.card.isWikiLoaded)
        ) {
          return true;
        }
        return false;
      });
      if (hardProv.length > 0) {
        return `[${hardProv[0].code}] ${hardProv[0].message}`;
      }
      return null;
    };

    if (entry.classification === 'missing') {
      if (!includeMissing && !explicitListProvided && !entry.approvedForImport) continue;
      const rejection = checkEntrySafety();
      if (rejection) {
        skippedInvalid++;
        warnings.push(`${rejection.reason}: ${entry.discoveryKey}`);
        rejectedCards.push(rejection);
        continue;
      }
      willAddCards++;
      selectedKeys.push(entry.discoveryKey);
      selectedSetCodes.add(entry.sourceSetCode);
    } else if (entry.classification === 'updated_metadata') {
      if ((includeApprovedUpdates && entry.approvedForImport) || explicitListProvided) {
        const safeguardViolation = checkImportSafeguards(entry);
        if (safeguardViolation) {
          skippedInvalid++;
          warnings.push(`${safeguardViolation}: ${entry.discoveryKey}`);
          rejectedCards.push(
            buildRejection(
              safeguardViolation,
              'invalid_or_unsafe',
              false,
              'Fix provenance, artwork verification, or duplicate set associations before applying metadata update.'
            )
          );
          continue;
        }
        willUpdateMetadata++;
        selectedKeys.push(entry.discoveryKey);
        selectedSetCodes.add(entry.sourceSetCode);
      }
    } else if (entry.approvedForImport) {
      const rejection = checkEntrySafety();
      if (rejection) {
        skippedInvalid++;
        warnings.push(`${rejection.reason}: ${entry.discoveryKey}`);
        rejectedCards.push(rejection);
        continue;
      }
      willAddCards++;
      selectedKeys.push(entry.discoveryKey);
      selectedSetCodes.add(entry.sourceSetCode);
    }
  }

  let willAddSets = 0;
  for (const code of selectedSetCodes) {
    const s = state.sets[code];
    if (s && !s.inBsDatabase) willAddSets++;
  }

  const baselineCards = selectedKeys.length > 0 ? getBaselineBsDatabaseCards(deps) : [];
  const baselineIdSet = new Set(baselineCards.map((c) => c.id));
  const seenPlannedIds = new Set<string>([
    ...baselineIdSet,
    ...Object.keys(state.importedCards),
  ]);
  const scopedTargetSetCodes = new Set<string>();
  const scopedSetIdSet = new Set<string>();
  const scopedCardIdSet = new Set<string>();
  const plannedSignatures = new Set<string>();
  const validDocIdRe = /^[a-zA-Z0-9_-]{1,128}$/;

  const addSetVariants = (rawCode: unknown, isTarget: boolean) => {
    const trimmed = String(rawCode || '').trim();
    if (!trimmed) return;
    const normalized = normalizeSetCode(trimmed);
    const candidatesToAdd = Array.from(
      new Set([trimmed, normalized, sanitizeCatalogSetCodeId(trimmed), sanitizeCatalogSetCodeId(normalized)])
    ).filter(Boolean);
    for (const candidate of candidatesToAdd) {
      if (validDocIdRe.test(candidate)) {
        scopedSetIdSet.add(candidate);
        if (isTarget) scopedTargetSetCodes.add(candidate);
      }
    }
  };

  for (const rawTargetCode of options?.setCodes || []) {
    addSetVariants(rawTargetCode, true);
  }
  for (const code of selectedSetCodes) {
    addSetVariants(code, true);
  }

  for (const key of selectedKeys) {
    const entry = state.discoveredCards[key];
    if (!entry) continue;
    addSetVariants(entry.card.setCode, false);
    addSetVariants(entry.sourceSetCode, false);

    if (entry.matchedExistingId) {
      const safeMatched = sanitizeCatalogDocumentId(entry.matchedExistingId, entry.discoveryKey);
      if (validDocIdRe.test(safeMatched)) scopedCardIdSet.add(safeMatched);
      if (validDocIdRe.test(entry.matchedExistingId)) {
        scopedCardIdSet.add(entry.matchedExistingId);
      }
    }

    const fallbackSeed = `${entry.card.setCode || 'card'}-${entry.card.cardNumber || 'unknown'}`;
    const baseCandidateId = sanitizeCatalogDocumentId(
      entry.card.id || fallbackSeed,
      entry.discoveryKey
    );
    const sanitizedFallback = sanitizeCatalogDocumentId(fallbackSeed, entry.discoveryKey);
    for (const variant of [entry.card.id, baseCandidateId, sanitizedFallback]) {
      if (variant && validDocIdRe.test(variant)) {
        scopedCardIdSet.add(variant);
      }
    }
    if (seenPlannedIds.has(baseCandidateId)) {
      const suffix = crypto
        .createHash('sha1')
        .update(entry.discoveryKey)
        .digest('hex')
        .slice(0, 6);
      const suffixedId = sanitizeCatalogDocumentId(`${baseCandidateId}-${suffix}`, entry.discoveryKey);
      if (validDocIdRe.test(suffixedId)) {
        scopedCardIdSet.add(suffixedId);
        seenPlannedIds.add(suffixedId);
      }
    } else if (validDocIdRe.test(baseCandidateId)) {
      seenPlannedIds.add(baseCandidateId);
    }

    const sig = `${normalizeSetCode(
      entry.card.setCode || entry.sourceSetCode
    )}|${normalizeCardNumForCompare(entry.card.cardNumber)}|${
      entry.card.isRevival ? 'rv' : 'orig'
    }`;
    plannedSignatures.add(sig);
  }

  if (plannedSignatures.size > 0) {
    for (const peer of Object.values(state.discoveredCards)) {
      if (peer.imported || peer.excludedAsNonCard) continue;
      const peerSig = `${normalizeSetCode(
        peer.card?.setCode || peer.sourceSetCode
      )}|${normalizeCardNumForCompare(peer.card?.cardNumber)}|${
        peer.card?.isRevival ? 'rv' : 'orig'
      }`;
      if (plannedSignatures.has(peerSig)) {
        addSetVariants(peer.sourceSetCode, false);
        if (peer.card?.setCode) addSetVariants(peer.card.setCode, false);
      }
    }
  }

  return {
    valid: warnings.length === 0 || selectedKeys.length > 0,
    willAddSets,
    willAddCards,
    willUpdateMetadata,
    skippedUncertain,
    skippedDuplicates,
    skippedAlreadyImported,
    confirmedDuplicatesCount,
    skippedInvalid,
    manualMappingsProtected,
    warnings,
    selectedKeys,
    rejectedCards,
    plannedScope: {
      targetSetCodes: Array.from(scopedTargetSetCodes).sort((a, b) => a.localeCompare(b)),
      setCodes: Array.from(scopedSetIdSet).sort((a, b) => a.localeCompare(b)),
      cardIds: Array.from(scopedCardIdSet).sort((a, b) => a.localeCompare(b)),
    },
  };
}

export function recalculateSetCountersFromMemory(state: CatalogScanState): void {
  for (const s of Object.values(state.sets)) {
    s.discoveredCount = 0;
    s.existingCount = 0;
    s.missingCount = 0;
    s.updatedCount = 0;
    s.uncertainCount = 0;
    s.duplicateCount = 0;
    s.incompleteCount = 0;
    s.missingArtworkCount = 0;
  }
  for (const entry of Object.values(state.discoveredCards)) {
    if (entry.excludedAsNonCard) continue;
    const setRec = state.sets[entry.sourceSetCode];
    if (!setRec) continue;
    setRec.discoveredCount++;
    if (entry.classification === 'matched') setRec.existingCount++;
    else if (entry.classification === 'missing') setRec.missingCount++;
    else if (entry.classification === 'updated_metadata') {
      setRec.existingCount++;
      setRec.updatedCount++;
    } else if (entry.classification === 'uncertain') setRec.uncertainCount++;
    else if (entry.classification === 'potential_duplicate') setRec.duplicateCount++;

    if (entry.incompleteFields.length > 0) setRec.incompleteCount++;
    if (!entry.hasArtworkHint) setRec.missingArtworkCount++;
  }
}

export function computeRuntimeDocumentSha256(docData: Record<string, unknown>): string {
  return crypto.createHash('sha256').update(canonicalJsonStringify(docData)).digest('hex');
}

function normalizeScopeIdsSync(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    const clean = typeof val === 'string' ? val.trim() : '';
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function assertValidRuntimeImportProvenance(options?: {
  initiatedByUid?: string;
  backupId?: string;
  backupSha256?: string;
  requireVerifiedBackup?: boolean;
  verifiedBackupBundle?: CatalogBackupBundle;
  projectId?: string;
  databaseId?: string;
}): {
  initiatedByUid: string;
  backupId: string;
  backupSha256: string;
  bundle: CatalogBackupBundle;
  projectId: string;
  databaseId: string;
} {
  const rawUid = String(options?.initiatedByUid || '').trim();
  if (!rawUid || rawUid === 'system' || !isValidCatalogDocId(rawUid)) {
    throw new Error(
      'Import refused: authenticated administrator UID (initiatedByUid) is required.'
    );
  }

  const cleanBackupId = String(options?.backupId || '').trim();
  const cleanBackupSha = String(options?.backupSha256 || '').trim().toLowerCase();
  if (!cleanBackupId || !isValidCatalogDocId(cleanBackupId) || !/^[a-f0-9]{64}$/i.test(cleanBackupSha)) {
    throw new Error(
      'Import refused: valid backupId and 64-character SHA-256 backupSha256 provenance are required.'
    );
  }

  const bundle = options?.verifiedBackupBundle;
  if (!bundle) {
    throw new Error(
      `Import refused: verified pre-import backup bundle "${cleanBackupId}" is required.`
    );
  }
  if (bundle.schemaVersion !== CATALOG_BACKUP_SCHEMA_VERSION) {
    throw new Error(
      `Import refused: unsupported backup schemaVersion "${String(bundle.schemaVersion)}".`
    );
  }
  if (bundle.source !== 'runtime_overlay' || bundle.status !== 'complete') {
    throw new Error(
      'Import refused: pre-import backup must be a complete runtime_overlay backup.'
    );
  }
  if (
    !bundle.collectionStates?.catalogSets?.complete ||
    !bundle.collectionStates?.catalogCards?.complete
  ) {
    throw new Error('Import refused: pre-import backup collections are marked incomplete.');
  }

  const expectedProjectId = options?.projectId || DEFAULT_RUNTIME_PROJECT_ID;
  const expectedDatabaseId = options?.databaseId || DEFAULT_RUNTIME_DATABASE_ID;
  if (bundle.projectId !== expectedProjectId) {
    throw new Error(
      `Import refused: backup projectId mismatch (expected "${expectedProjectId}", got "${bundle.projectId}").`
    );
  }
  if (bundle.databaseId !== expectedDatabaseId) {
    throw new Error(
      `Import refused: backup databaseId mismatch (expected "${expectedDatabaseId}", got "${bundle.databaseId}").`
    );
  }

  if (
    bundle.backupId !== cleanBackupId ||
    bundle.manifest?.payloadSha256?.toLowerCase() !== cleanBackupSha
  ) {
    throw new Error(
      'Import refused: provided backupId/backupSha256 does not match verified backup bundle.'
    );
  }

  const safeSets = (Array.isArray(bundle.collections?.catalogSets) ? bundle.collections.catalogSets : [])
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((r) => ({
      id: String(r.id),
      documentPath: String(r.documentPath),
      data: normalizeForDeterministicJson(r.data) as Record<string, unknown>,
    }));
  const safeCards = (Array.isArray(bundle.collections?.catalogCards) ? bundle.collections.catalogCards : [])
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((r) => ({
      id: String(r.id),
      documentPath: String(r.documentPath),
      data: normalizeForDeterministicJson(r.data) as Record<string, unknown>,
    }));

  const hashPayload: Record<string, unknown> = {
    schemaVersion: CATALOG_BACKUP_SCHEMA_VERSION,
    projectId: bundle.projectId,
    databaseId: bundle.databaseId,
    source: bundle.source,
    status: bundle.status,
    collections: {
      catalogSets: safeSets,
      catalogCards: safeCards,
    },
  };
  if (bundle.backupMode === 'targeted' || bundle.scope !== undefined) {
    const scope: CatalogBackupScope | null = bundle.scope
      ? {
          targetSetCodes: normalizeScopeIdsSync(bundle.scope.targetSetCodes),
          inspectedSetIds: normalizeScopeIdsSync(bundle.scope.inspectedSetIds),
          inspectedCardIds: normalizeScopeIdsSync(bundle.scope.inspectedCardIds),
        }
      : null;
    hashPayload.backupMode = bundle.backupMode || 'targeted';
    hashPayload.scope = scope;
  }
  const recomputedSha256 = crypto
    .createHash('sha256')
    .update(canonicalJsonStringify(hashPayload))
    .digest('hex');
  if (recomputedSha256 !== cleanBackupSha) {
    throw new Error(
      'Import refused: pre-import backup bundle SHA-256 integrity verification failed.'
    );
  }

  return {
    initiatedByUid: rawUid,
    backupId: cleanBackupId,
    backupSha256: cleanBackupSha,
    bundle,
    projectId: expectedProjectId,
    databaseId: expectedDatabaseId,
  };
}

const preMutationVerifiedBundles = new WeakMap<
  CatalogBackupBundle,
  { preExistingSetCodes: Set<string>; preExistingCardIds: Set<string> }
>();

export function verifyAndTrackPreMutationBackupScope(
  state: CatalogScanState,
  provenance: ReturnType<typeof assertValidRuntimeImportProvenance>,
  filter?: { setCodes?: string[] }
): () => void {
  const { bundle, backupId } = provenance;
  if (preMutationVerifiedBundles.has(bundle)) {
    return () => {};
  }
  const scopedSetFilter =
    filter?.setCodes && filter.setCodes.length > 0
      ? new Set(filter.setCodes.map((s) => normalizeSetCode(s)))
      : null;
  const backupSetsMap = new Map(bundle.collections.catalogSets.map((s) => [s.id, s.data]));
  const backupCardsMap = new Map(bundle.collections.catalogCards.map((c) => [c.id, c.data]));

  for (const [setCode, currentSet] of Object.entries(state.sets)) {
    if (scopedSetFilter && !scopedSetFilter.has(normalizeSetCode(setCode))) continue;
    const backupSet = backupSetsMap.get(setCode);
    if (
      !backupSet ||
      computeRuntimeDocumentSha256(currentSet as unknown as Record<string, unknown>) !==
        computeRuntimeDocumentSha256(backupSet)
    ) {
      throw new Error(
        `Import refused: backup "${backupId}" is stale for preexisting set "${setCode}". Create a fresh runtime backup before importing.`
      );
    }
  }

  for (const [cardId, currentCard] of Object.entries(state.importedCards)) {
    if (scopedSetFilter && !scopedSetFilter.has(normalizeSetCode(currentCard.setCode))) continue;
    const backupCard = backupCardsMap.get(cardId);
    if (
      !backupCard ||
      computeRuntimeDocumentSha256(currentCard as unknown as Record<string, unknown>) !==
        computeRuntimeDocumentSha256(backupCard)
    ) {
      throw new Error(
        `Import refused: backup "${backupId}" is stale for preexisting card "${cardId}". Create a fresh runtime backup before importing.`
      );
    }
  }

  preMutationVerifiedBundles.set(bundle, {
    preExistingSetCodes: new Set(Object.keys(state.sets)),
    preExistingCardIds: new Set(Object.keys(state.importedCards)),
  });

  return () => {
    preMutationVerifiedBundles.delete(bundle);
  };
}

/**
 * Idempotent, non-destructive, resumable batch import of verified missing cards & approved metadata updates.
 * Never deletes existing cards, never merges unapproved uncertain matches, and never overwrites ManualWikiMapping.
 */
export function executeCatalogImport(
  options?: {
    discoveryKeys?: string[];
    setCodes?: string[];
    includeMissing?: boolean;
    includeApprovedUpdates?: boolean;
    batchSize?: number;
    cursor?: string | null;
    initiatedByUid?: string;
    initiatedByEmail?: string;
    backupId?: string;
    backupSha256?: string;
    requireVerifiedBackup?: boolean;
    verifiedBackupBundle?: CatalogBackupBundle;
    projectId?: string;
    databaseId?: string;
    roundIndex?: number;
    previousBatchId?: string;
    /** Explicit opt-in required to skip invalid entries and commit the remaining valid batch. Defaults to false (atomic batch rejection). */
    allowPartialImport?: boolean;
  },
  deps?: CatalogDependencies
): ImportExecutionResult {
  if (importMutex) {
    throw new Error('Catalog import is already running. Wait for the current import to finish.');
  }
  importMutex = true;
  try {
  const provenance = assertValidRuntimeImportProvenance(options);
  const resolvedStatePath = resolveStateFilePath(deps?.stateFilePath);
  const state = getActiveCatalogState(resolvedStatePath);
  const validation = validateCatalogImport(options, deps);

  // P6.7.24.16: Default to atomic batch rejection if ANY candidate record failed safeguard/safety checks.
  const safeguardRejections = validation.rejectedCards.filter(
    (r) => r.diagnosticCategory === 'invalid_or_unsafe'
  );
  if (safeguardRejections.length > 0 && !options?.allowPartialImport) {
    throw new ImportSafeguardError(
      'executeCatalogImport',
      safeguardRejections.map((r) => ({
        code: 'IMPORT_BATCH_SAFEGUARD_VIOLATION',
        target: r.discoveryKey || r.cardNumber || r.name,
        message: r.reason,
      }))
    );
  }

  const existingCards = getBaselineBsDatabaseCards(deps);
  const existingById = new Map(existingCards.map((c) => [c.id, c]));

  const sortedSelectedKeys = validation.selectedKeys
    .slice()
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const totalEligible = sortedSelectedKeys.length;
  let keysToProcess = sortedSelectedKeys;
  if (options?.cursor) {
    const startIdx = sortedSelectedKeys.findIndex((k) => k > options.cursor!);
    keysToProcess = startIdx >= 0 ? sortedSelectedKeys.slice(startIdx) : [];
  }
  const hasBatchCap =
    typeof options?.batchSize === 'number' &&
    Number.isFinite(options.batchSize) &&
    options.batchSize > 0;
  const effectiveBatchSize = hasBatchCap ? Math.floor(options!.batchSize!) : keysToProcess.length;
  const batchKeys = hasBatchCap ? keysToProcess.slice(0, effectiveBatchSize) : keysToProcess;
  const remainingAfterSlice = Math.max(0, keysToProcess.length - batchKeys.length);
  const nextCursor =
    remainingAfterSlice > 0 && batchKeys.length > 0
      ? batchKeys[batchKeys.length - 1]
      : null;

  const bundle = provenance.bundle;
  if (bundle.backupMode === 'targeted') {
    const scopedSets = new Set(bundle.scope?.inspectedSetIds || []);
    const scopedCards = new Set(bundle.scope?.inspectedCardIds || []);
    const missingSets = (validation.plannedScope?.setCodes || []).filter((s) => !scopedSets.has(s));
    const missingCards = (validation.plannedScope?.cardIds || []).filter((c) => !scopedCards.has(c));
    if (missingSets.length > 0 || missingCards.length > 0) {
      throw new Error(
        `Import refused: target documents fall outside signed targeted backup scope (${[
          ...missingSets,
          ...missingCards,
        ]
          .slice(0, 5)
          .join(', ')}).`
      );
    }
  }
  const backupSetsMap = new Map(bundle.collections.catalogSets.map((s) => [s.id, s.data]));
  const backupCardsMap = new Map(bundle.collections.catalogCards.map((c) => [c.id, c.data]));
  const preMutationVerified = preMutationVerifiedBundles.has(bundle);
  if (!preMutationVerified) {
    for (const setCode of validation.plannedScope?.setCodes || []) {
      const currentSet = state.sets[setCode];
      if (!currentSet) continue;
      const backupSet = backupSetsMap.get(setCode);
      if (
        !backupSet ||
        computeRuntimeDocumentSha256(currentSet as unknown as Record<string, unknown>) !==
          computeRuntimeDocumentSha256(backupSet)
      ) {
        throw new Error(
          `Import refused: backup "${provenance.backupId}" is stale for preexisting set "${setCode}". Create a fresh runtime backup before importing.`
        );
      }
    }
    for (const cardId of validation.plannedScope?.cardIds || []) {
      const currentCard = state.importedCards[cardId];
      if (!currentCard) continue;
      const backupCard = backupCardsMap.get(cardId);
      if (
        !backupCard ||
        computeRuntimeDocumentSha256(currentCard as unknown as Record<string, unknown>) !==
          computeRuntimeDocumentSha256(backupCard)
      ) {
        throw new Error(
          `Import refused: backup "${provenance.backupId}" is stale for preexisting card "${cardId}". Create a fresh runtime backup before importing.`
        );
      }
    }
  }

  const initiatedByUid = provenance.initiatedByUid;
  const batchJournal = beginImportBatchJournal(resolvedStatePath, {
    cursorBefore: options?.cursor ?? null,
    cursorAfter: nextCursor,
    plannedKeysCount: batchKeys.length,
    initiatedByUid,
    initiatedByEmail: options?.initiatedByEmail,
    projectId: provenance.projectId,
    databaseId: provenance.databaseId,
    backupId: provenance.backupId,
    backupSha256: provenance.backupSha256,
    roundIndex: options?.roundIndex,
    previousBatchId: options?.previousBatchId,
  });

  let addedSetsCount = 0;
  let addedCardsCount = 0;
  let updatedMetadataCount = 0;
  const importedCards: BattleSpiritsCard[] = [];
  const importedSets: ProductSet[] = [];
  const failedImports: FailedImportRecord[] = [];
  const touchedSets = new Set<string>();
  const changedDiscoveryKeys: string[] = [];
  const changedCardIds: string[] = [];
  const createdCardIds: string[] = [];
  const updatedCardIds: string[] = [];
  const createdSetCodes: string[] = [];
  const updatedSetCodes: string[] = [];
  const newlyImportedSignatures = new Map<string, string>();
  let setsDirty = false;
  const nowIso = new Date().toISOString();

  try {
    for (const key of batchKeys) {
      const entry = state.discoveredCards[key];
      if (!entry || entry.imported) continue;

      // Protect existing verified records & manual mappings
      const manual = getManualWikiMapping(entry.card);
      if (
        (entry.classification === 'updated_metadata' || entry.classification === 'matched') &&
        entry.matchedExistingId
      ) {
        const targetExisting =
          existingById.get(entry.matchedExistingId) || state.importedCards[entry.matchedExistingId];
        if (!targetExisting) {
          failedImports.push({
            discoveryKey: entry.discoveryKey,
            cardNumber: entry.card.cardNumber,
            name: entry.card.name,
            reason: `Matched card "${entry.matchedExistingId}" was not found for enrichment`,
            diagnosticCategory: 'database_write_failure',
            recoverable: true,
            recommendedAction: 'Reprocess catalog entries and retry import.',
          });
          continue;
        }
        const cleanExistingEffects = sanitizeEffectsArray(targetExisting.effects);
        const cleanIncomingEffects = sanitizeEffectsArray(entry.card.effects);
        const existingArtUsable =
          Boolean(targetExisting.artworkImage?.trim()) &&
          !isPlaceholderArtworkUrl(targetExisting.artworkImage) &&
          !doesFileCardNumberConflict(
            extractArtworkFileParam(targetExisting.artworkImage),
            targetExisting.cardNumber
          ) &&
          targetExisting.artworkStatus !== 'broken';
        const incomingArtUsable =
          Boolean(entry.card.artworkImage?.trim()) &&
          !isPlaceholderArtworkUrl(entry.card.artworkImage) &&
          !doesFileCardNumberConflict(
            extractArtworkFileParam(entry.card.artworkImage),
            entry.card.cardNumber
          );
        const nextArt = manual
          ? targetExisting.artworkImage
          : existingArtUsable
          ? targetExisting.artworkImage
          : incomingArtUsable
          ? entry.card.artworkImage
          : '';
        const nextGallery = (
          entry.card.galleryImages?.length
            ? entry.card.galleryImages
            : targetExisting.galleryImages || []
        ).filter((g) => g?.url && !isPlaceholderArtworkUrl(g.url));
        const artReplaced = nextArt !== targetExisting.artworkImage;
        const enrichedBase: BattleSpiritsCard = {
          ...targetExisting,
          jpName: targetExisting.jpName || entry.card.jpName || '',
          illustrator: targetExisting.illustrator || entry.card.illustrator || '',
          flavorText: targetExisting.flavorText || entry.card.flavorText || '',
          families:
            targetExisting.families?.length > 0 ? targetExisting.families : entry.card.families || [],
          effects: cleanExistingEffects.length > 0 ? cleanExistingEffects : cleanIncomingEffects,
          cost: targetExisting.cost > 0 ? targetExisting.cost : entry.card.cost ?? 0,
          // Always preserve manual mapping artwork or existing verified artwork
          artworkImage: nextArt,
          galleryImages: nextGallery.length > 0 ? nextGallery : undefined,
          artworkVerified: manual
            ? targetExisting.artworkVerified
            : artReplaced
            ? Boolean(nextArt && entry.card.artworkVerified)
            : targetExisting.artworkVerified,
          artworkStatus: manual
            ? targetExisting.artworkStatus
            : artReplaced
            ? entry.card.artworkStatus || (nextArt ? 'missing' : 'unavailable')
            : targetExisting.artworkStatus,
          wikiTitle: manual?.wikiTitle || targetExisting.wikiTitle || entry.card.wikiTitle,
          isWikiLoaded: Boolean(targetExisting.isWikiLoaded || entry.card.isWikiLoaded),
          recordSaved: true,
          lastRepairedAt: nowIso,
        };
        const enriched: BattleSpiritsCard = {
          ...enrichedBase,
          ...evaluateCardCompleteness(enrichedBase, {
            hasNoPrintedEffectCategory:
              targetExisting.effectStatus === 'no_printed_effect' ||
              entry.card.effectStatus === 'no_printed_effect',
          }),
        };
        const existedInRuntime = Boolean(state.importedCards[enriched.id]);
        state.importedCards[enriched.id] = enriched;
        existingById.set(enriched.id, enriched);
        importedCards.push(enriched);
        changedCardIds.push(enriched.id);
        if (existedInRuntime) {
          updatedCardIds.push(enriched.id);
        } else {
          createdCardIds.push(enriched.id);
        }
        updatedMetadataCount++;
        newlyImportedSignatures.set(
          `${normalizeSetCode(enriched.setCode)}|${normalizeCardNumForCompare(
            enriched.cardNumber
          )}|${enriched.isRevival ? 'rv' : 'orig'}`,
          enriched.id
        );
      } else {
        // Safe insert missing/approved card with guaranteed unique Firestore-safe ID
        let candidateId = sanitizeCatalogDocumentId(
          entry.card.id || `${entry.card.setCode}-${entry.card.cardNumber}`,
          entry.discoveryKey
        );
        if (existingById.has(candidateId) || state.importedCards[candidateId]) {
          const suffix = crypto
            .createHash('sha1')
            .update(entry.discoveryKey)
            .digest('hex')
            .slice(0, 6);
          candidateId = sanitizeCatalogDocumentId(`${candidateId}-${suffix}`, entry.discoveryKey);
        }
        if (existingById.has(candidateId) || state.importedCards[candidateId]) {
          failedImports.push({
            discoveryKey: entry.discoveryKey,
            cardNumber: entry.card.cardNumber,
            name: entry.card.name,
            reason: `ID collision on "${candidateId}" prevented safe non-destructive insert`,
            diagnosticCategory: 'confirmed_duplicate',
            recoverable: true,
            recommendedAction:
              'Reprocess catalog state to assign a unique variant ID or skip if already present.',
          });
          continue;
        }
        const cleanedEffects = sanitizeEffectsArray(entry.card.effects);
        const finalBase: BattleSpiritsCard = {
          ...entry.card,
          effects: cleanedEffects,
          id: candidateId,
          name: (entry.card.name || entry.card.jpName || entry.card.cardNumber).trim().slice(0, 200),
          setCode: normalizeSetCode(entry.card.setCode || entry.sourceSetCode) || entry.sourceSetCode,
          rarity: (entry.card.rarity || 'C').slice(0, 16) as BattleSpiritsCard['rarity'],
          wikiTitle: manual?.wikiTitle || entry.card.wikiTitle,
          importedAt: entry.importedAt || nowIso,
          recordSaved: true,
        };
        const finalCard: BattleSpiritsCard = {
          ...finalBase,
          ...evaluateCardCompleteness(finalBase, {
            hasNoPrintedEffectCategory: entry.card.effectStatus === 'no_printed_effect',
          }),
        };
        state.importedCards[finalCard.id] = finalCard;
        existingById.set(finalCard.id, finalCard);
        importedCards.push(finalCard);
        changedCardIds.push(finalCard.id);
        createdCardIds.push(finalCard.id);
        addedCardsCount++;
        newlyImportedSignatures.set(
          `${normalizeSetCode(finalCard.setCode)}|${normalizeCardNumForCompare(
            finalCard.cardNumber
          )}|${finalCard.isRevival ? 'rv' : 'orig'}`,
          finalCard.id
        );
      }

      entry.imported = true;
      entry.importedAt = nowIso;
      entry.classification = 'matched';
      changedDiscoveryKeys.push(entry.discoveryKey);
      touchedSets.add(entry.sourceSetCode);
      if (entry.card.setCode) {
        touchedSets.add(normalizeSetCode(entry.card.setCode) || entry.card.setCode.trim().toUpperCase());
      }
    }

    // Reconcile any un-imported peer entries matching newly imported cards in this batch (O(N) lightweight check)
    if (newlyImportedSignatures.size > 0) {
      for (const peer of Object.values(state.discoveredCards)) {
        if (peer.imported || peer.excludedAsNonCard) continue;
        const sig = `${normalizeSetCode(
          peer.card?.setCode || peer.sourceSetCode
        )}|${normalizeCardNumForCompare(peer.card?.cardNumber)}|${
          peer.card?.isRevival ? 'rv' : 'orig'
        }`;
        const matchedId = newlyImportedSignatures.get(sig);
        if (matchedId) {
          peer.classification = 'matched';
          peer.matchedExistingId = matchedId;
          changedDiscoveryKeys.push(peer.discoveryKey);
          touchedSets.add(peer.sourceSetCode);
        }
      }
    }

    for (const code of touchedSets) {
      const s = state.sets[code];
      if (!s) continue;
      if (!backupSetsMap.has(code)) {
        createdSetCodes.push(code);
      } else {
        updatedSetCodes.push(code);
      }
      if (!s.inBsDatabase) {
        s.inBsDatabase = true;
        addedSetsCount++;
        setsDirty = true;
      }
      upsertStoredSetMetadata(s);
      importedSets.push(s);
    }

    state.lastFailedImports = failedImports;
    const remainingToImport = hasBatchCap
      ? remainingAfterSlice
      : Math.max(0, totalEligible - batchKeys.length);
    state.importProgress = {
      inProgress: remainingToImport > 0,
      totalTargetCount: Math.max(
        state.importProgress?.totalTargetCount || 0,
        totalEligible
      ),
      processedCount: (state.importProgress?.processedCount || 0) + batchKeys.length,
      remainingCount: remainingToImport,
      lastCursor: nextCursor,
      batchSize: effectiveBatchSize,
      lastBatchAt: nowIso,
    };
    if (remainingToImport === 0) {
      state.importProgress.inProgress = false;
      state.importProgress.lastCursor = null;
    }

    recalculateSetCountersFromMemory(state);
    state.failedWikiRequestsCount = Math.max(
      state.failedWikiRequestsCount || 0,
      getWikiRequestStats().failedRequests
    );
    state.lastSuccessfulReconciliationAt = nowIso;

    const uniqueCreatedCardIds = Array.from(new Set(createdCardIds));
    const uniqueUpdatedCardIds = Array.from(new Set(updatedCardIds));
    const uniqueCreatedSetCodes = Array.from(new Set(createdSetCodes));
    const uniqueUpdatedSetCodes = Array.from(new Set(updatedSetCodes));

    const postImportCardHashes: Record<string, string> = {};
    for (const cardId of [...uniqueCreatedCardIds, ...uniqueUpdatedCardIds]) {
      const doc = state.importedCards[cardId];
      if (doc) {
        postImportCardHashes[cardId] = computeRuntimeDocumentSha256(
          doc as unknown as Record<string, unknown>
        );
      }
    }
    const postImportSetHashes: Record<string, string> = {};
    for (const setCode of [...uniqueCreatedSetCodes, ...uniqueUpdatedSetCodes]) {
      const doc = state.sets[setCode];
      if (doc) {
        postImportSetHashes[setCode] = computeRuntimeDocumentSha256(
          doc as unknown as Record<string, unknown>
        );
      }
    }

    commitCatalogImportBatchToStorage({
      state,
      stateFilePath: resolvedStatePath,
      batchJournal,
      changedDiscoveryKeys,
      changedCardIds,
      setsDirty: setsDirty || touchedSets.size > 0,
      failedImports,
      rejectedCards: validation.rejectedCards,
      cursorAfter: nextCursor,
      addedCardsCount,
      updatedMetadataCount,
      remainingToImport,
      initiatedByUid,
      initiatedByEmail: options?.initiatedByEmail,
      projectId: options?.projectId,
      databaseId: options?.databaseId,
      backupId: options?.backupId,
      backupSha256: options?.backupSha256,
      roundIndex: options?.roundIndex,
      previousBatchId: options?.previousBatchId,
      createdCardIds: uniqueCreatedCardIds,
      updatedCardIds: uniqueUpdatedCardIds,
      createdSetCodes: uniqueCreatedSetCodes,
      updatedSetCodes: uniqueUpdatedSetCodes,
      postImportCardHashes,
      postImportSetHashes,
    });

    const batchManifest: CatalogImportBatchRecord = {
      batchId: batchJournal.batchId,
      initiatedByUid,
      ...(options?.initiatedByEmail ? { initiatedByEmail: options.initiatedByEmail } : {}),
      ...(options?.projectId ? { projectId: options.projectId } : {}),
      ...(options?.databaseId ? { databaseId: options.databaseId } : {}),
      createdAt: batchJournal.timestamp,
      status: 'committed',
      ...(options?.backupId ? { backupId: options.backupId } : {}),
      ...(options?.backupSha256 ? { backupSha256: options.backupSha256 } : {}),
      ...(typeof options?.roundIndex === 'number' ? { roundIndex: options.roundIndex } : {}),
      ...(options?.previousBatchId ? { previousBatchId: options.previousBatchId } : {}),
      createdCardIds: uniqueCreatedCardIds,
      updatedCardIds: uniqueUpdatedCardIds,
      createdSetCodes: uniqueCreatedSetCodes,
      updatedSetCodes: uniqueUpdatedSetCodes,
      postImportCardHashes,
      postImportSetHashes,
    };

    return {
      addedSetsCount,
      addedCardsCount,
      updatedMetadataCount,
      skippedCount:
        validation.skippedUncertain +
        validation.skippedDuplicates +
        validation.skippedAlreadyImported +
        validation.skippedInvalid,
      confirmedDuplicatesCount: validation.confirmedDuplicatesCount,
      importedCards,
      importedSets,
      rejectedCards: validation.rejectedCards,
      failedImports,
      processedInBatch: batchKeys.length,
      totalEligible,
      remainingToImport,
      nextCursor,
      batchManifest,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Batch import interrupted';
    const partialCardHashes: Record<string, string> = {};
    for (const cardId of [...createdCardIds, ...updatedCardIds]) {
      const doc = state.importedCards[cardId];
      if (doc) {
        partialCardHashes[cardId] = computeRuntimeDocumentSha256(
          doc as unknown as Record<string, unknown>
        );
      }
    }
    const partialSetHashes: Record<string, string> = {};
    for (const setCode of [...createdSetCodes, ...updatedSetCodes]) {
      const doc = state.sets[setCode];
      if (doc) {
        partialSetHashes[setCode] = computeRuntimeDocumentSha256(
          doc as unknown as Record<string, unknown>
        );
      }
    }
    markImportBatchInterrupted(resolvedStatePath, batchJournal, msg, {
      createdCardIds: Array.from(new Set(createdCardIds)),
      updatedCardIds: Array.from(new Set(updatedCardIds)),
      createdSetCodes: Array.from(new Set(createdSetCodes)),
      updatedSetCodes: Array.from(new Set(updatedSetCodes)),
      postImportCardHashes: partialCardHashes,
      postImportSetHashes: partialSetHashes,
    });
    throw err;
  }
  } finally {
    importMutex = false;
  }
}

/**
 * Consolidates duplicate legacy promo hub alias sets (e.g. PROMO-CARDS-REGULAR-PROMOS -> PROMO-REG)
 * and re-keys any un-imported discovered cards without modifying or deleting importedCards,
 * without touching distinct sub-sets (P13..P25, PX13..PX26, PB30/PB31, etc.), and without
 * falsely marking an unscanned canonical set as completed.
 */
export function consolidateDuplicatePromoHubs(state: CatalogScanState): number {
  let collapsedCount = 0;
  const remappedSetAliases = new Map<string, string>();

  for (const [oldSetCode, setRec] of Object.entries(state.sets)) {
    const canonicalSet = resolveLegacyPromoHubAlias(
      oldSetCode,
      setRec.wikiTitle,
      setRec.scanSection
    );
    if (!canonicalSet || canonicalSet === oldSetCode) continue;

    remappedSetAliases.set(oldSetCode, canonicalSet);

    if (!state.sets[canonicalSet]) {
      state.sets[canonicalSet] = {
        ...setRec,
        setCode: canonicalSet,
        aliases: Array.from(new Set([...(setRec.aliases || []), oldSetCode])),
      };
      upsertStoredSetMetadata(state.sets[canonicalSet]);
    } else {
      const target = state.sets[canonicalSet];
      target.aliases = Array.from(
        new Set([...(target.aliases || []), oldSetCode, ...(setRec.aliases || [])])
      );
      target.sources = Array.from(new Set([...(target.sources || []), ...(setRec.sources || [])]));
      if (setRec.scanStatus === 'completed' && target.scanStatus !== 'completed') {
        target.scanStatus = 'completed';
        target.lastScanAt = setRec.lastScanAt || target.lastScanAt;
        target.lastError = null;
      }
    }
    delete state.sets[oldSetCode];
    collapsedCount++;
  }

  if (remappedSetAliases.size > 0 || state.pendingSetCodes.length > 0 || state.failedSetCodes.length > 0) {
    state.pendingSetCodes = Array.from(
      new Set(
        state.pendingSetCodes
          .map((c) => remappedSetAliases.get(c) || c)
          .filter((c) => {
            const rec = state.sets[c];
            return Boolean(rec && rec.scanStatus !== 'completed');
          })
      )
    );
    state.failedSetCodes = Array.from(
      new Set(
        state.failedSetCodes
          .map((c) => remappedSetAliases.get(c) || c)
          .filter((c) => {
            const rec = state.sets[c];
            return Boolean(rec && rec.scanStatus === 'failed');
          })
      )
    );
  }

  const keysToRemap: Array<{ oldKey: string; newKey: string; entry: DiscoveredCardEntry; targetSet: string }> = [];
  for (const [oldKey, entry] of Object.entries(state.discoveredCards)) {
    const mappedSource =
      resolveLegacyPromoHubAlias(entry.sourceSetCode) || entry.sourceSetCode;
    if (mappedSource !== entry.sourceSetCode) {
      const cardSet =
        resolveLegacyPromoHubAlias(entry.card.setCode || mappedSource) ||
        entry.card.setCode ||
        mappedSource;
      const newKey = `${mappedSource}::${normalizeCardNumForCompare(entry.card.cardNumber)}::${entry.card.isRevival ? 'rv' : 'orig'}::${sanitizeCatalogDocumentId(entry.card.wikiTitle || entry.card.name, entry.card.cardNumber, 64)}`;
      keysToRemap.push({ oldKey, newKey, entry, targetSet: cardSet });
    }
  }

  for (const { oldKey, newKey, entry, targetSet } of keysToRemap) {
    entry.sourceSetCode = resolveLegacyPromoHubAlias(entry.sourceSetCode) || entry.sourceSetCode;
    entry.card = {
      ...entry.card,
      setCode: targetSet,
      setName: state.sets[entry.sourceSetCode]?.name || entry.card.setName || targetSet,
    };
    if (!state.discoveredCards[newKey]) {
      entry.discoveryKey = newKey;
      state.discoveredCards[newKey] = entry;
      delete state.discoveredCards[oldKey];
    } else if (!entry.imported) {
      delete state.discoveredCards[oldKey];
      collapsedCount++;
    }
  }

  return collapsedCount;
}

/**
 * Re-normalizes and re-validates all cached discovered cards & sets using updated rules
 * without requiring a full Wiki re-scan, recovering stale rejections and optionally importing ready cards.
 */
export function reprocessCachedCatalogEntries(
  options?: {
    setCodes?: string[];
    discoveryKeys?: string[];
    autoImport?: boolean;
    initiatedByUid?: string;
    initiatedByEmail?: string;
    backupId?: string;
    backupSha256?: string;
    requireVerifiedBackup?: boolean;
    verifiedBackupBundle?: CatalogBackupBundle;
    projectId?: string;
    databaseId?: string;
    roundIndex?: number;
    previousBatchId?: string;
  },
  deps?: CatalogDependencies
): {
  reprocessedCount: number;
  recoveredToReadyCount: number;
  confirmedDuplicatesCount: number;
  validation: ImportValidationReport;
  importResult: ImportExecutionResult | null;
  overview: CatalogOverviewSummary;
} {
  const autoImport = options?.autoImport === true;
  if (autoImport) {
    assertValidRuntimeImportProvenance(options);
  }
  const state = getActiveCatalogState(deps?.stateFilePath);
  const scopedSetCodes = options?.setCodes?.length
    ? new Set(options.setCodes.map((s) => normalizeSetCode(s)))
    : null;
  const scopedKeys = options?.discoveryKeys?.length ? new Set(options.discoveryKeys) : null;

  const beforeValidation = validateCatalogImport(
    { setCodes: options?.setCodes, discoveryKeys: options?.discoveryKeys },
    deps
  );
  const beforeRejectedCount = beforeValidation.rejectedCards.length;

  consolidateDuplicatePromoHubs(state);

  let reprocessedCount = 0;
  const keysToMove: Array<{ oldKey: string; newKey: string; entry: DiscoveredCardEntry }> = [];

  for (const [oldKey, entry] of Object.entries(state.discoveredCards)) {
    if (entry.excludedAsNonCard) {
      continue;
    }
    if (scopedKeys && !scopedKeys.has(oldKey)) {
      continue;
    }
    if (scopedSetCodes && !scopedSetCodes.has(normalizeSetCode(entry.sourceSetCode))) {
      continue;
    }
    reprocessedCount++;

    const normSet =
      normalizeSetCode(entry.card.setCode || entry.sourceSetCode) || entry.sourceSetCode;
    let nextCardNum = normalizeCardNumForCompare(entry.card.cardNumber);

    // Try recovering real card number from rawArtworkFile / image hint if still synthetic
    if (isSyntheticCardNumber(nextCardNum) && entry.rawArtworkFile) {
      const recoveredNum = extractCardNumberFromImageField(entry.rawArtworkFile);
      if (recoveredNum) {
        nextCardNum = normalizeCardNumForCompare(recoveredNum);
      }
    }

    const routedSet = isSyntheticCardNumber(nextCardNum)
      ? normSet
      : inferCanonicalSetCodeFromCardNumber(nextCardNum, normSet, entry.card.setCode);

    const safeName = (entry.card.name || entry.card.jpName || entry.sourceWikiTitle || nextCardNum)
      .trim()
      .slice(0, 160);
    const wasSyntheticBefore = isSyntheticCardNumber(entry.card.cardNumber);
    const isNowCanonicalNum = Boolean(nextCardNum && !isSyntheticCardNumber(nextCardNum));

    const effectiveSet =
      routedSet &&
      !routedSet.endsWith('-ARCHIVE') &&
      !GENERIC_PROMO_HUB_CODES.has(routedSet) &&
      (entry.sourceSetCode.endsWith('-ARCHIVE') ||
        entry.sourceSetCode === 'REVIVAL' ||
        entry.sourceSetCode === 'TOKENS' ||
        GENERIC_PROMO_HUB_CODES.has(entry.sourceSetCode))
        ? routedSet
        : normSet;

    const safeId = sanitizeCatalogDocumentId(
      !(wasSyntheticBefore && isNowCanonicalNum) &&
        entry.card.id &&
        /^[a-zA-Z0-9_-]{1,128}$/.test(entry.card.id)
        ? entry.card.id
        : `${effectiveSet}-${nextCardNum}${entry.card.isRevival ? '-rv' : ''}`,
      `${effectiveSet}-${safeName}`
    );

    if (!state.sets[effectiveSet]) {
      const meta = inferSetCategoryAndFormats('', effectiveSet, effectiveSet);
      state.sets[effectiveSet] = {
        setCode: effectiveSet,
        wikiTitle: effectiveSet,
        category: meta.category,
        name: effectiveSet,
        jpName: '',
        productType: meta.productType,
        releaseDate: entry.card.formats?.includes('Standard') ? '2026+' : 'All Eras',
        formats: entry.card.formats?.length ? entry.card.formats : meta.formats,
        blockLabel: meta.blockLabel,
        tagline: `${effectiveSet} — Recovered during catalog reprocessing.`,
        featuredCardId: `${effectiveSet.toLowerCase()}-001`,
        colors: ALL_COLORS,
        totalCardsInSet: 0,
        wikiUrl: `${WIKI_BASE}${encodeURIComponent(effectiveSet)}`,
        sources: ['reprocess'],
        sourceCollectionType: classifySetSourceCollection({
          setCode: effectiveSet,
          category: meta.category,
        }),
        isNumberOnly: isNumberOnlySetIdentifier(effectiveSet, effectiveSet),
        inBsDatabase: false,
        scanStatus: 'completed',
        lastScanAt: new Date().toISOString(),
        lastError: null,
        discoveredCount: 0,
        existingCount: 0,
        missingCount: 0,
        updatedCount: 0,
        uncertainCount: 0,
        duplicateCount: 0,
        incompleteCount: 0,
        missingArtworkCount: 0,
      };
      upsertStoredSetMetadata(state.sets[effectiveSet]);
    }

    entry.sourceSetCode = effectiveSet;
    entry.card = {
      ...entry.card,
      id: safeId,
      cardNumber:
        nextCardNum ||
        `${effectiveSet}-CAT-${crypto.createHash('sha1').update(oldKey).digest('hex').slice(0, 8).toUpperCase()}`,
      name: safeName,
      setCode: effectiveSet,
      setName: state.sets[effectiveSet]?.name || entry.card.setName || effectiveSet,
      rarity: (entry.card.rarity || 'C').slice(0, 16) as BattleSpiritsCard['rarity'],
    };
    entry.incompleteFields = evaluateIncompleteMetadata(entry.card, entry.rawArtworkFile);

    const newKey = `${effectiveSet}::${normalizeCardNumForCompare(entry.card.cardNumber)}::${entry.card.isRevival ? 'rv' : 'orig'}::${sanitizeCatalogDocumentId(entry.card.wikiTitle || entry.card.name, entry.card.cardNumber, 64)}`;
    if (newKey !== oldKey) {
      keysToMove.push({ oldKey, newKey, entry });
    }
  }

  for (const { oldKey, newKey, entry } of keysToMove) {
    if (!state.discoveredCards[newKey]) {
      entry.discoveryKey = newKey;
      state.discoveredCards[newKey] = entry;
      delete state.discoveredCards[oldKey];
    } else if (!entry.imported) {
      delete state.discoveredCards[oldKey];
    }
  }

  // Clear stale error logs that only reflect previously recoverable parse/import warnings
  state.errorLogs = state.errorLogs.filter(
    (log) => !/ID collision|Missing required identifier|stale/i.test(log.message)
  );
  saveCatalogScanState(state, deps?.stateFilePath);

  compareCatalogWithWiki(deps);
  const afterValidation = validateCatalogImport(
    { setCodes: options?.setCodes, discoveryKeys: options?.discoveryKeys },
    deps
  );
  const importResult = autoImport
    ? executeCatalogImport(
        {
          setCodes: options?.setCodes,
          discoveryKeys: options?.discoveryKeys,
          initiatedByUid: options?.initiatedByUid,
          initiatedByEmail: options?.initiatedByEmail,
          backupId: options?.backupId,
          backupSha256: options?.backupSha256,
          requireVerifiedBackup: true,
          verifiedBackupBundle: options?.verifiedBackupBundle,
          projectId: options?.projectId,
          databaseId: options?.databaseId,
          roundIndex: options?.roundIndex,
          previousBatchId: options?.previousBatchId,
        },
        deps
      )
    : null;

  const overview = getCatalogOverview(deps);
  const afterRejectedCount = importResult
    ? importResult.rejectedCards.length
    : afterValidation.rejectedCards.length;
  const recoveredToReadyCount = Math.max(0, beforeRejectedCount - afterRejectedCount);

  return {
    reprocessedCount,
    recoveredToReadyCount,
    confirmedDuplicatesCount: importResult
      ? importResult.confirmedDuplicatesCount
      : afterValidation.confirmedDuplicatesCount,
    validation: afterValidation,
    importResult,
    overview,
  };
}

export interface ReprocessOptions {
  mode?: 'recoverable' | 'single' | 'needs_review' | 'all';
  discoveryKeys?: string[];
  discoveryKey?: string;
  setCodes?: string[];
  autoImport?: boolean;
  rehydrateSynthetic?: boolean;
  batchSize?: number;
  cursor?: string | null;
  initiatedByUid?: string;
  initiatedByEmail?: string;
  backupId?: string;
  backupSha256?: string;
  requireVerifiedBackup?: boolean;
  verifiedBackupBundle?: CatalogBackupBundle;
  projectId?: string;
  databaseId?: string;
  roundIndex?: number;
  previousBatchId?: string;
}

/**
 * Re-hydrates, multi-signal classifies (card vs set/product vs list vs non-card + hatnotes),
 * reconciles duplicate hubs, re-runs comparison & validation, and safely retries import recovery.
 */
export async function reprocessAndRetryCatalogEntries(
  options?: ReprocessOptions,
  deps?: CatalogDependencies
): Promise<{
  reprocessedCount: number;
  recoveredToReadyCount: number;
  confirmedDuplicatesCount: number;
  validation: ImportValidationReport;
  importResult: ImportExecutionResult | null;
  overview: CatalogOverviewSummary;
  retrySummary: CatalogRetrySummary;
  diagnostics: CatalogDiagnosticsSnapshot;
}> {
  if (reprocessMutex) {
    throw new Error('Catalog reprocessing is already running. Wait for the current run to finish.');
  }
  const autoImport = options?.autoImport === true;
  const provenance = autoImport ? assertValidRuntimeImportProvenance(options) : null;
  reprocessMutex = true;
  let releasePreMutationScope: (() => void) | null = null;
  try {
  const state = getActiveCatalogState(deps?.stateFilePath);
  if (provenance) {
    releasePreMutationScope = verifyAndTrackPreMutationBackupScope(state, provenance, {
      setCodes: options?.setCodes,
    });
  }
  const batchFetchFn = deps?.batchFetchPagesFn || batchFetchWikiPages;
  const scopedSetCodes = options?.setCodes?.length
    ? new Set(options.setCodes.map((s) => normalizeSetCode(s)))
    : null;
  const explicitKeys = Array.from(
    new Set([
      ...(options?.discoveryKeys || []),
      ...(options?.discoveryKey ? [options.discoveryKey] : []),
    ].filter(Boolean))
  );
  const mode: CatalogRetrySummary['mode'] =
    options?.mode || (explicitKeys.length > 0 ? 'single' : 'recoverable');
  const nowIso = new Date().toISOString();

  // Capture baseline diagnostics before retry
  const beforeValidation = validateCatalogImport({ setCodes: options?.setCodes }, deps);
  const beforeRejectedMap = new Map(beforeValidation.rejectedCards.map((r) => [r.discoveryKey, r]));
  const failedImportKeySet = new Set((state.lastFailedImports || []).map((f) => f.discoveryKey));

  // Select target entries based on mode
  let targetEntries: DiscoveredCardEntry[] = [];
  if (mode === 'single' && explicitKeys.length > 0) {
    targetEntries = explicitKeys
      .map((k) => state.discoveredCards[k])
      .filter((e): e is DiscoveredCardEntry => Boolean(e) && !e.imported);
  } else if (mode === 'needs_review') {
    const scopeKeys = explicitKeys.length > 0 ? new Set(explicitKeys) : null;
    targetEntries = Object.values(state.discoveredCards).filter((e) => {
      if (e.imported || e.excludedAsNonCard) return false;
      if (scopeKeys && !scopeKeys.has(e.discoveryKey)) return false;
      if (scopedSetCodes && !scopedSetCodes.has(normalizeSetCode(e.sourceSetCode))) return false;
      const diag = beforeRejectedMap.get(e.discoveryKey);
      return (
        diag?.diagnosticCategory === 'insufficient_identifying_info' ||
        e.classification === 'uncertain' ||
        e.wikiPageType === 'uncertain_needs_review' ||
        (e.classification === 'potential_duplicate' && !e.matchedExistingId)
      );
    });
  } else if (mode === 'all') {
    targetEntries = Object.values(state.discoveredCards).filter(
      (e) =>
        !e.imported &&
        !e.excludedAsNonCard &&
        (!scopedSetCodes || scopedSetCodes.has(normalizeSetCode(e.sourceSetCode)))
    );
  } else {
    // 'recoverable': target all rejected diagnostics (except confirmed missing-field blanks),
    // prior failed imports, synthetic numbers, and alias promo hubs.
    targetEntries = Object.values(state.discoveredCards).filter((e) => {
      if (e.imported || e.excludedAsNonCard) return false;
      if (scopedSetCodes && !scopedSetCodes.has(normalizeSetCode(e.sourceSetCode))) return false;
      const diag = beforeRejectedMap.get(e.discoveryKey);
      if (failedImportKeySet.has(e.discoveryKey)) return true;
      if (diag) {
        if (diag.missingFields && diag.missingFields.length > 0 && !e.sourceWikiTitle) return false;
        return diag.recoverable !== false || diag.diagnosticCategory === 'invalid_or_unsafe';
      }
      if (isSyntheticCardNumber(e.card.cardNumber)) return true;
      const normSrc = normalizeSetCode(e.sourceSetCode);
      return normSrc !== e.sourceSetCode || GENERIC_PROMO_HUB_CODES.has(normSrc);
    });
  }

  targetEntries.sort((a, b) => a.discoveryKey.localeCompare(b.discoveryKey));

  const recoverableFound =
    mode === 'needs_review'
      ? targetEntries.length
      : beforeValidation.rejectedCards.filter(
          (r) => r.recoverable !== false || r.diagnosticCategory === 'invalid_or_unsafe'
        ).length + failedImportKeySet.size;

  // Apply cursor + batchSize pagination cleanly when requested (or default cap on huge runs)
  let nextCursor: string | null = null;
  let remainingBatchCount = 0;
  let batchEntries = targetEntries;
  if (options?.cursor) {
    const startIdx = targetEntries.findIndex((e) => e.discoveryKey > options.cursor!);
    batchEntries = startIdx >= 0 ? targetEntries.slice(startIdx) : [];
  }
  const effectiveBatchSize =
    typeof options?.batchSize === 'number' && options.batchSize > 0
      ? Math.min(250, Math.floor(options.batchSize))
      : null;
  if (effectiveBatchSize && batchEntries.length > effectiveBatchSize) {
    remainingBatchCount = batchEntries.length - effectiveBatchSize;
    batchEntries = batchEntries.slice(0, effectiveBatchSize);
    nextCursor = batchEntries[batchEntries.length - 1]?.discoveryKey || null;
  }

  const batchKeySet = new Set(batchEntries.map((e) => e.discoveryKey));
  const trackedBatchEntries = new Set<DiscoveredCardEntry>(batchEntries);
  let extractedFromSetPagesCount = 0;
  let nonCardExcludedCount = 0;

  // Step 1: Hydrate & classify target Wiki pages via multi-signal WikiPageClassifier
  if (options?.rehydrateSynthetic !== false && batchEntries.length > 0) {
    const titlesToFetch = Array.from(
      new Set(
        batchEntries
          .map((e) => (e.sourceWikiTitle || e.card.wikiTitle || e.card.name || '').trim())
          .filter((t) => Boolean(t) && !isStrictSystemWikiTitle(t))
      )
    );

    const bundles =
      titlesToFetch.length > 0
        ? await batchFetchFn(titlesToFetch)
        : new Map<string, WikiPageBundle>();

    // Collect secondary titles discovered via set pages or hatnote links (bounded depth = 1)
    const secondaryTitlesToFetch = new Set<string>();
    const pendingSetExtractions: Array<{
      stubKey: string;
      stubEntry: DiscoveredCardEntry;
      subSetCode: string;
      childCards: BattleSpiritsCard[];
      sourcePageTitle: string;
    }> = [];
    const hatnoteResolutions = new Map<string, { suggestedTitle: string; originalTitle: string }>();

    const markExcludedAsNonCard = (target: DiscoveredCardEntry, reason: string) => {
      const wasExcluded = Boolean(target.excludedAsNonCard);
      target.excludedAsNonCard = true;
      target.wikiPageType = 'confirmed_non_card';
      target.pageTypeReason = reason;
      target.approvedForImport = false;
      target.imported = false;
      target.lastRetryOutcome = 'non_card_excluded';
      target.card = {
        ...target.card,
        isWikiLoaded: false,
        needsManualReview: true,
      };
      if (!wasExcluded) {
        nonCardExcludedCount++;
      }
    };

    for (const entry of batchEntries) {
      entry.lastRetryAt = nowIso;
      const targetTitle = (entry.sourceWikiTitle || entry.card.wikiTitle || entry.card.name || '').trim();
      if (!targetTitle) continue;

      if (isStrictSystemWikiTitle(targetTitle)) {
        markExcludedAsNonCard(entry, `Strict system/admin Wiki title "${targetTitle}" excluded from card catalog.`);
        continue;
      }

      const bundle = bundles.get(targetTitle);
      if (!bundle?.wikitext) {
        if (isLikelyNonCardWikiTitle(targetTitle)) {
          markExcludedAsNonCard(entry, `Confirmed non-card Wiki article "${targetTitle}" excluded from card catalog.`);
        } else if (
          isSyntheticCardNumber(entry.card.cardNumber) ||
          entry.card.needsManualReview ||
          !entry.card.cardNumber?.trim()
        ) {
          entry.wikiPageType = 'uncertain_needs_review';
          entry.pageTypeReason = `Wiki page "${targetTitle}" returned empty wikitext or could not be fetched`;
          entry.lastRetryOutcome = 'needs_review';
        }
        continue;
      }

      const analysis = classifyWikiPageBundle(targetTitle, bundle.wikitext, bundle.pageImages || []);
      entry.wikiPageType = analysis.classification;
      entry.pageTypeReason = analysis.reason;

      if (
        analysis.classification === 'confirmed_set_or_product' ||
        analysis.classification === 'confirmed_card_list'
      ) {
        const subSetCode = sanitizeSetCode(targetTitle);
        if (analysis.classification === 'confirmed_set_or_product' && !state.sets[subSetCode]) {
          const meta = inferSetCategoryAndFormats('', subSetCode, targetTitle);
          state.sets[subSetCode] = {
            setCode: subSetCode,
            wikiTitle: targetTitle,
            category: meta.category,
            name: targetTitle,
            jpName: '',
            productType: meta.productType,
            releaseDate: 'All Eras',
            formats: meta.formats,
            blockLabel: meta.blockLabel,
            tagline: `${targetTitle} — Reconciled during catalog reprocessing.`,
            featuredCardId: `${subSetCode.toLowerCase()}-001`,
            colors: ALL_COLORS,
            totalCardsInSet: 0,
            wikiUrl: `${WIKI_BASE}${encodeURIComponent(targetTitle.replace(/ /g, '_'))}`,
            sources: [entry.sourceSetCode, 'reprocess'],
            sourceCollectionType: classifySetSourceCollection({
              setCode: subSetCode,
              category: meta.category,
              wikiTitle: targetTitle,
            }),
            isNumberOnly: isNumberOnlySetIdentifier(subSetCode, targetTitle),
            inBsDatabase: false,
            scanStatus: 'completed',
            lastScanAt: nowIso,
            lastError: null,
            discoveredCount: 0,
            existingCount: 0,
            missingCount: 0,
            updatedCount: 0,
            uncertainCount: 0,
            duplicateCount: 0,
            incompleteCount: 0,
            missingArtworkCount: 0,
          };
          upsertStoredSetMetadata(state.sets[subSetCode]);
        } else if (state.sets[subSetCode]) {
          state.sets[subSetCode].scanStatus = 'completed';
          state.sets[subSetCode].lastScanAt = nowIso;
        }

        const setRecordForParse = state.sets[subSetCode] || {
          setCode: subSetCode,
          category: 'Promo' as const,
          name: targetTitle,
          jpName: '',
          productType: 'Promo Set' as const,
          releaseDate: 'All Eras',
          formats: ['Eternal' as const],
          blockLabel: 'Promo',
          tagline: targetTitle,
          featuredCardId: `${subSetCode.toLowerCase()}-001`,
          colors: ALL_COLORS,
          totalCardsInSet: 0,
          wikiUrl: `${WIKI_BASE}${encodeURIComponent(targetTitle.replace(/ /g, '_'))}`,
        };

        let childCards = parseSetTableRows(bundle.wikitext, setRecordForParse, {
          resolveSubSeriesSets: true,
        });
        if (childCards.length === 0) {
          childCards = parseUnusualSetListings(bundle.wikitext, setRecordForParse).map((l) => l.card);
        }
        for (const c of childCards) {
          const cTitle = (c.wikiTitle || c.name || '').trim();
          if (cTitle && !bundles.has(cTitle)) {
            secondaryTitlesToFetch.add(cTitle);
          }
        }
        pendingSetExtractions.push({
          stubKey: entry.discoveryKey,
          stubEntry: entry,
          subSetCode,
          childCards,
          sourcePageTitle: targetTitle,
        });
        continue;
      }

      if (analysis.classification === 'confirmed_non_card') {
        if (analysis.suggestedCardTitle) {
          hatnoteResolutions.set(entry.discoveryKey, {
            suggestedTitle: analysis.suggestedCardTitle,
            originalTitle: targetTitle,
          });
          if (!bundles.has(analysis.suggestedCardTitle)) {
            secondaryTitlesToFetch.add(analysis.suggestedCardTitle);
          }
        } else {
          markExcludedAsNonCard(entry, analysis.reason);
        }
        continue;
      }

      // confirmed_card or uncertain_needs_review -> hydrate with available bundle
      hydrateDiscoveredEntryFromBundle(entry, bundle, analysis);
    }

    if (secondaryTitlesToFetch.size > 0) {
      const extraBundles = await batchFetchFn(Array.from(secondaryTitlesToFetch));
      for (const [k, v] of extraBundles.entries()) {
        bundles.set(k, v);
      }
    }

    // Apply hatnote card links (e.g. Cast Off -> Cast Off (Card), Awaken -> Awaken (Card))
    for (const [entryKey, info] of hatnoteResolutions.entries()) {
      const entry = state.discoveredCards[entryKey];
      if (!entry) continue;
      const targetBundle = bundles.get(info.suggestedTitle);
      if (targetBundle?.wikitext) {
        const targetAnalysis = classifyWikiPageBundle(
          info.suggestedTitle,
          targetBundle.wikitext,
          targetBundle.pageImages || []
        );
        if (targetAnalysis.classification === 'confirmed_card') {
          entry.excludedAsNonCard = false;
          entry.sourceWikiTitle = info.suggestedTitle;
          entry.card = {
            ...entry.card,
            wikiTitle: info.suggestedTitle,
            wikiUrl: `${WIKI_BASE}${encodeURIComponent(info.suggestedTitle.replace(/ /g, '_'))}`,
            needsManualReview: false,
          };
          entry.wikiPageType = 'confirmed_card';
          entry.pageTypeReason = `Resolved from "${info.originalTitle}" via hatnote to "${info.suggestedTitle}"`;
          hydrateDiscoveredEntryFromBundle(entry, targetBundle, targetAnalysis);
          continue;
        }
      }
      // Hatnote target missing or not a card -> safely exclude original non-card article
      markExcludedAsNonCard(
        entry,
        `Non-card article "${info.originalTitle}" excluded (hatnote target "${info.suggestedTitle}" did not resolve to a card)`
      );
    }

    // Materialize extracted child cards from set/product/list pages & remove the 1-card stub
    for (const spec of pendingSetExtractions) {
      for (const childCard of spec.childCards) {
        const cTitle = (childCard.wikiTitle || childCard.name || '').trim();
        const childBundle = cTitle ? bundles.get(cTitle) : undefined;
        const childAnalysis = childBundle?.wikitext
          ? classifyWikiPageBundle(cTitle, childBundle.wikitext, childBundle.pageImages || [])
          : null;
        if (
          childAnalysis &&
          (childAnalysis.classification === 'confirmed_non_card' ||
            childAnalysis.classification === 'confirmed_set_or_product' ||
            childAnalysis.classification === 'confirmed_card_list')
        ) {
          continue;
        }

        const resolvedNum = normalizeCardNumForCompare(childCard.cardNumber);
        const childSet = isSyntheticCardNumber(resolvedNum)
          ? normalizeSetCode(childCard.setCode || spec.subSetCode) || spec.subSetCode
          : inferCanonicalSetCodeFromCardNumber(
              resolvedNum,
              childCard.setCode || spec.subSetCode,
              childCard.setCode
            );

        if (!state.sets[childSet]) {
          const meta = inferSetCategoryAndFormats('', childSet, childSet);
          state.sets[childSet] = {
            setCode: childSet,
            wikiTitle: spec.sourcePageTitle,
            category: meta.category,
            name: childSet,
            jpName: '',
            productType: meta.productType,
            releaseDate: 'All Eras',
            formats: meta.formats,
            blockLabel: meta.blockLabel,
            tagline: `${childSet} — Extracted from "${spec.sourcePageTitle}".`,
            featuredCardId: `${childSet.toLowerCase()}-001`,
            colors: ALL_COLORS,
            totalCardsInSet: 0,
            wikiUrl: `${WIKI_BASE}${encodeURIComponent(spec.sourcePageTitle.replace(/ /g, '_'))}`,
            sources: [spec.sourcePageTitle],
            sourceCollectionType: classifySetSourceCollection({
              setCode: childSet,
              category: meta.category,
              wikiTitle: spec.sourcePageTitle,
            }),
            isNumberOnly: isNumberOnlySetIdentifier(childSet, childSet),
            inBsDatabase: false,
            scanStatus: 'completed',
            lastScanAt: nowIso,
            lastError: null,
            discoveredCount: 0,
            existingCount: 0,
            missingCount: 0,
            updatedCount: 0,
            uncertainCount: 0,
            duplicateCount: 0,
            incompleteCount: 0,
            missingArtworkCount: 0,
          };
          upsertStoredSetMetadata(state.sets[childSet]);
        }

        const childKey = `${childSet}::${resolvedNum}::${childCard.isRevival ? 'rv' : 'orig'}::${sanitizeCatalogDocumentId(cTitle || resolvedNum, resolvedNum, 64)}`;
        const existingChild = state.discoveredCards[childKey];
        const newEntry: DiscoveredCardEntry = existingChild || {
          discoveryKey: childKey,
          card: {
            ...childCard,
            setCode: childSet,
            setName: state.sets[childSet]?.name || childSet,
          },
          sourceSetCode: childSet,
          originalSetCode: spec.subSetCode,
          sourceWikiTitle: cTitle || childCard.name,
          alternateNames: [],
          rawArtworkFile: '',
          hasArtworkHint: false,
          incompleteFields: [],
          parseWarnings: [`Extracted from set page "${spec.sourcePageTitle}"`],
          classification: 'missing',
          matchSignals: [],
          matchConfidence: 0,
          metadataDeltas: [],
          approvedForImport: false,
          imported: false,
          importedAt: null,
        };
        if (childBundle?.wikitext && childAnalysis) {
          hydrateDiscoveredEntryFromBundle(newEntry, childBundle, childAnalysis);
        }
        state.discoveredCards[childKey] = newEntry;
        batchKeySet.add(childKey);
        trackedBatchEntries.add(newEntry);
      }

      if (!spec.stubEntry.imported) {
        delete state.discoveredCards[spec.stubKey];
      }
      extractedFromSetPagesCount++;
    }
  }

  state.nonCardExcludedCount = (state.nonCardExcludedCount || 0) + nonCardExcludedCount;
  state.setPagesReconciledCount = (state.setPagesReconciledCount || 0) + extractedFromSetPagesCount;
  saveCatalogScanState(state, deps?.stateFilePath);

  // Step 2: Run normalization, promo hub consolidation & comparison
  const cachedRes = reprocessCachedCatalogEntries(
    {
      setCodes: options?.setCodes,
      discoveryKeys:
        mode === 'single' || mode === 'needs_review' ? Array.from(batchKeySet) : undefined,
      autoImport: false,
    },
    deps
  );

  // Sync re-keyed entries (e.g. synthetic BS73-CAT-01 -> BS73-055) back into batchKeySet
  for (const tracked of trackedBatchEntries) {
    if (tracked.discoveryKey && state.discoveredCards[tracked.discoveryKey]) {
      batchKeySet.add(tracked.discoveryKey);
    }
  }

  const afterPreImportValidation = validateCatalogImport(
    { setCodes: options?.setCodes },
    deps
  );

  // Step 3: Decide which ready keys are safe to auto-import (conservative for needs_review)
  let importResult: ImportExecutionResult | null = null;
  if (autoImport) {
    const keysToImport = afterPreImportValidation.selectedKeys.filter((k) => {
      const entry = state.discoveredCards[k];
      if (!entry || entry.imported) return false;
      if (mode === 'single') {
        return explicitKeys.includes(k) || batchKeySet.has(k);
      }
      if (mode === 'needs_review') {
        if (!batchKeySet.has(k)) return false;
        // Only promote needs_review entries when multi-signal classifier confirmed a real card with non-synthetic ID
        return (
          entry.classification === 'missing' &&
          entry.wikiPageType === 'confirmed_card' &&
          !isSyntheticCardNumber(entry.card.cardNumber)
        );
      }
      if (options?.setCodes?.length) {
        return scopedSetCodes?.has(normalizeSetCode(entry.sourceSetCode));
      }
      return true;
    });

    if (keysToImport.length > 0) {
      importResult = executeCatalogImport(
        {
          discoveryKeys: keysToImport,
          initiatedByUid: options?.initiatedByUid,
          initiatedByEmail: options?.initiatedByEmail,
          backupId: options?.backupId,
          backupSha256: options?.backupSha256,
          requireVerifiedBackup: true,
          verifiedBackupBundle: options?.verifiedBackupBundle,
          projectId: options?.projectId,
          databaseId: options?.databaseId,
          roundIndex: options?.roundIndex,
          previousBatchId: options?.previousBatchId,
        },
        deps
      );
    } else {
      importResult = {
        addedSetsCount: 0,
        addedCardsCount: 0,
        updatedMetadataCount: 0,
        skippedCount:
          afterPreImportValidation.skippedUncertain +
          afterPreImportValidation.skippedDuplicates +
          afterPreImportValidation.skippedAlreadyImported +
          afterPreImportValidation.skippedInvalid,
        confirmedDuplicatesCount: afterPreImportValidation.confirmedDuplicatesCount,
        importedCards: [],
        importedSets: [],
        rejectedCards: afterPreImportValidation.rejectedCards,
        failedImports: [],
        processedInBatch: 0,
        totalEligible: 0,
        remainingToImport: 0,
        nextCursor: null,
      };
    }
  }

  // Step 4: Recompute honest final diagnostics & retry metrics
  const finalValidation = validateCatalogImport({ setCodes: options?.setCodes }, deps);
  const afterRejectedMap = new Map(finalValidation.rejectedCards.map((r) => [r.discoveryKey, r]));
  const finalFailedMap = new Map(
    (importResult?.failedImports || []).map((f) => [f.discoveryKey, f])
  );

  // Update persisted lastFailedImports: clear anything that succeeded or was removed, retain genuine new failures
  state.lastFailedImports = (importResult?.failedImports || []).slice();

  let matchedExistingCount = 0;
  for (const [key] of beforeRejectedMap.entries()) {
    const stillEntry = state.discoveredCards[key];
    if (
      stillEntry &&
      !stillEntry.imported &&
      !afterRejectedMap.has(key) &&
      (stillEntry.classification === 'matched' || stillEntry.classification === 'updated_metadata')
    ) {
      matchedExistingCount++;
      stillEntry.lastRetryOutcome = 'matched_existing';
    }
  }
  for (const c of importResult?.importedCards || []) {
    for (const d of Object.values(state.discoveredCards)) {
      if (d.card.id === c.id) {
        d.lastRetryOutcome = 'imported';
      }
    }
  }

  let resolvedCount = 0;
  for (const [key] of beforeRejectedMap.entries()) {
    if (!afterRejectedMap.has(key) && !finalFailedMap.has(key)) {
      resolvedCount++;
    }
  }

  const importedCount = importResult?.addedCardsCount ?? 0;
  const updatedExistingCount = importResult?.updatedMetadataCount ?? 0;
  const stillRecoverableCount = finalValidation.rejectedCards.filter(
    (r) => r.recoverable !== false
  ).length;
  const needsReviewRemainingCount = finalValidation.rejectedCards.filter(
    (r) => (r.diagnosticCategory || 'insufficient_identifying_info') === 'insufficient_identifying_info'
  ).length;
  const failedAgainCount =
    (importResult?.failedImports.length ?? 0) +
    Array.from(beforeRejectedMap.keys()).filter((k) => batchKeySet.has(k) && afterRejectedMap.has(k)).length;

  // Group remaining failure reasons cleanly
  const reasonGroups = new Map<
    string,
    { category: RejectionDiagnosticCategory; reason: string; count: number; sampleCardNumbers: string[] }
  >();
  for (const f of importResult?.failedImports || []) {
    const cat = f.diagnosticCategory || 'database_write_failure';
    const gk = `${cat}::${f.reason}`;
    const existing = reasonGroups.get(gk) || {
      category: cat,
      reason: f.reason,
      count: 0,
      sampleCardNumbers: [],
    };
    existing.count++;
    if (existing.sampleCardNumbers.length < 5 && f.cardNumber) {
      existing.sampleCardNumbers.push(f.cardNumber);
    }
    reasonGroups.set(gk, existing);
  }
  for (const r of finalValidation.rejectedCards) {
    const cat = r.diagnosticCategory || 'insufficient_identifying_info';
    const normalizedReason = r.reason.replace(/"[^"]+"/g, '"..."').slice(0, 120);
    const gk = `${cat}::${normalizedReason}`;
    const existing = reasonGroups.get(gk) || {
      category: cat,
      reason: normalizedReason,
      count: 0,
      sampleCardNumbers: [],
    };
    existing.count++;
    if (existing.sampleCardNumbers.length < 5 && r.cardNumber) {
      existing.sampleCardNumbers.push(r.cardNumber);
    }
    reasonGroups.set(gk, existing);
  }

  const retrySummary: CatalogRetrySummary = {
    mode,
    ranAt: nowIso,
    recoverableFound,
    reprocessedCount: Math.max(batchEntries.length, cachedRes.reprocessedCount),
    recoveredToReadyCount: resolvedCount,
    importedCount,
    matchedExistingCount,
    updatedExistingCount,
    extractedFromSetPagesCount,
    nonCardExcludedCount,
    resolvedCount,
    stillRecoverableCount,
    needsReviewRemainingCount,
    failedAgainCount,
    failureReasons: Array.from(reasonGroups.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 15),
    nextCursor,
    remainingBatchCount,
  };

  state.lastRetrySummary = retrySummary;
  saveCatalogScanState(state, deps?.stateFilePath);

  const overview = getCatalogOverview(deps);
  const diagnostics = buildCatalogDiagnosticsSnapshot(deps);

  return {
    reprocessedCount: retrySummary.reprocessedCount,
    recoveredToReadyCount: resolvedCount,
    confirmedDuplicatesCount: finalValidation.confirmedDuplicatesCount,
    validation: finalValidation,
    importResult,
    overview,
    retrySummary,
    diagnostics,
  };
  } finally {
    releasePreMutationScope?.();
    reprocessMutex = false;
  }
}

function hydrateDiscoveredEntryFromBundle(
  entry: DiscoveredCardEntry,
  bundle: WikiPageBundle,
  analysis: ReturnType<typeof classifyWikiPageBundle>
): void {
  const hydrated = hydrateCardFromWikitext(
    {
      ...entry.card,
      needsManualReview: analysis.classification === 'confirmed_non_card',
    },
    bundle.wikitext,
    bundle.pageImages || []
  );

  const blocks = extractTaggedCardTableBlocks(bundle.wikitext);
  const chosen =
    (entry.card.isRevival ? blocks.find((b) => b.isRevival) : blocks.find((b) => !b.isRevival)) ||
    blocks[0];

  let nextNum = entry.card.cardNumber;
  let nextSet = entry.card.setCode;
  let rawArt = entry.rawArtworkFile;

  if (chosen) {
    const fields = parseTemplateFields(chosen.block);
    const explicitNum = cleanWikitextInline(
      fields.cardnum || fields.number || fields.cardno || fields.cardnumber || fields.num || ''
    )
      .replace(/\s+/g, '')
      .trim();
    const imgNum =
      extractCardNumberFromImageField(fields.image) ||
      extractCardNumberFromImageField(fields.bimage) ||
      (bundle.pageImages || []).map((p) => extractCardNumberFromImageField(p)).find(Boolean) ||
      '';
    const extracted = explicitNum || imgNum;
    if (extracted && (isSyntheticCardNumber(nextNum) || !nextNum)) {
      nextNum = normalizeCardNumForCompare(extracted);
    }
    if (nextNum && !isSyntheticCardNumber(nextNum)) {
      const inferredSet = inferCanonicalSetCodeFromCardNumber(
        nextNum,
        entry.card.setCode || entry.sourceSetCode,
        cleanWikitextInline(fields.set1 || fields.set || '')
      );
      if (inferredSet) nextSet = inferredSet;
    }
    if (!rawArt && fields.image) {
      const candidateArt = cleanWikitextInline(fields.image).trim();
      if (candidateArt && /\.(?:png|jpe?g|webp|gif)/i.test(candidateArt)) {
        rawArt = candidateArt;
      }
    }
  }

  const completeness = evaluateCardCompleteness(
    {
      ...hydrated,
      cardNumber: nextNum,
      setCode: nextSet,
      needsManualReview: analysis.classification === 'confirmed_non_card',
    },
    {
      wikitextEmpty: !bundle.wikitext,
      hasCardTable: analysis.hasCardTable,
      isNonCardPage: analysis.classification === 'confirmed_non_card',
      wikiPageType: analysis.classification,
    }
  );

  const wasSyntheticNum = isSyntheticCardNumber(entry.card.cardNumber);
  const nextSetNorm = normalizeSetCode(nextSet) || nextSet;
  const nextId =
    wasSyntheticNum && nextNum && !isSyntheticCardNumber(nextNum)
      ? sanitizeCatalogDocumentId(
          `${nextSetNorm}-${nextNum}${hydrated.isRevival ? '-rv' : ''}`,
          `${nextSetNorm}-${hydrated.name}`
        )
      : hydrated.id;

  entry.rawArtworkFile = rawArt;
  entry.hasArtworkHint = Boolean(rawArt || hydrated.artworkImage);
  entry.card = {
    ...hydrated,
    ...completeness,
    id: nextId,
    cardNumber: nextNum,
    setCode: nextSetNorm,
  };
  entry.incompleteFields = evaluateIncompleteMetadata(entry.card, entry.rawArtworkFile);
}

export function buildCatalogDiagnosticsSnapshot(
  deps?: CatalogDependencies
): CatalogDiagnosticsSnapshot {
  const state = getActiveCatalogState(deps?.stateFilePath);
  const validation = validateCatalogImport({}, deps);
  return {
    rejectedCards: validation.rejectedCards,
    failedImports: state.lastFailedImports || [],
    confirmedDuplicatesCount: validation.confirmedDuplicatesCount,
    nonCardExcludedCount: state.nonCardExcludedCount || 0,
    setPagesReconciledCount: state.setPagesReconciledCount || 0,
    lastRetrySummary: state.lastRetrySummary || null,
    updatedAt: state.updatedAt || new Date().toISOString(),
  };
}

export function getCatalogOverview(deps?: CatalogDependencies): CatalogOverviewSummary {
  const state = getActiveCatalogState(deps?.stateFilePath);
  const setsList = Object.values(state.sets);
  const cardsList = Object.values(state.discoveredCards).filter((c) => !c.excludedAsNonCard);

  const sourceBucketsMap = new Map<SourceCollectionType, SourceCoverageBucket>();
  for (const meta of SOURCE_COVERAGE_META) {
    sourceBucketsMap.set(meta.sourceType, {
      sourceType: meta.sourceType,
      label: meta.label,
      setsDiscovered: 0,
      setsScanned: 0,
      setsPending: 0,
      setsFailed: 0,
      cardsDiscovered: 0,
      cardsMatched: 0,
      cardsMissing: 0,
      cardsImportable: 0,
      status: 'unscanned',
    });
  }

  const setTypeByCode = new Map<string, SourceCollectionType>();
  for (const s of setsList) {
    const sType = classifySetSourceCollection(s);
    setTypeByCode.set(s.setCode.toUpperCase(), sType);
    const b = sourceBucketsMap.get(sType) || sourceBucketsMap.get('supplementary_other')!;
    b.setsDiscovered++;
    if (s.scanStatus === 'completed') b.setsScanned++;
    else if (s.scanStatus === 'failed') b.setsFailed++;
    else b.setsPending++;
  }

  for (const c of cardsList) {
    const sType =
      setTypeByCode.get(c.sourceSetCode.toUpperCase()) ||
      classifySetSourceCollection({
        setCode: c.sourceSetCode,
        name: c.card.setName,
        wikiTitle: c.sourceWikiTitle,
      });
    const b = sourceBucketsMap.get(sType) || sourceBucketsMap.get('supplementary_other')!;
    b.cardsDiscovered++;
    if (c.classification === 'matched') b.cardsMatched++;
    else if (c.classification === 'missing') {
      b.cardsMissing++;
      if (c.card.id && c.card.cardNumber && c.card.name && c.card.setCode) {
        b.cardsImportable++;
      }
    } else if (c.approvedForImport && !c.imported) {
      b.cardsImportable++;
    }
  }

  const sourceCoverage = Array.from(sourceBucketsMap.values()).map((b) => {
    let status: SourceCoverageBucket['status'] = 'unscanned';
    if (b.setsDiscovered === 0) status = 'unscanned';
    else if (b.setsFailed > 0 && b.setsScanned === 0) status = 'failed';
    else if (b.setsScanned === b.setsDiscovered && b.setsFailed === 0 && b.setsPending === 0) {
      status = 'complete';
    } else if (b.setsPending === b.setsDiscovered) {
      status = 'pending';
    } else {
      status = 'partial';
    }
    return { ...b, status };
  });

  const promoTypes = new Set<SourceCollectionType>(['px_series', 'promo_list', 'campaign', 'event_prize']);
  const promoBuckets = sourceCoverage.filter((b) => promoTypes.has(b.sourceType));
  const promoSetsDiscovered = promoBuckets.reduce((s, b) => s + b.setsDiscovered, 0);
  const promoSetsScanned = promoBuckets.reduce((s, b) => s + b.setsScanned, 0);
  const promoCardsFound = promoBuckets.reduce((s, b) => s + b.cardsDiscovered, 0);
  const promoCardsMissing = promoBuckets.reduce((s, b) => s + b.cardsMissing, 0);

  const setsScanned = setsList.filter((s) => s.scanStatus === 'completed').length;
  const setsPending = setsList.filter(
    (s) => s.scanStatus === 'pending' || s.scanStatus === 'scanning'
  ).length;
  const setsFailed = setsList.filter((s) => s.scanStatus === 'failed').length;

  const uniqueCardIdentityKeys = new Set<string>();
  let eligibleForImportCount = 0;
  let rejectedOrSkippedCount = 0;
  for (const c of cardsList) {
    const compKey = `${normalizeSetCode(c.card.setCode || c.sourceSetCode)}::${normalizeCardNumForCompare(
      c.card.cardNumber
    )}::${c.card.isRevival ? 'rv' : 'orig'}::${extractTenseiSideInfo(c.card)?.side || 'S'}`;
    uniqueCardIdentityKeys.add(compKey);
    if (!c.imported) {
      const hasReq =
        Boolean(c.card.id?.trim()) &&
        Boolean(c.card.cardNumber?.trim()) &&
        Boolean(c.card.name?.trim() || c.card.jpName?.trim()) &&
        Boolean(c.card.setCode?.trim()) &&
        c.wikiPageType !== 'confirmed_non_card' &&
        c.wikiPageType !== 'confirmed_set_or_product' &&
        c.wikiPageType !== 'confirmed_card_list';
      if (
        hasReq &&
        (c.classification === 'missing' ||
          (c.approvedForImport &&
            (c.classification === 'updated_metadata' ||
              c.classification === 'uncertain' ||
              c.classification === 'potential_duplicate')))
      ) {
        eligibleForImportCount++;
      } else if (c.classification !== 'matched' && c.classification !== 'updated_metadata') {
        rejectedOrSkippedCount++;
      }
    }
  }

  const remainingToImportCount = eligibleForImportCount;
  const incompleteBuckets = sourceCoverage.filter((b) => b.status !== 'complete');
  const coverageComplete =
    setsList.length > 0 &&
    incompleteBuckets.length === 0 &&
    setsPending === 0 &&
    setsFailed === 0 &&
    remainingToImportCount === 0;
  let coverageWarning: string | null = null;
  if (setsList.length === 0) {
    coverageWarning = 'No Wiki sets discovered yet. Run Discover Wiki Sets to initialize full catalog coverage.';
  } else if (!coverageComplete) {
    const summaryParts = incompleteBuckets
      .filter((b) => b.setsDiscovered > 0 || promoTypes.has(b.sourceType))
      .slice(0, 4)
      .map((b) => `${b.label} (${b.setsScanned}/${b.setsDiscovered} scanned, ${b.setsFailed} failed)`);
    if (remainingToImportCount > 0 && summaryParts.length === 0) {
      summaryParts.push(`${remainingToImportCount} verified cards remaining to import`);
    }
    coverageWarning = `Catalog coverage is NOT complete yet — incomplete source(s): ${summaryParts.join('; ')}`;
  }

  const checkpoint = state.discoveryCheckpoints || createDefaultDiscoveryCheckpoint();
  const failedWikiRequestsCount = Math.max(
    state.failedWikiRequestsCount || 0,
    getWikiRequestStats().failedRequests
  );

  return {
    totalWikiSetsDiscovered: setsList.length,
    totalSetsInBsDatabase: setsList.filter((s) => s.inBsDatabase).length,
    setsScanned,
    setsPending,
    setsFailed,
    numberOnlySetsCount: setsList.filter((s) => s.isNumberOnly).length,
    promoSetsDiscovered,
    promoSetsScanned,
    promoCardsFound,
    promoCardsMissing,
    totalWikiCardsDiscovered: cardsList.length,
    totalUniqueCardsDiscovered: uniqueCardIdentityKeys.size,
    existingCardsMatched: cardsList.filter((c) => c.classification === 'matched').length,
    missingCards: cardsList.filter((c) => c.classification === 'missing').length,
    eligibleForImportCount,
    updatedMetadataCards: cardsList.filter((c) => c.classification === 'updated_metadata').length,
    cardsPendingReview: cardsList.filter(
      (c) =>
        !c.imported &&
        (c.classification === 'uncertain' ||
          c.classification === 'potential_duplicate' ||
          c.classification === 'updated_metadata')
    ).length,
    potentialDuplicates: cardsList.filter((c) => c.classification === 'potential_duplicate').length,
    incompleteMetadataCards: cardsList.filter((c) => c.incompleteFields.length > 0).length,
    missingArtworkCards: cardsList.filter((c) => !c.hasArtworkHint).length,
    importedCardsCount: Object.keys(state.importedCards).length,
    rejectedOrSkippedCount,
    remainingToImportCount,
    failedWikiRequestsCount,
    failedFirestoreWritesCount: state.failedFirestoreWritesCount || 0,
    lastSuccessfulReconciliationAt: state.lastSuccessfulReconciliationAt || null,
    globalDiscoveryCompleted: Boolean(checkpoint.completed),
    globalDiscoveryProcessed: checkpoint.processedGlobalTitles || 0,
    globalDiscoveryTotal: checkpoint.totalGlobalTitlesFound || 0,
    coverageComplete,
    coverageWarning,
    sourceCoverage,
    jobStatus: state.jobStatus,
    currentSetCode: state.currentSetCode,
    scannedSetsCount: state.scannedSetsCount,
    totalSetsToScan: state.totalSetsToScan,
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
    completedAt: state.completedAt,
  };
}

export function getCatalogDashboardSnapshot(
  options?: {
    setFilter?: string;
    classification?: string;
    setCode?: string;
    onlyMissingArtwork?: boolean;
    onlyIncomplete?: boolean;
    limit?: number;
    offset?: number;
  },
  deps?: CatalogDependencies
) {
  const state = getActiveCatalogState(deps?.stateFilePath);
  const overview = getCatalogOverview(deps);

  let sets = Object.values(state.sets);
  if (options?.setFilter && options.setFilter !== 'all') {
    if (options.setFilter === 'number_only') {
      sets = sets.filter((s) => s.isNumberOnly);
    } else if (options.setFilter === 'missing_from_db') {
      sets = sets.filter((s) => !s.inBsDatabase || s.missingCount > 0);
    } else if (options.setFilter === 'promo_special') {
      sets = sets.filter((s) =>
        PROMO_SPECIAL_COLLECTION_TYPES.has(classifySetSourceCollection(s)) || s.category === 'Promo'
      );
    } else {
      sets = sets.filter((s) => s.scanStatus === options.setFilter);
    }
  }
  sets.sort((a, b) => a.setCode.localeCompare(b.setCode));

  let entries = Object.values(state.discoveredCards).filter((e) => !e.excludedAsNonCard);
  if (options?.setCode) {
    const sc = normalizeSetCode(options.setCode);
    const scUpper = options.setCode.trim().toUpperCase();
    entries = entries.filter(
      (e) =>
        normalizeSetCode(e.sourceSetCode) === sc ||
        e.sourceSetCode.toUpperCase() === scUpper
    );
  }
  if (options?.classification && options.classification !== 'all') {
    entries = entries.filter((e) => e.classification === options.classification);
  }
  if (options?.onlyMissingArtwork) {
    entries = entries.filter((e) => !e.hasArtworkHint);
  }
  if (options?.onlyIncomplete) {
    entries = entries.filter((e) => e.incompleteFields.length > 0);
  }

  const totalEntries = entries.length;
  const offset = Math.max(0, options?.offset || 0);
  const limit = Math.min(500, Math.max(10, options?.limit || 100));
  const pagedEntries = entries.slice(offset, offset + limit);

  const diagnostics = buildCatalogDiagnosticsSnapshot(deps);

  return {
    overview,
    sets,
    cards: pagedEntries,
    totalFilteredCards: totalEntries,
    errorLogs: state.errorLogs.slice(-50).reverse(),
    diagnostics,
  };
}

export function getImportedCatalogPayload(deps?: CatalogDependencies): {
  cards: BattleSpiritsCard[];
  sets: ProductSet[];
} {
  const state = getActiveCatalogState(deps?.stateFilePath);
  const sets = Object.values(state.sets).filter((s) => s.inBsDatabase);
  const discoveredByKey = new Map<string, string>();
  for (const d of Object.values(state.discoveredCards || {})) {
    if (d.imported && d.importedAt) {
      if (d.card?.id) discoveredByKey.set(`id:${d.card.id}`, d.importedAt);
      if (d.card?.cardNumber) {
        discoveredByKey.set(`num:${String(d.card.cardNumber).trim().toUpperCase()}`, d.importedAt);
      }
    }
  }
  const cards = Object.values(state.importedCards).map((card) => {
    if (card.importedAt || card.createdAt) return card;
    const discoveredTs =
      discoveredByKey.get(`id:${card.id}`) ||
      discoveredByKey.get(`num:${String(card.cardNumber || '').trim().toUpperCase()}`);
    return discoveredTs ? { ...card, importedAt: discoveredTs } : card;
  });
  return { cards, sets };
}

interface GlobalDiscoverySourceSpec {
  key: string;
  label: string;
  kind: 'embeddedin' | 'category';
  target: string;
}

export const GLOBAL_CARD_DISCOVERY_SOURCES: GlobalDiscoverySourceSpec[] = [
  { key: 'ei:CardTable3', label: 'Template:CardTable3 Transclusions', kind: 'embeddedin', target: 'Template:CardTable3' },
  { key: 'ei:CardTable2', label: 'Template:CardTable2 Transclusions', kind: 'embeddedin', target: 'Template:CardTable2' },
  { key: 'ei:CardTable', label: 'Template:CardTable Transclusions', kind: 'embeddedin', target: 'Template:CardTable' },
  { key: 'cat:Revival Cards', label: 'Category:Revival Cards', kind: 'category', target: 'Category:Revival Cards' },
  { key: 'cat:Magic', label: 'Category:Magic', kind: 'category', target: 'Category:Magic' },
];

export interface GlobalCardDiscoveryResult {
  processedTitles: number;
  newlyDiscoveredCards: number;
  updatedExistingDiscoveries: number;
  nonCardExcluded: number;
  checkpoint: GlobalDiscoveryCheckpointState;
  completed: boolean;
  overview: CatalogOverviewSummary;
  warnings: string[];
}

/**
 * Global Wiki Card Index Discovery with persisted MediaWiki `continue` checkpoints
 * (`eicontinue`, `cmcontinue`). Discovers cards omitted from set tables, promo cards,
 * Revival tabs, Magic/CardTable2 legacy cards, and Tensei Side A/B linked pages without
 * resetting existing records or fabricating missing card metadata.
 */
export async function discoverAllWikiCardsGlobal(
  options?: {
    batchSize?: number;
    resume?: boolean;
    resetCheckpoint?: boolean;
    skipKnownTitles?: boolean;
    sources?: GlobalDiscoverySourceSpec[];
  },
  deps?: CatalogDependencies
): Promise<GlobalCardDiscoveryResult> {
  if (globalDiscoveryMutex) {
    throw new Error('Global card discovery is already running. Wait for the current run to finish.');
  }
  globalDiscoveryMutex = true;
  try {
  const fetchFn = deps?.fetchWikiJsonFn || fetchWikiJson;
  const batchFetchFn = deps?.batchFetchPagesFn || batchFetchWikiPages;
  const state = getActiveCatalogState(deps?.stateFilePath);
  const sourceList =
    options?.sources && options.sources.length > 0
      ? options.sources
      : GLOBAL_CARD_DISCOVERY_SOURCES;

  if (options?.resetCheckpoint || !state.discoveryCheckpoints) {
    state.discoveryCheckpoints = createDefaultDiscoveryCheckpoint();
  }
  const checkpoint = state.discoveryCheckpoints;
  if (checkpoint.completed && !options?.resetCheckpoint && options?.resume) {
    return {
      processedTitles: 0,
      newlyDiscoveredCards: 0,
      updatedExistingDiscoveries: 0,
      nonCardExcluded: 0,
      checkpoint: { ...checkpoint },
      completed: true,
      overview: getCatalogOverview(deps),
      warnings: [],
    };
  }
  if (checkpoint.completed && !options?.resume) {
    state.discoveryCheckpoints = createDefaultDiscoveryCheckpoint();
  }

  const activeCheckpoint = state.discoveryCheckpoints;
  const batchSize =
    typeof options?.batchSize === 'number' && options.batchSize > 0
      ? Math.min(500, Math.floor(options.batchSize))
      : 150;
  const skipKnown = options?.skipKnownTitles !== false;
  const warnings: string[] = [];

  // Index known discovered wiki titles so global sweeps only hydrate uncached/missing pages
  const knownHydratedWikiTitles = new Set<string>();
  if (skipKnown) {
    for (const entry of Object.values(state.discoveredCards)) {
      if (entry.excludedAsNonCard) {
        if (entry.sourceWikiTitle) knownHydratedWikiTitles.add(entry.sourceWikiTitle.toLowerCase());
        continue;
      }
      if (entry.card.isWikiLoaded && !isSyntheticCardNumber(entry.card.cardNumber)) {
        const wt = (entry.sourceWikiTitle || entry.card.wikiTitle || '').trim().toLowerCase();
        if (wt) knownHydratedWikiTitles.add(wt);
      }
    }
  }

  const ensureSetRecordForCode = (rawSetCode: string, sourceLabel: string, fallbackName?: string) => {
    const cleanCode = normalizeSetCode(rawSetCode) || sanitizeSetCode(rawSetCode);
    if (!cleanCode) return null;
    if (!state.sets[cleanCode]) {
      const inferredMeta = inferSetCategoryAndFormats('', cleanCode, fallbackName || cleanCode);
      state.sets[cleanCode] = {
        setCode: cleanCode,
        wikiTitle: fallbackName || cleanCode,
        category: inferredMeta.category,
        name: fallbackName || cleanCode,
        jpName: '',
        productType: inferredMeta.productType,
        releaseDate: inferredMeta.formats.includes('Standard') ? '2026+' : 'Wiki Listing',
        formats: inferredMeta.formats,
        blockLabel: inferredMeta.blockLabel,
        tagline: `${cleanCode} — Discovered via Battle Spirits Wiki Global Card Index.`,
        featuredCardId: `${cleanCode.toLowerCase()}-001`,
        colors: ALL_COLORS,
        totalCardsInSet: 0,
        wikiUrl: `${WIKI_BASE}${encodeURIComponent((fallbackName || cleanCode).replace(/ /g, '_'))}`,
        sources: [sourceLabel],
        sourceCollectionType: classifySetSourceCollection({
          setCode: cleanCode,
          category: inferredMeta.category,
          wikiTitle: fallbackName || cleanCode,
        }),
        isNumberOnly: isNumberOnlySetIdentifier(cleanCode, fallbackName || cleanCode),
        inBsDatabase: false,
        scanStatus: 'completed',
        lastScanAt: new Date().toISOString(),
        lastError: null,
        discoveredCount: 0,
        existingCount: 0,
        missingCount: 0,
        updatedCount: 0,
        uncertainCount: 0,
        duplicateCount: 0,
        incompleteCount: 0,
        missingArtworkCount: 0,
      };
      upsertStoredSetMetadata(state.sets[cleanCode]);
    }
    return state.sets[cleanCode];
  };

  // Fill pendingTitlesQueue from the active MediaWiki continuation stream until we have batchSize candidate titles or exhaust all sources
  let guardLoops = 0;
  while (
    activeCheckpoint.pendingTitlesQueue.length < batchSize &&
    activeCheckpoint.nextSourceIndex < sourceList.length &&
    guardLoops < 20
  ) {
    guardLoops++;
    const source = sourceList[activeCheckpoint.nextSourceIndex];
    if (!source) break;

    if (activeCheckpoint.activeSourceKey !== source.key) {
      activeCheckpoint.activeSourceKey = source.key;
      activeCheckpoint.continueParams = {};
    }

    const params: Record<string, string> =
      source.kind === 'embeddedin'
        ? {
            action: 'query',
            list: 'embeddedin',
            eititle: source.target,
            einamespace: '0',
            eilimit: '500',
            ...activeCheckpoint.continueParams,
          }
        : {
            action: 'query',
            list: 'categorymembers',
            cmtitle: source.target,
            cmnamespace: '0',
            cmlimit: '500',
            ...activeCheckpoint.continueParams,
          };

    try {
      const json = (await fetchFn(params)) as {
        continue?: Record<string, string>;
        query?: {
          embeddedin?: { title?: string }[];
          categorymembers?: { title?: string }[];
        };
      };
      const items =
        source.kind === 'embeddedin'
          ? json.query?.embeddedin || []
          : json.query?.categorymembers || [];

      const fetchedTitles = items
        .map((it) => (it.title || '').trim())
        .filter((t) => Boolean(t) && !CARD_SETS_IGNORE_TITLES.has(t) && !isStrictSystemWikiTitle(t));

      activeCheckpoint.totalGlobalTitlesFound += fetchedTitles.length;

      const existingQueueLower = new Set(
        activeCheckpoint.pendingTitlesQueue.map((t) => t.toLowerCase())
      );
      for (const title of fetchedTitles) {
        const lower = title.toLowerCase();
        if (skipKnown && knownHydratedWikiTitles.has(lower)) {
          activeCheckpoint.processedGlobalTitles++;
          continue;
        }
        if (!existingQueueLower.has(lower)) {
          activeCheckpoint.pendingTitlesQueue.push(title);
          existingQueueLower.add(lower);
        }
      }

      const cont = json.continue;
      if (cont && typeof cont === 'object' && Object.keys(cont).length > 0) {
        activeCheckpoint.continueParams = Object.fromEntries(
          Object.entries(cont).map(([k, v]) => [k, String(v)])
        );
      } else {
        if (!activeCheckpoint.completedSources.includes(source.key)) {
          activeCheckpoint.completedSources.push(source.key);
        }
        activeCheckpoint.nextSourceIndex++;
        activeCheckpoint.activeSourceKey = null;
        activeCheckpoint.continueParams = {};
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : `Global source fetch failed (${source.key})`;
      warnings.push(msg);
      state.failedWikiRequestsCount = Math.max(
        state.failedWikiRequestsCount || 0,
        getWikiRequestStats().failedRequests
      );
      state.errorLogs.push({
        setCode: 'GLOBAL-DISCOVERY',
        page: source.target,
        message: msg,
        timestamp: new Date().toISOString(),
      });
      state.errorLogs = state.errorLogs.slice(-200);
      saveCatalogScanState(state, deps?.stateFilePath);
      break;
    }
  }

  const batchTitles = activeCheckpoint.pendingTitlesQueue.splice(0, batchSize);
  const bundles = batchTitles.length > 0 ? await batchFetchFn(batchTitles) : new Map<string, WikiPageBundle>();

  let newlyDiscoveredCards = 0;
  let updatedExistingDiscoveries = 0;
  let nonCardExcluded = 0;

  for (const title of batchTitles) {
    activeCheckpoint.processedGlobalTitles++;
    const bundle = bundles.get(title);
    if (!bundle?.wikitext) continue;

    const analysis = classifyWikiPageBundle(title, bundle.wikitext, bundle.pageImages || []);
    if (
      analysis.classification === 'confirmed_non_card' ||
      analysis.classification === 'confirmed_set_or_product' ||
      analysis.classification === 'confirmed_card_list'
    ) {
      nonCardExcluded++;
      if (analysis.suggestedCardTitle && !knownHydratedWikiTitles.has(analysis.suggestedCardTitle.toLowerCase())) {
        activeCheckpoint.pendingTitlesQueue.push(analysis.suggestedCardTitle);
      }
      continue;
    }

    // Queue linked Tensei/Rebirth partner title from {{Reborn|...|Partner}} so Side A and Side B are both discovered
    const rebornMatch = bundle.wikitext.match(/\{\{\s*Reborn\s*\|[^|}]+\|([^|}\n]+)\s*\}\}/i);
    if (rebornMatch) {
      const partnerTitle = cleanWikitextInline(rebornMatch[1]).trim();
      if (
        partnerTitle &&
        partnerTitle.toLowerCase() !== title.toLowerCase() &&
        !knownHydratedWikiTitles.has(partnerTitle.toLowerCase()) &&
        !activeCheckpoint.pendingTitlesQueue.some((q) => q.toLowerCase() === partnerTitle.toLowerCase())
      ) {
        activeCheckpoint.pendingTitlesQueue.push(partnerTitle);
      }
    }

    const taggedBlocks = extractTaggedCardTableBlocks(bundle.wikitext);
    const blocksToHydrate = taggedBlocks.length > 0 ? taggedBlocks : [undefined];

    for (const block of blocksToHydrate) {
      const fields = block ? parseTemplateFields(block.block) : {};
      const explicitNum = cleanWikitextInline(
        fields.cardnum || fields.number || fields.cardno || fields.cardnumber || fields.num || ''
      )
        .replace(/[\u2010-\u2015\u2212]/g, '-')
        .replace(/\s+/g, '')
        .trim();
      const imageNum =
        extractCardNumberFromImageField(fields.image) ||
        extractCardNumberFromImageField(fields.bimage) ||
        (bundle.pageImages || []).map((p) => extractCardNumberFromImageField(p)).find(Boolean) ||
        '';

      const releasedHint = cleanWikitextInline(
        fields.set1 || fields.set || fields.releasedjp || fields.released || ''
      );
      const isRevivalBlock = Boolean(block?.isRevival);
      const rawCardNum = explicitNum || imageNum;
      const inferredSet = inferCanonicalSetCodeFromCardNumber(
        rawCardNum,
        releasedHint || (isRevivalBlock ? 'REVIVAL' : 'PROMO-X'),
        releasedHint
      );
      const canonicalSet = normalizeSetCode(inferredSet) || sanitizeSetCode(inferredSet) || 'PROMO-X';
      const setRec = ensureSetRecordForCode(canonicalSet, 'wiki:global-card-index');
      const finalCardNum =
        rawCardNum ||
        `${canonicalSet}-CAT-${crypto
          .createHash('sha1')
          .update(`${canonicalSet}|${title}|${isRevivalBlock ? 'rv' : 'orig'}`)
          .digest('hex')
          .slice(0, 8)
          .toUpperCase()}`;

      const cardId = sanitizeCatalogDocumentId(
        `${canonicalSet}-${finalCardNum}${isRevivalBlock ? '-rv' : ''}`,
        `${canonicalSet}-${title}`
      );
      const baseCard: BattleSpiritsCard = {
        id: cardId,
        cardNumber: finalCardNum,
        name: cleanWikitextInline(fields.engname || fields.name || '') || title.replace(/\s*\([^)]+\)\s*$/, ''),
        jpName: cleanWikitextInline(fields.kanji || fields.jpname || '') || '',
        color: 'Red',
        type: 'Spirit',
        rarity: normalizeRarity(cleanWikitextInline(fields.rarity1 || fields.rarity || '') || 'C'),
        setCode: canonicalSet,
        setName: setRec?.name || canonicalSet,
        formats: setRec?.formats?.length ? setRec.formats : ['Eternal'],
        blockIcon: setRec?.blockLabel || 'Wiki',
        restriction: 'Unlimited',
        isRevival: isRevivalBlock,
        isToken: /-T\d+$/i.test(finalCardNum),
        cost: 0,
        reduction: {},
        symbols: {},
        families: [],
        effects: [],
        keywords: [],
        flavorText: '',
        illustrator: '',
        artworkImage: '',
        artVariant: defaultVariant('Spirit', 'Red'),
        wikiTitle: title,
        wikiUrl: `${WIKI_BASE}${encodeURIComponent(title.replace(/ /g, '_'))}`,
        isWikiLoaded: false,
        rulings: [],
      };

      const hydrated = hydrateCardFromWikitext(
        baseCard,
        bundle.wikitext,
        bundle.pageImages || [],
        block
      );

      let rawArtFile = cleanWikitextInline(fields.image || '').trim();
      if (!rawArtFile && hydrated.artworkImage && !isPlaceholderArtworkUrl(hydrated.artworkImage)) {
        const artParam = extractArtworkFileParam(hydrated.artworkImage);
        if (artParam && isCardArtworkFile(artParam) && !doesFileCardNumberConflict(artParam, hydrated.cardNumber)) {
          rawArtFile = artParam;
        }
      }
      if (!rawArtFile && bundle.pageImages.length > 0) {
        const compactNum = normalizeCardNumForCompare(hydrated.cardNumber).replace(/[^A-Z0-9]/g, '');
        rawArtFile =
          bundle.pageImages.find(
            (img) =>
              isCardArtworkFile(img) &&
              !doesFileCardNumberConflict(img, hydrated.cardNumber) &&
              (!compactNum || img.toUpperCase().replace(/[^A-Z0-9]/g, '').includes(compactNum))
          ) || '';
      }

      const finalCard: BattleSpiritsCard = {
        ...hydrated,
        name: (hydrated.name || hydrated.jpName || hydrated.cardNumber).trim().slice(0, 200),
        setCode: canonicalSet,
        setName: setRec?.name || canonicalSet,
        ...evaluateCardCompleteness(
          { ...hydrated, needsManualReview: false },
          {
            wikitextEmpty: false,
            hasCardTable: analysis.hasCardTable,
            wikiPageType: analysis.classification,
          }
        ),
      };

      const discoveryKey = `${canonicalSet}::${normalizeCardNumForCompare(finalCard.cardNumber)}::${finalCard.isRevival ? 'rv' : 'orig'}::${sanitizeCatalogDocumentId(title, finalCard.cardNumber, 64)}`;
      const existingEntry = state.discoveredCards[discoveryKey];
      const altNames: string[] = [];
      for (const altKey of ['altname', 'alt', 'othername', 'engname']) {
        const val = cleanWikitextInline(fields[altKey] || '').trim();
        if (val && val !== finalCard.name) altNames.push(val);
      }

      if (existingEntry) {
        if (!existingEntry.imported) {
          existingEntry.card = finalCard;
          existingEntry.rawArtworkFile = rawArtFile || existingEntry.rawArtworkFile;
          existingEntry.hasArtworkHint = Boolean(rawArtFile || finalCard.artworkImage);
          existingEntry.incompleteFields = evaluateIncompleteMetadata(finalCard, existingEntry.rawArtworkFile);
          existingEntry.wikiPageType = analysis.classification;
          existingEntry.pageTypeReason = analysis.reason;
          updatedExistingDiscoveries++;
        }
      } else {
        state.discoveredCards[discoveryKey] = {
          discoveryKey,
          card: finalCard,
          sourceSetCode: canonicalSet,
          originalSetCode: canonicalSet,
          sourceWikiTitle: title,
          alternateNames: Array.from(new Set(altNames)),
          rawArtworkFile: rawArtFile,
          hasArtworkHint: Boolean(rawArtFile || finalCard.artworkImage),
          incompleteFields: evaluateIncompleteMetadata(finalCard, rawArtFile),
          parseWarnings: ['Discovered via global Wiki CardTable index'],
          classification: 'missing',
          matchSignals: [],
          matchConfidence: 0,
          metadataDeltas: [],
          approvedForImport: false,
          imported: false,
          importedAt: null,
          wikiPageType: analysis.classification,
          pageTypeReason: analysis.reason,
        };
        newlyDiscoveredCards++;
      }
    }
  }

  activeCheckpoint.completed =
    activeCheckpoint.nextSourceIndex >= sourceList.length &&
    activeCheckpoint.pendingTitlesQueue.length === 0;
  activeCheckpoint.lastGlobalDiscoveryAt = new Date().toISOString();

  compareCatalogWithWiki(deps);
  return {
    processedTitles: batchTitles.length,
    newlyDiscoveredCards,
    updatedExistingDiscoveries,
    nonCardExcluded,
    checkpoint: { ...activeCheckpoint },
    completed: activeCheckpoint.completed,
    overview: getCatalogOverview(deps),
    warnings,
  };
  } finally {
    globalDiscoveryMutex = false;
  }
}

export function recordCloudSyncFailureStats(
  failedWritesCount: number,
  deps?: CatalogDependencies
): CatalogOverviewSummary {
  const state = getActiveCatalogState(deps?.stateFilePath);
  state.failedFirestoreWritesCount = Math.max(0, Math.floor(failedWritesCount));
  saveCatalogScanState(state, deps?.stateFilePath);
  return getCatalogOverview(deps);
}

