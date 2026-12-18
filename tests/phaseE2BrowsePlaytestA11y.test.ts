import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BattleSpiritsCard } from '../src/types/card.ts';
import { PRODUCT_SETS } from '../src/data/cards.ts';
import {
  advancePlaytestTurn,
  applyBattleSpiritsRedraw,
  calculateOpeningHandProbabilities,
  dealOpeningHand,
  hypergeometricAtLeastOne,
  moveHandCardToTrash,
  pickPeekedCardToHand,
  restoreTrashCardToHand,
  returnHandCardToBottom,
  returnPeekedToBottom,
  revealTopCards,
  takeLifeCardToHand,
} from '../src/utils/testHand.ts';
import { TestHandPanel } from '../src/components/TestHandPanel.tsx';
import { FilterControls, FilterSheet } from '../src/components/FilterSheet.tsx';
import { SearchCardGrid } from '../src/components/SearchCardGrid.tsx';
import {
  INITIAL_FILTER_STATE,
  normalizeCardColors,
  normalizeCardFamilies,
  normalizeCardTypes,
} from '../src/utils/cardFilterNormalization.ts';
import { consolidateCatalogCards } from '../src/utils/reprintConsolidation.ts';
import { sortSetsForFilterDropdown } from '../src/utils/setMetadataSync.ts';
import { DEFAULT_FIRESTORE_CATALOG_SYNC_FROZEN } from '../src/utils/catalogSyncFreeze.ts';

function makeCard(overrides: Partial<BattleSpiritsCard>): BattleSpiritsCard {
  return {
    id: overrides.id || 'card-1',
    cardNumber: overrides.cardNumber || 'BS01-001',
    name: overrides.name || 'Sample Spirit',
    jpName: overrides.jpName || 'サンプル',
    color: 'Red',
    type: 'Spirit',
    rarity: 'C',
    setCode: 'BS01',
    setName: 'BS01',
    formats: ['Standard', 'Eternal'],
    blockIcon: 'A',
    cost: 3,
    reduction: { Red: 1 },
    symbols: { Red: 1 },
    families: ['Terra Dragon'],
    effects: [],
    keywords: [],
    flavorText: '',
    illustrator: '',
    artworkImage: '',
    artVariant: 'dragon',
    wikiUrl: '',
    rulings: [],
    ...overrides,
  };
}

