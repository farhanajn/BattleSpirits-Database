import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { BattleSpiritsCard, FilterState, ProductSet } from '../src/types/card';
import {
  filterCatalogCards,
  filterConsolidatedCatalogCards,
  INITIAL_FILTER_STATE,
} from '../src/utils/cardFilterNormalization';
import { consolidateCatalogCards } from '../src/utils/reprintConsolidation';
import {
  computeCanonicalSetReleaseRank,
  parseReleaseDateToSortKey,
  resolveSetReleaseInfo,
} from '../src/utils/setChronology';
import { WIKI_SET_METADATA } from '../server/setMetadata';
import { synchronizeAndIndexSets } from '../src/utils/setMetadataSync';
import { PRODUCT_SETS } from '../src/data/cards';

const cardsJsonPath = path.resolve(process.cwd(), 'public/cards.json');
const cardsJsonRaw = JSON.parse(fs.readFileSync(cardsJsonPath, 'utf8')) as {
  sets?: ProductSet[];
  cards: BattleSpiritsCard[];
};
const REAL_CATALOG_SETS: ProductSet[] = Array.isArray(cardsJsonRaw.sets)
  ? cardsJsonRaw.sets
  : PRODUCT_SETS;
const REAL_CATALOG_CARDS: BattleSpiritsCard[] = Array.isArray(cardsJsonRaw.cards)
  ? cardsJsonRaw.cards
  : [];

function makeCard(
  overrides: Partial<BattleSpiritsCard> & Pick<BattleSpiritsCard, 'id' | 'cardNumber' | 'setCode'>
): BattleSpiritsCard {
  const { id, cardNumber, setCode, ...rest } = overrides;
  return {
    id,
    cardNumber,
    setCode,
    setName: rest.setName || setCode,
    name: rest.name || `Card ${cardNumber}`,
    jpName: rest.jpName || 'テストカード',
    color: rest.color || 'Red',
    type: rest.type || 'Spirit',
    rarity: rest.rarity || 'C',
    formats: rest.formats || ['Eternal'],
    blockIcon: rest.blockIcon || 'Eternal',
    restriction: rest.restriction || 'Unlimited',
    cost: rest.cost ?? 3,
    reduction: rest.reduction || {},
    symbols: rest.symbols || { Red: 1 },
    families: rest.families || ['Astral Dragon'],
    effects: rest.effects || [],
    keywords: rest.keywords || [],
    flavorText: '',
    illustrator: '',
    artworkImage: '',
    artVariant: 'dragon',
    wikiUrl: '',
    rulings: [],
    ...rest,
  };
}

function makeSet(overrides: Partial<ProductSet> & Pick<ProductSet, 'setCode'>): ProductSet {
  return {
    setCode: overrides.setCode,
    category: overrides.category || 'Booster',
    name: overrides.name || overrides.setCode,
    jpName: overrides.jpName || '',
    productType: overrides.productType || 'Booster Set',
    releaseDate: overrides.releaseDate || '',
    formats: overrides.formats || ['Eternal'],
    blockLabel: overrides.blockLabel || 'Eternal',
    tagline: overrides.tagline || '',
    featuredCardId: overrides.featuredCardId || `${overrides.setCode.toLowerCase()}-001`,
    colors: overrides.colors || ['Red'],
    totalCardsInSet: overrides.totalCardsInSet || 0,
    wikiUrl: overrides.wikiUrl || '',
  };
}

function makeFilters(overrides: Partial<FilterState> = {}): FilterState {
  return {
    ...INITIAL_FILTER_STATE,
    ...overrides,
  };
}

