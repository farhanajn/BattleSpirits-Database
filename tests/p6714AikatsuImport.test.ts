import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card.ts';
import {
  INITIAL_FILTER_STATE,
  filterConsolidatedCatalogCards,
} from '../src/utils/cardFilterNormalization.ts';
import { consolidateCatalogCards } from '../src/utils/reprintConsolidation.ts';
import { synchronizeAndIndexSets } from '../src/utils/setMetadataSync.ts';

const ROOT = process.cwd();
const CATALOG_GZ = path.join(ROOT, 'public', 'cards.json.gz');

const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

const EXPECTED_NEW_RCB02_IDS = [
  '26rcb02-26rcb02-002', '26rcb02-26rcb02-003', '26rcb02-26rcb02-006',
  '26rcb02-26rcb02-008', '26rcb02-26rcb02-009', '26rcb02-26rcb02-010',
  '26rcb02-26rcb02-011', '26rcb02-26rcb02-013', '26rcb02-26rcb02-015',
  '26rcb02-26rcb02-016', '26rcb02-26rcb02-018', '26rcb02-26rcb02-019',
  '26rcb02-26rcb02-021', '26rcb02-26rcb02-022', '26rcb02-26rcb02-024',
  '26rcb02-26rcb02-025', '26rcb02-26rcb02-028', '26rcb02-26rcb02-030',
  '26rcb02-26rcb02-032', '26rcb02-26rcb02-033', '26rcb02-26rcb02-036',
  '26rcb02-26rcb02-038', '26rcb02-26rcb02-039', '26rcb02-26rcb02-041',
  '26rcb02-26rcb02-042', '26rcb02-26rcb02-044', '26rcb02-26rcb02-046',
  '26rcb02-26rcb02-048', '26rcb02-26rcb02-049', '26rcb02-26rcb02-050',
  '26rcb02-26rcb02-052', '26rcb02-26rcb02-053', '26rcb02-26rcb02-054',
  '26rcb02-26rcb02-055', '26rcb02-26rcb02-059', '26rcb02-26rcb02-060',
  '26rcb02-26rcb02-061', '26rcb02-26rcb02-062', '26rcb02-26rcb02-063',
  '26rcb02-26rcb02-064', '26rcb02-26rcb02-065', '26rcb02-26rcb02-066',
  '26rcb02-26rcb02-067', '26rcb02-26rcb02-x01', '26rcb02-26rcb02-x02',
  '26rcb02-26rcb02-x03', '26rcb02-26rcb02-x04', '26rcb02-26rcb02-x05',
  '26rcb02-26rcb02-x06', '26rcb02-26rcb02-x07', '26rcb02-26rcb02-x08',
  '26rcb02-26rcb02-x09', '26rcb02-26rcb02-x11', '26rcb02-26rcb02-x12',
];

const EXPECTED_NEW_RSD12_IDS = [
  '26rsd12-26rsd12-002', '26rsd12-26rsd12-004', '26rsd12-26rsd12-006',
  '26rsd12-26rsd12-007', '26rsd12-26rsd12-008', '26rsd12-26rsd12-009',
  '26rsd12-26rsd12-010', '26rsd12-26rsd12-011', '26rsd12-26rsd12-012',
  '26rsd12-26rsd12-013', '26rsd12-26rsd12-014', '26rsd12-26rsd12-015',
  '26rsd12-26rsd12-x01', '26rsd12-26rsd12-x02', '26rsd12-26rsd12-x03',
];

function loadGz(p: string) {
  const raw = zlib.gunzipSync(fs.readFileSync(p));
  return { raw, data: JSON.parse(raw.toString('utf8')) as { cards: BattleSpiritsCard[]; sets: ProductSet[] } };
}

