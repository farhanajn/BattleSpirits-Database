import net from 'node:net';
import type { Request, RequestHandler, Response } from 'express';

export interface WikiRateLimitOptions {
  /** Time window in milliseconds (default: WIKI_RATE_LIMIT_WINDOW_MS or 60_000). */
  windowMs?: number;
  /** Max requests allowed per client per window (default: WIKI_RATE_LIMIT_MAX or 180). */
  maxRequests?: number;
  /** Maximum tracked client IP buckets in memory before LRU eviction (default: 10_000). */
  maxBuckets?: number;
  /**
   * Number of trusted reverse-proxy hops appending to the right side of X-Forwarded-For.
   * - 0 (default locally): never trusts X-Forwarded-For; uses socket remoteAddress.
   * - 1 (default on Cloud Run when K_SERVICE/K_REVISION is set): reads the rightmost
   *   trusted client IP added by Cloud Run ingress, ignoring arbitrary leftmost spoofed values.
   */
  trustProxyHops?: number;
  /** Optional clock override for deterministic unit tests. */
  nowFn?: () => number;
  /** Optional predicate to bypass rate limiting on specific routes (e.g. admin-guarded diagnostics). */
  skip?: (req: Request) => boolean;
}

interface RateLimitBucket {
  count: number;
  resetAtMs: number;
  lastSeenMs: number;
}

const DEFAULT_WINDOW_MS = 60_000;
const DEFAULT_MAX_REQUESTS = 180;
const DEFAULT_MAX_BUCKETS = 10_000;

function parseEnvBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

export function resolveDefaultTrustProxyHops(env: NodeJS.ProcessEnv = process.env): number {
  const explicit = env.TRUST_PROXY_HOPS;
  if (explicit !== undefined && explicit.trim() !== '') {
    // Explicit override allows operators to adjust if an external HTTPS LB/CDN
    // sits in front of Cloud Run (e.g. TRUST_PROXY_HOPS=2). Malformed overrides fail closed to 0.
    return parseEnvBoundedInt(explicit, 0, 0, 10);
  }
  // On direct Cloud Run (K_SERVICE / K_REVISION), Google Front End appends 1 rightmost IP
  // to X-Forwarded-For. If an external load balancer or reverse proxy is added in front,
  // verify live headers and configure TRUST_PROXY_HOPS explicitly.
  if (env.K_SERVICE || env.K_REVISION) {
    return 1;
  }
  return 0;
}

function normalizeIpToken(raw: string): string | null {
  let token = raw.trim();
  if (!token) return null;
  // Strip IPv6 brackets and optional :port suffix if present
  if (token.startsWith('[')) {
    const closeIdx = token.indexOf(']');
    if (closeIdx > 1) {
      token = token.slice(1, closeIdx);
    }
  } else if (token.includes('.') && token.includes(':')) {
    // IPv4 with port, e.g. 203.0.113.10:54321
    const lastColon = token.lastIndexOf(':');
    const hostPart = token.slice(0, lastColon);
    if (net.isIPv4(hostPart)) {
      token = hostPart;
    }
  }
  const zoneIdx = token.indexOf('%');
  if (zoneIdx > 0) {
    token = token.slice(0, zoneIdx);
  }
  if (token.toLowerCase().startsWith('::ffff:')) {
    const v4 = token.slice('::ffff:'.length);
    if (net.isIPv4(v4)) {
      token = v4;
    }
  }
  return net.isIP(token) ? token.toLowerCase() : null;
}

/**
 * Resolves the client IP safely without trusting arbitrary leftmost X-Forwarded-For entries.
 * Only when `trustProxyHops > 0` are rightmost proxy hops read from X-Forwarded-For.
 * If any of the rightmost `trustProxyHops` tokens is missing or malformed, fails closed to socketIp
 * instead of shifting left into untrusted client-supplied values.
 */
export function resolveClientIp(req: Request, trustProxyHops = 0): string {
  const hops = Number.isInteger(trustProxyHops) && trustProxyHops > 0 ? trustProxyHops : 0;
  const socketIp = normalizeIpToken(req.socket?.remoteAddress || '');

  if (hops > 0) {
    const rawHeader = req.headers['x-forwarded-for'];
    const headerStr = Array.isArray(rawHeader) ? rawHeader.join(',') : rawHeader || '';
    if (headerStr.trim()) {
      const rawParts = headerStr.split(',');
      if (rawParts.length >= hops) {
        let rightmostValid = true;
        const tailIps: string[] = [];
        for (let i = rawParts.length - hops; i < rawParts.length; i++) {
          const normalized = normalizeIpToken(rawParts[i] || '');
          if (!normalized) {
            rightmostValid = false;
            break;
          }
          tailIps.push(normalized);
        }
        if (rightmostValid && tailIps.length === hops) {
          return tailIps[0];
        }
      }
    }
  }

  return socketIp || 'unknown';
}

