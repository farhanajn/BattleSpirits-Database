import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import type { BattleSpiritsCard, FilterState, ProductSet } from '../src/types/card.ts';
import {
  filterCatalogCards,
  filterConsolidatedCatalogCards,
  getCardMemberSetCodes,
  matchesCardSetMembership,
} from '../src/utils/cardFilterNormalization.ts';
import { consolidateCatalogCards } from '../src/utils/reprintConsolidation.ts';
import { computeCardCountsBySetCode } from '../src/utils/unifiedSearch.ts';

const ROOT = process.cwd();
const CATALOG_GZ = path.join(ROOT, 'public', 'cards.json.gz');
const CATALOG_META = path.join(ROOT, 'public', 'cards.json.gz.meta.json');

const EXPECTED_GZIP_BYTES = 4_628_947;
const EXPECTED_GZIP_SHA256 =
  'fe6120afee965cc24b3dcfe311b35291bd8c872cb35c0a12f006ff4d9df27e57';
const EXPECTED_RAW_BYTES = 36_123_990;
const EXPECTED_RAW_SHA256 =
  'a143437177fb2be1955e28d7c13d3817d9eb594c9eff7029afd1f9c66c7013b3';
const EXPECTED_META_BYTES = 425;
const EXPECTED_META_SHA256 =
  '37c0682424126c687daecbd2a61f69c0994ee4c81f11742f23c2d468cdf9dd05';

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const BASE_FILTER: FilterState = {
  search: '',
  setCode: 'All',
  setQuery: '',
  format: 'All',
  version: 'All',
  color: 'All',
  type: [],
  rarity: [],
  costBracket: 'All',
  family: 'All',
  keyword: 'All',
  sortBy: 'number',
};

const gz = fs.readFileSync(CATALOG_GZ);
const raw = zlib.gunzipSync(gz);
const metaBuf = fs.readFileSync(CATALOG_META);
const meta = JSON.parse(metaBuf.toString('utf8'));
const data = JSON.parse(raw.toString('utf8')) as {
  cards: BattleSpiritsCard[];
  sets: ProductSet[];
};
const byId = new Map(data.cards.map((c) => [c.id, c]));
const consolidated = consolidateCatalogCards(data.cards);

