import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EffectTextWithSymbols } from '../src/components/SymbolIcon.tsx';
import {
  SOUL_CORE_ICON_URL,
  expandArmorAbbreviations,
  expandConfirmedArmorWikiTemplate,
  expandConfirmedSoulMagicWikiTemplate,
  expandSoulMagicHeading,
  getSoulMagicReminder,
} from '../src/utils/effectFormatting.ts';
import { cleanWikitextInline } from '../server/wikiService.ts';

function countSoulCoreIcons(html: string): number {
  const escaped = SOUL_CORE_ICON_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (html.match(new RegExp(`<img[^>]+src="${escaped}"`, 'g')) || []).length;
}

function countImgTags(html: string, srcFragment?: string): number {
  const imgs = [...html.matchAll(/<img\b[^>]*>/g)].map((m) => m[0]);
  if (!srcFragment) return imgs.length;
  return imgs.filter((tag) => tag.includes(srcFragment)).length;
}

function loadCanonicalCatalogCards<T>(): T[] {
  const stagingPath = '.staging/bsdatabase-e3-s6-c-gallery-opt-candidate.json';
  const gzPath = 'public/cards.json.gz';
  let raw: string;
  if (fs.existsSync(stagingPath)) {
    raw = fs.readFileSync(stagingPath, 'utf8');
  } else if (fs.existsSync(gzPath)) {
    raw = zlib.gunzipSync(fs.readFileSync(gzPath)).toString('utf8');
  } else {
    assert.fail(
      `Neither canonical catalog source exists: expected ${stagingPath} or ${gzPath}`
    );
  }
  const data = JSON.parse(raw) as { cards?: T[] };
  assert.ok(
    Array.isArray(data.cards) && data.cards.length > 0,
    'Canonical catalog must contain a non-empty cards array'
  );
  return data.cards;
}

test('Soul Core renders inline icon for bracketed, parenthesized, bare, plural, and Japanese forms', () => {
  const cases: Array<{ input: string; expectedIcons: number; expectedAlt: string }> = [
    { input: 'Send your [Soul Core] to the Trash.', expectedIcons: 1, expectedAlt: 'alt="Soul Core"' },
    { input: 'If there is (Soul Core) in your reserve.', expectedIcons: 1, expectedAlt: 'alt="Soul Core"' },
    { input: 'Move your Soul Core to this Spirit.', expectedIcons: 1, expectedAlt: 'alt="Soul Core"' },
    { input: 'Move all Soul Cores to the Reserve.', expectedIcons: 1, expectedAlt: 'alt="Soul Cores"' },
    { input: 'あなたのソウルコアをトラッシュに置く。', expectedIcons: 1, expectedAlt: 'alt="Soul Core"' },
  ];

  for (const c of cases) {
    const html = renderToStaticMarkup(React.createElement(EffectTextWithSymbols, { text: c.input }));
    assert.equal(countSoulCoreIcons(html), c.expectedIcons, `Expected ${c.expectedIcons} icon for: ${c.input}`);
    assert.ok(html.includes(c.expectedAlt), `Expected ${c.expectedAlt} for: ${c.input}`);
    assert.ok(html.includes('w-[1.05em] h-[1.05em]'), 'Expected proportional ~1.05em icon sizing');
    assert.ok(html.includes('align-[-0.15em]'), 'Expected inline vertical alignment');
    assert.ok(html.includes('aria-label="'), 'Expected accessible label');
  }
});

test('Soul Core collapses both doubled Wiki forms into exactly one icon with no duplicate text', () => {
  for (const input of [
    'By sending your [Soul Core](Soul Core) to the Trash, summon this.',
    'If [Soul Core] (Soul Core) is on this Spirit, draw a card.',
  ]) {
    const html = renderToStaticMarkup(React.createElement(EffectTextWithSymbols, { text: input }));
    assert.equal(countSoulCoreIcons(html), 1, `Expected exactly 1 icon for: ${input}`);
    assert.ok(!html.includes('(Soul Core)'), `Must not leave duplicate (Soul Core) text in: ${html}`);
    assert.ok(!html.includes('[Soul Core]'), `Must not leave raw [Soul Core] text in: ${html}`);
  }
});

test('Ordinary Core and Cores never trigger the Soul Core icon', () => {
  const inputs = [
    'Send a core from your Reserve to the Trash.',
    'Move 2 Cores from your Life to the Void.',
    'This Spirit requires 3 cores for LV2.',
    'Place 1 core on this Nexus.',
    'Besides Soul Core, send 1 core from your Field.',
  ];
  for (let i = 0; i < inputs.length; i++) {
    const html = renderToStaticMarkup(React.createElement(EffectTextWithSymbols, { text: inputs[i] }));
    const expected = i === 4 ? 1 : 0;
    assert.equal(countSoulCoreIcons(html), expected, `Unexpected icon count for: ${inputs[i]}`);
  }
});

