// Designs of a sign and merging of signs outside the Convention.
//   GET  /api/v1/signs/{ref}/design-suggestions
//        the looks (shape, colours, band, bar) the Convention signs of the same category use, with an official
//        picture, most used first; looks this sign already has are left out. OTHER-A gets those of VIENNA A…
//   POST /api/v1/signs/{ref}/designs {version, labels, comment}
//        add an unofficial design (versions: []): a look some countries use that the Convention does not draw.
//   PATCH /api/v1/signs/{ref}/designs/{index}, POST …/designs/{index}/merge: change a design, merge it into another.
//   POST /api/v1/signs/{ref}/merge {version, into, into_version?, assignments: [{loc, jur, design}], comment}
//        (moderators) move the national signs of an OTHER sign into another sign: `design` is the index of a
//        design of the target, or "new" (a new unofficial design with the look of the one it leaves; the
//        national signs leaving the same design share it). An OTHER sign left without any country is deleted
//        (soft, restorable), its reference kept in the target's legacy references.
//        The OTHER signs are then renumbered (see renumber.js): the answer gives the references after it.
//   GET  /api/v1/signs/{ref}/designs/{index}/similar: the designs, of any sign of the category, closest to one.
//   GET  /api/v1/signs/{ref}/near-duplicates: the signs most likely the same sign: OTHER ones of the same category
//        (any for an SD one), and the Convention signs of that category for an OTHER sign; for a Convention sign,
//        the OTHER signs that are most likely it.
//   POST /api/v1/signs/{ref}/gather {version, signs: [refs], comment}
//        (moderators) gather near-identical signs into one: the Convention sign when there is one (at most one),
//        else the classified OTHER sign with the lowest number (an unclassified SD sign only if all are); the
//        OTHER ones are deleted. One category, besides SD signs.
import { addRevision, now, storeSign, transaction } from '../db.js';
import { labelsKey } from '../images.js';
import { readJson, send } from '../http.js';
import { ApiError, rateLimit, requireUser } from '../security.js';
import { CATEGORY_NAMES, normalizeEntry, validateEntry } from '../validation.js';
import { DESIGN_LABELS, countries, newDesignFrom, place } from '../changeset.js';
import { otherLetter, renumberOthers } from '../renumber.js';
import { designNumbers, isOfficialDesign } from '../design-order.js';

export { isOfficialDesign };
import { cleanComment, container, firstImage, loadRow, panelErrors, pickLabels, pruneEmptyOtherDesigns, writable } from './units.js';

/** "VIENNA:A-01.1" / category "OTHER-A" -> "A". */
const letterOf = (entry) => entry.category?.split('-').at(-1) ?? '';

export function store(ctx, row, entry, { userId, ts, comment, deleted = false }) {
  normalizeEntry(entry);
  const errors = validateEntry(entry);
  if (errors.length) throw new ApiError(422, 'validation_failed', `${row.reference} would not match the database schema.`, { details: errors });
  storeSign(ctx.db, entry, { version: row.version + 1, userId, ts, deleted, insert: false });
  ctx.images.learnEntry(entry);
  addRevision(ctx.db, { reference: row.reference, version: row.version + 1, action: deleted ? 'delete' : 'update', entry: deleted ? null : entry, comment, userId, ts });
}

export function designSuggestions(ctx, entry) {
  const letter = letterOf(entry);
  if (!/^[A-H]$/.test(letter)) return [];
  const have = new Set((entry.officialSign?.designs ?? []).map(labelsKey));
  const found = new Map(); // labels key -> suggestion
  const rows = ctx.db.prepare("SELECT reference, data FROM signs WHERE deleted=0 AND reference LIKE ? ORDER BY sort_key").all(`VIENNA:${letter}-%`);
  for (const row of rows) {
    const e = JSON.parse(row.data);
    const images = ctx.vienna.get(row.reference, e);
    (e.officialSign?.designs ?? []).forEach((d, i) => {
      const key = labelsKey(d);
      if (have.has(key)) return;
      const s = found.get(key) ?? { labels: pickLabels(d), signs: [], image: null };
      if (!s.signs.includes(row.reference)) s.signs.push(row.reference);
      // no official drawing: the picture of the first national sign classified under this design
      s.image ??= images.find((im) => im.designs.includes(i))?.url ?? firstImage(ctx, d.jurisdictions);
      found.set(key, s);
    });
  }
  return [...found.values()].sort((a, b) => b.signs.length - a.signs.length).map((s) => ({ ...s, count: s.signs.length, signs: s.signs.slice(0, 5) }));
}

/** Designs of other signs (and of this one) that look most like design i of `entry`: the ones it is most
 *  likely a duplicate of. Scored on the look (shape and colours first), the national codes they share
 *  (same country, same code: the strongest hint), the names of the signs, and the category. */
const LOOK_WEIGHTS = { shape: 3, background_color: 3, border_color: 2, symbol_color: 2, band: 1, band_color: 0.5, prohibition_bar: 1.5, bar_continuity: 0.5 };
const LOOK_TOTAL = Object.values(LOOK_WEIGHTS).reduce((a, b) => a + b, 0);
const codeBase = (c) => c.toLowerCase().replace(/[^a-z0-9:]/g, '').replace(/^([a-z-]+):/, '$1:');
const words = (name) => new Set(Object.values(name ?? {}).join(' ').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter((w) => w.length > 2));

/** How alike two looks are, 0 to 1 (shape and background colour weigh most). */
export function lookScore(a, b) {
  let look = 0;
  for (const [key, w] of Object.entries(LOOK_WEIGHTS)) if ((a[key] ?? null) === (b[key] ?? null) || (key === 'band' && (a[key] ?? 'none') === (b[key] ?? 'none'))) look += w;
  return look / LOOK_TOTAL;
}

