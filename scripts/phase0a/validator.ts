import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { sha256Buffer, sha256File } from './artworkOptimizer.ts';
import type {
  ArtifactChecksumEntry,
  ArtworkManifest,
  CatalogMergeOutput,
  FirestoreExportResult,
  Phase0AAuditReport,
  Phase0ACatalogManifest,
} from './types.ts';

function formatBytesMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB (${bytes.toLocaleString('en-US')} bytes)`;
}

export function writePhase0AArtifactsAndValidate(params: {
  rootDir: string;
  outputDir: string;
  version: string;
  firestoreResult: FirestoreExportResult;
  mergeOutput: CatalogMergeOutput;
  artworkManifest: ArtworkManifest;
  originalPublicCardsJsonSha256Before: string;
}): {
  catalogManifest: Phase0ACatalogManifest;
  auditReport: Phase0AAuditReport;
  auditMarkdown: string;
} {
  const {
    rootDir,
    outputDir,
    version,
    firestoreResult,
    mergeOutput,
    artworkManifest,
    originalPublicCardsJsonSha256Before,
  } = params;

  fs.mkdirSync(outputDir, { recursive: true });
  const snapshotDir = path.join(outputDir, 'catalog', 'snapshots', version);
  const catalogRootDir = path.join(outputDir, 'catalog');
  fs.mkdirSync(snapshotDir, { recursive: true });
  fs.mkdirSync(catalogRootDir, { recursive: true });

  // 1. Write catalog snapshot (uncompressed + gzip + brotli measurement)
  const snapshotRel = `catalog/snapshots/${version}/catalog-snapshot.json`;
  const snapshotGzRel = `catalog/snapshots/${version}/catalog-snapshot.json.gz`;
  const setsRel = `catalog/snapshots/${version}/sets.json`;
  const banListRel = `catalog/snapshots/${version}/banlist.json`;
  const artworkManifestRel = `artwork/artwork-manifest-${version}.json`;
  const catalogManifestRel = `catalog/catalog-manifest.json`;

  const snapshotPayload = {
    schemaVersion: 1,
    projectName: 'Battle Spirits Database',
    websiteUrl: 'https://bsdatabase.ai.studio/',
    version,
    generatedAt: new Date().toISOString(),
    authoritativeMode: firestoreResult.authoritativeMode,
    banList: mergeOutput.banList,
    sets: mergeOutput.sets,
    cards: mergeOutput.cards,
    reprintMetaByCardId: mergeOutput.reprintCardMetaById,
  };

  const snapshotJsonBuf = Buffer.from(JSON.stringify(snapshotPayload), 'utf8');
  const snapshotGzBuf = zlib.gzipSync(snapshotJsonBuf, { level: 9 });
  const snapshotBrBuf = zlib.brotliCompressSync(snapshotJsonBuf, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 6,
    },
  });

  fs.writeFileSync(path.join(outputDir, snapshotRel), snapshotJsonBuf);
  fs.writeFileSync(path.join(outputDir, snapshotGzRel), snapshotGzBuf);

  const setsBuf = Buffer.from(JSON.stringify(mergeOutput.sets, null, 2), 'utf8');
  fs.writeFileSync(path.join(outputDir, setsRel), setsBuf);

  const banListBuf = Buffer.from(JSON.stringify(mergeOutput.banList, null, 2), 'utf8');
  fs.writeFileSync(path.join(outputDir, banListRel), banListBuf);

  const artworkManifestBuf = Buffer.from(
    JSON.stringify(artworkManifest, null, 2),
    'utf8'
  );
  fs.mkdirSync(path.dirname(path.join(outputDir, artworkManifestRel)), {
    recursive: true,
  });
  fs.writeFileSync(path.join(outputDir, artworkManifestRel), artworkManifestBuf);

  const snapshotUncompressedSha256 = sha256Buffer(snapshotJsonBuf);
  const snapshotGzSha256 = sha256Buffer(snapshotGzBuf);
  const snapshotBrSha256 = sha256Buffer(snapshotBrBuf);
  const setsSha256 = sha256Buffer(setsBuf);
  const banListSha256 = sha256Buffer(banListBuf);
  const artworkManifestSha256 = sha256Buffer(artworkManifestBuf);

  const artifactChecksums: ArtifactChecksumEntry[] = [
    {
      relPath: snapshotRel,
      bytes: snapshotJsonBuf.length,
      sha256: snapshotUncompressedSha256,
      role: 'catalog_snapshot_uncompressed',
    },
    {
      relPath: snapshotGzRel,
      bytes: snapshotGzBuf.length,
      sha256: snapshotGzSha256,
      role: 'catalog_snapshot_gzip',
    },
    {
      relPath: setsRel,
      bytes: setsBuf.length,
      sha256: setsSha256,
      role: 'sets_metadata',
    },
    {
      relPath: banListRel,
      bytes: banListBuf.length,
      sha256: banListSha256,
      role: 'banlist_metadata',
    },
    {
      relPath: artworkManifestRel,
      bytes: artworkManifestBuf.length,
      sha256: artworkManifestSha256,
      role: 'artwork_manifest',
    },
  ];

  // Include every optimized artwork file in artifactChecksums
  for (const a of artworkManifest.assets) {
    artifactChecksums.push({
      relPath: a.thumbRelPath,
      bytes: a.thumbBytes,
      sha256: a.thumbSha256,
      role: a.includedInDefaultEssentialPack
        ? 'artwork_thumb_primary_essential'
        : 'artwork_thumb_gallery_optional',
    });
    artifactChecksums.push({
      relPath: a.fullRelPath,
      bytes: a.fullBytes,
      sha256: a.fullSha256,
      role: a.includedInDefaultEssentialPack
        ? 'artwork_full_primary_essential'
        : 'artwork_full_gallery_optional',
    });
  }

  const catalogManifest: Phase0ACatalogManifest = {
    schemaVersion: 1,
    projectName: 'Battle Spirits Database',
    websiteUrl: 'https://bsdatabase.ai.studio/',
    activeVersion: version,
    generatedAt: new Date().toISOString(),
    authoritativeMode: firestoreResult.authoritativeMode,
    firestoreProjectId: firestoreResult.projectId,
    firestoreDatabaseId: firestoreResult.databaseId,
    snapshot: {
      uncompressedRelPath: snapshotRel,
      uncompressedBytes: snapshotJsonBuf.length,
      uncompressedSha256: snapshotUncompressedSha256,
      gzipRelPath: snapshotGzRel,
      gzipBytes: snapshotGzBuf.length,
      gzipSha256: snapshotGzSha256,
      brotliBytes: snapshotBrBuf.length,
      brotliSha256: snapshotBrSha256,
    },
    setsMetadata: {
      relPath: setsRel,
      bytes: setsBuf.length,
      sha256: setsSha256,
      count: mergeOutput.sets.length,
    },
    banListMetadata: {
      relPath: banListRel,
      bytes: banListBuf.length,
      sha256: banListSha256,
      byCardNumberCount: Object.keys(mergeOutput.banList.byCardNumber).length,
      byNameCount: Object.keys(mergeOutput.banList.byName).length,
    },
    artworkManifest: {
      relPath: artworkManifestRel,
      bytes: artworkManifestBuf.length,
      sha256: artworkManifestSha256,
      uniqueContentAssets: artworkManifest.summary.uniqueContentAssets,
      primaryEssentialAssetsCount: artworkManifest.summary.primaryEssentialAssetsCount,
      galleryOptionalOnlyAssetsCount: artworkManifest.summary.galleryOptionalOnlyAssetsCount,
    },
    counts: {
      totalCards: mergeOutput.stats.totalExportedCards,
      uniqueSets: mergeOutput.stats.uniqueSetsCount,
      reprintConfirmedGroups: mergeOutput.stats.reprintConfirmedGroupCount,
      reprintUncertainGroups: mergeOutput.stats.reprintUncertainGroupCount,
      tenseiConfirmedPairs: mergeOutput.stats.tenseiConfirmedPairCount,
      tenseiUncertainCandidates: mergeOutput.stats.tenseiUncertainCandidateCount,
    },
    artifacts: artifactChecksums.filter((a) => !a.role.startsWith('artwork_')),
  };

  const catalogManifestBuf = Buffer.from(JSON.stringify(catalogManifest, null, 2), 'utf8');
  fs.writeFileSync(path.join(outputDir, catalogManifestRel), catalogManifestBuf);
  artifactChecksums.push({
    relPath: catalogManifestRel,
    bytes: catalogManifestBuf.length,
    sha256: sha256Buffer(catalogManifestBuf),
    role: 'catalog_manifest_local_staged',
  });

  // Verify original public/cards.json untouched
  const publicCardsJsonSha256After = sha256File(
    path.resolve(rootDir, 'public/cards.json')
  );
  const originalSourcesModified =
    publicCardsJsonSha256After !== originalPublicCardsJsonSha256Before;

  const legacyUnresolvedIds = mergeOutput.legacyIdResolutions.filter((r) => !r.resolved);
  const transparencyPreservedCount = artworkManifest.assets.filter(
    (a) => !a.hasAlpha || (a.thumbHasAlpha && a.fullHasAlpha)
  ).length;
  const maxWidthVerifiedAtMost400 = artworkManifest.assets.every(
    (a) => a.thumbWidth <= 400
  );

  const compressionRatioGzipPercent =
    snapshotJsonBuf.length > 0
      ? Number(
          (((snapshotJsonBuf.length - snapshotGzBuf.length) / snapshotJsonBuf.length) * 100).toFixed(2)
        )
      : 0;

  const auditReport: Phase0AAuditReport = {
    projectName: 'Battle Spirits Database',
    phase: '0A',
    version,
    generatedAt: new Date().toISOString(),
    firestoreExport: {
      authoritativeMode: firestoreResult.authoritativeMode,
      authMethod: firestoreResult.authMethod,
      complete: firestoreResult.complete,
      publishedCardsCount: firestoreResult.cards.length,
      publishedSetsCount: firestoreResult.sets.length,
      cardsPagesFetched: firestoreResult.cardsPagesFetched,
      setsPagesFetched: firestoreResult.setsPagesFetched,
      resumedFromCheckpoint: firestoreResult.resumedFromCheckpoint,
      error: firestoreResult.firestoreError,
    },
    catalogValidation: {
      ...mergeOutput.stats,
      allPublicCardsJsonIdsResolvable:
        mergeOutput.stats.publicCardsJsonResolvableIds ===
        mergeOutput.stats.publicCardsJsonTotalIds,
      allBundledCardIdsResolvable:
        mergeOutput.stats.bundledCardsResolvableIds ===
        mergeOutput.stats.bundledCardsTotalIds,
      duplicateIds: mergeOutput.duplicateIds,
      orphanSetCodes: mergeOutput.orphanSetCodes,
      incompleteMetadataCardIds: mergeOutput.incompleteMetadataCardIds,
      missingArtworkCardIds: mergeOutput.missingArtworkCardIds,
      unresolvedMetadataRecords: mergeOutput.unresolvedMetadataRecords,
      ambiguousEnrichmentRecords: mergeOutput.ambiguousEnrichmentRecords,
      legacyUnresolvedIds,
      uncertainReprintGroups: mergeOutput.uncertainReprintGroups,
      unresolvedTenseiCandidates: mergeOutput.unresolvedTenseiCandidates,
    },
    catalogSizes: {
      snapshotUncompressedBytes: snapshotJsonBuf.length,
      snapshotGzipBytes: snapshotGzBuf.length,
      snapshotBrotliBytes: snapshotBrBuf.length,
      compressionRatioGzipPercent,
      setsJsonBytes: setsBuf.length,
      banlistJsonBytes: banListBuf.length,
      artworkManifestBytes: artworkManifestBuf.length,
      catalogManifestBytes: catalogManifestBuf.length,
    },
    artworkInventory: {
      ...artworkManifest.summary,
      failedSourcesSample: artworkManifest.failedSources.slice(0, 50),
      failedSourcesCount: artworkManifest.failedSources.length,
      transparencyPreservedCount,
      maxWidthVerifiedAtMost400,
    },
    artifactChecksums,
    safetyChecks: {
      originalPublicCardsJsonSha256: publicCardsJsonSha256After,
      originalSourcesModified: originalSourcesModified as false,
      liveManifestModified: false,
      firestoreModified: false,
    },
  };

  if (originalSourcesModified) {
    throw new Error('Safety check failed: public/cards.json SHA-256 changed!');
  }

  const auditJsonRel = 'phase0a-audit-report.json';
  const auditMdRel = 'phase0a-audit-report.md';
  const auditJsonBuf = Buffer.from(JSON.stringify(auditReport, null, 2), 'utf8');
  fs.writeFileSync(path.join(outputDir, auditJsonRel), auditJsonBuf);

  const auditMarkdown = [
    `# Battle Spirits Database — Phase 0A Local Export & Validation Report`,
    ``,
    `- **Version:** \`${version}\``,
    `- **Generated At:** ${auditReport.generatedAt}`,
    `- **Authoritative Mode:** \`${firestoreResult.authoritativeMode}\` (${firestoreResult.authMethod})`,
    firestoreResult.firestoreError
      ? `- **Firestore Error:** ${firestoreResult.firestoreError}`
      : `- **Firestore Export:** Complete (${firestoreResult.cards.length} cards, ${firestoreResult.sets.length} sets)`,
    ``,
    `## Catalog Counts & Validation`,
    `- Total Exported Cards: **${mergeOutput.stats.totalExportedCards}**`,
    `- Unique Sets: **${mergeOutput.stats.uniqueSetsCount}**`,
    `- Missing/Empty Firestore payloadJson: **${mergeOutput.stats.missingOrEmptyPayloadJsonCount}** (Truncated: **${mergeOutput.stats.truncatedPayloadJsonCount}**)`,
    `- Enriched from Verified Local/Runtime Sources: **${mergeOutput.stats.enrichedFromLocalCount}**`,
    `- Recovered from Bounded Wiki Hydration: **${mergeOutput.stats.hydratedFromWikiCount}**`,
    `- Duplicate IDs: **${mergeOutput.stats.duplicateIdsCount}**`,
    `- Orphan Set Codes: **${mergeOutput.stats.orphanSetCodesCount}**`,
    `- Incomplete Metadata Cards: **${mergeOutput.stats.incompleteMetadataCount}**`,
    `- Missing Artwork Cards: **${mergeOutput.stats.missingArtworkCardCount}**`,
    `- Confirmed Reprint Groups: **${mergeOutput.stats.reprintConfirmedGroupCount}** | Uncertain Reprint Groups (kept separate): **${mergeOutput.stats.reprintUncertainGroupCount}**`,
    `- Confirmed Tensei Side A/B Pairs: **${mergeOutput.stats.tenseiConfirmedPairCount}** | Unresolved Tensei Candidates: **${mergeOutput.stats.tenseiUncertainCandidateCount}**`,
    `- public/cards.json Resolvable IDs: **${mergeOutput.stats.publicCardsJsonResolvableIds} / ${mergeOutput.stats.publicCardsJsonTotalIds}**`,
    `- Bundled Cards Resolvable IDs: **${mergeOutput.stats.bundledCardsResolvableIds} / ${mergeOutput.stats.bundledCardsTotalIds}**`,
    ``,
    `## Catalog Artifact Sizes`,
    `- Uncompressed Snapshot: **${formatBytesMiB(snapshotJsonBuf.length)}**`,
    `- Gzip (level 9) Snapshot: **${formatBytesMiB(snapshotGzBuf.length)}** (${compressionRatioGzipPercent}% savings)`,
    `- Brotli Snapshot: **${formatBytesMiB(snapshotBrBuf.length)}**`,
    ``,
    `## Artwork Inventory & Optimization Results`,
    `- Primary URL Refs / Unique Primary URLs: **${artworkManifest.summary.totalPrimaryUrlRefs}** / **${artworkManifest.summary.uniquePrimaryUrls}**`,
    `- Gallery-Only URL Refs / Unique Gallery-Only URLs: **${artworkManifest.summary.totalGalleryOnlyUrlRefs}** / **${artworkManifest.summary.uniqueGalleryOnlyUrls}**`,
    `- Unique Content Assets (SHA-256 Deduplicated): **${artworkManifest.summary.uniqueContentAssets}** (Dedup savings: ${artworkManifest.summary.deduplicatedBySha256SavingsCount} URLs)`,
    `- Default Essential Pack Assets (Primary): **${artworkManifest.summary.primaryEssentialAssetsCount}**`,
    `- Optional Gallery-Only Assets (Excluded from Default Essential Pack): **${artworkManifest.summary.galleryOptionalOnlyAssetsCount}**`,
    `- Failed / Missing Artwork Sources: **${artworkManifest.summary.failedOrMissingSourceUrlsCount}**`,
    `- Original Artwork Total: **${formatBytesMiB(artworkManifest.summary.originalBytesTotal)}**`,
    `- Optimized 400px WebP Thumbnails Total (All): **${formatBytesMiB(artworkManifest.summary.thumbBytesTotal)}** (Essential Pack: **${formatBytesMiB(artworkManifest.summary.essentialPackThumbBytesTotal)}** | Optional Gallery: **${formatBytesMiB(artworkManifest.summary.optionalGalleryThumbBytesTotal)}**)`,
    `- Optimized Full-Res WebP Total (All): **${formatBytesMiB(artworkManifest.summary.fullBytesTotal)}** (Essential Pack: **${formatBytesMiB(artworkManifest.summary.essentialPackFullBytesTotal)}** | Optional Gallery: **${formatBytesMiB(artworkManifest.summary.optionalGalleryFullBytesTotal)}**)`,
    `- Max Thumbnail Width <= 400px Verified: **${maxWidthVerifiedAtMost400}**`,
    `- Transparency Preserved (all alpha assets): **${transparencyPreservedCount} / ${artworkManifest.assets.length}**`,
    ``,
  ].join('\n');

  fs.writeFileSync(path.join(outputDir, auditMdRel), auditMarkdown, 'utf8');

  const checksumLines = artifactChecksums.map((a) => `${a.sha256}  ${a.relPath}`);
  checksumLines.push(`${sha256Buffer(auditJsonBuf)}  ${auditJsonRel}`);
  fs.writeFileSync(path.join(outputDir, 'checksums.sha256'), checksumLines.join('\n') + '\n', 'utf8');

  return { catalogManifest, auditReport, auditMarkdown };
}
