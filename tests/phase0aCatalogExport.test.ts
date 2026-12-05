import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { BattleSpiritsCard } from '../src/types/card.ts';
import { decodeFirestoreDocument } from '../scripts/phase0a/firestoreExport.ts';
import {
  decodeFirestoreCatalogCard,
  decodeFirestoreCatalogSet,
  enrichCardPreservingRicherFields,
  isCandidateOlderOrIncomplete,
  mergeAndRecoverCatalog,
} from '../scripts/phase0a/catalogMerger.ts';
import {
  buildArtworkInventoryAndOptimize,
  sha256File,
} from '../scripts/phase0a/artworkOptimizer.ts';
import { writePhase0AArtifactsAndValidate } from '../scripts/phase0a/validator.ts';
import type { FirestoreExportResult, FirestoreRawDoc } from '../scripts/phase0a/types.ts';

function makeCard(overrides: Partial<BattleSpiritsCard>): BattleSpiritsCard {
  return {
    id: overrides.id || 'bs01-001',
    cardNumber: overrides.cardNumber || 'BS01-001',
    name: overrides.name || 'Test Spirit',
    jpName: overrides.jpName || 'テストスピリット',
    color: 'Red',
    type: 'Spirit',
    rarity: 'C',
    setCode: 'BS01',
    setName: 'BS01 Set',
    formats: ['Eternal'],
    blockIcon: '1',
    cost: 3,
    reduction: { Red: 1 },
    symbols: { Red: 1 },
    families: ['Dragon'],
    levels: [
      { level: 1, cores: 1, bp: 3000 },
      { level: 2, cores: 3, bp: 5000 },
    ],
    effects: [{ timing: 'When Summoned', text: 'Draw 1 card.' }],
    keywords: [],
    flavorText: 'Sample flavor text.',
    illustrator: 'Sample Artist',
    artworkImage: '/api/wiki/image?file=BS01-001.png&fallback=BS01-001',
    artVariant: 'dragon',
    wikiUrl: 'https://battle-spirits.fandom.com/wiki/Test_Spirit',
    rulings: [],
    ...overrides,
  };
}

test('decodeFirestoreDocument parses Firestore REST typed fields accurately', () => {
  const decoded = decodeFirestoreDocument({
    name: 'projects/totemic-day-3xq1s/databases/ai-studio-bsdatabase/documents/catalogCards/bs01-001',
    createTime: '2026-01-01T00:00:00Z',
    updateTime: '2026-02-01T00:00:00Z',
    fields: {
      id: { stringValue: 'bs01-001' },
      isPublished: { booleanValue: true },
      cost: { integerValue: '4' },
      formats: {
        arrayValue: {
          values: [{ stringValue: 'Standard' }, { stringValue: 'Eternal' }],
        },
      },
      meta: {
        mapValue: {
          fields: {
            count: { doubleValue: 2.5 },
            empty: { nullValue: null },
          },
        },
      },
    },
  });

  assert.equal(decoded.docId, 'bs01-001');
  assert.equal(decoded.data.isPublished, true);
  assert.equal(decoded.data.cost, 4);
  assert.deepEqual(decoded.data.formats, ['Standard', 'Eternal']);
  assert.deepEqual(decoded.data.meta, { count: 2.5, empty: null });
});

test('decodeFirestoreCatalogCard recovers summary fields when payloadJson is missing or truncated', () => {
  const missingPayloadDoc: FirestoreRawDoc = {
    docId: 'bs68-bs68-001',
    docName: 'catalogCards/bs68-bs68-001',
    createTime: '2026-01-10T00:00:00Z',
    updateTime: '2026-02-10T00:00:00Z',
    data: {
      id: 'bs68-bs68-001',
      cardNumber: 'BS68-001',
      name: 'Flame Wyvern',
      jpName: 'フレイムワイバーン',
      color: 'Red',
      type: 'Spirit',
      rarity: 'C',
      setCode: 'BS68',
      setName: 'Contract Saga',
      formats: ['Eternal'],
      blockIcon: '11',
      cost: 3,
      families: ['Astral Dragon'],
      keywords: ['Flash'],
      isRevival: false,
      sourceTag: 'Flame Wyvern',
    },
  };

  const missingDecoded = decodeFirestoreCatalogCard(missingPayloadDoc);
  assert.equal(missingDecoded.hadPayloadJson, false);
  assert.equal(missingDecoded.payloadJsonEmptyOrTruncated, true);
  assert.equal(missingDecoded.card.id, 'bs68-bs68-001');
  assert.equal(missingDecoded.card.cardNumber, 'BS68-001');
  assert.equal(missingDecoded.card.name, 'Flame Wyvern');
  assert.equal(missingDecoded.card.wikiTitle, 'Flame Wyvern');

  const truncatedPayloadDoc: FirestoreRawDoc = {
    docId: 'bs68-bs68-002',
    docName: 'catalogCards/bs68-bs68-002',
    data: {
      id: 'bs68-bs68-002',
      payloadJson: JSON.stringify(
        makeCard({
          id: 'bs68-bs68-002',
          cardNumber: 'BS68-002',
          effects: [],
          isWikiLoaded: false,
          effectStatus: 'missing',
        })
      ),
    },
  };

  const truncatedDecoded = decodeFirestoreCatalogCard(truncatedPayloadDoc);
  assert.equal(truncatedDecoded.hadPayloadJson, true);
  assert.equal(truncatedDecoded.payloadJsonEmptyOrTruncated, true);
});

