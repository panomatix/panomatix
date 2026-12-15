// Sign page: the sign and its ID; everything else behind "More information".
// Below, the designs and the related signs as tabs; in each tab, one tile per national sign
// with three actions: Info, Move, Edit.
import { can, countries, del, get, post, put, session, signPath, vocab } from '../api.js';
import { add, confirmDialog, downloadLink, downloadable, flag, fmtDate, h, setDownload, signHref, toast } from '../dom.js';
import { currentPath, navigate } from '../app.js';
import { displayName } from './list.js';
import { addUnit, codesOf, mainCode, modal, openMoveDialog, openMoveManyDialog, openUnitEditor, openUnitInfo, openVariantsDialog, panelChip, panelCount, panelPicsOf, panelStack, pretty, removeUnit, signWithPanels } from './unit.js';
import { lang, t } from '../i18n.js';
import { readOnlyBanner } from '../widgets.js';
import { EMPTY_WIKIDATA, wikidataField } from './wikidata.js';
import { icon } from '../icons.js';
import { kindLabel, kindsOf, openKindsDialog, openUnitKindsDialog } from './kinds.js';
import { designNo, isUnofficial, lookText, orderOf, openAddDesignDialog, openDeleteDesignDialog, openEditDesignDialog, openGatherDialog, emptyDesigns, openEmptyDesignsDialog, openGraftDialog, openMergeDesignDialog, openReorganizeDialog, openMergeDialog, openMoveDesignDialog, openCategoryDialog } from './designs.js';

const POS_LABEL = { top: 'Above the sign', bottom: 'Below the sign', left: 'Left of the sign', right: 'Right of the sign' };
const isRef = (r) => /^(VIENNA|VIENNA2006|OTHER):/.test(r);

/** A reference to another sign or a national code, with its image when one exists (used by other views too). */
export function refChip(ref) {
  return panelChip(ref);
}

export function panelsView(additional) {
  const rows = [];
  for (const pos of ['top', 'bottom', 'left', 'right']) {
    for (const slot of [...(additional?.[pos] ?? [])].sort((a, b) => a.index - b.index)) {
      rows.push(h('tr', {},
        h('td', {}, t(POS_LABEL[pos])),
        h('td.num', {}, slot.index),
        h('td', {}, slot.reference.length ? slot.reference.map(refChip) : h('span.muted', {}, t('empty slot')))));
    }
  }
  if (!rows.length) return h('p.muted.small', {}, t('No additional panel.'));
  return h('table.compact', {}, h('thead', {}, h('tr', {}, h('th', {}, t('Position')), h('th', {}, t('Slot')), h('th', {}, t('Admissible panels')))), h('tbody', {}, rows));
}

function kv(label, value) {
  if (value === undefined) return null;
  return h('div.kv', {}, h('span.k', {}, t(label)), h('span.v', {}, value === null ? h('span.muted', {}, '—') : value instanceof Node ? value : typeof value === 'boolean' ? t(value ? 'yes' : 'no') : String(value)));
}

function i18n(obj) {
  const entries = Object.entries(obj ?? {});
  if (!entries.length) return h('span.muted', {}, '—');
  return h('dl.i18n', {}, entries.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v ?? h('span.muted', {}, '—'))]));
}

/** Short text of the labels an official image carries: "triangle · white · border red · symbol black". */
function labelsText(l) {
  return [l.shape, l.background_color, l.border_color && t('border {c}', { c: l.border_color }), l.symbol_color && t('symbol {c}', { c: l.symbol_color }),
    l.band && l.band !== 'none' ? `${l.band}${l.band_color ? ` (${l.band_color})` : ''}` : null,
    l.prohibition_bar ? `${l.prohibition_bar}${l.bar_continuity ? ` (${l.bar_continuity})` : ''}` : null]
    .filter(Boolean).map((x) => x.replace(/_/g, ' ')).join(' · ');
}

/** Picture of the first country (in the order of the tiles) that has one: its main code first, then its variants. */
const firstImage = (jurs, imgs) => {
  const sorted = Object.entries(jurs ?? {}).sort((a, b) => pretty(a[0]).localeCompare(pretty(b[0])));
  for (const [, j] of sorted) for (const c of [mainCode(j), ...codesOf(j)]) if (imgs[c]?.length) return imgs[c][0];
  return null;
};

// --- reading or editing -------------------------------------------------------------------------
// A sign page opens for reading: its pictures and countries. Signed-in users switch on "Edit" to get
// the editing tools (kept for their next pages).

const EDIT_KEY = 'pmx_edit';
const editMode = () => { try { return localStorage.getItem(EDIT_KEY) === '1'; } catch { return false; } };
const setEditMode = (on) => { try { localStorage.setItem(EDIT_KEY, on ? '1' : '0'); } catch { /* not remembered */ } };

/** A small drop-down menu: "Actions ▾" and its buttons (null ones are left out). */
function menu(label, items) {
  const list = items.filter(Boolean);
  if (!list.length) return null;
  const box = h('details.menu', {}, h('summary.btn.small', {}, label, ' ', h('span.caret', { 'aria-hidden': 'true' }, '▾')), h('div.menu-list', { role: 'menu' }, list));
  box.addEventListener('click', (e) => { if (e.target.closest('.menu-list button')) box.open = false; });
  return box;
}
document.addEventListener('click', (e) => {
  for (const d of document.querySelectorAll('details.menu[open]')) if (!d.contains(e.target)) d.open = false;
});

// --- name of the sign ----------------------------------------------------------------------------

