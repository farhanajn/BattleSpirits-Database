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
const BACKUP_GZ = path.join(
  ROOT,
  '.staging',
  'backups-e6-p67152',
  '20261227T114447Z',
  'public__cards.json.gz'
);

const sha256 = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

const EXPECTED_NEW_PC_IDS = [
  'pc01-pc01-001', 'pc01-pc01-cp01-rv', 'pc01-pc01-cx01', 'pc01-pc01-rv001-rv',
  'pc01-pc01-rv002-rv', 'pc01-pc01-rv003-rv', 'pc01-pc01-x01',
  'pc02-pc02-001', 'pc02-pc02-002', 'pc02-pc02-cp01-rv', 'pc02-pc02-cx01',
  'pc02-pc02-rv001-rv', 'pc02-pc02-rv002-rv', 'pc02-pc02-x01',
  'pc03-pc03-001', 'pc03-pc03-002', 'pc03-pc03-003', 'pc03-pc03-004',
  'pc03-pc03-005', 'pc03-pc03-x01', 'pc03-pc03-x02', 'pc03-pc03-x03',
  'pc04-pc04-001', 'pc04-pc04-002', 'pc04-pc04-003', 'pc04-pc04-004',
  'pc04-pc04-005', 'pc04-pc04-006', 'pc04-pc04-x01', 'pc04-pc04-x02',
  'pc05-pc05-001', 'pc05-pc05-002', 'pc05-pc05-003', 'pc05-pc05-004',
  'pc05-pc05-005', 'pc05-pc05-x01',
  'pc06-pc06-001', 'pc06-pc06-002',
  'pc07-pc07-001', 'pc07-pc07-002',
  'pc08-pc08-001', 'pc08-pc08-002', 'pc08-pc08-003', 'pc08-pc08-004',
  'pc08-pc08-005', 'pc08-pc08-x01', 'pc08-pc08-x02', 'pc08-pc08-x03',
  'pc09-pc09-001', 'pc09-pc09-002', 'pc09-pc09-003', 'pc09-pc09-004',
  'pc09-pc09-005', 'pc09-pc09-x01', 'pc09-pc09-x02', 'pc09-pc09-x03',
  'pc10-pc10-001', 'pc10-pc10-002', 'pc10-pc10-003', 'pc10-pc10-004',
  'pc10-pc10-005', 'pc10-pc10-006', 'pc10-pc10-x01', 'pc10-pc10-x02',
  'pc11-pc11-001', 'pc11-pc11-002', 'pc11-pc11-003', 'pc11-pc11-004',
  'pc11-pc11-005', 'pc11-pc11-x01', 'pc11-pc11-x02', 'pc11-pc11-x03',
  'pc12-pc12-001', 'pc12-pc12-002', 'pc12-pc12-003', 'pc12-pc12-004',
  'pc12-pc12-005', 'pc12-pc12-x01', 'pc12-pc12-x02', 'pc12-pc12-x03',
];

const EXPECTED_REVIVAL_IDS = [
  'pc01-pc01-rv001-rv',
  'pc01-pc01-rv002-rv',
  'pc01-pc01-rv003-rv',
  'pc01-pc01-cp01-rv',
  'pc02-pc02-rv001-rv',
  'pc02-pc02-rv002-rv',
  'pc02-pc02-cp01-rv',
];

const EXPECTED_PER_SET: Record<string, number> = {
  PC01: 7, PC02: 7, PC03: 8, PC04: 8, PC05: 6, PC06: 2,
  PC07: 2, PC08: 8, PC09: 8, PC10: 8, PC11: 8, PC12: 8,
};

const EXCLUDED_REPRINT_NUMBERS = [
  'BS52-TX03', 'BS53-TX04', 'CB21-X01', 'CB21-X02',
  'BS64-084', 'BS60-089', 'BS61-070', 'BS64-087', 'BS60-094', 'BS60-096',
  'BS62-070', 'BS65-078', 'BS60-090', 'BS63-086', 'BS65-083', 'BS65-089',
];

