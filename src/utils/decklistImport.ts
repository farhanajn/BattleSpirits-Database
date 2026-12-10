import type { BattleSpiritsCard, DeckEntry, GameFormat } from '../types/card.ts';
import {
  areSameCardIdentity,
  extractCardTenseiSideHint,
  isSyntheticCardNumber,
} from './cardIdentity.ts';
import {
  getMaxCardCopies,
  isPlaceholderSetCode,
  isRevivalCard,
  isTokenCard,
} from './cardRules.ts';
import {
  isVerifiedPersistableSharedResult,
  resolveDeckEntries,
  resolveDeckEntryCard,
  verifyCardMatchesExpectedIdentity,
  type DeckCardResolutionCatalog,
  type DeckEntryResolution,
  type ExpectedCardIdentity,
  type PersistableSharedDeckResult,
} from './deckCardResolution.ts';

export type ImportMatchConfidence =
  | 'exact-number'
  | 'exact-name'
  | 'fuzzy-name'
  | 'unmatched';

export interface ParsedImportLine {
  lineNumber: number;
  rawText: string;
  quantity: number;
  parsedCardNumber?: string;
  parsedName?: string;
  isRevivalHint: boolean;
  matchedCard?: BattleSpiritsCard;
  confidence: ImportMatchConfidence;
  reason?: string;
  blockedByAmbiguousNumber?: boolean;
  ambiguousCandidates?: BattleSpiritsCard[];
}

export interface DecklistImportResult {
  detectedDeckName?: string;
  detectedFormat?: GameFormat;
  lines: ParsedImportLine[];
  matchedLines: ParsedImportLine[];
  unmatchedLines: ParsedImportLine[];
  aggregatedEntries: { card: BattleSpiritsCard; quantity: number }[];
  totalMatchedCards: number;
  totalParsedLines: number;
}

export interface DeckHeaderTextMetadata {
  name?: string;
  format?: GameFormat;
}

export type ResolvedTextMetadataVersion = 'Original' | 'Revival';

export interface ResolvedTextMetadata {
  quantity: number;
  cardId: string;
  cardNumber: string;
  setCode: string;
  version?: ResolvedTextMetadataVersion;
  isRevival?: boolean;
  tenseiSide?: 'A' | 'B';
  isToken?: boolean;
  name: string;
}

export interface PreservedTextMetadata {
  status: 'ambiguous' | 'unresolved';
  quantity: number;
  cardId: string;
}

