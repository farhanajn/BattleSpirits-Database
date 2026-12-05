import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { BattleSpiritsCard, Deck, DeckEntry, ProductSet } from '../src/types/card.ts';
import {
  applyAutoStripTokensToDecks,
  applyRemoveIllegalCardsToDecks,
  buildDeckLibrarySyncSignature,
  buildDeckResolutionCatalog,
  hydrateSavedDecksFromStorage,
  shouldTriggerCloudAutoSave,
} from '../src/App.tsx';
import {
  areSameCardIdentity,
  buildCompositeCardIdentityKey,
  extractCardTenseiSideHint,
  getCardVersionVariantKey,
  isSyntheticCardNumber,
  resolveCanonicalIdentitySetCode,
} from '../src/utils/cardIdentity.ts';
import {
  extractTenseiSideInfo,
  getMaxCardCopies,
  isPlaceholderSetCode,
  isRevivalCard,
  isTokenCard,
  linkTenseiRebirthPairs,
} from '../src/utils/cardRules.ts';
import {
  compactCardNumber,
  normalizeCardNumber,
  parseDecklistText,
} from '../src/utils/decklistImport.ts';
import {
  compareGameplayEquivalence,
  consolidateCatalogCards,
  normalizeReprintBaseName,
} from '../src/utils/reprintConsolidation.ts';
import {
  aggregateDeckEntries,
  applyDeckQtyUpdate,
  removeIllegalDeckCards,
  resolveAmbiguousDeckEntry,
  resolveDeckEntries,
  resolveDeckEntryCard,
  resolveSharedDeckEntryPayload,
  resolveSharedDeckPayload,
  stripKnownTokenEntries,
  verifyCardMatchesExpectedIdentity,
  type DeckCardResolutionCatalog,
} from '../src/utils/deckCardResolution.ts';

function makeSyntheticCard(overrides: Partial<BattleSpiritsCard>): BattleSpiritsCard {
  return {
    id: overrides.id || 'synth-card-1',
    cardNumber: overrides.cardNumber || 'BS01-001',
    name: overrides.name || 'Synthetic Card',
    jpName: overrides.jpName || 'テストカード',
    color: 'Red',
    type: 'Spirit',
    rarity: 'C',
    setCode: 'BS01',
    setName: 'BS01 Synthetic',
    formats: ['Eternal'],
    blockIcon: '1',
    cost: 3,
    reduction: { Red: 1 },
    symbols: { Red: 1 },
    families: ['Terra Dragon'],
    levels: [{ level: 1, cores: 1, bp: 3000 }],
    effects: [{ timing: 'When Summoned', text: 'Draw 1 card.' }],
    keywords: [],
    flavorText: '',
    illustrator: '',
    artworkImage: '',
    artVariant: 'dragon',
    wikiUrl: '',
    rulings: [],
    ...overrides,
  };
}

function makeSyntheticSet(setCode: string, releaseDate: string): ProductSet {
  return {
    setCode,
    name: `${setCode} Synthetic`,
    jpName: setCode,
    productType: 'Booster Set',
    releaseDate,
    formats: ['Eternal'],
    blockLabel: 'Block 1',
    tagline: '',
    featuredCardId: '',
    colors: ['Red'],
    totalCardsInSet: 100,
    wikiUrl: '',
  };
}

// ============================================================================
// GATE 1 SYNTHETIC TESTS — Identity & Variant Hardening
// ============================================================================

test('Gate 1: Token detection and variant keys align across all token indicators and NFKC inputs', () => {
  const byFlag = makeSyntheticCard({
    id: 'bs60-x01-a',
    cardNumber: 'BS60-001',
    setCode: 'BS60',
    name: 'Dragon Spirit',
    isToken: true,
  });
  const bySubtype = makeSyntheticCard({
    id: 'bs60-subtok',
    cardNumber: 'BS60-002',
    setCode: 'BS60',
    name: 'Dragon Spirit',
    subtypeLabel: 'Ｓｐｉｒｉｔ　Ｔｏｋｅｎ',
  });
  const byCardNum = makeSyntheticCard({
    id: 'tk-001',
    cardNumber: 'ＴＫ０１',
    setCode: 'BS61',
    name: 'Knight Token',
  });
  const bySetCode = makeSyntheticCard({
    id: 'set-tok-1',
    cardNumber: 'P01',
    setCode: 'ｔｏｋｅｎｓ',
    name: 'Soldiers',
  });
  const byIdPrefix = makeSyntheticCard({
    id: 'ｔｏｋｅｎ-dragon-01',
    cardNumber: 'BS62-099',
    setCode: 'BS62',
    name: 'Dragon Token',
  });
  const normalSameSet = makeSyntheticCard({
    id: 'bs60-bs60-001',
    cardNumber: 'BS60-001',
    setCode: 'BS60',
    name: 'Dragon Spirit',
    isToken: false,
  });

  for (const tok of [byFlag, bySubtype, byCardNum, bySetCode, byIdPrefix]) {
    assert.equal(isTokenCard(tok), true, `Expected token detection for ${tok.id}`);
    assert.equal(getMaxCardCopies(tok), 0, `Tokens must have maxCopies === 0 (${tok.id})`);
    assert.equal(
      getCardVersionVariantKey(tok).includes('tok'),
      true,
      `Variant key must include 'tok' for ${tok.id}`
    );
  }

  assert.equal(isTokenCard(normalSameSet), false);
  assert.equal(areSameCardIdentity(byFlag, normalSameSet), false);
  assert.notEqual(
    buildCompositeCardIdentityKey(byFlag),
    buildCompositeCardIdentityKey(normalSameSet)
  );
  assert.equal(
    compareGameplayEquivalence(byFlag, normalSameSet).classification,
    'distinct_card'
  );
});

test('Gate 1: Original vs Revival separation holds across explicit flag, name hints, JP hints, and -RV numbers', () => {
  const original = makeSyntheticCard({
    id: 'bs01-bs01-010',
    cardNumber: 'BS01-010',
    setCode: 'BS01',
    name: 'Burning Sword',
    jpName: 'バーニングソード',
  });
  const byFlag = makeSyntheticCard({
    id: 'bs01-bs01-010-rv-flag',
    cardNumber: 'BS01-010',
    setCode: 'BS01',
    name: 'Burning Sword',
    isRevival: true,
  });
  const byBracketRevival = makeSyntheticCard({
    id: 'bs01-bs01-010-rv-name',
    cardNumber: 'BS01-010',
    setCode: 'BS01',
    name: 'Burning Sword ［Ｒｅｖｉｖａｌ］',
  });
  const byParenRv = makeSyntheticCard({
    id: 'bs01-bs01-010-rv-paren',
    cardNumber: 'BS01-010',
    setCode: 'BS01',
    name: 'Burning Sword (RV)',
  });
  const byJpRevival = makeSyntheticCard({
    id: 'bs01-bs01-010-rv-jp',
    cardNumber: 'BS01-010',
    setCode: 'BS01',
    name: 'Burning Sword',
    jpName: 'バーニングソード（リバイバル）',
  });
  const byNumHint = makeSyntheticCard({
    id: 'bs01-bs01-rv010',
    cardNumber: 'ＢＳ０１－ＲＶ０１０',
    setCode: 'BS01',
    name: 'Burning Sword',
  });

  assert.equal(isRevivalCard(original), false);
  for (const rv of [byFlag, byBracketRevival, byParenRv, byJpRevival, byNumHint]) {
    assert.equal(isRevivalCard(rv), true, `Expected Revival detection for ${rv.id}`);
    assert.equal(areSameCardIdentity(original, rv), false);
    assert.notEqual(
      buildCompositeCardIdentityKey(original),
      buildCompositeCardIdentityKey(rv)
    );
    assert.equal(
      compareGameplayEquivalence(original, rv).classification,
      'distinct_card'
    );
  }
});

test('Gate 1: Tensei (A)/(B), [A]/[B], and NFKC normalization stay consistent while strictly separating Side A vs Side B', () => {
  assert.equal(normalizeCardNumber('ＢＳ５２－００７［Ａ］'), 'BS52-007[A]');
  assert.equal(compactCardNumber('ＢＳ５２－００７［Ａ］'), 'BS52-7(A)');
  assert.equal(compactCardNumber('BS52-007(A)'), 'BS52-7(A)');
  assert.equal(compactCardNumber('BS52-007[B]'), 'BS52-7(B)');
  assert.notEqual(compactCardNumber('BS52-007[A]'), compactCardNumber('BS52-007[B]'));

  assert.equal(normalizeReprintBaseName('Twin Phoenix [A]'), 'twin phoenix');
  assert.equal(normalizeReprintBaseName('Twin Phoenix (B)'), 'twin phoenix');
  assert.equal(normalizeReprintBaseName('Twin Phoenix [Revival] (A)'), 'twin phoenix');

  const sideAParen = makeSyntheticCard({
    id: 'bs52-bs52-007-a',
    cardNumber: 'BS52-007(A)',
    setCode: 'BS52',
    name: 'Twin Phoenix',
  });
  const sideABracketNfkc = makeSyntheticCard({
    id: 'bs52-bs52-007-a-alt',
    cardNumber: 'ＢＳ５２－００７［Ａ］',
    setCode: 'BS52',
    name: 'Twin Phoenix',
  });
  const sideBBracket = makeSyntheticCard({
    id: 'bs52-bs52-007-b',
    cardNumber: 'BS52-007[B]',
    setCode: 'BS52',
    name: 'Twin Phoenix',
  });

  assert.equal(extractCardTenseiSideHint(sideAParen), 'A');
  assert.equal(extractCardTenseiSideHint(sideABracketNfkc), 'A');
  assert.equal(extractCardTenseiSideHint(sideBBracket), 'B');

  assert.equal(areSameCardIdentity(sideAParen, sideABracketNfkc), true);
  assert.equal(areSameCardIdentity(sideAParen, sideBBracket), false);
  assert.equal(
    buildCompositeCardIdentityKey(sideAParen),
    buildCompositeCardIdentityKey(sideABracketNfkc)
  );
  assert.notEqual(
    buildCompositeCardIdentityKey(sideAParen),
    buildCompositeCardIdentityKey(sideBBracket)
  );
  assert.equal(
    compareGameplayEquivalence(sideAParen, sideBBracket).classification,
    'distinct_card'
  );

  // Tensei linking recognizes [A] + [B]
  const linking = linkTenseiRebirthPairs([sideAParen, sideBBracket]);
  assert.equal(linking.stats.confirmedPairCount, 1);
  assert.equal(linking.sideByCardId[sideAParen.id], 'A');
  assert.equal(linking.sideByCardId[sideBBracket.id], 'B');
  assert.equal(extractTenseiSideInfo(sideBBracket)?.side, 'B');

  // Decklist import parses NFKC [A] and [B] correctly
  const parsed = parseDecklistText(
    '3x ＢＳ５２－００７［Ａ］ Ｔｗｉｎ　Ｐｈｏｅｎｉｘ\n1x BS52-007[B] Twin Phoenix',
    [sideAParen, sideBBracket]
  );
  assert.equal(parsed.matchedLines.length, 2);
  assert.equal(parsed.matchedLines[0].matchedCard?.id, sideAParen.id);
  assert.equal(parsed.matchedLines[1].matchedCard?.id, sideBBracket.id);

  // Bare-number Side-A promo reprint still consolidates with Side A (never Side B)
  const promoBareSideA = makeSyntheticCard({
    id: 'pb34-bs55-tcp06',
    cardNumber: 'BS55-TCP06',
    setCode: 'PB34',
    name: 'Twin Phoenix',
  });
  const canonicalSideA = makeSyntheticCard({
    id: 'bs55-bs55-tcp06-a',
    cardNumber: 'BS55-TCP06(A)',
    setCode: 'BS55',
    name: 'Twin Phoenix',
  });
  const canonicalSideB = makeSyntheticCard({
    id: 'bs55-bs55-tcp06-b',
    cardNumber: 'BS55-TCP06(B)',
    setCode: 'BS55',
    name: 'Twin Phoenix',
  });
  assert.equal(
    compareGameplayEquivalence(promoBareSideA, canonicalSideA).classification,
    'confirmed_reprint'
  );
  assert.equal(
    compareGameplayEquivalence(promoBareSideA, canonicalSideB).classification,
    'distinct_card'
  );
});

