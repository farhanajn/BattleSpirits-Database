import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card.ts';
import {
  INITIAL_FILTER_STATE,
  filterConsolidatedCatalogCards,
  getCardMemberSetCodes,
  matchesCardSetMembership,
} from '../src/utils/cardFilterNormalization.ts';
import { consolidateCatalogCards } from '../src/utils/reprintConsolidation.ts';
import { synchronizeAndIndexSets } from '../src/utils/setMetadataSync.ts';
import { computeCardCountsBySetCode, matchSetsForUnifiedQuery } from '../src/utils/unifiedSearch.ts';
import { CatalogMenuView } from '../src/components/CatalogMenuView.tsx';

const ROOT = process.cwd();
const CATALOG_GZ = path.join(ROOT, 'public', 'cards.json.gz');
const CATALOG_META = path.join(ROOT, 'public', 'cards.json.gz.meta.json');
const BACKUP_GZ = path.join(
  ROOT,
  '.staging',
  'backups-e6-p671756',
  '20261228T130500Z',
  'cards.json.gz'
);

const AUTHORIZED_FIVE_IDS = [
  'bsc51-bsc37-rv002-rv',
  'bsc51-bsc37-rv007-rv',
  'bsc51-bsc37-rv010-rv',
  'bsc51-bsc37-rv012-rv',
  'bsc51-bsc37-xx01',
];

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function loadGz(p: string) {
  const gz = fs.readFileSync(p);
  const raw = zlib.gunzipSync(gz);
  return {
    gz,
    raw,
    data: JSON.parse(raw.toString('utf8')) as {
      cards: BattleSpiritsCard[];
      sets: ProductSet[];
    },
  };
}

const cur = loadGz(CATALOG_GZ);
const prev = loadGz(BACKUP_GZ);
const indexedSets = synchronizeAndIndexSets([cur.data.sets], cur.data.cards);
const consolidated = consolidateCatalogCards(cur.data.cards, indexedSets.sets);
const knownSetCodes = new Set<string>(['TOKENS', 'REVIVAL', ...indexedSets.byCode.keys()]);
const filterCtx = {
  knownSetCodes,
  indexedSetDirectory: indexedSets,
  setLookupByCode: indexedSets.byCode,
  preserveRequestedSort: true,
};
const countsBySet = computeCardCountsBySetCode(cur.data.cards);

