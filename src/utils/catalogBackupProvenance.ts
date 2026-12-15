import type {
  BackupVerificationResult,
  CatalogBackupBundle,
  CatalogBackupMode,
  CatalogBackupScope,
  CatalogBackupSource,
  CatalogImportBatchRecord,
  CatalogRollbackAuditRecord,
} from './catalogBackupAndRollback';

export interface VerifiedCatalogBackupProvenance {
  target: CatalogBackupSource;
  backupMode: CatalogBackupMode;
  scope?: CatalogBackupScope;
  backupId: string;
  backupSha256: string;
  createdAt: string;
  totalSets: number;
  totalCards: number;
  bundle: CatalogBackupBundle;
  idbPersisted?: boolean;
  idbPersistError?: string | null;
  downloadedJsonAt?: string | null;
  reimportedFromJsonAt?: string | null;
}

export interface AdminCatalogProvenanceState {
  runtimeVerifiedBackup: VerifiedCatalogBackupProvenance | null;
  firestoreVerifiedBackup: VerifiedCatalogBackupProvenance | null;
  serverBatchManifests: CatalogImportBatchRecord[];
  firestoreBatchManifests: CatalogImportBatchRecord[];
  rollbackAudits: CatalogRollbackAuditRecord[];
  batchPersistenceErrors?: Record<string, string>;
  lastAuditPersistenceError?: string | null;
  indexedDbAvailable?: boolean;
  indexedDbError?: string | null;
}

export interface SelectiveRollbackReadiness {
  ready: boolean;
  hasVerifiedBackup: boolean;
  hasBatchManifests: boolean;
  boundManifestCount: number;
  latestManifest: CatalogImportBatchRecord | null;
  matchedBackupId?: string | null;
  reason: string;
}

const VALID_SHA256_RE = /^[a-f0-9]{64}$/i;

export function createEmptyAdminCatalogProvenanceState(): AdminCatalogProvenanceState {
  return {
    runtimeVerifiedBackup: null,
    firestoreVerifiedBackup: null,
    serverBatchManifests: [],
    firestoreBatchManifests: [],
    rollbackAudits: [],
    batchPersistenceErrors: {},
    lastAuditPersistenceError: null,
    indexedDbAvailable: true,
    indexedDbError: null,
  };
}

/**
 * Extracts verified pre-import backup provenance ONLY when `verification.valid === true`
 * and cryptographic fields (`backupId`, 64-hex `payloadSha256`, matching `source`) exist.
 * Never invents backup IDs or SHA-256 checksums.
 */
export function extractVerifiedBackupProvenance(
  bundle: CatalogBackupBundle | null | undefined,
  verification: BackupVerificationResult | null | undefined,
  expectedTarget: CatalogBackupSource
): VerifiedCatalogBackupProvenance | null {
  if (!bundle || !verification || verification.valid !== true) {
    return null;
  }
  if (bundle.source !== expectedTarget || bundle.status !== 'complete') {
    return null;
  }
  const backupId = typeof bundle.backupId === 'string' ? bundle.backupId.trim() : '';
  const backupSha256 =
    typeof bundle.manifest?.payloadSha256 === 'string'
      ? bundle.manifest.payloadSha256.trim().toLowerCase()
      : '';
  if (!backupId || !VALID_SHA256_RE.test(backupSha256)) {
    return null;
  }
  const backupMode: CatalogBackupMode = bundle.backupMode === 'targeted' ? 'targeted' : 'full';
  return {
    target: expectedTarget,
    backupMode,
    scope: bundle.scope,
    backupId,
    backupSha256,
    createdAt: bundle.createdAt || new Date().toISOString(),
    totalSets: Number(bundle.manifest?.counts?.catalogSets ?? bundle.collections?.catalogSets?.length ?? 0),
    totalCards: Number(bundle.manifest?.counts?.catalogCards ?? bundle.collections?.catalogCards?.length ?? 0),
    bundle,
  };
}

