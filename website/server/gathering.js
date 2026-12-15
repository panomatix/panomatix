// Applies a plan of tools/gather (plan.json): the sure groups are gathered as a moderator would do it on the
// site, the likely ones become pending proposals on the Duplicates to review page.
// A sign is found by its national codes, so the plan applies to any copy of the database whatever the current
// numbering of the OTHER signs. A sign whose national signs changed since the plan was made is left alone.
import { now, transaction } from './db.js';
import { ImageIndex, ViennaIndex } from './images.js';
import { renumberOthers } from './renumber.js';
import { gatherOrder, gatherSigns } from './routes/designs.js';
import { loadRow, writable } from './routes/units.js';
import { knownGathers, queueGather } from './routes/proposals.js';
import { knownCountryCodes } from './app.js';

const MAX_PROPOSED = 30; // as for a proposal made on the site

function codesOf(entry) {
  const places = [...(entry.officialSign?.designs ?? []), ...(entry.relatedSigns ?? [])];
  return places.flatMap((p) => Object.values(p.jurisdictions ?? {}))
    .flatMap((j) => Object.values(j.languages ?? {}).flatMap((l) => l.codes ?? []));
}

const key = (codes) => [...new Set(codes)].sort().join('\n');

/** plan member {ref, codes} -> the current reference of that sign, or null. */
function finder(db) {
  const byCodes = new Map();
  for (const row of db.prepare("SELECT reference, data FROM signs WHERE deleted=0 AND reference LIKE 'OTHER:%'").all()) {
    byCodes.set(key(codesOf(JSON.parse(row.data))), row.reference);
  }
  const vienna = db.prepare('SELECT 1 FROM signs WHERE reference=? AND deleted=0');
  return (m) => {
    if (m.ref.startsWith('VIENNA:')) return vienna.get(m.ref) ? m.ref : null;
    return m.codes.length ? byCodes.get(key(m.codes)) ?? null : null;
  };
}

export function applyGathering(db, config, plan, { dryRun = false, log = () => {} } = {}) {
  const ctx = { db, config, images: new ImageIndex(config.imagesDir, knownCountryCodes(db)), vienna: new ViennaIndex(config.viennaImagesDir) };
  const result = { groups: 0, gathered: 0, skipped: 0, proposals: 0, renumbered: 0 };
  class DryRun extends Error {}
  try {
    transaction(db, () => {
      const ts = now();
      const find = finder(db);
      const joined = new Map(); // gathered sign -> the sign it joined
      const letters = [];
      for (const g of plan.groups) {
        const refs = g.signs.map(find);
        if (refs.some((r) => !r) || refs.some((r) => joined.has(r)) || new Set(refs).size < 2) {
          result.skipped += 1;
          continue;
        }
        db.exec('SAVEPOINT grp');
        try {
          const done = gatherSigns(ctx, { id: null }, refs, { ts, comment: `Gathered automatically (score ${g.score})` });
          db.exec('RELEASE grp');
          for (const r of done.gathered) joined.set(r, done.into);
          letters.push(...done.letters);
          result.groups += 1;
          result.gathered += done.gathered.length;
        } catch (err) {
          db.exec('ROLLBACK TO grp; RELEASE grp');
          log(`skipped ${refs.join(', ')}: ${err.message}`);
          result.skipped += 1;
        }
      }
      // found before the renumbering, stored with the references after it
      const proposals = [];
      for (const p of plan.proposals) {
        const found = p.signs.map(find);
        const refs = [...new Set(found.filter(Boolean).map((r) => joined.get(r) ?? r))].slice(0, MAX_PROPOSED);
        if (found.some((r) => !r) || refs.length < 2) continue;
        try {
          const rows = refs.map((r) => loadRow(ctx, r));
          rows.forEach((row) => writable(row, undefined));
          gatherOrder(rows);
        } catch {
          continue;
        }
        proposals.push({ refs, comment: `Likely the same sign (score ${p.score}${p.why.length ? `; to check: ${p.why.join(', ')}` : ''})` });
      }
      const renamed = renumberOthers(db, letters, { ts });
      result.renumbered = renamed.size;
      const waiting = new Set(db.prepare("SELECT signs FROM gather_proposals WHERE status='pending'").all().map((r) => key(JSON.parse(r.signs))));
      const insert = db.prepare('INSERT INTO gather_proposals (signs, comment, proposed_by, created_at) VALUES (?,?,NULL,?)');
      // the surest first: the page lists them by date, then by id
      for (const p of proposals) {
        const refs = p.refs.map((r) => renamed.get(r) ?? r);
        if (waiting.has(key(refs))) continue;
        insert.run(JSON.stringify(refs), p.comment.slice(0, 2000), ts);
        result.proposals += 1;
      }
      if (dryRun) throw new DryRun();
    });
  } catch (err) {
    if (!(err instanceof DryRun)) throw err;
  }
  return result;
}

/** Put a plan of tools/gather on the To review page instead of applying it: every group (the sure ones marked
 *  sure) and every likely one becomes a pending proposal, unless the same signs already wait or were refused.
 *  Returns {added, skipped}. */
export function queuePlan(ctx, plan) {
  if (!Array.isArray(plan?.groups) || !Array.isArray(plan?.proposals)) throw new Error('Not a plan of tools/gather (groups, proposals).');
  const result = { added: 0, skipped: 0 };
  transaction(ctx.db, () => {
    const find = finder(ctx.db);
    const known = knownGathers(ctx.db);
    const take = (p, sure) => {
      const refs = [...new Set(p.signs.map(find))];
      if (refs.some((r) => !r) || refs.length < 2 || refs.length > MAX_PROPOSED) { result.skipped += 1; return; }
      try {
        const rows = refs.map((r) => loadRow(ctx, r));
        rows.forEach((row) => writable(row, undefined));
        gatherOrder(rows);
      } catch {
        result.skipped += 1;
        return;
      }
      const why = sure ? 'Same sign' : `Likely the same sign${p.why?.length ? `; to check: ${p.why.join(', ')}` : ''}`;
      if (queueGather(ctx, refs, { score: p.score ?? null, sure, comment: `${why} (score ${p.score})`, known })) result.added += 1;
      else result.skipped += 1;
    };
    plan.groups.forEach((g) => take(g, true));
    plan.proposals.forEach((p) => take(p, false));
  });
  return result;
}
