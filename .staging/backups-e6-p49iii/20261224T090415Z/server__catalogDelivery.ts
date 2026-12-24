import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { Express, Request, Response } from 'express';

export const APPROVED_CATALOG_SHA256 =
  'f5e18f26e100a360bf859f9019a9bf87611507d85f7f753f54d26ac45cf0da73';
export const REVERTED_BASELINE_SHA256 =
  '139e58a44fc5ffb6c679268eb06dcb8375b00247ca205e3275db9ad24fac1249';
export const CATALOG_CACHE_CONTROL = 'public, max-age=3600, stale-while-revalidate=86400';

export interface CompressedCatalogRouteOptions {
  /** Explicit path to the pre-compressed catalog file (cards.json.gz). */
  compressedCatalogPath?: string;
  /** Optional explicit path to the companion integrity metadata file (cards.json.gz.meta.json). */
  metaPath?: string;
  /**
   * Optional override for expected decompressed SHA-256 (for isolated unit tests).
   * Set to `null` only in unit tests exercising synthetic fixtures.
   */
  expectedDecompressedSha256?: string | null;
  /** Root directory used when resolving default dist/ or public/ paths. */
  rootDir?: string;
  /** Whether to resolve production dist/cards.json.gz (default: NODE_ENV === 'production'). */
  isProduction?: boolean;
}

interface CatalogArtifactMeta {
  gzipSha256?: string;
  decompressedSha256?: string;
  compressedBytes?: number;
  decompressedBytes?: number;
  cardCount?: number;
}

interface VerifiedArtifactState {
  gzPath: string;
  size: number;
  mtimeMs: number;
  metaKey: string;
  gzipSha256: string;
  decompressedSha256: string;
  gzipEtag: string;
  rawEtag: string;
}

/**
 * Parses the HTTP Accept-Encoding header per RFC 9110 q-value rules to determine
 * whether gzip content coding is acceptable.
 */
export function parseAcceptsGzip(acceptEncodingHeader: string | string[] | undefined): boolean {
  const raw = Array.isArray(acceptEncodingHeader)
    ? acceptEncodingHeader.join(',')
    : acceptEncodingHeader || '';
  if (!raw.trim()) return false;

  let gzipQ: number | null = null;
  let wildcardQ: number | null = null;

  for (const part of raw.split(',')) {
    const tokens = part
      .trim()
      .toLowerCase()
      .split(';')
      .map((t) => t.trim())
      .filter(Boolean);
    if (tokens.length === 0) continue;
    const coding = tokens[0];
    let q = 1;
    for (let i = 1; i < tokens.length; i++) {
      if (tokens[i].startsWith('q=')) {
        const parsed = Number.parseFloat(tokens[i].slice(2));
        if (Number.isFinite(parsed)) {
          q = Math.max(0, Math.min(1, parsed));
        }
      }
    }
    if (coding === 'gzip' || coding === 'x-gzip') {
      gzipQ = gzipQ === null ? q : Math.max(gzipQ, q);
    } else if (coding === '*') {
      wildcardQ = wildcardQ === null ? q : Math.max(wildcardQ, q);
    }
  }

  if (gzipQ !== null) return gzipQ > 0;
  if (wildcardQ !== null) return wildcardQ > 0;
  return false;
}

function isIfNoneMatchHit(rawHeader: string | undefined, etag: string): boolean {
  if (!rawHeader || !rawHeader.trim()) return false;
  const target = etag.replace(/^W\//, '');
  for (const token of rawHeader.split(',')) {
    const normalized = token.trim().replace(/^W\//, '');
    if (normalized === '*' || normalized === target) {
      return true;
    }
  }
  return false;
}

async function verifyGzipFileByStreaming(
  gzPath: string
): Promise<{ gzipSha256: string; decompressedSha256: string }> {
  return new Promise((resolve, reject) => {
    const gzHash = crypto.createHash('sha256');
    const rawHash = crypto.createHash('sha256');
    const readStream = fs.createReadStream(gzPath);
    const gunzip = zlib.createGunzip();

    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      readStream.destroy();
      gunzip.destroy();
      reject(err);
    };

    let sawHeader = false;
    readStream.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (!sawHeader) {
        sawHeader = true;
        if (buf.length < 2 || buf[0] !== 0x1f || buf[1] !== 0x8b) {
          fail(new Error('Invalid gzip header magic bytes'));
          return;
        }
      }
      gzHash.update(buf);
    });
    readStream.on('error', (err) => fail(err));
    gunzip.on('data', (chunk: Buffer | string) => {
      rawHash.update(chunk);
    });
    gunzip.on('error', (err) => fail(err));
    gunzip.on('end', () => {
      if (settled) return;
      settled = true;
      if (!sawHeader) {
        reject(new Error('Empty gzip catalog artifact'));
        return;
      }
      resolve({
        gzipSha256: gzHash.digest('hex'),
        decompressedSha256: rawHash.digest('hex'),
      });
    });

    readStream.pipe(gunzip);
  });
}

function sendUnavailable(res: Response, message: string): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Vary', 'Accept-Encoding');
  res.status(503).json({
    ok: false,
    error: message,
  });
}

/**
 * Registers narrowly scoped GET and HEAD handlers for `/cards.json` that serve
 * the pre-compressed `cards.json.gz` artifact directly without buffering or
 * decompressing per request for gzip-capable clients, and stream-decompress safely
 * without Content-Length for non-gzip clients. Never falls back to `public/cards.json`.
 */
