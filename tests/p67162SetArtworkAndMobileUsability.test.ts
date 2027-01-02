import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card.ts';
import {
  getDoublePrefixedFeaturedCardId,
  resolveFeaturedCardForSet,
} from '../src/utils/setMetadataSync.ts';
import {
  CatalogMenuView,
  hasEligibleHeroArtwork,
  resolveLatestSetFeaturedCard,
} from '../src/components/CatalogMenuView.tsx';

const ROOT = process.cwd();
const EXPECTED_GZIP_SHA256 =
  'fe6120afee965cc24b3dcfe311b35291bd8c872cb35c0a12f006ff4d9df27e57';
const EXPECTED_RAW_SHA256 =
  'a143437177fb2be1955e28d7c13d3817d9eb594c9eff7029afd1f9c66c7013b3';
const EXPECTED_META_SHA256 =
  '37c0682424126c687daecbd2a61f69c0994ee4c81f11742f23c2d468cdf9dd05';
const EXPECTED_OFFLINE_STORE_SHA256 =
  '2bc5132b48bc4c08a99b523597ac2e658540b103a26020f38a0e6cd341bf4a82';

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function makeCard(overrides: Partial<BattleSpiritsCard> & { id: string; setCode: string }): BattleSpiritsCard {
  return {
    cardNumber: overrides.id.toUpperCase(),
    name: `Card ${overrides.id}`,
    jpName: '',
    color: 'Red',
    colors: ['Red'],
    category: 'Spirit',
    cost: 3,
    reductions: [],
    rarity: 'C',
    families: [],
    bpByLevel: [{ level: 1, bp: 3000 }],
    effects: [],
    formats: ['Eternal'],
    artworkImage: `https://example.com/${overrides.id}.png`,
    artworkStatus: 'verified',
    artworkVerified: true,
    ...overrides,
  } as BattleSpiritsCard;
}

function loadLiveCatalog(): {
  cards: BattleSpiritsCard[];
  productSets: ProductSet[];
  cardsById: Record<string, BattleSpiritsCard>;
  gzipBuf: Buffer;
  rawBuf: Buffer;
  metaBuf: Buffer;
} {
  const gzipBuf = fs.readFileSync(path.join(ROOT, 'public/cards.json.gz'));
  const rawBuf = zlib.gunzipSync(gzipBuf);
  const metaBuf = fs.readFileSync(path.join(ROOT, 'public/cards.json.gz.meta.json'));
  const parsed = JSON.parse(rawBuf.toString('utf8')) as {
    cards: BattleSpiritsCard[];
    sets: ProductSet[];
  };
  const cardsById: Record<string, BattleSpiritsCard> = {};
  for (const card of parsed.cards) {
    cardsById[card.id] = card;
  }
  return {
    cards: parsed.cards,
    productSets: parsed.sets,
    cardsById,
    gzipBuf,
    rawBuf,
    metaBuf,
  };
}

