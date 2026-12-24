import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { EffectTextWithSymbols } from '../src/components/SymbolIcon.tsx';
import {
  SOUL_CORE_ICON_URL,
  expandArmorAbbreviations,
  expandConfirmedArmorWikiTemplate,
} from '../src/utils/effectFormatting.ts';
import { cleanWikitextInline } from '../server/wikiService.ts';

function countSoulCoreIcons(html: string): number {
  const escaped = SOUL_CORE_ICON_URL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (html.match(new RegExp(`<img[^>]+src="${escaped}"`, 'g')) || []).length;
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

test('Real catalog safety check: expandArmorAbbreviations produces zero false expansions across all 15,360 cards', () => {
  const catalogPath = '.staging/bsdatabase-e3-s6-c-gallery-opt-candidate.json';
  if (!fs.existsSync(catalogPath)) return;
  const data = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const cards = data.cards as Array<{
    id: string;
    effects?: Array<{ timing?: string; text?: string }>;
  }>;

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

