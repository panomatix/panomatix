// To review (moderators): everything waiting for a decision, one proposal at a time.
//   Gatherings: signs that are most likely the same sign (proposed by a contributor, by the comparison of
//   tools/gather, or found by "Look for duplicates").
//   Pictures: pictures without a national sign (tools/mapping): one more picture of a code, or a new code.
// Nothing changes before "Accept"; accepting applies it at once. Keys: A accept · X refuse · → skip · ← back ·
// 1–6 another place · C correct.
import { can, get, post } from '../api.js';
import { confirmDialog, fmtDate, h, signHref, toast } from '../dom.js';
import { navigate } from '../app.js';
import { t } from '../i18n.js';
import { icon } from '../icons.js';
import { displayName } from './list.js';

const pct = (x) => (x == null ? null : Math.round(x * 100));

/** A sign as a small card: picture, reference (opens in a new tab), name, countries. */
function signCard(s, { label = null, toggle = null } = {}) {
  if (s.missing) return h('div.rv-sign.off', {}, h('span.noimg', {}, '—'), h('span', {}, h('code', {}, s.reference), ' ', h('span.badge.warn', {}, t('Missing sign'))));
  return h(toggle ? 'label.rv-sign' : 'div.rv-sign', {},
    toggle,
    s.image ? h('img', { src: s.image, alt: '', loading: 'lazy' }) : h('span.noimg', {}, '—'),
    h('span.rv-sign-text', {},
      label ? h('span.small.rv-label', {}, label) : null,
      h('a', { href: signHref(s.reference), target: '_blank', rel: 'noopener' }, h('code.ref', {}, s.reference)),
      s.deleted ? h('span.badge.warn', {}, t('deleted')) : null,
      h('span.rv-name', {}, displayName(s.name)),
      h('span.small.muted', {}, t('{n} countries', { n: s.countries }))));
}

/** Where a picture would go: the sign of the code, with its picture. */
function targetCard(p) {
  if (!p.target) return h('div.rv-target.off', {}, h('span.noimg', {}, '?'), h('span.small.error', {}, t('{code} is not in the database.', { code: p.type === 'unit' ? p.with ?? '—' : p.code })));
  const g = p.target;
  return h('div.rv-target', {},
    g.picture ? h('img', { src: g.picture, alt: '', loading: 'lazy' }) : h('span.noimg', {}, '—'),
    h('span.rv-sign-text', {},
      h('a', { href: signHref(g.reference), target: '_blank', rel: 'noopener' }, h('code.ref', {}, g.reference)),
      g.convention ? h('span.badge.ok', {}, t('Vienna Convention')) : h('span.badge', {}, t('outside the Convention')),
      h('span.rv-name', {}, displayName(g.name)),
      h('span.small.muted', {}, t('with {code}', { code: g.code }))));
}

const question = (p) => (p.type === 'unit' && !p.exists
  ? t('Add the code {code}, with this picture, next to {with}?', { code: p.code, with: p.with ?? '—' })
  : t('One more picture of {code}?', { code: p.code }));

function confidence(item) {
  const v = pct(item.score);
  if (v == null) return item.sure ? h('span.badge.ok', {}, t('sure')) : null;
  const tone = v >= 90 ? 'ok' : v >= 60 ? 'mid' : 'low';
  return h('span.rv-conf', { title: t('Confidence') },
    h('span.rv-bar', {}, h('i', { class: tone, style: `width:${v}%` })), ` ${v} %`,
    item.sure ? h('span.badge.ok', {}, t('sure')) : null);
}