test('Search initial state defaults to Newest Set First with empty query and no 26RBS01 auto-filter', () => {
  assert.equal(INITIAL_FILTER_STATE.sortBy, 'newest');
  assert.equal(INITIAL_FILTER_STATE.search, '');
  assert.equal(INITIAL_FILTER_STATE.setQuery, '');
  assert.equal(INITIAL_FILTER_STATE.setCode, 'All');
  assert.equal(INITIAL_FILTER_STATE.format, 'All');

  const indexed = synchronizeAndIndexSets([PRODUCT_SETS, REAL_CATALOG_SETS], REAL_CATALOG_CARDS);
  const consolidated = consolidateCatalogCards(REAL_CATALOG_CARDS, indexed.sets);
  const releaseRankBySetCode = new Map<string, number>();
  indexed.sets.forEach((s, idx) => {
    const rank = computeCanonicalSetReleaseRank(s.setCode, s, indexed.sets.length - idx);
    releaseRankBySetCode.set(s.setCode.toUpperCase(), rank);
  });

  const result = filterConsolidatedCatalogCards(consolidated, INITIAL_FILTER_STATE, {
    knownSetCodes: new Set(['TOKENS', 'REVIVAL', ...indexed.byCode.keys()]),
    indexedSetDirectory: indexed,
    setLookupByCode: indexed.byCode,
    releaseRankBySetCode,
    preserveRequestedSort: true,
  });

  assert.ok(result.cards.length >= 2000);
  // First cards in Search MUST be from BS77 (Nov 21, 2026), NOT 26RBS01 (Apr 2026)
  assert.equal(result.cards[0].setCode, 'BS77');
  assert.equal(result.cards[0].cardNumber, 'BS77-001');
  assert.equal(result.cards[1].setCode, 'BS77');
  assert.equal(result.cards[1].cardNumber, 'BS77-002');
  assert.notEqual(result.cards[0].setCode, '26RBS01');

  // Even without App's releaseRankBySetCode map, filterCatalogCards & filterConsolidatedCatalogCards still land on BS77 first
  const directConsolidated = filterConsolidatedCatalogCards(consolidated, INITIAL_FILTER_STATE, {
    setLookupByCode: indexed.byCode,
  });
  assert.equal(directConsolidated.cards[0].setCode, 'BS77');
  assert.equal(directConsolidated.cards[0].cardNumber, 'BS77-001');

  const directRaw = filterCatalogCards(REAL_CATALOG_CARDS, INITIAL_FILTER_STATE, {
    setLookupByCode: indexed.byCode,
  });
  assert.equal(directRaw[0].setCode, 'BS77');
  assert.equal(directRaw[0].cardNumber, 'BS77-001');
});

