import assert from 'node:assert/strict';
import test, { after, beforeEach, describe } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { IdTokenResult, User } from 'firebase/auth';
import { terminate } from 'firebase/firestore';
import { db } from '../src/firebase.ts';
import { BATTLE_SPIRITS_CARDS } from '../src/data/cards.ts';
import type { BattleSpiritsCard, Deck } from '../src/types/card.ts';
import { DeckBuilderView } from '../src/components/DeckBuilderView.tsx';
import {
  CloudQuotaWarningBanner,
  SettingsView,
  computeCanRenderAdminTools,
} from '../src/components/SettingsView.tsx';
import { resolveAdminStatusFromUser } from '../src/hooks/useAdmin.ts';
import {
  clearCloudQuotaCooldown,
  isCloudQuotaCooldownActive,
  markCloudQuotaExhausted,
} from '../src/utils/firestoreQuota.ts';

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

function makeMockUser(overrides: {
  uid?: string;
  email?: string | null;
  emailVerified?: boolean;
  claims?: Record<string, unknown>;
}): User {
  const tokenResult = {
    token: 'mock-id-token',
    expirationTime: new Date(Date.now() + 3600_000).toISOString(),
    authTime: new Date().toISOString(),
    issuedAtTime: new Date().toISOString(),
    signInProvider: 'google.com',
    signInSecondFactor: null,
    claims: {
      email: overrides.email ?? undefined,
      email_verified: overrides.emailVerified ?? true,
      ...(overrides.claims ?? {}),
    },
  } as unknown as IdTokenResult;

  return {
    uid: overrides.uid ?? 'user-123',
    email: overrides.email === undefined ? 'player@example.com' : overrides.email,
    emailVerified: overrides.emailVerified ?? true,
    isAnonymous: false,
    displayName: 'Test Player',
    photoURL: '',
    getIdToken: async () => 'mock-id-token',
    getIdTokenResult: async () => tokenResult,
  } as unknown as User;
}

