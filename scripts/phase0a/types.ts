import type {
  BattleSpiritsCard,
  ProductSet,
} from '../../src/types/card.ts';

export type CardRestrictionLevel = NonNullable<BattleSpiritsCard['restriction']>;

export type AuthoritativeSourceMode =
  | 'firestore_authoritative'
  | 'local_baseline_fallback_firestore_unavailable';

export interface FirestoreRawDoc {
  docId: string;
  docName: string;
  createTime?: string;
  updateTime?: string;
  data: Record<string, unknown>;
}

export interface FirestoreExportResult {
  authoritativeMode: AuthoritativeSourceMode;
  authMethod:
    | 'service_account_jwt'
    | 'bearer_token_env'
    | 'gce_metadata'
    | 'public_published_query'
    | 'cached_checkpoint';
  projectId: string;
  databaseId: string;
  sets: FirestoreRawDoc[];
  cards: FirestoreRawDoc[];
  setsPagesFetched: number;
  cardsPagesFetched: number;
  resumedFromCheckpoint: boolean;
  complete: boolean;
  firestoreError?: string;
  exportedAt: string;
}

export interface BanListSnapshotData {
  effectiveDate: string;
  byCardNumber: Record<string, CardRestrictionLevel>;
  byName: Record<string, CardRestrictionLevel>;
}

export interface UnresolvedMetadataRecord {
  id: string;
  cardNumber: string;
  name: string;
  setCode: string;
  reason: string;
  missingFields: string[];
  hadPayloadJson: boolean;
  payloadJsonEmptyOrTruncated: boolean;
  wikiHydrationAttempted: boolean;
  wikiHydrationError?: string;
}

export interface AmbiguousEnrichmentRecord {
  cardId: string;
  candidateSource: string;
  candidateId: string;
  reason: string;
}

export interface DuplicateIdRecord {
  id: string;
  sources: string[];
  resolution: string;
}

export interface LegacyIdResolutionEntry {
  legacyId: string;
  source: 'public_cards_json' | 'bundled_cards';
  resolved: boolean;
  resolvedCardId?: string;
  matchType?: 'exact_id' | 'verified_identity_alias';
  reason?: string;
}

export interface CatalogMergeOutput {
  cards: BattleSpiritsCard[];
  sets: ProductSet[];
  banList: BanListSnapshotData;
  stats: {
    firestorePublishedCardsInput: number;
    firestorePublishedSetsInput: number;
    missingOrEmptyPayloadJsonCount: number;
    truncatedPayloadJsonCount: number;
    enrichedFromLocalCount: number;
    hydratedFromWikiCount: number;
    skippedIncompleteLocalOverwriteCount: number;
    totalExportedCards: number;
    uniqueSetsCount: number;
    duplicateIdsCount: number;
    orphanSetCodesCount: number;
    incompleteMetadataCount: number;
    missingArtworkCardCount: number;
    unresolvedMetadataCount: number;
    ambiguousEnrichmentCount: number;
    reprintConfirmedGroupCount: number;
    reprintUncertainGroupCount: number;
    tenseiConfirmedPairCount: number;
    tenseiUncertainCandidateCount: number;
    publicCardsJsonTotalIds: number;
    publicCardsJsonResolvableIds: number;
    bundledCardsTotalIds: number;
    bundledCardsResolvableIds: number;
  };
  duplicateIds: DuplicateIdRecord[];
  orphanSetCodes: Array<{ setCode: string; cardIds: string[] }>;
  incompleteMetadataCardIds: string[];
  missingArtworkCardIds: string[];
  unresolvedMetadataRecords: UnresolvedMetadataRecord[];
  ambiguousEnrichmentRecords: AmbiguousEnrichmentRecord[];
  legacyIdResolutions: LegacyIdResolutionEntry[];
  uncertainReprintGroups: Array<{
    groupKey: string;
    name: string;
    reasons: string[];
    cardIds: string[];
  }>;
  unresolvedTenseiCandidates: Array<{
    pairKey: string;
    baseCardNumber: string;
    setCode: string;
    isRevival: boolean;
    reason: string;
    sideACardIds: string[];
    sideBCardIds: string[];
  }>;
  reprintCardMetaById: Record<
    string,
    {
      canonicalGroupId: string;
      tenseiPairKey?: string;
      tenseiSide?: 'A' | 'B';
    }
  >;
}

export type ArtworkAssetTier = 'primary_essential' | 'gallery_optional';

export interface ArtworkSourceUsage {
  cardId: string;
  cardNumber: string;
  cardName: string;
  setCode: string;
  sourceUrl: string;
  role: 'primary' | 'gallery';
}

export interface ArtworkManifestEntry {
  contentSha256: string;
  tier: ArtworkAssetTier;
  includedInDefaultEssentialPack: boolean;
  originalMime: string;
  originalBytes: number;
  originalWidth: number;
  originalHeight: number;
  hasAlpha: boolean;
  thumbRelPath: string;
  thumbSha256: string;
  thumbBytes: number;
  thumbWidth: number;
  thumbHeight: number;
  thumbHasAlpha: boolean;
  fullRelPath: string;
  fullSha256: string;
  fullBytes: number;
  fullWidth: number;
  fullHeight: number;
  fullHasAlpha: boolean;
  primaryCardIds: string[];
  galleryOnlyCardIds: string[];
  sourceUrls: string[];
}

export interface FailedArtworkSource {
  sourceUrl: string;
  role: 'primary' | 'gallery';
  cardIds: string[];
  reason: string;
}

