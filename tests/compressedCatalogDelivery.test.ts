import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { AddressInfo } from 'node:net';
import { createServerApp } from '../server';
import {
  APPROVED_CATALOG_SHA256,
  parseAcceptsGzip,
  REVERTED_BASELINE_SHA256,
} from '../server/catalogDelivery';

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function rawHttpRequest(
  port: number,
  method: 'GET' | 'HEAD',
  urlPath: string,
  headers: Record<string, string> = {}
): Promise<{ statusCode: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        method,
        path: urlPath,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

async function withServer(
  options: Parameters<typeof createServerApp>[0],
  fn: (port: number) => Promise<void>
): Promise<void> {
  const app = await createServerApp({
    includeStaticOrVite: false,
    ...options,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(port);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

test('parseAcceptsGzip follows RFC q-value precedence accurately', () => {
  assert.equal(parseAcceptsGzip('gzip, deflate, br'), true);
  assert.equal(parseAcceptsGzip('br;q=1.0, gzip;q=0.8'), true);
  assert.equal(parseAcceptsGzip('*'), true);
  assert.equal(parseAcceptsGzip('identity'), false);
  assert.equal(parseAcceptsGzip('gzip;q=0'), false);
  assert.equal(parseAcceptsGzip('gzip;q=0, *;q=1'), false);
  assert.equal(parseAcceptsGzip(undefined), false);
});

test('Compression integrity: dist/cards.json.gz matches public/cards.json.gz and approved candidate', () => {
  const publicGzPath = path.resolve(process.cwd(), 'public', 'cards.json.gz');
  const distGzPath = path.resolve(process.cwd(), 'dist', 'cards.json.gz');
  const distUncompressedPath = path.resolve(process.cwd(), 'dist', 'cards.json');

  assert.ok(fs.existsSync(publicGzPath), 'public/cards.json.gz must exist');
  assert.ok(fs.existsSync(distGzPath), 'dist/cards.json.gz must exist');
  assert.equal(
    fs.existsSync(distUncompressedPath),
    false,
    'Uncompressed dist/cards.json must be removed post-build to avoid ambiguity'
  );

  const pubGz = fs.readFileSync(publicGzPath);
  const distGz = fs.readFileSync(distGzPath);
  assert.equal(sha256(pubGz), sha256(distGz), 'dist and public gzip artifacts must match exactly');
  assert.ok(distGz.length < 16 * 1024 * 1024, `Compressed size ${distGz.length} must be far below 32 MiB`);

  const decompressed = zlib.gunzipSync(distGz);
  assert.equal(sha256(decompressed), APPROVED_CATALOG_SHA256);
  const parsed = JSON.parse(decompressed.toString('utf8')) as { cards: Array<{ id: string }>; sets: unknown[] };
  assert.equal(parsed.cards.length, 15_682);
  assert.equal(new Set(parsed.cards.map((c) => c.id)).size, 15_682);
  assert.equal(parsed.sets.length, 329);
});

test('HTTP GET, HEAD, 304, non-gzip fallback, and Fetch API compatibility on /cards.json', async () => {
  const distGzPath = path.resolve(process.cwd(), 'dist', 'cards.json.gz');
  const compressedSize = fs.statSync(distGzPath).size;

  await withServer(
    {
      compressedCatalogOptions: {
        compressedCatalogPath: distGzPath,
      },
    },
    async (port) => {
      // A. GET with Accept-Encoding: gzip
      const getRes = await rawHttpRequest(port, 'GET', '/cards.json', {
        'Accept-Encoding': 'gzip, deflate, br',
      });
      assert.equal(getRes.statusCode, 200);
      assert.match(String(getRes.headers['content-type']), /^application\/json/i);
      assert.equal(getRes.headers['content-encoding'], 'gzip');
      assert.match(String(getRes.headers['vary']), /Accept-Encoding/i);
      assert.equal(Number(getRes.headers['content-length']), compressedSize);
      assert.ok(getRes.body.length === compressedSize);
      assert.ok(getRes.headers['x-content-type-options'] === 'nosniff');
      const etag = String(getRes.headers['etag'] || '');
      assert.ok(etag.endsWith('-gzip"'));

      const decompressed = zlib.gunzipSync(getRes.body);
      assert.equal(sha256(decompressed), APPROVED_CATALOG_SHA256);
      const parsed = JSON.parse(decompressed.toString('utf8')) as { cards: Array<{ id: string }> };
      assert.equal(parsed.cards.length, 15_682);
      assert.equal(new Set(parsed.cards.map((c) => c.id)).size, 15_682);

      // B. HEAD with Accept-Encoding: gzip
      const headRes = await rawHttpRequest(port, 'HEAD', '/cards.json', {
        'Accept-Encoding': 'gzip',
      });
      assert.equal(headRes.statusCode, 200);
      assert.match(String(headRes.headers['content-type']), /^application\/json/i);
      assert.equal(headRes.headers['content-encoding'], 'gzip');
      assert.equal(Number(headRes.headers['content-length']), compressedSize);
      assert.equal(headRes.body.length, 0);

      // C. Conditional request -> 304 Not Modified
      const condRes = await rawHttpRequest(port, 'GET', '/cards.json', {
        'Accept-Encoding': 'gzip',
        'If-None-Match': etag,
      });
      assert.equal(condRes.statusCode, 304);
      assert.equal(condRes.body.length, 0);

      // D. Non-gzip client receives chunked decompressed JSON (never raw gzip without header)
      const identityRes = await rawHttpRequest(port, 'GET', '/cards.json', {
        'Accept-Encoding': 'identity',
      });
      assert.equal(identityRes.statusCode, 200);
      assert.match(String(identityRes.headers['content-type']), /^application\/json/i);
      assert.equal(identityRes.headers['content-encoding'], undefined);
      assert.equal(identityRes.headers['content-length'], undefined);
      assert.equal(identityRes.headers['transfer-encoding'], 'chunked');
      assert.equal(sha256(identityRes.body), APPROVED_CATALOG_SHA256);

      // E. Standard Fetch API automatically decompresses and parses response.json()
      const fetchRes = await fetch(`http://127.0.0.1:${port}/cards.json`);
      assert.equal(fetchRes.status, 200);
      const data = (await fetchRes.json()) as { cards: Array<{ id: string }>; sets: unknown[] };
      assert.equal(data.cards.length, 15_682);
      assert.equal(new Set(data.cards.map((c) => c.id)).size, 15_682);
      assert.equal(data.sets.length, 329);
    }
  );
});

test('Failure handling: missing, corrupt, and baseline-reverted artifacts return HTTP 503 safely', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-catalog-delivery-'));
  try {
    // 1. Missing artifact -> HTTP 503 (never falls back to public/cards.json)
    await withServer(
      {
        compressedCatalogOptions: {
          compressedCatalogPath: path.join(tmpDir, 'does-not-exist.json.gz'),
        },
      },
      async (port) => {
        const res = await rawHttpRequest(port, 'GET', '/cards.json', { 'Accept-Encoding': 'gzip' });
        assert.equal(res.statusCode, 503);
        assert.equal(res.headers['content-encoding'], undefined);
        assert.equal(res.headers['cache-control'], 'no-store');
        const body = JSON.parse(res.body.toString('utf8')) as { ok: boolean };
        assert.equal(body.ok, false);
      }
    );

    // 2. Corrupt gzip artifact -> HTTP 503
    const corruptPath = path.join(tmpDir, 'corrupt.json.gz');
    fs.writeFileSync(corruptPath, Buffer.from('not-a-valid-gzip-file-at-all'));
    await withServer(
      {
        compressedCatalogOptions: {
          compressedCatalogPath: corruptPath,
        },
      },
      async (port) => {
        const res = await rawHttpRequest(port, 'GET', '/cards.json', { 'Accept-Encoding': 'gzip' });
        assert.equal(res.statusCode, 503);
        assert.equal(res.headers['content-encoding'], undefined);
      }
    );

    // 3. Synthetic non-approved valid gzip catalog -> HTTP 503 (expectedDecompressedSha256 guard)
    const wrongPayload = Buffer.from(JSON.stringify({ cards: [{ id: 'synthetic-wrong' }], sets: [] }));
    const wrongGzPath = path.join(tmpDir, 'wrong-catalog.json.gz');
    fs.writeFileSync(wrongGzPath, zlib.gzipSync(wrongPayload, { level: 6 }));
    await withServer(
      {
        compressedCatalogOptions: {
          compressedCatalogPath: wrongGzPath,
        },
      },
      async (port) => {
        const res = await rawHttpRequest(port, 'GET', '/cards.json', { 'Accept-Encoding': 'gzip' });
        assert.equal(res.statusCode, 503);
        assert.equal(res.headers['content-encoding'], undefined);
      }
    );

    // 4. Synthetic metadata checksum mismatch -> HTTP 503 (meta.decompressedSha256 guard)
    const metaMismatchGzPath = path.join(tmpDir, 'meta-mismatch.json.gz');
    const metaMismatchGz = zlib.gzipSync(wrongPayload, { level: 6 });
    fs.writeFileSync(metaMismatchGzPath, metaMismatchGz);
    fs.writeFileSync(
      `${metaMismatchGzPath}.meta.json`,
      JSON.stringify({
        gzipSha256: sha256(metaMismatchGz),
        decompressedSha256: '0'.repeat(64),
      })
    );
    await withServer(
      {
        compressedCatalogOptions: {
          compressedCatalogPath: metaMismatchGzPath,
          expectedDecompressedSha256: null,
        },
      },
      async (port) => {
        const res = await rawHttpRequest(port, 'GET', '/cards.json', { 'Accept-Encoding': 'gzip' });
        assert.equal(res.statusCode, 503);
        assert.equal(res.headers['content-encoding'], undefined);
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Historical baseline preimage check: reverted 2,353-card artifact (REVERTED_BASELINE_SHA256) returns HTTP 503', async () => {
  const baselinePath = path.resolve(process.cwd(), 'public', 'cards.json');
  const EXPECTED_BASELINE_BYTES = 6_796_351;
  assert.ok(
    fs.existsSync(baselinePath),
    `Historical baseline artifact missing (${baselinePath}); cannot verify SHA-256 preimage ${REVERTED_BASELINE_SHA256}`
  );
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bs-catalog-baseline-'));
  try {
    const baselineBuf = fs.readFileSync(baselinePath);
    assert.equal(
      baselineBuf.length,
      EXPECTED_BASELINE_BYTES,
      `Historical baseline byte count mismatch for ${baselinePath}`
    );
    assert.equal(
      sha256(baselineBuf),
      REVERTED_BASELINE_SHA256,
      `Historical baseline SHA-256 mismatch for ${baselinePath}`
    );
    const revertedGzPath = path.join(tmpDir, 'reverted.json.gz');
    fs.writeFileSync(revertedGzPath, zlib.gzipSync(baselineBuf, { level: 6 }));
    await withServer(
      {
        compressedCatalogOptions: {
          compressedCatalogPath: revertedGzPath,
          expectedDecompressedSha256: null, // Verify explicit baseline block fires even without sha match
        },
      },
      async (port) => {
        const res = await rawHttpRequest(port, 'GET', '/cards.json', { 'Accept-Encoding': 'gzip' });
        assert.equal(res.statusCode, 503);
        assert.equal(res.headers['content-encoding'], undefined);
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Workbox service worker excludes catalog files from precache and uses bs-cards-json-v8', () => {
  const swPath = path.resolve(process.cwd(), 'dist', 'sw.js');
  const sw = fs.readFileSync(swPath, 'utf8');
  const precacheMatch = sw.match(/precacheAndRoute\(\[([\s\S]*?)\],/);
  assert.ok(precacheMatch, 'Expected precacheAndRoute manifest in dist/sw.js');
  assert.equal(/cards\.json/i.test(precacheMatch[1]), false, 'cards.json and cards.json.gz must not be precached');
  assert.match(sw, /bs-cards-json-v8/, 'Expected bumped bs-cards-json-v8 runtime cache name');
  assert.equal(/bs-cards-json-v7/.test(sw), false, 'Old bs-cards-json-v7 cache name must be retired');
  assert.equal(/bs-cards-json-v6/.test(sw), false, 'Old bs-cards-json-v6 cache name must be retired');
  assert.equal(/bs-cards-json-v5/.test(sw), false, 'Old bs-cards-json-v5 cache name must be retired');
  assert.equal(/bs-cards-json-v4/.test(sw), false, 'Old bs-cards-json-v4 cache name must be retired');
  assert.equal(/bs-cards-json-v3/.test(sw), false, 'Old bs-cards-json-v3 cache name must be retired');
  assert.equal(/bs-cards-json-v2/.test(sw), false, 'Old bs-cards-json-v2 cache name must be retired');
  assert.equal(/bs-cards-json-v1/.test(sw), false, 'Old bs-cards-json-v1 cache name must be retired');
  assert.match(sw, /StaleWhileRevalidate/);
  assert.match(sw, /cleanupOutdatedCaches\(\)/);
});
