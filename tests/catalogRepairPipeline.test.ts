import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadAuthoritativeCatalogForTests } from './helpers/loadRealCatalog.ts';
import type { BattleSpiritsCard } from '../src/types/card.ts';
import {
  evaluateCardCompleteness,
  isLikelyNonCardWikiTitle,
  isPlaceholderArtworkUrl,
  isSentinelEffectText,
  sanitizeEffectsArray,
} from '../src/utils/cardCompletion.ts';
import {
  ARTWORK_ONLY_PERMITTED_FIELDS,
  auditCatalogRecords,
  cardHasInvalidGalleryImages,
  createVerifiedCatalogBackup,
  isCardEligibleForRepairMode,
  resetCatalogRepairStateForTests,
  rollbackCatalogFromBackup,
  runCatalogRepairBatch,
  type RepairDependencies,
} from '../server/catalogRepairService.ts';
import { createRuntimeCatalogBackup } from '../server/catalogBackupRollbackService.ts';
import {
  loadCatalogScanState,
  resetCachedStateForTests,
  saveCatalogScanState,
  type CatalogScanState,
} from '../server/catalogSyncService.ts';
import { hydrateCardFromWikitext, parseSetTableRows } from '../server/wikiService.ts';
import {
  expandWikiFileCandidates,
  extractCardTableMetaFromWikitext,
  isCardArtworkFile,
} from '../server/wikiCardLookup.ts';
import {
  registerManualWikiMapping,
  unregisterManualWikiMapping,
} from '../src/utils/ManualWikiMapping.ts';

function makeBaseCard(overrides: Partial<BattleSpiritsCard> = {}): BattleSpiritsCard {
  return {
    id: 'test-card-1',
    name: 'Test Spirit',
    jpName: '',
    cardNumber: 'BS01-001',
    setCode: 'BS01',
    setName: 'BS01',
    color: 'Red',
    cost: 3,
    rarity: 'C',
    formats: ['Eternal'],
    blockIcon: 'Saga',
    restriction: 'Unlimited',
    type: 'Spirit',
    families: ['Terra Dragon'],
    symbols: { Red: 1 },
    reduction: { Red: 1 },
    effects: [{ timing: '[Lv1-Lv2]', text: 'Draw 1 card.' }],
    keywords: [],
    flavorText: '',
    illustrator: '',
    artVariant: 'dragon',
    artworkImage: '/api/wiki/image?file=BS01-001.png',
    rulings: [],
    wikiUrl: 'https://battle-spirits.fandom.com/wiki/Test_Spirit',
    wikiTitle: 'Test Spirit',
    isWikiLoaded: true,
    ...overrides,
  };
}

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsdatabase-repair-test-'));
  const publicCardsJsonPath = path.join(dir, 'cards.json');
  const stateFilePath = path.join(dir, 'catalog-sync-state.json');
  const repairStatePath = path.join(dir, 'catalog-repair-state.json');
  return { dir, publicCardsJsonPath, stateFilePath, repairStatePath };
}

async function makeRepairBackupOpts(stateFilePath: string, initiatedByUid = 'admin-owner-1') {
  const backup = await createRuntimeCatalogBackup({
    stateFilePath,
    initiatedByUid,
    saveToDisk: false,
  });
  return {
    initiatedByUid,
    backupId: backup.bundle.backupId,
    backupSha256: backup.bundle.manifest.payloadSha256,
    requireVerifiedBackup: true,
    verifiedBackupBundle: backup.bundle,
    updatePublicCardsJson: true,
    authorizeStaticCatalogWrite: true,
  };
}

function writeTestPublicCards(filePath: string, cards: BattleSpiritsCard[]) {
  fs.writeFileSync(
    filePath,
    JSON.stringify(
      {
        version: 1,
        generatedAt: '2026-01-01T00:00:00.000Z',
        banList: { effectiveDate: 'test', byCardNumber: {}, byName: {} },
        sets: [],
        cards,
      },
      null,
      2
    ),
    'utf8'
  );
}

test('1. Sentinel effect stripping and completeness evaluation distinguish vanilla vs unavailable vs missing', () => {
  assert.equal(isSentinelEffectText('No English effect text listed on this card.'), true);
  assert.equal(isSentinelEffectText('No effect text recorded for this card.'), true);
  assert.equal(isSentinelEffectText('-'), true);
  assert.equal(isSentinelEffectText('When Summoned: Draw 1 card.'), false);

  const cleaned = sanitizeEffectsArray([
    { timing: 'Card Text', text: 'No English effect text listed on this card.' },
    { timing: '[Lv1-Lv2]', text: 'BP +2000.' },
  ]);
  assert.equal(cleaned.length, 1);
  assert.equal(cleaned[0].text, 'BP +2000.');

  const vanillaEval = evaluateCardCompleteness(
    makeBaseCard({ effects: [], effectStatus: 'no_printed_effect' }),
    { hasNoPrintedEffectCategory: true, artworkFileExists: true }
  );
  assert.equal(vanillaEval.effectStatus, 'no_printed_effect');
  assert.equal(vanillaEval.effectVerified, true);
  assert.equal(vanillaEval.completionStatus, 'complete');

  const unavailEval = evaluateCardCompleteness(
    makeBaseCard({ effects: [], artworkImage: '', isWikiLoaded: false }),
    { wikitextEmpty: true, artworkFileExists: false, artworkFailureReason: 'unavailable_on_wiki' }
  );
  assert.equal(unavailEval.artworkStatus, 'unavailable');
  assert.equal(unavailEval.effectStatus, 'unavailable');
  assert.equal(unavailEval.completionStatus, 'incomplete');
  assert.ok(unavailEval.unavailableFields.includes('artwork'));
  assert.ok(unavailEval.unavailableFields.includes('effectText'));
});

test('2. URL-encoded & .webp artwork filenames decode cleanly and non-card titles are rejected in set rows', () => {
  assert.equal(isCardArtworkFile('Barone,_or_not%3F.png'), true);
  const candidates = expandWikiFileCandidates('Barone,_or_not%3F.webp', 'BS50-RV012');
  assert.ok(candidates.includes('Barone,_or_not?.png'));
  assert.ok(candidates.includes('BS50-RV012.png'));

  assert.equal(isLikelyNonCardWikiTitle('Introduction'), true);
  assert.equal(isLikelyNonCardWikiTitle('Promo Cards/Campaign Cards'), true);

  const rows = parseSetTableRows(
    `== Cards ==
{| class="wikitable"
! Number !! Name !! Type !! Color !! Cost
|-
| SD50-001 || [[Introduction]] || Spirit || Red || 1
|-
| BS50-RV012 || [[The ArmoredDragon Emperor Siegwurm]] || Spirit || Red || 6
|}`,
    {
      setCode: 'BS50',
      category: 'Booster',
      name: 'BS50',
      jpName: '',
      productType: 'Booster Set',
      releaseDate: '2019',
      formats: ['Eternal'],
      blockLabel: 'Saga',
      tagline: '',
      featuredCardId: 'bs50-001',
      colors: ['Red'],
      totalCardsInSet: 2,
      wikiUrl: '',
    }
  );
  assert.equal(rows.some((r) => r.wikiTitle === 'Introduction'), false);
  const valid = rows.find((r) => r.cardNumber === 'BS50-RV012');
  assert.ok(valid);
  assert.equal(valid.artworkImage, '');
  assert.equal(valid.artworkStatus, 'missing');
  assert.equal(valid.completionStatus, 'incomplete');
});

