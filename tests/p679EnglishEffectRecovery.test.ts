import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card.ts';
import {
  evaluateCardCompleteness,
  hasJapaneseOnlyEffects,
} from '../src/utils/cardCompletion.ts';
import {
  INITIAL_FILTER_STATE,
  filterConsolidatedCatalogCards,
} from '../src/utils/cardFilterNormalization.ts';
import { consolidateCatalogCards } from '../src/utils/reprintConsolidation.ts';
import { synchronizeAndIndexSets } from '../src/utils/setMetadataSync.ts';
import { computeCardCountsBySetCode } from '../src/utils/unifiedSearch.ts';
import { parseEffects, selectVariantFieldBySet } from '../server/wikiService.ts';

interface CatalogPayload {
  cards: BattleSpiritsCard[];
  sets: ProductSet[];
}

const BACKUP_DIR = path.resolve(process.cwd(), '.staging', 'backups-e6-p679', '20261226T103246Z');
const BACKUP_GZ = path.join(BACKUP_DIR, 'public__cards.json.gz');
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

const currentLoaded = loadCatalogFromGz(CURRENT_GZ);
const currentCatalog = currentLoaded.data;
const currentById = new Map(currentCatalog.cards.map((c) => [c.id, c]));

const indexedSetDirectory = synchronizeAndIndexSets([currentCatalog.sets], currentCatalog.cards);
const consolidated = consolidateCatalogCards(currentCatalog.cards, indexedSetDirectory.sets);
const knownSetCodes = new Set<string>(['TOKENS', 'REVIVAL', ...indexedSetDirectory.byCode.keys()]);
const rawCounts = computeCardCountsBySetCode(currentCatalog.cards);

function searchCards(query: string) {
  return filterConsolidatedCatalogCards(
    consolidated,
    {
      ...INITIAL_FILTER_STATE,
      search: query,
      sortBy: 'relevance',
    },
    {
      knownSetCodes,
      indexedSetDirectory,
      setLookupByCode: indexedSetDirectory.byCode,
      preserveRequestedSort: true,
    }
  );
}

