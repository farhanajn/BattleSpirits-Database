const QUOTA_COOLDOWN_STORAGE_KEY = 'bsdatabase_firestore_quota_cooldown_until_v1';
const PUBLISHED_CATALOG_COOLDOWN_STORAGE_KEY = 'bsdatabase_published_catalog_cooldown_until_v1';
const MIN_COOLDOWN_MS = 30 * 60 * 1000;
const FALLBACK_COOLDOWN_MS = 12 * 60 * 60 * 1000;
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000 + 60 * 1000;
export const MAX_PUBLISHED_CATALOG_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6 hours max bounded backoff
export const TRANSIENT_PUBLISHED_CATALOG_BACKOFF_MS = 60 * 1000; // 60 seconds for transient stale/error responses

/**
 * Firestore daily free-tier quotas reset at 00:00 Pacific Time (America/Los_Angeles).
 */
export function computeMsUntilNextPacificMidnight(nowMs = Date.now()): number {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(nowMs));
    const map = Object.fromEntries(parts.map((p) => [p.type, Number(p.value)]));
    const hour = Number.isFinite(map.hour) ? map.hour % 24 : 0;
    const minute = Number.isFinite(map.minute) ? map.minute : 0;
    const second = Number.isFinite(map.second) ? map.second : 0;
    const elapsedTodayMs = ((hour * 60 + minute) * 60 + second) * 1000;
    const remainingMs = 24 * 60 * 60 * 1000 - elapsedTodayMs + 60 * 1000;
    return Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, remainingMs));
  } catch {
    return FALLBACK_COOLDOWN_MS;
  }
}

function getAvailableWebStorages(): Storage[] {
  const stores: Storage[] = [];
  try {
    if (typeof localStorage !== 'undefined' && localStorage) stores.push(localStorage);
  } catch {
    // ignore storage access issues
  }
  try {
    if (typeof sessionStorage !== 'undefined' && sessionStorage) stores.push(sessionStorage);
  } catch {
    // ignore storage access issues
  }
  return stores;
}

function parseBoundedStoredTimestamp(rawValue: string | null, maxAgeAheadMs: number, nowMs: number): number {
  if (typeof rawValue !== 'string') return 0;
  const trimmed = rawValue.trim();
  if (!trimmed || !/^\d+(?:\.\d+)?$/.test(trimmed)) return 0;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= nowMs) return 0;
  return Math.min(parsed, nowMs + maxAgeAheadMs);
}

function readStoredCooldownUntil(
  storageKey = QUOTA_COOLDOWN_STORAGE_KEY,
  maxAgeAheadMs = MAX_COOLDOWN_MS
): number {
  const nowMs = Date.now();
  let maxTs = 0;
  for (const store of getAvailableWebStorages()) {
    try {
      const parsed = parseBoundedStoredTimestamp(store.getItem(storageKey), maxAgeAheadMs, nowMs);
      if (parsed > maxTs) {
        maxTs = parsed;
      }
    } catch {
      // ignore storage access issues
    }
  }
  return maxTs;
}

function writeStoredCooldownUntil(storageKey: string, untilMs: number): void {
  for (const store of getAvailableWebStorages()) {
    try {
      store.setItem(storageKey, String(untilMs));
    } catch {
      // ignore storage access issues
    }
  }
}

function removeStoredCooldownKey(storageKey: string): void {
  for (const store of getAvailableWebStorages()) {
    try {
      store.removeItem(storageKey);
    } catch {
      // ignore storage access issues
    }
  }
}

let cloudQuotaCooldownUntil = readStoredCooldownUntil(QUOTA_COOLDOWN_STORAGE_KEY, MAX_COOLDOWN_MS);
let publishedCatalogCooldownUntil = readStoredCooldownUntil(
  PUBLISHED_CATALOG_COOLDOWN_STORAGE_KEY,
  MAX_PUBLISHED_CATALOG_COOLDOWN_MS
);

