#!/usr/bin/env npx tsx
import fs from 'node:fs';
import path from 'node:path';
import { sha256File, buildArtworkInventoryAndOptimize } from './phase0a/artworkOptimizer.ts';
import { mergeAndRecoverCatalog } from './phase0a/catalogMerger.ts';
import { exportPublishedFirestoreCatalog } from './phase0a/firestoreExport.ts';
import { writePhase0AArtifactsAndValidate } from './phase0a/validator.ts';
import type { Phase0APipelineOptions } from './phase0a/types.ts';

function parseCliArgs(argv: string[]): Phase0APipelineOptions {
  const getVal = (prefix: string): string | undefined => {
    const found = argv.find((a) => a.startsWith(prefix));
    return found ? found.slice(prefix.length) : undefined;
  };
  const hasFlag = (flag: string): boolean => argv.includes(flag);

  const rootDir = process.cwd();
  const outputDir = path.resolve(
    rootDir,
    getVal('--out=') || '.runtime/phase0a/out'
  );

  return {
    outputDir,
    pageSize: Math.max(50, Math.min(1000, Number(getVal('--page-size=') || 500) || 500)),
    reuseFirestoreCache: !hasFlag('--fresh-firestore'),
    allowLocalBaselineWhenQuotaBlocked: hasFlag('--allow-local-baseline'),
    useGceMetadata: hasFlag('--use-gce-metadata'),
    wikiRecoveryConcurrency: Math.max(
      1,
      Math.min(6, Number(getVal('--wiki-concurrency=') || 4) || 4)
    ),
    maxWikiRecoveryCards: Number(getVal('--max-wiki-recovery=') ?? -1),
    artworkConcurrency: Math.max(
      1,
      Math.min(10, Number(getVal('--artwork-concurrency=') || 6) || 6)
    ),
    maxArtworkAssets:
      getVal('--max-artwork=') !== undefined
        ? Number(getVal('--max-artwork='))
        : undefined,
    thumbMaxWidth: Number(getVal('--thumb-width=') || 400) || 400,
    thumbQuality: Number(getVal('--thumb-quality=') || 80) || 80,
    fullQuality: Number(getVal('--full-quality=') || 88) || 88,
    skipArtworkDownload: hasFlag('--skip-artwork'),
  };
}

function buildVersionTag(): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  const hh = String(now.getUTCHours()).padStart(2, '0');
  const mm = String(now.getUTCMinutes()).padStart(2, '0');
  const ss = String(now.getUTCSeconds()).padStart(2, '0');
  return `v${y}${m}${d}-${hh}${mm}${ss}`;
}

export async function runPhase0APipeline(opts: Phase0APipelineOptions) {
  const rootDir = process.cwd();
  const cacheDir = path.resolve(rootDir, '.runtime/phase0a/cache');
  const publicCardsPath = path.resolve(rootDir, 'public/cards.json');
  const originalPublicSha256 = sha256File(publicCardsPath);
  const version = buildVersionTag();

  console.log(`[Phase 0A] Battle Spirits Database local export started (${version})`);
  console.log(`[Phase 0A] Step 1/4: Reading published catalog from Firestore (server-side paginated)...`);

  const firestoreResult = await exportPublishedFirestoreCatalog({
    rootDir,
    cacheDir,
    pageSize: opts.pageSize,
    reuseCheckpointCache: opts.reuseFirestoreCache,
    useGceMetadata: opts.useGceMetadata,
  });

  if (!firestoreResult.complete) {
    console.warn(
      `[Phase 0A] Firestore export incomplete (${firestoreResult.cards.length} cards cached so far): ${firestoreResult.firestoreError}`
    );
    if (!opts.allowLocalBaselineWhenQuotaBlocked) {
      throw new Error(
        `Authoritative Firestore export failed: ${firestoreResult.firestoreError}. Re-run once quota resets or pass --allow-local-baseline to validate local baseline artifacts.`
      );
    }
    console.warn(
      `[Phase 0A] Continuing with --allow-local-baseline (marked explicitly as non-authoritative fallback in manifest & audit report).`
    );
  } else {
    console.log(
      `[Phase 0A] Firestore export complete: ${firestoreResult.cards.length} cards, ${firestoreResult.sets.length} sets (${firestoreResult.authMethod}).`
    );
  }

  console.log(`[Phase 0A] Step 2/4: Enriching, recovering missing metadata, and validating catalog relationships...`);
  const mergeOutput = await mergeAndRecoverCatalog({
    rootDir,
    cacheDir,
    authoritativeMode: firestoreResult.authoritativeMode,
    firestoreSets: firestoreResult.sets,
    firestoreCards: firestoreResult.cards,
    wikiRecoveryConcurrency: opts.wikiRecoveryConcurrency,
    maxWikiRecoveryCards: opts.maxWikiRecoveryCards,
  });

  console.log(
    `[Phase 0A] Catalog merged: ${mergeOutput.stats.totalExportedCards} cards, ${mergeOutput.stats.uniqueSetsCount} sets.`
  );

  console.log(`[Phase 0A] Step 3/4: Building artwork inventory & optimizing WebP assets...`);
  const artworkManifest = await buildArtworkInventoryAndOptimize({
    rootDir,
    outputDir: opts.outputDir,
    cacheDir,
    version,
    cards: mergeOutput.cards,
    thumbMaxWidth: opts.thumbMaxWidth,
    thumbQuality: opts.thumbQuality,
    fullQuality: opts.fullQuality,
    concurrency: opts.artworkConcurrency,
    maxAssets: opts.maxArtworkAssets,
    skipDownload: opts.skipArtworkDownload,
    onProgress: (done, total) => {
      console.log(`[Phase 0A] Artwork progress: ${done}/${total}`);
    },
  });

  console.log(`[Phase 0A] Step 4/4: Writing snapshots, SHA-256 checksums, and audit report...`);
  const written = writePhase0AArtifactsAndValidate({
    rootDir,
    outputDir: opts.outputDir,
    version,
    firestoreResult,
    mergeOutput,
    artworkManifest,
    originalPublicCardsJsonSha256Before: originalPublicSha256,
  });

  console.log(`[Phase 0A] Done. Audit report written to ${path.join(opts.outputDir, 'phase0a-audit-report.json')}`);
  return written;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('export-catalog-snapshot.ts')) {
  const opts = parseCliArgs(process.argv.slice(2));
  runPhase0APipeline(opts)
    .then((res) => {
      console.log(res.auditMarkdown);
      process.exit(0);
    })
    .catch((err) => {
      console.error('[Phase 0A] Failed:', err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
