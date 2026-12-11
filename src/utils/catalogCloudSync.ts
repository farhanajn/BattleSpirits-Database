import {
  Timestamp,
  collection,
  doc,
  documentId,
  getDoc,
  getDocs,
  query,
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
  type CatalogImportBatchRecord,
  type CatalogRollbackAuditRecord,
  buildCatalogBackupBundle,
  canonicalJsonStringify,
  normalizeForDeterministicJson,
  planSelectiveCatalogRollback,
  verifyCatalogBackupBundle,
} from './catalogBackupAndRollback';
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
  guardFirestoreWrite,
  isCloudQuotaCooldownActive,
  isCloudWriteCooldownActive,
  isFirestoreQuotaError,
  markCloudQuotaExhausted,
} from './firestoreQuota';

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
const PUBLISHED_CATALOG_CACHE_TTL_MS = 30 * 60 * 1000;
const PUBLISHED_CATALOG_ENDPOINT = '/api/catalog/published';

interface PublishedCatalogCachePayload {
  fetchedAt: number;
  etag?: string;
  revision?: string;
  sets: ProductSet[];
  cards: BattleSpiritsCard[];
}

function readPublishedCatalogCache(): PublishedCatalogCachePayload | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(PUBLISHED_CATALOG_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PublishedCatalogCachePayload;
    if (!parsed || !Array.isArray(parsed.sets) || !Array.isArray(parsed.cards)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function writePublishedCatalogCache(
  sets: ProductSet[],
  cards: BattleSpiritsCard[],
  meta?: { etag?: string; revision?: string }
): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const payload: PublishedCatalogCachePayload = {
      fetchedAt: Date.now(),
      ...(meta?.etag ? { etag: meta.etag } : {}),
      ...(meta?.revision ? { revision: meta.revision } : {}),
      sets,
      cards,
    };
    localStorage.setItem(PUBLISHED_CATALOG_CACHE_KEY, JSON.stringify(payload));
  } catch {
    // ignore quota/storage errors
  }
}

export function invalidatePublishedCatalogCache(): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(PUBLISHED_CATALOG_CACHE_KEY);
    }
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