/** Rename a sign: its name in each language (the languages of the site, plus those it already has). */
function openRenameDialog(s) {
  const ref = s.data.reference;
  const old = s.data.name ?? {};
  const langs = [...new Set(['en', 'fr', 'de', 'es', ...Object.keys(old)])];
  const inputs = langs.map((l) => [l, h('input', { type: 'text', maxlength: 4000, value: old[l] ?? '', placeholder: t('Name') })]);
  const comment = h('input', { type: 'text', maxlength: 500, placeholder: t('Summary of your change (optional)') });
  const submit = async () => {
    const name = Object.fromEntries(inputs.map(([l, i]) => [l, i.value.trim()]).filter(([, v]) => v));
    if (!Object.keys(name).length) { toast(t('Give the name in at least one language.'), 'error'); return; }
    try {
      await put(signPath(ref), { version: s.version, data: { ...s.data, name }, comment: comment.value || `Renamed: ${name.en ?? Object.values(name)[0]}` });
      toast(t('Saved'));
      close();
      navigate(`#${currentPath()}`);
    } catch (err) { toast(err.message, 'error'); }
  };
  const { close } = modal('dialog', t('Rename {ref}', { ref }),
    h('div.name-form', {}, inputs.map(([l, i]) => h('label.row', {}, h('code.lang', {}, l), i))),
    h('div.row.end.modal-foot', {}, comment, h('button.btn.primary', { type: 'button', onclick: submit }, t('Save'))));
  inputs.find(([l]) => l === lang)?.[1].focus();
}

// --- "More information" --------------------------------------------------------------------

function openSignInfo(s, voc, { selectTab }) {
  const d = s.data;
  const ref = s.data.reference;
  const cat = d.category.split('-').at(-1);
  const dlg = h('dialog.dialog.wide', { 'aria-label': ref });
  const close = () => { dlg.close(); dlg.remove(); };
  const actions = h('div.actions', {},
    h('a.btn', { href: signHref(ref, '/history'), onclick: close }, t('History')),
    h('button.btn', {
      type: 'button',
      onclick: () => {
        const blob = new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' });
        const a = h('a', { href: URL.createObjectURL(blob), download: `${ref.replace(/[^\w.-]+/g, '_')}.json` });
        a.click();
        URL.revokeObjectURL(a.href);
      },
    }, t('Download JSON')),
    session.user && !s.deleted ? h('a.btn', { href: signHref(ref, '/edit'), onclick: close }, t('Full editor (JSON)')) : null,
    can('moderator') && !s.deleted ? h('button.btn.danger', {
      type: 'button',
      onclick: async () => {
        const comment = await confirmDialog(t('Delete {ref}? It can be restored from its history.', { ref }), { input: true, placeholder: t('Reason') });
        if (comment === null) return;
        try {
          // a deleted OTHER sign is renamed (OTHER:A-deleted-N) and leaves the numbering
          const r = await del(signPath(ref), { version: s.version, comment });
          toast(t('Sign deleted.'));
          close();
          navigate(signHref(r.reference ?? ref));
        } catch (err) { toast(err.message, 'error'); }
      },
    }, t('Delete')) : null,
    can('moderator') && s.deleted ? h('button.btn.primary', {
      type: 'button',
      onclick: async () => {
        try {
          const r = await post(`${signPath(ref)}/restore`, { version: s.version });
          toast(t('Sign restored.'));
          close();
          navigate(signHref(r.reference ?? ref));
        } catch (err) { toast(err.message, 'error'); }
      },
    }, t('Restore')) : null);

  add(dlg,
    h('header.modal-head', {},
      h('div', {},
        h('p.crumbs', {}, `${d.category} — ${t(voc.categoryNames[cat] ?? '')}`),
        h('h2', {}, displayName(d.name) || ref, ' ', h('code.ref', {}, ref)),
        h('p.muted.small', {}, t('version {v} · updated {d}', { v: s.version, d: fmtDate(s.updated_at) }) + (s.updated_by ? t(' by {name}', { name: s.updated_by.display_name }) : ''))),
      h('button.btn.close', { type: 'button', 'aria-label': t('Close'), onclick: close }, icon('close'))),
    actions,
    h('section.box', {},
      h('h3', {}, t('General')),
      h('div.grid2', {},
        h('div', {}, h('h5', {}, t('Name')), i18n(d.name)),
        h('div', {}, h('h5', {}, t('Description')), i18n(d.description))),
      h('div.kvs', {},
        kv('Category', d.category), kv('Category name', d.categoryName),
        kv('Legacy references', d.legacyReferences.join(', ') || '—'),
        kv('Symbol may be reversed', d.symbolMayBeReversed), kv('Wikidata', /^Q[1-9]/.test(d.wikidata ?? '') ? h('a', { href: `https://www.wikidata.org/wiki/${d.wikidata}`, target: '_blank', rel: 'noopener noreferrer' }, d.wikidata) : '—'), kv('Note', d.note))),
    d.osm ? h('section.box', {},
      h('h3', {}, t('OpenStreetMap')),
      h('div.kvs', {}, kv('Generic traffic_sign', d.osm.traffic_sign_generic)),
      d.osm.implied_tags ? h('p', {}, Object.entries(d.osm.implied_tags).map(([k, v]) => h('code.chip', {}, `${k}=${v}`))) : h('p.muted.small', {}, t('No implied tags.'))) : null,
    h('section.box', {}, h('h3', {}, t('Additional panels (Convention level)')), panelStack(d.officialSign.additional, s.vienna_images?.[0]?.url)),
    s.vienna_images?.length ? h('section.box', {},
      h('h3', {}, t('Official models (Vienna Convention, 2026 amendment)')),
      h('div.official', {}, s.vienna_images.map((im) => h('figure', {},
        h('img', { src: im.url, alt: im.name, loading: 'lazy' }),
        h('figcaption', {},
          h('span.small', {}, labelsText(im.labels)),
          im.designs.length
            ? h('span.small', {}, im.designs.map((n, k) => [k ? ', ' : '', h('button.linkish', { type: 'button', onclick: () => { close(); selectTab(`d${n}`, true); } }, t('Design {n}', { n: n + 1 }))]))
            : h('span.badge.warn', { title: t('No design of this sign carries these labels in the database.') }, t('no matching design')),
          im.commons ? h('a.small', { href: `https://commons.wikimedia.org/wiki/${encodeURIComponent(im.commons.replace(/ /g, '_'))}`, target: '_blank', rel: 'noopener noreferrer' }, 'Commons') : null,
          im.license ? h('span.muted.small', {}, im.license) : null))))) : null);
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) close(); });
  document.body.append(dlg);
  dlg.showModal();
}

