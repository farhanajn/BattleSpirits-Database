import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card.ts';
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

const EXPECTED_PB02_NATIVE: Array<{
  id: string;
  cardNumber: string;
  rarity: BattleSpiritsCard['rarity'];
  type: BattleSpiritsCard['type'];
  hasFlavor: boolean;
}> = [
  { id: 'pb02-pb02-g01', cardNumber: 'PB02-G01', rarity: 'PB', type: 'Spirit', hasFlavor: true },
  { id: 'pb02-pb02-g03', cardNumber: 'PB02-G03', rarity: 'PB', type: 'Spirit', hasFlavor: true },
  { id: 'pb02-pb02-g04', cardNumber: 'PB02-G04', rarity: 'PB', type: 'Spirit', hasFlavor: true },
  { id: 'pb02-pb02-g05', cardNumber: 'PB02-G05', rarity: 'PB', type: 'Spirit', hasFlavor: true },
  { id: 'pb02-pb02-g06', cardNumber: 'PB02-G06', rarity: 'PB', type: 'Spirit', hasFlavor: true },
  { id: 'pb02-pb02-g07', cardNumber: 'PB02-G07', rarity: 'PB', type: 'Spirit', hasFlavor: true },
  { id: 'pb02-pb02-g10', cardNumber: 'PB02-G10', rarity: 'PB', type: 'Magic', hasFlavor: false },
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

test('P6.7.22.1 artifact hashes, counts, PB02 ProductSet metadata, and release-date mirrors match approved import', () => {
  const { gz, raw, metaBuf, meta, data } = loadCatalog();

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

  const pb02Set = data.sets.find((s) => s.setCode === 'PB02');
  assert.ok(pb02Set, 'Missing PB02 ProductSet');
  assert.equal(pb02Set.name, 'Collaboration Starter: Destroy All Toho Kaiju');
  assert.equal(pb02Set.jpName, 'バトルスピリッツ コラボスターター 東宝怪獣総進撃');
  assert.equal(pb02Set.releaseDate, 'September 20, 2019');
  assert.equal(pb02Set.featuredCardId, 'pb02-pb02-g04');
  assert.equal(pb02Set.totalCardsInSet, 0);
  assert.equal(pb02Set.wikiUrl, 'https://battle-spirits.fandom.com/wiki/PB02');

  const chronologySrc = fs.readFileSync(path.join(ROOT, 'src', 'utils', 'setChronology.ts'), 'utf8');
  assert.ok(
    chronologySrc.includes("PB02: '2019-09-20'"),
    'src/utils/setChronology.ts PB02 date must match 2019-09-20'
  );
  const setMetadataSrc = fs.readFileSync(path.join(ROOT, 'server', 'setMetadata.ts'), 'utf8');
  assert.ok(
    setMetadataSrc.includes(
      '"PB02": {"name":"Collaboration Starter: Destroy All Toho Kaiju","releaseDate":"September 20, 2019"}'
    ),
    'server/setMetadata.ts PB02 releaseDate must match September 20, 2019'
  );
});

test('P6.7.22.1 verifies all 7 native PB02 cards, 3 CB28 associations, exclusions, and preserved baseline counts', () => {
  const { data } = loadCatalog();
  const byId = new Map(data.cards.map((c) => [c.id, c]));

  const pb02Cards = data.cards.filter((c) => c.setCode === 'PB02');
  assert.equal(pb02Cards.length, 7);
  assert.equal(pb02Cards.filter((c) => c.isRevival).length, 0);

  for (const spec of EXPECTED_PB02_NATIVE) {
    const card = byId.get(spec.id);
    assert.ok(card, `Missing PB02 card ${spec.id}`);
    assert.equal(card.cardNumber, spec.cardNumber);
    assert.equal(card.rarity, spec.rarity);
    assert.equal(card.type, spec.type);
    assert.equal(card.setCode, 'PB02');
    assert.equal(card.blockIcon, 'Block 6');
    assert.equal(card.isRevival, false);
    assert.equal(card.isToken, false);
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
    assert.ok(card.unavailableFields?.includes('officialEnglishName'));
    assert.ok(card.unavailableFields?.includes('officialEnglishEffect'));
    assert.ok(card.unavailableFields?.includes('artwork'));
    assert.equal(card.unavailableFields?.includes('illustrator'), false);
    assert.equal(card.originalSetCode, undefined);
    assert.equal(card.associatedSetCodes, undefined);

    if (spec.hasFlavor) {
      assert.ok(card.flavorText.length > 0, `${spec.id} missing flavorText`);
      assert.ok(card.jpFlavorText && card.jpFlavorText.length > 0, `${spec.id} missing jpFlavorText`);
      assert.equal(card.unavailableFields?.includes('flavorText'), false);
    } else {
      assert.equal(card.flavorText, '');
      assert.equal(card.jpFlavorText, '');
      assert.ok(card.unavailableFields?.includes('flavorText'));
    }
  }

  // Verified Bandai inline-icon decoding and authorized typo correction
  const g01 = byId.get('pb02-pb02-g01')!;
  assert.ok(g01.jpEffects?.some((e) => e.timing.includes('赤2緑1')));
  assert.ok(g01.effects.some((e) => e.timing.includes('Red 2, Green 1')));

  const g05 = byId.get('pb02-pb02-g05')!;
  assert.ok(g05.jpEffects?.every((e, i) => (i === 1 ? true : e.text.includes('ソウルコア'))));
  assert.ok(g05.effects[0].text.includes('Soul Core') && g05.effects[2].text.includes('Soul Core'));

  const g06 = byId.get('pb02-pb02-g06')!;
  assert.ok(g06.flavorText.includes('scattered') && !g06.flavorText.includes('scatterd'));

  // Exactly 3 existing CB28 records carry PB02 membership associations with original fields preserved
  const expectedAssoc: Array<[string, BattleSpiritsCard['rarity']]> = [
    ['cb28-pb02-g02', 'C'],
    ['cb28-pb02-g08', 'X'],
    ['cb28-pb02-g09', 'X'],
  ];
  for (const [id, rarity] of expectedAssoc) {
    const rec = byId.get(id);
    assert.ok(rec, `Missing CB28 record ${id}`);
    assert.equal(rec.setCode, 'CB28');
    assert.equal(rec.rarity, rarity);
    assert.equal(rec.blockIcon, 'Block 6');
    assert.equal(rec.originalSetCode, 'PB02');
    assert.deepEqual(rec.associatedSetCodes, ['PB02']);
  }

  // No duplicate native records for the 3 associated cards; no BS33-079/SD06-016 under PB02
  assert.equal(byId.get('pb02-pb02-g02'), undefined);
  assert.equal(byId.get('pb02-pb02-g08'), undefined);
  assert.equal(byId.get('pb02-pb02-g09'), undefined);
  assert.equal(
    data.cards.filter(
      (c) => c.setCode === 'PB02' && (c.cardNumber === 'BS33-079' || c.cardNumber === 'SD06-016')
    ).length,
    0
  );

  // cb28-bsc19-040 remains unassociated; BSC19 and BSC26 remain 0 native
  const c19040 = byId.get('cb28-bsc19-040')!;
  assert.equal(c19040.originalSetCode, undefined);
  assert.equal(c19040.associatedSetCodes, undefined);
  assert.equal(data.cards.filter((c) => c.setCode === 'BSC19').length, 0);
  assert.equal(data.cards.filter((c) => c.setCode === 'BSC26').length, 0);

  // Total catalog-wide originalSetCode/associatedSetCodes = 46 (10 prior + 21 P6.7.24.2 + 7 P6.7.24.5 PB05 + 8 P6.7.24.8 PB09)
  const assocAll = data.cards.filter(
    (c) => c.originalSetCode || (Array.isArray(c.associatedSetCodes) && c.associatedSetCodes.length > 0)
  );
  assert.equal(assocAll.length, 49);

  // Unified counts & REVIVAL reconciliation preserved identically
  const counts = computeCardCountsBySetCode(data.cards);
  assert.equal(counts.get('PB02'), 10);
  assert.equal(counts.get('PB08'), 18);
  assert.equal(counts.get('PB39'), 20);
  assert.equal(counts.get('TOKENS'), 4);
  assert.equal(counts.get('REVIVAL'), 888);
  assert.equal(data.cards.filter((c) => c.setCode === 'PB08').length, 16);
  assert.equal(data.cards.filter((c) => c.setCode === 'PB39').length, 20);
  assert.equal(data.cards.filter((c) => c.setCode === 'PB32').length, 0);

  const cons = consolidateCatalogCards(data.cards, data.sets);
  assert.equal(cons.consolidatedCards.filter((c) => c.isRevival === true).length, 808);
  assert.equal(cons.pairedCatalogCards.filter((c) => c.isRevival === true).length, 788);
});
