import { after, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BattleSpiritsCard } from '../src/types/card.ts';
import {
  beginImportBatchJournal,
  iterateJsonlFile,
  loadCatalogScanStateFromStorage,
  resetStorageTrackerForPath,
  resolveCatalogRuntimeDir,
  resolveStorageLayout,
  saveCatalogScanStateToStorage,
  streamChunkedCatalogEntries,
  writeTextAtomic,
  type ImportBatchJournalRecord,
} from '../server/catalogStorage.ts';
import {
  compareCatalogWithWiki,
  discoverAllWikiCardsGlobal,
  executeCatalogImport,
  loadCatalogScanState,
  loadCatalogScanStateWithRecovery,
  resetCachedStateForTests,
  saveCatalogScanState,
  type CatalogDependencies,
  type DiscoveredCardEntry,
} from '../server/catalogSyncService.ts';
import { createRuntimeCatalogBackup } from '../server/catalogBackupRollbackService.ts';
import type { WikiPageBundle } from '../server/wikiService.ts';

function makeCard(overrides: Partial<BattleSpiritsCard> & { id: string; cardNumber: string; name: string }): BattleSpiritsCard {
  return {
    jpName: '',
    color: 'Red',
    type: 'Spirit',
    rarity: 'C',
    setCode: 'BS01',
    setName: 'BS01',
    formats: ['Eternal'],
    blockIcon: 'Wiki',
    restriction: 'Unlimited',
    isRevival: false,
    cost: 3,
    reduction: {},
    symbols: {},
    families: ['Dragon'],
    effects: [{ timing: 'Lv1', text: 'When summoned, draw 1 card.' }],
    effectLanguage: 'en',
    effectSource: 'community-wiki',
    unavailableFields: ['officialEnglishEffect'],
    keywords: [],
    flavorText: '',
    illustrator: 'Test Artist',
    artworkImage: '',
    artVariant: 'dragon',
    wikiTitle: overrides.name,
    wikiUrl: `https://battle-spirits.fandom.com/wiki/${encodeURIComponent(overrides.name)}`,
    isWikiLoaded: true,
    rulings: [],
    ...overrides,
  };
}

function makeDiscoveredEntry(
  card: BattleSpiritsCard,
  opts?: Partial<DiscoveredCardEntry>
): DiscoveredCardEntry {
  const revTag = card.isRevival ? 'rv' : 'orig';
  const discoveryKey =
    opts?.discoveryKey ||
    `${card.setCode}::${card.cardNumber.toUpperCase()}::${revTag}::${card.id}`;
  return {
    discoveryKey,
    card,
    sourceSetCode: card.setCode,
    originalSetCode: card.setCode,
    sourceWikiTitle: card.wikiTitle || card.name,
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
    wikiPageType: 'confirmed_card',
    ...opts,
  };
}

