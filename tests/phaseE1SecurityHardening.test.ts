import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type http from 'node:http';
import type https from 'node:https';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { after, describe } from 'node:test';
import { terminate } from 'firebase/firestore';
import { db } from '../src/firebase.ts';
import { isFirestoreCatalogSyncFrozen } from '../src/utils/catalogSyncFreeze.ts';
import { createServerApp } from '../server.ts';
import {
  createWikiRateLimiter,
  resolveClientIp,
} from '../server/securityMiddleware.ts';
import {
  createPinnedLookup,
  fetchWithSafeRedirectsUsingCustomFetch,
  isPrivateOrReservedIp,
  PayloadTooLargeError,
  safeExternalFetchWithRedirects,
  SsrfBlockedError,
  validateSafeExternalHttpUrl,
  validateSafeExternalHttpUrlAsync,
  type DnsLookupFn,
} from '../server/urlSafety.ts';
import { sanitizePublicErrorMessage } from '../server/requestValidation.ts';
import {
  clearWikiImageCachesForTests,
  fetchWikiImageBytes,
} from '../server/wikiService.ts';
import {
  buildDeterministicMappingKey,
  validateSingleMappingByKey,
} from '../server/manualUrlValidator.ts';
import { createScheduledValidationHandler } from '../server/controllers/artworkValidationController.ts';

