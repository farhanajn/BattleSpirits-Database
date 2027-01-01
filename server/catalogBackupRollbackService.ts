import fs from 'node:fs';
import path from 'node:path';
import type { BattleSpiritsCard } from '../src/types/card.ts';
import {
  type BackupVerificationResult,
  type CatalogBackupBundle,
  type CatalogBackupDocRecord,
  type CatalogImportBatchRecord,
  type CatalogRollbackAuditRecord,
  type CatalogRollbackConflictDetail,
  buildCatalogBackupBundle,
  canonicalJsonStringify,
  isValidCatalogDocId,
  normalizeForDeterministicJson,
  planSelectiveCatalogRollback,
  verifyCatalogBackupBundle,
} from '../src/utils/catalogBackupAndRollback.ts';
import {
  appendJsonlLines,
  iterateJsonlFile,
  resolveStorageLayout,
  writeJsonAtomic,
  type ImportBatchJournalRecord,
} from './catalogStorage.ts';
import {
  computeRuntimeDocumentSha256,
  getActiveCatalogState,
  resolveStateFilePath,
  saveCatalogScanState,
  type DiscoveredSetRecord,
} from './catalogSyncService.ts';
import { upsertStoredSetMetadata } from './wikiService.ts';
import firebaseConfig from '../firebase-applet-config.json' with { type: 'json' };

const DEFAULT_PROJECT_ID =
  process.env.FIREBASE_PROJECT_ID || firebaseConfig.projectId || 'totemic-day-3xq1s';
const DEFAULT_DATABASE_ID =
  process.env.FIRESTORE_DATABASE_ID ||
  firebaseConfig.firestoreDatabaseId ||
  'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0';

let baselineCardIdCache: Set<string> | null = null;

function getBaselineCardsJsonIds(): Set<string> {
  if (baselineCardIdCache) return baselineCardIdCache;
  const ids = new Set<string>();
  try {
    const cardsJsonPath = path.resolve(process.cwd(), 'public', 'cards.json');
    if (fs.existsSync(cardsJsonPath)) {
      const parsed = JSON.parse(fs.readFileSync(cardsJsonPath, 'utf8')) as {
        cards?: Array<{ id?: string }>;
      };
      if (Array.isArray(parsed.cards)) {
        for (const c of parsed.cards) {
          if (c?.id) ids.add(String(c.id));
        }
      }
    }
  } catch {
    // Non-fatal; fallback empty set
  }
  baselineCardIdCache = ids;
  return ids;
}

function resolveConfinedBackupFilePath(backupsDir: string, backupId: string): string {
  const cleanId = String(backupId || '').trim();
  if (!isValidCatalogDocId(cleanId)) {
    throw new Error('Invalid backupId format.');
  }
  const resolvedBase = path.resolve(backupsDir);
  const candidate = path.resolve(resolvedBase, `${cleanId}.json`);
  if (!candidate.startsWith(resolvedBase + path.sep)) {
    throw new Error('Backup file path escapes confined backups directory.');
  }
  return candidate;
}

export interface RuntimeBackupResult {
  bundle: CatalogBackupBundle;
  verification: BackupVerificationResult;
  backupFilePath: string | null;
}

/**
 * Exports a strictly read-only, SHA-256 verified backup of the runtime catalog overlay
 * (`sets` and `importedCards`). Never modifies state, `public/cards.json`, or `src/data/cards.ts`.
 */