describe('P6.7.16.2 — featured card resolution helpers', () => {
  it('computes double-prefixed counterpart only for single-prefixed IDs of the same set', () => {
    assert.equal(getDoublePrefixedFeaturedCardId('BS77', 'bs77-001'), 'bs77-bs77-001');
    assert.equal(getDoublePrefixedFeaturedCardId('26RCB02', '26rcb02-001'), '26rcb02-26rcb02-001');
    assert.equal(getDoublePrefixedFeaturedCardId('BS77', 'bs77-bs77-001'), null);
    assert.equal(getDoublePrefixedFeaturedCardId('BS77', 'bs76-001'), null);
    assert.equal(getDoublePrefixedFeaturedCardId('BS77', ''), null);
    assert.equal(getDoublePrefixedFeaturedCardId('', 'bs77-001'), null);
  });

  it('resolves exact single-prefix ID first', () => {
    const exact = makeCard({ id: 'bs50-001', setCode: 'BS50' });
    const alt = makeCard({ id: 'bs50-bs50-001', setCode: 'BS50' });
    const resolved = resolveFeaturedCardForSet(
      { setCode: 'BS50', featuredCardId: 'bs50-001' },
      { cardsById: { [exact.id]: exact, [alt.id]: alt }, isEligible: hasEligibleHeroArtwork }
    );
    assert.equal(resolved?.id, 'bs50-001');
  });

  it('resolves double-prefix ID when configured single-prefix ID is absent', () => {
    const doublePrefixed = makeCard({ id: 'bs77-bs77-001', setCode: 'BS77' });
    const fallback = makeCard({ id: 'bs77-bs77-002', setCode: 'BS77' });
    const resolved = resolveFeaturedCardForSet(
      { setCode: 'BS77', featuredCardId: 'bs77-001' },
      {
        cardsById: { [doublePrefixed.id]: doublePrefixed, [fallback.id]: fallback },
        cards: [fallback, doublePrefixed],
        isEligible: hasEligibleHeroArtwork,
      }
    );
    assert.equal(resolved?.id, 'bs77-bs77-001');
  });

  it('falls back to the first verified-artwork card in the exact same set when featured card is missing or ineligible', () => {
    const missing = makeCard({
      id: 'cb30-001',
      setCode: 'CB30',
      artworkStatus: 'missing',
      artworkVerified: false,
      artworkImage: '',
    });
    const verified = makeCard({ id: 'cb30-005', setCode: 'CB30' });
    const resolved = resolveFeaturedCardForSet(
      { setCode: 'CB30', featuredCardId: 'cb30-001' },
      {
        cardsById: { [missing.id]: missing, [verified.id]: verified },
        cards: [missing, verified],
        isEligible: hasEligibleHeroArtwork,
      }
    );
    assert.equal(resolved?.id, 'cb30-005');
  });

  it('never falls back to a card belonging to a different set', () => {
    const foreignCard = makeCard({ id: 'bs76-001', setCode: 'BS76' });
    const targetMissing = makeCard({
      id: 'bs99-001',
      setCode: 'BS99',
      artworkStatus: 'missing',
      artworkVerified: false,
      artworkImage: '',
    });

    const fromMisconfiguredFeatured = resolveFeaturedCardForSet(
      { setCode: 'BS99', featuredCardId: 'bs76-001' },
      {
        cardsById: { [foreignCard.id]: foreignCard, [targetMissing.id]: targetMissing },
        cards: [foreignCard, targetMissing],
        isEligible: hasEligibleHeroArtwork,
      }
    );
    assert.equal(fromMisconfiguredFeatured, null);

    const fromForeignFallbackOption = resolveFeaturedCardForSet(
      { setCode: 'BS99', featuredCardId: 'bs99-999' },
      {
        cardsById: { [targetMissing.id]: targetMissing },
        fallbackSameSetCard: foreignCard,
        isEligible: hasEligibleHeroArtwork,
      }
    );
    assert.equal(fromForeignFallbackOption, null);
  });
});

describe('P6.7.16.2 — real catalog resolution and preservation', () => {
  const catalog = loadLiveCatalog();

  it('preserves exact P6.7.15.6 catalog counts and artifact fingerprints', () => {
    assert.equal(catalog.cards.length, 15703);
    assert.equal(new Set(catalog.cards.map((c) => c.id)).size, 15703);
    assert.equal(catalog.productSets.length, 329);
    assert.equal(new Set(catalog.productSets.map((s) => s.setCode)).size, 329);
    assert.equal(sha256(catalog.gzipBuf), EXPECTED_GZIP_SHA256);
    assert.equal(sha256(catalog.rawBuf), EXPECTED_RAW_SHA256);
    assert.equal(sha256(catalog.metaBuf), EXPECTED_META_SHA256);
    const offlineStoreBuf = fs.readFileSync(path.join(ROOT, 'src/utils/offlineCardStore.ts'));
    assert.equal(sha256(offlineStoreBuf), EXPECTED_OFFLINE_STORE_SHA256);
  });

  it('resolves BS77 featured card via double-prefix lookup and keeps 26RCB02 on placeholder', () => {
    const bs77 = catalog.productSets.find((s) => s.setCode === 'BS77');
    assert.ok(bs77, 'BS77 ProductSet must exist');
    assert.equal(bs77.featuredCardId, 'bs77-001');
    const resolvedBs77 = resolveLatestSetFeaturedCard(bs77, catalog.cards, catalog.cardsById);
    assert.ok(resolvedBs77, 'BS77 should resolve verified artwork');
    assert.equal(resolvedBs77.id, 'bs77-bs77-001');
    assert.equal(resolvedBs77.setCode, 'BS77');

    const rcb02 = catalog.productSets.find((s) => s.setCode === '26RCB02');
    assert.ok(rcb02, '26RCB02 ProductSet must exist');
    const resolvedRcb02 = resolveLatestSetFeaturedCard(rcb02, catalog.cards, catalog.cardsById);
    assert.equal(resolvedRcb02, null);
  });

  it('renders set-specific hero placeholder for 26RCB02 without cross-set artwork', () => {
    const noop = () => {};
    const html = renderToStaticMarkup(
      React.createElement(CatalogMenuView, {
        isActive: true,
        activeFormat: 'All',
        onChangeFormat: noop,
        cards: catalog.cards,
        cardsById: catalog.cardsById,
        productSets: catalog.productSets,
        activeDeckQtyMap: {},
        onSelectCard: noop,
        onAddToDeck: noop,
        onOpenSetInSearch: noop,
        onOpenSearch: noop,
        rotationNowMs: Date.parse('2026-12-27T12:00:00Z'),
      })
    );
    assert.match(html, /data-testid="latest-set-hero-placeholder"/);
    assert.match(html, /26RCB02/);
  });

  it('never resolves cross-set artwork across all 329 ProductSet records', () => {
    const verifiedBySet = new Map<string, BattleSpiritsCard>();
    for (const card of catalog.cards) {
      if (!card.setCode || !hasEligibleHeroArtwork(card)) continue;
      const code = card.setCode.trim().toUpperCase();
      if (!verifiedBySet.has(code)) {
        verifiedBySet.set(code, card);
      }
    }

    let resolvedCount = 0;
    for (const set of catalog.productSets) {
      const code = set.setCode.trim().toUpperCase();
      const card = resolveFeaturedCardForSet(set, {
        cardsById: catalog.cardsById,
        isEligible: hasEligibleHeroArtwork,
        fallbackSameSetCard: verifiedBySet.get(code) || null,
      });
      if (card) {
        resolvedCount += 1;
        assert.equal(
          card.setCode.trim().toUpperCase(),
          code,
          `Set ${set.setCode} resolved artwork from wrong set ${card.setCode}`
        );
      }
    }
    assert.ok(resolvedCount > 0, 'Expected at least one set with verified artwork');
  });
});

