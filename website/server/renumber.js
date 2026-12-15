// Numbering of the signs outside the Convention: within each letter, OTHER:A1 is the sign used by the
// most countries, then down (ties keep their former order). A deleted OTHER sign leaves the numbering:
// it becomes OTHER:A-deleted-1, -2… (a fixed name, so what points at it stays right); restored, it gets
// a number again.
// Run after a deletion, a restoration, a merge (site or reclassification). A renumbering moves the signs
// with their history, rewrites every reference to them in other signs (panels, related signs, legacy
// references) and in the pending gathering proposals, and bumps their version, so a page opened before cannot save over the sign now holding
// its old number. No revision is written for it (thousands of signs may shift): the run is logged in
// `renumberings` and the restore replays it at the same point — it only depends on the database state.
import { searchText, sortKey, transaction } from './db.js';

const NUMBERED = /^OTHER:([A-Z]+)(\d+)$/;
const ARCHIVED = /^OTHER:([A-Z]+)-deleted-(\d+)$/;

/** "OTHER:A12" / "OTHER:A-deleted-3" -> "A"; null for any other reference. */
export const otherLetter = (ref) => (NUMBERED.exec(ref ?? '') ?? ARCHIVED.exec(ref ?? ''))?.[1] ?? null;

/** Map old reference -> new reference for one letter (only the ones that change). */
function plan(db, letter) {
  const rows = db.prepare('SELECT reference, deleted, country_count FROM signs WHERE reference LIKE ?')
    .all(`OTHER:${letter}%`).filter((r) => otherLetter(r.reference) === letter);
  const num = (ref) => Number((NUMBERED.exec(ref) ?? [])[2] ?? Infinity);
  const arch = (ref) => Number((ARCHIVED.exec(ref) ?? [])[2] ?? Infinity);
  const moves = new Map();
  // an archived name is never given twice: not even one whose sign is gone but whose history is still there
  const history = db.prepare('SELECT DISTINCT reference FROM revisions WHERE reference LIKE ?').all(`OTHER:${letter}-deleted-%`)
    .filter((r) => otherLetter(r.reference) === letter);
  let k = Math.max(0, ...[...rows, ...history].map((r) => arch(r.reference)).filter(Number.isFinite));
  for (const r of rows.filter((x) => x.deleted && NUMBERED.test(x.reference)).sort((a, b) => num(a.reference) - num(b.reference))) {
    moves.set(r.reference, `OTHER:${letter}-deleted-${++k}`);
  }
  const live = rows.filter((x) => !x.deleted).sort((a, b) => b.country_count - a.country_count
    || num(a.reference) - num(b.reference) || arch(a.reference) - arch(b.reference));
  live.forEach((r, i) => { if (r.reference !== `OTHER:${letter}${i + 1}`) moves.set(r.reference, `OTHER:${letter}${i + 1}`); });
  return moves;
}

/** Replace every string equal to a moved reference, anywhere in a value. */
function rewrite(value, moves) {
  if (typeof value === 'string') return moves.get(value) ?? value;
  if (Array.isArray(value)) return value.map((v) => rewrite(v, moves));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, rewrite(v, moves)]));
  return value;
}