test('Newest Set First orders Standard and Eternal sets chronologically by release date (BS77 before 26RBS03)', () => {
  const customSets: ProductSet[] = [
    makeSet({ setCode: 'BS77', releaseDate: '21st November 2026', formats: ['Eternal'] }),
    makeSet({ setCode: '26RBS03', releaseDate: 'October 17, 2026', formats: ['Standard', 'Eternal'] }),
    makeSet({ setCode: 'BS76', releaseDate: 'May 30th, 2026', formats: ['Eternal'] }),
    makeSet({ setCode: '26RBS01', releaseDate: 'Apr 2026', formats: ['Standard', 'Eternal'] }),
    makeSet({ setCode: 'RP26-STD', releaseDate: 'Apr 2026+', formats: ['Standard', 'Eternal'] }),
    makeSet({ setCode: 'BS75', releaseDate: 'February 14th, 2026', formats: ['Eternal'] }),
    makeSet({ setCode: 'CB34', releaseDate: 'March 29th, 2025', formats: ['Eternal'] }),
    makeSet({ setCode: 'BSC22', releaseDate: 'December 19th, 2015', formats: ['Eternal'] }),
    makeSet({ setCode: 'SD01', releaseDate: 'Sep 10, 2009', formats: ['Eternal'] }),
    makeSet({ setCode: 'BS01', releaseDate: 'Sep 13, 2008', formats: ['Eternal'] }),
    makeSet({ setCode: 'UNDATED-EX', releaseDate: 'Special Event', formats: ['Eternal'] }),
    makeSet({ setCode: 'NO-SET-CODE', releaseDate: '', formats: ['Eternal'] }),
  ];

  // Ensure resolveSetReleaseInfo picks up explicit day October 17, 2026 on 26RBS03 < Nov 21, 2026 BS77
  const bs77Info = resolveSetReleaseInfo('BS77', customSets[0]);
  const rbs03Info = resolveSetReleaseInfo('26RBS03', customSets[1]);
  assert.equal(bs77Info.sortKey, 20261121);
  assert.equal(rbs03Info.sortKey, 20261017);
  assert.ok(bs77Info.sortKey > rbs03Info.sortKey);

  // Deliberately pass 26RBS01 & BS01 first and unsorted card numbers within sets
  const scrambledCards: BattleSpiritsCard[] = [
    makeCard({ id: 'c-26rbs01', cardNumber: '26RBS01-001', setCode: '26RBS01', formats: ['Standard', 'Eternal'] }),
    makeCard({ id: 'c-bs01', cardNumber: 'BS01-001', setCode: 'BS01', formats: ['Eternal'] }),
    makeCard({ id: 'c-undated', cardNumber: 'EX-001', setCode: 'UNDATED-EX', formats: ['Eternal'] }),
    makeCard({ id: 'c-empty-set', cardNumber: 'UNK-001', setCode: '', formats: ['Eternal'] }),
    makeCard({ id: 'c-26rbs03-2', cardNumber: '26RBS03-010', setCode: '26RBS03', formats: ['Standard', 'Eternal'] }),
    makeCard({ id: 'c-26rbs03-1', cardNumber: '26RBS03-002', setCode: '26RBS03', formats: ['Standard', 'Eternal'] }),
    makeCard({ id: 'c-bs75', cardNumber: 'BS75-001', setCode: 'BS75', formats: ['Eternal'] }),
    makeCard({ id: 'c-bs77-x', cardNumber: 'BS77-X01', setCode: 'BS77', formats: ['Eternal'] }),
    makeCard({ id: 'c-bs77-10', cardNumber: 'BS77-10', setCode: 'BS77', formats: ['Eternal'] }),
    makeCard({ id: 'c-bs77-2', cardNumber: 'BS77-2', setCode: 'BS77', formats: ['Eternal'] }),
    makeCard({ id: 'c-bs77-001', cardNumber: 'BS77-001', setCode: 'BS77', formats: ['Eternal'] }),
    makeCard({ id: 'c-cb34', cardNumber: 'CB34-001', setCode: 'CB34', formats: ['Eternal'] }),
    makeCard({ id: 'c-bs76', cardNumber: 'BS76-001', setCode: 'BS76', formats: ['Eternal'] }),
    makeCard({ id: 'c-rp26', cardNumber: 'RP26-01', setCode: 'RP26-STD', formats: ['Standard', 'Eternal'] }),
    makeCard({ id: 'c-bsc22', cardNumber: 'BSC22-001', setCode: 'BSC22', formats: ['Eternal'] }),
    makeCard({ id: 'c-sd01', cardNumber: 'SD01-001', setCode: 'SD01', formats: ['Eternal'] }),
  ];

  const indexed = synchronizeAndIndexSets([customSets], scrambledCards);
  const sorted = filterCatalogCards(scrambledCards, makeFilters(), {
    setLookupByCode: indexed.byCode,
    indexedSetDirectory: indexed,
  });

  // Undated/empty sets must NEVER float above BS77 or 26RBS01
  assert.deepEqual(
    sorted.map((c) => c.id),
    [
      'c-bs77-001',
      'c-bs77-2',
      'c-bs77-10',
      'c-bs77-x',
      'c-26rbs03-1',
      'c-26rbs03-2',
      'c-bs76',
      'c-26rbs01',
      'c-rp26',
      'c-bs75',
      'c-cb34',
      'c-undated',
      'c-bsc22',
      'c-sd01',
      'c-bs01',
      'c-empty-set',
    ]
  );

  // Format filters remain independent and preserve newest-first ordering within each format
  const standardOnly = filterCatalogCards(scrambledCards, makeFilters({ format: 'Standard' }), {
    setLookupByCode: indexed.byCode,
    indexedSetDirectory: indexed,
  });
  assert.deepEqual(
    standardOnly.map((c) => c.id),
    ['c-26rbs03-1', 'c-26rbs03-2', 'c-26rbs01', 'c-rp26']
  );

  const eternalOnly = filterCatalogCards(scrambledCards, makeFilters({ format: 'Eternal' }), {
    setLookupByCode: indexed.byCode,
    indexedSetDirectory: indexed,
  });
  assert.equal(eternalOnly[0].id, 'c-bs77-001');
  assert.ok(!eternalOnly.some((c) => c.formats.includes('Standard')));

  // Filtering by a specific setCode sorts cards inside that set ascending by card number
  const bs77Only = filterCatalogCards(scrambledCards, makeFilters({ setCode: 'BS77' }), {
    setLookupByCode: indexed.byCode,
    indexedSetDirectory: indexed,
  });
  assert.deepEqual(
    bs77Only.map((c) => c.cardNumber),
    ['BS77-001', 'BS77-2', 'BS77-10', 'BS77-X01']
  );
});

