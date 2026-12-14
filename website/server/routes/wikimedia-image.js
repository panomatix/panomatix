// POST /api/v1/images/from-url {code, url}: the picture of a national code, taken from a Wikipedia or Wikimedia
// Commons link instead of a file. Accepted links:
//   https://fr.wikipedia.org/wiki/Fichier:France_road_sign_AB3a.svg      (file page, any language)
//   https://fr.wikipedia.org/wiki/Some_article#/media/Fichier:Foo.svg     (image viewer of an article)
//   https://commons.wikimedia.org/wiki/File:Foo.svg
//   https://upload.wikimedia.org/wikipedia/commons/a/ab/Foo.svg           (the file itself, or one of its thumbnails,
//                                                                          also on thumb.wikimedia.org)
// The file page is looked up with the MediaWiki API of the link's wiki (it also finds files kept on Commons),
// then the original file is downloaded from upload.wikimedia.org and goes through the same checks and
// compression as an upload. Only Wikimedia hosts are contacted.
import { now } from '../db.js';
import { readJson, send } from '../http.js';
import { mediaUrl, storeImage } from '../images.js';
import { ApiError, rateLimit, requireUser } from '../security.js';
import { FILE_HOSTS, SlowDown, download, pngRendering } from '../fetch-images.js';

const CODE_RE = /^[a-z]{2}(-[a-z0-9]{1,3})?:\S{1,300}$/;
const WIKI_HOST = /^([a-z0-9-]+\.)?(m\.)?(wikipedia\.org|wikimedia\.org)$/;
const UPLOAD = 'upload.wikimedia.org'; // the originals

/** A Wikimedia link -> {direct: url} for a file on upload.wikimedia.org, or {api, title} to look the file up. */
export function wikimediaFile(link) {
  let u;
  try { u = new URL(String(link).trim()); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (FILE_HOSTS.includes(u.host)) {
    // a thumbnail (/thumb/a/ab/Foo.svg/120px-Foo.svg.png) -> the original (/a/ab/Foo.svg)
    const m = /^\/wikipedia\/([a-z0-9-]+)\/(?:thumb\/)?([0-9a-f])\/([0-9a-f]{2})\/([^/]+)/i.exec(u.pathname);
    return m ? { direct: `https://${UPLOAD}/wikipedia/${m[1]}/${m[2]}/${m[3]}/${m[4]}` } : null;
  }
  if (!WIKI_HOST.test(u.host)) return null;
  const host = u.host.replace('.m.', '.');
  let title = null;
  const media = /#\/media\/(.+)$/.exec(u.hash);
  if (media) title = media[1];
  else if (u.pathname.startsWith('/wiki/')) title = u.pathname.slice('/wiki/'.length);
  else if (u.searchParams.get('title')) title = u.searchParams.get('title');
  if (!title) return null;
  try { title = decodeURIComponent(title); } catch { /* keep it as it is */ }
  title = title.replace(/_/g, ' ').trim();
  return title ? { api: `https://${host}/w/api.php`, title } : null;
}

/** The URL of the original file a file page shows (a 1920 px rendering when the original is too heavy). */
async function fileUrl({ api, title }, config) {
  const q = new URLSearchParams({ action: 'query', format: 'json', formatversion: '2', prop: 'imageinfo', iiprop: 'url|size|mime', iiurlwidth: '1920', titles: title, redirects: '1' });
  let res;
  try {
    res = await fetch(`${api}?${q}`, { headers: { 'User-Agent': `Panomatix/1.0 (+${config.publicUrl}; road sign pictures)`, Accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new ApiError(502, 'wikimedia_unreachable', 'Wikipedia cannot be reached right now. Try again later.');
  }
  if (res.status === 429 || res.status === 503) throw new ApiError(503, 'wikimedia_busy', 'Wikipedia asks to slow down: try again in a moment.');
  if (!res.ok) throw new ApiError(502, 'wikimedia_unreachable', `Wikipedia answered HTTP ${res.status}.`);
  const body = await res.json().catch(() => null);
  const info = body?.query?.pages?.[0]?.imageinfo?.[0];
  if (!info?.url) throw new ApiError(400, 'not_an_image', 'This link does not lead to an image file (open the image, then copy the link of its page).');
  const heavy = info.size > config.maxImageBytes && !/svg/.test(info.mime ?? '');
  const url = heavy && info.thumburl ? info.thumburl : info.url;
  return url.split('?')[0]; // without the tracking parameters Wikipedia adds
}

export function registerWikimediaImageRoute(router) {
  router.add('POST', '/api/v1/images/from-url', async (ctx) => {
    const user = requireUser(ctx);
    rateLimit(ctx.db, `upload:${user.id}`, ctx.config.uploadLimit, 3600);
    const body = await readJson(ctx);
    const code = String(body?.code ?? '');
    if (!CODE_RE.test(code)) throw new ApiError(400, 'invalid_code', 'Give the national code the image shows, such as fr:B14.');
    const file = wikimediaFile(body?.url ?? '');
    if (!file) throw new ApiError(400, 'invalid_url', 'Give the link of an image on Wikipedia or Wikimedia Commons.');
    const row = ctx.db.prepare(
      `SELECT s.reference, s.category, c.jurisdiction FROM sign_codes c JOIN signs s ON s.reference = c.reference
       WHERE c.code=? AND s.deleted=0 ORDER BY s.sort_key LIMIT 1`,
    ).get(code);
    if (!row) throw new ApiError(404, 'unknown_code', 'No sign in the database uses this national code. Add the code to a sign first.');
    const url = file.direct ?? await fileUrl(file, ctx.config);
    const get = async (u) => {
      try { return await download(u, ctx.config); } catch (err) {
        if (err instanceof SlowDown) throw new ApiError(503, 'wikimedia_busy', 'Wikimedia asks to slow down: try again in a moment.');
        throw new ApiError(502, 'download_failed', `The image could not be downloaded (${err.message}).`);
      }
    };
    let raw = await get(url);
    let stored;
    try {
      stored = await storeImage(ctx, { code, raw, sign: row, userId: user.id });
    } catch (err) {
      const png = err instanceof ApiError && err.code === 'unsafe_svg' && pngRendering(url);
      if (!png) throw err;
      raw = await get(png); // Wikimedia's own PNG rendering of an SVG refused for safety
      stored = await storeImage(ctx, { code, raw, sign: row, userId: user.id });
    }
    // like an upload: the new picture becomes the main one of the code
    ctx.db.prepare('INSERT INTO image_choices (code, path, action, user_id, created_at) VALUES (?,?,?,?,?)').run(code, stored.rel, 'main', user.id, now());
    ctx.images.choose({ code, path: stored.rel, action: 'main' });
    send(ctx, 201, {
      path: stored.rel, url: mediaUrl(stored.rel), source: url, reference: row.reference, bytes: stored.data.length,
      images: ctx.images.lookup(code).map(mediaUrl), all: ctx.images.lookupAll(code).map((x) => ({ ...x, url: mediaUrl(x.path) })),
    });
  });
}
