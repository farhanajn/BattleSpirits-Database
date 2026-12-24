/**
 * Shared display-only effect formatting helpers for Soul Core icons and
 * context-scoped Armor terminology expansion.
 *
 * Strictly display-only: never mutates stored catalog data or official wording.
 */

export const SOUL_CORE_ICON_URL = '/assets/aistudio/image_82777350.png';

const COLOR_OR_ALL_TOKEN =
  '(?:Red|Purple|White|Yellow|Green|Blue|All(?:\\s+Colors)?|Omni|∞|Variable)';

const COLOR_LIST_PATTERN = `${COLOR_OR_ALL_TOKEN}(?:\\s*(?:\\/|\\+)\\s*${COLOR_OR_ALL_TOKEN})*`;

const ARMOR_STANDARD_SUFFIX_RE =
  '(?=\\s+(?:Red|Purple|White|Yellow|Green|Blue|All|Omni|Cost|LV|Lv|\\d|\\(|\\[|&|\\/|None|∞|Infinity|X|Variable|Spirit|Ultimate|Brave|Nexus|Magic))';

const ARMOR_COLOR_SUFFIX_RE =
  '(?=\\s+(?:Red|Purple|White|Yellow|Green|Blue|All|Omni|Cost))';

const ARMOR_COST_SUFFIX_RE =
  '(?=\\s+(?:Cost|Originally\\s+Cost|LV|Lv|\\d|∞|Infinity|Variable|X))';

/**
 * Context-scoped, display-only expansion for confirmed Battle Spirits Wiki
 * Armor template abbreviations.
 *
 * Mandatory distinctions preserved:
 * - Heavy Armor != Ultra Armor != Ultra Heavy Armor
 * - Illusive Armor != Illusive Ultra Heavy Armor
 * - PS Armor != VPS Armor (and existing [PS Armor]/[VPS Armor] stays intact)
 * - Plain Armor stays plain Armor
 * - Ambiguous Ka (e.g., "Ka Unleash") is never expanded
 * - TPa is intentionally excluded in this phase
 */
export function expandArmorAbbreviations(raw: string): string {
  if (!raw) return raw;

  return raw
    // 1. Multi-word Armor templates with trailing variant keyword
    .replace(
      new RegExp(`\\bArmor\\s+(${COLOR_LIST_PATTERN})\\s+Illusive\\s+Ultra\\s+Heavy\\b`, 'gi'),
      'Illusive Ultra Heavy Armor: $1'
    )
    .replace(
      new RegExp(`\\bArmor\\s+(${COLOR_LIST_PATTERN})\\s+Knight\\b`, 'gi'),
      'Knight Armor: $1'
    )
    // 2. Cost/condition-scoped Gundam Armor abbreviations (VPSa before PSa)
    .replace(new RegExp(`(?<![A-Za-z])VPSa${ARMOR_COST_SUFFIX_RE}`, 'gi'), 'VPS Armor')
    .replace(new RegExp(`(?<![A-Za-z])PSa${ARMOR_COST_SUFFIX_RE}`, 'gi'), 'PS Armor')
    // 3. Compound/specific Armor abbreviations (before shorter ha/ua/ia)
    .replace(new RegExp(`(?<![A-Za-z])uha${ARMOR_STANDARD_SUFFIX_RE}`, 'gi'), 'Ultra Heavy Armor')
    .replace(new RegExp(`(?<![A-Za-z])Aua${ARMOR_COLOR_SUFFIX_RE}`, 'gi'), 'Aurora Armor')
    .replace(new RegExp(`(?<![A-Za-z])CoA${ARMOR_COLOR_SUFFIX_RE}`, 'g'), 'Count Armor')
    // 4. Case-sensitive Contract Armor (requires uppercase C and color/cost context)
    .replace(new RegExp(`(?<![A-Za-z])Ca${ARMOR_COLOR_SUFFIX_RE}`, 'g'), 'Contract Armor')
    // 5. Shorter Armor abbreviations (strict word boundary + verified suffix)
    .replace(new RegExp(`(?<![A-Za-z])ha${ARMOR_STANDARD_SUFFIX_RE}`, 'gi'), 'Heavy Armor')
    .replace(new RegExp(`(?<![A-Za-z])ua${ARMOR_STANDARD_SUFFIX_RE}`, 'gi'), 'Ultra Armor')
    .replace(new RegExp(`(?<![A-Za-z])ia${ARMOR_COLOR_SUFFIX_RE}`, 'gi'), 'Illusive Armor');
}

/**
 * Expands confirmed MediaWiki Armor template arguments before the generic
 * `{{...}}` fallback in `server/wikiService.ts`.
 * Returns `null` for non-Armor or ambiguous templates so callers keep default handling.
 */
export function expandConfirmedArmorWikiTemplate(parts: string[]): string | null {
  if (parts.length < 2) return null;
  const head = parts[0].trim();
  const rest = parts.slice(1).map((s) => s.trim()).filter(Boolean);
  if (!head || rest.length === 0) return null;

  // {{Armor|Red/Purple/White/Yellow|Illusive Ultra Heavy}} or {{Armor|Red/White/Yellow|Knight}}
  if (/^Armor$/i.test(head)) {
    const candidate = [head, ...rest].join(' ');
    const expanded = expandArmorAbbreviations(candidate);
    return expanded !== candidate ? expanded : null;
  }

  // Confirmed single-token Armor templates ({{ha|...}}, {{ua|...}}, {{uha|...}}, {{ia|...}},
  // {{PSa|...}}, {{VPSa|...}}, {{Ca|...}}, {{Aua|...}}, {{CoA|...}})
  if (/^(?:ha|ua|uha|ia|PSa|VPSa|Ca|Aua|CoA)$/i.test(head)) {
    const candidate = [head, ...rest].join(' ');
    const expanded = expandArmorAbbreviations(candidate);
    return expanded !== candidate ? expanded : null;
  }

  return null;
}

/**
 * Matches Soul Core tokens in effect text, with doubled Wiki artifacts first
 * so they collapse into a single icon. Ordinary "Core" / "Cores" never match.
 */
export const SOUL_CORE_TOKEN_RE =
  /^(?:\[Soul\s*Core\]\s*\(Soul\s*Core\)|\[Soul\s*Core\]|\(Soul\s*Core\)|Soul\s+Cores?|ソウルコア)$/i;

export function isSoulCorePluralToken(token: string): boolean {
  return /^Soul\s+Cores$/i.test(token.trim());
}
