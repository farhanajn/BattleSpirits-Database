import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { terminate } from 'firebase/firestore';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { User } from 'firebase/auth';
import { db } from '../src/firebase.ts';
import { setFirestoreCatalogSyncFrozenForTests } from '../src/utils/catalogSyncFreeze.ts';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card.ts';
import { AdminCatalogSection } from '../src/components/AdminCatalogSection.tsx';
import { resolveAdminStatusFromUser } from '../src/hooks/useAdmin.ts';
import {
  SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
  buildCatalogBackupBundle,
  computeCatalogDocumentStateHash,
  verifyCatalogBackupBundle,
  type CatalogBackupBundle,
  type CatalogImportBatchRecord,
  type CatalogRollbackAuditRecord,
} from '../src/utils/catalogBackupAndRollback.ts';
import {
  createEmptyAdminCatalogProvenanceState,
  extractVerifiedBackupProvenance,
  getSelectiveRollbackReadinessStatus,
  resolveBackupProvenanceForBatch,
  retainBatchManifestRecord,
} from '../src/utils/catalogBackupProvenance.ts';
import {
  createCatalogCloudSyncSessionCache,
  exportTargetedCatalogBackupFromFirestore,
  publishCatalogAdditionsToFirestore,
  rollbackCatalogBatchInFirestore,
  type FirestoreBackupRollbackAdapter,
  type PublishCatalogFirestoreAdapter,
} from '../src/utils/catalogCloudSync.ts';
import { clearCloudQuotaCooldown, markCloudQuotaExhausted } from '../src/utils/firestoreQuota.ts';
import { createRuntimeCatalogBackup } from '../server/catalogBackupRollbackService.ts';
import {
  assertConfinedRepairPath,
  runCatalogRepairBatch,
} from '../server/catalogRepairService.ts';
import {
  executeCatalogImport,
  loadCatalogScanState,
  reprocessAndRetryCatalogEntries,
  reprocessCachedCatalogEntries,
  resetCachedStateForTests,
  saveCatalogScanState,
  type CatalogScanState,
  type DiscoveredCardEntry,
  type DiscoveredSetRecord,
} from '../server/catalogSyncService.ts';
import { createRequireAdminMiddleware } from '../server/middleware/adminAuth.ts';
import { resetPublishedCatalogServerCacheForTests } from '../server/publishedCatalogCache.ts';
import { createServerApp } from '../server.ts';

if (typeof (globalThis as Record<string, unknown>).window === 'undefined') {
  (globalThis as Record<string, unknown>).window = {
    addEventListener: () => {},
    removeEventListener: () => {},
  };
}

const TEST_PROJECT_ID = 'totemic-day-3xq1s';
const TEST_DATABASE_ID = 'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0';

const ADMIN_USER = {
  uid: 'admin-owner-1',
  email: 'farhana.jn2000@gmail.com',
  emailVerified: true,
  claims: { admin: true },
};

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

function makeSet(setCode: string, overrides?: Partial<ProductSet>): ProductSet {
  return {
    setCode,
    name: `${setCode} Test Set`,
    jpName: '',
    category: 'Standard Booster',
    productType: 'Booster Set',
    releaseDate: '2026-08-01',
    formats: ['Standard', 'Eternal'],
    blockLabel: 'Standard',
    tagline: 'Test set tagline',
    featuredCardId: `${setCode.toLowerCase()}-001`,
    colors: ['Red'],
    totalCardsInSet: 2,
    wikiUrl: `https://battle-spirits.fandom.com/wiki/${setCode}`,
    isNumberOnly: false,
    ...overrides,
  };
}

function makeCard(
  id: string,
  setCode = '26RBS02',
  overrides?: Partial<BattleSpiritsCard>
): BattleSpiritsCard {
  return {
    id,
    cardNumber: id.toUpperCase(),
    name: `Card ${id}`,
    jpName: '',
    color: 'Red',
    colors: ['Red'],
    type: 'Spirit',
    subtypeLabel: 'Dragon',
    cost: 4,
    reduction: { Red: 1 },
    symbols: { Red: 1 },
    rarity: 'C',
    setCode,
    setName: `${setCode} Test Set`,
    formats: ['Standard', 'Eternal'],
    blockIcon: 'Standard',
    restriction: 'Unlimited',
    families: ['Terra Dragon'],
    levels: [{ level: 1, cores: 1, bp: 4000 }],
    effects: [{ timing: 'When Summoned', text: 'Draw 1 card.' }],
    effectLanguage: 'en',
    effectSource: 'community-wiki',
    unavailableFields: ['officialEnglishEffect'],
    keywords: [],
    flavorText: '',
    illustrator: 'Test Illustrator',
    artworkImage: `https://static.wikia.nocookie.net/battle-spirits/images/a/a1/${id}.png`,
    galleryImages: [],
    artVariant: 'dragon',
    wikiUrl: `https://battle-spirits.fandom.com/wiki/${id}`,
    rulings: [],
    isRevival: false,
    isToken: false,
    ...overrides,
  };
}

function makeReadyDiscoveryEntry(
  setCode: string,
  cardNumber: string,
  cardId: string
): DiscoveredCardEntry {
  const card = makeCard(cardId, setCode, { cardNumber });
  return {
    discoveryKey: `${setCode}::${cardNumber}`,
    card,
    sourceSetCode: setCode,
    sourceWikiTitle: card.name,
    alternateNames: [],
    rawArtworkFile: `${cardId}.png`,
    hasArtworkHint: true,
    incompleteFields: [],
    parseWarnings: [],
    classification: 'missing',
    matchSignals: ['Not found in current catalog'],
    matchConfidence: 0,
    metadataDeltas: [],
    approvedForImport: false,
    imported: false,
  };
}

