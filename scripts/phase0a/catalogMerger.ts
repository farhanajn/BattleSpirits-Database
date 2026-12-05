import fs from 'node:fs';
import path from 'node:path';
import type {
  BattleSpiritsCard,
  CardColor,
  CardType,
  GameFormat,
  ProductSet,
} from '../../src/types/card.ts';
import { BATTLE_SPIRITS_CARDS, PRODUCT_SETS } from '../../src/data/cards.ts';
import {
  areSameCardIdentity,
  buildCompositeCardIdentityKey,
  getCardVersionVariantKey,
  isSyntheticCardNumber,
} from '../../src/utils/cardIdentity.ts';
import {
  evaluateCardCompleteness,
  isPlaceholderArtworkUrl,
  sanitizeEffectsArray,
} from '../../src/utils/cardCompletion.ts';
import {
  normalizeCardColors,
  normalizeCardCost,
  normalizeCardFamilies,
  normalizeCardForCatalog,
  normalizeCardTypes,
} from '../../src/utils/cardFilterNormalization.ts';
import { linkTenseiRebirthPairs } from '../../src/utils/cardRules.ts';
import {
  getManualWikiMapping,
  resolveManualMappingArtworkUrl,
} from '../../src/utils/ManualWikiMapping.ts';
import {
  consolidateCatalogCards,
  normalizeReprintBaseName,
} from '../../src/utils/reprintConsolidation.ts';
import {
  normalizeSetIdentifier,
  synchronizeAndIndexSets,
} from '../../src/utils/setMetadataSync.ts';
import { buildWikiImageUrl } from '../../src/utils/wikiImageClient.ts';
import { compactCardNumber, normalizeCardName, normalizeCardNumber } from '../../src/utils/decklistImport.ts';
import { getImportedCatalogPayload } from '../../server/catalogSyncService.ts';
import { getWikiBanList, getWikiCardDetail } from '../../server/wikiService.ts';
import type {
  AmbiguousEnrichmentRecord,
  BanListSnapshotData,
  CardRestrictionLevel,
  CatalogMergeOutput,
  DuplicateIdRecord,
  FirestoreRawDoc,
  LegacyIdResolutionEntry,
  UnresolvedMetadataRecord,
} from './types.ts';

const VALID_COLORS: CardColor[] = ['Red', 'Purple', 'White', 'Yellow', 'Green', 'Blue'];
const VALID_TYPES: CardType[] = ['Spirit', 'Ultimate', 'Brave', 'Nexus', 'Magic'];
const VALID_FORMATS: GameFormat[] = ['Standard', 'Eternal'];
const VALID_RESTRICTIONS = new Set<CardRestrictionLevel>([
  'Unlimited',
  'Banned',
  'Restricted <1>',
  'Restricted <2>',
  'Restricted <20>',
]);

function normalizeValidFormats(raw: unknown): GameFormat[] {
  const list = Array.isArray(raw)
    ? raw
        .map((f) => String(f || '').trim())
        .filter((f): f is GameFormat => VALID_FORMATS.includes(f as GameFormat))
    : [];
  const unique = Array.from(new Set(list));
  return unique.length > 0 ? unique : ['Eternal'];
}

function normalizeRestrictionValue(raw: unknown): CardRestrictionLevel {
  const s = String(raw || '').trim() as CardRestrictionLevel;
  return VALID_RESTRICTIONS.has(s) ? s : 'Unlimited';
}

function parseTimestampMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw.trim());
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

export function computeCardRichnessScore(card: BattleSpiritsCard): number {
  let score = 0;
  if (card.isWikiLoaded) score += 25;
  if (card.completionStatus === 'complete') score += 30;
  else if (card.completionStatus === 'partial') score += 10;
  const effCount = sanitizeEffectsArray(card.effects).length;
  score += Math.min(20, effCount * 5);
  if (card.effectStatus === 'no_printed_effect') score += 8;
  if (Array.isArray(card.levels) && card.levels.length > 0) score += 8;
  if (card.symbols && Object.keys(card.symbols).length > 0) score += 6;
  if (card.reduction && Object.keys(card.reduction).length > 0) score += 6;
  if (Array.isArray(card.rulings) && card.rulings.length > 0) score += 6;
  if (Array.isArray(card.galleryImages) && card.galleryImages.length > 0) score += 6;
  if (card.flavorText?.trim()) score += 3;
  if (card.illustrator?.trim()) score += 3;
  if (card.wikiUrl?.trim()) score += 3;
  if (
    card.artworkImage?.trim() &&
    !isPlaceholderArtworkUrl(card.artworkImage) &&
    card.artworkStatus !== 'broken' &&
    card.artworkStatus !== 'missing'
  ) {
    score += 20;
    if (card.artworkVerified || card.artworkStatus === 'verified') score += 10;
  }
  return score;
}

export function isCandidateOlderOrIncomplete(
  existing: BattleSpiritsCard,
  candidate: BattleSpiritsCard
): boolean {
  const existingRepairMs = parseTimestampMs(existing.lastRepairedAt);
  const candidateRepairMs = parseTimestampMs(candidate.lastRepairedAt);
  if (existingRepairMs > 0 && candidateRepairMs > 0 && candidateRepairMs < existingRepairMs) {
    return true;
  }
  const existingImportMs = Math.max(
    parseTimestampMs(existing.importedAt),
    parseTimestampMs(existing.createdAt)
  );
  const candidateImportMs = Math.max(
    parseTimestampMs(candidate.importedAt),
    parseTimestampMs(candidate.createdAt)
  );
  const existingScore = computeCardRichnessScore(existing);
  const candidateScore = computeCardRichnessScore(candidate);
  if (candidateScore < existingScore) {
    return true;
  }
  if (
    candidateScore === existingScore &&
    existingImportMs > 0 &&
    candidateImportMs > 0 &&
    candidateImportMs < existingImportMs
  ) {
    return true;
  }
  return false;
}

