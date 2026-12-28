import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card.ts';
import {
  INITIAL_FILTER_STATE,
  filterConsolidatedCatalogCards,
} from '../src/utils/cardFilterNormalization.ts';
import { consolidateCatalogCards } from '../src/utils/reprintConsolidation.ts';
import { synchronizeAndIndexSets } from '../src/utils/setMetadataSync.ts';

interface CatalogPayload {
  cards: BattleSpiritsCard[];
  sets: ProductSet[];
}

const BACKUP_GZ = path.resolve(
  process.cwd(),
  '.staging',
  'backups-e6-p6711',
  '20261226T112746Z',
  'public__cards.json.gz'
);
const CURRENT_GZ = path.resolve(process.cwd(), 'public', 'cards.json.gz');

const APPROVED_NAMES: Record<string, string> = {
  // PB44 (22)
  'pb44-pb44-001': '［Starlight Academy Uniform - Summer Uniform］Hoshimiya Ichigo',
  'pb44-pb44-002': '［Pink Stage Coord］Hoshimiya Ichigo',
  'pb44-pb44-003': '［Mermaid Pisces Coord］Hoshimiya Ichigo ［2］',
  'pb44-pb44-004': '［Starlight Academy Uniform - Summer Uniform］Kiriya Aoi',
  'pb44-pb44-005': '［Milky Way Cosmic Coord］Kiriya Aoi ［2］',
  'pb44-pb44-006': '［Starlight Academy Uniform - Summer Uniform］Shibuki Ran',
  'pb44-pb44-007': '［Rose Bonbon Coord］Shibuki Ran ［2］',
  'pb44-pb44-008': '［Goth Magic Coord］Toudou Yurika ［2］',
  'pb44-pb44-009': '［Tropical Basket Coord］Arisugawa Otome ［2］',
  'pb44-pb44-010': '［Pierrot Carnival Coord］Ichinose Kaede ［2］',
  'pb44-pb44-011': '［Blooming Coord］Kitaouji Sakura ［2］',
  'pb44-pb44-cx01': '［Aikatsu! is Starting］Hoshimiya Ichigo',
  'pb44-pb44-rvx01-rv': '［Royal Moon Coord］Kanzaki Mizuki',
  'pb44-pb44-rv001-rv': '［Crystal Aquarius Coord］Kiriya Aoi',
  'pb44-pb44-rv002-rv': '［King Leo Coord］Shibuki Ran',
  'pb44-pb44-rv003-rv': 'Starlight Academy',
  'pb44-pb44-rv004-rv': 'Mitsuishi Orihime',
  'pb44-pb44-rv005-rv': 'Idol Activity!',
  'pb44-pb44-rv006-rv': 'Calendar Girl',
  'pb44-pb44-rv007-rv': 'Masquerade',
  'pb44-pb44-x01': '［Star Festival Coord］Hoshimiya Ichigo',
  'pb44-pb44-x02': '［Lilac Fairy Coord］Hoshimiya Ichigo ［2］',
  // PB41 (19) — pb41-pb41-006 excluded
  'pb41-pb41-001': 'Special Aircraft No. 2 Windom ［2］',
  'pb41-pb41-002': 'Ultraman Zett Alpha Edge ［5］',
  'pb41-pb41-003': 'Ultraman Zett Beta Smash ［2］',
  'pb41-pb41-004': 'Special Aircraft No. 3 King Joe STORAGE Custom ［2］',
  'pb41-pb41-005': 'Ultraman Zett Gamma Future［2］',
  'pb41-pb41-007': 'Ultraman Zett Delta Rise Claw［4］',
  'pb41-pb41-008': 'Zestium Death Burst',
  'pb41-pb41-009': 'New Generation Ultraman Arc',
  'pb41-pb41-010': 'The DarkGreatEmperor Kaiser-Darkness',
  'pb41-pb41-011': 'The EvilAlien Zarab Seijin［First Generation Ultra Kaiju］',
  'pb41-pb41-cx01': "Ultra's Bond, Ultraman Zett",
  'pb41-pb41-rv001-rv': 'Ultraman Geed Galaxy Rising',
  'pb41-pb41-rv002-rv': 'The PhantomWorldSword Beliarok',
  'pb41-pb41-rv003-rv': 'The Special Tactical Operations Regimental Airborne and Ground Equipment STORAGE Headquarters',
  'pb41-pb41-rv004-rv': 'Ultraman Orb Dark Noir Black Schwarz',
  'pb41-pb41-rv005-rv': 'Spacium Ray',
  'pb41-pb41-x01': 'Special Aircraft No. 1 Sevenger ［2］',
  'pb41-pb41-x02': 'Ultraman Zett Deathcium Rise Claw',
  'pb41-pb41-x03': 'The VeteranWarrior Ultraman Zero',
  // PB46 (20)
  'pb46-pb46-001': 'Kamen Rider Den-O Sword Form ［4］',
  'pb46-pb46-002': 'Kamen Rider Den-O Ax Form ［2］',
  'pb46-pb46-003': 'Kamen Rider Den-O Gun Form ［2］',
  'pb46-pb46-004': 'Kamen Rider Den-O Rod Form ［2］',
  'pb46-pb46-005': 'The Time Train, DenLiner',
  'pb46-pb46-006': 'Den-O Belt',
  'pb46-pb46-007': 'Kamen Rider Kuuga Ultimate Form (Dark Eyes Ver.)',
  'pb46-pb46-008': 'Kamen Rider Ark One［2］',
  'pb46-pb46-cx01': 'Here I Am! Kamen Rider Den-O',
  'pb46-pb46-rv001-rv': 'Ryutaros',
  'pb46-pb46-rv002-rv': 'Urataros',
  'pb46-pb46-rv003-rv': 'Kintaros',
  'pb46-pb46-rv004-rv': 'Momotaros',
  'pb46-pb46-rv005-rv': 'Henshin!! Kamen Rider Den-O',
  'pb46-pb46-rv006-rv': 'Horse Orphnoch Dash Form',
  'pb46-pb46-rv007-rv': 'Henshin!! Kamen Rider Kabuto',
  'pb46-pb46-rv008-rv': 'Henshin!! Kamen Rider W',
  'pb46-pb46-rvxx01-rv': 'Here I Am! Momotaros',
  'pb46-pb46-x01': 'Kamen Rider Den-O Climax Form［2］',
  'pb46-pb46-x02': 'Kamen Rider Den-O Liner Form［3］',
  // PB42 (19)
  'pb42-pb42-001': 'Kamen Rider Vram Pudding Custom',
  'pb42-pb42-002': 'Kamen Rider Gavv ZakuzakuChips Form',
  'pb42-pb42-003': 'Kamen Rider Gavv Caking Form',
  'pb42-pb42-004': 'Kamen Rider Vram A La Mode Mode',
  'pb42-pb42-005': 'Kamen Rider Gavv BlizzardSorbet Form',
  'pb42-pb42-006': 'Kamen Rider Valen Chocodon Form',
  'pb42-pb42-007': 'Kamen Rider Valen Frappe Custom',
  'pb42-pb42-008': 'Vrocanbuggy',
  'pb42-pb42-009': 'Henshin!! Kamen Rider Gavv',
  'pb42-pb42-010': 'Gavv',
  'pb42-pb42-011': 'Kamen Rider Zi-O Oma Form［2］',
  'pb42-pb42-012': 'Kamen Rider Decade Complete Form 21',
  'pb42-pb42-013': 'Henshin!! Kamen Rider Geats',
  'pb42-pb42-014': 'Henshin!! Kamen Rider Revi & Kamen Rider Vice',
  'pb42-pb42-015': 'Henshin!! Kamen Rider Gotchard',
  'pb42-pb42-cx01': 'Kamen Rider Gavv PoppinGummy Form ［2］',
  'pb42-pb42-x01': 'Kamen Rider Gavv AmazingGummy Form',
  'pb42-pb42-x02': 'Kamen Rider Gavv Over Mode',
  'pb42-pb42-x03': 'Kamen Rider Gavv Master Mode',
  // PB48 (8)
  'pb48-pb48-cp01-rv': '［Sengoku Goddess］Diana Fleur',
  'pb48-pb48-cp02-rv': '［Christmas Party］Diana Fleur',
  'pb48-pb48-cp03': '［Together Forever］Diana Fleur',
  'pb48-pb48-cp04': '［Supernova］Diana Fleur',
  'pb48-pb48-cx01': '［Together Forever］Noa Fleur',
  'pb48-pb48-rv001-rv': '［Nova Princess］Noa Fleur',
  'pb48-pb48-rv002-rv': '［Supernova Idol］Noa Fleur',
  'pb48-pb48-x01': '［Supernova］Noa Fleur',
  // BSC37 (1)
  'bsc37-bsc37-rv005-rv': 'Diana Fleur',
};

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function loadGz(gzPath: string): { raw: Buffer; data: CatalogPayload } {
  const raw = zlib.gunzipSync(fs.readFileSync(gzPath));
  return { raw, data: JSON.parse(raw.toString('utf8')) as CatalogPayload };
}

