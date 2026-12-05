import type { BattleSpiritsCard } from '../types/card.ts';
import {
  isPlaceholderSetCode,
  isRevivalCard,
  isTokenCard,
} from './cardRules.ts';
import {
  compactCardNumber,
  extractSetCodeFromCardNumber,
  normalizeCardName,
  normalizeCardNumber,
} from './decklistImport.ts';
import { normalizeSetIdentifier } from './setMetadataSync.ts';

export type CardIdentityInput = Partial<
  Pick<
    BattleSpiritsCard,
    | 'id'
    | 'cardNumber'
    | 'setCode'
    | 'name'
    | 'jpName'
    | 'wikiTitle'
    | 'isRevival'
    | 'isToken'
    | 'subtypeLabel'
  >
>;

export function isSyntheticCardNumber(cardNumber?: string): boolean {
  const norm = normalizeCardNumber(cardNumber || '');
  if (!norm) return true;
  if (norm === 'WIKI' || norm === 'UNKNOWN' || norm === 'NONE' || norm === 'N/A' || norm === 'UNSET') {
    return true;
  }
  return (
    norm.startsWith('SYNTH-') ||
    /-CAT-[A-Z0-9]+$/i.test(norm) ||
    /-ARCHIVE-/i.test(norm) ||
    /^(?:TOKENS|REVIVAL)-/i.test(norm) ||
    /-WIKI$/i.test(norm)
  );
}

export function extractCardTenseiSideHint(card: CardIdentityInput): 'A' | 'B' | null {
  const numUpper = (card.cardNumber || '')
    .normalize('NFKC')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
  const numMatch = numUpper.match(/(?:\(([AB])\)|\[([AB])\])$/);
  if (numMatch) {
    return ((numMatch[1] || numMatch[2]) as 'A' | 'B') || null;
  }

  const idLower = (card.id || '').normalize('NFKC').trim().toLowerCase();
  const idMatch = idLower.match(/(?:^|[-_])side[-_]?([ab])(?:$|[-_])/i);
  if (idMatch) {
    return idMatch[1].toUpperCase() as 'A' | 'B';
  }

  const subtypeLower = (card.subtypeLabel || '').normalize('NFKC').trim().toLowerCase();
  const subtypeMatch = subtypeLower.match(/\bside\s*([ab])\b/i);
  if (subtypeMatch) {
    return subtypeMatch[1].toUpperCase() as 'A' | 'B';
  }

  return null;
}

export function getCardVersionVariantKey(card: CardIdentityInput): string {
  const parts: string[] = [isRevivalCard(card) ? 'rv' : 'orig'];
  if (isTokenCard(card)) {
    parts.push('tok');
  }

  const numUpper = (card.cardNumber || '')
    .normalize('NFKC')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
  const idLower = (card.id || '').normalize('NFKC').trim().toLowerCase();
  const subtypeLower = (card.subtypeLabel || '').normalize('NFKC').trim().toLowerCase();

  if (!/(?:\([AB]\)|\[[AB]\])$/i.test(numUpper)) {
    if (/(?:^|[-_])side[-_]?b(?:$|[-_])/i.test(idLower) || /\bside\s*b\b/i.test(subtypeLower)) {
      parts.push('side-b');
    } else if (
      /(?:^|[-_])side[-_]?a(?:$|[-_])/i.test(idLower) ||
      /\bside\s*a\b/i.test(subtypeLower)
    ) {
      parts.push('side-a');
    }
  }

  return parts.join(':');
}

export function resolveCanonicalIdentitySetCode(card: CardIdentityInput): string {
  const explicitRaw = (card.setCode || '').normalize('NFKC');
  if (!isPlaceholderSetCode(explicitRaw)) {
    const explicit = normalizeSetIdentifier(explicitRaw);
    if (!isPlaceholderSetCode(explicit)) {
      return explicit;
    }
  }

  if (!isSyntheticCardNumber(card.cardNumber)) {
    const fromNum = extractSetCodeFromCardNumber(card.cardNumber || '');
    if (fromNum && !isPlaceholderSetCode(fromNum)) {
      const normFromNum = normalizeSetIdentifier(fromNum);
      if (!isPlaceholderSetCode(normFromNum)) {
        return normFromNum;
      }
    }
  }
  return '';
}

