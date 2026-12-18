import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  BattleSpiritsCard,
  CardColor,
  CardType,
  GameFormat,
  ProductSet,
} from '../src/types/card.ts';
import {
  normalizeCardColors,
  normalizeCardCost,
  normalizeCardFamilies,
  normalizeCardForCatalog,
  normalizeCardTypes,
} from '../src/utils/cardFilterNormalization.ts';
import {
  computeMsUntilNextPacificMidnight,
  isFirestoreQuotaError,
} from '../src/utils/firestoreQuota.ts';
import {
  FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE,
  isFirestoreCatalogSyncFrozen,
} from '../src/utils/catalogSyncFreeze.ts';
import { resolveCatalogRuntimeDir, writeJsonAtomic } from './catalogStorage.ts';

const VALID_COLORS: CardColor[] = ['Red', 'Purple', 'White', 'Yellow', 'Green', 'Blue'];
const VALID_FORMATS: GameFormat[] = ['Standard', 'Eternal'];

/**
 * Published Firestore Catalog Server Cache
 *
 * Scope & Topology Note:
 * This snapshot cache (in-memory Map + local container filesystem) is strictly
 * **per Cloud Run instance**. There is intentionally no cross-instance Redis /
 * Memorystore coordination layer in order to preserve zero-cost infrastructure.
 * Calling `invalidatePublishedCatalogServerCache` updates only the handling
 * instance; sibling autoscaled Cloud Run instances refresh naturally once their
 * per-instance TTL (`DEFAULT_PUBLISHED_CATALOG_SERVER_TTL_MS`, 6 hours) expires.
 */
export const DEFAULT_PUBLISHED_CATALOG_SERVER_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
export const DEFAULT_PUBLISHED_CATALOG_STALE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours fallback window
export const DEFAULT_PUBLISHED_CATALOG_HTTP_MAX_AGE_SEC = 300; // 5 minutes
export const DEFAULT_PUBLISHED_CATALOG_HTTP_SWR_SEC = 3600; // 1 hour stale-while-revalidate
export const DEFAULT_TRANSIENT_ERROR_BACKOFF_MS = 30 * 1000; // 30 seconds
export const DEFAULT_QUOTA_ERROR_BACKOFF_MS = 60 * 1000; // 60 seconds

export interface FirestoreRestRawDoc {
  docId: string;
  docName: string;
  createTime?: string;
  updateTime?: string;
  data: Record<string, unknown>;
}

export interface PublishedCatalogSnapshot {
  version: 1;
  projectId: string;
  databaseId: string;
  cachedAtMs: number;
  cachedAtIso: string;
  expiresAtMs: number;
  staleUntilMs: number;
  revision: string;
  etag: string;
  watermarkIso: string | null;
  sets: ProductSet[];
  cards: BattleSpiritsCard[];
  quotaCooldownUntilMs: number;
  lastError: string | null;
}

export interface PublishedCatalogFeedResult {
  sets: ProductSet[];
  cards: BattleSpiritsCard[];
  revision: string;
  etag: string;
  cachedAtIso: string;
  expiresAtMs: number;
  cacheStatus: 'HIT' | 'MISS' | 'STALE' | 'COOLDOWN' | 'DELTA';
  stale: boolean;
  quotaCooldownActive: boolean;
  source: 'memory' | 'disk' | 'firestore' | 'delta' | 'fallback';
  firestoreReadOperations: number;
  lastError: string | null;
}

export interface PublishedCatalogUpstreamFetchResult {
  sets: ProductSet[];
  cards: BattleSpiritsCard[];
  watermarkIso?: string | null;
  readOperations?: number;
}

export interface PublishedCatalogDeltaFetchResult {
  upsertSets: ProductSet[];
  upsertCards: BattleSpiritsCard[];
  deleteSetCodes?: string[];
  deleteCardIds?: string[];
  watermarkIso?: string | null;
  readOperations?: number;
}

export interface PublishedCatalogMetadata {
  revision: string;
  setsCount?: number;
  cardsCount?: number;
  hasFirestoreAdditions?: boolean;
  updatedAtIso?: string | null;
  verified?: boolean;
  readOperations?: number;
}

export interface PublishedCatalogCacheOptions {
  projectId?: string;
  databaseId?: string;
  cacheFilePath?: string;
  ttlMs?: number;
  staleTtlMs?: number;
  nowMs?: () => number;
  forceRefresh?: boolean;
  freezeOverride?: boolean;
  fetchFullFn?: (params: {
    projectId: string;
    databaseId: string;
  }) => Promise<PublishedCatalogUpstreamFetchResult>;
  fetchDeltaFn?: (params: {
    projectId: string;
    databaseId: string;
    watermarkIso: string;
  }) => Promise<PublishedCatalogDeltaFetchResult | null>;
  /**
   * Optional 1-read published catalog metadata probe (for future authorized metadata doc
   * `appConfig/publishedCatalogMeta` once firestore.rules and atomic publish/rollback metadata
   * writes are deployed, or mocked in tests). Intentionally omitted by default in production
   * because current firestore.rules forbids arbitrary appConfig IDs and speculative shortcuts
   * must never hide Firestore-only additions.
   */
  fetchMetadataFn?: (params: {
    projectId: string;
    databaseId: string;
  }) => Promise<PublishedCatalogMetadata | null>;
}

interface FirebaseConfigFile {
  projectId?: string;
  firestoreDatabaseId?: string;
}

