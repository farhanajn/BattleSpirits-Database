import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BattleSpiritsCard, Deck, DeckEntry, ProductSet } from '../src/types/card.ts';
import {
  applyAutoStripTokensToDecks,
  applyDeckQtyUpdateToDecks,
  applyRemoveIllegalCardsToDecks,
  applyRemovePreservedEntryToDecks,
  applyResolveAmbiguousEntryToDecks,
  applySharedDeckImportToDecks,
  buildActiveDeckQtyMap,
  buildActiveDeckSummary,
  buildDeckLibrarySyncSignature,
  buildDeckResolutionCatalog,
  buildDeckWikiBackupCardsMap,
  buildNavigableCards,
  buildSharedDeckImportPlan,
  clampPreservedCardId,
  formatDeckQtyAddToastMessage,
  formatRemoveIllegalCardsToastMessage,
  formatSharedDeckImportToastMessage,
  hydrateSavedDecksFromStorage,
  MAX_PRESERVED_CARD_ID_LENGTH,
  shouldTriggerCloudAutoSave,
} from '../src/App.tsx';
import {
  buildShareDeckUrl,
  decodeSharedDeck,
  encodeSharedDeck,
  serializeSharedDeckPayload,
  type SharedDeckPayload,
} from '../src/utils/deckShare.ts';
import {
  buildDeckCsvString,
  buildDeckImageExportModel,
  buildDeckJsonString,
  buildDeckTextString,
  buildLocalRecoveredDeckEntries,
  getDeckImageExportPreflight,
  inspectDeckRecoveryInput,
  normalizeDeckFormatForExport,
  recoverDeckFromCsvString,
  recoverDeckFromJsonString,
  recoverDeckFromTextExport,
  stripUtf8Bom,
} from '../src/utils/deckDataExporter.ts';
import { buildDeckImageFilename } from '../src/utils/deckImageExporter.ts';
import {
  DeckBuilderView,
  getDeckLegalityStatusInfo,
  MAX_DECK_IMPORT_FILE_BYTES,
  readAndValidateDeckImportFile,
  validateDeckImportFile,
} from '../src/components/DeckBuilderView.tsx';
import { SearchCardGrid } from '../src/components/SearchCardGrid.tsx';
import { loadOfflineSnapshot } from '../src/utils/offlineCardStore.ts';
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
  applyImportLineCandidateSelections,
  buildImportedDeckEntries,
  buildPersistableSharedDeckEntries,
  compactCardNumber,
  normalizeCardNumber,
  parseDecklistText,
  parseResolvedTextMetadataLine,
} from '../src/utils/decklistImport.ts';
import {
  compareGameplayEquivalence,
  consolidateCatalogCards,
  normalizeReprintBaseName,
} from '../src/utils/reprintConsolidation.ts';
import {
  aggregateDeckEntries,
  aggregateDeckEntriesWithSourceIndex,
  applyDeckQtyUpdate,
  formatBlockedPreservedDeckMessage,
  getCardFormatLegality,
  getVerifiedCardFormats,
  isExactSamePersistableCard,
  removeIllegalDeckCards,
  removePreservedDeckEntry,
  resolveAmbiguousDeckEntry,
  resolveAmbiguousDeckEntryWithOutcome,
  resolveDeckEntries,
  resolveDeckEntriesWithSourceIndex,
  resolveDeckEntryCard,
  resolveSharedDeckEntryPayload,
  resolveSharedDeckPayload,
  stripKnownTokenEntries,
  verifyCardMatchesExpectedIdentity,
  verifyPersistableSharedDeckResolution,
  type DeckCardResolutionCatalog,
  type PersistableSharedDeckResult,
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

// ============================================================================
// GATE 3 STAGE 3 REGRESSION TESTS — Display, Quantities, Import Merge & Backup
// ============================================================================

test('Gate 3 Stage 3: Canonical deck display aggregates aliases, preserves unresolved/ambiguous entries, and keeps reprints separate', () => {
  const f = buildSyntheticFixtures();
  const catalog = buildDeckResolutionCatalog({
    cardsById: {
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [f.deadlyBalanceDirectIdCanonical.id]: f.deadlyBalanceDirectIdCanonical,
      [f.meteowurmCanonical.id]: f.meteowurmCanonical,
      [f.revivalDragon.id]: f.revivalDragon,
    },
    allCards: [
      f.flameTempestCanonical,
      f.deadlyBalanceDirectIdCanonical,
      f.meteowurmCanonical,
      f.revivalDragon,
    ],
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

  const mixedDeck: Deck = {
    id: 'deck-stage3-mixed',
    name: 'Stage 3 Mixed Deck',
    format: 'Eternal',
    archetype: 'Red/Purple',
    updatedAt: '2026-12-06',
    entries: [
      { cardId: f.flameTempestCanonical.id, quantity: 1 },
      { cardId: 'legacy-flame-tempest', quantity: 2 },
      { cardId: f.meteowurmCanonical.id, quantity: 2 },
      { cardId: f.revivalDragon.id, quantity: 1 },
      { cardId: 'bs01-125', quantity: 2 },
      { cardId: 'future-card-999', quantity: 1 },
    ],
  };

  const mixedHtml = renderToStaticMarkup(
    React.createElement(DeckBuilderView, {
      decks: [mixedDeck],
      activeDeckId: mixedDeck.id,
      cardsById: catalog.cardsById,
      allCards: catalog.allCards,
      resolutionCatalog: catalog,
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

  // Alias + canonical merged into single row (×3) and distinct Original vs Revival reprints stay separate
  assert.equal(mixedHtml.includes('Flame Tempest'), true);
  assert.equal(mixedHtml.includes('The MeteorDragonMeteoWurm (Revival)'), true);
  assert.equal(mixedHtml.includes('3 unique · 3 preserved'), true);
  assert.equal(mixedHtml.includes('>9<span class="text-sm font-normal text-slate-400"> / 40+</span>'), true);
  assert.equal(mixedHtml.includes('Preserved Unresolved / Ambiguous Entries (3 cards)'), true);
  assert.equal(mixedHtml.includes('bs01-125'), true);
  assert.equal(mixedHtml.includes('future-card-999'), true);
  assert.equal(mixedHtml.includes('This deck is currently empty.'), false);

  // Deck containing ONLY preserved unresolved/ambiguous entries must NOT render as empty
  const preservedOnlyDeck: Deck = {
    id: 'deck-stage3-preserved-only',
    name: 'Preserved Only Deck',
    format: 'Eternal',
    archetype: 'Legacy',
    updatedAt: '2026-12-06',
    entries: [
      { cardId: 'bs01-125', quantity: 2 },
      { cardId: 'future-card-999', quantity: 1 },
    ],
  };

  const preservedOnlyHtml = renderToStaticMarkup(
    React.createElement(DeckBuilderView, {
      decks: [preservedOnlyDeck],
      activeDeckId: preservedOnlyDeck.id,
      cardsById: catalog.cardsById,
      allCards: catalog.allCards,
      resolutionCatalog: catalog,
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

  assert.equal(preservedOnlyHtml.includes('This deck is currently empty.'), false);
  assert.equal(preservedOnlyHtml.includes('3 saved cards preserved while catalog entries remain unresolved or ambiguous.'), true);
  assert.equal(preservedOnlyHtml.includes('bs01-125'), true);
  assert.equal(preservedOnlyHtml.includes('future-card-999'), true);
});

test('Gate 3 Stage 3: Quantity maps, navigableCards, SearchCardGrid wiring, and copy-limit enforcement across aliases', () => {
  const f = buildSyntheticFixtures();
  const reprintA = makeSyntheticCard({
    id: 'bs50-bs50-001',
    cardNumber: 'BS50-001',
    setCode: 'BS50',
    name: 'Reprint Dragon',
    formats: ['Eternal'],
  });
  const reprintB = makeSyntheticCard({
    id: 'bsc36-bs50-001',
    cardNumber: 'BS50-001',
    setCode: 'BSC36',
    name: 'Reprint Dragon',
    formats: ['Eternal'],
  });
  const catalog = buildDeckResolutionCatalog({
    cardsById: {
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [f.deadlyBalanceDirectIdCanonical.id]: f.deadlyBalanceDirectIdCanonical,
      [reprintA.id]: reprintA,
      [reprintB.id]: reprintB,
      [f.restrictedDragon.id]: f.restrictedDragon,
      [f.bannedSorcery.id]: f.bannedSorcery,
      [f.tokenSpirit.id]: f.tokenSpirit,
    },
    allCards: [
      f.flameTempestCanonical,
      f.deadlyBalanceDirectIdCanonical,
      reprintA,
      reprintB,
      f.restrictedDragon,
      f.bannedSorcery,
      f.tokenSpirit,
    ],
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
      'legacy-reprint-b': {
        legacyId: 'legacy-reprint-b',
        canonicalCardId: reprintB.id,
        expectedIdentity: {
          cardNumber: 'BS50-001',
          name: 'Reprint Dragon',
          setCode: 'BSC36',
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

  const deck: Deck = {
    id: 'deck-qty-test',
    name: 'Qty Test',
    format: 'Eternal',
    archetype: 'Test',
    updatedAt: '2026-12-06',
    entries: [
      { cardId: f.flameTempestCanonical.id, quantity: 1 },
      { cardId: 'legacy-flame-tempest', quantity: 2 },
      { cardId: reprintA.id, quantity: 1 },
      { cardId: 'legacy-reprint-b', quantity: 2 },
      { cardId: 'bs01-125', quantity: 3 },
      { cardId: 'unresolved-future-card', quantity: 2 },
    ],
  };

  const summary = buildActiveDeckSummary(deck, catalog);
  const qtyMap = buildActiveDeckQtyMap(summary);

  assert.equal(summary.rawTotalCards, 11);
  assert.equal(summary.resolvedTotalCards, 6);
  assert.equal(summary.ambiguousTotalCards, 3);
  assert.equal(summary.unresolvedTotalCards, 2);

  // Alias + canonical aggregate cleanly; distinct reprints stay separate; ambiguous/unresolved omitted from qtyMap
  assert.equal(qtyMap[f.flameTempestCanonical.id], 3);
  assert.equal(qtyMap[reprintA.id], 1);
  assert.equal(qtyMap[reprintB.id], 2);
  assert.equal(qtyMap['legacy-flame-tempest'], undefined);
  assert.equal(qtyMap['bs01-125'], undefined);
  assert.equal(qtyMap['unresolved-future-card'], undefined);

  // navigableCards in decks tab uses resolved canonical records cleanly
  const navCards = buildNavigableCards({
    activeTab: 'decks',
    filteredCards: [],
    activeDeckSummary: summary,
    allCardsList: catalog.allCards || [],
    formatFilter: 'All',
  });
  assert.deepEqual(
    navCards.map((c) => c.id),
    [f.flameTempestCanonical.id, reprintA.id, reprintB.id]
  );

  // SearchCardGrid passes activeDeckQtyMap to CardThumbnail (including non-canonical printing qty & blocking false colliding qty)
  const consolidated = consolidateCatalogCards(
    [f.flameTempestCanonical, f.deadlyBalanceDirectIdCanonical, reprintA, reprintB],
    [makeSyntheticSet('BS01', '2008-09-13'), makeSyntheticSet('BS50', '2019-10-26'), makeSyntheticSet('BSC36', '2020-02-22')]
  );
  const gridHtml = renderToStaticMarkup(
    React.createElement(SearchCardGrid, {
      groups: consolidated.groups,
      prefetchCards: consolidated.groups.map((g) => g.canonicalCard),
      matchedPrintingByCanonicalId: { [reprintA.id]: reprintB.id },
      matchedSideByCanonicalId: {},
      activeDeckQtyMap: qtyMap,
      isActive: true,
      effectiveWikiQuery: '',
      wikiSearchLoading: false,
      uniqueWikiPreviewGroups: [],
      uniqueWikiPreviewCount: 0,
      isAdmin: false,
      adminLoading: false,
      onSelectCard: () => {},
      onAddToDeck: () => {},
      onRunWikiSearch: () => {},
      onNotify: () => {},
    })
  );
  // Flame Tempest shows 3/3, Reprint Dragon matched printing BSC36 shows 2/3, colliding bs01-125 shows Deck (not 3/3)
  assert.equal(gridHtml.includes('3/3'), true);
  assert.equal(gridHtml.includes('2/3'), true);

  // Quantity updates block ambiguous targets on both + and - while preserving all unrelated entries
  const incAmbiguous = applyDeckQtyUpdateToDecks([deck], deck.id, 'bs01-125', 1, catalog, '2026-12-06');
  assert.equal(incAmbiguous.result.changed, false);
  assert.equal(incAmbiguous.result.blockedReason, 'ambiguous');
  assert.deepEqual(incAmbiguous.decks[0].entries, deck.entries);

  const decAmbiguous = applyDeckQtyUpdateToDecks([deck], deck.id, 'bs01-125', -1, catalog, '2026-12-06');
  assert.equal(decAmbiguous.result.changed, false);
  assert.equal(decAmbiguous.result.blockedReason, 'ambiguous');
  assert.deepEqual(decAmbiguous.decks[0].entries, deck.entries);

  // Copy limits enforced across alias + canonical (Flame Tempest already has 1 + 2 = 3)
  const incFlameOverCap = applyDeckQtyUpdateToDecks([deck], deck.id, f.flameTempestCanonical.id, 1, catalog, '2026-12-06');
  assert.equal(incFlameOverCap.result.changed, false);
  assert.equal(incFlameOverCap.result.blockedReason, 'max_copies');
  assert.equal(incFlameOverCap.result.previousQty, 3);

  // Non-finite, non-integer, and zero deltas rejected safely
  assert.equal(applyDeckQtyUpdate(deck.entries, reprintA.id, Number.NaN, catalog).changed, false);
  assert.equal(applyDeckQtyUpdate(deck.entries, reprintA.id, 1.5, catalog).changed, false);
  assert.equal(applyDeckQtyUpdate(deck.entries, reprintA.id, 0, catalog).changed, false);

  // Legal increment on reprintA updates reprintA cleanly while keeping legacy alias, ambiguous, and unresolved rows intact
  const incReprintA = applyDeckQtyUpdateToDecks([deck], deck.id, reprintA.id, 1, catalog, '2026-12-06');
  assert.equal(incReprintA.result.changed, true);
  assert.equal(incReprintA.result.nextQty, 2);
  assert.deepEqual(incReprintA.decks[0].entries, [
    { cardId: f.flameTempestCanonical.id, quantity: 1 },
    { cardId: 'legacy-flame-tempest', quantity: 2 },
    { cardId: reprintA.id, quantity: 2 },
    { cardId: 'legacy-reprint-b', quantity: 2 },
    { cardId: 'bs01-125', quantity: 3 },
    { cardId: 'unresolved-future-card', quantity: 2 },
  ]);
});

test('Gate 3 Stage 3: Import merge resolves aliases before summing, keeps distinct reprints separate, preserves unresolved/ambiguous, and refuses silent duplicate-number choice', () => {
  const f = buildSyntheticFixtures();
  const flameVsDeadlyDupNumFlame = makeSyntheticCard({
    ...f.flameTempestCanonical,
    cardNumber: 'BS01-125',
  });
  const deadlyAtDupNum = f.deadlyBalanceCanonical;

  const reprintA = makeSyntheticCard({
    id: 'bs50-bs50-001',
    cardNumber: 'BS50-001',
    setCode: 'BS50',
    name: 'Reprint Dragon',
    formats: ['Eternal'],
  });
  const reprintB = makeSyntheticCard({
    id: 'bsc36-bs50-001',
    cardNumber: 'BS50-001',
    setCode: 'BSC36',
    name: 'Reprint Dragon',
    formats: ['Eternal'],
  });

  // 1) Duplicate card-number candidate collision in parseDecklistText without disambiguating name
  const dupParse = parseDecklistText(
    '3x BS01-125\n2x Flame Tempest BS01-125\n1x Deadly Balance BS01-125',
    [flameVsDeadlyDupNumFlame, deadlyAtDupNum],
    'Eternal'
  );
  assert.equal(dupParse.matchedLines.length, 2);
  assert.equal(dupParse.unmatchedLines.length, 1);
  assert.equal(dupParse.unmatchedLines[0].rawText, '3x BS01-125');
  assert.equal(
    (dupParse.unmatchedLines[0].reason || '').includes('cannot disambiguate duplicate card-number candidates'),
    true
  );
  assert.equal(dupParse.matchedLines[0].matchedCard?.id, flameVsDeadlyDupNumFlame.id);
  assert.equal(dupParse.matchedLines[1].matchedCard?.id, deadlyAtDupNum.id);

  // 2) Duplicate card-number with mismatching fuzzy name must NOT silently fall back to another card
  const dupMismatchName = parseDecklistText(
    '2x BS01-125 Tempest Flame',
    [flameVsDeadlyDupNumFlame, deadlyAtDupNum],
    'Eternal'
  );
  assert.equal(dupMismatchName.matchedLines.length, 0);
  assert.equal(dupMismatchName.unmatchedLines.length, 1);

  // 3) Merge mode resolves existing legacy alias first, caps across alias + canonical, preserves unresolved/ambiguous, and keeps distinct reprints separate
  const catalog = buildDeckResolutionCatalog({
    cardsById: {
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [f.deadlyBalanceDirectIdCanonical.id]: f.deadlyBalanceDirectIdCanonical,
      [reprintA.id]: reprintA,
      [reprintB.id]: reprintB,
    },
    allCards: [
      f.flameTempestCanonical,
      f.deadlyBalanceDirectIdCanonical,
      reprintA,
      reprintB,
    ],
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

  const existingEntries: DeckEntry[] = [
    { cardId: 'legacy-flame-tempest', quantity: 2 },
    { cardId: reprintA.id, quantity: 1 },
    { cardId: 'bs01-125', quantity: 2 },
    { cardId: 'future-unresolved-id', quantity: 1 },
  ];

  const merged = buildImportedDeckEntries(
    [
      { card: f.flameTempestCanonical, quantity: 2 }, // 2 existing alias + 2 incoming -> capped at 3 canonical
      { card: reprintB, quantity: 2 }, // Distinct reprint must remain separate from reprintA
      { card: f.deadlyBalanceDirectIdCanonical, quantity: 1 }, // Ambiguous colliding ID skipped cleanly
    ],
    existingEntries,
    'merge',
    catalog
  );

  assert.deepEqual(merged.cappedCards, ['Flame Tempest']);
  assert.deepEqual(merged.entries, [
    { cardId: f.flameTempestCanonical.id, quantity: 3 },
    { cardId: reprintA.id, quantity: 1 },
    { cardId: 'bs01-125', quantity: 2 },
    { cardId: 'future-unresolved-id', quantity: 1 },
    { cardId: reprintB.id, quantity: 2 },
  ]);
});

test('Gate 3 Stage 3: Wiki backup persistence resolves aliases while retaining unresolved and ambiguous backup entries', () => {
  const f = buildSyntheticFixtures();
  const wikiFlame = makeSyntheticCard({
    ...f.flameTempestCanonical,
    id: 'wiki-bs01-122-canon',
  });
  const wikiDeadly = makeSyntheticCard({
    ...f.deadlyBalanceDirectIdCanonical,
    id: 'wiki-bs01-125-canon',
  });
  const cachedUnresolvedCard = makeSyntheticCard({
    id: 'wiki-future-999',
    cardNumber: 'BS99-999',
    setCode: 'BS99',
    name: 'Future Wiki Card',
  });

  const catalog = buildDeckResolutionCatalog({
    cardsById: {
      [wikiFlame.id]: wikiFlame,
      [wikiDeadly.id]: wikiDeadly,
    },
    allCards: [wikiFlame, wikiDeadly],
    legacyIdAliases: {
      'legacy-wiki-flame': {
        legacyId: 'legacy-wiki-flame',
        canonicalCardId: wikiFlame.id,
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
        canonicalCardId: wikiDeadly.id,
        canonicalIdentity: {
          cardNumber: 'BS01-125',
          name: 'Deadly Balance',
          setCode: 'BS01',
          isRevival: false,
          isToken: false,
        },
        legacyTargetCardId: wikiFlame.id,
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

  const deck: Deck = {
    id: 'deck-backup-test',
    name: 'Backup Test',
    format: 'Eternal',
    archetype: 'Test',
    updatedAt: '2026-12-06',
    entries: [
      { cardId: 'legacy-wiki-flame', quantity: 2 },
      { cardId: 'bs01-125', quantity: 1 },
      { cardId: 'wiki-future-999', quantity: 2 },
    ],
  };

  const backupMap = buildDeckWikiBackupCardsMap({
    decks: [deck],
    catalog,
    bundledCardIds: new Set<string>(),
    existingBackup: {
      'wiki-future-999': cachedUnresolvedCard,
    },
  });

  // Resolves aliased non-bundled canonical card AND retains unresolved + ambiguous candidate records
  assert.equal(backupMap[wikiFlame.id]?.id, wikiFlame.id);
  assert.equal(backupMap['wiki-future-999']?.id, 'wiki-future-999');
  assert.equal(backupMap[wikiDeadly.id]?.id, wikiDeadly.id);
  // Original deck entries are never auto-migrated
  assert.deepEqual(deck.entries, [
    { cardId: 'legacy-wiki-flame', quantity: 2 },
    { cardId: 'bs01-125', quantity: 1 },
    { cardId: 'wiki-future-999', quantity: 2 },
  ]);
});

test('Gate 3 Stages 1–2 Runtime Assessment: loadOfflineSnapshot handles missing window/IndexedDB, open failure, and cached snapshot safely', async () => {
  const globalObj = globalThis as Record<string, unknown>;
  const hadWindow = Object.prototype.hasOwnProperty.call(globalObj, 'window');
  const hadIndexedDb = Object.prototype.hasOwnProperty.call(globalObj, 'indexedDB');
  const prevWindow = globalObj.window;
  const prevIndexedDb = globalObj.indexedDB;

  try {
    // 1) Missing window / IndexedDB -> resolves empty snapshot cleanly
    delete globalObj.window;
    delete globalObj.indexedDB;
    const noBrowserSnap = await loadOfflineSnapshot();
    assert.deepEqual(noBrowserSnap, { cards: [] });

    // 2) indexedDB.open triggers onerror -> resolves empty snapshot rather than throwing
    globalObj.window = {};
    globalObj.indexedDB = {
      open: () => {
        const req: Record<string, unknown> = {};
        queueMicrotask(() => {
          if (typeof req.onerror === 'function') (req.onerror as () => void)();
        });
        return req;
      },
    };
    const errorSnap = await loadOfflineSnapshot();
    assert.deepEqual(errorSnap, { cards: [] });

    // 3) Valid IndexedDB snapshot restores cards and metadata safely
    const cachedCard = makeSyntheticCard({
      id: 'offline-card-1',
      cardNumber: 'BS70-001',
      setCode: 'BS70',
      name: 'Offline Cached Spirit',
    });
    const cachedSet = makeSyntheticSet('BS70', '2024-10-26');
    globalObj.indexedDB = {
      open: () => {
        const req: Record<string, unknown> = {
          result: {
            close: () => {},
            transaction: (storeName: string) => ({
              objectStore: () => ({
                getAll: () => {
                  const getAllReq: Record<string, unknown> = {
                    result:
                      storeName === 'cards'
                        ? [cachedCard]
                        : [
                            { key: 'productSets', value: [cachedSet] },
                            { key: 'setSyncedAt', value: 1700000000000 },
                          ],
                  };
                  queueMicrotask(() => {
                    if (typeof getAllReq.onsuccess === 'function') {
                      (getAllReq.onsuccess as () => void)();
                    }
                  });
                  return getAllReq;
                },
              }),
            }),
          },
        };
        queueMicrotask(() => {
          if (typeof req.onsuccess === 'function') (req.onsuccess as () => void)();
        });
        return req;
      },
    };
    const loadedSnap = await loadOfflineSnapshot();
    assert.equal(loadedSnap.cards.length, 1);
    assert.equal(loadedSnap.cards[0].id, 'offline-card-1');
    assert.equal(loadedSnap.productSets?.length, 1);
    assert.equal(loadedSnap.setSyncedAt, 1700000000000);
  } finally {
    if (hadWindow) globalObj.window = prevWindow;
    else delete globalObj.window;
    if (hadIndexedDb) globalObj.indexedDB = prevIndexedDb;
    else delete globalObj.indexedDB;
  }
});

test('Gate 3 Stage 3 safety fix: missing, empty, or unverified formats are treated as unknown legality and preserved in Standard cleanup', () => {
  const stdCard = makeSyntheticCard({
    id: 'std-explicit-1',
    cardNumber: '26RBS01-001',
    setCode: '26RBS01',
    name: 'Explicit Standard Knight',
    formats: ['Standard', 'Eternal'],
  });
  const stdOnlyCard = makeSyntheticCard({
    id: 'std-only-1',
    cardNumber: '26RSD01-002',
    setCode: '26RSD01',
    name: 'Standard Only Squire',
    formats: ['Standard'],
  });
  const eternalOnlyCard = makeSyntheticCard({
    id: 'etn-explicit-1',
    cardNumber: 'BS01-122',
    setCode: 'BS01',
    name: 'Explicit Eternal Sorcery',
    formats: ['Eternal'],
  });
  const missingFormatsCard = {
    ...makeSyntheticCard({
      id: 'unknown-missing-formats',
      cardNumber: 'BS72-001',
      setCode: 'BS72',
      name: 'Missing Formats Wyvern',
    }),
    formats: undefined as unknown as BattleSpiritsCard['formats'],
  };
  const emptyFormatsCard = makeSyntheticCard({
    id: 'unknown-empty-formats',
    cardNumber: 'BS73-002',
    setCode: 'BS73',
    name: 'Empty Formats Golem',
    formats: [],
  });
  const unverifiedFormatsCard = makeSyntheticCard({
    id: 'unknown-garbage-formats',
    cardNumber: 'BS74-003',
    setCode: 'BS74',
    name: 'Unverified Formats Bird',
    formats: ['Beta' as unknown as 'Standard'],
  });
  const unknownFormatsBannedCard = {
    ...makeSyntheticCard({
      id: 'unknown-banned-1',
      cardNumber: 'BS10-099',
      setCode: 'BS10',
      name: 'Banned Missing Formats Dragon',
      restriction: 'Banned',
    }),
    formats: undefined as unknown as BattleSpiritsCard['formats'],
  };
  const unknownFormatsOverLimitCard = makeSyntheticCard({
    id: 'unknown-restricted-1',
    cardNumber: 'BS11-010',
    setCode: 'BS11',
    name: 'Restricted Empty Formats Knight',
    restriction: 'Restricted <1>',
    formats: [],
  });
  const confirmedBannedStd = makeSyntheticCard({
    id: 'std-banned-1',
    cardNumber: '26RBS01-099',
    setCode: '26RBS01',
    name: 'Confirmed Banned Standard',
    restriction: 'Banned',
    formats: ['Standard', 'Eternal'],
  });
  const tokenUnknownFormat = {
    ...makeSyntheticCard({
      id: 'token-unknown-fmt',
      cardNumber: 'TK99',
      setCode: 'TOKENS',
      name: 'Unknown Format Token',
      isToken: true,
    }),
    formats: undefined as unknown as BattleSpiritsCard['formats'],
  };

  assert.deepEqual(getVerifiedCardFormats(missingFormatsCard), []);
  assert.deepEqual(getVerifiedCardFormats(emptyFormatsCard), []);
  assert.deepEqual(getVerifiedCardFormats(unverifiedFormatsCard), []);
  assert.deepEqual(getVerifiedCardFormats(stdCard), ['Standard', 'Eternal']);

  assert.equal(getCardFormatLegality(missingFormatsCard, 'Standard'), 'unknown');
  assert.equal(getCardFormatLegality(missingFormatsCard, 'Eternal'), 'unknown');
  assert.equal(getCardFormatLegality(emptyFormatsCard, 'Standard'), 'unknown');
  assert.equal(getCardFormatLegality(unverifiedFormatsCard, 'Standard'), 'unknown');
  assert.equal(getCardFormatLegality(eternalOnlyCard, 'Standard'), 'illegal');
  assert.equal(getCardFormatLegality(eternalOnlyCard, 'Eternal'), 'legal');
  assert.equal(getCardFormatLegality(stdCard, 'Standard'), 'legal');
  assert.equal(getCardFormatLegality(stdOnlyCard, 'Standard'), 'legal');
  assert.equal(getCardFormatLegality(stdOnlyCard, 'Eternal'), 'legal');

  const catalog: DeckCardResolutionCatalog = {
    cardsById: {
      [stdCard.id]: stdCard,
      [stdOnlyCard.id]: stdOnlyCard,
      [eternalOnlyCard.id]: eternalOnlyCard,
      [missingFormatsCard.id]: missingFormatsCard,
      [emptyFormatsCard.id]: emptyFormatsCard,
      [unverifiedFormatsCard.id]: unverifiedFormatsCard,
      [unknownFormatsBannedCard.id]: unknownFormatsBannedCard,
      [unknownFormatsOverLimitCard.id]: unknownFormatsOverLimitCard,
      [confirmedBannedStd.id]: confirmedBannedStd,
      [tokenUnknownFormat.id]: tokenUnknownFormat,
    },
    legacyIdAliases: {
      'legacy-missing-fmt': {
        legacyId: 'legacy-missing-fmt',
        canonicalCardId: missingFormatsCard.id,
        expectedIdentity: {
          cardNumber: 'BS72-001',
          setCode: 'BS72',
          name: 'Missing Formats Wyvern',
        },
      },
    },
  };

  const initialEntries: DeckEntry[] = [
    { cardId: stdCard.id, quantity: 3 },
    { cardId: stdOnlyCard.id, quantity: 2 },
    { cardId: eternalOnlyCard.id, quantity: 2 }, // confirmed Eternal-only -> removed in Standard
    { cardId: 'legacy-missing-fmt', quantity: 2 }, // missing formats via legacy alias -> preserved with original ID & qty
    { cardId: emptyFormatsCard.id, quantity: 3 }, // empty formats -> preserved with original ID & qty
    { cardId: unverifiedFormatsCard.id, quantity: 1 }, // unverified formats -> preserved
    { cardId: unknownFormatsBannedCard.id, quantity: 1 }, // banned -> still removed
    { cardId: confirmedBannedStd.id, quantity: 1 }, // banned -> still removed
    { cardId: tokenUnknownFormat.id, quantity: 1 }, // token -> still removed
    { cardId: unknownFormatsOverLimitCard.id, quantity: 3 }, // Restricted <1> -> clamped to 1, preserved
  ];

  const cleaned = removeIllegalDeckCards(initialEntries, 'Standard', catalog);
  assert.equal(cleaned.removedCount, 4); // eternalOnly + 2 banned + 1 token
  assert.equal(cleaned.clampedCount, 1); // unknownFormatsOverLimitCard 3 -> 1
  assert.equal(cleaned.preservedUnknownFormatCount, 4);
  assert.deepEqual(cleaned.entries, [
    { cardId: stdCard.id, quantity: 3 },
    { cardId: stdOnlyCard.id, quantity: 2 },
    { cardId: 'legacy-missing-fmt', quantity: 2 },
    { cardId: emptyFormatsCard.id, quantity: 3 },
    { cardId: unverifiedFormatsCard.id, quantity: 1 },
    { cardId: unknownFormatsOverLimitCard.id, quantity: 1 },
  ]);

  // Purely unknown-format entries in a Standard deck produce zero removals/changes
  const unknownOnlyDeck: Deck = {
    id: 'deck-unknown-only',
    name: 'Unknown Formats Standard Deck',
    format: 'Standard',
    archetype: 'Test',
    updatedAt: '2026-12-06',
    entries: [
      { cardId: 'legacy-missing-fmt', quantity: 2 },
      { cardId: emptyFormatsCard.id, quantity: 3 },
    ],
  };
  const deckCleanup = applyRemoveIllegalCardsToDecks(
    [unknownOnlyDeck],
    'deck-unknown-only',
    catalog,
    '2026-12-06'
  );
  assert.equal(deckCleanup.changed, false);
  assert.equal(deckCleanup.removedCount, 0);
  assert.equal(deckCleanup.clampedCount, 0);
  assert.equal(deckCleanup.preservedUnknownFormatCount, 2);
  assert.deepEqual(deckCleanup.decks[0].entries, unknownOnlyDeck.entries);

  assert.equal(
    formatRemoveIllegalCardsToastMessage({
      removedCount: 0,
      clampedCount: 0,
      preservedUnresolvedCount: 0,
      preservedAmbiguousCount: 0,
      preservedUnknownFormatCount: 2,
    }),
    'Preserved entries with unverified legality (no confirmed illegal cards found)'
  );
  assert.equal(
    formatRemoveIllegalCardsToastMessage({
      removedCount: 1,
      clampedCount: 0,
      preservedUnresolvedCount: 0,
      preservedAmbiguousCount: 0,
      preservedUnknownFormatCount: 2,
    }),
    'Removed confirmed illegal cards; preserved entries with unverified legality'
  );
  assert.equal(
    formatDeckQtyAddToastMessage(missingFormatsCard, unknownOnlyDeck, 1, 3),
    'Added Missing Formats Wyvern (Legality unverified in Standard)'
  );
  assert.equal(
    formatDeckQtyAddToastMessage(eternalOnlyCard, unknownOnlyDeck, 1, 3),
    'Added Explicit Eternal Sorcery (Eternal Only — not legal in Standard)'
  );
});

test('Gate 3 Stage 3 safety fix: DeckBuilderView labels unknown formats as Legality unverified and does not prompt removal', () => {
  const stdCard = makeSyntheticCard({
    id: 'ui-std-card',
    cardNumber: '26RBS01-005',
    setCode: '26RBS01',
    name: 'Standard Verified Card',
    formats: ['Standard', 'Eternal'],
  });
  const missingFormatsCard = {
    ...makeSyntheticCard({
      id: 'ui-missing-fmt',
      cardNumber: 'BS75-001',
      setCode: 'BS75',
      name: 'Mystery Missing Format Spirit',
    }),
    formats: undefined as unknown as BattleSpiritsCard['formats'],
  };
  const emptyFormatsCard = makeSyntheticCard({
    id: 'ui-empty-fmt',
    cardNumber: 'BS76-002',
    setCode: 'BS76',
    name: 'Mystery Empty Format Nexus',
    formats: [],
  });
  const confirmedEternalCard = makeSyntheticCard({
    id: 'ui-etn-only',
    cardNumber: 'BS01-122',
    setCode: 'BS01',
    name: 'Confirmed Eternal Flame',
    formats: ['Eternal'],
  });

  const allCards = [stdCard, missingFormatsCard, emptyFormatsCard, confirmedEternalCard];
  const cardsById: Record<string, BattleSpiritsCard> = {
    [stdCard.id]: stdCard,
    [missingFormatsCard.id]: missingFormatsCard,
    [emptyFormatsCard.id]: emptyFormatsCard,
    [confirmedEternalCard.id]: confirmedEternalCard,
  };
  const resolutionCatalog: DeckCardResolutionCatalog = {
    cardsById,
    allCards,
  };

  const unknownOnlyStdDeck: Deck = {
    id: 'deck-ui-unknown',
    name: 'Standard Unverified Only',
    format: 'Standard',
    archetype: 'Red',
    updatedAt: '2026-12-06',
    entries: [
      { cardId: stdCard.id, quantity: 3 },
      { cardId: missingFormatsCard.id, quantity: 2 },
      { cardId: emptyFormatsCard.id, quantity: 3 },
    ],
  };

  const unknownOnlyHtml = renderToStaticMarkup(
    React.createElement(DeckBuilderView, {
      decks: [unknownOnlyStdDeck],
      activeDeckId: unknownOnlyStdDeck.id,
      cardsById,
      allCards,
      resolutionCatalog,
      isActive: true,
      onSelectDeck: () => {},
      onCreateDeck: () => {},
      onDeleteDeck: () => {},
      onUpdateCardQty: () => {},
      onChangeDeckFormat: () => {},
      onRemoveIllegalCards: () => {},
      onImportDeckEntries: () => {},
      onInspectCard: () => {},
      onBrowseCatalog: () => {},
    })
  );

  assert.equal(unknownOnlyHtml.includes('Mystery Missing Format Spirit'), true);
  assert.equal(unknownOnlyHtml.includes('Mystery Empty Format Nexus'), true);
  assert.equal(unknownOnlyHtml.includes('Legality unverified'), true);
  assert.equal(unknownOnlyHtml.includes('Illegal in STD'), false);
  assert.equal(unknownOnlyHtml.includes('Format / Copy Violation'), false);
  assert.equal(unknownOnlyHtml.includes('Fix / Remove Illegal'), false);
  assert.equal(unknownOnlyHtml.includes('Switch to Eternal'), false);
  assert.equal(unknownOnlyHtml.includes('not legal in Standard:'), false);

  const mixedConfirmedIllegalDeck: Deck = {
    ...unknownOnlyStdDeck,
    id: 'deck-ui-mixed-illegal',
    entries: [
      ...unknownOnlyStdDeck.entries,
      { cardId: confirmedEternalCard.id, quantity: 1 },
    ],
  };

  const mixedHtml = renderToStaticMarkup(
    React.createElement(DeckBuilderView, {
      decks: [mixedConfirmedIllegalDeck],
      activeDeckId: mixedConfirmedIllegalDeck.id,
      cardsById,
      allCards,
      resolutionCatalog,
      isActive: true,
      onSelectDeck: () => {},
      onCreateDeck: () => {},
      onDeleteDeck: () => {},
      onUpdateCardQty: () => {},
      onChangeDeckFormat: () => {},
      onRemoveIllegalCards: () => {},
      onImportDeckEntries: () => {},
      onInspectCard: () => {},
      onBrowseCatalog: () => {},
    })
  );

  assert.equal(mixedHtml.includes('ETN Only (Illegal in STD)'), true);
  assert.equal(mixedHtml.includes('1 card not legal in Standard:'), true);
  assert.equal(mixedHtml.includes('Fix / Remove Illegal'), true);
  assert.equal(mixedHtml.includes('Legality unverified for 2 cards:'), true);
});

test('Gate 3 Stage 4: Shared-deck resolution and import verify aliases, Case A/B/C collisions, reprints, mismatches, and preserve unresolved/ambiguous entries', () => {
  const f = buildSyntheticFixtures();

  // Case C catalog (true canonical bs01-125 + legacy alias + reprints + Tensei + Revival)
  const caseCCatalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.deadlyBalanceDirectIdCanonical.id]: f.deadlyBalanceDirectIdCanonical,
      [f.deadlyBalanceCanonical.id]: f.deadlyBalanceCanonical,
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [f.meteowurmCanonical.id]: f.meteowurmCanonical,
      [f.revivalDragon.id]: f.revivalDragon,
      [f.leoBs62.id]: f.leoBs62,
      [f.leoBs70.id]: f.leoBs70,
      [f.tenseiA.id]: f.tenseiA,
      [f.restrictedDragon.id]: f.restrictedDragon,
      [f.bannedSorcery.id]: f.bannedSorcery,
      [f.tokenSpirit.id]: f.tokenSpirit,
    },
    allCards: [
      f.deadlyBalanceDirectIdCanonical,
      f.deadlyBalanceCanonical,
      f.flameTempestCanonical,
      f.meteowurmCanonical,
      f.revivalDragon,
      f.leoBs62,
      f.leoBs70,
      f.tenseiA,
      f.restrictedDragon,
      f.bannedSorcery,
      f.tokenSpirit,
    ],
    legacyIdAliases: {
      'legacy-meteor': {
        legacyId: 'legacy-meteor',
        canonicalCardId: f.meteowurmCanonical.id,
        expectedIdentity: {
          cardNumber: 'BS01-016',
          setCode: 'BS01',
          name: f.meteowurmCanonical.name,
        },
      },
      'dangling-alias-1': {
        legacyId: 'dangling-alias-1',
        canonicalCardId: 'nonexistent-canonical-id',
        expectedIdentity: {
          cardNumber: 'BS99-001',
          setCode: 'BS99',
          name: 'Ghost Dragon',
        },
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

  // Case B catalog (stale local direct doc bs01-125 actually holding Flame Tempest)
  const staleCollisionDoc: BattleSpiritsCard = {
    ...f.flameTempestCanonical,
    id: 'bs01-125',
  };
  const staleCatalog: DeckCardResolutionCatalog = {
    cardsById: {
      'bs01-125': staleCollisionDoc,
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [f.meteowurmCanonical.id]: f.meteowurmCanonical,
    },
    allCards: [staleCollisionDoc, f.flameTempestCanonical, f.meteowurmCanonical],
    collidingDirectIds: caseCCatalog.collidingDirectIds,
    legacyIdAliases: caseCCatalog.legacyIdAliases,
  };

  // 1) Stale direct-ID collision resolves to canonical Flame Tempest, and refuses wrong Deadly Balance hint
  const staleShared: SharedDeckPayload = {
    v: 1,
    name: 'Stale Collision Share',
    format: 'Eternal',
    archetype: 'Red',
    entries: [
      { cardId: 'bs01-125', cardNumber: '', name: 'Unknown Card', quantity: 2 },
      { cardId: 'bs01-125', cardNumber: 'BS01-125', name: 'Deadly Balance', quantity: 1 },
    ],
  };
  const staleImport = applySharedDeckImportToDecks({
    decks: [],
    activeDeckId: '',
    sharedDeck: staleShared,
    mode: 'new',
    catalog: staleCatalog,
    updatedAt: '2026-12-06',
    newDeckId: 'deck-stale-import',
  });
  assert.equal(staleImport.changed, true);
  assert.equal(staleImport.plan.importedResolvedTotalCards, 2);
  assert.equal(staleImport.plan.preservedUnresolvedTotalCards, 1);
  assert.deepEqual(staleImport.decks[0].entries, [
    { cardId: f.flameTempestCanonical.id, quantity: 2 },
    { cardId: 'bs01-125', quantity: 1 },
  ]);

  // 2) Full Case C mixed shared deck:
  // - verified legacy alias + direct canonical duplicate -> summed & clamped to 3
  // - verified Case C bs01-125 with Deadly Balance hints -> resolved to bs01-125
  // - unhinted Case C bs01-125 -> stays ambiguous & preserved with original id/qty
  // - distinct reprints (bs62-bs62-069 & bs70-bs62-069) -> kept separate
  // - missing id, dangling alias, mismatched name, Revival mismatch, Tensei side mismatch, fuzzy partial name -> preserved as unresolved (never substituted)
  // - token & banned -> skipped and reported in cappedCards
  const mixedShared: SharedDeckPayload = {
    v: 1,
    name: 'Mixed Shared Deck',
    format: 'Eternal',
    archetype: 'Mixed',
    entries: [
      {
        cardId: 'legacy-meteor',
        cardNumber: 'BS01-016',
        name: f.meteowurmCanonical.name,
        quantity: 2,
      },
      {
        cardId: f.meteowurmCanonical.id,
        cardNumber: 'BS01-016',
        name: f.meteowurmCanonical.name,
        quantity: 2,
      },
      {
        cardId: 'bs01-125',
        cardNumber: 'BS01-125',
        name: 'Deadly Balance',
        quantity: 2,
      },
      {
        cardId: 'bs01-125',
        cardNumber: '',
        name: 'Unknown Card',
        quantity: 1,
      },
      {
        cardId: f.leoBs62.id,
        cardNumber: f.leoBs62.cardNumber,
        name: f.leoBs62.name,
        quantity: 2,
      },
      {
        cardId: f.leoBs70.id,
        cardNumber: f.leoBs70.cardNumber,
        name: f.leoBs70.name,
        quantity: 2,
      },
      {
        cardId: 'missing-card-xyz',
        cardNumber: 'BS88-001',
        name: 'Missing Phoenix',
        quantity: 2,
      },
      {
        cardId: 'dangling-alias-1',
        cardNumber: '',
        name: 'Unknown Card',
        quantity: 1,
      },
      {
        cardId: f.meteowurmCanonical.id,
        cardNumber: '',
        name: 'Meteo', // fuzzy partial name must NEVER match Meteowurm
        quantity: 1,
      },
      {
        cardId: f.flameTempestCanonical.id,
        cardNumber: f.flameTempestCanonical.cardNumber,
        name: f.flameTempestCanonical.name,
        isRevival: true, // Revival flag mismatches Original Flame Tempest (no Revival in catalog)
        quantity: 1,
      },
      {
        cardId: f.tenseiA.id,
        cardNumber: 'BS52-007(B)', // Side B mismatches Side A card (no Side B in catalog)
        name: f.tenseiA.name,
        quantity: 1,
      },
      {
        cardId: f.tokenSpirit.id,
        cardNumber: f.tokenSpirit.cardNumber,
        name: f.tokenSpirit.name,
        quantity: 1,
      },
      {
        cardId: f.bannedSorcery.id,
        cardNumber: f.bannedSorcery.cardNumber,
        name: f.bannedSorcery.name,
        quantity: 1,
      },
    ],
  };

  const mixedNewResult = applySharedDeckImportToDecks({
    decks: [],
    activeDeckId: '',
    sharedDeck: mixedShared,
    mode: 'new',
    catalog: caseCCatalog,
    updatedAt: '2026-12-06',
    newDeckId: 'deck-mixed-new',
  });
  assert.equal(mixedNewResult.changed, true);
  assert.equal(mixedNewResult.plan.importedResolvedTotalCards, 9); // 3 Meteor + 2 Deadly Balance + 2 LeoBS62 + 2 LeoBS70
  assert.equal(mixedNewResult.plan.preservedAmbiguousTotalCards, 1);
  assert.equal(mixedNewResult.plan.preservedUnresolvedTotalCards, 6); // 2 + 1 + 1 + 1 + 1
  assert.equal(mixedNewResult.plan.totalResultCards, 16);
  assert.deepEqual(mixedNewResult.plan.cappedCards, [
    f.meteowurmCanonical.name,
    'Flame Token (Token — outside deck)',
    'Forbidden Rite (Banned)',
  ]);
  assert.deepEqual(mixedNewResult.decks[0].entries, [
    { cardId: f.meteowurmCanonical.id, quantity: 3 },
    { cardId: f.deadlyBalanceCanonical.id, quantity: 2 },
    { cardId: f.leoBs62.id, quantity: 2 },
    { cardId: f.leoBs70.id, quantity: 2 },
    { cardId: 'bs01-125', quantity: 1 },
    { cardId: 'missing-card-xyz', quantity: 2 },
    { cardId: 'dangling-alias-1', quantity: 1 },
    { cardId: f.meteowurmCanonical.id, quantity: 1 },
    { cardId: f.flameTempestCanonical.id, quantity: 1 },
    { cardId: f.tenseiA.id, quantity: 1 },
  ]);

  // Verify post-save hintless readback resolves the 9 imported cards (including Case C -> bs01-bs01-125)
  // plus the 3 preserved entries whose raw canonical IDs have no persisted hints (9 + 3 = 12),
  // keeps unhinted colliding bs01-125 ambiguous (1), and keeps missing/dangling IDs unresolved (3).
  const mixedReadback = aggregateDeckEntries(mixedNewResult.decks[0].entries, caseCCatalog);
  assert.equal(mixedReadback.resolvedTotalCards, 12);
  assert.equal(mixedReadback.ambiguousTotalCards, 1);
  assert.equal(mixedReadback.unresolvedTotalCards, 3);
  assert.equal(
    mixedReadback.rows.some(
      (row) => row.canonicalCardId === f.deadlyBalanceCanonical.id && row.quantity === 2
    ),
    true
  );

  const toastMsg = formatSharedDeckImportToastMessage({
    mode: 'new',
    targetDeckName: mixedNewResult.targetDeckName,
    plan: mixedNewResult.plan,
  });
  assert.equal(toastMsg.includes('9 imported'), true);
  assert.equal(toastMsg.includes('1 ambiguous preserved'), true);
  assert.equal(toastMsg.includes('6 unresolved preserved'), true);
  assert.equal(toastMsg.includes('capped/skipped:'), true);
});

test('Gate 3 Stage 4: Merge copy limits, empty/partial decks, replacement safety, and App.tsx Stage 4 wiring', () => {
  const f = buildSyntheticFixtures();
  const catalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.meteowurmCanonical.id]: f.meteowurmCanonical,
      [f.restrictedDragon.id]: f.restrictedDragon,
      [f.leoBs62.id]: f.leoBs62,
      [f.leoBs70.id]: f.leoBs70,
      [f.tokenSpirit.id]: f.tokenSpirit,
      [f.bannedSorcery.id]: f.bannedSorcery,
      [f.deadlyBalanceDirectIdCanonical.id]: f.deadlyBalanceDirectIdCanonical,
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
    },
    allCards: [
      f.meteowurmCanonical,
      f.restrictedDragon,
      f.leoBs62,
      f.leoBs70,
      f.tokenSpirit,
      f.bannedSorcery,
      f.deadlyBalanceDirectIdCanonical,
      f.flameTempestCanonical,
    ],
    legacyIdAliases: {
      'legacy-meteor': {
        legacyId: 'legacy-meteor',
        canonicalCardId: f.meteowurmCanonical.id,
        expectedIdentity: {
          cardNumber: 'BS01-016',
          setCode: 'BS01',
          name: f.meteowurmCanonical.name,
        },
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

  const existingActiveDeck: Deck = {
    id: 'active-deck-1',
    name: 'Active Red',
    format: 'Eternal',
    archetype: 'Red',
    updatedAt: '2026-12-05',
    entries: [
      { cardId: 'legacy-meteor', quantity: 2 },
      { cardId: 'existing-unresolved', quantity: 2 },
      { cardId: 'bs01-125', quantity: 1 }, // ambiguous preserved
    ],
  };

  // 1) Merge enforces combined copy limits across aliases and keeps existing + incoming preserved entries
  //    Also verifies hinted Case C Deadly Balance (bs01-125) merges safely alongside unhinted ambiguous bs01-125
  const mergePayload: SharedDeckPayload = {
    v: 1,
    name: 'Shared Merge',
    format: 'Eternal',
    archetype: 'Red',
    entries: [
      {
        cardId: f.meteowurmCanonical.id,
        cardNumber: 'BS01-016',
        name: f.meteowurmCanonical.name,
        quantity: 3, // combined 2 + 3 -> clamped to 3 (+1 net)
      },
      {
        cardId: f.restrictedDragon.id,
        cardNumber: f.restrictedDragon.cardNumber,
        name: f.restrictedDragon.name,
        quantity: 2, // Restricted <1> -> clamped to 1
      },
      {
        cardId: 'bs01-125',
        cardNumber: 'BS01-125',
        name: 'Deadly Balance',
        quantity: 2, // verified Case C collision via hints -> added (+2)
      },
      {
        cardId: 'incoming-unresolved-99',
        cardNumber: 'BS99-099',
        name: 'Unresolved Incoming',
        quantity: 2,
      },
      {
        cardId: 'bs01-125',
        cardNumber: '',
        name: 'Unknown Card',
        quantity: 1,
      },
    ],
  };

  const merged = applySharedDeckImportToDecks({
    decks: [existingActiveDeck],
    activeDeckId: existingActiveDeck.id,
    sharedDeck: mergePayload,
    mode: 'merge',
    catalog,
    updatedAt: '2026-12-06',
  });
  assert.equal(merged.changed, true);
  // Catalog above has ONLY colliding bs01-125 (no non-colliding canonical ID for Deadly Balance),
  // so post-save readback fails closed and preserves hinted bs01-125 as ambiguous rather than falsely counting it as imported.
  assert.equal(merged.plan.importedResolvedTotalCards, 2); // +1 Meteowurm, +1 Restricted Wyvern
  assert.equal(merged.plan.preservedUnresolvedTotalCards, 2);
  assert.equal(merged.plan.preservedAmbiguousTotalCards, 3); // 2 failed-readback Deadly Balance + 1 unknown bs01-125
  assert.deepEqual(merged.plan.cappedCards, [
    f.meteowurmCanonical.name,
    'Restricted Wyvern',
  ]);
  assert.deepEqual(merged.decks[0].entries, [
    { cardId: f.meteowurmCanonical.id, quantity: 3 },
    { cardId: 'existing-unresolved', quantity: 2 },
    { cardId: 'bs01-125', quantity: 1 },
    { cardId: f.restrictedDragon.id, quantity: 1 },
    { cardId: 'bs01-125', quantity: 2 },
    { cardId: 'incoming-unresolved-99', quantity: 2 },
    { cardId: 'bs01-125', quantity: 1 },
  ]);

  // 2) Partially resolvable / unresolved-only shared deck imports cleanly without discarding entries
  const unresolvedOnlyPayload: SharedDeckPayload = {
    v: 1,
    name: 'All Unresolved Share',
    format: 'Standard',
    archetype: 'Mystery',
    entries: [
      { cardId: 'unknown-a', cardNumber: 'BS90-001', name: 'Unknown A', quantity: 3 },
      { cardId: 'bs01-125', cardNumber: '', name: 'Unknown Card', quantity: 2 },
    ],
  };
  const unresolvedImport = applySharedDeckImportToDecks({
    decks: [existingActiveDeck],
    activeDeckId: existingActiveDeck.id,
    sharedDeck: unresolvedOnlyPayload,
    mode: 'new',
    catalog,
    updatedAt: '2026-12-06',
    newDeckId: 'deck-unresolved-new',
  });
  assert.equal(unresolvedImport.changed, true);
  assert.equal(unresolvedImport.plan.importedResolvedTotalCards, 0);
  assert.equal(unresolvedImport.plan.preservedUnresolvedTotalCards, 3);
  assert.equal(unresolvedImport.plan.preservedAmbiguousTotalCards, 2);
  assert.deepEqual(unresolvedImport.decks[0].entries, [
    { cardId: 'unknown-a', quantity: 3 },
    { cardId: 'bs01-125', quantity: 2 },
  ]);

  // 3) Empty shared deck, token/banned-only shared deck, and missing target deck never overwrite existing decks
  const emptyPayload: SharedDeckPayload = {
    v: 1,
    name: 'Empty',
    format: 'Standard',
    archetype: 'None',
    entries: [],
  };
  const emptyReplace = applySharedDeckImportToDecks({
    decks: [existingActiveDeck],
    activeDeckId: existingActiveDeck.id,
    sharedDeck: emptyPayload,
    mode: 'replace',
    catalog,
  });
  assert.equal(emptyReplace.changed, false);
  assert.equal(emptyReplace.plan.valid, false);
  assert.equal(emptyReplace.plan.reason, 'empty_shared_deck');
  assert.deepEqual(emptyReplace.decks, [existingActiveDeck]);

  const tokenOnlyPayload: SharedDeckPayload = {
    v: 1,
    name: 'Tokens Only',
    format: 'Eternal',
    archetype: 'Token',
    entries: [
      { cardId: f.tokenSpirit.id, cardNumber: f.tokenSpirit.cardNumber, name: f.tokenSpirit.name, quantity: 2 },
      { cardId: f.bannedSorcery.id, cardNumber: f.bannedSorcery.cardNumber, name: f.bannedSorcery.name, quantity: 1 },
    ],
  };
  const tokenReplace = applySharedDeckImportToDecks({
    decks: [existingActiveDeck],
    activeDeckId: existingActiveDeck.id,
    sharedDeck: tokenOnlyPayload,
    mode: 'replace',
    catalog,
  });
  assert.equal(tokenReplace.changed, false);
  assert.equal(tokenReplace.plan.valid, false);
  assert.equal(tokenReplace.plan.reason, 'no_importable_cards');
  assert.deepEqual(tokenReplace.decks, [existingActiveDeck]);

  const missingTargetReplace = applySharedDeckImportToDecks({
    decks: [existingActiveDeck],
    activeDeckId: 'non-existent-deck-id',
    sharedDeck: mergePayload,
    mode: 'replace',
    catalog,
  });
  assert.equal(missingTargetReplace.changed, false);
  assert.equal(missingTargetReplace.plan.valid, false);
  assert.equal(missingTargetReplace.plan.reason, 'missing_target_deck');
  assert.deepEqual(missingTargetReplace.decks, [existingActiveDeck]);

  assert.equal(
    formatSharedDeckImportToastMessage({
      mode: 'replace',
      targetDeckName: existingActiveDeck.name,
      plan: tokenReplace.plan,
    }).includes('existing decks unchanged'),
    true
  );

  // 4) Contract check: App.tsx wires sharedDeckResolution -> resolveSharedDeckPayload and handleConfirmSharedImport -> Stage 4 helpers
  const appSource = fs.readFileSync(path.join(process.cwd(), 'src', 'App.tsx'), 'utf8');
  assert.equal(
    appSource.includes('resolveSharedDeckPayload(pendingSharedDeck.entries, resolutionCatalog)'),
    true
  );
  assert.equal(appSource.includes('applySharedDeckImportToDecks({'), true);
  assert.equal(appSource.includes('formatSharedDeckImportToastMessage({'), true);
  assert.equal(appSource.includes('disabled={!sharedDeckImportPreview.valid}'), true);
  assert.equal(
    buildSharedDeckImportPlan({
      sharedDeck: null,
      sharedResolution: null,
      existingEntries: existingActiveDeck.entries,
      mode: 'replace',
      catalog,
    }).valid,
    false
  );
});

test('Gate 3 Stage 4 correction: Case C hinted imports persist via non-colliding canonical ID and survive save/reload, edits, merge limits, exports, and sharing', () => {
  const f = buildSyntheticFixtures();
  const reprintDifferentSetDeadlyBalance = makeSyntheticCard({
    id: 'bsc44-bs01-125',
    cardNumber: 'BS01-125',
    setCode: 'BSC44',
    name: 'Deadly Balance',
    type: 'Magic',
    color: 'Purple',
    cost: 3,
    formats: ['Eternal'],
  });
  const deadlyBalanceRevival = makeSyntheticCard({
    id: 'bs01-bs01-125-rv',
    cardNumber: 'BS01-125',
    setCode: 'BS01',
    name: 'Deadly Balance (Revival)',
    type: 'Magic',
    color: 'Purple',
    cost: 3,
    isRevival: true,
    formats: ['Eternal'],
  });

  // Catalog WITH exact non-colliding canonical bs01-bs01-125 (plus different-set reprint BSC44 & Revival that MUST NOT be substituted)
  const recoverableCaseCCatalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.deadlyBalanceDirectIdCanonical.id]: f.deadlyBalanceDirectIdCanonical,
      [f.deadlyBalanceCanonical.id]: f.deadlyBalanceCanonical,
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [reprintDifferentSetDeadlyBalance.id]: reprintDifferentSetDeadlyBalance,
      [deadlyBalanceRevival.id]: deadlyBalanceRevival,
    },
    allCards: [
      f.deadlyBalanceDirectIdCanonical,
      f.deadlyBalanceCanonical,
      f.flameTempestCanonical,
      reprintDifferentSetDeadlyBalance,
      deadlyBalanceRevival,
    ],
    collidingDirectIds: {
      'bs01-125': {
        collidingId: 'bs01-125',
        canonicalCardId: 'bs01-125',
        canonicalIdentity: { cardNumber: 'BS01-125', setCode: 'BS01', name: 'Deadly Balance' },
        legacyTargetCardId: f.flameTempestCanonical.id,
        legacyIdentity: { cardNumber: 'BS01-122', setCode: 'BS01', name: 'Flame Tempest' },
      },
    },
  };

  const hintedShared: SharedDeckPayload = {
    v: 1,
    name: 'Case C Roundtrip',
    format: 'Eternal',
    archetype: 'Purple',
    entries: [
      { cardId: 'bs01-125', cardNumber: 'BS01-125', name: 'Deadly Balance', quantity: 2 },
    ],
  };

  // 1) New & Replace modes resolve to exact non-colliding canonical ID bs01-bs01-125 (never BSC44 or Revival)
  for (const mode of ['new', 'replace'] as const) {
    const baseDeck: Deck = {
      id: 'target-1',
      name: 'Old Deck',
      format: 'Eternal',
      archetype: 'Red',
      updatedAt: '2026-12-05',
      entries: [{ cardId: f.flameTempestCanonical.id, quantity: 3 }],
    };
    const res = applySharedDeckImportToDecks({
      decks: mode === 'new' ? [] : [baseDeck],
      activeDeckId: mode === 'new' ? '' : baseDeck.id,
      sharedDeck: hintedShared,
      mode,
      catalog: recoverableCaseCCatalog,
      updatedAt: '2026-12-06',
      newDeckId: 'deck-c-new',
    });
    assert.equal(res.changed, true);
    assert.equal(res.plan.importedResolvedTotalCards, 2);
    assert.equal(res.plan.preservedAmbiguousTotalCards, 0);
    assert.deepEqual(res.decks[0].entries, [{ cardId: f.deadlyBalanceCanonical.id, quantity: 2 }]);

    // Simulate save -> reload via localStorage hydration without hints
    const reloaded = hydrateSavedDecksFromStorage(JSON.stringify(res.decks));
    const readbackSummary = aggregateDeckEntries(reloaded[0].entries, recoverableCaseCCatalog);
    assert.equal(readbackSummary.resolvedTotalCards, 2);
    assert.equal(readbackSummary.ambiguousTotalCards, 0);
    assert.equal(readbackSummary.rows[0].canonicalCardId, f.deadlyBalanceCanonical.id);
    assert.equal(readbackSummary.rows[0].card.name, 'Deadly Balance');
    assert.equal(readbackSummary.rows[0].card.setCode, 'BS01');

    // Quantity updates (+1 / -1) work after reload
    const inc = applyDeckQtyUpdate(reloaded[0].entries, f.deadlyBalanceCanonical.id, 1, recoverableCaseCCatalog);
    assert.equal(inc.changed, true);
    assert.equal(inc.nextQty, 3);
    const dec = applyDeckQtyUpdate(inc.entries, f.deadlyBalanceCanonical.id, -2, recoverableCaseCCatalog);
    assert.equal(dec.changed, true);
    assert.equal(dec.nextQty, 1);

    // Export (JSON/CSV) & future share link serialization keep the imported card
    const exportRows = readbackSummary.rows.map((r) => ({ card: r.card, quantity: r.quantity }));
    const jsonOut = buildDeckJsonString(reloaded[0], exportRows);
    const csvOut = buildDeckCsvString(reloaded[0], exportRows);
    assert.equal(jsonOut.includes(f.deadlyBalanceCanonical.id), true);
    assert.equal(csvOut.includes('Deadly Balance'), true);

    const encoded = encodeSharedDeck(reloaded[0], exportRows);
    const decoded = decodeSharedDeck(encoded);
    assert.ok(decoded);
    assert.equal(decoded!.v, 1);
    assert.equal(decoded!.entries[0].cardId, f.deadlyBalanceCanonical.id);
    assert.equal(decoded!.entries[0].quantity, 2);
  }

  // 2) Repeat Merge mode combines quantities and enforces max 3 copies without duplicate entries
  const firstImport = applySharedDeckImportToDecks({
    decks: [],
    activeDeckId: '',
    sharedDeck: hintedShared,
    mode: 'new',
    catalog: recoverableCaseCCatalog,
    updatedAt: '2026-12-06',
    newDeckId: 'deck-c-merge-base',
  });
  const secondMerge = applySharedDeckImportToDecks({
    decks: firstImport.decks,
    activeDeckId: firstImport.activeDeckId,
    sharedDeck: hintedShared, // +2 more Deadly Balance (2 + 2 -> clamped to 3)
    mode: 'merge',
    catalog: recoverableCaseCCatalog,
    updatedAt: '2026-12-06',
  });
  assert.equal(secondMerge.changed, true);
  assert.equal(secondMerge.plan.importedResolvedTotalCards, 1);
  assert.deepEqual(secondMerge.plan.cappedCards, ['Deadly Balance']);
  assert.deepEqual(secondMerge.decks[0].entries, [
    { cardId: f.deadlyBalanceCanonical.id, quantity: 3 },
  ]);
  const mergeReadback = aggregateDeckEntries(secondMerge.decks[0].entries, recoverableCaseCCatalog);
  assert.equal(mergeReadback.resolvedTotalCards, 3);
  assert.equal(mergeReadback.rows.length, 1);
});

test('Gate 3 Stage 4 correction: Unrecoverable Case C fails closed to ambiguous, unverified inputs cannot bypass verification, and preserved IDs clamp safely', () => {
  const f = buildSyntheticFixtures();

  // Catalog with ONLY colliding bs01-125 (and a BSC44 reprint that must NOT substitute for BS01)
  const bsc44Deadly = makeSyntheticCard({
    id: 'bsc44-bs01-125',
    cardNumber: 'BS01-125',
    setCode: 'BSC44',
    name: 'Deadly Balance',
    type: 'Magic',
    color: 'Purple',
    formats: ['Eternal'],
  });
  const unrecoverableCatalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.deadlyBalanceDirectIdCanonical.id]: f.deadlyBalanceDirectIdCanonical,
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [bsc44Deadly.id]: bsc44Deadly,
    },
    allCards: [f.deadlyBalanceDirectIdCanonical, f.flameTempestCanonical, bsc44Deadly],
    collidingDirectIds: {
      'bs01-125': {
        collidingId: 'bs01-125',
        canonicalCardId: 'bs01-125',
        canonicalIdentity: { cardNumber: 'BS01-125', setCode: 'BS01', name: 'Deadly Balance' },
        legacyTargetCardId: f.flameTempestCanonical.id,
        legacyIdentity: { cardNumber: 'BS01-122', setCode: 'BS01', name: 'Flame Tempest' },
      },
    },
  };

  const hintedShared: SharedDeckPayload = {
    v: 1,
    name: 'Unrecoverable Case C',
    format: 'Eternal',
    archetype: 'Purple',
    entries: [
      { cardId: 'bs01-125', cardNumber: 'BS01-125', name: 'Deadly Balance', quantity: 2 },
    ],
  };

  // Preview + verifyPersistableSharedDeckResolution downgrade unrecoverable Case C to ambiguous
  const rawSharedRes = resolveSharedDeckPayload(hintedShared.entries, unrecoverableCatalog);
  const persistableRes = verifyPersistableSharedDeckResolution(rawSharedRes, unrecoverableCatalog);
  assert.equal(persistableRes.summary.resolvedTotalCards, 0);
  assert.equal(persistableRes.summary.ambiguousTotalCards, 2);

  for (const mode of ['new', 'replace', 'merge'] as const) {
    const existing: Deck = {
      id: 'existing-1',
      name: 'Existing',
      format: 'Eternal',
      archetype: 'Red',
      updatedAt: '2026-12-05',
      entries: [{ cardId: f.flameTempestCanonical.id, quantity: 1 }],
    };
    const res = applySharedDeckImportToDecks({
      decks: mode === 'new' ? [] : [existing],
      activeDeckId: mode === 'new' ? '' : existing.id,
      sharedDeck: hintedShared,
      mode,
      catalog: unrecoverableCatalog,
      updatedAt: '2026-12-06',
      newDeckId: 'new-ambig',
    });
    assert.equal(res.changed, true);
    assert.equal(res.plan.importedResolvedTotalCards, 0);
    assert.equal(res.plan.preservedAmbiguousTotalCards, 2);
    const toast = formatSharedDeckImportToastMessage({
      mode,
      targetDeckName: res.targetDeckName,
      plan: res.plan,
    });
    assert.equal(toast.includes('0 imported'), true);
    assert.equal(toast.includes('2 ambiguous preserved'), true);
  }

  // Duplicate ambiguous non-colliding canonical IDs also fail closed instead of guessing
  const duplicateCanonicalA = makeSyntheticCard({
    id: 'bs01-bs01-125-dup-a',
    cardNumber: 'BS01-125',
    setCode: 'BS01',
    name: 'Deadly Balance',
    type: 'Magic',
    color: 'Purple',
  });
  const duplicateCanonicalB = makeSyntheticCard({
    id: 'bs01-bs01-125-dup-b',
    cardNumber: 'BS01-125',
    setCode: 'BS01',
    name: 'Deadly Balance',
    type: 'Magic',
    color: 'Purple',
  });
  const dupCatalog: DeckCardResolutionCatalog = {
    cardsById: {
      ...unrecoverableCatalog.cardsById,
      [duplicateCanonicalA.id]: duplicateCanonicalA,
      [duplicateCanonicalB.id]: duplicateCanonicalB,
    },
    allCards: [...(unrecoverableCatalog.allCards || []), duplicateCanonicalA, duplicateCanonicalB],
    collidingDirectIds: unrecoverableCatalog.collidingDirectIds,
  };
  const dupVerified = verifyPersistableSharedDeckResolution(
    resolveSharedDeckPayload(hintedShared.entries, dupCatalog),
    dupCatalog
  );
  assert.equal(dupVerified.summary.resolvedTotalCards, 0);
  assert.equal(dupVerified.summary.ambiguousTotalCards, 2);

  // Defense in depth: forged unverified object cannot bypass resolveDeckEntryCard in buildPersistableSharedDeckEntries,
  // and buildImportedDeckEntries always verifies colliding IDs
  const unverifiedAttempt = buildPersistableSharedDeckEntries(
    rawSharedRes as unknown as PersistableSharedDeckResult,
    [],
    'new',
    unrecoverableCatalog
  );
  assert.deepEqual(unverifiedAttempt.entries, []);

  const normalImportBlocked = buildImportedDeckEntries(
    [{ card: f.deadlyBalanceDirectIdCanonical, quantity: 2 }],
    [],
    'new',
    unrecoverableCatalog
  );
  assert.deepEqual(normalImportBlocked.entries, []);

  // Preserved cardId > 128 chars is clamped cleanly without changing valid shorter IDs
  const longUnknownId = `unknown-${'x'.repeat(160)}`;
  const longShared: SharedDeckPayload = {
    v: 1,
    name: 'Long Unknown ID',
    format: 'Eternal',
    archetype: 'Mixed',
    entries: [
      { cardId: longUnknownId, cardNumber: '', name: 'Long Unknown', quantity: 1 },
      { cardId: 'short-unknown-id', cardNumber: '', name: 'Short Unknown', quantity: 1 },
    ],
  };
  const longImport = applySharedDeckImportToDecks({
    decks: [],
    activeDeckId: '',
    sharedDeck: longShared,
    mode: 'new',
    catalog: unrecoverableCatalog,
    newDeckId: 'deck-long-id',
  });
  assert.equal(longImport.decks[0].entries[0].cardId.length, 128);
  assert.equal(longImport.decks[0].entries[1].cardId, 'short-unknown-id');
});

test('Gate 3 Stage 4 hardening (Findings 1 & 3): deterministic overlong ID shortening, trim-before-clamp, and collision fail-closed behavior', () => {
  const f = buildSyntheticFixtures();
  const baseCatalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.meteowurmCanonical.id]: f.meteowurmCanonical,
    },
    allCards: [f.meteowurmCanonical],
  };

  // Finding 3: Leading/trailing whitespace must NOT consume the 128-character budget
  const exact128Id = `exact128-${'a'.repeat(MAX_PRESERVED_CARD_ID_LENGTH - 'exact128-'.length)}`;
  assert.equal(exact128Id.length, MAX_PRESERVED_CARD_ID_LENGTH);
  const paddedExact128Import = applySharedDeckImportToDecks({
    decks: [],
    activeDeckId: '',
    sharedDeck: {
      v: 1,
      name: 'Whitespace 128 Test',
      format: 'Eternal',
      archetype: 'Mixed',
      entries: [
        { cardId: `   ${exact128Id}   `, cardNumber: '', name: 'Padded 128', quantity: 2 },
      ],
    },
    mode: 'new',
    catalog: baseCatalog,
    newDeckId: 'deck-pad-128',
  });
  assert.equal(paddedExact128Import.decks[0].entries[0].cardId, exact128Id);
  assert.equal(paddedExact128Import.decks[0].entries[0].cardId.length, 128);

  // Two overlong IDs sharing the exact same first 128 characters but different endings
  const sharedPrefix128 = `overlong-shared-${'x'.repeat(112)}`;
  assert.equal(sharedPrefix128.length, 128);
  const overlongEndingA = `${sharedPrefix128}-variant-alpha`;
  const overlongEndingB = `${sharedPrefix128}-variant-bravo`;

  const samePrefixImport = applySharedDeckImportToDecks({
    decks: [],
    activeDeckId: '',
    sharedDeck: {
      v: 1,
      name: 'Shared Prefix Overlong',
      format: 'Eternal',
      archetype: 'Mixed',
      entries: [
        { cardId: overlongEndingA, cardNumber: '', name: 'Overlong A', quantity: 2 },
        { cardId: overlongEndingB, cardNumber: '', name: 'Overlong B', quantity: 1 },
      ],
    },
    mode: 'new',
    catalog: baseCatalog,
    newDeckId: 'deck-same-prefix',
  });
  assert.equal(samePrefixImport.decks[0].entries.length, 2);
  const shortA = samePrefixImport.decks[0].entries[0].cardId;
  const shortB = samePrefixImport.decks[0].entries[1].cardId;
  assert.notEqual(shortA, shortB);
  assert.equal(shortA.length <= MAX_PRESERVED_CARD_ID_LENGTH, true);
  assert.equal(shortB.length <= MAX_PRESERVED_CARD_ID_LENGTH, true);
  assert.equal(shortA.startsWith('overlong-shared-'), true);
  assert.equal(shortB.startsWith('overlong-shared-'), true);
  assert.equal(samePrefixImport.decks[0].entries[0].quantity, 2);
  assert.equal(samePrefixImport.decks[0].entries[1].quantity, 1);

  // Decrementing/removing shortA must NOT touch shortB
  const afterDecA = applyDeckQtyUpdate(
    samePrefixImport.decks[0].entries,
    shortA,
    -2,
    baseCatalog
  );
  assert.equal(afterDecA.changed, true);
  assert.deepEqual(afterDecA.entries, [{ cardId: shortB, quantity: 1 }]);

  // Two overlong IDs with different leading whitespace and distinct trimmed values
  const wsOverlongImport = applySharedDeckImportToDecks({
    decks: [],
    activeDeckId: '',
    sharedDeck: {
      v: 1,
      name: 'WS Overlong',
      format: 'Eternal',
      archetype: 'Mixed',
      entries: [
        { cardId: `  ${overlongEndingA}`, cardNumber: '', name: 'WS A', quantity: 1 },
        { cardId: `    ${overlongEndingB}  `, cardNumber: '', name: 'WS B', quantity: 3 },
      ],
    },
    mode: 'new',
    catalog: baseCatalog,
    newDeckId: 'deck-ws-overlong',
  });
  assert.equal(wsOverlongImport.decks[0].entries[0].cardId, shortA);
  assert.equal(wsOverlongImport.decks[0].entries[1].cardId, shortB);
  assert.notEqual(
    wsOverlongImport.decks[0].entries[0].cardId,
    wsOverlongImport.decks[0].entries[1].cardId
  );

  // Repeated occurrences of the same original overlong ID keep the same shortened ID & preserve rows
  const repeatedImport = applySharedDeckImportToDecks({
    decks: [],
    activeDeckId: '',
    sharedDeck: {
      v: 1,
      name: 'Repeated Overlong',
      format: 'Eternal',
      archetype: 'Mixed',
      entries: [
        { cardId: overlongEndingA, cardNumber: '', name: 'Repeat 1', quantity: 1 },
        { cardId: ` ${overlongEndingA} `, cardNumber: '', name: 'Repeat 2', quantity: 2 },
      ],
    },
    mode: 'new',
    catalog: baseCatalog,
    newDeckId: 'deck-repeat-overlong',
  });
  assert.equal(repeatedImport.decks[0].entries.length, 2);
  assert.equal(repeatedImport.decks[0].entries[0].cardId, shortA);
  assert.equal(repeatedImport.decks[0].entries[1].cardId, shortA);
  assert.equal(repeatedImport.decks[0].entries[0].quantity, 1);
  assert.equal(repeatedImport.decks[0].entries[1].quantity, 2);

  // Shortened ID colliding with an existing 128-character ID (both in same import & merge mode)
  const colliding128Literal = clampPreservedCardId(overlongEndingA);
  assert.equal(colliding128Literal, shortA);
  assert.equal(colliding128Literal.length, 128);

  // Case 1: Same import contains both overlongEndingA and literal 128-char colliding128Literal (overlong first)
  const inImportCollision = applySharedDeckImportToDecks({
    decks: [],
    activeDeckId: '',
    sharedDeck: {
      v: 1,
      name: 'In-Import Hash Collision',
      format: 'Eternal',
      archetype: 'Mixed',
      entries: [
        { cardId: overlongEndingA, cardNumber: '', name: 'Overlong Entry', quantity: 2 },
        { cardId: colliding128Literal, cardNumber: '', name: 'Exact 128 Entry', quantity: 1 },
      ],
    },
    mode: 'new',
    catalog: baseCatalog,
    newDeckId: 'deck-in-import-collision',
  });
  assert.equal(inImportCollision.decks[0].entries.length, 2);
  const disambiguatedOverlongId = inImportCollision.decks[0].entries[0].cardId;
  const keptLiteralId = inImportCollision.decks[0].entries[1].cardId;
  assert.equal(keptLiteralId, colliding128Literal);
  assert.notEqual(disambiguatedOverlongId, colliding128Literal);
  assert.equal(disambiguatedOverlongId.length <= MAX_PRESERVED_CARD_ID_LENGTH, true);
  assert.equal(inImportCollision.decks[0].entries[0].quantity, 2);
  assert.equal(inImportCollision.decks[0].entries[1].quantity, 1);

  // Case 2: Merge mode where existing deck already has literal 128-char ID colliding128Literal
  const existingDeckWith128: Deck = {
    id: 'deck-existing-128',
    name: 'Existing 128 Deck',
    format: 'Eternal',
    archetype: 'Mixed',
    updatedAt: '2026-12-06',
    entries: [{ cardId: colliding128Literal, quantity: 2 }],
  };
  const mergeCollision = applySharedDeckImportToDecks({
    decks: [existingDeckWith128],
    activeDeckId: existingDeckWith128.id,
    sharedDeck: {
      v: 1,
      name: 'Incoming Overlong Colliding With Existing 128',
      format: 'Eternal',
      archetype: 'Mixed',
      entries: [{ cardId: overlongEndingA, cardNumber: '', name: 'Incoming Overlong', quantity: 1 }],
    },
    mode: 'merge',
    catalog: baseCatalog,
  });
  assert.equal(mergeCollision.decks[0].entries.length, 2);
  assert.deepEqual(mergeCollision.decks[0].entries[0], {
    cardId: colliding128Literal,
    quantity: 2,
  });
  assert.notEqual(mergeCollision.decks[0].entries[1].cardId, colliding128Literal);
  assert.equal(mergeCollision.decks[0].entries[1].quantity, 1);
  assert.equal(
    mergeCollision.decks[0].entries[1].cardId.length <= MAX_PRESERVED_CARD_ID_LENGTH,
    true
  );

  // Decrementing/removing existing 128-char entry never merges or deletes the overlong entry
  const decLiteralOnly = applyDeckQtyUpdate(
    mergeCollision.decks[0].entries,
    colliding128Literal,
    -2,
    baseCatalog
  );
  assert.equal(decLiteralOnly.changed, true);
  assert.deepEqual(decLiteralOnly.entries, [
    { cardId: mergeCollision.decks[0].entries[1].cardId, quantity: 1 },
  ]);

  // Shortened ID can never accidentally match a catalog card ID and auto-resolve
  const adversarialCatalogCard = makeSyntheticCard({
    id: colliding128Literal,
    cardNumber: 'BS01-099',
    name: 'Adversarial Card',
  });
  const catalogCollision = applySharedDeckImportToDecks({
    decks: [],
    activeDeckId: '',
    sharedDeck: {
      v: 1,
      name: 'Catalog Collision Avoidance',
      format: 'Eternal',
      archetype: 'Mixed',
      entries: [{ cardId: overlongEndingA, cardNumber: '', name: 'Should Not Resolve', quantity: 2 }],
    },
    mode: 'new',
    catalog: {
      cardsById: {
        ...baseCatalog.cardsById,
        [adversarialCatalogCard.id]: adversarialCatalogCard,
      },
      allCards: [...(baseCatalog.allCards || []), adversarialCatalogCard],
    },
    newDeckId: 'deck-cat-collision',
  });
  assert.equal(catalogCollision.plan.importedResolvedTotalCards, 0);
  assert.equal(catalogCollision.plan.preservedUnresolvedTotalCards, 2);
  assert.notEqual(catalogCollision.decks[0].entries[0].cardId, colliding128Literal);
  assert.equal(
    resolveDeckEntryCard(catalogCollision.decks[0].entries[0], {
      cardsById: {
        ...baseCatalog.cardsById,
        [adversarialCatalogCard.id]: adversarialCatalogCard,
      },
    }).status,
    'unresolved'
  );
});

test('Gate 3 Stage 4 hardening (Finding 2): isExactSamePersistableCard requires explicit matching setCode and meaningful English or Japanese name', () => {
  const f = buildSyntheticFixtures();
  const baseCard = makeSyntheticCard({
    id: 'bs01-bs01-125',
    cardNumber: 'BS01-125',
    setCode: 'BS01',
    name: 'Deadly Balance',
    jpName: 'デッドリーバランス',
    type: 'Magic',
    color: 'Purple',
  });

  // 1) Valid explicit matching setCode (including spacing normalization "BS 1" -> "BS01") + meaningful English name
  const validSpacedSet = makeSyntheticCard({
    id: 'bs01-bs01-125-alt',
    cardNumber: 'BS01-125',
    setCode: 'BS 1',
    name: 'Deadly Balance',
    jpName: '',
    type: 'Magic',
    color: 'Purple',
  });
  assert.equal(isExactSamePersistableCard(baseCard, validSpacedSet), true);

  // 2) Missing or placeholder setCodes must NEVER infer from cardNumber ("BS01-125")
  for (const badSet of ['', '   ', 'WIKI', 'UNSET', 'NONE', 'N/A', 'UNKNOWN']) {
    const missingSetCandidate = makeSyntheticCard({
      id: 'bad-set-cand',
      cardNumber: 'BS01-125',
      setCode: badSet,
      name: 'Deadly Balance',
      jpName: 'デッドリーバランス',
    });
    assert.equal(
      isExactSamePersistableCard(baseCard, missingSetCandidate),
      false,
      `Expected missing/placeholder setCode "${badSet}" on b to fail`
    );
    assert.equal(
      isExactSamePersistableCard(missingSetCandidate, baseCard),
      false,
      `Expected missing/placeholder setCode "${badSet}" on a to fail`
    );
  }

  // 3) Both empty English names & empty jpName -> reject; both "Unknown Card" & empty jpName -> reject
  const emptyNameA = makeSyntheticCard({
    id: 'empty-a',
    cardNumber: 'BS01-125',
    setCode: 'BS01',
    name: '',
    jpName: '',
  });
  const emptyNameB = makeSyntheticCard({
    id: 'empty-b',
    cardNumber: 'BS01-125',
    setCode: 'BS01',
    name: '',
    jpName: '',
  });
  assert.equal(isExactSamePersistableCard(emptyNameA, emptyNameB), false);

  const unknownNameA = makeSyntheticCard({
    id: 'unknown-a',
    cardNumber: 'BS01-125',
    setCode: 'BS01',
    name: 'Unknown Card',
    jpName: '',
  });
  const unknownNameB = makeSyntheticCard({
    id: 'unknown-b',
    cardNumber: 'BS01-125',
    setCode: 'BS01',
    name: 'Unknown Card',
    jpName: '',
  });
  assert.equal(isExactSamePersistableCard(unknownNameA, unknownNameB), false);

  // 4) One real English name + one "Unknown Card" (without matching jpName) -> reject
  const realEnglishNoJp = makeSyntheticCard({
    id: 'real-no-jp',
    cardNumber: 'BS01-125',
    setCode: 'BS01',
    name: 'Deadly Balance',
    jpName: '',
  });
  assert.equal(isExactSamePersistableCard(realEnglishNoJp, unknownNameB), false);
  assert.equal(isExactSamePersistableCard(unknownNameB, realEnglishNoJp), false);

  // 5) Matching meaningful Japanese names when English names are unavailable or placeholder -> accept
  const jpOnlyA = makeSyntheticCard({
    id: 'jp-only-a',
    cardNumber: 'BS01-125',
    setCode: 'BS01',
    name: '',
    jpName: 'デッドリーバランス',
  });
  const jpOnlyB = makeSyntheticCard({
    id: 'jp-only-b',
    cardNumber: 'BS01-125',
    setCode: 'BS01',
    name: 'Unknown Card',
    jpName: 'デッドリーバランス',
  });
  assert.equal(isExactSamePersistableCard(jpOnlyA, jpOnlyB), true);
  assert.equal(isExactSamePersistableCard(baseCard, jpOnlyB), true);

  // Contradicting English names must still reject even if jpName matches
  const wrongEnglishSameJp = makeSyntheticCard({
    id: 'wrong-en',
    cardNumber: 'BS01-125',
    setCode: 'BS01',
    name: 'Flame Tempest',
    jpName: 'デッドリーバランス',
  });
  assert.equal(isExactSamePersistableCard(baseCard, wrongEnglishSameJp), false);

  // 6) End-to-end Case C verification: placeholder-set canonical candidate cannot rescue Case C collision,
  //    whereas explicit valid matching-set candidate succeeds.
  const collisionDef = {
    'bs01-125': {
      collidingId: 'bs01-125',
      canonicalCardId: 'bs01-125',
      canonicalIdentity: { cardNumber: 'BS01-125', setCode: 'BS01', name: 'Deadly Balance' },
      legacyTargetCardId: f.flameTempestCanonical.id,
      legacyIdentity: { cardNumber: 'BS01-122', setCode: 'BS01', name: 'Flame Tempest' },
    },
  };
  const wikiSetDeadlyCanon = makeSyntheticCard({
    id: 'bs01-bs01-125-wiki-bad',
    cardNumber: 'BS01-125',
    setCode: 'WIKI',
    name: 'Deadly Balance',
    jpName: 'デッドリーバランス',
    type: 'Magic',
    color: 'Purple',
  });
  const badSetCaseCCatalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.deadlyBalanceDirectIdCanonical.id]: f.deadlyBalanceDirectIdCanonical,
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [wikiSetDeadlyCanon.id]: wikiSetDeadlyCanon,
    },
    allCards: [f.deadlyBalanceDirectIdCanonical, f.flameTempestCanonical, wikiSetDeadlyCanon],
    collidingDirectIds: collisionDef,
  };
  const hintedCaseCEntries = [
    { cardId: 'bs01-125', cardNumber: 'BS01-125', name: 'Deadly Balance', quantity: 2 },
  ];
  const blockedWikiSetVerified = verifyPersistableSharedDeckResolution(
    resolveSharedDeckPayload(hintedCaseCEntries, badSetCaseCCatalog),
    badSetCaseCCatalog
  );
  assert.equal(blockedWikiSetVerified.summary.resolvedTotalCards, 0);
  assert.equal(blockedWikiSetVerified.summary.ambiguousTotalCards, 2);

  // Valid explicit BS01 canonical candidate succeeds cleanly
  const validCaseCCatalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.deadlyBalanceDirectIdCanonical.id]: f.deadlyBalanceDirectIdCanonical,
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [f.deadlyBalanceCanonical.id]: f.deadlyBalanceCanonical,
    },
    allCards: [
      f.deadlyBalanceDirectIdCanonical,
      f.flameTempestCanonical,
      f.deadlyBalanceCanonical,
    ],
    collidingDirectIds: collisionDef,
  };
  const recoveredVerified = verifyPersistableSharedDeckResolution(
    resolveSharedDeckPayload(hintedCaseCEntries, validCaseCCatalog),
    validCaseCCatalog
  );
  assert.equal(recoveredVerified.summary.resolvedTotalCards, 2);
  assert.equal(recoveredVerified.summary.ambiguousTotalCards, 0);
  assert.equal(recoveredVerified.matchedEntries[0].resolution.status, 'resolved');
  if (recoveredVerified.matchedEntries[0].resolution.status === 'resolved') {
    assert.equal(
      recoveredVerified.matchedEntries[0].resolution.canonicalCardId,
      f.deadlyBalanceCanonical.id
    );
  }
});

test('Gate 3 Stage 5: Canonical deck exports consolidate aliases, keep reprints and Tensei Side A/B separate, and handle unknown formats & invalid quantities', () => {
  const f = buildSyntheticFixtures();

  const bsc44Reprint = makeSyntheticCard({
    id: 'bsc44-bs01-122',
    cardNumber: 'BS01-122',
    setCode: 'BSC44',
    name: 'Flame Tempest',
    jpName: 'フレイムテンペスト',
    type: 'Magic',
    color: 'Red',
    cost: 4,
    formats: ['Eternal'],
  });

  const tenseiSideA = makeSyntheticCard({
    id: 'bs52-bs52-007-a',
    cardNumber: 'BS52-007(A)',
    setCode: 'BS52',
    name: 'Knight of Sword',
    jpName: 'ソードの騎士A',
    type: 'Spirit',
    color: 'Red',
    cost: 3,
    formats: ['Eternal'],
  });

  const tenseiSideB = makeSyntheticCard({
    id: 'bs52-bs52-007-b',
    cardNumber: 'BS52-007(B)',
    setCode: 'BS52',
    name: 'Knight of Sword - Awakened',
    jpName: 'ソードの騎士B',
    type: 'Spirit',
    color: 'Red',
    cost: 6,
    formats: ['Eternal'],
  });

  const unknownFormatStdCard = makeSyntheticCard({
    id: 'std-unknown-fmt',
    cardNumber: '26RBS01-010',
    setCode: '26RBS01',
    name: 'Unverified Standard Spirit',
    type: 'Spirit',
    color: 'Red',
    cost: 2,
    formats: [],
  });

  const flameTempestLegacyAliasId = 'bs01-122';
  const flameTempestSecondAliasId = 'legacy-bs01-122-alt';

  const catalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [bsc44Reprint.id]: bsc44Reprint,
      [tenseiSideA.id]: tenseiSideA,
      [tenseiSideB.id]: tenseiSideB,
      [unknownFormatStdCard.id]: unknownFormatStdCard,
    },
    allCards: [
      f.flameTempestCanonical,
      bsc44Reprint,
      tenseiSideA,
      tenseiSideB,
      unknownFormatStdCard,
    ],
    legacyIdAliases: {
      [flameTempestLegacyAliasId]: {
        legacyId: flameTempestLegacyAliasId,
        canonicalCardId: f.flameTempestCanonical.id,
        expectedIdentity: {
          cardNumber: 'BS01-122',
          setCode: 'BS01',
          name: 'Flame Tempest',
        },
      },
      [flameTempestSecondAliasId]: {
        legacyId: flameTempestSecondAliasId,
        canonicalCardId: f.flameTempestCanonical.id,
        expectedIdentity: {
          cardNumber: 'BS01-122',
          setCode: 'BS01',
          name: 'Flame Tempest',
        },
      },
    },
  };

  const deck: Deck = {
    id: 'stage5-canon-deck',
    name: 'Canonical Export Test',
    format: 'Standard',
    archetype: 'Red',
    updatedAt: '2026-12-06',
    entries: [
      { cardId: flameTempestLegacyAliasId, quantity: 1 },
      { cardId: flameTempestSecondAliasId, quantity: 1 },
      { cardId: f.flameTempestCanonical.id, quantity: 1 },
      { cardId: bsc44Reprint.id, quantity: 2 },
      { cardId: tenseiSideA.id, quantity: 2 },
      { cardId: tenseiSideB.id, quantity: 1 },
      { cardId: unknownFormatStdCard.id, quantity: 2 },
      { cardId: f.flameTempestCanonical.id, quantity: 0 },
      { cardId: tenseiSideA.id, quantity: -2 },
      { cardId: tenseiSideB.id, quantity: Number.NaN },
    ],
  };

  // 1) JSON consolidates multiple legacy aliases + canonical into 1 canonical row, separates reprint & Tensei A/B, and preserves empty formats as []
  const jsonStr = buildDeckJsonString(deck, [], { catalog });
  const parsedJson = JSON.parse(jsonStr);
  assert.equal(parsedJson.deck.totalCards, 10);
  assert.equal(parsedJson.deck.resolvedTotalCards, 10);
  assert.equal(parsedJson.deck.unresolvedTotalCards, 0);
  assert.equal(parsedJson.deck.ambiguousTotalCards, 0);
  assert.equal(parsedJson.deck.uniqueCards, 5);
  assert.equal(parsedJson.cards.length, 5);

  const bs01Row = parsedJson.cards.find((c: { cardId: string }) => c.cardId === f.flameTempestCanonical.id);
  const bsc44Row = parsedJson.cards.find((c: { cardId: string }) => c.cardId === bsc44Reprint.id);
  const sideARow = parsedJson.cards.find((c: { cardId: string }) => c.cardId === tenseiSideA.id);
  const sideBRow = parsedJson.cards.find((c: { cardId: string }) => c.cardId === tenseiSideB.id);
  const unknownFmtRow = parsedJson.cards.find((c: { cardId: string }) => c.cardId === unknownFormatStdCard.id);

  assert.ok(bs01Row);
  assert.equal(bs01Row.quantity, 3);
  assert.equal(parsedJson.cards.some((c: { cardId: string }) => c.cardId === flameTempestLegacyAliasId), false);
  assert.equal(parsedJson.cards.some((c: { cardId: string }) => c.cardId === flameTempestSecondAliasId), false);
  assert.ok(bsc44Row);
  assert.equal(bsc44Row.quantity, 2);
  assert.equal(sideARow?.tenseiSide, 'A');
  assert.equal(sideARow?.quantity, 2);
  assert.equal(sideBRow?.tenseiSide, 'B');
  assert.equal(sideBRow?.quantity, 1);
  assert.deepEqual(unknownFmtRow?.formats, []);

  // 2) CSV preserves canonical Card IDs, separate reprints/Tensei A/B, and marks missing formats Unverified
  const csvStr = buildDeckCsvString(deck, [], { catalog });
  assert.equal(csvStr.includes(`,${flameTempestLegacyAliasId},`), false);
  assert.equal(csvStr.includes(`,${flameTempestSecondAliasId},`), false);
  assert.equal(csvStr.includes(`,${f.flameTempestCanonical.id},`), true);
  assert.equal(csvStr.includes(`,${bsc44Reprint.id},`), true);
  assert.equal(csvStr.includes('BS52-007(A)'), true);
  assert.equal(csvStr.includes('BS52-007(B)'), true);
  assert.equal(csvStr.includes('Unverified'), true);

  // 3) Text (grouped & compact) merges aliases to 3x and separates Tensei Side A/B
  const groupedText = buildDeckTextString(deck, [], { mode: 'grouped', catalog });
  const compactText = buildDeckTextString(deck, [], { mode: 'compact', catalog });
  assert.equal(groupedText.includes('3x Flame Tempest [BS01-122]'), true);
  assert.equal(groupedText.includes('2x Knight of Sword [BS52-007(A)]'), true);
  assert.equal(groupedText.includes('1x Knight of Sword - Awakened [BS52-007(B)]'), true);
  assert.equal(compactText.includes('3 BS01-122 Flame Tempest'), true);

  // 4) Share URL keeps v: 1 schema, canonical IDs, and no duplicate alias rows
  const sharedPayload = serializeSharedDeckPayload(deck, [], { catalog });
  assert.equal(sharedPayload.v, 1);
  assert.equal(sharedPayload.entries.length, 5);
  assert.equal(
    sharedPayload.entries.find((e) => e.cardId === f.flameTempestCanonical.id)?.quantity,
    3
  );
  const shareUrl = buildShareDeckUrl(deck, [], { catalog });
  assert.equal(shareUrl.includes('?tab=decks&share='), true);

  // 5) Image model uses Stage 3 unknown-format legality (never flags unknown formats as illegal in Standard)
  const imageModel = buildDeckImageExportModel(deck, [], { catalog });
  assert.equal(imageModel.resolvedTotalCards, 10);
  assert.equal(imageModel.unknownFormatCount, 1);
  assert.equal(imageModel.formatViolationsCount, 4); // bs01, bsc44, sideA, sideB are Eternal-only; unknownFmt is NOT counted illegal
  assert.equal(
    imageModel.rows.find((r) => r.canonicalCardId === unknownFormatStdCard.id)?.isUnknownFormat,
    true
  );
  assert.equal(
    imageModel.rows.find((r) => r.canonicalCardId === unknownFormatStdCard.id)?.isIllegalInStandard,
    false
  );
  assert.equal(getDeckImageExportPreflight(aggregateDeckEntries(deck.entries, catalog)).requiresLossWarning, false);

  // 6) Empty deck & invalid-only quantities export cleanly without crashing
  const emptyDeck: Deck = {
    id: 'empty',
    name: 'Empty Deck',
    format: 'Eternal',
    archetype: 'None',
    updatedAt: '2026-12-06',
    entries: [
      { cardId: f.flameTempestCanonical.id, quantity: 0 },
      { cardId: f.flameTempestCanonical.id, quantity: -3 },
      { cardId: f.flameTempestCanonical.id, quantity: Number.NaN },
    ],
  };
  const emptyParsed = JSON.parse(buildDeckJsonString(emptyDeck, [], { catalog }));
  assert.equal(emptyParsed.deck.totalCards, 0);
  assert.deepEqual(emptyParsed.cards, []);
  assert.equal(buildDeckCsvString(emptyDeck, [], { catalog }).split('\r\n').length, 1);
  assert.equal(buildDeckTextString(emptyDeck, [], { catalog }), '// Empty Deck [Eternal] (0 cards)');
  assert.equal(
    getDeckImageExportPreflight(aggregateDeckEntries(emptyDeck.entries, catalog)).canExportImage,
    false
  );
});

test('Gate 3 Stage 5: Mixed resolved + unresolved + Case C ambiguous decks preserve raw IDs/quantities, warn before image export, and recover losslessly across JSON, CSV, Text, and Share URL', () => {
  const f = buildSyntheticFixtures();

  const revivalWithoutTagInName = makeSyntheticCard({
    id: 'bs01-125-revival-clean',
    cardNumber: 'BSC22-125',
    setCode: 'BSC22',
    name: 'Deadly Balance',
    jpName: 'デッドリーバランス',
    type: 'Magic',
    color: 'Purple',
    cost: 3,
    isRevival: true,
    formats: ['Eternal'],
  });
  const originalSameName = makeSyntheticCard({
    id: 'bsc22-orig-clean',
    cardNumber: 'BSC22-125',
    setCode: 'BSC22',
    name: 'Deadly Balance',
    jpName: 'デッドリーバランス',
    type: 'Magic',
    color: 'Purple',
    cost: 3,
    isRevival: false,
    formats: ['Eternal'],
  });

  const flameTempestLegacyAliasId = 'bs01-122';

  // Catalog with Case C colliding 'bs01-125' (unrecoverable when stored directly as 'bs01-125' without hints)
  // alongside canonical 'bs01-bs01-125' (recoverable)
  const catalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [f.deadlyBalanceCanonical.id]: f.deadlyBalanceCanonical,
      [f.deadlyBalanceDirectIdCanonical.id]: f.deadlyBalanceDirectIdCanonical,
      [revivalWithoutTagInName.id]: revivalWithoutTagInName,
      [originalSameName.id]: originalSameName,
    },
    allCards: [
      f.flameTempestCanonical,
      f.deadlyBalanceCanonical,
      f.deadlyBalanceDirectIdCanonical,
      revivalWithoutTagInName,
      originalSameName,
    ],
    legacyIdAliases: {
      [flameTempestLegacyAliasId]: {
        legacyId: flameTempestLegacyAliasId,
        canonicalCardId: f.flameTempestCanonical.id,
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
        legacyTargetCardId: f.flameTempestCanonical.id,
        legacyIdentity: {
          cardNumber: 'BS01-122',
          setCode: 'BS01',
          name: 'Flame Tempest',
        },
      },
    },
  };

  const mixedDeck: Deck = {
    id: 'mixed-recovery-deck',
    name: 'Mixed Recovery Build',
    format: 'Eternal',
    archetype: 'Red/Purple',
    updatedAt: '2026-12-06',
    entries: [
      { cardId: flameTempestLegacyAliasId, quantity: 2 }, // resolves -> bs01-bs01-122
      { cardId: f.deadlyBalanceCanonical.id, quantity: 2 }, // Case C recoverable canonical ID
      { cardId: revivalWithoutTagInName.id, quantity: 1 }, // Revival without (Revival) in name
      { cardId: 'bs01-125', quantity: 2 }, // Case C unrecoverable -> ambiguous
      { cardId: 'legacy-unknown-999', quantity: 3 }, // unresolved missing ID
    ],
  };

  const summary = aggregateDeckEntries(mixedDeck.entries, catalog);
  assert.equal(summary.rawTotalCards, 10);
  assert.equal(summary.resolvedTotalCards, 5);
  assert.equal(summary.ambiguousTotalCards, 2);
  assert.equal(summary.unresolvedTotalCards, 3);

  // 1) Image export preflight MUST require an explicit warning and offer lossless alternatives
  const preflight = getDeckImageExportPreflight(summary);
  assert.equal(preflight.canExportImage, true);
  assert.equal(preflight.requiresLossWarning, true);
  assert.equal(preflight.omittedTotalCards, 5);
  assert.equal(preflight.omittedAmbiguousCount, 2);
  assert.equal(preflight.omittedUnresolvedCount, 3);
  assert.deepEqual(preflight.recommendedAlternatives, ['json', 'csv', 'text', 'share']);
  assert.ok(preflight.warningMessage?.includes('2 ambiguous'));
  assert.ok(preflight.warningMessage?.includes('3 unresolved'));

  const imageModel = buildDeckImageExportModel(mixedDeck, [], { summary });
  assert.equal(imageModel.rows.length, 3);
  assert.equal(imageModel.resolvedTotalCards, 5);
  assert.equal(imageModel.rawTotalCards, 10);
  assert.equal(imageModel.omittedTotalCards, 5);
  assert.ok(imageModel.omittedNotice?.includes('5 unresolved/ambiguous cards omitted'));

  // 2) JSON export & round-trip recovery
  const jsonOut = buildDeckJsonString(mixedDeck, [], { catalog });
  const jsonObj = JSON.parse(jsonOut);
  assert.equal(jsonObj.deck.totalCards, 10);
  assert.equal(jsonObj.deck.resolvedTotalCards, 5);
  assert.equal(jsonObj.deck.ambiguousTotalCards, 2);
  assert.equal(jsonObj.deck.unresolvedTotalCards, 3);
  assert.equal(jsonObj.ambiguousEntries.length, 1);
  assert.equal(jsonObj.ambiguousEntries[0].rawCardId, 'bs01-125');
  assert.equal(jsonObj.ambiguousEntries[0].quantity, 2);
  assert.equal(jsonObj.unresolvedEntries.length, 1);
  assert.equal(jsonObj.unresolvedEntries[0].rawCardId, 'legacy-unknown-999');
  assert.equal(jsonObj.unresolvedEntries[0].quantity, 3);

  const recoveredFromJson = recoverDeckFromJsonString(jsonOut, catalog);
  assert.ok(recoveredFromJson);
  assert.equal(recoveredFromJson!.summary.rawTotalCards, 10);
  assert.equal(recoveredFromJson!.summary.resolvedTotalCards, 5);
  assert.equal(recoveredFromJson!.preservedAmbiguousCount, 2);
  assert.equal(recoveredFromJson!.preservedUnresolvedCount, 3);
  assert.equal(
    recoveredFromJson!.entries.some((e) => e.cardId === 'bs01-125' && e.quantity === 2),
    true
  );
  assert.equal(
    recoveredFromJson!.entries.some((e) => e.cardId === 'legacy-unknown-999' && e.quantity === 3),
    true
  );

  // 3) CSV export & round-trip recovery
  const csvOut = buildDeckCsvString(mixedDeck, [], { catalog });
  assert.equal(csvOut.includes(',Ambiguous,bs01-125,'), true);
  assert.equal(csvOut.includes(',Unresolved,legacy-unknown-999,'), true);

  const recoveredFromCsv = recoverDeckFromCsvString(csvOut, catalog);
  assert.ok(recoveredFromCsv);
  assert.equal(recoveredFromCsv!.summary.rawTotalCards, 10);
  assert.equal(recoveredFromCsv!.summary.resolvedTotalCards, 5);
  assert.equal(recoveredFromCsv!.preservedAmbiguousCount, 2);
  assert.equal(recoveredFromCsv!.preservedUnresolvedCount, 3);

  // 4) Text export preserves header metadata, Revival hint, canonical recovery metadata, and commented recovery lines
  const textOut = buildDeckTextString(mixedDeck, [], { mode: 'grouped', catalog });
  assert.equal(textOut.includes('// Mixed Recovery Build [Eternal] (10 cards)'), true);
  assert.equal(textOut.includes('1x Deadly Balance (Revival) [BSC22-125]'), true);
  assert.equal(textOut.includes('// [AMBIGUOUS] 2x cardId=bs01-125'), true);
  assert.equal(textOut.includes('// [UNRESOLVED] 3x cardId=legacy-unknown-999'), true);
  assert.equal(textOut.includes('// [RESOLVED] 2x cardId=bs01-bs01-125 '), true);

  // Full exported Text now recovers ALL 5 resolved cards losslessly (including Case C canonical bs01-bs01-125)
  // while keeping preserved ambiguous (2) and unresolved (3) intact
  const canonicalTextParsed = parseDecklistText(textOut, catalog.allCards!);
  assert.equal(canonicalTextParsed.detectedDeckName, 'Mixed Recovery Build');
  assert.equal(canonicalTextParsed.detectedFormat, 'Eternal');
  assert.equal(
    canonicalTextParsed.aggregatedEntries.some((e) => e.card.id === revivalWithoutTagInName.id && e.quantity === 1),
    true
  );
  assert.equal(
    canonicalTextParsed.aggregatedEntries.some((e) => e.card.id === f.deadlyBalanceCanonical.id && e.quantity === 2),
    true
  );
  assert.equal(canonicalTextParsed.totalMatchedCards, 5);

  // Stripping canonical metadata simulates older plain-text exports: duplicate BS01-125 stays protected in parseDecklistText
  const strippedPlainText = textOut
    .split('\n')
    .filter((l) => !/^\/\/\s*(?:Canonical Recovery Metadata|\[(?:DECK|RESOLVED)\])/i.test(l.trim()))
    .join('\n');
  const plainTextParsed = parseDecklistText(strippedPlainText, catalog.allCards!);
  assert.equal(plainTextParsed.totalMatchedCards, 3); // Flame Tempest (2) + Deadly Balance Revival (1); duplicate BS01-125 stays protected

  const recoveredFromText = recoverDeckFromTextExport(textOut, catalog);
  assert.equal(recoveredFromText.summary.rawTotalCards, 10);
  assert.equal(recoveredFromText.summary.resolvedTotalCards, 5);
  assert.equal(recoveredFromText.preservedAmbiguousCount, 2);
  assert.equal(recoveredFromText.preservedUnresolvedCount, 3);
  assert.equal(
    recoveredFromText.entries.some((e) => e.cardId === f.deadlyBalanceCanonical.id && e.quantity === 2),
    true
  );
  assert.equal(
    recoveredFromText.entries.some((e) => e.cardId === 'bs01-125' && e.quantity === 2),
    true
  );
  assert.equal(
    recoveredFromText.entries.some((e) => e.cardId === 'legacy-unknown-999' && e.quantity === 3),
    true
  );

  // Compact mode also round-trips 100% of resolved + preserved cards
  const compactTextOut = buildDeckTextString(mixedDeck, [], { mode: 'compact', catalog });
  const recoveredCompactText = recoverDeckFromTextExport(compactTextOut, catalog);
  assert.equal(recoveredCompactText.summary.rawTotalCards, 10);
  assert.equal(recoveredCompactText.summary.resolvedTotalCards, 5);
  assert.equal(recoveredCompactText.preservedAmbiguousCount, 2);
  assert.equal(recoveredCompactText.preservedUnresolvedCount, 3);

  // 5) Share URL (v: 1) preserves ambiguous & unresolved entries with zero false hints and round-trips through Stage 4
  const encodedShare = encodeSharedDeck(mixedDeck, [], { catalog });
  const decodedShare = decodeSharedDeck(encodedShare);
  assert.ok(decodedShare);
  assert.equal(decodedShare!.v, 1);
  assert.equal(decodedShare!.entries.length, 5);

  const stage4Resolved = verifyPersistableSharedDeckResolution(
    resolveSharedDeckPayload(decodedShare!.entries, catalog),
    catalog
  );
  assert.equal(stage4Resolved.summary.rawTotalCards, 10);
  assert.equal(stage4Resolved.summary.resolvedTotalCards, 5);
  assert.equal(stage4Resolved.summary.ambiguousTotalCards, 2);
  assert.equal(stage4Resolved.summary.unresolvedTotalCards, 3);

  const reimported = applySharedDeckImportToDecks({
    decks: [],
    activeDeckId: '',
    sharedDeck: decodedShare!,
    mode: 'new',
    catalog,
    updatedAt: '2026-12-06',
    newDeckId: 'reimported-mixed',
  });
  assert.equal(reimported.changed, true);
  assert.equal(reimported.decks[0].entries.length, 5);
  assert.equal(
    reimported.decks[0].entries.some((e) => e.cardId === f.flameTempestCanonical.id && e.quantity === 2),
    true
  );
  assert.equal(
    reimported.decks[0].entries.some((e) => e.cardId === f.deadlyBalanceCanonical.id && e.quantity === 2),
    true
  );
  assert.equal(
    reimported.decks[0].entries.some((e) => e.cardId === revivalWithoutTagInName.id && e.quantity === 1),
    true
  );
  assert.equal(
    reimported.decks[0].entries.some((e) => e.cardId === 'bs01-125' && e.quantity === 2),
    true
  );
  assert.equal(
    reimported.decks[0].entries.some((e) => e.cardId === 'legacy-unknown-999' && e.quantity === 3),
    true
  );
});

