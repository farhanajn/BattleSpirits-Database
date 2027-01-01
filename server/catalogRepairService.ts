import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card.ts';
import type { CatalogBackupBundle } from '../src/utils/catalogBackupAndRollback.ts';
import {
  evaluateCardCompleteness,
  extractArtworkFileParam,
  hasMeaningfulEffects,
  isLikelyNonCardWikiTitle,
  isPlaceholderArtworkUrl,
  isSentinelEffectText,
  sanitizeEffectsArray,
  type CardCompletenessHints,
} from '../src/utils/cardCompletion.ts';
import { isValidManualArtworkUrl } from '../src/utils/ManualWikiMapping.ts';
import {
  ImportSafeguardError,
  isAuthorizedLegacyCompleteUnavailable,
  isAuthorizedLegacyPb39Illustrator,
  type SafeguardIssue,
  validateTranslationProvenance,
  validateVerificationHonesty,
} from '../src/utils/importQualitySafeguards.ts';
import {
  batchFetchWikiPages,
  batchVerifyWikiFilesExist,
  cleanWikitextInline,
  extractTaggedCardTableBlocks,
  fetchWikiJson,
  hydrateCardFromWikitext,
  parseTemplateFields,
  type WikiPageBundle,
} from './wikiService.ts';
import {
  doesFileCardNumberConflict,
  expandWikiFileCandidates,
  isCardArtworkFile,
  isNonCardWikiIcon,
  scoreWikiCandidatePage,
} from './wikiCardLookup.ts';
import { findManualCardMapping } from './manualCardMappings.ts';
import {
  assertValidRuntimeImportProvenance,
  getActiveCatalogState,
  isSyntheticCardNumber,
  normalizeSetCode,
  reprocessAndRetryCatalogEntries,
  saveCatalogScanState,
  validateCatalogImport,
  verifyAndTrackPreMutationBackupScope,
  type CatalogDependencies,
  type CatalogScanState,
  type DiscoveredCardEntry,
  type ImportExecutionResult,
  type RejectedCatalogCard,
} from './catalogSyncService.ts';
import { resolveCatalogRuntimeDir } from './catalogStorage.ts';

export type RepairMode =
  | 'all_incomplete'
  | 'artwork_only'
  | 'effects_only'
  | 'retry_matching'
  | 'reprocess_rejected'
  | 'resume';

export interface CatalogAuditSampleRecord {
  id: string;
  cardNumber: string;
  name: string;
  setCode: string;
  wikiTitle?: string;
  artworkImage?: string;
  artworkStatus?: string;
  effectStatus?: string;
  metadataStatus?: string;
  completionStatus?: string;
  isWikiLoaded?: boolean;
  issueSummary: string;
  source: 'public_cards' | 'imported_state' | 'discovered_rejected';
}

export interface CatalogAuditAffectedSet {
  setCode: string;
  setName: string;
  totalCards: number;
  affectedCount: number;
  missingArtworkCount: number;
  missingEffectCount: number;
  missingMetadataCount: number;
  mismatchedCount: number;
}

export interface CatalogAuditReport {
  auditedAt: string;
  verifiedArtworkOnline: boolean;
  totalInspectedCards: number;
  publicCardsCount: number;
  importedStateCount: number;
  discoveredEntriesCount: number;
  completeVerifiedCount: number;
  partialCount: number;
  incompleteCount: number;
  needsReviewCount: number;
  categories: {
    missingArtworkUrl: number;
    placeholderArtwork: number;
    brokenArtworkUrl: number;
    missingEffectText: number;
    unavailableEffectText: number;
    vanillaNoPrintedEffect: number;
    missingMetadata: number;
    mismatchedWikiPage: number;
    skippedOrRejectedEntries: number;
    incompleteDespiteSuccess: number;
  };
  rejectedBreakdown: {
    totalRejected: number;
    recoverable: number;
    confirmedDuplicates: number;
    unrecoverableOrNeedsReview: number;
  };
  affectedSets: CatalogAuditAffectedSet[];
  samples: Record<keyof CatalogAuditReport['categories'], CatalogAuditSampleRecord[]>;
}

export const ARTWORK_ONLY_PERMITTED_FIELDS = [
  'artworkImage',
  'galleryImages',
  'artworkVerified',
  'artworkStatus',
  'completionStatus',
] as const;

export interface CatalogBackupResult {
  backupPath: string;
  sourcePath: string;
  byteSize: number;
  sha256: string;
  createdAt: string;
}

export interface CatalogRollbackResult {
  restoredPath: string;
  backupPath: string;
  byteSize: number;
  sha256: string;
}

export interface CatalogRepairState {
  jobStatus: 'idle' | 'running' | 'paused' | 'completed';
  mode: RepairMode | null;
  startedAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
  totalQueueCount: number;
  processedCount: number;
  remainingIds: string[];
  stats: {
    repairedCards: number;
    repairedArtwork: number;
    repairedEffects: number;
    repairedMetadata: number;
    repairedMatches: number;
    recoveredRejected: number;
    flaggedManualReview: number;
    markedUnavailable: number;
    manualMappingsPreserved: number;
    stillUnresolved: number;
  };
  lastAuditReport?: CatalogAuditReport;
  lastBackupPath?: string;
  lastErrors: Array<{ cardId: string; cardNumber: string; message: string; timestamp: string }>;
}

export interface RepairDependencies {
  stateFilePath?: string;
  publicCardsJsonPath?: string;
  repairStatePath?: string;
  backupDir?: string;
  createBackupFn?: (sourceFilePath: string, backupDir: string) => CatalogBackupResult;
  existingCardsProvider?: () => BattleSpiritsCard[];
  batchFetchPagesFn?: (titles: string[]) => Promise<Map<string, WikiPageBundle>>;
  batchVerifyFilesFn?: (fileNames: string[]) => Promise<Map<string, string | null>>;
  fetchWikiJsonFn?: (params: Record<string, string>) => Promise<Record<string, unknown>>;
}

export interface CatalogRepairBatchResult {
  mode: RepairMode;
  batchProcessedCount: number;
  remainingCount: number;
  jobStatus: CatalogRepairState['jobStatus'];
  stats: CatalogRepairState['stats'];
  repairedSampleIds: string[];
  updatedCards: BattleSpiritsCard[];
  backupResult?: CatalogBackupResult;
  reprocessResult?: {
    reprocessedCount: number;
    recoveredToReadyCount: number;
    addedCardsCount: number;
    retrySummary?: unknown;
  };
  repairState: CatalogRepairState;
}

interface PublicCardsJsonFile {
  version?: number;
  generatedAt?: string;
  banList?: unknown;
  sets?: ProductSet[];
  cards: BattleSpiritsCard[];
}

function getAllowedRepairRoots(): string[] {
  const roots = [
    path.resolve(process.cwd()),
    path.resolve(resolveCatalogRuntimeDir()),
    path.resolve(os.tmpdir()),
  ];
  const out = new Set<string>(roots);
  for (const r of roots) {
    try {
      if (fs.existsSync(r)) {
        out.add(fs.realpathSync(r));
      }
    } catch {
      // ignore realpath failure
    }
  }
  return Array.from(out);
}

function isPathInsideAllowedRoots(resolvedPath: string, roots: string[]): boolean {
  return roots.some(
    (root) => resolvedPath === root || resolvedPath.startsWith(root + path.sep)
  );
}

export function assertConfinedRepairPath(candidatePath: string, label = 'path'): string {
  const raw = String(candidatePath || '').trim();
  if (!raw || raw.includes('\0')) {
    throw new Error(`Invalid ${label}: empty or null-byte path rejected.`);
  }
  if (raw.split(/[/\\]+/).includes('..')) {
    throw new Error(`Invalid ${label}: path traversal ("..") is prohibited.`);
  }
  const resolved = path.resolve(raw);
  const roots = getAllowedRepairRoots();
  if (!isPathInsideAllowedRoots(resolved, roots)) {
    throw new Error(
      `Invalid ${label}: resolved path escapes allowed project/runtime directories.`
    );
  }
  try {
    const existingAncestor = fs.existsSync(resolved) ? resolved : path.dirname(resolved);
    if (fs.existsSync(existingAncestor)) {
      const real = fs.realpathSync(existingAncestor);
      if (!isPathInsideAllowedRoots(real, roots)) {
        throw new Error(
          `Invalid ${label}: target symlink escapes allowed project/runtime directories.`
        );
      }
    }
  } catch (err) {
    if (err instanceof Error && /escapes allowed/i.test(err.message)) {
      throw err;
    }
  }
  return resolved;
}

function getDefaultPublicCardsPath(overridePath?: string): string {
  if (overridePath !== undefined) {
    return assertConfinedRepairPath(overridePath, 'publicCardsJsonPath');
  }
  return path.resolve(process.cwd(), 'public', 'cards.json');
}

function getRepairStatePath(overridePath?: string): string {
  if (overridePath !== undefined) {
    return assertConfinedRepairPath(overridePath, 'repairStatePath');
  }
  return path.join(resolveCatalogRuntimeDir(), 'catalog-repair-state.json');
}

function createEmptyRepairState(): CatalogRepairState {
  return {
    jobStatus: 'idle',
    mode: null,
    startedAt: null,
    updatedAt: null,
    completedAt: null,
    totalQueueCount: 0,
    processedCount: 0,
    remainingIds: [],
    stats: {
      repairedCards: 0,
      repairedArtwork: 0,
      repairedEffects: 0,
      repairedMetadata: 0,
      repairedMatches: 0,
      recoveredRejected: 0,
      flaggedManualReview: 0,
      markedUnavailable: 0,
      manualMappingsPreserved: 0,
      stillUnresolved: 0,
    },
    lastErrors: [],
  };
}

export function loadCatalogRepairState(repairStatePath?: string): CatalogRepairState {
  const target = getRepairStatePath(repairStatePath);
  try {
    if (fs.existsSync(target)) {
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8')) as Partial<CatalogRepairState>;
      const empty = createEmptyRepairState();
      return {
        ...empty,
        ...parsed,
        stats: {
          ...empty.stats,
          ...(parsed.stats || {}),
        },
        remainingIds: Array.isArray(parsed.remainingIds) ? parsed.remainingIds : [],
        lastErrors: Array.isArray(parsed.lastErrors) ? parsed.lastErrors : [],
      };
    }
  } catch {
    // ignore corrupt state file
  }
  return createEmptyRepairState();
}

export function saveCatalogRepairState(
  state: CatalogRepairState,
  repairStatePath?: string
): void {
  const target = getRepairStatePath(repairStatePath);
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    state.updatedAt = new Date().toISOString();
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, target);
  } catch {
    // non-fatal
  }
}