// --- national sign tiles -------------------------------------------------------------------

/** The values a national sign shows (speed, width, weight…) with their unit: "50 · 60 · 80 km/h",
 *  "4–10 t" for a long list. Parameters without a known value are left out. */
function parameterLine(parameters, hide = [], kinds = null) {
  // the kinds of the sign are shown with their names ("Motorways"), not their values ("motorway")
  const named = (key, v) => (kinds && key === kinds.parameter ? kindLabel(kinds.values.find((x) => x.value === v)?.label) || v : v);
  const fmt = (v) => (typeof v === 'number' ? v.toLocaleString(lang) : v);
  const parts = Object.entries(parameters ?? {}).filter(([key, p]) => p.values?.length && !hide.includes(key)).map(([key, p]) => {
    const nums = p.values.every((v) => typeof v === 'number');
    const shown = nums && p.values.length > 3 ? `${fmt(Math.min(...p.values))}–${fmt(Math.max(...p.values))}` : [...new Set(p.values)].map((v) => named(key, fmt(v))).join(' · ');
    return h('span.param', { title: `${p.description ?? key}`, dataset: { key } }, shown, p.unit ? ` ${p.unit}` : '');
  });
  return parts.length ? h('span.tile-params', {}, parts) : null;
}

/** After national signs moved away from `ref`: stay on its page, unless it has no national sign left. */
export const afterMove = (ref) => async (r) => {
  try {
    if (r?.reference && r.reference !== ref) {
      const left = (await get(signPath(ref))).data;
      const n = [...(left.officialSign?.designs ?? []), ...(left.relatedSigns ?? [])].reduce((k, c) => k + Object.keys(c.jurisdictions ?? {}).length, 0);
      if (!n) { navigate(`${signHref(r.reference)}${r.loc ? `?tab=${r.loc}` : ''}`); return; }
    }
  } catch { /* stay */ }
  navigate(`#${currentPath()}`);
};

function unitTile(ctx, loc, where, jurKey, jur, { hide = [] } = {}) {
  const code = mainCode(jur);
  const img = codesOf(jur).map((c) => ctx.images[c]?.[0]).find(Boolean);
  const others = codesOf(jur).length - 1;
  const panels = panelCount(jur.additional);
  const editable = ctx.editable;
  const reload = () => navigate(`#${currentPath()}`);
  const fail = (err) => toast(err.message, 'error');
  // from the Info dialog: close it, then open the next one
  const then = (fn) => (e) => { const d = e.target.closest('dialog'); d.close(); d.remove(); fn().catch(fail); };
  const edit = () => openUnitEditor(ctx.ref, loc, jurKey, { onSaved: reload });
  const info = () => openUnitInfo({
    reference: ctx.ref, jurKey, jur, images: ctx.images, where,
    actions: editable ? [
      h('button.btn.danger', { type: 'button', onclick: then(async () => { if (await removeUnit(ctx.ref, loc, jurKey)) reload(); }) }, icon('trash'), t('Remove')),
      others > 0 ? h('button.btn', { type: 'button', onclick: then(() => openVariantsDialog(ctx.ref, loc, jurKey, { onSaved: reload })) }, icon('layers'), t('Variants ({n})', { n: others + 1 })) : null,
      h('button.btn', { type: 'button', title: t('Move to another design, related sign or sign'), onclick: then(() => openMoveDialog(ctx.ref, loc, jurKey, { onMoved: afterMove(ctx.ref) })) }, icon('move'), t('Move')),
      h('button.btn.primary', { type: 'button', onclick: then(edit) }, icon('edit'), t('Edit')),
    ] : null,
  });
  return h('article.tile', { dataset: { jur: jurKey, search: `${jurKey} ${jur.countryCode} ${codesOf(jur).join(' ')} ${Object.values(jur.languages ?? {}).map((l) => l.text ?? '').join(' ')}`.toLowerCase() } },
    editable ? h('span.tile-check', { 'aria-hidden': 'true' }, icon('check')) : null,
    // the whole card opens the national sign (details and every action)
    h('button.tile-main', { type: 'button', title: editable ? t('Details and actions') : t('Details'), onclick: info },
      h('span.tile-img', {}, img ? [signWithPanels(h('img', { src: img, alt: code, loading: 'lazy' }), panelPicsOf(jur.additional, ctx.panelImages)), downloadLink(img)] : h('span.noimg', {}, t('no image'))),
      h('span.tile-id', {},
        h('span.tile-country', {}, flag(jur.countryCode, { title: jur.countryCode.toUpperCase() }), ' ', pretty(jurKey)),
        h('code', { title: code }, code || '—'),
        h('span.tile-badges', {},
          others > 0 ? h('span.badge', { title: codesOf(jur).join(', ') }, t('+{n} variant(s)', { n: others })) : null,
          panels ? h('span.badge', { title: t('{n} additional panel(s)', { n: panels }) }, `▭ ${panels}`) : null,
          jur.leftHandTrafficVariant ? h('span.badge', { title: t('left-hand traffic') }, 'LHT') : null),
        parameterLine(jur.parameters, hide, ctx.sign.data.kinds ?? null))),
    editable ? h('div.tile-actions', {},
      h('button.btn.small', { type: 'button', title: t('Edit this national sign and its panels'), onclick: () => edit().catch(fail) }, icon('edit'), t('Edit')),
      ctx.sign.data.kinds ? h('button.btn.small', {
        type: 'button', title: t('Kinds of this national sign'),
        onclick: () => openUnitKindsDialog(ctx.sign, loc, jurKey, jur, { onSaved: reload }),
      }, icon('layers'), t('Kinds')) : null) : null);
}

// --- kinds of the sign (entry.kinds): another way to group its national signs ---------------------

