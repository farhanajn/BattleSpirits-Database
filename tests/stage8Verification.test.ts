import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { after, beforeEach, describe } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { terminate } from 'firebase/firestore';
import { db } from '../src/firebase.ts';
import { BATTLE_SPIRITS_CARDS, PRESET_DECKS } from '../src/data/cards.ts';
import type { BattleSpiritsCard, Deck, GameFormat } from '../src/types/card.ts';
import {
  applyDeckQtyUpdateToDecks,
  buildDeckLibrarySyncSignature,
  buildDeckResolutionCatalog,
  EMPTY_COLLIDING_DIRECT_IDS,
  EMPTY_LEGACY_ID_ALIASES,
  hydrateSavedDecksFromStorage,
  mergeCardsIntoMap,
  shouldTriggerCloudAutoSave,
} from '../src/App.tsx';
import {
  aggregateDeckEntries,
  applyDeckQtyUpdate,
  CLOUD_SYNC_MAX_CARD_ID_LENGTH,
  CLOUD_SYNC_MAX_ENTRIES,
  CLOUD_SYNC_MAX_QUANTITY,
  diagnoseCatalogSourceIdDifferences,
  formatCloudSyncOversizedWarning,
  inspectDeckCloudSyncLimits,
  inspectDecksCloudSyncLimits,
  mergeCloudLibraryWithLocalDecks,
  resolveDeckEntries,
  resolveDeckEntryCard,
  verifyRuntimeAliasAndCollisionCatalog,
  type DeckCardResolutionCatalog,
  type DirectIdCollisionEntry,
  type LegacyIdAliasEntry,
} from '../src/utils/deckCardResolution.ts';
import { consolidateCatalogCards } from '../src/utils/reprintConsolidation.ts';
import {
  clearCloudQuotaCooldown,
  fetchUserCloudLibrary,
  syncAllDecksAndFoldersToCloud,
  type CloudSyncStoreAdapter,
} from '../src/utils/cloudSync.ts';
import { DeckBuilderView } from '../src/components/DeckBuilderView.tsx';
import { SettingsView } from '../src/components/SettingsView.tsx';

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

function deepFreeze<T>(value: T): T {
  if (!value || typeof value !== 'object') return value;
  Object.freeze(value);
  for (const prop of Object.values(value as Record<string, unknown>)) {
    if (prop && typeof prop === 'object' && !Object.isFrozen(prop)) {
      deepFreeze(prop);
    }
  }
  return value;
}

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

function createMemoryCloudStore(initialDocs: Record<string, Record<string, any>> = {}) {
  const docs = new Map<string, Record<string, any>>(
    Object.entries(initialDocs).map(([k, v]) => [k, structuredClone(v)])
  );
  const ops: { setDoc: string[]; updateDoc: string[]; getDoc: string[]; listDecks: number } = {
    setDoc: [],
    updateDoc: [],
    getDoc: [],
    listDecks: 0,
  };

  const adapter: CloudSyncStoreAdapter = {
    async listFolders(uid: string) {
      const prefix = `users/${uid}/folders/`;
      return Array.from(docs.entries())
        .filter(([k]) => k.startsWith(prefix))
        .map(([k, data]) => ({ id: k.slice(prefix.length), data: structuredClone(data) }));
    },
    async listDecks(uid: string) {
      ops.listDecks++;
      const prefix = `users/${uid}/decks/`;
      return Array.from(docs.entries())
        .filter(([k]) => k.startsWith(prefix))
        .map(([k, data]) => ({ id: k.slice(prefix.length), data: structuredClone(data) }));
    },
    async getDoc(docPath: string) {
      ops.getDoc.push(docPath);
      const existing = docs.get(docPath);
      return existing ? { exists: true, data: structuredClone(existing) } : { exists: false };
    },
    async setDoc(docPath: string, data: Record<string, any>) {
      ops.setDoc.push(docPath);
      docs.set(docPath, structuredClone(data));
    },
    async updateDoc(docPath: string, data: Record<string, any>) {
      ops.updateDoc.push(docPath);
      const prev = docs.get(docPath);
      if (!prev) {
        throw Object.assign(new Error(`No document to update: ${docPath}`), { code: 'not-found' });
      }
      docs.set(docPath, { ...prev, ...structuredClone(data) });
    },
  };

  return { docs, ops, adapter };
}

function loadRealPublicCards(): BattleSpiritsCard[] {
  const raw = fs.readFileSync(path.resolve('public/cards.json'), 'utf8');
  const parsed = JSON.parse(raw) as { cards: BattleSpiritsCard[] } | BattleSpiritsCard[];
  return Array.isArray(parsed) ? parsed : parsed.cards;
}