function loadConfiguredFirebaseIds(): { projectId: string; databaseId: string } {
  let parsed: FirebaseConfigFile = {};
  try {
    const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as FirebaseConfigFile;
    }
  } catch {
    // ignore
  }
  const projectId =
    process.env.FIREBASE_PROJECT_ID?.trim() || parsed.projectId?.trim() || 'totemic-day-3xq1s';
  const databaseId =
    process.env.FIRESTORE_DATABASE_ID?.trim() ||
    parsed.firestoreDatabaseId?.trim() ||
    'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0';
  return { projectId, databaseId };
}

function normalizeValidFormats(raw: unknown): GameFormat[] {
  const list = Array.isArray(raw)
    ? raw
        .map((f) => String(f || '').trim())
        .filter((f): f is GameFormat => VALID_FORMATS.includes(f as GameFormat))
    : [];
  const unique = Array.from(new Set(list));
  return unique.length > 0 ? unique.slice(0, 4) : ['Eternal'];
}

export function decodeFirestoreRestValue(val: unknown): unknown {
  if (!val || typeof val !== 'object') return null;
  const v = val as Record<string, unknown>;
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('timestampValue' in v) return String(v.timestampValue || '');
  if ('stringValue' in v) return String(v.stringValue ?? '');
  if ('referenceValue' in v) return String(v.referenceValue ?? '');
  if ('bytesValue' in v) return String(v.bytesValue ?? '');
  if ('arrayValue' in v) {
    const arr = v.arrayValue as { values?: unknown[] } | undefined;
    return Array.isArray(arr?.values) ? arr.values.map(decodeFirestoreRestValue) : [];
  }
  if ('mapValue' in v) {
    const m = v.mapValue as { fields?: Record<string, unknown> } | undefined;
    const out: Record<string, unknown> = {};
    for (const [k, fv] of Object.entries(m?.fields || {})) {
      out[k] = decodeFirestoreRestValue(fv);
    }
    return out;
  }
  return null;
}

export function decodeFirestoreRestDocument(doc: {
  name?: string;
  fields?: Record<string, unknown>;
  createTime?: string;
  updateTime?: string;
}): FirestoreRestRawDoc {
  const docName = String(doc.name || '');
  const parts = docName.split('/');
  const docId = parts[parts.length - 1] || '';
  const data: Record<string, unknown> = {};
  for (const [k, fv] of Object.entries(doc.fields || {})) {
    data[k] = decodeFirestoreRestValue(fv);
  }
  return {
    docId,
    docName,
    createTime: doc.createTime,
    updateTime: doc.updateTime,
    data,
  };
}

function extractIsoTimestamp(rawTs: unknown): string | undefined {
  if (!rawTs) return undefined;
  if (typeof rawTs === 'string' && rawTs.trim()) return rawTs.trim();
  if (typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs > 0) {
    return new Date(rawTs).toISOString();
  }
  if (typeof rawTs === 'object') {
    const tsObj = rawTs as { toMillis?: () => number; seconds?: number };
    if (typeof tsObj.toMillis === 'function') {
      const ms = tsObj.toMillis();
      if (Number.isFinite(ms) && ms > 0) return new Date(ms).toISOString();
    }
    if (typeof tsObj.seconds === 'number' && Number.isFinite(tsObj.seconds)) {
      return new Date(tsObj.seconds * 1000).toISOString();
    }
  }
  return undefined;
}

export function mapFirestoreDocToProductSet(docId: string, data: Record<string, unknown>): ProductSet {
  return {
    setCode: String(data.setCode || docId),
    name: String(data.name || data.setCode || docId),
    jpName: String(data.jpName || ''),
    category: String(data.category || 'Supplementary') as ProductSet['category'],
    productType: String(data.productType || 'Supplementary Set') as ProductSet['productType'],
    releaseDate: String(data.releaseDate || ''),
    formats: normalizeValidFormats(data.formats),
    blockLabel: String(data.blockLabel || 'Wiki'),
    tagline: String(data.tagline || ''),
    featuredCardId: String(data.featuredCardId || ''),
    colors: Array.isArray(data.colors)
      ? (data.colors.filter((c) => VALID_COLORS.includes(c as CardColor)) as CardColor[])
      : [],
    totalCardsInSet: Number(data.totalCardsInSet || 0),
    wikiUrl: String(data.wikiUrl || ''),
    isNumberOnly: Boolean(data.isNumberOnly),
  };
}

