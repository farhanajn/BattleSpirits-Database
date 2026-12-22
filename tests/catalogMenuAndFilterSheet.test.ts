import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BATTLE_SPIRITS_CARDS, PRODUCT_SETS } from '../src/data/cards';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card';
import {
  CatalogMenuView,
  resolveCatalogDisplayReleaseDate,
} from '../src/components/CatalogMenuView';
import { FilterControls, FilterSheet } from '../src/components/FilterSheet';
import {
  COST_BRACKET_OPTIONS,
  INITIAL_FILTER_STATE,
} from '../src/utils/cardFilterNormalization';
import {
  isEligibleFeaturedCard,
  selectFeaturedCards,
  selectLatestFeaturedCards,
  selectRandomFeaturedCards,
} from '../src/utils/featuredCards';

function makeCard(overrides: Partial<BattleSpiritsCard>): BattleSpiritsCard {
  return {
    id: overrides.id || 'fc-1',
    cardNumber: overrides.cardNumber || 'BS01-001',
    name: overrides.name || 'Sample Spirit',
    jpName: overrides.jpName || 'サンプル',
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

function seededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

test('selectRandomFeaturedCards produces varied non-duplicate selections and excludes invalid/BSS01/WIKI cards', () => {
  const validPool = BATTLE_SPIRITS_CARDS.slice(0, 30);
  const invalidCards: BattleSpiritsCard[] = [
    makeCard({ id: 'bad-empty-name', cardNumber: 'BS01-990', name: '' }),
    makeCard({ id: 'bad-unknown-name', cardNumber: 'BS01-991', name: 'Unknown' }),
    makeCard({ id: 'bad-bss01', cardNumber: 'BSS01-001', setCode: 'BSS01', name: 'BSS01 Card' }),
    makeCard({ id: 'bad-wiki-num', cardNumber: 'WIKI', name: 'Placeholder Wiki Card' }),
    makeCard({ id: 'bad-no-formats', cardNumber: 'BS01-992', formats: [] }),
    makeCard({ id: 'bad-missing-art', cardNumber: 'BS01-993', artworkStatus: 'missing' }),
    makeCard({ id: 'bad-unavail-art', cardNumber: 'BS01-994', artworkStatus: 'unavailable' }),
    makeCard({ id: 'bad-broken-art', cardNumber: 'BS01-995', artworkStatus: 'broken' }),
    makeCard({ id: 'bad-unverified-art', cardNumber: 'BS01-996', artworkVerified: false }),
    makeCard({ id: 'bad-empty-art', cardNumber: 'BS01-997', artworkImage: '' }),
  ];

  for (const bad of invalidCards) {
    assert.equal(isEligibleFeaturedCard(bad), false, `Expected ${bad.id} to be ineligible`);
  }

  const combined = [...invalidCards, ...validPool];
  const drawA = selectRandomFeaturedCards(combined, {
    format: 'All',
    count: 8,
    rng: seededRng(101),
  });
  const drawB = selectRandomFeaturedCards(combined, {
    format: 'All',
    count: 8,
    rng: seededRng(2026),
  });

  assert.equal(drawA.length, 8);
  assert.equal(drawB.length, 8);
  assert.equal(new Set(drawA.map((c) => c.id)).size, 8, 'Random selection must never contain duplicates');
  assert.equal(new Set(drawB.map((c) => c.id)).size, 8, 'Random selection must never contain duplicates');

  const idsA = drawA.map((c) => c.id);
  const idsB = drawB.map((c) => c.id);
  assert.notDeepEqual(idsA, idsB, 'Different random seeds must yield different selections');

  const invalidIds = new Set(invalidCards.map((c) => c.id));
  for (const card of [...drawA, ...drawB]) {
    assert.ok(!invalidIds.has(card.id), `Invalid card ${card.id} leaked into random featured cards`);
  }
});

test('selectLatestFeaturedCards strictly sorts by actual database creation/import timestamp descending', () => {
  // Note: low-numbered BS01 card imported MORE RECENTLY than high-numbered BS99 card
  // proves sorting uses actual creation/import timestamps rather than assuming higher cardNumber/setCode = newer.
  const newlyImportedLowNum = makeCard({
    id: 'wiki-bs01-005-new',
    cardNumber: 'BS01-005',
    setCode: 'BS01',
    name: 'Newly Imported Low-Numbered Card',
    importedAt: '2026-11-24T08:00:00.000Z',
  });
  const olderImportedHighNum = makeCard({
    id: 'wiki-bs77-099-older',
    cardNumber: 'BS77-099',
    setCode: 'BS77',
    name: 'Older Imported High-Numbered Card',
    importedAt: '2026-11-20T08:00:00.000Z',
  });
  const newestCloudCard = makeCard({
    id: 'cloud-sd01-001',
    cardNumber: 'SD01-001',
    setCode: 'SD01',
    name: 'Most Recently Published Cloud Card',
    createdAt: '2026-11-24T12:30:00.000Z',
  });
  const legacyNoTimestampLatestSet = makeCard({
    id: 'legacy-bs77-001',
    cardNumber: 'BS77-001',
    setCode: 'BS77',
    name: 'Legacy BS77 Without Timestamp',
  });
  const legacyNoTimestampOldSet = makeCard({
    id: 'legacy-bs01-001',
    cardNumber: 'BS01-001',
    setCode: 'BS01',
    name: 'Legacy BS01 Without Timestamp',
  });

  const afterImportWindowMs = new Date(2026, 10, 25, 0, 0, 0).getTime();
  const ordered = selectLatestFeaturedCards(
    [
      legacyNoTimestampOldSet,
      olderImportedHighNum,
      legacyNoTimestampLatestSet,
      newlyImportedLowNum,
      newestCloudCard,
    ],
    {
      format: 'All',
      count: 5,
      nowMs: afterImportWindowMs,
      productSets: PRODUCT_SETS,
    }
  );

  assert.deepEqual(
    ordered.map((c) => c.id),
    [
      'cloud-sd01-001',
      'wiki-bs01-005-new',
      'wiki-bs77-099-older',
      'legacy-bs77-001',
      'legacy-bs01-001',
    ]
  );

  // Safe fallback must NOT mutate historical cards to invent fake dates
  assert.equal(legacyNoTimestampLatestSet.createdAt, undefined);
  assert.equal(legacyNoTimestampLatestSet.importedAt, undefined);

  // Also test selectFeaturedCards dispatcher
  const latestViaDispatch = selectFeaturedCards(
    [legacyNoTimestampOldSet, newlyImportedLowNum, newestCloudCard],
    {
      mode: 'latest',
      format: 'All',
      count: 2,
      nowMs: afterImportWindowMs,
      productSets: PRODUCT_SETS,
    }
  );
  assert.deepEqual(
    latestViaDispatch.map((c) => c.id),
    ['cloud-sd01-001', 'wiki-bs01-005-new']
  );
});

test('CatalogMenuView renders daily local Featured Cards schedule, removes Browse by Attribute and Refresh, and hides mode controls from non-admins', () => {
  const cardsById: Record<string, BattleSpiritsCard> = {};
  for (const c of BATTLE_SPIRITS_CARDS) {
    cardsById[c.id] = c;
  }

  const html = renderToStaticMarkup(
    React.createElement(CatalogMenuView, {
      productSets: PRODUCT_SETS,
      cards: BATTLE_SPIRITS_CARDS,
      cardsById,
      activeDeckQtyMap: {},
      activeFormat: 'All',
      currentUser: null,
      authReady: true,
      isAdmin: false,
      sharedFeaturedMode: 'random',
      rotationNowMs: new Date(2026, 10, 24, 9, 15, 0).getTime(),
      onChangeFormat: () => {},
      onOpenSetInSearch: () => {},
      onOpenSearch: () => {},
      onSelectCard: () => {},
      onAddToDeck: () => {},
    })
  );

  assert.equal(
    html.includes('Browse by Attribute'),
    false,
    'Browse by Attribute must be completely removed from CatalogMenuView'
  );
  assert.equal(
    html.includes('Shuffle featured cards'),
    false,
    'Client-side Refresh/Shuffle button must be removed so selection stays fixed all day'
  );
  assert.equal(
    html.includes('aria-label="Featured cards display mode"'),
    false,
    'Non-admin users must NOT see Featured Cards mode switcher controls'
  );
  assert.ok(html.includes('Featured Cards'), 'Featured Cards section must render');
  assert.ok(html.includes('Daily Rotation · Nov 24, 2026'), 'Daily local rotation date must render');
  assert.ok(html.includes('All Product Sets Directory'), 'Product Sets Directory must remain intact');
});

test('FilterControls and FilterSheet retain Attribute Color filters, render new Cost Bracket options (0-9, 10+), and include Filter Category search', () => {
  const html = renderToStaticMarkup(
    React.createElement(FilterSheet, {
      open: true,
      resultCount: 42,
      onClose: () => {},
      filters: INITIAL_FILTER_STATE,
      availableSets: PRODUCT_SETS.slice(0, 5).map((s) => ({
        setCode: s.setCode,
        name: s.name,
        category: s.category,
      })),
      availableFamilies: ['Terra Dragon', 'Astral Dragon'],
      availableKeywords: ['Awaken'],
      onChange: () => {},
      onReset: () => {},
    })
  );

  // Attribute Color filters remain preserved in Search/Filter panel
  assert.ok(html.includes('Attribute Color'));
  assert.ok(html.includes('Multi-Color'));
  for (const color of ['Red', 'Purple', 'White', 'Yellow', 'Green', 'Blue']) {
    assert.ok(html.includes(color), `FilterSheet must keep Attribute Color "${color}"`);
  }

  // New Cost Bracket options rendered; legacy ranges removed
  for (const bracket of COST_BRACKET_OPTIONS) {
    assert.ok(html.includes(`>${bracket}<`), `FilterSheet must render cost button "${bracket}"`);
  }
  assert.equal(html.includes('>0-2<'), false, 'Legacy 0-2 bracket must be removed');
  assert.equal(html.includes('>3-4<'), false, 'Legacy 3-4 bracket must be removed');
  assert.equal(html.includes('>5-6<'), false, 'Legacy 5-6 bracket must be removed');
  assert.equal(html.includes('>7+<'), false, 'Legacy 7+ bracket must be removed');

  // Filter category search input & category markers exist (mobile sheet uses mobile- prefix to prevent duplicate DOM IDs)
  assert.ok(html.includes('id="mobile-filter-category-search"'));
  assert.ok(html.includes('data-filter-category="set"'));
  assert.ok(html.includes('data-filter-category="cost"'));
  assert.ok(html.includes('data-filter-category="color"'));
});

test('Desktop FilterControls and mobile FilterSheet use distinct #filter-set vs #mobile-filter-set IDs and show format-scoped set counts', () => {
  const sampleSets = PRODUCT_SETS.slice(0, 6).map((s) => ({
    setCode: s.setCode,
    name: s.name,
    category: s.category,
  }));

  const desktopHtml = renderToStaticMarkup(
    React.createElement(FilterControls, {
      filters: INITIAL_FILTER_STATE,
      availableSets: sampleSets,
      availableFamilies: ['Terra Dragon'],
      availableKeywords: ['Awaken'],
      onChange: () => {},
      onReset: () => {},
    })
  );
  assert.ok(desktopHtml.includes('id="filter-category-search"'));
  assert.ok(desktopHtml.includes('id="filter-set"'));
  assert.equal(desktopHtml.includes('id="mobile-filter-set"'), false);
  assert.ok(desktopHtml.includes('6 sets'));

  const mobileHtml = renderToStaticMarkup(
    React.createElement(FilterSheet, {
      open: true,
      resultCount: 10,
      onClose: () => {},
      filters: INITIAL_FILTER_STATE,
      availableSets: sampleSets,
      availableFamilies: ['Terra Dragon'],
      availableKeywords: ['Awaken'],
      onChange: () => {},
      onReset: () => {},
    })
  );
  assert.ok(mobileHtml.includes('id="mobile-filter-set"'));
  assert.equal(mobileHtml.includes('id="filter-set"'), false);
});

test('resolveCatalogDisplayReleaseDate displays exact official dates for generic/missing values and preserves specific/unmapped dates', () => {
  const approvedDisplayCases: Array<{ setCode: string; raw: string; expected: string }> = [
    { setCode: '26RBS03', raw: '2026', expected: 'Oct 17, 2026' },
    { setCode: '26RSD11', raw: '2026', expected: 'Dec 19, 2026' },
    { setCode: '26RSD12', raw: '2026', expected: 'Dec 26, 2026' },
    { setCode: '26RBS04', raw: '2026', expected: 'Jan 23, 2027' },
    { setCode: '26RCB03', raw: '2026', expected: 'Feb 27, 2027' },
    { setCode: '26RSD13', raw: '2026', expected: 'Feb 27, 2027' },
    { setCode: '26REB01', raw: '2026', expected: 'Mar 27, 2027' },
    { setCode: '26RSD14', raw: '2026', expected: 'Mar 27, 2027' },
    // Missing/empty date on an officially mapped set falls back cleanly
    { setCode: '26RBS03', raw: '', expected: 'Oct 17, 2026' },
    { setCode: '26RSD11', raw: '   ', expected: 'Dec 19, 2026' },
    // 26RCB02 keeps its existing exact display value
    { setCode: '26RCB02', raw: 'Dec 26, 2026', expected: 'Dec 26, 2026' },
    // Existing specific releaseDate values are preserved verbatim
    { setCode: 'BS77', raw: '21st November 2026', expected: '21st November 2026' },
    { setCode: '26RBS01', raw: 'Apr 2026', expected: 'Apr 2026' },
    { setCode: 'TOKENS', raw: '2025–2026+', expected: '2025–2026+' },
    { setCode: '26RBS03', raw: 'October 17, 2026', expected: 'October 17, 2026' },
    // Generic year with no official mapping retains original year
    { setCode: 'UNMAPPED-99', raw: '2028', expected: '2028' },
    // Missing or empty date with no official mapping preserves original empty display behavior
    { setCode: 'UNMAPPED-99', raw: '', expected: '' },
    { setCode: 'UNMAPPED-99', raw: '   ', expected: '' },
  ];

  for (const tc of approvedDisplayCases) {
    assert.equal(
      resolveCatalogDisplayReleaseDate({ setCode: tc.setCode, releaseDate: tc.raw }),
      tc.expected,
      `Display date mismatch for ${tc.setCode} with raw="${tc.raw}"`
    );
  }
});

test('CatalogMenuView applies resolveCatalogDisplayReleaseDate consistently in both list and grid views', () => {
  const mkSet = (setCode: string, name: string, releaseDate: string): ProductSet => ({
    setCode,
    category: 'Standard Booster',
    name,
    jpName: '',
    productType: 'Booster Set',
    releaseDate,
    formats: ['Standard', 'Eternal'],
    blockLabel: 'Standard Format',
    tagline: `${name} (${setCode})`,
    featuredCardId: `${setCode.toLowerCase()}-001`,
    colors: ['Red'],
    totalCardsInSet: 0,
    wikiUrl: '',
  });

  const testSets: ProductSet[] = [
    mkSet('26RBS03', 'The Ruler of Zekkai', '2026'),
    mkSet('26RSD11', 'Azure Wind', '2026'),
    mkSet('26RSD12', 'Aikatsu Standard Stage', '2026'),
    mkSet('26RCB02', 'Aikatsu New Sparkle', 'Dec 26, 2026'),
    mkSet('26RBS04', 'Flaming Sky', '2026'),
    mkSet('26RCB03', 'Gakuen Shining Idols', '2026'),
    mkSet('26RSD13', 'Gakuen Beginning Steps', '2026'),
    mkSet('26REB01', 'Power of Resurrection', '2026'),
    mkSet('26RSD14', 'The Bashin Trio', '2026'),
    mkSet('UNMAPPED-99', 'Unmapped Year Set', '2028'),
    mkSet('UNMAPPED-00', 'Unmapped Empty Set', ''),
  ];

  const html = renderToStaticMarkup(
    React.createElement(CatalogMenuView, {
      productSets: testSets,
      cards: BATTLE_SPIRITS_CARDS.slice(0, 5),
      cardsById: {},
      activeDeckQtyMap: {},
      activeFormat: 'All',
      currentUser: null,
      authReady: true,
      isAdmin: false,
      sharedFeaturedMode: 'random',
      rotationNowMs: new Date(2026, 11, 22, 9, 0, 0).getTime(),
      onChangeFormat: () => {},
      onOpenSetInSearch: () => {},
      onOpenSearch: () => {},
      onSelectCard: () => {},
      onAddToDeck: () => {},
    })
  );

  for (const label of [
    'Oct 17, 2026',
    'Dec 19, 2026',
    'Dec 26, 2026',
    'Jan 23, 2027',
    'Feb 27, 2027',
    'Mar 27, 2027',
    '2028',
  ]) {
    assert.ok(html.includes(label), `Rendered CatalogMenuView must include "${label}"`);
  }
  assert.ok(html.includes('Unmapped Empty Set'), 'Set with unmapped empty releaseDate must still render');

  // Verify both list and grid view branches call resolveCatalogDisplayReleaseDate(set)
  const source = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/CatalogMenuView.tsx'),
    'utf8'
  );
  const callMatches = source.match(/resolveCatalogDisplayReleaseDate\(set\)/g) || [];
  assert.equal(
    callMatches.length,
    2,
    'Both list and grid views in CatalogMenuView must call resolveCatalogDisplayReleaseDate(set)'
  );
  assert.equal(
    source.includes('{set.releaseDate}'),
    false,
    'List and grid views must not bypass resolveCatalogDisplayReleaseDate'
  );
});


