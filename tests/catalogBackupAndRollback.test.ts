import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { terminate } from 'firebase/firestore';
import { db } from '../src/firebase.ts';
import { setFirestoreCatalogSyncFrozenForTests } from '../src/utils/catalogSyncFreeze.ts';
import type { BattleSpiritsCard } from '../src/types/card.ts';
import {
  SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
  buildCatalogBackupBundle,
  computeCatalogDocumentStateHash,
  planSelectiveCatalogRollback,
  verifyCatalogBackupBundle,
  type CatalogBackupBundle,
  type CatalogImportBatchRecord,
  type CatalogRollbackAuditRecord,
} from '../src/utils/catalogBackupAndRollback.ts';
import {
  exportCatalogBackupFromFirestore,
  rollbackCatalogBatchInFirestore,
  type FirestoreBackupRollbackAdapter,
  type FirestoreRollbackTransactionContext,
  type FirestoreRollbackWriteOp,
} from '../src/utils/catalogCloudSync.ts';
import {
  createRuntimeCatalogBackup,
  executeRuntimeCatalogRollback,
  loadRecordedImportBatch,
  SelectiveRollbackError,
} from '../server/catalogBackupRollbackService.ts';
import { iterateJsonlFile, resolveStorageLayout } from '../server/catalogStorage.ts';
import {
  executeCatalogImport,
  loadCatalogScanState,
  resetCachedStateForTests,
  saveCatalogScanState,
  type CatalogDependencies,
  type DiscoveredCardEntry,
  type DiscoveredSetRecord,
} from '../server/catalogSyncService.ts';
import { createRequireAdminMiddleware, verifyFirebaseIdToken } from '../server/middleware/adminAuth.ts';
import { createServerApp } from '../server.ts';

const TEST_PROJECT_ID = 'totemic-day-3xq1s';
const TEST_DATABASE_ID = 'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0';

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

function makeCard(
  overrides: Partial<BattleSpiritsCard> & { id: string; cardNumber: string; name: string }
): BattleSpiritsCard {
  return {
    jpName: '',
    color: 'Red',
    type: 'Spirit',
    rarity: 'C',
    setCode: '26RBS02',
    setName: 'Standard Booster 02',
    formats: ['Standard', 'Eternal'],
    blockIcon: 'Standard',
    restriction: 'Unlimited',
    isRevival: false,
    cost: 3,
    reduction: {},
    symbols: {},
    families: ['Dragon'],
    effects: [{ timing: 'Lv1', text: 'When summoned, draw 1 card.' }],
    effectLanguage: 'en',
    effectSource: 'community-wiki',
    unavailableFields: ['officialEnglishEffect'],
    keywords: [],
    flavorText: '',
    illustrator: 'Test Illustrator',
    artworkImage: '',
    artVariant: 'dragon',
    wikiTitle: overrides.name,
    wikiUrl: `https://battle-spirits.fandom.com/wiki/${encodeURIComponent(overrides.name)}`,
    isWikiLoaded: true,
    rulings: [],
    ...overrides,
  };
}

function makeDiscoveredEntry(
  card: BattleSpiritsCard,
  opts?: Partial<DiscoveredCardEntry>
): DiscoveredCardEntry {
  const revTag = card.isRevival ? 'rv' : 'orig';
  const discoveryKey =
    opts?.discoveryKey || `${card.setCode}::${card.cardNumber.toUpperCase()}::${revTag}::${card.id}`;
  return {
    discoveryKey,
    card,
    sourceSetCode: card.setCode,
    originalSetCode: card.setCode,
    sourceWikiTitle: card.wikiTitle || card.name,
    alternateNames: [],
    rawArtworkFile: '',
    hasArtworkHint: true,
    incompleteFields: [],
    parseWarnings: [],
    classification: 'missing',
    matchSignals: [],
    matchConfidence: 0,
    metadataDeltas: [],
    approvedForImport: false,
    imported: false,
    importedAt: null,
    wikiPageType: 'confirmed_card',
    ...opts,
  };
}

function makeSetRecord(setCode: string, overrides?: Partial<DiscoveredSetRecord>): DiscoveredSetRecord {
  return {
    setCode,
    wikiTitle: `${setCode} Set`,
    name: `${setCode} Set`,
    jpName: '',
    category: 'Standard Booster',
    productType: 'Booster Set',
    releaseDate: '2026-07-01',
    formats: ['Standard', 'Eternal'],
    blockLabel: 'Standard',
    tagline: '',
    featuredCardId: '',
    colors: ['Red'],
    totalCardsInSet: 10,
    wikiUrl: `https://battle-spirits.fandom.com/wiki/${setCode}`,
    sources: ['CatalogSync'],
    isNumberOnly: false,
    inBsDatabase: false,
    scanStatus: 'completed',
    discoveredCount: 0,
    existingCount: 0,
    missingCount: 0,
    updatedCount: 0,
    uncertainCount: 0,
    duplicateCount: 0,
    incompleteCount: 0,
    missingArtworkCount: 0,
    lastScanAt: '2026-12-01T00:00:00.000Z',
    lastError: null,
    ...overrides,
  };
}

