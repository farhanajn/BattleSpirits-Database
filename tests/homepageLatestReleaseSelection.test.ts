import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card';
import {
  CatalogMenuView,
  hasEligibleHeroArtwork,
  resolveLatestSetFeaturedCard,
} from '../src/components/CatalogMenuView';
import {
  resolveSetReleaseInfo,
  selectLatestReleasedProductSet,
} from '../src/utils/setChronology';

const cardsGzPath = path.resolve(process.cwd(), 'public/cards.json.gz');
const realCatalog = JSON.parse(zlib.gunzipSync(fs.readFileSync(cardsGzPath)).toString('utf8')) as {
  sets: ProductSet[];
  cards: BattleSpiritsCard[];
};
const REAL_SETS: ProductSet[] = realCatalog.sets;
const REAL_CARDS: BattleSpiritsCard[] = realCatalog.cards;
const REAL_CARDS_BY_ID: Record<string, BattleSpiritsCard> = {};
for (const card of REAL_CARDS) {
  REAL_CARDS_BY_ID[card.id] = card;
}

function makeSet(overrides: Partial<ProductSet> & Pick<ProductSet, 'setCode'>): ProductSet {
  return {
    setCode: overrides.setCode,
    category: overrides.category || 'Standard Booster',
    name: overrides.name || overrides.setCode,
    jpName: overrides.jpName || '',
    productType: overrides.productType || 'Booster Set',
    releaseDate: overrides.releaseDate ?? '',
    formats: overrides.formats || ['Standard', 'Eternal'],
    blockLabel: overrides.blockLabel || 'Standard Format',
    tagline: overrides.tagline || `${overrides.setCode} tagline`,
    featuredCardId: overrides.featuredCardId || `${overrides.setCode.toLowerCase()}-001`,
    colors: overrides.colors || ['Red'],
    totalCardsInSet: overrides.totalCardsInSet ?? 0,
    wikiUrl: overrides.wikiUrl || `https://battle-spirits.fandom.com/wiki/${overrides.setCode}`,
    isLatestStandard: overrides.isLatestStandard,
    isLatestEternal: overrides.isLatestEternal,
  };
}

test('Phase E.6-P5.0: All Formats selects 26RSD11 and Standard Format selects 26RBS03 as of Dec 24, 2026', () => {
  const allLatest = selectLatestReleasedProductSet(REAL_SETS, {
    format: 'All',
    referenceDate: '2026-12-24',
  });
  assert.ok(allLatest, 'All Formats must select a released set');
  assert.equal(allLatest.setCode, '26RSD11');
  assert.equal(resolveSetReleaseInfo('26RSD11', allLatest).sortKey, 20261219);

  const stdLatest = selectLatestReleasedProductSet(REAL_SETS, {
    format: 'Standard',
    referenceDate: '2026-12-24',
  });
  assert.ok(stdLatest, 'Standard Format must select a released booster');
  assert.equal(stdLatest.setCode, '26RBS03');
  assert.equal(resolveSetReleaseInfo('26RBS03', stdLatest).sortKey, 20261017);

  // Eternal Format dynamically resolves to BS77 (Nov 21, 2026) without hardcoding
  const etLatest = selectLatestReleasedProductSet(REAL_SETS, {
    format: 'Eternal',
    referenceDate: '2026-12-24',
  });
  assert.ok(etLatest, 'Eternal Format must select a released Eternal-only set');
  assert.equal(etLatest.setCode, 'BS77');
  assert.equal(resolveSetReleaseInfo('BS77', etLatest).sortKey, 20261121);
});