const currentLoaded = loadGz(CURRENT_GZ);
const currentCatalog = currentLoaded.data;
const backupCatalog = loadGz(BACKUP_GZ).data;
const currentById = new Map(currentCatalog.cards.map((c) => [c.id, c]));
const backupById = new Map(backupCatalog.cards.map((c) => [c.id, c]));

const indexedSets = synchronizeAndIndexSets([currentCatalog.sets], currentCatalog.cards);
const consolidated = consolidateCatalogCards(currentCatalog.cards, indexedSets.sets);
const backupIndexed = synchronizeAndIndexSets([backupCatalog.sets], backupCatalog.cards);
const backupConsolidated = consolidateCatalogCards(backupCatalog.cards, backupIndexed.sets);
const knownSetCodes = new Set<string>(['TOKENS', 'REVIVAL', ...indexedSets.byCode.keys()]);

function search(query: string, extra: Partial<typeof INITIAL_FILTER_STATE> = {}) {
  return filterConsolidatedCatalogCards(
    consolidated,
    {
      ...INITIAL_FILTER_STATE,
      search: query,
      sortBy: 'relevance',
      ...extra,
    },
    {
      knownSetCodes,
      indexedSetDirectory: indexedSets,
      setLookupByCode: indexedSets.byCode,
      preserveRequestedSort: true,
    }
  );
}

