import { type User } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../firebase';
import {
  CardColor,
  Deck,
  DeckEntry,
  DeckFolder,
  GameFormat,
} from '../types/card';

import {
  clearCloudQuotaCooldown,
  createOfflineError,
  createQuotaExceededError,
  guardFirestoreWrite,
  isBrowserOffline,
  isCloudQuotaCooldownActive,
  isCloudWriteCooldownActive,
  isFirestoreOfflineError,
  isFirestorePermissionError,
  isFirestoreQuotaError,
  markCloudQuotaExhausted,
} from './firestoreQuota';
import {
  CLOUD_SYNC_MAX_CARD_ID_LENGTH,
  CLOUD_SYNC_MAX_ENTRIES,
  CLOUD_SYNC_MAX_QUANTITY,
  formatCloudSyncOversizedWarning,
  inspectDeckCloudSyncLimits,
  inspectDecksCloudSyncLimits,
  mergeCloudLibraryWithLocalDecks,
  type CloudSyncDeckLimitKind,
  type CloudSyncDeckLimitReport,
  type CloudSyncLibraryLimitReport,
} from './deckCardResolution';

export {
  clearCloudQuotaCooldown,
  isCloudQuotaCooldownActive,
  isCloudWriteCooldownActive,
  isFirestoreOfflineError,
  isFirestorePermissionError,
  isFirestoreQuotaError,
  markCloudQuotaExhausted,
  CLOUD_SYNC_MAX_CARD_ID_LENGTH,
  CLOUD_SYNC_MAX_ENTRIES,
  CLOUD_SYNC_MAX_QUANTITY,
  formatCloudSyncOversizedWarning,
  inspectDeckCloudSyncLimits,
  inspectDecksCloudSyncLimits,
  mergeCloudLibraryWithLocalDecks,
  type CloudSyncDeckLimitKind,
  type CloudSyncDeckLimitReport,
  type CloudSyncLibraryLimitReport,
};

export interface CloudSyncStoreAdapter {
  listFolders: (uid: string) => Promise<Array<{ id: string; data: Record<string, any> }>>;
  listDecks: (uid: string) => Promise<Array<{ id: string; data: Record<string, any> }>>;
  getDoc: (path: string) => Promise<{ exists: boolean; data?: Record<string, any> }>;
  setDoc: (path: string, data: Record<string, any>) => Promise<void>;
  updateDoc: (path: string, data: Record<string, any>) => Promise<void>;
}

const VALID_COLORS: CardColor[] = ['Red', 'Purple', 'White', 'Yellow', 'Green', 'Blue'];

function sanitizeOptionalColor(c: unknown): CardColor | '' {
  return VALID_COLORS.includes(c as CardColor) ? (c as CardColor) : '';
}

function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_\-]/g, '-').slice(0, 128);
  return cleaned || `id-${Date.now()}`;
}

function rethrowFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  if (isFirestoreQuotaError(error)) {
    markCloudQuotaExhausted();
    throw error instanceof Error ? error : createQuotaExceededError(String(error));
  }
  if (isFirestoreOfflineError(error)) {
    throw error instanceof Error ? error : createOfflineError(String(error));
  }
  handleFirestoreError(error, operationType, path);
}

export interface AccountSyncStoreAdapter {
  getDoc: (path: string) => Promise<{ exists: boolean; data?: Record<string, any> }>;
  setDoc: (path: string, data: Record<string, any>) => Promise<void>;
  updateDoc: (path: string, data: Record<string, any>) => Promise<void>;
}

const ACCOUNT_SYNC_CACHE_PREFIX = 'bsdatabase_cloud_account_sync_v1:';
const CLOUD_LIBRARY_CACHE_PREFIX = 'bsdatabase_cloud_library_cache_v1:';
export const ACCOUNT_SYNC_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
export const CLOUD_LIBRARY_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes

const syncedAccountSignatureByUid = new Map<string, string>();
const syncedFolderSnapshotByUid = new Map<string, Map<string, string>>();
const syncedDeckSnapshotByUid = new Map<string, Map<string, string>>();
const syncQueueByUid = new Map<string, Promise<void>>();
let activeCachedCloudUid: string | null = null;