test('decodeFirestoreCatalogSet preserves setCode, name, formats, and totalCardsInSet', () => {
  const fsSet = decodeFirestoreCatalogSet({
    docId: 'BS68',
    docName: 'catalogSets/BS68',
    data: {
      setCode: 'BS68',
      name: 'Contract Edition: True BS68',
      jpName: 'BS68',
      category: 'Booster',
      productType: 'Booster Set',
      releaseDate: '2024-04-27',
      formats: ['Eternal'],
      blockLabel: 'Block 11',
      colors: ['Red', 'White'],
      totalCardsInSet: 106,
    },
  });

  assert.equal(fsSet.setCode, 'BS68');
  assert.equal(fsSet.totalCardsInSet, 106);
  assert.deepEqual(fsSet.colors, ['Red', 'White']);
});

test('isCandidateOlderOrIncomplete and enrichCardPreservingRicherFields prevent older/incomplete overwrite', () => {
  const richAuthoritative = makeCard({
    id: 'bs60-001',
    cardNumber: 'BS60-001',
    name: 'Crimson Phoenix',
    isWikiLoaded: true,
    completionStatus: 'complete',
    artworkVerified: true,
    artworkStatus: 'verified',
    artworkImage: '/api/wiki/image?file=BS60-001.png&fallback=BS60-001',
    effects: [{ timing: 'Lv1-Lv2', text: 'BP +3000 when attacking.' }],
    lastRepairedAt: '2026-03-01T00:00:00Z',
    flavorText: 'Richer flavor',
  });

  const olderIncompleteLocal = makeCard({
    id: 'bs60-001',
    cardNumber: 'BS60-001',
    name: 'Crimson Phoenix',
    isWikiLoaded: false,
    completionStatus: 'incomplete',
    artworkVerified: false,
    artworkStatus: 'missing',
    artworkImage: '',
    effects: [],
    lastRepairedAt: '2025-01-01T00:00:00Z',
    flavorText: '',
  });

  assert.equal(isCandidateOlderOrIncomplete(richAuthoritative, olderIncompleteLocal), true);
  const merged = enrichCardPreservingRicherFields(richAuthoritative, olderIncompleteLocal);
  assert.equal(merged.artworkImage, '/api/wiki/image?file=BS60-001.png&fallback=BS60-001');
  assert.equal(merged.effects.length, 1);
  assert.equal(merged.effects[0].text, 'BP +3000 when attacking.');
  assert.equal(merged.flavorText, 'Richer flavor');
  assert.equal(merged.isWikiLoaded, true);
});

