import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card.ts';
import {
  ImportSafeguardError,
  VERIFIED_BANDAI_PRODUCT_REGISTRY,
  assertSafeguardPass,
  parseCardNumberFace,
  reconcileManifestAgainstCatalog,
  resolveDisplayPrimaryName,
  validateCatalogWideSafeguards,
  validateOfficialProductIdentity,
  validateProductSetMetadata,
  validateReprintAssociation,
  validateTranslationProvenance,
  validateVerificationHonesty,
} from '../src/utils/importQualitySafeguards.ts';
import {
  validateCatalogImport,
} from '../server/catalogSyncService.ts';
import os from 'node:os';
import {
  INITIAL_FILTER_STATE,
  filterCatalogCards,
  getCardMemberSetCodes,
  matchesCardSetMembership,
} from '../src/utils/cardFilterNormalization.ts';
import { computeCardCountsBySetCode } from '../src/utils/unifiedSearch.ts';

const ROOT = process.cwd();
const CATALOG_GZ = path.join(ROOT, 'public', 'cards.json.gz');
const CATALOG_META = path.join(ROOT, 'public', 'cards.json.gz.meta.json');

const BASELINE_RAW_SHA256 = '12b4ceb330e98096d81a9ed6007c3bfe80283b64cdb3640cc1ffc9d94420643d';
const BASELINE_GZ_SHA256 = 'e4103f3ccfb4e0e2aa9d0bd134fe43c74d57ce7c7f226c7f30222c8316f05d85';
const BASELINE_META_SHA256 = 'e2d2e5a432bba869471f7cb4333e8568c5870d387e093217733f60163687fccf';

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

const gz = fs.readFileSync(CATALOG_GZ);
const raw = zlib.gunzipSync(gz);
const metaBuf = fs.readFileSync(CATALOG_META);
const data = JSON.parse(raw.toString('utf8')) as {
  cards: BattleSpiritsCard[];
  sets: ProductSet[];
};
const byId = new Map(data.cards.map((c) => [c.id, c]));

const BASE_FILTER = {
  ...INITIAL_FILTER_STATE,
  sortBy: 'number' as const,
};

test('P6.7.24.12 baseline catalog integrity & zero-drift verification', () => {
  assert.equal(sha256(raw), BASELINE_RAW_SHA256);
  assert.equal(sha256(gz), BASELINE_GZ_SHA256);
  assert.equal(sha256(metaBuf), BASELINE_META_SHA256);
  assert.equal(data.cards.length, 15_703);
  assert.equal(new Set(data.cards.map((c) => c.id)).size, 15_703);
  assert.equal(data.sets.length, 329);

  // Live catalog passes all structural safeguards (explicitly noting narrowly scoped historical exceptions)
  const wide = validateCatalogWideSafeguards(data.cards, {
    allowLegacyCompleteWithUnavailable: true,
    allowLegacyPb39IllustratorUnavailable: true,
  });
  assert.equal(wide.ok, true, JSON.stringify(wide.errors.slice(0, 5)));
  assert.equal(wide.summary?.assocBearingCount, 46);

  // All 19 verified card-containing sets (non-empty jpName & native cards > 0) pass ProductSet metadata checks
  const verifiedSets = data.sets.filter(
    (s) => Boolean(s.jpName?.trim()) && data.cards.some((c) => c.setCode === s.setCode)
  );
  assert.ok(verifiedSets.length >= 19, `Expected >= 19 verified sets, got ${verifiedSets.length}`);
  for (const s of verifiedSets) {
    const res = validateProductSetMetadata(s, data.cards, {
      verifiedJpName: s.jpName,
      isVerifiedSet: true,
    });
    assert.equal(res.ok, true, `${s.setCode} metadata failed: ${JSON.stringify(res.errors)}`);
  }

  // Exact backup check when /tmp/p672412-backup exists
  const bGz = '/tmp/p672412-backup/cards.json.gz';
  if (fs.existsSync(bGz)) {
    assert.equal(sha256(fs.readFileSync(bGz)), BASELINE_GZ_SHA256);
    assert.equal(sha256(gz), BASELINE_GZ_SHA256);
  }
});

