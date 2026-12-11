export const SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE = 'CONFIRM_SELECTIVE_ROLLBACK';
export const CATALOG_BACKUP_SCHEMA_VERSION = 1;

const VALID_DOC_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export type CatalogBackupStatus = 'complete' | 'partial' | 'failed';
export type CatalogBackupSource = 'firestore' | 'runtime_overlay';

export interface CatalogBackupDocRecord {
  id: string;
  documentPath: string;
  data: Record<string, unknown>;
}

export interface CatalogCollectionExportState {
  complete: boolean;
  count: number;
  error?: string;
}

export interface CatalogBackupManifest {
  algorithm: 'SHA-256';
  counts: {
    catalogSets: number;
    catalogCards: number;
    totalDocuments: number;
  };
  setIdsHash: string;
  cardIdsHash: string;
  payloadSha256: string;
}

export interface CatalogBackupBundle {
  schemaVersion: number;
  backupId: string;
  createdAt: string;
  projectId: string;
  databaseId: string;
  source: CatalogBackupSource;
  exportedByUid?: string | null;
  exportedByEmail?: string | null;
  status: CatalogBackupStatus;
  collectionStates: {
    catalogSets: CatalogCollectionExportState;
    catalogCards: CatalogCollectionExportState;
  };
  collections: {
    catalogSets: CatalogBackupDocRecord[];
    catalogCards: CatalogBackupDocRecord[];
  };
  manifest: CatalogBackupManifest;
  warnings: string[];
  error?: string;
}

export interface BackupVerificationResult {
  valid: boolean;
  errors: string[];
  recomputedSetIdsHash?: string;
  recomputedCardIdsHash?: string;
  recomputedPayloadSha256?: string;
}

export interface CatalogImportBatchRecord {
  batchId: string;
  initiatedByUid: string;
  initiatedByEmail?: string;
  createdAt: string;
  status: 'started' | 'committed' | 'interrupted' | 'rolled_back';
  backupId?: string;
  backupSha256?: string;
  createdCardIds: string[];
  updatedCardIds: string[];
  createdSetCodes: string[];
  updatedSetCodes: string[];
  rolledBackAt?: string | null;
  rollbackId?: string | null;
}

export interface SelectiveRollbackRequest {
  batchId: string;
  requestedCardIds: string[];
  requestedSetCodes: string[];
  confirmation: string;
  confirmationBatchId: string;
  callerUid: string;
  callerEmail?: string;
  callerEmailVerified: boolean;
}

export interface SelectiveRollbackPlan {
  ok: boolean;
  reason?: string;
  rejectedIds?: string[];
  backupVerification?: BackupVerificationResult;
  cardsToDelete: string[];
  cardsToRestore: CatalogBackupDocRecord[];
  setsToDelete: string[];
  setsToRestore: CatalogBackupDocRecord[];
}

export interface CatalogRollbackAuditRecord {
  rollbackId: string;
  batchId: string;
  backupId: string;
  backupSha256: string;
  target: CatalogBackupSource;
  executedByUid: string;
  executedByEmail?: string;
  requestedCardIds: string[];
  requestedSetCodes: string[];
  deletedCardIds: string[];
  restoredCardIds: string[];
  deletedSetCodes: string[];
  restoredSetCodes: string[];
  skippedAlreadyRolledBackCardIds: string[];
  skippedAlreadyRolledBackSetCodes: string[];
  status: 'completed' | 'already_rolled_back' | 'rejected';
  reason?: string;
  timestamp: string;
}

export function isValidCatalogDocId(id: string): boolean {
  return typeof id === 'string' && VALID_DOC_ID_RE.test(id);
}

/**
 * Converts Firestore timestamps, Dates, nested objects, and arrays into a
 * deterministic canonical structure with sorted object keys.
 */
export function normalizeForDeterministicJson(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeForDeterministicJson(item));
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.toMillis === 'function') {
      const ms = (obj as { toMillis: () => number }).toMillis();
      return {
        __type: 'timestamp',
        iso: Number.isFinite(ms) ? new Date(ms).toISOString() : null,
      };
    }
    if (
      typeof obj.seconds === 'number' &&
      typeof obj.nanoseconds === 'number' &&
      Object.keys(obj).every((k) => k === 'seconds' || k === 'nanoseconds')
    ) {
      return {
        __type: 'timestamp',
        seconds: obj.seconds,
        nanoseconds: obj.nanoseconds,
      };
    }
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(obj).sort()) {
      const normalized = normalizeForDeterministicJson(obj[key]);
      if (obj[key] !== undefined) {
        sorted[key] = normalized;
      }
    }
    return sorted;
  }
  return String(value);
}

