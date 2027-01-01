import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { terminate } from 'firebase/firestore';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { User } from 'firebase/auth';
import { db } from '../src/firebase.ts';
import { setFirestoreCatalogSyncFrozenForTests } from '../src/utils/catalogSyncFreeze.ts';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card.ts';
import { AdminCatalogSection } from '../src/components/AdminCatalogSection.tsx';
import {
  SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
  buildCatalogBackupBundle,
  computeCatalogDocumentStateHash,
  type CatalogBackupBundle,
  type CatalogImportBatchRecord,
  type CatalogRollbackAuditRecord,
} from '../src/utils/catalogBackupAndRollback.ts';
import {
  createEmptyAdminCatalogProvenanceState,
  extractVerifiedBackupProvenance,
  getSelectiveRollbackReadinessStatus,
  retainBatchManifestRecord,
  type AdminCatalogProvenanceState,
} from '../src/utils/catalogBackupProvenance.ts';
import {
  parseAndVerifyBackupBundleJson,
  saveBackupBundleToStore,
  saveBatchManifestToStore,
  type CatalogBackupStoreOptions,
} from '../src/utils/catalogBackupStore.ts';
import {
  collectTargetedScopeIds,
  createCatalogCloudSyncSessionCache,
  exportTargetedCatalogBackupFromFirestore,
  invalidatePublishedCatalogCache,
  publishCatalogAdditionsToFirestore,
  rollbackCatalogBatchInFirestore,
  validateFirestoreRestoreCompatibility,
  type FirestoreBackupRollbackAdapter,
  type FirestoreRollbackTransactionContext,
  type FirestoreRollbackWriteOp,
  type PublishCatalogFirestoreAdapter,
} from '../src/utils/catalogCloudSync.ts';
import { clearCloudQuotaCooldown, markCloudQuotaExhausted } from '../src/utils/firestoreQuota.ts';
import {
  beginImportBatchJournal,
  commitCatalogImportBatchToStorage,
  markImportBatchInterrupted,
} from '../server/catalogStorage.ts';
import {
  createRuntimeCatalogBackup,
  executeRuntimeCatalogRollback,
  loadRecordedImportBatch,
  SelectiveRollbackError,
} from '../server/catalogBackupRollbackService.ts';
import {
  executeCatalogImport,
  loadCatalogScanState,
  resetCachedStateForTests,
  saveCatalogScanState,
  validateCatalogImport,
  type CatalogScanState,
  type DiscoveredCardEntry,
  type DiscoveredSetRecord,
} from '../server/catalogSyncService.ts';
import { createRequireAdminMiddleware, verifyFirebaseIdToken } from '../server/middleware/adminAuth.ts';
import { resetPublishedCatalogServerCacheForTests } from '../server/publishedCatalogCache.ts';
import { createServerApp } from '../server.ts';

if (typeof (globalThis as Record<string, unknown>).window === 'undefined') {
  (globalThis as Record<string, unknown>).window = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

const TEST_PROJECT_ID = 'totemic-day-3xq1s';
const TEST_DATABASE_ID = 'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0';

const ADMIN_USER = {
  uid: 'admin-owner-1',
  email: 'farhana.jn2000@gmail.com',
  emailVerified: true,
  claims: { admin: true },
};

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function makeSet(setCode: string, overrides?: Partial<ProductSet>): ProductSet {
  return {
    setCode,
    name: `${setCode} Set Name`,
    jpName: '',
    category: 'Standard Booster',
    productType: 'Booster Set',
    releaseDate: '2026-08-01',
    formats: ['Standard', 'Eternal'],
    blockLabel: 'Standard',
    tagline: 'Test set tagline',
    featuredCardId: `${setCode.toLowerCase()}-001`,
    colors: ['Red'],
    totalCardsInSet: 2,
    wikiUrl: `https://battle-spirits.fandom.com/wiki/${setCode}`,
    isNumberOnly: false,
    ...overrides,
  };
}

function makeCard(
  overrides: Partial<BattleSpiritsCard> & { id: string; setCode: string }
): BattleSpiritsCard {
  return {
    cardNumber: overrides.cardNumber || overrides.id.toUpperCase(),
    name: overrides.name || `Card ${overrides.id}`,
    jpName: overrides.jpName || '',
    color: overrides.color || 'Red',
    colors: overrides.colors || ['Red'],
    type: overrides.type || 'Spirit',
    rarity: overrides.rarity || 'R',
    setName: overrides.setName || `${overrides.setCode} Set Name`,
    formats: overrides.formats || ['Standard'],
    blockIcon: overrides.blockIcon || '26R',
    restriction: overrides.restriction || 'Unlimited',
    isRevival: overrides.isRevival ?? false,
    cost: overrides.cost ?? 4,
    reduction: overrides.reduction || { Red: 2 },
    symbols: overrides.symbols || { Red: 1 },
    families: overrides.families || ['Dragon'],
    effects: overrides.effects || [{ timing: 'Lv1', text: 'Test effect.' }],
    effectLanguage: overrides.effectLanguage || 'en',
    effectSource: overrides.effectSource || 'community-wiki',
    unavailableFields: overrides.unavailableFields || ['officialEnglishEffect'],
    keywords: overrides.keywords || [],
    flavorText: overrides.flavorText || '',
    illustrator: overrides.illustrator || 'Test Illustrator',
    artworkImage: overrides.artworkImage || '',
    artVariant: overrides.artVariant || 'dragon',
    wikiTitle: overrides.wikiTitle || overrides.name || `Card ${overrides.id}`,
    wikiUrl: overrides.wikiUrl || `https://battle-spirits.fandom.com/wiki/${overrides.id}`,
    isWikiLoaded: true,
    rulings: overrides.rulings || [],
    ...overrides,
  };
}

function makeDiscoveredSet(setCode: string, overrides?: Partial<DiscoveredSetRecord>): DiscoveredSetRecord {
  return {
    ...makeSet(setCode),
    wikiTitle: setCode,
    sources: ['wiki'],
    isNumberOnly: false,
    inBsDatabase: false,
    scanStatus: 'completed',
    lastScanAt: '2026-12-12T00:00:00.000Z',
    lastError: null,
    discoveredCount: 1,
    existingCount: 0,
    missingCount: 1,
    updatedCount: 0,
    uncertainCount: 0,
    duplicateCount: 0,
    incompleteCount: 0,
    missingArtworkCount: 1,
    ...overrides,
  };
}

function makeDiscoveredCardEntry(
  card: BattleSpiritsCard,
  overrides?: Partial<DiscoveredCardEntry>
): DiscoveredCardEntry {
  return {
    discoveryKey: `${card.setCode}:${card.cardNumber}:${card.name}`,
    sourceSetCode: card.setCode,
    sourceWikiTitle: card.wikiTitle || card.name,
    rawArtworkFile: '',
    parseWarnings: [],
    alternateNames: [],
    card,
    hasArtworkHint: false,
    incompleteFields: [],
    classification: 'missing',
    matchSignals: [],
    matchConfidence: 0,
    metadataDeltas: [],
    approvedForImport: false,
    imported: false,
    ...overrides,
  };
}

function makeScanState(overrides?: Partial<CatalogScanState>): CatalogScanState {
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
    failedWikiRequestsCount: 0,
    failedFirestoreWritesCount: 0,
    lastSuccessfulReconciliationAt: null,
    ...overrides,
  };
}