test('P6.7.24.12 case 1: detects wrong Bandai product ID and accepts verified PB05/PB08/PB09/PB33 IDs', () => {
  // Reject prodid=62153 (CB13) when expecting PB09
  const bad = validateOfficialProductIdentity({
    expectedSetCode: 'PB09',
    requestedProdId: '62153',
    resolvedOfficialName: '[CB13]コラボブースター ガンダム 宇宙を駆ける戦士',
    sourceUrl: 'https://www.battlespirits.com/cardlist/index.php?search=true&freewords=&prodid=62153',
    httpStatus: 200,
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.code === 'PRODUCT_ID_MISMATCH'));
  assert.ok(bad.errors.some((e) => e.code === 'PRODUCT_ID_REGISTRY_MISMATCH'));
  assert.ok(bad.errors.some((e) => e.code === 'PRODUCT_ID_BELONGS_TO_OTHER_SET'));
  assert.throws(() => assertSafeguardPass('PB09 prodid check', bad), ImportSafeguardError);

  // Reject HTTP 200 with missing resolved name
  const noName = validateOfficialProductIdentity({
    expectedSetCode: 'PB09',
    requestedProdId: '62165',
    resolvedOfficialName: '',
    sourceUrl: 'https://www.battlespirits.com/cardlist/index.php?search=true&freewords=&prodid=62165',
    httpStatus: 200,
  });
  assert.equal(noName.ok, false);
  assert.ok(noName.errors.some((e) => e.code === 'PRODUCT_NAME_MISSING'));

  // Accept all verified official product identities
  for (const code of ['PB05', 'PB08', 'PB09', 'PB33'] as const) {
    const entry = VERIFIED_BANDAI_PRODUCT_REGISTRY[code];
    const ok = validateOfficialProductIdentity({
      expectedSetCode: entry.setCode,
      requestedProdId: entry.prodId,
      resolvedOfficialName: entry.officialName,
      sourceUrl: entry.sourceUrl,
      httpStatus: 200,
    });
    assert.equal(ok.ok, true, `${code} failed: ${JSON.stringify(ok.errors)}`);
  }
});

test('P6.7.24.12 cases 2-5: complete PB09 15-row / 12-design manifest reconciliation and failure detection', () => {
  const pb09Rows = [
    { cardNumber: 'PB09-001', jpName: '豪我獣神ギガントゴリランガ', classification: 'native_existing' as const, canonicalCardId: 'pb09-pb09-001' },
    { cardNumber: 'PB09-002(A)', jpName: '蟻王アント・レス・ロストソード', face: 'A' as const, classification: 'existing_reprint_associated' as const, canonicalCardId: 'bsc41-pb09-002-a-c8134e51' },
    { cardNumber: 'PB09-002(B)', jpName: '牙獣の蟻王ビースト アント・レス', face: 'B' as const, classification: 'existing_reprint_associated' as const, canonicalCardId: 'bsc41-pb09-002-b-c00122e6' },
    { cardNumber: 'PB09-003(A)', jpName: '[ひと夏の輝き]ライラ姉妹', face: 'A' as const, classification: 'native_existing' as const, canonicalCardId: 'pb09-pb09-003-a-' },
    { cardNumber: 'PB09-003(B)', jpName: '[思い出は永遠に……]ライラ姉妹', face: 'B' as const, classification: 'native_existing' as const, canonicalCardId: 'pb09-pb09-003-b-' },
    { cardNumber: 'PB09-004(A)', jpName: '[紫銀の弾道]八咫烏孫市', face: 'A' as const, classification: 'native_existing' as const, canonicalCardId: 'pb09-pb09-004-a-' },
    { cardNumber: 'PB09-004(B)', jpName: '[modeAGRS]八咫烏孫市', face: 'B' as const, classification: 'native_existing' as const, canonicalCardId: 'pb09-pb09-004-b-' },
    { cardNumber: 'BSC23-CP02', jpName: '七代目最可愛将 孫市', classification: 'native_existing' as const, canonicalCardId: 'pb09-bsc23-cp02' },
    { cardNumber: 'BSC31-CP04', jpName: '駆け抜ける八咫烏の煌き 孫市', classification: 'native_existing' as const, canonicalCardId: 'pb09-bsc31-cp04' },
    { cardNumber: 'BSC32-004', jpName: '灼熱の蟻王アント・レス', classification: 'native_existing' as const, canonicalCardId: 'pb09-bsc32-004' },
    { cardNumber: 'BSC32-005', jpName: 'ペディラ・マイ', classification: 'native_existing' as const, canonicalCardId: 'pb09-bsc32-005' },
    { cardNumber: 'BSC32-006', jpName: '七代目最可愛将 八咫烏孫市', classification: 'native_existing' as const, canonicalCardId: 'pb09-bsc32-006' },
    { cardNumber: 'CP14-X21', jpName: '双星の歌姫ライラ姉妹', classification: 'native_existing' as const, canonicalCardId: 'pb09-cp14-x21' },
    { cardNumber: 'CP14-X22', jpName: '智剣の歌姫アジルス', classification: 'native_existing' as const, canonicalCardId: 'pb09-cp14-x22' },
    { cardNumber: 'PB15-01', jpName: '蟻王アント・レス', classification: 'native_existing' as const, canonicalCardId: 'pb09-pb15-01' },
  ];

  // Valid complete PB09 manifest passes (15 face rows / 12 physical designs)
  const valid = reconcileManifestAgainstCatalog(
    { setCode: 'PB09', expectedFaceRowCount: 15, expectedPhysicalCardCount: 12, rows: pb09Rows },
    data.cards
  );
  assert.equal(valid.ok, true, JSON.stringify(valid.errors));
  assert.equal(valid.summary?.faceRowCount, 15);
  assert.equal(valid.summary?.physicalCardCount, 12);

  // Case 2: Incomplete official manifest fails
  const incomplete = reconcileManifestAgainstCatalog(
    { setCode: 'PB09', expectedFaceRowCount: 15, expectedPhysicalCardCount: 12, rows: pb09Rows.slice(0, 14) },
    data.cards
  );
  assert.equal(incomplete.ok, false);
  assert.ok(incomplete.errors.some((e) => e.code === 'MANIFEST_FACE_COUNT_MISMATCH'));

  // Case 3: Incorrect physical-card vs face-row count fails
  const badCounts = reconcileManifestAgainstCatalog(
    { setCode: 'PB09', expectedFaceRowCount: 15, expectedPhysicalCardCount: 15, rows: pb09Rows },
    data.cards
  );
  assert.equal(badCounts.ok, false);
  assert.ok(badCounts.errors.some((e) => e.code === 'MANIFEST_PHYSICAL_COUNT_MISMATCH'));

  // Case 4: Unclassified official row fails
  const unclassified = reconcileManifestAgainstCatalog(
    {
      setCode: 'PB09',
      expectedFaceRowCount: 1,
      expectedPhysicalCardCount: 1,
      rows: [{ cardNumber: 'PB09-001', jpName: '豪我獣神ギガントゴリランガ', classification: 'unclassified' }],
    },
    data.cards
  );
  assert.equal(unclassified.ok, false);
  assert.ok(unclassified.errors.some((e) => e.code === 'UNCLASSIFIED_MANIFEST_ROW'));

  // Case 5: Duplicate canonical records fail
  const dupTarget = byId.get('pb09-pb09-001')!;
  const dupRes = reconcileManifestAgainstCatalog(
    {
      setCode: 'PB09',
      expectedFaceRowCount: 1,
      expectedPhysicalCardCount: 1,
      rows: [{ cardNumber: 'PB09-001', jpName: '豪我獣神ギガントゴリランガ', classification: 'native_existing', canonicalCardId: 'pb09-pb09-001' }],
    },
    [dupTarget, { ...dupTarget }]
  );
  assert.equal(dupRes.ok, false);
  assert.ok(dupRes.errors.some((e) => e.code === 'DUPLICATE_CANONICAL_ID'));
});

