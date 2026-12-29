# BSDatabase Test Fixtures & Suite Separation

This directory documents and supports the two-tier test architecture introduced in Phase E.6-P6.7.18.6.

## Tier A — Default Current-Catalog Regression Suite

```bash
npm test
```

Runs `tests/*.test.ts` (top-level only; excludes `tests/historical/`). It covers:
- All self-contained unit, UI, server, search, consolidation, and current-catalog regression checks.
- The P6.7.18.4 restored `REVERTED_BASELINE_SHA256` preimage check in `tests/compressedCatalogDelivery.test.ts` against `public/cards.json`.
- The P6.7.17.5.6 cryptographic proof against the pre-P6.7.17.5.6 raw JSON hash in `tests/p671756UnifiedSetMembership.test.ts`.

It requires **zero** ephemeral `.staging/` archives and must pass cleanly in a clean workspace (`0` failures, `0` skipped).

## Tier B — Historical Archive Verification Suite

```bash
BSDB_HISTORICAL_ARCHIVE_DIR=/path/to/archives npm run test:historical
```

Runs all 8 preserved byte-for-byte historical archive comparison tests in `tests/historical/*.historical.test.ts` via `tests/helpers/runHistoricalSuite.mjs`.

- **No silent skipping:** Missing archives never skip tests and never count as passed.
- **Explicit reporting:** The runner classifies every comparison separately as `VERIFIED`, `UNAVAILABLE`, or `FAILED`, and exits non-zero when any comparison is `UNAVAILABLE` (exit `2`) or `FAILED` (exit `1`).
- **Checksum validation & provenance warnings:** When `expectedSha256` / `expectedBytes` are recorded in `historical-archive-manifest.json`, the helper validates them strictly. When no pre-phase digest exists in workspace evidence (`null`), the helper prints an explicit `[PROVENANCE_UNRECORDED]` warning instead of fabricating a hash.

## Fixture Files

- `catalog-chain.json` — Verified on-disk artifact sizes and SHA-256 digests (`public/cards.json`, pre-P6.7.17.5.6 raw JSON, current `public/cards.json.gz`, decompressed catalog JSON, metadata sidecar, and protected `src/utils/offlineCardStore.ts`).
- `historical-archive-manifest.json` — Exact paths, phase provenance, known counts, and comparison mappings for the 7 deleted backup `.json.gz` snapshots and 3 `p67156/*.json` manifests.

## Known Unresolved Limitations

- The 7 historical `.json.gz` backups and 3 `p67156/*.json` manifests were deleted when `.staging/` was cleared before P6.7.18.6 and are absent from the workspace.
- No byte sizes or SHA-256 digests for those 10 files were recorded prior to deletion; external copies supplied via `BSDB_HISTORICAL_ARCHIVE_DIR` can be diffed structurally against the preserved assertions, but cannot be cryptographically authenticated against pre-deletion digests.
- `tests/fixtures/` is excluded from the production bundle and publishing context via `.dockerignore` (`tests/`).
