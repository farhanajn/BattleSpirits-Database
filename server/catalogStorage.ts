import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BattleSpiritsCard } from '../src/types/card.ts';
import type {
  CatalogRetrySummary,
  CatalogScanErrorLog,
  CatalogScanState,
  DiscoveredCardEntry,
  DiscoveredSetRecord,
  FailedImportRecord,
  GlobalDiscoveryCheckpointState,
  ImportProgressState,
  RejectedCatalogCard,
} from './catalogSyncService.ts';

export const STORAGE_SCHEMA_VERSION = 2;
export const DISCOVERED_CHUNK_SIZE = 500;
export const DELTA_COMPACTION_THRESHOLD = 1000;
export const SNAPSHOT_BATCH_INTERVAL = 10;
export const MAX_RETAINED_SNAPSHOTS = 3;

export interface ImportBatchJournalRecord {
  batchId: string;
  batchNumber: number;
  status: 'started' | 'committed' | 'interrupted' | 'rolled_back';
  cursorBefore: string | null;
  cursorAfter: string | null;
  plannedKeysCount: number;
  addedCardsCount?: number;
  updatedMetadataCount?: number;
  failedCount?: number;
  remainingToImport?: number;
  reason?: string;
  timestamp: string;
  initiatedByUid?: string;
  initiatedByEmail?: string;
  projectId?: string;
  databaseId?: string;
  backupId?: string;
  backupSha256?: string;
  roundIndex?: number;
  previousBatchId?: string;
  createdCardIds?: string[];
  updatedCardIds?: string[];
  createdSetCodes?: string[];
  updatedSetCodes?: string[];
  postImportCardHashes?: Record<string, string>;
  postImportSetHashes?: Record<string, string>;
  rolledBackAt?: string | null;
  rollbackId?: string | null;
}

export interface ReconciliationSummary {
  totalDiscovered: number;
  totalUniqueIdentities: number;
  matched: number;
  missing: number;
  updatedMetadata: number;
  uncertain: number;
  potentialDuplicate: number;
  imported: number;
  eligibleForImport: number;
  rejectedCount: number;
  updatedAt: string;
}

export interface StorageRecoveryReport {
  storeDir: string;
  mode:
    | 'fresh_empty'
    | 'modular_clean'
    | 'migrated_legacy'
    | 'recovered_from_snapshot'
    | 'replayed_with_repairs';
  recoveredFromSnapshot: boolean;
  snapshotId: string | null;
  corruptFilesDetected: string[];
  corruptJsonlLinesSkipped: number;
  interruptedBatchesRolledBack: number;
  restoredCursor: string | null;
  replayedChunkRecords: number;
  replayedDeltaRecords: number;
  replayedImportedRecords: number;
  historicalProgressLostNotice: string | null;
  timestamp: string;
}

export interface StorageLayoutPaths {
  stateFilePath: string;
  storeDir: string;
  checkpointFile: string;
  setsFile: string;
  discoveredChunksDir: string;
  discoveredDeltasFile: string;
  reconciliationFile: string;
  eligibleKeysFile: string;
  importedCardsFile: string;
  importProgressFile: string;
  importBatchesFile: string;
  failedRecordsFile: string;
  rejectedRecordsFile: string;
  snapshotsDir: string;
  recoveryReportFile: string;
  backupsDir: string;
  rollbackAuditFile: string;
}

interface CheckpointMetadataFile {
  schemaVersion: number;
  jobStatus: CatalogScanState['jobStatus'];
  startedAt: string | null;
  updatedAt: string | null;
  completedAt: string | null;
  totalSetsToScan: number;
  scannedSetsCount: number;
  currentSetCode: string | null;
  pendingSetCodes: string[];
  failedSetCodes: string[];
  errorLogs: CatalogScanErrorLog[];
  lastRetrySummary: CatalogRetrySummary | null;
  nonCardExcludedCount: number;
  setPagesReconciledCount: number;
  discoveryCheckpoints: GlobalDiscoveryCheckpointState;
  failedWikiRequestsCount: number;
  failedFirestoreWritesCount: number;
  lastSuccessfulReconciliationAt: string | null;
  snapshotSeq?: number;
}

type DiscoveredDeltaOp =
  | {
      op: 'upsert';
      discoveryKey: string;
      entry: DiscoveredCardEntry;
      ts: string;
    }
  | {
      op: 'delete';
      discoveryKey: string;
      ts: string;
    };

interface SnapshotManifest {
  schemaVersion: number;
  snapshotId: string;
  seq: number;
  createdAt: string;
  discoveredCount: number;
  importedCount: number;
  setsCount: number;
  lastCursor: string | null;
  lastCommittedBatchNumber: number;
}

interface StoreWriteTracker {
  discoveredVersions: Map<string, string>;
  importedVersions: Map<string, string>;
  setsFingerprint: string;
  checkpointFingerprint: string;
  failedFingerprint: string;
  pendingDeltaLines: number;
  importedFileLines: number;
  batchesSinceSnapshot: number;
  snapshotSeq: number;
  nextBatchNumber: number;
}

const writeTrackers = new Map<string, StoreWriteTracker>();

export function resolveCatalogRuntimeDir(overrideDir?: string): string {
  if (overrideDir && overrideDir.trim()) {
    return path.resolve(overrideDir.trim());
  }
  const envDir =
    process.env.BSDATABASE_RUNTIME_DIR?.trim() || process.env.CATALOG_RUNTIME_DIR?.trim();
  if (envDir) {
    return path.resolve(envDir);
  }
  return path.resolve(process.cwd(), '.runtime', 'catalog-sync');
}

export function getDefaultCatalogStateFile(overrideDir?: string): string {
  return path.join(resolveCatalogRuntimeDir(overrideDir), 'catalog-sync-state.json');
}

export function resolveStorageLayout(stateFilePath?: string): StorageLayoutPaths {
  const resolvedStateFile = path.resolve(stateFilePath || getDefaultCatalogStateFile());
  const baseName = path.basename(resolvedStateFile);
  const storeDir =
    baseName === 'catalog-sync-state.json'
      ? path.dirname(resolvedStateFile)
      : path.join(
          path.dirname(resolvedStateFile),
          `.${path.basename(resolvedStateFile, path.extname(resolvedStateFile))}-store`
        );

  return {
    stateFilePath: resolvedStateFile,
    storeDir,
    checkpointFile: path.join(storeDir, 'checkpoint.json'),
    setsFile: path.join(storeDir, 'sets.json'),
    discoveredChunksDir: path.join(storeDir, 'discovered-chunks'),
    discoveredDeltasFile: path.join(storeDir, 'discovered-deltas.jsonl'),
    reconciliationFile: path.join(storeDir, 'reconciliation.json'),
    eligibleKeysFile: path.join(storeDir, 'eligible-keys.json'),
    importedCardsFile: path.join(storeDir, 'imported-cards.jsonl'),
    importProgressFile: path.join(storeDir, 'import-progress.json'),
    importBatchesFile: path.join(storeDir, 'import-batches.jsonl'),
    failedRecordsFile: path.join(storeDir, 'failed-records.jsonl'),
    rejectedRecordsFile: path.join(storeDir, 'rejected-records.jsonl'),
    snapshotsDir: path.join(storeDir, 'snapshots'),
    recoveryReportFile: path.join(storeDir, 'last-recovery.json'),
    backupsDir: path.join(storeDir, 'backups'),
    rollbackAuditFile: path.join(storeDir, 'rollback-audit.jsonl'),
  };
}