test('P6.7.24.12 cases 6-8: detects missing/duplicate reprint associations and ambiguous canonical identities', () => {
  const faceA = byId.get('bsc41-pb09-002-a-c8134e51')!;
  const bareA: BattleSpiritsCard = { ...faceA, originalSetCode: undefined, associatedSetCodes: undefined };

  // Case 6: Missing reprint association
  const missingAssoc = validateReprintAssociation({
    reprintSetCode: 'PB09',
    canonicalCardId: faceA.id,
    candidateCardIds: [faceA.id],
    expectedFace: 'A',
    beforeCard: bareA,
    afterCard: bareA,
  });
  assert.equal(missingAssoc.ok, false);
  assert.ok(missingAssoc.errors.some((e) => e.code === 'ASSOCIATION_NOT_ADDED'));

  // Case 7: Duplicate reprint association
  const dupAssoc = validateReprintAssociation({
    reprintSetCode: 'PB09',
    canonicalCardId: faceA.id,
    candidateCardIds: [faceA.id],
    expectedFace: 'A',
    beforeCard: bareA,
    afterCard: { ...bareA, associatedSetCodes: ['PB09', 'PB09'] },
  });
  assert.equal(dupAssoc.ok, false);
  assert.ok(dupAssoc.errors.some((e) => e.code === 'DUPLICATE_REPRINT_ASSOCIATION'));

  // Case 8: Ambiguous canonical identity (must stop rather than guess)
  const ambiguous = validateReprintAssociation({
    reprintSetCode: 'PB05',
    canonicalCardId: 'bsc51-bsc23-051',
    candidateCardIds: ['bsc51-bsc23-051', 'sd58-bsc23-051'],
    beforeCard: byId.get('bsc51-bsc23-051')!,
    afterCard: { ...byId.get('bsc51-bsc23-051')!, associatedSetCodes: ['PB05'] },
  });
  assert.equal(ambiguous.ok, false);
  assert.ok(ambiguous.errors.some((e) => e.code === 'AMBIGUOUS_REPRINT_MATCH'));
});