test('Cards within BS77 and 26RBS01 sort ascending by card number in Newest Set First mode', () => {
  const indexed = synchronizeAndIndexSets([PRODUCT_SETS, REAL_CATALOG_SETS], REAL_CATALOG_CARDS);
  const bs77Cards = filterCatalogCards(REAL_CATALOG_CARDS, makeFilters({ setCode: 'BS77' }), {
    setLookupByCode: indexed.byCode,
    indexedSetDirectory: indexed,
  });
  assert.ok(bs77Cards.length >= 50);
  assert.equal(bs77Cards[0].cardNumber, 'BS77-001');
  assert.equal(bs77Cards[1].cardNumber, 'BS77-002');
  const idx010 = bs77Cards.findIndex((c) => c.cardNumber === 'BS77-010');
  const idx070 = bs77Cards.findIndex((c) => c.cardNumber === 'BS77-070');
  const idxX01 = bs77Cards.findIndex((c) => c.cardNumber === 'BS77-X01');
  const idxX15 = bs77Cards.findIndex((c) => c.cardNumber === 'BS77-X15');
  assert.ok(idx010 > 0 && idx070 > idx010 && idxX01 > idx070 && idxX15 > idxX01);
});

test('App and FilterSheet expose Newest Set First as default sort and preserve manual sort across navigation', () => {
  const appSource = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
  const filterSheetSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/FilterSheet.tsx'),
    'utf8'
  );

  // UI labels reflect "Newest Set First"
  assert.ok(
    appSource.includes('<option value="newest">Sort: Newest Set First</option>'),
    'App header sort dropdown must render "Sort: Newest Set First"'
  );
  assert.ok(
    filterSheetSource.includes('<option value="newest">Newest Set First</option>'),
    'FilterSheet sort dropdown must render "Newest Set First"'
  );

  // URL defaults & search-clear defaults resolve to 'newest', never 'number' or '26RBS01'
  assert.ok(
    appSource.includes("const defaultSortForQuery: SortOption = filters.search.trim() ? 'relevance' : 'newest';"),
    'buildUrlSearch must treat newest as empty-query default sort'
  );
  assert.ok(
    appSource.includes("if (!hadQuery && hasQuery && prev.sortBy === 'newest')"),
    'handleSearchQueryChange must transition from newest -> relevance on search input'
  );
  assert.ok(
    appSource.includes("else if (hadQuery && !hasQuery && prev.sortBy === 'relevance') {\n        nextSort = 'newest';"),
    'handleSearchQueryChange must return relevance -> newest when clearing search'
  );

  // Opening Search tab preserves existing filter/sort state without jumping to 26RBS01
  const openSearchMatch = appSource.match(/const openSearchTab = \(\) => \{[\s\S]*?\};/);
  assert.ok(openSearchMatch, 'openSearchTab must exist');
  assert.equal(
    openSearchMatch[0].includes('setFilters('),
    false,
    'openSearchTab must NOT reset filters or sortBy when navigating back to Search'
  );
  assert.equal(
    openSearchMatch[0].includes('26RBS01'),
    false,
    'openSearchTab must never auto-select 26RBS01'
  );
});