/**
 * Builds a composite identity key for a card entry using:
 * 1. Canonical set identifier (never name alone, and never sharing placeholder UNSET buckets)
 * 2. Normalized card number (preserving variants/Side-A/Side-B while handling zero-padding)
 * 3. Version / variant flags (Revival vs Original, Token, Side A/B)
 *
 * Cards with the same name from different sets, or different card numbers, or distinct
 * variants ALWAYS produce distinct composite keys. Only genuine duplicate records of the
 * same card entry share a composite key.
 */
export function buildCompositeCardIdentityKey(card: CardIdentityInput): string {
  const setPart = resolveCanonicalIdentitySetCode(card) || 'UNSET';
  const compactNum = compactCardNumber(card.cardNumber || '');
  const verPart = getCardVersionVariantKey(card);

  if (!isSyntheticCardNumber(card.cardNumber) && compactNum && setPart !== 'UNSET') {
    return `set:${setPart}|num:${compactNum}|ver:${verPart}`;
  }

  const cleanName = normalizeCardName(card.name || card.wikiTitle || card.jpName || '')
    .replace(/\s*[\[(]\s*(?:revival|rv)\s*[\])]\s*$/i, '')
    .trim();

  if (cleanName && setPart !== 'UNSET') {
    return `set:${setPart}|name:${cleanName}|ver:${verPart}`;
  }

  const safeId = (card.id || '').normalize('NFKC').trim().toLowerCase();
  if (safeId) {
    return `id:${safeId}`;
  }

  return `set:${setPart}|name:${cleanName || 'unknown'}|ver:${verPart}`;
}

/**
 * Returns true only when two card records genuinely refer to the same card entry.
 * Cards from different sets, missing/placeholder sets, distinct variants, or with different
 * real card numbers NEVER match.
 */
export function areSameCardIdentity(a: CardIdentityInput, b: CardIdentityInput): boolean {
  if (getCardVersionVariantKey(a) !== getCardVersionVariantKey(b)) {
    return false;
  }

  const sideA = extractCardTenseiSideHint(a);
  const sideB = extractCardTenseiSideHint(b);
  if (sideA !== sideB) {
    return false;
  }

  const synthA = isSyntheticCardNumber(a.cardNumber);
  const synthB = isSyntheticCardNumber(b.cardNumber);
  const compactA = compactCardNumber(a.cardNumber || '');
  const compactB = compactCardNumber(b.cardNumber || '');

  const setA = resolveCanonicalIdentitySetCode(a);
  const setB = resolveCanonicalIdentitySetCode(b);
  if (!setA || !setB) {
    return Boolean(
      setA === setB &&
        a.id &&
        b.id &&
        a.id === b.id &&
        (!synthA && !synthB ? compactA === compactB : true)
    );
  }
  if (setA !== setB) {
    return false;
  }

  if (!synthA && !synthB) {
    return compactA === compactB;
  }

  // If one has a real card number and the other is synthetic, check same set + same name/wikiTitle
  const nameA = normalizeCardName(a.name || a.wikiTitle || a.jpName || '')
    .replace(/\s*[\[(]\s*(?:revival|rv)\s*[\])]\s*$/i, '')
    .trim();
  const nameB = normalizeCardName(b.name || b.wikiTitle || b.jpName || '')
    .replace(/\s*[\[(]\s*(?:revival|rv)\s*[\])]\s*$/i, '')
    .trim();
  if (nameA && nameB && nameA === nameB) {
    return true;
  }

  return Boolean(a.id && b.id && a.id === b.id);
}
