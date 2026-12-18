import assert from 'node:assert/strict';
import test, { beforeEach, describe } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BATTLE_SPIRITS_CARDS } from '../src/data/cards.ts';
import type { BattleSpiritsCard, Deck } from '../src/types/card.ts';
import { consolidateCatalogCards } from '../src/utils/reprintConsolidation.ts';
import {
  DECK_BUILDER_PREFS_STORAGE_KEY,
  extractDeckColorsFromEntries,
  INITIAL_QUICK_ADD_QUERY,
  loadDeckBuilderPreferences,
  saveDeckBuilderPreferences,
  searchQuickAddCandidates,
} from '../src/utils/deckQuickAdd.ts';
import { DeckQuickAddPanel } from '../src/components/DeckQuickAddPanel.tsx';
import { DeckBuilderView } from '../src/components/DeckBuilderView.tsx';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

function makeCard(overrides: Partial<BattleSpiritsCard> & { id: string }): BattleSpiritsCard {
  return {
    name: overrides.name ?? overrides.id,
    jpName: overrides.jpName ?? overrides.id,
    cardNumber: overrides.cardNumber ?? overrides.id.toUpperCase(),
    setCode: overrides.setCode ?? 'BSC48',
    setName: overrides.setName ?? 'Test Set',
    type: overrides.type ?? 'Spirit',
    subtypeLabel: overrides.subtypeLabel,
    color: overrides.color ?? 'Red',
    colors: overrides.colors,
    cost: overrides.cost ?? 3,
    reduction: overrides.reduction ?? { Red: 1 },
    symbols: overrides.symbols ?? { Red: 1 },
    levels: overrides.levels ?? [{ level: 1, cores: 1, bp: 3000 }],
    rarity: overrides.rarity ?? 'C',
    effects: overrides.effects ?? [{ timing: 'Lv1', text: 'Test effect' }],
    keywords: overrides.keywords ?? [],
    families: overrides.families ?? ['Astral Dragon'],
    flavorText: overrides.flavorText ?? '',
    illustrator: overrides.illustrator ?? '',
    blockIcon: overrides.blockIcon ?? 'A',
    formats: overrides.formats ?? ['Standard', 'Eternal'],
    restriction: overrides.restriction ?? 'Unlimited',
    artworkImage: overrides.artworkImage ?? '',
    artVariant: overrides.artVariant ?? 'dragon',
    wikiUrl: overrides.wikiUrl ?? '',
    rulings: overrides.rulings ?? [],
    ...overrides,
  };
}

