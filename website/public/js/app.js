// Front-end entry: hash router and account menu.
import { can, logout, onSessionChange, refreshSession, session } from './api.js';
import { h, toast } from './dom.js';
import { LANGUAGES, lang, setLang, t } from './i18n.js';
import { viewAccount, viewForgotPassword, viewLogin, viewRegister, viewSetPassword, viewUsers } from './views/auth.js';
import { viewApiDocs } from './views/apidocs.js';
import { viewChanges, viewHistory } from './views/history.js';
import { viewCompare } from './views/compare.js';
import { viewReview } from './views/review.js';
import { viewBackups } from './views/backups.js';
import { viewEditor } from './views/editor.js';
import { viewList } from './views/list.js';
import { viewSign } from './views/sign.js';
import { icon } from './icons.js';

const main = document.getElementById('main');
let leaveGuard = null; // set by the editor when there are unsaved changes

export function setLeaveGuard(fn) {
  leaveGuard = fn;
}

const routes = [
  [/^\/?$/, () => viewList(), 'signs'],
  [/^\/signs$/, () => viewList(), 'signs'],
  [/^\/new$/, () => viewEditor(null), 'signs'],
  [/^\/sign\/([^/]+)$/, (m) => viewSign(decodeURIComponent(m[1])), 'signs'],
  [/^\/sign\/([^/]+)\/edit$/, (m) => viewEditor(decodeURIComponent(m[1])), 'signs'],
  [/^\/sign\/([^/]+)\/history$/, (m) => viewHistory(decodeURIComponent(m[1])), 'signs'],
  [/^\/compare$/, () => viewCompare(), 'compare'],
  [/^\/changes$/, () => viewChanges(), 'changes'],
  [/^\/login$/, () => viewLogin(), ''],
  [/^\/register$/, () => viewRegister(), ''],
  [/^\/forgot-password$/, () => viewForgotPassword(), ''],
  [/^\/set-password$/, () => viewSetPassword(), ''],
  [/^\/account$/, () => viewAccount(), ''],
  [/^\/admin\/users$/, () => viewUsers(), ''],
  [/^\/admin\/review$/, () => viewReview(), ''],
  [/^\/admin\/duplicates$/, () => { navigate('#/admin/review'); return h('p', {}); }, ''], // the old page
  [/^\/admin\/backups$/, () => viewBackups(), ''],
  [/^\/api$/, () => viewApiDocs(), 'api'],
];

export function currentPath() {
  return location.hash.replace(/^#/, '') || '/';
}

let renderId = 0;
async function render() {
  const path = currentPath();
  const pathOnly = path.split('?')[0];
  const id = ++renderId;
  // a dialog or drawer belongs to the page it was opened on
  document.querySelectorAll('dialog[open]').forEach((d) => { d.close(); d.remove(); });
  for (const [rx, view, nav] of routes) {
    const m = rx.exec(pathOnly);
    if (!m) continue;
    document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('active', a.dataset.nav === nav));
    try {
      const node = await view(m);
      if (id !== renderId) return; // a newer navigation won
      main.replaceChildren(node);
    } catch (err) {
      if (id !== renderId) return;
      main.replaceChildren(h('div.pad', {}, h('h1', {}, t('Something went wrong')), h('p.error', {}, err.message)));
    }
    main.focus({ preventScroll: true });
    if (!path.includes('?')) window.scrollTo(0, 0);
    return;
  }
  main.replaceChildren(h('div.pad', {}, h('h1', {}, t('Page not found')), h('p', {}, h('a', { href: '#/' }, t('Back to the signs')))));
}

let lastHash = location.hash;
window.addEventListener('hashchange', () => {
  if (leaveGuard && !leaveGuard()) {
    history.replaceState(null, '', lastHash || '#/');
    return;
  }
  leaveGuard = null;
  lastHash = location.hash;
  render();
});
window.addEventListener('beforeunload', (e) => {
  if (leaveGuard && !leaveGuard(true)) e.preventDefault();
});

export function navigate(hash) {
  if (location.hash === hash) render();
  else location.hash = hash;
}

/** Light/dark toggle. The stored choice wins over the system setting (see js/theme.js). */
const isDark = () => (document.documentElement.dataset.theme ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark';

function themeButton() {
  const dark = isDark();
  return h('button.theme-toggle', {
    type: 'button',
    title: t(dark ? 'Switch to light mode' : 'Switch to dark mode'),
    'aria-label': t(dark ? 'Switch to light mode' : 'Switch to dark mode'),
    onclick: () => {
      const next = isDark() ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('pmx_theme', next); } catch { /* not remembered, still applied */ }
      drawAccount();
    },
  }, icon(dark ? 'sun' : 'moon'));
}

/** Languages as on un.org: every one written out, the current one marked. */
function drawLanguages() {
  document.getElementById('langs').replaceChildren(...Object.entries(LANGUAGES).map(([code, label]) => h('button', {
    type: 'button', lang: code, 'aria-current': code === lang ? 'true' : null,
    onclick: () => {
      if (code === lang) return;
      setLang(code);
      translateChrome();
      drawAccount();
      render();
    },
  }, label)));
}

/** Static parts of index.html carry data-i18n with their English text. */
function translateChrome() {
  document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
}

/** Blue band: theme, account. White bar: the main action of the site. */
function drawAccount() {
  drawLanguages();
  const util = document.getElementById('util');
  const box = document.getElementById('account');
  const u = session.user;
  if (!u) {
    util.replaceChildren(themeButton(), h('a', { href: '#/login' }, t('Sign in')), h('a', { href: '#/register' }, t('Create account')));
    box.replaceChildren(h('a.btn.primary', { href: '#/register', title: t('Create an account to add and correct signs') }, icon('plus'), t('Contribute')));
    return;
  }
  util.replaceChildren(...[
    themeButton(),
    can('moderator') ? h('a', { href: '#/admin/review' }, t('To review')) : null,
    can('moderator') ? h('a', { href: '#/admin/users' }, t('Users')) : null,
    can('admin') ? h('a', { href: '#/admin/backups' }, t('Backups')) : null,
    h('a.user', { href: '#/account', title: u.email }, icon('user'), u.display_name),
    h('button', {
      type: 'button',
      onclick: async () => {
        await logout();
        toast(t('Signed out.'));
        navigate('#/');
      },
    }, t('Sign out')),
  ].filter(Boolean));
  box.replaceChildren(h('a.btn.primary', { href: '#/new' }, icon('plus'), t('New sign')));
}

translateChrome();
onSessionChange(drawAccount);
refreshSession()
  .catch(() => null)
  .finally(() => {
    drawAccount();
    render();
  });
