import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export interface SafeUrlValidationOptions {
  allowHttp?: boolean;
  maxLength?: number;
}

export interface SafeUrlValidationResult {
  ok: boolean;
  url?: URL;
  reason?: string;
}

export interface ResolvedIpAddress {
  address: string;
  family: 4 | 6;
}

export type DnsLookupFn = (hostname: string) => Promise<ResolvedIpAddress[]>;

export interface SafeDnsValidationResult extends SafeUrlValidationResult {
  addresses?: ResolvedIpAddress[];
}

export class SsrfBlockedError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'SsrfBlockedError';
    this.statusCode = statusCode;
  }
}

export class PayloadTooLargeError extends Error {
  maxBytes: number;

  constructor(maxBytes: number) {
    super(`Response body exceeded maximum allowed limit of ${maxBytes} bytes`);
    this.name = 'PayloadTooLargeError';
    this.maxBytes = maxBytes;
  }
}

export type RequestTimeoutKind = 'wall_clock' | 'inactivity' | 'aborted';

export class RequestTimeoutError extends Error {
  kind: RequestTimeoutKind;
  code: 'ETIMEDOUT_WALL_CLOCK' | 'ETIMEDOUT_INACTIVITY' | 'ERR_REQUEST_ABORTED';
  timeoutMs?: number;

  constructor(kind: RequestTimeoutKind, timeoutMs?: number) {
    const code =
      kind === 'wall_clock'
        ? 'ETIMEDOUT_WALL_CLOCK'
        : kind === 'inactivity'
          ? 'ETIMEDOUT_INACTIVITY'
          : 'ERR_REQUEST_ABORTED';
    const message =
      kind === 'wall_clock'
        ? `External HTTP request exceeded overall wall-clock deadline timeout${
            typeof timeoutMs === 'number' ? ` (${timeoutMs}ms)` : ''
          }`
        : kind === 'inactivity'
          ? `External HTTP request socket inactivity timeout${
              typeof timeoutMs === 'number' ? ` (${timeoutMs}ms)` : ''
            }`
          : 'External HTTP request aborted';
    super(message);
    this.name = 'RequestTimeoutError';
    this.kind = kind;
    this.code = code;
    this.timeoutMs = timeoutMs;
  }
}

const DEFAULT_MAX_URL_LENGTH = 2048;
export const DEFAULT_MAX_REDIRECT_HOPS = 5;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
]);

export function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8 ("this host")
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Shared)
  if (a === 127) return true; // 127.0.0.0/8 (Loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (Link-local & Cloud Metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (Deprecated 6to4 anycast)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (Benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // Multicast (224/4), reserved (240/4), broadcast (255.255.255.255)
  return false;
}

function parseIpv6Hextets(ipRaw: string): number[] | null {
  const ip = ipRaw.trim().toLowerCase().split('%')[0];
  if (!ip || !net.isIPv6(ip)) return null;

  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegment = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes('.')) {
        if (i !== tokens.length - 1 || !net.isIPv4(tok)) return null;
        const octets = tok.split('.').map(Number);
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const all = parseSegment(doubleColonParts[0]);
    return all && all.length === 8 ? all : null;
  }

  const head = parseSegment(doubleColonParts[0]);
  const tail = parseSegment(doubleColonParts[1]);
  if (!head || !tail) return null;
  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;
  return [...head, ...Array<number>(missing).fill(0), ...tail];
}

