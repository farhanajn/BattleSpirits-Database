import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import zlib from 'node:zlib';
import type { BattleSpiritsCard } from '../src/types/card.ts';
import { isStaleSoulMagicHydration } from '../src/utils/offlineCardStore.ts';
import { mergeCardsIntoMap, shouldHydrateCardDetail } from '../src/App.tsx';

function loadCanonicalCards(): BattleSpiritsCard[] {
  const gz = fs.readFileSync('public/cards.json.gz');
  const parsed = JSON.parse(zlib.gunzipSync(gz).toString('utf8')) as {
    cards: BattleSpiritsCard[];
  };
  return parsed.cards;
}

const REMINDER_BLUE =
  'If you control any Blue symbol, you can use it with just the [Soul Core].';

function makeLeavesDaggerStale(variant: 'effectText' | 'timingOnly' | 'rawCode'): BattleSpiritsCard {
  const base = loadCanonicalCards().find((c) => c.id === '26rsd11-26rsd11-012')!;
  const effects =
    variant === 'effectText'
      ? [
          { timing: 'Effect', text: 'Soul Magic: Blue' },
          {
            timing: '[Flash]',
            text: 'Target an opposing Cost 3 or less Spirit. Destroy it. Then, you can target one of your Blue Nexuses. Exhaust it. If exhausted, target an opposing Cost 5 or less Spirit. Destroy it.',
          },
        ]
      : variant === 'timingOnly'
      ? [
          { timing: 'Soul Magic: Blue', text: '' },
          {
            timing: '[Flash]',
            text: 'Target an opposing Cost 3 or less Spirit. Destroy it.',
          },
        ]
      : [
          { timing: 'Effect', text: 'Soul Magic b' },
          {
            timing: '[Flash]',
            text: 'Target an opposing Cost 3 or less Spirit. Destroy it.',
          },
        ];
  return {
    ...base,
    effects,
    isWikiLoaded: true,
    effectStatus: 'verified',
    effectVerified: true,
    completionStatus: 'complete',
  };
}

function makeLeavesDaggerFresh(): BattleSpiritsCard {
  const base = loadCanonicalCards().find((c) => c.id === '26rsd11-26rsd11-012')!;
  return {
    ...base,
    effects: [
      { timing: 'Soul Magic: Blue', text: REMINDER_BLUE },
      {
        timing: '[Flash]',
        text: 'Target an opposing Cost 3 or less Spirit. Destroy it. Then, you can target one of your Blue Nexuses. Exhaust it. If exhausted, target an opposing Cost 5 or less Spirit. Destroy it.',
      },
    ],
    isWikiLoaded: true,
    effectStatus: 'verified',
    effectVerified: true,
    completionStatus: 'complete',
  };
}

function makeStemLanceStale(): BattleSpiritsCard {
  const base = loadCanonicalCards().find((c) => c.id === '26rsd11-26rsd06-013')!;
  return {
    ...base,
    effects: [
      {
        timing: 'Soul Magic: Blue',
        text: '[Flash] Target an opposing Cost 4 or below Spirit. Destroy it. When choosing the target, you can target one of your Nexuses. Destroy it. For each cost of the Nexus destroyed, the target cost increases by +1 instead.',
      },
    ],
    isWikiLoaded: true,
    effectStatus: 'verified',
    effectVerified: true,
    completionStatus: 'complete',
  };
}

function makeStemLanceFresh(): BattleSpiritsCard {
  const base = loadCanonicalCards().find((c) => c.id === '26rsd11-26rsd06-013')!;
  return {
    ...base,
    effects: [
      {
        timing: 'Soul Magic: Blue',
        text: `${REMINDER_BLUE} [Flash] Target an opposing Cost 4 or below Spirit. Destroy it. When choosing the target, you can target one of your Nexuses. Destroy it. For each cost of the Nexus destroyed, the target cost increases by +1 instead.`,
      },
    ],
    isWikiLoaded: true,
    effectStatus: 'verified',
    effectVerified: true,
    completionStatus: 'complete',
  };
}

test('1 & 2. Stale Leaves Dagger and Stem Lance IndexedDB entries are detected and flagged for re-hydration', () => {
  for (const variant of ['effectText', 'timingOnly', 'rawCode'] as const) {
    const staleLeaves = makeLeavesDaggerStale(variant);
    assert.equal(isStaleSoulMagicHydration(staleLeaves), true, `Leaves variant=${variant}`);
    assert.equal(shouldHydrateCardDetail(staleLeaves), true, `Leaves shouldHydrate=${variant}`);
  }

  const staleStem = makeStemLanceStale();
  assert.equal(isStaleSoulMagicHydration(staleStem), true);
  assert.equal(shouldHydrateCardDetail(staleStem), true);

  // Stale Purple broken reminder with missing [Soul Core] is also detected
  assert.equal(
    isStaleSoulMagicHydration({
      effects: [
        {
          timing:
            'Soul Magic p [Purple] If you control any Purple symbol, you can use it with just the .',
          text: '[Flash] Target an opposing Spirit.',
        },
      ],
    }),
    true
  );
});