function deterministicRng(seed = 42): () => number {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

test('testHand playtest simulator handles Life, Reveal Top 3/5, Trash/Restore, Bottom, Turn Draw, and Redraw without losing cards', () => {
  const contract = makeCard({
    id: 'c-contract',
    cardNumber: 'CX01',
    name: 'Partner Dragon',
    rarity: 'CX',
    subtypeLabel: 'Contract Spirit',
    cost: 2,
  });
  const lowSpirit = makeCard({
    id: 'c-low',
    cardNumber: 'BS70-001',
    name: 'Scout Drake',
    cost: 2,
    type: 'Spirit',
  });
  const highSpirit = makeCard({
    id: 'c-high',
    cardNumber: 'BS70-010',
    name: 'Apex Wyrm',
    cost: 6,
    type: 'Spirit',
  });
  const nexusCard = makeCard({
    id: 'c-nexus',
    cardNumber: 'BS70-070',
    name: 'Crimson Shrine',
    cost: 3,
    type: 'Nexus',
  });
  const magicCard = makeCard({
    id: 'c-magic',
    cardNumber: 'BS70-080',
    name: 'Flame Burst',
    cost: 4,
    type: 'Magic',
  });

  const entries = [
    { card: contract, quantity: 3 },
    { card: lowSpirit, quantity: 10 },
    { card: highSpirit, quantity: 10 },
    { card: nexusCard, quantity: 9 },
    { card: magicCard, quantity: 8 },
  ]; // Total 40 cards

  const initial = dealOpeningHand(entries, {
    preferredContractId: contract.id,
    revealContract: true,
    handSize: 4,
    lifeSize: 5,
    rng: deterministicRng(100),
  });

  assert.equal(initial.revealedContract?.card.id, contract.id);
  assert.equal(initial.hand.length, 4);
  assert.equal(initial.life?.length, 5);
  assert.equal(initial.library.length, 30); // 40 - 1 contract - 4 hand - 5 life = 30
  assert.equal(initial.turnNumber, 1);

  // Reveal top 3 and pick 1 to hand, return rest to bottom
  const top3Order = initial.library.slice(0, 3).map((x) => x.instanceId);
  const afterPeek = revealTopCards(initial, 3);
  assert.equal(afterPeek.peeked?.length, 3);
  assert.equal(afterPeek.library.length, 27);

  const afterPick = pickPeekedCardToHand(afterPeek, top3Order[1]);
  assert.equal(afterPick.hand.length, 5);
  assert.equal(afterPick.peeked?.length, 2);

  const afterRestBottom = returnPeekedToBottom(afterPick);
  assert.equal(afterRestBottom.peeked?.length, 0);
  assert.equal(afterRestBottom.library.length, 29);
  assert.deepEqual(
    afterRestBottom.library.slice(-2).map((x) => x.instanceId),
    [top3Order[0], top3Order[2]]
  );

  // Trash a card and restore it
  const targetHandId = afterRestBottom.hand[0].instanceId;
  const afterTrash = moveHandCardToTrash(afterRestBottom, targetHandId);
  assert.equal(afterTrash.hand.length, 4);
  assert.equal(afterTrash.trash?.length, 1);

  const afterRestore = restoreTrashCardToHand(afterTrash, targetHandId);
  assert.equal(afterRestore.hand.length, 5);
  assert.equal(afterRestore.trash?.length, 0);

  // Return a card to bottom
  const bottomCardId = afterRestore.hand[0].instanceId;
  const afterBottom = returnHandCardToBottom(afterRestore, bottomCardId);
  assert.equal(afterBottom.hand.length, 4);
  assert.equal(afterBottom.library[afterBottom.library.length - 1].instanceId, bottomCardId);

  // Take 1 Life damage to hand
  const afterLife = takeLifeCardToHand(afterBottom);
  assert.equal(afterLife.life?.length, 4);
  assert.equal(afterLife.hand.length, 5);

  // Advance turn (+1 draw)
  const afterTurn = advancePlaytestTurn(afterLife);
  assert.equal(afterTurn.turnNumber, 2);
  assert.equal(afterTurn.hand.length, 6);
  assert.equal(afterTurn.library.length, 29);

  // Redraw preserves Life & clears any peeked cards back into library
  const peekedBeforeRedraw = revealTopCards(afterTurn, 5);
  const afterRedraw = applyBattleSpiritsRedraw(peekedBeforeRedraw, 4, deterministicRng(777));
  assert.equal(afterRedraw.hand.length, 4);
  assert.equal(afterRedraw.life?.length, 4);
  assert.equal(afterRedraw.peeked?.length, 0);
  assert.equal(afterRedraw.redrawCount, 1);
});

test('calculateOpeningHandProbabilities computes exact hypergeometric odds excluding 1 revealed Contract card', () => {
  // Verify known closed-form case: 1 - C(10-2, 4)/C(10, 4) = 1 - C(8,4)/C(10,4) = 1 - 70/210 = 2/3
  assert.ok(Math.abs(hypergeometricAtLeastOne(10, 2, 4) - 2 / 3) < 1e-12);

  const contract = makeCard({
    id: 'c-cx',
    name: 'Partner CX',
    rarity: 'CX',
    subtypeLabel: 'Contract Spirit',
    cost: 2,
    type: 'Spirit',
  });
  const cheapSpirit = makeCard({
    id: 'c-cheap',
    name: 'Cheap Spirit',
    cost: 2,
    type: 'Spirit',
  });
  const expensiveMagic = makeCard({
    id: 'c-magic',
    name: 'Big Magic',
    cost: 7,
    type: 'Magic',
  });

  const summary = calculateOpeningHandProbabilities(
    [
      { card: contract, quantity: 3 },
      { card: cheapSpirit, quantity: 20 },
      { card: expensiveMagic, quantity: 17 },
    ],
    { preferredContractId: contract.id, revealContract: true, handSize: 4 }
  );

  assert.equal(summary.revealedContractRemoved, true);
  assert.equal(summary.poolSize, 39); // 40 minus 1 revealed contract
  assert.equal(summary.handSize, 4);
  // Only 2 remaining contract copies + 20 cheap spirits = 22 cost<=3 cards in 39
  const expectedCost3 = hypergeometricAtLeastOne(39, 22, 4);
  assert.ok(Math.abs(summary.cost3OrLessChance - expectedCost3) < 1e-12);
  const expectedMagic = hypergeometricAtLeastOne(39, 17, 4);
  assert.ok(Math.abs(summary.magicChance - expectedMagic) < 1e-12);
});

test('TestHandPanel renders playtest controls, Life/Trash, and opening odds cleanly with no nested buttons', () => {
  const sampleEntries = [
    {
      card: makeCard({
        id: 'p-1',
        name: 'Partner Flame',
        rarity: 'CX',
        subtypeLabel: 'Contract Spirit',
        cost: 2,
      }),
      quantity: 3,
    },
    {
      card: makeCard({
        id: 'p-2',
        name: 'Roaring Drake',
        cost: 3,
        type: 'Spirit',
      }),
      quantity: 37,
    },
  ];

  const html = renderToStaticMarkup(
    React.createElement(TestHandPanel, {
      deckId: 'deck-test',
      deckName: 'Crimson Contract',
      resolvedEntries: sampleEntries,
      onInspectCard: () => {},
      onClose: () => {},
    })
  );

  assert.ok(html.includes('New Game'));
  assert.ok(html.includes('Redraw (New Rule)'));
  assert.ok(html.includes('Next Turn (+1)'));
  assert.ok(html.includes('Reveal Top 3'));
  assert.ok(html.includes('Reveal Top 5'));
  assert.ok(html.includes('Take 1 Life'));
  assert.ok(html.includes('Trash (0)'));
  assert.ok(html.includes('Opening 4-Card Hand Odds'));

  // Verify no nested <button> inside <button>
  let depth = 0;
  let maxDepth = 0;
  const tagRegex = /<\/?button\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(html)) !== null) {
    if (match[0].startsWith('</')) {
      depth = Math.max(0, depth - 1);
    } else {
      depth += 1;
      if (depth > maxDepth) maxDepth = depth;
    }
  }
  assert.equal(maxDepth, 1, 'TestHandPanel must never nest interactive <button> elements');
});

