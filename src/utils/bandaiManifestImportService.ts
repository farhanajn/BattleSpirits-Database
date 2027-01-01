import type { BattleSpiritsCard, ProductSet } from '../types/card.ts';
import {
  type ManifestReconciliationInput,
  type ManifestReconciliationSummary,
  type OfficialManifestRow,
  type OfficialProductCheckInput,
  type OfficialProductCheckOptions,
  parseCardNumberFace,
  type ProductSetValidationOptions,
  type ReprintAssociationProposal,
  type SafeguardIssue,
  type TranslationValidationOptions,
  type VerifiedBandaiProduct,
  validateOfficialProductIdentity,
  validateProductSetMetadata,
  validateReprintAssociation,
  validateTranslationProvenance,
  validateVerificationHonesty,
  VERIFIED_BANDAI_PRODUCT_REGISTRY,
  reconcileManifestAgainstCatalog,
} from './importQualitySafeguards.ts';

/**
 * Mandatory shared validated commit service for standalone Bandai manifest imports
 * (Phase E.6-P6.7.24.16).
 *
 * Uses src/utils/importQualitySafeguards.ts as the single source of truth.
 * Note: This repository does not include a Bandai HTTP scraper/transport layer;
 * future standalone importers must fetch/parse official manifests externally and
 * pass them through executeValidatedBandaiManifestImport() before any writes.
 *
 * Strict 10-step enforcement order:
 *  1. Validate official source URL, exact HTTPS hostname, exact prodid, and product identity.
 *  2. Normalize card-number notation and A/B face identity.
 *  3. Reconcile the complete official manifest against the canonical catalog (cannot be weakened).
 *  4. Require documented reasons for exclusions.
 *  5. Validate native cards and reprint associations (preserve canonical ID, no duplicate reprints).
 *  6. Validate official/community translation provenance and language.
 *  7. Validate completion and unavailable-field honesty.
 *  8. Validate ProductSet metadata.
 *  9. Require zero errors across the entire batch (no unresolved collisions or source conflicts).
 * 10. Only then create journal and execute persistent writes.
 */

export interface BandaiNativeCardCandidate {
  card: BattleSpiritsCard;
  translationOptions?: TranslationValidationOptions;
}

export interface BandaiReprintProposalInput {
  proposal: ReprintAssociationProposal;
  translationOptions?: TranslationValidationOptions;
}

export interface BandaiManifestImportRequest {
  product: OfficialProductCheckInput;
  productRegistry?: Readonly<Record<string, VerifiedBandaiProduct>>;
  productCheckOptions?: OfficialProductCheckOptions;
  manifest: Omit<ManifestReconciliationInput, 'requireCompleteForImport' | 'allowIncompleteForAudit' | 'auditReason'>;
  catalogCards: readonly BattleSpiritsCard[];
  nativeCardsToAdd: readonly BandaiNativeCardCandidate[];
  reprintAssociations: readonly BandaiReprintProposalInput[];
  productSet: ProductSet;
  productSetOptions?: ProductSetValidationOptions;
}

export interface BandaiValidatedCommitPayload {
  journalId: string;
  product: { setCode: string; prodId: string; officialName: string; hostname: string };
  manifestSummary: ManifestReconciliationSummary;
  acceptedNativeCards: BattleSpiritsCard[];
  updatedReprintCards: BattleSpiritsCard[];
  productSet: ProductSet;
}

export interface BandaiManifestImportHooks {
  /** Called strictly AFTER steps 1–9 succeed with zero errors. */
  createJournal?: (payload: {
    setCode: string;
    prodId: string;
    nativeCardIds: string[];
    reprintCardIds: string[];
  }) => Promise<string> | string;
  /** Called strictly AFTER journal creation succeeds. */
  commitBatch: (payload: BandaiValidatedCommitPayload) => Promise<void> | void;
}