export interface ArtworkManifest {
  schemaVersion: number;
  projectName: 'Battle Spirits Database';
  version: string;
  generatedAt: string;
  thumbnailSettings: {
    format: 'webp';
    maxWidth: number;
    quality: number;
    preserveAspectRatio: boolean;
    preserveTransparency: boolean;
    deduplicationHash: 'sha256';
  };
  fullResolutionSettings: {
    format: 'webp';
    quality: number;
    preserveAspectRatio: boolean;
    preserveTransparency: boolean;
  };
  summary: {
    totalPrimaryUrlRefs: number;
    uniquePrimaryUrls: number;
    totalGalleryOnlyUrlRefs: number;
    uniqueGalleryOnlyUrls: number;
    uniqueContentAssets: number;
    primaryEssentialAssetsCount: number;
    galleryOptionalOnlyAssetsCount: number;
    deduplicatedBySha256SavingsCount: number;
    failedOrMissingSourceUrlsCount: number;
    originalBytesTotal: number;
    thumbBytesTotal: number;
    fullBytesTotal: number;
    essentialPackThumbBytesTotal: number;
    essentialPackFullBytesTotal: number;
    optionalGalleryThumbBytesTotal: number;
    optionalGalleryFullBytesTotal: number;
  };
  assets: ArtworkManifestEntry[];
  urlToContentSha256: Record<string, string>;
  failedSources: FailedArtworkSource[];
}

export interface ArtifactChecksumEntry {
  relPath: string;
  bytes: number;
  sha256: string;
  role: string;
}

export interface Phase0ACatalogManifest {
  schemaVersion: number;
  projectName: 'Battle Spirits Database';
  websiteUrl: 'https://bsdatabase.ai.studio/';
  activeVersion: string;
  generatedAt: string;
  authoritativeMode: AuthoritativeSourceMode;
  firestoreProjectId: string;
  firestoreDatabaseId: string;
  snapshot: {
    uncompressedRelPath: string;
    uncompressedBytes: number;
    uncompressedSha256: string;
    gzipRelPath: string;
    gzipBytes: number;
    gzipSha256: string;
    brotliBytes: number;
    brotliSha256: string;
  };
  setsMetadata: {
    relPath: string;
    bytes: number;
    sha256: string;
    count: number;
  };
  banListMetadata: {
    relPath: string;
    bytes: number;
    sha256: string;
    byCardNumberCount: number;
    byNameCount: number;
  };
  artworkManifest: {
    relPath: string;
    bytes: number;
    sha256: string;
    uniqueContentAssets: number;
    primaryEssentialAssetsCount: number;
    galleryOptionalOnlyAssetsCount: number;
  };
  counts: {
    totalCards: number;
    uniqueSets: number;
    reprintConfirmedGroups: number;
    reprintUncertainGroups: number;
    tenseiConfirmedPairs: number;
    tenseiUncertainCandidates: number;
  };
  artifacts: ArtifactChecksumEntry[];
}

export interface Phase0AAuditReport {
  projectName: 'Battle Spirits Database';
  phase: '0A';
  version: string;
  generatedAt: string;
  firestoreExport: {
    authoritativeMode: AuthoritativeSourceMode;
    authMethod: FirestoreExportResult['authMethod'];
    complete: boolean;
    publishedCardsCount: number;
    publishedSetsCount: number;
    cardsPagesFetched: number;
    setsPagesFetched: number;
    resumedFromCheckpoint: boolean;
    error?: string;
  };
  catalogValidation: CatalogMergeOutput['stats'] & {
    allPublicCardsJsonIdsResolvable: boolean;
    allBundledCardIdsResolvable: boolean;
    duplicateIds: DuplicateIdRecord[];
    orphanSetCodes: Array<{ setCode: string; cardIds: string[] }>;
    incompleteMetadataCardIds: string[];
    missingArtworkCardIds: string[];
    unresolvedMetadataRecords: UnresolvedMetadataRecord[];
    ambiguousEnrichmentRecords: AmbiguousEnrichmentRecord[];
    legacyUnresolvedIds: LegacyIdResolutionEntry[];
    uncertainReprintGroups: CatalogMergeOutput['uncertainReprintGroups'];
    unresolvedTenseiCandidates: CatalogMergeOutput['unresolvedTenseiCandidates'];
  };
  catalogSizes: {
    snapshotUncompressedBytes: number;
    snapshotGzipBytes: number;
    snapshotBrotliBytes: number;
    compressionRatioGzipPercent: number;
    setsJsonBytes: number;
    banlistJsonBytes: number;
    artworkManifestBytes: number;
    catalogManifestBytes: number;
  };
  artworkInventory: ArtworkManifest['summary'] & {
    failedSourcesSample: FailedArtworkSource[];
    failedSourcesCount: number;
    transparencyPreservedCount: number;
    maxWidthVerifiedAtMost400: boolean;
  };
  artifactChecksums: ArtifactChecksumEntry[];
  safetyChecks: {
    originalPublicCardsJsonSha256: string;
    originalSourcesModified: false;
    liveManifestModified: false;
    firestoreModified: false;
  };
}

export interface Phase0APipelineOptions {
  outputDir: string;
  pageSize: number;
  reuseFirestoreCache: boolean;
  allowLocalBaselineWhenQuotaBlocked: boolean;
  useGceMetadata: boolean;
  wikiRecoveryConcurrency: number;
  maxWikiRecoveryCards: number;
  artworkConcurrency: number;
  maxArtworkAssets?: number;
  thumbMaxWidth: number;
  thumbQuality: number;
  fullQuality: number;
  skipArtworkDownload?: boolean;
}
