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

const DEFAULT_MAX_URL_LENGTH = 2048;

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
]);

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((part) => Number(part));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8 ("this host")
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Shared)
  if (a === 127) return true; // 127.0.0.0/8 (Loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (Link-local & Cloud Metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (Benchmarking)
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function isPrivateOrReservedIpv6(ipRaw: string): boolean {
  const ip = ipRaw.toLowerCase().split('%')[0];
  if (!ip) return true;
  if (ip === '::' || ip === '::1') return true;
  // IPv4-mapped IPv6 (e.g., ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice('::ffff:'.length);
    if (net.isIPv4(tail)) {
      return isPrivateOrReservedIpv4(tail);
    }
    const hexParts = tail.split(':');
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0], 16);
      const lo = Number.parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateOrReservedIpv4(ipv4);
      }
    }
    return true;
  }
  const firstHextetStr = ip.split(':')[0] || '0';
  const firstHextet = Number.parseInt(firstHextetStr, 16);
  if (!Number.isFinite(firstHextet)) return true;
  // fc00::/7 (Unique Local)
  if ((firstHextet & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-Local)
  if ((firstHextet & 0xffc0) === 0xfe80) return true;
  // ff00::/8 (Multicast)
  if ((firstHextet & 0xff00) === 0xff00) return true;
  return false;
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