export interface BandaiManifestImportReport {
  ok: boolean;
  mode: 'import' | 'read_only_audit';
  committed: boolean;
  journalId: string | null;
  product: { setCode: string; prodId: string; officialName: string; hostname: string } | null;
  manifestSummary: ManifestReconciliationSummary | null;
  accepted: {
    nativeCardIds: string[];
    reprintCardIds: string[];
  };
  rejected: Array<{ target: string; code: string; message: string }>;
  excluded: Array<{ cardNumber: string; jpName: string; reason: string }>;
  unresolved: Array<{ cardNumber: string; jpName: string; candidates: string[] }>;
  errors: SafeguardIssue[];
}

function buildNormalizedRows(rows: readonly OfficialManifestRow[]): OfficialManifestRow[] {
  return rows.map((row) => {
    const parsed = parseCardNumberFace(row.cardNumber);
    const effectiveFace = row.face || parsed.face || undefined;
    return {
      ...row,
      cardNumber: parsed.normalizedCardNumber,
      ...(effectiveFace ? { face: effectiveFace } : {}),
    };
  });
}

function collectExcludedAndUnresolved(rows: readonly OfficialManifestRow[]) {
  const excluded: Array<{ cardNumber: string; jpName: string; reason: string }> = [];
  const unresolved: Array<{ cardNumber: string; jpName: string; candidates: string[] }> = [];
  for (const row of rows) {
    if (row.classification === 'excluded_authorized') {
      excluded.push({
        cardNumber: row.cardNumber,
        jpName: row.jpName,
        reason: String(row.exclusionReason || '').trim(),
      });
    } else if (row.classification === 'ambiguous_match' || row.classification === 'unclassified') {
      unresolved.push({
        cardNumber: row.cardNumber,
        jpName: row.jpName,
        candidates: [...(row.candidateCardIds || [])],
      });
    }
  }
  return { excluded, unresolved };
}

