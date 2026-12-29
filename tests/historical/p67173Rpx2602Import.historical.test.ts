import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { BattleSpiritsCard, ProductSet } from '../../src/types/card.ts';
import { resolveHistoricalArchives } from '../helpers/historicalArchive.ts';

const ROOT = process.cwd();
const CATALOG_GZ = path.join(ROOT, 'public', 'cards.json.gz');
const CATALOG_META = path.join(ROOT, 'public', 'cards.json.gz.meta.json');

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

test('P6.7.17.3 imports exactly one RPX26-02 card into PX26-STD with zero unrelated mutations', () => {
  const archives = resolveHistoricalArchives(['p67173-backup-gz']);
  const BACKUP_GZ = archives['p67173-backup-gz'].resolvedPath;

  const cur = loadGz(CATALOG_GZ);
  const old = loadGz(BACKUP_GZ);
  const meta = JSON.parse(fs.readFileSync(CATALOG_META, 'utf8'));

  assert.equal(old.data.cards.length, 15_615);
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

  const P67175_BSC37_IDS = new Set([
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
  ]);

  // Every baseline card (including RPX26-01) must remain byte-for-byte identical
  // (outside the 5 authorized P6.7.17.5.6 BSC37 association metadata additions)
  const P671756_BSC37_ASSOC_IDS = new Set([
    'bsc51-bsc37-rv002-rv',
    'bsc51-bsc37-rv007-rv',
    'bsc51-bsc37-rv010-rv',
    'bsc51-bsc37-rv012-rv',
    'bsc51-bsc37-xx01',
  ]);
  const curById = new Map(cur.data.cards.map((c) => [c.id, c]));
  const oldById = new Map(old.data.cards.map((c) => [c.id, c]));
  for (const [id, prev] of oldById.entries()) {
    const rawNext = curById.get(id);
    assert.ok(rawNext, `Missing baseline card ${id}`);
    const next = (() => {
      if (!P671756_BSC37_ASSOC_IDS.has(id)) return rawNext;
      assert.equal(rawNext.originalSetCode, 'BSC37', `${id} originalSetCode mismatch`);
      assert.deepEqual(rawNext.associatedSetCodes, ['BSC37'], `${id} associatedSetCodes mismatch`);
      const copy = { ...rawNext };
      delete copy.originalSetCode;
      delete copy.associatedSetCodes;
      return copy;
    })();
    assert.equal(JSON.stringify(next), JSON.stringify(prev), `Baseline card mutated: ${id}`);
  }

  // Exactly one P6.7.17.3 card ID added: px26-std-rpx26-02 (excluding later P6.7.17.5 BSC37 14-card import)
  const added = cur.data.cards.filter((c) => !oldById.has(c.id) && !P67175_BSC37_IDS.has(c.id));
  assert.equal(added.length, 1);
  const card = added[0];
  assert.equal(card.id, 'px26-std-rpx26-02');
  assert.equal(cur.data.cards.filter((c) => c.cardNumber === 'RPX26-02').length, 1);

  // PX26-STD contains exactly 2 cards and only totalCardsInSet changed (1 -> 2)
  const pxCards = cur.data.cards.filter((c) => c.setCode === 'PX26-STD');
  assert.deepEqual(
    pxCards.map((c) => c.id),
    ['px26-std-rpx26-01', 'px26-std-rpx26-02']
  );
  for (const oldSet of old.data.sets) {
    const curSet = cur.data.sets.find((s) => s.setCode === oldSet.setCode);
    assert.ok(curSet, `Missing ProductSet ${oldSet.setCode}`);
    if (oldSet.setCode === 'PX26-STD') {
      assert.equal(oldSet.totalCardsInSet, 1);
      assert.equal(curSet.totalCardsInSet, 2);
      assert.deepEqual({ ...curSet, totalCardsInSet: 1 }, oldSet);
    } else if (oldSet.setCode === 'BSC37') {
      assert.equal(curSet.totalCardsInSet, 24);
      assert.deepEqual({ ...curSet, totalCardsInSet: oldSet.totalCardsInSet }, oldSet);
    } else {
      assert.equal(JSON.stringify(curSet), JSON.stringify(oldSet), `Set mutated: ${oldSet.setCode}`);
    }
  }

  // Verify RPX26-02 fields & provenance
  assert.equal(card.name, 'The SilverWhalePrincess Arlusia-Fanfare');
  assert.equal(card.jpName, '銀鯨姫アルルシア・ファンファール');
  assert.equal(card.type, 'Spirit');
  assert.equal(card.color, 'Green');
  assert.deepEqual(card.colors, ['Green']);
  assert.equal(card.cost, 5);
  assert.deepEqual(card.reduction, { Green: 2 });
  assert.deepEqual(card.symbols, { Green: 1 });
  assert.equal(card.rarity, 'P');
  assert.deepEqual(card.families, ['Abyssen', 'Vortexite']);
  assert.equal(card.blockIcon, 'Block A');
  assert.deepEqual(card.formats, ['Standard', 'Eternal']);
  assert.equal(card.restriction, 'Unlimited');
  assert.equal(card.illustrator, 'Nakashima Tai');
  assert.equal(card.effectLanguage, 'en');
  assert.equal(card.effectSource, 'community-wiki');
  assert.deepEqual(card.levels, [
    { level: 1, cores: 1, bp: 4000 },
    { level: 2, cores: 4, bp: 7000 },
  ]);
  assert.deepEqual(card.jpEffects, [
    {
      timing: 'Lv1-2『召喚時』',
      text: 'ボイドからコア1個を自分のトラッシュに置く。その後、自分の「ソーディッシュ」がいるなら、コスト5以下の相手のスピリット1体を指定できる。それを疲労させる。',
    },
    {
      timing: 'Lv2《真界放》『お互いのアタックステップ』【起動：フラッシュ】〔ターン1回〕',
      text: '自分の手札の系統：「深淵」を持つスピリットカード1枚を、相手に見せる。それをデッキの下に戻す▶自分のトークンの「ソーディッシュ」1体を、リザーブからコアを置いて出せる。',
    },
  ]);
  assert.equal(card.effects.length, 2);
  assert.ok(card.effects[0].text.includes('Exhaust it.'));
  assert.ok(!card.effects[0].text.includes('Exaust'));
  assert.equal(card.artworkImage, '/api/wiki/image?file=RPX26-02.png');
  assert.equal(
    card.galleryImages?.[0]?.url,
    '/api/wiki/image?file=RPX26-02.png&fallback=RPX26-02&title=The%20SilverWhalePrincess%20Arlusia-Fanfare'
  );
  assert.deepEqual(card.unavailableFields, ['officialEnglishName', 'officialEnglishEffect']);
  assert.deepEqual(card.rulings, []);
  assert.equal('ocThreshold' in card, false);

  // Protected file unchanged
  const storeSha = sha256(fs.readFileSync(path.join(ROOT, 'src', 'utils', 'offlineCardStore.ts')));
  assert.equal(storeSha, '2bc5132b48bc4c08a99b523597ac2e658540b103a26020f38a0e6cd341bf4a82');
});
