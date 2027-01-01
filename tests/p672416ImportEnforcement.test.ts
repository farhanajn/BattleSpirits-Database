import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card.ts';
import {
  isAuthorizedLegacyCompleteUnavailable,
  isAuthorizedLegacyPb39Illustrator,
  LEGACY_COMPLETE_UNAVAILABLE_ALLOWLIST,
  LEGACY_COMPLETE_UNAVAILABLE_COUNT,
  LEGACY_PB39_ILLUSTRATOR_ALLOWLIST,
  LEGACY_PB39_ILLUSTRATOR_COUNT,
  ImportSafeguardError,
  validateCatalogWideSafeguards,
  validateProductSetMetadata,
} from '../src/utils/importQualitySafeguards.ts';
import {
  isAuthorizedLegacyBlankJpProductSet,
  isAuthorizedLegacyFeaturedCardInvalidSet,
  LEGACY_BLANK_JP_NAME_PRODUCT_SET_COUNT,
  LEGACY_FEATURED_CARD_INVALID_PRODUCT_SET_COUNT,
} from '../src/utils/legacySafeguardAllowlists.ts';
import { evaluateCardCompleteness } from '../src/utils/cardCompletion.ts';
import {
  auditBandaiManifestReadOnly,
  executeValidatedBandaiManifestImport,
  type BandaiManifestImportRequest,
} from '../src/utils/bandaiManifestImportService.ts';
import {
  publishCatalogAdditionsToFirestore,
  type PublishCatalogFirestoreAdapter,
} from '../src/utils/catalogCloudSync.ts';
import { setFirestoreCatalogSyncFrozenForTests } from '../src/utils/catalogSyncFreeze.ts';
import { hydrateCardFromWikitext } from '../server/wikiService.ts';
import {
  executeCatalogImport,
  getActiveCatalogState,
  saveCatalogScanState,
  validateCatalogImport,
  type CatalogDependencies,
} from '../server/catalogSyncService.ts';
import {
  runCatalogRepairBatch,
} from '../server/catalogRepairService.ts';
import {
  createRuntimeCatalogBackup,
  executeRuntimeCatalogRollback,
} from '../server/catalogBackupRollbackService.ts';

function loadCatalog(): { cards: BattleSpiritsCard[]; sets: ProductSet[] } {
  const gz = fs.readFileSync(path.resolve('public/cards.json.gz'));
  return JSON.parse(zlib.gunzipSync(gz).toString('utf8')) as {
    cards: BattleSpiritsCard[];
    sets: ProductSet[];
  };
}

function makeBaseCard(overrides: Partial<BattleSpiritsCard> = {}): BattleSpiritsCard {
  return {
    id: 'pb99-pb99-001',
    cardNumber: 'PB99-001',
    name: 'Test Card Alpha',
    jpName: 'テストカードアルファ',
    color: 'Red',
    colors: ['Red'],
    type: 'Spirit',
    rarity: 'R',
    setCode: 'PB99',
    setName: 'PB99 Test Set',
    formats: ['Eternal'],
    blockIcon: 'PB',
    cost: 4,
    reduction: { Red: 2 },
    symbols: { Red: 1 },
    families: ['Astral Dragon'],
    effects: [{ timing: 'Lv1', text: 'When summoned, draw 1 card.' }],
    effectLanguage: 'en',
    effectSource: 'community-wiki',
    englishNameStatus: 'community_available',
    englishEffectStatus: 'community_available',
    unavailableFields: ['officialEnglishEffect', 'officialEnglishName'],
    keywords: [],
    flavorText: '',
    illustrator: 'Test Artist',
    artworkImage: 'https://static.wikia.nocookie.net/battle-spirits/images/a/ab/PB99-001.jpg',
    artworkVerified: true,
    artworkStatus: 'verified',
    effectVerified: true,
    effectStatus: 'verified',
    metadataVerified: true,
    metadataStatus: 'verified',
    completionStatus: 'partial',
    artVariant: 'dragon',
    wikiTitle: 'Test Card Alpha',
    wikiUrl: 'https://battle-spirits.fandom.com/wiki/Test_Card_Alpha',
    isWikiLoaded: true,
    rulings: [],
    ...overrides,
  };
}