/** The values of kinds.pairedWith that go with kind v (same place in both lists): "A" of "A · N" for motorway. */
function pairedValues(kinds, jur, v) {
  const mine = (jur.parameters?.[kinds.parameter]?.values ?? []).map(String);
  const paired = jur.parameters?.[kinds.pairedWith]?.values ?? [];
  return mine.length === paired.length ? paired.filter((_, k) => mine[k] === v) : paired;
}

/** The national signs of every design, grouped by kind; a national sign of two kinds shows in both. */
function kindsView(ctx, designs, kinds) {
  const groups = new Map(kinds.values.map((x) => [x.value, []])); // every kind, even without national sign yet
  orderOf(ctx.sign).forEach((i) => Object.entries(designs[i].jurisdictions ?? {}).forEach(([jurKey, jur]) => {
    const values = kindsOf(kinds, jur).length ? kindsOf(kinds, jur) : [null];
    for (const v of values) groups.set(v, [...(groups.get(v) ?? []), { i, jurKey, jur }]);
  }));
  const order = kinds.values.map((x) => x.value);
  const rank = (v) => (v === null ? 1e6 : order.includes(v) ? order.indexOf(v) : 1e5);
  const name = (v) => (v === null ? t('Kind not given') : kindLabel(kinds.values.find((x) => x.value === v)?.label) || v.replace(/_/g, ' '));
  return h('div.by-type', {}, [...groups].sort((a, b) => rank(a[0]) - rank(b[0]) || String(a[0]).localeCompare(String(b[0]))).map(([v, items]) => h('section.type-group', {},
    h('h3', {}, name(v), ' ', h('span.muted', {}, `(${items.length})`)),
    items.length ? h('div.tiles', {}, items.sort((a, b) => pretty(a.jurKey).localeCompare(pretty(b.jurKey)) || designNo(ctx.sign, a.i) - designNo(ctx.sign, b.i)).map(({ i, jurKey, jur }) => {
      const tile = unitTile(ctx, `d${i}`, t('Design {n}', { n: designNo(ctx.sign, i) }), jurKey, jur, { hide: [kinds.parameter] });
      tile.querySelector('.tile-badges')?.prepend(h('span.badge.design-badge', { title: lookText(designs[i]) }, t('Design {n}', { n: designNo(ctx.sign, i) })));
      // the paired parameter: only its values that go with this kind
      const shown = kinds.pairedWith && v !== null ? tile.querySelector(`.tile-params .param[data-key="${kinds.pairedWith}"]`) : null;
      if (shown) shown.textContent = pairedValues(kinds, jur, v).join(' · ');
      return tile;
    })) : h('p.muted.small', {}, t('No national sign of this kind yet.')))));
}

/** A sign with kinds: tabs "By kind" (its name can be set) and "By design" above its national signs. */
function designsOrTypes(ctx, designs, byDesign) {
  const kinds = ctx.sign.data.kinds;
  if (!kinds) return byDesign;
  const views = new Map([['kind', { label: kindLabel(kinds.label) || t('By kind'), view: kindsView(ctx, designs, kinds) }], ['design', { label: t('By design'), view: byDesign }]]);
  let mode = 'kind';
  try { if (localStorage.getItem('pmx_group') === 'design') mode = 'design'; } catch { /* default */ }
  if (ctx.wanted?.startsWith('d')) mode = 'design'; // a link to one design (?tab=d2) shows it
  const buttons = new Map([...views].map(([k, x]) => [k, h('button', { type: 'button', role: 'tab' }, x.label)]));
  const show = (m) => {
    for (const [k, x] of views) x.view.hidden = k !== m;
    for (const [k, b] of buttons) b.setAttribute('aria-selected', String(k === m));
  };
  for (const [k, b] of buttons) {
    b.addEventListener('click', () => {
      show(k);
      try { localStorage.setItem('pmx_group', k); } catch { /* not remembered */ }
    });
  }
  show(mode);
  return h('div', {}, h('div.seg.group-switch', { role: 'tablist', 'aria-label': t('Group the national signs') }, [...buttons.values()]), [...views.values()].map((x) => x.view));
}

function tilesGrid(ctx, loc, where, jurs, props) {
  const entries = Object.entries(jurs ?? {}).sort((a, b) => pretty(a[0]).localeCompare(pretty(b[0])));
  const filter = entries.length > 12 ? h('input.tile-filter', { type: 'search', placeholder: t('Filter: country or code…') }) : null;
  const grid = h('div.tiles', {},
    entries.map(([k, j]) => unitTile(ctx, loc, where, k, j)),
    ctx.editable ? h('button.tile.tile-add', {
      type: 'button',
      onclick: async () => addUnit(ctx.ref, loc, new Set(Object.keys(jurs ?? {})), await countries(), { onSaved: () => navigate(`#${currentPath()}`) }).catch((err) => toast(err.message, 'error')),
    }, h('span.plus', {}, icon('plus')), t('Add a national sign')) : null);
  filter?.addEventListener('input', () => {
    const q = filter.value.trim().toLowerCase();
    grid.querySelectorAll('article.tile').forEach((el) => { el.hidden = Boolean(q) && !el.dataset.search.includes(q); });
  });
  // selection mode: a click on a card ticks it; then move every ticked country at once
  const picked = new Set();
  const count = h('strong', {});
  const moveBtn = h('button.btn.primary', {
    type: 'button',
    onclick: () => openMoveManyDialog(ctx.ref, loc, [...picked], { onMoved: afterMove(ctx.ref) }).catch((err) => toast(err.message, 'error')),
  }, icon('move'), t('Move'));
  const tiles = () => [...grid.querySelectorAll('article.tile')];
  const sync = () => {
    tiles().forEach((el) => el.classList.toggle('picked', picked.has(el.dataset.jur)));
    count.textContent = t('{n} selected', { n: picked.size });
    moveBtn.disabled = !picked.size;
  };
  const bar = h('div.select-bar', { hidden: true },
    count,
    h('button.btn.small', { type: 'button', onclick: () => { tiles().filter((el) => !el.hidden).forEach((el) => picked.add(el.dataset.jur)); sync(); } }, t('Select all')),
    h('button.btn.small', { type: 'button', onclick: () => { picked.clear(); sync(); } }, t('Clear')),
    h('span.grow'),
    moveBtn);
  const selectBtn = ctx.editable && entries.length > 1 ? h('button.btn.small', { type: 'button', 'aria-pressed': 'false', title: t('Tick several countries to move them together') }, icon('check'), t('Select')) : null;
  selectBtn?.addEventListener('click', () => {
    const on = !grid.classList.contains('selecting');
    grid.classList.toggle('selecting', on);
    selectBtn.setAttribute('aria-pressed', String(on));
    selectBtn.replaceChildren(icon('check'), on ? t('Done') : t('Select'));
    bar.hidden = !on;
    if (!on) picked.clear();
    sync();
  });
  grid.addEventListener('click', (e) => {
    if (!grid.classList.contains('selecting')) return;
    const tile = e.target.closest('article.tile');
    if (!tile) return;
    e.preventDefault();
    e.stopPropagation();
    const k = tile.dataset.jur;
    if (picked.has(k)) picked.delete(k); else picked.add(k);
    sync();
  }, true);
  return [
    h('div.row.between.tiles-head', {}, h('h4', {}, t('National signs ({n})', { n: entries.length })), h('div.row', {}, selectBtn, filter)),
    bar,
    entries.length || ctx.editable ? grid : h('p.muted.small', {}, t('No country uses this yet.')),
  ];
}