export function registerCompressedCatalogRoute(
  app: Express,
  options?: CompressedCatalogRouteOptions
): void {
  const rootDir = options?.rootDir ?? process.cwd();
  const isProd = options?.isProduction ?? process.env.NODE_ENV === 'production';
  const gzPath =
    options?.compressedCatalogPath ??
    (isProd
      ? path.join(rootDir, 'dist', 'cards.json.gz')
      : path.join(rootDir, 'public', 'cards.json.gz'));
  const metaPath = options?.metaPath ?? `${gzPath}.meta.json`;
  const expectedDecompressedSha256 =
    options?.expectedDecompressedSha256 === undefined
      ? APPROVED_CATALOG_SHA256
      : options.expectedDecompressedSha256;

  let cachedState: VerifiedArtifactState | null = null;
  let inflightVerify: Promise<VerifiedArtifactState> | null = null;

  async function ensureVerifiedArtifact(): Promise<VerifiedArtifactState> {
    const stat = await fs.promises.stat(gzPath);
    if (!stat.isFile() || stat.size < 18) {
      throw new Error('Compressed catalog artifact is missing or truncated.');
    }

    let metaStat: fs.Stats | null = null;
    let meta: CatalogArtifactMeta | null = null;
    try {
      metaStat = await fs.promises.stat(metaPath);
      if (metaStat.isFile()) {
        meta = JSON.parse(await fs.promises.readFile(metaPath, 'utf8')) as CatalogArtifactMeta;
      }
    } catch {
      metaStat = null;
      meta = null;
    }

    const metaKey = metaStat ? `${metaStat.size}:${metaStat.mtimeMs}` : 'none';

    if (
      cachedState &&
      cachedState.gzPath === gzPath &&
      cachedState.size === stat.size &&
      cachedState.mtimeMs === stat.mtimeMs &&
      cachedState.metaKey === metaKey
    ) {
      return cachedState;
    }

    if (inflightVerify) {
      return inflightVerify;
    }

    inflightVerify = (async () => {
      try {
        const { gzipSha256, decompressedSha256 } = await verifyGzipFileByStreaming(gzPath);

        if (decompressedSha256 === REVERTED_BASELINE_SHA256) {
          throw new Error('Refused reverted 2,353-card baseline catalog artifact.');
        }
        if (meta?.gzipSha256 && meta.gzipSha256 !== gzipSha256) {
          throw new Error('Compressed catalog SHA-256 does not match integrity metadata.');
        }
        if (meta?.decompressedSha256 && meta.decompressedSha256 !== decompressedSha256) {
          throw new Error('Decompressed catalog SHA-256 does not match integrity metadata.');
        }
        if (expectedDecompressedSha256 && decompressedSha256 !== expectedDecompressedSha256) {
          throw new Error('Catalog artifact does not match the approved catalog checksum.');
        }

        const nextState: VerifiedArtifactState = {
          gzPath,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          metaKey,
          gzipSha256,
          decompressedSha256,
          gzipEtag: `"${gzipSha256.slice(0, 16)}-gzip"`,
          rawEtag: `"${decompressedSha256.slice(0, 16)}-raw"`,
        };
        cachedState = nextState;
        return nextState;
      } catch (err) {
        cachedState = null;
        throw err;
      } finally {
        inflightVerify = null;
      }
    })();

    return inflightVerify;
  }

  const handler = async (req: Request, res: Response) => {
    let artifact: VerifiedArtifactState;
    try {
      artifact = await ensureVerifiedArtifact();
    } catch (err) {
      console.error(
        '[catalog-delivery] Refusing to serve /cards.json:',
        err instanceof Error ? err.message : err
      );
      sendUnavailable(
        res,
        'Static catalog artifact is unavailable or failed integrity verification.'
      );
      return;
    }

    const acceptsGzip = parseAcceptsGzip(req.headers['accept-encoding']);
    const etag = acceptsGzip ? artifact.gzipEtag : artifact.rawEtag;

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Cache-Control', CATALOG_CACHE_CONTROL);
    res.setHeader('ETag', etag);

    if (acceptsGzip) {
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', String(artifact.size));
    }

    if (isIfNoneMatchHit(req.headers['if-none-match'] as string | undefined, etag)) {
      res.removeHeader('Content-Length');
      res.status(304).end();
      return;
    }

    if (req.method === 'HEAD') {
      res.status(200).end();
      return;
    }

    if (acceptsGzip) {
      res.status(200);
      const stream = fs.createReadStream(artifact.gzPath);
      stream.on('error', (err) => {
        console.error('[catalog-delivery] Failed streaming gzip catalog:', err);
        if (!res.headersSent) {
          res.removeHeader('Content-Encoding');
          res.removeHeader('Content-Length');
          sendUnavailable(res, 'Failed to stream static catalog.');
        } else {
          res.destroy(err);
        }
      });
      res.on('close', () => {
        if (!stream.destroyed) stream.destroy();
      });
      stream.pipe(res);
      return;
    }

    // Explicit non-gzip fallback: stream-decompress with chunked transfer encoding
    // (no fixed Content-Length header) to avoid Cloud Run's 32 MiB HTTP/1.1 limit.
    res.removeHeader('Content-Length');
    res.status(200);
    const fileStream = fs.createReadStream(artifact.gzPath);
    const gunzip = zlib.createGunzip();
    const failStream = (err: Error) => {
      console.error('[catalog-delivery] Failed stream-decompressing catalog:', err);
      fileStream.destroy();
      gunzip.destroy();
      if (!res.headersSent) {
        sendUnavailable(res, 'Failed to decompress static catalog.');
      } else {
        res.destroy(err);
      }
    };
    fileStream.on('error', failStream);
    gunzip.on('error', failStream);
    res.on('close', () => {
      if (!fileStream.destroyed) fileStream.destroy();
      if (!gunzip.destroyed) gunzip.destroy();
    });
    fileStream.pipe(gunzip).pipe(res);
  };

  app.get('/cards.json', handler);
  app.head('/cards.json', handler);
}
