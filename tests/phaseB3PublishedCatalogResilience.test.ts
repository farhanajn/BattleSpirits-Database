import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { terminate } from 'firebase/firestore';
import { db } from '../src/firebase.ts';
import { setFirestoreCatalogSyncFrozenForTests } from '../src/utils/catalogSyncFreeze.ts';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card.ts';
import { fetchPublishedCatalogAdditions, invalidatePublishedCatalogCache } from '../src/utils/catalogCloudSync.ts';
import { clearCloudQuotaCooldown } from '../src/utils/firestoreQuota.ts';
import {
  EMPTY_PUBLISHED_CATALOG_REVISION,
  getPublishedCatalogFeed,
  resetPublishedCatalogServerCacheForTests,
  type PublishedCatalogMetadata,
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
      return store.get(key) ?? null;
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
    name: `${setCode} Test Set`,
    jpName: '',
    category: 'Standard Booster',
    productType: 'Booster Set',
    releaseDate: '2026-09-01',
    formats: ['Standard', 'Eternal'],
    blockLabel: 'Standard',
    tagline: 'Test set tagline',
    featuredCardId: `${setCode.toLowerCase()}-001`,
    colors: ['Red'],
    totalCardsInSet: 1,
    wikiUrl: '',
    isNumberOnly: false,
    ...overrides,
  };
}

function makeCard(id: string, setCode: string, overrides?: Partial<BattleSpiritsCard>): BattleSpiritsCard {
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
    blockIcon: 'Block A',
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
    ...overrides,
  };
}

