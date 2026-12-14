import firebaseConfig from '../../firebase-applet-config.json';
import {
  type BackupVerificationResult,
  type CatalogBackupBundle,
  type CatalogBackupMode,
  type CatalogBackupSource,
  type CatalogImportBatchRecord,
  type CatalogRollbackAuditRecord,
  verifyCatalogBackupBundle,
} from './catalogBackupAndRollback';

const DB_NAME = 'bsdatabase_backup_store_db';
const DB_VERSION = 1;
const STORE_BACKUPS = 'backups';
const STORE_BATCHES = 'batches';
const STORE_AUDITS = 'audits';

const DEFAULT_PROJECT_ID = firebaseConfig.projectId || 'totemic-day-3xq1s';
const DEFAULT_DATABASE_ID =
  firebaseConfig.firestoreDatabaseId ||
  'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0';

const MAX_IMPORT_JSON_BYTES = 25 * 1024 * 1024;
const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface CatalogBackupStoreOptions {
  indexedDBFactory?: IDBFactory;
}

interface StoredBackupRecord {
  backupId: string;
  source: CatalogBackupSource;
  createdAt: string;
  storedAt: string;
  bundle: CatalogBackupBundle;
}

interface StoredBatchRecord extends CatalogImportBatchRecord {
  storeTarget?: CatalogBackupSource;
  storedAt: string;
}

interface StoredAuditRecord extends CatalogRollbackAuditRecord {
  storedAt: string;
}

export interface PersistedBackupStoreSnapshot {
  backups: CatalogBackupBundle[];
  batches: CatalogImportBatchRecord[];
  batchTargets: Record<string, CatalogBackupSource>;
  audits: CatalogRollbackAuditRecord[];
  indexedDbAvailable: boolean;
}

function resolveIndexedDB(options?: CatalogBackupStoreOptions): IDBFactory | null {
  if (options?.indexedDBFactory) return options.indexedDBFactory;
  if (typeof globalThis !== 'undefined' && typeof globalThis.indexedDB !== 'undefined') {
    return globalThis.indexedDB;
  }
  if (typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined') {
    return window.indexedDB;
  }
  return null;
}