test('P6.7.24.12 cases 9-11 & 14-15: translation provenance, JP preservation, honesty, and display fallback', () => {
  const pb33001 = byId.get('pb33-pb33-001')!;
  const pb41006 = byId.get('pb41-pb41-006')!;
  const pb05d04 = byId.get('pb05-pb05-d04')!;

  // All 8 PB33 records pass community-wiki provenance checks
  for (const id of [
    'pb33-pb33-001', 'pb33-pb33-002', 'pb33-pb33-003', 'pb33-pb33-004',
    'pb33-pb33-005', 'pb33-pb33-006', 'pb33-pb33-007', 'bsc50-pb33-008',
  ]) {
    const res = validateTranslationProvenance(byId.get(id)!, {
      isCommunitySource: true,
      noOfficialEnglishRelease: true,
    });
    assert.equal(res.ok, true, `${id} failed: ${JSON.stringify(res.errors)}`);
  }

  // PB41-006 (JP name + community-wiki EN effect) passes provenance validation
  assert.equal(
    validateTranslationProvenance(pb41006, { isCommunitySource: true, noOfficialEnglishRelease: true }).ok,
    true
  );

  // PB05-D04 (official Bandai JP, no English translation yet) passes provenance validation
  assert.equal(pb05d04.effectSource, 'official-bandai-jp');
  assert.equal(validateTranslationProvenance(pb05d04).ok, true);

  // Case 9: Missing community translation provenance fails
  const missingProv = validateTranslationProvenance({
    ...pb33001,
    effectLanguage: undefined,
    effectSource: undefined,
  });
  assert.equal(missingProv.ok, false);
  assert.ok(missingProv.errors.some((e) => e.code === 'MISSING_EFFECT_LANGUAGE'));
  assert.ok(missingProv.errors.some((e) => e.code === 'MISSING_EFFECT_PROVENANCE'));

  // Case 10: Community translation falsely labeled official-en fails
  const fakeOfficial = validateTranslationProvenance(
    { ...pb33001, effectSource: 'official-en' },
    { isCommunitySource: true, noOfficialEnglishRelease: true }
  );
  assert.equal(fakeOfficial.ok, false);
  assert.ok(fakeOfficial.errors.some((e) => e.code === 'COMMUNITY_LABELED_OFFICIAL'));
  assert.ok(fakeOfficial.errors.some((e) => e.code === 'OFFICIAL_EN_NOT_RELEASED'));

  // Case 11: Japanese originals overwritten fails
  const jpOverwrite = validateTranslationProvenance(
    { ...pb33001, jpName: 'OVERWRITTEN', jpEffects: [] },
    { previousCard: pb33001 }
  );
  assert.equal(jpOverwrite.ok, false);
  assert.ok(jpOverwrite.errors.some((e) => e.code === 'JP_NAME_OVERWRITTEN'));
  assert.ok(jpOverwrite.errors.some((e) => e.code === 'JP_EFFECTS_OVERWRITTEN'));

  // Case 14: Unexplained missing artwork/metadata represented as verified fails
  const fakeArt = validateVerificationHonesty({
    ...pb33001,
    artworkImage: '',
    artworkVerified: true,
    artworkStatus: 'verified',
    completionStatus: 'complete',
  });
  assert.equal(fakeArt.ok, false);
  assert.ok(fakeArt.errors.some((e) => e.code === 'ARTWORK_VERIFIED_WITHOUT_IMAGE'));
  assert.ok(fakeArt.errors.some((e) => e.code === 'COMPLETION_CONTRADICTS_UNAVAILABLE'));

  // Case 15: Display fallback returns EN primary when present, JP fallback when empty, errors when both empty
  assert.equal(resolveDisplayPrimaryName(pb33001), 'The BladeEmperorTigerDeity Blade-Tiger');
  assert.equal(resolveDisplayPrimaryName({ name: '', jpName: pb33001.jpName }), pb33001.jpName);
  const emptyNames = validateTranslationProvenance({ ...pb33001, name: '', jpName: '' });
  assert.equal(emptyNames.ok, false);
  assert.ok(emptyNames.errors.some((e) => e.code === 'DISPLAY_NAME_EMPTY'));
});

test('P6.7.24.12 cases 12-13: invalid featuredCardId, unverified release dates, partial totalCardsInSet, and accessory-only sets', () => {
  const pb09Set = data.sets.find((s) => s.setCode === 'PB09')!;

  // Case 12: Invalid featuredCardId fails
  const badFeatured = validateProductSetMetadata(
    { ...pb09Set, featuredCardId: 'pb09-does-not-exist' },
    data.cards
  );
  assert.equal(badFeatured.ok, false);
  assert.ok(badFeatured.errors.some((e) => e.code === 'FEATURED_CARD_INVALID'));

  // Case 13: Unverified release-date change and preorder date overwrite both fail
  const badDate = validateProductSetMetadata(
    { ...pb09Set, releaseDate: 'July 1, 2020' },
    data.cards,
    { previousSet: pb09Set, releaseDateBasis: 'preorder' }
  );
  assert.equal(badDate.ok, false);
  assert.ok(badDate.errors.some((e) => e.code === 'RELEASE_DATE_UNVERIFIED'));
  assert.ok(badDate.errors.some((e) => e.code === 'PREORDER_DATE_USED_AS_RELEASE'));

  // Partial manifest cannot invent totalCardsInSet
  const badTotal = validateProductSetMetadata(
    { ...pb09Set, totalCardsInSet: 12 },
    data.cards,
    { previousSet: pb09Set, manifestIsComplete: false, sourceEvidenceUrl: 'https://www.battlespirits.com/cardlist/index.php?prodid=62165' }
  );
  assert.equal(badTotal.ok, false);
  assert.ok(badTotal.errors.some((e) => e.code === 'TOTAL_CARDS_INFERRED_FROM_PARTIAL'));

  // Accessory-only product cannot hold cards
  const badAccessory = validateProductSetMetadata(
    { ...pb09Set, totalCardsInSet: 1 },
    data.cards,
    { isAccessoryOnly: true }
  );
  assert.equal(badAccessory.ok, false);
  assert.ok(badAccessory.errors.some((e) => e.code === 'ACCESSORY_SET_HAS_CARDS'));
});

