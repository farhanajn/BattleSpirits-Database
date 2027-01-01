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
import { db } from '../src/firebase.ts';
import { setFirestoreCatalogSyncFrozenForTests } from '../src/utils/catalogSyncFreeze.ts';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card.ts';
import { clearCloudQuotaCooldown } from '../src/utils/firestoreQuota.ts';
import { AdminCatalogSection } from '../src/components/AdminCatalogSection.tsx';
import {
  SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
  buildCatalogBackupBundle,
  type CatalogBackupBundle,
  type CatalogBackupDocRecord,
  type CatalogRollbackAuditRecord,
  verifyCatalogBackupBundle,
} from '../src/utils/catalogBackupAndRollback.ts';
import {
  buildCloudSyncBackupProvenanceFields,
  buildImportBackupProvenanceFields,
  createEmptyAdminCatalogProvenanceState,
  extractVerifiedBackupProvenance,
  getSelectiveRollbackReadinessStatus,
  retainBatchManifestRecord,
} from '../src/utils/catalogBackupProvenance.ts';
import {
  createCatalogCloudSyncSessionCache,
  exportCatalogBackupFromFirestore,
  fetchPublishedCatalogAdditions,
  invalidatePublishedCatalogCache,
  publishCatalogAdditionsToFirestore,
  rollbackCatalogBatchInFirestore,
  type FirestoreBackupRollbackAdapter,
  type FirestoreRollbackTransactionContext,
  type FirestoreRollbackWriteOp,
  type PublishCatalogFirestoreAdapter,
  type PublishCatalogFirestoreWriteOp,
} from '../src/utils/catalogCloudSync.ts';
import {
  sanitizeCatalogDocumentId as clientSanitizeDocId,
  sanitizeCatalogSetCodeId,
  sha1HexUtf8,
} from '../src/utils/catalogDocumentId.ts';
import {
  executeCatalogImport,
  loadCatalogScanState,
  resetCachedStateForTests,
  sanitizeCatalogDocumentId as serverSanitizeDocId,
  saveCatalogScanState,
} from '../server/catalogSyncService.ts';
import {
  createRuntimeCatalogBackup,
  executeRuntimeCatalogRollback,
} from '../server/catalogBackupRollbackService.ts';
import {
  getPublishedCatalogFeed,
  invalidatePublishedCatalogServerCache,
  resetPublishedCatalogServerCacheForTests,
} from '../server/publishedCatalogCache.ts';
import { createServerApp } from '../server.ts';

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
  id: string,
  setCode = '26RBS02',
  overrides?: Partial<BattleSpiritsCard>
): BattleSpiritsCard {
  return {
    id,
    cardNumber: id.toUpperCase(),
    name: `Card ${id}`,
    jpName: '',
    color: 'Red',
    type: 'Spirit',
    rarity: 'C',
    setCode,
    setName: `${setCode} Set Name`,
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
    wikiTitle: `Card_${id}`,
    wikiUrl: `https://battle-spirits.fandom.com/wiki/Card_${id}`,
    isWikiLoaded: true,
    rulings: [],
    ...overrides,
  };
}

