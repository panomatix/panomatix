// Sends the picture proposals validated in tools/mapping to the site, once, when you decide (run from website/):
//
//   npm run push-mapping -- --dry-run      what would be imported, nothing changes
//   npm run push-mapping                   import for real, then restart the site (it re-reads the pictures)
//   npm run push-mapping -- path/to/proposals.json [--dry-run]
//
// Only the items "approved" or "corrected" go (never the pending or rejected ones). On the server,
// `cli.js apply-mapping` checks each against the database as it is now and skips what no longer fits; every
// change is in the history of its sign. After a real import, the items imported are marked "imported" in the
// local file (with what was done), so they are not sent again. The pictures must already be on the server:
// deploy first if they were added to road_sign_images/ since the last deployment.
// Uses DEPLOY_HOST, DEPLOY_KEY, DEPLOY_DIR and DEPLOY_SERVICE from website/.env.deploy (see scripts/deploy.sh).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEBSITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const file = path.resolve(args.find((a) => !a.startsWith('--')) ?? path.join(WEBSITE, '..', 'tools', 'mapping', 'work', 'proposals.json'));

const env = {};
const envFile = path.join(WEBSITE, '.env.deploy');
if (!fs.existsSync(envFile)) throw new Error('Missing website/.env.deploy (see the header of scripts/deploy.sh).');
for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
  const m = /^\s*([A-Z_]+)=(.*)$/.exec(line);
  if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '').replace(/^~(?=\/)/, os.homedir());
}
for (const k of ['DEPLOY_HOST', 'DEPLOY_KEY', 'DEPLOY_DIR']) if (!env[k]) throw new Error(`${k} missing in .env.deploy`);
const service = env.DEPLOY_SERVICE || 'panomatix';

const all = JSON.parse(fs.readFileSync(file, 'utf8'));
const items = all.items.filter((it) => it.status === 'approved' || it.status === 'corrected');
if (!items.length) {
  console.log('No validated proposal to send (review them with python3 tools/mapping/review.py).');
  process.exit(0);
}
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const local = path.join(os.tmpdir(), `panomatix-mapping-${stamp}.json`);
const remote = `/tmp/panomatix-mapping-${stamp}.json`;
fs.writeFileSync(local, JSON.stringify({ format: all.format, items }));

const ssh = ['-i', env.DEPLOY_KEY, '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes'];
const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
try {
  console.log(`${items.length} validated proposals → ${env.DEPLOY_HOST}${dryRun ? ' (dry run)' : ''}`);
  execFileSync('scp', [...ssh, '-q', local, `${env.DEPLOY_HOST}:${remote}`], { stdio: 'inherit' });
  const run = [
    `chmod 644 ${q(remote)}`,
    `cd ${q(`${env.DEPLOY_DIR}/website`)}`,
    `runuser -u panomatix -- /opt/node-24/bin/node server/cli.js apply-mapping ${q(remote)} --report=${q(`${remote}.report`)}${dryRun ? ' --dry-run' : ''}`,
    dryRun ? null : `systemctl restart ${q(service)}`,
  ].filter(Boolean).join(' && ');
  console.log(dryRun ? 'Checking each one against the live database…' : 'Importing…');
  // the server's lines are shown as they come
  execFileSync('ssh', [...ssh, '-o', 'ConnectTimeout=20', env.DEPLOY_HOST, run], { stdio: ['ignore', 'inherit', 'inherit'], timeout: 600_000 });
  const report = execFileSync('ssh', [...ssh, env.DEPLOY_HOST, `cat ${q(`${remote}.report`)}; rm -f ${q(remote)} ${q(`${remote}.report`)}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  if (!dryRun && report?.trim()) {
    const { outcomes } = JSON.parse(report);
    const at = new Date().toISOString();
    let marked = 0;
    for (const it of all.items) {
      const o = outcomes[it.id];
      if (!o) continue;
      it.import = { at, outcome: o };
      if (o.startsWith('imported')) { it.status = 'imported'; marked += 1; }
    }
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(all, null, 1));
    fs.renameSync(`${file}.tmp`, file);
    console.log(`${marked} marked imported in ${path.relative(process.cwd(), file)}; the skipped ones stay validated, with the reason (see the review page).`);
  }
} finally {
  fs.rmSync(local, { force: true });
}