test('Gate 1: Placeholder set codes are rejected and missing/placeholder sets never produce unsafe identity matches', () => {
  for (const placeholder of ['', 'UNSET', 'NONE', 'N/A', 'WIKI', 'UNKNOWN', 'ＵＮＳＥＴ', 'ｗｉｋｉ']) {
    assert.equal(isPlaceholderSetCode(placeholder), true, `Expected placeholder rejection for "${placeholder}"`);
    assert.equal(
      resolveCanonicalIdentitySetCode({ setCode: placeholder, cardNumber: 'WIKI' }),
      ''
    );
  }
  assert.equal(isPlaceholderSetCode('BS01'), false);
  assert.equal(isSyntheticCardNumber('WIKI'), true);
  assert.equal(isSyntheticCardNumber('NONE'), true);
  assert.equal(isSyntheticCardNumber('UNKNOWN'), true);
  assert.equal(isSyntheticCardNumber('BS01-122'), false);
  assert.equal(
    resolveCanonicalIdentitySetCode({ setCode: 'WIKI', cardNumber: 'BS01-122' }),
    'BS01'
  );

  // Two distinct records with placeholder sets and synthetic/missing numbers must NEVER match or share UNSET keys
  const wikiA = makeSyntheticCard({
    id: 'wiki-mystery-1',
    cardNumber: 'WIKI',
    setCode: 'WIKI',
    name: 'Mystery Spirit',
  });
  const wikiB = makeSyntheticCard({
    id: 'wiki-mystery-2',
    cardNumber: 'WIKI',
    setCode: 'UNKNOWN',
    name: 'Mystery Spirit',
  });
  assert.equal(areSameCardIdentity(wikiA, wikiB), false);
  assert.equal(buildCompositeCardIdentityKey(wikiA), 'id:wiki-mystery-1');
  assert.equal(buildCompositeCardIdentityKey(wikiB), 'id:wiki-mystery-2');
  assert.notEqual(
    buildCompositeCardIdentityKey(wikiA),
    buildCompositeCardIdentityKey(wikiB)
  );

  // Even with matching synthetic cardNumber and UNSET setCode, different IDs must NOT match
  const unset1 = makeSyntheticCard({
    id: 'rec-unset-1',
    cardNumber: 'NONE',
    setCode: 'UNSET',
    name: 'Alpha',
  });
  const unset2 = makeSyntheticCard({
    id: 'rec-unset-2',
    cardNumber: 'NONE',
    setCode: 'N/A',
    name: 'Alpha',
  });
  assert.equal(areSameCardIdentity(unset1, unset2), false);

  // Tensei extraction rejects synthetic base numbers and falls back to UNSET cleanly without inventing a real set
  const tenseiSynth = makeSyntheticCard({
    id: 'wiki-tensei-synth',
    cardNumber: 'SYNTH-001(A)',
    setCode: 'WIKI',
    name: 'Mystery Tensei',
  });
  assert.equal(extractTenseiSideInfo(tenseiSynth), null);

  const tenseiUnset = makeSyntheticCard({
    id: 'wiki-tensei-a',
    cardNumber: '001(A)',
    setCode: 'WIKI',
    name: 'Mystery Tensei',
  });
  assert.equal(extractTenseiSideInfo(tenseiUnset)?.setCode, 'UNSET');
});

test('Gate 1: Legitimate reprint consolidation preserves chronological canonical printing while keeping printing identities distinct', () => {
  const sets = [
    makeSyntheticSet('BS62', '2022-10-29'),
    makeSyntheticSet('BS70', '2024-10-26'),
  ];
  const bs62Print = makeSyntheticCard({
    id: 'bs62-bs62-069',
    cardNumber: 'BS62-069',
    setCode: 'BS62',
    name: 'The Leozard Kingdom',
    jpName: 'レオザード王国',
    color: 'Yellow',
    type: 'Nexus',
    cost: 4,
    reduction: { Yellow: 2 },
    symbols: { Yellow: 1 },
    levels: [{ level: 1, cores: 0, bp: 0 }],
    effects: [{ timing: 'LV1', text: 'Your Yellow Spirits gain +2000 BP.' }],
  });
  const bs70Print = makeSyntheticCard({
    id: 'bs70-bs62-069',
    cardNumber: 'BS62-069',
    setCode: 'BS70',
    name: 'The Leozard Kingdom',
    jpName: 'レオザード王国',
    color: 'Yellow',
    type: 'Nexus',
    cost: 4,
    reduction: { Yellow: 2 },
    symbols: { Yellow: 1 },
    levels: [{ level: 1, cores: 0, bp: 0 }],
    effects: [{ timing: 'LV1', text: 'Your Yellow Spirits gain +2000 BP.' }],
  });

  assert.equal(areSameCardIdentity(bs62Print, bs70Print), false);
  const consolidated = consolidateCatalogCards([bs70Print, bs62Print], sets);
  assert.equal(consolidated.consolidatedCards.length, 1);
  assert.equal(consolidated.consolidatedCards[0].id, 'bs62-bs62-069');
  assert.deepEqual(consolidated.groups[0].printingIds, ['bs62-bs62-069', 'bs70-bs62-069']);
});

// ============================================================================
// GATE 2 SYNTHETIC TESTS — Saved Deck Resolution, Collision Policy & Share
// ============================================================================

function buildSyntheticFixtures() {
  const flameTempestCanonical = makeSyntheticCard({
    id: 'bs01-bs01-122',
    cardNumber: 'BS01-122',
    setCode: 'BS01',
    name: 'Flame Tempest',
    jpName: 'フレイムテンペスト',
    type: 'Magic',
    color: 'Red',
    cost: 5,
    formats: ['Eternal'],
  });
  const deadlyBalanceCanonical = makeSyntheticCard({
    id: 'bs01-bs01-125',
    cardNumber: 'BS01-125',
    setCode: 'BS01',
    name: 'Deadly Balance',
    jpName: 'デッドリーバランス',
    type: 'Magic',
    color: 'Purple',
    cost: 3,
    formats: ['Eternal'],
  });
  const deadlyBalanceDirectIdCanonical = makeSyntheticCard({
    id: 'bs01-125',
    cardNumber: 'BS01-125',
    setCode: 'BS01',
    name: 'Deadly Balance',
    jpName: 'デッドリーバランス',
    type: 'Magic',
    color: 'Purple',
    cost: 3,
    formats: ['Eternal'],
  });
  const staleLocalFlameTempestAt125 = makeSyntheticCard({
    id: 'bs01-125',
    cardNumber: 'BS01-122',
    setCode: 'BS01',
    name: 'Flame Tempest',
    jpName: 'フレイムテンペスト',
    type: 'Magic',
    color: 'Red',
    cost: 5,
    formats: ['Eternal'],
  });
  const meteowurmCanonical = makeSyntheticCard({
    id: 'bs01-bs01-016',
    cardNumber: 'BS01-016',
    setCode: 'BS01',
    name: 'The MeteorDragonMeteoWurm',
    jpName: '流星竜メテオヴルム',
    formats: ['Standard', 'Eternal'],
  });
  const restrictedDragon = makeSyntheticCard({
    id: 'bs02-bs02-010',
    cardNumber: 'BS02-010',
    setCode: 'BS02',
    name: 'Restricted Wyvern',
    restriction: 'Restricted <1>',
    formats: ['Standard', 'Eternal'],
  });
  const bannedSorcery = makeSyntheticCard({
    id: 'bs03-bs03-099',
    cardNumber: 'BS03-099',
    setCode: 'BS03',
    name: 'Forbidden Rite',
    type: 'Magic',
    restriction: 'Banned',
    formats: ['Eternal'],
  });
  const revivalDragon = makeSyntheticCard({
    id: 'bs01-bs01-016-rv',
    cardNumber: 'BS01-016',
    setCode: 'BS01',
    name: 'The MeteorDragonMeteoWurm (Revival)',
    jpName: '流星竜メテオヴルム（リバイバル）',
    isRevival: true,
    formats: ['Standard', 'Eternal'],
  });
  const leoBs62 = makeSyntheticCard({
    id: 'bs62-bs62-069',
    cardNumber: 'BS62-069',
    setCode: 'BS62',
    name: 'The Leozard Kingdom',
    type: 'Nexus',
    color: 'Yellow',
    formats: ['Standard', 'Eternal'],
  });
  const leoBs70 = makeSyntheticCard({
    id: 'bs70-bs62-069',
    cardNumber: 'BS62-069',
    setCode: 'BS70',
    name: 'The Leozard Kingdom',
    type: 'Nexus',
    color: 'Yellow',
    formats: ['Standard', 'Eternal'],
  });
  const tenseiA = makeSyntheticCard({
    id: 'bs52-bs52-007-a',
    cardNumber: 'BS52-007(A)',
    setCode: 'BS52',
    name: 'Twin Phoenix',
    formats: ['Standard', 'Eternal'],
  });
  const tenseiB = makeSyntheticCard({
    id: 'bs52-bs52-007-b',
    cardNumber: 'BS52-007(B)',
    setCode: 'BS52',
    name: 'Twin Phoenix',
    formats: ['Standard', 'Eternal'],
  });
  const tokenSpirit = makeSyntheticCard({
    id: 'token-flame-01',
    cardNumber: 'TK01',
    setCode: 'TOKENS',
    name: 'Flame Token',
    isToken: true,
    formats: ['Standard', 'Eternal'],
  });

  return {
    flameTempestCanonical,
    deadlyBalanceCanonical,
    deadlyBalanceDirectIdCanonical,
    staleLocalFlameTempestAt125,
    meteowurmCanonical,
    restrictedDragon,
    bannedSorcery,
    revivalDragon,
    leoBs62,
    leoBs70,
    tenseiA,
    tenseiB,
    tokenSpirit,
  };
}

test('Gate 2 P0: Direct canonical lookup resolves cleanly without aliasing', () => {
  const f = buildSyntheticFixtures();
  const catalog: DeckCardResolutionCatalog = {
    cardsById: { [f.meteowurmCanonical.id]: f.meteowurmCanonical },
  };
  const res = resolveDeckEntryCard({ cardId: 'bs01-bs01-016', quantity: 3 }, catalog);
  assert.equal(res.status, 'resolved');
  if (res.status === 'resolved') {
    assert.equal(res.canonicalCardId, 'bs01-bs01-016');
    assert.equal(res.resolutionSource, 'direct_canonical');
    assert.equal(res.wasAliased, false);
    assert.equal(res.quantity, 3);
  }
});

test('Gate 2 P0: bs01-125 Case A (verified legacy alias, no collision) resolves to canonical Flame Tempest', () => {
  const f = buildSyntheticFixtures();
  const catalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [f.deadlyBalanceCanonical.id]: f.deadlyBalanceCanonical,
    },
    legacyIdAliases: {
      'bs01-125': {
        legacyId: 'bs01-125',
        canonicalCardId: 'bs01-bs01-122',
        expectedIdentity: {
          cardNumber: 'BS01-122',
          setCode: 'BS01',
          name: 'Flame Tempest',
        },
        source: 'synthetic_fixture',
      },
    },
  };

  const res = resolveDeckEntryCard({ cardId: 'bs01-125', quantity: 2 }, catalog);
  assert.equal(res.status, 'resolved');
  if (res.status === 'resolved') {
    assert.equal(res.canonicalCardId, 'bs01-bs01-122');
    assert.equal(res.card.name, 'Flame Tempest');
    assert.equal(res.resolutionSource, 'legacy_alias');
    assert.equal(res.wasAliased, true);
    assert.equal(res.rawCardId, 'bs01-125');
  }
});