export function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(normalizeForDeterministicJson(value));
}

export async function computeSha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || !cryptoObj.subtle) {
    throw new Error('Web Crypto SHA-256 subtle API is unavailable in this runtime.');
  }
  const digest = await cryptoObj.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function sortDocRecords(records: CatalogBackupDocRecord[]): CatalogBackupDocRecord[] {
  return records
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((r) => ({
      id: String(r.id),
      documentPath: String(r.documentPath),
      data: normalizeForDeterministicJson(r.data) as Record<string, unknown>,
    }));
}

async function computeBackupHashes(params: {
  projectId: string;
  databaseId: string;
  source: CatalogBackupSource;
  status: CatalogBackupStatus;
  catalogSets: CatalogBackupDocRecord[];
  catalogCards: CatalogBackupDocRecord[];
}): Promise<{
  setIdsHash: string;
  cardIdsHash: string;
  payloadSha256: string;
}> {
  const sortedSetIds = params.catalogSets.map((s) => s.id);
  const sortedCardIds = params.catalogCards.map((c) => c.id);
  const setIdsHash = await computeSha256Hex(JSON.stringify(sortedSetIds));
  const cardIdsHash = await computeSha256Hex(JSON.stringify(sortedCardIds));
  const payloadSha256 = await computeSha256Hex(
    canonicalJsonStringify({
      schemaVersion: CATALOG_BACKUP_SCHEMA_VERSION,
      projectId: params.projectId,
      databaseId: params.databaseId,
      source: params.source,
      status: params.status,
      collections: {
        catalogSets: params.catalogSets,
        catalogCards: params.catalogCards,
      },
    })
  );
  return { setIdsHash, cardIdsHash, payloadSha256 };
}

export async function buildCatalogBackupBundle(params: {
  backupId?: string;
  createdAt?: string;
  projectId: string;
  databaseId: string;
  source: CatalogBackupSource;
  exportedByUid?: string | null;
  exportedByEmail?: string | null;
  catalogSets: CatalogBackupDocRecord[];
  catalogCards: CatalogBackupDocRecord[];
  catalogSetsState: { complete: boolean; expectedCount?: number; error?: string };
  catalogCardsState: { complete: boolean; expectedCount?: number; error?: string };
  warnings?: string[];
}): Promise<CatalogBackupBundle> {
  const createdAt = params.createdAt || new Date().toISOString();
  const safeSets = sortDocRecords(params.catalogSets);
  const safeCards = sortDocRecords(params.catalogCards);
  const warnings = [...(params.warnings || [])];

  const setsComplete =
    Boolean(params.catalogSetsState.complete) &&
    (params.catalogSetsState.expectedCount === undefined ||
      params.catalogSetsState.expectedCount === safeSets.length);
  const cardsComplete =
    Boolean(params.catalogCardsState.complete) &&
    (params.catalogCardsState.expectedCount === undefined ||
      params.catalogCardsState.expectedCount === safeCards.length);

  if (!setsComplete && params.catalogSetsState.expectedCount !== undefined) {
    warnings.push(
      `catalogSets count mismatch: expected ${params.catalogSetsState.expectedCount}, exported ${safeSets.length}`
    );
  }
  if (!cardsComplete && params.catalogCardsState.expectedCount !== undefined) {
    warnings.push(
      `catalogCards count mismatch: expected ${params.catalogCardsState.expectedCount}, exported ${safeCards.length}`
    );
  }

  let status: CatalogBackupStatus = 'complete';
  if (!setsComplete && !cardsComplete && safeSets.length === 0 && safeCards.length === 0) {
    status = 'failed';
  } else if (!setsComplete || !cardsComplete) {
    status = 'partial';
  }

  const hashes = await computeBackupHashes({
    projectId: params.projectId,
    databaseId: params.databaseId,
    source: params.source,
    status,
    catalogSets: safeSets,
    catalogCards: safeCards,
  });

  const errorParts = [params.catalogSetsState.error, params.catalogCardsState.error].filter(Boolean);
  const backupId =
    params.backupId ||
    `backup-${params.source}-${createdAt.replace(/[:.]/g, '-')}-${hashes.payloadSha256.slice(0, 8)}`;

  return {
    schemaVersion: CATALOG_BACKUP_SCHEMA_VERSION,
    backupId,
    createdAt,
    projectId: params.projectId,
    databaseId: params.databaseId,
    source: params.source,
    exportedByUid: params.exportedByUid ?? null,
    exportedByEmail: params.exportedByEmail ?? null,
    status,
    collectionStates: {
      catalogSets: {
        complete: setsComplete,
        count: safeSets.length,
        ...(params.catalogSetsState.error ? { error: params.catalogSetsState.error } : {}),
      },
      catalogCards: {
        complete: cardsComplete,
        count: safeCards.length,
        ...(params.catalogCardsState.error ? { error: params.catalogCardsState.error } : {}),
      },
    },
    collections: {
      catalogSets: safeSets,
      catalogCards: safeCards,
    },
    manifest: {
      algorithm: 'SHA-256',
      counts: {
        catalogSets: safeSets.length,
        catalogCards: safeCards.length,
        totalDocuments: safeSets.length + safeCards.length,
      },
      setIdsHash: hashes.setIdsHash,
      cardIdsHash: hashes.cardIdsHash,
      payloadSha256: hashes.payloadSha256,
    },
    warnings,
    ...(errorParts.length > 0 ? { error: errorParts.join(' | ') } : {}),
  };
}