function apply(db, moves) {
  const versionOf = db.prepare('SELECT version FROM signs WHERE reference=?');
  // newer than the moved sign AND than whatever held its new number: stale pages get a conflict
  const versions = new Map([...moves].map(([from, to]) => [from, Math.max(versionOf.get(from).version, versionOf.get(to)?.version ?? 0) + 1]));
  // references to the moved signs held by other signs (and by the moved ones)
  const pattern = /"OTHER:[A-Z]+(?:\d+|-deleted-\d+)"/g;
  const touched = [];
  for (const row of db.prepare(`SELECT reference, data FROM signs WHERE data LIKE '%"OTHER:%'`).iterate()) {
    const own = `"${row.reference}"`;
    const hit = (row.data.match(pattern) ?? []).some((m) => m !== own && moves.has(m.slice(1, -1)));
    if (hit || moves.has(row.reference)) touched.push(row);
  }
  db.exec('PRAGMA defer_foreign_keys = ON');
  // in bulk, through a temporary table (thousands of signs may shift); two steps: the numbers are swapped
  // among the signs, a new one may still be taken
  db.exec('CREATE TEMP TABLE IF NOT EXISTS renumber_moves (src TEXT PRIMARY KEY, tmp TEXT UNIQUE, dst TEXT UNIQUE)');
  db.exec('DELETE FROM temp.renumber_moves');
  const add = db.prepare('INSERT INTO temp.renumber_moves (src, tmp, dst) VALUES (?,?,?)');
  let i = 0;
  for (const [from, to] of moves) add.run(from, `OTHER:~renumber~${i++}`, to);
  for (const table of ['signs', 'sign_codes', 'revisions']) {
    db.exec(`UPDATE ${table} SET reference = m.tmp FROM temp.renumber_moves m WHERE ${table}.reference = m.src`);
    db.exec(`UPDATE ${table} SET reference = m.dst FROM temp.renumber_moves m WHERE ${table}.reference = m.tmp`);
  }
  db.exec('DELETE FROM temp.renumber_moves');
  const update = db.prepare('UPDATE signs SET data=?, sort_key=?, search_text=? WHERE reference=?');
  for (const row of touched) {
    const ref = moves.get(row.reference) ?? row.reference;
    const entry = rewrite(JSON.parse(row.data), moves);
    entry.reference = ref;
    update.run(JSON.stringify(entry), sortKey(ref), searchText(entry), ref);
  }
  // gatherings still waiting for a moderator name the signs by their references
  const rows = db.prepare("SELECT id, signs FROM gather_proposals WHERE status='pending'").all();
  const save = db.prepare('UPDATE gather_proposals SET signs=? WHERE id=?');
  for (const p of rows) {
    const refs = JSON.parse(p.signs);
    if (refs.some((r) => moves.has(r))) save.run(JSON.stringify(rewrite(refs, moves)), p.id);
  }
  const bump = db.prepare('UPDATE signs SET version=? WHERE reference=?');
  for (const [from, to] of moves) bump.run(versions.get(from), to);
}

/** Renumber the OTHER signs of these letters (all when none is given). Call it inside a transaction.
 *  Returns the Map old -> new reference. */
export function renumberOthers(db, letters = null, { userId = null, ts = Math.floor(Date.now() / 1000), record = true } = {}) {
  const all = letters
    ? [...new Set([...letters].filter(Boolean))]
    : [...new Set(db.prepare("SELECT reference FROM signs WHERE reference LIKE 'OTHER:%'").all().map((r) => otherLetter(r.reference)).filter(Boolean))];
  const moves = new Map();
  for (const letter of all.sort()) for (const [a, b] of plan(db, letter)) moves.set(a, b);
  if (moves.size) apply(db, moves);
  if (record && moves.size) {
    const last = db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM revisions').get().n;
    db.prepare('INSERT INTO renumberings (after_revision_id, letters, moved, user_id, created_at) VALUES (?,?,?,?,?)')
      .run(last, all.sort().join(','), moves.size, userId, ts);
  }
  return moves;
}

// Renumbering later, in one go. Shifting thousands of signs takes a while and the server answers one request
// at a time: the To review page, where decisions follow each other quickly, asks for it once the moderator
// pauses (or every two minutes at most) instead of after every decision. Meanwhile the numbers only have gaps.
const later = { db: null, letters: new Set(), userId: null, timer: null, since: 0 };

export function renumberLater(db, letters, { userId = null, idleMs = 20_000, maxMs = 120_000 } = {}) {
  const add = [...(letters ?? [])].filter(Boolean);
  if (!add.length) return;
  if (later.db && later.db !== db) flushRenumber();
  later.db = db;
  later.userId = userId;
  for (const l of add) later.letters.add(l);
  if (!later.since) later.since = Date.now();
  clearTimeout(later.timer);
  const wait = Math.max(0, Math.min(idleMs, later.since + maxMs - Date.now()));
  later.timer = setTimeout(flushRenumber, wait);
  later.timer.unref?.();
}

/** Run the renumbering waiting, if any (also on shutdown). Returns the Map old -> new reference. */
export function flushRenumber() {
  clearTimeout(later.timer);
  const { db, userId } = later;
  const letters = [...later.letters];
  Object.assign(later, { db: null, letters: new Set(), userId: null, timer: null, since: 0 });
  if (!db || !letters.length || !db.isOpen) return new Map();
  try {
    return transaction(db, () => renumberOthers(db, letters, { userId }));
  } catch (err) {
    console.error('Renumbering failed:', err);
    return new Map();
  }
}