export function encodeTextMetaValue(value: string): string {
  return encodeURIComponent(String(value ?? '')).replace(
    /[()]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export function decodeTextMetaValue(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseMetaKeyValues(tail: string): Record<string, string> {
  const fields: Record<string, string> = {};
  const parts = tail.trim().split(/\s+/);
  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const rawVal = part.slice(eqIdx + 1);
    if (!key) continue;
    fields[key] = decodeTextMetaValue(rawVal);
  }
  return fields;
}

export function parseDeckMetadataLine(rawLine: string): DeckHeaderTextMetadata | null {
  const trimmed = (rawLine || '').trim();
  const match = trimmed.match(/^\/\/\s*\[DECK\]\s+(.+)$/i);
  if (!match) return null;
  const fields = parseMetaKeyValues(match[1]);
  const format: GameFormat | undefined =
    fields.format === 'Standard' ? 'Standard' : fields.format === 'Eternal' ? 'Eternal' : undefined;
  return {
    ...(typeof fields.name === 'string' && fields.name.length > 0 ? { name: fields.name } : {}),
    ...(format ? { format } : {}),
  };
}

export function parseResolvedTextMetadataLine(rawLine: string): ResolvedTextMetadata | null {
  const trimmed = (rawLine || '').trim();
  const match = trimmed.match(/^\/\/\s*\[RESOLVED\]\s*(\d+)\s*x\s+(.+)$/i);
  if (!match) return null;
  const quantity = Math.max(0, Math.round(Number(match[1]) || 0));
  if (quantity <= 0) return null;

  const fields = parseMetaKeyValues(match[2]);
  const cardId = fields.cardId ?? '';
  if (!cardId.trim()) return null;

  const rawSide = (fields.tenseiSide || '').trim().toUpperCase();
  const tenseiSide: 'A' | 'B' | undefined =
    rawSide === 'A' || rawSide === 'B' ? rawSide : undefined;
  const rawVersion = (fields.version || '').trim();
  const version: ResolvedTextMetadataVersion | undefined =
    rawVersion === 'Original'
      ? 'Original'
      : rawVersion === 'Revival'
      ? 'Revival'
      : undefined;
  const isToken = (fields.isToken || '').trim().toLowerCase() === 'true';

  return {
    quantity,
    cardId,
    cardNumber: fields.cardNumber ?? '',
    setCode: fields.setCode ?? '',
    ...(version ? { version, isRevival: version === 'Revival' } : {}),
    ...(tenseiSide ? { tenseiSide } : {}),
    ...(isToken ? { isToken: true } : {}),
    name: fields.name ?? '',
  };
}

export function parsePreservedTextMetadataLine(rawLine: string): PreservedTextMetadata | null {
  const trimmed = (rawLine || '').trim();
  const match = trimmed.match(
    /^\/\/\s*\[(AMBIGUOUS|UNRESOLVED)\]\s*(\d+)\s*x\s+cardId=(.+?)(?:\s+\((?:candidates|aliasTarget):[^)]*\))?$/i
  );
  if (!match) return null;
  const quantity = Math.max(0, Math.round(Number(match[2]) || 0));
  const decodedId = decodeTextMetaValue(match[3]);
  if (!decodedId.trim() || quantity <= 0) return null;
  return {
    status: match[1].toUpperCase() === 'AMBIGUOUS' ? 'ambiguous' : 'unresolved',
    quantity,
    cardId: decodedId,
  };
}

export function verifyResolvedTextMetadataCard(
  card: BattleSpiritsCard | undefined,
  meta: ResolvedTextMetadata
): boolean {
  if (!card || !card.id) return false;

  const expectedSide = meta.tenseiSide ?? null;
  if (extractCardTenseiSideHint(card) !== expectedSide) {
    return false;
  }

  const expectedToken = Boolean(meta.isToken);
  if (isTokenCard(card) !== expectedToken) {
    return false;
  }

  if (meta.version !== 'Original' && meta.version !== 'Revival') {
    return false;
  }
  const expectedIsRevival = meta.version === 'Revival';
  if (isRevivalCard(card) !== expectedIsRevival) {
    return false;
  }

  if (card.cardNumber?.trim() && !isSyntheticCardNumber(card.cardNumber) && !meta.cardNumber) {
    return false;
  }

  if (card.name?.trim() && !meta.name) {
    return false;
  }

  if (meta.cardNumber) {
    const expectedSynth = isSyntheticCardNumber(meta.cardNumber);
    const actualSynth = isSyntheticCardNumber(card.cardNumber);
    if (expectedSynth !== actualSynth) {
      return false;
    }
    if (!expectedSynth && compactCardNumber(card.cardNumber || '') !== compactCardNumber(meta.cardNumber)) {
      return false;
    }
  }

  const hasExplicitExpectedSet = Boolean(meta.setCode && !isPlaceholderSetCode(meta.setCode));
  if (!isPlaceholderSetCode(card.setCode) && !hasExplicitExpectedSet) {
    return false;
  }

  const expectedIdentity: ExpectedCardIdentity = {
    id: card.id,
    cardNumber: meta.cardNumber,
    name: meta.name,
    ...(hasExplicitExpectedSet ? { setCode: meta.setCode } : {}),
    isRevival: expectedIsRevival,
    isToken: expectedToken,
    ...(meta.tenseiSide ? { tenseiSide: meta.tenseiSide } : {}),
  };

  if (!verifyCardMatchesExpectedIdentity(card, expectedIdentity)) {
    return false;
  }

  // If metadata explicitly carried a non-placeholder setCode, card must match it via areSameCardIdentity
  if (hasExplicitExpectedSet && !areSameCardIdentity(card, expectedIdentity)) {
    return false;
  }

  return true;
}

const CARD_CODE_CORE_REGEX =
  '(?:26R(?:BS|SD|EB|DB|CB)\\d+(?:-[A-Z0-9]+)+(?:\\([A-Z0-9]+\\)|\\[[AB]\\])?|[A-Z]{1,5}\\d{0,4}(?:-[A-Z0-9]+)+(?:\\([A-Z0-9]+\\)|\\[[AB]\\])?|PX\\d{2}|EX\\d{3}|XX\\d{2}|TK\\d{1,3}|[A-Z]{1,3}\\d{2}-\\d{2,3})';
const CARD_CODE_STANDALONE_REGEX = new RegExp(
  `(?<![A-Z0-9])(${CARD_CODE_CORE_REGEX})(?![A-Z0-9])`,
  'i'
);
const CARD_CODE_BRACKETED_REGEX = new RegExp(
  `[\\[(]\\s*(${CARD_CODE_CORE_REGEX})\\s*[\\])]`,
  'i'
);

const SECTION_HEADER_REGEX =
  /^(?:spirits?|ultimates?|braves?|nexuses|nexus|magics?|tokens?|main\s*deck|side\s*deck|sideboard|deck\s*list|total)\b(?:\s*[:(\[]\s*\d*\s*[)\]]?)?:?$/i;

export function normalizeCardNumber(num: string): string {
  return (num || '')
    .normalize('NFKC')
    .trim()
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .toUpperCase()
    .replace(/\s*-\s*/g, '-')
    .replace(/\s+/g, '');
}

export function compactCardNumber(num: string): string {
  // Normalizes BS01-001 -> BS01-1 and BS52-007[A] -> BS52-7(A) while keeping Side A vs Side B distinct
  const upper = normalizeCardNumber(num).replace(/\[([AB])\]$/i, '($1)');
  return upper.replace(/-0+(\d)/g, '-$1');
}

export function normalizeCardName(name: string): string {
  return (name || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u2018\u2019`´]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}

export function stripPunctuation(name: string): string {
  return normalizeCardName(name)
    .replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9faf\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractSetCodeFromCardNumber(cardNumber: string): string | null {
  const clean = normalizeCardNumber(cardNumber);
  if (!clean) return null;

  // Unhyphenated promo formats (e.g. PX01..PX18, EX001)
  if (/^PX\d{2}$/i.test(clean)) return 'PX';
  if (/^EX\d{2,3}$/i.test(clean)) return 'EXPROMO';

  const dashIdx = clean.indexOf('-');
  if (dashIdx <= 0) return null;
  const prefix = clean.slice(0, dashIdx);
  if (prefix === 'RP26') return 'RP26-STD';
  if (prefix === 'RPX26') return 'PX26-STD';
  if (prefix === 'PX') return 'PX19';
  if (prefix === 'X') return 'PROMO-X';
  if (prefix === 'GX') return 'PROMO-ANM';
  if (prefix === 'KF') return 'KFC';
  return prefix;
}

function tokenJaccardScore(a: string, b: string): number {
  const tokensA = new Set(stripPunctuation(a).split(' ').filter(Boolean));
  const tokensB = new Set(stripPunctuation(b).split(' ').filter(Boolean));
  if (tokensA.size === 0 || tokensB.size === 0) return 0;
  let intersection = 0;
  for (const t of tokensA) {
    if (tokensB.has(t)) intersection++;
  }
  const union = tokensA.size + tokensB.size - intersection;
  return union > 0 ? intersection / union : 0;
}

function dedupeImportCandidatesById(candidates: BattleSpiritsCard[]): BattleSpiritsCard[] {
  const seen = new Set<string>();
  const out: BattleSpiritsCard[] = [];
  for (const c of candidates) {
    if (!c || !c.id || seen.has(c.id)) continue;
    seen.add(c.id);
    out.push(c);
  }
  return out;
}

function cardMatchesParsedImportName(card: BattleSpiritsCard, parsedName: string): boolean {
  const norm = normalizeCardName(parsedName);
  const stripped = stripPunctuation(parsedName);
  if (!norm && !stripped) return false;

  if (normalizeCardName(card.name) === norm) return true;
  if (stripped && stripPunctuation(card.name) === stripped) return true;
  if (card.jpName && normalizeCardName(card.jpName) === norm) return true;
  if (
    Array.isArray(card.aliases) &&
    card.aliases.some(
      (alias) =>
        normalizeCardName(alias) === norm ||
        (Boolean(stripped) && stripPunctuation(alias) === stripped)
    )
  ) {
    return true;
  }
  return false;
}

function resolveNumberCandidates(
  candidates: BattleSpiritsCard[],
  parsedName: string | undefined,
  parsedCardNumber: string,
  isRevivalHint: boolean
): {
  card?: BattleSpiritsCard;
  ambiguousReason?: string;
  ambiguousCandidates?: BattleSpiritsCard[];
} {
  const deduped = dedupeImportCandidatesById(candidates);
  if (deduped.length === 0) return {};
  if (deduped.length === 1) return { card: deduped[0] };

  let pool = deduped;
  if (parsedName && parsedName.trim()) {
    const nameFiltered = pool.filter((c) => cardMatchesParsedImportName(c, parsedName));
    if (nameFiltered.length === 0) {
      return {
        ambiguousReason: `Multiple cards share "${parsedCardNumber}" and none matched "${parsedName}"`,
        ambiguousCandidates: deduped,
      };
    }
    pool = nameFiltered;
  }

  if (pool.length > 1 && isRevivalHint) {
    const revivalFiltered = pool.filter((c) => isRevivalCard(c));
    if (revivalFiltered.length === 0) {
      return {
        ambiguousReason: `Multiple cards share "${parsedCardNumber}" and none matched Revival`,
        ambiguousCandidates: pool,
      };
    }
    pool = revivalFiltered;
  }

  if (pool.length === 1) {
    return { card: pool[0] };
  }

  return {
    ambiguousReason: `Multiple cards match "${parsedCardNumber}" — cannot disambiguate duplicate card-number candidates`,
    ambiguousCandidates: pool,
  };
}

function chooseBestCandidate(
  candidates: BattleSpiritsCard[],
  parsedName: string | undefined,
  parsedCardNumber: string | undefined,
  isRevivalHint: boolean,
  preferredFormat?: GameFormat
): BattleSpiritsCard {
  if (candidates.length === 1) return candidates[0];

  const normParsedName = parsedName ? stripPunctuation(parsedName) : '';
  const normParsedNum = parsedCardNumber ? normalizeCardNumber(parsedCardNumber) : '';

  const scored = candidates.map((c) => {
    let score = 0;
    if (c.setCode.toUpperCase() !== 'BSS01') score += 50;
    if (normParsedNum && normalizeCardNumber(c.cardNumber) === normParsedNum) {
      score += 40;
    }
    if (normParsedName) {
      const cName = stripPunctuation(c.name);
      if (cName === normParsedName) score += 35;
      else if (cName.includes(normParsedName) || normParsedName.includes(cName)) score += 18;
      else score += Math.round(tokenJaccardScore(normParsedName, cName) * 15);
    }
    if (isRevivalHint) {
      if (isRevivalCard(c)) score += 25;
      else score -= 10;
    } else if (parsedCardNumber && !/-RV/i.test(parsedCardNumber)) {
      if (!isRevivalCard(c)) score += 8;
    }
    if (preferredFormat === 'Standard' && c.formats.includes('Standard')) {
      score += 6;
    }
    if (c.isWikiLoaded) score += 2;
    return { card: c, score };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored[0].card;
}

export function parseDecklistText(
  rawText: string,
  allCards: BattleSpiritsCard[],
  preferredFormat?: GameFormat
): DecklistImportResult {
  const databaseCards = allCards.filter((c) => c.setCode.toUpperCase() !== 'BSS01');

  // Build fast lookup indexes
  const byExactNumber = new Map<string, BattleSpiritsCard[]>();
  const byCompactNumber = new Map<string, BattleSpiritsCard[]>();
  const byNormName = new Map<string, BattleSpiritsCard[]>();
  const byStrippedName = new Map<string, BattleSpiritsCard[]>();

  for (const card of databaseCards) {
    const exactNum = normalizeCardNumber(card.cardNumber);
    if (exactNum) {
      const list = byExactNumber.get(exactNum) || [];
      list.push(card);
      byExactNumber.set(exactNum, list);

      const compactNum = compactCardNumber(card.cardNumber);
      const compactList = byCompactNumber.get(compactNum) || [];
      compactList.push(card);
      byCompactNumber.set(compactNum, compactList);
    }

    const norm = normalizeCardName(card.name);
    if (norm) {
      const list = byNormName.get(norm) || [];
      list.push(card);
      byNormName.set(norm, list);
    }

    const stripped = stripPunctuation(card.name);
    if (stripped) {
      const list = byStrippedName.get(stripped) || [];
      list.push(card);
      byStrippedName.set(stripped, list);
    }

    if (card.jpName) {
      const jpNorm = normalizeCardName(card.jpName);
      if (jpNorm) {
        const list = byNormName.get(jpNorm) || [];
        list.push(card);
        byNormName.set(jpNorm, list);
      }
    }
  }

  let detectedDeckName: string | undefined;
  let detectedFormat: GameFormat | undefined;

  const normalizedRawText = String(rawText ?? '').replace(/^\uFEFF/, '');
  const rawLines = normalizedRawText.split(/\r\n|\r|\n|\u2028|\u2029/);

  // Scan for canonical recovery metadata emitted by buildDeckTextString
  let hasResolvedMetadata = false;
  for (const rawLine of rawLines) {
    const deckMeta = parseDeckMetadataLine(rawLine);
    if (deckMeta) {
      if (deckMeta.name) detectedDeckName = deckMeta.name;
      if (deckMeta.format) detectedFormat = deckMeta.format;
    }
    if (!hasResolvedMetadata && parseResolvedTextMetadataLine(rawLine)) {
      hasResolvedMetadata = true;
    }
  }

  const parsedLines: ParsedImportLine[] = [];

  if (hasResolvedMetadata) {
    const cardsById = new Map<string, BattleSpiritsCard>();
    const idCounts = new Map<string, number>();
    for (const card of allCards) {
      if (!card || !card.id) continue;
      idCounts.set(card.id, (idCounts.get(card.id) || 0) + 1);
      if (!cardsById.has(card.id)) {
        cardsById.set(card.id, card);
      }
    }

    for (let idx = 0; idx < rawLines.length; idx++) {
      const lineNumber = idx + 1;
      const trimmed = rawLines[idx].trim();
      if (!trimmed) continue;

      if (/^(?:\/\/|#|===|---)/.test(trimmed)) {
        const deckMeta = parseDeckMetadataLine(trimmed);
        if (deckMeta) {
          if (deckMeta.name) detectedDeckName = deckMeta.name;
          if (deckMeta.format) detectedFormat = deckMeta.format;
          continue;
        }

        const resolvedMeta = parseResolvedTextMetadataLine(trimmed);
        if (resolvedMeta) {
          const cleanId = resolvedMeta.cardId.trim();
          const idOccurrences = idCounts.get(cleanId) || 0;
          const candidate = idOccurrences === 1 ? cardsById.get(cleanId) : undefined;
          const verified = Boolean(
            candidate && verifyResolvedTextMetadataCard(candidate, resolvedMeta)
          );

          parsedLines.push({
            lineNumber,
            rawText: trimmed,
            quantity: resolvedMeta.quantity,
            parsedCardNumber: resolvedMeta.cardNumber || undefined,
            parsedName: resolvedMeta.name || cleanId,
            isRevivalHint: resolvedMeta.version === 'Revival',
            matchedCard: verified ? candidate : undefined,
            confidence: verified ? 'exact-number' : 'unmatched',
            reason: verified
              ? undefined
              : idOccurrences > 1
              ? `Ambiguous canonical ID "${cleanId}" in loaded database`
              : candidate
              ? `Identity mismatch for canonical ID "${cleanId}"`
              : `No card matching canonical ID "${cleanId}" in loaded database`,
          });
          continue;
        }

        if (!detectedDeckName) {
          const headerMatch = trimmed
            .replace(/^(?:\/\/|#)\s*/, '')
            .match(/^(.+?)\s*(?:\[(Standard|Eternal)\]|\((Standard|Eternal)[^)]*\))\s*(?:\(\d+\s*cards?\))?$/i);
          if (headerMatch) {
            const candidateName = headerMatch[1].trim();
            const fmtRaw = (headerMatch[2] || headerMatch[3] || '').toLowerCase();
            if (
              candidateName &&
              !/^(?:spirit|ultimate|brave|nexus|magic|token)s?$/i.test(candidateName)
            ) {
              detectedDeckName = candidateName;
            }
            if (fmtRaw === 'standard') detectedFormat = 'Standard';
            else if (fmtRaw === 'eternal') detectedFormat = 'Eternal';
          }
        }
        continue;
      }
      // Visible card lines in canonical-annotated exports are human-readable projections of // [RESOLVED] lines;
      // skipping them avoids duplicate additions or false duplicate-number rejections.
    }

    const matchedLines = parsedLines.filter((l) => Boolean(l.matchedCard));
    const unmatchedLines = parsedLines.filter((l) => !l.matchedCard);

    const aggregatedMap = new Map<string, { card: BattleSpiritsCard; quantity: number }>();
    for (const line of matchedLines) {
      if (!line.matchedCard) continue;
      const existing = aggregatedMap.get(line.matchedCard.id);
      if (existing) {
        existing.quantity += line.quantity;
      } else {
        aggregatedMap.set(line.matchedCard.id, {
          card: line.matchedCard,
          quantity: line.quantity,
        });
      }
    }

    const aggregatedEntries = Array.from(aggregatedMap.values());
    const totalMatchedCards = aggregatedEntries.reduce((sum, e) => sum + e.quantity, 0);

    return {
      detectedDeckName,
      detectedFormat,
      lines: parsedLines,
      matchedLines,
      unmatchedLines,
      aggregatedEntries,
      totalMatchedCards,
      totalParsedLines: parsedLines.length,
    };
  }

  for (let idx = 0; idx < rawLines.length; idx++) {
    const lineNumber = idx + 1;
    const rawLine = rawLines[idx];
    const trimmed = rawLine.trim();

    if (!trimmed) continue;

    // Comment lines: check first comment for exported deck header metadata
    if (/^(?:\/\/|#|===|---)/.test(trimmed)) {
      if (!detectedDeckName) {
        const headerMatch = trimmed
          .replace(/^(?:\/\/|#)\s*/, '')
          .match(/^(.+?)\s*(?:\[(Standard|Eternal)\]|\((Standard|Eternal)[^)]*\))\s*(?:\(\d+\s*cards?\))?$/i);
        if (headerMatch) {
          const candidateName = headerMatch[1].trim();
          const fmtRaw = (headerMatch[2] || headerMatch[3] || '').toLowerCase();
          if (
            candidateName &&
            !/^(?:spirit|ultimate|brave|nexus|magic|token)s?$/i.test(candidateName)
          ) {
            detectedDeckName = candidateName;
          }
          if (fmtRaw === 'standard') detectedFormat = 'Standard';
          else if (fmtRaw === 'eternal') detectedFormat = 'Eternal';
        }
      }
      continue;
    }

    // Remove leading bullet markers like "- " or "* " or "• "
    let working = trimmed.normalize('NFKC').replace(/^[-*•]\s+/, '').trim();
    if (!working) continue;

    // Skip pure section headers (e.g., "Spirits (24)", "Magic:", "Main Deck")
    if (SECTION_HEADER_REGEX.test(working)) continue;

    // Parse quantity (leading or trailing)
    let quantity = 1;
    const leadingX = working.match(/^(\d{1,2})\s*[x×]\s+(.+)$/i);
    if (leadingX) {
      quantity = Math.max(1, parseInt(leadingX[1], 10));
      working = leadingX[2].trim();
    } else {
      const leadingXPrefix = working.match(/^[x×](\d{1,2})\s+(.+)$/i);
      if (leadingXPrefix) {
        quantity = Math.max(1, parseInt(leadingXPrefix[1], 10));
        working = leadingXPrefix[2].trim();
      } else {
        const leadingNum = working.match(/^([1-9]\d?)\s+(.+)$/);
        if (leadingNum) {
          quantity = Math.max(1, parseInt(leadingNum[1], 10));
          working = leadingNum[2].trim();
        } else {
          const trailingX = working.match(/^(.+?)\s+[x×]\s*(\d{1,2})$/i);
          if (trailingX) {
            quantity = Math.max(1, parseInt(trailingX[2], 10));
            working = trailingX[1].trim();
          } else {
            const trailingBracketQty = working.match(/^(.+?)\s+[\[(](\d{1,2})[\])]$/);
            if (trailingBracketQty) {
              quantity = Math.max(1, parseInt(trailingBracketQty[2], 10));
              working = trailingBracketQty[1].trim();
            }
          }
        }
      }
    }

    // Check Revival markers
    let isRevivalHint = /[\[(]\s*(?:revival|rv)\s*[\])]/i.test(working);
    working = working.replace(/[\[(]\s*(?:revival|rv)\s*[\])]/gi, ' ').trim();

    // Extract Card Number (prefer bracketed code first, then standalone code)
    let parsedCardNumber: string | undefined;
    const bracketMatch = working.match(CARD_CODE_BRACKETED_REGEX);
    if (bracketMatch) {
      parsedCardNumber = normalizeCardNumber(bracketMatch[1]);
      working = working.replace(bracketMatch[0], ' ').trim();
    } else {
      const standaloneMatch = working.match(CARD_CODE_STANDALONE_REGEX);
      if (standaloneMatch) {
        parsedCardNumber = normalizeCardNumber(standaloneMatch[1]);
        working = working.replace(standaloneMatch[0], ' ').trim();
      }
    }

    if (parsedCardNumber && /-RV/i.test(parsedCardNumber)) {
      isRevivalHint = true;
    }

    // Clean leftover separators around card name
    const parsedName = working
      .replace(/\t+/g, ' ')
      .replace(/^[\s\-–—|:·/]+|[\s\-–—|:·/]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();

    if (!parsedCardNumber && !parsedName) continue;

    // Skip lines that still look like plain section headers without numbers
    if (!parsedCardNumber && SECTION_HEADER_REGEX.test(parsedName)) continue;

    // Match against existing card database
    let matchedCard: BattleSpiritsCard | undefined;
    let confidence: ImportMatchConfidence = 'unmatched';
    let reason: string | undefined;
    let blockedByAmbiguousNumber = false;
    let ambiguousCandidates: BattleSpiritsCard[] | undefined;

    if (parsedCardNumber) {
      const exactNumMatches = byExactNumber.get(parsedCardNumber);
      if (exactNumMatches && exactNumMatches.length > 0) {
        const numberResolution = resolveNumberCandidates(
          exactNumMatches,
          parsedName,
          parsedCardNumber,
          isRevivalHint
        );
        if (numberResolution.card) {
          matchedCard = numberResolution.card;
          confidence = 'exact-number';
        } else if (numberResolution.ambiguousReason) {
          reason = numberResolution.ambiguousReason;
          blockedByAmbiguousNumber = true;
          ambiguousCandidates = numberResolution.ambiguousCandidates;
        }
      } else {
        const compactMatches = byCompactNumber.get(compactCardNumber(parsedCardNumber));
        if (compactMatches && compactMatches.length > 0) {
          const numberResolution = resolveNumberCandidates(
            compactMatches,
            parsedName,
            parsedCardNumber,
            isRevivalHint
          );
          if (numberResolution.card) {
            matchedCard = numberResolution.card;
            confidence = 'exact-number';
          } else if (numberResolution.ambiguousReason) {
            reason = numberResolution.ambiguousReason;
            blockedByAmbiguousNumber = true;
            ambiguousCandidates = numberResolution.ambiguousCandidates;
          }
        }
      }
    }

    if (!matchedCard && !blockedByAmbiguousNumber && parsedName) {
      const norm = normalizeCardName(parsedName);
      const exactNameMatches = byNormName.get(norm);
      if (exactNameMatches && exactNameMatches.length > 0) {
        matchedCard = chooseBestCandidate(
          exactNameMatches,
          parsedName,
          parsedCardNumber,
          isRevivalHint,
          preferredFormat
        );
        confidence = 'exact-name';
      } else {
        const stripped = stripPunctuation(parsedName);
        const strippedMatches = byStrippedName.get(stripped);
        if (strippedMatches && strippedMatches.length > 0) {
          matchedCard = chooseBestCandidate(
            strippedMatches,
            parsedName,
            parsedCardNumber,
            isRevivalHint,
            preferredFormat
          );
          confidence = 'exact-name';
        }
      }
    }

    if (!matchedCard && !blockedByAmbiguousNumber && parsedName && stripPunctuation(parsedName).length >= 3) {
      const targetStripped = stripPunctuation(parsedName);
      const targetNoThe = targetStripped.replace(/^the\s+/i, '');
      let bestScore = 0;
      let bestMatches: BattleSpiritsCard[] = [];

      for (const card of databaseCards) {
        const candStripped = stripPunctuation(card.name);
        const candNoThe = candStripped.replace(/^the\s+/i, '');

        let score = 0;
        if (candNoThe === targetNoThe) {
          score = 0.96;
        } else if (
          candStripped.includes(targetStripped) ||
          targetStripped.includes(candStripped)
        ) {
          const minLen = Math.min(candStripped.length, targetStripped.length);
          const maxLen = Math.max(candStripped.length, targetStripped.length);
          score = maxLen > 0 ? 0.65 + 0.3 * (minLen / maxLen) : 0;
        } else {
          score = tokenJaccardScore(targetStripped, candStripped);
        }

        if (score >= 0.72) {
          if (score > bestScore + 0.01) {
            bestScore = score;
            bestMatches = [card];
          } else if (Math.abs(score - bestScore) <= 0.01) {
            bestMatches.push(card);
          }
        }
      }

      if (bestMatches.length > 0) {
        matchedCard = chooseBestCandidate(
          bestMatches,
          parsedName,
          parsedCardNumber,
          isRevivalHint,
          preferredFormat
        );
        confidence = 'fuzzy-name';
      }
    }

    if (!matchedCard && !reason) {
      reason = parsedCardNumber
        ? `No card matching "${parsedCardNumber}"${parsedName ? ` (${parsedName})` : ''} in loaded database`
        : `No card named "${parsedName}" in loaded database`;
    }

    parsedLines.push({
      lineNumber,
      rawText: trimmed,
      quantity,
      parsedCardNumber,
      parsedName,
      isRevivalHint,
      matchedCard,
      confidence,
      reason,
      ...(blockedByAmbiguousNumber
        ? {
            blockedByAmbiguousNumber: true,
            ...(ambiguousCandidates && ambiguousCandidates.length > 0
              ? { ambiguousCandidates }
              : {}),
          }
        : {}),
    });
  }

  const matchedLines = parsedLines.filter((l) => Boolean(l.matchedCard));
  const unmatchedLines = parsedLines.filter((l) => !l.matchedCard);

  // Aggregate duplicate card IDs
  const aggregatedMap = new Map<string, { card: BattleSpiritsCard; quantity: number }>();
  for (const line of matchedLines) {
    if (!line.matchedCard) continue;
    const existing = aggregatedMap.get(line.matchedCard.id);
    if (existing) {
      existing.quantity += line.quantity;
    } else {
      aggregatedMap.set(line.matchedCard.id, {
        card: line.matchedCard,
        quantity: line.quantity,
      });
    }
  }

  const aggregatedEntries = Array.from(aggregatedMap.values());
  const totalMatchedCards = aggregatedEntries.reduce((sum, e) => sum + e.quantity, 0);

  return {
    detectedDeckName,
    detectedFormat,
    lines: parsedLines,
    matchedLines,
    unmatchedLines,
    aggregatedEntries,
    totalMatchedCards,
    totalParsedLines: parsedLines.length,
  };
}

export function applyImportLineCandidateSelections(
  result: DecklistImportResult,
  selectedCardIdsByLine: Record<number, string>
): DecklistImportResult {
  const nextLines = result.lines.map((line) => {
    if (
      line.matchedCard ||
      !line.blockedByAmbiguousNumber ||
      !Array.isArray(line.ambiguousCandidates) ||
      line.ambiguousCandidates.length === 0
    ) {
      return line;
    }

    const chosenId = selectedCardIdsByLine[line.lineNumber];
    if (!chosenId) {
      return line;
    }

    const chosenCard = line.ambiguousCandidates.find((c) => c.id === chosenId);
    if (!chosenCard) {
      return line;
    }

    return {
      ...line,
      matchedCard: chosenCard,
      confidence: 'exact-number' as const,
      reason: undefined,
      blockedByAmbiguousNumber: false,
    };
  });

  const matchedLines = nextLines.filter((l) => Boolean(l.matchedCard));
  const unmatchedLines = nextLines.filter((l) => !l.matchedCard);

  const aggregatedMap = new Map<string, { card: BattleSpiritsCard; quantity: number }>();
  for (const line of matchedLines) {
    if (!line.matchedCard) continue;
    const existing = aggregatedMap.get(line.matchedCard.id);
    if (existing) {
      existing.quantity += line.quantity;
    } else {
      aggregatedMap.set(line.matchedCard.id, {
        card: line.matchedCard,
        quantity: line.quantity,
      });
    }
  }

  const aggregatedEntries = Array.from(aggregatedMap.values());
  const totalMatchedCards = aggregatedEntries.reduce((sum, e) => sum + e.quantity, 0);

  return {
    ...result,
    lines: nextLines,
    matchedLines,
    unmatchedLines,
    aggregatedEntries,
    totalMatchedCards,
  };
}

function buildFallbackImportCatalog(
  aggregatedEntries: { card: BattleSpiritsCard; quantity: number }[]
): DeckCardResolutionCatalog {
  const cardsById: Record<string, BattleSpiritsCard> = {};
  const allCards: BattleSpiritsCard[] = [];
  for (const item of aggregatedEntries) {
    if (!item?.card?.id || cardsById[item.card.id]) continue;
    cardsById[item.card.id] = item.card;
    allCards.push(item.card);
  }
  return { cardsById, allCards };
}

export function buildImportedDeckEntries(
  aggregatedEntries: { card: BattleSpiritsCard; quantity: number }[],
  existingEntries: DeckEntry[],
  mode: 'replace' | 'merge' | 'new',
  catalog?: DeckCardResolutionCatalog
): { entries: DeckEntry[]; cappedCards: string[] } {
  return buildImportedDeckEntriesInternal(
    aggregatedEntries,
    existingEntries,
    mode,
    catalog,
    false
  );
}

export function buildPersistableSharedDeckEntries(
  verifiedShared: PersistableSharedDeckResult,
  existingEntries: DeckEntry[],
  mode: 'replace' | 'merge' | 'new',
  catalog: DeckCardResolutionCatalog
): { entries: DeckEntry[]; cappedCards: string[] } {
  const isVerifiedStamp = isVerifiedPersistableSharedResult(verifiedShared);
  const rows = Array.isArray(verifiedShared?.summary?.rows)
    ? verifiedShared.summary.rows.map((row) => ({
        card: row.card,
        quantity: row.quantity,
      }))
    : [];
  return buildImportedDeckEntriesInternal(
    rows,
    existingEntries,
    mode,
    catalog,
    isVerifiedStamp
  );
}

function buildImportedDeckEntriesInternal(
  aggregatedEntries: { card: BattleSpiritsCard; quantity: number }[],
  existingEntries: DeckEntry[],
  mode: 'replace' | 'merge' | 'new',
  catalog: DeckCardResolutionCatalog | undefined,
  hasVerifiedSharedStamp: boolean
): { entries: DeckEntry[]; cappedCards: string[] } {
  const cappedCards: string[] = [];
  const effectiveCatalog = catalog ?? buildFallbackImportCatalog(aggregatedEntries);

  if (mode !== 'merge') {
    const nextMap = new Map<string, number>();
    for (const { card, quantity } of aggregatedEntries) {
      const safeQty = Math.max(0, Math.round(Number(quantity) || 0));
      if (safeQty <= 0) continue;

      const skipReResolve =
        hasVerifiedSharedStamp && !effectiveCatalog.collidingDirectIds?.[card.id];
      const cardResolution = skipReResolve
        ? null
        : resolveDeckEntryCard({ cardId: card.id, quantity: safeQty }, effectiveCatalog);
      if (cardResolution?.status === 'ambiguous') {
        continue;
      }

      const targetCard = cardResolution?.status === 'resolved' ? cardResolution.card : card;
      const targetId =
        cardResolution?.status === 'resolved' ? cardResolution.canonicalCardId : card.id;
      const maxCopies = getMaxCardCopies(targetCard);
      if (maxCopies === 0) {
        const label = isTokenCard(targetCard)
          ? `${targetCard.name} (Token — outside deck)`
          : `${targetCard.name} (Banned)`;
        if (!cappedCards.includes(label)) cappedCards.push(label);
        continue;
      }

      const prevQty = nextMap.get(targetId) || 0;
      const combined = prevQty + safeQty;
      const clamped = Math.min(maxCopies, combined);
      if (combined > maxCopies && !cappedCards.includes(targetCard.name)) {
        cappedCards.push(targetCard.name);
      }
      if (clamped > 0) {
        nextMap.set(targetId, clamped);
      }
    }

    return {
      entries: Array.from(nextMap.entries()).map(([cardId, quantity]) => ({
        cardId,
        quantity,
      })),
      cappedCards,
    };
  }

  // Merge mode: resolve existing entries first, merge only verified identical canonical IDs,
  // enforce copy limits across aliases, and preserve unresolved/ambiguous entries verbatim.
  const existingResolutions: DeckEntryResolution[] = resolveDeckEntries(
    existingEntries,
    effectiveCatalog
  );
  const workingQtyByCanonicalId = new Map<string, number>();
  for (const res of existingResolutions) {
    if (res.status === 'resolved') {
      workingQtyByCanonicalId.set(
        res.canonicalCardId,
        (workingQtyByCanonicalId.get(res.canonicalCardId) || 0) + res.quantity
      );
    }
  }

  const touchedCanonicalIds = new Set<string>();
  const addedCanonicalOrder: string[] = [];

  for (const { card, quantity } of aggregatedEntries) {
    const safeQty = Math.max(0, Math.round(Number(quantity) || 0));
    if (safeQty <= 0) continue;

    const skipReResolve =
      hasVerifiedSharedStamp && !effectiveCatalog.collidingDirectIds?.[card.id];
    const incomingRes = skipReResolve
      ? null
      : resolveDeckEntryCard({ cardId: card.id, quantity: safeQty }, effectiveCatalog);
    if (incomingRes?.status === 'ambiguous') {
      continue;
    }

    const targetCard = incomingRes?.status === 'resolved' ? incomingRes.card : card;
    const targetCanonicalId =
      incomingRes?.status === 'resolved' ? incomingRes.canonicalCardId : card.id;

    const maxCopies = getMaxCardCopies(targetCard);
    if (maxCopies === 0) {
      const label = isTokenCard(targetCard)
        ? `${targetCard.name} (Token — outside deck)`
        : `${targetCard.name} (Banned)`;
      if (!cappedCards.includes(label)) cappedCards.push(label);
      continue;
    }

    const prevQty = workingQtyByCanonicalId.get(targetCanonicalId) || 0;
    const combined = prevQty + safeQty;
    const clamped = prevQty >= maxCopies ? prevQty : Math.min(maxCopies, combined);
    if (combined > maxCopies && !cappedCards.includes(targetCard.name)) {
      cappedCards.push(targetCard.name);
    }
    if (clamped > 0) {
      workingQtyByCanonicalId.set(targetCanonicalId, clamped);
      touchedCanonicalIds.add(targetCanonicalId);
      if (!addedCanonicalOrder.includes(targetCanonicalId)) {
        addedCanonicalOrder.push(targetCanonicalId);
      }
    }
  }

  const entries: DeckEntry[] = [];
  const emittedCanonicalIds = new Set<string>();

  for (const res of existingResolutions) {
    if (res.status === 'unresolved' || res.status === 'ambiguous') {
      entries.push({ cardId: res.rawCardId, quantity: res.quantity });
      continue;
    }

    if (!touchedCanonicalIds.has(res.canonicalCardId)) {
      entries.push({ cardId: res.rawCardId, quantity: res.quantity });
      continue;
    }

    if (!emittedCanonicalIds.has(res.canonicalCardId)) {
      const mergedQty = workingQtyByCanonicalId.get(res.canonicalCardId) || 0;
      if (mergedQty > 0) {
        entries.push({ cardId: res.canonicalCardId, quantity: mergedQty });
      }
      emittedCanonicalIds.add(res.canonicalCardId);
    }
  }

  for (const canonicalId of addedCanonicalOrder) {
    if (emittedCanonicalIds.has(canonicalId)) continue;
    const qty = workingQtyByCanonicalId.get(canonicalId) || 0;
    if (qty > 0) {
      entries.push({ cardId: canonicalId, quantity: qty });
      emittedCanonicalIds.add(canonicalId);
    }
  }

  return { entries, cappedCards };
}