test('P6.7.24.5 catalog integrity, 8 new native cards, PB05/PB33 metadata, and 7 single-record PB05 associations', () => {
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

  // 8 newly imported native cards
  const expectedNew: Array<{ id: string; cardNumber: string; setCode: string; jpName: string; rarity: string; type: string }> = [
    { id: 'pb05-pb05-d04', cardNumber: 'PB05-D04', setCode: 'PB05', jpName: '［チョコレート大作戦］ノア・フルール', rarity: 'X', type: 'Spirit' },
    { id: 'pb33-pb33-001', cardNumber: 'PB33-001', setCode: 'PB33', jpName: '刃皇虎神ブレイド・タイガー', rarity: 'PB', type: 'Spirit' },
    { id: 'pb33-pb33-002', cardNumber: 'PB33-002', setCode: 'PB33', jpName: 'カルマギア', rarity: 'PB', type: 'Magic' },
    { id: 'pb33-pb33-003', cardNumber: 'PB33-003', setCode: 'PB33', jpName: '[唯一無二]帰る場所', rarity: 'PB', type: 'Nexus' },
    { id: 'pb33-pb33-004', cardNumber: 'PB33-004', setCode: 'PB33', jpName: 'うさぎの国', rarity: 'PB', type: 'Nexus' },
    { id: 'pb33-pb33-005', cardNumber: 'PB33-005', setCode: 'PB33', jpName: '迎撃する蒼海都市', rarity: 'PB', type: 'Nexus' },
    { id: 'pb33-pb33-006', cardNumber: 'PB33-006', setCode: 'PB33', jpName: 'レジェンド立花 ～そして伝説へ～', rarity: 'PB', type: 'Magic' },
    { id: 'pb33-pb33-007', cardNumber: 'PB33-007', setCode: 'PB33', jpName: '快晴のカリスマ 超アグレッシブちゅるぱ', rarity: 'PB', type: 'Spirit' },
  ];
  for (const spec of expectedNew) {
    const card = byId.get(spec.id);
    assert.ok(card, `Missing new card ${spec.id}`);
    assert.equal(card.cardNumber, spec.cardNumber);
    assert.equal(card.setCode, spec.setCode);
    assert.equal(card.jpName, spec.jpName);
    assert.equal(card.rarity, spec.rarity);
    assert.equal(card.type, spec.type);
    assert.ok(card.jpEffects && card.jpEffects.length > 0);
    assert.deepEqual(card.symbols, {});
    assert.equal(card.artworkImage, '');
    assert.equal(card.artworkStatus, 'missing');
    assert.equal(card.originalSetCode, undefined);
    assert.equal(card.associatedSetCodes, undefined);
    if (spec.setCode === 'PB33') {
      // P6.7.24.9 recovered verified Battle Spirits Wiki community English translations for PB33-001..007
      assert.notEqual(card.name, spec.jpName);
      assert.ok(card.effects.length > 0);
      assert.equal(card.effectLanguage, 'en');
      assert.equal(card.effectSource, 'community-wiki');
      assert.ok(card.flavorText.length > 0);
      assert.ok(card.illustrator.length > 0);
    } else {
      assert.equal(card.name, spec.jpName); // pb05-pb05-d04 unchanged
      assert.deepEqual(card.effects, []);
      assert.equal(card.effectLanguage, 'ja');
      assert.equal(card.effectSource, 'official-bandai-jp');
      assert.equal(card.flavorText, '');
      assert.equal(card.illustrator, '');
    }
  }

  // Verified ProductSet metadata updates (PB05 & PB33 only)
  const pb05Set = data.sets.find((s) => s.setCode === 'PB05');
  assert.ok(pb05Set);
  assert.equal(pb05Set.jpName, 'バトルスピリッツ プレミアムディーバBOX チョコレート大作戦');
  assert.equal(pb05Set.featuredCardId, 'pb05-pb05-d04');
  assert.equal(pb05Set.totalCardsInSet, 0);

  const pb33Set = data.sets.find((s) => s.setCode === 'PB33');
  assert.ok(pb33Set);
  assert.equal(pb33Set.jpName, 'バトルスピリッツ エクストリームゲーム メモリアルバトスピセット');
  assert.equal(pb33Set.featuredCardId, 'pb33-pb33-001');
  assert.equal(pb33Set.totalCardsInSet, 0);

  // 7 single-record PB05 associations preserve canonical setCode and originalSetCode
  const pb05SingleIds = [
    'bsc51-bsc18-010',
    'bsc51-bsc18-011',
    'bsc51-bsc28-001',
    'bsc51-bsc31-016',
    'bsc51-bsc31-033',
    'bsc51-bsc31-x03',
    'bsc51-bsc33-037',
  ];
  for (const id of pb05SingleIds) {
    const c = byId.get(id);
    assert.ok(c, `Missing PB05 single-record candidate ${id}`);
    assert.equal(c.setCode, 'BSC51');
    assert.equal(c.originalSetCode, undefined);
    assert.deepEqual(c.associatedSetCodes, ['PB05']);
  }

  // P6.7.24.20 owner-approved 3-record PB05 canonical reprint associations
  for (const [id, expectedSet] of [
    ['bs33-bs33-079', 'BS33'],
    ['bsc51-bsc23-051', 'BSC51'],
    ['bsc51-bsc33-cp02', 'BSC51'],
  ] as const) {
    const c = byId.get(id);
    assert.ok(c, `Missing P6.7.24.20 target ${id}`);
    assert.equal(c.setCode, expectedSet);
    assert.equal(c.originalSetCode, undefined);
    assert.deepEqual(c.associatedSetCodes, ['PB05']);
  }

  // Remaining SD58 duplicates and Revival-only records must remain untouched
  for (const untouchedId of [
    'sd58-bsc23-051',
    'sd58-bsc33-cp02',
    'pb48-pb48-rv002-rv',
    'bsc39-bsc39-rv002-rv',
    'bsc37-bsc37-rv004-rv',
    'bsc37-bsc37-rvx03-rv',
  ]) {
    const c = byId.get(untouchedId);
    assert.ok(c, `Missing untouched card ${untouchedId}`);
    assert.equal(c.originalSetCode, undefined, `Unexpected originalSetCode on ${untouchedId}`);
    assert.equal(c.associatedSetCodes, undefined, `Unexpected associatedSetCodes on ${untouchedId}`);
  }

  // Unified counts
  const counts = computeCardCountsBySetCode(data.cards);
  assert.equal(counts.get('PB05'), 14);
  assert.equal(counts.get('PB33'), 8);
  assert.equal(counts.get('PB08'), 18); // untouched
});