test('Gate 2 P0: bs01-125 Case B (stale local direct-ID collision) resolves safely to canonical Flame Tempest', () => {
  const f = buildSyntheticFixtures();
  const catalog: DeckCardResolutionCatalog = {
    cardsById: {
      // Stale local catalog doc still has Flame Tempest sitting at 'bs01-125'
      [f.staleLocalFlameTempestAt125.id]: f.staleLocalFlameTempestAt125,
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
    },
    legacyIdAliases: {
      'bs01-125': {
        legacyId: 'bs01-125',
        canonicalCardId: 'bs01-bs01-122',
        expectedIdentity: {
          cardNumber: 'BS01-122',
          setCode: 'BS01',
          name: 'Flame Tempest',
        },
        source: 'synthetic_fixture',
      },
    },
    collidingDirectIds: {
      'bs01-125': {
        collidingId: 'bs01-125',
        canonicalCardId: 'bs01-125',
        canonicalIdentity: {
          cardNumber: 'BS01-125',
          setCode: 'BS01',
          name: 'Deadly Balance',
        },
        legacyTargetCardId: 'bs01-bs01-122',
        legacyIdentity: {
          cardNumber: 'BS01-122',
          setCode: 'BS01',
          name: 'Flame Tempest',
        },
      },
    },
  };

  const res = resolveDeckEntryCard({ cardId: 'bs01-125', quantity: 2 }, catalog);
  assert.equal(res.status, 'resolved');
  if (res.status === 'resolved') {
    assert.equal(res.canonicalCardId, 'bs01-bs01-122');
    assert.equal(res.card.name, 'Flame Tempest');
    assert.equal(res.resolutionSource, 'legacy_alias');
    assert.equal(res.wasAliased, true);
  }
});

test('Gate 2 P0: bs01-125 Case C (true authoritative canonical collision) fails closed as ambiguous with both candidates', () => {
  const f = buildSyntheticFixtures();
  const catalogWithExplicitCollision: DeckCardResolutionCatalog = {
    cardsById: {
      [f.deadlyBalanceDirectIdCanonical.id]: f.deadlyBalanceDirectIdCanonical,
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
    },
    legacyIdAliases: {
      'bs01-125': {
        legacyId: 'bs01-125',
        canonicalCardId: 'bs01-bs01-122',
        expectedIdentity: {
          cardNumber: 'BS01-122',
          setCode: 'BS01',
          name: 'Flame Tempest',
        },
        source: 'synthetic_fixture',
      },
    },
    collidingDirectIds: {
      'bs01-125': {
        collidingId: 'bs01-125',
        canonicalCardId: 'bs01-125',
        canonicalIdentity: {
          cardNumber: 'BS01-125',
          setCode: 'BS01',
          name: 'Deadly Balance',
        },
        legacyTargetCardId: 'bs01-bs01-122',
        legacyIdentity: {
          cardNumber: 'BS01-122',
          setCode: 'BS01',
          name: 'Flame Tempest',
        },
      },
    },
  };

  const res = resolveDeckEntryCard({ cardId: 'bs01-125', quantity: 2 }, catalogWithExplicitCollision);
  assert.equal(res.status, 'ambiguous');
  if (res.status === 'ambiguous') {
    assert.equal(res.reason, 'direct_id_collision');
    assert.equal(res.rawCardId, 'bs01-125');
    assert.equal(res.quantity, 2);
    assert.deepEqual(
      res.candidates.map((c) => c.id),
      ['bs01-bs01-122', 'bs01-125']
    );
  }

  // Defense-in-depth: even without collidingDirectIds, alias pointing to Flame Tempest while directCard is Deadly Balance must fail closed
  const catalogDefenseInDepth: DeckCardResolutionCatalog = {
    cardsById: catalogWithExplicitCollision.cardsById,
    legacyIdAliases: catalogWithExplicitCollision.legacyIdAliases,
  };
  const resDefense = resolveDeckEntryCard({ cardId: 'bs01-125', quantity: 2 }, catalogDefenseInDepth);
  assert.equal(resDefense.status, 'ambiguous');
  if (resDefense.status === 'ambiguous') {
    assert.equal(resDefense.reason, 'direct_id_collision');
    assert.deepEqual(
      resDefense.candidates.map((c) => c.id),
      ['bs01-bs01-122', 'bs01-125']
    );
  }
});

test('Gate 2 P0: resolveAmbiguousDeckEntry resolves ambiguous entry into chosen printing, enforces caps, and protects tokens/banned', () => {
  const f = buildSyntheticFixtures();
  const catalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.deadlyBalanceDirectIdCanonical.id]: f.deadlyBalanceDirectIdCanonical,
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [f.meteowurmCanonical.id]: f.meteowurmCanonical,
      [f.bannedSorcery.id]: f.bannedSorcery,
      [f.tokenSpirit.id]: f.tokenSpirit,
    },
  };

  const entries: DeckEntry[] = [
    { cardId: 'bs01-125', quantity: 2 },
    { cardId: 'bs01-bs01-122', quantity: 2 },
    { cardId: 'bs01-bs01-016', quantity: 3 },
  ];

  // Choosing Flame Tempest merges 2 + 2 -> clamped at maxCopies (3) while keeping MeteoWurm intact
  const resolvedFlame = resolveAmbiguousDeckEntry(
    entries,
    'bs01-125',
    'bs01-bs01-122',
    catalog
  );
  assert.equal(resolvedFlame.changed, true);
  assert.equal(resolvedFlame.nextQty, 3);
  assert.deepEqual(resolvedFlame.entries, [
    { cardId: 'bs01-bs01-122', quantity: 3 },
    { cardId: 'bs01-bs01-016', quantity: 3 },
  ]);

  // If canonical row is ALREADY at cap 3, resolving ambiguous row still removes rawCardId and sets changed: true
  const alreadyAtCap: DeckEntry[] = [
    { cardId: 'bs01-125', quantity: 1 },
    { cardId: 'bs01-bs01-122', quantity: 3 },
  ];
  const resolvedAtCap = resolveAmbiguousDeckEntry(
    alreadyAtCap,
    'bs01-125',
    'bs01-bs01-122',
    catalog
  );
  assert.equal(resolvedAtCap.changed, true);
  assert.deepEqual(resolvedAtCap.entries, [{ cardId: 'bs01-bs01-122', quantity: 3 }]);

  // Choosing a banned card or token must block non-destructively (never delete rawCardId)
  const bannedAttempt = resolveAmbiguousDeckEntry(entries, 'bs01-125', f.bannedSorcery.id, catalog);
  assert.equal(bannedAttempt.changed, false);
  assert.equal(bannedAttempt.blockedReason, 'banned');
  assert.deepEqual(bannedAttempt.entries, entries);

  const tokenAttempt = resolveAmbiguousDeckEntry(entries, 'bs01-125', f.tokenSpirit.id, catalog);
  assert.equal(tokenAttempt.changed, false);
  assert.equal(tokenAttempt.blockedReason, 'token');
  assert.deepEqual(tokenAttempt.entries, entries);
});

test('Gate 2 P0: Dangling and identity-mismatched aliases fail safely as unresolved unless directCard itself verifies', () => {
  const f = buildSyntheticFixtures();
  const catalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.deadlyBalanceCanonical.id]: f.deadlyBalanceCanonical,
      [f.revivalDragon.id]: f.revivalDragon,
      [f.tenseiB.id]: f.tenseiB,
      [f.tokenSpirit.id]: f.tokenSpirit,
    },
    legacyIdAliases: {
      'legacy-dangling': {
        legacyId: 'legacy-dangling',
        canonicalCardId: 'bs99-missing',
        expectedIdentity: { cardNumber: 'BS99-001', setCode: 'BS99', name: 'Ghost Card' },
      },
      'legacy-wrong-target': {
        legacyId: 'legacy-wrong-target',
        canonicalCardId: 'bs01-bs01-125', // Deadly Balance, NOT Flame Tempest
        expectedIdentity: { cardNumber: 'BS01-122', setCode: 'BS01', name: 'Flame Tempest' },
      },
      'legacy-revival-cross': {
        legacyId: 'legacy-revival-cross',
        canonicalCardId: 'bs01-bs01-016-rv', // Revival card when Original expected
        expectedIdentity: {
          cardNumber: 'BS01-016',
          setCode: 'BS01',
          name: 'The MeteorDragonMeteoWurm',
          isRevival: false,
        },
      },
      'legacy-tensei-cross': {
        legacyId: 'legacy-tensei-cross',
        canonicalCardId: 'bs52-bs52-007-b', // Side B when Side A expected
        expectedIdentity: {
          cardNumber: 'BS52-007(A)',
          setCode: 'BS52',
          name: 'Twin Phoenix',
          tenseiSide: 'A',
        },
      },
      'legacy-token-cross': {
        legacyId: 'legacy-token-cross',
        canonicalCardId: 'token-flame-01', // Token when non-token expected
        expectedIdentity: {
          cardNumber: 'TK01',
          setCode: 'TOKENS',
          name: 'Flame Token',
          isToken: false,
        },
      },
    },
  };

  const dangling = resolveDeckEntryCard('legacy-dangling', catalog);
  assert.equal(dangling.status, 'unresolved');
  if (dangling.status === 'unresolved') {
    assert.equal(dangling.reason, 'dangling_alias');
    assert.equal(dangling.attemptedAliasTargetId, 'bs99-missing');
  }

  for (const id of [
    'legacy-wrong-target',
    'legacy-revival-cross',
    'legacy-tensei-cross',
    'legacy-token-cross',
  ]) {
    const res = resolveDeckEntryCard(id, catalog);
    assert.equal(res.status, 'unresolved', `Expected ${id} to reject identity mismatch`);
    if (res.status === 'unresolved') {
      assert.equal(res.reason, 'identity_mismatch');
    }
  }

  // Safe direct fallback ONLY if directCard at trimmedId itself passes expectedIdentity verification
  const selfVerifiedCatalog: DeckCardResolutionCatalog = {
    cardsById: {
      'bs01-bs01-125': f.deadlyBalanceCanonical,
    },
    legacyIdAliases: {
      'bs01-bs01-125': {
        legacyId: 'bs01-bs01-125',
        canonicalCardId: 'bs01-missing-elsewhere',
        expectedIdentity: { cardNumber: 'BS01-125', setCode: 'BS01', name: 'Deadly Balance' },
      },
    },
  };
  const fallbackRes = resolveDeckEntryCard('bs01-bs01-125', selfVerifiedCatalog);
  assert.equal(fallbackRes.status, 'resolved');
  if (fallbackRes.status === 'resolved') {
    assert.equal(fallbackRes.resolutionSource, 'direct_canonical');
    assert.equal(fallbackRes.wasAliased, false);
  }
});

