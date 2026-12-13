// Designs of a sign and merging of signs outside the Convention.
//   GET  /api/v1/signs/{ref}/design-suggestions
//        the looks (shape, colours, band, bar) the Convention signs of the same category use, with an official
//        picture, most used first; looks this sign already has are left out. OTHER-A gets those of VIENNA A…
//   POST /api/v1/signs/{ref}/designs {version, labels, comment}
//        add an unofficial design (versions: []): a look some countries use that the Convention does not draw.
//   POST /api/v1/signs/{ref}/merge {version, into, into_version?, assignments: [{loc, jur, design}], comment}
//        (moderators) move the national signs of an OTHER sign into another sign: `design` is the index of a
//        design of the target, or "new" (a new unofficial design with the look of the one it leaves; the
//        national signs leaving the same design share it). An OTHER sign left without any country is deleted
//        (soft, restorable), its reference kept in the target's legacy references.
//        The OTHER signs are then renumbered (see renumber.js): the answer gives the references after it.
import { addRevision, now, storeSign, transaction } from '../db.js';
import { labelsKey } from '../images.js';
import { readJson, send } from '../http.js';
import { ApiError, rateLimit, requireUser } from '../security.js';
import { normalizeEntry, validateEntry } from '../validation.js';
import { DESIGN_LABELS, countries, newDesignFrom, place } from '../changeset.js';
import { otherLetter, renumberOthers } from '../renumber.js';
import { cleanComment, container, firstImage, loadRow, pruneEmptyOtherDesigns, writable } from './units.js';

/** "VIENNA:A-01.1" / category "OTHER-A" -> "A". */
const letterOf = (entry) => entry.category?.split('-').at(-1) ?? '';

const pick = (d) => Object.fromEntries(DESIGN_LABELS.map((k) => [k, k === 'band' ? (d[k] ?? 'none') : (d[k] ?? null)]));

function store(ctx, row, entry, { userId, ts, comment, deleted = false }) {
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
      const s = found.get(key) ?? { labels: pick(d), signs: [], image: null };
      if (!s.signs.includes(row.reference)) s.signs.push(row.reference);
      // no official drawing: the picture of the first national sign classified under this design
      s.image ??= images.find((im) => im.designs.includes(i))?.url ?? firstImage(ctx, d.jurisdictions);
      found.set(key, s);
    });
  }
  return [...found.values()].sort((a, b) => b.signs.length - a.signs.length).map((s) => ({ ...s, count: s.signs.length, signs: s.signs.slice(0, 5) }));
}

export function registerDesignRoutes(router) {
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
      if (row.reference.startsWith('VIENNA') && d.versions?.length && !['moderator', 'admin'].includes(user.role)) {
        throw new ApiError(403, 'forbidden', 'A design drawn by the Convention can only be removed by a moderator.');
      }
      const units = Object.entries(d.jurisdictions ?? {});
      let where = '';
      if (units.length && national === 'move') {
        if (body.to === `d${index}`) throw new ApiError(400, 'same_location', 'Choose another place for its national signs.');
        const dest = container(entry, body.to);
        for (const [jur, data] of units) place(dest.c, jur, data);
        const left = dest.kind === 'design' && dest.index > index ? dest.index - 1 : dest.index;
        where = ` (${units.length} national sign(s) moved to ${dest.kind === 'design' ? 'design' : 'related sign'} ${left + 1})`;
      } else if (units.length) {
        where = ` (with its ${units.length} national sign(s): ${units.map(([, j]) => Object.values(j.languages ?? {})[0]?.code ?? j.countryCode).join(', ')})`;
      }
      designs.splice(index, 1);
      store(ctx, row, entry, { userId: user.id, ts, comment: `${cleanComment(body.comment) ? `${cleanComment(body.comment)} — ` : ''}Design ${index + 1} removed${where}` });
      // the number of countries may have changed: OTHER signs are numbered by it
      const renamed = national === 'delete' ? renumberOthers(ctx.db, [otherLetter(row.reference)], { userId: user.id, ts }) : new Map();
      result = { reference: renamed.get(row.reference) ?? row.reference };
    });
    send(ctx, 200, { ...result, version: loadRow(ctx, result.reference).version });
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
      const design = newDesignFrom(pick(labels), null);
      if ((entry.officialSign.designs ?? []).some((d) => labelsKey(d) === labelsKey(design))) {
        throw new ApiError(409, 'design_exists', 'This sign already has a design with this look.');
      }
      entry.officialSign.designs.push(design);
      index = entry.officialSign.designs.length - 1;
      const look = DESIGN_LABELS.map((k) => design[k]).filter((v) => v && v !== 'none').join(' ');
      store(ctx, row, entry, { userId: user.id, ts: now(), comment: cleanComment(body.comment) || `Unofficial design ${index + 1} added (${look})` });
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
      const row = loadRow(ctx, from);
      writable(row, body.version);
      const tRow = loadRow(ctx, into);
      writable(tRow, Number.isInteger(body.into_version) ? body.into_version : undefined);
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
            dst.officialSign.designs.push(newDesignFrom(pick(a.c), Array.isArray(a.c.versions) ? { ...template, versions: [] } : null));
            created.set(a.loc, dst.officialSign.designs.length - 1);
          }
          index = created.get(a.loc);
        }
        const d = Number.isInteger(index) ? dst.officialSign.designs[index] : null;
        if (!d) throw new ApiError(400, 'unknown_design', `${into} has no design ${Number(index) + 1}.`);
        delete a.c.jurisdictions[a.jur];
        const how = place(d, a.jur, a.data);
        const code = Object.values(a.data.languages ?? {})[0]?.code ?? a.jur;
        moved.push(`${code} → design ${index + 1}${how === 'added' ? '' : ' (merged with the existing national sign)'}`);
      }
      pruneEmptyOtherDesigns(src);
      const empty = countries(src).size === 0;
      if (empty && !(dst.legacyReferences ?? []).includes(from)) dst.legacyReferences = [...(dst.legacyReferences ?? []), from];
      const note = cleanComment(body.comment);
      store(ctx, tRow, dst, { userId: user.id, ts, comment: `${note ? `${note} — ` : ''}Merged from ${from}: ${moved.join(', ')}`.slice(0, 2000) });
      store(ctx, row, src, {
        userId: user.id, ts, deleted: empty,
        comment: `${note ? `${note} — ` : ''}${moved.length} national sign(s) moved to ${into}${empty ? `; no country left: merged into ${into}` : ''}`,
      });
      // the OTHER signs are numbered by their number of countries: that has just changed
      const renamed = renumberOthers(ctx.db, [otherLetter(from), otherLetter(into)], { userId: user.id, ts });
      result = { reference: renamed.get(into) ?? into, from: renamed.get(from) ?? from, moved: moved.length, deleted: empty, new_designs: [...created.values()].map((i) => `d${i}`) };
    });
    send(ctx, 200, result);
  });
}
