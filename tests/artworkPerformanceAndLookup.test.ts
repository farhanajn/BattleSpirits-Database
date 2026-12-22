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
  runWithWikiTransportForTests,
} from '../server/wikiService.ts';

const TEST_PUBLIC_DNS_LOOKUP = async () => [{ address: '151.101.1.194', family: 4 as const }];
import {
  getManualWikiMapping,
  isValidManualArtworkUrl,
  isValidManualFileName,
  MANUAL_WIKI_MAPPINGS,
  validateManualWikiMappingEntry,
} from '../src/utils/ManualWikiMapping.ts';
import {
  getCachedResolvedCardUrl,
  getCardLookupKey,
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
  let mockCalls = 0;
  const mockWikiFetch = async () => {
    mockCalls++;
    return new Response(JSON.stringify({ query: { pages: {}, search: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    const trace = await runWithWikiTransportForTests(
      { customFetchFn: mockWikiFetch, dnsLookupFn: TEST_PUBLIC_DNS_LOOKUP },
      () =>
        resolveCardArtworkWithTrace({
          id: 'promo-p-011',
          cardNumber: 'P-011',
          name: 'Test Promo P-011',
          stage: 'set_number',
        })
    );
    assert.ok(mockCalls > 0, 'Test 6 must execute through injected mock transport');
    assert.ok(
      trace.stagesAttempted.includes('stage2:card-number'),
      '1-letter promo prefix P-011 must enter stage2:card-number'
    );
  } finally {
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
  let mockCalls = 0;
  const mockWikiFetch = async () => {
    mockCalls++;
    return new Response(JSON.stringify({ query: { pages: {}, search: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const trace = await runWithWikiTransportForTests(
      { customFetchFn: mockWikiFetch, dnsLookupFn: TEST_PUBLIC_DNS_LOOKUP },
      () =>
        resolveCardArtworkWithTrace({
          id: '26rcb02-023',
          cardNumber: '26RCB02-023',
          fileName: '26RCB02-020.png',
          name: 'Kamiya Shion',
          wikiTitle: 'Kamiya Shion',
          stage: 'exact',
        })
    );
    assert.ok(mockCalls > 0, 'Test 9 must execute through injected mock transport');
    assert.equal(
      trace.stagesAttempted.includes('stage1:direct-file'),
      false,
      'Conflicting direct-file must not short-circuit card lookup'
    );
  } finally {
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

test('11. UI and elemental icon filter rejects Main1.png, Flash1.png, Burst1.png, SoulBurst1.png, Six-color core.png, and proxy URL variants', async () => {
  const { isPlaceholderArtworkUrl } = await import('../src/utils/cardCompletion.ts');

  const blocked = [
    'Main1.png',
    'Main.png',
    'Flash1.png',
    'Burst1.png',
    'SoulBurst1.png',
    'Six-color core.png',
    'Six_color_core.png',
    '/api/wiki/image?file=Main1.png&fallback=BSC49-088',
    '/api/wiki/image?file=Six-color+core.png&fallback=26RCB02-063',
    'https://static.wikia.nocookie.net/battle-spirits/images/a/ab/Burst1.png/revision/latest?cb=20250101',
    'https://static.wikia.nocookie.net/battle-spirits/images/c/cd/Six-color_core.png/revision/latest',
  ];

  for (const candidate of blocked) {
    assert.equal(isNonCardWikiIcon(candidate), true, `server must reject ${candidate}`);
    assert.equal(isCardArtworkFile(candidate), false, `isCardArtworkFile must reject ${candidate}`);
    assert.equal(isNonCardArtworkUrlOrFile(candidate), true, `client must reject ${candidate}`);
    assert.equal(isPlaceholderArtworkUrl(candidate), true, `cardCompletion must reject ${candidate}`);
    if (!candidate.includes('/')) {
      assert.equal(isValidManualFileName(candidate), false, `manual validator must reject ${candidate}`);
    }
  }

  const allowed = [
    'Set arrow.png',
    'Neo_Mother_Core.png',
    'Healing_Gem.png',
    'Vacuum_Symbol.png',
    'Button_Dragon.png',
    'blesscore2.jpg',
    'BSC49-088.png',
    '26RSD11-011.png',
    'BS52-025(B).png',
    'BS52-034_b.png',
  ];
  for (const valid of allowed) {
    assert.equal(isNonCardWikiIcon(valid), false, `server must allow ${valid}`);
    assert.equal(isCardArtworkFile(valid), true, `isCardArtworkFile must allow ${valid}`);
    assert.equal(isNonCardArtworkUrlOrFile(valid), false, `client must allow ${valid}`);
    assert.equal(isPlaceholderArtworkUrl(valid), false, `cardCompletion must allow ${valid}`);
    assert.equal(isValidManualFileName(valid), true, `manual validator must allow ${valid}`);
  }
});

test('12. BSC49-088 & 26RSD11-011 reject Main1.png hints/pageImages, strip icon galleryImages, and resolve verified CardTable art', async () => {
  clearWikiImageCachesForTests();
  const { resolveWikiCardImageMetadata, hydrateCardFromWikitext } = await import(
    '../server/wikiService.ts'
  );

  let mockCalls12 = 0;
  const mockWikiFetch12 = async (input: string) => {
    mockCalls12++;
    const u = new URL(String(input));
    const prop = u.searchParams.get('prop') || '';
    const titles = u.searchParams.get('titles') || '';

    if (prop.includes('revisions')) {
      if (titles.includes('Brave Draw LT')) {
        return new Response(
          JSON.stringify({
            query: {
              pages: {
                '101': {
                  title: 'Brave Draw LT',
                  revisions: [
                    {
                      slots: {
                        main: {
                          '*': `{{CardTableV2
|name=Brave Draw LT
|cardnum=BSC49-088
|set1=BSC49
|type=Magic
|color=Red
|image=BSC49-088.png
|effect=[[File:Main1.png]] Draw 2 cards. [[File:Burst1.png]]
}}`,
                        },
                      },
                    },
                  ],
                  images: [
                    { title: 'File:Main1.png' },
                    { title: 'File:Burst1.png' },
                    { title: 'File:BSC49-088.png' },
                  ],
                },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ query: { pages: {} } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (prop.includes('imageinfo')) {
      const pages: Record<string, unknown> = {};
      if (/BSC49-088\.png/i.test(titles)) {
        pages['201'] = {
          title: 'File:BSC49-088.png',
          imageinfo: [
            { url: 'https://static.wikia.nocookie.net/battle-spirits/images/8/88/BSC49-088.png' },
          ],
        };
      }
      if (/Main1\.png/i.test(titles)) {
        pages['202'] = {
          title: 'File:Main1.png',
          imageinfo: [
            { url: 'https://static.wikia.nocookie.net/battle-spirits/images/1/11/Main1.png' },
          ],
        };
      }
      return new Response(JSON.stringify({ query: { pages } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ query: { pages: {}, search: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    // Pass poisoned stale fileName: 'Main1.png'
    const meta = await runWithWikiTransportForTests(
      { customFetchFn: mockWikiFetch12, dnsLookupFn: TEST_PUBLIC_DNS_LOOKUP },
      () =>
        resolveWikiCardImageMetadata({
          id: 'bsc49-088',
          cardNumber: 'BSC49-088',
          fileName: 'Main1.png',
          name: 'Brave Draw LT',
          wikiTitle: 'Brave Draw LT',
          stage: 'all',
        })
    );
    assert.ok(mockCalls12 > 0, 'Test 12 must execute through injected mock transport');
    assert.equal(meta.ok, true);
    assert.equal(meta.resolvedFile, 'BSC49-088.png');
    assert.equal(meta.proxyUrl.includes('Main1.png'), false);
    assert.match(meta.proxyUrl, /file=BSC49-088\.png/);

    // Hydrate Flower Telling (26RSD11-011) with icon pageImages + valid CardTable image
    const hydratedFlower = hydrateCardFromWikitext(
      makeCard({
        id: '26rsd11-011',
        cardNumber: '26RSD11-011',
        setCode: '26RSD11',
        name: 'Flower Telling',
        wikiTitle: 'Flower Telling',
        artworkImage: '',
        galleryImages: [{ url: '/api/wiki/image?file=Main1.png', caption: 'stale icon' }],
      }),
      `{{CardTable3
|name=Flower Telling
|cardnum=26RSD11-011
|set1=26RSD11
|type=Magic
|color=Yellow
|image=26RSD11-011.png
|effect={{tk|Main}} Draw 1 card. [[File:Main1.png]]
}}`,
      ['File:Main1.png', 'File:Burst1.png', 'File:SoulBurst1.png', 'File:26RSD11-011.png']
    );
    const hydratedFlowerUrl = new URL(hydratedFlower.artworkImage, 'http://localhost');
    assert.equal(hydratedFlowerUrl.pathname, '/api/wiki/image');
    assert.equal(hydratedFlowerUrl.searchParams.get('file'), '26RSD11-011.png');
    const galleryUrls = (hydratedFlower.galleryImages || []).map((g) => g.url);
    assert.equal(galleryUrls.some((u) => /Main1|Burst1|SoulBurst1/i.test(u)), false);

    // When CardTable |image= is empty and pageImages only has Main1.png + unrelated OtherCard.png, never promote arbitrary pageImages
    const missingImgFlower = hydrateCardFromWikitext(
      makeCard({
        id: '26rsd11-011-empty',
        cardNumber: '26RSD11-011',
        setCode: '26RSD11',
        name: 'Flower Telling',
        artworkImage: '/api/wiki/image?file=Main1.png',
      }),
      `{{CardTable3
|name=Flower Telling
|cardnum=26RSD11-011
|set1=26RSD11
|type=Magic
|color=Yellow
|image=
|effect=[[File:Main1.png]] Draw 1 card.
}}`,
      ['File:Main1.png', 'File:UnrelatedPromoBanner.png']
    );
    assert.equal(missingImgFlower.artworkImage, '');
    assert.equal(missingImgFlower.artworkVerified, false);
  } finally {
    clearWikiImageCachesForTests();
  }
});

test('13. Missing-art 26RCB02 Magic card rejects Six-color core.png and Main1.png pageImages instead of resolving an icon', async () => {
  clearWikiImageCachesForTests();
  let mockCalls13 = 0;
  const mockWikiFetch13 = async (input: string) => {
    mockCalls13++;
    const u = new URL(String(input));
    const prop = u.searchParams.get('prop') || '';
    const titles = u.searchParams.get('titles') || '';

    if (prop.includes('revisions') && titles.includes('Triangle Shiny Light')) {
      return new Response(
        JSON.stringify({
          query: {
            pages: {
              '301': {
                title: 'Triangle Shiny Light',
                revisions: [
                  {
                    slots: {
                      main: {
                        '*': `{{CardTable3
|name=Triangle Shiny Light
|cardnum=26RCB02-063
|set1=26RCB02
|type=Magic
|color=Yellow
|image=
|effect=[[File:Six-color core.png]] [[File:Main1.png]] [[File:Flash1.png]] Test effect.
}}`,
                      },
                    },
                  },
                ],
                images: [
                  { title: 'File:Six-color core.png' },
                  { title: 'File:Main1.png' },
                  { title: 'File:Flash1.png' },
                ],
              },
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    if (prop.includes('imageinfo')) {
      // Simulate icon files existing on Wiki CDN while 26RCB02-063.png does NOT exist yet
      const pages: Record<string, unknown> = {};
      if (/Six-color/i.test(titles)) {
        pages['401'] = {
          title: 'File:Six-color core.png',
          imageinfo: [{ url: 'https://static.wikia.nocookie.net/battle-spirits/images/Six-color_core.png' }],
        };
      }
      if (/Main1/i.test(titles)) {
        pages['402'] = {
          title: 'File:Main1.png',
          imageinfo: [{ url: 'https://static.wikia.nocookie.net/battle-spirits/images/Main1.png' }],
        };
      }
      return new Response(JSON.stringify({ query: { pages } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ query: { pages: {}, search: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    const trace = await runWithWikiTransportForTests(
      { customFetchFn: mockWikiFetch13, dnsLookupFn: TEST_PUBLIC_DNS_LOOKUP },
      () =>
        resolveCardArtworkWithTrace({
          id: '26rcb02-063',
          cardNumber: '26RCB02-063',
          setCode: '26RCB02',
          name: 'Triangle Shiny Light',
          wikiTitle: 'Triangle Shiny Light',
          stage: 'all',
        })
    );
    assert.ok(mockCalls13 > 0, 'Test 13 must execute through injected mock transport');
    assert.equal(trace.ok, false);
    assert.equal(trace.wikiUrl, null);
    assert.equal(trace.resolvedFile, null);
  } finally {
    clearWikiImageCachesForTests();
  }
});

test('14. Client localStorage cache & normalizeCardForCatalog evict stale UI icons without clearing valid artwork or ManualWikiMapping', async () => {
  const { normalizeCardForCatalog } = await import('../src/utils/cardFilterNormalization.ts');
  const { getCachedWikiImageStatus, getCardLookupKey } = await import('../src/utils/wikiImageClient.ts');

  const store = new Map<string, string>();
  const origWindow = (globalThis as { window?: unknown }).window;
  const origLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;

  const mockStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
  };

  (globalThis as { window?: unknown }).window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  (globalThis as { localStorage?: unknown }).localStorage = mockStorage;

  try {
    const futureExpiry = Date.now() + 1000 * 60 * 60;
    const nowTs = Date.now();
    const badCard = makeCard({
      id: 'bsc49-088',
      cardNumber: 'BSC49-088',
      setCode: 'BSC49',
      name: 'Brave Draw LT',
      wikiTitle: 'Brave Draw LT',
      artworkImage: '',
    });
    const goodCard = makeCard({
      id: 'bs09-x35',
      cardNumber: 'BS09-X35',
      setCode: 'BS09',
      name: 'Siegwurm Nova',
      wikiTitle: 'Siegwurm Nova',
      artworkImage: '/api/wiki/image?file=BS09-X35.jpg',
    });

    store.set(
      'bsdatabase_wiki_resolved_url_v2',
      JSON.stringify({
        [getCardLookupKey(badCard)]: {
          ok: true,
          url: 'https://static.wikia.nocookie.net/battle-spirits/images/Main1.png',
          proxyUrl: '/api/wiki/image?file=Main1.png&fallback=BSC49-088',
          resolvedFile: 'Main1.png',
          resolvedTitle: 'Brave Draw LT',
          e: futureExpiry,
        },
        [getCardLookupKey(goodCard)]: {
          ok: true,
          url: 'https://static.wikia.nocookie.net/battle-spirits/images/BS09-X35.jpg',
          proxyUrl: '/api/wiki/image?file=BS09-X35.jpg&fallback=BS09-X35',
          resolvedFile: 'BS09-X35.jpg',
          resolvedTitle: 'Siegwurm Nova',
          e: futureExpiry,
        },
      })
    );

    store.set(
      'bsdatabase_wiki_img_cache_v2',
      JSON.stringify({
        '/api/wiki/image?file=Main1.png&fallback=BSC49-088': { s: 'loaded', t: nowTs },
        '/api/wiki/image?file=Six-color+core.png': { s: 'loaded', t: nowTs },
        '/api/wiki/image?file=BS09-X35.jpg': { s: 'loaded', t: nowTs },
      })
    );

    resetWikiImageClientCachesForTests();

    // Bad icon entries must NOT be returned from cache, while valid card artwork cache remains intact
    assert.equal(getCachedResolvedCardUrl(badCard), null);
    assert.equal(getCachedWikiImageStatus('/api/wiki/image?file=Main1.png&fallback=BSC49-088'), null);
    assert.equal(getCachedWikiImageStatus('/api/wiki/image?file=Six-color+core.png'), null);
    assert.equal(
      getCachedResolvedCardUrl(goodCard),
      '/api/wiki/image?file=BS09-X35.jpg&fallback=BS09-X35'
    );
    assert.equal(getCachedWikiImageStatus('/api/wiki/image?file=BS09-X35.jpg'), 'loaded');

    // normalizeCardForCatalog strips icon primary artwork & icon gallery entries while preserving Set arrow.png manual mapping
    const poisonedNormalized = normalizeCardForCatalog(
      makeCard({
        id: '26rcb02-066',
        cardNumber: '26RCB02-066',
        setCode: '26RCB02',
        name: "Let's Do Our Purin Best",
        artworkImage: '/api/wiki/image?file=Six-color+core.png',
        artworkVerified: true,
        artworkStatus: 'verified',
        galleryImages: [
          { url: '/api/wiki/image?file=Main1.png', caption: 'Icon' },
          { url: '/api/wiki/image?file=Burst1.png', caption: 'Icon 2' },
          { url: '/api/wiki/image?file=26RCB02-066.png', caption: 'Real' },
        ],
      })
    );
    assert.equal(poisonedNormalized.artworkImage, '');
    assert.equal(poisonedNormalized.artworkVerified, false);
    assert.equal(poisonedNormalized.artworkStatus, 'missing');
    assert.deepEqual(
      (poisonedNormalized.galleryImages || []).map((g) => g.url),
      ['/api/wiki/image?file=26RCB02-066.png']
    );

    const manualSetArrow = normalizeCardForCatalog(
      makeCard({
        id: 'bs45-096',
        cardNumber: 'BS45-096',
        setCode: 'BS45',
        name: 'Setnakt Arrow',
        artworkImage: '/api/wiki/image?file=Set+arrow.png',
        artworkVerified: true,
        artworkStatus: 'verified',
      })
    );
    assert.equal(manualSetArrow.artworkImage, '/api/wiki/image?file=Set+arrow.png');
    assert.equal(manualSetArrow.artworkVerified, true);
  } finally {
    resetWikiImageClientCachesForTests();
    (globalThis as { window?: unknown }).window = origWindow;
    (globalThis as { localStorage?: unknown }).localStorage = origLocalStorage;
  }
});

test('15. Cards marked artworkStatus: unavailable remain retryable with bounded session cooldown and inflight deduplication', async () => {
  resetWikiImageClientCachesForTests();
  const { clearCardSessionLookupFailure } = await import('../src/utils/wikiImageClient.ts');

  const origFetch = globalThis.fetch;
  let fetchCount = 0;
  let nowAvailable = false;

  globalThis.fetch = (async () => {
    fetchCount++;
    if (!nowAvailable) {
      return new Response(
        JSON.stringify({
          ok: false,
          wikiUrl: null,
          failureReason: 'Missing on Wiki',
          needsManualMapping: true,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({
        ok: true,
        wikiUrl: 'https://static.wikia.nocookie.net/battle-spirits/images/26RCB02-068.png',
        proxyUrl: '/api/wiki/image?file=26RCB02-068.png&fallback=26RCB02-068&title=Luminas',
        resolvedFile: '26RCB02-068.png',
        resolvedTitle: "Who's That Shining So Brilliantly? It's Luminas!",
        stage: 'stage2:card-number-file',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const unavailableCard = makeCard({
      id: '26rcb02-068',
      cardNumber: '26RCB02-068',
      setCode: '26RCB02',
      name: "Who's That Shining So Brilliantly? It's Luminas!",
      wikiTitle: "Who's That Shining So Brilliantly? It's Luminas!",
      artworkImage: '',
      artworkStatus: 'unavailable',
      artworkVerified: false,
    });

    // Concurrent calls deduplicate to 1 network request even when card.artworkStatus === 'unavailable'
    const [a, b, c] = await Promise.all([
      resolveCardArtworkFast(unavailableCard),
      resolveCardArtworkFast(unavailableCard),
      resolveCardArtworkFast(unavailableCard),
    ]);
    assert.equal(fetchCount, 1);
    assert.equal(a.ok, false);
    assert.equal(b.ok, false);
    assert.equal(c.ok, false);
    assert.equal(isCardSessionLookupFailed(unavailableCard), true);

    // Bounded cooldown suppresses immediate retry storm
    const cooldownHit = await resolveCardArtworkFast(unavailableCard);
    assert.equal(cooldownHit.ok, false);
    assert.equal(cooldownHit.fromCache, true);
    assert.equal(fetchCount, 1);

    // Once session failure cooldown expires / clears and Wiki uploads art, the card recovers!
    nowAvailable = true;
    clearCardSessionLookupFailure(unavailableCard);
    const recovered = await resolveCardArtworkFast(unavailableCard, { forceRefresh: true });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.resolvedFile, '26RCB02-068.png');
    assert.equal(isCardSessionLookupFailed(unavailableCard), false);
  } finally {
    globalThis.fetch = origFetch;
    resetWikiImageClientCachesForTests();
  }
});

test('16. CardArtwork renders clear Artwork Unavailable indicator on failed fallback while keeping valid/retryable art clean, and CardDetailSheet filters UI icon thumbnails', async () => {
  resetWikiImageClientCachesForTests();
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { CardArtwork } = await import('../src/components/CardArtwork.tsx');
  const { CardDetailSheet } = await import('../src/components/CardDetailSheet.tsx');
  const { buildWikiImageUrl, markCardSessionLookupFailed, markWikiImageLoaded } = await import(
    '../src/utils/wikiImageClient.ts'
  );

  try {
    const unavailCard = makeCard({
      id: '26rcb02-069',
      cardNumber: '26RCB02-069',
      setCode: '26RCB02',
      name: 'Soleil Rising!',
      wikiTitle: 'Soleil Rising!',
      artworkImage: '',
      artworkStatus: 'unavailable',
      artworkVerified: false,
      artVariant: 'magic',
    });

    // Without session failure, card marked artworkStatus: 'unavailable' remains retryable (renders <img> instead of permanently suppressing)
    const retryableHtml = renderToStaticMarkup(
      React.createElement(CardArtwork, { card: unavailCard, eager: true })
    );
    assert.match(retryableHtml, /<img /);
    assert.equal(retryableHtml.includes('Artwork Unavailable'), false);

    // Once lookup fails / in cooldown, fallback renders non-overlapping Artwork Unavailable indicator
    markCardSessionLookupFailed(unavailCard, 'Unavailable on Wiki');
    const failedHtml = renderToStaticMarkup(
      React.createElement(CardArtwork, { card: unavailCard, eager: true })
    );
    assert.match(failedHtml, /data-testid="artwork-unavailable-indicator"/);
    assert.match(failedHtml, /Artwork Unavailable/);
    assert.equal(failedHtml.includes('<img '), false);

    // Loaded verified card does NOT render Artwork Unavailable
    const validCard = makeCard({
      id: 'bs09-x35',
      cardNumber: 'BS09-X35',
      name: 'Siegwurm Nova',
      artworkImage: '/api/wiki/image?file=BS09-X35.jpg',
      artworkVerified: true,
      artworkStatus: 'verified',
    });
    markWikiImageLoaded(buildWikiImageUrl(validCard));
    const validHtml = renderToStaticMarkup(
      React.createElement(CardArtwork, { card: validCard, eager: true })
    );
    assert.match(validHtml, /<img /);
    assert.equal(validHtml.includes('Artwork Unavailable'), false);

    // CardDetailSheet strips Main1.png / Burst1.png from galleryImages thumbnails
    const detailHtml = renderToStaticMarkup(
      React.createElement(CardDetailSheet, {
        card: makeCard({
          id: '26rsd11-011',
          cardNumber: '26RSD11-011',
          name: 'Flower Telling',
          artworkImage: '/api/wiki/image?file=Main1.png',
          artworkStatus: 'unavailable',
          galleryImages: [
            { url: '/api/wiki/image?file=Main1.png', caption: 'Main icon' },
            { url: '/api/wiki/image?file=Burst1.png', caption: 'Burst icon' },
          ],
        }),
        deckQty: 0,
        activeDeckName: 'Test Deck',
        activeDeckFormat: 'Eternal',
        onClose: () => {},
        onUpdateDeckQty: () => {},
      })
    );
    assert.equal(detailHtml.includes('Main1.png'), false);
    assert.equal(detailHtml.includes('Burst1.png'), false);
  } finally {
    resetWikiImageClientCachesForTests();
  }
});

test('17. Standardized cross-module artwork & ManualWikiMapping URL validators reject encoded/proxy/revision icons consistently and accept valid card art', async () => {
  const { extractArtworkFileParam, isPlaceholderArtworkUrl } = await import(
    '../src/utils/cardCompletion.ts'
  );

  const disallowedUrls = [
    '/api/wiki/image?file=Main1.png',
    '/api/wiki/image?file=Six-color+core.png',
    '/api/wiki/image?file=Six-color%20core.png',
    '/api/wiki/image?file=Burst1.png&fallback=BS01-001',
    '/api/wiki/image?file=SoulBurst1.png',
    'https://static.wikia.nocookie.net/battle-spirits/images/1/11/Main1.png/revision/latest',
    'https://static.wikia.nocookie.net/battle-spirits/images/c/cd/Six-color_core.png/revision/latest',
    'https://static.wikia.nocookie.net/battle-spirits/images/a/ab/Burst1.png/revision/latest?cb=20250101',
    'https://static.wikia.nocookie.net/battle-spirits/images/b/bc/SoulBurst1.png/revision/latest',
  ];

  for (const url of disallowedUrls) {
    assert.equal(isValidManualArtworkUrl(url), false, `isValidManualArtworkUrl must reject ${url}`);
    assert.equal(isNonCardWikiIcon(url), true, `isNonCardWikiIcon must reject ${url}`);
    assert.equal(isNonCardArtworkUrlOrFile(url), true, `isNonCardArtworkUrlOrFile must reject ${url}`);
    assert.equal(isPlaceholderArtworkUrl(url), true, `isPlaceholderArtworkUrl must reject ${url}`);
    assert.equal(isValidManualFileName(url), false, `isValidManualFileName must reject URL ${url}`);
  }

  const disallowedFiles = [
    'Main1.png',
    'Main1%2Epng',
    'File%3AMain1.png',
    'Six-color+core.png',
    'Six-color%20core.png',
    'Burst1.png',
    'SoulBurst1.png',
  ];

  for (const file of disallowedFiles) {
    assert.equal(isNonCardWikiIcon(file), true, `server must reject ${file}`);
    assert.equal(isCardArtworkFile(file), false, `isCardArtworkFile must reject ${file}`);
    assert.equal(isNonCardArtworkUrlOrFile(file), true, `client must reject ${file}`);
    assert.equal(isPlaceholderArtworkUrl(file), true, `cardCompletion must reject ${file}`);
    assert.equal(isValidManualFileName(file), false, `isValidManualFileName must reject ${file}`);
    assert.equal(isValidManualArtworkUrl(file), false, `bare filename ${file} is not a valid URL`);
  }

  // Fallback-only proxy URLs without file= are handled consistently across validators (not classified as UI icons)
  const fallbackOnlyProxy = '/api/wiki/image?fallback=BSC49-088';
  assert.equal(isNonCardWikiIcon(fallbackOnlyProxy), false);
  assert.equal(isNonCardArtworkUrlOrFile(fallbackOnlyProxy), false);
  assert.equal(isPlaceholderArtworkUrl(fallbackOnlyProxy), false);
  assert.equal(isValidManualArtworkUrl(fallbackOnlyProxy), true);
  assert.equal(extractArtworkFileParam(fallbackOnlyProxy), '');

  const validArtworkUrls = [
    '/api/wiki/image?file=Set+arrow.png&fallback=BS45-096',
    '/api/wiki/image?file=BSC49-088.png&fallback=BSC49-088',
    'https://static.wikia.nocookie.net/battle-spirits/images/8/88/BSC49-088.png/revision/latest',
    'https://static.wikia.nocookie.net/battle-spirits/images/a/a0/Neo_Mother_Core.png',
  ];
  for (const url of validArtworkUrls) {
    assert.equal(isValidManualArtworkUrl(url), true, `isValidManualArtworkUrl must allow ${url}`);
    assert.equal(isNonCardWikiIcon(url), false, `isNonCardWikiIcon must allow ${url}`);
    assert.equal(isNonCardArtworkUrlOrFile(url), false, `isNonCardArtworkUrlOrFile must allow ${url}`);
    assert.equal(isPlaceholderArtworkUrl(url), false, `isPlaceholderArtworkUrl must allow ${url}`);
  }

  const validCardFiles = [
    'Set arrow.png',
    'Neo_Mother_Core.png',
    'Healing_Gem.png',
    'Vacuum_Symbol.png',
    'Button_Dragon.png',
    'Red_Flash.png',
    'The_Mark.png',
    'Soul_Core_Dragon.png',
    'BSC49-088.png',
  ];
  for (const valid of validCardFiles) {
    assert.equal(isNonCardWikiIcon(valid), false, `server must allow ${valid}`);
    assert.equal(isCardArtworkFile(valid), true, `isCardArtworkFile must allow ${valid}`);
    assert.equal(isNonCardArtworkUrlOrFile(valid), false, `client must allow ${valid}`);
    assert.equal(isPlaceholderArtworkUrl(valid), false, `cardCompletion must allow ${valid}`);
    assert.equal(isValidManualFileName(valid), true, `isValidManualFileName must allow ${valid}`);
  }

  for (const entry of MANUAL_WIKI_MAPPINGS) {
    const check = validateManualWikiMappingEntry(entry);
    assert.equal(check.valid, true, `Existing MANUAL_WIKI_MAPPINGS entry failed: ${check.reason}`);
  }
});

test('18. Unnormalized CardDetailSheet card with /api/wiki/image?file=Main1.png preserves retry/recovery and valid fallback/gallery art', async () => {
  resetWikiImageClientCachesForTests();
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { CardDetailSheet } = await import('../src/components/CardDetailSheet.tsx');
  const { markCardSessionLookupFailed } = await import('../src/utils/wikiImageClient.ts');

  const store = new Map<string, string>();
  const origWindow = (globalThis as { window?: unknown }).window;
  const origLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;

  (globalThis as { window?: unknown }).window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
  };

  try {
    const unnormalizedCard = makeCard({
      id: '26rsd11-011-unnorm',
      cardNumber: '26RSD11-011',
      setCode: '26RSD11',
      name: 'Flower Telling',
      wikiTitle: 'Flower Telling',
      artworkImage: '/api/wiki/image?file=Main1.png',
      artworkStatus: 'unavailable',
      artworkVerified: false,
      galleryImages: [],
    });

    // 1. Before session failure, CardDetailSheet strips Main1.png so CardArtwork can retry lookup
    const retryableHtml = renderToStaticMarkup(
      React.createElement(CardDetailSheet, {
        card: unnormalizedCard,
        deckQty: 0,
        activeDeckName: 'Test Deck',
        activeDeckFormat: 'Eternal',
        onClose: () => {},
        onUpdateDeckQty: () => {},
      })
    );
    assert.equal(retryableHtml.includes('Main1.png'), false);
    assert.match(retryableHtml, /<img /);
    assert.match(retryableHtml, /Artwork unavailable on Battle Spirits Wiki\./);

    // 2. When session lookup failed, unnormalized artworkImage must NOT suppress Artwork Unavailable state
    markCardSessionLookupFailed(unnormalizedCard, 'Unavailable on Wiki');
    const failedHtml = renderToStaticMarkup(
      React.createElement(CardDetailSheet, {
        card: unnormalizedCard,
        deckQty: 0,
        activeDeckName: 'Test Deck',
        activeDeckFormat: 'Eternal',
        onClose: () => {},
        onUpdateDeckQty: () => {},
      })
    );
    assert.match(failedHtml, /data-testid="artwork-unavailable-indicator"/);
    assert.match(failedHtml, /Artwork Unavailable/);
    assert.equal(failedHtml.includes('Main1.png'), false);

    // 3. When resolved recovery exists in client cache, normalizing poisoned artworkImage allows recovery src to render
    resetWikiImageClientCachesForTests();
    const cleanUnnormCard = { ...unnormalizedCard, artworkImage: '' };
    store.set(
      'bsdatabase_wiki_resolved_url_v2',
      JSON.stringify({
        [getCardLookupKey(cleanUnnormCard)]: {
          ok: true,
          url: 'https://static.wikia.nocookie.net/battle-spirits/images/26RSD11-011.png',
          proxyUrl: '/api/wiki/image?file=26RSD11-011.png&fallback=26RSD11-011',
          resolvedFile: '26RSD11-011.png',
          resolvedTitle: 'Flower Telling',
          e: Date.now() + 60_000,
        },
      })
    );
    const recoveredHtml = renderToStaticMarkup(
      React.createElement(CardDetailSheet, {
        card: unnormalizedCard,
        deckQty: 0,
        activeDeckName: 'Test Deck',
        activeDeckFormat: 'Eternal',
        onClose: () => {},
        onUpdateDeckQty: () => {},
      })
    );
    assert.match(recoveredHtml, /file=26RSD11-011\.png/);
    assert.equal(recoveredHtml.includes('Main1.png'), false);

    // 4. Valid primary and gallery artwork remain preserved
    const validCard = makeCard({
      id: 'bs09-x35',
      cardNumber: 'BS09-X35',
      name: 'Siegwurm Nova',
      artworkImage: '/api/wiki/image?file=BS09-X35.jpg',
      artworkVerified: true,
      artworkStatus: 'verified',
      galleryImages: [
        { url: '/api/wiki/image?file=BS09-X35.jpg', caption: 'Original Art' },
        { url: '/api/wiki/image?file=BS09-X35-Alt.jpg', caption: 'Parallel Art' },
      ],
    });
    const validDetailHtml = renderToStaticMarkup(
      React.createElement(CardDetailSheet, {
        card: validCard,
        deckQty: 0,
        activeDeckName: 'Test Deck',
        activeDeckFormat: 'Eternal',
        onClose: () => {},
        onUpdateDeckQty: () => {},
      })
    );
    assert.match(validDetailHtml, /file=BS09-X35\.jpg/);
    assert.match(validDetailHtml, /file=BS09-X35-Alt\.jpg/);
  } finally {
    resetWikiImageClientCachesForTests();
    (globalThis as { window?: unknown }).window = origWindow;
    (globalThis as { localStorage?: unknown }).localStorage = origLocalStorage;
  }
});

test('19. Standardized validators introduce zero false positives across public/cards.json', async () => {
  const fs = await import('node:fs');
  const { extractArtworkFileParam, isPlaceholderArtworkUrl } = await import(
    '../src/utils/cardCompletion.ts'
  );
  const raw = JSON.parse(fs.readFileSync(new URL('../public/cards.json', import.meta.url), 'utf8'));
  const cards: BattleSpiritsCard[] = Array.isArray(raw) ? raw : raw.cards || [];
  assert.ok(cards.length > 2000);

  const rejectedFiles = new Set<string>();
  for (const card of cards) {
    const urls = [card.artworkImage, ...(card.galleryImages || []).map((g) => g?.url)].filter(
      Boolean
    ) as string[];
    for (const u of urls) {
      const f = extractArtworkFileParam(u);
      if (
        f &&
        (!isCardArtworkFile(f) ||
          isNonCardWikiIcon(u) ||
          isPlaceholderArtworkUrl(u) ||
          isNonCardArtworkUrlOrFile(u))
      ) {
        rejectedFiles.add(f);
      }
    }
  }

  assert.deepEqual(
    Array.from(rejectedFiles).sort(),
    [],
    'Post-repair public/cards.json must contain zero disallowed UI/timing icons'
  );

  // Also confirm standardized validators reject known Wiki UI/timing icons directly
  for (const iconFile of ['Burst1.png', 'Main1.png', 'SoulBurst1.png', 'Six-color core.png']) {
    const proxyUrl = `/api/wiki/image?file=${encodeURIComponent(iconFile)}`;
    assert.equal(isCardArtworkFile(iconFile), false, `${iconFile} must fail isCardArtworkFile`);
    assert.equal(isNonCardWikiIcon(proxyUrl), true, `${iconFile} must match isNonCardWikiIcon`);
    assert.equal(
      isNonCardArtworkUrlOrFile(proxyUrl),
      true,
      `${iconFile} must match isNonCardArtworkUrlOrFile`
    );
  }
});

test('20. Prefixless CP01/CP02 filenames, gallery fallback URL extraction, preload failure isolation, and artwork broadcast work reliably', async () => {
  resetWikiImageClientCachesForTests();
  const serverLookup = await import('../server/wikiCardLookup.ts');
  const clientLookup = await import('../src/utils/wikiImageClient.ts');

  // Prefixless CP01/CP02 card numbers must allow matching set-prefixed files on both server and client
  assert.equal(serverLookup.doesFileCardNumberConflict('Bs45-cp01.jpg', 'CP01'), false);
  assert.equal(clientLookup.doesFileCardNumberConflict('Bs45-cp01.jpg', 'CP01'), false);
  assert.equal(serverLookup.doesFileCardNumberConflict('BS45-CP02.jpg', 'CP02'), false);
  assert.equal(clientLookup.doesFileCardNumberConflict('BS45-CP02.jpg', 'CP02'), false);
  // Real mismatch must still conflict
  assert.equal(serverLookup.doesFileCardNumberConflict('Bs45-cp01.jpg', 'CP02'), true);
  assert.equal(clientLookup.doesFileCardNumberConflict('Bs45-cp01.jpg', 'CP02'), true);

  // Gallery fallback extracts first valid non-icon, non-excluded artwork URL
  const galleryCard = makeCard({
    id: 'cp01-gallery',
    cardNumber: 'CP01',
    artworkImage: '/api/wiki/image?file=Broken_Art.png&fallback=CP01',
    galleryImages: [
      { url: '/api/wiki/image?file=Main1.png', caption: 'Icon' },
      { url: '/api/wiki/image?file=Bs45-cp01.jpg', caption: 'Campaign Art' },
    ],
  });
  const fallbackGallery = clientLookup.buildGalleryFallbackWikiImageUrl(galleryCard, [
    '/api/wiki/image?file=Broken_Art.png&fallback=CP01',
  ]);
  assert.ok(fallbackGallery);
  const parsedFallback = new URL(fallbackGallery, 'http://localhost');
  assert.equal(parsedFallback.pathname, '/api/wiki/image');
  assert.equal(parsedFallback.searchParams.get('file'), 'Bs45-cp01.jpg');
  assert.equal(parsedFallback.searchParams.get('fallback'), 'CP01');

  // Artwork resolution subscription delivers URL notifications to matching listeners
  const events: Array<{ cardId: string; url: string }> = [];
  const unsub = clientLookup.subscribeCardArtworkResolved((evt) => {
    events.push({ cardId: evt.cardId, url: evt.url });
  });
  clientLookup.notifyCardArtworkResolved(galleryCard, '/api/wiki/image?file=Bs45-cp01.jpg');
  unsub();
  assert.equal(events.length, 1);
  assert.equal(events[0].cardId, 'cp01-gallery');
  assert.equal(events[0].url, '/api/wiki/image?file=Bs45-cp01.jpg');

  // Speculative preload failure must NOT poison persistent image status cache
  const origImage = (globalThis as { Image?: unknown }).Image;
  try {
    (globalThis as { Image?: unknown }).Image = class MockFailingImage {
      decoding = '';
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_val: string) {
        queueMicrotask(() => this.onerror?.());
      }
    };
    const testPreloadSrc = '/api/wiki/image?file=Transient_Preload_Miss.png';
    const loaded = await clientLookup.preloadWikiImage(testPreloadSrc);
    assert.equal(loaded, false);
    assert.equal(
      clientLookup.getCachedWikiImageStatus(testPreloadSrc),
      null,
      'Transient preload failure must not mark URL as permanently errored in memoryStatusCache'
    );
  } finally {
    (globalThis as { Image?: unknown }).Image = origImage;
    resetWikiImageClientCachesForTests();
  }
});

test('21. Simultaneously mounted CardArtwork instances produce unique, safe radialGradient IDs and matching url(#...) refs', async () => {
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { CardArtwork } = await import('../src/components/CardArtwork.tsx');

  const cardA = makeCard({ id: 'bs77-bs77-001', cardNumber: 'BS77-001', name: 'Gyaivern' });
  const cardB = makeCard({ id: 'bs77-bs77-028', cardNumber: 'BS77-028', name: 'Vishnaga-Jyotisha' });

  const markup = renderToStaticMarkup(
    React.createElement(
      React.Fragment,
      null,
      React.createElement(CardArtwork, { card: cardA }),
      React.createElement(CardArtwork, { card: cardA }),
      React.createElement(CardArtwork, { card: cardB }),
      React.createElement(CardArtwork, { card: cardB })
    )
  );

  const definedIds = [...markup.matchAll(/<radialGradient[^>]*\sid="([^"]+)"/g)].map((m) => m[1]);
  const referencedIds = [...markup.matchAll(/fill="url\(#([^"]+)\)"/g)].map((m) => m[1]);

  assert.equal(definedIds.length, 4, 'Expected 4 radialGradient definitions for 4 mounted CardArtwork instances');
  assert.equal(referencedIds.length, 4, 'Expected 4 url(#...) fill references');
  assert.equal(new Set(definedIds).size, 4, `Duplicate SVG gradient IDs found: ${definedIds.join(', ')}`);

  for (const id of definedIds) {
    assert.match(id, /^glow-[a-zA-Z0-9_-]+$/, `SVG gradient ID "${id}" must be URL/CSS-safe`);
  }
  assert.deepEqual(referencedIds, definedIds, 'Each rect fill="url(#...)" must reference its own mounted gradient ID');
});

test('22. Failed ManualWikiMapping lookups respect bounded 5-minute cooldown and retry after expiry', async () => {
  resetWikiImageClientCachesForTests();
  const React = (await import('react')).default;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { CardArtwork } = await import('../src/components/CardArtwork.tsx');
  const { shouldPrefetchCardArtwork } = await import('../src/hooks/useWikiImagePrefetch.ts');

  const origFetch = globalThis.fetch;
  const origDateNow = Date.now;
  let nowMs = 1_700_000_000_000;
  Date.now = () => nowMs;

  let fetchCount = 0;
  let nowAvailable = false;

  globalThis.fetch = (async () => {
    fetchCount++;
    if (!nowAvailable) {
      return new Response(
        JSON.stringify({
          ok: false,
          wikiUrl: null,
          failureReason: 'Mapped file temporarily missing (404)',
          needsManualMapping: false,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response(
      JSON.stringify({
        ok: true,
        wikiUrl: 'https://static.wikia.nocookie.net/battle-spirits/images/Set_arrow.png',
        proxyUrl: '/api/wiki/image?file=Set+arrow.png&fallback=BS45-096',
        resolvedFile: 'Set arrow.png',
        resolvedTitle: 'Setnakt Arrow',
        stage: 'stage0:manual-mapping',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  }) as typeof fetch;

  try {
    const manualCard = makeCard({
      id: 'bs45-bs45-096',
      cardNumber: 'BS45-096',
      setCode: 'BS45',
      name: 'Setnakt Arrow',
      wikiTitle: 'Setnakt Arrow',
      artworkImage: '/api/wiki/image?file=Set+arrow.png&fallback=BS45-096',
      artworkStatus: 'verified',
      artworkVerified: true,
    });
    assert.ok(getManualWikiMapping(manualCard), 'BS45-096 must have a ManualWikiMapping entry');
    assert.equal(shouldPrefetchCardArtwork(manualCard), true, 'Healthy manual card is eligible for prefetch');

    // First failed lookup records bounded 5-minute session cooldown
    const first = await resolveCardArtworkFast(manualCard);
    assert.equal(first.ok, false);
    assert.equal(fetchCount, 1);
    assert.equal(isCardSessionLookupFailed(manualCard), true);
    assert.equal(shouldPrefetchCardArtwork(manualCard), false, 'Failed manual card must skip prefetch during cooldown');

    // CardArtwork renders Artwork Unavailable indicator during cooldown without bypassing failure state
    const htmlDuringCooldown = renderToStaticMarkup(React.createElement(CardArtwork, { card: manualCard }));
    assert.match(htmlDuringCooldown, /data-testid="artwork-unavailable-indicator"/);
    assert.match(htmlDuringCooldown, /Artwork Unavailable/);

    // Retry within 4m59s is suppressed by cooldown
    nowMs += 4 * 60 * 1000 + 59 * 1000;
    const suppressed = await resolveCardArtworkFast(manualCard);
    assert.equal(suppressed.ok, false);
    assert.equal(suppressed.fromCache, true);
    assert.equal(fetchCount, 1);

    // After 5m01s cooldown expires, legitimate retry executes and succeeds
    nowMs += 2000;
    nowAvailable = true;
    assert.equal(isCardSessionLookupFailed(manualCard), false, 'Manual mapping cooldown must expire after 5 minutes');
    assert.equal(shouldPrefetchCardArtwork(manualCard), true, 'Expired manual card becomes eligible again');
    const recovered = await resolveCardArtworkFast(manualCard);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.resolvedFile, 'Set arrow.png');
    assert.equal(fetchCount, 2);
  } finally {
    Date.now = origDateNow;
    globalThis.fetch = origFetch;
    resetWikiImageClientCachesForTests();
  }
});

test('23. Prefetch gating skips unavailable/broken cards and defers uncached missing cards until visible', async () => {
  resetWikiImageClientCachesForTests();
  const { shouldPrefetchCardArtwork } = await import('../src/hooks/useWikiImagePrefetch.ts');
  const { markCardSessionLookupFailed } = await import('../src/utils/wikiImageClient.ts');

  const verifiedCard = makeCard({ id: 'pref-ver', cardNumber: 'BS01-001', artworkStatus: 'verified', artworkVerified: true });
  const unavailableCard = makeCard({ id: 'pref-unavail', cardNumber: 'RP26-06', artworkStatus: 'unavailable', artworkVerified: false });
  const brokenCard = makeCard({ id: 'pref-broken', cardNumber: 'ZZ01-001', artworkStatus: 'broken', artworkVerified: false });
  const missingCard = makeCard({ id: 'pref-missing', cardNumber: '26RCB02-001', artworkStatus: 'missing', artworkVerified: false });
  const cachedMissingCard = makeCard({ id: 'pref-missing-cached', cardNumber: '26RCB02-004', name: 'Cached Missing Card', wikiTitle: 'Cached Missing Card', artworkStatus: 'missing', artworkVerified: false });

  assert.equal(shouldPrefetchCardArtwork(verifiedCard), true);
  assert.equal(shouldPrefetchCardArtwork(unavailableCard), false);
  assert.equal(shouldPrefetchCardArtwork(brokenCard), false);
  assert.equal(shouldPrefetchCardArtwork(missingCard), false, 'Uncached missing card must defer lookup until visible');

  // When a missing-status card resolves and is cached, prefetch may warm it safely
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        ok: true,
        wikiUrl: 'https://static.wikia.nocookie.net/battle-spirits/images/26RCB02-004.png',
        proxyUrl: '/api/wiki/image?file=26RCB02-004.png&fallback=26RCB02-004',
        resolvedFile: '26RCB02-004.png',
        resolvedTitle: 'Cached Missing Card',
        stage: 'stage2:card-number-file',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )) as typeof fetch;

  try {
    const resolved = await resolveCardArtworkFast(cachedMissingCard);
    assert.equal(resolved.ok, true);
    assert.equal(shouldPrefetchCardArtwork(cachedMissingCard), true, 'Missing card with cached resolved URL can be warmed');

    // Session failure cooldown blocks prefetch even for verified cards
    markCardSessionLookupFailed(verifiedCard, 'Simulated failure');
    assert.equal(shouldPrefetchCardArtwork(verifiedCard), false);
  } finally {
    globalThis.fetch = origFetch;
    resetWikiImageClientCachesForTests();
  }
});

test('24. CardTable blockRawImage guards reject 26RCB02-023/020 collisions, Side-B mismatches, and generic-photo mismatches while falling through to valid files', async () => {
  clearWikiImageCachesForTests();
  let mockCalls = 0;

  const mockWikiFetch = async (input: string) => {
    mockCalls++;
    const u = new URL(String(input));
    const prop = u.searchParams.get('prop') || '';
    const titles = u.searchParams.get('titles') || '';

    if (prop.includes('revisions')) {
      if (titles.includes('Kamiya Shion')) {
        return new Response(
          JSON.stringify({
            query: {
              pages: {
                '26227': {
                  title: '［Starlight Academy Uniform］Kamiya Shion',
                  revisions: [
                    {
                      slots: {
                        main: {
                          '*': `{{CardTable3\n|name=［Starlight Academy Uniform］Kamiya Shion\n|cardnum=26RCB02-023\n|image=26RCB02-020.png\n}}`,
                        },
                      },
                    },
                  ],
                  images: [{ title: 'File:26RCB02-020.png' }],
                },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (titles.includes('Kitaouji Sakura')) {
        return new Response(
          JSON.stringify({
            query: {
              pages: {
                '67479': {
                  title: '［Starlight Academy Uniform］Kitaouji Sakura',
                  revisions: [
                    {
                      slots: {
                        main: {
                          '*': `{{CardTable3\n|name=［Starlight Academy Uniform］Kitaouji Sakura\n|cardnum=26RCB02-020\n|image=SD50-005.jpg\n}}`,
                        },
                      },
                    },
                  ],
                  images: [{ title: 'File:SD50-005.jpg' }],
                },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (titles.includes('Generic Photo Collision')) {
        return new Response(
          JSON.stringify({
            query: {
              pages: {
                '80001': {
                  title: 'Generic Photo Collision',
                  revisions: [
                    {
                      slots: {
                        main: {
                          '*': `{{CardTable3\n|name=Generic Photo Collision\n|cardnum=26RCB02-023\n|image=IMG-1234-26RCB02-020.png\n}}`,
                        },
                      },
                    },
                  ],
                  images: [{ title: 'File:IMG-1234-26RCB02-020.png' }],
                },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (titles.includes('Generic Photo Valid')) {
        return new Response(
          JSON.stringify({
            query: {
              pages: {
                '80002': {
                  title: 'Generic Photo Valid',
                  revisions: [
                    {
                      slots: {
                        main: {
                          '*': `{{CardTable3\n|name=Generic Photo Valid\n|cardnum=ZZ01-010\n|image=IMG_1234.PNG\n}}`,
                        },
                      },
                    },
                  ],
                  images: [{ title: 'File:IMG_1234.PNG' }],
                },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      if (titles.includes('SideB Mismatch Card')) {
        return new Response(
          JSON.stringify({
            query: {
              pages: {
                '80003': {
                  title: 'SideB Mismatch Card',
                  revisions: [
                    {
                      slots: {
                        main: {
                          '*': `{{CardTable3\n|name=SideB Mismatch Card\n|cardnum=BS58-010(B)\n|bimage=BS58-099(B).png\n}}`,
                        },
                      },
                    },
                  ],
                  images: [{ title: 'File:BS58-099(B).png' }, { title: 'File:BS58-010_b.png' }],
                },
              },
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ query: { pages: {} } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    if (prop.includes('imageinfo')) {
      const pages: Record<string, unknown> = {};
      const allMockFiles = [
        '26RCB02-020.png',
        '26RCB02-023.png',
        'SD50-005.jpg',
        'IMG-1234-26RCB02-020.png',
        'IMG_1234.PNG',
        'BS58-099(B).png',
        'BS58-010_b.png',
      ];
      const requested = titles.split('|').map((t) => t.replace(/^File:/i, '').trim());
      let idx = 1;
      for (const req of requested) {
        const hit = allMockFiles.find((f) => f.toLowerCase() === req.toLowerCase());
        if (hit) {
          pages[String(idx++)] = {
            title: `File:${hit}`,
            imageinfo: [{ url: `https://static.wikia.nocookie.net/battle-spirits/images/${encodeURIComponent(hit)}` }],
          };
        }
      }
      return new Response(JSON.stringify({ query: { pages } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }

    return new Response(JSON.stringify({ query: { pages: {}, search: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    await runWithWikiTransportForTests(
      { customFetchFn: mockWikiFetch, dnsLookupFn: TEST_PUBLIC_DNS_LOOKUP },
      async () => {
        // 1. 26RCB02-023 rejects 26RCB02-020.png in CardTable and falls through to 26RCB02-023.png
        const shion = await resolveCardArtworkWithTrace({
          id: '26rcb02-26rcb02-023',
          cardNumber: '26RCB02-023',
          name: '［Starlight Academy Uniform］Kamiya Shion',
          wikiTitle: '［Starlight Academy Uniform］Kamiya Shion',
          stage: 'all',
        });
        assert.equal(shion.ok, true);
        assert.equal(shion.resolvedFile, '26RCB02-023.png');
        assert.equal(shion.stage, 'stage2:card-number-file');

        // 2. 26RCB02-020 rejects SD50-005.jpg in CardTable and falls through to 26RCB02-020.png
        const sakura = await resolveCardArtworkWithTrace({
          id: '26rcb02-26rcb02-020',
          cardNumber: '26RCB02-020',
          name: '［Starlight Academy Uniform］Kitaouji Sakura',
          wikiTitle: '［Starlight Academy Uniform］Kitaouji Sakura',
          stage: 'all',
        });
        assert.equal(sakura.ok, true);
        assert.equal(sakura.resolvedFile, '26RCB02-020.png');
        assert.equal(sakura.stage, 'stage2:card-number-file');

        // 13. Side-B CardTable bimage mismatch rejects BS58-099(B).png and resolves BS58-010_b.png
        const sideB = await resolveCardArtworkWithTrace({
          id: 'bs58-bs58-010-b',
          cardNumber: 'BS58-010(B)',
          name: 'SideB Mismatch Card',
          wikiTitle: 'SideB Mismatch Card',
          stage: 'all',
        });
        assert.equal(sideB.ok, true);
        assert.equal(sideB.resolvedFile, 'BS58-010_b.png');

        // 14. Generic-photo fallback rejects conflicting embedded code IMG-1234-26RCB02-020.png
        const genericBad = await resolveCardArtworkWithTrace({
          id: 'generic-collision-26rcb02-023',
          cardNumber: '26RCB02-023',
          name: 'Generic Photo Collision',
          wikiTitle: 'Generic Photo Collision',
          stage: 'all',
        });
        assert.equal(genericBad.ok, true);
        assert.equal(genericBad.resolvedFile, '26RCB02-023.png');
        assert.equal(genericBad.stage, 'stage2:card-number-file');

        // 6. Unidentifiable generic photo IMG_1234.PNG retains safe fallback behavior
        const genericOk = await resolveCardArtworkWithTrace({
          id: 'generic-valid-zz01-010',
          cardNumber: 'ZZ01-010',
          name: 'Generic Photo Valid',
          wikiTitle: 'Generic Photo Valid',
          stage: 'all',
        });
        assert.equal(genericOk.ok, true);
        assert.equal(genericOk.resolvedFile, 'IMG_1234.PNG');
      }
    );
    assert.ok(mockCalls > 0, 'Test 24 must run entirely through mock transport');
  } finally {
    clearWikiImageCachesForTests();
  }
});

test('25. stage1:direct-file rejects conflicting filenames even without name/wikiTitle/jpName while preserving reprints and manual overrides', async () => {
  clearWikiImageCachesForTests();
  let mockCalls = 0;
  const existingFiles = new Set([
    '26RCB02-020.png',
    '26RCB02-023.png',
    'wildpower2.jpg',
    'Wildpower1.webp',
    'BS01-133.jpg',
    'BSC22-131.jpg',
    'BS09-X35-Alt.jpg',
    'Set arrow.png',
    'BS43-RV X05-BSC36.png',
  ]);

  const mockWikiFetch = async (input: string) => {
    mockCalls++;
    const u = new URL(String(input));
    const prop = u.searchParams.get('prop') || '';
    const titles = u.searchParams.get('titles') || '';
    if (prop.includes('imageinfo')) {
      const pages: Record<string, unknown> = {};
      let idx = 1;
      for (const rawTitle of titles.split('|')) {
        const clean = rawTitle.replace(/^File:/i, '').trim();
        for (const f of existingFiles) {
          if (f.toLowerCase() === clean.toLowerCase()) {
            pages[String(idx++)] = {
              title: `File:${f}`,
              imageinfo: [{ url: `https://static.wikia.nocookie.net/battle-spirits/images/${encodeURIComponent(f)}` }],
            };
            break;
          }
        }
      }
      return new Response(JSON.stringify({ query: { pages } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ query: { pages: {}, search: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    await runWithWikiTransportForTests(
      { customFetchFn: mockWikiFetch, dnsLookupFn: TEST_PUBLIC_DNS_LOOKUP },
      async () => {
        // 7. No name/wikiTitle/jpName: conflicting 26RCB02-020.png MUST NOT bypass stage1:direct-file
        const noAltIdentity = await resolveCardArtworkWithTrace({
          cardNumber: '26RCB02-023',
          fileName: '26RCB02-020.png',
          stage: 'all',
        });
        assert.equal(noAltIdentity.stagesAttempted.includes('stage1:direct-file'), false);
        assert.equal(noAltIdentity.ok, true);
        assert.equal(noAltIdentity.resolvedFile, '26RCB02-023.png');
        assert.equal(noAltIdentity.stage, 'stage2:card-number-file');

        // 3. Matching card-number file accepted on stage1:direct-file
        const matchingDirect = await resolveCardArtworkWithTrace({
          cardNumber: '26RCB02-023',
          fileName: '26RCB02-023.png',
          stage: 'all',
        });
        assert.equal(matchingDirect.ok, true);
        assert.equal(matchingDirect.resolvedFile, '26RCB02-023.png');
        assert.equal(matchingDirect.stage, 'stage1:direct-file');

        // 4. Valid alternate-art suffix accepted
        const altArt = await resolveCardArtworkWithTrace({
          cardNumber: 'BS09-X35',
          fileName: 'BS09-X35-Alt.jpg',
          stage: 'all',
        });
        assert.equal(altArt.ok, true);
        assert.equal(altArt.resolvedFile, 'BS09-X35-Alt.jpg');
        assert.equal(altArt.stage, 'stage1:direct-file');

        // 5. BS01-133 / BSC22-131 unnumbered shared reprint filenames preserved; cross-numbered direct file rejected
        const bs01Reprint = await resolveCardArtworkWithTrace({
          cardNumber: 'BS01-133',
          fileName: 'wildpower2.jpg',
          stage: 'all',
        });
        assert.equal(bs01Reprint.ok, true);
        assert.equal(bs01Reprint.resolvedFile, 'wildpower2.jpg');
        assert.equal(bs01Reprint.stage, 'stage1:direct-file');

        const bsc22Reprint = await resolveCardArtworkWithTrace({
          cardNumber: 'BSC22-131',
          fileName: 'wildpower2.jpg',
          stage: 'all',
        });
        assert.equal(bsc22Reprint.ok, true);
        assert.equal(bsc22Reprint.resolvedFile, 'wildpower2.jpg');
        assert.equal(bsc22Reprint.stage, 'stage1:direct-file');

        const bs01OrigArt = await resolveCardArtworkWithTrace({
          cardNumber: 'BS01-133',
          fileName: 'Wildpower1.webp',
          stage: 'all',
        });
        assert.equal(bs01OrigArt.ok, true);
        assert.equal(bs01OrigArt.resolvedFile, 'Wildpower1.webp');
        assert.equal(bs01OrigArt.stage, 'stage1:direct-file');

        const crossNumNoAlt = await resolveCardArtworkWithTrace({
          cardNumber: 'BSC22-131',
          fileName: 'BS01-133.jpg',
          stage: 'all',
        });
        assert.equal(crossNumNoAlt.stagesAttempted.includes('stage1:direct-file'), false);
        assert.equal(crossNumNoAlt.ok, true);
        assert.equal(crossNumNoAlt.resolvedFile, 'BSC22-131.jpg');

        // 17. Verified ManualWikiMapping overrides retain stage0 precedence
        const manualSetArrow = await resolveCardArtworkWithTrace({
          id: 'bs45-bs45-096',
          cardNumber: 'BS45-096',
          name: 'Setnakt Arrow',
          stage: 'all',
        });
        assert.equal(manualSetArrow.ok, true);
        assert.equal(manualSetArrow.stage, 'stage0:manual-mapping');
        assert.equal(manualSetArrow.resolvedFile, 'Set arrow.png');

        const manualRagna = await resolveCardArtworkWithTrace({
          id: 'bs43-rvx05',
          cardNumber: 'BS43-RVX05',
          name: 'The DoomKnightLord Ragna-Rock (Revival)',
          isRevival: true,
          stage: 'all',
        });
        assert.equal(manualRagna.ok, true);
        assert.equal(manualRagna.stage, 'stage0:manual-mapping');
        assert.equal(manualRagna.resolvedFile, 'BS43-RV X05-BSC36.png');
      }
    );
    assert.ok(mockCalls > 0, 'Test 25 must run entirely through mock transport');
  } finally {
    clearWikiImageCachesForTests();
  }
});

test('26. Newly supported card-number prefixes (BSXX, BSX, SSD, GX, RPX) detect mismatches and matches identically on server and client', async () => {
  const serverLookup = await import('../server/wikiCardLookup.ts');
  const clientLookup = await import('../src/utils/wikiImageClient.ts');

  const mismatchedPairs: Array<[string, string, string]> = [
    ['BSXX01-01.png', 'BSXX01-02', 'BSXX'],
    ['BSX01-001.png', 'BSX01-002', 'BSX'],
    ['BSX01-001.png', 'BSXX01-001', 'BSXX vs BSX'],
    ['SSD06-015.png', 'SSD06-016', 'SSD'],
    ['SD06-016.png', 'SSD06-016', 'SD vs SSD'],
    ['GX19-RV001.png', 'GX19-RV002', 'GX'],
    ['RPX26-01.png', 'RPX26-02', 'RPX'],
    ['RP26-01.png', 'RPX26-01', 'RP vs RPX'],
  ];

  for (const [fileName, cardNum, label] of mismatchedPairs) {
    assert.equal(
      serverLookup.doesFileCardNumberConflict(fileName, cardNum),
      true,
      `server must reject ${label} mismatch (${fileName} vs ${cardNum})`
    );
    assert.equal(
      clientLookup.doesFileCardNumberConflict(fileName, cardNum),
      true,
      `client must reject ${label} mismatch (${fileName} vs ${cardNum})`
    );
  }

  const validPairs: Array<[string, string, string]> = [
    ['BSXX01-01.png', 'BSXX01-01', 'BSXX match'],
    ['BSX01-001.png', 'BSX01-001', 'BSX match'],
    ['SSD06-016.png', 'SSD06-016', 'SSD match'],
    ['GX19-RV001.png', 'GX19-RV001', 'GX match'],
    ['RPX26-01.png', 'RPX26-01', 'RPX match'],
    ['BSXX01-01_p1.png', 'BSXX01-01', 'BSXX alt-art suffix'],
    ['RPX26-01-Alt.jpg', 'RPX26-01', 'RPX alt-art suffix'],
    ['victorydraw2.jpg', 'GX19-RV001', 'unidentifiable GX filename'],
  ];

  for (const [fileName, cardNum, label] of validPairs) {
    assert.equal(
      serverLookup.doesFileCardNumberConflict(fileName, cardNum),
      false,
      `server must allow ${label} (${fileName} vs ${cardNum})`
    );
    assert.equal(
      clientLookup.doesFileCardNumberConflict(fileName, cardNum),
      false,
      `client must allow ${label} (${fileName} vs ${cardNum})`
    );
  }
});

test('27. Client v2 cache hydration performs targeted eviction on mismatched raw entry.url while preserving valid, reprint, and verified manual entries', async () => {
  resetWikiImageClientCachesForTests();
  const store = new Map<string, string>();
  const origWindow = (globalThis as { window?: unknown }).window;
  const origLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;

  (globalThis as { window?: unknown }).window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => {
      store.set(k, String(v));
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
  };

  try {
    const futureExpiry = Date.now() + 1000 * 60 * 60;
    const shionCard = makeCard({
      id: '26rcb02-26rcb02-023',
      cardNumber: '26RCB02-023',
      setCode: '26RCB02',
      name: 'Kamiya Shion',
      wikiTitle: 'Kamiya Shion',
      artworkImage: '',
    });
    const ssdCard = makeCard({
      id: 'sd18-ssd06-016',
      cardNumber: 'SSD06-016',
      setCode: 'SD18',
      name: 'Burst Wall',
      wikiTitle: 'Burst Wall',
      artworkImage: '',
    });
    const validCard = makeCard({
      id: '26rcb02-26rcb02-020',
      cardNumber: '26RCB02-020',
      setCode: '26RCB02',
      name: 'Kitaouji Sakura',
      wikiTitle: 'Kitaouji Sakura',
      artworkImage: '',
    });
    const reprintCard = makeCard({
      id: 'bsc22-bsc22-131-rv',
      cardNumber: 'BSC22-131',
      setCode: 'BSC22',
      name: 'Wild Power (Revival)',
      wikiTitle: 'Wild Power',
      isRevival: true,
      artworkImage: '',
    });
    const manualRagna = makeCard({
      id: 'bs43-rvx05',
      cardNumber: 'BS43-RVX05',
      setCode: 'BS43',
      name: 'The DoomKnightLord Ragna-Rock (Revival)',
      wikiTitle: 'The DoomKnightLord Ragna-Rock',
      isRevival: true,
      artworkImage: '',
    });
    const manualPoisoned = makeCard({
      id: 'bs45-bs45-096',
      cardNumber: 'BS45-096',
      setCode: 'BS45',
      name: 'Setnakt Arrow',
      wikiTitle: 'Setnakt Arrow',
      artworkImage: '',
    });

    store.set(
      'bsdatabase_wiki_resolved_url_v2',
      JSON.stringify({
        // 15. Raw CDN entry.url mismatch with null resolvedFile & fallback-only proxyUrl -> MUST evict
        [getCardLookupKey(shionCard)]: {
          ok: true,
          url: 'https://static.wikia.nocookie.net/battle-spirits/images/a/ab/26RCB02-020.png/revision/latest?cb=123',
          proxyUrl: '/api/wiki/image?fallback=26RCB02-023',
          resolvedFile: null,
          resolvedTitle: 'Kamiya Shion',
          e: futureExpiry,
        },
        // Raw entry.url SSD mismatch -> MUST evict
        [getCardLookupKey(ssdCard)]: {
          ok: true,
          url: 'https://static.wikia.nocookie.net/battle-spirits/images/s/ss/SD06-016.png/revision/latest',
          proxyUrl: '/api/wiki/image?fallback=SSD06-016',
          resolvedFile: null,
          resolvedTitle: 'Burst Wall',
          e: futureExpiry,
        },
        // Manual card poisoned with WRONG unrelated card-number file -> MUST evict
        [getCardLookupKey(manualPoisoned)]: {
          ok: true,
          url: 'https://static.wikia.nocookie.net/battle-spirits/images/x/xx/26RCB02-020.png',
          proxyUrl: '/api/wiki/image?fallback=BS45-096',
          resolvedFile: null,
          resolvedTitle: 'Setnakt Arrow',
          e: futureExpiry,
        },
        // 16. Valid entry -> MUST stay preserved
        [getCardLookupKey(validCard)]: {
          ok: true,
          url: 'https://static.wikia.nocookie.net/battle-spirits/images/b/bc/26RCB02-020.png/revision/latest',
          proxyUrl: '/api/wiki/image?file=26RCB02-020.png&fallback=26RCB02-020',
          resolvedFile: '26RCB02-020.png',
          resolvedTitle: 'Kitaouji Sakura',
          e: futureExpiry,
        },
        // 5/16. Unnumbered shared reprint -> MUST stay preserved
        [getCardLookupKey(reprintCard)]: {
          ok: true,
          url: 'https://static.wikia.nocookie.net/battle-spirits/images/w/wp/wildpower2.jpg',
          proxyUrl: '/api/wiki/image?file=wildpower2.jpg&fallback=BSC22-131',
          resolvedFile: 'wildpower2.jpg',
          resolvedTitle: 'Wild Power',
          e: futureExpiry,
        },
        // 17. Verified manual override with Wiki underscore CDN URL -> MUST stay preserved
        [getCardLookupKey(manualRagna)]: {
          ok: true,
          url: 'https://static.wikia.nocookie.net/battle-spirits/images/r/rr/BS43-RV_X05-BSC36.png/revision/latest',
          proxyUrl: '/api/wiki/image?file=BS43-RV+X05-BSC36.png&fallback=BS43-RVX05',
          resolvedFile: 'BS43-RV X05-BSC36.png',
          resolvedTitle: 'The DoomKnightLord Ragna-Rock',
          e: futureExpiry,
        },
      })
    );

    resetWikiImageClientCachesForTests();

    assert.equal(getCachedResolvedCardUrl(shionCard), null, 'Raw mismatched 26RCB02-020.png URL must be evicted for 26RCB02-023');
    assert.equal(getCachedResolvedCardUrl(ssdCard), null, 'Raw mismatched SD06-016.png URL must be evicted for SSD06-016');
    assert.equal(getCachedResolvedCardUrl(manualPoisoned), null, 'Wrong card-number URL on manual card must still be evicted');
    assert.equal(
      getCachedResolvedCardUrl(validCard),
      '/api/wiki/image?file=26RCB02-020.png&fallback=26RCB02-020',
      'Valid 26RCB02-020 cached URL must remain usable'
    );
    assert.equal(
      getCachedResolvedCardUrl(reprintCard),
      '/api/wiki/image?file=wildpower2.jpg&fallback=BSC22-131',
      'Valid unnumbered reprint cached URL must remain usable'
    );
    assert.equal(
      getCachedResolvedCardUrl(manualRagna),
      '/api/wiki/image?file=BS43-RV+X05-BSC36.png&fallback=BS43-RVX05',
      'Verified manual mapping cached URL must remain usable'
    );
    // Storage key remains v2 (no global v3 wipe)
    assert.ok(store.has('bsdatabase_wiki_resolved_url_v2'));
    assert.equal(store.has('bsdatabase_wiki_resolved_url_v3'), false);
  } finally {
    resetWikiImageClientCachesForTests();
    (globalThis as { window?: unknown }).window = origWindow;
    (globalThis as { localStorage?: unknown }).localStorage = origLocalStorage;
  }
});

test('28. Transport isolation intercepts direct-file and CardTable lookups without hitting external hosts', async () => {
  clearWikiImageCachesForTests();
  const seenHosts: string[] = [];
  const mockWikiFetch = async (input: string) => {
    const u = new URL(String(input));
    seenHosts.push(u.hostname);
    return new Response(JSON.stringify({ query: { pages: {}, search: [] } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    const trace = await runWithWikiTransportForTests(
      { customFetchFn: mockWikiFetch, dnsLookupFn: TEST_PUBLIC_DNS_LOOKUP },
      () =>
        resolveCardArtworkWithTrace({
          cardNumber: 'RPX26-01',
          fileName: 'RPX26-02.png',
          stage: 'all',
        })
    );
    assert.ok(seenHosts.length > 0, 'Mock transport must record intercepted lookup requests');
    assert.equal(trace.stagesAttempted.includes('stage1:direct-file'), false);
    assert.equal(trace.ok, false);
  } finally {
    clearWikiImageCachesForTests();
  }
});




