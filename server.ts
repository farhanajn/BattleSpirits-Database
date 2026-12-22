import fs from 'node:fs';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fetchWikiImageBytes,
  getManualCardMappingsList,
  getSyncedWikiDirectory,
  getWikiBanList,
  getWikiCardDetail,
  getWikiSet,
  hydrateWikiCardsBatch,
  resolveWikiCardImageMetadata,
  runMissingArtworkDiagnostic,
  searchWikiCards,
} from './server/wikiService.ts';
import {
  compareCatalogWithWiki,
  discoverAllWikiCardsGlobal,
  discoverAllWikiSets,
  executeCatalogImport,
  getCatalogDashboardSnapshot,
  getImportedCatalogPayload,
  recordCloudSyncFailureStats,
  reprocessAndRetryCatalogEntries,
  runCatalogScanBatch,
  scanWikiSetByCode,
  setDiscoveredCardApproval,
  validateCatalogImport,
} from './server/catalogSyncService.ts';
import {
  auditCatalogRecords,
  getCatalogRepairStatus,
  runCatalogRepairBatch,
  type RepairMode,
} from './server/catalogRepairService.ts';
import {
  getValidationDashboardSnapshot,
  mergeFirestoreValidationRecords,
  runManualValidationJob,
  startManualValidationScheduler,
  validateSingleMappingByKey,
  type ArtworkValidationRecord,
} from './server/manualUrlValidator.ts';
import { artworkValidationRouter } from './server/controllers/artworkValidationController.ts';
import {
  requireAdminMiddleware,
  type AuthenticatedAdminRequest,
} from './server/middleware/adminAuth.ts';
import {
  createRuntimeCatalogBackup,
  executeRuntimeCatalogRollback,
  RuntimeBackupProvenanceError,
  SelectiveRollbackError,
  validateRuntimeBackupProvenanceForImport,
} from './server/catalogBackupRollbackService.ts';
import {
  isValidCatalogDocId,
  type CatalogBackupBundle,
} from './src/utils/catalogBackupAndRollback.ts';
import {
  inspectServerStartupConfig,
  isPlainObject,
  isValidSetCodeParam,
  parseBoundedIntParam,
  parseOptionalBoundedString,
  parseOptionalStringArray,
  sanitizePublicErrorMessage,
} from './server/requestValidation.ts';
import type { BattleSpiritsCard } from './src/types/card.ts';
import {
  DEFAULT_PUBLISHED_CATALOG_HTTP_MAX_AGE_SEC,
  DEFAULT_PUBLISHED_CATALOG_HTTP_SWR_SEC,
  getPublishedCatalogFeed,
  invalidatePublishedCatalogServerCache,
  type PublishedCatalogCacheOptions,
} from './server/publishedCatalogCache.ts';
import {
  FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE,
  isFirestoreCatalogSyncFrozen,
} from './src/utils/catalogSyncFreeze.ts';
import {
  createSecurityHeadersMiddleware,
  createWikiRateLimiter,
  type WikiRateLimitOptions,
} from './server/securityMiddleware.ts';
import {
  registerCompressedCatalogRoute,
  type CompressedCatalogRouteOptions,
} from './server/catalogDelivery.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);

export interface CreateServerAppOptions {
  includeStaticOrVite?: boolean;
  adminMiddleware?: express.RequestHandler;
  catalogStateFilePath?: string;
  publishedCatalogOptions?: PublishedCatalogCacheOptions;
  wikiRateLimit?: WikiRateLimitOptions;
  compressedCatalogOptions?: CompressedCatalogRouteOptions;
}

