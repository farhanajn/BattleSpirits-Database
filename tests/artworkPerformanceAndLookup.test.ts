import test from 'node:test';
import assert from 'node:assert/strict';
import type { BattleSpiritsCard } from '../src/types/card.ts';
import {
  expandWikiFileCandidates,
  isCardArtworkFile,
  isNonCardWikiIcon,
} from '../server/wikiCardLookup.ts';
import {
  batchVerifyWikiFilesExist,
  clearWikiImageCachesForTests,
  fetchWikiImageBytes,
  resolveCardArtworkWithTrace,
  resolveWikiImageUrl,
} from '../server/wikiService.ts';
import {
  getManualWikiMapping,
  isValidManualFileName,
  MANUAL_WIKI_MAPPINGS,
} from '../src/utils/ManualWikiMapping.ts';
import {
  getCachedResolvedCardUrl,
  isCardSessionLookupFailed,
  isNonCardArtworkUrlOrFile,
  resetWikiImageClientCachesForTests,
  resolveCardArtworkFast,
} from '../src/utils/wikiImageClient.ts';

function makeCard(overrides: Partial<BattleSpiritsCard> = {}): BattleSpiritsCard {
  return {
    id: 'test-art-card',
    name: 'Siegwurm Nova',
    jpName: '超神星龍ジークヴルム・ノヴァ',
    cardNumber: 'BS09-X35',
    setCode: 'BS09',
    setName: 'BS09',
    color: 'Red',
    cost: 8,
    rarity: 'X',
    formats: ['Eternal'],
    blockIcon: 'Classic',
    restriction: 'Unlimited',
    type: 'Spirit',
    families: ['Astral Dragon'],
    symbols: { Red: 2 },
    reduction: { Red: 3 },
    effects: [{ timing: '[Lv1-Lv2-Lv3]', text: 'Test effect.' }],
    keywords: [],
    flavorText: '',
    illustrator: '',
    artVariant: 'dragon',
    artworkImage: '/api/wiki/image?file=BS09-X35.jpg',
    rulings: [],
    wikiUrl: 'https://battle-spirits.fandom.com/wiki/Siegwurm_Nova',
    wikiTitle: 'Siegwurm Nova',
    isWikiLoaded: true,
    ...overrides,
  };
}

test('1. Non-card icon filter rejects Wiki UI icons while preserving Set arrow.png, Side-B, and Core/Gem/Symbol card names', () => {
  const rejectedIcons = [
    'Red_core.png',
    'Soul_core.png',
    'Stan_soul_core.png',
    'Red_symbol.png',
    'Blue_gem.png',
    'Red_EX_symbol.png',
    'Reduction.png',
    'Flash1.png',
    'Bursticon.png',
    'Rarity_X.png',
    'Banner.jpg',
    'left_arrow.png',
    'arrow.png',
    'next_button.png',
    'button.png',
    'bs_red_dragon_card.png',
  ];

  for (const icon of rejectedIcons) {
    assert.equal(isNonCardWikiIcon(icon), true, `server must reject icon ${icon}`);
    assert.equal(isCardArtworkFile(icon), false, `isCardArtworkFile must reject ${icon}`);
    assert.equal(isNonCardArtworkUrlOrFile(icon), true, `client must reject icon ${icon}`);
    assert.equal(isValidManualFileName(icon), false, `manual validator must reject ${icon}`);
  }

  const allowedCardFiles = [
    'Set arrow.png',
    'BS52-025(B).png',
    'BS52-034_b.png',
    'BS52-046 b.png',
    'Neo_Mother_Core.png',
    'Healing_Gem.png',
    'Vacuum_Symbol.png',
    'Button_Dragon.png',
    'BS01-001.jpg',
  ];

  for (const validFile of allowedCardFiles) {
    assert.equal(isNonCardWikiIcon(validFile), false, `server must allow ${validFile}`);
    assert.equal(isCardArtworkFile(validFile), true, `isCardArtworkFile must allow ${validFile}`);
    assert.equal(isNonCardArtworkUrlOrFile(validFile), false, `client must allow ${validFile}`);
    assert.equal(isValidManualFileName(validFile), true, `manual validator must allow ${validFile}`);
  }
});

