import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { terminate } from 'firebase/firestore';
import { db, runFirestoreConnectivityDiagnostic } from '../src/firebase.ts';
import { setFirestoreCatalogSyncFrozenForTests } from '../src/utils/catalogSyncFreeze.ts';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card.ts';
import { clearCloudQuotaCooldown, markCloudQuotaExhausted } from '../src/utils/firestoreQuota.ts';
import {
  createCatalogCloudSyncSessionCache,
  fetchPublishedCatalogAdditions,
  invalidatePublishedCatalogCache,
  publishCatalogAdditionsToFirestore,
  type PublishCatalogFirestoreAdapter,
  type PublishCatalogFirestoreWriteOp,
} from '../src/utils/catalogCloudSync.ts';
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

function createTargetedFirestoreAdapter(initial?: {
  catalogSets?: Record<string, Record<string, unknown>>;
  catalogCards?: Record<string, Record<string, unknown>>;
}): {
  adapter: PublishCatalogFirestoreAdapter;
  setsStore: Map<string, Record<string, unknown>>;
  cardsStore: Map<string, Record<string, unknown>>;
  fetchByIdsCalls: Array<{ collectionName: 'catalogSets' | 'catalogCards'; ids: string[] }>;
  writeBatchCalls: PublishCatalogFirestoreWriteOp[][];
  failNextFetchError?: Error;
} {
  const setsStore = new Map<string, Record<string, unknown>>();
  for (const [k, v] of Object.entries(initial?.catalogSets || {})) {
    setsStore.set(k, structuredClone(v));
  }
  const cardsStore = new Map<string, Record<string, unknown>>();
  for (const [k, v] of Object.entries(initial?.catalogCards || {})) {
    cardsStore.set(k, structuredClone(v));
  }

  const state: {
    adapter: PublishCatalogFirestoreAdapter;
    setsStore: Map<string, Record<string, unknown>>;
    cardsStore: Map<string, Record<string, unknown>>;
    fetchByIdsCalls: Array<{ collectionName: 'catalogSets' | 'catalogCards'; ids: string[] }>;
    writeBatchCalls: PublishCatalogFirestoreWriteOp[][];
    failNextFetchError?: Error;
  } = {
    setsStore,
    cardsStore,
    fetchByIdsCalls: [],
    writeBatchCalls: [],
    failNextFetchError: undefined,
    adapter: {
      fetchByIds: async (collectionName, ids) => {
        if (state.failNextFetchError) {
          const err = state.failNextFetchError;
          state.failNextFetchError = undefined;
          throw err;
        }
        state.fetchByIdsCalls.push({ collectionName, ids: [...ids] });
        const store = collectionName === 'catalogSets' ? setsStore : cardsStore;
        const found = new Map<string, Record<string, unknown>>();
        for (const id of ids) {
          const docVal = store.get(id);
          if (docVal) found.set(id, structuredClone(docVal));
        }
        return {
          found,
          readOperations: Math.max(1, found.size),
        };
      },
      commitWriteBatch: async (ops) => {
        state.writeBatchCalls.push(structuredClone(ops));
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
    },
  };

  return state;
}

describe('Priority Firestore Read Optimizations Suite', () => {
  const tmpDirs: string[] = [];

  const createTempCacheFile = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsdatabase-pub-cache-'));
    tmpDirs.push(dir);
    return path.join(dir, 'published-catalog-cache.json');
  };

  before(() => {
    setFirestoreCatalogSyncFrozenForTests(false);
  });

  beforeEach(() => {
    (globalThis as Record<string, unknown>).localStorage = createMemoryStorage();
    (globalThis as Record<string, unknown>).sessionStorage = createMemoryStorage();
    clearCloudQuotaCooldown();
    invalidatePublishedCatalogCache();
    resetPublishedCatalogServerCacheForTests();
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

  it('routes anonymous visitor requests through server-cached HTTP feed with single-flight coalescing, ETag/304, SWR, and disk recovery', async () => {
    const cacheFilePath = createTempCacheFile();
    let currentClock = 1_700_000_000_000;
    let upstreamFetchCalls = 0;

    let initialSets: ProductSet[] = [makeSet('26RBS02')];
    let initialCards: BattleSpiritsCard[] = [
      makeCard('26rbs02-001', '26RBS02'),
      makeCard('26rbs02-002', '26RBS02'),
    ];

    const app = await createServerApp({
      includeStaticOrVite: false,
      adminMiddleware: (_req, _res, next) => next(),
      publishedCatalogOptions: {
        cacheFilePath,
        ttlMs: 30 * 60 * 1000,
        nowMs: () => currentClock,
        fetchFullFn: async () => {
          upstreamFetchCalls++;
          await new Promise((r) => setTimeout(r, 15));
          return {
            sets: initialSets,
            cards: initialCards,
            watermarkIso: new Date(currentClock).toISOString(),
            readOperations: initialSets.length + initialCards.length,
          };
        },
      },
    });

    const server = app.listen(0);
    const port = (server.address() as AddressInfo).port;
    const endpoint = `http://127.0.0.1:${port}/api/catalog/published`;

    try {
      // 1. Concurrent cold visitors coalesce into 1 upstream Firestore read cycle
      const concurrentResponses = await Promise.all(
        Array.from({ length: 10 }, () => fetch(endpoint))
      );
      assert.equal(upstreamFetchCalls, 1);
      for (const res of concurrentResponses) {
        assert.equal(res.status, 200);
        assert.match(res.headers.get('cache-control') || '', /public,\s*max-age=\d+,\s*stale-while-revalidate=\d+/);
        const body = (await res.json()) as { sets: ProductSet[]; cards: BattleSpiritsCard[]; etag: string };
        assert.equal(body.sets.length, 1);
        assert.equal(body.cards.length, 2);
      }

      // 2. Client fetchPublishedCatalogAdditions caches locally and uses ETag / 304 on forceRefresh
      const clientRes1 = await fetchPublishedCatalogAdditions({ endpoint, httpFetch: fetch });
      assert.equal(clientRes1.sets.length, 1);
      assert.equal(clientRes1.cards.length, 2);
      assert.equal(upstreamFetchCalls, 1);

      const storedRaw = localStorage.getItem('bsdatabase_published_catalog_cache_v1');
      assert.ok(storedRaw);
      const stored = JSON.parse(storedRaw) as { etag?: string; revision?: string };
      assert.ok(stored.etag);
      assert.ok(stored.revision);

      // Direct HTTP conditional request returns 304 Not Modified with zero Firestore reads
      const conditionalRes = await fetch(endpoint, {
        headers: { 'If-None-Match': stored.etag! },
      });
      assert.equal(conditionalRes.status, 304);
      assert.equal(upstreamFetchCalls, 1);

      // Incremental revision check returns lightweight unchanged payload with zero Firestore reads
      const revRes = await fetch(`${endpoint}?sinceRevision=${encodeURIComponent(stored.revision!)}`);
      assert.equal(revRes.status, 200);
      const revJson = (await revRes.json()) as { unchanged?: boolean; cardsCount?: number };
      assert.equal(revJson.unchanged, true);
      assert.equal(revJson.cardsCount, 2);
      assert.equal(upstreamFetchCalls, 1);

      // Simulate cold Cloud Run instance restart (clear in-memory cache ONLY, keep disk snapshot!)
      memoryResetOnly(cacheFilePath, false);
      const warmDiskFeed = await getPublishedCatalogFeed({
        cacheFilePath,
        ttlMs: 30 * 60 * 1000,
        nowMs: () => currentClock + 60_000,
        fetchFullFn: async () => {
          upstreamFetchCalls++;
          return { sets: [], cards: [] };
        },
      });
      assert.equal(warmDiskFeed.source, 'disk');
      assert.equal(warmDiskFeed.cards.length, 2);
      assert.equal(upstreamFetchCalls, 1);

      // 3. Cache expiration triggers refresh & incremental delta support merges newly added card
      currentClock += 31 * 60 * 1000;
      const newCard = makeCard('26rbs02-003', '26RBS02');
      let deltaCalls = 0;
      const refreshed = await getPublishedCatalogFeed({
        cacheFilePath,
        ttlMs: 30 * 60 * 1000,
        nowMs: () => currentClock,
        fetchDeltaFn: async () => {
          deltaCalls++;
          return {
            upsertSets: [],
            upsertCards: [newCard],
            watermarkIso: new Date(currentClock).toISOString(),
            readOperations: 1,
          };
        },
        fetchFullFn: async () => {
          upstreamFetchCalls++;
          return { sets: initialSets, cards: [...initialCards, newCard] };
        },
      });
      assert.equal(deltaCalls, 1);
      assert.equal(upstreamFetchCalls, 1, 'Incremental delta should avoid full-collection reload');
      assert.equal(refreshed.cacheStatus, 'DELTA');
      assert.equal(refreshed.cards.length, 3);

      // 4. Admin incremental invalidation surfaces newly published addition immediately without full scan
      const addedCard4 = makeCard('26rbs02-004', '26RBS02');
      const invHttpRes = await fetch(`http://127.0.0.1:${port}/api/admin/catalog/published-cache/invalidate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ upsertCards: [addedCard4] }),
      });
      assert.equal(invHttpRes.status, 200);
      const clientAfterPublish = await fetchPublishedCatalogAdditions({
        forceRefresh: true,
        endpoint,
        httpFetch: fetch,
      });
      assert.equal(clientAfterPublish.cards.length, 4);
      assert.ok(clientAfterPublish.cards.some((c) => c.id === '26rbs02-004'));
    } finally {
      server.close();
    }
  });

  it('serves stale cached catalog during Firestore quota cooldown without repeated upstream retries', async () => {
    const cacheFilePath = createTempCacheFile();
    let now = 1_700_000_000_000;
    let upstreamCalls = 0;

    const first = await getPublishedCatalogFeed({
      cacheFilePath,
      ttlMs: 1000,
      nowMs: () => now,
      fetchFullFn: async () => {
        upstreamCalls++;
        return {
          sets: [makeSet('BS74')],
          cards: [makeCard('bs74-001', 'BS74')],
        };
      },
    });
    assert.equal(first.cards.length, 1);
    assert.equal(upstreamCalls, 1);

    // Expire cache and trigger quota exhaustion
    now += 5000;
    const quotaFallback = await getPublishedCatalogFeed({
      cacheFilePath,
      ttlMs: 1000,
      nowMs: () => now,
      fetchFullFn: async () => {
        upstreamCalls++;
        throw Object.assign(new Error('Free daily read units per project exceeded'), {
          code: 'resource-exhausted',
        });
      },
    });
    assert.equal(upstreamCalls, 2);
    assert.equal(quotaFallback.cacheStatus, 'COOLDOWN');
    assert.equal(quotaFallback.quotaCooldownActive, true);
    assert.equal(quotaFallback.stale, true);
    assert.equal(quotaFallback.cards.length, 1);

    // Subsequent calls during cooldown must NOT hit upstream Firestore at all
    now += 10_000;
    for (let i = 0; i < 5; i++) {
      const duringCooldown = await getPublishedCatalogFeed({
        cacheFilePath,
        ttlMs: 1000,
        nowMs: () => now,
        fetchFullFn: async () => {
          upstreamCalls++;
          return { sets: [], cards: [] };
        },
      });
      assert.equal(duringCooldown.quotaCooldownActive, true);
      assert.equal(duringCooldown.cards.length, 1);
      assert.equal(duringCooldown.firestoreReadOperations, 0);
    }
    assert.equal(upstreamCalls, 2);
  });

  it('admin publish uses targeted ID queries only, reuses session cache across multi-batch imports, and preserves existing records & collisions', async () => {
    const existingSet = {
      setCode: '26RBS02',
      name: '26RBS02 Existing Curated Name',
      jpName: '',
      category: 'Standard Booster',
      productType: 'Booster Set',
      releaseDate: '2026-08-01',
      formats: ['Standard', 'Eternal'],
      colors: ['Red'],
      totalCardsInSet: 10,
      discoveredCount: 10,
      isPublished: true,
    };
    const existingCardPayload = makeCard('26rbs02-001', '26RBS02', { name: 'Existing Preserved Dragon' });
    const existingCards: Record<string, Record<string, unknown>> = {
      '26rbs02-001': {
        id: '26rbs02-001',
        cardNumber: '26RBS02-001',
        name: 'Existing Preserved Dragon',
        setCode: '26RBS02',
        restriction: 'Unlimited',
        cost: 3,
        missingArtwork: false,
        isPublished: true,
        payloadJson: JSON.stringify(existingCardPayload),
      },
    };
    // Populate 200 unrelated cards in Firestore store that should NEVER be read during targeted batch sync
    for (let i = 1; i <= 200; i++) {
      const unrelatedId = `bs01-${String(i).padStart(3, '0')}`;
      existingCards[unrelatedId] = {
        id: unrelatedId,
        cardNumber: unrelatedId.toUpperCase(),
        name: `Unrelated Card ${i}`,
        setCode: 'BS01',
        isPublished: true,
      };
    }

    const { adapter, setsStore, cardsStore, fetchByIdsCalls } = createTargetedFirestoreAdapter({
      catalogSets: { '26RBS02': existingSet },
      catalogCards: existingCards,
    });

    const sessionCache = createCatalogCloudSyncSessionCache();
    let invalidatedCount = 0;

    const testBackupSha = 'a'.repeat(64);
    const testBackupScope = {
      targetSetCodes: ['26RBS02'],
      inspectedSetIds: ['26RBS02'],
      inspectedCardIds: ['26rbs02-001', '26rbs02-002', '26rbs02-003', '26rbs02-004'],
    };

    // Batch 1: incoming set 26RBS02 + 1 existing card + 1 colliding card + 2 new cards
    const batch1Cards = [
      makeCard('26rbs02-001', '26RBS02', { name: 'Existing Preserved Dragon' }),
      makeCard('26rbs02-001', '26RBS02', { cardNumber: 'COLLISION-999' }), // deduplicated to first safeId, let's test direct collision below
      makeCard('26rbs02-002', '26RBS02'),
      makeCard('26rbs02-003', '26RBS02'),
    ];
    const res1 = await publishCatalogAdditionsToFirestore(
      'admin-uid-1',
      [makeSet('26RBS02')],
      batch1Cards,
      {
        sessionCache,
        skipExistingOverwrite: true,
        backupId: 'backup-test-1',
        backupSha256: testBackupSha,
        expectedBackupScope: testBackupScope,
        adapter,
        invalidateServerCache: () => {
          invalidatedCount++;
        },
      }
    );

    // Must ONLY have queried the targeted setCode ('26RBS02') and targeted cardIds, NEVER the 200 unrelated BS01 docs
    assert.deepEqual(
      fetchByIdsCalls.map((c) => c.collectionName),
      ['catalogSets', 'catalogCards']
    );
    assert.deepEqual(fetchByIdsCalls[0].ids, ['26RBS02']);
    assert.deepEqual(fetchByIdsCalls[1].ids, ['26rbs02-001', '26rbs02-002', '26rbs02-003']);

    // Existing set & existing card 26rbs02-001 are preserved untouched
    assert.deepEqual(res1.skippedExistingSetCodes, ['26RBS02']);
    assert.deepEqual(res1.skippedExistingCardIds, ['26rbs02-001']);
    assert.equal(res1.pushedSets, 0);
    assert.equal(res1.pushedCards, 2);
    assert.deepEqual(res1.batchManifest?.createdCardIds, ['26rbs02-002', '26rbs02-003']);
    assert.equal(res1.batchManifest?.backupId, 'backup-test-1');
    assert.equal(res1.batchManifest?.backupSha256, testBackupSha);
    assert.equal(invalidatedCount, 1);
    assert.equal(cardsStore.get('26rbs02-001')?.name, 'Existing Preserved Dragon');
    assert.equal(setsStore.get('26RBS02')?.name, '26RBS02 Existing Curated Name');

    // Batch 2 (same session): includes 26RBS02 again + previously created 26rbs02-002 + brand new 26rbs02-004
    const res2 = await publishCatalogAdditionsToFirestore(
      'admin-uid-1',
      [makeSet('26RBS02')],
      [makeCard('26rbs02-002', '26RBS02'), makeCard('26rbs02-004', '26RBS02')],
      {
        sessionCache,
        skipExistingOverwrite: true,
        backupId: 'backup-test-1',
        backupSha256: testBackupSha,
        expectedBackupScope: testBackupScope,
        adapter,
      }
    );
    // Session cache skips catalogSets lookup AND skips 26rbs02-002 lookup!
    assert.equal(fetchByIdsCalls.length, 3);
    assert.deepEqual(fetchByIdsCalls[2], {
      collectionName: 'catalogCards',
      ids: ['26rbs02-004'],
    });
    assert.equal(res2.pushedCards, 1);
    assert.deepEqual(res2.batchManifest?.createdCardIds, ['26rbs02-004']);

    // Idempotent re-run of Batch 2 with new session skips unchanged card cleanly
    const resIdempotent = await publishCatalogAdditionsToFirestore(
      'admin-uid-1',
      [makeSet('26RBS02')],
      [makeCard('26rbs02-004', '26RBS02')],
      {
        skipExistingOverwrite: false,
        backupId: 'backup-test-1',
        backupSha256: testBackupSha,
        expectedBackupScope: testBackupScope,
        adapter,
      }
    );
    assert.equal(resIdempotent.pushedCards, 0);
    assert.equal(resIdempotent.skippedUnchangedCards, 1);

    // Collision guard: different cardNumber sharing existing safeId fails cleanly without overwriting
    const collisionRes = await publishCatalogAdditionsToFirestore(
      'admin-uid-1',
      [],
      [makeCard('26rbs02-001', '26RBS02', { cardNumber: 'DIFFERENT-NUM-99' })],
      {
        skipExistingOverwrite: false,
        backupId: 'backup-test-1',
        backupSha256: testBackupSha,
        expectedBackupScope: testBackupScope,
        adapter,
      }
    );
    assert.deepEqual(collisionRes.collisionCardIds, ['26rbs02-001']);
    assert.equal(collisionRes.pushedCards, 0);
    assert.equal(cardsStore.get('26rbs02-001')?.name, 'Existing Preserved Dragon');

    // Lookup failure guard: never falls back to blind batch.set overwriting existing docs
    const failState = createTargetedFirestoreAdapter({ catalogCards: existingCards });
    failState.failNextFetchError = new Error('Transient read error');
    const lookupErrRes = await publishCatalogAdditionsToFirestore(
      'admin-uid-1',
      [],
      [makeCard('26rbs02-001', '26RBS02')],
      {
        backupId: 'backup-test-1',
        backupSha256: testBackupSha,
        expectedBackupScope: testBackupScope,
        adapter: failState.adapter,
      }
    );
    assert.equal(lookupErrRes.pushedCards, 0);
    assert.equal(failState.writeBatchCalls.length, 0);
    assert.equal(lookupErrRes.failedCards.length, 1);
  });

  it('removes automatic startup Firestore probe and provides on-demand admin diagnostic without retry loops', async () => {
    const firebaseSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/firebase.ts'), 'utf8');
    const adminSectionSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/AdminCatalogSection.tsx'),
      'utf8'
    );

    assert.equal(
      /setTimeout[\s\S]*testConnection\s*\(/m.test(firebaseSrc),
      false,
      'src/firebase.ts must not schedule automatic startup testConnection() probe'
    );
    assert.equal(
      /\btestConnection\s*\(\s*\)\s*;/.test(firebaseSrc),
      false,
      'src/firebase.ts must not auto-invoke testConnection() on load'
    );
    assert.match(
      adminSectionSrc,
      /Test Firestore Connection/,
      'AdminCatalogSection must expose an explicit on-demand Firestore connection diagnostic button'
    );

    // On-demand connected check invokes probe exactly once
    let probeCalls = 0;
    const okRes = await runFirestoreConnectivityDiagnostic(async () => {
      probeCalls++;
    });
    assert.equal(probeCalls, 1);
    assert.equal(okRes.status, 'connected');

    // Quota error triggers quota_exceeded and sets cooldown without retrying
    const quotaRes = await runFirestoreConnectivityDiagnostic(async () => {
      probeCalls++;
      throw Object.assign(new Error('Free daily read units exceeded'), {
        code: 'resource-exhausted',
      });
    });
    assert.equal(probeCalls, 2);
    assert.equal(quotaRes.status, 'quota_exceeded');

    // Subsequent call during cooldown skips Firestore probe completely (0 probes)
    const cooldownSkipped = await runFirestoreConnectivityDiagnostic(async () => {
      probeCalls++;
    });
    assert.equal(probeCalls, 2);
    assert.equal(cooldownSkipped.status, 'quota_exceeded');
  });
});

function memoryResetOnly(cacheFilePath: string, deleteFile: boolean): void {
  if (deleteFile) {
    resetPublishedCatalogServerCacheForTests(cacheFilePath);
    return;
  }
  const diskBackup = fs.readFileSync(cacheFilePath, 'utf8');
  resetPublishedCatalogServerCacheForTests(cacheFilePath);
  fs.mkdirSync(path.dirname(cacheFilePath), { recursive: true });
  fs.writeFileSync(cacheFilePath, diskBackup, 'utf8');
}
