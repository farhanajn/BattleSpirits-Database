import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card.ts';
import { computeCardCountsBySetCode } from '../src/utils/unifiedSearch.ts';

const ROOT = process.cwd();
const CATALOG_GZ = path.join(ROOT, 'public', 'cards.json.gz');
const CATALOG_META = path.join(ROOT, 'public', 'cards.json.gz.meta.json');

const EXPECTED_GZIP_BYTES = 4_621_194;
const EXPECTED_GZIP_SHA256 =
  '9aec2dd004797de1a1ba0ef592af437e476803474b8654cf6785c2aaed712896';
const EXPECTED_RAW_BYTES = 36_081_129;
const EXPECTED_RAW_SHA256 =
  'be8257be7d0498611e3aad1a5d72916d7d857778788f57b87f4d5f652f3e3cff';
const EXPECTED_META_BYTES = 425;
const EXPECTED_META_SHA256 =
  '37a4e5665facd46b1b755e87e5ca6bd1d028148085d71ecc223a6a622b9dbef1';

const EXPECTED_PB08_IDS: Array<{
  id: string;
  cardNumber: string;
  rarity: BattleSpiritsCard['rarity'];
  type: BattleSpiritsCard['type'];
}> = [
  { id: 'pb08-pb08-001', cardNumber: 'PB08-001', rarity: 'PB', type: 'Spirit' },
  { id: 'pb08-pb08-002', cardNumber: 'PB08-002', rarity: 'PB', type: 'Spirit' },
  { id: 'pb08-pb08-003', cardNumber: 'PB08-003', rarity: 'PB', type: 'Spirit' },
  { id: 'pb08-pb08-004', cardNumber: 'PB08-004', rarity: 'PB', type: 'Spirit' },
  { id: 'pb08-pb08-005', cardNumber: 'PB08-005', rarity: 'PB', type: 'Spirit' },
  { id: 'pb08-pb08-006', cardNumber: 'PB08-006', rarity: 'PB', type: 'Spirit' },
  { id: 'pb08-pb08-007', cardNumber: 'PB08-007', rarity: 'PB', type: 'Spirit' },
  { id: 'pb08-pb08-008', cardNumber: 'PB08-008', rarity: 'PB', type: 'Spirit' },
  { id: 'pb08-pb08-009', cardNumber: 'PB08-009', rarity: 'PB', type: 'Spirit' },
  { id: 'pb08-pb08-010', cardNumber: 'PB08-010', rarity: 'PB', type: 'Spirit' },
  { id: 'pb08-pb08-011', cardNumber: 'PB08-011', rarity: 'PB', type: 'Spirit' },
  { id: 'pb08-pb08-012', cardNumber: 'PB08-012', rarity: 'PB', type: 'Spirit' },
  { id: 'pb08-pb08-x01', cardNumber: 'PB08-X01', rarity: 'X', type: 'Spirit' },
  { id: 'pb08-pb08-cp01', cardNumber: 'PB08-CP01', rarity: 'CP', type: 'Spirit' },
  { id: 'pb08-pb08-cp02', cardNumber: 'PB08-CP02', rarity: 'CP', type: 'Spirit' },
  { id: 'pb08-pb08-cp03', cardNumber: 'PB08-CP03', rarity: 'CP', type: 'Spirit' },
];

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function loadCatalog() {
  const gz = fs.readFileSync(CATALOG_GZ);
  const raw = zlib.gunzipSync(gz);
  const metaBuf = fs.readFileSync(CATALOG_META);
  return {
    gz,
    raw,
    metaBuf,
    meta: JSON.parse(metaBuf.toString('utf8')),
    data: JSON.parse(raw.toString('utf8')) as { cards: BattleSpiritsCard[]; sets: ProductSet[] },
  };
}

test('P6.7.21.2 artifact hashes, counts, PB08 ProductSet metadata, and release-date mirrors match approved import', () => {
  const { gz, raw, metaBuf, meta, data } = loadCatalog();

  assert.equal(gz.length, EXPECTED_GZIP_BYTES);
  assert.equal(sha256(gz), EXPECTED_GZIP_SHA256);
  assert.equal(raw.length, EXPECTED_RAW_BYTES);
  assert.equal(sha256(raw), EXPECTED_RAW_SHA256);
  assert.equal(metaBuf.length, EXPECTED_META_BYTES);
  assert.equal(sha256(metaBuf), EXPECTED_META_SHA256);

  assert.equal(meta.cardCount, 15_690);
  assert.equal(meta.uniqueIdCount, 15_690);
  assert.equal(meta.setCount, 329);
  assert.equal(data.cards.length, 15_690);
  assert.equal(new Set(data.cards.map((c) => c.id)).size, 15_690);
  assert.equal(data.sets.length, 329);

  const pb08Set = data.sets.find((s) => s.setCode === 'PB08');
  assert.ok(pb08Set, 'Missing PB08 ProductSet');
  assert.equal(pb08Set.jpName, 'バトルスピリッツ コラボスターター 対決！ベリアル軍団');
  assert.equal(pb08Set.releaseDate, 'October 20, 2020');
  assert.equal(pb08Set.featuredCardId, 'pb08-pb08-001');
  assert.equal(pb08Set.totalCardsInSet, 0);

  const chronologySrc = fs.readFileSync(path.join(ROOT, 'src', 'utils', 'setChronology.ts'), 'utf8');
  assert.ok(
    chronologySrc.includes("PB08: '2020-10-20'"),
    'src/utils/setChronology.ts PB08 date must match 2020-10-20'
  );
  const setMetadataSrc = fs.readFileSync(path.join(ROOT, 'server', 'setMetadata.ts'), 'utf8');
  assert.ok(
    setMetadataSrc.includes(
      '"PB08": {"name":"Collaboration Starter: Showdown! Belial Army","releaseDate":"October 20, 2020"}'
    ),
    'server/setMetadata.ts PB08 releaseDate must match October 20, 2020'
  );
});