// --- official models ---------------------------------------------------------------------------

/** Every official picture of the Convention for this sign, under the big one: a click shows it in
 *  place of the big picture; the designs it belongs to are named (or flagged when none matches). */
/** A button shown once the signs that are most likely the same as this one are found (none: nothing): OTHER signs,
 *  and for an OTHER sign the Convention sign it most likely is. */
function nearDuplicatesButton(s) {
  const slot = h('span.contents');
  const moderator = can('moderator');
  if (moderator) {
    // moderators: one button that analyses every OTHER sign likely to be grafted into a design of this sign
    slot.append(h('button.btn', {
      type: 'button', title: t('Analyse the signs outside the Convention that could be grafted into a design of this sign'),
      onclick: async (ev) => {
        const b = ev.currentTarget;
        b.disabled = true;
        try { { const a = await get(`${signPath(s.data.reference)}/graft-analysis`); openGraftDialog(s, a.items, a); } } catch (err) { toast(err.message, 'error'); } finally { b.disabled = false; }
      },
    }, icon('layers'), t('Analyse the OTHER signs')));
    slot.append(h('button.btn', {
      type: 'button', title: t('National signs filed in a design of another look, or that fit another sign of this category better'),
      onclick: async (ev) => {
        const b = ev.currentTarget;
        b.disabled = true;
        try { openReorganizeDialog(s, await get(`${signPath(s.data.reference)}/reorganize-analysis`)); } catch (err) { toast(err.message, 'error'); } finally { b.disabled = false; }
      },
    }, icon('layers'), t('Reorganise')));
    const empty = emptyDesigns(s);
    if (empty.length) slot.append(h('button.btn', { type: 'button', title: t('Designs no country uses'), onclick: () => openEmptyDesignsDialog(s) }, icon('trash'), t('Empty designs ({n})', { n: empty.length })));
    if (s.data.reference.startsWith('OTHER:')) {
      slot.append(h('button.btn', {
        type: 'button', title: t('Filed under the wrong category? Move it to the right one'),
        onclick: async () => openCategoryDialog(s, (await vocab()).categoryNames),
      }, icon('layers'), t('Change category')));
    }
    return slot;
  }
  get(`${signPath(s.data.reference)}/near-duplicates`).then(({ items }) => {
    if (!items.length) return;
    slot.append(h('button.btn', {
      type: 'button', title: moderator ? t('Signs of the same category that are most likely this same sign') : t('Ask a moderator to gather the signs that are most likely this same sign'),
      onclick: () => openGatherDialog(s, items, { propose: !moderator }),
    }, icon('layers'), moderator ? t('Near-identical signs ({n})', { n: items.length }) : t('Propose a gathering ({n})', { n: items.length })));
  }).catch(() => {});
  return slot;
}

function officialStrip(ctx, heroImg) {
  // The pictures matching a design already show in the "Designs" tabs below: only those matching no
  // design of the database are listed here, so they are not lost (their colours differ from every design).
  const unmatched = ctx.official.filter((im) => !im.designs.length);
  if (!unmatched.length) return null;
  const note = h('span.badge.warn', { title: t('No design of this sign carries these labels in the database.') }, t('no matching design'));
  // The big picture is the only one: a note under it is enough.
  if (unmatched.length === 1 && ctx.official[0] === unmatched[0]) return h('p.small', {}, note);
  const strip = h('div.official-strip', { role: 'group', 'aria-label': t('Official models (Vienna Convention, 2026 amendment)') },
    unmatched.map((im) => {
      const btn = h('button.official-thumb', {
        type: 'button',
        'aria-pressed': String(ctx.official[0] === im),
        title: labelsText(im.labels),
        onclick: () => {
          heroImg.src = im.url;
          setDownload(heroImg, im.url);
          heroImg.title = labelsText(im.labels);
          strip.querySelectorAll('.official-thumb').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
        },
      }, h('img', { src: im.url, alt: im.name, loading: 'lazy' }));
      return h('figure', {}, btn, h('figcaption.small', {}, note.cloneNode(true)));
    }));
  return strip;
}

// --- Wikidata --------------------------------------------------------------------------------

/** Wikidata field of the sign (where = null), of design i ('d', i) or of related sign i ('r', i).
 *  Saving sends the whole entry with the version that was read, so a concurrent edit is detected. */
