import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import type { BattleSpiritsCard, ProductSet } from '../src/types/card.ts';
import { computeCardCountsBySetCode } from '../src/utils/unifiedSearch.ts';

const ROOT = process.cwd();
const CATALOG_GZ = path.join(ROOT, 'public', 'cards.json.gz');
const CATALOG_META = path.join(ROOT, 'public', 'cards.json.gz.meta.json');

const EXPECTED_GZIP_BYTES = 4_628_947;
const EXPECTED_GZIP_SHA256 =
  'fe6120afee965cc24b3dcfe311b35291bd8c872cb35c0a12f006ff4d9df27e57';
const EXPECTED_RAW_BYTES = 36_123_990;
const EXPECTED_RAW_SHA256 =
  'a143437177fb2be1955e28d7c13d3817d9eb594c9eff7029afd1f9c66c7013b3';
const EXPECTED_META_BYTES = 425;
const EXPECTED_META_SHA256 =
  '37c0682424126c687daecbd2a61f69c0994ee4c81f11742f23c2d468cdf9dd05';

const AUTHORIZED_21: Array<{
  id: string;
  setCode: string;
  originalSetCode?: string;
  associatedSetCodes: string[];
}> = [
  // PB27 (1)
  { id: 'bsc51-pb27-001', setCode: 'BSC51', originalSetCode: 'PB27', associatedSetCodes: ['PB27'] },
  // PC01 (2 paired A/B faces)
  { id: 'bs52-bs52-tx03-a-', setCode: 'BS52', associatedSetCodes: ['PC01'] },
  { id: 'bs52-bs52-tx03-b-', setCode: 'BS52', associatedSetCodes: ['PC01'] },
  // PC06 (6)
  { id: 'bs64-bs64-084', setCode: 'BS64', associatedSetCodes: ['PC06'] },
  { id: 'bs60-bs60-089', setCode: 'BS60', associatedSetCodes: ['PC06'] },
  { id: 'bs61-bs61-070', setCode: 'BS61', associatedSetCodes: ['PC06'] },
  { id: 'bs64-bs64-087', setCode: 'BS64', associatedSetCodes: ['PC06'] },
  { id: 'bs60-bs60-094', setCode: 'BS60', associatedSetCodes: ['PC06'] },
  { id: 'bs60-bs60-096', setCode: 'BS60', associatedSetCodes: ['PC06'] },
  // PC07 (6, with bs63-bs63-086 replacing rejected bs63-bs63-066)
  { id: 'bs62-bs62-070', setCode: 'BS62', associatedSetCodes: ['PC07'] },
  { id: 'bs65-bs65-078', setCode: 'BS65', associatedSetCodes: ['PC07'] },
  { id: 'bs60-bs60-090', setCode: 'BS60', associatedSetCodes: ['PC07'] },
  { id: 'bs63-bs63-086', setCode: 'BS63', associatedSetCodes: ['PC07'] },
  { id: 'bs65-bs65-083', setCode: 'BS65', associatedSetCodes: ['PC07'] },
  { id: 'bs65-bs65-089', setCode: 'BS65', associatedSetCodes: ['PC07'] },
  // PB05 (3)
  { id: 'bsc51-pb05-d01', setCode: 'BSC51', originalSetCode: 'PB05', associatedSetCodes: ['PB05'] },
  { id: 'bsc51-pb05-d02', setCode: 'BSC51', originalSetCode: 'PB05', associatedSetCodes: ['PB05'] },
  { id: 'bsc51-pb05-d03', setCode: 'BSC51', originalSetCode: 'PB05', associatedSetCodes: ['PB05'] },
  // PB09 (2 paired A/B faces)
  { id: 'bsc41-pb09-002-a-c8134e51', setCode: 'BSC41', originalSetCode: 'PB09', associatedSetCodes: ['PB09'] },
  { id: 'bsc41-pb09-002-b-c00122e6', setCode: 'BSC41', originalSetCode: 'PB09', associatedSetCodes: ['PB09'] },
  // PB33 (1)
  { id: 'bsc50-pb33-008', setCode: 'BSC50', originalSetCode: 'PB33', associatedSetCodes: ['PB33'] },
];

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