test('Cross-set reprint search: PB09-002 (A) and (B) searchable in both PB09 and BSC41 without duplication', () => {
  const faceA = byId.get('bsc41-pb09-002-a-c8134e51');
  const faceB = byId.get('bsc41-pb09-002-b-c00122e6');
  assert.ok(faceA && faceB);
  assert.deepEqual(getCardMemberSetCodes(faceA), ['BSC41', 'PB09']);
  assert.deepEqual(getCardMemberSetCodes(faceB), ['BSC41', 'PB09']);
  assert.equal(matchesCardSetMembership(faceA, 'PB09'), true);
  assert.equal(matchesCardSetMembership(faceA, 'BSC41'), true);
  assert.equal(matchesCardSetMembership(faceA, 'PB02'), false);

  // 1. PB09-002 (A) in PB09
  const aInPb09Raw = filterCatalogCards(data.cards, { ...BASE_FILTER, search: 'PB09-002 (A)', setCode: 'PB09' });
  const aInPb09Cons = filterConsolidatedCatalogCards(consolidated, { ...BASE_FILTER, search: 'PB09-002 (A)', setCode: 'PB09' });
  assert.deepEqual(aInPb09Raw.map((c) => c.id), ['bsc41-pb09-002-a-c8134e51']);
  assert.deepEqual(aInPb09Cons.cards.map((c) => c.id), ['bsc41-pb09-002-a-c8134e51']);
  assert.equal(aInPb09Cons.matchedSideByCanonicalId[aInPb09Cons.groups[0].canonicalId], 'A');

  // 2. PB09-002 (A) in BSC41
  const aInBsc41Raw = filterCatalogCards(data.cards, { ...BASE_FILTER, search: 'PB09-002 (A)', setCode: 'BSC41' });
  const aInBsc41Cons = filterConsolidatedCatalogCards(consolidated, { ...BASE_FILTER, search: 'PB09-002 (A)', setCode: 'BSC41' });
  assert.deepEqual(aInBsc41Raw.map((c) => c.id), ['bsc41-pb09-002-a-c8134e51']);
  assert.deepEqual(aInBsc41Cons.cards.map((c) => c.id), ['bsc41-pb09-002-a-c8134e51']);
  assert.equal(aInBsc41Cons.matchedSideByCanonicalId[aInBsc41Cons.groups[0].canonicalId], 'A');
  assert.equal(aInBsc41Raw[0].originalSetCode, 'PB09');

  // 3. PB09-002 (B) independently searchable in both PB09 and BSC41
  const bInPb09Raw = filterCatalogCards(data.cards, { ...BASE_FILTER, search: 'PB09-002 (B)', setCode: 'PB09' });
  const bInPb09Cons = filterConsolidatedCatalogCards(consolidated, { ...BASE_FILTER, search: 'PB09-002 (B)', setCode: 'PB09' });
  assert.deepEqual(bInPb09Raw.map((c) => c.id), ['bsc41-pb09-002-b-c00122e6']);
  assert.deepEqual(bInPb09Cons.cards.map((c) => c.id), ['bsc41-pb09-002-b-c00122e6']);
  assert.equal(bInPb09Cons.matchedSideByCanonicalId[bInPb09Cons.groups[0].canonicalId], 'B');

  const bInBsc41Raw = filterCatalogCards(data.cards, { ...BASE_FILTER, search: 'PB09-002 (B)', setCode: 'BSC41' });
  const bInBsc41Cons = filterConsolidatedCatalogCards(consolidated, { ...BASE_FILTER, search: 'PB09-002 (B)', setCode: 'BSC41' });
  assert.deepEqual(bInBsc41Raw.map((c) => c.id), ['bsc41-pb09-002-b-c00122e6']);
  assert.deepEqual(bInBsc41Cons.cards.map((c) => c.id), ['bsc41-pb09-002-b-c00122e6']);
  assert.equal(bInBsc41Cons.matchedSideByCanonicalId[bInBsc41Cons.groups[0].canonicalId], 'B');

  // 5. Unrelated set excludes PB09-002 (A)
  assert.equal(
    filterCatalogCards(data.cards, { ...BASE_FILTER, search: 'PB09-002 (A)', setCode: 'PB02' }).length,
    0
  );
  assert.equal(
    filterConsolidatedCatalogCards(consolidated, { ...BASE_FILTER, search: 'PB09-002 (A)', setCode: 'PB02' }).cards.length,
    0
  );

  // 6. Exact printed number without space before suffix works
  assert.deepEqual(
    filterCatalogCards(data.cards, { ...BASE_FILTER, search: 'PB09-002(A)', setCode: 'PB09' }).map((c) => c.id),
    ['bsc41-pb09-002-a-c8134e51']
  );
  assert.deepEqual(
    filterCatalogCards(data.cards, { ...BASE_FILTER, search: 'PB09-002(B)', setCode: 'BSC41' }).map((c) => c.id),
    ['bsc41-pb09-002-b-c00122e6']
  );
});

