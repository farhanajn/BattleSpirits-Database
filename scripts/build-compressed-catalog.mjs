#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const APPROVED_CATALOG_SHA256 =
  '8c82ddc01e7143c6849829d2880edac05b38f9688c2429f43f2c1c655576f451';
export const REVERTED_BASELINE_SHA256 =
  '139e58a44fc5ffb6c679268eb06dcb8375b00247ca205e3275db9ad24fac1249';
export const EXPECTED_RAW_BYTES = 35_110_430;
export const EXPECTED_CARD_COUNT = 15_360;
export const EXPECTED_SET_COUNT = 329;
export const EXPECTED_MISSING_ART_COUNT = 12_713;
export const EXPECTED_UNAVAILABLE_ART_COUNT = 1;
export const EXPECTED_UNAVAILABLE_CARD_ID = 'rp26-std-rp26-06';
export const MAX_COMPRESSED_BYTES = 16 * 1024 * 1024; // Comfortably below Cloud Run's 32 MiB limit

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function deterministicGzip(rawBuf) {
  const gz = zlib.gzipSync(rawBuf, { level: 9 });
  // Zero MTIME (bytes 4-7) and normalize OS byte (byte 9 = 0x03 Unix, matching gzip -n)
  const out = Buffer.from(gz);
  if (out.length >= 10 && out[0] === 0x1f && out[1] === 0x8b) {
    out.writeUInt32LE(0, 4);
    out[9] = 0x03;
  }
  return out;
}

function validateParsedCatalog(parsed, label) {
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.cards)) {
    throw new Error(`[compressed-catalog] ${label}: invalid catalog shape (missing cards array).`);
  }
  if (parsed.cards.length !== EXPECTED_CARD_COUNT) {
    throw new Error(
      `[compressed-catalog] ${label}: expected ${EXPECTED_CARD_COUNT} cards, got ${parsed.cards.length}.`
    );
  }
  const uniqueIds = new Set(parsed.cards.map((c) => c?.id).filter(Boolean));
  if (uniqueIds.size !== EXPECTED_CARD_COUNT) {
    throw new Error(
      `[compressed-catalog] ${label}: expected ${EXPECTED_CARD_COUNT} unique IDs, got ${uniqueIds.size}.`
    );
  }
  if (!Array.isArray(parsed.sets) || parsed.sets.length !== EXPECTED_SET_COUNT) {
    throw new Error(
      `[compressed-catalog] ${label}: expected ${EXPECTED_SET_COUNT} sets, got ${
        Array.isArray(parsed.sets) ? parsed.sets.length : 'non-array'
      }.`
    );
  }
  const missingCount = parsed.cards.filter((c) => c?.artworkStatus === 'missing').length;
  const unavailable = parsed.cards.filter((c) => c?.artworkStatus === 'unavailable');
  const brokenCount = parsed.cards.filter((c) => c?.artworkStatus === 'broken').length;
  if (missingCount !== EXPECTED_MISSING_ART_COUNT) {
    throw new Error(
      `[compressed-catalog] ${label}: expected ${EXPECTED_MISSING_ART_COUNT} missing-artwork cards, got ${missingCount}.`
    );
  }
  if (
    unavailable.length !== EXPECTED_UNAVAILABLE_ART_COUNT ||
    unavailable[0]?.id !== EXPECTED_UNAVAILABLE_CARD_ID
  ) {
    throw new Error(
      `[compressed-catalog] ${label}: expected 1 unavailable card (${EXPECTED_UNAVAILABLE_CARD_ID}), got ${unavailable.length}.`
    );
  }
  if (brokenCount !== 0) {
    throw new Error(`[compressed-catalog] ${label}: expected 0 broken-artwork cards, got ${brokenCount}.`);
  }
  return {
    cardCount: parsed.cards.length,
    uniqueIdCount: uniqueIds.size,
    setCount: parsed.sets.length,
  };
}

function verifyCompressedArtifact(gzPath, label) {
  if (!fs.existsSync(gzPath)) {
    throw new Error(`[compressed-catalog] ${label}: missing artifact at ${gzPath}.`);
  }
  const gzBuf = fs.readFileSync(gzPath);
  if (gzBuf.length < 18 || gzBuf[0] !== 0x1f || gzBuf[1] !== 0x8b) {
    throw new Error(`[compressed-catalog] ${label}: invalid gzip header in ${gzPath}.`);
  }
  if (gzBuf.length > MAX_COMPRESSED_BYTES) {
    throw new Error(
      `[compressed-catalog] ${label}: compressed size ${gzBuf.length} exceeds safety cap ${MAX_COMPRESSED_BYTES}.`
    );
  }
  const decompressed = zlib.gunzipSync(gzBuf);
  const decompressedSha = sha256(decompressed);
  if (decompressedSha === REVERTED_BASELINE_SHA256) {
    throw new Error(
      `[compressed-catalog] ${label}: REFUSED reverted 2,353-card baseline detected inside ${gzPath}.`
    );
  }
  if (decompressedSha !== APPROVED_CATALOG_SHA256) {
    throw new Error(
      `[compressed-catalog] ${label}: decompressed SHA-256 mismatch (got ${decompressedSha}, expected ${APPROVED_CATALOG_SHA256}).`
    );
  }
  const parsed = JSON.parse(decompressed.toString('utf8'));
  const counts = validateParsedCatalog(parsed, label);
  return {
    gzipSha256: sha256(gzBuf),
    compressedBytes: gzBuf.length,
    decompressedSha256: decompressedSha,
    decompressedBytes: decompressed.length,
    ...counts,
  };
}

function writeAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmpPath, content);
  fs.renameSync(tmpPath, filePath);
}

function run() {
  const args = new Set(process.argv.slice(2));
  const isPostBuild = args.has('--post-build');
  const rootDir = process.cwd();
  const sourcePath = path.resolve(
    rootDir,
    process.env.CATALOG_SOURCE_PATH ||
      '.staging/bsdatabase-e3-s6-c-gallery-opt-candidate.json'
  );
  const publicGzPath = path.resolve(rootDir, 'public', 'cards.json.gz');
  const publicMetaPath = path.resolve(rootDir, 'public', 'cards.json.gz.meta.json');
  const distDir = path.resolve(rootDir, 'dist');
  const distGzPath = path.join(distDir, 'cards.json.gz');
  const distMetaPath = path.join(distDir, 'cards.json.gz.meta.json');
  const distUncompressedPath = path.join(distDir, 'cards.json');

  let metadata;

  if (fs.existsSync(sourcePath)) {
    const rawBuf = fs.readFileSync(sourcePath);
    const rawSha = sha256(rawBuf);
    if (rawSha === REVERTED_BASELINE_SHA256) {
      throw new Error(
        `[compressed-catalog] REFUSED: source ${sourcePath} matches reverted 2,353-card baseline.`
      );
    }
    if (rawSha !== APPROVED_CATALOG_SHA256) {
      throw new Error(
        `[compressed-catalog] REFUSED: source ${sourcePath} SHA-256 mismatch (got ${rawSha}, expected ${APPROVED_CATALOG_SHA256}).`
      );
    }
    if (rawBuf.length !== EXPECTED_RAW_BYTES) {
      throw new Error(
        `[compressed-catalog] REFUSED: source byte size mismatch (got ${rawBuf.length}, expected ${EXPECTED_RAW_BYTES}).`
      );
    }
    const parsed = JSON.parse(rawBuf.toString('utf8'));
    validateParsedCatalog(parsed, 'authoritative-source');

    const gzBuf = deterministicGzip(rawBuf);
    writeAtomic(publicGzPath, gzBuf);
    const verified = verifyCompressedArtifact(publicGzPath, 'public/cards.json.gz');

    metadata = {
      schemaVersion: 1,
      approvedSourceSha256: APPROVED_CATALOG_SHA256,
      gzipSha256: verified.gzipSha256,
      compressedBytes: verified.compressedBytes,
      decompressedSha256: verified.decompressedSha256,
      decompressedBytes: verified.decompressedBytes,
      cardCount: verified.cardCount,
      uniqueIdCount: verified.uniqueIdCount,
      setCount: verified.setCount,
    };
    writeAtomic(publicMetaPath, `${JSON.stringify(metadata, null, 2)}\n`);
  } else {
    // Explicit portable fallback when .staging/ is absent (e.g. external CI/Cloud Build):
    // NEVER fall back to public/cards.json; require a verified public/cards.json.gz artifact.
    if (!fs.existsSync(publicGzPath)) {
      throw new Error(
        `[compressed-catalog] Authoritative source missing (${sourcePath}) AND no pre-compressed artifact found at ${publicGzPath}. Refusing to fall back to public/cards.json.`
      );
    }
    const verified = verifyCompressedArtifact(publicGzPath, 'public/cards.json.gz (pre-built)');
    metadata = {
      schemaVersion: 1,
      approvedSourceSha256: APPROVED_CATALOG_SHA256,
      gzipSha256: verified.gzipSha256,
      compressedBytes: verified.compressedBytes,
      decompressedSha256: verified.decompressedSha256,
      decompressedBytes: verified.decompressedBytes,
      cardCount: verified.cardCount,
      uniqueIdCount: verified.uniqueIdCount,
      setCount: verified.setCount,
    };
    writeAtomic(publicMetaPath, `${JSON.stringify(metadata, null, 2)}\n`);
  }

  if (isPostBuild) {
    if (!fs.existsSync(distDir)) {
      throw new Error(`[compressed-catalog] Expected build output directory at ${distDir}.`);
    }
    // Always write verified compressed artifact + metadata into dist/
    fs.copyFileSync(publicGzPath, distGzPath);
    fs.copyFileSync(publicMetaPath, distMetaPath);
    // Remove uncompressed dist/cards.json so neither Cloud Run nor static middleware can serve
    // a stale 2,353-card baseline or oversized 33.6 MiB JSON payload.
    if (fs.existsSync(distUncompressedPath)) {
      fs.unlinkSync(distUncompressedPath);
    }
    const distVerified = verifyCompressedArtifact(distGzPath, 'dist/cards.json.gz');
    if (distVerified.gzipSha256 !== metadata.gzipSha256) {
      throw new Error('[compressed-catalog] dist/cards.json.gz SHA-256 does not match public/cards.json.gz.');
    }
    console.log(
      `[compressed-catalog] post-build verified dist/cards.json.gz (${distVerified.compressedBytes} bytes, gzipSha256=${distVerified.gzipSha256}, decompressedSha256=${distVerified.decompressedSha256}, cards=${distVerified.cardCount})`
    );
  } else {
    console.log(
      `[compressed-catalog] pre-build verified public/cards.json.gz (${metadata.compressedBytes} bytes, gzipSha256=${metadata.gzipSha256}, decompressedSha256=${metadata.decompressedSha256}, cards=${metadata.cardCount})`
    );
  }
}

run();
