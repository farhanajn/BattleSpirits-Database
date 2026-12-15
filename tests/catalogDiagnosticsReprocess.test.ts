import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { BattleSpiritsCard } from '../src/types/card.ts';
import {
  classifyWikiPageBundle,
  extractSuggestedCardTitleFromWikitext,
  isStrictSystemWikiTitle,
} from '../server/wikiPageClassifier.ts';
import {
  getCatalogDashboardSnapshot,
  loadCatalogScanState,
  reprocessAndRetryCatalogEntries,
  saveCatalogScanState,
  type CatalogDependencies,
  type CatalogScanState,
} from '../server/catalogSyncService.ts';
import { parseSetTableRows, type WikiPageBundle } from '../server/wikiService.ts';
import { createRuntimeCatalogBackup } from '../server/catalogBackupRollbackService.ts';
import { createRequireAdminMiddleware } from '../server/middleware/adminAuth.ts';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsdatabase-diag-test-'));

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeCard(
  overrides: Partial<BattleSpiritsCard> & { id: string; cardNumber: string; name: string; setCode: string }
): BattleSpiritsCard {
  const base: BattleSpiritsCard = {
    id: overrides.id,
    cardNumber: overrides.cardNumber,
    name: overrides.name,
    jpName: overrides.jpName || overrides.name,
    setCode: overrides.setCode,
    setName: overrides.setName || overrides.setCode,
    rarity: overrides.rarity || 'C',
    type: overrides.type || 'Spirit',
    color: overrides.color || 'Red',
    colors: overrides.colors || ['Red'],
    cost: overrides.cost ?? 3,
    reduction: overrides.reduction || { Red: 2 },
    symbols: overrides.symbols || { Red: 1 },
    families: overrides.families || ['Dragon'],
    levels: overrides.levels || [{ level: 1, cores: 1, bp: 3000 }],
    effects: overrides.effects || [{ timing: 'Lv1', text: '[When Summoned] Draw 1 card.' }],
    keywords: overrides.keywords || [],
    flavorText: overrides.flavorText || '',
    illustrator: overrides.illustrator || '',
    blockIcon: overrides.blockIcon || '7',
    artVariant: overrides.artVariant || 'dragon',
    rulings: overrides.rulings || [],
    artworkImage: overrides.artworkImage || '',
    wikiTitle: overrides.wikiTitle || overrides.name,
    wikiUrl:
      overrides.wikiUrl ||
      `https://battle-spirits.fandom.com/wiki/${encodeURIComponent(overrides.name.replace(/ /g, '_'))}`,
    formats: overrides.formats || ['Eternal'],
  };
  return { ...base, ...overrides };
}

function makeEmptyState(): CatalogScanState {
  return {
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
    discoveredCards: {},
    importedCards: {},
  };
}