function makeDiscoveredSet(setCode: string): DiscoveredSetRecord {
  return {
    ...makeSet(setCode),
    sources: ['2026_Standard'],
    isNumberOnly: false,
    inBsDatabase: false,
    scanStatus: 'completed',
    lastScanAt: '2026-10-01T00:00:00.000Z',
    lastError: null,
    discoveredCount: 1,
    existingCount: 0,
    missingCount: 1,
    updatedCount: 0,
    uncertainCount: 0,
    duplicateCount: 0,
    incompleteCount: 0,
    missingArtworkCount: 0,
  };
}

function makeFirestoreCardDoc(card: BattleSpiritsCard, uid = ADMIN_USER.uid): Record<string, unknown> {
  return {
    id: card.id,
    cardNumber: card.cardNumber,
    name: card.name,
    jpName: card.jpName || '',
    color: card.color,
    secondaryColor: card.secondaryColor || '',
    colors: card.colors,
    type: card.type,
    subtypeLabel: card.subtypeLabel || '',
    rarity: card.rarity,
    setCode: card.setCode,
    setName: card.setName,
    formats: card.formats,
    blockIcon: card.blockIcon || 'Standard',
    restriction: card.restriction,
    isRevival: Boolean(card.isRevival),
    isToken: Boolean(card.isToken),
    cost: Number(card.cost ?? 0),
    payloadJson: JSON.stringify(card),
    sourceTag: 'wiki-discovery-sync',
    missingArtwork: false,
    isPublished: true,
    importedByUid: uid,
    createdAt: { __type: 'timestamp', seconds: 1760000000, nanoseconds: 0 },
  };
}

function makeFirestoreSetDoc(set: ProductSet, uid = ADMIN_USER.uid): Record<string, unknown> {
  return {
    setCode: set.setCode,
    wikiTitle: set.setCode,
    name: set.name,
    jpName: set.jpName || '',
    category: set.category,
    productType: set.productType || 'Booster Set',
    releaseDate: set.releaseDate,
    formats: set.formats,
    blockLabel: set.blockLabel || 'Standard',
    tagline: set.tagline || '',
    featuredCardId: set.featuredCardId || '',
    colors: set.colors,
    totalCardsInSet: Number(set.totalCardsInSet || 1),
    wikiUrl: set.wikiUrl || '',
    sources: ['2026_Standard'],
    isNumberOnly: Boolean(set.isNumberOnly),
    scanStatus: 'completed',
    discoveredCount: 1,
    existingCount: 0,
    missingCount: 1,
    lastScanAt: '2026-10-01T00:00:00.000Z',
    isPublished: true,
    updatedByUid: uid,
    createdAt: { __type: 'timestamp', seconds: 1760000000, nanoseconds: 0 },
  };
}

function createInMemoryFirestoreAdapter(initial?: {
  sets?: Record<string, Record<string, unknown>>;
  cards?: Record<string, Record<string, unknown>>;
}): {
  adapter: FirestoreBackupRollbackAdapter & PublishCatalogFirestoreAdapter;
  setsMap: Map<string, Record<string, unknown>>;
  cardsMap: Map<string, Record<string, unknown>>;
  stats: {
    fetchByIdsCalls: Array<{ collection: string; ids: string[] }>;
    readCollectionCalls: number;
    writes: number;
    txReads: number;
  };
} {
  const setsMap = new Map<string, Record<string, unknown>>(
    Object.entries(initial?.sets || {}).map(([k, v]) => [k, structuredClone(v)])
  );
  const cardsMap = new Map<string, Record<string, unknown>>(
    Object.entries(initial?.cards || {}).map(([k, v]) => [k, structuredClone(v)])
  );
  const stats = {
    fetchByIdsCalls: [] as Array<{ collection: string; ids: string[] }>,
    readCollectionCalls: 0,
    writes: 0,
    txReads: 0,
  };

  const getMap = (col: 'catalogSets' | 'catalogCards') =>
    col === 'catalogSets' ? setsMap : cardsMap;

  const applyOp = (op: {
    type: 'set' | 'update' | 'delete';
    collectionName: 'catalogSets' | 'catalogCards';
    id: string;
    data?: Record<string, unknown>;
    payload?: Record<string, unknown>;
  }) => {
    const map = getMap(op.collectionName);
    stats.writes++;
    if (op.type === 'delete') {
      map.delete(op.id);
      return;
    }
    const existing = map.get(op.id) || {};
    const body = op.payload ?? op.data ?? {};
    if (op.type === 'set') {
      map.set(op.id, structuredClone(body));
    } else {
      map.set(op.id, { ...structuredClone(existing), ...structuredClone(body) });
    }
  };

  const adapter: FirestoreBackupRollbackAdapter & PublishCatalogFirestoreAdapter = {
    readCollection: async () => {
      stats.readCollectionCalls++;
      throw new Error('readCollection should never be called in targeted backup/sync');
    },
    fetchByIds: async (collectionName, ids) => {
      stats.fetchByIdsCalls.push({ collection: collectionName, ids: [...ids] });
      const map = getMap(collectionName);
      const found = new Map<string, Record<string, unknown>>();
      for (const id of ids) {
        const hit = map.get(id);
        if (hit) found.set(id, structuredClone(hit));
      }
      return {
        found,
        readOperations: ids.length > 0 ? Math.ceil(ids.length / 30) : 0,
      };
    },
    getDocument: async (collectionName, id) => {
      const hit = getMap(collectionName).get(id);
      return hit ? structuredClone(hit) : null;
    },
    commitWriteBatch: async (ops) => {
      for (const op of ops) {
        applyOp(op);
      }
    },
    commitOperations: async (ops) => {
      for (const op of ops) {
        applyOp(op);
      }
    },
    runInTransaction: async (fn) => {
      const staged: Array<{
        type: 'delete' | 'update' | 'set';
        collectionName: 'catalogSets' | 'catalogCards';
        id: string;
        data?: Record<string, unknown>;
      }> = [];
      const result = await fn({
        getDocument: async (collectionName, id) => {
          stats.txReads++;
          const hit = getMap(collectionName).get(id);
          return hit ? structuredClone(hit) : null;
        },
        applyOperations: (ops) => {
          staged.push(...ops);
        },
      });
      for (const op of staged) {
        applyOp(op);
      }
      return result;
    },
  };

  return { adapter, setsMap, cardsMap, stats };
}

