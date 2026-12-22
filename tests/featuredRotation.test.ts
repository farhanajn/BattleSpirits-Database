import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, describe } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { IdTokenResult, User } from 'firebase/auth';
import { terminate } from 'firebase/firestore';
import { db } from '../src/firebase.ts';
import { BATTLE_SPIRITS_CARDS, PRODUCT_SETS } from '../src/data/cards';
import type { BattleSpiritsCard } from '../src/types/card';
import { CatalogMenuView } from '../src/components/CatalogMenuView';
import {
  getDailyRotationWindow,
  getLocalCalendarDateKey,
  getMillisecondsUntilNextDailyRotation,
  isEligibleFeaturedCard,
  selectFeaturedCards,
  selectLatestFeaturedCards,
  selectRandomFeaturedCards,
} from '../src/utils/featuredCards';
import {
  subscribeToSharedFeaturedConfig,
  updateSharedFeaturedMode,
} from '../src/utils/featuredConfigSync';

function makeMockUser(overrides: {
  uid?: string;
  email?: string | null;
  emailVerified?: boolean;
  claims?: Record<string, unknown>;
}): User {
  const tokenResult = {
    token: 'mock-token',
    expirationTime: new Date(Date.now() + 3600_000).toISOString(),
    authTime: new Date().toISOString(),
    issuedAtTime: new Date().toISOString(),
    signInProvider: 'google.com',
    signInSecondFactor: null,
    claims: {
      email: overrides.email ?? undefined,
      email_verified: overrides.emailVerified ?? false,
      ...(overrides.claims ?? {}),
    },
  } as unknown as IdTokenResult;

  return {
    uid: overrides.uid ?? 'user-1',
    email: overrides.email ?? 'player@example.com',
    emailVerified: overrides.emailVerified ?? true,
    isAnonymous: false,
    displayName: 'Test User',
    photoURL: '',
    getIdToken: async () => 'mock-token',
    getIdTokenResult: async () => tokenResult,
  } as unknown as User;
}

function makeCard(overrides: Partial<BattleSpiritsCard>): BattleSpiritsCard {
  return {
    id: overrides.id || 'fr-1',
    cardNumber: overrides.cardNumber || 'BS01-001',
    name: overrides.name || 'Sample Spirit',
    jpName: 'サンプル',
    color: 'Red',
    type: 'Spirit',
    rarity: 'R',
    setCode: 'BS01',
    setName: 'BS01',
    formats: ['Eternal'],
    blockIcon: '1',
    cost: 4,
    reduction: {},
    symbols: { Red: 1 },
    families: ['Terra Dragon'],
    effects: [],
    keywords: [],
    flavorText: '',
    illustrator: '',
    artworkImage: '/api/wiki/image?file=BS01-001.png',
    artVariant: 'dragon',
    wikiUrl: '',
    rulings: [],
    ...overrides,
  };
}

