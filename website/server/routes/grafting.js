// Graft the signs outside the Convention into a sign, from its page.
//   GET  /api/v1/signs/{ref}/graft-analysis
//        every OTHER sign that is likely to belong in this sign (the same meaning, a country in only one of the two),
//        with, for each of its places (its designs), the design of this sign it would join: the one with the same
//        look, a close one, or "new" (a new unofficial design with its look). Graded `sure` (same meaning, same look),
//        `likely` or `check` (the meaning only looks alike).
//        It also gives `merges` (designs of this sign that look like the same design: merge them with
//        POST …/designs/{index}/merge) and `additions` (looks the Convention signs of the category use and this sign
//        does not: add one with POST …/designs).
//   GET  /api/v1/signs/{ref}/reorganize-analysis
//        the national signs of this sign that fit another sign of the category better (to move with
//        POST …/units/move).
//        and `signs` (national signs filed in a design of another look, read from their pictures; `?scope=category`:
//        every sign of the category, within 20 s) to move with
//   POST /api/v1/signs/{ref}/reorganize {version, moves: [{loc, jur, design: index|"new", labels?}], comment?} (moderators;
//        the national signs leaving for the same new look share one new design).
//   POST /api/v1/signs/{ref}/graft {version, items: [{from, version?, assignments: [{loc, jur, design}]}], comment?}
//        (moderators) move the national signs of each `from` into this sign, as merge does (design: an index of
//        this sign or "new"); a sign left without any country is deleted (restorable); the OTHER signs are
//        renumbered once at the end.
import path from 'node:path';
import { now, transaction } from '../db.js';
import { labelsKey, mediaUrl } from '../images.js';
import { readJson, send } from '../http.js';
import { ApiError, rateLimit, requireUser } from '../security.js';
import { otherLetter, renumberOthers } from '../renumber.js';
import { designNumbers } from '../design-order.js';
import { UNCLASSIFIED, designSuggestions, isConvention, isOfficialDesign, jurisdictionsOf, lookScore, meanings, mergeNational, nameMeaning, similarDesigns, textMeaning, wordScore } from './designs.js';
import { textSimilarity } from '../meaning-vectors.js';
import { pictureLook } from '../picture-look.js';
import { store } from './designs.js';
import { newDesignFrom, place } from '../changeset.js';
import { cleanComment, container, firstImage, loadRow, pickLabels, pruneEmptyOtherDesigns, writable } from './units.js';
import fs from 'node:fs';

const MIN_MEANING = 0.5; // below: nothing is said
const LIKELY = 0.75;
const SURE = 0.9;
const MIN_VECTOR = 0.85; // the vectors of two texts this close: worth a look (never more: they do not tell left from right, with from without)
const CLOSE_LOOK = 0.7; // a look this near joins the design as a suggestion
const MAX_CANDIDATES = 60;
const MAX_ITEMS = 30;

const letterOf = (category) => category?.split('-').at(-1) ?? '';
const placesOf = (e) => [
  ...(e.officialSign?.designs ?? []).map((c, i) => ({ loc: `d${i}`, c })),
  ...(e.relatedSigns ?? []).map((c, i) => ({ loc: `r${i}`, c })),
].filter((p) => Object.keys(p.c.jurisdictions ?? {}).length);

/** The design of `entry` a place with the look of `c` joins: the same look, a close one, or "new". */
function targetIn(entry, number, c) {
  const designs = entry.officialSign?.designs ?? [];
  const same = designs.findIndex((d) => labelsKey(d) === labelsKey(c));
  if (same >= 0) return { design: same, kind: 'same', look: 100, number: number(same) };
  let best = { look: CLOSE_LOOK - 1e-9, i: -1 };
  designs.forEach((d, i) => { const look = lookScore(d, c); if (look > best.look) best = { look, i }; });
  return best.i >= 0 ? { design: best.i, kind: 'close', look: Math.round(best.look * 100), number: number(best.i) } : { design: 'new', kind: 'new', look: 0 };
}