export function buildImportBackupProvenanceFields(
  runtimeBackup: VerifiedCatalogBackupProvenance | null | undefined
): { backupId?: string; backupSha256?: string } {
  if (
    !runtimeBackup ||
    runtimeBackup.target !== 'runtime_overlay' ||
    !runtimeBackup.backupId ||
    !VALID_SHA256_RE.test(runtimeBackup.backupSha256)
  ) {
    return {};
  }
  return {
    backupId: runtimeBackup.backupId,
    backupSha256: runtimeBackup.backupSha256,
  };
}

export function buildCloudSyncBackupProvenanceFields(
  firestoreBackup: VerifiedCatalogBackupProvenance | null | undefined
): { backupId?: string; backupSha256?: string } {
  if (
    !firestoreBackup ||
    firestoreBackup.target !== 'firestore' ||
    !firestoreBackup.backupId ||
    !VALID_SHA256_RE.test(firestoreBackup.backupSha256)
  ) {
    return {};
  }
  return {
    backupId: firestoreBackup.backupId,
    backupSha256: firestoreBackup.backupSha256,
  };
}

export function retainBatchManifestRecord(
  existing: CatalogImportBatchRecord[],
  incoming: CatalogImportBatchRecord | null | undefined,
  maxEntries = 30
): CatalogImportBatchRecord[] {
  if (!incoming || typeof incoming.batchId !== 'string' || !incoming.batchId.trim()) {
    return existing;
  }
  const normalized: CatalogImportBatchRecord = {
    ...incoming,
    batchId: incoming.batchId.trim(),
    createdCardIds: Array.isArray(incoming.createdCardIds) ? [...incoming.createdCardIds] : [],
    updatedCardIds: Array.isArray(incoming.updatedCardIds) ? [...incoming.updatedCardIds] : [],
    createdSetCodes: Array.isArray(incoming.createdSetCodes) ? [...incoming.createdSetCodes] : [],
    updatedSetCodes: Array.isArray(incoming.updatedSetCodes) ? [...incoming.updatedSetCodes] : [],
  };
  const filtered = existing.filter((item) => item.batchId !== normalized.batchId);
  return [normalized, ...filtered].slice(0, Math.max(1, maxEntries));
}

export function retainRollbackAuditRecord(
  existing: CatalogRollbackAuditRecord[],
  incoming: CatalogRollbackAuditRecord | null | undefined,
  maxEntries = 50
): CatalogRollbackAuditRecord[] {
  if (!incoming || typeof incoming.rollbackId !== 'string' || !incoming.rollbackId.trim()) {
    return existing;
  }
  const normalized: CatalogRollbackAuditRecord = {
    ...incoming,
    rollbackId: incoming.rollbackId.trim(),
  };
  const filtered = existing.filter((item) => item.rollbackId !== normalized.rollbackId);
  return [normalized, ...filtered].slice(0, Math.max(1, maxEntries));
}

function normalizeStoredBackupCandidate(
  candidate: VerifiedCatalogBackupProvenance | CatalogBackupBundle,
  target: CatalogBackupSource
): VerifiedCatalogBackupProvenance | null {
  if ('bundle' in candidate && candidate.bundle) {
    if (candidate.target !== target) return null;
    if (
      candidate.bundle.status !== 'complete' ||
      !candidate.backupId ||
      !VALID_SHA256_RE.test(candidate.backupSha256)
    ) {
      return null;
    }
    return candidate;
  }
  const bundle = candidate as CatalogBackupBundle;
  if (bundle.source !== target || bundle.status !== 'complete') {
    return null;
  }
  const backupId = typeof bundle.backupId === 'string' ? bundle.backupId.trim() : '';
  const backupSha256 =
    typeof bundle.manifest?.payloadSha256 === 'string'
      ? bundle.manifest.payloadSha256.trim().toLowerCase()
      : '';
  if (!backupId || !VALID_SHA256_RE.test(backupSha256)) {
    return null;
  }
  return {
    target,
    backupMode: bundle.backupMode === 'targeted' ? 'targeted' : 'full',
    scope: bundle.scope,
    backupId,
    backupSha256,
    createdAt: bundle.createdAt || '',
    totalSets: Number(bundle.manifest?.counts?.catalogSets ?? bundle.collections?.catalogSets?.length ?? 0),
    totalCards: Number(bundle.manifest?.counts?.catalogCards ?? bundle.collections?.catalogCards?.length ?? 0),
    bundle,
    idbPersisted: true,
  };
}