export async function viewReview() {
  if (!can('moderator')) {
    navigate('#/');
    return h('p', {}, t('You must be signed in.'));
  }
  let kind = 'all';
  let data = { items: [], counts: { gather: 0, picture: 0 }, done: { gather: 0, picture: 0 } };
  let pos = 0;
  // decisions are sent one after the other in the background: the next proposal shows at once
  let queue = Promise.resolve();
  let sending = 0;
  const inFlight = new Set(); // "kind:id" decided here, not yet confirmed
  const decidedHere = { gather: 0, picture: 0 };
  const keyOf = (x) => `${x.kind}:${x.id}`;
  const tabs = h('div.tabs', { role: 'tablist' });
  const bulk = h('button.btn', { type: 'button', onclick: () => acceptSure() });
  const stage = h('div.rv-stage');
  const progress = h('span.muted.small');
  const tally = h('span.small.rv-tally');

  const load = async () => {
    data = await get(`/api/v1/review?kind=${kind}`);
    data.items = data.items.filter((x) => !inFlight.has(keyOf(x)));
    pos = Math.min(pos, Math.max(0, data.items.length - 1));
    draw();
  };

  // the list read again quietly (counts, more proposals), the one on screen kept on screen
  let refreshing = false;
  let sinceRefresh = 0;
  const refresh = async () => {
    if (refreshing) return;
    refreshing = true;
    try {
      const shown = data.items[pos] && keyOf(data.items[pos]);
      const k = kind;
      const fresh = await get(`/api/v1/review?kind=${k}`);
      if (k !== kind) return;
      fresh.items = fresh.items.filter((x) => !inFlight.has(keyOf(x)));
      data = fresh;
      const i = data.items.findIndex((x) => keyOf(x) === shown);
      if (i >= 0) { pos = i; drawTabs(); } else { pos = Math.min(pos, Math.max(0, data.items.length - 1)); draw(); }
    } catch { /* the next decision tries again */ } finally { refreshing = false; }
  };

  const drawTabs = () => {
    const c = data.counts;
    const d = data.done ?? { gather: 0, picture: 0 };
    const kinds = kind === 'all' ? ['gather', 'picture'] : [kind];
    const left = kinds.reduce((n, k) => n + c[k], 0);
    const made = kinds.reduce((n, k) => n + d[k], 0);
    const mine = kinds.reduce((n, k) => n + decidedHere[k], 0);
    tally.replaceChildren(...[
      h('b', {}, t('{n} left', { n: left })), ' · ',
      t('{n} done', { n: made }),
      mine ? h('span.muted', {}, ` (${t('{n} in this session', { n: mine })})`) : null,
      sending ? h('span.muted', {}, ` · ${t('saving {n}…', { n: sending })}`) : null].filter(Boolean));
    const tab = (k, label) => h('button', { type: 'button', role: 'tab', 'aria-selected': String(kind === k), onclick: () => { kind = k; pos = 0; load(); } }, label);
    tabs.replaceChildren(
      tab('all', t('All ({n})', { n: c.gather + c.picture })),
      tab('gather', t('Gatherings ({n})', { n: c.gather })),
      tab('picture', t('Pictures ({n})', { n: c.picture })));
    const sure = data.items.filter((x) => x.sure).length;
    bulk.replaceChildren(icon('check'), t('Accept the sure ones ({n})', { n: sure }));
    bulk.disabled = !sure;
  };

  // a decision: the proposal leaves the list at once, the next one comes in its place; the server is told in
  // the background (in order). A failure puts it back.
  const decide = (item, action, extra = {}) => {
    const key = keyOf(item);
    if (inFlight.has(key)) return;
    inFlight.add(key);
    const at = data.items.indexOf(item);
    if (at >= 0) data.items.splice(at, 1);
    if (at >= 0 && at < pos) pos -= 1;
    pos = Math.min(pos, Math.max(0, data.items.length - 1));
    data.counts[item.kind] = Math.max(0, data.counts[item.kind] - 1);
    data.done[item.kind] += 1;
    decidedHere[item.kind] += 1;
    sending += 1;
    draw();
    window.scrollTo({ top: 0 });
    queue = queue.then(async () => {
      try {
        const r = await post(`/api/v1/review/${item.kind}/${item.id}`, { action, ...extra });
        if (action === 'reject') toast(t('Refused: nothing changed.'));
        else if (item.kind === 'gather') {
          toast(t('Gathered into {ref}.', { ref: r.reference }));
          // the signs that joined are gone: the other proposals naming them show it
          const gone = new Set(r.gathered ?? []);
          for (const x of data.items) if (x.kind === 'gather') for (const sg of x.signs) if (gone.has(sg.reference)) sg.deleted = true;
        } else toast(r.added ? t('{code} added to {ref}.', { code: r.code, ref: r.reference }) : t('Picture added to {code}.', { code: r.code }));
      } catch (err) {
        toast(`${item.kind === 'gather' ? t('Gathering') : t('Picture')} #${item.id}: ${err.message}`, 'error');
        data.done[item.kind] -= 1;
        decidedHere[item.kind] -= 1;
        data.counts[item.kind] += 1;
        if (!err.status || err.status >= 500 || err.status === 429) data.items.splice(pos + 1, 0, item); // to try again
      } finally {
        inFlight.delete(key);
        sending -= 1;
        drawTabs();
        // read the list again when it runs short, and now and then for the counts of the others' work
        sinceRefresh += 1;
        if (!sending && (data.items.length - pos < 5 || sinceRefresh >= 25)) { sinceRefresh = 0; refresh(); }
      }
    });
  };

  /** The pictures of the next proposal, loaded beforehand. */
  const preload = () => {
    const next = data.items[pos + 1];
    if (!next) return;
    const urls = next.kind === 'gather' ? next.signs.map((x) => x.image)
      : [next.image, next.proposal?.target?.picture, ...(next.alternatives ?? []).map((a) => a.target?.picture)];
    for (const u of urls) if (u) { const im = new Image(); im.src = u; }
  };

  const gatherView = (item) => {
    const keep = new Set(item.signs.filter((s) => !s.missing).map((s) => s.reference));
    const [into, ...others] = item.signs;
    const broken = item.signs.some((s) => s.missing || s.deleted);
    const accept = () => {
      if (keep.size < 2 || !keep.has(into.reference)) { toast(t('Keep at least two signs, the first one included.'), 'error'); return; }
      const leave = item.signs.filter((x) => !keep.has(x.reference) && Number.isInteger(x.at)).map((x) => x.at);
      decide(item, 'accept', leave.length ? { leave } : keep.size < item.signs.length ? { signs: [...keep] } : {});
    };
    const box = (s) => {
      const input = h('input', { type: 'checkbox', checked: true, title: t('Untick to leave this sign out') });
      input.addEventListener('change', () => { if (input.checked) keep.add(s.reference); else keep.delete(s.reference); });
      return input;
    };
    return {
      accept,
      node: h('article.rv-card', {},
        h('header.rv-head', {},
          h('h2', {}, t('Gather these {n} signs into one?', { n: item.signs.length })),
          confidence(item)),
        h('p.small.muted', {}, item.automatic ? t('Found by the automatic comparison') : t('Proposed by {who}', { who: item.proposed_by ?? t('a deleted account') }), ' · ', fmtDate(item.created_at)),
        item.reason ? h('p.rv-reason', {}, item.reason) : null,
        broken ? h('p.banner', {}, t('A sign of this proposal no longer exists: refuse it.')) : null,
        h('div.rv-signs', {},
          signCard(into, { label: t('The others join it') }),
          others.map((s) => signCard(s, { toggle: s.missing ? null : box(s) }))),
        h('p.small.muted', {}, t('The others are deleted after joining (they can be restored from their history). Untick a sign to leave it out.')),
        actions(item, { accept, acceptLabel: t('Gather them') })),
    };
  };

  const pictureView = (item) => {
    const p = item.proposal;
    // correction by hand: a code, and for a new code the code it goes next to
    const type = h('select', {}, h('option', { value: 'picture' }, t('one more picture of a code')), h('option', { value: 'unit' }, t('a new code, next to another one')));
    type.value = p.type === 'unit' && !p.exists ? 'unit' : 'picture';
    const code = h('input', { type: 'text', value: p.code, placeholder: 'gr:K-12', autocomplete: 'off' });
    const near = h('input', { type: 'text', value: p.with ?? '', placeholder: 'fr:A14', autocomplete: 'off' });
    const main = h('input', { type: 'checkbox' });
    const nearRow = h('label', {}, h('span.small', {}, t('Next to the code')), near);
    const preview = h('div.rv-preview');
    const show = async () => {
      nearRow.hidden = type.value !== 'unit';
      const c = (type.value === 'unit' ? near.value : code.value).trim();
      if (!c) { preview.replaceChildren(); return null; }
      try {
        const g = await get(`/api/v1/review/lookup?code=${encodeURIComponent(c)}`);
        preview.replaceChildren(targetCard({ type: 'picture', code: c, target: g }));
        return g;
      } catch {
        preview.replaceChildren(h('span.small.error', {}, type.value === 'picture'
          ? t('{code} is not in the database: choose “a new code, next to another one”.', { code: c })
          : t('{code} is not in the database.', { code: c })));
        return null;
      }
    };
    for (const el of [type, code, near]) el.addEventListener('change', show);
    const form = h('form.rv-fix', { hidden: true, onsubmit: (e) => { e.preventDefault(); decide(item, 'accept', { final: { type: type.value, code: code.value.trim(), with: near.value.trim() || null, main: main.checked } }); } },
      h('label', {}, h('span.small', {}, t('It is')), type),
      h('label', {}, h('span.small', {}, t('Code')), code),
      nearRow,
      h('label.row', {}, main, ' ', t('show it everywhere for this code')),
      preview,
      h('div', {}, h('button.btn.primary', { type: 'submit' }, t('Accept with this correction'))));
    const correct = () => { form.hidden = !form.hidden; if (!form.hidden) { show(); code.focus(); } };
    const alt = (a, i) => () => decide(item, 'accept', { final: { type: a.type, code: a.code, with: a.with } });
    return {
      accept: () => decide(item, 'accept'),
      correct,
      alternatives: item.alternatives.map(alt),
      node: h('article.rv-card.rv-picture', {},
        h('div.rv-pic', {},
          h('a', { href: item.image, target: '_blank', rel: 'noopener' }, h('img', { src: item.image, alt: item.file })),
          h('div', {}, h('b', {}, item.file)),
          item.file_code ? h('div.small.muted', {}, t('Code from the file name: {code}', { code: item.file_code })) : null,
          item.florence ? h('div.small.muted', {}, [item.florence.look.join(' · '), item.florence.text ? `« ${item.florence.text} »` : null, item.florence.name].filter(Boolean).join(' — ')) : null),
        h('div.rv-main', {},
          h('header.rv-head', {}, h('h2', {}, question(p)), confidence(item)),
          targetCard(p),
          item.reason ? h('p.rv-reason', {}, item.reason) : null,
          actions(item, { accept: () => decide(item, 'accept'), acceptLabel: t('Accept'), correct }),
          form,
          item.alternatives.length ? [
            h('h3.rv-alts-title', {}, t('Or rather')),
            h('div.rv-alts', {}, item.alternatives.map((a, i) => h('button.rv-alt', { type: 'button', onclick: alt(a, i) },
              a.target?.picture ? h('img', { src: a.target.picture, alt: '', loading: 'lazy' }) : h('span.noimg', {}, '—'),
              h('span.small', {}, h('kbd', {}, String(i + 1)), ' ', a.type === 'unit' && !a.exists ? t('new code, next to {code}', { code: a.with }) : t('picture of {code}', { code: a.code })),
              a.target ? h('span.small.muted', {}, a.target.reference, ' · ', displayName(a.target.name)) : null)))] : null)),
    };
  };

  function actions(item, { accept, acceptLabel, correct = null }) {
    return h('div.rv-actions', {},
      h('button.btn.primary', { type: 'button', onclick: accept }, icon('check'), acceptLabel, ' ', h('kbd', {}, 'A')),
      h('button.btn', { type: 'button', onclick: () => decide(item, 'reject') }, icon('close'), t('Refuse'), ' ', h('kbd', {}, 'X')),
      correct ? h('button.btn', { type: 'button', onclick: correct }, icon('edit'), t('Correct'), ' ', h('kbd', {}, 'C')) : null,
      h('span.grow'),
      h('button.btn', { type: 'button', disabled: pos === 0, onclick: () => go(-1) }, '←'),
      h('button.btn', { type: 'button', onclick: () => go(1) }, t('Skip'), ' →'));
  }

  let current = null;
  function draw() {
    drawTabs();
    const item = data.items[pos];
    if (!item) {
      current = null;
      progress.textContent = '';
      stage.replaceChildren(h('div.rv-empty', {},
        h('p', {}, t('Nothing waiting. 🎉')),
        h('p.small.muted', {}, t('Look for duplicates on the site, or add a batch made on a computer (tools/mapping or tools/gather).'))));
      return;
    }
    current = item.kind === 'gather' ? gatherView(item) : pictureView(item);
    progress.textContent = t('{i} of {n}', { i: pos + 1, n: data.items.length });
    stage.replaceChildren(current.node);
    preload();
  }
  const go = (d) => { pos = Math.max(0, Math.min(data.items.length - 1, pos + d)); draw(); window.scrollTo({ top: 0 }); };

  const acceptSure = async () => {
    const sure = data.items.filter((x) => x.sure);
    if (!sure.length) return;
    if (!(await confirmDialog(t('Accept the {n} sure proposals shown, without looking at them one by one?', { n: sure.length })))) return;
    bulk.disabled = true;
    await queue;
    let ok = 0;
    const failed = [];
    for (const item of sure) {
      try { await post(`/api/v1/review/${item.kind}/${item.id}`, { action: 'accept' }); ok += 1; } catch (err) { failed.push(err.message); }
    }
    toast(t('{n} accepted.', { n: ok }) + (failed.length ? ` ${t('{n} could not be applied (they stay).', { n: failed.length })}` : ''), failed.length ? 'error' : 'info');
    pos = 0;
    load();
  };

  // add a batch: proposals.json (tools/mapping) or plan.json (tools/gather)
  const file = h('input', { type: 'file', accept: '.json,application/json', class: 'visually-hidden' });
  file.addEventListener('change', async () => {
    const f = file.files[0];
    file.value = '';
    if (!f) return;
    try {
      const r = await post('/api/v1/review/batches', { file: JSON.parse(await f.text()) });
      toast(t('{n} proposals added ({m} already known or no longer possible).', { n: r.added, m: r.skipped }));
      kind = r.kind;
      pos = 0;
      load();
    } catch (err) { toast(err instanceof SyntaxError ? t('This file is not JSON.') : err.message, 'error'); }
  });
  const scan = h('button.btn', { type: 'button', onclick: async () => {
    scan.disabled = true;
    try {
      const r = await post('/api/v1/review/scan', {});
      toast(t('{n} new gathering(s) to review ({m} found).', { n: r.added, m: r.found }));
      kind = 'gather';
      pos = 0;
      load();
    } catch (err) { toast(err.message, 'error'); }
    scan.disabled = false;
  } }, icon('search'), t('Look for duplicates'));

  const onKey = (e) => {
    if (!document.body.contains(stage)) { document.removeEventListener('keydown', onKey); return; }
    if (e.target.closest?.('input, select, textarea, dialog') || document.querySelector('dialog[open]') || e.ctrlKey || e.metaKey || e.altKey || !current) return;
    const k = e.key.toLowerCase();
    const item = data.items[pos];
    if (k === 'a' || k === 'enter') current.accept();
    else if (k === 'x') decide(item, 'reject');
    else if (k === 'c' && current.correct) current.correct();
    else if (k === 'arrowright') go(1);
    else if (k === 'arrowleft') go(-1);
    else if (/^[1-6]$/.test(k) && current.alternatives?.[Number(k) - 1]) current.alternatives[Number(k) - 1]();
    else return;
    e.preventDefault();
  };
  document.addEventListener('keydown', onKey);

  await load();
  return h('section.page.review', {},
    h('div.rv-top', {},
      h('h1', {}, t('To review')),
      h('span.grow'),
      scan,
      h('label.btn', { title: t('proposals.json of tools/mapping, or plan.json of tools/gather') }, icon('upload'), t('Add a batch'), file)),
    h('p.muted', {}, t('Proposals waiting for a decision. Nothing changes until you accept one; then it is applied at once, in the history of the signs.')),
    h('div.rv-bar-top', {}, tabs, progress, tally, h('span.grow'), bulk),
    stage,
    h('p.small.muted.rv-keys', {}, t('Keys: A accept · X refuse · C correct · 1–6 another place · ← → move')));
}