test('Phase E.6-P1.3: official release dates match across setChronology and setMetadata, including 26RCB02 unchanged', () => {
  const expected: Array<{
    code: string;
    iso: string;
    display: string;
    sortKey: number;
  }> = [
    { code: '26RBS03', iso: '2026-10-17', display: 'Oct 17, 2026', sortKey: 20261017 },
    { code: '26RSD11', iso: '2026-12-19', display: 'Dec 19, 2026', sortKey: 20261219 },
    { code: '26RSD12', iso: '2026-12-26', display: 'Dec 26, 2026', sortKey: 20261226 },
    { code: '26RCB02', iso: '2026-12-26', display: 'Dec 26, 2026', sortKey: 20261226 },
    { code: '26RBS04', iso: '2027-01-23', display: 'Jan 23, 2027', sortKey: 20270123 },
    { code: '26RCB03', iso: '2027-02-27', display: 'Feb 27, 2027', sortKey: 20270227 },
    { code: '26RSD13', iso: '2027-02-27', display: 'Feb 27, 2027', sortKey: 20270227 },
    { code: '26REB01', iso: '2027-03-27', display: 'Mar 27, 2027', sortKey: 20270327 },
    { code: '26RSD14', iso: '2027-03-27', display: 'Mar 27, 2027', sortKey: 20270327 },
  ];

  for (const row of expected) {
    const bareInfo = resolveSetReleaseInfo(row.code);
    assert.equal(bareInfo.source, 'official_date', `${row.code} must resolve from official_date`);
    assert.equal(bareInfo.releaseDate, row.iso, `${row.code} ISO date mismatch`);
    assert.equal(bareInfo.sortKey, row.sortKey, `${row.code} sortKey mismatch`);

    // Even when a ProductSet carries generic "2026", OFFICIAL_SET_RELEASE_DATES must drive sortKey
    const genericSet = makeSet({ setCode: row.code, releaseDate: '2026', formats: ['Standard', 'Eternal'] });
    const withGenericInfo = resolveSetReleaseInfo(row.code, genericSet);
    assert.equal(withGenericInfo.source, 'official_date', `${row.code} generic '2026' must fall back to official_date`);
    assert.equal(withGenericInfo.sortKey, row.sortKey, `${row.code} generic '2026' sortKey mismatch`);

    // server/setMetadata.ts must carry the matching official date and parse to the exact same sortKey & timestamp
    const meta = WIKI_SET_METADATA[row.code];
    assert.ok(meta, `WIKI_SET_METADATA missing ${row.code}`);
    assert.equal(meta.releaseDate, row.display, `WIKI_SET_METADATA[${row.code}].releaseDate mismatch`);
    const parsedMeta = parseReleaseDateToSortKey(meta.releaseDate);
    assert.ok(parsedMeta?.hasExplicitDay, `${row.code} metadata date must have explicit day`);
    assert.equal(parsedMeta.sortKey, row.sortKey, `${row.code} parsed metadata sortKey mismatch`);
    assert.equal(parsedMeta.timestampMs, bareInfo.releaseTimestampMs, `${row.code} timestamp mismatch`);
  }
});