describe('P6.7.16.2 — mobile usability, Grid artwork, contrast, and typography markup', () => {
  const catalogMenuSrc = fs.readFileSync(
    path.join(ROOT, 'src/components/CatalogMenuView.tsx'),
    'utf8'
  );
  const unifiedPanelSrc = fs.readFileSync(
    path.join(ROOT, 'src/components/UnifiedSetMatchesPanel.tsx'),
    'utf8'
  );
  const appSrc = fs.readFileSync(path.join(ROOT, 'src/App.tsx'), 'utf8');

  it('enforces >=44px touch targets on key mobile controls', () => {
    assert.match(catalogMenuSrc, /aria-label="Filter catalog by format"[\s\S]{0,600}min-h-\[44px\]/);
    assert.match(catalogMenuSrc, /aria-label="Featured cards display mode"[\s\S]{0,400}min-h-\[44px\]/);
    assert.match(catalogMenuSrc, /onClick=\{\(\) => void handleChangeFeaturedMode\('latest'\)\}[\s\S]{0,200}min-h-\[44px\]/);
    assert.match(catalogMenuSrc, /min-h-\[44px\][^"]*"[\s\S]{0,120}Explore \{latestSet\.setCode\}/);
    assert.match(catalogMenuSrc, /setSetViewMode\('list'\)[\s\S]{0,220}min-h-\[44px\]/);
    assert.match(catalogMenuSrc, /setSetViewMode\('grid'\)[\s\S]{0,220}min-h-\[44px\]/);
    assert.match(unifiedPanelSrc, /Show all \$\{matchedSets\.length\} sets/);
    assert.match(unifiedPanelSrc, /min-h-\[44px\]/);
    assert.match(appSrc, /aria-label="Settings, Profile, Account and Official Rules"[\s\S]{0,120}min-h-\[44px\]/);
  });

  it('uses fixed 5:7 aspect-ratio object-contain artwork and typographic placeholder in Grid view', () => {
    assert.match(catalogMenuSrc, /aspect-\[5\/7\][^"]*rounded-xl overflow-hidden/);
    assert.match(catalogMenuSrc, /fit="contain"/);
    assert.match(catalogMenuSrc, /data-testid="set-grid-artwork-placeholder"/);
  });

  it('wraps set titles with line-clamp-2, improves jpName contrast, and adds scroll-edge fade', () => {
    assert.match(
      catalogMenuSrc,
      /group-hover:text-red-700 transition-colors line-clamp-2 leading-snug">\s*\{set\.name\}/
    );
    assert.match(
      catalogMenuSrc,
      /\{set\.jpName && \(\s*<div className="text-\[11px\] text-slate-500 line-clamp-2 leading-snug mt-0\.5">/
    );
    assert.match(catalogMenuSrc, /bg-gradient-to-l from-\[#F7F8FA\]/);
  });
});