function ipv4FromTwoHextets(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isPrivateOrReservedIpv6(ipRaw: string): boolean {
  const hextets = parseIpv6Hextets(ipRaw);
  if (!hextets) return true;

  const [h0, h1, h2, h3, h4, h5, h6, h7] = hextets;

  // ::/128 (unspecified) and ::1/128 (loopback)
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0 && h6 === 0) {
    return h7 === 0 || h7 === 1;
  }

  // ::/96 IPv4-compatible IPv6
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
    return isPrivateOrReservedIpv4(ipv4FromTwoHextets(h6, h7));
  }

  // ::ffff:0:0/96 IPv4-mapped IPv6
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0xffff) {
    return isPrivateOrReservedIpv4(ipv4FromTwoHextets(h6, h7));
  }

  // 64:ff9b::/96 (NAT64 well-known) and 64:ff9b:1::/48 (NAT64 local-use)
  if (h0 === 0x0064 && h1 === 0xff9b) {
    if (h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) {
      return isPrivateOrReservedIpv4(ipv4FromTwoHextets(h6, h7));
    }
    if (h2 === 0x0001) return true;
  }

  // 100::/64 (Discard-Only Address Block)
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && h3 === 0) {
    return true;
  }

  // 2001::/32 (Teredo tunneling)
  if (h0 === 0x2001 && h1 === 0x0000) {
    return true;
  }

  // 2001:db8::/32 (Documentation)
  if (h0 === 0x2001 && h1 === 0x0db8) {
    return true;
  }

  // 2002::/16 (6to4 embeds IPv4 in h1, h2)
  if (h0 === 0x2002) {
    return isPrivateOrReservedIpv4(ipv4FromTwoHextets(h1, h2));
  }

  // fc00::/7 (Unique Local Addresses)
  if ((h0 & 0xfe00) === 0xfc00) return true;

  // fe80::/10 (Link-Local)
  if ((h0 & 0xffc0) === 0xfe80) return true;

  // fec0::/10 (Deprecated Site-Local)
  if ((h0 & 0xffc0) === 0xfec0) return true;

  // ff00::/8 (Multicast)
  if ((h0 & 0xff00) === 0xff00) return true;

  return false;
}

export function isPrivateOrReservedIp(ipRaw: string): boolean {
  const normalized = ipRaw.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0];
  const version = net.isIP(normalized);
  if (version === 4) return isPrivateOrReservedIpv4(normalized);
  if (version === 6) return isPrivateOrReservedIpv6(normalized);
  return true;
}

export function isBlockedInternalHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!normalized) return true;
  if (
    BLOCKED_HOSTNAMES.has(normalized) ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal')
  ) {
    return true;
  }
  const ipVersion = net.isIP(normalized);
  if (ipVersion === 4) {
    return isPrivateOrReservedIpv4(normalized);
  }
  if (ipVersion === 6) {
    return isPrivateOrReservedIpv6(normalized);
  }
  return false;
}

export function validateSafeExternalHttpUrl(
  rawUrl: string,
  options?: SafeUrlValidationOptions
): SafeUrlValidationResult {
  const maxLength = options?.maxLength ?? DEFAULT_MAX_URL_LENGTH;
  const allowHttp = options?.allowHttp !== false;
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed || trimmed.length > maxLength) {
    return { ok: false, reason: 'URL is empty or exceeds maximum length' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'Malformed URL' };
  }

  const protocolAllowed =
    parsed.protocol === 'https:' || (allowHttp && parsed.protocol === 'http:');
  if (!protocolAllowed) {
    return { ok: false, reason: `Unsupported URL scheme "${parsed.protocol}"` };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'URLs with embedded credentials are not allowed' };
  }

  if (isBlockedInternalHost(parsed.hostname)) {
    return { ok: false, reason: `Blocked internal or reserved host "${parsed.hostname}"` };
  }

  return { ok: true, url: parsed };
}

export const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  const cleanHost = hostname.trim().replace(/^\[|\]$/g, '');
  const records = await dns.promises.lookup(cleanHost, { all: true, verbatim: true });
  return records.map((r) => ({
    address: r.address,
    family: r.family === 6 ? 6 : 4,
  }));
};

export async function resolveAndValidateHostname(
  hostname: string,
  dnsLookupFn: DnsLookupFn = defaultDnsLookup
): Promise<
  | { ok: true; addresses: ResolvedIpAddress[] }
  | { ok: false; reason: string }