function getBrowserCacheStorages(): Storage[] {
  const stores: Storage[] = [];
  try {
    if (typeof localStorage !== 'undefined' && localStorage) stores.push(localStorage);
  } catch {
    // ignore storage errors
  }
  try {
    if (typeof sessionStorage !== 'undefined' && sessionStorage) stores.push(sessionStorage);
  } catch {
    // ignore storage errors
  }
  return stores;
}

function readBrowserCacheItem(key: string): string | null {
  for (const store of getBrowserCacheStorages()) {
    try {
      const value = store.getItem(key);
      if (value) return value;
    } catch {
      // ignore storage errors
    }
  }
  return null;
}

function writeBrowserCacheItem(key: string, value: string): void {
  for (const store of getBrowserCacheStorages()) {
    try {
      store.setItem(key, value);
    } catch {
      // ignore quota / storage errors
    }
  }
}

function removeBrowserCacheByPrefixOrKey(targetPrefix: string, exactKey?: string): void {
  for (const store of getBrowserCacheStorages()) {
    try {
      if (exactKey) {
        store.removeItem(exactKey);
        continue;
      }
      const keysToRemove: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const key = store.key(i);
        if (key && key.startsWith(targetPrefix)) {
          keysToRemove.push(key);
        }
      }
      for (const key of keysToRemove) {
        store.removeItem(key);
      }
    } catch {
      // ignore storage errors
    }
  }
}

export function clearUserCloudCaches(uid?: string): void {
  if (uid) {
    syncedAccountSignatureByUid.delete(uid);
    syncedFolderSnapshotByUid.delete(uid);
    syncedDeckSnapshotByUid.delete(uid);
    removeBrowserCacheByPrefixOrKey(ACCOUNT_SYNC_CACHE_PREFIX, `${ACCOUNT_SYNC_CACHE_PREFIX}${uid}`);
    removeBrowserCacheByPrefixOrKey(CLOUD_LIBRARY_CACHE_PREFIX, `${CLOUD_LIBRARY_CACHE_PREFIX}${uid}`);
    if (activeCachedCloudUid === uid) {
      activeCachedCloudUid = null;
    }
    return;
  }

  syncedAccountSignatureByUid.clear();
  syncedFolderSnapshotByUid.clear();
  syncedDeckSnapshotByUid.clear();
  activeCachedCloudUid = null;
  removeBrowserCacheByPrefixOrKey(ACCOUNT_SYNC_CACHE_PREFIX);
  removeBrowserCacheByPrefixOrKey(CLOUD_LIBRARY_CACHE_PREFIX);
}

export function resetCloudSyncInMemoryCachesForTests(): void {
  syncedAccountSignatureByUid.clear();
  syncedFolderSnapshotByUid.clear();
  syncedDeckSnapshotByUid.clear();
  activeCachedCloudUid = null;
}

function handleCloudUidTransition(uid: string): void {
  if (activeCachedCloudUid && activeCachedCloudUid !== uid) {
    clearUserCloudCaches(activeCachedCloudUid);
  }
  activeCachedCloudUid = uid;
}

