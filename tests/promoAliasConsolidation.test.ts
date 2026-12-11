import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BattleSpiritsCard } from '../src/types/card.ts';
import {
  consolidateDuplicatePromoHubs,
  discoverAllWikiSets,
  getCatalogOverview,
  loadCatalogScanStateWithRecovery,
  resetCachedStateForTests,
  resolveLegacyPromoHubAlias,
  runCatalogScanBatch,
  saveCatalogScanState,
  scanWikiSetByCode,
  type CatalogDependencies,
  type CatalogScanState,
  type DiscoveredSetRecord,
} from '../server/catalogSyncService.ts';
import { extractPromoSectionsAndLinkedSets } from '../server/wikiService.ts';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsdatabase-promo-alias-'));

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeSetRecord(
  setCode: string,
  overrides: Partial<DiscoveredSetRecord> = {}
): DiscoveredSetRecord {
  return {
    setCode,
    wikiTitle: setCode,
    category: 'Promo',
    name: setCode,
    jpName: '',
    productType: 'Promo Set',
    releaseDate: 'All Eras',
    formats: ['Eternal'],
    blockLabel: 'Eternal Promo',
    tagline: `${setCode} test set`,
    featuredCardId: `${setCode.toLowerCase()}-001`,
    colors: ['Red'],
    totalCardsInSet: 0,
    wikiUrl: `https://battle-spirits.fandom.com/wiki/${encodeURIComponent(setCode)}`,
    sources: ['wiki:hub:Promo Cards'],
    sourceCollectionType: 'promo_list',
    isNumberOnly: false,
    inBsDatabase: true,
    scanStatus: 'pending',
    lastScanAt: null,
    lastError: null,
    discoveredCount: 0,
    existingCount: 0,
    missingCount: 0,
    updatedCount: 0,
    uncertainCount: 0,
    duplicateCount: 0,
    incompleteCount: 0,
    missingArtworkCount: 0,
    ...overrides,
  };
}

function makeCard(overrides: Partial<BattleSpiritsCard> = {}): BattleSpiritsCard {
  return {
    id: 'promo-reg-p01-01',
    cardNumber: 'P01-01',
    name: 'Promo Dragon',
    jpName: 'プロモ竜',
    color: 'Red',
    type: 'Spirit',
    rarity: 'P',
    setCode: 'PROMO-REG',
    setName: 'Regular Promos (P-Series)',
    formats: ['Eternal'],
    blockIcon: 'Eternal Promo',
    restriction: 'Unlimited',
    isRevival: false,
    cost: 3,
    reduction: { Red: 1 },
    symbols: { Red: 1 },
    families: ['Terra Dragon'],
    effects: [],
    keywords: [],
    flavorText: '',
    illustrator: '',
    artworkImage: '',
    artVariant: 'dragon',
    wikiTitle: 'Promo Dragon',
    wikiUrl: 'https://battle-spirits.fandom.com/wiki/Promo_Dragon',
    isWikiLoaded: true,
    rulings: [],
    ...overrides,
  };
}

function makeEmptyState(overrides: Partial<CatalogScanState> = {}): CatalogScanState {
  return {
    jobStatus: 'paused',
    startedAt: '2026-11-30T10:00:00.000Z',
    updatedAt: '2026-11-30T10:00:00.000Z',
    completedAt: null,
    totalSetsToScan: 0,
    scannedSetsCount: 0,
    currentSetCode: null,
    pendingSetCodes: [],
    failedSetCodes: [],
    sets: {},
    discoveredCards: {},
    importedCards: {},
    errorLogs: [],
    ...overrides,
  };
}

