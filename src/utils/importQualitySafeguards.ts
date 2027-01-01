import type { BattleSpiritsCard, ProductSet } from '../types/card.ts';
import {
  isAuthorizedLegacyCompleteUnavailable,
  isAuthorizedLegacyPb39Illustrator,
  LEGACY_COMPLETE_UNAVAILABLE_ALLOWLIST,
  LEGACY_COMPLETE_UNAVAILABLE_COUNT,
  LEGACY_PB39_ILLUSTRATOR_ALLOWLIST,
  LEGACY_PB39_ILLUSTRATOR_COUNT,
} from './legacySafeguardAllowlists.ts';

export {
  isAuthorizedLegacyCompleteUnavailable,
  isAuthorizedLegacyPb39Illustrator,
  LEGACY_COMPLETE_UNAVAILABLE_ALLOWLIST,
  LEGACY_COMPLETE_UNAVAILABLE_COUNT,
  LEGACY_PB39_ILLUSTRATOR_ALLOWLIST,
  LEGACY_PB39_ILLUSTRATOR_COUNT,
};

/**
 * Permanent import quality, completeness, identity, provenance, and metadata safeguards
 * introduced in Phase E.6-P6.7.24.12.
 *
 * Design rules:
 * - Zero external dependencies; usable from tests, scripts, and app tooling.
 * - Fails closed on missing/ambiguous evidence rather than guessing or silently warning.
 * - Never mutates catalog records or ProductSets; pure validation only.
 */

export interface SafeguardIssue {
  code: string;
  target: string;
  message: string;
}

export interface SafeguardResult<T = undefined> {
  ok: boolean;
  errors: SafeguardIssue[];
  summary?: T;
}

export class ImportSafeguardError extends Error {
  public readonly errors: SafeguardIssue[];

  constructor(scope: string, errors: SafeguardIssue[]) {
    const details = errors.map((e) => `  - [${e.code}] ${e.target}: ${e.message}`).join('\n');
    super(`[import-safeguards] ${scope} failed (${errors.length} error${errors.length === 1 ? '' : 's'}):\n${details}`);
    this.name = 'ImportSafeguardError';
    this.errors = errors;
  }
}

export function assertSafeguardPass<T>(scope: string, result: SafeguardResult<T>): T | undefined {
  if (!result.ok || result.errors.length > 0) {
    throw new ImportSafeguardError(scope, result.errors);
  }
  return result.summary;
}

// ============================================================================
// 1. Official Bandai Product ID Registry & Validation
// ============================================================================

export interface VerifiedBandaiProduct {
  setCode: string;
  prodId: string;
  officialName: string;
  sourceUrl: string;
  verifiedAt: string;
  evidenceNote: string;
}

export const VERIFIED_BANDAI_PRODUCT_REGISTRY: Readonly<Record<string, VerifiedBandaiProduct>> = {
  PB05: {
    setCode: 'PB05',
    prodId: '62151',
    officialName: '[PB-05]バトルスピリッツ プレミアムディーバBOX チョコレート大作戦',
    sourceUrl: 'https://www.battlespirits.com/cardlist/index.php?search=true&freewords=&prodid=62151',
    verifiedAt: '2026-12-31',
    evidenceNote: 'Verified from official Bandai cardlist product selector option value.',
  },
  PB08: {
    setCode: 'PB08',
    prodId: '62159',
    officialName: '[PB-08]バトルスピリッツ コラボスターター 対決！ベリアル軍団',
    sourceUrl: 'https://www.battlespirits.com/cardlist/index.php?search=true&freewords=&prodid=62159',
    verifiedAt: '2026-12-31',
    evidenceNote: 'Verified from official Bandai cardlist product selector option value.',
  },
  PB09: {
    setCode: 'PB09',
    prodId: '62165',
    officialName: '[PB-09]バトスピ大好き声優の生放送！ 10周年メモリアルバトスピセット',
    sourceUrl: 'https://www.battlespirits.com/cardlist/index.php?search=true&freewords=&prodid=62165',
    verifiedAt: '2026-12-31',
    evidenceNote: 'Verified from official Bandai cardlist manifest (15 face rows / 12 physical cards). Note: prodid=62153 is CB13, NOT PB09.',
  },
  PB33: {
    setCode: 'PB33',
    prodId: '62209',
    officialName: '[PB33] エクストリームゲームメモリアルバトスピセット',
    sourceUrl: 'https://www.battlespirits.com/cardlist/index.php?search=true&freewords=&prodid=62209',
    verifiedAt: '2026-12-31',
    evidenceNote: 'Verified from official Bandai cardlist product selector option value.',
  },
  CB13: {
    setCode: 'CB13',
    prodId: '62153',
    officialName: '[CB13]コラボブースター ガンダム 宇宙を駆ける戦士',
    sourceUrl: 'https://www.battlespirits.com/cardlist/index.php?search=true&freewords=&prodid=62153',
    verifiedAt: '2026-12-31',
    evidenceNote: 'Verified from official Bandai cardlist product selector option value; explicitly guarded against confusion with PB09.',
  },
};

export function normalizeProductCodeToken(raw: string): string {
  return String(raw || '')
    .toUpperCase()
    .replace(/[\s\-_]+/g, '')
    .trim();
}

function extractLeadingBracketCode(officialName: string): string | null {
  const m = String(officialName || '').match(/\[([A-Za-z0-9\-]+)\]/);
  return m ? normalizeProductCodeToken(m[1]) : null;
}

export const APPROVED_OFFICIAL_BANDAI_HOSTS: ReadonlySet<string> = new Set([
  'www.battlespirits.com',
]);

export const APPROVED_COMMUNITY_WIKI_HOSTS: ReadonlySet<string> = new Set([
  'battle-spirits.fandom.com',
]);

export interface OfficialProductCheckInput {
  expectedSetCode: string;
  requestedProdId: string;
  resolvedOfficialName: string;
  sourceUrl: string;
  httpStatus?: number;
  evidenceNote?: string;
}

export interface OfficialProductCheckOptions {
  /** Override approved official HTTPS hostnames (defaults to www.battlespirits.com). */
  approvedHosts?: readonly string[];
}