/** Where each place of `cand` would go in `entry`. */
function plan(ctx, reference, entry, cand) {
  const number = designNumbers(ctx, reference, entry);
  return placesOf(cand).map(({ loc, c }) => ({
    loc, labels: pickLabels(c), image: firstImage(ctx, c.jurisdictions), target: targetIn(entry, number, c),
    nationals: Object.entries(c.jurisdictions).map(([jur, d]) => ({ jur, country_code: d.countryCode, code: Object.values(d.languages ?? {})[0]?.code ?? null })),
  }));
}

export function graftAnalysis(ctx, reference, entry) {
  if (!reference.startsWith('OTHER:') && !isConvention(reference)) return [];
  const mine = meanings(entry);
  if (!mine.length) return [];
  const jurs = jurisdictionsOf(entry);
  const letter = letterOf(entry.category);
  const rows = entry.category === UNCLASSIFIED
    ? ctx.db.prepare("SELECT reference, version, category, data FROM signs WHERE deleted=0 AND reference LIKE 'OTHER:%' AND reference<>?").all(reference)
    : ctx.db.prepare("SELECT reference, version, category, data FROM signs WHERE deleted=0 AND reference LIKE 'OTHER:%' AND category IN (?, ?) AND reference<>?")
      .all(`OTHER-${letter}`, UNCLASSIFIED, reference);
  const out = [];
  for (const row of rows) {
    const e = JSON.parse(row.data);
    if (![...jurisdictionsOf(e)].length || [...jurisdictionsOf(e)].some((j) => jurs.has(j))) continue; // a country has one sign per meaning
    let best = { score: 0 };
    for (const a of mine) {
      for (const b of meanings(e)) {
        const common = [...a.words].filter((w) => b.words.has(w)).length;
        const score = common / (a.words.size + b.words.size - common);
        if (score > best.score) best = { score, mine: a.text, theirs: b.text };
      }
    }
    let by = 'words';
    if (best.score < MIN_MEANING) {
      // the words say nothing: the vectors may (another language, other words); the candidate is only "to check"
      let near = { score: 0 };
      for (const a of mine) {
        for (const b of meanings(e)) {
          const v = textSimilarity(a.text, b.text);
          if (v !== null && v > near.score) near = { score: v, mine: a.text, theirs: b.text };
        }
      }
      if (near.score < MIN_VECTOR) continue;
      best = near;
      by = 'vectors';
    }
    const places = plan(ctx, reference, entry, e);
    if (!places.length) continue;
    const allSame = places.every((p) => p.target.kind === 'same');
    out.push({
      reference: row.reference, version: row.version, category: row.category, name: e.name ?? {},
      countries: jurisdictionsOf(e).size, score: Math.round(best.score * 100), text: best.theirs, my_text: best.mine,
      by, grade: by === 'vectors' ? 'check' : best.score >= SURE && allSame ? 'sure' : best.score >= LIKELY ? 'likely' : 'check',
      places, image: places[0].image,
    });
  }
  const rank = { sure: 0, likely: 1, check: 2 };
  return out.sort((a, b) => rank[a.grade] - rank[b.grade] || b.score - a.score || b.countries - a.countries).slice(0, MAX_CANDIDATES);
}

/** Pairs of designs of this sign that most likely are one design: the same look nearly, or a national code in
 *  common. A design the Convention draws is never merged away: it is the one the other joins. */