function wikidataOf(ctx, where = null, i = 0) {
  const target = (data) => (where === 'd' ? data.officialSign.designs[i] : where === 'r' ? data.relatedSigns[i] : data);
  const what = where === 'd' ? `design ${designNo(ctx.sign, i)}` : where === 'r' ? `related sign ${i + 1}` : 'sign'; // history comments stay in English
  const value = target(ctx.sign.data).wikidata;
  if (!ctx.editable && (!value || value === EMPTY_WIKIDATA)) return null;
  return wikidataField({
    value,
    editable: ctx.editable,
    onSave: async (id) => {
      const data = structuredClone(ctx.sign.data);
      const obj = target(data);
      if (id) obj.wikidata = id;
      else if (where === 'r') delete obj.wikidata; // optional on related signs
      else obj.wikidata = EMPTY_WIKIDATA;
      const comment = id ? `Wikidata (${what}): ${id}` : `Wikidata (${what}) removed`;
      try {
        await put(signPath(ctx.ref), { data, version: ctx.sign.version, comment });
      } catch (err) {
        if (err.status === 409) throw new Error(t('Someone else changed this sign meanwhile: reload the page and try again.'));
        throw err;
      }
      toast(t('Saved'));
      navigate(`#${currentPath()}`);
    },
  });
}

// --- tabs ------------------------------------------------------------------------------------

function designPanel(ctx, d, i) {
  const official = ctx.official.filter((im) => im.designs.includes(i));
  const national = official.length ? null : firstImage(d.jurisdictions, ctx.images);
  const mayChange = ctx.editable && (!ctx.ref.startsWith('VIENNA') || isUnofficial(ctx.sign, i) || can('moderator'));
  return [
    h('div.tabpanel-head', {},
      official.length || national ? h('div.tab-models', {}, official.length
        ? official.map((im) => downloadable(h('img', { src: im.url, alt: im.name, title: t('Official model (Vienna Convention)') }), im.url))
        : downloadable(h('img', { src: national, alt: '', title: t('No official model: picture of the first country using this design') }), national)) : null,
      h('div', {},
        h('h3', {}, t('Design {n}', { n: designNo(ctx.sign, i) }), isUnofficial(ctx.sign, i) ? h('span.badge.warn', { title: t('No official model of the Convention shows this design: some countries use it.') }, t('unofficial')) : null),
        h('p.design-look', {}, lookText(d) || '—'),
        d.mirrored ? h('p.small.muted', {}, t('mirrored')) : null,
        ctx.editable ? h('p.small.muted', {},
          t('Versions'), ': ', d.versions.join(', ') || '—', ' · ', t('Legacy references'), ': ', d.legacyReferences.join(', ') || '—') : null,
        h('div.design-actions', {},
          wikidataOf(ctx, 'd', i),
          // designs drawn by the Convention: moderators only
          mayChange ? menu(t('Actions on this design'), [
            h('button', { type: 'button', role: 'menuitem', onclick: () => openEditDesignDialog(ctx.sign, i, ctx.voc) },
              icon('edit'), h('span', {}, h('strong', {}, t('Edit the design')), h('small', {}, t('Change its shape or colours')))),
            // a design drawn by the Vienna Convention stays: only its look can be corrected
            ...(ctx.ref.startsWith('VIENNA') && !isUnofficial(ctx.sign, i) ? [] : [
            h('button', { type: 'button', role: 'menuitem', onclick: () => openMergeDesignDialog(ctx.sign, i, { imageOf: firstImage }) },
              icon('merge'), h('span', {}, h('strong', {}, t('Merge with another design')), h('small', {}, t('Its countries join that design, then it is removed')))),
            h('button', { type: 'button', role: 'menuitem', onclick: () => openMoveDesignDialog(ctx.sign, i, ctx.voc, { imageOf: firstImage }) },
              icon('move'), h('span', {}, h('strong', {}, t('Move to another sign')), h('small', {}, t('With all its countries')))),
            h('button.danger', { type: 'button', role: 'menuitem', onclick: () => openDeleteDesignDialog(ctx.sign, i) },
              icon('trash'), h('span', {}, h('strong', {}, t('Delete the design')), h('small', {}, t('Its countries can move elsewhere first')))),
            ]),
          ]) : null),
        d.notes?.length ? h('ul.notes', {}, d.notes.map((n) => h('li', {}, n))) : null)),
    tilesGrid(ctx, `d${i}`, t('Design {n}', { n: designNo(ctx.sign, i) }), d.jurisdictions, d),
  ];
}

function relatedPanel(ctx, r, i) {
  const props = { shape: r.shape, background_color: r.background_color ?? r.background, border_color: r.border_color ?? r.border };
  return [
    h('div.tabpanel-head', {},
      firstImage(r.jurisdictions, ctx.images) ? h('div.tab-models', {}, downloadable(h('img', { src: firstImage(r.jurisdictions, ctx.images), alt: '' }), firstImage(r.jurisdictions, ctx.images))) : null,
      h('div', {},
        h('h3', {}, displayName(r.name) || r.reference, ' ', isRef(r.reference) ? h('a', { href: signHref(r.reference) }, h('code.ref', {}, r.reference)) : h('code.ref', {}, r.reference)),
        h('div.chips', {}, ['shape', 'background_color', 'border_color', 'symbol_color', 'background', 'border'].filter((p) => r[p] !== undefined && r[p] !== null).map((p) => h('span.chip', { title: p }, `${p.replace(/_/g, ' ')}: ${r[p]}`))),
        r.description ? h('p.small', {}, Object.values(r.description)[0] ?? '') : null,
        wikidataOf(ctx, 'r', i))),
    tilesGrid(ctx, `r${i}`, `${t('Related sign')} · ${displayName(r.name) || r.reference}`, r.jurisdictions, props),
  ];
}