const quotaExhaustedListeners = new Set<() => void>();
const quotaClearedListeners = new Set<() => void>();

export function onCloudQuotaExhausted(listener: () => void): () => void {
  quotaExhaustedListeners.add(listener);
  return () => {
    quotaExhaustedListeners.delete(listener);
  };
}

export function onCloudQuotaCleared(listener: () => void): () => void {
  quotaClearedListeners.add(listener);
  return () => {
    quotaClearedListeners.delete(listener);
  };
}

export function createQuotaExceededError(
  message = 'Quota limit exceeded. Free daily Firestore write/read quota reached; resets tomorrow.'
): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'resource-exhausted';
  return err;
}

export function createOfflineError(
  message = 'Client is offline; Firestore sync deferred.'
): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'unavailable';
  return err;
}

export function isBrowserOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export function isFirestoreQuotaError(error: unknown): boolean {
  if (!error) return false;
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code || '')
      : '';
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
      ? error
      : String(error);
  return (
    code === 'resource-exhausted' ||
    /resource-exhausted|Quota(?:\s+limit)?\s+exceeded|Free daily (?:write|read) units/i.test(message)
  );
}

export function isFirestoreOfflineError(error: unknown): boolean {
  if (!error) return false;
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code || '').toLowerCase()
      : '';
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
      ? error
      : String(error);
  return (
    code === 'unavailable' ||
    /client is offline|failed to get document because the client is offline|network-request-failed/i.test(
      message
    )
  );
}

export function isFirestorePermissionError(error: unknown): boolean {
  if (!error) return false;
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code || '').toLowerCase()
      : '';
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
      ? error
      : String(error);
  return (
    code === 'permission-denied' ||
    code === 'unauthenticated' ||
    /missing or insufficient permissions|permission-denied|\bunauthenticated\b/i.test(
      message
    )
  );
}

export function getCloudQuotaCooldownUntil(): number {
  const now = Date.now();
  if (now < cloudQuotaCooldownUntil) {
    return Math.min(cloudQuotaCooldownUntil, now + MAX_COOLDOWN_MS);
  }
  const stored = readStoredCooldownUntil(QUOTA_COOLDOWN_STORAGE_KEY, MAX_COOLDOWN_MS);
  if (stored > now) {
    cloudQuotaCooldownUntil = stored;
    return stored;
  }
  if (cloudQuotaCooldownUntil !== 0) {
    cloudQuotaCooldownUntil = 0;
    removeStoredCooldownKey(QUOTA_COOLDOWN_STORAGE_KEY);
  }
  return 0;
}

export function isCloudQuotaCooldownActive(): boolean {
  return getCloudQuotaCooldownUntil() > Date.now();
}

export function isCloudWriteCooldownActive(): boolean {
  return isCloudQuotaCooldownActive();
}

export function markCloudQuotaExhausted(durationMs?: number): void {
  const wasActive = isCloudQuotaCooldownActive();
  const effectiveDuration =
    typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
      ? Math.min(MAX_COOLDOWN_MS, durationMs)
      : computeMsUntilNextPacificMidnight();
  cloudQuotaCooldownUntil = Math.max(cloudQuotaCooldownUntil, Date.now() + effectiveDuration);
  writeStoredCooldownUntil(QUOTA_COOLDOWN_STORAGE_KEY, cloudQuotaCooldownUntil);
  if (!wasActive) {
    for (const listener of quotaExhaustedListeners) {
      try {
        listener();
      } catch {
        // ignore listener errors
      }
    }
  }
}

export function getPublishedCatalogCooldownUntil(): number {
  const now = Date.now();
  const stored = readStoredCooldownUntil(
    PUBLISHED_CATALOG_COOLDOWN_STORAGE_KEY,
    MAX_PUBLISHED_CATALOG_COOLDOWN_MS
  );
  const candidate = Math.max(publishedCatalogCooldownUntil, stored);
  if (candidate > now) {
    const bounded = Math.min(candidate, now + MAX_PUBLISHED_CATALOG_COOLDOWN_MS);
    publishedCatalogCooldownUntil = bounded;
    return bounded;
  }
  if (publishedCatalogCooldownUntil !== 0) {
    publishedCatalogCooldownUntil = 0;
    removeStoredCooldownKey(PUBLISHED_CATALOG_COOLDOWN_STORAGE_KEY);
  }
  return 0;
}