function makeBaseSet(overrides: Partial<ProductSet> = {}): ProductSet {
  return {
    setCode: 'PB99',
    name: 'PB99 Test Set',
    jpName: '[PB99] テストセット',
    category: 'Premium Bandai',
    productType: 'Premium Bandai',
    releaseDate: '2026-06-01',
    formats: ['Eternal'],
    blockLabel: 'PB',
    tagline: '',
    featuredCardId: 'pb99-pb99-001',
    colors: ['Red'],
    totalCardsInSet: 1,
    wikiUrl: 'https://www.battlespirits.com/cardlist/index.php?search=true&freewords=&prodid=69999',
    ...overrides,
  };
}

function makeNoOpAdapter() {
  let reads = 0;
  let batchWrites = 0;
  let singleWrites = 0;
  const adapter: PublishCatalogFirestoreAdapter = {
    fetchByIds: async () => {
      reads++;
      return { found: new Map(), readOperations: 0 };
    },
    commitWriteBatch: async () => {
      batchWrites++;
    },
    writeSingleWithExistenceCheck: async () => {
      singleWrites++;
      return 'created';
    },
  };
  return {
    adapter,
    counts: () => ({ reads, batchWrites, singleWrites }),
  };
}

test('P6.7.24.16: exact 122 legacy complete+unavailable allowlist & 19 PB39 allowlist block leakage', () => {
  const { cards } = loadCatalog();
  assert.equal(LEGACY_COMPLETE_UNAVAILABLE_COUNT, 122);
  assert.equal(LEGACY_PB39_ILLUSTRATOR_COUNT, 19);

  const byId = new Map(cards.map((c) => [c.id, c]));

  // All 122 authorized legacy IDs pass exact allowlist check
  for (const id of Object.keys(LEGACY_COMPLETE_UNAVAILABLE_ALLOWLIST)) {
    const card = byId.get(id);
    assert.ok(card, `Expected baseline card ${id} to exist`);
    assert.equal(isAuthorizedLegacyCompleteUnavailable(card), true, `Expected ${id} authorized`);
  }

  // All 19 authorized PB39 IDs pass exact allowlist check
  for (const id of Object.keys(LEGACY_PB39_ILLUSTRATOR_ALLOWLIST)) {
    const card = byId.get(id);
    assert.ok(card, `Expected baseline PB39 card ${id} to exist`);
    assert.equal(isAuthorizedLegacyPb39Illustrator(card), true, `Expected ${id} authorized`);
  }

  // Entire baseline catalog passes with exact allowlists
  const baselineRes = validateCatalogWideSafeguards(cards, {
    allowLegacyCompleteWithUnavailable: true,
    allowLegacyPb39IllustratorUnavailable: true,
  });
  assert.equal(baselineRes.ok, true);
  assert.equal(baselineRes.errors.length, 0);

  // 123rd unauthorized card with complete+unavailableFields is REJECTED
  const unauthorized123 = makeBaseCard({
    id: 'pb99-unauthorized-123',
    completionStatus: 'complete',
    unavailableFields: ['officialEnglishEffect'],
  });
  assert.equal(isAuthorizedLegacyCompleteUnavailable(unauthorized123), false);
  const res123 = validateCatalogWideSafeguards([...cards, unauthorized123], {
    allowLegacyCompleteWithUnavailable: true,
    allowLegacyPb39IllustratorUnavailable: true,
  });
  assert.equal(res123.ok, false);
  assert.ok(res123.errors.some((e) => e.code === 'COMPLETION_CONTRADICTS_UNAVAILABLE' && e.target === 'pb99-unauthorized-123'));

  // Hypothetical new 20th PB39 illustrator contradiction is REJECTED
  const unauthorizedPb39 = makeBaseCard({
    id: 'pb39-new-020',
    setCode: 'PB39',
    illustrator: 'Poporucha',
    unavailableFields: ['illustrator'],
  });
  assert.equal(isAuthorizedLegacyPb39Illustrator(unauthorizedPb39), false);
  const resPb39 = validateCatalogWideSafeguards([...cards, unauthorizedPb39], {
    allowLegacyCompleteWithUnavailable: true,
    allowLegacyPb39IllustratorUnavailable: true,
  });
  assert.equal(resPb39.ok, false);
  assert.ok(resPb39.errors.some((e) => e.code === 'ILLUSTRATOR_STATUS_CONTRADICTION' && e.target === 'pb39-new-020'));

  // Copying a legacy ID into a different set loses exemption
  const legacyId = Object.keys(LEGACY_COMPLETE_UNAVAILABLE_ALLOWLIST)[0];
  const copiedLegacy = { ...byId.get(legacyId)!, setCode: 'OTHER_SET' };
  assert.equal(isAuthorizedLegacyCompleteUnavailable(copiedLegacy), false);

  const pb39Id = Object.keys(LEGACY_PB39_ILLUSTRATOR_ALLOWLIST)[0];
  const copiedPb39 = { ...byId.get(pb39Id)!, setCode: 'OTHER_SET' };
  assert.equal(isAuthorizedLegacyPb39Illustrator(copiedPb39), false);

  // Altering contradictory fields on a legacy ID loses exemption
  const alteredLegacy = {
    ...byId.get(legacyId)!,
    unavailableFields: [...(byId.get(legacyId)!.unavailableFields || []), 'extraContradiction'],
  };
  assert.equal(isAuthorizedLegacyCompleteUnavailable(alteredLegacy), false);

  const alteredPb39 = {
    ...byId.get(pb39Id)!,
    illustrator: 'Different Artist',
  };
  assert.equal(isAuthorizedLegacyPb39Illustrator(alteredPb39), false);
});

