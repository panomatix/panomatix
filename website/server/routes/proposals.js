// Gathering proposed by contributors, decided by a moderator.
//   POST /api/v1/gather-proposals {signs: [refs], comment?}   any signed-in user: propose gathering these signs
//        (checked now as gather does: OTHER signs and at most one Convention sign, not deleted, one category;
//        the same set cannot wait twice).
//   GET  /api/v1/gather-proposals                               moderators: the 100 first pending proposals (oldest
//        first), with their signs, and how many are pending. Those of the automatic comparison (tools/gather)
//        have no proposer: `automatic`.
//   POST /api/v1/gather-proposals/{id}/accept {}               moderators: gather them (as gather does; the history
//        names the proposer). A sign deleted or changed since the proposal refuses it: the proposal stays pending.
//   POST /api/v1/gather-proposals/{id}/reject {}               moderators: the proposal is closed, nothing changes.
import { now, transaction } from '../db.js';
import { readJson, send } from '../http.js';
import { ApiError, rateLimit, requireUser } from '../security.js';
import { renumberLater, renumberOthers } from '../renumber.js';
import { gatherOrder, gatherSigns, jurisdictionsOf } from './designs.js';
import { coverPicture } from '../design-order.js';
import { cleanComment, loadRow, writable } from './units.js';

const MAX_SIGNS = 30;
const PAGE = 100;

/** The rules a gathering must meet (see gatherOrder), checked when it is proposed and again when it is accepted. */
function checkGatherable(ctx, refs) {
  const rows = refs.map((r) => loadRow(ctx, r));
  for (const row of rows) writable(row, undefined); // a deleted sign cannot be proposed
  return gatherOrder(rows);
}

const same = (a, b) => [...a].sort().join('|') === [...b].sort().join('|');

/** Accept or reject a pending gathering proposal (moderators). On acceptance, `only` (a subset of its signs, at
 *  least two) leaves the others out. A sign deleted or changed since refuses it: the proposal stays pending. */
export function decideGather(ctx, user, id, status, { only = null, leave = null, later = false } = {}) {
  const p = ctx.db.prepare('SELECT p.*, u.display_name AS proposer FROM gather_proposals p LEFT JOIN users u ON u.id = p.proposed_by WHERE p.id=?').get(id);
  if (!p) throw new ApiError(404, 'not_found', 'No such proposal.');
  if (p.status !== 'pending') throw new ApiError(409, 'not_pending', 'This proposal was already decided.');
  let refs = JSON.parse(p.signs);
  // signs left out by their place in the proposal: still right when a renumbering renamed them meanwhile
  if (leave?.length) only = refs.filter((_, i) => !leave.includes(i));
  if (only) {
    if (!only.every((r) => refs.includes(r))) throw new ApiError(400, 'invalid_selection', 'Choose among the signs of the proposal.');
    if (new Set(only).size < 2) throw new ApiError(400, 'nothing_to_gather', 'Keep at least two signs to gather.');
    refs = [...new Set(only)];
  }
  let result = { id: p.id, status };
  transaction(ctx.db, () => {
    if (status === 'accepted') {
      checkGatherable(ctx, refs); // again: the signs may have changed since
      const ts = now();
      const by = p.proposed_by === null ? 'the automatic comparison' : p.proposer ?? 'a deleted account';
      const note = `Proposed by ${by}${p.comment ? `: ${p.comment}` : ''}`;
      const g = gatherSigns(ctx, user, refs, { ts, comment: note });
      // from the To review page: renumbered once the moderator pauses (see renumberLater)
      const renamed = later ? new Map() : renumberOthers(ctx.db, g.letters, { userId: user.id, ts });
      if (later) renumberLater(ctx.db, g.letters, { userId: user.id });
      result = { ...result, reference: renamed.get(g.into) ?? g.into, gathered: g.gathered };
    }
    ctx.db.prepare('UPDATE gather_proposals SET status=?, decided_by=?, decided_at=? WHERE id=?').run(status, user.id, now(), p.id);
  });
  return result;
}

/** The signs of a proposal as cards: the one the others join first (null if they cannot be gathered any more). */
export function gatherCards(ctx, refs) {
  let order = null;
  try { order = checkGatherable(ctx, refs).map((r) => r.reference); } catch { /* shown as it is, with why */ }
  return (order ?? refs).map((reference) => {
    const at = refs.indexOf(reference); // its place in the proposal
    const row = ctx.db.prepare('SELECT category, data, deleted FROM signs WHERE reference=?').get(reference);
    if (!row) return { reference, at, missing: true };
    const e = JSON.parse(row.data);
    return {
      reference, at, category: row.category, name: e.name ?? {}, deleted: Boolean(row.deleted),
      countries: jurisdictionsOf(e).size, image: coverPicture(ctx, reference, e)?.url ?? null,
    };
  });
}

/** Queue a gathering found by the tools (no proposer) unless the same signs already wait or were refused. */
export const setKey = (refs) => [...refs].sort().join('|');
/** Keys of the sets of signs that already wait or were refused (see queueGather). */
export const knownGathers = (db) => new Set(db.prepare("SELECT signs FROM gather_proposals WHERE status IN ('pending', 'rejected')").all().map((p) => setKey(JSON.parse(p.signs))));

export function queueGather(ctx, refs, { score = null, sure = false, comment = '', known = knownGathers(ctx.db) } = {}) {
  if (known.has(setKey(refs))) return false;
  known.add(setKey(refs));
  ctx.db.prepare('INSERT INTO gather_proposals (signs, comment, proposed_by, created_at, score, sure) VALUES (?,?,NULL,?,?,?)')
    .run(JSON.stringify(refs), String(comment).slice(0, 2000), now(), score, sure ? 1 : 0);
  return true;
}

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
    const rows = ctx.db.prepare(`SELECT p.id, p.signs, p.comment, p.created_at, p.proposed_by AS proposer_id, u.display_name AS proposed_by
      FROM gather_proposals p LEFT JOIN users u ON u.id = p.proposed_by WHERE p.status='pending' ORDER BY p.created_at, p.id LIMIT ?`).all(PAGE);
    const { total } = ctx.db.prepare("SELECT COUNT(*) AS total FROM gather_proposals WHERE status='pending'").get();
    const items = rows.map((p) => ({
      id: p.id, comment: p.comment, created_at: p.created_at, proposed_by: p.proposed_by ?? null, automatic: p.proposer_id === null,
      signs: JSON.parse(p.signs).map((reference) => {
        const row = ctx.db.prepare('SELECT category, data, deleted FROM signs WHERE reference=?').get(reference);
        if (!row) return { reference, missing: true };
        const e = JSON.parse(row.data);
        return {
          reference, category: row.category, name: e.name ?? {}, deleted: Boolean(row.deleted),
          countries: jurisdictionsOf(e).size, image: coverPicture(ctx, reference, e)?.url ?? null,
        };
      }),
    }));
    send(ctx, 200, { items, total });
  });

  const decide = (status) => (ctx) => {
    const user = requireUser(ctx, 'moderator');
    send(ctx, 200, decideGather(ctx, user, Number(ctx.params.id), status));
  };
  router.add('POST', '/api/v1/gather-proposals/:id/accept', decide('accepted'));
  router.add('POST', '/api/v1/gather-proposals/:id/reject', decide('rejected'));
}
