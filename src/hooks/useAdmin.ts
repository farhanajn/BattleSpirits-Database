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

async function defaultHasFirestoreAdminRecord(uid: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  if (isCloudQuotaCooldownActive()) {
    return false;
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
    if (!marker) return false;
    return marker.exists() && marker.data()?.role === 'admin';
  } catch (err) {
    if (isFirestoreQuotaError(err)) {
      markCloudQuotaExhausted();
    }
    return false;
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
  if (!user || user.isAnonymous) {
    return false;
  }

  const readTokenResult =
    deps?.getIdTokenResult ?? ((u: User, forceRefresh?: boolean) => u.getIdTokenResult(forceRefresh));
  const checkAdminDoc = deps?.hasFirestoreAdminRecord ?? defaultHasFirestoreAdminRecord;

  try {
    const tokenResult = await readTokenResult(user, false);
    const claims = (tokenResult?.claims || {}) as Record<string, unknown>;

    // Primary check: explicit Firebase Auth custom claim `admin: true`
    if (claims.admin === true) {
      return true;
    }

    // Verified identity required before evaluating allowlist or Firestore admin record
    const emailVerified = user.emailVerified === true || claims.email_verified === true;
    if (!emailVerified) {
      return false;
    }

    const tokenEmail = typeof claims.email === 'string' ? claims.email : '';
    const candidateEmail = (tokenEmail || user.email || '').trim().toLowerCase();
    if (candidateEmail && ADMIN_EMAILS.has(candidateEmail)) {
      return true;
    }

    if (user.uid) {
      const hasAdminRecord = await checkAdminDoc(user.uid);
      if (hasAdminRecord) {
        return true;
      }
    }

    return false;
  } catch {
    // Fail closed on any token inspection or verification error
    return false;
  }
}

interface CachedAdminVerification {
  isAdmin: boolean;
  verifiedAt: number;
}

const ADMIN_CACHE_TTL_MS = 5 * 60 * 1000;
const resolvedAdminCache = new Map<string, CachedAdminVerification>();
const inflightAdminChecks = new Map<string, Promise<boolean>>();

function buildAdminCacheKey(user: User | null): string | null {
  if (!user || user.isAnonymous || !user.uid) return null;
  const email = (user.email || '').trim().toLowerCase();
  const emailVerified = user.emailVerified === true ? '1' : '0';
  return `${user.uid}|${emailVerified}|${email}`;
}

function readCachedAdminStatus(cacheKey: string | null): boolean | null {
  if (!cacheKey) return null;
  const cached = resolvedAdminCache.get(cacheKey);
  if (!cached) return null;
  if (Date.now() - cached.verifiedAt > ADMIN_CACHE_TTL_MS) {
    resolvedAdminCache.delete(cacheKey);
    return null;
  }
  return cached.isAdmin;
}

function resolveAdminStatusShared(user: User, cacheKey: string): Promise<boolean> {
  const cached = readCachedAdminStatus(cacheKey);
  if (cached !== null) {
    return Promise.resolve(cached);
  }
  const existing = inflightAdminChecks.get(cacheKey);
  if (existing) return existing;

  const pending = resolveAdminStatusFromUser(user)
    .then((ok) => {
      const normalized = ok === true;
      resolvedAdminCache.set(cacheKey, { isAdmin: normalized, verifiedAt: Date.now() });
      return normalized;
    })
    .finally(() => {
      inflightAdminChecks.delete(cacheKey);
    });

  inflightAdminChecks.set(cacheKey, pending);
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
  const initialCached = readCachedAdminStatus(activeCacheKey);

  const [verifiedUid, setVerifiedUid] = useState<string | null>(() =>
    initialCached !== null && activeUid ? activeUid : null
  );
  const [verifiedResult, setVerifiedResult] = useState<boolean>(() => initialCached === true);
  const [resolving, setResolving] = useState<boolean>(() =>
    activeAuthReady && activeUser ? initialCached === null : true
  );
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    const seq = ++requestSeqRef.current;

    if (!activeAuthReady) {
      setVerifiedUid(null);
      setVerifiedResult(false);
      setResolving(true);
      setError(null);
      return;
    }

    if (!activeUser || !activeUid || !activeCacheKey) {
      setVerifiedUid(null);
      setVerifiedResult(false);
      setResolving(false);
      setError(null);
      return;
    }

    const cached = readCachedAdminStatus(activeCacheKey);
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

    void resolveAdminStatusShared(activeUser, activeCacheKey)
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
  const cachedResult = readCachedAdminStatus(activeCacheKey);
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
