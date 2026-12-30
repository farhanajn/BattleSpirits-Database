import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card.ts';

const ROOT = process.cwd();
const CATALOG_GZ = path.join(ROOT, 'public', 'cards.json.gz');
const CATALOG_META = path.join(ROOT, 'public', 'cards.json.gz.meta.json');

const EXPECTED_GZIP_BYTES = 4_615_900;
const EXPECTED_GZIP_SHA256 =
  'a0a0c90775f18032fce591533c84670d20c327d2bc6895c1789c597ad356f90f';
const EXPECTED_RAW_BYTES = 36_044_465;
const EXPECTED_RAW_SHA256 =
  'a332a2e6f070905f9072422d30c7d0340545eb522f49bece2fd658e486a19f19';
const EXPECTED_META_BYTES = 425;
const EXPECTED_META_SHA256 =
  '371bc53d6908d53c1a7660745d5c41724f83282dda730b7da6b81c19c87e0399';

const EXPECTED_PB39_IDS: Array<{
  id: string;
  cardNumber: string;
  rarity: BattleSpiritsCard['rarity'];
  isRevival: boolean;
  type: BattleSpiritsCard['type'];
}> = [
  { id: 'pb39-pb39-cx01', cardNumber: 'PB39-CX01', rarity: 'CX', isRevival: false, type: 'Spirit' },
  { id: 'pb39-pb39-001', cardNumber: 'PB39-001', rarity: 'PB', isRevival: false, type: 'Spirit' },
  { id: 'pb39-pb39-002', cardNumber: 'PB39-002', rarity: 'PB', isRevival: false, type: 'Spirit' },
  { id: 'pb39-pb39-003', cardNumber: 'PB39-003', rarity: 'PB', isRevival: false, type: 'Magic' },
  { id: 'pb39-pb39-x01', cardNumber: 'PB39-X01', rarity: 'X', isRevival: false, type: 'Spirit' },
  { id: 'pb39-pb39-x02', cardNumber: 'PB39-X02', rarity: 'X', isRevival: false, type: 'Spirit' },
  { id: 'pb39-pb39-x03', cardNumber: 'PB39-X03', rarity: 'X', isRevival: false, type: 'Spirit' },
  { id: 'pb39-pb39-x04', cardNumber: 'PB39-X04', rarity: 'X', isRevival: false, type: 'Brave' },
  { id: 'pb39-pb39-xx01', cardNumber: 'PB39-XX01', rarity: 'XX', isRevival: false, type: 'Spirit' },
  { id: 'pb39-pb39-rv001-rv', cardNumber: 'PB39-RV001', rarity: 'PB', isRevival: true, type: 'Spirit' },
  { id: 'pb39-pb39-rv002-rv', cardNumber: 'PB39-RV002', rarity: 'PB', isRevival: true, type: 'Spirit' },
  { id: 'pb39-pb39-rv003-rv', cardNumber: 'PB39-RV003', rarity: 'PB', isRevival: true, type: 'Spirit' },
  { id: 'pb39-pb39-rv004-rv', cardNumber: 'PB39-RV004', rarity: 'PB', isRevival: true, type: 'Spirit' },
  { id: 'pb39-pb39-rv005-rv', cardNumber: 'PB39-RV005', rarity: 'PB', isRevival: true, type: 'Spirit' },
  { id: 'pb39-pb39-rv006-rv', cardNumber: 'PB39-RV006', rarity: 'PB', isRevival: true, type: 'Nexus' },
  { id: 'pb39-pb39-rv-x01-rv', cardNumber: 'PB39-RV X01', rarity: 'X', isRevival: true, type: 'Spirit' },
  { id: 'pb39-pb39-rv-x02-rv', cardNumber: 'PB39-RV X02', rarity: 'X', isRevival: true, type: 'Spirit' },
  { id: 'pb39-pb39-rv-x03-rv', cardNumber: 'PB39-RV X03', rarity: 'X', isRevival: true, type: 'Spirit' },
  { id: 'pb39-pb39-rv-x04-rv', cardNumber: 'PB39-RV X04', rarity: 'X', isRevival: true, type: 'Brave' },
  { id: 'pb39-pb39-rv-x05-rv', cardNumber: 'PB39-RV X05', rarity: 'X', isRevival: true, type: 'Brave' },
];