test('Phase E.6-P5.0: 26RSD12 and 26RCB02 are excluded before Dec 26, 2026 and eligible on Dec 26, 2026', () => {
  // Before Dec 26 (Dec 24 & Dec 25): neither 26RSD12 nor 26RCB02 may be selected
  for (const refDate of ['2026-12-24', '2026-12-25']) {
    const allPick = selectLatestReleasedProductSet(REAL_SETS, {
      format: 'All',
      referenceDate: refDate,
    });
    assert.equal(allPick?.setCode, '26RSD11', `All Formats on ${refDate} must still pick 26RSD11`);
    assert.notEqual(allPick?.setCode, '26RSD12');
    assert.notEqual(allPick?.setCode, '26RCB02');

    const stdPick = selectLatestReleasedProductSet(REAL_SETS, {
      format: 'Standard',
      referenceDate: refDate,
    });
    assert.equal(stdPick?.setCode, '26RBS03', `Standard Format on ${refDate} must still pick 26RBS03`);
  }

  // On Dec 26, 2026: isolate 26RSD12 alone (excluding 26RCB02) -> becomes eligible in All Formats, not Standard booster
  const withoutRcb02 = REAL_SETS.filter((s) => s.setCode !== '26RCB02');
  assert.equal(
    selectLatestReleasedProductSet(withoutRcb02, {
      format: 'All',
      referenceDate: '2026-12-26',
    })?.setCode,
    '26RSD12'
  );
  assert.equal(
    selectLatestReleasedProductSet(withoutRcb02, {
      format: 'Standard',
      referenceDate: '2026-12-26',
    })?.setCode,
    '26RBS03',
    '26RSD12 is a Standard Starter so it must not take the Standard booster slot'
  );

  // On Dec 26, 2026: isolate 26RCB02 alone (excluding 26RSD12) -> becomes eligible in All Formats & Standard booster
  const withoutRsd12 = REAL_SETS.filter((s) => s.setCode !== '26RSD12');
  assert.equal(
    selectLatestReleasedProductSet(withoutRsd12, {
      format: 'All',
      referenceDate: '2026-12-26',
    })?.setCode,
    '26RCB02'
  );
  assert.equal(
    selectLatestReleasedProductSet(withoutRsd12, {
      format: 'Standard',
      referenceDate: '2026-12-26',
    })?.setCode,
    '26RCB02'
  );

  // On Dec 26, 2026 with both present: deterministic tie-break yields the exact same winner regardless of order
  const pickForward = selectLatestReleasedProductSet(REAL_SETS, {
    format: 'All',
    referenceDate: '2026-12-26',
  });
  const pickReversed = selectLatestReleasedProductSet([...REAL_SETS].reverse(), {
    format: 'All',
    referenceDate: '2026-12-26',
  });
  assert.ok(pickForward?.setCode === '26RCB02' || pickForward?.setCode === '26RSD12');
  assert.equal(pickForward?.setCode, pickReversed?.setCode);
  assert.equal(pickForward?.setCode, '26RCB02');

  // If 26RCB02 were marked excluded (e.g. BSS01-like or absent), 26RSD12 wins cleanly
  const rcb02NonEligible = REAL_SETS.map((s) =>
    s.setCode === '26RCB02' ? { ...s, setCode: 'BSS01' } : s
  );
  assert.equal(
    selectLatestReleasedProductSet(rcb02NonEligible, {
      format: 'All',
      referenceDate: '2026-12-26',
    })?.setCode,
    '26RSD12'
  );
});

test('Phase E.6-P5.0: future releases never outrank released products across All and Standard formats', () => {
  const futureAll = selectLatestReleasedProductSet(REAL_SETS, {
    format: 'All',
    referenceDate: '2026-12-24',
  });
  const futureCodes = ['26RSD12', '26RCB02', '26RBS04', '26RCB03', '26RSD13', '26REB01', '26RSD14'];
  assert.ok(futureAll && !futureCodes.includes(futureAll.setCode));

  const synthetic = [
    makeSet({ setCode: 'SET-OLD', releaseDate: '2026-08-01', category: 'Standard Booster' }),
    makeSet({ setCode: 'SET-FUT', releaseDate: '2029-05-01', category: 'Standard Booster' }),
  ];
  assert.equal(
    selectLatestReleasedProductSet(synthetic, {
      format: 'All',
      referenceDate: '2026-12-24',
    })?.setCode,
    'SET-OLD'
  );
  assert.equal(
    selectLatestReleasedProductSet(synthetic, {
      format: 'Standard',
      referenceDate: '2026-12-24',
    })?.setCode,
    'SET-OLD'
  );
});

