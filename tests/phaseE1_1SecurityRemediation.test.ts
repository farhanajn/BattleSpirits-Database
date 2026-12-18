import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import type https from 'node:https';
import type { AddressInfo } from 'node:net';
import test, { after, describe } from 'node:test';
import { terminate } from 'firebase/firestore';
import { db } from '../src/firebase.ts';
import { isFirestoreCatalogSyncFrozen } from '../src/utils/catalogSyncFreeze.ts';
import {
  clearAdminAuthCertCacheForTests,
  defaultCheckFirestoreAdminRecord,
  fetchGooglePublicCerts,
} from '../server/middleware/adminAuth.ts';
import {
  getPublishedCatalogFeed,
  resetPublishedCatalogServerCacheForTests,
  runPaginatedPublishedRestQuery,
} from '../server/publishedCatalogCache.ts';
import {
  resolveClientIp,
  resolveDefaultTrustProxyHops,
} from '../server/securityMiddleware.ts';
import {
  fetchWithSafeRedirectsUsingCustomFetch,
  PayloadTooLargeError,
  performSinglePinnedHop,
  RequestTimeoutError,
  safeExternalFetchWithRedirects,
  SsrfBlockedError,
  type DnsLookupFn,
} from '../server/urlSafety.ts';
import {
  clearWikiImageCachesForTests,
  DEFAULT_FETCH_BINARY,
  fetchWikiImageBytes,
  fetchWikiJson,
  opensearchWikiTitles,
} from '../server/wikiService.ts';

function createMockSocketTransport(
  handler: (reqOpts: https.RequestOptions) => {
    statusCode: number;
    headers?: Record<string, string | undefined>;
    body?: string | Buffer;
  }
): {
  transport: typeof http.request;
  seenRequests: Array<{ hostname: string; path: string; headers: Record<string, string> }>;
} {
  const seenRequests: Array<{ hostname: string; path: string; headers: Record<string, string> }> = [];
  const transport = ((
    reqOpts: https.RequestOptions,
    cb: (res: http.IncomingMessage) => void
  ) => {
    const normalizedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(reqOpts.headers || {})) {
      if (v !== undefined) normalizedHeaders[k.toLowerCase()] = String(v);
    }
    seenRequests.push({
      hostname: String(reqOpts.hostname || ''),
      path: String(reqOpts.path || ''),
      headers: normalizedHeaders,
    });

    const req = new EventEmitter() as http.ClientRequest;
    req.setTimeout = () => req;
    req.destroy = () => req;
    req.end = () => {
      const outcome = handler(reqOpts);
      const res = new EventEmitter() as http.IncomingMessage;
      res.statusCode = outcome.statusCode;
      res.headers = outcome.headers || {};
      res.resume = () => res;
      res.destroy = () => res;
      cb(res);
      if (outcome.body !== undefined) {
        const buf = Buffer.isBuffer(outcome.body)
          ? outcome.body
          : Buffer.from(outcome.body, 'utf8');
        if (buf.length > 0) {
          res.emit('data', buf);
        }
      }
      res.emit('end');
      return req;
    };
    return req;
  }) as unknown as typeof http.request;

  return { transport, seenRequests };
}