export async function verifyCatalogBackupBundle(
  bundle: CatalogBackupBundle | null | undefined,
  options?: {
    expectedProjectId?: string;
    expectedDatabaseId?: string;
    expectedSource?: CatalogBackupSource;
  }
): Promise<BackupVerificationResult> {
  const errors: string[] = [];
  if (!bundle || typeof bundle !== 'object') {
    return { valid: false, errors: ['Backup bundle is missing or malformed.'] };
  }
  if (bundle.schemaVersion !== CATALOG_BACKUP_SCHEMA_VERSION) {
    errors.push(`Unsupported backup schemaVersion: ${String(bundle.schemaVersion)}`);
  }
  if (bundle.status !== 'complete') {
    errors.push(`Backup status is "${bundle.status}"; partial or failed backups cannot be trusted.`);
  }
  if (!bundle.collectionStates?.catalogSets?.complete) {
    errors.push('catalogSets export is marked incomplete.');
  }
  if (!bundle.collectionStates?.catalogCards?.complete) {
    errors.push('catalogCards export is marked incomplete.');
  }
  if (options?.expectedProjectId && bundle.projectId !== options.expectedProjectId) {
    errors.push(
      `Project ID mismatch: expected "${options.expectedProjectId}", got "${bundle.projectId}".`
    );
  }
  if (options?.expectedDatabaseId && bundle.databaseId !== options.expectedDatabaseId) {
    errors.push(
      `Database ID mismatch: expected "${options.expectedDatabaseId}", got "${bundle.databaseId}".`
    );
  }
  if (options?.expectedSource && bundle.source !== options.expectedSource) {
    errors.push(
      `Backup source mismatch: expected "${options.expectedSource}", got "${bundle.source}".`
    );
  }

  const rawSets = Array.isArray(bundle.collections?.catalogSets) ? bundle.collections.catalogSets : [];
  const rawCards = Array.isArray(bundle.collections?.catalogCards)
    ? bundle.collections.catalogCards
    : [];

  if (!Array.isArray(bundle.collections?.catalogSets) || !Array.isArray(bundle.collections?.catalogCards)) {
    errors.push('Backup collections arrays are missing.');
  }

  const seenSetIds = new Set<string>();
  for (const s of rawSets) {
    if (!s || !isValidCatalogDocId(s.id)) {
      errors.push(`Invalid set document ID in backup: "${String(s?.id)}"`);
      continue;
    }
    if (seenSetIds.has(s.id)) {
      errors.push(`Duplicate set document ID in backup: "${s.id}"`);
    }
    seenSetIds.add(s.id);
  }

  const seenCardIds = new Set<string>();
  for (const c of rawCards) {
    if (!c || !isValidCatalogDocId(c.id)) {
      errors.push(`Invalid card document ID in backup: "${String(c?.id)}"`);
      continue;
    }
    if (seenCardIds.has(c.id)) {
      errors.push(`Duplicate card document ID in backup: "${c.id}"`);
    }
    seenCardIds.add(c.id);
  }

  const counts = bundle.manifest?.counts;
  if (!counts) {
    errors.push('Backup manifest counts are missing.');
  } else {
    if (counts.catalogSets !== rawSets.length) {
      errors.push(
        `Manifest catalogSets count mismatch: manifest=${counts.catalogSets}, actual=${rawSets.length}`
      );
    }
    if (counts.catalogCards !== rawCards.length) {
      errors.push(
        `Manifest catalogCards count mismatch: manifest=${counts.catalogCards}, actual=${rawCards.length}`
      );
    }
    if (counts.totalDocuments !== rawSets.length + rawCards.length) {
      errors.push(
        `Manifest totalDocuments mismatch: manifest=${counts.totalDocuments}, actual=${
          rawSets.length + rawCards.length
        }`
      );
    }
  }

  const sortedSets = sortDocRecords(rawSets);
  const sortedCards = sortDocRecords(rawCards);
  const recomputed = await computeBackupHashes({
    projectId: bundle.projectId || '',
    databaseId: bundle.databaseId || '',
    source: bundle.source,
    status: bundle.status,
    catalogSets: sortedSets,
    catalogCards: sortedCards,
  });

  if (bundle.manifest?.setIdsHash !== recomputed.setIdsHash) {
    errors.push('Backup setIdsHash SHA-256 verification failed.');
  }
  if (bundle.manifest?.cardIdsHash !== recomputed.cardIdsHash) {
    errors.push('Backup cardIdsHash SHA-256 verification failed.');
  }
  if (bundle.manifest?.payloadSha256 !== recomputed.payloadSha256) {
    errors.push('Backup payloadSha256 checksum verification failed.');
  }

  return {
    valid: errors.length === 0,
    errors,
    recomputedSetIdsHash: recomputed.setIdsHash,
    recomputedCardIdsHash: recomputed.cardIdsHash,
    recomputedPayloadSha256: recomputed.payloadSha256,
  };
}

