import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { User } from 'firebase/auth';
import { terminate } from 'firebase/firestore';
import { db } from '../src/firebase.ts';
import { setFirestoreCatalogSyncFrozenForTests } from '../src/utils/catalogSyncFreeze.ts';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card.ts';
import { AdminCatalogSection } from '../src/components/AdminCatalogSection.tsx';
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
  createEmptyAdminCatalogProvenanceState,
  extractVerifiedBackupProvenance,
  getSelectiveRollbackReadinessStatus,
  retainBatchManifestRecord,
  retainRollbackAuditRecord,
} from '../src/utils/catalogBackupProvenance.ts';
import {
  loadPersistedCatalogBackupState,
  parseAndVerifyBackupBundleJson,
  saveBackupBundleToStore,
  saveBatchManifestToStore,
  saveRollbackAuditToStore,
  serializeBackupBundleJson,
} from '../src/utils/catalogBackupStore.ts';
import {
  exportTargetedCatalogBackupFromFirestore,
  publishCatalogAdditionsToFirestore,
  rollbackCatalogBatchInFirestore,
  type FirestoreBackupRollbackAdapter,
  type FirestoreRollbackTransactionContext,
  type FirestoreRollbackWriteOp,
  type PublishCatalogFirestoreAdapter,
} from '../src/utils/catalogCloudSync.ts';
import {
  loadCatalogScanState,
  resetCachedStateForTests,
  saveCatalogScanState,
  validateCatalogImport,
  type CatalogScanState,
} from '../server/catalogSyncService.ts';
import { clearCloudQuotaCooldown } from '../src/utils/firestoreQuota.ts';