test('Phase E.6-P5.0: newer Standard booster outranks older Standard booster, and newer non-Standard set never hijacks Standard', () => {
  const sets: ProductSet[] = [
    makeSet({
      setCode: '26RBS01',
      category: 'Standard Booster',
      releaseDate: 'Apr 2026',
      formats: ['Standard', 'Eternal'],
      isLatestStandard: true,
    }),
    makeSet({
      setCode: '26RBS03',
      category: 'Standard Booster',
      releaseDate: '2026-10-17',
      formats: ['Standard', 'Eternal'],
    }),
    makeSet({
      setCode: 'BS77',
      category: 'Booster',
      releaseDate: '21st November 2026',
      formats: ['Eternal'],
      isLatestEternal: true,
    }),
    makeSet({
      setCode: '26RSD11',
      category: 'Standard Starter',
      productType: 'Starter Deck',
      releaseDate: '2026-12-19',
      formats: ['Standard', 'Eternal'],
    }),
  ];

  // Even with outdated isLatestStandard: true on 26RBS01, 26RBS03 wins Standard
  assert.equal(
    selectLatestReleasedProductSet(sets, {
      format: 'Standard',
      referenceDate: '2026-12-24',
    })?.setCode,
    '26RBS03'
  );
  // Newer Eternal BS77 and Starter 26RSD11 must not hijack Standard
  assert.equal(
    selectLatestReleasedProductSet(sets, {
      format: 'All',
      referenceDate: '2026-12-24',
    })?.setCode,
    '26RSD11'
  );

  // Adding a newer Eternal-only product (e.g. BS78 on Dec 22, 2026) changes All & Eternal but never Standard
  const withNewEternal = [
    ...sets,
    makeSet({
      setCode: 'BS78',
      category: 'Booster',
      releaseDate: '2026-12-22',
      formats: ['Eternal'],
    }),
  ];
  assert.equal(
    selectLatestReleasedProductSet(withNewEternal, {
      format: 'All',
      referenceDate: '2026-12-24',
    })?.setCode,
    'BS78'
  );
  assert.equal(
    selectLatestReleasedProductSet(withNewEternal, {
      format: 'Eternal',
      referenceDate: '2026-12-24',
    })?.setCode,
    'BS78'
  );
  assert.equal(
    selectLatestReleasedProductSet(withNewEternal, {
      format: 'Standard',
      referenceDate: '2026-12-24',
    })?.setCode,
    '26RBS03'
  );
});

test('Phase E.6-P5.0: missing and invalid dates do not crash selection', () => {
  const messySets: ProductSet[] = [
    makeSet({ setCode: 'BAD-EMPTY', releaseDate: '' }),
    makeSet({ setCode: 'BAD-GARBAGE', releaseDate: 'TBA soon' }),
    makeSet({ setCode: 'BAD-ISO-MONTH', releaseDate: '2026-13-45' }),
    makeSet({ setCode: 'BAD-FEB-30', releaseDate: '2026-02-30' }),
    makeSet({ setCode: 'BAD-WORD-DATE', releaseDate: 'February 31st, 2026' }),
    makeSet({ setCode: '', releaseDate: '2026-12-20' }),
    makeSet({ setCode: 'GOOD-SET', releaseDate: '2026-10-10' }),
  ];

  assert.equal(
    selectLatestReleasedProductSet(messySets, {
      format: 'All',
      referenceDate: '2026-12-24',
    })?.setCode,
    'GOOD-SET'
  );
  assert.equal(
    selectLatestReleasedProductSet(messySets, {
      format: 'Standard',
      referenceDate: 'invalid-ref-date',
    })?.setCode,
    'GOOD-SET'
  );
  assert.equal(
    selectLatestReleasedProductSet(
      [makeSet({ setCode: 'ONLY-BAD', releaseDate: 'not-a-date' })],
      { format: 'All', referenceDate: '2026-12-24' }
    ),
    null
  );
  assert.equal(
    selectLatestReleasedProductSet([], { format: 'All', referenceDate: '2026-12-24' }),
    null
  );
});

test('Phase E.6-P5.0: equal release dates produce deterministic results independent of array order', () => {
  const tiedExplicit: ProductSet[] = [
    makeSet({ setCode: 'ZZ-SET', releaseDate: '2026-12-20', category: 'Standard Booster' }),
    makeSet({ setCode: 'AA-SET', releaseDate: '2026-12-20', category: 'Standard Booster' }),
    makeSet({ setCode: 'MM-SET', releaseDate: '2026-12-20', category: 'Standard Booster' }),
  ];
  const order1 = selectLatestReleasedProductSet(tiedExplicit, {
    format: 'All',
    referenceDate: '2026-12-24',
  });
  const order2 = selectLatestReleasedProductSet([...tiedExplicit].reverse(), {
    format: 'All',
    referenceDate: '2026-12-24',
  });
  const order3 = selectLatestReleasedProductSet([tiedExplicit[2], tiedExplicit[0], tiedExplicit[1]], {
    format: 'All',
    referenceDate: '2026-12-24',
  });
  assert.equal(order1?.setCode, 'AA-SET');
  assert.equal(order2?.setCode, 'AA-SET');
  assert.equal(order3?.setCode, 'AA-SET');

  // Explicit-day precision breaks a tie against a month-only estimate landing on the same numeric key
  const precisionTie: ProductSet[] = [
    makeSet({ setCode: 'AA-MONTH-ONLY', releaseDate: 'Dec 2026', category: 'Standard Booster' }),
    makeSet({ setCode: 'ZZ-EXACT-DAY', releaseDate: '2026-12-15', category: 'Standard Booster' }),
  ];
  assert.equal(
    selectLatestReleasedProductSet(precisionTie, {
      format: 'All',
      referenceDate: '2026-12-24',
    })?.setCode,
    'ZZ-EXACT-DAY'
  );
});

