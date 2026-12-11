import fs from 'node:fs';
import path from 'node:path';
import type { BattleSpiritsCard } from '../src/types/card.ts';
import {
  type BackupVerificationResult,
  type CatalogBackupBundle,
  type CatalogBackupDocRecord,
  type CatalogImportBatchRecord,
  type CatalogRollbackAuditRecord,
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

export function loadRecordedImportBatch(
  batchId: string,
  stateFilePath?: string
): CatalogImportBatchRecord | null {
  const resolvedStatePath = resolveStateFilePath(stateFilePath);
  const layout = resolveStorageLayout(resolvedStatePath);
  if (!fs.existsSync(layout.importBatchesFile)) return null;

  let committed: ImportBatchJournalRecord | null = null;
  let rolledBack: ImportBatchJournalRecord | null = null;

  for (const rec of iterateJsonlFile<ImportBatchJournalRecord>(layout.importBatchesFile)) {
    if (!rec || rec.batchId !== batchId) continue;
    if (rec.status === 'committed') committed = rec;
    else if (rec.status === 'rolled_back') rolledBack = rec;
  }

  const chosen = rolledBack || committed;
  if (!chosen) return null;

  return {
    batchId: chosen.batchId,
    initiatedByUid: chosen.initiatedByUid || '',
    initiatedByEmail: chosen.initiatedByEmail,
    createdAt: committed?.timestamp || chosen.timestamp,
    status: chosen.status,
    backupId: chosen.backupId,
    backupSha256: chosen.backupSha256,
    createdCardIds: Array.isArray(chosen.createdCardIds) ? chosen.createdCardIds : [],
    updatedCardIds: Array.isArray(chosen.updatedCardIds) ? chosen.updatedCardIds : [],
    createdSetCodes: Array.isArray(chosen.createdSetCodes) ? chosen.createdSetCodes : [],
    updatedSetCodes: Array.isArray(chosen.updatedSetCodes) ? chosen.updatedSetCodes : [],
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

  const batch = loadRecordedImportBatch(params.batchId, resolvedStatePath);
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

  const deletedCardIds: string[] = [];
  const restoredCardIds: string[] = [];
  const deletedSetCodes: string[] = [];
  const restoredSetCodes: string[] = [];
  const skippedCardIds: string[] = [];
  const skippedSetCodes: string[] = [];

  for (const cardId of plan.cardsToDelete) {
    if (!state.importedCards[cardId]) {
      skippedCardIds.push(cardId);
      continue;
    }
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

  for (const backupDoc of plan.cardsToRestore) {
    const current = state.importedCards[backupDoc.id];
    if (
      current &&
      canonicalJsonStringify(normalizeForDeterministicJson(current)) ===
        canonicalJsonStringify(normalizeForDeterministicJson(backupDoc.data))
    ) {
      skippedCardIds.push(backupDoc.id);
      continue;
    }
    state.importedCards[backupDoc.id] = structuredClone(backupDoc.data) as unknown as BattleSpiritsCard;
    restoredCardIds.push(backupDoc.id);
  }

  for (const setCode of plan.setsToDelete) {
    if (!state.sets[setCode]) {
      skippedSetCodes.push(setCode);
      continue;
    }
    delete state.sets[setCode];
    deletedSetCodes.push(setCode);
  }

  for (const backupDoc of plan.setsToRestore) {
    const current = state.sets[backupDoc.id];
    if (
      current &&
      canonicalJsonStringify(normalizeForDeterministicJson(current)) ===
        canonicalJsonStringify(normalizeForDeterministicJson(backupDoc.data))
    ) {
      skippedSetCodes.push(backupDoc.id);
      continue;
    }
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
      backupId: batch!.backupId,
      backupSha256: batch!.backupSha256,
      createdCardIds: batch!.createdCardIds,
      updatedCardIds: batch!.updatedCardIds,
      createdSetCodes: batch!.createdSetCodes,
      updatedSetCodes: batch!.updatedSetCodes,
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