test('Gate 2 P0: aggregateDeckEntries distinguishes raw/resolved/unresolved/ambiguous totals and never merges distinct printings or variants', () => {
  const f = buildSyntheticFixtures();
  const catalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [f.meteowurmCanonical.id]: f.meteowurmCanonical,
      [f.revivalDragon.id]: f.revivalDragon,
      [f.leoBs62.id]: f.leoBs62,
      [f.leoBs70.id]: f.leoBs70,
      [f.tenseiA.id]: f.tenseiA,
      [f.tenseiB.id]: f.tenseiB,
      [f.deadlyBalanceDirectIdCanonical.id]: f.deadlyBalanceDirectIdCanonical,
    },
    legacyIdAliases: {
      'legacy-flame-tempest': {
        legacyId: 'legacy-flame-tempest',
        canonicalCardId: 'bs01-bs01-122',
        expectedIdentity: { cardNumber: 'BS01-122', setCode: 'BS01', name: 'Flame Tempest' },
      },
    },
    collidingDirectIds: {
      'bs01-125': {
        collidingId: 'bs01-125',
        canonicalCardId: 'bs01-125',
        canonicalIdentity: { cardNumber: 'BS01-125', setCode: 'BS01', name: 'Deadly Balance' },
        legacyTargetCardId: 'bs01-bs01-122',
        legacyIdentity: { cardNumber: 'BS01-122', setCode: 'BS01', name: 'Flame Tempest' },
      },
    },
  };

  const rawEntries: DeckEntry[] = [
    { cardId: 'legacy-flame-tempest', quantity: 2 },
    { cardId: 'bs01-bs01-122', quantity: 1 }, // Same canonical printing -> MUST aggregate to 3
    { cardId: 'bs01-bs01-016', quantity: 2 }, // Original MeteoWurm
    { cardId: 'bs01-bs01-016-rv', quantity: 1 }, // Revival MeteoWurm -> MUST stay separate
    { cardId: 'bs62-bs62-069', quantity: 1 }, // BS62 printing -> MUST stay separate from BS70
    { cardId: 'bs70-bs62-069', quantity: 1 }, // BS70 printing -> MUST stay separate from BS62
    { cardId: 'bs52-bs52-007-a', quantity: 1 }, // Side A
    { cardId: 'bs52-bs52-007-b', quantity: 1 }, // Side B -> MUST stay separate
    { cardId: 'bs01-125', quantity: 2 }, // Ambiguous collision
    { cardId: 'missing-card-id', quantity: 3 }, // Unresolved
  ];

  const summary = aggregateDeckEntries(rawEntries, catalog);
  assert.equal(summary.rawTotalCards, 15);
  assert.equal(summary.resolvedTotalCards, 10);
  assert.equal(summary.ambiguousTotalCards, 2);
  assert.equal(summary.unresolvedTotalCards, 3);
  assert.equal(summary.rows.length, 7);

  const flameRow = summary.rows.find((r) => r.canonicalCardId === 'bs01-bs01-122');
  assert.ok(flameRow);
  assert.equal(flameRow.quantity, 3);
  assert.deepEqual(flameRow.sourceCardIds, ['legacy-flame-tempest', 'bs01-bs01-122']);
  assert.equal(flameRow.hasLegacyAliasSource, true);

  // Raw entries must remain unmutated
  assert.equal(rawEntries[0].cardId, 'legacy-flame-tempest');
  assert.equal(summary.unresolvedEntries[0].rawCardId, 'missing-card-id');
  assert.equal(summary.ambiguousEntries[0].rawCardId, 'bs01-125');
});

test('Gate 2 P0: applyDeckQtyUpdate enforces combined copy limits, canonicalizes only touched rows, and preserves unresolved/ambiguous entries', () => {
  const f = buildSyntheticFixtures();
  const catalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [f.restrictedDragon.id]: f.restrictedDragon,
      [f.bannedSorcery.id]: f.bannedSorcery,
      [f.tokenSpirit.id]: f.tokenSpirit,
      [f.deadlyBalanceDirectIdCanonical.id]: f.deadlyBalanceDirectIdCanonical,
    },
    legacyIdAliases: {
      'legacy-flame': {
        legacyId: 'legacy-flame',
        canonicalCardId: 'bs01-bs01-122',
        expectedIdentity: { cardNumber: 'BS01-122', setCode: 'BS01', name: 'Flame Tempest' },
      },
      'legacy-restricted': {
        legacyId: 'legacy-restricted',
        canonicalCardId: 'bs02-bs02-010',
        expectedIdentity: { cardNumber: 'BS02-010', setCode: 'BS02', name: 'Restricted Wyvern' },
      },
    },
    collidingDirectIds: {
      'bs01-125': {
        collidingId: 'bs01-125',
        canonicalCardId: 'bs01-125',
        canonicalIdentity: { cardNumber: 'BS01-125', setCode: 'BS01', name: 'Deadly Balance' },
        legacyTargetCardId: 'bs01-bs01-122',
        legacyIdentity: { cardNumber: 'BS01-122', setCode: 'BS01', name: 'Flame Tempest' },
      },
    },
  };

  const entries: DeckEntry[] = [
    { cardId: 'legacy-flame', quantity: 2 },
    { cardId: 'bs01-bs01-122', quantity: 1 },
    { cardId: 'legacy-restricted', quantity: 1 },
    { cardId: 'bs01-125', quantity: 2 },
    { cardId: 'unknown-legacy-xyz', quantity: 2 },
  ];

  // Adding a 4th Flame Tempest (via canonical OR legacy ID) must be blocked at 3
  const blocked4th = applyDeckQtyUpdate(entries, 'bs01-bs01-122', 1, catalog);
  assert.equal(blocked4th.changed, false);
  assert.equal(blocked4th.blockedReason, 'max_copies');
  assert.equal(blocked4th.previousQty, 3);
  assert.deepEqual(blocked4th.entries, entries);

  // Restricted <1> blocks adding a 2nd copy
  const blockedRestricted = applyDeckQtyUpdate(entries, 'bs02-bs02-010', 1, catalog);
  assert.equal(blockedRestricted.changed, false);
  assert.equal(blockedRestricted.blockedReason, 'max_copies');

  // Decrementing Flame Tempest by 1 canonicalizes ONLY Flame Tempest rows while leaving legacy-restricted, ambiguous, and unresolved untouched
  const decFlame = applyDeckQtyUpdate(entries, 'legacy-flame', -1, catalog);
  assert.equal(decFlame.changed, true);
  assert.equal(decFlame.previousQty, 3);
  assert.equal(decFlame.nextQty, 2);
  assert.deepEqual(decFlame.entries, [
    { cardId: 'bs01-bs01-122', quantity: 2 },
    { cardId: 'legacy-restricted', quantity: 1 },
    { cardId: 'bs01-125', quantity: 2 },
    { cardId: 'unknown-legacy-xyz', quantity: 2 },
  ]);

  // Incrementing unresolved or ambiguous rows is blocked; decrementing raw row works cleanly
  const blockedUnresolvedAdd = applyDeckQtyUpdate(entries, 'unknown-legacy-xyz', 1, catalog);
  assert.equal(blockedUnresolvedAdd.changed, false);
  assert.equal(blockedUnresolvedAdd.blockedReason, 'unresolved');

  const blockedAmbiguousAdd = applyDeckQtyUpdate(entries, 'bs01-125', 1, catalog);
  assert.equal(blockedAmbiguousAdd.changed, false);
  assert.equal(blockedAmbiguousAdd.blockedReason, 'ambiguous');

  const decUnresolved = applyDeckQtyUpdate(entries, 'unknown-legacy-xyz', -1, catalog);
  assert.equal(decUnresolved.changed, true);
  assert.equal(decUnresolved.nextQty, 1);

  // Banned and Token additions are blocked
  assert.equal(applyDeckQtyUpdate(entries, f.bannedSorcery.id, 1, catalog).blockedReason, 'banned');
  assert.equal(applyDeckQtyUpdate(entries, f.tokenSpirit.id, 1, catalog).blockedReason, 'token');
});

test('Gate 2 P0: stripKnownTokenEntries and removeIllegalDeckCards strip tokens/illegal/banned, clamp combined copies, and preserve unresolved & ambiguous rows', () => {
  const f = buildSyntheticFixtures();
  const tokBySubtype = makeSyntheticCard({
    id: 'sub-tok',
    cardNumber: 'P99',
    setCode: 'BS01',
    name: 'Sub Token',
    subtypeLabel: 'Spirit Token',
  });
  const tokByNum = makeSyntheticCard({
    id: 'num-tok',
    cardNumber: 'TK05',
    setCode: 'BS01',
    name: 'TK Token',
  });
  const tokBySet = makeSyntheticCard({
    id: 'set-tok',
    cardNumber: 'P02',
    setCode: 'TOKENS',
    name: 'Set Token',
  });
  const tokById = makeSyntheticCard({
    id: 'token-abc',
    cardNumber: 'P03',
    setCode: 'BS01',
    name: 'ID Token',
  });

  const catalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.tokenSpirit.id]: f.tokenSpirit,
      [tokBySubtype.id]: tokBySubtype,
      [tokByNum.id]: tokByNum,
      [tokBySet.id]: tokBySet,
      [tokById.id]: tokById,
      [f.meteowurmCanonical.id]: f.meteowurmCanonical,
      [f.flameTempestCanonical.id]: f.flameTempestCanonical, // Eternal-only
      [f.restrictedDragon.id]: f.restrictedDragon, // Restricted <1>, Standard
      [f.bannedSorcery.id]: f.bannedSorcery,
      [f.deadlyBalanceDirectIdCanonical.id]: f.deadlyBalanceDirectIdCanonical,
    },
    legacyIdAliases: {
      'legacy-tok': {
        legacyId: 'legacy-tok',
        canonicalCardId: 'token-flame-01',
        expectedIdentity: {
          cardNumber: 'TK01',
          setCode: 'TOKENS',
          name: 'Flame Token',
          isToken: true,
        },
      },
      'legacy-restricted': {
        legacyId: 'legacy-restricted',
        canonicalCardId: 'bs02-bs02-010',
        expectedIdentity: { cardNumber: 'BS02-010', setCode: 'BS02', name: 'Restricted Wyvern' },
      },
    },
    collidingDirectIds: {
      'bs01-125': {
        collidingId: 'bs01-125',
        canonicalCardId: 'bs01-125',
        canonicalIdentity: { cardNumber: 'BS01-125', setCode: 'BS01', name: 'Deadly Balance' },
        legacyTargetCardId: 'bs01-bs01-122',
        legacyIdentity: { cardNumber: 'BS01-122', setCode: 'BS01', name: 'Flame Tempest' },
      },
    },
  };

  const tokenResult = stripKnownTokenEntries(
    [
      { cardId: 'legacy-tok', quantity: 1 },
      { cardId: 'sub-tok', quantity: 1 },
      { cardId: 'num-tok', quantity: 1 },
      { cardId: 'set-tok', quantity: 1 },
      { cardId: 'token-abc', quantity: 1 },
      { cardId: 'bs01-bs01-016', quantity: 3 },
      { cardId: 'bs01-125', quantity: 2 },
      { cardId: 'unknown-card-999', quantity: 1 },
    ],
    catalog
  );
  assert.equal(tokenResult.strippedCount, 5);
  assert.equal(tokenResult.preservedAmbiguousCount, 1);
  assert.equal(tokenResult.preservedUnresolvedCount, 1);
  assert.deepEqual(tokenResult.entries, [
    { cardId: 'bs01-bs01-016', quantity: 3 },
    { cardId: 'bs01-125', quantity: 2 },
    { cardId: 'unknown-card-999', quantity: 1 },
  ]);

  const illegalResult = removeIllegalDeckCards(
    [
      { cardId: 'bs01-bs01-122', quantity: 2 }, // Eternal-only -> removed in Standard
      { cardId: 'bs03-bs03-099', quantity: 1 }, // Banned -> removed
      { cardId: 'legacy-tok', quantity: 1 }, // Token -> removed
      { cardId: 'legacy-restricted', quantity: 1 }, // 1st copy kept
      { cardId: 'bs02-bs02-010', quantity: 2 }, // 2nd+3rd copies exceed Restricted <1> -> removed
      { cardId: 'bs01-bs01-016', quantity: 4 }, // Clamped to 3
      { cardId: 'bs01-125', quantity: 2 }, // Ambiguous -> preserved
      { cardId: 'unknown-card-999', quantity: 2 }, // Unresolved -> preserved
    ],
    'Standard',
    catalog
  );

  assert.equal(illegalResult.removedCount, 4);
  assert.equal(illegalResult.clampedCount, 1);
  assert.equal(illegalResult.preservedAmbiguousCount, 1);
  assert.equal(illegalResult.preservedUnresolvedCount, 1);
  assert.deepEqual(illegalResult.entries, [
    { cardId: 'legacy-restricted', quantity: 1 },
    { cardId: 'bs01-bs01-016', quantity: 3 },
    { cardId: 'bs01-125', quantity: 2 },
    { cardId: 'unknown-card-999', quantity: 2 },
  ]);
});

