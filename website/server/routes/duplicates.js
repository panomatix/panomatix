// Signs outside the Convention that are most likely the same sign, over the whole database (moderators).
//   GET  /api/v1/duplicates
//        {groups: [{into, members: [...]}]}: each group gathers around a Convention sign, or else the classified
//        OTHER sign with the lowest number (the one the others would join); a member says why it is proposed (same meaning, look) and
//        whether it is sure (same meaning and same look). Computed in a few seconds, then kept until the
//        signs change.
//   POST /api/v1/duplicates/gather {groups: [{signs: [refs]}], comment}
//        gather several groups in one go, each into its Convention sign or its classified sign with the lowest number; the OTHER
//        signs are renumbered once at the end. The answer gives the references after it.
import { now, transaction } from '../db.js';
import { readJson, send } from '../http.js';
import { ApiError, rateLimit, requireUser } from '../security.js';
import { DESIGN_LABELS } from '../changeset.js';
import { renumberOthers } from '../renumber.js';
import { firstImage } from './units.js';
import { coverPicture, designOrder } from '../design-order.js';
import { UNCLASSIFIED, gatherSigns, isConvention, jurisdictionsOf, lookScore, meanings, otherNumber } from './designs.js';

const MIN_MEANING = 0.75; // overlap of the words of the two closest texts
const MIN_LOOK_UNCLASSIFIED = 0.6; // with an unclassified sign (SD), whose look is often incomplete
const COMMON_WORD = 400; // a word in more signs than this does not find candidates (it is in too many)

const pick = (d) => Object.fromEntries(DESIGN_LABELS.map((k) => [k, k === 'band' ? (d[k] ?? 'none') : (d[k] ?? null)]));

/** Every pair of signs that are most likely the same sign: OTHER signs, or an OTHER sign and a Convention sign;
 *  same category (or one is unclassified), no country in both, the same meaning, the same look (a close one
 *  with an unclassified sign). */
function pairs(ctx) {
  const signs = ctx.db.prepare("SELECT reference, category, data FROM signs WHERE deleted=0 AND (reference LIKE 'OTHER:%' OR reference LIKE 'VIENNA:%')").all()
    .map((row) => {
      const e = JSON.parse(row.data);
      const designs = e.officialSign?.designs ?? [];
      return {
        ref: row.reference, category: row.category, letter: row.category.split('-').at(-1), e, designs, meanings: meanings(e),
        jurs: jurisdictionsOf(e), sd: row.category === UNCLASSIFIED, vienna: isConvention(row.reference),
      };
    })
    .filter((s) => s.meanings.length && s.designs.length);
  const index = new Map(); // word -> indexes of the signs with it
  signs.forEach((s, i) => {
    for (const w of new Set(s.meanings.flatMap((m) => [...m.words]))) {
      if (!index.has(w)) index.set(w, []);
      index.get(w).push(i);
    }
  });
  const edges = new Map(); // i -> [{j, score, look, mine, theirs, design}]
  const add = (i, edge) => { if (!edges.has(i)) edges.set(i, []); edges.get(i).push(edge); };
  signs.forEach((s, i) => {
    const seen = new Set();
    for (const w of new Set(s.meanings.flatMap((m) => [...m.words]))) {
      const list = index.get(w);
      if (list.length > COMMON_WORD) continue;
      for (const j of list) {
        if (j <= i || seen.has(j)) continue;
        seen.add(j);
        const o = signs[j];
        if (s.vienna && o.vienna) continue; // two Convention signs are never gathered
        const unclassified = s.sd || o.sd;
        if (!unclassified && s.letter !== o.letter) continue;
        if ([...o.jurs].some((x) => s.jurs.has(x))) continue;
        let best = { score: 0 };
        for (const a of s.meanings) {
          for (const b of o.meanings) {
            const common = [...a.words].filter((x) => b.words.has(x)).length;
            const score = common / (a.words.size + b.words.size - common);
            if (score > best.score) best = { score, a: a.text, b: b.text };
          }
        }
        if (best.score < MIN_MEANING) continue;
        // the closest looks of the two (the same one, or, with an unclassified sign, a close one)
        let look = { score: 0 };
        for (const x of s.designs) {
          for (const y of o.designs) {
            const v = lookScore(x, y);
            if (v > look.score) look = { score: v, x, y };
          }
        }
        if (look.score < (unclassified ? MIN_LOOK_UNCLASSIFIED : 1)) continue;
        add(i, { j, score: best.score, look: look.score, mine: best.a, theirs: best.b, design: look.y });
        add(j, { j: i, score: best.score, look: look.score, mine: best.b, theirs: best.a, design: look.x });
      }
    }
  });
  return { signs, edges };
}

