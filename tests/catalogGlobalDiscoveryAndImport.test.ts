import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type { BattleSpiritsCard } from '../src/types/card.ts';
import {
  compareCatalogWithWiki,
  discoverAllWikiCardsGlobal,
  discoverAllWikiSets,
  executeCatalogImport,
  getCatalogOverview,
  loadCatalogScanState,
  normalizeSetCode,
  recordCloudSyncFailureStats,
  resetCachedStateForTests,
  sanitizeCatalogDocumentId,
  validateCatalogImport,
  type CatalogDependencies,
} from '../server/catalogSyncService.ts';
import { createRuntimeCatalogBackup } from '../server/catalogBackupRollbackService.ts';
import {
  batchFetchWikiPages,
  getWikiRequestStats,
  hydrateCardFromWikitext,
  parseSetTableRows,
  resetWikiRequestStats,
  type WikiPageBundle,
} from '../server/wikiService.ts';
import { createRequireAdminMiddleware } from '../server/middleware/adminAuth.ts';
import { mergeCardsIntoMap } from '../src/App.tsx';
import { consolidateCatalogCards } from '../src/utils/reprintConsolidation.ts';
import {
  filterConsolidatedCatalogCards,
  INITIAL_FILTER_STATE,
} from '../src/utils/cardFilterNormalization.ts';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsdatabase-global-test-'));

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeBaseCard(overrides: Partial<BattleSpiritsCard> = {}): BattleSpiritsCard {
  return {
    id: 'bs01-bs01-001',
    cardNumber: 'BS01-001',
    name: 'Drake Knight',
    jpName: '龍騎士',
    color: 'Red',
    type: 'Spirit',
    rarity: 'C',
    setCode: 'BS01',
    setName: 'BS01',
    formats: ['Eternal'],
    blockIcon: 'BS',
    restriction: 'Unlimited',
    isRevival: false,
    cost: 3,
    reduction: { Red: 1 },
    symbols: { Red: 1 },
    families: ['Terra Dragon'],
    effects: [{ timing: 'Lv1', text: 'Gain +1000 BP.' }],
    keywords: [],
    flavorText: '',
    illustrator: '',
    artworkImage: '',
    artVariant: 'dragon',
    wikiTitle: 'Drake Knight',
    wikiUrl: 'https://battle-spirits.fandom.com/wiki/Drake_Knight',
    isWikiLoaded: true,
    rulings: [],
    ...overrides,
  };
}