test('2. ManualWikiMapping preserves Set arrow.png and Rebirth Side-B cards BS52-025(B), BS52-034(B), BS52-046(B)', () => {
  assert.ok(MANUAL_WIKI_MAPPINGS.length >= 10, 'MANUAL_WIKI_MAPPINGS must remain populated');

  const setArrow = getManualWikiMapping({ cardNumber: 'BS45-096', name: 'Setnakt Arrow' });
  assert.ok(setArrow);
  assert.equal(setArrow.fileName, 'Set arrow.png');

  for (const code of ['BS52-025(B)', 'BS52-034(B)', 'BS52-046(B)']) {
    const m = getManualWikiMapping({ cardNumber: code });
    assert.ok(m, `Expected manual mapping for ${code}`);
    assert.ok(m.fileName || m.wikiTitle || m.artworkUrl);

    const sideBCands = expandWikiFileCandidates(undefined, code, { isSideB: true });
    assert.ok(sideBCands.length > 0);
    const plainSideA = `${code.replace(/\(B\)$/i, '')}.png`.toLowerCase();
    assert.equal(
      sideBCands.some((c) => c.toLowerCase() === plainSideA),
      false,
      `Side-B card ${code} must never expand plain Side-A filename ${plainSideA}`
    );
  }
});

test('3. expandWikiFileCandidates covers 2-digit/3-digit card number zero-padding variants', () => {
  const padded = expandWikiFileCandidates(undefined, 'SD57-06');
  assert.ok(padded.includes('SD57-006.png'));

  const unpadded = expandWikiFileCandidates(undefined, 'BS01-001');
  assert.ok(unpadded.includes('BS01-01.png'));

  const promoPadded = expandWikiFileCandidates(undefined, 'P-11');
  assert.ok(promoPadded.includes('P-011.png'));
});

test('4. resolveWikiImageUrl and batchVerifyWikiFilesExist resolve MediaWiki File: redirects and underscores', async () => {
  clearWikiImageCachesForTests();

  const mockFetchFn = async (params: Record<string, string>) => {
    assert.equal(params.redirects, '1', 'Must request MediaWiki redirects=1 for File queries');
    return {
      query: {
        normalized: [{ from: 'File:Old_Redirect_Card.png', to: 'File:Old Redirect Card.png' }],
        redirects: [{ from: 'File:Old Redirect Card.png', to: 'File:BS99-001.png' }],
        pages: {
          '123': {
            title: 'File:BS99-001.png',
            imageinfo: [
              {
                url: 'https://static.wikia.nocookie.net/battle-spirits/images/a/ab/BS99-001.png',
              },
            ],
          },
        },
      },
    };
  };

  const url = await resolveWikiImageUrl(['Old_Redirect_Card.png'], mockFetchFn);
  assert.equal(
    url,
    'https://static.wikia.nocookie.net/battle-spirits/images/a/ab/BS99-001.png'
  );

  clearWikiImageCachesForTests();
  const batchMap = await batchVerifyWikiFilesExist(['Old_Redirect_Card.png'], mockFetchFn);
  assert.equal(
    batchMap.get('old_redirect_card.png'),
    'https://static.wikia.nocookie.net/battle-spirits/images/a/ab/BS99-001.png'
  );
});

test('5. fetchWikiImageBytes rejects non-image HTML responses and self-heals broken file= via metadata fallback', async () => {
  clearWikiImageCachesForTests();
  const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const resolveTraceFn = async (c: { fileName?: string }) => {
    if (c.fileName === 'Broken_File.png') {
      return {
        ok: true,
        wikiUrl: 'https://static.wikia.nocookie.net/battle-spirits/images/broken.png',
        resolvedFile: 'Broken_File.png',
        resolvedTitle: 'Test Card',
        stage: 'stage1:direct-file',
        stagesAttempted: ['stage1:direct-file'],
        wikiSearchResults: [],
        failureReason: null,
        needsManualMapping: false,
      };
    }
    return {
      ok: true,
      wikiUrl: 'https://static.wikia.nocookie.net/battle-spirits/images/recovered.png',
      resolvedFile: 'BS99-010.png',
      resolvedTitle: 'Test Card',
      stage: 'stage2:card-number-file',
      stagesAttempted: ['stage2:card-number'],
      wikiSearchResults: [],
      failureReason: null,
      needsManualMapping: false,
    };
  };

  const fetchBinaryFn = async (url: string) => {
    if (url.includes('broken.png')) {
      return new Response('<html>404 Not Found</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    return new Response(pngHeader, {
      status: 200,
      headers: { 'content-type': 'image/png' },
    });
  };

  const bytes = await fetchWikiImageBytes(
    {
      id: 'bs99-010',
      fileName: 'Broken_File.png',
      cardNumber: 'BS99-010',
      wikiTitle: 'Test Card',
      name: 'Test Card',
    },
    undefined,
    undefined,
    undefined,
    fetchBinaryFn,
    resolveTraceFn
  );

  assert.ok(bytes, 'Must recover valid image bytes when stored file= returns non-image response');
  assert.equal(bytes.contentType, 'image/png');
  assert.equal(bytes.buffer.byteLength, pngHeader.byteLength);
});