test('3, 4 & 5. Fresh complete Leaves Dagger, Stem Lance, and reminder-in-later-entry cards are NOT re-fetched', () => {
  const freshLeaves = makeLeavesDaggerFresh();
  assert.equal(isStaleSoulMagicHydration(freshLeaves), false);
  assert.equal(shouldHydrateCardDetail(freshLeaves), false);

  const freshStem = makeStemLanceFresh();
  assert.equal(isStaleSoulMagicHydration(freshStem), false);
  assert.equal(shouldHydrateCardDetail(freshStem), false);

  // Valid reminder located in effects[1] instead of effects[0] prevents unnecessary re-hydration
  const reminderInSecondEntry: BattleSpiritsCard = {
    ...freshLeaves,
    effects: [
      { timing: 'Soul Magic: Blue', text: '[Team: Blue Beat]' },
      { timing: 'Rule', text: REMINDER_BLUE },
    ],
  };
  assert.equal(isStaleSoulMagicHydration(reminderInSecondEntry), false);
  assert.equal(shouldHydrateCardDetail(reminderInSecondEntry), false);
});

test('6, 7 & 8. Recovery replaces stale entries cleanly with no duplicates while preserving Leaves Dagger and Stem Lance paragraph structures', () => {
  const staleLeaves = makeLeavesDaggerStale('effectText');
  const freshLeaves = makeLeavesDaggerFresh();
  const recoveredLeavesMap = mergeCardsIntoMap(
    { [staleLeaves.id]: staleLeaves },
    [freshLeaves],
    { preferExisting: true }
  ).next;
  const recoveredLeaves = recoveredLeavesMap[staleLeaves.id];
  assert.equal(recoveredLeaves.isWikiLoaded, true);
  assert.equal(recoveredLeaves.effects.length, 2, 'Leaves Dagger must keep separate Flash paragraph');
  assert.equal(recoveredLeaves.effects[0].timing, 'Soul Magic: Blue');
  assert.equal(recoveredLeaves.effects[0].text, REMINDER_BLUE);
  assert.equal(recoveredLeaves.effects[1].timing, '[Flash]');
  assert.equal(
    (JSON.stringify(recoveredLeaves.effects).match(/If you control any Blue symbol/gi) || []).length,
    1,
    'Leaves Dagger must contain exactly 1 reminder sentence'
  );
  assert.equal(shouldHydrateCardDetail(recoveredLeaves), false);

  const staleStem = makeStemLanceStale();
  const freshStem = makeStemLanceFresh();
  const recoveredStemMap = mergeCardsIntoMap(
    { [staleStem.id]: staleStem },
    [freshStem],
    { preferExisting: true }
  ).next;
  const recoveredStem = recoveredStemMap[staleStem.id];
  assert.equal(recoveredStem.isWikiLoaded, true);
  assert.equal(recoveredStem.effects.length, 1, 'Stem Lance must preserve combined paragraph structure');
  assert.equal(recoveredStem.effects[0].timing, 'Soul Magic: Blue');
  assert.ok(recoveredStem.effects[0].text.includes(REMINDER_BLUE));
  assert.ok(recoveredStem.effects[0].text.includes('[Flash] Target an opposing Cost 4 or below Spirit.'));
  assert.equal(
    (JSON.stringify(recoveredStem.effects).match(/If you control any Blue symbol/gi) || []).length,
    1,
    'Stem Lance must contain exactly 1 reminder sentence'
  );
  assert.equal(shouldHydrateCardDetail(recoveredStem), false);
});