test('FilterControls renders quick-filter inputs for large set/family lists, clear buttons, and aria-pressed states', () => {
  const manySets = PRODUCT_SETS.slice(0, 20).map((s) => ({
    setCode: s.setCode,
    name: s.name,
    category: s.category,
  }));
  const manyFamilies = Array.from({ length: 20 }, (_, i) => `Family-${i + 1}`);

  const desktopHtml = renderToStaticMarkup(
    React.createElement(FilterControls, {
      filters: {
        ...INITIAL_FILTER_STATE,
        format: 'Standard',
        color: 'Red',
        setCode: manySets[0].setCode,
      },
      availableSets: manySets,
      availableFamilies: manyFamilies,
      availableKeywords: ['Awaken', 'Contract'],
      onChange: () => {},
      onReset: () => {},
    })
  );

  const expectedSetCount = sortSetsForFilterDropdown(manySets).length;
  assert.ok(expectedSetCount > 12);
  assert.ok(desktopHtml.includes('id="filter-set-search"'));
  assert.ok(desktopHtml.includes('id="filter-family-search"'));
  assert.ok(desktopHtml.includes(`${expectedSetCount} sets`));
  assert.ok(desktopHtml.includes('aria-pressed="true"'));
  assert.ok(desktopHtml.includes('Clear (Red)'));

  const mobileHtml = renderToStaticMarkup(
    React.createElement(FilterSheet, {
      open: true,
      resultCount: 15,
      onClose: () => {},
      filters: INITIAL_FILTER_STATE,
      availableSets: manySets,
      availableFamilies: manyFamilies,
      availableKeywords: ['Awaken'],
      onChange: () => {},
      onReset: () => {},
    })
  );

  assert.ok(mobileHtml.includes('aria-labelledby="mobile-filter-sheet-title"'));
  assert.ok(mobileHtml.includes('id="mobile-filter-sheet-title"'));
  assert.ok(mobileHtml.includes('id="mobile-filter-set-search"'));
});