test('Multiple Soul Core references (including 5 in one effect) render all icons cleanly', () => {
  const fiveRefs =
    'Send [Soul Core] to Trash, then (Soul Core) returns; move Soul Core, [Soul Core](Soul Core), and ソウルコア.';
  const html = renderToStaticMarkup(React.createElement(EffectTextWithSymbols, { text: fiveRefs }));
  assert.equal(countSoulCoreIcons(html), 5);
  assert.ok(!html.includes('(Soul Core)'));
});

test('All confirmed Armor abbreviations expand accurately while preserving distinct categories', () => {
  const cases: Array<[string, string]> = [
    ['[LV2] ha Red', '[LV2] Heavy Armor Red'],
    ['[LV1][LV2] Ha Purple/White', '[LV1][LV2] Heavy Armor Purple/White'],
    ['[LV1][LV2][LV3] ha Variable', '[LV1][LV2][LV3] Heavy Armor Variable'],
    ['[During Right Brave] ua Yellow/Blue', '[During Right Brave] Ultra Armor Yellow/Blue'],
    ['[LV1][LV2][LV3] ua Variable', '[LV1][LV2][LV3] Ultra Armor Variable'],
    ['[LV1][LV2][LV3] uha Purple/Green/White', '[LV1][LV2][LV3] Ultra Heavy Armor Purple/Green/White'],
    ['[LV1][LV2] uha ∞', '[LV1][LV2] Ultra Heavy Armor ∞'],
    ['[LV1][LV2][LV3] Uha Red/White', '[LV1][LV2][LV3] Ultra Heavy Armor Red/White'],
    ['[LV2][LV3] Ia Purple/White/Blue', '[LV2][LV3] Illusive Armor Purple/White/Blue'],
    ['[LV1][LV2][LV3] ia Purple/Green/White/Blue', '[LV1][LV2][LV3] Illusive Armor Purple/Green/White/Blue'],
    [
      '[Contract Pre-Advent]/[Spirit] [LV1][LV2] Armor Red/White/Yellow Knight',
      '[Contract Pre-Advent]/[Spirit] [LV1][LV2] Knight Armor: Red/White/Yellow',
    ],
    ['[LV2] PSa Cost 4 or less', '[LV2] PS Armor Cost 4 or less'],
    ['[LV2][LV3] VPSa Cost 5 or less', '[LV2][LV3] VPS Armor Cost 5 or less'],
    [
      '[Contract Pre-Advent]/[Spirit] [LV1][LV2] Ca Red/Purple/Green + White/Blue',
      '[Contract Pre-Advent]/[Spirit] [LV1][LV2] Contract Armor Red/Purple/Green + White/Blue',
    ],
    [
      '[During OC & During Advent] [LV1][LV2][LV3] Aua Purple/White/Yellow/Blue',
      '[During OC & During Advent] [LV1][LV2][LV3] Aurora Armor Purple/White/Yellow/Blue',
    ],
    ['[During Brave] CoA Red/Purple', '[During Brave] Count Armor Red/Purple'],
    [
      '[LV1][LV2][LV3] Armor Red/Purple/White/Yellow Illusive Ultra Heavy',
      '[LV1][LV2][LV3] Illusive Ultra Heavy Armor: Red/Purple/White/Yellow',
    ],
  ];

  for (const [input, expected] of cases) {
    assert.equal(expandArmorAbbreviations(input), expected, `Failed for: ${input}`);
  }

  // Distinctness checks
  assert.ok(!expandArmorAbbreviations('[LV1][LV2][LV3] uha Red').includes('Heavy Armor Red') || expandArmorAbbreviations('[LV1][LV2][LV3] uha Red').includes('Ultra Heavy Armor Red'));
  assert.ok(expandArmorAbbreviations('[LV1][LV2][LV3] uha Red').includes('Ultra Heavy Armor'));
  assert.ok(!expandArmorAbbreviations('[LV1][LV2][LV3] uha Red').includes('Ultra Armor'));
  assert.ok(expandArmorAbbreviations('[LV1][LV2][LV3] Armor Red/White Illusive Ultra Heavy').includes('Illusive Ultra Heavy Armor: Red/White'));
  assert.ok(!expandArmorAbbreviations('[LV1][LV2][LV3] Armor Red/White Illusive Ultra Heavy').includes('Illusive Armor'));
});