const EXCLUDED_REPRINT_IDS = [
  'bs68-bs68-nx03',
  'wiki-burst-wall-revival',
  'bs52-bs52-rv008-rv',
  'bs54-bs54-x09',
  'bs67-bs67-cp08',
  'bsc45-bsc45-099',
  'bsc45-bsc45-097',
  'bsc45-bsc45-095',
  'bs62-bs62-cp06-rv',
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

test('P6.7.20.3 artifact hashes, counts, and PB39 ProductSet metadata match approved import', () => {
  const { gz, raw, metaBuf, meta, data } = loadCatalog();

  assert.equal(gz.length, EXPECTED_GZIP_BYTES);
  assert.equal(sha256(gz), EXPECTED_GZIP_SHA256);
  assert.equal(raw.length, EXPECTED_RAW_BYTES);
  assert.equal(sha256(raw), EXPECTED_RAW_SHA256);
  assert.equal(metaBuf.length, EXPECTED_META_BYTES);
  assert.equal(sha256(metaBuf), EXPECTED_META_SHA256);

  assert.equal(meta.cardCount, 15_675);
  assert.equal(meta.uniqueIdCount, 15_675);
  assert.equal(meta.setCount, 329);
  assert.equal(data.cards.length, 15_675);
  assert.equal(new Set(data.cards.map((c) => c.id)).size, 15_675);
  assert.equal(data.sets.length, 329);

  const pb39Set = data.sets.find((s) => s.setCode === 'PB39');
  assert.ok(pb39Set, 'Missing PB39 ProductSet');
  assert.equal(pb39Set.jpName, 'バトルスピリッツ プレミアムペンタンBOXII');
  assert.equal(pb39Set.releaseDate, 'March 21, 2025');
  assert.equal(pb39Set.featuredCardId, 'pb39-pb39-cx01');
  assert.equal(pb39Set.totalCardsInSet, 0);

  // Release-date mirrors stay aligned
  const chronologySrc = fs.readFileSync(path.join(ROOT, 'src', 'utils', 'setChronology.ts'), 'utf8');
  assert.ok(
    chronologySrc.includes("PB39: '2025-03-21'"),
    'src/utils/setChronology.ts PB39 date must match 2025-03-21'
  );
  const setMetadataSrc = fs.readFileSync(path.join(ROOT, 'server', 'setMetadata.ts'), 'utf8');
  assert.ok(
    setMetadataSrc.includes('"PB39": {"name":"Battle Spirits Premium Pentan BOX II","releaseDate":"March 21, 2025"}'),
    'server/setMetadata.ts PB39 releaseDate must match March 21, 2025'
  );
});

test('P6.7.20.3 verifies all 20 native PB39 cards, 11 Revivals, verified corrections, and excluded reprints', () => {
  const { data } = loadCatalog();
  const byId = new Map(data.cards.map((c) => [c.id, c]));

  const pb39Cards = data.cards.filter((c) => c.setCode === 'PB39');
  assert.equal(pb39Cards.length, 20);
  assert.equal(pb39Cards.filter((c) => !c.isRevival).length, 9);
  assert.equal(pb39Cards.filter((c) => c.isRevival).length, 11);

  for (const spec of EXPECTED_PB39_IDS) {
    const card = byId.get(spec.id);
    assert.ok(card, `Missing PB39 card ${spec.id}`);
    assert.equal(card.cardNumber, spec.cardNumber);
    assert.equal(card.rarity, spec.rarity);
    assert.equal(card.isRevival, spec.isRevival);
    assert.equal(card.type, spec.type);
    assert.equal(card.setCode, 'PB39');
    assert.equal(card.blockIcon, 'Block 11');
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
    assert.equal(card.originalSetCode, undefined);
    assert.equal(card.associatedSetCodes, undefined);
  }

  // Spot-check the 5 P6.7.20.2 source corrections
  const x02 = byId.get('pb39-pb39-x02')!;
  assert.ok(
    x02.effects.some((e) => e.text.includes('+10000 BP')) &&
      x02.jpEffects?.some((e) => e.text.includes('BP+10000')),
    'PB39-X02 OC bonus must be +10000 BP'
  );

  const rvx01 = byId.get('pb39-pb39-rv-x01-rv')!;
  assert.ok(rvx01.jpFlavorText?.includes('リタイア'), 'PB39-RV X01 JP flavor must use リタイア');
  assert.equal(rvx01.flavorText, '');

  const rvx04 = byId.get('pb39-pb39-rv-x04-rv')!;
  assert.ok(
    rvx04.jpEffects?.some((e) => e.text.includes('Lv1/Lv2の相手のスピリット')),
    'PB39-RV X04 JP effect must state Lv1/Lv2 opposing Spirits'
  );

  const rvx05 = byId.get('pb39-pb39-rv-x05-rv')!;
  assert.equal(rvx05.rarity, 'X');
  assert.ok(rvx05.jpFlavorText?.includes('ペンタン'), 'PB39-RV X05 JP flavor must use ペンタン');

  // 6-color cards retain all six colors
  assert.equal(byId.get('pb39-pb39-x04')?.colors?.length, 6);
  assert.equal(byId.get('pb39-pb39-xx01')?.colors?.length, 6);

  // Artist attribution including Maruyama Hiroshi concept credit on PB39-RV005
  assert.equal(
    byId.get('pb39-pb39-rv005-rv')?.illustrator,
    'Poporucha (Art), Maruyama Hiroshi (Concept)'
  );
  assert.equal(byId.get('pb39-pb39-cx01')?.illustrator, 'Poporucha');

  // 9 excluded reprints remain present without PB39 association, and BS67-CP08 remains untouched
  for (const id of EXCLUDED_REPRINT_IDS) {
    const reprint = byId.get(id);
    assert.ok(reprint, `Excluded reprint ${id} missing`);
    assert.notEqual(reprint.setCode, 'PB39');
    assert.equal(reprint.associatedSetCodes, undefined);
  }
  assert.equal(byId.get('bs67-bs67-cp08')?.rarity, 'P');
});