export async function createRuntimeCatalogBackup(options?: {
  stateFilePath?: string;
  initiatedByUid?: string | null;
  initiatedByEmail?: string | null;
  projectId?: string;
  databaseId?: string;
  saveToDisk?: boolean;
  createdAt?: string;
}): Promise<RuntimeBackupResult> {
  const resolvedStatePath = resolveStateFilePath(options?.stateFilePath);
  const layout = resolveStorageLayout(resolvedStatePath);
  const state = getActiveCatalogState(resolvedStatePath);

  const projectId = options?.projectId || DEFAULT_PROJECT_ID;
  const databaseId = options?.databaseId || DEFAULT_DATABASE_ID;

  const setDocs: CatalogBackupDocRecord[] = Object.entries(state.sets)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([setCode, setRecord]) => ({
      id: setCode,
      documentPath: `catalogSets/${setCode}`,
      data: structuredClone(setRecord) as unknown as Record<string, unknown>,
    }));

  const cardDocs: CatalogBackupDocRecord[] = Object.entries(state.importedCards)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([cardId, cardRecord]) => ({
      id: cardId,
      documentPath: `catalogCards/${cardId}`,
      data: structuredClone(cardRecord) as unknown as Record<string, unknown>,
    }));

  const bundle = await buildCatalogBackupBundle({
    createdAt: options?.createdAt,
    projectId,
    databaseId,
    source: 'runtime_overlay',
    exportedByUid: options?.initiatedByUid ?? null,
    exportedByEmail: options?.initiatedByEmail ?? null,
    catalogSets: setDocs,
    catalogCards: cardDocs,
    catalogSetsState: { complete: true, expectedCount: setDocs.length },
    catalogCardsState: { complete: true, expectedCount: cardDocs.length },
  });

  const verification = await verifyCatalogBackupBundle(bundle, {
    expectedProjectId: projectId,
    expectedDatabaseId: databaseId,
    expectedSource: 'runtime_overlay',
  });

  if (!verification.valid) {
    throw new Error(`Runtime catalog backup failed verification: ${verification.errors.join('; ')}`);
  }

  let backupFilePath: string | null = null;
  if (options?.saveToDisk !== false) {
    const candidate = resolveConfinedBackupFilePath(layout.backupsDir, bundle.backupId);
    writeJsonAtomic(candidate, bundle, true);
    backupFilePath = candidate;
  }

  return { bundle, verification, backupFilePath };
}

const VALID_SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

function hasCompleteInterruptedBatchProvenance(
  rec: ImportBatchJournalRecord,
  expectedProjectId: string,
  expectedDatabaseId: string
): boolean {
  const createdCards = Array.isArray(rec.createdCardIds) ? rec.createdCardIds : [];
  const updatedCards = Array.isArray(rec.updatedCardIds) ? rec.updatedCardIds : [];
  const createdSets = Array.isArray(rec.createdSetCodes) ? rec.createdSetCodes : [];
  const updatedSets = Array.isArray(rec.updatedSetCodes) ? rec.updatedSetCodes : [];
  const totalCommitted =
    createdCards.length + updatedCards.length + createdSets.length + updatedSets.length;
  if (totalCommitted === 0) return false;
  if (!rec.initiatedByUid || !isValidCatalogDocId(rec.initiatedByUid)) return false;
  if (!rec.backupId || !isValidCatalogDocId(rec.backupId)) return false;
  if (!rec.backupSha256 || !VALID_SHA256_HEX_RE.test(rec.backupSha256)) return false;
  if (rec.projectId && rec.projectId !== expectedProjectId) return false;
  if (rec.databaseId && rec.databaseId !== expectedDatabaseId) return false;

  const cardHashes = rec.postImportCardHashes || {};
  const setHashes = rec.postImportSetHashes || {};
  for (const id of [...createdCards, ...updatedCards]) {
    if (!VALID_SHA256_HEX_RE.test(String(cardHashes[id] || ''))) {
      return false;
    }
  }
  for (const code of [...createdSets, ...updatedSets]) {
    if (!VALID_SHA256_HEX_RE.test(String(setHashes[code] || ''))) {
      return false;
    }
  }
  return true;
}

