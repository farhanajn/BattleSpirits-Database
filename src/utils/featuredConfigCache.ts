import { DEFAULT_FEATURED_MODE, type FeaturedCardsMode } from './featuredCards';

export const SHARED_FEATURED_CONFIG_COLLECTION = 'appConfig';
export const SHARED_FEATURED_CONFIG_DOC_ID = 'featuredCards';
export const SHARED_FEATURED_CONFIG_PATH = `${SHARED_FEATURED_CONFIG_COLLECTION}/${SHARED_FEATURED_CONFIG_DOC_ID}`;
export const SHARED_FEATURED_CONFIG_CACHE_KEY = 'bsdatabase_shared_featured_config_v1';
export const SHARED_FEATURED_CONFIG_EVENT = 'bsdatabase:shared-featured-config';

export interface SharedFeaturedConfigState {
  mode: FeaturedCardsMode;
  updatedByUid?: string;
  updatedAtIso?: string;
  source: 'firestore' | 'cache' | 'default';
}

interface CachedSharedFeaturedConfig {
  mode: FeaturedCardsMode;
  updatedByUid?: string;
  updatedAtIso?: string;
  cachedAt: number;
}

export function normalizeFeaturedMode(raw: unknown): FeaturedCardsMode {
  return raw === 'latest' ? 'latest' : 'random';
}

export function readCachedSharedFeaturedConfig(): SharedFeaturedConfigState {
  try {
    if (typeof localStorage === 'undefined') {
      return { mode: DEFAULT_FEATURED_MODE, source: 'default' };
    }
    const raw = localStorage.getItem(SHARED_FEATURED_CONFIG_CACHE_KEY);
    if (!raw) {
      return { mode: DEFAULT_FEATURED_MODE, source: 'default' };
    }
    const parsed = JSON.parse(raw) as Partial<CachedSharedFeaturedConfig>;
    if (!parsed || (parsed.mode !== 'random' && parsed.mode !== 'latest')) {
      return { mode: DEFAULT_FEATURED_MODE, source: 'default' };
    }
    return {
      mode: parsed.mode,
      updatedByUid: typeof parsed.updatedByUid === 'string' ? parsed.updatedByUid : undefined,
      updatedAtIso: typeof parsed.updatedAtIso === 'string' ? parsed.updatedAtIso : undefined,
      source: 'cache',
    };
  } catch {
    return { mode: DEFAULT_FEATURED_MODE, source: 'default' };
  }
}

export function writeCachedSharedFeaturedConfig(config: SharedFeaturedConfigState): void {
  try {
    if (typeof localStorage !== 'undefined') {
      const payload: CachedSharedFeaturedConfig = {
        mode: normalizeFeaturedMode(config.mode),
        updatedByUid: config.updatedByUid,
        updatedAtIso: config.updatedAtIso,
        cachedAt: Date.now(),
      };
      localStorage.setItem(SHARED_FEATURED_CONFIG_CACHE_KEY, JSON.stringify(payload));
    }
  } catch {
    // ignore storage errors
  }
}

export function broadcastSharedFeaturedConfig(config: SharedFeaturedConfigState): void {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(
      new CustomEvent<SharedFeaturedConfigState>(SHARED_FEATURED_CONFIG_EVENT, {
        detail: config,
      })
    );
  } catch {
    // ignore environments without CustomEvent
  }
}

/**
 * Subscribes locally to Featured Cards mode updates via cached storage and tab/window events
 * without opening any Firestore listener or issuing cloud reads.
 */
export function subscribeToLocalSharedFeaturedConfig(
  onChange: (config: SharedFeaturedConfigState) => void
): () => void {
  onChange(readCachedSharedFeaturedConfig());

  const handleLocalBroadcast = (event: Event) => {
    const custom = event as CustomEvent<SharedFeaturedConfigState>;
    if (custom?.detail && (custom.detail.mode === 'random' || custom.detail.mode === 'latest')) {
      onChange(custom.detail);
    }
  };

  const handleStorageSync = (event: StorageEvent) => {
    if (event.key === SHARED_FEATURED_CONFIG_CACHE_KEY) {
      onChange(readCachedSharedFeaturedConfig());
    }
  };

  if (typeof window !== 'undefined') {
    window.addEventListener(SHARED_FEATURED_CONFIG_EVENT, handleLocalBroadcast);
    window.addEventListener('storage', handleStorageSync);
  }

  return () => {
    if (typeof window !== 'undefined') {
      window.removeEventListener(SHARED_FEATURED_CONFIG_EVENT, handleLocalBroadcast);
      window.removeEventListener('storage', handleStorageSync);
    }
  };
}