describe('Complete Wiki Catalog Global Discovery, Reconciliation & Batched Import', () => {
  it('completes MediaWiki continue pagination in batchFetchWikiPages (rvcontinue + imcontinue) and tracks HTTP 429/5xx retries & failures', async () => {
    const origFetch = globalThis.fetch;
    resetWikiRequestStats();
    let batchRound = 0;
    let retryTestAttempts = 0;

    try {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const parsed = new URL(urlStr);
        const titles = parsed.searchParams.get('titles') || '';

        if (titles.includes('Retry_429_Page')) {
          retryTestAttempts++;
          if (retryTestAttempts <= 2) {
            return new Response('Too Many Requests', {
              status: 429,
              headers: { 'retry-after': '0' },
            });
          }
          return new Response(
            JSON.stringify({
              query: {
                pages: {
                  '555': {
                    title: 'Retry_429_Page',
                    revisions: [{ slots: { main: { '*': '{{CardTable3|name=Retry Phoenix|cardnum=BS79-001|set1=BS79|color=Red}}' } } }],
                    images: [{ title: 'File:BS79-001.png' }],
                  },
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }

        if (titles.includes('Always_Fail_503')) {
          return new Response('Service Unavailable', { status: 503 });
        }

        // Paginated batchFetchWikiPages simulation across 3 rounds
        batchRound++;
        const rvCont = parsed.searchParams.get('rvcontinue');
        const imCont = parsed.searchParams.get('imcontinue');

        if (!rvCont && !imCont) {
          return new Response(
            JSON.stringify({
              continue: { imcontinue: 'img-page-2', continue: 'rv|images||' },
              query: {
                pages: {
                  '10': {
                    title: 'Paginated Card A',
                    revisions: [{ slots: { main: { '*': '{{CardTable3|name=Paginated Card A|cardnum=BS70-010}}' } } }],
                    images: [{ title: 'File:BS70-010_part1.png' }],
                  },
                  '11': {
                    title: 'Paginated Card B',
                  },
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }

        if (imCont === 'img-page-2') {
          return new Response(
            JSON.stringify({
              continue: { rvcontinue: 'rev-page-3', continue: 'rv|images||' },
              query: {
                pages: {
                  '10': {
                    title: 'Paginated Card A',
                    images: [{ title: 'File:BS70-010_part1.png' }, { title: 'File:BS70-010_part2.png' }],
                  },
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }

        return new Response(
          JSON.stringify({
            batchcomplete: '',
            query: {
              pages: {
                '11': {
                  title: 'Paginated Card B',
                  revisions: [{ slots: { main: { '*': '{{CardTable3|name=Paginated Card B|cardnum=BS70-011}}' } } }],
                  images: [{ title: 'File:BS70-011.png' }],
                },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }) as typeof fetch;

      const uniqueA = `Paginated Card A ${Date.now()}`;
      const uniqueB = `Paginated Card B ${Date.now()}`;

      // Override titles dynamically in response so normMap/direct matching works cleanly
      const origInnerFetch = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const res = await origInnerFetch(input);
        const text = await res.text();
        const rewritten = text
          .replace(/"Paginated Card A"/g, JSON.stringify(uniqueA))
          .replace(/"Paginated Card B"/g, JSON.stringify(uniqueB));
        return new Response(rewritten, { status: res.status, headers: res.headers });
      }) as typeof fetch;

      const bundles = await batchFetchWikiPages([uniqueA, uniqueB]);
      assert.equal(batchRound, 3, 'Follows all MediaWiki imcontinue and rvcontinue pages until batchcomplete');

      const bundleA = bundles.get(uniqueA);
      const bundleB = bundles.get(uniqueB);
      assert.ok(bundleA?.wikitext.includes('BS70-010'));
      assert.deepEqual(
        bundleA?.pageImages,
        ['File:BS70-010_part1.png', 'File:BS70-010_part2.png'],
        'Merges and deduplicates images across continuation rounds'
      );
      assert.ok(bundleB?.wikitext.includes('BS70-011'), 'Captures Card B revision loaded only in round 3');

      // Test HTTP 429 retry recovery
      const retryBundles = await batchFetchWikiPages(['Retry_429_Page']);
      assert.equal(retryTestAttempts, 3);
      assert.ok(retryBundles.get('Retry_429_Page')?.wikitext.includes('BS79-001'));
      assert.ok(getWikiRequestStats().retriedRequests >= 2);

      // Test persistent 503 failure increments failedRequests stats
      const beforeFailures = getWikiRequestStats().failedRequests;
      await batchFetchWikiPages(['Always_Fail_503']);
      const statsAfter = getWikiRequestStats();
      assert.ok(statsAfter.failedRequests > beforeFailures);
      assert.ok(statsAfter.lastError?.includes('503'));
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('discovers sets across Category:Cards by set subcategories and runs global CardTable discovery with continue checkpoints & resume', async () => {
    const stateFilePath = path.join(tmpDir, `global-disc-${Date.now()}.json`);
    resetCachedStateForTests(stateFilePath);

    const cardWikitext: Record<string, WikiPageBundle> = {
      // Incomplete valid card from CardTable3 (missing cost, illustrator, effects, artworkImage) -> MUST NOT be falsely rejected or fabricated
      'Unknown Promo Star': {
        wikitext: `{{CardTable3
|name=Unknown Promo Star
|kanji=未知のプロモ星
|cardnum=PX29-01
|color=Yellow
|type=Spirit
}}`,
        pageImages: [],
      },
      // CardTable2 card using |illust= field and Multi-block (Original + Revival)
      'Leo Dragon Emperor': {
        wikitext: `{{CardTable2
|name=Leo Dragon Emperor
|kanji=獅龍皇
|cardnum=BS70-015
|set1=BS70
|color=Red
|cost=5
|type=Spirit
|illust=Kazama Raita
|effect=[Lv1-Lv2] Destroy 1 Spirit.
}}
==Revival==
{{CardTable3
|name=Leo Dragon Emperor (Revival)
|kanji=獅龍皇（リバイバル）
|cardnum=BS70-015
|set1=BS70
|color=Red
|cost=5
|type=Spirit
|effect=[Lv1-Lv2] Destroy 2 Spirits.
}}`,
        pageImages: ['File:BS70-015.png'],
      },
      // Tensei Side A linking Side B via {{Reborn|...|Partner}}
      'Sky Knight Alpha': {
        wikitext: `{{CardTable3
|name=Sky Knight Alpha
|kanji=空騎士アルファ
|cardnum=BS56-TX03(A)
|set1=BS56
|color=White
|cost=4
|type=Spirit
|effect=[Lv1] Draw 1 card.
}}
{{Reborn|6|Sky Knight Omega}}`,
        pageImages: ['File:BS56-TX03A.png'],
      },
      // Tensei Side B tagged by {{Reborn|...}} without (B) in cardnum
      'Sky Knight Omega': {
        wikitext: `{{CardTable3
|name=Sky Knight Omega
|kanji=空騎士オメガ
|cardnum=BS56-TX03
|set1=BS56
|color=White
|cost=7
|type=Spirit
|effect=[When Reborn] Refresh this Spirit.
}}
{{Reborn|6|Sky Knight Alpha}}`,
        pageImages: ['File:BS56-TX03B.png'],
      },
      // Valid card that had an uncertain page classification earlier but carries a real cardnum
      'Partial Legacy Card': {
        wikitext: `{{CardTable
|name=Partial Legacy Card
|kanji=旧カード
|cardnum=BS23-088
|set1=BS 23
|color=Blue
}}`,
        pageImages: [],
      },
      // Non-card article in CardTable stream -> MUST be excluded cleanly
      'Anime Episode 1': {
        wikitext: `'''Anime Episode 1''' is an episode of Battle Spirits. [[Category:Anime]]`,
        pageImages: [],
      },
    };

    const deps: CatalogDependencies = {
      stateFilePath,
      existingCardsProvider: () => [
        makeBaseCard({
          id: 'bs01-001',
          cardNumber: 'BS01-001',
          name: 'Drake Knight',
          setCode: 'BS01',
        }),
      ],
      fetchWikiJsonFn: async (params) => {
        if (params.list === 'categorymembers') {
          const title = String(params.cmtitle || '');
          const cont = String(params.cmcontinue || '');
          if (title === 'Category:Cards by set' && !cont) {
            return {
              query: {
                categorymembers: [
                  { ns: 14, title: 'Category:Sub Booster Sets' },
                  { ns: 0, title: 'BS79' },
                ],
              },
            };
          }
          if (title === 'Category:Sub Booster Sets' && !cont) {
            return {
              query: {
                categorymembers: [{ ns: 0, title: 'BS 70' }],
              },
            };
          }
          if (title === 'Category:Revival Cards' && !cont) {
            return {
              query: {
                categorymembers: [{ title: 'Partial Legacy Card' }],
              },
            };
          }
          if (title === 'Category:Magic' && !cont) {
            return {
              query: {
                categorymembers: [{ title: 'Anime Episode 1' }],
              },
            };
          }
          return { query: { categorymembers: [] } };
        }
        if (params.list === 'embeddedin') {
          const target = String(params.eititle || '');
          const cont = String(params.eicontinue || '');
          if (target === 'Template:CardTable3') {
            if (!cont) {
              return {
                continue: { eicontinue: 'ct3-page2' },
                query: {
                  embeddedin: [{ title: 'Unknown Promo Star' }],
                },
              };
            }
            if (cont === 'ct3-page2') {
              return {
                query: {
                  embeddedin: [{ title: 'Sky Knight Alpha' }],
                },
              };
            }
          }
          if (target === 'Template:CardTable2' && !cont) {
            return {
              query: {
                embeddedin: [{ title: 'Leo Dragon Emperor' }],
              },
            };
          }
          if (target === 'Template:CardTable' && !cont) {
            return {
              query: {
                embeddedin: [{ title: 'Partial Legacy Card' }],
              },
            };
          }
          return { query: { embeddedin: [] } };
        }
        if (params.prop === 'revisions') {
          const t = String(params.titles || '');
          if (t === 'Card Sets') {
            return { query: { pages: { '1': { title: 'Card Sets', revisions: [{ slots: { main: { '*': '* [[BS01]]' } } }] } } } };
          }
          if (t === 'BS79' || t === 'BS 70' || t === 'BS70') {
            return {
              query: {
                pages: {
                  '2': {
                    title: t,
                    revisions: [
                      {
                        slots: {
                          main: {
                            '*': `{| align="center" border="1"\n| style="text-align:center;" |'''Number'''| style="text-align:center;" |'''Name'''| style="text-align:center;" |'''Color'''| style="text-align:center;" |'''Type'''\n|-\n|BS70-001|[[Flame Vanguard]]|{{Red}}|Spirit\n|}`,
                          },
                        },
                      },
                    ],
                  },
                },
              },
            };
          }
          return { query: { pages: { '-1': { title: t, missing: '' } } } };
        }
        return { query: {} };
      },
      batchFetchPagesFn: async (titles) => {
        const out = new Map<string, WikiPageBundle>();
        for (const t of titles) {
          if (cardWikitext[t]) out.set(t, cardWikitext[t]);
        }
        return out;
      },
    };

    // 1. Verify Category:Cards by set subcategory discovery (BS 70 normalized to BS70 + BS79)
    const setDisc = await discoverAllWikiSets(deps);
    assert.ok(setDisc.sets.some((s) => s.setCode === 'BS70'), 'Discovers BS 70 from subcategory of Category:Cards by set');
    assert.ok(setDisc.sets.some((s) => s.setCode === 'BS79'), 'Discovers BS79 from Category:Cards by set');

    // 2. Verify pipe-delimited header table parsing in parseSetTableRows
    const pipeParsed = parseSetTableRows(
      `{| align="center" border="1"\n| style="text-align:center;" |'''Number'''| style="text-align:center;" |'''Name'''| style="text-align:center;" |'''Color'''| style="text-align:center;" |'''Type'''\n|-\n|BS70-001|[[Flame Vanguard]]|{{Red}}|Spirit\n|}`,
      setDisc.sets.find((s) => s.setCode === 'BS70')!
    );
    assert.equal(pipeParsed.length, 1);
    assert.equal(pipeParsed[0].cardNumber, 'BS70-001');
    assert.equal(pipeParsed[0].name, 'Flame Vanguard');
    assert.equal(pipeParsed[0].color, 'Red');

    // 3. Interrupted resumable global discovery (batchSize=2 per step)
    const step1 = await discoverAllWikiCardsGlobal({ batchSize: 2 }, deps);
    assert.equal(step1.processedTitles, 2);
    assert.equal(step1.completed, false, 'Stops cleanly mid-stream with saved continue checkpoint');

    // Run until global discovery completes
    let safety = 0;
    let lastStep = step1;
    while (!lastStep.completed && safety < 10) {
      safety++;
      lastStep = await discoverAllWikiCardsGlobal({ batchSize: 3 }, deps);
    }
    assert.equal(lastStep.completed, true, 'Exhausts all global CardTable and Category streams');
    assert.ok(lastStep.overview.lastSuccessfulReconciliationAt, 'Records lastSuccessfulReconciliationAt');

    const cmp = compareCatalogWithWiki(deps);
    // Check unfamiliar set code PX29 auto-created and PX29-01 discovered cleanly
    const px29 = cmp.entries.find((e) => e.card.cardNumber === 'PX29-01');
    assert.ok(px29, 'Discovers PX29-01 from Template:CardTable3 continue stream');
    assert.equal(px29.card.setCode, 'PX29');
    assert.equal(px29.classification, 'missing');
    // Anti-fabrication: missing cost/illustrator/effects remain empty/default, NOT invented!
    assert.equal(px29.card.illustrator, '');
    assert.equal(px29.card.effects.length, 0);
    assert.equal(px29.card.rarity, 'C');

    // Check CardTable2 |illust= fallback AND Original + Revival multi-block extraction
    const leoOrig = cmp.entries.find((e) => e.card.cardNumber === 'BS70-015' && !e.card.isRevival);
    const leoRev = cmp.entries.find((e) => e.card.cardNumber === 'BS70-015' && e.card.isRevival);
    assert.ok(leoOrig && leoRev, 'Both Original and Revival variants extracted cleanly from single Wiki page');
    assert.equal(leoOrig.card.illustrator, 'Kazama Raita', 'Extracts |illust= alias on CardTable2');

    // Check {{Reborn|...|Partner}} enqueued Side B automatically & preserved distinct Side A / Side B entries
    const sideA = cmp.entries.find((e) => e.card.cardNumber === 'BS56-TX03(A)');
    const sideB = cmp.entries.find((e) => e.card.name === 'Sky Knight Omega');
    assert.ok(sideA && sideB, 'Both Side A and Side B discovered via {{Reborn}} partner link');
    assert.ok(sideB.card.subtypeLabel?.includes('Side B'), 'Tags Side B automatically from {{Reborn}}');

    // Check alias set normalization (BS 23 -> BS23) on CardTable block
    const bs23 = cmp.entries.find((e) => e.card.cardNumber === 'BS23-088');
    assert.equal(bs23?.card.setCode, normalizeSetCode('BS 23'));
    assert.equal(bs23?.classification, 'missing');

    // Non-card Anime Episode 1 must NEVER appear in discovered importable entries
    assert.equal(cmp.entries.some((e) => e.card.name === 'Anime Episode 1'), false);

    // Incomplete valid cards must NOT be falsely rejected in validateCatalogImport
    const validation = validateCatalogImport({}, deps);
    assert.equal(validation.rejectedCards.length, 0, 'Zero false rejections for incomplete valid cards or unfamiliar set PX29');
    assert.ok(validation.willAddCards >= 6);

    // 4. Resumable Batched Import (batchSize=2 with cursor) + strict idempotency
    const bkp1 = await createRuntimeCatalogBackup({
      stateFilePath,
      initiatedByUid: 'admin-1',
      saveToDisk: false,
    });
    const batch1 = executeCatalogImport(
      {
        batchSize: 2,
        initiatedByUid: 'admin-1',
        backupId: bkp1.bundle.backupId,
        backupSha256: bkp1.bundle.manifest.payloadSha256,
        requireVerifiedBackup: true,
        verifiedBackupBundle: bkp1.bundle,
      },
      deps
    );
    assert.equal(batch1.processedInBatch, 2);
    assert.ok(batch1.remainingToImport > 0);
    assert.equal(typeof batch1.nextCursor, 'string');
    assert.ok(batch1.nextCursor && batch1.nextCursor.length > 0);

    const bkp2 = await createRuntimeCatalogBackup({
      stateFilePath,
      initiatedByUid: 'admin-1',
      saveToDisk: false,
    });
    const batch2 = executeCatalogImport(
      {
        batchSize: 10,
        cursor: batch1.nextCursor ?? undefined,
        initiatedByUid: 'admin-1',
        backupId: bkp2.bundle.backupId,
        backupSha256: bkp2.bundle.manifest.payloadSha256,
        requireVerifiedBackup: true,
        verifiedBackupBundle: bkp2.bundle,
      },
      deps
    );
    assert.equal(batch2.remainingToImport, 0);
    assert.equal(batch2.nextCursor, null);

    // Idempotent repeat execution adds 0 duplicates
    const bkp3 = await createRuntimeCatalogBackup({
      stateFilePath,
      initiatedByUid: 'admin-1',
      saveToDisk: false,
    });
    const idempotentRepeat = executeCatalogImport(
      {
        batchSize: 50,
        initiatedByUid: 'admin-1',
        backupId: bkp3.bundle.backupId,
        backupSha256: bkp3.bundle.manifest.payloadSha256,
        requireVerifiedBackup: true,
        verifiedBackupBundle: bkp3.bundle,
      },
      deps
    );
    assert.equal(idempotentRepeat.addedCardsCount, 0);
    assert.equal(idempotentRepeat.totalEligible, 0);

    // 5. Coverage stays incomplete while scanned sets remain pending, and Firestore write failures track cleanly
    recordCloudSyncFailureStats(4, deps);
    const overview = getCatalogOverview(deps);
    assert.equal(overview.failedFirestoreWritesCount, 4);
    assert.equal(overview.remainingToImportCount, 0);
    assert.ok(overview.totalUniqueCardsDiscovered >= 6);
    // Unscanned sets (e.g. BS79) still pending -> coverageComplete MUST remain false
    assert.equal(overview.coverageComplete, false);
  });

  it('keeps newly imported incomplete cards, JP names, unfamiliar sets, reprints, and Tensei Side A/B immediately searchable & filterable', () => {
    const importedCards: BattleSpiritsCard[] = [
      makeBaseCard({
        id: sanitizeCatalogDocumentId('px29-px29-01'),
        cardNumber: 'PX29-01',
        name: 'Unknown Promo Star',
        jpName: '未知のプロモ星',
        setCode: 'PX29',
        setName: 'PX29',
        color: 'Yellow',
        type: 'Spirit',
        cost: Number.NaN as unknown as number,
        families: [],
        effects: [],
        illustrator: '',
        artworkImage: '',
        isWikiLoaded: true,
      }),
      makeBaseCard({
        id: '26rbs01-26rbs01-012',
        cardNumber: '26RBS01-012',
        name: '創界神ストライク',
        jpName: '創界神ストライク',
        setCode: '26RBS01',
        setName: '26RBS01',
        color: 'White',
        type: 'Nexus',
        cost: 2,
        families: ['Grandwalker'],
        effects: [],
      }),
      makeBaseCard({
        id: 'bs56-bs56-tx03-a',
        cardNumber: 'BS56-TX03(A)',
        name: 'Sky Knight Alpha',
        setCode: 'BS56',
        color: 'White',
        cost: 4,
        subtypeLabel: 'Side A',
      }),
      makeBaseCard({
        id: 'bs56-bs56-tx03-b',
        cardNumber: 'BS56-TX03',
        name: 'Sky Knight Omega',
        setCode: 'BS56',
        color: 'White',
        cost: 7,
        subtypeLabel: 'Side B',
      }),
    ];

    const baselineMap = mergeCardsIntoMap({}, [
      makeBaseCard({
        id: 'bs01-bs01-001',
        cardNumber: 'BS01-001',
        name: 'Drake Knight',
        setCode: 'BS01',
      }),
    ]).next;

    const mergedMap = mergeCardsIntoMap(baselineMap, importedCards, {
      preserveSetCode: true,
    }).next;

    const catalogList = Object.values(mergedMap);
    assert.equal(catalogList.length, 5, 'All imported cards + Side A/B + baseline preserved cleanly');

    const consolidated = consolidateCatalogCards(catalogList);

    // Search by newly imported JP name
    const jpMatch = filterConsolidatedCatalogCards(consolidated, {
      ...INITIAL_FILTER_STATE,
      search: '創界神ストライク',
    });
    assert.equal(jpMatch.cards.length, 1);
    assert.equal(jpMatch.cards[0].cardNumber, '26RBS01-012');

    // Search & Set filter for unfamiliar incomplete card PX29-01 (even with NaN cost & empty families/effects)
    const setFilterMatch = filterConsolidatedCatalogCards(consolidated, {
      ...INITIAL_FILTER_STATE,
      setCode: 'PX29',
      color: 'Yellow',
    });
    assert.equal(setFilterMatch.cards.length, 1);
    assert.equal(setFilterMatch.cards[0].name, 'Unknown Promo Star');

    // Search for Tensei Side B links back to paired entry cleanly
    const sideBMatch = filterConsolidatedCatalogCards(consolidated, {
      ...INITIAL_FILTER_STATE,
      search: 'Sky Knight Omega',
    });
    assert.equal(sideBMatch.cards.length, 1);
    assert.equal(sideBMatch.cards[0].name, 'Sky Knight Omega');
  });

  it('enforces fail-closed RBAC (401/403) and exposes discover-cards, batched import, and cloud-sync-report admin endpoints', async () => {
    const stateFilePath = path.join(tmpDir, `api-rbac-${Date.now()}.json`);
    resetCachedStateForTests(stateFilePath);

    const deps: CatalogDependencies = {
      stateFilePath,
      existingCardsProvider: () => [],
      fetchWikiJsonFn: async (params) => {
        if (params.list === 'embeddedin' && params.eititle === 'Template:CardTable3' && !params.eicontinue) {
          return { query: { embeddedin: [{ title: 'RBAC Phoenix' }] } };
        }
        return { query: { embeddedin: [], categorymembers: [] } };
      },
      batchFetchPagesFn: async (titles) => {
        const m = new Map<string, WikiPageBundle>();
        if (titles.includes('RBAC Phoenix')) {
          m.set('RBAC Phoenix', {
            wikitext: '{{CardTable3|name=RBAC Phoenix|cardnum=BS80-001|set1=BS80|color=Red|cost=3}}',
            pageImages: [],
          });
        }
        return m;
      },
    };

    const requireAdmin = createRequireAdminMiddleware({
      verifyToken: async (token) => {
        if (token === 'admin-token') {
          return {
            uid: 'admin-1',
            email: 'farhana.jn2000@gmail.com',
            emailVerified: true,
            isAnonymous: false,
            claims: { admin: true },
          };
        }
        return {
          uid: 'user-1',
          email: 'user@example.com',
          emailVerified: true,
          isAnonymous: false,
          claims: {},
        };
      },
      checkFirestoreAdminRecord: async () => false,
    });

    const app = express();
    app.use(express.json());
    app.use('/api/admin', requireAdmin);
    app.post('/api/admin/catalog/discover-cards', async (req, res) => {
      const result = await discoverAllWikiCardsGlobal(
        { batchSize: req.body?.batchSize, resetCheckpoint: Boolean(req.body?.resetCheckpoint) },
        deps
      );
      res.json(result);
    });
    app.post('/api/admin/catalog/import', async (req, res) => {
      const backup = await createRuntimeCatalogBackup({
        stateFilePath,
        initiatedByUid: 'admin-1',
        saveToDisk: false,
      });
      const result = executeCatalogImport(
        {
          batchSize: req.body?.batchSize,
          cursor: req.body?.cursor,
          initiatedByUid: 'admin-1',
          backupId: backup.bundle.backupId,
          backupSha256: backup.bundle.manifest.payloadSha256,
          requireVerifiedBackup: true,
          verifiedBackupBundle: backup.bundle,
        },
        deps
      );
      res.json(result);
    });
    app.post('/api/admin/catalog/cloud-sync-report', (req, res) => {
      const overview = recordCloudSyncFailureStats(Number(req.body?.failedWritesCount || 0), deps);
      res.json({ overview });
    });

    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });

    try {
      const addr = server.address();
      assert.ok(addr && typeof addr === 'object');
      const base = `http://127.0.0.1:${addr.port}`;

      // 401 unauthenticated
      const unauth = await fetch(`${base}/api/admin/catalog/discover-cards`, { method: 'POST' });
      assert.equal(unauth.status, 401);

      // 403 non-admin
      const nonAdmin = await fetch(`${base}/api/admin/catalog/discover-cards`, {
        method: 'POST',
        headers: { Authorization: 'Bearer user-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchSize: 10 }),
      });
      assert.equal(nonAdmin.status, 403);

      // 200 admin discover-cards
      const discRes = await fetch(`${base}/api/admin/catalog/discover-cards`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchSize: 20 }),
      });
      assert.equal(discRes.status, 200);
      const discJson = (await discRes.json()) as { newlyDiscoveredCards: number };
      assert.equal(discJson.newlyDiscoveredCards, 1);

      // 200 admin batched import
      const impRes = await fetch(`${base}/api/admin/catalog/import`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchSize: 10, cursor: 0 }),
      });
      assert.equal(impRes.status, 200);
      const impJson = (await impRes.json()) as { addedCardsCount: number; remainingToImport: number };
      assert.equal(impJson.addedCardsCount, 1);
      assert.equal(impJson.remainingToImport, 0);

      // 200 admin cloud-sync-report
      const reportRes = await fetch(`${base}/api/admin/catalog/cloud-sync-report`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ failedWritesCount: 2 }),
      });
      assert.equal(reportRes.status, 200);
      const reportJson = (await reportRes.json()) as { overview: { failedFirestoreWritesCount: number } };
      assert.equal(reportJson.overview.failedFirestoreWritesCount, 2);

      const saved = loadCatalogScanState(stateFilePath);
      assert.equal(saved.failedFirestoreWritesCount, 2);
      assert.ok(Object.values(saved.importedCards).some((c) => c.cardNumber === 'BS80-001'));
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});