function validateOfficialSourceUrl(
  sourceUrl: string,
  expectedProdId: string,
  approvedHosts: ReadonlySet<string>
): string | null {
  if (!sourceUrl) {
    return 'Official Bandai sourceUrl is required.';
  }
  let parsed: URL;
  try {
    parsed = new URL(sourceUrl);
  } catch {
    return `Source URL "${sourceUrl}" is malformed and cannot be parsed.`;
  }
  if (parsed.protocol !== 'https:') {
    return `Source URL "${sourceUrl}" must use HTTPS (got "${parsed.protocol}").`;
  }
  if (parsed.username || parsed.password) {
    return `Source URL "${sourceUrl}" must not contain embedded user credentials.`;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!approvedHosts.has(hostname)) {
    return `Source URL hostname "${hostname}" is not an approved official Bandai host (allowed: ${[...approvedHosts].join(', ')}).`;
  }
  const prodIds = parsed.searchParams.getAll('prodid');
  if (prodIds.length !== 1) {
    return `Source URL must contain exactly one "prodid" query parameter (found ${prodIds.length}).`;
  }
  const urlProdId = prodIds[0].trim();
  if (!/^\d+$/.test(urlProdId) || urlProdId !== expectedProdId) {
    return `Source URL prodid="${urlProdId}" does not exactly match requested prodid="${expectedProdId}".`;
  }
  return null;
}

/**
 * Verifies that a Bandai cardlist product ID resolves to the exact expected product.
 * Never treats HTTP 200 alone as proof of product identity.
 * Uses strict standard URL parsing with exact HTTPS hostname and exact prodid matching.
 */
export function validateOfficialProductIdentity(
  input: OfficialProductCheckInput,
  registry: Readonly<Record<string, VerifiedBandaiProduct>> = VERIFIED_BANDAI_PRODUCT_REGISTRY,
  opts: OfficialProductCheckOptions = {}
): SafeguardResult<{ setCode: string; prodId: string; officialName: string; hostname: string }> {
  const errors: SafeguardIssue[] = [];
  const expectedNorm = normalizeProductCodeToken(input.expectedSetCode);
  const prodId = String(input.requestedProdId || '').trim();
  const resolvedName = String(input.resolvedOfficialName || '').trim();
  const sourceUrl = String(input.sourceUrl || '').trim();
  const approvedHosts = opts.approvedHosts
    ? new Set(opts.approvedHosts.map((h) => String(h || '').trim().toLowerCase()).filter(Boolean))
    : APPROVED_OFFICIAL_BANDAI_HOSTS;

  if (!expectedNorm) {
    errors.push({
      code: 'PRODUCT_CODE_MISSING',
      target: 'product',
      message: 'Expected setCode is required for official product ID verification.',
    });
  }
  if (!/^\d+$/.test(prodId)) {
    errors.push({
      code: 'PRODUCT_ID_INVALID',
      target: input.expectedSetCode || 'unknown',
      message: `Requested Bandai prodid "${prodId}" is not a valid numeric identifier.`,
    });
  }
  if (input.httpStatus !== undefined && input.httpStatus !== 200) {
    errors.push({
      code: 'PRODUCT_HTTP_ERROR',
      target: `${input.expectedSetCode} (prodid=${prodId})`,
      message: `Official Bandai endpoint returned HTTP ${input.httpStatus} instead of 200.`,
    });
  }
  if (!resolvedName) {
    errors.push({
      code: 'PRODUCT_NAME_MISSING',
      target: `${input.expectedSetCode} (prodid=${prodId})`,
      message: 'Official resolved product name is required; HTTP 200 alone does not verify identity.',
    });
  }
  const urlErr = validateOfficialSourceUrl(sourceUrl, prodId, approvedHosts);
  let parsedHostname = '';
  if (urlErr) {
    errors.push({
      code: 'PRODUCT_SOURCE_URL_INVALID',
      target: `${input.expectedSetCode} (prodid=${prodId})`,
      message: urlErr,
    });
  } else {
    parsedHostname = new URL(sourceUrl).hostname.toLowerCase();
  }

  // Check leading bracket code in the resolved official name (e.g. [CB13] vs PB09)
  const resolvedCode = extractLeadingBracketCode(resolvedName);
  if (resolvedName && !resolvedCode) {
    errors.push({
      code: 'PRODUCT_LABEL_UNVERIFIABLE',
      target: `${input.expectedSetCode} (prodid=${prodId})`,
      message: `Resolved product label "${resolvedName}" does not include a bracketed official product code.`,
    });
  } else if (resolvedCode && expectedNorm && resolvedCode !== expectedNorm) {
    errors.push({
      code: 'PRODUCT_ID_MISMATCH',
      target: `${input.expectedSetCode} (prodid=${prodId})`,
      message: `STOP: prodid=${prodId} resolves to "${resolvedName}" (${resolvedCode}), not expected product ${input.expectedSetCode}.`,
    });
  }

  // Check against known verified registry entries
  const regEntry = registry[expectedNorm];
  if (regEntry && prodId && regEntry.prodId !== prodId) {
    errors.push({
      code: 'PRODUCT_ID_REGISTRY_MISMATCH',
      target: `${input.expectedSetCode} (prodid=${prodId})`,
      message: `STOP: ${input.expectedSetCode} is verified as prodid=${regEntry.prodId} ("${regEntry.officialName}"), rejecting prodid=${prodId}.`,
    });
  }

  // Prevent reusing another verified product's prodid
  for (const [code, entry] of Object.entries(registry)) {
    if (normalizeProductCodeToken(code) !== expectedNorm && entry.prodId === prodId) {
      errors.push({
        code: 'PRODUCT_ID_BELONGS_TO_OTHER_SET',
        target: `${input.expectedSetCode} (prodid=${prodId})`,
        message: `STOP: prodid=${prodId} belongs to verified product ${code} ("${entry.officialName}"), not ${input.expectedSetCode}.`,
      });
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      setCode: input.expectedSetCode,
      prodId,
      officialName: resolvedName,
      hostname: parsedHostname,
    },
  };
}

// ============================================================================
// 2. Complete Official Manifest Reconciliation
// ============================================================================

