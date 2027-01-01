import {
  Timestamp,
  collection,
  doc,
  documentId,
  getDoc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { auth, db } from '../firebase';
import firebaseConfig from '../../firebase-applet-config.json';
import {
  type BackupVerificationResult,
  type CatalogBackupBundle,
  type CatalogBackupDocRecord,
  type CatalogBackupScope,
  type CatalogImportBatchRecord,
  type CatalogRollbackAuditRecord,
  type CatalogRollbackChunkProgress,
  type CatalogRollbackChunkResult,
  type CatalogRollbackConflictDetail,
  buildCatalogBackupBundle,
  canonicalJsonStringify,
  computeCatalogDocumentStateHash,
  isValidCatalogDocId,
  normalizeForDeterministicJson,
  planSelectiveCatalogRollback,
  stripVolatileTimestampFields,
  verifyCatalogBackupBundle,
} from './catalogBackupAndRollback';
import { sanitizeCatalogDocumentId, sanitizeCatalogSetCodeId } from './catalogDocumentId';
import type {
  BattleSpiritsCard,
  CardColor,
  CardType,
  GameFormat,
  ProductSet,
} from '../types/card';
import {
  normalizeCardColors,
  normalizeCardCost,
  normalizeCardFamilies,
  normalizeCardForCatalog,
  normalizeCardTypes,
} from './cardFilterNormalization';
import { isPlaceholderArtworkUrl } from './cardCompletion';
import {
  ImportSafeguardError,
  isAuthorizedLegacyCompleteUnavailable,
  isAuthorizedLegacyPb39Illustrator,
  type SafeguardIssue,
  validateProductSetMetadata,
  validateTranslationProvenance,
  validateVerificationHonesty,
} from './importQualitySafeguards';
import {
  clearPublishedCatalogCooldown,
  guardFirestoreWrite,
  isCloudQuotaCooldownActive,
  isCloudWriteCooldownActive,
  isFirestoreQuotaError,
  isPublishedCatalogCooldownActive,
  markCloudQuotaExhausted,
  markPublishedCatalogCooldown,
  TRANSIENT_PUBLISHED_CATALOG_BACKOFF_MS,
} from './firestoreQuota';
import {
  FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE,
  isFirestoreCatalogSyncFrozen,
} from './catalogSyncFreeze';

export interface ClientArtworkValidationRecord {
  mappingKey: string;
  cardId: string;
  cardName: string;
  cardNumber: string;
  setCode: string;
  mappingType: 'direct_url' | 'wiki_file' | 'wiki_title';
  originalUrl: string;
  wikiTitle: string;
  fileName: string;
  status: 'healthy' | 'broken' | 'redirected' | 'unverified' | 'temporarily_unavailable';
  httpStatus: number;
  finalUrl: string;
  redirectedFrom?: string;
  lastCheckedAt: string;
  lastSuccessAt: string;
  consecutiveFailures: number;
  failureReason: string;
  lastCycleId: string;
}

export type FirestoreDiagnosticCategory =
  | 'permission_failure'
  | 'temporary_retryable'
  | 'database_write_failure'
  | 'invalid_or_unsafe'
  | 'unexpected_error';

export interface FirestoreSyncFailureDetail {
  id: string;
  entityType: 'set' | 'card';
  error: string;
  diagnosticCategory: FirestoreDiagnosticCategory;
  recoverable: boolean;
  recommendedAction: string;
}

export interface PublishCatalogResult {
  pushedSets: number;
  pushedCards: number;
  skippedUnchangedSets?: number;
  skippedUnchangedCards?: number;
  skippedExistingSetCodes?: string[];
  skippedExistingCardIds?: string[];
  collisionCardIds?: string[];
  readOperations?: number;
  failedSets: Array<{
    setCode: string;
    error: string;
    diagnosticCategory?: FirestoreDiagnosticCategory;
    recoverable?: boolean;
    recommendedAction?: string;
  }>;
  failedCards: Array<{
    cardId: string;
    error: string;
    diagnosticCategory?: FirestoreDiagnosticCategory;
    recoverable?: boolean;
    recommendedAction?: string;
  }>;
  failures: FirestoreSyncFailureDetail[];
  batchManifest?: CatalogImportBatchRecord;
}

export interface SyncValidationResult {
  syncedCount: number;
  failedKeys: Array<{ mappingKey: string; error: string }>;
}

const VALID_COLORS: CardColor[] = ['Red', 'Purple', 'White', 'Yellow', 'Green', 'Blue'];
const VALID_TYPES: CardType[] = ['Spirit', 'Ultimate', 'Brave', 'Nexus', 'Magic'];
const VALID_FORMATS: GameFormat[] = ['Standard', 'Eternal'];
const VALID_SET_CATEGORIES = new Set<string>([
  'Booster',
  'Standard Booster',
  'Starter Deck',
  'Standard Starter',
  'Collab Booster',
  'Supplementary',
  'Premium Bandai',
  'Premium Card Set',
  'Promo',
  'Token',
  'Revival',
]);
import { ADMIN_EMAILS } from './adminAllowlist';
export { ADMIN_EMAILS };
const BATCH_CHUNK_SIZE = 200;

enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
  };
}

function logStructuredFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): string {
  const rawMessage = normalizeErrorMessage(error);
  const errInfo: FirestoreErrorInfo = {
    error: rawMessage,
    operationType,
    path,
    authInfo: {
      userId: auth.currentUser?.uid ?? null,
      email: auth.currentUser?.email ?? null,
      emailVerified: auth.currentUser?.emailVerified ?? null,
      isAnonymous: auth.currentUser?.isAnonymous ?? null,
      tenantId: auth.currentUser?.tenantId ?? null,
    },
  };
  if (/permission|insufficient|unauthenticated/i.test(rawMessage)) {
    console.error('Firestore Error:', JSON.stringify(errInfo));
  }
  return rawMessage;
}

function classifyFirestoreError(error: unknown): {
  diagnosticCategory: FirestoreDiagnosticCategory;
  recoverable: boolean;
  recommendedAction: string;
  message: string;
} {
  const message = normalizeErrorMessage(error);
  const lower = message.toLowerCase();
  if (isFirestoreQuotaError(error)) {
    return {
      diagnosticCategory: 'database_write_failure',
      recoverable: false,
      recommendedAction:
        'Firestore daily free-tier quota limit reached. Quota resets tomorrow; local catalog data remains intact.',
      message,
    };
  }
  if (lower.includes('permission') || lower.includes('insufficient') || lower.includes('unauthenticated')) {
    return {
      diagnosticCategory: 'permission_failure',
      recoverable: true,
      recommendedAction: 'Ensure you are signed in with a verified Admin account and click Retry Cloud Sync.',
      message,
    };
  }
  if (
    lower.includes('unavailable') ||
    lower.includes('deadline-exceeded') ||
    lower.includes('aborted') ||
    lower.includes('offline') ||
    lower.includes('network') ||
    lower.includes('timeout')
  ) {
    return {
      diagnosticCategory: 'temporary_retryable',
      recoverable: true,
      recommendedAction: 'Transient network issue — click Retry Cloud Sync to retry automatically.',
      message,
    };
  }
  if (lower.includes('invalid-argument') || lower.includes('exceeds') || lower.includes('failed-precondition')) {
    return {
      diagnosticCategory: 'invalid_or_unsafe',
      recoverable: false,
      recommendedAction: 'Inspect document fields for schema bounds (ID/name/payload length) and reprocess.',
      message,
    };
  }
  return {
    diagnosticCategory: 'database_write_failure',
    recoverable: true,
    recommendedAction: 'Retry Cloud Sync; check browser console for full Firestore write trace if persistent.',
    message,
  };
}

async function withTransientFirestoreRetry<T>(fn: () => Promise<T>, maxAttempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (isFirestoreQuotaError(err)) {
        markCloudQuotaExhausted();
        throw err;
      }
      const classified = classifyFirestoreError(err);
      if (classified.diagnosticCategory !== 'temporary_retryable' || attempt === maxAttempts - 1) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 300 * 3 ** attempt));
    }
  }
  throw lastErr;
}

function sanitizeFirestoreId(raw: string, fallbackPrefix = 'id', maxLen = 128): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_\-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen);
  return cleaned || `${fallbackPrefix}-${Date.now()}`.slice(0, maxLen);
}

function normalizeErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error || 'Unknown Firestore error');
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

const PUBLISHED_CATALOG_CACHE_KEY = 'bsdatabase_published_catalog_cache_v1';
const CLOUD_CATALOG_SYNC_OPT_IN_KEY = 'bsdatabase_cloud_catalog_sync_enabled_v1';
const PUBLISHED_CATALOG_CACHE_TTL_MS = 30 * 60 * 1000;
const PUBLISHED_CATALOG_EMPTY_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const PUBLISHED_CATALOG_ENDPOINT = '/api/catalog/published';

interface PublishedCatalogCachePayload {
  fetchedAt: number;
  etag?: string;
  revision?: string;
  sets: ProductSet[];
  cards: BattleSpiritsCard[];
}

function getSafeLocalStorage(): Storage | null {
  try {
    return typeof localStorage !== 'undefined' && localStorage ? localStorage : null;
  } catch {
    return null;
  }
}

