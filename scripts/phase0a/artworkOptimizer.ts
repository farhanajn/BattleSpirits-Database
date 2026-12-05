import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BattleSpiritsCard } from '../../src/types/card.ts';
import { isPlaceholderArtworkUrl } from '../../src/utils/cardCompletion.ts';
import { fetchWikiImageBytes } from '../../server/wikiService.ts';
import type {
  ArtworkManifest,
  ArtworkManifestEntry,
  ArtworkSourceUsage,
  FailedArtworkSource,
} from './types.ts';

const execFileAsync = promisify(execFile);

interface UrlFetchCacheRecord {
  sourceUrl: string;
  ok: boolean;
  rawRelPath?: string;
  originalMime?: string;
  originalBytes?: number;
  contentSha256?: string;
  reason?: string;
  fetchedAt: string;
}

interface AssetOptimizeCacheRecord {
  contentSha256: string;
  originalMime: string;
  originalBytes: number;
  originalWidth: number;
  originalHeight: number;
  hasAlpha: boolean;
  thumbRelPath: string;
  thumbSha256: string;
  thumbBytes: number;
  thumbWidth: number;
  thumbHeight: number;
  thumbHasAlpha: boolean;
  fullRelPath: string;
  fullSha256: string;
  fullBytes: number;
  fullWidth: number;
  fullHeight: number;
  fullHasAlpha: boolean;
}

export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  return hash.digest('hex');
}

function parseWikiProxyCriteria(sourceUrl: string): {
  id?: string;
  fileName?: string;
  cardNumber?: string;
  wikiTitle?: string;
  name?: string;
  jpName?: string;
  setCode?: string;
  isRevival?: boolean;
} | null {
  try {
    const u = sourceUrl.startsWith('http')
      ? new URL(sourceUrl)
      : new URL(sourceUrl, 'https://bsdatabase.ai.studio');
    if (!u.pathname.includes('/api/wiki/image')) return null;
    const qp = u.searchParams;
    const rv = qp.get('rv');
    const isRev = qp.get('isRevival');
    return {
      id: qp.get('id')?.trim() || undefined,
      fileName: qp.get('file')?.trim() || undefined,
      cardNumber: qp.get('fallback')?.trim() || undefined,
      wikiTitle: qp.get('title')?.trim() || undefined,
      name: qp.get('name')?.trim() || undefined,
      jpName: (qp.get('jp') || qp.get('jpName'))?.trim() || undefined,
      setCode: (qp.get('set') || qp.get('setCode'))?.trim() || undefined,
      isRevival:
        rv === '1' || rv === 'true' || isRev === 'true' ? true : undefined,
    };
  } catch {
    return null;
  }
}