test('P6.7.9 catalog diff vs P6.7 backup modifies exactly 106 records and preserves all invariants', () => {
  assert.ok(fs.existsSync(BACKUP_GZ), 'P6.7.9 backup gzip must exist');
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
        fs.readFileSync(path.resolve('.staging/p67156/manifest-master.json'), 'utf8')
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

test('P6.7.9 set and Revival counts remain exact', () => {
  assert.equal(rawCounts.get('PB42'), 19);
  assert.equal(rawCounts.get('PB48'), 8);
  assert.equal(rawCounts.get('BSC37'), 29);
  assert.equal(rawCounts.get('PB44'), 22);
  assert.equal(rawCounts.get('PB41'), 20);
  assert.equal(rawCounts.get('PB46'), 20);
  assert.equal(rawCounts.get('26RSD11'), 16);
  assert.equal(rawCounts.get('REVIVAL'), 877);

  const consolidatedRevival = filterConsolidatedCatalogCards(
    consolidated,
    {
      ...INITIAL_FILTER_STATE,
      setCode: 'REVIVAL',
    },
    {
      knownSetCodes,
      indexedSetDirectory,
      setLookupByCode: indexedSetDirectory.byCode,
      preserveRequestedSort: true,
    }
  );
  assert.equal(consolidatedRevival.cards.length, 777, `Expected 777 consolidated REVIVAL cards, got ${consolidatedRevival.cards.length}`);
});

test('Leaves Dagger & Stem Lance recovered effects, Soul Magic reminder, and set-aware variant selection', () => {
  const leaves = currentById.get('26rsd11-26rsd11-012');
  const stem = currentById.get('26rsd11-26rsd06-013');
  assert.ok(leaves, 'Leaves Dagger must exist');
  assert.ok(stem, 'Stem Lance must exist');

  for (const card of [leaves, stem]) {
    assert.equal(card.isWikiLoaded, true);
    assert.equal(card.effectLanguage, 'en');
    assert.equal(card.effectSource, 'community-wiki');
    assert.equal(card.effects.length, 2, `${card.id} must split Soul Magic and [Flash] into 2 entries`);
    assert.match(`${card.effects[0].timing} ${card.effects[0].text}`, /Soul Magic:\s*Blue/i);
    assert.match(card.effects[0].text, /soul core/i);
    assert.match(`${card.effects[1].timing} ${card.effects[1].text}`, /\[Flash\]/i);
    assert.ok(Array.isArray(card.jpEffects) && card.jpEffects.length > 0, `${card.id} jpEffects must be preserved`);
  }

  assert.deepEqual(leaves.families, ['Stormland']);
  assert.equal(leaves.illustrator, 'Mutou Tatsuki');
  assert.match(leaves.flavorText || '', /gust of wind and the leaves/i);

  assert.deepEqual(stem.families, ['Ferobeast']);
  assert.equal(stem.illustrator, 'hippo', 'Stem Lance 26RSD11 must pick artist4 (hippo), not BS75 artist1');
  assert.equal(stem.flavorText || '', '', 'Stem Lance 26RSD11 must not leak 26RSD06 enflavor2');
});

test('parseEffects splits standalone [Flash]/[Main] after a single <br> and selectVariantFieldBySet prevents cross-set leakage', () => {
  const parsedFlash = parseEffects(
    '{{Soul Magic|b}}<br>{{tk|Flash}}<br>Return an opposing Cost 4 or below Spirit to the bottom of the deck.'
  );
  assert.equal(parsedFlash.length, 2);
  assert.match(`${parsedFlash[0].timing} ${parsedFlash[0].text}`, /Soul Magic:\s*Blue/i);
  assert.equal(parsedFlash[1].timing, '[Flash]');
  assert.match(parsedFlash[1].text, /Cost 4 or below/i);

  const parsedMain = parseEffects('Effect line one<br>[Main]<br>Draw 2 cards.');
  assert.equal(parsedMain.length, 2);
  assert.equal(parsedMain[1].timing, '[Main]');
  assert.match(parsedMain[1].text, /Draw 2 cards/i);

  const fields = {
    set1: 'BS75',
    artist1: 'BS75 Artist',
    set2: '26RSD06',
    artist2: 'Old Artist',
    enflavor2: 'Flavor text belonging only to 26RSD06',
    set4: '26RSD11',
    artist4: 'hippo',
  };
  assert.deepEqual(selectVariantFieldBySet(fields, '26RSD11', 'artist'), {
    matched: true,
    value: 'hippo',
    index: 4,
  });
  assert.deepEqual(selectVariantFieldBySet(fields, '26RSD11', 'enflavor'), {
    matched: true,
    value: '',
    index: 4,
  });
  assert.deepEqual(selectVariantFieldBySet(fields, 'BS99', 'artist'), {
    matched: false,
    value: '',
  });
});

test('Japanese-only fallback effects never report as verified English effects or complete status', () => {
  const jpEffects = [
    { timing: 'ソウルマジック：青', text: '相手のコスト4以下のスピリット1体をデッキの下に戻す。' },
    { timing: '[Flash]', text: 'BP5000以下の相手のスピリット1体を破壊する。' },
  ];
  assert.equal(hasJapaneseOnlyEffects(jpEffects), true);

  const evaluated = evaluateCardCompleteness({
    id: 'test-jp-only',
    cardNumber: 'TEST-001',
    name: 'Test Card',
    setCode: 'TEST',
    type: 'Magic',
    isWikiLoaded: true,
    artworkImage: 'https://static.wikia.nocookie.net/battle-spirits/images/a/ab/Test.jpg',
    artworkStatus: 'verified',
    artworkVerified: true,
    effects: jpEffects,
  });
  assert.equal(evaluated.effectStatus, 'unavailable');
  assert.equal(evaluated.effectVerified, false);
  assert.notEqual(evaluated.completionStatus, 'complete');
  assert.ok(evaluated.unavailableFields.includes('effectText'));
});

test('CardDetailSheet language-aware headings, compare hydration, and App.tsx overwrite guard wiring', () => {
  const sheetSrc = fs.readFileSync(path.resolve('src/components/CardDetailSheet.tsx'), 'utf8');
  const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
  const storeSrc = fs.readFileSync(path.resolve('src/utils/offlineCardStore.ts'), 'utf8');

  assert.ok(sheetSrc.includes('Card Effects (Japanese Original · English Translation Pending)'));
  assert.ok(sheetSrc.includes('Card Effects (Japanese Original)'));
  assert.ok(sheetSrc.includes('onRequestHydrateCard?: (card: BattleSpiritsCard) => void;'));
  assert.ok(sheetSrc.includes('onRequestHydrateCard(compareCard);'));
  assert.ok(sheetSrc.includes('getEffectsSectionHeading(c)'));
  assert.ok(sheetSrc.includes('getEffectsSectionHeading(card)'));

  assert.ok(appSrc.includes('incomingIsUnhydratedJp && existingHasEnglishWiki'));
  assert.ok(appSrc.includes('const requestCardHydration = useCallback'));
  assert.ok(appSrc.includes('onRequestHydrateCard={requestCardHydration}'));

  // P6.3.9 Soul Magic recovery remains untouched
  assert.ok(storeSrc.includes('isStaleSoulMagicHydration'));
});

test('Recovered English effects and preserved jpEffects are both searchable without duplicates', () => {
  const exhaustRes = searchCards('Exhaust it');
  assert.ok(exhaustRes.cards.some((c) => c.id === '26rsd11-26rsd11-012'), 'Leaves Dagger must match "Exhaust it"');
  assert.equal(new Set(exhaustRes.cards.map((c) => c.id)).size, exhaustRes.cards.length);

  const stemCanonId = consolidated.canonicalIdByMemberId['26rsd11-26rsd06-013'];
  assert.ok(stemCanonId, 'Stem Lance must resolve to a consolidated canonical ID');
  const cost4Res = searchCards('Cost 4 or below');
  assert.ok(
    cost4Res.cards.some((c) => c.id === stemCanonId || c.id === '26rsd11-26rsd06-013'),
    'Stem Lance must match "Cost 4 or below"'
  );
  assert.equal(new Set(cost4Res.cards.map((c) => c.id)).size, cost4Res.cards.length);

  const soulMagicRes = searchCards('Soul Magic: Blue');
  assert.ok(soulMagicRes.cards.some((c) => c.id === '26rsd11-26rsd11-012'), 'Leaves Dagger must match "Soul Magic: Blue"');
  assert.ok(
    soulMagicRes.cards.some((c) => c.id === stemCanonId || c.id === '26rsd11-26rsd06-013'),
    'Stem Lance must match "Soul Magic: Blue"'
  );
  assert.equal(new Set(soulMagicRes.cards.map((c) => c.id)).size, soulMagicRes.cards.length);

  const leaves = currentById.get('26rsd11-26rsd11-012')!;
  const jpSnippet = leaves.jpEffects?.[0]?.text?.slice(0, 10) || '';
  assert.ok(jpSnippet.length >= 6, 'Expected Japanese original text snippet on Leaves Dagger');
  const jpRes = searchCards(jpSnippet);
  assert.ok(jpRes.cards.some((c) => c.id === leaves.id), `Expected jpEffects search "${jpSnippet}" to find Leaves Dagger`);
  assert.equal(new Set(jpRes.cards.map((c) => c.id)).size, jpRes.cards.length);
});
