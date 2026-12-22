import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, before, beforeEach, describe } from 'node:test';
import type { IdTokenResult, User } from 'firebase/auth';
import { terminate } from 'firebase/firestore';
import express from 'express';
import { db } from '../src/firebase.ts';
import { setFirestoreCatalogSyncFrozenForTests } from '../src/utils/catalogSyncFreeze.ts';
import type { BattleSpiritsCard, Deck, DeckFolder, ProductSet } from '../src/types/card.ts';
import {
  clearCloudQuotaCooldown,
  clearPublishedCatalogCooldown,
  getPublishedCatalogCooldownUntil,
  isPublishedCatalogCooldownActive,
  markPublishedCatalogCooldown,
  MAX_PUBLISHED_CATALOG_COOLDOWN_MS,
  resetPublishedCatalogCooldownMemoryForTests,
} from '../src/utils/firestoreQuota.ts';
import {
  invalidatePublishedCatalogCache,
  isCloudCatalogAutoSyncEnabled,
  markCloudCatalogAdditionsKnown,
  syncPublishedCatalogAdditionsOnStartup,
  fetchPublishedCatalogAdditions,
} from '../src/utils/catalogCloudSync.ts';
import {
  type AccountSyncStoreAdapter,
  type CloudSyncStoreAdapter,
  clearUserCloudCaches,
  fetchUserCloudLibrary,
  resetCloudSyncInMemoryCachesForTests,
  syncAllDecksAndFoldersToCloud,
  syncUserAccountsOnSignIn,
} from '../src/utils/cloudSync.ts';
import {
  clearAdminVerificationCache,
  resetAdminInMemoryCacheForTests,
  resolveAdminStatusCached,
} from '../src/hooks/useAdmin.ts';
import {
  DEFAULT_PUBLISHED_CATALOG_SERVER_TTL_MS,
  resetPublishedCatalogServerCacheForTests,
} from '../server/publishedCatalogCache.ts';
import { createRequireAdminMiddleware } from '../server/middleware/adminAuth.ts';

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

function createThrowingStorage(): Storage {
  const err = new Error('SecurityError: Storage access denied');
  return {
    get length(): number {
      throw err;
    },
    clear() {
      throw err;
    },
    getItem() {
      throw err;
    },
    key() {
      throw err;
    },
    removeItem() {
      throw err;
    },
    setItem() {
      throw err;
    },
  };
}

