import { useEffect, useRef, useState } from 'react';
import type { IdTokenResult, User } from 'firebase/auth';
import { ADMIN_EMAILS } from '../utils/adminAllowlist';
import {
  isCloudQuotaCooldownActive,
  isFirestoreQuotaError,
  markCloudQuotaExhausted,
} from '../utils/firestoreQuota';

export interface AdminStatusState {
  isAdmin: boolean;
  loading: boolean;
  error: string | null;
}

export interface ResolveAdminDependencies {
  getIdTokenResult?: (user: User, forceRefresh?: boolean) => Promise<IdTokenResult>;
  hasFirestoreAdminRecord?: (uid: string) => Promise<boolean>;
}

interface FirestoreAdminLookupOutcome {
  verified: boolean;
  isAdmin: boolean;
}

async function defaultHasFirestoreAdminRecordDetailed(
  uid: string
): Promise<FirestoreAdminLookupOutcome> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { verified: false, isAdmin: false };
  }
  if (isCloudQuotaCooldownActive()) {
    return { verified: false, isAdmin: false };
  }
  try {
    const [{ doc, getDoc }, { db }] = await Promise.all([
      import('firebase/firestore'),
      import('../firebase'),
    ]);
    const marker = await Promise.race([
      getDoc(doc(db, 'admins', uid)),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
    ]);
    if (!marker) return { verified: false, isAdmin: false };
    return {
      verified: true,
      isAdmin: marker.exists() && marker.data()?.role === 'admin',
    };
  } catch (err) {
    if (isFirestoreQuotaError(err)) {
      markCloudQuotaExhausted();
    }
    return { verified: false, isAdmin: false };
  }
}

async function resolveAdminStatusInternal(
  user: User | null,
  deps?: ResolveAdminDependencies
): Promise<FirestoreAdminLookupOutcome> {
  if (!user || user.isAnonymous || user.emailVerified !== true) {
    return { verified: true, isAdmin: false };
  }

  const readTokenResult =
    deps?.getIdTokenResult ?? ((u: User, forceRefresh?: boolean) => u.getIdTokenResult(forceRefresh));

  try {
    const tokenResult = await readTokenResult(user, false);
    const claims = (tokenResult?.claims || {}) as Record<string, unknown>;

    // Consistency with server/middleware/adminAuth.ts and firestore.rules:
    // reject whenever token claims explicitly indicate unverified email or user.emailVerified !== true.
    if (user.emailVerified !== true || claims.email_verified === false) {
      return { verified: true, isAdmin: false };
    }

    // Primary check: explicit Firebase Auth custom claim `admin: true` (after verified email)
    if (claims.admin === true) {
      return { verified: true, isAdmin: true };
    }

    const tokenEmail = typeof claims.email === 'string' ? claims.email : '';
    const candidateEmail = (tokenEmail || user.email || '').trim().toLowerCase();
    if (candidateEmail && ADMIN_EMAILS.has(candidateEmail)) {
      return { verified: true, isAdmin: true };
    }

    if (user.uid) {
      if (deps?.hasFirestoreAdminRecord) {
        try {
          const hasRecord = await deps.hasFirestoreAdminRecord(user.uid);
          return { verified: true, isAdmin: hasRecord === true };
        } catch (err) {
          if (isFirestoreQuotaError(err)) {
            markCloudQuotaExhausted();
          }
          return { verified: false, isAdmin: false };
        }
      }
      return await defaultHasFirestoreAdminRecordDetailed(user.uid);
    }

    return { verified: true, isAdmin: false };
  } catch {
    // Fail closed on any token inspection or verification error and do NOT cache failed outcomes
    return { verified: false, isAdmin: false };
  }
}

/**
 * Strictly fail-closed administrator resolver.
 * Inspects the Firebase Auth user's ID token custom claims (`claims.admin === true`),
 * verified authorized admin email allowlist (`ADMIN_EMAILS`), and Firestore `admins/{uid}`
 * marker document. Never infers admin status from authentication alone.
 */
export async function resolveAdminStatusFromUser(
  user: User | null,
  deps?: ResolveAdminDependencies
): Promise<boolean> {
  const outcome = await resolveAdminStatusInternal(user, deps);
  return outcome.isAdmin === true;
}

interface CachedAdminVerification {
  isAdmin: boolean;
  verifiedAt: number;
}

const ADMIN_CACHE_TTL_MS = 5 * 60 * 1000;
const ADMIN_NEGATIVE_SESSION_CACHE_PREFIX = 'bsdatabase_admin_neg_cache_v1:';
const ADMIN_NEGATIVE_SESSION_TTL_MS = 10 * 60 * 1000;
const resolvedAdminCache = new Map<string, CachedAdminVerification>();
const inflightAdminChecks = new Map<string, Promise<boolean>>();
let lastActiveAdminUid: string | null = null;

function buildAdminCacheKey(user: User | null): string | null {
  if (!user || user.isAnonymous || !user.uid) return null;
  const email = (user.email || '').trim().toLowerCase();
  const emailVerified = user.emailVerified === true ? '1' : '0';
  return `${user.uid}|${emailVerified}|${email}`;
}

