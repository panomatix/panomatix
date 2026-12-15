// The To review page (moderators): one queue for everything waiting for a human decision.
//   gather   gather signs into one (proposed by a contributor, by the comparison of tools/gather, or found by
//            "Look for duplicates" on the site);
//   picture  a picture of road_sign_images/ without a national sign (tools/mapping): one more picture of a code,
//            or a new code next to a national sign.
// Nothing is applied before a moderator accepts it; accepting applies it at once (in the history of the signs).
//
//   GET  /api/v1/review?kind=all|gather|picture   the pending ones, surest first (60 at most), and how many
//   GET  /api/v1/review/lookup?code=fr:A14         where a national code is (to correct a picture proposal)
//   POST /api/v1/review/gather/{id}  {action: "accept"|"reject", signs?, leave?}  signs: only those (≥ 2) are gathered;
//                                    leave: the places (0, 1…) in the proposal of the signs left out
//   POST /api/v1/review/picture/{id} {action: "accept"|"reject", final?}  final: {type, code, with?, main?}
//   POST /api/v1/review/batches {file}   add a batch: proposals.json of tools/mapping or plan.json of tools/gather
//   POST /api/v1/review/scan             look for duplicates over the database and add the groups found
import { now, transaction } from '../db.js';
import { readJson, send } from '../http.js';
import { mediaUrl } from '../images.js';
import { ApiError, rateLimit, requireUser } from '../security.js';
import { renumberLater } from '../renumber.js';
import { MAPPING_FORMAT, applyMappingItem, finalOf } from '../mapping.js';
import { queuePlan } from '../gathering.js';
import { decideGather, gatherCards, knownGathers, queueGather } from './proposals.js';
import { duplicateGroups } from './duplicates.js';

const LIMIT = 60; // a page reads it again when it runs short
const CODE_RE = /^[a-z]{2}(-[a-z0-9]{1,3})?:\S{1,300}$/i;

/** Where a national code is: {code, reference, name, convention, picture}, or null. */
export function lookupCode(ctx, code) {
  if (!code || !CODE_RE.test(code)) return null;
  // the exact code first (indexed); a different case only when it is not found (a full scan)
  const find = (where, ...args) => ctx.db.prepare(`SELECT c.code, s.reference, s.data FROM sign_codes c JOIN signs s ON s.reference=c.reference
    WHERE s.deleted=0 AND ${where} LIMIT 1`).get(...args);
  const row = find('c.code=?', code) ?? find('lower(c.code)=lower(?)', code);
  if (!row) return null;
  const e = JSON.parse(row.data);
  const pic = ctx.images.lookup(row.code)[0];
  return { code: row.code, reference: row.reference, name: e.name ?? {}, convention: row.reference.startsWith('VIENNA'), picture: pic ? mediaUrl(pic) : null };
}

/** A proposal of tools/mapping as shown: what it asks for, with where it goes now. */
function placeView(ctx, p) {
  const type = p.type === 'unit' ? 'unit' : 'picture';
  const target = lookupCode(ctx, type === 'unit' ? p.with : p.code);
  // a "unit" whose code exists by now is only one more picture of it
  return { type, code: p.code, with: type === 'unit' ? p.with : null, target, exists: Boolean(lookupCode(ctx, p.code)) };
}

function pictureItem(ctx, row) {
  const item = JSON.parse(row.item);
  const f = item.florence;
  return {
    kind: 'picture', id: row.id, sure: Boolean(row.sure), score: row.confidence, reason: item.reason ?? '', created_at: row.created_at,
    image: mediaUrl(row.path), file: row.path.split('/').pop(), path: row.path, country: row.country, file_code: item.image?.file_code ?? null,
    florence: f ? { look: Object.values(f.look ?? {}).filter(Boolean), text: f.ocr || null, name: f.official_name?.en ?? null } : null,
    proposal: placeView(ctx, finalOf(item)),
    alternatives: (item.alternatives ?? []).slice(0, 6).map((a) => placeView(ctx, a)),
  };
}

function gatherItem(ctx, row) {
  const refs = JSON.parse(row.signs);
  return {
    kind: 'gather', id: row.id, sure: Boolean(row.sure), score: row.score, reason: row.comment, created_at: row.created_at,
    automatic: row.proposed_by === null, proposed_by: row.proposer ?? null, signs: gatherCards(ctx, refs),
  };
}