test('P6.7.24.12 cases 16-18: PB09 cross-set search, PB33 bilingual search, and PB05/PB08 association regressions', () => {
  const counts = computeCardCountsBySetCode(data.cards);
  assert.equal(counts.get('PB05'), 11);
  assert.equal(counts.get('PB08'), 18);
  assert.equal(counts.get('PB09'), 15);
  assert.equal(counts.get('PB33'), 8);

  // Case 16: PB09-002 A/B searchable under both PB09 and BSC41
  for (const [q, expectedId] of [
    ['PB09-002 (A)', 'bsc41-pb09-002-a-c8134e51'],
    ['PB09-002 (B)', 'bsc41-pb09-002-b-c00122e6'],
  ]) {
    assert.deepEqual(filterCatalogCards(data.cards, { ...BASE_FILTER, search: q, setCode: 'PB09' }).map((c) => c.id), [expectedId]);
    assert.deepEqual(filterCatalogCards(data.cards, { ...BASE_FILTER, search: q, setCode: 'BSC41' }).map((c) => c.id), [expectedId]);
  }

  // Case 17: PB33 bilingual search resolves identically
  assert.ok(filterCatalogCards(data.cards, { ...BASE_FILTER, search: 'BladeEmperorTigerDeity' }).some((c) => c.id === 'pb33-pb33-001'));
  assert.ok(filterCatalogCards(data.cards, { ...BASE_FILTER, search: '刃皇虎神ブレイド・タイガー' }).some((c) => c.id === 'pb33-pb33-001'));
  assert.deepEqual(getCardMemberSetCodes(byId.get('bsc50-pb33-008')!), ['BSC50', 'PB33']);

  // Case 18: PB05 and PB08 existing associations intact
  assert.equal(matchesCardSetMembership(byId.get('bsc51-pb05-d01')!, 'PB05'), true);
  assert.equal(matchesCardSetMembership(byId.get('bsc51-bsc31-x03')!, 'PB05'), true);
  assert.equal(matchesCardSetMembership(byId.get('cb32-pb08-013')!, 'PB08'), true);
  assert.equal(matchesCardSetMembership(byId.get('cb32-pb08-x02')!, 'PB08'), true);
});

test('P6.7.24.14 adversarial URL validation blocks spoofing, non-HTTPS, credentials, malformed URLs, and prodid collisions', () => {
  const pb09 = VERIFIED_BANDAI_PRODUCT_REGISTRY.PB09;
  const badUrls = [
    'https://attacker.example/?url=battlespirits.com&prodid=62165',
    'https://www.battlespirits.com.evil.example/cardlist/index.php?prodid=62165',
    'https://fake-battlespirits.com/cardlist/index.php?prodid=62165',
    'http://www.battlespirits.com/cardlist/index.php?prodid=62165',
    'https://user:pass@www.battlespirits.com/cardlist/index.php?prodid=62165',
    'not-a-valid-url',
    'https://www.battlespirits.com/cardlist/index.php?prodid=6216',
    'https://www.battlespirits.com/cardlist/index.php?prodid=621650',
    'https://www.battlespirits.com/cardlist/index.php?prodid=62165&prodid=62153',
  ];

  for (const sourceUrl of badUrls) {
    const res = validateOfficialProductIdentity({
      expectedSetCode: 'PB09',
      requestedProdId: pb09.prodId,
      resolvedOfficialName: pb09.officialName,
      sourceUrl,
      httpStatus: 200,
    });
    assert.equal(res.ok, false, `Should reject adversarial URL: ${sourceUrl}`);
    assert.ok(
      res.errors.some((e) => e.code === 'PRODUCT_SOURCE_URL_INVALID'),
      `Expected PRODUCT_SOURCE_URL_INVALID for ${sourceUrl}, got ${JSON.stringify(res.errors)}`
    );
  }

  // Wrong product label on valid URL still rejected
  const wrongLabel = validateOfficialProductIdentity({
    expectedSetCode: 'PB09',
    requestedProdId: '62165',
    resolvedOfficialName: '[CB13] Wrong Product Name',
    sourceUrl: pb09.sourceUrl,
    httpStatus: 200,
  });
  assert.equal(wrongLabel.ok, false);
  assert.ok(wrongLabel.errors.some((e) => e.code === 'PRODUCT_ID_MISMATCH'));
});

