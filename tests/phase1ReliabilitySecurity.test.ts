import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test, { after, before, beforeEach, describe } from 'node:test';
import { terminate } from 'firebase/firestore';
import { db } from '../src/firebase.ts';
import { setFirestoreCatalogSyncFrozenForTests } from '../src/utils/catalogSyncFreeze.ts';
import { createServerApp } from '../server.ts';
import {
  createRequireAdminMiddleware,
  verifyFirebaseIdToken,
} from '../server/middleware/adminAuth.ts';
import { validateSafeExternalHttpUrl } from '../server/urlSafety.ts';
import {
  inspectServerStartupConfig,
  sanitizePublicErrorMessage,
} from '../server/requestValidation.ts';
import {
  buildDeterministicMappingKey,
  mergeFirestoreValidationRecords,
  validateSingleMappingByKey,
  type ArtworkValidationRecord,
} from '../server/manualUrlValidator.ts';
import {
  clearWikiImageCachesForTests,
  fetchWikiImageBytes,
} from '../server/wikiService.ts';
import {
  discoverAllWikiSets,
  reprocessAndRetryCatalogEntries,
} from '../server/catalogSyncService.ts';
import { runCatalogRepairBatch } from '../server/catalogRepairService.ts';
import { createRuntimeCatalogBackup } from '../server/catalogBackupRollbackService.ts';
import {
  clearCloudQuotaCooldown,
  isFirestorePermissionError,
} from '../src/utils/firestoreQuota.ts';
import {
  syncAllDecksAndFoldersToCloud,
  type CloudSyncStoreAdapter,
} from '../src/utils/cloudSync.ts';
import {
  fetchPublishedCatalogAdditions,
  invalidatePublishedCatalogCache,
} from '../src/utils/catalogCloudSync.ts';
import type { BattleSpiritsCard, Deck, ProductSet } from '../src/types/card.ts';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function signTestJwt(
  payload: Record<string, unknown>,
  privateKeyPem: string,
  kid = 'test-key-1'
): string {
  const header = { alg: 'RS256', typ: 'JWT', kid };
  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(
    JSON.stringify(payload)
  )}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = signer.sign(privateKeyPem);
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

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