export type ManifestRowClassification =
  | 'native_existing'
  | 'missing_native'
  | 'existing_reprint_associated'
  | 'existing_reprint_missing_association'
  | 'ambiguous_match'
  | 'excluded_authorized'
  | 'unclassified';

export interface OfficialManifestRow {
  cardNumber: string;
  jpName: string;
  face?: 'A' | 'B';
  classification: ManifestRowClassification;
  canonicalCardId?: string;
  candidateCardIds?: string[];
  exclusionReason?: string;
  exclusionAuthorized?: boolean;
}

export interface ManifestReconciliationInput {
  setCode: string;
  expectedFaceRowCount: number;
  expectedPhysicalCardCount: number;
  rows: OfficialManifestRow[];
  requireCompleteForImport?: boolean;
  /** Explicit audit-only opt-in when inspecting an incomplete manifest without writing. */
  allowIncompleteForAudit?: boolean;
  /** Required explanation when allowIncompleteForAudit=true. */
  auditReason?: string;
}

export interface ManifestReconciliationSummary {
  setCode: string;
  faceRowCount: number;
  physicalCardCount: number;
  byClassification: Record<ManifestRowClassification, number>;
  faceGroups: Record<string, string[]>;
}

export interface ParsedCardNumberFace {
  designKey: string;
  face: 'A' | 'B' | null;
  normalizedCardNumber: string;
}

export function normalizeJpComparisonText(raw: string | undefined): string {
  return String(raw || '')
    .replace(/\[/g, '［')
    .replace(/\]/g, '］')
    .replace(/\(/g, '（')
    .replace(/\)/g, '）')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseCardNumberFace(cardNumber: string): ParsedCardNumberFace {
  const cleaned = String(cardNumber || '')
    .trim()
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/[‐‑‒–—―ー−]/g, '-')
    .replace(/\s+/g, ' ')
    .toUpperCase();

  let face: 'A' | 'B' | null = null;
  let base = cleaned;

  const parenMatch = cleaned.match(/^(.*?)\s*\(([AB])\)$/);
  const dashMatch = !parenMatch ? cleaned.match(/^(.*?)\s*-\s*([AB])$/) : null;
  if (parenMatch) {
    base = parenMatch[1].trim();
    face = parenMatch[2] as 'A' | 'B';
  } else if (dashMatch) {
    base = dashMatch[1].trim();
    face = dashMatch[2] as 'A' | 'B';
  }

  const designKey = base.replace(/\s+/g, '');
  const normalizedCardNumber = face ? `${designKey}(${face})` : designKey;
  return { designKey, face, normalizedCardNumber };
}

export function extractPhysicalDesignKey(cardNumber: string): string {
  return parseCardNumberFace(cardNumber).designKey;
}

export function getMemberSetCodes(card: Pick<BattleSpiritsCard, 'setCode' | 'originalSetCode' | 'associatedSetCodes'>): string[] {
  const out: string[] = [];
  const push = (v?: string) => {
    const clean = String(v || '').trim().toUpperCase();
    if (clean && !out.includes(clean)) out.push(clean);
  };
  push(card.setCode);
  push(card.originalSetCode);
  if (Array.isArray(card.associatedSetCodes)) {
    for (const s of card.associatedSetCodes) push(s);
  }
  return out;
}

/**
 * Reconciles a complete official manifest against the local catalog.
 * Distinguishes face-row counts from physical-card counts and fails closed on
 * unclassified rows, missing native cards, missing reprint associations,
 * ambiguous matches, unauthorized exclusions, or duplicate canonical IDs.
 */