export function loadRecordedImportBatch(
  batchId: string,
  stateFilePath?: string,
  options?: {
    expectedProjectId?: string;
    expectedDatabaseId?: string;
  }
): CatalogImportBatchRecord | null {
  const resolvedStatePath = resolveStateFilePath(stateFilePath);
  const layout = resolveStorageLayout(resolvedStatePath);
  if (!fs.existsSync(layout.importBatchesFile)) return null;

  const expectedProjectId = options?.expectedProjectId || DEFAULT_PROJECT_ID;
  const expectedDatabaseId = options?.expectedDatabaseId || DEFAULT_DATABASE_ID;

  let started: ImportBatchJournalRecord | null = null;
  let interrupted: ImportBatchJournalRecord | null = null;
  let committed: ImportBatchJournalRecord | null = null;
  let rolledBack: ImportBatchJournalRecord | null = null;

  for (const rec of iterateJsonlFile<ImportBatchJournalRecord>(layout.importBatchesFile)) {
    if (!rec || rec.batchId !== batchId) continue;
    if (rec.status === 'started') started = rec;
    else if (rec.status === 'interrupted') interrupted = rec;
    else if (rec.status === 'committed') committed = rec;
    else if (rec.status === 'rolled_back') rolledBack = rec;
  }

  let chosen: ImportBatchJournalRecord | null = null;
  if (rolledBack) {
    chosen = rolledBack;
  } else if (committed) {
    chosen = committed;
  } else if (
    interrupted &&
    hasCompleteInterruptedBatchProvenance(interrupted, expectedProjectId, expectedDatabaseId)
  ) {
    chosen = interrupted;
  }

  if (!chosen) return null;

  return {
    batchId: chosen.batchId,
    initiatedByUid: chosen.initiatedByUid || '',
    initiatedByEmail: chosen.initiatedByEmail,
    projectId: chosen.projectId ?? committed?.projectId ?? started?.projectId,
    databaseId: chosen.databaseId ?? committed?.databaseId ?? started?.databaseId,
    createdAt: started?.timestamp || committed?.timestamp || chosen.timestamp,
    status: chosen.status,
    backupId: chosen.backupId,
    backupSha256: chosen.backupSha256,
    roundIndex: chosen.roundIndex,
    previousBatchId: chosen.previousBatchId,
    createdCardIds: Array.isArray(chosen.createdCardIds) ? chosen.createdCardIds : [],
    updatedCardIds: Array.isArray(chosen.updatedCardIds) ? chosen.updatedCardIds : [],
    createdSetCodes: Array.isArray(chosen.createdSetCodes) ? chosen.createdSetCodes : [],
    updatedSetCodes: Array.isArray(chosen.updatedSetCodes) ? chosen.updatedSetCodes : [],
    postImportCardHashes: chosen.postImportCardHashes ?? committed?.postImportCardHashes,
    postImportSetHashes: chosen.postImportSetHashes ?? committed?.postImportSetHashes,
    rolledBackAt: rolledBack?.rolledBackAt ?? chosen.rolledBackAt ?? null,
    rollbackId: rolledBack?.rollbackId ?? chosen.rollbackId ?? null,
  };
}

export function loadRuntimeBackupFromDisk(
  backupId: string,
  stateFilePath?: string
): CatalogBackupBundle | null {
  const resolvedStatePath = resolveStateFilePath(stateFilePath);
  const layout = resolveStorageLayout(resolvedStatePath);
  const filePath = resolveConfinedBackupFilePath(layout.backupsDir, backupId);
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  return JSON.parse(raw) as CatalogBackupBundle;
}

export class RuntimeBackupProvenanceError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'RuntimeBackupProvenanceError';
    this.statusCode = statusCode;
  }
}

export async function validateRuntimeBackupProvenanceForImport(params: {
  backupId?: string | null;
  backupSha256?: string | null;
  stateFilePath?: string;
  projectId?: string;
  databaseId?: string;
}): Promise<{
  bundle: CatalogBackupBundle;
  projectId: string;
  databaseId: string;
}> {
  const projectId = params.projectId || DEFAULT_PROJECT_ID;
  const databaseId = params.databaseId || DEFAULT_DATABASE_ID;
  const cleanBackupId = String(params.backupId || '').trim();
  const cleanBackupSha = String(params.backupSha256 || '').trim().toLowerCase();

  if (!cleanBackupId || !isValidCatalogDocId(cleanBackupId)) {
    throw new RuntimeBackupProvenanceError(
      'Import refused: valid pre-import backupId provenance is required.',
      400
    );
  }
  if (!cleanBackupSha || !VALID_SHA256_HEX_RE.test(cleanBackupSha)) {
    throw new RuntimeBackupProvenanceError(
      'Import refused: valid 64-character SHA-256 backupSha256 provenance is required.',
      400
    );
  }

  let bundle: CatalogBackupBundle | null = null;
  try {
    bundle = loadRuntimeBackupFromDisk(cleanBackupId, params.stateFilePath);
  } catch (err) {
    throw new RuntimeBackupProvenanceError(
      `Import refused: ${err instanceof Error ? err.message : 'invalid backupId'}`,
      400
    );
  }

  if (!bundle) {
    throw new RuntimeBackupProvenanceError(
      `Import refused: runtime backup "${cleanBackupId}" does not exist on disk.`,
      400
    );
  }

  const verification = await verifyCatalogBackupBundle(bundle, {
    expectedProjectId: projectId,
    expectedDatabaseId: databaseId,
    expectedSource: 'runtime_overlay',
  });
  if (!verification.valid) {
    throw new RuntimeBackupProvenanceError(
      `Import refused: runtime backup "${cleanBackupId}" failed integrity verification (${verification.errors.join(
        '; '
      )}).`,
      400
    );
  }
  if (bundle.manifest.payloadSha256.toLowerCase() !== cleanBackupSha) {
    throw new RuntimeBackupProvenanceError(
      `Import refused: backupSha256 mismatch for "${cleanBackupId}".`,
      409
    );
  }

  return { bundle, projectId, databaseId };
}

