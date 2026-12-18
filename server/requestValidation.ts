import fs from 'node:fs';
import path from 'node:path';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function parseOptionalBoundedString(
  raw: unknown,
  options: { maxLength: number; fieldName: string }
): { ok: true; value: string | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: `Invalid ${options.fieldName}: expected string` };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: undefined };
  }
  if (trimmed.length > options.maxLength) {
    return {
      ok: false,
      error: `Invalid ${options.fieldName}: exceeds maximum length of ${options.maxLength}`,
    };
  }
  return { ok: true, value: trimmed };
}

export function parseBoundedIntParam(
  raw: unknown,
  options: {
    fieldName: string;
    defaultValue?: number;
    min: number;
    max: number;
  }
): { ok: true; value: number | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: options.defaultValue };
  }
  if (Array.isArray(raw) || (typeof raw !== 'number' && typeof raw !== 'string')) {
    return { ok: false, error: `Invalid ${options.fieldName}: expected numeric value` };
  }
  const parsed = typeof raw === 'number' ? raw : Number(raw.trim());
  if (!Number.isFinite(parsed)) {
    return { ok: false, error: `Invalid ${options.fieldName}: expected finite number` };
  }
  const truncated = Math.trunc(parsed);
  if (truncated < options.min || truncated > options.max) {
    return {
      ok: false,
      error: `Invalid ${options.fieldName}: must be between ${options.min} and ${options.max}`,
    };
  }
  return { ok: true, value: truncated };
}

export function parseOptionalStringArray(
  raw: unknown,
  options: { fieldName: string; maxItems: number; maxItemLength: number }
): { ok: true; value: string[] | undefined } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, error: `Invalid ${options.fieldName}: expected array` };
  }
  if (raw.length > options.maxItems) {
    return {
      ok: false,
      error: `Invalid ${options.fieldName}: exceeds maximum of ${options.maxItems} items`,
    };
  }
  const cleaned: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      return { ok: false, error: `Invalid ${options.fieldName}: all items must be strings` };
    }
    const trimmed = item.trim();
    if (!trimmed) continue;
    if (trimmed.length > options.maxItemLength) {
      return {
        ok: false,
        error: `Invalid ${options.fieldName}: item exceeds maximum length of ${options.maxItemLength}`,
      };
    }
    cleaned.push(trimmed);
  }
  return { ok: true, value: cleaned };
}

const VALID_SET_CODE_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function isValidSetCodeParam(setCode: string): boolean {
  return VALID_SET_CODE_RE.test(setCode.trim());
}

export function sanitizePublicErrorMessage(err: unknown, fallbackMessage: string): string {
  const raw = err instanceof Error ? err.message.trim() : '';
  if (!raw) return fallbackMessage;
  if (/[\r\n]/.test(raw)) {
    return fallbackMessage;
  }
  if (
    /(?:\/[a-zA-Z0-9_.-]+){2,}|[A-Za-z]:\\|\b(?:ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|EEXIST|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ERR_[A-Z0-9_]+|SyntaxError|TypeError|ReferenceError|RangeError)\b|at\s+\S+\s+\(/i.test(
      raw
    )
  ) {
    return fallbackMessage;
  }
  if (
    /\b(?:bearer\s+[a-z0-9._-]+|aiza[0-9a-z_-]{10,}|-----begin\s+(?:rsa\s+)?private\s+key-----|(?:password|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|authorization)\s*[:=]|sqlite|postgres|pglite|grpc|127\.0\.0\.1|localhost:\d+)\b/i.test(
      raw
    )
  ) {
    return fallbackMessage;
  }
  return raw.length <= 240 ? raw : fallbackMessage;
}

export interface ServerStartupDiagnostics {
  nodeEnv: string;
  isProduction: boolean;
  port: number;
  distDir: string;
  distIndexExists: boolean;
  cronSecretConfigured: boolean;
  geminiKeyConfigured: boolean;
  appUrlValid: boolean | null;
  warnings: string[];
  errors: string[];
}

export function inspectServerStartupConfig(options?: {
  env?: NodeJS.ProcessEnv;
  rootDir?: string;
}): ServerStartupDiagnostics {
  const env = options?.env ?? process.env;
  const rootDir = options?.rootDir ?? process.cwd();
  const nodeEnv = String(env.NODE_ENV || '').trim() || 'undefined';
  const isProduction = nodeEnv === 'production';
  const rawPort = Number(env.PORT || 3000);
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 3000;
  const distDir = path.join(rootDir, 'dist');
  const distIndexExists = fs.existsSync(path.join(distDir, 'index.html'));
  const cronSecretConfigured = Boolean(String(env.VALIDATION_CRON_SECRET || '').trim());
  const geminiKeyConfigured = Boolean(String(env.GEMINI_API_KEY || '').trim());

  const rawAppUrl = String(env.APP_URL || '').trim();
  let appUrlValid: boolean | null = null;
  if (rawAppUrl) {
    try {
      const parsed = new URL(rawAppUrl);
      appUrlValid = parsed.protocol === 'https:' || parsed.protocol === 'http:';
    } catch {
      appUrlValid = false;
    }
  }

  const warnings: string[] = [];
  const errors: string[] = [];

  if (!isProduction && distIndexExists && (env.K_SERVICE || env.K_REVISION)) {
    warnings.push(
      '[startup] NODE_ENV is not set to "production" while running in a Cloud Run container with dist/ present; Vite dev middleware will be used unless NODE_ENV=production is configured.'
    );
  }
  if (isProduction && !distIndexExists) {
    errors.push(
      '[startup] NODE_ENV=production is set, but dist/index.html is missing. Run "npm run build" before starting in production.'
    );
  }
  if (!cronSecretConfigured) {
    warnings.push(
      '[startup] VALIDATION_CRON_SECRET is not set; POST /api/admin/validation/scheduled will fail closed (HTTP 401).'
    );
  }
  if (appUrlValid === false) {
    warnings.push('[startup] APP_URL is configured with an invalid URL format.');
  }

  return {
    nodeEnv,
    isProduction,
    port,
    distDir,
    distIndexExists,
    cronSecretConfigured,
    geminiKeyConfigured,
    appUrlValid,
    warnings,
    errors,
  };
}