test('mergeAndRecoverCatalog preserves incomplete cards, verifies Tensei & uncertain reprints, and logs identity mismatches', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bsdb-phase0a-merge-'));
  const cacheDir = path.join(tempRoot, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });

  // Authoritative Firestore docs including:
  // 1) A summary-only card matching public/cards.json by ID (should be enriched!)
  // 2) An incomplete card with no artwork and no effects (must NOT be omitted!)
  // 3) A Tensei Side A + Side B pair
  // 4) Two reprint candidates with differing effects (must NOT force consolidate!)
  // 5) A card whose ID collides with public/cards.json (`bs01-001`) but represents a DIFFERENT card (must log ambiguousEnrichmentRecords!)
  const firestoreCards: FirestoreRawDoc[] = [
    {
      docId: 'rp26-std-rp26-01',
      docName: 'catalogCards/rp26-std-rp26-01',
      data: {
        id: 'rp26-std-rp26-01',
        cardNumber: 'RP26-01',
        name: 'The MeteorDragon Meteorwurm',
        setCode: 'RP26-STD',
        color: 'Red',
        type: 'Spirit',
        cost: 6,
      },
    },
    {
      docId: 'test-incomplete-001',
      docName: 'catalogCards/test-incomplete-001',
      data: {
        id: 'test-incomplete-001',
        cardNumber: 'BS99-001',
        name: 'Missing Info Spirit',
        setCode: 'BS99',
        color: 'White',
        type: 'Spirit',
        cost: 4,
      },
    },
    {
      docId: 'bs52-001a',
      docName: 'catalogCards/bs52-001a',
      data: {
        id: 'bs52-001a',
        payloadJson: JSON.stringify(
          makeCard({
            id: 'bs52-001a',
            cardNumber: 'BS52-001(A)',
            name: 'Chronos Knight',
            setCode: 'BS52',
            cost: 4,
            effects: [{ timing: 'Tensei', text: 'Flip when conditions are met.' }],
            isWikiLoaded: true,
          })
        ),
      },
    },
    {
      docId: 'bs52-001b',
      docName: 'catalogCards/bs52-001b',
      data: {
        id: 'bs52-001b',
        payloadJson: JSON.stringify(
          makeCard({
            id: 'bs52-001b',
            cardNumber: 'BS52-001(B)',
            name: 'Chronos Overlord',
            setCode: 'BS52',
            cost: 6,
            effects: [{ timing: 'When Tensei', text: 'Destroy 1 Spirit.' }],
            isWikiLoaded: true,
          })
        ),
      },
    },
    {
      docId: 'reprint-diff-1',
      docName: 'catalogCards/reprint-diff-1',
      data: {
        id: 'reprint-diff-1',
        payloadJson: JSON.stringify(
          makeCard({
            id: 'reprint-diff-1',
            cardNumber: 'BS01-120',
            name: 'Ambiguous Reprint Magic',
            setCode: 'BS01',
            type: 'Magic',
            cost: 3,
            effects: [{ timing: 'Flash', text: 'Gain +2000 BP this turn.' }],
            isWikiLoaded: true,
          })
        ),
      },
    },
    {
      docId: 'reprint-diff-2',
      docName: 'catalogCards/reprint-diff-2',
      data: {
        id: 'reprint-diff-2',
        payloadJson: JSON.stringify(
          makeCard({
            id: 'reprint-diff-2',
            cardNumber: 'BS10-120',
            name: 'Ambiguous Reprint Magic',
            setCode: 'BS10',
            type: 'Magic',
            cost: 3,
            effects: [{ timing: 'Flash', text: 'Destroy 1 opposing Spirit with 4000 BP or less.' }],
            isWikiLoaded: true,
          })
        ),
      },
    },
    {
      docId: '26rbs01-26rbs01-001',
      docName: 'catalogCards/26rbs01-26rbs01-001',
      data: {
        id: '26rbs01-26rbs01-001',
        payloadJson: JSON.stringify(
          makeCard({
            id: '26rbs01-26rbs01-001',
            cardNumber: 'PX99-999',
            name: 'Completely Different Colliding Card',
            setCode: 'PX99',
            color: 'Blue',
            type: 'Nexus',
            cost: 9,
            isWikiLoaded: true,
          })
        ),
      },
    },
  ];

  try {
    const mergeResult = await mergeAndRecoverCatalog({
      rootDir: process.cwd(),
      cacheDir,
      authoritativeMode: 'firestore_authoritative',
      firestoreSets: [
        {
          docId: 'BS99',
          docName: 'catalogSets/BS99',
          data: {
            setCode: 'BS99',
            name: 'Test Set 99',
            formats: ['Eternal'],
            totalCardsInSet: 1,
          },
        },
      ],
      firestoreCards,
      wikiRecoveryConcurrency: 1,
      maxWikiRecoveryCards: 0,
      banListOverride: {
        effectiveDate: '2026-04-01',
        byCardNumber: { 'BS99-001': 'Restricted <1>' },
        byName: {},
      },
    });

    assert.equal(mergeResult.stats.totalExportedCards, 7);
    const incomplete = mergeResult.cards.find((c) => c.id === 'test-incomplete-001');
    assert.ok(incomplete, 'Incomplete card must never be omitted');
    assert.equal(incomplete.restriction, 'Restricted <1>');
    assert.ok(mergeResult.incompleteMetadataCardIds.includes('test-incomplete-001'));

    // RP26-01 summary-only Firestore doc enriched via verified local catalog
    const rp26 = mergeResult.cards.find((c) => c.id === 'rp26-std-rp26-01');
    assert.ok(rp26);
    assert.ok(rp26.effects.length > 0, 'Summary card missing payloadJson should be enriched from verified local record');

    // Tensei Side A/B linkage preserved
    assert.equal(mergeResult.stats.tenseiConfirmedPairCount, 1);
    assert.equal(mergeResult.reprintCardMetaById['bs52-001a']?.tenseiSide, 'A');
    assert.equal(mergeResult.reprintCardMetaById['bs52-001b']?.tenseiSide, 'B');

    // Uncertain reprint group kept separate
    assert.equal(mergeResult.stats.reprintUncertainGroupCount, 1);
    assert.notEqual(
      mergeResult.reprintCardMetaById['reprint-diff-1']?.canonicalGroupId,
      mergeResult.reprintCardMetaById['reprint-diff-2']?.canonicalGroupId
    );

    // Colliding ID rejected & logged cleanly
    assert.ok(
      mergeResult.ambiguousEnrichmentRecords.some((r) => r.cardId === '26rbs01-26rbs01-001'),
      'Mismatched card identity on colliding ID must be rejected and logged'
    );
    const colliding = mergeResult.cards.find((c) => c.id === '26rbs01-26rbs01-001');
    assert.equal(colliding?.name, 'Completely Different Colliding Card');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('buildArtworkInventoryAndOptimize + writePhase0AArtifactsAndValidate verify WebP 400px, alpha transparency, SHA-256 dedup, Essential Pack vs Gallery separation, and checksums', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bsdb-phase0a-art-'));
  const fixtureDir = path.join(tempRoot, 'fixtures');
  const cacheDir = path.join(tempRoot, 'cache');
  const outDir = path.join(tempRoot, 'out');
  fs.mkdirSync(fixtureDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  const alphaPngPath = path.join(fixtureDir, 'alpha-card.png');
  const galleryPngPath = path.join(fixtureDir, 'gallery-alt.png');

  // Create real RGBA transparent PNG (640x934) and gallery PNG (500x720) with ImageMagick
  execFileSync('convert', [
    '-size',
    '640x934',
    'xc:none',
    '-fill',
    'rgba(210,40,40,0.85)',
    '-draw',
    'roundrectangle 40,40 600,894 32,32',
    alphaPngPath,
  ]);
  execFileSync('convert', [
    '-size',
    '500x720',
    'xc:#1e293b',
    '-fill',
    '#f59e0b',
    '-draw',
    'circle 250,360 250,180',
    galleryPngPath,
  ]);

  const alphaBytes = fs.readFileSync(alphaPngPath);
  const galleryBytes = fs.readFileSync(galleryPngPath);

  const server = http.createServer((req, res) => {
    if (req.url === '/card-a.png' || req.url === '/card-a-reprint.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(alphaBytes);
      return;
    }
    if (req.url === '/gallery-only.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(galleryBytes);
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    const cards: BattleSpiritsCard[] = [
      makeCard({
        id: 'card-1',
        cardNumber: 'BS01-001',
        name: 'Primary Alpha Card',
        artworkImage: `${baseUrl}/card-a.png`,
        galleryImages: [
          { url: `${baseUrl}/card-a.png`, caption: 'Standard' },
          { url: `${baseUrl}/gallery-only.png`, caption: 'Secret Parallel' },
        ],
      }),
      makeCard({
        id: 'card-2',
        cardNumber: 'SD01-001',
        name: 'Primary Alpha Reprint Different URL',
        artworkImage: `${baseUrl}/card-a-reprint.png`,
      }),
    ];

    const version = 'vtest-0a';
    const artManifest = await buildArtworkInventoryAndOptimize({
      rootDir: process.cwd(),
      outputDir: outDir,
      cacheDir,
      version,
      cards,
      thumbMaxWidth: 400,
      thumbQuality: 80,
      fullQuality: 88,
      concurrency: 2,
    });

    // 3 unique URLs -> 2 unique SHA-256 content assets (1 primary essential, 1 gallery optional)
    assert.equal(artManifest.summary.uniquePrimaryUrls, 2);
    assert.equal(artManifest.summary.uniqueGalleryOnlyUrls, 1);
    assert.equal(artManifest.summary.uniqueContentAssets, 2);
    assert.equal(artManifest.summary.deduplicatedBySha256SavingsCount, 1);
    assert.equal(artManifest.summary.primaryEssentialAssetsCount, 1);
    assert.equal(artManifest.summary.galleryOptionalOnlyAssetsCount, 1);
    assert.equal(artManifest.summary.failedOrMissingSourceUrlsCount, 0);

    const primaryAsset = artManifest.assets.find((a) => a.includedInDefaultEssentialPack);
    const galleryAsset = artManifest.assets.find((a) => !a.includedInDefaultEssentialPack);
    assert.ok(primaryAsset);
    assert.ok(galleryAsset);

    // Primary WebP verification: <= 400px width, aspect ratio preserved (640x934 -> 400x584), alpha preserved
    assert.equal(primaryAsset.thumbWidth, 400);
    assert.equal(primaryAsset.thumbHeight, 584);
    assert.equal(primaryAsset.hasAlpha, true);
    assert.equal(primaryAsset.thumbHasAlpha, true);
    assert.equal(primaryAsset.fullHasAlpha, true);
    assert.deepEqual(primaryAsset.primaryCardIds, ['card-1', 'card-2']);

    // Gallery asset verification: excluded from default essential pack
    assert.equal(galleryAsset.tier, 'gallery_optional');
    assert.equal(galleryAsset.includedInDefaultEssentialPack, false);
    assert.equal(galleryAsset.thumbWidth, 400);
    assert.equal(galleryAsset.thumbHeight, 576);
    assert.equal(
      artManifest.summary.essentialPackThumbBytesTotal,
      primaryAsset.thumbBytes
    );
    assert.equal(
      artManifest.summary.optionalGalleryThumbBytesTotal,
      galleryAsset.thumbBytes
    );

    const publicShaBefore = sha256File(path.resolve(process.cwd(), 'public/cards.json'));
    const fakeFsResult: FirestoreExportResult = {
      authoritativeMode: 'firestore_authoritative',
      authMethod: 'service_account_jwt',
      projectId: 'totemic-day-3xq1s',
      databaseId: 'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0',
      sets: [],
      cards: [],
      setsPagesFetched: 1,
      cardsPagesFetched: 1,
      resumedFromCheckpoint: false,
      complete: true,
      exportedAt: new Date().toISOString(),
    };

    const mergeOutput = await mergeAndRecoverCatalog({
      rootDir: process.cwd(),
      cacheDir,
      authoritativeMode: 'firestore_authoritative',
      firestoreSets: [],
      firestoreCards: [],
      wikiRecoveryConcurrency: 1,
      maxWikiRecoveryCards: 0,
      banListOverride: { effectiveDate: 'test', byCardNumber: {}, byName: {} },
    });

    const validated = writePhase0AArtifactsAndValidate({
      rootDir: process.cwd(),
      outputDir: outDir,
      version,
      firestoreResult: fakeFsResult,
      mergeOutput: { ...mergeOutput, cards },
      artworkManifest: artManifest,
      originalPublicCardsJsonSha256Before: publicShaBefore,
    });

    assert.equal(validated.auditReport.safetyChecks.originalSourcesModified, false);
    assert.equal(validated.auditReport.safetyChecks.liveManifestModified, false);
    assert.equal(validated.auditReport.safetyChecks.firestoreModified, false);
    assert.ok(validated.catalogManifest.snapshot.gzipBytes < validated.catalogManifest.snapshot.uncompressedBytes);
    assert.ok(validated.catalogManifest.snapshot.brotliBytes < validated.catalogManifest.snapshot.uncompressedBytes);

    // Verify every entry in checksums.sha256 matches actual file SHA-256 on disk
    const checksumLines = fs
      .readFileSync(path.join(outDir, 'checksums.sha256'), 'utf8')
      .trim()
      .split('\n');
    assert.ok(checksumLines.length >= 10);
    for (const line of checksumLines) {
      const [expectedHex, relPath] = line.split('  ');
      const fullPath = path.join(outDir, relPath);
      assert.ok(fs.existsSync(fullPath), `Missing artifact ${relPath}`);
      assert.equal(sha256File(fullPath), expectedHex, `SHA-256 mismatch for ${relPath}`);
    }
  } finally {
    server.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
