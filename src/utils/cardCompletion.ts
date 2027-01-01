import type {
  BattleSpiritsCard,
  CardArtworkStatus,
  CardCompletionStatus,
  CardEffectStatus,
  CardMetadataStatus,
} from '../types/card.ts';
import {
  isDisallowedArtworkFileName,
  parseArtworkTarget,
} from './ManualWikiMapping.ts';

export const SENTINEL_EFFECT_PATTERNS: RegExp[] = [
  /^no english effect text listed on this card\.?$/i,
  /^no effect text recorded for this card\.?$/i,
  /^no english effect text available\.?$/i,
  /^no effect text\.?$/i,
  /^[-–—]+$/,
  /^(?:none|n\/a|tbd|unknown)$/i,
];

export function isSentinelEffectText(raw?: string | null): boolean {
  const clean = (raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return true;
  return SENTINEL_EFFECT_PATTERNS.some((re) => re.test(clean));
}

export function sanitizeEffectsArray(
  effects?: Array<{ timing?: string; text?: string }> | null
): Array<{ timing: string; text: string }> {
  if (!Array.isArray(effects) || effects.length === 0) return [];
  const cleaned: Array<{ timing: string; text: string }> = [];
  for (const eff of effects) {
    const text = (eff?.text || '').trim();
    if (!text || isSentinelEffectText(text)) continue;
    cleaned.push({
      timing: (eff?.timing || 'Effect').trim() || 'Effect',
      text,
    });
  }
  return cleaned;
}

export function hasMeaningfulEffects(
  effects?: Array<{ timing?: string; text?: string }> | null
): boolean {
  return sanitizeEffectsArray(effects).length > 0;
}

const JAPANESE_CHAR_RE = /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FAF]/;

/**
 * Returns true when the provided effect entries contain Japanese script and lack
 * substantive English effect wording (ignoring game tokens like [Soul Core], LV, BP, OC, EX).
 */
export function hasJapaneseOnlyEffects(
  effects?: Array<{ timing?: string; text?: string }> | null
): boolean {
  const clean = sanitizeEffectsArray(effects);
  if (clean.length === 0) return false;
  const combined = clean.map((e) => `${e.timing} ${e.text}`).join('\n');
  if (!JAPANESE_CHAR_RE.test(combined)) return false;
  const stripped = combined
    .replace(/\[Soul\s*Core\]/gi, '')
    .replace(/\[(?:Red|Purple|Green|White|Yellow|Blue)\]/gi, '')
    .replace(/\b(?:Effect|Flash|Main|Burst|Lv|LV|BP|DP|CP|OC|EX|C|SP|SC|BR|RV|BS|SD|CB|BSC|PB|PX|PC|FB)\d*\b/gi, '')
    .replace(/[^A-Za-z]/g, '');
  // Require at least 20 ASCII letters outside known tokens to count as substantive English wording
  return stripped.length < 20;
}

export function extractArtworkFileParam(artworkImage?: string | null): string {
  const target = parseArtworkTarget(artworkImage);
  return target.kind === 'file' ? target.fileName : '';
}

export function isPlaceholderArtworkUrl(artworkImage?: string | null): boolean {
  const target = parseArtworkTarget(artworkImage);
  if (target.kind === 'data_svg') return true;
  if (target.kind === 'fallback_proxy') return false;
  if (target.kind === 'file' && target.fileName) {
    return isDisallowedArtworkFileName(target.fileName);
  }
  return false;
}

export function isDirectVerifiedArtworkUrl(artworkImage?: string | null): boolean {
  const raw = (artworkImage || '').trim();
  if (!raw || isPlaceholderArtworkUrl(raw)) return false;
  return (
    /^https:\/\/static\.wikia\.nocookie\.net\/battle-spirits\//i.test(raw) ||
    /^https:\/\/vignette\.wikia\.nocookie\.net\//i.test(raw)
  );
}

