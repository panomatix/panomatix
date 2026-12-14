// Duplicates to review (moderators): the signs outside the Convention that are most likely the same sign, in
// groups around the sign the others would join. Tick, then gather every ticked group in one go.
import { can, get, post } from '../api.js';
import { confirmDialog, fmtDate, h, signHref, toast } from '../dom.js';
import { navigate } from '../app.js';
import { t } from '../i18n.js';
import { icon } from '../icons.js';
import { displayName } from './list.js';
import { lookText } from './designs.js';

const PAGE = 40;
const SD = 'OTHER-SD';
const letter = (c) => c.split('-').at(-1);

/** Gatherings proposed by contributors from a sign page: the moderator gathers them or refuses them. */
function proposalsSection({ items, total }) {
  if (!items.length) return null;
  const card = (s) => (s.missing
    ? h('div.gather-card', {}, h('span.noimg', {}, '—'), h('span.sug-text', {}, t('Missing sign'), ' ', h('code', {}, s.reference)))
    : h('div.gather-card', {},
      s.image ? h('img', { src: s.image, alt: '', loading: 'lazy' }) : h('span.noimg', {}, '—'),
      h('span.sug-text', {},
        h('span', {}, h('a', { href: signHref(s.reference), target: '_blank' }, h('code.ref', {}, s.reference)), ' · ', t('{n} countries', { n: s.countries }),
          s.deleted ? h('span.badge.warn', {}, t('deleted')) : null),
        h('span.sug-name', {}, displayName(s.name)))));
  const decide = async (p, action) => {
    const ask = action === 'accept' ? t('Gather these {n} signs as proposed?', { n: p.signs.length }) : t('Refuse this proposal? Nothing changes.');
    if (!(await confirmDialog(ask))) return;
    try {
      await post(`/api/v1/gather-proposals/${p.id}/${action}`, {});
      toast(action === 'accept' ? t('Gathered.') : t('Proposal refused.'));
      // the page is kept: with hundreds of proposals, one is decided after the other
      boxes.get(p.id).remove();
      boxes.delete(p.id);
      left -= 1;
      title.textContent = t('Proposed ({n})', { n: left });
      if (!boxes.size) navigate('#/admin/duplicates');
    } catch (err) { toast(err.message, 'error'); }
  };
  let left = total;
  const boxes = new Map();
  const title = h('h2', {}, t('Proposed ({n})', { n: left }));
  const who = (p) => (p.automatic ? t('Proposed by the automatic comparison') : t('Proposed by {who}', { who: p.proposed_by ?? t('a deleted account') }));
  const view = (p) => {
    const box = h('div.dup-group', {},
      h('div.dup-into', {},
        h('div', {},
          h('div.small.muted', {}, who(p), ' · ', fmtDate(p.created_at)),
          p.comment ? h('div.small', {}, '« ', p.comment, ' »') : null,
          h('div.row', {},
            h('button.btn.primary', { type: 'button', onclick: () => decide(p, 'accept') }, t('Gather them')),
            h('button.btn', { type: 'button', onclick: () => decide(p, 'reject') }, t('Refuse')))),
      h('div.dup-members', {}, p.signs.map(card))));
    boxes.set(p.id, box);
    return box;
  };
  return h('section.dup-proposals', {},
    title,
    h('p.muted.small', {}, t('Proposed by contributors from a sign page, or by the automatic comparison. Gather them, or refuse them. The first {n} are shown.', { n: items.length })),
    items.map(view));
}