describe('Legacy Promo Hub Alias Resolution & Pending Count Repair', () => {
  it('maps all 8 legacy promo hub links in extractPromoSectionsAndLinkedSets and discoverAllWikiSets directly to canonical codes', async () => {
    const promoHubWt = [
      '* [[Promo Cards/Regular Promos]]',
      '* [[Standard Promo Cards/Regular Promos]]',
      '* [[Promo Cards/Campaign Promos]]',
      '* [[Promo Cards/Promo X-Rares]]',
      '* [[Standard Promo Cards/Promo X-Rares]]',
      '* [[Promo Cards/Limited Pack Promos]]',
      '* [[Promo Cards/Jump Promos]]',
      '* [[Promo Cards/Anime Promos]]',
    ].join('\n');

    const extracted = extractPromoSectionsAndLinkedSets(promoHubWt, 'Promo Cards');
    const extractedCodes = extracted.map((e) => e.setCode);
    assert.deepEqual(extractedCodes, [
      'PROMO-REG',
      'RP26-STD',
      'PROMO-CMP',
      'PROMO-PX',
      'PX26-STD',
      'PROMO-LIM',
      'PROMO-JMP',
      'PROMO-ANM',
    ]);

    const statePath = path.join(tmpDir, 'discover-test', 'catalog-sync-state.json');
    resetCachedStateForTests(statePath);
    const deps: CatalogDependencies = {
      stateFilePath: statePath,
      existingCardsProvider: () => [],
      fetchWikiJsonFn: async (params) => {
        if (params.titles === 'Promo Cards') {
          return {
            query: {
              pages: {
                '1': {
                  revisions: [{ slots: { main: { '*': promoHubWt } } }],
                },
              },
            },
          };
        }
        return { query: { pages: {} } };
      },
    };

    const res = await discoverAllWikiSets(deps);
    const codes = new Set(res.sets.map((s) => s.setCode));
    for (const legacy of [
      'PROMO-CARDS-REGULAR-PROMOS',
      'STANDARD-PROMO-CARDS-REGULAR-PROMOS',
      'PROMO-CARDS-CAMPAIGN-PROMOS',
      'PROMO-CARDS-PROMO-X-RARES',
      'STANDARD-PROMO-CARDS-PROMO-X-RARES',
      'PROMO-CARDS-LIMITED-PACK-PROMOS',
      'PROMO-CARDS-JUMP-PROMOS',
      'PROMO-CARDS-ANIME-PROMOS',
    ]) {
      assert.equal(codes.has(legacy), false, `Legacy alias ${legacy} must not be registered`);
    }
    for (const canonical of extractedCodes) {
      assert.equal(codes.has(canonical), true, `Canonical set ${canonical} must exist`);
    }
  });

  it('clears the 8 stuck legacy promo pending counts via resume without losing cards or corrupting distinct sets, and persists across restart', async () => {
    const statePath = path.join(tmpDir, 'resume-cleanup', 'catalog-sync-state.json');
    resetCachedStateForTests(statePath);

    const legacyToCanonical: Array<[string, string, string]> = [
      ['PROMO-CARDS-REGULAR-PROMOS', 'PROMO-REG', 'Promo Cards/Regular Promos'],
      ['STANDARD-PROMO-CARDS-REGULAR-PROMOS', 'RP26-STD', 'Standard Promo Cards/Regular Promos'],
      ['PROMO-CARDS-CAMPAIGN-PROMOS', 'PROMO-CMP', 'Promo Cards/Campaign Promos'],
      ['PROMO-CARDS-PROMO-X-RARES', 'PROMO-PX', 'Promo Cards/Promo X-Rares'],
      ['STANDARD-PROMO-CARDS-PROMO-X-RARES', 'PX26-STD', 'Standard Promo Cards/Promo X-Rares'],
      ['PROMO-CARDS-LIMITED-PACK-PROMOS', 'PROMO-LIM', 'Promo Cards/Limited Pack Promos'],
      ['PROMO-CARDS-JUMP-PROMOS', 'PROMO-JMP', 'Promo Cards/Jump Promos'],
      ['PROMO-CARDS-ANIME-PROMOS', 'PROMO-ANM', 'Promo Cards/Anime Promos'],
    ];

    const sets: Record<string, DiscoveredSetRecord> = {};
    for (const [legacy, canonical, wikiTitle] of legacyToCanonical) {
      sets[canonical] = makeSetRecord(canonical, {
        wikiTitle,
        scanStatus: 'completed',
        lastScanAt: '2026-11-30T11:04:00.000Z',
        discoveredCount: 1,
      });
      sets[legacy] = makeSetRecord(legacy, {
        wikiTitle,
        scanStatus: 'pending',
        lastScanAt: null,
        sources: ['wiki:hub:Promo Cards'],
      });
    }
    // Include distinct sub-sets and multi-code sets that must NOT be collapsed or renamed
    sets['P13'] = makeSetRecord('P13', {
      wikiTitle: 'Promo Cards/Regular Promos',
      name: 'Regular Promos P13',
      scanSection: 'Promo 13',
      scanStatus: 'completed',
      lastScanAt: '2026-11-30T11:00:00.000Z',
    });
    sets['PB31'] = makeSetRecord('PB31', {
      category: 'Premium Bandai',
      wikiTitle: 'PB30/PB31',
      name: 'Battlers Goods Set: Mobile Suit Gundam SEED Destiny',
      scanStatus: 'completed',
      lastScanAt: '2026-11-30T11:00:00.000Z',
    });

    const card = makeCard();
    const state = makeEmptyState({
      totalSetsToScan: 18,
      scannedSetsCount: 10,
      pendingSetCodes: legacyToCanonical.map(([l]) => l),
      sets,
      discoveredCards: {
        'PROMO-REG::P01-01::orig::Promo_Dragon': {
          discoveryKey: 'PROMO-REG::P01-01::orig::Promo_Dragon',
          card,
          sourceSetCode: 'PROMO-REG',
          originalSetCode: 'PROMO-REG',
          sourceWikiTitle: 'Promo Dragon',
          alternateNames: [],
          rawArtworkFile: '',
          hasArtworkHint: false,
          incompleteFields: [],
          parseWarnings: [],
          classification: 'missing',
          matchSignals: [],
          matchConfidence: 0,
          metadataDeltas: [],
          approvedForImport: false,
          imported: false,
          importedAt: null,
        },
      },
    });
    saveCatalogScanState(state, statePath);

    let wikiFetchCalled = false;
    const deps: CatalogDependencies = {
      stateFilePath: statePath,
      existingCardsProvider: () => [],
      fetchWikiJsonFn: async () => {
        wikiFetchCalled = true;
        return { query: { pages: {} } };
      },
    };

    const resumeRes = await runCatalogScanBatch({ mode: 'resume', maxSetsPerRun: 15 }, deps);
    assert.equal(wikiFetchCalled, false, 'Already-completed canonical sets should not re-fetch Wiki');
    assert.equal(resumeRes.overview.setsPending, 0);
    assert.equal(resumeRes.overview.setsFailed, 0);
    assert.equal(resumeRes.overview.totalWikiSetsDiscovered, 10);
    assert.equal(resumeRes.overview.setsScanned, 10);
    assert.equal(resumeRes.overview.totalWikiCardsDiscovered, 1);
    assert.equal(resumeRes.overview.scannedSetsCount, 10);
    assert.equal(resumeRes.overview.totalSetsToScan, 10);

    // Simulate process restart and verify persistence
    resetCachedStateForTests(statePath);
    const { state: reloaded } = loadCatalogScanStateWithRecovery(statePath);
    const reloadedOverview = getCatalogOverview({ stateFilePath: statePath, existingCardsProvider: () => [] });
    assert.equal(reloadedOverview.setsPending, 0);
    assert.equal(reloadedOverview.totalWikiSetsDiscovered, 10);
    assert.equal(reloaded.pendingSetCodes.length, 0);
    assert.equal(reloaded.sets['P13']?.name, 'Regular Promos P13');
    assert.equal(reloaded.sets['P13']?.scanSection, 'Promo 13');
    assert.equal(reloaded.sets['PB31']?.wikiTitle, 'PB30/PB31');
    for (const [legacy, canonical] of legacyToCanonical) {
      assert.equal(reloaded.sets[legacy], undefined);
      assert.equal(reloaded.sets[canonical]?.scanStatus, 'completed');
      assert.ok(reloaded.sets[canonical]?.aliases?.includes(legacy));
    }
  });

  it('never falsely marks an unscanned canonical set complete when consolidating a pending alias', async () => {
    const statePath = path.join(tmpDir, 'unscanned-canonical', 'catalog-sync-state.json');
    resetCachedStateForTests(statePath);

    const state = makeEmptyState({
      totalSetsToScan: 2,
      scannedSetsCount: 0,
      pendingSetCodes: ['PROMO-CARDS-ANIME-PROMOS'],
      sets: {
        'PROMO-CARDS-ANIME-PROMOS': makeSetRecord('PROMO-CARDS-ANIME-PROMOS', {
          wikiTitle: 'Promo Cards/Anime Promos',
          scanStatus: 'pending',
        }),
        'PROMO-ANM': makeSetRecord('PROMO-ANM', {
          wikiTitle: 'Promo Cards/Anime Promos',
          scanStatus: 'pending',
        }),
      },
    });

    const collapsed = consolidateDuplicatePromoHubs(state);
    assert.equal(collapsed, 1);
    assert.equal(state.sets['PROMO-CARDS-ANIME-PROMOS'], undefined);
    assert.equal(state.sets['PROMO-ANM']?.scanStatus, 'pending');
    assert.deepEqual(state.pendingSetCodes, ['PROMO-ANM']);
    assert.equal(resolveLegacyPromoHubAlias('P13', 'Promo Cards/Regular Promos', 'Promo 13'), null);

    // Scanning via legacy alias string cleanly completes canonical PROMO-ANM and clears pendingSetCodes
    saveCatalogScanState(state, statePath);
    const deps: CatalogDependencies = {
      stateFilePath: statePath,
      existingCardsProvider: () => [],
      fetchWikiJsonFn: async () => ({
        query: { pages: { '1': { revisions: [{ slots: { main: { '*': '' } } }] } } },
      }),
    };
    const scanRes = await scanWikiSetByCode('PROMO-CARDS-ANIME-PROMOS', deps);
    assert.equal(scanRes.set.setCode, 'PROMO-ANM');
    assert.equal(scanRes.set.scanStatus, 'completed');
    const overview = getCatalogOverview(deps);
    assert.equal(overview.setsPending, 0);
  });
});