describe('Phase E.1.1 — Security Gap Remediation', () => {
  after(async () => {
    clearAdminAuthCertCacheForTests();
    clearWikiImageCachesForTests();
    resetPublishedCatalogServerCacheForTests();
    await terminate(db).catch(() => {});
  });

  test('Wiki JSON, Opensearch, and DEFAULT_FETCH_BINARY block redirects to loopback/private/metadata/IPv6 destinations without socket connection', async () => {
    const dangerousTargets = [
      'http://127.0.0.1/latest/secret',
      'http://10.0.0.5/internal',
      'http://169.254.169.254/computeMetadata/v1/',
      'http://[::1]/admin',
      'https://rebound.fandom.com/private',
    ];

    for (const target of dangerousTargets) {
      const dnsCalls: string[] = [];
      const dnsLookupFn: DnsLookupFn = async (hostname) => {
        dnsCalls.push(hostname);
        if (hostname === 'rebound.fandom.com') {
          return [{ address: '169.254.169.254', family: 4 }];
        }
        return [{ address: '151.101.1.194', family: 4 }];
      };

      const { transport, seenRequests } = createMockSocketTransport(() => ({
        statusCode: 302,
        headers: { location: target },
      }));

      await assert.rejects(
        () =>
          fetchWikiJson(
            { action: 'query', meta: 'siteinfo' },
            { dnsLookupFn, requestTransportFn: transport }
          ),
        (err: unknown) => err instanceof SsrfBlockedError
      );
      assert.equal(
        seenRequests.length,
        1,
        `fetchWikiJson must stop before connecting to ${target}`
      );

      const openHits = await opensearchWikiTitles('Siegwurm', 5, {
        dnsLookupFn,
        requestTransportFn: transport,
      });
      assert.deepEqual(openHits, []);
      assert.equal(
        seenRequests.length,
        2,
        `opensearchWikiTitles must fail closed before connecting to ${target}`
      );

      await assert.rejects(
        () =>
          DEFAULT_FETCH_BINARY(
            'https://static.wikia.nocookie.net/battle-spirits/BS01-001.png',
            {},
            { dnsLookupFn, requestTransportFn: transport }
          ),
        (err: unknown) => err instanceof SsrfBlockedError
      );
      assert.equal(
        seenRequests.length,
        3,
        `DEFAULT_FETCH_BINARY must fail closed before connecting to ${target}`
      );
      assert.ok(dnsCalls.length >= 3);
    }
  });

  test('Wiki API & artwork proxy continue to work normally on safe public destinations and strip sensitive headers cross-origin', async () => {
    clearWikiImageCachesForTests();
    const publicDns: DnsLookupFn = async () => [{ address: '151.101.1.194', family: 4 }];

    const { transport: apiTransport } = createMockSocketTransport((reqOpts) => {
      const path = String(reqOpts.path || '');
      if (path.includes('action=opensearch')) {
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(['Sieg', ['The Dragon Emperor Siegwurm']]),
        };
      }
      return {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: { normalized: [], pages: { '1': { title: 'Test' } } } }),
      };
    });

    const jsonRes = await fetchWikiJson(
      { action: 'query', titles: 'Test' },
      { dnsLookupFn: publicDns, requestTransportFn: apiTransport }
    );
    assert.ok(jsonRes.query);

    const openTitles = await opensearchWikiTitles('Sieg', 5, {
      dnsLookupFn: publicDns,
      requestTransportFn: apiTransport,
    });
    assert.deepEqual(openTitles, ['The Dragon Emperor Siegwurm']);

    // Cross-origin redirect strips Authorization, Cookie, Proxy-Authorization, X-Api-Key, X-Goog-Api-Key, and never restores them even on bounce-back
    const { transport: bounceTransport, seenRequests: bounceRequests } = createMockSocketTransport(
      (reqOpts) => {
        if (reqOpts.hostname === 'origin-a.example.org' && reqOpts.path === '/start') {
          return {
            statusCode: 302,
            headers: { location: 'https://cdn-b.example.org/middle' },
          };
        }
        if (reqOpts.hostname === 'cdn-b.example.org') {
          return {
            statusCode: 302,
            headers: { location: 'https://origin-a.example.org/final' },
          };
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          body: '{"ok":true}',
        };
      }
    );

    const bounceRes = await safeExternalFetchWithRedirects('https://origin-a.example.org/start', {
      headers: {
        Authorization: 'Bearer secret-token',
        Cookie: 'sid=topsecret',
        'Proxy-Authorization': 'Basic abc',
        'X-Api-Key': 'key-123',
        'X-Goog-Api-Key': 'goog-123',
        'X-Auth-Token': 'auth-123',
        'User-Agent': 'BSDatabaseTest/1.0',
      },
      dnsLookupFn: publicDns,
      requestTransportFn: bounceTransport,
    });
    assert.equal(bounceRes.ok, true);
    assert.equal(bounceRes.redirectCount, 2);
    assert.equal(bounceRequests.length, 3);
    assert.equal(bounceRequests[0].headers['authorization'], 'Bearer secret-token');
    assert.equal(bounceRequests[0].headers['x-api-key'], 'key-123');
    for (const hopIdx of [1, 2]) {
      assert.equal(bounceRequests[hopIdx].headers['authorization'], undefined);
      assert.equal(bounceRequests[hopIdx].headers['cookie'], undefined);
      assert.equal(bounceRequests[hopIdx].headers['proxy-authorization'], undefined);
      assert.equal(bounceRequests[hopIdx].headers['x-api-key'], undefined);
      assert.equal(bounceRequests[hopIdx].headers['x-goog-api-key'], undefined);
      assert.equal(bounceRequests[hopIdx].headers['x-auth-token'], undefined);
      assert.equal(bounceRequests[hopIdx].headers['user-agent'], 'BSDatabaseTest/1.0');
    }

    // Valid artwork lookup via fetchWikiImageBytes
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const validArt = await fetchWikiImageBytes(
      { fileName: 'SafeArt.png', id: 'e11-art-1' },
      undefined,
      undefined,
      undefined,
      async (_url, init) => {
        assert.equal(init.redirect, 'manual');
        return new Response(pngBytes, {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      },
      async () => ({
        ok: true,
        wikiUrl: 'https://static.wikia.nocookie.net/battle-spirits/SafeArt.png',
        resolvedFile: 'SafeArt.png',
        resolvedTitle: null,
        stage: 'manual',
        stagesAttempted: ['manual'],
        wikiSearchResults: [],
        failureReason: null,
        needsManualMapping: false,
      }),
      publicDns
    );
    assert.ok(validArt);
    assert.deepEqual(validArt.buffer, Buffer.from(pngBytes));
  });

  test('Fixed Google cert and Firestore REST endpoints enforce redirect: "error" and reject redirects', async () => {
    clearAdminAuthCertCacheForTests();

    const redirectThrowingFetch: typeof fetch = async (_input, init) => {
      assert.equal(init?.redirect, 'error');
      throw new TypeError('Failed to fetch: unexpected redirect');
    };

    const unexpected302Fetch: typeof fetch = async (_input, init) => {
      assert.equal(init?.redirect, 'error');
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example.org/steal-token' },
      });
    };

    await assert.rejects(
      () => fetchGooglePublicCerts(true, redirectThrowingFetch),
      /unexpected redirect/i
    );
    await assert.rejects(
      () => fetchGooglePublicCerts(true, unexpected302Fetch),
      /redirect blocked/i
    );

    assert.equal(
      await defaultCheckFirestoreAdminRecord(
        'admin-uid',
        'id-token-secret',
        'totemic-day-3xq1s',
        'ai-studio-db',
        redirectThrowingFetch
      ),
      false
    );
    assert.equal(
      await defaultCheckFirestoreAdminRecord(
        'admin-uid',
        'id-token-secret',
        'totemic-day-3xq1s',
        'ai-studio-db',
        unexpected302Fetch
      ),
      false
    );

    await assert.rejects(
      () =>
        runPaginatedPublishedRestQuery({
          projectId: 'totemic-day-3xq1s',
          databaseId: 'ai-studio-db',
          collectionId: 'catalogSets',
          fetchFn: redirectThrowingFetch,
        }),
      /unexpected redirect/i
    );
    await assert.rejects(
      () =>
        runPaginatedPublishedRestQuery({
          projectId: 'totemic-day-3xq1s',
          databaseId: 'ai-studio-db',
          collectionId: 'catalogSets',
          fetchFn: unexpected302Fetch,
        }),
      /redirect blocked/i
    );

    // Confirm active Firestore freeze short-circuits published catalog reads before any network activity
    assert.equal(isFirestoreCatalogSyncFrozen(), true);
    let upstreamFetchCalls = 0;
    const frozenRes = await getPublishedCatalogFeed({
      fetchFullFn: async () => {
        upstreamFetchCalls++;
        return { sets: [], cards: [], watermarkIso: null, readOperations: 0 };
      },
    });
    assert.equal(upstreamFetchCalls, 0);
    assert.equal(frozenRes.cacheStatus, 'COOLDOWN');
    assert.equal(frozenRes.firestoreReadOperations, 0);
  });

  test('performSinglePinnedHop enforces overall wall-clock deadline against continuously trickling server, distinguishes inactivity timeout, and cleans up timers/abort listeners', async () => {
    // 1. Trickling local server sends 1 byte every 25ms (beats 500ms inactivity timeout, must hit 140ms wall-clock deadline)
    const trickleIntervals = new Set<ReturnType<typeof setInterval>>();
    let serverSawClose = false;
    const trickleServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.write(Buffer.from('a'));
      const iv = setInterval(() => {
        if (!res.destroyed && !res.writableEnded) {
          res.write(Buffer.from('b'));
        }
      }, 25);
      trickleIntervals.add(iv);
      res.on('close', () => {
        serverSawClose = true;
        clearInterval(iv);
        trickleIntervals.delete(iv);
      });
    });

    await new Promise<void>((resolve) => trickleServer.listen(0, '127.0.0.1', () => resolve()));
    const tricklePort = (trickleServer.address() as AddressInfo).port;

    try {
      const start = Date.now();
      await assert.rejects(
        () =>
          performSinglePinnedHop(
            new URL(`http://trickle.example:${tricklePort}/slow`),
            [{ address: '127.0.0.1', family: 4 }],
            {
              method: 'GET',
              headers: {},
              timeoutMs: 500,
              wallClockTimeoutMs: 140,
              maxResponseBytes: 1024 * 1024,
            }
          ),
        (err: unknown) =>
          err instanceof RequestTimeoutError &&
          err.kind === 'wall_clock' &&
          err.code === 'ETIMEDOUT_WALL_CLOCK'
      );
      const elapsed = Date.now() - start;
      assert.ok(elapsed < 450, `Expected wall-clock deadline (~140ms), got ${elapsed}ms`);
      // Allow socket close event to propagate cleanly
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(serverSawClose, true);
    } finally {
      for (const iv of trickleIntervals) clearInterval(iv);
      trickleServer.closeAllConnections?.();
      await new Promise<void>((resolve) => trickleServer.close(() => resolve()));
    }

    // 2. Completely silent server hits socket inactivity timeout before wall-clock deadline
    const silentSockets = new Set<import('node:net').Socket>();
    const silentServer = http.createServer((req) => {
      silentSockets.add(req.socket);
      // Intentionally never send headers/bytes
    });
    await new Promise<void>((resolve) => silentServer.listen(0, '127.0.0.1', () => resolve()));
    const silentPort = (silentServer.address() as AddressInfo).port;

    try {
      await assert.rejects(
        () =>
          performSinglePinnedHop(
            new URL(`http://silent.example:${silentPort}/hang`),
            [{ address: '127.0.0.1', family: 4 }],
            {
              method: 'GET',
              headers: {},
              timeoutMs: 80,
              wallClockTimeoutMs: 600,
              maxResponseBytes: 1024,
            }
          ),
        (err: unknown) =>
          err instanceof RequestTimeoutError &&
          err.kind === 'inactivity' &&
          err.code === 'ETIMEDOUT_INACTIVITY'
      );
    } finally {
      for (const sock of silentSockets) sock.destroy();
      silentServer.closeAllConnections?.();
      await new Promise<void>((resolve) => silentServer.close(() => resolve()));
    }

    // 3. AbortSignal cancellation & listener cleanup verification
    const fastServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
    await new Promise<void>((resolve) => fastServer.listen(0, '127.0.0.1', () => resolve()));
    const fastPort = (fastServer.address() as AddressInfo).port;

    try {
      let activeAbortListeners = 0;
      const baseController = new AbortController();
      const origAdd = baseController.signal.addEventListener.bind(baseController.signal);
      const origRemove = baseController.signal.removeEventListener.bind(baseController.signal);
      baseController.signal.addEventListener = ((...args: Parameters<typeof origAdd>) => {
        activeAbortListeners++;
        return origAdd(...args);
      }) as typeof baseController.signal.addEventListener;
      baseController.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => {
        activeAbortListeners = Math.max(0, activeAbortListeners - 1);
        return origRemove(...args);
      }) as typeof baseController.signal.removeEventListener;

      const okRes = await performSinglePinnedHop(
        new URL(`http://fast.example:${fastPort}/ok`),
        [{ address: '127.0.0.1', family: 4 }],
        {
          method: 'GET',
          headers: {},
          timeoutMs: 1000,
          wallClockTimeoutMs: 1000,
          maxResponseBytes: 1024,
          signal: baseController.signal,
        }
      );
      assert.equal(okRes.status, 200);
      assert.equal(okRes.bodyBuffer.toString('utf8'), 'ok');
      assert.equal(activeAbortListeners, 0, 'Abort listener must be removed after success');

      // Explicit mid-flight abort
      const abortController = new AbortController();
      setTimeout(() => abortController.abort(), 30);
      await assert.rejects(
        () =>
          fetchWithSafeRedirectsUsingCustomFetch(
            'https://static.wikia.nocookie.net/slow.json',
            { signal: abortController.signal },
            (_url, init) =>
              new Promise((_resolve, reject) => {
                init.signal?.addEventListener('abort', () => {
                  reject(init.signal?.reason || new RequestTimeoutError('aborted'));
                });
              }),
            { wallClockTimeoutMs: 5000 }
          ),
        (err: unknown) => err instanceof RequestTimeoutError && err.kind === 'aborted'
      );

      // Streaming payload byte limit preserved
      await assert.rejects(
        () =>
          performSinglePinnedHop(
            new URL(`http://fast.example:${fastPort}/ok`),
            [{ address: '127.0.0.1', family: 4 }],
            {
              method: 'GET',
              headers: {},
              timeoutMs: 1000,
              wallClockTimeoutMs: 1000,
              maxResponseBytes: 1,
            }
          ),
        (err: unknown) => err instanceof PayloadTooLargeError
      );
    } finally {
      fastServer.closeAllConnections?.();
      await new Promise<void>((resolve) => fastServer.close(() => resolve()));
    }
  });

  test('Proxy hop configuration and X-Forwarded-For parsing fail closed on malformed rightmost tokens and handle 1-hop vs multi-hop chains', () => {
    assert.equal(resolveDefaultTrustProxyHops({} as NodeJS.ProcessEnv), 0);
    assert.equal(resolveDefaultTrustProxyHops({ K_SERVICE: 'bsdatabase' } as NodeJS.ProcessEnv), 1);
    assert.equal(resolveDefaultTrustProxyHops({ K_REVISION: 'bsdatabase-0001' } as NodeJS.ProcessEnv), 1);
    assert.equal(
      resolveDefaultTrustProxyHops({ K_SERVICE: 'bsdatabase', TRUST_PROXY_HOPS: '2' } as NodeJS.ProcessEnv),
      2
    );
    assert.equal(
      resolveDefaultTrustProxyHops({ K_SERVICE: 'bsdatabase', TRUST_PROXY_HOPS: 'invalid' } as NodeJS.ProcessEnv),
      0
    );

    const mockReq = (xff: string | string[] | undefined, remoteAddress = '10.0.0.9') =>
      ({
        headers: xff === undefined ? {} : { 'x-forwarded-for': xff },
        socket: { remoteAddress },
      }) as unknown as import('express').Request;

    // 1-hop Cloud Run ingress ignores leftmost spoofed values
    assert.equal(resolveClientIp(mockReq('1.1.1.1, 203.0.113.42'), 1), '203.0.113.42');
    assert.equal(resolveClientIp(mockReq('spoofed-left, 203.0.113.42'), 1), '203.0.113.42');

    // Multi-hop LB + Cloud Run selects the client IP appended prior to the trusted rightmost proxy hops
    assert.equal(resolveClientIp(mockReq('9.9.9.9, 198.51.100.77, 35.191.0.5'), 2), '198.51.100.77');

    // Malformed rightmost proxy token MUST fall back to socket IP rather than shifting left into spoofed tokens
    assert.equal(resolveClientIp(mockReq('1.2.3.4, not-an-ip'), 1), '10.0.0.9');
    assert.equal(resolveClientIp(mockReq('1.2.3.4, malformed, 35.191.0.5'), 2), '10.0.0.9');

    // Insufficient hops falls back to socket IP
    assert.equal(resolveClientIp(mockReq('203.0.113.42'), 2), '10.0.0.9');

    // IPv4:port, IPv6, bracketed IPv6:port, and ::ffff:IPv4 normalization
    assert.equal(resolveClientIp(mockReq('203.0.113.10:54321'), 1), '203.0.113.10');
    assert.equal(resolveClientIp(mockReq('[2001:db8::1]:443'), 1), '2001:db8::1');
    assert.equal(resolveClientIp(mockReq('::ffff:198.51.100.88'), 1), '198.51.100.88');
    assert.equal(resolveClientIp(mockReq('[::ffff:198.51.100.88]:8443'), 1), '198.51.100.88');
    assert.equal(resolveClientIp(mockReq(undefined, '::ffff:10.0.0.12'), 1), '10.0.0.12');
  });
});