describe('Persistent, Chunked & Crash-Recoverable Catalog Checkpoint Storage', () => {
  const tmpRoots: string[] = [];

  const createTempDir = (prefix = 'bsdatabase-checkpoint-test-'): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpRoots.push(dir);
    return dir;
  };

  beforeEach(() => {
    resetCachedStateForTests();
  });

  after(() => {
    resetCachedStateForTests();
    for (const dir of tmpRoots) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defaults runtime paths to persistent /app/applet/.runtime/catalog-sync and never fabricates wiped /tmp progress', () => {
    const savedEnv1 = process.env.BSDATABASE_RUNTIME_DIR;
    const savedEnv2 = process.env.CATALOG_RUNTIME_DIR;
    delete process.env.BSDATABASE_RUNTIME_DIR;
    delete process.env.CATALOG_RUNTIME_DIR;

    try {
      const runtimeDir = resolveCatalogRuntimeDir();
      assert.ok(runtimeDir.endsWith(path.join('.runtime', 'catalog-sync')));
      assert.equal(runtimeDir.startsWith('/tmp'), false, 'Default runtime dir must not reside under /tmp');

      const freshDir = createTempDir();
      const freshPath = path.join(freshDir, 'catalog-sync-state.json');
      const { state, recovery } = loadCatalogScanStateWithRecovery(freshPath);
      assert.equal(recovery.mode, 'fresh_empty');
      assert.ok(recovery.historicalProgressLostNotice?.includes('/tmp'));
      assert.equal(Object.keys(state.importedCards).length, 0);
      assert.equal(Object.keys(state.discoveredCards).length, 0);
      assert.equal(state.importProgress?.lastCursor, null);
      assert.equal(state.discoveryCheckpoints?.completed, false);
    } finally {
      if (savedEnv1 !== undefined) process.env.BSDATABASE_RUNTIME_DIR = savedEnv1;
      if (savedEnv2 !== undefined) process.env.CATALOG_RUNTIME_DIR = savedEnv2;
    }
  });

  it('1. saves and reloads discovery checkpoints cleanly across simulated restart', async () => {
    const dir = createTempDir();
    const stateFilePath = path.join(dir, 'catalog-sync-state.json');
    resetCachedStateForTests(stateFilePath);

    const deps: CatalogDependencies = {
      stateFilePath,
      existingCardsProvider: () => [],
      fetchWikiJsonFn: async (params) => {
        if (params.list === 'embeddedin' && params.eititle === 'Template:CardTable3') {
          if (!params.eicontinue) {
            return {
              continue: { eicontinue: 'page|2' },
              query: {
                embeddedin: [
                  { title: 'Checkpoint Dragon' },
                  { title: 'Checkpoint Phoenix' },
                  { title: 'Checkpoint Titan' },
                ],
              },
            };
          }
          return { query: { embeddedin: [{ title: 'Checkpoint Wyvern' }] } };
        }
        return { query: { embeddedin: [], categorymembers: [] } };
      },
      batchFetchPagesFn: async (titles) => {
        const out = new Map<string, WikiPageBundle>();
        titles.forEach((title, idx) => {
          out.set(title, {
            wikitext: `{{CardTable3|name=${title}|cardnum=BS90-00${idx + 1}|set1=BS90|color=Red|cost=4}}`,
            pageImages: [],
          });
        });
        return out;
      },
    };

    const step1 = await discoverAllWikiCardsGlobal({ batchSize: 2 }, deps);
    assert.equal(step1.processedTitles, 2);
    assert.equal(step1.completed, false);
    assert.equal(step1.checkpoint.continueParams.eicontinue, 'page|2');
    assert.equal(step1.checkpoint.pendingTitlesQueue.length, 1);

    // Simulate complete process restart
    resetCachedStateForTests(stateFilePath);
    const reloaded = loadCatalogScanState(stateFilePath);
    assert.equal(reloaded.discoveryCheckpoints?.continueParams.eicontinue, 'page|2');
    assert.deepEqual(reloaded.discoveryCheckpoints?.pendingTitlesQueue, ['Checkpoint Titan']);
    assert.equal(Object.keys(reloaded.discoveredCards).length, 2);

    // Resume after restart
    let guard = 0;
    let res = step1;
    while (!res.completed && guard < 10) {
      guard++;
      res = await discoverAllWikiCardsGlobal({ batchSize: 5, resume: true }, deps);
    }
    assert.equal(res.completed, true);
    assert.equal(Object.keys(loadCatalogScanState(stateFilePath).discoveredCards).length, 4);
  });

  it('2 & 7. saves and resumes import cursor across <=250 batches and preserves imported cards across restart without rewriting monolithic state', async () => {
    const dir = createTempDir();
    const stateFilePath = path.join(dir, 'catalog-sync-state.json');
    const layout = resolveStorageLayout(stateFilePath);
    resetCachedStateForTests(stateFilePath);

    const state = loadCatalogScanState(stateFilePath);
    state.sets.BS91 = {
      setCode: 'BS91',
      wikiTitle: 'BS91',
      category: 'Booster',
      name: 'BS91 Test Booster',
      jpName: '',
      productType: 'Booster Set',
      releaseDate: 'All Eras',
      formats: ['Eternal'],
      blockLabel: 'Wiki',
      tagline: 'BS91',
      featuredCardId: 'bs91-001',
      colors: ['Red'],
      totalCardsInSet: 5,
      wikiUrl: '',
      sources: ['test'],
      isNumberOnly: false,
      inBsDatabase: false,
      scanStatus: 'completed',
      lastScanAt: new Date().toISOString(),
      lastError: null,
      discoveredCount: 5,
      existingCount: 0,
      missingCount: 5,
      updatedCount: 0,
      uncertainCount: 0,
      duplicateCount: 0,
      incompleteCount: 0,
      missingArtworkCount: 5,
    };

    for (let i = 1; i <= 5; i++) {
      const card = makeCard({
        id: `bs91-00${i}`,
        cardNumber: `BS91-00${i}`,
        name: `Test Card ${i}`,
        setCode: 'BS91',
      });
      const entry = makeDiscoveredEntry(card);
      state.discoveredCards[entry.discoveryKey] = entry;
    }
    saveCatalogScanState(state, stateFilePath);

    const deps: CatalogDependencies = { stateFilePath, existingCardsProvider: () => [] };
    compareCatalogWithWiki(deps);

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
    assert.equal(batch1.addedCardsCount, 2);
    assert.equal(batch1.remainingToImport, 3);
    assert.ok(batch1.nextCursor);

    // Ensure monolithic JSON state file is NOT created/rewritten
    assert.equal(fs.existsSync(layout.stateFilePath), false);
    assert.equal(fs.existsSync(layout.importProgressFile), true);
    assert.equal(fs.existsSync(layout.importedCardsFile), true);
    assert.equal(fs.existsSync(layout.importBatchesFile), true);

    // Simulate process restart before batch 2
    resetCachedStateForTests(stateFilePath);
    const restarted = loadCatalogScanState(stateFilePath);
    assert.equal(Object.keys(restarted.importedCards).length, 2);
    assert.equal(restarted.importProgress?.lastCursor, batch1.nextCursor);

    // Resume using saved cursor
    const bkp2 = await createRuntimeCatalogBackup({
      stateFilePath,
      initiatedByUid: 'admin-1',
      saveToDisk: false,
    });
    const batch2 = executeCatalogImport(
      {
        batchSize: 2,
        cursor: restarted.importProgress?.lastCursor,
        initiatedByUid: 'admin-1',
        backupId: bkp2.bundle.backupId,
        backupSha256: bkp2.bundle.manifest.payloadSha256,
        requireVerifiedBackup: true,
        verifiedBackupBundle: bkp2.bundle,
      },
      deps
    );
    assert.equal(batch2.addedCardsCount, 2);
    assert.equal(batch2.remainingToImport, 1);
    assert.ok(batch2.nextCursor);

    const bkp3 = await createRuntimeCatalogBackup({
      stateFilePath,
      initiatedByUid: 'admin-1',
      saveToDisk: false,
    });
    const batch3 = executeCatalogImport(
      {
        batchSize: 2,
        cursor: batch2.nextCursor,
        initiatedByUid: 'admin-1',
        backupId: bkp3.bundle.backupId,
        backupSha256: bkp3.bundle.manifest.payloadSha256,
        requireVerifiedBackup: true,
        verifiedBackupBundle: bkp3.bundle,
      },
      deps
    );
    assert.equal(batch3.addedCardsCount, 1);
    assert.equal(batch3.remainingToImport, 0);
    assert.equal(batch3.nextCursor, null);

    // Final restart check preserves all 5 cards cleanly with 0 duplicates
    resetCachedStateForTests(stateFilePath);
    const finalState = loadCatalogScanState(stateFilePath);
    assert.equal(Object.keys(finalState.importedCards).length, 5);
    assert.equal(finalState.importProgress?.inProgress, false);
  });

  it('3. recovers cleanly after a simulated interrupted mid-batch crash without losing committed progress or duplicating records', async () => {
    const dir = createTempDir();
    const stateFilePath = path.join(dir, 'catalog-sync-state.json');
    const layout = resolveStorageLayout(stateFilePath);
    resetCachedStateForTests(stateFilePath);

    const state = loadCatalogScanState(stateFilePath);
    for (let i = 1; i <= 4; i++) {
      const card = makeCard({
        id: `bs92-00${i}`,
        cardNumber: `BS92-00${i}`,
        name: `Crash Test ${i}`,
        setCode: 'BS92',
      });
      const entry = makeDiscoveredEntry(card);
      state.discoveredCards[entry.discoveryKey] = entry;
    }
    saveCatalogScanState(state, stateFilePath);

    const deps: CatalogDependencies = { stateFilePath, existingCardsProvider: () => [] };
    compareCatalogWithWiki(deps);

    // Commit batch 1 cleanly (2 cards)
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
    assert.equal(batch1.addedCardsCount, 2);
    const committedCursor = batch1.nextCursor;
    assert.ok(committedCursor);

    // Simulate Batch 2 starting, partially flushing 1 card (bs92-003), corrupting import-progress ahead, and crashing BEFORE commit
    const startedBatch = beginImportBatchJournal(stateFilePath, {
      batchId: 'batch-crash-sim',
      cursorBefore: committedCursor,
      cursorAfter: 'BS92::BS92-004::orig::bs92-004',
      plannedKeysCount: 2,
    });
    assert.equal(startedBatch.status, 'started');

    const partialCard = makeCard({
      id: 'bs92-003',
      cardNumber: 'BS92-003',
      name: 'Crash Test 3',
      setCode: 'BS92',
      importedAt: new Date().toISOString(),
      recordSaved: true,
    });
    fs.appendFileSync(layout.importedCardsFile, `${JSON.stringify(partialCard)}\n`, 'utf8');
    writeTextAtomic(layout.importProgressFile, '{ "inProgress": false, "truncated": ');

    // Simulate restart & crash recovery
    resetCachedStateForTests(stateFilePath);
    const { state: recovered, recovery } = loadCatalogScanStateWithRecovery(stateFilePath);

    assert.equal(recovery.interruptedBatchesRolledBack, 1);
    assert.equal(recovery.restoredCursor, committedCursor);
    assert.ok(recovery.corruptFilesDetected.includes('import-progress.json'));
    // Partial flushed card 3 is recognized as imported so it won't be duplicated; card 4 remains eligible
    assert.equal(Object.keys(recovered.importedCards).length, 3);
    assert.equal(recovered.importProgress?.lastCursor, committedCursor);
    assert.equal(recovered.importProgress?.inProgress, true);

    const journalEntries = Array.from(
      iterateJsonlFile<ImportBatchJournalRecord>(layout.importBatchesFile)
    );
    assert.ok(
      journalEntries.some((j) => j.batchId === 'batch-crash-sim' && j.status === 'interrupted'),
      'Interrupted batch must be explicitly logged and never marked committed'
    );

    // Resume from restored cursor
    const bkpResume = await createRuntimeCatalogBackup({
      stateFilePath,
      initiatedByUid: 'admin-1',
      saveToDisk: false,
    });
    const resumed = executeCatalogImport(
      {
        batchSize: 10,
        cursor: recovered.importProgress?.lastCursor,
        initiatedByUid: 'admin-1',
        backupId: bkpResume.bundle.backupId,
        backupSha256: bkpResume.bundle.manifest.payloadSha256,
        requireVerifiedBackup: true,
        verifiedBackupBundle: bkpResume.bundle,
      },
      deps
    );
    assert.equal(resumed.addedCardsCount, 1, 'Only remaining card bs92-004 is imported cleanly');
    assert.equal(resumed.importedCards[0].id, 'bs92-004');
    assert.equal(Object.keys(loadCatalogScanState(stateFilePath).importedCards).length, 4);
  });

  it('4. recovers from corrupted latest checkpoint.json by restoring snapshot and replaying committed JSONL deltas/chunks', () => {
    const dir = createTempDir();
    const stateFilePath = path.join(dir, 'catalog-sync-state.json');
    const layout = resolveStorageLayout(stateFilePath);
    resetCachedStateForTests(stateFilePath);

    const state = loadCatalogScanState(stateFilePath);
    state.discoveryCheckpoints = {
      nextSourceIndex: 2,
      activeSourceKey: 'ei:CardTable',
      continueParams: { eicontinue: 'abc|99' },
      pendingTitlesQueue: ['Pending Card X'],
      seenTitlesCount: 500,
      completedSources: ['ei:CardTable3', 'ei:CardTable2'],
      totalGlobalTitlesFound: 1000,
      processedGlobalTitles: 500,
      completed: false,
      lastGlobalDiscoveryAt: '2026-11-30T01:00:00.000Z',
    };
    const c1 = makeCard({ id: 'bs93-001', cardNumber: 'BS93-001', name: 'Snapshot Hero', setCode: 'BS93' });
    const e1 = makeDiscoveredEntry(c1);
    state.discoveredCards[e1.discoveryKey] = e1;
    saveCatalogScanStateToStorage(state, stateFilePath, { createSnapshot: true });

    // Append post-snapshot delta card + corrupt primary checkpoint.json + add a torn tail JSONL line
    const c2 = makeCard({ id: 'bs93-002', cardNumber: 'BS93-002', name: 'Post Snapshot Card', setCode: 'BS93' });
    const e2 = makeDiscoveredEntry(c2);
    state.discoveredCards[e2.discoveryKey] = e2;
    saveCatalogScanState(state, stateFilePath);

    // Corrupt checkpoint.json & append torn tail line to discoveredDeltasFile & importedCardsFile
    fs.writeFileSync(layout.checkpointFile, '{"schemaVersion":2,"corrupt_truncated":', 'utf8');
    fs.appendFileSync(layout.discoveredDeltasFile, '{"op":"upsert","broken":\n', 'utf8');
    fs.appendFileSync(layout.importedCardsFile, '{"id":"broken-tail"\n', 'utf8');

    resetCachedStateForTests(stateFilePath);
    const { state: recovered, recovery } = loadCatalogScanStateWithRecovery(stateFilePath);

    assert.equal(recovery.recoveredFromSnapshot, true);
    assert.ok(recovery.corruptFilesDetected.includes('checkpoint.json'));
    assert.ok(recovery.corruptJsonlLinesSkipped >= 2);
    assert.equal(recovered.discoveryCheckpoints?.continueParams.eicontinue, 'abc|99');
    assert.deepEqual(recovered.discoveryCheckpoints?.completedSources, ['ei:CardTable3', 'ei:CardTable2']);
    assert.ok(recovered.discoveredCards[e1.discoveryKey], 'Snapshot card restored');
    assert.ok(recovered.discoveredCards[e2.discoveryKey], 'Post-snapshot delta card replayed');
  });

  it('5. deduplicates records across multiple chunk files by stable identity while keeping distinct reprints, Revival, and Side A/B', async () => {
    const dir = createTempDir();
    const stateFilePath = path.join(dir, 'catalog-sync-state.json');
    const layout = resolveStorageLayout(stateFilePath);
    fs.mkdirSync(layout.discoveredChunksDir, { recursive: true });

    const orig = makeDiscoveredEntry(
      makeCard({ id: 'bs01-001', cardNumber: 'BS01-001', name: 'Drake Knight', setCode: 'BS01', isRevival: false }),
      { imported: false }
    );
    const duplicateImported = makeDiscoveredEntry(
      makeCard({ id: 'bs01-001', cardNumber: 'BS01-001', name: 'Drake Knight', setCode: 'BS01', isRevival: false }),
      { imported: true, importedAt: '2026-11-30T01:00:00.000Z', classification: 'matched' }
    );
    const revival = makeDiscoveredEntry(
      makeCard({ id: 'bs01-001-rv', cardNumber: 'BS01-001', name: 'Drake Knight', setCode: 'BS01', isRevival: true })
    );
    const reprint = makeDiscoveredEntry(
      makeCard({ id: 'px20-01', cardNumber: 'PX20-01', name: 'Drake Knight', setCode: 'PX20', isRevival: false })
    );
    const sideA = makeDiscoveredEntry(
      makeCard({ id: 'bs56-tx03-a', cardNumber: 'BS56-TX03(A)', name: 'Sky Alpha', setCode: 'BS56', subtypeLabel: 'Side A' })
    );
    const sideB = makeDiscoveredEntry(
      makeCard({ id: 'bs56-tx03-b', cardNumber: 'BS56-TX03(B)', name: 'Sky Omega', setCode: 'BS56', subtypeLabel: 'Side B' })
    );

    fs.writeFileSync(
      path.join(layout.discoveredChunksDir, 'chunk-0000.jsonl'),
      `${JSON.stringify(orig)}\n${JSON.stringify(revival)}\n${JSON.stringify(sideA)}\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(layout.discoveredChunksDir, 'chunk-0001.jsonl'),
      `${JSON.stringify(duplicateImported)}\n${JSON.stringify(reprint)}\n${JSON.stringify(sideB)}\n`,
      'utf8'
    );

    const { state } = loadCatalogScanStateFromStorage(stateFilePath);
    assert.equal(Object.keys(state.discoveredCards).length, 5, 'Duplicate orig collapsed while keeping Revival, Reprint, Side A & Side B');
    assert.equal(state.discoveredCards[orig.discoveryKey].imported, true, 'Imported version wins deduplication');

    const streamedIds: string[] = [];
    const streamRes = await streamChunkedCatalogEntries(stateFilePath, {
      batchSize: 2,
      onBatch: (batch) => {
        for (const e of batch) streamedIds.push(e.card.id);
      },
    });
    assert.equal(streamRes.totalStreamed, 6);
    assert.equal(streamRes.duplicateDropped, 1);
    assert.equal(streamRes.deduplicatedUnique, 5);
    assert.equal(streamRes.chunkFilesRead, 2);
  });

  it('6. streams large multi-chunk dataset incrementally in bounded batches without creating a monolithic state file', async () => {
    const dir = createTempDir();
    const stateFilePath = path.join(dir, 'catalog-sync-state.json');
    const layout = resolveStorageLayout(stateFilePath);
    resetStorageTrackerForPath(stateFilePath);

    const state = loadCatalogScanState(stateFilePath);
    const TOTAL = 2600; // Spans 6 chunk files (500 records per chunk)
    for (let i = 0; i < TOTAL; i++) {
      const setNum = String(Math.floor(i / 100) + 1).padStart(2, '0');
      const cardNum = `BS${setNum}-${String((i % 100) + 1).padStart(3, '0')}`;
      const c = makeCard({
        id: `${cardNum.toLowerCase()}`,
        cardNumber: cardNum,
        name: `Scale Card ${i}`,
        setCode: `BS${setNum}`,
      });
      const entry = makeDiscoveredEntry(c);
      state.discoveredCards[entry.discoveryKey] = entry;
    }
    saveCatalogScanStateToStorage(state, stateFilePath, { forceCompact: true });

    const chunkFiles = fs
      .readdirSync(layout.discoveredChunksDir)
      .filter((f) => /^chunk-\d+\.jsonl$/i.test(f));
    assert.equal(chunkFiles.length, 6, '2,600 records split cleanly into 6 chunk files of <=500');
    assert.equal(fs.existsSync(layout.stateFilePath), false, 'Monolithic catalog-sync-state.json is never created');

    const observedBatchSizes: number[] = [];
    let totalSeen = 0;
    const streamStats = await streamChunkedCatalogEntries(stateFilePath, {
      batchSize: 250,
      onBatch: (batch) => {
        observedBatchSizes.push(batch.length);
        totalSeen += batch.length;
      },
    });

    assert.equal(totalSeen, TOTAL);
    assert.equal(streamStats.deduplicatedUnique, TOTAL);
    assert.ok(observedBatchSizes.every((len) => len <= 250), 'Every streamed batch stays <= 250');
    assert.equal(observedBatchSizes.length, 11);
  });

  it('8. verifies git/docker/Vite exclusions and zero /tmp leaks in production build config', () => {
    const root = process.cwd();
    const gitignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
    const dockerignore = fs.readFileSync(path.join(root, '.dockerignore'), 'utf8');
    const viteConfig = fs.readFileSync(path.join(root, 'vite.config.ts'), 'utf8');

    assert.match(gitignore, /\.runtime\//);
    assert.match(dockerignore, /\.runtime\//);
    assert.match(viteConfig, /\.runtime/);

    const distDir = path.join(root, 'dist');
    if (fs.existsSync(distDir)) {
      const distEntries = fs.readdirSync(distDir);
      assert.equal(
        distEntries.some((e) => e.includes('.runtime') || e.includes('catalog-sync-state')),
        false,
        'dist/ must not contain runtime checkpoint files'
      );
    }
  });
});
