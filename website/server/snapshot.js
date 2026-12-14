// Full snapshots: once a day, a complete and self-contained copy of the site in one file —
// the database (signs, history, accounts) and the pictures added on the site (uploads and Wikimedia
// fetches, listed in `images`), which git does not keep. Kept: the last 7 days, then one a week for 4
// weeks, then one a month for 6 months. Restore one with `npm run restore-snapshot -- <file>`.
//
// File: backups/snapshots/panomatix-snapshot-<date>.sqlite3.gz — a gzipped SQLite database with one
// more table, snapshot_files(path, data), holding the pictures. Live secrets (sessions, links sent by
// email) are left out; password hashes stay, so accounts work again as they were.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';

const PREFIX = 'panomatix-snapshot-';
const NAME = /^panomatix-snapshot-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})Z\.sqlite3\.gz$/;
const KEEP = { days: 7, weeks: 4, months: 6 };

export const snapshotDir = (config) => path.join(config.backupDir, 'snapshots');

let running = null; // the snapshot under way, if any
let lastError = null;

/** Snapshots on disk, newest first. */
export function listSnapshots(config) {
  const dir = snapshotDir(config);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => NAME.test(f)).sort().reverse().map((name) => {
    const st = fs.statSync(path.join(dir, name));
    return { name, bytes: st.size, created_at: Math.floor(st.mtimeMs / 1000) };
  });
}

export const snapshotStatus = () => ({ running: Boolean(running), last_error: lastError });

/** Which snapshots to keep: the newest of each of the last 7 days, 4 weeks and 6 months. */
export function toKeep(names) {
  const days = new Set();
  const weeks = new Set();
  const months = new Set();
  const keep = new Set();
  for (const name of [...names].sort().reverse()) {
    const m = NAME.exec(name);
    if (!m) continue;
    const day = m[1];
    const d = new Date(`${day}T00:00:00Z`);
    const monday = new Date(d.getTime() - ((d.getUTCDay() + 6) % 7) * 86400000).toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    let kept = false;
    if (!days.has(day) && days.size < KEEP.days) { days.add(day); kept = true; }
    if (!weeks.has(monday) && weeks.size < KEEP.weeks) { weeks.add(monday); kept = true; }
    if (!months.has(month) && months.size < KEEP.months) { months.add(month); kept = true; }
    if (kept) keep.add(name);
  }
  return keep;
}

function prune(config) {
  const dir = snapshotDir(config);
  const names = fs.readdirSync(dir);
  const keep = toKeep(names.filter((f) => NAME.test(f)));
  for (const f of names) {
    if (NAME.test(f) && !keep.has(f)) fs.rmSync(path.join(dir, f), { force: true });
    if (f.startsWith('.tmp-')) fs.rmSync(path.join(dir, f), { force: true }); // left by a crash
  }
}

/** Write a snapshot now. The copy of the database is consistent (VACUUM INTO, a second or two); the
 *  compression runs in the background. Returns {file, bytes, images}. */
export function runSnapshot(db, config) {
  if (running) return running;
  running = (async () => {
    await null; // `running` is set before anything below can end it
    const dir = snapshotDir(config);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stamp = new Date().toISOString().replace(/[:]/g, '-').replace(/\.\d+Z$/, 'Z');
    const tmp = path.join(dir, `.tmp-${stamp}.sqlite3`);
    const file = path.join(dir, `${PREFIX}${stamp}.sqlite3.gz`);
    try {
      db.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
      const copy = new DatabaseSync(tmp);
      let images = 0;
      try {
        copy.exec('DELETE FROM sessions; DELETE FROM email_tokens; DELETE FROM rate_events;');
        copy.exec('CREATE TABLE snapshot_files (path TEXT PRIMARY KEY, data BLOB NOT NULL)');
        const add = copy.prepare('INSERT OR IGNORE INTO snapshot_files (path, data) VALUES (?, ?)');
        const base = path.resolve(config.imagesDir);
        copy.exec('BEGIN');
        for (const { path: rel } of copy.prepare('SELECT path FROM images').all()) {
          const target = path.resolve(base, rel);
          if (!target.startsWith(base + path.sep) || !fs.existsSync(target)) continue;
          add.run(rel, fs.readFileSync(target));
          images += 1;
        }
        copy.exec('COMMIT');
      } finally {
        copy.close();
      }
      await pipeline(fs.createReadStream(tmp), zlib.createGzip({ level: 6 }), fs.createWriteStream(`${file}.part`, { mode: 0o600 }));
      fs.renameSync(`${file}.part`, file);
      prune(config);
      lastError = null;
      return { file, bytes: fs.statSync(file).size, images };
    } catch (err) {
      lastError = { at: Math.floor(Date.now() / 1000), message: err.message };
      fs.rmSync(`${file}.part`, { force: true });
      throw err;
    } finally {
      fs.rmSync(tmp, { force: true });
      running = null;
    }
  })();
  return running;
}

/** A snapshot if the last one is older than a day (called hourly by the server). */
export function snapshotIfDue(db, config) {
  if (!config.snapshotHours || running) return null;
  const last = listSnapshots(config)[0];
  if (last && last.created_at > Date.now() / 1000 - config.snapshotHours * 3600) return null;
  return runSnapshot(db, config);
}

/** Put a snapshot back in place of the database (the server must be stopped): the current database is
 *  kept beside it as <db>.before-restore-<date>, and the pictures missing from the images folder are
 *  written back. */
export async function restoreSnapshot(config, file) {
  if (!NAME.test(path.basename(file)) && !file.endsWith('.sqlite3.gz')) throw new Error(`${file} is not a Panomatix snapshot.`);
  const dbPath = path.resolve(config.database);
  const tmp = `${dbPath}.restoring`;
  await pipeline(fs.createReadStream(file), zlib.createGunzip(), fs.createWriteStream(tmp));
  const copy = new DatabaseSync(tmp);
  let images = 0;
  try {
    const has = copy.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='snapshot_files'").get();
    if (!has) throw new Error(`${file} is not a Panomatix snapshot.`);
    const base = path.resolve(config.imagesDir);
    for (const { path: rel, data } of copy.prepare('SELECT path, data FROM snapshot_files').all()) {
      const target = path.resolve(base, rel);
      if (!target.startsWith(base + path.sep) || fs.existsSync(target)) continue;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
      images += 1;
    }
    copy.exec('DROP TABLE snapshot_files');
    copy.exec('VACUUM');
  } catch (err) {
    copy.close();
    fs.rmSync(tmp, { force: true });
    throw err;
  }
  copy.close();
  let kept = null;
  if (fs.existsSync(dbPath)) {
    kept = `${dbPath}.before-restore-${new Date().toISOString().replace(/[:]/g, '-').replace(/\.\d+Z$/, 'Z')}`;
    fs.renameSync(dbPath, kept);
    for (const ext of ['-wal', '-shm']) if (fs.existsSync(dbPath + ext)) fs.renameSync(dbPath + ext, kept + ext);
  }
  fs.renameSync(tmp, dbPath);
  return { images, kept };
}