test('P6.7.11 updates exactly 89 approved card names and 1 flavor text with zero unintended changes', () => {
  assert.equal(Object.keys(APPROVED_NAMES).length, 89);
  assert.equal(currentCatalog.cards.length, 15_630);
  assert.equal(currentById.size, 15_630);
  assert.equal(currentCatalog.sets.length, 329);
  assert.equal(currentLoaded.raw.length, 35_923_027);
  assert.equal(
    sha256(currentLoaded.raw),
    'bbfe0eed4e72a09248cf2d27171ad51b4c106b8ba03fce276d14e677e3b2758c'
  );

  const p67156Manifest = new Map(
    (
      JSON.parse(
        fs.readFileSync(path.resolve('.staging/p67156/manifest-master.json'), 'utf8')
      ) as Array<{ id: string; from: string; to: string }>
    ).map((m) => [m.id, m])
  );

  const P671756_BSC37_ASSOC_IDS = new Set([
    'bsc51-bsc37-rv002-rv',
    'bsc51-bsc37-rv007-rv',
    'bsc51-bsc37-rv010-rv',
    'bsc51-bsc37-rv012-rv',
    'bsc51-bsc37-xx01',
  ]);

  let nameChanged = 0;
  let flavorChanged = 0;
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
        `Unexpected added ID outside P6.7.14.2 / P6.7.15.2-R1 / P6.7.17.3 / P6.7.17.5 scope: ${rawCard.id}`
      );
      continue;
    }

    const normalizedRawCard = (() => {
      if (!P671756_BSC37_ASSOC_IDS.has(rawCard.id)) return rawCard;
      assert.equal(rawCard.originalSetCode, 'BSC37', `${rawCard.id} originalSetCode mismatch`);
      assert.deepEqual(rawCard.associatedSetCodes, ['BSC37'], `${rawCard.id} associatedSetCodes mismatch`);
      const copy = { ...rawCard };
      delete copy.originalSetCode;
      delete copy.associatedSetCodes;
      return copy;
    })();

    const rarChange = p67156Manifest.get(normalizedRawCard.id);
    const card = rarChange
      ? (() => {
          assert.equal(normalizedRawCard.rarity, rarChange.to, `${normalizedRawCard.id} unexpected rarity after P6.7.15.6`);
          assert.equal(prev.rarity, rarChange.from, `${normalizedRawCard.id} unexpected baseline rarity`);
          return { ...normalizedRawCard, rarity: rarChange.from };
        })()
      : normalizedRawCard;

    if (JSON.stringify(card) === JSON.stringify(prev)) {
      untouched += 1;
      continue;
    }

    if (Object.prototype.hasOwnProperty.call(APPROVED_NAMES, card.id)) {
      assert.equal(card.name, APPROVED_NAMES[card.id], `${card.id} name mismatch`);
      assert.equal(card.jpName, prev.jpName, `${card.id} jpName must remain byte-identical`);
      assert.equal(card.wikiTitle, prev.wikiTitle, `${card.id} wikiTitle must remain byte-identical`);
      assert.equal(card.flavorText, prev.flavorText, `${card.id} flavorText must not change`);
      assert.equal(card.artworkImage, prev.artworkImage, `${card.id} artworkImage must not change`);
      const restored = { ...card, name: prev.name };
      assert.deepEqual(restored, prev, `${card.id} had unexpected non-name field changes`);
      nameChanged += 1;
    } else if (card.id === '26rsd11-26rbs01-107') {
      assert.equal(card.flavorText, 'Eh?!');
      assert.equal(card.jpFlavorText, '「えっ!?」');
      assert.equal(prev.flavorText, '「えっ!?」');
      const restored = { ...card, flavorText: prev.flavorText };
      delete restored.jpFlavorText;
      assert.deepEqual(restored, prev, '26rsd11-26rbs01-107 had unexpected field changes');
      flavorChanged += 1;
    } else {
      assert.fail(`Unexpected modified card: ${card.id}`);
    }
  }

  for (const prev of backupCatalog.cards) {
    assert.ok(currentById.has(prev.id), `Unexpected removed ID: ${prev.id}`);
  }

  assert.equal(nameChanged, 89);
  assert.equal(flavorChanged, 1);
  assert.equal(untouched, 15_376);

  // Excluded PB41-006 name and non-rarity fields remain completely untouched; P6.7.15.6 updated rarity P -> PB
  const pb41006 = currentById.get('pb41-pb41-006')!;
  const prevPb41006 = backupById.get('pb41-pb41-006')!;
  assert.equal(pb41006.rarity, 'PB');
  assert.equal(prevPb41006.rarity, 'P');
  assert.deepEqual({ ...pb41006, rarity: prevPb41006.rarity }, prevPb41006);
  assert.equal(pb41006.name, '特空機4号ウルトロイドゼロ');
});