test('Gate 3 Stage 5: Unresolved-only decks remain exportable via lossless formats in UI while blocking lossy PNG generation with clear notice', () => {
  const f = buildSyntheticFixtures();
  const catalog: DeckCardResolutionCatalog = {
    cardsById: { [f.flameTempestCanonical.id]: f.flameTempestCanonical },
    allCards: [f.flameTempestCanonical],
  };

  const unresolvedOnlyDeck: Deck = {
    id: 'unresolved-only',
    name: 'Unresolved Backup Deck',
    format: 'Eternal',
    archetype: 'Unknown',
    updatedAt: '2026-12-06',
    entries: [{ cardId: 'offline-missing-777', quantity: 4 }],
  };

  const summary = aggregateDeckEntries(unresolvedOnlyDeck.entries, catalog);
  const preflight = getDeckImageExportPreflight(summary);
  assert.equal(preflight.canExportImage, false);
  assert.equal(preflight.requiresLossWarning, false);
  assert.equal(preflight.omittedUnresolvedCount, 4);
  assert.ok(preflight.warningMessage?.includes('JSON, CSV, Text, or Share Link'));

  // Verify DeckBuilderView renders without crashing and enables lossless export buttons for unresolved-only deck
  const html = renderToStaticMarkup(
    React.createElement(DeckBuilderView, {
      decks: [unresolvedOnlyDeck],
      activeDeckId: unresolvedOnlyDeck.id,
      cardsById: catalog.cardsById,
      allCards: catalog.allCards,
      resolutionCatalog: catalog,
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

  assert.equal(html.includes('Unresolved Backup Deck'), true);
  assert.equal(html.includes('JSON, CSV, Text, or Share Link to export without losing card IDs'), true);
  // Copy Deck List button should NOT be disabled when totalCards > 0
  assert.equal(/<button[^>]*disabled[^>]*>[^<]*Copy Deck List/.test(html), false);
});

test('Gate 3 Stage 5 Final Corrections: Lossless Text export/recovery separates reprints & Tensei A/B, fails closed on identity mismatches, and supports older plain-text imports', () => {
  const f = buildSyntheticFixtures();

  const bsc44Reprint = makeSyntheticCard({
    id: 'bsc44-bs01-122',
    cardNumber: 'BS01-122',
    setCode: 'BSC44',
    name: 'Flame Tempest',
    jpName: 'フレイムテンペスト',
    type: 'Magic',
    color: 'Red',
    cost: 4,
    formats: ['Eternal'],
  });

  const tenseiSideA = makeSyntheticCard({
    id: 'bs52-bs52-007-a',
    cardNumber: 'BS52-007(A)',
    setCode: 'BS52',
    name: 'Knight of Sword',
    type: 'Spirit',
    color: 'Red',
    cost: 3,
    formats: ['Eternal'],
  });

  const tenseiSideB = makeSyntheticCard({
    id: 'bs52-bs52-007-b',
    cardNumber: 'BS52-007(B)',
    setCode: 'BS52',
    name: 'Knight of Sword - Awakened',
    type: 'Spirit',
    color: 'Red',
    cost: 6,
    formats: ['Eternal'],
  });

  const catalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [bsc44Reprint.id]: bsc44Reprint,
      [tenseiSideA.id]: tenseiSideA,
      [tenseiSideB.id]: tenseiSideB,
      [f.deadlyBalanceCanonical.id]: f.deadlyBalanceCanonical,
    },
    allCards: [
      f.flameTempestCanonical,
      bsc44Reprint,
      tenseiSideA,
      tenseiSideB,
      f.deadlyBalanceCanonical,
    ],
  };

  const deck: Deck = {
    id: 'reprint-tensei-roundtrip',
    name: 'Reprint & Tensei Roundtrip',
    format: 'Eternal',
    archetype: 'Red',
    updatedAt: '2026-12-07',
    entries: [
      { cardId: f.flameTempestCanonical.id, quantity: 2 },
      { cardId: bsc44Reprint.id, quantity: 2 },
      { cardId: tenseiSideA.id, quantity: 2 },
      { cardId: tenseiSideB.id, quantity: 1 },
      { cardId: f.deadlyBalanceCanonical.id, quantity: 2 },
    ],
  };

  for (const mode of ['grouped', 'compact'] as const) {
    const exported = buildDeckTextString(deck, [], { mode, catalog });
    const recovered = recoverDeckFromTextExport(exported, catalog);
    assert.equal(recovered.name, 'Reprint & Tensei Roundtrip');
    assert.equal(recovered.format, 'Eternal');
    assert.equal(recovered.summary.resolvedTotalCards, 9);
    assert.equal(recovered.summary.rows.length, 5);
    assert.equal(
      recovered.entries.find((e) => e.cardId === f.flameTempestCanonical.id)?.quantity,
      2
    );
    assert.equal(
      recovered.entries.find((e) => e.cardId === bsc44Reprint.id)?.quantity,
      2
    );
    assert.equal(
      recovered.entries.find((e) => e.cardId === tenseiSideA.id)?.quantity,
      2
    );
    assert.equal(
      recovered.entries.find((e) => e.cardId === tenseiSideB.id)?.quantity,
      1
    );

    const parsedViaImport = parseDecklistText(exported, catalog.allCards!);
    assert.equal(parsedViaImport.totalMatchedCards, 9);
    assert.equal(parsedViaImport.aggregatedEntries.length, 5);
  }

  // Tampered/mismatched or missing canonical IDs in // [RESOLVED] must fail closed (NEVER heuristic-guess or resolve wrong card)
  const tamperedExport = [
    '// Tampered Deck [Eternal] (6 cards)',
    '2x Flame Tempest [BS01-122]',
    '// Canonical Recovery Metadata',
    '// [DECK] name=Tampered%20Deck format=Eternal',
    // Wrong setCode for canonical bs01-bs01-122 (claims BSC44 while target is BS01) -> mismatch!
    '// [RESOLVED] 2x cardId=bs01-bs01-122 cardNumber=BS01-122 setCode=BSC44 version=Original name=Flame%20Tempest',
    // Missing card from catalog even though visible text has "2x Flame Tempest [BS01-122]" -> must stay unresolved, NOT guessed!
    '// [RESOLVED] 2x cardId=missing-canonical-999 cardNumber=BS01-122 setCode=BS01 version=Original name=Flame%20Tempest',
    // Wrong Tensei side (claims B for Side A cardId) -> mismatch!
    '// [RESOLVED] 1x cardId=bs52-bs52-007-a cardNumber=BS52-007%28A%29 setCode=BS52 version=Original tenseiSide=B name=Knight%20of%20Sword',
    // Incomplete metadata (missing cardNumber/setCode) -> mismatch!
    '// [RESOLVED] 1x cardId=bsc44-bs01-122 version=Original name=Flame%20Tempest',
  ].join('\n');

  const tamperedRecovered = recoverDeckFromTextExport(tamperedExport, catalog);
  assert.equal(tamperedRecovered.summary.resolvedTotalCards, 0);
  assert.equal(tamperedRecovered.preservedUnresolvedCount, 6);
  assert.equal(
    tamperedRecovered.entries.some((e) => e.cardId === 'missing-canonical-999' && e.quantity === 2),
    true
  );
  // Mismatched entries must NOT resolve to bs01-bs01-122, bs52-bs52-007-a, or bsc44-bs01-122
  assert.equal(
    tamperedRecovered.entries.some(
      (e) =>
        e.cardId === f.flameTempestCanonical.id ||
        e.cardId === tenseiSideA.id ||
        e.cardId === bsc44Reprint.id
    ),
    false
  );

  const tamperedParsed = parseDecklistText(tamperedExport, catalog.allCards!);
  assert.equal(tamperedParsed.totalMatchedCards, 0);
  assert.equal(tamperedParsed.unmatchedLines.length, 4);

  // Duplicate IDs in catalog.allCards fail closed
  const dupIdCatalog: DeckCardResolutionCatalog = {
    cardsById: { [f.flameTempestCanonical.id]: f.flameTempestCanonical },
    allCards: [f.flameTempestCanonical, { ...f.flameTempestCanonical }],
  };
  const singleCanonicalExport = buildDeckTextString(
    { ...deck, entries: [{ cardId: f.flameTempestCanonical.id, quantity: 2 }] },
    [],
    { catalog }
  );
  const dupRecovered = recoverDeckFromTextExport(singleCanonicalExport, dupIdCatalog);
  assert.equal(dupRecovered.summary.resolvedTotalCards, 0);
  assert.equal(dupRecovered.preservedUnresolvedCount, 2);

  // Backward compatibility: older plain-text deck export (without // [RESOLVED] or // [DECK]) still imports + recovers preserved lines
  const legacyTextExport = [
    '// Legacy Export [Eternal] (5 cards)',
    '',
    '// Spirit (2)',
    '2x Knight of Sword [BS52-007(A)]',
    '',
    '// Unresolved (Preserved) (3)',
    '// [UNRESOLVED] 3x cardId=legacy-raw-001',
  ].join('\n');
  const recoveredLegacy = recoverDeckFromTextExport(legacyTextExport, catalog);
  assert.equal(recoveredLegacy.name, 'Legacy Export');
  assert.equal(recoveredLegacy.format, 'Eternal');
  assert.equal(recoveredLegacy.summary.resolvedTotalCards, 2);
  assert.equal(recoveredLegacy.preservedUnresolvedCount, 3);
  assert.equal(recoveredLegacy.entries.some((e) => e.cardId === tenseiSideA.id && e.quantity === 2), true);
  assert.equal(recoveredLegacy.entries.some((e) => e.cardId === 'legacy-raw-001' && e.quantity === 3), true);
});

test('Gate 3 Stage 5 Final Corrections: Protects Text export against CR/LF injection, marker injection, Revival name false negatives/positives, and non-standard deck.format', () => {
  const f = buildSyntheticFixtures();

  const revivalWithWordInName = makeSyntheticCard({
    id: 'bs60-crimson-revival',
    cardNumber: 'BS60-010',
    setCode: 'BS60',
    name: 'Crimson Revival',
    type: 'Magic',
    color: 'Red',
    cost: 3,
    isRevival: true,
    formats: ['Eternal'],
  });

  const revivalWithRvInName = makeSyntheticCard({
    id: 'bs60-phoenix-rv',
    cardNumber: 'BS60-011',
    setCode: 'BS60',
    name: 'Phoenix rv',
    type: 'Spirit',
    color: 'Red',
    cost: 4,
    isRevival: true,
    formats: ['Eternal'],
  });

  const revivalAlreadyBracketed = makeSyntheticCard({
    id: 'bs60-already-tagged',
    cardNumber: 'BS60-012',
    setCode: 'BS60',
    name: 'Flame Spirit [RV]',
    type: 'Spirit',
    color: 'Red',
    cost: 2,
    isRevival: true,
    formats: ['Eternal'],
  });

  const nonRevivalWithWordInName = makeSyntheticCard({
    id: 'bs60-non-revival-word',
    cardNumber: 'BS60-013',
    setCode: 'BS60',
    name: 'Revival of the Dragon',
    type: 'Magic',
    color: 'Red',
    cost: 5,
    isRevival: false,
    formats: ['Eternal'],
  });

  const catalog: DeckCardResolutionCatalog = {
    cardsById: {
      [f.flameTempestCanonical.id]: f.flameTempestCanonical,
      [revivalWithWordInName.id]: revivalWithWordInName,
      [revivalWithRvInName.id]: revivalWithRvInName,
      [revivalAlreadyBracketed.id]: revivalAlreadyBracketed,
      [nonRevivalWithWordInName.id]: nonRevivalWithWordInName,
    },
    allCards: [
      f.flameTempestCanonical,
      revivalWithWordInName,
      revivalWithRvInName,
      revivalAlreadyBracketed,
      nonRevivalWithWordInName,
    ],
  };

  // 1) Finding 3: Revival naming alignment
  const revivalTestDeck: Deck = {
    id: 'revival-name-deck',
    name: 'Revival Name Check',
    format: 'Eternal',
    archetype: 'Red',
    updatedAt: '2026-12-07',
    entries: [
      { cardId: revivalWithWordInName.id, quantity: 1 },
      { cardId: revivalWithRvInName.id, quantity: 1 },
      { cardId: revivalAlreadyBracketed.id, quantity: 1 },
      { cardId: nonRevivalWithWordInName.id, quantity: 1 },
    ],
  };
  const revivalText = buildDeckTextString(revivalTestDeck, [], { mode: 'grouped', catalog });
  assert.equal(revivalText.includes('1x Crimson Revival (Revival) [BS60-010]'), true);
  assert.equal(revivalText.includes('1x Phoenix rv (Revival) [BS60-011]'), true);
  assert.equal(revivalText.includes('1x Flame Spirit [RV] [BS60-012]'), true);
  assert.equal(revivalText.includes('Flame Spirit [RV] (Revival)'), false);
  assert.equal(revivalText.includes('1x Revival of the Dragon [BS60-013]'), true);
  assert.equal(revivalText.includes('Revival of the Dragon (Revival)'), false);

  // Even without // [RESOLVED], parseDecklistText detects isRevivalHint on bare Revival/rv cards because (Revival) was added
  const strippedRevivalPlain = revivalText
    .split('\n')
    .filter((l) => !/^\/\/\s*(?:Canonical Recovery Metadata|\[(?:DECK|RESOLVED)\])/i.test(l.trim()))
    .join('\n');
  const parsedRevivalPlain = parseDecklistText(strippedRevivalPlain, catalog.allCards!);
  const crimsonParsed = parsedRevivalPlain.matchedLines.find((l) => l.matchedCard?.id === revivalWithWordInName.id);
  const phoenixParsed = parsedRevivalPlain.matchedLines.find((l) => l.matchedCard?.id === revivalWithRvInName.id);
  const nonRevivalParsed = parsedRevivalPlain.matchedLines.find((l) => l.matchedCard?.id === nonRevivalWithWordInName.id);
  assert.equal(crimsonParsed?.isRevivalHint, true);
  assert.equal(phoenixParsed?.isRevivalHint, true);
  assert.equal(nonRevivalParsed?.isRevivalHint, false);

  // 2) Finding 2: CR/LF/Unicode line-break & marker-injection sanitization
  const maliciousIdWithNewlines = 'bad\nid\r\n// [RESOLVED] 3x cardId=bs01-bs01-122 (candidates: fake) %20';
  const injectionDeck: Deck = {
    id: 'injection-deck',
    name: '[UNRESOLVED] 9x cardId=injected\r\n// [RESOLVED] 3x cardId=bs01-bs01-122\u2028Deck',
    format: 'Standard',
    archetype: 'Red',
    updatedAt: '2026-12-07',
    entries: [
      { cardId: f.flameTempestCanonical.id, quantity: 2 },
      { cardId: maliciousIdWithNewlines, quantity: 1 },
    ],
  };

  const injectedText = buildDeckTextString(injectionDeck, [], { mode: 'grouped', catalog });
  const textLines = injectedText.split('\n');
  // Header line must be single-line and sanitized so it never matches recovery directive parsers
  assert.equal(textLines[0].startsWith('// Deck: [UNRESOLVED]'), true);
  assert.equal(
    textLines.filter((l) => l.trim().startsWith('// [RESOLVED]')).length,
    1
  );
  assert.equal(
    textLines.filter((l) => l.trim().startsWith('// [UNRESOLVED]')).length,
    1
  );

  const recoveredInjected = recoverDeckFromTextExport(injectedText, catalog);
  assert.equal(recoveredInjected.name, injectionDeck.name);
  assert.equal(recoveredInjected.format, 'Standard');
  assert.equal(recoveredInjected.summary.resolvedTotalCards, 2);
  assert.equal(recoveredInjected.preservedUnresolvedCount, 1);
  assert.equal(
    recoveredInjected.entries.some(
      (e) => e.cardId === maliciousIdWithNewlines && e.quantity === 1
    ),
    true
  );

  // 3) Finding 4: Defensive deck.format normalization across Share URL v1 & PNG filename helper
  assert.equal(normalizeDeckFormatForExport(undefined), 'Eternal');
  assert.equal(normalizeDeckFormatForExport(''), 'Eternal');
  assert.equal(normalizeDeckFormatForExport('Legacy' as unknown), 'Eternal');
  assert.equal(normalizeDeckFormatForExport('Standard'), 'Standard');

  const malformedFormatDeck = {
    id: 'bad-fmt',
    name: 'Legacy Format Deck',
    format: '' as Deck['format'],
    archetype: 'Red',
    updatedAt: '2026-12-07',
    entries: [{ cardId: f.flameTempestCanonical.id, quantity: 2 }],
  } as Deck;

  const sharePayload = serializeSharedDeckPayload(malformedFormatDeck, [], { catalog });
  assert.equal(sharePayload.v, 1);
  assert.equal(sharePayload.format, 'Eternal');
  const decodedFromBadFmt = decodeSharedDeck(encodeSharedDeck(malformedFormatDeck, [], { catalog }));
  assert.equal(decodedFromBadFmt?.v, 1);
  assert.equal(decodedFromBadFmt?.format, 'Eternal');
  assert.equal(buildDeckImageFilename(malformedFormatDeck), 'legacy-format-deck-eternal-decklist.png');
  assert.equal(
    buildDeckImageFilename({ name: 'Standard List', format: 'Standard' }),
    'standard-list-standard-decklist.png'
  );
  assert.equal(JSON.parse(buildDeckJsonString(malformedFormatDeck, [], { catalog })).deck.format, 'Eternal');
  assert.equal(buildDeckCsvString(malformedFormatDeck, [], { catalog }).includes(',Eternal,'), true);
  assert.equal(buildDeckTextString(malformedFormatDeck, [], { catalog }).includes('[Eternal]'), true);
});

test('Gate 3 Stage 5 Final Hardening: Explicit version validation and canonical duplicate detection via legacy aliases fail closed', () => {
  const f = buildSyntheticFixtures();

  const originalCard = f.flameTempestCanonical;
  const revivalCard = makeSyntheticCard({
    id: 'bsc22-deadly-balance-rv',
    cardNumber: 'BSC22-125',
    setCode: 'BSC22',
    name: 'Deadly Balance',
    jpName: 'デッドリーバランス',
    type: 'Magic',
    color: 'Purple',
    cost: 3,
    isRevival: true,
    formats: ['Eternal'],
  });

  const uniqueCatalog: DeckCardResolutionCatalog = {
    cardsById: {
      [originalCard.id]: originalCard,
      [revivalCard.id]: revivalCard,
    },
    allCards: [originalCard, revivalCard],
    legacyIdAliases: {
      'bs01-122': {
        legacyId: 'bs01-122',
        canonicalCardId: originalCard.id,
        expectedIdentity: {
          cardNumber: originalCard.cardNumber,
          setCode: originalCard.setCode,
          name: originalCard.name,
        },
      },
    },
  };

  // 1) Normal generated exports with valid version=Original and version=Revival round-trip cleanly
  const validExport = buildDeckTextString(
    {
      id: 'stage5-version-roundtrip',
      name: 'Version Roundtrip',
      format: 'Eternal',
      archetype: 'Red/Purple',
      updatedAt: '2026-12-07',
      entries: [
        { cardId: originalCard.id, quantity: 2 },
        { cardId: revivalCard.id, quantity: 1 },
      ],
    },
    [],
    { catalog: uniqueCatalog }
  );
  assert.equal(validExport.includes('cardId=bs01-bs01-122 cardNumber=BS01-122 setCode=BS01 version=Original'), true);
  assert.equal(validExport.includes('cardId=bsc22-deadly-balance-rv cardNumber=BSC22-125 setCode=BSC22 version=Revival'), true);

  const validRecovered = recoverDeckFromTextExport(validExport, uniqueCatalog);
  assert.equal(validRecovered.summary.resolvedTotalCards, 3);
  assert.equal(validRecovered.preservedUnresolvedCount, 0);
  assert.equal(validRecovered.entries.find((e) => e.cardId === originalCard.id)?.quantity, 2);
  assert.equal(validRecovered.entries.find((e) => e.cardId === revivalCard.id)?.quantity, 1);

  const validParsed = parseDecklistText(validExport, uniqueCatalog.allCards!);
  assert.equal(validParsed.totalMatchedCards, 3);
  assert.equal(validParsed.unmatchedLines.length, 0);

  // 2) parseResolvedTextMetadataLine preserves missing/invalid versions as undefined (never silently 'Original')
  assert.equal(
    parseResolvedTextMetadataLine(
      '// [RESOLVED] 2x cardId=bs01-bs01-122 cardNumber=BS01-122 setCode=BS01 name=Flame%20Tempest'
    )?.version,
    undefined
  );
  assert.equal(
    parseResolvedTextMetadataLine(
      '// [RESOLVED] 2x cardId=bs01-bs01-122 cardNumber=BS01-122 setCode=BS01 version=Bogus name=Flame%20Tempest'
    )?.version,
    undefined
  );
  assert.equal(
    parseResolvedTextMetadataLine(
      '// [RESOLVED] 2x cardId=bs01-bs01-122 cardNumber=BS01-122 setCode=BS01 version=Original name=Flame%20Tempest'
    )?.version,
    'Original'
  );
  assert.equal(
    parseResolvedTextMetadataLine(
      '// [RESOLVED] 1x cardId=bsc22-deadly-balance-rv cardNumber=BSC22-125 setCode=BSC22 version=Revival name=Deadly%20Balance'
    )?.version,
    'Revival'
  );

  // 3) Missing version=, bogus version=, and swapped Original/Revival versions all fail closed in BOTH recoverDeckFromTextExport & parseDecklistText
  const adversarialVersionCases = [
    {
      label: 'missing version on Original card',
      text: [
        '// Missing Version [Eternal] (2 cards)',
        '2x Flame Tempest [BS01-122]',
        '// Canonical Recovery Metadata',
        '// [DECK] name=Missing%20Version format=Eternal',
        '// [RESOLVED] 2x cardId=bs01-bs01-122 cardNumber=BS01-122 setCode=BS01 name=Flame%20Tempest',
      ].join('\n'),
      forbiddenId: originalCard.id,
      expectedUnresolved: 2,
    },
    {
      label: 'bogus version on Original card',
      text: [
        '// Bogus Version [Eternal] (2 cards)',
        '2x Flame Tempest [BS01-122]',
        '// Canonical Recovery Metadata',
        '// [DECK] name=Bogus%20Version format=Eternal',
        '// [RESOLVED] 2x cardId=bs01-bs01-122 cardNumber=BS01-122 setCode=BS01 version=Bogus name=Flame%20Tempest',
      ].join('\n'),
      forbiddenId: originalCard.id,
      expectedUnresolved: 2,
    },
    {
      label: 'Revival version supplied for Original card',
      text: [
        '// Wrong Revival [Eternal] (2 cards)',
        '2x Flame Tempest [BS01-122]',
        '// Canonical Recovery Metadata',
        '// [DECK] name=Wrong%20Revival format=Eternal',
        '// [RESOLVED] 2x cardId=bs01-bs01-122 cardNumber=BS01-122 setCode=BS01 version=Revival name=Flame%20Tempest',
      ].join('\n'),
      forbiddenId: originalCard.id,
      expectedUnresolved: 2,
    },
    {
      label: 'Original version supplied for Revival card',
      text: [
        '// Wrong Original [Eternal] (1 cards)',
        '1x Deadly Balance (Revival) [BSC22-125]',
        '// Canonical Recovery Metadata',
        '// [DECK] name=Wrong%20Original format=Eternal',
        '// [RESOLVED] 1x cardId=bsc22-deadly-balance-rv cardNumber=BSC22-125 setCode=BSC22 version=Original name=Deadly%20Balance',
      ].join('\n'),
      forbiddenId: revivalCard.id,
      expectedUnresolved: 1,
    },
  ];

  for (const tc of adversarialVersionCases) {
    const rec = recoverDeckFromTextExport(tc.text, uniqueCatalog);
    assert.equal(rec.summary.resolvedTotalCards, 0, `${tc.label}: should not resolve`);
    assert.equal(rec.preservedUnresolvedCount, tc.expectedUnresolved, `${tc.label}: should preserve as unresolved`);
    assert.equal(rec.entries.some((e) => e.cardId === tc.forbiddenId), false, `${tc.label}: must not resolve to cardId`);

    const parsed = parseDecklistText(tc.text, uniqueCatalog.allCards!);
    assert.equal(parsed.totalMatchedCards, 0, `${tc.label}: parseDecklistText should not match`);
    assert.equal(parsed.unmatchedLines.length, 1, `${tc.label}: parseDecklistText should record unmatched`);
  }

  // 4) Canonical duplicate ID detection across direct IDs and legacy aliases
  const aliasResolvedText = [
    '// Alias Export [Eternal] (2 cards)',
    '2x Flame Tempest [BS01-122]',
    '// Canonical Recovery Metadata',
    '// [DECK] name=Alias%20Export format=Eternal',
    '// [RESOLVED] 2x cardId=bs01-122 cardNumber=BS01-122 setCode=BS01 version=Original name=Flame%20Tempest',
  ].join('\n');

  // Legitimate legacy alias resolving to a unique canonical ID recovers cleanly
  const aliasUniqueRecovered = recoverDeckFromTextExport(aliasResolvedText, uniqueCatalog);
  assert.equal(aliasUniqueRecovered.summary.resolvedTotalCards, 2);
  assert.equal(aliasUniqueRecovered.preservedUnresolvedCount, 0);
  assert.equal(aliasUniqueRecovered.entries.find((e) => e.cardId === originalCard.id)?.quantity, 2);

  // Catalog with duplicate canonical records for originalCard.id
  const duplicateCanonicalCatalog: DeckCardResolutionCatalog = {
    ...uniqueCatalog,
    allCards: [originalCard, { ...originalCard }, revivalCard],
  };

  // Legacy alias resolving to a duplicated canonical ID must fail closed
  const aliasDupRecovered = recoverDeckFromTextExport(aliasResolvedText, duplicateCanonicalCatalog);
  assert.equal(aliasDupRecovered.summary.resolvedTotalCards, 0);
  assert.equal(aliasDupRecovered.preservedUnresolvedCount, 2);
  assert.equal(aliasDupRecovered.entries.some((e) => e.cardId === originalCard.id), false);

  // Direct canonical ID duplicated in catalog still fails closed, while unique revivalCard in same export recovers
  const directDupRecovered = recoverDeckFromTextExport(validExport, duplicateCanonicalCatalog);
  assert.equal(directDupRecovered.summary.resolvedTotalCards, 1);
  assert.equal(directDupRecovered.preservedUnresolvedCount, 2);
  assert.equal(directDupRecovered.entries.find((e) => e.cardId === revivalCard.id)?.quantity, 1);
  assert.equal(directDupRecovered.entries.some((e) => e.cardId === originalCard.id), false);
});

test('Stage 6: source-indexed deck resolution preserves raw occurrence indices and Stage 1-5 contracts', () => {
  const uniqueCard = makeSyntheticCard({
    id: 'bs01-001-drake',
    name: 'Drake Alpha',
    cardNumber: 'BS01-001',
    setCode: 'BS01',
    formats: ['Eternal'],
  });
  const collisionA = makeSyntheticCard({
    id: 'shared-collision-a',
    name: 'Collider A',
    cardNumber: 'BS02-010',
    setCode: 'BS02',
    formats: ['Eternal'],
  });
  const collisionB = makeSyntheticCard({
    id: 'shared-collision-b',
    name: 'Collider B',
    cardNumber: 'BS03-010',
    setCode: 'BS03',
    formats: ['Eternal'],
  });
  const catalog: DeckCardResolutionCatalog = {
    cardsById: {
      [uniqueCard.id]: uniqueCard,
      [collisionA.id]: collisionA,
      [collisionB.id]: collisionB,
    },
    allCards: [uniqueCard, collisionA, collisionB],
    legacyIdAliases: {
      'dangling-alias-id': {
        legacyId: 'dangling-alias-id',
        canonicalCardId: 'missing-target-id',
        expectedIdentity: {
          cardNumber: 'BS99-999',
          setCode: 'BS99',
          name: 'Dangling Target',
        },
      },
    },
    collidingDirectIds: {
      'shared-collision-id': {
        collidingId: 'shared-collision-id',
        canonicalCardId: collisionA.id,
        canonicalIdentity: {
          cardNumber: collisionA.cardNumber,
          setCode: collisionA.setCode,
          name: collisionA.name,
        },
        legacyTargetCardId: collisionB.id,
        legacyIdentity: {
          cardNumber: collisionB.cardNumber,
          setCode: collisionB.setCode,
          name: collisionB.name,
        },
      },
    },
  };

  const entries = [
    null as unknown as DeckEntry,
    { cardId: uniqueCard.id, quantity: 0 },
    { cardId: 'missing-future-id', quantity: 2 },
    { cardId: uniqueCard.id, quantity: 3 },
    { cardId: 'shared-collision-id', quantity: 1 },
    { cardId: '  dangling-alias-id  ', quantity: 2 },
    { cardId: 'missing-future-id', quantity: 1 },
  ];

  // Existing Stage 1-5 helpers remain unchanged
  const legacyResolutions = resolveDeckEntries(entries, catalog);
  const legacySummary = aggregateDeckEntries(entries, catalog);
  assert.equal(legacyResolutions.length, 5);
  assert.equal(legacySummary.resolvedTotalCards, 3);
  assert.equal(legacySummary.unresolvedTotalCards, 5);
  assert.equal(legacySummary.ambiguousTotalCards, 1);

  const indexedResolutions = resolveDeckEntriesWithSourceIndex(entries, catalog);
  assert.deepEqual(
    indexedResolutions.map((r) => r.sourceEntryIndex),
    [2, 3, 4, 5, 6]
  );

  const indexed = aggregateDeckEntriesWithSourceIndex(entries, catalog);
  assert.deepEqual(indexed.summary, legacySummary);
  assert.equal(indexed.indexedAmbiguousEntries.length, 1);
  assert.equal(indexed.indexedAmbiguousEntries[0].sourceEntryIndex, 4);
  assert.equal(indexed.indexedUnresolvedEntries.length, 3);
  assert.deepEqual(
    indexed.indexedUnresolvedEntries.map((u) => u.sourceEntryIndex),
    [2, 5, 6]
  );
  assert.equal(indexed.indexedUnresolvedEntries[1].rawCardId, '  dangling-alias-id  ');
  // Ambiguous entries appear before unresolved entries in indexedPreservedEntries
  assert.deepEqual(
    indexed.indexedPreservedEntries.map((p) => [p.resolution.status, p.sourceEntryIndex]),
    [
      ['ambiguous', 4],
      ['unresolved', 2],
      ['unresolved', 5],
      ['unresolved', 6],
    ]
  );
});

test('Stage 6: removePreservedDeckEntry enforces exact untransformed snapshot verification and occurrence removal', () => {
  const uniqueCard = makeSyntheticCard({
    id: 'bs01-010-wyvern',
    name: 'Wyvern Knight',
    cardNumber: 'BS01-010',
    setCode: 'BS01',
    formats: ['Eternal'],
  });
  const catalog: DeckCardResolutionCatalog = {
    cardsById: { [uniqueCard.id]: uniqueCard },
    allCards: [uniqueCard],
  };

  const baseEntries: DeckEntry[] = [
    { cardId: uniqueCard.id, quantity: 3 },
    { cardId: 'future-card-x', quantity: 2 },
    { cardId: '  future-padded  ', quantity: 1 },
    { cardId: 'future-card-x', quantity: 1 },
  ];
  const snapshot = baseEntries.map((e) => ({ cardId: e.cardId, quantity: e.quantity }));

  // 1) Duplicate raw IDs: removing row index 3 removes ONLY index 3 and leaves row index 1 untouched
  const dupRemoval = removePreservedDeckEntry(
    baseEntries,
    {
      sourceEntryIndex: 3,
      expectedRawCardId: 'future-card-x',
      expectedQuantity: 1,
      expectedEntriesSnapshot: snapshot,
    },
    catalog
  );
  assert.equal(dupRemoval.removed, true);
  assert.equal(dupRemoval.blockedReason, undefined);
  assert.deepEqual(dupRemoval.entries, [
    { cardId: uniqueCard.id, quantity: 3 },
    { cardId: 'future-card-x', quantity: 2 },
    { cardId: '  future-padded  ', quantity: 1 },
  ]);

  // Verify existing applyDeckQtyUpdate(..., -1) preserves Stage 1-5 duplicate decrement behavior
  const legacyDecrement = applyDeckQtyUpdate(baseEntries, 'future-card-x', -1, catalog);
  assert.equal(legacyDecrement.changed, true);
  assert.equal(legacyDecrement.nextQty, 2);

  // 2) Exact untransformed snapshot string equality: trimmed expectedRawCardId ok, but snapshot mismatch rejects
  const paddedSnapshotMismatch = baseEntries.map((e, idx) =>
    idx === 2 ? { cardId: 'future-padded', quantity: e.quantity } : { ...e }
  );
  const resWhitespaceSnapshot = removePreservedDeckEntry(
    baseEntries,
    {
      sourceEntryIndex: 2,
      expectedRawCardId: 'future-padded',
      expectedQuantity: 1,
      expectedEntriesSnapshot: paddedSnapshotMismatch,
    },
    catalog
  );
  assert.equal(resWhitespaceSnapshot.removed, false);
  assert.equal(resWhitespaceSnapshot.blockedReason, 'entry_verification_failed');
  assert.strictEqual(resWhitespaceSnapshot.entries, baseEntries);

  // 3) Exact untransformed Object.is numeric equality BEFORE rounding/sanitization
  const fractionalMismatch = removePreservedDeckEntry(
    baseEntries,
    {
      sourceEntryIndex: 1,
      expectedRawCardId: 'future-card-x',
      expectedQuantity: 2.0001,
      expectedEntriesSnapshot: snapshot,
    },
    catalog
  );
  assert.equal(fractionalMismatch.removed, false);
  assert.equal(fractionalMismatch.blockedReason, 'entry_verification_failed');

  const negZeroEntries: DeckEntry[] = [{ cardId: 'future-zero', quantity: -0 }];
  const negZeroSnapshot = [{ cardId: 'future-zero', quantity: -0 }];
  // -0 vs +0 fails Object.is snapshot equality
  assert.equal(
    removePreservedDeckEntry(
      negZeroEntries,
      {
        sourceEntryIndex: 0,
        expectedRawCardId: 'future-zero',
        expectedQuantity: 0,
        expectedEntriesSnapshot: [{ cardId: 'future-zero', quantity: 0 }],
      },
      catalog
    ).blockedReason,
    'entry_verification_failed'
  );
  // Even when -0 matches snapshot identically via Object.is, Stage 2 positive quantity eligibility fails closed
  assert.equal(
    removePreservedDeckEntry(
      negZeroEntries,
      {
        sourceEntryIndex: 0,
        expectedRawCardId: 'future-zero',
        expectedQuantity: -0,
        expectedEntriesSnapshot: negZeroSnapshot,
      },
      catalog
    ).blockedReason,
    'entry_verification_failed'
  );

  // 4) Stale length, reordered entries, invalid indices, target mismatch, and resolved target fail closed
  const reorderedSnapshot = [snapshot[0], snapshot[3], snapshot[2], snapshot[1]];
  const failureCases: Array<[string, DeckEntry[], Parameters<typeof removePreservedDeckEntry>[1]]> = [
    [
      'reordered snapshot',
      baseEntries,
      {
        sourceEntryIndex: 1,
        expectedRawCardId: 'future-card-x',
        expectedQuantity: 2,
        expectedEntriesSnapshot: reorderedSnapshot,
      },
    ],
    [
      'stale shorter snapshot',
      baseEntries,
      {
        sourceEntryIndex: 1,
        expectedRawCardId: 'future-card-x',
        expectedQuantity: 2,
        expectedEntriesSnapshot: snapshot.slice(0, 3),
      },
    ],
    [
      'negative index',
      baseEntries,
      {
        sourceEntryIndex: -1,
        expectedRawCardId: 'future-card-x',
        expectedQuantity: 2,
        expectedEntriesSnapshot: snapshot,
      },
    ],
    [
      'non-integer index',
      baseEntries,
      {
        sourceEntryIndex: 1.5,
        expectedRawCardId: 'future-card-x',
        expectedQuantity: 2,
        expectedEntriesSnapshot: snapshot,
      },
    ],
    [
      'out-of-bounds index',
      baseEntries,
      {
        sourceEntryIndex: 99,
        expectedRawCardId: 'future-card-x',
        expectedQuantity: 2,
        expectedEntriesSnapshot: snapshot,
      },
    ],
    [
      'mismatched expectedRawCardId',
      baseEntries,
      {
        sourceEntryIndex: 1,
        expectedRawCardId: 'other-card',
        expectedQuantity: 2,
        expectedEntriesSnapshot: snapshot,
      },
    ],
    [
      'target resolves as valid catalog card',
      baseEntries,
      {
        sourceEntryIndex: 0,
        expectedRawCardId: uniqueCard.id,
        expectedQuantity: 3,
        expectedEntriesSnapshot: snapshot,
      },
    ],
    [
      'zero quantity target even when matching snapshot',
      [{ cardId: 'future-zero', quantity: 0 }],
      {
        sourceEntryIndex: 0,
        expectedRawCardId: 'future-zero',
        expectedQuantity: 0,
        expectedEntriesSnapshot: [{ cardId: 'future-zero', quantity: 0 }],
      },
    ],
    [
      'NaN quantity target even when matching snapshot',
      [{ cardId: 'future-nan', quantity: Number.NaN }],
      {
        sourceEntryIndex: 0,
        expectedRawCardId: 'future-nan',
        expectedQuantity: Number.NaN,
        expectedEntriesSnapshot: [{ cardId: 'future-nan', quantity: Number.NaN }],
      },
    ],
  ];

  for (const [label, targetEntries, target] of failureCases) {
    const out = removePreservedDeckEntry(targetEntries, target, catalog);
    assert.equal(out.removed, false, `${label}: removed must be false`);
    assert.equal(out.blockedReason, 'entry_verification_failed', `${label}: must fail closed`);
    assert.strictEqual(out.entries, targetEntries, `${label}: must leave entries unchanged`);
  }
});

test('Stage 6: resolveAmbiguousDeckEntryWithOutcome & applyResolveAmbiguousEntryToDecks cover caps, overflow, and blocks', () => {
  const normalCard = makeSyntheticCard({
    id: 'bs01-020-saber',
    name: 'Saber Fang',
    cardNumber: 'BS01-020',
    setCode: 'BS01',
    formats: ['Standard', 'Eternal'],
    restriction: 'Unlimited',
  });
  const limitedOne = makeSyntheticCard({
    id: 'bs01-099-limited',
    name: 'Chrono Sigil',
    cardNumber: 'BS01-099',
    setCode: 'BS01',
    formats: ['Eternal'],
    restriction: 'Restricted <1>',
  });
  const bannedCard = makeSyntheticCard({
    id: 'bs01-100-banned',
    name: 'Forbidden Core',
    cardNumber: 'BS01-100',
    setCode: 'BS01',
    formats: ['Eternal'],
    restriction: 'Banned',
  });
  const tokenCard = makeSyntheticCard({
    id: 'sd01-token-soldier',
    name: 'Pawn Token',
    cardNumber: 'TK01',
    setCode: 'TOKENS',
    type: 'Spirit',
    subtypeLabel: 'Token',
    isToken: true,
    formats: ['Standard', 'Eternal'],
  });
  const collidingCanonA = makeSyntheticCard({
    id: 'dup-canon',
    name: 'Dup Canon A',
    cardNumber: 'BS05-001',
    setCode: 'BS05',
    formats: ['Eternal'],
  });
  const collidingCanonB = makeSyntheticCard({
    id: 'dup-canon-b',
    name: 'Dup Canon B',
    cardNumber: 'BS06-001',
    setCode: 'BS06',
    formats: ['Eternal'],
  });

  const catalog: DeckCardResolutionCatalog = {
    cardsById: {
      [normalCard.id]: normalCard,
      [limitedOne.id]: limitedOne,
      [bannedCard.id]: bannedCard,
      [tokenCard.id]: tokenCard,
      [collidingCanonA.id]: collidingCanonA,
      [collidingCanonB.id]: collidingCanonB,
    },
    allCards: [normalCard, limitedOne, bannedCard, tokenCard, collidingCanonA, collidingCanonB],
    legacyIdAliases: {
      'dangling-chosen': {
        legacyId: 'dangling-chosen',
        canonicalCardId: 'non-existent-card',
        expectedIdentity: {
          cardNumber: 'BS99-001',
          setCode: 'BS99',
          name: 'Non Existent',
        },
      },
    },
    collidingDirectIds: {
      'dup-canon': {
        collidingId: 'dup-canon',
        canonicalCardId: collidingCanonA.id,
        canonicalIdentity: {
          cardNumber: collidingCanonA.cardNumber,
          setCode: collidingCanonA.setCode,
          name: collidingCanonA.name,
        },
        legacyTargetCardId: collidingCanonB.id,
        legacyIdentity: {
          cardNumber: collidingCanonB.cardNumber,
          setCode: collidingCanonB.setCode,
          name: collidingCanonB.name,
        },
      },
    },
  };

  // 1) Full retention outcome
  const fullOut = resolveAmbiguousDeckEntryWithOutcome(
    [{ cardId: 'ambig-saber', quantity: 2 }],
    'ambig-saber',
    normalCard.id,
    catalog
  );
  assert.equal(fullOut.outcome, 'full');
  assert.equal(fullOut.requestedQty, 2);
  assert.equal(fullOut.retainedAdded, 2);
  assert.equal(fullOut.discardedQty, 0);
  assert.equal(fullOut.message.includes('Resolved 2 copies as Saber Fang (2/3)'), true);

  // 2) Partial cap retention outcome (2 existing + 3 ambiguous -> 3/3 max, +1 added, 2 discarded)
  const partialOut = resolveAmbiguousDeckEntryWithOutcome(
    [
      { cardId: normalCard.id, quantity: 2 },
      { cardId: 'ambig-saber', quantity: 3 },
    ],
    'ambig-saber',
    normalCard.id,
    catalog
  );
  assert.equal(partialOut.outcome, 'partial_cap');
  assert.equal(partialOut.requestedQty, 3);
  assert.equal(partialOut.retainedAdded, 1);
  assert.equal(partialOut.discardedQty, 2);
  assert.equal(partialOut.message.includes('Added 1 copy of Saber Fang (3/3)'), true);
  assert.equal(partialOut.message.includes('2 excess copies discarded'), true);

  // 3) Already at cap outcome (1 existing Limited <1> + 2 ambiguous -> 0 added, 2 excess cleared)
  const atCapOut = resolveAmbiguousDeckEntryWithOutcome(
    [
      { cardId: limitedOne.id, quantity: 1 },
      { cardId: 'ambig-limited', quantity: 2 },
    ],
    'ambig-limited',
    limitedOne.id,
    catalog
  );
  assert.equal(atCapOut.outcome, 'already_at_cap');
  assert.equal(atCapOut.requestedQty, 2);
  assert.equal(atCapOut.retainedAdded, 0);
  assert.equal(atCapOut.discardedQty, 2);
  assert.equal(atCapOut.message.includes('0 additional copies added'), true);
  assert.equal(atCapOut.message.includes('2 excess duplicate copies cleared'), true);

  // 4) Blocked outcomes + unchanged_failed + unknown blockedReason fallback
  const blockedToken = resolveAmbiguousDeckEntryWithOutcome(
    [{ cardId: 'ambig-tok', quantity: 1 }],
    'ambig-tok',
    tokenCard.id,
    catalog
  );
  assert.equal(blockedToken.outcome, 'blocked');
  assert.equal(blockedToken.blockedReason, 'token');
  assert.equal(blockedToken.message.includes('Token card'), true);

  const blockedBanned = resolveAmbiguousDeckEntryWithOutcome(
    [{ cardId: 'ambig-ban', quantity: 1 }],
    'ambig-ban',
    bannedCard.id,
    catalog
  );
  assert.equal(blockedBanned.outcome, 'blocked');
  assert.equal(blockedBanned.blockedReason, 'banned');
  assert.equal(blockedBanned.message.includes('Banned'), true);

  const blockedUnresolved = resolveAmbiguousDeckEntryWithOutcome(
    [{ cardId: 'ambig-miss', quantity: 1 }],
    'ambig-miss',
    'dangling-chosen',
    catalog
  );
  assert.equal(blockedUnresolved.outcome, 'blocked');
  assert.equal(blockedUnresolved.blockedReason, 'unresolved');
  assert.equal(blockedUnresolved.message.includes('original preserved entry kept unchanged'), true);

  const blockedCollision = resolveAmbiguousDeckEntryWithOutcome(
    [{ cardId: 'ambig-col', quantity: 1 }],
    'ambig-col',
    'dup-canon',
    catalog
  );
  assert.equal(blockedCollision.outcome, 'blocked');
  assert.equal(blockedCollision.blockedReason, 'ambiguous');

  const unchangedZero = resolveAmbiguousDeckEntryWithOutcome(
    [{ cardId: 'ambig-missing-row', quantity: 1 }],
    'not-in-deck',
    normalCard.id,
    catalog
  );
  assert.equal(unchangedZero.outcome, 'unchanged_failed');
  assert.equal(unchangedZero.changed, false);
  assert.equal(unchangedZero.message.includes('original preserved entry kept unchanged'), true);

  assert.equal(
    formatBlockedPreservedDeckMessage({ blockedReason: 'invalid_card_id' }).includes('invalid or empty'),
    true
  );
  assert.equal(
    formatBlockedPreservedDeckMessage({ blockedReason: 'future_reason_xyz' }).includes('kept unchanged'),
    true
  );

  // 5) Pure multi-deck wrappers preserve sibling decks and block stale targets
  const initialDecks: Deck[] = [
    {
      id: 'd1',
      name: 'Deck One',
      format: 'Eternal',
      archetype: 'Red',
      updatedAt: '2026-12-01',
      entries: [{ cardId: 'ambig-saber', quantity: 2 }],
    },
    {
      id: 'd2',
      name: 'Deck Two',
      format: 'Eternal',
      archetype: 'Blue',
      updatedAt: '2026-12-01',
      entries: [{ cardId: 'future-x', quantity: 1 }],
    },
  ];
  const resolvedDecks = applyResolveAmbiguousEntryToDecks(
    initialDecks,
    'd1',
    'ambig-saber',
    normalCard.id,
    catalog,
    '2026-12-09'
  );
  assert.equal(resolvedDecks.result.outcome, 'full');
  assert.deepEqual(resolvedDecks.decks[0].entries, [{ cardId: normalCard.id, quantity: 2 }]);
  assert.strictEqual(resolvedDecks.decks[1], initialDecks[1]);

  const staleRemoval = applyRemovePreservedEntryToDecks(
    initialDecks,
    'd2',
    {
      sourceEntryIndex: 0,
      expectedRawCardId: 'future-x',
      expectedQuantity: 99,
      expectedEntriesSnapshot: [{ cardId: 'future-x', quantity: 1 }],
    },
    catalog
  );
  assert.equal(staleRemoval.result.removed, false);
  assert.equal(staleRemoval.result.blockedReason, 'entry_verification_failed');
  assert.strictEqual(staleRemoval.decks, initialDecks);
});

test('Stage 6: DeckBuilderView unified preserved UX & legality status accuracy reject false Legal statuses', () => {
  // 1) Pure legality status matrix checks
  assert.deepEqual(
    getDeckLegalityStatusInfo({
      activeFormat: 'Standard',
      resolvedTotalCards: 40,
      preservedTotalCards: 0,
      hasViolations: true,
      unverifiedFormatCount: 0,
    }),
    { label: 'Format / Copy Violation', tone: 'violation' }
  );
  assert.deepEqual(
    getDeckLegalityStatusInfo({
      activeFormat: 'Standard',
      resolvedTotalCards: 38,
      preservedTotalCards: 2,
      hasViolations: false,
      unverifiedFormatCount: 0,
    }),
    { label: 'Need 2 more', tone: 'incomplete' }
  );
  assert.deepEqual(
    getDeckLegalityStatusInfo({
      activeFormat: 'Standard',
      resolvedTotalCards: 40,
      preservedTotalCards: 1,
      hasViolations: false,
      unverifiedFormatCount: 0,
    }),
    { label: 'Needs review (unresolved/ambiguous)', tone: 'review' }
  );
  assert.deepEqual(
    getDeckLegalityStatusInfo({
      activeFormat: 'Eternal',
      resolvedTotalCards: 40,
      preservedTotalCards: 0,
      hasViolations: false,
      unverifiedFormatCount: 2,
    }),
    { label: 'Legality unverified (ETN)', tone: 'unverified' }
  );
  assert.deepEqual(
    getDeckLegalityStatusInfo({
      activeFormat: 'Standard',
      resolvedTotalCards: 40,
      preservedTotalCards: 0,
      hasViolations: false,
      unverifiedFormatCount: 0,
    }),
    { label: 'Legal (STD)', tone: 'legal' }
  );

  // 2) Render checks for 0 resolved + preserved, 38 resolved + 2 preserved, 40 resolved + 1 preserved, and 40 resolved legal
  const fillerCards = Array.from({ length: 14 }, (_, idx) =>
    makeSyntheticCard({
      id: `std-card-${idx + 1}`,
      name: `Standard Fighter ${idx + 1}`,
      cardNumber: `BS70-${String(idx + 1).padStart(3, '0')}`,
      setCode: 'BS70',
      formats: ['Standard', 'Eternal'],
      })
  );
  const ambigA = makeSyntheticCard({
    id: 'ambig-canon-alpha',
    name: 'Ambiguous Alpha',
    cardNumber: 'BS70-090',
    setCode: 'BS70',
    formats: ['Standard', 'Eternal'],
  });
  const ambigB = makeSyntheticCard({
    id: 'ambig-legacy-beta',
    name: 'Ambiguous Beta (ETN)',
    cardNumber: 'BS10-090',
    setCode: 'BS10',
    formats: ['Eternal'],
    restriction: 'Restricted <1>',
  });

  const catalog: DeckCardResolutionCatalog = {
    cardsById: {
      ...Object.fromEntries(fillerCards.map((c) => [c.id, c])),
      [ambigA.id]: ambigA,
      [ambigB.id]: ambigB,
    },
    allCards: [...fillerCards, ambigA, ambigB],
    collidingDirectIds: {
      'ambig-colliding-id': {
        collidingId: 'ambig-colliding-id',
        canonicalCardId: ambigA.id,
        canonicalIdentity: {
          cardNumber: ambigA.cardNumber,
          setCode: ambigA.setCode,
          name: ambigA.name,
        },
        legacyTargetCardId: ambigB.id,
        legacyIdentity: {
          cardNumber: ambigB.cardNumber,
          setCode: ambigB.setCode,
          name: ambigB.name,
        },
      },
    },
  };

  const renderDeck = (entries: DeckEntry[]) => {
    const deck: Deck = {
      id: 'stage6-ui-deck',
      name: 'Stage 6 UI Test',
      format: 'Standard',
      archetype: 'Red',
      updatedAt: '2026-12-09',
      entries,
    };
    return renderToStaticMarkup(
      React.createElement(DeckBuilderView, {
        decks: [deck],
        activeDeckId: deck.id,
        cardsById: catalog.cardsById,
        allCards: catalog.allCards,
        resolutionCatalog: catalog,
        onSelectDeck: () => {},
        onCreateDeck: () => {},
        onChangeDeckFormat: () => {},
        onRemoveIllegalCards: () => {},
        onDeleteDeck: () => {},
        onUpdateCardQty: () => {},
        onResolveAmbiguousEntry: () => {},
        onRemovePreservedEntry: () => {},
        onImportDeckEntries: () => {},
        onInspectCard: () => {},
        onBrowseCatalog: () => {},
      })
    );
  };

  // Case A: 0 resolved + 40 unresolved (rendered in unified preserved section, status Need 40 more)
  const htmlZeroResolved = renderDeck([{ cardId: 'missing-stage6-card', quantity: 40 }]);
  assert.equal(htmlZeroResolved.includes('Need 40 more'), true);
  assert.equal(htmlZeroResolved.includes('Legal (STD)'), false);
  assert.equal(htmlZeroResolved.includes('40 saved cards preserved while catalog entries remain unresolved or ambiguous.'), true);
  assert.equal(htmlZeroResolved.includes('Row #1'), true);
  assert.equal(htmlZeroResolved.includes('Unresolved · Missing from Catalog'), true);

  // Case B: 38 resolved + 2 ambiguous (sum raw = 40, must report Need 2 more AND render candidate Use Card buttons)
  const thirtyEightEntries: DeckEntry[] = [
    ...fillerCards.slice(0, 12).map((c) => ({ cardId: c.id, quantity: 3 })),
    { cardId: fillerCards[12].id, quantity: 2 },
    { cardId: 'ambig-colliding-id', quantity: 2 },
  ];
  const html38Plus2 = renderDeck(thirtyEightEntries);
  assert.equal(html38Plus2.includes('Need 2 more'), true);
  assert.equal(html38Plus2.includes('Legal (STD)'), false);
  assert.equal(html38Plus2.includes('2 saved cards preserved while catalog entries remain unresolved or ambiguous.'), true);
  assert.equal(html38Plus2.includes('Ambiguous · ID Collision (2 candidates)'), true);
  assert.equal(html38Plus2.includes('Ambiguous Alpha'), true);
  assert.equal(html38Plus2.includes('BS70-090 · BS70'), true);
  assert.equal(html38Plus2.includes('Ambiguous Beta (ETN)'), true);
  assert.equal(html38Plus2.includes('Restricted &lt;1&gt;'), true);
  assert.equal(html38Plus2.includes('ETN Only'), true);
  assert.equal(html38Plus2.includes('Use Card'), true);

  // Case C: 40 resolved + 1 unresolved (must report Needs review, NEVER Legal)
  const fortyPlusOne = renderDeck([
    ...fillerCards.slice(0, 13).map((c) => ({ cardId: c.id, quantity: 3 })),
    { cardId: fillerCards[13].id, quantity: 1 },
    { cardId: 'future-extra-entry', quantity: 1 },
  ]);
  assert.equal(fortyPlusOne.includes('Needs review (unresolved/ambiguous)'), true);
  assert.equal(fortyPlusOne.includes('Legal (STD)'), false);

  // Case D: 40 resolved + 0 preserved -> Legal (STD)
  const fortyClean = renderDeck([
    ...fillerCards.slice(0, 13).map((c) => ({ cardId: c.id, quantity: 3 })),
    { cardId: fillerCards[13].id, quantity: 1 },
  ]);
  assert.equal(fortyClean.includes('Legal (STD)'), true);

  // Verify SharedDeckModal in src/App.tsx remains non-blocking via explicit UI state & actions
  const appSource = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
  assert.equal(appSource.includes('pendingSharedDeck && sharedDeckResolution'), true);
  assert.equal(appSource.includes('Dismiss'), true);
});

// ============================================================================
// STAGE 7 TESTS — Full-Fidelity UI Deck Recovery & Duplicate-Number Disambiguation
// ============================================================================

test('Stage 7A: UTF-8 BOM stripping and strict format detection without plain-text fallback', () => {
  const cardAlpha = makeSyntheticCard({
    id: 'bs70-alpha',
    cardNumber: 'BS70-001',
    setCode: 'BS70',
    setName: 'BS70 Test',
    name: 'Dragon, Crimson',
    formats: ['Standard', 'Eternal'],
    blockIcon: 'A',
  });
  const cardBeta = makeSyntheticCard({
    id: 'bs01-beta',
    cardNumber: 'BS01-012',
    setCode: 'BS01',
    setName: 'BS01 Test',
    name: 'Knight, Silver',
    formats: ['Eternal'],
  });
  const catalog = buildDeckResolutionCatalog({
    cardsById: {
      [cardAlpha.id]: cardAlpha,
      [cardBeta.id]: cardBeta,
    },
    allCards: [cardAlpha, cardBeta],
  });

  // stripUtf8Bom removes only leading U+FEFF
  assert.equal(stripUtf8Bom('\uFEFF{"cards":[]}'), '{"cards":[]}');
  assert.equal(stripUtf8Bom('{"cards":[]}'), '{"cards":[]}');

  // 1. Empty / whitespace-only
  const emptyInspect = inspectDeckRecoveryInput('  \uFEFF \n\t ', catalog);
  assert.equal(emptyInspect.format, 'empty');
  assert.equal(emptyInspect.error, undefined);

  // 2. BOM-prefixed JSON backup restores metadata & entries
  const sourceDeck: Deck = {
    id: 'deck-src-7a',
    name: 'Stage 7A JSON Deck',
    format: 'Standard',
    archetype: 'Red Dragon Control',
    updatedAt: '2026-12-09',
    entries: [
      { cardId: cardAlpha.id, quantity: 3 },
      { cardId: 'missing-stage7a-id', quantity: 2 },
    ],
  };
  const summary = aggregateDeckEntries(sourceDeck.entries, catalog);
  const resolvedExport = summary.rows.map((r) => ({
    quantity: r.quantity,
    card: r.card,
  }));
  const jsonBackup = buildDeckJsonString(sourceDeck, resolvedExport, { summary });
  const bomJsonInspect = inspectDeckRecoveryInput(`\uFEFF  ${jsonBackup}`, catalog, {
    filename: 'backup.json',
  });
  assert.equal(bomJsonInspect.format, 'json');
  assert.equal(bomJsonInspect.error, undefined);
  assert.equal(bomJsonInspect.recoveredDeck?.name, 'Stage 7A JSON Deck');
  assert.equal(bomJsonInspect.recoveredDeck?.format, 'Standard');
  assert.equal(bomJsonInspect.recoveredDeck?.archetype, 'Red Dragon Control');
  assert.equal(bomJsonInspect.recoveredDeck?.entries.length, 2);
  assert.equal(bomJsonInspect.recoveredDeck?.preservedUnresolvedCount, 2);

  // Strict JSON error gates: MUST NOT fall back to plain-text parsing
  const jsonErrorCases: Array<{ input: string; filename?: string; label: string }> = [
    { input: '{bad json', label: 'malformed JSON object' },
    { input: '\uFEFF[{"cardId":"bs70-alpha","quantity":3}]', label: 'top-level JSON array' },
    { input: '"just a string"', filename: 'deck.json', label: 'JSON primitive string' },
    { input: '42', filename: 'deck.json', label: 'JSON primitive number' },
    { input: 'null', filename: 'deck.json', label: 'JSON primitive null' },
    { input: 'true', filename: 'deck.json', label: 'JSON primitive boolean' },
    { input: '\uFEFF{"deck":{"name":"No Cards"}}', label: 'JSON object missing cards array' },
    { input: 'not-json 3x BS70-001', filename: 'broken.json', label: '.json upload with plain text' },
    { input: '// [RESOLVED] 3x cardId=bs70-alpha', filename: 'looks-annotated.json', label: '.json file must stay strict JSON' },
  ];
  for (const tc of jsonErrorCases) {
    const res = inspectDeckRecoveryInput(tc.input, catalog, { filename: tc.filename });
    assert.equal(res.format, 'json', `Expected json classification for ${tc.label}`);
    assert.equal(Boolean(res.error && res.error.length > 0), true, `Expected error for ${tc.label}`);
    assert.equal(res.textImportPreview, undefined, `Must never fall back to plain text for ${tc.label}`);
  }

  // 3. BOM-prefixed CSV backup restores cleanly
  const csvBackup = buildDeckCsvString(sourceDeck, resolvedExport, { summary });
  const bomCsvInspect = inspectDeckRecoveryInput(`\uFEFF${csvBackup}`, catalog, {
    filename: 'backup.csv',
  });
  assert.equal(bomCsvInspect.format, 'csv');
  assert.equal(bomCsvInspect.error, undefined);
  assert.equal(bomCsvInspect.recoveredDeck?.name, 'Stage 7A JSON Deck');
  assert.equal(bomCsvInspect.recoveredDeck?.format, 'Standard');
  assert.equal(bomCsvInspect.recoveredDeck?.archetype, 'Standard Build');
  assert.equal(bomCsvInspect.recoveredDeck?.entries.length, 2);

  // Strict CSV error gates: missing Quantity, missing Card ID, malformed quoting — NEVER fall back to plain text
  const csvMissingCardId = 'Deck Name,Format,Quantity,Card Name\nMy Deck,Eternal,3,Dragon\n';
  const csvMissingQty = 'Deck Name,Format,Card ID,Card Name\nMy Deck,Eternal,bs70-alpha,Dragon\n';
  const csvMalformedQuote = 'Quantity,Card ID\n3,"unterminated quote\n';
  const csvStrayQuote = 'Quantity,Card ID\n3,bad"quote\n';
  const csvAfterCloseQuote = 'Quantity,Card ID\n3,"quoted"extra\n';

  for (const [label, input, filename] of [
    ['missing Card ID header', csvMissingCardId, undefined],
    ['missing Quantity header', csvMissingQty, undefined],
    ['.csv missing required columns', 'Name,Count\nDragon,3\n', 'wrong.csv'],
    ['unterminated quote', csvMalformedQuote, 'bad1.csv'],
    ['stray quote in unquoted cell', csvStrayQuote, 'bad2.csv'],
    ['char after closing quote', csvAfterCloseQuote, 'bad3.csv'],
  ] as const) {
    const res = inspectDeckRecoveryInput(input, catalog, { filename });
    assert.equal(res.format, 'csv', `Expected csv classification for ${label}`);
    assert.equal(Boolean(res.error && res.error.length > 0), true, `Expected error for ${label}`);
    assert.equal(res.textImportPreview, undefined, `Must never fall back to plain text for ${label}`);
  }

  // 4. BOM-prefixed Stage 5 annotated text export
  const textBackup = buildDeckTextString(sourceDeck, resolvedExport, { summary, mode: 'grouped' });
  const bomAnnotatedInspect = inspectDeckRecoveryInput(`\uFEFF${textBackup}`, catalog);
  assert.equal(bomAnnotatedInspect.format, 'annotated-text');
  assert.equal(bomAnnotatedInspect.error, undefined);
  assert.equal(bomAnnotatedInspect.recoveredDeck?.name, 'Stage 7A JSON Deck');
  assert.equal(bomAnnotatedInspect.recoveredDeck?.format, 'Standard');
  assert.equal(bomAnnotatedInspect.recoveredDeck?.entries.length, 2);

  // 5. BOM-prefixed plain text with comma inside card name must NOT falsely trigger CSV
  const plainCommaInspect = inspectDeckRecoveryInput(
    `\uFEFF3x Dragon, Crimson [BS70-001]\n2x Knight, Silver [BS01-012]`,
    catalog
  );
  assert.equal(plainCommaInspect.format, 'plain-text');
  assert.equal(plainCommaInspect.error, undefined);
  assert.equal(plainCommaInspect.textImportPreview?.totalMatchedCards, 5);
});

test('Stage 7A/7B: Stage 5 annotated tamper guard & lossless recovery across new, replace, and merge beyond Firestore limits', () => {
  const catalogCards = Array.from({ length: 115 }, (_, idx) =>
    makeSyntheticCard({
      id: `bulk-card-${String(idx + 1).padStart(3, '0')}`,
      cardNumber: `BS71-${String(idx + 1).padStart(3, '0')}`,
      setCode: 'BS71',
      setName: 'BS71 Bulk Set',
      name: `Bulk Spirit ${idx + 1}`,
      formats: ['Eternal'],
    })
  );
  const collidingA = makeSyntheticCard({
    id: 'stage7-colliding-a',
    cardNumber: 'BS72-001',
    setCode: 'BS72',
    name: 'Colliding Alpha',
  });
  const collidingB = makeSyntheticCard({
    id: 'stage7-colliding-b',
    cardNumber: 'BS72-002',
    setCode: 'BS72',
    name: 'Colliding Beta',
  });
  const catalog: DeckCardResolutionCatalog = {
    cardsById: {
      ...Object.fromEntries(catalogCards.map((c) => [c.id, c])),
      [collidingA.id]: collidingA,
      [collidingB.id]: collidingB,
    },
    allCards: [...catalogCards, collidingA, collidingB],
    collidingDirectIds: {
      'stage7-colliding': {
        collidingId: 'stage7-colliding',
        canonicalCardId: collidingA.id,
        canonicalIdentity: {
          cardNumber: collidingA.cardNumber,
          setCode: collidingA.setCode,
          name: collidingA.name,
        },
        legacyTargetCardId: collidingB.id,
        legacyIdentity: {
          cardNumber: collidingB.cardNumber,
          setCode: collidingB.setCode,
          name: collidingB.name,
        },
      },
    },
  };

  // Tampered Stage 5 // [RESOLVED] cardNumber/setCode produces deterministic unverified:<slug>-<hash>
  const tamperedText = [
    '// [DECK] name=Tampered%20Test format=Eternal',
    '// [RESOLVED] 3x cardId=bulk-card-001 cardNumber=BS99-999 setCode=BS99 version=Original name=Wrong%20Card',
    '// [AMBIGUOUS] 2x cardId=stage7-colliding (candidates: stage7-colliding-a, stage7-colliding-b)',
    '// [UNRESOLVED] 1x cardId=future-card-xyz',
  ].join('\n');

  const tamperedInspection = inspectDeckRecoveryInput(tamperedText, catalog);
  assert.equal(tamperedInspection.format, 'annotated-text');
  assert.equal(tamperedInspection.error, undefined);
  const tamperedDeck = tamperedInspection.recoveredDeck!;
  assert.equal(tamperedDeck.name, 'Tampered Test');
  assert.equal(tamperedDeck.entries.length, 3);
  assert.equal(tamperedDeck.entries[0].cardId.startsWith('unverified:'), true);
  assert.equal(tamperedDeck.entries[1].cardId, 'stage7-colliding');
  assert.equal(tamperedDeck.entries[2].cardId, 'future-card-xyz');
  assert.equal(tamperedDeck.preservedAmbiguousCount, 2);
  assert.equal(tamperedDeck.preservedUnresolvedCount, 4);

  // Deterministic check on second parse
  const tamperedRepeat = recoverDeckFromTextExport(tamperedText, catalog);
  assert.equal(tamperedRepeat.entries[0].cardId, tamperedDeck.entries[0].cardId);

  // Lossless beyond Firestore limits: >100 entries, >128 char raw cardId, quantity > 20
  const longUnresolvedId = `raw-unresolved-${'x'.repeat(145)}`; // 160 chars (> 128)
  assert.equal(longUnresolvedId.length > 128, true);

  const oversizedJson = JSON.stringify({
    version: 1,
    deck: {
      name: 'Lossless Local Backup',
      format: 'Standard',
      archetype: 'Custom Preserved Archetype',
      category: 'Tournament',
      folderId: 'folder-ignored-locally',
    },
    cards: catalogCards.map((c) => ({ cardId: c.id, quantity: 2 })), // 115 rows (> 100)
    ambiguousEntries: [{ rawCardId: 'stage7-colliding', quantity: 25 }], // qty > 20
    unresolvedEntries: [{ rawCardId: longUnresolvedId, quantity: 30 }], // qty > 20 & id > 128
  });

  const inspectedJson = inspectDeckRecoveryInput(oversizedJson, catalog);
  assert.equal(inspectedJson.format, 'json');
  assert.equal(inspectedJson.error, undefined);
  const recovered = inspectedJson.recoveredDeck!;
  assert.equal(recovered.name, 'Lossless Local Backup');
  assert.equal(recovered.format, 'Standard');
  assert.equal(recovered.archetype, 'Custom Preserved Archetype');
  assert.equal('category' in recovered, false);
  assert.equal('folderId' in recovered, false);
  assert.equal(recovered.entries.length, 117);
  assert.equal(
    recovered.entries.some((e) => e.cardId === longUnresolvedId && e.quantity === 30),
    true
  );
  assert.equal(
    recovered.entries.some((e) => e.cardId === 'stage7-colliding' && e.quantity === 25),
    true
  );

  // buildLocalRecoveredDeckEntries: new & replace modes keep every entry verbatim without Firestore caps
  const localNew = buildLocalRecoveredDeckEntries({
    recoveredEntries: recovered.entries,
    existingEntries: [{ cardId: 'bulk-card-001', quantity: 3 }],
    mode: 'new',
    catalog,
  });
  assert.equal(localNew.entries.length, 117);
  assert.equal(localNew.cappedCards.length, 0);
  assert.equal(localNew.entries.find((e) => e.cardId === longUnresolvedId)?.quantity, 30);

  const localReplace = buildLocalRecoveredDeckEntries({
    recoveredEntries: recovered.entries,
    existingEntries: [{ cardId: 'existing-only', quantity: 1 }],
    mode: 'replace',
    catalog,
  });
  assert.equal(localReplace.entries.length, 117);

  // Merge mode combines resolved cards under copy caps while preserving ALL existing & incoming unresolved/ambiguous verbatim
  const existingUnresolvedLong = `existing-raw-${'y'.repeat(140)}`;
  const localMerge = buildLocalRecoveredDeckEntries({
    recoveredEntries: recovered.entries,
    existingEntries: [
      { cardId: 'bulk-card-001', quantity: 2 },
      { cardId: existingUnresolvedLong, quantity: 22 },
    ],
    mode: 'merge',
    catalog,
  });
  // Existing bulk-card-001 (2) + incoming (2) caps at 3 for Standard/Eternal 3-copy limit
  assert.equal(localMerge.entries.find((e) => e.cardId === 'bulk-card-001')?.quantity, 3);
  assert.equal(localMerge.cappedCards.includes('Bulk Spirit 1'), true);
  // Both >128 char unresolved entries (>20 qty) and >100 total rows survive merge verbatim
  assert.equal(localMerge.entries.length, 118);
  assert.equal(localMerge.entries.find((e) => e.cardId === existingUnresolvedLong)?.quantity, 22);
  assert.equal(localMerge.entries.find((e) => e.cardId === longUnresolvedId)?.quantity, 30);
  assert.equal(localMerge.entries.find((e) => e.cardId === 'stage7-colliding')?.quantity, 25);
});

test('Stage 7B: File validation (2 MB cap, extension, unreadable error) & format mismatch SSR warnings', async () => {
  // File validation boundary checks
  assert.equal(validateDeckImportFile({ name: 'exact.json', size: MAX_DECK_IMPORT_FILE_BYTES }), null);
  const tooLargeErr = validateDeckImportFile({
    name: 'huge.json',
    size: MAX_DECK_IMPORT_FILE_BYTES + 1,
  });
  assert.equal(Boolean(tooLargeErr && tooLargeErr.includes('2 MB')), true);

  const badExtErr = validateDeckImportFile({ name: 'deck.pdf', size: 512 });
  assert.equal(Boolean(badExtErr && badExtErr.includes('.json, .csv, or .txt')), true);

  const emptyFileErr = validateDeckImportFile({ name: 'empty.csv', size: 0 });
  assert.equal(Boolean(emptyFileErr && emptyFileErr.includes('empty')), true);

  const unreadableResult = await readAndValidateDeckImportFile({
    name: 'locked.json',
    size: 120,
    text: async () => {
      throw new Error('EACCES');
    },
  });
  assert.equal(
    Boolean(unreadableResult.error && unreadableResult.error.includes('Unable to read "locked.json"')),
    true
  );

  // Format mismatch warning in replace & merge modes keeps active deck format intact
  const stdCard = makeSyntheticCard({
    id: 'std-dragon',
    cardNumber: 'SD68-001',
    setCode: 'SD68',
    name: 'Standard Dragon',
    formats: ['Standard', 'Eternal'],
    blockIcon: 'A',
  });
  const catalog = buildDeckResolutionCatalog({
    cardsById: { [stdCard.id]: stdCard },
    allCards: [stdCard],
  });
  const activeEternalDeck: Deck = {
    id: 'active-etn-deck',
    name: 'My Eternal List',
    format: 'Eternal',
    archetype: 'Eternal Control',
    updatedAt: '2026-12-09',
    entries: [{ cardId: stdCard.id, quantity: 3 }],
  };
  const stdJsonBackup = buildDeckJsonString(
    {
      id: 'backup-std',
      name: 'Standard Backup',
      format: 'Standard',
      archetype: 'Standard Aggro',
      updatedAt: '2026-12-09',
      entries: [{ cardId: stdCard.id, quantity: 3 }],
    },
    [{ quantity: 3, card: stdCard }]
  );

  for (const mode of ['replace', 'merge'] as const) {
    const html = renderToStaticMarkup(
      React.createElement(DeckBuilderView, {
        decks: [activeEternalDeck],
        activeDeckId: activeEternalDeck.id,
        cardsById: catalog.cardsById,
        allCards: catalog.allCards,
        resolutionCatalog: catalog,
        onSelectDeck: () => {},
        onCreateDeck: () => {},
        onChangeDeckFormat: () => {},
        onRemoveIllegalCards: () => {},
        onDeleteDeck: () => {},
        onUpdateCardQty: () => {},
        onImportDeckEntries: () => {},
        onInspectCard: () => {},
        onBrowseCatalog: () => {},
        initialImporting: true,
        initialImportText: stdJsonBackup,
        initialImportFileName: 'backup.json',
        initialImportMode: mode,
      })
    );
    assert.equal(html.includes('Format mismatch:'), true);
    assert.equal(html.includes(`Confirming in ${mode} mode keeps`), true);
    assert.equal(html.includes('Recovery Preview: JSON Deck Backup'), true);
    assert.equal(html.includes('Standard Backup'), true);
  }

  // Error banner SSR rendering (unreadable / malformed JSON error)
  const errHtml = renderToStaticMarkup(
    React.createElement(DeckBuilderView, {
      decks: [activeEternalDeck],
      activeDeckId: activeEternalDeck.id,
      cardsById: catalog.cardsById,
      allCards: catalog.allCards,
      resolutionCatalog: catalog,
      onSelectDeck: () => {},
      onCreateDeck: () => {},
      onChangeDeckFormat: () => {},
      onRemoveIllegalCards: () => {},
      onDeleteDeck: () => {},
      onUpdateCardQty: () => {},
      onImportDeckEntries: () => {},
      onInspectCard: () => {},
      onBrowseCatalog: () => {},
      initialImporting: true,
      initialImportText: '{invalid json',
      initialImportFileName: 'corrupt.json',
    })
  );
  assert.equal(errHtml.includes('Invalid JSON deck backup: malformed JSON syntax.'), true);
});

test('Stage 7C: Duplicate card-number disambiguation exposes candidates, excludes unresolved lines, and updates totals on selection', () => {
  const dupOrigA = makeSyntheticCard({
    id: 'bs01-001-orig-a',
    cardNumber: 'BS01-001',
    setCode: 'BS01',
    setName: 'BS01 Dawn',
    name: 'Lizardman Scout',
    formats: ['Eternal'],
  });
  const dupOrigB = makeSyntheticCard({
    id: 'sd01-001-alt-b',
    cardNumber: 'BS01-001',
    setCode: 'SD01',
    setName: 'SD01 Starter Reprint',
    name: 'Flame Lizard',
    formats: ['Standard', 'Eternal'],
    blockIcon: 'A',
    restriction: 'Restricted <1>',
  });
  const dupRevival = makeSyntheticCard({
    id: 'bs01-001-rv-c',
    cardNumber: 'BS01-001',
    setCode: 'BS35',
    setName: 'BS35 Revival Pack',
    name: 'Flame Lizard [Revival]',
    isRevival: true,
    formats: ['Eternal'],
  });
  const normalCard = makeSyntheticCard({
    id: 'bs70-010-normal',
    cardNumber: 'BS70-010',
    setCode: 'BS70',
    setName: 'BS70 Core',
    name: 'Clear Sky Dragon',
    formats: ['Standard', 'Eternal'],
    blockIcon: 'A',
  });
  const allFourCards = [dupOrigA, dupOrigB, dupRevival, normalCard];
  const catalog = buildDeckResolutionCatalog({
    cardsById: Object.fromEntries(allFourCards.map((c) => [c.id, c])),
    allCards: allFourCards,
  });

  // Line 1: ambiguous card number with mismatched/unhelpful name -> exposes deduplicated candidates
  // Line 2: non-ambiguous exact card number -> matched immediately
  const parsed = parseDecklistText(
    '3x Mystery Reprint [BS01-001]\n2x Clear Sky Dragon [BS70-010]',
    allFourCards,
    'Standard'
  );

  assert.equal(parsed.totalMatchedCards, 2);
  assert.equal(parsed.matchedLines.length, 1);
  assert.equal(parsed.unmatchedLines.length, 1);
  assert.equal(parsed.aggregatedEntries.length, 1);
  assert.equal(parsed.aggregatedEntries[0].card.id, normalCard.id);

  const ambigLine = parsed.lines[0];
  assert.equal(ambigLine.blockedByAmbiguousNumber, true);
  assert.equal(Array.isArray(ambigLine.ambiguousCandidates), true);
  assert.equal(ambigLine.ambiguousCandidates?.length, 3);
  // Non-ambiguous line preserves standard behavior
  assert.equal(parsed.lines[1].blockedByAmbiguousNumber, undefined);
  assert.equal(parsed.lines[1].ambiguousCandidates, undefined);

  // Applying a candidate selection resolves line 1, recomputes totals & aggregation, and preserves candidate list for switching
  const selectedPreview = applyImportLineCandidateSelections(parsed, {
    [ambigLine.lineNumber]: dupOrigB.id,
  });
  assert.equal(selectedPreview.totalMatchedCards, 5);
  assert.equal(selectedPreview.matchedLines.length, 2);
  assert.equal(selectedPreview.unmatchedLines.length, 0);
  assert.equal(selectedPreview.lines[0].matchedCard?.id, dupOrigB.id);
  assert.equal(selectedPreview.lines[0].blockedByAmbiguousNumber, false);
  assert.equal(selectedPreview.lines[0].ambiguousCandidates?.length, 3);

  // Switching to Revival candidate dynamically swaps aggregation
  const switchedPreview = applyImportLineCandidateSelections(parsed, {
    [ambigLine.lineNumber]: dupRevival.id,
  });
  assert.equal(switchedPreview.totalMatchedCards, 5);
  assert.equal(
    switchedPreview.aggregatedEntries.some((e) => e.card.id === dupRevival.id && e.quantity === 3),
    true
  );

  // Multiple matching printings with identical cardNumber + name + Revival hint also expose candidates
  const sameNamePrint1 = makeSyntheticCard({
    id: 'p24-05-alpha',
    cardNumber: 'P24-05',
    setCode: 'P24',
    setName: 'Promo 2024',
    name: 'Shared Promo Knight',
  });
  const sameNamePrint2 = makeSyntheticCard({
    id: 'ex24-05-beta',
    cardNumber: 'P24-05',
    setCode: 'EX24',
    setName: 'Extra Box 2024',
    name: 'Shared Promo Knight',
  });
  const dupSameNameParsed = parseDecklistText(
    '3x Shared Promo Knight [P24-05]',
    [sameNamePrint1, sameNamePrint2],
    'Eternal'
  );
  assert.equal(dupSameNameParsed.lines[0].blockedByAmbiguousNumber, true);
  assert.equal(dupSameNameParsed.lines[0].ambiguousCandidates?.length, 2);

  // SSR Match Preview renders inline Duplicate Card Number Disambiguation cards and distinguishing metadata
  const deckForUi: Deck = {
    id: 'deck-7c-ui',
    name: 'UI Disambiguation Deck',
    format: 'Standard',
    archetype: 'Standard Build',
    updatedAt: '2026-12-09',
    entries: [{ cardId: normalCard.id, quantity: 2 }],
  };
  const uiHtml = renderToStaticMarkup(
    React.createElement(DeckBuilderView, {
      decks: [deckForUi],
      activeDeckId: deckForUi.id,
      cardsById: catalog.cardsById,
      allCards: catalog.allCards,
      resolutionCatalog: catalog,
      onSelectDeck: () => {},
      onCreateDeck: () => {},
      onChangeDeckFormat: () => {},
      onRemoveIllegalCards: () => {},
      onDeleteDeck: () => {},
      onUpdateCardQty: () => {},
      onImportDeckEntries: () => {},
      onInspectCard: () => {},
      onBrowseCatalog: () => {},
      initialImporting: true,
      initialImportText: '3x Mystery Reprint [BS01-001]\n2x Clear Sky Dragon [BS70-010]',
    })
  );
  assert.equal(uiHtml.includes('Duplicate Card Number Disambiguation'), true);
  assert.equal(
    uiHtml.includes('Unresolved ambiguous lines are excluded from resolved imports until you select a printing.'),
    true
  );
  assert.equal(uiHtml.includes('Lizardman Scout'), true);
  assert.equal(uiHtml.includes('BS01-001 · BS01 · Original'), true);
  assert.equal(uiHtml.includes('BS01-001 · SD01 · Original'), true);
  assert.equal(uiHtml.includes('BS01-001 · BS35 · Revival'), true);
  assert.equal(uiHtml.includes('Restricted &lt;1&gt;'), true);
  assert.equal(uiHtml.includes('ETN Only'), true);
  assert.equal(uiHtml.includes('2 matched'), false);
  assert.equal(uiHtml.includes('1 matched'), true);
  assert.equal(uiHtml.includes('1 unmatched'), true);
});