test('Phase E.6-P1.3: newest-set sorting and equal-date tie-breaking honor official dates', () => {
  const genericSets: ProductSet[] = [
    makeSet({ setCode: '26RBS03', releaseDate: '2026', formats: ['Standard', 'Eternal'] }),
    makeSet({ setCode: 'BS77', releaseDate: '21st November 2026', formats: ['Eternal'] }),
    makeSet({ setCode: '26RSD11', releaseDate: '2026', formats: ['Standard', 'Eternal'] }),
    makeSet({ setCode: '26RSD12', releaseDate: '2026', formats: ['Standard', 'Eternal'] }),
    makeSet({ setCode: '26RCB02', releaseDate: 'Dec 26, 2026', formats: ['Standard', 'Eternal'] }),
    makeSet({ setCode: '26RBS04', releaseDate: '2026', formats: ['Standard', 'Eternal'] }),
    makeSet({ setCode: '26RCB03', releaseDate: '2026', formats: ['Standard', 'Eternal'] }),
    makeSet({ setCode: '26RSD13', releaseDate: '2026', formats: ['Standard', 'Eternal'] }),
    makeSet({ setCode: '26REB01', releaseDate: '2026', formats: ['Standard', 'Eternal'] }),
    makeSet({ setCode: '26RSD14', releaseDate: '2026', formats: ['Standard', 'Eternal'] }),
  ];

  // Equal-date pairs must produce identical base rank when tieBreaker is 0, and respect explicit tieBreaker otherwise
  for (const [a, b] of [
    ['26REB01', '26RSD14'],
    ['26RCB03', '26RSD13'],
  ] as const) {
    const rankA0 = computeCanonicalSetReleaseRank(a, genericSets.find((s) => s.setCode === a));
    const rankB0 = computeCanonicalSetReleaseRank(b, genericSets.find((s) => s.setCode === b));
    assert.equal(rankA0, rankB0, `Equal-date official sets ${a} and ${b} must share identical base rank`);

    const rankAHigher = computeCanonicalSetReleaseRank(a, genericSets.find((s) => s.setCode === a), 2);
    const rankBLower = computeCanonicalSetReleaseRank(b, genericSets.find((s) => s.setCode === b), 1);
    assert.ok(rankAHigher > rankBLower, `Explicit tieBreaker must break tie between ${a} and ${b}`);
  }

  // With generic metadata, 26RSD12 resolves via official_date (precisionBonus=3) while 26RCB02 carries explicit product_set_date (precisionBonus=2)
  const rsd12Meta = makeSet({ setCode: '26RSD12', releaseDate: 'Dec 26, 2026', formats: ['Standard', 'Eternal'] });
  const rcb02Meta = makeSet({ setCode: '26RCB02', releaseDate: 'Dec 26, 2026', formats: ['Standard', 'Eternal'] });
  assert.equal(
    computeCanonicalSetReleaseRank('26RSD12', rsd12Meta),
    computeCanonicalSetReleaseRank('26RCB02', rcb02Meta),
    'Equal-date sets with explicit day metadata must share identical base rank'
  );

  // Full newest-set sort check with explicit day metadata on all 10 sets
  const explicitSets: ProductSet[] = [
    makeSet({ setCode: '26RBS03', releaseDate: WIKI_SET_METADATA['26RBS03'].releaseDate, formats: ['Standard', 'Eternal'] }),
    makeSet({ setCode: 'BS77', releaseDate: '21st November 2026', formats: ['Eternal'] }),
    makeSet({ setCode: '26RSD11', releaseDate: WIKI_SET_METADATA['26RSD11'].releaseDate, formats: ['Standard', 'Eternal'] }),
    rsd12Meta,
    rcb02Meta,
    makeSet({ setCode: '26RBS04', releaseDate: WIKI_SET_METADATA['26RBS04'].releaseDate, formats: ['Standard', 'Eternal'] }),
    makeSet({ setCode: '26RCB03', releaseDate: WIKI_SET_METADATA['26RCB03'].releaseDate, formats: ['Standard', 'Eternal'] }),
    makeSet({ setCode: '26RSD13', releaseDate: WIKI_SET_METADATA['26RSD13'].releaseDate, formats: ['Standard', 'Eternal'] }),
    makeSet({ setCode: '26REB01', releaseDate: WIKI_SET_METADATA['26REB01'].releaseDate, formats: ['Standard', 'Eternal'] }),
    makeSet({ setCode: '26RSD14', releaseDate: WIKI_SET_METADATA['26RSD14'].releaseDate, formats: ['Standard', 'Eternal'] }),
  ];

  const scrambledCards: BattleSpiritsCard[] = [
    makeCard({ id: 'c-26rbs03', cardNumber: '26RBS03-001', setCode: '26RBS03', formats: ['Standard', 'Eternal'] }),
    makeCard({ id: 'c-26rsd11', cardNumber: '26RSD11-001', setCode: '26RSD11', formats: ['Standard', 'Eternal'] }),
    makeCard({ id: 'c-26reb01', cardNumber: '26REB01-001', setCode: '26REB01', formats: ['Standard', 'Eternal'] }),
    makeCard({ id: 'c-bs77', cardNumber: 'BS77-001', setCode: 'BS77', formats: ['Eternal'] }),
    makeCard({ id: 'c-26rsd14', cardNumber: '26RSD14-001', setCode: '26RSD14', formats: ['Standard', 'Eternal'] }),
    makeCard({ id: 'c-26rsd12', cardNumber: '26RSD12-001', setCode: '26RSD12', formats: ['Standard', 'Eternal'] }),
    makeCard({ id: 'c-26rbs04', cardNumber: '26RBS04-001', setCode: '26RBS04', formats: ['Standard', 'Eternal'] }),
    makeCard({ id: 'c-26rsd13', cardNumber: '26RSD13-001', setCode: '26RSD13', formats: ['Standard', 'Eternal'] }),
    makeCard({ id: 'c-26rcb02', cardNumber: '26RCB02-001', setCode: '26RCB02', formats: ['Standard', 'Eternal'] }),
    makeCard({ id: 'c-26rcb03', cardNumber: '26RCB03-001', setCode: '26RCB03', formats: ['Standard', 'Eternal'] }),
  ];

  const indexed = synchronizeAndIndexSets([explicitSets], scrambledCards);
  const sorted = filterCatalogCards(scrambledCards, makeFilters({ sortBy: 'newest' }), {
    setLookupByCode: indexed.byCode,
    indexedSetDirectory: indexed,
  });

  // Strict descending date order; equal-date pairs fall back to existing natural cardNumber tie-breaker
  assert.deepEqual(
    sorted.map((c) => c.setCode),
    [
      '26REB01',
      '26RSD14',
      '26RCB03',
      '26RSD13',
      '26RBS04',
      '26RCB02',
      '26RSD12',
      '26RSD11',
      'BS77',
      '26RBS03',
    ]
  );
});