export function mergeSuggestions(ctx, reference, entry) {
  const designs = entry.officialSign?.designs ?? [];
  const official = designs.map((_, i) => isOfficialDesign(ctx, reference, entry, i));
  const seen = new Set();
  const out = [];
  designs.forEach((_, i) => {
    for (const x of similarDesigns(ctx, reference, entry, i, { limit: 20 })) {
      if (x.reference !== reference || x.design === i) continue;
      const strong = x.reasons.look >= 85 || x.reasons.shared_codes.length > 0;
      if (!strong) continue;
      const key = [i, x.design].sort().join('-');
      if (seen.has(key)) continue;
      seen.add(key);
      let from = i;
      let into = x.design;
      if (official[from] && !official[into]) [from, into] = [into, from]; // the official design stays
      else if (official[from] && official[into]) continue; // two designs of the Convention: never
      const f = similarDesigns(ctx, reference, entry, into, { limit: 20 }).find((y) => y.reference === reference && y.design === from);
      out.push({
        from, into, look: x.reasons.look, shared_codes: x.reasons.shared_codes,
        designs: [from, into].map((k) => ({ design: k, number: designNumbers(ctx, reference, entry)(k), labels: pickLabels(designs[k]), countries: Object.keys(designs[k].jurisdictions ?? {}).length, image: (k === x.design ? x : f)?.image ?? null })),
      });
    }
  });
  return out.sort((a, b) => b.look - a.look).slice(0, 12);
}

// --- national signs filed in a design of another look ----------------------------------------------------

// colours a picture reading cannot tell apart reliably: yellow from orange, white from light grey
const warm = new Set(['yellow', 'orange']);
const pale = new Set(['white', 'grey']);
const sameColour = (a, b) => a === b || (warm.has(a) && warm.has(b)) || (pale.has(a) && pale.has(b));
const QUAD = new Set(['square', 'rectangle']);
/** The colours read fit a design: the same background, or the two swapped (a blue sign with a white panel reads
 *  as white inside a blue rim). */
const coloursFit = (read, d) => sameColour(read.background_color, d.background_color)
  || (Boolean(read.border_color) && sameColour(read.background_color, d.border_color) && sameColour(read.border_color, d.background_color));
const looks = new Map(); // picture -> {mtime, look}

/** The look read from the picture of a national sign: {file, url, look} or null (no picture, unreadable). */
async function unitPicture(ctx, unit) {
  for (const lang of Object.values(unit.languages ?? {})) {
    for (const code of lang.codes ?? []) {
      const rel = ctx.images.lookup(code)[0];
      if (!rel) continue;
      const file = path.join(ctx.config.imagesDir, rel);
      let mtime;
      try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
      let hit = looks.get(file);
      if (!hit || hit.mtime !== mtime) { hit = { mtime, look: await pictureLook(file) }; looks.set(file, hit); }
      return hit.look ? { url: mediaUrl(rel), look: hit.look, code } : null;
    }
  }
  return null;
}

/** National signs of this sign whose picture shows another background colour (or shape) than the design they are
 *  filed in: each goes to the design of the sign with that look, or to a new design with the look read from the
 *  picture (several new designs when several looks). A reading from a picture is rough: the moderator checks. */
export async function designMoves(ctx, reference, entry) {
  const designs = entry.officialSign?.designs ?? [];
  const number = designNumbers(ctx, reference, entry);
  const out = [];
  for (const [i, d] of designs.entries()) {
    for (const [jur, unit] of Object.entries(d.jurisdictions ?? {})) {
      const pic = await unitPicture(ctx, unit);
      const read = pic?.look;
      if (!read?.background_color || !d.background_color) continue;
      const wrongColour = !coloursFit(read, d);
      const wrongShape = read.shape && d.shape && read.shape !== d.shape;
      if (!wrongColour && !wrongShape) continue;
      // the background read in the colour of the design's border, with nothing else to tell (no other rim colour):
      // most likely the border itself, read too far in
      if (wrongColour && sameColour(read.background_color, d.border_color) && (!read.border_color || sameColour(read.border_color, d.border_color))) continue;
      const fit = designs.findIndex((x, k) => k !== i && coloursFit(read, x) && (!read.shape || !x.shape || x.shape === read.shape));
      // a shape read alone makes a design only between square and rectangle (the proportions of the picture: reliable)
      if (fit < 0 && !wrongColour && !(QUAD.has(read.shape) && QUAD.has(d.shape))) continue;
      const labels = pickLabels(wrongColour ? { ...d, shape: read.shape ?? d.shape, background_color: read.background_color, border_color: read.border_color ?? d.border_color, symbol_color: read.symbol_color ?? d.symbol_color } : { ...d, shape: read.shape });
      out.push({
        loc: `d${i}`, jur, country_code: unit.countryCode, code: pic.code, image: pic.url,
        from: { design: i, number: number(i), labels: pickLabels(d) }, read,
        target: fit >= 0 ? { design: fit, kind: 'existing', number: number(fit), labels: pickLabels(designs[fit]) } : { design: 'new', kind: 'new', labels },
      });
    }
  }
  return out;
}

