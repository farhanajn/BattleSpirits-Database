/**
 * Pure TypeScript, browser-safe UTF-8 encoder + FIPS 180-4 SHA-1 implementation so
 * client-side Firestore sync and server-side catalog sync share identical deterministic
 * document ID sanitization without pulling Node built-in `crypto` into Vite bundles.
 */
function encodeUtf8Bytes(input: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(input);
  }
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    let code = input.charCodeAt(i);
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(++i);
      code = 0x10000 + (((code & 0x3ff) << 10) | (next & 0x3ff));
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    } else {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(bytes);
}

function rotl(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

export function sha1HexUtf8(input: string): string {
  const bytes = encodeUtf8Bytes(input);
  const bitLenHi = Math.floor((bytes.length * 8) / 0x100000000);
  const bitLenLo = (bytes.length * 8) >>> 0;

  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, bitLenHi, false);
  view.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;

  const w = new Uint32Array(80);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 80; i++) {
      w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;

    for (let i = 0; i < 80; i++) {
      let f = 0;
      let k = 0;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (rotl(a, 5) + f + e + k + w[i]) >>> 0;
      e = d;
      d = c;
      c = rotl(b, 30);
      b = a;
      a = temp;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  return [h0, h1, h2, h3, h4]
    .map((val) => val.toString(16).padStart(8, '0'))
    .join('');
}

/**
 * Produces a deterministic, case-normalized (lowercase) Firestore-safe document ID
 * matching `^[a-zA-Z0-9_-]{1,128}$`.
 * Preserves readable ASCII slugs and attaches a short SHA-1 hash whenever characters were
 * stripped or truncated.
 */
export function sanitizeCatalogDocumentId(
  rawId: string,
  fallbackSeed = 'card',
  maxLen = 128
): string {
  const trimmed = String(rawId || '').trim();
  const safeAscii = trimmed
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  const hashSuffix = sha1HexUtf8(trimmed || fallbackSeed).slice(0, 8);

  if (!safeAscii) {
    const fb = String(fallbackSeed || 'card')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, Math.max(8, maxLen - 10));
    return `${fb || 'card'}-${hashSuffix}`.slice(0, maxLen);
  }

  const normalizedOrig = trimmed.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  const normalizedSafe = safeAscii.replace(/[^a-z0-9_-]/g, '');
  const lostNonAsciiOrTooLong =
    safeAscii.length > maxLen ||
    (trimmed.length > 0 && normalizedSafe.length < normalizedOrig.length) ||
    /[^\x20-\x7E]/.test(trimmed);

  if (!lostNonAsciiOrTooLong && safeAscii.length <= maxLen && /^[a-zA-Z0-9_-]+$/.test(safeAscii)) {
    return safeAscii;
  }

  const head = safeAscii.slice(0, Math.max(1, maxLen - 9)).replace(/-+$/g, '');
  return `${head || 'card'}-${hashSuffix}`.slice(0, maxLen);
}

/**
 * Produces a deterministic, case-normalized (uppercase) Firestore-safe setCode document ID
 * matching BSDatabase's uppercase `catalogSets` key convention (e.g. `26RBS02`, `BS70`).
 */
export function sanitizeCatalogSetCodeId(
  rawSetCode: string,
  fallbackSeed = 'set',
  maxLen = 48
): string {
  const trimmed = String(rawSetCode || '').trim();
  const safeAscii = trimmed
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');

  const hashSuffix = sha1HexUtf8(trimmed || fallbackSeed).slice(0, 8).toUpperCase();

  if (!safeAscii) {
    const fb = String(fallbackSeed || 'SET')
      .toUpperCase()
      .replace(/[^A-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, Math.max(6, maxLen - 10));
    return `${fb || 'SET'}-${hashSuffix}`.slice(0, maxLen);
  }

  const normalizedOrig = trimmed.toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  const normalizedSafe = safeAscii.replace(/[^A-Z0-9_-]/g, '');
  const lostNonAsciiOrTooLong =
    safeAscii.length > maxLen ||
    (trimmed.length > 0 && normalizedSafe.length < normalizedOrig.length) ||
    /[^\x20-\x7E]/.test(trimmed);

  if (!lostNonAsciiOrTooLong && safeAscii.length <= maxLen && /^[A-Z0-9_-]+$/.test(safeAscii)) {
    return safeAscii;
  }

  const head = safeAscii.slice(0, Math.max(1, maxLen - 9)).replace(/-+$/g, '');
  return `${head || 'SET'}-${hashSuffix}`.slice(0, maxLen);
}