export async function planSelectiveCatalogRollback(params: {
  request: SelectiveRollbackRequest;
  batch: CatalogImportBatchRecord | null | undefined;
  backup: CatalogBackupBundle | null | undefined;
  expectedProjectId?: string;
  expectedDatabaseId?: string;
  expectedSource?: CatalogBackupSource;
}): Promise<SelectiveRollbackPlan> {
  const { request, batch, backup } = params;
  const emptyPlan = (
    reason: string,
    extra?: { rejectedIds?: string[]; backupVerification?: BackupVerificationResult }
  ): SelectiveRollbackPlan => ({
    ok: false,
    reason,
    ...(extra?.rejectedIds ? { rejectedIds: extra.rejectedIds } : {}),
    ...(extra?.backupVerification ? { backupVerification: extra.backupVerification } : {}),
    cardsToDelete: [],
    cardsToRestore: [],
    setsToDelete: [],
    setsToRestore: [],
  });

  if (!request.callerUid || !isValidCatalogDocId(request.callerUid) || !request.callerEmailVerified) {
    return emptyPlan('Rollback refused: verified Admin identity is required.');
  }

  if (request.confirmation !== SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE) {
    return emptyPlan(
      `Rollback refused: explicit confirmation "${SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE}" is required.`
    );
  }
  if (!request.confirmationBatchId || request.confirmationBatchId !== request.batchId) {
    return emptyPlan('Rollback refused: confirmationBatchId must match target batchId.');
  }

  if (!batch || !batch.batchId || batch.batchId !== request.batchId) {
    return emptyPlan(`Rollback refused: recorded import batch "${request.batchId}" was not found.`);
  }
  if (batch.status !== 'committed' && batch.status !== 'rolled_back') {
    return emptyPlan(
      `Rollback refused: batch "${batch.batchId}" has status "${batch.status}" and is not eligible for selective rollback.`
    );
  }
  if (!batch.initiatedByUid || batch.initiatedByUid !== request.callerUid) {
    return emptyPlan(
      `Rollback refused: batch ownership check failed for "${batch.batchId}".`
    );
  }

  const backupVerification = await verifyCatalogBackupBundle(backup, {
    expectedProjectId: params.expectedProjectId,
    expectedDatabaseId: params.expectedDatabaseId,
    expectedSource: params.expectedSource,
  });
  if (!backupVerification.valid || !backup) {
    return emptyPlan(
      `Rollback refused: backup verification failed (${backupVerification.errors.join('; ')})`,
      { backupVerification }
    );
  }
  if (batch.backupSha256 && backup.manifest.payloadSha256 !== batch.backupSha256) {
    return emptyPlan(
      'Rollback refused: provided backup checksum does not match the batch pre-import backup.',
      { backupVerification }
    );
  }
  if (batch.backupId && backup.backupId !== batch.backupId) {
    return emptyPlan(
      'Rollback refused: provided backupId does not match the batch pre-import backupId.',
      { backupVerification }
    );
  }

  const rawReqCards = Array.isArray(request.requestedCardIds) ? request.requestedCardIds : [];
  const rawReqSets = Array.isArray(request.requestedSetCodes) ? request.requestedSetCodes : [];
  if (rawReqCards.length === 0 && rawReqSets.length === 0) {
    return emptyPlan(
      'Rollback refused: explicit non-empty cardIds or setCodes list is required (collection-wide deletion is prohibited).',
      { backupVerification }
    );
  }

  const badInputs: string[] = [];
  const requestedCardIds: string[] = [];
  const seenReqCards = new Set<string>();
  for (const id of rawReqCards) {
    const clean = typeof id === 'string' ? id.trim() : '';
    if (!clean || clean === '*' || clean.toUpperCase() === 'ALL' || !isValidCatalogDocId(clean)) {
      badInputs.push(String(id));
      continue;
    }
    if (!seenReqCards.has(clean)) {
      seenReqCards.add(clean);
      requestedCardIds.push(clean);
    }
  }
  const requestedSetCodes: string[] = [];
  const seenReqSets = new Set<string>();
  for (const code of rawReqSets) {
    const clean = typeof code === 'string' ? code.trim() : '';
    if (!clean || clean === '*' || clean.toUpperCase() === 'ALL' || !isValidCatalogDocId(clean)) {
      badInputs.push(String(code));
      continue;
    }
    if (!seenReqSets.has(clean)) {
      seenReqSets.add(clean);
      requestedSetCodes.push(clean);
    }
  }

  if (badInputs.length > 0) {
    return emptyPlan(
      `Rollback refused: invalid or wildcard document identifier(s): ${badInputs.join(', ')}`,
      { rejectedIds: badInputs, backupVerification }
    );
  }

  const batchCreatedCards = new Set(batch.createdCardIds || []);
  const batchUpdatedCards = new Set(batch.updatedCardIds || []);
  const batchCreatedSets = new Set(batch.createdSetCodes || []);
  const batchUpdatedSets = new Set(batch.updatedSetCodes || []);

  const foreignIds: string[] = [];
  for (const id of requestedCardIds) {
    if (!batchCreatedCards.has(id) && !batchUpdatedCards.has(id)) {
      foreignIds.push(id);
    }
  }
  for (const code of requestedSetCodes) {
    if (!batchCreatedSets.has(code) && !batchUpdatedSets.has(code)) {
      foreignIds.push(code);
    }
  }
  if (foreignIds.length > 0) {
    return emptyPlan(
      `Rollback refused: requested ID(s) do not belong to batch "${batch.batchId}": ${foreignIds.join(', ')}`,
      { rejectedIds: foreignIds, backupVerification }
    );
  }

  const backupCardsById = new Map(backup.collections.catalogCards.map((c) => [c.id, c]));
  const backupSetsById = new Map(backup.collections.catalogSets.map((s) => [s.id, s]));

  const cardsToDelete: string[] = [];
  const cardsToRestore: CatalogBackupDocRecord[] = [];
  const provenanceErrors: string[] = [];

  for (const id of requestedCardIds) {
    if (batchUpdatedCards.has(id)) {
      const prior = backupCardsById.get(id);
      if (!prior) {
        provenanceErrors.push(`Card "${id}" was marked updated by batch but is missing from backup.`);
      } else {
        cardsToRestore.push(prior);
      }
    } else if (batchCreatedCards.has(id)) {
      if (backupCardsById.has(id)) {
        provenanceErrors.push(
          `Card "${id}" existed in pre-batch backup; refusing deletion to protect existing records.`
        );
      } else {
        cardsToDelete.push(id);
      }
    }
  }

  const setsToDelete: string[] = [];
  const setsToRestore: CatalogBackupDocRecord[] = [];

  for (const code of requestedSetCodes) {
    if (batchUpdatedSets.has(code)) {
      const prior = backupSetsById.get(code);
      if (!prior) {
        provenanceErrors.push(`Set "${code}" was marked updated by batch but is missing from backup.`);
      } else {
        setsToRestore.push(prior);
      }
    } else if (batchCreatedSets.has(code)) {
      if (backupSetsById.has(code)) {
        provenanceErrors.push(
          `Set "${code}" existed in pre-batch backup; refusing deletion to protect existing records.`
        );
      } else {
        setsToDelete.push(code);
      }
    }
  }

  if (provenanceErrors.length > 0) {
    return emptyPlan(`Rollback refused: ${provenanceErrors.join(' ')}`, {
      backupVerification,
    });
  }

  return {
    ok: true,
    backupVerification,
    cardsToDelete,
    cardsToRestore,
    setsToDelete,
    setsToRestore,
  };
}