/** The designs of a sign as the dialog lists them (in the order shown). */
function designList(ctx, reference, entry) {
  const number = designNumbers(ctx, reference, entry);
  return (entry.officialSign?.designs ?? []).map((d, i) => ({ design: i, number: number(i), labels: pickLabels(d) })).sort((a, b) => a.number - b.number);
}

/** The same for every sign of the category of `reference` (its letter: the Convention signs and the OTHER ones),
 *  within a time budget; `complete` says whether every sign was looked at. */
async function categoryMoves(ctx, reference, entry, { budgetMs = 20000 } = {}) {
  const letter = letterOf(entry.category);
  if (!/^[A-H]$/.test(letter)) return { signs: [], complete: true };
  const rows = ctx.db.prepare('SELECT reference, version, data FROM signs WHERE deleted=0 AND category IN (?, ?) ORDER BY sort_key').all(letter, `OTHER-${letter}`);
  const t0 = Date.now();
  const signs = [];
  let complete = true;
  for (const row of rows) {
    if (Date.now() - t0 > budgetMs) { complete = false; break; }
    const e = JSON.parse(row.data);
    const moves = await designMoves(ctx, row.reference, e);
    if (moves.length) signs.push({ reference: row.reference, version: row.version, name: e.name ?? {}, designs: designList(ctx, row.reference, e), moves });
  }
  return { signs, complete };
}

/** Apply the moves of one sign: {loc, jur, design: index | "new", labels?}; the national signs leaving for the same
 *  new look share one new design. An OTHER sign's empty designs go. */
export function applyDesignMoves(ctx, user, reference, moves, { version, comment, ts }) {
  const row = loadRow(ctx, reference);
  writable(row, version);
  const entry = JSON.parse(row.data);
  const created = new Map(); // look -> index
  const lines = [];
  const picked = moves.map((m) => {
    if (!m || typeof m.jur !== 'string') throw new ApiError(400, 'invalid_move', 'Each move needs loc, jur and design.');
    const { c } = container(entry, m.loc);
    const data = c.jurisdictions[m.jur];
    if (!data) throw new ApiError(404, 'not_found', `${m.jur} has no national sign in ${m.loc} of ${reference}.`);
    return { ...m, c, data };
  });
  for (const m of picked) {
    let index = m.design;
    if (index === 'new') {
      const fresh = newDesignFrom(pickLabels(m.labels ?? {}), null);
      const key = labelsKey(fresh);
      const have = entry.officialSign.designs.findIndex((d) => labelsKey(d) === key);
      if (have >= 0) index = have;
      else {
        if (!created.has(key)) { entry.officialSign.designs.push(fresh); created.set(key, entry.officialSign.designs.length - 1); }
        index = created.get(key);
      }
    }
    const dest = Number.isInteger(index) ? entry.officialSign.designs[index] : null;
    if (!dest) throw new ApiError(400, 'unknown_design', `${reference} has no design ${Number(index) + 1}.`);
    if (m.loc === `d${index}`) continue;
    delete m.c.jurisdictions[m.jur];
    place(dest, m.jur, m.data);
    lines.push(`${Object.values(m.data.languages ?? {})[0]?.code ?? m.jur} → ${index}`);
  }
  if (!lines.length) throw new ApiError(400, 'nothing_to_move', 'Nothing to move.');
  const removed = pruneEmptyOtherDesigns(entry);
  const no = designNumbers(ctx, reference, entry);
  const text = lines.map((l) => l.replace(/→ (\d+)$/, (_, k) => `→ design ${no(Number(k))}`)).join(', ');
  store(ctx, row, entry, { userId: user.id, ts, comment: `${cleanComment(comment) ? `${cleanComment(comment)} — ` : ''}Filed in the design of their look: ${text}${removed.length ? ` (${removed.length} empty design(s) removed)` : ''}`.slice(0, 2000) });
  return { moved: lines.length, new_designs: created.size };
}