test('P6.7.17.5.6 catalog diff modifies only originalSetCode and associatedSetCodes on the 5 authorized BSC51 records', () => {
  const meta = JSON.parse(fs.readFileSync(CATALOG_META, 'utf8'));

  assert.equal(cur.data.cards.length, 15_630);
  assert.equal(new Set(cur.data.cards.map((c) => c.id)).size, 15_630);
  assert.equal(cur.data.sets.length, 329);
  assert.equal(new Set(cur.data.sets.map((s) => s.setCode)).size, 329);

  assert.equal(meta.gzipSha256, sha256(cur.gz));
  assert.equal(meta.decompressedSha256, sha256(cur.raw));
  assert.equal(meta.compressedBytes, cur.gz.length);
  assert.equal(meta.decompressedBytes, cur.raw.length);
  assert.equal(meta.cardCount, 15_630);
  assert.equal(meta.uniqueIdCount, 15_630);
  assert.equal(meta.setCount, 329);

  // Zero ProductSet modifications (BSC37.totalCardsInSet stays 24 per direct-record convention)
  assert.equal(cur.data.sets.length, prev.data.sets.length);
  for (let i = 0; i < prev.data.sets.length; i++) {
    assert.equal(
      JSON.stringify(cur.data.sets[i]),
      JSON.stringify(prev.data.sets[i]),
      `ProductSet mutated: ${prev.data.sets[i].setCode}`
    );
  }
  assert.equal(cur.data.sets.find((s) => s.setCode === 'BSC37')?.totalCardsInSet, 24);

  // Exactly 5 cards modified, only adding originalSetCode + associatedSetCodes
  const authSet = new Set(AUTHORIZED_FIVE_IDS);
  const modifiedIds: string[] = [];
  for (let i = 0; i < prev.data.cards.length; i++) {
    const before = prev.data.cards[i];
    const after = cur.data.cards[i];
    assert.equal(after.id, before.id, `Card ordering shifted at index ${i}`);
    if (authSet.has(after.id)) {
      assert.equal(after.setCode, 'BSC51');
      assert.equal(after.setName, before.setName);
      assert.equal(after.artworkImage, before.artworkImage);
      assert.equal(after.originalSetCode, 'BSC37');
      assert.deepEqual(after.associatedSetCodes, ['BSC37']);
      const stripped = { ...after };
      delete stripped.originalSetCode;
      delete stripped.associatedSetCodes;
      assert.equal(JSON.stringify(stripped), JSON.stringify(before), `Unexpected field change on ${after.id}`);
      modifiedIds.push(after.id);
    } else {
      assert.equal(JSON.stringify(after), JSON.stringify(before), `Unapproved card mutated: ${after.id}`);
    }
  }
  assert.deepEqual(modifiedIds.sort(), [...AUTHORIZED_FIVE_IDS].sort());

  // Protected offlineCardStore.ts unchanged
  assert.equal(
    sha256(fs.readFileSync(path.join(ROOT, 'src', 'utils', 'offlineCardStore.ts'))),
    '2bc5132b48bc4c08a99b523597ac2e658540b103a26020f38a0e6cd341bf4a82'
  );
});