test('P6.7.14.2 self-contained manifest check verifies all 54 26RCB02 + 15 26RSD12 imported cards', () => {
  const cur = loadGz(CATALOG_GZ);
  const curById = new Map(cur.data.cards.map((c) => [c.id, c]));

  assert.equal(cur.data.cards.length, 15_703);
  assert.equal(curById.size, 15_703);
  assert.equal(cur.data.sets.length, 329);
  assert.equal(cur.raw.length, 36_123_990);
  assert.equal(sha256(cur.raw), 'a143437177fb2be1955e28d7c13d3817d9eb594c9eff7029afd1f9c66c7013b3');

  const expectedIds = [...EXPECTED_NEW_RCB02_IDS, ...EXPECTED_NEW_RSD12_IDS];
  assert.equal(new Set(expectedIds).size, 69);
  const added = expectedIds.map((id) => {
    const card = curById.get(id);
    assert.ok(card, `Missing imported Aikatsu! card ${id}`);
    return card;
  });

  assert.equal(cur.data.cards.filter((c) => c.setCode === '26RCB02').length, 81);
  assert.equal(cur.data.cards.filter((c) => c.setCode === '26RSD12').length, 18);

  for (const card of added) {
    assert.equal(card.effectLanguage, 'en');
    assert.equal(card.effectSource, 'community-wiki');
    assert.ok(card.effects.length > 0, `${card.id} missing EN effects`);
    assert.ok(card.jpEffects && card.jpEffects.length > 0, `${card.id} missing JP effects`);
    assert.ok(card.jpName.length > 0, `${card.id} missing jpName`);
    assert.ok(card.artworkImage.startsWith(`/api/wiki/image?file=${card.cardNumber}.png`), `${card.id} bad proxy URL`);
    assert.ok(!card.illustrator.includes('=') && !card.illustrator.startsWith('|'), `${card.id} leaked markup in illustrator`);
    if (card.type === 'Spirit') {
      assert.ok(card.levels && card.levels.every((l) => l.bp > 0), `${card.id} Spirit has 0 BP level`);
    }
    assert.ok(!/(secret|over\s*secret|bonus)/i.test(card.id), `${card.id} must not be parallel/secret record`);
  }

  const storeSha = sha256(fs.readFileSync(path.join(ROOT, 'src', 'utils', 'offlineCardStore.ts')));
  assert.equal(storeSha, '2bc5132b48bc4c08a99b523597ac2e658540b103a26020f38a0e6cd341bf4a82');
});

test('P6.7.14.2 newly imported Aikatsu! cards are searchable by English name, Japanese name, and set filter', () => {
  const cur = loadGz(CATALOG_GZ).data;
  const indexedSets = synchronizeAndIndexSets([cur.sets], cur.cards);
  const consolidated = consolidateCatalogCards(cur.cards, indexedSets.sets);
  const knownSetCodes = new Set<string>(['TOKENS', 'REVIVAL', ...indexedSets.byCode.keys()]);

  const bySetRcb = filterConsolidatedCatalogCards(
    consolidated,
    { ...INITIAL_FILTER_STATE, setCode: '26RCB02', sortBy: 'number' },
    { knownSetCodes, indexedSetDirectory: indexedSets, setLookupByCode: indexedSets.byCode, preserveRequestedSort: true }
  );
  assert.equal(bySetRcb.cards.length, 81);

  const bySetRsd = filterConsolidatedCatalogCards(
    consolidated,
    { ...INITIAL_FILTER_STATE, setCode: '26RSD12', sortBy: 'number' },
    { knownSetCodes, indexedSetDirectory: indexedSets, setLookupByCode: indexedSets.byCode, preserveRequestedSort: true }
  );
  assert.equal(bySetRsd.cards.length, 18);

  const byEn = filterConsolidatedCatalogCards(
    consolidated,
    { ...INITIAL_FILTER_STATE, search: 'Kaleido Mirror Coord', sortBy: 'relevance' },
    { knownSetCodes, indexedSetDirectory: indexedSets, setLookupByCode: indexedSets.byCode, preserveRequestedSort: true }
  );
  assert.ok(byEn.cards.some((c) => c.id === '26rcb02-26rcb02-x11'));

  const byJp = filterConsolidatedCatalogCards(
    consolidated,
    { ...INITIAL_FILTER_STATE, search: 'ローズボンボンコーデ', sortBy: 'relevance' },
    { knownSetCodes, indexedSetDirectory: indexedSets, setLookupByCode: indexedSets.byCode, preserveRequestedSort: true }
  );
  assert.ok(byJp.cards.some((c) => c.id === '26rsd12-26rsd12-x03'));
});