function readAccountSyncCache(uid: string, expectedSig: string): boolean {
  try {
    const raw = readBrowserCacheItem(`${ACCOUNT_SYNC_CACHE_PREFIX}${uid}`);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as {
      uid?: unknown;
      signature?: unknown;
      syncedAt?: unknown;
    };
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.uid !== uid ||
      parsed.signature !== expectedSig ||
      typeof parsed.syncedAt !== 'number' ||
      !Number.isFinite(parsed.syncedAt) ||
      parsed.syncedAt <= 0 ||
      Date.now() - parsed.syncedAt > ACCOUNT_SYNC_CACHE_TTL_MS
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function writeAccountSyncCache(uid: string, signature: string): void {
  try {
    writeBrowserCacheItem(
      `${ACCOUNT_SYNC_CACHE_PREFIX}${uid}`,
      JSON.stringify({ uid, signature, syncedAt: Date.now() })
    );
  } catch {
    // ignore storage errors
  }
}

function readCloudLibraryCache(uid: string): { folders: DeckFolder[]; decks: Deck[] } | null {
  try {
    const raw = readBrowserCacheItem(`${CLOUD_LIBRARY_CACHE_PREFIX}${uid}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      uid?: unknown;
      fetchedAt?: unknown;
      folders?: unknown;
      decks?: unknown;
    };
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.uid !== uid ||
      typeof parsed.fetchedAt !== 'number' ||
      !Number.isFinite(parsed.fetchedAt) ||
      parsed.fetchedAt <= 0 ||
      Date.now() - parsed.fetchedAt > CLOUD_LIBRARY_CACHE_TTL_MS ||
      !Array.isArray(parsed.folders) ||
      !Array.isArray(parsed.decks)
    ) {
      return null;
    }
    return {
      folders: parsed.folders as DeckFolder[],
      decks: parsed.decks as Deck[],
    };
  } catch {
    return null;
  }
}

function rehydrateUidSnapshotsFromLibrary(uid: string, folders: DeckFolder[], decks: Deck[]): void {
  const folderSnapshots = getUidSnapshotMap(syncedFolderSnapshotByUid, uid);
  const deckSnapshots = getUidSnapshotMap(syncedDeckSnapshotByUid, uid);
  folderSnapshots.clear();
  for (const folder of folders) {
    const folderId = sanitizeId(folder.id);
    const safeName = String(folder.name || 'Untitled Folder').trim().slice(0, 80) || 'Folder';
    const colorVal = sanitizeOptionalColor(folder.color);
    folderSnapshots.set(folderId, serializeFolderSnapshot(safeName, colorVal));
  }
  deckSnapshots.clear();
  for (const deck of decks) {
    const deckId = sanitizeId(deck.id);
    const safeName = String(deck.name || 'Untitled Deck').trim().slice(0, 100) || 'Deck';
    const safeFmt: GameFormat = deck.format === 'Standard' ? 'Standard' : 'Eternal';
    const safeArch = String(deck.archetype || '').trim().slice(0, 100);
    const safeFolderId = String(deck.folderId || '').trim().slice(0, 128);
    const safeCat = String(deck.category || '').trim().slice(0, 80);
    const safeUpdated = String(deck.updatedAt || new Date().toISOString().slice(0, 10)).slice(0, 40);
    const cleanEntries = (Array.isArray(deck.entries) ? deck.entries : [])
      .filter((e) => e && typeof e.cardId === 'string' && e.quantity > 0)
      .slice(0, CLOUD_SYNC_MAX_ENTRIES)
      .map((e) => ({
        cardId: String(e.cardId).slice(0, CLOUD_SYNC_MAX_CARD_ID_LENGTH),
        quantity: Math.max(1, Math.min(CLOUD_SYNC_MAX_QUANTITY, Math.round(Number(e.quantity) || 1))),
      }));
    deckSnapshots.set(
      deckId,
      serializeDeckSnapshot(safeName, safeFmt, safeArch, safeFolderId, safeCat, safeUpdated, cleanEntries)
    );
  }
}

function writeCloudLibraryCache(uid: string, folders: DeckFolder[], decks: Deck[]): void {
  try {
    writeBrowserCacheItem(
      `${CLOUD_LIBRARY_CACHE_PREFIX}${uid}`,
      JSON.stringify({
        uid,
        fetchedAt: Date.now(),
        folders,
        decks,
      })
    );
  } catch {
    // ignore storage errors
  }
}

function getUidSnapshotMap(store: Map<string, Map<string, string>>, uid: string): Map<string, string> {
  let map = store.get(uid);
  if (!map) {
    map = new Map<string, string>();
    store.set(uid, map);
  }
  return map;
}

function serializeFolderSnapshot(name: string, color: string): string {
  return JSON.stringify([name, color]);
}

function serializeDeckSnapshot(
  name: string,
  format: GameFormat,
  archetype: string,
  folderId: string,
  category: string,
  updatedAt: string,
  entries: Array<{ cardId: string; quantity: number }>
): string {
  return JSON.stringify([name, format, archetype, folderId, category, updatedAt, entries]);
}

export async function syncUserAccountsOnSignIn(
  user: User,
  options?: { forceRefresh?: boolean; store?: AccountSyncStoreAdapter }
): Promise<void> {
  if (!user?.uid || !user.emailVerified || isCloudQuotaCooldownActive() || isBrowserOffline()) return;
  const uid = user.uid;
  handleCloudUidTransition(uid);

  const displayName = (
    user.displayName?.trim() ||
    user.email?.split('@')[0]?.trim() ||
    'Card Battler'
  ).slice(0, 60);
  const photoURL = (user.photoURL || '').slice(0, 500);
  const email = (user.email || '').trim().slice(0, 254);
  if (email.length < 3) return;

  const accountSig = `${email}|${displayName}|${photoURL}`;
  if (!options?.forceRefresh && syncedAccountSignatureByUid.get(uid) === accountSig) {
    return;
  }
  if (!options?.forceRefresh && readAccountSyncCache(uid, accountSig)) {
    syncedAccountSignatureByUid.set(uid, accountSig);
    return;
  }

  const userPath = `users/${uid}`;
  const profilePath = `publicProfiles/${uid}`;
  const store = options?.store;
  const userRef = store ? null : doc(db, userPath);
  const profileRef = store ? null : doc(db, profilePath);

  let currentOp: OperationType = OperationType.GET;
  try {
    const existingUserSnap = store ? await store.getDoc(userPath) : await getDoc(userRef!);
    const userExists = store
      ? (existingUserSnap as { exists: boolean }).exists
      : (existingUserSnap as { exists: () => boolean }).exists();
    if (userExists) {
      const existingData =
        (store
          ? (existingUserSnap as { data?: Record<string, any> }).data
          : (existingUserSnap as { data: () => Record<string, any> }).data()) || {};
      const unchanged =
        String(existingData.email || '') === email &&
        String(existingData.displayName || '') === displayName &&
        String(existingData.photoURL || '') === photoURL;
      if (!unchanged) {
        currentOp = OperationType.UPDATE;
        await guardFirestoreWrite(() =>
          store
            ? store.updateDoc(userPath, {
                email,
                displayName,
                photoURL,
                updatedAt: serverTimestamp(),
              })
            : updateDoc(userRef!, {
                email,
                displayName,
                photoURL,
                updatedAt: serverTimestamp(),
              })
        );
      }
    } else {
      currentOp = OperationType.CREATE;
      await guardFirestoreWrite(() =>
        store
          ? store.setDoc(userPath, {
              uid,
              email,
              displayName,
              photoURL,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            })
          : setDoc(userRef!, {
              uid,
              email,
              displayName,
              photoURL,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            })
      );
    }
  } catch (error) {
    if (isFirestoreOfflineError(error)) {
      return;
    }
    rethrowFirestoreError(error, currentOp, userPath);
  }

  let profileOp: OperationType = OperationType.GET;
  try {
    const existingProfileSnap = store ? await store.getDoc(profilePath) : await getDoc(profileRef!);
    const profileExists = store
      ? (existingProfileSnap as { exists: boolean }).exists
      : (existingProfileSnap as { exists: () => boolean }).exists();
    if (profileExists) {
      const existingProf =
        (store
          ? (existingProfileSnap as { data?: Record<string, any> }).data
          : (existingProfileSnap as { data: () => Record<string, any> }).data()) || {};
      const unchanged =
        String(existingProf.displayName || '') === displayName &&
        String(existingProf.photoURL || '') === photoURL;
      if (!unchanged) {
        profileOp = OperationType.UPDATE;
        await guardFirestoreWrite(() =>
          store
            ? store.updateDoc(profilePath, {
                displayName,
                photoURL,
                updatedAt: serverTimestamp(),
              })
            : updateDoc(profileRef!, {
                displayName,
                photoURL,
                updatedAt: serverTimestamp(),
              })
        );
      }
    } else {
      profileOp = OperationType.CREATE;
      await guardFirestoreWrite(() =>
        store
          ? store.setDoc(profilePath, {
              uid,
              displayName,
              photoURL,
              bio: 'Battle Spirits deck architect & tournament contender.',
              favoriteColor: 'Red',
              followersCount: 0,
              isPublic: true,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            })
          : setDoc(profileRef!, {
              uid,
              displayName,
              photoURL,
              bio: 'Battle Spirits deck architect & tournament contender.',
              favoriteColor: 'Red',
              followersCount: 0,
              isPublic: true,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            })
      );
    }
    syncedAccountSignatureByUid.set(uid, accountSig);
    writeAccountSyncCache(uid, accountSig);
  } catch (error) {
    if (isFirestoreOfflineError(error)) {
      return;
    }
    rethrowFirestoreError(error, profileOp, profilePath);
  }
}

export async function fetchUserCloudLibrary(
  uid: string,
  options?: { store?: CloudSyncStoreAdapter; forceRefresh?: boolean; useCache?: boolean }
): Promise<{
  folders: DeckFolder[];
  decks: Deck[];
}> {
  if (!uid) return { folders: [], decks: [] };
  if (isCloudQuotaCooldownActive()) {
    throw createQuotaExceededError();
  }
  if (isBrowserOffline()) {
    throw createOfflineError();
  }

  handleCloudUidTransition(uid);
  const allowBrowserCache = options?.useCache ?? !options?.store;
  if (allowBrowserCache && !options?.forceRefresh) {
    const cached = readCloudLibraryCache(uid);
    if (cached) {
      rehydrateUidSnapshotsFromLibrary(uid, cached.folders, cached.decks);
      return cached;
    }
  }

  const foldersPath = `users/${uid}/folders`;
  const decksPath = `users/${uid}/decks`;
  let folders: DeckFolder[] = [];
  let decks: Deck[] = [];
  const folderSnapshots = getUidSnapshotMap(syncedFolderSnapshotByUid, uid);
  const deckSnapshots = getUidSnapshotMap(syncedDeckSnapshotByUid, uid);

  try {
    const folderRows = options?.store
      ? await options.store.listFolders(uid)
      : (await getDocs(query(collection(db, foldersPath), where('ownerUid', '==', uid)))).docs.map(
          (snap) => ({ id: snap.id, data: snap.data() })
        );
    folderSnapshots.clear();
    folders = folderRows.map((snap) => {
      const d = snap.data || {};
      const folderId = sanitizeId(String(d.id || snap.id));
      const safeName = String(d.name || 'Untitled Folder').trim().slice(0, 80) || 'Folder';
      const safeColor = VALID_COLORS.includes(d.color) ? (d.color as CardColor) : undefined;
      folderSnapshots.set(folderId, serializeFolderSnapshot(safeName, safeColor || ''));
      return {
        id: String(d.id || snap.id),
        name: String(d.name || 'Untitled Folder'),
        color: safeColor,
        createdAt: String(d.clientCreatedAt || new Date().toISOString().slice(0, 10)),
      };
    });
  } catch (error) {
    rethrowFirestoreError(error, OperationType.LIST, foldersPath);
  }

  try {
    const deckRows = options?.store
      ? await options.store.listDecks(uid)
      : (await getDocs(query(collection(db, decksPath), where('ownerUid', '==', uid)))).docs.map(
          (snap) => ({ id: snap.id, data: snap.data() })
        );
    deckSnapshots.clear();
    decks = deckRows.map((snap) => {
      const d = snap.data || {};
      const deckId = sanitizeId(String(d.id || snap.id));
      const entries: DeckEntry[] = Array.isArray(d.entries)
        ? d.entries
            .filter((e: any) => e && typeof e.cardId === 'string')
            .map((e: any) => ({
              cardId: String(e.cardId),
              quantity: Math.max(1, Math.min(20, Math.round(Number(e.quantity) || 1))),
            }))
        : [];
      const safeName = String(d.name || 'Untitled Deck').trim().slice(0, 100) || 'Deck';
      const safeFmt: GameFormat = d.format === 'Standard' ? 'Standard' : 'Eternal';
      const safeArch = String(d.archetype || '').trim().slice(0, 100);
      const safeFolderId = String(d.folderId || '').trim().slice(0, 128);
      const safeCat = String(d.category || '').trim().slice(0, 80);
      const safeUpdated = String(d.clientUpdatedAt || new Date().toISOString().slice(0, 10)).slice(0, 40);
      const cleanEntries = entries.slice(0, CLOUD_SYNC_MAX_ENTRIES).map((e) => ({
        cardId: String(e.cardId).slice(0, CLOUD_SYNC_MAX_CARD_ID_LENGTH),
        quantity: e.quantity,
      }));
      deckSnapshots.set(
        deckId,
        serializeDeckSnapshot(safeName, safeFmt, safeArch, safeFolderId, safeCat, safeUpdated, cleanEntries)
      );

      return {
        id: String(d.id || snap.id),
        name: String(d.name || 'Untitled Deck'),
        format: safeFmt,
        archetype: String(d.archetype || 'Custom Build'),
        ...(typeof d.folderId === 'string' && d.folderId ? { folderId: d.folderId } : {}),
        ...(typeof d.category === 'string' && d.category ? { category: d.category } : {}),
        updatedAt: safeUpdated,
        entries,
      };
    });
  } catch (error) {
    rethrowFirestoreError(error, OperationType.LIST, decksPath);
  }

  if (allowBrowserCache) {
    writeCloudLibraryCache(uid, folders, decks);
  }

  return { folders, decks };
}

export async function syncAllDecksAndFoldersToCloud(
  uid: string,
  folders: DeckFolder[],
  decks: Deck[],
  options?: { force?: boolean; store?: CloudSyncStoreAdapter; useCache?: boolean }
): Promise<void> {
  if (!uid) return;
  const previous = syncQueueByUid.get(uid) ?? Promise.resolve();
  const task = previous
    .catch(() => {})
    .then(() => runSyncAllDecksAndFoldersToCloud(uid, folders, decks, options));
  const queueTail = task.catch(() => {});
  syncQueueByUid.set(uid, queueTail);
  try {
    return await task;
  } finally {
    if (syncQueueByUid.get(uid) === queueTail) {
      syncQueueByUid.delete(uid);
    }
  }
}

async function runSyncAllDecksAndFoldersToCloud(
  uid: string,
  folders: DeckFolder[],
  decks: Deck[],
  options?: { force?: boolean; store?: CloudSyncStoreAdapter; useCache?: boolean }
): Promise<void> {
  if (!uid) return;
  if (isCloudQuotaCooldownActive()) {
    if (options?.force) {
      throw createQuotaExceededError();
    }
    return;
  }
  if (isBrowserOffline()) {
    if (options?.force) {
      throw createOfflineError();
    }
    return;
  }

  const folderSnapshots = getUidSnapshotMap(syncedFolderSnapshotByUid, uid);
  const deckSnapshots = getUidSnapshotMap(syncedDeckSnapshotByUid, uid);

  for (const folder of folders) {
    if (isCloudQuotaCooldownActive()) {
      throw createQuotaExceededError();
    }
    const folderId = sanitizeId(folder.id);
    const colorVal = sanitizeOptionalColor(folder.color);
    const safeName = (folder.name || 'Untitled Folder').trim().slice(0, 80) || 'Folder';
    const nextSig = serializeFolderSnapshot(safeName, colorVal);

    if (!options?.force && folderSnapshots.get(folderId) === nextSig) {
      continue;
    }

    const path = `users/${uid}/folders/${folderId}`;
    const store = options?.store;
    const ref = store ? null : doc(db, path);
    try {
      if (folderSnapshots.has(folderId)) {
        try {
          await guardFirestoreWrite(() =>
            store
              ? store.updateDoc(path, {
                  name: safeName,
                  color: colorVal,
                  updatedAt: serverTimestamp(),
                })
              : updateDoc(ref!, {
                  name: safeName,
                  color: colorVal,
                  updatedAt: serverTimestamp(),
                })
          );
          folderSnapshots.set(folderId, nextSig);
          continue;
        } catch (updateErr) {
          const code = typeof updateErr === 'object' && updateErr !== null && 'code' in updateErr
            ? String((updateErr as { code?: unknown }).code || '')
            : '';
          if (code !== 'not-found') {
            throw updateErr;
          }
        }
      }

      const snap = store ? await store.getDoc(path) : await getDoc(ref!);
      const snapExists = store
        ? (snap as { exists: boolean }).exists
        : (snap as { exists: () => boolean }).exists();
      if (snapExists) {
        const existing = (store ? (snap as { data?: Record<string, any> }).data : (snap as { data: () => Record<string, any> }).data()) || {};
        const unchanged =
          String(existing.name || '') === safeName &&
          String(existing.color || '') === colorVal;
        if (!unchanged) {
          await guardFirestoreWrite(() =>
            store
              ? store.updateDoc(path, {
                  name: safeName,
                  color: colorVal,
                  updatedAt: serverTimestamp(),
                })
              : updateDoc(ref!, {
                  name: safeName,
                  color: colorVal,
                  updatedAt: serverTimestamp(),
                })
          );
        }
      } else {
        await guardFirestoreWrite(() =>
          store
            ? store.setDoc(path, {
                id: folderId,
                ownerUid: uid,
                name: safeName,
                color: colorVal,
                clientCreatedAt: (folder.createdAt || new Date().toISOString().slice(0, 10)).slice(0, 40),
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              })
            : setDoc(ref!, {
                id: folderId,
                ownerUid: uid,
                name: safeName,
                color: colorVal,
                clientCreatedAt: (folder.createdAt || new Date().toISOString().slice(0, 10)).slice(0, 40),
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              })
        );
      }
      folderSnapshots.set(folderId, nextSig);
    } catch (error) {
      rethrowFirestoreError(error, OperationType.WRITE, path);
    }
  }

  for (const deck of decks) {
    if (isCloudQuotaCooldownActive()) {
      throw createQuotaExceededError();
    }
    const deckId = sanitizeId(deck.id);
    const cleanEntries = (deck.entries || [])
      .filter((e) => e && e.cardId && e.quantity > 0)
      .slice(0, CLOUD_SYNC_MAX_ENTRIES)
      .map((e) => ({
        cardId: String(e.cardId).slice(0, CLOUD_SYNC_MAX_CARD_ID_LENGTH),
        quantity: Math.max(
          1,
          Math.min(CLOUD_SYNC_MAX_QUANTITY, Math.round(Number(e.quantity) || 1))
        ),
      }));

    const safeName = (deck.name || 'Untitled Deck').trim().slice(0, 100) || 'Deck';
    const safeFmt: GameFormat = deck.format === 'Standard' ? 'Standard' : 'Eternal';
    const safeArch = (deck.archetype || '').trim().slice(0, 100);
    const safeFolderId = (deck.folderId || '').trim().slice(0, 128);
    const safeCat = (deck.category || '').trim().slice(0, 80);
    const safeUpdated = (deck.updatedAt || new Date().toISOString().slice(0, 10)).slice(0, 40);
    const nextSig = serializeDeckSnapshot(
      safeName,
      safeFmt,
      safeArch,
      safeFolderId,
      safeCat,
      safeUpdated,
      cleanEntries
    );

    if (!options?.force && deckSnapshots.get(deckId) === nextSig) {
      continue;
    }

    const path = `users/${uid}/decks/${deckId}`;
    const store = options?.store;
    const ref = store ? null : doc(db, path);
    try {
      if (deckSnapshots.has(deckId)) {
        try {
          await guardFirestoreWrite(() =>
            store
              ? store.updateDoc(path, {
                  name: safeName,
                  format: safeFmt,
                  archetype: safeArch,
                  folderId: safeFolderId,
                  category: safeCat,
                  clientUpdatedAt: safeUpdated,
                  entries: cleanEntries,
                  updatedAt: serverTimestamp(),
                })
              : updateDoc(ref!, {
                  name: safeName,
                  format: safeFmt,
                  archetype: safeArch,
                  folderId: safeFolderId,
                  category: safeCat,
                  clientUpdatedAt: safeUpdated,
                  entries: cleanEntries,
                  updatedAt: serverTimestamp(),
                })
          );
          deckSnapshots.set(deckId, nextSig);
          continue;
        } catch (updateErr) {
          const code = typeof updateErr === 'object' && updateErr !== null && 'code' in updateErr
            ? String((updateErr as { code?: unknown }).code || '')
            : '';
          if (code !== 'not-found') {
            throw updateErr;
          }
        }
      }

      const snap = store ? await store.getDoc(path) : await getDoc(ref!);
      const snapExists = store
        ? (snap as { exists: boolean }).exists
        : (snap as { exists: () => boolean }).exists();
      if (snapExists) {
        const existing = (store ? (snap as { data?: Record<string, any> }).data : (snap as { data: () => Record<string, any> }).data()) || {};
        const existingEntries = Array.isArray(existing.entries)
          ? existing.entries.map((e: any) => ({
              cardId: String(e?.cardId || ''),
              quantity: Number(e?.quantity || 0),
            }))
          : [];
        const unchanged =
          String(existing.name || '') === safeName &&
          String(existing.format || 'Eternal') === safeFmt &&
          String(existing.archetype || '') === safeArch &&
          String(existing.folderId || '') === safeFolderId &&
          String(existing.category || '') === safeCat &&
          String(existing.clientUpdatedAt || '') === safeUpdated &&
          JSON.stringify(existingEntries) === JSON.stringify(cleanEntries);
        if (!unchanged) {
          await guardFirestoreWrite(() =>
            store
              ? store.updateDoc(path, {
                  name: safeName,
                  format: safeFmt,
                  archetype: safeArch,
                  folderId: safeFolderId,
                  category: safeCat,
                  clientUpdatedAt: safeUpdated,
                  entries: cleanEntries,
                  updatedAt: serverTimestamp(),
                })
              : updateDoc(ref!, {
                  name: safeName,
                  format: safeFmt,
                  archetype: safeArch,
                  folderId: safeFolderId,
                  category: safeCat,
                  clientUpdatedAt: safeUpdated,
                  entries: cleanEntries,
                  updatedAt: serverTimestamp(),
                })
          );
        }
      } else {
        await guardFirestoreWrite(() =>
          store
            ? store.setDoc(path, {
                id: deckId,
                ownerUid: uid,
                name: safeName,
                format: safeFmt,
                archetype: safeArch,
                folderId: safeFolderId,
                category: safeCat,
                clientUpdatedAt: safeUpdated,
                entries: cleanEntries,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              })
            : setDoc(ref!, {
                id: deckId,
                ownerUid: uid,
                name: safeName,
                format: safeFmt,
                archetype: safeArch,
                folderId: safeFolderId,
                category: safeCat,
                clientUpdatedAt: safeUpdated,
                entries: cleanEntries,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              })
        );
      }
      deckSnapshots.set(deckId, nextSig);
    } catch (error) {
      rethrowFirestoreError(error, OperationType.WRITE, path);
    }
  }

  if (!options?.store || options?.useCache) {
    const prevCached = folders.length === 0 ? readCloudLibraryCache(uid) : null;
    writeCloudLibraryCache(uid, prevCached ? prevCached.folders : folders, decks);
  }
}

export async function deleteCloudDeck(uid: string, deckId: string): Promise<void> {
  if (isCloudQuotaCooldownActive() || isBrowserOffline()) return;
  const safeId = sanitizeId(deckId);
  const path = `users/${uid}/decks/${safeId}`;
  try {
    await guardFirestoreWrite(() => deleteDoc(doc(db, path)));
    syncedDeckSnapshotByUid.get(uid)?.delete(safeId);
    removeBrowserCacheByPrefixOrKey(CLOUD_LIBRARY_CACHE_PREFIX, `${CLOUD_LIBRARY_CACHE_PREFIX}${uid}`);
  } catch (error) {
    rethrowFirestoreError(error, OperationType.DELETE, path);
  }
}

export async function deleteCloudFolder(uid: string, folderId: string): Promise<void> {
  if (isCloudQuotaCooldownActive() || isBrowserOffline()) return;
  const safeId = sanitizeId(folderId);
  const path = `users/${uid}/folders/${safeId}`;
  try {
    await guardFirestoreWrite(() => deleteDoc(doc(db, path)));
    syncedFolderSnapshotByUid.get(uid)?.delete(safeId);
    removeBrowserCacheByPrefixOrKey(CLOUD_LIBRARY_CACHE_PREFIX, `${CLOUD_LIBRARY_CACHE_PREFIX}${uid}`);
  } catch (error) {
    rethrowFirestoreError(error, OperationType.DELETE, path);
  }
}
