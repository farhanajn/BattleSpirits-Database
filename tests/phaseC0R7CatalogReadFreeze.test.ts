import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, beforeEach, describe } from 'node:test';
import type { IdTokenResult, User } from 'firebase/auth';
import { terminate } from 'firebase/firestore';
import { db, runFirestoreConnectivityDiagnostic } from '../src/firebase.ts';
import type { BattleSpiritsCard, Deck, DeckFolder, ProductSet } from '../src/types/card.ts';
import {
  DEFAULT_FIRESTORE_CATALOG_SYNC_FROZEN,
  FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE,
  isFirestoreCatalogSyncFrozen,
  setFirestoreCatalogSyncFrozenForTests,
} from '../src/utils/catalogSyncFreeze.ts';
import {
  exportCatalogBackupFromFirestore,
  exportTargetedCatalogBackupFromFirestore,
  fetchPublishedCatalogAdditions,
  fetchValidationRecordsFromFirestore,
  invalidatePublishedCatalogCache,
  isCloudCatalogAutoSyncEnabled,
  markCloudCatalogAdditionsKnown,
  publishCatalogAdditionsToFirestore,
  rollbackCatalogBatchInFirestore,
  syncPublishedCatalogAdditionsOnStartup,
  syncValidationRecordsToFirestore,
  type FirestoreBackupRollbackAdapter,
  type PublishCatalogFirestoreAdapter,
} from '../src/utils/catalogCloudSync.ts';
import {
  clearCloudQuotaCooldown,
  clearPublishedCatalogCooldown,
} from '../src/utils/firestoreQuota.ts';
import {
  type CloudSyncStoreAdapter,
  clearUserCloudCaches,
  fetchUserCloudLibrary,
  syncAllDecksAndFoldersToCloud,
} from '../src/utils/cloudSync.ts';
import {
  buildCatalogBackupBundle,
  SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
  type CatalogImportBatchRecord,
} from '../src/utils/catalogBackupAndRollback.ts';
import {
  getPublishedCatalogFeed,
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

function makeSet(setCode: string): ProductSet {
  return {
    setCode,
    name: `${setCode} Test Set`,
    jpName: '',
    category: 'Standard Booster',
    productType: 'Booster Set',
    releaseDate: '2026-10-01',
    formats: ['Standard', 'Eternal'],
    blockLabel: 'Standard',
    tagline: 'Test set tagline',
    featuredCardId: `${setCode.toLowerCase()}-001`,
    colors: ['Red'],
    totalCardsInSet: 1,
    wikiUrl: '',
    isNumberOnly: false,
  };
}

function makeCard(id: string, setCode: string): BattleSpiritsCard {
  return {
    id,
    cardNumber: id.toUpperCase(),
    name: `Card ${id}`,
    jpName: '',
    color: 'Red',
    colors: ['Red'],
    type: 'Spirit',
    rarity: 'C',
    setCode,
    setName: `${setCode} Test Set`,
    formats: ['Standard', 'Eternal'],
    blockIcon: 'Standard',
    restriction: 'Unlimited',
    isRevival: false,
    isToken: false,
    cost: 3,
    reduction: { Red: 1 },
    symbols: { Red: 1 },
    families: ['Astral Dragon'],
    effects: [],
    keywords: [],
    flavorText: '',
    illustrator: '',
    artworkImage: '',
    artVariant: 'dragon',
    wikiUrl: '',
    isWikiLoaded: true,
    rulings: [],
  };
}

function makeAdminUser(): {
  uid: string;
  email: string;
  emailVerified: boolean;
  claims: Record<string, unknown>;
} {
  return {
    uid: 'admin-freeze-uid',
    email: 'admin@example.com',
    emailVerified: true,
    claims: { admin: true },
  };
}

describe('Phase C.0-R7 — Temporary Firestore Catalog Read Freeze', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    // Explicitly ensure default un-overridden state (frozen === true)
    setFirestoreCatalogSyncFrozenForTests(null);
    Object.defineProperty(globalThis, 'localStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: createMemoryStorage(),
      configurable: true,
      writable: true,
    });
    clearCloudQuotaCooldown();
    clearPublishedCatalogCooldown();
    clearUserCloudCaches();
    resetPublishedCatalogServerCacheForTests();
  });

  after(async () => {
    setFirestoreCatalogSyncFrozenForTests(null);
    clearCloudQuotaCooldown();
    clearPublishedCatalogCooldown();
    clearUserCloudCaches();
    resetPublishedCatalogServerCacheForTests();
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    await terminate(db).catch(() => {});
  });

  test('centralized global kill switch defaults to frozen, uses exact Admin message, and supports clean reversal', () => {
    assert.equal(DEFAULT_FIRESTORE_CATALOG_SYNC_FROZEN, true);
    assert.equal(isFirestoreCatalogSyncFrozen(), true);
    assert.equal(
      FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE,
      'Firestore catalog synchronization is temporarily paused.'
    );
    assert.equal(isFirestoreCatalogSyncFrozen({ envFlag: 'false' }), false);
    assert.equal(isFirestoreCatalogSyncFrozen({ freezeOverride: false }), false);
    assert.equal(isFirestoreCatalogSyncFrozen({ freezeOverride: true }), true);
  });

  test('blocks visitor-side /api/catalog/published requests and overrides env flag, ?syncCloud=1, localStorage flags, cached additions, and forceRefresh while preserving local cache', async () => {
    // Seed ALL triggers that previously enabled cloud catalog sync or revalidation:
    localStorage.setItem('bsdatabase_cloud_catalog_sync_enabled_v1', '1');
    markCloudCatalogAdditionsKnown(true);
    const cachedSet = makeSet('BS77');
    const cachedCard = makeCard('bs77-001', 'BS77');
    localStorage.setItem(
      'bsdatabase_published_catalog_cache_v1',
      JSON.stringify({
        fetchedAt: 1000, // expired TTL to confirm revalidation is still blocked
        etag: '"cached-bs77"',
        revision: 'rev-cached-bs77',
        sets: [cachedSet],
        cards: [cachedCard],
      })
    );

    let fetchCalls = 0;
    let customFetchImplCalls = 0;
    const countingFetch: typeof fetch = async () => {
      fetchCalls++;
      throw new Error('Must never call /api/catalog/published while catalog freeze is active');
    };

    assert.equal(
      isCloudCatalogAutoSyncEnabled({ envFlag: 'true', search: '?syncCloud=1' }),
      false
    );

    const startupRes = await syncPublishedCatalogAdditionsOnStartup({
      envFlag: 'true',
      search: '?syncCloud=1',
      forceRefresh: true,
      httpFetch: countingFetch,
    });
    assert.equal(fetchCalls, 0);
    // Preserved local cached additions without deleting localStorage or revalidating
    assert.equal(startupRes.sets.length, 1);
    assert.equal(startupRes.cards[0].id, 'bs77-001');
    assert.ok(localStorage.getItem('bsdatabase_published_catalog_cache_v1'));

    const directRes = await fetchPublishedCatalogAdditions({
      forceRefresh: true,
      httpFetch: countingFetch,
      fetchImpl: async () => {
        customFetchImplCalls++;
        return { sets: [], cards: [] };
      },
    });
    assert.equal(fetchCalls, 0);
    assert.equal(customFetchImplCalls, 0);
    assert.equal(directRes.sets.length, 1);
    assert.equal(directRes.cards[0].id, 'bs77-001');

    // Also verify fresh browser session with empty localStorage returns empty additions & 0 calls
    invalidatePublishedCatalogCache();
    localStorage.removeItem('bsdatabase_cloud_catalog_sync_enabled_v1');
    const freshRes = await syncPublishedCatalogAdditionsOnStartup({
      envFlag: 'true',
      search: '?syncCloud=1',
      httpFetch: countingFetch,
    });
    assert.equal(fetchCalls, 0);
    assert.deepEqual(freshRes, { sets: [], cards: [] });
  });

  test('blocks server published catalog Firestore reads & cache invalidation endpoint even with forceRefresh=true while preserving cached disk snapshots', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsdb-r7-cache-'));
    tempDirs.push(tmpDir);
    const cacheFilePath = path.join(tmpDir, 'published-catalog-cache.json');

    let metaCalls = 0;
    let deltaCalls = 0;
    let fullCalls = 0;

    // 1. Cold start under freeze triggers ZERO Firestore queries
    const coldFeed = await getPublishedCatalogFeed({
      cacheFilePath,
      forceRefresh: true,
      fetchMetadataFn: async () => {
        metaCalls++;
        return null;
      },
      fetchDeltaFn: async () => {
        deltaCalls++;
        return null;
      },
      fetchFullFn: async () => {
        fullCalls++;
        return { sets: [], cards: [] };
      },
    });
    assert.equal(metaCalls, 0);
    assert.equal(deltaCalls, 0);
    assert.equal(fullCalls, 0);
    assert.equal(coldFeed.firestoreReadOperations, 0);
    assert.equal(coldFeed.cacheStatus, 'COOLDOWN');
    assert.equal(coldFeed.lastError, FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE);
    assert.equal(fs.existsSync(cacheFilePath), false);

    // 2. Existing disk snapshot is preserved cleanly (even if expired) without querying Firestore
    fs.writeFileSync(
      cacheFilePath,
      JSON.stringify({
        version: 1,
        projectId: 'totemic-day-3xq1s',
        databaseId: 'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0',
        cachedAtMs: 1000,
        cachedAtIso: new Date(1000).toISOString(),
        expiresAtMs: 2000, // expired
        staleUntilMs: 3000,
        revision: 'rev-existing',
        etag: '"bsdb-rev-existing"',
        watermarkIso: '2026-12-01T00:00:00.000Z',
        sets: [makeSet('BS76')],
        cards: [makeCard('bs76-001', 'BS76')],
        quotaCooldownUntilMs: 0,
        lastError: null,
      })
    );
    resetPublishedCatalogServerCacheForTests();
    const warmPausedFeed = await getPublishedCatalogFeed({
      cacheFilePath,
      forceRefresh: true,
      fetchMetadataFn: async () => {
        metaCalls++;
        return null;
      },
      fetchDeltaFn: async () => {
        deltaCalls++;
        return null;
      },
      fetchFullFn: async () => {
        fullCalls++;
        return { sets: [], cards: [] };
      },
    });
    assert.equal(metaCalls, 0);
    assert.equal(deltaCalls, 0);
    assert.equal(fullCalls, 0);
    assert.equal(warmPausedFeed.firestoreReadOperations, 0);
    assert.equal(warmPausedFeed.sets.length, 1);
    assert.equal(warmPausedFeed.cards[0].id, 'bs76-001');

    // 3. Express HTTP server routes (/api/catalog/published & /api/admin/catalog/published-cache/invalidate)
    const emptyCacheFilePath = path.join(tmpDir, 'empty-published-cache.json');
    const app = await createServerApp({
      includeStaticOrVite: false,
      adminMiddleware: (_req, _res, next) => next(),
      publishedCatalogOptions: {
        cacheFilePath: emptyCacheFilePath,
        fetchFullFn: async () => {
          fullCalls++;
          return { sets: [], cards: [] };
        },
      },
    });
    const server = app.listen(0);
    const port = (server.address() as AddressInfo).port;
    try {
      const pubRes = await fetch(`http://127.0.0.1:${port}/api/catalog/published`);
      assert.equal(pubRes.status, 200);
      assert.equal(pubRes.headers.get('cache-control'), 'no-store');
      assert.equal(pubRes.headers.get('x-bsdatabase-catalog-cache'), 'COOLDOWN');
      const pubBody = (await pubRes.json()) as { sets: unknown[]; cards: unknown[] };
      assert.deepEqual(pubBody.sets, []);
      assert.deepEqual(pubBody.cards, []);
      assert.equal(fullCalls, 0);

      const invRes = await fetch(
        `http://127.0.0.1:${port}/api/admin/catalog/published-cache/invalidate`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer mock-admin-token',
          },
          body: JSON.stringify({ refresh: true }),
        }
      );
      assert.equal(invRes.status, 503);
      const invBody = (await invRes.json()) as { ok: boolean; paused: boolean; error: string };
      assert.equal(invBody.ok, false);
      assert.equal(invBody.paused, true);
      assert.equal(invBody.error, FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE);
      assert.equal(fullCalls, 0);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('prevents all Admin catalog Firestore operations (publish, full backup, targeted backup, rollback, validation sync/fetch, connectivity probe) before any Firestore calls', async () => {
    let adapterCalls = 0;
    const forbiddenPublishAdapter: PublishCatalogFirestoreAdapter = {
      fetchByIds: async () => {
        adapterCalls++;
        throw new Error('Must not call fetchByIds');
      },
      commitWriteBatch: async () => {
        adapterCalls++;
        throw new Error('Must not call commitWriteBatch');
      },
      writeSingleWithExistenceCheck: async () => {
        adapterCalls++;
        throw new Error('Must not call writeSingleWithExistenceCheck');
      },
    };
    const forbiddenBackupAdapter: FirestoreBackupRollbackAdapter = {
      readCollection: async () => {
        adapterCalls++;
        throw new Error('Must not call readCollection');
      },
      fetchByIds: async () => {
        adapterCalls++;
        throw new Error('Must not call fetchByIds');
      },
      getDocument: async () => {
        adapterCalls++;
        throw new Error('Must not call getDocument');
      },
      commitOperations: async () => {
        adapterCalls++;
        throw new Error('Must not call commitOperations');
      },
      runInTransaction: async () => {
        adapterCalls++;
        throw new Error('Must not call runInTransaction');
      },
    };

    const set = makeSet('BS77');
    const card = makeCard('bs77-001', 'BS77');
    const adminUser = makeAdminUser();
    const dummyBundle = await buildCatalogBackupBundle({
      backupMode: 'full',
      projectId: 'totemic-day-3xq1s',
      databaseId: 'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0',
      source: 'firestore',
      exportedByUid: adminUser.uid,
      exportedByEmail: adminUser.email,
      catalogSets: [],
      catalogCards: [],
      catalogSetsState: { complete: true, expectedCount: 0 },
      catalogCardsState: { complete: true, expectedCount: 0 },
    });
    const dummyBatch: CatalogImportBatchRecord = {
      batchId: 'batch-r7-1',
      initiatedByUid: adminUser.uid,
      projectId: 'totemic-day-3xq1s',
      databaseId: 'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0',
      createdAt: new Date().toISOString(),
      status: 'committed',
      backupId: dummyBundle.backupId,
      backupSha256: dummyBundle.manifest.payloadSha256,
      createdCardIds: ['bs77-001'],
      updatedCardIds: [],
      createdSetCodes: ['BS77'],
      updatedSetCodes: [],
    };

    await assert.rejects(
      () =>
        publishCatalogAdditionsToFirestore(adminUser.uid, [set], [card], {
          backupId: dummyBundle.backupId,
          backupSha256: dummyBundle.manifest.payloadSha256,
          verifiedBackupBundle: dummyBundle,
          idbPersisted: true,
          adapter: forbiddenPublishAdapter,
        }),
      (err: Error) => err.message === FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE
    );

    await assert.rejects(
      () =>
        exportCatalogBackupFromFirestore(adminUser, {
          adapter: forbiddenBackupAdapter,
        }),
      (err: Error) => err.message === FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE
    );

    await assert.rejects(
      () =>
        exportTargetedCatalogBackupFromFirestore(
          adminUser,
          { sets: [set], cards: [card] },
          { adapter: forbiddenBackupAdapter }
        ),
      (err: Error) => err.message === FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE
    );

    const audits: Array<{ status: string; reason?: string }> = [];
    await assert.rejects(
      () =>
        rollbackCatalogBatchInFirestore({
          adminUser,
          batchManifest: dummyBatch,
          requestedCardIds: ['bs77-001'],
          requestedSetCodes: ['BS77'],
          backup: dummyBundle,
          confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
          confirmationBatchId: dummyBatch.batchId,
          adapter: forbiddenBackupAdapter,
          onAuditRecord: (rec) => {
            audits.push(rec);
          },
        }),
      (err: Error) => err.message === FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE
    );
    assert.equal(audits.length, 1);
    assert.equal(audits[0].status, 'rejected');
    assert.equal(audits[0].reason, FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE);

    const valSyncRes = await syncValidationRecordsToFirestore([
      {
        mappingKey: 'bs77-001',
        cardId: 'bs77-001',
        cardName: 'Card bs77-001',
        cardNumber: 'BS77-001',
        setCode: 'BS77',
        mappingType: 'direct_url',
        originalUrl: 'https://example.com/card.jpg',
        wikiTitle: '',
        fileName: '',
        status: 'healthy',
        httpStatus: 200,
        finalUrl: 'https://example.com/card.jpg',
        lastCheckedAt: new Date().toISOString(),
        lastSuccessAt: new Date().toISOString(),
        consecutiveFailures: 0,
        failureReason: '',
        lastCycleId: 'cycle-1',
      },
    ]);
    assert.equal(valSyncRes.syncedCount, 0);
    assert.equal(valSyncRes.failedKeys[0]?.error, FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE);

    const fetchedValidation = await fetchValidationRecordsFromFirestore();
    assert.deepEqual(fetchedValidation, []);

    let probeCalled = 0;
    const diagRes = await runFirestoreConnectivityDiagnostic(async () => {
      probeCalled++;
      return {};
    });
    assert.equal(probeCalled, 0);
    assert.equal(diagRes.status, 'paused');
    assert.equal(diagRes.message, FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE);
    assert.equal(adapterCalls, 0);
  });

  test('Admin UI renders paused message and preserves static catalog & user-owned cloud deck sync', async () => {
    const adminSectionSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/AdminCatalogSection.tsx'),
      'utf8'
    );
    assert.match(adminSectionSrc, /FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE/);
    assert.match(adminSectionSrc, /firestore-catalog-sync-paused-banner/);

    // Static catalog public/cards.json stays intact
    const raw = fs.readFileSync(path.resolve(process.cwd(), 'public/cards.json'), 'utf8');
    const parsed = JSON.parse(raw) as { cards: BattleSpiritsCard[]; sets: ProductSet[] };
    assert.ok(parsed.cards.length >= 2353);
    assert.equal(new Set(parsed.cards.map((c) => c.id)).size, parsed.cards.length);
    assert.ok(parsed.sets.length >= 329);

    // User-owned cloud deck sync remains active while catalog sync freeze is on
    const docs = new Map<string, Record<string, unknown>>();
    const decksByUid = new Map<string, Array<{ id: string; data: Record<string, unknown> }>>([
      [
        'player-1',
        [
          {
            id: 'deck-1',
            data: {
              id: 'deck-1',
              name: 'Crimson Dragon',
              format: 'Standard',
              entries: [{ cardId: 'bs01-001', quantity: 3 }],
            },
          },
        ],
      ],
    ]);
    const userStore: CloudSyncStoreAdapter = {
      listFolders: async () => [],
      listDecks: async (uid) => decksByUid.get(uid) || [],
      getDoc: async (docPath) => {
        const d = docs.get(docPath);
        return d ? { exists: true, data: d } : { exists: false };
      },
      setDoc: async (docPath, data) => {
        docs.set(docPath, data);
      },
      updateDoc: async (docPath, data) => {
        docs.set(docPath, { ...(docs.get(docPath) || {}), ...data });
      },
    };

    const lib = await fetchUserCloudLibrary('player-1', { store: userStore, useCache: false });
    assert.equal(lib.decks.length, 1);
    assert.equal(lib.decks[0].name, 'Crimson Dragon');

    const edited: Deck = { ...lib.decks[0], name: 'Crimson Dragon Updated' };
    await syncAllDecksAndFoldersToCloud('player-1', [] as DeckFolder[], [edited], {
      store: userStore,
      useCache: true,
    });
    assert.ok(docs.has('users/player-1/decks/deck-1'));

    const mockUser = {
      uid: 'player-1',
      email: 'player@example.com',
      emailVerified: true,
      isAnonymous: false,
      getIdTokenResult: async () =>
        ({
          claims: { email: 'player@example.com', email_verified: true },
        }) as unknown as IdTokenResult,
    } as unknown as User;
    assert.equal(mockUser.uid, 'player-1');
  });
});
