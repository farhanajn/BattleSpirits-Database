import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { FirestoreExportResult, FirestoreRawDoc } from './types.ts';

interface FirebaseConfigFile {
  projectId?: string;
  firestoreDatabaseId?: string;
}

interface ServiceAccountJson {
  client_email: string;
  private_key: string;
  token_uri?: string;
}

interface CheckpointState {
  version: number;
  projectId: string;
  databaseId: string;
  setsComplete: boolean;
  setsLastDocName: string | null;
  setsPagesFetched: number;
  cardsComplete: boolean;
  cardsLastDocName: string | null;
  cardsPagesFetched: number;
  updatedAt: string;
}

function loadFirebaseProjectConfig(rootDir: string): {
  projectId: string;
  databaseId: string;
} {
  const configPath = path.resolve(rootDir, 'firebase-applet-config.json');
  const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as FirebaseConfigFile;
  const projectId = process.env.FIREBASE_PROJECT_ID || parsed.projectId || 'totemic-day-3xq1s';
  const databaseId =
    process.env.FIRESTORE_DATABASE_ID ||
    parsed.firestoreDatabaseId ||
    'ai-studio-bsdatabase-50b6a983-9848-440c-a013-8832bf63f5b0';
  return { projectId, databaseId };
}

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

async function mintServiceAccountAccessToken(sa: ServiceAccountJson): Promise<string> {
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/datastore',
      aud: tokenUri,
      iat: nowSec,
      exp: nowSec + 3600,
    })
  );
  const signingInput = `${header}.${payload}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput);
  signer.end();
  const signature = base64UrlEncode(signer.sign(sa.private_key));
  const assertion = `${signingInput}.${signature}`;

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });
  const res = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Failed to exchange service account JWT (${res.status}): ${errText.slice(0, 300)}`);
  }
  const json = (await res.json()) as { access_token?: string };
  if (!json.access_token) {
    throw new Error('OAuth token response missing access_token');
  }
  return json.access_token;
}

async function resolveFirestoreAuth(options: {
  useGceMetadata?: boolean;
}): Promise<{
  token: string | null;
  authMethod: FirestoreExportResult['authMethod'];
}> {
  const envToken = (
    process.env.FIRESTORE_ACCESS_TOKEN ||
    process.env.FIREBASE_ADMIN_TOKEN ||
    ''
  ).trim();
  if (envToken) {
    return { token: envToken, authMethod: 'bearer_token_env' };
  }

  const rawSaJson = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  const saPath = (process.env.GOOGLE_APPLICATION_CREDENTIALS || '').trim();
  if (rawSaJson || (saPath && fs.existsSync(saPath))) {
    const sa = JSON.parse(
      rawSaJson || fs.readFileSync(saPath, 'utf8')
    ) as ServiceAccountJson;
    if (sa?.client_email && sa?.private_key) {
      const token = await mintServiceAccountAccessToken(sa);
      return { token, authMethod: 'service_account_jwt' };
    }
  }

  if (options.useGceMetadata) {
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1500);
      const res = await fetch(
        'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
        {
          headers: { 'Metadata-Flavor': 'Google' },
          signal: ctrl.signal,
        }
      );
      clearTimeout(timer);
      if (res.ok) {
        const json = (await res.json()) as { access_token?: string };
        if (json.access_token) {
          return { token: json.access_token, authMethod: 'gce_metadata' };
        }
      }
    } catch {
      // ignore unavailable GCE metadata
    }
  }

  return { token: null, authMethod: 'public_published_query' };
}

export function decodeFirestoreValue(val: unknown): unknown {
  if (!val || typeof val !== 'object') return null;
  const v = val as Record<string, unknown>;
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return Boolean(v.booleanValue);
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('timestampValue' in v) return String(v.timestampValue || '');
  if ('stringValue' in v) return String(v.stringValue ?? '');
  if ('referenceValue' in v) return String(v.referenceValue ?? '');
  if ('bytesValue' in v) return String(v.bytesValue ?? '');
  if ('arrayValue' in v) {
    const arr = v.arrayValue as { values?: unknown[] } | undefined;
    return Array.isArray(arr?.values) ? arr.values.map(decodeFirestoreValue) : [];
  }
  if ('mapValue' in v) {
    const m = v.mapValue as { fields?: Record<string, unknown> } | undefined;
    const out: Record<string, unknown> = {};
    for (const [k, fv] of Object.entries(m?.fields || {})) {
      out[k] = decodeFirestoreValue(fv);
    }
    return out;
  }
  return null;
}

export function decodeFirestoreDocument(doc: {
  name?: string;
  fields?: Record<string, unknown>;
  createTime?: string;
  updateTime?: string;
}): FirestoreRawDoc {
  const docName = String(doc.name || '');
  const parts = docName.split('/');
  const docId = parts[parts.length - 1] || '';
  const data: Record<string, unknown> = {};
  for (const [k, fv] of Object.entries(doc.fields || {})) {
    data[k] = decodeFirestoreValue(fv);
  }
  return {
    docId,
    docName,
    createTime: doc.createTime,
    updateTime: doc.updateTime,
    data,
  };
}

