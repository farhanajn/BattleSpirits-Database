import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { BattleSpiritsCard } from '../types/card';
import { COLOR_META } from '../data/theme';
import {
  buildFallbackWikiImageUrl,
  buildGalleryFallbackWikiImageUrl,
  buildWikiImageUrl,
  clearCardSessionLookupFailure,
  getCachedResolvedCardUrl,
  getCachedWikiImageStatus,
  getCardLookupKey,
  isCardSessionLookupFailed,
  markCardSessionLookupFailed,
  markWikiImageError,
  markWikiImageLoaded,
  notifyCardArtworkResolved,
  resolveCardArtworkFast,
  subscribeCardArtworkResolved,
} from '../utils/wikiImageClient';
import { getManualWikiMapping } from '../utils/ManualWikiMapping';

interface CardArtworkProps {
  card: BattleSpiritsCard;
  imageUrl?: string;
  className?: string;
  fit?: 'cover' | 'contain';
  eager?: boolean;
}

const CardArtworkInner: React.FC<CardArtworkProps> = ({
  card,
  imageUrl,
  className = '',
  fit = 'cover',
  eager = false,
}) => {
  const rawInstanceId = useId();
  const safeInstanceId = rawInstanceId.replace(/[^a-zA-Z0-9_-]/g, '_') || 'inst';
  const safeCardId = (card.id || 'card').replace(/[^a-zA-Z0-9_-]/g, '_') || 'card';
  const glowGradientId = `glow-${safeCardId}-${safeInstanceId}`;
  const cardIdLower = (card.id || '').trim().toLowerCase();
  const lookupKey = useMemo(() => getCardLookupKey(card), [card]);
  const primaryGalleryUrl = card.galleryImages?.[0]?.url || '';
  const targetKey = useMemo(
    () => `${lookupKey}|${primaryGalleryUrl}|${(imageUrl || '').trim()}`,
    [lookupKey, primaryGalleryUrl, imageUrl]
  );

  const primarySrc = useMemo(
    () => buildWikiImageUrl(card, imageUrl),
    [card, imageUrl]
  );
  const galleryFallbackSrc = useMemo(
    () =>
      buildGalleryFallbackWikiImageUrl(
        card,
        primarySrc ? [primarySrc] : []
      ),
    [card, primarySrc]
  );
  const apiFallbackSrc = useMemo(() => buildFallbackWikiImageUrl(card), [card]);
  const firstFallbackSrc = useMemo(() => {
    if (galleryFallbackSrc && galleryFallbackSrc !== primarySrc) {
      return galleryFallbackSrc;
    }
    if (apiFallbackSrc && apiFallbackSrc !== primarySrc) {
      return apiFallbackSrc;
    }
    return '';
  }, [galleryFallbackSrc, apiFallbackSrc, primarySrc]);
  const secondFallbackSrc = useMemo(() => {
    if (
      galleryFallbackSrc &&
      galleryFallbackSrc !== primarySrc &&
      apiFallbackSrc &&
      apiFallbackSrc !== primarySrc &&
      apiFallbackSrc !== galleryFallbackSrc
    ) {
      return apiFallbackSrc;
    }
    return '';
  }, [galleryFallbackSrc, apiFallbackSrc, primarySrc]);

  const initialResolvedSrc = useMemo(() => {
    if (imageUrl) return null;
    const cached = getCachedResolvedCardUrl(card);
    return cached && cached !== primarySrc ? cached : null;
  }, [card, imageUrl, primarySrc]);

  const containerRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const activeTargetKeyRef = useRef(targetKey);
  activeTargetKeyRef.current = targetKey;

  const retryTimerRef = useRef<number | null>(null);
  const transientRetriedRef = useRef<boolean>(false);
  const sequentialAttemptedRef = useRef<boolean>(false);

  const hasManual = Boolean(getManualWikiMapping(card));
  const hasUsableGalleryFallback = Boolean(
    galleryFallbackSrc && getCachedWikiImageStatus(galleryFallbackSrc) !== 'error'
  );
  const initialSessionFailed =
    !imageUrl && !hasManual && !hasUsableGalleryFallback && isCardSessionLookupFailed(card);
  const initialPrimaryStatus = primarySrc ? getCachedWikiImageStatus(primarySrc) : 'error';
  const initialFirstFbStatus = firstFallbackSrc
    ? getCachedWikiImageStatus(firstFallbackSrc)
    : 'error';
  const initialSecondFbStatus = secondFallbackSrc
    ? getCachedWikiImageStatus(secondFallbackSrc)
    : 'error';
  // Never initialize straight into finalError unless session lookup already failed (preserving bounded cooldown).
  const initialFinalError =
    initialSessionFailed ||
    (Boolean(imageUrl) &&
      !initialResolvedSrc &&
      (initialPrimaryStatus === 'error' || !primarySrc) &&
      (!firstFallbackSrc || initialFirstFbStatus === 'error') &&
      (!secondFallbackSrc || initialSecondFbStatus === 'error'));

  const [syncedKey, setSyncedKey] = useState<string>(targetKey);
  const [inView, setInView] = useState<boolean>(
    () =>
      eager ||
      typeof IntersectionObserver === 'undefined' ||
      getCachedWikiImageStatus(initialResolvedSrc || primarySrc) === 'loaded'
  );
  const [fallbackTier, setFallbackTier] = useState<0 | 1 | 2>(0);
  const [resolvedSrc, setResolvedSrc] = useState<string | null>(initialResolvedSrc);
  const [loaded, setLoaded] = useState<boolean>(
    () =>
      !initialSessionFailed &&
      getCachedWikiImageStatus(initialResolvedSrc || primarySrc) === 'loaded'
  );
  const [finalError, setFinalError] = useState<boolean>(initialFinalError);

  if (syncedKey !== targetKey) {
    setSyncedKey(targetKey);
    const hasManualNow = Boolean(getManualWikiMapping(card));
    const hasGalleryNow = Boolean(
      galleryFallbackSrc && getCachedWikiImageStatus(galleryFallbackSrc) !== 'error'
    );
    const immediateSessionFail =
      !imageUrl && !hasManualNow && !hasGalleryNow && isCardSessionLookupFailed(card);
    const nextPrimaryStatus = primarySrc ? getCachedWikiImageStatus(primarySrc) : 'error';
    const nextFirstFbStatus = firstFallbackSrc
      ? getCachedWikiImageStatus(firstFallbackSrc)
      : 'error';
    const nextSecondFbStatus = secondFallbackSrc
      ? getCachedWikiImageStatus(secondFallbackSrc)
      : 'error';

    let nextTier: 0 | 1 | 2 = 0;
    let nextActiveUrl = initialResolvedSrc || primarySrc;
    let immediateFail = immediateSessionFail;
    if (!immediateFail && !initialResolvedSrc && (nextPrimaryStatus === 'error' || !primarySrc)) {
      if (firstFallbackSrc && nextFirstFbStatus !== 'error') {
        nextTier = 1;
        nextActiveUrl = firstFallbackSrc;
      } else if (secondFallbackSrc && nextSecondFbStatus !== 'error') {
        nextTier = 2;
        nextActiveUrl = secondFallbackSrc;
      } else if (imageUrl) {
        immediateFail = true;
      }
    }

    const nextLoaded =
      !immediateFail &&
      Boolean(nextActiveUrl && getCachedWikiImageStatus(nextActiveUrl) === 'loaded');
    setResolvedSrc(immediateFail ? null : initialResolvedSrc);
    setFallbackTier(nextTier);
    setFinalError(immediateFail);
    setLoaded(nextLoaded);
    if (nextLoaded && !inView) {
      setInView(true);
    }
  }

  const meta = COLOR_META[card.color] || COLOR_META.Red;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (retryTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, []);

  const triggerSequentialRecovery = React.useCallback(
    (capturedKey: string) => {
      if (sequentialAttemptedRef.current || imageUrl) {
        if (!imageUrl && !getManualWikiMapping(card)) {
          markCardSessionLookupFailed(card);
        }
        setFinalError(true);
        return;
      }
      sequentialAttemptedRef.current = true;
      void resolveCardArtworkFast(card).then((res) => {
        if (!mountedRef.current || activeTargetKeyRef.current !== capturedKey) return;

        const nextProxy = res.proxyUrl;
        const nextDirect = res.url;

        if (
          res.ok &&
          nextProxy &&
          nextProxy !== primarySrc &&
          nextProxy !== firstFallbackSrc &&
          nextProxy !== secondFallbackSrc &&
          getCachedWikiImageStatus(nextProxy) !== 'error'
        ) {
          clearCardSessionLookupFailure(card);
          setResolvedSrc(nextProxy);
          setFinalError(false);
          setLoaded(getCachedWikiImageStatus(nextProxy) === 'loaded');
          return;
        }

        if (
          res.ok &&
          nextDirect &&
          nextDirect !== primarySrc &&
          nextDirect !== firstFallbackSrc &&
          nextDirect !== secondFallbackSrc &&
          getCachedWikiImageStatus(nextDirect) !== 'error'
        ) {
          clearCardSessionLookupFailure(card);
          setResolvedSrc(nextDirect);
          setFinalError(false);
          setLoaded(getCachedWikiImageStatus(nextDirect) === 'loaded');
          return;
        }

        // Metadata confirms Wiki art exists, so allow ONE bounded transient retry if proxy had a hiccup
        if (res.ok && !transientRetriedRef.current && typeof window !== 'undefined') {
          const retryBase = nextProxy || firstFallbackSrc || secondFallbackSrc || primarySrc;
          if (retryBase && retryBase.startsWith('/api/wiki/image')) {
            transientRetriedRef.current = true;
            const sep = retryBase.includes('?') ? '&' : '?';
            const retryUrl = `${retryBase}${sep}rt=1`;
            retryTimerRef.current = window.setTimeout(() => {
              retryTimerRef.current = null;
              if (!mountedRef.current || activeTargetKeyRef.current !== capturedKey) return;
              setResolvedSrc(retryUrl);
              setFinalError(false);
              setLoaded(false);
            }, 450);
            return;
          }
        }

        if (!getManualWikiMapping(card)) {
          markCardSessionLookupFailed(card, res.failureReason || 'Artwork unavailable on Wiki');
        }
        setFinalError(true);
      });
    },
    [card, imageUrl, primarySrc, firstFallbackSrc, secondFallbackSrc]
  );

  useEffect(() => {
    if (retryTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    activeTargetKeyRef.current = targetKey;
    sequentialAttemptedRef.current = false;
    transientRetriedRef.current = false;

    const hasManualNow = Boolean(getManualWikiMapping(card));
    const hasGalleryNow = Boolean(
      galleryFallbackSrc && getCachedWikiImageStatus(galleryFallbackSrc) !== 'error'
    );
    if (!imageUrl && !hasManualNow && !hasGalleryNow && isCardSessionLookupFailed(card)) {
      setResolvedSrc(null);
      setFallbackTier(0);
      setFinalError(true);
      setLoaded(false);
      return;
    }

    const cachedResolved = !imageUrl ? getCachedResolvedCardUrl(card) : null;
    if (
      cachedResolved &&
      cachedResolved !== primarySrc &&
      getCachedWikiImageStatus(cachedResolved) !== 'error'
    ) {
      const cachedLoaded = getCachedWikiImageStatus(cachedResolved) === 'loaded';
      setResolvedSrc(cachedResolved);
      setFallbackTier(0);
      setFinalError(false);
      setLoaded(cachedLoaded);
      if (cachedLoaded) {
        setInView(true);
      }
      return;
    }

    setResolvedSrc(null);

    const primaryStatus = primarySrc ? getCachedWikiImageStatus(primarySrc) : 'error';
    const firstFbStatus = firstFallbackSrc
      ? getCachedWikiImageStatus(firstFallbackSrc)
      : 'error';
    const secondFbStatus = secondFallbackSrc
      ? getCachedWikiImageStatus(secondFallbackSrc)
      : 'error';

    if (primaryStatus === 'error' || !primarySrc) {
      if (firstFallbackSrc && firstFbStatus !== 'error') {
        setFallbackTier(1);
        setFinalError(false);
        const fbLoaded = firstFbStatus === 'loaded';
        setLoaded(fbLoaded);
        if (fbLoaded) setInView(true);
      } else if (secondFallbackSrc && secondFbStatus !== 'error') {
        setFallbackTier(2);
        setFinalError(false);
        const fb2Loaded = secondFbStatus === 'loaded';
        setLoaded(fb2Loaded);
        if (fb2Loaded) setInView(true);
      } else if (!imageUrl) {
        // Primary & fallback cached URLs previously failed; resolve fresh via Wiki metadata instead of dead-ending
        setFallbackTier(0);
        setLoaded(false);
        triggerSequentialRecovery(targetKey);
      } else {
        setFallbackTier(0);
        setFinalError(true);
        setLoaded(false);
      }
    } else {
      const isPrimaryLoaded = primaryStatus === 'loaded';
      if (isPrimaryLoaded) {
        setInView(true);
      }
      setFallbackTier(0);
      setFinalError(false);
      setLoaded(isPrimaryLoaded);
    }
  }, [
    card,
    imageUrl,
    primarySrc,
    galleryFallbackSrc,
    firstFallbackSrc,
    secondFallbackSrc,
    targetKey,
    triggerSequentialRecovery,
  ]);

  // Synchronize successful artwork loads (e.g. from CardDetailSheet hydration or gallery selection) to grid cards
  useEffect(() => {
    if (imageUrl) return;
    return subscribeCardArtworkResolved((payload) => {
      if (!mountedRef.current || activeTargetKeyRef.current !== targetKey) return;
      const matchesCard =
        (cardIdLower && payload.cardId === cardIdLower) || payload.lookupKey === lookupKey;
      if (!matchesCard || !payload.url) return;
      if (loaded && !finalError) return;
      clearCardSessionLookupFailure(card);
      setResolvedSrc(payload.url);
      setFinalError(false);
      setLoaded(getCachedWikiImageStatus(payload.url) === 'loaded');
      setInView(true);
    });
  }, [imageUrl, targetKey, cardIdLower, lookupKey, card, loaded, finalError]);

  useEffect(() => {
    if (eager || inView) return;
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === 'undefined') {
      setInView(true);
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting || entry.intersectionRatio > 0) {
            setInView(true);
            observer.disconnect();
            break;
          }
        }
      },
      { rootMargin: '420px 0px' }
    );

    observer.observe(el);
    return () => observer.disconnect();
  }, [eager, inView]);

  const activeSrc =
    resolvedSrc ||
    (fallbackTier === 1
      ? firstFallbackSrc
      : fallbackTier === 2
      ? secondFallbackSrc
      : primarySrc);
  const shouldRenderImg = Boolean(activeSrc && !finalError && (eager || inView));

  const handleLoad = () => {
    if (activeTargetKeyRef.current !== targetKey) return;
    if (activeSrc) markWikiImageLoaded(activeSrc);
    if (resolvedSrc && resolvedSrc.includes('rt=1') && primarySrc) {
      markWikiImageLoaded(primarySrc);
    }
    clearCardSessionLookupFailure(card);
    if (activeSrc) {
      notifyCardArtworkResolved(card, activeSrc);
    }
    setLoaded(true);
    setFinalError(false);
  };

  const handleError = () => {
    const capturedKey = targetKey;
    if (activeTargetKeyRef.current !== capturedKey) return;

    if (activeSrc) markWikiImageError(activeSrc);

    if (!resolvedSrc && fallbackTier === 0 && firstFallbackSrc) {
      if (getCachedWikiImageStatus(firstFallbackSrc) !== 'error') {
        setFallbackTier(1);
        setLoaded(false);
        return;
      }
    }

    if (!resolvedSrc && fallbackTier < 2 && secondFallbackSrc) {
      if (getCachedWikiImageStatus(secondFallbackSrc) !== 'error') {
        setFallbackTier(2);
        setLoaded(false);
        return;
      }
    }

    if (!sequentialAttemptedRef.current && !imageUrl && !resolvedSrc) {
      triggerSequentialRecovery(capturedKey);
      return;
    }

    if (!imageUrl && !getManualWikiMapping(card)) {
      markCardSessionLookupFailed(card);
    }
    setFinalError(true);
  };

  return (
    <div
      ref={containerRef}
      className={`relative overflow-hidden bg-gradient-to-br ${meta.gradient} ${className}`}
      aria-label={`${card.name} artwork`}
    >
      {/* Elemental SVG Illustration Backdrop / Final Fallback */}
      <svg
        viewBox="0 0 320 240"
        className={`w-full h-full ${fit === 'contain' ? 'object-contain' : 'object-cover'}`}
        preserveAspectRatio={fit === 'contain' ? 'xMidYMid meet' : 'xMidYMid slice'}
        aria-hidden="true"
      >
        <defs>
          <radialGradient id={glowGradientId} cx="50%" cy="45%" r="55%">
            <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.32" />
            <stop offset="60%" stopColor={meta.hex} stopOpacity="0.18" />
            <stop offset="100%" stopColor="#090D16" stopOpacity="0.7" />
          </radialGradient>
        </defs>
        <rect width="320" height="240" fill={`url(#${glowGradientId})`} />
        <g opacity="0.22" stroke="#FFFFFF" strokeWidth="1" fill="none">
          <circle cx="160" cy="112" r="78" />
          <circle cx="160" cy="112" r="54" strokeDasharray="6 5" />
          <polygon points="160,26 234,156 86,156" />
        </g>

        {card.artVariant === 'magic' && (
          <g transform="translate(160 112)" stroke="#FFFFFF" fill="none">
            <circle r="52" strokeWidth="2.2" opacity="0.9" />
            <circle r="36" strokeWidth="1.5" strokeDasharray="4 4" opacity="0.75" />
            <polygon points="0,-46 40,24 -40,24" strokeWidth="2" opacity="0.9" />
            <polygon points="0,46 40,-24 -40,-24" strokeWidth="2" opacity="0.9" />
            <circle r="10" fill="#FFFFFF" opacity="0.9" />
          </g>
        )}

        {card.artVariant === 'nexus' && (
          <g transform="translate(160 120)" fill="#FFFFFF" opacity="0.88">
            <polygon points="-76,65 -42,-35 -12,65" opacity="0.55" />
            <polygon points="12,65 44,-45 78,65" opacity="0.55" />
            <polygon points="-32,65 0,-72 32,65" />
            <rect x="-85" y="62" width="170" height="6" rx="2" opacity="0.7" />
          </g>
        )}

        {card.artVariant === 'brave' && (
          <g transform="translate(160 115)" stroke="#FFFFFF" strokeWidth="2.5" fill="none" opacity="0.92">
            <path d="M0,-66 L14,-16 L0,64 L-14,-16 Z" fill="#FFFFFF" fillOpacity="0.22" />
            <path d="M-38,-14 L38,-14" strokeWidth="4" strokeLinecap="round" />
            <circle cx="0" cy="-14" r="9" fill="#FFFFFF" />
          </g>
        )}

        {['dragon', 'phantom', 'mecha', 'seraph', 'beast', 'titan'].includes(card.artVariant) && (
          <g transform="translate(160 114)" fill="#FFFFFF" opacity="0.9">
            <path
              d="M0,-58 L28,-12 L68,-26 L38,14 L46,56 L0,34 L-46,56 L-38,14 L-68,-26 L-28,-12 Z"
              fillOpacity="0.24"
              stroke="#FFFFFF"
              strokeWidth="2"
            />
            <polygon points="0,-34 20,10 0,34 -20,10" />
          </g>
        )}
      </svg>

      {/* Non-blocking loading shimmer + spinner while Wiki artwork loads */}
      {shouldRenderImg && !loaded && (
        <div
          className="pointer-events-none absolute inset-0 flex items-center justify-center bg-slate-950/35 animate-pulse"
          aria-hidden="true"
        >
          <Loader2 className="w-5 h-5 text-white/80 animate-spin drop-shadow" />
        </div>
      )}

      {/* Wiki-streamed card artwork */}
      {shouldRenderImg && (
        <img
          key={`${targetKey}|${activeSrc}`}
          src={activeSrc}
          alt={card.name}
          referrerPolicy="no-referrer"
          loading={eager ? 'eager' : 'lazy'}
          fetchPriority={eager ? 'high' : 'auto'}
          decoding="async"
          onLoad={handleLoad}
          onError={handleError}
          className={`absolute inset-0 w-full h-full transition-opacity duration-300 ${
            loaded ? 'opacity-100' : 'opacity-0'
          } ${
            fit === 'contain'
              ? 'object-contain bg-slate-950'
              : 'object-cover transition-transform duration-300 group-hover:scale-[1.03]'
          }`}
        />
      )}

      {fit === 'cover' && (
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-1/3 bg-gradient-to-t from-black/55 to-transparent" />
      )}

      {finalError && !loaded && (
        <div
          data-testid="artwork-unavailable-indicator"
          className="pointer-events-none absolute inset-x-2 bottom-2 z-10 flex justify-start"
        >
          <span className="max-w-full truncate inline-flex items-center px-2 py-0.5 rounded-md bg-slate-950/85 text-white/95 text-[10px] font-semibold tracking-wide ring-1 ring-white/25 shadow-sm">
            Artwork Unavailable
          </span>
        </div>
      )}
    </div>
  );
};

export const CardArtwork = React.memo(CardArtworkInner);
CardArtwork.displayName = 'CardArtwork';
