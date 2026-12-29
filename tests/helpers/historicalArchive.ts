import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const UNAVAILABLE_MARKER = '[HISTORICAL_ARCHIVE_UNAVAILABLE]';
export const PROVENANCE_WARNING_MARKER = '[PROVENANCE_UNRECORDED]';
export const ARCHIVE_DIR_ENV_VAR = 'BSDB_HISTORICAL_ARCHIVE_DIR';

export interface HistoricalArchiveEntry {
  relativePath: string;
  phase: string;
  kind: 'catalog-backup-gz' | 'manifest-json';
  expectedBytes: number | null;
  expectedSha256: string | null;
  knownCounts: Record<string, number>;
  provenanceStatus: string;
  availability: string;
}

export interface HistoricalComparisonEntry {
  id: string;
  phase: string;
  testFile: string;
  testName: string;
  requiredArchives: string[];
}

export interface HistoricalArchiveManifest {
  schemaVersion: number;
  generatedInPhase: string;
  archiveRootEnvVar: string;
  defaultRelativeRoot: string;
  provenanceNote: string;
  archives: Record<string, HistoricalArchiveEntry>;
  comparisons: HistoricalComparisonEntry[];
}

export interface ResolvedHistoricalArchive {
  id: string;
  entry: HistoricalArchiveEntry;
  resolvedPath: string;
  bytes: number;
  sha256: string;
  checksumVerified: boolean;
}

const MANIFEST_PATH = path.resolve(
  process.cwd(),
  'tests',
  'fixtures',
  'historical-archive-manifest.json'
);

let cachedManifest: HistoricalArchiveManifest | null = null;

export function loadHistoricalArchiveManifest(): HistoricalArchiveManifest {
  if (!cachedManifest) {
    cachedManifest = JSON.parse(
      fs.readFileSync(MANIFEST_PATH, 'utf8')
    ) as HistoricalArchiveManifest;
  }
  return cachedManifest;
}

function getCandidatePaths(relativePath: string): {
  candidates: string[];
  sourceLabel: string;
} {
  const envRoot = process.env[ARCHIVE_DIR_ENV_VAR]?.trim();
  if (envRoot) {
    const absRoot = path.resolve(envRoot);
    return {
      candidates: [
        path.join(absRoot, relativePath),
        path.join(absRoot, '.staging', relativePath),
      ],
      sourceLabel: `${ARCHIVE_DIR_ENV_VAR}=${absRoot}`,
    };
  }
  return {
    candidates: [path.resolve(process.cwd(), '.staging', relativePath)],
    sourceLabel: `${ARCHIVE_DIR_ENV_VAR} unset (default .staging/)`,
  };
}

function computeFileDigest(filePath: string): { bytes: number; sha256: string } {
  const buf = fs.readFileSync(filePath);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { bytes: buf.length, sha256 };
}

export function resolveHistoricalArchive(archiveId: string): ResolvedHistoricalArchive {
  const manifest = loadHistoricalArchiveManifest();
  const entry = manifest.archives[archiveId];
  assert.ok(entry, `Unknown historical archive ID in manifest: ${archiveId}`);

  const { candidates, sourceLabel } = getCandidatePaths(entry.relativePath);
  const foundPath = candidates.find((p) => fs.existsSync(p));

  if (!foundPath) {
    assert.fail(
      `${UNAVAILABLE_MARKER} ${archiveId} (${entry.phase}): missing ${entry.relativePath} ` +
        `[searched: ${candidates.join(', ')}; ${sourceLabel}]. ` +
        `Supply an external archive root via ${ARCHIVE_DIR_ENV_VAR}=/path/to/archives.`
    );
  }

  const { bytes, sha256 } = computeFileDigest(foundPath);

  if (entry.expectedBytes !== null) {
    assert.equal(
      bytes,
      entry.expectedBytes,
      `Historical archive byte-size mismatch for ${archiveId} (${foundPath}): ` +
        `expected ${entry.expectedBytes}, got ${bytes}`
    );
  }

  let checksumVerified = false;
  if (entry.expectedSha256 !== null) {
    assert.equal(
      sha256,
      entry.expectedSha256,
      `Historical archive SHA-256 mismatch for ${archiveId} (${foundPath}): ` +
        `expected ${entry.expectedSha256}, got ${sha256}`
    );
    checksumVerified = true;
  } else {
    process.stderr.write(
      `${PROVENANCE_WARNING_MARKER} ${archiveId} (${foundPath}): no pre-deletion SHA-256 recorded in workspace evidence ` +
        `(actual bytes=${bytes}, sha256=${sha256}). Structural comparison proceeds without cryptographic baseline authentication.\n`
    );
  }

  return {
    id: archiveId,
    entry,
    resolvedPath: foundPath,
    bytes,
    sha256,
    checksumVerified,
  };
}

export function resolveHistoricalArchives(
  archiveIds: string[]
): Record<string, ResolvedHistoricalArchive> {
  const manifest = loadHistoricalArchiveManifest();
  const missing: string[] = [];

  for (const id of archiveIds) {
    const entry = manifest.archives[id];
    assert.ok(entry, `Unknown historical archive ID in manifest: ${id}`);
    const { candidates } = getCandidatePaths(entry.relativePath);
    if (!candidates.some((p) => fs.existsSync(p))) {
      missing.push(`${id} (${entry.relativePath})`);
    }
  }

  if (missing.length > 0) {
    const envRoot = process.env[ARCHIVE_DIR_ENV_VAR]?.trim();
    const hint = envRoot
      ? `${ARCHIVE_DIR_ENV_VAR}=${path.resolve(envRoot)}`
      : `${ARCHIVE_DIR_ENV_VAR} unset (default .staging/)`;
    assert.fail(
      `${UNAVAILABLE_MARKER} missing ${missing.length} required historical archive(s): ` +
        `${missing.join(', ')} [${hint}]. Supply external archives via ${ARCHIVE_DIR_ENV_VAR}=/path/to/archives.`
    );
  }

  const resolved: Record<string, ResolvedHistoricalArchive> = {};
  for (const id of archiveIds) {
    resolved[id] = resolveHistoricalArchive(id);
  }
  return resolved;
}
