import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadAuthoritativeCatalogForTests } from './helpers/loadRealCatalog.ts';
import { synchronizeAndIndexSets } from '../src/utils/setMetadataSync.ts';
import { consolidateCatalogCards } from '../src/utils/reprintConsolidation.ts';
import {
  INITIAL_FILTER_STATE,
  filterConsolidatedCatalogCards,
} from '../src/utils/cardFilterNormalization.ts';
import {
  UNIFIED_SEARCH_PLACEHOLDER,
  computeCardCountsBySetCode,
  matchSetsForUnifiedQuery,
  parseUnifiedSearchUrlParams,
} from '../src/utils/unifiedSearch.ts';
import type { ProductSet } from '../src/types/card.ts';
import { UnifiedSetMatchesPanel } from '../src/components/UnifiedSetMatchesPanel.tsx';

const catalogData = loadAuthoritativeCatalogForTests();
const catalogSets = (Array.isArray(catalogData.sets) ? catalogData.sets : []) as ProductSet[];
const indexedSetDirectory = synchronizeAndIndexSets([catalogSets], catalogData.cards);
const consolidated = consolidateCatalogCards(catalogData.cards, indexedSetDirectory.sets);
const knownSetCodes = new Set<string>(['TOKENS', 'REVIVAL', ...indexedSetDirectory.byCode.keys()]);
const cardCountsBySetCode = computeCardCountsBySetCode(catalogData.cards);

function searchCards(query: string, extra: Partial<typeof INITIAL_FILTER_STATE> = {}) {
  return filterConsolidatedCatalogCards(
    consolidated,
    {
      ...INITIAL_FILTER_STATE,
      search: query,
      sortBy: query.trim() ? 'relevance' : 'newest',
      ...extra,
    },
    {
      knownSetCodes,
      indexedSetDirectory,
      setLookupByCode: indexedSetDirectory.byCode,
      preserveRequestedSort: true,
    }
  );
}

function searchSets(query: string, format: (typeof INITIAL_FILTER_STATE)['format'] = 'All') {
  return matchSetsForUnifiedQuery(query, indexedSetDirectory, {
    format,
    knownSetCodes,
    cardCountsBySetCode,
  });
}

test('Unified search placeholder and single-input UI contract in App.tsx', () => {
  const appSource = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
  assert.equal(
    UNIFIED_SEARCH_PLACEHOLDER,
    'Search cards, IDs, families, keywords, effects, set codes, or set names...'
  );
  assert.ok(
    appSource.includes('placeholder={UNIFIED_SEARCH_PLACEHOLDER}'),
    'App.tsx must use UNIFIED_SEARCH_PLACEHOLDER on the single global search input'
  );
  assert.ok(
    !appSource.includes('Set code or name (BS75, 43)...'),
    'Separate top-right set search input must be removed'
  );
  assert.ok(
    !appSource.includes('aria-label="Filter by set code or set name"'),
    'Separate top-right set search aria-label must be removed'
  );
  assert.ok(
    appSource.includes('UnifiedSetMatchesPanel'),
    'App.tsx must render UnifiedSetMatchesPanel for matching sets'
  );
  assert.ok(
    appSource.includes('Battle Spirits Wiki Results (Live Preview · Not Yet Imported)'),
    'Live Wiki preview distinction label must be preserved'
  );
});

test('Card name search: Siegwurm-Nova returns consolidated cards with no set clutter or duplicates', () => {
  const cardRes = searchCards('Siegwurm-Nova');
  const setRes = searchSets('Siegwurm-Nova');
  assert.ok(cardRes.cards.length >= 6, `Expected >= 6 Siegwurm-Nova matches, got ${cardRes.cards.length}`);
  assert.ok(
    cardRes.cards.some((c) => c.name.includes('Siegwurm-Nova')),
    'Must include Siegwurm-Nova'
  );
  const ids = new Set(cardRes.cards.map((c) => c.id));
  assert.equal(ids.size, cardRes.cards.length, 'Card results must contain zero duplicate IDs');
  assert.equal(setRes.length, 0, 'Card name query should not return unrelated sets');
});

test('Exact card ID and printed card number searches: BS09-X35, bs09-bs09-x35, and BS77-001', () => {
  const byNumber = searchCards('BS09-X35');
  const byId = searchCards('bs09-bs09-x35');
  const setMatchesForCardNum = searchSets('BS09-X35');
  const bs77001 = searchCards('BS77-001');
  const setMatchesForBs77001 = searchSets('BS77-001');

  assert.equal(byNumber.cards.length, 1, 'BS09-X35 should consolidate to 1 card entry');
  assert.equal(byNumber.cards[0].cardNumber, 'BS09-X35');
  assert.ok(byNumber.cards[0].name.includes('Siegwurm-Nova'));
  assert.equal(setMatchesForCardNum.length, 0, 'Card number BS09-X35 must not trigger false set matches');

  assert.equal(byId.cards.length, 1, 'Exact card ID bs09-bs09-x35 must match 1 card');
  assert.equal(byId.cards[0].id, 'bs09-bs09-x35');

  assert.equal(bs77001.cards.length, 1, 'BS77-001 must match exactly 1 card');
  assert.equal(bs77001.cards[0].name, 'Gyaivern');
  assert.equal(setMatchesForBs77001.length, 0, 'Card number BS77-001 must not trigger false set matches');
});