function runSharedBandaiValidation(
  req: BandaiManifestImportRequest,
  opts: { allowIncompleteForAudit: boolean; auditReason?: string }
): {
  errors: SafeguardIssue[];
  product: { setCode: string; prodId: string; officialName: string; hostname: string } | null;
  manifestSummary: ManifestReconciliationSummary | null;
  acceptedNativeCards: BattleSpiritsCard[];
  updatedReprintCards: BattleSpiritsCard[];
  excluded: Array<{ cardNumber: string; jpName: string; reason: string }>;
  unresolved: Array<{ cardNumber: string; jpName: string; candidates: string[] }>;
} {
  const errors: SafeguardIssue[] = [];
  const registry = req.productRegistry ?? VERIFIED_BANDAI_PRODUCT_REGISTRY;

  // Step 1: Official source URL, exact HTTPS hostname, exact prodid, and product identity
  const productRes = validateOfficialProductIdentity(
    req.product,
    registry,
    req.productCheckOptions
  );
  if (!productRes.ok || productRes.errors.length > 0) {
    errors.push(...productRes.errors);
  }
  const productSetNorm = String(req.product.expectedSetCode || '').trim().toUpperCase();
  const manifestSetNorm = String(req.manifest.setCode || '').trim().toUpperCase();
  const productMetaSetNorm = String(req.productSet.setCode || '').trim().toUpperCase();
  if (productSetNorm && manifestSetNorm && productSetNorm !== manifestSetNorm) {
    errors.push({
      code: 'BANDAI_SET_CODE_MISMATCH',
      target: `${productSetNorm} vs ${manifestSetNorm}`,
      message: `Manifest setCode "${manifestSetNorm}" does not match validated product setCode "${productSetNorm}".`,
    });
  }
  if (productSetNorm && productMetaSetNorm && productSetNorm !== productMetaSetNorm) {
    errors.push({
      code: 'BANDAI_PRODUCT_SET_MISMATCH',
      target: `${productSetNorm} vs ${productMetaSetNorm}`,
      message: `ProductSet setCode "${productMetaSetNorm}" does not match validated product setCode "${productSetNorm}".`,
    });
  }

  // Step 2: Normalize card-number notation and A/B face identity (detect notation conflicts)
  const rawRows = Array.isArray(req.manifest.rows) ? req.manifest.rows : [];
  for (const rawRow of rawRows) {
    const parsed = parseCardNumberFace(rawRow.cardNumber);
    if (rawRow.face && parsed.face && rawRow.face !== parsed.face) {
      errors.push({
        code: 'MANIFEST_FACE_NOTATION_CONFLICT',
        target: `${manifestSetNorm || productSetNorm} / ${rawRow.cardNumber}`,
        message: `Row "${rawRow.cardNumber}" encodes face "${parsed.face}" but declares face="${rawRow.face}".`,
      });
    }
  }
  const normalizedRows = buildNormalizedRows(rawRows);
  const { excluded, unresolved } = collectExcludedAndUnresolved(normalizedRows);

  // Build effective post-import view for reconciliation:
  // existing catalog + proposed native additions + updated reprint records
  const existingById = new Map<string, BattleSpiritsCard>();
  for (const c of req.catalogCards) {
    if (existingById.has(c.id)) {
      errors.push({
        code: 'DUPLICATE_CANONICAL_ID',
        target: c.id,
        message: `Existing catalog already contains duplicate canonical ID "${c.id}".`,
      });
    } else {
      existingById.set(c.id, c);
    }
  }

  // Steps 5, 6, 7: Validate native cards & reprint associations before full manifest reconciliation
  const acceptedNativeCards: BattleSpiritsCard[] = [];
  const updatedReprintCards: BattleSpiritsCard[] = [];
  const plannedNativeIds = new Set<string>();
  const plannedCatalogById = new Map<string, BattleSpiritsCard>(existingById);

  for (const candidate of req.nativeCardsToAdd) {
    const card = candidate.card;
    if (!card?.id) {
      errors.push({
        code: 'NATIVE_CARD_ID_MISSING',
        target: card?.cardNumber || 'unknown',
        message: 'Native card candidate is missing canonical id.',
      });
      continue;
    }
    if (plannedNativeIds.has(card.id)) {
      errors.push({
        code: 'DUPLICATE_CANONICAL_ID',
        target: card.id,
        message: `Duplicate native card candidate ID "${card.id}" in import batch.`,
      });
      continue;
    }
    if (existingById.has(card.id)) {
      errors.push({
        code: 'NATIVE_CARD_ID_COLLISION',
        target: card.id,
        message: `Native card candidate "${card.id}" collides with an existing catalog record. Use reprint association instead of overwriting or duplicating.`,
      });
      continue;
    }
    if (String(card.setCode || '').trim().toUpperCase() !== productSetNorm) {
      errors.push({
        code: 'NATIVE_SETCODE_MISMATCH',
        target: card.id,
        message: `Native card "${card.id}" has setCode "${card.setCode}", expected "${productSetNorm}".`,
      });
    }

    const provRes = validateTranslationProvenance(card, candidate.translationOptions);
    if (!provRes.ok || provRes.errors.length > 0) errors.push(...provRes.errors);

    const honestyRes = validateVerificationHonesty(card);
    if (!honestyRes.ok || honestyRes.errors.length > 0) errors.push(...honestyRes.errors);

    if (Array.isArray(card.associatedSetCodes)) {
      const upper = card.associatedSetCodes.map((s) => String(s || '').trim().toUpperCase());
      if (new Set(upper).size !== upper.length) {
        errors.push({
          code: 'DUPLICATE_REPRINT_ASSOCIATION',
          target: card.id,
          message: `Duplicate values in associatedSetCodes: [${card.associatedSetCodes.join(', ')}].`,
        });
      }
    }

    plannedNativeIds.add(card.id);
    plannedCatalogById.set(card.id, card);
    acceptedNativeCards.push(card);
  }

  for (const item of req.reprintAssociations) {
    const { proposal } = item;
    if (!existingById.has(proposal.beforeCard.id)) {
      errors.push({
        code: 'REPRINT_CANONICAL_NOT_FOUND',
        target: proposal.beforeCard.id,
        message: `Reprint canonical record "${proposal.beforeCard.id}" does not exist in baseline catalog.`,
      });
    }
    if (String(proposal.reprintSetCode || '').trim().toUpperCase() !== productSetNorm) {
      errors.push({
        code: 'REPRINT_SETCODE_MISMATCH',
        target: proposal.canonicalCardId,
        message: `Reprint proposal reprintSetCode "${proposal.reprintSetCode}" does not match validated product "${productSetNorm}".`,
      });
    }
    if (plannedNativeIds.has(proposal.afterCard.id)) {
      errors.push({
        code: 'REPRINT_DUPLICATED_AS_NATIVE',
        target: proposal.afterCard.id,
        message: `Reprint canonical record "${proposal.afterCard.id}" must not also appear in nativeCardsToAdd.`,
      });
    }

    const assocRes = validateReprintAssociation(proposal);
    if (!assocRes.ok || assocRes.errors.length > 0) errors.push(...assocRes.errors);

    const provRes = validateTranslationProvenance(proposal.afterCard, {
      ...item.translationOptions,
      previousCard: proposal.beforeCard,
    });
    if (!provRes.ok || provRes.errors.length > 0) errors.push(...provRes.errors);

    const honestyRes = validateVerificationHonesty(proposal.afterCard);
    if (!honestyRes.ok || honestyRes.errors.length > 0) errors.push(...honestyRes.errors);

    plannedCatalogById.set(proposal.afterCard.id, proposal.afterCard);
    updatedReprintCards.push(proposal.afterCard);
  }

  // Reconcile projected post-import catalog against the COMPLETE official manifest (Steps 3 & 4)
  // On import path, requireCompleteForImport is ALWAYS hardcoded true and cannot be weakened.
  const projectedCatalog = Array.from(plannedCatalogById.values());
  const reconciledRows: OfficialManifestRow[] = opts.allowIncompleteForAudit
    ? normalizedRows
    : normalizedRows.map((row) => {
        if (row.classification === 'missing_native') {
          const parsedRow = parseCardNumberFace(row.cardNumber);
          const matchingAdded = acceptedNativeCards.filter((c) => {
            const p = parseCardNumberFace(c.cardNumber);
            return (
              p.designKey === parsedRow.designKey &&
              p.face === (row.face || parsedRow.face || null)
            );
          });
          if (matchingAdded.length === 1) {
            return {
              ...row,
              classification: 'native_existing',
              canonicalCardId: matchingAdded[0].id,
            };
          }
          if (matchingAdded.length > 1) {
            return {
              ...row,
              classification: 'ambiguous_match',
              candidateCardIds: matchingAdded.map((c) => c.id),
            };
          }
        }
        if (row.classification === 'existing_reprint_missing_association' && row.canonicalCardId) {
          const updated = updatedReprintCards.find((c) => c.id === row.canonicalCardId);
          if (updated) {
            return {
              ...row,
              classification: 'existing_reprint_associated',
            };
          }
        }
        return row;
      });

  const manifestRes = reconcileManifestAgainstCatalog(
    {
      ...req.manifest,
      rows: reconciledRows,
      requireCompleteForImport: !opts.allowIncompleteForAudit,
      allowIncompleteForAudit: opts.allowIncompleteForAudit,
      auditReason: opts.auditReason,
    },
    projectedCatalog
  );
  if (!manifestRes.ok || manifestRes.errors.length > 0) {
    errors.push(...manifestRes.errors);
  }

  // Step 8: Validate ProductSet metadata against projected catalog
  const setRes = validateProductSetMetadata(req.productSet, projectedCatalog, {
    ...req.productSetOptions,
    verifiedJpName: req.productSetOptions?.verifiedJpName ?? req.productSet.jpName,
    isVerifiedSet: true,
    manifestIsComplete: !opts.allowIncompleteForAudit,
  });
  if (!setRes.ok || setRes.errors.length > 0) {
    errors.push(...setRes.errors);
  }

  return {
    errors,
    product: productRes.summary ?? null,
    manifestSummary: manifestRes.summary ?? null,
    acceptedNativeCards,
    updatedReprintCards,
    excluded,
    unresolved,
  };
}