test('Phase E.6-P5.0: CatalogMenuView preserves layout and navigation while displaying 26RSD11 (All) and 26RBS03 (Standard)', () => {
  const dec24LocalMs = new Date(2026, 11, 24, 10, 0, 0).getTime();

  const allHtml = renderToStaticMarkup(
    React.createElement(CatalogMenuView, {
      productSets: REAL_SETS,
      cards: REAL_CARDS.slice(0, 120),
      cardsById: REAL_CARDS_BY_ID,
      activeDeckQtyMap: {},
      activeFormat: 'All',
      rotationNowMs: dec24LocalMs,
      onChangeFormat: () => {},
      onOpenSetInSearch: () => {},
      onOpenSearch: () => {},
      onSelectCard: () => {},
      onAddToDeck: () => {},
    })
  );

  assert.ok(allHtml.includes('Open 26RSD11 Cards'), 'All Formats hero must open 26RSD11');
  assert.ok(allHtml.includes('Explore 26RSD11'), 'All Formats explore button must target 26RSD11');
  assert.ok(allHtml.includes('Dec 19, 2026'), 'All Formats hero must display official date Dec 19, 2026');
  assert.ok(allHtml.includes('Search Cards'));
  assert.ok(allHtml.includes('Featured Cards'));
  assert.ok(allHtml.includes('All Product Sets Directory'));
  assert.equal(allHtml.includes('Open BS77 Cards'), false, 'BS77 must no longer be All Formats latest release');

  const stdHtml = renderToStaticMarkup(
    React.createElement(CatalogMenuView, {
      productSets: REAL_SETS,
      cards: REAL_CARDS.slice(0, 120),
      cardsById: REAL_CARDS_BY_ID,
      activeDeckQtyMap: {},
      activeFormat: 'Standard',
      rotationNowMs: dec24LocalMs,
      onChangeFormat: () => {},
      onOpenSetInSearch: () => {},
      onOpenSearch: () => {},
      onSelectCard: () => {},
      onAddToDeck: () => {},
    })
  );

  assert.ok(stdHtml.includes('Open 26RBS03 Cards'), 'Standard hero must open 26RBS03');
  assert.ok(stdHtml.includes('Explore 26RBS03'), 'Standard explore button must target 26RBS03');
  assert.ok(stdHtml.includes('Oct 17, 2026'), 'Standard hero must display official date Oct 17, 2026');
  assert.ok(stdHtml.includes('Standard Format Highlights'));
  assert.equal(stdHtml.includes('Open 26RBS01 Cards'), false, '26RBS01 must no longer be Standard latest release');

  // Verify CatalogMenuView no longer contains hardcoded 26RBS01 or BS77 latest-release overrides
  const src = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/CatalogMenuView.tsx'),
    'utf8'
  );
  assert.equal(src.includes("s.setCode === '26RBS01'"), false);
  assert.equal(src.includes("s.setCode === 'BS77'"), false);
  assert.equal(src.includes('2026-12-24'), false, 'Must not hardcode December 24 cutoff');
});

function makeCard(
  overrides: Partial<BattleSpiritsCard> & Pick<BattleSpiritsCard, 'id' | 'cardNumber' | 'setCode'>
): BattleSpiritsCard {
  return {
    id: overrides.id,
    cardNumber: overrides.cardNumber,
    setCode: overrides.setCode,
    setName: overrides.setName || overrides.setCode,
    name: overrides.name || overrides.cardNumber,
    jpName: overrides.jpName || 'テスト',
    color: overrides.color || 'Blue',
    type: overrides.type || 'Spirit',
    rarity: overrides.rarity || 'R',
    formats: overrides.formats || ['Standard', 'Eternal'],
    blockIcon: overrides.blockIcon || 'Block A',
    cost: overrides.cost ?? 3,
    reduction: overrides.reduction || {},
    symbols: overrides.symbols || { Blue: 1 },
    families: overrides.families || [],
    effects: overrides.effects || [],
    keywords: overrides.keywords || [],
    flavorText: '',
    illustrator: '',
    artworkImage:
      overrides.artworkImage !== undefined
        ? overrides.artworkImage
        : `/api/wiki/image?file=${overrides.cardNumber}.png`,
    artworkStatus: overrides.artworkStatus ?? 'verified',
    artworkVerified: overrides.artworkVerified ?? true,
    artVariant: overrides.artVariant || 'dragon',
    wikiUrl: '',
    rulings: [],
  };
}

