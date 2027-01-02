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

const PB09_OFFICIAL_PRODID = '62165';
const PB09_WRONG_PRODID_CB13 = '62153';

const OFFICIAL_PB09_MANIFEST_ROWS = [
  'PB09-001',
  'PB09-002(A)',
  'PB09-002(B)',
  'PB09-003(A)',
  'PB09-003(B)',
  'PB09-004(A)',
  'PB09-004(B)',
  'BSC23-CP02',
  'BSC31-CP04',
  'BSC32-004',
  'BSC32-005',
  'BSC32-006',
  'CP14-X21',
  'CP14-X22',
  'PB15-01',
] as const;

const NEW_NATIVE_IDS = [
  'pb09-pb09-001',
  'pb09-pb09-003-a-',
  'pb09-pb09-003-b-',
  'pb09-pb09-004-a-',
  'pb09-pb09-004-b-',
] as const;

const NEW_REPRINT_SPECS: Array<{ id: string; cardNumber: string; origin: string }> = [
  { id: 'pb09-bsc23-cp02', cardNumber: 'BSC23-CP02', origin: 'BSC23' },
  { id: 'pb09-bsc31-cp04', cardNumber: 'BSC31-CP04', origin: 'BSC31' },
  { id: 'pb09-bsc32-004', cardNumber: 'BSC32-004', origin: 'BSC32' },
  { id: 'pb09-bsc32-005', cardNumber: 'BSC32-005', origin: 'BSC32' },
  { id: 'pb09-bsc32-006', cardNumber: 'BSC32-006', origin: 'BSC32' },
  { id: 'pb09-cp14-x21', cardNumber: 'CP14-X21', origin: 'CP14' },
  { id: 'pb09-cp14-x22', cardNumber: 'CP14-X22', origin: 'CP14' },
  { id: 'pb09-pb15-01', cardNumber: 'PB15-01', origin: 'PB15' },
];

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

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function physicalCardKey(cardNumber: string): string {
  return cardNumber.replace(/\s+/g, '').replace(/\([AB]\)$/i, '');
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
const consolidated = consolidateCatalogCards(data.cards);

test('P6.7.24.8 catalog integrity, PB09 prodid guard, 15-row manifest, and 12 physical-card coverage', () => {
  // Guard against confusing CB13 (62153) with PB09 (62165)
  assert.equal(PB09_OFFICIAL_PRODID, '62165');
  assert.notEqual(PB09_OFFICIAL_PRODID, PB09_WRONG_PRODID_CB13);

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
  assert.equal(byId.size, 15_703);
  assert.equal(data.sets.length, 329);

  // Verify ProductSet metadata & resolvable featuredCardId
  const pb09Set = data.sets.find((s) => s.setCode === 'PB09');
  assert.ok(pb09Set, 'Missing PB09 ProductSet');
  assert.equal(pb09Set.jpName, 'バトスピ大好き声優の生放送！ 10周年メモリアルバトスピセット');
  assert.equal(pb09Set.featuredCardId, 'pb09-pb09-001');
  assert.equal(pb09Set.releaseDate, 'October 23th, 2020');
  assert.equal(pb09Set.totalCardsInSet, 0);
  assert.equal(
    data.cards.filter((c) => c.id === pb09Set.featuredCardId).length,
    1,
    'PB09.featuredCardId must resolve to exactly one canonical record'
  );

  // Unified set counts: PB09 = 15 face rows; out-of-scope sets untouched
  const counts = computeCardCountsBySetCode(data.cards);
  assert.equal(counts.get('PB09'), 15);
  assert.equal(counts.get('PB05'), 14);
  assert.equal(counts.get('PB08'), 18);
  assert.equal(counts.get('PB33'), 8);

  // Exact 15-row manifest reconciliation & 12 physical cards
  const pb09Members = data.cards.filter((c) => matchesCardSetMembership(c, 'PB09'));
  assert.equal(pb09Members.length, 15);
  assert.deepEqual(
    pb09Members.map((c) => c.cardNumber).sort(),
    [...OFFICIAL_PB09_MANIFEST_ROWS].sort()
  );
  const physicalKeys = new Set(pb09Members.map((c) => physicalCardKey(c.cardNumber)));
  assert.equal(physicalKeys.size, 12, 'PB09 must cover exactly 12 distinct physical card designs');

  // Existing PB09-002 A/B remain canonical under BSC41
  const existingA = byId.get('bsc41-pb09-002-a-c8134e51');
  const existingB = byId.get('bsc41-pb09-002-b-c00122e6');
  assert.ok(existingA && existingB);
  assert.equal(existingA.setCode, 'BSC41');
  assert.equal(existingA.originalSetCode, 'PB09');
  assert.deepEqual(existingA.associatedSetCodes, ['PB09']);
  assert.equal(existingB.setCode, 'BSC41');
  assert.equal(existingB.originalSetCode, 'PB09');
  assert.deepEqual(existingB.associatedSetCodes, ['PB09']);

  // New native cards provenance & no fabricated official English / artwork
  for (const id of NEW_NATIVE_IDS) {
    const c = byId.get(id);
    assert.ok(c, `Missing native PB09 card ${id}`);
    assert.equal(c.setCode, 'PB09');
    assert.equal(c.originalSetCode, undefined);
    assert.equal(c.associatedSetCodes, undefined);
    assert.ok(c.jpName.length > 0);
    assert.ok(c.jpEffects && c.jpEffects.length > 0);
    assert.ok(c.effects.length > 0);
    assert.equal(c.effectLanguage, 'en');
    assert.equal(c.effectSource, 'community-wiki');
    assert.equal(c.artworkImage, '');
    assert.equal(c.artworkVerified, false);
    assert.equal(c.artworkStatus, 'missing');
    assert.ok(c.unavailableFields?.includes('officialEnglishName'));
    assert.ok(c.unavailableFields?.includes('officialEnglishEffect'));
    assert.ok(c.unavailableFields?.includes('artwork'));
  }

  // PB09-003(A) Lv2 BP matches official Bandai JP (4000), not Wiki typo (3000)
  assert.equal(byId.get('pb09-pb09-003-a-')?.levels?.[1]?.bp, 4000);

  // 8 reprints: zero duplicate cardNumbers, preserved originalSetCode, PB09 association
  for (const spec of NEW_REPRINT_SPECS) {
    const matches = data.cards.filter((c) => c.cardNumber === spec.cardNumber);
    assert.equal(matches.length, 1, `Expected single canonical record for ${spec.cardNumber}`);
    const c = matches[0];
    assert.equal(c.id, spec.id);
    assert.equal(c.setCode, 'PB09');
    assert.equal(c.originalSetCode, spec.origin);
    assert.deepEqual(c.associatedSetCodes, ['PB09']);
    assert.deepEqual(getCardMemberSetCodes(c), ['PB09', spec.origin]);
    assert.equal(c.effectSource, 'community-wiki');
    assert.equal(c.artworkVerified, false);
    assert.equal(c.artworkStatus, 'missing');
    assert.ok(c.unavailableFields?.includes('officialEnglishName'));
    assert.ok(c.unavailableFields?.includes('officialEnglishEffect'));
    assert.ok(c.unavailableFields?.includes('artwork'));
  }
});

test('P6.7.24.8 A/B identity grouping and cross-set PB09 search without duplication', () => {
  const pb09Raw = filterCatalogCards(data.cards, { ...BASE_FILTER, setCode: 'PB09' });
  const pb09Cons = filterConsolidatedCatalogCards(consolidated, { ...BASE_FILTER, setCode: 'PB09' });

  assert.equal(pb09Raw.length, 15);
  assert.equal(new Set(pb09Raw.map((c) => c.id)).size, 15);
  assert.equal(
    pb09Cons.cards.length,
    12,
    'Consolidated PB09 view must show exactly 12 physical cards (3 paired Rebirth + 1 single + 8 reprints)'
  );
  assert.equal(new Set(pb09Cons.cards.map((c) => c.id)).size, 12);

  // PB09-001
  assert.deepEqual(
    filterCatalogCards(data.cards, { ...BASE_FILTER, setCode: 'PB09', search: 'PB09-001' }).map((c) => c.id),
    ['pb09-pb09-001']
  );

  // PB09-002 A/B searchable in both PB09 and BSC41
  for (const setCode of ['PB09', 'BSC41']) {
    const aRes = filterConsolidatedCatalogCards(consolidated, {
      ...BASE_FILTER,
      setCode,
      search: 'PB09-002 (A)',
    });
    assert.deepEqual(aRes.cards.map((c) => c.id), ['bsc41-pb09-002-a-c8134e51']);
    assert.equal(aRes.matchedSideByCanonicalId[aRes.groups[0].canonicalId], 'A');

    const bRes = filterConsolidatedCatalogCards(consolidated, {
      ...BASE_FILTER,
      setCode,
      search: 'PB09-002 (B)',
    });
    assert.deepEqual(bRes.cards.map((c) => c.id), ['bsc41-pb09-002-b-c00122e6']);
    assert.equal(bRes.matchedSideByCanonicalId[bRes.groups[0].canonicalId], 'B');
  }

  // PB09-003 A/B and PB09-004 A/B preserve face identity inside PB09
  for (const [baseNo, expectedA, expectedB] of [
    ['PB09-003', 'pb09-pb09-003-a-', 'pb09-pb09-003-b-'],
    ['PB09-004', 'pb09-pb09-004-a-', 'pb09-pb09-004-b-'],
  ] as const) {
    const aRes = filterConsolidatedCatalogCards(consolidated, {
      ...BASE_FILTER,
      setCode: 'PB09',
      search: `${baseNo} (A)`,
    });
    assert.equal(aRes.cards.length, 1);
    assert.equal(aRes.cards[0].id, expectedA);
    assert.equal(aRes.matchedSideByCanonicalId[aRes.groups[0].canonicalId], 'A');

    const bRes = filterConsolidatedCatalogCards(consolidated, {
      ...BASE_FILTER,
      setCode: 'PB09',
      search: `${baseNo} (B)`,
    });
    assert.equal(bRes.cards.length, 1);
    assert.equal(bRes.cards[0].id, expectedB);
    assert.equal(bRes.matchedSideByCanonicalId[bRes.groups[0].canonicalId], 'B');
  }

  // All 8 reprints searchable under both PB09 and their originalSetCode
  for (const spec of NEW_REPRINT_SPECS) {
    assert.deepEqual(
      filterCatalogCards(data.cards, { ...BASE_FILTER, setCode: 'PB09', search: spec.cardNumber }).map((c) => c.id),
      [spec.id]
    );
    assert.deepEqual(
      filterCatalogCards(data.cards, { ...BASE_FILTER, setCode: spec.origin, search: spec.cardNumber }).map((c) => c.id),
      [spec.id]
    );
  }

  // Unrelated set excludes PB09 cards
  assert.equal(
    filterCatalogCards(data.cards, { ...BASE_FILTER, setCode: 'PB02', search: 'PB09-001' }).length,
    0
  );
  assert.equal(
    filterCatalogCards(data.cards, { ...BASE_FILTER, setCode: 'PB02', search: 'BSC32-004' }).length,
    0
  );

  // General JP text and EN effect searches remain intact
  assert.deepEqual(
    filterCatalogCards(data.cards, { ...BASE_FILTER, search: '豪我獣神ギガントゴリランガ' }).map((c) => c.id),
    ['pb09-pb09-001']
  );
  assert.ok(
    filterCatalogCards(data.cards, { ...BASE_FILTER, setCode: 'PB09', search: 'heavy exhaust' }).some(
      (c) => c.id === 'pb09-bsc32-004'
    )
  );
});