const OWN_FIT = 0.5; // a national sign that fits its sign less than this may be misplaced
const BETTER_FIT = 0.9; // and one that fits another sign of the category this well (words only: left and right differ)
const MAX_MOVES = 80;

/** National signs of this sign that fit another sign of the same category better: their English description
 *  says (nearly) what that sign means and hardly what this one means, no country of theirs is already there.
 *  Words only, on purpose: a move changes the data, and the vectors cannot tell left from right.
 *  Grouped by target sign and by the design they leave (one move at a time on the site). */
export function reorganizeSuggestions(ctx, reference, entry) {
  const letter = letterOf(entry.category);
  if (!/^[A-H]$/.test(letter) || (!reference.startsWith('OTHER:') && !isConvention(reference))) return [];
  const own = []; // meanings of this sign, each with where it comes from
  const name = nameMeaning(entry);
  if (name) own.push({ ...name, src: 'name' });
  const units = [];
  for (const { loc, c } of placesOf(entry)) {
    for (const [jur, u] of Object.entries(c.jurisdictions)) {
      const m = textMeaning(u.description?.en);
      if (m) own.push({ ...m, src: `${loc}/${jur}` });
      units.push({ loc, jur, u, c, m, src: `${loc}/${jur}` });
    }
  }
  const mobile = units.filter((x) => x.m);
  if (!mobile.length) return [];
  const fits = new Map(mobile.map((x) => [x.src, Math.max(0, ...own.filter((o) => o.src !== x.src).map((o) => wordScore(x.m, o)))]));
  const lone = mobile.filter((x) => fits.get(x.src) < OWN_FIT);
  if (!lone.length) return [];
  const rows = ctx.db.prepare('SELECT reference, data FROM signs WHERE deleted=0 AND category IN (?, ?) AND reference<>?').all(letter, `OTHER-${letter}`, reference);
  const best = new Map(); // src -> {score, row, entry}
  for (const row of rows) {
    const e = JSON.parse(row.data);
    const jurs = jurisdictionsOf(e);
    const ms = meanings(e);
    if (!ms.length) continue;
    for (const x of lone) {
      if (jurs.has(x.jur)) continue;
      const score = Math.max(...ms.map((m) => wordScore(x.m, m)));
      const now = best.get(x.src);
      if (score >= BETTER_FIT && (!now || score > now.score || (score === now.score && isConvention(row.reference) && !isConvention(now.row.reference)))) best.set(x.src, { score, row, e });
    }
  }
  const groups = new Map();
  for (const x of lone) {
    const b = best.get(x.src);
    if (!b) continue;
    const key = `${b.row.reference}|${x.loc}`;
    let g = groups.get(key);
    if (!g) {
      const number = designNumbers(ctx, b.row.reference, b.e);
      g = {
        loc: x.loc, labels: pickLabels(x.c), from_image: firstImage(ctx, x.c.jurisdictions),
        to: { reference: b.row.reference, name: b.e.name ?? {}, image: (isConvention(b.row.reference) ? ctx.vienna.main(b.row.reference) : null) ?? firstImage(ctx, (b.e.officialSign?.designs ?? [])[0]?.jurisdictions) },
        target: targetIn(b.e, number, x.c), items: [],
      };
      groups.set(key, g);
    }
    g.items.push({ jur: x.jur, country_code: x.u.countryCode, code: Object.values(x.u.languages ?? {})[0]?.code ?? null, text: x.m.text, fit_here: Math.round(fits.get(x.src) * 100), fit_there: Math.round(b.score * 100) });
  }
  return [...groups.values()].sort((a, b) => b.items.length - a.items.length).slice(0, MAX_MOVES);
}