export function enrichCardPreservingRicherFields(
  authoritative: BattleSpiritsCard,
  enrichment: BattleSpiritsCard
): BattleSpiritsCard {
  const authEffects = sanitizeEffectsArray(authoritative.effects);
  const enrEffects = sanitizeEffectsArray(enrichment.effects);

  const authArtUsable =
    Boolean(authoritative.artworkImage?.trim()) &&
    !isPlaceholderArtworkUrl(authoritative.artworkImage) &&
    authoritative.artworkStatus !== 'broken' &&
    authoritative.artworkStatus !== 'missing';
  const enrArtUsable =
    Boolean(enrichment.artworkImage?.trim()) &&
    !isPlaceholderArtworkUrl(enrichment.artworkImage) &&
    enrichment.artworkStatus !== 'broken' &&
    enrichment.artworkStatus !== 'missing';

  const authColors = normalizeCardColors(authoritative);
  const enrColors = normalizeCardColors(enrichment);
  const finalColors = authColors.length > 0 ? authColors : enrColors;

  const authFamilies = normalizeCardFamilies(authoritative.families);
  const enrFamilies = normalizeCardFamilies(enrichment.families);

  const authCost = normalizeCardCost(authoritative.cost);
  const enrCost = normalizeCardCost(enrichment.cost);
  const finalCost =
    !authoritative.isWikiLoaded &&
    (authCost === null || authCost === 0) &&
    enrichment.isWikiLoaded &&
    enrCost !== null &&
    enrCost > 0
      ? enrCost
      : authCost !== null
      ? authCost
      : enrCost !== null
      ? enrCost
      : Number.NaN;

  const mergedGallery =
    Array.isArray(authoritative.galleryImages) && authoritative.galleryImages.length > 0
      ? authoritative.galleryImages
      : enrichment.galleryImages;

  const merged: BattleSpiritsCard = {
    ...enrichment,
    ...authoritative,
    id: authoritative.id,
    cardNumber: authoritative.cardNumber || enrichment.cardNumber,
    name: authoritative.name || enrichment.name,
    jpName: authoritative.jpName || enrichment.jpName || '',
    color: finalColors[0] || authoritative.color || enrichment.color || 'Red',
    secondaryColor: finalColors.length >= 2 ? finalColors[1] : undefined,
    colors: finalColors.length > 0 ? finalColors : authoritative.colors || enrichment.colors,
    type:
      normalizeCardTypes(authoritative)[0] ||
      normalizeCardTypes(enrichment)[0] ||
      authoritative.type ||
      enrichment.type ||
      'Spirit',
    subtypeLabel: authoritative.subtypeLabel || enrichment.subtypeLabel,
    rarity: authoritative.rarity || enrichment.rarity || 'C',
    setCode:
      authoritative.setCode && authoritative.setCode !== 'WIKI'
        ? authoritative.setCode
        : enrichment.setCode || authoritative.setCode,
    setName:
      authoritative.setName && authoritative.setName !== 'Wiki Set'
        ? authoritative.setName
        : enrichment.setName || authoritative.setName,
    formats:
      Array.isArray(authoritative.formats) && authoritative.formats.length > 0
        ? authoritative.formats
        : normalizeValidFormats(enrichment.formats),
    blockIcon:
      authoritative.blockIcon && authoritative.blockIcon !== 'Wiki'
        ? authoritative.blockIcon
        : enrichment.blockIcon || authoritative.blockIcon,
    cost: finalCost,
    families: authFamilies.length > 0 ? authFamilies : enrFamilies,
    levels:
      Array.isArray(authoritative.levels) && authoritative.levels.length > 0
        ? authoritative.levels
        : enrichment.levels,
    braveBonusBp: authoritative.braveBonusBp ?? enrichment.braveBonusBp,
    braveCondition: authoritative.braveCondition || enrichment.braveCondition,
    summonCondition: authoritative.summonCondition || enrichment.summonCondition,
    reduction:
      authoritative.reduction && Object.keys(authoritative.reduction).length > 0
        ? authoritative.reduction
        : enrichment.reduction || {},
    symbols:
      authoritative.symbols && Object.keys(authoritative.symbols).length > 0
        ? authoritative.symbols
        : enrichment.symbols || {},
    effects: authEffects.length > 0 ? authEffects : enrEffects,
    keywords:
      Array.isArray(authoritative.keywords) && authoritative.keywords.length > 0
        ? authoritative.keywords
        : enrichment.keywords || [],
    flavorText: authoritative.flavorText?.trim()
      ? authoritative.flavorText
      : enrichment.flavorText || '',
    illustrator: authoritative.illustrator?.trim()
      ? authoritative.illustrator
      : enrichment.illustrator || '',
    artworkImage: authArtUsable
      ? authoritative.artworkImage
      : enrArtUsable
      ? enrichment.artworkImage
      : authoritative.artworkImage || enrichment.artworkImage || '',
    galleryImages: mergedGallery,
    wikiTitle: authoritative.wikiTitle || enrichment.wikiTitle,
    wikiUrl: authoritative.wikiUrl?.trim() ? authoritative.wikiUrl : enrichment.wikiUrl || '',
    jpEffect: authoritative.jpEffect || enrichment.jpEffect,
    jpEffects:
      Array.isArray(authoritative.jpEffects) && authoritative.jpEffects.length > 0
        ? authoritative.jpEffects
        : enrichment.jpEffects,
    rulings:
      Array.isArray(authoritative.rulings) && authoritative.rulings.length > 0
        ? authoritative.rulings
        : enrichment.rulings || [],
    aliases:
      Array.isArray(authoritative.aliases) && authoritative.aliases.length > 0
        ? authoritative.aliases
        : enrichment.aliases,
    altNames:
      Array.isArray(authoritative.altNames) && authoritative.altNames.length > 0
        ? authoritative.altNames
        : enrichment.altNames,
    isWikiLoaded: Boolean(authoritative.isWikiLoaded || enrichment.isWikiLoaded),
    effectStatus:
      authEffects.length > 0 || enrEffects.length > 0
        ? 'verified'
        : authoritative.effectStatus === 'no_printed_effect' ||
          enrichment.effectStatus === 'no_printed_effect'
        ? 'no_printed_effect'
        : authoritative.effectStatus ?? enrichment.effectStatus,
  };

  return normalizeCardForCatalog(merged);
}