test('P6.7.24.2 artifact hashes, counts, 21 authorized associations, exclusions, and unified set counts', () => {
  const gz = fs.readFileSync(CATALOG_GZ);
  const raw = zlib.gunzipSync(gz);
  const metaBuf = fs.readFileSync(CATALOG_META);
  const meta = JSON.parse(metaBuf.toString('utf8'));
  const data = JSON.parse(raw.toString('utf8')) as {
    cards: BattleSpiritsCard[];
    sets: ProductSet[];
  };

  assert.equal(gz.length, EXPECTED_GZIP_BYTES);
  assert.equal(sha256(gz), EXPECTED_GZIP_SHA256);
  assert.equal(raw.length, EXPECTED_RAW_BYTES);
  assert.equal(sha256(raw), EXPECTED_RAW_SHA256);
  assert.equal(metaBuf.length, EXPECTED_META_BYTES);
  assert.equal(sha256(metaBuf), EXPECTED_META_SHA256);
  assert.equal(meta.cardCount, 15_703);
  assert.equal(meta.uniqueIdCount, 15_703);
  assert.equal(meta.setCount, 329);

  assert.equal(data.cards.length, 15_703);
  assert.equal(new Set(data.cards.map((c) => c.id)).size, 15_703);
  assert.equal(data.sets.length, 329);

  const byId = new Map(data.cards.map((c) => [c.id, c]));
  for (const spec of AUTHORIZED_21) {
    const card = byId.get(spec.id);
    assert.ok(card, `Missing authorized card ${spec.id}`);
    assert.equal(card.setCode, spec.setCode, `Canonical setCode changed on ${spec.id}`);
    assert.equal(card.originalSetCode, spec.originalSetCode, `originalSetCode mismatch on ${spec.id}`);
    assert.deepEqual(card.associatedSetCodes, spec.associatedSetCodes, `associatedSetCodes mismatch on ${spec.id}`);
  }

  // Explicitly excluded records must remain unassociated
  for (const exId of [
    'bs63-bs63-066',
    'bsc44-bs60-096',
    'bsc38-bs52-tx03-a-be0d75f1',
    'bsc38-bs52-tx03-b-99862915',
  ]) {
    const card = byId.get(exId);
    assert.ok(card, `Missing excluded card ${exId}`);
    assert.equal(card.originalSetCode, undefined, `Unexpected originalSetCode on excluded ${exId}`);
    assert.equal(card.associatedSetCodes, undefined, `Unexpected associatedSetCodes on excluded ${exId}`);
  }

  // Unresolved sets must have zero unauthorized associations added
  // (pb09-pb15-01 legitimately records originalSetCode: 'PB15' for the verified P6.7.24.8 PB09 reprint)
  for (const forbidden of ['PB15', 'PC02', 'PC05']) {
    assert.equal(
      data.cards.filter(
        (c) =>
          !(forbidden === 'PB15' && c.id === 'pb09-pb15-01') &&
          (c.originalSetCode === forbidden ||
            (Array.isArray(c.associatedSetCodes) && c.associatedSetCodes.includes(forbidden)))
      ).length,
      0,
      `Forbidden association added for ${forbidden}`
    );
  }

  // Total association-bearing records = 10 prior + 21 P6.7.24.2 + 7 P6.7.24.5 PB05 + 8 P6.7.24.8 PB09 = 46
  const assocAll = data.cards.filter(
    (c) => c.originalSetCode || (Array.isArray(c.associatedSetCodes) && c.associatedSetCodes.length > 0)
  );
  assert.equal(assocAll.length, 49);

  // Unified set membership counts
  const counts = computeCardCountsBySetCode(data.cards);
  assert.equal(counts.get('PC01'), 9); // 7 native + 2 paired A/B faces (8 physical cards)
  assert.equal(counts.get('PC06'), 8); // 2 native + 6 associated
  assert.equal(counts.get('PC07'), 8); // 2 native + 6 associated
  assert.equal(counts.get('PB05'), 14); // 1 native (D04) + 3 prior (D01-D03) + 7 BSC51 single-record reprints
  assert.equal(counts.get('PB09'), 15); // 15 official face rows (12 physical cards: 4 native + 8 reprints)
  assert.equal(counts.get('PB27'), 1);
  assert.equal(counts.get('PB33'), 8); // 7 native (001-007) + 1 prior (bsc50-pb33-008)
  assert.equal(counts.get('PB02'), 10);
  assert.equal(counts.get('PB08'), 18);
  assert.equal(counts.get('PB39'), 20);
  assert.equal(counts.get('TOKENS'), 4);
  assert.equal(counts.get('REVIVAL'), 888);
});