async function fetchOriginalArtworkBytes(
  sourceUrl: string,
  rootDir: string,
  hintCard?: ArtworkSourceUsage
): Promise<{ buffer: Buffer; mime: string } | { error: string }> {
  const trimmed = sourceUrl.trim();
  if (!trimmed || isPlaceholderArtworkUrl(trimmed)) {
    return { error: 'empty_or_placeholder_url' };
  }

  // Local static public asset (read-only)
  if (trimmed.startsWith('/images/') || trimmed.startsWith('images/')) {
    const cleanRel = trimmed.replace(/^\/+/, '');
    const candidate = path.resolve(rootDir, 'public', cleanRel);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      const buf = fs.readFileSync(candidate);
      const ext = path.extname(candidate).toLowerCase();
      const mime =
        ext === '.webp'
          ? 'image/webp'
          : ext === '.png'
          ? 'image/png'
          : 'image/jpeg';
      return { buffer: buf, mime };
    }
  }

  // /api/wiki/image proxy specification -> use server wikiService directly
  const proxyCriteria = parseWikiProxyCriteria(trimmed);
  if (proxyCriteria) {
    try {
      const res = await fetchWikiImageBytes({
        ...proxyCriteria,
        id: proxyCriteria.id || hintCard?.cardId,
        cardNumber: proxyCriteria.cardNumber || hintCard?.cardNumber,
        name: proxyCriteria.name || hintCard?.cardName,
        setCode: proxyCriteria.setCode || hintCard?.setCode,
      });
      if (!res || !res.buffer || res.buffer.length === 0) {
        return { error: 'wiki_image_not_found_or_empty' };
      }
      return { buffer: res.buffer, mime: res.contentType || 'image/webp' };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  // Direct http(s) URL
  if (/^https?:\/\//i.test(trimmed)) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 15000);
        const res = await fetch(trimmed, {
          headers: {
            'User-Agent': 'BattleSpiritsDB-Phase0A/1.0',
            Referer: 'https://battle-spirits.fandom.com/',
          },
          signal: ctrl.signal,
        });
        clearTimeout(timer);
        if (!res.ok) {
          if ((res.status === 429 || res.status >= 500) && attempt < 2) {
            await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
            continue;
          }
          return { error: `http_${res.status}` };
        }
        const ct = (res.headers.get('content-type') || 'image/jpeg')
          .split(';')[0]
          .trim()
          .toLowerCase();
        if (ct && !ct.startsWith('image/')) {
          return { error: `non_image_content_type_${ct}` };
        }
        const ab = await res.arrayBuffer();
        if (!ab || ab.byteLength === 0) {
          return { error: 'empty_response_body' };
        }
        return { buffer: Buffer.from(ab), mime: ct || 'image/jpeg' };
      } catch (err) {
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 400 * 2 ** attempt));
          continue;
        }
        return { error: err instanceof Error ? err.message : String(err) };
      }
    }
  }

  return { error: `unsupported_artwork_url_scheme` };
}

async function identifyImage(filePath: string): Promise<{
  width: number;
  height: number;
  hasAlpha: boolean;
}> {
  const { stdout } = await execFileAsync('identify', [
    '-format',
    '%w %h %A',
    `${filePath}[0]`,
  ]);
  const parts = stdout.trim().split(/\s+/);
  const width = Number(parts[0]) || 0;
  const height = Number(parts[1]) || 0;
  const alphaToken = (parts[2] || '').toLowerCase();
  const hasAlpha = alphaToken === 'true' || alphaToken === 'blend' || alphaToken === 'undefined' ? alphaToken === 'true' || alphaToken === 'blend' : false;
  return { width, height, hasAlpha };
}

async function optimizeWebpPair(params: {
  rawFilePath: string;
  thumbOutPath: string;
  fullOutPath: string;
  thumbMaxWidth: number;
  thumbQuality: number;
  fullQuality: number;
}): Promise<{
  orig: { width: number; height: number; hasAlpha: boolean };
  thumb: { width: number; height: number; hasAlpha: boolean; bytes: number; sha256: string };
  full: { width: number; height: number; hasAlpha: boolean; bytes: number; sha256: string };
}> {
  fs.mkdirSync(path.dirname(params.thumbOutPath), { recursive: true });
  fs.mkdirSync(path.dirname(params.fullOutPath), { recursive: true });

  const orig = await identifyImage(params.rawFilePath);

  await execFileAsync('convert', [
    `${params.rawFilePath}[0]`,
    '-auto-orient',
    '-strip',
    '-resize',
    `${params.thumbMaxWidth}x>`,
    '-quality',
    String(params.thumbQuality),
    '-define',
    'webp:method=4',
    '-define',
    'webp:alpha-quality=90',
    params.thumbOutPath,
  ]);

  await execFileAsync('convert', [
    `${params.rawFilePath}[0]`,
    '-auto-orient',
    '-strip',
    '-quality',
    String(params.fullQuality),
    '-define',
    'webp:method=4',
    '-define',
    'webp:alpha-quality=95',
    params.fullOutPath,
  ]);

  const thumbMeta = await identifyImage(params.thumbOutPath);
  const fullMeta = await identifyImage(params.fullOutPath);
  const thumbBuf = fs.readFileSync(params.thumbOutPath);
  const fullBuf = fs.readFileSync(params.fullOutPath);

  return {
    orig,
    thumb: {
      ...thumbMeta,
      bytes: thumbBuf.length,
      sha256: sha256Buffer(thumbBuf),
    },
    full: {
      ...fullMeta,
      bytes: fullBuf.length,
      sha256: sha256Buffer(fullBuf),
    },
  };
}