function readNdjsonFile(filePath: string): FirestoreRawDoc[] {
  if (!fs.existsSync(filePath)) return [];
  const lines = fs
    .readFileSync(filePath, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const byId = new Map<string, FirestoreRawDoc>();
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as FirestoreRawDoc;
      if (parsed && parsed.docId) {
        byId.set(parsed.docId, parsed);
      }
    } catch {
      // ignore trailing partial line if interrupted mid-write
    }
  }
  return Array.from(byId.values());
}

function appendNdjsonBatch(filePath: string, docs: FirestoreRawDoc[]): void {
  if (docs.length === 0) return;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const chunk = docs.map((d) => JSON.stringify(d)).join('\n') + '\n';
  fs.appendFileSync(filePath, chunk, 'utf8');
}

async function runPaginatedCollectionQuery(params: {
  projectId: string;
  databaseId: string;
  collectionId: 'catalogSets' | 'catalogCards';
  token: string | null;
  pageSize: number;
  startAfterDocName: string | null;
  onPage: (docs: FirestoreRawDoc[], lastDocName: string | null) => void;
  maxRetries?: number;
}): Promise<{ pagesFetched: number; complete: boolean; error?: string }> {
  const {
    projectId,
    databaseId,
    collectionId,
    token,
    pageSize,
    onPage,
    maxRetries = 3,
  } = params;
  let cursor = params.startAfterDocName;
  let pagesFetched = 0;

  const endpoint = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    projectId
  )}/databases/${encodeURIComponent(databaseId)}/documents:runQuery`;

  while (true) {
    const structuredQuery: Record<string, unknown> = {
      from: [{ collectionId }],
      where: {
        fieldFilter: {
          field: { fieldPath: 'isPublished' },
          op: 'EQUAL',
          value: { booleanValue: true },
        },
      },
      orderBy: [{ field: { fieldPath: '__name__' }, direction: 'ASCENDING' }],
      limit: pageSize,
    };
    if (cursor) {
      structuredQuery.startAt = {
        values: [{ referenceValue: cursor }],
        before: false,
      };
    }

    let responseJson: unknown = null;
    let lastErr: string | undefined;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        };
        if (token) {
          headers.Authorization = `Bearer ${token}`;
        }
        const res = await fetch(endpoint, {
          method: 'POST',
          headers,
          body: JSON.stringify({ structuredQuery }),
        });

        const rawText = await res.text();
        let parsed: unknown = null;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = null;
        }

        if (!res.ok) {
          const msg =
            (Array.isArray(parsed) && parsed[0]?.error?.message) ||
            (parsed && typeof parsed === 'object' && 'error' in parsed
              ? String((parsed as { error?: { message?: string } }).error?.message || rawText)
              : rawText);
          const isQuota =
            res.status === 429 ||
            /resource[_-]exhausted|quota\s+limit\s+exceeded|free\s+daily/i.test(msg);
          if (isQuota) {
            return {
              pagesFetched,
              complete: false,
              error: `HTTP ${res.status} RESOURCE_EXHAUSTED: ${msg}`,
            };
          }
          if ((res.status === 503 || res.status === 500) && attempt < maxRetries) {
            lastErr = `HTTP ${res.status}: ${msg}`;
            await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
            continue;
          }
          return {
            pagesFetched,
            complete: false,
            error: `HTTP ${res.status}: ${msg}`,
          };
        }

        responseJson = parsed;
        lastErr = undefined;
        break;
      } catch (err) {
        lastErr = err instanceof Error ? err.message : String(err);
        if (attempt < maxRetries) {
          await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
          continue;
        }
        return {
          pagesFetched,
          complete: false,
          error: lastErr,
        };
      }
    }

    if (lastErr) {
      return { pagesFetched, complete: false, error: lastErr };
    }

    const rows = Array.isArray(responseJson) ? responseJson : [];
    const docs: FirestoreRawDoc[] = [];
    for (const row of rows) {
      if (row && typeof row === 'object' && 'document' in row && row.document) {
        docs.push(decodeFirestoreDocument(row.document as Record<string, unknown>));
      }
    }

    pagesFetched++;
    const nextCursor = docs.length > 0 ? docs[docs.length - 1].docName : null;
    onPage(docs, nextCursor);

    if (docs.length < pageSize || !nextCursor) {
      return { pagesFetched, complete: true };
    }
    cursor = nextCursor;
  }
}

export async function exportPublishedFirestoreCatalog(options: {
  rootDir: string;
  cacheDir: string;
  pageSize: number;
  reuseCheckpointCache: boolean;
  useGceMetadata?: boolean;
}): Promise<FirestoreExportResult> {
  const { projectId, databaseId } = loadFirebaseProjectConfig(options.rootDir);
  const checkpointPath = path.join(options.cacheDir, 'firestore-checkpoint.json');
  const setsNdjsonPath = path.join(options.cacheDir, 'firestore-sets-pages.ndjson');
  const cardsNdjsonPath = path.join(options.cacheDir, 'firestore-cards-pages.ndjson');

  fs.mkdirSync(options.cacheDir, { recursive: true });

  let checkpoint: CheckpointState = {
    version: 1,
    projectId,
    databaseId,
    setsComplete: false,
    setsLastDocName: null,
    setsPagesFetched: 0,
    cardsComplete: false,
    cardsLastDocName: null,
    cardsPagesFetched: 0,
    updatedAt: new Date().toISOString(),
  };

  let resumedFromCheckpoint = false;
  if (options.reuseCheckpointCache && fs.existsSync(checkpointPath)) {
    try {
      const existing = JSON.parse(fs.readFileSync(checkpointPath, 'utf8')) as CheckpointState;
      if (existing.projectId === projectId && existing.databaseId === databaseId) {
        checkpoint = existing;
        resumedFromCheckpoint = true;
      }
    } catch {
      // reset corrupt checkpoint
    }
  } else if (!options.reuseCheckpointCache) {
    if (fs.existsSync(setsNdjsonPath)) fs.rmSync(setsNdjsonPath);
    if (fs.existsSync(cardsNdjsonPath)) fs.rmSync(cardsNdjsonPath);
    if (fs.existsSync(checkpointPath)) fs.rmSync(checkpointPath);
  }

  const saveCheckpoint = () => {
    checkpoint.updatedAt = new Date().toISOString();
    fs.writeFileSync(checkpointPath, JSON.stringify(checkpoint, null, 2), 'utf8');
  };

  if (checkpoint.setsComplete && checkpoint.cardsComplete) {
    return {
      authoritativeMode: 'firestore_authoritative',
      authMethod: 'cached_checkpoint',
      projectId,
      databaseId,
      sets: readNdjsonFile(setsNdjsonPath),
      cards: readNdjsonFile(cardsNdjsonPath),
      setsPagesFetched: checkpoint.setsPagesFetched,
      cardsPagesFetched: checkpoint.cardsPagesFetched,
      resumedFromCheckpoint: true,
      complete: true,
      exportedAt: new Date().toISOString(),
    };
  }

  const { token, authMethod } = await resolveFirestoreAuth({
    useGceMetadata: options.useGceMetadata,
  });

  let setsError: string | undefined;
  if (!checkpoint.setsComplete) {
    const setsRes = await runPaginatedCollectionQuery({
      projectId,
      databaseId,
      collectionId: 'catalogSets',
      token,
      pageSize: options.pageSize,
      startAfterDocName: checkpoint.setsLastDocName,
      onPage: (docs, lastDocName) => {
        appendNdjsonBatch(setsNdjsonPath, docs);
        checkpoint.setsPagesFetched += 1;
        if (lastDocName) checkpoint.setsLastDocName = lastDocName;
        saveCheckpoint();
      },
    });
    checkpoint.setsComplete = setsRes.complete;
    setsError = setsRes.error;
    saveCheckpoint();
  }

  let cardsError: string | undefined;
  if (!checkpoint.cardsComplete && !setsError) {
    const cardsRes = await runPaginatedCollectionQuery({
      projectId,
      databaseId,
      collectionId: 'catalogCards',
      token,
      pageSize: options.pageSize,
      startAfterDocName: checkpoint.cardsLastDocName,
      onPage: (docs, lastDocName) => {
        appendNdjsonBatch(cardsNdjsonPath, docs);
        checkpoint.cardsPagesFetched += 1;
        if (lastDocName) checkpoint.cardsLastDocName = lastDocName;
        saveCheckpoint();
      },
    });
    checkpoint.cardsComplete = cardsRes.complete;
    cardsError = cardsRes.error;
    saveCheckpoint();
  }

  const sets = readNdjsonFile(setsNdjsonPath);
  const cards = readNdjsonFile(cardsNdjsonPath);
  const complete = Boolean(checkpoint.setsComplete && checkpoint.cardsComplete);
  const combinedError = [setsError, cardsError].filter(Boolean).join(' | ') || undefined;

  return {
    authoritativeMode: complete
      ? 'firestore_authoritative'
      : 'local_baseline_fallback_firestore_unavailable',
    authMethod,
    projectId,
    databaseId,
    sets,
    cards,
    setsPagesFetched: checkpoint.setsPagesFetched,
    cardsPagesFetched: checkpoint.cardsPagesFetched,
    resumedFromCheckpoint,
    complete,
    firestoreError: combinedError,
    exportedAt: new Date().toISOString(),
  };
}