> {
  const cleanHost = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (isBlockedInternalHost(cleanHost)) {
    return { ok: false, reason: `Blocked internal or reserved host "${hostname}"` };
  }

  const ipVersion = net.isIP(cleanHost);
  if (ipVersion === 4 || ipVersion === 6) {
    if (isPrivateOrReservedIp(cleanHost)) {
      return { ok: false, reason: `Blocked private or reserved IP "${cleanHost}"` };
    }
    return { ok: true, addresses: [{ address: cleanHost, family: ipVersion }] };
  }

  let resolved: ResolvedIpAddress[];
  try {
    resolved = await dnsLookupFn(cleanHost);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'DNS lookup failed';
    return { ok: false, reason: `DNS resolution failed for "${hostname}": ${msg}` };
  }

  if (!Array.isArray(resolved) || resolved.length === 0) {
    return { ok: false, reason: `DNS resolution returned no addresses for "${hostname}"` };
  }

  const validated: ResolvedIpAddress[] = [];
  for (const rec of resolved) {
    const addr = String(rec?.address || '').trim();
    const version = net.isIP(addr);
    if ((version !== 4 && version !== 6) || isPrivateOrReservedIp(addr)) {
      return {
        ok: false,
        reason: `Blocked private or reserved resolved IP "${addr || 'invalid'}" for "${hostname}"`,
      };
    }
    validated.push({ address: addr, family: version });
  }

  return { ok: true, addresses: validated };
}

export async function validateSafeExternalHttpUrlAsync(
  rawUrl: string,
  options?: SafeUrlValidationOptions & { dnsLookupFn?: DnsLookupFn }
): Promise<SafeDnsValidationResult> {
  const syncCheck = validateSafeExternalHttpUrl(rawUrl, options);
  if (!syncCheck.ok || !syncCheck.url) {
    return syncCheck;
  }

  const dnsCheck = await resolveAndValidateHostname(
    syncCheck.url.hostname,
    options?.dnsLookupFn
  );
  if (!dnsCheck.ok) {
    return { ok: false, reason: dnsCheck.reason };
  }

  return {
    ok: true,
    url: syncCheck.url,
    addresses: dnsCheck.addresses,
  };
}

export interface SafeExternalFetchOptions {
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
  /** Per-hop socket inactivity timeout in milliseconds (default: 10_000). */
  timeoutMs?: number;
  /** Overall wall-clock deadline across the request / redirect chain in milliseconds (default: timeoutMs). */
  wallClockTimeoutMs?: number;
  maxRedirects?: number;
  maxResponseBytes?: number;
  allowHttp?: boolean;
  signal?: AbortSignal;
  dnsLookupFn?: DnsLookupFn;
  /** Optional transport override for offline unit testing. */
  requestTransportFn?: typeof http.request;
}

export interface SafeExternalResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  finalUrl: string;
  redirectCount: number;
  redirectedFrom?: string;
  bodyBuffer: Buffer;
}

const SENSITIVE_CROSS_ORIGIN_HEADERS = new Set([
  'authorization',
  'cookie',
  'proxy-authorization',
  'x-api-key',
  'x-goog-api-key',
  'x-auth-token',
]);