test('6. resolveCardArtworkWithTrace accepts 1-letter promo numbers like P-011 without skipping Stage 2', async () => {
  clearWikiImageCachesForTests();
  // Calling stage=set_number with missing network in offline test environment should still record stage2:card-number in stagesAttempted
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ query: { pages: {}, search: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;

  try {
    const trace = await resolveCardArtworkWithTrace({
      id: 'promo-p-011',
      cardNumber: 'P-011',
      name: 'Test Promo P-011',
      stage: 'set_number',
    });
    assert.ok(
      trace.stagesAttempted.includes('stage2:card-number'),
      '1-letter promo prefix P-011 must enter stage2:card-number'
    );
  } finally {
    globalThis.fetch = origFetch;
    clearWikiImageCachesForTests();
  }
});

test('7. Client resolveCardArtworkFast makes one combined metadata request, deduplicates inflight lookups, and caches URL & failure states', async () => {
  resetWikiImageClientCachesForTests();
  const origFetch = globalThis.fetch;
  let fetchCount = 0;

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    fetchCount++;
    const urlStr = String(input);
    if (urlStr.includes('Siegwurm')) {
      return new Response(
        JSON.stringify({
          ok: true,
          wikiUrl: 'https://static.wikia.nocookie.net/battle-spirits/images/BS09-X35.jpg',
          proxyUrl: '/api/wiki/image?fallback=BS09-X35&title=Siegwurm+Nova',
          resolvedFile: 'BS09-X35.jpg',
          resolvedTitle: 'Siegwurm Nova',
          stage: 'stage1:exact-name-page',
          stagesAttempted: ['stage1:exact-name-page'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({
        ok: false,
        wikiUrl: null,
        failureReason: 'Missing on Wiki',
        needsManualMapping: true,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const card = makeCard();
    const [r1, r2] = await Promise.all([
      resolveCardArtworkFast(card),
      resolveCardArtworkFast(card),
    ]);
    assert.equal(fetchCount, 1, 'Concurrent lookups for same card must deduplicate to 1 request');
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(
      getCachedResolvedCardUrl(card),
      '/api/wiki/image?fallback=BS09-X35&title=Siegwurm+Nova'
    );

    // Subsequent call uses cache without hitting network
    const r3 = await resolveCardArtworkFast(card);
    assert.equal(r3.fromCache, true);
    assert.equal(fetchCount, 1);

    // Missing artwork card fails once and is blocked from repeated retries within session
    const missingCard = makeCard({
      id: 'missing-art-1',
      cardNumber: 'ZZ99-999',
      name: 'Nonexistent Card',
      wikiTitle: 'Nonexistent Card',
    });
    const miss1 = await resolveCardArtworkFast(missingCard);
    assert.equal(miss1.ok, false);
    assert.equal(fetchCount, 2);
    assert.equal(isCardSessionLookupFailed(missingCard), true);

    const miss2 = await resolveCardArtworkFast(missingCard);
    assert.equal(miss2.ok, false);
    assert.equal(miss2.fromCache, true);
    assert.equal(fetchCount, 2, 'Failed lookup must not repeatedly query backend');
  } finally {
    globalThis.fetch = origFetch;
    resetWikiImageClientCachesForTests();
  }
});

test('8. File vs cardNumber conflict detector rejects mismatched filenames while preserving valid Side-B and case variants', async () => {
  const serverLookup = await import('../server/wikiCardLookup.ts');
  const clientLookup = await import('../src/utils/wikiImageClient.ts');

  // Known bad mismatches must conflict on both server & client
  const badPairs: Array<[string, string]> = [
    ['26RCB02-020.png', '26RCB02-023'],
    ['BSC24-027.jpg', 'BSC24-031'],
    ['BS01-139.webp', 'SD06-016'],
    ['BS73-007.png', 'BS73-007(B)'],
  ];
  for (const [fileName, cardNum] of badPairs) {
    assert.equal(
      serverLookup.doesFileCardNumberConflict(fileName, cardNum),
      true,
      `server must flag ${fileName} as conflicting with ${cardNum}`
    );
    assert.equal(
      clientLookup.doesFileCardNumberConflict(fileName, cardNum),
      true,
      `client must flag ${fileName} as conflicting with ${cardNum}`
    );
  }

  // Known valid filenames (including BS73 Side-B b-suffix and case variations) must pass
  const validPairs: Array<[string, string]> = [
    ['BS73-007b.png', 'BS73-007(B)'],
    ['BS73-X01b.png', 'BS73-X01(B)'],
    ['Bs45-cp01.jpg', 'BS45-CP01'],
    ['SD56_RV009.webp', 'SD56-RV009'],
    ['SD57-006.png', 'SD57-06'],
    ['P-011.png', 'P-11'],
    ['silentwall2.jpg', 'BSC22-141'],
  ];
  for (const [fileName, cardNum] of validPairs) {
    assert.equal(
      serverLookup.doesFileCardNumberConflict(fileName, cardNum),
      false,
      `server must allow valid ${fileName} for ${cardNum}`
    );
    assert.equal(
      clientLookup.doesFileCardNumberConflict(fileName, cardNum),
      false,
      `client must allow valid ${fileName} for ${cardNum}`
    );
  }
});

test('9. Client buildWikiImageUrl strips conflicting file= params, rejects unrelated candidate titles, and server skips conflicting stage1:direct-file', async () => {
  const clientLookup = await import('../src/utils/wikiImageClient.ts');
  const { BATTLE_SPIRITS_CARDS } = await import('../src/data/cards.ts');

  // Bundled bs01-139 (Absolute Ice Shield) must now point to SD06-016 / Burst Wall and NEVER Feather Barrier / BS01-139
  const iceShield = BATTLE_SPIRITS_CARDS.find((c) => c.id === 'bs01-139');
  assert.ok(iceShield);
  assert.equal(iceShield.cardNumber, 'SD06-016');
  const builtIceUrl = clientLookup.buildWikiImageUrl(iceShield);
  assert.equal(builtIceUrl.includes('BS01-139'), false);
  assert.equal(builtIceUrl.includes('Feather'), false);
  assert.match(builtIceUrl, /SD06-016/);

  // Poisoned 26RCB02-023 URL with file=26RCB02-020.png must strip file= before hitting /api/wiki/image
  const shionCard = makeCard({
    id: '26rcb02-023',
    cardNumber: '26RCB02-023',
    setCode: '26RCB02',
    name: 'Kamiya Shion',
    wikiTitle: 'Kamiya Shion',
    artworkImage: '/api/wiki/image?file=26RCB02-020.png&fallback=26RCB02-023&title=Kamiya+Shion',
  });
  const sanitizedShionUrl = clientLookup.buildWikiImageUrl(shionCard);
  assert.equal(sanitizedShionUrl.includes('file=26RCB02-020.png'), false);

  // Client candidate validation rejects BS01-139 / Feather Barrier returned for Absolute Ice Shield
  const invalidCheck = clientLookup.validateClientCandidateMatch(
    iceShield,
    {
      ok: true,
      wikiUrl: 'https://static.wikia.nocookie.net/battle-spirits/images/BS01-139.webp',
      resolvedFile: 'BS01-139.webp',
      resolvedTitle: 'Feather Barrier',
      stage: 'stage1:direct-file',
    },
    'set-plus-number'
  );
  assert.equal(invalidCheck.valid, false);

  // Server skips stage1:direct-file when fileName cardNumber conflicts with cardNumber & card name exists
  clearWikiImageCachesForTests();
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ query: { pages: {}, search: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
  try {
    const trace = await resolveCardArtworkWithTrace({
      id: '26rcb02-023',
      cardNumber: '26RCB02-023',
      fileName: '26RCB02-020.png',
      name: 'Kamiya Shion',
      wikiTitle: 'Kamiya Shion',
      stage: 'exact',
    });
    assert.equal(
      trace.stagesAttempted.includes('stage1:direct-file'),
      false,
      'Conflicting direct-file must not short-circuit card lookup'
    );
  } finally {
    globalThis.fetch = origFetch;
    clearWikiImageCachesForTests();
  }
});

test('10. Bundled BATTLE_SPIRITS_CARDS have zero file-vs-cardNumber conflicts and CardArtwork renders isolated key props', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { CardArtwork } = await import('../src/components/CardArtwork.tsx');
  const { BATTLE_SPIRITS_CARDS } = await import('../src/data/cards.ts');
  const clientLookup = await import('../src/utils/wikiImageClient.ts');

  for (const card of BATTLE_SPIRITS_CARDS) {
    const builtUrl = clientLookup.buildWikiImageUrl(card);
    const parsed = new URL(builtUrl, 'http://localhost');
    const fileParam = parsed.searchParams.get('file');
    if (fileParam) {
      assert.equal(
        clientLookup.doesFileCardNumberConflict(fileParam, card.cardNumber),
        false,
        `Bundled card ${card.id} (${card.cardNumber}) has conflicting file param ${fileParam}`
      );
    }
  }

  const cardA = makeCard({
    id: 'card-a',
    cardNumber: 'SD06-016',
    name: 'Absolute Ice Shield',
    artworkImage: '/api/wiki/image?fallback=SD06-016&title=Burst+Wall',
  });
  const html = renderToStaticMarkup(
    React.createElement(CardArtwork, { card: cardA, eager: true })
  );
  assert.match(html, /aria-label="Absolute Ice Shield artwork"/);
  assert.match(html, /src="\/api\/wiki\/image\?fallback=SD06-016/);
});