test('Gate 2 P1: Shared deck resolution verifies cardNumber + name + isRevival + Tensei side before trusting cardId', () => {
  const f = buildSyntheticFixtures();
  const allCards = [
    f.deadlyBalanceDirectIdCanonical,
    f.flameTempestCanonical,
    f.meteowurmCanonical,
    f.revivalDragon,
    f.leoBs62,
    f.leoBs70,
    f.tenseiA,
    f.tenseiB,
  ];
  const cardsById = Object.fromEntries(allCards.map((c) => [c.id, c]));

  const catalog: DeckCardResolutionCatalog = {
    cardsById,
    allCards,
    legacyIdAliases: {
      'bs01-125': {
        legacyId: 'bs01-125',
        canonicalCardId: 'bs01-bs01-122',
        expectedIdentity: { cardNumber: 'BS01-122', setCode: 'BS01', name: 'Flame Tempest' },
      },
    },
    collidingDirectIds: {
      'bs01-125': {
        collidingId: 'bs01-125',
        canonicalCardId: 'bs01-125',
        canonicalIdentity: { cardNumber: 'BS01-125', setCode: 'BS01', name: 'Deadly Balance' },
        legacyTargetCardId: 'bs01-bs01-122',
        legacyIdentity: { cardNumber: 'BS01-122', setCode: 'BS01', name: 'Flame Tempest' },
      },
    },
  };

  // 1) Shared payload carrying legacy colliding bs01-125 + BS01-122 Flame Tempest resolves cleanly!
  const sharedFlame = resolveSharedDeckEntryPayload(
    { cardId: 'bs01-125', cardNumber: 'BS01-122', name: 'Flame Tempest', quantity: 2 },
    catalog
  );
  assert.equal(sharedFlame.status, 'resolved');
  if (sharedFlame.status === 'resolved') {
    assert.equal(sharedFlame.canonicalCardId, 'bs01-bs01-122');
    assert.equal(sharedFlame.resolutionSource, 'shared_payload_verified');
  }

  // 2) Shared payload carrying bs01-125 + BS01-125 Deadly Balance resolves to canonical Deadly Balance!
  const sharedDeadly = resolveSharedDeckEntryPayload(
    { cardId: 'bs01-125', cardNumber: 'BS01-125', name: 'Deadly Balance', quantity: 1 },
    catalog
  );
  assert.equal(sharedDeadly.status, 'resolved');
  if (sharedDeadly.status === 'resolved') {
    assert.equal(sharedDeadly.canonicalCardId, 'bs01-125');
  }

  // 3) Shared payload carrying bs01-125 with NO hints fails closed as ambiguous!
  const sharedHintless = resolveSharedDeckEntryPayload(
    { cardId: 'bs01-125', cardNumber: '', name: 'Unknown Card', quantity: 2 },
    catalog
  );
  assert.equal(sharedHintless.status, 'ambiguous');

  // 4) Contradicting cardNumber + name (BS01-122 + Deadly Balance) MUST fail as unresolved (never loose-name fallback!)
  const sharedContradict = resolveSharedDeckEntryPayload(
    { cardId: 'bs01-125', cardNumber: 'BS01-122', name: 'Deadly Balance', quantity: 1 },
    catalog
  );
  assert.equal(sharedContradict.status, 'unresolved');
  if (sharedContradict.status === 'unresolved') {
    assert.equal(sharedContradict.reason, 'identity_mismatch');
  }

  // 5) Real non-matching cardNumber must NEVER be overridden by loose name fallback
  const sharedWrongNum = resolveSharedDeckEntryPayload(
    {
      cardId: 'bs01-bs01-016',
      cardNumber: 'BS99-999',
      name: 'The MeteorDragonMeteoWurm',
      quantity: 1,
    },
    catalog
  );
  assert.equal(sharedWrongNum.status, 'unresolved');
  if (sharedWrongNum.status === 'unresolved') {
    assert.equal(sharedWrongNum.reason, 'identity_mismatch');
  }

  // 6) Revival vs Original separation in shared payload resolution
  const sharedRevival = resolveSharedDeckEntryPayload(
    {
      cardId: 'old-id',
      cardNumber: 'BS01-016',
      name: 'The MeteorDragonMeteoWurm',
      quantity: 3,
      isRevival: true,
    },
    catalog
  );
  assert.equal(sharedRevival.status, 'resolved');
  if (sharedRevival.status === 'resolved') {
    assert.equal(sharedRevival.canonicalCardId, 'bs01-bs01-016-rv');
  }

  // 7) Multiple matching printings with unknown cardId stay ambiguous instead of silently guessing BS62 vs BS70
  const sharedAmbiguousPrint = resolveSharedDeckEntryPayload(
    {
      cardId: 'old-leo-id',
      cardNumber: 'BS62-069',
      name: 'The Leozard Kingdom',
      quantity: 2,
    },
    catalog
  );
  assert.equal(sharedAmbiguousPrint.status, 'ambiguous');
  if (sharedAmbiguousPrint.status === 'ambiguous') {
    assert.equal(sharedAmbiguousPrint.reason, 'multiple_candidates');
    assert.equal(sharedAmbiguousPrint.candidates.length, 2);
  }

  // 8) Batch resolveSharedDeckPayload aggregates summary accurately
  const batch = resolveSharedDeckPayload(
    [
      { cardId: 'bs01-125', cardNumber: 'BS01-122', name: 'Flame Tempest', quantity: 2 },
      { cardId: 'bs01-bs01-122', cardNumber: 'BS01-122', name: 'Flame Tempest', quantity: 1 },
      { cardId: 'old-leo-id', cardNumber: 'BS62-069', name: 'The Leozard Kingdom', quantity: 2 },
      { cardId: 'missing-id', cardNumber: 'BS88-001', name: 'Missing Card', quantity: 1 },
    ],
    catalog
  );
  assert.equal(batch.summary.rawTotalCards, 6);
  assert.equal(batch.summary.resolvedTotalCards, 3);
  assert.equal(batch.summary.ambiguousTotalCards, 2);
  assert.equal(batch.summary.unresolvedTotalCards, 1);
  assert.equal(batch.matchedEntries.length, 2);
  assert.equal(batch.ambiguousEntries.length, 1);
  assert.equal(batch.unresolvedEntries.length, 1);
});

test('Gate 2 P0: resolveDeckEntries skips zero-quantity/malformed rows safely and verifyCardMatchesExpectedIdentity enforces strict checks', () => {
  const f = buildSyntheticFixtures();
  assert.equal(
    verifyCardMatchesExpectedIdentity(f.flameTempestCanonical, {
      cardNumber: 'BS01-122',
      setCode: 'BS01',
      name: 'Flame Tempest',
    }),
    true
  );
  assert.equal(
    verifyCardMatchesExpectedIdentity(f.flameTempestCanonical, {
      cardNumber: 'BS01-125',
      setCode: 'BS01',
      name: 'Deadly Balance',
    }),
    false
  );

  const resolvedList = resolveDeckEntries(
    [
      { cardId: 'bs01-bs01-122', quantity: 2 },
      { cardId: 'bs01-bs01-016', quantity: 0 },
      { cardId: 'missing-1', quantity: 1 },
    ],
    { cardsById: { [f.flameTempestCanonical.id]: f.flameTempestCanonical } }
  );
  assert.equal(resolvedList.length, 2);
  assert.equal(resolvedList[0].status, 'resolved');
  assert.equal(resolvedList[1].status, 'unresolved');
});

// ============================================================================
// CORRECTIVE PASS REGRESSION TESTS — Audit Findings 1–7
// ============================================================================

test('Corrective 1: resolveAmbiguousDeckEntry in Case C never drops entries when chosen ID collides, and enforces caps/restricted limits', () => {
  const f = buildSyntheticFixtures();
  const caseCCatalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.deadlyBalanceDirectIdCanonical.id]: f.deadlyBalanceDirectIdCanonical,
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [f.restrictedDragon.id]: f.restrictedDragon,
    },
    legacyIdAliases: {
      'bs01-125': {
        legacyId: 'bs01-125',
        canonicalCardId: 'bs01-bs01-122',
        expectedIdentity: {
          cardNumber: 'BS01-122',
          setCode: 'BS01',
          name: 'Flame Tempest',
        },
      },
    },
    collidingDirectIds: {
      'bs01-125': {
        collidingId: 'bs01-125',
        canonicalCardId: 'bs01-125',
        canonicalIdentity: {
          cardNumber: 'BS01-125',
          setCode: 'BS01',
          name: 'Deadly Balance',
        },
        legacyTargetCardId: 'bs01-bs01-122',
        legacyIdentity: {
          cardNumber: 'BS01-122',
          setCode: 'BS01',
          name: 'Flame Tempest',
        },
      },
    },
  };

  const rawEntries: DeckEntry[] = [{ cardId: 'bs01-125', quantity: 2 }];

  // 1) Choosing Flame Tempest (bs01-bs01-122) resolves safely and reads unambiguously afterward
  const chooseFlame = resolveAmbiguousDeckEntry(rawEntries, 'bs01-125', 'bs01-bs01-122', caseCCatalog);
  assert.equal(chooseFlame.changed, true);
  assert.deepEqual(chooseFlame.entries, [{ cardId: 'bs01-bs01-122', quantity: 2 }]);
  const nextReadFlame = resolveDeckEntryCard(chooseFlame.entries[0], caseCCatalog);
  assert.equal(nextReadFlame.status, 'resolved');
  if (nextReadFlame.status === 'resolved') {
    assert.equal(nextReadFlame.canonicalCardId, 'bs01-bs01-122');
  }

  // 2) Choosing Deadly Balance whose ID is itself the colliding 'bs01-125' MUST fail closed and preserve original entry
  const chooseCollidingDeadly = resolveAmbiguousDeckEntry(rawEntries, 'bs01-125', 'bs01-125', caseCCatalog);
  assert.equal(chooseCollidingDeadly.changed, false);
  assert.equal(chooseCollidingDeadly.blockedReason, 'ambiguous');
  assert.deepEqual(chooseCollidingDeadly.entries, rawEntries);

  // 3) Missing or blank chosen IDs preserve original entry unchanged
  const chooseMissing = resolveAmbiguousDeckEntry(rawEntries, 'bs01-125', 'bs99-missing', caseCCatalog);
  assert.equal(chooseMissing.changed, false);
  assert.equal(chooseMissing.blockedReason, 'unresolved');
  assert.deepEqual(chooseMissing.entries, rawEntries);

  const chooseBlank = resolveAmbiguousDeckEntry(rawEntries, 'bs01-125', '   ', caseCCatalog);
  assert.equal(chooseBlank.changed, false);
  assert.equal(chooseBlank.blockedReason, 'invalid_card_id');
  assert.deepEqual(chooseBlank.entries, rawEntries);

  // 4) Restricted <1> clamps quantity cleanly (3 -> 1), and already-at-cap (1 + 1 -> 1) resolves cleanly
  const restrictedResolve = resolveAmbiguousDeckEntry(
    [{ cardId: 'bs01-125', quantity: 3 }],
    'bs01-125',
    f.restrictedDragon.id,
    caseCCatalog
  );
  assert.equal(restrictedResolve.changed, true);
  assert.equal(restrictedResolve.nextQty, 1);
  assert.deepEqual(restrictedResolve.entries, [{ cardId: f.restrictedDragon.id, quantity: 1 }]);

  const restrictedAtCap = resolveAmbiguousDeckEntry(
    [
      { cardId: 'bs01-125', quantity: 1 },
      { cardId: f.restrictedDragon.id, quantity: 1 },
    ],
    'bs01-125',
    f.restrictedDragon.id,
    caseCCatalog
  );
  assert.equal(restrictedAtCap.changed, true);
  assert.equal(restrictedAtCap.blockedReason, undefined);
  assert.deepEqual(restrictedAtCap.entries, [{ cardId: f.restrictedDragon.id, quantity: 1 }]);
});

