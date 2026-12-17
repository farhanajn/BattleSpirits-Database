/**
 * Centralized global kill switch for Firestore catalog synchronization (Phase C.0-R7).
 *
 * Reversible control:
 * - Default code state: `DEFAULT_FIRESTORE_CATALOG_SYNC_FROZEN = true`
 * - To lift the freeze later, change `DEFAULT_FIRESTORE_CATALOG_SYNC_FROZEN` to `false`
 *   (or explicitly set `VITE_FIRESTORE_CATALOG_SYNC_FREEZE="false"` and
 *   `FIRESTORE_CATALOG_SYNC_FREEZE="false"`).
 *
 * When frozen:
 * - Overrides `VITE_ENABLE_CLOUD_CATALOG_SYNC`, `?syncCloud=1`, localStorage opt-in flags,
 *   and previously cached cloud additions that normally trigger revalidation.
 * - Blocks visitor-side `/api/catalog/published` sync/refresh, server-side catalog Firestore
 *   queries, and Admin catalog Firestore reads/writes.
 * - Preserves static `public/cards.json`, local cached data, Firebase Auth, and user deck sync.
 */

export const DEFAULT_FIRESTORE_CATALOG_SYNC_FROZEN = true;

export const FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE =
  'Firestore catalog synchronization is temporarily paused.';

let testFreezeOverride: boolean | null = null;

/**
 * Strictly for unit tests verifying unfrozen behavior when `DEFAULT_FIRESTORE_CATALOG_SYNC_FROZEN`
 * is `true`. Never call from application or server runtime code.
 */
export function setFirestoreCatalogSyncFrozenForTests(frozen: boolean | null): void {
  testFreezeOverride = frozen;
}

function parseExplicitFreezeFlag(raw: unknown): boolean | null {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return null;
}

export function isFirestoreCatalogSyncFrozen(options?: {
  freezeOverride?: boolean;
  envFlag?: unknown;
}): boolean {
  if (typeof options?.freezeOverride === 'boolean') {
    return options.freezeOverride;
  }

  if (testFreezeOverride !== null) {
    return testFreezeOverride;
  }

  const explicitOpt = parseExplicitFreezeFlag(options?.envFlag);
  if (explicitOpt !== null) {
    return explicitOpt;
  }

  try {
    const viteEnvVal =
      typeof import.meta !== 'undefined' && import.meta.env
        ? (import.meta.env as Record<string, unknown>).VITE_FIRESTORE_CATALOG_SYNC_FREEZE
        : undefined;
    const parsedVite = parseExplicitFreezeFlag(viteEnvVal);
    if (parsedVite !== null) {
      return parsedVite;
    }
  } catch {
    // ignore non-Vite environments
  }

  try {
    const nodeEnv =
      typeof process !== 'undefined' && process.env ? process.env : undefined;
    if (nodeEnv) {
      const parsedServer = parseExplicitFreezeFlag(
        nodeEnv.FIRESTORE_CATALOG_SYNC_FREEZE ?? nodeEnv.VITE_FIRESTORE_CATALOG_SYNC_FREEZE
      );
      if (parsedServer !== null) {
        return parsedServer;
      }
    }
  } catch {
    // ignore browser environments without process
  }

  return DEFAULT_FIRESTORE_CATALOG_SYNC_FROZEN;
}
