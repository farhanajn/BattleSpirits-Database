import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { BattleSpiritsCard } from '../../src/types/card';

export interface LoadedCatalogSnapshot {
  cards: BattleSpiritsCard[];
  sets?: unknown[];
  banList?: unknown;
  sourcePath: string;
  [key: string]: unknown;
}

/**
 * Loads the authoritative 15,359-card catalog for test suites without depending on
 * the volatile uncompressed `public/cards.json` file.
 */
export function loadAuthoritativeCatalogForTests(): LoadedCatalogSnapshot {
  const cwd = process.cwd();
  const candidates = [
    path.resolve(cwd, 'public', 'cards.json.gz'),
    path.resolve(cwd, 'dist', 'cards.json.gz'),
    path.resolve(cwd, '.staging', 'bsdatabase-e3-s6-c-gallery-opt-candidate.json'),
  ];

  for (const candidatePath of candidates) {
    if (!fs.existsSync(candidatePath)) continue;
    const rawBuf = fs.readFileSync(candidatePath);
    const jsonBuf = candidatePath.endsWith('.gz') ? zlib.gunzipSync(rawBuf) : rawBuf;
    const parsed = JSON.parse(jsonBuf.toString('utf8')) as
      | BattleSpiritsCard[]
      | { cards?: BattleSpiritsCard[]; [key: string]: unknown };
    const cards = Array.isArray(parsed) ? parsed : parsed.cards || [];
    if (cards.length < 15_000) {
      continue;
    }
    return {
      ...(Array.isArray(parsed) ? {} : parsed),
      cards,
      sourcePath: candidatePath,
    };
  }

  throw new Error(
    'Unable to locate authoritative 15,359-card catalog artifact (checked public/cards.json.gz, dist/cards.json.gz, and .staging/).'
  );
}