function ensureDir(dirPath: string): void {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

export function writeTextAtomic(filePath: string, content: string): void {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function writeJsonAtomic(filePath: string, data: unknown, pretty = false): void {
  writeTextAtomic(filePath, pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data));
}

export function appendJsonlLines(filePath: string, records: unknown[]): void {
  if (records.length === 0) return;
  ensureDir(path.dirname(filePath));
  const lines = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  fs.appendFileSync(filePath, lines, 'utf8');
}

export function* iterateJsonlFile<T = unknown>(
  filePath: string,
  options?: { onCorruptLine?: (lineNumber: number, error: unknown) => void }
): Generator<T, void, unknown> {
  if (!fs.existsSync(filePath)) return;
  const fd = fs.openSync(filePath, 'r');
  const CHUNK_BYTES = 64 * 1024;
  const buf = Buffer.allocUnsafe(CHUNK_BYTES);
  let leftover = '';
  let lineNumber = 0;
  try {
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, CHUNK_BYTES, null)) > 0) {
      const piece = leftover + buf.toString('utf8', 0, bytesRead);
      const lines = piece.split('\n');
      leftover = lines.pop() ?? '';
      for (const rawLine of lines) {
        lineNumber++;
        const trimmed = rawLine.trim();
        if (!trimmed) continue;
        try {
          yield JSON.parse(trimmed) as T;
        } catch (err) {
          options?.onCorruptLine?.(lineNumber, err);
        }
      }
    }
    if (leftover.trim()) {
      lineNumber++;
      try {
        yield JSON.parse(leftover.trim()) as T;
      } catch (err) {
        options?.onCorruptLine?.(lineNumber, err);
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

export function* iterateChunkedJsonlDirectory<T = unknown>(
  chunksDir: string,
  options?: { onCorruptLine?: (file: string, lineNumber: number, error: unknown) => void }
): Generator<T, void, unknown> {
  if (!fs.existsSync(chunksDir)) return;
  const files = fs
    .readdirSync(chunksDir)
    .filter((f) => /^chunk-\d+\.jsonl$/i.test(f))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  for (const file of files) {
    const full = path.join(chunksDir, file);
    yield* iterateJsonlFile<T>(full, {
      onCorruptLine: (lineNumber, err) => options?.onCorruptLine?.(file, lineNumber, err),
    });
  }
}

export function buildStableDiscoveredIdentityKey(entry: DiscoveredCardEntry): string {
  const setPart = (entry.card?.setCode || entry.sourceSetCode || '').trim().toUpperCase();
  const numPart = (entry.card?.cardNumber || '').trim().toUpperCase().replace(/\s+/g, '');
  const revPart = entry.card?.isRevival ? 'rv' : 'orig';
  const subtype = (entry.card?.subtypeLabel || '').toLowerCase();
  const sidePart = subtype.includes('side b')
    ? 'B'
    : subtype.includes('side a')
    ? 'A'
    : /\(B\)$/i.test(numPart)
    ? 'B'
    : /\(A\)$/i.test(numPart)
    ? 'A'
    : 'S';
  const titlePart = (entry.card?.wikiTitle || entry.sourceWikiTitle || entry.card?.name || '')
    .trim()
    .toLowerCase();
  return `${setPart}|${numPart}|${revPart}|${sidePart}|${titlePart}`;
}

function choosePreferredDiscoveredEntry(
  existing: DiscoveredCardEntry | undefined,
  incoming: DiscoveredCardEntry
): DiscoveredCardEntry {
  if (!existing) return incoming;
  if (incoming.imported && !existing.imported) return incoming;
  if (existing.imported && !incoming.imported) return existing;
  if (incoming.importedAt && (!existing.importedAt || incoming.importedAt > existing.importedAt)) {
    return incoming;
  }
  if (incoming.card?.isWikiLoaded && !existing.card?.isWikiLoaded) return incoming;
  if (incoming.approvedForImport && !existing.approvedForImport) return incoming;
  return incoming;
}

export async function streamChunkedCatalogEntries(
  stateFilePath: string | undefined,
  options: {
    batchSize?: number;
    onBatch: (entries: DiscoveredCardEntry[]) => void | Promise<void>;
  }
): Promise<{
  totalStreamed: number;
  deduplicatedUnique: number;
  duplicateDropped: number;
  chunkFilesRead: number;
}> {
  const layout = resolveStorageLayout(stateFilePath);
  const batchSize = Math.max(1, Math.min(2000, Math.floor(options.batchSize ?? 250)));
  const seenKeys = new Set<string>();
  const seenIdentities = new Set<string>();
  let totalStreamed = 0;
  let deduplicatedUnique = 0;
  let duplicateDropped = 0;
  let chunkFilesRead = 0;
  let buffer: DiscoveredCardEntry[] = [];

  const flushBuffer = async () => {
    if (buffer.length === 0) return;
    const slice = buffer;
    buffer = [];
    await options.onBatch(slice);
  };

  if (fs.existsSync(layout.discoveredChunksDir)) {
    const files = fs
      .readdirSync(layout.discoveredChunksDir)
      .filter((f) => /^chunk-\d+\.jsonl$/i.test(f))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

    for (const file of files) {
      chunkFilesRead++;
      const fullPath = path.join(layout.discoveredChunksDir, file);
      for (const entry of iterateJsonlFile<DiscoveredCardEntry>(fullPath)) {
        if (!entry || !entry.discoveryKey) continue;
        totalStreamed++;
        const identity = buildStableDiscoveredIdentityKey(entry);
        if (seenKeys.has(entry.discoveryKey) || seenIdentities.has(identity)) {
          duplicateDropped++;
          continue;
        }
        seenKeys.add(entry.discoveryKey);
        seenIdentities.add(identity);
        deduplicatedUnique++;
        buffer.push(entry);
        if (buffer.length >= batchSize) {
          await flushBuffer();
        }
      }
    }
  }

  // Also stream any uncompacted delta upserts
  if (fs.existsSync(layout.discoveredDeltasFile)) {
    for (const delta of iterateJsonlFile<DiscoveredDeltaOp>(layout.discoveredDeltasFile)) {
      if (!delta || delta.op !== 'upsert' || !delta.entry?.discoveryKey) continue;
      totalStreamed++;
      const identity = buildStableDiscoveredIdentityKey(delta.entry);
      if (seenKeys.has(delta.entry.discoveryKey) || seenIdentities.has(identity)) {
        duplicateDropped++;
        continue;
      }
      seenKeys.add(delta.entry.discoveryKey);
      seenIdentities.add(identity);
      deduplicatedUnique++;
      buffer.push(delta.entry);
      if (buffer.length >= batchSize) {
        await flushBuffer();
      }
    }
  }

  await flushBuffer();
  return { totalStreamed, deduplicatedUnique, duplicateDropped, chunkFilesRead };
}

function createDefaultDiscoveryCheckpoint(): GlobalDiscoveryCheckpointState {
  return {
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
  };
}

function createDefaultImportProgress(): ImportProgressState {
  return {
    inProgress: false,
    totalTargetCount: 0,
    processedCount: 0,
    remainingCount: 0,
    lastCursor: null,
    batchSize: 250,
    lastBatchAt: null,
  };
}

export function createEmptyCatalogScanState(): CatalogScanState {
  return {
    jobStatus: 'idle',
    startedAt: null,
    updatedAt: null,
    completedAt: null,
    totalSetsToScan: 0,
    scannedSetsCount: 0,
    currentSetCode: null,
    pendingSetCodes: [],
    failedSetCodes: [],
    errorLogs: [],
    sets: {},
    discoveredCards: {},
    importedCards: {},
    lastFailedImports: [],
    lastRetrySummary: null,
    nonCardExcludedCount: 0,
    setPagesReconciledCount: 0,
    discoveryCheckpoints: createDefaultDiscoveryCheckpoint(),
    importProgress: createDefaultImportProgress(),
    failedWikiRequestsCount: 0,
    failedFirestoreWritesCount: 0,
    lastSuccessfulReconciliationAt: null,
  };
}

function getDiscoveredEntryVersion(entry: DiscoveredCardEntry): string {
  const c = entry.card;
  return [
    entry.classification,
    entry.imported ? 1 : 0,
    entry.importedAt || '',
    entry.approvedForImport ? 1 : 0,
    entry.matchedExistingId || '',
    entry.excludedAsNonCard ? 1 : 0,
    entry.lastRetryAt || '',
    entry.lastRetryOutcome || '',
    entry.sourceSetCode,
    c?.id || '',
    c?.cardNumber || '',
    c?.name || '',
    c?.lastRepairedAt || '',
    c?.isWikiLoaded ? 1 : 0,
    entry.incompleteFields?.length || 0,
    entry.rawArtworkFile || '',
    entry.wikiPageType || '',
  ].join('|');
}

function getImportedCardVersion(card: BattleSpiritsCard): string {
  return [
    card.id,
    card.cardNumber,
    card.name,
    card.setCode,
    card.lastRepairedAt || '',
    card.importedAt || '',
    card.artworkImage || '',
    card.effects?.length || 0,
    card.completionStatus || '',
  ].join('|');
}

function getOrCreateTracker(storeDir: string): StoreWriteTracker {
  let tracker = writeTrackers.get(storeDir);
  if (!tracker) {
    tracker = {
      discoveredVersions: new Map(),
      importedVersions: new Map(),
      setsFingerprint: '',
      checkpointFingerprint: '',
      failedFingerprint: '',
      pendingDeltaLines: 0,
      importedFileLines: 0,
      batchesSinceSnapshot: 0,
      snapshotSeq: 0,
      nextBatchNumber: 1,
    };
    writeTrackers.set(storeDir, tracker);
  }
  return tracker;
}

export function resetStorageTrackerForPath(stateFilePath?: string): void {
  const layout = resolveStorageLayout(stateFilePath);
  writeTrackers.delete(layout.storeDir);
}

function safeParseJsonFile<T>(filePath: string): { ok: true; data: T } | { ok: false; missing: boolean } {
  if (!fs.existsSync(filePath)) {
    return { ok: false, missing: true };
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return { ok: false, missing: false };
    return { ok: true, data: JSON.parse(raw) as T };
  } catch {
    return { ok: false, missing: false };
  }
}

function cleanStaleTempFiles(dirPath: string): void {
  try {
    if (!fs.existsSync(dirPath)) return;
    for (const name of fs.readdirSync(dirPath)) {
      if (/\.tmp-\d+-\d+-[a-z0-9]+$/i.test(name) || name.endsWith('.tmp')) {
        try {
          fs.unlinkSync(path.join(dirPath, name));
        } catch {
          // ignore cleanup failure
        }
      }
    }
  } catch {
    // ignore cleanup failure
  }
}

function listSnapshotsNewestFirst(snapshotsDir: string): string[] {
  if (!fs.existsSync(snapshotsDir)) return [];
  const dirs: Array<{ name: string; full: string; seq: number }> = [];
  for (const name of fs.readdirSync(snapshotsDir)) {
    const full = path.join(snapshotsDir, name);
    try {
      if (!fs.statSync(full).isDirectory()) continue;
    } catch {
      continue;
    }
    if (name === 'latest') {
      dirs.push({ name, full, seq: Number.MAX_SAFE_INTEGER });
      continue;
    }
    const m = name.match(/^snap-(\d+)$/);
    if (m) {
      dirs.push({ name, full, seq: Number(m[1]) });
    }
  }
  dirs.sort((a, b) => b.seq - a.seq);
  return dirs.map((d) => d.full);
}

function tryLoadFromSnapshots<T>(snapshotsDir: string, relativeFile: string): {
  data: T | null;
  snapshotId: string | null;
} {
  for (const snapDir of listSnapshotsNewestFirst(snapshotsDir)) {
    const candidate = path.join(snapDir, relativeFile);
    const parsed = safeParseJsonFile<T>(candidate);
    if (parsed.ok) {
      const meta = safeParseJsonFile<SnapshotManifest>(path.join(snapDir, 'snapshot-meta.json'));
      return {
        data: parsed.data,
        snapshotId: meta.ok ? meta.data.snapshotId : path.basename(snapDir),
      };
    }
  }
  return { data: null, snapshotId: null };
}

function writeDiscoveredChunksClean(
  chunksDir: string,
  entries: DiscoveredCardEntry[]
): void {
  ensureDir(chunksDir);
  cleanStaleTempFiles(chunksDir);
  const existingFiles = fs
    .readdirSync(chunksDir)
    .filter((f) => /^chunk-\d+\.jsonl$/i.test(f));

  const sorted = entries
    .slice()
    .sort((a, b) => (a.discoveryKey < b.discoveryKey ? -1 : a.discoveryKey > b.discoveryKey ? 1 : 0));

  const newFileNames = new Set<string>();
  const totalChunks = Math.ceil(sorted.length / DISCOVERED_CHUNK_SIZE);

  for (let i = 0; i < totalChunks; i++) {
    const fileName = `chunk-${String(i).padStart(4, '0')}.jsonl`;
    newFileNames.add(fileName);
    const slice = sorted.slice(i * DISCOVERED_CHUNK_SIZE, (i + 1) * DISCOVERED_CHUNK_SIZE);
    const payload = slice.map((item) => JSON.stringify(item)).join('\n') + (slice.length ? '\n' : '');
    writeTextAtomic(path.join(chunksDir, fileName), payload);
  }

  for (const oldFile of existingFiles) {
    if (!newFileNames.has(oldFile)) {
      try {
        fs.unlinkSync(path.join(chunksDir, oldFile));
      } catch {
        // ignore
      }
    }
  }
}

function writeImportedCardsCompacted(
  importedCardsFile: string,
  cards: Record<string, BattleSpiritsCard>
): number {
  const list = Object.values(cards).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const payload = list.map((c) => JSON.stringify(c)).join('\n') + (list.length ? '\n' : '');
  writeTextAtomic(importedCardsFile, payload);
  return list.length;
}

function buildCheckpointPayload(
  state: CatalogScanState,
  snapshotSeq: number
): CheckpointMetadataFile {
  return {
    schemaVersion: STORAGE_SCHEMA_VERSION,
    jobStatus: state.jobStatus,
    startedAt: state.startedAt,
    updatedAt: state.updatedAt,
    completedAt: state.completedAt,
    totalSetsToScan: state.totalSetsToScan,
    scannedSetsCount: state.scannedSetsCount,
    currentSetCode: state.currentSetCode,
    pendingSetCodes: state.pendingSetCodes,
    failedSetCodes: state.failedSetCodes,
    errorLogs: (state.errorLogs || []).slice(-200),
    lastRetrySummary: state.lastRetrySummary || null,
    nonCardExcludedCount: state.nonCardExcludedCount || 0,
    setPagesReconciledCount: state.setPagesReconciledCount || 0,
    discoveryCheckpoints: state.discoveryCheckpoints || createDefaultDiscoveryCheckpoint(),
    failedWikiRequestsCount: state.failedWikiRequestsCount || 0,
    failedFirestoreWritesCount: state.failedFirestoreWritesCount || 0,
    lastSuccessfulReconciliationAt: state.lastSuccessfulReconciliationAt || null,
    snapshotSeq,
  };
}

function computeReconciliationSummary(state: CatalogScanState): {
  summary: ReconciliationSummary;
  eligibleKeys: string[];
} {
  const uniqueIds = new Set<string>();
  const eligibleKeys: string[] = [];
  let matched = 0;
  let missing = 0;
  let updatedMetadata = 0;
  let uncertain = 0;
  let potentialDuplicate = 0;
  let imported = 0;
  let rejectedCount = 0;

  for (const entry of Object.values(state.discoveredCards)) {
    if (entry.excludedAsNonCard) continue;
    const side = entry.card?.subtypeLabel?.toLowerCase().includes('side b')
      ? 'B'
      : entry.card?.subtypeLabel?.toLowerCase().includes('side a')
      ? 'A'
      : 'S';
    uniqueIds.add(
      `${(entry.card?.setCode || entry.sourceSetCode || '').toUpperCase()}::${(
        entry.card?.cardNumber || ''
      ).toUpperCase()}::${entry.card?.isRevival ? 'rv' : 'orig'}::${side}`
    );

    if (entry.imported || entry.classification === 'matched') matched++;
    else if (entry.classification === 'missing') missing++;
    else if (entry.classification === 'updated_metadata') updatedMetadata++;
    else if (entry.classification === 'uncertain') uncertain++;
    else if (entry.classification === 'potential_duplicate') potentialDuplicate++;

    if (entry.imported) {
      imported++;
    } else {
      const hasReq =
        Boolean(entry.card?.id?.trim()) &&
        Boolean(entry.card?.cardNumber?.trim()) &&
        Boolean(entry.card?.name?.trim() || entry.card?.jpName?.trim()) &&
        Boolean(entry.card?.setCode?.trim()) &&
        entry.wikiPageType !== 'confirmed_non_card' &&
        entry.wikiPageType !== 'confirmed_set_or_product' &&
        entry.wikiPageType !== 'confirmed_card_list';

      if (
        hasReq &&
        (entry.classification === 'missing' ||
          (entry.approvedForImport &&
            (entry.classification === 'updated_metadata' ||
              entry.classification === 'uncertain' ||
              entry.classification === 'potential_duplicate')))
      ) {
        eligibleKeys.push(entry.discoveryKey);
      } else if (entry.classification !== 'matched' && entry.classification !== 'updated_metadata') {
        rejectedCount++;
      }
    }
  }

  eligibleKeys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  return {
    summary: {
      totalDiscovered: Object.keys(state.discoveredCards).length,
      totalUniqueIdentities: uniqueIds.size,
      matched,
      missing,
      updatedMetadata,
      uncertain,
      potentialDuplicate,
      imported: Math.max(imported, Object.keys(state.importedCards).length),
      eligibleForImport: eligibleKeys.length,
      rejectedCount,
      updatedAt: state.updatedAt || new Date().toISOString(),
    },
    eligibleKeys,
  };
}

function createAtomicSnapshot(
  layout: StorageLayoutPaths,
  state: CatalogScanState,
  tracker: StoreWriteTracker,
  lastCommittedBatchNumber: number
): string {
  tracker.snapshotSeq += 1;
  const seq = tracker.snapshotSeq;
  const snapshotId = `snap-${String(seq).padStart(5, '0')}`;
  const snapDir = path.join(layout.snapshotsDir, snapshotId);
  const latestDir = path.join(layout.snapshotsDir, 'latest');

  const writeSnapshotTo = (targetDir: string) => {
    ensureDir(targetDir);
    const checkpointPayload = buildCheckpointPayload(state, seq);
    const importProgressPayload = state.importProgress || createDefaultImportProgress();
    const manifest: SnapshotManifest = {
      schemaVersion: STORAGE_SCHEMA_VERSION,
      snapshotId,
      seq,
      createdAt: new Date().toISOString(),
      discoveredCount: Object.keys(state.discoveredCards).length,
      importedCount: Object.keys(state.importedCards).length,
      setsCount: Object.keys(state.sets).length,
      lastCursor: importProgressPayload.lastCursor || null,
      lastCommittedBatchNumber,
    };
    writeJsonAtomic(path.join(targetDir, 'checkpoint.json'), checkpointPayload);
    writeJsonAtomic(path.join(targetDir, 'sets.json'), state.sets);
    writeJsonAtomic(path.join(targetDir, 'import-progress.json'), importProgressPayload);
    writeJsonAtomic(path.join(targetDir, 'snapshot-meta.json'), manifest);
  };

  writeSnapshotTo(snapDir);
  writeSnapshotTo(latestDir);

  // Rotate older numbered snapshots, keeping latest MAX_RETAINED_SNAPSHOTS
  try {
    const numbered = fs
      .readdirSync(layout.snapshotsDir)
      .filter((n) => /^snap-\d+$/.test(n))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    while (numbered.length > MAX_RETAINED_SNAPSHOTS) {
      const oldest = numbered.shift();
      if (oldest) {
        fs.rmSync(path.join(layout.snapshotsDir, oldest), { recursive: true, force: true });
      }
    }
  } catch {
    // non-fatal snapshot cleanup error
  }

  tracker.batchesSinceSnapshot = 0;
  return snapshotId;
}

function hasAnyModularStoreArtifact(layout: StorageLayoutPaths): boolean {
  return (
    fs.existsSync(layout.checkpointFile) ||
    fs.existsSync(layout.setsFile) ||
    fs.existsSync(layout.importProgressFile) ||
    fs.existsSync(layout.importedCardsFile) ||
    fs.existsSync(layout.discoveredDeltasFile) ||
    fs.existsSync(layout.importBatchesFile) ||
    fs.existsSync(layout.discoveredChunksDir) ||
    fs.existsSync(layout.snapshotsDir)
  );
}

function normalizeLegacyOrPartialState(parsed: Partial<CatalogScanState>): CatalogScanState {
  const base = createEmptyCatalogScanState();
  const state: CatalogScanState = {
    ...base,
    jobStatus: parsed.jobStatus || 'idle',
    startedAt: parsed.startedAt || null,
    updatedAt: parsed.updatedAt || null,
    completedAt: parsed.completedAt || null,
    totalSetsToScan: Number(parsed.totalSetsToScan) || 0,
    scannedSetsCount: Number(parsed.scannedSetsCount) || 0,
    currentSetCode: parsed.currentSetCode || null,
    pendingSetCodes: Array.isArray(parsed.pendingSetCodes) ? parsed.pendingSetCodes : [],
    failedSetCodes: Array.isArray(parsed.failedSetCodes) ? parsed.failedSetCodes : [],
    errorLogs: Array.isArray(parsed.errorLogs) ? parsed.errorLogs.slice(-200) : [],
    sets: parsed.sets && typeof parsed.sets === 'object' ? parsed.sets : {},
    discoveredCards:
      parsed.discoveredCards && typeof parsed.discoveredCards === 'object'
        ? parsed.discoveredCards
        : {},
    importedCards:
      parsed.importedCards && typeof parsed.importedCards === 'object'
        ? parsed.importedCards
        : {},
    lastFailedImports: Array.isArray(parsed.lastFailedImports) ? parsed.lastFailedImports : [],
    lastRetrySummary: parsed.lastRetrySummary || null,
    nonCardExcludedCount: Number(parsed.nonCardExcludedCount) || 0,
    setPagesReconciledCount: Number(parsed.setPagesReconciledCount) || 0,
    discoveryCheckpoints: parsed.discoveryCheckpoints
      ? { ...createDefaultDiscoveryCheckpoint(), ...parsed.discoveryCheckpoints }
      : createDefaultDiscoveryCheckpoint(),
    importProgress: parsed.importProgress
      ? { ...createDefaultImportProgress(), ...parsed.importProgress }
      : createDefaultImportProgress(),
    failedWikiRequestsCount: Number(parsed.failedWikiRequestsCount) || 0,
    failedFirestoreWritesCount: Number(parsed.failedFirestoreWritesCount) || 0,
    lastSuccessfulReconciliationAt: parsed.lastSuccessfulReconciliationAt || null,
  };
  if (state.jobStatus === 'running') {
    state.jobStatus = state.pendingSetCodes.length > 0 ? 'paused' : 'completed';
  }
  return state;
}

export function loadCatalogScanStateFromStorage(stateFilePath?: string): {
  state: CatalogScanState;
  recovery: StorageRecoveryReport;
} {
  const layout = resolveStorageLayout(stateFilePath);
  const nowIso = new Date().toISOString();
  const recovery: StorageRecoveryReport = {
    storeDir: layout.storeDir,
    mode: 'fresh_empty',
    recoveredFromSnapshot: false,
    snapshotId: null,
    corruptFilesDetected: [],
    corruptJsonlLinesSkipped: 0,
    interruptedBatchesRolledBack: 0,
    restoredCursor: null,
    replayedChunkRecords: 0,
    replayedDeltaRecords: 0,
    replayedImportedRecords: 0,
    historicalProgressLostNotice: null,
    timestamp: nowIso,
  };

  cleanStaleTempFiles(layout.storeDir);
  cleanStaleTempFiles(layout.discoveredChunksDir);

  const hasModular = hasAnyModularStoreArtifact(layout);
  if (!hasModular) {
    // Check legacy single-file state for transparent migration
    if (fs.existsSync(layout.stateFilePath)) {
      const legacy = safeParseJsonFile<Partial<CatalogScanState>>(layout.stateFilePath);
      if (legacy.ok) {
        const state = normalizeLegacyOrPartialState(legacy.data);
        recovery.mode = 'migrated_legacy';
        seedTrackerFromState(layout, state, 0, 0, 1);
        return { state, recovery };
      } else if (!legacy.missing) {
        recovery.corruptFilesDetected.push(path.basename(layout.stateFilePath));
        recovery.mode = 'replayed_with_repairs';
      }
    }

    recovery.historicalProgressLostNotice =
      'No checkpoint files exist in workspace storage; previous /tmp state is not present and cannot be recovered.';
    const empty = createEmptyCatalogScanState();
    seedTrackerFromState(layout, empty, 0, 0, 1);
    return { state: empty, recovery };
  }

  const state = createEmptyCatalogScanState();
  recovery.mode = 'modular_clean';

  // 1. Load checkpoint metadata (or fall back to latest snapshot)
  const cpResult = safeParseJsonFile<Partial<CheckpointMetadataFile>>(layout.checkpointFile);
  let snapshotSeq = 0;
  if (cpResult.ok) {
    const cp = cpResult.data;
    state.jobStatus = cp.jobStatus || 'idle';
    state.startedAt = cp.startedAt || null;
    state.updatedAt = cp.updatedAt || null;
    state.completedAt = cp.completedAt || null;
    state.totalSetsToScan = Number(cp.totalSetsToScan) || 0;
    state.scannedSetsCount = Number(cp.scannedSetsCount) || 0;
    state.currentSetCode = cp.currentSetCode || null;
    state.pendingSetCodes = Array.isArray(cp.pendingSetCodes) ? cp.pendingSetCodes : [];
    state.failedSetCodes = Array.isArray(cp.failedSetCodes) ? cp.failedSetCodes : [];
    state.errorLogs = Array.isArray(cp.errorLogs) ? cp.errorLogs.slice(-200) : [];
    state.lastRetrySummary = cp.lastRetrySummary || null;
    state.nonCardExcludedCount = Number(cp.nonCardExcludedCount) || 0;
    state.setPagesReconciledCount = Number(cp.setPagesReconciledCount) || 0;
    state.discoveryCheckpoints = cp.discoveryCheckpoints
      ? { ...createDefaultDiscoveryCheckpoint(), ...cp.discoveryCheckpoints }
      : createDefaultDiscoveryCheckpoint();
    state.failedWikiRequestsCount = Number(cp.failedWikiRequestsCount) || 0;
    state.failedFirestoreWritesCount = Number(cp.failedFirestoreWritesCount) || 0;
    state.lastSuccessfulReconciliationAt = cp.lastSuccessfulReconciliationAt || null;
    snapshotSeq = Number(cp.snapshotSeq) || 0;
  } else {
    if (!cpResult.missing) {
      recovery.corruptFilesDetected.push('checkpoint.json');
    }
    const snapCp = tryLoadFromSnapshots<Partial<CheckpointMetadataFile>>(
      layout.snapshotsDir,
      'checkpoint.json'
    );
    if (snapCp.data) {
      const cp = snapCp.data;
      state.jobStatus = cp.jobStatus || 'idle';
      state.startedAt = cp.startedAt || null;
      state.updatedAt = cp.updatedAt || null;
      state.completedAt = cp.completedAt || null;
      state.totalSetsToScan = Number(cp.totalSetsToScan) || 0;
      state.scannedSetsCount = Number(cp.scannedSetsCount) || 0;
      state.currentSetCode = cp.currentSetCode || null;
      state.pendingSetCodes = Array.isArray(cp.pendingSetCodes) ? cp.pendingSetCodes : [];
      state.failedSetCodes = Array.isArray(cp.failedSetCodes) ? cp.failedSetCodes : [];
      state.errorLogs = Array.isArray(cp.errorLogs) ? cp.errorLogs.slice(-200) : [];
      state.lastRetrySummary = cp.lastRetrySummary || null;
      state.nonCardExcludedCount = Number(cp.nonCardExcludedCount) || 0;
      state.setPagesReconciledCount = Number(cp.setPagesReconciledCount) || 0;
      state.discoveryCheckpoints = cp.discoveryCheckpoints
        ? { ...createDefaultDiscoveryCheckpoint(), ...cp.discoveryCheckpoints }
        : createDefaultDiscoveryCheckpoint();
      state.failedWikiRequestsCount = Number(cp.failedWikiRequestsCount) || 0;
      state.failedFirestoreWritesCount = Number(cp.failedFirestoreWritesCount) || 0;
      state.lastSuccessfulReconciliationAt = cp.lastSuccessfulReconciliationAt || null;
      snapshotSeq = Number(cp.snapshotSeq) || 0;
      recovery.recoveredFromSnapshot = true;
      recovery.snapshotId = snapCp.snapshotId;
      recovery.mode = 'recovered_from_snapshot';
    }
  }

  // 2. Load sets.json (or fall back to snapshot)
  const setsResult = safeParseJsonFile<Record<string, DiscoveredSetRecord>>(layout.setsFile);
  if (setsResult.ok && setsResult.data && typeof setsResult.data === 'object') {
    state.sets = setsResult.data;
  } else {
    if (!setsResult.ok && !setsResult.missing) {
      recovery.corruptFilesDetected.push('sets.json');
    }
    const snapSets = tryLoadFromSnapshots<Record<string, DiscoveredSetRecord>>(
      layout.snapshotsDir,
      'sets.json'
    );
    if (snapSets.data) {
      state.sets = snapSets.data;
      recovery.recoveredFromSnapshot = true;
      recovery.snapshotId = recovery.snapshotId || snapSets.snapshotId;
      recovery.mode = 'recovered_from_snapshot';
    }
  }

  // 3. Stream discovered chunks + replay discovered-deltas.jsonl (deduplicating by discoveryKey)
  for (const entry of iterateChunkedJsonlDirectory<DiscoveredCardEntry>(
    layout.discoveredChunksDir,
    {
      onCorruptLine: () => {
        recovery.corruptJsonlLinesSkipped++;
        recovery.mode = 'replayed_with_repairs';
      },
    }
  )) {
    if (!entry || !entry.discoveryKey) continue;
    recovery.replayedChunkRecords++;
    state.discoveredCards[entry.discoveryKey] = choosePreferredDiscoveredEntry(
      state.discoveredCards[entry.discoveryKey],
      entry
    );
  }

  let deltaLineCount = 0;
  for (const delta of iterateJsonlFile<DiscoveredDeltaOp>(layout.discoveredDeltasFile, {
    onCorruptLine: () => {
      recovery.corruptJsonlLinesSkipped++;
      recovery.mode = 'replayed_with_repairs';
    },
  })) {
    deltaLineCount++;
    if (!delta || !delta.discoveryKey) continue;
    recovery.replayedDeltaRecords++;
    if (delta.op === 'delete') {
      delete state.discoveredCards[delta.discoveryKey];
    } else if (delta.op === 'upsert' && delta.entry) {
      state.discoveredCards[delta.discoveryKey] = choosePreferredDiscoveredEntry(
        state.discoveredCards[delta.discoveryKey],
        delta.entry
      );
    }
  }

  // 4. Stream imported-cards.jsonl (deduplicated by card.id, latest valid entry wins)
  let importedLineCount = 0;
  const importedByNumberSetKey = new Map<string, BattleSpiritsCard>();
  for (const card of iterateJsonlFile<BattleSpiritsCard>(layout.importedCardsFile, {
    onCorruptLine: () => {
      recovery.corruptJsonlLinesSkipped++;
      recovery.mode = 'replayed_with_repairs';
    },
  })) {
    importedLineCount++;
    if (!card || !card.id) continue;
    recovery.replayedImportedRecords++;
    state.importedCards[card.id] = card;
    const sig = `${(card.setCode || '').trim().toUpperCase()}|${(card.cardNumber || '')
      .trim()
      .toUpperCase()}|${card.isRevival ? 'rv' : 'orig'}`;
    importedByNumberSetKey.set(sig, card);
  }

  // Ensure any discovered card whose card.id exists in imported-cards.jsonl reflects imported=true cleanly
  // even if a crash happened after appending to imported-cards.jsonl and before updating discovered-deltas.jsonl.
  for (const entry of Object.values(state.discoveredCards)) {
    if (!entry || entry.excludedAsNonCard) continue;
    const matchedImported =
      (entry.card?.id && state.importedCards[entry.card.id]) ||
      (entry.matchedExistingId && state.importedCards[entry.matchedExistingId]);
    if (matchedImported && !entry.imported) {
      // Only auto-reconcile exact ID match (prevents colliding reprints)
      if (entry.card?.id && state.importedCards[entry.card.id]) {
        entry.imported = true;
        entry.classification = 'matched';
        entry.importedAt =
          entry.importedAt ||
          (typeof matchedImported.importedAt === 'string'
            ? matchedImported.importedAt
            : matchedImported.importedAt
            ? new Date(matchedImported.importedAt).toISOString()
            : nowIso);
      }
    }
    if (entry.imported) {
      const code = entry.sourceSetCode;
      if (state.sets[code] && !state.sets[code].inBsDatabase) {
        state.sets[code].inBsDatabase = true;
      }
    }
  }

  // 5. Load failed-records.jsonl
  const failedList: FailedImportRecord[] = [];
  for (const rec of iterateJsonlFile<FailedImportRecord>(layout.failedRecordsFile, {
    onCorruptLine: () => {
      recovery.corruptJsonlLinesSkipped++;
    },
  })) {
    if (rec && rec.discoveryKey) failedList.push(rec);
  }
  state.lastFailedImports = failedList;

  // 6. Inspect import-progress.json & two-phase import-batches.jsonl for interrupted batch recovery
  const ipResult = safeParseJsonFile<Partial<ImportProgressState>>(layout.importProgressFile);
  if (ipResult.ok && ipResult.data) {
    state.importProgress = { ...createDefaultImportProgress(), ...ipResult.data };
  } else {
    if (!ipResult.ok && !ipResult.missing) {
      recovery.corruptFilesDetected.push('import-progress.json');
    }
    const snapIp = tryLoadFromSnapshots<Partial<ImportProgressState>>(
      layout.snapshotsDir,
      'import-progress.json'
    );
    if (snapIp.data) {
      state.importProgress = { ...createDefaultImportProgress(), ...snapIp.data };
      recovery.recoveredFromSnapshot = true;
      recovery.snapshotId = recovery.snapshotId || snapIp.snapshotId;
      recovery.mode = 'recovered_from_snapshot';
    }
  }

  // Replay batch journal to verify committed vs interrupted vs rolled_back batches
  const batchById = new Map<
    string,
    {
      started?: ImportBatchJournalRecord;
      committed?: ImportBatchJournalRecord;
      interrupted?: ImportBatchJournalRecord;
      rolled_back?: ImportBatchJournalRecord;
    }
  >();
  let maxBatchNumber = 0;
  let lastCommittedBatch: ImportBatchJournalRecord | null = null;
  let totalCommittedProcessed = 0;

  for (const b of iterateJsonlFile<ImportBatchJournalRecord>(layout.importBatchesFile, {
    onCorruptLine: () => {
      recovery.corruptJsonlLinesSkipped++;
      recovery.mode = 'replayed_with_repairs';
    },
  })) {
    if (!b || !b.batchId) continue;
    maxBatchNumber = Math.max(maxBatchNumber, Number(b.batchNumber) || 0);
    const slot = batchById.get(b.batchId) || {};
    if (b.status === 'started') slot.started = b;
    else if (b.status === 'committed') {
      slot.committed = b;
      lastCommittedBatch = b;
      totalCommittedProcessed += (b.addedCardsCount || 0) + (b.updatedMetadataCount || 0);
    } else if (b.status === 'interrupted') {
      slot.interrupted = b;
    } else if (b.status === 'rolled_back') {
      slot.rolled_back = b;
    }
    batchById.set(b.batchId, slot);
  }

  const uncommittedStarted: ImportBatchJournalRecord[] = [];
  for (const slot of batchById.values()) {
    if (slot.started && !slot.committed && !slot.interrupted) {
      uncommittedStarted.push(slot.started);
    }
  }

  if (uncommittedStarted.length > 0) {
    recovery.interruptedBatchesRolledBack = uncommittedStarted.length;
    if (recovery.mode === 'modular_clean') {
      recovery.mode = 'replayed_with_repairs';
    }
    // Roll back cursor cleanly to last committed batch cursor
    const safeCursor = lastCommittedBatch ? lastCommittedBatch.cursorAfter : null;
    const { summary } = computeReconciliationSummary(state);
    const ip = state.importProgress || createDefaultImportProgress();
    ip.lastCursor = safeCursor;
    ip.remainingCount = summary.eligibleForImport;
    ip.inProgress = summary.eligibleForImport > 0;
    ip.processedCount = Math.max(Object.keys(state.importedCards).length, totalCommittedProcessed);
    state.importProgress = ip;
    recovery.restoredCursor = safeCursor;

    // Persist interrupted markers and restored import-progress so recovery is idempotent across restarts
    try {
      appendJsonlLines(
        layout.importBatchesFile,
        uncommittedStarted.map((b) => ({
          ...b,
          status: 'interrupted' as const,
          reason: 'Uncommitted batch rolled back during crash recovery',
          timestamp: nowIso,
        }))
      );
      writeJsonAtomic(layout.importProgressFile, ip);
    } catch {
      // non-fatal
    }
  } else if (recovery.recoveredFromSnapshot || recovery.corruptFilesDetected.length > 0) {
    // Re-sync derived progress / cursor against recovered snapshot + replayed batches
    const { summary } = computeReconciliationSummary(state);
    const ip = state.importProgress || createDefaultImportProgress();
    if (lastCommittedBatch) {
      ip.lastCursor = lastCommittedBatch.cursorAfter;
      ip.lastBatchAt = lastCommittedBatch.timestamp;
    }
    ip.remainingCount = summary.eligibleForImport;
    ip.inProgress = summary.eligibleForImport > 0 && ip.processedCount > 0;
    ip.processedCount = Math.max(ip.processedCount || 0, totalCommittedProcessed);
    state.importProgress = ip;
    recovery.restoredCursor = ip.lastCursor;

    // Repair missing/corrupted metadata files atomically from recovered state
    try {
      writeJsonAtomic(layout.checkpointFile, buildCheckpointPayload(state, snapshotSeq));
      writeJsonAtomic(layout.setsFile, state.sets);
      writeJsonAtomic(layout.importProgressFile, ip);
    } catch {
      // non-fatal
    }
  } else {
    recovery.restoredCursor = state.importProgress?.lastCursor ?? null;
  }

  if (state.jobStatus === 'running') {
    state.jobStatus = state.pendingSetCodes.length > 0 ? 'paused' : 'completed';
  }

  // Persist recovery audit report if any repairs or snapshot recovery occurred
  if (
    recovery.recoveredFromSnapshot ||
    recovery.interruptedBatchesRolledBack > 0 ||
    recovery.corruptFilesDetected.length > 0 ||
    recovery.corruptJsonlLinesSkipped > 0
  ) {
    try {
      writeJsonAtomic(layout.recoveryReportFile, recovery, true);
    } catch {
      // non-fatal
    }
  }

  seedTrackerFromState(
    layout,
    state,
    deltaLineCount,
    importedLineCount,
    maxBatchNumber + 1,
    snapshotSeq
  );

  return { state, recovery };
}

function seedTrackerFromState(
  layout: StorageLayoutPaths,
  state: CatalogScanState,
  pendingDeltaLines: number,
  importedFileLines: number,
  nextBatchNumber: number,
  snapshotSeq = 0
): StoreWriteTracker {
  const tracker = getOrCreateTracker(layout.storeDir);
  tracker.discoveredVersions.clear();
  for (const [key, entry] of Object.entries(state.discoveredCards)) {
    tracker.discoveredVersions.set(key, getDiscoveredEntryVersion(entry));
  }
  tracker.importedVersions.clear();
  for (const [id, card] of Object.entries(state.importedCards)) {
    tracker.importedVersions.set(id, getImportedCardVersion(card));
  }
  tracker.setsFingerprint = computeSetsFingerprint(state.sets);
  tracker.checkpointFingerprint = computeCheckpointFingerprint(state);
  tracker.failedFingerprint = JSON.stringify(state.lastFailedImports || []);
  tracker.pendingDeltaLines = pendingDeltaLines;
  tracker.importedFileLines = importedFileLines;
  tracker.nextBatchNumber = nextBatchNumber;
  tracker.snapshotSeq = snapshotSeq;
  return tracker;
}

function computeSetsFingerprint(sets: Record<string, DiscoveredSetRecord>): string {
  const keys = Object.keys(sets).sort();
  if (keys.length === 0) return '0';
  let hash = crypto.createHash('sha1');
  for (const k of keys) {
    const s = sets[k];
    hash.update(
      `${k}|${s.scanStatus}|${s.inBsDatabase ? 1 : 0}|${s.discoveredCount}|${s.existingCount}|${s.missingCount}|${s.updatedCount}|${s.lastScanAt || ''};`
    );
  }
  return hash.digest('hex');
}

function computeCheckpointFingerprint(state: CatalogScanState): string {
  return JSON.stringify({
    jobStatus: state.jobStatus,
    scannedSetsCount: state.scannedSetsCount,
    totalSetsToScan: state.totalSetsToScan,
    currentSetCode: state.currentSetCode,
    pendingLen: state.pendingSetCodes.length,
    failedLen: state.failedSetCodes.length,
    errorLen: state.errorLogs.length,
    cp: state.discoveryCheckpoints,
    nonCardExcludedCount: state.nonCardExcludedCount,
    setPagesReconciledCount: state.setPagesReconciledCount,
    failedWikiRequestsCount: state.failedWikiRequestsCount,
    failedFirestoreWritesCount: state.failedFirestoreWritesCount,
    lastSuccessfulReconciliationAt: state.lastSuccessfulReconciliationAt,
    lastRetrySummaryAt: state.lastRetrySummary?.ranAt || null,
  });
}

export function saveCatalogScanStateToStorage(
  state: CatalogScanState,
  stateFilePath?: string,
  options?: {
    forceCompact?: boolean;
    createSnapshot?: boolean;
    rejectedCards?: RejectedCatalogCard[];
  }
): void {
  const layout = resolveStorageLayout(stateFilePath);
  ensureDir(layout.storeDir);
  state.updatedAt = new Date().toISOString();

  const tracker = getOrCreateTracker(layout.storeDir);
  const checkpointExist = fs.existsSync(layout.checkpointFile);

  // 1. Write checkpoint.json atomically
  writeJsonAtomic(layout.checkpointFile, buildCheckpointPayload(state, tracker.snapshotSeq));
  tracker.checkpointFingerprint = computeCheckpointFingerprint(state);

  // 2. Write sets.json atomically only when changed (or missing)
  const nextSetsFp = computeSetsFingerprint(state.sets);
  if (!fs.existsSync(layout.setsFile) || nextSetsFp !== tracker.setsFingerprint) {
    writeJsonAtomic(layout.setsFile, state.sets);
    tracker.setsFingerprint = nextSetsFp;
  }

  // 3. Persist discoveredCards incrementally (chunks + deltas) without 100 MB stringify
  const nowIso = state.updatedAt;
  const currentDiscoveredEntries = Object.entries(state.discoveredCards);
  if (!checkpointExist && !fs.existsSync(layout.discoveredChunksDir) && currentDiscoveredEntries.length > 0) {
    // Initial persistence writes clean 500-record chunks directly
    writeDiscoveredChunksClean(
      layout.discoveredChunksDir,
      currentDiscoveredEntries.map(([, e]) => e)
    );
    writeTextAtomic(layout.discoveredDeltasFile, '');
    tracker.pendingDeltaLines = 0;
    tracker.discoveredVersions.clear();
    for (const [k, e] of currentDiscoveredEntries) {
      tracker.discoveredVersions.set(k, getDiscoveredEntryVersion(e));
    }
  } else {
    const deltaOps: DiscoveredDeltaOp[] = [];
    const seenCurrentKeys = new Set<string>();
    for (const [key, entry] of currentDiscoveredEntries) {
      seenCurrentKeys.add(key);
      const ver = getDiscoveredEntryVersion(entry);
      if (tracker.discoveredVersions.get(key) !== ver) {
        deltaOps.push({ op: 'upsert', discoveryKey: key, entry, ts: nowIso });
        tracker.discoveredVersions.set(key, ver);
      }
    }
    const deletedKeys: string[] = [];
    for (const oldKey of tracker.discoveredVersions.keys()) {
      if (!seenCurrentKeys.has(oldKey)) {
        deletedKeys.push(oldKey);
        deltaOps.push({ op: 'delete', discoveryKey: oldKey, ts: nowIso });
      }
    }
    for (const dk of deletedKeys) {
      tracker.discoveredVersions.delete(dk);
    }

    const shouldCompactChunks =
      Boolean(options?.forceCompact) ||
      deletedKeys.length > Math.max(250, tracker.discoveredVersions.size * 0.5) ||
      tracker.pendingDeltaLines + deltaOps.length >= DELTA_COMPACTION_THRESHOLD;

    if (shouldCompactChunks) {
      writeDiscoveredChunksClean(
        layout.discoveredChunksDir,
        currentDiscoveredEntries.map(([, e]) => e)
      );
      writeTextAtomic(layout.discoveredDeltasFile, '');
      tracker.pendingDeltaLines = 0;
    } else if (deltaOps.length > 0) {
      appendJsonlLines(layout.discoveredDeltasFile, deltaOps);
      tracker.pendingDeltaLines += deltaOps.length;
    }
  }

  // 4. Persist importedCards incrementally via append-only JSONL (compacting only if heavy churn)
  const importedEntries = Object.entries(state.importedCards);
  if (!fs.existsSync(layout.importedCardsFile)) {
    tracker.importedFileLines = writeImportedCardsCompacted(
      layout.importedCardsFile,
      state.importedCards
    );
    tracker.importedVersions.clear();
    for (const [id, card] of importedEntries) {
      tracker.importedVersions.set(id, getImportedCardVersion(card));
    }
  } else {
    const newOrChangedCards: BattleSpiritsCard[] = [];
    let hasDeletions = false;
    const currentIds = new Set<string>();
    for (const [id, card] of importedEntries) {
      currentIds.add(id);
      const ver = getImportedCardVersion(card);
      if (tracker.importedVersions.get(id) !== ver) {
        newOrChangedCards.push(card);
        tracker.importedVersions.set(id, ver);
      }
    }
    for (const oldId of tracker.importedVersions.keys()) {
      if (!currentIds.has(oldId)) {
        hasDeletions = true;
        tracker.importedVersions.delete(oldId);
      }
    }
    if (
      hasDeletions ||
      options?.forceCompact ||
      tracker.importedFileLines - importedEntries.length >= DELTA_COMPACTION_THRESHOLD
    ) {
      tracker.importedFileLines = writeImportedCardsCompacted(
        layout.importedCardsFile,
        state.importedCards
      );
    } else if (newOrChangedCards.length > 0) {
      appendJsonlLines(layout.importedCardsFile, newOrChangedCards);
      tracker.importedFileLines += newOrChangedCards.length;
    }
  }

  // 5. Persist import-progress, failed-records, reconciliation, eligible-keys
  writeJsonAtomic(
    layout.importProgressFile,
    state.importProgress || createDefaultImportProgress()
  );

  const nextFailedFp = JSON.stringify(state.lastFailedImports || []);
  if (!fs.existsSync(layout.failedRecordsFile) || nextFailedFp !== tracker.failedFingerprint) {
    const failedPayload =
      (state.lastFailedImports || []).map((f) => JSON.stringify(f)).join('\n') +
      ((state.lastFailedImports || []).length ? '\n' : '');
    writeTextAtomic(layout.failedRecordsFile, failedPayload);
    tracker.failedFingerprint = nextFailedFp;
  }

  const { summary, eligibleKeys } = computeReconciliationSummary(state);
  writeJsonAtomic(layout.reconciliationFile, summary);
  writeJsonAtomic(layout.eligibleKeysFile, {
    updatedAt: nowIso,
    count: eligibleKeys.length,
    keys: eligibleKeys,
  });

  if (options?.rejectedCards) {
    const rejPayload =
      options.rejectedCards.map((r) => JSON.stringify(r)).join('\n') +
      (options.rejectedCards.length ? '\n' : '');
    writeTextAtomic(layout.rejectedRecordsFile, rejPayload);
  }

  // 6. Create atomic snapshot on completion, initial substantial state, or explicit request
  const hasSnapshot = fs.existsSync(path.join(layout.snapshotsDir, 'latest', 'checkpoint.json'));
  const shouldSnapshot =
    Boolean(options?.createSnapshot) ||
    (!hasSnapshot && (currentDiscoveredEntries.length > 0 || importedEntries.length > 0)) ||
    Boolean(state.discoveryCheckpoints?.completed && !hasSnapshot) ||
    state.jobStatus === 'completed';

  if (shouldSnapshot) {
    createAtomicSnapshot(layout, state, tracker, Math.max(0, tracker.nextBatchNumber - 1));
  }
}

export function beginImportBatchJournal(
  stateFilePath: string | undefined,
  params: {
    batchId?: string;
    cursorBefore: string | null;
    cursorAfter: string | null;
    plannedKeysCount: number;
    initiatedByUid?: string;
    initiatedByEmail?: string;
    projectId?: string;
    databaseId?: string;
    backupId?: string;
    backupSha256?: string;
    roundIndex?: number;
    previousBatchId?: string;
  }
): ImportBatchJournalRecord {
  const layout = resolveStorageLayout(stateFilePath);
  ensureDir(layout.storeDir);
  const tracker = getOrCreateTracker(layout.storeDir);
  const batchNumber = tracker.nextBatchNumber++;
  const batchId =
    params.batchId ||
    `batch-${String(batchNumber).padStart(4, '0')}-${Date.now().toString(36)}`;
  const record: ImportBatchJournalRecord = {
    batchId,
    batchNumber,
    status: 'started',
    cursorBefore: params.cursorBefore,
    cursorAfter: params.cursorAfter,
    plannedKeysCount: params.plannedKeysCount,
    ...(params.initiatedByUid ? { initiatedByUid: params.initiatedByUid } : {}),
    ...(params.initiatedByEmail ? { initiatedByEmail: params.initiatedByEmail } : {}),
    ...(params.projectId ? { projectId: params.projectId } : {}),
    ...(params.databaseId ? { databaseId: params.databaseId } : {}),
    ...(params.backupId ? { backupId: params.backupId } : {}),
    ...(params.backupSha256 ? { backupSha256: params.backupSha256 } : {}),
    ...(typeof params.roundIndex === 'number' ? { roundIndex: params.roundIndex } : {}),
    ...(params.previousBatchId ? { previousBatchId: params.previousBatchId } : {}),
    timestamp: new Date().toISOString(),
  };
  appendJsonlLines(layout.importBatchesFile, [record]);
  return record;
}

export function markImportBatchInterrupted(
  stateFilePath: string | undefined,
  batchJournal: ImportBatchJournalRecord,
  reason: string,
  partialProgress?: {
    createdCardIds?: string[];
    updatedCardIds?: string[];
    createdSetCodes?: string[];
    updatedSetCodes?: string[];
    postImportCardHashes?: Record<string, string>;
    postImportSetHashes?: Record<string, string>;
  }
): void {
  const layout = resolveStorageLayout(stateFilePath);
  appendJsonlLines(layout.importBatchesFile, [
    {
      ...batchJournal,
      ...(partialProgress?.createdCardIds ? { createdCardIds: partialProgress.createdCardIds } : {}),
      ...(partialProgress?.updatedCardIds ? { updatedCardIds: partialProgress.updatedCardIds } : {}),
      ...(partialProgress?.createdSetCodes ? { createdSetCodes: partialProgress.createdSetCodes } : {}),
      ...(partialProgress?.updatedSetCodes ? { updatedSetCodes: partialProgress.updatedSetCodes } : {}),
      ...(partialProgress?.postImportCardHashes
        ? { postImportCardHashes: partialProgress.postImportCardHashes }
        : {}),
      ...(partialProgress?.postImportSetHashes
        ? { postImportSetHashes: partialProgress.postImportSetHashes }
        : {}),
      status: 'interrupted',
      reason,
      timestamp: new Date().toISOString(),
    },
  ]);
}

export function commitCatalogImportBatchToStorage(params: {
  state: CatalogScanState;
  stateFilePath?: string;
  batchJournal: ImportBatchJournalRecord;
  changedDiscoveryKeys: string[];
  changedCardIds: string[];
  setsDirty: boolean;
  failedImports: FailedImportRecord[];
  rejectedCards: RejectedCatalogCard[];
  cursorAfter: string | null;
  addedCardsCount: number;
  updatedMetadataCount: number;
  remainingToImport: number;
  createSnapshot?: boolean;
  initiatedByUid?: string;
  initiatedByEmail?: string;
  projectId?: string;
  databaseId?: string;
  backupId?: string;
  backupSha256?: string;
  roundIndex?: number;
  previousBatchId?: string;
  createdCardIds?: string[];
  updatedCardIds?: string[];
  createdSetCodes?: string[];
  updatedSetCodes?: string[];
  postImportCardHashes?: Record<string, string>;
  postImportSetHashes?: Record<string, string>;
}): void {
  const layout = resolveStorageLayout(params.stateFilePath);
  ensureDir(layout.storeDir);
  const nowIso = new Date().toISOString();
  params.state.updatedAt = nowIso;

  const tracker = getOrCreateTracker(layout.storeDir);

  // Ensure initial chunks/checkpoint exist if import ran without prior chunk save
  if (!fs.existsSync(layout.checkpointFile)) {
    saveCatalogScanStateToStorage(params.state, params.stateFilePath, {
      rejectedCards: params.rejectedCards,
      createSnapshot: true,
    });
  } else {
    // 1. Append only newly added/updated imported cards
    const cardsToAppend: BattleSpiritsCard[] = [];
    for (const id of params.changedCardIds) {
      const card = params.state.importedCards[id];
      if (!card) continue;
      cardsToAppend.push(card);
      tracker.importedVersions.set(id, getImportedCardVersion(card));
    }
    if (cardsToAppend.length > 0) {
      appendJsonlLines(layout.importedCardsFile, cardsToAppend);
      tracker.importedFileLines += cardsToAppend.length;
    }

    // 2. Append only changed discovered entries to discovered-deltas.jsonl
    const deltaOps: DiscoveredDeltaOp[] = [];
    for (const key of params.changedDiscoveryKeys) {
      const entry = params.state.discoveredCards[key];
      if (!entry) continue;
      const ver = getDiscoveredEntryVersion(entry);
      if (tracker.discoveredVersions.get(key) !== ver) {
        deltaOps.push({ op: 'upsert', discoveryKey: key, entry, ts: nowIso });
        tracker.discoveredVersions.set(key, ver);
      }
    }
    if (tracker.pendingDeltaLines + deltaOps.length >= DELTA_COMPACTION_THRESHOLD) {
      writeDiscoveredChunksClean(
        layout.discoveredChunksDir,
        Object.values(params.state.discoveredCards)
      );
      writeTextAtomic(layout.discoveredDeltasFile, '');
      tracker.pendingDeltaLines = 0;
    } else if (deltaOps.length > 0) {
      appendJsonlLines(layout.discoveredDeltasFile, deltaOps);
      tracker.pendingDeltaLines += deltaOps.length;
    }

    // 3. Update sets.json if touched
    const nextSetsFp = computeSetsFingerprint(params.state.sets);
    if (params.setsDirty || nextSetsFp !== tracker.setsFingerprint || !fs.existsSync(layout.setsFile)) {
      writeJsonAtomic(layout.setsFile, params.state.sets);
      tracker.setsFingerprint = nextSetsFp;
    }

    // 4. Write compact checkpoint.json & import-progress.json & failed/rejected/reconciliation
    writeJsonAtomic(
      layout.checkpointFile,
      buildCheckpointPayload(params.state, tracker.snapshotSeq)
    );
    tracker.checkpointFingerprint = computeCheckpointFingerprint(params.state);

    writeJsonAtomic(
      layout.importProgressFile,
      params.state.importProgress || createDefaultImportProgress()
    );

    const nextFailedFp = JSON.stringify(params.failedImports);
    if (nextFailedFp !== tracker.failedFingerprint) {
      const failedPayload =
        params.failedImports.map((f) => JSON.stringify(f)).join('\n') +
        (params.failedImports.length ? '\n' : '');
      writeTextAtomic(layout.failedRecordsFile, failedPayload);
      tracker.failedFingerprint = nextFailedFp;
    }

    const rejPayload =
      params.rejectedCards.map((r) => JSON.stringify(r)).join('\n') +
      (params.rejectedCards.length ? '\n' : '');
    writeTextAtomic(layout.rejectedRecordsFile, rejPayload);

    const { summary, eligibleKeys } = computeReconciliationSummary(params.state);
    writeJsonAtomic(layout.reconciliationFile, summary);
    writeJsonAtomic(layout.eligibleKeysFile, {
      updatedAt: nowIso,
      count: eligibleKeys.length,
      keys: eligibleKeys,
    });
  }

  // 5. Commit batch journal ONLY AFTER all records & cursor checkpoint are on disk
  const committedRecord: ImportBatchJournalRecord = {
    batchId: params.batchJournal.batchId,
    batchNumber: params.batchJournal.batchNumber,
    status: 'committed',
    cursorBefore: params.batchJournal.cursorBefore,
    cursorAfter: params.cursorAfter,
    plannedKeysCount: params.batchJournal.plannedKeysCount,
    addedCardsCount: params.addedCardsCount,
    updatedMetadataCount: params.updatedMetadataCount,
    failedCount: params.failedImports.length,
    remainingToImport: params.remainingToImport,
    ...(params.initiatedByUid || params.batchJournal.initiatedByUid
      ? { initiatedByUid: params.initiatedByUid || params.batchJournal.initiatedByUid }
      : {}),
    ...(params.initiatedByEmail || params.batchJournal.initiatedByEmail
      ? { initiatedByEmail: params.initiatedByEmail || params.batchJournal.initiatedByEmail }
      : {}),
    ...(params.projectId || params.batchJournal.projectId
      ? { projectId: params.projectId || params.batchJournal.projectId }
      : {}),
    ...(params.databaseId || params.batchJournal.databaseId
      ? { databaseId: params.databaseId || params.batchJournal.databaseId }
      : {}),
    ...(params.backupId || params.batchJournal.backupId
      ? { backupId: params.backupId || params.batchJournal.backupId }
      : {}),
    ...(params.backupSha256 || params.batchJournal.backupSha256
      ? { backupSha256: params.backupSha256 || params.batchJournal.backupSha256 }
      : {}),
    ...(typeof params.roundIndex === 'number'
      ? { roundIndex: params.roundIndex }
      : typeof params.batchJournal.roundIndex === 'number'
      ? { roundIndex: params.batchJournal.roundIndex }
      : {}),
    ...(params.previousBatchId || params.batchJournal.previousBatchId
      ? { previousBatchId: params.previousBatchId || params.batchJournal.previousBatchId }
      : {}),
    ...(params.createdCardIds ? { createdCardIds: params.createdCardIds } : {}),
    ...(params.updatedCardIds ? { updatedCardIds: params.updatedCardIds } : {}),
    ...(params.createdSetCodes ? { createdSetCodes: params.createdSetCodes } : {}),
    ...(params.updatedSetCodes ? { updatedSetCodes: params.updatedSetCodes } : {}),
    ...(params.postImportCardHashes ? { postImportCardHashes: params.postImportCardHashes } : {}),
    ...(params.postImportSetHashes ? { postImportSetHashes: params.postImportSetHashes } : {}),
    timestamp: nowIso,
  };
  appendJsonlLines(layout.importBatchesFile, [committedRecord]);

  // 6. Periodic or final snapshot
  tracker.batchesSinceSnapshot += 1;
  if (
    params.createSnapshot ||
    params.remainingToImport === 0 ||
    tracker.batchesSinceSnapshot >= SNAPSHOT_BATCH_INTERVAL
  ) {
    // Compact chunks cleanly before final or periodic snapshot
    if (tracker.pendingDeltaLines > 0 && params.remainingToImport === 0) {
      writeDiscoveredChunksClean(
        layout.discoveredChunksDir,
        Object.values(params.state.discoveredCards)
      );
      writeTextAtomic(layout.discoveredDeltasFile, '');
      tracker.pendingDeltaLines = 0;
    }
    createAtomicSnapshot(layout, params.state, tracker, params.batchJournal.batchNumber);
  }
}

export function getStorageHealthAndRecoveryReport(stateFilePath?: string): {
  layout: StorageLayoutPaths;
  recovery: StorageRecoveryReport | null;
  filesPresent: string[];
  batchHistory: ImportBatchJournalRecord[];
} {
  const layout = resolveStorageLayout(stateFilePath);
  const filesPresent: string[] = [];
  if (fs.existsSync(layout.storeDir)) {
    for (const name of fs.readdirSync(layout.storeDir)) {
      filesPresent.push(name);
    }
  }
  const recParsed = safeParseJsonFile<StorageRecoveryReport>(layout.recoveryReportFile);
  const batchHistory: ImportBatchJournalRecord[] = [];
  for (const b of iterateJsonlFile<ImportBatchJournalRecord>(layout.importBatchesFile)) {
    batchHistory.push(b);
  }
  return {
    layout,
    recovery: recParsed.ok ? recParsed.data : null,
    filesPresent: filesPresent.sort(),
    batchHistory,
  };
}