export async function viewDuplicates() {
  if (!can('moderator')) {
    navigate('#/');
    return h('p', {}, t('You must be signed in.'));
  }
  const [data, proposals] = await Promise.all([get('/api/v1/duplicates'), get('/api/v1/gather-proposals')]);
  const groups = data.groups;
  const picked = new Map(groups.map((g) => [g.into.reference, new Set(g.members.filter((m) => m.sure).map((m) => m.reference))]));

  // filters
  const letters = [...new Set(groups.map((g) => letter(g.into.category)))].sort();
  const category = h('select', {}, h('option', { value: '' }, t('All categories')),
    letters.map((l) => h('option', { value: l }, l === 'SD' ? t('Unclassified only') : t('category {c}', { c: l }))));
  const withSd = h('input', { type: 'checkbox' });
  const sureOnly = h('input', { type: 'checkbox' });
  let shown = PAGE;
  const visible = () => groups.filter((g) => (!category.value || letter(g.into.category) === category.value)
    && (!withSd.checked || g.into.category === SD || g.members.some((m) => m.category === SD))
    && (!sureOnly.checked || g.members.some((m) => m.sure)));

  const count = h('span.muted');
  const gatherBtn = h('button.btn.primary', { type: 'button', onclick: () => submit() });
  const updateCount = () => {
    const n = [...picked.values()].reduce((s, x) => s + x.size, 0);
    const g = [...picked.values()].filter((x) => x.size).length;
    gatherBtn.replaceChildren(icon('layers'), t('Gather the ticked signs ({n})', { n }));
    gatherBtn.disabled = !n;
    count.textContent = t('{g} group(s) ticked', { g });
  };

  const tile = (m, group) => {
    const box = h('input', { type: 'checkbox', checked: picked.get(group).has(m.reference) });
    box.addEventListener('change', () => { if (box.checked) picked.get(group).add(m.reference); else picked.get(group).delete(m.reference); updateCount(); });
    return h('label.gather-card', {},
      box,
      m.image ? h('img', { src: m.image, alt: '', loading: 'lazy' }) : h('span.noimg', {}, '—'),
      h('span.sug-text', {},
        h('span', {}, h('a', { href: signHref(m.reference), target: '_blank' }, h('code.ref', {}, m.reference)), ' · ', t('{n} countries', { n: m.countries }),
          m.category === SD ? h('span.badge', {}, t('unclassified')) : null),
        h('span.sug-name', {}, displayName(m.name)),
        h('span.small.muted', {}, lookText(m.labels)),
        h('span.small.sug-why', {}, m.score >= 100 ? t('same meaning') : t('meaning {p} % alike', { p: m.score }), ': « ', m.text, ' »',
          m.look < 100 ? ` · ${t('look {p} % alike', { p: m.look })}` : '')));
  };

  const groupView = (g) => {
    const a = g.into;
    return h('section.dup-group', {},
      h('div.dup-into', {},
        a.image ? h('img', { src: a.image, alt: '', loading: 'lazy' }) : h('span.noimg', {}, '—'),
        h('div', {},
          h('div.small.muted', {}, t('Joins')),
          h('a', { href: signHref(a.reference), target: '_blank' }, h('code.ref', {}, a.reference)),
          h('div.sug-name', {}, displayName(a.name)),
          h('div.small.muted', {}, t('{n} countries', { n: a.countries }), ' · ', a.category === SD ? t('unclassified') : t('category {c}', { c: letter(a.category) })),
          a.convention ? h('span.badge.ok', {}, t('Vienna Convention')) : null,
          g.members[0]?.into_text ? h('div.small', {}, '« ', g.members[0].into_text, ' »') : null)),
      h('div.dup-members', {}, g.members.map((m) => tile(m, a.reference))));
  };

  const list = h('div.dup-list');
  const draw = () => {
    const v = visible();
    list.replaceChildren(
      h('p.muted', {}, t('{n} group(s)', { n: v.length })),
      ...v.slice(0, shown).map(groupView),
      v.length > shown ? h('button.btn', { type: 'button', onclick: () => { shown += PAGE; draw(); } }, t('Show more ({n} left)', { n: v.length - shown })) : null);
  };
  for (const el of [category, withSd, sureOnly]) el.addEventListener('change', () => { shown = PAGE; draw(); });

  const setAll = (sure) => {
    for (const g of visible()) picked.set(g.into.reference, new Set(g.members.filter((m) => sure && m.sure).map((m) => m.reference)));
    draw();
    updateCount();
  };

  const submit = async () => {
    const chosen = groups.filter((g) => picked.get(g.into.reference).size)
      .map((g) => ({ signs: [g.into.reference, ...picked.get(g.into.reference)] }));
    const n = chosen.reduce((s, g) => s + g.signs.length - 1, 0);
    if (!n) return;
    if (!(await confirmDialog(t('Gather {n} sign(s) into {g} sign(s)? They are deleted after joining (they can be restored from their history).', { n, g: chosen.length })))) return;
    gatherBtn.disabled = true;
    try {
      const r = await post('/api/v1/duplicates/gather', { groups: chosen });
      toast(t('{n} sign(s) gathered.', { n: r.signs }));
      navigate('#/admin/duplicates');
    } catch (err) {
      toast(err.message, 'error');
      updateCount();
    }
  };

  draw();
  updateCount();
  return h('section.page.duplicates', {},
    h('h1', {}, t('Duplicates to review')),
    h('p.muted', {}, t('Signs outside the Convention that are most likely the same sign: same category (or unclassified), no country in common, the same meaning (name or description of their national signs) and the same look (a close one for an unclassified sign). Each group joins the classified sign with the lowest number. The sure ones (same meaning, same look) are ticked; check the pictures before gathering.'),
      ' ', t('A group around a Convention sign joins it: its national signs go into the design with the same look.')),
    proposalsSection(proposals),
    h('div.row.dup-tools', {},
      h('label', {}, t('Category'), ' ', category),
      h('label.row', {}, withSd, ' ', t('With unclassified signs')),
      h('label.row', {}, sureOnly, ' ', t('Sure ones only')),
      h('span.grow'),
      h('button.btn', { type: 'button', onclick: () => setAll(true) }, t('Tick the sure ones')),
      h('button.btn', { type: 'button', onclick: () => setAll(false) }, t('Untick all'))),
    list,
    h('div.dup-foot', {}, count, gatherBtn));
}