function createInMemoryFirestoreTestEnv(initial?: {
  catalogSets?: Record<string, Record<string, unknown>>;
  catalogCards?: Record<string, Record<string, unknown>>;
}) {
  const setsStore = new Map<string, Record<string, unknown>>();
  for (const [k, v] of Object.entries(initial?.catalogSets || {})) {
    setsStore.set(k, structuredClone(v));
  }
  const cardsStore = new Map<string, Record<string, unknown>>();
  for (const [k, v] of Object.entries(initial?.catalogCards || {})) {
    cardsStore.set(k, structuredClone(v));
  }

  const fetchByIdsCalls: Array<{ collectionName: 'catalogSets' | 'catalogCards'; ids: string[] }> = [];
  const writeBatchCalls: PublishCatalogFirestoreWriteOp[][] = [];

  const publishAdapter: PublishCatalogFirestoreAdapter = {
    fetchByIds: async (collectionName, ids) => {
      fetchByIdsCalls.push({ collectionName, ids: [...ids] });
      const store = collectionName === 'catalogSets' ? setsStore : cardsStore;
      const found = new Map<string, Record<string, unknown>>();
      for (const id of ids) {
        const docVal = store.get(id);
        if (docVal) found.set(id, structuredClone(docVal));
      }
      return { found, readOperations: Math.max(1, found.size) };
    },
    commitWriteBatch: async (ops) => {
      writeBatchCalls.push(structuredClone(ops));
      for (const op of ops) {
        const store = op.collectionName === 'catalogSets' ? setsStore : cardsStore;
        if (op.type === 'update') {
          const prev = store.get(op.id);
          if (!prev) throw new Error(`Missing doc during update: ${op.collectionName}/${op.id}`);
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

  const applyRollbackOps = (ops: FirestoreRollbackWriteOp[]) => {
    for (const op of ops) {
      const store = op.collectionName === 'catalogSets' ? setsStore : cardsStore;
      if (op.type === 'delete') {
        store.delete(op.id);
      } else if (op.type === 'update' && op.data) {
        const prev = store.get(op.id);
        if (!prev) throw new Error(`Missing doc during rollback update: ${op.collectionName}/${op.id}`);
        store.set(op.id, { ...prev, ...structuredClone(op.data) });
      } else if (op.type === 'set' && op.data) {
        store.set(op.id, structuredClone(op.data));
      }
    }
  };

  const backupRollbackAdapter: FirestoreBackupRollbackAdapter = {
    readCollection: async (collectionName) => {
      const store = collectionName === 'catalogSets' ? setsStore : cardsStore;
      const docs = Array.from(store.entries()).map(([id, data]) => ({
        id,
        data: structuredClone(data),
      }));
      return { docs, complete: true, expectedCount: docs.length };
    },
    getDocument: async (collectionName, id) => {
      const store = collectionName === 'catalogSets' ? setsStore : cardsStore;
      const docVal = store.get(id);
      return docVal ? structuredClone(docVal) : null;
    },
    commitOperations: async (ops) => {
      applyRollbackOps(ops);
    },
    runInTransaction: async <T>(fn: (tx: FirestoreRollbackTransactionContext) => Promise<T>) => {
      const pendingOps: FirestoreRollbackWriteOp[] = [];
      const txCtx: FirestoreRollbackTransactionContext = {
        getDocument: async (collectionName, id) => {
          const store = collectionName === 'catalogSets' ? setsStore : cardsStore;
          const docVal = store.get(id);
          return docVal ? structuredClone(docVal) : null;
        },
        applyOperations: (ops) => {
          pendingOps.push(...ops);
        },
      };
      const result = await fn(txCtx);
      applyRollbackOps(pendingOps);
      return result;
    },
  };

  return {
    setsStore,
    cardsStore,
    fetchByIdsCalls,
    writeBatchCalls,
    publishAdapter,
    backupRollbackAdapter,
  };
}

describe('Pre-Deployment Targeted Safety Fixes Suite', () => {
  const tmpDirs: string[] = [];

  const createTempDir = (prefix = 'bsdatabase-safety-') => {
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
  });

  before(() => {
    setFirestoreCatalogSyncFrozenForTests(false);
  });

  after(async () => {
    setFirestoreCatalogSyncFrozenForTests(null);
    clearCloudQuotaCooldown();
    resetPublishedCatalogServerCacheForTests();
    for (const dir of tmpDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    await terminate(db).catch(() => {});
  });

  // =========================================================================
  // FIX 1 — COLD-START CACHE FAILURE & CLIENT CACHE PRESERVATION
  // =========================================================================
  it('Fix 1: never serves cold-start error fallbacks as HIT or max-age=300, enforces warm retry backoff, preserves valid client localStorage, and preserves genuinely empty catalogs', async () => {
    const cacheFilePath = path.join(createTempDir(), 'published-cache.json');
    let now = 1_700_000_000_000;
    let shouldFail = true;
    let upstreamCalls = 0;
    let upstreamEmpty = false;

    const app = await createServerApp({
      includeStaticOrVite: false,
      adminMiddleware: (_req, _res, next) => next(),
      publishedCatalogOptions: {
        cacheFilePath,
        ttlMs: 30 * 60 * 1000,
        nowMs: () => now,
        fetchFullFn: async () => {
          upstreamCalls++;
          if (shouldFail) {
            throw new Error('Upstream Firestore temporary outage');
          }
          if (upstreamEmpty) {
            return { sets: [], cards: [], readOperations: 1 };
          }
          return {
            sets: [makeSet('26RBS02')],
            cards: [makeCard('26rbs02-001', '26RBS02')],
            readOperations: 2,
          };
        },
      },
    });

    const server = app.listen(0);
    const port = (server.address() as AddressInfo).port;
    const endpoint = `http://127.0.0.1:${port}/api/catalog/published`;

    try {
      // 1. Cold start fails: must be STALE fallback, Cache-Control: no-store (never max-age=300)
      const res1 = await fetch(endpoint);
      assert.equal(res1.status, 200);
      assert.equal(res1.headers.get('cache-control'), 'no-store');
      assert.equal(res1.headers.get('x-bsdatabase-catalog-cache'), 'STALE');
      const body1 = (await res1.json()) as {
        sets: ProductSet[];
        cards: BattleSpiritsCard[];
        stale: boolean;
        cacheStatus: string;
        etag: string;
        revision: string;
      };
      assert.equal(body1.stale, true);
      assert.equal(body1.cacheStatus, 'STALE');
      assert.equal(body1.sets.length, 0);
      assert.equal(body1.cards.length, 0);
      assert.equal(upstreamCalls, 1);

      // 2. Second request inside 30s backoff must STILL NOT return HIT / stale:false / max-age=300 / 304 / unchanged
      now += 5_000;
      const res2 = await fetch(endpoint, {
        headers: { 'If-None-Match': body1.etag },
      });
      assert.equal(res2.status, 200, 'Unverified empty error fallback must NOT return 304');
      assert.equal(res2.headers.get('cache-control'), 'no-store');
      assert.equal(res2.headers.get('x-bsdatabase-catalog-cache'), 'STALE');
      const body2 = (await res2.json()) as { stale: boolean; cacheStatus: string };
      assert.equal(body2.stale, true);
      assert.notEqual(body2.cacheStatus, 'HIT');
      assert.equal(upstreamCalls, 1, 'Backoff should prevent upstream hammer');

      const res2Since = await fetch(`${endpoint}?sinceRevision=${encodeURIComponent(body1.revision)}`);
      assert.equal(res2Since.status, 200);
      const body2Since = (await res2Since.json()) as { unchanged?: boolean; stale?: boolean };
      assert.notEqual(body2Since.unchanged, true);
      assert.equal(body2Since.stale, true);

      // 3. First-time visitor with empty localStorage must NOT persist empty error fallback
      const coldClient = await fetchPublishedCatalogAdditions({ endpoint, httpFetch: fetch });
      assert.equal(coldClient.cards.length, 0);
      assert.equal(
        localStorage.getItem('bsdatabase_published_catalog_cache_v1'),
        null,
        'Client must not poison localStorage with empty server error fallback'
      );

      // 4. Seed a valid cached catalog in client localStorage; ensure stale/empty server fallback preserves it
      const preExistingSet = makeSet('BS70');
      const preExistingCard = makeCard('bs70-001', 'BS70', { name: 'Preserved Local Dragon' });
      localStorage.setItem(
        'bsdatabase_published_catalog_cache_v1',
        JSON.stringify({
          fetchedAt: now - 40 * 60 * 1000, // expired client TTL so it checks server
          etag: '"old-etag"',
          revision: 'old-rev',
          sets: [preExistingSet],
          cards: [preExistingCard],
        })
      );
      const preservedDuringOutage = await fetchPublishedCatalogAdditions({
        forceRefresh: true,
        endpoint,
        httpFetch: fetch,
      });
      assert.equal(preservedDuringOutage.sets.length, 1);
      assert.equal(preservedDuringOutage.cards.length, 1);
      assert.equal(preservedDuringOutage.cards[0].name, 'Preserved Local Dragon');
      const savedAfterOutage = JSON.parse(
        localStorage.getItem('bsdatabase_published_catalog_cache_v1') || '{}'
      ) as { cards?: BattleSpiritsCard[]; revision?: string };
      assert.equal(savedAfterOutage.cards?.length, 1);
      assert.equal(savedAfterOutage.revision, 'old-rev');

      // 5. After backoff expires (31s) and upstream recovers, cache refreshes to HIT with max-age=300
      now += 31_000;
      shouldFail = false;
      const recoveredRes = await fetch(endpoint);
      assert.equal(recoveredRes.status, 200);
      assert.match(
        recoveredRes.headers.get('cache-control') || '',
        /public,\s*max-age=300,\s*stale-while-revalidate=\d+/
      );
      assert.equal(recoveredRes.headers.get('x-bsdatabase-catalog-cache'), 'MISS');
      const recoveredBody = (await recoveredRes.json()) as {
        sets: ProductSet[];
        cards: BattleSpiritsCard[];
        stale: boolean;
      };
      assert.equal(recoveredBody.stale, false);
      assert.equal(recoveredBody.cards.length, 1);
      assert.equal(upstreamCalls, 2);

      // 6. Warm cache failure extends retry backoff (30s) so repeated requests don't hammer Firestore
      now += 31 * 60 * 1000; // expire 30m warm cache
      shouldFail = true;
      const warmErrRes = await fetch(endpoint);
      assert.equal(warmErrRes.headers.get('x-bsdatabase-catalog-cache'), 'STALE');
      const warmErrBody = (await warmErrRes.json()) as { stale: boolean; cards: BattleSpiritsCard[] };
      assert.equal(warmErrBody.stale, true);
      assert.equal(warmErrBody.cards.length, 1, 'Warm stale fallback still serves cached items');
      assert.equal(upstreamCalls, 3);

      // Next 4 requests inside warm 30s backoff must hit 0 upstream Firestore reads and never return HIT
      for (let i = 0; i < 4; i++) {
        now += 3_000;
        const r = await fetch(endpoint);
        assert.equal(r.headers.get('x-bsdatabase-catalog-cache'), 'STALE');
        const b = (await r.json()) as { stale: boolean; cacheStatus: string };
        assert.equal(b.stale, true);
        assert.notEqual(b.cacheStatus, 'HIT');
      }
      assert.equal(upstreamCalls, 3, 'Warm error backoff must block per-request Firestore retries');

      // 7. Genuinely empty Firestore catalog still behaves cleanly (MISS -> HIT, stale:false, max-age=300)
      resetPublishedCatalogServerCacheForTests(cacheFilePath);
      shouldFail = false;
      upstreamEmpty = true;
      const emptyOk1 = await fetch(endpoint);
      assert.equal(emptyOk1.status, 200);
      assert.equal(emptyOk1.headers.get('x-bsdatabase-catalog-cache'), 'MISS');
      assert.match(emptyOk1.headers.get('cache-control') || '', /public,\s*max-age=300/);
      const emptyBody1 = (await emptyOk1.json()) as { stale: boolean; etag: string; cards: BattleSpiritsCard[] };
      assert.equal(emptyBody1.stale, false);
      assert.equal(emptyBody1.cards.length, 0);

      const emptyOk2 = await fetch(endpoint);
      assert.equal(emptyOk2.headers.get('x-bsdatabase-catalog-cache'), 'HIT');
      const emptyBody2 = (await emptyOk2.json()) as { stale: boolean; cacheStatus: string };
      assert.equal(emptyBody2.stale, false);
      assert.equal(emptyBody2.cacheStatus, 'HIT');
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // =========================================================================
  // FIX 2 — MIXED ROLLBACK CACHE INVALIDATION
  // =========================================================================
  it('Fix 2: invalidates mixed delete+restore and restore-only rollbacks without assigning stale 30m TTL so restored docs immediately become visible', async () => {
    const cacheFilePath = path.join(createTempDir(), 'rollback-cache.json');
    let now = 1_700_000_000_000;

    const env = createInMemoryFirestoreTestEnv({
      catalogSets: {
        '26RBS02': {
          setCode: '26RBS02',
          wikiTitle: '26RBS02',
          name: 'Original Curated Set 26RBS02',
          jpName: '',
          category: 'Standard Booster',
          productType: 'Booster Set',
          releaseDate: '2026-08-01',
          formats: ['Standard', 'Eternal'],
          blockLabel: 'Standard',
          tagline: 'Original curated tagline',
          featuredCardId: '26rbs02-001',
          colors: ['Red'],
          totalCardsInSet: 2,
          wikiUrl: 'https://battle-spirits.fandom.com/wiki/26RBS02',
          sources: ['curated'],
          isNumberOnly: false,
          scanStatus: 'completed',
          discoveredCount: 2,
          existingCount: 2,
          missingCount: 0,
          lastScanAt: '2026-12-10T00:00:00.000Z',
          isPublished: true,
          updatedByUid: 'admin-owner-1',
          createdAt: { seconds: 1700000000, nanoseconds: 0 },
        },
      },
      catalogCards: {
        'bs70-001': {
          id: 'bs70-001',
          cardNumber: 'BS70-001',
          name: 'Original Pre-Existing Dragon',
          jpName: '',
          color: 'Red',
          secondaryColor: '',
          colors: ['Red'],
          type: 'Spirit',
          subtypeLabel: '',
          rarity: 'C',
          setCode: 'BS70',
          setName: 'BS70 Set',
          formats: ['Standard', 'Eternal'],
          blockIcon: 'Standard',
          restriction: 'Unlimited',
          isRevival: false,
          isToken: false,
          cost: 3,
          payloadJson: JSON.stringify({ id: 'bs70-001', name: 'Original Pre-Existing Dragon' }),
          sourceTag: 'curated',
          missingArtwork: false,
          isPublished: true,
          importedByUid: 'admin-owner-1',
          createdAt: { seconds: 1700000000, nanoseconds: 0 },
        },
      },
    });

    const app = await createServerApp({
      includeStaticOrVite: false,
      adminMiddleware: (_req, _res, next) => next(),
      publishedCatalogOptions: {
        cacheFilePath,
        ttlMs: 30 * 60 * 1000,
        nowMs: () => now,
        fetchFullFn: async () => {
          const sets = Array.from(env.setsStore.values()).map((d) => ({
            ...(d as unknown as ProductSet),
          }));
          const cards = Array.from(env.cardsStore.values()).map((d) => ({
            ...(d as unknown as BattleSpiritsCard),
          }));
          return {
            sets,
            cards,
            watermarkIso: new Date(now).toISOString(),
            readOperations: sets.length + cards.length,
          };
        },
      },
    });

    const server = app.listen(0);
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const adminUser = {
        uid: 'admin-owner-1',
        email: 'farhana.jn2000@gmail.com',
        emailVerified: true,
      };

      // Step 1: Export pre-import backup of Firestore state
      const { bundle, verification } = await exportCatalogBackupFromFirestore(adminUser, {
        adapter: env.backupRollbackAdapter,
      });
      assert.equal(verification.valid, true);

      // Step 2: Mixed batch update + create: updates existing set 26RBS02 + card bs70-001 AND creates 26rbs02-new
      const publishRes = await publishCatalogAdditionsToFirestore(
        adminUser.uid,
        [makeSet('26RBS02', { name: 'Mutated Temporary Set Name' })],
        [
          makeCard('bs70-001', 'BS70', { name: 'Mutated Temporary Dragon' }),
          makeCard('26rbs02-new', '26RBS02', { name: 'Newly Imported Card' }),
        ],
        {
          skipExistingOverwrite: false,
          backupId: bundle.backupId,
          backupSha256: bundle.manifest.payloadSha256,
          verifiedBackupBundle: bundle,
          adapter: env.publishAdapter,
          invalidateServerCache: async (payload) => {
            await fetch(`${baseUrl}/api/admin/catalog/published-cache/invalidate`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            });
          },
        }
      );
      assert.equal(publishRes.pushedSets, 1);
      assert.equal(publishRes.pushedCards, 2);
      assert.deepEqual(publishRes.batchManifest?.createdCardIds, ['26rbs02-new']);
      assert.deepEqual(publishRes.batchManifest?.updatedCardIds, ['bs70-001']);
      assert.deepEqual(publishRes.batchManifest?.updatedSetCodes, ['26RBS02']);

      // Warm the HTTP cache so it now holds mutated names + 26rbs02-new for 30 minutes
      const beforeRollbackRes = await fetch(`${baseUrl}/api/catalog/published`);
      const beforeRollbackJson = (await beforeRollbackRes.json()) as {
        sets: ProductSet[];
        cards: BattleSpiritsCard[];
      };
      assert.equal(beforeRollbackJson.cards.length, 2);
      assert.equal(
        beforeRollbackJson.sets.find((s) => s.setCode === '26RBS02')?.name,
        'Mutated Temporary Set Name'
      );
      assert.equal(
        beforeRollbackJson.cards.find((c) => c.id === 'bs70-001')?.name,
        'Mutated Temporary Dragon'
      );

      // Step 3: Execute mixed rollback (deletes 26rbs02-new, restores bs70-001 + 26RBS02)
      const receivedInvalidationPayloads: Array<Record<string, unknown>> = [];
      const audit = await rollbackCatalogBatchInFirestore({
        adminUser,
        batchManifest: publishRes.batchManifest,
        requestedCardIds: ['26rbs02-new', 'bs70-001'],
        requestedSetCodes: ['26RBS02'],
        backup: bundle,
        confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
        confirmationBatchId: publishRes.batchManifest!.batchId,
        adapter: env.backupRollbackAdapter,
        invalidateServerCache: async (payload) => {
          receivedInvalidationPayloads.push(payload);
          const r = await fetch(`${baseUrl}/api/admin/catalog/published-cache/invalidate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          assert.equal(r.status, 200);
          const invJson = (await r.json()) as { incrementallyUpdated: boolean };
          assert.equal(
            invJson.incrementallyUpdated,
            false,
            'Mixed rollback must invalidate cache cleanly instead of issuing stale 30m incremental patch'
          );
        },
      });
      assert.equal(audit.status, 'completed');
      assert.deepEqual(audit.deletedCardIds, ['26rbs02-new']);
      assert.deepEqual(audit.restoredCardIds, ['bs70-001']);
      assert.deepEqual(audit.restoredSetCodes, ['26RBS02']);
      assert.deepEqual(receivedInvalidationPayloads, [{}]);

      // Step 4: Next public published catalog response must immediately reflect restored names & removed card
      now += 1_000;
      const afterRollbackRes = await fetch(`${baseUrl}/api/catalog/published`);
      assert.equal(afterRollbackRes.headers.get('x-bsdatabase-catalog-cache'), 'MISS');
      const afterRollbackJson = (await afterRollbackRes.json()) as {
        sets: ProductSet[];
        cards: BattleSpiritsCard[];
      };
      assert.equal(afterRollbackJson.cards.length, 1);
      assert.equal(
        afterRollbackJson.cards.find((c) => c.id === 'bs70-001')?.name,
        'Original Pre-Existing Dragon'
      );
      assert.equal(
        afterRollbackJson.sets.find((s) => s.setCode === '26RBS02')?.name,
        'Original Curated Set 26RBS02'
      );

      // Step 5: Verify delete-only rollback STILL uses zero-read incremental deletion
      const addOnlyRes = await publishCatalogAdditionsToFirestore(
        adminUser.uid,
        [],
        [makeCard('26rbs02-delonly', '26RBS02', { name: 'Delete Only Card' })],
        {
          backupId: bundle.backupId,
          backupSha256: bundle.manifest.payloadSha256,
          verifiedBackupBundle: bundle,
          adapter: env.publishAdapter,
        }
      );
      const delOnlyPayloads: Array<Record<string, unknown>> = [];
      await rollbackCatalogBatchInFirestore({
        adminUser,
        batchManifest: addOnlyRes.batchManifest,
        requestedCardIds: ['26rbs02-delonly'],
        requestedSetCodes: [],
        backup: bundle,
        confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
        confirmationBatchId: addOnlyRes.batchManifest!.batchId,
        adapter: env.backupRollbackAdapter,
        invalidateServerCache: async (payload) => {
          delOnlyPayloads.push(payload);
        },
      });
      assert.deepEqual(delOnlyPayloads, [{ deleteCardIds: ['26rbs02-delonly'], deleteSetCodes: [] }]);

      // Step 6: Verify /api/admin/catalog/published-cache/invalidate validates patch payloads
      const badPatchRes = await fetch(`${baseUrl}/api/admin/catalog/published-cache/invalidate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ upsertCards: [{ id: '../bad', name: '' }] }),
      });
      assert.equal(badPatchRes.status, 400);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // =========================================================================
  // FIX 3 — DUPLICATE & CASE-NORMALIZED ID COLLISION HANDLING
  // =========================================================================
  it('Fix 3: aligns sanitizeCatalogDocumentId between client/server, prevents case-variant & intra-batch collisions, and fails closed when ambiguous', async () => {
    // 1. Client vs Server ID Sanitization Parity
    const paritySamples = [
      ['26rbs02-001', 'card'],
      ['26RBS02-001', 'card'],
      ['BS99_Promo-01', 'card'],
      ['26rbs01-創界神ウル-revival', 'fallback'],
      ['聖龍皇', 'fallback'],
      ['滅神星龍', 'fallback'],
      [`prefix-${'X'.repeat(180)}`, 'fallback'],
      ['', 'empty-seed'],
    ];
    for (const [raw, seed] of paritySamples) {
      assert.equal(
        clientSanitizeDocId(raw, seed, 128),
        serverSanitizeDocId(raw, seed, 128),
        `Client and server sanitizeCatalogDocumentId diverged for "${raw}"`
      );
      const expectedSha1 = crypto
        .createHash('sha1')
        .update(String(raw).trim() || seed)
        .digest('hex');
      assert.equal(sha1HexUtf8(String(raw).trim() || seed), expectedSha1);
    }
    assert.equal(sanitizeCatalogSetCodeId('26rbs02'), '26RBS02');
    assert.equal(sanitizeCatalogSetCodeId('26RBS02'), '26RBS02');

    const env = createInMemoryFirestoreTestEnv({
      catalogCards: {
        'bs99-001': {
          id: 'bs99-001',
          cardNumber: 'BS99-001',
          name: 'Original Normalized Dragon',
          setCode: 'BS99',
          restriction: 'Unlimited',
          cost: 5,
          isPublished: true,
        },
        'BS99-002': {
          id: 'BS99-002',
          cardNumber: 'BS99-002',
          name: 'Legacy Uppercase Dragon',
          setCode: 'BS99',
          restriction: 'Unlimited',
          cost: 4,
          isPublished: true,
        },
        'bs99-ambig': {
          id: 'bs99-ambig',
          cardNumber: '',
          name: 'Existing Ambiguous Dragon',
          setCode: 'BS99',
          isPublished: true,
        },
      },
    });

    const fix3Backup = await exportCatalogBackupFromFirestore(
      { uid: 'MixedCaseAdminUid_42', emailVerified: true, claims: { admin: true } },
      { adapter: env.backupRollbackAdapter }
    );
    const fix3BackupOpts = {
      backupId: fix3Backup.bundle.backupId,
      backupSha256: fix3Backup.bundle.manifest.payloadSha256,
      verifiedBackupBundle: fix3Backup.bundle,
    };

    // 2. Uppercase ID colliding against normalized lowercase Firestore doc (`bs99-001`)
    const upperVsLowerRes = await publishCatalogAdditionsToFirestore(
      'MixedCaseAdminUid_42',
      [],
      [makeCard('BS99-001', 'BS99', { cardNumber: 'BS99-999', name: 'Evil Overwrite' })],
      { skipExistingOverwrite: false, ...fix3BackupOpts, adapter: env.publishAdapter }
    );
    assert.deepEqual(upperVsLowerRes.collisionCardIds, ['bs99-001']);
    assert.equal(upperVsLowerRes.failedCards.length, 1);
    assert.equal(upperVsLowerRes.pushedCards, 0);
    assert.equal(env.cardsStore.get('bs99-001')?.name, 'Original Normalized Dragon');
    assert.equal(env.cardsStore.has('BS99-001'), false);

    // 3. Uppercase legacy Firestore doc (`BS99-002`) caught via alt lookup even on conflicting cardNumber
    const legacyCaseHitRes = await publishCatalogAdditionsToFirestore(
      'MixedCaseAdminUid_42',
      [],
      [makeCard('BS99-002', 'BS99', { cardNumber: 'OTHER-002', name: 'Conflicting Update' })],
      { skipExistingOverwrite: false, ...fix3BackupOpts, adapter: env.publishAdapter }
    );
    assert.deepEqual(legacyCaseHitRes.collisionCardIds, ['bs99-002']);
    assert.equal(legacyCaseHitRes.pushedCards, 0);
    assert.equal(env.cardsStore.get('BS99-002')?.name, 'Legacy Uppercase Dragon');

    // 4. Fail closed when existing cardNumber is missing and names differ
    const ambiguousExistingRes = await publishCatalogAdditionsToFirestore(
      'MixedCaseAdminUid_42',
      [],
      [makeCard('bs99-ambig', 'BS99', { cardNumber: 'WIKI', name: 'Different Card Name' })],
      { skipExistingOverwrite: false, ...fix3BackupOpts, adapter: env.publishAdapter }
    );
    assert.deepEqual(ambiguousExistingRes.collisionCardIds, ['bs99-ambig']);
    assert.equal(ambiguousExistingRes.failedCards.length, 1);
    assert.equal(ambiguousExistingRes.pushedCards, 0);
    assert.equal(env.cardsStore.get('bs99-ambig')?.name, 'Existing Ambiguous Dragon');

    // 5. Intra-batch duplicate: same card identity (bs99-010 + BS99-010 with matching cardNumber) -> idempotent 1 write
    const sameIdentityDupRes = await publishCatalogAdditionsToFirestore(
      'MixedCaseAdminUid_42',
      [],
      [
        makeCard('bs99-010', 'BS99', { cardNumber: 'BS99-010', name: 'Twin Flame Wyvern' }),
        makeCard('BS99-010', 'BS99', { cardNumber: 'BS99-010', name: 'Twin Flame Wyvern' }),
      ],
      { ...fix3BackupOpts, adapter: env.publishAdapter }
    );
    assert.equal(sameIdentityDupRes.pushedCards, 1);
    assert.equal(sameIdentityDupRes.collisionCardIds?.length, 0);
    assert.equal(sameIdentityDupRes.failedCards.length, 0);
    assert.deepEqual(sameIdentityDupRes.batchManifest?.createdCardIds, ['bs99-010']);
    // Preserve exact Admin UID casing for firestore.rules ownership validation
    assert.equal(sameIdentityDupRes.batchManifest?.initiatedByUid, 'MixedCaseAdminUid_42');
    assert.equal(env.cardsStore.get('bs99-010')?.importedByUid, 'MixedCaseAdminUid_42');

    // 6. Intra-batch duplicate with DIFFERENT cardNumber (bs99-011 vs BS99-011) -> fails closed into collisionCardIds + failedCards
    const intraConflictRes = await publishCatalogAdditionsToFirestore(
      'MixedCaseAdminUid_42',
      [],
      [
        makeCard('bs99-011', 'BS99', { cardNumber: 'BS99-011', name: 'First Candidate' }),
        makeCard('BS99-011', 'BS99', { cardNumber: 'BS99-911', name: 'Conflicting Candidate' }),
      ],
      { ...fix3BackupOpts, adapter: env.publishAdapter }
    );
    assert.deepEqual(intraConflictRes.collisionCardIds, ['bs99-011']);
    assert.equal(intraConflictRes.failedCards.length, 1);
    assert.equal(intraConflictRes.pushedCards, 0);
    assert.equal(env.cardsStore.has('bs99-011'), false, 'Conflicting brand-new duplicate pair must not write blindly');

    // 7. Intra-batch duplicate with missing/generic cardNumber & differing names -> fails closed
    const intraAmbiguousRes = await publishCatalogAdditionsToFirestore(
      'MixedCaseAdminUid_42',
      [],
      [
        makeCard('bs99-012', 'BS99', { cardNumber: '', name: 'Ambiguous A' }),
        makeCard('BS99-012', 'BS99', { cardNumber: 'WIKI', name: 'Ambiguous B' }),
      ],
      { ...fix3BackupOpts, adapter: env.publishAdapter }
    );
    assert.deepEqual(intraAmbiguousRes.collisionCardIds, ['bs99-012']);
    assert.equal(intraAmbiguousRes.failedCards.length, 1);
    assert.equal(intraAmbiguousRes.pushedCards, 0);
  });

  // =========================================================================
  // FIX 4 — ADMIN IMPORT BACKUP PROVENANCE & FAIL-CLOSED RENDERING
  // =========================================================================
  it('Fix 4: propagates verified backupId/backupSha256 when present, retains server & Firestore batch manifests, never invents missing provenance, and preserves rollback/auth safety', async () => {
    // 1. Without verified backup: never invent backupId / backupSha256 and never report rollback readiness
    let prov = createEmptyAdminCatalogProvenanceState();
    assert.deepEqual(buildImportBackupProvenanceFields(prov.runtimeVerifiedBackup), {});
    assert.deepEqual(buildCloudSyncBackupProvenanceFields(prov.firestoreVerifiedBackup), {});
    const unreadyRuntime = getSelectiveRollbackReadinessStatus(prov, 'runtime_overlay');
    const unreadyCloud = getSelectiveRollbackReadinessStatus(prov, 'firestore');
    assert.equal(unreadyRuntime.ready, false);
    assert.equal(unreadyCloud.ready, false);

    // Partial / failed verification bundle MUST be rejected by extractVerifiedBackupProvenance
    const partialBundle = await buildCatalogBackupBundle({
      projectId: 'totemic-day-3xq1s',
      databaseId: 'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0',
      source: 'firestore',
      exportedByUid: 'admin-owner-1',
      catalogSets: [],
      catalogCards: [],
      catalogSetsState: { complete: true },
      catalogCardsState: { complete: false, error: 'Simulated quota failure' },
    });
    const partialVerify = await verifyCatalogBackupBundle(partialBundle);
    assert.equal(
      extractVerifiedBackupProvenance(partialBundle, partialVerify, 'firestore'),
      null,
      'Partial/failed backups must never populate verified backup provenance'
    );

    // 2. Runtime verified backup -> executeCatalogImport retains backupId/backupSha256 & manifests across batches
    const tmpDir = createTempDir('bsdatabase-prov-');
    const stateFilePath = path.join(tmpDir, 'catalog-state.json');
    resetCachedStateForTests(stateFilePath);

    const card1 = makeCard('26rbs02-001', '26RBS02', { name: 'Standard Knight 1' });
    const card2 = makeCard('26rbs02-002', '26RBS02', { name: 'Standard Knight 2' });
    const seedState = loadCatalogScanState(stateFilePath);
    seedState.sets = {
      BS70: {
        ...makeSet('BS70'),
        wikiTitle: 'BS70',
        sources: ['Wiki'],
        isNumberOnly: false,
        inBsDatabase: true,
        scanStatus: 'completed',
        discoveredCount: 1,
        existingCount: 1,
        missingCount: 0,
        updatedCount: 0,
        uncertainCount: 0,
        duplicateCount: 0,
        incompleteCount: 0,
        missingArtworkCount: 0,
        lastScanAt: '2026-12-01T00:00:00.000Z',
        lastError: null,
      },
      '26RBS02': {
        ...makeSet('26RBS02'),
        wikiTitle: '26RBS02',
        sources: ['Wiki'],
        isNumberOnly: false,
        inBsDatabase: false,
        scanStatus: 'completed',
        discoveredCount: 2,
        existingCount: 0,
        missingCount: 2,
        updatedCount: 0,
        uncertainCount: 0,
        duplicateCount: 0,
        incompleteCount: 0,
        missingArtworkCount: 0,
        lastScanAt: '2026-12-01T00:00:00.000Z',
        lastError: null,
      },
    };
    seedState.discoveredCards = {
      '26RBS02::26RBS02-001::orig': {
        discoveryKey: '26RBS02::26RBS02-001::orig',
        sourceSetCode: '26RBS02',
        originalSetCode: '26RBS02',
        sourceWikiTitle: card1.name,
        alternateNames: [],
        rawArtworkFile: '',
        hasArtworkHint: true,
        incompleteFields: [],
        parseWarnings: [],
        classification: 'missing',
        matchSignals: [],
        matchConfidence: 0,
        metadataDeltas: [],
        approvedForImport: true,
        imported: false,
        importedAt: null,
        wikiPageType: 'confirmed_card',
        card: card1,
      },
      '26RBS02::26RBS02-002::orig': {
        discoveryKey: '26RBS02::26RBS02-002::orig',
        sourceSetCode: '26RBS02',
        originalSetCode: '26RBS02',
        sourceWikiTitle: card2.name,
        alternateNames: [],
        rawArtworkFile: '',
        hasArtworkHint: true,
        incompleteFields: [],
        parseWarnings: [],
        classification: 'missing',
        matchSignals: [],
        matchConfidence: 0,
        metadataDeltas: [],
        approvedForImport: true,
        imported: false,
        importedAt: null,
        wikiPageType: 'confirmed_card',
        card: card2,
      },
    };
    seedState.importedCards = {
      'pre-existing-card': makeCard('pre-existing-card', 'BS70', { name: 'Pre-Existing Safe Card' }),
    };
    saveCatalogScanState(seedState, stateFilePath);

    const runtimeBackup = await createRuntimeCatalogBackup({
      stateFilePath,
      initiatedByUid: 'admin-owner-1',
      saveToDisk: true,
    });
    const verifiedRuntime = extractVerifiedBackupProvenance(
      runtimeBackup.bundle,
      runtimeBackup.verification,
      'runtime_overlay'
    );
    assert.ok(verifiedRuntime);
    prov = { ...prov, runtimeVerifiedBackup: verifiedRuntime };
    const runtimeImportFields = buildImportBackupProvenanceFields(prov.runtimeVerifiedBackup);
    assert.equal(runtimeImportFields.backupId, verifiedRuntime.backupId);
    assert.equal(runtimeImportFields.backupSha256, verifiedRuntime.backupSha256);

    // Multi-batch import (batchSize: 1 per round) retains both round manifests cleanly
    const importDeps = { stateFilePath, existingCardsProvider: () => [] };
    const round1 = executeCatalogImport(
      {
        setCodes: ['26RBS02'],
        batchSize: 1,
        initiatedByUid: 'admin-owner-1',
        ...runtimeImportFields,
        verifiedBackupBundle: runtimeBackup.bundle,
      },
      importDeps
    );
    const runtimeBackupRound2 = await createRuntimeCatalogBackup({
      stateFilePath,
      initiatedByUid: 'admin-owner-1',
      saveToDisk: true,
    });
    const round2 = executeCatalogImport(
      {
        setCodes: ['26RBS02'],
        batchSize: 1,
        cursor: round1.nextCursor,
        initiatedByUid: 'admin-owner-1',
        backupId: runtimeBackupRound2.bundle.backupId,
        backupSha256: runtimeBackupRound2.bundle.manifest.payloadSha256,
        verifiedBackupBundle: runtimeBackupRound2.bundle,
      },
      importDeps
    );
    const verifiedRound2 = extractVerifiedBackupProvenance(
      runtimeBackupRound2.bundle,
      runtimeBackupRound2.verification,
      'runtime_overlay'
    );
    assert.ok(verifiedRound2);
    prov = {
      ...prov,
      runtimeVerifiedBackup: verifiedRound2,
      serverBatchManifests: retainBatchManifestRecord(
        retainBatchManifestRecord(prov.serverBatchManifests, round1.batchManifest),
        round2.batchManifest
      ),
    };
    assert.equal(prov.serverBatchManifests.length, 2);
    assert.equal(prov.serverBatchManifests[0].backupId, runtimeBackupRound2.bundle.backupId);
    assert.equal(
      prov.serverBatchManifests[1].backupSha256,
      verifiedRuntime.backupSha256
    );
    assert.equal(getSelectiveRollbackReadinessStatus(prov, 'runtime_overlay').ready, true);

    // Selective rollback on round1 works cleanly & preserves pre-existing record
    const runtimeRollback = await executeRuntimeCatalogRollback({
      caller: { uid: 'admin-owner-1', emailVerified: true },
      batchId: round1.batchManifest!.batchId,
      requestedCardIds: round1.batchManifest!.createdCardIds,
      requestedSetCodes: [],
      confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
      confirmationBatchId: round1.batchManifest!.batchId,
      backupId: verifiedRuntime.backupId,
      stateFilePath,
    });
    assert.equal(runtimeRollback.status, 'completed');

    // 3. Firestore verified backup -> publishCatalogAdditionsToFirestore binds provenance & rollback succeeds
    const fsEnv = createInMemoryFirestoreTestEnv({
      catalogCards: {
        'pre-existing-fs': {
          id: 'pre-existing-fs',
          cardNumber: 'BS70-099',
          name: 'Protected Pre-Existing Cloud Card',
          setCode: 'BS70',
          isPublished: true,
        },
      },
    });
    const adminUser = { uid: 'admin-owner-1', email: 'farhana.jn2000@gmail.com', emailVerified: true };
    const fsBackup = await exportCatalogBackupFromFirestore(adminUser, {
      adapter: fsEnv.backupRollbackAdapter,
    });
    const verifiedFs = extractVerifiedBackupProvenance(
      fsBackup.bundle,
      fsBackup.verification,
      'firestore'
    );
    assert.ok(verifiedFs);
    prov = { ...prov, firestoreVerifiedBackup: verifiedFs };
    const cloudFields = buildCloudSyncBackupProvenanceFields(prov.firestoreVerifiedBackup);
    const cloudPublish = await publishCatalogAdditionsToFirestore(
      adminUser.uid,
      [makeSet('26RBS02')],
      [card1, card2],
      {
        adapter: fsEnv.publishAdapter,
        verifiedBackupBundle: fsBackup.bundle,
        ...cloudFields,
      }
    );
    prov = {
      ...prov,
      firestoreBatchManifests: retainBatchManifestRecord(
        prov.firestoreBatchManifests,
        cloudPublish.batchManifest
      ),
    };
    const cloudReadiness = getSelectiveRollbackReadinessStatus(prov, 'firestore');
    assert.equal(cloudReadiness.ready, true);
    assert.equal(cloudPublish.batchManifest?.backupId, verifiedFs.backupId);
    assert.equal(cloudPublish.batchManifest?.backupSha256, verifiedFs.backupSha256);

    const fsRollback = await rollbackCatalogBatchInFirestore({
      adminUser,
      batchManifest: cloudPublish.batchManifest,
      requestedCardIds: ['26rbs02-001', '26rbs02-002'],
      requestedSetCodes: ['26RBS02'],
      backup: fsBackup.bundle,
      confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
      confirmationBatchId: cloudPublish.batchManifest!.batchId,
      adapter: fsEnv.backupRollbackAdapter,
    });
    assert.equal(fsRollback.status, 'completed');
    assert.equal(fsEnv.cardsStore.has('pre-existing-fs'), true);
    assert.equal(fsEnv.cardsStore.has('26rbs02-001'), false);

    // 4. Verify AdminCatalogSection still fails closed for logged-out / non-admin callers
    assert.equal(
      renderToStaticMarkup(React.createElement(AdminCatalogSection, { currentUser: null, authReady: true })),
      ''
    );
  });
});