describe('Deck Folders Removal & Admin-Only Firestore Quota Warning', () => {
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

  test('DeckBuilderView renders all saved decks directly (including legacy folderId/category decks) without folder UI', () => {
    const cardsById: Record<string, BattleSpiritsCard> = Object.fromEntries(
      BATTLE_SPIRITS_CARDS.map((card) => [card.id, card])
    );
    const sampleCard = BATTLE_SPIRITS_CARDS[0];

    const decks: Deck[] = [
      {
        id: 'deck-standard-1',
        name: 'Genesis Pulse',
        format: 'Standard',
        archetype: 'Genesis Tempo',
        updatedAt: '2026-11-20',
        entries: sampleCard ? [{ cardId: sampleCard.id, quantity: 3 }] : [],
      },
      {
        id: 'deck-legacy-foldered',
        name: 'Legacy Siegfried List',
        format: 'Eternal',
        archetype: 'Red Dragon',
        folderId: 'folder-legacy-meta',
        category: 'Tournament Meta',
        updatedAt: '2026-10-15',
        entries: sampleCard ? [{ cardId: sampleCard.id, quantity: 2 }] : [],
      },
    ];

    const html = renderToStaticMarkup(
      React.createElement(DeckBuilderView, {
        decks,
        activeDeckId: 'deck-legacy-foldered',
        cardsById,
        onSelectDeck: () => {},
        onCreateDeck: () => {},
        onChangeDeckFormat: () => {},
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

    // All saved decks are accessible directly in main Deck Library
    assert.ok(html.includes('Saved Decks'));
    assert.ok(html.includes('Genesis Pulse'));
    assert.ok(html.includes('Legacy Siegfried List'));

    // Folder management & assignment UI are completely removed
    const removedFolderStrings = [
      'New Folder',
      'Uncategorized',
      'Folder / Category',
      'active-deck-folder-select',
      'new-deck-folder',
      'import-deck-folder',
      'deck-folder-name',
      'Remove Folder',
      'Create Folder',
    ];
    for (const forbidden of removedFolderStrings) {
      assert.equal(
        html.includes(forbidden),
        false,
        `DeckBuilderView must not render folder UI text: ${forbidden}`
      );
    }

    // Core Saved Decks & Cloud Sync actions remain intact
    for (const required of [
      'Test Hand',
      'Import List',
      'New Deck',
      'Target Format',
      'Download Decklist',
      'Copy Deck List',
      'Share Deck',
      'Export Deck',
      'Delete Deck',
      'Saved to Google Cloud',
    ]) {
      assert.ok(html.includes(required), `DeckBuilderView missing required control: ${required}`);
    }
  });

  test('SettingsView hides Firestore quota warning and Firebase Console/Upgrade links for non-admin users while keeping quota cooldown active', () => {
    markCloudQuotaExhausted(60_000);
    assert.equal(isCloudQuotaCooldownActive(), true);

    const quotaWarningStrings = [
      'Cloud sync paused',
      'Firestore daily free-tier quota exceeded',
      'Spark / Enterprise Quota Info',
      'Open Firebase Console',
    ];

    // 1. Signed-out visitor
    const loggedOutHtml = renderToStaticMarkup(
      React.createElement(SettingsView, {
        currentUser: null,
        authReady: true,
        isAdmin: false,
        adminLoading: false,
        signingIn: false,
        cloudSyncing: false,
        deckCount: 5,
        onSignInGoogle: () => {},
        onSignOutGoogle: () => {},
        onSyncNow: () => {},
      })
    );
    assert.ok(loggedOutHtml.includes('Deck Library &amp; Cloud Sync'));
    assert.ok(loggedOutHtml.includes('Saved Decks'));
    assert.equal(loggedOutHtml.includes('Deck Folders'), false);
    for (const hiddenText of quotaWarningStrings) {
      assert.equal(
        loggedOutHtml.includes(hiddenText),
        false,
        `Signed-out visitor must not see quota warning text: ${hiddenText}`
      );
    }

    // 2. Signed-in regular (non-admin) user, even if isAdmin prop is spoofed
    const regularUser = makeMockUser({
      uid: 'regular-player-99',
      email: 'duelist@example.com',
      emailVerified: true,
      claims: { admin: false },
    });
    const regularUserHtml = renderToStaticMarkup(
      React.createElement(SettingsView, {
        currentUser: regularUser,
        authReady: true,
        isAdmin: true,
        adminLoading: false,
        signingIn: false,
        cloudSyncing: false,
        deckCount: 5,
        onSignInGoogle: () => {},
        onSignOutGoogle: () => {},
        onSyncNow: () => {},
      })
    );
    assert.ok(regularUserHtml.includes('Deck Library &amp; Cloud Sync'));
    assert.ok(regularUserHtml.includes('Cloud Sync Paused Until Daily Reset'));
    assert.equal(regularUserHtml.includes('Deck Folders'), false);
    for (const hiddenText of quotaWarningStrings) {
      assert.equal(
        regularUserHtml.includes(hiddenText),
        false,
        `Non-admin user must not see quota warning text: ${hiddenText}`
      );
    }

    // 3. Admin account while auth/admin verification is still loading
    const adminUser = makeMockUser({
      uid: 'admin-uid-1',
      email: 'farhana.jn2000@gmail.com',
      emailVerified: true,
      claims: { admin: true },
    });
    const loadingHtml = renderToStaticMarkup(
      React.createElement(SettingsView, {
        currentUser: adminUser,
        authReady: true,
        isAdmin: true,
        adminLoading: true,
        signingIn: false,
        cloudSyncing: false,
        deckCount: 5,
        onSignInGoogle: () => {},
        onSignOutGoogle: () => {},
        onSyncNow: () => {},
      })
    );
    for (const hiddenText of quotaWarningStrings) {
      assert.equal(
        loadingHtml.includes(hiddenText),
        false,
        `Loading state must not flash quota warning text: ${hiddenText}`
      );
    }
  });

  test('Verified admin resolution enables CloudQuotaWarningBanner with full quota message and upgrade/console links', async () => {
    const adminUser = makeMockUser({
      uid: 'verified-admin-uid',
      email: 'farhana.jn2000@gmail.com',
      emailVerified: true,
      claims: { admin: true },
    });
    const regularUser = makeMockUser({
      uid: 'regular-user-uid',
      email: 'regular@example.com',
      emailVerified: true,
      claims: {},
    });

    const isAdminVerified = await resolveAdminStatusFromUser(adminUser, {
      hasFirestoreAdminRecord: async () => false,
    });
    const isRegularVerified = await resolveAdminStatusFromUser(regularUser, {
      hasFirestoreAdminRecord: async () => false,
    });

    assert.equal(isAdminVerified, true);
    assert.equal(isRegularVerified, false);

    assert.equal(
      computeCanRenderAdminTools({
        authReady: true,
        currentUser: adminUser,
        hookAdminLoading: false,
        parentAdminLoading: false,
        verifiedHookAdmin: isAdminVerified,
        parentIsAdmin: true,
      }),
      true
    );

    assert.equal(
      computeCanRenderAdminTools({
        authReady: true,
        currentUser: regularUser,
        hookAdminLoading: false,
        parentAdminLoading: false,
        verifiedHookAdmin: isRegularVerified,
        parentIsAdmin: false,
      }),
      false
    );

    const adminBannerHtml = renderToStaticMarkup(React.createElement(CloudQuotaWarningBanner));
    assert.ok(adminBannerHtml.includes('Cloud sync paused'));
    assert.ok(adminBannerHtml.includes('Firestore daily free-tier quota exceeded.'));
    assert.ok(
      adminBannerHtml.includes(
        'Your decks remain safely saved on this device. Free daily quota resets tomorrow (midnight Pacific Time).'
      )
    );
    assert.ok(adminBannerHtml.includes('Spark / Enterprise Quota Info'));
    assert.ok(adminBannerHtml.includes('Open Firebase Console'));
  });
});