test('P6.7.17.5.6 unifies BSC37 count across text search, set filter, Matching Expansions, and unique IDs at 29 while keeping BSC51 at 103', () => {
  const bsc37Text = filterConsolidatedCatalogCards(
    consolidated,
    { ...INITIAL_FILTER_STATE, search: 'bsc37', sortBy: 'number' },
    filterCtx
  );
  const bsc37SetFilter = filterConsolidatedCatalogCards(
    consolidated,
    { ...INITIAL_FILTER_STATE, setCode: 'BSC37', sortBy: 'number' },
    filterCtx
  );
  const bsc37PrefixedText = filterConsolidatedCatalogCards(
    consolidated,
    { ...INITIAL_FILTER_STATE, search: 'set BSC37', sortBy: 'number' },
    filterCtx
  );
  const bsc37Matches = matchSetsForUnifiedQuery('bsc37', indexedSets, {
    knownSetCodes,
    cardCountsBySetCode: countsBySet,
  });
  const bsc37ExpansionMatch = bsc37Matches.find((m) => m.set.setCode === 'BSC37');

  assert.equal(bsc37Text.cards.length, 29, 'BSC37 text search must return 29');
  assert.equal(bsc37SetFilter.cards.length, 29, 'BSC37 set filter must return 29');
  assert.equal(bsc37PrefixedText.cards.length, 29, 'set BSC37 query must return 29');
  assert.equal(countsBySet.get('BSC37'), 29, 'BSC37 count helper must return 29');
  assert.equal(bsc37ExpansionMatch?.cardCount, 29, 'BSC37 Matching Expansions must report 29');

  const uniqueFilterIds = new Set(bsc37SetFilter.cards.map((c) => c.id));
  const uniqueTextIds = new Set(bsc37Text.cards.map((c) => c.id));
  assert.equal(uniqueFilterIds.size, 29);
  assert.equal(uniqueTextIds.size, 29);
  assert.deepEqual(uniqueTextIds, uniqueFilterIds);

  // CatalogMenuView renders the derived associated count (29) for BSC37 and 103 for BSC51
  const noop = () => {};
  const menuHtml = renderToStaticMarkup(
    React.createElement(CatalogMenuView, {
      isActive: true,
      activeFormat: 'All',
      onChangeFormat: noop,
      cards: cur.data.cards,
      cardsById: Object.fromEntries(cur.data.cards.map((c) => [c.id, c])),
      productSets: cur.data.sets.filter((s) => s.setCode === 'BSC37' || s.setCode === 'BSC51'),
      activeDeckQtyMap: {},
      onSelectCard: noop,
      onAddToDeck: noop,
      onOpenSetInSearch: noop,
      onOpenSearch: noop,
      rotationNowMs: Date.parse('2026-12-28T12:00:00Z'),
    })
  );
  assert.match(menuHtml, /BSC37[\s\S]*?tabular-nums whitespace-nowrap">29<span/);
  assert.match(menuHtml, /BSC51[\s\S]*?tabular-nums whitespace-nowrap">103<span/);

  // BSC51 stays at exactly 103
  const bsc51SetFilter = filterConsolidatedCatalogCards(
    consolidated,
    { ...INITIAL_FILTER_STATE, setCode: 'BSC51', sortBy: 'number' },
    filterCtx
  );
  assert.equal(countsBySet.get('BSC51'), 103);
  assert.equal(bsc51SetFilter.cards.length, 103);

  // Each of the 5 BSC51 records appears once in BSC37 and once in BSC51, retaining BSC51 primary badge
  for (const id of AUTHORIZED_FIVE_IDS) {
    const inBsc37 = bsc37SetFilter.cards.filter((c) => c.id === id);
    const inBsc51 = bsc51SetFilter.cards.filter((c) => c.id === id);
    assert.equal(inBsc37.length, 1, `${id} must appear once in BSC37`);
    assert.equal(inBsc51.length, 1, `${id} must appear once in BSC51`);
    assert.equal(inBsc37[0].setCode, 'BSC51', `${id} primary printing setCode must remain BSC51`);
    assert.equal(inBsc37[0].originalSetCode, 'BSC37');
    assert.deepEqual(inBsc37[0].associatedSetCodes, ['BSC37']);
  }

  // The 3 paired BSC37/BSC51 reprints (BSC37-001, BSC37-007, BSC37-009) stay consolidated once
  for (const num of ['BSC37-001', 'BSC37-007', 'BSC37-009']) {
    const matchesInBsc37 = bsc37SetFilter.cards.filter((c) => c.cardNumber === num);
    assert.equal(matchesInBsc37.length, 1, `${num} must remain consolidated once in BSC37`);
  }
});

test('P6.7.17.5.6 helper preserves unverified prefix separation, virtual hubs, and deduplicates duplicate inputs', () => {
  // Unverified cross-prefix card (no association metadata) must NOT match prefix set
  const unverified = cur.data.cards.find(
    (c) => c.setCode === 'BSC51' && c.cardNumber.startsWith('BSC33-')
  );
  assert.ok(unverified, 'Expected an unverified BSC33-prefixed card in BSC51');
  assert.equal(unverified.originalSetCode, undefined);
  assert.equal(unverified.associatedSetCodes, undefined);
  assert.deepEqual(getCardMemberSetCodes(unverified), ['BSC51']);
  assert.equal(matchesCardSetMembership(unverified, 'BSC33'), false);
  assert.equal(matchesCardSetMembership(unverified, 'BSC51'), true);
  assert.equal(countsBySet.get('BSC33'), undefined);

  // Virtual hubs unchanged
  assert.equal(countsBySet.get('TOKENS'), 4);
  assert.equal(countsBySet.get('REVIVAL'), 877);

  // Duplicate card objects with identical ID are deduplicated per set
  const sample = cur.data.cards.find((c) => c.id === 'bsc51-bsc37-xx01')!;
  const dedupedCounts = computeCardCountsBySetCode([sample, { ...sample }]);
  assert.equal(dedupedCounts.get('BSC37'), 1);
  assert.equal(dedupedCounts.get('BSC51'), 1);
});
