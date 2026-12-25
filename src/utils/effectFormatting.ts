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

const SOUL_MAGIC_COLOR_MAP: Record<string, string> = {
  r: 'Red',
  p: 'Purple',
  g: 'Green',
  w: 'White',
  y: 'Yellow',
  b: 'Blue',
};

const SOUL_MAGIC_HEADING_RE = /(?<![A-Za-z0-9_-])Soul\s+Magic\s+([rpgwyb])(?![A-Za-z0-9_-])/gi;

/**
 * Narrowly scoped, display-only normalization for Soul Magic color-token headings
 * emitted by the generic Battle Spirits Wiki template fallback (e.g. "Soul Magic b"
 * -> "Soul Magic: Blue"). Never alters standalone color letters or unrelated text.
 */
export function expandSoulMagicHeading(raw: string): string {
  if (!raw) return raw;
  return raw.replace(SOUL_MAGIC_HEADING_RE, (_m, code: string) => {
    const color = SOUL_MAGIC_COLOR_MAP[code.toLowerCase()];
    return color ? `Soul Magic: ${color}` : _m;
  });
}

/**
 * Official printed Soul Magic reminder wording (verified against Battle Spirits
 * Wiki's `Template:Soul Magic` and official Japanese card text).
 */
export function getSoulMagicReminder(color: string): string {
  return `If you control any ${color} symbol, you can use it with just the [Soul Core].`;
}

function isMatchingSoulMagicColorIconArg(arg: string, expectedColor: string): boolean {
  const trimmed = arg.trim();
  if (!trimmed) return false;
  const re = new RegExp(
    `^(?:\\[${expectedColor}\\]|\\(${expectedColor}\\)|${expectedColor}|\\[\\[(?:File|Image)\\s*:\\s*${expectedColor}(?:[\\s_]+(?:core|symbol|gem))?\\.png(?:\\|[^\\]]*)?\\]\\])$`,
    'i'
  );
  return re.test(trimmed);
}

function startsWithSoulMagicReminder(text: string, color: string): boolean {
  if (!text) return false;
  const re = new RegExp(
    `^\\s*If\\s+you\\s+control\\s+any\\s+(?:\\[${color}\\]|${color})\\s+symbol,\\s*you\\s+can\\s+use\\s+it\\s+with\\s+just\\s+the\\s+(?:\\[Soul\\s*Core\\]|\\(Soul\\s*Core\\)|Soul\\s+Core)\\.?`,
    'i'
  );
  return re.test(text);
}

function normalizeReminderForComparison(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/\[Soul\s*Core\]|\(Soul\s*Core\)|\bSoul\s+Core\b/gi, '[Soul Core]')
    .replace(/\[(?:Red|Purple|White|Yellow|Green|Blue)\]/gi, (m) => m.slice(1, -1))
    .trim()
    .toLowerCase();
}

/**
 * Expands confirmed MediaWiki Soul Magic templates before the generic `{{...}}`
 * fallback in `server/wikiService.ts`:
 * - Two-part: `{{Soul Magic|r|p|g|w|y|b}}` -> heading + official reminder sentence
 *   (omits reminder if `followingText` already begins with it).
 * - Three-argument (4 pipe-separated segments):
 *   `{{Soul Magic|<code>|<matching-color-icon>|<reminder>}}` -> heading + preserved
 *   reminder, dropping the redundant color-icon argument already shown in the heading.
 *
 * Returns `null` for invalid color codes, empty/malformed/ambiguous arguments,
 * mismatched color icons, or unrelated templates without inventing a color or reminder.
 */
export function expandConfirmedSoulMagicWikiTemplate(
  parts: string[],
  followingText = ''
): string | null {
  if (parts.length !== 2 && parts.length !== 4) return null;
  const head = parts[0].trim();
  if (!/^Soul\s+Magic$/i.test(head)) return null;

  const rawCode = parts[1].trim();
  if (!rawCode) return null;
  const color = SOUL_MAGIC_COLOR_MAP[rawCode.toLowerCase()];
  if (!color) return null;

  const heading = `Soul Magic: ${color}`;
  const separatorBeforeExisting = /^\s*\n/.test(followingText) ? '' : '\n';

  if (parts.length === 2) {
    if (startsWithSoulMagicReminder(followingText, color)) {
      return `${heading}${separatorBeforeExisting}`;
    }
    return `${heading}\n${getSoulMagicReminder(color)}`;
  }

  // Verified three-argument form: [templateName, colorCode, colorIcon, reminder]
  const colorIconArg = parts[2].trim();
  const reminderArg = parts[3].trim();
  if (!isMatchingSoulMagicColorIconArg(colorIconArg, color)) return null;
  if (!reminderArg) return null;

  const followingTrimmed = followingText.trimStart();
  if (
    followingTrimmed &&
    normalizeReminderForComparison(followingTrimmed).startsWith(
      normalizeReminderForComparison(reminderArg)
    )
  ) {
    return `${heading}${separatorBeforeExisting}`;
  }

  return `${heading}\n${reminderArg}`;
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
