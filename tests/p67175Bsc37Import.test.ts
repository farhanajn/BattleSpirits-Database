import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card.ts';

const ROOT = process.cwd();
const CATALOG_GZ = path.join(ROOT, 'public', 'cards.json.gz');
const CATALOG_META = path.join(ROOT, 'public', 'cards.json.gz.meta.json');

const EXPECTED_NEW_IDS = [
  'bsc37-bsc37-010',
  'bsc37-bsc37-rv001-rv',
  'bsc37-bsc37-rv003-rv',
  'bsc37-bsc37-rv004-rv',
  'bsc37-bsc37-rv006-rv',
  'bsc37-bsc37-rv008-rv',
  'bsc37-bsc37-rv009-rv',
  'bsc37-bsc37-rv011-rv',
  'bsc37-bsc37-rvx01-rv',
  'bsc37-bsc37-rvx02-rv',
  'bsc37-bsc37-rvx03-rv',
  'bsc37-bsc37-x01',
  'bsc37-bsc37-x02',
  'bsc37-bsc37-x03',
];

const EXPECTED_BSC51_OVERLAP_IDS = [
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

test('P6.7.17.5 self-contained check verifies all 14 native BSC37 cards, overlaps, rarities, and spot checks', () => {
  const cur = loadGz(CATALOG_GZ);
  const meta = JSON.parse(fs.readFileSync(CATALOG_META, 'utf8'));
  const curById = new Map(cur.data.cards.map((c) => [c.id, c]));

  assert.equal(cur.data.cards.length, 15_682);
  assert.equal(curById.size, 15_682);
  assert.equal(cur.data.sets.length, 329);
  assert.equal(new Set(cur.data.sets.map((s) => s.setCode)).size, 329);

  assert.equal(meta.gzipSha256, sha256(cur.gz));
  assert.equal(meta.decompressedSha256, sha256(cur.raw));
  assert.equal(meta.compressedBytes, cur.gz.length);
  assert.equal(meta.decompressedBytes, cur.raw.length);
  assert.equal(meta.cardCount, 15_682);
  assert.equal(meta.uniqueIdCount, 15_682);
  assert.equal(meta.setCount, 329);

  assert.ok(curById.has('px26-std-rpx26-02'));
  for (const id of EXPECTED_BSC51_OVERLAP_IDS) {
    assert.equal(curById.get(id)?.setCode, 'BSC51', `${id} must stay under BSC51`);
  }
  assert.equal(
    cur.data.cards.filter((c) => c.setCode === 'BSC37' && ['BSC37-RV002', 'BSC37-RV007', 'BSC37-RV010', 'BSC37-RV012', 'BSC37-XX01'].includes(c.cardNumber)).length,
    0,
    'The 5 BSC51-assigned cards must not be duplicated under BSC37'
  );

  const added = EXPECTED_NEW_IDS.map((id) => {
    const c = curById.get(id);
    assert.ok(c, `Missing BSC37 card ${id}`);
    return c;
  });
  assert.equal(cur.data.cards.filter((c) => c.setCode === 'BSC37').length, 24);
  assert.equal(cur.data.sets.find((s) => s.setCode === 'BSC37')?.totalCardsInSet, 24);

  const rarities: Record<string, string> = {
    'bsc37-bsc37-010': 'C',
    'bsc37-bsc37-rv001-rv': 'C',
    'bsc37-bsc37-rv003-rv': 'C',
    'bsc37-bsc37-rv004-rv': 'C',
    'bsc37-bsc37-rv006-rv': 'R',
    'bsc37-bsc37-rv008-rv': 'C',
    'bsc37-bsc37-rv009-rv': 'R',
    'bsc37-bsc37-rv011-rv': 'M',
    'bsc37-bsc37-rvx01-rv': 'X',
    'bsc37-bsc37-rvx02-rv': 'X',
    'bsc37-bsc37-rvx03-rv': 'X',
    'bsc37-bsc37-x01': 'X',
    'bsc37-bsc37-x02': 'X',
    'bsc37-bsc37-x03': 'X',
  };
  let revivalCount = 0;
  for (const card of added) {
    assert.equal(card.setCode, 'BSC37');
    assert.equal(card.rarity, rarities[card.id], `${card.id} printed rarity mismatch`);
    assert.notEqual(card.rarity, 'TR');
    assert.notEqual(card.rarity, 'TX');
    assert.equal(card.blockIcon, 'Block 7');
    assert.equal(card.effectLanguage, 'en');
    assert.equal(card.effectSource, 'community-wiki');
    assert.deepEqual(card.unavailableFields, ['officialEnglishName', 'officialEnglishEffect']);
    assert.ok(card.artworkImage.startsWith('/api/wiki/image?file=BSC37-'));
    assert.equal(card.artworkStatus, 'verified');
    assert.equal(card.artworkVerified, true);
    assert.ok(!card.cardNumber.includes(' '), `${card.id} cardNumber must not contain spaces`);
    const expectRv = card.id.endsWith('-rv');
    assert.equal(card.isRevival, expectRv, `${card.id} isRevival mismatch`);
    if (expectRv) revivalCount++;
  }
  assert.equal(revivalCount, 10);

  const rv011 = curById.get('bsc37-bsc37-rv011-rv')!;
  assert.ok(rv011.effects[1].timing.startsWith('[LV1][LV2][LV3]'));
  assert.ok(!rv011.effects[1].timing.includes('[LV1][LV1]'));

  const rv009 = curById.get('bsc37-bsc37-rv009-rv')!;
  assert.ok(rv009.jpEffects?.[1]?.timing.includes('3/5/6/7'));
  assert.ok(rv009.jpEffects?.[2]?.text.includes('【CoZ12】'));

  const rvx01 = curById.get('bsc37-bsc37-rvx01-rv')!;
  assert.equal(rvx01.cardNumber, 'BSC37-RVX01');
  assert.equal(rvx01.galleryImages?.length, 2);

  const x02 = curById.get('bsc37-bsc37-x02')!;
  assert.equal(x02.galleryImages?.length, 3);

  const magic010 = curById.get('bsc37-bsc37-010')!;
  assert.equal(magic010.type, 'Magic');
  assert.equal(magic010.artVariant, 'magic');
  assert.deepEqual(magic010.symbols, {});

  const storeSha = sha256(fs.readFileSync(path.join(ROOT, 'src', 'utils', 'offlineCardStore.ts')));
  assert.equal(storeSha, '2bc5132b48bc4c08a99b523597ac2e658540b103a26020f38a0e6cd341bf4a82');
});

