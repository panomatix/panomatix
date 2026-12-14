// Backups (administrators): the full snapshots and the change backups kept on the server, a backup now,
// and the files to download — to keep a copy away from the server.
import { can, get, post } from '../api.js';
import { fmtDate, h, toast } from '../dom.js';
import { navigate } from '../app.js';
import { t } from '../i18n.js';
import { icon } from '../icons.js';

const size = (bytes) => (bytes >= 1e6 ? `${(bytes / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1e3))} kB`);
const fileUrl = (name) => `/api/v1/admin/backups/files/${encodeURIComponent(name)}`;

export async function viewBackups() {
  if (!can('admin')) {
    navigate('#/');
    return h('p', {}, t('You must be signed in.'));
  }
  const data = await get('/api/v1/admin/backups');
  const last = data.snapshots[0];
  const ageH = last ? (Date.now() / 1000 - last.created_at) / 3600 : Infinity;
  const late = ageH > (data.schedule.snapshot_hours || 24) * 1.5;

  const now = h('button.btn.primary', {
    type: 'button',
    onclick: async () => {
      now.disabled = true;
      now.replaceChildren(t('Backing up…'));
      try {
        const r = await post('/api/v1/admin/backups', {});
        toast(t('Snapshot written ({size}, {n} pictures).', { size: size(r.snapshot.bytes), n: r.snapshot.images }));
        navigate('#/admin/backups');
      } catch (err) {
        toast(err.message, 'error');
        now.disabled = false;
        now.replaceChildren(icon('download'), t('Back up now'));
      }
    },
  }, icon('download'), t('Back up now'));

  const row = (f) => h('tr', {},
    h('td', {}, fmtDate(f.created_at)),
    h('td', {}, h('code', {}, f.name)),
    h('td.num', {}, size(f.bytes)),
    h('td', {}, h('a', { href: fileUrl(f.name), download: f.name }, icon('download'), ' ', t('Download'))));

  return h('section.page.backups', {},
    h('h1', {}, t('Backups')),
    h(late || data.last_error ? 'p.banner.warn' : 'p.banner', {},
      data.last_error ? t('The last snapshot failed: {msg}', { msg: data.last_error.message })
        : last ? t('Last full snapshot: {date} ({size}).', { date: fmtDate(last.created_at), size: size(last.bytes) })
          : t('No full snapshot yet.'),
      data.running ? ` ${t('A snapshot is being written.')}` : ''),
    h('p.muted', {}, t('Every day the server writes a full snapshot: the database (signs, history, accounts) and the pictures added on the site, in one file. It keeps the last 7 days, then one a week for 4 weeks, then one a month for 6 months. Besides, every change is saved in a small file as soon as the site is updated.')),
    h('p.banner.warn', {}, icon('info'), ' ', t('These files are on the server itself: if the server is lost, they are lost with it. Download a snapshot regularly, or copy them with "npm run pull-backups" from your computer. A snapshot holds the email addresses and password hashes of the accounts: keep it private.')),
    h('div.row', {}, now),
    h('h2', {}, t('Full snapshots ({n})', { n: data.snapshots.length })),
    data.snapshots.length
      ? h('table.list', {}, h('thead', {}, h('tr', {}, [t('Date'), t('File'), t('Size'), ''].map((c) => h('th', {}, c)))), h('tbody', {}, data.snapshots.map(row)))
      : h('p.muted', {}, t('No full snapshot yet.')),
    h('h2', {}, t('Changes ({n} files, {size})', { n: data.changes_total.files, size: size(data.changes_total.bytes) })),
    h('p.muted.small', {}, t('Only what changed since the previous file. The 30 latest are listed.')),
    h('table.list', {}, h('thead', {}, h('tr', {}, [t('Date'), t('File'), t('Size'), ''].map((c) => h('th', {}, c)))), h('tbody', {}, data.changes.map(row))),
    h('h2', {}, t('Restoring')),
    h('p', {}, t('On the server, stop the site, then put a snapshot back:')),
    h('pre.code', {}, 'systemctl stop panomatix\nsudo -u panomatix npm run restore-snapshot -- backups/snapshots/<file>.sqlite3.gz\nsystemctl start panomatix'),
    h('p.muted.small', {}, t('The current database is kept beside it, and the missing pictures are written back.')));
}
