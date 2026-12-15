// SQLite storage (node:sqlite): one row per sign holding its JSON document, plus full revision history.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name  TEXT NOT NULL,
  password_hash TEXT NOT NULL,              -- '' until the owner sets a password from the emailed link
  role          TEXT NOT NULL DEFAULT 'contributor' CHECK (role IN ('contributor','moderator','admin')),
  is_active     INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  last_login_at INTEGER,
  email_verified_at INTEGER
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash   TEXT PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token   TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('cookie','token')),
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  user_agent   TEXT,
  ip           TEXT
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

-- One-use links sent by email: account confirmation ('verify') and password reset ('reset').
CREATE TABLE IF NOT EXISTS email_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose    TEXT NOT NULL CHECK (purpose IN ('verify','reset')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS email_tokens_user ON email_tokens(user_id);

CREATE TABLE IF NOT EXISTS signs (
  reference   TEXT PRIMARY KEY,
  category    TEXT NOT NULL,
  data        TEXT NOT NULL,
  version     INTEGER NOT NULL,
  position    INTEGER NOT NULL,
  deleted     INTEGER NOT NULL DEFAULT 0,
  sort_key    TEXT NOT NULL,
  country_count INTEGER NOT NULL DEFAULT 0, -- countries (and regions) using the sign: OTHER signs are listed by it
  search_text TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  updated_by  INTEGER REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS signs_category ON signs(category, sort_key);
CREATE INDEX IF NOT EXISTS signs_sort ON signs(sort_key);
CREATE INDEX IF NOT EXISTS signs_position ON signs(position);

CREATE TABLE IF NOT EXISTS sign_codes (
  reference    TEXT NOT NULL REFERENCES signs(reference) ON DELETE CASCADE,
  country_code TEXT NOT NULL,
  jurisdiction TEXT NOT NULL,
  code         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sign_codes_ref ON sign_codes(reference);
CREATE INDEX IF NOT EXISTS sign_codes_country ON sign_codes(country_code, reference);
CREATE INDEX IF NOT EXISTS sign_codes_jur ON sign_codes(jurisdiction, reference);
CREATE INDEX IF NOT EXISTS sign_codes_code ON sign_codes(code);
CREATE INDEX IF NOT EXISTS sign_codes_code_lower ON sign_codes(lower(code));

CREATE TABLE IF NOT EXISTS revisions (
  id         INTEGER PRIMARY KEY,
  reference  TEXT NOT NULL,
  version    INTEGER NOT NULL,
  action     TEXT NOT NULL CHECK (action IN ('import','create','update','delete','restore','revert')),
  data       TEXT,
  comment    TEXT NOT NULL DEFAULT '',
  user_id    INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL,
  UNIQUE (reference, version)
);
CREATE INDEX IF NOT EXISTS revisions_recent ON revisions(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS revisions_user ON revisions(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS images (
  id           INTEGER PRIMARY KEY,
  path         TEXT NOT NULL UNIQUE,
  country_code TEXT NOT NULL,
  code         TEXT NOT NULL,
  sha256       TEXT NOT NULL,
  uploaded_by  INTEGER REFERENCES users(id),
  created_at   INTEGER NOT NULL
);

-- One row per backup run (see backup.js); the high-water marks say where the next one starts.
CREATE TABLE IF NOT EXISTS backups (
  id               INTEGER PRIMARY KEY,
  file             TEXT,              -- NULL when nothing had changed
  created_at       INTEGER NOT NULL,
  last_revision_id INTEGER NOT NULL,
  last_image_id    INTEGER NOT NULL,
  last_user_id     INTEGER NOT NULL,
  revisions        INTEGER NOT NULL DEFAULT 0,
  images           INTEGER NOT NULL DEFAULT 0,
  users            INTEGER NOT NULL DEFAULT 0,
  last_renumber_id INTEGER NOT NULL DEFAULT 0,
  last_choice_id   INTEGER NOT NULL DEFAULT 0
);

-- Pictures fetched from Wikimedia Commons for national signs that had none (see fetch-images.js).
CREATE TABLE IF NOT EXISTS image_fetches (
  code     TEXT PRIMARY KEY,
  url      TEXT NOT NULL,
  status   TEXT NOT NULL CHECK (status IN ('ok','failed')),
  message  TEXT,
  tried_at INTEGER NOT NULL
);

-- Last run of the periodic jobs of the server.
CREATE TABLE IF NOT EXISTS jobs (
  name        TEXT PRIMARY KEY,
  last_run_at INTEGER NOT NULL
);

-- Renumberings of the OTHER signs (see renumber.js): replayed by the restore after the revision they follow.
CREATE TABLE IF NOT EXISTS renumberings (
  id                INTEGER PRIMARY KEY,
  after_revision_id INTEGER NOT NULL,
  letters           TEXT NOT NULL,
  moved             INTEGER NOT NULL DEFAULT 0,
  user_id           INTEGER REFERENCES users(id),
  created_at        INTEGER NOT NULL
);

-- Choices about the pictures of a national code (see images.js): hide one, show it again, or make one the
-- main picture. Replayed in order; the last choice about a picture wins.
CREATE TABLE IF NOT EXISTS image_choices (
  id         INTEGER PRIMARY KEY,
  code       TEXT NOT NULL,
  path       TEXT NOT NULL,
  action     TEXT NOT NULL CHECK (action IN ('hide', 'show', 'main')),
  user_id    INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_events (
  bucket TEXT NOT NULL,
  ts     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rate_events_bucket ON rate_events(bucket, ts);

-- Gatherings proposed by contributors, decided by a moderator (see routes/proposals.js).
CREATE TABLE IF NOT EXISTS gather_proposals (
  id          INTEGER PRIMARY KEY,
  signs       TEXT NOT NULL,              -- JSON array of references, the first one is not special
  comment     TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
  proposed_by INTEGER REFERENCES users(id),
  created_at  INTEGER NOT NULL,
  decided_by  INTEGER REFERENCES users(id),
  decided_at  INTEGER
);
CREATE INDEX IF NOT EXISTS gather_proposals_status ON gather_proposals(status, created_at);

-- Pictures of road_sign_images/ without a national sign, proposed a batch at a time (tools/mapping) and decided
-- one by one by a moderator on the To review page. A picture (sha256) is proposed once, whatever its decision.
CREATE TABLE IF NOT EXISTS picture_proposals (
  id          INTEGER PRIMARY KEY,
  item_id     TEXT NOT NULL,              -- id in the proposals file (img-…)
  sha256      TEXT NOT NULL UNIQUE,
  path        TEXT NOT NULL,              -- relative to road_sign_images/
  country     TEXT NOT NULL,
  item        TEXT NOT NULL,              -- the proposal as made (JSON)
  confidence  REAL NOT NULL DEFAULT 0,
  sure        INTEGER NOT NULL DEFAULT 0,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'rejected')),
  final       TEXT,                       -- what was applied (JSON)
  outcome     TEXT,
  created_by  INTEGER REFERENCES users(id),
  created_at  INTEGER NOT NULL,
  decided_by  INTEGER REFERENCES users(id),
  decided_at  INTEGER
);
CREATE INDEX IF NOT EXISTS picture_proposals_status ON picture_proposals(status, sure, confidence);
`;

export const now = () => Math.floor(Date.now() / 1000);

export function openDatabase(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=30000; PRAGMA synchronous=NORMAL;');
  db.exec(SCHEMA_SQL);
  migrate(db);
  return db;
}

/** Bring a database created by an older version up to the current schema. */
function migrate(db) {
  const userCols = new Set(db.prepare('PRAGMA table_info(users)').all().map((c) => c.name));
  if (!userCols.has('email_verified_at')) {
    db.exec('ALTER TABLE users ADD COLUMN email_verified_at INTEGER');
    // Accounts created before email confirmation existed are trusted as they are.
    db.exec('UPDATE users SET email_verified_at = created_at');
  }
  const backupCols = new Set(db.prepare('PRAGMA table_info(backups)').all().map((c) => c.name));
  if (!backupCols.has('last_renumber_id')) db.exec('ALTER TABLE backups ADD COLUMN last_renumber_id INTEGER NOT NULL DEFAULT 0');
  if (!backupCols.has('last_choice_id')) db.exec('ALTER TABLE backups ADD COLUMN last_choice_id INTEGER NOT NULL DEFAULT 0');
  const gatherCols = new Set(db.prepare('PRAGMA table_info(gather_proposals)').all().map((c) => c.name));
  if (!gatherCols.has('score')) db.exec('ALTER TABLE gather_proposals ADD COLUMN score REAL');
  if (!gatherCols.has('sure')) db.exec('ALTER TABLE gather_proposals ADD COLUMN sure INTEGER NOT NULL DEFAULT 0');
  const signCols = new Set(db.prepare('PRAGMA table_info(signs)').all().map((c) => c.name));
  if (!signCols.has('country_count')) {
    db.exec('ALTER TABLE signs ADD COLUMN country_count INTEGER NOT NULL DEFAULT 0');
    const set = db.prepare('UPDATE signs SET country_count=? WHERE reference=?');
    db.exec('BEGIN');
    for (const { reference, data } of db.prepare('SELECT reference, data FROM signs').all()) set.run(countryCount(JSON.parse(data)), reference);
    db.exec('COMMIT');
  }
}

/** Run fn inside a write transaction. node:sqlite is synchronous, so the whole
 *  read-check-write sequence runs without interleaving with other requests. */
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// --- derived columns ----------------------------------------------------------

export function sortKey(reference) {
  const i = reference.indexOf(':');
  const prefix = reference.slice(0, i);
  const rest = reference.slice(i + 1).toLowerCase();
  const rank = { VIENNA: '0', VIENNA2006: '1', OTHER: '2' }[prefix] ?? '9';
  return rank + rest.replace(/\d+/g, (d) => d.padStart(8, '0'));
}

/** Every (countryCode, jurisdiction key, national code) of the official designs. */
export function* iterCodes(entry) {
  const seen = new Set();
  for (const design of entry?.officialSign?.designs ?? []) {
    for (const [jk, jur] of Object.entries(design.jurisdictions ?? {})) {
      for (const lang of Object.values(jur.languages ?? {})) {
        for (const code of lang.codes ?? []) {
          const key = `${jur.countryCode}\u0000${jk}\u0000${code}`;
          if (!seen.has(key)) {
            seen.add(key);
            yield [jur.countryCode, jk, code];
          }
        }
      }
    }
  }
}

export function searchText(entry) {
  const parts = [entry.reference, entry.category, ...Object.values(entry.name ?? {})];
  for (const [, , code] of iterCodes(entry)) parts.push(code);
  for (const design of entry?.officialSign?.designs ?? []) {
    for (const jur of Object.values(design.jurisdictions ?? {})) {
      for (const lang of Object.values(jur.languages ?? {})) if (lang.text) parts.push(lang.text);
    }
  }
  return parts.filter(Boolean).join(' ').toLowerCase();
}

/** Number of countries (and regions) that use a sign, in its designs and related signs. */
export function countryCount(entry) {
  const parts = [...(entry?.officialSign?.designs ?? []), ...(entry?.relatedSigns ?? [])];
  return new Set(parts.flatMap((p) => Object.values(p.jurisdictions ?? {}).map((j) => j.countryCode))).size;
}

/** Order of the lists: Convention signs first in their own order, then the signs outside the Convention
 *  from the one most countries share to the least, ties by number. Use as "ORDER BY ${LIST_ORDER}". */
export const LIST_ORDER = "substr(s.sort_key, 1, 1), CASE WHEN s.reference LIKE 'OTHER:%' THEN -s.country_count ELSE 0 END, s.sort_key";

/** The signs before and after one, for the arrows of its page: among the signs of the same family (Convention or
 *  outside it), category after category; outside the Convention, from the most shared one to the least. */
export function signNeighbours(db, reference) {
  const family = `${reference.slice(0, reference.indexOf(':'))}:%`;
  const order = reference.startsWith('OTHER:') ? 'category, -country_count, sort_key' : 'sort_key';
  const rows = db.prepare(`SELECT reference FROM signs WHERE deleted=0 AND reference LIKE ? ORDER BY ${order}`).all(family);
  const i = rows.findIndex((r) => r.reference === reference);
  const at = (k) => (i < 0 ? null : rows[k]?.reference ?? null);
  return { previous: at(i - 1), next: at(i + 1) };
}

export function storeSign(db, entry, { version, userId, ts, deleted = false, insert }) {
  const ref = entry.reference;
  const data = JSON.stringify(entry);
  if (insert) {
    db.prepare(
      `INSERT INTO signs (reference, category, data, version, deleted, sort_key, search_text, created_at, updated_at, updated_by, position)
       VALUES (?,?,?,?,?,?,?,?,?,?,(SELECT COALESCE(MAX(position), 0) + 1 FROM signs))`,
    ).run(ref, entry.category, data, version, deleted ? 1 : 0, sortKey(ref), searchText(entry), ts, ts, userId ?? null);
  } else {
    db.prepare(
      `UPDATE signs SET category=?, data=?, version=?, deleted=?, sort_key=?, search_text=?, updated_at=?, updated_by=?
       WHERE reference=?`,
    ).run(entry.category, data, version, deleted ? 1 : 0, sortKey(ref), searchText(entry), ts, userId ?? null, ref);
  }
  db.prepare('UPDATE signs SET country_count=? WHERE reference=?').run(countryCount(entry), ref);
  db.prepare('DELETE FROM sign_codes WHERE reference=?').run(ref);
  if (!deleted) {
    const ins = db.prepare('INSERT INTO sign_codes (reference, country_code, jurisdiction, code) VALUES (?,?,?,?)');
    for (const [cc, jk, code] of iterCodes(entry)) ins.run(ref, cc, jk, code);
  }
}

export function addRevision(db, { reference, version, action, entry, comment = '', userId = null, ts }) {
  db.prepare(
    'INSERT INTO revisions (reference, version, action, data, comment, user_id, created_at) VALUES (?,?,?,?,?,?,?)',
  ).run(reference, version, action, entry == null ? null : JSON.stringify(entry), comment, userId, ts);
}