export async function fetchPublishedCatalogAdditions(options?: {
  forceRefresh?: boolean;
  endpoint?: string;
  httpFetch?: typeof fetch;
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
  if (isCloudQuotaCooldownActive()) {
    return cached ? { sets: cached.sets, cards: cached.cards } : { sets: [], cards: [] };
  }
  if (
    !options?.forceRefresh &&
    cached &&
    Date.now() - cached.fetchedAt < PUBLISHED_CATALOG_CACHE_TTL_MS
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
        writePublishedCatalogCache(res.sets, res.cards, {
          etag: res.etag,
          revision: res.revision,
        });
        return { sets: res.sets, cards: res.cards };
      } catch (err) {
        if (isFirestoreQuotaError(err)) {
          markCloudQuotaExhausted();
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
      if (res.status === 304 && cached) {
        writePublishedCatalogCache(cached.sets, cached.cards, {
          etag: res.headers?.get?.('etag') || cached.etag,
          revision: cached.revision,
        });
        return { sets: cached.sets, cards: cached.cards };
      }

      if (!res.ok) {
        return cached ? { sets: cached.sets, cards: cached.cards } : { sets: [], cards: [] };
      }

      const payload = (await res.json()) as {
        unchanged?: boolean;
        sets?: ProductSet[];
        cards?: BattleSpiritsCard[];
        etag?: string;
        revision?: string;
        quotaCooldownActive?: boolean;
      };

      if (payload?.unchanged && cached) {
        writePublishedCatalogCache(cached.sets, cached.cards, {
          etag: payload.etag || res.headers?.get?.('etag') || cached.etag,
          revision: payload.revision || cached.revision,
        });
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

      if (payload?.quotaCooldownActive && sets.length === 0 && cards.length === 0 && cached) {
        return { sets: cached.sets, cards: cached.cards };
      }

      writePublishedCatalogCache(sets, cards, {
        etag: payload?.etag || res.headers?.get?.('etag') || undefined,
        revision: payload?.revision,
      });
      return { sets, cards };
    } catch (err) {
      if (isFirestoreQuotaError(err)) {
        markCloudQuotaExhausted();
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

function hasCardIdentityCollision(
  existingCard: Record<string, unknown>,
  incomingCard: { safeId: string; cardNumber: string; name: string }
): boolean {
  const existingNum = String(existingCard.cardNumber || '').trim().toUpperCase();
  const incomingNum = String(incomingCard.cardNumber || '').trim().toUpperCase();
  const isGeneric = (v: string) => !v || v === 'WIKI';
  if (!isGeneric(existingNum) && !isGeneric(incomingNum) && existingNum !== incomingNum) {
    return true;
  }
  return false;
}

export interface PublishCatalogOptions {
  sessionCache?: CatalogCloudSyncSessionCache;
  skipExistingOverwrite?: boolean;
  backupId?: string;
  backupSha256?: string;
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
  const safeAdminUid = sanitizeFirestoreId(adminUid, 'admin');
  let pushedSets = 0;
  let pushedCards = 0;
  let skippedUnchangedSets = 0;
  let skippedUnchangedCards = 0;
  let readOperations = 0;
  const skippedExistingSetCodes: string[] = [];
  const skippedExistingCardIds: string[] = [];
  const collisionCardIds: string[] = [];
  const failedSets: PublishCatalogResult['failedSets'] = [];
  const failedCards: PublishCatalogResult['failedCards'] = [];
  const failures: FirestoreSyncFailureDetail[] = [];
  const createdSetCodes: string[] = [];
  const updatedSetCodes: string[] = [];
  const createdCardIds: string[] = [];
  const updatedCardIds: string[] = [];
  const committedSets: ProductSet[] = [];
  const committedCards: BattleSpiritsCard[] = [];

  const adapter = options?.adapter ?? createLivePublishCatalogFirestoreAdapter();
  const session = options?.sessionCache ?? createCatalogCloudSyncSessionCache();
  const skipExistingOverwrite = Boolean(options?.skipExistingOverwrite);

  // Deduplicate incoming sets & cards first so we only check exact target IDs
  const preparedSets: Array<{
    safeCode: string;
    sourceSet: ProductSet;
    basePayload: Record<string, unknown>;
  }> = [];
  const seenSetCodes = new Set<string>();
  for (const s of sets) {
    const safeCode = sanitizeFirestoreId(s.setCode, 'set', 48);
    if (seenSetCodes.has(safeCode)) continue;
    seenSetCodes.add(safeCode);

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

    preparedSets.push({ safeCode, sourceSet: s, basePayload });
  }

  const preparedCards: Array<{
    safeId: string;
    sourceCard: BattleSpiritsCard;
    basePayload: Record<string, unknown>;
    payloadJson: string;
  }> = [];
  const seenCardIds = new Set<string>();
  for (const c of cards) {
    const safeId = sanitizeFirestoreId(c.id, 'card', 128);
    if (seenCardIds.has(safeId)) continue;
    seenCardIds.add(safeId);

    const primaryColor: CardColor = VALID_COLORS.includes(c.color) ? c.color : 'Red';
    const secondaryColor: CardColor | '' =
      c.secondaryColor && VALID_COLORS.includes(c.secondaryColor) ? c.secondaryColor : '';
    const colors = (c.colors && c.colors.length > 0 ? c.colors : [primaryColor])
      .filter((col) => VALID_COLORS.includes(col))
      .slice(0, 6);
    const formats = normalizeValidFormats(c.formats);
    const cardType: CardType = VALID_TYPES.includes(c.type) ? c.type : 'Spirit';
    const payloadJson = buildCompactCardPayloadJson(c, safeId);

    const basePayload: Record<string, unknown> = {
      id: safeId,
      cardNumber: String(c.cardNumber || safeId).slice(0, 64) || safeId,
      name: String(c.name || c.jpName || safeId).slice(0, 200) || safeId,
      jpName: String(c.jpName || '').slice(0, 200),
      color: primaryColor,
      secondaryColor,
      colors: colors.length > 0 ? colors : [primaryColor],
      type: cardType,
      subtypeLabel: String(c.subtypeLabel || '').slice(0, 80),
      rarity: String(c.rarity || 'C').slice(0, 16) || 'C',
      setCode: String(c.setCode || 'WIKI').slice(0, 64) || 'WIKI',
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

    preparedCards.push({ safeId, sourceCard: c, basePayload, payloadJson });
  }

  let quotaHit = isCloudWriteCooldownActive() || isCloudQuotaCooldownActive();
  let setLookupFailed = false;
  let cardLookupFailed = false;

  // Targeted lookup ONLY for incoming setCodes not already verified in this session cache
  const uncheckedSetCodes = preparedSets
    .map((s) => s.safeCode)
    .filter((code) => !session.checkedSetCodes.has(code));
  if (uncheckedSetCodes.length > 0 && !quotaHit) {
    try {
      const res = await adapter.fetchByIds('catalogSets', uncheckedSetCodes);
      readOperations += res.readOperations;
      for (const code of uncheckedSetCodes) {
        session.checkedSetCodes.add(code);
        const existing = res.found.get(code);
        if (existing) session.existingSetsById.set(code, existing);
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
      for (const code of uncheckedSetCodes) {
        failedSets.push({
          setCode: code,
          error: info.message,
          diagnosticCategory: info.diagnosticCategory,
          recoverable: info.recoverable,
          recommendedAction: info.recommendedAction,
        });
      }
      failures.push({
        id: uncheckedSetCodes[0] || 'catalogSets',
        entityType: 'set',
        error: info.message,
        diagnosticCategory: info.diagnosticCategory,
        recoverable: info.recoverable,
        recommendedAction: info.recommendedAction,
      });
    }
  }

  // Targeted lookup ONLY for incoming cardIds not already verified in this session cache
  const uncheckedCardIds = preparedCards
    .map((c) => c.safeId)
    .filter((id) => !session.checkedCardIds.has(id));
  if (uncheckedCardIds.length > 0 && !quotaHit) {
    try {
      const res = await adapter.fetchByIds('catalogCards', uncheckedCardIds);
      readOperations += res.readOperations;
      for (const id of uncheckedCardIds) {
        session.checkedCardIds.add(id);
        const existing = res.found.get(id);
        if (existing) session.existingCardsById.set(id, existing);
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
      for (const id of uncheckedCardIds) {
        failedCards.push({
          cardId: id,
          error: info.message,
          diagnosticCategory: info.diagnosticCategory,
          recoverable: info.recoverable,
          recommendedAction: info.recommendedAction,
        });
      }
      failures.push({
        id: uncheckedCardIds[0] || 'catalogCards',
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
      }
      setEntries.push({
        ...entry,
        existsInCloud: Boolean(existingSet),
      });
    }
  }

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
        if (item.existsInCloud) updatedSetCodes.push(item.safeCode);
        else createdSetCodes.push(item.safeCode);
        session.checkedSetCodes.add(item.safeCode);
        session.existingSetsById.set(item.safeCode, item.basePayload);
        committedSets.push(item.sourceSet);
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
          if (item.existsInCloud) updatedSetCodes.push(item.safeCode);
          else createdSetCodes.push(item.safeCode);
          session.checkedSetCodes.add(item.safeCode);
          session.existingSetsById.set(item.safeCode, item.basePayload);
          committedSets.push(item.sourceSet);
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

  const cardEntries: Array<{
    safeId: string;
    sourceCard: BattleSpiritsCard;
    basePayload: Record<string, unknown>;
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
            cardNumber: String(entry.basePayload.cardNumber || ''),
            name: String(entry.basePayload.name || ''),
          })
        ) {
          collisionCardIds.push(entry.safeId);
          failedCards.push({
            cardId: entry.safeId,
            error: `Collision detected: existing Firestore document ${entry.safeId} (${String(
              existingCard.cardNumber || 'unknown'
            )}) does not match incoming cardNumber ${String(entry.basePayload.cardNumber || '')}.`,
            diagnosticCategory: 'invalid_or_unsafe',
            recoverable: false,
            recommendedAction:
              'Preserved existing Firestore record to prevent accidental overwrite. Resolve ID collision before retrying.',
          });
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
      }
      cardEntries.push({
        safeId: entry.safeId,
        sourceCard: entry.sourceCard,
        basePayload: entry.basePayload,
        existsInCloud: Boolean(existingCard),
      });
    }
  }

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
        if (item.existsInCloud) updatedCardIds.push(item.safeId);
        else createdCardIds.push(item.safeId);
        session.checkedCardIds.add(item.safeId);
        session.existingCardsById.set(item.safeId, item.basePayload);
        committedCards.push(item.sourceCard);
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
          if (item.existsInCloud) updatedCardIds.push(item.safeId);
          else createdCardIds.push(item.safeId);
          session.checkedCardIds.add(item.safeId);
          session.existingCardsById.set(item.safeId, item.basePayload);
          committedCards.push(item.sourceCard);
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
    createdAt: new Date().toISOString(),
    status: failedSets.length === 0 && failedCards.length === 0 ? 'committed' : 'interrupted',
    ...(options?.backupId ? { backupId: options.backupId } : {}),
    ...(options?.backupSha256 ? { backupSha256: options.backupSha256 } : {}),
    createdCardIds: Array.from(new Set(createdCardIds)),
    updatedCardIds: Array.from(new Set(updatedCardIds)),
    createdSetCodes: Array.from(new Set(createdSetCodes)),
    updatedSetCodes: Array.from(new Set(updatedSetCodes)),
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

export interface FirestoreBackupRollbackAdapter {
  readCollection: (
    collectionName: 'catalogSets' | 'catalogCards'
  ) => Promise<FirestoreCollectionReadOutcome>;
  getDocument: (
    collectionName: 'catalogSets' | 'catalogCards',
    id: string
  ) => Promise<Record<string, unknown> | null>;
  commitOperations: (ops: FirestoreRollbackWriteOp[]) => Promise<void>;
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
  const projectId = options?.projectId || firebaseConfig.projectId || 'totemic-day-3xq1s';
  const databaseId =
    options?.databaseId ||
    firebaseConfig.firestoreDatabaseId ||
    'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0';
  const adapter = options?.adapter ?? createLiveFirestoreBackupRollbackAdapter();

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
  });

  return { bundle, verification };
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
  adapter?: FirestoreBackupRollbackAdapter;
  auditSink?: CatalogRollbackAuditRecord[];
}): Promise<CatalogRollbackAuditRecord> {
  const nowIso = new Date().toISOString();
  const rollbackId = `rollback-firestore-${Date.now().toString(36)}`;
  const projectId = params.projectId || firebaseConfig.projectId || 'totemic-day-3xq1s';
  const databaseId =
    params.databaseId ||
    firebaseConfig.firestoreDatabaseId ||
    'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0';

  const recordRejected = (reason: string): CatalogRollbackAuditRecord => {
    const rec: CatalogRollbackAuditRecord = {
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
    };
    params.auditSink?.push(rec);
    return rec;
  };

  if (!isAuthorizedAdminCaller(params.adminUser)) {
    const rec = recordRejected('Unauthorized: verified Admin privileges are required.');
    throw Object.assign(new Error(rec.reason), { auditRecord: rec, code: 'permission-denied' });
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
    const rec = recordRejected(plan.reason || 'Selective rollback validation failed.');
    throw Object.assign(new Error(rec.reason), { auditRecord: rec, code: 'failed-precondition' });
  }

  const adapter = params.adapter ?? createLiveFirestoreBackupRollbackAdapter();
  const safeAdminUid = sanitizeFirestoreId(params.adminUser.uid, 'admin');

  const ops: FirestoreRollbackWriteOp[] = [];
  const deletedCardIds: string[] = [];
  const restoredCardIds: string[] = [];
  const deletedSetCodes: string[] = [];
  const restoredSetCodes: string[] = [];
  const skippedCardIds: string[] = [];
  const skippedSetCodes: string[] = [];

  for (const cardId of plan.cardsToDelete) {
    const current = await adapter.getDocument('catalogCards', cardId);
    if (!current) {
      skippedCardIds.push(cardId);
      continue;
    }
    ops.push({ type: 'delete', collectionName: 'catalogCards', id: cardId });
    deletedCardIds.push(cardId);
  }

  for (const backupDoc of plan.cardsToRestore) {
    const current = await adapter.getDocument('catalogCards', backupDoc.id);
    if (
      current &&
      canonicalJsonStringify(normalizeForDeterministicJson(stripTimestampFields(current))) ===
        canonicalJsonStringify(normalizeForDeterministicJson(stripTimestampFields(backupDoc.data)))
    ) {
      skippedCardIds.push(backupDoc.id);
      continue;
    }
    const forUpdate = Boolean(current);
    ops.push({
      type: forUpdate ? 'update' : 'set',
      collectionName: 'catalogCards',
      id: backupDoc.id,
      data: hydrateFirestoreRestoreFields(backupDoc.data, {
        collectionName: 'catalogCards',
        adminUid: safeAdminUid,
        forUpdate,
      }),
    });
    restoredCardIds.push(backupDoc.id);
  }

  for (const setCode of plan.setsToDelete) {
    const current = await adapter.getDocument('catalogSets', setCode);
    if (!current) {
      skippedSetCodes.push(setCode);
      continue;
    }
    ops.push({ type: 'delete', collectionName: 'catalogSets', id: setCode });
    deletedSetCodes.push(setCode);
  }

  for (const backupDoc of plan.setsToRestore) {
    const current = await adapter.getDocument('catalogSets', backupDoc.id);
    if (
      current &&
      canonicalJsonStringify(normalizeForDeterministicJson(stripTimestampFields(current))) ===
        canonicalJsonStringify(normalizeForDeterministicJson(stripTimestampFields(backupDoc.data)))
    ) {
      skippedSetCodes.push(backupDoc.id);
      continue;
    }
    const forUpdate = Boolean(current);
    ops.push({
      type: forUpdate ? 'update' : 'set',
      collectionName: 'catalogSets',
      id: backupDoc.id,
      data: hydrateFirestoreRestoreFields(backupDoc.data, {
        collectionName: 'catalogSets',
        adminUid: safeAdminUid,
        forUpdate,
      }),
    });
    restoredSetCodes.push(backupDoc.id);
  }

  if (ops.length > 0) {
    await adapter.commitOperations(ops);
    invalidatePublishedCatalogCache();
    void notifyServerPublishedCatalogInvalidation({
      deleteCardIds: deletedCardIds,
      deleteSetCodes: deletedSetCodes,
    });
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
    status: ops.length === 0 ? 'already_rolled_back' : 'completed',
    timestamp: nowIso,
  };
  params.auditSink?.push(audit);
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