async function startTempServer(app: import('express').Express) {
  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

describe('Phase E.1 — Security & Reliability Hardening', () => {
  after(async () => {
    await terminate(db).catch(() => {});
  });

  test('Public Wiki API rate limiting enforces 429 + Retry-After, handles concurrency, bounds memory, ignores spoofed XFF, and exempts static/health routes', async () => {
    let fakeNow = 1_760_000_000_000;
    const app = await createServerApp({
      includeStaticOrVite: false,
      adminMiddleware: (_req, _res, next) => next(),
      wikiRateLimit: {
        windowMs: 10_000,
        maxRequests: 5,
        maxBuckets: 4,
        trustProxyHops: 0,
        nowFn: () => fakeNow,
      },
    });
    const srv = await startTempServer(app);

    try {
      // 1. Concurrent burst of 8 requests on /api/wiki/directory (limit = 5)
      const burst = await Promise.all(
        Array.from({ length: 8 }, () => fetch(`${srv.baseUrl}/api/wiki/directory`))
      );
      const okCount = burst.filter((r) => r.status === 200).length;
      const limitedResponses = burst.filter((r) => r.status === 429);
      assert.equal(okCount, 5);
      assert.equal(limitedResponses.length, 3);

      const first429 = limitedResponses[0];
      assert.ok(Number(first429.headers.get('retry-after')) >= 1);
      assert.equal(first429.headers.get('x-ratelimit-limit'), '5');
      assert.equal(first429.headers.get('x-ratelimit-remaining'), '0');
      const limitBody = (await first429.json()) as { ok: boolean; error: string };
      assert.equal(limitBody.ok, false);
      assert.match(limitBody.error, /too many/i);

      // 2. Spoofing leftmost X-Forwarded-For does NOT bypass limit when trustProxyHops = 0
      const spoofedAttempt = await fetch(`${srv.baseUrl}/api/wiki/manual-mappings`, {
        headers: { 'x-forwarded-for': '198.51.100.77' },
      });
      assert.equal(spoofedAttempt.status, 429);

      // 3. Health and local catalog routes remain completely exempt from Wiki rate limit
      const healthRes = await fetch(`${srv.baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const importedRes = await fetch(`${srv.baseUrl}/api/catalog/imported`);
      assert.equal(importedRes.status, 200);

      // 4. Advancing time past window resets quota cleanly
      fakeNow += 11_000;
      const afterWindow = await fetch(`${srv.baseUrl}/api/wiki/directory`);
      assert.equal(afterWindow.status, 200);
      assert.equal(afterWindow.headers.get('x-ratelimit-remaining'), '4');
    } finally {
      await srv.close();
    }

    // 5. Proxy-aware IP resolution ignores leftmost spoofed XFF when trustProxyHops = 1 (Cloud Run model)
    const mockReq = (xff: string, remoteAddress = '10.0.0.2') =>
      ({
        headers: { 'x-forwarded-for': xff },
        socket: { remoteAddress },
      }) as unknown as import('express').Request;

    assert.equal(resolveClientIp(mockReq('1.1.1.1, 203.0.113.42'), 0), '10.0.0.2');
    assert.equal(resolveClientIp(mockReq('1.1.1.1, 203.0.113.42'), 1), '203.0.113.42');
    assert.equal(resolveClientIp(mockReq('9.9.9.9, 8.8.8.8, 203.0.113.42'), 1), '203.0.113.42');

    // 6. Bounded memory eviction under high-cardinality traffic
    const boundedLimiter = createWikiRateLimiter({
      windowMs: 60_000,
      maxRequests: 10,
      maxBuckets: 3,
      trustProxyHops: 1,
    });
    for (const ip of ['198.51.100.1', '198.51.100.2', '198.51.100.3', '198.51.100.4', '198.51.100.5']) {
      boundedLimiter.middleware(
        mockReq(ip),
        { setHeader: () => {}, status: () => ({ json: () => {} }) } as unknown as import('express').Response,
        () => {}
      );
    }
    assert.ok(boundedLimiter.getBucketCount() <= 3);
  });

  test('URL safety blocks all reserved/private IPv4 & IPv6 variants and rejects private DNS A/AAAA resolutions', async () => {
    const blockedIps = [
      '0.0.0.0',
      '10.20.30.40',
      '100.64.0.1',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.169.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.0.0.1',
      '192.0.2.1',
      '192.88.99.1',
      '192.168.0.1',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '0:0:0:0:0:0:0:1',
      '::ffff:127.0.0.1',
      '0000:0000:0000:0000:0000:ffff:7f00:0001',
      '::ffff:169.254.169.254',
      'fe80::1',
      'fc00::1',
      'fd12:3456:789a::1',
      'fec0::1',
      'ff02::1',
      '100::1',
      '2001::1',
      '2001:db8::1',
      '2002:7f00:0001::1',
      '64:ff9b::10.0.0.1',
    ];
    for (const ip of blockedIps) {
      assert.equal(isPrivateOrReservedIp(ip), true, `Expected IP to be blocked: ${ip}`);
    }

    assert.equal(isPrivateOrReservedIp('93.184.216.34'), false);
    assert.equal(isPrivateOrReservedIp('2606:4700:4700::1111'), false);

    assert.equal(validateSafeExternalHttpUrl('https://[::ffff:7f00:1]/a.png').ok, false);
    assert.equal(validateSafeExternalHttpUrl('http://api.internal/secret').ok, false);

    // DNS returning private IPv4 (A)
    const dnsPrivateV4 = await validateSafeExternalHttpUrlAsync(
      'https://static.wikia.nocookie.net/card.png',
      { dnsLookupFn: async () => [{ address: '10.0.0.5', family: 4 }] }
    );
    assert.equal(dnsPrivateV4.ok, false);

    // DNS returning private IPv6 (AAAA)
    const dnsPrivateV6 = await validateSafeExternalHttpUrlAsync(
      'https://static.wikia.nocookie.net/card.png',
      { dnsLookupFn: async () => [{ address: 'fe80::1', family: 6 }] }
    );
    assert.equal(dnsPrivateV6.ok, false);

    // Dual-stack mixed public + private address must fail closed
    const dnsMixed = await validateSafeExternalHttpUrlAsync(
      'https://static.wikia.nocookie.net/card.png',
      {
        dnsLookupFn: async () => [
          { address: '151.101.1.194', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ],
      }
    );
    assert.equal(dnsMixed.ok, false);

    // Valid public A/AAAA passes
    const dnsPublic = await validateSafeExternalHttpUrlAsync(
      'https://static.wikia.nocookie.net/card.png',
      { dnsLookupFn: async () => [{ address: '151.101.1.194', family: 4 }] }
    );
    assert.equal(dnsPublic.ok, true);
    assert.equal(dnsPublic.addresses?.[0]?.address, '151.101.1.194');
  });

  test('SSRF protection enforces manual redirect hops, DNS rebinding rejection, MIME, streaming size cap, and sensitive header stripping', async () => {
    clearWikiImageCachesForTests();

    // 1. Redirect > 5 hops is rejected
    let hopCounter = 0;
    await assert.rejects(
      () =>
        fetchWithSafeRedirectsUsingCustomFetch(
          'https://static.wikia.nocookie.net/start.png',
          { headers: { Authorization: 'Bearer top-secret', Cookie: 'sid=123' } },
          async () => {
            hopCounter++;
            return new Response(null, {
              status: 302,
              headers: { location: `https://static.wikia.nocookie.net/hop-${hopCounter}.png` },
            });
          },
          { maxRedirects: 5 }
        ),
      (err: unknown) => err instanceof SsrfBlockedError && /maximum redirect hops/i.test(err.message)
    );

    // 2. Cross-origin redirect strips Authorization and Cookie headers & validates DNS per hop
    const seenHeaders: Array<{ url: string; auth: string | null; cookie: string | null }> = [];
    const redirectOutcome = await fetchWithSafeRedirectsUsingCustomFetch(
      'https://battle-spirits.fandom.com/wiki/Special:FilePath/BS01-001.png',
      {
        headers: {
          Authorization: 'Bearer secret-token',
          Cookie: 'session=abc',
          'User-Agent': 'BSDatabaseTest/1.0',
        },
      },
      async (url, init) => {
        const headers = new Headers(init.headers);
        seenHeaders.push({
          url,
          auth: headers.get('authorization'),
          cookie: headers.get('cookie'),
        });
        assert.equal(init.redirect, 'manual');
        if (url.includes('battle-spirits.fandom.com')) {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://static.wikia.nocookie.net/battle-spirits/BS01-001.png' },
          });
        }
        return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      },
      {
        dnsLookupFn: async () => [{ address: '151.101.1.194', family: 4 }],
      }
    );
    assert.equal(redirectOutcome.redirectCount, 1);
    assert.equal(seenHeaders[0]?.auth, 'Bearer secret-token');
    assert.equal(seenHeaders[1]?.auth, null);
    assert.equal(seenHeaders[1]?.cookie, null);

    // 3. Socket-level DNS pinning & DNS rebinding protection (100% offline deterministic test)
    const pinnedFn = createPinnedLookup('static.wikia.nocookie.net', [
      { address: '151.101.1.194', family: 4 },
    ]);
    await new Promise<void>((resolve, reject) => {
      pinnedFn('static.wikia.nocookie.net', { all: true }, (err, addrs) => {
        if (err) return reject(err);
        assert.deepEqual(addrs, [{ address: '151.101.1.194', family: 4 }]);
        resolve();
      });
    });
    await new Promise<void>((resolve, reject) => {
      pinnedFn('evil-rebind.internal', {}, (err) => {
        try {
          assert.ok(err instanceof SsrfBlockedError);
          resolve();
        } catch (assertErr) {
          reject(assertErr);
        }
      });
    });

    // Simulate 2-hop redirect where DNS rebinds to 127.0.0.1 on the 2nd hop (or retry)
    let dnsCallCount = 0;
    let transportCalls = 0;
    const pinnedIpsUsedBySocket: string[] = [];
    const rebindingDns: DnsLookupFn = async () => {
      dnsCallCount++;
      if (dnsCallCount >= 2) {
        return [{ address: '127.0.0.1', family: 4 }];
      }
      return [{ address: '151.101.1.194', family: 4 }];
    };

    const mockTransport = ((
      reqOpts: https.RequestOptions,
      cb: (res: http.IncomingMessage) => void
    ) => {
      transportCalls++;
      // Invoke the socket-pinned lookup to confirm it yields 151.101.1.194 without re-querying DNS
      const lookup = reqOpts.lookup!;
      lookup('static.wikia.nocookie.net', {}, (_err, address) => {
        pinnedIpsUsedBySocket.push(String(address));
      });
      assert.equal(reqOpts.agent, false);
      assert.equal(reqOpts.servername, 'static.wikia.nocookie.net');

      const req = new EventEmitter() as http.ClientRequest;
      req.setTimeout = () => req;
      req.destroy = () => req;
      req.end = () => {
        const res = new EventEmitter() as http.IncomingMessage;
        res.statusCode = 302;
        res.headers = { location: 'https://static.wikia.nocookie.net/hop-after-rebind.png' };
        res.resume = () => res;
        cb(res);
        return req;
      };
      return req;
    }) as unknown as typeof http.request;

    await assert.rejects(
      () =>
        safeExternalFetchWithRedirects('https://static.wikia.nocookie.net/start.png', {
          dnsLookupFn: rebindingDns,
          requestTransportFn: mockTransport,
        }),
      (err: unknown) => err instanceof SsrfBlockedError && /private or reserved/i.test(err.message)
    );
    assert.equal(dnsCallCount, 2);
    assert.equal(transportCalls, 1, 'Must never connect to hop 2 once DNS rebinds to 127.0.0.1');
    assert.deepEqual(pinnedIpsUsedBySocket, ['151.101.1.194']);

    // Verify validateSingleMappingByKey catches DNS resolving to private IP & redirect rebinding
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsdb-e1-ssrf-'));
    try {
      const stateFilePath = path.join(tmpDir, 'val.json');
      const mapping = {
        cardId: 'e1-rebind-1',
        cardNumber: 'E1-01',
        name: 'DNS Rebind Card',
        artworkUrl: 'https://cdn.example.org/image.png',
      };
      const key = buildDeterministicMappingKey(mapping, 0);

      let fetchCallsOnBlockedDns = 0;
      const blockedByDns = await validateSingleMappingByKey(key, {
        stateFilePath,
        mappingsProvider: () => [mapping],
        dnsLookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
        fetchFn: async () => {
          fetchCallsOnBlockedDns++;
          return new Response('', { status: 200 });
        },
      });
      assert.equal(blockedByDns?.status, 'broken');
      assert.equal(blockedByDns?.httpStatus, 400);
      assert.equal(fetchCallsOnBlockedDns, 0);

      // Streaming payload exceeding 15 MiB without Content-Length header is aborted
      const streamOverLimit = new ReadableStream<Uint8Array>({
        start(controller) {
          const chunk = new Uint8Array(4 * 1024 * 1024);
          for (let i = 0; i < 4; i++) {
            controller.enqueue(chunk); // 16 MiB total
          }
          controller.close();
        },
      });
      const oversizedStreamImg = await fetchWikiImageBytes(
        { fileName: 'OversizedStream.png', id: 'e1-stream-big' },
        undefined,
        undefined,
        undefined,
        async () =>
          new Response(streamOverLimit, {
            status: 200,
            headers: { 'content-type': 'image/png' },
          }),
        async () => ({
          ok: true,
          wikiUrl: 'https://static.wikia.nocookie.net/battle-spirits/big.png',
          resolvedFile: 'OversizedStream.png',
          resolvedTitle: null,
          stage: 'manual',
          stagesAttempted: ['manual'],
          wikiSearchResults: [],
          failureReason: null,
          needsManualMapping: false,
        }),
        async () => [{ address: '151.101.1.194', family: 4 }]
      );
      assert.equal(oversizedStreamImg, null);

      // Direct streaming check on fetchWithSafeRedirectsUsingCustomFetch throws PayloadTooLargeError
      await assert.rejects(
        () =>
          fetchWithSafeRedirectsUsingCustomFetch(
            'https://static.wikia.nocookie.net/huge.png',
            {},
            async () =>
              new Response(
                new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.enqueue(new Uint8Array(2048));
                    controller.close();
                  },
                }),
                { status: 200, headers: { 'content-type': 'image/png' } }
              ),
            { maxResponseBytes: 1024 }
          ),
        (err: unknown) => err instanceof PayloadTooLargeError
      );

      // Valid Wiki artwork download via fetchWikiImageBytes still succeeds
      const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const validImg = await fetchWikiImageBytes(
        { fileName: 'ValidCard.png', id: 'e1-valid-img' },
        undefined,
        undefined,
        undefined,
        async () =>
          new Response(pngBytes, {
            status: 200,
            headers: { 'content-type': 'image/png' },
          }),
        async () => ({
          ok: true,
          wikiUrl: 'https://static.wikia.nocookie.net/battle-spirits/BS01-001.png',
          resolvedFile: 'ValidCard.png',
          resolvedTitle: null,
          stage: 'manual',
          stagesAttempted: ['manual'],
          wikiSearchResults: [],
          failureReason: null,
          needsManualMapping: false,
        }),
        async () => [{ address: '151.101.1.194', family: 4 }]
      );
      assert.ok(validImg);
      assert.equal(validImg.contentType, 'image/png');
      assert.deepEqual(validImg.buffer, Buffer.from(pngBytes));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('HTTP security headers preserve Firebase Auth popups, Wiki CDN images, and AI Studio iframe compatibility', async () => {
    const app = await createServerApp({
      includeStaticOrVite: false,
      adminMiddleware: (_req, _res, next) => next(),
    });
    const srv = await startTempServer(app);

    try {
      const res = await fetch(`${srv.baseUrl}/api/health`);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-powered-by'), null);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
      assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin-allow-popups');
      assert.equal(res.headers.get('x-frame-options'), null);

      const csp = res.headers.get('content-security-policy-report-only') || '';
      assert.match(csp, /accounts\.google\.com/);
      assert.match(csp, /\*\.firebaseapp\.com/);
      assert.match(csp, /static\.wikia\.nocookie\.net/);
      assert.match(csp, /frame-ancestors 'self' https:\/\/aistudio\.google\.com/);
    } finally {
      await srv.close();
    }
  });

  test('Admin error responses sanitize internal paths, tokens, stack traces, and DB errors', async () => {
    assert.equal(
      sanitizePublicErrorMessage(
        new Error('Failed with Bearer eyJhbGciOiJIUzI1NiJ9.secret.sig'),
        'Safe fallback'
      ),
      'Safe fallback'
    );
    assert.equal(
      sanitizePublicErrorMessage(
        new Error('API key AIzaSySecretKeyLeak1234567890 failed'),
        'Safe fallback'
      ),
      'Safe fallback'
    );
    assert.equal(
      sanitizePublicErrorMessage(
        new Error('TypeError: boom\n    at Object.handler (/app/applet/server.ts:10:5)'),
        'Safe fallback'
      ),
      'Safe fallback'
    );
    assert.equal(
      sanitizePublicErrorMessage(
        new Error('ECONNREFUSED 127.0.0.1:5432'),
        'Safe fallback'
      ),
      'Safe fallback'
    );
    assert.equal(
      sanitizePublicErrorMessage(
        new Error('Import refused: valid pre-import backupId provenance is required.'),
        'Safe fallback'
      ),
      'Import refused: valid pre-import backupId provenance is required.'
    );

    // Express route error sanitization on /api/admin/* and /api/admin/validation/scheduled
    const app = await createServerApp({
      includeStaticOrVite: false,
      adminMiddleware: (_req, _res, next) => next(),
      catalogStateFilePath: path.join(os.tmpdir(), 'bsdb-e1-nonexistent', 'bad\0path', 'state.json'),
    });
    const srv = await startTempServer(app);

    try {
      const checkOneErr = await fetch(`${srv.baseUrl}/api/admin/validation/check-one`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mappingKey: 'nonexistent-key' }),
      });
      assert.equal(checkOneErr.status, 404);
      const checkOneBody = (await checkOneErr.json()) as { error: string };
      assert.equal(checkOneBody.error, 'Manual mapping entry not found');

      // Scheduled controller catch block strips leaked internal error details
      const scheduledHandler = createScheduledValidationHandler({
        expectedSecret: 'cron-secret-test',
        deps: {
          mappingsProvider: () => {
            throw new Error('ENOENT: open /var/secrets/firebase-adminsdk.json Bearer secret123');
          },
        },
      });
      let capturedStatus = 0;
      let capturedJson: Record<string, unknown> = {};
      await scheduledHandler(
        {
          headers: { 'x-validation-cron-secret': 'cron-secret-test' },
          setTimeout: () => {},
        } as unknown as import('express').Request,
        {
          setTimeout: () => {},
          status(code: number) {
            capturedStatus = code;
            return {
              json(body: Record<string, unknown>) {
                capturedJson = body;
              },
            };
          },
        } as unknown as import('express').Response
      );
      assert.equal(capturedStatus, 500);
      assert.equal(capturedJson.error, 'Scheduled validation failed');
      assert.equal(String(capturedJson.error).includes('/var/secrets'), false);
      assert.equal(String(capturedJson.error).includes('secret123'), false);
    } finally {
      await srv.close();
    }
  });

  test('Global Firestore catalog synchronization freeze remains active by default', async () => {
    assert.equal(isFirestoreCatalogSyncFrozen(), true);

    const app = await createServerApp({
      includeStaticOrVite: false,
      adminMiddleware: (_req, _res, next) => next(),
    });
    const srv = await startTempServer(app);
    try {
      const pubRes = await fetch(`${srv.baseUrl}/api/catalog/published`);
      assert.equal(pubRes.status, 200);
      const body = (await pubRes.json()) as {
        sets: unknown[];
        cards: unknown[];
        cacheStatus: string;
        quotaCooldownActive: boolean;
      };
      assert.deepEqual(body.sets, []);
      assert.deepEqual(body.cards, []);
      assert.equal(body.cacheStatus, 'COOLDOWN');
      assert.equal(body.quotaCooldownActive, true);

      const invRes = await fetch(`${srv.baseUrl}/api/admin/catalog/published-cache/invalidate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      assert.equal(invRes.status, 503);
      const invBody = (await invRes.json()) as { paused: boolean; error: string };
      assert.equal(invBody.paused, true);
      assert.match(invBody.error, /temporarily paused/i);
    } finally {
      await srv.close();
    }
  });
});