export function isPublishedCatalogCooldownActive(): boolean {
  return getPublishedCatalogCooldownUntil() > Date.now();
}

export function markPublishedCatalogCooldown(durationMs?: number): number {
  const now = Date.now();
  const defaultBounded = Math.min(
    MAX_PUBLISHED_CATALOG_COOLDOWN_MS,
    computeMsUntilNextPacificMidnight(now)
  );
  const effectiveDuration =
    typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs > 0
      ? Math.min(MAX_PUBLISHED_CATALOG_COOLDOWN_MS, Math.max(50, durationMs))
      : defaultBounded;
  const nextUntil = Math.min(
    now + MAX_PUBLISHED_CATALOG_COOLDOWN_MS,
    Math.max(publishedCatalogCooldownUntil, now + effectiveDuration)
  );
  publishedCatalogCooldownUntil = nextUntil;
  writeStoredCooldownUntil(PUBLISHED_CATALOG_COOLDOWN_STORAGE_KEY, nextUntil);
  return nextUntil;
}

export function clearPublishedCatalogCooldown(): void {
  publishedCatalogCooldownUntil = 0;
  removeStoredCooldownKey(PUBLISHED_CATALOG_COOLDOWN_STORAGE_KEY);
}

export function resetPublishedCatalogCooldownMemoryForTests(): void {
  cloudQuotaCooldownUntil = 0;
  publishedCatalogCooldownUntil = 0;
}

export function clearCloudQuotaCooldown(): void {
  const wasActive =
    cloudQuotaCooldownUntil > 0 ||
    readStoredCooldownUntil(QUOTA_COOLDOWN_STORAGE_KEY, MAX_COOLDOWN_MS) > 0;
  cloudQuotaCooldownUntil = 0;
  publishedCatalogCooldownUntil = 0;
  removeStoredCooldownKey(QUOTA_COOLDOWN_STORAGE_KEY);
  removeStoredCooldownKey(PUBLISHED_CATALOG_COOLDOWN_STORAGE_KEY);
  if (wasActive) {
    for (const listener of quotaClearedListeners) {
      try {
        listener();
      } catch {
        // ignore listener errors
      }
    }
  }
}

/**
 * Guards Firestore write operations against SDK WriteStream `resource-exhausted` backoff hangs.
 * Firestore Web SDK treats `resource-exhausted` on writes as transient and retries every 60s
 * without rejecting the promise; this guard short-circuits immediately when cooldown is active
 * or triggers as soon as a quota error is observed.
 */
export async function guardFirestoreWrite<T>(
  operation: () => Promise<T>,
  options?: { timeoutMs?: number }
): Promise<T> {
  if (isCloudWriteCooldownActive()) {
    throw createQuotaExceededError();
  }

  let cleanupQuota: () => void = () => {};
  let timeoutId: ReturnType<typeof setTimeout> | null = null;

  const abortPromise = new Promise<never>((_, reject) => {
    cleanupQuota = onCloudQuotaExhausted(() => {
      reject(createQuotaExceededError());
    });
    if (options?.timeoutMs && options.timeoutMs > 0) {
      timeoutId = setTimeout(() => {
        reject(new Error('Firestore write timed out.'));
      }, options.timeoutMs);
    }
  });

  try {
    return await Promise.race([operation(), abortPromise]);
  } catch (err) {
    if (isFirestoreQuotaError(err)) {
      markCloudQuotaExhausted();
    }
    throw err;
  } finally {
    cleanupQuota();
    if (timeoutId !== null) clearTimeout(timeoutId);
  }
}
