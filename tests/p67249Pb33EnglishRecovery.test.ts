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
  filterCatalogCards,
  filterConsolidatedCatalogCards,
  getCardMemberSetCodes,
  matchesCardSetMembership,
} from '../src/utils/cardFilterNormalization.ts';
import { consolidateCatalogCards } from '../src/utils/reprintConsolidation.ts';
import { computeCardCountsBySetCode } from '../src/utils/unifiedSearch.ts';
import { CardThumbnail } from '../src/components/CardThumbnail.tsx';
import { CardDetailSheet } from '../src/components/CardDetailSheet.tsx';
import { SearchCardGrid } from '../src/components/SearchCardGrid.tsx';

const ROOT = process.cwd();
const CATALOG_GZ = path.join(ROOT, 'public', 'cards.json.gz');
const CATALOG_META = path.join(ROOT, 'public', 'cards.json.gz.meta.json');

const EXPECTED_GZIP_BYTES = 4_628_931;
const EXPECTED_GZIP_SHA256 =
  'e4103f3ccfb4e0e2aa9d0bd134fe43c74d57ce7c7f226c7f30222c8316f05d85';
const EXPECTED_RAW_BYTES = 36_123_900;
const EXPECTED_RAW_SHA256 =
  '12b4ceb330e98096d81a9ed6007c3bfe80283b64cdb3640cc1ffc9d94420643d';
const EXPECTED_META_BYTES = 425;
const EXPECTED_META_SHA256 =
  'e2d2e5a432bba869471f7cb4333e8568c5870d387e093217733f60163687fccf';

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const gz = fs.readFileSync(CATALOG_GZ);
const raw = zlib.gunzipSync(gz);
const metaBuf = fs.readFileSync(CATALOG_META);
const meta = JSON.parse(metaBuf.toString('utf8'));
const data = JSON.parse(raw.toString('utf8')) as {
  cards: BattleSpiritsCard[];
  sets: ProductSet[];
};
const byId = new Map(data.cards.map((c) => [c.id, c]));
const consolidated = consolidateCatalogCards(data.cards, data.sets);

const BASE_FILTER = {
  ...INITIAL_FILTER_STATE,
  sortBy: 'number' as const,
};

const EXPECTED_PB33: Array<{
  id: string;
  cardNumber: string;
  name: string;
  jpName: string;
  effectsCount: number;
  setCode: string;
  searchEn: string;
  wikiUrlFragment: string;
}> = [
  {
    id: 'pb33-pb33-001',
    cardNumber: 'PB33-001',
    name: 'The BladeEmperorTigerDeity Blade-Tiger',
    jpName: '刃皇虎神ブレイド・タイガー',
    effectsCount: 2,
    setCode: 'PB33',
    searchEn: 'BladeEmperorTigerDeity Blade-Tiger',
    wikiUrlFragment: 'battle-spirits.fandom.com/wiki/The_BladeEmperorTigerDeity_Blade-Tiger',
  },
  {
    id: 'pb33-pb33-002',
    cardNumber: 'PB33-002',
    name: 'Karmagia',
    jpName: 'カルマギア',
    effectsCount: 2,
    setCode: 'PB33',
    searchEn: 'Karmagia',
    wikiUrlFragment: 'battle-spirits.fandom.com/wiki/Karmagia',
  },
  {
    id: 'pb33-pb33-003',
    cardNumber: 'PB33-003',
    name: '［The One and Only］Place to Return',
    jpName: '[唯一無二]帰る場所',
    effectsCount: 3,
    setCode: 'PB33',
    searchEn: 'Place to Return',
    wikiUrlFragment: 'battle-spirits.fandom.com/wiki/',
  },
  {
    id: 'pb33-pb33-004',
    cardNumber: 'PB33-004',
    name: 'The Land of Rabbits',
    jpName: 'うさぎの国',
    effectsCount: 3,
    setCode: 'PB33',
    searchEn: 'The Land of Rabbits',
    wikiUrlFragment: 'battle-spirits.fandom.com/wiki/The_Land_of_Rabbits',
  },
  {
    id: 'pb33-pb33-005',
    cardNumber: 'PB33-005',
    name: 'The Intercepting Blue Sea City',
    jpName: '迎撃する蒼海都市',
    effectsCount: 4,
    setCode: 'PB33',
    searchEn: 'The Intercepting Blue Sea City',
    wikiUrlFragment: 'battle-spirits.fandom.com/wiki/The_Intercepting_Blue_Sea_City',
  },
  {
    id: 'pb33-pb33-006',
    cardNumber: 'PB33-006',
    name: 'Legend Tachibana ~And Thus Into Legend~',
    jpName: 'レジェンド立花 ～そして伝説へ～',
    effectsCount: 2,
    setCode: 'PB33',
    searchEn: 'Legend Tachibana',
    wikiUrlFragment: 'battle-spirits.fandom.com/wiki/Legend_Tachibana_~And_Thus_Into_Legend~',
  },
  {
    id: 'pb33-pb33-007',
    cardNumber: 'PB33-007',
    name: 'The FineWeatherCharisma Super Agressive Churupa',
    jpName: '快晴のカリスマ 超アグレッシブちゅるぱ',
    effectsCount: 3,
    setCode: 'PB33',
    searchEn: 'FineWeatherCharisma Super Agressive Churupa',
    wikiUrlFragment: 'battle-spirits.fandom.com/wiki/The_FineWeatherCharisma_Super_Agressive_Churupa',
  },
  {
    id: 'bsc50-pb33-008',
    cardNumber: 'PB33-008',
    name: 'The MoonlightBeauty Miracle',
    jpName: '月光の麗人ミラクル',
    effectsCount: 3,
    setCode: 'BSC50',
    searchEn: 'The MoonlightBeauty Miracle',
    wikiUrlFragment: 'battle-spirits.fandom.com/wiki/The_MoonlightBeauty_Miracle',
  },
];