test('9. Stale incoming hydration or failed fetch never destroys bundled Japanese catalog records', () => {
  const cards = loadCanonicalCards();
  const baseLeaves = cards.find((c) => c.id === '26rsd11-26rsd11-012')!;
  const bundledJpLeaves: BattleSpiritsCard = {
    ...baseLeaves,
    isWikiLoaded: false,
    effects: baseLeaves.jpEffects ? baseLeaves.jpEffects.map((e) => ({ ...e })) : [],
  };
  const staleLeaves = makeLeavesDaggerStale('effectText');

  // Even without preferExisting, stale incoming isWikiLoaded: true must NOT override bundled JP record
  const merged = mergeCardsIntoMap(
    { [bundledJpLeaves.id]: bundledJpLeaves },
    [staleLeaves],
    { preserveSetCode: true }
  ).next;
  const result = merged[bundledJpLeaves.id];
  assert.equal(result.isWikiLoaded, false, 'Must not pin isWikiLoaded=true from stale response');
  assert.equal(result.effects[0].timing, '《ソウルマジック：青》');
  assert.equal(result.effects[0].text, '自分の青シンボルがあれば[Soul Core]だけで使用できる。');
  assert.equal(result.effects[1].timing, '[フラッシュ]');
});

test('10. Unrelated cached records and saved decks are preserved without database resets', () => {
  const storeSrc = fs.readFileSync('src/utils/offlineCardStore.ts', 'utf8');
  assert.equal(/deleteDatabase|objectStore\.clear|store\.clear/i.test(storeSrc), false);

  const cards = loadCanonicalCards();
  const baseLeaves = cards.find((c) => c.id === '26rsd11-26rsd11-012')!;
  const bundledJpLeaves: BattleSpiritsCard = {
    ...baseLeaves,
    isWikiLoaded: false,
    effects: baseLeaves.jpEffects ? baseLeaves.jpEffects.map((e) => ({ ...e })) : [],
  };
  const unrelatedCard: BattleSpiritsCard = {
    ...cards.find((c) => c.id === '26rbs01-26rbs01-111')!,
    isWikiLoaded: true,
    flavorText: 'Keep me cached',
  };
  const staleLeaves = makeLeavesDaggerStale('effectText');
  const prev = { [bundledJpLeaves.id]: bundledJpLeaves };
  const merged = mergeCardsIntoMap(prev, [staleLeaves, unrelatedCard], {
    preferExisting: true,
  }).next;

  // Unrelated complete cached card preserved untouched
  assert.equal(merged[unrelatedCard.id].flavorText, 'Keep me cached');
  assert.equal(merged[unrelatedCard.id].isWikiLoaded, true);
  assert.equal(isStaleSoulMagicHydration(merged[unrelatedCard.id]), false);
  // Stale Leaves Dagger rejected so bundled JP stays intact
  assert.equal(merged[bundledJpLeaves.id].effects[0].timing, '《ソウルマジック：青》');
});

test('11 & 12. All 45 English Soul Magic records (incl. recovered 26RSD11) remain complete and preserve JP originals', () => {
  const cards = loadCanonicalCards();
  let enCount = 0;
  for (const c of cards) {
    if (c.effects?.some((e) => /^Soul Magic: (Red|Purple|Green|White|Yellow|Blue)$/.test(e.timing || ''))) {
      enCount++;
      assert.equal(
        isStaleSoulMagicHydration(c),
        false,
        `Complete EN Soul Magic card must not be flagged stale: ${c.id}`
      );
    }
  }
  assert.equal(enCount, 48);

  for (const jpId of ['26rsd11-26rsd11-012', '26rsd11-26rsd06-013']) {
    const recovered = cards.find((c) => c.id === jpId)!;
    assert.equal(recovered.effects[0].timing, 'Soul Magic: Blue');
    assert.equal(recovered.effects[0].text, REMINDER_BLUE);
    assert.equal(recovered.jpEffects?.[0]?.timing, '《ソウルマジック：青》');
    assert.equal(recovered.jpEffects?.[0]?.text, '自分の青シンボルがあれば[Soul Core]だけで使用できる。');
    assert.equal(isStaleSoulMagicHydration(recovered), false);
  }
});

test('Normal and comparison views share the corrected requestCardHydration / EffectTextWithSymbols path', () => {
  const appSrc = fs.readFileSync('src/App.tsx', 'utf8');
  assert.ok(appSrc.includes('requestCardHydration(activeSelectedCard)'));
  assert.ok(appSrc.includes('shouldHydrateCardDetail(targetCard)'));
  assert.ok(appSrc.includes('isStaleSoulMagicHydration(card)'));

  const detailSrc = fs.readFileSync('src/components/CardDetailSheet.tsx', 'utf8');
  const timingCalls = (detailSrc.match(/<EffectTextWithSymbols\s+text=\{eff\.timing\}\s*\/>/g) || []).length;
  const textCalls = (detailSrc.match(/<EffectTextWithSymbols\s+text=\{eff\.text\}\s*\/>/g) || []).length;
  assert.ok(timingCalls >= 2, 'Both normal and compare views must render eff.timing');
  assert.ok(textCalls >= 2, 'Both normal and compare views must render eff.text');
});