export function reconcileManifestAgainstCatalog(
  input: ManifestReconciliationInput,
  catalogCards: readonly BattleSpiritsCard[]
): SafeguardResult<ManifestReconciliationSummary> {
  const errors: SafeguardIssue[] = [];
  const setNorm = String(input.setCode || '').trim().toUpperCase();
  const requireComplete = input.requireCompleteForImport !== false;
  if (!requireComplete && (!input.allowIncompleteForAudit || !input.auditReason?.trim())) {
    errors.push({
      code: 'COMPLETENESS_BYPASS_UNAUTHORIZED',
      target: setNorm || 'unknown',
      message:
        'Disabling requireCompleteForImport requires explicit allowIncompleteForAudit=true and a documented auditReason.',
    });
  }

  const byId = new Map<string, BattleSpiritsCard[]>();
  for (const c of catalogCards) {
    const list = byId.get(c.id) || [];
    list.push(c);
    byId.set(c.id, list);
  }

  // Flag duplicate canonical IDs inside catalog
  for (const [id, list] of byId.entries()) {
    if (list.length > 1) {
      errors.push({
        code: 'DUPLICATE_CANONICAL_ID',
        target: id,
        message: `Catalog contains ${list.length} duplicate records with canonical ID "${id}".`,
      });
    }
  }

  const byClassification: Record<ManifestRowClassification, number> = {
    native_existing: 0,
    missing_native: 0,
    existing_reprint_associated: 0,
    existing_reprint_missing_association: 0,
    ambiguous_match: 0,
    excluded_authorized: 0,
    unclassified: 0,
  };

  const faceGroups: Record<string, string[]> = {};
  const seenRowKeys = new Set<string>();
  const usedCanonicalIds = new Set<string>();

  for (const row of input.rows) {
    const parsedRowNum = parseCardNumberFace(row.cardNumber);
    if (row.face && parsedRowNum.face && row.face !== parsedRowNum.face) {
      errors.push({
        code: 'MANIFEST_FACE_NOTATION_CONFLICT',
        target: `${setNorm} / ${row.cardNumber} (face=${row.face})`,
        message: `Manifest row "${row.cardNumber}" encodes face "${parsedRowNum.face}" but declares face="${row.face}".`,
      });
    }
    const effectiveFace = row.face || parsedRowNum.face || null;
    const faceToken = effectiveFace || 'single';
    const rowTarget = `${setNorm} / ${parsedRowNum.normalizedCardNumber}${row.face && !parsedRowNum.face ? ` (${row.face})` : ''}`;

    const rowKey = `${parsedRowNum.designKey}::${faceToken}`;
    if (seenRowKeys.has(rowKey)) {
      errors.push({
        code: 'DUPLICATE_MANIFEST_ROW',
        target: rowTarget,
        message: `Manifest contains duplicate official row "${parsedRowNum.designKey}" (face=${faceToken}).`,
      });
    }
    seenRowKeys.add(rowKey);

    if (!faceGroups[parsedRowNum.designKey]) faceGroups[parsedRowNum.designKey] = [];
    faceGroups[parsedRowNum.designKey].push(faceToken);

    byClassification[row.classification] = (byClassification[row.classification] || 0) + 1;

    switch (row.classification) {
      case 'unclassified':
        errors.push({
          code: 'UNCLASSIFIED_MANIFEST_ROW',
          target: rowTarget,
          message: `Official manifest row "${row.jpName}" has no explicit classification.`,
        });
        break;
      case 'ambiguous_match':
        errors.push({
          code: 'AMBIGUOUS_CANONICAL_IDENTITY',
          target: rowTarget,
          message: `Ambiguous identity match across candidates [${(row.candidateCardIds || []).join(', ')}]; manual verification required instead of guessing.`,
        });
        break;
      case 'missing_native':
        if (requireComplete) {
          errors.push({
            code: 'MISSING_NATIVE_CARD',
            target: rowTarget,
            message: `Official row "${row.jpName}" is missing from the local catalog without an authorized exclusion.`,
          });
        }
        break;
      case 'existing_reprint_missing_association':
        if (requireComplete) {
          errors.push({
            code: 'MISSING_REPRINT_ASSOCIATION',
            target: rowTarget,
            message: `Existing canonical record "${row.canonicalCardId || 'unknown'}" is missing ${setNorm} set membership association.`,
          });
        }
        break;
      case 'excluded_authorized':
        if (!row.exclusionAuthorized || !row.exclusionReason?.trim()) {
          errors.push({
            code: 'EXCLUSION_UNDOCUMENTED',
            target: rowTarget,
            message: 'Excluded manifest row requires both exclusionAuthorized=true and a documented exclusionReason.',
          });
        }
        break;
      case 'native_existing':
      case 'existing_reprint_associated': {
        if (!row.canonicalCardId) {
          errors.push({
            code: 'CANONICAL_ID_REQUIRED',
            target: rowTarget,
            message: `Row classified as "${row.classification}" must specify canonicalCardId.`,
          });
          break;
        }
        if (usedCanonicalIds.has(row.canonicalCardId)) {
          errors.push({
            code: 'DUPLICATE_ROW_CANONICAL_MAPPING',
            target: rowTarget,
            message: `Canonical ID "${row.canonicalCardId}" is mapped to more than one official manifest row.`,
          });
        }
        usedCanonicalIds.add(row.canonicalCardId);

        const matches = byId.get(row.canonicalCardId) || [];
        if (matches.length !== 1) {
          errors.push({
            code: 'CANONICAL_ID_NOT_UNIQUE',
            target: rowTarget,
            message: `Canonical ID "${row.canonicalCardId}" matched ${matches.length} records (expected 1).`,
          });
          break;
        }
        const card = matches[0];
        const parsedCardNum = parseCardNumberFace(card.cardNumber);
        if (
          parsedRowNum.designKey !== parsedCardNum.designKey ||
          effectiveFace !== parsedCardNum.face
        ) {
          errors.push({
            code: 'MANIFEST_CARD_NUMBER_MISMATCH',
            target: rowTarget,
            message: `Manifest row "${parsedRowNum.normalizedCardNumber}" (face=${faceToken}) does not match catalog card "${card.id}" cardNumber "${card.cardNumber}".`,
          });
        }
        if (
          row.jpName?.trim() &&
          card.jpName?.trim() &&
          normalizeJpComparisonText(row.jpName) !== normalizeJpComparisonText(card.jpName)
        ) {
          errors.push({
            code: 'MANIFEST_JP_NAME_MISMATCH',
            target: rowTarget,
            message: `Manifest row jpName "${row.jpName}" does not match catalog card "${card.id}" jpName "${card.jpName}".`,
          });
        }
        const members = getMemberSetCodes(card);
        if (!members.includes(setNorm)) {
          errors.push({
            code: 'MISSING_REPRINT_ASSOCIATION',
            target: rowTarget,
            message: `Canonical record "${card.id}" does not carry membership for ${setNorm} (members: [${members.join(', ')}]).`,
          });
        }
        if (row.classification === 'native_existing' && card.setCode.toUpperCase() !== setNorm) {
          errors.push({
            code: 'NATIVE_SETCODE_MISMATCH',
            target: rowTarget,
            message: `Native row "${card.id}" has setCode "${card.setCode}", expected "${setNorm}".`,
          });
        }
        break;
      }
    }
  }

  // Enforce explicit face-row vs physical-card counts
  const faceRowCount = input.rows.length;
  const physicalCardCount = Object.keys(faceGroups).length;

  if (faceRowCount !== input.expectedFaceRowCount) {
    errors.push({
      code: 'MANIFEST_FACE_COUNT_MISMATCH',
      target: setNorm,
      message: `Manifest has ${faceRowCount} face rows, expected ${input.expectedFaceRowCount}.`,
    });
  }
  if (physicalCardCount !== input.expectedPhysicalCardCount) {
    errors.push({
      code: 'MANIFEST_PHYSICAL_COUNT_MISMATCH',
      target: setNorm,
      message: `Manifest resolves to ${physicalCardCount} physical designs, expected ${input.expectedPhysicalCardCount}.`,
    });
  }

  // Validate double-faced designs require explicit, distinct A/B face identities
  for (const [physKey, faces] of Object.entries(faceGroups)) {
    if (faces.length <= 1) continue;
    if (faces.includes('single')) {
      errors.push({
        code: 'AMBIGUOUS_DOUBLE_FACE_ENTRY',
        target: `${setNorm} / ${physKey}`,
        message: `Double-faced physical card "${physKey}" contains an ambiguous single-face row [${faces.join(', ')}]; explicit face A/B identity is required.`,
      });
    }
    if (new Set(faces).size !== faces.length) {
      errors.push({
        code: 'DUPLICATE_FACE_ENTRY',
        target: `${setNorm} / ${physKey}`,
        message: `Physical card "${physKey}" has duplicate face entries [${faces.join(', ')}].`,
      });
    }
    if (faces.some((f) => f !== 'A' && f !== 'B' && f !== 'single')) {
      errors.push({
        code: 'INVALID_DOUBLE_FACE_GROUP',
        target: `${setNorm} / ${physKey}`,
        message: `Double-faced physical card "${physKey}" has invalid face sides [${faces.join(', ')}].`,
      });
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      setCode: setNorm,
      faceRowCount,
      physicalCardCount,
      byClassification,
      faceGroups,
    },
  };
}