export function similarDesigns(ctx, reference, entry, index, { limit = 8 } = {}) {
  const src = entry.officialSign?.designs?.[index];
  if (!src) return [];
  const letter = letterOf(entry);
  const srcCodes = new Map(); // country -> code bases of the design's national signs
  for (const [jur, j] of Object.entries(src.jurisdictions ?? {})) {
    srcCodes.set(jur, new Set(Object.values(j.languages ?? {}).flatMap((l) => l.codes ?? []).map(codeBase)));
  }
  const srcWords = words(entry.name);
  const rows = /^[A-H]$/.test(letter)
    ? ctx.db.prepare('SELECT reference, data FROM signs WHERE deleted=0 AND category IN (?, ?)').all(letter, `OTHER-${letter}`)
    : ctx.db.prepare('SELECT reference, data FROM signs WHERE deleted=0 AND category=?').all(entry.category);
  const out = [];
  for (const row of rows) {
    const e = row.reference === reference ? entry : JSON.parse(row.data);
    const nameWords = words(e.name);
    const common = [...srcWords].filter((w) => nameWords.has(w)).length;
    // the sign's own other designs share its name: that says nothing about them
    const nameScore = row.reference !== reference && srcWords.size && nameWords.size ? common / Math.max(srcWords.size, nameWords.size) : 0;
    let images = null;
    let number = null;
    (e.officialSign?.designs ?? []).forEach((d, k) => {
      if (row.reference === reference && k === index) return;
      const look = lookScore(d, src);
      // national codes in common: same country, same code (fr:B14 here and there)
      const shared = [];
      for (const [jur, j] of Object.entries(d.jurisdictions ?? {})) {
        const mine = srcCodes.get(jur);
        if (!mine) continue;
        for (const c of Object.values(j.languages ?? {}).flatMap((l) => l.codes ?? [])) if (mine.has(codeBase(c)) && !shared.includes(c)) shared.push(c);
      }
      const score = look * 50 + Math.min(shared.length, 3) * 15 + nameScore * 20 + (row.reference === reference ? 5 : 0);
      if (look < 0.5 && !shared.length) return; // too different to be the same sign
      images ??= ctx.vienna.get(row.reference, e);
      number ??= designNumbers(ctx, row.reference, e);
      out.push({
        reference: row.reference, name: e.name ?? {}, design: k, number: number(k), labels: pickLabels(d), score: Math.round(score),
        countries: Object.keys(d.jurisdictions ?? {}).length,
        image: images.find((im) => im.designs.includes(k))?.url ?? firstImage(ctx, d.jurisdictions),
        reasons: { same_look: look === 1, look: Math.round(look * 100), shared_codes: shared.slice(0, 5), close_name: nameScore >= 0.5, same_sign: row.reference === reference },
      });
    });
  }
  return out.sort((a, b) => b.score - a.score || b.countries - a.countries).slice(0, limit);
}

/** OTHER signs of the same category that are most likely the same sign as `entry`: they share a look, no
 *  country has both (a country has one sign per meaning) and they mean the same thing — the English name
 *  when it is a real one (most are "Finland sign C14", which says nothing), or the English description of
 *  any of their national signs. `score` is the overlap of the closest two texts (1: the same words). */
