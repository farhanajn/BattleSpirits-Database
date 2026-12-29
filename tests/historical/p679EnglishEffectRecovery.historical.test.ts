import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { BattleSpiritsCard, ProductSet } from '../../src/types/card.ts';
import { hasJapaneseOnlyEffects } from '../../src/utils/cardCompletion.ts';
import { resolveHistoricalArchives } from '../helpers/historicalArchive.ts';

interface CatalogPayload {
  cards: BattleSpiritsCard[];
  sets: ProductSet[];
}

const CURRENT_GZ = path.resolve(process.cwd(), 'public', 'cards.json.gz');

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function loadCatalogFromGz(gzPath: string): { raw: Buffer; data: CatalogPayload } {
  const gz = fs.readFileSync(gzPath);
  const raw = zlib.gunzipSync(gz);
  const data = JSON.parse(raw.toString('utf8')) as CatalogPayload;
  return { raw, data };
}

test('P6.7.9 catalog diff vs P6.7 backup modifies exactly 106 records and preserves all invariants', () => {
  const archives = resolveHistoricalArchives(['p679-backup-gz', 'p67156-manifest-master']);
  const BACKUP_GZ = archives['p679-backup-gz'].resolvedPath;
  const manifestPath = archives['p67156-manifest-master'].resolvedPath;

  const currentLoaded = loadCatalogFromGz(CURRENT_GZ);
  const currentCatalog = currentLoaded.data;
  const currentById = new Map(currentCatalog.cards.map((c) => [c.id, c]));

  const backupCatalog = loadCatalogFromGz(BACKUP_GZ).data;
  const backupById = new Map(backupCatalog.cards.map((c) => [c.id, c]));

  assert.equal(currentCatalog.cards.length, 15_630);
  assert.equal(currentById.size, 15_630);
  assert.equal(currentCatalog.sets.length, 329);
  assert.equal(backupCatalog.cards.length, 15_466);
  assert.equal(currentLoaded.raw.length, 35_923_027);
  assert.equal(
    sha256(currentLoaded.raw),
    'bbfe0eed4e72a09248cf2d27171ad51b4c106b8ba03fce276d14e677e3b2758c'
  );

  const p67156Manifest = new Map(
    (
      JSON.parse(
        fs.readFileSync(manifestPath, 'utf8')
      ) as Array<{ id: string; from: BattleSpiritsCard['rarity']; to: BattleSpiritsCard['rarity'] }>
    ).map((m) => [m.id, m])
  );

  const P671756_BSC37_ASSOC_IDS = new Set([
    'bsc51-bsc37-rv002-rv',
    'bsc51-bsc37-rv007-rv',
    'bsc51-bsc37-rv010-rv',
    'bsc51-bsc37-rv012-rv',
    'bsc51-bsc37-xx01',
  ]);
  const modified: BattleSpiritsCard[] = [];
  let untouched = 0;

  for (const rawCard of currentCatalog.cards) {
    const prev = backupById.get(rawCard.id);
    if (!prev) {
      assert.ok(
        rawCard.setCode === '26RCB02' ||
          rawCard.setCode === '26RSD12' ||
          /^PC(?:0[1-9]|1[0-2])$/.test(rawCard.setCode) ||
          rawCard.id === 'px26-std-rpx26-02' ||
          (rawCard.setCode === 'BSC37' &&
            /^bsc37-bsc37-(?:010|rv0(?:0[134689]|11)-rv|rvx0[1-3]-rv|x0[1-3])$/.test(rawCard.id)),
        `Unexpected added card ID outside P6.7.14.2 / P6.7.15.2-R1 / P6.7.17.3 / P6.7.17.5 scope: ${rawCard.id}`
      );
      continue;
    }
    const card = (() => {
      if (!P671756_BSC37_ASSOC_IDS.has(rawCard.id)) return rawCard;
      assert.equal(rawCard.originalSetCode, 'BSC37', `${rawCard.id} originalSetCode mismatch`);
      assert.deepEqual(rawCard.associatedSetCodes, ['BSC37'], `${rawCard.id} associatedSetCodes mismatch`);
      const copy = { ...rawCard };
      delete copy.originalSetCode;
      delete copy.associatedSetCodes;
      return copy;
    })();
    // Official identity, artwork, Japanese originals, and rulings must never change
    assert.equal(card.cardNumber, prev.cardNumber, `${card.id} cardNumber changed`);
    assert.equal(card.setCode, prev.setCode, `${card.id} setCode changed`);
    assert.equal(card.artworkImage, prev.artworkImage, `${card.id} artworkImage changed`);
    assert.deepEqual(card.jpEffects, prev.jpEffects, `${card.id} jpEffects changed`);
    assert.equal(card.jpName, prev.jpName, `${card.id} jpName changed`);
    assert.deepEqual(card.rulings, prev.rulings, `${card.id} rulings changed`);
    assert.equal(card.secondaryColor, prev.secondaryColor, `${card.id} secondaryColor changed`);

    const rarChange = p67156Manifest.get(card.id);
    const comparable = rarChange
      ? (() => {
          assert.equal(card.rarity, rarChange.to, `${card.id} unexpected rarity after P6.7.15.6`);
          assert.equal(prev.rarity, rarChange.from, `${card.id} unexpected baseline rarity`);
          return { ...card, rarity: rarChange.from };
        })()
      : card;

    if (JSON.stringify(comparable) === JSON.stringify(prev)) {
      untouched += 1;
    } else {
      modified.push(comparable);
    }
  }

  for (const prev of backupCatalog.cards) {
    assert.ok(currentById.has(prev.id), `Unexpected removed card ID: ${prev.id}`);
  }

  assert.equal(modified.length, 106, `Expected exactly 106 modified cards, got ${modified.length}`);
  assert.equal(untouched, 15_360, `Expected exactly 15,360 untouched cards, got ${untouched}`);

  const perSet = new Map<string, number>();
  for (const card of modified) {
    assert.equal(card.isWikiLoaded, true, `${card.id} must be marked isWikiLoaded: true`);
    assert.equal(card.effectLanguage, 'en', `${card.id} must tag effectLanguage: 'en'`);
    assert.equal(card.effectSource, 'community-wiki', `${card.id} must tag effectSource: 'community-wiki'`);
    assert.ok(Array.isArray(card.effects) && card.effects.length > 0, `${card.id} must have English effects`);
    assert.equal(hasJapaneseOnlyEffects(card.effects), false, `${card.id} must not remain JP-only`);
    for (const eff of card.effects) {
      assert.equal(
        /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FAF]/.test(`${eff.timing} ${eff.text}`),
        false,
        `${card.id} recovered effect must not contain Japanese script`
      );
    }
    assert.ok(
      card.unavailableFields?.includes('officialEnglishEffect'),
      `${card.id} must keep officialEnglishEffect in unavailableFields`
    );
    perSet.set(card.setCode, (perSet.get(card.setCode) || 0) + 1);
  }

  assert.deepEqual(Object.fromEntries([...perSet.entries()].sort()), {
    '26RSD11': 16,
    BSC37: 1,
    PB41: 20,
    PB42: 19,
    PB44: 22,
    PB46: 20,
    PB48: 8,
  });

  // Zero remaining unhydrated JP-only effect cards in the catalog
  const remainingUnhydratedJp = currentCatalog.cards.filter(
    (c) => !c.isWikiLoaded && hasJapaneseOnlyEffects(c.effects)
  );
  assert.equal(remainingUnhydratedJp.length, 0);

  // Explicit protected card fields
  const pb44RvX01 = currentCatalog.cards.find((c) => c.cardNumber === 'PB44-RV X01');
  assert.ok(pb44RvX01, 'PB44-RV X01 printed number must remain intact');
  const pb42012 = currentCatalog.cards.find((c) => c.setCode === 'PB42' && c.cardNumber === 'PB42-012');
  assert.ok(pb42012, 'PB42-012 must exist');
  assert.equal(pb42012.secondaryColor, undefined, 'PB42-012 secondaryColor must remain untouched (undefined)');
});