async function withTestServer(
  stateFilePath: string,
  fn: (baseUrl: string) => Promise<void>
): Promise<void> {
  const adminMiddleware = createRequireAdminMiddleware({
    verifyToken: async (token: string) => {
      if (token === 'valid-admin-token') {
        return {
          uid: ADMIN_USER.uid,
          email: ADMIN_USER.email,
          emailVerified: true,
          isAnonymous: false,
          adminClaim: true,
          claims: { admin: true, email_verified: true },
        };
      }
      if (token === 'unverified-admin-token') {
        return {
          uid: 'unverified-uid',
          email: 'unverified@example.com',
          emailVerified: false,
          isAnonymous: false,
          adminClaim: true,
          claims: { admin: true, email_verified: false },
        };
      }
      throw new Error('Invalid or expired token');
    },
  });

  const app = await createServerApp({
    includeStaticOrVite: false,
    catalogStateFilePath: stateFilePath,
    adminMiddleware,
  });

  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    const addr = server.address() as AddressInfo;
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err?: Error) => (err ? reject(err) : resolve()))
    );
  }
}

describe('Phase A.4 — Final Import Authorization, Rollback Hardening, and Catalog Protection', () => {
  before(() => {
    setFirestoreCatalogSyncFrozenForTests(false);
  });

  beforeEach(() => {
    resetCachedStateForTests();
    resetPublishedCatalogServerCacheForTests();
    clearCloudQuotaCooldown();
    (globalThis as Record<string, unknown>).localStorage = createMemoryStorage();
  });

  after(async () => {
    setFirestoreCatalogSyncFrozenForTests(null);
    await terminate(db).catch(() => {});
  });

  it('rejects unbacked imports and defaults autoImport=false across runtime import and reprocess entrypoints', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsdb-a4-unbacked-'));
    try {
      const statePath = path.join(tmpDir, 'catalog-state.json');
      const state: CatalogScanState = {
        ...loadCatalogScanState(statePath),
        sets: {
          '26RBS90': makeDiscoveredSet('26RBS90'),
        },
        discoveredCards: {
          '26RBS90::26RBS90-001': makeReadyDiscoveryEntry('26RBS90', '26RBS90-001', '26rbs90-001'),
        },
      };
      saveCatalogScanState(state, statePath);

      // 1. Direct executeCatalogImport without provenance
      assert.throws(
        () =>
          executeCatalogImport(
            { setCodes: ['26RBS90'], includeMissing: true },
            { stateFilePath: statePath }
          ),
        /Import refused:/i
      );

      // 2. Rejects 'system' UID even when backup bundle is provided
      const backupOut = await createRuntimeCatalogBackup({
        stateFilePath: statePath,
        initiatedByUid: ADMIN_USER.uid,
        initiatedByEmail: ADMIN_USER.email,
        saveToDisk: true,
      });
      assert.throws(
        () =>
          executeCatalogImport(
            {
              setCodes: ['26RBS90'],
              includeMissing: true,
              initiatedByUid: 'system',
              backupId: backupOut.bundle.backupId,
              backupSha256: backupOut.bundle.manifest.payloadSha256,
              requireVerifiedBackup: true,
              verifiedBackupBundle: backupOut.bundle,
              projectId: TEST_PROJECT_ID,
              databaseId: TEST_DATABASE_ID,
            },
            { stateFilePath: statePath }
          ),
        /authenticated administrator UID|system/i
      );

      // 3. reprocessAndRetryCatalogEntries & reprocessCachedCatalogEntries default autoImport=false
      const reprocessDefaultRes = await reprocessAndRetryCatalogEntries(
        { setCodes: ['26RBS90'] },
        { stateFilePath: statePath }
      );
      assert.equal(reprocessDefaultRes.importResult, null);

      const cachedDefaultRes = reprocessCachedCatalogEntries(
        { setCodes: ['26RBS90'] },
        { stateFilePath: statePath }
      );
      assert.equal(cachedDefaultRes.importResult, null);

      // 4. autoImport: true without verified backup must reject BEFORE mutating catalog state
      await assert.rejects(
        () =>
          reprocessAndRetryCatalogEntries(
            { setCodes: ['26RBS90'], autoImport: true },
            { stateFilePath: statePath }
          ),
        /Import refused:/i
      );

      assert.throws(
        () =>
          reprocessCachedCatalogEntries(
            { setCodes: ['26RBS90'], autoImport: true },
            { stateFilePath: statePath }
          ),
        /Import refused:/i
      );

      const afterRejected = loadCatalogScanState(statePath);
      assert.equal(Object.keys(afterRejected.importedCards).length, 0);

      // 5. HTTP API routes enforce verified backup provenance and reprocess defaults autoImport=false
      await withTestServer(statePath, async (baseUrl) => {
        const importUnbacked = await fetch(`${baseUrl}/api/admin/catalog/import`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer valid-admin-token',
          },
          body: JSON.stringify({ setCodes: ['26RBS90'] }),
        });
        assert.equal(importUnbacked.status, 400);

        const importMissingBackupFile = await fetch(`${baseUrl}/api/admin/catalog/import`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer valid-admin-token',
          },
          body: JSON.stringify({
            setCodes: ['26RBS90'],
            backupId: 'nonexistent-backup-id',
            backupSha256: 'a'.repeat(64),
          }),
        });
        assert.equal(importMissingBackupFile.status, 400);

        const reprocessNoAuto = await fetch(`${baseUrl}/api/admin/catalog/reprocess`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer valid-admin-token',
          },
          body: JSON.stringify({ setCodes: ['26RBS90'] }),
        });
        assert.equal(reprocessNoAuto.status, 200);
        const reprocessNoAutoJson = (await reprocessNoAuto.json()) as { importResult: unknown };
        assert.equal(reprocessNoAutoJson.importResult, null);

        const reprocessAutoUnbacked = await fetch(`${baseUrl}/api/admin/catalog/reprocess`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer valid-admin-token',
          },
          body: JSON.stringify({ setCodes: ['26RBS90'], autoImport: true }),
        });
        assert.equal(reprocessAutoUnbacked.status, 400);

        const repairUnbacked = await fetch(`${baseUrl}/api/admin/catalog/repair`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer valid-admin-token',
          },
          body: JSON.stringify({ mode: 'all_incomplete' }),
        });
        assert.equal(repairUnbacked.status, 400);

        const importUnverifiedUser = await fetch(`${baseUrl}/api/admin/catalog/import`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer unverified-admin-token',
          },
          body: JSON.stringify({
            setCodes: ['26RBS90'],
            backupId: backupOut.bundle.backupId,
            backupSha256: backupOut.bundle.manifest.payloadSha256,
          }),
        });
        assert.equal(importUnverifiedUser.status, 403);
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('publishCatalogAdditionsToFirestore fails closed before any Firestore reads or writes on bad provenance or scope', async () => {
    const set1 = makeSet('26RBS91');
    const card1 = makeCard('26rbs91-001', '26RBS91');
    const outOfScopeCard = makeCard('26rbs92-001', '26RBS92');
    const { adapter, stats } = createInMemoryFirestoreAdapter();

    const fullBundle = await buildCatalogBackupBundle({
      backupMode: 'full',
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      source: 'firestore',
      exportedByUid: ADMIN_USER.uid,
      exportedByEmail: ADMIN_USER.email,
      catalogSets: [],
      catalogCards: [],
      catalogSetsState: { complete: true },
      catalogCardsState: { complete: true },
    });

    const targetedBundle = await buildCatalogBackupBundle({
      backupMode: 'targeted',
      scope: {
        targetSetCodes: ['26RBS91'],
        inspectedSetIds: ['26RBS91'],
        inspectedCardIds: ['26rbs91-001'],
      },
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      source: 'firestore',
      exportedByUid: ADMIN_USER.uid,
      exportedByEmail: ADMIN_USER.email,
      catalogSets: [],
      catalogCards: [],
      catalogSetsState: { complete: true },
      catalogCardsState: { complete: true },
    });

    // Missing/system UID -> 0 reads, 0 writes
    await assert.rejects(
      () =>
        publishCatalogAdditionsToFirestore(
          'system',
          [set1],
          [card1],
          {
            backupId: fullBundle.backupId,
            backupSha256: fullBundle.manifest.payloadSha256,
            verifiedBackupBundle: fullBundle,
            adapter,
          }
        ),
      /authenticated administrator UID/i
    );

    // idbPersisted: false -> 0 reads, 0 writes
    await assert.rejects(
      () =>
        publishCatalogAdditionsToFirestore(
          ADMIN_USER.uid,
          [set1],
          [card1],
          {
            idbPersisted: false,
            backupId: fullBundle.backupId,
            backupSha256: fullBundle.manifest.payloadSha256,
            verifiedBackupBundle: fullBundle,
            adapter,
          }
        ),
      /IndexedDB/i
    );

    // Missing expectedBackupScope without full bundle -> 0 reads, 0 writes
    await assert.rejects(
      () =>
        publishCatalogAdditionsToFirestore(
          ADMIN_USER.uid,
          [set1],
          [card1],
          {
            backupId: fullBundle.backupId,
            backupSha256: fullBundle.manifest.payloadSha256,
            adapter,
          }
        ),
      /expectedBackupScope|verifiedBackupBundle/i
    );

    // Invalid SHA-256 format -> 0 reads, 0 writes
    await assert.rejects(
      () =>
        publishCatalogAdditionsToFirestore(
          ADMIN_USER.uid,
          [set1],
          [card1],
          {
            backupId: fullBundle.backupId,
            backupSha256: 'not-a-sha256',
            verifiedBackupBundle: fullBundle,
            adapter,
          }
        ),
      /SHA-256/i
    );

    // Tampered bundle checksum -> 0 reads, 0 writes
    const tamperedBundle: CatalogBackupBundle = {
      ...fullBundle,
      manifest: {
        ...fullBundle.manifest,
        counts: { ...fullBundle.manifest.counts, catalogCards: 999 },
      },
    };
    await assert.rejects(
      () =>
        publishCatalogAdditionsToFirestore(
          ADMIN_USER.uid,
          [set1],
          [card1],
          {
            backupId: tamperedBundle.backupId,
            backupSha256: tamperedBundle.manifest.payloadSha256,
            verifiedBackupBundle: tamperedBundle,
            adapter,
          }
        ),
        /failed verification|checksum/i
    );

    // Wrong project/database -> 0 reads, 0 writes
    await assert.rejects(
      () =>
        publishCatalogAdditionsToFirestore(
          ADMIN_USER.uid,
          [set1],
          [card1],
          {
            backupId: fullBundle.backupId,
            backupSha256: fullBundle.manifest.payloadSha256,
            verifiedBackupBundle: fullBundle,
            projectId: 'wrong-project',
            adapter,
          }
        ),
      /failed verification|projectId/i
    );

    // Out-of-scope card blocked BEFORE fetchByIds reads
    await assert.rejects(
      () =>
        publishCatalogAdditionsToFirestore(
          ADMIN_USER.uid,
          [set1],
          [outOfScopeCard],
          {
            backupId: targetedBundle.backupId,
            backupSha256: targetedBundle.manifest.payloadSha256,
            verifiedBackupBundle: targetedBundle,
            expectedBackupScope: targetedBundle.scope,
            adapter,
          }
        ),
      /outside the active targeted backup scope/i
    );

    assert.equal(stats.fetchByIdsCalls.length, 0);
    assert.equal(stats.readCollectionCalls, 0);
    assert.equal(stats.writes, 0);
  });

  it('rollbackCatalogBatchInFirestore requires runInTransaction, treats 0-write already-deleted runs as already_rolled_back without invalidating cache, and blocks concurrent modifications inside transaction', async () => {
    const createdCard = makeCard('26rbs93-001', '26RBS93');
    const createdSet = makeSet('26RBS93');
    const createdCardDoc = makeFirestoreCardDoc(createdCard);
    const createdSetDoc = makeFirestoreSetDoc(createdSet);

    const backupBundle = await buildCatalogBackupBundle({
      backupMode: 'targeted',
      scope: {
        targetSetCodes: ['26RBS93'],
        inspectedSetIds: ['26RBS93'],
        inspectedCardIds: ['26rbs93-001'],
      },
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      source: 'firestore',
      exportedByUid: ADMIN_USER.uid,
      exportedByEmail: ADMIN_USER.email,
      catalogSets: [],
      catalogCards: [],
      catalogSetsState: { complete: true },
      catalogCardsState: { complete: true },
    });

    const postCardHash = await computeCatalogDocumentStateHash(createdCardDoc, { stripTimestamps: true });
    const postSetHash = await computeCatalogDocumentStateHash(createdSetDoc, { stripTimestamps: true });

    const manifest: CatalogImportBatchRecord = {
      batchId: 'cloud-batch-a4-tx-1',
      initiatedByUid: ADMIN_USER.uid,
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      createdAt: '2026-10-01T00:00:00.000Z',
      status: 'committed',
      backupId: backupBundle.backupId,
      backupSha256: backupBundle.manifest.payloadSha256,
      createdCardIds: [createdCard.id],
      updatedCardIds: [],
      createdSetCodes: [createdSet.setCode],
      updatedSetCodes: [],
      postImportCardHashes: { [createdCard.id]: postCardHash },
      postImportSetHashes: { [createdSet.setCode]: postSetHash },
    };

    // 1. Adapter without runInTransaction rejects BEFORE reads/writes with rejected audit & failed-precondition
    const auditSinkNoTx: CatalogRollbackAuditRecord[] = [];
    let noTxReads = 0;
    let noTxWrites = 0;
    const noTxAdapter: FirestoreBackupRollbackAdapter = {
      fetchByIds: async () => {
        noTxReads++;
        return { found: new Map(), readOperations: 1 };
      },
      getDocument: async () => {
        noTxReads++;
        return null;
      },
      commitOperations: async () => {
        noTxWrites++;
      },
    };

    await assert.rejects(
      () =>
        rollbackCatalogBatchInFirestore({
          adminUser: ADMIN_USER,
          batchManifest: manifest,
          requestedCardIds: [createdCard.id],
          requestedSetCodes: [createdSet.setCode],
          backup: backupBundle,
          confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
          confirmationBatchId: manifest.batchId,
          adapter: noTxAdapter,
          auditSink: auditSinkNoTx,
        }),
      (err: unknown) => {
        const e = err as { code?: string; message?: string };
        return e.code === 'failed-precondition' && /runInTransaction/i.test(e.message || '');
      }
    );
    assert.equal(noTxReads, 0);
    assert.equal(noTxWrites, 0);
    assert.equal(auditSinkNoTx[0]?.status, 'rejected');

    // 2. Concurrent modification occurring BETWEEN pre-fetch and inside transaction aborts cleanly without delete
    const { adapter: raceAdapter, cardsMap: raceCards, setsMap: raceSets } =
      createInMemoryFirestoreAdapter({
        cards: { [createdCard.id]: createdCardDoc },
        sets: { [createdSet.setCode]: createdSetDoc },
      });

    let mutatedBetweenPrefetchAndTx = false;
    const origRunInTx = raceAdapter.runInTransaction!;
    raceAdapter.runInTransaction = async (fn) => {
      if (!mutatedBetweenPrefetchAndTx) {
        mutatedBetweenPrefetchAndTx = true;
        const existing = raceCards.get(createdCard.id)!;
        raceCards.set(createdCard.id, { ...existing, name: 'Concurrently Edited In Race' });
      }
      return origRunInTx(fn);
    };

    await assert.rejects(
      () =>
        rollbackCatalogBatchInFirestore({
          adminUser: ADMIN_USER,
          batchManifest: manifest,
          requestedCardIds: [createdCard.id],
          requestedSetCodes: [createdSet.setCode],
          backup: backupBundle,
          confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
          confirmationBatchId: manifest.batchId,
          adapter: raceAdapter,
        }),
      (err: unknown) => {
        const e = err as { code?: string; auditRecord?: CatalogRollbackAuditRecord };
        return (
          e.code === 'aborted' &&
          e.auditRecord?.status === 'concurrent_modification_conflict' &&
          Boolean(e.auditRecord?.conflictedCardIds?.includes(createdCard.id))
        );
      }
    );
    assert.equal(raceCards.get(createdCard.id)?.name, 'Concurrently Edited In Race');
    assert.ok(raceSets.has(createdSet.setCode));

    // 3. Inside-transaction sees all docs already deleted -> reports already_rolled_back & skips cache invalidation
    const { adapter: goneInTxAdapter, cardsMap: goneCards, setsMap: goneSets } =
      createInMemoryFirestoreAdapter({
        cards: { [createdCard.id]: createdCardDoc },
        sets: { [createdSet.setCode]: createdSetDoc },
      });
    let cacheInvalidations = 0;
    const origGoneTx = goneInTxAdapter.runInTransaction!;
    goneInTxAdapter.runInTransaction = async (fn) => {
      goneCards.delete(createdCard.id);
      goneSets.delete(createdSet.setCode);
      return origGoneTx(fn);
    };

    const goneAudit = await rollbackCatalogBatchInFirestore({
      adminUser: ADMIN_USER,
      batchManifest: manifest,
      requestedCardIds: [createdCard.id],
      requestedSetCodes: [createdSet.setCode],
      backup: backupBundle,
      confirmation: SELECTIVE_ROLLBACK_CONFIRMATION_PHRASE,
      confirmationBatchId: manifest.batchId,
      adapter: goneInTxAdapter,
      invalidateServerCache: () => {
        cacheInvalidations++;
      },
    });
    assert.equal(goneAudit.status, 'already_rolled_back');
    assert.equal(goneAudit.deletedCardIds.length, 0);
    assert.equal(cacheInvalidations, 0);
  });

  it('hardens catalog repair routes, blocks unauthorized static public/cards.json edits, preserves byte-for-byte on 0 repairs, and rejects path traversal', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsdb-a4-repair-'));
    try {
      const statePath = path.join(tmpDir, 'catalog-state.json');
      const repairStatePath = path.join(tmpDir, 'repair-state.json');
      const backupDir = path.join(tmpDir, 'backups');
      const publicJsonPath = path.join(tmpDir, 'cards.json');

      const sampleCard = makeCard('26rbs94-001', '26RBS94');
      const initialPublicPayload = JSON.stringify({
        version: 1,
        generatedAt: '2026-10-01T00:00:00.000Z',
        cards: [sampleCard],
      });
      fs.writeFileSync(publicJsonPath, initialPublicPayload, 'utf8');
      const initialHash = crypto.createHash('sha256').update(initialPublicPayload).digest('hex');

      const initialState: CatalogScanState = {
        ...loadCatalogScanState(statePath),
        sets: {},
        discoveredCards: {},
      };
      saveCatalogScanState(initialState, statePath);

      const runtimeBackup = await createRuntimeCatalogBackup({
        stateFilePath: statePath,
        initiatedByUid: ADMIN_USER.uid,
        initiatedByEmail: ADMIN_USER.email,
        saveToDisk: true,
      });

      // Path traversal confinement tests
      assert.throws(() => assertConfinedRepairPath('../etc/passwd', 'repairStatePath'), /path traversal/i);
      assert.throws(() => assertConfinedRepairPath('/etc/passwd', 'publicCardsJsonPath'), /escapes allowed/i);

      await assert.rejects(
        () =>
          runCatalogRepairBatch(
            {
              mode: 'all_incomplete',
              initiatedByUid: ADMIN_USER.uid,
              backupId: runtimeBackup.bundle.backupId,
              backupSha256: runtimeBackup.bundle.manifest.payloadSha256,
              requireVerifiedBackup: true,
              verifiedBackupBundle: runtimeBackup.bundle,
              projectId: TEST_PROJECT_ID,
              databaseId: TEST_DATABASE_ID,
            },
            {
              stateFilePath: statePath,
              repairStatePath: `${tmpDir}/../escape.json`,
              publicCardsJsonPath: publicJsonPath,
              backupDir,
            }
          ),
        /path traversal|escapes allowed/i
      );

      // Missing backup provenance throws in runCatalogRepairBatch
      await assert.rejects(
        () =>
          runCatalogRepairBatch(
            { mode: 'all_incomplete' },
            {
              stateFilePath: statePath,
              repairStatePath,
              publicCardsJsonPath: publicJsonPath,
              backupDir,
            }
          ),
        /Import refused:|verified/i
      );

      // updatePublicCardsJson: true without authorizeStaticCatalogWrite: true throws
      await assert.rejects(
        () =>
          runCatalogRepairBatch(
            {
              mode: 'all_incomplete',
              updatePublicCardsJson: true,
              initiatedByUid: ADMIN_USER.uid,
              backupId: runtimeBackup.bundle.backupId,
              backupSha256: runtimeBackup.bundle.manifest.payloadSha256,
              requireVerifiedBackup: true,
              verifiedBackupBundle: runtimeBackup.bundle,
              projectId: TEST_PROJECT_ID,
              databaseId: TEST_DATABASE_ID,
            },
            {
              stateFilePath: statePath,
              repairStatePath,
              publicCardsJsonPath: publicJsonPath,
              backupDir,
              existingCardsProvider: () => [sampleCard],
            }
          ),
        /authorizeStaticCatalogWrite|disabled/i
      );

      // Even WITH authorizeStaticCatalogWrite: true, 0 repaired cards must preserve target file byte-for-byte
      const zeroRepairRes = await runCatalogRepairBatch(
        {
          mode: 'all_incomplete',
          updatePublicCardsJson: true,
          authorizeStaticCatalogWrite: true,
          initiatedByUid: ADMIN_USER.uid,
          backupId: runtimeBackup.bundle.backupId,
          backupSha256: runtimeBackup.bundle.manifest.payloadSha256,
          requireVerifiedBackup: true,
          verifiedBackupBundle: runtimeBackup.bundle,
          projectId: TEST_PROJECT_ID,
          databaseId: TEST_DATABASE_ID,
        },
        {
          stateFilePath: statePath,
          repairStatePath,
          publicCardsJsonPath: publicJsonPath,
          backupDir,
          existingCardsProvider: () => [sampleCard],
        }
      );
      assert.equal(zeroRepairRes.stats.repairedCards, 0);
      const afterHash = crypto
        .createHash('sha256')
        .update(fs.readFileSync(publicJsonPath, 'utf8'))
        .digest('hex');
      assert.equal(afterHash, initialHash);

      // HTTP /api/admin/catalog/repair validations
      await withTestServer(statePath, async (baseUrl) => {
        const badModeRes = await fetch(`${baseUrl}/api/admin/catalog/repair`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer valid-admin-token',
          },
          body: JSON.stringify({
            mode: 'totally_bogus_mode',
            backupId: runtimeBackup.bundle.backupId,
            backupSha256: runtimeBackup.bundle.manifest.payloadSha256,
          }),
        });
        assert.equal(badModeRes.status, 400);

        const pathOverrideRes = await fetch(`${baseUrl}/api/admin/catalog/repair`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer valid-admin-token',
          },
          body: JSON.stringify({
            mode: 'all_incomplete',
            publicCardsJsonPath: '/tmp/evil.json',
            backupId: runtimeBackup.bundle.backupId,
            backupSha256: runtimeBackup.bundle.manifest.payloadSha256,
          }),
        });
        assert.equal(pathOverrideRes.status, 400);

        const unauthStaticWriteRes = await fetch(`${baseUrl}/api/admin/catalog/repair`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer valid-admin-token',
          },
          body: JSON.stringify({
            mode: 'all_incomplete',
            updatePublicCardsJson: true,
            backupId: runtimeBackup.bundle.backupId,
            backupSha256: runtimeBackup.bundle.manifest.payloadSha256,
          }),
        });
        assert.equal(unauthStaticWriteRes.status, 403);
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports multi-round provenance lookup, rolled_back status updates, IndexedDB fail-closed gating, and AdminCatalogSection rendering checks', async () => {
    const b0 = await buildCatalogBackupBundle({
      backupMode: 'targeted',
      scope: {
        targetSetCodes: ['26RBS95'],
        inspectedSetIds: ['26RBS95'],
        inspectedCardIds: ['26rbs95-001'],
      },
      createdAt: '2026-10-01T00:00:00.000Z',
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      source: 'firestore',
      exportedByUid: ADMIN_USER.uid,
      exportedByEmail: ADMIN_USER.email,
      catalogSets: [],
      catalogCards: [],
      catalogSetsState: { complete: true },
      catalogCardsState: { complete: true },
    });
    const b1 = await buildCatalogBackupBundle({
      backupMode: 'targeted',
      scope: {
        targetSetCodes: ['26RBS96'],
        inspectedSetIds: ['26RBS96'],
        inspectedCardIds: ['26rbs96-001'],
      },
      createdAt: '2026-10-01T01:00:00.000Z',
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      source: 'firestore',
      exportedByUid: ADMIN_USER.uid,
      exportedByEmail: ADMIN_USER.email,
      catalogSets: [],
      catalogCards: [],
      catalogSetsState: { complete: true },
      catalogCardsState: { complete: true },
    });

    const v0 = await verifyCatalogBackupBundle(b0, {
      expectedProjectId: TEST_PROJECT_ID,
      expectedDatabaseId: TEST_DATABASE_ID,
      expectedSource: 'firestore',
    });
    const v1 = await verifyCatalogBackupBundle(b1, {
      expectedProjectId: TEST_PROJECT_ID,
      expectedDatabaseId: TEST_DATABASE_ID,
      expectedSource: 'firestore',
    });

    const p0 = extractVerifiedBackupProvenance(b0, v0, 'firestore')!;
    const p1 = extractVerifiedBackupProvenance(b1, v1, 'firestore')!;

    const m0: CatalogImportBatchRecord = {
      batchId: 'batch-round-0',
      initiatedByUid: ADMIN_USER.uid,
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      createdAt: '2026-10-01T00:05:00.000Z',
      status: 'committed',
      backupId: b0.backupId,
      backupSha256: b0.manifest.payloadSha256,
      createdCardIds: ['26rbs95-001'],
      updatedCardIds: [],
      createdSetCodes: ['26RBS95'],
      updatedSetCodes: [],
    };
    const m1: CatalogImportBatchRecord = {
      batchId: 'batch-round-1',
      initiatedByUid: ADMIN_USER.uid,
      projectId: TEST_PROJECT_ID,
      databaseId: TEST_DATABASE_ID,
      createdAt: '2026-10-01T01:05:00.000Z',
      status: 'committed',
      backupId: b1.backupId,
      backupSha256: b1.manifest.payloadSha256,
      createdCardIds: ['26rbs96-001'],
      updatedCardIds: [],
      createdSetCodes: ['26RBS96'],
      updatedSetCodes: [],
    };

    const state = {
      ...createEmptyAdminCatalogProvenanceState(),
      firestoreVerifiedBackup: p1,
      firestoreBatchManifests: [m1, m0],
      indexedDbAvailable: true,
    };

    // Selecting older batch M0 resolves B0 from stored/available backups even when active backup is B1
    const resolvedForM0 = resolveBackupProvenanceForBatch(state, 'firestore', m0, [p0, p1]);
    assert.equal(resolvedForM0?.backupId, b0.backupId);

    const readinessM0 = getSelectiveRollbackReadinessStatus(state, 'firestore', m0.batchId, [p0, p1]);
    assert.equal(readinessM0.ready, true);
    assert.equal(readinessM0.matchedBackupId, b0.backupId);

    // IndexedDB unavailable blocks selective rollback readiness
    const readinessNoIdb = getSelectiveRollbackReadinessStatus(
      {
        ...state,
        indexedDbAvailable: false,
        indexedDbError: 'IndexedDB permission denied',
      },
      'firestore',
      m0.batchId,
      [p0, p1]
    );
    assert.equal(readinessNoIdb.ready, false);
    assert.match(readinessNoIdb.reason, /IndexedDB/i);

    // Marking manifest as rolled_back updates manifest list and blocks duplicate rollback readiness
    const rolledManifest: CatalogImportBatchRecord = {
      ...m0,
      status: 'rolled_back',
      rolledBackAt: '2026-10-01T02:00:00.000Z',
      rollbackId: 'rollback-firestore-test-1',
    };
    const updatedManifests = retainBatchManifestRecord(state.firestoreBatchManifests, rolledManifest);
    const readinessAfterRollback = getSelectiveRollbackReadinessStatus(
      { ...state, firestoreBatchManifests: updatedManifests },
      'firestore',
      m0.batchId,
      [p0, p1]
    );
    assert.equal(readinessAfterRollback.ready, false);
    assert.match(readinessAfterRollback.reason, /rolled_back/i);

    // AdminCatalogSection remains fail-closed for null / non-admin callers
    const htmlGuest = renderToStaticMarkup(
      React.createElement(AdminCatalogSection, {
        currentUser: null,
        authReady: true,
      })
    );
    assert.equal(htmlGuest, '');

    const adminUiSource = fs.readFileSync(
      path.resolve('src/components/AdminCatalogSection.tsx'),
      'utf8'
    );
    assert.match(adminUiSource, /role="alert"/);
    assert.match(adminUiSource, /indexedDbAvailable === false/);
  });

  it('resolveAdminStatusFromUser enforces verified email before granting admin status', async () => {
    const makeFakeUser = (overrides: {
      uid?: string;
      email?: string | null;
      emailVerified?: boolean;
      isAnonymous?: boolean;
      claims?: Record<string, unknown>;
    }): User =>
      ({
        uid: overrides.uid ?? 'user-1',
        email: overrides.email ?? 'admin@example.com',
        emailVerified: overrides.emailVerified ?? true,
        isAnonymous: overrides.isAnonymous ?? false,
        getIdTokenResult: async () => ({
          token: 'mock-token',
          authTime: '2026-10-01T00:00:00Z',
          issuedAtTime: '2026-10-01T00:00:00Z',
          expirationTime: '2026-10-02T00:00:00Z',
          signInProvider: 'password',
          signInSecondFactor: null,
          claims: (overrides.claims ?? { admin: true }) as Record<string, string | boolean>,
        }),
      }) as unknown as User;

    assert.equal(
      await resolveAdminStatusFromUser(makeFakeUser({ emailVerified: false, claims: { admin: true } }), {
        hasFirestoreAdminRecord: async () => true,
      }),
      false
    );

    assert.equal(
      await resolveAdminStatusFromUser(
        makeFakeUser({ emailVerified: true, claims: { admin: true, email_verified: false } }),
        { hasFirestoreAdminRecord: async () => true }
      ),
      false
    );

    assert.equal(
      await resolveAdminStatusFromUser(
        makeFakeUser({ isAnonymous: true, emailVerified: true, claims: { admin: true } }),
        { hasFirestoreAdminRecord: async () => true }
      ),
      false
    );

    assert.equal(
      await resolveAdminStatusFromUser(
        makeFakeUser({ emailVerified: true, claims: { admin: true, email_verified: true } }),
        { hasFirestoreAdminRecord: async () => false }
      ),
      true
    );
  });

  it('targeted backup preserves <= 30-ID chunking, performs zero full-collection reads, and honors quota cooldown gating', async () => {
    const cardIds = Array.from({ length: 65 }, (_, i) => `26rbs97-${String(i + 1).padStart(3, '0')}`);
    const existingCard = makeCard(cardIds[0], '26RBS97');
    const { adapter, stats } = createInMemoryFirestoreAdapter({
      cards: { [existingCard.id]: makeFirestoreCardDoc(existingCard) },
      sets: { '26RBS97': makeFirestoreSetDoc(makeSet('26RBS97')) },
    });

    const out = await exportTargetedCatalogBackupFromFirestore(
      ADMIN_USER,
      {
        targetSetCodes: ['26RBS97'],
        cardIds,
      },
      { adapter }
    );
    assert.equal(out.verification.valid, true);
    assert.equal(stats.readCollectionCalls, 0);
    assert.ok(stats.fetchByIdsCalls.length >= 4); // 1 set query + 3 card chunks (30 + 30 + 5)
    for (const call of stats.fetchByIdsCalls) {
      assert.ok(call.ids.length <= 30);
    }

    // Active quota cooldown skips targeted cloud reads
    markCloudQuotaExhausted();
    const { adapter: cooldownAdapter, stats: cooldownStats } = createInMemoryFirestoreAdapter();
    const sessionCache = createCatalogCloudSyncSessionCache();
    const cooledBackup = await exportTargetedCatalogBackupFromFirestore(
      ADMIN_USER,
      { targetSetCodes: ['26RBS97'], cardIds: [cardIds[0]] },
      { adapter: cooldownAdapter, sessionCache }
    );
    assert.equal(cooledBackup.verification.valid, false);
    assert.equal(cooledBackup.bundle.status, 'failed');
    assert.equal(cooldownStats.fetchByIdsCalls.length, 0);
    assert.equal(cooldownStats.writes, 0);

    // Clear cooldown before ending test
    clearCloudQuotaCooldown();
  });
});