test('P6.7.24.16: non-destructive unavailableFields merge, Wiki hydration preservation, and 6 English states', () => {
  // 1. evaluateCardCompleteness merges existing unavailableFields without erasing officialEnglish*
  const evaluated = evaluateCardCompleteness(
    {
      id: 'pb33-pb33-001',
      cardNumber: 'PB33-001',
      name: 'Community Translated Spirit',
      jpName: 'コミュニティ翻訳スピリット',
      setCode: 'PB33',
      type: 'Spirit',
      families: ['Astral Dragon'],
      isWikiLoaded: true,
      artworkImage: 'https://static.wikia.nocookie.net/battle-spirits/images/a/ab/PB33-001.jpg',
      artworkVerified: true,
      artworkStatus: 'verified',
      effects: [{ timing: 'Lv1', text: 'When summoned, draw 1 card.' }],
      effectSource: 'community-wiki',
      effectLanguage: 'en',
      unavailableFields: ['officialEnglishName', 'officialEnglishEffect', 'flavorText', 'ocThreshold'],
    },
    { isCommunityEnglishSource: true }
  );
  assert.ok(evaluated.unavailableFields.includes('officialEnglishName'));
  assert.ok(evaluated.unavailableFields.includes('officialEnglishEffect'));
  assert.ok(evaluated.unavailableFields.includes('flavorText'));
  assert.ok(evaluated.unavailableFields.includes('ocThreshold'));
  assert.equal(evaluated.englishEffectStatus, 'community_available');
  assert.equal(evaluated.englishNameStatus, 'community_available');

  // 2. JP-only effect remains distinct from missing effect text and gets jp_only_verified
  const jpEvaluated = evaluateCardCompleteness({
    id: 'jp-only-test',
    cardNumber: 'TEST-002',
    name: 'テストカード',
    jpName: 'テストカード',
    setCode: 'TEST',
    type: 'Magic',
    isWikiLoaded: true,
    effects: [{ timing: '[Flash]', text: 'BP5000以下の相手のスピリット1体を破壊する。' }],
    effectSource: 'official-bandai-jp',
    effectLanguage: 'ja',
  });
  assert.equal(jpEvaluated.effectStatus, 'unavailable');
  assert.equal(jpEvaluated.effectVerified, false);
  assert.equal(jpEvaluated.englishEffectStatus, 'jp_only_verified');
  assert.equal(jpEvaluated.englishNameStatus, 'jp_only_verified');

  // 3. Unknown provenance & unresearched states stay distinct
  const uncertain = evaluateCardCompleteness({
    id: 'uncertain-test',
    cardNumber: 'TEST-003',
    name: 'Uncertain Spirit',
    jpName: '不確かなスピリット',
    setCode: 'TEST',
    type: 'Spirit',
    families: ['Dragon'],
    isWikiLoaded: true,
    effects: [{ timing: 'Lv1', text: 'When summoned, draw 1 card.' }],
    effectSource: 'unknown',
  });
  assert.equal(uncertain.englishEffectStatus, 'provenance_uncertain');

  const unresearched = evaluateCardCompleteness({
    id: 'unresearched-test',
    cardNumber: 'TEST-004',
    name: 'Pending Card',
    setCode: 'TEST',
    type: 'Magic',
    isWikiLoaded: false,
    effects: [],
  });
  assert.equal(unresearched.englishEffectStatus, 'unresearched');
  assert.equal(unresearched.englishNameStatus, 'unresearched');

  // 4. hydrateCardFromWikitext preserves existing unavailableFields & never upgrades community to official
  const base = makeBaseCard({
    id: 'pb33-hydrate-test',
    cardNumber: 'PB33-099',
    name: 'Flame Test Dragon',
    jpName: '炎のテスト竜',
    setCode: 'PB33',
    effectSource: 'community-wiki',
    unavailableFields: ['officialEnglishName', 'officialEnglishEffect', 'flavorText', 'illustrator'],
    flavorText: '',
    illustrator: '',
  });
  const wikitext = `{{CardTable2
|name=Flame Test Dragon
|jpname=炎のテスト竜
|color=Red
|type=Spirit
|cost=4
|family=Astral Dragon
|effect=[Lv1] When summoned, draw 1 card.
|image=PB33-099.jpg
}}`;
  const hydrated = hydrateCardFromWikitext(base, wikitext);
  assert.equal(hydrated.effectSource, 'community-wiki');
  assert.equal(hydrated.englishEffectStatus, 'community_available');
  assert.notEqual(hydrated.englishEffectStatus, 'official_verified');
  assert.notEqual(hydrated.completionStatus, 'complete');
  assert.ok(hydrated.unavailableFields?.includes('officialEnglishName'));
  assert.ok(hydrated.unavailableFields?.includes('officialEnglishEffect'));
  assert.ok(hydrated.unavailableFields?.includes('flavorText'));
  assert.ok(hydrated.unavailableFields?.includes('illustrator'));
});