test('Phase E.6-P5.2 / P6.2: 26RSD11 now renders verified 26RSD11-001 hero artwork while metadata-only sets still render placeholder', () => {
  const dec24LocalMs = new Date(2026, 11, 24, 10, 0, 0).getTime();

  // Direct helper check against the full real catalog: 26RSD11 now resolves to its own first verified card
  const rsd11Set = REAL_SETS.find((s) => s.setCode === '26RSD11')!;
  const rsd11HeroCard = resolveLatestSetFeaturedCard(rsd11Set, REAL_CARDS, REAL_CARDS_BY_ID);
  assert.ok(rsd11HeroCard, '26RSD11 must resolve to its own verified card');
  assert.equal(rsd11HeroCard.id, '26rsd11-26rsd11-001');
  assert.equal(rsd11HeroCard.setCode, '26RSD11');
  assert.equal(rsd11HeroCard.cardNumber, '26RSD11-001');
  assert.equal(
    rsd11HeroCard.artworkImage,
    'https://www.battlespirits.com/images/cardlist/26RSD11-001.webp?v2'
  );

  // Extract hero section markup when rendering CatalogMenuView for All Formats
  const allHtml = renderToStaticMarkup(
    React.createElement(CatalogMenuView, {
      productSets: REAL_SETS,
      cards: REAL_CARDS,
      cardsById: REAL_CARDS_BY_ID,
      activeDeckQtyMap: {},
      activeFormat: 'All',
      rotationNowMs: dec24LocalMs,
      onChangeFormat: () => {},
      onOpenSetInSearch: () => {},
      onOpenSearch: () => {},
      onSelectCard: () => {},
      onAddToDeck: () => {},
    })
  );

  const heroMatch = allHtml.match(/<section class="bg-white border border-slate-200 rounded-3xl overflow-hidden">[\s\S]*?<\/section>/);
  assert.ok(heroMatch, 'Hero section must render');
  const heroHtml = heroMatch[0];

  assert.equal(heroHtml.includes('data-testid="latest-set-hero-placeholder"'), false, '26RSD11 now has verified offline cards so placeholder must not show');
  assert.equal(heroHtml.includes('Petristar'), false, 'Hero must NOT render unrelated Petristar card');
  assert.equal(heroHtml.includes('26RBS01-001'), false, 'Hero must NOT render unrelated 26RBS01-001 card');
  assert.ok(heroHtml.includes('26RSD11-001'));
  assert.ok(heroHtml.includes('https://www.battlespirits.com/images/cardlist/26RSD11-001.webp?v2'));
  assert.ok(heroHtml.includes('Anime Starter: The Great Swordsman of Azure Wind'));
  assert.ok(heroHtml.includes('Standard Format Starter'));
  assert.ok(heroHtml.includes('Dec 19, 2026'));

  // Responsive layout & navigation preserved
  assert.ok(heroHtml.includes('lg:col-span-6'));
  assert.ok(heroHtml.includes('min-h-[220px] sm:min-h-[280px] lg:h-full'));
  assert.ok(heroHtml.includes('Open 26RSD11 Cards'));
  assert.ok(heroHtml.includes('Search Cards'));
  assert.ok(heroHtml.includes('href="https://battle-spirits.fandom.com/wiki/26RSD11"'));

  // If no 26RSD11 cards are loaded into the view, placeholder fallback still protects against cross-set artwork
  const emptyRsd11Html = renderToStaticMarkup(
    React.createElement(CatalogMenuView, {
      productSets: REAL_SETS,
      cards: REAL_CARDS.slice(0, 120),
      cardsById: {},
      activeDeckQtyMap: {},
      activeFormat: 'All',
      rotationNowMs: dec24LocalMs,
      onChangeFormat: () => {},
      onOpenSetInSearch: () => {},
      onOpenSearch: () => {},
      onSelectCard: () => {},
      onAddToDeck: () => {},
    })
  );
  const emptyHero = emptyRsd11Html.match(/<section class="bg-white border border-slate-200 rounded-3xl overflow-hidden">[\s\S]*?<\/section>/)?.[0] || '';
  assert.ok(emptyHero.includes('data-testid="latest-set-hero-placeholder"'), 'Placeholder must render when set has no available offline cards');
  assert.equal(emptyHero.includes('Petristar'), false);
  assert.ok(emptyHero.includes('Starter Deck'));
  assert.ok(emptyHero.includes('No offline card artwork available yet'));
  const placeholderMatch = emptyHero.match(/<button[^>]*data-testid="latest-set-hero-placeholder"[\s\S]*?<\/button>/);
  assert.ok(placeholderMatch, 'Placeholder button markup must exist');
  assert.equal(placeholderMatch[0].includes('<img'), false, 'Placeholder must not emit broken/unverified <img> tags');
});