test('P6.7.24.14 manifest & A/B face hardening covers all previously untested branches', () => {
  // Equivalent A/B notation normalizes cleanly
  assert.deepEqual(parseCardNumberFace('PB09-002(A)'), { designKey: 'PB09-002', face: 'A', normalizedCardNumber: 'PB09-002(A)' });
  assert.deepEqual(parseCardNumberFace('PB09-002 (A)'), { designKey: 'PB09-002', face: 'A', normalizedCardNumber: 'PB09-002(A)' });
  assert.deepEqual(parseCardNumberFace('pb09-002-a'), { designKey: 'PB09-002', face: 'A', normalizedCardNumber: 'PB09-002(A)' });
  assert.deepEqual(parseCardNumberFace('PB09-002（B）'), { designKey: 'PB09-002', face: 'B', normalizedCardNumber: 'PB09-002(B)' });

  // DUPLICATE_MANIFEST_ROW and DUPLICATE_FACE_ENTRY via equivalent notations
  const dupFace = reconcileManifestAgainstCatalog(
    {
      setCode: 'PB09',
      expectedFaceRowCount: 2,
      expectedPhysicalCardCount: 1,
      rows: [
        { cardNumber: 'PB09-002(A)', jpName: '蟻王アント・レス・ロストソード', face: 'A', classification: 'existing_reprint_associated', canonicalCardId: 'bsc41-pb09-002-a-c8134e51' },
        { cardNumber: 'PB09-002 (A)', jpName: '蟻王アント・レス・ロストソード', classification: 'existing_reprint_associated', canonicalCardId: 'bsc41-pb09-002-a-c8134e51' },
      ],
    },
    data.cards
  );
  assert.equal(dupFace.ok, false);
  assert.ok(dupFace.errors.some((e) => e.code === 'DUPLICATE_MANIFEST_ROW'));
  assert.ok(dupFace.errors.some((e) => e.code === 'DUPLICATE_FACE_ENTRY'));

  // AMBIGUOUS_DOUBLE_FACE_ENTRY: face A paired with ambiguous single-face row
  const ambigDouble = reconcileManifestAgainstCatalog(
    {
      setCode: 'PB09',
      expectedFaceRowCount: 2,
      expectedPhysicalCardCount: 1,
      rows: [
        { cardNumber: 'PB09-002(A)', jpName: '蟻王アント・レス・ロストソード', face: 'A', classification: 'existing_reprint_associated', canonicalCardId: 'bsc41-pb09-002-a-c8134e51' },
        { cardNumber: 'PB09-002', jpName: '牙獣の蟻王ビースト アント・レス', classification: 'existing_reprint_associated', canonicalCardId: 'bsc41-pb09-002-b-c00122e6' },
      ],
    },
    data.cards
  );
  assert.equal(ambigDouble.ok, false);
  assert.ok(ambigDouble.errors.some((e) => e.code === 'AMBIGUOUS_DOUBLE_FACE_ENTRY'));

  // MANIFEST_FACE_NOTATION_CONFLICT
  const faceConflict = reconcileManifestAgainstCatalog(
    {
      setCode: 'PB09',
      expectedFaceRowCount: 1,
      expectedPhysicalCardCount: 1,
      rows: [
        { cardNumber: 'PB09-002(A)', jpName: '蟻王アント・レス・ロストソード', face: 'B', classification: 'existing_reprint_associated', canonicalCardId: 'bsc41-pb09-002-a-c8134e51' },
      ],
    },
    data.cards
  );
  assert.equal(faceConflict.ok, false);
  assert.ok(faceConflict.errors.some((e) => e.code === 'MANIFEST_FACE_NOTATION_CONFLICT'));

  // MANIFEST_CARD_NUMBER_MISMATCH and MANIFEST_JP_NAME_MISMATCH
  const mismatch = reconcileManifestAgainstCatalog(
    {
      setCode: 'PB09',
      expectedFaceRowCount: 1,
      expectedPhysicalCardCount: 1,
      rows: [
        { cardNumber: 'PB09-999', jpName: 'WRONG JP NAME', classification: 'native_existing', canonicalCardId: 'pb09-pb09-001' },
      ],
    },
    data.cards
  );
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.errors.some((e) => e.code === 'MANIFEST_CARD_NUMBER_MISMATCH'));
  assert.ok(mismatch.errors.some((e) => e.code === 'MANIFEST_JP_NAME_MISMATCH'));

  // EXCLUSION_UNDOCUMENTED
  const badExclusion = reconcileManifestAgainstCatalog(
    {
      setCode: 'PB09',
      expectedFaceRowCount: 1,
      expectedPhysicalCardCount: 1,
      rows: [
        { cardNumber: 'PB09-999', jpName: 'Test', classification: 'excluded_authorized', exclusionAuthorized: false, exclusionReason: '' },
      ],
    },
    data.cards
  );
  assert.equal(badExclusion.ok, false);
  assert.ok(badExclusion.errors.some((e) => e.code === 'EXCLUSION_UNDOCUMENTED'));

  // Disabling requireCompleteForImport without explicit audit opt-in fails closed
  const bypass = reconcileManifestAgainstCatalog(
    {
      setCode: 'PB09',
      expectedFaceRowCount: 1,
      expectedPhysicalCardCount: 1,
      requireCompleteForImport: false,
      rows: [{ cardNumber: 'PB09-001', jpName: '豪我獣神ギガントゴリランガ', classification: 'missing_native' }],
    },
    data.cards
  );
  assert.equal(bypass.ok, false);
  assert.ok(bypass.errors.some((e) => e.code === 'COMPLETENESS_BYPASS_UNAUTHORIZED'));

  // REPRINT_FACE_MISMATCH
  const faceA = byId.get('bsc41-pb09-002-a-c8134e51')!;
  const faceMismatch = validateReprintAssociation({
    reprintSetCode: 'PB09',
    canonicalCardId: faceA.id,
    candidateCardIds: [faceA.id],
    expectedFace: 'B',
    beforeCard: { ...faceA, associatedSetCodes: undefined },
    afterCard: { ...faceA, associatedSetCodes: ['PB09'] },
  });
  assert.equal(faceMismatch.ok, false);
  assert.ok(faceMismatch.errors.some((e) => e.code === 'REPRINT_FACE_MISMATCH'));
});