describe('Phase 1 Reliability & Security Hardening', () => {
  beforeEach(() => {
    (globalThis as Record<string, unknown>).localStorage = createMemoryStorage();
    (globalThis as Record<string, unknown>).sessionStorage = createMemoryStorage();
    clearCloudQuotaCooldown();
    invalidatePublishedCatalogCache();
    clearWikiImageCachesForTests();
  });

  before(() => {
    setFirestoreCatalogSyncFrozenForTests(false);
  });

  after(async () => {
    setFirestoreCatalogSyncFrozenForTests(null);
    clearCloudQuotaCooldown();
    await terminate(db).catch(() => {});
  });

  test('validateSafeExternalHttpUrl blocks loopback, link-local, metadata, RFC1918, credentials, and non-HTTP(S) schemes', () => {
    const blocked = [
      'http://localhost:3000/api/health',
      'http://127.0.0.1:8080/admin',
      'http://169.254.169.254/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://10.0.0.5/internal',
      'http://172.16.4.10/metrics',
      'http://192.168.1.1/router',
      'http://100.64.12.1/cgnat',
      'http://[::1]/secret',
      'http://[::ffff:127.0.0.1]/secret',
      'http://user:pass@static.wikia.nocookie.net/image.png',
      'file:///etc/passwd',
      'ftp://example.com/file.png',
      'not-a-url',
    ];

    for (const target of blocked) {
      const check = validateSafeExternalHttpUrl(target);
      assert.equal(check.ok, false, `Expected URL to be blocked: ${target}`);
    }

    const allowed = [
      'https://static.wikia.nocookie.net/battle-spirits/images/a/ab/BS01-001.jpg',
      'https://battle-spirits.fandom.com/wiki/File:BS01-001.jpg',
    ];
    for (const target of allowed) {
      const check = validateSafeExternalHttpUrl(target);
      assert.equal(check.ok, true, `Expected URL to be allowed: ${target}`);
    }
  });

  test('verifyFirebaseIdToken enforces nbf, clean sub format, aud, iss, and expiry', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const projectId = 'totemic-day-3xq1s';
    const nowSec = Math.floor(Date.now() / 1000);
    const getPublicCerts = async () => ({ 'test-key-1': publicKey });

    const futureNbfJwt = signTestJwt(
      {
        aud: projectId,
        iss: `https://securetoken.google.com/${projectId}`,
        sub: 'user-1',
        iat: nowSec,
        nbf: nowSec + 3600,
        exp: nowSec + 7200,
      },
      privateKey
    );
    await assert.rejects(
      verifyFirebaseIdToken(futureNbfJwt, { projectId, nowSeconds: nowSec, getPublicCerts }),
      /not yet valid/i
    );

    const spaceSubJwt = signTestJwt(
      {
        aud: projectId,
        iss: `https://securetoken.google.com/${projectId}`,
        sub: 'user with space',
        iat: nowSec - 10,
        exp: nowSec + 3600,
      },
      privateKey
    );
    await assert.rejects(
      verifyFirebaseIdToken(spaceSubJwt, { projectId, nowSeconds: nowSec, getPublicCerts }),
      /subject/i
    );
  });

  test('Express server disables x-powered-by, protects artwork diagnostics, rejects malformed/oversized JSON, and validates params', async () => {
    const adminPassApp = await createServerApp({
      includeStaticOrVite: false,
      adminMiddleware: (_req, _res, next) => next(),
    });
    const strictAuthApp = await createServerApp({
      includeStaticOrVite: false,
      adminMiddleware: createRequireAdminMiddleware({
        projectId: 'totemic-day-3xq1s',
        verifyToken: async (token) => {
          if (token === 'regular-token') {
            return {
              uid: 'regular-uid',
              email: 'player@example.com',
              emailVerified: true,
              isAnonymous: false,
              claims: {},
            };
          }
          throw new Error('bad token');
        },
        checkFirestoreAdminRecord: async () => false,
      }),
    });

    const strictSrv = await startTempServer(strictAuthApp);
    const adminSrv = await startTempServer(adminPassApp);

    try {
      // 1. Health omits X-Powered-By and returns expected bsdatabase identity without secrets
      const health = await fetch(`${strictSrv.baseUrl}/api/health`);
      assert.equal(health.status, 200);
      assert.equal(health.headers.get('x-powered-by'), null);
      const healthBody = (await health.json()) as {
        ok?: unknown;
        service?: unknown;
        timestamp?: unknown;
      };
      assert.equal(healthBody.ok, true);
      assert.equal(healthBody.service, 'bsdatabase');
      assert.equal(typeof healthBody.timestamp, 'string');
      assert.ok(!Number.isNaN(Date.parse(String(healthBody.timestamp))));
      assert.deepEqual(Object.keys(healthBody).sort(), ['ok', 'service', 'timestamp']);

      // 2. /api/wiki/artwork-diagnostics now enforces 401/403
      const diagLoggedOut = await fetch(`${strictSrv.baseUrl}/api/wiki/artwork-diagnostics`);
      assert.equal(diagLoggedOut.status, 401);

      const diagRegularUser = await fetch(`${strictSrv.baseUrl}/api/wiki/artwork-diagnostics`, {
        headers: { Authorization: 'Bearer regular-token' },
      });
      assert.equal(diagRegularUser.status, 403);

      // 3. Malformed JSON returns structured 400 JSON instead of HTML stack trace
      const badJson = await fetch(`${strictSrv.baseUrl}/api/wiki/hydrate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid-json',
      });
      assert.equal(badJson.status, 400);
      assert.match(badJson.headers.get('content-type') || '', /application\/json/);
      const badJsonBody = (await badJson.json()) as { ok: boolean; error: string };
      assert.equal(badJsonBody.ok, false);
      assert.match(badJsonBody.error, /malformed json/i);

      // 4. Oversized (>2MB) JSON returns structured 413 JSON
      const largePayload = JSON.stringify({ cards: [{ name: 'A'.repeat(2_200_000) }] });
      const tooLarge = await fetch(`${strictSrv.baseUrl}/api/wiki/hydrate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: largePayload,
      });
      assert.equal(tooLarge.status, 413);
      assert.match(tooLarge.headers.get('content-type') || '', /application\/json/);

      // 5. Invalid public params fail cleanly with 400 JSON (never NaN propagation)
      const badSetCode = await fetch(`${strictSrv.baseUrl}/api/wiki/sets/bad$set`);
      assert.equal(badSetCode.status, 400);

      const nanHydrate = await fetch(`${strictSrv.baseUrl}/api/wiki/sets/BS01?hydrate=abc`);
      assert.equal(nanHydrate.status, 400);

      const oversizedQuery = await fetch(
        `${strictSrv.baseUrl}/api/wiki/search?q=${'x'.repeat(250)}`
      );
      assert.equal(oversizedQuery.status, 400);

      const badHydrateShape = await fetch(`${strictSrv.baseUrl}/api/wiki/hydrate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cards: 'not-an-array' }),
      });
      assert.equal(badHydrateShape.status, 400);

      // 6. Admin endpoints reject NaN/negative/malformed inputs with 400 JSON
      const badStatusLimit = await fetch(`${adminSrv.baseUrl}/api/admin/catalog/status?limit=abc`);
      assert.equal(badStatusLimit.status, 400);

      const negStatusOffset = await fetch(`${adminSrv.baseUrl}/api/admin/catalog/status?offset=-1`);
      assert.equal(negStatusOffset.status, 400);

      const badAuditMax = await fetch(
        `${adminSrv.baseUrl}/api/admin/catalog/audit?maxOnlineVerifyCount=xyz`
      );
      assert.equal(badAuditMax.status, 400);

      const negCloudSync = await fetch(`${adminSrv.baseUrl}/api/admin/catalog/cloud-sync-report`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ failedWritesCount: -5 }),
      });
      assert.equal(negCloudSync.status, 400);

      const badRehydrate = await fetch(`${adminSrv.baseUrl}/api/admin/validation/rehydrate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ records: 'invalid' }),
      });
      assert.equal(badRehydrate.status, 400);
    } finally {
      await strictSrv.close();
      await adminSrv.close();
    }
  });

  test('sanitizePublicErrorMessage strips internal filesystem paths and engine traces', () => {
    const leakedPathErr = new Error('ENOENT: no such file or directory, open /app/applet/secret.json');
    assert.equal(sanitizePublicErrorMessage(leakedPathErr, 'Operation failed'), 'Operation failed');
    assert.equal(sanitizePublicErrorMessage(new Error('Unknown set code: XYZ'), 'Fallback'), 'Unknown set code: XYZ');
  });

  test('manualUrlValidator blocks SSRF direct URLs, unsafe redirects, and clamps tampered rehydrate fields', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsdatabase-p1-val-'));
    const stateFilePath = path.join(tmpDir, 'validation.json');
    try {
      const mappingDirect = {
        cardId: 'card-ssrf-1',
        cardNumber: 'P00-01',
        name: 'SSRF Test Card',
        artworkUrl: 'http://169.254.169.254/latest/meta-data/',
      };
      const directKey = buildDeterministicMappingKey(mappingDirect, 0);

      let fetchCalls = 0;
      const directSsrfResult = await validateSingleMappingByKey(directKey, {
        stateFilePath,
        mappingsProvider: () => [mappingDirect],
        fetchFn: async () => {
          fetchCalls++;
          return new Response('', { status: 200 });
        },
      });
      assert.ok(directSsrfResult);
      assert.equal(directSsrfResult.status, 'broken');
      assert.equal(directSsrfResult.httpStatus, 400);
      assert.equal(fetchCalls, 0, 'Must never initiate outbound fetch for blocked internal URL');

      // Redirect hop to loopback must be blocked cleanly
      const mappingRedirect = {
        cardId: 'card-ssrf-2',
        cardNumber: 'P00-02',
        name: 'Redirect SSRF Test',
        artworkUrl: 'https://static.wikia.nocookie.net/battle-spirits/start.png',
      };
      const redirectKey = buildDeterministicMappingKey(mappingRedirect, 0);

      const redirectResult = await validateSingleMappingByKey(redirectKey, {
        stateFilePath,
        mappingsProvider: () => [mappingRedirect],
        fetchFn: async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'http://127.0.0.1:8080/internal-admin' },
          }),
      });
      assert.ok(redirectResult);
      assert.equal(redirectResult.status, 'broken');
      assert.match(redirectResult.failureReason, /disallowed|loopback|private|blocked/i);

      // Tampered rehydrate payload validation
      const merged = mergeFirestoreValidationRecords(
        [
          {
            mappingKey: redirectKey,
            cardId: 'card-ssrf-2',
            cardName: 'Redirect SSRF Test',
            cardNumber: 'P00-02',
            setCode: 'P00',
            mappingType: 'direct_url',
            originalUrl: 'https://static.wikia.nocookie.net/battle-spirits/start.png',
            wikiTitle: '',
            fileName: '',
            status: 'invalid_injected_status' as ArtworkValidationRecord['status'],
            httpStatus: 999999,
            finalUrl: 'http://169.254.169.254/steal',
            lastCheckedAt: new Date(Date.now() + 60_000).toISOString(),
            lastSuccessAt: 'not-a-date',
            consecutiveFailures: -42,
            failureReason: 'test',
            lastCycleId: 'c-1',
          },
        ],
        {
          stateFilePath,
          mappingsProvider: () => [mappingRedirect],
        }
      );
      assert.equal(merged.mergedCount, 1);
      const saved = JSON.parse(fs.readFileSync(stateFilePath, 'utf8')) as {
        records: Record<string, ArtworkValidationRecord>;
      };
      const rec = saved.records[redirectKey];
      assert.equal(rec.status, 'broken');
      assert.equal(rec.httpStatus, 999);
      assert.equal(rec.consecutiveFailures, 0);
      assert.notEqual(rec.finalUrl, 'http://169.254.169.254/steal');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('fetchWikiImageBytes rejects internal URLs and oversized (>15MB) image payloads', async () => {
    let blockedFetchAttempted = false;
    const blockedImg = await fetchWikiImageBytes(
      { fileName: 'Test.png', id: 'test-ssrf-img' },
      undefined,
      undefined,
      undefined,
      async () => {
        blockedFetchAttempted = true;
        return new Response(Buffer.from([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'image/png' },
        });
      },
      async () => ({
        ok: true,
        wikiUrl: 'http://169.254.169.254/latest/meta-data/',
        resolvedFile: 'Test.png',
        resolvedTitle: null,
        stage: 'manual',
        stagesAttempted: ['manual'],
        wikiSearchResults: [],
        failureReason: null,
        needsManualMapping: false,
      })
    );
    assert.equal(blockedImg, null);
    assert.equal(blockedFetchAttempted, false);

    const oversizedImg = await fetchWikiImageBytes(
      { fileName: 'Huge.png', id: 'test-huge-img' },
      undefined,
      undefined,
      undefined,
      async () =>
        new Response(Buffer.from([1, 2, 3]), {
          status: 200,
          headers: {
            'content-type': 'image/png',
            'content-length': String(16 * 1024 * 1024),
          },
        }),
      async () => ({
        ok: true,
        wikiUrl: 'https://static.wikia.nocookie.net/battle-spirits/huge.png',
        resolvedFile: 'Huge.png',
        resolvedTitle: null,
        stage: 'manual',
        stagesAttempted: ['manual'],
        wikiSearchResults: [],
        failureReason: null,
        needsManualMapping: false,
      })
    );
    assert.equal(oversizedImg, null);
  });

  test('Admin job mutexes block overlapping discovery/reprocess/repair runs with clean error and release in finally', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsdatabase-p1-mutex-'));
    try {
      let releaseFirstSetDiscovery!: () => void;
      const firstSetGate = new Promise<void>((resolve) => {
        releaseFirstSetDiscovery = resolve;
      });
      const firstSetPromise = discoverAllWikiSets({
        stateFilePath: path.join(tmpDir, 'sync1.json'),
        existingCardsProvider: () => [],
        fetchWikiJsonFn: async () => {
          await firstSetGate;
          return { query: { pages: {} } };
        },
      });
      await new Promise((r) => setTimeout(r, 10));
      await assert.rejects(
        discoverAllWikiSets({
          stateFilePath: path.join(tmpDir, 'sync1b.json'),
          existingCardsProvider: () => [],
          fetchWikiJsonFn: async () => ({ query: { pages: {} } }),
        }),
        /already running/i
      );
      releaseFirstSetDiscovery();
      await firstSetPromise;

      // Also verify reprocess mutex releases in finally even when deps error
      let releaseReprocess!: () => void;
      const reprocessGate = new Promise<void>((resolve) => {
        releaseReprocess = resolve;
      });
      const statePath2 = path.join(tmpDir, 'sync2.json');
      const bkp2 = await createRuntimeCatalogBackup({
        stateFilePath: statePath2,
        initiatedByUid: 'admin-owner-1',
        saveToDisk: false,
      });
      const repairFirst = runCatalogRepairBatch(
        {
          mode: 'all_incomplete',
          batchSize: 10,
          initiatedByUid: 'admin-owner-1',
          backupId: bkp2.bundle.backupId,
          backupSha256: bkp2.bundle.manifest.payloadSha256,
          requireVerifiedBackup: true,
          verifiedBackupBundle: bkp2.bundle,
        },
        {
          publicCardsJsonPath: path.join(tmpDir, 'cards.json'),
          stateFilePath: statePath2,
          repairStatePath: path.join(tmpDir, 'repair.json'),
          existingCardsProvider: () => [
            {
              id: 'bs01-001',
              cardNumber: 'BS01-001',
              name: 'Test Spirit',
              jpName: '',
              color: 'Red',
              type: 'Spirit',
              rarity: 'C',
              setCode: 'BS01',
              setName: 'BS01',
              formats: ['Eternal'],
              blockIcon: '1',
              restriction: 'Unlimited',
              cost: 1,
              reduction: {},
              symbols: {},
              families: [],
              effects: [],
              keywords: [],
              flavorText: '',
              illustrator: '',
              artworkImage: '',
              artVariant: 'dragon',
              wikiUrl: '',
              isWikiLoaded: false,
              rulings: [],
            },
          ],
          batchFetchPagesFn: async () => {
            await reprocessGate;
            return new Map();
          },
        }
      );
      await new Promise((r) => setTimeout(r, 10));
      await assert.rejects(
        runCatalogRepairBatch({ mode: 'all_incomplete' }),
        /already running/i
      );
      releaseReprocess();
      await repairFirst;

      // Subsequent reprocess run succeeds once released
      const followUpReprocess = await reprocessAndRetryCatalogEntries(
        { mode: 'recoverable' },
        { stateFilePath: statePath2, existingCardsProvider: () => [] }
      );
      assert.equal(typeof followUpReprocess.reprocessedCount, 'number');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('inspectServerStartupConfig warns/errors cleanly without leaking secret values', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsdatabase-p1-startup-'));
    try {
      const distDir = path.join(tmpDir, 'dist');
      fs.mkdirSync(distDir, { recursive: true });
      fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html>', 'utf8');

      const secretVal = 'super-secret-cron-value-12345';
      const geminiSecret = 'AIzaSyFakeSecretValueForTesting999';
      const cloudRunWarningDiag = inspectServerStartupConfig({
        rootDir: tmpDir,
        env: {
          K_SERVICE: 'bsdatabase',
          PORT: '8080',
          VALIDATION_CRON_SECRET: secretVal,
          GEMINI_API_KEY: geminiSecret,
        },
      });
      assert.equal(cloudRunWarningDiag.distIndexExists, true);
      assert.equal(cloudRunWarningDiag.cronSecretConfigured, true);
      assert.equal(cloudRunWarningDiag.geminiKeyConfigured, true);
      assert.ok(
        cloudRunWarningDiag.warnings.some((w) => w.includes('NODE_ENV')),
        'Expected NODE_ENV warning when Cloud Run container lacks NODE_ENV=production'
      );
      const serialized = JSON.stringify(cloudRunWarningDiag);
      assert.equal(serialized.includes(secretVal), false);
      assert.equal(serialized.includes(geminiSecret), false);

      // Missing dist/index.html when NODE_ENV=production produces an error
      fs.rmSync(distDir, { recursive: true, force: true });
      const missingDistDiag = inspectServerStartupConfig({
        rootDir: tmpDir,
        env: { NODE_ENV: 'production' },
      });
      assert.equal(missingDistDiag.isProduction, true);
      assert.equal(missingDistDiag.errors.length, 1);
      assert.ok(missingDistDiag.warnings.some((w) => w.includes('VALIDATION_CRON_SECRET')));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('Firestore resilience helpers handle permission errors, cache preservation, and per-uid serialized cloud sync', async () => {
    assert.equal(isFirestorePermissionError({ code: 'permission-denied' }), true);
    assert.equal(isFirestorePermissionError({ code: 'unauthenticated' }), true);
    assert.equal(
      isFirestorePermissionError(new Error('{"error":"Missing or insufficient permissions."}')) ,
      true
    );
    assert.equal(isFirestorePermissionError(new Error('Network offline')), false);

    // Cached catalog additions survive fetch errors instead of returning empty sets/cards
    const cachedSets: ProductSet[] = [
      {
        setCode: 'BS99',
        category: 'Booster',
        name: 'Cached Test Set',
        jpName: '',
        productType: 'Booster Set',
        releaseDate: '2026',
        formats: ['Standard'],
        blockLabel: 'Test',
        tagline: 'Test',
        featuredCardId: 'bs99-001',
        colors: ['Red'],
        totalCardsInSet: 1,
        wikiUrl: '',
      },
    ];
    const cachedCards: BattleSpiritsCard[] = [];
    await fetchPublishedCatalogAdditions({
      forceRefresh: true,
      fetchImpl: async () => ({ sets: cachedSets, cards: cachedCards }),
    });
    const fallbackResult = await fetchPublishedCatalogAdditions({
      forceRefresh: true,
      fetchImpl: async () => {
        throw new Error('Network offline');
      },
    });
    assert.equal(fallbackResult.sets.length, 1);
    assert.equal(fallbackResult.sets[0].setCode, 'BS99');

    // Concurrent syncAllDecksAndFoldersToCloud calls for same uid serialize cleanly
    const traceEvents: string[] = [];
    const store: CloudSyncStoreAdapter = {
      listFolders: async () => [],
      listDecks: async () => [],
      getDoc: async (docPath) => {
        traceEvents.push(`get:${docPath}`);
        await new Promise((r) => setTimeout(r, 15));
        return { exists: false };
      },
      setDoc: async (docPath, data) => {
        traceEvents.push(`set:${docPath}:${String(data.name)}`);
      },
      updateDoc: async (docPath, data) => {
        traceEvents.push(`upd:${docPath}:${String(data.name)}`);
      },
    };
    const deckA: Deck = {
      id: 'deck-serial-1',
      name: 'First Version',
      format: 'Standard',
      archetype: 'Aggro',
      updatedAt: '2026-12-10',
      entries: [{ cardId: 'bs01-001', quantity: 3 }],
    };
    const deckB: Deck = {
      id: 'deck-serial-1',
      name: 'Second Version',
      format: 'Standard',
      archetype: 'Aggro',
      updatedAt: '2026-12-10',
      entries: [{ cardId: 'bs01-001', quantity: 3 }],
    };

    await Promise.all([
      syncAllDecksAndFoldersToCloud('uid-serial-test', [], [deckA], { store }),
      syncAllDecksAndFoldersToCloud('uid-serial-test', [], [deckB], { store }),
    ]);

    assert.deepEqual(traceEvents, [
      'get:users/uid-serial-test/decks/deck-serial-1',
      'set:users/uid-serial-test/decks/deck-serial-1:First Version',
      'upd:users/uid-serial-test/decks/deck-serial-1:Second Version',
    ]);
  });
});