export function decodeFirestoreCatalogSet(doc: FirestoreRawDoc): ProductSet {
  const data = doc.data;
  const colors = Array.isArray(data.colors)
    ? (data.colors.filter((c): c is CardColor => VALID_COLORS.includes(c as CardColor)))
    : [];
  return {
    setCode: String(data.setCode || doc.docId),
    wikiTitle: data.wikiTitle ? String(data.wikiTitle) : undefined,
    category: data.category ? (String(data.category) as ProductSet['category']) : 'Supplementary',
    name: String(data.name || data.setCode || doc.docId),
    jpName: String(data.jpName || ''),
    productType: String(data.productType || 'Supplementary Set') as ProductSet['productType'],
    releaseDate: String(data.releaseDate || ''),
    formats: normalizeValidFormats(data.formats),
    blockLabel: String(data.blockLabel || 'Wiki'),
    tagline: String(data.tagline || ''),
    featuredCardId: String(data.featuredCardId || ''),
    colors,
    totalCardsInSet: Number(data.totalCardsInSet || 0),
    wikiUrl: String(data.wikiUrl || ''),
    isNumberOnly: Boolean(data.isNumberOnly),
  };
}

export function decodeFirestoreCatalogCard(doc: FirestoreRawDoc): {
  card: BattleSpiritsCard;
  hadPayloadJson: boolean;
  payloadJsonEmptyOrTruncated: boolean;
} {
  const data = doc.data;
  const rawPayload = typeof data.payloadJson === 'string' ? data.payloadJson.trim() : '';
  const createdAt = data.createdAt || doc.createTime;
  const importedAt = data.importedAt || data.updatedAt || doc.updateTime;

  if (rawPayload) {
    try {
      const parsed = JSON.parse(rawPayload) as BattleSpiritsCard;
      if (parsed && parsed.id && parsed.name) {
        const normalized = normalizeCardForCatalog({
          ...parsed,
          id: String(parsed.id || data.id || doc.docId),
          createdAt: parsed.createdAt || (createdAt ? String(createdAt) : undefined),
          importedAt: parsed.importedAt || (importedAt ? String(importedAt) : undefined),
        });
        const truncated =
          sanitizeEffectsArray(normalized.effects).length === 0 &&
          normalized.effectStatus !== 'no_printed_effect' &&
          !normalized.isWikiLoaded;
        return {
          card: normalized,
          hadPayloadJson: true,
          payloadJsonEmptyOrTruncated: truncated,
        };
      }
    } catch {
      // fall through to summary-field reconstruction
    }
  }

  const parsedColors = normalizeCardColors({
    color: data.color ? (String(data.color) as CardColor) : undefined,
    secondaryColor: data.secondaryColor ? (String(data.secondaryColor) as CardColor) : undefined,
    colors: Array.isArray(data.colors) ? (data.colors as CardColor[]) : undefined,
  });
  const parsedTypes = normalizeCardTypes({
    type: data.type ? (String(data.type) as CardType) : undefined,
    subtypeLabel: data.subtypeLabel ? String(data.subtypeLabel) : undefined,
  });
  const parsedCost = normalizeCardCost(data.cost);
  const rawSourceTag = typeof data.sourceTag === 'string' ? data.sourceTag.trim() : '';
  const summaryCard = normalizeCardForCatalog({
    id: String(data.id || doc.docId),
    cardNumber: String(data.cardNumber || doc.docId),
    name: String(data.name || doc.docId),
    jpName: String(data.jpName || ''),
    color: parsedColors[0] || 'Red',
    ...(parsedColors[1] ? { secondaryColor: parsedColors[1] } : {}),
    ...(parsedColors.length > 0 ? { colors: parsedColors } : {}),
    type: parsedTypes[0] || 'Spirit',
    subtypeLabel: data.subtypeLabel ? String(data.subtypeLabel) : undefined,
    rarity: String(data.rarity || 'C') as BattleSpiritsCard['rarity'],
    setCode: String(data.setCode || 'WIKI'),
    setName: String(data.setName || data.setCode || 'Wiki Set'),
    formats: normalizeValidFormats(data.formats),
    blockIcon: String(data.blockIcon || 'Wiki'),
    restriction: normalizeRestrictionValue(data.restriction),
    isRevival: Boolean(data.isRevival),
    isToken: Boolean(data.isToken),
    cost: parsedCost !== null ? parsedCost : Number.NaN,
    reduction: {},
    symbols: {},
    families: normalizeCardFamilies(data.families),
    effects: [],
    keywords: Array.isArray(data.keywords)
      ? data.keywords.map((k) => String(k || '').trim()).filter(Boolean)
      : [],
    flavorText: '',
    illustrator: '',
    artworkImage: '',
    artVariant: 'dragon',
    wikiTitle: rawSourceTag && rawSourceTag !== 'wiki-sync' ? rawSourceTag : undefined,
    wikiUrl: '',
    isWikiLoaded: false,
    createdAt: createdAt ? String(createdAt) : undefined,
    importedAt: importedAt ? String(importedAt) : undefined,
    rulings: [],
  });

  return {
    card: summaryCard,
    hadPayloadJson: false,
    payloadJsonEmptyOrTruncated: true,
  };
}