test('Corrective 2: resolveCanonicalIdentitySetCode never extracts prefixes from SYNTH-* or REVIVAL-* synthetic numbers', () => {
  const synthWiki = makeSyntheticCard({
    id: 'wiki-synth-1',
    cardNumber: 'SYNTH-001',
    setCode: 'WIKI',
    name: 'Phoenix',
  });
  const synthUnset = makeSyntheticCard({
    id: 'wiki-synth-2',
    cardNumber: 'SYNTH-002',
    setCode: 'UNSET',
    name: 'Phoenix',
  });
  const revivalNone = makeSyntheticCard({
    id: 'wiki-revival-1',
    cardNumber: 'REVIVAL-001',
    setCode: 'NONE',
    name: 'Phoenix',
  });

  assert.equal(isSyntheticCardNumber(synthWiki.cardNumber), true);
  assert.equal(isSyntheticCardNumber(synthUnset.cardNumber), true);
  assert.equal(isSyntheticCardNumber(revivalNone.cardNumber), true);
  assert.equal(isSyntheticCardNumber('UNSET'), true);

  assert.equal(resolveCanonicalIdentitySetCode(synthWiki), '');
  assert.equal(resolveCanonicalIdentitySetCode(synthUnset), '');
  assert.equal(resolveCanonicalIdentitySetCode(revivalNone), '');

  // Matching names with synthetic numbers and placeholder sets must NEVER pass areSameCardIdentity or share keys
  assert.equal(areSameCardIdentity(synthWiki, synthUnset), false);
  assert.equal(areSameCardIdentity(synthWiki, revivalNone), false);
  assert.equal(buildCompositeCardIdentityKey(synthWiki), 'id:wiki-synth-1');
  assert.equal(buildCompositeCardIdentityKey(synthUnset), 'id:wiki-synth-2');
  assert.equal(buildCompositeCardIdentityKey(revivalNone), 'id:wiki-revival-1');

  // Real cardNumber prefix extraction with placeholder setCode remains intact
  assert.equal(
    resolveCanonicalIdentitySetCode({ setCode: 'WIKI', cardNumber: 'BS01-122' }),
    'BS01'
  );
});

test('Corrective 3: Shared-deck resolution handles stale directCard duplicates without false ambiguity and aligns hintless alias behavior', () => {
  const f = buildSyntheticFixtures();

  // A) Stale local directCard (same identity as verified aliasTarget, without collidingDirectIds) prefers canonical aliasTarget
  const staleCatalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.staleLocalFlameTempestAt125.id]: f.staleLocalFlameTempestAt125,
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
    },
    legacyIdAliases: {
      'bs01-125': {
        legacyId: 'bs01-125',
        canonicalCardId: 'bs01-bs01-122',
        expectedIdentity: {
          cardNumber: 'BS01-122',
          setCode: 'BS01',
          name: 'Flame Tempest',
        },
      },
    },
  };
  const staleRes = resolveSharedDeckEntryPayload(
    { cardId: 'bs01-125', cardNumber: 'BS01-122', name: 'Flame Tempest', quantity: 2 },
    staleCatalog
  );
  assert.equal(staleRes.status, 'resolved');
  if (staleRes.status === 'resolved') {
    assert.equal(staleRes.canonicalCardId, 'bs01-bs01-122');
    assert.equal(staleRes.wasAliased, true);
  }

  // True canonical collision without hints still fails closed as ambiguous
  const collisionCatalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.deadlyBalanceDirectIdCanonical.id]: f.deadlyBalanceDirectIdCanonical,
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
    },
    legacyIdAliases: staleCatalog.legacyIdAliases,
  };
  const hintlessCollision = resolveSharedDeckEntryPayload(
    { cardId: 'bs01-125', cardNumber: '', name: 'Unknown Card', quantity: 2 },
    collisionCatalog
  );
  assert.equal(hintlessCollision.status, 'ambiguous');
  if (hintlessCollision.status === 'ambiguous') {
    assert.equal(hintlessCollision.reason, 'direct_id_collision');
  }

  // B) Hintless non-colliding verified alias resolves consistently with hintless direct ID
  const nonCollidingCatalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [f.meteowurmCanonical.id]: f.meteowurmCanonical,
    },
    legacyIdAliases: {
      'legacy-flame': {
        legacyId: 'legacy-flame',
        canonicalCardId: 'bs01-bs01-122',
        expectedIdentity: { cardNumber: 'BS01-122', setCode: 'BS01', name: 'Flame Tempest' },
      },
      'legacy-dangling': {
        legacyId: 'legacy-dangling',
        canonicalCardId: 'bs99-missing',
        expectedIdentity: { cardNumber: 'BS99-001', setCode: 'BS99', name: 'Ghost Card' },
      },
    },
  };
  const hintlessDirect = resolveSharedDeckEntryPayload(
    { cardId: 'bs01-bs01-016', cardNumber: '', name: 'Unknown Card', quantity: 2 },
    nonCollidingCatalog
  );
  const hintlessAlias = resolveSharedDeckEntryPayload(
    { cardId: 'legacy-flame', cardNumber: '', name: 'Unknown Card', quantity: 2 },
    nonCollidingCatalog
  );
  assert.equal(hintlessDirect.status, 'resolved');
  assert.equal(hintlessAlias.status, 'resolved');
  if (hintlessAlias.status === 'resolved') {
    assert.equal(hintlessAlias.canonicalCardId, 'bs01-bs01-122');
    assert.equal(hintlessAlias.wasAliased, true);
  }

  // Hintless dangling alias returns unresolved
  const hintlessDangling = resolveSharedDeckEntryPayload(
    { cardId: 'legacy-dangling', cardNumber: '', name: 'Unknown Card', quantity: 1 },
    nonCollidingCatalog
  );
  assert.equal(hintlessDangling.status, 'unresolved');
  if (hintlessDangling.status === 'unresolved') {
    assert.equal(hintlessDangling.reason, 'dangling_alias');
  }
});

test('Corrective 4 & 5: Shared payloads accept non-TK tokens (BS60-T01) and enforce Tensei Side A/B checks even on WIKI numbers', () => {
  const f = buildSyntheticFixtures();
  const bs60Token = makeSyntheticCard({
    id: 'bs60-bs60-t01',
    cardNumber: 'BS60-T01',
    setCode: 'BS60',
    name: 'Dragon Knight Token',
    isToken: true,
  });
  const wikiSideA = makeSyntheticCard({
    id: 'bs52-007-side-a',
    cardNumber: 'BS52-007(A)',
    setCode: 'BS52',
    name: 'Twin Phoenix',
  });
  const wikiSideB = makeSyntheticCard({
    id: 'bs52-007-side-b',
    cardNumber: 'BS52-007(B)',
    setCode: 'BS52',
    name: 'Twin Phoenix',
  });

  const catalog: DeckCardResolutionCatalog = {
    cardsById: {
      [bs60Token.id]: bs60Token,
      [f.meteowurmCanonical.id]: f.meteowurmCanonical,
      [wikiSideA.id]: wikiSideA,
      [wikiSideB.id]: wikiSideB,
    },
    allCards: [bs60Token, f.meteowurmCanonical, wikiSideA, wikiSideB],
  };

  // Non-TK token BS60-T01 resolves cleanly instead of false identity_mismatch
  const nonTkToken = resolveSharedDeckEntryPayload(
    { cardId: 'bs60-bs60-t01', cardNumber: 'BS60-T01', name: 'Dragon Knight Token', quantity: 1 },
    catalog
  );
  assert.equal(nonTkToken.status, 'resolved');
  if (nonTkToken.status === 'resolved') {
    assert.equal(isTokenCard(nonTkToken.card), true);
  }

  // Token-marked payload (TK01 / token-*) must still reject an ordinary non-token card
  const tokenPayloadToNormal = resolveSharedDeckEntryPayload(
    { cardId: 'token-fake', cardNumber: 'BS01-016', name: 'The MeteorDragonMeteoWurm', quantity: 1 },
    catalog
  );
  assert.equal(tokenPayloadToNormal.status, 'unresolved');

  // Synthetic WIKI cardNumber with side-a / side-b ID hint enforces Side A vs Side B
  const sideAMatch = resolveSharedDeckEntryPayload(
    { cardId: 'wiki-twin-side-a', cardNumber: 'WIKI', name: 'Twin Phoenix', quantity: 1 },
    catalog
  );
  assert.equal(sideAMatch.status, 'resolved');
  if (sideAMatch.status === 'resolved') {
    assert.equal(sideAMatch.canonicalCardId, wikiSideA.id);
  }

  const sideBMatch = resolveSharedDeckEntryPayload(
    { cardId: 'wiki-twin-side-b', cardNumber: 'WIKI', name: 'Twin Phoenix', quantity: 1 },
    catalog
  );
  assert.equal(sideBMatch.status, 'resolved');
  if (sideBMatch.status === 'resolved') {
    assert.equal(sideBMatch.canonicalCardId, wikiSideB.id);
  }

  // Direct lookup of Side B card using a Side A synthetic ID must be rejected
  const crossSideDirect = resolveSharedDeckEntryPayload(
    { cardId: 'bs52-007-side-a', cardNumber: 'BS52-007(B)', name: 'Twin Phoenix', quantity: 1 },
    catalog
  );
  assert.equal(crossSideDirect.status, 'resolved');
  if (crossSideDirect.status === 'resolved') {
    assert.equal(crossSideDirect.canonicalCardId, wikiSideB.id);
  }
  const crossSideWikiMismatch = resolveSharedDeckEntryPayload(
    { cardId: 'wiki-foo-side-a', cardNumber: 'WIKI', name: 'Only Side B Card', quantity: 1 },
    {
      cardsById: {
        'bs52-099-b': makeSyntheticCard({
          id: 'bs52-099-b',
          cardNumber: 'BS52-099(B)',
          setCode: 'BS52',
          name: 'Only Side B Card',
        }),
      },
    }
  );
  assert.equal(crossSideWikiMismatch.status, 'unresolved');
});