function loadGz(p: string) {
  const raw = zlib.gunzipSync(fs.readFileSync(p));
  return { raw, data: JSON.parse(raw.toString('utf8')) as { cards: BattleSpiritsCard[]; sets: ProductSet[] } };
}

test('P6.7.15.2-R1 imports exactly 80 native PC cards and enriches 12 existing PC ProductSets in place', () => {
  const cur = loadGz(CATALOG_GZ);
  const old = loadGz(BACKUP_GZ);

  assert.equal(cur.data.cards.length, 15_630);
  assert.equal(new Set(cur.data.cards.map((c) => c.id)).size, 15_630);
  assert.equal(cur.data.sets.length, 329);
  assert.equal(new Set(cur.data.sets.map((s) => s.setCode)).size, 329);
  assert.equal(cur.raw.length, 35_923_027);
  assert.equal(sha256(cur.raw), 'bbfe0eed4e72a09248cf2d27171ad51b4c106b8ba03fce276d14e677e3b2758c');

  const p67156Manifest = new Map(
    (
      JSON.parse(
        fs.readFileSync(path.join(ROOT, '.staging', 'p67156', 'manifest-master.json'), 'utf8')
      ) as Array<{ id: string; from: string; to: string }>
    ).map((m) => [m.id, m])
  );

  // Zero baseline card mutations across all 15,535 P6.7.14.2 records (outside authorized P6.7.15.6 rarity & P6.7.17.5.6 BSC37 assoc edits)
  const P671756_BSC37_ASSOC_IDS = new Set([
    'bsc51-bsc37-rv002-rv',
    'bsc51-bsc37-rv007-rv',
    'bsc51-bsc37-rv010-rv',
    'bsc51-bsc37-rv012-rv',
    'bsc51-bsc37-xx01',
  ]);
  const oldById = new Map(old.data.cards.map((c) => [c.id, JSON.stringify(c)]));
  const curById = new Map(cur.data.cards.map((c) => [c.id, c]));
  for (const [id, json] of oldById.entries()) {
    const rawCard = curById.get(id);
    assert.ok(rawCard, `Missing baseline card ${id}`);
    const c = (() => {
      if (!P671756_BSC37_ASSOC_IDS.has(id)) return rawCard;
      assert.equal(rawCard.originalSetCode, 'BSC37', `${id} originalSetCode mismatch`);
      assert.deepEqual(rawCard.associatedSetCodes, ['BSC37'], `${id} associatedSetCodes mismatch`);
      const copy = { ...rawCard };
      delete copy.originalSetCode;
      delete copy.associatedSetCodes;
      return copy;
    })();
    const rarChange = p67156Manifest.get(id);
    const comparable = rarChange
      ? (() => {
          assert.equal(c.rarity, rarChange.to, `Unexpected P6.7.15.6 rarity on ${id}`);
          return { ...c, rarity: rarChange.from };
        })()
      : c;
    assert.equal(JSON.stringify(comparable), json, `Baseline card mutated: ${id}`);
  }

  // Zero non-PC ProductSet mutations across all 317 non-PC sets
  let updatedSetCount = 0;
  for (const oldSet of old.data.sets) {
    const curSet = cur.data.sets.find((s) => s.setCode === oldSet.setCode);
    assert.ok(curSet, `Missing ProductSet ${oldSet.setCode}`);
    if (/^PC(?:0[1-9]|1[0-2])$/.test(oldSet.setCode)) {
      assert.notEqual(JSON.stringify(curSet), JSON.stringify(oldSet), `Expected ${oldSet.setCode} enriched`);
      assert.ok(curSet.jpName && curSet.jpName.length > 0, `${oldSet.setCode} missing jpName`);
      assert.notEqual(curSet.releaseDate, 'Premium Card Set', `${oldSet.setCode} kept placeholder releaseDate`);
      assert.equal(curSet.totalCardsInSet, 8, `${oldSet.setCode} totalCardsInSet must be 8`);
      updatedSetCount++;
    } else if (oldSet.setCode === 'PX26-STD') {
      assert.equal(curSet.totalCardsInSet, 2, 'PX26-STD totalCardsInSet must be 2 after P6.7.17.3');
      assert.equal(JSON.stringify({ ...curSet, totalCardsInSet: oldSet.totalCardsInSet }), JSON.stringify(oldSet));
    } else if (oldSet.setCode === 'BSC37') {
      assert.equal(curSet.totalCardsInSet, 24, 'BSC37 totalCardsInSet must be 24 after P6.7.17.5');
      assert.equal(JSON.stringify({ ...curSet, totalCardsInSet: oldSet.totalCardsInSet }), JSON.stringify(oldSet));
    } else {
      assert.equal(JSON.stringify(curSet), JSON.stringify(oldSet), `Non-PC ProductSet mutated: ${oldSet.setCode}`);
    }
  }
  assert.equal(updatedSetCount, 12);

  // PC11 full title check
  const pc11 = cur.data.sets.find((s) => s.setCode === 'PC11');
  assert.equal(pc11?.name, 'Battle Spirits Premium Card Set: GODZILLA V.S. EVANGELION');
  assert.equal(pc11?.jpName, 'バトスピプレミアムカードセットゴジラ対エヴァンゲリオン');

  // Exact 80 added PC card manifest (excluding later P6.7.17.3 and P6.7.17.5 imports)
  const added = cur.data.cards.filter(
    (c) =>
      !oldById.has(c.id) &&
      c.id !== 'px26-std-rpx26-02' &&
      !(c.setCode === 'BSC37' && /^bsc37-bsc37-(?:010|rv0(?:0[134689]|11)-rv|rvx0[1-3]-rv|x0[1-3])$/.test(c.id))
  );
  assert.equal(added.length, 80);
  assert.deepEqual(new Set(added.map((c) => c.id)), new Set(EXPECTED_NEW_PC_IDS));

  // Per-set counts & zero excluded reprints inside PC sets
  for (const [code, expected] of Object.entries(EXPECTED_PER_SET)) {
    const inSet = cur.data.cards.filter((c) => c.setCode === code);
    assert.equal(inSet.length, expected, `${code} count mismatch`);
    for (const rep of EXCLUDED_REPRINT_NUMBERS) {
      assert.ok(
        !inSet.some((c) => c.cardNumber.toUpperCase().startsWith(rep)),
        `Reprint ${rep} must not be imported under ${code}`
      );
    }
  }

  // PC04-X02 belongs to PC04 (guard against Wiki set1=PC05 typo)
  const pc04x02 = curById.get('pc04-pc04-x02');
  assert.equal(pc04x02?.setCode, 'PC04');

  // All 7 Revival cards verified
  for (const rid of EXPECTED_REVIVAL_IDS) {
    const rc = curById.get(rid);
    assert.ok(rc, `Missing Revival card ${rid}`);
    assert.equal(rc.isRevival, true);
    assert.ok(rc.artworkImage.startsWith(`/api/wiki/image?file=${rc.cardNumber}.png`), `${rid} bad proxy URL`);
    assert.ok(rc.effects.length > 0 && rc.jpEffects && rc.jpEffects.length > 0, `${rid} missing EN/JP effects`);
  }

  // Rarity mapping: PC -> P (54) + Campaign Promo -> P (2) = 56, CX = 2, X = 22
  const rarityCounts: Record<string, number> = {};
  let blankIll = 0;
  let blankFlv = 0;
  for (const card of added) {
    rarityCounts[card.rarity] = (rarityCounts[card.rarity] || 0) + 1;
    assert.equal(card.effectLanguage, 'en');
    assert.equal(card.effectSource, 'community-wiki');
    assert.ok(card.jpName.length > 0, `${card.id} missing jpName`);
    assert.ok(card.effects.length > 0, `${card.id} missing EN effects`);
    assert.ok(card.jpEffects && card.jpEffects.length > 0, `${card.id} missing JP effects`);
    assert.ok(card.artworkImage.startsWith(`/api/wiki/image?file=${card.cardNumber}.png`), `${card.id} bad proxy URL`);
    assert.equal(card.artworkStatus, 'missing');
    if (!card.illustrator) blankIll++;
    if (!card.flavorText) blankFlv++;
    if (card.type === 'Spirit' || card.type === 'Ultimate') {
      assert.ok(card.levels && card.levels.length > 0 && card.levels.every((l) => l.bp > 0), `${card.id} bad levels`);
    }
    const serializedFields = JSON.stringify({
      effects: card.effects,
      jpEffects: card.jpEffects,
      flavorText: card.flavorText,
      illustrator: card.illustrator,
    });
    assert.ok(!/\{\{|\}\}|\[\[|\]\]/.test(serializedFields), `${card.id} leaked Wiki markup`);
  }
  assert.deepEqual(rarityCounts, { P: 56, CX: 2, X: 22 });
  assert.equal(blankIll, 16);
  assert.equal(blankFlv, 20);

  // Protected P6.3.9 file unchanged
  const storeSha = sha256(fs.readFileSync(path.join(ROOT, 'src', 'utils', 'offlineCardStore.ts')));
  assert.equal(storeSha, '2bc5132b48bc4c08a99b523597ac2e658540b103a26020f38a0e6cd341bf4a82');
});