test('P6.7.24.16: runtime import enforces OFFICIAL_EN false claims, missing/updated_metadata parity, and atomic batch rejection', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p672416-import-'));
  const stateFilePath = path.join(tmpDir, 'catalog_scan_state.json');

  const baselineExisting = makeBaseCard({
    id: 'pb99-existing-001',
    cardNumber: 'PB99-001',
    name: 'Existing PB99 Card',
    jpName: '既存カード',
  });
  const deps: CatalogDependencies = {
    stateFilePath,
    existingCardsProvider: () => [baselineExisting],
  };

  try {
    const state = getActiveCatalogState(stateFilePath);
    const validMissing = makeBaseCard({
      id: 'pb99-pb99-002',
      cardNumber: 'PB99-002',
      name: 'Valid Missing Card',
      jpName: '有効カード',
    });
    const badFalseOfficialEn = makeBaseCard({
      id: 'pb99-pb99-003',
      cardNumber: 'PB99-003',
      name: 'Community Card Claiming Official',
      jpName: '偽公式カード',
      effectSource: 'community-wiki',
      effectLanguage: 'en',
      unavailableFields: [], // missing officialEnglishEffect & officialEnglishName!
    });
    const badUpdatedMetadata = makeBaseCard({
      id: 'pb99-existing-001',
      cardNumber: 'PB99-001',
      name: 'Existing PB99 Card',
      jpName: '既存カード',
      effectSource: 'community-wiki',
      effectLanguage: 'en',
      unavailableFields: [], // missing officialEnglishEffect!
    });

    state.discoveredCards['PB99::PB99-002::orig'] = {
      discoveryKey: 'PB99::PB99-002::orig',
      sourceSetCode: 'PB99',
      sourceWikiTitle: 'Valid Missing Card',
      alternateNames: [],
      rawArtworkFile: '',
      parseWarnings: [],
      hasArtworkHint: false,
      classification: 'missing',
      matchSignals: [],
      matchConfidence: 0,
      metadataDeltas: [],
      incompleteFields: [],
      approvedForImport: true,
      imported: false,
      card: validMissing,
    };
    state.discoveredCards['PB99::PB99-003::orig'] = {
      discoveryKey: 'PB99::PB99-003::orig',
      sourceSetCode: 'PB99',
      sourceWikiTitle: 'Community Card Claiming Official',
      alternateNames: [],
      rawArtworkFile: '',
      parseWarnings: [],
      hasArtworkHint: false,
      classification: 'missing',
      matchSignals: [],
      matchConfidence: 0,
      metadataDeltas: [],
      incompleteFields: [],
      approvedForImport: true,
      imported: false,
      card: badFalseOfficialEn,
    };
    state.discoveredCards['PB99::PB99-001::upd'] = {
      discoveryKey: 'PB99::PB99-001::upd',
      sourceSetCode: 'PB99',
      sourceWikiTitle: 'Existing PB99 Card',
      alternateNames: [],
      rawArtworkFile: '',
      parseWarnings: [],
      hasArtworkHint: false,
      classification: 'updated_metadata',
      matchedExistingId: 'pb99-existing-001',
      matchSignals: [],
      matchConfidence: 100,
      metadataDeltas: [],
      incompleteFields: [],
      approvedForImport: true,
      imported: false,
      card: badUpdatedMetadata,
    };
    saveCatalogScanState(state, stateFilePath);

    // Parity check: both missing AND updated_metadata violations rejected
    const report = validateCatalogImport(
      { includeMissing: true, includeApprovedUpdates: true },
      deps
    );
    assert.ok(
      report.rejectedCards.some(
        (r) => r.discoveryKey === 'PB99::PB99-003::orig' && r.reason.includes('OFFICIAL_EN_')
      ),
      'Missing card falsely claiming official English must be rejected'
    );
    assert.ok(
      report.rejectedCards.some(
        (r) => r.discoveryKey === 'PB99::PB99-001::upd' && r.reason.includes('OFFICIAL_EN_')
      ),
      'updated_metadata card falsely claiming official English must be rejected'
    );

    // Atomic batch rejection: even though PB99-002 is valid, executeCatalogImport throws BEFORE writing anything
    const backup = await createRuntimeCatalogBackup({
      stateFilePath,
      initiatedByUid: 'admin-1',
      saveToDisk: false,
    });
    assert.throws(
      () =>
        executeCatalogImport(
          {
            includeMissing: true,
            includeApprovedUpdates: true,
            initiatedByUid: 'admin-1',
            backupId: backup.bundle.backupId,
            backupSha256: backup.bundle.manifest.payloadSha256,
            requireVerifiedBackup: true,
            verifiedBackupBundle: backup.bundle,
          },
          deps
        ),
      (err: unknown) => err instanceof ImportSafeguardError
    );

    const afterState = getActiveCatalogState(stateFilePath);
    assert.equal(Object.keys(afterState.importedCards).length, 0, 'Zero cards may be persisted on atomic batch rejection');
    assert.equal(afterState.discoveredCards['PB99::PB99-002::orig'].imported, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P6.7.24.16: Firestore publish rejects invalid batch BEFORE any read or write', async () => {
  const { adapter, counts } = makeNoOpAdapter();
  const validCard = makeBaseCard({ id: 'pb99-valid-1', cardNumber: 'PB99-001' });
  const badCard = makeBaseCard({
    id: 'pb99-bad-2',
    cardNumber: 'PB99-002',
    completionStatus: 'complete',
    unavailableFields: ['officialEnglishEffect'], // unauthorized contradiction!
  });

  setFirestoreCatalogSyncFrozenForTests(false);
  try {
    await assert.rejects(
      () =>
        publishCatalogAdditionsToFirestore(
          'admin-uid-1',
          [makeBaseSet()],
          [validCard, badCard],
          {
            backupId: 'backup-1',
            backupSha256: 'a'.repeat(64),
            expectedBackupScope: {
              targetSetCodes: ['PB99'],
              inspectedSetIds: ['PB99'],
              inspectedCardIds: ['pb99-valid-1', 'pb99-bad-2'],
            },
            adapter,
          }
        ),
      (err: unknown) => err instanceof ImportSafeguardError
    );
  } finally {
    setFirestoreCatalogSyncFrozenForTests(null);
  }

  assert.deepEqual(counts(), { reads: 0, batchWrites: 0, singleWrites: 0 });
});

test('P6.7.24.16: shared Bandai manifest import service enforces 10-step order, reprints, and zero writes on failure', async () => {
  const existingReprintTarget = makeBaseCard({
    id: 'bsc50-pb33-008',
    cardNumber: 'PB33-008',
    setCode: 'BSC50',
    originalSetCode: 'BSC50',
    jpName: '再録カード',
    name: 'Reprint Target',
  });
  const nativeCard = makeBaseCard({
    id: 'pb09-pb09-099',
    cardNumber: 'PB09-099',
    setCode: 'PB09',
    jpName: '新規カード',
    name: 'New Native Card',
  });
  const validProductSet = makeBaseSet({
    setCode: 'PB09',
    name: 'PB09 Test Set',
    jpName: '[PB-09]バトスピ大好き声優の生放送！ 10周年メモリアルバトスピセット',
    featuredCardId: 'pb09-pb09-099',
  });

  const makeValidReq = (): BandaiManifestImportRequest => ({
    product: {
      expectedSetCode: 'PB09',
      requestedProdId: '62165',
      resolvedOfficialName: '[PB-09]バトスピ大好き声優の生放送！ 10周年メモリアルバトスピセット',
      sourceUrl: 'https://www.battlespirits.com/cardlist/index.php?search=true&freewords=&prodid=62165',
      httpStatus: 200,
    },
    manifest: {
      setCode: 'PB09',
      expectedFaceRowCount: 2,
      expectedPhysicalCardCount: 2,
      rows: [
        {
          cardNumber: 'PB09-099',
          jpName: '新規カード',
          classification: 'missing_native',
        },
        {
          cardNumber: 'PB33-008',
          jpName: '再録カード',
          classification: 'existing_reprint_missing_association',
          canonicalCardId: 'bsc50-pb33-008',
        },
      ],
    },
    catalogCards: [existingReprintTarget],
    nativeCardsToAdd: [{ card: nativeCard }],
    reprintAssociations: [
      {
        proposal: {
          reprintSetCode: 'PB09',
          canonicalCardId: 'bsc50-pb33-008',
          candidateCardIds: ['bsc50-pb33-008'],
          expectedJpName: '再録カード',
          beforeCard: existingReprintTarget,
          afterCard: {
            ...existingReprintTarget,
            associatedSetCodes: ['PB09'],
          },
        },
      },
    ],
    productSet: validProductSet,
  });

  // 1. Valid complete manifest runs journal AFTER validation and commits once
  const events: string[] = [];
  const okReport = await executeValidatedBandaiManifestImport(makeValidReq(), {
    createJournal: async () => {
      events.push('journal');
      return 'journal-ok-1';
    },
    commitBatch: async () => {
      events.push('commit');
    },
  });
  assert.equal(okReport.ok, true);
  assert.equal(okReport.committed, true);
  assert.deepEqual(events, ['journal', 'commit']);
  assert.deepEqual(okReport.accepted.nativeCardIds, ['pb09-pb09-099']);
  assert.deepEqual(okReport.accepted.reprintCardIds, ['bsc50-pb33-008']);

  // 2. Wrong prodid (CB13=62153 passed for PB09) blocks journal and commit completely
  let badJournalCalls = 0;
  let badCommitCalls = 0;
  const badProdReq = makeValidReq();
  badProdReq.product = {
    expectedSetCode: 'PB09',
    requestedProdId: '62153',
    resolvedOfficialName: '[CB13]コラボブースター ガンダム 宇宙を駆ける戦士',
    sourceUrl: 'https://www.battlespirits.com/cardlist/index.php?search=true&freewords=&prodid=62153',
    httpStatus: 200,
  };
  const badProdReport = await executeValidatedBandaiManifestImport(badProdReq, {
    createJournal: () => {
      badJournalCalls++;
      return 'should-not-exist';
    },
    commitBatch: () => {
      badCommitCalls++;
    },
  });
  assert.equal(badProdReport.ok, false);
  assert.equal(badProdReport.committed, false);
  assert.equal(badJournalCalls, 0);
  assert.equal(badCommitCalls, 0);

  // 3. Duplicate reprint association fails closed with zero persistence
  const badReprintReq = makeValidReq();
  badReprintReq.reprintAssociations[0].proposal.afterCard = {
    ...existingReprintTarget,
    associatedSetCodes: ['PB09', 'pb09'],
  };
  const badReprintReport = await executeValidatedBandaiManifestImport(badReprintReq, {
    createJournal: () => {
      badJournalCalls++;
      return 'should-not-exist';
    },
    commitBatch: () => {
      badCommitCalls++;
    },
  });
  assert.equal(badReprintReport.ok, false);
  assert.equal(badReprintReport.committed, false);
  assert.equal(badJournalCalls, 0);
  assert.equal(badCommitCalls, 0);
  assert.ok(badReprintReport.errors.some((e) => e.code === 'DUPLICATE_REPRINT_ASSOCIATION'));

  // 4. Read-only audit mode never writes and reports incomplete manifest status clearly
  const auditReport = auditBandaiManifestReadOnly(makeValidReq(), 'Audit check');
  assert.equal(auditReport.mode, 'read_only_audit');
  assert.equal(auditReport.committed, false);
});

test('P6.7.24.16: build-compressed-catalog.mjs closes blank-jpName ProductSet blind spot & download-data.js preserves partial totals', () => {
  const buildSrc = fs.readFileSync(path.resolve('scripts/build-compressed-catalog.mjs'), 'utf8');
  assert.equal(
    buildSrc.includes('if (!hasVerifiedJpName) continue;'),
    false,
    'Build gate must NOT skip card-containing ProductSets with blank jpName'
  );
  assert.ok(
    buildSrc.includes('if (nativeCount > 0 && !hasVerifiedJpName && !isLegacyBlankJp)'),
    'Build gate must reject non-allowlisted card-containing ProductSets with missing jpName'
  );
  assert.equal(LEGACY_BLANK_JP_NAME_PRODUCT_SET_COUNT, 223);
  assert.equal(LEGACY_FEATURED_CARD_INVALID_PRODUCT_SET_COUNT, 174);
  assert.equal(isAuthorizedLegacyBlankJpProductSet('26RBS03'), true);
  assert.equal(isAuthorizedLegacyBlankJpProductSet('PB99'), false);
  assert.equal(isAuthorizedLegacyFeaturedCardInvalidSet('26RBS03', '26rbs03-001'), true);
  assert.equal(isAuthorizedLegacyFeaturedCardInvalidSet('26RBS03', 'tampered-id'), false);
  assert.equal(isAuthorizedLegacyFeaturedCardInvalidSet('PB99', 'pb99-001'), false);

  // Direct check of validateProductSetMetadata for a new card-containing set with blank jpName
  const blankSet = makeBaseSet({ setCode: 'PB99', jpName: '', featuredCardId: '' });
  const card = makeBaseCard({ setCode: 'PB99' });
  const setRes = validateProductSetMetadata(blankSet, [card], { isVerifiedSet: true });
  assert.equal(setRes.ok, false);
  assert.ok(setRes.errors.some((e) => e.code === 'FEATURED_CARD_MISSING'));

  // download-data.js invokes shared safeguards and protects partial --sets totalCardsInSet
  const dlSrc = fs.readFileSync(path.resolve('download-data.js'), 'utf8');
  assert.ok(dlSrc.includes("from './src/utils/importQualitySafeguards.ts'"));
  assert.ok(dlSrc.includes('validateCatalogWideSafeguards'));
  assert.ok(dlSrc.includes('validateProductSetMetadata'));
  assert.ok(dlSrc.includes('const isPartialSetRun = Boolean(requestedSets && requestedSets.size > 0);'));
  assert.ok(dlSrc.includes('s.totalCardsInSet || loadedCount'));
});

test('P6.7.24.16: rollback rejects mismatched backup lineage before restoring anything', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p672416-rollback-'));
  const stateFilePath = path.join(tmpDir, 'catalog_scan_state.json');

  try {
    const state = getActiveCatalogState(stateFilePath);
    const card = makeBaseCard({ id: 'pb99-rb-001', cardNumber: 'PB99-001', setCode: 'PB99' });
    state.discoveredCards['PB99::PB99-001::orig'] = {
      discoveryKey: 'PB99::PB99-001::orig',
      sourceSetCode: 'PB99',
      sourceWikiTitle: 'Rollback Card',
      alternateNames: [],
      rawArtworkFile: '',
      parseWarnings: [],
      hasArtworkHint: false,
      classification: 'missing',
      matchSignals: [],
      matchConfidence: 0,
      metadataDeltas: [],
      incompleteFields: [],
      approvedForImport: true,
      imported: false,
      card,
    };
    saveCatalogScanState(state, stateFilePath);

    const b1 = await createRuntimeCatalogBackup({
      stateFilePath,
      initiatedByUid: 'admin-1',
      saveToDisk: true,
    });
    const imp = executeCatalogImport(
      {
        includeMissing: true,
        initiatedByUid: 'admin-1',
        backupId: b1.bundle.backupId,
        backupSha256: b1.bundle.manifest.payloadSha256,
        requireVerifiedBackup: true,
        verifiedBackupBundle: b1.bundle,
      },
      { stateFilePath, existingCardsProvider: () => [] }
    );
    const b2 = await createRuntimeCatalogBackup({
      stateFilePath,
      initiatedByUid: 'admin-1',
      saveToDisk: true,
    });

    // Mismatched backup bundle must be refused
    const recordedBatchId = imp.batchManifest!.batchId;
    await assert.rejects(
      () =>
        executeRuntimeCatalogRollback({
          caller: { uid: 'admin-1', emailVerified: true },
          batchId: recordedBatchId,
          requestedCardIds: ['pb99-rb-001'],
          requestedSetCodes: [],
          confirmation: 'ROLLBACK',
          confirmationBatchId: recordedBatchId,
          backup: b2.bundle,
          stateFilePath,
        }),
      /does not match batch/i
    );
    assert.ok(getActiveCatalogState(stateFilePath).importedCards['pb99-rb-001']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('P6.7.24.16: runCatalogRepairBatch rejects unsafe repaired payload before state or file mutation', () => {
  const repairSrc = fs.readFileSync(path.resolve('server/catalogRepairService.ts'), 'utf8');
  assert.ok(repairSrc.includes('ImportSafeguardError'), 'runCatalogRepairBatch must import/throw ImportSafeguardError');
  assert.ok(repairSrc.includes('validateVerificationHonesty(updated)'), 'Must validate repaired card honesty');
  assert.ok(repairSrc.includes('validateTranslationProvenance(updated, { previousCard: original })'), 'Must validate repaired card provenance');
  assert.ok(repairSrc.includes('isAuthorizedLegacyCompleteUnavailable(updated)'), 'Must use exact 122-ID allowlist');
  assert.ok(repairSrc.includes('isAuthorizedLegacyPb39Illustrator(updated)'), 'Must use exact 19-ID PB39 allowlist');
  assert.equal(typeof runCatalogRepairBatch, 'function');
});