const AUTO_NAME = /^.+ sign \S+$/;
const STOP_WORDS = new Set(['the', 'of', 'a', 'an', 'and', 'or', 'to', 'for', 'on', 'in', 'at', 'is', 'be', 'used', 'sign', 'signs', 'road', 'with', 'by', 'this', 'that', 'n', 'vehicles', 'alt', 'na']);
// imported descriptions carry wiki leftovers ("alt=", "Ferry}}", "N/A Keep right") and some only say where a
// sign is used ("Regulatory road sign in Québec."): that is no meaning
const GENERIC_TEXT = /\bsigns? (?:in|used|of)\b/i;
const cleanText = (text) => {
  const t = (text ?? '').replace(/[{}]+|\balt=|^\s*N\/A\b/gi, '').trim();
  return GENERIC_TEXT.test(t) ? '' : t;
};
// a plural is the same word ("crossings" = "crossing")
const stem = (w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
const meaningWords = (text) => new Set(text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter((w) => w && !STOP_WORDS.has(w)).map(stem));
const places = (e) => [...(e.officialSign?.designs ?? []), ...(e.relatedSigns ?? [])];

/** One text as a meaning ({words, text}), or null when it says nothing (empty, too long, only where a sign is used). */
export function textMeaning(raw) {
  const text = cleanText(raw);
  if (!text || text.length > 200) return null;
  const words = meaningWords(text);
  return words.size ? { words, text } : null;
}

/** The English name of a sign as a meaning, unless it is an automatic one ("Finland sign C14"). */
export const nameMeaning = (e) => (AUTO_NAME.test(e.name?.en ?? '') ? null : textMeaning(e.name?.en ?? ''));

/** How alike two meanings are, 0 to 1: the share of words they have in common. */
export const wordScore = (a, b) => {
  const common = [...a.words].filter((w) => b.words.has(w)).length;
  return common / (a.words.size + b.words.size - common);
};

export function meanings(e) {
  const out = new Map(); // words key -> {words, text}
  const add = (raw) => {
    const text = cleanText(raw);
    if (!text || text.length > 200) return;
    const w = meaningWords(text);
    if (w.size) out.set([...w].sort().join(' '), { words: w, text });
  };
  const name = e.name?.en ?? '';
  if (!AUTO_NAME.test(name)) add(name);
  for (const c of places(e)) for (const u of Object.values(c.jurisdictions ?? {})) add(u.description?.en);
  return [...out.values()];
}

export const jurisdictionsOf = (e) => new Set(places(e).flatMap((c) => Object.keys(c.jurisdictions ?? {})));

export const UNCLASSIFIED = 'OTHER-SD';

/** A Convention sign other signs can be gathered into (not one of the signs dropped since 2006). */
export const isConvention = (ref) => ref.startsWith('VIENNA:');

export function nearDuplicates(ctx, reference, entry, { min = 0.75, limit = 20 } = {}) {
  const vienna = isConvention(reference);
  if (!vienna && !reference.startsWith('OTHER:')) return [];
  const mine = meanings(entry);
  if (!mine.length) return [];
  const looks = new Set((entry.officialSign?.designs ?? []).map(labelsKey));
  const jurs = jurisdictionsOf(entry);
  const out = [];
  // an unclassified sign (SD) is looked for in every category, and a classified one among the unclassified too:
  // gathering them classifies it
  // a Convention sign (category "C") is looked for among the OTHER signs of its category ("OTHER-C") and the
  // unclassified ones; an OTHER sign among the Convention signs of its category too
  const letter = letterOf(entry);
  const rows = entry.category === UNCLASSIFIED
    ? ctx.db.prepare("SELECT reference, data FROM signs WHERE deleted=0 AND (reference LIKE 'OTHER:%' OR reference LIKE 'VIENNA:%') AND reference<>?").all(reference)
    : vienna
      ? ctx.db.prepare("SELECT reference, data FROM signs WHERE deleted=0 AND category IN (?, ?) AND reference LIKE 'OTHER:%'").all(`OTHER-${letter}`, UNCLASSIFIED)
      : ctx.db.prepare("SELECT reference, data FROM signs WHERE deleted=0 AND category IN (?, ?, ?) AND (reference LIKE 'OTHER:%' OR reference LIKE 'VIENNA:%') AND reference<>?")
        .all(entry.category, UNCLASSIFIED, letter, reference);
  for (const row of rows) {
    const e = JSON.parse(row.data);
    const sameLooks = (e.officialSign?.designs ?? []).filter((d) => looks.has(labelsKey(d))).length;
    // the looks of unclassified signs are often incomplete: a close look is enough when one of the two is one
    if (!(e.officialSign?.designs ?? []).length) continue;
    const unclassified = entry.category === UNCLASSIFIED || e.category === UNCLASSIFIED;
    let closest = { look: sameLooks ? 1 : 0, design: (e.officialSign?.designs ?? []).find((d) => looks.has(labelsKey(d))) };
    if (!sameLooks && unclassified) {
      for (const d of e.officialSign?.designs ?? []) {
        for (const m of entry.officialSign?.designs ?? []) {
          const look = lookScore(d, m);
          if (look > closest.look) closest = { look, design: d };
        }
      }
    }
    if (closest.look < (unclassified ? 0.6 : 1)) continue;
    const theirs = jurisdictionsOf(e);
    if ([...theirs].some((j) => jurs.has(j))) continue;
    let best = { score: 0 };
    for (const a of mine) {
      for (const b of meanings(e)) {
        const common = [...a.words].filter((w) => b.words.has(w)).length;
        const score = common / (a.words.size + b.words.size - common);
        if (score > best.score) best = { score, mine: a.text, theirs: b.text };
      }
    }
    if (best.score < min) continue;
    const d0 = closest.design;
    out.push({
      reference: row.reference, category: e.category, name: e.name ?? {}, countries: theirs.size, same_looks: sameLooks,
      look: Math.round(closest.look * 100),
      score: Math.round(best.score * 100), text: best.theirs, my_text: best.mine,
      image: (isConvention(row.reference) ? ctx.vienna.main(row.reference) : null) ?? firstImage(ctx, d0.jurisdictions), labels: pickLabels(d0),
      convention: isConvention(row.reference),
    });
  }
  return out.sort((a, b) => b.score - a.score || b.countries - a.countries).slice(0, limit);
}

/** "OTHER:C25" -> 25 (the OTHER signs are numbered by their number of countries: the lowest is the most used). */
export const otherNumber = (ref) => Number(/(\d+)$/.exec(ref)?.[1] ?? Infinity);

/** Move every national sign of `src` into `dst`: into the design with the same look, or a new unofficial
 *  design per place of `src` without one. Returns the lines for the history. */
function moveEverything(src, dst, { closest = false } = {}) {
  const moved = [];
  for (const c of places(src)) {
    let index = dst.officialSign.designs.findIndex((d) => labelsKey(d) === labelsKey(c));
    // into a Convention sign, a look that is only close (an unclassified sign's, often incomplete) joins the
    // closest design rather than adding one
    if (index < 0 && closest) {
      let best = { look: MIN_CLOSE_LOOK - 1e-9, i: -1 };
      dst.officialSign.designs.forEach((d, i) => { const look = lookScore(c, d); if (look > best.look) best = { look, i }; });
      index = best.i;
    }
    for (const [jur, data] of Object.entries(c.jurisdictions ?? {})) {
      if (index < 0) {
        dst.officialSign.designs.push(newDesignFrom(pickLabels(c), Array.isArray(c.versions) ? { ...Object.fromEntries(Object.entries(c).filter(([k]) => k !== 'jurisdictions')), versions: [] } : null));
        index = dst.officialSign.designs.length - 1;
      }
      const how = place(dst.officialSign.designs[index], jur, data);
      const code = Object.values(data.languages ?? {})[0]?.code ?? jur;
      moved.push({ code, index, how });
    }
    c.jurisdictions = {};
  }
  return moved;
}

const MIN_CLOSE_LOOK = 0.6;

/** The signs of a gathering in order, the one they join first: the Convention sign when there is one, else the
 *  classified OTHER sign with the lowest number (an unclassified one only if all are). Throws when they cannot
 *  be gathered: a sign neither OTHER nor of the Convention, two Convention signs, two categories (the
 *  unclassified signs aside; "C" and "OTHER-C" are one), or a deleted sign. */
export function gatherOrder(rows) {
  for (const row of rows) {
    if (!row.reference.startsWith('OTHER:') && !isConvention(row.reference)) throw new ApiError(400, 'not_other', `${row.reference} cannot be gathered: only signs outside the Convention, and a Convention sign to gather them into.`);
  }
  const conventions = rows.filter((row) => isConvention(row.reference));
  if (conventions.length > 1) throw new ApiError(400, 'two_conventions', `${conventions.map((r) => r.reference).join(' and ')} are both Convention signs: gather signs into one of them only.`);
  const letters = [...new Set(rows.map((row) => row.category).filter((c) => c !== UNCLASSIFIED).map((c) => c.split('-').at(-1)))];
  if (letters.length > 1) throw new ApiError(400, 'other_category', `These signs are in different categories (${letters.join(', ')}): gather signs of one category only.`);
  const rank = (row) => (isConvention(row.reference) ? 0 : row.category === UNCLASSIFIED ? 2 : 1);
  return [...rows].sort((a, b) => rank(a) - rank(b) || otherNumber(a.reference) - otherNumber(b.reference));
}

/** Gather the signs `refs` into one (see gatherOrder; inside a transaction; the caller renumbers the OTHER
 *  signs of `letters` afterwards). */
export function gatherSigns(ctx, user, refs, { ts, version, versionOf, comment }) {
  const rows = gatherOrder(refs.map((r) => loadRow(ctx, r)));
  for (const row of rows) writable(row, row.reference === versionOf ? version : undefined);
  const entries = new Map(rows.map((row) => [row.reference, JSON.parse(row.data)]));
  const [tRow, ...others] = rows;
  const dst = entries.get(tRow.reference);
  const note = cleanComment(comment);
  const arrived = [];
  for (const row of others) {
    const src = entries.get(row.reference);
    const moved = moveEverything(src, dst, { closest: isConvention(tRow.reference) });
    arrived.push({ from: row.reference, moved });
    pruneEmptyOtherDesigns(src);
    if (!(dst.legacyReferences ?? []).includes(row.reference)) dst.legacyReferences = [...(dst.legacyReferences ?? []), row.reference];
    store(ctx, row, src, { userId: user.id, ts, deleted: true, comment: `${note ? `${note} — ` : ''}Near-identical sign: gathered into ${tRow.reference}` });
  }
  const no = designNumbers(ctx, tRow.reference, dst);
  const lines = arrived.map((a) => `${a.from}: ${a.moved.map((m) => `${m.code} → design ${no(m.index)}${m.how === 'added' ? '' : ' (merged with the existing national sign)'}`).join(', ')}`);
  store(ctx, tRow, dst, { userId: user.id, ts, comment: `${note ? `${note} — ` : ''}Gathered near-identical signs: ${lines.join('; ')}`.slice(0, 2000) });
  return { into: tRow.reference, gathered: others.map((r) => r.reference), letters: rows.map((row) => otherLetter(row.reference)) };
}

/** Move national signs of the OTHER sign `from` into `into` (inside a transaction; the caller renumbers the OTHER
 *  signs afterwards). `assignments`: [{loc, jur, design}], `design` an index of `into` or "new" (a new unofficial
 *  design with the look of the place it leaves, shared by the national signs leaving the same place).
 *  A `from` left without any country is deleted (restorable) and kept in the legacy references of `into`. */
export function mergeNational(ctx, user, from, into, assignments, { ts, comment, version, intoVersion }) {
  const row = loadRow(ctx, from);
  writable(row, version);
  const tRow = loadRow(ctx, into);
  writable(tRow, intoVersion);
  const src = JSON.parse(row.data);
  const dst = JSON.parse(tRow.data);
  const created = new Map(); // source loc -> index of the new design in the target
  const moved = [];
  // Read every national sign first: removing one must not shift the places of the others.
  const picked = assignments.map((a) => {
    if (!a || typeof a.jur !== 'string') throw new ApiError(400, 'invalid_assignment', 'Each assignment needs loc, jur and design.');
    const { c } = container(src, a.loc);
    const data = c.jurisdictions[a.jur];
    if (!data) throw new ApiError(404, 'not_found', `${a.jur} has no national sign in ${a.loc} of ${from}.`);
    return { ...a, c, data };
  });
  for (const a of picked) {
    let index = a.design;
    if (index === 'new') {
      if (!created.has(a.loc)) {
        const template = Object.fromEntries(Object.entries(a.c).filter(([k]) => k !== 'jurisdictions'));
        dst.officialSign.designs.push(newDesignFrom(pickLabels(a.c), Array.isArray(a.c.versions) ? { ...template, versions: [] } : null));
        created.set(a.loc, dst.officialSign.designs.length - 1);
      }
      index = created.get(a.loc);
    }
    const d = Number.isInteger(index) ? dst.officialSign.designs[index] : null;
    if (!d) throw new ApiError(400, 'unknown_design', `${into} has no design ${Number(index) + 1}.`);
    delete a.c.jurisdictions[a.jur];
    const how = place(d, a.jur, a.data);
    const code = Object.values(a.data.languages ?? {})[0]?.code ?? a.jur;
    moved.push({ code, index, how });
  }
  pruneEmptyOtherDesigns(src);
  const no = designNumbers(ctx, into, dst);
  const lines = moved.map((m) => `${m.code} → design ${no(m.index)}${m.how === 'added' ? '' : ' (merged with the existing national sign)'}`);
  const empty = countries(src).size === 0;
  if (empty && !(dst.legacyReferences ?? []).includes(from)) dst.legacyReferences = [...(dst.legacyReferences ?? []), from];
  const note = cleanComment(comment);
  store(ctx, tRow, dst, { userId: user.id, ts, comment: `${note ? `${note} — ` : ''}Merged from ${from}: ${lines.join(', ')}`.slice(0, 2000) });
  store(ctx, row, src, {
    userId: user.id, ts, deleted: empty,
    comment: `${note ? `${note} — ` : ''}${moved.length} national sign(s) moved to ${into}${empty ? `; no country left: merged into ${into}` : ''}`,
  });
  return { moved: moved.length, deleted: empty, newDesigns: [...created.values()] };
}

/** The designs the Convention draws (their official pictures are tied to their look) are moderators' business;
 *  any other design (e.g. one only some countries use) is open to contributors. */
function mayChange(ctx, user, row, entry, i, what) {
  if (isOfficialDesign(ctx, row.reference, entry, i) && !['moderator', 'admin'].includes(user.role)) {
    throw new ApiError(403, 'forbidden', `A design drawn by the Convention can only be ${what} by a moderator.`);
  }
}

/** A design drawn by the Vienna Convention stays on its sign, for everybody: it is never removed, merged into
 *  another design or moved to another sign (its national signs can still move, one by one or all together). */
function keepOfficial(ctx, row, entry, i, what) {
  if (isConvention(row.reference) && isOfficialDesign(ctx, row.reference, entry, i)) {
    throw new ApiError(403, 'official_design', `A design drawn by the Vienna Convention cannot be ${what}; move its national signs instead.`);
  }
}

/** Every national sign of design `src` joins design `dst` (a country already there: one national sign keeping
 *  everything of both, see mergeNational); legacy references, versions, notes and Wikidata ID too. */
function absorbDesign(dst, src, { versions = true } = {}) {
  let added = 0;
  let merged = 0;
  for (const [jur, data] of Object.entries(src.jurisdictions ?? {})) {
    if (place(dst, jur, data) === 'added') added += 1;
    else merged += 1;
  }
  dst.legacyReferences = [...new Set([...(dst.legacyReferences ?? []), ...(src.legacyReferences ?? [])])];
  if (versions) dst.versions = [...new Set([...(dst.versions ?? []), ...(src.versions ?? [])])].sort();
  const notes = [...new Set([...(dst.notes ?? []), ...(src.notes ?? [])])].slice(0, 50);
  if (notes.length) dst.notes = notes;
  if ((!dst.wikidata || dst.wikidata === EMPTY_WIKIDATA) && src.wikidata && src.wikidata !== EMPTY_WIKIDATA) dst.wikidata = src.wikidata;
  return { added, merged };
}

/** A free reference for a new OTHER sign of this letter (renumberOthers then gives it its place). */
function newOtherReference(db, letter) {
  const nums = db.prepare('SELECT reference FROM signs WHERE reference LIKE ?').all(`OTHER:${letter}%`)
    .filter((r) => otherLetter(r.reference) === letter).map((r) => Number(/(\d+)$/.exec(r.reference)?.[1] ?? 0));
  return `OTHER:${letter}${Math.max(0, ...nums) + 1}`;
}

const lookOf = (d) => DESIGN_LABELS.map((k) => d[k]).filter((v) => v && v !== 'none').join(' ');
const EMPTY_WIKIDATA = 'QXXXXXXX';

export function registerDesignRoutes(router) {
  // Change a design: its look (labels), whether it is mirrored, its notes.
  //   PATCH /api/v1/signs/{ref}/designs/{index} {version, labels?, mirrored?, notes?, comment}
  router.add('PATCH', '/api/v1/signs/:ref/designs/:index', async (ctx) => {
    const user = requireUser(ctx);
    const body = await readJson(ctx);
    rateLimit(ctx.db, `edit:${user.id}`, ctx.config.editLimit, 3600);
    if (!Number.isInteger(body.version)) throw new ApiError(400, 'missing_version', 'Send the `version` you edited, to detect concurrent edits.');
    const index = Number(ctx.params.index);
    transaction(ctx.db, () => {
      const row = loadRow(ctx, ctx.params.ref);
      writable(row, body.version);
      const entry = JSON.parse(row.data);
      const designs = entry.officialSign?.designs ?? [];
      const d = Number.isInteger(index) ? designs[index] : null;
      if (!d) throw new ApiError(404, 'unknown_location', `${row.reference} has no design ${index + 1}.`);
      mayChange(ctx, user, row, entry, index, 'changed');
      const no = designNumbers(ctx, row.reference, entry);
      const before = JSON.stringify(d);
      const look = lookOf(d);
      if (body.labels && typeof body.labels === 'object') {
        const labels = pickLabels({ ...pickLabels(d), ...body.labels });
        if (!labels.shape || !labels.background_color) throw new ApiError(400, 'invalid_design', 'Give at least the shape and the background colour.');
        Object.assign(d, labels);
      }
      if (typeof body.mirrored === 'boolean') d.mirrored = body.mirrored;
      if (Array.isArray(body.notes)) {
        const notes = body.notes.map((n) => String(n).trim().slice(0, 2000)).filter(Boolean).slice(0, 50);
        if (notes.length) d.notes = notes;
        else delete d.notes;
      }
      if (JSON.stringify(d) === before) throw new ApiError(400, 'no_change', 'Nothing was changed.');
      const twin = designs.findIndex((o, k) => k !== index && labelsKey(o) === labelsKey(d));
      if (twin >= 0) throw new ApiError(409, 'design_exists', `Design ${no(twin)} already has this look: merge the two designs instead.`);
      const what = lookOf(d) === look ? 'changed' : `changed: ${look} → ${lookOf(d)}`;
      const note = cleanComment(body.comment);
      store(ctx, row, entry, { userId: user.id, ts: now(), comment: `${note ? `${note} — ` : ''}Design ${no(index)} ${what}` });
    });
    send(ctx, 200, { reference: ctx.params.ref, loc: `d${index}`, version: loadRow(ctx, ctx.params.ref).version });
  });

  // Move a design, with all its national signs, to another sign (any category), or to a new sign outside
  // the Convention in a chosen category. In the target it becomes a new design, or joins design `into`.
  //   POST /api/v1/signs/{ref}/designs/{index}/move
  //        {version, to: "VIENNA:F-01.1" | {category: "F"}, to_version?, into?: index | "new", name?, comment}
  // An OTHER sign left without any country is deleted (restorable), its reference kept by the target.
  router.add('POST', '/api/v1/signs/:ref/designs/:index/move', async (ctx) => {
    const user = requireUser(ctx);
    const body = await readJson(ctx);
    rateLimit(ctx.db, `edit:${user.id}`, ctx.config.editLimit, 3600);
    if (!Number.isInteger(body.version)) throw new ApiError(400, 'missing_version', 'Send the `version` you edited, to detect concurrent edits.');
    const index = Number(ctx.params.index);
    const toNew = body.to && typeof body.to === 'object' ? String(body.to.category ?? '') : null;
    if (toNew !== null && !(toNew in CATEGORY_NAMES)) throw new ApiError(400, 'invalid_category', 'Choose a category: A to H, S or SD.');
    const toRef = toNew === null && typeof body.to === 'string' ? body.to : '';
    if (toNew === null && (!toRef || toRef === ctx.params.ref)) throw new ApiError(400, 'invalid_target', 'Choose another sign, or a category for a new sign.');
    const ts = now();
    let result;
    transaction(ctx.db, () => {
      const row = loadRow(ctx, ctx.params.ref);
      writable(row, body.version);
      const entry = JSON.parse(row.data);
      const designs = entry.officialSign?.designs ?? [];
      const src = Number.isInteger(index) ? designs[index] : null;
      if (!src) throw new ApiError(404, 'unknown_location', `${row.reference} has no design ${index + 1}.`);
      mayChange(ctx, user, row, entry, index, 'moved');
      keepOfficial(ctx, row, entry, index, 'moved');
      const no = designNumbers(ctx, row.reference, entry);
      // the design as it is, without the Convention versions: the target sign does not draw it
      const moving = { ...structuredClone(src), versions: [] };
      let tRow = null;
      let target;
      if (toNew !== null) {
        const name = typeof body.name === 'string' && body.name.trim() ? { en: body.name.trim().slice(0, 300) } : structuredClone(entry.name ?? {});
        target = {
          reference: newOtherReference(ctx.db, toNew), category: `OTHER-${toNew}`, legacyReferences: [], wikidata: EMPTY_WIKIDATA,
          name, description: structuredClone(entry.description ?? {}), note: 'National sign without a Vienna 2023 equivalent.',
          relatedSigns: [], officialSign: { designs: [], additional: { top: [], bottom: [] } },
        };
      } else {
        tRow = loadRow(ctx, toRef);
        writable(tRow, Number.isInteger(body.to_version) ? body.to_version : undefined);
        target = JSON.parse(tRow.data);
      }
      const tDesigns = target.officialSign.designs;
      let into = body.into;
      if (into === undefined || into === null) {
        const same = tDesigns.findIndex((d) => labelsKey(d) === labelsKey(moving));
        into = same >= 0 ? same : 'new';
      }
      let added = 0;
      let merged = 0;
      if (into === 'new') {
        tDesigns.push(moving);
        into = tDesigns.length - 1;
        added = Object.keys(moving.jurisdictions ?? {}).length;
      } else {
        if (!Number.isInteger(into) || !tDesigns[into]) throw new ApiError(400, 'unknown_design', `${target.reference} has no design ${Number(into) + 1}.`);
        ({ added, merged } = absorbDesign(tDesigns[into], moving, { versions: false }));
      }
      // the panels of the national signs that came: admissible on the target sign?
      for (const jur of Object.keys(moving.jurisdictions ?? {})) {
        const data = tDesigns[into].jurisdictions?.[jur];
        if (data) panelErrors(ctx, target, data, `$.officialSign.designs[${into}].jurisdictions.${jur}`);
      }
      designs.splice(index, 1);
      const empty = row.reference.startsWith('OTHER:') && countries(entry).size === 0;
      if (empty) target.legacyReferences = [...new Set([...(target.legacyReferences ?? []), row.reference])];
      const note = cleanComment(body.comment);
      const what = `design ${no(index)} (${lookOf(src)}, ${added + merged} national sign(s))`;
      const intoNo = designNumbers(ctx, target.reference, target)(into);
      if (tRow) {
        store(ctx, tRow, target, { userId: user.id, ts, comment: `${note ? `${note} — ` : ''}${what} moved from ${row.reference} into design ${intoNo}${merged ? `; ${merged} joined the same country's national sign` : ''}` });
      } else {
        normalizeEntry(target);
        const errors = validateEntry(target);
        if (errors.length) throw new ApiError(422, 'validation_failed', `${target.reference} would not match the database schema.`, { details: errors });
        storeSign(ctx.db, target, { version: 1, userId: user.id, ts, insert: true });
        ctx.images.learnEntry(target);
        addRevision(ctx.db, { reference: target.reference, version: 1, action: 'create', entry: target, comment: `${note ? `${note} — ` : ''}New sign for ${what} of ${row.reference}`, userId: user.id, ts });
      }
      store(ctx, row, entry, { userId: user.id, ts, deleted: empty, comment: `${note ? `${note} — ` : ''}Design ${no(index)} moved to ${target.reference}${empty ? `; no country left: merged into ${target.reference}` : ''}` });
      const renamed = renumberOthers(ctx.db, [otherLetter(row.reference), otherLetter(target.reference)], { userId: user.id, ts });
      result = { reference: renamed.get(target.reference) ?? target.reference, loc: `d${into}`, from: renamed.get(row.reference) ?? row.reference, deleted: empty, moved: added + merged, merged };
    });
    send(ctx, 200, result);
  });

  // Merge a design into another design of the same sign: its national signs join the other one (a country
  // already there becomes one national sign with both codes), its legacy references, versions and notes too;
  // then it is removed.
  //   POST /api/v1/signs/{ref}/designs/{index}/merge {version, into, comment}
  router.add('POST', '/api/v1/signs/:ref/designs/:index/merge', async (ctx) => {
    const user = requireUser(ctx);
    const body = await readJson(ctx);
    rateLimit(ctx.db, `edit:${user.id}`, ctx.config.editLimit, 3600);
    if (!Number.isInteger(body.version)) throw new ApiError(400, 'missing_version', 'Send the `version` you edited, to detect concurrent edits.');
    const index = Number(ctx.params.index);
    const into = body.into;
    if (index === into) throw new ApiError(400, 'same_location', 'Choose another design to merge into.');
    let result;
    transaction(ctx.db, () => {
      const row = loadRow(ctx, ctx.params.ref);
      writable(row, body.version);
      const entry = JSON.parse(row.data);
      const designs = entry.officialSign?.designs ?? [];
      const src = Number.isInteger(index) ? designs[index] : null;
      const dst = Number.isInteger(into) ? designs[into] : null;
      if (!src) throw new ApiError(404, 'unknown_location', `${row.reference} has no design ${index + 1}.`);
      if (!dst) throw new ApiError(400, 'unknown_design', `${row.reference} has no design ${Number(into) + 1}.`);
      mayChange(ctx, user, row, entry, index, 'merged');
      keepOfficial(ctx, row, entry, index, 'merged');
      const no = designNumbers(ctx, row.reference, entry);
      const { added, merged } = absorbDesign(dst, src);
      designs.splice(index, 1);
      const left = into > index ? into - 1 : into;
      const moved = added + merged ? ` (${added + merged} national sign(s)${merged ? `, ${merged} joined to the same country's` : ''})` : '';
      const note = cleanComment(body.comment);
      store(ctx, row, entry, { userId: user.id, ts: now(), comment: `${note ? `${note} — ` : ''}Design ${no(index)} (${lookOf(src)}) merged into design ${no(into)} (${lookOf(dst)})${moved}` });
      result = { reference: row.reference, loc: `d${left}`, moved: added + merged, merged };
    });
    send(ctx, 200, { ...result, version: loadRow(ctx, result.reference).version });
  });

  // Remove a design; its national signs are moved to another place of the same sign (`to`: "d1", "r0"…;
  // a country already there is merged into it) or removed with it (`national: "delete"`).
  // The designs drawn by the Convention are kept for moderators.
  router.add('DELETE', '/api/v1/signs/:ref/designs/:index', async (ctx) => {
    const user = requireUser(ctx);
    const body = await readJson(ctx);
    rateLimit(ctx.db, `edit:${user.id}`, ctx.config.editLimit, 3600);
    if (!Number.isInteger(body.version)) throw new ApiError(400, 'missing_version', 'Send the `version` you edited, to detect concurrent edits.');
    const index = Number(ctx.params.index);
    const national = body.national === 'delete' ? 'delete' : 'move';
    const ts = now();
    let result;
    transaction(ctx.db, () => {
      const row = loadRow(ctx, ctx.params.ref);
      writable(row, body.version);
      const entry = JSON.parse(row.data);
      const designs = entry.officialSign?.designs ?? [];
      const d = Number.isInteger(index) ? designs[index] : null;
      if (!d) throw new ApiError(404, 'unknown_location', `${row.reference} has no design ${index + 1}.`);
      mayChange(ctx, user, row, entry, index, 'removed');
      keepOfficial(ctx, row, entry, index, 'removed');
      const no = designNumbers(ctx, row.reference, entry);
      const units = Object.entries(d.jurisdictions ?? {});
      let where = '';
      if (units.length && national === 'move') {
        if (body.to === `d${index}`) throw new ApiError(400, 'same_location', 'Choose another place for its national signs.');
        const dest = container(entry, body.to);
        for (const [jur, data] of units) place(dest.c, jur, data);
        where = ` (${units.length} national sign(s) moved to ${dest.kind === 'design' ? `design ${no(dest.index)}` : `related sign ${dest.index + 1}`})`;
      } else if (units.length) {
        where = ` (with its ${units.length} national sign(s): ${units.map(([, j]) => Object.values(j.languages ?? {})[0]?.code ?? j.countryCode).join(', ')})`;
      }
      designs.splice(index, 1);
      store(ctx, row, entry, { userId: user.id, ts, comment: `${cleanComment(body.comment) ? `${cleanComment(body.comment)} — ` : ''}Design ${no(index)} removed${where}` });
      // the number of countries may have changed: OTHER signs are numbered by it
      const renamed = national === 'delete' ? renumberOthers(ctx.db, [otherLetter(row.reference)], { userId: user.id, ts }) : new Map();
      result = { reference: renamed.get(row.reference) ?? row.reference };
    });
    send(ctx, 200, { ...result, version: loadRow(ctx, result.reference).version });
  });

  router.add('GET', '/api/v1/signs/:ref/designs/:index/similar', (ctx) => {
    const row = loadRow(ctx, ctx.params.ref);
    const index = Number(ctx.params.index);
    const entry = JSON.parse(row.data);
    if (!Number.isInteger(index) || !entry.officialSign?.designs?.[index]) throw new ApiError(404, 'unknown_location', `${row.reference} has no design ${index + 1}.`);
    send(ctx, 200, { items: similarDesigns(ctx, row.reference, entry, index) });
  });

  router.add('GET', '/api/v1/signs/:ref/near-duplicates', (ctx) => {
    const row = loadRow(ctx, ctx.params.ref);
    send(ctx, 200, { items: nearDuplicates(ctx, row.reference, JSON.parse(row.data)) });
  });

  // Gather near-identical OTHER signs of one category (and unclassified ones, SD) into the classified one with the
// lowest number (the most used):
  // every national sign of the others joins it, and the others, then empty, are deleted (restorable).
  router.add('POST', '/api/v1/signs/:ref/gather', async (ctx) => {
    const user = requireUser(ctx, 'moderator');
    const body = await readJson(ctx);
    rateLimit(ctx.db, `edit:${user.id}`, ctx.config.editLimit, 3600);
    const refs = [...new Set([ctx.params.ref, ...(Array.isArray(body.signs) ? body.signs : [])].filter((r) => typeof r === 'string'))];
    if (refs.length < 2) throw new ApiError(400, 'nothing_to_gather', 'Choose at least one other sign to gather with this one.');
    if (refs.length > 30) throw new ApiError(400, 'too_many', 'Gather at most 30 signs at once.');
    let result;
    transaction(ctx.db, () => {
      const ts = now();
      const g = gatherSigns(ctx, user, refs, { ts, version: Number.isInteger(body.version) ? body.version : undefined, versionOf: ctx.params.ref, comment: body.comment });
      const renamed = renumberOthers(ctx.db, g.letters, { userId: user.id, ts });
      result = { reference: renamed.get(g.into) ?? g.into, gathered: g.gathered, deleted: g.gathered.includes(ctx.params.ref) };
    });
    send(ctx, 200, result);
  });

  router.add('GET', '/api/v1/signs/:ref/design-suggestions', (ctx) => {
    const row = loadRow(ctx, ctx.params.ref);
    send(ctx, 200, { items: designSuggestions(ctx, JSON.parse(row.data)) });
  });

  router.add('POST', '/api/v1/signs/:ref/designs', async (ctx) => {
    const user = requireUser(ctx);
    const body = await readJson(ctx);
    rateLimit(ctx.db, `edit:${user.id}`, ctx.config.editLimit, 3600);
    if (!Number.isInteger(body.version)) throw new ApiError(400, 'missing_version', 'Send the `version` you edited, to detect concurrent edits.');
    const labels = body.labels && typeof body.labels === 'object' ? body.labels : {};
    if (!labels.shape || !labels.background_color) throw new ApiError(400, 'invalid_design', 'Give at least the shape and the background colour.');
    let index;
    transaction(ctx.db, () => {
      const row = loadRow(ctx, ctx.params.ref);
      writable(row, body.version);
      const entry = JSON.parse(row.data);
      const design = newDesignFrom(pickLabels(labels), null);
      if ((entry.officialSign.designs ?? []).some((d) => labelsKey(d) === labelsKey(design))) {
        throw new ApiError(409, 'design_exists', 'This sign already has a design with this look.');
      }
      entry.officialSign.designs.push(design);
      index = entry.officialSign.designs.length - 1;
      const look = DESIGN_LABELS.map((k) => design[k]).filter((v) => v && v !== 'none').join(' ');
      store(ctx, row, entry, { userId: user.id, ts: now(), comment: cleanComment(body.comment) || `Unofficial design ${designNumbers(ctx, row.reference, entry)(index)} added (${look})` });
    });
    send(ctx, 201, { reference: ctx.params.ref, loc: `d${index}`, version: loadRow(ctx, ctx.params.ref).version });
  });

  router.add('POST', '/api/v1/signs/:ref/merge', async (ctx) => {
    const user = requireUser(ctx, 'moderator');
    const body = await readJson(ctx);
    rateLimit(ctx.db, `edit:${user.id}`, ctx.config.editLimit, 3600);
    const from = ctx.params.ref;
    const into = typeof body.into === 'string' ? body.into : '';
    if (!from.startsWith('OTHER:')) throw new ApiError(400, 'not_other', 'Only a sign outside the Convention (OTHER:…) can be merged into another one.');
    if (!into || into === from) throw new ApiError(400, 'invalid_target', 'Choose another sign to merge into.');
    if (!Number.isInteger(body.version)) throw new ApiError(400, 'missing_version', 'Send the `version` you edited, to detect concurrent edits.');
    const assignments = Array.isArray(body.assignments) ? body.assignments : [];
    if (!assignments.length) throw new ApiError(400, 'nothing_to_move', 'Choose a design for at least one national sign.');
    const ts = now();
    let result;
    transaction(ctx.db, () => {
      const m = mergeNational(ctx, user, from, into, assignments, { ts, comment: body.comment, version: body.version, intoVersion: Number.isInteger(body.into_version) ? body.into_version : undefined });
      // the OTHER signs are numbered by their number of countries: that has just changed
      const renamed = renumberOthers(ctx.db, [otherLetter(from), otherLetter(into)], { userId: user.id, ts });
      result = { reference: renamed.get(into) ?? into, from: renamed.get(from) ?? from, moved: m.moved, deleted: m.deleted, new_designs: m.newDesigns.map((i) => `d${i}`) };
    });
    send(ctx, 200, result);
  });

  // Move a sign outside the Convention to another category (filed under the wrong letter): it becomes a
  // new OTHER sign of that letter (the old reference kept as a legacy reference), the old one is deleted,
  // the signs pointing at it follow, and both letters are renumbered. Moderators only.
  router.add('POST', '/api/v1/signs/:ref/category', async (ctx) => {
    const user = requireUser(ctx, 'moderator');
    const body = await readJson(ctx);
    const from = ctx.params.ref;
    const letter = typeof body.category === 'string' ? body.category.replace(/^OTHER-/, '') : '';
    if (!otherLetter(from)) throw new ApiError(400, 'not_other', 'Only a sign outside the Convention (OTHER:…) can change category.');
    if (!CATEGORY_NAMES[letter] || !/^[A-H]$/.test(letter)) throw new ApiError(400, 'invalid_category', 'Choose a category from A to H.');
    if (letter === otherLetter(from)) throw new ApiError(400, 'same_category', `${from} is already in category ${letter}.`);
    if (!Number.isInteger(body.version)) throw new ApiError(400, 'missing_version', 'Send the `version` you edited, to detect concurrent edits.');
    const ts = now();
    const note = cleanComment(body.comment);
    let result;
    transaction(ctx.db, () => {
      const row = loadRow(ctx, from);
      writable(row, body.version);
      const to = newOtherReference(ctx.db, letter);
      const entry = JSON.parse(row.data);
      entry.reference = to;
      entry.category = `OTHER-${letter}`;
      entry.legacyReferences = [...new Set([...(entry.legacyReferences ?? []), from])];
      normalizeEntry(entry);
      const errors = validateEntry(entry);
      if (errors.length) throw new ApiError(422, 'validation_failed', `${to} would not match the database schema.`, { details: errors });
      storeSign(ctx.db, entry, { version: 1, userId: user.id, ts, insert: true });
      ctx.images.learnEntry(entry);
      addRevision(ctx.db, { reference: to, version: 1, action: 'create', entry, comment: `${note ? `${note} — ` : ''}Category ${otherLetter(from)} → ${letter}: was ${from}`, userId: user.id, ts });
      store(ctx, row, JSON.parse(row.data), { userId: user.id, ts, deleted: true, comment: `${note ? `${note} — ` : ''}Category ${otherLetter(from)} → ${letter}: now ${to}` });
      // the signs pointing at it (related signs, panels…) follow
      const swap = (v) => (v === from ? to : Array.isArray(v) ? v.map(swap) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, swap(x)])) : v);
      for (const other of ctx.db.prepare('SELECT * FROM signs WHERE deleted=0 AND reference NOT IN (?, ?) AND data LIKE ?').all(from, to, `%"${from}"%`)) {
        const e = JSON.parse(other.data);
        const legacy = e.legacyReferences;
        const moved = swap(e);
        if (legacy) moved.legacyReferences = legacy;
        if (JSON.stringify(moved) !== other.data) store(ctx, other, moved, { userId: user.id, ts, comment: `${from} moved to category ${letter} as ${to}` });
      }
      const renamed = renumberOthers(ctx.db, [otherLetter(from), letter], { userId: user.id, ts });
      result = { reference: renamed.get(to) ?? to, from: renamed.get(from) ?? from, category: `OTHER-${letter}` };
    });
    send(ctx, 200, result);
  });
}