test('P6.7.24.14 translation provenance, flavor/illustrator honesty, and ProductSet metadata hardening', () => {
  const pb33001 = byId.get('pb33-pb33-001')!;
  const pb05d04 = byId.get('pb05-pb05-d04')!;
  const pb09Set = data.sets.find((s) => s.setCode === 'PB09')!;

  // All 13 PB09 community-wiki records pass provenance checks
  const pb09Comm = data.cards.filter((c) => c.setCode === 'PB09' && c.effectSource === 'community-wiki');
  assert.equal(pb09Comm.length, 13);
  for (const c of pb09Comm) {
    const r = validateTranslationProvenance(c, { isCommunitySource: true, noOfficialEnglishRelease: true });
    assert.equal(r.ok, true, `${c.id} failed: ${JSON.stringify(r.errors)}`);
  }

  // Relabeling community-wiki URL record as official-en fails even WITHOUT isCommunitySource flag
  const inferredFakeOfficial = validateTranslationProvenance({
    ...pb33001,
    effectSource: 'official-en',
    wikiUrl: 'https://battle-spirits.fandom.com/wiki/Test_Card',
  });
  assert.equal(inferredFakeOfficial.ok, false);
  assert.ok(inferredFakeOfficial.errors.some((e) => e.code === 'COMMUNITY_LABELED_OFFICIAL'));

  // Previous community-wiki record relabeled official-en fails even without community URL
  const downgradeFromPrev = validateTranslationProvenance(
    { ...pb33001, effectSource: 'official-en', wikiUrl: 'https://www.battlespirits.com/cardlist/' },
    { previousCard: pb33001, officialEnglishSourceUrl: 'https://www.battlespirits.com/cardlist/' }
  );
  assert.equal(downgradeFromPrev.ok, false);
  assert.ok(downgradeFromPrev.errors.some((e) => e.code === 'COMMUNITY_LABELED_OFFICIAL'));

  // Official JP / EN language mismatches fail
  assert.ok(
    validateTranslationProvenance({ ...pb05d04, effectLanguage: 'en' }).errors.some(
      (e) => e.code === 'OFFICIAL_JP_LANGUAGE_MISMATCH'
    )
  );
  assert.ok(
    validateTranslationProvenance({
      ...pb33001,
      effectSource: 'official-en',
      effectLanguage: 'ja',
      wikiUrl: 'https://www.battlespirits.com/cardlist/',
    }, { officialEnglishSourceUrl: 'https://www.battlespirits.com/cardlist/' }).errors.some(
      (e) => e.code === 'OFFICIAL_EN_LANGUAGE_MISMATCH'
    )
  );

  // Unsupported flavor text / illustrator honesty checks
  const unverifiedMeta = validateTranslationProvenance(
    { ...pb33001, flavorText: 'Unverified line', illustrator: 'Unverified Artist', unavailableFields: ['officialEnglishName', 'officialEnglishEffect'] },
    { verifiedFlavorText: false, verifiedIllustrator: false }
  );
  assert.equal(unverifiedMeta.ok, false);
  assert.ok(unverifiedMeta.errors.some((e) => e.code === 'UNVERIFIED_FLAVOR_TEXT_CLAIMED'));
  assert.ok(unverifiedMeta.errors.some((e) => e.code === 'UNVERIFIED_ILLUSTRATOR_CLAIMED'));

  const honestyContra = validateVerificationHonesty({
    ...pb33001,
    flavorText: 'Populated',
    illustrator: 'Populated',
    unavailableFields: ['flavorText', 'illustrator'],
  });
  assert.equal(honestyContra.ok, false);
  assert.ok(honestyContra.errors.some((e) => e.code === 'FLAVOR_TEXT_STATUS_CONTRADICTION'));
  assert.ok(honestyContra.errors.some((e) => e.code === 'ILLUSTRATOR_STATUS_CONTRADICTION'));

  // jpFlavorText overwrite blocked
  assert.ok(
    validateTranslationProvenance(
      { ...pb33001, jpFlavorText: 'CHANGED' },
      { previousCard: { ...pb33001, jpFlavorText: 'ORIGINAL' } }
    ).errors.some((e) => e.code === 'JP_FLAVOR_OVERWRITTEN')
  );

  // ProductSet: missing featuredCardId on verified card-containing set is rejected
  const missingFeat = validateProductSetMetadata({ ...pb09Set, featuredCardId: '' }, data.cards);
  assert.equal(missingFeat.ok, false);
  assert.ok(missingFeat.errors.some((e) => e.code === 'FEATURED_CARD_MISSING'));

  // ProductSet: preorder date on BRAND-NEW set (no previousSet) is rejected
  const newPreorder = validateProductSetMetadata(
    { ...pb09Set, setCode: 'PB99', featuredCardId: 'pb09-pb09-001', releaseDate: 'Pre-order July 2027' },
    data.cards,
    { isVerifiedSet: true }
  );
  assert.equal(newPreorder.ok, false);
  assert.ok(newPreorder.errors.some((e) => e.code === 'PREORDER_DATE_USED_AS_RELEASE'));

  // ProductSet: release date change with URL but missing basis fails
  const noBasis = validateProductSetMetadata(
    { ...pb09Set, releaseDate: 'October 23, 2020' },
    data.cards,
    { previousSet: pb09Set, sourceEvidenceUrl: 'https://www.battlespirits.com/cardlist/index.php?prodid=62165' }
  );
  assert.equal(noBasis.ok, false);
  assert.ok(noBasis.errors.some((e) => e.code === 'RELEASE_DATE_BASIS_REQUIRED'));

  // ProductSet: legacy placeholder and accessory-only exceptions work cleanly
  assert.equal(
    validateProductSetMetadata(
      { ...pb09Set, setCode: 'LEGACY01', jpName: '', featuredCardId: '', totalCardsInSet: 0 },
      data.cards,
      { isLegacyPlaceholder: true }
    ).ok,
    true
  );
  assert.equal(
    validateProductSetMetadata(
      { ...pb09Set, setCode: 'ACC01', jpName: 'アクセサリー', featuredCardId: '', totalCardsInSet: 0 },
      data.cards,
      { isAccessoryOnly: true }
    ).ok,
    true
  );
});