test('3. Missing artwork only, missing effect only, and both missing repair cleanly & non-destructively', async () => {
  const env = makeTempEnv();
  resetCachedStateForTests(env.stateFilePath);
  resetCatalogRepairStateForTests(env.repairStatePath);

  const cards: BattleSpiritsCard[] = [
    // Scenario 1: Missing artwork only (has valid effect & family)
    makeBaseCard({
      id: 'bs01-001',
      cardNumber: 'BS01-001',
      name: 'Goradon',
      wikiTitle: 'Goradon',
      artworkImage: '',
      effects: [{ timing: '[Lv1-Lv2]', text: 'Existing valid effect.' }],
      families: ['Terra Dragon'],
      isWikiLoaded: true,
    }),
    // Scenario 2: Missing / sentinel effect only (has valid artwork)
    makeBaseCard({
      id: 'bs01-002',
      cardNumber: 'BS01-002',
      name: 'Lizardman',
      wikiTitle: 'Lizardman',
      artworkImage: '/api/wiki/image?file=BS01-002.png',
      effects: [{ timing: 'Card Text', text: 'No English effect text listed on this card.' }],
      families: [],
      isWikiLoaded: true,
    }),
    // Scenario 3: Both missing artwork & missing effect + placeholder SVG artwork
    makeBaseCard({
      id: 'bs01-003',
      cardNumber: 'BS01-003',
      name: 'Flame Dragon',
      wikiTitle: 'Flame Dragon',
      artworkImage: '/images/bs_red_dragon_card.png',
      effects: [],
      families: [],
      isWikiLoaded: true,
    }),
  ];

  writeTestPublicCards(env.publicCardsJsonPath, cards);

  const deps: RepairDependencies = {
    publicCardsJsonPath: env.publicCardsJsonPath,
    stateFilePath: env.stateFilePath,
    repairStatePath: env.repairStatePath,
    batchFetchPagesFn: async (titles) => {
      const m = new Map();
      if (titles.includes('Goradon')) {
        m.set('Goradon', {
          wikitext: `{{CardTableV2
|name=Goradon
|kanji=ゴラドン
|cardnum=BS01-001
|set1=BS01
|color=Red
|family=Terra Dragon
|image=BS01-001.png
|effect=[Lv1-Lv2] Wiki parsed effect.
}}`,
          pageImages: ['File:BS01-001.png'],
        });
      }
      if (titles.includes('Lizardman')) {
        m.set('Lizardman', {
          wikitext: `{{CardTableV2
|name=Lizardman
|kanji=リザードマン
|cardnum=BS01-002
|set1=BS01
|color=Red
|families=Terra Dragon
|image=BS01-002.png
|eneffect=[Lv1-Lv2] When Attacks: BP +1000.
}}`,
          pageImages: ['File:BS01-002.png'],
        });
      }
      if (titles.includes('Flame Dragon')) {
        m.set('Flame Dragon', {
          wikitext: `{{CardTableV2
|name=Flame Dragon
|kanji=フレイムドラゴン
|cardnum=BS01-003
|set1=BS01
|color=Red
|family=Astral Dragon
|altimage=BS01-003.jpg
|effect=[Lv1] Flash: Destroy 1 Spirit with 3000 BP or less.
}}`,
          pageImages: ['File:BS01-003.jpg'],
        });
      }
      return m;
    },
    batchVerifyFilesFn: async (files) => {
      const m = new Map<string, string | null>();
      for (const f of files) {
        if (['bs01-001.png', 'bs01-002.png', 'bs01-003.jpg'].includes(f.toLowerCase())) {
          m.set(f.toLowerCase(), `https://static.wikia.nocookie.net/battle-spirits/images/${f}`);
        } else {
          m.set(f.toLowerCase(), null);
        }
      }
      return m;
    },
    fetchWikiJsonFn: async () => ({ query: { search: [] } }),
  };

  const beforeAudit = await auditCatalogRecords({ verifyArtworkOnline: true }, deps);
  assert.equal(beforeAudit.categories.missingArtworkUrl, 1);
  assert.equal(beforeAudit.categories.placeholderArtwork, 1);
  assert.equal(beforeAudit.categories.missingEffectText, 2);
  assert.equal(beforeAudit.categories.incompleteDespiteSuccess, 3);

  const res = await runCatalogRepairBatch(
    { mode: 'all_incomplete', batchSize: 50, ...(await makeRepairBackupOpts(env.stateFilePath)) },
    deps
  );
  assert.equal(res.jobStatus, 'completed');
  assert.equal(res.stats.repairedArtwork, 3);
  assert.equal(res.stats.repairedEffects, 2);

  const afterAudit = await auditCatalogRecords({ verifyArtworkOnline: true }, deps);
  // Community-wiki cards honestly keep officialEnglishName/officialEnglishEffect in unavailableFields,
  // so evaluateCardCompleteness classifies them as 'partial' rather than falsely claiming 'complete'.
  assert.equal(afterAudit.completeVerifiedCount, 0);
  assert.equal(afterAudit.categories.missingArtworkUrl, 0);
  assert.equal(afterAudit.categories.placeholderArtwork, 0);
  assert.equal(afterAudit.categories.missingEffectText, 0);
  assert.equal(afterAudit.categories.incompleteDespiteSuccess, 0);

  const persisted = JSON.parse(fs.readFileSync(env.publicCardsJsonPath, 'utf8')) as {
    cards: BattleSpiritsCard[];
  };
  const goradon = persisted.cards.find((c) => c.id === 'bs01-001')!;
  assert.equal(goradon.artworkImage, '/api/wiki/image?file=BS01-001.png');
  assert.equal(goradon.effects[0].text, 'Existing valid effect.');
  const flame = persisted.cards.find((c) => c.id === 'bs01-003')!;
  assert.equal(flame.artworkImage, '/api/wiki/image?file=BS01-003.jpg');
  assert.equal(isPlaceholderArtworkUrl(flame.artworkImage), false);
});