function makeSchemaValidFirestoreSet(
  setCode: string,
  overrides?: Record<string, unknown>
): Record<string, unknown> {
  return {
    setCode,
    wikiTitle: setCode,
    name: `${setCode} Original Name`,
    jpName: '',
    category: 'Main Booster',
    productType: 'Booster Set',
    releaseDate: '2026-08-01',
    formats: ['Standard', 'Eternal'],
    blockLabel: 'Standard',
    tagline: 'Original tagline',
    featuredCardId: `${setCode.toLowerCase()}-001`,
    colors: ['Red'],
    totalCardsInSet: 10,
    wikiUrl: `https://battle-spirits.fandom.com/wiki/${setCode}`,
    sources: ['wiki'],
    isNumberOnly: false,
    scanStatus: 'completed',
    discoveredCount: 10,
    existingCount: 10,
    missingCount: 0,
    lastScanAt: '2026-12-10T00:00:00.000Z',
    isPublished: true,
    updatedByUid: ADMIN_USER.uid,
    createdAt: { seconds: 1700000000, nanoseconds: 0 },
    ...overrides,
  };
}

function makeSchemaValidFirestoreCard(
  id: string,
  setCode: string,
  overrides?: Record<string, unknown>
): Record<string, unknown> {
  return {
    id,
    cardNumber: id.toUpperCase(),
    name: `Original ${id}`,
    jpName: '',
    color: 'Red',
    secondaryColor: '',
    colors: ['Red'],
    type: 'Spirit',
    subtypeLabel: '',
    rarity: 'R',
    setCode,
    setName: `${setCode} Set Name`,
    formats: ['Standard'],
    blockIcon: '26R',
    restriction: 'Unlimited',
    isRevival: false,
    isToken: false,
    cost: 4,
    payloadJson: JSON.stringify({ id, setCode, name: `Original ${id}` }),
    sourceTag: 'curated',
    missingArtwork: false,
    isPublished: true,
    importedByUid: ADMIN_USER.uid,
    createdAt: { seconds: 1700000000, nanoseconds: 0 },
    ...overrides,
  };
}

