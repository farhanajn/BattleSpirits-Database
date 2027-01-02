#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  validateCatalogWideSafeguards,
  validateProductSetMetadata,
} from '../src/utils/importQualitySafeguards.ts';
import {
  isAuthorizedLegacyBlankJpProductSet,
  isAuthorizedLegacyFeaturedCardInvalidSet,
} from '../src/utils/legacySafeguardAllowlists.ts';

/** Historical virtual/aggregator sets that carry jpName with 0 native cards and legacy placeholder featuredCardId. */
const LEGACY_VIRTUAL_JP_SETS = new Set(['TOKENS', 'REVIVAL']);

export const APPROVED_CATALOG_SHA256 =
  'a143437177fb2be1955e28d7c13d3817d9eb594c9eff7029afd1f9c66c7013b3';
export const REVERTED_BASELINE_SHA256 =
  '139e58a44fc5ffb6c679268eb06dcb8375b00247ca205e3275db9ad24fac1249';
export const EXPECTED_RAW_BYTES = 36_123_990;
export const EXPECTED_CARD_COUNT = 15_703;
export const EXPECTED_SET_COUNT = 329;
export const EXPECTED_MISSING_ART_COUNT = 12_935;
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

  // P6.7.24.16: Single-source-of-truth safeguards with exact identity-based legacy allowlists
  // (122 exact pre-existing complete+unavailableFields IDs, 19 exact pre-existing PB39 Poporucha IDs).
  // No newly added card can bypass either exception.
  const wideResult = validateCatalogWideSafeguards(parsed.cards, {
    allowLegacyCompleteWithUnavailable: true,
    allowLegacyPb39IllustratorUnavailable: true,
  });
  if (!wideResult.ok || wideResult.errors.length > 0) {
    const sample = wideResult.errors
      .slice(0, 5)
      .map((e) => `[${e.code}] ${e.target}: ${e.message}`)
      .join('; ');
    throw new Error(
      `[compressed-catalog] ${label}: catalog-wide safeguards failed (${wideResult.errors.length} error(s)): ${sample}`
    );
  }

  // Validate EVERY card-containing ProductSet (nativeCount > 0), including sets with blank jpName,
  // plus every verified set with non-empty jpName (except exact 0-native legacy virtual aggregators).
  const nativeCardCountsBySet = new Map();
  for (const c of parsed.cards) {
    const code = c?.setCode;
    if (!code) continue;
    nativeCardCountsBySet.set(code, (nativeCardCountsBySet.get(code) || 0) + 1);
  }
  const seenSetCodes = new Set();
  for (const setObj of parsed.sets) {
    const code = setObj?.setCode;
    if (!code) {
      throw new Error(`[compressed-catalog] ${label}: encountered ProductSet missing setCode.`);
    }
    if (seenSetCodes.has(code)) {
      throw new Error(`[compressed-catalog] ${label}: duplicate ProductSet setCode "${code}".`);
    }
    seenSetCodes.add(code);

    const hasVerifiedJpName = Boolean(setObj.jpName && String(setObj.jpName).trim());
    const nativeCount = nativeCardCountsBySet.get(code) || 0;
    if (nativeCount === 0 && LEGACY_VIRTUAL_JP_SETS.has(code)) continue;
    if (nativeCount === 0 && !hasVerifiedJpName) continue;

    const isLegacyBlankJp =
      nativeCount > 0 && !hasVerifiedJpName && isAuthorizedLegacyBlankJpProductSet(code);
    if (nativeCount > 0 && !hasVerifiedJpName && !isLegacyBlankJp) {
      throw new Error(
        `[compressed-catalog] ${label}: card-containing ProductSet "${code}" (native=${nativeCount}) is missing required jpName.`
      );
    }

    const setRes = validateProductSetMetadata(setObj, parsed.cards, {
      verifiedJpName: hasVerifiedJpName ? setObj.jpName : undefined,
      isVerifiedSet: hasVerifiedJpName,
    });
    const blockingErrors = setRes.errors.filter((e) => {
      if (
        e.code === 'FEATURED_CARD_INVALID' &&
        isAuthorizedLegacyFeaturedCardInvalidSet(code, setObj.featuredCardId)
      ) {
        return false;
      }
      return true;
    });
    if (blockingErrors.length > 0) {
      const sample = blockingErrors
        .map((e) => `[${e.code}] ${e.target}: ${e.message}`)
        .join('; ');
      throw new Error(
        `[compressed-catalog] ${label}: ProductSet "${code}" failed validation: ${sample}`
      );
    }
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
