import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type ManualCardMapping,
  isValidManualFileName,
  isValidManualWikiTitle,
  listManualCardMappings,
} from './manualCardMappings.ts';
import { fetchWikiJson, WIKI_BASE } from './wikiService.ts';
import { resolveCatalogRuntimeDir } from './catalogStorage.ts';
import {
  type DnsLookupFn,
  safeExternalFetchWithRedirects,
  SsrfBlockedError,
  validateSafeExternalHttpUrl,
  validateSafeExternalHttpUrlAsync,
} from './urlSafety.ts';

const VALID_VALIDATION_STATUSES = new Set<ArtworkValidationStatus>([
  'healthy',
  'broken',
  'redirected',
  'unverified',
  'temporarily_unavailable',
]);

export type ArtworkValidationStatus =
  | 'healthy'
  | 'broken'
  | 'redirected'
  | 'unverified'
  | 'temporarily_unavailable';

export type MappingType = 'direct_url' | 'wiki_file' | 'wiki_title';

export interface ArtworkValidationRecord {
  mappingKey: string;
  cardId: string;
  cardName: string;
  cardNumber: string;
  setCode: string;
  mappingType: MappingType;
  originalUrl: string;
  wikiTitle: string;
  fileName: string;
  status: ArtworkValidationStatus;
  httpStatus: number;
  finalUrl: string;
  redirectedFrom?: string;
  lastCheckedAt: string;
  lastSuccessAt: string;
  consecutiveFailures: number;
  failureReason: string;
  lastCycleId: string;
}

export interface ValidationCycleProgress {
  cycleId: string;
  triggerSource: 'manual' | 'scheduled' | 'retry_failed' | 'single' | 'resume';
  status: 'idle' | 'running' | 'paused' | 'completed';
  startedAt: string | null;
  completedAt: string | null;
  totalKeys: number;
  completedKeysCount: number;
  pendingKeys: string[];
}

export interface ValidationSchedulerState {
  intervalHours: number;
  inProcessTimerActive: boolean;
  lastScheduledRunAt: string | null;
  nextScheduledRunAt: string | null;
  cloudRunExternalCronEndpoint: string;
  cronSecretConfigured: boolean;
  storageDir?: string;
  storageMode?: 'env' | 'workspace' | 'tmp_fallback' | 'custom_path' | 'unavailable';
  persistenceDurable?: boolean;
  persistenceAvailable?: boolean;
}

export interface ManualValidationState {
  updatedAt: string | null;
  cycle: ValidationCycleProgress;
  records: Record<string, ArtworkValidationRecord>;
  lastScheduledRunAt: string | null;
  nextScheduledRunAt: string | null;
}

export interface ManualValidationSummary {
  total: number;
  healthy: number;
  broken: number;
  redirected: number;
  temporarily_unavailable: number;
  unverified: number;
}

export interface ManualValidationDependencies {
  fetchFn?: typeof fetch;
  dnsLookupFn?: DnsLookupFn;
  fetchWikiJsonFn?: (params: Record<string, string>) => Promise<Record<string, unknown>>;
  mappingsProvider?: () => ManualCardMapping[];
  stateFilePath?: string;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  maxRetries?: number;
  concurrency?: number;
  batchSize?: number;
  intervalHours?: number;
}

export interface ValidationStorageLocation {
  dir: string;
  stateFilePath: string;
  source: 'env' | 'workspace' | 'tmp_fallback' | 'custom_path' | 'unavailable';
  isTemporary: boolean;
  writable: boolean;
  warning?: string;
}

const VALIDATION_STATE_FILENAME = 'manual-validation-state.json';
const loggedStorageWarnings = new Set<string>();

export function resetValidationStorageWarningsForTests(): void {
  loggedStorageWarnings.clear();
}

function logStorageWarningOnce(key: string, message: string): void {
  if (loggedStorageWarnings.has(key)) return;
  loggedStorageWarnings.add(key);
  console.warn(message);
}

function isTemporaryStoragePath(targetPath: string): boolean {
  const resolved = path.resolve(targetPath);
  const tmpRoot = path.resolve(os.tmpdir());
  return (
    resolved === tmpRoot ||
    resolved.startsWith(tmpRoot + path.sep) ||
    resolved === '/tmp' ||
    resolved.startsWith('/tmp/')
  );
}

function isDeployedCloudRunEnvironment(): boolean {
  if (process.env.K_REVISION && process.env.K_REVISION.trim()) {
    return true;
  }
  const kService = process.env.K_SERVICE?.trim();
  return Boolean(kService && !kService.startsWith('ais-dev-'));
}

