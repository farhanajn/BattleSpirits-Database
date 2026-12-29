import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const MANIFEST_PATH = path.join(ROOT, 'tests', 'fixtures', 'historical-archive-manifest.json');
const HISTORICAL_DIR = path.join(ROOT, 'tests', 'historical');
const UNAVAILABLE_MARKER = '[HISTORICAL_ARCHIVE_UNAVAILABLE]';
const PROVENANCE_WARNING_MARKER = '[PROVENANCE_UNRECORDED]';

const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
const envVar = manifest.archiveRootEnvVar || 'BSDB_HISTORICAL_ARCHIVE_DIR';
const envRoot = process.env[envVar]?.trim();

function candidatePaths(relativePath) {
  if (envRoot) {
    const absRoot = path.resolve(envRoot);
    return [
      path.join(absRoot, relativePath),
      path.join(absRoot, '.staging', relativePath),
    ];
  }
  return [path.resolve(ROOT, '.staging', relativePath)];
}

console.log('=== BSDatabase Historical Archive Verification Suite ===');
console.log(
  `Archive root (${envVar}): ${envRoot ? path.resolve(envRoot) : '(unset — checking default .staging/)'}`
);

const missingArchiveIds = [];
const unrecordedDigestIds = [];

for (const [id, entry] of Object.entries(manifest.archives)) {
  const candidates = candidatePaths(entry.relativePath);
  const present = candidates.find((p) => fs.existsSync(p));
  if (!present) {
    missingArchiveIds.push(id);
    console.log(`  [UNAVAILABLE] ${id}: ${entry.relativePath}`);
  } else if (entry.expectedSha256 === null) {
    unrecordedDigestIds.push(id);
    console.log(`  [PRESENT - ${PROVENANCE_WARNING_MARKER}] ${id}: ${present}`);
  } else {
    console.log(`  [PRESENT - DIGEST RECORDED] ${id}: ${present}`);
  }
}

if (unrecordedDigestIds.length > 0) {
  console.log(
    `WARNING: ${unrecordedDigestIds.length} present archive(s) have no pre-deletion SHA-256 recorded in workspace evidence.`
  );
}

const testFiles = fs
  .readdirSync(HISTORICAL_DIR)
  .filter((f) => f.endsWith('.historical.test.ts'))
  .sort()
  .map((f) => path.join('tests', 'historical', f));

if (testFiles.length === 0) {
  console.error('ERROR: No *.historical.test.ts files found in tests/historical/.');
  process.exit(1);
}

console.log(`\nRunning ${testFiles.length} historical test file(s)...\n`);

const result = spawnSync(
  process.execPath,
  ['--import', 'tsx', '--test', '--test-reporter=tap', ...testFiles],
  {
    cwd: ROOT,
    env: process.env,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  }
);

const stdout = result.stdout || '';
const stderr = result.stderr || '';
if (stderr) {
  process.stderr.write(stderr);
}

// Parse TAP output into explicit VERIFIED / UNAVAILABLE / FAILED buckets.
const lines = stdout.split(/\r?\n/);
const verified = [];
const unavailable = [];
const failed = [];
const skipped = [];
const cancelled = [];

let i = 0;
while (i < lines.length) {
  const line = lines[i];
  const match = line.match(/^(ok|not ok) (\d+) - (.+)$/);
  if (!match) {
    i++;
    continue;
  }
  const [, status, , rawName] = match;
  const blockLines = [];
  i++;
  if (lines[i] && lines[i].trim() === '---') {
    i++;
    while (i < lines.length && lines[i].trim() !== '...') {
      blockLines.push(lines[i]);
      i++;
    }
    if (i < lines.length && lines[i].trim() === '...') {
      i++;
    }
  }
  const block = blockLines.join('\n');

  if (/# SKIP\b/i.test(rawName)) {
    skipped.push({ name: rawName, block });
    continue;
  }
  if (/# TODO\b/i.test(rawName)) {
    skipped.push({ name: rawName, block });
    continue;
  }
  if (status === 'ok') {
    verified.push({ name: rawName, block });
  } else if (block.includes(UNAVAILABLE_MARKER)) {
    unavailable.push({ name: rawName, block });
  } else if (/cancelled/i.test(block)) {
    cancelled.push({ name: rawName, block });
  } else {
    failed.push({ name: rawName, block });
  }
}

for (const item of verified) {
  console.log(`  [VERIFIED]    ${item.name}`);
}
for (const item of unavailable) {
  console.log(`  [UNAVAILABLE] ${item.name}`);
  const errLine = item.block
    .split('\n')
    .find((l) => l.includes(UNAVAILABLE_MARKER));
  if (errLine) {
    console.log(`                ${errLine.trim().replace(/^error:\s*/, '')}`);
  }
}
for (const item of failed) {
  console.log(`  [FAILED]      ${item.name}`);
  console.log(
    item.block
      .split('\n')
      .map((l) => `                ${l}`)
      .join('\n')
  );
}
for (const item of skipped) {
  console.log(`  [SKIPPED]     ${item.name}`);
}
for (const item of cancelled) {
  console.log(`  [CANCELLED]   ${item.name}`);
}

const total = verified.length + unavailable.length + failed.length + skipped.length + cancelled.length;
console.log('\n=== Historical Suite Summary ===');
console.log(`Total comparisons: ${total}`);
console.log(`Verified:          ${verified.length}`);
console.log(`Unavailable:       ${unavailable.length}`);
console.log(`Failed:            ${failed.length}`);
console.log(`Skipped:           ${skipped.length}`);
console.log(`Cancelled:         ${cancelled.length}`);
console.log(
  `Missing archives:  ${missingArchiveIds.length}/${Object.keys(manifest.archives).length}`
);

if (total !== manifest.comparisons.length) {
  console.error(
    `WARNING: Expected ${manifest.comparisons.length} comparisons per manifest, parsed ${total}.`
  );
}

if (failed.length > 0 || cancelled.length > 0 || skipped.length > 0) {
  console.error('\nEXIT 1: Historical suite has failed, cancelled, or skipped checks.');
  process.exit(1);
}
if (unavailable.length > 0) {
  console.error(
    `\nEXIT 2: ${unavailable.length} historical comparison(s) UNAVAILABLE (not passed, not skipped).`
  );
  process.exit(2);
}
if (result.status !== 0) {
  console.error(`\nEXIT ${result.status ?? 1}: Underlying test runner exited non-zero.`);
  process.exit(result.status ?? 1);
}
console.log('\nEXIT 0: All historical comparisons verified.');