if (typeof (globalThis as Record<string, unknown>).window === 'undefined') {
  (globalThis as Record<string, unknown>).window = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

const TEST_PROJECT_ID = 'totemic-day-3xq1s';
const TEST_DATABASE_ID = 'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0';

const ADMIN_USER = {
  uid: 'admin-uid-1',
  email: 'admin@bsdatabase.test',
  emailVerified: true,
  claims: { admin: true },
};

function makeCard(overrides: Partial<BattleSpiritsCard> & { id: string; setCode: string }): BattleSpiritsCard {
  return {
    id: overrides.id,
    cardNumber: overrides.cardNumber || overrides.id.toUpperCase(),
    name: overrides.name || `Card ${overrides.id}`,
    jpName: overrides.jpName || 'テストカード',
    setCode: overrides.setCode,
    setName: overrides.setName || `Set ${overrides.setCode}`,
    color: overrides.color || 'Red',
    colors: overrides.colors || ['Red'],
    type: overrides.type || 'Spirit',
    rarity: overrides.rarity || 'R',
    formats: overrides.formats || ['Standard'],
    blockIcon: overrides.blockIcon || '26R',
    cost: overrides.cost ?? 4,
    reduction: overrides.reduction || { Red: 2 },
    families: overrides.families || ['Astral Dragon'],
    symbols: overrides.symbols || { Red: 1 },
    effects: overrides.effects || [{ timing: 'Lv1·Lv2', text: 'Test effect.' }],
    effectLanguage: overrides.effectLanguage || 'en',
    effectSource: overrides.effectSource || 'community-wiki',
    unavailableFields: overrides.unavailableFields || ['officialEnglishEffect', 'officialEnglishName'],
    keywords: overrides.keywords || [],
    flavorText: overrides.flavorText || '',
    illustrator: overrides.illustrator || 'Test Illustrator',
    artworkImage: overrides.artworkImage || '',
    artVariant: overrides.artVariant || 'dragon',
    wikiUrl: overrides.wikiUrl || 'https://battle-spirits.fandom.com/wiki/Test',
    rulings: overrides.rulings || [],
    artworkVerified: overrides.artworkVerified ?? false,
    artworkStatus: overrides.artworkStatus || 'missing',
    effectStatus: overrides.effectStatus || 'verified',
    isWikiLoaded: true,
    recordSaved: true,
  };
}

function makeSet(setCode: string): ProductSet {
  return {
    setCode,
    name: `Set ${setCode}`,
    jpName: `セット ${setCode}`,
    category: 'Starter Deck',
    productType: 'Starter Deck',
    releaseDate: '2026-06-01',
    formats: ['Standard'],
    colors: ['Red'],
    blockLabel: '26R',
    tagline: '',
    featuredCardId: `${setCode.toLowerCase()}-001`,
    totalCardsInSet: 40,
    wikiUrl: `https://battle-spirits.fandom.com/wiki/${setCode}`,
  };
}

/**
 * Lightweight in-memory IDBFactory shim for testing real catalogBackupStore transactions
 * across simulated reloads without relying on global browser DOM or localStorage.
 */
function createInMemoryIndexedDB(): IDBFactory {
  const databases = new Map<string, Map<string, Map<string, unknown>>>();

  const makeRequest = <T,>(run: (req: Record<string, unknown>) => T) => {
    const req: Record<string, unknown> = {
      result: undefined,
      error: null,
      onsuccess: null,
      onerror: null,
      onupgradeneeded: null,
      onblocked: null,
    };
    queueMicrotask(() => {
      try {
        req.result = run(req);
        if (typeof req.onsuccess === 'function') {
          (req.onsuccess as (ev: unknown) => void)({ target: req });
        }
      } catch (err) {
        req.error = err;
        if (typeof req.onerror === 'function') {
          (req.onerror as (ev: unknown) => void)({ target: req });
        }
      }
    });
    return req;
  };

  return {
    open(name: string) {
      let stores = databases.get(name);
      const needsUpgrade = !stores;
      if (!stores) {
        stores = new Map<string, Map<string, unknown>>();
        databases.set(name, stores);
      }

      const dbObj: Record<string, unknown> = {
        objectStoreNames: {
          contains: (storeName: string) => stores!.has(storeName),
        },
        createObjectStore: (storeName: string, opts?: { keyPath?: string }) => {
          const map = new Map<string, unknown>();
          (map as unknown as { __keyPath?: string }).__keyPath = opts?.keyPath || 'id';
          stores!.set(storeName, map);
          return {};
        },
        close: () => {},
        transaction: (storeName: string) => {
          const storeMap = stores!.get(storeName);
          if (!storeMap) throw new Error(`Missing object store ${storeName}`);
          const keyPath = (storeMap as unknown as { __keyPath?: string }).__keyPath || 'id';
          const tx: Record<string, unknown> = {
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore: () => ({
              put: (val: Record<string, unknown>) => {
                const key = String(val[keyPath]);
                storeMap.set(key, structuredClone(val));
                queueMicrotask(() => {
                  if (typeof tx.oncomplete === 'function') {
                    (tx.oncomplete as (ev: unknown) => void)({ target: tx });
                  }
                });
                return makeRequest(() => key);
              },
              getAll: () => makeRequest(() => Array.from(storeMap.values()).map((v) => structuredClone(v))),
              get: (key: string) => makeRequest(() => {
                const v = storeMap.get(String(key));
                return v === undefined ? undefined : structuredClone(v);
              }),
              delete: (key: string) => {
                storeMap.delete(String(key));
                queueMicrotask(() => {
                  if (typeof tx.oncomplete === 'function') {
                    (tx.oncomplete as (ev: unknown) => void)({ target: tx });
                  }
                });
                return makeRequest(() => undefined);
              },
            }),
          };
          return tx;
        },
      };

      return makeRequest((req) => {
        req.result = dbObj;
        if (needsUpgrade && typeof req.onupgradeneeded === 'function') {
          (req.onupgradeneeded as (ev: unknown) => void)({ target: req });
        }
        return dbObj;
      }) as unknown as IDBOpenDBRequest;
    },
  } as unknown as IDBFactory;
}

describe('Phase A — Targeted Firestore Backup, Durable Store & Selective Rollback', () => {
  before(() => {
    setFirestoreCatalogSyncFrozenForTests(false);
  });

  beforeEach(() => {
    clearCloudQuotaCooldown();
  });

  after(async () => {
    setFirestoreCatalogSyncFrozenForTests(null);
    clearCloudQuotaCooldown();
    await terminate(db);
  });

  it('uses chunked fetchByIds (<= 30 IDs), never calls readCollection, and bounds reads on 521 cards + 13 sets', async () => {
    const targetSets = Array.from({ length: 13 }, (_, i) => `26RSD${String(i + 1).padStart(2, '0')}`);
    const targetCards: string[] = [];
    for (let i = 0; i < 521; i++) {
      targetCards.push(`${targetSets[i % 13].toLowerCase()}-${String(i + 1).padStart(3, '0')}`);
    }

    const preexistingSets = new Map<string, Record<string, unknown>>([
      ['26RSD01', { setCode: '26RSD01', name: 'Preexisting Set 01', isPublished: true }],
    ]);
    const preexistingCards = new Map<string, Record<string, unknown>>([
      ['26rsd01-001', { id: '26rsd01-001', setCode: '26RSD01', name: 'Preexisting Card 1', isPublished: true }],
      ['26rsd02-002', { id: '26rsd02-002', setCode: '26RSD02', name: 'Preexisting Card 2', isPublished: true }],
      ['unrelated-bs01-001', { id: 'unrelated-bs01-001', setCode: 'BS01', name: 'Unrelated Existing', isPublished: true }],
    ]);

    const chunkSizes: number[] = [];
    let readCollectionCalls = 0;

    const adapter: FirestoreBackupRollbackAdapter = {
      readCollection: async () => {
        readCollectionCalls += 1;
        throw new Error('readCollection must NEVER be called for targeted backups');
      },
      fetchByIds: async (collectionName, ids) => {
        assert.ok(ids.length > 0 && ids.length <= 30, `chunk exceeded 30 IDs: ${ids.length}`);
        chunkSizes.push(ids.length);
        const source = collectionName === 'catalogSets' ? preexistingSets : preexistingCards;
        const found = new Map<string, Record<string, unknown>>();
        for (const id of ids) {
          const doc = source.get(id);
          if (doc) found.set(id, structuredClone(doc));
        }
        return { found, readOperations: Math.max(1, found.size) };
      },
      getDocument: async () => null,
      commitOperations: async () => {},
    };

    const res = await exportTargetedCatalogBackupFromFirestore(
      ADMIN_USER,
      {
        targetSetCodes: targetSets,
        cardIds: targetCards,
      },
      { adapter }
    );

    assert.equal(readCollectionCalls, 0);
    // 13 sets (1 chunk <= 30) + 521 cards (ceil(521/30) = 18 chunks <= 30) = 19 chunk queries
    assert.equal(chunkSizes.length, 19);
    assert.ok(chunkSizes.every((len) => len <= 30));
    assert.equal(res.bundle.backupMode, 'targeted');
    assert.equal(res.verification.valid, true);
    assert.equal(res.bundle.manifest.counts.catalogSets, 1);
    assert.equal(res.bundle.manifest.counts.catalogCards, 2);
    assert.ok(!res.bundle.collections.catalogCards.some((c) => c.id === 'unrelated-bs01-001'));
    assert.equal(res.bundle.scope?.targetSetCodes.length, 13);
    assert.equal(res.bundle.scope?.inspectedSetIds.length, 13);
    assert.equal(res.bundle.scope?.inspectedCardIds.length, 521);
    // Bounded readOperations: 1 set chunk + 18 card chunks (all found 1 set + 2 cards = 19 ops)
    assert.ok(res.readOperations <= 31, `expected minimal reads, got ${res.readOperations}`);
  });

  it('fails closed when targeted backup chunk query fails mid-way and when fetchByIds is absent', async () => {
    await assert.rejects(
      exportTargetedCatalogBackupFromFirestore(
        ADMIN_USER,
        { targetSetCodes: ['BS75'], cardIds: ['bs75-001'] },
        {
          adapter: {
            getDocument: async () => null,
            commitOperations: async () => {},
          },
        }
      ),
      /adapter\.fetchByIds is required/
    );

    let chunkIndex = 0;
    const adapter: FirestoreBackupRollbackAdapter = {
      fetchByIds: async (collectionName, ids) => {
        chunkIndex += 1;
        if (collectionName === 'catalogCards' && chunkIndex > 2) {
          throw new Error('Quota exceeded');
        }
        return { found: new Map(), readOperations: 1 };
      },
      getDocument: async () => null,
      commitOperations: async () => {},
    };

    const cardIds = Array.from({ length: 45 }, (_, i) => `bs75-${String(i + 1).padStart(3, '0')}`);
    const out = await exportTargetedCatalogBackupFromFirestore(
      ADMIN_USER,
      { targetSetCodes: ['BS75'], cardIds },
      { adapter }
    );
    assert.notEqual(out.bundle.status, 'complete');
    assert.equal(out.verification.valid, false);
    assert.equal(out.sessionCache.checkedCardIds.size, 0);
  });

  it('detects scope tampering and targeted-to-full strip-downgrade attacks via SHA-256 verification', async () => {
    const adapter: FirestoreBackupRollbackAdapter = {
      fetchByIds: async () => ({ found: new Map(), readOperations: 1 }),
      getDocument: async () => null,
      commitOperations: async () => {},
    };

    const { bundle, verification } = await exportTargetedCatalogBackupFromFirestore(
      ADMIN_USER,
      { targetSetCodes: ['BS75'], cardIds: ['bs75-001', 'bs75-002'] },
      { adapter }
    );
    assert.equal(verification.valid, true);

    // Attack 1: inject extra cardId into scope after signing
    const tamperedScope = structuredClone(bundle);
    tamperedScope.scope!.inspectedCardIds.push('bs75-999');
    const res1 = await verifyCatalogBackupBundle(tamperedScope, {
      expectedProjectId: TEST_PROJECT_ID,
      expectedDatabaseId: TEST_DATABASE_ID,
      expectedSource: 'firestore',
    });
    assert.equal(res1.valid, false);

    // Attack 2: strip backupMode + scope to downgrade targeted -> full
    const downgraded = structuredClone(bundle) as unknown as Record<string, unknown>;
    delete downgraded.backupMode;
    delete downgraded.scope;
    const res2 = await verifyCatalogBackupBundle(downgraded as unknown as CatalogBackupBundle, {
      expectedProjectId: TEST_PROJECT_ID,
      expectedDatabaseId: TEST_DATABASE_ID,
      expectedSource: 'firestore',
    });
    assert.equal(res2.valid, false);
  });

  it('reuses sessionCache from targeted backup so publishCatalogAdditionsToFirestore executes 0 pre-check reads', async () => {
    const card1 = makeCard({ id: 'bs75-001', setCode: 'BS75' });
    const card2 = makeCard({ id: 'bs75-002', setCode: 'BS75' });
    const set1 = makeSet('BS75');

    const backupAdapter: FirestoreBackupRollbackAdapter = {
      fetchByIds: async (collectionName, ids) => {
        const found = new Map<string, Record<string, unknown>>();
        if (collectionName === 'catalogCards' && ids.includes('bs75-001')) {
          found.set('bs75-001', {
            id: 'bs75-001',
            cardNumber: 'BS75-001',
            setCode: 'BS75',
            name: 'Old Name',
          });
        }
        return { found, readOperations: 1 };
      },
      getDocument: async () => null,
      commitOperations: async () => {},
    };

    const backupOut = await exportTargetedCatalogBackupFromFirestore(
      ADMIN_USER,
      { sets: [set1], cards: [card1, card2] },
      { adapter: backupAdapter }
    );
    assert.equal(backupOut.verification.valid, true);

    let publishReadOps = 0;
    let publishFetchCalls = 0;
    const committedOps: Array<{ type: string; collectionName: string; id: string }> = [];

    const publishAdapter: PublishCatalogFirestoreAdapter = {
      fetchByIds: async () => {
        publishFetchCalls += 1;
        publishReadOps += 1;
        return { found: new Map(), readOperations: 1 };
      },
      commitWriteBatch: async (ops) => {
        for (const op of ops) {
          committedOps.push({ type: op.type, collectionName: op.collectionName, id: op.id });
        }
      },
    };

    const publishRes = await publishCatalogAdditionsToFirestore(
      ADMIN_USER.uid,
      [set1],
      [card1, card2],
      {
        sessionCache: backupOut.sessionCache,
        backupId: backupOut.bundle.backupId,
        backupSha256: backupOut.bundle.manifest.payloadSha256,
        expectedBackupScope: backupOut.bundle.scope,
        adapter: publishAdapter,
      }
    );

    assert.equal(publishFetchCalls, 0);
    assert.equal(publishReadOps, 0);
    assert.equal(publishRes.readOperations, 0);
    assert.equal(publishRes.pushedSets, 1);
    assert.equal(publishRes.pushedCards, 2);
    assert.deepEqual(publishRes.batchManifest?.createdSetCodes, ['BS75']);
    assert.deepEqual(publishRes.batchManifest?.createdCardIds, ['bs75-002']);
    assert.deepEqual(publishRes.batchManifest?.updatedCardIds, ['bs75-001']);
  });

  it('supports interrupted batches with committed writes, blocks empty interrupted batches, and blocks out-of-scope IDs', async () => {
    const preexistingDoc = {
      id: 'bs75-001',
      cardNumber: 'BS75-001',
      name: 'Original Before Batch',
      jpName: '',
      color: 'Red',
      secondaryColor: '',
      colors: ['Red'],
      type: 'Spirit',
      subtypeLabel: '',
      rarity: 'C',
      setCode: 'BS75',
      setName: 'BS75 Set',
      formats: ['Standard'],
      blockIcon: '26R',
      restriction: 'Unlimited',
      isRevival: false,
      isToken: false,
      cost: 3,
      payloadJson: JSON.stringify({ id: 'bs75-001', name: 'Original Before Batch' }),
      sourceTag: 'curated',
      missingArtwork: false,
      isPublished: true,
      importedByUid: ADMIN_USER.uid,
      createdAt: { seconds: 1700000000, nanoseconds: 0 },
    };
    const postBatchSet = { setCode: 'BS75', name: 'New Set BS75', isPublished: true };
    const postBatchCard1 = { ...preexistingDoc, name: 'Modified By Interrupted Batch' };
    const postBatchCard2 = {
      id: 'bs75-002',
      cardNumber: 'BS75-002',
      name: 'Created By Batch',
      setCode: 'BS75',
      isPublished: true,
    };
    const firestoreSets = new Map<string, Record<string, unknown>>([
      ['BS75', postBatchSet],
    ]);
    const firestoreCards = new Map<string, Record<string, unknown>>([
      ['bs75-001', postBatchCard1],
      ['bs75-002', postBatchCard2],
      ['unrelated-bs01-001', { id: 'unrelated-bs01-001', setCode: 'BS01', name: 'Untouched' }],
    ]);

    const applyOps = (ops: FirestoreRollbackWriteOp[]) => {
      for (const op of ops) {
        const src = op.collectionName === 'catalogSets' ? firestoreSets : firestoreCards;
        if (op.type === 'delete') src.delete(op.id);
        else if (op.data) src.set(op.id, structuredClone(op.data));
      }
    };

    const adapter: FirestoreBackupRollbackAdapter = {
      fetchByIds: async (col, ids) => {
        const src = col === 'catalogSets' ? firestoreSets : firestoreCards;
        const found = new Map<string, Record<string, unknown>>();
        for (const id of ids) {
          const val = src.get(id);
          if (val) found.set(id, structuredClone(val));
        }
        return { found, readOperations: 1 };
      },
      getDocument: async (col, id) => {
        const src = col === 'catalogSets' ? firestoreSets : firestoreCards;
        return src.get(id) ? structuredClone(src.get(id)!) : null;
      },
      commitOperations: async (ops) => {
        applyOps(ops);
      },
      runInTransaction: async <T>(fn: (tx: FirestoreRollbackTransactionContext) => Promise<T>) => {
        const pendingOps: FirestoreRollbackWriteOp[] = [];
        const txCtx: FirestoreRollbackTransactionContext = {
          getDocument: async (col, id) => {
            const src = col === 'catalogSets' ? firestoreSets : firestoreCards;
            return src.get(id) ? structuredClone(src.get(id)!) : null;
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

    // Export backup reflecting pre-batch Firestore state (bs75-001 existed, bs75-002 & BS75 did not)
    const preBackupAdapter: FirestoreBackupRollbackAdapter = {
      fetchByIds: async (col, ids) => {
        const found = new Map<string, Record<string, unknown>>();
        if (col === 'catalogCards' && ids.includes('bs75-001')) {
          found.set('bs75-001', structuredClone(preexistingDoc));
        }
        return { found, readOperations: 1 };
      },
      getDocument: async () => null,
      commitOperations: async () => {},
    };
    const { bundle } = await exportTargetedCatalogBackupFromFirestore(
      ADMIN_USER,
      { targetSetCodes: ['BS75'], cardIds: ['bs75-001', 'bs75-002'] },
      { adapter: preBackupAdapter }
    );

    const interruptedWithWrites: CatalogImportBatchRecord = {
      batchId: 'batch-interrupted-1',
      initiatedByUid: ADMIN_USER.uid,
      status: 'interrupted',
      createdAt: '2026-12-12T00:00:00.000Z',
      backupId: bundle.backupId,
      backupSha256: bundle.manifest.payloadSha256,
      createdCardIds: ['bs75-002'],
      updatedCardIds: ['bs75-001'],
      createdSetCodes: ['BS75'],
      updatedSetCodes: [],
      postImportCardHashes: {
        'bs75-001': await computeCatalogDocumentStateHash(postBatchCard1, { stripTimestamps: true }),
        'bs75-002': await computeCatalogDocumentStateHash(postBatchCard2, { stripTimestamps: true }),
      },
      postImportSetHashes: {
        BS75: await computeCatalogDocumentStateHash(postBatchSet, { stripTimestamps: true }),
      },
    };

    const emptyInterrupted: CatalogImportBatchRecord = {
      ...interruptedWithWrites,
      batchId: 'batch-interrupted-empty',
      createdCardIds: [],
      updatedCardIds: [],
      createdSetCodes: [],
      updatedSetCodes: [],
    };

    const emptyPlan = await planSelectiveCatalogRollback({
      request: {
        batchId: emptyInterrupted.batchId,
        requestedCardIds: [],
        requestedSetCodes: [],
        confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
        confirmationBatchId: emptyInterrupted.batchId,
        callerUid: ADMIN_USER.uid,
        callerEmailVerified: true,
      },
      batch: emptyInterrupted,
      backup: bundle,
      expectedProjectId: TEST_PROJECT_ID,
      expectedDatabaseId: TEST_DATABASE_ID,
      expectedSource: 'firestore',
    });
    assert.equal(emptyPlan.ok, false);

    // Out-of-scope ID must be refused even if present on batch
    const outOfScopeBatch: CatalogImportBatchRecord = {
      ...interruptedWithWrites,
      batchId: 'batch-out-of-scope',
      createdCardIds: ['bs75-002', 'bs76-999'],
    };
    const outOfScopePlan = await planSelectiveCatalogRollback({
      request: {
        batchId: outOfScopeBatch.batchId,
        requestedCardIds: ['bs75-002', 'bs76-999'],
        requestedSetCodes: ['BS75'],
        confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
        confirmationBatchId: outOfScopeBatch.batchId,
        callerUid: ADMIN_USER.uid,
        callerEmailVerified: true,
      },
      batch: outOfScopeBatch,
      backup: bundle,
      expectedProjectId: TEST_PROJECT_ID,
      expectedDatabaseId: TEST_DATABASE_ID,
      expectedSource: 'firestore',
    });
    assert.equal(outOfScopePlan.ok, false);
    assert.match(outOfScopePlan.reason || '', /outside the signed targeted backup scope/);

    // Valid rollback on interrupted batch with committed writes restores preexisting bs75-001, deletes bs75-002 & BS75
    const invalidationPayloads: unknown[] = [];
    const audit = await rollbackCatalogBatchInFirestore({
      adminUser: ADMIN_USER,
      batchManifest: interruptedWithWrites,
      requestedCardIds: ['bs75-001', 'bs75-002'],
      requestedSetCodes: ['BS75'],
      backup: bundle,
      confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
      confirmationBatchId: interruptedWithWrites.batchId,
      adapter,
      invalidateServerCache: (p) => {
        invalidationPayloads.push(p);
      },
    });

    assert.equal(audit.status, 'completed');
    assert.deepEqual(audit.deletedCardIds, ['bs75-002']);
    assert.deepEqual(audit.restoredCardIds, ['bs75-001']);
    assert.deepEqual(audit.deletedSetCodes, ['BS75']);
    assert.equal(firestoreCards.has('bs75-002'), false);
    assert.equal(firestoreSets.has('BS75'), false);
    assert.equal(firestoreCards.get('bs75-001')?.name, 'Original Before Batch');
    assert.equal(firestoreCards.get('unrelated-bs01-001')?.name, 'Untouched');
    // Mixed delete + restore MUST invalidate without delete-only patch arrays ({})
    assert.deepEqual(invalidationPayloads, [{}]);
  });

  it('handles multi-chunk rollback partial failure with partial_failed audit, committed-chunk invalidation, and idempotent resume', async () => {
    const cardIds = ['bs75-001', 'bs75-002', 'bs75-003', 'bs75-004', 'bs75-005'];
    const firestoreCards = new Map<string, Record<string, unknown>>(
      cardIds.map((id) => [id, { id, setCode: 'BS75', name: `Created ${id}` }])
    );

    const { bundle } = await exportTargetedCatalogBackupFromFirestore(
      ADMIN_USER,
      { targetSetCodes: ['BS75'], cardIds },
      {
        adapter: {
          fetchByIds: async () => ({ found: new Map(), readOperations: 1 }),
          getDocument: async () => null,
          commitOperations: async () => {},
        },
      }
    );

    const postImportCardHashes: Record<string, string> = {};
    for (const [id, docData] of firestoreCards.entries()) {
      postImportCardHashes[id] = await computeCatalogDocumentStateHash(docData, { stripTimestamps: true });
    }

    const batch: CatalogImportBatchRecord = {
      batchId: 'batch-chunked-retry',
      initiatedByUid: ADMIN_USER.uid,
      status: 'committed',
      createdAt: '2026-12-12T01:00:00.000Z',
      backupId: bundle.backupId,
      backupSha256: bundle.manifest.payloadSha256,
      createdCardIds: cardIds,
      updatedCardIds: [],
      createdSetCodes: [],
      updatedSetCodes: [],
      postImportCardHashes,
      postImportSetHashes: {},
    };

    let commitAttempts = 0;
    let failSecondChunk = true;
    const applyChunkOps = (ops: FirestoreRollbackWriteOp[]) => {
      commitAttempts += 1;
      if (failSecondChunk && commitAttempts === 2) {
        throw new Error('Transient chunk 2 network failure');
      }
      for (const op of ops) {
        if (op.type === 'delete') firestoreCards.delete(op.id);
      }
    };

    const adapter: FirestoreBackupRollbackAdapter = {
      fetchByIds: async (col, ids) => {
        const found = new Map<string, Record<string, unknown>>();
        if (col === 'catalogCards') {
          for (const id of ids) {
            const doc = firestoreCards.get(id);
            if (doc) found.set(id, structuredClone(doc));
          }
        }
        return { found, readOperations: 1 };
      },
      getDocument: async (col, id) =>
        col === 'catalogCards' ? (firestoreCards.get(id) ?? null) : null,
      commitOperations: async (ops: FirestoreRollbackWriteOp[]) => {
        applyChunkOps(ops);
      },
      runInTransaction: async <T>(fn: (tx: FirestoreRollbackTransactionContext) => Promise<T>) => {
        const pendingOps: FirestoreRollbackWriteOp[] = [];
        const txCtx: FirestoreRollbackTransactionContext = {
          getDocument: async (col, id) =>
            col === 'catalogCards' ? (firestoreCards.get(id) ?? null) : null,
          applyOperations: (ops) => {
            pendingOps.push(...ops);
          },
        };
        const result = await fn(txCtx);
        applyChunkOps(pendingOps);
        return result;
      },
    };

    const recordedAudits: CatalogRollbackAuditRecord[] = [];
    const invalidationPayloads: Array<{ deleteCardIds?: string[] }> = [];

    await assert.rejects(
      rollbackCatalogBatchInFirestore({
        adminUser: ADMIN_USER,
        batchManifest: batch,
        requestedCardIds: cardIds,
        requestedSetCodes: [],
        backup: bundle,
        confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
        confirmationBatchId: batch.batchId,
        writeBatchChunkSize: 2,
        adapter,
        onAuditRecord: (rec) => {
          recordedAudits.push(rec);
        },
        invalidateServerCache: (payload) => {
          invalidationPayloads.push(payload);
        },
      }),
      /Rollback halted at chunk 2\/3/
    );

    assert.equal(recordedAudits.length, 1);
    const partialAudit = recordedAudits[0];
    assert.equal(partialAudit.status, 'partial_failed');
    assert.deepEqual(partialAudit.deletedCardIds, ['bs75-001', 'bs75-002']);
    assert.equal(partialAudit.chunkProgress?.completedChunks, 1);
    assert.equal(partialAudit.chunkProgress?.totalChunks, 3);
    assert.equal(partialAudit.chunkProgress?.chunkResults[1]?.status, 'failed');
    // Delete-only committed chunk invalidation includes ONLY the 2 committed card IDs
    assert.deepEqual(invalidationPayloads[0]?.deleteCardIds, ['bs75-001', 'bs75-002']);

    // Idempotent retry after transient failure recovers remaining 3 cards
    failSecondChunk = false;
    const resumeAudit = await rollbackCatalogBatchInFirestore({
      adminUser: ADMIN_USER,
      batchManifest: batch,
      requestedCardIds: cardIds,
      requestedSetCodes: [],
      backup: bundle,
      confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
      confirmationBatchId: batch.batchId,
      writeBatchChunkSize: 2,
      adapter,
      onAuditRecord: (rec) => {
        recordedAudits.push(rec);
      },
    });

    assert.equal(resumeAudit.status, 'completed');
    assert.deepEqual(resumeAudit.skippedAlreadyRolledBackCardIds, ['bs75-001', 'bs75-002']);
    assert.deepEqual(resumeAudit.deletedCardIds, ['bs75-003', 'bs75-004', 'bs75-005']);
    assert.equal(firestoreCards.size, 0);
  });

  it('persists verified backups, manifests, and audits in IndexedDB store & enforces strict JSON re-import verification', async () => {
    const idb = createInMemoryIndexedDB();
    const { bundle } = await exportTargetedCatalogBackupFromFirestore(
      ADMIN_USER,
      { targetSetCodes: ['BS75'], cardIds: ['bs75-001'] },
      {
        adapter: {
          fetchByIds: async (col, ids) => {
            const found = new Map<string, Record<string, unknown>>();
            if (col === 'catalogCards' && ids.includes('bs75-001')) {
              found.set('bs75-001', { id: 'bs75-001', setCode: 'BS75', name: 'Persisted Card' });
            }
            return { found, readOperations: 1 };
          },
          getDocument: async () => null,
          commitOperations: async () => {},
        },
      }
    );

    const manifest: CatalogImportBatchRecord = {
      batchId: 'batch-idb-1',
      initiatedByUid: ADMIN_USER.uid,
      status: 'committed',
      createdAt: '2026-12-12T02:00:00.000Z',
      backupId: bundle.backupId,
      backupSha256: bundle.manifest.payloadSha256,
      createdCardIds: [],
      updatedCardIds: ['bs75-001'],
      createdSetCodes: [],
      updatedSetCodes: [],
    };
    const audit: CatalogRollbackAuditRecord = {
      rollbackId: 'rb-idb-1',
      batchId: manifest.batchId,
      backupId: bundle.backupId,
      backupSha256: bundle.manifest.payloadSha256,
      target: 'firestore',
      executedByUid: ADMIN_USER.uid,
      requestedCardIds: ['bs75-001'],
      requestedSetCodes: [],
      deletedCardIds: [],
      restoredCardIds: ['bs75-001'],
      deletedSetCodes: [],
      restoredSetCodes: [],
      skippedAlreadyRolledBackCardIds: [],
      skippedAlreadyRolledBackSetCodes: [],
      status: 'completed',
      timestamp: '2026-12-12T02:05:00.000Z',
    };

    assert.equal(await saveBackupBundleToStore(bundle, { indexedDBFactory: idb }), true);
    assert.equal(await saveBatchManifestToStore(manifest, { indexedDBFactory: idb }), true);
    assert.equal(await saveRollbackAuditToStore(audit, { indexedDBFactory: idb }), true);

    const reloaded = await loadPersistedCatalogBackupState({ indexedDBFactory: idb });
    assert.equal(reloaded.indexedDbAvailable, true);
    assert.equal(reloaded.backups.length, 1);
    assert.equal(reloaded.backups[0].backupId, bundle.backupId);
    assert.equal(reloaded.batches[0].batchId, manifest.batchId);
    assert.equal(reloaded.audits[0].rollbackId, audit.rollbackId);

    // Export JSON & re-import with strict cryptographic verification
    const exportedJson = serializeBackupBundleJson(bundle);
    const verifiedImport = await parseAndVerifyBackupBundleJson(exportedJson);
    assert.equal(verifiedImport.ok, true);
    assert.equal(verifiedImport.bundle?.backupId, bundle.backupId);

    // Reject wrong project, wrong DB, tampered hash, prototype pollution, incomplete status
    const wrongProject = JSON.parse(exportedJson) as CatalogBackupBundle;
    wrongProject.projectId = 'other-project';
    assert.equal(
      (await parseAndVerifyBackupBundleJson(JSON.stringify(wrongProject))).ok,
      false
    );

    const wrongDb = JSON.parse(exportedJson) as CatalogBackupBundle;
    wrongDb.databaseId = 'other-db';
    assert.equal((await parseAndVerifyBackupBundleJson(JSON.stringify(wrongDb))).ok, false);

    const tamperedData = JSON.parse(exportedJson) as CatalogBackupBundle;
    tamperedData.collections.catalogCards[0].data.name = 'Tampered';
    assert.equal(
      (await parseAndVerifyBackupBundleJson(JSON.stringify(tamperedData))).ok,
      false
    );

    assert.equal(
      (await parseAndVerifyBackupBundleJson('{"__proto__":{"polluted":true}}')).ok,
      false
    );
    assert.equal((await parseAndVerifyBackupBundleJson('{bad-json')).ok, false);
  });

  it('computes provenance readiness accurately for targeted backups and interrupted batches', async () => {
    const { bundle, verification } = await exportTargetedCatalogBackupFromFirestore(
      ADMIN_USER,
      { targetSetCodes: ['BS75'], cardIds: ['bs75-001'] },
      {
        adapter: {
          fetchByIds: async () => ({ found: new Map(), readOperations: 1 }),
          getDocument: async () => null,
          commitOperations: async () => {},
        },
      }
    );
    const prov = extractVerifiedBackupProvenance(bundle, verification, 'firestore');
    assert.ok(prov);
    assert.equal(prov.backupMode, 'targeted');

    let state = createEmptyAdminCatalogProvenanceState();
    assert.equal(getSelectiveRollbackReadinessStatus(state, 'firestore').ready, false);

    state.firestoreVerifiedBackup = prov;
    state.firestoreBatchManifests = retainBatchManifestRecord(state.firestoreBatchManifests, {
      batchId: 'b1',
      initiatedByUid: ADMIN_USER.uid,
      status: 'interrupted',
      createdAt: '2026-12-12T03:00:00.000Z',
      backupId: prov.backupId,
      backupSha256: prov.backupSha256,
      createdCardIds: ['bs75-001'],
      updatedCardIds: [],
      createdSetCodes: [],
      updatedSetCodes: [],
    });
    state.rollbackAudits = retainRollbackAuditRecord(state.rollbackAudits, {
      rollbackId: 'r1',
      batchId: 'b1',
      backupId: prov.backupId,
      backupSha256: prov.backupSha256,
      target: 'firestore',
      executedByUid: ADMIN_USER.uid,
      requestedCardIds: ['bs75-001'],
      requestedSetCodes: [],
      deletedCardIds: ['bs75-001'],
      restoredCardIds: [],
      deletedSetCodes: [],
      restoredSetCodes: [],
      skippedAlreadyRolledBackCardIds: [],
      skippedAlreadyRolledBackSetCodes: [],
      status: 'completed',
      timestamp: '2026-12-12T03:01:00.000Z',
    });

    assert.equal(getSelectiveRollbackReadinessStatus(state, 'firestore', 'b1').ready, true);

    // Unbound or out-of-scope manifest fails readiness
    state.firestoreBatchManifests = retainBatchManifestRecord(state.firestoreBatchManifests, {
      batchId: 'b2-oob',
      initiatedByUid: ADMIN_USER.uid,
      status: 'committed',
      createdAt: '2026-12-12T03:02:00.000Z',
      backupId: prov.backupId,
      backupSha256: prov.backupSha256,
      createdCardIds: ['bs75-999'],
      updatedCardIds: [],
      createdSetCodes: [],
      updatedSetCodes: [],
    });
    const oobStatus = getSelectiveRollbackReadinessStatus(state, 'firestore', 'b2-oob');
    assert.equal(oobStatus.ready, false);
    assert.match(oobStatus.reason, /outside the signed targeted backup scope/);
  });

  it('produces accurate plannedScope from validateCatalogImport including SHA-1 collision candidates', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsdb-planned-scope-'));
    const stateFilePath = path.join(tmpDir, 'catalog_sync_state.json');
    try {
      resetCachedStateForTests();
      const collisionKey = '26RSD01::BS75-001-DUP::Test Collision Card';
      const collisionSuffix = crypto.createHash('sha1').update(collisionKey).digest('hex').slice(0, 6);

      const mockState: CatalogScanState = loadCatalogScanState(stateFilePath);
      mockState.sets['26RSD01'] = {
        setCode: '26RSD01',
        name: '26RSD01 Deck',
        jpName: '26RSD01',
        category: 'Starter Deck',
        productType: 'Starter Deck',
        releaseDate: '2026-06-01',
        formats: ['Standard'],
        colors: ['Red'],
        blockLabel: '26R',
        tagline: '',
        featuredCardId: '',
        wikiUrl: 'https://battle-spirits.fandom.com/wiki/26RSD01',
        totalCardsInSet: 2,
        discoveredCount: 2,
        existingCount: 0,
        missingCount: 2,
        updatedCount: 0,
        uncertainCount: 0,
        duplicateCount: 0,
        incompleteCount: 0,
        missingArtworkCount: 0,
        sources: ['Battle_Spirits_Wiki'],
        aliases: [],
        isNumberOnly: false,
        inBsDatabase: false,
        scanStatus: 'completed',
        lastScanAt: '2026-12-12T00:00:00.000Z',
        lastError: null,
      };
      mockState.discoveredCards = {
        '26RSD01::26RSD01-001::Alpha': {
          discoveryKey: '26RSD01::26RSD01-001::Alpha',
          sourceSetCode: '26RSD01',
          sourceWikiTitle: 'Alpha_Wiki',
          originalSetCode: '26RSD01',
          alternateNames: [],
          rawArtworkFile: '',
          parseWarnings: [],
          card: makeCard({ id: '26rsd01-001', cardNumber: '26RSD01-001', setCode: '26RSD01', name: 'Alpha' }),
          hasArtworkHint: false,
          incompleteFields: [],
          classification: 'missing',
          matchSignals: [],
          matchConfidence: 0,
          metadataDeltas: [],
          approvedForImport: false,
          imported: false,
        },
        [collisionKey]: {
          discoveryKey: collisionKey,
          sourceSetCode: '26RSD01',
          sourceWikiTitle: 'Collision_Wiki',
          originalSetCode: '26RSD01',
          alternateNames: [],
          rawArtworkFile: '',
          parseWarnings: [],
          // Intentionally collides with baseline public/cards.json ID bs01-001
          card: makeCard({ id: 'bs01-001', cardNumber: '26RSD01-002', setCode: '26RSD01', name: 'Collision' }),
          hasArtworkHint: false,
          incompleteFields: [],
          classification: 'missing',
          matchSignals: [],
          matchConfidence: 0,
          metadataDeltas: [],
          approvedForImport: false,
          imported: false,
        },
      };

      saveCatalogScanState(mockState, stateFilePath);
      const report = validateCatalogImport(
        { setCodes: ['26RSD01'] },
        {
          stateFilePath,
          existingCardsProvider: () => [makeCard({ id: 'bs01-001', setCode: 'BS01' })],
        }
      );

      assert.equal(report.willAddCards, 2);
      assert.ok(report.plannedScope);
      assert.deepEqual(report.plannedScope.targetSetCodes, ['26RSD01']);
      assert.ok(report.plannedScope.setCodes.includes('26RSD01'));
      assert.ok(report.plannedScope.cardIds.includes('26rsd01-001'));
      assert.ok(report.plannedScope.cardIds.includes('bs01-001'));
      assert.ok(report.plannedScope.cardIds.includes(`bs01-001-${collisionSuffix}`));
    } finally {
      resetCachedStateForTests();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects non-admin callers, mismatched admin ownership, and keeps AdminCatalogSection fail-closed for non-admins', async () => {
    const { bundle } = await buildCatalogBackupBundle({
      backupMode: 'targeted',
      scope: {
        targetSetCodes: ['BS75'],
        inspectedSetIds: ['BS75'],
        inspectedCardIds: ['bs75-001'],
      },
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      source: 'firestore',
      exportedByUid: ADMIN_USER.uid,
      catalogSets: [],
      catalogCards: [],
      catalogSetsState: { complete: true },
      catalogCardsState: { complete: true },
    }).then((b) => ({ bundle: b }));

    // Non-admin caller rejected on targeted export
    await assert.rejects(
      exportTargetedCatalogBackupFromFirestore(
        { uid: 'regular-user', email: 'player@example.com', emailVerified: true },
        { targetSetCodes: ['BS75'], cardIds: ['bs75-001'] },
        {
          adapter: {
            fetchByIds: async () => ({ found: new Map(), readOperations: 0 }),
            getDocument: async () => null,
            commitOperations: async () => {},
          },
        }
      ),
      /Unauthorized/
    );

    // Batch owned by different admin UID rejected on rollback even for another admin
    const otherAdminBatch: CatalogImportBatchRecord = {
      batchId: 'batch-owned-by-other',
      initiatedByUid: 'other-admin-uid',
      status: 'committed',
      createdAt: '2026-12-12T04:00:00.000Z',
      backupId: bundle.backupId,
      backupSha256: bundle.manifest.payloadSha256,
      createdCardIds: ['bs75-001'],
      updatedCardIds: [],
      createdSetCodes: [],
      updatedSetCodes: [],
    };
    const audits: CatalogRollbackAuditRecord[] = [];
    await assert.rejects(
      rollbackCatalogBatchInFirestore({
        adminUser: ADMIN_USER,
        batchManifest: otherAdminBatch,
        requestedCardIds: ['bs75-001'],
        requestedSetCodes: [],
        backup: bundle,
        confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
        confirmationBatchId: otherAdminBatch.batchId,
        auditSink: audits,
      }),
      /initiatedByUid|ownership|mismatch|owned/i
    );
    assert.equal(audits[0]?.status, 'rejected');

    // Non-admin rendering of AdminCatalogSection remains completely empty (fail-closed)
    const anonymousHtml = renderToStaticMarkup(
      React.createElement(AdminCatalogSection, {
        currentUser: null,
        authReady: true,
      })
    );
    assert.equal(anonymousHtml, '');

    const regularUserHtml = renderToStaticMarkup(
      React.createElement(AdminCatalogSection, {
        currentUser: { uid: 'player-1', email: 'player@example.com', emailVerified: true } as User,
        authReady: true,
      })
    );
    assert.equal(regularUserHtml, '');
  });
});