function canWriteDirectory(dirPath: string): boolean {
  try {
    let current = path.resolve(dirPath);
    while (true) {
      if (fs.existsSync(current)) {
        const stat = fs.statSync(current);
        if (!stat.isDirectory()) return false;
        fs.accessSync(current, fs.constants.W_OK | fs.constants.X_OK);
        return true;
      }
      const parent = path.dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  } catch {
    return false;
  }
}

export function resolveValidationRuntimeStorage(overrideDir?: string): ValidationStorageLocation {
  const rawOverride =
    overrideDir !== undefined ? overrideDir.trim() : process.env.VALIDATION_RUNTIME_DIR?.trim();

  if (rawOverride) {
    const resolvedDir = path.resolve(rawOverride);
    const isTemporary = isTemporaryStoragePath(resolvedDir);
    const writable = canWriteDirectory(resolvedDir);
    const stateFilePath = path.join(resolvedDir, VALIDATION_STATE_FILENAME);
    if (!writable) {
      const warning =
        `[manualUrlValidator] VALIDATION_RUNTIME_DIR "${resolvedDir}" is not writable; ` +
        'manual URL validation persistence is unavailable.';
      logStorageWarningOnce(`unavailable:env:${resolvedDir}`, warning);
      return {
        dir: resolvedDir,
        stateFilePath,
        source: 'unavailable',
        isTemporary,
        writable: false,
        warning,
      };
    }
    if (isTemporary) {
      const warning =
        `[manualUrlValidator] Using temporary validation directory "${resolvedDir}". ` +
        'Validation state here is ephemeral and will not persist across container restarts or deployments.';
      logStorageWarningOnce(`tmp:env:${resolvedDir}`, warning);
    }
    return {
      dir: resolvedDir,
      stateFilePath,
      source: 'env',
      isTemporary,
      writable: true,
    };
  }

  const workspaceDir = resolveCatalogRuntimeDir();
  const cloudRunDeployed = isDeployedCloudRunEnvironment();
  if (!cloudRunDeployed && canWriteDirectory(workspaceDir)) {
    return {
      dir: workspaceDir,
      stateFilePath: path.join(workspaceDir, VALIDATION_STATE_FILENAME),
      source: 'workspace',
      isTemporary: isTemporaryStoragePath(workspaceDir),
      writable: true,
    };
  }

  const tmpFallbackDir = path.join(os.tmpdir(), 'bsdatabase-validation');
  const tmpStateFile = path.join(tmpFallbackDir, VALIDATION_STATE_FILENAME);
  if (canWriteDirectory(tmpFallbackDir)) {
    const reason = cloudRunDeployed
      ? 'Cloud Run deployment runtime detected'
      : `workspace directory "${workspaceDir}" is not writable`;
    const warning =
      `[manualUrlValidator] ${reason}; storing manual URL validation state in temporary directory "${tmpFallbackDir}". ` +
      'This /tmp state is ephemeral across container restarts/revisions. Configure VALIDATION_RUNTIME_DIR with persistent storage or Firestore rehydration for durable state.';
    logStorageWarningOnce(`tmp:fallback:${tmpFallbackDir}`, warning);
    return {
      dir: tmpFallbackDir,
      stateFilePath: tmpStateFile,
      source: 'tmp_fallback',
      isTemporary: true,
      writable: true,
      warning,
    };
  }

  const warning =
    `[manualUrlValidator] Neither workspace directory "${workspaceDir}" nor fallback "${tmpFallbackDir}" is writable; ` +
    'manual URL validation persistence is unavailable.';
  logStorageWarningOnce(`unavailable:fallback:${tmpFallbackDir}`, warning);
  return {
    dir: tmpFallbackDir,
    stateFilePath: tmpStateFile,
    source: 'unavailable',
    isTemporary: true,
    writable: false,
    warning,
  };
}

export function resolveValidationRuntimeDir(overrideDir?: string): string {
  return resolveValidationRuntimeStorage(overrideDir).dir;
}

export function getDefaultValidationStateFile(overrideDir?: string): string {
  return resolveValidationRuntimeStorage(overrideDir).stateFilePath;
}

const DISALLOWED_ICON_RE =
  /(?:^|[_/\s:-])(?:(?:stan|red|purple|white|yellow|green|blue|gold|god|soul|ultimate|omni|all)[_\s]+)?(?:core|symbol|gem|ex[_\s]+symbol)(?:[_.\s]|$)|(?:stan_?soul_?core|soul_?core|ex_?symbol|reduction\.png|rarity_|button|banner\.jpe?g|flash\d+\.png|bursticon)/i;

const runningLocks = new Set<string>();
let activeSchedulerTimer: ReturnType<typeof setInterval> | null = null;
let activeCatchupTimer: ReturnType<typeof setTimeout> | null = null;

function resolveIntervalHours(overrideHours?: number): number {
  if (typeof overrideHours === 'number' && Number.isFinite(overrideHours) && overrideHours > 0) {
    return overrideHours;
  }
  const envRaw = Number(process.env.MANUAL_VALIDATION_INTERVAL_HOURS || 24);
  return Number.isFinite(envRaw) && envRaw > 0 ? envRaw : 24;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function timingSafeSecretMatch(provided: string, expected: string): boolean {
  const hashProvided = crypto.createHash('sha256').update(provided).digest();
  const hashExpected = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(hashProvided, hashExpected);
}

function extractHeaderValue(val: string | string[] | undefined): string {
  if (Array.isArray(val)) return String(val[0] || '').trim();
  return typeof val === 'string' ? val.trim() : '';
}

export function verifyScheduledValidationAuth(
  headers: Record<string, string | string[] | undefined>,
  expectedSecretInput = process.env.VALIDATION_CRON_SECRET,
  options?: { requireSecret?: boolean }
): {
  authorized: boolean;
  method: 'none' | 'x-validation-cron-secret' | 'bearer' | 'rejected';
  reason?: 'secret_not_configured' | 'mismatch';
} {
  const expected = (expectedSecretInput || '').trim();
  if (!expected) {
    if (options?.requireSecret) {
      return { authorized: false, method: 'rejected', reason: 'secret_not_configured' };
    }
    return { authorized: true, method: 'none' };
  }

  const customSecret = extractHeaderValue(headers['x-validation-cron-secret']);
  if (customSecret && timingSafeSecretMatch(customSecret, expected)) {
    return { authorized: true, method: 'x-validation-cron-secret' };
  }

  const authHeader = extractHeaderValue(headers.authorization);
  if (/^Bearer\s+/i.test(authHeader)) {
    const bearerToken = authHeader.replace(/^Bearer\s+/i, '').trim();
    if (bearerToken && timingSafeSecretMatch(bearerToken, expected)) {
      return { authorized: true, method: 'bearer' };
    }
  }

  return { authorized: false, method: 'rejected', reason: 'mismatch' };
}

function ensureDir(filePath: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function buildDeterministicMappingKey(mapping: ManualCardMapping, index = 0): string {
  const seed =
    mapping.cardId?.trim() ||
    mapping.cardNumber?.trim() ||
    mapping.name?.trim() ||
    mapping.wikiTitle?.trim() ||
    `mapping-${index}`;
  const revTag =
    typeof mapping.isRevival === 'boolean' ? (mapping.isRevival ? '-rv' : '-orig') : '';
  const cleaned = `${seed}${revTag}`
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96);
  const hash = crypto
    .createHash('sha1')
    .update(`${mapping.cardId || ''}|${mapping.cardNumber || ''}|${mapping.name || ''}|${mapping.isRevival ?? ''}|${index}`)
    .digest('hex')
    .slice(0, 8);
  return `${cleaned || 'mapping'}-${hash}`.slice(0, 128);
}

function inferSetCodeFromMapping(mapping: ManualCardMapping): string {
  const num = (mapping.cardNumber || '').trim().toUpperCase();
  const match = num.match(/^([A-Z0-9]+)-/);
  if (match) return match[1];
  const idMatch = (mapping.cardId || '').trim().toUpperCase().match(/^([A-Z0-9]+)-/);
  return idMatch ? idMatch[1] : '';
}

function classifyMappingType(mapping: ManualCardMapping): MappingType {
  if (mapping.artworkUrl?.trim()) return 'direct_url';
  if (mapping.fileName?.trim()) return 'wiki_file';
  return 'wiki_title';
}

function resolveDisplayOriginalUrl(mapping: ManualCardMapping): string {
  if (mapping.artworkUrl?.trim()) return mapping.artworkUrl.trim();
  if (mapping.fileName?.trim()) {
    return `${WIKI_BASE}File:${encodeURIComponent(
      mapping.fileName.trim().replace(/^File:/i, '').replace(/\s+/g, '_')
    )}`;
  }
  if (mapping.wikiTitle?.trim()) {
    return `${WIKI_BASE}${encodeURIComponent(
      mapping.wikiTitle.trim().replace(/\s+/g, '_')
    )}`;
  }
  return '';
}

function createInitialRecord(
  mapping: ManualCardMapping,
  index: number,
  existing?: ArtworkValidationRecord
): ArtworkValidationRecord {
  const mappingKey = buildDeterministicMappingKey(mapping, index);
  const mappingType = classifyMappingType(mapping);
  const originalUrl = resolveDisplayOriginalUrl(mapping);

  // If the URL or file/title changed cleanly on disk, reset status to unverified rather than keeping stale broken status
  const targetChanged =
    existing &&
    (existing.originalUrl !== originalUrl ||
      existing.wikiTitle !== (mapping.wikiTitle || '') ||
      existing.fileName !== (mapping.fileName || ''));

  return {
    mappingKey,
    cardId: (mapping.cardId || '').slice(0, 128),
    cardName: (mapping.name || mapping.wikiTitle || '').slice(0, 200),
    cardNumber: (mapping.cardNumber || '').slice(0, 64),
    setCode: inferSetCodeFromMapping(mapping).slice(0, 64),
    mappingType,
    originalUrl: originalUrl.slice(0, 1000),
    wikiTitle: (mapping.wikiTitle || '').slice(0, 200),
    fileName: (mapping.fileName || '').slice(0, 250),
    status: targetChanged ? 'unverified' : existing?.status || 'unverified',
    httpStatus: targetChanged ? 0 : existing?.httpStatus || 0,
    finalUrl: targetChanged ? '' : existing?.finalUrl || '',
    redirectedFrom: targetChanged ? undefined : existing?.redirectedFrom,
    lastCheckedAt: targetChanged ? '' : existing?.lastCheckedAt || '',
    lastSuccessAt: existing?.lastSuccessAt || '',
    consecutiveFailures: targetChanged ? 0 : existing?.consecutiveFailures || 0,
    failureReason: targetChanged ? '' : existing?.failureReason || '',
    lastCycleId: existing?.lastCycleId || '',
  };
}

function createEmptyState(): ManualValidationState {
  return {
    updatedAt: null,
    cycle: {
      cycleId: '',
      triggerSource: 'manual',
      status: 'idle',
      startedAt: null,
      completedAt: null,
      totalKeys: 0,
      completedKeysCount: 0,
      pendingKeys: [],
    },
    records: {},
    lastScheduledRunAt: null,
    nextScheduledRunAt: null,
  };
}

export function loadValidationState(
  stateFilePath = getDefaultValidationStateFile()
): ManualValidationState {
  try {
    if (fs.existsSync(stateFilePath)) {
      const raw = fs.readFileSync(stateFilePath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<ManualValidationState>;
      const base = createEmptyState();
      return {
        updatedAt: parsed.updatedAt || null,
        cycle: parsed.cycle ? { ...base.cycle, ...parsed.cycle } : base.cycle,
        records: parsed.records || {},
        lastScheduledRunAt: parsed.lastScheduledRunAt || null,
        nextScheduledRunAt: parsed.nextScheduledRunAt || null,
      };
    }
  } catch {
    // Corrupted state recovers cleanly
  }
  return createEmptyState();
}

export function saveValidationState(
  state: ManualValidationState,
  stateFilePath = getDefaultValidationStateFile()
): boolean {
  const tmpPath = `${stateFilePath}.tmp`;
  try {
    ensureDir(stateFilePath);
    state.updatedAt = new Date().toISOString();
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf-8');
    fs.renameSync(tmpPath, stateFilePath);
    return true;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup error
    }
    const reason = err instanceof Error ? err.message : String(err);
    logStorageWarningOnce(
      `write-error:${stateFilePath}`,
      `[manualUrlValidator] Validation persistence unavailable at "${stateFilePath}" (${reason}); continuing without saving validation state to disk.`
    );
    return false;
  }
}

/**
 * Synchronizes current mappings from ManualWikiMapping into the validation state
 * without ever modifying or deleting original ManualWikiMapping entries.
 */
export function syncMappingsIntoValidationState(
  deps?: ManualValidationDependencies
): { state: ManualValidationState; entriesByKey: Map<string, ManualCardMapping> } {
  const filePath = deps?.stateFilePath || getDefaultValidationStateFile();
  const state = loadValidationState(filePath);
  const mappings = (deps?.mappingsProvider || listManualCardMappings)();
  const entriesByKey = new Map<string, ManualCardMapping>();
  const activeKeys = new Set<string>();

  mappings.forEach((mapping, idx) => {
    const key = buildDeterministicMappingKey(mapping, idx);
    activeKeys.add(key);
    entriesByKey.set(key, mapping);
    state.records[key] = createInitialRecord(mapping, idx, state.records[key]);
  });

  // Remove orphaned validation status records only if mapping no longer exists in code
  for (const existingKey of Object.keys(state.records)) {
    if (!activeKeys.has(existingKey)) {
      delete state.records[existingKey];
    }
  }

  return { state, entriesByKey };
}

/**
 * Rehydrates server validation state from durable Firestore artworkValidations records
 * after Cloud Run cold starts/restarts without touching ManualWikiMapping.
 */
export function mergeFirestoreValidationRecords(
  incomingRecords: ArtworkValidationRecord[],
  deps?: ManualValidationDependencies
): { mergedCount: number; summary: ManualValidationSummary } {
  const filePath = deps?.stateFilePath || getDefaultValidationStateFile();
  const { state } = syncMappingsIntoValidationState(deps);
  let mergedCount = 0;

  const boundedIncoming = Array.isArray(incomingRecords)
    ? incomingRecords.slice(0, 10_000)
    : [];

  for (const incoming of boundedIncoming) {
    if (
      !incoming ||
      typeof incoming.mappingKey !== 'string' ||
      !incoming.mappingKey ||
      incoming.mappingKey.length > 512
    ) {
      continue;
    }
    const local = state.records[incoming.mappingKey];
    if (!local) continue;

    // Only apply Firestore record if it has the same target URL and is newer (or local is unverified)
    const sameTarget =
      !local.originalUrl ||
      !incoming.originalUrl ||
      local.originalUrl === incoming.originalUrl;
    if (!sameTarget) continue;

    const localCheckedMs = local.lastCheckedAt ? Date.parse(local.lastCheckedAt) : 0;
    const incomingCheckedMs =
      typeof incoming.lastCheckedAt === 'string' && incoming.lastCheckedAt
        ? Date.parse(incoming.lastCheckedAt)
        : 0;
    const hasValidIncomingChecked =
      Number.isFinite(incomingCheckedMs) && incomingCheckedMs > 0;
    if (
      local.status === 'unverified' ||
      (hasValidIncomingChecked && incomingCheckedMs > (Number.isFinite(localCheckedMs) ? localCheckedMs : 0))
    ) {
      const nextStatus: ArtworkValidationStatus = VALID_VALIDATION_STATUSES.has(
        incoming.status
      )
        ? incoming.status
        : local.status;
      const rawHttpStatus = Number(incoming.httpStatus);
      const nextHttpStatus = Number.isFinite(rawHttpStatus)
        ? Math.max(0, Math.min(999, Math.trunc(rawHttpStatus)))
        : 0;
      const rawFailures = Number(incoming.consecutiveFailures);
      const nextFailures = Number.isFinite(rawFailures)
        ? Math.max(0, Math.min(10_000, Math.trunc(rawFailures)))
        : 0;
      const safeFinalUrl =
        typeof incoming.finalUrl === 'string' &&
        incoming.finalUrl.trim() &&
        validateSafeExternalHttpUrl(incoming.finalUrl.trim()).ok
          ? incoming.finalUrl.trim().slice(0, 2048)
          : local.finalUrl;
      const safeRedirectedFrom =
        typeof incoming.redirectedFrom === 'string' &&
        incoming.redirectedFrom.trim() &&
        validateSafeExternalHttpUrl(incoming.redirectedFrom.trim()).ok
          ? incoming.redirectedFrom.trim().slice(0, 2048)
          : local.redirectedFrom;
      const nextCheckedAt = hasValidIncomingChecked
        ? String(incoming.lastCheckedAt).slice(0, 64)
        : local.lastCheckedAt;
      const incomingSuccessMs =
        typeof incoming.lastSuccessAt === 'string' && incoming.lastSuccessAt
          ? Date.parse(incoming.lastSuccessAt)
          : Number.NaN;
      const nextSuccessAt = Number.isFinite(incomingSuccessMs)
        ? String(incoming.lastSuccessAt).slice(0, 64)
        : local.lastSuccessAt;

      state.records[incoming.mappingKey] = {
        ...local,
        status: nextStatus,
        httpStatus: nextHttpStatus,
        finalUrl: safeFinalUrl,
        redirectedFrom: safeRedirectedFrom,
        lastCheckedAt: nextCheckedAt,
        lastSuccessAt: nextSuccessAt,
        consecutiveFailures: nextFailures,
        failureReason:
          typeof incoming.failureReason === 'string'
            ? incoming.failureReason.slice(0, 500)
            : '',
        lastCycleId:
          typeof incoming.lastCycleId === 'string' && incoming.lastCycleId.trim()
            ? incoming.lastCycleId.trim().slice(0, 128)
            : local.lastCycleId,
      };
      if (hasValidIncomingChecked) {
        const prevSchedMs = state.lastScheduledRunAt ? Date.parse(state.lastScheduledRunAt) : 0;
        if (incomingCheckedMs > (Number.isFinite(prevSchedMs) ? prevSchedMs : 0)) {
          state.lastScheduledRunAt = nextCheckedAt;
        }
      }
      mergedCount++;
    }
  }

  if (mergedCount > 0) {
    saveValidationState(state, filePath);
  }

  return {
    mergedCount,
    summary: summarizeValidationRecords(Object.values(state.records)),
  };
}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || (status >= 500 && status <= 599);
}

function isPermanentBrokenHttpStatus(status: number): boolean {
  return status === 404 || status === 410;
}

function parseRetryAfterMs(headerVal: string | null): number {
  if (!headerVal) return 0;
  const secs = Number(headerVal);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(5000, Math.max(50, secs * 1000));
  }
  return 0;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  fetchFn: typeof fetch
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Request timeout after ${timeoutMs}ms`)), timeoutMs);
  try {
    return await fetchFn(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

interface HttpCheckOutcome {
  status: ArtworkValidationStatus;
  httpStatus: number;
  finalUrl: string;
  redirectedFrom?: string;
  failureReason: string;
}

async function probeHttpUrlWithRedirects(
  targetUrl: string,
  deps?: ManualValidationDependencies
): Promise<HttpCheckOutcome> {
  const customFetchFn = deps?.fetchFn;
  const dnsLookupFn = deps?.dnsLookupFn;
  const timeoutMs = deps?.timeoutMs ?? 8000;
  const maxRetries = deps?.maxRetries ?? 2;
  const sleepFn = deps?.sleepFn || defaultSleep;

  const validateHopUrl = async (raw: string) => {
    if (!customFetchFn || dnsLookupFn) {
      return validateSafeExternalHttpUrlAsync(raw, { dnsLookupFn });
    }
    return validateSafeExternalHttpUrl(raw);
  };

  const initialCheck = await validateHopUrl(targetUrl);
  if (!initialCheck.ok) {
    return {
      status: 'broken',
      httpStatus: 400,
      finalUrl: targetUrl,
      failureReason: initialCheck.reason || 'Disallowed target URL',
    };
  }

  let currentUrl = initialCheck.url ? initialCheck.url.toString() : targetUrl;
  let redirectCount = 0;
  const maxHops = 5;
  let attempt = 0;

  if (!customFetchFn) {
    while (true) {
      try {
        let safeRes = await safeExternalFetchWithRedirects(currentUrl, {
          method: 'HEAD',
          headers: { 'User-Agent': 'BSDatabaseLinkValidator/1.0' },
          timeoutMs,
          maxRedirects: maxHops,
          maxResponseBytes: 0,
          dnsLookupFn,
        });

        // Fallback to lightweight ranged GET if server rejects HEAD
        if (
          safeRes.status === 405 ||
          safeRes.status === 501 ||
          safeRes.status === 403 ||
          safeRes.status === 400
        ) {
          safeRes = await safeExternalFetchWithRedirects(currentUrl, {
            method: 'GET',
            headers: {
              'User-Agent': 'BSDatabaseLinkValidator/1.0',
              Range: 'bytes=0-0',
            },
            timeoutMs,
            maxRedirects: maxHops,
            maxResponseBytes: 64 * 1024,
            dnsLookupFn,
          });
        }

        const resolvedUrl = safeRes.finalUrl || currentUrl;
        const hops = safeRes.redirectCount;
        if (safeRes.status >= 300 && safeRes.status < 400) {
          return {
            status: 'broken',
            httpStatus: safeRes.status,
            finalUrl: resolvedUrl,
            redirectedFrom: hops > 0 ? targetUrl : undefined,
            failureReason: `HTTP ${safeRes.status} redirect missing Location header`,
          };
        }

        const contentType = (safeRes.headers.get('content-type') || '').toLowerCase();
        if (safeRes.status >= 200 && safeRes.status < 300) {
          if (contentType.includes('text/html')) {
            return {
              status: 'broken',
              httpStatus: safeRes.status,
              finalUrl: resolvedUrl,
              redirectedFrom: hops > 0 ? targetUrl : undefined,
              failureReason: `Expected image resource but received ${contentType}`,
            };
          }
          return {
            status: hops > 0 ? 'redirected' : 'healthy',
            httpStatus: safeRes.status,
            finalUrl: resolvedUrl,
            redirectedFrom: hops > 0 ? targetUrl : undefined,
            failureReason:
              hops > 0 ? `Redirected (${hops} hop${hops > 1 ? 's' : ''}) to ${resolvedUrl}` : '',
          };
        }

        if (isPermanentBrokenHttpStatus(safeRes.status)) {
          return {
            status: 'broken',
            httpStatus: safeRes.status,
            finalUrl: resolvedUrl,
            redirectedFrom: hops > 0 ? targetUrl : undefined,
            failureReason: `HTTP ${safeRes.status} resource not found`,
          };
        }

        if (isTransientHttpStatus(safeRes.status)) {
          if (attempt < maxRetries) {
            attempt++;
            const waitMs = parseRetryAfterMs(safeRes.headers.get('retry-after')) || 150 * attempt;
            await sleepFn(waitMs);
            continue;
          }
          return {
            status: 'temporarily_unavailable',
            httpStatus: safeRes.status,
            finalUrl: resolvedUrl,
            redirectedFrom: hops > 0 ? targetUrl : undefined,
            failureReason:
              safeRes.status === 429
                ? 'HTTP 429 rate limited after bounded retries'
                : `HTTP ${safeRes.status} temporary upstream error`,
          };
        }

        return {
          status: 'broken',
          httpStatus: safeRes.status,
          finalUrl: resolvedUrl,
          redirectedFrom: hops > 0 ? targetUrl : undefined,
          failureReason: `Unexpected HTTP ${safeRes.status}`,
        };
      } catch (err) {
        if (err instanceof SsrfBlockedError) {
          return {
            status: 'broken',
            httpStatus: err.statusCode,
            finalUrl: currentUrl,
            redirectedFrom: currentUrl !== targetUrl ? targetUrl : undefined,
            failureReason: err.message,
          };
        }
        const msg = err instanceof Error ? err.message : String(err);
        const isTimeout = /timeout|abort/i.test(msg);
        if (attempt < maxRetries) {
          attempt++;
          await sleepFn(120 * attempt);
          continue;
        }
        return {
          status: 'temporarily_unavailable',
          httpStatus: 0,
          finalUrl: currentUrl,
          redirectedFrom: currentUrl !== targetUrl ? targetUrl : undefined,
          failureReason: isTimeout ? `Timeout checking URL: ${msg}` : `Network error: ${msg}`,
        };
      }
    }
  }

  while (true) {
    try {
      let method: 'HEAD' | 'GET' = 'HEAD';
      let res = await fetchWithTimeout(
        currentUrl,
        {
          method,
          redirect: 'manual',
          headers: { 'User-Agent': 'BSDatabaseLinkValidator/1.0' },
        },
        timeoutMs,
        customFetchFn
      );

      // Fallback to lightweight ranged GET if server rejects HEAD
      if (res.status === 405 || res.status === 501 || res.status === 403 || res.status === 400) {
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        method = 'GET';
        res = await fetchWithTimeout(
          currentUrl,
          {
            method,
            redirect: 'manual',
            headers: {
              'User-Agent': 'BSDatabaseLinkValidator/1.0',
              Range: 'bytes=0-0',
            },
          },
          timeoutMs,
          customFetchFn
        );
      }

      // Handle manual HTTP redirects
      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        try {
          await res.body?.cancel();
        } catch {
          // ignore
        }
        if (!location) {
          return {
            status: 'broken',
            httpStatus: res.status,
            finalUrl: currentUrl,
            failureReason: `HTTP ${res.status} redirect missing Location header`,
          };
        }
        if (redirectCount >= maxHops) {
          return {
            status: 'broken',
            httpStatus: res.status,
            finalUrl: currentUrl,
            failureReason: `Exceeded maximum redirect hops (${maxHops})`,
          };
        }
        let nextUrl = '';
        try {
          nextUrl = new URL(location, currentUrl).toString();
        } catch {
          return {
            status: 'broken',
            httpStatus: res.status,
            finalUrl: currentUrl,
            redirectedFrom: targetUrl,
            failureReason: 'Redirect contained malformed Location URL',
          };
        }
        const redirectCheck = await validateHopUrl(nextUrl);
        if (!redirectCheck.ok) {
          return {
            status: 'broken',
            httpStatus: res.status,
            finalUrl: currentUrl,
            redirectedFrom: targetUrl,
            failureReason: redirectCheck.reason || 'Blocked unsafe redirect destination',
          };
        }
        currentUrl = redirectCheck.url ? redirectCheck.url.toString() : nextUrl;
        redirectCount++;
        continue;
      }

      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      try {
        await res.body?.cancel();
      } catch {
        // ignore
      }

      if (res.status >= 200 && res.status < 300) {
        if (contentType.includes('text/html')) {
          return {
            status: 'broken',
            httpStatus: res.status,
            finalUrl: currentUrl,
            redirectedFrom: redirectCount > 0 ? targetUrl : undefined,
            failureReason: `Expected image resource but received ${contentType}`,
          };
        }
        return {
          status: redirectCount > 0 ? 'redirected' : 'healthy',
          httpStatus: res.status,
          finalUrl: currentUrl,
          redirectedFrom: redirectCount > 0 ? targetUrl : undefined,
          failureReason: redirectCount > 0 ? `Redirected (${redirectCount} hop${redirectCount > 1 ? 's' : ''}) to ${currentUrl}` : '',
        };
      }

      if (isPermanentBrokenHttpStatus(res.status)) {
        return {
          status: 'broken',
          httpStatus: res.status,
          finalUrl: currentUrl,
          redirectedFrom: redirectCount > 0 ? targetUrl : undefined,
          failureReason: `HTTP ${res.status} resource not found`,
        };
      }

      if (isTransientHttpStatus(res.status)) {
        if (attempt < maxRetries) {
          attempt++;
          const waitMs = parseRetryAfterMs(res.headers.get('retry-after')) || 150 * attempt;
          await sleepFn(waitMs);
          continue;
        }
        return {
          status: 'temporarily_unavailable',
          httpStatus: res.status,
          finalUrl: currentUrl,
          redirectedFrom: redirectCount > 0 ? targetUrl : undefined,
          failureReason:
            res.status === 429
              ? 'HTTP 429 rate limited after bounded retries'
              : `HTTP ${res.status} temporary upstream error`,
        };
      }

      return {
        status: 'broken',
        httpStatus: res.status,
        finalUrl: currentUrl,
        redirectedFrom: redirectCount > 0 ? targetUrl : undefined,
        failureReason: `Unexpected HTTP ${res.status}`,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const isTimeout = /timeout|abort/i.test(msg);
      if (attempt < maxRetries) {
        attempt++;
        await sleepFn(120 * attempt);
        continue;
      }
      return {
        status: 'temporarily_unavailable',
        httpStatus: 0,
        finalUrl: currentUrl,
        redirectedFrom: redirectCount > 0 ? targetUrl : undefined,
        failureReason: isTimeout ? `Timeout checking URL: ${msg}` : `Network error: ${msg}`,
      };
    }
  }
}

async function validateWikiMappingViaApi(
  mapping: ManualCardMapping,
  deps?: ManualValidationDependencies
): Promise<HttpCheckOutcome> {
  const wikiJsonFn = deps?.fetchWikiJsonFn || fetchWikiJson;
  const maxRetries = deps?.maxRetries ?? 2;
  const sleepFn = deps?.sleepFn || defaultSleep;

  // Step 1: Validate explicit File: image via MediaWiki API if fileName is set
  if (mapping.fileName?.trim()) {
    const cleanFile = mapping.fileName.trim().replace(/^File:/i, '').trim();
    if (!isValidManualFileName(cleanFile)) {
      return {
        status: 'broken',
        httpStatus: 400,
        finalUrl: '',
        failureReason: `Invalid fileName "${cleanFile}"`,
      };
    }

    let attempt = 0;
    while (true) {
      try {
        const data = await wikiJsonFn({
          action: 'query',
          titles: `File:${cleanFile}`,
          prop: 'imageinfo',
          iiprop: 'url|mime',
          redirects: '1',
        });
        const queryObj = (data.query || {}) as {
          pages?: Record<string, { missing?: unknown; imageinfo?: Array<{ url?: string; mime?: string }> }>;
          redirects?: Array<{ from: string; to: string }>;
        };
        const pages = Object.values(queryObj.pages || {});
        const page = pages[0];
        const info = page?.imageinfo?.[0];

        if (!page || page.missing !== undefined || !info?.url) {
          return {
            status: 'broken',
            httpStatus: 404,
            finalUrl: '',
            failureReason: `Wiki file "File:${cleanFile}" not found`,
          };
        }

        // Verify CDN artwork URL lightly with HTTP probe if fetchFn provided or external live mode
        const probe = await probeHttpUrlWithRedirects(info.url, deps);
        const wikiRedirected = (queryObj.redirects || []).length > 0;
        if (probe.status === 'healthy' && wikiRedirected) {
          return {
            ...probe,
            status: 'redirected',
            redirectedFrom: resolveDisplayOriginalUrl(mapping),
            failureReason: `Wiki File redirected to ${info.url}`,
          };
        }
        return probe;
      } catch (err) {
        if (attempt < maxRetries) {
          attempt++;
          await sleepFn(120 * attempt);
          continue;
        }
        return {
          status: 'temporarily_unavailable',
          httpStatus: 0,
          finalUrl: '',
          failureReason: `Wiki API error verifying File:${cleanFile}: ${
            err instanceof Error ? err.message : 'unknown'
          }`,
        };
      }
    }
  }

  // Step 2: Validate wikiTitle page & confirm usable non-icon artwork/page exists
  const title = (mapping.wikiTitle || '').trim();
  if (!isValidManualWikiTitle(title)) {
    return {
      status: 'broken',
      httpStatus: 400,
      finalUrl: '',
      failureReason: `Invalid wikiTitle "${title}"`,
    };
  }

  let attempt = 0;
  while (true) {
    try {
      const data = await wikiJsonFn({
        action: 'query',
        titles: title,
        prop: 'revisions|images',
        rvprop: 'content',
        rvslots: 'main',
        imlimit: '50',
        redirects: '1',
      });
      const queryObj = (data.query || {}) as {
        pages?: Record<
          string,
          {
            title?: string;
            missing?: unknown;
            revisions?: Array<{ slots?: { main?: { '*'?: string } } }>;
            images?: Array<{ title?: string }>;
          }
        >;
        redirects?: Array<{ from: string; to: string }>;
      };

      const page = Object.values(queryObj.pages || {})[0];
      if (!page || page.missing !== undefined) {
        return {
          status: 'broken',
          httpStatus: 404,
          finalUrl: '',
          failureReason: `Wiki article "${title}" does not exist (missing)`,
        };
      }

      const wikitext = page.revisions?.[0]?.slots?.main?.['*'] || '';
      const imgMatch = wikitext.match(/\|\s*image\s*=\s*([^\n|}]+)/i);
      const rawImageFile = imgMatch ? imgMatch[1].replace(/^File:/i, '').trim() : '';
      const candidateFiles = [
        rawImageFile,
        ...(page.images || []).map((i) => (i.title || '').replace(/^File:/i, '').trim()),
      ].filter((f) => f && /\.(?:png|jpe?g|webp|gif)$/i.test(f) && !DISALLOWED_ICON_RE.test(f));

      const resolvedPageTitle = page.title || title;
      const redirected = (queryObj.redirects || []).length > 0;
      const pageUrl = `${WIKI_BASE}${encodeURIComponent(
        resolvedPageTitle.replace(/\s+/g, '_')
      )}`;

      if (candidateFiles.length === 0) {
        return {
          status: 'broken',
          httpStatus: 404,
          finalUrl: pageUrl,
          failureReason: `Wiki page "${resolvedPageTitle}" has no non-icon artwork file`,
        };
      }

      // Optionally resolve & HEAD-check top candidate image file
      const fileData = await wikiJsonFn({
        action: 'query',
        titles: `File:${candidateFiles[0]}`,
        prop: 'imageinfo',
        iiprop: 'url',
      });
      const filePages = Object.values(
        ((fileData.query || {}) as { pages?: Record<string, { imageinfo?: Array<{ url?: string }> }> }).pages || {}
      );
      const resolvedCdnUrl = filePages[0]?.imageinfo?.[0]?.url || pageUrl;

      if (resolvedCdnUrl !== pageUrl) {
        const cdnProbe = await probeHttpUrlWithRedirects(resolvedCdnUrl, deps);
        if (cdnProbe.status === 'healthy' && redirected) {
          return {
            ...cdnProbe,
            status: 'redirected',
            redirectedFrom: resolveDisplayOriginalUrl(mapping),
            failureReason: `Wiki title redirected from "${title}" to "${resolvedPageTitle}"`,
          };
        }
        return cdnProbe;
      }

      return {
        status: redirected ? 'redirected' : 'healthy',
        httpStatus: 200,
        finalUrl: resolvedCdnUrl,
        redirectedFrom: redirected ? resolveDisplayOriginalUrl(mapping) : undefined,
        failureReason: redirected ? `Wiki title redirected to "${resolvedPageTitle}"` : '',
      };
    } catch (err) {
      if (attempt < maxRetries) {
        attempt++;
        await sleepFn(120 * attempt);
        continue;
      }
      return {
        status: 'temporarily_unavailable',
        httpStatus: 0,
        finalUrl: '',
        failureReason: `Wiki API error checking title "${title}": ${
          err instanceof Error ? err.message : 'unknown'
        }`,
      };
    }
  }
}

/**
 * Validates a single manual mapping record and produces an updated immutable status record.
 * Never alters or removes the underlying ManualWikiMapping entry.
 */
export async function validateSingleManualMapping(
  mapping: ManualCardMapping,
  existingRecord: ArtworkValidationRecord,
  cycleId: string,
  deps?: ManualValidationDependencies
): Promise<ArtworkValidationRecord> {
  const nowIso = new Date((deps?.nowFn || Date.now)()).toISOString();
  let outcome: HttpCheckOutcome;

  if (mapping.artworkUrl?.trim()) {
    const raw = mapping.artworkUrl.trim();
    if (raw.startsWith('/api/wiki/image')) {
      const qs = new URLSearchParams(raw.split('?')[1] || '');
      const synthetic: ManualCardMapping = {
        ...mapping,
        artworkUrl: undefined,
        fileName: qs.get('file') || undefined,
        wikiTitle: qs.get('title') || mapping.wikiTitle,
      };
      outcome = await validateWikiMappingViaApi(synthetic, deps);
    } else {
      outcome = await probeHttpUrlWithRedirects(raw, deps);
    }
  } else {
    outcome = await validateWikiMappingViaApi(mapping, deps);
  }

  const isSuccess = outcome.status === 'healthy' || outcome.status === 'redirected';
  const nextFailures = isSuccess
    ? 0
    : existingRecord.consecutiveFailures + 1;

  // CRITICAL: Temporary errors MUST NEVER permanently wipe out prior lastSuccessAt
  // or turn a healthy link into permanently broken!
  return {
    ...existingRecord,
    status: outcome.status,
    httpStatus: outcome.httpStatus,
    finalUrl: outcome.finalUrl,
    redirectedFrom: outcome.redirectedFrom,
    lastCheckedAt: nowIso,
    lastSuccessAt: isSuccess ? nowIso : existingRecord.lastSuccessAt,
    consecutiveFailures: nextFailures,
    failureReason: outcome.failureReason.slice(0, 500),
    lastCycleId: cycleId,
  };
}

export function summarizeValidationRecords(
  records: ArtworkValidationRecord[]
): ManualValidationSummary {
  const summary: ManualValidationSummary = {
    total: records.length,
    healthy: 0,
    broken: 0,
    redirected: 0,
    temporarily_unavailable: 0,
    unverified: 0,
  };
  for (const r of records) {
    summary[r.status]++;
  }
  return summary;
}

export function getValidationDashboardSnapshot(
  options?: { status?: string; q?: string },
  deps?: ManualValidationDependencies
): {
  summary: ManualValidationSummary;
  records: ArtworkValidationRecord[];
  cycle: ValidationCycleProgress;
  scheduler: ValidationSchedulerState;
} {
  const storage = deps?.stateFilePath
    ? {
        dir: path.dirname(path.resolve(deps.stateFilePath)),
        stateFilePath: path.resolve(deps.stateFilePath),
        source: 'custom_path' as const,
        isTemporary: isTemporaryStoragePath(deps.stateFilePath),
        writable: canWriteDirectory(path.dirname(path.resolve(deps.stateFilePath))),
      }
    : resolveValidationRuntimeStorage();
  const { state } = syncMappingsIntoValidationState(deps);
  const allRecords = Object.values(state.records);
  const summary = summarizeValidationRecords(allRecords);

  let filtered = allRecords;
  if (options?.status && options.status !== 'all') {
    filtered = filtered.filter((r) => r.status === options.status);
  }
  if (options?.q?.trim()) {
    const q = options.q.trim().toLowerCase();
    filtered = filtered.filter(
      (r) =>
        r.cardName.toLowerCase().includes(q) ||
        r.cardNumber.toLowerCase().includes(q) ||
        r.setCode.toLowerCase().includes(q) ||
        r.originalUrl.toLowerCase().includes(q) ||
        r.wikiTitle.toLowerCase().includes(q)
    );
  }

  filtered.sort((a, b) => a.cardNumber.localeCompare(b.cardNumber) || a.cardName.localeCompare(b.cardName));

  const intervalHours = resolveIntervalHours(deps?.intervalHours);
  return {
    summary,
    records: filtered,
    cycle: state.cycle,
    scheduler: {
      intervalHours,
      inProcessTimerActive: Boolean(activeSchedulerTimer),
      lastScheduledRunAt: state.lastScheduledRunAt,
      nextScheduledRunAt: state.nextScheduledRunAt,
      cloudRunExternalCronEndpoint: 'POST /api/admin/validation/scheduled',
      cronSecretConfigured: Boolean(process.env.VALIDATION_CRON_SECRET),
      storageDir: storage.dir,
      storageMode: storage.source,
      persistenceDurable: storage.writable && !storage.isTemporary,
      persistenceAvailable: storage.writable,
    },
  };
}

export async function runManualValidationJob(
  options?: {
    mappingKeys?: string[];
    retryFailedOnly?: boolean;
    resumeInterrupted?: boolean;
    triggerSource?: ValidationCycleProgress['triggerSource'];
  },
  deps?: ManualValidationDependencies
): Promise<{
  skippedOverlap?: boolean;
  summary: ManualValidationSummary;
  records: ArtworkValidationRecord[];
  cycle: ValidationCycleProgress;
}> {
  const filePath = deps?.stateFilePath || getDefaultValidationStateFile();
  if (runningLocks.has(filePath)) {
    const snap = getValidationDashboardSnapshot(undefined, deps);
    return { skippedOverlap: true, ...snap };
  }
  runningLocks.add(filePath);

  const nowFn = deps?.nowFn || Date.now;
  try {
    const { state, entriesByKey } = syncMappingsIntoValidationState(deps);
    let targetKeys: string[] = [];

    if (options?.mappingKeys?.length) {
      targetKeys = options.mappingKeys.filter((k) => entriesByKey.has(k));
    } else if (options?.resumeInterrupted && state.cycle.pendingKeys.length > 0) {
      targetKeys = state.cycle.pendingKeys.filter((k) => entriesByKey.has(k));
    } else if (options?.retryFailedOnly) {
      targetKeys = Object.values(state.records)
        .filter(
          (r) =>
            r.status === 'broken' ||
            r.status === 'temporarily_unavailable' ||
            r.status === 'unverified'
        )
        .map((r) => r.mappingKey);
    } else {
      targetKeys = Array.from(entriesByKey.keys());
    }

    const resuming = Boolean(options?.resumeInterrupted && state.cycle.pendingKeys.length > 0);
    const cycleId = resuming && state.cycle.cycleId
      ? state.cycle.cycleId
      : `val-${nowFn()}-${crypto.randomBytes(3).toString('hex')}`;

    state.cycle = {
      cycleId,
      triggerSource: options?.triggerSource || (options?.retryFailedOnly ? 'retry_failed' : 'manual'),
      status: 'running',
      startedAt: resuming && state.cycle.startedAt ? state.cycle.startedAt : new Date(nowFn()).toISOString(),
      completedAt: null,
      totalKeys: resuming ? Math.max(state.cycle.totalKeys, targetKeys.length) : targetKeys.length,
      completedKeysCount: resuming ? state.cycle.completedKeysCount : 0,
      pendingKeys: [...targetKeys],
    };
    saveValidationState(state, filePath);

    const concurrency = Math.max(1, Math.min(8, deps?.concurrency ?? 4));
    const batchSize = Math.max(1, deps?.batchSize ?? 5);

    for (let i = 0; i < targetKeys.length; i += batchSize) {
      const batch = targetKeys.slice(i, i + batchSize);
      const pendingSet = new Set(state.cycle.pendingKeys);

      for (let j = 0; j < batch.length; j += concurrency) {
        const chunk = batch.slice(j, j + concurrency);
        await Promise.all(
          chunk.map(async (key) => {
            const mapping = entriesByKey.get(key);
            const rec = state.records[key];
            if (!mapping || !rec) return;
            const updated = await validateSingleManualMapping(mapping, rec, cycleId, deps);
            state.records[key] = updated;
            pendingSet.delete(key);
            state.cycle.completedKeysCount++;
          })
        );
      }

      state.cycle.pendingKeys = Array.from(pendingSet);
      saveValidationState(state, filePath);
    }

    const doneIso = new Date(nowFn()).toISOString();
    state.cycle.status = 'completed';
    state.cycle.completedAt = doneIso;
    state.cycle.pendingKeys = [];
    if (state.cycle.triggerSource === 'scheduled') {
      const intervalHours = resolveIntervalHours(deps?.intervalHours);
      state.lastScheduledRunAt = doneIso;
      state.nextScheduledRunAt = new Date(nowFn() + intervalHours * 3600_000).toISOString();
    }
    saveValidationState(state, filePath);

    const allRecords = Object.values(state.records);
    return {
      summary: summarizeValidationRecords(allRecords),
      records: allRecords,
      cycle: state.cycle,
    };
  } finally {
    runningLocks.delete(filePath);
  }
}

export async function validateSingleMappingByKey(
  mappingKey: string,
  deps?: ManualValidationDependencies
): Promise<ArtworkValidationRecord | null> {
  const filePath = deps?.stateFilePath || getDefaultValidationStateFile();
  const { state, entriesByKey } = syncMappingsIntoValidationState(deps);
  if (!entriesByKey.has(mappingKey)) return null;

  await runManualValidationJob(
    { mappingKeys: [mappingKey], triggerSource: 'single' },
    deps
  );
  const refreshed = loadValidationState(filePath);
  return refreshed.records[mappingKey] || state.records[mappingKey] || null;
}

export async function triggerScheduledValidation(deps?: ManualValidationDependencies) {
  const nowFn = deps?.nowFn || Date.now;
  const intervalHours = resolveIntervalHours(deps?.intervalHours);
  const filePath = deps?.stateFilePath || getDefaultValidationStateFile();
  const state = loadValidationState(filePath);

  const resumePending = state.cycle.status === 'running' && state.cycle.pendingKeys.length > 0;
  const result = await runManualValidationJob(
    {
      resumeInterrupted: resumePending,
      triggerSource: 'scheduled',
    },
    deps
  );

  // Ensure schedule timestamps are updated even if resumed or zero-item run
  if (!result.skippedOverlap) {
    const nextState = loadValidationState(filePath);
    const doneIso = new Date(nowFn()).toISOString();
    nextState.lastScheduledRunAt = doneIso;
    nextState.nextScheduledRunAt = new Date(nowFn() + intervalHours * 3600_000).toISOString();
    saveValidationState(nextState, filePath);
  }

  return result;
}

export function startManualValidationScheduler(deps?: ManualValidationDependencies): () => void {
  if (activeSchedulerTimer) {
    clearInterval(activeSchedulerTimer);
    activeSchedulerTimer = null;
  }
  if (activeCatchupTimer) {
    clearTimeout(activeCatchupTimer);
    activeCatchupTimer = null;
  }

  try {
    const intervalHours = resolveIntervalHours(deps?.intervalHours);
    const intervalMs = Math.max(60_000, Math.round(intervalHours * 3600_000));
    const resolvedStorage = deps?.stateFilePath
      ? {
          dir: path.dirname(path.resolve(deps.stateFilePath)),
          stateFilePath: path.resolve(deps.stateFilePath),
          source: 'custom_path' as const,
          isTemporary: isTemporaryStoragePath(deps.stateFilePath),
          writable: canWriteDirectory(path.dirname(path.resolve(deps.stateFilePath))),
        }
      : resolveValidationRuntimeStorage();
    const filePath = resolvedStorage.stateFilePath;

    if (!resolvedStorage.writable) {
      logStorageWarningOnce(
        `scheduler-disabled:${filePath}`,
        `[manualUrlValidator] Validation persistence is unavailable at "${filePath}". Manual artwork validation scheduler disabled; HTTP server continues normally.`
      );
      return () => {};
    }

    // Record next run estimate immediately if empty
    const { state } = syncMappingsIntoValidationState({
      ...deps,
      stateFilePath: filePath,
    });
    if (!state.nextScheduledRunAt) {
      state.nextScheduledRunAt = new Date(Date.now() + intervalMs).toISOString();
    }
    const persisted = saveValidationState(state, filePath);
    if (!persisted) {
      logStorageWarningOnce(
        `scheduler-write-failed:${filePath}`,
        `[manualUrlValidator] Unable to initialize validation state at "${filePath}". Manual artwork validation scheduler disabled; HTTP server continues normally.`
      );
      return () => {};
    }

    const schedulerDeps: ManualValidationDependencies = {
      ...deps,
      stateFilePath: filePath,
    };

    // Startup catch-up check after 15s: resumes interrupted cycle or runs if overdue by > intervalHours
    activeCatchupTimer = setTimeout(() => {
      try {
        const current = loadValidationState(filePath);
        const interrupted = current.cycle.pendingKeys.length > 0;
        const lastRunMs = current.lastScheduledRunAt ? Date.parse(current.lastScheduledRunAt) : 0;
        const overdue = !lastRunMs || Date.now() - lastRunMs >= intervalMs;
        if (interrupted || overdue) {
          void triggerScheduledValidation(schedulerDeps).catch((err) => {
            console.warn('Scheduled manual artwork validation catch-up warning:', err);
          });
        }
      } catch (err) {
        console.warn('Scheduled manual artwork validation catch-up error:', err);
      }
    }, 15_000);
    if (typeof activeCatchupTimer.unref === 'function') {
      activeCatchupTimer.unref();
    }

    activeSchedulerTimer = setInterval(() => {
      void triggerScheduledValidation(schedulerDeps).catch((err) => {
        console.warn('Periodic manual artwork validation warning:', err);
      });
    }, intervalMs);
    if (typeof activeSchedulerTimer.unref === 'function') {
      activeSchedulerTimer.unref();
    }

    return () => {
      if (activeCatchupTimer) {
        clearTimeout(activeCatchupTimer);
        activeCatchupTimer = null;
      }
      if (activeSchedulerTimer) {
        clearInterval(activeSchedulerTimer);
        activeSchedulerTimer = null;
      }
    };
  } catch (err) {
    console.warn(
      '[manualUrlValidator] Failed to start manual artwork validation scheduler; HTTP server continues normally:',
      err instanceof Error ? err.message : err
    );
    return () => {};
  }
}