export async function createServerApp(
  options?: CreateServerAppOptions
): Promise<express.Express> {
  const app = express();
  app.disable('x-powered-by');
  app.use(createSecurityHeadersMiddleware());
  registerCompressedCatalogRoute(app, options?.compressedCatalogOptions);
  app.use(express.json({ limit: '2mb' }));

  const adminGuard = options?.adminMiddleware ?? requireAdminMiddleware;

  const wikiRateLimiter = createWikiRateLimiter({
    ...options?.wikiRateLimit,
    skip: (req) => {
      if (req.path === '/artwork-diagnostics') return true;
      return options?.wikiRateLimit?.skip ? options.wikiRateLimit.skip(req) : false;
    },
  });

  app.get('/api/health', (_req, res) => {
    res.status(200).json({ ok: true, service: 'bsdatabase', timestamp: new Date().toISOString() });
  });

  // Rate-limit all public /api/wiki/* endpoints per client IP (per Cloud Run instance;
  // local static catalog browsing /, /cards.json, /api/health, and /api/catalog/* remain exempt).
  app.use('/api/wiki', wikiRateLimiter.middleware);

  app.get('/api/wiki/directory', (_req, res) => {
    const { sets, syncedAt } = getSyncedWikiDirectory();
    res.json({ sets, syncedAt });
  });

  app.get('/api/wiki/banlist', async (_req, res) => {
    try {
      const banlist = await getWikiBanList();
      res.json(banlist);
    } catch (err) {
      res.status(500).json({ error: sanitizePublicErrorMessage(err, 'Failed to load banlist') });
    }
  });

  app.get('/api/wiki/sets/:setCode', async (req, res) => {
    try {
      const setCode = String(req.params.setCode || '').trim();
      if (!isValidSetCodeParam(setCode)) {
        res.status(400).json({ error: 'Invalid set code parameter' });
        return;
      }
      const hydrateParsed = parseBoundedIntParam(req.query.hydrate, {
        fieldName: 'hydrate',
        defaultValue: 180,
        min: 20,
        max: 1000,
      });
      if (!hydrateParsed.ok) {
        res.status(400).json({ error: hydrateParsed.error });
        return;
      }
      const data = await getWikiSet(setCode, hydrateParsed.value ?? 180);
      res.json(data);
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : '';
      const status = /unknown set code/i.test(rawMessage) ? 404 : 500;
      res.status(status).json({ error: sanitizePublicErrorMessage(err, 'Failed to load wiki set') });
    }
  });

  app.get('/api/wiki/card', async (req, res) => {
    try {
      const titleParsed = parseOptionalBoundedString(req.query.title, {
        maxLength: 300,
        fieldName: 'title',
      });
      if (!titleParsed.ok) {
        res.status(400).json({ error: titleParsed.error });
        return;
      }
      if (!titleParsed.value) {
        res.status(400).json({ error: 'Missing title parameter' });
        return;
      }
      const nameParsed = parseOptionalBoundedString(req.query.name, {
        maxLength: 200,
        fieldName: 'name',
      });
      if (!nameParsed.ok) {
        res.status(400).json({ error: nameParsed.error });
        return;
      }
      const cardNumberParsed = parseOptionalBoundedString(req.query.cardNumber, {
        maxLength: 64,
        fieldName: 'cardNumber',
      });
      if (!cardNumberParsed.ok) {
        res.status(400).json({ error: cardNumberParsed.error });
        return;
      }
      const setCodeParsed = parseOptionalBoundedString(req.query.setCode, {
        maxLength: 64,
        fieldName: 'setCode',
      });
      if (!setCodeParsed.ok) {
        res.status(400).json({ error: setCodeParsed.error });
        return;
      }
      const setNameParsed = parseOptionalBoundedString(req.query.setName, {
        maxLength: 200,
        fieldName: 'setName',
      });
      if (!setNameParsed.ok) {
        res.status(400).json({ error: setNameParsed.error });
        return;
      }
      const card = await getWikiCardDetail(titleParsed.value, {
        name: nameParsed.value,
        cardNumber: cardNumberParsed.value,
        setCode: setCodeParsed.value,
        setName: setNameParsed.value,
        isRevival:
          req.query.isRevival === 'true'
            ? true
            : req.query.isRevival === 'false'
            ? false
            : undefined,
      });
      res.json({ card });
    } catch (err) {
      res.status(500).json({ error: sanitizePublicErrorMessage(err, 'Failed to load card details') });
    }
  });

  app.post('/api/wiki/hydrate', async (req, res) => {
    try {
      if (!isPlainObject(req.body) || !Array.isArray(req.body.cards)) {
        res.status(400).json({ error: 'Invalid hydrate payload: expected { cards: [...] }' });
        return;
      }
      if (req.body.cards.length > 200) {
        res.status(400).json({ error: 'Invalid hydrate payload: maximum 200 cards allowed' });
        return;
      }
      for (const item of req.body.cards) {
        if (!isPlainObject(item)) {
          res.status(400).json({ error: 'Invalid hydrate payload: each card entry must be an object' });
          return;
        }
      }
      const cards = req.body.cards as BattleSpiritsCard[];
      const hydrated = await hydrateWikiCardsBatch(cards.slice(0, 100));
      res.json({ cards: hydrated });
    } catch (err) {
      res.status(500).json({ error: sanitizePublicErrorMessage(err, 'Failed to hydrate cards') });
    }
  });

  app.get('/api/wiki/search', async (req, res) => {
    try {
      const qParsed = parseOptionalBoundedString(req.query.q, {
        maxLength: 160,
        fieldName: 'q',
      });
      if (!qParsed.ok) {
        res.status(400).json({ error: qParsed.error });
        return;
      }
      const format =
        req.query.format === 'Standard' || req.query.format === 'Eternal'
          ? req.query.format
          : 'All';
      if (!qParsed.value) {
        res.json({ cards: [] });
        return;
      }
      const cards = await searchWikiCards(qParsed.value, format);
      res.json({ cards });
    } catch (err) {
      res.status(500).json({ error: sanitizePublicErrorMessage(err, 'Wiki search failed') });
    }
  });

  app.get('/api/wiki/manual-mappings', (_req, res) => {
    const mappings = getManualCardMappingsList();
    res.json({ count: mappings.length, mappings });
  });

  app.get('/api/wiki/artwork-diagnostics', adminGuard, async (req, res) => {
    try {
      const setParsed = parseOptionalBoundedString(req.query.set, {
        maxLength: 64,
        fieldName: 'set',
      });
      if (!setParsed.ok) {
        res.status(400).json({ ok: false, error: setParsed.error });
        return;
      }
      if (setParsed.value && !isValidSetCodeParam(setParsed.value)) {
        res.status(400).json({ ok: false, error: 'Invalid set parameter' });
        return;
      }
      const limitParsed = parseBoundedIntParam(req.query.limit, {
        fieldName: 'limit',
        defaultValue: setParsed.value ? 300 : 120,
        min: 1,
        max: 2500,
      });
      if (!limitParsed.ok) {
        res.status(400).json({ ok: false, error: limitParsed.error });
        return;
      }
      const onlyMissing = req.query.onlyMissing === 'true' || req.query.onlyMissing === '1';
      const report = await runMissingArtworkDiagnostic({
        setCode: setParsed.value,
        limit: limitParsed.value ?? 120,
        onlyMissing,
      });
      res.json(report);
    } catch (err) {
      console.error('[admin-api] GET /api/wiki/artwork-diagnostics failed:', err);
      res.status(500).json({
        error: sanitizePublicErrorMessage(err, 'Artwork diagnostic failed'),
      });
    }
  });

  app.get('/api/wiki/image-url', async (req, res) => {
    try {
      const fileParsed = parseOptionalBoundedString(req.query.file, { maxLength: 300, fieldName: 'file' });
      if (!fileParsed.ok) {
        res.status(400).json({ ok: false, error: fileParsed.error });
        return;
      }
      const fallbackParsed = parseOptionalBoundedString(req.query.fallback, { maxLength: 100, fieldName: 'fallback' });
      if (!fallbackParsed.ok) {
        res.status(400).json({ ok: false, error: fallbackParsed.error });
        return;
      }
      const titleParsed = parseOptionalBoundedString(req.query.title, { maxLength: 300, fieldName: 'title' });
      if (!titleParsed.ok) {
        res.status(400).json({ ok: false, error: titleParsed.error });
        return;
      }
      const nameParsed = parseOptionalBoundedString(req.query.name, { maxLength: 200, fieldName: 'name' });
      if (!nameParsed.ok) {
        res.status(400).json({ ok: false, error: nameParsed.error });
        return;
      }
      const jpParsed = parseOptionalBoundedString(req.query.jp ?? req.query.jpName, { maxLength: 200, fieldName: 'jpName' });
      if (!jpParsed.ok) {
        res.status(400).json({ ok: false, error: jpParsed.error });
        return;
      }
      const setParsed = parseOptionalBoundedString(req.query.set ?? req.query.setCode, { maxLength: 64, fieldName: 'setCode' });
      if (!setParsed.ok) {
        res.status(400).json({ ok: false, error: setParsed.error });
        return;
      }
      const idParsed = parseOptionalBoundedString(req.query.id, { maxLength: 160, fieldName: 'id' });
      if (!idParsed.ok) {
        res.status(400).json({ ok: false, error: idParsed.error });
        return;
      }
      const isRevival =
        req.query.rv === '1' || req.query.rv === 'true' || req.query.isRevival === 'true';
      const rawStage = String(req.query.stage || 'all').trim();
      const stage =
        rawStage === 'exact' ||
        rawStage === 'normalized' ||
        rawStage === 'set_number' ||
        rawStage === 'japanese'
          ? rawStage
          : 'all';

      if (!fileParsed.value && !fallbackParsed.value && !titleParsed.value && !nameParsed.value && !jpParsed.value) {
        res.status(400).json({ ok: false, error: 'Missing image lookup parameters' });
        return;
      }

      const meta = await resolveWikiCardImageMetadata({
        id: idParsed.value,
        fileName: fileParsed.value,
        cardNumber: fallbackParsed.value,
        wikiTitle: titleParsed.value,
        name: nameParsed.value,
        jpName: jpParsed.value,
        setCode: setParsed.value,
        isRevival: isRevival || undefined,
        stage,
      });
      res.setHeader(
        'Cache-Control',
        meta.ok ? 'public, max-age=43200' : 'public, max-age=300'
      );
      res.json(meta);
    } catch (err) {
      res.status(500).json({ ok: false, error: sanitizePublicErrorMessage(err, 'Failed to resolve image metadata') });
    }
  });

  app.post('/api/wiki/image-urls', async (req, res) => {
    try {
      if (!isPlainObject(req.body) || (req.body.items !== undefined && !Array.isArray(req.body.items))) {
        res.status(400).json({ ok: false, error: 'Invalid image-urls payload' });
        return;
      }
      const items = Array.isArray(req.body.items) ? req.body.items.slice(0, 32) : [];
      if (items.length === 0) {
        res.json({ results: [] });
        return;
      }
      const results = await Promise.all(
        items.map(async (raw: unknown) => {
          if (!isPlainObject(raw)) {
            return { id: undefined, ok: false, wikiUrl: null, proxyUrl: null };
          }
          const id = typeof raw.id === 'string' ? raw.id.trim().slice(0, 160) : undefined;
          const fileName = typeof raw.file === 'string' ? raw.file.trim().slice(0, 300) : undefined;
          const cardNumber = typeof raw.fallback === 'string' ? raw.fallback.trim().slice(0, 100) : undefined;
          const wikiTitle = typeof raw.title === 'string' ? raw.title.trim().slice(0, 300) : undefined;
          const name = typeof raw.name === 'string' ? raw.name.trim().slice(0, 200) : undefined;
          const jpName = typeof raw.jp === 'string' ? raw.jp.trim().slice(0, 200) : undefined;
          const setCode = typeof raw.set === 'string' ? raw.set.trim().slice(0, 64) : undefined;
          const isRevival = Boolean(raw.rv);
          if (!fileName && !cardNumber && !wikiTitle && !name && !jpName) {
            return { id, ok: false, wikiUrl: null, proxyUrl: null };
          }
          const meta = await resolveWikiCardImageMetadata({
            id,
            fileName: fileName || undefined,
            cardNumber,
            wikiTitle,
            name,
            jpName,
            setCode,
            isRevival: isRevival || undefined,
            stage: 'all',
          });
          return { id, ...meta };
        })
      );
      res.json({ results });
    } catch (err) {
      res.status(500).json({ ok: false, error: sanitizePublicErrorMessage(err, 'Failed to resolve image batch') });
    }
  });

  app.get('/api/wiki/image', async (req, res) => {
    try {
      const fileParsed = parseOptionalBoundedString(req.query.file, { maxLength: 300, fieldName: 'file' });
      const fallbackParsed = parseOptionalBoundedString(req.query.fallback, { maxLength: 100, fieldName: 'fallback' });
      const titleParsed = parseOptionalBoundedString(req.query.title, { maxLength: 300, fieldName: 'title' });
      const nameParsed = parseOptionalBoundedString(req.query.name, { maxLength: 200, fieldName: 'name' });
      const jpParsed = parseOptionalBoundedString(req.query.jp ?? req.query.jpName, { maxLength: 200, fieldName: 'jpName' });
      const setParsed = parseOptionalBoundedString(req.query.set ?? req.query.setCode, { maxLength: 64, fieldName: 'setCode' });
      const idParsed = parseOptionalBoundedString(req.query.id, { maxLength: 160, fieldName: 'id' });
      if (
        !fileParsed.ok ||
        !fallbackParsed.ok ||
        !titleParsed.ok ||
        !nameParsed.ok ||
        !jpParsed.ok ||
        !setParsed.ok ||
        !idParsed.ok
      ) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(400).end();
        return;
      }
      const isRevival =
        req.query.rv === '1' || req.query.rv === 'true' || req.query.isRevival === 'true';

      if (!fileParsed.value && !fallbackParsed.value && !titleParsed.value && !nameParsed.value && !jpParsed.value) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(400).end();
        return;
      }

      const result = await fetchWikiImageBytes({
        id: idParsed.value,
        fileName: fileParsed.value,
        cardNumber: fallbackParsed.value,
        wikiTitle: titleParsed.value,
        name: nameParsed.value,
        jpName: jpParsed.value,
        setCode: setParsed.value,
        isRevival: isRevival || undefined,
      });
      if (!result) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(404).end();
        return;
      }

      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', result.contentType);
      res.setHeader('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
      res.send(result.buffer);
    } catch {
      res.setHeader('Cache-Control', 'no-store');
      res.status(502).end();
    }
  });

  // --- Public Imported Catalog Feed (additive non-destructive Wiki additions) ---
  app.get('/api/catalog/imported', (_req, res) => {
    try {
      const payload = getImportedCatalogPayload();
      res.setHeader('Cache-Control', 'no-cache');
      res.json(payload);
    } catch (err) {
      res.status(500).json({ error: sanitizePublicErrorMessage(err, 'Failed to load imported catalog') });
    }
  });

  // --- Public Per-Instance Server-Cached Published Firestore Catalog Feed (ETag + 304 + SWR) ---
  // Note: snapshot cache is strictly per Cloud Run instance (no global cross-instance store).
  app.get('/api/catalog/published', async (req, res) => {
    try {
      const sinceRevision =
        typeof req.query.sinceRevision === 'string' ? req.query.sinceRevision.trim().slice(0, 64) : '';
      const feed = await getPublishedCatalogFeed(options?.publishedCatalogOptions);
      const isUnverifiedEmptyFallback =
        feed.source === 'fallback' &&
        feed.sets.length === 0 &&
        feed.cards.length === 0 &&
        Boolean(feed.lastError);

      const cacheControl = isUnverifiedEmptyFallback
        ? 'no-store'
        : feed.stale || feed.quotaCooldownActive
          ? `public, max-age=60, stale-while-revalidate=${DEFAULT_PUBLISHED_CATALOG_HTTP_SWR_SEC}`
          : `public, max-age=${DEFAULT_PUBLISHED_CATALOG_HTTP_MAX_AGE_SEC}, stale-while-revalidate=${DEFAULT_PUBLISHED_CATALOG_HTTP_SWR_SEC}`;

      res.setHeader('Cache-Control', cacheControl);
      res.setHeader('X-BSDatabase-Catalog-Cache', feed.cacheStatus);
      res.setHeader('Vary', 'Accept-Encoding');

      if (isUnverifiedEmptyFallback) {
        // Never emit an ETag header and bypass Express res.json()/res.send() ETag + req.fresh
        // evaluation so neither Express nor upstream proxies can convert a no-store unverified
        // empty fallback into HTTP 304 Not Modified.
        const fallbackBody = JSON.stringify({
          sets: feed.sets,
          cards: feed.cards,
          revision: feed.revision,
          etag: feed.etag,
          cachedAtIso: feed.cachedAtIso,
          cacheStatus: feed.cacheStatus,
          stale: feed.stale,
          quotaCooldownActive: feed.quotaCooldownActive,
        });
        res.removeHeader('ETag');
        res.status(200);
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Length', String(Buffer.byteLength(fallbackBody, 'utf8')));
        res.end(fallbackBody);
        return;
      }

      res.setHeader('ETag', feed.etag);

      const rawIfNoneMatch = typeof req.headers['if-none-match'] === 'string'
        ? req.headers['if-none-match']
        : '';
      if (rawIfNoneMatch) {
        const candidates = rawIfNoneMatch
          .split(',')
          .map((token) => token.trim().replace(/^W\//, ''))
          .filter(Boolean);
        const currentStrong = feed.etag.replace(/^W\//, '');
        if (candidates.includes('*') || candidates.includes(currentStrong)) {
          res.status(304).end();
          return;
        }
      }

      if (sinceRevision && sinceRevision === feed.revision) {
        res.status(200).json({
          unchanged: true,
          revision: feed.revision,
          etag: feed.etag,
          cachedAtIso: feed.cachedAtIso,
          cacheStatus: feed.cacheStatus,
          stale: feed.stale,
          quotaCooldownActive: feed.quotaCooldownActive,
          setsCount: feed.sets.length,
          cardsCount: feed.cards.length,
        });
        return;
      }

      res.status(200).json({
        sets: feed.sets,
        cards: feed.cards,
        revision: feed.revision,
        etag: feed.etag,
        cachedAtIso: feed.cachedAtIso,
        cacheStatus: feed.cacheStatus,
        stale: feed.stale,
        quotaCooldownActive: feed.quotaCooldownActive,
      });
    } catch (err) {
      res.status(500).json({
        error: sanitizePublicErrorMessage(err, 'Failed to load published catalog'),
      });
    }
  });

  // Scheduled cron validation authenticates with X-Validation-Cron-Secret header
  app.use(artworkValidationRouter);

  // Enforce strict server-side Firebase Authentication & admin authorization on all other /api/admin/* routes
  app.use('/api/admin', adminGuard);

  // --- Admin Wiki Catalog Discovery, Comparison & Safe Import Routes ---
  app.get('/api/admin/catalog/status', (req, res) => {
    try {
      const limitParsed = parseBoundedIntParam(req.query.limit, {
        fieldName: 'limit',
        min: 1,
        max: 5000,
      });
      if (!limitParsed.ok) {
        res.status(400).json({ error: limitParsed.error });
        return;
      }
      const offsetParsed = parseBoundedIntParam(req.query.offset, {
        fieldName: 'offset',
        min: 0,
        max: 100_000,
      });
      if (!offsetParsed.ok) {
        res.status(400).json({ error: offsetParsed.error });
        return;
      }
      const snapshot = getCatalogDashboardSnapshot({
        setFilter: req.query.setFilter ? String(req.query.setFilter) : undefined,
        classification: req.query.classification ? String(req.query.classification) : undefined,
        setCode: req.query.setCode ? String(req.query.setCode) : undefined,
        onlyMissingArtwork:
          req.query.onlyMissingArtwork === 'true' || req.query.onlyMissingArtwork === '1',
        onlyIncomplete:
          req.query.onlyIncomplete === 'true' || req.query.onlyIncomplete === '1',
        limit: limitParsed.value,
        offset: offsetParsed.value,
      });
      res.json(snapshot);
    } catch (err) {
      console.error('[admin-api] GET /api/admin/catalog/status failed:', err);
      res.status(500).json({
        error: sanitizePublicErrorMessage(err, 'Failed to load catalog status'),
      });
    }
  });

  app.post('/api/admin/catalog/discover-sets', async (_req, res) => {
    try {
      const result = await discoverAllWikiSets();
      res.json(result);
    } catch (err) {
      console.error('[admin-api] POST /api/admin/catalog/discover-sets failed:', err);
      const rawMessage = err instanceof Error ? err.message : '';
      const status = /already running/i.test(rawMessage) ? 409 : 500;
      res.status(status).json({
        error: sanitizePublicErrorMessage(err, 'Set discovery failed'),
      });
    }
  });

  app.post('/api/admin/catalog/discover-cards', async (req, res) => {
    try {
      if (req.body !== undefined && !isPlainObject(req.body)) {
        res.status(400).json({ error: 'Invalid request body' });
        return;
      }
      const batchSizeParsed = parseBoundedIntParam(req.body?.batchSize, {
        fieldName: 'batchSize',
        defaultValue: 150,
        min: 1,
        max: 500,
      });
      if (!batchSizeParsed.ok) {
        res.status(400).json({ error: batchSizeParsed.error });
        return;
      }
      const resume = req.body?.resume !== false;
      const resetCheckpoint = Boolean(req.body?.resetCheckpoint);
      const result = await discoverAllWikiCardsGlobal({
        batchSize: batchSizeParsed.value ?? 150,
        resume,
        resetCheckpoint,
      });
      res.json(result);
    } catch (err) {
      console.error('[admin-api] POST /api/admin/catalog/discover-cards failed:', err);
      const rawMessage = err instanceof Error ? err.message : '';
      const status = /already running/i.test(rawMessage) ? 409 : 500;
      res.status(status).json({
        error: sanitizePublicErrorMessage(err, 'Global card discovery failed'),
      });
    }
  });

  app.post('/api/admin/catalog/scan', async (req, res) => {
    try {
      if (req.body !== undefined && !isPlainObject(req.body)) {
        res.status(400).json({ error: 'Invalid request body' });
        return;
      }
      const singleSetCode =
        typeof req.body?.setCode === 'string' && req.body.setCode.trim()
          ? req.body.setCode.trim()
          : '';
      if (singleSetCode) {
        if (!isValidSetCodeParam(singleSetCode)) {
          res.status(400).json({ error: 'Invalid setCode parameter' });
          return;
        }
        const result = await scanWikiSetByCode(singleSetCode);
        res.json({
          mode: 'single_set',
          ...result,
          overview: getCatalogDashboardSnapshot().overview,
        });
        return;
      }

      const rawMode = String(req.body?.mode || 'all');
      const mode: 'all' | 'resume' | 'retry_failed' =
        rawMode === 'resume' || rawMode === 'retry_failed' ? rawMode : 'all';
      const rawScope = String(req.body?.scope || 'all');
      const scope: 'all' | 'promo_special' =
        rawScope === 'promo_special' ? 'promo_special' : 'all';
      const maxSetsParsed = parseBoundedIntParam(req.body?.maxSetsPerRun, {
        fieldName: 'maxSetsPerRun',
        defaultValue: 15,
        min: 1,
        max: 200,
      });
      if (!maxSetsParsed.ok) {
        res.status(400).json({ error: maxSetsParsed.error });
        return;
      }
      const setCodesParsed = parseOptionalStringArray(req.body?.setCodes, {
        fieldName: 'setCodes',
        maxItems: 200,
        maxItemLength: 64,
      });
      if (!setCodesParsed.ok) {
        res.status(400).json({ error: setCodesParsed.error });
        return;
      }

      const result = await runCatalogScanBatch({
        mode,
        scope,
        maxSetsPerRun: maxSetsParsed.value ?? 15,
        setCodes: setCodesParsed.value,
      });
      res.json({ mode, scope, ...result });
    } catch (err) {
      console.error('[admin-api] POST /api/admin/catalog/scan failed:', err);
      const rawMessage = err instanceof Error ? err.message : '';
      const status = /already running/i.test(rawMessage) ? 409 : 500;
      res.status(status).json({
        error: sanitizePublicErrorMessage(err, 'Catalog scan failed'),
      });
    }
  });

  app.post('/api/admin/catalog/compare', (_req, res) => {
    try {
      const result = compareCatalogWithWiki();
      res.json({ overview: result.overview, totalCompared: result.entries.length });
    } catch (err) {
      console.error('[admin-api] POST /api/admin/catalog/compare failed:', err);
      res.status(500).json({
        error: sanitizePublicErrorMessage(err, 'Catalog comparison failed'),
      });
    }
  });

  app.post('/api/admin/catalog/review', (req, res) => {
    try {
      if (!isPlainObject(req.body)) {
        res.status(400).json({ error: 'Invalid request body' });
        return;
      }
      const keyParsed = parseOptionalBoundedString(req.body.discoveryKey, {
        maxLength: 512,
        fieldName: 'discoveryKey',
      });
      if (!keyParsed.ok) {
        res.status(400).json({ error: keyParsed.error });
        return;
      }
      const approved = Boolean(req.body.approved);
      if (!keyParsed.value) {
        res.status(400).json({ error: 'Missing discoveryKey' });
        return;
      }
      const updated = setDiscoveredCardApproval(keyParsed.value, approved);
      if (!updated) {
        res.status(404).json({ error: 'Discovered card entry not found' });
        return;
      }
      res.json({ entry: updated, overview: getCatalogDashboardSnapshot().overview });
    } catch (err) {
      console.error('[admin-api] POST /api/admin/catalog/review failed:', err);
      res.status(500).json({
        error: sanitizePublicErrorMessage(err, 'Failed to update review approval'),
      });
    }
  });

  app.post('/api/admin/catalog/validate-import', (req, res) => {
    try {
      if (req.body !== undefined && !isPlainObject(req.body)) {
        res.status(400).json({ error: 'Invalid request body' });
        return;
      }
      const discoveryKeysParsed = parseOptionalStringArray(req.body?.discoveryKeys, {
        fieldName: 'discoveryKeys',
        maxItems: 2000,
        maxItemLength: 512,
      });
      if (!discoveryKeysParsed.ok) {
        res.status(400).json({ error: discoveryKeysParsed.error });
        return;
      }
      const setCodesParsed = parseOptionalStringArray(req.body?.setCodes, {
        fieldName: 'setCodes',
        maxItems: 500,
        maxItemLength: 64,
      });
      if (!setCodesParsed.ok) {
        res.status(400).json({ error: setCodesParsed.error });
        return;
      }
      const report = validateCatalogImport({
        discoveryKeys: discoveryKeysParsed.value,
        setCodes: setCodesParsed.value,
        includeMissing: req.body?.includeMissing !== false,
        includeApprovedUpdates: req.body?.includeApprovedUpdates !== false,
      });
      res.json(report);
    } catch (err) {
      console.error('[admin-api] POST /api/admin/catalog/validate-import failed:', err);
      res.status(500).json({
        error: sanitizePublicErrorMessage(err, 'Import validation failed'),
      });
    }
  });

  app.post('/api/admin/catalog/import', async (req, res) => {
    try {
      if (req.body !== undefined && !isPlainObject(req.body)) {
        res.status(400).json({ error: 'Invalid request body' });
        return;
      }
      const adminUser = (req as AuthenticatedAdminRequest).adminUser;
      if (!adminUser?.uid || adminUser.emailVerified !== true) {
        res.status(403).json({ error: 'Forbidden: verified Admin privileges required' });
        return;
      }
      const discoveryKeysParsed = parseOptionalStringArray(req.body?.discoveryKeys, {
        fieldName: 'discoveryKeys',
        maxItems: 2000,
        maxItemLength: 512,
      });
      if (!discoveryKeysParsed.ok) {
        res.status(400).json({ error: discoveryKeysParsed.error });
        return;
      }
      const setCodesParsed = parseOptionalStringArray(req.body?.setCodes, {
        fieldName: 'setCodes',
        maxItems: 500,
        maxItemLength: 64,
      });
      if (!setCodesParsed.ok) {
        res.status(400).json({ error: setCodesParsed.error });
        return;
      }
      const batchSizeParsed = parseBoundedIntParam(req.body?.batchSize, {
        fieldName: 'batchSize',
        min: 1,
        max: 1000,
      });
      if (!batchSizeParsed.ok) {
        res.status(400).json({ error: batchSizeParsed.error });
        return;
      }
      const cursorParsed = parseOptionalBoundedString(req.body?.cursor, {
        maxLength: 512,
        fieldName: 'cursor',
      });
      if (!cursorParsed.ok) {
        res.status(400).json({ error: cursorParsed.error });
        return;
      }
      const backupIdParsed = parseOptionalBoundedString(req.body?.backupId, {
        maxLength: 128,
        fieldName: 'backupId',
      });
      if (!backupIdParsed.ok) {
        res.status(400).json({ error: backupIdParsed.error });
        return;
      }
      const backupShaParsed = parseOptionalBoundedString(req.body?.backupSha256, {
        maxLength: 128,
        fieldName: 'backupSha256',
      });
      if (!backupShaParsed.ok) {
        res.status(400).json({ error: backupShaParsed.error });
        return;
      }
      const roundIndexParsed = parseBoundedIntParam(req.body?.roundIndex, {
        fieldName: 'roundIndex',
        min: 0,
        max: 10000,
      });
      if (!roundIndexParsed.ok) {
        res.status(400).json({ error: roundIndexParsed.error });
        return;
      }
      const previousBatchIdParsed = parseOptionalBoundedString(req.body?.previousBatchId, {
        maxLength: 128,
        fieldName: 'previousBatchId',
      });
      if (!previousBatchIdParsed.ok) {
        res.status(400).json({ error: previousBatchIdParsed.error });
        return;
      }

      if (!backupIdParsed.value || !backupShaParsed.value) {
        res.status(400).json({
          error:
            'Import refused: verified pre-import backupId and backupSha256 provenance are required.',
        });
        return;
      }

      const verifiedBackup = await validateRuntimeBackupProvenanceForImport({
        backupId: backupIdParsed.value,
        backupSha256: backupShaParsed.value,
        stateFilePath: options?.catalogStateFilePath,
      });

      const deps = options?.catalogStateFilePath
        ? { stateFilePath: options.catalogStateFilePath }
        : undefined;
      const result = executeCatalogImport(
        {
          discoveryKeys: discoveryKeysParsed.value,
          setCodes: setCodesParsed.value,
          includeMissing: req.body?.includeMissing !== false,
          includeApprovedUpdates: req.body?.includeApprovedUpdates !== false,
          batchSize: batchSizeParsed.value,
          cursor: cursorParsed.value,
          initiatedByUid: adminUser.uid,
          initiatedByEmail: adminUser.email,
          backupId: backupIdParsed.value,
          backupSha256: backupShaParsed.value,
          requireVerifiedBackup: true,
          verifiedBackupBundle: verifiedBackup.bundle,
          projectId: verifiedBackup.projectId,
          databaseId: verifiedBackup.databaseId,
          roundIndex: roundIndexParsed.value,
          previousBatchId: previousBatchIdParsed.value,
        },
        deps
      );
      res.json({
        ...result,
        overview: getCatalogDashboardSnapshot(undefined, deps).overview,
      });
    } catch (err) {
      console.error('[admin-api] POST /api/admin/catalog/import failed:', err);
      if (err instanceof RuntimeBackupProvenanceError) {
        res.status(err.statusCode).json({
          error: sanitizePublicErrorMessage(err, 'Backup provenance validation failed'),
        });
        return;
      }
      const rawMessage = err instanceof Error ? err.message : '';
      const status =
        /already running/i.test(rawMessage) ||
        /stale|outside signed targeted backup scope|does not match verified backup/i.test(rawMessage)
          ? 409
          : /Import refused:/i.test(rawMessage)
          ? 400
          : 500;
      res.status(status).json({
        error: sanitizePublicErrorMessage(err, 'Catalog import failed'),
      });
    }
  });

  app.post('/api/admin/catalog/backup', async (req, res) => {
    try {
      if (req.body !== undefined && !isPlainObject(req.body)) {
        res.status(400).json({ ok: false, error: 'Invalid request body' });
        return;
      }
      const adminUser = (req as AuthenticatedAdminRequest).adminUser;
      if (!adminUser?.uid || !adminUser.emailVerified) {
        res.status(403).json({ ok: false, error: 'Forbidden: verified Admin privileges required' });
        return;
      }
      const saveToDisk = req.body?.saveToDisk !== false;
      const { bundle, verification } = await createRuntimeCatalogBackup({
        stateFilePath: options?.catalogStateFilePath,
        initiatedByUid: adminUser.uid,
        initiatedByEmail: adminUser.email,
        saveToDisk,
      });
      res.json({
        ok: true,
        backupId: bundle.backupId,
        verification,
        backup: bundle,
      });
    } catch (err) {
      console.error('[admin-api] POST /api/admin/catalog/backup failed:', err);
      res.status(500).json({
        ok: false,
        error: sanitizePublicErrorMessage(err, 'Failed to create catalog backup'),
      });
    }
  });

  app.post('/api/admin/catalog/rollback', async (req, res) => {
    try {
      if (!isPlainObject(req.body)) {
        res.status(400).json({ ok: false, error: 'Invalid request body' });
        return;
      }
      const adminUser = (req as AuthenticatedAdminRequest).adminUser;
      if (!adminUser?.uid || !adminUser.emailVerified) {
        res.status(403).json({ ok: false, error: 'Forbidden: verified Admin privileges required' });
        return;
      }

      const batchIdParsed = parseOptionalBoundedString(req.body.batchId, {
        maxLength: 128,
        fieldName: 'batchId',
      });
      if (!batchIdParsed.ok || !batchIdParsed.value) {
        res.status(400).json({
          ok: false,
          error: batchIdParsed.ok ? 'Missing batchId' : batchIdParsed.error,
        });
        return;
      }

      const confirmationParsed = parseOptionalBoundedString(req.body.confirmation, {
        maxLength: 128,
        fieldName: 'confirmation',
      });
      if (!confirmationParsed.ok || !confirmationParsed.value) {
        res.status(400).json({
          ok: false,
          error: confirmationParsed.ok ? 'Missing confirmation' : confirmationParsed.error,
        });
        return;
      }

      const confirmationBatchParsed = parseOptionalBoundedString(req.body.confirmationBatchId, {
        maxLength: 128,
        fieldName: 'confirmationBatchId',
      });
      if (!confirmationBatchParsed.ok || !confirmationBatchParsed.value) {
        res.status(400).json({
          ok: false,
          error: confirmationBatchParsed.ok
            ? 'Missing confirmationBatchId'
            : confirmationBatchParsed.error,
        });
        return;
      }

      const backupIdParsed = parseOptionalBoundedString(req.body.backupId, {
        maxLength: 128,
        fieldName: 'backupId',
      });
      if (!backupIdParsed.ok) {
        res.status(400).json({ ok: false, error: backupIdParsed.error });
        return;
      }

      const cardIdsParsed = parseOptionalStringArray(req.body.cardIds, {
        fieldName: 'cardIds',
        maxItems: 5000,
        maxItemLength: 128,
      });
      if (!cardIdsParsed.ok) {
        res.status(400).json({ ok: false, error: cardIdsParsed.error });
        return;
      }

      const setCodesParsed = parseOptionalStringArray(req.body.setCodes, {
        fieldName: 'setCodes',
        maxItems: 500,
        maxItemLength: 128,
      });
      if (!setCodesParsed.ok) {
        res.status(400).json({ ok: false, error: setCodesParsed.error });
        return;
      }

      let backupObj: CatalogBackupBundle | undefined;
      if (req.body.backup !== undefined && req.body.backup !== null) {
        if (!isPlainObject(req.body.backup)) {
          res.status(400).json({ ok: false, error: 'Invalid backup payload' });
          return;
        }
        backupObj = req.body.backup as unknown as CatalogBackupBundle;
      }

      const audit = await executeRuntimeCatalogRollback({
        caller: {
          uid: adminUser.uid,
          email: adminUser.email,
          emailVerified: adminUser.emailVerified,
        },
        batchId: batchIdParsed.value,
        requestedCardIds: cardIdsParsed.value || [],
        requestedSetCodes: setCodesParsed.value || [],
        confirmation: confirmationParsed.value,
        confirmationBatchId: confirmationBatchParsed.value,
        backup: backupObj,
        backupId: backupIdParsed.value,
        stateFilePath: options?.catalogStateFilePath,
      });

      res.json({ ok: true, audit });
    } catch (err) {
      console.error('[admin-api] POST /api/admin/catalog/rollback failed:', err);
      if (err instanceof SelectiveRollbackError) {
        res.status(err.statusCode).json({
          ok: false,
          error: sanitizePublicErrorMessage(err, 'Selective rollback rejected'),
          audit: err.auditRecord,
        });
        return;
      }
      res.status(500).json({
        ok: false,
        error: sanitizePublicErrorMessage(err, 'Selective rollback failed'),
      });
    }
  });

  app.post('/api/admin/catalog/cloud-sync-report', (req, res) => {
    try {
      if (!isPlainObject(req.body)) {
        res.status(400).json({ error: 'Invalid request body' });
        return;
      }
      const failedWritesParsed = parseBoundedIntParam(req.body.failedWritesCount, {
        fieldName: 'failedWritesCount',
        defaultValue: 0,
        min: 0,
        max: 1_000_000,
      });
      if (!failedWritesParsed.ok) {
        res.status(400).json({ error: failedWritesParsed.error });
        return;
      }
      const overview = recordCloudSyncFailureStats(failedWritesParsed.value ?? 0);
      res.json({ overview });
    } catch (err) {
      console.error('[admin-api] POST /api/admin/catalog/cloud-sync-report failed:', err);
      res.status(500).json({
        error: sanitizePublicErrorMessage(err, 'Failed to update cloud sync report'),
      });
    }
  });

  app.post('/api/admin/catalog/reprocess', async (req, res) => {
    try {
      if (req.body !== undefined && !isPlainObject(req.body)) {
        res.status(400).json({ error: 'Invalid request body' });
        return;
      }
      const adminUser = (req as AuthenticatedAdminRequest).adminUser;
      if (!adminUser?.uid || adminUser.emailVerified !== true) {
        res.status(403).json({ error: 'Forbidden: verified Admin privileges required' });
        return;
      }
      let mode: 'single' | 'needs_review' | 'all' | 'recoverable' | undefined;
      if (req.body?.mode !== undefined && req.body?.mode !== null && req.body?.mode !== '') {
        if (typeof req.body.mode !== 'string') {
          res.status(400).json({ error: 'Invalid mode parameter' });
          return;
        }
        const trimmedMode = req.body.mode.trim();
        if (
          trimmedMode !== 'single' &&
          trimmedMode !== 'needs_review' &&
          trimmedMode !== 'all' &&
          trimmedMode !== 'recoverable'
        ) {
          res.status(400).json({
            error: `Invalid reprocess mode "${trimmedMode}".`,
          });
          return;
        }
        mode = trimmedMode;
      }

      const setCodesParsed = parseOptionalStringArray(req.body?.setCodes, {
        fieldName: 'setCodes',
        maxItems: 500,
        maxItemLength: 64,
      });
      if (!setCodesParsed.ok) {
        res.status(400).json({ error: setCodesParsed.error });
        return;
      }
      const discoveryKeysParsed = parseOptionalStringArray(req.body?.discoveryKeys, {
        fieldName: 'discoveryKeys',
        maxItems: 2000,
        maxItemLength: 512,
      });
      if (!discoveryKeysParsed.ok) {
        res.status(400).json({ error: discoveryKeysParsed.error });
        return;
      }
      const discoveryKeyParsed = parseOptionalBoundedString(req.body?.discoveryKey, {
        maxLength: 512,
        fieldName: 'discoveryKey',
      });
      if (!discoveryKeyParsed.ok) {
        res.status(400).json({ error: discoveryKeyParsed.error });
        return;
      }
      const batchSizeParsed = parseBoundedIntParam(req.body?.batchSize, {
        fieldName: 'batchSize',
        min: 1,
        max: 250,
      });
      if (!batchSizeParsed.ok) {
        res.status(400).json({ error: batchSizeParsed.error });
        return;
      }
      const cursorParsed = parseOptionalBoundedString(req.body?.cursor, {
        maxLength: 512,
        fieldName: 'cursor',
      });
      if (!cursorParsed.ok) {
        res.status(400).json({ error: cursorParsed.error });
        return;
      }

      const autoImport = req.body?.autoImport === true;
      let verifiedBackup:
        | Awaited<ReturnType<typeof validateRuntimeBackupProvenanceForImport>>
        | null = null;
      let backupIdValue: string | undefined;
      let backupShaValue: string | undefined;
      let roundIndexValue: number | undefined;
      let previousBatchIdValue: string | undefined;

      if (autoImport) {
        const backupIdParsed = parseOptionalBoundedString(req.body?.backupId, {
          maxLength: 128,
          fieldName: 'backupId',
        });
        if (!backupIdParsed.ok) {
          res.status(400).json({ error: backupIdParsed.error });
          return;
        }
        const backupShaParsed = parseOptionalBoundedString(req.body?.backupSha256, {
          maxLength: 128,
          fieldName: 'backupSha256',
        });
        if (!backupShaParsed.ok) {
          res.status(400).json({ error: backupShaParsed.error });
          return;
        }
        const roundIndexParsed = parseBoundedIntParam(req.body?.roundIndex, {
          fieldName: 'roundIndex',
          min: 0,
          max: 10000,
        });
        if (!roundIndexParsed.ok) {
          res.status(400).json({ error: roundIndexParsed.error });
          return;
        }
        const previousBatchIdParsed = parseOptionalBoundedString(req.body?.previousBatchId, {
          maxLength: 128,
          fieldName: 'previousBatchId',
        });
        if (!previousBatchIdParsed.ok) {
          res.status(400).json({ error: previousBatchIdParsed.error });
          return;
        }
        if (!backupIdParsed.value || !backupShaParsed.value) {
          res.status(400).json({
            error:
              'Import refused: verified pre-import backupId and backupSha256 provenance are required when autoImport is enabled.',
          });
          return;
        }
        verifiedBackup = await validateRuntimeBackupProvenanceForImport({
          backupId: backupIdParsed.value,
          backupSha256: backupShaParsed.value,
          stateFilePath: options?.catalogStateFilePath,
        });
        backupIdValue = backupIdParsed.value;
        backupShaValue = backupShaParsed.value;
        roundIndexValue = roundIndexParsed.value;
        previousBatchIdValue = previousBatchIdParsed.value;
      }

      const deps = options?.catalogStateFilePath
        ? { stateFilePath: options.catalogStateFilePath }
        : undefined;

      const result = await reprocessAndRetryCatalogEntries(
        {
          mode,
          discoveryKeys: discoveryKeysParsed.value,
          discoveryKey: discoveryKeyParsed.value,
          setCodes: setCodesParsed.value,
          autoImport,
          rehydrateSynthetic: req.body?.rehydrateSynthetic !== false,
          batchSize: batchSizeParsed.value,
          cursor: cursorParsed.value,
          ...(verifiedBackup
            ? {
                initiatedByUid: adminUser.uid,
                initiatedByEmail: adminUser.email,
                backupId: backupIdValue,
                backupSha256: backupShaValue,
                requireVerifiedBackup: true,
                verifiedBackupBundle: verifiedBackup.bundle,
                projectId: verifiedBackup.projectId,
                databaseId: verifiedBackup.databaseId,
                roundIndex: roundIndexValue,
                previousBatchId: previousBatchIdValue,
              }
            : {}),
        },
        deps
      );
      res.json(result);
    } catch (err) {
      console.error('[admin-api] POST /api/admin/catalog/reprocess failed:', err);
      if (err instanceof RuntimeBackupProvenanceError) {
        res.status(err.statusCode).json({
          error: sanitizePublicErrorMessage(err, 'Backup provenance validation failed'),
        });
        return;
      }
      const rawMessage = err instanceof Error ? err.message : '';
      const status =
        /already running/i.test(rawMessage) ||
        /stale|outside signed targeted backup scope|does not match verified backup/i.test(rawMessage)
          ? 409
          : /Import refused:/i.test(rawMessage)
          ? 400
          : 500;
      res.status(status).json({
        error: sanitizePublicErrorMessage(err, 'Catalog reprocessing failed'),
      });
    }
  });

  app.get('/api/admin/catalog/audit', async (req, res) => {
    try {
      const setCodesStr = parseOptionalBoundedString(req.query.setCodes, {
        maxLength: 1000,
        fieldName: 'setCodes',
      });
      if (!setCodesStr.ok) {
        res.status(400).json({ error: setCodesStr.error });
        return;
      }
      const setCodes = setCodesStr.value
        ? setCodesStr.value
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(0, 200)
        : undefined;
      const verifyArtworkOnline =
        req.query.verifyArtworkOnline === 'true' || req.query.verifyArtworkOnline === '1';
      const maxOnlineParsed = parseBoundedIntParam(req.query.maxOnlineVerifyCount, {
        fieldName: 'maxOnlineVerifyCount',
        defaultValue: 600,
        min: 50,
        max: 2500,
      });
      if (!maxOnlineParsed.ok) {
        res.status(400).json({ error: maxOnlineParsed.error });
        return;
      }
      const deps = options?.catalogStateFilePath
        ? { stateFilePath: options.catalogStateFilePath }
        : undefined;
      const report = await auditCatalogRecords(
        {
          setCodes,
          verifyArtworkOnline,
          maxOnlineVerifyCount: maxOnlineParsed.value ?? 600,
        },
        deps
      );
      res.json(report);
    } catch (err) {
      console.error('[admin-api] GET /api/admin/catalog/audit failed:', err);
      res.status(500).json({
        error: sanitizePublicErrorMessage(err, 'Catalog audit failed'),
      });
    }
  });

  app.get('/api/admin/catalog/repair/status', (_req, res) => {
    try {
      const deps = options?.catalogStateFilePath
        ? { stateFilePath: options.catalogStateFilePath }
        : undefined;
      const status = getCatalogRepairStatus(deps);
      res.json(status);
    } catch (err) {
      console.error('[admin-api] GET /api/admin/catalog/repair/status failed:', err);
      res.status(500).json({
        error: sanitizePublicErrorMessage(err, 'Failed to load repair status'),
      });
    }
  });

  app.post('/api/admin/catalog/repair', async (req, res) => {
    try {
      if (req.body !== undefined && !isPlainObject(req.body)) {
        res.status(400).json({ error: 'Invalid request body' });
        return;
      }
      const adminUser = (req as AuthenticatedAdminRequest).adminUser;
      if (!adminUser?.uid || adminUser.emailVerified !== true) {
        res.status(403).json({ error: 'Forbidden: verified Admin privileges required' });
        return;
      }

      if (
        req.body?.stateFilePath !== undefined ||
        req.body?.repairStatePath !== undefined ||
        req.body?.publicCardsJsonPath !== undefined ||
        req.body?.backupDir !== undefined
      ) {
        res.status(400).json({
          error: 'Filesystem path overrides are not permitted on the repair endpoint.',
        });
        return;
      }

      const allowedModes: RepairMode[] = [
        'all_incomplete',
        'artwork_only',
        'effects_only',
        'retry_matching',
        'reprocess_rejected',
        'resume',
      ];
      let mode: RepairMode = 'all_incomplete';
      if (req.body?.mode !== undefined && req.body?.mode !== null && req.body?.mode !== '') {
        if (typeof req.body.mode !== 'string') {
          res.status(400).json({ error: 'Invalid repair mode parameter' });
          return;
        }
        const trimmedMode = req.body.mode.trim();
        if (!allowedModes.includes(trimmedMode as RepairMode)) {
          res.status(400).json({
            error: `Invalid repair mode "${trimmedMode}". Allowed modes: ${allowedModes.join(', ')}`,
          });
          return;
        }
        mode = trimmedMode as RepairMode;
      }

      const setCodesParsed = parseOptionalStringArray(req.body?.setCodes, {
        fieldName: 'setCodes',
        maxItems: 500,
        maxItemLength: 64,
      });
      if (!setCodesParsed.ok) {
        res.status(400).json({ error: setCodesParsed.error });
        return;
      }
      const batchSizeParsed = parseBoundedIntParam(req.body?.batchSize, {
        fieldName: 'batchSize',
        defaultValue: 120,
        min: 1,
        max: 400,
      });
      if (!batchSizeParsed.ok) {
        res.status(400).json({ error: batchSizeParsed.error });
        return;
      }

      const updatePublicCardsJson = req.body?.updatePublicCardsJson === true;
      const authorizeStaticCatalogWrite = req.body?.authorizeStaticCatalogWrite === true;
      if (updatePublicCardsJson && !authorizeStaticCatalogWrite) {
        res.status(403).json({
          error:
            'Repair refused: modifying static public/cards.json is disabled without explicit authorizeStaticCatalogWrite authorization.',
        });
        return;
      }

      const backupIdParsed = parseOptionalBoundedString(req.body?.backupId, {
        maxLength: 128,
        fieldName: 'backupId',
      });
      if (!backupIdParsed.ok) {
        res.status(400).json({ error: backupIdParsed.error });
        return;
      }
      const backupShaParsed = parseOptionalBoundedString(req.body?.backupSha256, {
        maxLength: 128,
        fieldName: 'backupSha256',
      });
      if (!backupShaParsed.ok) {
        res.status(400).json({ error: backupShaParsed.error });
        return;
      }
      if (!backupIdParsed.value || !backupShaParsed.value) {
        res.status(400).json({
          error:
            'Repair refused: verified pre-repair backupId and backupSha256 provenance are required.',
        });
        return;
      }

      const verifiedBackup = await validateRuntimeBackupProvenanceForImport({
        backupId: backupIdParsed.value,
        backupSha256: backupShaParsed.value,
        stateFilePath: options?.catalogStateFilePath,
      });

      const deps = options?.catalogStateFilePath
        ? { stateFilePath: options.catalogStateFilePath }
        : undefined;

      const result = await runCatalogRepairBatch(
        {
          mode,
          setCodes: setCodesParsed.value,
          batchSize: batchSizeParsed.value ?? 120,
          updatePublicCardsJson,
          authorizeStaticCatalogWrite,
          autoImportRecovered: Boolean(req.body?.autoImportRecovered),
          initiatedByUid: adminUser.uid,
          initiatedByEmail: adminUser.email,
          backupId: backupIdParsed.value,
          backupSha256: backupShaParsed.value,
          requireVerifiedBackup: true,
          verifiedBackupBundle: verifiedBackup.bundle,
          projectId: verifiedBackup.projectId,
          databaseId: verifiedBackup.databaseId,
        },
        deps
      );
      res.json(result);
    } catch (err) {
      console.error('[admin-api] POST /api/admin/catalog/repair failed:', err);
      if (err instanceof RuntimeBackupProvenanceError) {
        res.status(err.statusCode).json({
          error: sanitizePublicErrorMessage(err, 'Backup provenance validation failed'),
        });
        return;
      }
      const rawMessage = err instanceof Error ? err.message : '';
      const status =
        /already running/i.test(rawMessage) ||
        /stale|outside signed targeted backup scope|does not match verified backup/i.test(rawMessage)
          ? 409
          : /Static catalog repair refused:|Import refused:|Invalid /i.test(rawMessage)
          ? 400
          : 500;
      res.status(status).json({
        error: sanitizePublicErrorMessage(err, 'Catalog repair failed'),
      });
    }
  });

  // --- Admin Manual Artwork URL Background Validation Routes ---
  app.get('/api/admin/validation/status', (req, res) => {
    try {
      const statusParsed = parseOptionalBoundedString(req.query.status, {
        maxLength: 64,
        fieldName: 'status',
      });
      const qParsed = parseOptionalBoundedString(req.query.q, {
        maxLength: 160,
        fieldName: 'q',
      });
      if (!statusParsed.ok) {
        res.status(400).json({ error: statusParsed.error });
        return;
      }
      if (!qParsed.ok) {
        res.status(400).json({ error: qParsed.error });
        return;
      }
      const snapshot = getValidationDashboardSnapshot({
        status: statusParsed.value,
        q: qParsed.value,
      });
      res.json(snapshot);
    } catch (err) {
      console.error('[admin-api] GET /api/admin/validation/status failed:', err);
      res.status(500).json({
        error: sanitizePublicErrorMessage(err, 'Failed to load validation status'),
      });
    }
  });

  app.post('/api/admin/validation/run', async (req, res) => {
    try {
      if (req.body !== undefined && !isPlainObject(req.body)) {
        res.status(400).json({ error: 'Invalid request body' });
        return;
      }
      const retryFailedOnly = Boolean(req.body?.retryFailedOnly);
      const resumeInterrupted = Boolean(req.body?.resumeInterrupted);
      const mappingKeysParsed = parseOptionalStringArray(req.body?.mappingKeys, {
        fieldName: 'mappingKeys',
        maxItems: 2000,
        maxItemLength: 512,
      });
      if (!mappingKeysParsed.ok) {
        res.status(400).json({ error: mappingKeysParsed.error });
        return;
      }
      const result = await runManualValidationJob({
        mappingKeys: mappingKeysParsed.value,
        retryFailedOnly,
        resumeInterrupted,
        triggerSource: retryFailedOnly ? 'retry_failed' : resumeInterrupted ? 'resume' : 'manual',
      });
      res.json({
        ...result,
        scheduler: getValidationDashboardSnapshot().scheduler,
      });
    } catch (err) {
      console.error('[admin-api] POST /api/admin/validation/run failed:', err);
      res.status(500).json({
        error: sanitizePublicErrorMessage(err, 'Manual URL validation failed'),
      });
    }
  });

  app.post('/api/admin/validation/check-one', async (req, res) => {
    try {
      if (!isPlainObject(req.body)) {
        res.status(400).json({ error: 'Invalid request body' });
        return;
      }
      const keyParsed = parseOptionalBoundedString(req.body.mappingKey, {
        maxLength: 512,
        fieldName: 'mappingKey',
      });
      if (!keyParsed.ok) {
        res.status(400).json({ error: keyParsed.error });
        return;
      }
      if (!keyParsed.value) {
        res.status(400).json({ error: 'Missing mappingKey' });
        return;
      }
      const record = await validateSingleMappingByKey(keyParsed.value);
      if (!record) {
        res.status(404).json({ error: 'Manual mapping entry not found' });
        return;
      }
      const snapshot = getValidationDashboardSnapshot();
      res.json({ record, summary: snapshot.summary });
    } catch (err) {
      console.error('[admin-api] POST /api/admin/validation/check-one failed:', err);
      res.status(500).json({
        error: sanitizePublicErrorMessage(err, 'Single URL check failed'),
      });
    }
  });

  app.post('/api/admin/validation/rehydrate', (req, res) => {
    try {
      if (!isPlainObject(req.body) || !Array.isArray(req.body.records)) {
        res.status(400).json({ ok: false, error: 'Invalid rehydrate payload: expected { records: [...] }' });
        return;
      }
      if (req.body.records.length > 10_000) {
        res.status(400).json({ ok: false, error: 'Too many validation records in single rehydrate request' });
        return;
      }
      for (const item of req.body.records) {
        if (!isPlainObject(item)) {
          res.status(400).json({ ok: false, error: 'Invalid validation record item in records array' });
          return;
        }
      }
      const records = req.body.records as unknown as ArtworkValidationRecord[];
      const result = mergeFirestoreValidationRecords(records);
      res.json({ ok: true, ...result });
    } catch (err) {
      console.error('[admin-api] POST /api/admin/validation/rehydrate failed:', err);
      res.status(500).json({
        ok: false,
        error: sanitizePublicErrorMessage(err, 'Failed to rehydrate validation state'),
      });
    }
  });

  // Invalidates the handling Cloud Run instance's published catalog cache (strictly per-instance).
  app.post('/api/admin/catalog/published-cache/invalidate', async (req, res) => {
    try {
      if (isFirestoreCatalogSyncFrozen({ freezeOverride: options?.publishedCatalogOptions?.freezeOverride })) {
        res.status(503).json({
          ok: false,
          paused: true,
          error: FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE,
        });
        return;
      }
      if (req.body !== undefined && !isPlainObject(req.body)) {
        res.status(400).json({ ok: false, error: 'Invalid request body' });
        return;
      }
      const body = (req.body || {}) as Record<string, unknown>;

      let upsertSets: Array<Record<string, unknown>> | undefined;
      if (body.upsertSets !== undefined) {
        if (!Array.isArray(body.upsertSets)) {
          res.status(400).json({ ok: false, error: 'Invalid upsertSets array' });
          return;
        }
        const slice = body.upsertSets.slice(0, 1000);
        for (const item of slice) {
          if (
            !isPlainObject(item) ||
            typeof item.setCode !== 'string' ||
            !isValidCatalogDocId(item.setCode.trim()) ||
            typeof item.name !== 'string' ||
            !item.name.trim()
          ) {
            res.status(400).json({ ok: false, error: 'Invalid set entry in upsertSets patch' });
            return;
          }
        }
        upsertSets = slice as Array<Record<string, unknown>>;
      }

      let upsertCards: Array<Record<string, unknown>> | undefined;
      if (body.upsertCards !== undefined) {
        if (!Array.isArray(body.upsertCards)) {
          res.status(400).json({ ok: false, error: 'Invalid upsertCards array' });
          return;
        }
        const slice = body.upsertCards.slice(0, 5000);
        for (const item of slice) {
          if (
            !isPlainObject(item) ||
            typeof item.id !== 'string' ||
            !isValidCatalogDocId(item.id.trim()) ||
            typeof item.name !== 'string' ||
            !item.name.trim()
          ) {
            res.status(400).json({ ok: false, error: 'Invalid card entry in upsertCards patch' });
            return;
          }
        }
        upsertCards = slice as Array<Record<string, unknown>>;
      }

      let deleteSetCodes: string[] | undefined;
      if (body.deleteSetCodes !== undefined) {
        const parsedSets = parseOptionalStringArray(body.deleteSetCodes, {
          fieldName: 'deleteSetCodes',
          maxItems: 1000,
          maxItemLength: 128,
        });
        if (!parsedSets.ok) {
          res.status(400).json({ ok: false, error: parsedSets.error });
          return;
        }
        for (const code of parsedSets.value || []) {
          if (!isValidCatalogDocId(code)) {
            res.status(400).json({ ok: false, error: `Invalid setCode in deleteSetCodes: ${code}` });
            return;
          }
        }
        deleteSetCodes = parsedSets.value;
      }

      let deleteCardIds: string[] | undefined;
      if (body.deleteCardIds !== undefined) {
        const parsedCards = parseOptionalStringArray(body.deleteCardIds, {
          fieldName: 'deleteCardIds',
          maxItems: 5000,
          maxItemLength: 128,
        });
        if (!parsedCards.ok) {
          res.status(400).json({ ok: false, error: parsedCards.error });
          return;
        }
        for (const id of parsedCards.value || []) {
          if (!isValidCatalogDocId(id)) {
            res.status(400).json({ ok: false, error: `Invalid cardId in deleteCardIds: ${id}` });
            return;
          }
        }
        deleteCardIds = parsedCards.value;
      }

      const inv = invalidatePublishedCatalogServerCache({
        cacheFilePath: options?.publishedCatalogOptions?.cacheFilePath,
        projectId: options?.publishedCatalogOptions?.projectId,
        databaseId: options?.publishedCatalogOptions?.databaseId,
        ttlMs: options?.publishedCatalogOptions?.ttlMs,
        upsertSets: upsertSets as never,
        upsertCards: upsertCards as never,
        deleteSetCodes,
        deleteCardIds,
      });

      if (body.refresh === true) {
        const refreshed = await getPublishedCatalogFeed({
          ...options?.publishedCatalogOptions,
          forceRefresh: true,
        });
        res.json({
          ok: true,
          ...inv,
          refreshed: true,
          revision: refreshed.revision,
          etag: refreshed.etag,
          setsCount: refreshed.sets.length,
          cardsCount: refreshed.cards.length,
        });
        return;
      }

      res.json({ ok: true, ...inv, refreshed: false });
    } catch (err) {
      console.error('[admin-api] POST /api/admin/catalog/published-cache/invalidate failed:', err);
      res.status(500).json({
        ok: false,
        error: sanitizePublicErrorMessage(err, 'Failed to invalidate published catalog cache'),
      });
    }
  });

  // Return structured JSON 404 for unknown /api/* paths before SPA HTML fallback
  app.use('/api', (_req, res) => {
    res.status(404).json({ ok: false, error: 'API route not found' });
  });

  // Structured JSON error handling for malformed JSON bodies, payload limits, and /api errors
  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const errObj = err as { type?: string; status?: number; statusCode?: number };
    if (errObj?.type === 'entity.too.large' || errObj?.status === 413 || errObj?.statusCode === 413) {
      res.status(413).json({ ok: false, error: 'Request payload too large' });
      return;
    }
    if (
      err instanceof SyntaxError &&
      (errObj?.type === 'entity.parse.failed' || errObj?.status === 400 || errObj?.statusCode === 400)
    ) {
      res.status(400).json({ ok: false, error: 'Malformed JSON request body' });
      return;
    }
    if (req.path.startsWith('/api')) {
      console.error('[api] Unhandled server error:', err);
      res.status(500).json({ ok: false, error: 'Internal server error' });
      return;
    }
    next(err);
  });

  if (options?.includeStaticOrVite === false) {
    return app;
  }

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false, ws: false },
      appType: 'spa',
    });

    // HMR is disabled in this environment; serve Vite client exports cleanly
    // without initiating a failing WebSocket connection to :24678.
    app.get('/@vite/client', (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.send(`
const sheetsMap = new Map();
const linkSheetsMap = new Map();
if ("document" in globalThis) {
  document.querySelectorAll("style[data-vite-dev-id]").forEach((el) => {
    sheetsMap.set(el.getAttribute("data-vite-dev-id"), el);
  });
  document.querySelectorAll('link[rel="stylesheet"][data-vite-dev-id]').forEach((el) => {
    linkSheetsMap.set(el.getAttribute("data-vite-dev-id"), el);
  });
}
let lastInsertedStyle;
export function updateStyle(id, content) {
  if (linkSheetsMap.has(id)) return;
  let style = sheetsMap.get(id);
  if (!style) {
    style = document.createElement("style");
    style.setAttribute("type", "text/css");
    style.setAttribute("data-vite-dev-id", id);
    style.textContent = content;
    if (!lastInsertedStyle) {
      document.head.appendChild(style);
      setTimeout(() => { lastInsertedStyle = undefined; }, 0);
    } else {
      lastInsertedStyle.insertAdjacentElement("afterend", style);
    }
    lastInsertedStyle = style;
  } else if (style.textContent !== content) {
    style.textContent = content;
  }
  sheetsMap.set(id, style);
}
export function removeStyle(id) {
  if (linkSheetsMap.has(id)) {
    document.querySelectorAll(\`link[rel="stylesheet"][data-vite-dev-id="\${CSS.escape(id)}"]\`).forEach((el) => el.remove());
    linkSheetsMap.delete(id);
  }
  const style = sheetsMap.get(id);
  if (style) {
    document.head.removeChild(style);
    sheetsMap.delete(id);
  }
}
export function createHotContext() {
  const noop = () => {};
  return {
    get data() { return {}; },
    accept: noop,
    acceptExports: noop,
    dispose: noop,
    prune: noop,
    decline: noop,
    invalidate: noop,
    on: noop,
    off: noop,
    send: noop,
  };
}
export function injectQuery(url, queryToInject) {
  if (url[0] !== "." && url[0] !== "/") return url;
  const pathname = url.replace(/[?#].*$/, "");
  const { search, hash } = new URL(url, "http://vite.dev");
  return \`\${pathname}?\${queryToInject}\${search ? "&" + search.slice(1) : ""}\${hash || ""}\`;
}
const BaseHTMLElement = typeof HTMLElement !== "undefined" ? HTMLElement : Object;
export class ErrorOverlay extends BaseHTMLElement {}
`);
    });

    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  return app;
}

async function startServer() {
  const startupDiag = inspectServerStartupConfig({ rootDir: __dirname });
  for (const warning of startupDiag.warnings) {
    console.warn(warning);
  }
  for (const errMsg of startupDiag.errors) {
    console.error(errMsg);
  }

  const app = await createServerApp({ includeStaticOrVite: true });
  const effectivePort = Number.isInteger(PORT) && PORT > 0 && PORT <= 65535 ? PORT : 3000;

  app.listen(effectivePort, '0.0.0.0', () => {
    console.log(
      `BattleSpirits Wiki server running on http://0.0.0.0:${effectivePort} (mode=${startupDiag.nodeEnv})`
    );
    if (process.env.DISABLE_VALIDATION_SCHEDULER !== '1') {
      try {
        startManualValidationScheduler();
      } catch (err) {
        console.warn(
          '[server] Manual artwork validation scheduler failed to initialize; continuing without background scheduler:',
          err instanceof Error ? err.message : err
        );
      }
    }
  });
}

function isDirectServerEntrypoint(): boolean {
  try {
    if (!process.argv[1]) return false;
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(__filename);
  } catch {
    return false;
  }
}

if (process.env.BSDATABASE_NO_LISTEN !== '1' && isDirectServerEntrypoint()) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
