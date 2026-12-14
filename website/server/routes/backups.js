// Backups, for administrators: what is kept, a backup now, and the files to download (a snapshot holds
// every account with its password hash: administrators only).
//   GET  /api/v1/admin/backups                 snapshots and change backups on the server, status
//   POST /api/v1/admin/backups                 write the changes since the last backup and a full snapshot now
//   GET  /api/v1/admin/backups/files/{name}    download one file
import fs from 'node:fs';
import path from 'node:path';
import { send, serveFile } from '../http.js';
import { ApiError, requireUser } from '../security.js';
import { runBackup } from '../backup.js';
import { listSnapshots, runSnapshot, snapshotDir, snapshotStatus } from '../snapshot.js';

const CHANGES = /^panomatix-changes-[0-9TZ-]+-r\d+\.json\.gz$/;
const SNAPSHOT = /^panomatix-snapshot-[0-9TZ-]+\.sqlite3\.gz$/;

function listChanges(config) {
  if (!fs.existsSync(config.backupDir)) return [];
  return fs.readdirSync(config.backupDir).filter((f) => CHANGES.test(f)).sort().reverse().map((name) => {
    const st = fs.statSync(path.join(config.backupDir, name));
    return { name, bytes: st.size, created_at: Math.floor(st.mtimeMs / 1000) };
  });
}

export function registerBackupRoutes(router) {
  router.add('GET', '/api/v1/admin/backups', (ctx) => {
    requireUser(ctx, 'admin');
    const { config, db } = ctx;
    const changes = listChanges(config);
    const last = db.prepare('SELECT created_at FROM backups ORDER BY id DESC LIMIT 1').get();
    send(ctx, 200, {
      snapshots: listSnapshots(config),
      changes: changes.slice(0, 30),
      changes_total: { files: changes.length, bytes: changes.reduce((n, f) => n + f.bytes, 0) },
      last_changes_check: last?.created_at ?? null,
      schedule: { snapshot_hours: config.snapshotHours, changes_days: config.backupDays },
      ...snapshotStatus(),
    });
  });

  router.add('POST', '/api/v1/admin/backups', async (ctx) => {
    requireUser(ctx, 'admin');
    const changes = runBackup(ctx.db, ctx.config);
    const snapshot = await runSnapshot(ctx.db, ctx.config);
    send(ctx, 200, {
      changes: changes.file ? path.basename(changes.file) : null,
      snapshot: { name: path.basename(snapshot.file), bytes: snapshot.bytes, images: snapshot.images },
    });
  });

  router.add('GET', '/api/v1/admin/backups/files/:name', (ctx) => {
    requireUser(ctx, 'admin');
    const { name } = ctx.params;
    const dir = SNAPSHOT.test(name) ? snapshotDir(ctx.config) : CHANGES.test(name) ? ctx.config.backupDir : null;
    const headers = { 'Content-Type': 'application/gzip', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' };
    if (!dir || !serveFile(ctx, dir, name, { headers })) throw new ApiError(404, 'not_found', 'No such backup.');
  });
}