/**
 * Separate read-only audit mode for inspecting incomplete official Bandai manifests.
 * Cannot perform any persistent writes.
 */
export function auditBandaiManifestReadOnly(
  req: BandaiManifestImportRequest,
  auditReason: string
): BandaiManifestImportReport {
  const cleanReason = String(auditReason || '').trim();
  const res = runSharedBandaiValidation(req, {
    allowIncompleteForAudit: true,
    auditReason: cleanReason || 'Read-only Bandai manifest audit',
  });
  const ok = res.errors.length === 0;
  return {
    ok,
    mode: 'read_only_audit',
    committed: false,
    journalId: null,
    product: res.product,
    manifestSummary: res.manifestSummary,
    accepted: {
      nativeCardIds: res.acceptedNativeCards.map((c) => c.id),
      reprintCardIds: res.updatedReprintCards.map((c) => c.id),
    },
    rejected: res.errors.map((e) => ({ target: e.target, code: e.code, message: e.message })),
    excluded: res.excluded,
    unresolved: res.unresolved,
    errors: res.errors,
  };
}

/**
 * Mandatory fail-closed commit entry point for standalone Bandai manifest imports.
 * Callers cannot disable completeness checks or bypass any validation step.
 * No journal is created and no write callback executes unless steps 1–9 pass with zero errors.
 */