test('Corrective 6 & 7: Over-cap/banned/token decrements, trimmed IDs, Revival scoring/linking, ordinary-card safety, malformed inputs, and reversed catalog order', () => {
  const f = buildSyntheticFixtures();

  // Ordinary cards mentioning Token / Revival / Rebirth in name or text are NOT misclassified
  const ordinaryNamedCard = makeSyntheticCard({
    id: 'bs40-001',
    cardNumber: 'BS40-001',
    setCode: 'BS40',
    name: 'Token of Revival Rebirth',
    effects: [{ timing: 'When Summoned', text: 'Summon 1 Spirit Token. Rebirth: return from trash.' }],
    flavorText: 'A revival of ancient power.',
    families: ['Rebirth'],
  });
  assert.equal(isTokenCard(ordinaryNamedCard), false);
  assert.equal(isRevivalCard(ordinaryNamedCard), false);
  assert.equal(extractTenseiSideInfo(ordinaryNamedCard), null);
  assert.equal(getMaxCardCopies(ordinaryNamedCard), 3);

  // linkTenseiRebirthPairs detects Revival via name/cardNumber hints consistently
  const tenseiRevA = makeSyntheticCard({
    id: 'bs52-007-rv-a',
    cardNumber: 'BS52-007(A)',
    setCode: 'BS52',
    name: 'Twin Phoenix (Revival)',
    isRevival: true,
  });
  const tenseiRevBHintOnly = makeSyntheticCard({
    id: 'bs52-007-rv-b',
    cardNumber: 'BS52-007(B)',
    setCode: 'BS52',
    name: 'Twin Phoenix (Revival)',
    isRevival: false,
  });
  const revLinking = linkTenseiRebirthPairs([tenseiRevA, tenseiRevBHintOnly]);
  assert.equal(revLinking.stats.confirmedPairCount, 1);

  // chooseBestCandidate in parseDecklistText uses isRevivalCard for name-hinted Revival cards
  const origSword = makeSyntheticCard({
    id: 'bs01-010-orig',
    cardNumber: 'BS01-010',
    setCode: 'BS01',
    name: 'Burning Sword',
    isRevival: false,
  });
  const hintOnlyRvSword = makeSyntheticCard({
    id: 'bs01-010-rv-hint',
    cardNumber: 'BS01-RV010',
    setCode: 'BS01',
    name: 'Burning Sword',
    isRevival: false,
  });
  const importedRv = parseDecklistText('2x Burning Sword (Revival)', [origSword, hintOnlyRvSword]);
  assert.equal(importedRv.matchedLines[0]?.matchedCard?.id, hintOnlyRvSword.id);
  const importedOrig = parseDecklistText('2x BS01-010 Burning Sword', [origSword, hintOnlyRvSword]);
  assert.equal(importedOrig.matchedLines[0]?.matchedCard?.id, origSword.id);

  // Over-cap legacy entries, banned/token decrements, duplicate raw IDs, trimmed IDs, and malformed quantities
  const catalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [f.bannedSorcery.id]: f.bannedSorcery,
      [f.tokenSpirit.id]: f.tokenSpirit,
      [f.leoBs62.id]: f.leoBs62,
      [f.leoBs70.id]: f.leoBs70,
    },
    allCards: [f.flameTempestCanonical, f.bannedSorcery, f.tokenSpirit, f.leoBs62, f.leoBs70],
  };

  // Over-cap (5 copies): +1 blocks without reducing; -1 reduces by 1 (5 -> 4)
  const overCapEntries: DeckEntry[] = [
    { cardId: 'bs01-bs01-122', quantity: 3 },
    { cardId: 'bs01-bs01-122', quantity: 2 },
  ];
  const addOverCap = applyDeckQtyUpdate(overCapEntries, 'bs01-bs01-122', 1, catalog);
  assert.equal(addOverCap.changed, false);
  assert.equal(addOverCap.blockedReason, 'max_copies');
  assert.equal(addOverCap.nextQty, 5);
  assert.deepEqual(addOverCap.entries, overCapEntries);

  const decOverCap = applyDeckQtyUpdate(overCapEntries, 'bs01-bs01-122', -1, catalog);
  assert.equal(decOverCap.changed, true);
  assert.equal(decOverCap.previousQty, 5);
  assert.equal(decOverCap.nextQty, 4);
  assert.deepEqual(decOverCap.entries, [{ cardId: 'bs01-bs01-122', quantity: 4 }]);

  // Banned / Token legacy entries with qty 2 decrement by 1 (2 -> 1), not wiped straight to 0
  const decBanned = applyDeckQtyUpdate([{ cardId: f.bannedSorcery.id, quantity: 2 }], f.bannedSorcery.id, -1, catalog);
  assert.equal(decBanned.changed, true);
  assert.equal(decBanned.nextQty, 1);
  assert.deepEqual(decBanned.entries, [{ cardId: f.bannedSorcery.id, quantity: 1 }]);

  const decToken = applyDeckQtyUpdate([{ cardId: f.tokenSpirit.id, quantity: 2 }], f.tokenSpirit.id, -1, catalog);
  assert.equal(decToken.changed, true);
  assert.equal(decToken.nextQty, 1);
  assert.deepEqual(decToken.entries, [{ cardId: f.tokenSpirit.id, quantity: 1 }]);

  // Trimmed raw ID matching for unresolved duplicate rows
  const wsUnresolved: DeckEntry[] = [
    { cardId: ' missing-raw ', quantity: 1 },
    { cardId: 'missing-raw', quantity: 2 },
  ];
  const decWsUnresolved = applyDeckQtyUpdate(wsUnresolved, 'missing-raw', -1, catalog);
  assert.equal(decWsUnresolved.changed, true);
  assert.equal(decWsUnresolved.previousQty, 3);
  assert.equal(decWsUnresolved.nextQty, 2);
  assert.deepEqual(decWsUnresolved.entries, [{ cardId: 'missing-raw', quantity: 2 }]);

  // Blank/whitespace IDs & zero/negative/NaN quantities
  assert.equal(resolveDeckEntryCard('', catalog).status, 'unresolved');
  assert.equal(resolveDeckEntryCard('   ', catalog).status, 'unresolved');
  assert.equal(applyDeckQtyUpdate(overCapEntries, '   ', 1, catalog).blockedReason, 'invalid_card_id');
  const cleanSummary = aggregateDeckEntries(
    [
      { cardId: 'bs01-bs01-122', quantity: 0 },
      { cardId: 'bs01-bs01-122', quantity: -3 },
      { cardId: 'bs01-bs01-122', quantity: Number.NaN },
      { cardId: 'bs01-bs01-122', quantity: 1 },
      { cardId: 'bs01-bs01-122', quantity: 1 },
    ],
    catalog
  );
  assert.equal(cleanSummary.rawTotalCards, 2);
  assert.equal(cleanSummary.rows.length, 1);
  assert.deepEqual(cleanSummary.rows[0].sourceCardIds, ['bs01-bs01-122']);

  // Cross-set reprint in shared payload & reversed catalog order equivalence
  const reversedCatalog: DeckCardResolutionCatalog = {
    ...catalog,
    allCards: [...(catalog.allCards || [])].reverse(),
  };
  const sharedPayloads = [
    { cardId: 'bs70-bs62-069', cardNumber: 'BS62-069', name: 'The Leozard Kingdom', quantity: 2 },
    { cardId: 'bs01-bs01-122', cardNumber: 'BS01-122', name: 'Flame Tempest', quantity: 0 },
    { cardId: 'bs01-bs01-122', cardNumber: 'BS01-122', name: 'Flame Tempest', quantity: Number.NaN },
    { cardId: 'old-leo-id', cardNumber: 'BS62-069', name: 'The Leozard Kingdom', quantity: 1 },
  ];
  const forwardBatch = resolveSharedDeckPayload(sharedPayloads, catalog);
  const reverseBatch = resolveSharedDeckPayload(sharedPayloads, reversedCatalog);
  assert.equal(forwardBatch.summary.rawTotalCards, 3);
  assert.equal(forwardBatch.summary.resolvedTotalCards, 2);
  assert.equal(forwardBatch.summary.ambiguousTotalCards, 1);
  assert.equal(reverseBatch.summary.rawTotalCards, forwardBatch.summary.rawTotalCards);
  assert.equal(reverseBatch.summary.resolvedTotalCards, forwardBatch.summary.resolvedTotalCards);
  assert.equal(reverseBatch.summary.ambiguousTotalCards, forwardBatch.summary.ambiguousTotalCards);
  assert.deepEqual(
    forwardBatch.matchedEntries.map((m) => m.resolution.status === 'resolved' && m.resolution.canonicalCardId),
    reverseBatch.matchedEntries.map((m) => m.resolution.status === 'resolved' && m.resolution.canonicalCardId)
  );
});

// ============================================================================
// GATE 3 STAGES 1–2 SYNTHETIC REGRESSION TESTS
// ============================================================================

test('Gate 3 Stage 1 & 2: Unknown saved card IDs and token-like IDs survive initial deck hydration', () => {
  const savedPayload: Deck[] = [
    {
      id: 'deck-saved-1',
      name: 'Saved Legacy Deck',
      format: 'Eternal',
      archetype: 'Legacy',
      updatedAt: '2026-12-01',
      entries: [
        { cardId: 'unknown-legacy-bs42-001', quantity: 2 },
        { cardId: 'bs01-125', quantity: 3 },
        { cardId: 'token-dragon-01', quantity: 1 },
        { cardId: 'bs01-001', quantity: 3 },
      ],
    },
  ];

  const hydrated = hydrateSavedDecksFromStorage(JSON.stringify(savedPayload), []);
  assert.equal(hydrated.length, 1);
  assert.deepEqual(hydrated[0].entries, [
    { cardId: 'unknown-legacy-bs42-001', quantity: 2 },
    { cardId: 'bs01-125', quantity: 3 },
    { cardId: 'token-dragon-01', quantity: 1 },
    { cardId: 'bs01-001', quantity: 3 },
  ]);

  // Existing behavior preserved when resolution catalog uses empty default alias/collision maps
  const f = buildSyntheticFixtures();
  const emptyMapCatalog = buildDeckResolutionCatalog({
    cardsById: { [f.flameTempestCanonical.id]: f.flameTempestCanonical },
  });
  assert.deepEqual(emptyMapCatalog.legacyIdAliases, {});
  assert.deepEqual(emptyMapCatalog.collidingDirectIds, {});
});

test('Gate 3 Stage 2: Case C bs01-125 survives token stripping and legality cleanup in both Standard and Eternal', () => {
  const f = buildSyntheticFixtures();
  const catalog = buildDeckResolutionCatalog({
    cardsById: {
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [f.deadlyBalanceDirectIdCanonical.id]: f.deadlyBalanceDirectIdCanonical,
      [f.tokenSpirit.id]: f.tokenSpirit,
      [f.bannedSorcery.id]: f.bannedSorcery,
    },
    legacyIdAliases: {
      'bs01-125': {
        legacyId: 'bs01-125',
        canonicalCardId: f.flameTempestCanonical.id,
        expectedIdentity: {
          cardNumber: 'BS01-122',
          name: 'Flame Tempest',
          setCode: 'BS01',
          isRevival: false,
          isToken: false,
        },
        source: 'synthetic_fixture',
      },
    },
    collidingDirectIds: {
      'bs01-125': {
        collidingId: 'bs01-125',
        canonicalCardId: f.deadlyBalanceDirectIdCanonical.id,
        canonicalIdentity: {
          cardNumber: 'BS01-125',
          name: 'Deadly Balance',
          setCode: 'BS01',
          isRevival: false,
          isToken: false,
        },
        legacyTargetCardId: f.flameTempestCanonical.id,
        legacyIdentity: {
          cardNumber: 'BS01-122',
          name: 'Flame Tempest',
          setCode: 'BS01',
          isRevival: false,
          isToken: false,
        },
      },
    },
  });

  const decks: Deck[] = [
    {
      id: 'deck-case-c-std',
      name: 'Standard Case C Deck',
      format: 'Standard',
      archetype: 'Test',
      updatedAt: '2026-12-01',
      entries: [
        { cardId: 'bs01-125', quantity: 3 },
        { cardId: 'unknown-missing-card', quantity: 2 },
        { cardId: f.tokenSpirit.id, quantity: 1 },
        { cardId: f.bannedSorcery.id, quantity: 2 },
      ],
    },
    {
      id: 'deck-case-c-etn',
      name: 'Eternal Case C Deck',
      format: 'Eternal',
      archetype: 'Test',
      updatedAt: '2026-12-01',
      entries: [{ cardId: 'bs01-125', quantity: 3 }],
    },
  ];

  // 1) Token strip preserves Case C bs01-125 & unknown card, removes only confirmed token
  const tokenStripped = applyAutoStripTokensToDecks(decks, catalog, { catalogReady: true });
  assert.equal(tokenStripped.changed, true);
  assert.equal(tokenStripped.strippedCount, 1);
  assert.equal(tokenStripped.preservedAmbiguousCount, 2);
  assert.equal(tokenStripped.preservedUnresolvedCount, 1);
  assert.deepEqual(tokenStripped.decks[0].entries, [
    { cardId: 'bs01-125', quantity: 3 },
    { cardId: 'unknown-missing-card', quantity: 2 },
    { cardId: f.bannedSorcery.id, quantity: 2 },
  ]);
  assert.deepEqual(tokenStripped.decks[1].entries, [{ cardId: 'bs01-125', quantity: 3 }]);

  // 2) Legality cleanup preserves Case C bs01-125 & unknown card even in Standard format
  const stdCleaned = applyRemoveIllegalCardsToDecks(tokenStripped.decks, 'deck-case-c-std', catalog, '2026-12-05');
  assert.equal(stdCleaned.changed, true);
  assert.equal(stdCleaned.removedCount, 1); // only bannedSorcery
  assert.equal(stdCleaned.preservedAmbiguousCount, 1);
  assert.equal(stdCleaned.preservedUnresolvedCount, 1);
  assert.deepEqual(stdCleaned.decks[0].entries, [
    { cardId: 'bs01-125', quantity: 3 },
    { cardId: 'unknown-missing-card', quantity: 2 },
  ]);

  // 3) Eternal deck containing only Case C bs01-125 stays completely unchanged
  const etnCleaned = applyRemoveIllegalCardsToDecks(stdCleaned.decks, 'deck-case-c-etn', catalog, '2026-12-05');
  assert.equal(etnCleaned.changed, false);
  assert.equal(etnCleaned.removedCount, 0);
  assert.equal(etnCleaned.preservedAmbiguousCount, 1);
  assert.deepEqual(etnCleaned.decks[1].entries, [{ cardId: 'bs01-125', quantity: 3 }]);
});