test('P6.7.15.2-R1 newly imported PC01–PC12 cards are searchable by English name, Japanese name, and set filter', () => {
  const cur = loadGz(CATALOG_GZ).data;
  const indexedSets = synchronizeAndIndexSets([cur.sets], cur.cards);
  const consolidated = consolidateCatalogCards(cur.cards, indexedSets.sets);
  const knownSetCodes = new Set<string>(['TOKENS', 'REVIVAL', ...indexedSets.byCode.keys()]);

  const bySetPc04 = filterConsolidatedCatalogCards(
    consolidated,
    { ...INITIAL_FILTER_STATE, setCode: 'PC04', sortBy: 'number' },
    { knownSetCodes, indexedSetDirectory: indexedSets, setLookupByCode: indexedSets.byCode, preserveRequestedSort: true }
  );
  assert.equal(bySetPc04.cards.length, 8);
  assert.ok(bySetPc04.cards.some((c) => c.id === 'pc04-pc04-x02'));

  const bySetPc11 = filterConsolidatedCatalogCards(
    consolidated,
    { ...INITIAL_FILTER_STATE, setCode: 'PC11', sortBy: 'number' },
    { knownSetCodes, indexedSetDirectory: indexedSets, setLookupByCode: indexedSets.byCode, preserveRequestedSort: true }
  );
  assert.equal(bySetPc11.cards.length, 8);

  const byEn = filterConsolidatedCatalogCards(
    consolidated,
    { ...INITIAL_FILTER_STATE, search: 'New Generation Ultraman Blazar', sortBy: 'relevance' },
    { knownSetCodes, indexedSetDirectory: indexedSets, setLookupByCode: indexedSets.byCode, preserveRequestedSort: true }
  );
  assert.ok(byEn.cards.some((c) => c.id === 'pc04-pc04-x01'));

  const byJp = filterConsolidatedCatalogCards(
    consolidated,
    { ...INITIAL_FILTER_STATE, search: 'アルティメット・ドライアン', sortBy: 'relevance' },
    { knownSetCodes, indexedSetDirectory: indexedSets, setLookupByCode: indexedSets.byCode, preserveRequestedSort: true }
  );
  assert.ok(byJp.cards.some((c) => c.id === 'pc01-pc01-cp01-rv'));
});
