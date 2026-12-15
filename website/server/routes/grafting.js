// Graft the signs outside the Convention into a sign, from its page.
//   GET  /api/v1/signs/{ref}/graft-analysis
//        every OTHER sign that is likely to belong in this sign (the same meaning, a country in only one of the two),
//        with, for each of its places (its designs), the design of this sign it would join: the one with the same
//        look, a close one, or "new" (a new unofficial design with its look). Graded `sure` (same meaning, same look),
//        `likely` or `check` (the meaning only looks alike).
//   POST /api/v1/signs/{ref}/graft {version, items: [{from, version?, assignments: [{loc, jur, design}]}], comment?}
//        (moderators) move the national signs of each `from` into this sign, as merge does (design: an index of
//        this sign or "new"); a sign left without any country is deleted (restorable); the OTHER signs are
//        renumbered once at the end.
import { now, transaction } from '../db.js';
import { labelsKey } from '../images.js';
import { readJson, send } from '../http.js';
import { ApiError, rateLimit, requireUser } from '../security.js';
import { otherLetter, renumberOthers } from '../renumber.js';
import { designNumbers } from '../design-order.js';
import { UNCLASSIFIED, isConvention, jurisdictionsOf, lookScore, meanings, mergeNational } from './designs.js';
import { firstImage, loadRow, pickLabels } from './units.js';

const MIN_MEANING = 0.5; // below: nothing is said
const LIKELY = 0.75;
const SURE = 0.9;
const CLOSE_LOOK = 0.7; // a look this near joins the design as a suggestion
const MAX_CANDIDATES = 60;
const MAX_ITEMS = 30;

const letterOf = (category) => category?.split('-').at(-1) ?? '';
const placesOf = (e) => [
  ...(e.officialSign?.designs ?? []).map((c, i) => ({ loc: `d${i}`, c })),
  ...(e.relatedSigns ?? []).map((c, i) => ({ loc: `r${i}`, c })),
].filter((p) => Object.keys(p.c.jurisdictions ?? {}).length);

/** Where each place of `cand` would go in `entry`. */
function plan(ctx, reference, entry, cand) {
  const number = designNumbers(ctx, reference, entry);
  const designs = entry.officialSign?.designs ?? [];
  return placesOf(cand).map(({ loc, c }) => {
    let target = { design: 'new', kind: 'new', look: 0 };
    const same = designs.findIndex((d) => labelsKey(d) === labelsKey(c));
    if (same >= 0) target = { design: same, kind: 'same', look: 100, number: number(same) };
    else {
      let best = { look: CLOSE_LOOK - 1e-9, i: -1 };
      designs.forEach((d, i) => { const look = lookScore(d, c); if (look > best.look) best = { look, i }; });
      if (best.i >= 0) target = { design: best.i, kind: 'close', look: Math.round(best.look * 100), number: number(best.i) };
    }
    return {
      loc, labels: pickLabels(c), image: firstImage(ctx, c.jurisdictions), target,
      nationals: Object.entries(c.jurisdictions).map(([jur, d]) => ({ jur, country_code: d.countryCode, code: Object.values(d.languages ?? {})[0]?.code ?? null })),
    };
  });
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
    if (best.score < MIN_MEANING) continue;
    const places = plan(ctx, reference, entry, e);
    if (!places.length) continue;
    const allSame = places.every((p) => p.target.kind === 'same');
    out.push({
      reference: row.reference, version: row.version, category: row.category, name: e.name ?? {},
      countries: jurisdictionsOf(e).size, score: Math.round(best.score * 100), text: best.theirs, my_text: best.mine,
      grade: best.score >= SURE && allSame ? 'sure' : best.score >= LIKELY ? 'likely' : 'check',
      places, image: places[0].image,
    });
  }
  const rank = { sure: 0, likely: 1, check: 2 };
  return out.sort((a, b) => rank[a.grade] - rank[b.grade] || b.score - a.score || b.countries - a.countries).slice(0, MAX_CANDIDATES);
}

export function registerGraftRoutes(router) {
  router.add('GET', '/api/v1/signs/:ref/graft-analysis', (ctx) => {
    const row = loadRow(ctx, ctx.params.ref);
    send(ctx, 200, { items: graftAnalysis(ctx, row.reference, JSON.parse(row.data)) });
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