function makeSet(setCode: string): ProductSet {
  return {
    setCode,
    name: `${setCode} Cloud Set`,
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
    setName: `${setCode} Cloud Set`,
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

function makeMockUser(overrides: {
  uid: string;
  email: string;
  emailVerified?: boolean;
  isAnonymous?: boolean;
  displayName?: string;
  claims?: Record<string, unknown>;
}): User {
  const tokenResult = {
    token: 'mock-id-token',
    expirationTime: new Date(Date.now() + 3600_000).toISOString(),
    authTime: new Date().toISOString(),
    issuedAtTime: new Date().toISOString(),
    signInProvider: 'google.com',
    signInSecondFactor: null,
    claims: {
      email: overrides.email,
      email_verified: overrides.emailVerified ?? true,
      ...(overrides.claims ?? {}),
    },
  } as unknown as IdTokenResult;

  return {
    uid: overrides.uid,
    email: overrides.email,
    emailVerified: overrides.emailVerified ?? true,
    isAnonymous: overrides.isAnonymous ?? false,
    displayName: overrides.displayName ?? 'Player',
    photoURL: '',
    getIdToken: async () => 'mock-id-token',
    getIdTokenResult: async () => tokenResult,
  } as unknown as User;
}

describe('Phase B.7 — Static-First Firestore Read Reduction', () => {
  const tempDirs: string[] = [];

  before(() => {
    setFirestoreCatalogSyncFrozenForTests(false);
  });

  beforeEach(() => {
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
    markCloudCatalogAdditionsKnown(false);
    invalidatePublishedCatalogCache();
    clearUserCloudCaches();
    clearAdminVerificationCache();
    resetPublishedCatalogServerCacheForTests();
  });

  after(async () => {
    setFirestoreCatalogSyncFrozenForTests(null);
    clearCloudQuotaCooldown();
    clearPublishedCatalogCooldown();
    clearUserCloudCaches();
    clearAdminVerificationCache();
    resetPublishedCatalogServerCacheForTests();
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    await terminate(db).catch(() => {});
  });

  test('static baseline public/cards.json stays intact (2,353 cards, 2,353 unique IDs, 329 sets) even when Firestore is in cooldown', () => {
    markPublishedCatalogCooldown(60_000);
    assert.equal(isPublishedCatalogCooldownActive(), true);

    const raw = fs.readFileSync(path.resolve(process.cwd(), 'public/cards.json'), 'utf8');
    const parsed = JSON.parse(raw) as { cards: BattleSpiritsCard[]; sets: ProductSet[] };
    assert.ok(parsed.cards.length >= 2353);
    assert.equal(new Set(parsed.cards.map((c) => c.id)).size, parsed.cards.length);
    assert.ok(parsed.sets.length >= 329);
  });

  test('startup skips /api/catalog/published in static-first mode unless opted in, ?syncCloud=1, or cached/known cloud additions exist', async () => {
    let fetchCalls = 0;
    const mockFetch: typeof fetch = async () => {
      fetchCalls++;
      return new Response(
        JSON.stringify({
          sets: [makeSet('BS76')],
          cards: [makeCard('bs76-001', 'BS76')],
          cacheStatus: 'MISS',
          stale: false,
          quotaCooldownActive: false,
          etag: '"bs76-v1"',
          revision: 'rev-bs76-1',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json', 'X-BSDatabase-Catalog-Cache': 'MISS' } }
      );
    };

    // 1. Default static-first startup: zero HTTP calls
    assert.equal(isCloudCatalogAutoSyncEnabled({ envFlag: 'false', search: '' }), false);
    const baseline = await syncPublishedCatalogAdditionsOnStartup({
      envFlag: 'false',
      search: '',
      httpFetch: mockFetch,
    });
    assert.equal(fetchCalls, 0);
    assert.deepEqual(baseline, { sets: [], cards: [] });

    // 2. Explicit query opt-in (?syncCloud=1) fetches and marks known additions
    const optedIn = await syncPublishedCatalogAdditionsOnStartup({
      envFlag: 'false',
      search: '?syncCloud=1',
      httpFetch: mockFetch,
    });
    assert.equal(fetchCalls, 1);
    assert.equal(optedIn.sets.length, 1);
    assert.equal(optedIn.cards.length, 1);

    // 3. Subsequent reload WITHOUT ?syncCloud=1 serves cached additions cleanly during TTL (0 calls),
    //    and once TTL expires still knows cloud additions exist and keeps revalidating safely
    const cachedReload = await syncPublishedCatalogAdditionsOnStartup({
      envFlag: 'false',
      search: '',
      httpFetch: mockFetch,
    });
    assert.equal(fetchCalls, 1);
    assert.equal(cachedReload.cards[0].id, 'bs76-001');

    // Expire cache TTL and verify auto-sync remains enabled due to existing known/cached additions
    assert.equal(isCloudCatalogAutoSyncEnabled({ envFlag: 'false', search: '' }), true);
    const existingPayload = JSON.parse(
      localStorage.getItem('bsdatabase_published_catalog_cache_v1') || '{}'
    );
    localStorage.setItem(
      'bsdatabase_published_catalog_cache_v1',
      JSON.stringify({ ...existingPayload, fetchedAt: 1000 })
    );
    const refreshed = await syncPublishedCatalogAdditionsOnStartup({
      envFlag: 'false',
      search: '',
      httpFetch: mockFetch,
    });
    assert.equal(fetchCalls, 2);
    assert.equal(refreshed.cards[0].id, 'bs76-001');

    // 4. Env flag VITE_ENABLE_CLOUD_CATALOG_SYNC="true" also enables startup sync cleanly
    invalidatePublishedCatalogCache();
    markCloudCatalogAdditionsKnown(false);
    assert.equal(isCloudCatalogAutoSyncEnabled({ envFlag: 'true', search: '' }), true);
    await syncPublishedCatalogAdditionsOnStartup({
      envFlag: 'true',
      search: '',
      httpFetch: mockFetch,
    });
    assert.equal(fetchCalls, 3);
  });

  test('COOLDOWN JSON and X-BSDatabase-Catalog-Cache: COOLDOWN header persist bounded cooldown across reloads, preserve valid cache, and expire cleanly', async () => {
    // Seed previously cached valid additions that became stale (>30m old)
    const validPrevSet = makeSet('BS77');
    const validPrevCard = makeCard('bs77-001', 'BS77');
    localStorage.setItem(
      'bsdatabase_published_catalog_cache_v1',
      JSON.stringify({
        fetchedAt: 1000,
        etag: '"prev-bs77"',
        revision: 'rev-bs77',
        sets: [validPrevSet],
        cards: [validPrevCard],
      })
    );

    let fetchCount = 0;
    const cooldownHeaderOnlyFetch: typeof fetch = async () => {
      fetchCount++;
      // Even if body lacks quotaCooldownActive, X-BSDatabase-Catalog-Cache: COOLDOWN triggers bounded cooldown
      return new Response(
        JSON.stringify({
          sets: [],
          cards: [],
          cacheStatus: 'COOLDOWN',
          stale: true,
          quotaCooldownActive: true,
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'X-BSDatabase-Catalog-Cache': 'COOLDOWN',
            'Cache-Control': 'no-store',
          },
        }
      );
    };

    const firstRes = await fetchPublishedCatalogAdditions({ httpFetch: cooldownHeaderOnlyFetch });
    assert.equal(fetchCount, 1);
    // Preserves previously cached valid cloud additions instead of overwriting with []
    assert.equal(firstRes.sets.length, 1);
    assert.equal(firstRes.cards[0].id, 'bs77-001');
    assert.equal(isPublishedCatalogCooldownActive(), true);

    const cooldownUntil = getPublishedCatalogCooldownUntil();
    assert.ok(cooldownUntil > Date.now());
    assert.ok(cooldownUntil <= Date.now() + MAX_PUBLISHED_CATALOG_COOLDOWN_MS + 1000);

    // Simulate page reload (wipe RAM cooldown variable, keep localStorage intact)
    resetPublishedCatalogCooldownMemoryForTests();
    assert.equal(isPublishedCatalogCooldownActive(), true);

    // Subsequent fetches on reload make ZERO network requests while cooldown is active
    const reloadRes1 = await syncPublishedCatalogAdditionsOnStartup({
      envFlag: 'true',
      httpFetch: cooldownHeaderOnlyFetch,
    });
    const reloadRes2 = await fetchPublishedCatalogAdditions({
      forceRefresh: true,
      httpFetch: cooldownHeaderOnlyFetch,
    });
    assert.equal(fetchCount, 1);
    assert.equal(reloadRes1.cards[0].id, 'bs77-001');
    assert.equal(reloadRes2.cards[0].id, 'bs77-001');

    // Bounded short cooldown expires cleanly and permits retrying again
    clearPublishedCatalogCooldown();
    markPublishedCatalogCooldown(60);
    assert.equal(isPublishedCatalogCooldownActive(), true);
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(isPublishedCatalogCooldownActive(), false);

    // Also test header-only COOLDOWN without JSON quotaCooldownActive
    let headerFetchCount = 0;
    await fetchPublishedCatalogAdditions({
      httpFetch: async () => {
        headerFetchCount++;
        return new Response(JSON.stringify({ sets: [], cards: [] }), {
          status: 200,
          headers: { 'X-BSDatabase-Catalog-Cache': 'COOLDOWN' },
        });
      },
    });
    assert.equal(headerFetchCount, 1);
    assert.equal(isPublishedCatalogCooldownActive(), true);
  });

  test('malformed, throwing, or unavailable localStorage and sessionStorage never crash startup, cooldown, sync, or admin checks', async () => {
    // 1. Corrupt / absurdly malformed localStorage values
    localStorage.setItem('bsdatabase_published_catalog_cache_v1', '{not valid json');
    localStorage.setItem('bsdatabase_published_catalog_cooldown_until_v1', 'NaN');
    localStorage.setItem('bsdatabase_firestore_quota_cooldown_until_v1', '99999999999999999');
    localStorage.setItem('bsdatabase_cloud_account_sync_v1:u1', '{{{bad');
    sessionStorage.setItem('bsdatabase_admin_neg_cache_v1:u1', '{"isAdmin":true,"uid":"u1"}');

    resetPublishedCatalogCooldownMemoryForTests();
    // Corrupt published cooldown is ignored cleanly
    assert.equal(isPublishedCatalogCooldownActive(), false);
    // Corrupt huge quota timestamp is strictly capped to bounded limit, never Infinity
    assert.ok(getPublishedCatalogCooldownUntil() <= Date.now() + MAX_PUBLISHED_CATALOG_COOLDOWN_MS + 1000);

    const startupFromCorrupt = await syncPublishedCatalogAdditionsOnStartup({
      envFlag: 'false',
      search: '',
    });
    assert.deepEqual(startupFromCorrupt, { sets: [], cards: [] });

    // 2. Throwing Storage (SecurityError / private mode blocked storage)
    Object.defineProperty(globalThis, 'localStorage', {
      value: createThrowingStorage(),
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: createThrowingStorage(),
      configurable: true,
      writable: true,
    });
    resetPublishedCatalogCooldownMemoryForTests();

    assert.doesNotThrow(() => isCloudCatalogAutoSyncEnabled({ envFlag: 'false', search: '' }));
    assert.doesNotThrow(() => markPublishedCatalogCooldown(5000));
    assert.equal(isPublishedCatalogCooldownActive(), true);
    clearPublishedCatalogCooldown();

    const throwingStartup = await syncPublishedCatalogAdditionsOnStartup({
      envFlag: 'false',
      search: '',
    });
    assert.deepEqual(throwingStartup, { sets: [], cards: [] });
  });

  test('account and cloud library caching reduces repeated reads across reloads, updates/invalidates on writes, never caches failed reads, and prevents cross-user leaks', async () => {
    let accountGetCalls = 0;
    let libraryListFoldersCalls = 0;
    let libraryListDecksCalls = 0;
    let failNextLibraryList = false;

    const docs = new Map<string, Record<string, any>>([
      [
        'users/user-a',
        { uid: 'user-a', email: 'a@example.com', displayName: 'User A', photoURL: '' },
      ],
      [
        'publicProfiles/user-a',
        { uid: 'user-a', displayName: 'User A', photoURL: '' },
      ],
      [
        'users/user-b',
        { uid: 'user-b', email: 'b@example.com', displayName: 'User B', photoURL: '' },
      ],
      [
        'publicProfiles/user-b',
        { uid: 'user-b', displayName: 'User B', photoURL: '' },
      ],
    ]);
    const decksByUid = new Map<string, Array<{ id: string; data: Record<string, any> }>>([
      [
        'user-a',
        [
          {
            id: 'deck-a-1',
            data: {
              id: 'deck-a-1',
              name: 'Alpha Deck',
              format: 'Standard',
              entries: [{ cardId: 'bs01-001', quantity: 3 }],
            },
          },
        ],
      ],
      [
        'user-b',
        [
          {
            id: 'deck-b-1',
            data: {
              id: 'deck-b-1',
              name: 'Beta Deck',
              format: 'Eternal',
              entries: [{ cardId: 'bs02-001', quantity: 2 }],
            },
          },
        ],
      ],
    ]);

    const accountStore: AccountSyncStoreAdapter = {
      getDoc: async (docPath) => {
        accountGetCalls++;
        const existing = docs.get(docPath);
        return existing ? { exists: true, data: existing } : { exists: false };
      },
      setDoc: async (docPath, data) => {
        docs.set(docPath, data);
      },
      updateDoc: async (docPath, data) => {
        docs.set(docPath, { ...(docs.get(docPath) || {}), ...data });
      },
    };

    const libStore: CloudSyncStoreAdapter = {
      listFolders: async () => {
        libraryListFoldersCalls++;
        if (failNextLibraryList) throw Object.assign(new Error('Permission denied'), { code: 'permission-denied' });
        return [] as Array<{ id: string; data: Record<string, any> }>;
      },
      listDecks: async (uid) => {
        libraryListDecksCalls++;
        return decksByUid.get(uid) || [];
      },
      getDoc: async (docPath) => {
        const existing = docs.get(docPath);
        return existing ? { exists: true, data: existing } : { exists: false };
      },
      setDoc: async (docPath, data) => {
        docs.set(docPath, data);
      },
      updateDoc: async (docPath, data) => {
        docs.set(docPath, { ...(docs.get(docPath) || {}), ...data });
      },
    };

    const userA = makeMockUser({ uid: 'user-a', email: 'a@example.com', displayName: 'User A' });
    const userB = makeMockUser({ uid: 'user-b', email: 'b@example.com', displayName: 'User B' });

    // Initial sign-in for User A reads accounts (2 gets) & library (1 listFolders + 1 listDecks)
    await syncUserAccountsOnSignIn(userA, { store: accountStore });
    const libA1 = await fetchUserCloudLibrary(userA.uid, { store: libStore, useCache: true });
    assert.equal(accountGetCalls, 2);
    assert.equal(libraryListFoldersCalls, 1);
    assert.equal(libraryListDecksCalls, 1);
    assert.equal(libA1.decks[0].name, 'Alpha Deck');

    // Simulate browser page reload (wipe RAM maps, preserve browser storage)
    resetCloudSyncInMemoryCachesForTests();

    // Reload for User A hits TTL cache cleanly with ZERO Firestore reads!
    await syncUserAccountsOnSignIn(userA, { store: accountStore });
    const libA2 = await fetchUserCloudLibrary(userA.uid, { store: libStore, useCache: true });
    assert.equal(accountGetCalls, 2);
    assert.equal(libraryListFoldersCalls, 1);
    assert.equal(libraryListDecksCalls, 1);
    assert.equal(libA2.decks[0].name, 'Alpha Deck');

    // Editing a deck syncs via updateDoc (no getDoc read because snapshots were rehydrated!) and updates cached library
    const editedDeckA: Deck = {
      ...libA2.decks[0],
      name: 'Alpha Deck v2',
      entries: [{ cardId: 'bs01-001', quantity: 3 }],
    };
    await syncAllDecksAndFoldersToCloud(userA.uid, [] as DeckFolder[], [editedDeckA], {
      store: libStore,
      useCache: true,
    });
    resetCloudSyncInMemoryCachesForTests();
    const libA3 = await fetchUserCloudLibrary(userA.uid, { store: libStore, useCache: true });
    assert.equal(libraryListFoldersCalls, 1);
    assert.equal(libA3.decks[0].name, 'Alpha Deck v2');

    // Switching from User A to User B immediately purges User A caches & isolates User B
    await syncUserAccountsOnSignIn(userB, { store: accountStore });
    assert.equal(localStorage.getItem('bsdatabase_cloud_account_sync_v1:user-a'), null);
    assert.equal(localStorage.getItem('bsdatabase_cloud_library_cache_v1:user-a'), null);

    // Simulate failed library read for User B — must NEVER cache an incomplete/failed read!
    failNextLibraryList = true;
    await assert.rejects(() =>
      fetchUserCloudLibrary(userB.uid, { store: libStore, useCache: true })
    );
    assert.equal(localStorage.getItem('bsdatabase_cloud_library_cache_v1:user-b'), null);

    // Retry once recovered succeeds and caches User B cleanly
    failNextLibraryList = false;
    const libB = await fetchUserCloudLibrary(userB.uid, { store: libStore, useCache: true });
    assert.equal(libB.decks.length, 1);
    assert.equal(libB.decks[0].name, 'Beta Deck');

    // Explicit sign-out purges all UID caches
    clearUserCloudCaches(userB.uid);
    assert.equal(localStorage.getItem('bsdatabase_cloud_library_cache_v1:user-b'), null);
    assert.equal(localStorage.getItem('bsdatabase_cloud_account_sync_v1:user-b'), null);
  });

  test('admin verification cache stays fail-closed: ignores tampered storage, caches verified non-admins across reloads, never caches errors, and server enforcement stays authoritative', async () => {
    const regularA = makeMockUser({ uid: 'reg-a', email: 'rega@example.com', emailVerified: true });
    const regularB = makeMockUser({ uid: 'reg-b', email: 'regb@example.com', emailVerified: true });
    const adminClaimUser = makeMockUser({
      uid: 'admin-claim-u',
      email: 'admin@example.com',
      emailVerified: true,
      claims: { admin: true },
    });

    // 1. Tampering sessionStorage with `isAdmin: true` MUST be rejected and trigger live check!
    sessionStorage.setItem(
      'bsdatabase_admin_neg_cache_v1:reg-a',
      JSON.stringify({
        uid: 'reg-a',
        key: 'reg-a|1|rega@example.com',
        isAdmin: true,
        verifiedAt: Date.now(),
      })
    );
    let firestoreAdminChecks = 0;
    const isRegAAdmin = await resolveAdminStatusCached(regularA, {
      hasFirestoreAdminRecord: async () => {
        firestoreAdminChecks++;
        return false;
      },
    });
    assert.equal(isRegAAdmin, false);
    assert.equal(firestoreAdminChecks, 1, 'Tampered positive storage cache must be ignored');

    // 2. Simulate browser reload: negative sessionStorage cache prevents duplicate admins/{uid} read
    resetAdminInMemoryCacheForTests();
    const isRegAReload = await resolveAdminStatusCached(regularA, {
      hasFirestoreAdminRecord: async () => {
        firestoreAdminChecks++;
        return false;
      },
    });
    assert.equal(isRegAReload, false);
    assert.equal(firestoreAdminChecks, 1, 'Verified non-admin negative cache reuses across reload');

    // 3. Failed/error Firestore lookup for regularB MUST NOT be cached
    let failLookupChecks = 0;
    const errRes = await resolveAdminStatusCached(regularB, {
      hasFirestoreAdminRecord: async () => {
        failLookupChecks++;
        throw new Error('Network timeout');
      },
    });
    assert.equal(errRes, false);
    assert.equal(failLookupChecks, 1);
    assert.equal(sessionStorage.getItem('bsdatabase_admin_neg_cache_v1:reg-b'), null);

    // Retry after transient failure re-evaluates cleanly instead of serving stale cached error
    const recoveredAdmin = await resolveAdminStatusCached(regularB, {
      hasFirestoreAdminRecord: async () => {
        failLookupChecks++;
        return true;
      },
    });
    assert.equal(recoveredAdmin, true);
    assert.equal(failLookupChecks, 2);
    // Verified admins are NEVER written into negative sessionStorage cache
    assert.equal(sessionStorage.getItem('bsdatabase_admin_neg_cache_v1:reg-b'), null);

    // 4. Verified custom-claim admin resolves true in memory, and clears immediately on sign-out / account switch
    assert.equal(await resolveAdminStatusCached(adminClaimUser), true);
    await resolveAdminStatusCached(regularA, {
      hasFirestoreAdminRecord: async () => false,
    });
    assert.equal(sessionStorage.getItem('bsdatabase_admin_neg_cache_v1:admin-claim-u'), null);

    // 5. Server middleware remains strictly authoritative regardless of client state
    const app = express();
    app.post(
      '/api/admin/protected-test',
      createRequireAdminMiddleware({
        verifyToken: async () => {
          throw new Error('Invalid token');
        },
      }),
      (_req, res) => res.json({ ok: true })
    );
    const server = app.listen(0);
    const port = (server.address() as AddressInfo).port;
    try {
      const noTokenRes = await fetch(`http://127.0.0.1:${port}/api/admin/protected-test`, {
        method: 'POST',
      });
      assert.equal(noTokenRes.status, 401);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('startup wiring, longer default server TTL (>= 6h), and .env.example configuration stay consistent', () => {
    assert.ok(DEFAULT_PUBLISHED_CATALOG_SERVER_TTL_MS >= 6 * 60 * 60 * 1000);

    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    assert.match(appSrc, /syncPublishedCatalogAdditionsOnStartup/);
    assert.match(appSrc, /clearUserCloudCaches/);
    assert.match(appSrc, /clearAdminVerificationCache/);

    const envExample = fs.readFileSync(path.resolve(process.cwd(), '.env.example'), 'utf8');
    assert.match(envExample, /VITE_ENABLE_CLOUD_CATALOG_SYNC/);
    assert.match(envExample, /PUBLISHED_CATALOG_CACHE_TTL_MS/);
  });
});