function getSessionStorageSafe(): Storage | null {
  try {
    return typeof sessionStorage !== 'undefined' && sessionStorage ? sessionStorage : null;
  } catch {
    return null;
  }
}

function readNegativeSessionAdminCache(uid: string, cacheKey: string): boolean | null {
  const storage = getSessionStorageSafe();
  if (!storage || !uid || !cacheKey) return null;
  try {
    const raw = storage.getItem(`${ADMIN_NEGATIVE_SESSION_CACHE_PREFIX}${uid}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      uid?: unknown;
      key?: unknown;
      isAdmin?: unknown;
      verifiedAt?: unknown;
    };
    // Security invariant: NEVER honor `isAdmin: true` from browser storage.
    // Only a verified negative (`isAdmin === false`) for the exact matching UID & key is cached.
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.uid !== uid ||
      parsed.key !== cacheKey ||
      parsed.isAdmin !== false ||
      typeof parsed.verifiedAt !== 'number' ||
      !Number.isFinite(parsed.verifiedAt) ||
      parsed.verifiedAt <= 0 ||
      Date.now() - parsed.verifiedAt > ADMIN_NEGATIVE_SESSION_TTL_MS
    ) {
      storage.removeItem(`${ADMIN_NEGATIVE_SESSION_CACHE_PREFIX}${uid}`);
      return null;
    }
    return false;
  } catch {
    return null;
  }
}

function writeNegativeSessionAdminCache(uid: string, cacheKey: string): void {
  const storage = getSessionStorageSafe();
  if (!storage || !uid || !cacheKey) return;
  try {
    storage.setItem(
      `${ADMIN_NEGATIVE_SESSION_CACHE_PREFIX}${uid}`,
      JSON.stringify({
        uid,
        key: cacheKey,
        isAdmin: false,
        verifiedAt: Date.now(),
      })
    );
  } catch {
    // ignore storage access issues
  }
}

export function clearAdminVerificationCache(uid?: string): void {
  if (uid) {
    for (const key of Array.from(resolvedAdminCache.keys())) {
      if (key.startsWith(`${uid}|`)) {
        resolvedAdminCache.delete(key);
      }
    }
    const storage = getSessionStorageSafe();
    if (storage) {
      try {
        storage.removeItem(`${ADMIN_NEGATIVE_SESSION_CACHE_PREFIX}${uid}`);
      } catch {
        // ignore
      }
    }
    if (lastActiveAdminUid === uid) {
      lastActiveAdminUid = null;
    }
    return;
  }

  resolvedAdminCache.clear();
  inflightAdminChecks.clear();
  lastActiveAdminUid = null;
  const storage = getSessionStorageSafe();
  if (storage) {
    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < storage.length; i++) {
        const key = storage.key(i);
        if (key && key.startsWith(ADMIN_NEGATIVE_SESSION_CACHE_PREFIX)) {
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) {
        storage.removeItem(key);
      }
    } catch {
      // ignore
    }
  }
}

export function resetAdminInMemoryCacheForTests(): void {
  resolvedAdminCache.clear();
  inflightAdminChecks.clear();
  lastActiveAdminUid = null;
}

function readCachedAdminStatus(cacheKey: string | null, uid: string | null): boolean | null {
  if (!cacheKey || !uid) return null;
  const cached = resolvedAdminCache.get(cacheKey);
  if (cached) {
    if (Date.now() - cached.verifiedAt <= ADMIN_CACHE_TTL_MS) {
      return cached.isAdmin;
    }
    resolvedAdminCache.delete(cacheKey);
  }
  return readNegativeSessionAdminCache(uid, cacheKey);
}

export function resolveAdminStatusCached(
  user: User | null,
  deps?: ResolveAdminDependencies
): Promise<boolean> {
  const uid = user?.uid ?? null;
  if (!uid || !user || user.isAnonymous || user.emailVerified !== true) {
    if (lastActiveAdminUid) {
      clearAdminVerificationCache(lastActiveAdminUid);
    }
    return Promise.resolve(false);
  }

  if (lastActiveAdminUid && lastActiveAdminUid !== uid) {
    clearAdminVerificationCache(lastActiveAdminUid);
  }
  lastActiveAdminUid = uid;

  const cacheKey = buildAdminCacheKey(user);
  if (!cacheKey) return Promise.resolve(false);

  const cached = readCachedAdminStatus(cacheKey, uid);
  if (cached !== null) {
    return Promise.resolve(cached);
  }
  const existing = inflightAdminChecks.get(cacheKey);
  if (existing && !deps) return existing;

  const pending = resolveAdminStatusInternal(user, deps)
    .then((outcome) => {
      const normalized = outcome.isAdmin === true;
      if (outcome.verified) {
        resolvedAdminCache.set(cacheKey, { isAdmin: normalized, verifiedAt: Date.now() });
        if (!normalized) {
          writeNegativeSessionAdminCache(uid, cacheKey);
        }
      }
      return normalized;
    })
    .finally(() => {
      inflightAdminChecks.delete(cacheKey);
    });

  if (!deps) {
    inflightAdminChecks.set(cacheKey, pending);
  }
  return pending;
}

/**
 * React hook that verifies whether the current authenticated Firebase user
 * holds verified administrator privileges.
 *
 * Usage:
 * - `useAdmin()` observes `auth` state directly via `onAuthStateChanged`.
 * - `useAdmin(currentUser, authReady)` synchronizes immediately with parent auth state.
 *
 * Fail-closed guarantees:
 * - Never initializes `isAdmin` as `true`.
 * - Synchronously resets effective `isAdmin` to `false` on logout or account switch.
 * - Never leaks a prior administrator's state while a new verification is in flight.
 */
export function useAdmin(
  controlledUser?: User | null,
  controlledAuthReady?: boolean
): AdminStatusState {
  const isControlled = controlledUser !== undefined;

  const [internalUser, setInternalUser] = useState<User | null>(() =>
    isControlled ? controlledUser : null
  );
  const [internalAuthReady, setInternalAuthReady] = useState<boolean>(() =>
    isControlled ? (controlledAuthReady ?? true) : false
  );

  useEffect(() => {
    if (isControlled) {
      setInternalUser(controlledUser ?? null);
      setInternalAuthReady(controlledAuthReady ?? true);
      return;
    }
    let cancelled = false;
    let unsub: (() => void) | null = null;
    void Promise.all([import('firebase/auth'), import('../firebase')])
      .then(([{ onAuthStateChanged }, { auth }]) => {
        if (cancelled) return;
        setInternalUser(auth.currentUser);
        unsub = onAuthStateChanged(auth, (user) => {
          setInternalUser(user);
          setInternalAuthReady(true);
        });
      })
      .catch(() => {
        if (!cancelled) {
          setInternalAuthReady(true);
        }
      });
    return () => {
      cancelled = true;
      if (unsub) unsub();
    };
  }, [isControlled, controlledUser, controlledAuthReady]);

  const activeUser = isControlled ? (controlledUser ?? null) : internalUser;
  const activeAuthReady = isControlled ? (controlledAuthReady ?? true) : internalAuthReady;
  const activeUid = activeUser?.uid ?? null;
  const activeCacheKey = activeAuthReady ? buildAdminCacheKey(activeUser) : null;
  const initialCached = readCachedAdminStatus(activeCacheKey, activeUid);

  const [verifiedUid, setVerifiedUid] = useState<string | null>(() =>
    initialCached !== null && activeUid ? activeUid : null
  );
  const [verifiedResult, setVerifiedResult] = useState<boolean>(() => initialCached === true);
  const [resolving, setResolving] = useState<boolean>(() =>
    activeAuthReady && activeUser ? initialCached === null : true
  );
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);
  const prevUidRef = useRef<string | null>(activeUid);

  useEffect(() => {
    const seq = ++requestSeqRef.current;

    if (!activeAuthReady) {
      setVerifiedUid(null);
      setVerifiedResult(false);
      setResolving(true);
      setError(null);
      return;
    }

    if (prevUidRef.current && prevUidRef.current !== activeUid) {
      clearAdminVerificationCache(prevUidRef.current);
    }
    prevUidRef.current = activeUid;

    if (!activeUser || !activeUid || !activeCacheKey) {
      setVerifiedUid(null);
      setVerifiedResult(false);
      setResolving(false);
      setError(null);
      return;
    }

    const cached = readCachedAdminStatus(activeCacheKey, activeUid);
    if (cached !== null) {
      setVerifiedUid(activeUid);
      setVerifiedResult(cached);
      setResolving(false);
      setError(null);
      return;
    }

    setVerifiedUid(null);
    setVerifiedResult(false);
    setResolving(true);
    setError(null);

    let cancelled = false;

    void resolveAdminStatusCached(activeUser)
      .then((ok) => {
        if (cancelled || requestSeqRef.current !== seq) return;
        setVerifiedUid(activeUid);
        setVerifiedResult(ok === true);
        setResolving(false);
      })
      .catch((err) => {
        if (cancelled || requestSeqRef.current !== seq) return;
        setVerifiedUid(activeUid);
        setVerifiedResult(false);
        setError(err instanceof Error ? err.message : 'Admin verification failed');
        setResolving(false);
      });

    return () => {
      cancelled = true;
    };
  }, [activeAuthReady, activeUser, activeUid, activeCacheKey]);

  // Synchronous fail-closed gate: never leak previous user's admin state across re-renders
  const cachedResult = readCachedAdminStatus(activeCacheKey, activeUid);
  const isSameUserVerified = Boolean(
    activeAuthReady &&
      activeUser &&
      activeUid &&
      (verifiedUid === activeUid || cachedResult !== null)
  );
  const effectiveLoading =
    !activeAuthReady ||
    (Boolean(activeUser) && cachedResult === null && (resolving || verifiedUid !== activeUid));
  const resolvedOutcome = verifiedUid === activeUid ? verifiedResult : cachedResult === true;
  const effectiveIsAdmin = Boolean(!effectiveLoading && isSameUserVerified && resolvedOutcome === true);

  return {
    isAdmin: effectiveIsAdmin,
    loading: effectiveLoading,
    error,
  };
}