test('4. Johnny Bepp (26RCB02-057 vs SD50-CP01) prevents cross-edition false hydration & retry_matching discovers missing wikiTitle', async () => {
  const env = makeTempEnv();
  resetCachedStateForTests(env.stateFilePath);
  resetCatalogRepairStateForTests(env.repairStatePath);

  const cards: BattleSpiritsCard[] = [
    // Collab reprint missing its own Wiki page (Wiki only has SD50-CP01 under "Johnny Bepp")
    makeBaseCard({
      id: '26rcb02-057',
      cardNumber: '26RCB02-057',
      setCode: '26RCB02',
      setName: '26RCB02',
      name: 'Johnny Bepp',
      wikiTitle: 'Johnny Bepp',
      artworkImage: '',
      effects: [],
      families: [],
      isWikiLoaded: false,
    }),
    // Card missing wikiTitle but discoverable via cardNumber search
    makeBaseCard({
      id: 'bs50-rv012',
      cardNumber: 'BS50-RV012',
      setCode: 'BS50',
      setName: 'BS50',
      name: 'Mist Wyvern',
      wikiTitle: '',
      artworkImage: '/api/wiki/image?file=Mist_Wyvern.webp',
      effects: [],
      families: [],
      isWikiLoaded: false,
    }),
  ];

  writeTestPublicCards(env.publicCardsJsonPath, cards);

  const deps: RepairDependencies = {
    publicCardsJsonPath: env.publicCardsJsonPath,
    stateFilePath: env.stateFilePath,
    repairStatePath: env.repairStatePath,
    batchFetchPagesFn: async (titles) => {
      const m = new Map();
      if (titles.includes('Johnny Bepp')) {
        // Contains SD50-CP01 ONLY — does NOT contain 26RCB02 or 26RCB02-057!
        m.set('Johnny Bepp', {
          wikitext: `{{CardTableV2
|name=Johnny Bepp
|kanji=ジョニー別府
|cardnum=SD50-CP01
|set1=SD50
|color=Yellow
|family=Costume
|image=SD50-CP01.png
|effect=[Lv1-Lv2] SD50-only effect.
}}`,
          pageImages: ['File:SD50-CP01.png'],
        });
      }
      if (titles.includes('The Wyvern Mist Wyvern')) {
        m.set('The Wyvern Mist Wyvern', {
          wikitext: `{{CardTableV2
|name=Mist Wyvern
|kanji=ミストワイバーン
|cardnum=BS50-RV012
|set1=BS50
|color=White
|family=Winged Beast
|image=BS50-RV012.png
|effect=[Lv1-Lv2] Refresh all Spirits.
}}`,
          pageImages: ['File:BS50-RV012.png'],
        });
      }
      return m;
    },
    batchVerifyFilesFn: async (files) => {
      const m = new Map<string, string | null>();
      for (const f of files) {
        if (f.toLowerCase() === 'bs50-rv012.png') {
          m.set(f.toLowerCase(), 'https://static.wikia.nocookie.net/battle-spirits/images/BS50-RV012.png');
        } else {
          m.set(f.toLowerCase(), null);
        }
      }
      return m;
    },
    fetchWikiJsonFn: async (params) => {
      if (params.srsearch?.includes('BS50-RV012') || params.srsearch?.includes('Mist Wyvern')) {
        return { query: { search: [{ title: 'The Wyvern Mist Wyvern' }] } };
      }
      if (params.srsearch?.includes('Johnny Bepp')) {
        return { query: { search: [{ title: 'Johnny Bepp' }] } };
      }
      return { query: { search: [] } };
    },
  };

  const res = await runCatalogRepairBatch(
    { mode: 'retry_matching', batchSize: 50, ...(await makeRepairBackupOpts(env.stateFilePath)) },
    deps
  );
  assert.equal(res.jobStatus, 'completed');

  const persisted = JSON.parse(fs.readFileSync(env.publicCardsJsonPath, 'utf8')) as {
    cards: BattleSpiritsCard[];
  };
  const johnny = persisted.cards.find((c) => c.id === '26rcb02-057')!;
  // Must NOT copy SD50-CP01 artwork or effects or claim isWikiLoaded: true!
  assert.equal(johnny.isWikiLoaded, false);
  assert.equal(johnny.artworkImage, '');
  assert.equal(johnny.artworkStatus, 'unavailable');
  assert.equal(johnny.effectStatus, 'unavailable');
  assert.equal(johnny.completionStatus, 'incomplete');

  const wyvern = persisted.cards.find((c) => c.id === 'bs50-rv012')!;
  assert.equal(wyvern.wikiTitle, 'The Wyvern Mist Wyvern');
  assert.equal(wyvern.artworkImage, '/api/wiki/image?file=BS50-RV012.png');
  assert.equal(wyvern.artworkVerified, true);
  assert.equal(wyvern.effectVerified, true);
  assert.equal(wyvern.completionStatus, 'partial');
  assert.ok(wyvern.unavailableFields?.includes('officialEnglishEffect'));
  assert.ok(wyvern.unavailableFields?.includes('officialEnglishName'));
});

test('5. ManualWikiMapping preservation, vanilla no_printed_effect, resumable checkpointing & rejected recovery', async () => {
  const env = makeTempEnv();
  resetCachedStateForTests(env.stateFilePath);
  resetCatalogRepairStateForTests(env.repairStatePath);

  const manualKey = 'BS72-099|manual-protected';
  registerManualWikiMapping({
    cardNumber: 'BS72-099',
    name: 'Manual Protected Card',
    wikiTitle: 'Manual Protected Card',
    artworkUrl: 'https://static.wikia.nocookie.net/battle-spirits/images/VerifiedManual.png',
    notes: 'Test manual override',
  });

  try {
    const cards: BattleSpiritsCard[] = [
      makeBaseCard({
        id: 'bs72-099',
        cardNumber: 'BS72-099',
        setCode: 'BS72',
        name: 'Manual Protected Card',
        wikiTitle: 'Manual Protected Card',
        artworkImage: 'https://static.wikia.nocookie.net/battle-spirits/images/VerifiedManual.png',
        effects: [],
        families: [],
        isWikiLoaded: false,
      }),
      makeBaseCard({
        id: 'bs01-009',
        cardNumber: 'BS01-009',
        name: 'Vanilla Dino',
        wikiTitle: 'Vanilla Dino',
        artworkImage: '',
        effects: [{ timing: 'Card Text', text: 'No English effect text listed on this card.' }],
        families: ['Terra Dragon'],
        isWikiLoaded: true,
      }),
    ];
    writeTestPublicCards(env.publicCardsJsonPath, cards);

    // Seed a recoverable rejected entry (unsafe ID) and a non-card page in discoveredCards
    const initialState: CatalogScanState = {
      jobStatus: 'idle',
      startedAt: null,
      updatedAt: null,
      completedAt: null,
      totalSetsToScan: 0,
      scannedSetsCount: 0,
      currentSetCode: null,
      pendingSetCodes: [],
      failedSetCodes: [],
      errorLogs: [],
      sets: {},
      discoveredCards: {
        'BS72::BS72-100::orig::recovered': {
          discoveryKey: 'BS72::BS72-100::orig::recovered',
          card: makeBaseCard({
            id: 'bad id with spaces!',
            cardNumber: 'BS72-100',
            setCode: 'BS72',
            name: 'Recovered Promo',
            wikiTitle: 'Recovered Promo',
            artworkImage: '/api/wiki/image?file=BS72-100.png',
            effectLanguage: 'en',
            effectSource: 'community-wiki',
            unavailableFields: ['officialEnglishEffect', 'officialEnglishName'],
          }),
          sourceSetCode: 'BS72',
          sourceWikiTitle: 'Recovered Promo',
          alternateNames: [],
          rawArtworkFile: 'BS72-100.png',
          hasArtworkHint: true,
          incompleteFields: [],
          parseWarnings: [],
          classification: 'missing',
          matchSignals: [],
          matchConfidence: 0,
          metadataDeltas: [],
          approvedForImport: false,
          imported: false,
        },
        'BS72::BS72-CAT-01::orig::Introduction': {
          discoveryKey: 'BS72::BS72-CAT-01::orig::Introduction',
          card: makeBaseCard({
            id: 'bs72-intro-noncard',
            cardNumber: 'BS72-CAT-01',
            setCode: 'BS72',
            name: 'Introduction',
            wikiTitle: 'Introduction',
            artworkImage: '',
            effects: [],
          }),
          sourceSetCode: 'BS72',
          sourceWikiTitle: 'Introduction',
          alternateNames: [],
          rawArtworkFile: '',
          hasArtworkHint: false,
          incompleteFields: ['effects', 'artwork'],
          parseWarnings: [],
          classification: 'uncertain',
          matchSignals: [],
          matchConfidence: 0,
          metadataDeltas: [],
          approvedForImport: false,
          imported: false,
        },
      },
      importedCards: {},
    };
    saveCatalogScanState(initialState, env.stateFilePath);

    const deps: RepairDependencies = {
      publicCardsJsonPath: env.publicCardsJsonPath,
      stateFilePath: env.stateFilePath,
      repairStatePath: env.repairStatePath,
      batchFetchPagesFn: async (titles) => {
        const m = new Map();
        if (titles.includes('Manual Protected Card')) {
          m.set('Manual Protected Card', {
            wikitext: `{{CardTableV2
|name=Manual Protected Card
|kanji=手動保護
|cardnum=BS72-099
|set1=BS72
|color=Red
|family=Astral Dragon
|image=WrongWikiFile.png
|effect=[Lv1] Enriched effect while preserving manual art.
}}`,
            pageImages: ['File:WrongWikiFile.png'],
          });
        }
        if (titles.includes('Vanilla Dino')) {
          m.set('Vanilla Dino', {
            wikitext: `{{CardTableV2
|name=Vanilla Dino
|kanji=バニラ恐竜
|cardnum=BS01-009
|set1=BS01
|color=Red
|family=Terra Dragon
|image=BS01-009.png
}}
[[Category:No printed effect]]`,
            pageImages: ['File:BS01-009.png'],
          });
        }
        return m;
      },
      batchVerifyFilesFn: async (files) => {
        const m = new Map<string, string | null>();
        for (const f of files) {
          m.set(
            f.toLowerCase(),
            f.toLowerCase() === 'bs01-009.png'
              ? 'https://static.wikia.nocookie.net/battle-spirits/images/BS01-009.png'
              : null
          );
        }
        return m;
      },
      fetchWikiJsonFn: async () => ({ query: { search: [] } }),
    };

    // Resumable execution with batchSize=1
    const step1 = await runCatalogRepairBatch(
      { mode: 'all_incomplete', batchSize: 1, ...(await makeRepairBackupOpts(env.stateFilePath)) },
      deps
    );
    assert.equal(step1.batchProcessedCount, 1);
    assert.equal(step1.remainingCount, 1);
    assert.equal(step1.jobStatus, 'paused');

    const step2 = await runCatalogRepairBatch(
      {
        mode: 'resume',
        batchSize: 10,
        autoImportRecovered: true,
        ...(await makeRepairBackupOpts(env.stateFilePath)),
      },
      deps
    );
    assert.equal(step2.batchProcessedCount, 1);
    assert.equal(step2.remainingCount, 0);
    assert.equal(step2.jobStatus, 'completed');
    assert.ok(step2.reprocessResult && step2.reprocessResult.addedCardsCount >= 1);

    const persisted = JSON.parse(fs.readFileSync(env.publicCardsJsonPath, 'utf8')) as {
      cards: BattleSpiritsCard[];
    };
    const manualCard = persisted.cards.find((c) => c.id === 'bs72-099')!;
    // Manual artwork URL strictly preserved, yet effects & families were enriched!
    assert.equal(
      manualCard.artworkImage,
      'https://static.wikia.nocookie.net/battle-spirits/images/VerifiedManual.png'
    );
    assert.equal(manualCard.effects[0].text, '[Lv1] Enriched effect while preserving manual art.');
    assert.deepEqual(manualCard.families, ['Astral Dragon']);
    assert.equal(manualCard.artworkVerified, true);
    assert.equal(manualCard.effectVerified, true);
    assert.equal(manualCard.completionStatus, 'partial');
    assert.ok(manualCard.unavailableFields?.includes('officialEnglishEffect'));

    const vanilla = persisted.cards.find((c) => c.id === 'bs01-009')!;
    assert.equal(vanilla.effects.length, 0);
    assert.equal(vanilla.effectStatus, 'no_printed_effect');
    assert.equal(vanilla.effectVerified, true);
    assert.equal(vanilla.artworkStatus, 'verified');
    assert.equal(vanilla.completionStatus, 'partial');
    assert.ok(vanilla.unavailableFields?.includes('officialEnglishName'));

    // Non-card page in discoveredCards is marked needsManualReview and not imported
    const savedState = loadCatalogScanState(env.stateFilePath);
    const introEntry = Object.values(savedState.discoveredCards).find(
      (d) => d.sourceWikiTitle === 'Introduction'
    );
    assert.ok(introEntry);
    assert.equal(introEntry.imported, false);
    assert.equal(introEntry.card.needsManualReview, true);

    const recoveredImported = Object.values(savedState.importedCards).find(
      (c) => c.cardNumber === 'BS72-100'
    );
    assert.ok(recoveredImported);
  } finally {
    unregisterManualWikiMapping({ cardNumber: 'BS72-099', name: 'Manual Protected Card' });
  }
});