test('Cross-set reprint search: multi-associated reprint is never duplicated, unassociated card excluded, ordinary filters work', () => {
  // 4. Synthetic card with multiple associatedSetCodes must never duplicate in one result list
  const syntheticCard: BattleSpiritsCard = {
    ...byId.get('bsc50-pb33-008')!,
    id: 'synth-multi-assoc-001',
    cardNumber: 'SYNTH-001',
    name: 'Synthetic Multi Set Card',
    jpName: '合成マルチカード',
    setCode: 'BSC50',
    originalSetCode: 'PB33',
    associatedSetCodes: ['PB33', 'PB05', 'PB33', 'BSC50'],
  };
  const memberCodes = getCardMemberSetCodes(syntheticCard);
  assert.deepEqual(memberCodes, ['BSC50', 'PB33', 'PB05']);

  const synthList = [syntheticCard];
  const synthCons = consolidateCatalogCards(synthList);
  assert.equal(
    filterCatalogCards(synthList, { ...BASE_FILTER, search: 'PB33' }).length,
    1
  );
  assert.equal(
    filterCatalogCards(synthList, { ...BASE_FILTER, setCode: 'PB05' }).length,
    1
  );
  assert.equal(
    filterConsolidatedCatalogCards(synthCons, { ...BASE_FILTER, search: 'Synthetic Multi' }).cards.length,
    1
  );

  // 5. Card with no association is excluded from unrelated sets
  const noAssocCard = byId.get('pb33-pb33-001')!;
  assert.equal(matchesCardSetMembership(noAssocCard, 'PB05'), false);
  assert.equal(matchesCardSetMembership(noAssocCard, 'BSC50'), false);
  assert.equal(matchesCardSetMembership(noAssocCard, 'PB33'), true);

  // 7. Existing set filters and ordinary searches remain functional
  const pb33All = filterCatalogCards(data.cards, { ...BASE_FILTER, setCode: 'PB33' });
  assert.equal(pb33All.length, 8);
  assert.ok(pb33All.some((c) => c.id === 'pb33-pb33-001'));
  assert.ok(pb33All.some((c) => c.id === 'bsc50-pb33-008'));

  const pb05All = filterCatalogCards(data.cards, { ...BASE_FILTER, setCode: 'PB05' });
  assert.equal(pb05All.length, 14);
  assert.ok(pb05All.some((c) => c.id === 'pb05-pb05-d04'));
  assert.ok(pb05All.some((c) => c.id === 'bsc51-bsc18-010'));
  assert.ok(pb05All.some((c) => c.id === 'bsc51-pb05-d01'));

  const byJpName = filterCatalogCards(data.cards, { ...BASE_FILTER, search: '刃皇虎神ブレイド・タイガー' });
  assert.deepEqual(byJpName.map((c) => c.id), ['pb33-pb33-001']);

  const pb05ByCardNoInBsc51 = filterCatalogCards(data.cards, { ...BASE_FILTER, search: 'BSC31-X03', setCode: 'PB05' });
  assert.deepEqual(pb05ByCardNoInBsc51.map((c) => c.id), ['bsc51-bsc31-x03']);
});