test('Gate 3 Stage 2: Confirmed tokens strip only after catalog loading completes, and incomplete catalogs never strip normal cards', () => {
  const f = buildSyntheticFixtures();
  const staleFalseTokenNormalCard = makeSyntheticCard({
    id: 'bs01-016',
    cardNumber: 'BS01-016',
    setCode: 'BS01',
    name: 'MeteoWurm',
    isToken: true, // simulates corrupt/stale pre-load cache before /cards.json completes
  });
  const realNormalCard = makeSyntheticCard({
    id: 'bs01-016',
    cardNumber: 'BS01-016',
    setCode: 'BS01',
    name: 'MeteoWurm',
    isToken: false,
  });
  const deferredToken = makeSyntheticCard({
    id: 'tk-later-01',
    cardNumber: 'TK01',
    setCode: 'TOKENS',
    name: 'Soldier Token',
    isToken: true,
  });

  const incompleteCatalog = buildDeckResolutionCatalog({
    cardsById: {
      [staleFalseTokenNormalCard.id]: staleFalseTokenNormalCard,
      [deferredToken.id]: deferredToken,
    },
  });

  const decks: Deck[] = [
    {
      id: 'deck-boot-1',
      name: 'Boot Deck',
      format: 'Eternal',
      archetype: 'Test',
      updatedAt: '2026-12-01',
      entries: [
        { cardId: 'bs01-016', quantity: 3 },
        { cardId: 'not-loaded-yet-card', quantity: 2 },
        { cardId: 'tk-later-01', quantity: 2 },
      ],
    },
  ];

  // Before catalog loading completes: NOTHING is stripped (neither stale card nor token)
  const beforeLoad = applyAutoStripTokensToDecks(decks, incompleteCatalog, { catalogReady: false });
  assert.equal(beforeLoad.changed, false);
  assert.equal(beforeLoad.strippedCount, 0);
  assert.deepEqual(beforeLoad.decks[0].entries, decks[0].entries);

  // After /cards.json + offline snapshot complete with real non-token metadata:
  // only confirmed token is stripped; normal card and still-missing card survive.
  const completeCatalog = buildDeckResolutionCatalog({
    cardsById: {
      [realNormalCard.id]: realNormalCard,
      [deferredToken.id]: deferredToken,
    },
  });
  const afterLoad = applyAutoStripTokensToDecks(beforeLoad.decks, completeCatalog, { catalogReady: true });
  assert.equal(afterLoad.changed, true);
  assert.equal(afterLoad.strippedCount, 1);
  assert.equal(afterLoad.preservedUnresolvedCount, 1);
  assert.deepEqual(afterLoad.decks[0].entries, [
    { cardId: 'bs01-016', quantity: 3 },
    { cardId: 'not-loaded-yet-card', quantity: 2 },
  ]);
});

test('Gate 3 Stage 2: Unresolved and ambiguous entries remain in LocalStorage & cloud-sync payloads, and raw IDs/quantities stay untouched unless permitted cleanup applies', () => {
  const f = buildSyntheticFixtures();
  const stdOnlyLegal = makeSyntheticCard({
    id: '26rbs01-001',
    cardNumber: '26RBS01-001',
    setCode: '26RBS01',
    name: 'Genesis Dragon',
    formats: ['Standard', 'Eternal'],
  });
  const eternalOnlyLegal = makeSyntheticCard({
    id: 'bs09-x35',
    cardNumber: 'BS09-X35',
    setCode: 'BS09',
    name: 'Eternal Nova',
    formats: ['Eternal'],
  });

  const catalog = buildDeckResolutionCatalog({
    cardsById: {
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [f.deadlyBalanceDirectIdCanonical.id]: f.deadlyBalanceDirectIdCanonical,
      [stdOnlyLegal.id]: stdOnlyLegal,
      [eternalOnlyLegal.id]: eternalOnlyLegal,
    },
    legacyIdAliases: {
      'legacy-flame-tempest': {
        legacyId: 'legacy-flame-tempest',
        canonicalCardId: f.flameTempestCanonical.id,
        expectedIdentity: {
          cardNumber: 'BS01-122',
          name: 'Flame Tempest',
          setCode: 'BS01',
          isRevival: false,
          isToken: false,
        },
        source: 'synthetic_fixture',
      },
      'bs01-125': {
        legacyId: 'bs01-125',
        canonicalCardId: f.flameTempestCanonical.id,
        expectedIdentity: {
          cardNumber: 'BS01-122',
          name: 'Flame Tempest',
          setCode: 'BS01',
          isRevival: false,
          isToken: false,
        },
        source: 'synthetic_fixture',
      },
    },
    collidingDirectIds: {
      'bs01-125': {
        collidingId: 'bs01-125',
        canonicalCardId: f.deadlyBalanceDirectIdCanonical.id,
        canonicalIdentity: {
          cardNumber: 'BS01-125',
          name: 'Deadly Balance',
          setCode: 'BS01',
          isRevival: false,
          isToken: false,
        },
        legacyTargetCardId: f.flameTempestCanonical.id,
        legacyIdentity: {
          cardNumber: 'BS01-122',
          name: 'Flame Tempest',
          setCode: 'BS01',
          isRevival: false,
          isToken: false,
        },
      },
    },
  });

  const initialDecks: Deck[] = [
    {
      id: 'deck-cloud-1',
      name: 'Cloud Safe Deck',
      format: 'Eternal',
      archetype: 'Custom',
      updatedAt: '2026-12-01',
      entries: [
        { cardId: 'legacy-flame-tempest', quantity: 2 },
        { cardId: 'bs01-125', quantity: 3 },
        { cardId: 'unresolved-future-id', quantity: 1 },
        { cardId: stdOnlyLegal.id, quantity: 3 },
      ],
    },
  ];

  // Simulated LocalStorage persistence + re-hydration retains every raw ID and quantity verbatim
  const serializedForLocalStorage = JSON.stringify(initialDecks);
  const rehydrated = hydrateSavedDecksFromStorage(serializedForLocalStorage, []);
  const initialSig = buildDeckLibrarySyncSignature(rehydrated);

  // Neither token-strip nor legality cleanup alters raw IDs/quantities when all resolved entries are legal
  const postTokenStrip = applyAutoStripTokensToDecks(rehydrated, catalog, { catalogReady: true });
  assert.equal(postTokenStrip.changed, false);
  const postClean = applyRemoveIllegalCardsToDecks(postTokenStrip.decks, 'deck-cloud-1', catalog, '2026-12-05');
  assert.equal(postClean.changed, false);
  assert.deepEqual(postClean.decks[0].entries, initialDecks[0].entries);

  // Cloud auto-save must NOT fire an accidental delete/write because signature stayed identical
  const autoSaveBeforeEdit = shouldTriggerCloudAutoSave({
    currentUserUid: 'uid-test',
    cloudHydratedUid: 'uid-test',
    writeCooldownActive: false,
    decks: postClean.decks,
    lastSyncedSignature: initialSig,
  });
  assert.equal(autoSaveBeforeEdit.shouldSync, false);

  // Even when a permitted cleanup runs (switching to Standard + duplicate legacy alias exceeding max 3 copies),
  // unresolved & ambiguous entries remain intact in both LocalStorage JSON and cloud-sync signature payload,
  // and legacy-flame-tempest preserves its raw cardId (clamped from 2+2 -> 3 total).
  const splitAndIllegalDecks: Deck[] = [
    {
      ...rehydrated[0],
      format: 'Standard',
      entries: [
        { cardId: f.flameTempestCanonical.id, quantity: 2 },
        { cardId: 'legacy-flame-tempest', quantity: 2 }, // Eternal-only card in Standard -> removed
        { cardId: eternalOnlyLegal.id, quantity: 2 }, // Eternal-only card in Standard -> removed
        { cardId: 'bs01-125', quantity: 3 }, // Case C ambiguous -> preserved
        { cardId: 'unresolved-future-id', quantity: 1 }, // unresolved -> preserved
        { cardId: stdOnlyLegal.id, quantity: 3 }, // legal in Standard -> preserved
      ],
    },
  ];
  const stdCleanup = applyRemoveIllegalCardsToDecks(splitAndIllegalDecks, 'deck-cloud-1', catalog, '2026-12-05');
  assert.equal(stdCleanup.changed, true);
  assert.deepEqual(stdCleanup.decks[0].entries, [
    { cardId: 'bs01-125', quantity: 3 },
    { cardId: 'unresolved-future-id', quantity: 1 },
    { cardId: stdOnlyLegal.id, quantity: 3 },
  ]);

  const savedAfterCleanup = hydrateSavedDecksFromStorage(JSON.stringify(stdCleanup.decks), []);
  assert.deepEqual(savedAfterCleanup[0].entries, [
    { cardId: 'bs01-125', quantity: 3 },
    { cardId: 'unresolved-future-id', quantity: 1 },
    { cardId: stdOnlyLegal.id, quantity: 3 },
  ]);
  const cloudSyncAfterCleanup = shouldTriggerCloudAutoSave({
    currentUserUid: 'uid-test',
    cloudHydratedUid: 'uid-test',
    writeCooldownActive: false,
    decks: savedAfterCleanup,
    lastSyncedSignature: initialSig,
  });
  assert.equal(cloudSyncAfterCleanup.shouldSync, true);
  assert.equal(cloudSyncAfterCleanup.nextSignature.includes('"bs01-125",3'), true);
  assert.equal(cloudSyncAfterCleanup.nextSignature.includes('"unresolved-future-id",1'), true);

  // Permitted copy-limit clamp on aliased + canonical Eternal deck preserves raw IDs without rewriting
  const eternalOverCap: Deck[] = [
    {
      ...rehydrated[0],
      format: 'Eternal',
      entries: [
        { cardId: f.flameTempestCanonical.id, quantity: 2 },
        { cardId: 'legacy-flame-tempest', quantity: 2 },
        { cardId: 'bs01-125', quantity: 3 },
      ],
    },
  ];
  const clampedResult = applyRemoveIllegalCardsToDecks(eternalOverCap, 'deck-cloud-1', catalog, '2026-12-05');
  assert.equal(clampedResult.changed, true);
  assert.equal(clampedResult.clampedCount, 1);
  assert.deepEqual(clampedResult.decks[0].entries, [
    { cardId: f.flameTempestCanonical.id, quantity: 2 },
    { cardId: 'legacy-flame-tempest', quantity: 1 },
    { cardId: 'bs01-125', quantity: 3 },
  ]);
});

test('Gate 3 Stages 1 & 2 App.tsx integration contract holds', () => {
  const appSource = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
  assert.equal(appSource.includes('buildDeckResolutionCatalog'), true);
  assert.equal(appSource.includes('hydrateSavedDecksFromStorage'), true);
  assert.equal(appSource.includes('applyAutoStripTokensToDecks'), true);
  assert.equal(appSource.includes('applyRemoveIllegalCardsToDecks'), true);
  assert.equal(appSource.includes('const isCatalogHydrated = !loadingCardsJson && offlineSnapshotLoaded;'), true);
  assert.equal(
    appSource.includes('e.quantity > 0 && !isTokenCard(cardsMap[e.cardId])'),
    false,
    'Synchronous token filter during initial deck hydration must be removed'
  );
});