describe('Featured Cards Daily Local Rotation & Zero-Firestore Read/Listener Architecture', () => {
  after(async () => {
    await terminate(db).catch(() => {});
  });

  test('Daily rotation windows align strictly to the user local calendar day (00:00:00 to next local midnight)', () => {
    const startOfDay = new Date(2026, 10, 24, 0, 0, 0, 0).getTime();
    const midday = new Date(2026, 10, 24, 14, 30, 15, 0).getTime();
    const endOfDay = new Date(2026, 10, 24, 23, 59, 59, 999).getTime();
    const nextDay = new Date(2026, 10, 25, 0, 0, 0, 0).getTime();

    const wStart = getDailyRotationWindow(startOfDay);
    const wMid = getDailyRotationWindow(midday);
    const wEnd = getDailyRotationWindow(endOfDay);
    const wNext = getDailyRotationWindow(nextDay);

    assert.equal(wStart.dateKey, '2026-11-24');
    assert.equal(wMid.dateKey, '2026-11-24');
    assert.equal(wEnd.dateKey, '2026-11-24');
    assert.equal(wNext.dateKey, '2026-11-25');

    assert.equal(wStart.dateLabel, 'Nov 24, 2026');
    assert.equal(wNext.dateLabel, 'Nov 25, 2026');
    assert.equal(wStart.nextRotationMs, nextDay);
    assert.equal(getLocalCalendarDateKey(endOfDay), '2026-11-24');
    assert.equal(getLocalCalendarDateKey(nextDay), '2026-11-25');

    const msLeft = getMillisecondsUntilNextDailyRotation(endOfDay);
    assert.ok(msLeft >= 1000 && msLeft <= 2000);
  });

  test('Random mode stays deterministic all day, ignores input array ordering, excludes unavailable/icon cards, and rotates on the next local calendar day without Firestore', () => {
    const clientCatalogA = BATTLE_SPIRITS_CARDS.slice(0, 60);
    const clientCatalogB = [...clientCatalogA].reverse();

    const morningMs = new Date(2026, 10, 24, 7, 15, 0).getTime();
    const lateNightMs = new Date(2026, 10, 24, 23, 50, 0).getTime();
    const nextLocalDayMs = new Date(2026, 10, 25, 0, 1, 0).getTime();

    const drawMorning = selectRandomFeaturedCards(clientCatalogA, {
      format: 'All',
      count: 8,
      nowMs: morningMs,
    });
    const drawLateNightReordered = selectRandomFeaturedCards(clientCatalogB, {
      format: 'All',
      count: 8,
      nowMs: lateNightMs,
    });

    assert.equal(drawMorning.length, 8);
    assert.equal(new Set(drawMorning.map((c) => c.id)).size, 8, 'No duplicate cards allowed');
    assert.deepEqual(
      drawMorning.map((c) => c.id),
      drawLateNightReordered.map((c) => c.id),
      'Selection must stay identical throughout the entire same local calendar day'
    );

    const nextDayDraw = selectRandomFeaturedCards(clientCatalogA, {
      format: 'All',
      count: 8,
      nowMs: nextLocalDayMs,
    });
    assert.equal(nextDayDraw.length, 8);
    assert.equal(new Set(nextDayDraw.map((c) => c.id)).size, 8);
    assert.notDeepEqual(
      drawMorning.map((c) => c.id),
      nextDayDraw.map((c) => c.id),
      'Advancing to the next local calendar day must rotate to a new deterministic selection'
    );

    // Missing, empty, unavailable, broken, unverified, and placeholder/icon artwork must never be selected; empty catalog degrades cleanly
    assert.equal(
      isEligibleFeaturedCard(makeCard({ id: 'ok-verified', artworkStatus: 'verified', artworkVerified: true })),
      true
    );
    assert.equal(
      isEligibleFeaturedCard(
        makeCard({
          id: 'ok-verified-other-incomplete',
          artworkStatus: 'verified',
          artworkVerified: true,
          completionStatus: 'partial',
          effectStatus: 'missing',
          metadataStatus: 'incomplete',
          flavorText: '',
          illustrator: '',
        })
      ),
      true
    );
    assert.equal(
      isEligibleFeaturedCard(makeCard({ id: 'bad-missing', artworkStatus: 'missing' })),
      false
    );
    assert.equal(
      isEligibleFeaturedCard(makeCard({ id: 'bad-unavail', artworkStatus: 'unavailable' })),
      false
    );
    assert.equal(
      isEligibleFeaturedCard(makeCard({ id: 'bad-broken', artworkStatus: 'broken' })),
      false
    );
    assert.equal(
      isEligibleFeaturedCard(makeCard({ id: 'bad-unverified', artworkVerified: false })),
      false
    );
    assert.equal(
      isEligibleFeaturedCard(makeCard({ id: 'bad-empty-url', artworkImage: '' })),
      false
    );
    assert.equal(
      isEligibleFeaturedCard(makeCard({ id: 'bad-whitespace-url', artworkImage: '   ' })),
      false
    );
    assert.equal(
      isEligibleFeaturedCard(
        makeCard({ id: 'bad-undefined-url', artworkImage: undefined })
      ),
      false
    );
    assert.equal(
      isEligibleFeaturedCard(
        makeCard({ id: 'bad-placeholder-svg', artworkImage: 'data:image/svg+xml;utf8,<svg/>' })
      ),
      false
    );
    assert.equal(
      isEligibleFeaturedCard(
        makeCard({ id: 'bad-icon', artworkImage: '/api/wiki/image?file=Main1.png' })
      ),
      false
    );
    assert.deepEqual(selectFeaturedCards([], { mode: 'random', nowMs: morningMs }), []);
  });

  test('Latest mode sorts by real import/creation timestamp and queues mid-day imports for the next local day rotation', () => {
    const cardBeforeDay = makeCard({
      id: 'imported-before-midnight',
      cardNumber: 'BS01-002',
      setCode: 'BS01',
      importedAt: new Date(2026, 10, 23, 22, 30, 0).toISOString(),
    });
    const olderHighCardNumber = makeCard({
      id: 'imported-earlier-bs77',
      cardNumber: 'BS77-088',
      setCode: 'BS77',
      importedAt: new Date(2026, 10, 23, 10, 0, 0).toISOString(),
    });
    const cardImportedMidDay = makeCard({
      id: 'imported-during-nov24',
      cardNumber: '26RBS01-010',
      setCode: '26RBS01',
      formats: ['Standard', 'Eternal'],
      createdAt: new Date(2026, 10, 24, 14, 20, 0).toISOString(),
    });

    const pool = [olderHighCardNumber, cardBeforeDay, cardImportedMidDay];

    const sameDayResults = selectLatestFeaturedCards(pool, {
      format: 'All',
      count: 8,
      nowMs: new Date(2026, 10, 24, 18, 0, 0).getTime(),
      productSets: PRODUCT_SETS,
    });
    assert.deepEqual(
      sameDayResults.map((c) => c.id),
      ['imported-before-midnight', 'imported-earlier-bs77'],
      'Cards imported mid-day wait until the next local calendar day boundary'
    );

    const nextDayResults = selectLatestFeaturedCards(pool, {
      format: 'All',
      count: 8,
      nowMs: new Date(2026, 10, 25, 0, 0, 0).getTime(),
      productSets: PRODUCT_SETS,
    });
    assert.deepEqual(
      nextDayResults.map((c) => c.id),
      ['imported-during-nov24', 'imported-before-midnight', 'imported-earlier-bs77'],
      'Newly imported card surfaces automatically on the next local calendar day'
    );
  });

  test('CatalogMenuView keeps Featured Cards identical across repeated renders on the same local day and switches smoothly between Random and Latest', () => {
    const cardsById: Record<string, BattleSpiritsCard> = {};
    for (const c of BATTLE_SPIRITS_CARDS) {
      cardsById[c.id] = c;
    }

    const renderWithMode = (mode: 'random' | 'latest', nowMs: number, spoofAdminProp = false) =>
      renderToStaticMarkup(
        React.createElement(CatalogMenuView, {
          productSets: PRODUCT_SETS,
          cards: BATTLE_SPIRITS_CARDS,
          cardsById,
          activeDeckQtyMap: {},
          activeFormat: 'All',
          currentUser: spoofAdminProp
            ? makeMockUser({ uid: 'regular-u', email: 'player@example.com', emailVerified: true })
            : null,
          authReady: true,
          isAdmin: spoofAdminProp, // verifies fail-closed useAdmin rejects prop spoofing
          adminLoading: false,
          sharedFeaturedMode: mode,
          rotationNowMs: nowMs,
          onChangeFormat: () => {},
          onOpenSetInSearch: () => {},
          onOpenSearch: () => {},
          onSelectCard: () => {},
          onAddToDeck: () => {},
        })
      );

    const morningMs = new Date(2026, 10, 24, 8, 10, 0).getTime();
    const eveningMs = new Date(2026, 10, 24, 21, 45, 0).getTime();
    const randomHtml1 = renderWithMode('random', morningMs, false);
    const randomHtml2 = renderWithMode('random', eveningMs, true);
    assert.ok(randomHtml1.includes('Daily Rotation · Nov 24, 2026'));
    assert.equal(
      randomHtml1.includes('aria-label="Featured cards display mode"'),
      false,
      'Non-admin user must never see admin mode toggle even if prop is spoofed'
    );
    assert.equal(
      randomHtml2.includes('aria-label="Featured cards display mode"'),
      false
    );

    const expectedRandom = selectFeaturedCards(BATTLE_SPIRITS_CARDS, {
      mode: 'random',
      format: 'All',
      count: 8,
      nowMs: morningMs,
    });
    for (const card of expectedRandom) {
      assert.ok(randomHtml1.includes(card.cardNumber), `Missing expected card ${card.cardNumber}`);
      assert.ok(randomHtml2.includes(card.cardNumber), `Selection drifted inside same local day`);
    }

    const latestHtml = renderWithMode('latest', morningMs, false);
    assert.ok(latestHtml.includes('Latest Mode · Nov 24, 2026'));
  });

  test('Featured Cards subscription and startup trigger ZERO Firestore listeners or reads', () => {
    const syncSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src', 'utils', 'featuredConfigSync.ts'),
      'utf8'
    );
    const appSource = fs.readFileSync(path.resolve(process.cwd(), 'src', 'App.tsx'), 'utf8');
    const menuSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src', 'components', 'CatalogMenuView.tsx'),
      'utf8'
    );

    assert.equal(
      /\bonSnapshot\b/.test(syncSource),
      false,
      'featuredConfigSync.ts must never attach Firestore onSnapshot listeners'
    );
    assert.equal(
      /featuredConfigSync/.test(appSource.slice(0, appSource.indexOf('handleChangeSharedFeaturedMode'))),
      false,
      'App.tsx startup must not import featuredConfigSync or hit Firestore for Featured Cards'
    );
    assert.equal(
      /subscribeToSharedFeaturedConfig/.test(menuSource),
      false,
      'CatalogMenuView.tsx must use local-only featured config subscription'
    );

    let receivedMode: string | null = null;
    const unsub = subscribeToSharedFeaturedConfig((cfg) => {
      receivedMode = cfg.mode;
    });
    assert.ok(receivedMode === 'random' || receivedMode === 'latest');
    unsub();
  });

  test('updateSharedFeaturedMode enforces admin-only authorization (rejects guests and non-admins) and persists globally for admins', async () => {
    let writesCount = 0;
    let lastSaved: { mode: string; uid: string } | null = null;

    const regularUser = makeMockUser({
      uid: 'non-admin-uid',
      email: 'duelist@gmail.com',
      emailVerified: true,
      claims: {},
    });

    const verifiedAdmin = makeMockUser({
      uid: 'admin-uid',
      email: 'farhana.jn2000@gmail.com',
      emailVerified: true,
      claims: { admin: true },
    });

    await assert.rejects(
      () =>
        updateSharedFeaturedMode('latest', null, {
          writeModeToCloud: async () => {
            writesCount++;
          },
        }),
      /Only authenticated administrators/
    );

    await assert.rejects(
      () =>
        updateSharedFeaturedMode('latest', regularUser, {
          verifyAdmin: async () => false,
          writeModeToCloud: async () => {
            writesCount++;
          },
        }),
      /Only authenticated administrators/
    );

    assert.equal(writesCount, 0, 'Rejected callers must never reach cloud write');

    const result = await updateSharedFeaturedMode('latest', verifiedAdmin, {
      verifyAdmin: async (u) => Boolean(u && u.uid === 'admin-uid'),
      writeModeToCloud: async (mode, adminUid) => {
        writesCount++;
        lastSaved = { mode, uid: adminUid };
      },
    });

    assert.equal(writesCount, 1);
    assert.deepEqual(lastSaved, { mode: 'latest', uid: 'admin-uid' });
    assert.equal(result.mode, 'latest');
    assert.equal(result.updatedByUid, 'admin-uid');
  });

  test('firestore.rules locks /appConfig/{configId} writes exclusively to isAdmin() with strict validation', () => {
    const rules = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    assert.ok(rules.includes('match /appConfig/{configId}'));
    assert.ok(rules.includes('function isValidFeaturedCardsConfig(data, configId)'));
    assert.ok(rules.includes("allow get: if isValidId(configId) && configId == 'featuredCards';"));
    assert.ok(rules.includes('allow create: if isAdmin()'));
    assert.ok(rules.includes('allow update: if isAdmin()'));
  });

  test('never selects or renders duplicate React keys when promo-reg-p-011 shares a consolidated canonical group with a reprint', async () => {
    const { consolidateCatalogCards } = await import('../src/utils/reprintConsolidation');
    const promoOriginal = makeCard({
      id: 'promo-reg-p-011',
      cardNumber: 'P-011',
      setCode: 'PROMO-REG',
      setName: 'Regular Promos',
      name: 'Promo Dragon',
      jpName: 'プロモドラゴン',
      cost: 5,
      effects: [{ timing: 'When Summoned', text: 'Draw 1 card.' }],
      importedAt: '2026-11-24T01:00:00+07:00',
    });
    const laterReprint = makeCard({
      id: 'bsc40-011',
      cardNumber: 'BSC40-011',
      setCode: 'BSC40',
      setName: 'BSC40 Revival Set',
      name: 'Promo Dragon',
      jpName: 'プロモドラゴン',
      cost: 5,
      effects: [{ timing: 'When Summoned', text: 'Draw 1 card.' }],
      importedAt: '2026-11-24T02:00:00+07:00',
    });

    const pool = [promoOriginal, laterReprint];
    const consolidated = consolidateCatalogCards(pool, PRODUCT_SETS);
    assert.equal(consolidated.pairedCatalogCards.length, 1);
    const canonicalId = consolidated.pairedCatalogGroups[0].canonicalId;
    assert.equal(
      consolidated.pairedGroupByMemberId['promo-reg-p-011']?.canonicalId,
      canonicalId
    );
    assert.equal(
      consolidated.pairedGroupByMemberId['bsc40-011']?.canonicalId,
      canonicalId
    );

    const nowMs = Date.parse('2026-11-24T12:10:00+07:00');
    const randomSelected = selectFeaturedCards(pool, {
      mode: 'random',
      format: 'All',
      count: 8,
      nowMs,
      groupByMemberId: consolidated.pairedGroupByMemberId,
    });
    assert.equal(randomSelected.length, 1);

    const latestSelected = selectFeaturedCards(pool, {
      mode: 'latest',
      format: 'All',
      count: 8,
      nowMs,
      productSets: PRODUCT_SETS,
      groupByMemberId: consolidated.pairedGroupByMemberId,
    });
    assert.equal(latestSelected.length, 1);
    assert.equal(latestSelected[0].id, 'bsc40-011');

    const consoleErrors: unknown[][] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args);
    };
    try {
      const cardsById = {
        [promoOriginal.id]: promoOriginal,
        [laterReprint.id]: laterReprint,
      };
      renderToStaticMarkup(
        React.createElement(CatalogMenuView, {
          productSets: PRODUCT_SETS,
          cards: pool,
          cardsById,
          groupByMemberId: consolidated.pairedGroupByMemberId,
          activeDeckQtyMap: {},
          activeFormat: 'All',
          currentUser: null,
          authReady: true,
          isAdmin: false,
          sharedFeaturedMode: 'random',
          rotationNowMs: nowMs,
          onChangeFormat: () => {},
          onOpenSetInSearch: () => {},
          onOpenSearch: () => {},
          onSelectCard: () => {},
          onAddToDeck: () => {},
        })
      );
    } finally {
      console.error = origError;
    }

    const dupKeyErrors = consoleErrors.filter((args) =>
      args.some((a) => String(a).includes('Encountered two children with the same key'))
    );
    assert.equal(dupKeyErrors.length, 0, 'CatalogMenuView must never emit duplicate React key errors');
  });
});
