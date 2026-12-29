import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { BattleSpiritsCard, ProductSet } from '../../src/types/card.ts';
import {
  ARCHIVE_DIR_ENV_VAR,
  UNAVAILABLE_MARKER,
} from '../helpers/historicalArchive.ts';

const ROOT = process.cwd();
const P671756_POST_RAW_BYTES = 35_923_027;
const P671756_POST_RAW_SHA256 =
  'bbfe0eed4e72a09248cf2d27171ad51b4c106b8ba03fce276d14e677e3b2758c';
const PRE_P671756_RAW_BYTES = 35_922_742;
const PRE_P671756_RAW_SHA256 =
  'bd0fe460033cb1dbd1aa9ca0aa98556ad768aff084f0ce0e4ce073cebe3ce937';

const AUTHORIZED_FIVE_IDS = [
  'bsc51-bsc37-rv002-rv',
  'bsc51-bsc37-rv007-rv',
  'bsc51-bsc37-rv010-rv',
  'bsc51-bsc37-rv012-rv',
  'bsc51-bsc37-xx01',
];

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function loadGz(p: string) {
  const gz = fs.readFileSync(p);
  const raw = zlib.gunzipSync(gz);
  return {
    gz,
    raw,
    data: JSON.parse(raw.toString('utf8')) as {
      cards: BattleSpiritsCard[];
      sets: ProductSet[];
    },
  };
}

function resolvePostP671756Archive(): string {
  const relativeCandidates = [
    path.join('backups', 'p671756-after-cards.json.gz'),
    path.join('backups', 'cards-15630-bbfe0eed.json.gz'),
    'cards.json.gz',
  ];
  const envRoot = process.env[ARCHIVE_DIR_ENV_VAR]?.trim();
  const searchRoots = envRoot
    ? [path.resolve(envRoot), path.join(path.resolve(envRoot), '.staging')]
    : [path.resolve(ROOT, '.staging')];

  const searched: string[] = [];
  for (const root of searchRoots) {
    for (const rel of relativeCandidates) {
      const candidate = path.join(root, rel);
      searched.push(candidate);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }

  const hint = envRoot
    ? `${ARCHIVE_DIR_ENV_VAR}=${path.resolve(envRoot)}`
    : `${ARCHIVE_DIR_ENV_VAR} unset (default .staging/)`;
  assert.fail(
    `${UNAVAILABLE_MARKER} p671756-post-catalog (P6.7.17.5.6): missing authentic 15,630-card post-P6.7.17.5.6 catalog archive ` +
      `(expected raw SHA-256 ${P671756_POST_RAW_SHA256}) [searched: ${searched.join(', ')}; ${hint}]. ` +
      `Supply an external archive root via ${ARCHIVE_DIR_ENV_VAR}=/path/to/archives.`
  );
}

test('P6.7.17.5.6 historical preimage check reproduces exact pre-P6.7.17.5.6 raw JSON byte-for-byte', () => {
  const archivePath = resolvePostP671756Archive();
  const cur = loadGz(archivePath);

  assert.equal(cur.raw.length, P671756_POST_RAW_BYTES);
  assert.equal(sha256(cur.raw), P671756_POST_RAW_SHA256);
  assert.equal(cur.data.cards.length, 15_630);
  assert.equal(new Set(cur.data.cards.map((c) => c.id)).size, 15_630);
  assert.equal(cur.data.sets.length, 329);
  assert.equal(new Set(cur.data.sets.map((s) => s.setCode)).size, 329);
  assert.equal(cur.data.sets.find((s) => s.setCode === 'BSC37')?.totalCardsInSet, 24);

  // Verify the 5 authorized BSC51 records carry the exact metadata, and stripping ONLY
  // those two fields reproduces the exact pre-P6.7.17.5.6 raw JSON artifact byte-for-byte
  // (cryptographically proving zero other card edits, reorderings, or ProductSet mutations).
  const authSet = new Set(AUTHORIZED_FIVE_IDS);
  const modifiedIds: string[] = [];
  const restoredCards = cur.data.cards.map((after) => {
    if (!authSet.has(after.id)) {
      assert.equal(after.originalSetCode, undefined, `Unexpected originalSetCode on ${after.id}`);
      assert.equal(after.associatedSetCodes, undefined, `Unexpected associatedSetCodes on ${after.id}`);
      return after;
    }
    assert.equal(after.setCode, 'BSC51');
    assert.equal(after.originalSetCode, 'BSC37');
    assert.deepEqual(after.associatedSetCodes, ['BSC37']);
    const stripped = { ...after };
    delete stripped.originalSetCode;
    delete stripped.associatedSetCodes;
    modifiedIds.push(after.id);
    return stripped;
  });
  assert.deepEqual(modifiedIds.sort(), [...AUTHORIZED_FIVE_IDS].sort());

  const restoredRaw = Buffer.from(
    JSON.stringify({ ...cur.data, cards: restoredCards }),
    'utf8'
  );
  assert.equal(restoredRaw.length, PRE_P671756_RAW_BYTES);
  assert.equal(sha256(restoredRaw), PRE_P671756_RAW_SHA256);
});