test('6. hydrateCardFromWikitext marks non-CardTable pages as isWikiLoaded: false and never injects optimistic image URLs', () => {
  const base = makeBaseCard({
    id: 'non-card',
    cardNumber: 'SD01-001',
    name: 'Contents',
    wikiTitle: 'Contents',
    artworkImage: '',
    effects: [],
  });
  const nonCardHydrated = hydrateCardFromWikitext(base, '== Contents ==\nSome article text', []);
  assert.equal(nonCardHydrated.isWikiLoaded, false);
  assert.equal(nonCardHydrated.needsManualReview, true);

  const missingImgCard = hydrateCardFromWikitext(
    makeBaseCard({ artworkImage: '', effects: [] }),
    `{{CardTableV2|name=No Img Card|cardnum=BS99-001|set1=BS99|color=Blue|family=Android|effect=[Lv1] Test.}}`,
    []
  );
  assert.equal(missingImgCard.artworkImage, '');
  assert.equal(missingImgCard.artworkVerified, false);
  assert.equal(missingImgCard.effectVerified, true);
});

test('7. {{ST|Legacy}} expands to official Legacy keyword text and is not stripped as sentinel', () => {
  assert.equal(isSentinelEffectText('(Legacy)'), false);
  const hydrated = hydrateCardFromWikitext(
    makeBaseCard({
      id: '26rbs01-26rbs01-045',
      cardNumber: '26RBS01-045',
      setCode: '26RBS01',
      name: 'Lione-Macina',
      effects: [],
      isWikiLoaded: false,
    }),
    `{{CardTable3
|name=Lione-Macina
|kanji=リオネ・マキナ
|set1=26RBS01
|type=Spirit
|color=Green
|cost=8
|family=Oceanic Green
|level=Level 1: 1 core, 9000 BP<br>Level 2: 3 cores, 12000 BP
|image=26RBS01-045.png
|effect={{ST|Legacy}}<br>
|jpeffect='''《継召》'''<br>トラッシュのEXシンボルを除外し軽減できる。
}}`,
    ['File:26RBS01-045.png']
  );

  assert.equal(hydrated.effects.length, 1);
  assert.ok(hydrated.effects[0].text.includes('[Legacy]'));
  assert.equal(hydrated.effectStatus, 'verified');
  assert.equal(hydrated.effectVerified, true);
});

test('8. Vanilla cards with empty effect and empty jpeffect classify as no_printed_effect even without category tag', () => {
  const vanillaWithoutCategory = hydrateCardFromWikitext(
    makeBaseCard({
      id: '26rbs01-26rbs01-064',
      cardNumber: '26RBS01-064',
      setCode: '26RBS01',
      name: 'Sorcereed',
      effects: [],
    }),
    `{{CardTable3
|name=Sorcereed
|kanji=ソーサリード
|set1=26RBS01
|type=Spirit
|color=Yellow
|cost=3
|family=Topaz
|level=Level 1: 1 core, 4000 BP
|image=26RBS01-064.png
|effect=
|jpeffect=
}}`,
    ['File:26RBS01-064.png']
  );
  assert.equal(vanillaWithoutCategory.effectStatus, 'no_printed_effect');
  assert.equal(vanillaWithoutCategory.effectVerified, true);

  const jpOnlyCard = hydrateCardFromWikitext(
    makeBaseCard({
      id: 'jp-only-test',
      cardNumber: 'BS99-002',
      setCode: 'BS99',
      name: 'JP Only Card',
      effects: [],
    }),
    `{{CardTable3
|name=JP Only Card
|kanji=日本語のみ
|set1=BS99
|type=Spirit
|color=Red
|cost=3
|family=Terra Dragon
|effect=
|jpeffect=Lv1『このスピリットの召喚時』テスト。
}}`,
    []
  );
  assert.equal(jpOnlyCard.effectStatus, 'unavailable');
  assert.equal(jpOnlyCard.effectVerified, false);
});

test('9. Magic cards mislabeled as Spirit on Wiki CardTable are corrected to Magic', () => {
  const hydrated = hydrateCardFromWikitext(
    makeBaseCard({
      id: 'bs09-bs09-079',
      cardNumber: 'BS09-079',
      setCode: 'BS09',
      name: 'Character Lost',
      type: 'Spirit',
      families: [],
      effects: [],
    }),
    `{{CardTableV2
|name=Character Lost
|kanji=キャラクターロスト
|set1=BS09
|type=Spirit
|color=Yellow
|cost=4
|image=BS09-079.jpg
|effect={{tk|Main}}<br>Discard your hand.
{{tk|Flash}}<br>Draw 1 card.
}}`,
    ['File:BS09-079.jpg']
  );
  assert.equal(hydrated.type, 'Magic');
  assert.equal(hydrated.artVariant, 'magic');
  assert.deepEqual(hydrated.symbols, {});
  assert.equal(hydrated.metadataStatus, 'verified');
});