test('P6.7.21.2 verifies all 16 native PB08 cards, 2 CB32 associations, corrections, and exclusions', () => {
  const { data } = loadCatalog();
  const byId = new Map(data.cards.map((c) => [c.id, c]));

  const pb08Cards = data.cards.filter((c) => c.setCode === 'PB08');
  assert.equal(pb08Cards.length, 16);
  assert.equal(pb08Cards.filter((c) => c.isRevival).length, 0);

  for (const spec of EXPECTED_PB08_IDS) {
    const card = byId.get(spec.id);
    assert.ok(card, `Missing PB08 card ${spec.id}`);
    assert.equal(card.cardNumber, spec.cardNumber);
    assert.equal(card.rarity, spec.rarity);
    assert.equal(card.isRevival, false);
    assert.equal(card.type, spec.type);
    assert.equal(card.setCode, 'PB08');
    assert.equal(card.blockIcon, 'Block 7');
    assert.deepEqual(card.formats, ['Eternal']);
    assert.equal(card.effectLanguage, 'en');
    assert.equal(card.effectSource, 'community-wiki');
    assert.equal(card.artworkImage, '');
    assert.equal(card.artworkVerified, false);
    assert.equal(card.artworkStatus, 'missing');
    assert.equal(card.completionStatus, 'partial');
    assert.ok(card.jpName.length > 0, `${spec.id} missing jpName`);
    assert.ok(card.effects.length > 0, `${spec.id} missing EN effects`);
    assert.ok(card.jpEffects && card.jpEffects.length > 0, `${spec.id} missing JP effects`);
    assert.ok(card.illustrator.length > 0, `${spec.id} missing illustrator`);
    assert.ok(card.flavorText.length > 0, `${spec.id} missing flavorText`);
    assert.ok(card.jpFlavorText && card.jpFlavorText.length > 0, `${spec.id} missing jpFlavorText`);
    assert.equal(
      card.unavailableFields?.includes('illustrator'),
      false,
      `${spec.id} must not list illustrator in unavailableFields when populated`
    );
    assert.equal(
      card.unavailableFields?.includes('flavorText'),
      false,
      `${spec.id} must not list flavorText in unavailableFields when populated`
    );
    assert.equal(card.originalSetCode, undefined);
    assert.equal(card.associatedSetCodes, undefined);
  }

  // Verified P6.7.21.1 / P6.7.21.2 text corrections
  const pb003 = byId.get('pb08-pb08-003')!;
  assert.ok(
    pb003.effects.some((e) => e.text.includes('Personification of Evil Ultraman Belial')),
    'PB08-003 must spell Belial accurately'
  );
  assert.ok(
    !pb003.effects.some((e) => e.text.includes('Belia"')),
    'PB08-003 must not retain Belia typo'
  );
  assert.ok(
    pb003.jpEffects?.some((e) => e.timing.includes('赤2紫2')) &&
      pb003.effects.some((e) => e.timing.includes('Red 2, Purple 2')),
    'PB08-003 must include Accel reduction 赤2紫2'
  );

  const pb004 = byId.get('pb08-pb08-004')!;
  assert.ok(pb004.flavorText.includes('magma') && !pb004.flavorText.includes('magna'));

  const pb010 = byId.get('pb08-pb08-010')!;
  assert.ok(pb010.flavorText.endsWith('.'), 'PB08-010 EN flavor must end with a period');

  const pbx01 = byId.get('pb08-pb08-x01')!;
  assert.ok(
    pbx01.flavorText.includes('It has a very high combat ability compared to'),
    'PB08-X01 EN flavor grammar must be corrected'
  );
  assert.ok(
    pbx01.jpEffects?.some((e) => e.text.includes('「怪獣」を含むものとしても扱う')),
    'PB08-X01 JP effect must use Bandai wording 含む'
  );

  // Existing CB32 records carry PB08 membership association; cb32-pb08-013 stays rarity C
  const cb013 = byId.get('cb32-pb08-013')!;
  const cbx02 = byId.get('cb32-pb08-x02')!;
  assert.equal(cb013.setCode, 'CB32');
  assert.equal(cb013.rarity, 'C');
  assert.equal(cb013.originalSetCode, 'PB08');
  assert.deepEqual(cb013.associatedSetCodes, ['PB08']);
  assert.equal(cbx02.setCode, 'CB32');
  assert.equal(cbx02.rarity, 'X');
  assert.equal(cbx02.originalSetCode, 'PB08');
  assert.deepEqual(cbx02.associatedSetCodes, ['PB08']);

  // Unified PB08 count = 16 native + 2 associated = 18; PB32 remains 0; no BS32-078/BS33-079 under PB08
  const counts = computeCardCountsBySetCode(data.cards);
  assert.equal(counts.get('PB08'), 18);
  assert.equal(counts.get('TOKENS'), 4);
  assert.equal(counts.get('REVIVAL'), 888);
  assert.equal(data.cards.filter((c) => c.setCode === 'PB32').length, 0);
  assert.equal(
    data.cards.filter(
      (c) => c.setCode === 'PB08' && (c.cardNumber === 'BS32-078' || c.cardNumber === 'BS33-079')
    ).length,
    0
  );

  // PB39 remains untouched (20 records, 19 still carrying legacy unavailableFields illustrator entry)
  const pb39 = data.cards.filter((c) => c.setCode === 'PB39');
  assert.equal(pb39.length, 20);
  assert.equal(pb39.filter((c) => c.unavailableFields?.includes('illustrator')).length, 19);
});