test('Ambiguous Ka, excluded TPa, plain Armor, [PS Armor]/[VPS Armor], and ordinary words remain untouched', () => {
  const unchanged = [
    'Ka Unleash 1 Burst After your Life is reduced',
    '[LV1][LV2][LV3] TPa LV1',
    '[LV1][LV2] Armor Purple/Blue',
    'This effect can only be prevented by [PS Armor]/[VPS Armor].',
    'Give your Spirit an advantage haha! That alpha red dragon has a usual blue aura.',
    'The card can be played in Canada or Japan with Red cost reduction.',
    'Line 1: [Red] boost.\nLine 2: Keep punctuation, spacing, & line breaks!',
  ];
  for (const input of unchanged) {
    assert.equal(expandArmorAbbreviations(input), input, `Must not modify: ${input}`);
  }
});

test('Wiki ingestion cleanWikitextInline expands confirmed Armor templates before generic fallback', () => {
  assert.equal(cleanWikitextInline('{{ha|Red/Purple}}'), 'Heavy Armor Red/Purple');
  assert.equal(cleanWikitextInline('{{ha|Variable}}'), 'Heavy Armor Variable');
  assert.equal(cleanWikitextInline('{{ua|Yellow/Blue}}'), 'Ultra Armor Yellow/Blue');
  assert.equal(cleanWikitextInline('{{uha|∞}}'), 'Ultra Heavy Armor ∞');
  assert.equal(cleanWikitextInline('{{ia|Purple/White/Blue}}'), 'Illusive Armor Purple/White/Blue');
  assert.equal(
    cleanWikitextInline('{{Armor|Red/White/Yellow|Knight}}'),
    'Knight Armor: Red/White/Yellow'
  );
  assert.equal(
    cleanWikitextInline('{{Armor|Red/Purple/White/Yellow|Illusive Ultra Heavy}}'),
    'Illusive Ultra Heavy Armor: Red/Purple/White/Yellow'
  );
  assert.equal(cleanWikitextInline('{{PSa|Cost 4 or less}}'), 'PS Armor Cost 4 or less');
  assert.equal(cleanWikitextInline('{{VPSa|Cost 6 or less}}'), 'VPS Armor Cost 6 or less');
  assert.equal(
    cleanWikitextInline('{{Ca|Red/Purple/Green + White/Blue}}'),
    'Contract Armor Red/Purple/Green + White/Blue'
  );
  assert.equal(
    cleanWikitextInline('{{Aua|Purple/White/Yellow/Blue}}'),
    'Aurora Armor Purple/White/Yellow/Blue'
  );
  assert.equal(cleanWikitextInline('{{CoA|Red/Purple}}'), 'Count Armor Red/Purple');
  // Unchanged templates
  assert.equal(cleanWikitextInline('{{Ka|Unleash|1}}'), 'Ka Unleash 1');
  assert.equal(cleanWikitextInline('{{TPa|LV1}}'), 'TPa LV1');
  assert.equal(cleanWikitextInline('{{Armor|Purple/Blue}}'), 'Armor Purple/Blue');
  assert.equal(expandConfirmedArmorWikiTemplate(['unknown', 'Red']), null);
});

test('EffectTextWithSymbols preserves color symbols, punctuation, line breaks, and expands Armor + Soul Core together', () => {
  const mixed =
    '[LV2] ha Red/Blue\nSend [Soul Core](Soul Core) to Trash; gain +2000 BP.\nOrdinary 1 core stays plain.';
  const html = renderToStaticMarkup(React.createElement(EffectTextWithSymbols, { text: mixed }));
  assert.ok(html.includes('Heavy Armor'));
  assert.ok(html.includes('Red Symbol') || html.includes('Red Card Symbol'));
  assert.ok(html.includes('Blue Symbol') || html.includes('Blue Card Symbol'));
  assert.equal(countSoulCoreIcons(html), 1);
  assert.ok(!html.includes('(Soul Core)'));
  assert.ok(html.includes('\n'));
  assert.ok(html.includes('Ordinary 1 core stays plain.'));
});

test('Real catalog safety check: expandArmorAbbreviations produces zero false expansions across the canonical catalog', () => {
  const cards = loadCanonicalCatalogCards<{
    id: string;
    effects?: Array<{ timing?: string; text?: string }>;
  }>();

  let changedFields = 0;
  for (const c of cards) {
    for (const e of c.effects || []) {
      for (const raw of [e.timing || '', e.text || '']) {
        if (!raw) continue;
        const expanded = expandArmorAbbreviations(raw);
        if (expanded === raw) continue;
        changedFields++;
        if (c.id === 'bsc47-bsc47-x01' && raw.includes('Ka Unleash')) {
          assert.fail('Must not alter Ka Unleash on bsc47-bsc47-x01');
        }
        assert.ok(
          /(?:Heavy|Ultra|Ultra Heavy|Illusive|Knight|PS|VPS|Contract|Aurora|Count|Illusive Ultra Heavy) Armor/.test(
            expanded
          ),
          `Unexpected expansion on ${c.id}: ${raw} -> ${expanded}`
        );
      }
    }
  }
  assert.ok(changedFields > 300, `Expected >300 expanded real catalog fields, got ${changedFields}`);
});