export class SelectiveRollbackError extends Error {
  statusCode: number;
  auditRecord?: CatalogRollbackAuditRecord;

  constructor(message: string, statusCode = 400, auditRecord?: CatalogRollbackAuditRecord) {
    super(message);
    this.name = 'SelectiveRollbackError';
    this.statusCode = statusCode;
    this.auditRecord = auditRecord;
  }
}

/**
 * Admin-authenticated, provenance-checked, idempotent selective rollback on the server
 * runtime catalog overlay. Never performs collection-wide deletion, never deletes
 * pre-existing records, and never touches `public/cards.json` or `src/data/cards.ts`.
 */
export async function executeRuntimeCatalogRollback(params: {
  caller: {
    uid: string;
    email?: string;
    emailVerified: boolean;
  };
  batchId: string;
  requestedCardIds: string[];
  requestedSetCodes: string[];
  confirmation: string;
  confirmationBatchId: string;
  backup?: CatalogBackupBundle | null;
  backupId?: string;
  stateFilePath?: string;
  projectId?: string;
  databaseId?: string;
}): Promise<CatalogRollbackAuditRecord> {
  const resolvedStatePath = resolveStateFilePath(params.stateFilePath);
  const layout = resolveStorageLayout(resolvedStatePath);
  const nowIso = new Date().toISOString();
  const rollbackId = `rollback-runtime-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 6)}`;
  const projectId = params.projectId || DEFAULT_PROJECT_ID;
  const databaseId = params.databaseId || DEFAULT_DATABASE_ID;

  const appendRejectedAudit = (
    reason: string,
    statusCode: number,
    backupObj?: CatalogBackupBundle | null
  ): never => {
    const rec: CatalogRollbackAuditRecord = {
      rollbackId,
      batchId: params.batchId,
      backupId: backupObj?.backupId || params.backupId || '',
      backupSha256: backupObj?.manifest?.payloadSha256 || '',
      target: 'runtime_overlay',
      executedByUid: params.caller?.uid || '',
      executedByEmail: params.caller?.email,
      requestedCardIds: [...(params.requestedCardIds || [])],
      requestedSetCodes: [...(params.requestedSetCodes || [])],
      deletedCardIds: [],
      restoredCardIds: [],
      deletedSetCodes: [],
      restoredSetCodes: [],
      skippedAlreadyRolledBackCardIds: [],
      skippedAlreadyRolledBackSetCodes: [],
      status: 'rejected',
      reason,
      timestamp: nowIso,
    };
    try {
      appendJsonlLines(layout.rollbackAuditFile, [rec]);
    } catch {
      // ignore audit write failure on rejection
    }
    throw new SelectiveRollbackError(reason, statusCode, rec);
  };

  if (!params.caller?.uid || !params.caller.emailVerified) {
    appendRejectedAudit('Rollback refused: verified Admin identity is required.', 403);
  }

  const batch = loadRecordedImportBatch(params.batchId, resolvedStatePath, {
    expectedProjectId: projectId,
    expectedDatabaseId: databaseId,
  });
  if (!batch) {
    appendRejectedAudit(`Rollback refused: recorded import batch "${params.batchId}" was not found.`, 404);
  }

  let backupBundle: CatalogBackupBundle | null | undefined = params.backup;
  if (!backupBundle) {
    const targetBackupId = (params.backupId || batch!.backupId || '').trim();
    if (targetBackupId) {
      try {
        backupBundle = loadRuntimeBackupFromDisk(targetBackupId, resolvedStatePath);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Invalid backupId';
        appendRejectedAudit(`Rollback refused: ${msg}`, 400);
      }
    }
  }
  // P6.7.24.16: Ensure rollback only restores an exact backup bound to the recorded batch lineage
  // and cannot be repurposed as an alternate path to ingest unverified catalog records.
  if (backupBundle && batch!.backupId && backupBundle.backupId !== batch!.backupId) {
    appendRejectedAudit(
      `Rollback refused: backup "${backupBundle.backupId}" does not match batch "${params.batchId}" recorded backup "${batch!.backupId}".`,
      400,
      backupBundle
    );
  }
  if (
    backupBundle &&
    batch!.backupSha256 &&
    backupBundle.manifest?.payloadSha256?.toLowerCase() !== batch!.backupSha256.toLowerCase()
  ) {
    appendRejectedAudit(
      `Rollback refused: backup payload SHA-256 does not match batch "${params.batchId}" recorded backupSha256.`,
      400,
      backupBundle
    );
  }

  const plan = await planSelectiveCatalogRollback({
    request: {
      batchId: params.batchId,
      requestedCardIds: params.requestedCardIds,
      requestedSetCodes: params.requestedSetCodes,
      confirmation: params.confirmation,
      confirmationBatchId: params.confirmationBatchId,
      callerUid: params.caller.uid,
      callerEmail: params.caller.email,
      callerEmailVerified: params.caller.emailVerified,
    },
    batch,
    backup: backupBundle,
    expectedProjectId: projectId,
    expectedDatabaseId: databaseId,
    expectedSource: 'runtime_overlay',
  });

  if (!plan.ok) {
    const statusCode = /ownership|verified Admin/i.test(plan.reason || '') ? 403 : 400;
    appendRejectedAudit(plan.reason || 'Selective rollback validation failed.', statusCode, backupBundle);
  }

  const state = getActiveCatalogState(resolvedStatePath);
  const baselineIds = getBaselineCardsJsonIds();

  // Verify post-import document state hashes BEFORE executing any runtime deletes or restores.
  const conflicts: CatalogRollbackConflictDetail[] = [];
  const batchCardHashes = batch!.postImportCardHashes || {};
  const batchSetHashes = batch!.postImportSetHashes || {};
  const cardsToDeleteOps: string[] = [];
  const cardsToRestoreOps: CatalogBackupDocRecord[] = [];
  const setsToDeleteOps: string[] = [];
  const setsToRestoreOps: CatalogBackupDocRecord[] = [];
  const skippedCardIds: string[] = [];
  const skippedSetCodes: string[] = [];

  for (const cardId of plan.cardsToDelete) {
    const expectedHash = batchCardHashes[cardId];
    if (!expectedHash) {
      conflicts.push({
        entityType: 'card',
        id: cardId,
        reason: `importedCards/${cardId}: batch manifest is missing recorded post-import SHA-256 hash.`,
      });
      continue;
    }
    const current = state.importedCards[cardId];
    if (!current) {
      skippedCardIds.push(cardId);
      continue;
    }
    const actualHash = computeRuntimeDocumentSha256(
      current as unknown as Record<string, unknown>
    );
    if (actualHash !== expectedHash) {
      conflicts.push({
        entityType: 'card',
        id: cardId,
        reason: `importedCards/${cardId} was modified after batch commit (expected ${expectedHash.slice(
          0,
          12
        )}, actual ${actualHash.slice(0, 12)}).`,
        expectedHash,
        actualHash,
      });
      continue;
    }
    cardsToDeleteOps.push(cardId);
  }

  for (const backupDoc of plan.cardsToRestore) {
    const expectedHash = batchCardHashes[backupDoc.id];
    if (!expectedHash) {
      conflicts.push({
        entityType: 'card',
        id: backupDoc.id,
        reason: `importedCards/${backupDoc.id}: batch manifest is missing recorded post-import SHA-256 hash.`,
      });
      continue;
    }
    const current = state.importedCards[backupDoc.id];
    if (!current) {
      conflicts.push({
        entityType: 'card',
        id: backupDoc.id,
        reason: `importedCards/${backupDoc.id} was concurrently deleted after batch commit; refusing restore overwrite.`,
        expectedHash,
      });
      continue;
    }
    if (
      canonicalJsonStringify(normalizeForDeterministicJson(current)) ===
      canonicalJsonStringify(normalizeForDeterministicJson(backupDoc.data))
    ) {
      skippedCardIds.push(backupDoc.id);
      continue;
    }
    const actualHash = computeRuntimeDocumentSha256(
      current as unknown as Record<string, unknown>
    );
    if (actualHash !== expectedHash) {
      conflicts.push({
        entityType: 'card',
        id: backupDoc.id,
        reason: `importedCards/${backupDoc.id} was modified after batch commit (expected ${expectedHash.slice(
          0,
          12
        )}, actual ${actualHash.slice(0, 12)}).`,
        expectedHash,
        actualHash,
      });
      continue;
    }
    cardsToRestoreOps.push(backupDoc);
  }

  for (const setCode of plan.setsToDelete) {
    const expectedHash = batchSetHashes[setCode];
    if (!expectedHash) {
      conflicts.push({
        entityType: 'set',
        id: setCode,
        reason: `sets/${setCode}: batch manifest is missing recorded post-import SHA-256 hash.`,
      });
      continue;
    }
    const current = state.sets[setCode];
    if (!current) {
      skippedSetCodes.push(setCode);
      continue;
    }
    const actualHash = computeRuntimeDocumentSha256(
      current as unknown as Record<string, unknown>
    );
    if (actualHash !== expectedHash) {
      conflicts.push({
        entityType: 'set',
        id: setCode,
        reason: `sets/${setCode} was modified after batch commit (expected ${expectedHash.slice(
          0,
          12
        )}, actual ${actualHash.slice(0, 12)}).`,
        expectedHash,
        actualHash,
      });
      continue;
    }
    setsToDeleteOps.push(setCode);
  }

  for (const backupDoc of plan.setsToRestore) {
    const expectedHash = batchSetHashes[backupDoc.id];
    if (!expectedHash) {
      conflicts.push({
        entityType: 'set',
        id: backupDoc.id,
        reason: `sets/${backupDoc.id}: batch manifest is missing recorded post-import SHA-256 hash.`,
      });
      continue;
    }
    const current = state.sets[backupDoc.id];
    if (!current) {
      conflicts.push({
        entityType: 'set',
        id: backupDoc.id,
        reason: `sets/${backupDoc.id} was concurrently deleted after batch commit; refusing restore overwrite.`,
        expectedHash,
      });
      continue;
    }
    if (
      canonicalJsonStringify(normalizeForDeterministicJson(current)) ===
      canonicalJsonStringify(normalizeForDeterministicJson(backupDoc.data))
    ) {
      skippedSetCodes.push(backupDoc.id);
      continue;
    }
    const actualHash = computeRuntimeDocumentSha256(
      current as unknown as Record<string, unknown>
    );
    if (actualHash !== expectedHash) {
      conflicts.push({
        entityType: 'set',
        id: backupDoc.id,
        reason: `sets/${backupDoc.id} was modified after batch commit (expected ${expectedHash.slice(
          0,
          12
        )}, actual ${actualHash.slice(0, 12)}).`,
        expectedHash,
        actualHash,
      });
      continue;
    }
    setsToRestoreOps.push(backupDoc);
  }

  if (conflicts.length > 0) {
    const conflictAudit: CatalogRollbackAuditRecord = {
      rollbackId,
      batchId: batch!.batchId,
      backupId: backupBundle!.backupId,
      backupSha256: backupBundle!.manifest.payloadSha256,
      target: 'runtime_overlay',
      executedByUid: params.caller.uid,
      executedByEmail: params.caller.email,
      requestedCardIds: [...params.requestedCardIds],
      requestedSetCodes: [...params.requestedSetCodes],
      deletedCardIds: [],
      restoredCardIds: [],
      deletedSetCodes: [],
      restoredSetCodes: [],
      skippedAlreadyRolledBackCardIds: skippedCardIds,
      skippedAlreadyRolledBackSetCodes: skippedSetCodes,
      conflictedCardIds: conflicts.filter((c) => c.entityType === 'card').map((c) => c.id),
      conflictedSetCodes: conflicts.filter((c) => c.entityType === 'set').map((c) => c.id),
      conflictDetails: conflicts,
      status: 'concurrent_modification_conflict',
      reason: `Rollback aborted due to concurrent modification conflict: ${conflicts
        .map((c) => c.reason)
        .join(' ')}`,
      timestamp: nowIso,
    };
    try {
      appendJsonlLines(layout.rollbackAuditFile, [conflictAudit]);
    } catch {
      // ignore audit write failure on conflict
    }
    throw new SelectiveRollbackError(
      conflictAudit.reason || 'Concurrent modification conflict',
      409,
      conflictAudit
    );
  }

  const deletedCardIds: string[] = [];
  const restoredCardIds: string[] = [];
  const deletedSetCodes: string[] = [];
  const restoredSetCodes: string[] = [];

  for (const cardId of cardsToDeleteOps) {
    delete state.importedCards[cardId];
    deletedCardIds.push(cardId);

    for (const entry of Object.values(state.discoveredCards)) {
      if (entry.card?.id === cardId || entry.matchedExistingId === cardId) {
        entry.imported = false;
        entry.importedAt = null;
        if (baselineIds.has(cardId)) {
          entry.classification = 'updated_metadata';
          entry.matchedExistingId = cardId;
        } else {
          entry.classification = 'missing';
          if (entry.matchedExistingId === cardId) {
            delete entry.matchedExistingId;
          }
        }
      }
    }
  }

  for (const backupDoc of cardsToRestoreOps) {
    state.importedCards[backupDoc.id] = structuredClone(backupDoc.data) as unknown as BattleSpiritsCard;
    restoredCardIds.push(backupDoc.id);
  }

  for (const setCode of setsToDeleteOps) {
    delete state.sets[setCode];
    deletedSetCodes.push(setCode);
  }

  for (const backupDoc of setsToRestoreOps) {
    const restoredSet = structuredClone(backupDoc.data) as unknown as DiscoveredSetRecord;
    state.sets[backupDoc.id] = restoredSet;
    upsertStoredSetMetadata(restoredSet);
    restoredSetCodes.push(backupDoc.id);
  }

  const totalApplied =
    deletedCardIds.length + restoredCardIds.length + deletedSetCodes.length + restoredSetCodes.length;

  if (totalApplied > 0) {
    saveCatalogScanState(state, resolvedStatePath, {
      forceCompact: true,
      createSnapshot: true,
    });

    const rolledBackJournalRecord: ImportBatchJournalRecord = {
      batchId: batch!.batchId,
      batchNumber: 0,
      status: 'rolled_back',
      cursorBefore: null,
      cursorAfter: null,
      plannedKeysCount:
        batch!.createdCardIds.length +
        batch!.updatedCardIds.length +
        batch!.createdSetCodes.length +
        batch!.updatedSetCodes.length,
      initiatedByUid: batch!.initiatedByUid,
      initiatedByEmail: batch!.initiatedByEmail,
      projectId: batch!.projectId,
      databaseId: batch!.databaseId,
      backupId: batch!.backupId,
      backupSha256: batch!.backupSha256,
      roundIndex: batch!.roundIndex,
      previousBatchId: batch!.previousBatchId,
      createdCardIds: batch!.createdCardIds,
      updatedCardIds: batch!.updatedCardIds,
      createdSetCodes: batch!.createdSetCodes,
      updatedSetCodes: batch!.updatedSetCodes,
      postImportCardHashes: batch!.postImportCardHashes,
      postImportSetHashes: batch!.postImportSetHashes,
      rolledBackAt: nowIso,
      rollbackId,
      timestamp: nowIso,
    };
    appendJsonlLines(layout.importBatchesFile, [rolledBackJournalRecord]);
  }

  const audit: CatalogRollbackAuditRecord = {
    rollbackId,
    batchId: batch!.batchId,
    backupId: backupBundle!.backupId,
    backupSha256: backupBundle!.manifest.payloadSha256,
    target: 'runtime_overlay',
    executedByUid: params.caller.uid,
    executedByEmail: params.caller.email,
    requestedCardIds: [...params.requestedCardIds],
    requestedSetCodes: [...params.requestedSetCodes],
    deletedCardIds,
    restoredCardIds,
    deletedSetCodes,
    restoredSetCodes,
    skippedAlreadyRolledBackCardIds: skippedCardIds,
    skippedAlreadyRolledBackSetCodes: skippedSetCodes,
    status: totalApplied === 0 ? 'already_rolled_back' : 'completed',
    timestamp: nowIso,
  };

  appendJsonlLines(layout.rollbackAuditFile, [audit]);
  return audit;
}
