// Gathering proposed by contributors, decided by a moderator.
//   POST /api/v1/gather-proposals {signs: [refs], comment?}   any signed-in user: propose gathering these signs
//        (checked now as gather does: OTHER signs and at most one Convention sign, not deleted, one category;
//        the same set cannot wait twice).
//   GET  /api/v1/gather-proposals                               moderators: the pending proposals, with their signs
//   POST /api/v1/gather-proposals/{id}/accept {}               moderators: gather them (as gather does; the history
//        names the proposer). A sign deleted or changed since the proposal refuses it: the proposal stays pending.
//   POST /api/v1/gather-proposals/{id}/reject {}               moderators: the proposal is closed, nothing changes.
import { now, transaction } from '../db.js';
import { readJson, send } from '../http.js';
import { ApiError, rateLimit, requireUser } from '../security.js';
import { renumberOthers } from '../renumber.js';
import { gatherOrder, gatherSigns, jurisdictionsOf } from './designs.js';
import { cleanComment, firstImage, loadRow, writable } from './units.js';

const MAX_SIGNS = 30;

/** The rules a gathering must meet (see gatherOrder), checked when it is proposed and again when it is accepted. */
function checkGatherable(ctx, refs) {
  const rows = refs.map((r) => loadRow(ctx, r));
  for (const row of rows) writable(row, undefined); // a deleted sign cannot be proposed
  return gatherOrder(rows);
}

const same = (a, b) => [...a].sort().join('|') === [...b].sort().join('|');

export function registerProposalRoutes(router) {
  router.add('POST', '/api/v1/gather-proposals', async (ctx) => {
    const user = requireUser(ctx);
    const body = await readJson(ctx);
    rateLimit(ctx.db, `propose:${user.id}`, 20, 3600);
    const refs = [...new Set((Array.isArray(body?.signs) ? body.signs : []).filter((r) => typeof r === 'string'))];
    if (refs.length < 2) throw new ApiError(400, 'nothing_to_gather', 'Choose at least two signs to gather.');
    if (refs.length > MAX_SIGNS) throw new ApiError(400, 'too_many', `Propose at most ${MAX_SIGNS} signs at once.`);
    const comment = cleanComment(body.comment);
    let id;
    transaction(ctx.db, () => {
      checkGatherable(ctx, refs);
      const pending = ctx.db.prepare("SELECT signs FROM gather_proposals WHERE status='pending'").all();
      if (pending.some((p) => same(JSON.parse(p.signs), refs))) throw new ApiError(409, 'already_proposed', 'This gathering is already waiting for a moderator.');
      id = Number(ctx.db.prepare('INSERT INTO gather_proposals (signs, comment, proposed_by, created_at) VALUES (?,?,?,?)')
        .run(JSON.stringify(refs), comment, user.id, now()).lastInsertRowid);
    });
    send(ctx, 201, { id, status: 'pending' });
  });

  router.add('GET', '/api/v1/gather-proposals', (ctx) => {
    requireUser(ctx, 'moderator');
    const rows = ctx.db.prepare(`SELECT p.id, p.signs, p.comment, p.created_at, u.display_name AS proposed_by
      FROM gather_proposals p LEFT JOIN users u ON u.id = p.proposed_by WHERE p.status='pending' ORDER BY p.created_at`).all();
    const items = rows.map((p) => ({
      id: p.id, comment: p.comment, created_at: p.created_at, proposed_by: p.proposed_by ?? null,
      signs: JSON.parse(p.signs).map((reference) => {
        const row = ctx.db.prepare('SELECT category, data, deleted FROM signs WHERE reference=?').get(reference);
        if (!row) return { reference, missing: true };
        const e = JSON.parse(row.data);
        const d0 = e.officialSign?.designs?.[0];
        return {
          reference, category: row.category, name: e.name ?? {}, deleted: Boolean(row.deleted),
          countries: jurisdictionsOf(e).size, image: ctx.vienna.main(reference) ?? (d0 ? firstImage(ctx, d0.jurisdictions) : null),
        };
      }),
    }));
    send(ctx, 200, { items });
  });

  const decide = (status) => (ctx) => {
    const user = requireUser(ctx, 'moderator');
    const p = ctx.db.prepare('SELECT p.*, u.display_name AS proposer FROM gather_proposals p LEFT JOIN users u ON u.id = p.proposed_by WHERE p.id=?').get(Number(ctx.params.id));
    if (!p) throw new ApiError(404, 'not_found', 'No such proposal.');
    if (p.status !== 'pending') throw new ApiError(409, 'not_pending', 'This proposal was already decided.');
    const refs = JSON.parse(p.signs);
    let result = { id: p.id, status };
    transaction(ctx.db, () => {
      if (status === 'accepted') {
        checkGatherable(ctx, refs); // again: the signs may have changed since
        const ts = now();
        const note = `Proposed by ${p.proposer ?? 'a deleted account'}${p.comment ? `: ${p.comment}` : ''}`;
        const g = gatherSigns(ctx, user, refs, { ts, comment: note });
        const renamed = renumberOthers(ctx.db, g.letters, { userId: user.id, ts });
        result = { ...result, reference: renamed.get(g.into) ?? g.into, gathered: g.gathered };
      }
      ctx.db.prepare('UPDATE gather_proposals SET status=?, decided_by=?, decided_at=? WHERE id=?').run(status, user.id, now(), p.id);
    });
    send(ctx, 200, result);
  };
  router.add('POST', '/api/v1/gather-proposals/:id/accept', decide('accepted'));
  router.add('POST', '/api/v1/gather-proposals/:id/reject', decide('rejected'));
}