test('Wiki importer converts all confirmed Soul Core image variants to [Soul Core] without affecting ordinary cores or unrelated images', () => {
  const variants = [
    '[[File:Stan Soul Core.png|20px]]',
    '[[File: Soul Core.png|20px]]',
    '[[file: Soul Core.png|20px]]',
    '[[File: Soul_Core.png|20px]]',
    '[[file: Soul_Core.png|20px]]',
    '[[File:Soul Core.png|20px]]',
    '[[File:Soul Core.png]]',
    '[[FILE:  stan_soul_core.png | 24px | alt=Soul Core | link= ]]',
    '[[Image:  Soul_Core.png |20px]]',
  ];
  for (const tag of variants) {
    assert.equal(
      cleanWikitextInline(`Send the ${tag} from your Trash.`),
      'Send the [Soul Core] from your Trash.',
      `Failed for tag: ${tag}`
    );
  }

  // Adjacent punctuation & multiple references in one effect
  assert.equal(
    cleanWikitextInline(
      'Besides [[File:Stan Soul Core.png|20px]], move [[file: Soul_Core.png|20px]] to this Spirit.'
    ),
    'Besides [Soul Core], move [Soul Core] to this Spirit.'
  );

  // Existing literal [Soul Core] is not duplicated
  assert.equal(
    cleanWikitextInline('Send your [Soul Core] and ordinary 2 cores to Trash.'),
    'Send your [Soul Core] and ordinary 2 cores to Trash.'
  );

  // Ordinary Core/Cores, color core symbols, and unrelated images stay unaffected
  assert.equal(
    cleanWikitextInline('Put 1 core from the Void to your Reserve. [[File:Red core.png|20px]]'),
    'Put 1 core from the Void to your Reserve. [Red]'
  );
  assert.equal(
    cleanWikitextInline('See [[File:BS60-001.png|20px]] for ordinary Cores wording.'),
    'See for ordinary Cores wording.'
  );

  // Combined with Armor templates
  assert.equal(
    cleanWikitextInline('{{ha|Red/White}} If [[File:Stan Soul Core.png|20px]] was used.'),
    'Heavy Armor Red/White If [Soul Core] was used.'
  );
});

test('Soul Magic display formatter normalizes all six colors into inline gem symbols with no raw letter or Soul Core icon in heading', () => {
  const cases: Array<[string, string, string, string]> = [
    ['Soul Magic r', 'Soul Magic: Red', 'red.png', 'Red'],
    ['Soul Magic p', 'Soul Magic: Purple', 'purple.png', 'Purple'],
    ['Soul Magic g', 'Soul Magic: Green', 'green.png', 'Green'],
    ['Soul Magic w', 'Soul Magic: White', 'white.png', 'White'],
    ['Soul Magic y', 'Soul Magic: Yellow', 'yellow.png', 'Yellow'],
    ['Soul Magic b', 'Soul Magic: Blue', 'blue.png', 'Blue'],
    ['soul magic b', 'Soul Magic: Blue', 'blue.png', 'Blue'],
    ['SOUL MAGIC Y', 'Soul Magic: Yellow', 'yellow.png', 'Yellow'],
  ];

  for (const [input, expectedExpanded, iconFile, label] of cases) {
    assert.equal(expandSoulMagicHeading(input), expectedExpanded, `Failed expand for: ${input}`);
    const html = renderToStaticMarkup(React.createElement(EffectTextWithSymbols, { text: input }));
    assert.ok(html.includes('Soul Magic:'), `Expected "Soul Magic:" prefix in: ${html}`);
    assert.ok(html.includes(`/assets/symbols/${iconFile}`), `Expected ${iconFile} in: ${html}`);
    assert.ok(html.includes(`>${label}<`), `Expected label ${label} in: ${html}`);
    assert.equal(countSoulCoreIcons(html), 0, `Heading must not insert Soul Core icon for: ${input}`);
    assert.equal(/Soul Magic\s+[rpgwyb](?:\b|$)/i.test(html), false, `Raw color letter leaked in: ${html}`);
  }

  // Trailing reminder text is preserved verbatim while only the heading token expands
  const withReminder =
    'Soul Magic p [Purple] If you control any Purple symbol, you can use it with just the [Soul Core].';
  assert.equal(
    expandSoulMagicHeading(withReminder),
    'Soul Magic: Purple [Purple] If you control any Purple symbol, you can use it with just the [Soul Core].'
  );
  const reminderHtml = renderToStaticMarkup(
    React.createElement(EffectTextWithSymbols, { text: withReminder })
  );
  assert.ok(reminderHtml.includes('Soul Magic:'));
  assert.ok(reminderHtml.includes('/assets/symbols/purple.png'));
  assert.equal(countSoulCoreIcons(reminderHtml), 1);

  // Ordinary text containing r/p/g/w/y/b, invalid codes, and hyphenated tokens stay untouched
  const unchanged = [
    'Use this card with b, r, p, g, w, or y letters.',
    'Soul Magic x',
    'Soul Magic bb',
    'Soul Magic',
    'Soul Magic b-variant',
    'Soul Magic b2',
    'MySoul Magic b',
    '[LV1][LV2] ha Blue',
    'Send 1 ordinary core to Trash.',
    '《ソウルマジック：青》',
  ];
  for (const input of unchanged) {
    assert.equal(expandSoulMagicHeading(input), input, `Must not modify: ${input}`);
  }

  // Existing full color words continue rendering identically
  const fullColorHtml = renderToStaticMarkup(
    React.createElement(EffectTextWithSymbols, { text: 'Target a Blue Spirit.' })
  );
  assert.ok(fullColorHtml.includes('/assets/symbols/blue.png'));
  assert.ok(fullColorHtml.includes('>Blue<'));
});