/** Groups around the sign the others would join: the Convention signs first, then the classified signs, lowest
 *  number first; each takes its candidates not taken yet, leaving out one whose countries a member already has
 *  (and a Convention sign: it only receives). */
function groups(ctx) {
  const { signs, edges } = pairs(ctx);
  const rank = (s) => (s.vienna ? 0 : s.sd ? 2 : 1);
  const order = [...edges.keys()].sort((a, b) => rank(signs[a]) - rank(signs[b]) || otherNumber(signs[a].ref) - otherNumber(signs[b].ref));
  const taken = new Set();
  const card = (s, design) => ({
    reference: s.ref, category: s.category, name: s.e.name ?? {}, countries: s.jurs.size,
    labels: pick(design ?? s.designs[designOrder(ctx, s.ref, s.e)[0]]), convention: s.vienna,
    // the sign that receives shows its first design; a member shows the design that matched
    image: (design ? (s.vienna ? ctx.vienna.main(s.ref) : null) ?? firstImage(ctx, design.jurisdictions) : null) ?? coverPicture(ctx, s.ref, s.e)?.url ?? null,
  });
  const out = [];
  for (const i of order) {
    if (taken.has(i)) continue;
    const anchor = signs[i];
    const jurs = new Set(anchor.jurs);
    const members = [];
    for (const edge of edges.get(i).sort((a, b) => b.score - a.score || b.look - a.look)) {
      const o = signs[edge.j];
      if (o.vienna || taken.has(edge.j) || [...o.jurs].some((x) => jurs.has(x))) continue;
      taken.add(edge.j);
      for (const x of o.jurs) jurs.add(x);
      members.push({
        ...card(o, edge.design), score: Math.round(edge.score * 100), look: Math.round(edge.look * 100),
        text: edge.theirs, into_text: edge.mine, sure: edge.score >= 0.9 && edge.look === 1,
      });
    }
    if (!members.length) continue;
    taken.add(i);
    out.push({ into: card(anchor), members });
  }
  const best = (g) => Math.max(...g.members.map((m) => (m.sure ? 1000 : 0) + m.score + m.look / 10));
  return out.sort((a, b) => best(b) - best(a) || b.into.countries - a.into.countries);
}

// kept until a sign changes: any edit writes a revision, a renumbering a line of its own
let cache = null;
const stamp = (db) => JSON.stringify([db.prepare('SELECT MAX(rowid) AS n FROM revisions').get().n, db.prepare('SELECT MAX(rowid) AS n FROM renumberings').get().n]);

export function duplicateGroups(ctx) {
  const key = stamp(ctx.db);
  if (cache?.key !== key) cache = { key, groups: groups(ctx), at: now() };
  return cache;
}

export function registerDuplicateRoutes(router) {
  router.add('GET', '/api/v1/duplicates', (ctx) => {
    requireUser(ctx, 'moderator');
    const { groups: list, at } = duplicateGroups(ctx);
    send(ctx, 200, { groups: list, computed_at: at });
  });

  router.add('POST', '/api/v1/duplicates/gather', async (ctx) => {
    const user = requireUser(ctx, 'moderator');
    const body = await readJson(ctx);
    rateLimit(ctx.db, `edit:${user.id}`, ctx.config.editLimit, 3600);
    const list = (Array.isArray(body.groups) ? body.groups : [])
      .map((g) => [...new Set((Array.isArray(g?.signs) ? g.signs : []).filter((r) => typeof r === 'string'))])
      .filter((refs) => refs.length >= 2);
    if (!list.length) throw new ApiError(400, 'nothing_to_gather', 'Tick at least one sign to gather.');
    if (list.length > 200) throw new ApiError(400, 'too_many', 'Gather at most 200 groups at once.');
    const all = list.flat();
    if (new Set(all).size !== all.length) throw new ApiError(400, 'invalid_groups', 'A sign is in two groups.');
    let result;
    transaction(ctx.db, () => {
      const ts = now();
      const done = list.map((refs) => gatherSigns(ctx, user, refs, { ts, comment: body.comment }));
      const renamed = renumberOthers(ctx.db, done.flatMap((g) => g.letters), { userId: user.id, ts });
      result = {
        groups: done.map((g) => ({ reference: renamed.get(g.into) ?? g.into, gathered: g.gathered })),
        signs: done.reduce((n, g) => n + g.gathered.length, 0),
      };
    });
    send(ctx, 200, result);
  });
}