function createInMemoryFirestoreAdapter(initial?: {
  catalogSets?: Record<string, Record<string, unknown>>;
  catalogCards?: Record<string, Record<string, unknown>>;
  failSetsReadError?: string;
  failCardsReadError?: string;
}): {
  adapter: FirestoreBackupRollbackAdapter;
  setsStore: Map<string, Record<string, unknown>>;
  cardsStore: Map<string, Record<string, unknown>>;
  committedOpsLog: FirestoreRollbackWriteOp[];
} {
  const setsStore = new Map<string, Record<string, unknown>>();
  for (const [k, v] of Object.entries(initial?.catalogSets || {})) {
    setsStore.set(k, structuredClone(v));
  }
  const cardsStore = new Map<string, Record<string, unknown>>();
  for (const [k, v] of Object.entries(initial?.catalogCards || {})) {
    cardsStore.set(k, structuredClone(v));
  }
  const committedOpsLog: FirestoreRollbackWriteOp[] = [];

  const getStore = (col: 'catalogSets' | 'catalogCards') =>
    col === 'catalogSets' ? setsStore : cardsStore;

  const applyOps = (ops: FirestoreRollbackWriteOp[]) => {
    for (const op of ops) {
      committedOpsLog.push(structuredClone(op));
      const store = getStore(op.collectionName);
      if (op.type === 'delete') {
        store.delete(op.id);
      } else if (op.type === 'update') {
        const existing = store.get(op.id);
        if (!existing) {
          throw new Error(`Document ${op.collectionName}/${op.id} missing during update.`);
        }
        store.set(op.id, {
          ...structuredClone(op.data || {}),
          createdAt: existing.createdAt,
          updatedAt: { __type: 'timestamp', iso: '2026-12-11T03:00:00.000Z' },
        });
      } else if (op.type === 'set') {
        store.set(op.id, {
          ...structuredClone(op.data || {}),
          updatedAt: { __type: 'timestamp', iso: '2026-12-11T03:00:00.000Z' },
        });
      }
    }
  };

  const adapter: FirestoreBackupRollbackAdapter = {
    readCollection: async (collectionName) => {
      if (collectionName === 'catalogSets' && initial?.failSetsReadError) {
        return { docs: [], complete: false, error: initial.failSetsReadError };
      }
      if (collectionName === 'catalogCards' && initial?.failCardsReadError) {
        return { docs: [], complete: false, error: initial.failCardsReadError };
      }
      const store = getStore(collectionName);
      const docs = Array.from(store.entries()).map(([id, data]) => ({
        id,
        data: structuredClone(data),
      }));
      return { docs, complete: true, expectedCount: docs.length };
    },
    getDocument: async (collectionName, id) => {
      const store = getStore(collectionName);
      const existing = store.get(id);
      return existing ? structuredClone(existing) : null;
    },
    commitOperations: async (ops) => {
      applyOps(ops);
    },
    runInTransaction: async <T>(fn: (tx: FirestoreRollbackTransactionContext) => Promise<T>) => {
      const pendingOps: FirestoreRollbackWriteOp[] = [];
      const txCtx: FirestoreRollbackTransactionContext = {
        getDocument: async (collectionName, id) => {
          const store = getStore(collectionName);
          const existing = store.get(id);
          return existing ? structuredClone(existing) : null;
        },
        applyOperations: (ops) => {
          pendingOps.push(...ops);
        },
      };
      const result = await fn(txCtx);
      applyOps(pendingOps);
      return result;
    },
  };

  return { adapter, setsStore, cardsStore, committedOpsLog };
}