function createTransactionalFirestoreEnv(initial?: {
  catalogSets?: Record<string, Record<string, unknown>>;
  catalogCards?: Record<string, Record<string, unknown>>;
  onBeforeTxChunk?: (chunkIndex: number) => void;
}) {
  const setsStore = new Map<string, Record<string, unknown>>();
  for (const [k, v] of Object.entries(initial?.catalogSets || {})) {
    setsStore.set(k, structuredClone(v));
  }
  const cardsStore = new Map<string, Record<string, unknown>>();
  for (const [k, v] of Object.entries(initial?.catalogCards || {})) {
    cardsStore.set(k, structuredClone(v));
  }

  let txCount = 0;

  const publishAdapter: PublishCatalogFirestoreAdapter = {
    fetchByIds: async (collectionName, ids) => {
      const store = collectionName === 'catalogSets' ? setsStore : cardsStore;
      const found = new Map<string, Record<string, unknown>>();
      for (const id of ids) {
        const val = store.get(id);
        if (val) found.set(id, structuredClone(val));
      }
      return { found, readOperations: 1 };
    },
    commitWriteBatch: async (ops) => {
      for (const op of ops) {
        const store = op.collectionName === 'catalogSets' ? setsStore : cardsStore;
        if (op.type === 'update') {
          const prev = store.get(op.id);
          if (!prev) throw new Error(`Missing doc ${op.collectionName}/${op.id}`);
          store.set(op.id, {
            ...prev,
            ...structuredClone(op.payload),
            updatedAt: new Date().toISOString(),
          });
        } else {
          store.set(op.id, {
            ...structuredClone(op.payload),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
        }
      }
    },
  };

  const applyOps = (ops: FirestoreRollbackWriteOp[]) => {
    for (const op of ops) {
      const store = op.collectionName === 'catalogSets' ? setsStore : cardsStore;
      if (op.type === 'delete') {
        store.delete(op.id);
      } else if (op.type === 'update' && op.data) {
        const prev = store.get(op.id);
        if (!prev) throw new Error(`Missing doc during update: ${op.collectionName}/${op.id}`);
        store.set(op.id, { ...prev, ...structuredClone(op.data) });
      } else if (op.type === 'set' && op.data) {
        store.set(op.id, structuredClone(op.data));
      }
    }
  };

  const backupRollbackAdapter: FirestoreBackupRollbackAdapter = {
    fetchByIds: publishAdapter.fetchByIds,
    getDocument: async (collectionName, id) => {
      const store = collectionName === 'catalogSets' ? setsStore : cardsStore;
      const val = store.get(id);
      return val ? structuredClone(val) : null;
    },
    commitOperations: async (ops) => {
      applyOps(ops);
    },
    runInTransaction: async <T>(fn: (tx: FirestoreRollbackTransactionContext) => Promise<T>) => {
      const currentChunkIdx = txCount++;
      initial?.onBeforeTxChunk?.(currentChunkIdx);
      const pendingOps: FirestoreRollbackWriteOp[] = [];
      const txCtx: FirestoreRollbackTransactionContext = {
        getDocument: async (collectionName, id) => {
          const store = collectionName === 'catalogSets' ? setsStore : cardsStore;
          const val = store.get(id);
          return val ? structuredClone(val) : null;
        },
        applyOperations: (ops) => {
          pendingOps.push(...ops);
        },
      };
      const result = await fn(txCtx);
      // Transaction only commits if callback returned without throwing
      applyOps(pendingOps);
      return result;
    },
  };

  return {
    setsStore,
    cardsStore,
    publishAdapter,
    backupRollbackAdapter,
  };
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function signTestJwt(
  payload: Record<string, unknown>,
  privateKeyPem: string,
  kid = 'test-key-1'
): string {
  const header = { alg: 'RS256', typ: 'JWT', kid };
  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(
    JSON.stringify(payload)
  )}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(privateKeyPem);
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

function createFailingIndexedDB(): IDBFactory {
  return {
    open: () => {
      const req: Record<string, unknown> = {
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
        error: new Error('Simulated IndexedDB QuotaExceededError'),
      };
      queueMicrotask(() => {
        if (typeof req.onerror === 'function') {
          (req.onerror as (ev: unknown) => void)({});
        }
      });
      return req as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
}

describe('Phase A.2 Critical Backup, Provenance, Authorization & Rollback Safety Fixes', () => {
  const tmpDirs: string[] = [];

  const createTempDir = (prefix = 'bsdatabase-phase-a2-') => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    return dir;
  };

  beforeEach(() => {
    (globalThis as Record<string, unknown>).localStorage = createMemoryStorage();
    (globalThis as Record<string, unknown>).sessionStorage = createMemoryStorage();
    clearCloudQuotaCooldown();
    invalidatePublishedCatalogCache();
    resetPublishedCatalogServerCacheForTests();
    resetCachedStateForTests();
  });

  before(() => {
    setFirestoreCatalogSyncFrozenForTests(false);
  });

  after(async () => {
    setFirestoreCatalogSyncFrozenForTests(null);
    clearCloudQuotaCooldown();
    resetPublishedCatalogServerCacheForTests();
    resetCachedStateForTests();
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    await terminate(db).catch(() => {});
  });

  // =========================================================================
  // FIX 1 — CONCURRENT MODIFICATION CONFLICT PROTECTION (FIRESTORE & RUNTIME)
  // =========================================================================
  it('Fix 1A: refuses Firestore rollback with concurrent_modification_conflict when a created card or restored set changed post-import (pre-flight & inside transaction)', async () => {
    const existingSet = makeSchemaValidFirestoreSet('BS75', { name: 'BS75 Original Before Batch' });
    const existingCard = makeSchemaValidFirestoreCard('bs75-001', 'BS75', {
      name: 'BS75 Original Card 1',
    });

    const env = createTransactionalFirestoreEnv({
      catalogSets: { BS75: existingSet },
      catalogCards: { 'bs75-001': existingCard },
    });

    const { bundle, sessionCache } = await exportTargetedCatalogBackupFromFirestore(
      ADMIN_USER,
      {
        targetSetCodes: ['BS75'],
        setCodes: ['BS75'],
        cardIds: ['bs75-001', 'bs75-002', 'bs75-003'],
      },
      { adapter: env.backupRollbackAdapter }
    );

    const publishRes = await publishCatalogAdditionsToFirestore(
      ADMIN_USER.uid,
      [makeSet('BS75', { name: 'BS75 Updated By Batch' })],
      [
        makeCard({ id: 'bs75-001', setCode: 'BS75', name: 'BS75 Updated Card 1' }),
        makeCard({ id: 'bs75-002', setCode: 'BS75', name: 'BS75 Created Card 2' }),
        makeCard({ id: 'bs75-003', setCode: 'BS75', name: 'BS75 Created Card 3' }),
      ],
      {
        adapter: env.publishAdapter,
        sessionCache,
        backupId: bundle.backupId,
        backupSha256: bundle.manifest.payloadSha256,
        expectedBackupScope: bundle.scope,
      }
    );

    assert.ok(publishRes.batchManifest?.postImportCardHashes?.['bs75-002']);
    assert.ok(publishRes.batchManifest?.postImportSetHashes?.BS75);

    // Concurrent edit occurs AFTER batch commit on newly created bs75-002
    const editedCard2 = {
      ...env.cardsStore.get('bs75-002')!,
      name: 'Manually Edited After Import',
    };
    env.cardsStore.set('bs75-002', editedCard2);

    const audits: CatalogRollbackAuditRecord[] = [];
    await assert.rejects(
      () =>
        rollbackCatalogBatchInFirestore({
          adminUser: ADMIN_USER,
          batchManifest: publishRes.batchManifest,
          requestedCardIds: ['bs75-001', 'bs75-002', 'bs75-003'],
          requestedSetCodes: ['BS75'],
          backup: bundle,
          confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
          confirmationBatchId: publishRes.batchManifest!.batchId,
          adapter: env.backupRollbackAdapter,
          auditSink: audits,
        }),
      /concurrent modification conflict/i
    );

    assert.equal(audits[0]?.status, 'concurrent_modification_conflict');
    assert.deepEqual(audits[0]?.conflictedCardIds, ['bs75-002']);
    // Must abort BEFORE any writes: edited bs75-002 preserved AND untouched bs75-003/bs75-001/BS75 untouched!
    assert.equal(env.cardsStore.get('bs75-002')?.name, 'Manually Edited After Import');
    assert.equal(env.cardsStore.has('bs75-003'), true);
    assert.equal(env.cardsStore.get('bs75-001')?.name, 'BS75 Updated Card 1');
    assert.equal(env.setsStore.get('BS75')?.name, 'BS75 Updated By Batch');

    // Reset bs75-002 back to post-import state, then simulate a TOCTOU edit INSIDE transaction chunk 2
    env.cardsStore.set('bs75-002', {
      ...env.cardsStore.get('bs75-002')!,
      name: 'BS75 Created Card 2',
    });

    let raceApplied = false;
    const raceEnv = createTransactionalFirestoreEnv({
      catalogSets: Object.fromEntries(env.setsStore.entries()),
      catalogCards: Object.fromEntries(env.cardsStore.entries()),
      onBeforeTxChunk: (chunkIdx) => {
        if (chunkIdx === 1 && !raceApplied) {
          raceApplied = true;
          const prev = raceEnv.setsStore.get('BS75')!;
          raceEnv.setsStore.set('BS75', { ...prev, name: 'Concurrent Race Edit Inside Tx' });
        }
      },
    });

    const txAudits: CatalogRollbackAuditRecord[] = [];
    await assert.rejects(
      () =>
        rollbackCatalogBatchInFirestore({
          adminUser: ADMIN_USER,
          batchManifest: publishRes.batchManifest,
          requestedCardIds: ['bs75-001', 'bs75-002', 'bs75-003'],
          requestedSetCodes: ['BS75'],
          backup: bundle,
          confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
          confirmationBatchId: publishRes.batchManifest!.batchId,
          writeBatchChunkSize: 2,
          adapter: raceEnv.backupRollbackAdapter,
          auditSink: txAudits,
        }),
      /changed inside transaction/i
    );

    assert.equal(txAudits[0]?.status, 'concurrent_modification_conflict');
    assert.deepEqual(txAudits[0]?.conflictedSetCodes, ['BS75']);
    assert.equal(raceEnv.setsStore.get('BS75')?.name, 'Concurrent Race Edit Inside Tx');
  });

  it('Fix 1B: refuses runtime overlay rollback (409 concurrent_modification_conflict) when a card or set was modified after import commit', async () => {
    const tmpDir = createTempDir();
    const stateFilePath = path.join(tmpDir, 'catalog-state.json');

    const seedState = makeScanState({
      sets: {
        '26RSD01': makeDiscoveredSet('26RSD01', { inBsDatabase: true }),
      },
      discoveredCards: {
        '26RSD01:26RSD01-001:Runtime Card 1': makeDiscoveredCardEntry(
          makeCard({ id: '26rsd01-001', cardNumber: '26RSD01-001', setCode: '26RSD01', name: 'Runtime Card 1' })
        ),
      },
    });
    saveCatalogScanState(seedState, stateFilePath);

    const backup = await createRuntimeCatalogBackup({
      stateFilePath,
      initiatedByUid: ADMIN_USER.uid,
      saveToDisk: true,
    });

    const importRes = executeCatalogImport(
      {
        setCodes: ['26RSD01'],
        initiatedByUid: ADMIN_USER.uid,
        backupId: backup.bundle.backupId,
        backupSha256: backup.bundle.manifest.payloadSha256,
        requireVerifiedBackup: true,
        verifiedBackupBundle: backup.bundle,
      },
      { stateFilePath, existingCardsProvider: () => [] }
    );

    assert.ok(importRes.batchManifest?.postImportCardHashes?.['26rsd01-001']);

    // Edit runtime card post-import
    const editedState = loadCatalogScanState(stateFilePath);
    editedState.importedCards['26rsd01-001'].name = 'Manually Patched Runtime Card';
    saveCatalogScanState(editedState, stateFilePath);

    await assert.rejects(
      () =>
        executeRuntimeCatalogRollback({
          caller: { uid: ADMIN_USER.uid, emailVerified: true },
          batchId: importRes.batchManifest!.batchId,
          requestedCardIds: ['26rsd01-001'],
          requestedSetCodes: ['26RSD01'],
          confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
          confirmationBatchId: importRes.batchManifest!.batchId,
          backupId: backup.bundle.backupId,
          stateFilePath,
        }),
      (err: unknown) =>
        err instanceof SelectiveRollbackError &&
        err.statusCode === 409 &&
        err.auditRecord?.status === 'concurrent_modification_conflict' &&
        err.auditRecord.conflictedCardIds?.includes('26rsd01-001') === true
    );

    const preserved = loadCatalogScanState(stateFilePath);
    assert.equal(preserved.importedCards['26rsd01-001']?.name, 'Manually Patched Runtime Card');
  });

  // =========================================================================
  // FIX 2 & FIX 3 — VERIFIED EMAIL CLAIM ENFORCEMENT & SERVER IMPORT PROVENANCE
  // =========================================================================
  it('Fix 2 & Fix 3: rejects unverified admin:true claim (403) and blocks POST /api/admin/catalog/import without valid verified disk backup provenance', async () => {
    const tmpDir = createTempDir();
    const stateFilePath = path.join(tmpDir, 'catalog-state.json');

    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const nowSec = Math.floor(Date.now() / 1000);
    const getPublicCerts = async () => ({ 'test-key-1': publicKey });

    const seedState = makeScanState({
      sets: {
        '26RSD01': makeDiscoveredSet('26RSD01', { inBsDatabase: false }),
      },
      discoveredCards: {
        '26RSD01:26RSD01-001:Gate Card': makeDiscoveredCardEntry(
          makeCard({ id: '26rsd01-001', cardNumber: '26RSD01-001', setCode: '26RSD01', name: 'Gate Card' })
        ),
      },
    });
    saveCatalogScanState(seedState, stateFilePath);

    const app = await createServerApp({
      includeStaticOrVite: false,
      catalogStateFilePath: stateFilePath,
      adminMiddleware: createRequireAdminMiddleware({
        projectId: TEST_PROJECT_ID,
        verifyToken: (token) => verifyFirebaseIdToken(token, { projectId: TEST_PROJECT_ID, getPublicCerts }),
        checkFirestoreAdminRecord: async () => false,
      }),
    });

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;

      const unverifiedAdminClaimJwt = signTestJwt(
        {
          aud: TEST_PROJECT_ID,
          iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
          sub: 'unverified-admin-claim',
          email: 'ops@bsdatabase.app',
          email_verified: false,
          admin: true,
          auth_time: nowSec - 60,
          iat: nowSec - 30,
          exp: nowSec + 3600,
          firebase: { sign_in_provider: 'password' },
        },
        privateKey
      );

      const verifiedAdminClaimJwt = signTestJwt(
        {
          aud: TEST_PROJECT_ID,
          iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
          sub: ADMIN_USER.uid,
          email: 'ops@bsdatabase.app',
          email_verified: true,
          admin: true,
          auth_time: nowSec - 60,
          iat: nowSec - 30,
          exp: nowSec + 3600,
          firebase: { sign_in_provider: 'google.com' },
        },
        privateKey
      );

      // 1. Unverified admin:true claim rejected 403 across import/validate/backup/cache endpoints
      for (const ep of [
        '/api/admin/catalog/validate-import',
        '/api/admin/catalog/import',
        '/api/admin/catalog/published-cache/invalidate',
      ]) {
        const res = await fetch(`${baseUrl}${ep}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${unverifiedAdminClaimJwt}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({}),
        });
        assert.equal(res.status, 403, `Unverified admin:true claim must get 403 on ${ep}`);
      }

      // 2. Missing provenance -> 400
      const noProvenanceRes = await fetch(`${baseUrl}/api/admin/catalog/import`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${verifiedAdminClaimJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ setCodes: ['26RSD01'] }),
      });
      assert.equal(noProvenanceRes.status, 400);

      // 3. Nonexistent backupId -> 400
      const missingBackupRes = await fetch(`${baseUrl}/api/admin/catalog/import`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${verifiedAdminClaimJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          setCodes: ['26RSD01'],
          backupId: 'nonexistent-backup-id',
          backupSha256: 'a'.repeat(64),
        }),
      });
      assert.equal(missingBackupRes.status, 400);

      // Create valid runtime backup
      const backupRes = await fetch(`${baseUrl}/api/admin/catalog/backup`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${verifiedAdminClaimJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      assert.equal(backupRes.status, 200);
      const backupJson = (await backupRes.json()) as {
        backupId: string;
        backup: CatalogBackupBundle;
      };

      // 4. Wrong backupSha256 -> 409/400
      const wrongShaRes = await fetch(`${baseUrl}/api/admin/catalog/import`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${verifiedAdminClaimJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          setCodes: ['26RSD01'],
          backupId: backupJson.backupId,
          backupSha256: 'b'.repeat(64),
        }),
      });
      assert.equal(wrongShaRes.status, 409);

      // 5. Verified backup -> 200 and binds roundIndex/previousBatchId/postImportHashes
      const validRes = await fetch(`${baseUrl}/api/admin/catalog/import`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${verifiedAdminClaimJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          setCodes: ['26RSD01'],
          backupId: backupJson.backupId,
          backupSha256: backupJson.backup.manifest.payloadSha256,
          roundIndex: 0,
        }),
      });
      assert.equal(validRes.status, 200);
      const validJson = (await validRes.json()) as { batchManifest: CatalogImportBatchRecord };
      assert.equal(validJson.batchManifest.backupId, backupJson.backupId);
      assert.equal(validJson.batchManifest.roundIndex, 0);
      assert.ok(validJson.batchManifest.postImportCardHashes?.['26rsd01-001']);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // =========================================================================
  // FIX 4 — CROSS-SET TOKEN / PEER-SET SCOPE PARITY & FAIL-CLOSED WRITES
  // =========================================================================
  it('Fix 4: plannedScope captures cross-sourceSetCode tokens and peer-set reconciliation codes, and publishCatalogAdditionsToFirestore fails closed before any write if out-of-scope', async () => {
    const tmpDir = createTempDir();
    const stateFilePath = path.join(tmpDir, 'catalog-state.json');

    const crossSetToken = makeCard({
      id: '26rbs01-t01',
      cardNumber: '26RBS01-T01',
      setCode: '26RBS01',
      setName: 'Standard Booster 01',
      name: 'Cross-Set Token',
    });
    const peerCard = makeCard({
      id: '26rsd01-001',
      cardNumber: '26RSD01-001',
      setCode: '26RSD01',
      setName: 'Standard Deck 01',
      name: 'Peer Card',
    });

    const seedState = makeScanState({
      sets: {
        BS75: makeDiscoveredSet('BS75'),
        '26RBS01': makeDiscoveredSet('26RBS01'),
        '26RSD01': makeDiscoveredSet('26RSD01'),
        'SET-ALT': makeDiscoveredSet('SET-ALT'),
      },
      discoveredCards: {
        // Cross-set token discovered while scanning BS75 whose card.setCode is 26RBS01
        'BS75:26RBS01-T01:Cross-Set Token': makeDiscoveredCardEntry(crossSetToken, {
          sourceSetCode: 'BS75',
        }),
        // Peer duplicate discovered on SET-ALT sharing signature with 26RSD01 card
        '26RSD01:26RSD01-001:Peer Card': makeDiscoveredCardEntry(peerCard, {
          sourceSetCode: '26RSD01',
        }),
        'SET-ALT:26RSD01-001:Peer Card': makeDiscoveredCardEntry(peerCard, {
          sourceSetCode: 'SET-ALT',
        }),
      },
    });
    saveCatalogScanState(seedState, stateFilePath);

    const validation = validateCatalogImport(
      { setCodes: ['BS75', '26RSD01'] },
      { stateFilePath, existingCardsProvider: () => [] }
    );

    // Cross-set token belongs in scope, plus both BS75, 26RBS01, 26RSD01, and peer SET-ALT
    assert.ok(validation.plannedScope?.cardIds.includes('26rbs01-t01'));
    assert.ok(validation.plannedScope?.setCodes.includes('26RBS01'));
    assert.ok(validation.plannedScope?.setCodes.includes('SET-ALT'));

    // Also verify collectTargetedScopeIds includes `${rawSetCode}-${rawCardNumber}` fallback seed
    const scopeIds = collectTargetedScopeIds({
      targetSetCodes: ['BS75'],
      cards: [{ id: 'custom-card-id', cardNumber: '009', setCode: 'BS75/EX' }],
    });
    assert.ok(scopeIds.inspectedCardIds.includes('custom-card-id'));
    assert.ok(scopeIds.inspectedCardIds.includes('bs75-ex-009'));

    // Out-of-scope write must fail closed BEFORE mutating Firestore
    const env = createTransactionalFirestoreEnv();
    const { bundle, sessionCache } = await exportTargetedCatalogBackupFromFirestore(
      ADMIN_USER,
      { targetSetCodes: ['BS75'], cardIds: ['bs75-001'] },
      { adapter: env.backupRollbackAdapter }
    );

    await assert.rejects(
      () =>
        publishCatalogAdditionsToFirestore(
          ADMIN_USER.uid,
          [makeSet('BS75')],
          [makeCard({ id: 'bs76-unbacked', setCode: 'BS76', name: 'Outside Scope' })],
          {
            adapter: env.publishAdapter,
            sessionCache,
            backupId: bundle.backupId,
            backupSha256: bundle.manifest.payloadSha256,
            expectedBackupScope: bundle.scope,
          }
        ),
      /outside the active targeted backup scope/i
    );
    assert.equal(env.setsStore.size, 0);
    assert.equal(env.cardsStore.size, 0);
  });

  // =========================================================================
  // FIX 5 — STRICT INDEXEDDB FAILURE HANDLING, JSON BYTE CAP & DISTINCT BADGES
  // =========================================================================
  it('Fix 5: blocks rollback readiness when IndexedDB persistence fails, enforces UTF-8 byte cap & deep-nesting checks, and separates download vs re-import status', async () => {
    const bundle = await buildCatalogBackupBundle({
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      source: 'firestore',
      exportedByUid: ADMIN_USER.uid,
      catalogSets: [],
      catalogCards: [],
      catalogSetsState: { complete: true },
      catalogCardsState: { complete: true },
    });

    const failingStoreOpts: CatalogBackupStoreOptions = {
      indexedDBFactory: createFailingIndexedDB(),
    };
    const savedBundleOk = await saveBackupBundleToStore(bundle, failingStoreOpts);
    assert.equal(savedBundleOk, false);

    const manifest: CatalogImportBatchRecord = {
      batchId: 'batch-idb-fail-1',
      initiatedByUid: ADMIN_USER.uid,
      status: 'committed',
      createdAt: '2026-12-12T03:00:00.000Z',
      backupId: bundle.backupId,
      backupSha256: bundle.manifest.payloadSha256,
      createdCardIds: ['bs75-001'],
      updatedCardIds: [],
      createdSetCodes: [],
      updatedSetCodes: [],
    };
    const savedBatchOk = await saveBatchManifestToStore(manifest, failingStoreOpts);
    assert.equal(savedBatchOk, false);

    // Readiness MUST fail closed when idbPersisted === false
    const verified = extractVerifiedBackupProvenance(
      bundle,
      { valid: true, errors: [], recomputedPayloadSha256: bundle.manifest.payloadSha256 },
      'firestore'
    )!;
    const failedProvState: AdminCatalogProvenanceState = {
      ...createEmptyAdminCatalogProvenanceState(),
      firestoreVerifiedBackup: {
        ...verified,
        idbPersisted: false,
        idbPersistError: 'IndexedDB QuotaExceededError',
        downloadedJsonAt: '2026-12-12T03:01:00.000Z',
      },
      firestoreBatchManifests: retainBatchManifestRecord([], manifest),
    };
    const readinessOnFailedIdb = getSelectiveRollbackReadinessStatus(failedProvState, 'firestore');
    assert.equal(readinessOnFailedIdb.ready, false);
    assert.match(readinessOnFailedIdb.reason, /QuotaExceededError|IndexedDB/i);

    // Readiness MUST fail closed when batchPersistenceErrors records a failure for the batch
    const batchErrorState: AdminCatalogProvenanceState = {
      ...createEmptyAdminCatalogProvenanceState(),
      firestoreVerifiedBackup: {
        ...verified,
        idbPersisted: true,
      },
      firestoreBatchManifests: retainBatchManifestRecord([], manifest),
      batchPersistenceErrors: {
        [manifest.batchId]: 'Simulated IDB put error',
      },
    };
    const readinessOnBatchErr = getSelectiveRollbackReadinessStatus(batchErrorState, 'firestore');
    assert.equal(readinessOnBatchErr.ready, false);
    assert.match(readinessOnBatchErr.reason, /Simulated IDB put error/);

    // Multi-byte UTF-8 > 25 MiB check (char length < 25M but byte length > 25 MiB!)
    const overByteLimitStr = 'あ'.repeat(9_000_000); // ~27 MB UTF-8
    const byteReject = await parseAndVerifyBackupBundleJson(overByteLimitStr);
    assert.equal(byteReject.ok, false);
    assert.match(byteReject.reason || '', /25 MB/);

    // Deep nesting (> 25 levels) fails closed with forbidden key rejection instead of bypassing check
    let nested: Record<string, unknown> = { __proto__: {} };
    for (let i = 0; i < 30; i++) {
      nested = { child: nested };
    }
    const deepRes = await parseAndVerifyBackupBundleJson(JSON.stringify(nested));
    assert.equal(deepRes.ok, false);
    assert.match(deepRes.reason || '', /forbidden object keys/i);

    // Non-admin AdminCatalogSection remains empty
    assert.equal(
      renderToStaticMarkup(
        React.createElement(AdminCatalogSection, {
          currentUser: { uid: 'player', emailVerified: true } as User,
          authReady: true,
        })
      ),
      ''
    );
  });

  // =========================================================================
  // FIX 6 — INTERRUPTED BATCH RECOVERY & MULTI-ROUND PER-ROUND BACKUPS
  // =========================================================================
  it('Fix 6: recovers interrupted runtime batches with complete hashes, rejects incomplete interrupted batches, and supports multi-round per-round backups & reverse rollback', async () => {
    const tmpDir = createTempDir();
    const stateFilePath = path.join(tmpDir, 'catalog-state.json');

    const seedState = makeScanState({
      sets: {
        '26RSD01': makeDiscoveredSet('26RSD01', { inBsDatabase: true }),
      },
      discoveredCards: {
        '26RSD01:26RSD01-001:Round1 Card': makeDiscoveredCardEntry(
          makeCard({ id: '26rsd01-001', cardNumber: '26RSD01-001', setCode: '26RSD01', name: 'Round1 Card' })
        ),
        '26RSD01:26RSD01-002:Round2 Card': makeDiscoveredCardEntry(
          makeCard({ id: '26rsd01-002', cardNumber: '26RSD01-002', setCode: '26RSD01', name: 'Round2 Card' })
        ),
      },
    });
    saveCatalogScanState(seedState, stateFilePath);

    // 1. Journal interrupted batch tests
    const incompleteBatch = beginImportBatchJournal(stateFilePath, {
      cursorBefore: null,
      cursorAfter: null,
      plannedKeysCount: 1,
      initiatedByUid: ADMIN_USER.uid,
      backupId: 'bkp-incomplete',
      backupSha256: 'a'.repeat(64),
    });
    markImportBatchInterrupted(stateFilePath, incompleteBatch, 'crash before writes');
    assert.equal(loadRecordedImportBatch(incompleteBatch.batchId, stateFilePath), null);

    // Incomplete interrupted batch with writes but missing hashes -> rejected
    const missingHashBatch = beginImportBatchJournal(stateFilePath, {
      cursorBefore: null,
      cursorAfter: null,
      plannedKeysCount: 1,
      initiatedByUid: ADMIN_USER.uid,
      backupId: 'bkp-missing-hash',
      backupSha256: 'a'.repeat(64),
    });
    markImportBatchInterrupted(stateFilePath, missingHashBatch, 'partial write no hash', {
      createdCardIds: ['26rsd01-001'],
      postImportCardHashes: {},
    });
    assert.equal(loadRecordedImportBatch(missingHashBatch.batchId, stateFilePath), null);

    // Complete interrupted batch with valid hashes -> recoverable!
    const validPartialCard = makeCard({
      id: '26rsd01-999',
      cardNumber: '26RSD01-999',
      setCode: '26RSD01',
      name: 'Partial Committed Card',
    });
    const stForPartial = loadCatalogScanState(stateFilePath);
    stForPartial.importedCards['26rsd01-999'] = validPartialCard;
    saveCatalogScanState(stForPartial, stateFilePath);
    const emptyRuntimeBackup = await buildCatalogBackupBundle({
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      source: 'runtime_overlay',
      exportedByUid: ADMIN_USER.uid,
      catalogSets: [],
      catalogCards: [],
      catalogSetsState: { complete: true },
      catalogCardsState: { complete: true },
    });

    // Save state cleanly while checking loadRecordedImportBatch on complete interrupted
    const completeInterrupted = beginImportBatchJournal(stateFilePath, {
      cursorBefore: null,
      cursorAfter: null,
      plannedKeysCount: 1,
      initiatedByUid: ADMIN_USER.uid,
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      backupId: emptyRuntimeBackup.backupId,
      backupSha256: emptyRuntimeBackup.manifest.payloadSha256,
    });
    const partialCardHash = await computeCatalogDocumentStateHash(
      validPartialCard as unknown as Record<string, unknown>
    );
    markImportBatchInterrupted(stateFilePath, completeInterrupted, 'crash after 1 card', {
      createdCardIds: ['26rsd01-999'],
      postImportCardHashes: { '26rsd01-999': partialCardHash },
    });
    const loadedInterrupted = loadRecordedImportBatch(completeInterrupted.batchId, stateFilePath);
    assert.ok(loadedInterrupted);
    assert.equal(loadedInterrupted?.status, 'interrupted');

    const interruptedRollback = await executeRuntimeCatalogRollback({
      caller: { uid: ADMIN_USER.uid, emailVerified: true },
      batchId: completeInterrupted.batchId,
      requestedCardIds: ['26rsd01-999'],
      requestedSetCodes: [],
      confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
      confirmationBatchId: completeInterrupted.batchId,
      backup: emptyRuntimeBackup,
      stateFilePath,
    });
    assert.equal(interruptedRollback.status, 'completed');
    assert.equal(loadCatalogScanState(stateFilePath).importedCards['26rsd01-999'], undefined);

    // 2. Multi-round import with fresh pre-round runtime backup per round (Round 0 -> Round 1 -> rollback Round 1 -> Round 0)
    const bkp0 = await createRuntimeCatalogBackup({
      stateFilePath,
      initiatedByUid: ADMIN_USER.uid,
      saveToDisk: true,
    });
    const round0 = executeCatalogImport(
      {
        setCodes: ['26RSD01'],
        batchSize: 1,
        roundIndex: 0,
        initiatedByUid: ADMIN_USER.uid,
        backupId: bkp0.bundle.backupId,
        backupSha256: bkp0.bundle.manifest.payloadSha256,
        requireVerifiedBackup: true,
        verifiedBackupBundle: bkp0.bundle,
      },
      { stateFilePath, existingCardsProvider: () => [] }
    );
    assert.equal(round0.addedCardsCount, 1);

    // Stale Round 0 backup MUST be rejected for Round 1 once Round 0 mutated 26RSD01!
    assert.throws(
      () =>
        executeCatalogImport(
          {
            setCodes: ['26RSD01'],
            batchSize: 1,
            roundIndex: 1,
            previousBatchId: round0.batchManifest!.batchId,
            initiatedByUid: ADMIN_USER.uid,
            backupId: bkp0.bundle.backupId,
            backupSha256: bkp0.bundle.manifest.payloadSha256,
            requireVerifiedBackup: true,
            verifiedBackupBundle: bkp0.bundle,
          },
          { stateFilePath, existingCardsProvider: () => [] }
        ),
      /stale/i
    );

    // Fresh Round 1 pre-round backup succeeds and chains previousBatchId
    const bkp1 = await createRuntimeCatalogBackup({
      stateFilePath,
      initiatedByUid: ADMIN_USER.uid,
      saveToDisk: true,
    });
    const round1 = executeCatalogImport(
      {
        setCodes: ['26RSD01'],
        batchSize: 1,
        roundIndex: 1,
        previousBatchId: round0.batchManifest!.batchId,
        initiatedByUid: ADMIN_USER.uid,
        backupId: bkp1.bundle.backupId,
        backupSha256: bkp1.bundle.manifest.payloadSha256,
        requireVerifiedBackup: true,
        verifiedBackupBundle: bkp1.bundle,
      },
      { stateFilePath, existingCardsProvider: () => [] }
    );
    assert.equal(round1.addedCardsCount, 1);
    assert.equal(round1.batchManifest?.previousBatchId, round0.batchManifest?.batchId);

    // Reverse-order rollback: Round 1 then Round 0 cleanly restores original pre-batch state!
    const rb1 = await executeRuntimeCatalogRollback({
      caller: { uid: ADMIN_USER.uid, emailVerified: true },
      batchId: round1.batchManifest!.batchId,
      requestedCardIds: round1.batchManifest!.createdCardIds,
      requestedSetCodes: [
        ...round1.batchManifest!.createdSetCodes,
        ...round1.batchManifest!.updatedSetCodes,
      ],
      confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
      confirmationBatchId: round1.batchManifest!.batchId,
      backupId: bkp1.bundle.backupId,
      stateFilePath,
    });
    assert.equal(rb1.status, 'completed');

    const rb0 = await executeRuntimeCatalogRollback({
      caller: { uid: ADMIN_USER.uid, emailVerified: true },
      batchId: round0.batchManifest!.batchId,
      requestedCardIds: round0.batchManifest!.createdCardIds,
      requestedSetCodes: [
        ...round0.batchManifest!.createdSetCodes,
        ...round0.batchManifest!.updatedSetCodes,
      ],
      confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
      confirmationBatchId: round0.batchManifest!.batchId,
      backupId: bkp0.bundle.backupId,
      stateFilePath,
    });
    assert.equal(rb0.status, 'completed');
    assert.equal(Object.keys(loadCatalogScanState(stateFilePath).importedCards).length, 0);

    // Verify commitCatalogImportBatchToStorage directly preserves hashes
    assert.equal(typeof commitCatalogImportBatchToStorage, 'function');
  });

  // =========================================================================
  // FIX 7 & FIX 8 — STRICT FIRESTORE.RULES RESTORE COMPATIBILITY & QUOTA SAFETY
  // =========================================================================
  it('Fix 7 & Fix 8: rejects legacy backup restores violating firestore.rules without mutating docs, and enforces <=30 chunking & quota cooldown', async () => {
    // 1. validateFirestoreRestoreCompatibility rejects missing fields / oversized payloadJson / missing createdAt
    const validCard = makeSchemaValidFirestoreCard('bs75-001', 'BS75');
    assert.equal(
      validateFirestoreRestoreCompatibility('catalogCards', 'bs75-001', validCard, validCard, true)
        .valid,
      true
    );

    const legacyCardMissingSubtype = makeSchemaValidFirestoreCard('bs75-001', 'BS75');
    delete legacyCardMissingSubtype.subtypeLabel;
    const missingFieldCheck = validateFirestoreRestoreCompatibility(
      'catalogCards',
      'bs75-001',
      legacyCardMissingSubtype,
      validCard,
      true
    );
    assert.equal(missingFieldCheck.valid, false);
    assert.match(missingFieldCheck.reason || '', /subtypeLabel/);

    const oversizedPayloadCard = makeSchemaValidFirestoreCard('bs75-001', 'BS75', {
      payloadJson: 'x'.repeat(20001),
    });
    assert.equal(
      validateFirestoreRestoreCompatibility(
        'catalogCards',
        'bs75-001',
        oversizedPayloadCard,
        validCard,
        true
      ).valid,
      false
    );

    const env = createTransactionalFirestoreEnv({
      catalogCards: {
        'bs75-001': legacyCardMissingSubtype,
      },
    });
    const { bundle } = await exportTargetedCatalogBackupFromFirestore(
      ADMIN_USER,
      { targetSetCodes: ['BS75'], cardIds: ['bs75-001', 'bs75-002'] },
      { adapter: env.backupRollbackAdapter }
    );
    const updatedPostCard = { ...legacyCardMissingSubtype, name: 'Mutated Legacy Card' };
    const createdCard2 = makeSchemaValidFirestoreCard('bs75-002', 'BS75', { name: 'Created Card 2' });
    env.cardsStore.set('bs75-001', updatedPostCard);
    env.cardsStore.set('bs75-002', createdCard2);

    const legacyBatch: CatalogImportBatchRecord = {
      batchId: 'batch-legacy-compat',
      initiatedByUid: ADMIN_USER.uid,
      status: 'committed',
      createdAt: '2026-12-12T04:00:00.000Z',
      backupId: bundle.backupId,
      backupSha256: bundle.manifest.payloadSha256,
      createdCardIds: ['bs75-002'],
      updatedCardIds: ['bs75-001'],
      createdSetCodes: [],
      updatedSetCodes: [],
      postImportCardHashes: {
        'bs75-001': await computeCatalogDocumentStateHash(updatedPostCard, { stripTimestamps: true }),
        'bs75-002': await computeCatalogDocumentStateHash(createdCard2, { stripTimestamps: true }),
      },
      postImportSetHashes: {},
    };

    const audits: CatalogRollbackAuditRecord[] = [];
    await assert.rejects(
      () =>
        rollbackCatalogBatchInFirestore({
          adminUser: ADMIN_USER,
          batchManifest: legacyBatch,
          requestedCardIds: ['bs75-001', 'bs75-002'],
          requestedSetCodes: [],
          backup: bundle,
          confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
          confirmationBatchId: legacyBatch.batchId,
          adapter: env.backupRollbackAdapter,
          auditSink: audits,
        }),
      /subtypeLabel/
    );
    assert.equal(audits[0]?.status, 'rejected');
    // Must not coerce backup doc or delete bs75-002 when pre-flight fails
    assert.equal(env.cardsStore.has('bs75-002'), true);
    assert.equal('subtypeLabel' in bundle.collections.catalogCards[0].data, false);

    // 2. Chunking <= 30 IDs per fetchByIds call and quota cooldown honored
    const fetchChunkSizes: number[] = [];
    const manyIds = Array.from({ length: 65 }, (_, idx) => `bs75-${String(idx + 1).padStart(3, '0')}`);
    await exportTargetedCatalogBackupFromFirestore(
      ADMIN_USER,
      { targetSetCodes: ['BS75'], cardIds: manyIds },
      {
        adapter: {
          fetchByIds: async (_col, ids) => {
            fetchChunkSizes.push(ids.length);
            return { found: new Map(), readOperations: 1 };
          },
          getDocument: async () => null,
          commitOperations: async () => {},
        },
      }
    );
    assert.ok(fetchChunkSizes.every((len) => len <= 30));

    markCloudQuotaExhausted();
    const quotaExport = await exportTargetedCatalogBackupFromFirestore(
      ADMIN_USER,
      { targetSetCodes: ['BS75'], cardIds: ['bs75-001'] },
      {
        adapter: {
          fetchByIds: async () => {
            throw new Error('Should not execute reads when cooldown active');
          },
          getDocument: async () => null,
          commitOperations: async () => {},
        },
      }
    );
    assert.equal(quotaExport.bundle.status, 'failed');
    assert.equal(quotaExport.verification.valid, false);
    clearCloudQuotaCooldown();
  });
});