function readPublishedCatalogCache(): PublishedCatalogCachePayload | null {
  const storage = getSafeLocalStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(PUBLISHED_CATALOG_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PublishedCatalogCachePayload;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.fetchedAt !== 'number' ||
      !Number.isFinite(parsed.fetchedAt) ||
      parsed.fetchedAt < 0 ||
      !Array.isArray(parsed.sets) ||
      !Array.isArray(parsed.cards)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function hasValidCachedPublishedAdditions(cached: PublishedCatalogCachePayload | null): boolean {
  return Boolean(cached && (cached.sets.length > 0 || cached.cards.length > 0));
}

function writePublishedCatalogCache(
  sets: ProductSet[],
  cards: BattleSpiritsCard[],
  meta?: { etag?: string; revision?: string }
): void {
  const storage = getSafeLocalStorage();
  if (!storage) return;
  try {
    const payload: PublishedCatalogCachePayload = {
      fetchedAt: Date.now(),
      ...(meta?.etag ? { etag: meta.etag } : {}),
      ...(meta?.revision ? { revision: meta.revision } : {}),
      sets,
      cards,
    };
    storage.setItem(PUBLISHED_CATALOG_CACHE_KEY, JSON.stringify(payload));
  } catch {
    // ignore quota/storage errors
  }
}

export function markCloudCatalogAdditionsKnown(known: boolean): void {
  const storage = getSafeLocalStorage();
  if (!storage) return;
  try {
    if (known) {
      storage.setItem(CLOUD_CATALOG_SYNC_OPT_IN_KEY, '1');
    } else {
      storage.removeItem(CLOUD_CATALOG_SYNC_OPT_IN_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export function isCloudCatalogAutoSyncEnabled(options?: {
  envFlag?: unknown;
  search?: string;
  freezeOverride?: boolean;
}): boolean {
  if (isFirestoreCatalogSyncFrozen({ freezeOverride: options?.freezeOverride })) {
    return false;
  }

  const envVal =
    options?.envFlag !== undefined
      ? options.envFlag
      : typeof import.meta !== 'undefined' && import.meta.env
      ? import.meta.env.VITE_ENABLE_CLOUD_CATALOG_SYNC
      : undefined;
  if (String(envVal || '').trim().toLowerCase() === 'true') {
    return true;
  }

  try {
    const search =
      options?.search !== undefined
        ? options.search
        : typeof window !== 'undefined' && window.location
        ? window.location.search
        : '';
    if (search && new URLSearchParams(search).get('syncCloud') === '1') {
      return true;
    }
  } catch {
    // ignore malformed URL search string
  }

  const storage = getSafeLocalStorage();
  if (storage) {
    try {
      if (storage.getItem(CLOUD_CATALOG_SYNC_OPT_IN_KEY) === '1') {
        return true;
      }
    } catch {
      // ignore storage errors
    }
  }

  return hasValidCachedPublishedAdditions(readPublishedCatalogCache());
}

export function invalidatePublishedCatalogCache(): void {
  const storage = getSafeLocalStorage();
  if (!storage) return;
  try {
    storage.removeItem(PUBLISHED_CATALOG_CACHE_KEY);
  } catch {
    // ignore
  }
}

async function notifyServerPublishedCatalogInvalidation(params?: {
  upsertSets?: ProductSet[];
  upsertCards?: BattleSpiritsCard[];
  deleteSetCodes?: string[];
  deleteCardIds?: string[];
}): Promise<void> {
  if (isFirestoreCatalogSyncFrozen()) return;
  try {
    if (typeof fetch !== 'function' || typeof window === 'undefined') return;
    const currentUser = auth?.currentUser;
    if (!currentUser || typeof currentUser.getIdToken !== 'function') return;
    const idToken = await currentUser.getIdToken();
    await fetch('/api/admin/catalog/published-cache/invalidate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      },
      body: JSON.stringify(params || {}),
    });
  } catch {
    // non-fatal best-effort server cache sync
  }
}

function normalizeServerPublishedCard(raw: unknown): BattleSpiritsCard | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  if (typeof data.id === 'string' && typeof data.name === 'string') {
    return normalizeCardForCatalog(data as unknown as BattleSpiritsCard);
  }
  return null;
}

let inflightPublishedCatalogFetch: Promise<{
  sets: ProductSet[];
  cards: BattleSpiritsCard[];
}> | null = null;

export async function syncPublishedCatalogAdditionsOnStartup(options?: {
  envFlag?: unknown;
  search?: string;
  endpoint?: string;
  httpFetch?: typeof fetch;
  forceRefresh?: boolean;
  freezeOverride?: boolean;
}): Promise<{
  sets: ProductSet[];
  cards: BattleSpiritsCard[];
}> {
  const cached = readPublishedCatalogCache();
  if (isFirestoreCatalogSyncFrozen({ freezeOverride: options?.freezeOverride })) {
    return hasValidCachedPublishedAdditions(cached)
      ? { sets: cached!.sets, cards: cached!.cards }
      : { sets: [], cards: [] };
  }
  if (!options?.forceRefresh && !isCloudCatalogAutoSyncEnabled(options)) {
    return hasValidCachedPublishedAdditions(cached)
      ? { sets: cached!.sets, cards: cached!.cards }
      : { sets: [], cards: [] };
  }
  return fetchPublishedCatalogAdditions({
    forceRefresh: options?.forceRefresh,
    endpoint: options?.endpoint,
    httpFetch: options?.httpFetch,
    freezeOverride: options?.freezeOverride,
  });
}

export async function fetchPublishedCatalogAdditions(options?: {
  forceRefresh?: boolean;
  endpoint?: string;
  httpFetch?: typeof fetch;
  freezeOverride?: boolean;
  fetchImpl?: () => Promise<{
    sets: ProductSet[];
    cards: BattleSpiritsCard[];
    etag?: string;
    revision?: string;
  }>;
}): Promise<{
  sets: ProductSet[];
  cards: BattleSpiritsCard[];
}> {
  const cached = readPublishedCatalogCache();
  if (isFirestoreCatalogSyncFrozen({ freezeOverride: options?.freezeOverride })) {
    return hasValidCachedPublishedAdditions(cached)
      ? { sets: cached!.sets, cards: cached!.cards }
      : { sets: [], cards: [] };
  }
  if (isCloudQuotaCooldownActive() || isPublishedCatalogCooldownActive()) {
    return cached ? { sets: cached.sets, cards: cached.cards } : { sets: [], cards: [] };
  }
  const effectiveTtlMs = hasValidCachedPublishedAdditions(cached)
    ? PUBLISHED_CATALOG_CACHE_TTL_MS
    : PUBLISHED_CATALOG_EMPTY_CACHE_TTL_MS;
  if (
    !options?.forceRefresh &&
    cached &&
    Date.now() - cached.fetchedAt < effectiveTtlMs
  ) {
    return { sets: cached.sets, cards: cached.cards };
  }
  if (!options?.forceRefresh && !options?.fetchImpl && inflightPublishedCatalogFetch) {
    return inflightPublishedCatalogFetch;
  }

  const runFetch = async (): Promise<{
    sets: ProductSet[];
    cards: BattleSpiritsCard[];
  }> => {
    if (options?.fetchImpl) {
      try {
        const res = await options.fetchImpl();
        clearPublishedCatalogCooldown();
        if (res.sets.length > 0 || res.cards.length > 0) {
          markCloudCatalogAdditionsKnown(true);
        }
        writePublishedCatalogCache(res.sets, res.cards, {
          etag: res.etag,
          revision: res.revision,
        });
        return { sets: res.sets, cards: res.cards };
      } catch (err) {
        if (isFirestoreQuotaError(err)) {
          markCloudQuotaExhausted();
          markPublishedCatalogCooldown();
        }
        return cached ? { sets: cached.sets, cards: cached.cards } : { sets: [], cards: [] };
      }
    }

    const fetchFn = options?.httpFetch ?? (typeof fetch === 'function' ? fetch : null);
    if (!fetchFn) {
      return cached ? { sets: cached.sets, cards: cached.cards } : { sets: [], cards: [] };
    }

    try {
      const baseEndpoint = options?.endpoint || PUBLISHED_CATALOG_ENDPOINT;
      const url =
        !options?.forceRefresh && cached?.revision
          ? `${baseEndpoint}${baseEndpoint.includes('?') ? '&' : '?'}sinceRevision=${encodeURIComponent(
              cached.revision
            )}`
          : baseEndpoint;

      const headers: Record<string, string> = {
        Accept: 'application/json',
      };
      if (!options?.forceRefresh && cached?.etag) {
        headers['If-None-Match'] = cached.etag;
      }

      const res = await fetchFn(url, { headers });
      const headerCacheStatus = String(res.headers?.get?.('x-bsdatabase-catalog-cache') || '')
        .trim()
        .toUpperCase();

      if (res.status === 304 && cached) {
        clearPublishedCatalogCooldown();
        writePublishedCatalogCache(cached.sets, cached.cards, {
          etag: res.headers?.get?.('etag') || cached.etag,
          revision: cached.revision,
        });
        return { sets: cached.sets, cards: cached.cards };
      }

      if (!res.ok) {
        if (res.status === 429 || headerCacheStatus === 'COOLDOWN') {
          markPublishedCatalogCooldown();
        } else if (res.status >= 500 || headerCacheStatus === 'STALE') {
          markPublishedCatalogCooldown(TRANSIENT_PUBLISHED_CATALOG_BACKOFF_MS);
        }
        return cached ? { sets: cached.sets, cards: cached.cards } : { sets: [], cards: [] };
      }

      const payload = (await res.json()) as {
        unchanged?: boolean;
        sets?: ProductSet[];
        cards?: BattleSpiritsCard[];
        etag?: string;
        revision?: string;
        cacheStatus?: 'HIT' | 'MISS' | 'STALE' | 'COOLDOWN' | 'DELTA';
        stale?: boolean;
        quotaCooldownActive?: boolean;
      };

      const isCooldownResponse = Boolean(
        payload?.quotaCooldownActive ||
          payload?.cacheStatus === 'COOLDOWN' ||
          headerCacheStatus === 'COOLDOWN'
      );
      const isStaleResponse =
        !isCooldownResponse &&
        Boolean(
          payload?.stale ||
            payload?.cacheStatus === 'STALE' ||
            headerCacheStatus === 'STALE'
        );
      const isServerDegraded = isCooldownResponse || isStaleResponse;

      if (isCooldownResponse) {
        markPublishedCatalogCooldown();
      } else if (isStaleResponse) {
        markPublishedCatalogCooldown(TRANSIENT_PUBLISHED_CATALOG_BACKOFF_MS);
      } else {
        clearPublishedCatalogCooldown();
      }

      if (payload?.unchanged) {
        if (cached) {
          if (!isServerDegraded) {
            writePublishedCatalogCache(cached.sets, cached.cards, {
              etag: payload.etag || res.headers?.get?.('etag') || cached.etag,
              revision: payload.revision || cached.revision,
            });
          }
          return { sets: cached.sets, cards: cached.cards };
        }
        return { sets: [], cards: [] };
      }

      if ((!Array.isArray(payload?.sets) || !Array.isArray(payload?.cards)) && cached) {
        return { sets: cached.sets, cards: cached.cards };
      }

      const sets: ProductSet[] = Array.isArray(payload?.sets)
        ? payload.sets.map((s) => ({
            ...s,
            formats: normalizeValidFormats(s.formats),
            colors: Array.isArray(s.colors)
              ? (s.colors.filter((c) => VALID_COLORS.includes(c)) as CardColor[])
              : [],
          }))
        : [];

      const cards: BattleSpiritsCard[] = [];
      if (Array.isArray(payload?.cards)) {
        for (const rawCard of payload.cards) {
          const normalized = normalizeServerPublishedCard(rawCard);
          if (normalized) cards.push(normalized);
        }
      }

      // Preserve any existing valid localStorage catalog whenever the server response is
      // stale, in quota cooldown, or an empty fallback — never overwrite valid cached data
      // or poison first-time localStorage with empty arrays from transient server failures.
      if (isServerDegraded) {
        if (hasValidCachedPublishedAdditions(cached)) {
          return { sets: cached!.sets, cards: cached!.cards };
        }
        return { sets, cards };
      }

      markCloudCatalogAdditionsKnown(sets.length > 0 || cards.length > 0);
      writePublishedCatalogCache(sets, cards, {
        etag: payload?.etag || res.headers?.get?.('etag') || undefined,
        revision: payload?.revision,
      });
      return { sets, cards };
    } catch (err) {
      if (isFirestoreQuotaError(err)) {
        markCloudQuotaExhausted();
        markPublishedCatalogCooldown();
      }
      return cached ? { sets: cached.sets, cards: cached.cards } : { sets: [], cards: [] };
    }
  };

  if (!options?.forceRefresh && !options?.fetchImpl) {
    const task = runFetch().finally(() => {
      if (inflightPublishedCatalogFetch === task) {
        inflightPublishedCatalogFetch = null;
      }
    });
    inflightPublishedCatalogFetch = task;
    return task;
  }

  return runFetch();
}

function utf8ByteLength(str: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(str).length;
  }
  return str.length;
}

function buildCompactCardPayloadJson(card: BattleSpiritsCard, safeId: string): string {
  const baseCard: BattleSpiritsCard = {
    ...card,
    id: safeId,
    effects: (card.effects || []).slice(0, 12),
    rulings: (card.rulings || []).slice(0, 6),
  };
  let json = JSON.stringify(baseCard);
  if (utf8ByteLength(json) <= 19800) return json;

  json = JSON.stringify({
    ...baseCard,
    rulings: [],
    galleryImages: [],
    flavorText: (baseCard.flavorText || '').slice(0, 300),
    effects: (baseCard.effects || []).slice(0, 6),
  });
  if (utf8ByteLength(json) <= 19800) return json;

  json = JSON.stringify({
    ...baseCard,
    rulings: [],
    galleryImages: [],
    flavorText: '',
    effects: [],
  });
  return utf8ByteLength(json) <= 19800 ? json : '';
}

const TARGETED_LOOKUP_CHUNK_SIZE = 30;

export interface CatalogCloudSyncSessionCache {
  checkedSetCodes: Set<string>;
  existingSetsById: Map<string, Record<string, unknown>>;
  checkedCardIds: Set<string>;
  existingCardsById: Map<string, Record<string, unknown>>;
}

export function createCatalogCloudSyncSessionCache(): CatalogCloudSyncSessionCache {
  return {
    checkedSetCodes: new Set<string>(),
    existingSetsById: new Map<string, Record<string, unknown>>(),
    checkedCardIds: new Set<string>(),
    existingCardsById: new Map<string, Record<string, unknown>>(),
  };
}

export interface PublishCatalogFirestoreWriteOp {
  type: 'set' | 'update';
  collectionName: 'catalogSets' | 'catalogCards';
  id: string;
  payload: Record<string, unknown>;
}

export interface PublishCatalogFirestoreAdapter {
  fetchByIds: (
    collectionName: 'catalogSets' | 'catalogCards',
    ids: string[]
  ) => Promise<{
    found: Map<string, Record<string, unknown>>;
    readOperations: number;
  }>;
  commitWriteBatch: (ops: PublishCatalogFirestoreWriteOp[]) => Promise<void>;
  writeSingleWithExistenceCheck?: (op: {
    collectionName: 'catalogSets' | 'catalogCards';
    id: string;
    payload: Record<string, unknown>;
    knownExisting?: boolean;
  }) => Promise<'created' | 'updated'>;
}

function createLivePublishCatalogFirestoreAdapter(): PublishCatalogFirestoreAdapter {
  return {
    fetchByIds: async (collectionName, ids) => {
      const found = new Map<string, Record<string, unknown>>();
      let readOperations = 0;
      for (let i = 0; i < ids.length; i += TARGETED_LOOKUP_CHUNK_SIZE) {
        const chunk = ids.slice(i, i + TARGETED_LOOKUP_CHUNK_SIZE);
        if (chunk.length === 0) continue;
        const snap = await withTransientFirestoreRetry(() =>
          getDocs(query(collection(db, collectionName), where(documentId(), 'in', chunk)))
        );
        readOperations += Math.max(1, snap.size);
        for (const d of snap.docs) {
          found.set(d.id, d.data() as Record<string, unknown>);
        }
      }
      return { found, readOperations };
    },
    commitWriteBatch: async (ops) => {
      const batch = writeBatch(db);
      for (const op of ops) {
        const ref = doc(db, op.collectionName, op.id);
        if (op.type === 'update') {
          batch.update(ref, {
            ...op.payload,
            updatedAt: serverTimestamp(),
          });
        } else {
          batch.set(ref, {
            ...op.payload,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
      }
      await withTransientFirestoreRetry(() => guardFirestoreWrite(() => batch.commit()));
    },
    writeSingleWithExistenceCheck: async ({ collectionName, id, payload, knownExisting }) => {
      const ref = doc(db, collectionName, id);
      let didUpdate = false;
      await withTransientFirestoreRetry(async () => {
        const exists =
          knownExisting !== undefined ? knownExisting : (await getDoc(ref)).exists();
        if (exists) {
          didUpdate = true;
          await guardFirestoreWrite(() =>
            updateDoc(ref, {
              ...payload,
              updatedAt: serverTimestamp(),
            })
          );
        } else {
          didUpdate = false;
          await guardFirestoreWrite(() =>
            setDoc(ref, {
              ...payload,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            })
          );
        }
      });
      return didUpdate ? 'updated' : 'created';
    },
  };
}

function normalizeIdentityText(value: unknown): string {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function isGenericOrMissingCardNumber(rawNumber: string): boolean {
  const upper = rawNumber.trim().toUpperCase();
  return !upper || upper === 'WIKI';
}

function hasCardIdentityCollision(
  existingCard: Record<string, unknown>,
  incomingCard: {
    safeId: string;
    rawCardNumber: string;
    cardNumber: string;
    name: string;
    payloadJson: string;
  }
): boolean {
  const existingNum = String(existingCard.cardNumber || '').trim().toUpperCase();
  const incomingNum = String(incomingCard.rawCardNumber || '').trim().toUpperCase();
  const existingGeneric = isGenericOrMissingCardNumber(existingNum);
  const incomingGeneric = isGenericOrMissingCardNumber(incomingNum);

  if (!existingGeneric && !incomingGeneric) {
    return existingNum !== incomingNum;
  }

  const existingPayload = String(existingCard.payloadJson || '');
  if (existingPayload && incomingCard.payloadJson && existingPayload === incomingCard.payloadJson) {
    return false;
  }

  const existingName = normalizeIdentityText(existingCard.name);
  const incomingName = normalizeIdentityText(incomingCard.name);
  if (existingName && incomingName && existingName === incomingName) {
    return false;
  }

  // Fail closed when cardNumber / identity cannot be conclusively verified
  return true;
}

function hasIntraBatchCardIdentityCollision(
  first: {
    safeId: string;
    rawCardNumber: string;
    name: string;
    setCode: string;
    payloadJson: string;
  },
  incoming: {
    safeId: string;
    rawCardNumber: string;
    name: string;
    setCode: string;
    payloadJson: string;
  }
): boolean {
  const firstNum = first.rawCardNumber.trim().toUpperCase();
  const incomingNum = incoming.rawCardNumber.trim().toUpperCase();
  const firstGeneric = isGenericOrMissingCardNumber(firstNum);
  const incomingGeneric = isGenericOrMissingCardNumber(incomingNum);

  if (!firstGeneric && !incomingGeneric) {
    if (firstNum !== incomingNum) return true;
    const firstName = normalizeIdentityText(first.name);
    const incomingName = normalizeIdentityText(incoming.name);
    if (firstName && incomingName && firstName !== incomingName) return true;
    return false;
  }

  if (first.payloadJson && incoming.payloadJson && first.payloadJson === incoming.payloadJson) {
    return false;
  }

  const firstName = normalizeIdentityText(first.name);
  const incomingName = normalizeIdentityText(incoming.name);
  const firstSet = String(first.setCode || '').trim().toUpperCase();
  const incomingSet = String(incoming.setCode || '').trim().toUpperCase();
  if (firstName && incomingName && firstName === incomingName && firstSet === incomingSet) {
    return false;
  }

  // Fail closed when duplicate normalized IDs have missing or ambiguous cardNumber identity
  return true;
}

export interface PublishCatalogOptions {
  sessionCache?: CatalogCloudSyncSessionCache;
  skipExistingOverwrite?: boolean;
  backupId?: string;
  backupSha256?: string;
  expectedBackupScope?: CatalogBackupScope;
  verifiedBackupBundle?: CatalogBackupBundle;
  idbPersisted?: boolean;
  roundIndex?: number;
  previousBatchId?: string;
  projectId?: string;
  databaseId?: string;
  /** Optional full baseline card list used to validate ProductSet.featuredCardId resolution on incremental publishes. */
  existingCatalogCards?: readonly BattleSpiritsCard[];
  adapter?: PublishCatalogFirestoreAdapter;
  invalidateServerCache?: (payload: {
    upsertSets: ProductSet[];
    upsertCards: BattleSpiritsCard[];
  }) => Promise<void> | void;
}

export async function publishCatalogAdditionsToFirestore(
  adminUid: string,
  sets: Array<
    ProductSet & {
      wikiTitle?: string;
      sources?: string[];
      scanStatus?: string;
      discoveredCount?: number;
      existingCount?: number;
      missingCount?: number;
      lastScanAt?: string | null;
    }
  >,
  cards: BattleSpiritsCard[],
  options?: PublishCatalogOptions
): Promise<PublishCatalogResult> {
  if (isFirestoreCatalogSyncFrozen()) {
    throw new Error(FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE);
  }
  const rawAdminUid = String(adminUid || '').trim();
  if (!rawAdminUid || rawAdminUid === 'system' || !isValidCatalogDocId(rawAdminUid)) {
    throw new Error(
      'Cloud sync refused: valid authenticated administrator UID is required.'
    );
  }
  if (options?.idbPersisted === false) {
    throw new Error(
      'Cloud sync refused: pre-sync backup failed IndexedDB persistence — rollback readiness is blocked.'
    );
  }
  const cleanBackupId = String(options?.backupId || '').trim();
  const cleanBackupSha = String(options?.backupSha256 || '').trim().toLowerCase();
  if (!cleanBackupId || !isValidCatalogDocId(cleanBackupId) || !/^[a-f0-9]{64}$/i.test(cleanBackupSha)) {
    throw new Error(
      'Cloud sync refused: verified pre-sync backupId and 64-character SHA-256 backupSha256 are required.'
    );
  }
  const expectedProjectId =
    options?.projectId || firebaseConfig.projectId || 'totemic-day-3xq1s';
  const expectedDatabaseId =
    options?.databaseId ||
    firebaseConfig.firestoreDatabaseId ||
    'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0';

  if (options?.verifiedBackupBundle) {
    const verification = await verifyCatalogBackupBundle(options.verifiedBackupBundle, {
      expectedProjectId,
      expectedDatabaseId,
      expectedSource: 'firestore',
    });
    if (!verification.valid) {
      throw new Error(
        `Cloud sync refused: Firestore backup "${cleanBackupId}" failed verification (${verification.errors.join(
          '; '
        )}).`
      );
    }
    if (
      options.verifiedBackupBundle.backupId !== cleanBackupId ||
      options.verifiedBackupBundle.manifest?.payloadSha256?.toLowerCase() !== cleanBackupSha
    ) {
      throw new Error(
        'Cloud sync refused: provided backupId/backupSha256 does not match verified Firestore backup bundle.'
      );
    }
  }

  const effectiveBackupScope: CatalogBackupScope | undefined =
    options?.expectedBackupScope ??
    (options?.verifiedBackupBundle?.backupMode === 'targeted'
      ? options.verifiedBackupBundle.scope
      : undefined);

  const isVerifiedFullBundle =
    Boolean(options?.verifiedBackupBundle) &&
    (options?.verifiedBackupBundle?.backupMode ?? 'full') === 'full';

  if (!effectiveBackupScope && !isVerifiedFullBundle) {
    throw new Error(
      'Cloud sync refused: signed targeted expectedBackupScope (or a verified full Firestore backup bundle) is required.'
    );
  }
  if (
    effectiveBackupScope &&
    (!Array.isArray(effectiveBackupScope.inspectedSetIds) ||
      !Array.isArray(effectiveBackupScope.inspectedCardIds))
  ) {
    throw new Error(
      'Cloud sync refused: expectedBackupScope must contain valid inspectedSetIds and inspectedCardIds arrays.'
    );
  }

  // P6.7.24.16: Fail-closed safeguard validation of the COMPLETE card & ProductSet payload
  // strictly BEFORE any Firestore lookup or writeBatch/setDoc/updateDoc call.
  // Intra-batch ID collisions continue to be isolated fail-closed via hasIntraBatchCardIdentityCollision.
  const payloadSafeguardErrors: SafeguardIssue[] = [];
  for (const c of cards) {
    const targetId = String(c?.id || c?.cardNumber || 'unknown');

    if (Array.isArray(c.associatedSetCodes)) {
      const upper = c.associatedSetCodes.map((s) => String(s || '').trim().toUpperCase());
      if (new Set(upper).size !== upper.length) {
        payloadSafeguardErrors.push({
          code: 'DUPLICATE_REPRINT_ASSOCIATION',
          target: targetId,
          message: `Duplicate values in associatedSetCodes: [${c.associatedSetCodes.join(', ')}].`,
        });
      }
    }

    const honesty = validateVerificationHonesty(c);
    for (const err of honesty.errors) {
      if (
        err.code === 'COMPLETION_CONTRADICTS_UNAVAILABLE' &&
        isAuthorizedLegacyCompleteUnavailable(c)
      ) {
        continue;
      }
      if (
        err.code === 'ILLUSTRATOR_STATUS_CONTRADICTION' &&
        isAuthorizedLegacyPb39Illustrator(c)
      ) {
        continue;
      }
      payloadSafeguardErrors.push(err);
    }

    const prov = validateTranslationProvenance(c);
    for (const err of prov.errors) {
      // Allow unhydrated synthetic fixtures only when no effectSource is set and no community URL is present,
      // while strictly blocking all false claims, language mismatches, overwrites, and empty display names.
      if (
        (err.code === 'MISSING_EFFECT_LANGUAGE' || err.code === 'MISSING_EFFECT_PROVENANCE') &&
        !c.isWikiLoaded &&
        !c.effectSource &&
        !c.wikiUrl
      ) {
        continue;
      }
      payloadSafeguardErrors.push(err);
    }
  }

  const validationCatalogMap = new Map<string, BattleSpiritsCard>();
  for (const c of options?.existingCatalogCards || []) {
    validationCatalogMap.set(c.id, c);
  }
  for (const c of cards) {
    if (!validationCatalogMap.has(c.id)) {
      validationCatalogMap.set(c.id, c);
    }
  }
  const validationCatalog = Array.from(validationCatalogMap.values());
  for (const s of sets) {
    const setRes = validateProductSetMetadata(s, validationCatalog, {
      isLegacyPlaceholder: !s.featuredCardId && !s.jpName,
    });
    for (const err of setRes.errors) {
      // On incremental publishes without existingCatalogCards, featuredCardId may already exist in Firestore
      // rather than inside this delta batch; still reject duplicate matches inside the batch and all other errors.
      if (
        err.code === 'FEATURED_CARD_INVALID' &&
        !options?.existingCatalogCards &&
        /resolved to 0 records/.test(err.message)
      ) {
        continue;
      }
      payloadSafeguardErrors.push(err);
    }
  }

  if (payloadSafeguardErrors.length > 0) {
    throw new ImportSafeguardError('publishCatalogAdditionsToFirestore', payloadSafeguardErrors);
  }

  const safeAdminUid = sanitizeFirestoreId(rawAdminUid, 'admin');
  let pushedSets = 0;
  let pushedCards = 0;
  let skippedUnchangedSets = 0;
  let skippedUnchangedCards = 0;
  let readOperations = 0;
  const skippedExistingSetCodes: string[] = [];
  const skippedExistingCardIds: string[] = [];
  const collisionCardIds: string[] = [];
  const collisionCardIdSet = new Set<string>();
  const failedSets: PublishCatalogResult['failedSets'] = [];
  const failedCards: PublishCatalogResult['failedCards'] = [];
  const failures: FirestoreSyncFailureDetail[] = [];
  const createdSetCodes: string[] = [];
  const updatedSetCodes: string[] = [];
  const createdCardIds: string[] = [];
  const updatedCardIds: string[] = [];
  const postImportSetHashes: Record<string, string> = {};
  const postImportCardHashes: Record<string, string> = {};
  const committedSets: ProductSet[] = [];
  const committedCards: BattleSpiritsCard[] = [];

  const recordCardCollision = (
    safeId: string,
    reason: string,
    recommendedAction = 'Preserved existing or primary catalog record to prevent accidental overwrite. Resolve ID collision before retrying.'
  ) => {
    if (!collisionCardIdSet.has(safeId)) {
      collisionCardIdSet.add(safeId);
      collisionCardIds.push(safeId);
    }
    failedCards.push({
      cardId: safeId,
      error: reason,
      diagnosticCategory: 'invalid_or_unsafe',
      recoverable: false,
      recommendedAction,
    });
    failures.push({
      id: safeId,
      entityType: 'card',
      error: reason,
      diagnosticCategory: 'invalid_or_unsafe',
      recoverable: false,
      recommendedAction,
    });
  };

  const adapter = options?.adapter ?? createLivePublishCatalogFirestoreAdapter();
  const session = options?.sessionCache ?? createCatalogCloudSyncSessionCache();
  const skipExistingOverwrite = Boolean(options?.skipExistingOverwrite);

  // Deduplicate incoming sets & cards using canonical case-normalized document IDs
  const preparedSets: Array<{
    safeCode: string;
    altLookupCodes: string[];
    sourceSet: ProductSet;
    basePayload: Record<string, unknown>;
    intraBatchConflict?: string;
  }> = [];
  const seenSetsByCode = new Map<string, (typeof preparedSets)[number]>();
  for (const s of sets) {
    const rawTrimmedCode = String(s.setCode || '').trim();
    const safeCode = sanitizeCatalogSetCodeId(rawTrimmedCode, 'set', 48);
    const existingPreparedSet = seenSetsByCode.get(safeCode);
    if (existingPreparedSet) {
      const firstName = normalizeIdentityText(existingPreparedSet.basePayload.name);
      const nextName = normalizeIdentityText(s.name || safeCode);
      const altLookupCode =
        isValidCatalogDocId(rawTrimmedCode) && rawTrimmedCode !== safeCode ? rawTrimmedCode : null;
      if (altLookupCode && !existingPreparedSet.altLookupCodes.includes(altLookupCode)) {
        existingPreparedSet.altLookupCodes.push(altLookupCode);
      }
      if (firstName && nextName && firstName !== nextName) {
        const msg = `Intra-batch setCode collision on canonical ID ${safeCode}: "${String(
          existingPreparedSet.basePayload.name
        )}" conflicts with "${String(s.name || rawTrimmedCode)}".`;
        existingPreparedSet.intraBatchConflict = msg;
        failedSets.push({
          setCode: safeCode,
          error: msg,
          diagnosticCategory: 'invalid_or_unsafe',
          recoverable: false,
          recommendedAction: 'Ensure distinct setCode values before publishing.',
        });
        failures.push({
          id: safeCode,
          entityType: 'set',
          error: msg,
          diagnosticCategory: 'invalid_or_unsafe',
          recoverable: false,
          recommendedAction: 'Ensure distinct setCode values before publishing.',
        });
      }
      continue;
    }

    const formats = normalizeValidFormats(s.formats);
    const colors = (s.colors || [])
      .filter((c) => VALID_COLORS.includes(c))
      .slice(0, 6)
      .map((c) => String(c).slice(0, 20));
    const sources = (s.sources && s.sources.length > 0 ? s.sources : ['CatalogSync'])
      .slice(0, 12)
      .map((src) => String(src || 'CatalogSync').slice(0, 120) || 'CatalogSync');
    const safeCategory = VALID_SET_CATEGORIES.has(String(s.category || ''))
      ? String(s.category)
      : 'Supplementary';

    const basePayload: Record<string, unknown> = {
      setCode: safeCode,
      wikiTitle: String(s.wikiTitle || s.name || safeCode).slice(0, 200) || safeCode,
      name: String(s.name || safeCode).slice(0, 200) || safeCode,
      jpName: String(s.jpName || '').slice(0, 200),
      category: safeCategory,
      productType: String(s.productType || 'Set').slice(0, 60) || 'Set',
      releaseDate: String(s.releaseDate || '').slice(0, 80),
      formats,
      blockLabel: String(s.blockLabel || 'Wiki').slice(0, 80),
      tagline: String(s.tagline || '').slice(0, 500),
      featuredCardId: String(s.featuredCardId || '').slice(0, 128),
      colors,
      totalCardsInSet: Math.max(0, Math.round(Number(s.totalCardsInSet) || 0)),
      wikiUrl: String(s.wikiUrl || '').slice(0, 500),
      sources,
      isNumberOnly: Boolean(s.isNumberOnly),
      scanStatus: ['pending', 'scanning', 'completed', 'failed'].includes(String(s.scanStatus))
        ? String(s.scanStatus)
        : 'completed',
      discoveredCount: Math.max(0, Math.round(Number(s.discoveredCount) || 0)),
      existingCount: Math.max(0, Math.round(Number(s.existingCount) || 0)),
      missingCount: Math.max(0, Math.round(Number(s.missingCount) || 0)),
      lastScanAt: String(s.lastScanAt || new Date().toISOString()).slice(0, 40),
      isPublished: true,
      updatedByUid: safeAdminUid,
    };

    const altLookupCodes =
      isValidCatalogDocId(rawTrimmedCode) && rawTrimmedCode !== safeCode ? [rawTrimmedCode] : [];
    const preparedSet = { safeCode, altLookupCodes, sourceSet: s, basePayload };
    seenSetsByCode.set(safeCode, preparedSet);
    preparedSets.push(preparedSet);
  }

  const preparedCards: Array<{
    safeId: string;
    altLookupIds: string[];
    rawCardNumber: string;
    sourceCard: BattleSpiritsCard;
    basePayload: Record<string, unknown>;
    payloadJson: string;
    intraBatchConflict?: string;
  }> = [];
  const seenCardsBySafeId = new Map<string, (typeof preparedCards)[number]>();
  for (const c of cards) {
    const rawTrimmedId = String(c.id || '').trim();
    const rawCardNumber = String(c.cardNumber || '').trim();
    const rawSetCode = String(c.setCode || 'WIKI').trim();
    const fallbackSeed = `${rawSetCode || 'card'}-${rawCardNumber || 'unknown'}`;
    const safeId = sanitizeCatalogDocumentId(rawTrimmedId || fallbackSeed, fallbackSeed, 128);
    const altLookupId =
      isValidCatalogDocId(rawTrimmedId) && rawTrimmedId !== safeId ? rawTrimmedId : null;

    const primaryColor: CardColor = VALID_COLORS.includes(c.color) ? c.color : 'Red';
    const secondaryColor: CardColor | '' =
      c.secondaryColor && VALID_COLORS.includes(c.secondaryColor) ? c.secondaryColor : '';
    const colors = (c.colors && c.colors.length > 0 ? c.colors : [primaryColor])
      .filter((col) => VALID_COLORS.includes(col))
      .slice(0, 6);
    const formats = normalizeValidFormats(c.formats);
    const cardType: CardType = VALID_TYPES.includes(c.type) ? c.type : 'Spirit';
    const payloadJson = buildCompactCardPayloadJson(c, safeId);
    const resolvedName = String(c.name || c.jpName || safeId).slice(0, 200) || safeId;

    const existingPrepared = seenCardsBySafeId.get(safeId);
    if (existingPrepared) {
      if (altLookupId && !existingPrepared.altLookupIds.includes(altLookupId)) {
        existingPrepared.altLookupIds.push(altLookupId);
      }
      if (
        hasIntraBatchCardIdentityCollision(
          {
            safeId: existingPrepared.safeId,
            rawCardNumber: existingPrepared.rawCardNumber,
            name: String(existingPrepared.basePayload.name || ''),
            setCode: String(existingPrepared.basePayload.setCode || ''),
            payloadJson: existingPrepared.payloadJson,
          },
          {
            safeId,
            rawCardNumber,
            name: resolvedName,
            setCode: rawSetCode || 'WIKI',
            payloadJson,
          }
        )
      ) {
        const msg = `Intra-batch ID collision on canonical ID ${safeId}: "${
          existingPrepared.rawCardNumber || String(existingPrepared.basePayload.cardNumber || 'unknown')
        }" conflicts with incoming cardNumber "${rawCardNumber || 'missing'}".`;
        existingPrepared.intraBatchConflict = msg;
        recordCardCollision(safeId, msg);
      }
      continue;
    }

    const basePayload: Record<string, unknown> = {
      id: safeId,
      cardNumber: (rawCardNumber || safeId).slice(0, 64) || safeId,
      name: resolvedName,
      jpName: String(c.jpName || '').slice(0, 200),
      color: primaryColor,
      secondaryColor,
      colors: colors.length > 0 ? colors : [primaryColor],
      type: cardType,
      subtypeLabel: String(c.subtypeLabel || '').slice(0, 80),
      rarity: String(c.rarity || 'C').slice(0, 16) || 'C',
      setCode: (rawSetCode || 'WIKI').slice(0, 64) || 'WIKI',
      setName: String(c.setName || '').slice(0, 200),
      formats,
      blockIcon: String(c.blockIcon || 'Wiki').slice(0, 64),
      restriction: String(c.restriction || 'Unlimited').slice(0, 32),
      isRevival: Boolean(c.isRevival),
      isToken: Boolean(c.isToken),
      cost: Math.max(0, Math.min(99, Math.round(Number(c.cost) || 0))),
      payloadJson,
      sourceTag: String(c.wikiTitle || c.setCode || 'wiki-sync').slice(0, 120),
      missingArtwork:
        !c.artworkVerified &&
        (!c.artworkImage ||
          isPlaceholderArtworkUrl(c.artworkImage) ||
          c.artworkStatus === 'broken' ||
          c.artworkStatus === 'unavailable' ||
          c.artworkStatus === 'missing') &&
        (!c.galleryImages || c.galleryImages.length === 0),
      isPublished: true,
      importedByUid: safeAdminUid,
    };

    const preparedCard = {
      safeId,
      altLookupIds: altLookupId ? [altLookupId] : [],
      rawCardNumber,
      sourceCard: c,
      basePayload,
      payloadJson,
    };
    seenCardsBySafeId.set(safeId, preparedCard);
    preparedCards.push(preparedCard);
  }

  if (effectiveBackupScope) {
    const scopedSetIds = new Set(effectiveBackupScope.inspectedSetIds || []);
    const scopedCardIds = new Set(effectiveBackupScope.inspectedCardIds || []);
    const outOfScopeSets = preparedSets
      .map((s) => s.safeCode)
      .filter((code) => !scopedSetIds.has(code));
    const outOfScopeCards = preparedCards
      .map((c) => c.safeId)
      .filter((id) => !scopedCardIds.has(id));
    if (outOfScopeSets.length > 0 || outOfScopeCards.length > 0) {
      const sample = [
        ...outOfScopeSets.map((s) => `set:${s}`),
        ...outOfScopeCards.map((c) => `card:${c}`),
      ];
      throw new Error(
        `Cloud sync refused: ${sample.length} target document(s) fall outside the active targeted backup scope (${sample
          .slice(0, 5)
          .join(', ')}). Create a fresh targeted backup covering the current scope first.`
      );
    }
  }

  let quotaHit = isCloudWriteCooldownActive() || isCloudQuotaCooldownActive();
  let setLookupFailed = false;
  let cardLookupFailed = false;

  // Targeted lookup ONLY for incoming setCodes (plus any non-canonical case variants) not already verified in this session cache
  const uncheckedSetLookupIds = Array.from(
    new Set(
      preparedSets.flatMap((s) =>
        [s.safeCode, ...s.altLookupCodes].filter((code) => !session.checkedSetCodes.has(code))
      )
    )
  );
  if (uncheckedSetLookupIds.length > 0 && !quotaHit) {
    try {
      const res = await adapter.fetchByIds('catalogSets', uncheckedSetLookupIds);
      readOperations += res.readOperations;
      for (const code of uncheckedSetLookupIds) {
        session.checkedSetCodes.add(code);
        const existing = res.found.get(code);
        if (existing) session.existingSetsById.set(code, existing);
      }
      for (const s of preparedSets) {
        if (!session.existingSetsById.has(s.safeCode)) {
          for (const altCode of s.altLookupCodes) {
            const altExisting = res.found.get(altCode) ?? session.existingSetsById.get(altCode);
            if (altExisting) {
              session.existingSetsById.set(s.safeCode, altExisting);
              break;
            }
          }
        }
      }
    } catch (err) {
      setLookupFailed = true;
      if (isFirestoreQuotaError(err)) {
        markCloudQuotaExhausted();
        quotaHit = true;
      } else {
        logStructuredFirestoreError(err, OperationType.LIST, 'catalogSets');
      }
      const info = classifyFirestoreError(err);
      for (const s of preparedSets) {
        if (!session.checkedSetCodes.has(s.safeCode)) {
          failedSets.push({
            setCode: s.safeCode,
            error: info.message,
            diagnosticCategory: info.diagnosticCategory,
            recoverable: info.recoverable,
            recommendedAction: info.recommendedAction,
          });
        }
      }
      failures.push({
        id: uncheckedSetLookupIds[0] || 'catalogSets',
        entityType: 'set',
        error: info.message,
        diagnosticCategory: info.diagnosticCategory,
        recoverable: info.recoverable,
        recommendedAction: info.recommendedAction,
      });
    }
  }

  // Targeted lookup ONLY for incoming cardIds (plus any un-normalized case-variant IDs) not already verified in this session cache
  const uncheckedCardLookupIds = Array.from(
    new Set(
      preparedCards.flatMap((c) =>
        [c.safeId, ...c.altLookupIds].filter((id) => !session.checkedCardIds.has(id))
      )
    )
  );
  if (uncheckedCardLookupIds.length > 0 && !quotaHit) {
    try {
      const res = await adapter.fetchByIds('catalogCards', uncheckedCardLookupIds);
      readOperations += res.readOperations;
      for (const id of uncheckedCardLookupIds) {
        session.checkedCardIds.add(id);
        const existing = res.found.get(id);
        if (existing) session.existingCardsById.set(id, existing);
      }
      for (const c of preparedCards) {
        if (!session.existingCardsById.has(c.safeId)) {
          for (const altId of c.altLookupIds) {
            const altExisting = res.found.get(altId) ?? session.existingCardsById.get(altId);
            if (altExisting) {
              session.existingCardsById.set(c.safeId, altExisting);
              break;
            }
          }
        }
      }
    } catch (err) {
      cardLookupFailed = true;
      if (isFirestoreQuotaError(err)) {
        markCloudQuotaExhausted();
        quotaHit = true;
      } else {
        logStructuredFirestoreError(err, OperationType.LIST, 'catalogCards');
      }
      const info = classifyFirestoreError(err);
      for (const c of preparedCards) {
        if (!session.checkedCardIds.has(c.safeId)) {
          failedCards.push({
            cardId: c.safeId,
            error: info.message,
            diagnosticCategory: info.diagnosticCategory,
            recoverable: info.recoverable,
            recommendedAction: info.recommendedAction,
          });
        }
      }
      failures.push({
        id: uncheckedCardLookupIds[0] || 'catalogCards',
        entityType: 'card',
        error: info.message,
        diagnosticCategory: info.diagnosticCategory,
        recoverable: info.recoverable,
        recommendedAction: info.recommendedAction,
      });
    }
  }

  const setEntries: Array<{
    safeCode: string;
    sourceSet: ProductSet;
    basePayload: Record<string, unknown>;
    existingPreMerge: Record<string, unknown> | null;
    existsInCloud: boolean;
  }> = [];
  if (!setLookupFailed) {
    for (const entry of preparedSets) {
      if (!session.checkedSetCodes.has(entry.safeCode)) {
        if (quotaHit) {
          const msg = 'Firestore daily free-tier quota cooldown active.';
          failedSets.push({
            setCode: entry.safeCode,
            error: msg,
            diagnosticCategory: 'database_write_failure',
            recoverable: false,
          });
        }
        continue;
      }
      const existingSet = session.existingSetsById.get(entry.safeCode);
      if (existingSet) {
        if (skipExistingOverwrite) {
          skippedExistingSetCodes.push(entry.safeCode);
          continue;
        }
        const unchanged =
          String(existingSet.name || '') === String(entry.basePayload.name) &&
          String(existingSet.jpName || '') === String(entry.basePayload.jpName) &&
          String(existingSet.category || '') === String(entry.basePayload.category) &&
          String(existingSet.productType || '') === String(entry.basePayload.productType) &&
          String(existingSet.releaseDate || '') === String(entry.basePayload.releaseDate) &&
          JSON.stringify(existingSet.formats || []) === JSON.stringify(entry.basePayload.formats) &&
          JSON.stringify(existingSet.colors || []) === JSON.stringify(entry.basePayload.colors) &&
          Number(existingSet.totalCardsInSet || 0) === Number(entry.basePayload.totalCardsInSet) &&
          Number(existingSet.discoveredCount || 0) === Number(entry.basePayload.discoveredCount) &&
          Boolean(existingSet.isPublished) === true;
        if (unchanged) {
          skippedUnchangedSets++;
          continue;
        }
      } else if (entry.intraBatchConflict) {
        // Conflicting new sets sharing canonical setCode: refuse blind creation
        continue;
      }
      setEntries.push({
        ...entry,
        existingPreMerge: existingSet ? structuredClone(existingSet) : null,
        existsInCloud: Boolean(existingSet),
      });
    }
  }

  const cardEntries: Array<{
    safeId: string;
    sourceCard: BattleSpiritsCard;
    basePayload: Record<string, unknown>;
    existingPreMerge: Record<string, unknown> | null;
    existsInCloud: boolean;
  }> = [];
  if (!cardLookupFailed) {
    for (const entry of preparedCards) {
      if (!session.checkedCardIds.has(entry.safeId)) {
        if (quotaHit) {
          const msg = 'Firestore daily free-tier quota cooldown active.';
          failedCards.push({
            cardId: entry.safeId,
            error: msg,
            diagnosticCategory: 'database_write_failure',
            recoverable: false,
          });
        }
        continue;
      }
      const existingCard = session.existingCardsById.get(entry.safeId);
      if (existingCard) {
        if (
          hasCardIdentityCollision(existingCard, {
            safeId: entry.safeId,
            rawCardNumber: entry.rawCardNumber,
            cardNumber: String(entry.basePayload.cardNumber || ''),
            name: String(entry.basePayload.name || ''),
            payloadJson: entry.payloadJson,
          })
        ) {
          recordCardCollision(
            entry.safeId,
            `Collision detected: existing Firestore document ${entry.safeId} (${String(
              existingCard.cardNumber || 'unknown'
            )}) does not safely match incoming cardNumber "${
              entry.rawCardNumber || String(entry.basePayload.cardNumber || 'unknown')
            }".`
          );
          continue;
        }
        if (skipExistingOverwrite) {
          skippedExistingCardIds.push(entry.safeId);
          continue;
        }
        const unchanged =
          String(existingCard.payloadJson || '') === entry.payloadJson &&
          String(existingCard.name || '') === String(entry.basePayload.name) &&
          String(existingCard.setCode || '') === String(entry.basePayload.setCode) &&
          String(existingCard.restriction || '') === String(entry.basePayload.restriction) &&
          Number(existingCard.cost ?? -1) === Number(entry.basePayload.cost) &&
          Boolean(existingCard.missingArtwork) === Boolean(entry.basePayload.missingArtwork) &&
          Boolean(existingCard.isPublished) === true;
        if (unchanged) {
          skippedUnchangedCards++;
          continue;
        }
      } else if (entry.intraBatchConflict) {
        // Two conflicting brand-new cards collided on the same normalized ID; fail closed cleanly without writing
        continue;
      }
      cardEntries.push({
        safeId: entry.safeId,
        sourceCard: entry.sourceCard,
        basePayload: entry.basePayload,
        existingPreMerge: existingCard ? structuredClone(existingCard) : null,
        existsInCloud: Boolean(existingCard),
      });
    }
  }

  if (effectiveBackupScope) {
    const scopedSetIds = new Set(effectiveBackupScope.inspectedSetIds || []);
    const scopedCardIds = new Set(effectiveBackupScope.inspectedCardIds || []);
    const outOfScopeSets = setEntries
      .map((s) => s.safeCode)
      .filter((code) => !scopedSetIds.has(code));
    const outOfScopeCards = cardEntries
      .map((c) => c.safeId)
      .filter((id) => !scopedCardIds.has(id));
    if (outOfScopeSets.length > 0 || outOfScopeCards.length > 0) {
      const sample = [...outOfScopeSets.map((s) => `set:${s}`), ...outOfScopeCards.map((c) => `card:${c}`)];
      throw new Error(
        `Cloud sync refused: ${sample.length} target document(s) fall outside the active targeted backup scope (${sample
          .slice(0, 5)
          .join(', ')}). Create a fresh targeted backup covering the current scope first.`
      );
    }
  }

  const recordCommittedSet = async (item: (typeof setEntries)[number]) => {
    if (item.existsInCloud) updatedSetCodes.push(item.safeCode);
    else createdSetCodes.push(item.safeCode);
    const postDoc =
      item.existsInCloud && item.existingPreMerge
        ? { ...item.existingPreMerge, ...item.basePayload }
        : { ...item.basePayload };
    postImportSetHashes[item.safeCode] = await computeCatalogDocumentStateHash(postDoc, {
      stripTimestamps: true,
    });
    session.checkedSetCodes.add(item.safeCode);
    session.existingSetsById.set(item.safeCode, postDoc);
    committedSets.push(item.sourceSet);
  };

  for (let i = 0; i < setEntries.length && !quotaHit; i += BATCH_CHUNK_SIZE) {
    const chunk = setEntries.slice(i, i + BATCH_CHUNK_SIZE);
    const ops: PublishCatalogFirestoreWriteOp[] = chunk.map((item) => ({
      type: item.existsInCloud ? 'update' : 'set',
      collectionName: 'catalogSets',
      id: item.safeCode,
      payload: item.basePayload,
    }));

    try {
      await adapter.commitWriteBatch(ops);
      for (const item of chunk) {
        await recordCommittedSet(item);
      }
      pushedSets += chunk.length;
    } catch (chunkErr) {
      if (isFirestoreQuotaError(chunkErr)) {
        markCloudQuotaExhausted();
        quotaHit = true;
        const info = classifyFirestoreError(chunkErr);
        for (const item of chunk) {
          failedSets.push({
            setCode: item.safeCode,
            error: info.message,
            diagnosticCategory: info.diagnosticCategory,
            recoverable: info.recoverable,
            recommendedAction: info.recommendedAction,
          });
        }
        failures.push({
          id: chunk[0]?.safeCode || 'catalogSets',
          entityType: 'set',
          error: info.message,
          diagnosticCategory: info.diagnosticCategory,
          recoverable: info.recoverable,
          recommendedAction: info.recommendedAction,
        });
        break;
      }
      // Fallback per-doc isolation so one bad doc never aborts the chunk
      for (const item of chunk) {
        if (quotaHit) break;
        try {
          const singleOp = adapter.writeSingleWithExistenceCheck;
          if (!singleOp) {
            await adapter.commitWriteBatch([
              {
                type: item.existsInCloud ? 'update' : 'set',
                collectionName: 'catalogSets',
                id: item.safeCode,
                payload: item.basePayload,
              },
            ]);
          } else {
            await singleOp({
              collectionName: 'catalogSets',
              id: item.safeCode,
              payload: item.basePayload,
              knownExisting: item.existsInCloud,
            });
          }
          await recordCommittedSet(item);
          pushedSets++;
        } catch (err) {
          if (isFirestoreQuotaError(err)) {
            markCloudQuotaExhausted();
            quotaHit = true;
          }
          logStructuredFirestoreError(err, OperationType.WRITE, `catalogSets/${item.safeCode}`);
          const info = classifyFirestoreError(err);
          failedSets.push({
            setCode: item.safeCode,
            error: info.message,
            diagnosticCategory: info.diagnosticCategory,
            recoverable: info.recoverable,
            recommendedAction: info.recommendedAction,
          });
          failures.push({
            id: item.safeCode,
            entityType: 'set',
            error: info.message,
            diagnosticCategory: info.diagnosticCategory,
            recoverable: info.recoverable,
            recommendedAction: info.recommendedAction,
          });
        }
      }
    }
  }

  const recordCommittedCard = async (item: (typeof cardEntries)[number]) => {
    if (item.existsInCloud) updatedCardIds.push(item.safeId);
    else createdCardIds.push(item.safeId);
    const postDoc =
      item.existsInCloud && item.existingPreMerge
        ? { ...item.existingPreMerge, ...item.basePayload }
        : { ...item.basePayload };
    postImportCardHashes[item.safeId] = await computeCatalogDocumentStateHash(postDoc, {
      stripTimestamps: true,
    });
    session.checkedCardIds.add(item.safeId);
    session.existingCardsById.set(item.safeId, postDoc);
    committedCards.push(item.sourceCard);
  };

  for (let i = 0; i < cardEntries.length && !quotaHit; i += BATCH_CHUNK_SIZE) {
    const chunk = cardEntries.slice(i, i + BATCH_CHUNK_SIZE);
    const ops: PublishCatalogFirestoreWriteOp[] = chunk.map((item) => ({
      type: item.existsInCloud ? 'update' : 'set',
      collectionName: 'catalogCards',
      id: item.safeId,
      payload: item.basePayload,
    }));

    try {
      await adapter.commitWriteBatch(ops);
      for (const item of chunk) {
        await recordCommittedCard(item);
      }
      pushedCards += chunk.length;
    } catch (chunkErr) {
      if (isFirestoreQuotaError(chunkErr)) {
        markCloudQuotaExhausted();
        quotaHit = true;
        const info = classifyFirestoreError(chunkErr);
        for (const item of chunk) {
          failedCards.push({
            cardId: item.safeId,
            error: info.message,
            diagnosticCategory: info.diagnosticCategory,
            recoverable: info.recoverable,
            recommendedAction: info.recommendedAction,
          });
        }
        failures.push({
          id: chunk[0]?.safeId || 'catalogCards',
          entityType: 'card',
          error: info.message,
          diagnosticCategory: info.diagnosticCategory,
          recoverable: info.recoverable,
          recommendedAction: info.recommendedAction,
        });
        break;
      }
      // Fallback per-doc isolation with transient retry so one bad card never aborts valid cards
      for (const item of chunk) {
        if (quotaHit) break;
        try {
          const singleOp = adapter.writeSingleWithExistenceCheck;
          if (!singleOp) {
            await adapter.commitWriteBatch([
              {
                type: item.existsInCloud ? 'update' : 'set',
                collectionName: 'catalogCards',
                id: item.safeId,
                payload: item.basePayload,
              },
            ]);
          } else {
            await singleOp({
              collectionName: 'catalogCards',
              id: item.safeId,
              payload: item.basePayload,
              knownExisting: item.existsInCloud,
            });
          }
          await recordCommittedCard(item);
          pushedCards++;
        } catch (err) {
          if (isFirestoreQuotaError(err)) {
            markCloudQuotaExhausted();
            quotaHit = true;
          }
          logStructuredFirestoreError(err, OperationType.WRITE, `catalogCards/${item.safeId}`);
          const info = classifyFirestoreError(err);
          failedCards.push({
            cardId: item.safeId,
            error: info.message,
            diagnosticCategory: info.diagnosticCategory,
            recoverable: info.recoverable,
            recommendedAction: info.recommendedAction,
          });
          failures.push({
            id: item.safeId,
            entityType: 'card',
            error: info.message,
            diagnosticCategory: info.diagnosticCategory,
            recoverable: info.recoverable,
            recommendedAction: info.recommendedAction,
          });
        }
      }
    }
  }

  if (pushedSets > 0 || pushedCards > 0) {
    markCloudCatalogAdditionsKnown(true);
    invalidatePublishedCatalogCache();
    if (options?.invalidateServerCache) {
      await Promise.resolve(
        options.invalidateServerCache({
          upsertSets: committedSets,
          upsertCards: committedCards,
        })
      ).catch(() => {});
    } else {
      void notifyServerPublishedCatalogInvalidation({
        upsertSets: committedSets,
        upsertCards: committedCards,
      });
    }
  }

  const batchManifest: CatalogImportBatchRecord = {
    batchId: `cloud-batch-${Date.now().toString(36)}`,
    initiatedByUid: safeAdminUid,
    projectId: expectedProjectId,
    databaseId: expectedDatabaseId,
    createdAt: new Date().toISOString(),
    status: failedSets.length === 0 && failedCards.length === 0 ? 'committed' : 'interrupted',
    backupId: cleanBackupId,
    backupSha256: cleanBackupSha,
    ...(options?.roundIndex !== undefined ? { roundIndex: options.roundIndex } : {}),
    ...(options?.previousBatchId ? { previousBatchId: options.previousBatchId } : {}),
    createdCardIds: Array.from(new Set(createdCardIds)),
    updatedCardIds: Array.from(new Set(updatedCardIds)),
    createdSetCodes: Array.from(new Set(createdSetCodes)),
    updatedSetCodes: Array.from(new Set(updatedSetCodes)),
    postImportCardHashes,
    postImportSetHashes,
  };

  return {
    pushedSets,
    pushedCards,
    skippedUnchangedSets,
    skippedUnchangedCards,
    skippedExistingSetCodes,
    skippedExistingCardIds,
    collisionCardIds,
    readOperations,
    failedSets,
    failedCards,
    failures,
    batchManifest,
  };
}

const syncedValidationSignatureByKey = new Map<string, string>();

export async function syncValidationRecordsToFirestore(
  records: ClientArtworkValidationRecord[]
): Promise<SyncValidationResult> {
  let syncedCount = 0;
  const failedKeys: Array<{ mappingKey: string; error: string }> = [];

  if (isFirestoreCatalogSyncFrozen()) {
    return {
      syncedCount,
      failedKeys: records.slice(0, 1).map((r) => ({
        mappingKey: sanitizeFirestoreId(r.mappingKey, 'val'),
        error: FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE,
      })),
    };
  }

  if (isCloudWriteCooldownActive()) {
    return {
      syncedCount,
      failedKeys: records.slice(0, 1).map((r) => ({
        mappingKey: sanitizeFirestoreId(r.mappingKey, 'val'),
        error: 'Firestore daily free-tier write quota cooldown active.',
      })),
    };
  }

  const entries: Array<{ safeKey: string; sig: string; payload: Record<string, unknown> }> = [];
  const seenKeys = new Set<string>();

  for (const r of records) {
    const safeKey = sanitizeFirestoreId(r.mappingKey, 'val');
    if (seenKeys.has(safeKey)) continue;
    seenKeys.add(safeKey);

    const payloadWithoutTimestamp = {
      mappingKey: safeKey,
      cardId: String(r.cardId || '').slice(0, 128),
      cardName: String(r.cardName || '').slice(0, 200),
      cardNumber: String(r.cardNumber || '').slice(0, 64),
      setCode: String(r.setCode || '').slice(0, 64),
      mappingType: ['direct_url', 'wiki_file', 'wiki_title'].includes(r.mappingType)
        ? r.mappingType
        : 'wiki_title',
      originalUrl: String(r.originalUrl || '').slice(0, 1000),
      wikiTitle: String(r.wikiTitle || '').slice(0, 200),
      fileName: String(r.fileName || '').slice(0, 250),
      status: ['healthy', 'broken', 'redirected', 'unverified', 'temporarily_unavailable'].includes(
        r.status
      )
        ? r.status
        : 'unverified',
      httpStatus: Math.max(0, Math.min(999, Math.round(Number(r.httpStatus) || 0))),
      finalUrl: String(r.finalUrl || '').slice(0, 1000),
      lastCheckedAt: String(r.lastCheckedAt || '').slice(0, 40),
      lastSuccessAt: String(r.lastSuccessAt || '').slice(0, 40),
      consecutiveFailures: Math.max(0, Math.round(Number(r.consecutiveFailures) || 0)),
      failureReason: String(r.failureReason || '').slice(0, 500),
      lastCycleId: String(r.lastCycleId || '').slice(0, 80),
    };

    const sig = JSON.stringify([
      payloadWithoutTimestamp.status,
      payloadWithoutTimestamp.httpStatus,
      payloadWithoutTimestamp.finalUrl,
      payloadWithoutTimestamp.originalUrl,
      payloadWithoutTimestamp.consecutiveFailures,
      payloadWithoutTimestamp.failureReason,
    ]);
    if (syncedValidationSignatureByKey.get(safeKey) === sig) {
      continue;
    }

    entries.push({
      safeKey,
      sig,
      payload: {
        ...payloadWithoutTimestamp,
        updatedAt: serverTimestamp(),
      },
    });
  }

  let quotaHit = isCloudWriteCooldownActive();
  for (let i = 0; i < entries.length && !quotaHit; i += BATCH_CHUNK_SIZE) {
    const chunk = entries.slice(i, i + BATCH_CHUNK_SIZE);
    const batch = writeBatch(db);
    for (const item of chunk) {
      batch.set(doc(db, 'artworkValidations', item.safeKey), item.payload);
    }

    try {
      await guardFirestoreWrite(() => batch.commit());
      for (const item of chunk) syncedValidationSignatureByKey.set(item.safeKey, item.sig);
      syncedCount += chunk.length;
    } catch (chunkErr) {
      if (isFirestoreQuotaError(chunkErr)) {
        markCloudQuotaExhausted();
        quotaHit = true;
        failedKeys.push({
          mappingKey: chunk[0]?.safeKey || 'artworkValidations',
          error: normalizeErrorMessage(chunkErr),
        });
        break;
      }
      for (const item of chunk) {
        if (quotaHit || isCloudWriteCooldownActive()) {
          quotaHit = true;
          break;
        }
        try {
          await guardFirestoreWrite(() =>
            setDoc(doc(db, 'artworkValidations', item.safeKey), item.payload)
          );
          syncedValidationSignatureByKey.set(item.safeKey, item.sig);
          syncedCount++;
        } catch (err) {
          if (isFirestoreQuotaError(err)) {
            markCloudQuotaExhausted();
            quotaHit = true;
          }
          failedKeys.push({
            mappingKey: item.safeKey,
            error: normalizeErrorMessage(err),
          });
        }
      }
    }
  }

  return { syncedCount, failedKeys };
}

export async function fetchValidationRecordsFromFirestore(): Promise<ClientArtworkValidationRecord[]> {
  if (isFirestoreCatalogSyncFrozen()) return [];
  if (isCloudQuotaCooldownActive()) return [];
  try {
    const snap = await getDocs(collection(db, 'artworkValidations'));
    const out: ClientArtworkValidationRecord[] = [];
    for (const d of snap.docs) {
      const data = d.data();
      out.push({
        mappingKey: String(data.mappingKey || d.id),
        cardId: String(data.cardId || ''),
        cardName: String(data.cardName || ''),
        cardNumber: String(data.cardNumber || ''),
        setCode: String(data.setCode || ''),
        mappingType: ['direct_url', 'wiki_file', 'wiki_title'].includes(data.mappingType)
          ? (data.mappingType as ClientArtworkValidationRecord['mappingType'])
          : 'wiki_title',
        originalUrl: String(data.originalUrl || ''),
        wikiTitle: String(data.wikiTitle || ''),
        fileName: String(data.fileName || ''),
        status: ['healthy', 'broken', 'redirected', 'unverified', 'temporarily_unavailable'].includes(
          data.status
        )
          ? (data.status as ClientArtworkValidationRecord['status'])
          : 'unverified',
        httpStatus: Math.max(0, Math.min(999, Math.round(Number(data.httpStatus) || 0))),
        finalUrl: String(data.finalUrl || ''),
        lastCheckedAt: String(data.lastCheckedAt || ''),
        lastSuccessAt: String(data.lastSuccessAt || ''),
        consecutiveFailures: Math.max(0, Math.round(Number(data.consecutiveFailures) || 0)),
        failureReason: String(data.failureReason || ''),
        lastCycleId: String(data.lastCycleId || ''),
      });
    }
    return out;
  } catch (err) {
    if (isFirestoreQuotaError(err)) {
      markCloudQuotaExhausted();
    }
    return [];
  }
}

export interface FirestoreCollectionReadOutcome {
  docs: Array<{ id: string; data: Record<string, unknown> }>;
  complete: boolean;
  expectedCount?: number;
  error?: string;
}

export interface FirestoreRollbackWriteOp {
  type: 'delete' | 'update' | 'set';
  collectionName: 'catalogSets' | 'catalogCards';
  id: string;
  data?: Record<string, unknown>;
}

export interface FirestoreRollbackTransactionContext {
  getDocument: (
    collectionName: 'catalogSets' | 'catalogCards',
    id: string
  ) => Promise<Record<string, unknown> | null>;
  applyOperations: (ops: FirestoreRollbackWriteOp[]) => void;
}

export interface FirestoreBackupRollbackAdapter {
  readCollection?: (
    collectionName: 'catalogSets' | 'catalogCards'
  ) => Promise<FirestoreCollectionReadOutcome>;
  fetchByIds?: (
    collectionName: 'catalogSets' | 'catalogCards',
    ids: string[]
  ) => Promise<{
    found: Map<string, Record<string, unknown>>;
    readOperations: number;
  }>;
  getDocument: (
    collectionName: 'catalogSets' | 'catalogCards',
    id: string
  ) => Promise<Record<string, unknown> | null>;
  commitOperations: (ops: FirestoreRollbackWriteOp[]) => Promise<void>;
  runInTransaction?: <T>(
    fn: (tx: FirestoreRollbackTransactionContext) => Promise<T>
  ) => Promise<T>;
}

const FIRESTORE_RULE_SET_REQUIRED_KEYS = [
  'setCode',
  'wikiTitle',
  'name',
  'jpName',
  'category',
  'productType',
  'releaseDate',
  'formats',
  'blockLabel',
  'tagline',
  'featuredCardId',
  'colors',
  'totalCardsInSet',
  'wikiUrl',
  'sources',
  'isNumberOnly',
  'scanStatus',
  'discoveredCount',
  'existingCount',
  'missingCount',
  'lastScanAt',
  'isPublished',
  'updatedByUid',
  'createdAt',
] as const;

const FIRESTORE_RULE_SET_ALLOWED_KEYS = new Set<string>([
  ...FIRESTORE_RULE_SET_REQUIRED_KEYS,
  'updatedAt',
]);

const FIRESTORE_RULE_CARD_REQUIRED_KEYS = [
  'id',
  'cardNumber',
  'name',
  'jpName',
  'color',
  'secondaryColor',
  'colors',
  'type',
  'subtypeLabel',
  'rarity',
  'setCode',
  'setName',
  'formats',
  'blockIcon',
  'restriction',
  'isRevival',
  'isToken',
  'cost',
  'payloadJson',
  'sourceTag',
  'missingArtwork',
  'isPublished',
  'importedByUid',
  'createdAt',
] as const;

const FIRESTORE_RULE_CARD_ALLOWED_KEYS = new Set<string>([
  ...FIRESTORE_RULE_CARD_REQUIRED_KEYS,
  'updatedAt',
]);

function isFirestoreRuleTimestampValue(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (value instanceof Date) return !Number.isNaN(value.getTime());
  const obj = value as Record<string, unknown>;
  if (typeof (obj as { toMillis?: unknown }).toMillis === 'function') return true;
  if (
    typeof obj.seconds === 'number' &&
    Number.isFinite(obj.seconds) &&
    typeof obj.nanoseconds === 'number' &&
    Number.isFinite(obj.nanoseconds)
  ) {
    return true;
  }
  if (obj.__type === 'timestamp') {
    if (typeof obj.seconds === 'number' && typeof obj.nanoseconds === 'number') return true;
    if (typeof obj.iso === 'string' && !Number.isNaN(new Date(obj.iso).getTime())) return true;
  }
  return false;
}

function isRuleBoundedString(value: unknown, minLen: number, maxLen: number): boolean {
  return typeof value === 'string' && value.length >= minLen && value.length <= maxLen;
}

function isRuleNonNegInt(value: unknown, maxVal?: number): boolean {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    (maxVal === undefined || value <= maxVal)
  );
}

/**
 * Strictly checks whether a backed-up document can be restored without violating
 * current `firestore.rules` (`isValidCatalogSet` / `isValidCatalogCard` / `createdAt` immutability).
 * Never mutates, coerces, or backfills fields on the backup document.
 */
export function validateFirestoreRestoreCompatibility(
  collectionName: 'catalogSets' | 'catalogCards',
  docId: string,
  rawBackupData: Record<string, unknown>,
  existingCurrentData: Record<string, unknown> | null,
  forUpdate: boolean
): { valid: boolean; reason?: string } {
  if (!rawBackupData || typeof rawBackupData !== 'object' || Array.isArray(rawBackupData)) {
    return {
      valid: false,
      reason: `${collectionName}/${docId}: backup payload is missing or malformed.`,
    };
  }
  if (!isValidCatalogDocId(docId)) {
    return {
      valid: false,
      reason: `${collectionName}/${docId}: document ID violates firestore.rules isValidId().`,
    };
  }

  if (forUpdate) {
    if (!existingCurrentData || !isFirestoreRuleTimestampValue(existingCurrentData.createdAt)) {
      return {
        valid: false,
        reason: `${collectionName}/${docId}: existing Firestore document is missing a valid createdAt timestamp required by update rule.`,
      };
    }
  }

  const keys = Object.keys(rawBackupData);
  const requiredKeys =
    collectionName === 'catalogSets'
      ? FIRESTORE_RULE_SET_REQUIRED_KEYS
      : FIRESTORE_RULE_CARD_REQUIRED_KEYS;
  const allowedKeys =
    collectionName === 'catalogSets'
      ? FIRESTORE_RULE_SET_ALLOWED_KEYS
      : FIRESTORE_RULE_CARD_ALLOWED_KEYS;

  const missingKeys = requiredKeys.filter((k) => !(k in rawBackupData) || rawBackupData[k] === undefined);
  if (missingKeys.length > 0) {
    return {
      valid: false,
      reason: `${collectionName}/${docId}: legacy backup record is missing required firestore.rules field(s): ${missingKeys.join(
        ', '
      )}.`,
    };
  }

  const extraKeys = keys.filter((k) => !allowedKeys.has(k));
  if (extraKeys.length > 0) {
    return {
      valid: false,
      reason: `${collectionName}/${docId}: legacy backup record has unexpected field(s) disallowed by firestore.rules hasOnly(): ${extraKeys.join(
        ', '
      )}.`,
    };
  }

  if (!isFirestoreRuleTimestampValue(rawBackupData.createdAt)) {
    return {
      valid: false,
      reason: `${collectionName}/${docId}: backup createdAt is missing or not a valid timestamp.`,
    };
  }

  if (collectionName === 'catalogSets') {
    if (rawBackupData.setCode !== docId) {
      return {
        valid: false,
        reason: `catalogSets/${docId}: setCode "${String(rawBackupData.setCode)}" does not match document ID.`,
      };
    }
    if (!isRuleBoundedString(rawBackupData.wikiTitle, 1, 200)) {
      return { valid: false, reason: `catalogSets/${docId}: invalid wikiTitle.` };
    }
    if (!isRuleBoundedString(rawBackupData.name, 1, 200)) {
      return { valid: false, reason: `catalogSets/${docId}: invalid name.` };
    }
    if (!isRuleBoundedString(rawBackupData.jpName, 0, 200)) {
      return { valid: false, reason: `catalogSets/${docId}: invalid jpName.` };
    }
    if (!isRuleBoundedString(rawBackupData.category, 1, 60)) {
      return { valid: false, reason: `catalogSets/${docId}: invalid category.` };
    }
    if (!isRuleBoundedString(rawBackupData.productType, 0, 60)) {
      return { valid: false, reason: `catalogSets/${docId}: invalid productType.` };
    }
    if (!isRuleBoundedString(rawBackupData.releaseDate, 0, 80)) {
      return { valid: false, reason: `catalogSets/${docId}: invalid releaseDate.` };
    }
    if (
      !Array.isArray(rawBackupData.formats) ||
      rawBackupData.formats.length < 1 ||
      rawBackupData.formats.length > 4 ||
      !isRuleBoundedString(rawBackupData.formats[0], 0, 20)
    ) {
      return { valid: false, reason: `catalogSets/${docId}: invalid formats array.` };
    }
    if (
      !isRuleBoundedString(rawBackupData.blockLabel, 0, 80) ||
      !isRuleBoundedString(rawBackupData.tagline, 0, 500) ||
      !isRuleBoundedString(rawBackupData.featuredCardId, 0, 128) ||
      !isRuleBoundedString(rawBackupData.wikiUrl, 0, 500) ||
      !isRuleBoundedString(rawBackupData.lastScanAt, 0, 40)
    ) {
      return { valid: false, reason: `catalogSets/${docId}: invalid string metadata bounds.` };
    }
    if (
      !Array.isArray(rawBackupData.colors) ||
      rawBackupData.colors.length > 6 ||
      (rawBackupData.colors.length > 0 && !isRuleBoundedString(rawBackupData.colors[0], 0, 20))
    ) {
      return { valid: false, reason: `catalogSets/${docId}: invalid colors array.` };
    }
    if (
      !Array.isArray(rawBackupData.sources) ||
      rawBackupData.sources.length > 12 ||
      (rawBackupData.sources.length > 0 && !isRuleBoundedString(rawBackupData.sources[0], 0, 120))
    ) {
      return { valid: false, reason: `catalogSets/${docId}: invalid sources array.` };
    }
    if (
      typeof rawBackupData.isNumberOnly !== 'boolean' ||
      rawBackupData.isPublished !== true ||
      !['pending', 'scanning', 'completed', 'failed'].includes(String(rawBackupData.scanStatus))
    ) {
      return { valid: false, reason: `catalogSets/${docId}: invalid boolean or scanStatus.` };
    }
    if (
      !isRuleNonNegInt(rawBackupData.totalCardsInSet) ||
      !isRuleNonNegInt(rawBackupData.discoveredCount) ||
      !isRuleNonNegInt(rawBackupData.existingCount) ||
      !isRuleNonNegInt(rawBackupData.missingCount)
    ) {
      return { valid: false, reason: `catalogSets/${docId}: invalid non-negative integer counters.` };
    }
    if (
      typeof rawBackupData.updatedByUid !== 'string' ||
      !isValidCatalogDocId(rawBackupData.updatedByUid)
    ) {
      return { valid: false, reason: `catalogSets/${docId}: invalid updatedByUid.` };
    }
    return { valid: true };
  }

  // catalogCards validation
  if (rawBackupData.id !== docId) {
    return {
      valid: false,
      reason: `catalogCards/${docId}: id "${String(rawBackupData.id)}" does not match document ID.`,
    };
  }
  if (
    !isRuleBoundedString(rawBackupData.cardNumber, 1, 64) ||
    !isRuleBoundedString(rawBackupData.name, 1, 200) ||
    !isRuleBoundedString(rawBackupData.jpName, 0, 200)
  ) {
    return { valid: false, reason: `catalogCards/${docId}: invalid cardNumber, name, or jpName.` };
  }
  if (!VALID_COLORS.includes(rawBackupData.color as CardColor)) {
    return { valid: false, reason: `catalogCards/${docId}: invalid color "${String(rawBackupData.color)}".` };
  }
  if (
    rawBackupData.secondaryColor !== '' &&
    !VALID_COLORS.includes(rawBackupData.secondaryColor as CardColor)
  ) {
    return {
      valid: false,
      reason: `catalogCards/${docId}: invalid secondaryColor "${String(rawBackupData.secondaryColor)}".`,
    };
  }
  if (
    !Array.isArray(rawBackupData.colors) ||
    rawBackupData.colors.length < 1 ||
    rawBackupData.colors.length > 6 ||
    !isRuleBoundedString(rawBackupData.colors[0], 0, 20)
  ) {
    return { valid: false, reason: `catalogCards/${docId}: invalid colors list.` };
  }
  if (!VALID_TYPES.includes(rawBackupData.type as CardType)) {
    return { valid: false, reason: `catalogCards/${docId}: invalid type "${String(rawBackupData.type)}".` };
  }
  if (
    !isRuleBoundedString(rawBackupData.subtypeLabel, 0, 80) ||
    !isRuleBoundedString(rawBackupData.rarity, 1, 16) ||
    !isRuleBoundedString(rawBackupData.setCode, 1, 64) ||
    !isRuleBoundedString(rawBackupData.setName, 0, 200) ||
    !isRuleBoundedString(rawBackupData.blockIcon, 0, 64) ||
    !isRuleBoundedString(rawBackupData.restriction, 0, 32) ||
    !isRuleBoundedString(rawBackupData.sourceTag, 0, 120)
  ) {
    return { valid: false, reason: `catalogCards/${docId}: invalid metadata string bounds.` };
  }
  if (
    !Array.isArray(rawBackupData.formats) ||
    rawBackupData.formats.length < 1 ||
    rawBackupData.formats.length > 4 ||
    !isRuleBoundedString(rawBackupData.formats[0], 0, 20)
  ) {
    return { valid: false, reason: `catalogCards/${docId}: invalid formats list.` };
  }
  if (
    typeof rawBackupData.isRevival !== 'boolean' ||
    typeof rawBackupData.isToken !== 'boolean' ||
    typeof rawBackupData.missingArtwork !== 'boolean' ||
    rawBackupData.isPublished !== true
  ) {
    return { valid: false, reason: `catalogCards/${docId}: invalid boolean flag or isPublished != true.` };
  }
  if (!isRuleNonNegInt(rawBackupData.cost, 99)) {
    return { valid: false, reason: `catalogCards/${docId}: cost must be integer 0..99.` };
  }
  if (typeof rawBackupData.payloadJson !== 'string' || rawBackupData.payloadJson.length > 20000) {
    return { valid: false, reason: `catalogCards/${docId}: payloadJson exceeds firestore.rules 20000 limit or is invalid.` };
  }
  if (
    typeof rawBackupData.importedByUid !== 'string' ||
    !isValidCatalogDocId(rawBackupData.importedByUid)
  ) {
    return { valid: false, reason: `catalogCards/${docId}: invalid importedByUid.` };
  }
  return { valid: true };
}

function hydrateFirestoreRestoreFields(
  rawData: Record<string, unknown>,
  options: {
    collectionName: 'catalogSets' | 'catalogCards';
    adminUid: string;
    forUpdate: boolean;
  }
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawData)) {
    if (options.forUpdate && key === 'createdAt') {
      continue;
    }
    if (key === 'updatedAt') {
      continue;
    }
    if (
      value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      (value as Record<string, unknown>).__type === 'timestamp'
    ) {
      const tsObj = value as { seconds?: number; nanoseconds?: number; iso?: string };
      if (typeof tsObj.seconds === 'number' && typeof tsObj.nanoseconds === 'number') {
        out[key] = new Timestamp(tsObj.seconds, tsObj.nanoseconds);
      } else if (typeof tsObj.iso === 'string') {
        out[key] = Timestamp.fromDate(new Date(tsObj.iso));
      } else {
        out[key] = value;
      }
    } else {
      out[key] = value;
    }
  }
  if (options.collectionName === 'catalogSets') {
    out.updatedByUid = options.adminUid;
  } else {
    out.importedByUid = options.adminUid;
  }
  out.updatedAt = serverTimestamp();
  if (!options.forUpdate && !out.createdAt) {
    out.createdAt = serverTimestamp();
  }
  return out;
}

export function createLiveFirestoreBackupRollbackAdapter(): FirestoreBackupRollbackAdapter {
  return {
    readCollection: async (collectionName) => {
      try {
        const snap = await getDocs(collection(db, collectionName));
        const docs: Array<{ id: string; data: Record<string, unknown> }> = [];
        for (const d of snap.docs) {
          docs.push({ id: d.id, data: d.data() as Record<string, unknown> });
        }
        return {
          docs,
          complete: true,
          expectedCount: snap.size,
        };
      } catch (err) {
        if (isFirestoreQuotaError(err)) {
          markCloudQuotaExhausted();
        }
        const msg = logStructuredFirestoreError(err, OperationType.LIST, collectionName);
        return {
          docs: [],
          complete: false,
          error: msg,
        };
      }
    },
    fetchByIds: async (collectionName, ids) => {
      const found = new Map<string, Record<string, unknown>>();
      let readOperations = 0;
      for (let i = 0; i < ids.length; i += TARGETED_LOOKUP_CHUNK_SIZE) {
        const chunk = ids.slice(i, i + TARGETED_LOOKUP_CHUNK_SIZE);
        if (chunk.length === 0) continue;
        try {
          const snap = await withTransientFirestoreRetry(() =>
            getDocs(query(collection(db, collectionName), where(documentId(), 'in', chunk)))
          );
          readOperations += Math.max(1, snap.size);
          for (const d of snap.docs) {
            found.set(d.id, d.data() as Record<string, unknown>);
          }
        } catch (err) {
          if (isFirestoreQuotaError(err)) {
            markCloudQuotaExhausted();
          }
          const msg = logStructuredFirestoreError(
            err,
            OperationType.LIST,
            `${collectionName}[in:${chunk.length}]`
          );
          throw new Error(msg);
        }
      }
      return { found, readOperations };
    },
    getDocument: async (collectionName, id) => {
      try {
        const snap = await getDoc(doc(db, collectionName, id));
        return snap.exists() ? (snap.data() as Record<string, unknown>) : null;
      } catch (err) {
        if (isFirestoreQuotaError(err)) {
          markCloudQuotaExhausted();
        }
        const msg = logStructuredFirestoreError(err, OperationType.GET, `${collectionName}/${id}`);
        throw new Error(msg);
      }
    },
    commitOperations: async (ops) => {
      for (let i = 0; i < ops.length; i += BATCH_CHUNK_SIZE) {
        const chunk = ops.slice(i, i + BATCH_CHUNK_SIZE);
        const batch = writeBatch(db);
        for (const op of chunk) {
          const ref = doc(db, op.collectionName, op.id);
          if (op.type === 'delete') {
            batch.delete(ref);
          } else if (op.type === 'update' && op.data) {
            batch.update(ref, op.data);
          } else if (op.type === 'set' && op.data) {
            batch.set(ref, op.data);
          }
        }
        try {
          await withTransientFirestoreRetry(() => guardFirestoreWrite(() => batch.commit()));
        } catch (err) {
          if (isFirestoreQuotaError(err)) {
            markCloudQuotaExhausted();
          }
          logStructuredFirestoreError(
            err,
            OperationType.WRITE,
            chunk[0] ? `${chunk[0].collectionName}/${chunk[0].id}` : 'catalog'
          );
          throw err;
        }
      }
    },
    runInTransaction: async (fn) => {
      try {
        return await withTransientFirestoreRetry(() =>
          guardFirestoreWrite(() =>
            runTransaction(db, async (transaction) => {
              const txCtx: FirestoreRollbackTransactionContext = {
                getDocument: async (collectionName, id) => {
                  const ref = doc(db, collectionName, id);
                  const snap = await transaction.get(ref);
                  return snap.exists() ? (snap.data() as Record<string, unknown>) : null;
                },
                applyOperations: (ops) => {
                  for (const op of ops) {
                    const ref = doc(db, op.collectionName, op.id);
                    if (op.type === 'delete') {
                      transaction.delete(ref);
                    } else if (op.type === 'update' && op.data) {
                      transaction.update(ref, op.data);
                    } else if (op.type === 'set' && op.data) {
                      transaction.set(ref, op.data);
                    }
                  }
                },
              };
              return fn(txCtx);
            })
          )
        );
      } catch (err) {
        if (isFirestoreQuotaError(err)) {
          markCloudQuotaExhausted();
        }
        throw err;
      }
    },
  };
}

function isAuthorizedAdminCaller(caller?: {
  uid?: string;
  email?: string | null;
  emailVerified?: boolean;
  claims?: Record<string, unknown>;
  hasFirestoreAdminRecord?: boolean;
}): boolean {
  if (!caller || !caller.uid || caller.emailVerified !== true) return false;
  const normalizedEmail = String(caller.email || '')
    .trim()
    .toLowerCase();
  if (caller.claims?.admin === true) return true;
  if (normalizedEmail && ADMIN_EMAILS.has(normalizedEmail)) return true;
  return Boolean(caller.hasFirestoreAdminRecord);
}

/**
 * Performs a strictly read-only export of Firestore `catalogSets` and `catalogCards`,
 * producing a deterministic SHA-256 verified backup manifest.
 * Never modifies Firestore documents and marks incomplete/quota-failed runs as `partial` or `failed`.
 */
export async function exportCatalogBackupFromFirestore(
  adminUser: {
    uid: string;
    email?: string | null;
    emailVerified?: boolean;
    claims?: Record<string, unknown>;
    hasFirestoreAdminRecord?: boolean;
  },
  options?: {
    projectId?: string;
    databaseId?: string;
    createdAt?: string;
    adapter?: FirestoreBackupRollbackAdapter;
  }
): Promise<{
  bundle: CatalogBackupBundle;
  verification: BackupVerificationResult;
}> {
  if (!isAuthorizedAdminCaller(adminUser)) {
    throw new Error('Unauthorized: verified Admin privileges are required to export catalog backups.');
  }
  if (isFirestoreCatalogSyncFrozen()) {
    throw new Error(FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE);
  }
  const projectId = options?.projectId || firebaseConfig.projectId || 'totemic-day-3xq1s';
  const databaseId =
    options?.databaseId ||
    firebaseConfig.firestoreDatabaseId ||
    'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0';
  const adapter = options?.adapter ?? createLiveFirestoreBackupRollbackAdapter();

  if (!adapter.readCollection) {
    throw new Error('Full backup failed closed: adapter.readCollection is required.');
  }

  const [setsRes, cardsRes] = await Promise.all([
    adapter.readCollection('catalogSets'),
    adapter.readCollection('catalogCards'),
  ]);

  const mapRecords = (
    collectionName: 'catalogSets' | 'catalogCards',
    docs: Array<{ id: string; data: Record<string, unknown> }>
  ): CatalogBackupDocRecord[] =>
    docs.map((d) => ({
      id: d.id,
      documentPath: `${collectionName}/${d.id}`,
      data: d.data,
    }));

  const bundle = await buildCatalogBackupBundle({
    backupMode: 'full',
    createdAt: options?.createdAt,
    projectId,
    databaseId,
    source: 'firestore',
    exportedByUid: adminUser.uid,
    exportedByEmail: adminUser.email ?? null,
    catalogSets: mapRecords('catalogSets', setsRes.docs),
    catalogCards: mapRecords('catalogCards', cardsRes.docs),
    catalogSetsState: {
      complete: setsRes.complete,
      expectedCount: setsRes.expectedCount,
      error: setsRes.error,
    },
    catalogCardsState: {
      complete: cardsRes.complete,
      expectedCount: cardsRes.expectedCount,
      error: cardsRes.error,
    },
  });

  const verification = await verifyCatalogBackupBundle(bundle, {
    expectedProjectId: projectId,
    expectedDatabaseId: databaseId,
    expectedSource: 'firestore',
    expectedBackupMode: 'full',
  });

  return { bundle, verification };
}

export interface TargetedBackupScopeInput {
  targetSetCodes?: string[];
  setCodes?: string[];
  cardIds?: string[];
  sets?: Array<Pick<ProductSet, 'setCode'>>;
  cards?: Array<Pick<BattleSpiritsCard, 'id' | 'setCode'> & { cardNumber?: string }>;
}

export function collectTargetedScopeIds(input: TargetedBackupScopeInput): {
  targetSetCodes: string[];
  inspectedSetIds: string[];
  inspectedCardIds: string[];
  canonicalSetToAlts: Map<string, string[]>;
  canonicalCardToAlts: Map<string, string[]>;
} {
  const inspectedSetSet = new Set<string>();
  const inspectedCardSet = new Set<string>();
  const targetSetSet = new Set<string>();
  const canonicalSetToAlts = new Map<string, string[]>();
  const canonicalCardToAlts = new Map<string, string[]>();

  const registerSet = (rawValue: unknown, isTargetSet: boolean) => {
    const trimmed = String(rawValue || '').trim();
    if (!trimmed) return;
    const safe = sanitizeCatalogSetCodeId(trimmed);
    if (isValidCatalogDocId(safe)) {
      inspectedSetSet.add(safe);
      if (isTargetSet) targetSetSet.add(safe);
    }
    if (isValidCatalogDocId(trimmed) && trimmed !== safe) {
      inspectedSetSet.add(trimmed);
      const list = canonicalSetToAlts.get(safe) || [];
      if (!list.includes(trimmed)) list.push(trimmed);
      canonicalSetToAlts.set(safe, list);
    }
  };

  const registerCard = (rawValue: unknown) => {
    const trimmed = String(rawValue || '').trim();
    if (!trimmed) return;
    const safe = sanitizeCatalogDocumentId(trimmed, 'card');
    if (isValidCatalogDocId(safe)) {
      inspectedCardSet.add(safe);
    }
    if (isValidCatalogDocId(trimmed) && trimmed !== safe) {
      inspectedCardSet.add(trimmed);
      const list = canonicalCardToAlts.get(safe) || [];
      if (!list.includes(trimmed)) list.push(trimmed);
      canonicalCardToAlts.set(safe, list);
    }
  };

  for (const s of input.targetSetCodes || []) registerSet(s, true);
  for (const s of input.setCodes || []) registerSet(s, !(input.targetSetCodes && input.targetSetCodes.length > 0));
  for (const s of input.sets || []) registerSet(s.setCode, !(input.targetSetCodes && input.targetSetCodes.length > 0));
  for (const c of input.cards || []) {
    registerSet(c.setCode, !(input.targetSetCodes && input.targetSetCodes.length > 0));
    registerCard(c.id);
    const rawCardNumber = String(c.cardNumber || '').trim();
    const rawSetCode = String(c.setCode || 'WIKI').trim();
    if (rawCardNumber) {
      registerCard(`${rawSetCode || 'card'}-${rawCardNumber}`);
    }
  }
  for (const id of input.cardIds || []) registerCard(id);

  return {
    targetSetCodes: Array.from(targetSetSet).sort((a, b) => a.localeCompare(b)),
    inspectedSetIds: Array.from(inspectedSetSet).sort((a, b) => a.localeCompare(b)),
    inspectedCardIds: Array.from(inspectedCardSet).sort((a, b) => a.localeCompare(b)),
    canonicalSetToAlts,
    canonicalCardToAlts,
  };
}

/**
 * Quota-safe, strictly read-only targeted backup for a planned import batch.
 * Uses chunked `where(documentId(), 'in', chunk)` queries (max 30 IDs per query),
 * never falls back to full-collection `readCollection`, fails closed on incomplete chunks,
 * signs exact scope metadata into `payloadSha256`, and populates `sessionCache` so
 * a subsequent `publishCatalogAdditionsToFirestore` avoids redundant pre-check reads.
 */
export async function exportTargetedCatalogBackupFromFirestore(
  adminUser: {
    uid: string;
    email?: string | null;
    emailVerified?: boolean;
    claims?: Record<string, unknown>;
    hasFirestoreAdminRecord?: boolean;
  },
  target: TargetedBackupScopeInput,
  options?: {
    projectId?: string;
    databaseId?: string;
    createdAt?: string;
    adapter?: FirestoreBackupRollbackAdapter;
    sessionCache?: CatalogCloudSyncSessionCache;
  }
): Promise<{
  bundle: CatalogBackupBundle;
  verification: BackupVerificationResult;
  sessionCache: CatalogCloudSyncSessionCache;
  readOperations: number;
}> {
  if (!isAuthorizedAdminCaller(adminUser)) {
    throw new Error('Unauthorized: verified Admin privileges are required to export targeted backups.');
  }
  if (isFirestoreCatalogSyncFrozen()) {
    throw new Error(FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE);
  }
  const projectId = options?.projectId || firebaseConfig.projectId || 'totemic-day-3xq1s';
  const databaseId =
    options?.databaseId ||
    firebaseConfig.firestoreDatabaseId ||
    'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0';
  const adapter = options?.adapter ?? createLiveFirestoreBackupRollbackAdapter();

  if (!adapter.fetchByIds) {
    throw new Error(
      'Targeted backup failed closed: adapter.fetchByIds is required (full collection scans are prohibited).'
    );
  }

  const collected = collectTargetedScopeIds(target);
  if (collected.inspectedSetIds.length === 0 && collected.inspectedCardIds.length === 0) {
    throw new Error(
      'Targeted backup refused: at least one valid target set code or card ID is required.'
    );
  }

  const scope: CatalogBackupScope = {
    targetSetCodes: collected.targetSetCodes,
    inspectedSetIds: collected.inspectedSetIds,
    inspectedCardIds: collected.inspectedCardIds,
  };

  const sessionCache = options?.sessionCache ?? createCatalogCloudSyncSessionCache();
  let readOperations = 0;

  const foundSets = new Map<string, Record<string, unknown>>();
  const foundCards = new Map<string, Record<string, unknown>>();
  let setsComplete = true;
  let cardsComplete = true;
  let setsError: string | undefined;
  let cardsError: string | undefined;

  if (isCloudQuotaCooldownActive()) {
    setsComplete = false;
    cardsComplete = false;
    setsError = 'Firestore daily free-tier quota cooldown active; targeted set lookup skipped.';
    cardsError = 'Firestore daily free-tier quota cooldown active; targeted card lookup skipped.';
  } else {
    // Chunked targeted reads (max 30 IDs per query)
    for (let i = 0; i < collected.inspectedSetIds.length; i += TARGETED_LOOKUP_CHUNK_SIZE) {
      const chunk = collected.inspectedSetIds.slice(i, i + TARGETED_LOOKUP_CHUNK_SIZE);
      if (chunk.length === 0) continue;
      try {
        const res = await adapter.fetchByIds('catalogSets', chunk);
        readOperations += res.readOperations;
        for (const [id, data] of res.found.entries()) {
          foundSets.set(id, data);
        }
      } catch (err) {
        setsComplete = false;
        setsError = err instanceof Error ? err.message : String(err);
        if (isFirestoreQuotaError(err)) {
          markCloudQuotaExhausted();
        }
        break;
      }
    }

    if (!isCloudQuotaCooldownActive()) {
      for (let i = 0; i < collected.inspectedCardIds.length; i += TARGETED_LOOKUP_CHUNK_SIZE) {
        const chunk = collected.inspectedCardIds.slice(i, i + TARGETED_LOOKUP_CHUNK_SIZE);
        if (chunk.length === 0) continue;
        try {
          const res = await adapter.fetchByIds('catalogCards', chunk);
          readOperations += res.readOperations;
          for (const [id, data] of res.found.entries()) {
            foundCards.set(id, data);
          }
        } catch (err) {
          cardsComplete = false;
          cardsError = err instanceof Error ? err.message : String(err);
          if (isFirestoreQuotaError(err)) {
            markCloudQuotaExhausted();
          }
          break;
        }
      }
    } else {
      cardsComplete = false;
      cardsError = 'Firestore daily free-tier quota cooldown active; targeted card lookup aborted.';
    }
  }

  // Only warm sessionCache for collections whose targeted queries all succeeded completely.
  if (setsComplete) {
    for (const id of collected.inspectedSetIds) {
      sessionCache.checkedSetCodes.add(id);
      const existing = foundSets.get(id);
      if (existing) sessionCache.existingSetsById.set(id, existing);
    }
    for (const [canonicalId, alts] of collected.canonicalSetToAlts.entries()) {
      if (!sessionCache.existingSetsById.has(canonicalId)) {
        for (const altId of alts) {
          const altExisting = foundSets.get(altId);
          if (altExisting) {
            sessionCache.existingSetsById.set(canonicalId, altExisting);
            break;
          }
        }
      }
    }
  }

  if (cardsComplete) {
    for (const id of collected.inspectedCardIds) {
      sessionCache.checkedCardIds.add(id);
      const existing = foundCards.get(id);
      if (existing) sessionCache.existingCardsById.set(id, existing);
    }
    for (const [canonicalId, alts] of collected.canonicalCardToAlts.entries()) {
      if (!sessionCache.existingCardsById.has(canonicalId)) {
        for (const altId of alts) {
          const altExisting = foundCards.get(altId);
          if (altExisting) {
            sessionCache.existingCardsById.set(canonicalId, altExisting);
            break;
          }
        }
      }
    }
  }

  const catalogSetRecords: CatalogBackupDocRecord[] = Array.from(foundSets.entries()).map(
    ([id, data]) => ({
      id,
      documentPath: `catalogSets/${id}`,
      data,
    })
  );
  const catalogCardRecords: CatalogBackupDocRecord[] = Array.from(foundCards.entries()).map(
    ([id, data]) => ({
      id,
      documentPath: `catalogCards/${id}`,
      data,
    })
  );

  const bundle = await buildCatalogBackupBundle({
    backupMode: 'targeted',
    scope,
    createdAt: options?.createdAt,
    projectId,
    databaseId,
    source: 'firestore',
    exportedByUid: adminUser.uid,
    exportedByEmail: adminUser.email ?? null,
    catalogSets: catalogSetRecords,
    catalogCards: catalogCardRecords,
    catalogSetsState: {
      complete: setsComplete,
      expectedCount: catalogSetRecords.length,
      error: setsError,
    },
    catalogCardsState: {
      complete: cardsComplete,
      expectedCount: catalogCardRecords.length,
      error: cardsError,
    },
  });

  const verification = await verifyCatalogBackupBundle(bundle, {
    expectedProjectId: projectId,
    expectedDatabaseId: databaseId,
    expectedSource: 'firestore',
    expectedBackupMode: 'targeted',
  });

  return { bundle, verification, sessionCache, readOperations };
}

/**
 * Admin-authenticated, provenance-checked, idempotent selective rollback for Firestore
 * `catalogSets` and `catalogCards`. Never performs collection-wide deletion and never deletes
 * records that pre-dated the recorded import batch.
 */
export async function rollbackCatalogBatchInFirestore(params: {
  adminUser: {
    uid: string;
    email?: string | null;
    emailVerified?: boolean;
    claims?: Record<string, unknown>;
    hasFirestoreAdminRecord?: boolean;
  };
  batchManifest: CatalogImportBatchRecord | null | undefined;
  requestedCardIds: string[];
  requestedSetCodes: string[];
  backup: CatalogBackupBundle | null | undefined;
  confirmation: string;
  confirmationBatchId: string;
  projectId?: string;
  databaseId?: string;
  writeBatchChunkSize?: number;
  adapter?: FirestoreBackupRollbackAdapter;
  auditSink?: CatalogRollbackAuditRecord[];
  onAuditRecord?: (record: CatalogRollbackAuditRecord) => Promise<void> | void;
  invalidateServerCache?: (payload: {
    deleteCardIds?: string[];
    deleteSetCodes?: string[];
    upsertCards?: BattleSpiritsCard[];
    upsertSets?: ProductSet[];
  }) => Promise<void> | void;
}): Promise<CatalogRollbackAuditRecord> {
  const nowIso = new Date().toISOString();
  const rollbackId = `rollback-firestore-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 6)}`;
  const projectId = params.projectId || firebaseConfig.projectId || 'totemic-day-3xq1s';
  const databaseId =
    params.databaseId ||
    firebaseConfig.firestoreDatabaseId ||
    'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0';

  const emitAudit = async (rec: CatalogRollbackAuditRecord) => {
    params.auditSink?.push(rec);
    if (params.onAuditRecord) {
      await Promise.resolve(params.onAuditRecord(rec)).catch(() => {});
    }
  };

  const buildRejected = (reason: string): CatalogRollbackAuditRecord => ({
    rollbackId,
    batchId: params.batchManifest?.batchId || params.confirmationBatchId || '',
    backupId: params.backup?.backupId || '',
    backupSha256: params.backup?.manifest?.payloadSha256 || '',
    target: 'firestore',
    executedByUid: params.adminUser?.uid || '',
    executedByEmail: params.adminUser?.email || undefined,
    requestedCardIds: [...(params.requestedCardIds || [])],
    requestedSetCodes: [...(params.requestedSetCodes || [])],
    deletedCardIds: [],
    restoredCardIds: [],
    deletedSetCodes: [],
    restoredSetCodes: [],
    skippedAlreadyRolledBackCardIds: [],
    skippedAlreadyRolledBackSetCodes: [],
    status: 'rejected',
    reason,
    timestamp: nowIso,
  });

  if (!isAuthorizedAdminCaller(params.adminUser)) {
    const rec = buildRejected('Unauthorized: verified Admin privileges are required.');
    await emitAudit(rec);
    throw Object.assign(new Error(rec.reason || 'Unauthorized'), {
      auditRecord: rec,
      code: 'permission-denied',
    });
  }

  if (isFirestoreCatalogSyncFrozen()) {
    const rec = buildRejected(FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE);
    await emitAudit(rec);
    throw Object.assign(new Error(FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE), {
      auditRecord: rec,
      code: 'failed-precondition',
    });
  }

  const plan = await planSelectiveCatalogRollback({
    request: {
      batchId: params.batchManifest?.batchId || params.confirmationBatchId,
      requestedCardIds: params.requestedCardIds,
      requestedSetCodes: params.requestedSetCodes,
      confirmation: params.confirmation,
      confirmationBatchId: params.confirmationBatchId,
      callerUid: params.adminUser.uid,
      callerEmail: params.adminUser.email || undefined,
      callerEmailVerified: Boolean(params.adminUser.emailVerified),
    },
    batch: params.batchManifest,
    backup: params.backup,
    expectedProjectId: projectId,
    expectedDatabaseId: databaseId,
    expectedSource: 'firestore',
  });

  if (!plan.ok) {
    const rec = buildRejected(plan.reason || 'Selective rollback validation failed.');
    await emitAudit(rec);
    throw Object.assign(new Error(rec.reason || 'Validation failed'), {
      auditRecord: rec,
      code: 'failed-precondition',
    });
  }

  const adapter = params.adapter ?? createLiveFirestoreBackupRollbackAdapter();
  if (!adapter.runInTransaction) {
    const rec = buildRejected(
      'Selective Firestore rollback refused: atomic runInTransaction support is unavailable.'
    );
    await emitAudit(rec);
    throw Object.assign(new Error(rec.reason || 'Atomic transaction support unavailable'), {
      auditRecord: rec,
      code: 'failed-precondition',
    });
  }
  const safeAdminUid = sanitizeFirestoreId(params.adminUser.uid, 'admin');

  // Pre-fetch current Firestore state using chunked targeted reads (`fetchByIds`, <= 30 IDs/query)
  // when supported by the adapter, falling back to single-document reads for legacy mocks.
  const currentCardsMap = new Map<string, Record<string, unknown> | null>();
  const currentSetsMap = new Map<string, Record<string, unknown> | null>();

  const cardLookupIds = Array.from(
    new Set([...plan.cardsToDelete, ...plan.cardsToRestore.map((d) => d.id)])
  );
  const setLookupIds = Array.from(
    new Set([...plan.setsToDelete, ...plan.setsToRestore.map((d) => d.id)])
  );

  if (adapter.fetchByIds) {
    for (let i = 0; i < cardLookupIds.length; i += TARGETED_LOOKUP_CHUNK_SIZE) {
      const chunk = cardLookupIds.slice(i, i + TARGETED_LOOKUP_CHUNK_SIZE);
      if (chunk.length === 0) continue;
      const res = await adapter.fetchByIds('catalogCards', chunk);
      for (const id of chunk) {
        currentCardsMap.set(id, res.found.get(id) ?? null);
      }
    }
    for (let i = 0; i < setLookupIds.length; i += TARGETED_LOOKUP_CHUNK_SIZE) {
      const chunk = setLookupIds.slice(i, i + TARGETED_LOOKUP_CHUNK_SIZE);
      if (chunk.length === 0) continue;
      const res = await adapter.fetchByIds('catalogSets', chunk);
      for (const id of chunk) {
        currentSetsMap.set(id, res.found.get(id) ?? null);
      }
    }
  } else {
    for (const id of cardLookupIds) {
      currentCardsMap.set(id, await adapter.getDocument('catalogCards', id));
    }
    for (const id of setLookupIds) {
      currentSetsMap.set(id, await adapter.getDocument('catalogSets', id));
    }
  }

  const ops: Array<
    FirestoreRollbackWriteOp & {
      expectedPostImportHash: string;
      backupDocData?: Record<string, unknown>;
    }
  > = [];
  const skippedCardIds: string[] = [];
  const skippedSetCodes: string[] = [];
  const conflicts: CatalogRollbackConflictDetail[] = [];
  const restoreSchemaErrors: string[] = [];

  const batchCardHashes = params.batchManifest?.postImportCardHashes || {};
  const batchSetHashes = params.batchManifest?.postImportSetHashes || {};

  const checkDocConcurrencyAndCompatibility = async (args: {
    entityType: 'card' | 'set';
    collectionName: 'catalogCards' | 'catalogSets';
    id: string;
    mode: 'delete' | 'restore';
    current: Record<string, unknown> | null;
    expectedHash: string | undefined;
    backupDoc?: CatalogBackupDocRecord;
  }): Promise<'apply' | 'skip' | 'conflict' | 'schema_invalid'> => {
    const { entityType, collectionName, id, mode, current, expectedHash, backupDoc } = args;
    if (!expectedHash) {
      conflicts.push({
        entityType,
        id,
        reason: `${collectionName}/${id}: batch manifest is missing recorded post-import SHA-256 state hash.`,
      });
      return 'conflict';
    }

    if (mode === 'delete') {
      if (!current) {
        return 'skip';
      }
      const actualHash = await computeCatalogDocumentStateHash(current, { stripTimestamps: true });
      if (actualHash !== expectedHash) {
        conflicts.push({
          entityType,
          id,
          reason: `${collectionName}/${id} was modified after batch commit (expected ${expectedHash.slice(
            0,
            12
          )}, actual ${actualHash.slice(0, 12)}).`,
          expectedHash,
          actualHash,
        });
        return 'conflict';
      }
      return 'apply';
    }

    // mode === 'restore'
    if (!current) {
      conflicts.push({
        entityType,
        id,
        reason: `${collectionName}/${id} was concurrently deleted after batch commit; refusing restore overwrite.`,
        expectedHash,
      });
      return 'conflict';
    }

    if (
      backupDoc &&
      canonicalJsonStringify(normalizeForDeterministicJson(stripTimestampFields(current))) ===
        canonicalJsonStringify(normalizeForDeterministicJson(stripTimestampFields(backupDoc.data)))
    ) {
      return 'skip';
    }

    const compat = validateFirestoreRestoreCompatibility(
      collectionName,
      id,
      backupDoc!.data,
      current,
      true
    );
    if (!compat.valid) {
      restoreSchemaErrors.push(
        compat.reason || `${collectionName}/${id} failed firestore.rules restore compatibility check.`
      );
      return 'schema_invalid';
    }

    const actualHash = await computeCatalogDocumentStateHash(current, { stripTimestamps: true });
    if (actualHash !== expectedHash) {
      conflicts.push({
        entityType,
        id,
        reason: `${collectionName}/${id} was modified after batch commit (expected ${expectedHash.slice(
          0,
          12
        )}, actual ${actualHash.slice(0, 12)}).`,
        expectedHash,
        actualHash,
      });
      return 'conflict';
    }

    return 'apply';
  };

  for (const cardId of plan.cardsToDelete) {
    const current = currentCardsMap.get(cardId) ?? null;
    const status = await checkDocConcurrencyAndCompatibility({
      entityType: 'card',
      collectionName: 'catalogCards',
      id: cardId,
      mode: 'delete',
      current,
      expectedHash: batchCardHashes[cardId],
    });
    if (status === 'skip') {
      skippedCardIds.push(cardId);
      continue;
    }
    if (status === 'apply') {
      ops.push({
        type: 'delete',
        collectionName: 'catalogCards',
        id: cardId,
        expectedPostImportHash: batchCardHashes[cardId],
      });
    }
  }

  for (const backupDoc of plan.cardsToRestore) {
    const current = currentCardsMap.get(backupDoc.id) ?? null;
    const status = await checkDocConcurrencyAndCompatibility({
      entityType: 'card',
      collectionName: 'catalogCards',
      id: backupDoc.id,
      mode: 'restore',
      current,
      expectedHash: batchCardHashes[backupDoc.id],
      backupDoc,
    });
    if (status === 'skip') {
      skippedCardIds.push(backupDoc.id);
      continue;
    }
    if (status === 'apply') {
      ops.push({
        type: 'update',
        collectionName: 'catalogCards',
        id: backupDoc.id,
        expectedPostImportHash: batchCardHashes[backupDoc.id],
        backupDocData: backupDoc.data,
        data: hydrateFirestoreRestoreFields(backupDoc.data, {
          collectionName: 'catalogCards',
          adminUid: safeAdminUid,
          forUpdate: true,
        }),
      });
    }
  }

  for (const setCode of plan.setsToDelete) {
    const current = currentSetsMap.get(setCode) ?? null;
    const status = await checkDocConcurrencyAndCompatibility({
      entityType: 'set',
      collectionName: 'catalogSets',
      id: setCode,
      mode: 'delete',
      current,
      expectedHash: batchSetHashes[setCode],
    });
    if (status === 'skip') {
      skippedSetCodes.push(setCode);
      continue;
    }
    if (status === 'apply') {
      ops.push({
        type: 'delete',
        collectionName: 'catalogSets',
        id: setCode,
        expectedPostImportHash: batchSetHashes[setCode],
      });
    }
  }

  for (const backupDoc of plan.setsToRestore) {
    const current = currentSetsMap.get(backupDoc.id) ?? null;
    const status = await checkDocConcurrencyAndCompatibility({
      entityType: 'set',
      collectionName: 'catalogSets',
      id: backupDoc.id,
      mode: 'restore',
      current,
      expectedHash: batchSetHashes[backupDoc.id],
      backupDoc,
    });
    if (status === 'skip') {
      skippedSetCodes.push(backupDoc.id);
      continue;
    }
    if (status === 'apply') {
      ops.push({
        type: 'update',
        collectionName: 'catalogSets',
        id: backupDoc.id,
        expectedPostImportHash: batchSetHashes[backupDoc.id],
        backupDocData: backupDoc.data,
        data: hydrateFirestoreRestoreFields(backupDoc.data, {
          collectionName: 'catalogSets',
          adminUid: safeAdminUid,
          forUpdate: true,
        }),
      });
    }
  }

  if (restoreSchemaErrors.length > 0) {
    const rec = buildRejected(`Rollback refused: ${restoreSchemaErrors.join(' ')}`);
    await emitAudit(rec);
    throw Object.assign(new Error(rec.reason || 'Restore schema validation failed'), {
      auditRecord: rec,
      code: 'failed-precondition',
    });
  }

  const buildConflictAudit = (
    conflictList: CatalogRollbackConflictDetail[],
    deletedC: string[],
    restoredC: string[],
    deletedS: string[],
    restoredS: string[],
    progress?: CatalogRollbackChunkProgress
  ): CatalogRollbackAuditRecord => ({
    rollbackId,
    batchId: params.batchManifest!.batchId,
    backupId: params.backup!.backupId,
    backupSha256: params.backup!.manifest.payloadSha256,
    target: 'firestore',
    executedByUid: params.adminUser.uid,
    executedByEmail: params.adminUser.email || undefined,
    requestedCardIds: [...params.requestedCardIds],
    requestedSetCodes: [...params.requestedSetCodes],
    deletedCardIds: deletedC,
    restoredCardIds: restoredC,
    deletedSetCodes: deletedS,
    restoredSetCodes: restoredS,
    skippedAlreadyRolledBackCardIds: skippedCardIds,
    skippedAlreadyRolledBackSetCodes: skippedSetCodes,
    conflictedCardIds: conflictList.filter((c) => c.entityType === 'card').map((c) => c.id),
    conflictedSetCodes: conflictList.filter((c) => c.entityType === 'set').map((c) => c.id),
    conflictDetails: conflictList,
    status: 'concurrent_modification_conflict',
    reason: `Rollback aborted due to concurrent modification conflict: ${conflictList
      .map((c) => c.reason)
      .join(' ')}`,
    ...(progress ? { chunkProgress: progress } : {}),
    timestamp: new Date().toISOString(),
  });

  if (conflicts.length > 0) {
    const conflictAudit = buildConflictAudit(conflicts, [], [], [], []);
    await emitAudit(conflictAudit);
    throw Object.assign(new Error(conflictAudit.reason || 'Concurrent modification conflict'), {
      auditRecord: conflictAudit,
      code: 'aborted',
    });
  }

  const deletedCardIds: string[] = [];
  const restoredCardIds: string[] = [];
  const deletedSetCodes: string[] = [];
  const restoredSetCodes: string[] = [];

  const chunkSize = Math.max(1, Math.floor(params.writeBatchChunkSize ?? BATCH_CHUNK_SIZE));
  const chunks: Array<typeof ops> = [];
  for (let i = 0; i < ops.length; i += chunkSize) {
    chunks.push(ops.slice(i, i + chunkSize));
  }

  const chunkResults: CatalogRollbackChunkResult[] = [];
  const chunkProgress: CatalogRollbackChunkProgress = {
    totalChunks: chunks.length,
    completedChunks: 0,
    committedOpsCount: 0,
    failedOpsCount: 0,
    chunkResults,
  };

  const applyCommittedCacheInvalidation = async () => {
    if (
      deletedCardIds.length === 0 &&
      restoredCardIds.length === 0 &&
      deletedSetCodes.length === 0 &&
      restoredSetCodes.length === 0
    ) {
      return;
    }
    invalidatePublishedCatalogCache();
    const hasDeleteOnlyChanges =
      (deletedCardIds.length > 0 || deletedSetCodes.length > 0) &&
      restoredCardIds.length === 0 &&
      restoredSetCodes.length === 0;
    const invalidationPayload = hasDeleteOnlyChanges
      ? {
          deleteCardIds: [...deletedCardIds],
          deleteSetCodes: [...deletedSetCodes],
        }
      : {};
    if (params.invalidateServerCache) {
      await Promise.resolve(params.invalidateServerCache(invalidationPayload)).catch(() => {});
    } else {
      await notifyServerPublishedCatalogInvalidation(invalidationPayload);
    }
  };

  class TxConflictError extends Error {
    conflict: CatalogRollbackConflictDetail;
    constructor(conflict: CatalogRollbackConflictDetail) {
      super(conflict.reason);
      this.conflict = conflict;
    }
  }

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    const chunk = chunks[chunkIndex];
    const chunkCardIds = chunk
      .filter((op) => op.collectionName === 'catalogCards')
      .map((op) => op.id);
    const chunkSetCodes = chunk
      .filter((op) => op.collectionName === 'catalogSets')
      .map((op) => op.id);

    try {
      const appliedInChunk = await adapter.runInTransaction!(async (tx) => {
        const activeOps: Array<(typeof chunk)[number]> = [];
        const txReads = await Promise.all(
          chunk.map(async (op) => ({
            op,
            latest: await tx.getDocument(op.collectionName, op.id),
          }))
        );
        for (const { op, latest } of txReads) {
          if (op.type === 'delete') {
            if (!latest) continue;
            const actualHash = await computeCatalogDocumentStateHash(latest, {
              stripTimestamps: true,
            });
            if (actualHash !== op.expectedPostImportHash) {
              throw new TxConflictError({
                entityType: op.collectionName === 'catalogCards' ? 'card' : 'set',
                id: op.id,
                reason: `${op.collectionName}/${op.id} changed inside transaction before delete (expected ${op.expectedPostImportHash.slice(
                  0,
                  12
                )}, actual ${actualHash.slice(0, 12)}).`,
                expectedHash: op.expectedPostImportHash,
                actualHash,
              });
            }
            activeOps.push(op);
          } else {
            if (!latest) {
              throw new TxConflictError({
                entityType: op.collectionName === 'catalogCards' ? 'card' : 'set',
                id: op.id,
                reason: `${op.collectionName}/${op.id} was deleted before restore transaction.`,
                expectedHash: op.expectedPostImportHash,
              });
            }
            if (
              op.backupDocData &&
              canonicalJsonStringify(normalizeForDeterministicJson(stripTimestampFields(latest))) ===
                canonicalJsonStringify(
                  normalizeForDeterministicJson(stripTimestampFields(op.backupDocData))
                )
            ) {
              continue;
            }
            if (op.backupDocData) {
              const compat = validateFirestoreRestoreCompatibility(
                op.collectionName,
                op.id,
                op.backupDocData,
                latest,
                true
              );
              if (!compat.valid) {
                throw new Error(compat.reason || 'Restore compatibility failed inside transaction.');
              }
            }
            const actualHash = await computeCatalogDocumentStateHash(latest, {
              stripTimestamps: true,
            });
            if (actualHash !== op.expectedPostImportHash) {
              throw new TxConflictError({
                entityType: op.collectionName === 'catalogCards' ? 'card' : 'set',
                id: op.id,
                reason: `${op.collectionName}/${op.id} changed inside transaction before restore (expected ${op.expectedPostImportHash.slice(
                  0,
                  12
                )}, actual ${actualHash.slice(0, 12)}).`,
                expectedHash: op.expectedPostImportHash,
                actualHash,
              });
            }
            activeOps.push(op);
          }
        }
        if (activeOps.length > 0) {
          tx.applyOperations(activeOps);
        }
        return activeOps;
      });

      chunkProgress.completedChunks += 1;
      chunkProgress.committedOpsCount += appliedInChunk.length;
      chunkResults.push({
        chunkIndex,
        status: 'committed',
        cardIds: chunkCardIds,
        setCodes: chunkSetCodes,
      });
      for (const op of appliedInChunk) {
        if (op.collectionName === 'catalogCards') {
          if (op.type === 'delete') deletedCardIds.push(op.id);
          else restoredCardIds.push(op.id);
        } else {
          if (op.type === 'delete') deletedSetCodes.push(op.id);
          else restoredSetCodes.push(op.id);
        }
      }
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      chunkProgress.failedOpsCount += chunk.length;
      chunkResults.push({
        chunkIndex,
        status: 'failed',
        cardIds: chunkCardIds,
        setCodes: chunkSetCodes,
        error: errorMsg,
      });

      if (chunkProgress.completedChunks > 0) {
        await applyCommittedCacheInvalidation();
      }

      if (err instanceof TxConflictError) {
        const conflictAudit = buildConflictAudit(
          [err.conflict],
          deletedCardIds,
          restoredCardIds,
          deletedSetCodes,
          restoredSetCodes,
          chunkProgress
        );
        await emitAudit(conflictAudit);
        throw Object.assign(new Error(conflictAudit.reason || errorMsg), {
          auditRecord: conflictAudit,
          code: 'aborted',
        });
      }

      const partialAudit: CatalogRollbackAuditRecord = {
        rollbackId,
        batchId: params.batchManifest!.batchId,
        backupId: params.backup!.backupId,
        backupSha256: params.backup!.manifest.payloadSha256,
        target: 'firestore',
        executedByUid: params.adminUser.uid,
        executedByEmail: params.adminUser.email || undefined,
        requestedCardIds: [...params.requestedCardIds],
        requestedSetCodes: [...params.requestedSetCodes],
        deletedCardIds,
        restoredCardIds,
        deletedSetCodes,
        restoredSetCodes,
        skippedAlreadyRolledBackCardIds: skippedCardIds,
        skippedAlreadyRolledBackSetCodes: skippedSetCodes,
        status: 'partial_failed',
        reason: `Rollback halted at chunk ${chunkIndex + 1}/${chunks.length} (${chunkProgress.completedChunks} chunk(s) committed): ${errorMsg}`,
        chunkProgress,
        timestamp: new Date().toISOString(),
      };
      await emitAudit(partialAudit);
      throw Object.assign(new Error(partialAudit.reason || errorMsg), {
        auditRecord: partialAudit,
        code: 'aborted',
      });
    }
  }

  const totalAppliedWrites =
    deletedCardIds.length +
    restoredCardIds.length +
    deletedSetCodes.length +
    restoredSetCodes.length;

  if (totalAppliedWrites > 0) {
    await applyCommittedCacheInvalidation();
  }

  const audit: CatalogRollbackAuditRecord = {
    rollbackId,
    batchId: params.batchManifest!.batchId,
    backupId: params.backup!.backupId,
    backupSha256: params.backup!.manifest.payloadSha256,
    target: 'firestore',
    executedByUid: params.adminUser.uid,
    executedByEmail: params.adminUser.email || undefined,
    requestedCardIds: [...params.requestedCardIds],
    requestedSetCodes: [...params.requestedSetCodes],
    deletedCardIds,
    restoredCardIds,
    deletedSetCodes,
    restoredSetCodes,
    skippedAlreadyRolledBackCardIds: skippedCardIds,
    skippedAlreadyRolledBackSetCodes: skippedSetCodes,
    status: totalAppliedWrites === 0 ? 'already_rolled_back' : 'completed',
    chunkProgress: totalAppliedWrites > 0 ? chunkProgress : undefined,
    timestamp: nowIso,
  };
  await emitAudit(audit);
  return audit;
}

function stripTimestampFields(docData: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(docData)) {
    if (k === 'createdAt' || k === 'updatedAt' || k === 'importedByUid' || k === 'updatedByUid') {
      continue;
    }
    out[k] = v;
  }
  return out;
}