function finalizeCardNormalizationAndArtwork(
  card: BattleSpiritsCard,
  banList: BanListSnapshotData
): BattleSpiritsCard {
  const c: BattleSpiritsCard = { ...card };

  const manualMapping = getManualWikiMapping(c);
  const manualArtworkUrl = manualMapping
    ? resolveManualMappingArtworkUrl(c, manualMapping)
    : null;

  if (manualMapping && manualArtworkUrl) {
    if (manualMapping.wikiTitle) {
      c.wikiTitle = manualMapping.wikiTitle;
    }
    c.artworkImage = manualArtworkUrl;
    c.artworkVerified = true;
    c.artworkStatus = 'verified';
    if (Array.isArray(c.galleryImages) && c.galleryImages.length > 0) {
      const rest = c.galleryImages
        .map((g) => ({ ...g, url: buildWikiImageUrl(c, g.url) }))
        .filter((g) => g.url && g.url !== manualArtworkUrl);
      c.galleryImages = [
        {
          url: manualArtworkUrl,
          caption: manualMapping.notes || `${c.cardNumber} — Verified Artwork`,
        },
        ...rest,
      ];
    }
  } else {
    c.artworkImage = c.artworkImage ? buildWikiImageUrl(c, c.artworkImage) : '';
    if (Array.isArray(c.galleryImages) && c.galleryImages.length > 0) {
      c.galleryImages = c.galleryImages
        .map((g) => ({ ...g, url: g.url ? buildWikiImageUrl(c, g.url) : '' }))
        .filter((g) => Boolean(g.url));
    }
  }

  // Ban list resolution
  const normCode = normalizeCardNumber(c.cardNumber || '');
  const compactCode = compactCardNumber(c.cardNumber || '');
  const nameKey = normalizeCardName(c.name || '').replace(/\s*\(revival\)\s*$/i, '');
  let restriction: CardRestrictionLevel = normalizeRestrictionValue(c.restriction);
  if (normCode && banList.byCardNumber[normCode]) {
    restriction = banList.byCardNumber[normCode];
  } else if (compactCode && banList.byCardNumber[compactCode]) {
    restriction = banList.byCardNumber[compactCode];
  } else if (nameKey) {
    const verKey = `${nameKey}|${c.isRevival ? 'rv' : 'orig'}`;
    if (banList.byName[verKey]) restriction = banList.byName[verKey];
    else if (banList.byName[nameKey]) restriction = banList.byName[nameKey];
  }
  c.restriction = restriction;

  const evalComp = evaluateCardCompleteness(c, {
    hasNoPrintedEffectCategory: c.effectStatus === 'no_printed_effect',
  });
  c.artworkVerified = evalComp.artworkVerified;
  c.artworkStatus = evalComp.artworkStatus;
  c.effectVerified = evalComp.effectVerified;
  c.effectStatus = evalComp.effectStatus;
  c.metadataVerified = evalComp.metadataVerified;
  c.metadataStatus = evalComp.metadataStatus;
  c.completionStatus = evalComp.completionStatus;
  c.unavailableFields = evalComp.unavailableFields;
  c.failedFields = evalComp.failedFields;
  c.needsManualReview = evalComp.needsManualReview;

  return c;
}

function buildEnrichmentLookup(cards: BattleSpiritsCard[]): {
  byId: Map<string, BattleSpiritsCard[]>;
  byCompKey: Map<string, BattleSpiritsCard[]>;
  byNumSetVer: Map<string, BattleSpiritsCard[]>;
} {
  const byId = new Map<string, BattleSpiritsCard[]>();
  const byCompKey = new Map<string, BattleSpiritsCard[]>();
  const byNumSetVer = new Map<string, BattleSpiritsCard[]>();

  const pushMap = (m: Map<string, BattleSpiritsCard[]>, k: string, card: BattleSpiritsCard) => {
    if (!k) return;
    const arr = m.get(k);
    if (arr) arr.push(card);
    else m.set(k, [card]);
  };

  for (const raw of cards) {
    if (!raw || !raw.id) continue;
    const c = normalizeCardForCatalog(raw);
    pushMap(byId, c.id, c);
    pushMap(byCompKey, buildCompositeCardIdentityKey(c), c);

    const compactNum = compactCardNumber(c.cardNumber || '');
    const normSet = normalizeSetIdentifier(c.setCode || '');
    const ver = getCardVersionVariantKey(c);
    if (!isSyntheticCardNumber(normalizeCardNumber(c.cardNumber || '')) && compactNum && normSet) {
      pushMap(byNumSetVer, `${compactNum}|${normSet}|${ver}`, c);
    }
  }

  return { byId, byCompKey, byNumSetVer };
}