// ============================================================================
// 3. Bilingual Translation & Provenance Validation
// ============================================================================

const JP_SCRIPT_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9faf]/;

export function hasJapaneseScript(text: string | undefined): boolean {
  return JP_SCRIPT_RE.test(String(text || ''));
}

export function resolveDisplayPrimaryName(card: Pick<BattleSpiritsCard, 'name' | 'jpName'>): string {
  const en = String(card.name || '').trim();
  if (en) return en;
  return String(card.jpName || '').trim();
}

export function isCommunityWikiUrl(url: string | undefined): boolean {
  const raw = String(url || '').trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return APPROVED_COMMUNITY_WIKI_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export interface TranslationValidationOptions {
  /** Previous version of the record (used to block overwriting Japanese originals and provenance downgrades). */
  previousCard?: BattleSpiritsCard;
  /** True when the record comes from a non-official English source (e.g. Battle Spirits Wiki). */
  isCommunitySource?: boolean;
  /** True when an official English Bandai release does not exist for this card. */
  noOfficialEnglishRelease?: boolean;
  /** Required official Bandai English source URL when claiming effectSource="official-en". */
  officialEnglishSourceUrl?: string;
  /** Explicitly mark whether flavor text / illustrator fields have verified provenance. */
  verifiedFlavorText?: boolean;
  verifiedIllustrator?: boolean;
}

export function validateTranslationProvenance(
  card: BattleSpiritsCard,
  opts: TranslationValidationOptions = {}
): SafeguardResult {
  const errors: SafeguardIssue[] = [];
  const target = card.id || card.cardNumber || 'unknown';
  const unavail = new Set(card.unavailableFields || []);

  // Derive community provenance from recorded card fields as well as caller flags
  const wikiIsCommunity = isCommunityWikiUrl(card.wikiUrl);
  const prevWasCommunity = opts.previousCard?.effectSource === 'community-wiki';
  const inferredCommunitySource = Boolean(
    opts.isCommunitySource ||
      card.effectSource === 'community-wiki' ||
      prevWasCommunity ||
      (wikiIsCommunity && !opts.officialEnglishSourceUrl)
  );

  // Preserve original Japanese name, effects, and flavor text
  if (opts.previousCard) {
    if (opts.previousCard.jpName && card.jpName !== opts.previousCard.jpName) {
      errors.push({
        code: 'JP_NAME_OVERWRITTEN',
        target,
        message: `Original jpName changed from "${opts.previousCard.jpName}" to "${card.jpName}".`,
      });
    }
    const prevJpEff = JSON.stringify(opts.previousCard.jpEffects || []);
    const curJpEff = JSON.stringify(card.jpEffects || []);
    if (opts.previousCard.jpEffects && opts.previousCard.jpEffects.length > 0 && curJpEff !== prevJpEff) {
      errors.push({
        code: 'JP_EFFECTS_OVERWRITTEN',
        target,
        message: 'Original jpEffects array was modified or removed.',
      });
    }
    if (
      opts.previousCard.jpFlavorText &&
      opts.previousCard.jpFlavorText.trim() &&
      card.jpFlavorText !== opts.previousCard.jpFlavorText
    ) {
      errors.push({
        code: 'JP_FLAVOR_OVERWRITTEN',
        target,
        message: 'Original jpFlavorText was modified or removed.',
      });
    }
  }

  // Translated English name from community/non-official source must not falsely claim official English name
  if (!hasJapaneseScript(card.name) && card.name && card.jpName && card.name !== card.jpName) {
    if (inferredCommunitySource || opts.noOfficialEnglishRelease) {
      if (!unavail.has('officialEnglishName')) {
        errors.push({
          code: 'OFFICIAL_EN_NAME_FALSELY_CLAIMED',
          target,
          message: 'Community-translated or unofficial-English record must include "officialEnglishName" in unavailableFields.',
        });
      }
    }
  }

  // Populated effects require explicit language & source provenance
  const hasEffects = Array.isArray(card.effects) && card.effects.length > 0;
  if (hasEffects) {
    if (!card.effectLanguage) {
      errors.push({
        code: 'MISSING_EFFECT_LANGUAGE',
        target,
        message: 'Card with populated effects must declare effectLanguage ("en" or "ja").',
      });
    }
    if (!card.effectSource || card.effectSource === 'unknown') {
      errors.push({
        code: 'MISSING_EFFECT_PROVENANCE',
        target,
        message: 'Card with populated effects must declare verified effectSource (not missing or "unknown").',
      });
    }
  }

  // Community translations must NEVER be labeled official-en (checked via recorded provenance too)
  if (card.effectSource === 'official-en' && inferredCommunitySource) {
    errors.push({
      code: 'COMMUNITY_LABELED_OFFICIAL',
      target,
      message: 'Community translation (flagged, previously community-wiki, or community wikiUrl without officialEnglishSourceUrl) cannot be labeled effectSource="official-en". Use "community-wiki".',
    });
  }

  if (opts.noOfficialEnglishRelease && card.effectSource === 'official-en') {
    errors.push({
      code: 'OFFICIAL_EN_NOT_RELEASED',
      target,
      message: 'Record marked noOfficialEnglishRelease cannot claim effectSource="official-en".',
    });
  }

  if (card.effectSource === 'official-bandai-jp' && card.effectLanguage && card.effectLanguage !== 'ja') {
    errors.push({
      code: 'OFFICIAL_JP_LANGUAGE_MISMATCH',
      target,
      message: `Official Bandai JP record must set effectLanguage="ja" (got "${card.effectLanguage}").`,
    });
  }

  if (card.effectSource === 'official-en' && card.effectLanguage && card.effectLanguage !== 'en') {
    errors.push({
      code: 'OFFICIAL_EN_LANGUAGE_MISMATCH',
      target,
      message: `Official English record must set effectLanguage="en" (got "${card.effectLanguage}").`,
    });
  }

  if (card.effectSource === 'community-wiki') {
    if (card.effectLanguage !== 'en') {
      errors.push({
        code: 'COMMUNITY_LANGUAGE_MISMATCH',
        target,
        message: `Community-wiki record must set effectLanguage="en" (got "${card.effectLanguage}").`,
      });
    }
    if (!unavail.has('officialEnglishEffect')) {
      errors.push({
        code: 'OFFICIAL_EN_EFFECT_FALSELY_CLAIMED',
        target,
        message: 'Community-wiki record must include "officialEnglishEffect" in unavailableFields.',
      });
    }
    if (card.englishEffectStatus === 'official_verified') {
      errors.push({
        code: 'OFFICIAL_EN_EFFECT_FALSELY_CLAIMED',
        target,
        message: 'Community-wiki record cannot set englishEffectStatus="official_verified".',
      });
    }
    if (card.englishNameStatus === 'official_verified' && !opts.officialEnglishSourceUrl) {
      errors.push({
        code: 'OFFICIAL_EN_NAME_FALSELY_CLAIMED',
        target,
        message: 'Community-wiki record cannot set englishNameStatus="official_verified" without officialEnglishSourceUrl.',
      });
    }
  }

  // Validate explicit English availability status coherence when provided
  if (card.englishEffectStatus === 'official_verified') {
    if (inferredCommunitySource || opts.noOfficialEnglishRelease) {
      errors.push({
        code: 'OFFICIAL_EN_EFFECT_FALSELY_CLAIMED',
        target,
        message: 'Record cannot claim englishEffectStatus="official_verified" from a community source or when no official English release exists.',
      });
    }
    if (card.effectLanguage === 'ja') {
      errors.push({
        code: 'OFFICIAL_EN_LANGUAGE_MISMATCH',
        target,
        message: 'Record with englishEffectStatus="official_verified" cannot set effectLanguage="ja".',
      });
    }
  }
  if (card.englishNameStatus === 'official_verified' && (inferredCommunitySource || opts.noOfficialEnglishRelease)) {
    errors.push({
      code: 'OFFICIAL_EN_NAME_FALSELY_CLAIMED',
      target,
      message: 'Record cannot claim englishNameStatus="official_verified" from a community source or when no official English release exists.',
    });
  }
  if (card.englishEffectStatus === 'jp_only_verified' && card.effectSource === 'official-en') {
    errors.push({
      code: 'OFFICIAL_EN_LANGUAGE_MISMATCH',
      target,
      message: 'Record with englishEffectStatus="jp_only_verified" cannot claim effectSource="official-en".',
    });
  }

  // Prevent unsupported flavor text or illustrator claims from being marked verified/complete
  if (
    opts.verifiedFlavorText === false &&
    Boolean(card.flavorText?.trim()) &&
    (card.completionStatus === 'complete' || !unavail.has('flavorText'))
  ) {
    errors.push({
      code: 'UNVERIFIED_FLAVOR_TEXT_CLAIMED',
      target,
      message: 'Unverified flavorText cannot be represented as verified/complete without listing "flavorText" in unavailableFields.',
    });
  }
  if (
    opts.verifiedIllustrator === false &&
    Boolean(card.illustrator?.trim()) &&
    (card.completionStatus === 'complete' || !unavail.has('illustrator'))
  ) {
    errors.push({
      code: 'UNVERIFIED_ILLUSTRATOR_CLAIMED',
      target,
      message: 'Unverified illustrator cannot be represented as verified/complete without listing "illustrator" in unavailableFields.',
    });
  }

  // Display fallback integrity: never leave card.name empty
  const primary = resolveDisplayPrimaryName(card);
  if (!primary) {
    errors.push({
      code: 'DISPLAY_NAME_EMPTY',
      target,
      message: 'Both card.name and card.jpName are empty; no display name is available.',
    });
  }

  return { ok: errors.length === 0, errors };
}

// ============================================================================
// 4. Artwork & Verification Honesty Checks
// ============================================================================

export function validateVerificationHonesty(card: BattleSpiritsCard): SafeguardResult {
  const errors: SafeguardIssue[] = [];
  const target = card.id || card.cardNumber || 'unknown';
  const unavail = new Set(card.unavailableFields || []);
  const hasArt = Boolean(card.artworkImage && String(card.artworkImage).trim());

  if ((card.artworkVerified === true || card.artworkStatus === 'verified') && !hasArt) {
    errors.push({
      code: 'ARTWORK_VERIFIED_WITHOUT_IMAGE',
      target,
      message: 'Card marks artworkVerified=true or artworkStatus="verified" but artworkImage is empty.',
    });
  }
  if (card.artworkStatus === 'missing' && unavail.has('artwork') && card.artworkVerified === true) {
    errors.push({
      code: 'ARTWORK_STATUS_CONTRADICTION',
      target,
      message: 'Card simultaneously reports artworkStatus="missing", unavailableFields includes "artwork", and artworkVerified=true.',
    });
  }
  if (unavail.has('flavorText') && Boolean(card.flavorText && String(card.flavorText).trim())) {
    errors.push({
      code: 'FLAVOR_TEXT_STATUS_CONTRADICTION',
      target,
      message: 'Card lists "flavorText" in unavailableFields while populating flavorText.',
    });
  }
  if (unavail.has('illustrator') && Boolean(card.illustrator && String(card.illustrator).trim())) {
    errors.push({
      code: 'ILLUSTRATOR_STATUS_CONTRADICTION',
      target,
      message: 'Card lists "illustrator" in unavailableFields while populating illustrator.',
    });
  }
  if (card.completionStatus === 'complete' && unavail.size > 0) {
    errors.push({
      code: 'COMPLETION_CONTRADICTS_UNAVAILABLE',
      target,
      message: `Card claims completionStatus="complete" while unavailableFields is non-empty: [${[...unavail].join(', ')}].`,
    });
  }

  return { ok: errors.length === 0, errors };
}

// ============================================================================
// 5. Canonical Identity & Reprint Association Validation
// ============================================================================

export interface ReprintAssociationProposal {
  reprintSetCode: string;
  canonicalCardId: string;
  candidateCardIds: string[];
  expectedJpName?: string;
  expectedFace?: 'A' | 'B';
  beforeCard: BattleSpiritsCard;
  afterCard: BattleSpiritsCard;
}

export function validateReprintAssociation(proposal: ReprintAssociationProposal): SafeguardResult {
  const errors: SafeguardIssue[] = [];
  const { beforeCard, afterCard, reprintSetCode } = proposal;
  const setNorm = String(reprintSetCode || '').trim().toUpperCase();
  const target = `${setNorm} -> ${proposal.canonicalCardId}`;

  if (proposal.candidateCardIds.length > 1) {
    errors.push({
      code: 'AMBIGUOUS_REPRINT_MATCH',
      target,
      message: `Multiple candidate canonical records matched (${proposal.candidateCardIds.join(', ')}); stop rather than guessing.`,
    });
  }
  if (afterCard.id !== beforeCard.id) {
    errors.push({
      code: 'CANONICAL_ID_CHANGED',
      target,
      message: `Canonical ID changed from "${beforeCard.id}" to "${afterCard.id}".`,
    });
  }
  if (afterCard.setCode !== beforeCard.setCode) {
    errors.push({
      code: 'CANONICAL_SETCODE_CHANGED',
      target,
      message: `Canonical setCode changed from "${beforeCard.setCode}" to "${afterCard.setCode}".`,
    });
  }
  if (beforeCard.originalSetCode && afterCard.originalSetCode !== beforeCard.originalSetCode) {
    errors.push({
      code: 'ORIGINAL_SETCODE_CHANGED',
      target,
      message: `Existing originalSetCode "${beforeCard.originalSetCode}" changed to "${afterCard.originalSetCode}".`,
    });
  }
  if (proposal.expectedJpName) {
    const normJp = (s: string) => s.replace(/\[/g, '［').replace(/\]/g, '］').trim();
    if (normJp(beforeCard.jpName) !== normJp(proposal.expectedJpName)) {
      errors.push({
        code: 'REPRINT_JP_NAME_MISMATCH',
        target,
        message: `Card jpName "${beforeCard.jpName}" does not match official reprint jpName "${proposal.expectedJpName}".`,
      });
    }
  }
  if (proposal.expectedFace) {
    const cardFaceMatch = String(beforeCard.cardNumber || '').match(/\(([AB])\)$|-([AB])$/i);
    const actualFace = cardFaceMatch ? (cardFaceMatch[1] || cardFaceMatch[2]).toUpperCase() : null;
    if (actualFace !== proposal.expectedFace) {
      errors.push({
        code: 'REPRINT_FACE_MISMATCH',
        target,
        message: `Card "${beforeCard.cardNumber}" does not match expected face "${proposal.expectedFace}".`,
      });
    }
  }

  const assoc = afterCard.associatedSetCodes || [];
  if (!assoc.map((s) => s.toUpperCase()).includes(setNorm)) {
    errors.push({
      code: 'ASSOCIATION_NOT_ADDED',
      target,
      message: `associatedSetCodes [${assoc.join(', ')}] does not include reprint set "${setNorm}".`,
    });
  }
  if (new Set(assoc.map((s) => s.toUpperCase())).size !== assoc.length) {
    errors.push({
      code: 'DUPLICATE_REPRINT_ASSOCIATION',
      target,
      message: `associatedSetCodes contains duplicates: [${assoc.join(', ')}].`,
    });
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Checks catalog-wide structural invariants on associations, duplicate IDs,
 * provenance honesty, and artwork honesty.
 */
export function validateCatalogWideSafeguards(
  cards: readonly BattleSpiritsCard[],
  opts: {
    allowLegacyCompleteWithUnavailable?: boolean;
    /** Narrow historical exception solely for pre-existing PB39 records with illustrator="Poporucha" and unavailableFields including "illustrator". */
    allowLegacyPb39IllustratorUnavailable?: boolean;
  } = {}
): SafeguardResult<{ cardCount: number; uniqueIdCount: number; assocBearingCount: number }> {
  const errors: SafeguardIssue[] = [];
  const seenIds = new Set<string>();
  let assocBearingCount = 0;

  for (const card of cards) {
    if (seenIds.has(card.id)) {
      errors.push({
        code: 'DUPLICATE_CANONICAL_ID',
        target: card.id,
        message: `Duplicate canonical ID "${card.id}" detected in catalog.`,
      });
    }
    seenIds.add(card.id);

    const hasAssoc =
      Boolean(card.originalSetCode) ||
      (Array.isArray(card.associatedSetCodes) && card.associatedSetCodes.length > 0);
    if (hasAssoc) {
      assocBearingCount++;
      if (Array.isArray(card.associatedSetCodes)) {
        const upper = card.associatedSetCodes.map((s) => String(s || '').trim().toUpperCase());
        if (new Set(upper).size !== upper.length) {
          errors.push({
            code: 'DUPLICATE_REPRINT_ASSOCIATION',
            target: card.id,
            message: `Duplicate values in associatedSetCodes: [${card.associatedSetCodes.join(', ')}].`,
          });
        }
      }
    }

    const honesty = validateVerificationHonesty(card);
    for (const err of honesty.errors) {
      if (
        opts.allowLegacyCompleteWithUnavailable &&
        err.code === 'COMPLETION_CONTRADICTS_UNAVAILABLE' &&
        isAuthorizedLegacyCompleteUnavailable(card)
      ) {
        continue;
      }
      if (
        opts.allowLegacyPb39IllustratorUnavailable &&
        err.code === 'ILLUSTRATOR_STATUS_CONTRADICTION' &&
        isAuthorizedLegacyPb39Illustrator(card)
      ) {
        continue;
      }
      errors.push(err);
    }

    if (card.effectSource === 'community-wiki' && card.effectLanguage !== 'en') {
      errors.push({
        code: 'COMMUNITY_LANGUAGE_MISMATCH',
        target: card.id,
        message: `Community-wiki record has effectLanguage="${card.effectLanguage}" instead of "en".`,
      });
    }
    if (card.effectSource === 'official-bandai-jp' && card.effectLanguage && card.effectLanguage !== 'ja') {
      errors.push({
        code: 'OFFICIAL_JP_LANGUAGE_MISMATCH',
        target: card.id,
        message: `Official Bandai JP record has effectLanguage="${card.effectLanguage}" instead of "ja".`,
      });
    }
    if (card.effectSource === 'official-en' && card.effectLanguage && card.effectLanguage !== 'en') {
      errors.push({
        code: 'OFFICIAL_EN_LANGUAGE_MISMATCH',
        target: card.id,
        message: `Official English record has effectLanguage="${card.effectLanguage}" instead of "en".`,
      });
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: { cardCount: cards.length, uniqueIdCount: seenIds.size, assocBearingCount },
  };
}

// ============================================================================
// 6. ProductSet Metadata Validation
// ============================================================================

export type ReleaseDateBasis = 'official-shipment' | 'preorder' | 'unspecified';

const PREORDER_DATE_MARKER_RE = /pre[-\s]?order|予約|受注/i;

export interface ProductSetValidationOptions {
  previousSet?: ProductSet;
  verifiedJpName?: string;
  sourceEvidenceUrl?: string;
  releaseDateBasis?: ReleaseDateBasis;
  isAccessoryOnly?: boolean;
  manifestIsComplete?: boolean;
  manifestCardCount?: number;
  /** Explicitly opt out of required featuredCardId for historical unverified placeholder sets. */
  isLegacyPlaceholder?: boolean;
  /** Force verified-set enforcement even if jpName has not yet been populated. */
  isVerifiedSet?: boolean;
}

export function validateProductSetMetadata(
  set: ProductSet,
  catalogCards: readonly BattleSpiritsCard[],
  opts: ProductSetValidationOptions = {}
): SafeguardResult {
  const errors: SafeguardIssue[] = [];
  const target = set.setCode || 'unknown';
  const nativeCount = catalogCards.filter((c) => c.setCode === set.setCode).length;
  const isVerifiedCardSet =
    !opts.isAccessoryOnly &&
    !opts.isLegacyPlaceholder &&
    (Boolean(opts.isVerifiedSet) || Boolean(opts.verifiedJpName) || Boolean(set.jpName?.trim()) || nativeCount > 0);

  // Accessory-only products must not be treated as card-containing sets
  if (opts.isAccessoryOnly) {
    if (nativeCount > 0 || (set.totalCardsInSet && set.totalCardsInSet > 0)) {
      errors.push({
        code: 'ACCESSORY_SET_HAS_CARDS',
        target,
        message: `Accessory-only product "${set.setCode}" must not contain cards (native=${nativeCount}, totalCardsInSet=${set.totalCardsInSet}).`,
      });
    }
  }

  // featuredCardId must be present and resolve to exactly 1 canonical record for verified card-containing sets
  const featuredId = String(set.featuredCardId || '').trim();
  if (!featuredId) {
    if (isVerifiedCardSet) {
      errors.push({
        code: 'FEATURED_CARD_MISSING',
        target,
        message: `Verified or card-containing ProductSet "${set.setCode}" is missing required featuredCardId.`,
      });
    }
  } else if (!opts.isAccessoryOnly) {
    const matches = catalogCards.filter((c) => c.id === featuredId);
    if (matches.length !== 1) {
      errors.push({
        code: 'FEATURED_CARD_INVALID',
        target,
        message: `featuredCardId "${featuredId}" resolved to ${matches.length} records (expected exactly 1).`,
      });
    }
  }

  // Verified jpName must not be silently omitted
  if (opts.verifiedJpName && (!set.jpName || !set.jpName.trim())) {
    errors.push({
      code: 'VERIFIED_JP_NAME_OMITTED',
      target,
      message: `Verified jpName "${opts.verifiedJpName}" is missing from ProductSet "${set.setCode}".`,
    });
  }

  // Preorder dates must NEVER be stored as official release/shipment dates (new OR existing sets)
  if (
    opts.releaseDateBasis === 'preorder' ||
    (PREORDER_DATE_MARKER_RE.test(String(set.releaseDate || '')) &&
      opts.releaseDateBasis !== 'official-shipment')
  ) {
    errors.push({
      code: 'PREORDER_DATE_USED_AS_RELEASE',
      target,
      message: `Release date "${set.releaseDate}" appears to be a preorder date; use the official release/shipment date instead.`,
    });
  }

  // Release date changes require explicit source evidence & releaseDateBasis
  if (opts.previousSet && opts.previousSet.releaseDate !== set.releaseDate) {
    if (!opts.sourceEvidenceUrl || !opts.sourceEvidenceUrl.trim()) {
      errors.push({
        code: 'RELEASE_DATE_UNVERIFIED',
        target,
        message: `Release date change ("${opts.previousSet.releaseDate}" -> "${set.releaseDate}") requires sourceEvidenceUrl.`,
      });
    }
    if (!opts.releaseDateBasis || opts.releaseDateBasis === 'unspecified') {
      errors.push({
        code: 'RELEASE_DATE_BASIS_REQUIRED',
        target,
        message: `Release date change ("${opts.previousSet.releaseDate}" -> "${set.releaseDate}") must specify releaseDateBasis="official-shipment".`,
      });
    }
  }

  // Never invent or establish new totalCardsInSet from an incomplete manifest
  if (opts.manifestIsComplete === false && set.totalCardsInSet && set.totalCardsInSet > 0) {
    if (!opts.previousSet || opts.previousSet.totalCardsInSet !== set.totalCardsInSet) {
      errors.push({
        code: 'TOTAL_CARDS_INFERRED_FROM_PARTIAL',
        target,
        message: `Cannot set totalCardsInSet=${set.totalCardsInSet} from an incomplete manifest.`,
      });
    }
  }

  // Any metadata correction compared to previousSet requires source evidence
  if (opts.previousSet && JSON.stringify(opts.previousSet) !== JSON.stringify(set)) {
    if (!opts.sourceEvidenceUrl || !opts.sourceEvidenceUrl.trim()) {
      errors.push({
        code: 'METADATA_CORRECTION_UNVERIFIED',
        target,
        message: `ProductSet "${set.setCode}" metadata was modified without sourceEvidenceUrl.`,
      });
    }
  }

  return { ok: errors.length === 0, errors };
}