test('10. extractCardTableMetaFromWikitext parses releasedJP/releasedEN set codes for Revival matching', () => {
  const meta = extractCardTableMetaFromWikitext(`{{CardTable
|name=Silent Wall
|releasedJP=[[BS01]], [[BSC02]], [[BSC22]]
|releasedEN=BS01- [[Call of the Core]]
|image=BSC22-141.jpg
}}`);
  assert.ok(meta.sets.includes('BS01'));
  assert.ok(meta.sets.includes('BSC02'));
  assert.ok(meta.sets.includes('BSC22'));
  assert.equal(meta.sets.includes('26RCB02'), false);
});

test('11. Catalog repair strips persisted Six-color core.png/Main1.png icons and recovers artwork_only unavailable cards when Wiki art is uploaded', async () => {
  const env = makeTempEnv();
  resetCachedStateForTests(env.stateFilePath);
  resetCatalogRepairStateForTests(env.repairStatePath);

  const cards: BattleSpiritsCard[] = [
    makeBaseCard({
      id: '26rcb02-063',
      cardNumber: '26RCB02-063',
      setCode: '26RCB02',
      setName: '26RCB02',
      type: 'Magic',
      name: 'Triangle Shiny Light',
      wikiTitle: 'Triangle Shiny Light',
      artworkImage: '/api/wiki/image?file=Six-color+core.png',
      artworkVerified: true,
      artworkStatus: 'verified',
      galleryImages: [{ url: '/api/wiki/image?file=Main1.png', caption: 'Icon' }],
      effects: [{ timing: 'Flash', text: 'Existing valid effect.' }],
      families: [],
      isWikiLoaded: true,
    }),
  ];
  writeTestPublicCards(env.publicCardsJsonPath, cards);

  let wikiUploaded = false;

  const deps: RepairDependencies = {
    publicCardsJsonPath: env.publicCardsJsonPath,
    stateFilePath: env.stateFilePath,
    repairStatePath: env.repairStatePath,
    batchFetchPagesFn: async (titles) => {
      const m = new Map();
      if (titles.includes('Triangle Shiny Light')) {
        m.set('Triangle Shiny Light', {
          wikitext: `{{CardTable3
|name=Triangle Shiny Light
|cardnum=26RCB02-063
|set1=26RCB02
|type=Magic
|color=Yellow
|image=${wikiUploaded ? '26RCB02-063.png' : ''}
|effect=[[File:Six-color core.png]] [[File:Main1.png]] Existing valid effect.
}}`,
          pageImages: wikiUploaded
            ? ['File:Six-color core.png', 'File:Main1.png', 'File:26RCB02-063.png']
            : ['File:Six-color core.png', 'File:Main1.png'],
        });
      }
      return m;
    },
    batchVerifyFilesFn: async (files) => {
      const m = new Map<string, string | null>();
      for (const f of files) {
        if (wikiUploaded && f.toLowerCase() === '26rcb02-063.png') {
          m.set(f.toLowerCase(), 'https://static.wikia.nocookie.net/battle-spirits/images/26RCB02-063.png');
        } else {
          m.set(f.toLowerCase(), null);
        }
      }
      return m;
    },
    fetchWikiJsonFn: async () => ({ query: { search: [] } }),
  };

  // Pass 1: Wiki has not uploaded the image yet; poisoned Six-color core.png + Main1.png gallery must be stripped -> unavailable
  const pass1 = await runCatalogRepairBatch(
    { mode: 'artwork_only', batchSize: 10, ...(await makeRepairBackupOpts(env.stateFilePath)) },
    deps
  );
  assert.equal(pass1.jobStatus, 'completed');

  const afterPass1 = JSON.parse(fs.readFileSync(env.publicCardsJsonPath, 'utf8')) as {
    cards: BattleSpiritsCard[];
  };
  const cardPass1 = afterPass1.cards[0];
  assert.equal(cardPass1.artworkImage, '');
  assert.equal(cardPass1.artworkVerified, false);
  assert.equal(cardPass1.artworkStatus, 'unavailable');
  assert.equal(cardPass1.galleryImages?.length || 0, 0);

  // Pass 2: Wiki later uploads 26RCB02-063.png; artwork_only mode includes 'unavailable' and repairs it cleanly
  wikiUploaded = true;
  resetCatalogRepairStateForTests(env.repairStatePath);
  const pass2 = await runCatalogRepairBatch(
    { mode: 'artwork_only', batchSize: 10, ...(await makeRepairBackupOpts(env.stateFilePath)) },
    deps
  );
  assert.equal(pass2.jobStatus, 'completed');
  assert.equal(pass2.stats.repairedArtwork, 1);

  const afterPass2 = JSON.parse(fs.readFileSync(env.publicCardsJsonPath, 'utf8')) as {
    cards: BattleSpiritsCard[];
  };
  const cardPass2 = afterPass2.cards[0];
  assert.equal(cardPass2.artworkImage, '/api/wiki/image?file=26RCB02-063.png');
  assert.equal(cardPass2.artworkVerified, true);
  assert.equal(cardPass2.artworkStatus, 'verified');
});

function omitPermittedArtworkFields(card: BattleSpiritsCard): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(card)) as Record<string, unknown>;
  for (const field of ARTWORK_ONLY_PERMITTED_FIELDS) {
    delete clone[field];
  }
  return clone;
}