function findVerifiedEnrichmentCandidate(
  target: BattleSpiritsCard,
  lookup: ReturnType<typeof buildEnrichmentLookup>,
  sourceLabel: string,
  ambiguousOut: AmbiguousEnrichmentRecord[]
): BattleSpiritsCard | null {
  const isStrictIdentityCompatible = (cand: BattleSpiritsCard): boolean =>
    areSameCardIdentity(target, cand) &&
    (normalizeReprintBaseName(target.name) === normalizeReprintBaseName(cand.name) ||
      (target.type === cand.type && target.cost === cand.cost));

  const idHits = lookup.byId.get(target.id) || [];
  for (const cand of idHits) {
    if (isStrictIdentityCompatible(cand)) {
      return cand;
    }
    ambiguousOut.push({
      cardId: target.id,
      candidateSource: sourceLabel,
      candidateId: cand.id,
      reason: `Same id "${target.id}" failed strict card identity verification (${target.cardNumber}/${target.name} vs ${cand.cardNumber}/${cand.name})`,
    });
  }

  const compKey = buildCompositeCardIdentityKey(target);
  const compHits = (lookup.byCompKey.get(compKey) || []).filter(isStrictIdentityCompatible);
  if (compHits.length === 1) return compHits[0];
  if (compHits.length > 1) {
    ambiguousOut.push({
      cardId: target.id,
      candidateSource: sourceLabel,
      candidateId: compHits.map((c) => c.id).join(','),
      reason: `Multiple enrichment candidates matched composite identity key "${compKey}"`,
    });
    return null;
  }

  const compactNum = compactCardNumber(target.cardNumber || '');
  const normSet = normalizeSetIdentifier(target.setCode || '');
  const ver = getCardVersionVariantKey(target);
  if (!isSyntheticCardNumber(normalizeCardNumber(target.cardNumber || '')) && compactNum && normSet) {
    const numHits = (lookup.byNumSetVer.get(`${compactNum}|${normSet}|${ver}`) || []).filter(
      isStrictIdentityCompatible
    );
    if (numHits.length === 1) return numHits[0];
    if (numHits.length > 1) {
      ambiguousOut.push({
        cardId: target.id,
        candidateSource: sourceLabel,
        candidateId: numHits.map((c) => c.id).join(','),
        reason: `Multiple enrichment candidates matched set+number "${compactNum}|${normSet}|${ver}"`,
      });
    }
  }

  return null;
}