function readPublicCardsFile(publicCardsJsonPath?: string): PublicCardsJsonFile | null {
  const target = getDefaultPublicCardsPath(publicCardsJsonPath);
  try {
    if (!fs.existsSync(target)) return null;
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8')) as PublicCardsJsonFile;
    if (!parsed || !Array.isArray(parsed.cards)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writePublicCardsFile(
  payload: PublicCardsJsonFile,
  publicCardsJsonPath?: string
): void {
  const target = getDefaultPublicCardsPath(publicCardsJsonPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmp, target);
}

let backupSeqCounter = 0;

export function resolveCatalogBackupDir(deps?: Pick<RepairDependencies, 'backupDir' | 'repairStatePath' | 'stateFilePath'>): string {
  if (deps?.backupDir && deps.backupDir.trim()) {
    return assertConfinedRepairPath(deps.backupDir.trim(), 'backupDir');
  }
  const customStatePath = deps?.repairStatePath?.trim() || deps?.stateFilePath?.trim();
  if (customStatePath) {
    const confinedState = assertConfinedRepairPath(customStatePath, 'stateFilePath');
    return path.join(path.dirname(confinedState), 'backups');
  }
  return path.join(resolveCatalogRuntimeDir(), 'backups');
}

export function createVerifiedCatalogBackup(
  publicCardsJsonPath?: string,
  backupDirOverride?: string
): CatalogBackupResult {
  const sourcePath = getDefaultPublicCardsPath(publicCardsJsonPath);
  if (!fs.existsSync(sourcePath)) {
    throw new Error(`Catalog backup failed: source file does not exist (${sourcePath}).`);
  }
  const origStat = fs.statSync(sourcePath);
  if (!origStat.isFile() || origStat.size <= 0) {
    throw new Error(`Catalog backup failed: source file is invalid or empty (${sourcePath}).`);
  }

  const origBytes = fs.readFileSync(sourcePath);
  if (origBytes.byteLength !== origStat.size) {
    throw new Error(`Catalog backup failed: source byte read mismatch for ${sourcePath}.`);
  }

  let parsedSource: PublicCardsJsonFile | null = null;
  try {
    parsedSource = JSON.parse(origBytes.toString('utf8')) as PublicCardsJsonFile;
  } catch (err) {
    throw new Error(
      `Catalog backup failed: source catalog is not valid JSON (${err instanceof Error ? err.message : 'parse error'}).`
    );
  }
  if (!parsedSource || !Array.isArray(parsedSource.cards)) {
    throw new Error('Catalog backup failed: source catalog JSON does not contain a cards array.');
  }

  const targetBackupDir = backupDirOverride
    ? assertConfinedRepairPath(backupDirOverride, 'backupDir')
    : path.join(resolveCatalogRuntimeDir(), 'backups');
  fs.mkdirSync(targetBackupDir, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let backupPath = '';
  for (let attempt = 0; attempt < 25; attempt++) {
    backupSeqCounter = (backupSeqCounter + 1) % 1000000;
    const uniqueSuffix = `${process.pid}-${backupSeqCounter}-${crypto.randomBytes(3).toString('hex')}`;
    const candidate = path.join(targetBackupDir, `cards.backup.${stamp}.${uniqueSuffix}.json`);
    if (!fs.existsSync(candidate)) {
      backupPath = candidate;
      break;
    }
  }
  if (!backupPath) {
    throw new Error('Catalog backup failed: could not allocate a unique backup filename.');
  }

  let createdThisCall = false;
  try {
    fs.writeFileSync(backupPath, origBytes, { flag: 'wx' });
    createdThisCall = true;

    if (!fs.existsSync(backupPath)) {
      throw new Error('Backup file missing immediately after write.');
    }
    const backupStat = fs.statSync(backupPath);
    if (!backupStat.isFile() || backupStat.size !== origBytes.byteLength) {
      throw new Error(
        `Backup byte size mismatch: expected ${origBytes.byteLength}, got ${backupStat.size}.`
      );
    }

    const verifyBytes = fs.readFileSync(backupPath);
    if (Buffer.compare(verifyBytes, origBytes) !== 0) {
      throw new Error('Backup byte-for-byte verification failed.');
    }

    const parsedBackup = JSON.parse(verifyBytes.toString('utf8')) as PublicCardsJsonFile;
    if (!parsedBackup || !Array.isArray(parsedBackup.cards)) {
      throw new Error('Backup JSON verification failed: missing cards array.');
    }

    const sha256 = crypto.createHash('sha256').update(verifyBytes).digest('hex');
    return {
      backupPath,
      sourcePath,
      byteSize: verifyBytes.byteLength,
      sha256,
      createdAt: new Date().toISOString(),
    };
  } catch (err) {
    if (createdThisCall) {
      try {
        if (fs.existsSync(backupPath)) fs.unlinkSync(backupPath);
      } catch {
        // ignore cleanup error
      }
    }
    throw err instanceof Error ? err : new Error(String(err));
  }
}

export function rollbackCatalogFromBackup(
  backupPath: string,
  publicCardsJsonPath?: string
): CatalogRollbackResult {
  const resolvedBackup = assertConfinedRepairPath(backupPath, 'backupPath');
  if (!fs.existsSync(resolvedBackup)) {
    throw new Error(`Catalog rollback failed: backup file does not exist (${resolvedBackup}).`);
  }
  const backupStat = fs.statSync(resolvedBackup);
  if (!backupStat.isFile() || backupStat.size <= 0) {
    throw new Error(`Catalog rollback failed: backup file is invalid or empty (${resolvedBackup}).`);
  }

  const backupBytes = fs.readFileSync(resolvedBackup);
  let parsedBackup: PublicCardsJsonFile | null = null;
  try {
    parsedBackup = JSON.parse(backupBytes.toString('utf8')) as PublicCardsJsonFile;
  } catch (err) {
    throw new Error(
      `Catalog rollback failed: backup file is not valid JSON (${err instanceof Error ? err.message : 'parse error'}).`
    );
  }
  if (!parsedBackup || !Array.isArray(parsedBackup.cards)) {
    throw new Error('Catalog rollback failed: backup JSON does not contain a cards array.');
  }

  const target = getDefaultPublicCardsPath(publicCardsJsonPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.rollback-${process.pid}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, backupBytes);
    const tmpBytes = fs.readFileSync(tmp);
    if (Buffer.compare(tmpBytes, backupBytes) !== 0) {
      throw new Error('Rollback staging verification failed.');
    }
    fs.renameSync(tmp, target);
  } catch (err) {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err instanceof Error ? err : new Error(String(err));
  }

  const restoredBytes = fs.readFileSync(target);
  if (Buffer.compare(restoredBytes, backupBytes) !== 0) {
    throw new Error('Catalog rollback verification failed: restored file does not match backup.');
  }
  const sha256 = crypto.createHash('sha256').update(restoredBytes).digest('hex');
  return {
    restoredPath: target,
    backupPath: resolvedBackup,
    byteSize: restoredBytes.byteLength,
    sha256,
  };
}

function buildCatalogDeps(deps?: RepairDependencies): CatalogDependencies {
  const existingCardsProvider =
    deps?.existingCardsProvider ||
    (deps?.publicCardsJsonPath
      ? () => readPublicCardsFile(deps.publicCardsJsonPath)?.cards || []
      : undefined);
  return {
    stateFilePath: deps?.stateFilePath,
    fetchWikiJsonFn: deps?.fetchWikiJsonFn,
    batchFetchPagesFn: deps?.batchFetchPagesFn,
    existingCardsProvider,
  };
}

function buildInspectedCardPool(
  deps?: RepairDependencies,
  setCodeFilter?: Set<string> | null
): {
  publicPayload: PublicCardsJsonFile | null;
  publicIndexById: Map<string, number>;
  state: CatalogScanState;
  pool: Array<{ card: BattleSpiritsCard; source: 'public_cards' | 'imported_state' }>;
  publicCardsCount: number;
  importedStateCount: number;
} {
  const state = getActiveCatalogState(deps?.stateFilePath);
  const publicPayload = deps?.existingCardsProvider
    ? { cards: deps.existingCardsProvider() }
    : readPublicCardsFile(deps?.publicCardsJsonPath);

  const publicCards = publicPayload?.cards || [];
  const publicIndexById = new Map<string, number>();
  const unified = new Map<
    string,
    { card: BattleSpiritsCard; source: 'public_cards' | 'imported_state' }
  >();

  for (let i = 0; i < publicCards.length; i++) {
    const c = publicCards[i];
    if (!c || !c.id) continue;
    publicIndexById.set(c.id, i);
    unified.set(c.id, { card: c, source: 'public_cards' });
  }

  const importedList = Object.values(state.importedCards || {});
  for (const c of importedList) {
    if (!c || !c.id) continue;
    const prev = unified.get(c.id);
    if (!prev) {
      unified.set(c.id, { card: c, source: 'imported_state' });
    } else if (
      c.lastRepairedAt &&
      (!prev.card.lastRepairedAt || c.lastRepairedAt > prev.card.lastRepairedAt)
    ) {
      unified.set(c.id, { card: c, source: 'public_cards' });
    }
  }

  const pool = Array.from(unified.values()).filter(({ card }) => {
    if (!setCodeFilter || setCodeFilter.size === 0) return true;
    const sc = normalizeSetCode(card.setCode || '');
    return setCodeFilter.has(sc) || setCodeFilter.has((card.setCode || '').trim().toUpperCase());
  });

  return {
    publicPayload,
    publicIndexById,
    state,
    pool,
    publicCardsCount: publicCards.length,
    importedStateCount: importedList.length,
  };
}

function getCardBasicMissingFields(card: BattleSpiritsCard): string[] {
  const missing: string[] = [];
  if (!card.cardNumber?.trim() || isSyntheticCardNumber(card.cardNumber)) {
    missing.push('cardNumber');
  }
  if (!card.name?.trim() && !card.jpName?.trim()) missing.push('name');
  if (!card.setCode?.trim()) missing.push('setCode');
  if (
    !card.isToken &&
    card.type !== 'Magic' &&
    card.type !== 'Nexus' &&
    (!card.families || card.families.length === 0)
  ) {
    missing.push('families');
  }
  if (!card.jpName?.trim()) missing.push('jpName');
  return missing;
}

function isCardSuspectedMismatched(card: BattleSpiritsCard): boolean {
  if (card.needsManualReview) return true;
  if (isLikelyNonCardWikiTitle(card.wikiTitle || card.name)) return true;
  if (!card.wikiTitle?.trim() && !card.isWikiLoaded) return true;
  return false;
}

export function isInvalidGalleryImageEntry(entry?: { url?: string | null } | null): boolean {
  const url = (entry?.url || '').trim();
  if (!url) return true;
  return isPlaceholderArtworkUrl(url) || isNonCardWikiIcon(url);
}

export function cardHasInvalidGalleryImages(card: Partial<BattleSpiritsCard>): boolean {
  return (
    Array.isArray(card.galleryImages) &&
    card.galleryImages.some((g) => isInvalidGalleryImageEntry(g))
  );
}

function doesPrimaryFileConflictWithCard(
  fileParam: string,
  card: Pick<BattleSpiritsCard, 'cardNumber' | 'setCode'>
): boolean {
  if (!fileParam) return false;
  if (!doesFileCardNumberConflict(fileParam, card.cardNumber)) return false;
  if (card.setCode && card.cardNumber && !card.cardNumber.includes('-')) {
    if (!doesFileCardNumberConflict(fileParam, `${card.setCode}-${card.cardNumber}`)) {
      return false;
    }
  }
  return true;
}

function isPrimaryArtworkUsable(
  card: Pick<BattleSpiritsCard, 'artworkImage' | 'cardNumber' | 'setCode'>
): boolean {
  const artRaw = (card.artworkImage || '').trim();
  if (!artRaw) return false;
  if (isPlaceholderArtworkUrl(artRaw) || isNonCardWikiIcon(artRaw)) return false;
  const fileParam = extractArtworkFileParam(artRaw);
  if (fileParam && doesPrimaryFileConflictWithCard(fileParam, card)) return false;
  return true;
}

function hasValidVerifiedPrimaryArtwork(card: BattleSpiritsCard): boolean {
  if (!isPrimaryArtworkUsable(card)) return false;
  if (card.artworkVerified !== true || card.artworkStatus !== 'verified') return false;
  const manual = findManualCardMapping(card);
  if (
    manual?.artworkUrl &&
    /^https?:\/\//i.test(manual.artworkUrl) &&
    isValidManualArtworkUrl(manual.artworkUrl) &&
    card.artworkImage !== manual.artworkUrl
  ) {
    return false;
  }
  return true;
}

function mergeArtworkOnlyCardFields(
  original: BattleSpiritsCard,
  updates: {
    artworkImage: string;
    galleryImages?: BattleSpiritsCard['galleryImages'];
    hasGalleryChange: boolean;
    artworkVerified: boolean;
    artworkStatus: BattleSpiritsCard['artworkStatus'];
    completionStatus: BattleSpiritsCard['completionStatus'];
  }
): BattleSpiritsCard {
  const merged: BattleSpiritsCard = {
    ...original,
    artworkImage: updates.artworkImage,
    artworkVerified: updates.artworkVerified,
    artworkStatus: updates.artworkStatus,
    completionStatus: updates.completionStatus,
  };
  if (updates.hasGalleryChange) {
    if (updates.galleryImages && updates.galleryImages.length > 0) {
      merged.galleryImages = updates.galleryImages;
    } else {
      delete merged.galleryImages;
    }
  }
  if (updates.artworkVerified && Array.isArray(merged.unavailableFields) && merged.unavailableFields.includes('artwork')) {
    merged.unavailableFields = merged.unavailableFields.filter((f) => f !== 'artwork');
  }
  return merged;
}

export function isCardEligibleForRepairMode(
  card: BattleSpiritsCard,
  mode: RepairMode
): boolean {
  const hasRealEffects = hasMeaningfulEffects(card.effects);
  const missingEffects =
    !hasRealEffects &&
    card.effectStatus !== 'no_printed_effect' &&
    card.effectStatus !== 'unavailable';
  const hasSentinel =
    Array.isArray(card.effects) &&
    card.effects.some((e) => !e?.text?.trim() || isSentinelEffectText(e.text));

  const artRaw = (card.artworkImage || '').trim();
  const isPlaceholder = isPlaceholderArtworkUrl(artRaw);
  const isDisallowedPrimary = Boolean(artRaw && isNonCardWikiIcon(artRaw));
  const primaryFileParam = extractArtworkFileParam(artRaw);
  const primaryNumberConflict = Boolean(
    primaryFileParam && doesPrimaryFileConflictWithCard(primaryFileParam, card)
  );
  const missingOrBrokenArt =
    !artRaw ||
    isPlaceholder ||
    isDisallowedPrimary ||
    primaryNumberConflict ||
    card.artworkStatus === 'broken' ||
    card.artworkStatus === 'placeholder' ||
    card.artworkStatus === 'missing';
  const unverifiedLocalArt =
    !card.artworkVerified &&
    card.artworkStatus !== 'unavailable' &&
    Boolean(primaryFileParam);
  const inconsistentVerification =
    Boolean(card.artworkVerified) !== (card.artworkStatus === 'verified') ||
    (card.artworkStatus === 'verified' && missingOrBrokenArt);
  const hasInvalidGallery = cardHasInvalidGalleryImages(card);

  const missingFamilies =
    !card.isToken &&
    card.type !== 'Magic' &&
    card.type !== 'Nexus' &&
    (!card.families || card.families.length === 0);
  const missingJpOrIllust = !card.jpName?.trim();

  if (mode === 'artwork_only') {
    return (
      missingOrBrokenArt ||
      unverifiedLocalArt ||
      inconsistentVerification ||
      card.artworkStatus === 'unavailable' ||
      !card.artworkVerified ||
      hasInvalidGallery
    );
  }
  if (mode === 'effects_only') {
    return missingEffects || hasSentinel || missingFamilies;
  }
  if (mode === 'retry_matching') {
    return (
      !card.isWikiLoaded ||
      !card.wikiTitle?.trim() ||
      Boolean(card.needsManualReview) ||
      isLikelyNonCardWikiTitle(card.wikiTitle || card.name) ||
      card.completionStatus === 'incomplete' ||
      card.completionStatus === 'needs_review' ||
      missingOrBrokenArt ||
      missingEffects
    );
  }
  if (mode === 'reprocess_rejected') {
    return false;
  }

  // 'all_incomplete'
  return (
    card.completionStatus !== 'complete' ||
    !card.isWikiLoaded ||
    missingOrBrokenArt ||
    unverifiedLocalArt ||
    missingEffects ||
    hasSentinel ||
    missingFamilies ||
    missingJpOrIllust ||
    Boolean(card.needsManualReview) ||
    isLikelyNonCardWikiTitle(card.wikiTitle || card.name)
  );
}

/**
 * PHASE 1: Full non-destructive catalog audit across public/cards.json,
 * catalog-sync-state.json importedCards, and discoveredCards (including rejected entries).
 */
export async function auditCatalogRecords(
  options?: {
    setCodes?: string[];
    verifyArtworkOnline?: boolean;
    maxOnlineVerifyCount?: number;
    sampleLimit?: number;
  },
  deps?: RepairDependencies
): Promise<CatalogAuditReport> {
  const setFilter = options?.setCodes?.length
    ? new Set(options.setCodes.map((s) => normalizeSetCode(s)))
    : null;
  const sampleLimit = Math.max(5, Math.min(100, options?.sampleLimit ?? 25));

  const { state, pool, publicCardsCount, importedStateCount } = buildInspectedCardPool(
    deps,
    setFilter
  );

  // Optional live MediaWiki file existence verification for unverified /api/wiki/image?file=... URLs
  const verifiedFileMap = new Map<string, string | null>();
  if (options?.verifyArtworkOnline) {
    const verifyFn = deps?.batchVerifyFilesFn || batchVerifyWikiFilesExist;
    const filesToCheck: string[] = [];
    const seenFiles = new Set<string>();
    const maxCheck = options.maxOnlineVerifyCount ?? 1500;

    for (const { card } of pool) {
      if (filesToCheck.length >= maxCheck) break;
      if (card.artworkVerified || isPlaceholderArtworkUrl(card.artworkImage)) continue;
      const param = extractArtworkFileParam(card.artworkImage);
      if (param && !seenFiles.has(param.toLowerCase())) {
        seenFiles.add(param.toLowerCase());
        filesToCheck.push(param);
      }
    }

    if (filesToCheck.length > 0) {
      const checked = await verifyFn(filesToCheck);
      for (const [k, v] of checked.entries()) {
        verifiedFileMap.set(k, v);
      }
    }
  }

  const samples: CatalogAuditReport['samples'] = {
    missingArtworkUrl: [],
    placeholderArtwork: [],
    brokenArtworkUrl: [],
    missingEffectText: [],
    unavailableEffectText: [],
    vanillaNoPrintedEffect: [],
    missingMetadata: [],
    mismatchedWikiPage: [],
    skippedOrRejectedEntries: [],
    incompleteDespiteSuccess: [],
  };

  const categories: CatalogAuditReport['categories'] = {
    missingArtworkUrl: 0,
    placeholderArtwork: 0,
    brokenArtworkUrl: 0,
    missingEffectText: 0,
    unavailableEffectText: 0,
    vanillaNoPrintedEffect: 0,
    missingMetadata: 0,
    mismatchedWikiPage: 0,
    skippedOrRejectedEntries: 0,
    incompleteDespiteSuccess: 0,
  };

  const pushSample = (
    cat: keyof CatalogAuditReport['categories'],
    rec: CatalogAuditSampleRecord
  ) => {
    categories[cat]++;
    if (samples[cat].length < sampleLimit) {
      samples[cat].push(rec);
    }
  };

  const setIssueMap = new Map<string, CatalogAuditAffectedSet>();
  const ensureSetRow = (card: BattleSpiritsCard): CatalogAuditAffectedSet => {
    const code = (card.setCode || 'UNKNOWN').trim().toUpperCase();
    let row = setIssueMap.get(code);
    if (!row) {
      row = {
        setCode: code,
        setName: card.setName || code,
        totalCards: 0,
        affectedCount: 0,
        missingArtworkCount: 0,
        missingEffectCount: 0,
        missingMetadataCount: 0,
        mismatchedCount: 0,
      };
      setIssueMap.set(code, row);
    }
    return row;
  };

  let completeVerifiedCount = 0;
  let partialCount = 0;
  let incompleteCount = 0;
  let needsReviewCount = 0;

  for (const { card, source } of pool) {
    const setRow = ensureSetRow(card);
    setRow.totalCards++;

    const artRaw = (card.artworkImage || '').trim();
    const isPlaceholder = isPlaceholderArtworkUrl(artRaw);
    const artFileParam = extractArtworkFileParam(artRaw).toLowerCase();
    const onlineChecked =
      artFileParam && verifiedFileMap.has(artFileParam)
        ? verifiedFileMap.get(artFileParam)
        : undefined;

    const evaluated = evaluateCardCompleteness(card, {
      artworkFileExists:
        onlineChecked !== undefined
          ? Boolean(onlineChecked)
          : card.artworkVerified
          ? true
          : undefined,
      isNonCardPage: isLikelyNonCardWikiTitle(card.wikiTitle || card.name),
    });

    if (evaluated.completionStatus === 'complete') completeVerifiedCount++;
    else if (evaluated.completionStatus === 'partial') partialCount++;
    else if (evaluated.completionStatus === 'needs_review') needsReviewCount++;
    else incompleteCount++;

    let cardAffected = false;
    let missingArtFlag = false;
    let missingEffFlag = false;
    let missingMetaFlag = false;
    let mismatchedFlag = false;

    const makeSample = (issueSummary: string): CatalogAuditSampleRecord => ({
      id: card.id,
      cardNumber: card.cardNumber,
      name: card.name,
      setCode: card.setCode,
      wikiTitle: card.wikiTitle,
      artworkImage: card.artworkImage,
      artworkStatus: evaluated.artworkStatus,
      effectStatus: evaluated.effectStatus,
      metadataStatus: evaluated.metadataStatus,
      completionStatus: evaluated.completionStatus,
      isWikiLoaded: card.isWikiLoaded,
      issueSummary,
      source,
    });

    // Artwork categories
    if (isPlaceholder || evaluated.artworkStatus === 'placeholder') {
      pushSample(
        'placeholderArtwork',
        makeSample(`Placeholder/icon artwork URL (${artRaw || 'placeholder'})`)
      );
      cardAffected = true;
      missingArtFlag = true;
    } else if (evaluated.artworkStatus === 'broken' || onlineChecked === null) {
      pushSample(
        'brokenArtworkUrl',
        makeSample(`Broken artwork reference (${artFileParam || artRaw})`)
      );
      cardAffected = true;
      missingArtFlag = true;
    } else if (
      !artRaw ||
      evaluated.artworkStatus === 'missing' ||
      evaluated.artworkStatus === 'unavailable'
    ) {
      pushSample(
        'missingArtworkUrl',
        makeSample(
          evaluated.artworkStatus === 'unavailable'
            ? 'Artwork unavailable on Wiki'
            : !artRaw
            ? 'Empty artworkImage URL'
            : 'Unverified local artwork URL'
        )
      );
      cardAffected = true;
      missingArtFlag = true;
    }

    // Effect text categories
    const hasSentinel =
      Array.isArray(card.effects) &&
      card.effects.some((e) => !e?.text?.trim() || isSentinelEffectText(e.text));

    if (evaluated.effectStatus === 'no_printed_effect') {
      pushSample(
        'vanillaNoPrintedEffect',
        makeSample('Vanilla / No printed effect category')
      );
    } else if (evaluated.effectStatus === 'unavailable') {
      pushSample(
        'unavailableEffectText',
        makeSample('English effect text unavailable on Wiki')
      );
      cardAffected = true;
      missingEffFlag = true;
    } else if (!hasMeaningfulEffects(card.effects) || hasSentinel) {
      pushSample(
        'missingEffectText',
        makeSample(
          hasSentinel
            ? 'Contains sentinel/placeholder effect text'
            : 'Missing English effect text'
        )
      );
      cardAffected = true;
      missingEffFlag = true;
    }

    // Metadata category
    const missingMeta = getCardBasicMissingFields(card);
    if (missingMeta.length > 0) {
      pushSample(
        'missingMetadata',
        makeSample(`Missing metadata field(s): ${missingMeta.join(', ')}`)
      );
      cardAffected = true;
      missingMetaFlag = true;
    }

    // Wiki match / non-card category
    if (isCardSuspectedMismatched(card)) {
      pushSample(
        'mismatchedWikiPage',
        makeSample(
          isLikelyNonCardWikiTitle(card.wikiTitle || card.name)
            ? `Non-card Wiki title "${card.wikiTitle || card.name}"`
            : 'Missing verified Wiki page match / unhydrated'
        )
      );
      cardAffected = true;
      mismatchedFlag = true;
    }

    // Falsely marked complete / wiki-loaded despite missing required fields
    const lacksRequiredEffects =
      !hasMeaningfulEffects(card.effects) &&
      evaluated.effectStatus !== 'no_printed_effect';
    const lacksUsableArt = !artRaw || isPlaceholder || evaluated.artworkStatus === 'broken';
    const lacksCoreMeta =
      !card.isToken &&
      card.type !== 'Magic' &&
      card.type !== 'Nexus' &&
      (!card.families || card.families.length === 0);

    if (
      (card.isWikiLoaded || card.completionStatus === 'complete') &&
      (lacksRequiredEffects || lacksUsableArt || lacksCoreMeta || isLikelyNonCardWikiTitle(card.wikiTitle || card.name))
    ) {
      const reasons: string[] = [];
      if (lacksUsableArt) reasons.push('artwork');
      if (lacksRequiredEffects) reasons.push('effects');
      if (lacksCoreMeta) reasons.push('families');
      if (isLikelyNonCardWikiTitle(card.wikiTitle || card.name)) reasons.push('nonCardTitle');
      pushSample(
        'incompleteDespiteSuccess',
        makeSample(`Marked loaded/complete despite missing: ${reasons.join(', ')}`)
      );
      cardAffected = true;
    }

    if (cardAffected) {
      setRow.affectedCount++;
      if (missingArtFlag) setRow.missingArtworkCount++;
      if (missingEffFlag) setRow.missingEffectCount++;
      if (missingMetaFlag) setRow.missingMetadataCount++;
      if (mismatchedFlag) setRow.mismatchedCount++;
    }
  }

  // Audit skipped / rejected entries in state.discoveredCards
  const catalogDeps = buildCatalogDeps(deps);
  const validation = validateCatalogImport(
    options?.setCodes?.length ? { setCodes: options.setCodes } : undefined,
    catalogDeps
  );
  const discoveredList = Object.values(state.discoveredCards || {});
  const rejectedKeySet = new Set<string>(validation.rejectedCards.map((r) => r.discoveryKey));

  for (const r of validation.rejectedCards) {
    pushSample('skippedOrRejectedEntries', {
      id: r.discoveryKey,
      cardNumber: r.cardNumber,
      name: r.name,
      setCode: r.normalizedSetCode || r.originalSetCode,
      wikiTitle: r.wikiTitle,
      issueSummary: `${r.diagnosticCategory}: ${r.reason}`,
      source: 'discovered_rejected',
    });
  }

  for (const entry of discoveredList) {
    if (entry.imported) continue;
    if (rejectedKeySet.has(entry.discoveryKey)) continue;
    if (
      setFilter &&
      !setFilter.has(normalizeSetCode(entry.sourceSetCode)) &&
      !setFilter.has(entry.sourceSetCode.toUpperCase())
    ) {
      continue;
    }
    if (entry.classification === 'uncertain' || entry.classification === 'potential_duplicate') {
      pushSample('skippedOrRejectedEntries', {
        id: entry.discoveryKey,
        cardNumber: entry.card.cardNumber,
        name: entry.card.name,
        setCode: entry.sourceSetCode,
        wikiTitle: entry.sourceWikiTitle,
        issueSummary: `${entry.classification} (${entry.matchSignals.join(', ')})`,
        source: 'discovered_rejected',
      });
    }
  }

  const affectedSets = Array.from(setIssueMap.values())
    .filter((s) => s.affectedCount > 0)
    .sort((a, b) => b.affectedCount - a.affectedCount);

  const report: CatalogAuditReport = {
    auditedAt: new Date().toISOString(),
    verifiedArtworkOnline: Boolean(options?.verifyArtworkOnline),
    totalInspectedCards: pool.length,
    publicCardsCount,
    importedStateCount,
    discoveredEntriesCount: discoveredList.length,
    completeVerifiedCount,
    partialCount,
    incompleteCount,
    needsReviewCount,
    categories,
    rejectedBreakdown: {
      totalRejected: validation.rejectedCards.length,
      recoverable: validation.rejectedCards.filter((r) => r.recoverable).length,
      confirmedDuplicates: validation.confirmedDuplicatesCount,
      unrecoverableOrNeedsReview: validation.rejectedCards.filter((r) => !r.recoverable).length,
    },
    affectedSets: affectedSets.slice(0, 60),
    samples,
  };

  const repairState = loadCatalogRepairState(deps?.repairStatePath);
  repairState.lastAuditReport = report;
  saveCatalogRepairState(repairState, deps?.repairStatePath);

  return report;
}

/**
 * Checks whether a fetched Wiki page bundle represents the specific printing/card
 * rather than an unrelated or different-set printing sharing a card name.
 */
function doesWikiBundleMatchCardPrinting(
  card: BattleSpiritsCard,
  wikiTitle: string,
  bundle: WikiPageBundle
): { matched: boolean; reason?: string; confidence: number } {
  const blocks = extractTaggedCardTableBlocks(bundle.wikitext || '');
  if (blocks.length === 0) {
    return { matched: false, reason: 'no CardTable template', confidence: 0 };
  }

  const scored = scoreWikiCandidatePage(
    {
      title: wikiTitle,
      wikitext: bundle.wikitext,
      pageImages: bundle.pageImages || [],
    },
    {
      cardNumber: card.cardNumber,
      name: card.name,
      jpName: card.jpName,
      setCode: card.setCode,
      wikiTitle: card.wikiTitle || wikiTitle,
      isRevival: card.isRevival,
    }
  );

  const rawNum = (card.cardNumber || '').trim().toUpperCase();
  const baseNum = rawNum.replace(/\s*\([AB]\)$/i, '').trim();
  const compactNum = baseNum.replace(/[^A-Z0-9]/g, '');
  const targetSet = normalizeSetCode(card.setCode || '');

  // If the card has a real non-synthetic cardNumber and the page explicitly lists cardNumbers,
  // verify that either our cardNumber OR our normalized setCode is actually on this page
  // (so e.g. Johnny Bepp 26RCB02-057 never borrows SD50-CP01 if 26RCB02 is absent).
  if (compactNum && !isSyntheticCardNumber(rawNum) && scored.meta.cardNumbersInPage.length > 0) {
    const pageHasCardNum =
      scored.meta.cardNumbersInPage.some(
        (n) => n.replace(/[^A-Z0-9]/g, '').toUpperCase() === compactNum
      ) ||
      bundle.wikitext.toUpperCase().replace(/[^A-Z0-9]/g, '').includes(compactNum) ||
      (bundle.pageImages || []).some((img) =>
        img.toUpperCase().replace(/[^A-Z0-9]/g, '').includes(compactNum)
      );

    const pageHasSet = Boolean(
      targetSet &&
        scored.meta.sets.some((s) => normalizeSetCode(s) === targetSet)
    );

    if (!pageHasCardNum && !pageHasSet) {
      return {
        matched: false,
        reason: `printing mismatch (${rawNum}/${targetSet} absent on ${wikiTitle}; page has ${scored.meta.cardNumbersInPage.slice(0, 3).join(', ')})`,
        confidence: Math.max(0, scored.score),
      };
    }
  }

  if (!scored.accepted) {
    return {
      matched: false,
      reason: scored.reasons.join('; ') || 'candidate score below threshold',
      confidence: Math.max(0, scored.score),
    };
  }

  return { matched: true, confidence: Math.min(100, scored.score) };
}

/**
 * Searches Battle Spirits Wiki by card number / name / jpName when direct wikiTitle lookup
 * failed or returned a non-card / mismatched page.
 */
async function discoverMatchingWikiTitleForCard(
  card: BattleSpiritsCard,
  fetchWikiJsonFn: (params: Record<string, string>) => Promise<Record<string, unknown>>,
  batchFetchFn: (titles: string[]) => Promise<Map<string, WikiPageBundle>>
): Promise<{ title: string; bundle: WikiPageBundle; confidence: number } | null> {
  const queries: string[] = [];
  const rawNum = (card.cardNumber || '').trim();
  const baseNum = rawNum.replace(/\s*\([AB]\)$/i, '').trim();
  if (baseNum && !isSyntheticCardNumber(baseNum)) {
    queries.push(`"${baseNum}"`);
  }
  const cleanName = (card.name || '')
    .replace(/\s*\(Revival\)\s*/gi, '')
    .replace(/\s*\([AB]\)$/i, '')
    .trim();
  if (cleanName && !isLikelyNonCardWikiTitle(cleanName)) {
    queries.push(cleanName);
  }
  if (card.jpName?.trim()) {
    queries.push(card.jpName.trim());
  }

  const candidateTitles: string[] = [];
  const seenTitles = new Set<string>();
  const addTitle = (t: string) => {
    const clean = (t || '').trim();
    if (!clean || isLikelyNonCardWikiTitle(clean) || seenTitles.has(clean.toLowerCase())) return;
    seenTitles.add(clean.toLowerCase());
    candidateTitles.push(clean);
  };

  for (const q of queries.slice(0, 3)) {
    try {
      const json = (await fetchWikiJsonFn({
        action: 'query',
        list: 'search',
        srsearch: q,
        srnamespace: '0',
        srlimit: '8',
      })) as { query?: { search?: Array<{ title?: string }> } };

      for (const hit of json.query?.search || []) {
        if (hit.title) addTitle(hit.title);
      }
    } catch {
      // ignore individual search failure
    }
    if (candidateTitles.length >= 10) break;
  }

  if (candidateTitles.length === 0) return null;

  const fetched = await batchFetchFn(candidateTitles.slice(0, 10));
  let best: { title: string; bundle: WikiPageBundle; confidence: number } | null = null;

  for (const title of candidateTitles.slice(0, 10)) {
    const bundle = fetched.get(title);
    if (!bundle?.wikitext) continue;
    const check = doesWikiBundleMatchCardPrinting(card, title, bundle);
    if (!check.matched) continue;
    if (!best || check.confidence > best.confidence) {
      best = { title, bundle, confidence: check.confidence };
    }
  }

  return best;
}

function collectCandidateArtworkFilesForCard(
  card: BattleSpiritsCard,
  bundle?: WikiPageBundle
): string[] {
  const candidates: string[] = [];
  const push = (val?: string) => {
    const clean = (val || '').replace(/^File:/i, '').trim();
    if (!clean || !isCardArtworkFile(clean)) return;
    if (doesFileCardNumberConflict(clean, card.cardNumber)) return;
    if (!candidates.some((c) => c.toLowerCase() === clean.toLowerCase())) {
      candidates.push(clean);
    }
  };

  const manual = findManualCardMapping(card);
  if (manual?.fileName) {
    push(manual.fileName);
  }

  const existingParam = extractArtworkFileParam(card.artworkImage);
  const existingParamUsable = Boolean(
    existingParam &&
      !isPlaceholderArtworkUrl(card.artworkImage) &&
      !isNonCardWikiIcon(existingParam) &&
      isCardArtworkFile(existingParam) &&
      !doesFileCardNumberConflict(existingParam, card.cardNumber)
  );

  // If artwork was already verified with a valid non-conflicting file, check it first
  if (card.artworkVerified && existingParamUsable) {
    for (const expanded of expandWikiFileCandidates(existingParam, card.cardNumber, {
      isSideB: /\(B\)$/i.test(card.cardNumber || ''),
      isRevival: card.isRevival,
    })) {
      push(expanded);
    }
  }

  // Verified CardTable |image= takes priority over unverified legacy hints
  if (bundle?.wikitext) {
    const blocks = extractTaggedCardTableBlocks(bundle.wikitext);
    const chosen =
      (card.isRevival ? blocks.find((b) => b.isRevival) : blocks.find((b) => !b.isRevival)) ||
      blocks[0];
    if (chosen) {
      const fields = parseTemplateFields(chosen.block);
      const rawImg = cleanWikitextInline(
        fields.image || fields.image1 || fields.aimage || fields.altimage || fields.secretimage || ''
      ).trim();
      if (rawImg && isCardArtworkFile(rawImg)) {
        for (const expanded of expandWikiFileCandidates(rawImg, card.cardNumber, {
          isSideB: /\(B\)$/i.test(card.cardNumber || ''),
          isRevival: card.isRevival,
        })) {
          push(expanded);
        }
      }
    }
  }

  // Card-number-matched pageImages on the verified card page
  const compactNum = (card.cardNumber || '')
    .trim()
    .toUpperCase()
    .replace(/\s*\([AB]\)$/i, '')
    .replace(/[^A-Z0-9]/g, '');
  if (bundle?.pageImages && bundle.pageImages.length > 0) {
    const numMatchedImages = compactNum
      ? bundle.pageImages.filter(
          (f) =>
            isCardArtworkFile(f) &&
            !doesFileCardNumberConflict(f, card.cardNumber) &&
            f.toUpperCase().replace(/[^A-Z0-9]/g, '').includes(compactNum)
        )
      : [];
    for (const f of numMatchedImages) {
      for (const expanded of expandWikiFileCandidates(f, card.cardNumber, {
        isSideB: /\(B\)$/i.test(card.cardNumber || ''),
        isRevival: card.isRevival,
      })) {
        push(expanded);
      }
    }
  }

  // Unverified existing file= hint only after CardTable & card-number pageImages
  if (!card.artworkVerified && existingParamUsable) {
    for (const expanded of expandWikiFileCandidates(existingParam, card.cardNumber, {
      isSideB: /\(B\)$/i.test(card.cardNumber || ''),
      isRevival: card.isRevival,
    })) {
      push(expanded);
    }
  }

  // Last fallback: cardNumber standard naming (without fabricating URLs unless verified on Wiki)
  if (card.cardNumber && !isSyntheticCardNumber(card.cardNumber)) {
    for (const expanded of expandWikiFileCandidates(undefined, card.cardNumber, {
      isSideB: /\(B\)$/i.test(card.cardNumber),
      isRevival: card.isRevival,
    })) {
      push(expanded);
    }
  }

  return candidates.slice(0, 18);
}

/**
 * PHASE 4 & 5: Non-destructive, targeted, resumable batch repair engine.
 * Processes a batch of cards, verifies Wiki pages & artwork filenames via batch MediaWiki APIs,
 * strips sentinel effect strings, protects ManualWikiMapping entries, flags non-card pages,
 * and persists updated records to public/cards.json & catalog-sync-state.json.
 */
async function runStrictArtworkOnlyRepairBatch(params: {
  requestedMode: RepairMode;
  batchSize: number;
  updatePublic: boolean;
  authorizeStaticCatalogWrite: boolean;
  repairState: CatalogRepairState;
  publicPayload: PublicCardsJsonFile | null;
  publicIndexById: Map<string, number>;
  state: CatalogScanState;
  poolById: Map<string, { card: BattleSpiritsCard; source: 'public_cards' | 'imported_state' }>;
  deps?: RepairDependencies;
}): Promise<CatalogRepairBatchResult> {
  const {
    requestedMode,
    batchSize,
    updatePublic,
    authorizeStaticCatalogWrite,
    repairState,
    publicPayload,
    publicIndexById,
    state,
    poolById,
    deps,
  } = params;

  if (updatePublic && !authorizeStaticCatalogWrite) {
    throw new Error(
      'Static catalog repair refused: updating public/cards.json requires explicit authorizeStaticCatalogWrite authorization.'
    );
  }

  const batchFetchFn = deps?.batchFetchPagesFn || batchFetchWikiPages;
  const batchVerifyFn = deps?.batchVerifyFilesFn || batchVerifyWikiFilesExist;
  const backupFn = deps?.createBackupFn || createVerifiedCatalogBackup;

  // Mandatory verified backup BEFORE any queue, sync state, or public/cards.json mutation
  let backupResult: CatalogBackupResult | undefined;
  if (updatePublic && authorizeStaticCatalogWrite && !deps?.existingCardsProvider) {
    const targetPublicPath = getDefaultPublicCardsPath(deps?.publicCardsJsonPath);
    if (fs.existsSync(targetPublicPath)) {
      backupResult = backupFn(targetPublicPath, resolveCatalogBackupDir(deps));
      repairState.lastBackupPath = backupResult.backupPath;
    }
  }

  const batchIds = repairState.remainingIds.slice(0, batchSize);
  const batchCards = batchIds
    .map((id) => poolById.get(id)?.card)
    .filter((c): c is BattleSpiritsCard => Boolean(c));

  const repairedSampleIds: string[] = [];
  const updatedCards: BattleSpiritsCard[] = [];
  let publicCardsDirty = false;
  let syncStateDirty = false;

  // Step 1: Collect titles ONLY for cards whose primary artwork requires Wiki resolution/validation.
  // NEVER run discoverMatchingWikiTitleForCard or hydrateCardFromWikitext in artwork_only mode.
  const cardsNeedingPrimaryResolution = batchCards.filter(
    (c) => !hasValidVerifiedPrimaryArtwork(c)
  );
  const titlesToFetch: string[] = [];
  const lookupTitleByCardId = new Map<string, string>();
  const seenTitles = new Set<string>();

  for (const card of cardsNeedingPrimaryResolution) {
    const manual = findManualCardMapping(card);
    if (
      manual?.artworkUrl &&
      /^https?:\/\//i.test(manual.artworkUrl) &&
      isValidManualArtworkUrl(manual.artworkUrl)
    ) {
      continue;
    }
    const rawTitle = (manual?.wikiTitle || card.wikiTitle || card.name || '').trim();
    if (rawTitle && !isLikelyNonCardWikiTitle(rawTitle)) {
      lookupTitleByCardId.set(card.id, rawTitle);
      if (!seenTitles.has(rawTitle)) {
        seenTitles.add(rawTitle);
        titlesToFetch.push(rawTitle);
      }
    }
  }

  let fetchedBundles = new Map<string, WikiPageBundle>();
  let wikiFetchFailed = false;
  if (titlesToFetch.length > 0) {
    try {
      fetchedBundles = await batchFetchFn(titlesToFetch);
    } catch (err) {
      wikiFetchFailed = true;
      repairState.lastErrors.push({
        cardId: 'batch-fetch',
        cardNumber: '',
        message: err instanceof Error ? err.message : 'Wiki batch fetch failed',
        timestamp: new Date().toISOString(),
      });
    }
  }

  // Step 2: Gather candidate artwork filenames using artwork-only inspection (no full hydration)
  const stagedCards: Array<{
    original: BattleSpiritsCard;
    manual: ReturnType<typeof findManualCardMapping>;
    primaryAlreadyValidAndVerified: boolean;
    matchedBundle?: WikiPageBundle;
    candidateArtFiles: string[];
    hasGalleryChange: boolean;
    cleanedGallery?: BattleSpiritsCard['galleryImages'];
  }> = [];
  const allFilesToVerify = new Set<string>();

  for (const card of batchCards) {
    const manual = findManualCardMapping(card);
    if (manual) {
      repairState.stats.manualMappingsPreserved++;
    }

    const primaryAlreadyValidAndVerified = hasValidVerifiedPrimaryArtwork(card);
    let hasGalleryChange = false;
    let cleanedGallery = card.galleryImages;
    if (Array.isArray(card.galleryImages)) {
      const filtered = card.galleryImages
        .filter((g) => !isInvalidGalleryImageEntry(g))
        .map((g) => ({ ...g }));
      if (filtered.length !== card.galleryImages.length) {
        hasGalleryChange = true;
        cleanedGallery = filtered.length > 0 ? filtered : undefined;
      }
    }

    let matchedBundle: WikiPageBundle | undefined;
    let candidateArtFiles: string[] = [];

    if (!primaryAlreadyValidAndVerified) {
      const hasValidDirectManualUrl = Boolean(
        manual?.artworkUrl &&
          /^https?:\/\//i.test(manual.artworkUrl) &&
          isValidManualArtworkUrl(manual.artworkUrl)
      );
      if (!hasValidDirectManualUrl) {
        const lookupTitle = lookupTitleByCardId.get(card.id);
        const candidateBundle = lookupTitle ? fetchedBundles.get(lookupTitle) : undefined;
        if (candidateBundle?.wikitext) {
          const check = doesWikiBundleMatchCardPrinting(
            card,
            lookupTitle || card.wikiTitle || card.name,
            candidateBundle
          );
          if (manual || check.matched) {
            matchedBundle = candidateBundle;
          }
        }
        candidateArtFiles = collectCandidateArtworkFilesForCard(card, matchedBundle);
        for (const f of candidateArtFiles) {
          allFilesToVerify.add(f);
        }
      }
    }

    stagedCards.push({
      original: card,
      manual,
      primaryAlreadyValidAndVerified,
      matchedBundle,
      candidateArtFiles,
      hasGalleryChange,
      cleanedGallery,
    });
  }

  // Step 3: Batch verify candidate artwork files via MediaWiki imageinfo
  let verifiedFilesMap = new Map<string, string | null>();
  let wikiVerifyFailed = false;
  if (allFilesToVerify.size > 0) {
    try {
      verifiedFilesMap = await batchVerifyFn(Array.from(allFilesToVerify));
    } catch (err) {
      wikiVerifyFailed = true;
      repairState.lastErrors.push({
        cardId: 'batch-verify',
        cardNumber: '',
        message: err instanceof Error ? err.message : 'Wiki artwork verification failed',
        timestamp: new Date().toISOString(),
      });
    }
  }

  // Step 4: Evaluate & apply allowlisted 5-field artwork-only merge
  for (const item of stagedCards) {
    const {
      original,
      manual,
      primaryAlreadyValidAndVerified,
      matchedBundle,
      candidateArtFiles,
      hasGalleryChange,
      cleanedGallery,
    } = item;

    const origArtUsable = isPrimaryArtworkUsable(original);
    let nextArtworkImage = original.artworkImage;
    const hints: CardCompletenessHints = {};
    let preserveStatusOnLookupFailure = false;

    if (primaryAlreadyValidAndVerified) {
      nextArtworkImage = original.artworkImage;
      hints.artworkFileExists = true;
    } else if (
      manual?.artworkUrl &&
      /^https?:\/\//i.test(manual.artworkUrl) &&
      isValidManualArtworkUrl(manual.artworkUrl)
    ) {
      nextArtworkImage = manual.artworkUrl;
      hints.artworkFileExists = true;
    } else if (wikiFetchFailed || wikiVerifyFailed) {
      if (origArtUsable) {
        nextArtworkImage = original.artworkImage;
        preserveStatusOnLookupFailure = true;
      } else {
        nextArtworkImage = '';
        hints.artworkFileExists = false;
        hints.artworkFailureReason = 'unavailable_on_wiki';
      }
    } else if (candidateArtFiles.length > 0) {
      const hitFile = candidateArtFiles.find((f) => {
        if (!verifiedFilesMap.get(f.toLowerCase())) return false;
        return (
          !isNonCardWikiIcon(f) &&
          !isPlaceholderArtworkUrl(f) &&
          !doesFileCardNumberConflict(f, original.cardNumber)
        );
      });
      if (hitFile) {
        const nextUrl = `/api/wiki/image?file=${encodeURIComponent(hitFile)}`;
        const origFileParam = extractArtworkFileParam(original.artworkImage);
        if (
          manual &&
          origArtUsable
        ) {
          nextArtworkImage = original.artworkImage;
        } else if (
          !origArtUsable ||
          original.artworkStatus === 'broken' ||
          original.artworkStatus !== 'verified' ||
          origFileParam.toLowerCase() !== hitFile.toLowerCase()
        ) {
          nextArtworkImage = nextUrl;
        }
        hints.artworkFileExists = true;
      } else {
        hints.artworkFileExists = false;
        const origFileParam = extractArtworkFileParam(original.artworkImage);
        const hadUsableExistingFileParam = Boolean(
          origFileParam &&
            !isPlaceholderArtworkUrl(original.artworkImage) &&
            !isNonCardWikiIcon(origFileParam) &&
            !doesFileCardNumberConflict(origFileParam, original.cardNumber)
        );
        if (origArtUsable) {
          // Preserve existing valid artwork on failed/absent Wiki lookup rather than erasing it
          nextArtworkImage = original.artworkImage;
          hints.artworkFailureReason =
            !matchedBundle?.wikitext || !hadUsableExistingFileParam
              ? 'unavailable_on_wiki'
              : 'broken_url';
        } else {
          nextArtworkImage = '';
          hints.artworkFailureReason = 'unavailable_on_wiki';
        }
      }
    } else {
      if (origArtUsable) {
        nextArtworkImage = original.artworkImage;
        preserveStatusOnLookupFailure = true;
      } else {
        nextArtworkImage = '';
        hints.artworkFileExists = false;
        hints.artworkFailureReason = 'unavailable_on_wiki';
      }
    }

    const previewForCompleteness: BattleSpiritsCard = {
      ...original,
      artworkImage: nextArtworkImage,
      ...(hasGalleryChange ? { galleryImages: cleanedGallery } : {}),
    };
    const comp = evaluateCardCompleteness(previewForCompleteness, hints);

    const nextArtworkVerified = preserveStatusOnLookupFailure
      ? Boolean(original.artworkVerified)
      : comp.artworkVerified;
    const nextArtworkStatus = preserveStatusOnLookupFailure
      ? original.artworkStatus || (original.artworkVerified ? 'verified' : 'missing')
      : comp.artworkStatus;
    const nextCompletionStatus = preserveStatusOnLookupFailure
      ? original.completionStatus || comp.completionStatus
      : comp.completionStatus;

    const updated = mergeArtworkOnlyCardFields(original, {
      artworkImage: nextArtworkImage,
      galleryImages: cleanedGallery,
      hasGalleryChange,
      artworkVerified: nextArtworkVerified,
      artworkStatus: nextArtworkStatus,
      completionStatus: nextCompletionStatus,
    });

    const artRecovered =
      (!original.artworkVerified && updated.artworkVerified) ||
      (isPlaceholderArtworkUrl(original.artworkImage) && updated.artworkVerified) ||
      (!original.artworkImage && Boolean(updated.artworkImage) && updated.artworkVerified);

    if (artRecovered) repairState.stats.repairedArtwork++;
    if (!matchedBundle && !origArtUsable && !updated.artworkVerified && !primaryAlreadyValidAndVerified) {
      repairState.stats.markedUnavailable++;
    }
    if (artRecovered || hasGalleryChange || updated.completionStatus === 'complete') {
      repairState.stats.repairedCards++;
      if (repairedSampleIds.length < 30) repairedSampleIds.push(updated.id);
    } else {
      repairState.stats.stillUnresolved++;
    }

    updatedCards.push(updated);

    const permittedFieldChanged =
      updated.artworkImage !== original.artworkImage ||
      hasGalleryChange ||
      updated.artworkVerified !== original.artworkVerified ||
      updated.artworkStatus !== original.artworkStatus ||
      updated.completionStatus !== original.completionStatus;

    if (permittedFieldChanged) {
      const origProvCodes = new Set(
        validateTranslationProvenance(original).errors.map((e) => e.code)
      );
      const repairErrors: SafeguardIssue[] = [];
      if (Array.isArray(updated.associatedSetCodes)) {
        const upper = updated.associatedSetCodes.map((s) => String(s || '').trim().toUpperCase());
        if (new Set(upper).size !== upper.length) {
          repairErrors.push({
            code: 'DUPLICATE_REPRINT_ASSOCIATION',
            target: updated.id,
            message: `Duplicate values in associatedSetCodes: [${updated.associatedSetCodes.join(', ')}].`,
          });
        }
      }
      const honesty = validateVerificationHonesty(updated);
      for (const err of honesty.errors) {
        if (err.code === 'COMPLETION_CONTRADICTS_UNAVAILABLE' && isAuthorizedLegacyCompleteUnavailable(updated)) {
          continue;
        }
        if (err.code === 'ILLUSTRATOR_STATUS_CONTRADICTION' && isAuthorizedLegacyPb39Illustrator(updated)) {
          continue;
        }
        repairErrors.push(err);
      }
      const prov = validateTranslationProvenance(updated, { previousCard: original });
      const PREEXISTING_ONLY_CODES = new Set([
        'MISSING_EFFECT_LANGUAGE',
        'MISSING_EFFECT_PROVENANCE',
        'OFFICIAL_EN_NAME_FALSELY_CLAIMED',
        'OFFICIAL_EN_EFFECT_FALSELY_CLAIMED',
      ]);
      for (const err of prov.errors) {
        if (PREEXISTING_ONLY_CODES.has(err.code) && origProvCodes.has(err.code)) {
          continue;
        }
        repairErrors.push(err);
      }
      if (repairErrors.length > 0) {
        throw new ImportSafeguardError('runCatalogRepairBatch (artwork_only)', repairErrors);
      }

      const pubIdx = publicIndexById.get(updated.id);
      if (publicPayload && pubIdx !== undefined) {
        publicPayload.cards[pubIdx] = updated;
        publicCardsDirty = true;
      }
      if (state.importedCards[updated.id]) {
        state.importedCards[updated.id] = mergeArtworkOnlyCardFields(
          state.importedCards[updated.id],
          {
            artworkImage: nextArtworkImage,
            galleryImages: cleanedGallery,
            hasGalleryChange,
            artworkVerified: nextArtworkVerified,
            artworkStatus: nextArtworkStatus,
            completionStatus: nextCompletionStatus,
          }
        );
        syncStateDirty = true;
      }
      for (const d of Object.values(state.discoveredCards)) {
        if (d.matchedExistingId === updated.id || d.card.id === updated.id) {
          d.card = mergeArtworkOnlyCardFields(d.card, {
            artworkImage:
              updated.artworkImage ||
              (isPlaceholderArtworkUrl(d.card.artworkImage) || isNonCardWikiIcon(d.card.artworkImage)
                ? ''
                : d.card.artworkImage),
            galleryImages: cleanedGallery,
            hasGalleryChange,
            artworkVerified: nextArtworkVerified,
            artworkStatus: nextArtworkStatus,
            completionStatus: nextCompletionStatus,
          });
          const fileParam = extractArtworkFileParam(d.card.artworkImage);
          if (
            fileParam &&
            !isPlaceholderArtworkUrl(d.card.artworkImage) &&
            !isNonCardWikiIcon(fileParam)
          ) {
            d.rawArtworkFile = fileParam;
            d.hasArtworkHint = true;
          } else {
            d.rawArtworkFile = '';
            d.hasArtworkHint = false;
          }
          syncStateDirty = true;
        }
      }
    }
  }

  if (syncStateDirty) {
    saveCatalogScanState(state, deps?.stateFilePath);
  }
  if (
    updatePublic &&
    authorizeStaticCatalogWrite &&
    publicCardsDirty &&
    publicPayload &&
    !deps?.existingCardsProvider &&
    repairState.stats.repairedCards > 0
  ) {
    writePublicCardsFile(publicPayload, deps?.publicCardsJsonPath);
  }

  const processedSet = new Set(batchIds);
  repairState.remainingIds = repairState.remainingIds.filter((id) => !processedSet.has(id));
  repairState.processedCount += batchIds.length;
  repairState.jobStatus =
    repairState.remainingIds.length > 0 ? 'paused' : 'completed';
  if (repairState.jobStatus === 'completed') {
    repairState.completedAt = new Date().toISOString();
  }
  saveCatalogRepairState(repairState, deps?.repairStatePath);

  return {
    mode: requestedMode,
    batchProcessedCount: batchIds.length,
    remainingCount: repairState.remainingIds.length,
    jobStatus: repairState.jobStatus,
    stats: { ...repairState.stats },
    repairedSampleIds,
    updatedCards,
    backupResult,
    repairState,
  };
}

let repairMutex = false;

export async function runCatalogRepairBatch(
  options?: {
    mode?: RepairMode;
    setCodes?: string[];
    batchSize?: number;
    updatePublicCardsJson?: boolean;
    authorizeStaticCatalogWrite?: boolean;
    autoImportRecovered?: boolean;
    initiatedByUid?: string;
    initiatedByEmail?: string;
    backupId?: string;
    backupSha256?: string;
    requireVerifiedBackup?: boolean;
    verifiedBackupBundle?: CatalogBackupBundle;
    projectId?: string;
    databaseId?: string;
  },
  deps?: RepairDependencies
): Promise<CatalogRepairBatchResult> {
  if (repairMutex) {
    throw new Error('Catalog repair batch is already running. Wait for the current batch to finish.');
  }
  repairMutex = true;
  try {
  if (deps?.stateFilePath) {
    assertConfinedRepairPath(deps.stateFilePath, 'stateFilePath');
  }
  if (deps?.repairStatePath) {
    assertConfinedRepairPath(deps.repairStatePath, 'repairStatePath');
  }
  if (deps?.publicCardsJsonPath) {
    assertConfinedRepairPath(deps.publicCardsJsonPath, 'publicCardsJsonPath');
  }
  if (deps?.backupDir) {
    assertConfinedRepairPath(deps.backupDir, 'backupDir');
  }

  const updatePublic = options?.updatePublicCardsJson === true;
  const authorizeStaticCatalogWrite = options?.authorizeStaticCatalogWrite === true;
  if (updatePublic && !authorizeStaticCatalogWrite) {
    throw new Error(
      'Static catalog repair refused: updating public/cards.json requires explicit authorizeStaticCatalogWrite authorization.'
    );
  }

  const provenance = assertValidRuntimeImportProvenance(options);

  const mode: RepairMode = options?.mode || 'all_incomplete';
  const batchSize = Math.max(1, Math.min(500, options?.batchSize ?? 120));
  const setFilter = options?.setCodes?.length
    ? new Set(options.setCodes.map((s) => normalizeSetCode(s)))
    : null;

  const repairState = loadCatalogRepairState(deps?.repairStatePath);
  const { publicPayload, publicIndexById, state, pool } = buildInspectedCardPool(
    deps,
    setFilter
  );
  const releasePreMutationScope = verifyAndTrackPreMutationBackupScope(state, provenance, {
    setCodes: options?.setCodes,
  });
  try {
  const poolById = new Map(pool.map((p) => [p.card.id, p]));
  const effectiveMode: RepairMode =
    mode === 'resume' && repairState.mode ? repairState.mode : mode;

  // Build or resume repair queue
  if (mode !== 'resume' || repairState.remainingIds.length === 0) {
    const queueIds = pool
      .filter(({ card }) => isCardEligibleForRepairMode(card, mode))
      .map(({ card }) => card.id);

    repairState.jobStatus = 'running';
    repairState.mode = mode;
    repairState.startedAt = new Date().toISOString();
    repairState.completedAt = null;
    repairState.totalQueueCount = queueIds.length;
    repairState.processedCount = 0;
    repairState.remainingIds = queueIds;
    repairState.stats = createEmptyRepairState().stats;
    repairState.lastErrors = [];
  } else {
    repairState.jobStatus = 'running';
  }

  if (effectiveMode === 'artwork_only') {
    return await runStrictArtworkOnlyRepairBatch({
      requestedMode: mode,
      batchSize,
      updatePublic,
      authorizeStaticCatalogWrite,
      repairState,
      publicPayload,
      publicIndexById,
      state,
      poolById,
      deps,
    });
  }

  const batchFetchFn = deps?.batchFetchPagesFn || batchFetchWikiPages;
  const batchVerifyFn = deps?.batchVerifyFilesFn || batchVerifyWikiFilesExist;
  const fetchJsonFn = deps?.fetchWikiJsonFn || fetchWikiJson;

  const nowIso = new Date().toISOString();
  const batchIds = repairState.remainingIds.slice(0, batchSize);
  const batchCards = batchIds
    .map((id) => poolById.get(id)?.card)
    .filter((c): c is BattleSpiritsCard => Boolean(c));

  const repairedSampleIds: string[] = [];
  const updatedCards: BattleSpiritsCard[] = [];
  let publicCardsDirty = false;
  let syncStateDirty = false;

  // Step 1: Collect titles to fetch in one batched Wiki query
  const needWikiFetch = mode !== 'reprocess_rejected';
  const titlesToFetch: string[] = [];
  const lookupTitleByCardId = new Map<string, string>();
  if (needWikiFetch && batchCards.length > 0) {
    const seen = new Set<string>();
    for (const card of batchCards) {
      const manual = findManualCardMapping(card);
      const rawTitle = (manual?.wikiTitle || card.wikiTitle || card.name || '').trim();
      if (rawTitle && !isLikelyNonCardWikiTitle(rawTitle)) {
        lookupTitleByCardId.set(card.id, rawTitle);
        if (!seen.has(rawTitle)) {
          seen.add(rawTitle);
          titlesToFetch.push(rawTitle);
        }
      }
    }
  }

  const fetchedBundles =
    titlesToFetch.length > 0
      ? await batchFetchFn(titlesToFetch)
      : new Map<string, WikiPageBundle>();

  // Pre-verify which cards need search discovery, and run discovery concurrently (worker pool of 8)
  const searchCache = new Map<string, Record<string, unknown>>();
  const cachedFetchJson = async (params: Record<string, string>) => {
    const cacheKey = JSON.stringify(params);
    const cached = searchCache.get(cacheKey);
    if (cached) return cached;
    const res = await fetchJsonFn(params);
    searchCache.set(cacheKey, res);
    return res;
  };

  const discoveredByCardId = new Map<
    string,
    { title: string; bundle: WikiPageBundle; confidence: number }
  >();
  const discoveryQueue: BattleSpiritsCard[] = [];

  for (const card of batchCards) {
    const manual = findManualCardMapping(card);
    if (manual) continue;
    const lookupTitle = lookupTitleByCardId.get(card.id);
    const candidateBundle = lookupTitle ? fetchedBundles.get(lookupTitle) : undefined;
    let needsSearch = !candidateBundle?.wikitext;
    if (candidateBundle?.wikitext) {
      const check = doesWikiBundleMatchCardPrinting(
        card,
        lookupTitle || card.wikiTitle || card.name,
        candidateBundle
      );
      if (!check.matched) needsSearch = true;
    }
    if (
      needsSearch &&
      (mode === 'retry_matching' ||
        mode === 'all_incomplete' ||
        mode === 'effects_only' ||
        mode === 'resume')
    ) {
      discoveryQueue.push(card);
    }
  }

  if (discoveryQueue.length > 0) {
    let cursor = 0;
    const concurrency = Math.min(8, discoveryQueue.length);
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (true) {
          const idx = cursor++;
          if (idx >= discoveryQueue.length) break;
          const card = discoveryQueue[idx];
          const discovered = await discoverMatchingWikiTitleForCard(
            card,
            cachedFetchJson,
            batchFetchFn
          );
          if (discovered) {
            discoveredByCardId.set(card.id, discovered);
          }
        }
      })
    );
  }

  // Step 2: Hydrate/re-match cards in memory and gather candidate artwork files for batch verification
  const stagedCards: Array<{
    original: BattleSpiritsCard;
    updated: BattleSpiritsCard;
    bundle?: WikiPageBundle;
    hints: CardCompletenessHints;
    manual: ReturnType<typeof findManualCardMapping>;
    candidateArtFiles: string[];
  }> = [];
  const allFilesToVerify = new Set<string>();

  for (const card of batchCards) {
    const manual = findManualCardMapping(card);
    if (manual) {
      repairState.stats.manualMappingsPreserved++;
    }

    const baseSanitizedEffects = sanitizeEffectsArray(card.effects);
    let working: BattleSpiritsCard = {
      ...card,
      effects: baseSanitizedEffects,
    };

    const lookupTitle = lookupTitleByCardId.get(card.id);
    let matchedBundle = lookupTitle ? fetchedBundles.get(lookupTitle) : undefined;
    let hints: CardCompletenessHints = {};

    // Verify if the fetched Wiki bundle actually belongs to this card printing
    if (matchedBundle?.wikitext) {
      const check = doesWikiBundleMatchCardPrinting(
        card,
        lookupTitle || card.wikiTitle || card.name,
        matchedBundle
      );
      if (manual) {
        // Respect manual Wiki title association
        hints.hasCardTable = extractTaggedCardTableBlocks(matchedBundle.wikitext).length > 0;
        hints.wikiMatchConfidence = 100;
      } else if (!check.matched) {
        matchedBundle = undefined;
      } else {
        hints.hasCardTable = true;
        hints.wikiMatchConfidence = check.confidence;
      }
    }

    // Apply pre-discovered Wiki page match if needed
    if (!matchedBundle && !manual) {
      const discovered = discoveredByCardId.get(card.id);
      if (discovered) {
        matchedBundle = discovered.bundle;
        working.wikiTitle = discovered.title;
        working.wikiUrl = `https://battle-spirits.fandom.com/wiki/${encodeURIComponent(
          discovered.title.replace(/\s+/g, '_')
        )}`;
        hints.hasCardTable = true;
        hints.wikiMatchConfidence = discovered.confidence;
        if (card.wikiTitle !== discovered.title) {
          repairState.stats.repairedMatches++;
        }
      }
    }

    if (matchedBundle?.wikitext) {
      const hydrated = hydrateCardFromWikitext(
        working,
        matchedBundle.wikitext,
        matchedBundle.pageImages || []
      );
      if (!hydrated.isWikiLoaded) {
        // Page has wikitext without CardTable
        const isNonCard =
          Boolean(matchedBundle.wikitext.trim()) ||
          isLikelyNonCardWikiTitle(working.wikiTitle || working.name);
        hints.hasCardTable = false;
        hints.isNonCardPage = isNonCard;
        working = {
          ...working,
          isWikiLoaded: false,
          needsManualReview: isNonCard,
        };
        if (isNonCard) repairState.stats.flaggedManualReview++;
      } else {
        hints.hasCardTable = true;
        hints.hasNoPrintedEffectCategory = hydrated.effectStatus === 'no_printed_effect';
        hints.hasJpEffectOnly =
          hydrated.effectStatus === 'unavailable' && !hasMeaningfulEffects(hydrated.effects);

        const nextEffects =
          baseSanitizedEffects.length > 0
            ? baseSanitizedEffects
            : hasMeaningfulEffects(hydrated.effects)
            ? hydrated.effects
            : [];

        const nextFamilies =
          hydrated.families?.length > 0
            ? hydrated.families
            : working.families || [];

        // Keep manual artwork untouched; otherwise upgrade missing/placeholder/icon/conflicting/broken artwork
        const workingFile = extractArtworkFileParam(working.artworkImage);
        const existingArtUsable =
          Boolean(working.artworkImage?.trim()) &&
          !isPlaceholderArtworkUrl(working.artworkImage) &&
          !isNonCardWikiIcon(working.artworkImage) &&
          !doesFileCardNumberConflict(workingFile, working.cardNumber) &&
          working.artworkStatus !== 'broken';
        const hydratedFile = extractArtworkFileParam(hydrated.artworkImage);
        const hydratedArtUsable =
          Boolean(hydrated.artworkImage?.trim()) &&
          !isPlaceholderArtworkUrl(hydrated.artworkImage) &&
          !isNonCardWikiIcon(hydrated.artworkImage) &&
          !doesFileCardNumberConflict(hydratedFile, working.cardNumber);
        const nextArt = manual
          ? card.artworkImage
          : existingArtUsable
          ? working.artworkImage
          : hydratedArtUsable
          ? hydrated.artworkImage
          : '';

        const rawGallery = hydrated.galleryImages?.length
          ? hydrated.galleryImages
          : working.galleryImages;
        const cleanedGallery = Array.isArray(rawGallery)
          ? rawGallery.filter(
              (g) => g?.url && !isPlaceholderArtworkUrl(g.url) && !isNonCardWikiIcon(g.url)
            )
          : undefined;

        working = {
          ...working,
          jpName: working.jpName || hydrated.jpName || '',
          illustrator: working.illustrator || hydrated.illustrator || '',
          flavorText: working.flavorText || hydrated.flavorText || '',
          type: hydrated.type || working.type,
          subtypeLabel: hydrated.subtypeLabel ?? working.subtypeLabel,
          artVariant: hydrated.artVariant || working.artVariant,
          symbols:
            Object.keys(hydrated.symbols || {}).length > 0 || hydrated.type === 'Magic'
              ? hydrated.symbols
              : working.symbols,
          families: nextFamilies,
          effects: nextEffects,
          levels: working.levels?.length ? working.levels : hydrated.levels,
          colors: hydrated.colors?.length ? hydrated.colors : working.colors,
          color: hydrated.color || working.color,
          secondaryColor: hydrated.secondaryColor ?? working.secondaryColor,
          cost:
            Number.isFinite(working.cost) && working.cost > 0
              ? working.cost
              : hydrated.cost,
          keywords: hydrated.keywords?.length ? hydrated.keywords : working.keywords,
          galleryImages: cleanedGallery && cleanedGallery.length > 0 ? cleanedGallery : undefined,
          artworkImage: nextArt,
          artworkVerified: manual
            ? Boolean(working.artworkVerified)
            : nextArt !== card.artworkImage
            ? false
            : working.artworkVerified,
          artworkStatus: manual
            ? working.artworkStatus
            : nextArt !== card.artworkImage
            ? nextArt
              ? 'missing'
              : 'unavailable'
            : working.artworkStatus,
          wikiTitle: manual?.wikiTitle || hydrated.wikiTitle || working.wikiTitle,
          isWikiLoaded: true,
          effectStatus: hydrated.effectStatus,
          effectVerified: hydrated.effectVerified,
          effectLanguage: hydrated.effectLanguage ?? working.effectLanguage,
          effectSource: hydrated.effectSource ?? working.effectSource,
          englishNameStatus: hydrated.englishNameStatus ?? working.englishNameStatus,
          englishEffectStatus: hydrated.englishEffectStatus ?? working.englishEffectStatus,
          unavailableFields: Array.from(
            new Set([
              ...(working.unavailableFields || []),
              ...(hydrated.unavailableFields || []),
            ])
          ),
        };
      }
    } else {
      // Genuine miss on Wiki: do NOT mark isWikiLoaded=true or completionStatus='complete'
      const nonCard = isLikelyNonCardWikiTitle(working.wikiTitle || working.name);
      hints.wikitextEmpty = !nonCard;
      hints.isNonCardPage = nonCard;
      if (!manual && isPlaceholderArtworkUrl(working.artworkImage)) {
        working.artworkImage = '';
      }
      working = {
        ...working,
        isWikiLoaded: false,
        needsManualReview: nonCard || Boolean(working.needsManualReview),
      };
      if (nonCard) repairState.stats.flaggedManualReview++;
      else repairState.stats.markedUnavailable++;
    }

    const candidateArtFiles =
      manual?.artworkUrl && /^https?:\/\//i.test(manual.artworkUrl)
        ? []
        : collectCandidateArtworkFilesForCard(working, matchedBundle);
    for (const f of candidateArtFiles) {
      allFilesToVerify.add(f);
    }

    stagedCards.push({
      original: card,
      updated: working,
      bundle: matchedBundle,
      hints,
      manual,
      candidateArtFiles,
    });
  }

  // Step 3: Batch verify all candidate artwork files against Wiki MediaWiki imageinfo
  const verifiedFilesMap =
    allFilesToVerify.size > 0
      ? await batchVerifyFn(Array.from(allFilesToVerify))
      : new Map<string, string | null>();

  // Step 4: Finalize each staged card's artwork, completeness status & persist changes
  for (const item of stagedCards) {
    const { original, hints, manual, candidateArtFiles, bundle } = item;
    let updated = item.updated;

    if (manual?.artworkUrl && /^https?:\/\//i.test(manual.artworkUrl)) {
      updated.artworkImage = manual.artworkUrl;
      hints.artworkFileExists = true;
    } else if (candidateArtFiles.length > 0) {
      const hitFile = candidateArtFiles.find((f) =>
        Boolean(verifiedFilesMap.get(f.toLowerCase()))
      );
      if (hitFile) {
        const nextUrl = `/api/wiki/image?file=${encodeURIComponent(hitFile)}`;
        const updatedFileParam = extractArtworkFileParam(updated.artworkImage);
        if (
          !manual &&
          (!updated.artworkImage ||
            isPlaceholderArtworkUrl(updated.artworkImage) ||
            isNonCardWikiIcon(updated.artworkImage) ||
            doesFileCardNumberConflict(updatedFileParam, updated.cardNumber) ||
            updated.artworkStatus === 'broken' ||
            updated.artworkStatus !== 'verified' ||
            updatedFileParam.toLowerCase() !== hitFile.toLowerCase())
        ) {
          updated.artworkImage = nextUrl;
        }
        hints.artworkFileExists = true;
      } else {
        hints.artworkFileExists = false;
        const origFileParam = extractArtworkFileParam(original.artworkImage);
        const hadUsableExistingFileParam = Boolean(
          origFileParam &&
            !isPlaceholderArtworkUrl(original.artworkImage) &&
            !isNonCardWikiIcon(origFileParam)
        );
        hints.artworkFailureReason =
          !bundle?.wikitext || !hadUsableExistingFileParam
            ? 'unavailable_on_wiki'
            : 'broken_url';
        if (!manual && (isPlaceholderArtworkUrl(updated.artworkImage) || isNonCardWikiIcon(updated.artworkImage))) {
          updated.artworkImage = '';
        }
      }
    } else {
      hints.artworkFileExists = false;
      hints.artworkFailureReason = 'unavailable_on_wiki';
      if (!manual && (isPlaceholderArtworkUrl(updated.artworkImage) || isNonCardWikiIcon(updated.artworkImage))) {
        updated.artworkImage = '';
      }
    }

    const comp = evaluateCardCompleteness(updated, hints);
    const provisional = {
      ...updated,
      ...comp,
    };

    // Track concrete improvements
    const artRecovered =
      (!original.artworkVerified && comp.artworkVerified) ||
      (isPlaceholderArtworkUrl(original.artworkImage) && comp.artworkVerified) ||
      (!original.artworkImage && Boolean(updated.artworkImage) && comp.artworkVerified);
    const effRecovered =
      !hasMeaningfulEffects(original.effects) &&
      (hasMeaningfulEffects(updated.effects) || comp.effectStatus === 'no_printed_effect');
    const metaRecovered =
      ((!original.families || original.families.length === 0) &&
        Boolean(updated.families?.length)) ||
      (!original.jpName && Boolean(updated.jpName));

    const cardSubstantivelyChanged =
      artRecovered ||
      effRecovered ||
      metaRecovered ||
      provisional.artworkImage !== original.artworkImage ||
      provisional.artworkVerified !== original.artworkVerified ||
      provisional.artworkStatus !== original.artworkStatus ||
      provisional.effectVerified !== original.effectVerified ||
      provisional.effectStatus !== original.effectStatus ||
      provisional.metadataVerified !== original.metadataVerified ||
      provisional.metadataStatus !== original.metadataStatus ||
      provisional.completionStatus !== original.completionStatus ||
      provisional.isWikiLoaded !== original.isWikiLoaded ||
      provisional.needsManualReview !== original.needsManualReview ||
      provisional.wikiTitle !== original.wikiTitle;

    const didRepair = artRecovered || effRecovered || metaRecovered || comp.completionStatus === 'complete';
    updated = {
      ...provisional,
      recordSaved: didRepair || cardSubstantivelyChanged ? true : original.recordSaved,
      ...(didRepair || cardSubstantivelyChanged
        ? { lastAuditAt: nowIso, lastRepairedAt: nowIso }
        : {}),
    };

    if (artRecovered) repairState.stats.repairedArtwork++;
    if (effRecovered) repairState.stats.repairedEffects++;
    if (metaRecovered) repairState.stats.repairedMetadata++;
    if (didRepair) {
      repairState.stats.repairedCards++;
      if (repairedSampleIds.length < 30) repairedSampleIds.push(updated.id);
    } else {
      repairState.stats.stillUnresolved++;
    }
    updatedCards.push(updated);

    if (didRepair || cardSubstantivelyChanged) {
      const origProvCodes = new Set(
        validateTranslationProvenance(original).errors.map((e) => e.code)
      );
      const repairErrors: SafeguardIssue[] = [];
      if (Array.isArray(updated.associatedSetCodes)) {
        const upper = updated.associatedSetCodes.map((s) => String(s || '').trim().toUpperCase());
        if (new Set(upper).size !== upper.length) {
          repairErrors.push({
            code: 'DUPLICATE_REPRINT_ASSOCIATION',
            target: updated.id,
            message: `Duplicate values in associatedSetCodes: [${updated.associatedSetCodes.join(', ')}].`,
          });
        }
      }
      const honesty = validateVerificationHonesty(updated);
      for (const err of honesty.errors) {
        if (err.code === 'COMPLETION_CONTRADICTS_UNAVAILABLE' && isAuthorizedLegacyCompleteUnavailable(updated)) {
          continue;
        }
        if (err.code === 'ILLUSTRATOR_STATUS_CONTRADICTION' && isAuthorizedLegacyPb39Illustrator(updated)) {
          continue;
        }
        repairErrors.push(err);
      }
      const prov = validateTranslationProvenance(updated, { previousCard: original });
      const PREEXISTING_ONLY_CODES = new Set([
        'MISSING_EFFECT_LANGUAGE',
        'MISSING_EFFECT_PROVENANCE',
        'OFFICIAL_EN_NAME_FALSELY_CLAIMED',
        'OFFICIAL_EN_EFFECT_FALSELY_CLAIMED',
      ]);
      for (const err of prov.errors) {
        if (PREEXISTING_ONLY_CODES.has(err.code) && origProvCodes.has(err.code)) {
          continue;
        }
        repairErrors.push(err);
      }
      if (repairErrors.length > 0) {
        throw new ImportSafeguardError('runCatalogRepairBatch', repairErrors);
      }
    }

    // Write back into publicPayload & state.importedCards ONLY when substantive repair/changes occurred
    const pubIdx = publicIndexById.get(updated.id);
    if (updatePublic && authorizeStaticCatalogWrite && cardSubstantivelyChanged && publicPayload && pubIdx !== undefined) {
      publicPayload.cards[pubIdx] = updated;
      publicCardsDirty = true;
    }
    if (state.importedCards[updated.id] && (didRepair || cardSubstantivelyChanged)) {
      state.importedCards[updated.id] = updated;
      syncStateDirty = true;
    }
    // Sync matching discoveredCards entries so catalog comparisons reflect repaired card fields
    for (const d of Object.values(state.discoveredCards)) {
      if (d.matchedExistingId === updated.id || d.card.id === updated.id) {
        d.card = {
          ...d.card,
          jpName: updated.jpName || d.card.jpName,
          illustrator: updated.illustrator || d.card.illustrator,
          flavorText: updated.flavorText || d.card.flavorText,
          families: updated.families?.length ? updated.families : d.card.families,
          effects: updated.effects?.length ? updated.effects : d.card.effects,
          artworkImage:
            updated.artworkImage ||
            (isPlaceholderArtworkUrl(d.card.artworkImage) || isNonCardWikiIcon(d.card.artworkImage)
              ? ''
              : d.card.artworkImage),
          wikiTitle: updated.wikiTitle || d.card.wikiTitle,
          isWikiLoaded: updated.isWikiLoaded,
          artworkVerified: updated.artworkVerified,
          artworkStatus: updated.artworkStatus,
          effectVerified: updated.effectVerified,
          effectStatus: updated.effectStatus,
          metadataVerified: updated.metadataVerified,
          metadataStatus: updated.metadataStatus,
          completionStatus: updated.completionStatus,
          lastRepairedAt: nowIso,
        };
        const fileParam = extractArtworkFileParam(d.card.artworkImage);
        if (fileParam && !isPlaceholderArtworkUrl(d.card.artworkImage) && !isNonCardWikiIcon(fileParam)) {
          d.rawArtworkFile = fileParam;
          d.hasArtworkHint = true;
        } else {
          d.rawArtworkFile = '';
          d.hasArtworkHint = false;
        }
        syncStateDirty = true;
      }
    }
  }

  // Step 5: Handle rejected/skipped discovered entries when requested
  let reprocessResult:
    | {
        reprocessedCount: number;
        recoveredToReadyCount: number;
        addedCardsCount: number;
        retrySummary?: unknown;
      }
    | undefined;

  if (mode === 'reprocess_rejected' || options?.autoImportRecovered) {
    for (const entry of Object.values(state.discoveredCards)) {
      if (entry.imported) continue;
      if (isLikelyNonCardWikiTitle(entry.sourceWikiTitle || entry.card.wikiTitle || entry.card.name)) {
        entry.approvedForImport = false;
        syncStateDirty = true;
      }
    }
    if (syncStateDirty) {
      saveCatalogScanState(state, deps?.stateFilePath);
      syncStateDirty = false;
    }

    const repRes = await reprocessAndRetryCatalogEntries(
      {
        mode: 'recoverable',
        setCodes: options?.setCodes,
        autoImport: Boolean(options?.autoImportRecovered || mode === 'reprocess_rejected'),
        rehydrateSynthetic: true,
        initiatedByUid: provenance.initiatedByUid,
        initiatedByEmail: options?.initiatedByEmail,
        backupId: provenance.backupId,
        backupSha256: provenance.backupSha256,
        requireVerifiedBackup: true,
        verifiedBackupBundle: provenance.bundle,
        projectId: provenance.projectId,
        databaseId: provenance.databaseId,
      },
      buildCatalogDeps(deps)
    );
    const addedCardsCount = repRes.importResult?.addedCardsCount ?? 0;
    repairState.stats.recoveredRejected +=
      repRes.retrySummary?.resolvedCount ?? repRes.recoveredToReadyCount + addedCardsCount;
    reprocessResult = {
      reprocessedCount: repRes.reprocessedCount,
      recoveredToReadyCount: repRes.recoveredToReadyCount,
      addedCardsCount,
      retrySummary: repRes.retrySummary,
    };
  }

  if (syncStateDirty) {
    saveCatalogScanState(state, deps?.stateFilePath);
  }
  if (
    updatePublic &&
    authorizeStaticCatalogWrite &&
    publicCardsDirty &&
    publicPayload &&
    !deps?.existingCardsProvider &&
    repairState.stats.repairedCards > 0
  ) {
    writePublicCardsFile(publicPayload, deps?.publicCardsJsonPath);
  }

  // Advance queue & checkpoint
  const processedSet = new Set(batchIds);
  repairState.remainingIds = repairState.remainingIds.filter((id) => !processedSet.has(id));
  repairState.processedCount += batchIds.length;
  repairState.jobStatus =
    repairState.remainingIds.length > 0 ? 'paused' : 'completed';
  if (repairState.jobStatus === 'completed') {
    repairState.completedAt = new Date().toISOString();
  }
  saveCatalogRepairState(repairState, deps?.repairStatePath);

  return {
    mode,
    batchProcessedCount: batchIds.length,
    remainingCount: repairState.remainingIds.length,
    jobStatus: repairState.jobStatus,
    stats: { ...repairState.stats },
    repairedSampleIds,
    updatedCards,
    reprocessResult,
    repairState,
  };
  } finally {
    releasePreMutationScope();
  }
  } finally {
    repairMutex = false;
  }
}

export function getCatalogRepairStatus(deps?: RepairDependencies): CatalogRepairState {
  return loadCatalogRepairState(deps?.repairStatePath);
}

export function resetCatalogRepairStateForTests(repairStatePath?: string): void {
  const target = getRepairStatePath(repairStatePath);
  try {
    if (fs.existsSync(target)) fs.unlinkSync(target);
  } catch {
    // ignore
  }
}

export type { ImportExecutionResult, RejectedCatalogCard, DiscoveredCardEntry };