describe('Stage 8 Verification: Runtime Alias/Collision Checks, Real Catalog Regression & Cloud Sync Protection', () => {
  beforeEach(() => {
    (globalThis as Record<string, unknown>).localStorage = createMemoryStorage();
    (globalThis as Record<string, unknown>).sessionStorage = createMemoryStorage();
    if (typeof (globalThis as Record<string, unknown>).window === 'undefined') {
      (globalThis as Record<string, unknown>).window = {
        addEventListener: () => {},
        removeEventListener: () => {},
      };
    }
    clearCloudQuotaCooldown();
  });

  after(async () => {
    clearCloudQuotaCooldown();
    await terminate(db).catch(() => {});
  });

  // ==========================================================================
  // STAGE 8.1 — Runtime Alias & Collision Verification
  // ==========================================================================

  test('Stage 8.1: Empty defaults and valid non-mutated frozen runtime alias/collision catalog pass verification', () => {
    const canonDragon = makeSyntheticCard({
      id: 'bs01-bs01-001',
      cardNumber: 'BS01-001',
      name: 'Flame Wyvern',
      setCode: 'BS01',
    });
    const canonPhoenix = makeSyntheticCard({
      id: 'bs10-bs10-050',
      cardNumber: 'BS10-050',
      name: 'Sky Phoenix',
      setCode: 'BS10',
    });
    const legacyCollidingOld = makeSyntheticCard({
      id: 'bs01-099-old-canon',
      cardNumber: 'BS01-099',
      name: 'Legacy Spell',
      setCode: 'BS01',
    });

    const emptyCatalog: DeckCardResolutionCatalog = deepFreeze({
      cardsById: { [canonDragon.id]: canonDragon, [canonPhoenix.id]: canonPhoenix },
      allCards: [canonDragon, canonPhoenix],
      legacyIdAliases: EMPTY_LEGACY_ID_ALIASES,
      collidingDirectIds: EMPTY_COLLIDING_DIRECT_IDS,
    });
    const emptyRes = verifyRuntimeAliasAndCollisionCatalog(emptyCatalog);
    assert.equal(emptyRes.valid, true);
    assert.equal(emptyRes.errorCount, 0);
    assert.equal(emptyRes.issues.length, 0);

    // Valid alias + Case C documented collision
    const validCatalog: DeckCardResolutionCatalog = deepFreeze({
      cardsById: {
        [canonDragon.id]: canonDragon,
        [canonPhoenix.id]: canonPhoenix,
        [legacyCollidingOld.id]: legacyCollidingOld,
      },
      allCards: [canonDragon, canonPhoenix, legacyCollidingOld],
      legacyIdAliases: {
        'wiki-bs01-001-legacy': {
          legacyId: 'wiki-bs01-001-legacy',
          canonicalCardId: canonDragon.id,
          expectedIdentity: {
            cardNumber: 'BS01-001',
            name: 'Flame Wyvern',
            setCode: 'BS01',
          },
        },
        [canonPhoenix.id]: {
          legacyId: canonPhoenix.id,
          canonicalCardId: legacyCollidingOld.id,
          expectedIdentity: {
            cardNumber: 'BS01-099',
            name: 'Legacy Spell',
            setCode: 'BS01',
          },
        },
      },
      collidingDirectIds: {
        [canonPhoenix.id]: {
          collidingId: canonPhoenix.id,
          canonicalCardId: canonPhoenix.id,
          legacyTargetCardId: legacyCollidingOld.id,
          canonicalIdentity: { cardNumber: 'BS10-050', name: 'Sky Phoenix', setCode: 'BS10' },
          legacyIdentity: { cardNumber: 'BS01-099', name: 'Legacy Spell', setCode: 'BS01' },
        },
      },
    });

    const validRes = verifyRuntimeAliasAndCollisionCatalog(validCatalog);
    assert.equal(validRes.valid, true);
    assert.equal(validRes.checkedAliasCount, 2);
    assert.equal(validRes.checkedCollisionCount, 1);
    assert.equal(validRes.errorCount, 0);
  });

  test('Stage 8.1: Verifier detects dangling targets, self-references, chains, cycles, mismatches, undocumented collisions, and unsafe collisions', () => {
    const cardA = makeSyntheticCard({ id: 'card-a', cardNumber: 'BS01-001', name: 'Alpha Dragon' });
    const cardB = makeSyntheticCard({ id: 'card-b', cardNumber: 'BS02-002', name: 'Beta Knight' });
    const cardC = makeSyntheticCard({ id: 'card-c', cardNumber: 'BS03-003', name: 'Gamma Mage' });
    const cardD = makeSyntheticCard({ id: 'card-d', cardNumber: 'BS04-004', name: 'Delta Beast' });

    const brokenCatalog: DeckCardResolutionCatalog = {
      cardsById: {
        'card-a': cardA,
        'card-b': cardB,
        'card-c': cardC,
        'card-d': cardD,
        'undoc-collision-id': cardB,
      },
      allCards: [cardA, cardB, cardC, cardD],
      legacyIdAliases: {
        'dangling-alias': {
          legacyId: 'dangling-alias',
          canonicalCardId: 'does-not-exist',
          expectedIdentity: { cardNumber: 'BS01-001', name: 'Alpha Dragon' },
        },
        'self-alias': {
          legacyId: 'self-alias',
          canonicalCardId: 'self-alias',
          expectedIdentity: { cardNumber: 'BS01-001', name: 'Alpha Dragon' },
        },
        'chain-start': {
          legacyId: 'chain-start',
          canonicalCardId: 'chain-hop',
          expectedIdentity: { cardNumber: 'BS01-001', name: 'Alpha Dragon' },
        },
        'chain-hop': {
          legacyId: 'chain-hop',
          canonicalCardId: 'card-a',
          expectedIdentity: { cardNumber: 'BS01-001', name: 'Alpha Dragon' },
        },
        'cycle-2-a': {
          legacyId: 'cycle-2-a',
          canonicalCardId: 'cycle-2-b',
          expectedIdentity: { cardNumber: 'BS01-001', name: 'Alpha Dragon' },
        },
        'cycle-2-b': {
          legacyId: 'cycle-2-b',
          canonicalCardId: 'cycle-2-a',
          expectedIdentity: { cardNumber: 'BS01-001', name: 'Alpha Dragon' },
        },
        'cycle-3-a': {
          legacyId: 'cycle-3-a',
          canonicalCardId: 'cycle-3-b',
          expectedIdentity: { cardNumber: 'BS01-001', name: 'Alpha Dragon' },
        },
        'cycle-3-b': {
          legacyId: 'cycle-3-b',
          canonicalCardId: 'cycle-3-c',
          expectedIdentity: { cardNumber: 'BS01-001', name: 'Alpha Dragon' },
        },
        'cycle-3-c': {
          legacyId: 'cycle-3-c',
          canonicalCardId: 'cycle-3-a',
          expectedIdentity: { cardNumber: 'BS01-001', name: 'Alpha Dragon' },
        },
        'mismatch-alias': {
          legacyId: 'mismatch-alias',
          canonicalCardId: 'card-b',
          expectedIdentity: { cardNumber: 'BS01-001', name: 'Alpha Dragon' },
        },
        'key-wrong': {
          legacyId: 'different-legacy-id',
          canonicalCardId: 'card-a',
          expectedIdentity: { cardNumber: 'BS01-001', name: 'Alpha Dragon' },
        },
        'undoc-collision-id': {
          legacyId: 'undoc-collision-id',
          canonicalCardId: 'card-a',
          expectedIdentity: { cardNumber: 'BS01-001', name: 'Alpha Dragon' },
        },
      },
      collidingDirectIds: {
        'bad-same-identities': {
          collidingId: 'wrong-key-field',
          canonicalCardId: 'card-a',
          legacyTargetCardId: 'card-missing',
          canonicalIdentity: { cardNumber: 'BS01-001', name: 'Alpha Dragon' },
          legacyIdentity: { cardNumber: 'BS01-001', name: 'Alpha Dragon' },
        },
        'bad-canon-identity': {
          collidingId: 'bad-canon-identity',
          canonicalCardId: 'card-c',
          legacyTargetCardId: 'card-d',
          canonicalIdentity: { cardNumber: 'BS99-999', name: 'Nonexistent Identity' },
          legacyIdentity: { cardNumber: 'BS04-004', name: 'Delta Beast' },
        },
      },
    };

    const res = verifyRuntimeAliasAndCollisionCatalog(brokenCatalog);
    assert.equal(res.valid, false);
    const codes = new Set(res.issues.map((i) => i.code));
    assert.equal(codes.has('dangling_alias_target'), true);
    assert.equal(codes.has('self_referential_alias'), true);
    assert.equal(codes.has('alias_chain_detected'), true);
    assert.equal(codes.has('alias_cycle_detected'), true);
    assert.equal(codes.has('alias_identity_mismatch'), true);
    assert.equal(codes.has('map_key_mismatch'), true);
    assert.equal(codes.has('undocumented_alias_direct_collision'), true);
    assert.equal(codes.has('invalid_collision_identities'), true);
    assert.equal(codes.has('collision_legacy_missing'), true);
    assert.equal(codes.has('collision_canonical_identity_mismatch'), true);

    // Case B: stale local cardsById[collidingId] still matches legacyIdentity while legacyTargetCardId exists -> passes
    const caseBCard = makeSyntheticCard({
      id: 'shared-stale-id',
      cardNumber: 'BS01-010',
      name: 'Old Card',
    });
    const caseBCatalog: DeckCardResolutionCatalog = {
      cardsById: { 'shared-stale-id': caseBCard },
      allCards: [caseBCard],
      legacyIdAliases: {},
      collidingDirectIds: {
        'shared-stale-id': {
          collidingId: 'shared-stale-id',
          canonicalCardId: 'shared-stale-id',
          legacyTargetCardId: 'shared-stale-id',
          canonicalIdentity: { cardNumber: 'BS50-050', name: 'New Canonical Card' },
          legacyIdentity: { cardNumber: 'BS01-010', name: 'Old Card' },
        },
      },
    };
    const caseBRes = verifyRuntimeAliasAndCollisionCatalog(caseBCatalog);
    assert.equal(caseBRes.valid, true, JSON.stringify(caseBRes.issues));
  });

  // ==========================================================================
  // STAGE 8.2 — Real Catalog Regression Tests
  // ==========================================================================

  test('Stage 8.2: Real catalog passes alias/collision verification, resolves all presets 100%, and accurately diagnoses 40 bundled/public ID differences', () => {
    assert.deepEqual(EMPTY_LEGACY_ID_ALIASES, {});
    assert.deepEqual(EMPTY_COLLIDING_DIRECT_IDS, {});

    const publicCards = loadRealPublicCards();
    const frozenBundled = deepFreeze(structuredClone(BATTLE_SPIRITS_CARDS));
    const frozenPublic = deepFreeze(structuredClone(publicCards));

    const { next: withBundled } = mergeCardsIntoMap({}, BATTLE_SPIRITS_CARDS);
    const { next: mergedMap } = mergeCardsIntoMap(withBundled, publicCards);
    const catalog = buildDeckResolutionCatalog({
      cardsById: mergedMap,
      allCards: Object.values(mergedMap),
      legacyIdAliases: EMPTY_LEGACY_ID_ALIASES,
      collidingDirectIds: EMPTY_COLLIDING_DIRECT_IDS,
    });

    const verification = verifyRuntimeAliasAndCollisionCatalog(catalog);
    assert.equal(verification.valid, true);
    assert.equal(verification.checkedAliasCount, 0);
    assert.equal(verification.checkedCollisionCount, 0);
    assert.equal(verification.errorCount, 0);

    // All PRESET_DECKS resolve cleanly (100% resolved, 0 ambiguous, 0 unresolved)
    for (const preset of PRESET_DECKS) {
      const resolved = aggregateDeckEntries(preset.entries, catalog);
      assert.equal(
        resolved.unresolvedEntries.length,
        0,
        `Preset ${preset.id} had unresolved entries: ${JSON.stringify(resolved.unresolvedEntries)}`
      );
      assert.equal(
        resolved.ambiguousEntries.length,
        0,
        `Preset ${preset.id} had ambiguous entries: ${JSON.stringify(resolved.ambiguousEntries)}`
      );
      assert.equal(resolved.resolvedTotalCards, resolved.rawTotalCards);
      assert.equal(
        resolved.resolutions.every((r) => r.status === 'resolved'),
        true
      );
    }

    // Diagnostic inspects 40 matching-identity ID differences without mutating either input or creating aliases
    const diag = diagnoseCatalogSourceIdDifferences(frozenBundled, frozenPublic);
    assert.equal(diag.bundledCount, BATTLE_SPIRITS_CARDS.length);
    assert.equal(diag.publicCount, publicCards.length);
    assert.equal(diag.matchingIdentityDifferentIdCount, 40);

    const byBundledId = new Map(diag.differences.map((d) => [d.bundledId, d]));
    assert.equal(byBundledId.get('bs01-125')?.publicCardId, 'bs01-bs01-122');
    assert.equal(byBundledId.get('bs01-125')?.cardNumber, 'BS01-122');
    assert.equal(byBundledId.get('bs45-086')?.publicCardId, 'bs01-bs01-125');
    assert.equal(byBundledId.get('bs45-086')?.cardNumber, 'BS01-125');
    assert.equal(byBundledId.get('wiki-diamond-wall-revival')?.publicCardId, 'bs52-bs52-rv008-rv');
    assert.equal(byBundledId.get('wiki-silent-wall-revival')?.publicCardId, 'bsc22-bsc22-141-rv');
    assert.equal(diag.differences.filter((d) => d.isRevival).length, 11);

    // Runtime resolution behavior preserves bundled IDs and fails closed for missing public IDs under empty aliases
    const resBs01_125 = resolveDeckEntryCard({ cardId: 'bs01-125', quantity: 2 }, catalog);
    assert.equal(resBs01_125.status, 'resolved');
    if (resBs01_125.status === 'resolved') {
      assert.equal(resBs01_125.card.cardNumber, 'BS01-122');
      assert.equal(resBs01_125.card.name, 'Flame Tempest');
    }

    const resBs01_bs01_122 = resolveDeckEntryCard({ cardId: 'bs01-bs01-122', quantity: 2 }, catalog);
    assert.equal(resBs01_bs01_122.status, 'unresolved');

    const resBs45_086 = resolveDeckEntryCard({ cardId: 'bs45-086', quantity: 2 }, catalog);
    assert.equal(resBs45_086.status, 'resolved');
    if (resBs45_086.status === 'resolved') {
      assert.equal(resBs45_086.card.cardNumber, 'BS01-125');
      assert.equal(resBs45_086.card.name, 'Deadly Balance');
    }

    const resBs01_bs01_125 = resolveDeckEntryCard({ cardId: 'bs01-bs01-125', quantity: 2 }, catalog);
    assert.equal(resBs01_bs01_125.status, 'unresolved');

    const resRevivalBundled = resolveDeckEntryCard(
      { cardId: 'wiki-diamond-wall-revival', quantity: 1 },
      catalog
    );
    assert.equal(resRevivalBundled.status, 'resolved');
    const resRevivalPublic = resolveDeckEntryCard(
      { cardId: 'bs52-bs52-rv008-rv', quantity: 1 },
      catalog
    );
    assert.equal(resRevivalPublic.status, 'unresolved');

    // Reprint consolidation does not collapse printings inside deck resolution
    const reprintA = makeSyntheticCard({
      id: 'rep-bs01-001',
      cardNumber: 'BS01-001',
      name: 'Shared Wyrm',
      setCode: 'BS01',
    });
    const reprintB = makeSyntheticCard({
      id: 'rep-sd01-001',
      cardNumber: 'SD01-001',
      name: 'Shared Wyrm',
      setCode: 'SD01',
    });
    const consolidated = consolidateCatalogCards([reprintA, reprintB]);
    assert.equal(consolidated.consolidatedCards.length, 1);
    const reprintCatalog = buildDeckResolutionCatalog({
      cardsById: { [reprintA.id]: reprintA, [reprintB.id]: reprintB },
      allCards: [reprintA, reprintB],
      legacyIdAliases: EMPTY_LEGACY_ID_ALIASES,
      collidingDirectIds: EMPTY_COLLIDING_DIRECT_IDS,
    });
    const repDeckRes = aggregateDeckEntries(
      [
        { cardId: reprintA.id, quantity: 2 },
        { cardId: reprintB.id, quantity: 1 },
      ],
      reprintCatalog
    );
    assert.deepEqual(
      repDeckRes.rows.map((r) => r.canonicalCardId),
      [reprintA.id, reprintB.id]
    );
  });

  // ==========================================================================
  // STAGE 8.3 & 8.4 — Cloud Sync Preservation & Oversized Deck Protection
  // ==========================================================================

  test('Stage 8.3A/8.4: Cloud sync preserves resolved, verified alias, ambiguous, and unresolved entries with zero spurious auto-save writes', async () => {
    const uid = 'stage8-normal-uid';
    const canonCard = makeSyntheticCard({
      id: 'canon-001',
      cardNumber: 'BS10-001',
      name: 'Solar Drake',
      setCode: 'BS10',
    });
    const aliasTarget = makeSyntheticCard({
      id: 'canon-alias-target',
      cardNumber: 'BS12-012',
      name: 'Star Paladin',
      setCode: 'BS12',
    });
    const collisionCanon = makeSyntheticCard({
      id: 'collision-direct-id',
      cardNumber: 'BS40-040',
      name: 'Collision Canon',
      setCode: 'BS40',
    });
    const collisionOld = makeSyntheticCard({
      id: 'collision-old-target',
      cardNumber: 'BS05-005',
      name: 'Collision Old',
      setCode: 'BS05',
    });

    const catalog: DeckCardResolutionCatalog = {
      cardsById: {
        [canonCard.id]: canonCard,
        [aliasTarget.id]: aliasTarget,
        [collisionCanon.id]: collisionCanon,
        [collisionOld.id]: collisionOld,
      },
      allCards: [canonCard, aliasTarget, collisionCanon, collisionOld],
      legacyIdAliases: {
        'legacy-short-alias': {
          legacyId: 'legacy-short-alias',
          canonicalCardId: aliasTarget.id,
          expectedIdentity: { cardNumber: 'BS12-012', name: 'Star Paladin', setCode: 'BS12' },
        },
        [collisionCanon.id]: {
          legacyId: collisionCanon.id,
          canonicalCardId: collisionOld.id,
          expectedIdentity: { cardNumber: 'BS05-005', name: 'Collision Old', setCode: 'BS05' },
        },
      },
      collidingDirectIds: {
        [collisionCanon.id]: {
          collidingId: collisionCanon.id,
          canonicalCardId: collisionCanon.id,
          legacyTargetCardId: collisionOld.id,
          canonicalIdentity: { cardNumber: 'BS40-040', name: 'Collision Canon', setCode: 'BS40' },
          legacyIdentity: { cardNumber: 'BS05-005', name: 'Collision Old', setCode: 'BS05' },
        },
      },
    };
    assert.equal(verifyRuntimeAliasAndCollisionCatalog(catalog).valid, true);

    const mixedDeck: Deck = {
      id: 'deck-mixed-normal',
      name: 'Mixed Preservation Deck',
      format: 'Eternal',
      archetype: 'Mixed',
      updatedAt: '2026-12-10',
      entries: [
        { cardId: canonCard.id, quantity: 3 },
        { cardId: 'legacy-short-alias', quantity: 2 },
        { cardId: collisionCanon.id, quantity: 1 },
        { cardId: 'unresolved-legacy-raw-id', quantity: 2 },
      ],
    };

    assert.equal(inspectDeckCloudSyncLimits(mixedDeck).exceedsLimits, false);
    const { store, ops, adapter } = (() => {
      const mem = createMemoryCloudStore();
      return { store: mem.docs, ops: mem.ops, adapter: mem.adapter };
    })();

    await syncAllDecksAndFoldersToCloud(uid, [], [mixedDeck], { store: adapter });
    assert.equal(ops.setDoc.length, 1);
    assert.equal(ops.updateDoc.length, 0);

    const storedDoc = store.get(`users/${uid}/decks/${mixedDeck.id}`);
    assert.ok(storedDoc);
    assert.deepEqual(storedDoc.entries, mixedDeck.entries);

    const fetched = await fetchUserCloudLibrary(uid, { store: adapter });
    assert.equal(fetched.decks.length, 1);
    assert.deepEqual(fetched.decks[0].entries, mixedDeck.entries);

    const merged = mergeCloudLibraryWithLocalDecks({
      cloudDecks: fetched.decks,
      localDecks: [mixedDeck],
      presetDeckIds: new Set(PRESET_DECKS.map((d) => d.id)),
    });
    assert.equal(merged.preservedOversizedLocalDeckIds.length, 0);

    // Local hydration + resolution preserves resolved, verified alias, ambiguous, and unresolved
    const rehydrated = hydrateSavedDecksFromStorage(JSON.stringify(merged.mergedDecks), PRESET_DECKS);
    assert.deepEqual(rehydrated[0].entries, mixedDeck.entries);

    const hydratedResolution = aggregateDeckEntries(rehydrated[0].entries, catalog);
    assert.equal(hydratedResolution.rows.length, 2);
    assert.equal(
      hydratedResolution.rows.some((r) => r.canonicalCardId === aliasTarget.id),
      true
    );
    assert.equal(hydratedResolution.ambiguousEntries.length, 1);
    assert.equal(hydratedResolution.ambiguousEntries[0].rawCardId, collisionCanon.id);
    assert.equal(hydratedResolution.unresolvedEntries.length, 1);
    assert.equal(hydratedResolution.unresolvedEntries[0].rawCardId, 'unresolved-legacy-raw-id');

    // Hydrated unchanged state must not trigger spurious auto-save writes
    const hydratedSig = buildDeckLibrarySyncSignature(rehydrated);
    const autoCheck = shouldTriggerCloudAutoSave({
      currentUserUid: uid,
      cloudHydratedUid: uid,
      writeCooldownActive: false,
      decks: rehydrated,
      lastSyncedSignature: hydratedSig,
    });
    assert.equal(autoCheck.shouldSync, false);

    const prevWrites = ops.setDoc.length + ops.updateDoc.length;
    await syncAllDecksAndFoldersToCloud(uid, [], rehydrated, { store: adapter });
    assert.equal(ops.setDoc.length + ops.updateDoc.length, prevWrites);
  });

  test('Stage 8.3B/8.3C/8.4: Oversized deck limits are detected, synced without overwriting oversized local data, and still sync normal sibling decks', async () => {
    const uid = 'stage8-oversized-uid';
    const overlongId = `unresolved-${'x'.repeat(140)}`;
    assert.ok(overlongId.length > CLOUD_SYNC_MAX_CARD_ID_LENGTH);

    const oversizedDeck: Deck = {
      id: 'deck-oversized-all',
      name: 'Massive Recovery Deck',
      format: 'Eternal',
      archetype: 'Recovered Build',
      updatedAt: '2026-12-10',
      entries: [
        { cardId: overlongId, quantity: 25 },
        ...Array.from({ length: 104 }, (_, idx) => ({
          cardId: `extra-entry-${idx}`,
          quantity: 1,
        })),
      ],
    };
    const normalSiblingDeck: Deck = {
      id: 'deck-normal-sibling',
      name: 'Clean Sibling',
      format: 'Standard',
      archetype: 'Standard Build',
      updatedAt: '2026-12-10',
      entries: [{ cardId: BATTLE_SPIRITS_CARDS[0].id, quantity: 3 }],
    };

    const singleReport = inspectDeckCloudSyncLimits(oversizedDeck);
    assert.equal(singleReport.exceedsLimits, true);
    assert.deepEqual(singleReport.exceededLimits, [
      'entries_over_100',
      'card_id_over_128',
      'quantity_over_20',
    ]);
    assert.equal(singleReport.entryCount, 105);
    assert.equal(singleReport.overlongCardIdCount, 1);
    assert.equal(singleReport.overQuantityCount, 1);

    const libReport = inspectDecksCloudSyncLimits([oversizedDeck, normalSiblingDeck]);
    assert.equal(libReport.hasOversizedDecks, true);
    assert.equal(libReport.oversizedDecks.length, 1);
    assert.equal(libReport.normalDeckCount, 1);

    const warningText = formatCloudSyncOversizedWarning(libReport);
    assert.equal(warningText.includes('Massive Recovery Deck'), true);
    assert.equal(warningText.includes('more than 100 entries'), true);
    assert.equal(warningText.includes('card IDs longer than 128 characters'), true);
    assert.equal(warningText.includes('quantities greater than 20'), true);
    assert.equal(warningText.includes('remains intact'), true);
    assert.equal(warningText.includes('incomplete or normalized'), true);

    const { docs, adapter } = createMemoryCloudStore();
    await syncAllDecksAndFoldersToCloud(uid, [], [oversizedDeck, normalSiblingDeck], {
      store: adapter,
    });

    // Local oversized deck in memory was NEVER mutated or truncated
    assert.equal(oversizedDeck.entries.length, 105);
    assert.equal(oversizedDeck.entries[0].cardId, overlongId);
    assert.equal(oversizedDeck.entries[0].quantity, 25);

    // Normal sibling deck synced normally to Firestore
    const syncedNormal = docs.get(`users/${uid}/decks/${normalSiblingDeck.id}`);
    assert.ok(syncedNormal);
    assert.deepEqual(syncedNormal.entries, normalSiblingDeck.entries);

    // Fetch clamped cloud docs back (simulating sign-in hydration)
    const cloudLibrary = await fetchUserCloudLibrary(uid, { store: adapter });
    const clampedCloudCopy = cloudLibrary.decks.find((d) => d.id === oversizedDeck.id);
    assert.ok(clampedCloudCopy);
    assert.equal(clampedCloudCopy.entries.length, CLOUD_SYNC_MAX_ENTRIES);
    assert.equal(clampedCloudCopy.entries[0].cardId.length, CLOUD_SYNC_MAX_CARD_ID_LENGTH);
    assert.equal(clampedCloudCopy.entries[0].quantity, CLOUD_SYNC_MAX_QUANTITY);

    // Hydration merge NEVER overwrites full local oversized deck with clamped Firestore doc
    const merged = mergeCloudLibraryWithLocalDecks({
      cloudDecks: cloudLibrary.decks,
      localDecks: [oversizedDeck, normalSiblingDeck],
      presetDeckIds: new Set(PRESET_DECKS.map((d) => d.id)),
    });
    assert.deepEqual(merged.preservedOversizedLocalDeckIds, [oversizedDeck.id]);
    const restoredOversized = merged.mergedDecks.find((d) => d.id === oversizedDeck.id);
    assert.ok(restoredOversized);
    assert.equal(restoredOversized.entries.length, 105);
    assert.equal(restoredOversized.entries[0].cardId, overlongId);
    assert.equal(restoredOversized.entries[0].quantity, 25);

    // Local editing still works cleanly while protecting existing applyDeckQtyUpdate(..., -1, catalog)
    const catalog = buildDeckResolutionCatalog({
      cardsById: Object.fromEntries(BATTLE_SPIRITS_CARDS.map((c) => [c.id, c])),
      allCards: BATTLE_SPIRITS_CARDS,
      legacyIdAliases: EMPTY_LEGACY_ID_ALIASES,
      collidingDirectIds: EMPTY_COLLIDING_DIRECT_IDS,
    });
    const { decks: decrementedDecks, result: qtyResult } = applyDeckQtyUpdateToDecks(
      merged.mergedDecks,
      oversizedDeck.id,
      overlongId,
      -1,
      catalog
    );
    assert.equal(qtyResult.changed, true);
    assert.equal(qtyResult.nextQty, 24);
    const decrementedOversized = decrementedDecks.find((d) => d.id === oversizedDeck.id)!;
    assert.equal(decrementedOversized.entries[0].quantity, 24);

    // Removing a single-copy entry locally works cleanly too
    const { decks: removedEntryDecks } = applyDeckQtyUpdateToDecks(
      decrementedDecks,
      oversizedDeck.id,
      'extra-entry-0',
      -1,
      catalog
    );
    const trimmedOversized = removedEntryDecks.find((d) => d.id === oversizedDeck.id)!;
    assert.equal(trimmedOversized.entries.length, 104);
    assert.equal(trimmedOversized.entries.some((e) => e.cardId === 'extra-entry-0'), false);

    // Existing applyDeckQtyUpdate(..., -1, catalog) behavior stays intact
    const directDropOne = applyDeckQtyUpdate(
      [{ cardId: overlongId, quantity: 25 }],
      overlongId,
      -1,
      catalog
    );
    assert.equal(directDropOne.nextQty, 24);
    const directRemoveSingle = applyDeckQtyUpdate(
      [{ cardId: overlongId, quantity: 1 }],
      overlongId,
      -1,
      catalog
    );
    assert.equal(directRemoveSingle.entries.length, 0);
  });

  test('Stage 8.3B/8.4: DeckBuilderView and SettingsView show calm non-blocking warnings only when decks exceed Firestore limits', () => {
    const cardsById = Object.fromEntries(BATTLE_SPIRITS_CARDS.map((c) => [c.id, c]));
    const catalog = buildDeckResolutionCatalog({
      cardsById,
      allCards: BATTLE_SPIRITS_CARDS,
      legacyIdAliases: EMPTY_LEGACY_ID_ALIASES,
      collidingDirectIds: EMPTY_COLLIDING_DIRECT_IDS,
    });

    const normalDeck: Deck = {
      id: 'deck-ui-normal',
      name: 'Standard Normal Deck',
      format: 'Eternal',
      archetype: 'Custom Build',
      updatedAt: '2026-12-10',
      entries: [{ cardId: BATTLE_SPIRITS_CARDS[0].id, quantity: 3 }],
    };

    const oversizedDeck: Deck = {
      id: 'deck-ui-oversized',
      name: 'Oversized Local Build',
      format: 'Eternal',
      archetype: 'Custom Build',
      updatedAt: '2026-12-10',
      entries: [
        { cardId: `raw-id-${'z'.repeat(135)}`, quantity: 24 },
        ...Array.from({ length: 102 }, (_, i) => ({
          cardId: `missing-slot-${i}`,
          quantity: 1,
        })),
      ],
    };

    // Normal deck: no limit notice, standard synced button
    const normalBuilderHtml = renderToStaticMarkup(
      React.createElement(DeckBuilderView, {
        decks: [normalDeck],
        activeDeckId: normalDeck.id,
        cardsById,
        allCards: BATTLE_SPIRITS_CARDS,
        resolutionCatalog: catalog,
        onSelectDeck: () => {},
        onCreateDeck: () => {},
        onChangeDeckFormat: (_d: string, _f: GameFormat) => {},
        onRemoveIllegalCards: () => {},
        onDeleteDeck: () => {},
        onUpdateCardQty: () => {},
        onImportDeckEntries: () => {},
        onInspectCard: () => {},
        onBrowseCatalog: () => {},
        cloudUserEmail: 'player@example.com',
        cloudSyncing: false,
        onSyncNow: () => {},
      })
    );
    assert.equal(normalBuilderHtml.includes('Saved to Google Cloud'), true);
    assert.equal(normalBuilderHtml.includes('Partial Cloud Sync'), false);
    assert.equal(normalBuilderHtml.includes('Cloud sync limit notice:'), false);

    // Oversized deck: calm non-blocking status warning + Partial Cloud Sync label
    const oversizedBuilderHtml = renderToStaticMarkup(
      React.createElement(DeckBuilderView, {
        decks: [oversizedDeck],
        activeDeckId: oversizedDeck.id,
        cardsById,
        allCards: BATTLE_SPIRITS_CARDS,
        resolutionCatalog: catalog,
        onSelectDeck: () => {},
        onCreateDeck: () => {},
        onChangeDeckFormat: (_d: string, _f: GameFormat) => {},
        onRemoveIllegalCards: () => {},
        onDeleteDeck: () => {},
        onUpdateCardQty: () => {},
        onImportDeckEntries: () => {},
        onInspectCard: () => {},
        onBrowseCatalog: () => {},
        cloudUserEmail: 'player@example.com',
        cloudSyncing: false,
        onSyncNow: () => {},
      })
    );
    assert.equal(oversizedBuilderHtml.includes('Partial Cloud Sync'), true);
    assert.equal(oversizedBuilderHtml.includes('Saved to Google Cloud'), false);
    assert.equal(oversizedBuilderHtml.includes('Cloud sync limit notice:'), true);
    assert.equal(oversizedBuilderHtml.includes('more than 100 entries'), true);
    assert.equal(oversizedBuilderHtml.includes('card IDs longer than 128 characters'), true);
    assert.equal(oversizedBuilderHtml.includes('quantities greater than 20'), true);
    assert.equal(oversizedBuilderHtml.includes('remains intact'), true);

    // SettingsView warning for oversized library vs clean normal library
    const normalReport = inspectDecksCloudSyncLimits([normalDeck]);
    const normalSettingsHtml = renderToStaticMarkup(
      React.createElement(SettingsView, {
        currentUser: { uid: 'u1', email: 'player@example.com' } as any,
        authReady: true,
        signingIn: false,
        cloudSyncing: false,
        deckCount: 1,
        onSignInGoogle: () => {},
        onSignOutGoogle: () => {},
        onSyncNow: () => {},
        cloudSyncLimitReport: normalReport,
      })
    );
    assert.equal(normalSettingsHtml.includes('Backup 1 Decks to Google Cloud'), true);
    assert.equal(normalSettingsHtml.includes('Cloud sync limit notice:'), false);

    const oversizedReport = inspectDecksCloudSyncLimits([oversizedDeck, normalDeck]);
    const oversizedSettingsHtml = renderToStaticMarkup(
      React.createElement(SettingsView, {
        currentUser: { uid: 'u1', email: 'player@example.com' } as any,
        authReady: true,
        signingIn: false,
        cloudSyncing: false,
        deckCount: 2,
        onSignInGoogle: () => {},
        onSignOutGoogle: () => {},
        onSyncNow: () => {},
        cloudSyncLimitReport: oversizedReport,
      })
    );
    assert.equal(oversizedSettingsHtml.includes('Sync Normal Entries (Oversized Kept Local)'), true);
    assert.equal(oversizedSettingsHtml.includes('Cloud sync limit notice:'), true);
    assert.equal(oversizedSettingsHtml.includes('incomplete or normalized'), true);

    // Recovery Preview renders non-blocking warning when recovered JSON deck exceeds Firestore limits
    const oversizedJsonRecovery = JSON.stringify({
      name: 'Recovered Oversized JSON',
      format: 'Eternal',
      archetype: 'Recovered',
      cards: [],
      unresolvedEntries: [
        { rawCardId: `recovered-${'q'.repeat(130)}`, quantity: 22 },
        ...Array.from({ length: 101 }, (_, idx) => ({
          rawCardId: `rec-slot-${idx}`,
          quantity: 1,
        })),
      ],
    });
    const recoveryBuilderHtml = renderToStaticMarkup(
      React.createElement(DeckBuilderView, {
        decks: [normalDeck],
        activeDeckId: normalDeck.id,
        cardsById,
        allCards: BATTLE_SPIRITS_CARDS,
        resolutionCatalog: catalog,
        onSelectDeck: () => {},
        onCreateDeck: () => {},
        onChangeDeckFormat: (_d: string, _f: GameFormat) => {},
        onRemoveIllegalCards: () => {},
        onDeleteDeck: () => {},
        onUpdateCardQty: () => {},
        onImportDeckEntries: () => {},
        onInspectCard: () => {},
        onBrowseCatalog: () => {},
        initialImporting: true,
        initialImportText: oversizedJsonRecovery,
      })
    );
    assert.equal(recoveryBuilderHtml.includes('Cloud sync limit notice:'), true);
    assert.equal(recoveryBuilderHtml.includes('Recovered Oversized JSON'), true);
  });
});