test('Wiki importer cleanWikitextInline normalizes all 6 two-part and 6 three-part Soul Magic templates with exact official reminders, duplicate prevention, and strict fallback', () => {
  const colors: Array<[string, string, string]> = [
    ['r', 'Red', 'red.png'],
    ['p', 'Purple', 'purple.png'],
    ['g', 'Green', 'green.png'],
    ['w', 'White', 'white.png'],
    ['y', 'Yellow', 'yellow.png'],
    ['b', 'Blue', 'blue.png'],
  ];

  // 1. All six two-part templates (plus case-insensitive variant)
  for (const [code, color, iconFile] of colors) {
    const reminder = getSoulMagicReminder(color);
    const expected = `Soul Magic: ${color}\n${reminder}`;
    const cleaned = cleanWikitextInline(`{{Soul Magic|${code}}}`);
    assert.equal(cleaned, expected, `Failed two-part Wiki clean for: ${code}`);

    // Heading and reminder are cleanly split onto separate lines for Effect layout
    const [heading, ...bodyLines] = cleaned.split('\n');
    const body = bodyLines.join(' ');
    assert.equal(heading, `Soul Magic: ${color}`);
    assert.equal(body, reminder);

    const headingHtml = renderToStaticMarkup(
      React.createElement(EffectTextWithSymbols, { text: heading })
    );
    const bodyHtml = renderToStaticMarkup(
      React.createElement(EffectTextWithSymbols, { text: body })
    );
    assert.ok(headingHtml.includes('Soul Magic:'));
    assert.equal(countImgTags(headingHtml, `/assets/symbols/${iconFile}`), 1);
    assert.equal(countSoulCoreIcons(headingHtml), 0);
    assert.equal(/Soul Magic\s+[rpgwyb](?:\b|$)/i.test(headingHtml), false);

    assert.equal(countSoulCoreIcons(bodyHtml), 1);
    assert.equal(countImgTags(bodyHtml, `/assets/symbols/${iconFile}`), 1);
    assert.ok(bodyHtml.includes('you can use it with just the'));
  }

  assert.equal(
    cleanWikitextInline('{{soul magic|B}}'),
    `Soul Magic: Blue\n${getSoulMagicReminder('Blue')}`
  );

  // 2. All six three-part (4 pipe-separated segments) templates
  for (const [code, color, iconFile] of colors) {
    const raw3Part = `{{Soul Magic|${code}|[[File:${color} core.png|20px]]|If you control any ${color} symbol, you can use it with just the [[File:Stan Soul Core.png|20px]].}}`;
    const cleaned = cleanWikitextInline(raw3Part);
    const expectedReminder = getSoulMagicReminder(color);
    assert.equal(cleaned, `Soul Magic: ${color}\n${expectedReminder}`, `Failed three-part for ${color}`);
    assert.ok(!cleaned.includes(`[${color}]`), `Redundant color icon leaked for ${color}: ${cleaned}`);

    const [heading, body] = cleaned.split('\n');
    const headingHtml = renderToStaticMarkup(
      React.createElement(EffectTextWithSymbols, { text: heading })
    );
    const bodyHtml = renderToStaticMarkup(
      React.createElement(EffectTextWithSymbols, { text: body })
    );
    assert.equal(countImgTags(headingHtml, `/assets/symbols/${iconFile}`), 1);
    assert.equal(countSoulCoreIcons(headingHtml), 0);
    assert.equal(countImgTags(bodyHtml, `/assets/symbols/${iconFile}`), 1);
    assert.equal(countSoulCoreIcons(bodyHtml), 1);
  }

  // Meaningful non-default reminder text inside a valid three-part template is preserved
  assert.equal(
    cleanWikitextInline(
      '{{Soul Magic|r|[[File:Red core.png|20px]]|Special rule: pay using [[File:Stan Soul Core.png|20px]] only.}}'
    ),
    'Soul Magic: Red\nSpecial rule: pay using [Soul Core] only.'
  );

  // 3. Duplicate reminder prevention when source already provides the reminder explicitly
  const dupCases: Array<[string, string]> = [
    [
      '{{Soul Magic|b}} If you control any Blue symbol, you can use it with just the [[File:Stan Soul Core.png|20px]].',
      'Soul Magic: Blue\nIf you control any Blue symbol, you can use it with just the [Soul Core].',
    ],
    [
      '{{Soul Magic|p}}\nIf you control any Purple symbol, you can use it with just the [[File:Stan Soul Core.png|20px]].',
      'Soul Magic: Purple\nIf you control any Purple symbol, you can use it with just the [Soul Core].',
    ],
    [
      '{{Soul Magic|b}} If you control any [[File:Blue core.png|20px]] symbol, you can use it with just the [[File:Stan Soul Core.png|20px]].',
      'Soul Magic: Blue\nIf you control any [Blue] symbol, you can use it with just the [Soul Core].',
    ],
    [
      '{{Soul Magic|p|[[File:Purple core.png|20px]]|If you control any Purple symbol, you can use it with just the [[File:Stan Soul Core.png|20px]].}} If you control any Purple symbol, you can use it with just the [[File:Stan Soul Core.png|20px]].',
      'Soul Magic: Purple\nIf you control any Purple symbol, you can use it with just the [Soul Core].',
    ],
  ];
  for (const [input, expected] of dupCases) {
    const cleaned = cleanWikitextInline(input);
    assert.equal(cleaned, expected, `Duplicate reminder check failed for: ${input}`);
    const occurrences = (cleaned.match(/If you control any/gi) || []).length;
    assert.equal(occurrences, 1, `Expected exactly 1 reminder sentence in: ${cleaned}`);
  }

  // 4. Invalid, empty, mismatched, or malformed Soul Magic templates must never invent colors or reminders
  assert.equal(expandConfirmedSoulMagicWikiTemplate(['Soul Magic', 'x']), null);
  assert.equal(expandConfirmedSoulMagicWikiTemplate(['Soul Magic', '']), null);
  assert.equal(expandConfirmedSoulMagicWikiTemplate(['Soul Magic', 'bb']), null);
  assert.equal(expandConfirmedSoulMagicWikiTemplate(['Soul Magic', 'b', '']), null);
  assert.equal(expandConfirmedSoulMagicWikiTemplate(['Soul Magic', '', 'b']), null);
  assert.equal(expandConfirmedSoulMagicWikiTemplate(['Soul Magic', 'b', 'extra']), null);
  assert.equal(expandConfirmedSoulMagicWikiTemplate(['Soul Magic']), null);
  assert.equal(
    expandConfirmedSoulMagicWikiTemplate([
      'Soul Magic',
      'p',
      '[Red]',
      'If you control any Purple symbol, you can use it with just the [Soul Core].',
    ]),
    null
  );
  assert.equal(
    expandConfirmedSoulMagicWikiTemplate(['Soul Magic', 'p', '[Purple]', '']),
    null
  );
  assert.equal(
    expandConfirmedSoulMagicWikiTemplate([
      'Soul Magic',
      'p',
      '[Purple]',
      'If you control any Purple symbol, you can use it with just the [Soul Core].',
      'extra',
    ]),
    null
  );

  assert.equal(cleanWikitextInline('{{Soul Magic}}'), 'Soul Magic');
  assert.equal(cleanWikitextInline('{{Soul Magic|}}'), 'Soul Magic');
  assert.equal(cleanWikitextInline('{{Soul Magic|x}}'), 'Soul Magic x');
  assert.equal(cleanWikitextInline('{{Soul Magic|unknown}}'), 'Soul Magic unknown');
  assert.equal(cleanWikitextInline('{{Soul Magic|b|}}'), 'Soul Magic b');
  assert.equal(cleanWikitextInline('{{Soul Magic||b}}'), 'Soul Magic b');
  assert.equal(cleanWikitextInline('{{Soul Magic|b|extra}}'), 'Soul Magic b extra');
  assert.equal(
    cleanWikitextInline('{{Soul Magic|p|[[File:Purple core.png|20px]]|}}'),
    'Soul Magic p [Purple]'
  );
  assert.equal(
    cleanWikitextInline(
      '{{Soul Magic|p|[[File:Red core.png|20px]]|If you control any Purple symbol, you can use it with just the [Soul Core].}}'
    ),
    'Soul Magic p [Red] If you control any Purple symbol, you can use it with just the [Soul Core].'
  );

  // 5. Unrelated templates, prose, and Japanese Soul Magic text stay unaffected
  assert.equal(
    cleanWikitextInline('{{SomeUnknownTemplate|foo|bar}}'),
    'SomeUnknownTemplate foo bar'
  );
  assert.equal(
    cleanWikitextInline('Ordinary text mentioning b, r, p, g, w, y and soul magic in prose.'),
    'Ordinary text mentioning b, r, p, g, w, y and soul magic in prose.'
  );
  assert.equal(
    cleanWikitextInline('《ソウルマジック：青》\n自分の青シンボルがあれば[Soul Core]だけで使用できる。'),
    '《ソウルマジック：青》\n自分の青シンボルがあれば[Soul Core]だけで使用できる。'
  );

  // 6. Armor template expansion and Soul Core image normalization coexist cleanly
  assert.equal(
    cleanWikitextInline('{{Soul Magic|b}}\n{{ha|Red/Blue}}'),
    `Soul Magic: Blue\n${getSoulMagicReminder('Blue')}\nHeavy Armor Red/Blue`
  );
  const combinedHtml = renderToStaticMarkup(
    React.createElement(EffectTextWithSymbols, {
      text: cleanWikitextInline('{{Soul Magic|b}}\n{{ha|Red/Blue}}'),
    })
  );
  assert.ok(combinedHtml.includes('Soul Magic:'));
  assert.ok(combinedHtml.includes('Heavy Armor'));
  assert.equal(countSoulCoreIcons(combinedHtml), 1);

  // 7. Normal card and comparison view paths both render timing & text via EffectTextWithSymbols
  const detailSheetSrc = fs.readFileSync('src/components/CardDetailSheet.tsx', 'utf8');
  const effTimingRenders = detailSheetSrc.match(/<EffectTextWithSymbols\s+text=\{eff\.timing\}\s*\/>/g) || [];
  const effTextRenders = detailSheetSrc.match(/<EffectTextWithSymbols\s+text=\{eff\.text\}\s*\/>/g) || [];
  assert.ok(effTimingRenders.length >= 2, 'Expected both normal and compare views to render eff.timing via EffectTextWithSymbols');
  assert.ok(effTextRenders.length >= 2, 'Expected both normal and compare views to render eff.text via EffectTextWithSymbols');
});