test('Phase E.6-P5.2: existing sets with valid local card artwork preserve normal hero card rendering', () => {
  const dec24LocalMs = new Date(2026, 11, 24, 10, 0, 0).getTime();

  const stdSet = REAL_SETS.find((s) => s.setCode === '26RBS03')!;
  const stdCard = resolveLatestSetFeaturedCard(stdSet, REAL_CARDS, REAL_CARDS_BY_ID);
  assert.equal(stdCard?.setCode, '26RBS03');
  assert.equal(stdCard?.cardNumber, '26RBS03-001');

  const etSet = REAL_SETS.find((s) => s.setCode === 'BS77')!;
  const etCard = resolveLatestSetFeaturedCard(etSet, REAL_CARDS, REAL_CARDS_BY_ID);
  assert.equal(etCard?.setCode, 'BS77');
  assert.equal(etCard?.cardNumber, 'BS77-001');

  const stdHtml = renderToStaticMarkup(
    React.createElement(CatalogMenuView, {
      productSets: REAL_SETS,
      cards: REAL_CARDS,
      cardsById: REAL_CARDS_BY_ID,
      activeDeckQtyMap: {},
      activeFormat: 'Standard',
      rotationNowMs: dec24LocalMs,
      onChangeFormat: () => {},
      onOpenSetInSearch: () => {},
      onOpenSearch: () => {},
      onSelectCard: () => {},
      onAddToDeck: () => {},
    })
  );
  const stdHero = stdHtml.match(/<section class="bg-white border border-slate-200 rounded-3xl overflow-hidden">[\s\S]*?<\/section>/)?.[0] || '';
  assert.equal(stdHero.includes('data-testid="latest-set-hero-placeholder"'), false, '26RBS03 must render real card artwork');
  assert.ok(stdHero.includes('26RBS03-001'));
  assert.ok(stdHero.includes('Oct 17, 2026'));
  assert.ok(stdHero.includes('Open 26RBS03 Cards'));

  const etHtml = renderToStaticMarkup(
    React.createElement(CatalogMenuView, {
      productSets: REAL_SETS,
      cards: REAL_CARDS,
      cardsById: REAL_CARDS_BY_ID,
      activeDeckQtyMap: {},
      activeFormat: 'Eternal',
      rotationNowMs: dec24LocalMs,
      onChangeFormat: () => {},
      onOpenSetInSearch: () => {},
      onOpenSearch: () => {},
      onSelectCard: () => {},
      onAddToDeck: () => {},
    })
  );
  const etHero = etHtml.match(/<section class="bg-white border border-slate-200 rounded-3xl overflow-hidden">[\s\S]*?<\/section>/)?.[0] || '';
  assert.equal(etHero.includes('data-testid="latest-set-hero-placeholder"'), false, 'BS77 must render real card artwork');
  assert.ok(etHero.includes('BS77-001'));
  assert.ok(etHero.includes('21st November 2026'));
  assert.ok(etHero.includes('Open BS77 Cards'));
});