test('P6.7.11 preserves P6.7.9 106 recovered English-effect cards and P6.3.9 cache recovery', () => {
  const recovered = currentCatalog.cards.filter(
    (c) => c.effectLanguage === 'en' && c.effectSource === 'community-wiki'
  );
  const baselineRecovered = recovered.filter((c) => backupById.has(c.id));
  assert.equal(baselineRecovered.length, 106);
  assert.equal(recovered.length, 270);

  const storeSrc = fs.readFileSync(path.resolve('src/utils/offlineCardStore.ts'), 'utf8');
  assert.ok(storeSrc.includes('isStaleSoulMagicHydration'));
  assert.equal(
    sha256(fs.readFileSync(path.resolve('src/utils/offlineCardStore.ts'))),
    '2bc5132b48bc4c08a99b523597ac2e658540b103a26020f38a0e6cd341bf4a82'
  );
});

test('P6.7.11 updated English names and preserved Japanese names are searchable and sort cleanly', () => {
  assert.ok(search('Kamen Rider Vram Pudding Custom').cards.some((c) => c.id === 'pb42-pb42-001'));
  assert.ok(search('Diana Fleur').cards.some((c) => c.id === 'bsc37-bsc37-rv005-rv'));
  assert.ok(search('Starlight Academy').cards.some((c) => c.id === 'pb44-pb44-rv003-rv'));

  // Japanese original search via jpName remains intact
  assert.ok(search('仮面ライダーヴラム').cards.some((c) => c.id === 'pb42-pb42-001'));
  assert.ok(search('ディアナ・フルール').cards.some((c) => c.id === 'pb48-pb48-cp01-rv'));

  // Alphabetical sorting works cleanly on PB42 English names
  const pb42Alpha = search('pb42', { sortBy: 'name' }).cards;
  assert.equal(pb42Alpha.length, 19);
  for (let i = 1; i < pb42Alpha.length; i++) {
    assert.ok(
      pb42Alpha[i - 1].name.localeCompare(pb42Alpha[i].name) <= 0,
      `Expected alphabetical order at index ${i}: ${pb42Alpha[i - 1].name} vs ${pb42Alpha[i].name}`
    );
  }
});

test('P6.7.11 reprint consolidation preserves group count and separates unrelated cards', () => {
  assert.equal(
    consolidated.consolidatedCards.length,
    backupConsolidated.consolidatedCards.length + 69 + 80 + 1 + 14,
    'Consolidated card count must increase by exactly 69 Aikatsu! + 80 PC + 1 RPX26-02 + 14 BSC37 newly imported native cards'
  );
  assert.equal(
    consolidated.stats.confirmedGroupCount,
    backupConsolidated.stats.confirmedGroupCount,
    'Confirmed reprint group count must remain stable'
  );
});

test('P6.7.11 CardDetailSheet displays English primary name, jpName, English flavorText, and secondary jpFlavorText', () => {
  const sheetSrc = fs.readFileSync(path.resolve('src/components/CardDetailSheet.tsx'), 'utf8');
  assert.ok(sheetSrc.includes('{card.jpName}'));
  assert.ok(sheetSrc.includes('{card.flavorText}'));
  assert.ok(sheetSrc.includes('card.jpFlavorText && card.jpFlavorText !== card.flavorText'));
  assert.ok(sheetSrc.includes('JP: {card.jpFlavorText}'));
});