test('Real catalog SSR regression: all 45 Soul Magic records render cleanly with zero raw trailing color tokens and preserve 26RSD11 JP headings', () => {
  const cards = loadCanonicalCatalogCards<{
    id: string;
    cardNumber: string;
    setCode: string;
    color: string;
    effects?: Array<{ timing?: string; text?: string }>;
    jpEffects?: Array<{ timing?: string; text?: string }>;
  }>();

  const repIds = ['26rbs01-26rbs01-124', '26rdb01-26rdb01-062', 'bs75-26rsd06-013'];
  for (const id of repIds) {
    const card = cards.find((c) => c.id === id);
    assert.ok(card, `Expected representative card ${id} in canonical catalog`);
    const timing = card.effects?.[0]?.timing || '';
    const html = renderToStaticMarkup(React.createElement(EffectTextWithSymbols, { text: timing }));
    assert.ok(html.includes('Soul Magic:'), `Expected "Soul Magic:" for ${id}, got: ${html}`);
    assert.ok(html.includes('/assets/symbols/blue.png'), `Expected blue.png for ${id}, got: ${html}`);
    assert.ok(html.includes('>Blue<'), `Expected Blue label for ${id}, got: ${html}`);
    assert.equal(countSoulCoreIcons(html), 0, `Heading must not insert Soul Core icon for ${id}`);
    assert.equal(/Soul Magic\s+b(?:\b|$)/i.test(html), false, `Raw "Soul Magic b" leaked for ${id}`);
  }

  // All 45 English-source Soul Magic records must use structured headings with zero raw single-letter headings
  const colorIcon: Record<string, string> = {
    Red: 'red.png',
    Purple: 'purple.png',
    Green: 'green.png',
    White: 'white.png',
    Yellow: 'yellow.png',
    Blue: 'blue.png',
  };
  let rawSingleLetterCount = 0;
  let checkedEnglish = 0;
  for (const c of cards) {
    for (const e of c.effects || []) {
      const t = e.timing || '';
      if (/^Soul\s+Magic\s+[rpgwyb]\b/i.test(t)) {
        rawSingleLetterCount++;
      }
      if (/^Soul\s+Magic:\s+(Red|Purple|Green|White|Yellow|Blue)$/i.test(t)) {
        checkedEnglish++;
        const expectedHeading = `Soul Magic: ${c.color}`;
        assert.equal(t, expectedHeading, `Unexpected heading on ${c.id}: ${t}`);
        const headingHtml = renderToStaticMarkup(React.createElement(EffectTextWithSymbols, { text: t }));
        assert.ok(headingHtml.includes('Soul Magic:'), `Missing "Soul Magic:" on ${c.id}`);
        assert.equal(
          countImgTags(headingHtml, `/assets/symbols/${colorIcon[c.color]}`),
          1,
          `Expected exactly 1 ${colorIcon[c.color]} gem in heading on ${c.id} (${t}), got: ${headingHtml}`
        );
        assert.ok(headingHtml.includes(`>${c.color}<`), `Expected ${c.color} label on ${c.id}`);
        assert.equal(
          countSoulCoreIcons(headingHtml),
          0,
          `Heading must not insert Soul Core icon on ${c.id}`
        );
        assert.equal(
          /Soul Magic\s+[rpgwyb](?:\b|$)/i.test(headingHtml),
          false,
          `Raw trailing token remained on ${c.id}: ${headingHtml}`
        );

        const bodyText = e.text || '';
        assert.equal(
          bodyText.includes('with just the .'),
          false,
          `Broken reminder remained on ${c.id}: ${bodyText}`
        );
        assert.equal(
          bodyText.includes(`[${c.color}]`),
          false,
          `Redundant [${c.color}] token remained in reminder on ${c.id}: ${bodyText}`
        );
        const reminderMatches =
          bodyText.match(/If you control any [A-Za-z]+ symbol,\s*you can use it with just the/gi) ||
          [];
        assert.equal(
          reminderMatches.length,
          1,
          `Expected exactly 1 reminder sentence on ${c.id}, got ${reminderMatches.length}`
        );

        const [reminderLine] = bodyText.split('\n');
        assert.equal(
          reminderLine,
          getSoulMagicReminder(c.color),
          `Unexpected reminder line on ${c.id}: ${reminderLine}`
        );
        const reminderHtml = renderToStaticMarkup(
          React.createElement(EffectTextWithSymbols, { text: reminderLine })
        );
        assert.equal(
          countImgTags(reminderHtml, `/assets/symbols/${colorIcon[c.color]}`),
          1,
          `Expected exactly 1 ${colorIcon[c.color]} symbol in reminder on ${c.id}, got: ${reminderHtml}`
        );
        assert.equal(
          countSoulCoreIcons(reminderHtml),
          1,
          `Expected exactly 1 Soul Core icon in reminder on ${c.id}, got: ${reminderHtml}`
        );
      }
    }
  }
  assert.equal(
    rawSingleLetterCount,
    0,
    `Expected 0 raw single-letter Soul Magic headings, got ${rawSingleLetterCount}`
  );
  assert.equal(
    checkedEnglish,
    48,
    `Expected 48 structured English Soul Magic headings, got ${checkedEnglish}`
  );

  // Two recovered 26RSD11 records preserve their stored JP heading & body Soul Core icon in jpEffects
  for (const jpId of ['26rsd11-26rsd11-012', '26rsd11-26rsd06-013']) {
    const card = cards.find((c) => c.id === jpId);
    assert.ok(card, `Expected ${jpId} in canonical catalog`);
    const headingHtml = renderToStaticMarkup(
      React.createElement(EffectTextWithSymbols, { text: card.jpEffects?.[0]?.timing || '' })
    );
    const bodyHtml = renderToStaticMarkup(
      React.createElement(EffectTextWithSymbols, { text: card.jpEffects?.[0]?.text || '' })
    );
    assert.equal(headingHtml, '《ソウルマジック：青》');
    assert.equal(countSoulCoreIcons(headingHtml), 0);
    assert.equal(countSoulCoreIcons(bodyHtml), 1);
  }
});