test('12. artwork_only strictly changes only the 5 permitted fields, skips full metadata hydration/discovery, and leaves all non-artwork fields deeply unchanged', async () => {
  const env = makeTempEnv();
  resetCachedStateForTests(env.stateFilePath);
  resetCatalogRepairStateForTests(env.repairStatePath);

  const manualKey = { cardNumber: 'BS99-777', name: 'Manual Art Card' };
  registerManualWikiMapping({
    ...manualKey,
    wikiTitle: 'Manual Art Card',
    artworkUrl: 'https://static.wikia.nocookie.net/battle-spirits/images/VerifiedManualBS99.png',
    notes: 'Strict artwork-only test mapping',
  });

  try {
    const originalMissingArtCard = makeBaseCard({
      id: 'bs99-101',
      cardNumber: 'BS99-101',
      setCode: 'BS99',
      setName: 'Test Set BS99',
      name: 'Neo Mother Core',
      jpName: '元の日本語名',
      color: 'Red',
      secondaryColor: 'Blue',
      colors: ['Red', 'Blue'],
      cost: 7,
      rarity: 'X',
      formats: ['Standard', 'Eternal'],
      blockIcon: 'BS',
      restriction: 'Restricted <1>',
      type: 'Spirit',
      subtypeLabel: 'Test Subtype',
      artVariant: 'mecha',
      families: ['Original Family'],
      symbols: { Red: 2, Blue: 1 },
      reduction: { Red: 3 },
      levels: [{ level: 1, cores: 1, bp: 5000 }],
      effects: [{ timing: '[Lv1]', text: 'Original sacred effect text.' }],
      keywords: ['OriginalKeyword'],
      flavorText: 'Original flavor text.',
      illustrator: 'Original Artist',
      artworkImage: '',
      artworkVerified: false,
      artworkStatus: 'unavailable',
      effectVerified: true,
      effectStatus: 'verified',
      metadataVerified: true,
      metadataStatus: 'verified',
      completionStatus: 'partial',
      needsManualReview: false,
      isWikiLoaded: true,
      wikiTitle: 'Neo Mother Core',
      wikiUrl: 'https://battle-spirits.fandom.com/wiki/Neo_Mother_Core',
      rulings: [{ question: 'Q1', answer: 'A1' }],
      aliases: ['Alias One'],
      altNames: ['Alt One'],
      recordSaved: true,
      lastAuditAt: '2026-01-01T00:00:00.000Z',
      lastRepairedAt: '2026-01-01T00:00:00.000Z',
      unavailableFields: ['artwork'],
      failedFields: [],
    });

    const originalVerifiedWithBadGallery = makeBaseCard({
      id: 'bs99-102',
      cardNumber: 'BS99-102',
      setCode: 'BS99',
      name: 'Button Dragon',
      jpName: 'ボタン・ドラゴン',
      artworkImage: '/api/wiki/image?file=Button_Dragon.png',
      artworkVerified: true,
      artworkStatus: 'verified',
      completionStatus: 'complete',
      galleryImages: [
        { url: '/api/wiki/image?file=Button_Dragon.png', caption: 'Primary Art' },
        { url: '/api/wiki/image?file=Main1.png', caption: 'Icon 1' },
        { url: '/api/wiki/image?file=Burst1.png', caption: 'Icon 2' },
        { url: '/api/wiki/image?file=SoulBurst1.png', caption: 'Icon 3' },
        { url: '/api/wiki/image?file=Six-color+core.png', caption: 'Icon 4' },
        { url: '/api/wiki/image?file=Set+arrow.png', caption: 'Legit Set Arrow Alt' },
      ],
    });

    const originalManualCard = makeBaseCard({
      id: 'bs99-777',
      cardNumber: 'BS99-777',
      setCode: 'BS99',
      name: 'Manual Art Card',
      wikiTitle: 'Manual Art Card',
      artworkImage: 'https://static.wikia.nocookie.net/battle-spirits/images/VerifiedManualBS99.png',
      artworkVerified: false,
      artworkStatus: 'missing',
      completionStatus: 'partial',
      families: ['Ancient Family'],
      effects: [{ timing: '[Lv1]', text: 'Manual card original effect.' }],
    });

    writeTestPublicCards(env.publicCardsJsonPath, [
      originalMissingArtCard,
      originalVerifiedWithBadGallery,
      originalManualCard,
    ]);

    let searchDiscoveryCalls = 0;
    const fetchedTitles: string[] = [];

    const deps: RepairDependencies = {
      publicCardsJsonPath: env.publicCardsJsonPath,
      stateFilePath: env.stateFilePath,
      repairStatePath: env.repairStatePath,
      fetchWikiJsonFn: async () => {
        searchDiscoveryCalls++;
        throw new Error('discoverMatchingWikiTitleForCard must never be called in artwork_only mode');
      },
      batchFetchPagesFn: async (titles) => {
        fetchedTitles.push(...titles);
        const m = new Map();
        // Deliberately return drastically altered metadata fields to prove hydration/merge NEVER runs
        m.set('Neo Mother Core', {
          wikitext: `{{CardTableV2
|name=MUTATED NAME
|kanji=書き換えられた名前
|cardnum=BS99-101
|set1=BS99
|type=Magic
|color=Yellow
|cost=99
|family=Mutated Family
|illustrator=Mutated Artist
|flavortext=Mutated flavor
|image=Neo_Mother_Core.png
|effect=[Lv1] MUTATED EFFECT FROM WIKI.
}}`,
          pageImages: ['File:Neo_Mother_Core.png', 'File:Main1.png'],
        });
        return m;
      },
      batchVerifyFilesFn: async (files) => {
        const m = new Map<string, string | null>();
        for (const f of files) {
          if (f.toLowerCase() === 'neo_mother_core.png') {
            m.set(f.toLowerCase(), 'https://static.wikia.nocookie.net/battle-spirits/images/Neo_Mother_Core.png');
          } else {
            m.set(f.toLowerCase(), null);
          }
        }
        return m;
      },
    };

    assert.equal(isCardEligibleForRepairMode(originalVerifiedWithBadGallery, 'artwork_only'), true);

    const res = await runCatalogRepairBatch(
      { mode: 'artwork_only', batchSize: 20, ...(await makeRepairBackupOpts(env.stateFilePath)) },
      deps
    );
    assert.equal(res.jobStatus, 'completed');
    assert.equal(res.batchProcessedCount, 3);
    assert.equal(searchDiscoveryCalls, 0, 'Discovery search must not run in artwork_only mode');
    assert.equal(
      fetchedTitles.includes('Button Dragon'),
      false,
      'Already-verified primary art card with only gallery icons must not trigger Wiki fetch'
    );

    const persisted = JSON.parse(fs.readFileSync(env.publicCardsJsonPath, 'utf8')) as {
      cards: BattleSpiritsCard[];
    };
    const afterMissing = persisted.cards.find((c) => c.id === 'bs99-101')!;
    const afterGallery = persisted.cards.find((c) => c.id === 'bs99-102')!;
    const afterManual = persisted.cards.find((c) => c.id === 'bs99-777')!;

    // Permitted artwork fields updated cleanly
    assert.equal(afterMissing.artworkImage, '/api/wiki/image?file=Neo_Mother_Core.png');
    assert.equal(afterMissing.artworkVerified, true);
    assert.equal(afterMissing.artworkStatus, 'verified');
    assert.equal(afterMissing.completionStatus, 'complete');

    // Invalid icons stripped while valid gallery entries (Button_Dragon.png & Set+arrow.png) preserved
    assert.equal(afterGallery.artworkImage, '/api/wiki/image?file=Button_Dragon.png');
    assert.equal(afterGallery.artworkVerified, true);
    assert.equal(afterGallery.artworkStatus, 'verified');
    assert.deepEqual(
      (afterGallery.galleryImages || []).map((g) => g.url),
      [
        '/api/wiki/image?file=Button_Dragon.png',
        '/api/wiki/image?file=Set+arrow.png',
      ]
    );

    // Manual mapping URL preserved
    assert.equal(
      afterManual.artworkImage,
      'https://static.wikia.nocookie.net/battle-spirits/images/VerifiedManualBS99.png'
    );
    assert.equal(afterManual.artworkVerified, true);

    // Resolved artwork is removed from unavailableFields so completionStatus='complete' stays honest
    assert.deepEqual(afterMissing.unavailableFields, []);

    // Every other non-permitted field remains deeply identical
    const afterOmitted = omitPermittedArtworkFields(afterMissing);
    const origOmitted = omitPermittedArtworkFields(originalMissingArtCard);
    delete afterOmitted.unavailableFields;
    delete origOmitted.unavailableFields;
    assert.deepEqual(afterOmitted, origOmitted);
    assert.deepEqual(
      omitPermittedArtworkFields(afterGallery),
      omitPermittedArtworkFields(originalVerifiedWithBadGallery)
    );
    assert.deepEqual(
      omitPermittedArtworkFields(afterManual),
      omitPermittedArtworkFields(originalManualCard)
    );
  } finally {
    unregisterManualWikiMapping(manualKey);
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('13. Real public/cards.json post-repair cleanliness & isolated 191-card / 196-entry clone cleanup verification', async () => {
  const realParsed = loadAuthoritativeCatalogForTests() as { cards: BattleSpiritsCard[]; [key: string]: unknown };
  const realCards = realParsed.cards;

  // Post-repair live catalog must preserve at least the 2,353 baseline cards with unique IDs and zero invalid gallery icon entries
  assert.ok(realCards.length >= 2353);
  assert.equal(new Set(realCards.map((c) => c.id)).size, realCards.length);
  const liveGalleryBadCards = realCards.filter((c) => cardHasInvalidGalleryImages(c));
  assert.equal(liveGalleryBadCards.length, 0);
  const liveUnavailable = realCards.filter((c) => c.artworkStatus === 'unavailable');
  assert.equal(liveUnavailable.length, 1);
  assert.equal(liveUnavailable[0]?.id, 'rp26-std-rp26-06');
  const liveMissing = realCards.filter((c) => c.artworkStatus === 'missing');
  assert.equal(liveMissing.length, 12935);
  const liveEligible = realCards.filter((c) => isCardEligibleForRepairMode(c, 'artwork_only'));
  assert.equal(liveEligible.length, liveUnavailable.length + liveMissing.length);

  // Clone the real catalog in memory and inject 196 icon entries across 191 cards in an isolated TEMP COPY
  const poisonedCards = realCards.map((c, idx) => {
    const clone: BattleSpiritsCard = {
      ...c,
      galleryImages: c.galleryImages ? c.galleryImages.map((g) => ({ ...g })) : undefined,
    };
    if (idx < 191) {
      const baseGallery = clone.galleryImages?.length
        ? clone.galleryImages
        : clone.artworkImage
          ? [{ url: clone.artworkImage, caption: 'Primary' }]
          : [];
      const injected = [
        ...baseGallery,
        {
          url: `/api/wiki/image?file=${idx % 3 === 0 ? 'Main1.png' : 'Burst1.png'}`,
          caption: 'Injected UI Icon',
        },
      ];
      if (idx < 5) {
        injected.push({ url: '/api/wiki/image?file=SoulBurst1.png', caption: 'Injected Icon 2' });
      }
      clone.galleryImages = injected;
    }
    return clone;
  });

  const galleryBadCards = poisonedCards.filter((c) => cardHasInvalidGalleryImages(c));
  const eligible = poisonedCards.filter((c) => isCardEligibleForRepairMode(c, 'artwork_only'));
  assert.equal(galleryBadCards.length, 191);
  for (const gc of galleryBadCards) {
    assert.equal(
      isCardEligibleForRepairMode(gc, 'artwork_only'),
      true,
      `Card ${gc.id} with invalid galleryImages must be eligible for artwork_only repair`
    );
  }
  assert.ok(eligible.length >= 191);

  const env = makeTempEnv();
  resetCachedStateForTests(env.stateFilePath);
  resetCatalogRepairStateForTests(env.repairStatePath);
  try {
    fs.writeFileSync(
      env.publicCardsJsonPath,
      JSON.stringify({ ...realParsed, cards: poisonedCards }, null, 2),
      'utf8'
    );
    const deps: RepairDependencies = {
      publicCardsJsonPath: env.publicCardsJsonPath,
      stateFilePath: env.stateFilePath,
      repairStatePath: env.repairStatePath,
      backupDir: path.join(env.dir, 'backups'),
      fetchWikiJsonFn: async () => {
        throw new Error('Must not call search discovery in artwork_only');
      },
      batchFetchPagesFn: async () => new Map(),
      batchVerifyFilesFn: async () => new Map(),
    };

    const res = await runCatalogRepairBatch(
      { mode: 'artwork_only', batchSize: 300, ...(await makeRepairBackupOpts(env.stateFilePath)) },
      deps
    );
    const expectedBatchCount = Math.min(300, eligible.length);
    assert.equal(res.jobStatus, eligible.length > 300 ? 'paused' : 'completed');
    assert.equal(res.batchProcessedCount, expectedBatchCount);

    const repairedParsed = JSON.parse(
      fs.readFileSync(env.publicCardsJsonPath, 'utf8')
    ) as { cards: BattleSpiritsCard[] };
    assert.equal(repairedParsed.cards.length, poisonedCards.length);

    let removedGalleryCount = 0;
    for (let i = 0; i < poisonedCards.length; i++) {
      const before = poisonedCards[i];
      const after = repairedParsed.cards[i];
      assert.equal(after.id, before.id);
      assert.deepEqual(
        omitPermittedArtworkFields(after),
        omitPermittedArtworkFields(before),
        `Non-artwork field changed on card ${before.id}`
      );
      assert.equal(cardHasInvalidGalleryImages(after), false);
      const beforeLen = before.galleryImages?.length || 0;
      const afterLen = after.galleryImages?.length || 0;
      removedGalleryCount += beforeLen - afterLen;
      if (realCards[i].galleryImages?.length) {
        assert.ok(
          afterLen >= realCards[i].galleryImages!.length,
          `Valid gallery entries must be preserved on ${before.id}`
        );
      }
    }
    assert.equal(removedGalleryCount, 196, 'All 196 injected invalid gallery icon entries must be stripped');
  } finally {
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('14. Failed or invalid Wiki lookups preserve existing valid artwork and never inject UI/timing icons', async () => {
  const env = makeTempEnv();
  resetCachedStateForTests(env.stateFilePath);
  resetCatalogRepairStateForTests(env.repairStatePath);

  try {
    const cards: BattleSpiritsCard[] = [
      // Card with valid existing artwork + unverified flag: batchVerify throwing must preserve artworkImage & retryability
      makeBaseCard({
        id: 'bs01-valid-lookup-err',
        cardNumber: 'BS01-001',
        name: 'Goradon',
        wikiTitle: 'Goradon',
        artworkImage: '/api/wiki/image?file=BS01-001.jpg',
        artworkVerified: false,
        artworkStatus: 'missing',
        completionStatus: 'partial',
      }),
      // Card with valid existing artwork + poisoned gallery while Wiki CardTable returns Main1.png/Burst1.png/Six-color core.png
      makeBaseCard({
        id: 'bs01-valid-bad-wiki-img',
        cardNumber: 'BS01-002',
        name: 'Lizardman',
        wikiTitle: 'Lizardman',
        artworkImage: '/api/wiki/image?file=BS01-002.png',
        artworkVerified: false,
        artworkStatus: 'missing',
        galleryImages: [
          { url: '/api/wiki/image?file=BS01-002.png', caption: 'Valid' },
          { url: '/api/wiki/image?file=Burst1.png', caption: 'Icon' },
        ],
      }),
      // Card with invalid Six-color core.png primary artwork must still strip icon cleanly when lookup fails
      makeBaseCard({
        id: '26rcb02-068-icon',
        cardNumber: '26RCB02-068',
        setCode: '26RCB02',
        name: "Who's That Shining So Brilliantly? It's Luminas!",
        wikiTitle: "Who's That Shining So Brilliantly? It's Luminas!",
        artworkImage: '/api/wiki/image?file=Six-color+core.png',
        artworkVerified: true,
        artworkStatus: 'verified',
      }),
    ];
    writeTestPublicCards(env.publicCardsJsonPath, cards);

    const res = await runCatalogRepairBatch(
      { mode: 'artwork_only', batchSize: 20, ...(await makeRepairBackupOpts(env.stateFilePath)) },
      {
        publicCardsJsonPath: env.publicCardsJsonPath,
        stateFilePath: env.stateFilePath,
        repairStatePath: env.repairStatePath,
        batchFetchPagesFn: async () => {
          throw new Error('Simulated Wiki HTTP 503 outage');
        },
        batchVerifyFilesFn: async () => {
          throw new Error('Simulated MediaWiki imageinfo timeout');
        },
      }
    );

    assert.equal(res.jobStatus, 'completed');
    assert.ok(res.repairState.lastErrors.length >= 1);

    const persisted = JSON.parse(fs.readFileSync(env.publicCardsJsonPath, 'utf8')) as {
      cards: BattleSpiritsCard[];
    };
    const c1 = persisted.cards.find((c) => c.id === 'bs01-valid-lookup-err')!;
    const c2 = persisted.cards.find((c) => c.id === 'bs01-valid-bad-wiki-img')!;
    const c3 = persisted.cards.find((c) => c.id === '26rcb02-068-icon')!;

    assert.equal(c1.artworkImage, '/api/wiki/image?file=BS01-001.jpg');
    assert.notEqual(c1.artworkStatus, 'broken');
    assert.equal(c2.artworkImage, '/api/wiki/image?file=BS01-002.png');
    assert.deepEqual(
      (c2.galleryImages || []).map((g) => g.url),
      ['/api/wiki/image?file=BS01-002.png']
    );
    assert.equal(c3.artworkImage, '');
    assert.equal(c3.artworkVerified, false);
    assert.equal(c3.artworkStatus, 'unavailable');
  } finally {
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('15. Mandatory pre-repair backup creates verified byte-identical files, never overwrites earlier backups, aborts repair on failure, and rollback restores exact bytes', async () => {
  const env = makeTempEnv();
  resetCachedStateForTests(env.stateFilePath);
  resetCatalogRepairStateForTests(env.repairStatePath);
  const backupDir = path.join(env.dir, 'custom-backups');

  try {
    const initialCards: BattleSpiritsCard[] = [
      makeBaseCard({
        id: 'backup-card-1',
        cardNumber: 'BS01-001',
        name: 'Goradon',
        artworkImage: '/api/wiki/image?file=BS01-001.jpg',
        artworkVerified: true,
        artworkStatus: 'verified',
        galleryImages: [
          { url: '/api/wiki/image?file=BS01-001.jpg', caption: 'Valid' },
          { url: '/api/wiki/image?file=Main1.png', caption: 'Invalid Icon' },
        ],
      }),
    ];
    writeTestPublicCards(env.publicCardsJsonPath, initialCards);
    const origBytes = fs.readFileSync(env.publicCardsJsonPath);

    // 1. Standalone backup verification + non-overwriting uniqueness
    const b1 = createVerifiedCatalogBackup(env.publicCardsJsonPath, backupDir);
    const b2 = createVerifiedCatalogBackup(env.publicCardsJsonPath, backupDir);
    assert.notEqual(b1.backupPath, b2.backupPath);
    assert.equal(b1.byteSize, origBytes.byteLength);
    assert.equal(Buffer.compare(fs.readFileSync(b1.backupPath), origBytes), 0);
    assert.equal(Buffer.compare(fs.readFileSync(b2.backupPath), origBytes), 0);
    assert.equal(fs.readdirSync(backupDir).length, 2);

    // 2. Backup failure aborts repair BEFORE touching public/cards.json or repairStatePath
    const fileInsteadOfDir = path.join(env.dir, 'not-a-directory');
    fs.writeFileSync(fileInsteadOfDir, 'blocker', 'utf8');
    await assert.rejects(
      runCatalogRepairBatch(
        { mode: 'artwork_only', batchSize: 10, ...(await makeRepairBackupOpts(env.stateFilePath)) },
        {
          publicCardsJsonPath: env.publicCardsJsonPath,
          stateFilePath: env.stateFilePath,
          repairStatePath: env.repairStatePath,
          backupDir: fileInsteadOfDir,
        }
      )
    );
    assert.equal(Buffer.compare(fs.readFileSync(env.publicCardsJsonPath), origBytes), 0);
    assert.equal(fs.existsSync(env.repairStatePath), false);

    // 3. Successful artwork_only repair creates retained backup before mutating cards.json
    resetCatalogRepairStateForTests(env.repairStatePath);
    const res = await runCatalogRepairBatch(
      { mode: 'artwork_only', batchSize: 10, ...(await makeRepairBackupOpts(env.stateFilePath)) },
      {
        publicCardsJsonPath: env.publicCardsJsonPath,
        stateFilePath: env.stateFilePath,
        repairStatePath: env.repairStatePath,
        backupDir,
        batchFetchPagesFn: async () => new Map(),
        batchVerifyFilesFn: async () => new Map(),
      }
    );
    assert.ok(res.backupResult);
    assert.equal(fs.existsSync(res.backupResult.backupPath), true);
    assert.equal(res.backupResult.byteSize, origBytes.byteLength);
    assert.equal(Buffer.compare(fs.readFileSync(res.backupResult.backupPath), origBytes), 0);
    assert.equal(Buffer.compare(fs.readFileSync(b1.backupPath), origBytes), 0);
    assert.equal(fs.readdirSync(backupDir).length, 3);

    // Verify catalog on disk was modified by repair
    const repairedBytes = fs.readFileSync(env.publicCardsJsonPath);
    assert.notEqual(Buffer.compare(repairedBytes, origBytes), 0);

    // 4. Rollback restores exact byte-for-byte original catalog and retains backup
    const rollbackRes = rollbackCatalogFromBackup(
      res.backupResult.backupPath,
      env.publicCardsJsonPath
    );
    assert.equal(rollbackRes.byteSize, origBytes.byteLength);
    assert.equal(Buffer.compare(fs.readFileSync(env.publicCardsJsonPath), origBytes), 0);
    assert.equal(fs.existsSync(res.backupResult.backupPath), true);
  } finally {
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});

test('16. Regression guard: Main1, Burst1, SoulBurst1, and Six-color core icons are stripped while Set arrow, Neo_Mother_Core, and Button_Dragon remain intact', async () => {
  const env = makeTempEnv();
  resetCachedStateForTests(env.stateFilePath);
  resetCatalogRepairStateForTests(env.repairStatePath);

  try {
    const cards: BattleSpiritsCard[] = [
      makeBaseCard({
        id: 'reg-bad-icons',
        cardNumber: '26RCB02-069',
        setCode: '26RCB02',
        name: 'Soleil Rising!',
        wikiTitle: 'Soleil Rising!',
        artworkImage: '/api/wiki/image?file=Burst1.png',
        artworkVerified: true,
        artworkStatus: 'verified',
        galleryImages: [
          { url: '/api/wiki/image?file=Main1.png', caption: 'Main' },
          { url: '/api/wiki/image?file=Burst1.png', caption: 'Burst' },
          { url: '/api/wiki/image?file=SoulBurst1.png', caption: 'SoulBurst' },
          { url: '/api/wiki/image?file=Six-color+core.png', caption: 'SixColor' },
        ],
      }),
      makeBaseCard({
        id: 'reg-legit-set-arrow',
        cardNumber: 'BS45-096',
        setCode: 'BS45',
        name: 'Setnakt Arrow',
        wikiTitle: 'Setnakt Arrow',
        artworkImage: '/api/wiki/image?file=Set+arrow.png',
        artworkVerified: true,
        artworkStatus: 'verified',
        galleryImages: [
          { url: '/api/wiki/image?file=Set+arrow.png', caption: 'Setnakt Arrow Art' },
          { url: '/api/wiki/image?file=Neo_Mother_Core.png', caption: 'Core Alt' },
          { url: '/api/wiki/image?file=Button_Dragon.png', caption: 'Dragon Alt' },
        ],
      }),
    ];
    writeTestPublicCards(env.publicCardsJsonPath, cards);

    // Legit card should not even need repair when already verified & clean gallery
    assert.equal(isCardEligibleForRepairMode(cards[1], 'artwork_only'), false);
    assert.equal(isCardEligibleForRepairMode(cards[0], 'artwork_only'), true);

    const res = await runCatalogRepairBatch(
      { mode: 'artwork_only', batchSize: 10, ...(await makeRepairBackupOpts(env.stateFilePath)) },
      {
        publicCardsJsonPath: env.publicCardsJsonPath,
        stateFilePath: env.stateFilePath,
        repairStatePath: env.repairStatePath,
        batchFetchPagesFn: async () => new Map(),
        batchVerifyFilesFn: async () => new Map(),
      }
    );

    assert.equal(res.batchProcessedCount, 1);
    const persisted = JSON.parse(fs.readFileSync(env.publicCardsJsonPath, 'utf8')) as {
      cards: BattleSpiritsCard[];
    };
    const bad = persisted.cards.find((c) => c.id === 'reg-bad-icons')!;
    const legit = persisted.cards.find((c) => c.id === 'reg-legit-set-arrow')!;

    assert.equal(bad.artworkImage, '');
    assert.equal(bad.artworkVerified, false);
    assert.equal(bad.artworkStatus, 'unavailable');
    assert.equal(bad.galleryImages?.length || 0, 0);

    assert.equal(legit.artworkImage, '/api/wiki/image?file=Set+arrow.png');
    assert.equal(legit.artworkVerified, true);
    assert.equal(legit.galleryImages?.length, 3);
  } finally {
    fs.rmSync(env.dir, { recursive: true, force: true });
  }
});