/**
 * In-memory fixed-window per-instance rate limiter for public /api/wiki/* endpoints.
 *
 * Multi-instance limitation: state is stored in process memory per Cloud Run instance
 * (no shared Redis/Memorystore cache), so limits apply independently per container instance.
 */
export function createWikiRateLimiter(options?: WikiRateLimitOptions): {
  middleware: RequestHandler;
  getBucketCount: () => number;
  clear: () => void;
} {
  const windowMs =
    options?.windowMs && options.windowMs > 0
      ? Math.trunc(options.windowMs)
      : parseEnvBoundedInt(process.env.WIKI_RATE_LIMIT_WINDOW_MS, DEFAULT_WINDOW_MS, 1000, 3_600_000);
  const maxRequests =
    options?.maxRequests && options.maxRequests > 0
      ? Math.trunc(options.maxRequests)
      : parseEnvBoundedInt(process.env.WIKI_RATE_LIMIT_MAX, DEFAULT_MAX_REQUESTS, 1, 100_000);
  const maxBuckets =
    options?.maxBuckets && options.maxBuckets > 0
      ? Math.trunc(options.maxBuckets)
      : DEFAULT_MAX_BUCKETS;
  const trustProxyHops =
    options?.trustProxyHops !== undefined
      ? Math.max(0, Math.trunc(options.trustProxyHops))
      : resolveDefaultTrustProxyHops();
  const nowFn = options?.nowFn ?? (() => Date.now());
  const skipFn = options?.skip;

  const buckets = new Map<string, RateLimitBucket>();

  function pruneIfNeeded(now: number) {
    if (buckets.size < maxBuckets) return;
    for (const [key, entry] of buckets.entries()) {
      if (entry.resetAtMs <= now) {
        buckets.delete(key);
      }
    }
    while (buckets.size >= maxBuckets) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      buckets.delete(oldestKey);
    }
  }

  const middleware: RequestHandler = (req, res, next) => {
    if (skipFn?.(req)) {
      next();
      return;
    }

    const now = nowFn();
    const clientIp = resolveClientIp(req, trustProxyHops);

    let bucket = buckets.get(clientIp);
    if (!bucket || bucket.resetAtMs <= now) {
      if (bucket) {
        buckets.delete(clientIp);
      } else {
        pruneIfNeeded(now);
      }
      bucket = {
        count: 0,
        resetAtMs: now + windowMs,
        lastSeenMs: now,
      };
    } else {
      // Refresh LRU insertion order
      buckets.delete(clientIp);
    }

    bucket.count += 1;
    bucket.lastSeenMs = now;
    buckets.set(clientIp, bucket);

    const remaining = Math.max(0, maxRequests - bucket.count);
    const retryAfterSec = Math.max(1, Math.ceil((bucket.resetAtMs - now) / 1000));

    res.setHeader('X-RateLimit-Limit', String(maxRequests));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(bucket.resetAtMs / 1000)));

    if (bucket.count > maxRequests) {
      res.setHeader('Retry-After', String(retryAfterSec));
      res.status(429).json({
        ok: false,
        error: 'Too many wiki API requests. Please slow down and try again shortly.',
        retryAfterSeconds: retryAfterSec,
      });
      return;
    }

    next();
  };

  return {
    middleware,
    getBucketCount: () => buckets.size,
    clear: () => buckets.clear(),
  };
}

const STAGED_REPORT_ONLY_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://apis.google.com https://www.gstatic.com https://*.firebaseapp.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https://static.wikia.nocookie.net https://*.nocookie.net https://battle-spirits.fandom.com https://lh3.googleusercontent.com https://*.googleusercontent.com",
  "connect-src 'self' https://*.googleapis.com https://*.firebaseio.com wss://*.firebaseio.com https://*.firebaseapp.com https://accounts.google.com https://apis.google.com https://static.wikia.nocookie.net https://battle-spirits.fandom.com",
  "frame-src 'self' https://accounts.google.com https://*.firebaseapp.com",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'self' https://aistudio.google.com https://*.google.com https://*.googleusercontent.com",
].join('; ');

/**
 * Centralized HTTP security header middleware.
 *
 * Compatibility guarantees:
 * - Cross-Origin-Opener-Policy: same-origin-allow-popups preserves Firebase / Google OAuth signInWithPopup.
 * - Omits X-Frame-Options: DENY/SAMEORIGIN so AI Studio preview iframe embedding remains intact.
 * - Emits a staged Content-Security-Policy-Report-Only header covering Firebase, Wiki CDN, PWA SW/manifest, and fonts.
 */
export function createSecurityHeadersMiddleware(): RequestHandler {
  return (_req: Request, res: Response, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    res.setHeader('Content-Security-Policy-Report-Only', STAGED_REPORT_ONLY_CSP);
    next();
  };
}