describe('Deck Builder Quick-Add Search, localStorage Preferences & Mobile Layout', () => {
  beforeEach(() => {
    (globalThis as Record<string, unknown>).localStorage = createMemoryStorage();
  });

  test('localStorage preference persistence falls back cleanly and saves/loads UI preferences', () => {
    assert.deepEqual(loadDeckBuilderPreferences(), {
      rosterViewMode: 'list',
      onlyDeckLegal: true,
      hideTokens: true,
    });

    localStorage.setItem(DECK_BUILDER_PREFS_STORAGE_KEY, '{corrupt-json');
    assert.deepEqual(loadDeckBuilderPreferences(), {
      rosterViewMode: 'list',
      onlyDeckLegal: true,
      hideTokens: true,
    });

    saveDeckBuilderPreferences({
      rosterViewMode: 'images',
      onlyDeckLegal: false,
      hideTokens: false,
    });

    assert.deepEqual(loadDeckBuilderPreferences(), {
      rosterViewMode: 'images',
      onlyDeckLegal: false,
      hideTokens: false,
    });
  });

  test('extractDeckColorsFromEntries orders dominant deck colors by total copy count', () => {
    const redCard = makeCard({ id: 'r1', color: 'Red' });
    const whiteCard = makeCard({ id: 'w1', color: 'White' });
    const multiCard = makeCard({
      id: 'm1',
      color: 'Purple',
      colors: ['Purple', 'Red'],
    });

    const colors = extractDeckColorsFromEntries([
      { card: whiteCard, quantity: 3 },
      { card: redCard, quantity: 3 },
      { card: multiCard, quantity: 2 },
    ]);

    assert.deepEqual(colors, ['Red', 'White', 'Purple']);
  });

  test('searchQuickAddCandidates enforces legality, tokens, cost brackets, deck colors, and pagination', () => {
    const stdCheapRed = makeCard({
      id: 'std-red-2',
      name: 'Flame Wyvern',
      cardNumber: 'BSC48-001',
      color: 'Red',
      type: 'Spirit',
      cost: 2,
      formats: ['Standard', 'Eternal'],
    });
    const stdBigWhite = makeCard({
      id: 'std-white-7',
      name: 'Mobile Fortress Valkyrie',
      cardNumber: 'BSC48-010',
      color: 'White',
      type: 'Spirit',
      cost: 7,
      formats: ['Standard', 'Eternal'],
    });
    const etnOnlyRed = makeCard({
      id: 'etn-red-4',
      name: 'Ancient Siegfried',
      cardNumber: 'BS01-X01',
      setCode: 'BS01',
      color: 'Red',
      type: 'Spirit',
      cost: 4,
      formats: ['Eternal'],
    });
    const bannedCard = makeCard({
      id: 'banned-red',
      name: 'Forbidden Burst',
      cardNumber: 'BS10-099',
      color: 'Red',
      type: 'Magic',
      cost: 3,
      formats: ['Standard', 'Eternal'],
      restriction: 'Banned',
    });
    const tokenCard = makeCard({
      id: 'token-red',
      name: 'Dragon Soul Token',
      cardNumber: 'TK-001',
      color: 'Red',
      type: 'Spirit',
      subtypeLabel: 'Token',
      cost: 0,
      formats: ['Standard', 'Eternal'],
    });

    const sampleCards = [stdCheapRed, stdBigWhite, etnOnlyRed, bannedCard, tokenCard];

    // Standard legal + hideTokens=true hides Eternal-only, Banned, and Token cards
    const stdRes = searchQuickAddCandidates({
      cards: sampleCards,
      deckFormat: 'Standard',
      deckColors: ['Red'],
      query: { ...INITIAL_QUICK_ADD_QUERY },
    });
    assert.deepEqual(
      stdRes.items.map((i) => i.card.id),
      ['std-red-2', 'std-white-7']
    );
    assert.equal(stdRes.totalMatches, 2);

    // matchDeckColors narrows to Red cards
    const colorMatched = searchQuickAddCandidates({
      cards: sampleCards,
      deckFormat: 'Standard',
      deckColors: ['Red'],
      query: { ...INITIAL_QUICK_ADD_QUERY, matchDeckColors: true },
    });
    assert.deepEqual(
      colorMatched.items.map((i) => i.card.id),
      ['std-red-2']
    );

    // costBucket '7+' matches cost 7 card
    const heavyRes = searchQuickAddCandidates({
      cards: sampleCards,
      deckFormat: 'Standard',
      deckColors: [],
      query: { ...INITIAL_QUICK_ADD_QUERY, costBucket: '7+' },
    });
    assert.deepEqual(
      heavyRes.items.map((i) => i.card.id),
      ['std-white-7']
    );

    // onlyDeckLegal=false and hideTokens=false reveals Eternal-only, Banned, and Token cards
    const allRes = searchQuickAddCandidates({
      cards: sampleCards,
      deckFormat: 'Standard',
      deckColors: [],
      query: {
        ...INITIAL_QUICK_ADD_QUERY,
        onlyDeckLegal: false,
        hideTokens: false,
        search: 'Token',
      },
    });
    assert.equal(allRes.items.length, 1);
    assert.equal(allRes.items[0]?.card.id, 'token-red');
    assert.equal(allRes.items[0]?.isToken, true);

    // Consolidated catalog search on real dataset respects pagination limit
    const consolidated = consolidateCatalogCards(BATTLE_SPIRITS_CARDS.slice(0, 80));
    const paged = searchQuickAddCandidates({
      cards: consolidated.pairedCatalogCards,
      consolidatedCatalog: consolidated,
      deckFormat: 'Eternal',
      deckColors: [],
      query: { ...INITIAL_QUICK_ADD_QUERY, onlyDeckLegal: false },
      limit: 10,
    });
    assert.equal(paged.items.length, 10);
    assert.ok(paged.totalMatches >= 10);
  });

  test('DeckQuickAddPanel renders copy steppers, Add buttons, deck color filter, and pagination', () => {
    const sampleCards = BATTLE_SPIRITS_CARDS.slice(0, 40);
    const activeCard = sampleCards[0]!;
    const consolidated = consolidateCatalogCards(sampleCards);

    const html = renderToStaticMarkup(
      React.createElement(DeckQuickAddPanel, {
        deckName: 'Red Aggro',
        deckFormat: 'Eternal',
        totalDeckCards: 2,
        deckColors: ['Red'],
        allCards: consolidated.pairedCatalogCards,
        consolidatedCatalog: consolidated,
        activeDeckQtyMap: { [activeCard.id]: 2 },
        onlyDeckLegal: false,
        hideTokens: true,
        onChangeOnlyDeckLegal: () => {},
        onChangeHideTokens: () => {},
        onUpdateCardQty: () => {},
        onInspectCard: () => {},
        onOpenFullSearch: () => {},
        onClose: () => {},
      })
    );

    assert.ok(html.includes('Quick Add Cards'));
    assert.ok(html.includes('2/40+ in Eternal'));
    assert.ok(html.includes('Deck Colors (Red)'));
    assert.ok(html.includes('Playable Only'));
    assert.ok(html.includes(`Remove one ${activeCard.name}`));
    assert.ok(html.includes(`Add one ${activeCard.name}`));
    assert.ok(html.includes('More Results'));
  });

  test('DeckBuilderView prioritizes mobile roster workspace, keeps stats/export intact, and respects localStorage rosterViewMode', () => {
    saveDeckBuilderPreferences({
      rosterViewMode: 'images',
      onlyDeckLegal: true,
      hideTokens: true,
    });

    const cardsById: Record<string, BattleSpiritsCard> = Object.fromEntries(
      BATTLE_SPIRITS_CARDS.slice(0, 20).map((c) => [c.id, c])
    );
    const sampleCard = BATTLE_SPIRITS_CARDS[0]!;

    const decks: Deck[] = [
      {
        id: 'deck-mobile-1',
        name: 'Skyline Surge',
        format: 'Eternal',
        archetype: 'Red Dragon',
        updatedAt: '2026-12-18',
        entries: [{ cardId: sampleCard.id, quantity: 3 }],
      },
      {
        id: 'deck-empty-2',
        name: 'Blank Prototype',
        format: 'Standard',
        archetype: 'Control',
        updatedAt: '2026-12-18',
        entries: [],
      },
    ];

    const populatedHtml = renderToStaticMarkup(
      React.createElement(DeckBuilderView, {
        decks,
        activeDeckId: 'deck-mobile-1',
        cardsById,
        allCards: BATTLE_SPIRITS_CARDS.slice(0, 20),
        onSelectDeck: () => {},
        onCreateDeck: () => {},
        onChangeDeckFormat: () => {},
        onRemoveIllegalCards: () => {},
        onDeleteDeck: () => {},
        onUpdateCardQty: () => {},
        onImportDeckEntries: () => {},
        onInspectCard: () => {},
        onBrowseCatalog: () => {},
      })
    );

    // Mobile workspace bar + CSS ordering puts Roster first on small screens
    assert.ok(populatedHtml.includes('Mobile deck workspace view'));
    assert.ok(populatedHtml.includes('Roster (3)'));
    assert.ok(populatedHtml.includes('Stats &amp; Export'));
    assert.ok(populatedHtml.includes('Show All'));
    assert.ok(populatedHtml.includes('Quick Add'));
    assert.ok(populatedHtml.includes('+ Add Cards'));
    assert.ok(populatedHtml.includes('order-1 lg:order-2'));
    assert.ok(populatedHtml.includes('order-2 lg:order-1'));
    // Stats & Export controls still remain in DOM for SSR & desktop
    assert.ok(populatedHtml.includes('Target Format'));
    assert.ok(populatedHtml.includes('Download Decklist'));
    // Saved localStorage rosterViewMode='images' applies immediately (renders ×3 image overlay)
    assert.ok(populatedHtml.includes('×3'));

    // Empty deck shows primary inline Quick Add CTA alongside Import and Search
    const emptyHtml = renderToStaticMarkup(
      React.createElement(DeckBuilderView, {
        decks,
        activeDeckId: 'deck-empty-2',
        cardsById,
        allCards: BATTLE_SPIRITS_CARDS.slice(0, 20),
        onSelectDeck: () => {},
        onCreateDeck: () => {},
        onChangeDeckFormat: () => {},
        onRemoveIllegalCards: () => {},
        onDeleteDeck: () => {},
        onUpdateCardQty: () => {},
        onImportDeckEntries: () => {},
        onInspectCard: () => {},
        onBrowseCatalog: () => {},
      })
    );
    assert.ok(emptyHtml.includes('Quick Add Cards'));
    assert.ok(emptyHtml.includes('Import Deck List'));
    assert.ok(emptyHtml.includes('Search Card Database'));
  });
});