/** Tabs: a strip of thumbnails; arrow keys move between them; the choice is kept in the URL (?tab=d2). */
function tabs(ctx, items, { label, empty }) {
  if (!items.length) return h('p.muted.small', {}, empty);
  const panel = h('div.tabpanel', { role: 'tabpanel' });
  const strip = h('div.tabstrip', { role: 'tablist', 'aria-label': label });
  const buttons = items.map((it) => h('button.tabthumb', {
    type: 'button', role: 'tab', id: `tab-${it.key}`, 'aria-selected': 'false', tabindex: '-1',
    title: Object.entries(it.props ?? {}).filter(([k, v]) => v && v !== 'none' && !['jurisdictions', 'versions', 'legacyReferences', 'notes', 'wikidata', 'toBeAdded', 'mirrored', 'legacyModel'].includes(k)).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}`).join('\n'),
    onclick: () => select(it.key, false),
    onkeydown: (e) => {
      const i = items.indexOf(it);
      const j = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : null;
      if (j === null) return;
      e.preventDefault();
      const next = items[(j + items.length) % items.length];
      select(next.key, false);
      strip.querySelector(`#tab-${next.key}`)?.focus();
    },
  },
  h('span.tt-img', {}, it.image ? h('img', { src: it.image, alt: '' }) : null),
  h('span.tt-label', {}, it.label),
  h('span.tt-count', {}, t('{n} countries', { n: it.count }))));
  strip.append(...buttons);
  function select(key, scroll, initial = false) {
    const it = items.find((x) => x.key === key) ?? items[0];
    buttons.forEach((b, i) => {
      const on = items[i] === it;
      b.setAttribute('aria-selected', String(on));
      b.tabIndex = on ? 0 : -1;
    });
    panel.setAttribute('aria-labelledby', `tab-${it.key}`);
    ctx.current = it.key;
    panel.replaceChildren(...[it.render()].flat(Infinity).filter((x) => x && typeof x === "object"));
    if (!initial) history.replaceState(null, '', `${signHref(ctx.ref)}?tab=${it.key}`);
    if (scroll) strip.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  ctx.selectors.push({ keys: new Set(items.map((x) => x.key)), select });
  select(items.some((x) => x.key === ctx.wanted) ? ctx.wanted : items[0].key, false, true);
  return h('div.tabs-box', {}, strip, panel);
}

/** Vertical list of the countries of the database with no national sign on this sign: click one to add it. */
function missingAside(ctx, d, all) {
  const present = new Set([...d.officialSign.designs, ...(d.relatedSigns ?? [])].flatMap((x) => Object.keys(x.jurisdictions ?? {})));
  const seen = new Map();
  for (const c of all) if (!present.has(c.jurisdiction) && !seen.has(c.jurisdiction)) seen.set(c.jurisdiction, c);
  const missing = [...seen.values()].sort((a, b) => pretty(a.jurisdiction).localeCompare(pretty(b.jurisdiction), lang));
  const filter = h('input', { type: 'search', placeholder: t('Filter: country or code…'), 'aria-label': t('Filter: country or code…') });
  const item = (c) => {
    const label = [flag(c.country_code), h('span.mc-name', {}, pretty(c.jurisdiction)), h('code.mc-cc', {}, c.country_code)];
    return h('li', { dataset: { q: `${pretty(c.jurisdiction)} ${c.jurisdiction} ${c.country_code}`.toLowerCase() } },
      ctx.editable ? h('button.mc-row', {
        type: 'button', title: t('Add the national sign of {country}', { country: pretty(c.jurisdiction) }),
        onclick: () => openUnitEditor(ctx.ref, ctx.current ?? 'd0', c.jurisdiction, { countryCode: c.country_code, onSaved: () => navigate(`#${currentPath()}`) })
          .catch((err) => toast(err.message, 'error')),
      }, ...label, icon('plus')) : h('span.mc-row', {}, ...label));
  };
  const list = h('ul.mc-list', {}, missing.map(item));
  filter.addEventListener('input', () => {
    const q = filter.value.trim().toLowerCase();
    for (const li of list.children) li.hidden = Boolean(q) && !li.dataset.q.includes(q);
  });
  return h('aside.missing-countries', { 'aria-label': t('Missing countries') },
    h('h2', {}, t('Missing countries ({n})', { n: missing.length })),
    h('p.small.muted', {}, missing.length
      ? (ctx.editable ? t('Countries of the database with no national sign here. Click one to add it to the selected design.') : t('Countries of the database with no national sign here.'))
      : t('Every country of the database has a national sign here.')),
    missing.length > 8 ? filter : null,
    list);
}

/** Arrows to the previous and the next sign of the catalogue; greyed out at its ends. */
function neighbourArrows(n) {
  if (!n?.previous && !n?.next) return null;
  const arrow = (ref, name, label) => {
    const text = ref ? `${label} (${ref})` : label;
    return h('button.btn.small.icon-only', {
      type: 'button', title: text, 'aria-label': text, disabled: !ref, onclick: () => navigate(signHref(ref)),
    }, icon(name));
  };
  return h('div.sign-arrows', {}, arrow(n.previous, 'chevron-left', t('Previous sign')), arrow(n.next, 'chevron-right', t('Next sign')));
}