export function collectCardArtworkUsages(cards: BattleSpiritsCard[]): {
  primaryUsages: ArtworkSourceUsage[];
  galleryOnlyUsages: ArtworkSourceUsage[];
  uniquePrimaryUrls: string[];
  uniqueGalleryOnlyUrls: string[];
} {
  const primaryUsages: ArtworkSourceUsage[] = [];
  const galleryOnlyUsages: ArtworkSourceUsage[] = [];
  const primaryUrlsSet = new Set<string>();
  const galleryUrlsAllSet = new Set<string>();

  for (const card of cards) {
    const primaryUrl = (card.artworkImage || '').trim();
    if (primaryUrl && !isPlaceholderArtworkUrl(primaryUrl)) {
      primaryUrlsSet.add(primaryUrl);
      primaryUsages.push({
        cardId: card.id,
        cardNumber: card.cardNumber,
        cardName: card.name,
        setCode: card.setCode,
        sourceUrl: primaryUrl,
        role: 'primary',
      });
    }

    if (Array.isArray(card.galleryImages)) {
      for (const g of card.galleryImages) {
        const gUrl = (g?.url || '').trim();
        if (!gUrl || isPlaceholderArtworkUrl(gUrl)) continue;
        if (gUrl === primaryUrl) continue;
        galleryUrlsAllSet.add(gUrl);
        galleryOnlyUsages.push({
          cardId: card.id,
          cardNumber: card.cardNumber,
          cardName: card.name,
          setCode: card.setCode,
          sourceUrl: gUrl,
          role: 'gallery',
        });
      }
    }
  }

  const uniqueGalleryOnlyUrls = Array.from(galleryUrlsAllSet).filter(
    (u) => !primaryUrlsSet.has(u)
  );

  return {
    primaryUsages,
    galleryOnlyUsages,
    uniquePrimaryUrls: Array.from(primaryUrlsSet),
    uniqueGalleryOnlyUrls,
  };
}

