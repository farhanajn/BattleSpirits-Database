import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  disableNetwork,
  doc,
  enableNetwork,
  getDocFromServer,
  getFirestore,
} from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import {
  isBrowserOffline,
  isCloudQuotaCooldownActive,
  isFirestoreOfflineError,
  isFirestoreQuotaError,
  markCloudQuotaExhausted,
  onCloudQuotaCleared,
  onCloudQuotaExhausted,
} from './utils/firestoreQuota';
import {
  FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE,
  isFirestoreCatalogSyncFrozen,
} from './utils/catalogSyncFreeze';

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export interface FirestoreConnectivityCheckResult {
  status: 'connected' | 'offline' | 'quota_exceeded' | 'paused' | 'error';
  latencyMs: number;
  checkedAt: string;
  message: string;
}

/**
 * Explicit on-demand Firestore server connectivity diagnostic for administrators.
 * Never runs automatically on browser startup and never loops on quota errors.
 */
export async function runFirestoreConnectivityDiagnostic(
  probeFn: () => Promise<unknown> = () => getDocFromServer(doc(db, 'test', 'connection'))
): Promise<FirestoreConnectivityCheckResult> {
  const startedAt = Date.now();
  const checkedAt = new Date(startedAt).toISOString();
  if (isFirestoreCatalogSyncFrozen()) {
    return {
      status: 'paused',
      latencyMs: 0,
      checkedAt,
      message: FIRESTORE_CATALOG_SYNC_PAUSED_MESSAGE,
    };
  }
  if (isCloudQuotaCooldownActive()) {
    return {
      status: 'quota_exceeded',
      latencyMs: 0,
      checkedAt,
      message: 'Firestore daily free-tier quota cooldown is active; server probe skipped.',
    };
  }
  if (isBrowserOffline()) {
    return {
      status: 'offline',
      latencyMs: 0,
      checkedAt,
      message: 'Browser is offline; Firestore server probe skipped.',
    };
  }
  try {
    await probeFn();
    return {
      status: 'connected',
      latencyMs: Math.max(0, Date.now() - startedAt),
      checkedAt,
      message: 'Connected to Firestore backend.',
    };
  } catch (error) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    if (isFirestoreQuotaError(error)) {
      markCloudQuotaExhausted();
      return {
        status: 'quota_exceeded',
        latencyMs,
        checkedAt,
        message:
          error instanceof Error ? error.message : 'Firestore daily free-tier quota exceeded.',
      };
    }
    if (isFirestoreOfflineError(error)) {
      return {
        status: 'offline',
        latencyMs,
        checkedAt,
        message: error instanceof Error ? error.message : 'Firestore client is offline.',
      };
    }
    return {
      status: 'error',
      latencyMs,
      checkedAt,
      message: error instanceof Error ? error.message : String(error || 'Firestore probe failed'),
    };
  }
}

function installFirestoreQuotaErrorWatcher(): void {
  if (typeof window === 'undefined' || typeof console === 'undefined') return;
  const globalAny = window as unknown as { __bsdatabaseFirestoreQuotaHook?: boolean };
  if (globalAny.__bsdatabaseFirestoreQuotaHook) return;
  globalAny.__bsdatabaseFirestoreQuotaHook = true;

  const originalConsoleError = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    try {
      const joined = args
        .map((a) => (typeof a === 'string' ? a : a instanceof Error ? a.message : String(a ?? '')))
        .join(' ');
      if (
        joined.includes('@firebase/firestore') &&
        (/resource-exhausted|Quota(?:\s+limit)?\s+exceeded|Free daily (?:write|read) units/i.test(
          joined
        ) ||
          joined.includes('Using maximum backoff delay'))
      ) {
        const alreadyCooling = isCloudQuotaCooldownActive();
        markCloudQuotaExhausted();
        if (alreadyCooling) {
          // Suppress repeated SDK 60-second backoff spam once cooldown & disableNetwork are active
          return;
        }
      }
    } catch {
      // never break console.error
    }
    originalConsoleError(...args);
  };
}

if (typeof document !== 'undefined') {
  installFirestoreQuotaErrorWatcher();

  if (isCloudQuotaCooldownActive()) {
    void disableNetwork(db).catch(() => {});
  }

  onCloudQuotaExhausted(() => {
    void disableNetwork(db).catch(() => {});
  });

  onCloudQuotaCleared(() => {
    void enableNetwork(db).catch(() => {});
  });

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', () => {
      if (!isCloudQuotaCooldownActive()) {
        void enableNetwork(db).catch(() => {});
      }
    });
  }
}

export async function signInWithGoogle(): Promise<User | null> {
  const cred = await signInWithPopup(auth, googleProvider);
  return cred.user;
}

export async function signOutGoogle(): Promise<void> {
  await signOut(auth);
}