export async function viewSign(ref) {
  const [s, voc, allCountries] = await Promise.all([get(signPath(ref)), vocab(), countries()]);
  const d = s.data;
  const wanted = new URLSearchParams(currentPath().split('?')[1] ?? '').get('tab');
  const canEdit = Boolean(session.user) && !s.deleted;
  const editing = canEdit && editMode();
  const ctx = { ref, sign: s, voc, images: s.images, panelImages: s.panel_images ?? {}, official: s.vienna_images ?? [], editable: editing, wanted, selectors: [] };
  const toggleEdit = () => { setEditMode(!editing); navigate(`#${currentPath()}`); };
  const selectTab = (key, scroll) => ctx.selectors.find((x) => x.keys.has(key))?.select(key, scroll);
  const designs = d.officialSign.designs;
  const first = orderOf(s)[0];
  const hero = ctx.official.find((im) => im.designs.includes(first))?.url ?? firstImage(designs[first]?.jurisdictions, s.images) ?? ctx.official[0]?.url ?? Object.values(s.images)[0]?.[0];
  const heroImg = h('img.hero-img', { src: hero, alt: displayName(d.name) || ref, title: displayName(d.name) });

  const designItems = orderOf(s).map((i) => [designs[i], i]).map(([x, i]) => ({
    key: `d${i}`, label: isUnofficial(s, i) ? `${t('Design {n}', { n: designNo(s, i) })} · ${t('unofficial')}` : t('Design {n}', { n: designNo(s, i) }), props: x, count: Object.keys(x.jurisdictions ?? {}).length,
    image: ctx.official.find((im) => im.designs.includes(i))?.url ?? firstImage(x.jurisdictions, s.images),
    render: () => designPanel(ctx, x, i),
  }));
  const relatedItems = (d.relatedSigns ?? []).map((r, i) => ({
    key: `r${i}`, label: displayName(r.name) || r.reference, props: { shape: r.shape, background_color: r.background_color ?? r.background, border_color: r.border_color ?? r.border },
    count: Object.keys(r.jurisdictions ?? {}).length, image: firstImage(r.jurisdictions, s.images),
    render: () => relatedPanel(ctx, r, i),
  }));

  return h('article.page.sign', { dataset: { cat: d.category.split('-').at(-1) } },
    s.deleted ? h('div.banner.warn', {}, t('This sign has been deleted. Moderators can restore it.')) : null,
    readOnlyBanner(),
    // Signs outside the Convention were grouped automatically: say which page wins when two describe the same sign.
    ref.startsWith('OTHER:') ? h('p.banner.other-note', { role: 'note' }, icon('info'), ' ',
      editing ? t('Sign outside the Vienna Convention. When several OTHER pages describe the same sign, the one with the lowest number is the reference for its classification: group the others into it.')
        : t('Sign outside the Vienna Convention: used by some countries only.')) : null,
    editing ? h('div.banner.edit-banner', { role: 'status' }, icon('edit'), ' ', h('span', {}, t('Edit mode: the tools to change this sign are shown.')), h('span.grow'),
      h('button.btn.small', { type: 'button', onclick: toggleEdit }, icon('check'), t('Done'))) : null,
    h('div.crumbs-row', {},
      h('nav.crumbs', { 'aria-label': t('Breadcrumb') },
        h('a', { href: '#/' }, t('Signs')), ' / ',
        h('a', { href: `#/signs?${new URLSearchParams({ ...(ref.startsWith('OTHER:') ? { kind: 'other' } : {}), category: d.category })}` }, `${d.category.split('-').at(-1)} — ${t(voc.categoryNames[d.category.split('-').at(-1)] ?? d.category)}`), ' / ',
        h('span', {}, ref)),
      neighbourArrows(s.neighbours)),
    h('header.sign-hero', {},
      hero ? downloadable(heroImg, hero) : null,
      h('div.hero-id', {},
        h('div.sign-title', {},
          h('h1.sign-name', {}, displayName(d.name) || ref),
          ctx.editable ? h('button.btn.small.icon-only', { type: 'button', title: t('Rename'), 'aria-label': t('Rename'), onclick: () => openRenameDialog(s) }, icon('edit')) : null),
        h('code.ref.big', {}, ref),
        h('p.hero-stats', {},
          h('span', {}, icon('globe'), ' ', t('{n} countries', { n: new Set([...designs, ...(d.relatedSigns ?? [])].flatMap((x) => Object.values(x.jurisdictions ?? {}).map((j) => j.countryCode))).size })),
          h('span', {}, icon('layers'), ' ', t('Designs ({n})', { n: designs.length }))),
        wikidataOf(ctx),
        officialStrip(ctx, heroImg),
        h('div.row', {},
          canEdit && !editing ? h('button.btn.primary', { type: 'button', title: t('Show the tools to change this sign'), onclick: toggleEdit }, icon('edit'), t('Edit')) : null,
          h(canEdit ? 'button.btn' : 'button.btn.primary', { type: 'button', onclick: () => openSignInfo(s, voc, { selectTab }) }, icon('info'), t('More information')),
          ref.startsWith('OTHER:') && ctx.editable && can('moderator') ? h('button.btn', {
            type: 'button', title: t('Move its national signs into the sign it really is, design by design'),
            onclick: () => openMergeDialog(s, { imageOf: firstImage }).catch((err) => toast(err.message, 'error')),
          }, icon('move'), t('Merge into another sign')) : null,
          (ref.startsWith('OTHER:') || ref.startsWith('VIENNA:')) && (ctx.editable || can('moderator')) && !s.deleted ? nearDuplicatesButton(s) : null))),
    h(editing ? 'div.sign-body.with-aside' : 'div.sign-body', {}, h('div.sign-main', {},
    h('section.sign-section', {},
      h('div.row.between', {},
        h('h2', {}, t('Designs ({n})', { n: designs.length })),
        ctx.editable ? h('div.row', {}, h('button.btn', {
          type: 'button', title: t('Group the national signs of this sign by kind, besides its designs'),
          onclick: () => openKindsDialog(s, { onSaved: () => navigate(`#${currentPath()}`) }),
        }, icon('layers'), d.kinds ? t('Kinds') : t('Group by kind')), h('button.btn', {
          type: 'button', title: t('A look some countries use that the Convention does not draw'),
          onclick: () => openAddDesignDialog(s, voc).catch((err) => toast(err.message, 'error')),
        }, icon('plus'), t('Add a design'))) : null),
      designsOrTypes(ctx, designs, tabs(ctx, designItems, { label: t('Designs'), empty: t('No design.') }))),
    // related signs: shown when there are some (reading), always while editing
    relatedItems.length || editing ? h('section.sign-section', {},
      h('h2', {}, t('Related signs ({n})', { n: relatedItems.length })),
      h('p.small.muted', {}, t('National signs attached to this sign without being one of its designs (another symbol, a local variant…).')),
      tabs(ctx, relatedItems, { label: t('Related signs'), empty: t('No related sign.') })) : null),
    editing ? missingAside(ctx, d, allCountries) : null));
}