test('P6.7.24.14 real import entry point (validateCatalogImport) blocks safeguard violations before writes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsdb-p672414-'));
  const statePath = path.join(tmpDir, 'catalog-state.json');
  const pb33001 = byId.get('pb33-pb33-001')!;

  const makeEntry = (key: string, card: BattleSpiritsCard) => ({
    discoveryKey: key,
    card,
    sourceSetCode: card.setCode,
    sourceWikiTitle: card.name,
    alternateNames: [],
    rawArtworkFile: '',
    hasArtworkHint: false,
    incompleteFields: [],
    parseWarnings: [],
    classification: 'missing' as const,
    matchSignals: [],
    matchConfidence: 100,
    metadataDeltas: [],
    approvedForImport: true,
    imported: false,
  });

  const fakeState = {
    jobStatus: 'idle',
    startedAt: null,
    updatedAt: new Date().toISOString(),
    completedAt: null,
    totalSetsToScan: 0,
    scannedSetsCount: 0,
    currentSetCode: null,
    pendingSetCodes: [],
    failedSetCodes: [],
    errorLogs: [],
    sets: {},
    discoveredCards: {
      'bad-art': makeEntry('bad-art', { ...pb33001, id: 'test-bad-art-1', artworkImage: '', artworkVerified: true, artworkStatus: 'verified' }),
      'dup-assoc': makeEntry('dup-assoc', { ...pb33001, id: 'test-dup-assoc-1', associatedSetCodes: ['PB33', 'PB33'] }),
      'bad-lang': makeEntry('bad-lang', { ...pb33001, id: 'test-bad-lang-1', effectSource: 'community-wiki', effectLanguage: 'ja' }),
      'fake-off': makeEntry('fake-off', { ...pb33001, id: 'test-fake-off-1', effectSource: 'official-en', wikiUrl: 'https://battle-spirits.fandom.com/wiki/Fake' }),
      'valid-pb33': makeEntry('valid-pb33', { ...pb33001, id: 'test-valid-pb33-1' }),
    },
    importedCards: {},
    lastFailedImports: [],
    rejectedCards: [],
  };

  try {
    fs.writeFileSync(statePath, JSON.stringify(fakeState), 'utf8');
    const report = validateCatalogImport(
      { includeMissing: true, includeApprovedUpdates: true },
      { stateFilePath: statePath }
    );
    assert.deepEqual(report.selectedKeys, ['valid-pb33']);
    assert.equal(report.rejectedCards.length, 4);
    assert.ok(report.rejectedCards.some((r) => r.discoveryKey === 'bad-art' && r.reason.includes('ARTWORK_VERIFIED_WITHOUT_IMAGE')));
    assert.ok(report.rejectedCards.some((r) => r.discoveryKey === 'dup-assoc' && r.reason.includes('DUPLICATE_REPRINT_ASSOCIATION')));
    assert.ok(report.rejectedCards.some((r) => r.discoveryKey === 'bad-lang' && r.reason.includes('COMMUNITY_LANGUAGE_MISMATCH')));
    assert.ok(report.rejectedCards.some((r) => r.discoveryKey === 'fake-off' && r.reason.includes('COMMUNITY_LABELED_OFFICIAL')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