describe('Wiki Page Multi-Signal Classifier', () => {
  it('separates confirmed cards, set/product pages, multi-card lists, non-cards with hatnotes, and uncertain pages', () => {
    // A. Confirmed Card
    const cardRes = classifyWikiPageBundle(
      'Siegwurm Nova',
      `{{CardTableV2
|name=Siegwurm Nova
|kanji=ジークヴルム・ノヴァ
|cardnum=BS09-X35
|set1=BS09
|color=Red
|cost=8
|effect=[Lv1] Destroy Spirits.
}}
[[Category:Spirit Cards]]`,
      []
    );
    assert.equal(cardRes.classification, 'confirmed_card');
    assert.equal(cardRes.hasCardTable, true);

    // C. Confirmed Set / Limited Pack Product Pages (LM14, Limited Pack MAX 2013, SJ12, Tri-Dragon Deities Edition)
    const lm14Wikitext = `
{| class="wikitable"
! colspan="2" | Introduction
|-
| '''LM14''' is an event-limited promotional pack.
|}
== Card List ==
* LM14-01 [[Dragno Soldier]]
* LM14-02 [[Flame Phoenix]]
* 50 card sleeves depicting [[Mofumofu]]
[[Category:Limited Pack]]
`;
    const lm14Res = classifyWikiPageBundle('LM14', lm14Wikitext, []);
    assert.equal(lm14Res.classification, 'confirmed_set_or_product');

    const max2013Res = classifyWikiPageBundle(
      'Limited Pack MAX 2013',
      `'''Limited Pack MAX 2013''' was a limited promotional set.
== Card List ==
* P13-01 [[Max Dragon]]
* P13-02 [[Max Shield]]
[[Category:Promotional Packs]]`,
      []
    );
    assert.equal(max2013Res.classification, 'confirmed_set_or_product');

    const sj12Res = classifyWikiPageBundle(
      'SJ12',
      `'''SJ12''' is a Saikyo Jump promo set.
* SJ12-01 [[Jump Wyvern]]
* SJ12-02 [[Jump Knight]]`,
      []
    );
    assert.equal(sj12Res.classification, 'confirmed_set_or_product');

    const triDragonRes = classifyWikiPageBundle(
      'Limited Pack: Tri-Dragon Deities Edition',
      `'''Limited Pack: Tri-Dragon Deities Edition''' is a promotional pack.
* P15-01 [[Tri-Dragon Alpha]]
* P15-02 [[Tri-Dragon Beta]]`,
      []
    );
    assert.equal(triDragonRes.classification, 'confirmed_set_or_product');

    // Verify accessory prose bullet "50 card sleeves depicting [[Mofumofu]]" is NOT parsed as a card!
    const parsedLm14 = parseSetTableRows(lm14Wikitext, {
      setCode: 'LM14',
      category: 'Promo',
      name: 'LM14',
      jpName: '',
      productType: 'Promo Set',
      releaseDate: 'All Eras',
      formats: ['Eternal'],
      blockLabel: 'Promo',
      tagline: '',
      featuredCardId: 'lm14-001',
      colors: ['Red'],
      totalCardsInSet: 0,
      wikiUrl: '',
    });
    assert.equal(parsedLm14.some((c) => /sleeve|mofumofu/i.test(c.name)), false);

    // B. Confirmed Card List (without set/product pattern)
    const listRes = classifyWikiPageBundle(
      'Top Dragon Lineup',
      `* BS01-001 [[Dragon Alpha]]
* BS01-002 [[Dragon Beta]]
* BS01-003 [[Dragon Gamma]]`,
      []
    );
    assert.equal(listRes.classification, 'confirmed_card_list');

    // D. Confirmed Non-Card articles (Character, Magazine, Anime, System)
    assert.equal(isStrictSystemWikiTitle('Category:Spirit Cards'), true);
    assert.equal(isStrictSystemWikiTitle('LM14'), false);

    const mofumofu = classifyWikiPageBundle(
      'Mofumofu',
      `{{Infobox_Character|name=Mofumofu}}
Mofumofu is a mascot companion.
[[Category:Characters]]`,
      []
    );
    assert.equal(mofumofu.classification, 'confirmed_non_card');
    assert.equal(mofumofu.nonCardSubtype, 'character');
    assert.equal(mofumofu.suggestedCardTitle, undefined);

    const vJump = classifyWikiPageBundle('V Jump', `'''V Jump''' is a monthly manga magazine. [[Category:Magazines]]`, []);
    assert.equal(vJump.classification, 'confirmed_non_card');
    assert.equal(vJump.nonCardSubtype, 'magazine');

    const anime = classifyWikiPageBundle(
      'Battle Spirits Heroes',
      `'''Battle Spirits Heroes''' is the fourth Battle Spirits anime series. [[Category:Anime]]`,
      []
    );
    assert.equal(anime.classification, 'confirmed_non_card');
    assert.equal(anime.nonCardSubtype, 'anime');

    // D with Hatnote disambiguation pointer
    const castOffWikitext = `''For the card of the same name, see [[Cast Off (Card)]].''
'''Cast Off''' is a keyword ability. [[Category:Keywords]]`;
    assert.equal(extractSuggestedCardTitleFromWikitext(castOffWikitext), 'Cast Off (Card)');
    const castOff = classifyWikiPageBundle('Cast Off', castOffWikitext, []);
    assert.equal(castOff.classification, 'confirmed_non_card');
    assert.equal(castOff.suggestedCardTitle, 'Cast Off (Card)');

    const awaken = classifyWikiPageBundle(
      'Awaken',
      `''For the card, see [[Awaken (Card)]].''
'''Awaken''' is a keyword ability.`,
      []
    );
    assert.equal(awaken.classification, 'confirmed_non_card');
    assert.equal(awaken.suggestedCardTitle, 'Awaken (Card)');

    // E. Uncertain / Ambiguous
    const uncertain = classifyWikiPageBundle('Mysterious Lore Page', 'Some short uncategorized lore paragraph.', []);
    assert.equal(uncertain.classification, 'uncertain_needs_review');

    const emptyRes = classifyWikiPageBundle('Unwritten Card Stub', '', []);
    assert.equal(emptyRes.classification, 'uncertain_needs_review');
  });
});