export async function executeValidatedBandaiManifestImport(
  req: BandaiManifestImportRequest,
  hooks: BandaiManifestImportHooks
): Promise<BandaiManifestImportReport> {
  const res = runSharedBandaiValidation(req, {
    allowIncompleteForAudit: false,
  });

  // Step 9: Zero errors required across the entire batch before ANY journal or persistent write
  if (res.errors.length > 0 || !res.product || !res.manifestSummary) {
    return {
      ok: false,
      mode: 'import',
      committed: false,
      journalId: null,
      product: res.product,
      manifestSummary: res.manifestSummary,
      accepted: {
        nativeCardIds: [],
        reprintCardIds: [],
      },
      rejected: res.errors.map((e) => ({ target: e.target, code: e.code, message: e.message })),
      excluded: res.excluded,
      unresolved: res.unresolved,
      errors: res.errors,
    };
  }

  // Step 10: Only now create journal and execute persistent commit
  const journalId = hooks.createJournal
    ? await hooks.createJournal({
        setCode: res.product.setCode,
        prodId: res.product.prodId,
        nativeCardIds: res.acceptedNativeCards.map((c) => c.id),
        reprintCardIds: res.updatedReprintCards.map((c) => c.id),
      })
    : `bandai-${res.product.setCode.toLowerCase()}-${Date.now().toString(36)}`;

  await hooks.commitBatch({
    journalId,
    product: res.product,
    manifestSummary: res.manifestSummary,
    acceptedNativeCards: res.acceptedNativeCards,
    updatedReprintCards: res.updatedReprintCards,
    productSet: req.productSet,
  });

  return {
    ok: true,
    mode: 'import',
    committed: true,
    journalId,
    product: res.product,
    manifestSummary: res.manifestSummary,
    accepted: {
      nativeCardIds: res.acceptedNativeCards.map((c) => c.id),
      reprintCardIds: res.updatedReprintCards.map((c) => c.id),
    },
    rejected: [],
    excluded: res.excluded,
    unresolved: res.unresolved,
    errors: [],
  };
}