function buildHopHeaders(
  baseHeaders: Record<string, string> | undefined,
  currentOrigin: string,
  initialOrigin: string,
  crossOriginAlreadyOccurred = false
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!baseHeaders) return out;
  const crossOrigin = crossOriginAlreadyOccurred || currentOrigin !== initialOrigin;
  for (const [k, v] of Object.entries(baseHeaders)) {
    const lower = k.toLowerCase();
    if (crossOrigin && SENSITIVE_CROSS_ORIGIN_HEADERS.has(lower)) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

/**
 * Builds a socket-level DNS `lookup` callback pinned to a pre-validated list of IP addresses.
 * Prevents a second DNS lookup (and thus TOCTOU DNS rebinding) during TCP socket connection.
 */
export function createPinnedLookup(
  expectedHostname: string,
  pinnedAddresses: ResolvedIpAddress[]
): net.LookupFunction {
  const cleanExpected = expectedHostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    requestedHost: string,
    lookupOpts: dns.LookupOneOptions | dns.LookupAllOptions,
    callback:
      | ((err: NodeJS.ErrnoException | null, address: string, family: number) => void)
      | ((err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void)
  ) => {
    const cleanReq = String(requestedHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (cleanReq !== cleanExpected) {
      const mismatchErr = new SsrfBlockedError(
        `Pinned DNS lookup hostname mismatch: expected "${cleanExpected}", got "${cleanReq}"`
      );
      if ((lookupOpts as dns.LookupAllOptions)?.all) {
        (callback as (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void)(
          mismatchErr as NodeJS.ErrnoException,
          []
        );
      } else {
        (callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
          mismatchErr as NodeJS.ErrnoException,
          '',
          4
        );
      }
      return;
    }

    const desiredFamily =
      lookupOpts?.family === 4 || lookupOpts?.family === 6 ? lookupOpts.family : undefined;
    const candidates = desiredFamily
      ? pinnedAddresses.filter((a) => a.family === desiredFamily)
      : pinnedAddresses;
    const usable = candidates.length > 0 ? candidates : pinnedAddresses;

    if ((lookupOpts as dns.LookupAllOptions)?.all) {
      (callback as (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void)(
        null,
        usable.map((a) => ({ address: a.address, family: a.family }))
      );
      return;
    }

    const chosen = usable[0];
    (callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
      null,
      chosen.address,
      chosen.family
    );
  };
}

export function performSinglePinnedHop(
  targetUrl: URL,
  pinnedAddresses: ResolvedIpAddress[],
  options: {
    method: 'GET' | 'HEAD';
    headers: Record<string, string>;
    timeoutMs: number;
    wallClockTimeoutMs?: number;
    maxResponseBytes: number;
    signal?: AbortSignal;
    requestTransportFn?: typeof http.request;
  }
): Promise<{
  status: number;
  headers: Headers;
  bodyBuffer: Buffer;
}> {
  if (options.signal?.aborted) {
    return Promise.reject(new RequestTimeoutError('aborted'));
  }

  const inactivityTimeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? Math.trunc(options.timeoutMs) : 10_000;
  const wallClockTimeoutMs =
    typeof options.wallClockTimeoutMs === 'number' &&
    Number.isFinite(options.wallClockTimeoutMs) &&
    options.wallClockTimeoutMs > 0
      ? Math.trunc(options.wallClockTimeoutMs)
      : inactivityTimeoutMs;

  return new Promise((resolve, reject) => {
    const isHttps = targetUrl.protocol === 'https:';
    const cleanHost = targetUrl.hostname.replace(/^\[|\]$/g, '');
    const port = targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80;
    const isIpLiteral = net.isIP(cleanHost) !== 0;

    const pinnedLookup = createPinnedLookup(cleanHost, pinnedAddresses);

    const transportRequest =
      options.requestTransportFn ?? (isHttps ? https.request : http.request);
    let settled = false;
    let activeRes: http.IncomingMessage | null = null;
    let reqRef: http.ClientRequest | null = null;
    let wallClockTimer: ReturnType<typeof setTimeout> | null = null;

    const onAbort = () => {
      abortAndDestroy(new RequestTimeoutError('aborted'));
    };

    const cleanup = () => {
      if (wallClockTimer !== null) {
        clearTimeout(wallClockTimer);
        wallClockTimer = null;
      }
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
      if (reqRef && typeof reqRef.setTimeout === 'function') {
        try {
          reqRef.setTimeout(0);
        } catch {
          // ignore cleanup errors on already-closed requests
        }
      }
    };

    const finishResolve = (value: { status: number; headers: Headers; bodyBuffer: Buffer }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const finishReject = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const destroyStreams = (err?: Error) => {
      if (activeRes && typeof activeRes.destroy === 'function') {
        try {
          activeRes.destroy(err);
        } catch {
          // ignore destroy errors
        }
      }
      if (reqRef && typeof reqRef.destroy === 'function') {
        try {
          reqRef.destroy(err);
        } catch {
          // ignore destroy errors
        }
      }
    };

    const abortAndDestroy = (err: Error) => {
      finishReject(err);
      destroyStreams(err);
    };

    if (options.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    wallClockTimer = setTimeout(() => {
      wallClockTimer = null;
      abortAndDestroy(new RequestTimeoutError('wall_clock', wallClockTimeoutMs));
    }, wallClockTimeoutMs);

    const reqOptions: https.RequestOptions = {
      protocol: targetUrl.protocol,
      hostname: cleanHost,
      port,
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method: options.method,
      headers: options.headers,
      agent: false, // Do not reuse pooled sockets across distinct IP validations
      lookup: pinnedLookup,
      ...(isHttps && !isIpLiteral ? { servername: cleanHost } : {}),
    };

    const req = transportRequest(reqOptions, (res) => {
      activeRes = res;
      if (settled) {
        if (typeof res.destroy === 'function') {
          res.destroy();
        } else if (typeof res.resume === 'function') {
          res.resume();
        }
        return;
      }

      const status = res.statusCode ?? 0;
      const responseHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (v === undefined) continue;
        if (Array.isArray(v)) {
          for (const item of v) responseHeaders.append(k, item);
        } else {
          responseHeaders.set(k, v);
        }
      }

      // Redirect responses and HEAD requests do not carry response payloads we buffer
      if (options.method === 'HEAD' || (status >= 300 && status < 400)) {
        res.on('error', () => {
          // ignore drain errors on redirect/HEAD
        });
        if (typeof res.resume === 'function') {
          res.resume();
        }
        if (typeof res.destroy === 'function') {
          res.destroy();
        }
        finishResolve({ status, headers: responseHeaders, bodyBuffer: Buffer.alloc(0) });
        return;
      }

      const maxBytes = options.maxResponseBytes;
      const declaredLenRaw = responseHeaders.get('content-length');
      if (maxBytes > 0 && declaredLenRaw) {
        const declaredLen = Number(declaredLenRaw);
        if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
          finishReject(new PayloadTooLargeError(maxBytes));
          destroyStreams();
          return;
        }
      }

      const chunks: Buffer[] = [];
      let totalBytes = 0;

      res.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (maxBytes > 0 && totalBytes > maxBytes) {
          finishReject(new PayloadTooLargeError(maxBytes));
          destroyStreams();
          return;
        }
        chunks.push(buf);
      });

      res.on('end', () => {
        if (settled) return;
        finishResolve({
          status,
          headers: responseHeaders,
          bodyBuffer: Buffer.concat(chunks, totalBytes),
        });
      });

      res.on('error', (err) => {
        finishReject(err instanceof Error ? err : new Error(String(err)));
      });
    });

    reqRef = req;

    req.setTimeout(inactivityTimeoutMs, () => {
      abortAndDestroy(new RequestTimeoutError('inactivity', inactivityTimeoutMs));
    });

    req.on('error', (err) => {
      finishReject(err instanceof Error ? err : new Error(String(err)));
    });

    req.end();
  });
}

/**
 * Performs an HTTP(S) request using manual redirects and socket-level DNS pinning per hop.
 * Every hop validates URL syntax, scheme, private/reserved IP ranges (A and AAAA records),
 * pins the validated IP address directly into Node's socket lookup callback, and enforces
 * both socket inactivity timeout and an overall wall-clock deadline across redirect hops.
 */
export async function safeExternalFetchWithRedirects(
  targetUrl: string,
  options?: SafeExternalFetchOptions
): Promise<SafeExternalResponse> {
  if (options?.signal?.aborted) {
    throw new RequestTimeoutError('aborted');
  }

  const method: 'GET' | 'HEAD' = options?.method === 'HEAD' ? 'HEAD' : 'GET';
  const maxRedirects = options?.maxRedirects ?? DEFAULT_MAX_REDIRECT_HOPS;
  const timeoutMs =
    typeof options?.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.trunc(options.timeoutMs)
      : 10_000;
  const wallClockTimeoutMs =
    typeof options?.wallClockTimeoutMs === 'number' &&
    Number.isFinite(options.wallClockTimeoutMs) &&
    options.wallClockTimeoutMs > 0
      ? Math.trunc(options.wallClockTimeoutMs)
      : timeoutMs;
  const maxResponseBytes = options?.maxResponseBytes ?? 15 * 1024 * 1024;
  const allowHttp = options?.allowHttp !== false;
  const dnsLookupFn = options?.dnsLookupFn ?? defaultDnsLookup;
  const deadlineAtMs = Date.now() + wallClockTimeoutMs;

  const initialValidation = await validateSafeExternalHttpUrlAsync(targetUrl, {
    allowHttp,
    dnsLookupFn,
  });
  if (!initialValidation.ok || !initialValidation.url || !initialValidation.addresses) {
    throw new SsrfBlockedError(initialValidation.reason || 'Disallowed target URL', 400);
  }

  let currentUrl = initialValidation.url;
  let currentAddresses = initialValidation.addresses;
  const initialOrigin = currentUrl.origin;
  let crossOriginRedirected = false;
  let redirectCount = 0;

  while (true) {
    if (options?.signal?.aborted) {
      throw new RequestTimeoutError('aborted');
    }
    const remainingWallClockMs = deadlineAtMs - Date.now();
    if (remainingWallClockMs <= 0) {
      throw new RequestTimeoutError('wall_clock', wallClockTimeoutMs);
    }

    if (currentUrl.origin !== initialOrigin) {
      crossOriginRedirected = true;
    }
    const hopHeaders = buildHopHeaders(
      options?.headers,
      currentUrl.origin,
      initialOrigin,
      crossOriginRedirected
    );
    const res = await performSinglePinnedHop(currentUrl, currentAddresses, {
      method,
      headers: hopHeaders,
      timeoutMs: Math.min(timeoutMs, remainingWallClockMs),
      wallClockTimeoutMs: remainingWallClockMs,
      maxResponseBytes,
      signal: options?.signal,
      requestTransportFn: options?.requestTransportFn,
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) {
        return {
          status: res.status,
          ok: false,
          headers: res.headers,
          finalUrl: currentUrl.toString(),
          redirectCount,
          redirectedFrom: redirectCount > 0 ? targetUrl : undefined,
          bodyBuffer: Buffer.alloc(0),
        };
      }
      if (redirectCount >= maxRedirects) {
        throw new SsrfBlockedError(`Exceeded maximum redirect hops (${maxRedirects})`, 400);
      }

      let nextUrlRaw = '';
      try {
        nextUrlRaw = new URL(location, currentUrl).toString();
      } catch {
        throw new SsrfBlockedError('Redirect contained malformed Location URL', 400);
      }

      const nextValidation = await validateSafeExternalHttpUrlAsync(nextUrlRaw, {
        allowHttp,
        dnsLookupFn,
      });
      if (!nextValidation.ok || !nextValidation.url || !nextValidation.addresses) {
        throw new SsrfBlockedError(
          nextValidation.reason || 'Blocked unsafe redirect destination',
          400
        );
      }

      currentUrl = nextValidation.url;
      currentAddresses = nextValidation.addresses;
      redirectCount += 1;
      continue;
    }

    return {
      status: res.status,
      ok: res.status >= 200 && res.status < 300,
      headers: res.headers,
      finalUrl: currentUrl.toString(),
      redirectCount,
      redirectedFrom: redirectCount > 0 ? targetUrl : undefined,
      bodyBuffer: res.bodyBuffer,
    };
  }
}

/**
 * Manual-redirect wrapper around a custom/mock `fetch`-compatible function (used in tests).
 * Enforces manual redirects, hop limits, per-hop URL validation, optional DNS validation,
 * overall deadline cancellation, and streaming response-size caps without trusting implicit `fetch` redirects.
 */
export async function fetchWithSafeRedirectsUsingCustomFetch(
  targetUrl: string,
  init: RequestInit,
  fetchFn: (url: string, init: RequestInit) => Promise<Response>,
  options?: {
    maxRedirects?: number;
    maxResponseBytes?: number;
    timeoutMs?: number;
    wallClockTimeoutMs?: number;
    dnsLookupFn?: DnsLookupFn;
    allowHttp?: boolean;
  }
): Promise<{
  response: Response;
  finalUrl: string;
  redirectCount: number;
  redirectedFrom?: string;
  bodyBuffer?: Buffer;
}> {
  const maxRedirects = options?.maxRedirects ?? DEFAULT_MAX_REDIRECT_HOPS;
  const maxResponseBytes = options?.maxResponseBytes ?? 0;
  const allowHttp = options?.allowHttp !== false;
  const totalDeadlineMs =
    typeof options?.wallClockTimeoutMs === 'number' &&
    Number.isFinite(options.wallClockTimeoutMs) &&
    options.wallClockTimeoutMs > 0
      ? Math.trunc(options.wallClockTimeoutMs)
      : typeof options?.timeoutMs === 'number' &&
          Number.isFinite(options.timeoutMs) &&
          options.timeoutMs > 0
        ? Math.trunc(options.timeoutMs)
        : 0;
  const deadlineAtMs = totalDeadlineMs > 0 ? Date.now() + totalDeadlineMs : null;

  const validateHop = async (raw: string): Promise<SafeUrlValidationResult> => {
    if (options?.dnsLookupFn) {
      return validateSafeExternalHttpUrlAsync(raw, {
        allowHttp,
        dnsLookupFn: options.dnsLookupFn,
      });
    }
    return validateSafeExternalHttpUrl(raw, { allowHttp });
  };

  const initialCheck = await validateHop(targetUrl);
  if (!initialCheck.ok || !initialCheck.url) {
    throw new SsrfBlockedError(initialCheck.reason || 'Disallowed target URL', 400);
  }

  let currentUrl = initialCheck.url;
  const initialOrigin = currentUrl.origin;
  let crossOriginRedirected = false;
  let redirectCount = 0;

  while (true) {
    if (init.signal?.aborted) {
      throw new RequestTimeoutError('aborted');
    }

    const baseHeaders: Record<string, string> = {};
    if (init.headers) {
      const h = new Headers(init.headers);
      h.forEach((v, k) => {
        baseHeaders[k] = v;
      });
    }
    if (currentUrl.origin !== initialOrigin) {
      crossOriginRedirected = true;
    }
    const hopHeaders = buildHopHeaders(
      baseHeaders,
      currentUrl.origin,
      initialOrigin,
      crossOriginRedirected
    );

    const hopController = new AbortController();
    const externalSignal = init.signal;
    const onExternalAbort = () => hopController.abort(new RequestTimeoutError('aborted'));
    if (externalSignal) {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    let hopTimer: ReturnType<typeof setTimeout> | null = null;
    if (deadlineAtMs !== null) {
      const remaining = deadlineAtMs - Date.now();
      if (remaining <= 0) {
        if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
        throw new RequestTimeoutError('wall_clock', totalDeadlineMs);
      }
      hopTimer = setTimeout(
        () => hopController.abort(new RequestTimeoutError('wall_clock', totalDeadlineMs)),
        remaining
      );
    }

    let res: Response;
    try {
      res = await fetchFn(currentUrl.toString(), {
        ...init,
        headers: hopHeaders,
        redirect: 'manual',
        signal: hopController.signal,
      });
    } finally {
      if (hopTimer !== null) {
        clearTimeout(hopTimer);
        hopTimer = null;
      }
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }

    if (res.url) {
      const reportedCheck = await validateHop(res.url);
      if (!reportedCheck.ok) {
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        throw new SsrfBlockedError(
          reportedCheck.reason || 'Blocked unsafe response destination',
          400
        );
      }
    }

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }
      if (!location) {
        return {
          response: res,
          finalUrl: currentUrl.toString(),
          redirectCount,
          redirectedFrom: redirectCount > 0 ? targetUrl : undefined,
        };
      }
      if (redirectCount >= maxRedirects) {
        throw new SsrfBlockedError(`Exceeded maximum redirect hops (${maxRedirects})`, 400);
      }

      let nextUrlRaw = '';
      try {
        nextUrlRaw = new URL(location, currentUrl).toString();
      } catch {
        throw new SsrfBlockedError('Redirect contained malformed Location URL', 400);
      }

      const nextCheck = await validateHop(nextUrlRaw);
      if (!nextCheck.ok || !nextCheck.url) {
        throw new SsrfBlockedError(nextCheck.reason || 'Blocked unsafe redirect destination', 400);
      }
      currentUrl = nextCheck.url;
      redirectCount += 1;
      continue;
    }

    if (maxResponseBytes > 0 && res.ok) {
      const contentLengthHeader = res.headers.get('content-length');
      if (contentLengthHeader) {
        const declaredBytes = Number(contentLengthHeader);
        if (Number.isFinite(declaredBytes) && declaredBytes > maxResponseBytes) {
          try {
            await res.body?.cancel();
          } catch {
            // ignore
          }
          throw new PayloadTooLargeError(maxResponseBytes);
        }
      }

      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const chunks: Buffer[] = [];
        let total = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              total += value.byteLength;
              if (total > maxResponseBytes) {
                await reader.cancel().catch(() => {});
                throw new PayloadTooLargeError(maxResponseBytes);
              }
              chunks.push(Buffer.from(value));
            }
          }
        } finally {
          reader.releaseLock();
        }
        return {
          response: res,
          finalUrl: currentUrl.toString(),
          redirectCount,
          redirectedFrom: redirectCount > 0 ? targetUrl : undefined,
          bodyBuffer: Buffer.concat(chunks, total),
        };
      }
    }

    return {
      response: res,
      finalUrl: currentUrl.toString(),
      redirectCount,
      redirectedFrom: redirectCount > 0 ? targetUrl : undefined,
    };
  }
}