function openBackupStoreDB(options?: CatalogBackupStoreOptions): Promise<IDBDatabase | null> {
  const idb = resolveIndexedDB(options);
  if (!idb) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = idb.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_BACKUPS)) {
          db.createObjectStore(STORE_BACKUPS, { keyPath: 'backupId' });
        }
        if (!db.objectStoreNames.contains(STORE_BATCHES)) {
          db.createObjectStore(STORE_BATCHES, { keyPath: 'batchId' });
        }
        if (!db.objectStoreNames.contains(STORE_AUDITS)) {
          db.createObjectStore(STORE_AUDITS, { keyPath: 'rollbackId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function idbPutRecord<T extends object>(
  storeName: string,
  record: T,
  options?: CatalogBackupStoreOptions
): Promise<boolean> {
  const db = await openBackupStoreDB(options);
  if (!db) return false;
  try {
    return await new Promise<boolean>((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).put(record);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  } finally {
    try {
      db.close();
    } catch {
      // ignore close errors
    }
  }
}

async function idbGetAllRecords<T>(
  storeName: string,
  options?: CatalogBackupStoreOptions
): Promise<T[]> {
  const db = await openBackupStoreDB(options);
  if (!db) return [];
  try {
    return await new Promise<T[]>((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).getAll();
        req.onsuccess = () => {
          resolve(Array.isArray(req.result) ? (req.result as T[]) : []);
        };
        req.onerror = () => resolve([]);
      } catch {
        resolve([]);
      }
    });
  } finally {
    try {
      db.close();
    } catch {
      // ignore close errors
    }
  }
}

async function idbGetRecord<T>(
  storeName: string,
  key: string,
  options?: CatalogBackupStoreOptions
): Promise<T | null> {
  const db = await openBackupStoreDB(options);
  if (!db) return null;
  try {
    return await new Promise<T | null>((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readonly');
        const req = tx.objectStore(storeName).get(key);
        req.onsuccess = () => {
          resolve((req.result as T | undefined) ?? null);
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  } finally {
    try {
      db.close();
    } catch {
      // ignore close errors
    }
  }
}

async function idbDeleteRecord(
  storeName: string,
  key: string,
  options?: CatalogBackupStoreOptions
): Promise<boolean> {
  const db = await openBackupStoreDB(options);
  if (!db) return false;
  try {
    return await new Promise<boolean>((resolve) => {
      try {
        const tx = db.transaction(storeName, 'readwrite');
        tx.objectStore(storeName).delete(key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  } finally {
    try {
      db.close();
    } catch {
      // ignore close errors
    }
  }
}

export async function saveBackupBundleToStore(
  bundle: CatalogBackupBundle,
  options?: CatalogBackupStoreOptions
): Promise<boolean> {
  if (!bundle || typeof bundle.backupId !== 'string' || !bundle.backupId.trim()) {
    return false;
  }
  if (bundle.status !== 'complete') {
    return false;
  }
  const record: StoredBackupRecord = {
    backupId: bundle.backupId,
    source: bundle.source,
    createdAt: bundle.createdAt,
    storedAt: new Date().toISOString(),
    bundle,
  };
  return idbPutRecord(STORE_BACKUPS, record, options);
}

export async function getBackupBundleFromStore(
  backupId: string,
  options?: CatalogBackupStoreOptions
): Promise<CatalogBackupBundle | null> {
  if (!backupId || !backupId.trim()) return null;
  const rec = await idbGetRecord<StoredBackupRecord>(STORE_BACKUPS, backupId.trim(), options);
  return rec?.bundle ?? null;
}

export async function loadAllBackupBundlesFromStore(
  options?: CatalogBackupStoreOptions
): Promise<CatalogBackupBundle[]> {
  const records = await idbGetAllRecords<StoredBackupRecord>(STORE_BACKUPS, options);
  return records
    .map((r) => r?.bundle)
    .filter((b): b is CatalogBackupBundle => Boolean(b && typeof b.backupId === 'string'))
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

export async function deleteBackupBundleFromStore(
  backupId: string,
  options?: CatalogBackupStoreOptions
): Promise<boolean> {
  if (!backupId || !backupId.trim()) return false;
  return idbDeleteRecord(STORE_BACKUPS, backupId.trim(), options);
}

export async function saveBatchManifestToStore(
  manifest: CatalogImportBatchRecord,
  options?: CatalogBackupStoreOptions & { target?: CatalogBackupSource }
): Promise<boolean> {
  if (!manifest || typeof manifest.batchId !== 'string' || !manifest.batchId.trim()) {
    return false;
  }
  const record: StoredBatchRecord = {
    ...manifest,
    batchId: manifest.batchId.trim(),
    createdCardIds: Array.isArray(manifest.createdCardIds) ? [...manifest.createdCardIds] : [],
    updatedCardIds: Array.isArray(manifest.updatedCardIds) ? [...manifest.updatedCardIds] : [],
    createdSetCodes: Array.isArray(manifest.createdSetCodes) ? [...manifest.createdSetCodes] : [],
    updatedSetCodes: Array.isArray(manifest.updatedSetCodes) ? [...manifest.updatedSetCodes] : [],
    storeTarget: options?.target ?? 'firestore',
    storedAt: new Date().toISOString(),
  };
  return idbPutRecord(STORE_BATCHES, record, options);
}

export async function loadAllBatchManifestsFromStore(
  options?: CatalogBackupStoreOptions
): Promise<CatalogImportBatchRecord[]> {
  const records = await idbGetAllRecords<StoredBatchRecord>(STORE_BATCHES, options);
  return records
    .filter((r) => Boolean(r && typeof r.batchId === 'string'))
    .map((r) => {
      const { storedAt: _storedAt, storeTarget: _storeTarget, ...manifest } = r;
      return manifest;
    })
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
}

export async function saveRollbackAuditToStore(
  audit: CatalogRollbackAuditRecord,
  options?: CatalogBackupStoreOptions
): Promise<boolean> {
  if (!audit || typeof audit.rollbackId !== 'string' || !audit.rollbackId.trim()) {
    return false;
  }
  const record: StoredAuditRecord = {
    ...audit,
    rollbackId: audit.rollbackId.trim(),
    storedAt: new Date().toISOString(),
  };
  return idbPutRecord(STORE_AUDITS, record, options);
}

export async function loadAllRollbackAuditsFromStore(
  options?: CatalogBackupStoreOptions
): Promise<CatalogRollbackAuditRecord[]> {
  const records = await idbGetAllRecords<StoredAuditRecord>(STORE_AUDITS, options);
  return records
    .filter((r) => Boolean(r && typeof r.rollbackId === 'string'))
    .map((r) => {
      const { storedAt: _storedAt, ...audit } = r;
      return audit;
    })
    .sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));
}

export async function loadPersistedCatalogBackupState(
  options?: CatalogBackupStoreOptions
): Promise<PersistedBackupStoreSnapshot> {
  const idbAvailable = Boolean(resolveIndexedDB(options));
  if (!idbAvailable) {
    return {
      backups: [],
      batches: [],
      batchTargets: {},
      audits: [],
      indexedDbAvailable: false,
    };
  }
  const [backups, batchRecords, audits] = await Promise.all([
    loadAllBackupBundlesFromStore(options),
    idbGetAllRecords<StoredBatchRecord>(STORE_BATCHES, options),
    loadAllRollbackAuditsFromStore(options),
  ]);
  const batchTargets: Record<string, CatalogBackupSource> = {};
  const batches = batchRecords
    .filter((r) => Boolean(r && typeof r.batchId === 'string'))
    .map((r) => {
      batchTargets[r.batchId] = r.storeTarget === 'runtime_overlay' ? 'runtime_overlay' : 'firestore';
      const { storedAt: _storedAt, storeTarget: _storeTarget, ...manifest } = r;
      return manifest;
    })
    .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return {
    backups,
    batches,
    batchTargets,
    audits,
    indexedDbAvailable: true,
  };
}

export function serializeBackupBundleJson(bundle: CatalogBackupBundle): string {
  return JSON.stringify(bundle, null, 2);
}

export function downloadBackupBundleJson(
  bundle: CatalogBackupBundle,
  customFilename?: string
): string {
  const modeTag = bundle.backupMode === 'targeted' ? 'targeted' : 'full';
  const safeId = bundle.backupId.replace(/[^a-zA-Z0-9._-]/g, '_');
  const filename =
    customFilename || `bsdatabase-${bundle.source}-${modeTag}-backup-${safeId}.json`;
  const json = serializeBackupBundleJson(bundle);
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return filename;
}

function hasForbiddenJsonKeys(value: unknown, depth = 0): boolean {
  if (depth > 25) return true;
  if (value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    for (const item of value) {
      if (hasForbiddenJsonKeys(item, depth + 1)) return true;
    }
    return false;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_JSON_KEYS.has(key)) return true;
    const child = (value as Record<string, unknown>)[key];
    if (hasForbiddenJsonKeys(child, depth + 1)) return true;
  }
  return false;
}

export interface ParseVerifyBackupJsonResult {
  ok: boolean;
  bundle?: CatalogBackupBundle;
  verification?: BackupVerificationResult;
  reason?: string;
}

/**
 * Strictly parses and cryptographically verifies an exported JSON backup bundle.
 * Rejects malformed JSON, prototype-pollution keys, non-complete backups, missing scope
 * on targeted backups, tampered SHA-256 digests, and wrong project/database/source files.
 */
export async function parseAndVerifyBackupBundleJson(
  rawJson: string,
  options?: {
    expectedProjectId?: string;
    expectedDatabaseId?: string;
    expectedSource?: CatalogBackupSource;
    expectedBackupMode?: CatalogBackupMode;
  }
): Promise<ParseVerifyBackupJsonResult> {
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    return { ok: false, reason: 'Backup JSON input is empty.' };
  }
  if (new TextEncoder().encode(rawJson).length > MAX_IMPORT_JSON_BYTES) {
    return { ok: false, reason: 'Backup JSON file exceeds maximum allowed size (25 MB).' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    return {
      ok: false,
      reason: `Malformed backup JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'Backup JSON root must be an object.' };
  }
  if (hasForbiddenJsonKeys(parsed)) {
    return { ok: false, reason: 'Backup JSON contains forbidden object keys.' };
  }

  const candidate = parsed as Partial<CatalogBackupBundle>;
  if (candidate.schemaVersion !== 1) {
    return { ok: false, reason: `Unsupported backup schemaVersion: ${String(candidate.schemaVersion)}.` };
  }
  if (typeof candidate.backupId !== 'string' || !candidate.backupId.trim()) {
    return { ok: false, reason: 'Backup JSON is missing a valid backupId.' };
  }
  if (candidate.status !== 'complete') {
    return {
      ok: false,
      reason: `Backup status is "${String(candidate.status || 'unknown')}"; only verified complete backups can be imported.`,
    };
  }
  if (
    !candidate.collections ||
    !Array.isArray(candidate.collections.catalogSets) ||
    !Array.isArray(candidate.collections.catalogCards)
  ) {
    return {
      ok: false,
      reason: 'Backup JSON is missing collections.catalogSets or collections.catalogCards arrays.',
    };
  }

  const expectedProjectId = options?.expectedProjectId ?? DEFAULT_PROJECT_ID;
  const expectedDatabaseId = options?.expectedDatabaseId ?? DEFAULT_DATABASE_ID;

  const bundle = candidate as CatalogBackupBundle;
  const verification = await verifyCatalogBackupBundle(bundle, {
    expectedProjectId,
    expectedDatabaseId,
    expectedSource: options?.expectedSource,
    expectedBackupMode: options?.expectedBackupMode,
  });

  if (!verification.valid) {
    return {
      ok: false,
      verification,
      reason: verification.errors[0] || 'Backup SHA-256 and scope verification failed.',
    };
  }

  return {
    ok: true,
    bundle,
    verification,
  };
}
