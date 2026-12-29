import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import type { BattleSpiritsCard, CardRarity, ProductSet } from '../../src/types/card.ts';
import { resolveHistoricalArchives } from '../helpers/historicalArchive.ts';

const ROOT = process.cwd();
const CATALOG_GZ = path.join(ROOT, 'public', 'cards.json.gz');
const CATALOG_META = path.join(ROOT, 'public', 'cards.json.gz.meta.json');

interface ManifestEntry {
  id: string;
  cardNumber: string;
  setCode: string;
  from: CardRarity;
  to: CardRarity;
  source: string;
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function loadGz(p: string) {
  const gz = fs.readFileSync(p);
  const raw = zlib.gunzipSync(gz);
  return {
    gz,
    raw,
    data: JSON.parse(raw.toString('utf8')) as { cards: BattleSpiritsCard[]; sets: ProductSet[] },
  };
}

test('P6.7.15.6 catalog diff modifies exactly 649 verified rarity fields and preserves all protected data', () => {
  const archives = resolveHistoricalArchives([
    'p67156-backup-gz',
    'p67156-manifest-master',
    'p67156-deferred-rebirth-conflicts',
    'p67156-preserved-pb',
  ]);
  const BACKUP_GZ = archives['p67156-backup-gz'].resolvedPath;
  const MASTER_MANIFEST = archives['p67156-manifest-master'].resolvedPath;
  const DEFERRED_CONFLICTS = archives['p67156-deferred-rebirth-conflicts'].resolvedPath;
  const PRESERVED_PB = archives['p67156-preserved-pb'].resolvedPath;

  const cur = loadGz(CATALOG_GZ);
  const old = loadGz(BACKUP_GZ);
  const meta = JSON.parse(fs.readFileSync(CATALOG_META, 'utf8'));

  assert.equal(cur.gz.length, 4_598_264);
  assert.equal(
    sha256(cur.gz),
    '6857d8f4f366892210a5709044a0662bc2fd710ef15d8749a415da3288b88b7f'
  );
  assert.equal(cur.raw.length, 35_923_027);
  assert.equal(
    sha256(cur.raw),
    'bbfe0eed4e72a09248cf2d27171ad51b4c106b8ba03fce276d14e677e3b2758c'
  );
  assert.equal(meta.gzipSha256, sha256(cur.gz));
  assert.equal(meta.decompressedSha256, sha256(cur.raw));
  assert.equal(meta.compressedBytes, cur.gz.length);
  assert.equal(meta.decompressedBytes, cur.raw.length);
  assert.equal(meta.cardCount, 15_630);
  assert.equal(meta.uniqueIdCount, 15_630);
  assert.equal(meta.setCount, 329);

  assert.equal(cur.data.cards.length, 15_630);
  assert.equal(new Set(cur.data.cards.map((c) => c.id)).size, 15_630);
  assert.equal(cur.data.sets.length, 329);
  assert.equal(new Set(cur.data.sets.map((s) => s.setCode)).size, 329);
  for (const oldSet of old.data.sets) {
    const curSet = cur.data.sets.find((s) => s.setCode === oldSet.setCode);
    assert.ok(curSet, `Missing ProductSet ${oldSet.setCode}`);
    if (oldSet.setCode === 'PX26-STD') {
      assert.equal(curSet.totalCardsInSet, 2);
      assert.deepEqual({ ...curSet, totalCardsInSet: oldSet.totalCardsInSet }, oldSet);
    } else if (oldSet.setCode === 'BSC37') {
      assert.equal(curSet.totalCardsInSet, 24);
      assert.deepEqual({ ...curSet, totalCardsInSet: oldSet.totalCardsInSet }, oldSet);
    } else {
      assert.deepEqual(curSet, oldSet, `ProductSet mutated: ${oldSet.setCode}`);
    }
  }

  const manifest = JSON.parse(fs.readFileSync(MASTER_MANIFEST, 'utf8')) as ManifestEntry[];
  assert.equal(manifest.length, 649);
  const byManifest = new Map(manifest.map((m) => [m.id, m]));
  assert.equal(byManifest.size, 649, 'Duplicate manifest IDs');

  const oldById = new Map(old.data.cards.map((c) => [c.id, c]));
  const curById = new Map(cur.data.cards.map((c) => [c.id, c]));

  const P671756_BSC37_ASSOC_IDS = new Set([
    'bsc51-bsc37-rv002-rv',
    'bsc51-bsc37-rv007-rv',
    'bsc51-bsc37-rv010-rv',
    'bsc51-bsc37-rv012-rv',
    'bsc51-bsc37-xx01',
  ]);
  const stripP671756Assoc = (card: BattleSpiritsCard): BattleSpiritsCard => {
    if (!P671756_BSC37_ASSOC_IDS.has(card.id)) return card;
    assert.equal(card.originalSetCode, 'BSC37', `${card.id} originalSetCode mismatch`);
    assert.deepEqual(card.associatedSetCodes, ['BSC37'], `${card.id} associatedSetCodes mismatch`);
    const copy = { ...card };
    delete copy.originalSetCode;
    delete copy.associatedSetCodes;
    return copy;
  };

  let changedCount = 0;
  for (const [id, prev] of oldById.entries()) {
    const rawNext = curById.get(id);
    assert.ok(rawNext, `Missing card ${id}`);
    const next = stripP671756Assoc(rawNext);
    const m = byManifest.get(id);
    if (m) {
      assert.equal(prev.rarity, m.from, `${id} baseline rarity mismatch`);
      assert.equal(next.rarity, m.to, `${id} updated rarity mismatch`);
      assert.deepEqual(
        { ...next, rarity: prev.rarity },
        prev,
        `${id} had unexpected non-rarity field change`
      );
      changedCount++;
    } else {
      assert.equal(JSON.stringify(next), JSON.stringify(prev), `Unmanifested card mutated: ${id}`);
    }
  }
  assert.equal(changedCount, 649);

  // Verify exact rarity distribution
  const dist: Record<string, number> = {};
  for (const c of cur.data.cards) dist[c.rarity] = (dist[c.rarity] || 0) + 1;
  assert.deepEqual(dist, {
    C: 7643,
    U: 878,
    R: 2738,
    M: 1443,
    X: 1488,
    XX: 133,
    CX: 136,
    XV: 48,
    NX: 12,
    AX: 18,
    TX: 126,
    TR: 400,
    PB: 69,
    CP: 47,
    P: 451,
  });

  // Verify all 7 pinpoint corrections
  assert.equal(curById.get('bs71-bs70-086-9880fb')?.rarity, 'R');
  assert.equal(curById.get('bs01-bs01-x01')?.rarity, 'X');
  assert.equal(curById.get('bs01-bs01-x02')?.rarity, 'X');
  assert.equal(curById.get('bs01-bs01-x03')?.rarity, 'X');
  assert.equal(curById.get('bs01-bs01-x04')?.rarity, 'X');
  assert.equal(curById.get('bs55-bs55-xx01')?.rarity, 'XX');
  assert.equal(curById.get('cb09-cb09-x05')?.rarity, 'X');

  // Verify all 80 PC01-PC12 cards remain completely untouched
  const pcCards = cur.data.cards.filter((c) => /^PC(?:0[1-9]|1[0-2])$/.test(c.setCode));
  assert.equal(pcCards.length, 80);
  const pcDist: Record<string, number> = {};
  for (const c of pcCards) {
    pcDist[c.rarity] = (pcDist[c.rarity] || 0) + 1;
    assert.ok(!byManifest.has(c.id), `PC card ${c.id} must not be modified`);
  }
  assert.deepEqual(pcDist, { P: 56, CX: 2, X: 22 });

  // Verify preserved PB cards (12 X, 6 CX, 1 XX, 1 unresolved PB44-RVX01 X)
  const preservedPb = JSON.parse(fs.readFileSync(PRESERVED_PB, 'utf8')) as Array<{
    id: string;
    storedRarity: string;
  }>;
  assert.equal(preservedPb.length, 20);
  for (const entry of preservedPb) {
    assert.equal(curById.get(entry.id)?.rarity, entry.storedRarity, `PB preserved card changed: ${entry.id}`);
  }
  assert.equal(curById.get('pb44-pb44-rvx01-rv')?.rarity, 'X');

  // Verify deferred Rebirth conflicts remain untouched
  const deferred = JSON.parse(fs.readFileSync(DEFERRED_CONFLICTS, 'utf8')) as Array<{
    id: string;
    storedRarity: string;
  }>;
  assert.equal(deferred.length, 111);
  for (const entry of deferred) {
    assert.equal(curById.get(entry.id)?.rarity, entry.storedRarity, `Deferred card changed: ${entry.id}`);
  }

  // Protected offlineCardStore.ts unchanged
  assert.equal(
    sha256(fs.readFileSync(path.join(ROOT, 'src', 'utils', 'offlineCardStore.ts'))),
    '2bc5132b48bc4c08a99b523597ac2e658540b103a26020f38a0e6cd341bf4a82'
  );
});