export async function buildArtworkInventoryAndOptimize(options: {
  rootDir: string;
  outputDir: string;
  cacheDir: string;
  version: string;
  cards: BattleSpiritsCard[];
  thumbMaxWidth: number;
  thumbQuality: number;
  fullQuality: number;
  concurrency: number;
  maxAssets?: number;
  skipDownload?: boolean;
  onProgress?: (done: number, total: number) => void;
}): Promise<ArtworkManifest> {
  const {
    primaryUsages,
    galleryOnlyUsages,
    uniquePrimaryUrls,
    uniqueGalleryOnlyUrls,
  } = collectCardArtworkUsages(options.cards);

  const usagesByUrl = new Map<string, ArtworkSourceUsage[]>();
  const isPrimaryUrl = new Set<string>(uniquePrimaryUrls);

  for (const u of [...primaryUsages, ...galleryOnlyUsages]) {
    const arr = usagesByUrl.get(u.sourceUrl);
    if (arr) arr.push(u);
    else usagesByUrl.set(u.sourceUrl, [u]);
  }

  // Deterministic order: all primary URLs first, then gallery-only URLs
  const allUniqueUrls = [...uniquePrimaryUrls, ...uniqueGalleryOnlyUrls];
  const targetUrls =
    typeof options.maxAssets === 'number' && options.maxAssets >= 0
      ? allUniqueUrls.slice(0, options.maxAssets)
      : allUniqueUrls;

  const urlCacheIndexPath = path.join(options.cacheDir, 'artwork-url-index.json');
  const assetOptIndexPath = path.join(options.cacheDir, 'artwork-asset-index.json');
  const rawCacheDir = path.join(options.cacheDir, 'raw-artwork');
  const outRoot = path.join(options.outputDir, 'artwork');

  fs.mkdirSync(rawCacheDir, { recursive: true });
  fs.mkdirSync(outRoot, { recursive: true });

  let urlCache: Record<string, UrlFetchCacheRecord> = {};
  if (fs.existsSync(urlCacheIndexPath)) {
    try {
      urlCache = JSON.parse(fs.readFileSync(urlCacheIndexPath, 'utf8'));
    } catch {
      urlCache = {};
    }
  }

  let assetOptCache: Record<string, AssetOptimizeCacheRecord> = {};
  if (fs.existsSync(assetOptIndexPath)) {
    try {
      assetOptCache = JSON.parse(fs.readFileSync(assetOptIndexPath, 'utf8'));
    } catch {
      assetOptCache = {};
    }
  }

  const failedSources: FailedArtworkSource[] = [];
  const urlToContentSha256: Record<string, string> = {};
  const assetGroups = new Map<
    string,
    {
      opt: AssetOptimizeCacheRecord;
      primaryCardIds: Set<string>;
      galleryOnlyCardIds: Set<string>;
      sourceUrls: Set<string>;
    }
  >();

  let processed = 0;
  let dirtyCounter = 0;

  const saveCaches = () => {
    fs.writeFileSync(urlCacheIndexPath, JSON.stringify(urlCache, null, 2), 'utf8');
    fs.writeFileSync(assetOptIndexPath, JSON.stringify(assetOptCache, null, 2), 'utf8');
  };

  if (!options.skipDownload && targetUrls.length > 0) {
    let cursor = 0;
    const workers = Math.max(1, Math.min(options.concurrency, targetUrls.length));

    const worker = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= targetUrls.length) break;
        const sourceUrl = targetUrls[idx];
        const urlUsages = usagesByUrl.get(sourceUrl) || [];
        const hintCard = urlUsages[0];
        const role: 'primary' | 'gallery' = isPrimaryUrl.has(sourceUrl)
          ? 'primary'
          : 'gallery';

        try {
          let urlRec = urlCache[sourceUrl];
          const cachedRawExists =
            urlRec?.ok &&
            urlRec.rawRelPath &&
            fs.existsSync(path.join(rawCacheDir, urlRec.rawRelPath));

          if (!cachedRawExists) {
            const fetched = await fetchOriginalArtworkBytes(
              sourceUrl,
              options.rootDir,
              hintCard
            );
            if ('error' in fetched) {
              urlRec = {
                sourceUrl,
                ok: false,
                reason: fetched.error,
                fetchedAt: new Date().toISOString(),
              };
              urlCache[sourceUrl] = urlRec;
              dirtyCounter++;
            } else {
              const contentSha256 = sha256Buffer(fetched.buffer);
              const urlHash = sha256Buffer(Buffer.from(sourceUrl));
              const ext =
                fetched.mime === 'image/webp'
                  ? 'webp'
                  : fetched.mime === 'image/png'
                  ? 'png'
                  : 'jpg';
              const rawRelPath = `${urlHash}.${ext}`;
              fs.writeFileSync(path.join(rawCacheDir, rawRelPath), fetched.buffer);
              urlRec = {
                sourceUrl,
                ok: true,
                rawRelPath,
                originalMime: fetched.mime,
                originalBytes: fetched.buffer.length,
                contentSha256,
                fetchedAt: new Date().toISOString(),
              };
              urlCache[sourceUrl] = urlRec;
              dirtyCounter++;
            }
          }

          if (!urlRec?.ok || !urlRec.contentSha256 || !urlRec.rawRelPath) {
            failedSources.push({
              sourceUrl,
              role,
              cardIds: Array.from(new Set(urlUsages.map((u) => u.cardId))),
              reason: urlRec?.reason || 'artwork_fetch_failed',
            });
          } else {
            const sha = urlRec.contentSha256;
            const rawFullPath = path.join(rawCacheDir, urlRec.rawRelPath);
            let optRec = assetOptCache[sha];

            const thumbAbs = optRec
              ? path.join(options.outputDir, optRec.thumbRelPath)
              : '';
            const fullAbs = optRec
              ? path.join(options.outputDir, optRec.fullRelPath)
              : '';

            if (
              !optRec ||
              !fs.existsSync(thumbAbs) ||
              !fs.existsSync(fullAbs)
            ) {
              const shard = sha.slice(0, 2);
              const thumbRelPath = `artwork/thumb/${shard}/${sha}.webp`;
              const fullRelPath = `artwork/full/${shard}/${sha}.webp`;
              const result = await optimizeWebpPair({
                rawFilePath: rawFullPath,
                thumbOutPath: path.join(options.outputDir, thumbRelPath),
                fullOutPath: path.join(options.outputDir, fullRelPath),
                thumbMaxWidth: options.thumbMaxWidth,
                thumbQuality: options.thumbQuality,
                fullQuality: options.fullQuality,
              });

              optRec = {
                contentSha256: sha,
                originalMime: urlRec.originalMime || 'image/webp',
                originalBytes: urlRec.originalBytes || fs.statSync(rawFullPath).size,
                originalWidth: result.orig.width,
                originalHeight: result.orig.height,
                hasAlpha: result.orig.hasAlpha,
                thumbRelPath,
                thumbSha256: result.thumb.sha256,
                thumbBytes: result.thumb.bytes,
                thumbWidth: result.thumb.width,
                thumbHeight: result.thumb.height,
                thumbHasAlpha: result.thumb.hasAlpha,
                fullRelPath,
                fullSha256: result.full.sha256,
                fullBytes: result.full.bytes,
                fullWidth: result.full.width,
                fullHeight: result.full.height,
                fullHasAlpha: result.full.hasAlpha,
              };
              assetOptCache[sha] = optRec;
              dirtyCounter++;
            }

            urlToContentSha256[sourceUrl] = sha;
            let group = assetGroups.get(sha);
            if (!group) {
              group = {
                opt: optRec,
                primaryCardIds: new Set<string>(),
                galleryOnlyCardIds: new Set<string>(),
                sourceUrls: new Set<string>(),
              };
              assetGroups.set(sha, group);
            }
            group.sourceUrls.add(sourceUrl);
            for (const u of urlUsages) {
              if (u.role === 'primary') group.primaryCardIds.add(u.cardId);
              else group.galleryOnlyCardIds.add(u.cardId);
            }
          }
        } catch (err) {
          failedSources.push({
            sourceUrl,
            role,
            cardIds: Array.from(new Set(urlUsages.map((u) => u.cardId))),
            reason: err instanceof Error ? err.message : String(err),
          });
        } finally {
          processed++;
          if (dirtyCounter >= 50) {
            dirtyCounter = 0;
            saveCaches();
          }
          if (options.onProgress && (processed % 50 === 0 || processed === targetUrls.length)) {
            options.onProgress(processed, targetUrls.length);
          }
        }
      }
    };

    await Promise.all(Array.from({ length: workers }, () => worker()));
    saveCaches();
  }

  const assets: ArtworkManifestEntry[] = [];
  let primaryEssentialAssetsCount = 0;
  let galleryOptionalOnlyAssetsCount = 0;
  let originalBytesTotal = 0;
  let thumbBytesTotal = 0;
  let fullBytesTotal = 0;
  let essentialPackThumbBytesTotal = 0;
  let essentialPackFullBytesTotal = 0;
  let optionalGalleryThumbBytesTotal = 0;
  let optionalGalleryFullBytesTotal = 0;

  for (const [sha, group] of assetGroups.entries()) {
    const hasPrimaryUsage = group.primaryCardIds.size > 0;
    const tier = hasPrimaryUsage ? 'primary_essential' : 'gallery_optional';
    if (hasPrimaryUsage) {
      primaryEssentialAssetsCount++;
      essentialPackThumbBytesTotal += group.opt.thumbBytes;
      essentialPackFullBytesTotal += group.opt.fullBytes;
    } else {
      galleryOptionalOnlyAssetsCount++;
      optionalGalleryThumbBytesTotal += group.opt.thumbBytes;
      optionalGalleryFullBytesTotal += group.opt.fullBytes;
    }
    originalBytesTotal += group.opt.originalBytes;
    thumbBytesTotal += group.opt.thumbBytes;
    fullBytesTotal += group.opt.fullBytes;

    assets.push({
      contentSha256: sha,
      tier,
      includedInDefaultEssentialPack: hasPrimaryUsage,
      originalMime: group.opt.originalMime,
      originalBytes: group.opt.originalBytes,
      originalWidth: group.opt.originalWidth,
      originalHeight: group.opt.originalHeight,
      hasAlpha: group.opt.hasAlpha,
      thumbRelPath: group.opt.thumbRelPath,
      thumbSha256: group.opt.thumbSha256,
      thumbBytes: group.opt.thumbBytes,
      thumbWidth: group.opt.thumbWidth,
      thumbHeight: group.opt.thumbHeight,
      thumbHasAlpha: group.opt.thumbHasAlpha,
      fullRelPath: group.opt.fullRelPath,
      fullSha256: group.opt.fullSha256,
      fullBytes: group.opt.fullBytes,
      fullWidth: group.opt.fullWidth,
      fullHeight: group.opt.fullHeight,
      fullHasAlpha: group.opt.fullHasAlpha,
      primaryCardIds: Array.from(group.primaryCardIds).sort(),
      galleryOnlyCardIds: Array.from(group.galleryOnlyCardIds).sort(),
      sourceUrls: Array.from(group.sourceUrls).sort(),
    });
  }

  assets.sort((a, b) => a.contentSha256.localeCompare(b.contentSha256));

  const successfulUrlCount = Object.keys(urlToContentSha256).length;
  const deduplicatedBySha256SavingsCount = Math.max(0, successfulUrlCount - assets.length);

  return {
    schemaVersion: 1,
    projectName: 'Battle Spirits Database',
    version: options.version,
    generatedAt: new Date().toISOString(),
    thumbnailSettings: {
      format: 'webp',
      maxWidth: options.thumbMaxWidth,
      quality: options.thumbQuality,
      preserveAspectRatio: true,
      preserveTransparency: true,
      deduplicationHash: 'sha256',
    },
    fullResolutionSettings: {
      format: 'webp',
      quality: options.fullQuality,
      preserveAspectRatio: true,
      preserveTransparency: true,
    },
    summary: {
      totalPrimaryUrlRefs: primaryUsages.length,
      uniquePrimaryUrls: uniquePrimaryUrls.length,
      totalGalleryOnlyUrlRefs: galleryOnlyUsages.length,
      uniqueGalleryOnlyUrls: uniqueGalleryOnlyUrls.length,
      uniqueContentAssets: assets.length,
      primaryEssentialAssetsCount,
      galleryOptionalOnlyAssetsCount,
      deduplicatedBySha256SavingsCount,
      failedOrMissingSourceUrlsCount: failedSources.length,
      originalBytesTotal,
      thumbBytesTotal,
      fullBytesTotal,
      essentialPackThumbBytesTotal,
      essentialPackFullBytesTotal,
      optionalGalleryThumbBytesTotal,
      optionalGalleryFullBytesTotal,
    },
    assets,
    urlToContentSha256,
    failedSources,
  };
}