test('Phase E.6-P5.2: generic placeholder covers future metadata-only releases with zero hardcoded set codes', () => {
  // Verify no future or specific release codes are hardcoded in CatalogMenuView.tsx
  const src = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/CatalogMenuView.tsx'),
    'utf8'
  );
  for (const code of ['26RSD11', '26RBS04', '26RCB03', '26RSD13', '26REB01', '26RSD14']) {
    assert.equal(src.includes(code), false, `CatalogMenuView must not hardcode ${code}`);
  }

  for (const code of ['26RBS04', '26RCB03', '26RSD13', '26REB01', '26RSD14']) {
    const s = REAL_SETS.find((x) => x.setCode === code)!;
    assert.ok(s, `${code} must exist in real catalog metadata`);
    assert.equal(
      resolveLatestSetFeaturedCard(s, REAL_CARDS, REAL_CARDS_BY_ID),
      null,
      `${code} must resolve to placeholder when it has 0 offline cards`
    );
  }

  // Synthetic metadata-only release renders clean set-specific placeholder
  const syntheticSet = makeSet({
    setCode: '27RBS99',
    name: 'Synthetic Horizon',
    productType: 'Booster Set',
    releaseDate: '2027-01-01',
    formats: ['Standard', 'Eternal'],
  });
  const unrelatedCard = makeCard({
    id: 'other-001',
    cardNumber: 'OTHER-001',
    setCode: 'OTHER',
    name: 'Unrelated Dragon',
  });
  const html = renderToStaticMarkup(
    React.createElement(CatalogMenuView, {
      productSets: [syntheticSet],
      cards: [unrelatedCard],
      cardsById: { [unrelatedCard.id]: unrelatedCard },
      activeDeckQtyMap: {},
      activeFormat: 'All',
      rotationNowMs: new Date(2027, 0, 10, 12, 0, 0).getTime(),
      onChangeFormat: () => {},
      onOpenSetInSearch: () => {},
      onOpenSearch: () => {},
      onSelectCard: () => {},
      onAddToDeck: () => {},
    })
  );
  const synHeroMatch = html.match(/<section class="bg-white border border-slate-200 rounded-3xl overflow-hidden">[\s\S]*?<\/section>/);
  assert.ok(synHeroMatch, 'Synthetic hero section must render');
  const synHero = synHeroMatch[0];
  assert.ok(synHero.includes('data-testid="latest-set-hero-placeholder"'));
  assert.ok(synHero.includes('27RBS99'));
  assert.ok(synHero.includes('Synthetic Horizon'));
  assert.equal(synHero.includes('Unrelated Dragon'), false, 'Hero must not render unrelated card');
});

test('Phase E.6-P5.2: invalid, missing, placeholder, unverified, and cross-set artwork are rejected cleanly', () => {
  const invalidCards: BattleSpiritsCard[] = [
    makeCard({ id: 'bad-empty', cardNumber: 'TST-001', setCode: 'TST', artworkImage: '' }),
    makeCard({ id: 'bad-garbage', cardNumber: 'TST-002', setCode: 'TST', artworkImage: 'not-a-url' }),
    makeCard({ id: 'bad-empty-host', cardNumber: 'TST-003', setCode: 'TST', artworkImage: 'https://' }),
    makeCard({ id: 'bad-svg', cardNumber: 'TST-004', setCode: 'TST', artworkImage: 'data:image/svg+xml,<svg/>' }),
    makeCard({ id: 'bad-missing', cardNumber: 'TST-005', setCode: 'TST', artworkStatus: 'missing' }),
    makeCard({ id: 'bad-unavail', cardNumber: 'TST-006', setCode: 'TST', artworkStatus: 'unavailable' }),
    makeCard({ id: 'bad-broken', cardNumber: 'TST-007', setCode: 'TST', artworkStatus: 'broken' }),
    makeCard({ id: 'bad-unverified', cardNumber: 'TST-008', setCode: 'TST', artworkVerified: false }),
  ];

  for (const c of invalidCards) {
    assert.equal(hasEligibleHeroArtwork(c), false, `Expected ${c.id} to be ineligible`);
  }

  const targetSet = makeSet({
    setCode: 'TST',
    featuredCardId: 'wrong-set-card',
    releaseDate: '2026-10-01',
  });
  const wrongSetCard = makeCard({
    id: 'wrong-set-card',
    cardNumber: 'OTH-001',
    setCode: 'OTH',
    name: 'Wrong Set Card',
  });
  const cardsById: Record<string, BattleSpiritsCard> = { [wrongSetCard.id]: wrongSetCard };
  for (const c of invalidCards) cardsById[c.id] = c;

  // All cards inside TST are invalid and featuredCardId points to another set -> null (placeholder)
  assert.equal(
    resolveLatestSetFeaturedCard(targetSet, [wrongSetCard, ...invalidCards], cardsById),
    null
  );

  // Adding a valid card in the same set falls back to that valid card (same-set preservation)
  const validSameSet = makeCard({
    id: 'tst-valid',
    cardNumber: 'TST-009',
    setCode: 'TST',
    name: 'Valid Same Set Card',
  });
  cardsById[validSameSet.id] = validSameSet;
  assert.equal(
    resolveLatestSetFeaturedCard(targetSet, [wrongSetCard, ...invalidCards, validSameSet], cardsById)?.id,
    'tst-valid'
  );

  // Explicit featuredCardId in the same set with valid artwork takes priority over earlier set cards
  const preferredFeatured = makeCard({
    id: 'tst-featured',
    cardNumber: 'TST-010',
    setCode: 'TST',
    name: 'Preferred Featured Card',
  });
  cardsById[preferredFeatured.id] = preferredFeatured;
  assert.equal(
    resolveLatestSetFeaturedCard(
      { setCode: 'TST', featuredCardId: 'tst-featured' },
      [validSameSet, preferredFeatured],
      cardsById
    )?.id,
    'tst-featured'
  );
});