describe('Catalog Reprocess & Retry Recoverable + Needs Review + Express API', () => {
  it('reconciles set stubs, resolves hatnotes, excludes non-cards cleanly, collapses promo hubs, preserves Tensei Side A/B, and is idempotent', async () => {
    const stateFilePath = path.join(tmpDir, `reprocess-e2e-${Date.now()}.json`);
    const existingCards: BattleSpiritsCard[] = [
      // Existing Awaken card (already in catalog)
      makeCard({
        id: 'bs01-115',
        cardNumber: 'BS01-115',
        name: 'Awaken',
        setCode: 'BS01',
        type: 'Magic',
        wikiTitle: 'Awaken (Card)',
      }),
      // Existing P19-16 promo (tests shortened 19-16 alias reconciliation)
      makeCard({
        id: 'p19-16',
        cardNumber: 'P19-16',
        name: 'Promotional Star',
        setCode: 'P',
        wikiTitle: 'Promotional Star',
      }),
      // Existing BS54-TX04 Side A Tensei card (must NEVER merge with Side B!)
      makeCard({
        id: 'bs54-tx04-side-a',
        cardNumber: 'BS54-TX04',
        name: 'Tensei Chronos A',
        setCode: 'BS54',
        subtypeLabel: 'Side A',
      }),
    ];

    const state = makeEmptyState();
    state.sets = {
      LM14: {
        setCode: 'LM14',
        wikiTitle: 'LM14',
        category: 'Promo',
        name: 'LM14',
        jpName: '',
        productType: 'Promo Set',
        releaseDate: 'All Eras',
        formats: ['Eternal'],
        blockLabel: 'Promo',
        tagline: '',
        featuredCardId: 'lm14-001',
        colors: ['Red'],
        totalCardsInSet: 0,
        wikiUrl: '',
        sources: ['Category:Limited Pack'],
        sourceCollectionType: 'promo_list',
        isNumberOnly: false,
        inBsDatabase: false,
        scanStatus: 'completed',
        lastScanAt: '2026-11-27T00:00:00.000Z',
        lastError: null,
        discoveredCount: 1,
        existingCount: 0,
        missingCount: 1,
        updatedCount: 0,
        uncertainCount: 0,
        duplicateCount: 0,
        incompleteCount: 0,
        missingArtworkCount: 1,
      },
      'PROMO-CARDS-REGULAR-PROMOS': {
        setCode: 'PROMO-CARDS-REGULAR-PROMOS',
        wikiTitle: 'Promo Cards/Regular Promos',
        category: 'Promo',
        name: 'Promo Cards/Regular Promos',
        jpName: '',
        productType: 'Promo Set',
        releaseDate: 'All Eras',
        formats: ['Eternal'],
        blockLabel: 'Promo',
        tagline: '',
        featuredCardId: 'p-001',
        colors: ['Red'],
        totalCardsInSet: 0,
        wikiUrl: '',
        sources: ['Promo'],
        sourceCollectionType: 'promo_list',
        isNumberOnly: false,
        inBsDatabase: false,
        scanStatus: 'completed',
        lastScanAt: '2026-11-27T00:00:00.000Z',
        lastError: null,
        discoveredCount: 1,
        existingCount: 0,
        missingCount: 1,
        updatedCount: 0,
        uncertainCount: 0,
        duplicateCount: 0,
        incompleteCount: 0,
        missingArtworkCount: 1,
      },
      BS54: {
        setCode: 'BS54',
        wikiTitle: 'BS54',
        category: 'Booster',
        name: 'BS54',
        jpName: '',
        productType: 'Booster Set',
        releaseDate: '2020',
        formats: ['Eternal'],
        blockLabel: 'Tensei',
        tagline: '',
        featuredCardId: 'bs54-001',
        colors: ['Red'],
        totalCardsInSet: 0,
        wikiUrl: '',
        sources: ['BS54'],
        sourceCollectionType: 'regular_booster',
        isNumberOnly: false,
        inBsDatabase: true,
        scanStatus: 'completed',
        lastScanAt: '2026-11-27T00:00:00.000Z',
        lastError: null,
        discoveredCount: 1,
        existingCount: 0,
        missingCount: 1,
        updatedCount: 0,
        uncertainCount: 0,
        duplicateCount: 0,
        incompleteCount: 0,
        missingArtworkCount: 1,
      },
      BS72: {
        setCode: 'BS72',
        wikiTitle: 'BS72',
        category: 'Booster',
        name: 'BS72',
        jpName: '',
        productType: 'Booster Set',
        releaseDate: '2025',
        formats: ['Eternal'],
        blockLabel: 'Contract',
        tagline: '',
        featuredCardId: 'bs72-001',
        colors: ['Red'],
        totalCardsInSet: 0,
        wikiUrl: '',
        sources: ['BS72'],
        sourceCollectionType: 'regular_booster',
        isNumberOnly: false,
        inBsDatabase: true,
        scanStatus: 'completed',
        lastScanAt: '2026-11-27T00:00:00.000Z',
        lastError: null,
        discoveredCount: 1,
        existingCount: 0,
        missingCount: 1,
        updatedCount: 0,
        uncertainCount: 0,
        duplicateCount: 0,
        incompleteCount: 0,
        missingArtworkCount: 1,
      },
    };

    state.discoveredCards = {
      // 1. Set page mistakenly imported as 1-card stub
      'LM14::LM14-CAT-01::orig::lm14': {
        discoveryKey: 'LM14::LM14-CAT-01::orig::lm14',
        card: makeCard({
          id: 'lm14-stub',
          cardNumber: 'LM14-CAT-01',
          name: 'LM14',
          setCode: 'LM14',
          wikiTitle: 'LM14',
          needsManualReview: true,
        }),
        sourceSetCode: 'LM14',
        sourceWikiTitle: 'LM14',
        alternateNames: [],
        rawArtworkFile: '',
        hasArtworkHint: false,
        incompleteFields: ['artwork'],
        parseWarnings: [],
        classification: 'missing',
        matchSignals: [],
        matchConfidence: 0,
        metadataDeltas: [],
        approvedForImport: false,
        imported: false,
      },
      // 2. Non-card article Mofumofu
      'LM14::LM14-CAT-02::orig::mofumofu': {
        discoveryKey: 'LM14::LM14-CAT-02::orig::mofumofu',
        card: makeCard({
          id: 'mofumofu-stub',
          cardNumber: 'LM14-CAT-02',
          name: 'Mofumofu',
          setCode: 'LM14',
          wikiTitle: 'Mofumofu',
          needsManualReview: true,
        }),
        sourceSetCode: 'LM14',
        sourceWikiTitle: 'Mofumofu',
        alternateNames: [],
        rawArtworkFile: '',
        hasArtworkHint: false,
        incompleteFields: ['artwork'],
        parseWarnings: [],
        classification: 'missing',
        matchSignals: [],
        matchConfidence: 0,
        metadataDeltas: [],
        approvedForImport: false,
        imported: false,
      },
      // 3. Keyword article with hatnote pointing to Cast Off (Card)
      'BS72::BS72-CAT-CAST::orig::castoff': {
        discoveryKey: 'BS72::BS72-CAT-CAST::orig::castoff',
        card: makeCard({
          id: 'cast-off-stub',
          cardNumber: 'BS72-CAT-CAST',
          name: 'Cast Off',
          setCode: 'BS72',
          wikiTitle: 'Cast Off',
          needsManualReview: true,
        }),
        sourceSetCode: 'BS72',
        sourceWikiTitle: 'Cast Off',
        alternateNames: [],
        rawArtworkFile: '',
        hasArtworkHint: false,
        incompleteFields: ['artwork'],
        parseWarnings: [],
        classification: 'missing',
        matchSignals: [],
        matchConfidence: 0,
        metadataDeltas: [],
        approvedForImport: false,
        imported: false,
      },
      // 4. Shortened promo alias 19-16 inside PROMO-CARDS-REGULAR-PROMOS hub -> reconciles with P19-16
      'PROMO-CARDS-REGULAR-PROMOS::19-16::orig::promo1916': {
        discoveryKey: 'PROMO-CARDS-REGULAR-PROMOS::19-16::orig::promo1916',
        card: makeCard({
          id: 'promo-hub-19-16',
          cardNumber: '19-16',
          name: 'Promotional Star',
          setCode: 'PROMO-CARDS-REGULAR-PROMOS',
          wikiTitle: 'Promotional Star',
        }),
        sourceSetCode: 'PROMO-CARDS-REGULAR-PROMOS',
        sourceWikiTitle: 'Promotional Star',
        alternateNames: [],
        rawArtworkFile: '',
        hasArtworkHint: false,
        incompleteFields: ['artwork'],
        parseWarnings: [],
        classification: 'missing',
        matchSignals: [],
        matchConfidence: 0,
        metadataDeltas: [],
        approvedForImport: false,
        imported: false,
      },
      // 5. Tensei Side B card sharing BS54-TX04 with existing Side A -> must stay distinct & import Side B!
      'BS54::BS54-TX04::orig::tensei-b': {
        discoveryKey: 'BS54::BS54-TX04::orig::tensei-b',
        card: makeCard({
          id: 'bs54-tx04-side-b',
          cardNumber: 'BS54-TX04',
          name: 'Tensei Chronos B',
          setCode: 'BS54',
          wikiTitle: 'Tensei Chronos B',
          subtypeLabel: 'Side B',
        }),
        sourceSetCode: 'BS54',
        sourceWikiTitle: 'Tensei Chronos B',
        alternateNames: [],
        rawArtworkFile: '',
        hasArtworkHint: false,
        incompleteFields: ['artwork'],
        parseWarnings: [],
        classification: 'potential_duplicate',
        matchedExistingId: 'bs54-tx04-side-a',
        matchSignals: ['card_number_match'],
        matchConfidence: 50,
        metadataDeltas: [],
        approvedForImport: false,
        imported: false,
      },
      // 6. Real card with invalid doc ID characters (spaces) -> should normalize ID & import even if offline wikitext empty
      'BS72::BS72-088::orig::badid': {
        discoveryKey: 'BS72::BS72-088::orig::badid',
        card: makeCard({
          id: 'bad doc id with spaces!',
          cardNumber: 'BS72-088',
          name: 'Normalized Flame Knight',
          setCode: 'BS72',
          wikiTitle: 'Normalized Flame Knight',
        }),
        sourceSetCode: 'BS72',
        sourceWikiTitle: 'Normalized Flame Knight',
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
      },
      // 7. Genuinely ambiguous uncertain page -> must remain flagged for review
      'BS72::BS72-CAT-AMB::orig::ambiguous': {
        discoveryKey: 'BS72::BS72-CAT-AMB::orig::ambiguous',
        card: makeCard({
          id: 'ambig-stub',
          cardNumber: 'BS72-CAT-AMB',
          name: 'Mystery Fragment',
          setCode: 'BS72',
          wikiTitle: 'Mystery Fragment',
          needsManualReview: true,
        }),
        sourceSetCode: 'BS72',
        sourceWikiTitle: 'Mystery Fragment',
        alternateNames: [],
        rawArtworkFile: '',
        hasArtworkHint: false,
        incompleteFields: [],
        parseWarnings: [],
        classification: 'uncertain',
        matchSignals: [],
        matchConfidence: 30,
        metadataDeltas: [],
        approvedForImport: false,
        imported: false,
      },
    };

    saveCatalogScanState(state, stateFilePath);

    const wikiFixtures: Record<string, WikiPageBundle> = {
      LM14: {
        wikitext: `'''LM14''' is a limited promotional set.
== Card List ==
* LM14-01 [[Mini Wyvern]]
* LM14-02 [[Mini Golem]]
* 50 card sleeves depicting [[Mofumofu]]
[[Category:Limited Pack]]`,
        pageImages: [],
      },
      'Mini Wyvern': {
        wikitext: `{{CardTableV2
|name=Mini Wyvern
|kanji=ミニワイバーン
|cardnum=LM14-01
|set1=LM14
|color=Red
|cost=2
|effect=[Lv1] +2000 BP.
}}`,
        pageImages: [],
      },
      'Mini Golem': {
        wikitext: `{{CardTableV2
|name=Mini Golem
|kanji=ミニゴーレム
|cardnum=LM14-02
|set1=LM14
|color=Blue
|cost=3
|effect=[Lv1] Crush 1.
}}`,
        pageImages: [],
      },
      Mofumofu: {
        wikitext: `{{Infobox_Character|name=Mofumofu}}
Mofumofu is a mascot companion. [[Category:Characters]]`,
        pageImages: [],
      },
      'Cast Off': {
        wikitext: `''For the card of the same name, see [[Cast Off (Card)]].''
'''Cast Off''' is a keyword ability. [[Category:Keywords]]`,
        pageImages: [],
      },
      'Cast Off (Card)': {
        wikitext: `{{CardTableV2
|name=Cast Off
|kanji=キャストオフ
|cardnum=BS72-090
|set1=BS72
|color=Green
|type=Magic
|cost=4
|effect=[Main] Exhaust 1 Spirit.
}}`,
        pageImages: [],
      },
      'Tensei Chronos B': {
        wikitext: `{{CardTableV2
|name=Tensei Chronos B
|kanji=転醒クロノスB
|cardnum=BS54-TX04
|set1=BS54
|color=Red
|type=Spirit
|cost=7
|side=B
|effect=[When Reborn] Destroy all opposing Spirits.
}}`,
        pageImages: [],
      },
      'Mystery Fragment': {
        wikitext: `An uncategorized lore blurb with no CardTable and no set list.`,
        pageImages: [],
      },
    };

    const deps: CatalogDependencies = {
      stateFilePath,
      existingCardsProvider: () => existingCards,
      batchFetchPagesFn: async (titles) => {
        const out = new Map<string, WikiPageBundle>();
        for (const t of titles) {
          if (wikiFixtures[t]) out.set(t, wikiFixtures[t]);
        }
        return out;
      },
    };

    // Pass 1: Reprocess & Retry Recoverable
    const bkp1 = await createRuntimeCatalogBackup({
      stateFilePath,
      initiatedByUid: 'admin-uid',
      saveToDisk: false,
    });
    const res1 = await reprocessAndRetryCatalogEntries(
      {
        mode: 'recoverable',
        autoImport: true,
        initiatedByUid: 'admin-uid',
        backupId: bkp1.bundle.backupId,
        backupSha256: bkp1.bundle.manifest.payloadSha256,
        requireVerifiedBackup: true,
        verifiedBackupBundle: bkp1.bundle,
      },
      deps
    );

    assert.ok(res1.retrySummary);
    assert.equal(res1.retrySummary.extractedFromSetPagesCount, 1);
    assert.ok(res1.retrySummary.nonCardExcludedCount >= 1);
    // Extracted LM14-01, LM14-02, hatnote Cast Off (BS72-090), Tensei Side B (BS54-TX04), normalized BS72-088
    assert.ok(res1.retrySummary.importedCount >= 4);
    assert.ok(res1.retrySummary.resolvedCount >= 4);

    const saved1 = loadCatalogScanState(stateFilePath);
    // Stub LM14-CAT-01 removed and replaced with child cards
    assert.equal(saved1.discoveredCards['LM14::LM14-CAT-01::orig::lm14'], undefined);
    // Mofumofu excluded from active diagnostics cleanly while preserved for audit
    const mofuEntry = Object.values(saved1.discoveredCards).find((d) => d.sourceWikiTitle === 'Mofumofu');
    assert.ok(mofuEntry);
    assert.equal(mofuEntry.excludedAsNonCard, true);
    assert.equal(mofuEntry.imported, false);
    assert.equal(
      res1.diagnostics.rejectedCards.some((r) => r.wikiTitle === 'Mofumofu' || r.wikiTitle === 'LM14'),
      false
    );
    // Sleeve prose never imported
    assert.equal(
      Object.values(saved1.importedCards).some((c) => /sleeve|mofumofu/i.test(c.name)),
      false
    );
    // PROMO-CARDS-REGULAR-PROMOS collapsed into canonical P hub
    assert.equal(saved1.sets['PROMO-CARDS-REGULAR-PROMOS'], undefined);
    // Side B imported cleanly & Side A never merged
    const importedSideB = Object.values(saved1.importedCards).find((c) => c.cardNumber === 'BS54-TX04');
    assert.ok(importedSideB);
    assert.equal(importedSideB.name, 'Tensei Chronos B');
    assert.equal(importedSideB.id, 'bs54-tx04-side-b');
    // Hatnote Cast Off imported cleanly
    const importedCastOff = Object.values(saved1.importedCards).find((c) => c.cardNumber === 'BS72-090');
    assert.ok(importedCastOff);
    // Bad ID normalized & imported cleanly
    const importedNormalized = Object.values(saved1.importedCards).find((c) => c.cardNumber === 'BS72-088');
    assert.ok(importedNormalized);
    assert.match(importedNormalized.id, /^[a-zA-Z0-9_-]{1,128}$/);
    // Ambiguous page stays flagged in diagnostics!
    assert.equal(
      res1.diagnostics.rejectedCards.some((r) => r.wikiTitle === 'Mystery Fragment'),
      true
    );

    // Pass 2: Idempotent repeat press
    const importedCountAfter1 = Object.keys(saved1.importedCards).length;
    const bkp2 = await createRuntimeCatalogBackup({
      stateFilePath,
      initiatedByUid: 'admin-uid',
      saveToDisk: false,
    });
    const res2 = await reprocessAndRetryCatalogEntries(
      {
        mode: 'recoverable',
        autoImport: true,
        initiatedByUid: 'admin-uid',
        backupId: bkp2.bundle.backupId,
        backupSha256: bkp2.bundle.manifest.payloadSha256,
        requireVerifiedBackup: true,
        verifiedBackupBundle: bkp2.bundle,
      },
      deps
    );
    const saved2 = loadCatalogScanState(stateFilePath);
    assert.equal(Object.keys(saved2.importedCards).length, importedCountAfter1);
    assert.equal(res2.retrySummary?.importedCount, 0);
    assert.equal(res2.retrySummary?.extractedFromSetPagesCount, 0);
  });

  it('supports Needs Review selective re-evaluation with cursor batching and single-entry retry', async () => {
    const stateFilePath = path.join(tmpDir, `needs-review-${Date.now()}.json`);
    const state = makeEmptyState();
    state.sets = {
      BS73: {
        setCode: 'BS73',
        wikiTitle: 'BS73',
        category: 'Booster',
        name: 'BS73',
        jpName: '',
        productType: 'Booster Set',
        releaseDate: '2025',
        formats: ['Standard', 'Eternal'],
        blockLabel: 'Contract',
        tagline: '',
        featuredCardId: 'bs73-001',
        colors: ['White'],
        totalCardsInSet: 0,
        wikiUrl: '',
        sources: ['BS73'],
        sourceCollectionType: 'regular_booster',
        isNumberOnly: false,
        inBsDatabase: true,
        scanStatus: 'completed',
        lastScanAt: '2026-11-27T00:00:00.000Z',
        lastError: null,
        discoveredCount: 3,
        existingCount: 0,
        missingCount: 0,
        updatedCount: 0,
        uncertainCount: 3,
        duplicateCount: 0,
        incompleteCount: 0,
        missingArtworkCount: 3,
      },
    };
    state.discoveredCards = {
      'BS73::BS73-CAT-01::orig::a-resolved': {
        discoveryKey: 'BS73::BS73-CAT-01::orig::a-resolved',
        card: makeCard({
          id: 'bs73-stub-a',
          cardNumber: 'BS73-CAT-01',
          name: 'Verified Star A',
          setCode: 'BS73',
          needsManualReview: true,
        }),
        sourceSetCode: 'BS73',
        sourceWikiTitle: 'Verified Star A',
        alternateNames: [],
        rawArtworkFile: '',
        hasArtworkHint: false,
        incompleteFields: [],
        parseWarnings: [],
        classification: 'uncertain',
        wikiPageType: 'uncertain_needs_review',
        matchSignals: [],
        matchConfidence: 40,
        metadataDeltas: [],
        approvedForImport: false,
        imported: false,
      },
      'BS73::BS73-CAT-02::orig::b-ambiguous': {
        discoveryKey: 'BS73::BS73-CAT-02::orig::b-ambiguous',
        card: makeCard({
          id: 'bs73-stub-b',
          cardNumber: 'BS73-CAT-02',
          name: 'Still Ambiguous B',
          setCode: 'BS73',
          needsManualReview: true,
        }),
        sourceSetCode: 'BS73',
        sourceWikiTitle: 'Still Ambiguous B',
        alternateNames: [],
        rawArtworkFile: '',
        hasArtworkHint: false,
        incompleteFields: [],
        parseWarnings: [],
        classification: 'uncertain',
        wikiPageType: 'uncertain_needs_review',
        matchSignals: [],
        matchConfidence: 30,
        metadataDeltas: [],
        approvedForImport: false,
        imported: false,
      },
      'BS73::BS73-099::orig::c-single': {
        discoveryKey: 'BS73::BS73-099::orig::c-single',
        card: makeCard({
          id: 'bad single id!',
          cardNumber: 'BS73-099',
          name: 'Single Target C',
          setCode: 'BS73',
        }),
        sourceSetCode: 'BS73',
        sourceWikiTitle: 'Single Target C',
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
      },
    };
    saveCatalogScanState(state, stateFilePath);

    const deps: CatalogDependencies = {
      stateFilePath,
      existingCardsProvider: () => [],
      batchFetchPagesFn: async (titles) => {
        const m = new Map<string, WikiPageBundle>();
        if (titles.includes('Verified Star A')) {
          m.set('Verified Star A', {
            wikitext: `{{CardTableV2
|name=Verified Star A
|kanji=認証星A
|cardnum=BS73-055
|set1=BS73
|color=White
|cost=4
|effect=[Lv1] Block attacks.
}}`,
            pageImages: [],
          });
        }
        if (titles.includes('Still Ambiguous B')) {
          m.set('Still Ambiguous B', {
            wikitext: 'Unclear draft notes with no CardTable template.',
            pageImages: [],
          });
        }
        return m;
      },
    };

    // Test single-entry retry only touches c-single
    const bkpSingle = await createRuntimeCatalogBackup({
      stateFilePath,
      initiatedByUid: 'admin-uid',
      saveToDisk: false,
    });
    const singleRes = await reprocessAndRetryCatalogEntries(
      {
        mode: 'single',
        discoveryKey: 'BS73::BS73-099::orig::c-single',
        autoImport: true,
        initiatedByUid: 'admin-uid',
        backupId: bkpSingle.bundle.backupId,
        backupSha256: bkpSingle.bundle.manifest.payloadSha256,
        requireVerifiedBackup: true,
        verifiedBackupBundle: bkpSingle.bundle,
      },
      deps
    );
    assert.equal(singleRes.retrySummary?.importedCount, 1);
    assert.equal(
      singleRes.diagnostics.rejectedCards.some((r) => r.wikiTitle === 'Verified Star A'),
      true
    );

    // Test paginated needs_review (batchSize = 1 -> processes A, yields nextCursor)
    const bkpBatch1 = await createRuntimeCatalogBackup({
      stateFilePath,
      initiatedByUid: 'admin-uid',
      saveToDisk: false,
    });
    const batch1 = await reprocessAndRetryCatalogEntries(
      {
        mode: 'needs_review',
        batchSize: 1,
        autoImport: true,
        initiatedByUid: 'admin-uid',
        backupId: bkpBatch1.bundle.backupId,
        backupSha256: bkpBatch1.bundle.manifest.payloadSha256,
        requireVerifiedBackup: true,
        verifiedBackupBundle: bkpBatch1.bundle,
      },
      deps
    );
    assert.equal(batch1.retrySummary?.remainingBatchCount, 1);
    assert.ok(batch1.retrySummary?.nextCursor);
    assert.equal(batch1.retrySummary?.importedCount, 1);

    const bkpBatch2 = await createRuntimeCatalogBackup({
      stateFilePath,
      initiatedByUid: 'admin-uid',
      saveToDisk: false,
    });
    const batch2 = await reprocessAndRetryCatalogEntries(
      {
        mode: 'needs_review',
        batchSize: 1,
        cursor: batch1.retrySummary!.nextCursor!,
        autoImport: true,
        initiatedByUid: 'admin-uid',
        backupId: bkpBatch2.bundle.backupId,
        backupSha256: bkpBatch2.bundle.manifest.payloadSha256,
        requireVerifiedBackup: true,
        verifiedBackupBundle: bkpBatch2.bundle,
      },
      deps
    );
    assert.equal(batch2.retrySummary?.remainingBatchCount, 0);
    assert.equal(batch2.retrySummary?.importedCount, 0);
    assert.equal(
      batch2.diagnostics.rejectedCards.some((r) => r.wikiTitle === 'Still Ambiguous B'),
      true
    );
  });

  it('enforces fail-closed auth (401/403) and returns synchronized diagnostics across POST /reprocess and GET /status', async () => {
    const stateFilePath = path.join(tmpDir, `http-test-${Date.now()}.json`);
    const state = makeEmptyState();
    state.discoveredCards = {
      'BS72::BS72-077::orig::http-card': {
        discoveryKey: 'BS72::BS72-077::orig::http-card',
        card: makeCard({
          id: 'bad http id!',
          cardNumber: 'BS72-077',
          name: 'HTTP Retry Phoenix',
          setCode: 'BS72',
        }),
        sourceSetCode: 'BS72',
        sourceWikiTitle: 'HTTP Retry Phoenix',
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
      },
    };
    saveCatalogScanState(state, stateFilePath);

    const requireAdmin = createRequireAdminMiddleware({
      verifyToken: async (token) => {
        if (token === 'valid-admin-token') {
          return {
            uid: 'admin-uid',
            email: 'farhana.jn2000@gmail.com',
            emailVerified: true,
            isAnonymous: false,
            claims: { admin: true },
          };
        }
        return {
          uid: 'user-uid',
          email: 'player@example.com',
          emailVerified: true,
          isAnonymous: false,
          claims: {},
        };
      },
      checkFirestoreAdminRecord: async () => false,
    });

    const deps: CatalogDependencies = {
      stateFilePath,
      existingCardsProvider: () => [],
      batchFetchPagesFn: async () => new Map(),
    };

    const app = express();
    app.use(express.json());
    app.use('/api/admin', requireAdmin);
    app.get('/api/admin/catalog/status', (_req, res) => {
      res.json(getCatalogDashboardSnapshot({}, deps));
    });
    app.post('/api/admin/catalog/reprocess', async (req, res) => {
      const bkp = await createRuntimeCatalogBackup({
        stateFilePath,
        initiatedByUid: 'admin-uid',
        saveToDisk: false,
      });
      const result = await reprocessAndRetryCatalogEntries(
        {
          mode: req.body?.mode,
          discoveryKey: req.body?.discoveryKey,
          discoveryKeys: req.body?.discoveryKeys,
          setCodes: req.body?.setCodes,
          batchSize: req.body?.batchSize,
          cursor: req.body?.cursor,
          autoImport: req.body?.autoImport !== false,
          rehydrateSynthetic: req.body?.rehydrateSynthetic !== false,
          initiatedByUid: 'admin-uid',
          backupId: bkp.bundle.backupId,
          backupSha256: bkp.bundle.manifest.payloadSha256,
          requireVerifiedBackup: true,
          verifiedBackupBundle: bkp.bundle,
        },
        deps
      );
      res.json(result);
    });

    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      // Unauthenticated -> 401
      const unauthRes = await fetch(`${baseUrl}/api/admin/catalog/status`);
      assert.equal(unauthRes.status, 401);

      // Non-admin -> 403
      const forbiddenRes = await fetch(`${baseUrl}/api/admin/catalog/reprocess`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer regular-user-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mode: 'recoverable' }),
      });
      assert.equal(forbiddenRes.status, 403);

      // Admin POST /reprocess -> 200 with honest metrics & empty diagnostics
      const reprocessRes = await fetch(`${baseUrl}/api/admin/catalog/reprocess`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer valid-admin-token',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ mode: 'recoverable', batchSize: 100 }),
      });
      assert.equal(reprocessRes.status, 200);
      const reprocessJson = (await reprocessRes.json()) as {
        retrySummary?: { importedCount: number; resolvedCount: number; stillRecoverableCount: number };
        diagnostics?: { rejectedCards: unknown[]; lastRetrySummary?: { importedCount: number } };
      };
      assert.equal(reprocessJson.retrySummary?.importedCount, 1);
      assert.equal(reprocessJson.retrySummary?.resolvedCount, 1);
      assert.equal(reprocessJson.diagnostics?.rejectedCards.length, 0);

      // Admin GET /status matches post-retry state
      const statusRes = await fetch(`${baseUrl}/api/admin/catalog/status`, {
        headers: { Authorization: 'Bearer valid-admin-token' },
      });
      assert.equal(statusRes.status, 200);
      const statusJson = (await statusRes.json()) as {
        diagnostics?: { rejectedCards: unknown[]; lastRetrySummary?: { importedCount: number } };
      };
      assert.equal(statusJson.diagnostics?.rejectedCards.length, 0);
      assert.equal(statusJson.diagnostics?.lastRetrySummary?.importedCount, 1);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});