const NON_CARD_TITLE_RE =
  /^(?:Introduction|Contents|External Articles|Main Page|Card Sets|Banned and Restricted Cards|Battle Spirits Wiki|V Jump|Saikyo Jump|Kerokero Ace|Promo Cards(?:\/.*)?|Standard Promo Cards(?:\/.*)?)$/i;

export function isLikelyNonCardWikiTitle(title?: string | null): boolean {
  const clean = (title || '').trim();
  if (!clean) return false;
  if (/^(?:Category|File|Image|Template|User|Talk|Help|Module|Special|MediaWiki):/i.test(clean)) {
    return true;
  }
  if (NON_CARD_TITLE_RE.test(clean)) return true;
  if (/^(?:Promo Cards|Standard Promo Cards)\//i.test(clean)) return true;
  return false;
}

export interface CardCompletenessHints {
  hasCardTable?: boolean;
  wikitextEmpty?: boolean;
  hasNoPrintedEffectCategory?: boolean;
  hasJpEffectOnly?: boolean;
  artworkFileExists?: boolean;
  artworkFailureReason?: 'unavailable_on_wiki' | 'broken_url' | 'placeholder' | 'missing';
  isNonCardPage?: boolean;
  wikiPageType?:
    | 'confirmed_card'
    | 'confirmed_card_list'
    | 'confirmed_set_or_product'
    | 'confirmed_non_card'
    | 'uncertain_needs_review';
  wikiMatchConfidence?: number;
  /** Direct evidence flags indicating official English availability or confirmed unavailability. */
  verifiedOfficialEnglishName?: boolean;
  verifiedOfficialEnglishEffect?: boolean;
  officialEnglishNameUnavailableConfirmed?: boolean;
  officialEnglishEffectUnavailableConfirmed?: boolean;
  isCommunityEnglishSource?: boolean;
}

export interface EvaluatedCompleteness {
  artworkVerified: boolean;
  artworkStatus: CardArtworkStatus;
  effectVerified: boolean;
  effectStatus: CardEffectStatus;
  metadataVerified: boolean;
  metadataStatus: CardMetadataStatus;
  completionStatus: CardCompletionStatus;
  englishNameStatus?: import('../types/card.ts').EnglishAvailabilityStatus;
  englishEffectStatus?: import('../types/card.ts').EnglishAvailabilityStatus;
  unavailableFields: string[];
  failedFields: string[];
  needsManualReview: boolean;
  wikiMatchConfidence?: number;
}

export function evaluateCardCompleteness(
  card: Partial<BattleSpiritsCard>,
  hints?: CardCompletenessHints
): EvaluatedCompleteness {
  const cleanEffects = sanitizeEffectsArray(card.effects);
  const hasRealEffects = cleanEffects.length > 0;
  const artRaw = (card.artworkImage || '').trim();
  const isPlaceholder = isPlaceholderArtworkUrl(artRaw);

  // Artwork evaluation
  let artworkStatus: CardArtworkStatus;
  let artworkVerified = false;
  if (hints?.artworkFileExists === true && artRaw && !isPlaceholder) {
    artworkStatus = 'verified';
    artworkVerified = true;
  } else if (hints?.artworkFileExists === false) {
    if (hints.artworkFailureReason === 'unavailable_on_wiki') {
      artworkStatus = 'unavailable';
    } else if (isPlaceholder) {
      artworkStatus = 'placeholder';
    } else if (!artRaw) {
      artworkStatus = hints.wikitextEmpty ? 'unavailable' : 'missing';
    } else {
      artworkStatus = 'broken';
    }
  } else if (isPlaceholder) {
    artworkStatus = 'placeholder';
  } else if (!artRaw) {
    artworkStatus =
      card.artworkStatus === 'unavailable' || hints?.wikitextEmpty ? 'unavailable' : 'missing';
  } else if (card.artworkVerified === true || card.artworkStatus === 'verified' || isDirectVerifiedArtworkUrl(artRaw)) {
    artworkStatus = 'verified';
    artworkVerified = true;
  } else if (card.artworkStatus === 'broken' || card.artworkStatus === 'unavailable') {
    artworkStatus = card.artworkStatus;
  } else {
    artworkStatus = card.artworkStatus || 'missing';
  }

  // Effect evaluation — Japanese-only fallback text must never be marked verified as English
  const jpOnlyFallback = hasJapaneseOnlyEffects(cleanEffects);
  let effectStatus: CardEffectStatus;
  let effectVerified = false;
  if (hasRealEffects && !jpOnlyFallback) {
    effectStatus = 'verified';
    effectVerified = true;
  } else if (jpOnlyFallback || hints?.hasJpEffectOnly || hints?.wikitextEmpty || card.effectStatus === 'unavailable') {
    effectStatus = 'unavailable';
  } else if (hints?.hasNoPrintedEffectCategory || card.effectStatus === 'no_printed_effect') {
    effectStatus = 'no_printed_effect';
    effectVerified = true;
  } else if (card.effectStatus === 'failed') {
    effectStatus = 'failed';
  } else {
    effectStatus = 'missing';
  }

  // Metadata evaluation
  const needsFamily =
    !card.isToken &&
    card.type !== 'Magic' &&
    card.type !== 'Nexus';
  const hasFamilies = Array.isArray(card.families) && card.families.length > 0;
  const hasBasicIdentity = Boolean(
    card.cardNumber?.trim() &&
      (card.name?.trim() || card.jpName?.trim()) &&
      card.setCode?.trim()
  );

  let metadataStatus: CardMetadataStatus;
  let metadataVerified = false;
  if (hints?.wikitextEmpty) {
    metadataStatus = 'unavailable';
  } else if (!hasBasicIdentity || !card.isWikiLoaded || (needsFamily && !hasFamilies)) {
    metadataStatus = 'incomplete';
  } else {
    metadataStatus = 'verified';
    metadataVerified = true;
  }

  // Non-destructive unavailableFields merging:
  // Preserve all existing entries unless there is direct evidence that a field became available.
  const mergedUnavailable = new Set<string>(
    Array.isArray(card.unavailableFields)
      ? card.unavailableFields.map((f) => String(f || '').trim()).filter(Boolean)
      : []
  );

  if (artworkStatus === 'unavailable') {
    mergedUnavailable.add('artwork');
  } else if (artworkVerified && artRaw && !isPlaceholder) {
    mergedUnavailable.delete('artwork');
  }

  if (effectStatus === 'unavailable') {
    mergedUnavailable.add('effectText');
  } else if (effectStatus === 'verified' || effectStatus === 'no_printed_effect') {
    mergedUnavailable.delete('effectText');
  }

  if (metadataStatus === 'unavailable') {
    mergedUnavailable.add('metadata');
  } else if (metadataVerified) {
    mergedUnavailable.delete('metadata');
  }

  // Official English availability fields are never silently erased without direct official evidence.
  if (hints?.verifiedOfficialEnglishName === true) {
    mergedUnavailable.delete('officialEnglishName');
  } else if (hints?.officialEnglishNameUnavailableConfirmed === true) {
    mergedUnavailable.add('officialEnglishName');
  }

  if (hints?.verifiedOfficialEnglishEffect === true) {
    mergedUnavailable.delete('officialEnglishEffect');
  } else if (hints?.officialEnglishEffectUnavailableConfirmed === true) {
    mergedUnavailable.add('officialEnglishEffect');
  }

  // Explicit English availability states distinguishing all 6 statuses without guessing
  const hasEnglishEffectText = hasRealEffects && !jpOnlyFallback;
  const hasVerifiedJpEffect =
    (hasRealEffects && jpOnlyFallback) ||
    Boolean(hints?.hasJpEffectOnly) ||
    Boolean(card.jpEffects && card.jpEffects.length > 0) ||
    Boolean(card.jpEffect && card.jpEffect.trim());
  const isCommunitySource = Boolean(
    hints?.isCommunityEnglishSource || card.effectSource === 'community-wiki'
  );

  let englishEffectStatus: import('../types/card.ts').EnglishAvailabilityStatus | undefined;
  if (hints?.verifiedOfficialEnglishEffect === true || (card.effectSource === 'official-en' && hasEnglishEffectText && !isCommunitySource)) {
    englishEffectStatus = 'official_verified';
  } else if (hasEnglishEffectText && isCommunitySource) {
    englishEffectStatus = 'community_available';
  } else if (card.effectSource === 'unknown') {
    englishEffectStatus = 'provenance_uncertain';
  } else if (hasVerifiedJpEffect && !hasEnglishEffectText) {
    englishEffectStatus = 'jp_only_verified';
  } else if (
    hints?.officialEnglishEffectUnavailableConfirmed === true ||
    mergedUnavailable.has('officialEnglishEffect')
  ) {
    englishEffectStatus = 'official_unavailable_confirmed';
  } else if (card.englishEffectStatus) {
    englishEffectStatus = card.englishEffectStatus;
  } else {
    englishEffectStatus = 'unresearched';
  }

  const trimmedName = String(card.name || '').trim();
  const trimmedJpName = String(card.jpName || '').trim();
  const hasLatinTranslatedName =
    Boolean(trimmedName) &&
    !JAPANESE_CHAR_RE.test(trimmedName) &&
    (!trimmedJpName || trimmedName !== trimmedJpName);

  let englishNameStatus: import('../types/card.ts').EnglishAvailabilityStatus | undefined;
  if (hints?.verifiedOfficialEnglishName === true) {
    englishNameStatus = 'official_verified';
  } else if (card.englishNameStatus === 'official_verified' && !isCommunitySource) {
    englishNameStatus = 'official_verified';
  } else if (hasLatinTranslatedName && isCommunitySource) {
    englishNameStatus = 'community_available';
  } else if (card.effectSource === 'unknown' && hasLatinTranslatedName) {
    englishNameStatus = 'provenance_uncertain';
  } else if (trimmedJpName && (!trimmedName || JAPANESE_CHAR_RE.test(trimmedName))) {
    englishNameStatus = mergedUnavailable.has('officialEnglishName')
      ? 'official_unavailable_confirmed'
      : 'jp_only_verified';
  } else if (
    hints?.officialEnglishNameUnavailableConfirmed === true ||
    mergedUnavailable.has('officialEnglishName')
  ) {
    englishNameStatus = 'official_unavailable_confirmed';
  } else if (card.englishNameStatus) {
    englishNameStatus = card.englishNameStatus;
  } else {
    englishNameStatus = 'unresearched';
  }

  const unavailableFields = Array.from(mergedUnavailable);

  const failedFields = Array.from(
    new Set([
      ...(artworkStatus === 'broken' || artworkStatus === 'placeholder' ? ['artwork'] : []),
      ...(effectStatus === 'failed' ? ['effectText'] : []),
    ])
  );

  const isNonCard = Boolean(
    hints?.isNonCardPage ||
      card.needsManualReview ||
      isLikelyNonCardWikiTitle(card.wikiTitle || card.name)
  );

  let completionStatus: CardCompletionStatus;
  if (isNonCard) {
    completionStatus = 'needs_review';
  } else if (artworkVerified && effectVerified && metadataVerified && unavailableFields.length === 0) {
    completionStatus = 'complete';
  } else if (card.isWikiLoaded || artworkVerified || effectVerified) {
    completionStatus = 'partial';
  } else {
    completionStatus = 'incomplete';
  }

  return {
    artworkVerified,
    artworkStatus,
    effectVerified,
    effectStatus,
    metadataVerified,
    metadataStatus,
    completionStatus,
    englishNameStatus,
    englishEffectStatus,
    unavailableFields,
    failedFields,
    needsManualReview: isNonCard,
    wikiMatchConfidence: hints?.wikiMatchConfidence ?? card.wikiMatchConfidence,
  };
}