export function resolveBackupProvenanceForBatch(
  state: AdminCatalogProvenanceState,
  target: CatalogBackupSource,
  selectedManifest: CatalogImportBatchRecord | null,
  availableBackups?: Array<VerifiedCatalogBackupProvenance | CatalogBackupBundle>
): VerifiedCatalogBackupProvenance | null {
  const activeBackup =
    target === 'runtime_overlay' ? state.runtimeVerifiedBackup : state.firestoreVerifiedBackup;

  if (!selectedManifest) {
    return activeBackup;
  }

  if (
    activeBackup &&
    selectedManifest.backupId &&
    activeBackup.backupId === selectedManifest.backupId
  ) {
    return activeBackup;
  }

  if (selectedManifest.backupId && Array.isArray(availableBackups)) {
    for (const candidate of availableBackups) {
      const normalized = normalizeStoredBackupCandidate(candidate, target);
      if (normalized && normalized.backupId === selectedManifest.backupId) {
        return normalized;
      }
    }
  }

  return activeBackup;
}

export function getSelectiveRollbackReadinessStatus(
  state: AdminCatalogProvenanceState,
  target: CatalogBackupSource,
  targetBatchId?: string,
  availableBackups?: Array<VerifiedCatalogBackupProvenance | CatalogBackupBundle>
): SelectiveRollbackReadiness {
  const manifests =
    target === 'runtime_overlay' ? state.serverBatchManifests : state.firestoreBatchManifests;
  const selectedManifest =
    (targetBatchId ? manifests.find((m) => m.batchId === targetBatchId) : undefined) ??
    manifests[0] ??
    null;
  const boundManifestCount = manifests.filter((m) =>
    Boolean(m.backupId && m.backupSha256 && VALID_SHA256_RE.test(m.backupSha256))
  ).length;

  if (state.indexedDbAvailable === false) {
    return {
      ready: false,
      hasVerifiedBackup: Boolean(
        target === 'runtime_overlay' ? state.runtimeVerifiedBackup : state.firestoreVerifiedBackup
      ),
      hasBatchManifests: manifests.length > 0,
      boundManifestCount,
      latestManifest: selectedManifest,
      matchedBackupId: null,
      reason:
        state.indexedDbError ||
        'IndexedDB browser storage is unavailable — durable backup/manifest persistence cannot be verified, so selective rollback is blocked.',
    };
  }

  const backup = resolveBackupProvenanceForBatch(
    state,
    target,
    selectedManifest,
    availableBackups
  );

  if (!backup) {
    return {
      ready: false,
      hasVerifiedBackup: false,
      hasBatchManifests: manifests.length > 0,
      boundManifestCount,
      latestManifest: selectedManifest,
      matchedBackupId: null,
      reason:
        target === 'runtime_overlay'
          ? 'No verified runtime backup in session — selective rollback is not ready.'
          : 'No verified Firestore backup in session — create or import a verified targeted/full backup.',
    };
  }

  if (backup.idbPersisted === false) {
    return {
      ready: false,
      hasVerifiedBackup: true,
      hasBatchManifests: manifests.length > 0,
      boundManifestCount,
      latestManifest: selectedManifest,
      matchedBackupId: backup.backupId,
      reason:
        backup.idbPersistError ||
        'Backup IndexedDB persistence failed — download the JSON backup and re-import it after resolving browser storage.',
    };
  }

  if (!selectedManifest) {
    return {
      ready: false,
      hasVerifiedBackup: true,
      hasBatchManifests: false,
      boundManifestCount,
      latestManifest: null,
      matchedBackupId: backup.backupId,
      reason: 'Verified backup active; no import or cloud sync batch manifest recorded yet.',
    };
  }

  const batchPersistErr = state.batchPersistenceErrors?.[selectedManifest.batchId];
  if (batchPersistErr) {
    return {
      ready: false,
      hasVerifiedBackup: true,
      hasBatchManifests: true,
      boundManifestCount,
      latestManifest: selectedManifest,
      matchedBackupId: backup.backupId,
      reason: `Batch ${selectedManifest.batchId} IndexedDB persistence failed: ${batchPersistErr}`,
    };
  }

  const latestBoundMatchesBackup =
    selectedManifest.backupId === backup.backupId &&
    selectedManifest.backupSha256?.toLowerCase() === backup.backupSha256.toLowerCase();

  if (!latestBoundMatchesBackup) {
    return {
      ready: false,
      hasVerifiedBackup: true,
      hasBatchManifests: true,
      boundManifestCount,
      latestManifest: selectedManifest,
      matchedBackupId: backup.backupId,
      reason:
        'Selected batch manifest is not bound to the active verified backup — load the matching backup JSON or create a fresh backup.',
    };
  }

  const committedWriteCount =
    selectedManifest.createdCardIds.length +
    selectedManifest.updatedCardIds.length +
    selectedManifest.createdSetCodes.length +
    selectedManifest.updatedSetCodes.length;

  if (selectedManifest.status === 'interrupted') {
    if (committedWriteCount === 0) {
      return {
        ready: false,
        hasVerifiedBackup: true,
        hasBatchManifests: true,
        boundManifestCount,
        latestManifest: selectedManifest,
        matchedBackupId: backup.backupId,
        reason: `Batch ${selectedManifest.batchId} was interrupted before writing any documents.`,
      };
    }
  } else if (selectedManifest.status !== 'committed') {
    return {
      ready: false,
      hasVerifiedBackup: true,
      hasBatchManifests: true,
      boundManifestCount,
      latestManifest: selectedManifest,
      matchedBackupId: backup.backupId,
      reason: `Batch ${selectedManifest.batchId} has status "${selectedManifest.status}" and is not eligible for rollback.`,
    };
  }

  if (backup.backupMode === 'targeted') {
    if (!backup.scope) {
      return {
        ready: false,
        hasVerifiedBackup: true,
        hasBatchManifests: true,
        boundManifestCount,
        latestManifest: selectedManifest,
        matchedBackupId: backup.backupId,
        reason: 'Targeted backup is missing signed scope metadata.',
      };
    }
    const scopedCardIds = new Set(backup.scope.inspectedCardIds);
    const scopedSetIds = new Set(backup.scope.inspectedSetIds);
    const batchCards = [...selectedManifest.createdCardIds, ...selectedManifest.updatedCardIds];
    const batchSets = [...selectedManifest.createdSetCodes, ...selectedManifest.updatedSetCodes];
    const missingCard = batchCards.find((id) => !scopedCardIds.has(id));
    if (missingCard) {
      return {
        ready: false,
        hasVerifiedBackup: true,
        hasBatchManifests: true,
        boundManifestCount,
        latestManifest: selectedManifest,
        matchedBackupId: backup.backupId,
        reason: `Batch card ID "${missingCard}" is outside the signed targeted backup scope.`,
      };
    }
    const missingSet = batchSets.find((code) => !scopedSetIds.has(code));
    if (missingSet) {
      return {
        ready: false,
        hasVerifiedBackup: true,
        hasBatchManifests: true,
        boundManifestCount,
        latestManifest: selectedManifest,
        matchedBackupId: backup.backupId,
        reason: `Batch set code "${missingSet}" is outside the signed targeted backup scope.`,
      };
    }
  }

  return {
    ready: true,
    hasVerifiedBackup: true,
    hasBatchManifests: true,
    boundManifestCount,
    latestManifest: selectedManifest,
    matchedBackupId: backup.backupId,
    reason: `Selective rollback ready for batch ${selectedManifest.batchId} (${selectedManifest.status}) with verified ${backup.backupMode} backup ${backup.backupId}.`,
  };
}