describe('Phase B.3 — Production Firestore Catalog Resilience Fixes', () => {
  const tempDirs: string[] = [];

  function createTempCacheFile(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsdb-phase-b3-'));
    tempDirs.push(dir);
    return path.join(dir, 'published-catalog-cache.json');
  }

  beforeEach(() => {
    const mem = createMemoryStorage();
    Object.defineProperty(globalThis, 'localStorage', { value: mem, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: createMemoryStorage(), configurable: true, writable: true });
    clearCloudQuotaCooldown();
    invalidatePublishedCatalogCache();
    resetPublishedCatalogServerCacheForTests();
  });

  before(() => {
    setFirestoreCatalogSyncFrozenForTests(false);
  });

  after(async () => {
    setFirestoreCatalogSyncFrozenForTests(null);
    resetPublishedCatalogServerCacheForTests();
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    await terminate(db).catch(() => {});
  });

  it('never emits ETag header or returns HTTP 304 on unverified empty COOLDOWN or STALE fallbacks, while preserving ETag and 304 for verified snapshots', async () => {
    const cacheFilePath = createTempCacheFile();
    let now = 1_750_000_000_000;
    let mode: 'quota' | 'transient' | 'verified_empty' | 'verified_cards' = 'quota';
    let upstreamCalls = 0;

    const app = await createServerApp({
      includeStaticOrVite: false,
      adminMiddleware: (_req, _res, next) => next(),
      publishedCatalogOptions: {
        cacheFilePath,
        ttlMs: 30 * 60 * 1000,
        nowMs: () => now,
        fetchFullFn: async () => {
          upstreamCalls++;
          if (mode === 'quota') {
            throw Object.assign(
              new Error('HTTP 429: Free daily read units per project (free tier database) exceeded'),
              { code: 'resource-exhausted' }
            );
          }
          if (mode === 'transient') {
            throw new Error('Upstream Firestore REST 503 Service Unavailable');
          }
          if (mode === 'verified_empty') {
            return { sets: [], cards: [], readOperations: 2 };
          }
          return {
            sets: [makeSet('26RBS03')],
            cards: [makeCard('26rbs03-001', '26RBS03', { name: 'Resilience Dragon' })],
            readOperations: 2,
          };
        },
      },
    });

    const server = app.listen(0);
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/catalog/published`;

    try {
      // 1. Cold start hits quota exhaustion -> COOLDOWN empty fallback with NO ETag header
      const r1 = await fetch(endpoint);
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.get('etag'), null, 'Unverified empty COOLDOWN fallback must not emit ETag header');
      assert.equal(r1.headers.get('cache-control'), 'no-store');
      assert.equal(r1.headers.get('x-bsdatabase-catalog-cache'), 'COOLDOWN');
      const b1 = (await r1.json()) as {
        sets: ProductSet[];
        cards: BattleSpiritsCard[];
        etag: string;
        stale: boolean;
        quotaCooldownActive: boolean;
        cacheStatus: string;
      };
      assert.equal(b1.sets.length, 0);
      assert.equal(b1.cards.length, 0);
      assert.equal(b1.stale, true);
      assert.equal(b1.quotaCooldownActive, true);
      assert.equal(b1.cacheStatus, 'COOLDOWN');
      assert.equal(upstreamCalls, 1);

      // Conditional requests during cooldown must NEVER return 304 (even with *, strong etag, or weak etag)
      for (const inm of [b1.etag, '*', `W/${b1.etag}`]) {
        now += 5_000;
        const condRes = await fetch(endpoint, { headers: { 'If-None-Match': inm } });
        assert.equal(condRes.status, 200, `If-None-Match=${inm} must receive HTTP 200, never 304, during empty COOLDOWN`);
        assert.equal(condRes.headers.get('etag'), null);
        assert.equal(condRes.headers.get('cache-control'), 'no-store');
        assert.equal(condRes.headers.get('x-bsdatabase-catalog-cache'), 'COOLDOWN');
        const condBody = (await condRes.json()) as { stale: boolean; quotaCooldownActive: boolean };
        assert.equal(condBody.stale, true);
        assert.equal(condBody.quotaCooldownActive, true);
      }
      assert.equal(upstreamCalls, 1, 'Quota cooldown must prevent upstream Firestore retries');

      // 2. Transient non-quota error empty fallback also omits ETag header and avoids 304
      resetPublishedCatalogServerCacheForTests(cacheFilePath);
      mode = 'transient';
      const t1 = await fetch(endpoint);
      assert.equal(t1.status, 200);
      assert.equal(t1.headers.get('etag'), null);
      assert.equal(t1.headers.get('cache-control'), 'no-store');
      assert.equal(t1.headers.get('x-bsdatabase-catalog-cache'), 'STALE');
      const t1Body = (await t1.json()) as { stale: boolean; quotaCooldownActive: boolean; etag: string };
      assert.equal(t1Body.stale, true);
      assert.equal(t1Body.quotaCooldownActive, false);

      const t2 = await fetch(endpoint, { headers: { 'If-None-Match': t1Body.etag } });
      assert.equal(t2.status, 200);
      assert.equal(t2.headers.get('etag'), null);

      // 3. Verified empty catalog MUST emit strong ETag, max-age=300, and return 304 for If-None-Match
      resetPublishedCatalogServerCacheForTests(cacheFilePath);
      mode = 'verified_empty';
      const ve1 = await fetch(endpoint);
      assert.equal(ve1.status, 200);
      const veEtag = ve1.headers.get('etag');
      assert.equal(veEtag, `"bsdb-${EMPTY_PUBLISHED_CATALOG_REVISION}"`);
      assert.match(ve1.headers.get('cache-control') || '', /public,\s*max-age=300/);
      assert.equal(ve1.headers.get('x-bsdatabase-catalog-cache'), 'MISS');
      const veBody = (await ve1.json()) as { stale: boolean; quotaCooldownActive: boolean };
      assert.equal(veBody.stale, false);
      assert.equal(veBody.quotaCooldownActive, false);

      const ve304 = await fetch(endpoint, { headers: { 'If-None-Match': veEtag! } });
      assert.equal(ve304.status, 304, 'Verified empty catalog must preserve normal 304 behavior');

      // 4. Verified non-empty catalog MUST emit ETag and return 304 for If-None-Match
      resetPublishedCatalogServerCacheForTests(cacheFilePath);
      mode = 'verified_cards';
      const vc1 = await fetch(endpoint);
      assert.equal(vc1.status, 200);
      const vcEtag = vc1.headers.get('etag');
      assert.ok(vcEtag && vcEtag.startsWith('"bsdb-'));
      assert.match(vc1.headers.get('cache-control') || '', /public,\s*max-age=300/);
      const vcBody = (await vc1.json()) as { cards: BattleSpiritsCard[]; stale: boolean };
      assert.equal(vcBody.cards.length, 1);
      assert.equal(vcBody.stale, false);

      const vc304 = await fetch(endpoint, { headers: { 'If-None-Match': vcEtag! } });
      assert.equal(vc304.status, 304);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('uses verified metadata to skip unnecessary full-catalog reads on cold start and TTL expiry while failing open on missing, stale, invalid, or unavailable metadata', async () => {
    const cacheFilePath = createTempCacheFile();
    let now = 1_750_100_000_000;
    let fullFetchCalls = 0;
    let metadataCalls = 0;
    let metadataResponse: PublishedCatalogMetadata | null = null;
    let metadataError: Error | null = null;

    let remoteSets: ProductSet[] = [];
    let remoteCards: BattleSpiritsCard[] = [];

    const fetchMetadataFn = async () => {
      metadataCalls++;
      if (metadataError) throw metadataError;
      return metadataResponse;
    };
    const fetchFullFn = async () => {
      fullFetchCalls++;
      return {
        sets: remoteSets,
        cards: remoteCards,
        watermarkIso: new Date(now).toISOString(),
        readOperations: remoteSets.length + remoteCards.length || 2,
      };
    };

    // 1. Cold start with explicitly verified empty metadata -> 1 metadata read, 0 full-catalog reads
    metadataResponse = {
      revision: EMPTY_PUBLISHED_CATALOG_REVISION,
      setsCount: 0,
      cardsCount: 0,
      hasFirestoreAdditions: false,
      verified: true,
      readOperations: 1,
    };
    const coldEmpty = await getPublishedCatalogFeed({
      cacheFilePath,
      ttlMs: 1000,
      nowMs: () => now,
      fetchMetadataFn,
      fetchFullFn,
    });
    assert.equal(metadataCalls, 1);
    assert.equal(fullFetchCalls, 0, 'Verified empty metadata should avoid full collection scans on cold start');
    assert.equal(coldEmpty.stale, false);
    assert.equal(coldEmpty.cacheStatus, 'MISS');
    assert.equal(coldEmpty.firestoreReadOperations, 1);

    // 2. Cold start with invalid/unverified metadata must NOT skip full-catalog read
    resetPublishedCatalogServerCacheForTests(cacheFilePath);
    remoteSets = [makeSet('26RBS04')];
    remoteCards = [makeCard('26rbs04-001', '26RBS04', { name: 'Firestore Addition Card' })];
    metadataResponse = {
      revision: EMPTY_PUBLISHED_CATALOG_REVISION,
      setsCount: 0,
      cardsCount: 0,
      hasFirestoreAdditions: false,
      verified: false, // unverified!
    };
    const unverifiedMetaRes = await getPublishedCatalogFeed({
      cacheFilePath,
      ttlMs: 1000,
      nowMs: () => now,
      fetchMetadataFn,
      fetchFullFn,
    });
    assert.equal(fullFetchCalls, 1, 'Unverified metadata must fall back to full query');
    assert.equal(unverifiedMetaRes.cards.length, 1);
    assert.equal(unverifiedMetaRes.cards[0].id, '26rbs04-001');

    // 3. Warm TTL-expired snapshot with unchanged verified metadata -> 1 metadata read, 0 full-catalog reads
    const currentRevision = unverifiedMetaRes.revision;
    now += 2_000;
    metadataResponse = {
      revision: currentRevision,
      setsCount: 1,
      cardsCount: 1,
      hasFirestoreAdditions: true,
      verified: true,
    };
    const warmMetaHit = await getPublishedCatalogFeed({
      cacheFilePath,
      ttlMs: 1000,
      nowMs: () => now,
      fetchMetadataFn,
      fetchFullFn,
    });
    assert.equal(fullFetchCalls, 1, 'Matching metadata revision must skip full reload after TTL expiry');
    assert.equal(warmMetaHit.cacheStatus, 'HIT');
    assert.equal(warmMetaHit.stale, false);
    assert.equal(warmMetaHit.cards.length, 1);
    assert.equal(warmMetaHit.firestoreReadOperations, 1);

    // 4. Warm TTL-expired snapshot with changed revision -> runs full fetch and discovers new Firestore-only card
    now += 2_000;
    remoteCards = [
      ...remoteCards,
      makeCard('26rbs04-002', '26RBS04', { name: 'Second Firestore Addition' }),
    ];
    metadataResponse = {
      revision: 'different-revision-hash',
      setsCount: 1,
      cardsCount: 2,
      hasFirestoreAdditions: true,
      verified: true,
    };
    const warmMetaChanged = await getPublishedCatalogFeed({
      cacheFilePath,
      ttlMs: 1000,
      nowMs: () => now,
      fetchMetadataFn,
      fetchFullFn,
    });
    assert.equal(fullFetchCalls, 2);
    assert.equal(warmMetaChanged.cards.length, 2);

    // 5. Cold start with missing (null), malformed, or unavailable (non-quota error) metadata falls back safely to full fetch
    for (const scenario of [
      () => {
        metadataError = null;
        metadataResponse = null;
      },
      () => {
        metadataError = null;
        metadataResponse = {
          revision: EMPTY_PUBLISHED_CATALOG_REVISION,
          setsCount: -1,
          cardsCount: 0,
          hasFirestoreAdditions: false,
          verified: true,
        };
      },
      () => {
        metadataError = new Error('HTTP 404: metadata document missing');
        metadataResponse = null;
      },
    ]) {
      resetPublishedCatalogServerCacheForTests(cacheFilePath);
      const prevFullCalls: number = fullFetchCalls;
      scenario();
      const res = await getPublishedCatalogFeed({
        cacheFilePath,
        ttlMs: 1000,
        nowMs: () => now,
        fetchMetadataFn,
        fetchFullFn,
      });
      assert.equal(fullFetchCalls, prevFullCalls + 1);
      assert.equal(res.cards.length, 2, 'All Firestore-only additions must stay discoverable');
    }

    // 6. Cold start when metadata claims additions exist must fetch full catalog rather than reporting empty
    resetPublishedCatalogServerCacheForTests(cacheFilePath);
    metadataError = null;
    metadataResponse = {
      revision: EMPTY_PUBLISHED_CATALOG_REVISION, // contradictory stale/mismatched revision
      setsCount: 1,
      cardsCount: 2,
      hasFirestoreAdditions: true,
      verified: true,
    };
    const prevFull: number = fullFetchCalls;
    const coldWithAdditions = await getPublishedCatalogFeed({
      cacheFilePath,
      ttlMs: 1000,
      nowMs: () => now,
      fetchMetadataFn,
      fetchFullFn,
    });
    assert.equal(fullFetchCalls, prevFull + 1);
    assert.equal(coldWithAdditions.cards.length, 2);
  });

  it('activates quota cooldown from metadata or full-fetch 429 errors, blocks retry storms, distinguishes permission errors, and preserves client localStorage cache', async () => {
    const cacheFilePath = createTempCacheFile();
    let now = 1_750_200_000_000;
    let metadataCalls = 0;
    let fullCalls = 0;

    // 1. Metadata 429 quota error triggers COOLDOWN immediately without attempting fetchFullFn
    const cooldownFeed = await getPublishedCatalogFeed({
      cacheFilePath,
      ttlMs: 1000,
      nowMs: () => now,
      fetchMetadataFn: async () => {
        metadataCalls++;
        throw Object.assign(new Error('HTTP 429: Quota limit exceeded'), {
          code: 'resource-exhausted',
        });
      },
      fetchFullFn: async () => {
        fullCalls++;
        return { sets: [], cards: [] };
      },
    });
    assert.equal(metadataCalls, 1);
    assert.equal(fullCalls, 0, 'Quota error during metadata check must not retry full collection scan');
    assert.equal(cooldownFeed.cacheStatus, 'COOLDOWN');
    assert.equal(cooldownFeed.quotaCooldownActive, true);
    assert.equal(cooldownFeed.stale, true);
    assert.ok(cooldownFeed.lastError);

    // 2. Subsequent calls during cooldown do NOT bypass cooldown or retry Firestore
    now += 120_000;
    const retryBlocked = await getPublishedCatalogFeed({
      cacheFilePath,
      ttlMs: 1000,
      nowMs: () => now,
      fetchMetadataFn: async () => {
        metadataCalls++;
        return null;
      },
      fetchFullFn: async () => {
        fullCalls++;
        return { sets: [], cards: [] };
      },
    });
    assert.equal(metadataCalls, 1);
    assert.equal(fullCalls, 0);
    assert.equal(retryBlocked.cacheStatus, 'COOLDOWN');
    assert.equal(retryBlocked.quotaCooldownActive, true);

    // 3. Permission / config errors remain distinguishable from quota exhaustion (STALE, quotaCooldownActive=false)
    resetPublishedCatalogServerCacheForTests(cacheFilePath);
    const permRes = await getPublishedCatalogFeed({
      cacheFilePath,
      ttlMs: 1000,
      nowMs: () => now,
      fetchFullFn: async () => {
        throw new Error('Firestore REST error (403) on catalogSets: Missing or insufficient permissions');
      },
    });
    assert.equal(permRes.cacheStatus, 'STALE');
    assert.equal(permRes.quotaCooldownActive, false);
    assert.equal(permRes.stale, true);

    // 4. Client preserves existing valid localStorage catalog when server returns unverified empty COOLDOWN without ETag header
    const app = await createServerApp({
      includeStaticOrVite: false,
      adminMiddleware: (_req, _res, next) => next(),
      publishedCatalogOptions: {
        cacheFilePath,
        ttlMs: 1000,
        nowMs: () => now,
        fetchFullFn: async () => {
          throw Object.assign(new Error('Free daily read units per project exceeded'), {
            code: 'resource-exhausted',
          });
        },
      },
    });
    resetPublishedCatalogServerCacheForTests(cacheFilePath);
    const server = app.listen(0);
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/catalog/published`;

    try {
      localStorage.setItem(
        'bsdatabase_published_catalog_cache_v1',
        JSON.stringify({
          fetchedAt: now - 60 * 60 * 1000,
          etag: '"bsdb-valid-prev"',
          revision: 'valid-prev',
          sets: [makeSet('BS75')],
          cards: [makeCard('bs75-001', 'BS75', { name: 'Preserved Star Card' })],
        })
      );
      const clientRes = await fetchPublishedCatalogAdditions({ endpoint, httpFetch: fetch });
      assert.equal(clientRes.sets.length, 1);
      assert.equal(clientRes.cards.length, 1);
      assert.equal(clientRes.cards[0].id, 'bs75-001');
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