test('Phase E.6-P5.4: hero release label follows activeFormat for All, Standard, and Eternal while preserving P5.0 and P5.2', () => {
  const dec24LocalMs = new Date(2026, 11, 24, 10, 0, 0).getTime();
  const extractHero = (html: string) =>
    html.match(/<section class="bg-white border border-slate-200 rounded-3xl overflow-hidden">[\s\S]*?<\/section>/)?.[0] || '';

  const renderFor = (activeFormat: 'All' | 'Standard' | 'Eternal', sets = REAL_SETS, cards = REAL_CARDS) =>
    extractHero(
      renderToStaticMarkup(
        React.createElement(CatalogMenuView, {
          productSets: sets,
          cards,
          cardsById: REAL_CARDS_BY_ID,
          activeDeckQtyMap: {},
          activeFormat,
          rotationNowMs: dec24LocalMs,
          onChangeFormat: () => {},
          onOpenSetInSearch: () => {},
          onOpenSearch: () => {},
          onSelectCard: () => {},
          onAddToDeck: () => {},
        })
      )
    );

  // All Formats -> "Latest Release", 26RSD11, verified 26RSD11-001 artwork (P6.2)
  const allHero = renderFor('All');
  assert.ok(allHero.includes('>Latest Release<'), 'All Formats must display "Latest Release"');
  assert.equal(allHero.includes('Latest Standard Release'), false, 'All Formats must not show Standard label');
  assert.equal(allHero.includes('Latest Eternal Release'), false, 'All Formats must not show Eternal label');
  assert.ok(allHero.includes('Open 26RSD11 Cards'));
  assert.ok(allHero.includes('26RSD11-001'));
  assert.equal(allHero.includes('data-testid="latest-set-hero-placeholder"'), false);

  // Standard -> "Latest Standard Release", 26RBS03, real card artwork preserved
  const stdHero = renderFor('Standard');
  assert.ok(stdHero.includes('>Latest Standard Release<'), 'Standard must display "Latest Standard Release"');
  assert.equal(stdHero.includes('Latest Eternal Release'), false, 'Standard must not show Eternal label');
  assert.ok(stdHero.includes('Open 26RBS03 Cards'));
  assert.ok(stdHero.includes('26RBS03-001'));
  assert.equal(stdHero.includes('data-testid="latest-set-hero-placeholder"'), false);

  // Eternal -> "Latest Eternal Release", BS77, real card artwork preserved
  const etHero = renderFor('Eternal');
  assert.ok(etHero.includes('>Latest Eternal Release<'), 'Eternal must display "Latest Eternal Release"');
  assert.equal(etHero.includes('Latest Standard Release'), false, 'Eternal must not show Standard label');
  assert.ok(etHero.includes('Open BS77 Cards'));
  assert.ok(etHero.includes('BS77-001'));
  assert.equal(etHero.includes('data-testid="latest-set-hero-placeholder"'), false);

  // Synthetic check: even when the latest All Formats set is Eternal-only, label must still be "Latest Release"
  const eternalOnlySet = makeSet({
    setCode: 'ET99',
    name: 'Synthetic Eternal Set',
    category: 'Booster',
    releaseDate: '2026-12-20',
    formats: ['Eternal'],
  });
  const synAllHero = renderFor('All', [eternalOnlySet], []);
  assert.ok(synAllHero.includes('>Latest Release<'), 'All Formats label must come from activeFormat, not set formats');
  assert.equal(synAllHero.includes('Latest Eternal Release'), false);
  assert.equal(synAllHero.includes('Latest Standard Release'), false);
});
