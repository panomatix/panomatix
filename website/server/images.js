// Sign images: lookup by national code, secure serving and contributor uploads.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { iterCodes, now } from './db.js';
import { readJson, readMultipart, send, serveFile } from './http.js';
import { compressUpload, stackSvg } from './imaging.js';
import { ApiError, rateLimit, requireUser } from './security.js';

export const IMAGE_EXT = new Set(['.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp']);
export const CATEGORY_DIRS = {
  A: 'a_danger_warning_signs', B: 'b_priority_signs', C: 'c_prohibitory_and_restrictive_signs',
  D: 'd_mandatory_signs', E: 'e_special_regulation_signs', F: 'f_information_facilities_or_service_signs',
  G: 'g_other_information_signs', H: 'h_additional_panels', S: 's_road_numbers', SD: 'sd_unclassified',
};
const CODE_RE = /^[a-z]{2}(-[a-z0-9]{1,3})?:\S{1,300}$/;
// SVG is a document format: refuse anything that could run code or load external resources.
const UNSAFE_SVG = /<\s*script|<\s*foreignObject|\son[a-z]+\s*=|javascript:|<!ENTITY|<!DOCTYPE|\b(?:xlink:)?href\s*=\s*["']?\s*(?!#)|@import|url\(\s*["']?\s*(?!#)/i;
// Virtual folder of the pictures stacked from several files (see ImageIndex.stackParts).
const STACK_DIR = '@stack';
const MEDIA_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox";

export const norm = (code) => code.toLowerCase().replace(/[^a-z0-9]/g, '');
/** A code as an uploaded file names it (see storeImage), lower-cased: keeps the dots, so 1.31 and 1.3.1 stay apart. */
export const strictKey = (code) => code.toLowerCase().replace(/[^a-z0-9.()+-]+/g, '_').replace(/^[._]+|[._]+$/g, '');
export const slug = (s) => s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

/** In-memory map (country code, normalised national code) -> image paths (relative to imagesDir).
 *  Files are named "<CC>-<code>.<ext>", or "<CC>-<RR>-<code>.<ext>" for a regional code (CA-NB-3106.svg). */
export class ImageIndex {
  constructor(root, knownCountries) {
    this.root = path.resolve(root);
    this.known = knownCountries; // Set of country codes used in the database, e.g. "fr", "ca-nb"
    this.build();
  }

  split(stem) {
    const m = /^([A-Z]{2})-(.+)$/.exec(stem);
    if (!m) return null;
    const cc = m[1].toLowerCase();
    const sub = /^([A-Z]{2,3})-(.+)$/.exec(m[2]);
    if (sub && this.known.has(`${cc}-${sub[1].toLowerCase()}`)) return [`${cc}-${sub[1].toLowerCase()}`, sub[2]];
    return [cc, m[2]];
  }

  add(rel) {
    const parts = this.split(path.basename(rel, path.extname(rel)));
    if (!parts) return;
    const [cc, code] = parts;
    const push = (map, key) => { const list = map.get(key) ?? map.set(key, []).get(key); if (!list.includes(rel)) list.push(rel); };
    // the file name itself, then without the suffix a second upload gets (B14_upload2) or a version (_v2)
    for (const stem of new Set([code, code.replace(/_upload\d+$/, ''), code.replace(/_v\d+$/, '')])) push(this.strict, `${cc}|${strictKey(stem)}`);
    push(this.exact, `${cc}|${norm(code)}`);
    for (const loose of new Set([code.replace(/_v\d+$/, ''), code.split('_')[0]])) {
      if (norm(loose) !== norm(code)) push(this.loose, `${cc}|${norm(loose)}`);
    }
    if (!this.countryDirs.has(cc)) this.countryDirs.set(cc, rel.split('/')[0]);
    (this.byFile.get(path.basename(rel)) ?? this.byFile.set(path.basename(rel), []).get(path.basename(rel))).push(rel);
  }

  /** When a code's file name differs from the code (e.g. ar:P-7_left -> AR-P-7_left_MSV_2017_a.svg),
   *  the entry's `sources[].file` still names the picture: remember it as an alias of the code. */
  learnEntry(entry) {
    const visit = (jur) => {
      const files = (jur.sources ?? []).flatMap((s) => this.byFile.get(path.basename(s.file ?? '')) ?? []);
      if (!files.length) return;
      for (const lang of Object.values(jur.languages ?? {})) {
        for (const code of lang.codes ?? []) {
          if (!this.lookupByName(code).length) this.aliases.set(code, files);
        }
      }
    };
    for (const d of entry?.officialSign?.designs ?? []) for (const j of Object.values(d.jurisdictions ?? {})) visit(j);
    for (const r of entry?.relatedSigns ?? []) for (const j of Object.values(r.jurisdictions ?? {})) visit(j);
  }

  build() {
    this.strict = new Map();
    this.exact = new Map();
    this.loose = new Map();
    this.choices ??= new Map(); // code -> {hidden: Set of paths, main: path | null}
    this.attached ??= new Map(); // code -> paths filed for it
    this.chosen ??= new Map(); // code -> paths made its main picture (see choose)
    this.countryDirs = new Map();
    this.byFile = new Map();
    this.aliases = new Map();
    if (!fs.existsSync(this.root)) return;
    const walk = (dir) => {
      for (const d of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const full = path.join(dir, d.name);
        if (d.isDirectory()) walk(full);
        else if (IMAGE_EXT.has(path.extname(d.name).toLowerCase())) this.add(path.relative(this.root, full).split(path.sep).join('/'));
      }
    };
    walk(this.root);
  }

  /** A picture filed for a code (uploaded or taken from a link): it stays attached to that code, whatever
   *  its file name can say of it. A code can have several pictures. */
  attach(code, rel) {
    const set = this.attached.get(code) ?? this.attached.set(code, new Set()).get(code);
    set.add(rel);
  }

  loadAttached(db) {
    this.attached = new Map();
    for (const { code, path: rel } of db.prepare('SELECT code, path FROM images ORDER BY created_at, path').iterate()) {
      if (fs.existsSync(path.join(this.root, rel))) this.attach(code, rel);
    }
  }

  /** Every picture found for a national code ("fr:B14", "ca-nb:3106"), hidden ones included, the main one first. */
  lookupAll(nationalCode) {
    let found = this.lookupByName(nationalCode);
    const own = this.attached.get(nationalCode) ?? new Set();
    // a picture added to a code joins those it already had under another name, it does not replace them
    if (found.every((p) => own.has(p))) found = [...new Set([...(this.aliases.get(nationalCode) ?? []), ...found])];
    found = [...new Set([...found, ...own, ...[...(this.chosen.get(nationalCode) ?? [])].filter((p) => fs.existsSync(path.join(this.root, p)))])];
    if (!found.length && this.stackParts(nationalCode)) found = [`${STACK_DIR}/${nationalCode}.svg`];
    const c = this.choices.get(nationalCode);
    if (c?.main && found.includes(c.main)) found = [c.main, ...found.filter((p) => p !== c.main)];
    return found.map((p) => ({ path: p, hidden: Boolean(c?.hidden.has(p)) }));
  }

  /** The pictures shown for a national code: hidden ones left out, the main one first. */
  lookup(nationalCode) {
    return this.lookupAll(nationalCode).filter((x) => !x.hidden).map((x) => x.path);
  }

  /** Apply one choice (a row of image_choices): hide, show or make main a picture of a code. */
  choose({ code, path: rel, action }) {
    const c = this.choices.get(code) ?? this.choices.set(code, { hidden: new Set(), main: null }).get(code);
    if (action === 'hide') { c.hidden.add(rel); if (c.main === rel) c.main = null; }
    else if (action === 'show') c.hidden.delete(rel);
    else if (action === 'main') {
      c.main = rel;
      c.hidden.delete(rel);
      // made the main picture of a code: it is one of its pictures from then on (a picture transferred to it)
      (this.chosen.get(code) ?? this.chosen.set(code, new Set()).get(code)).add(rel);
    }
  }

  loadChoices(db) {
    this.choices = new Map();
    this.chosen = new Map();
    for (const row of db.prepare('SELECT code, path, action FROM image_choices ORDER BY id').iterate()) this.choose(row);
  }

  /** A sign and its panel written as one code ("ca-on:Wa-30+Wa-30t") with no combined picture, but a
   *  picture for each part: their files, top to bottom. Null otherwise. */
  stackParts(nationalCode) {
    const i = nationalCode.indexOf(':');
    const parts = nationalCode.slice(i + 1).split('+').map((p) => p.replace(/^_+|_+$/g, '')).filter(Boolean);
    if (i < 0 || parts.length < 2) return null;
    const files = parts.map((p) => this.lookupByName(`${nationalCode.slice(0, i)}:${p}`)[0]);
    return files.every(Boolean) ? files : null;
  }

  lookupByName(nationalCode) {
    const i = nationalCode.indexOf(':');
    const cc = nationalCode.slice(0, i);
    const key = norm(nationalCode.slice(i + 1));
    const ccs = [...new Set([cc, cc.split('-')[0]])];
    // the file named exactly after the code first: 1.31 must not get the picture of 1.3.1
    const strict = strictKey(nationalCode.slice(i + 1));
    for (const c of ccs) {
      const hit = this.strict.get(`${c}|${strict}`);
      if (hit) return [...hit];
    }
    for (const map of [this.exact, this.loose]) {
      for (const c of ccs) {
        const hit = map.get(`${c}|${key}`);
        if (hit) return [...hit];
      }
    }
    return [];
  }
}

export const mediaUrl = (rel) => `/media/${rel.split('/').map(encodeURIComponent).join('/')}`;

/** {national code: [urls]} for every code of an entry (official designs and related signs). */
export function imagesForEntry(index, entry) {
  const out = {};
  const codes = [...iterCodes(entry)].map(([, , c]) => c);
  for (const rel of entry.relatedSigns ?? []) {
    for (const jur of Object.values(rel.jurisdictions ?? {})) {
      for (const lang of Object.values(jur.languages ?? {})) codes.push(...(lang.codes ?? []));
    }
  }
  for (const code of codes) {
    if (out[code]) continue;
    const hits = index.lookup(code);
    if (hits.length) out[code] = hits.map(mediaUrl);
  }
  return out;
}

function sniff(data) {
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png';
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return '.jpg';
  const h6 = data.subarray(0, 6).toString('latin1');
  if (h6 === 'GIF87a' || h6 === 'GIF89a') return '.gif';
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return '.webp';
  const head = data.subarray(0, 4096).toString('utf8').replace(/^﻿/, '').trimStart();
  if ((head.startsWith('<?xml') || head.startsWith('<svg') || head.startsWith('<!--')) && head.includes('<svg')) return '.svg';
  return null;
}

const stackCache = new Map(); // code -> {files, svg}

async function serveStack(ctx, code) {
  const files = ctx.images.stackParts(code);
  if (!files) throw new ApiError(404, 'not_found', 'Not found.');
  let hit = stackCache.get(code);
  if (!hit || hit.files.join('|') !== files.join('|')) {
    const parts = files.map((rel) => ({ data: fs.readFileSync(path.join(ctx.images.root, rel)), ext: path.extname(rel).toLowerCase() }));
    hit = { files, svg: await stackSvg(parts) };
    stackCache.set(code, hit);
  }
  send(ctx, 200, hit.svg, {
    'Content-Type': 'image/svg+xml; charset=utf-8',
    'Cache-Control': 'public, max-age=86400',
    'Content-Security-Policy': MEDIA_CSP,
  });
}

/** Check an image (type sniffed from its content, SVG without anything that could run or load) and
 *  compress it. Returns {data, ext}; throws ApiError when it is refused. */
export async function checkedImage(raw) {
  const ext = sniff(raw);
  if (!ext) throw new ApiError(400, 'unsupported_image', 'Only SVG, PNG, JPEG, GIF and WebP images are accepted.');
  if (ext === '.svg') {
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch {
      throw new ApiError(400, 'unsupported_image', 'SVG files must be UTF-8 encoded.');
    }
    if (UNSAFE_SVG.test(text)) throw new ApiError(400, 'unsafe_svg', 'SVG files may not contain scripts, event handlers, entities, styles imports or external links.');
  }
  return compressUpload(raw, ext).catch(() => {
    throw new ApiError(400, 'unsupported_image', 'This image could not be read.');
  });
}

/** File an image for a national code next to the sign that owns it:
 *  road_sign_images/<country>/<category>/<vienna|other>/<CC>-<code>.<ext>, recorded in the images table
 *  (so the weekly backup carries it) and added to the in-memory index. `sign` = {reference, category, jurisdiction}. */
export async function storeImage({ db, images: idx }, { code, raw, sign, userId = null }) {
  const { data, ext } = await checkedImage(raw);
  const i = code.indexOf(':');
  const cc = code.slice(0, i);
  const countryDir = idx.countryDirs.get(cc) ?? idx.countryDirs.get(cc.split('-')[0]) ?? slug(`${cc}_${sign.jurisdiction}`);
  const catDir = CATEGORY_DIRS[sign.category.split('-').at(-1)] ?? 'sd_unclassified';
  const kind = sign.reference.startsWith('VIENNA') ? 'vienna' : 'other';
  const safeCode = code.slice(i + 1).replace(/[^A-Za-z0-9.()+-]+/g, '_').replace(/^[._]+|[._]+$/g, '').slice(0, 150) || 'sign';
  const prefix = cc.split('-').map((p) => p.toUpperCase()).join('-');
  const folder = path.join(idx.root, countryDir, catDir, kind);
  if (!path.resolve(folder).startsWith(idx.root + path.sep)) throw new ApiError(400, 'invalid_code', 'Invalid code.');
  fs.mkdirSync(folder, { recursive: true });
  let name = `${prefix}-${safeCode}${ext}`;
  for (let n = 2; fs.existsSync(path.join(folder, name)); n += 1) name = `${prefix}-${safeCode}_upload${n}${ext}`;
  const target = path.join(folder, name);
  const tmp = `${target}.part-${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmp, data, { flag: 'wx' });
  fs.renameSync(tmp, target);
  const rel = path.relative(idx.root, target).split(path.sep).join('/');
  db.prepare('INSERT INTO images (path, country_code, code, sha256, uploaded_by, created_at) VALUES (?,?,?,?,?,?)').run(
    rel, cc, code, crypto.createHash('sha256').update(data).digest('hex'), userId, now(),
  );
  idx.add(rel);
  idx.attach(code, rel);
  return { rel, data };
}

export function registerImageRoutes(router) {
  router.add('GET', '/media/(?<rel>.+)', (ctx) => {
    const rel = ctx.params.rel; // already URL-decoded by the router
    if (!IMAGE_EXT.has(path.extname(rel).toLowerCase()) || rel.includes('\0')) throw new ApiError(404, 'not_found', 'Not found.');
    if (rel.startsWith(`${STACK_DIR}/`)) return serveStack(ctx, rel.slice(STACK_DIR.length + 1, -'.svg'.length));
    const ok = serveFile(ctx, ctx.config.imagesDir, rel, { maxAge: 86400, headers: { 'Content-Security-Policy': MEDIA_CSP } });
    if (!ok) throw new ApiError(404, 'not_found', 'Not found.');
  });

  // ?all=1 also lists the hidden pictures, each as {path, url, hidden}
  router.add('GET', '/api/v1/images', (ctx) => {
    const code = ctx.query.get('code') ?? '';
    if (!CODE_RE.test(code)) throw new ApiError(400, 'invalid_code', 'Give a national code such as fr:B14.');
    const out = { code, images: ctx.images.lookup(code).map(mediaUrl) };
    if (ctx.query.get('all')) out.all = ctx.images.lookupAll(code).map((x) => ({ ...x, url: mediaUrl(x.path) }));
    send(ctx, 200, out);
  });

  // {code, path, action: hide | show | main}: which pictures of a code are shown, and which comes first
  router.add('POST', '/api/v1/images/choice', async (ctx) => {
    const user = requireUser(ctx);
    rateLimit(ctx.db, `image-choice:${user.id}`, 600, 3600);
    const body = await readJson(ctx);
    const code = String(body?.code ?? '');
    if (!CODE_RE.test(code)) throw new ApiError(400, 'invalid_code', 'Give a national code such as fr:B14.');
    if (!['hide', 'show', 'main'].includes(body?.action)) throw new ApiError(400, 'invalid_action', 'The action is hide, show or main.');
    const rel = String(body?.path ?? '');
    if (!ctx.images.lookupAll(code).some((x) => x.path === rel)) throw new ApiError(404, 'unknown_image', 'This picture is not one of the code.');
    const row = { code, path: rel, action: body.action };
    ctx.db.prepare('INSERT INTO image_choices (code, path, action, user_id, created_at) VALUES (?,?,?,?,?)').run(code, rel, row.action, user.id, now());
    ctx.images.choose(row);
    send(ctx, 200, { code, images: ctx.images.lookup(code).map(mediaUrl), all: ctx.images.lookupAll(code).map((x) => ({ ...x, url: mediaUrl(x.path) })) });
  });

  // {path, from, to}: a picture of the code `from` goes to the code `to` (of any design or sign): hidden for `from`,
  // the main picture of `to`. Two choices (image_choices), so the history and the backups carry it.
  router.add('POST', '/api/v1/images/transfer', async (ctx) => {
    const user = requireUser(ctx);
    rateLimit(ctx.db, `image-choice:${user.id}`, 600, 3600);
    const body = await readJson(ctx);
    const from = String(body?.from ?? '');
    const to = String(body?.to ?? '');
    const rel = String(body?.path ?? '');
    if (!CODE_RE.test(from) || !CODE_RE.test(to)) throw new ApiError(400, 'invalid_code', 'Give national codes such as fr:B14.');
    if (from === to) throw new ApiError(400, 'same_code', 'Choose another code.');
    if (!ctx.images.lookupAll(from).some((x) => x.path === rel)) throw new ApiError(404, 'unknown_image', 'This picture is not one of the code.');
    const target = ctx.db.prepare('SELECT s.reference FROM sign_codes c JOIN signs s ON s.reference = c.reference WHERE c.code=? AND s.deleted=0 LIMIT 1').get(to);
    if (!target) throw new ApiError(404, 'unknown_code', 'No sign in the database uses this national code.');
    const ts = now();
    const insert = ctx.db.prepare('INSERT INTO image_choices (code, path, action, user_id, created_at) VALUES (?,?,?,?,?)');
    insert.run(from, rel, 'hide', user.id, ts);
    insert.run(to, rel, 'main', user.id, ts);
    ctx.images.choose({ code: from, path: rel, action: 'hide' });
    ctx.images.choose({ code: to, path: rel, action: 'main' });
    send(ctx, 200, {
      from: { code: from, images: ctx.images.lookup(from).map(mediaUrl), all: ctx.images.lookupAll(from).map((x) => ({ ...x, url: mediaUrl(x.path) })) },
      to: { code: to, reference: target.reference, images: ctx.images.lookup(to).map(mediaUrl) },
    });
  });

  // multipart/form-data: file + code (e.g. fr:B14). The image is filed next to the sign that owns the code.
  router.add('POST', '/api/v1/images', async (ctx) => {
    const user = requireUser(ctx);
    rateLimit(ctx.db, `upload:${user.id}`, ctx.config.uploadLimit, 3600);
    const { fields, files } = await readMultipart(ctx, ctx.config.maxImageBytes + 64 * 1024);
    const code = fields.code ?? '';
    if (!CODE_RE.test(code)) throw new ApiError(400, 'invalid_code', 'Give the national code the image shows, such as fr:B14.');
    const file = files.file;
    if (!file || !file.data.length) throw new ApiError(400, 'missing_file', 'Attach an image file.');
    if (file.data.length > ctx.config.maxImageBytes) throw new ApiError(413, 'file_too_large', 'The image is too large.');
    const row = ctx.db.prepare(
      `SELECT s.reference, s.category, c.jurisdiction FROM sign_codes c JOIN signs s ON s.reference = c.reference
       WHERE c.code=? AND s.deleted=0 ORDER BY s.sort_key LIMIT 1`,
    ).get(code);
    if (!row) throw new ApiError(404, 'unknown_code', 'No sign in the database uses this national code. Add the code to a sign first.');
    const { rel, data } = await storeImage(ctx, { code, raw: file.data, sign: row, userId: user.id });
    // a new picture replaces the one shown: it becomes the main picture of the code
    ctx.db.prepare('INSERT INTO image_choices (code, path, action, user_id, created_at) VALUES (?,?,?,?,?)').run(code, rel, 'main', user.id, now());
    ctx.images.choose({ code, path: rel, action: 'main' });
    send(ctx, 201, { path: rel, url: mediaUrl(rel), reference: row.reference, bytes: data.length, original_bytes: file.data.length });
  });
}

// --- official Vienna Convention illustrations (vienna_convention_images/) -------------------------

/** Design labels that name an official image, in file-name order (see vienna_convention_images/images_links.json). */
export const DESIGN_LABELS = ['shape', 'background_color', 'border_color', 'symbol_color', 'band', 'band_color', 'prohibition_bar', 'bar_continuity'];
const BANDS = new Set(['single-band', 'parallel-lines']);
const BARS = new Set(['with-bar', 'without-bar']);
const CONTINUITY = new Set(['continuous', 'interrupted']);
/** A label value as written in a file name: spaces and underscores become "-", null becomes "none". */
const token = (v) => (v === null || v === undefined ? 'none' : String(v).replace(/[ _]/g, '-'));
/** Key comparing an image with a design: the file-name form of every label, "none" band and null band alike. */
export const labelsKey = (l) => DESIGN_LABELS.map((k) => token(k === 'band' && !l[k] ? 'none' : l[k])).join('|');

/** "A-01.1_triangle_white_red_dark-blue_2.svg" -> {number, labels, index}; null if the name does not follow the scheme. */
export function parseViennaName(file) {
  const m = /^([A-H]-\d{2}\.\d+)_(.+?)(?:_(\d+))?\.svg$/i.exec(file);
  if (!m) return null;
  const t = m[2].split('_');
  if (t.length < 4) return null;
  const val = (x) => (x === 'none' ? null : x);
  const labels = { shape: val(t[0].replace(/-/g, '_')), background_color: val(t[1].replace(/-/g, ' ')), border_color: val(t[2].replace(/-/g, ' ')),
    symbol_color: val(t[3].replace(/-/g, ' ')), band: 'none', band_color: null, prohibition_bar: null, bar_continuity: null };
  for (let i = 4; i < t.length; i += 1) {
    if (BANDS.has(t[i])) { labels.band = t[i].replace(/-/g, '_'); labels.band_color = val((t[i + 1] ?? 'none').replace(/-/g, ' ')); i += 1; }
    else if (BARS.has(t[i])) {
      labels.prohibition_bar = t[i].replace(/-/g, '_');
      if (CONTINUITY.has(t[i + 1])) { labels.bar_continuity = t[i + 1]; i += 1; }
    } else return null;
  }
  return { number: m[1].toUpperCase(), labels, index: m[3] ? Number(m[3]) : 1 };
}

/** reference ("VIENNA:A-01.1") -> official images, each tied to the designs of the entry that carry the same labels. */
export class ViennaIndex {
  constructor(root) {
    this.root = path.resolve(root);
    this.build();
  }

  build() {
    this.byRef = new Map();
    if (!fs.existsSync(this.root)) return;
    let manifest = [];
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(this.root, 'images_links.json'), 'utf8')).images ?? [];
    } catch { /* no manifest: the file names carry the labels */ }
    const meta = new Map(manifest.map((m) => [m.file, m]));
    for (const dir of fs.readdirSync(this.root, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      for (const f of fs.readdirSync(path.join(this.root, dir.name))) {
        const parsed = parseViennaName(f);
        if (!parsed) continue;
        const rel = `${dir.name}/${f}`;
        const info = meta.get(rel) ?? {};
        const reference = info.reference ?? `VIENNA:${parsed.number}`;
        const labels = info.labels ?? parsed.labels;
        const list = this.byRef.get(reference) ?? [];
        list.push({
          name: f, labels, key: labelsKey(labels), index: parsed.index,
          // ?v= changes whenever the file does, so browsers never keep showing an old drawing.
          url: `/vienna-media/${rel.split('/').map(encodeURIComponent).join('/')}?v=${Math.floor(fs.statSync(path.join(this.root, rel)).mtimeMs / 1000).toString(36)}`,
          commons: info.commons_title ?? null, commonsFile: info.commons_file ?? null, license: info.license ?? null, artist: info.artist ?? null,
        });
        this.byRef.set(reference, list);
      }
    }
    // Commons order: main model first, then its colour variants (-V1…), then the other models (-1, -2…).
    const rank = (im) => {
      if (!im.commonsFile) return `000.000.${String(im.index).padStart(3, '0')}`;
      const v = im.commonsFile.replace(/\.svg$/i, '').replace(/^[A-H]-\d{2}\.\d+-?/i, '');
      const model = /^V\d+$/.test(v) || !v ? '' : v.split('-')[0];
      const colour = /V(\d+)$/.exec(v)?.[1] ?? '0';
      return `${model.padStart(3, '0')}.${colour.padStart(3, '0')}.${String(im.index).padStart(3, '0')}`;
    };
    for (const list of this.byRef.values()) list.sort((a, b) => rank(a).localeCompare(rank(b)) || a.name.localeCompare(b.name));
  }

  /** Official images of a sign; with the entry, `designs` lists the indexes of officialSign.designs[] each image shows. */
  get(reference, entry = null) {
    const designs = entry?.officialSign?.designs ?? [];
    const keys = designs.map(labelsKey);
    return (this.byRef.get(reference) ?? []).map(({ key, commonsFile, ...rest }) => ({
      ...rest, commonsFile, designs: keys.flatMap((k, i) => (k === key ? [i] : [])),
    }));
  }

  main(reference) {
    return this.byRef.get(reference)?.[0]?.url ?? null;
  }
}

export function registerViennaMediaRoute(router) {
  router.add('GET', '/vienna-media/(?<rel>.+)', (ctx) => {
    const rel = ctx.params.rel;
    if (path.extname(rel).toLowerCase() !== '.svg' || rel.includes('\0')) throw new ApiError(404, 'not_found', 'Not found.');
    const ok = serveFile(ctx, ctx.config.viennaImagesDir, rel, { maxAge: 86400, headers: { 'Content-Security-Policy': MEDIA_CSP } });
    if (!ok) throw new ApiError(404, 'not_found', 'Not found.');
  });
}

// --- country flags (flag-icons, MIT, Panayiotis Lipiridis) -----------------------------------------
// /flags/fr.svg; a subdivision without a flag of its own (ca-on, us-ca…) gets its country's flag.
const FLAGS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', 'flag-icons', 'flags', '4x3');

export function registerFlagRoute(router) {
  router.add('GET', '/flags/(?<cc>[a-z]{2}(?:-[a-z0-9]{1,3})?)\\.svg', (ctx) => {
    const cc = ctx.params.cc;
    const name = [cc, cc.split('-')[0]].find((c) => fs.existsSync(path.join(FLAGS_DIR, `${c}.svg`)));
    if (!name) throw new ApiError(404, 'not_found', 'No flag for this country code.');
    serveFile(ctx, FLAGS_DIR, `${name}.svg`, { maxAge: 604800, headers: { 'Content-Security-Policy': MEDIA_CSP } });
  });
}