function addMappingBatch(ctx, user, file) {
  const result = { added: 0, skipped: 0 };
  const insert = ctx.db.prepare(`INSERT INTO picture_proposals (item_id, sha256, path, country, item, confidence, sure, created_by, created_at)
    VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(sha256) DO NOTHING`);
  transaction(ctx.db, () => {
    const ts = now();
    for (const item of file.items) {
      // what was refused or already imported stays so; a local decision becomes the proposal
      const ok = item?.image?.sha256 && item?.image?.path && ['pending', 'approved', 'corrected'].includes(item.status);
      if (!ok) { result.skipped += 1; continue; }
      const sure = item.status !== 'pending' || Boolean(item.auto);
      const n = insert.run(String(item.id ?? ''), item.image.sha256, item.image.path, String(item.image.country ?? ''), JSON.stringify(item),
        Number(item.confidence) || 0, sure ? 1 : 0, user.id, ts).changes;
      if (n) result.added += 1; else result.skipped += 1;
    }
  });
  return result;
}

export function registerReviewRoutes(router) {
  router.add('GET', '/api/v1/review', (ctx) => {
    requireUser(ctx, 'moderator');
    const kind = ctx.query.get('kind') ?? 'all';
    const counts = {
      gather: ctx.db.prepare("SELECT COUNT(*) n FROM gather_proposals WHERE status='pending'").get().n,
      picture: ctx.db.prepare("SELECT COUNT(*) n FROM picture_proposals WHERE status='pending'").get().n,
    };
    // already decided (accepted or refused)
    const done = {
      gather: ctx.db.prepare("SELECT COUNT(*) n FROM gather_proposals WHERE status<>'pending'").get().n,
      picture: ctx.db.prepare("SELECT COUNT(*) n FROM picture_proposals WHERE status<>'pending'").get().n,
    };
    const items = [];
    if (kind !== 'picture') {
      // contributors' proposals first, then the surest
      for (const row of ctx.db.prepare(`SELECT p.*, u.display_name AS proposer FROM gather_proposals p LEFT JOIN users u ON u.id = p.proposed_by
        WHERE p.status='pending' ORDER BY (p.proposed_by IS NULL), p.sure DESC, COALESCE(p.score, 0) DESC, p.created_at, p.id LIMIT ?`).all(LIMIT)) items.push(gatherItem(ctx, row));
    }
    if (kind !== 'gather') {
      for (const row of ctx.db.prepare("SELECT * FROM picture_proposals WHERE status='pending' ORDER BY sure DESC, confidence DESC, id LIMIT ?").all(LIMIT)) items.push(pictureItem(ctx, row));
    }
    const rank = (x) => (x.kind === 'gather' && !x.automatic ? 2 : 0) + (x.sure ? 1 : 0);
    items.sort((a, b) => rank(b) - rank(a) || (b.score ?? 0) - (a.score ?? 0));
    send(ctx, 200, { items: items.slice(0, LIMIT), counts, done });
  });

  router.add('GET', '/api/v1/review/lookup', (ctx) => {
    requireUser(ctx, 'moderator');
    const hit = lookupCode(ctx, (ctx.query.get('code') ?? '').trim());
    if (!hit) throw new ApiError(404, 'unknown_code', 'No sign has this code.');
    send(ctx, 200, hit);
  });

  router.add('POST', '/api/v1/review/gather/:id', async (ctx) => {
    const user = requireUser(ctx, 'moderator');
    const body = await readJson(ctx);
    rateLimit(ctx.db, `edit:${user.id}`, ctx.config.editLimit, 3600);
    if (!['accept', 'reject'].includes(body?.action)) throw new ApiError(400, 'invalid_action', 'The action is accept or reject.');
    const only = Array.isArray(body.signs) ? body.signs.filter((r) => typeof r === 'string') : null;
    const leave = Array.isArray(body.leave) ? body.leave.filter(Number.isInteger) : null;
    send(ctx, 200, decideGather(ctx, user, Number(ctx.params.id), body.action === 'accept' ? 'accepted' : 'rejected', { only, leave, later: true }));
  });

  router.add('POST', '/api/v1/review/picture/:id', async (ctx) => {
    const user = requireUser(ctx, 'moderator');
    const body = await readJson(ctx);
    rateLimit(ctx.db, `edit:${user.id}`, ctx.config.editLimit, 3600);
    if (!['accept', 'reject'].includes(body?.action)) throw new ApiError(400, 'invalid_action', 'The action is accept or reject.');
    let result;
    transaction(ctx.db, () => {
      const row = ctx.db.prepare('SELECT * FROM picture_proposals WHERE id=?').get(Number(ctx.params.id));
      if (!row) throw new ApiError(404, 'not_found', 'No such proposal.');
      if (row.status !== 'pending') throw new ApiError(409, 'not_pending', 'This proposal was already decided.');
      const ts = now();
      if (body.action === 'reject') {
        ctx.db.prepare("UPDATE picture_proposals SET status='rejected', decided_by=?, decided_at=? WHERE id=?").run(user.id, ts, row.id);
        result = { id: row.id, status: 'rejected' };
        return;
      }
      const item = JSON.parse(row.item);
      const f = body.final && typeof body.final === 'object' ? body.final : null;
      const final = f ? { ...finalOf(item), type: f.type === 'unit' ? 'unit' : 'picture', code: String(f.code ?? ''), with: f.with ? String(f.with) : null, main: Boolean(f.main) } : finalOf(item);
      let r;
      try {
        r = applyMappingItem(ctx.db, ctx.config, item, final, { userId: user.id, ts });
      } catch (err) {
        throw new ApiError(409, 'does_not_fit', err.message.replace(/^./, (c) => c.toUpperCase()));
      }
      renumberLater(ctx.db, r.letters, { userId: user.id }); // once the moderator pauses
      const outcome = r.added ? `${r.code} added` : `picture of ${r.code}`;
      ctx.db.prepare("UPDATE picture_proposals SET status='accepted', final=?, outcome=?, decided_by=?, decided_at=? WHERE id=?").run(JSON.stringify(final), outcome, user.id, ts, row.id);
      result = { id: row.id, status: 'accepted', code: r.code, added: r.added, reference: r.reference, main: Boolean(final.main), rel: r.rel };
    });
    if (result.status === 'accepted') {
      // the running site sees the picture at once
      ctx.images.attach(result.code, result.rel);
      if (result.main) ctx.images.choose({ code: result.code, path: result.rel, action: 'main' });
    }
    send(ctx, 200, result);
  });

  router.add('POST', '/api/v1/review/batches', async (ctx) => {
    const user = requireUser(ctx, 'moderator');
    const body = await readJson(ctx);
    rateLimit(ctx.db, `batch:${user.id}`, 60, 3600);
    const file = body?.file;
    if (file?.format === MAPPING_FORMAT && Array.isArray(file.items)) {
      send(ctx, 200, { kind: 'picture', ...addMappingBatch(ctx, user, file) });
    } else if (Array.isArray(file?.groups) && Array.isArray(file?.proposals)) {
      send(ctx, 200, { kind: 'gather', ...queuePlan(ctx, file) });
    } else {
      throw new ApiError(400, 'unknown_batch', 'This file is neither proposals.json (tools/mapping) nor plan.json (tools/gather).');
    }
  });

  router.add('POST', '/api/v1/review/scan', (ctx) => {
    const user = requireUser(ctx, 'moderator');
    rateLimit(ctx.db, `scan:${user.id}`, 30, 3600);
    const { groups } = duplicateGroups(ctx);
    let added = 0;
    transaction(ctx.db, () => {
      const known = knownGathers(ctx.db);
      for (const g of groups) {
        const refs = [g.into.reference, ...g.members.map((m) => m.reference)];
        const sure = g.members.every((m) => m.sure);
        const score = Math.min(...g.members.map((m) => m.score)) / 100;
        const why = g.members.map((m) => `${m.reference}: ${m.score >= 100 ? 'same meaning' : `meaning ${m.score} % alike`}${m.look < 100 ? `, look ${m.look} % alike` : ''}`).join('; ');
        if (queueGather(ctx, refs, { score, sure, comment: `Found by Look for duplicates — ${why}`, known })) added += 1;
      }
    });
    send(ctx, 200, { added, found: groups.length });
  });
}