test('Set code searches: BS77 and 26RBS03 match exact expansion and static catalog cards', () => {
  const bs77Sets = searchSets('BS77');
  const bs77Cards = searchCards('BS77');
  assert.equal(bs77Sets.length, 1);
  assert.equal(bs77Sets[0].set.setCode, 'BS77');
  assert.equal(bs77Sets[0].matchReason, 'exact_code');
  assert.equal(bs77Sets[0].hasStaticCards, true);
  assert.equal(bs77Sets[0].cardCount, 118);
  assert.equal(bs77Cards.cards.length, 118);

  const rbs03Sets = searchSets('26RBS03');
  const rbs03Cards = searchCards('26RBS03');
  assert.equal(rbs03Sets.length, 1);
  assert.equal(rbs03Sets[0].set.setCode, '26RBS03');
  assert.equal(rbs03Sets[0].matchReason, 'exact_code');
  assert.equal(rbs03Sets[0].hasStaticCards, true);
  assert.equal(rbs03Sets[0].cardCount, 117);
  assert.equal(rbs03Cards.cards.length, 117);
});

test('Empty-set Wiki Live fallback: 26RSD11 resolves as metadata-only set with 0 offline cards', () => {
  const sets = searchSets('26RSD11');
  const cards = searchCards('26RSD11');

  assert.equal(sets.length, 1, '26RSD11 must match set metadata');
  assert.equal(sets[0].set.setCode, '26RSD11');
  assert.equal(sets[0].cardCount, 0);
  assert.equal(sets[0].hasStaticCards, false, '26RSD11 must be flagged for Wiki Live fallback');
  assert.equal(cards.cards.length, 0, '26RSD11 has 0 static catalog cards (must not auto-import)');

  const html = renderToStaticMarkup(
    React.createElement(UnifiedSetMatchesPanel, {
      query: '26RSD11',
      matchedSets: sets,
      onSelectSet: () => {},
    })
  );
  assert.ok(html.includes('26RSD11'));
  assert.ok(html.includes('0 offline · Wiki Live'));
});

test('Set name and dual card+set queries: Contract Saga, Dragon, and Burst return distinct sets and cards', () => {
  const contractSets = searchSets('Contract Saga');
  const contractCards = searchCards('Contract Saga');
  assert.ok(contractSets.length >= 18, `Expected >= 18 Contract Saga sets, got ${contractSets.length}`);
  assert.ok(contractCards.cards.length > 0, 'Contract Saga should also match cards');
  assert.equal(
    new Set(contractSets.map((s) => s.set.setCode)).size,
    contractSets.length,
    'Matched sets must contain zero duplicates'
  );

  const rulerSets = searchSets('The Ruler of Zekkai');
  assert.ok(rulerSets.some((s) => s.set.setCode === '26RBS03'));

  const dragonSets = searchSets('Dragon');
  const dragonCards = searchCards('Dragon');
  assert.ok(dragonSets.length >= 5, 'Dragon should match Dragon-named expansions');
  assert.ok(dragonCards.cards.length > 100, 'Dragon should match cards across family/name/effect');

  const burstSets = searchSets('Burst');
  const burstCards = searchCards('Burst');
  assert.ok(burstSets.some((s) => s.set.setCode === 'SD06'), 'Burst should match SD06 Burst Heroes');
  assert.ok(burstCards.cards.length > 100, 'Burst should match cards with Burst keyword/effect');

  const panelHtml = renderToStaticMarkup(
    React.createElement(UnifiedSetMatchesPanel, {
      query: 'Contract Saga',
      matchedSets: contractSets,
      onSelectSet: () => {},
    })
  );
  assert.ok(panelHtml.includes('Matching Expansions'));
  assert.ok(panelHtml.includes(`Show all ${contractSets.length} sets`));
});

test('Empty search and clearing search restore full unfiltered catalog state', () => {
  const unfiltered = searchCards('');
  const filtered = searchCards('BS09-X35');
  const cleared = searchCards('');
  assert.equal(filtered.cards.length, 1);
  assert.equal(cleared.cards.length, unfiltered.cards.length);
  assert.equal(searchSets('').length, 0);
});

test('Search combines cleanly with color and rarity filters', () => {
  const redX = searchCards('BS09-X35', { color: 'Red', rarity: ['X'] });
  const blueX = searchCards('BS09-X35', { color: 'Blue', rarity: ['X'] });
  const redC = searchCards('BS09-X35', { color: 'Red', rarity: ['C'] });
  assert.equal(redX.cards.length, 1);
  assert.equal(blueX.cards.length, 0);
  assert.equal(redC.cards.length, 0);

  const bs77RedX = searchCards('BS77', { color: 'Red', rarity: ['X'] });
  assert.ok(
    bs77RedX.cards.every((c) => c.rarity === 'X' && (c.colors?.includes('Red') || c.color === 'Red')),
    'All filtered cards must satisfy both color and rarity constraints'
  );
});

test('Legacy URL deep links fold setq cleanly into unified search without losing combined constraints', () => {
  assert.deepEqual(parseUnifiedSearchUrlParams(new URLSearchParams('tab=search&q=BS09-X35')), {
    search: 'BS09-X35',
    setQuery: '',
  });
  assert.deepEqual(parseUnifiedSearchUrlParams(new URLSearchParams('tab=search&setq=BS75')), {
    search: 'BS75',
    setQuery: '',
  });
  assert.deepEqual(
    parseUnifiedSearchUrlParams(new URLSearchParams('tab=search&setq=BS75&q=Dragon')),
    {
      search: 'Dragon',
      setQuery: 'BS75',
    }
  );
});