export function mapFirestoreDocToCard(docId: string, data: Record<string, unknown>): BattleSpiritsCard {
  const docCreatedIso = extractIsoTimestamp(data.createdAt);
  const docImportedIso = extractIsoTimestamp(data.importedAt);
  if (typeof data.payloadJson === 'string' && data.payloadJson.trim()) {
    try {
      const parsed = JSON.parse(data.payloadJson) as BattleSpiritsCard;
      if (parsed && parsed.id && parsed.name) {
        const normalized = normalizeCardForCatalog(parsed);
        if (!normalized.createdAt && docCreatedIso) {
          normalized.createdAt = docCreatedIso;
        }
        if (!normalized.importedAt && docImportedIso) {
          normalized.importedAt = docImportedIso;
        }
        return normalized;
      }
    } catch {
      // fall through to summary fields
    }
  }

  const parsedColors = normalizeCardColors({
    color: typeof data.color === 'string' ? (data.color as CardColor) : undefined,
    secondaryColor: typeof data.secondaryColor === 'string' ? (data.secondaryColor as CardColor) : undefined,
    colors: Array.isArray(data.colors) ? (data.colors.map(String) as CardColor[]) : undefined,
  });
  const parsedTypes = normalizeCardTypes({
    type: typeof data.type === 'string' ? (data.type as CardType) : undefined,
    subtypeLabel: typeof data.subtypeLabel === 'string' ? data.subtypeLabel : undefined,
  });
  const parsedCost = normalizeCardCost(
    typeof data.cost === 'number' || typeof data.cost === 'string' ? data.cost : undefined
  );

  return {
    id: String(data.id || docId),
    cardNumber: String(data.cardNumber || docId),
    name: String(data.name || docId),
    jpName: String(data.jpName || ''),
    color: parsedColors[0] || 'Red',
    ...(parsedColors[1] ? { secondaryColor: parsedColors[1] } : {}),
    ...(parsedColors.length > 0 ? { colors: parsedColors } : {}),
    type: parsedTypes[0] || 'Spirit',
    subtypeLabel: data.subtypeLabel ? String(data.subtypeLabel) : undefined,
    rarity: String(data.rarity || 'C') as BattleSpiritsCard['rarity'],
    setCode: String(data.setCode || 'WIKI'),
    setName: String(data.setName || data.setCode || 'Wiki Set'),
    formats: normalizeValidFormats(data.formats),
    blockIcon: String(data.blockIcon || 'Wiki'),
    restriction: String(data.restriction || 'Unlimited') as BattleSpiritsCard['restriction'],
    isRevival: Boolean(data.isRevival),
    isToken: Boolean(data.isToken),
    cost: parsedCost !== null ? parsedCost : Number.NaN,
    reduction: {},
    symbols: {},
    families: normalizeCardFamilies(
      Array.isArray(data.families) ? data.families.map(String) : undefined
    ),
    effects: [],
    keywords: Array.isArray(data.keywords)
      ? data.keywords.map((k: unknown) => String(k || '').trim()).filter(Boolean)
      : [],
    flavorText: '',
    illustrator: '',
    artworkImage: '',
    artVariant: 'dragon',
    wikiUrl: '',
    isWikiLoaded: false,
    ...(docCreatedIso ? { createdAt: docCreatedIso } : {}),
    ...(docImportedIso ? { importedAt: docImportedIso } : {}),
    rulings: [],
  };
}

class PublishedCatalogQuotaError extends Error {
  code = 'resource-exhausted';
  constructor(message: string) {
    super(message);
    this.name = 'PublishedCatalogQuotaError';
  }
}