test('P6.7.24.9 recovers verified community-wiki English names, effects, flavor text, and honest provenance on all 8 canonical PB33 cards', () => {
  assert.equal(gz.length, EXPECTED_GZIP_BYTES);
  assert.equal(sha256(gz), EXPECTED_GZIP_SHA256);
  assert.equal(raw.length, EXPECTED_RAW_BYTES);
  assert.equal(sha256(raw), EXPECTED_RAW_SHA256);
  assert.equal(metaBuf.length, EXPECTED_META_BYTES);
  assert.equal(sha256(metaBuf), EXPECTED_META_SHA256);

  assert.equal(meta.cardCount, 15_703);
  assert.equal(meta.uniqueIdCount, 15_703);
  assert.equal(meta.setCount, 329);
  assert.equal(data.cards.length, 15_703);
  assert.equal(new Set(data.cards.map((c) => c.id)).size, 15_703);
  assert.equal(data.sets.length, 329);

  // No duplicate synthetic pb33-pb33-008 record created; canonical ID stays bsc50-pb33-008
  assert.equal(byId.get('pb33-pb33-008'), undefined);

  for (const spec of EXPECTED_PB33) {
    const card = byId.get(spec.id);
    assert.ok(card, `Missing canonical PB33 card ${spec.id}`);
    assert.equal(card.cardNumber, spec.cardNumber);
    assert.equal(card.setCode, spec.setCode);
    assert.equal(card.name, spec.name);
    assert.equal(card.jpName, spec.jpName);
    assert.equal(card.effects.length, spec.effectsCount, `${spec.id} effects count`);
    assert.equal(card.effectLanguage, 'en', `${spec.id} effectLanguage`);
    assert.equal(card.effectSource, 'community-wiki', `${spec.id} effectSource`);
    assert.ok(card.flavorText.length > 0, `${spec.id} missing EN flavorText`);
    assert.ok(card.jpFlavorText && card.jpFlavorText.length > 0, `${spec.id} missing jpFlavorText`);
    assert.ok(card.illustrator.length > 0, `${spec.id} missing illustrator`);
    assert.ok(card.wikiUrl.includes(spec.wikiUrlFragment), `${spec.id} wikiUrl`);
    assert.ok(
      card.unavailableFields?.includes('officialEnglishName'),
      `${spec.id} must mark officialEnglishName unavailable`
    );
    assert.ok(
      card.unavailableFields?.includes('officialEnglishEffect'),
      `${spec.id} must mark officialEnglishEffect unavailable`
    );

    // No stray wiki markup in English effects
    for (const eff of card.effects) {
      for (const part of [eff.timing, eff.text]) {
        assert.equal(/\[\[|\]\]|\{\{|\}\}|<br|'''/i.test(part), false, `Stray markup in ${spec.id}: ${part}`);
      }
    }

    if (spec.id === 'bsc50-pb33-008') {
      assert.equal(card.originalSetCode, 'PB33');
      assert.deepEqual(card.associatedSetCodes, ['PB33']);
      assert.ok(card.artworkImage.includes('PB33-008.png'));
    } else {
      assert.ok(card.jpEffects && card.jpEffects.length > 0, `${spec.id} jpEffects must remain preserved`);
      assert.equal(card.artworkImage, '', `${spec.id} artworkImage must stay empty`);
      assert.equal(card.artworkVerified, false);
      assert.equal(card.artworkStatus, 'missing');
      assert.deepEqual(card.symbols, {});
      assert.ok(card.unavailableFields?.includes('symbols'));
      assert.ok(card.unavailableFields?.includes('artwork'));
      assert.equal(card.unavailableFields?.includes('flavorText'), false);
      assert.equal(card.unavailableFields?.includes('illustrator'), false);
    }
  }

  // Unified set counts unchanged
  const counts = computeCardCountsBySetCode(data.cards);
  assert.equal(counts.get('PB33'), 8);
  assert.equal(counts.get('PB09'), 15);
  assert.equal(counts.get('PB05'), 11);
  assert.equal(counts.get('PB08'), 18);
});

test('P6.7.24.9 verifies English primary display in card listings, search grid, and detail sheet plus bilingual search and PB09 cross-set parity', () => {
  // 1. CardThumbnail + SearchCardGrid + CardDetailSheet render English primary names & preserve JP names
  const pb33Res = filterConsolidatedCatalogCards(consolidated, { ...BASE_FILTER, setCode: 'PB33' });
  assert.equal(pb33Res.groups.length, 8);

  const gridHtml = renderToStaticMarkup(
    React.createElement(SearchCardGrid, {
      groups: pb33Res.groups,
      prefetchCards: pb33Res.cards,
      matchedPrintingByCanonicalId: pb33Res.matchedPrintingIdByCanonicalId,
      matchedSideByCanonicalId: pb33Res.matchedSideByCanonicalId,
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

  for (const spec of EXPECTED_PB33) {
    const card = byId.get(spec.id)!;
    const thumbHtml = renderToStaticMarkup(
      React.createElement(CardThumbnail, {
        card,
        deckQty: 0,
        onSelect: () => {},
        onAddToDeck: () => {},
      })
    );
    const escapedName = spec.name.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    assert.ok(thumbHtml.includes(escapedName), `CardThumbnail missing EN name for ${spec.id}`);
    assert.ok(gridHtml.includes(escapedName), `SearchCardGrid missing EN name for ${spec.id}`);

    const detailHtml = renderToStaticMarkup(
      React.createElement(CardDetailSheet, {
        card,
        deckQty: 0,
        activeDeckName: 'Test Deck',
        activeDeckFormat: 'Eternal',
        onClose: () => {},
        onUpdateDeckQty: () => {},
      })
    );
    assert.ok(detailHtml.includes(escapedName), `CardDetailSheet missing EN name for ${spec.id}`);
    assert.ok(detailHtml.includes('Japanese Name'), `CardDetailSheet missing Japanese Name row for ${spec.id}`);
    assert.ok(detailHtml.includes(spec.jpName), `CardDetailSheet missing JP name for ${spec.id}`);
    assert.ok(detailHtml.includes('English Card Effects'), `CardDetailSheet missing EN effects heading for ${spec.id}`);
  }

  // 2. Searching by English name and by Japanese name both return exact canonical records without duplicates
  for (const spec of EXPECTED_PB33) {
    const byEn = filterCatalogCards(data.cards, { ...BASE_FILTER, search: spec.searchEn });
    assert.ok(
      byEn.some((c) => c.id === spec.id),
      `EN search "${spec.searchEn}" must find ${spec.id}`
    );
    assert.equal(new Set(byEn.map((c) => c.id)).size, byEn.length, `No duplicate IDs for EN search "${spec.searchEn}"`);

    const byJp = filterCatalogCards(data.cards, { ...BASE_FILTER, search: spec.jpName });
    assert.ok(
      byJp.some((c) => c.id === spec.id),
      `JP search "${spec.jpName}" must find ${spec.id}`
    );
    assert.equal(new Set(byJp.map((c) => c.id)).size, byJp.length, `No duplicate IDs for JP search "${spec.jpName}"`);
  }

  // 3. PB09 cross-set search remains intact (PB09-002 A/B in both PB09 and BSC41)
  const faceA = byId.get('bsc41-pb09-002-a-c8134e51')!;
  const faceB = byId.get('bsc41-pb09-002-b-c00122e6')!;
  assert.deepEqual(getCardMemberSetCodes(faceA), ['BSC41', 'PB09']);
  assert.deepEqual(getCardMemberSetCodes(faceB), ['BSC41', 'PB09']);
  assert.equal(matchesCardSetMembership(faceA, 'PB09'), true);
  assert.equal(matchesCardSetMembership(faceA, 'BSC41'), true);
  assert.deepEqual(
    filterCatalogCards(data.cards, { ...BASE_FILTER, search: 'PB09-002 (A)', setCode: 'PB09' }).map((c) => c.id),
    ['bsc41-pb09-002-a-c8134e51']
  );
  assert.deepEqual(
    filterCatalogCards(data.cards, { ...BASE_FILTER, search: 'PB09-002 (B)', setCode: 'BSC41' }).map((c) => c.id),
    ['bsc41-pb09-002-b-c00122e6']
  );

  // 4. Backup diff guard when /tmp/p67249-backup/ exists locally
  const backupGz = '/tmp/p67249-backup/cards.json.gz';
  if (fs.existsSync(backupGz)) {
    const bData = JSON.parse(zlib.gunzipSync(fs.readFileSync(backupGz)).toString('utf8')) as {
      cards: BattleSpiritsCard[];
      sets: ProductSet[];
    };
    const bById = new Map(bData.cards.map((c) => [c.id, JSON.stringify(c)]));
    const modifiedIds = data.cards
      .filter((c) => bById.get(c.id) !== JSON.stringify(c))
      .map((c) => c.id)
      .sort();
    assert.deepEqual(
      modifiedIds,
      EXPECTED_PB33.map((s) => s.id).sort(),
      'Only the 8 canonical PB33 records may differ from the P6.7.24.8 backup'
    );
    assert.equal(JSON.stringify(data.sets), JSON.stringify(bData.sets), 'No ProductSet may be modified');
  }
});