export function registerGraftRoutes(router) {
  // The national signs of this sign that fit another sign of the category better (see reorganizeSuggestions).
  router.add('GET', '/api/v1/signs/:ref/reorganize-analysis', async (ctx) => {
    const row = loadRow(ctx, ctx.params.ref);
    const entry = JSON.parse(row.data);
    const whole = ctx.query.get('scope') === 'category';
    send(ctx, 200, {
      items: whole ? [] : reorganizeSuggestions(ctx, row.reference, entry),
      ...(whole ? await categoryMoves(ctx, row.reference, entry) : { signs: [{ reference: row.reference, version: row.version, name: entry.name ?? {}, designs: designList(ctx, row.reference, entry), moves: await designMoves(ctx, row.reference, entry) }], complete: true }),
    });
  });

  router.add('POST', '/api/v1/signs/:ref/reorganize', async (ctx) => {
    const user = requireUser(ctx, 'moderator');
    const body = await readJson(ctx);
    rateLimit(ctx.db, `edit:${user.id}`, ctx.config.editLimit, 3600);
    if (!Number.isInteger(body.version)) throw new ApiError(400, 'missing_version', 'Send the `version` you edited, to detect concurrent edits.');
    const moves = Array.isArray(body.moves) ? body.moves : [];
    if (!moves.length || moves.length > 500) throw new ApiError(400, 'nothing_to_move', 'Choose between 1 and 500 national signs.');
    let result;
    transaction(ctx.db, () => { result = applyDesignMoves(ctx, user, ctx.params.ref, moves, { version: body.version, comment: body.comment, ts: now() }); });
    send(ctx, 200, { reference: ctx.params.ref, ...result });
  });

  router.add('GET', '/api/v1/signs/:ref/graft-analysis', (ctx) => {
    const row = loadRow(ctx, ctx.params.ref);
    const entry = JSON.parse(row.data);
    send(ctx, 200, {
      items: graftAnalysis(ctx, row.reference, entry),
      merges: mergeSuggestions(ctx, row.reference, entry),
      additions: designSuggestions(ctx, entry).slice(0, 8),
    });
  });

  router.add('POST', '/api/v1/signs/:ref/graft', async (ctx) => {
    const user = requireUser(ctx, 'moderator');
    const body = await readJson(ctx);
    rateLimit(ctx.db, `edit:${user.id}`, ctx.config.editLimit, 3600);
    const into = ctx.params.ref;
    if (!Number.isInteger(body.version)) throw new ApiError(400, 'missing_version', 'Send the `version` you edited, to detect concurrent edits.');
    const items = (Array.isArray(body.items) ? body.items : []).filter((x) => typeof x?.from === 'string' && Array.isArray(x.assignments) && x.assignments.length);
    if (!items.length) throw new ApiError(400, 'nothing_to_move', 'Tick at least one sign to graft.');
    if (items.length > MAX_ITEMS) throw new ApiError(400, 'too_many', `Graft at most ${MAX_ITEMS} signs at once.`);
    if (new Set(items.map((x) => x.from)).size !== items.length || items.some((x) => x.from === into || !x.from.startsWith('OTHER:'))) {
      throw new ApiError(400, 'invalid_items', 'Each sign is grafted once, and only OTHER signs can be grafted.');
    }
    let result;
    transaction(ctx.db, () => {
      const ts = now();
      const done = items.map((x, n) => ({
        from: x.from,
        ...mergeNational(ctx, user, x.from, into, x.assignments, { ts, comment: body.comment, version: Number.isInteger(x.version) ? x.version : undefined, intoVersion: n === 0 ? body.version : undefined }),
      }));
      const renamed = renumberOthers(ctx.db, [otherLetter(into), ...items.map((x) => otherLetter(x.from))], { userId: user.id, ts });
      result = {
        reference: renamed.get(into) ?? into,
        grafted: done.map((d) => ({ from: renamed.get(d.from) ?? d.from, moved: d.moved, deleted: d.deleted })),
        moved: done.reduce((n, d) => n + d.moved, 0),
        new_designs: done.reduce((n, d) => n + d.newDesigns.length, 0),
      };
    });
    send(ctx, 200, result);
  });
}