export async function mergeAndRecoverCatalog(options: {
  rootDir: string;
  cacheDir: string;
  authoritativeMode: 'firestore_authoritative' | 'local_baseline_fallback_firestore_unavailable';
  firestoreSets: FirestoreRawDoc[];
  firestoreCards: FirestoreRawDoc[];
  wikiRecoveryConcurrency: number;
  maxWikiRecoveryCards: number;
  banListOverride?: BanListSnapshotData;
}): Promise<CatalogMergeOutput> {
  const publicCardsPath = path.resolve(options.rootDir, 'public/cards.json');
  const publicPayload = JSON.parse(fs.readFileSync(publicCardsPath, 'utf8')) as {
    sets?: ProductSet[];
    cards?: BattleSpiritsCard[];
    banList?: BanListSnapshotData;
  };
  const publicCards = Array.isArray(publicPayload.cards) ? publicPayload.cards : [];
  const publicSets = Array.isArray(publicPayload.sets) ? publicPayload.sets : [];

  const runtimePayload = getImportedCatalogPayload();
  const runtimeCards = Array.isArray(runtimePayload.cards) ? runtimePayload.cards : [];
  const runtimeSets = Array.isArray(runtimePayload.sets) ? runtimePayload.sets : [];

  // Load merged BanList (public/cards.json seed + live Wiki BanList when reachable)
  let liveBanList: BanListSnapshotData | null = null;
  if (options.banListOverride) {
    liveBanList = options.banListOverride;
  } else {
    try {
      liveBanList = await getWikiBanList();
    } catch {
      liveBanList = null;
    }
  }
  const combinedBanList: BanListSnapshotData = {
    effectiveDate:
      liveBanList?.effectiveDate ||
      publicPayload.banList?.effectiveDate ||
      'Official Ban/Limit List',
    byCardNumber: {
      ...(publicPayload.banList?.byCardNumber || {}),
      ...(liveBanList?.byCardNumber || {}),
    },
    byName: {
      ...(publicPayload.banList?.byName || {}),
      ...(liveBanList?.byName || {}),
    },
  };

  // Build enrichment lookup tables (strictly separated so we never pull unpublished cards unless in baseline fallback mode)
  const runtimeLookup = buildEnrichmentLookup(runtimeCards);
  const publicLookup = buildEnrichmentLookup(publicCards);
  const bundledLookup = buildEnrichmentLookup(BATTLE_SPIRITS_CARDS);

  const duplicateIds: DuplicateIdRecord[] = [];
  const ambiguousEnrichmentRecords: AmbiguousEnrichmentRecord[] = [];
  const unresolvedMetadataRecords: UnresolvedMetadataRecord[] = [];

  let missingOrEmptyPayloadJsonCount = 0;
  let truncatedPayloadJsonCount = 0;
  let enrichedFromLocalCount = 0;
  let hydratedFromWikiCount = 0;
  let skippedIncompleteLocalOverwriteCount = 0;

  interface WorkingEntry {
    card: BattleSpiritsCard;
    hadPayloadJson: boolean;
    payloadJsonEmptyOrTruncated: boolean;
  }

  const workingById = new Map<string, WorkingEntry>();

  if (options.authoritativeMode === 'firestore_authoritative') {
    for (const fsDoc of options.firestoreCards) {
      const decoded = decodeFirestoreCatalogCard(fsDoc);
      if (!decoded.hadPayloadJson) missingOrEmptyPayloadJsonCount++;
      else if (decoded.payloadJsonEmptyOrTruncated) truncatedPayloadJsonCount++;

      const existing = workingById.get(decoded.card.id);
      if (existing) {
        const useIncoming = !isCandidateOlderOrIncomplete(existing.card, decoded.card);
        duplicateIds.push({
          id: decoded.card.id,
          sources: ['firestore_catalogCards'],
          resolution: useIncoming
            ? 'kept_richer_or_newer_firestore_record'
            : 'retained_existing_richer_firestore_record',
        });
        if (!useIncoming) continue;
      }

      workingById.set(decoded.card.id, {
        card: decoded.card,
        hadPayloadJson: decoded.hadPayloadJson,
        payloadJsonEmptyOrTruncated: decoded.payloadJsonEmptyOrTruncated,
      });
    }
  } else {
    // Firestore unreachable/quota-exhausted baseline fallback: combine local authoritative baseline without duplicating
    const baselineSeed: Array<{ source: string; cards: BattleSpiritsCard[] }> = [
      { source: 'runtime_catalog', cards: runtimeCards },
      { source: 'public_cards_json', cards: publicCards },
      { source: 'bundled_cards', cards: BATTLE_SPIRITS_CARDS },
    ];
    for (const bucket of baselineSeed) {
      for (const raw of bucket.cards) {
        const norm = normalizeCardForCatalog(raw);
        const existing = workingById.get(norm.id);
        if (!existing) {
          workingById.set(norm.id, {
            card: norm,
            hadPayloadJson: true,
            payloadJsonEmptyOrTruncated: false,
          });
        } else {
          if (isCandidateOlderOrIncomplete(existing.card, norm)) {
            skippedIncompleteLocalOverwriteCount++;
            // Only fill missing subfields without downgrading richer fields
            workingById.set(norm.id, {
              ...existing,
              card: enrichCardPreservingRicherFields(existing.card, norm),
            });
          } else {
            workingById.set(norm.id, {
              ...existing,
              card: enrichCardPreservingRicherFields(norm, existing.card),
            });
          }
        }
      }
    }
  }

  // Enrich authoritative records from runtime -> public/cards.json -> bundled (strict identity verification + anti-downgrade)
  const enrichmentLayers: Array<{
    name: string;
    lookup: ReturnType<typeof buildEnrichmentLookup>;
  }> = [
    { name: 'runtime_catalog', lookup: runtimeLookup },
    { name: 'public_cards_json', lookup: publicLookup },
    { name: 'bundled_cards', lookup: bundledLookup },
  ];

  for (const [cardId, entry] of workingById.entries()) {
    let current = entry.card;
    for (const layer of enrichmentLayers) {
      const candidate = findVerifiedEnrichmentCandidate(
        current,
        layer.lookup,
        layer.name,
        ambiguousEnrichmentRecords
      );
      if (!candidate) continue;

      if (isCandidateOlderOrIncomplete(current, candidate)) {
        skippedIncompleteLocalOverwriteCount++;
      }

      const beforeScore = computeCardRichnessScore(current);
      const enriched = enrichCardPreservingRicherFields(current, candidate);
      const afterScore = computeCardRichnessScore(enriched);
      if (afterScore > beforeScore) {
        enrichedFromLocalCount++;
      }
      current = enriched;
    }
    entry.card = current;
    workingById.set(cardId, entry);
  }

  // Bounded Wiki hydration recovery for cards missing payloadJson or incomplete metadata/artwork
  const wikiCachePath = path.join(options.cacheDir, 'wiki-recovery-cache.json');
  let wikiCache: Record<string, { card?: BattleSpiritsCard; error?: string; fetchedAt: string }> = {};
  if (fs.existsSync(wikiCachePath)) {
    try {
      wikiCache = JSON.parse(fs.readFileSync(wikiCachePath, 'utf8'));
    } catch {
      wikiCache = {};
    }
  }

  const needsRecoveryEntries = Array.from(workingById.values()).filter((entry) => {
    const evalRes = evaluateCardCompleteness(entry.card, {
      hasNoPrintedEffectCategory: entry.card.effectStatus === 'no_printed_effect',
    });
    const hasMissingFields =
      evalRes.completionStatus !== 'complete' ||
      !entry.card.artworkImage ||
      isPlaceholderArtworkUrl(entry.card.artworkImage);
    return entry.payloadJsonEmptyOrTruncated || hasMissingFields;
  });

  const recoverySlice =
    options.maxWikiRecoveryCards >= 0
      ? needsRecoveryEntries.slice(0, options.maxWikiRecoveryCards)
      : needsRecoveryEntries;

  let cacheDirty = false;
  let recoveryIdx = 0;
  const concurrency = Math.max(1, options.wikiRecoveryConcurrency);

  const runRecoveryWorker = async () => {
    while (true) {
      const idx = recoveryIdx++;
      if (idx >= recoverySlice.length) break;
      const entry = recoverySlice[idx];
      const target = entry.card;
      const title = (target.wikiTitle || target.name || '').trim();
      if (!title) continue;

      let cached = wikiCache[target.id];
      if (!cached) {
        try {
          const hydrated = await getWikiCardDetail(title, {
            name: target.name,
            cardNumber: target.cardNumber,
            setCode: target.setCode,
            setName: target.setName,
            isRevival: target.isRevival,
          });
          cached = {
            card: hydrated,
            fetchedAt: new Date().toISOString(),
          };
        } catch (err) {
          cached = {
            error: err instanceof Error ? err.message : String(err),
            fetchedAt: new Date().toISOString(),
          };
        }
        wikiCache[target.id] = cached;
        cacheDirty = true;
      }

      if (cached.card) {
        const candidateNorm = normalizeCardForCatalog({
          ...cached.card,
          id: target.id,
        });
        if (areSameCardIdentity(target, candidateNorm)) {
          const beforeScore = computeCardRichnessScore(target);
          const enriched = enrichCardPreservingRicherFields(target, candidateNorm);
          if (computeCardRichnessScore(enriched) > beforeScore) {
            entry.card = enriched;
            hydratedFromWikiCount++;
          }
        } else {
          ambiguousEnrichmentRecords.push({
            cardId: target.id,
            candidateSource: 'wiki_recovery',
            candidateId: candidateNorm.cardNumber || candidateNorm.name,
            reason: `Hydrated Wiki page "${title}" did not match card identity (${target.cardNumber}/${target.name} vs ${candidateNorm.cardNumber}/${candidateNorm.name})`,
          });
        }
      }
    }
  };

  if (recoverySlice.length > 0 && options.maxWikiRecoveryCards !== 0) {
    await Promise.all(
      Array.from({ length: Math.min(concurrency, recoverySlice.length) }, () => runRecoveryWorker())
    );
    if (cacheDirty) {
      fs.mkdirSync(path.dirname(wikiCachePath), { recursive: true });
      fs.writeFileSync(wikiCachePath, JSON.stringify(wikiCache, null, 2), 'utf8');
    }
  }

  // Finalize all exported cards (never omitting incomplete cards!)
  const finalizedCards: BattleSpiritsCard[] = [];
  const incompleteMetadataCardIds: string[] = [];
  const missingArtworkCardIds: string[] = [];

  for (const entry of workingById.values()) {
    const finalized = finalizeCardNormalizationAndArtwork(entry.card, combinedBanList);
    finalizedCards.push(finalized);

    const hasArtwork =
      Boolean(finalized.artworkImage?.trim()) &&
      !isPlaceholderArtworkUrl(finalized.artworkImage) &&
      finalized.artworkStatus !== 'missing' &&
      finalized.artworkStatus !== 'broken' &&
      finalized.artworkStatus !== 'unavailable';

    if (!hasArtwork) {
      missingArtworkCardIds.push(finalized.id);
    }

    if (finalized.completionStatus !== 'complete') {
      incompleteMetadataCardIds.push(finalized.id);
      const missingFields: string[] = [];
      if (!hasArtwork) missingFields.push('artwork');
      if (!finalized.effectVerified) missingFields.push('effects');
      if (!finalized.metadataVerified) missingFields.push('metadata');

      const cachedWiki = wikiCache[finalized.id];
      unresolvedMetadataRecords.push({
        id: finalized.id,
        cardNumber: finalized.cardNumber,
        name: finalized.name,
        setCode: finalized.setCode,
        reason: `completionStatus=${finalized.completionStatus}`,
        missingFields,
        hadPayloadJson: entry.hadPayloadJson,
        payloadJsonEmptyOrTruncated: entry.payloadJsonEmptyOrTruncated,
        wikiHydrationAttempted: Boolean(cachedWiki),
        wikiHydrationError: cachedWiki?.error,
      });
    }
  }

  // Deterministic card ordering
  finalizedCards.sort((a, b) => a.id.localeCompare(b.id));

  // Merge Product Sets (Firestore published sets if authoritative + local/runtime sets to index card sets)
  const decodedFsSets = options.firestoreSets.map(decodeFirestoreCatalogSet);
  const syncedSetsResult = synchronizeAndIndexSets(
    options.authoritativeMode === 'firestore_authoritative'
      ? [decodedFsSets, runtimeSets, publicSets, PRODUCT_SETS]
      : [PRODUCT_SETS, publicSets, runtimeSets],
    finalizedCards
  );
  const exportedSets = syncedSetsResult.sets;

  // Check orphan set codes (cards whose normalized setCode isn't in exportedSets)
  const setCodesInDirectory = new Set<string>();
  for (const s of exportedSets) {
    setCodesInDirectory.add(s.setCode.toUpperCase());
    setCodesInDirectory.add(normalizeSetIdentifier(s.setCode));
  }
  const orphanSetMap = new Map<string, string[]>();
  for (const c of finalizedCards) {
    const rawSet = (c.setCode || '').trim().toUpperCase();
    const normSet = normalizeSetIdentifier(c.setCode || '');
    if (!setCodesInDirectory.has(rawSet) && !setCodesInDirectory.has(normSet)) {
      const key = rawSet || 'UNSET';
      const arr = orphanSetMap.get(key) || [];
      arr.push(c.id);
      orphanSetMap.set(key, arr);
    }
  }
  const orphanSetCodes = Array.from(orphanSetMap.entries()).map(([setCode, cardIds]) => ({
    setCode,
    cardIds,
  }));

  // Verify legacy public/cards.json & bundled card IDs remain resolvable
  const exportedLookup = buildEnrichmentLookup(finalizedCards);
  const legacyIdResolutions: LegacyIdResolutionEntry[] = [];

  const checkLegacyList = (
    cards: BattleSpiritsCard[],
    source: LegacyIdResolutionEntry['source']
  ) => {
    for (const c of cards) {
      if (workingById.has(c.id)) {
        legacyIdResolutions.push({
          legacyId: c.id,
          source,
          resolved: true,
          resolvedCardId: c.id,
          matchType: 'exact_id',
        });
        continue;
      }
      const identityMatch = findVerifiedEnrichmentCandidate(
        normalizeCardForCatalog(c),
        exportedLookup,
        `legacy_${source}`,
        ambiguousEnrichmentRecords
      );
      if (identityMatch) {
        legacyIdResolutions.push({
          legacyId: c.id,
          source,
          resolved: true,
          resolvedCardId: identityMatch.id,
          matchType: 'verified_identity_alias',
        });
      } else {
        legacyIdResolutions.push({
          legacyId: c.id,
          source,
          resolved: false,
          reason: `Card ID "${c.id}" (${c.cardNumber} · ${c.name}) not found in exported catalog`,
        });
      }
    }
  };

  checkLegacyList(publicCards, 'public_cards_json');
  checkLegacyList(BATTLE_SPIRITS_CARDS, 'bundled_cards');

  // Consolidate reprints & link Tensei/Rebirth Side A/B pairs (never forcing uncertain groups!)
  const consolidated = consolidateCatalogCards(finalizedCards, exportedSets);
  const tensei = linkTenseiRebirthPairs(finalizedCards);

  const reprintCardMetaById: CatalogMergeOutput['reprintCardMetaById'] = {};
  for (const [memberId, group] of Object.entries(consolidated.groupByMemberId)) {
    const side = tensei.sideByCardId[memberId];
    const pair = tensei.pairByCardId[memberId];
    reprintCardMetaById[memberId] = {
      canonicalGroupId: group.canonicalId,
      ...(pair ? { tenseiPairKey: pair.pairKey } : {}),
      ...(side ? { tenseiSide: side } : {}),
    };
  }

  const publicTotal = publicCards.length;
  const publicResolvable = legacyIdResolutions.filter(
    (r) => r.source === 'public_cards_json' && r.resolved
  ).length;
  const bundledTotal = BATTLE_SPIRITS_CARDS.length;
  const bundledResolvable = legacyIdResolutions.filter(
    (r) => r.source === 'bundled_cards' && r.resolved
  ).length;

  return {
    cards: finalizedCards,
    sets: exportedSets,
    banList: combinedBanList,
    stats: {
      firestorePublishedCardsInput: options.firestoreCards.length,
      firestorePublishedSetsInput: options.firestoreSets.length,
      missingOrEmptyPayloadJsonCount,
      truncatedPayloadJsonCount,
      enrichedFromLocalCount,
      hydratedFromWikiCount,
      skippedIncompleteLocalOverwriteCount,
      totalExportedCards: finalizedCards.length,
      uniqueSetsCount: exportedSets.length,
      duplicateIdsCount: duplicateIds.length,
      orphanSetCodesCount: orphanSetCodes.length,
      incompleteMetadataCount: incompleteMetadataCardIds.length,
      missingArtworkCardCount: missingArtworkCardIds.length,
      unresolvedMetadataCount: unresolvedMetadataRecords.length,
      ambiguousEnrichmentCount: ambiguousEnrichmentRecords.length,
      reprintConfirmedGroupCount: consolidated.stats.confirmedGroupCount,
      reprintUncertainGroupCount: consolidated.stats.uncertainGroupCount,
      tenseiConfirmedPairCount: tensei.stats.confirmedPairCount,
      tenseiUncertainCandidateCount: tensei.stats.uncertainCandidateCount,
      publicCardsJsonTotalIds: publicTotal,
      publicCardsJsonResolvableIds: publicResolvable,
      bundledCardsTotalIds: bundledTotal,
      bundledCardsResolvableIds: bundledResolvable,
    },
    duplicateIds,
    orphanSetCodes,
    incompleteMetadataCardIds,
    missingArtworkCardIds,
    unresolvedMetadataRecords,
    ambiguousEnrichmentRecords,
    legacyIdResolutions,
    uncertainReprintGroups: consolidated.uncertainGroups.map((g) => ({
      groupKey: g.groupKey,
      name: g.name,
      reasons: g.reasons,
      cardIds: g.cards.map((c) => c.id),
    })),
    unresolvedTenseiCandidates: tensei.uncertainCandidates.map((u) => ({
      pairKey: u.pairKey,
      baseCardNumber: u.baseCardNumber,
      setCode: u.setCode,
      isRevival: u.isRevival,
      reason: u.reason,
      sideACardIds: u.sideACandidates.map((c) => c.id),
      sideBCardIds: u.sideBCandidates.map((c) => c.id),
    })),
    reprintCardMetaById,
  };
}