describe('Catalog Backup & Selective Rollback Safety Suite', () => {
  const tmpRoots: string[] = [];

  const createTempStateFile = (prefix = 'bsdatabase-backup-rollback-'): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpRoots.push(dir);
    return path.join(dir, 'catalog-sync-state.json');
  };

  before(() => {
    setFirestoreCatalogSyncFrozenForTests(false);
  });

  beforeEach(() => {
    resetCachedStateForTests();
  });

  after(async () => {
    setFirestoreCatalogSyncFrozenForTests(null);
    resetCachedStateForTests();
    for (const dir of tmpRoots) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    await terminate(db).catch(() => {});
  });

  it('1. exports complete, deterministic, SHA-256 verified backups of catalogSets and catalogCards', async () => {
    const { adapter } = createInMemoryFirestoreAdapter({
      catalogSets: {
        BS70: {
          setCode: 'BS70',
          name: 'BS70 Set',
          isPublished: true,
          createdAt: { seconds: 1700000000, nanoseconds: 0 },
        },
        SD68: {
          setCode: 'SD68',
          name: 'SD68 Starter',
          isPublished: true,
          createdAt: { seconds: 1700000100, nanoseconds: 0 },
        },
      },
      catalogCards: {
        'bs70-001': {
          id: 'bs70-001',
          cardNumber: 'BS70-001',
          name: 'Existing Dragon',
          setCode: 'BS70',
          isPublished: true,
          createdAt: { seconds: 1700000200, nanoseconds: 0 },
        },
      },
    });

    const adminCaller = {
      uid: 'admin-owner-1',
      email: 'farhana.jn2000@gmail.com',
      emailVerified: true,
    };

    const export1 = await exportCatalogBackupFromFirestore(adminCaller, {
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      createdAt: '2026-12-11T02:00:00.000Z',
      adapter,
    });
    const export2 = await exportCatalogBackupFromFirestore(adminCaller, {
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      createdAt: '2026-12-11T02:00:00.000Z',
      adapter,
    });

    assert.equal(export1.bundle.status, 'complete');
    assert.equal(export1.verification.valid, true);
    assert.equal(export1.bundle.projectId, TEST_PROJECT_ID);
    assert.equal(export1.bundle.databaseId, TEST_DATABASE_ID);
    assert.equal(export1.bundle.manifest.counts.catalogSets, 2);
    assert.equal(export1.bundle.manifest.counts.catalogCards, 1);
    assert.equal(export1.bundle.manifest.counts.totalDocuments, 3);
    assert.equal(
      export1.bundle.manifest.payloadSha256,
      export2.bundle.manifest.payloadSha256,
      'Deterministic canonical JSON serialization must produce identical SHA-256 across exports'
    );
  });

  it('2. detects partial and failed Firestore exports and refuses trusting incomplete backups', async () => {
    const adminCaller = {
      uid: 'admin-owner-1',
      email: 'farhana.jn2000@gmail.com',
      emailVerified: true,
    };

    const partialMock = createInMemoryFirestoreAdapter({
      catalogSets: {
        BS70: { setCode: 'BS70', name: 'BS70 Set' },
      },
      failCardsReadError: 'Quota exceeded for quota metric Free daily read units per project',
    });
    const partialExport = await exportCatalogBackupFromFirestore(adminCaller, {
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      adapter: partialMock.adapter,
    });

    assert.equal(partialExport.bundle.status, 'partial');
    assert.equal(partialExport.bundle.collectionStates.catalogSets.complete, true);
    assert.equal(partialExport.bundle.collectionStates.catalogCards.complete, false);
    assert.equal(partialExport.verification.valid, false);
    assert.ok(
      partialExport.verification.errors.some((e) => e.includes('partial or failed')),
      'Verification must reject partial backups'
    );

    const failedMock = createInMemoryFirestoreAdapter({
      failSetsReadError: 'resource-exhausted',
      failCardsReadError: 'resource-exhausted',
    });
    const failedExport = await exportCatalogBackupFromFirestore(adminCaller, {
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      adapter: failedMock.adapter,
    });

    assert.equal(failedExport.bundle.status, 'failed');
    assert.equal(failedExport.verification.valid, false);
  });

  it('3, 4 & 5. selectively rolls back newly created records and restores modified pre-existing records without touching unrelated documents', async () => {
    const preExistingCard = {
      id: 'existing-card-1',
      cardNumber: 'BS70-001',
      name: 'Pre-Existing Dragon',
      jpName: '',
      color: 'Red',
      secondaryColor: '',
      colors: ['Red'],
      type: 'Spirit',
      subtypeLabel: '',
      rarity: 'C',
      setCode: 'BS70',
      setName: 'BS70 Original Name',
      formats: ['Standard', 'Eternal'],
      blockIcon: 'Standard',
      restriction: 'Unlimited',
      isRevival: false,
      isToken: false,
      cost: 3,
      payloadJson: JSON.stringify({ id: 'existing-card-1', name: 'Pre-Existing Dragon' }),
      sourceTag: 'curated',
      missingArtwork: false,
      isPublished: true,
      importedByUid: 'admin-owner-1',
      createdAt: { seconds: 1700000000, nanoseconds: 0 },
    };
    const unrelatedCard = {
      id: 'unrelated-batch-card',
      cardNumber: 'BS71-009',
      name: 'Unrelated Existing Card',
      jpName: '',
      color: 'Red',
      secondaryColor: '',
      colors: ['Red'],
      type: 'Spirit',
      subtypeLabel: '',
      rarity: 'C',
      setCode: 'BS71',
      setName: 'BS71 Set',
      formats: ['Standard', 'Eternal'],
      blockIcon: 'Standard',
      restriction: 'Unlimited',
      isRevival: false,
      isToken: false,
      cost: 3,
      payloadJson: JSON.stringify({ id: 'unrelated-batch-card', name: 'Unrelated Existing Card' }),
      sourceTag: 'curated',
      missingArtwork: false,
      isPublished: true,
      importedByUid: 'admin-owner-1',
      createdAt: { seconds: 1700000500, nanoseconds: 0 },
    };
    const preExistingSet = {
      setCode: 'BS70',
      wikiTitle: 'BS70',
      name: 'BS70 Original Name',
      jpName: '',
      category: 'Main Booster',
      productType: 'Booster Set',
      releaseDate: '2024-10-26',
      formats: ['Standard', 'Eternal'],
      blockLabel: 'Standard',
      tagline: 'BS70 tagline',
      featuredCardId: 'existing-card-1',
      colors: ['Red'],
      totalCardsInSet: 80,
      wikiUrl: 'https://battle-spirits.fandom.com/wiki/BS70',
      sources: ['wiki'],
      isNumberOnly: false,
      scanStatus: 'completed',
      discoveredCount: 80,
      existingCount: 80,
      missingCount: 0,
      lastScanAt: '2026-12-10T00:00:00.000Z',
      isPublished: true,
      updatedByUid: 'admin-owner-1',
      createdAt: { seconds: 1700000000, nanoseconds: 0 },
    };

    const { adapter, setsStore, cardsStore } = createInMemoryFirestoreAdapter({
      catalogSets: { BS70: preExistingSet },
      catalogCards: {
        'existing-card-1': preExistingCard,
        'unrelated-batch-card': unrelatedCard,
      },
    });

    const adminCaller = {
      uid: 'admin-owner-1',
      email: 'farhana.jn2000@gmail.com',
      emailVerified: true,
    };

    // Export verified pre-import backup
    const preBackup = await exportCatalogBackupFromFirestore(adminCaller, {
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      adapter,
    });
    assert.equal(preBackup.verification.valid, true);

    // Simulate an import batch that created 2 new cards & 1 new set, and modified 1 pre-existing set & card
    const createdSet26RBS02 = {
      setCode: '26RBS02',
      name: 'New 2026 Set',
      isPublished: true,
      updatedByUid: adminCaller.uid,
    };
    const updatedSetBS70 = {
      ...preExistingSet,
      name: 'BS70 Mutated During Batch',
      totalCardsInSet: 999,
    };
    const createdCard1 = {
      id: '26rbs02-001',
      cardNumber: '26RBS02-001',
      name: 'New Card 1',
      setCode: '26RBS02',
    };
    const createdCard2 = {
      id: '26rbs02-002',
      cardNumber: '26RBS02-002',
      name: 'New Card 2',
      setCode: '26RBS02',
    };
    const updatedCard1 = {
      ...preExistingCard,
      name: 'Corrupted Name After Batch',
    };

    setsStore.set('26RBS02', createdSet26RBS02);
    setsStore.set('BS70', updatedSetBS70);
    cardsStore.set('26rbs02-001', createdCard1);
    cardsStore.set('26rbs02-002', createdCard2);
    cardsStore.set('existing-card-1', updatedCard1);

    const batchManifest: CatalogImportBatchRecord = {
      batchId: 'batch-firestore-001',
      initiatedByUid: adminCaller.uid,
      createdAt: '2026-12-11T02:10:00.000Z',
      status: 'committed',
      backupId: preBackup.bundle.backupId,
      backupSha256: preBackup.bundle.manifest.payloadSha256,
      createdCardIds: ['26rbs02-001', '26rbs02-002'],
      updatedCardIds: ['existing-card-1'],
      createdSetCodes: ['26RBS02'],
      updatedSetCodes: ['BS70'],
      postImportCardHashes: {
        '26rbs02-001': await computeCatalogDocumentStateHash(createdCard1, { stripTimestamps: true }),
        '26rbs02-002': await computeCatalogDocumentStateHash(createdCard2, { stripTimestamps: true }),
        'existing-card-1': await computeCatalogDocumentStateHash(updatedCard1, { stripTimestamps: true }),
      },
      postImportSetHashes: {
        '26RBS02': await computeCatalogDocumentStateHash(createdSet26RBS02, { stripTimestamps: true }),
        BS70: await computeCatalogDocumentStateHash(updatedSetBS70, { stripTimestamps: true }),
      },
    };

    const auditSink: CatalogRollbackAuditRecord[] = [];
    const audit = await rollbackCatalogBatchInFirestore({
      adminUser: adminCaller,
      batchManifest,
      requestedCardIds: ['26rbs02-001', '26rbs02-002', 'existing-card-1'],
      requestedSetCodes: ['26RBS02', 'BS70'],
      backup: preBackup.bundle,
      confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
      confirmationBatchId: 'batch-firestore-001',
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      adapter,
      auditSink,
    });

    assert.equal(audit.status, 'completed');
    assert.deepEqual(audit.deletedCardIds.sort(), ['26rbs02-001', '26rbs02-002']);
    assert.deepEqual(audit.restoredCardIds, ['existing-card-1']);
    assert.deepEqual(audit.deletedSetCodes, ['26RBS02']);
    assert.deepEqual(audit.restoredSetCodes, ['BS70']);

    // Verify Firestore state: newly created docs removed, modified pre-existing restored, unrelated preserved!
    assert.equal(cardsStore.has('26rbs02-001'), false);
    assert.equal(cardsStore.has('26rbs02-002'), false);
    assert.equal(setsStore.has('26RBS02'), false);
    assert.equal(cardsStore.get('existing-card-1')?.name, 'Pre-Existing Dragon');
    assert.deepEqual(cardsStore.get('existing-card-1')?.createdAt, preExistingCard.createdAt);
    assert.equal(setsStore.get('BS70')?.name, 'BS70 Original Name');
    assert.equal(setsStore.get('BS70')?.totalCardsInSet, 80);
    assert.deepEqual(cardsStore.get('unrelated-batch-card'), unrelatedCard);

    // Existing document preservation check: refuse deletion if batch claims a pre-existing doc was "created"
    const unsafeBatch: CatalogImportBatchRecord = {
      ...batchManifest,
      batchId: 'batch-unsafe-provenance',
      createdCardIds: ['unrelated-batch-card'], // present in preBackup!
      updatedCardIds: [],
      createdSetCodes: [],
      updatedSetCodes: [],
    };
    await assert.rejects(
      () =>
        rollbackCatalogBatchInFirestore({
          adminUser: adminCaller,
          batchManifest: unsafeBatch,
          requestedCardIds: ['unrelated-batch-card'],
          requestedSetCodes: [],
          backup: preBackup.bundle,
          confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
          confirmationBatchId: 'batch-unsafe-provenance',
          projectId: TEST_PROJECT_ID,
          databaseId: TEST_DATABASE_ID,
          adapter,
        }),
      /existed in pre-batch backup; refusing deletion/i
    );
    assert.equal(cardsStore.has('unrelated-batch-card'), true);

    // Idempotent repeat Firestore rollback succeeds with zero writes
    const auditRepeat = await rollbackCatalogBatchInFirestore({
      adminUser: adminCaller,
      batchManifest,
      requestedCardIds: ['26rbs02-001', '26rbs02-002', 'existing-card-1'],
      requestedSetCodes: ['26RBS02', 'BS70'],
      backup: preBackup.bundle,
      confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
      confirmationBatchId: 'batch-firestore-001',
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      adapter,
      auditSink,
    });
    assert.equal(auditRepeat.status, 'already_rolled_back');
    assert.equal(auditRepeat.deletedCardIds.length, 0);
    assert.equal(auditRepeat.restoredCardIds.length, 0);
    assert.deepEqual(
      auditRepeat.skippedAlreadyRolledBackCardIds.slice().sort(),
      ['26rbs02-001', '26rbs02-002', 'existing-card-1']
    );
    assert.deepEqual(
      auditRepeat.skippedAlreadyRolledBackSetCodes.slice().sort(),
      ['26RBS02', 'BS70']
    );

    // Non-admin Firestore backup & rollback callers are rejected
    await assert.rejects(
      () =>
        exportCatalogBackupFromFirestore(
          { uid: 'regular-1', email: 'player@example.com', emailVerified: true },
          { projectId: TEST_PROJECT_ID, databaseId: TEST_DATABASE_ID, adapter }
        ),
      /Unauthorized/i
    );
    await assert.rejects(
      () =>
        rollbackCatalogBatchInFirestore({
          adminUser: { uid: 'regular-1', email: 'player@example.com', emailVerified: true },
          batchManifest,
          requestedCardIds: ['26rbs02-001'],
          requestedSetCodes: [],
          backup: preBackup.bundle,
          confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
          confirmationBatchId: 'batch-firestore-001',
          projectId: TEST_PROJECT_ID,
          databaseId: TEST_DATABASE_ID,
          adapter,
        }),
      /Unauthorized/i
    );
  });

  it('6. rejects foreign IDs, wildcards, empty lists, and unconfirmed rollback requests without mutations', async () => {
    const backup = await buildCatalogBackupBundle({
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      source: 'firestore',
      catalogSets: [],
      catalogCards: [
        {
          id: 'pre-existing-card',
          documentPath: 'catalogCards/pre-existing-card',
          data: { id: 'pre-existing-card', name: 'Old Card' },
        },
      ],
      catalogSetsState: { complete: true, expectedCount: 0 },
      catalogCardsState: { complete: true, expectedCount: 1 },
    });

    const batch: CatalogImportBatchRecord = {
      batchId: 'batch-001',
      initiatedByUid: 'admin-owner-1',
      createdAt: '2026-12-11T02:00:00.000Z',
      status: 'committed',
      backupId: backup.backupId,
      backupSha256: backup.manifest.payloadSha256,
      createdCardIds: ['new-card-a', 'new-card-b'],
      updatedCardIds: [],
      createdSetCodes: ['26RBS02'],
      updatedSetCodes: [],
    };

    const baseRequest = {
      batchId: 'batch-001',
      requestedCardIds: ['new-card-a'],
      requestedSetCodes: [],
      confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
      confirmationBatchId: 'batch-001',
      callerUid: 'admin-owner-1',
      callerEmailVerified: true,
    };

    // Foreign card ID outside batch
    const foreignCardPlan = await planSelectiveCatalogRollback({
      request: { ...baseRequest, requestedCardIds: ['new-card-a', 'pre-existing-card'] },
      batch,
      backup,
      expectedProjectId: TEST_PROJECT_ID,
      expectedDatabaseId: TEST_DATABASE_ID,
      expectedSource: 'firestore',
    });
    assert.equal(foreignCardPlan.ok, false);
    assert.match(foreignCardPlan.reason || '', /do not belong to batch/i);

    // Foreign set code outside batch
    const foreignSetPlan = await planSelectiveCatalogRollback({
      request: { ...baseRequest, requestedCardIds: [], requestedSetCodes: ['BS01'] },
      batch,
      backup,
      expectedProjectId: TEST_PROJECT_ID,
      expectedDatabaseId: TEST_DATABASE_ID,
      expectedSource: 'firestore',
    });
    assert.equal(foreignSetPlan.ok, false);
    assert.match(foreignSetPlan.reason || '', /do not belong to batch/i);

    // Wildcards * / ALL
    for (const badId of ['*', 'ALL', 'all', '../escape']) {
      const wildcardPlan = await planSelectiveCatalogRollback({
        request: { ...baseRequest, requestedCardIds: [badId] },
        batch,
        backup,
        expectedProjectId: TEST_PROJECT_ID,
        expectedDatabaseId: TEST_DATABASE_ID,
        expectedSource: 'firestore',
      });
      assert.equal(wildcardPlan.ok, false);
      assert.match(wildcardPlan.reason || '', /invalid or wildcard/i);
    }

    // Empty lists (collection-wide deletion prohibited)
    const emptyPlan = await planSelectiveCatalogRollback({
      request: { ...baseRequest, requestedCardIds: [], requestedSetCodes: [] },
      batch,
      backup,
      expectedProjectId: TEST_PROJECT_ID,
      expectedDatabaseId: TEST_DATABASE_ID,
      expectedSource: 'firestore',
    });
    assert.equal(emptyPlan.ok, false);
    assert.match(emptyPlan.reason || '', /collection-wide deletion is prohibited/i);

    // Missing or wrong confirmation phrase / batch ID
    const wrongConfirm = await planSelectiveCatalogRollback({
      request: { ...baseRequest, confirmation: 'DELETE_ALL' },
      batch,
      backup,
      expectedProjectId: TEST_PROJECT_ID,
      expectedDatabaseId: TEST_DATABASE_ID,
      expectedSource: 'firestore',
    });
    assert.equal(wrongConfirm.ok, false);
    assert.match(wrongConfirm.reason || '', /explicit confirmation/i);

    const wrongBatchConfirm = await planSelectiveCatalogRollback({
      request: { ...baseRequest, confirmationBatchId: 'batch-other' },
      batch,
      backup,
      expectedProjectId: TEST_PROJECT_ID,
      expectedDatabaseId: TEST_DATABASE_ID,
      expectedSource: 'firestore',
    });
    assert.equal(wrongBatchConfirm.ok, false);
    assert.match(wrongBatchConfirm.reason || '', /confirmationBatchId must match/i);
  });

  it('7. rejects tampered, partial, wrong-database, or missing backups', async () => {
    const validBackup = await buildCatalogBackupBundle({
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      source: 'firestore',
      catalogSets: [
        {
          id: 'BS70',
          documentPath: 'catalogSets/BS70',
          data: { setCode: 'BS70', name: 'Original Set' },
        },
      ],
      catalogCards: [],
      catalogSetsState: { complete: true, expectedCount: 1 },
      catalogCardsState: { complete: true, expectedCount: 0 },
    });

    const batch: CatalogImportBatchRecord = {
      batchId: 'batch-001',
      initiatedByUid: 'admin-owner-1',
      createdAt: '2026-12-11T02:00:00.000Z',
      status: 'committed',
      backupId: validBackup.backupId,
      backupSha256: validBackup.manifest.payloadSha256,
      createdCardIds: ['new-card-1'],
      updatedCardIds: [],
      createdSetCodes: [],
      updatedSetCodes: [],
    };

    const req = {
      batchId: 'batch-001',
      requestedCardIds: ['new-card-1'],
      requestedSetCodes: [],
      confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
      confirmationBatchId: 'batch-001',
      callerUid: 'admin-owner-1',
      callerEmailVerified: true,
    };

    // Tamper backup doc data without updating checksum
    const tampered: CatalogBackupBundle = structuredClone(validBackup);
    tampered.collections.catalogSets[0].data.name = 'Tampered Name';
    const tamperedCheck = await verifyCatalogBackupBundle(tampered, {
      expectedProjectId: TEST_PROJECT_ID,
      expectedDatabaseId: TEST_DATABASE_ID,
      expectedSource: 'firestore',
    });
    assert.equal(tamperedCheck.valid, false);
    assert.ok(tamperedCheck.errors.some((e) => e.includes('payloadSha256')));

    const tamperedPlan = await planSelectiveCatalogRollback({
      request: req,
      batch,
      backup: tampered,
      expectedProjectId: TEST_PROJECT_ID,
      expectedDatabaseId: TEST_DATABASE_ID,
      expectedSource: 'firestore',
    });
    assert.equal(tamperedPlan.ok, false);
    assert.match(tamperedPlan.reason || '', /backup verification failed/i);

    // Wrong databaseId
    const wrongDbCheck = await verifyCatalogBackupBundle(validBackup, {
      expectedProjectId: TEST_PROJECT_ID,
      expectedDatabaseId: '(default)',
      expectedSource: 'firestore',
    });
    assert.equal(wrongDbCheck.valid, false);

    // Missing backup
    const missingPlan = await planSelectiveCatalogRollback({
      request: req,
      batch,
      backup: null,
      expectedProjectId: TEST_PROJECT_ID,
      expectedDatabaseId: TEST_DATABASE_ID,
      expectedSource: 'firestore',
    });
    assert.equal(missingPlan.ok, false);

    // Re-signed valid backup whose SHA differs from batch.backupSha256
    const differentBackup = await buildCatalogBackupBundle({
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      source: 'firestore',
      catalogSets: [],
      catalogCards: [],
      catalogSetsState: { complete: true, expectedCount: 0 },
      catalogCardsState: { complete: true, expectedCount: 0 },
    });
    const shaMismatchPlan = await planSelectiveCatalogRollback({
      request: req,
      batch,
      backup: differentBackup,
      expectedProjectId: TEST_PROJECT_ID,
      expectedDatabaseId: TEST_DATABASE_ID,
      expectedSource: 'firestore',
    });
    assert.equal(shaMismatchPlan.ok, false);
    assert.match(shaMismatchPlan.reason || '', /checksum does not match/i);
  });

  it('8 & 9. enforces Admin auth, batch ownership, idempotent runtime rollback, audit trail & path traversal defense across HTTP API', async () => {
    const stateFilePath = createTempStateFile('bsdatabase-runtime-rollback-');
    const deps: CatalogDependencies = {
      stateFilePath,
      existingCardsProvider: () => [],
    };

    // Seed an existing pre-batch imported card and a discovered missing set + 2 missing cards
    const state = loadCatalogScanState(stateFilePath);
    const existingCard = makeCard({
      id: 'pre-existing-runtime-card',
      cardNumber: 'BS70-010',
      name: 'Pre-Existing Runtime Card',
      setCode: 'BS70',
      setName: 'BS70',
    });
    const newCard1 = makeCard({
      id: '26rbs02-001',
      cardNumber: '26RBS02-001',
      name: 'Verified Standard Card 1',
      setCode: '26RBS02',
    });
    const newCard2 = makeCard({
      id: '26rbs02-002',
      cardNumber: '26RBS02-002',
      name: 'Verified Standard Card 2',
      setCode: '26RBS02',
    });

    state.sets['BS70'] = makeSetRecord('BS70', { inBsDatabase: true, existingCount: 1 });
    state.sets['26RBS02'] = makeSetRecord('26RBS02', {
      inBsDatabase: false,
      discoveredCount: 2,
      missingCount: 2,
    });
    state.importedCards[existingCard.id] = existingCard;
    const entry1 = makeDiscoveredEntry(newCard1, {
      discoveryKey: '26RBS02::26RBS02-001::orig',
    });
    const entry2 = makeDiscoveredEntry(newCard2, {
      discoveryKey: '26RBS02::26RBS02-002::orig',
    });
    state.discoveredCards[entry1.discoveryKey] = entry1;
    state.discoveredCards[entry2.discoveryKey] = entry2;
    saveCatalogScanState(state, stateFilePath, { createSnapshot: true });

    // Setup Express app with cryptographic RS256 test admin middleware
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const getPublicCerts = async () => ({ 'test-key-1': publicKey });
    const nowSec = Math.floor(Date.now() / 1000);

    const adminMiddleware = createRequireAdminMiddleware({
      projectId: TEST_PROJECT_ID,
      verifyToken: (token) => verifyFirebaseIdToken(token, { projectId: TEST_PROJECT_ID, getPublicCerts }),
      checkFirestoreAdminRecord: async () => false,
    });

    const app = await createServerApp({
      includeStaticOrVite: false,
      adminMiddleware,
      catalogStateFilePath: stateFilePath,
    });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;

      const adminOwnerJwt = signTestJwt(
        {
          aud: TEST_PROJECT_ID,
          iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
          sub: 'admin-owner-1',
          email: 'farhana.jn2000@gmail.com',
          email_verified: true,
          auth_time: nowSec - 60,
          iat: nowSec - 30,
          exp: nowSec + 3600,
          firebase: { sign_in_provider: 'google.com' },
        },
        privateKey
      );
      const secondAdminJwt = signTestJwt(
        {
          aud: TEST_PROJECT_ID,
          iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
          sub: 'admin-claim-2',
          email: 'ops2@bsdatabase.app',
          email_verified: true,
          admin: true,
          auth_time: nowSec - 60,
          iat: nowSec - 30,
          exp: nowSec + 3600,
          firebase: { sign_in_provider: 'google.com' },
        },
        privateKey
      );
      const regularJwt = signTestJwt(
        {
          aud: TEST_PROJECT_ID,
          iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
          sub: 'regular-player-1',
          email: 'player@example.com',
          email_verified: true,
          auth_time: nowSec - 60,
          iat: nowSec - 30,
          exp: nowSec + 3600,
          firebase: { sign_in_provider: 'google.com' },
        },
        privateKey
      );
      const unverifiedAdminJwt = signTestJwt(
        {
          aud: TEST_PROJECT_ID,
          iss: `https://securetoken.google.com/${TEST_PROJECT_ID}`,
          sub: 'admin-owner-1',
          email: 'farhana.jn2000@gmail.com',
          email_verified: false,
          auth_time: nowSec - 60,
          iat: nowSec - 30,
          exp: nowSec + 3600,
          firebase: { sign_in_provider: 'google.com' },
        },
        privateKey
      );

      // Auth check 1: Logged-out requests fail with 401
      const unauthBackupRes = await fetch(`${baseUrl}/api/admin/catalog/backup`, { method: 'POST' });
      assert.equal(unauthBackupRes.status, 401);
      const unauthRollbackRes = await fetch(`${baseUrl}/api/admin/catalog/rollback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(unauthRollbackRes.status, 401);

      // Auth check 2: Regular user fails with 403 even with spoofed body fields
      const regularBackupRes = await fetch(`${baseUrl}/api/admin/catalog/backup`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${regularJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ isAdmin: true, uid: 'admin-owner-1' }),
      });
      assert.equal(regularBackupRes.status, 403);

      // Auth check 3: Unverified admin email fails with 403
      const unverifiedBackupRes = await fetch(`${baseUrl}/api/admin/catalog/backup`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${unverifiedAdminJwt}` },
      });
      assert.equal(unverifiedBackupRes.status, 403);

      // Step A: Authorized Admin creates verified pre-import backup
      const backupRes = await fetch(`${baseUrl}/api/admin/catalog/backup`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminOwnerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      assert.equal(backupRes.status, 200);
      const backupJson = (await backupRes.json()) as {
        ok: boolean;
        backupId: string;
        verification: { valid: boolean };
        backup: CatalogBackupBundle;
      };
      assert.equal(backupJson.ok, true);
      assert.equal(backupJson.verification.valid, true);
      assert.equal(backupJson.backup.manifest.counts.catalogCards, 1);
      assert.equal(backupJson.backup.manifest.counts.catalogSets, 2);

      // Step B: Authorized Admin executes batch import bound to pre-import backup
      const importRes = await fetch(`${baseUrl}/api/admin/catalog/import`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminOwnerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          setCodes: ['26RBS02'],
          backupId: backupJson.backupId,
          backupSha256: backupJson.backup.manifest.payloadSha256,
        }),
      });
      assert.equal(importRes.status, 200);
      const importJson = (await importRes.json()) as {
        addedCardsCount: number;
        batchManifest: CatalogImportBatchRecord;
      };
      assert.equal(importJson.addedCardsCount, 2);
      assert.equal(importJson.batchManifest.initiatedByUid, 'admin-owner-1');
      assert.deepEqual(
        importJson.batchManifest.createdCardIds.slice().sort(),
        ['26rbs02-001', '26rbs02-002']
      );
      assert.equal(importJson.batchManifest.updatedSetCodes.includes('26RBS02'), true);

      const stateAfterImport = loadCatalogScanState(stateFilePath);
      assert.equal(Object.keys(stateAfterImport.importedCards).length, 3);
      assert.equal(stateAfterImport.sets['26RBS02']?.inBsDatabase, true);

      // Step C: Batch ownership check — second admin CANNOT roll back admin-owner-1's batch
      const wrongOwnerRes = await fetch(`${baseUrl}/api/admin/catalog/rollback`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${secondAdminJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          batchId: importJson.batchManifest.batchId,
          cardIds: ['26rbs02-001', '26rbs02-002'],
          setCodes: ['26RBS02'],
          confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
          confirmationBatchId: importJson.batchManifest.batchId,
          backupId: backupJson.backupId,
          callerUid: 'admin-owner-1', // spoof attempt ignored
        }),
      });
      assert.equal(wrongOwnerRes.status, 403);

      // Step D: Path traversal backupId rejected cleanly
      const traversalRes = await fetch(`${baseUrl}/api/admin/catalog/rollback`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminOwnerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          batchId: importJson.batchManifest.batchId,
          cardIds: ['26rbs02-001'],
          setCodes: [],
          confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
          confirmationBatchId: importJson.batchManifest.batchId,
          backupId: '../../etc/passwd',
        }),
      });
      assert.equal(traversalRes.status, 400);

      // Step E: Authorized Admin executes selective rollback for the batch
      const rollbackRes1 = await fetch(`${baseUrl}/api/admin/catalog/rollback`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminOwnerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          batchId: importJson.batchManifest.batchId,
          cardIds: ['26rbs02-001', '26rbs02-002'],
          setCodes: ['26RBS02'],
          confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
          confirmationBatchId: importJson.batchManifest.batchId,
          backupId: backupJson.backupId,
        }),
      });
      assert.equal(rollbackRes1.status, 200);
      const rollbackJson1 = (await rollbackRes1.json()) as {
        ok: boolean;
        audit: CatalogRollbackAuditRecord;
      };
      assert.equal(rollbackJson1.ok, true);
      assert.equal(rollbackJson1.audit.status, 'completed');
      assert.deepEqual(
        rollbackJson1.audit.deletedCardIds.slice().sort(),
        ['26rbs02-001', '26rbs02-002']
      );
      assert.deepEqual(rollbackJson1.audit.restoredSetCodes, ['26RBS02']);

      // Reload state from disk and verify pre-existing record preserved, batch additions reverted
      resetCachedStateForTests(stateFilePath);
      const stateAfterRollback = loadCatalogScanState(stateFilePath);
      assert.equal(Boolean(stateAfterRollback.importedCards['pre-existing-runtime-card']), true);
      assert.equal(Boolean(stateAfterRollback.importedCards['26rbs02-001']), false);
      assert.equal(Boolean(stateAfterRollback.importedCards['26rbs02-002']), false);
      assert.equal(stateAfterRollback.sets['26RBS02']?.inBsDatabase, false);
      assert.equal(stateAfterRollback.sets['BS70']?.inBsDatabase, true);
      assert.equal(
        stateAfterRollback.discoveredCards['26RBS02::26RBS02-001::orig']?.imported,
        false
      );
      assert.equal(
        stateAfterRollback.discoveredCards['26RBS02::26RBS02-001::orig']?.classification,
        'missing'
      );

      // Step F: Idempotent repeat rollback succeeds without error and performs 0 deletions/restores
      const rollbackRes2 = await fetch(`${baseUrl}/api/admin/catalog/rollback`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminOwnerJwt}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          batchId: importJson.batchManifest.batchId,
          cardIds: ['26rbs02-001', '26rbs02-002'],
          setCodes: ['26RBS02'],
          confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
          confirmationBatchId: importJson.batchManifest.batchId,
          backupId: backupJson.backupId,
        }),
      });
      assert.equal(rollbackRes2.status, 200);
      const rollbackJson2 = (await rollbackRes2.json()) as {
        ok: boolean;
        audit: CatalogRollbackAuditRecord;
      };
      assert.equal(rollbackJson2.ok, true);
      assert.equal(rollbackJson2.audit.status, 'already_rolled_back');
      assert.equal(rollbackJson2.audit.deletedCardIds.length, 0);
      assert.equal(rollbackJson2.audit.restoredSetCodes.length, 0);
      assert.deepEqual(
        rollbackJson2.audit.skippedAlreadyRolledBackCardIds.slice().sort(),
        ['26rbs02-001', '26rbs02-002']
      );
      assert.deepEqual(rollbackJson2.audit.skippedAlreadyRolledBackSetCodes, ['26RBS02']);

      // Verify immutable rollback audit trail recorded all attempts (rejected + completed + already_rolled_back)
      const layout = resolveStorageLayout(stateFilePath);
      const auditEntries = Array.from(
        iterateJsonlFile<CatalogRollbackAuditRecord>(layout.rollbackAuditFile)
      );
      assert.ok(auditEntries.length >= 4);
      assert.equal(auditEntries.some((a) => a.status === 'rejected'), true);
      assert.equal(auditEntries.some((a) => a.status === 'completed'), true);
      assert.equal(auditEntries.some((a) => a.status === 'already_rolled_back'), true);

      const batchRecord = loadRecordedImportBatch(importJson.batchManifest.batchId, stateFilePath);
      assert.equal(batchRecord?.status, 'rolled_back');

      // Direct unit check on executeCatalogImport + service SelectiveRollbackError
      const directPreBackup = await createRuntimeCatalogBackup({
        stateFilePath,
        initiatedByUid: 'admin-owner-1',
        saveToDisk: true,
      });
      const directRes = executeCatalogImport(
        {
          setCodes: ['26RBS02'],
          initiatedByUid: 'admin-owner-1',
          backupId: directPreBackup.bundle.backupId,
          backupSha256: directPreBackup.bundle.manifest.payloadSha256,
          requireVerifiedBackup: true,
          verifiedBackupBundle: directPreBackup.bundle,
        },
        deps
      );
      assert.equal(directRes.addedCardsCount, 2);
      const directBackup = await createRuntimeCatalogBackup({
        stateFilePath,
        initiatedByUid: 'admin-owner-1',
      });
      assert.equal(directBackup.verification.valid, true);
      await assert.rejects(
        () =>
          executeRuntimeCatalogRollback({
            caller: { uid: 'admin-owner-1', emailVerified: false },
            batchId: directRes.batchManifest!.batchId,
            requestedCardIds: ['26rbs02-001'],
            requestedSetCodes: [],
            confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
            confirmationBatchId: directRes.batchManifest!.batchId,
            backup: directBackup.bundle,
            stateFilePath,
          }),
        (err: unknown) => err instanceof SelectiveRollbackError && err.statusCode === 403
      );
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