export async function runPaginatedPublishedRestQuery(params: {
  projectId: string;
  databaseId: string;
  collectionId: 'catalogSets' | 'catalogCards';
  pageSize?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<{ docs: FirestoreRestRawDoc[]; readOperations: number }> {
  const {
    projectId,
    databaseId,
    collectionId,
    pageSize = 500,
    timeoutMs = 10_000,
    fetchFn = fetch,
  } = params;
  const endpoint = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    projectId
  )}/databases/${encodeURIComponent(databaseId)}/documents:runQuery`;

  const docs: FirestoreRestRawDoc[] = [];
  let cursorDocName: string | null = null;
  let readOperations = 0;

  while (true) {
    const structuredQuery: Record<string, unknown> = {
      from: [{ collectionId }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'isPublished' },
          op: 'EQUAL',
          value: { booleanValue: true },
        },
      },
      orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }],
      limit: pageSize,
    };
    if (cursorDocName) {
      structuredQuery.startAt = {
        values: [{ referenceValue: cursorDocName }],
        before: false,
      };
    }

    let parsedRows: unknown = null;
    for (let attempt = 0; attempt <= 1; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new Error(`Firestore REST query timed out for ${collectionId}`)),
        timeoutMs
      );
      try {
        const res = await fetchFn(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ structuredQuery }),
          redirect: 'error',
          signal: controller.signal,
        });
        if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
          throw new Error(`Unexpected redirect blocked on Firestore REST query (${collectionId})`);
        }
        const rawText = await res.text();
        let jsonBody: unknown = null;
        try {
          jsonBody = JSON.parse(rawText);
        } catch {
          jsonBody = null;
        }
        if (!res.ok) {
          const msg =
            (Array.isArray(jsonBody) && (jsonBody[0] as { error?: { message?: string } })?.error?.message) ||
            (jsonBody &&
            typeof jsonBody === 'object' &&
            'error' in jsonBody
              ? String((jsonBody as { error?: { message?: string } }).error?.message || rawText)
              : rawText);
          if (
            res.status === 429 ||
            /resource[_-]exhausted|quota(?:\s+limit)?\s+exceeded|free\s+daily/i.test(msg)
          ) {
            throw new PublishedCatalogQuotaError(`HTTP ${res.status}: ${msg}`);
          }
          if ((res.status === 500 || res.status === 503) && attempt === 0) {
            await new Promise((r) => setTimeout(r, 250));
            continue;
          }
          throw new Error(`Firestore REST error (${res.status}) on ${collectionId}: ${msg.slice(0, 300)}`);
        }
        parsedRows = jsonBody;
        break;
      } finally {
        clearTimeout(timer);
      }
    }

    const rows = Array.isArray(parsedRows) ? parsedRows : [];
    const pageDocs: FirestoreRestRawDoc[] = [];
    for (const row of rows) {
      if (row && typeof row === 'object' && 'document' in row) {
        const docObj = (row as { document?: { name?: string; fields?: Record<string, unknown>; createTime?: string; updateTime?: string } }).document;
        if (docObj && docObj.name) {
          pageDocs.push(decodeFirestoreRestDocument(docObj));
        }
      }
    }
    readOperations += pageDocs.length;
    for (const d of pageDocs) {
      docs.push(d);
    }

    if (pageDocs.length < pageSize) {
      break;
    }
    const last = pageDocs[pageDocs.length - 1];
    if (!last?.docName || last.docName === cursorDocName) {
      break;
    }
    cursorDocName = last.docName;
  }

  return { docs, readOperations };
}

async function defaultFetchPublishedCatalogFromFirestore(params: {
  projectId: string;
  databaseId: string;
}): Promise<PublishedCatalogUpstreamFetchResult> {
  const [setsRes, cardsRes] = await Promise.all([
    runPaginatedPublishedRestQuery({
      projectId: params.projectId,
      databaseId: params.databaseId,
      collectionId: 'catalogSets',
    }),
    runPaginatedPublishedRestQuery({
      projectId: params.projectId,
      databaseId: params.databaseId,
      collectionId: 'catalogCards',
    }),
  ]);

  let maxWatermark: string | null = null;
  const trackWatermark = (doc: FirestoreRestRawDoc) => {
    const candidate = extractIsoTimestamp(doc.data.updatedAt) || doc.updateTime;
    if (candidate && (!maxWatermark || candidate > maxWatermark)) {
      maxWatermark = candidate;
    }
  };

  const sets: ProductSet[] = [];
  for (const d of setsRes.docs) {
    trackWatermark(d);
    sets.push(mapFirestoreDocToProductSet(d.docId, d.data));
  }

  const cards: BattleSpiritsCard[] = [];
  for (const d of cardsRes.docs) {
    trackWatermark(d);
    cards.push(mapFirestoreDocToCard(d.docId, d.data));
  }

  return {
    sets,
    cards,
    watermarkIso: maxWatermark,
    readOperations: setsRes.readOperations + cardsRes.readOperations,
  };
}

function computeCatalogRevision(sets: ProductSet[], cards: BattleSpiritsCard[]): string {
  const sortedSetSummary = sets
    .slice()
    .sort((a, b) => a.setCode.localeCompare(b.setCode));
  const sortedCardSummary = cards
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id));
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ sets: sortedSetSummary, cards: sortedCardSummary }))
    .digest('hex')
    .slice(0, 24);
}

export const EMPTY_PUBLISHED_CATALOG_REVISION = computeCatalogRevision([], []);

function isValidPublishedCatalogMetadata(raw: unknown): raw is PublishedCatalogMetadata {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const meta = raw as Record<string, unknown>;
  if (meta.verified !== true) return false;
  if (typeof meta.revision !== 'string' || !meta.revision.trim()) return false;
  if (
    meta.setsCount !== undefined &&
    (typeof meta.setsCount !== 'number' || !Number.isInteger(meta.setsCount) || meta.setsCount < 0)
  ) {
    return false;
  }
  if (
    meta.cardsCount !== undefined &&
    (typeof meta.cardsCount !== 'number' || !Number.isInteger(meta.cardsCount) || meta.cardsCount < 0)
  ) {
    return false;
  }
  if (
    meta.hasFirestoreAdditions !== undefined &&
    typeof meta.hasFirestoreAdditions !== 'boolean'
  ) {
    return false;
  }
  return true;
}

function formatStrongEtag(revision: string): string {
  return `"bsdb-${revision}"`;
}

function mergeSets(existing: ProductSet[], upserts: ProductSet[], deleteCodes?: string[]): ProductSet[] {
  const map = new Map<string, ProductSet>();
  for (const s of existing) {
    if (s?.setCode) map.set(s.setCode, s);
  }
  for (const code of deleteCodes || []) {
    if (code) map.delete(code);
  }
  for (const s of upserts) {
    if (s?.setCode) map.set(s.setCode, s);
  }
  return Array.from(map.values()).sort((a, b) => a.setCode.localeCompare(b.setCode));
}

function mergeCards(
  existing: BattleSpiritsCard[],
  upserts: BattleSpiritsCard[],
  deleteIds?: string[]
): BattleSpiritsCard[] {
  const map = new Map<string, BattleSpiritsCard>();
  for (const c of existing) {
    if (c?.id) map.set(c.id, c);
  }
  for (const id of deleteIds || []) {
    if (id) map.delete(id);
  }
  for (const c of upserts) {
    if (c?.id) map.set(c.id, normalizeCardForCatalog(c));
  }
  return Array.from(map.values()).sort((a, b) => a.id.localeCompare(b.id));
}

export function resolvePublishedCatalogCacheFile(overridePath?: string): string {
  if (overridePath && overridePath.trim()) {
    return path.resolve(overridePath.trim());
  }
  const envPath = process.env.BSDATABASE_PUBLISHED_CACHE_FILE?.trim();
  if (envPath) {
    return path.resolve(envPath);
  }
  return path.join(resolveCatalogRuntimeDir(), 'published-catalog-cache.json');
}

function readSnapshotFromDisk(filePath: string): PublishedCatalogSnapshot | null {
  const candidates = [
    filePath,
    path.join(os.tmpdir(), 'bsdatabase-cache', path.basename(filePath)),
  ];
  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8')) as PublishedCatalogSnapshot;
      if (
        parsed &&
        parsed.version === 1 &&
        Array.isArray(parsed.sets) &&
        Array.isArray(parsed.cards) &&
        typeof parsed.revision === 'string'
      ) {
        return parsed;
      }
    } catch {
      // ignore corrupted disk snapshot and try fallback
    }
  }
  return null;
}

function writeSnapshotToDisk(filePath: string, snapshot: PublishedCatalogSnapshot): void {
  try {
    writeJsonAtomic(filePath, snapshot);
    return;
  } catch {
    // Fallback to OS tmp directory if runtime directory is read-only
    try {
      const tmpFallback = path.join(os.tmpdir(), 'bsdatabase-cache', path.basename(filePath));
      if (tmpFallback !== filePath) {
        writeJsonAtomic(tmpFallback, snapshot);
      }
    } catch {
      // non-fatal if filesystem is completely read-only
    }
  }
}

const memorySnapshots = new Map<string, PublishedCatalogSnapshot>();
const inflightRefreshes = new Map<string, Promise<PublishedCatalogFeedResult>>();

function getConfiguredTtlMs(override?: number): number {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 0) {
    return override;
  }
  const envTtl = Number(process.env.PUBLISHED_CATALOG_CACHE_TTL_MS || 0);
  if (Number.isFinite(envTtl) && envTtl > 0) {
    return envTtl;
  }
  return DEFAULT_PUBLISHED_CATALOG_SERVER_TTL_MS;
}

function loadOrHydrateSnapshot(
  cacheFilePath: string,
  projectId: string,
  databaseId: string
): { snapshot: PublishedCatalogSnapshot; source: 'memory' | 'disk' } | null {
  const mem = memorySnapshots.get(cacheFilePath);
  if (mem && mem.projectId === projectId && mem.databaseId === databaseId) {
    return { snapshot: mem, source: 'memory' };
  }
  const disk = readSnapshotFromDisk(cacheFilePath);
  if (disk && disk.projectId === projectId && disk.databaseId === databaseId) {
    memorySnapshots.set(cacheFilePath, disk);
    return { snapshot: disk, source: 'disk' };
  }
  return null;
}

export async function getPublishedCatalogFeed(
  options?: PublishedCatalogCacheOptions
): Promise<PublishedCatalogFeedResult> {
  const defaults = loadConfiguredFirebaseIds();
  const projectId = options?.projectId || defaults.projectId;
  const databaseId = options?.databaseId || defaults.databaseId;
  const cacheFilePath = resolvePublishedCatalogCacheFile(options?.cacheFilePath);
  const nowFn = options?.nowMs ?? (() => Date.now());
  const now = nowFn();
  const ttlMs = getConfiguredTtlMs(options?.ttlMs);
  const staleTtlMs =
    typeof options?.staleTtlMs === 'number' && Number.isFinite(options.staleTtlMs) && options.staleTtlMs >= ttlMs
      ? options.staleTtlMs
      : DEFAULT_PUBLISHED_CATALOG_STALE_TTL_MS;

  const hydrated = loadOrHydrateSnapshot(cacheFilePath, projectId, databaseId);
  const existing = hydrated?.snapshot ?? null;

  if (isFirestoreCatalogSyncFrozen({ freezeOverride: options?.freezeOverride })) {
    const emptyRevision = EMPTY_PUBLISHED_CATALOG_REVISION;
    return {
      sets: existing?.sets ?? [],
      cards: existing?.cards ?? [],
      revision: existing?.revision ?? emptyRevision,
      etag: existing?.etag ?? formatStrongEtag(emptyRevision),
      cachedAtIso: existing?.cachedAtIso ?? new Date(now).toISOString(),
      expiresAtMs: now + DEFAULT_QUOTA_ERROR_BACKOFF_MS,
      cacheStatus: 'COOLDOWN',
      stale: true,
      quotaCooldownActive: true,
      source: 'fallback',
      firestoreReadOperations: 0,
      lastError: FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE,
    };
  }

  const quotaCooldownActive = Boolean(existing && existing.quotaCooldownUntilMs > now);
  const hasSnapshotError = Boolean(existing?.lastError);

  // 1. Fresh cache hit — ONLY for verified snapshots with no active error fallback marker
  if (!options?.forceRefresh && hydrated && existing && now < existing.expiresAtMs && !hasSnapshotError) {
    return {
      sets: existing.sets,
      cards: existing.cards,
      revision: existing.revision,
      etag: existing.etag,
      cachedAtIso: existing.cachedAtIso,
      expiresAtMs: existing.expiresAtMs,
      cacheStatus: 'HIT',
      stale: false,
      quotaCooldownActive,
      source: hydrated.source,
      firestoreReadOperations: 0,
      lastError: existing.lastError,
    };
  }

  // 1b. Active retry backoff window after a failed refresh (cold-start empty or warm stale fallback).
  // Never classify an error fallback as HIT or stale:false.
  if (!options?.forceRefresh && hydrated && existing && now < existing.expiresAtMs && hasSnapshotError) {
    return {
      sets: existing.sets,
      cards: existing.cards,
      revision: existing.revision,
      etag: existing.etag,
      cachedAtIso: existing.cachedAtIso,
      expiresAtMs: existing.expiresAtMs,
      cacheStatus: quotaCooldownActive ? 'COOLDOWN' : 'STALE',
      stale: true,
      quotaCooldownActive,
      source: 'fallback',
      firestoreReadOperations: 0,
      lastError: existing.lastError,
    };
  }

  // 2. If server Firestore quota cooldown is active, do NOT query Firestore; return cached/stale snapshot
  if (quotaCooldownActive && existing) {
    return {
      sets: existing.sets,
      cards: existing.cards,
      revision: existing.revision,
      etag: existing.etag,
      cachedAtIso: existing.cachedAtIso,
      expiresAtMs: existing.expiresAtMs,
      cacheStatus: 'COOLDOWN',
      stale: true,
      quotaCooldownActive: true,
      source: 'fallback',
      firestoreReadOperations: 0,
      lastError: existing.lastError,
    };
  }

  // 3. Single-flight coalescing so concurrent cold visitors trigger at most 1 upstream Firestore read cycle
  const inflightKey = `${cacheFilePath}::${projectId}::${databaseId}`;
  const inflight = inflightRefreshes.get(inflightKey);
  if (!options?.forceRefresh && inflight) {
    return inflight;
  }

  const runRefresh = async (): Promise<PublishedCatalogFeedResult> => {
    const refreshStart = nowFn();
    try {
      // Optional 1-read verified metadata check (only runs when explicitly configured).
      // Missing, invalid, unverified, or non-quota-unavailable metadata always falls through
      // to delta/full Firestore queries so published additions are never hidden.
      if (!options?.forceRefresh && options?.fetchMetadataFn) {
        let metadata: PublishedCatalogMetadata | null = null;
        try {
          metadata = await options.fetchMetadataFn({ projectId, databaseId });
        } catch (metaErr) {
          if (isFirestoreQuotaError(metaErr)) {
            throw metaErr;
          }
          metadata = null;
        }

        if (isValidPublishedCatalogMetadata(metadata)) {
          const metaReads =
            typeof metadata.readOperations === 'number' &&
            Number.isFinite(metadata.readOperations) &&
            metadata.readOperations >= 0
              ? metadata.readOperations
              : 1;
          const metaRevision = metadata.revision.trim();

          // Warm expired snapshot verified unchanged by metadata -> extend TTL with 1 read
          if (
            existing &&
            !hasSnapshotError &&
            metaRevision === existing.revision &&
            (metadata.setsCount === undefined || metadata.setsCount === existing.sets.length) &&
            (metadata.cardsCount === undefined || metadata.cardsCount === existing.cards.length)
          ) {
            const refreshedSnapshot: PublishedCatalogSnapshot = {
              ...existing,
              cachedAtMs: refreshStart,
              cachedAtIso: new Date(refreshStart).toISOString(),
              expiresAtMs: refreshStart + ttlMs,
              staleUntilMs: refreshStart + staleTtlMs,
              quotaCooldownUntilMs: 0,
              lastError: null,
            };
            memorySnapshots.set(cacheFilePath, refreshedSnapshot);
            writeSnapshotToDisk(cacheFilePath, refreshedSnapshot);
            return {
              sets: refreshedSnapshot.sets,
              cards: refreshedSnapshot.cards,
              revision: refreshedSnapshot.revision,
              etag: refreshedSnapshot.etag,
              cachedAtIso: refreshedSnapshot.cachedAtIso,
              expiresAtMs: refreshedSnapshot.expiresAtMs,
              cacheStatus: 'HIT',
              stale: false,
              quotaCooldownActive: false,
              source: hydrated?.source ?? 'memory',
              firestoreReadOperations: metaReads,
              lastError: null,
            };
          }

          // Cold start (or prior error fallback): ONLY skip full-collection queries when metadata
          // explicitly confirms zero published Firestore additions & exact empty revision hash.
          if (
            (!existing || hasSnapshotError) &&
            metadata.hasFirestoreAdditions === false &&
            metadata.setsCount === 0 &&
            metadata.cardsCount === 0 &&
            metaRevision === EMPTY_PUBLISHED_CATALOG_REVISION
          ) {
            const emptyVerifiedSnapshot: PublishedCatalogSnapshot = {
              version: 1,
              projectId,
              databaseId,
              cachedAtMs: refreshStart,
              cachedAtIso: new Date(refreshStart).toISOString(),
              expiresAtMs: refreshStart + ttlMs,
              staleUntilMs: refreshStart + staleTtlMs,
              revision: EMPTY_PUBLISHED_CATALOG_REVISION,
              etag: formatStrongEtag(EMPTY_PUBLISHED_CATALOG_REVISION),
              watermarkIso: metadata.updatedAtIso ?? new Date(refreshStart).toISOString(),
              sets: [],
              cards: [],
              quotaCooldownUntilMs: 0,
              lastError: null,
            };
            memorySnapshots.set(cacheFilePath, emptyVerifiedSnapshot);
            writeSnapshotToDisk(cacheFilePath, emptyVerifiedSnapshot);
            return {
              sets: [],
              cards: [],
              revision: emptyVerifiedSnapshot.revision,
              etag: emptyVerifiedSnapshot.etag,
              cachedAtIso: emptyVerifiedSnapshot.cachedAtIso,
              expiresAtMs: emptyVerifiedSnapshot.expiresAtMs,
              cacheStatus: 'MISS',
              stale: false,
              quotaCooldownActive: false,
              source: 'firestore',
              firestoreReadOperations: metaReads,
              lastError: null,
            };
          }
        }
      }

      // Optional incremental delta refresh when verified non-error-empty snapshot already has a watermark
      if (
        !options?.forceRefresh &&
        existing &&
        existing.watermarkIso &&
        !(existing.sets.length === 0 && existing.cards.length === 0 && Boolean(existing.lastError)) &&
        options?.fetchDeltaFn
      ) {
        const delta = await options.fetchDeltaFn({
          projectId,
          databaseId,
          watermarkIso: existing.watermarkIso,
        });
        if (delta) {
          const nextSets = mergeSets(existing.sets, delta.upsertSets, delta.deleteSetCodes);
          const nextCards = mergeCards(existing.cards, delta.upsertCards, delta.deleteCardIds);
          const revision = computeCatalogRevision(nextSets, nextCards);
          const etag = formatStrongEtag(revision);
          const snapshot: PublishedCatalogSnapshot = {
            version: 1,
            projectId,
            databaseId,
            cachedAtMs: refreshStart,
            cachedAtIso: new Date(refreshStart).toISOString(),
            expiresAtMs: refreshStart + ttlMs,
            staleUntilMs: refreshStart + staleTtlMs,
            revision,
            etag,
            watermarkIso: delta.watermarkIso || existing.watermarkIso,
            sets: nextSets,
            cards: nextCards,
            quotaCooldownUntilMs: 0,
            lastError: null,
          };
          memorySnapshots.set(cacheFilePath, snapshot);
          writeSnapshotToDisk(cacheFilePath, snapshot);
          return {
            sets: snapshot.sets,
            cards: snapshot.cards,
            revision: snapshot.revision,
            etag: snapshot.etag,
            cachedAtIso: snapshot.cachedAtIso,
            expiresAtMs: snapshot.expiresAtMs,
            cacheStatus: 'DELTA',
            stale: false,
            quotaCooldownActive: false,
            source: 'delta',
            firestoreReadOperations: delta.readOperations ?? delta.upsertSets.length + delta.upsertCards.length,
            lastError: null,
          };
        }
      }

      const fetchFull = options?.fetchFullFn ?? defaultFetchPublishedCatalogFromFirestore;
      const upstream = await fetchFull({ projectId, databaseId });
      const normalizedSets = mergeSets([], upstream.sets);
      const normalizedCards = mergeCards([], upstream.cards);
      const revision = computeCatalogRevision(normalizedSets, normalizedCards);
      const etag = formatStrongEtag(revision);
      const snapshot: PublishedCatalogSnapshot = {
        version: 1,
        projectId,
        databaseId,
        cachedAtMs: refreshStart,
        cachedAtIso: new Date(refreshStart).toISOString(),
        expiresAtMs: refreshStart + ttlMs,
        staleUntilMs: refreshStart + staleTtlMs,
        revision,
        etag,
        watermarkIso: upstream.watermarkIso ?? existing?.watermarkIso ?? new Date(refreshStart).toISOString(),
        sets: normalizedSets,
        cards: normalizedCards,
        quotaCooldownUntilMs: 0,
        lastError: null,
      };
      memorySnapshots.set(cacheFilePath, snapshot);
      writeSnapshotToDisk(cacheFilePath, snapshot);
      return {
        sets: snapshot.sets,
        cards: snapshot.cards,
        revision: snapshot.revision,
        etag: snapshot.etag,
        cachedAtIso: snapshot.cachedAtIso,
        expiresAtMs: snapshot.expiresAtMs,
        cacheStatus: 'MISS',
        stale: false,
        quotaCooldownActive: false,
        source: 'firestore',
        firestoreReadOperations: upstream.readOperations ?? normalizedSets.length + normalizedCards.length,
        lastError: null,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err || 'Upstream catalog fetch failed');
      const isQuota = isFirestoreQuotaError(err);
      const cooldownUntil = isQuota
        ? refreshStart + computeMsUntilNextPacificMidnight(refreshStart)
        : existing?.quotaCooldownUntilMs || 0;
      const retryBackoffMs = isQuota
        ? DEFAULT_QUOTA_ERROR_BACKOFF_MS
        : DEFAULT_TRANSIENT_ERROR_BACKOFF_MS;

      if (existing) {
        const updatedFallback: PublishedCatalogSnapshot = {
          ...existing,
          expiresAtMs: Math.max(existing.expiresAtMs, refreshStart + retryBackoffMs),
          quotaCooldownUntilMs: cooldownUntil,
          lastError: message,
        };
        memorySnapshots.set(cacheFilePath, updatedFallback);
        writeSnapshotToDisk(cacheFilePath, updatedFallback);
        return {
          sets: updatedFallback.sets,
          cards: updatedFallback.cards,
          revision: updatedFallback.revision,
          etag: updatedFallback.etag,
          cachedAtIso: updatedFallback.cachedAtIso,
          expiresAtMs: updatedFallback.expiresAtMs,
          cacheStatus: isQuota ? 'COOLDOWN' : 'STALE',
          stale: true,
          quotaCooldownActive: isQuota || cooldownUntil > refreshStart,
          source: 'fallback',
          firestoreReadOperations: 0,
          lastError: message,
        };
      }

      // Cold start during quota exhaustion or outage: persist short retry backoff marker & fail gracefully
      const emptyRevision = computeCatalogRevision([], []);
      const emptySnapshot: PublishedCatalogSnapshot = {
        version: 1,
        projectId,
        databaseId,
        cachedAtMs: refreshStart,
        cachedAtIso: new Date(refreshStart).toISOString(),
        expiresAtMs: refreshStart + retryBackoffMs,
        staleUntilMs: refreshStart + staleTtlMs,
        revision: emptyRevision,
        etag: formatStrongEtag(emptyRevision),
        watermarkIso: null,
        sets: [],
        cards: [],
        quotaCooldownUntilMs: cooldownUntil,
        lastError: message,
      };
      memorySnapshots.set(cacheFilePath, emptySnapshot);
      writeSnapshotToDisk(cacheFilePath, emptySnapshot);

      return {
        sets: [],
        cards: [],
        revision: emptySnapshot.revision,
        etag: emptySnapshot.etag,
        cachedAtIso: emptySnapshot.cachedAtIso,
        expiresAtMs: emptySnapshot.expiresAtMs,
        cacheStatus: isQuota ? 'COOLDOWN' : 'STALE',
        stale: true,
        quotaCooldownActive: isQuota || cooldownUntil > refreshStart,
        source: 'fallback',
        firestoreReadOperations: 0,
        lastError: message,
      };
    }
  };

  const task = runRefresh().finally(() => {
    if (inflightRefreshes.get(inflightKey) === task) {
      inflightRefreshes.delete(inflightKey);
    }
  });
  inflightRefreshes.set(inflightKey, task);
  return task;
}

export function invalidatePublishedCatalogServerCache(params?: {
  cacheFilePath?: string;
  projectId?: string;
  databaseId?: string;
  ttlMs?: number;
  nowMs?: number;
  upsertSets?: ProductSet[];
  upsertCards?: BattleSpiritsCard[];
  deleteSetCodes?: string[];
  deleteCardIds?: string[];
}): {
  invalidated: boolean;
  incrementallyUpdated: boolean;
  revision: string | null;
  etag: string | null;
  setsCount: number;
  cardsCount: number;
} {
  const defaults = loadConfiguredFirebaseIds();
  const projectId = params?.projectId || defaults.projectId;
  const databaseId = params?.databaseId || defaults.databaseId;
  const cacheFilePath = resolvePublishedCatalogCacheFile(params?.cacheFilePath);
  const now = params?.nowMs ?? Date.now();
  const ttlMs = getConfiguredTtlMs(params?.ttlMs);

  const existing = loadOrHydrateSnapshot(cacheFilePath, projectId, databaseId)?.snapshot ?? null;
  const hasIncrementalPatch = Boolean(
    (params?.upsertSets && params.upsertSets.length > 0) ||
      (params?.upsertCards && params.upsertCards.length > 0) ||
      (params?.deleteSetCodes && params.deleteSetCodes.length > 0) ||
      (params?.deleteCardIds && params.deleteCardIds.length > 0)
  );

  const canApplyIncrementalPatch = Boolean(
    existing &&
      hasIncrementalPatch &&
      !existing.lastError &&
      !(existing.sets.length === 0 && existing.cards.length === 0 && Boolean(existing.lastError))
  );

  if (existing && canApplyIncrementalPatch) {
    const nextSets = mergeSets(existing.sets, params?.upsertSets || [], params?.deleteSetCodes);
    const nextCards = mergeCards(existing.cards, params?.upsertCards || [], params?.deleteCardIds);
    const revision = computeCatalogRevision(nextSets, nextCards);
    const etag = formatStrongEtag(revision);
    const updated: PublishedCatalogSnapshot = {
      ...existing,
      cachedAtMs: now,
      cachedAtIso: new Date(now).toISOString(),
      expiresAtMs: now + ttlMs,
      staleUntilMs: now + DEFAULT_PUBLISHED_CATALOG_STALE_TTL_MS,
      revision,
      etag,
      sets: nextSets,
      cards: nextCards,
      lastError: null,
    };
    memorySnapshots.set(cacheFilePath, updated);
    writeSnapshotToDisk(cacheFilePath, updated);
    return {
      invalidated: true,
      incrementallyUpdated: true,
      revision: updated.revision,
      etag: updated.etag,
      setsCount: nextSets.length,
      cardsCount: nextCards.length,
    };
  }

  if (existing) {
    const staleSnapshot: PublishedCatalogSnapshot = {
      ...existing,
      expiresAtMs: 0,
    };
    memorySnapshots.set(cacheFilePath, staleSnapshot);
    writeSnapshotToDisk(cacheFilePath, staleSnapshot);
    return {
      invalidated: true,
      incrementallyUpdated: false,
      revision: staleSnapshot.revision,
      etag: staleSnapshot.etag,
      setsCount: staleSnapshot.sets.length,
      cardsCount: staleSnapshot.cards.length,
    };
  }

  return {
    invalidated: true,
    incrementallyUpdated: false,
    revision: null,
    etag: null,
    setsCount: 0,
    cardsCount: 0,
  };
}

export function resetPublishedCatalogServerCacheForTests(cacheFilePath?: string): void {
  if (cacheFilePath) {
    const resolved = resolvePublishedCatalogCacheFile(cacheFilePath);
    memorySnapshots.delete(resolved);
    for (const key of Array.from(inflightRefreshes.keys())) {
      if (key === resolved || key.startsWith(`${resolved}::`)) {
        inflightRefreshes.delete(key);
      }
    }
    try {
      if (fs.existsSync(resolved)) fs.unlinkSync(resolved);
    } catch {
      // ignore
    }
    return;
  }
  memorySnapshots.clear();
  inflightRefreshes.clear();
}