test('SearchCardGrid displays polite live result summary', () => {
  const card = makeCard({ id: 'g-1', name: 'Live Count Dragon' });
  const consolidated = consolidateCatalogCards([card], PRODUCT_SETS);
  const html = renderToStaticMarkup(
    React.createElement(SearchCardGrid, {
      groups: consolidated.groups,
      prefetchCards: [card],
      matchedPrintingByCanonicalId: {},
      matchedSideByCanonicalId: {},
      activeDeckQtyMap: {},
      isActive: true,
      effectiveWikiQuery: '',
      wikiSearchLoading: false,
      uniqueWikiPreviewGroups: [],
      uniqueWikiPreviewCount: 0,
      isAdmin: false,
      adminLoading: false,
      onSelectCard: () => {},
      onAddToDeck: () => {},
      onRunWikiSearch: () => {},
      onNotify: () => {},
    })
  );

  assert.ok(html.includes('aria-live="polite"'));
  assert.ok(html.includes('Showing 1 of 1 matching card'));
});

test('cardFilterNormalization WeakMap caches stay accurate when card fields mutate in place', () => {
  const mutableCard = makeCard({
    id: 'mut-1',
    color: 'Red',
    type: 'Spirit',
    families: ['Terra Dragon'],
  });

  assert.deepEqual(normalizeCardColors(mutableCard), ['Red']);
  assert.deepEqual(normalizeCardTypes(mutableCard), ['Spirit']);
  assert.deepEqual(normalizeCardFamilies(mutableCard.families), ['Terra Dragon']);

  mutableCard.color = 'Blue';
  mutableCard.type = 'Nexus';
  mutableCard.families = ['Artificial Soldier'];

  assert.deepEqual(normalizeCardColors(mutableCard), ['Blue']);
  assert.deepEqual(normalizeCardTypes(mutableCard), ['Nexus']);
  assert.deepEqual(normalizeCardFamilies(mutableCard.families), ['Artificial Soldier']);
});

test('App, CardDetailSheet, and index.css preserve accessibility enhancements and Firestore freeze remains enabled', () => {
  assert.equal(DEFAULT_FIRESTORE_CATALOG_SYNC_FROZEN, true);

  const rootDir = path.resolve(import.meta.dirname, '..');
  const appSource = fs.readFileSync(path.join(rootDir, 'src/App.tsx'), 'utf8');
  const detailSource = fs.readFileSync(
    path.join(rootDir, 'src/components/CardDetailSheet.tsx'),
    'utf8'
  );
  const cssSource = fs.readFileSync(path.join(rootDir, 'src/index.css'), 'utf8');

  assert.ok(appSource.includes('href="#main-content"'));
  assert.ok(appSource.includes('id="main-content"'));
  assert.ok(appSource.includes("aria-current={active ? 'page' : undefined}"));
  assert.ok(appSource.includes('activeFilterChips'));
  assert.ok(appSource.includes('Clear Search Query'));
  assert.ok(appSource.includes("e.key === '/'"));

  assert.ok(detailSource.includes('openerFocusRef'));
  assert.ok(detailSource.includes('closeButtonRef'));
  assert.ok(detailSource.includes('full artwork preview'));

  assert.ok(cssSource.includes(':focus-visible'));
});
