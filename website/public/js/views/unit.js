// One national sign ("unit"): what ONE country shows under ONE design or related sign of a sign.
// Three actions, each in a dialog: Info (read), Move (to another design / related sign / sign), Edit (incl. panels).
import { ApiError, api, get, post, put, del, signPath, vocab } from '../api.js';
import { add as addTo, block, confirmDialog, debounce, downloadable, fill, flag, h, signHref, toast } from '../dom.js';
import { lang, t } from '../i18n.js';
import { bool, field, listEditor, mapEditor, strList, sub, text, uploadedMessage } from '../widgets.js';
import { languageEditor, parameterEditor, showErrors } from './editor.js';
import { displayName } from './list.js';
import { lookForm, lookText } from './designs.js';
import { icon } from '../icons.js';

export const pretty = (key) => key.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const LANG_KEY = '^[a-z]{2,3}(-[A-Za-z0-9]{1,8})*$';
const POS = [['top', 'Above the sign'], ['bottom', 'Below the sign'], ['left', 'Left of the sign'], ['right', 'Right of the sign']];
const unitPath = (ref, loc, jur) => `${signPath(ref)}/units/${encodeURIComponent(loc)}/${encodeURIComponent(jur)}`;

export const codesOf = (jur) => [...new Set(Object.values(jur.languages ?? {}).flatMap((l) => l.codes ?? []))];
export const mainCode = (jur) => Object.values(jur.languages ?? {}).find((l) => l.code)?.code ?? '';
export const panelCount = (add) => Object.values(add ?? {}).reduce((n, slots) => n + slots.reduce((m, s) => m + s.reference.length, 0), 0);
export const locLabel = (l) => (l.kind === 'design' ? t('Design {n}', { n: l.number ?? Number(l.loc.slice(1)) + 1 }) : `${t('Related sign')} · ${l.label}`);

/** Generic modal; returns {dlg, close}. */
export function modal(cls, title, ...content) {
  const dlg = h(`dialog.${cls}`, { 'aria-label': title });
  const close = () => { dlg.close(); dlg.remove(); };
  addTo(dlg, h('header.modal-head', {}, h('h2', {}, title), h('button.btn.close', { type: 'button', 'aria-label': t('Close'), onclick: close }, icon('close'))), ...content);
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) close(); });
  document.body.append(dlg);
  dlg.showModal();
  return { dlg, close };
}

// --- panels: chips, read-only stack ---------------------------------------------------------

const imgCache = new Map();
/** A panel reference with its picture (fetched lazily). */
export function panelChip(ref, { check, onRemove } = {}) {
  const isRef = /^(VIENNA|VIENNA2006|OTHER):/.test(ref);
  const chip = h(`span.pchip${check ? `.lvl-${check.level}` : ''}`, { title: check?.message ?? '' },
    isRef ? h('a', { href: signHref(ref) }, ref) : h('code', {}, ref),
    check && check.level !== 'ok' ? h('span.lvl', {}, icon(check.level === 'error' ? 'error' : 'warning')) : check ? h('span.lvl', {}, icon('check')) : null,
    onRemove ? h('button.x', { type: 'button', 'aria-label': `${t('Remove')} ${ref}`, onclick: onRemove }, icon('close')) : null);
  const show = (url) => url && chip.prepend(h('img.mini', { src: url, alt: '', loading: 'lazy' }));
  if (check?.panel?.image) show(check.panel.image);
  else if (imgCache.has(ref)) show(imgCache.get(ref));
  else if (!isRef && /^[a-z]{2}(-[a-z0-9]{1,3})?:/.test(ref)) {
    get(`/api/v1/images?code=${encodeURIComponent(ref)}`).then((r) => { imgCache.set(ref, r.images[0] ?? null); show(r.images[0]); }).catch(() => {});
  }
  return chip;
}

/** Pictures of the panels above and below a national sign ({top, bottom}, top to bottom), from its
 *  `additional` data and the {reference: url} map the server sends with the sign. */
export function panelPicsOf(additional, panelImages = {}) {
  const column = (pos) => [...(additional?.[pos] ?? [])].sort((a, b) => a.index - b.index)
    .map((slot) => slot.reference.map((ref) => panelImages[ref]).find(Boolean)).filter(Boolean);
  const top = column('top').reverse();
  const bottom = column('bottom');
  return top.length || bottom.length ? { top, bottom } : null;
}

/** A sign picture with its panels stacked above and below, as on the road. Without panels: the picture alone. */
export function signWithPanels(signImg, pics) {
  if (!signImg || !pics) return signImg;
  const panel = (url) => h('img.panel', { src: url, alt: '', loading: 'lazy' });
  signImg.classList.add('sign');
  return h('span.with-panels', { title: t('With its additional panels') }, pics.top.map(panel), signImg, pics.bottom.map(panel));
}

/** The sign with its panels drawn around it, slot by slot (index 1 = next to the sign). */
export function panelStack(additional, signImg, checks = []) {
  const find = (pos, si, ref) => checks.find((c) => c.position === pos && c.slot === si && c.reference === ref);
  const col = (pos) => {
    const slots = [...(additional?.[pos] ?? [])].map((s, si) => ({ ...s, si })).sort((a, b) => a.index - b.index);
    const rows = slots.map((s) => h('div.pstack-slot', { title: t('Slot {n}', { n: s.index }) },
      s.reference.length ? s.reference.map((r) => panelChip(r, { check: find(pos, s.si, r) })) : h('span.muted.small', {}, t('empty slot'))));
    return pos === 'top' ? rows.reverse() : rows;
  };
  const any = panelCount(additional) > 0;
  if (!any) return h('p.muted.small', {}, t('No additional panel.'));
  return h('div.pstack', {},
    h('div.pstack-col.top', {}, col('top')),
    h('div.pstack-mid', {}, h('div.pstack-col.left', {}, col('left')), signImg ? h('img.pstack-sign', { src: signImg, alt: '' }) : h('span.pstack-sign.blank'), h('div.pstack-col.right', {}, col('right'))),
    h('div.pstack-col.bottom', {}, col('bottom')));
}

// --- Info -----------------------------------------------------------------------------------

/** Everything stored about one national sign, read-only. */
export function unitDetails(jur, images) {
  const codes = codesOf(jur);
  const urls = [...new Set(codes.flatMap((c) => images[c] ?? []))];
  const langs = Object.entries(jur.languages ?? {});
  const texts = langs.filter(([, l]) => l.text);
  // the meaning in the language of the page when there is one, else the others (English last)
  const meanings = Object.entries(jur.description ?? {}).filter(([, v]) => v);
  const mine = meanings.filter(([k]) => k === lang);
  const shown = (mine.length ? mine : meanings.sort(([a], [b]) => (a === 'en') - (b === 'en')));
  const params = Object.entries(jur.parameters ?? {}).filter(([, p]) => p.values?.length);
  const line = (label, value) => [h('dt', {}, label), h('dd', {}, value)];
  return h('div.unit-details', {},
    // one picture per code (the one shown), its code under it; the other pictures of the code are counted
    h('div.unit-pics', {}, urls.length ? codes.flatMap((c) => {
      const fileOf = (u) => decodeURIComponent(u.split('/').pop());
      const own = (images[c] ?? []).filter((u) => { const o = matchCode(fileOf(u), codes); return !o || o === c; });
      if (!own.length) return [];
      return [h('figure.unit-pic', {},
        downloadable(h('img', { src: own[0], alt: c, loading: 'lazy' }), own[0]),
        codes.length > 1 || own.length > 1 ? h('figcaption', {}, codes.length > 1 ? h('code', {}, c) : null,
          own.length > 1 ? h('span.muted', { title: t('Other images of this code, e.g. other values') }, ` ${t('+{n} image(s)', { n: own.length - 1 })}`) : null) : null)];
    }) : h('span.muted.small', {}, t('no image'))),
    h('dl.kv-list', {},
      // with several codes, each picture names its code: list here only the codes without a picture
      (() => {
        const pictured = new Set(codes.filter((c) => (images[c] ?? []).length));
        const rest = codes.length > 1 ? codes.filter((c) => !pictured.has(c)) : codes;
        if (!rest.length) return null;
        return line(codes.length > 1 ? t('Codes without image') : t('Code'), rest.map((c) => h('code.chip', {}, c)));
      })(),
      shown.length ? line(t('Meaning'), h('ul.plain', {}, shown.map(([lk, v]) => h('li', {}, lk !== lang ? [h('span.chip', {}, lk), ' '] : null, v)))) : null,
      texts.length ? line(t('Text on the sign'), h('ul.plain', {}, texts.map(([lk, l]) => h('li', {}, texts.length > 1 ? [h('span.chip', {}, lk), ' '] : null, l.text)))) : null,
      params.length ? line(t('Values'), h('ul.plain', {}, params.map(([pk, p]) => h('li', {}, h('span.muted', { title: p.description ?? '' }, `${p.description && p.description.length <= 40 ? p.description : pk.replace(/_/g, ' ')} : `), p.values.join(', '), p.unit ? ` ${p.unit}` : '')))) : null,
      jur.leftHandTrafficVariant ? line(t('Left-hand traffic'), t('yes')) : null),
    panelCount(jur.additional) ? [h('h5', {}, t('Additional panels')), panelStack(jur.additional, urls[0])] : null,
    // what contributors and scripts need, folded away
    h('details.sources', {}, h('summary', {}, t('Technical details')),
      h('dl.kv-list', {},
        line(t('Country code'), [flag(jur.countryCode), ' ', h('code', {}, jur.countryCode)]),
        line(t('OpenStreetMap'), jur.osm?.traffic_sign?.length ? jur.osm.traffic_sign.map((v) => h('code.chip', {}, `traffic_sign=${v}`)) : '—')),
      langs.length ? h('table.compact', {},
        h('thead', {}, h('tr', {}, h('th', {}, t('Lang')), h('th', {}, t('Code')), h('th', {}, t('Text')), h('th', {}, t('Description')))),
        h('tbody', {}, langs.map(([lk, l]) => h('tr', {},
          h('td', {}, lk), h('td', {}, h('code', {}, l.code)), h('td', {}, l.text ?? '—'), h('td', {}, l.description ?? '—'))))) : null,
      jur.sources?.length ? [h('h5', {}, t('Sources ({n})', { n: jur.sources.length })),
        h('ul.plain.small', {}, jur.sources.map((s) => h('li', {}, s.file, s.url ? [' — ', h('a', { href: s.url, rel: 'noopener noreferrer', target: '_blank' }, t('link'))] : null)))] : null));
}

export function openUnitInfo({ reference, jurKey, jur, images, where, actions }) {
  modal('dialog.wide', mainCode(jur) ? `${pretty(jurKey)} — ${mainCode(jur)}` : pretty(jurKey),
    h('p.muted', {}, h('a', { href: signHref(reference) }, reference), ' · ', where),
    unitDetails(jur, images),
    actions ? h('div.row.end.modal-foot', {}, actions) : null);
}

// --- Move -----------------------------------------------------------------------------------

function locationCard(l, { current, taken, joins = false, onPick }) {
  return h('button', {
    type: 'button', class: `loc-card${current ? ' current' : ''}`, disabled: current || taken, onclick: onPick,
    title: current ? t('It is here now') : taken ? t('This country already has a national sign there') : joins ? t('It joins the national sign this country already has there') : '',
  },
  l.image ? h('img', { src: l.image, alt: '' }) : null,
  h('span.loc-label', {}, locLabel(l)),
  h('span.loc-props', {}, Object.values(l.props).join(' · ')),
  h('span.loc-count', {}, current ? t('current place') : taken ? t('already used by this country') : joins ? t('joins this country’s sign') : t('{n} countries', { n: l.countries.length })));
}

/** A card that asks for a look, then calls onPick(labels): the move creates that design. */
function newDesignCard(initial, onPick) {
  const open = async () => {
    const form = lookForm(await vocab(), initial);
    const submit = () => {
      const labels = form.labels();
      if (!labels) return;
      close();
      onPick(labels);
    };
    const { close } = modal('dialog.wide', t('New design'),
      h('p.muted', {}, t('It is created with what you move there. The look starts as the one they have now.')),
      form.grid,
      h('div.row.end.modal-foot', {}, h('button.btn.primary', { type: 'button', onclick: submit }, t('Move there'))));
  };
  return h('button.loc-card.new', { type: 'button', onclick: () => open().catch((err) => toast(err.message, 'error')) },
    icon('plus'), h('span.loc-label', {}, t('New design')));
}

/** Move several countries' national signs at once, from design/related sign `loc` of `reference`. */
export async function openMoveManyDialog(reference, loc, jurKeys, { onMoved } = {}) {
  const view = await get(unitPath(reference, loc, jurKeys[0]));
  const comment = h('input', { type: 'text', maxlength: 500, placeholder: t('Summary of your change (optional)') });
  const names = jurKeys.map(pretty).sort((a, b) => a.localeCompare(b));
  const look = view.locations.find((l) => l.loc === loc)?.props;
  const move = async (targetRef, targetLoc, label, labels) => {
    if (!(await confirmDialog(t('Move {n} countries to {where}?', { n: jurKeys.length, where: label })))) return;
    try {
      const r = await post(`${signPath(reference)}/units/move`, { version: view.version, from: loc, jurs: jurKeys, to: { reference: targetRef, loc: targetLoc, labels }, comment: comment.value });
      toast(r.merged ? t('{n} moved; {m} joined the national sign their country already had there.', { n: r.moved, m: r.merged }) : t('{n} moved.', { n: r.moved }));
      close();
      onMoved?.(r);
    } catch (err) { toast(err.message, 'error'); }
  };
  const card = (ref, l, isHere) => {
    const current = isHere && l.loc === loc;
    const already = current ? 0 : jurKeys.filter((k) => l.countries.includes(k)).length;
    return h('button', {
      type: 'button', class: `loc-card${current ? ' current' : ''}`, disabled: current,
      onclick: () => move(ref, l.loc, isHere ? locLabel(l) : `${ref} — ${locLabel(l)}`),
      title: already ? t('{m} of them already have a national sign there: they join it', { m: already }) : '',
    },
    l.image ? h('img', { src: l.image, alt: '' }) : null,
    h('span.loc-label', {}, locLabel(l)),
    h('span.loc-props', {}, Object.values(l.props).join(' · ')),
    h('span.loc-count', {}, current ? t('current place') : already ? t('{m} join their country’s sign', { m: already }) : t('{n} countries', { n: l.countries.length })));
  };
  const added = (ref, isHere) => newDesignCard(look, (labels) => {
    const label = t('new design ({look})', { look: lookText(labels) });
    move(ref, 'new', isHere ? label : `${ref} — ${label}`, labels);
  });
  const grid = (ref, locs, isHere) => h('div.loc-grid', {}, locs.map((l) => card(ref, l, isHere)), added(ref, isHere));
  const other = h('div.other-sign');
  const search = h('input', { type: 'search', list: 'pmx-move-signs', placeholder: t('Reference or name, e.g. VIENNA:C-14.1'), autocomplete: 'off' });
  const dl = h('datalist', { id: 'pmx-move-signs' });
  search.addEventListener('input', debounce(async () => {
    const q = search.value.trim();
    if (q.length < 2) return;
    try {
      const r = await get(`/api/v1/signs?q=${encodeURIComponent(q)}&per_page=15`);
      dl.replaceChildren(...r.items.map((it) => h('option', { value: it.reference }, displayName(it.name))));
    } catch { /* best effort */ }
  }, 250));
  const showOther = async () => {
    const ref = search.value.trim();
    if (!ref || ref === reference) return;
    try {
      const v = await get(unitPath(ref, 'd0', jurKeys[0]));
      other.replaceChildren(h('p.small', {}, h('a', { href: signHref(ref) }, ref), ' — ', displayName(v.name)), grid(ref, v.locations, false));
    } catch (err) { other.replaceChildren(h('p.small.error', {}, err.message)); }
  };
  search.addEventListener('change', showOther);
  const { close } = modal('dialog.wide', t('Move {n} countries', { n: jurKeys.length }),
    h('p.muted', {}, t('Their codes, texts and panels move with them. A country that already has a national sign at the destination joins it: its codes become variants.')),
    h('p.move-list', {}, names.join(' · ')),
    h('h4', {}, t('In this sign')), grid(reference, view.locations, true),
    h('h4', {}, t('In another sign')), h('div.row', {}, search, dl, h('button.btn', { type: 'button', onclick: showOther }, t('Show'))), other,
    h('div.modal-foot', {}, comment));
}

/** Move a country's national sign; with `variant` (one of its codes), only that one moves. */
export async function openMoveDialog(reference, loc, jurKey, { onMoved, variant = null } = {}) {
  const view = await get(unitPath(reference, loc, jurKey));
  const code = variant ?? (mainCode(view.data) || pretty(jurKey));
  const comment = h('input', { type: 'text', maxlength: 500, placeholder: t('Summary of your change (optional)') });
  const look = view.locations.find((l) => l.loc === loc)?.props;
  const move = async (targetRef, targetLoc, label, labels) => {
    if (!(await confirmDialog(t('Move {code} to {where}?', { code, where: label })))) return;
    try {
      const r = await post(`${unitPath(reference, loc, jurKey)}/move`, { version: view.version, to: { reference: targetRef, loc: targetLoc, labels }, code: variant ?? undefined, comment: comment.value });
      toast(t('Moved.'));
      close();
      onMoved?.(r);
    } catch (err) { toast(err.message, 'error'); }
  };
  // a single variant may join the country's sign elsewhere; a whole national sign may not
  const grid = (ref, locs, isHere) => h('div.loc-grid', {}, locs.map((l) => locationCard(l, {
    current: isHere && l.loc === loc,
    taken: !variant && !(isHere && l.loc === loc) && l.countries.includes(jurKey),
    joins: Boolean(variant) && !(isHere && l.loc === loc) && l.countries.includes(jurKey),
    onPick: () => move(ref, l.loc, isHere ? locLabel(l) : `${ref} — ${locLabel(l)}`),
  })), newDesignCard(look, (labels) => {
    const label = t('new design ({look})', { look: lookText(labels) });
    move(ref, 'new', isHere ? label : `${ref} — ${label}`, labels);
  }));
  const other = h('div.other-sign');
  const search = h('input', { type: 'search', list: 'pmx-move-signs', placeholder: t('Reference or name, e.g. VIENNA:C-14.1'), autocomplete: 'off' });
  const dl = h('datalist', { id: 'pmx-move-signs' });
  search.addEventListener('input', debounce(async () => {
    const q = search.value.trim();
    if (q.length < 2) return;
    try {
      const r = await get(`/api/v1/signs?q=${encodeURIComponent(q)}&per_page=15`);
      dl.replaceChildren(...r.items.map((it) => h('option', { value: it.reference }, displayName(it.name))));
    } catch { /* best effort */ }
  }, 250));
  const showOther = async () => {
    const ref = search.value.trim();
    if (!ref || ref === reference) return;
    try {
      const v = await get(unitPath(ref, 'd0', jurKey));
      other.replaceChildren(h('p.small', {}, h('a', { href: signHref(ref) }, ref), ' — ', displayName(v.name)), grid(ref, v.locations, false));
    } catch (err) { other.replaceChildren(h('p.small.error', {}, err.message)); }
  };
  search.addEventListener('change', showOther);
  // a national sign with several codes: one of them can move alone
  const allCodes = [...new Set(Object.values(view.data.languages ?? {}).flatMap((l) => l.codes ?? []))];
  const onlyOne = !variant && allCodes.length > 1 ? h('p.small', {}, t('Or move only one variant:'), ' ',
    allCodes.map((c) => h('button.btn.small', { type: 'button', onclick: () => { close(); openMoveDialog(reference, loc, jurKey, { onMoved, variant: c }).catch((err) => toast(err.message, 'error')); } }, c))) : null;
  const { close } = modal('dialog.wide', t('Move {code}', { code }),
    h('p.muted', {}, variant
      ? t('Only {code} moves; the other variants of {country} stay here.', { code: variant, country: pretty(jurKey) })
      : t('Choose where {country}’s national sign belongs. Its codes, texts and panels move with it.', { country: pretty(jurKey) })),
    onlyOne,
    h('h4', {}, t('In this sign')), grid(reference, view.locations, true),
    h('h4', {}, t('In another sign')), h('div.row', {}, search, dl, h('button.btn', { type: 'button', onclick: showOther }, t('Show'))), other,
    h('div.modal-foot', {}, comment));
}

// --- Edit -----------------------------------------------------------------------------------

/** Same code(s) in every language? Then the form edits them once for all. */
function sharedCodes(langs) {
  const ls = Object.values(langs);
  if (!ls.length) return true;
  return ls.every((l) => l.code === ls[0].code && JSON.stringify(l.codes) === JSON.stringify(ls[0].codes));
}
const osmFor = (code) => {
  const i = code.indexOf(':');
  return i < 0 ? code : `${code.slice(0, i).toUpperCase()}:${code.slice(i + 1)}`;
};

/** Pick a panel: this country's panels and the Convention's, searchable, with pictures. */
function openPanelPicker({ countryCode, admissible, onPick }) {
  const results = h('div.panel-results');
  const q = h('input', { type: 'search', placeholder: t('Search a panel (code or name)'), autocomplete: 'off' });
  const free = h('input', { type: 'text', class: 'mono', placeholder: `${countryCode || 'fr'}:…` });
  const tile = (p) => h('button.ptile', {
    type: 'button', onclick: () => { onPick(p.value); close(); },
    title: `${p.value} — ${p.name}`,
  },
  p.image ? h('img', { src: p.image, alt: '' }) : h('span.noimg', {}, '?'),
  h('code', {}, p.value),
  h('span.small', {}, p.name),
  admissible.has(p.value) || admissible.has(p.reference) ? h('span.badge.ok', {}, t('Convention')) : null);
  const load = async () => {
    results.replaceChildren(h('p.muted.small', {}, t('Loading…')));
    try {
      const r = await get(`/api/v1/panels?country=${encodeURIComponent(countryCode ?? '')}&q=${encodeURIComponent(q.value.trim())}`);
      const nat = r.items.filter((p) => p.national);
      const vie = r.items.filter((p) => !p.national);
      results.replaceChildren(
        h('h5', {}, t('Panels of this country ({n})', { n: nat.length })),
        nat.length ? h('div.ptiles', {}, nat.map(tile)) : h('p.muted.small', {}, t('No national panel found.')),
        h('h5', {}, t('Vienna Convention panels (H)')),
        vie.length ? h('div.ptiles', {}, vie.map(tile)) : h('p.muted.small', {}, t('None.')));
    } catch (err) { results.replaceChildren(h('p.error', {}, err.message)); }
  };
  q.addEventListener('input', debounce(load, 250));
  const { close } = modal('dialog.wide', t('Add a panel'),
    q, results,
    h('div.row.modal-foot', {}, h('span.small.muted', {}, t('Or type any code:')), free,
      h('button.btn', { type: 'button', onclick: () => { const v = free.value.trim(); if (v) { onPick(v); close(); } } }, t('Add'))));
  load();
  q.focus();
}

/** Panels editor: stacked preview, slots per position, live check against the database and the Convention.
 *  `state.panelErrors` holds the number of panels the server would refuse. */
function panelsEditor(state, view, path, signImg) {
  const add = state.data.additional;
  const admissible = (pos) => new Set((view.convention_panels[pos] ?? []).flatMap((s) => s.reference));
  let checks = view.panel_checks ?? [];
  let checking = false;
  const box = h('div.panels-box');
  const find = (pos, si, ref) => checks.find((c) => c.position === pos && c.slot === si && c.reference === ref);
  const nextIndex = (slots) => Math.max(0, ...slots.map((x) => x.index || 0)) + 1;
  const pick = (pos, then) => openPanelPicker({ countryCode: state.data.countryCode, admissible: admissible(pos), onPick: (v) => { then(v); changed(); } });

  function status() {
    if (checking) return h('span.muted.small', {}, t('Checking the panels…'));
    const errs = checks.filter((c) => c.level === 'error').length;
    const warns = checks.filter((c) => c.level === 'warning').length;
    if (!checks.length) return h('span.muted.small', {}, t('No panel yet: add one with the buttons above.'));
    if (errs) return h('span.pc-err', {}, t('{n} panel(s) cannot be added — fix them before saving.', { n: errs }));
    if (warns) return h('span.pc-warn', {}, t('The panels can be added; {n} warning(s) to review.', { n: warns }));
    return h('span.pc-ok', {}, icon('check'), ' ', t('All panels can be added.'));
  }

  function slotRow(pos, slots, s, si) {
    return h('div.pslot', { dataset: { path: sub(sub(path, pos), si) } },
      h('span.pslot-n', { title: t('Slot {n} (1 = closest to the sign)', { n: s.index }) }, s.index),
      h('div.pslot-refs', {},
        s.reference.map((r, ri) => panelChip(r, { check: find(pos, si, r), onRemove: () => { s.reference.splice(ri, 1); changed(); } })),
        h('button.btn.small', { type: 'button', title: t('Another panel admissible in the same place'), onclick: () => pick(pos, (v) => { if (!s.reference.includes(v)) s.reference.push(v); }) }, `+ ${t('alternative')}`)),
      h('button.btn.small.danger', { type: 'button', 'aria-label': t('Remove the slot'), onclick: () => { slots.splice(si, 1); changed(); } }, icon('close')));
  }

  function draw() {
    const messages = checks.filter((c) => c.level !== 'ok');
    fill(box,
      h('div.panels-edit', {},
        h('div.panels-preview', {}, panelStack(add, signImg, checks)),
        h('div.panels-slots', {},
          POS.filter(([pos]) => pos in add).map(([pos, label]) => {
            const slots = add[pos];
            const conv = [...admissible(pos)];
            return h('div.ppos', { dataset: { path: sub(path, pos) } },
              h('h5', {}, t(label),
                (pos === 'left' || pos === 'right') && !slots.length ? h('button.btn.small', { type: 'button', 'aria-label': t('Remove'), onclick: () => { delete add[pos]; draw(); } }, '×') : null),
              [...slots.entries()].sort((a, b) => a[1].index - b[1].index).map(([si, s]) => slotRow(pos, slots, s, si)),
              h('div.row', {},
                h('button.btn.small.primary', { type: 'button', onclick: () => pick(pos, (v) => slots.push({ index: nextIndex(slots), reference: [v] })) }, `+ ${t('Add a panel')}`),
                conv.length ? h('span.small.muted', {}, `${t('Convention:')} `, conv.map((r) => h('button.linkish', {
                  type: 'button', title: t('Add {ref}', { ref: r }),
                  onclick: () => { slots.push({ index: nextIndex(slots), reference: [r] }); changed(); },
                }, r))) : null));
          }),
          h('div.row', {}, POS.filter(([pos]) => !(pos in add)).map(([pos, label]) => h('button.btn.small', { type: 'button', onclick: () => { add[pos] = []; draw(); } }, `+ ${t(label)}`))))),
      h('div.pcheck-status', { role: 'status' }, status()),
      messages.length ? h('ul.pcheck-list', {}, messages.map((c) => h(`li.lvl-${c.level}`, {}, h('code', {}, c.reference), ' — ', c.message))) : null);
  }

  let seq = 0;
  async function recheck() {
    const mine = ++seq;
    checking = true;
    draw();
    try {
      const r = await post('/api/v1/panels/check', { reference: view.reference, country_code: state.data.countryCode, additional: add });
      if (mine !== seq) return;
      checks = r.checks;
    } catch (err) { toast(err.message, 'error'); }
    checking = false;
    state.panelErrors = checks.filter((c) => c.level === 'error').length;
    draw();
  }
  const changed = () => recheck();
  state.recheckPanels = recheck;
  state.panelErrors = checks.filter((c) => c.level === 'error').length;
  draw();
  return box;
}

/** Remove ONE national sign after confirmation; resolves to true when it was removed. */
export async function removeUnit(reference, loc, jurKey) {
  const view = await get(unitPath(reference, loc, jurKey));
  if (!view.exists) { toast(t('Removed.')); return true; }
  const code = mainCode(view.data) || pretty(jurKey);
  const comment = await confirmDialog(t('Remove {code} ({country}) from this sign?', { code, country: pretty(jurKey) }), { input: true, placeholder: t('Reason (optional)') });
  if (comment === null) return false;
  await del(unitPath(reference, loc, jurKey), { version: view.version, comment });
  toast(t('Removed.'));
  return true;
}

// --- Variants: several codes of one country ------------------------------------------------------

/**
 * The codes (variants) of one country's national sign, in order: the first is the main one and gives the
 * picture of the tile. Each can move up or down, become the main one, or be deleted (its OSM tag with it).
 */
export async function openVariantsDialog(reference, loc, jurKey, { onSaved } = {}) {
  const view = await get(unitPath(reference, loc, jurKey));
  if (!view.exists) throw new ApiError(404, 'not_found', t('No national sign here any more: reload the page.'));
  const data = structuredClone(view.data);
  const original = codesOf(data);
  let order = [...original];
  const removed = new Set();
  const textOf = (code) => Object.entries(data.languages).filter(([, l]) => l.codes?.includes(code) && l.text).map(([lk, l]) => `${lk}: ${l.text}`).join(' · ');
  const list = h('ol.variants');
  const draw = () => {
    const live = order.filter((c) => !removed.has(c));
    list.replaceChildren(...order.map((code) => {
      const gone = removed.has(code);
      const i = live.indexOf(code);
      const move = (delta) => {
        const j = i + delta;
        const a = order.indexOf(code);
        const b = order.indexOf(live[j]);
        [order[a], order[b]] = [order[b], order[a]];
        draw();
      };
      return h('li', { class: `vrow${gone ? ' gone' : ''}` },
        h('span.variant-img', {}, view.images[code]?.[0] ? h('img', { src: view.images[code][0], alt: code, loading: 'lazy' }) : null),
        h('span.variant-id', {},
          h('code', {}, code),
          !gone && i === 0 ? h('span.badge.ok', {}, t('main')) : null,
          gone ? h('span.badge.warn', {}, t('will be deleted')) : null,
          textOf(code) ? h('span.small.muted', {}, textOf(code)) : null),
        h('span.variant-actions', {},
          gone
            ? h('button.btn.small', { type: 'button', onclick: () => { removed.delete(code); draw(); } }, t('Keep'))
            : [
              h('button.btn.small', { type: 'button', disabled: i === 0, title: t('Make it the main one'), onclick: () => { order = [code, ...order.filter((c) => c !== code)]; draw(); } }, '★'),
              h('button.btn.small', { type: 'button', disabled: i === 0, 'aria-label': t('Up'), onclick: () => move(-1) }, '↑'),
              h('button.btn.small', { type: 'button', disabled: i === live.length - 1, 'aria-label': t('Down'), onclick: () => move(1) }, '↓'),
              h('button.btn.small', {
                type: 'button', disabled: original.length === 1, title: t('Move only this variant to another design or sign'),
                onclick: () => { close(); openMoveDialog(reference, loc, jurKey, { onMoved: onSaved, variant: code }).catch((err) => toast(err.message, 'error')); },
              }, icon('move')),
              h('button.btn.small.danger', {
                type: 'button', disabled: live.length === 1, title: live.length === 1 ? t('The last code cannot go: remove the national sign instead.') : t('Delete this variant'),
                onclick: () => { removed.add(code); draw(); },
              }, icon('trash')),
            ]));
    }));
  };
  draw();
  const comment = h('input', { type: 'text', maxlength: 500, placeholder: t('Summary of your change (optional)') });
  const save = async () => {
    const keep = order.filter((c) => !removed.has(c));
    const rank = (c) => keep.indexOf(c);
    for (const [lk, l] of Object.entries(data.languages)) {
      l.codes = (l.codes ?? []).filter((c) => !removed.has(c)).sort((a, b) => rank(a) - rank(b));
      if (!l.codes.length) { toast(t('The language {lang} would be left without a code: keep one of its codes.', { lang: lk }), 'error'); return; }
      l.code = l.codes[0];
    }
    // OSM tags of deleted variants go; the others follow the new order
    const tagOf = (c) => osmFor(c);
    const tags = (data.osm?.traffic_sign ?? []).filter((x) => ![...removed].some((c) => tagOf(c) === x));
    const tagRank = (x) => { const k = keep.findIndex((c) => tagOf(c) === x); return k < 0 ? keep.length : k; };
    if (data.osm) data.osm.traffic_sign = tags.sort((a, b) => tagRank(a) - tagRank(b));
    if (JSON.stringify(keep) === JSON.stringify(original)) { close(); return; }
    const auto = [removed.size ? `deleted ${[...removed].join(', ')}` : null, keep[0] !== original[0] ? `main code ${keep[0]}` : null,
      !removed.size && keep[0] === original[0] ? 'variants reordered' : null].filter(Boolean).join('; ');
    try {
      await put(unitPath(reference, loc, jurKey), { version: view.version, data, comment: comment.value || `${pretty(jurKey)}: ${auto}` });
      toast(t('Saved'));
      close();
      onSaved?.();
    } catch (err) { toast(err.message, 'error'); }
  };
  const { close } = modal('dialog.wide', t('Variants of {country}', { country: pretty(jurKey) }),
    h('p.muted', {}, t('Several codes of the same country for this sign. The first one is the main code: its picture shows on the tile.')),
    list,
    h('div.row.end.modal-foot', {}, comment, h('button.btn.primary', { type: 'button', onclick: save }, t('Save'))));
}

/**
 * Every national sign one country has under one sign (all designs and related signs, every code),
 * with the actions of each. Used by the comparison table when a cell holds several signs.
 */
export async function openCountrySigns(reference, jurKey, { editable = false, onChanged } = {}) {
  const s = await get(signPath(reference));
  const d = s.data;
  const units = [
    ...(s.design_order ?? []).map((i, position) => ({ loc: `d${i}`, holder: d.officialSign.designs[i], label: t('Design {n}', { n: position + 1 }) })),
    ...(d.relatedSigns ?? []).map((x, i) => ({ loc: `r${i}`, holder: x, label: `${t('Related sign')} · ${displayName(x.name) || x.reference}` })),
  ].filter((u) => u.holder.jurisdictions?.[jurKey]);
  const props = (x) => ['shape', 'background_color', 'border_color', 'symbol_color', 'band', 'prohibition_bar']
    .map((k) => x[k]).filter((v) => v && v !== 'none').join(' · ').replace(/_/g, ' ');
  let close;
  const after = (fn) => (e) => { e.preventDefault(); close(); fn().catch((err) => toast(err.message, 'error')); };
  const section = (u) => {
    const jur = u.holder.jurisdictions[jurKey];
    const texts = Object.fromEntries(Object.values(jur.languages ?? {}).flatMap((l) => (l.text ? [[l.code, l.text]] : [])));
    return h('section.cs-unit', {},
      h('div.cs-head', {},
        h('div', {}, h('h3', {}, u.label), h('p.small.muted', {}, props(u.holder))),
        h('div.cs-actions', {},
          h('button.btn.small', { type: 'button', onclick: () => openUnitInfo({ reference, jurKey, jur, images: s.images, where: u.label }) }, icon('info'), t('Info')),
          editable ? [
            codesOf(jur).length > 1 ? h('button.btn.small', { type: 'button', onclick: after(() => openVariantsDialog(reference, u.loc, jurKey, { onSaved: onChanged })) }, t('Variants ({n})', { n: codesOf(jur).length })) : null,
            h('button.btn.small', { type: 'button', onclick: after(() => openMoveDialog(reference, u.loc, jurKey, { onMoved: onChanged })) }, icon('move'), t('Move')),
            h('button.btn.small.primary', { type: 'button', onclick: after(() => openUnitEditor(reference, u.loc, jurKey, { onSaved: onChanged })) }, icon('edit'), t('Edit')),
            h('button.btn.small.danger', { type: 'button', onclick: after(async () => { if (await removeUnit(reference, u.loc, jurKey)) onChanged?.(); }) }, icon('trash'), t('Remove')),
          ] : null)),
      h('div.cs-codes', {}, codesOf(jur).map((code) => h('figure.cs-code', {},
        s.images[code]?.[0] ? h('img', { src: s.images[code][0], alt: code, loading: 'lazy' }) : h('span.cs-noimg'),
        h('figcaption', {}, h('code', {}, code), texts[code] ? h('span.small.muted', {}, texts[code]) : null)))));
  };
  const total = units.reduce((n, u) => n + codesOf(u.holder.jurisdictions[jurKey]).length, 0);
  ({ close } = modal('dialog.wide', `${pretty(jurKey)} — ${reference}`,
    h('p.muted', {}, displayName(d.name), ' · ', t('{n} national signs', { n: total }), ' · ',
      h('a', { href: signHref(reference), onclick: () => close() }, t('Open the sign page'))),
    units.length ? units.map(section) : h('p.muted', {}, t('No country uses this yet.'))));
}

// Countries added by hand that have no sign in the database yet: remembered in this browser
// ({key: country code}) until their first national sign is saved.
const CUSTOM_KEY = 'pmx_custom_countries';
export const COUNTRY_KEY_RE = /^[a-z0-9_]{2,60}$/;
export const COUNTRY_CODE_RE = /^[a-z]{2}(-[a-z0-9]{1,3})?$/;
export const countryKey = (name) => name.normalize('NFKD').replace(/[̀-ͯ]/g, '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
export function customCountries() {
  try { return JSON.parse(localStorage.getItem(CUSTOM_KEY) ?? '{}') ?? {}; } catch { return {}; }
}
export function addCustomCountry(key, code) {
  localStorage.setItem(CUSTOM_KEY, JSON.stringify({ ...customCountries(), [key]: code }));
}
/** Known countries ({jurisdiction, country_code}) plus the custom ones not in the database yet. */
export function withCustomCountries(allCountries) {
  const known = new Set(allCountries.map((c) => c.jurisdiction));
  const extra = Object.entries(customCountries()).filter(([k]) => !known.has(k)).map(([k, cc]) => ({ jurisdiction: k, country_code: cc, signs: 0, custom: true }));
  return [...allCountries, ...extra];
}

/** Ask which country (known or new) for a new national sign; resolves to {key, countryCode} or null. */
export function pickCountry(existing, allCountries) {
  return new Promise((resolve) => {
    const all = withCustomCountries(allCountries);
    const byKey = new Map(all.map((c) => [c.jurisdiction, c]));
    const options = [...byKey.values()].filter((c) => !existing.has(c.jurisdiction))
      .sort((a, b) => pretty(a.jurisdiction).localeCompare(pretty(b.jurisdiction)));
    const input = h('input', { type: 'text', list: 'pmx-jurs', placeholder: t('Find a country…'), autocomplete: 'off', required: true });
    const cc = h('input', { type: 'text', class: 'mono', placeholder: 'mc', maxlength: 6, autocomplete: 'off', 'aria-label': t('ISO country code') });
    const hint = h('p.small.muted', {}, t('Pick a country, or type the name of a country that is not in the database yet and give its ISO code (e.g. Monaco → mc).'));
    const sync = () => {
      const k = countryKey(input.value);
      const known = byKey.get(input.value.trim()) ?? byKey.get(k);
      if (known) { cc.value = known.country_code; cc.readOnly = true; hint.textContent = `${pretty(known.jurisdiction)} · ${known.country_code}`; }
      else { cc.readOnly = false; hint.textContent = k ? t('New country: {name} — give its ISO code.', { name: pretty(k) }) : t('Pick a country, or type the name of a country that is not in the database yet and give its ISO code (e.g. Monaco → mc).'); }
    };
    input.addEventListener('input', sync);
    const dl = h('datalist', { id: 'pmx-jurs' }, options.map((c) => h('option', { value: c.jurisdiction }, `${pretty(c.jurisdiction)} (${c.country_code})`)));
    const dlg = h('dialog.dialog', {},
      h('form', { method: 'dialog' },
        h('p', {}, t('Which country?')),
        h('div.row', {}, input, cc), dl, hint,
        h('div.row.end', {}, h('button.btn', { value: 'cancel', formnovalidate: true }, t('Cancel')), h('button.btn.primary', { value: 'ok' }, t('Continue')))));
    dlg.addEventListener('close', () => {
      dlg.remove();
      if (dlg.returnValue !== 'ok') return resolve(null);
      const known = byKey.get(input.value.trim()) ?? byKey.get(countryKey(input.value));
      const key = known ? known.jurisdiction : countryKey(input.value);
      const code = (known ? known.country_code : cc.value.trim().toLowerCase());
      if (!COUNTRY_KEY_RE.test(key)) { toast(t('Invalid country key.'), 'error'); return resolve(null); }
      if (!COUNTRY_CODE_RE.test(code)) { toast(t('Give the ISO code of the country (2 letters, e.g. mc).'), 'error'); return resolve(null); }
      if (!known) addCustomCountry(key, code);
      resolve({ key, countryCode: code });
    });
    document.body.append(dlg);
    dlg.showModal();
  });
}

/**
 * Edit ONE national sign (create it when the country is not there yet).
 * `onSaved(view)` is called after a save or a removal.
 */
/** The code a file name stands for: "BR-25.svg", "br_25.png" or "25.jpg" -> "br:25" (null if none or several). */
export function matchCode(name, codes) {
  const norm = (x) => x.toLowerCase().replace(/\.[a-z0-9]+$/, '').replace(/[^a-z0-9]/g, '');
  const file = norm(name);
  const exact = codes.filter((c) => norm(c) === file || norm(c.slice(c.indexOf(':') + 1)) === file);
  if (exact.length === 1) return exact[0];
  // the longest code whose number ends the file name ("panneau-br-25" -> br:25)
  const ends = codes.map((c) => [c, norm(c.slice(c.indexOf(':') + 1))]).filter(([, n]) => n && file.endsWith(n)).sort((a, b) => b[1].length - a[1].length);
  return ends.length && (ends.length === 1 || ends[0][1].length > ends[1][1].length) ? ends[0][0] : null;
}

/** Transfer one picture of `code` to another national code: of this sign (any design) or of another sign,
 *  picked among its national signs; the picture becomes the main one of that code and is hidden here. */
export function openImageTransferDialog({ code, path, url, reference, onDone }) {
  const list = h('div.transfer-list');
  const send = async (to) => {
    if (!(await confirmDialog(t('Transfer this image from {from} to {to}?', { from: code, to })))) return;
    try {
      const r = await post('/api/v1/images/transfer', { path, from: code, to });
      toast(t('Image transferred to {to} ({ref}).', { to, ref: r.to.reference }));
      close();
      onDone?.(r);
    } catch (err) { toast(err.message, 'error'); }
  };
  const show = async (ref) => {
    list.replaceChildren(h('p.small.muted', {}, t('Loading…')));
    try {
      const s = await get(signPath(ref));
      const designs = s.data.officialSign?.designs ?? [];
      const order = s.design_order ?? designs.map((_, i) => i);
      const places = [
        ...order.map((i, n) => ({ label: `${t('Design {n}', { n: n + 1 })} — ${lookText(designs[i])}`, c: designs[i] })),
        ...(s.data.relatedSigns ?? []).map((c) => ({ label: `${t('Related sign')} · ${displayName(c.name) || c.reference || ''}`, c })),
      ].filter((p) => Object.keys(p.c.jurisdictions ?? {}).length);
      list.replaceChildren(h('p.small', {}, h('a', { href: signHref(ref), target: '_blank' }, h('code.ref', {}, ref)), ' — ', displayName(s.data.name)),
        ...places.map((p) => h('section.merge-group', {}, h('strong.small', {}, p.label),
          h('div.transfer-codes', {}, Object.entries(p.c.jurisdictions).sort((a, b) => pretty(a[0]).localeCompare(pretty(b[0])))
            .flatMap(([, j]) => [...new Set(Object.values(j.languages ?? {}).flatMap((l) => l.codes ?? []))].map((c) => [j, c]))
            .filter(([, c]) => c !== code)
            .map(([j, c]) => h('button.btn.small', { type: 'button', onclick: () => send(c) }, flag(j.countryCode), ' ', c))))));
    } catch (err) { list.replaceChildren(h('p.small.error', {}, err.message)); }
  };
  const search = h('input', { type: 'search', list: 'pmx-transfer-signs', placeholder: t('Reference or name, e.g. VIENNA:C-14.1'), autocomplete: 'off', value: reference ?? '' });
  const dl = h('datalist', { id: 'pmx-transfer-signs' });
  search.addEventListener('input', debounce(async () => {
    const q = search.value.trim();
    if (q.length < 2) return;
    try {
      const r = await get(`/api/v1/signs?q=${encodeURIComponent(q)}&per_page=15`);
      dl.replaceChildren(...r.items.map((it) => h('option', { value: it.reference }, displayName(it.name))));
    } catch { /* best effort */ }
  }, 250));
  search.addEventListener('change', () => search.value.trim() && show(search.value.trim()));
  const direct = h('input', { type: 'text', placeholder: t('or a national code, e.g. fr:B14'), autocomplete: 'off' });
  const { close } = modal('dialog.wide', t('Transfer an image'),
    h('div.row', {}, h('img.transfer-img', { src: url, alt: code }), h('p.muted', {}, t('The image leaves {code} (hidden there, it can be shown again) and becomes the image of the code you choose.', { code }))),
    h('div.row', {}, search, dl, h('button.btn', { type: 'button', onclick: () => search.value.trim() && show(search.value.trim()) }, t('Show'))),
    list,
    h('div.row.modal-foot', {}, direct, h('button.btn', { type: 'button', onclick: () => direct.value.trim() && send(direct.value.trim()) }, t('Transfer'))));
  if (reference) show(reference);
}

/** One place for the pictures of a national sign: a row per code, its pictures as small thumbnails.
 *  ★ marks the picture shown everywhere (click another one's ★ to show it instead), the eye hides a wrong
 *  one (it stays on the server; "hidden" shows them again). Each picture is listed once, under the code
 *  its file is named after: a code like fr:B14 also finds fr:B14_110's picture, which goes under fr:B14_110.
 *  "+" adds a file or a Wikipedia link; files dropped anywhere go to the code their name contains. */
function imagesSection(codes, { savedCodes, images, pendingUploads, takeFiles, redraw, reference }) {
  if (!codes.length) return null;
  const fileOf = (p) => p.split('/').pop();
  const ownerOf = (p) => matchCode(fileOf(p), codes);
  const row = (code) => {
    const strip = h('div.ims-strip', {}, h('span.small.muted', {}, t('Loading…')));
    const linkRow = h('div.row.ims-link', { hidden: true });
    let showHidden = false;
    const add = () => {
      const input = h('input', { type: 'file', multiple: true, accept: '.svg,.png,.jpg,.jpeg,.gif,.webp,image/*', class: 'visually-hidden' });
      input.addEventListener('change', () => takeFiles(input.files, code));
      return h('div.ims-add', {},
        h('label.ims-tile.ims-plus', { title: t('Add an image file') }, icon('plus'), h('span', {}, t('File')), input),
        savedCodes.has(code) ? h('button.ims-tile.ims-plus', { type: 'button', title: t('Take the image from a Wikipedia or Wikimedia Commons link'), onclick: () => { linkRow.hidden = !linkRow.hidden; linkRow.querySelector('input')?.focus(); } }, icon('globe'), h('span', {}, t('Link'))) : null);
    };
    const draw = (all) => {
      // a picture whose file is named after another code of this national sign is listed there
      const mine = all.filter((x) => { const o = ownerOf(x.path); return !o || o === code; });
      const visible = mine.filter((x) => !x.hidden);
      const hidden = mine.filter((x) => x.hidden);
      const main = visible[0];
      const act = (x, action) => post('/api/v1/images/choice', { code, path: x.path, action })
        .then((r) => { images[code] = r.images; draw(r.all); if (action !== 'show') redraw(); })
        .catch((err) => toast(err.message, 'error'));
      const thumb = (x) => h(x.hidden ? 'figure.ims-tile.off' : x === main ? 'figure.ims-tile.main' : 'figure.ims-tile', { title: fileOf(x.path) },
        h('a', { href: x.url, target: '_blank', rel: 'noopener' }, h('img', { src: x.url, alt: code, loading: 'lazy' })),
        h('figcaption', {},
          x.hidden
            ? h('button.ims-btn', { type: 'button', title: t('Show this image again'), onclick: () => act(x, 'show') }, icon('eye'))
            : [
              h('button.ims-btn.star', { type: 'button', 'aria-pressed': String(x === main), title: x === main ? t('Shown everywhere') : t('Show this image everywhere'), disabled: x === main, onclick: () => act(x, 'main') }, x === main ? '★' : '☆'),
              h('button.ims-btn', { type: 'button', title: t('Transfer this image to another code (another design or sign)'),
                onclick: () => openImageTransferDialog({ code, path: x.path, url: x.url, reference, onDone: (r) => { images[code] = r.from.images; draw(r.from.all); redraw(); } }) }, icon('move')),
              h('button.ims-btn', { type: 'button', title: t('Hide this image (wrong picture)'), onclick: () => act(x, 'hide') }, icon('close')),
            ]));
      strip.replaceChildren(...[
        ...visible.map(thumb),
        ...(showHidden ? hidden.map(thumb) : []),
        add(),
        hidden.length ? h('button.linkish.small.ims-more', { type: 'button', onclick: () => { showHidden = !showHidden; draw(all); } },
          showHidden ? t('Hide the hidden images') : t('{n} hidden', { n: hidden.length })) : null].filter(Boolean));
    };
    if (savedCodes.has(code)) {
      get(`/api/v1/images?code=${encodeURIComponent(code)}&all=1`).then((r) => draw(r.all ?? [])).catch((err) => strip.replaceChildren(h('span.error.small', {}, err.message)));
      // the Wikipedia link, opened by "Link"
      const link = h('input', { type: 'url', placeholder: t('Link of the image on Wikipedia or Wikimedia Commons'), autocomplete: 'off' });
      const go = h('button.btn.small', { type: 'button' }, icon('download'), t('Get the image'));
      const fetchIt = async () => {
        const url = link.value.trim();
        if (!url) { link.focus(); return; }
        go.disabled = true;
        try {
          const r = await post('/api/v1/images/from-url', { code, url });
          images[code] = r.images;
          link.value = '';
          linkRow.hidden = true;
          toast(t('Image taken from Wikimedia.'));
          draw(r.all);
          redraw();
        } catch (err) { toast(err.message, 'error'); }
        go.disabled = false;
      };
      go.addEventListener('click', fetchIt);
      link.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); fetchIt(); } });
      linkRow.append(link, go);
    } else {
      // a code not saved yet: its file waits for the save
      const pend = pendingUploads.get(code);
      strip.replaceChildren(...[pend ? h('figure.ims-tile', { title: pend.name }, h('img', { src: URL.createObjectURL(pend), alt: '' }), h('figcaption.small.muted', {}, t('Will be uploaded on save'))) : null, add()].filter(Boolean));
    }
    return h('div.ims-row', {
      ondragover: (e) => { e.preventDefault(); e.currentTarget.classList.add('over'); },
      ondragleave: (e) => e.currentTarget.classList.remove('over'),
      ondrop: (e) => { e.preventDefault(); e.stopPropagation(); e.currentTarget.classList.remove('over'); takeFiles(e.dataTransfer.files, code); },
    }, h('code.ims-code', {}, code), h('div.ims-body', {}, strip, linkRow));
  };
  return h('div.images-box', {
    ondragover: (e) => e.preventDefault(),
    ondrop: (e) => { e.preventDefault(); takeFiles(e.dataTransfer.files, null); },
  },
  h('h5', {}, t('Images')),
  h('p.small.muted', {}, codes.length > 1
    ? t('★ marks the image shown for each code. Drop files on a code, or anywhere here: each goes to the code its name contains (BR-25.svg → br:25).')
    : t('★ marks the image shown everywhere. Drop files here to add them.')),
  codes.map(row));
}

/** The pictures of a national sign as one ordered list of cards, each named after the code it shows (two cards
 *  may share a code). The first card is the main code; the codes of the national sign follow the names and their
 *  order when it is saved (see imageOps). A card can have no picture yet, or a file waiting for the save. */
async function loadCards(codes, images) {
  const all = await Promise.all(codes.map((c) => get(`/api/v1/images?code=${encodeURIComponent(c)}&all=1`).then((r) => r.all ?? []).catch(() => [])));
  const fileOf = (p) => p.split('/').pop();
  const seen = new Set();
  const cards = [];
  const hidden = [];
  codes.forEach((code, k) => {
    // a picture is listed once, under the code its file is named after
    const mine = all[k].filter((x) => { const o = matchCode(fileOf(x.path), codes); return (!o || o === code) && !seen.has(x.path); });
    mine.forEach((x) => seen.add(x.path));
    const shown = mine.filter((x) => !x.hidden);
    if (!shown.length) cards.push({ code, orig: code, path: null, url: images[code]?.[0] ?? null });
    for (const x of shown) cards.push({ code, orig: code, path: x.path, url: x.url, wasMain: x === shown[0] });
    for (const x of mine.filter((y) => y.hidden)) hidden.push({ code, path: x.path, url: x.url });
  });
  return { cards, hidden, removed: [] };
}

/** The changes of the pictures to send once the national sign is saved: uploads, transfers to a renamed code,
 *  hidden ones, and the main picture of each code (its first card). */
async function imageOps(cards, removed) {
  const errors = [];
  const run = async (label, fn) => { try { await fn(); } catch (err) { errors.push(`${label}: ${err.message}`); } };
  for (const c of removed) if (c.path) await run(c.orig, () => post('/api/v1/images/choice', { code: c.orig, path: c.path, action: 'hide' }));
  const firstOf = new Map();
  for (const c of cards) {
    if (c.file) {
      const fd = new FormData();
      fd.append('code', c.code);
      fd.append('file', c.file);
      await run(c.code, async () => { const r = await api('POST', '/api/v1/images', fd, { form: true }); c.path = r.path; c.orig = c.code; c.file = null; });
    } else if (c.path && c.code !== c.orig) {
      await run(c.code, async () => { await post('/api/v1/images/transfer', { path: c.path, from: c.orig, to: c.code }); c.orig = c.code; });
    }
    if (c.path && !firstOf.has(c.code)) firstOf.set(c.code, c);
  }
  for (const [code, c] of firstOf) if (!c.wasMain) await run(code, () => post('/api/v1/images/choice', { code, path: c.path, action: 'main' }));
  return errors;
}

/** The list of cards, drawn in the editor. */
function cardsEditor(st, { prefix, onChange, reference, languages }) {
  const box = h('div.cards-box');
  const nameOf = (file) => {
    // "HU-F-004.svg" -> "F-004": the file name without its extension and its country prefix
    const base = file.name.replace(/\.[a-z0-9]+$/i, '');
    const known = matchCode(file.name, st.cards.map((c) => c.code).filter(Boolean));
    if (known) return known;
    const p = prefix();
    const bare = base.replace(new RegExp(`^${p}[-_ ]`, 'i'), '');
    return bare ? `${p}:${bare}` : '';
  };
  const add = (files) => {
    for (const file of [...(files ?? [])]) st.cards.push({ code: nameOf(file), orig: null, path: null, file, url: URL.createObjectURL(file), lang: st.perCode ? languages()[0] ?? 'en' : undefined });
    draw();
    onChange();
  };
  const langInput = (c) => (st.perCode ? h('input.mono.card-lang', {
    type: 'text', value: c.lang ?? '', list: 'pmx-card-langs', placeholder: 'en', 'aria-label': t('Language of this code'), title: t('Language of this code'),
    onchange: (e) => { c.lang = e.target.value.trim().toLowerCase() || null; draw(); onChange(); },
  }) : null);
  const draw = () => {
    const codes = [...new Set(st.cards.map((c) => c.code).filter(Boolean))];
    const rows = st.cards.map((c, i) => {
      const suffix = c.code.includes(':') ? c.code.slice(c.code.indexOf(':') + 1) : c.code;
      const input = h('input.mono', { type: 'text', value: suffix, placeholder: 'B14', 'aria-label': t('Code shown by this image') });
      input.addEventListener('change', () => {
        const raw = input.value.trim();
        c.code = raw === '' ? '' : raw.includes(':') ? raw : `${prefix()}:${raw}`;
        draw();
        onChange();
      });
      const swap = (d) => { [st.cards[i], st.cards[i + d]] = [st.cards[i + d], st.cards[i]]; draw(); onChange(); };
      const pick = h('input', { type: 'file', accept: '.svg,.png,.jpg,.jpeg,.gif,.webp,image/*', class: 'visually-hidden' });
      pick.addEventListener('change', () => { const f = pick.files?.[0]; if (f) { c.file = f; c.url = URL.createObjectURL(f); draw(); onChange(); } });
      const same = st.cards.filter((x) => x.code === c.code).length;
      return h('div.card-row', {
        draggable: 'true',
        ondragstart: (e) => { e.dataTransfer.setData('text/plain', String(i)); },
        ondragover: (e) => e.preventDefault(),
        ondrop: (e) => {
          e.preventDefault();
          if (e.dataTransfer.files?.length) { add(e.dataTransfer.files); return; }
          const from = Number(e.dataTransfer.getData('text/plain'));
          if (Number.isInteger(from) && from !== i) { const [m] = st.cards.splice(from, 1); st.cards.splice(i, 0, m); draw(); onChange(); }
        },
      },
      h('span.card-handle', { title: t('Drag to change the order') }, '⋮⋮'),
      c.url ? h('a', { href: c.url, target: '_blank', rel: 'noopener' }, h('img.card-img', { src: c.url, alt: c.code }))
        : h('label.card-img.card-empty', { title: t('Add an image for this code') }, '＋', pick),
      h('div.card-name', {},
        h('div.row.card-code', {}, h('div.prefixed', {}, h('span.prefix', {}, `${prefix()}:`), input), langInput(c)),
        h('span.small.muted', {},
          i === 0 ? h('span.badge.ok', {}, t('main code')) : codes.indexOf(c.code) > 0 && st.cards.findIndex((x) => x.code === c.code) === i ? t('variant') : null,
          same > 1 ? ` ${t('{n} images for this code', { n: same })}` : '',
          c.file ? ` ${t('uploaded on save')}` : '',
          c.orig && c.code !== c.orig ? ` ${t('was {code}', { code: c.orig })}` : '')),
      h('div.card-actions', {},
        h('button.btn.small', { type: 'button', disabled: i === 0, 'aria-label': t('Up'), onclick: () => swap(-1) }, '↑'),
        h('button.btn.small', { type: 'button', disabled: i === st.cards.length - 1, 'aria-label': t('Down'), onclick: () => swap(1) }, '↓'),
        c.path && c.orig ? h('button.btn.small', { type: 'button', title: t('Transfer this image to another code (another design or sign)'),
          onclick: () => openImageTransferDialog({ code: c.orig, path: c.path, url: c.url, reference, onDone: () => { st.cards.splice(i, 1, ...(st.cards.some((x, k) => k !== i && x.code === c.code) ? [] : [{ code: c.code, orig: c.code, path: null, url: null }])); draw(); onChange(); } }) }, icon('move')) : null,
        h('button.btn.small.danger', { type: 'button', title: t('Remove this image (it is hidden, it can be shown again)'), disabled: st.cards.length === 1,
          onclick: () => { st.removed.push(...st.cards.splice(i, 1)); draw(); onChange(); } }, icon('trash'))));
    });
    const input = h('input', { type: 'file', multiple: true, accept: '.svg,.png,.jpg,.jpeg,.gif,.webp,image/*', class: 'visually-hidden' });
    input.addEventListener('change', () => add(input.files));
    box.replaceChildren(...[
      h('p.small.muted', {}, t('Each image is named after the code it shows; the first one is the main code. Two images can show the same code. Drag or use the arrows to change the order: the codes follow when you save.')),
      h('label.check.small', {}, h('input', { type: 'checkbox', checked: st.perCode, onchange: (e) => {
        st.perCode = e.target.checked;
        if (st.perCode) for (const c of st.cards) c.lang ??= languages()[0] ?? 'en';
        draw();
        onChange();
      } }), t('A language (with its text and description) for each code, e.g. id1: en, id2: fr')),
      h('datalist', { id: 'pmx-card-langs' }, [...new Set([...languages(), 'en', 'fr', 'de', 'es', 'it', 'nl'])].map((l) => h('option', { value: l }))),
      ...rows,
      h('div.row', {},
        h('label.btn.small', {}, icon('plus'), t('Add images'), input),
        h('button.btn.small', { type: 'button', onclick: () => { st.cards.push({ code: '', orig: null, path: null, url: null, lang: st.perCode ? languages()[0] ?? 'en' : undefined }); draw(); onChange(); } }, t('Add a code without image'))),
      h('p.small', {}, t('Codes after saving:'), ' ', codes.length ? codes.map((c, k) => h('code', {}, k ? `, ${c}` : c)) : '—'),
      st.hidden.length ? h('details.small', {}, h('summary', {}, t('{n} hidden', { n: st.hidden.length })),
        h('div.row', {}, st.hidden.map((x) => h('button.btn.small', { type: 'button', title: t('Show this image again'), onclick: async () => {
          try { await post('/api/v1/images/choice', { code: x.code, path: x.path, action: 'show' }); st.hidden.splice(st.hidden.indexOf(x), 1); st.cards.push({ code: x.code, orig: x.code, path: x.path, url: x.url }); draw(); } catch (err) { toast(err.message, 'error'); }
        } }, h('img.card-mini', { src: x.url, alt: '' }), ' ', x.code)))) : null,
    ].filter(Boolean));
  };
  box.addEventListener('dragover', (e) => e.preventDefault());
  box.addEventListener('drop', (e) => { if (e.target === box && e.dataTransfer.files?.length) { e.preventDefault(); add(e.dataTransfer.files); } });
  draw();
  return box;
}

export async function openUnitEditor(reference, loc, jurKey, { onSaved, countryCode } = {}) {
  const [view, voc] = await Promise.all([get(unitPath(reference, loc, jurKey)), vocab()]);
  void voc;
  // a country that is not in the database yet: take the code given when it was added
  const cc = countryCode ?? customCountries()[jurKey];
  if (!view.exists && !view.data.countryCode && cc) {
    view.data.countryCode = cc;
    view.suggestions.country_code = cc;
  }
  const sugg = view.suggestions;
  const here = view.locations.find((l) => l.loc === loc);
  const state = { data: structuredClone(view.data), panelErrors: 0 };
  const baseline = JSON.stringify(view.data);
  const images = view.images;
  const pendingUploads = new Map(); // code -> File, uploaded once the code exists
  const savedCodes = new Set(view.exists ? codesOf(view.data) : []);
  // the images as named cards (codes shared by every language: the usual case)
  const cardState = await loadCards(codesOf(view.data), images);
  if (!cardState.cards.length) cardState.cards.push({ code: '', orig: null, path: null, url: null });
  // codes that differ by language: each card says its language
  cardState.perCode = !sharedCodes(view.data.languages ?? {});
  if (cardState.perCode) for (const c of cardState.cards) c.lang = Object.entries(view.data.languages ?? {}).find(([, l]) => l.codes?.includes(c.code))?.[0] ?? null;
  const path = `${loc.startsWith('d') ? `$.officialSign.designs[${loc.slice(1)}]` : `$.relatedSigns[${loc.slice(1)}]`}.jurisdictions.${jurKey}`;
  const prefix = () => (mainCode(state.data) ? mainCode(state.data).split(':')[0] : (state.data.countryCode || sugg.country_code || '').split('-')[0]);

  const identity = block((redraw) => {
    const d = state.data;
    const langs = d.languages;
    const shared = sharedCodes(langs) && !state.perLanguage;
    const first = Object.values(langs)[0];
    const code = first?.code ?? '';
    const allCodes = [...new Set(Object.values(langs).flatMap((l) => l.codes ?? []))];
    // one image for one code: sent now if the code is saved, else when the national sign is saved
    const uploadFor = async (c, file) => {
      if (savedCodes.has(c)) {
        const fd = new FormData();
        fd.append('code', c);
        fd.append('file', file);
        try {
          const r = await api('POST', '/api/v1/images', fd, { form: true });
          images[c] = [r.url, ...(images[c] ?? [])];
          return r;
        } catch (err) { toast(`${c}: ${err.message}`, 'error'); return null; }
      }
      pendingUploads.set(c, file);
      return 'pending';
    };
    // several files at once: each goes to the code its file name names ("BR-25.svg" -> br:25)
    const takeFiles = async (files, target) => {
      files = [...(files ?? [])];
      if (!files.length) return;
      if (!target && !allCodes.length) return toast(t('Enter the code first.'), 'error');
      const plan = files.length === 1 && target ? [[target, files[0]]] : files.map((f) => [matchCode(f.name, allCodes), f]);
      const unknown = plan.filter(([c]) => !c).map(([, f]) => f.name);
      let sent = 0;
      let later = 0;
      for (const [c, f] of plan.filter(([c]) => c)) {
        const r = await uploadFor(c, f);
        if (r === 'pending') later += 1;
        else if (r) sent += 1;
      }
      if (sent) toast(t('{n} image(s) uploaded.', { n: sent }));
      if (later) toast(t('{n} image(s) will be uploaded when you save.', { n: later }));
      if (unknown.length) toast(t('No code matches these files: {list}. Drop them on the right code.', { list: unknown.join(', ') }), 'error');
      redraw();
    };
    const dropzone = (c, { big = false } = {}) => {
      const input = h('input', { type: 'file', multiple: true, accept: '.svg,.png,.jpg,.jpeg,.gif,.webp,image/*', class: 'visually-hidden' });
      input.addEventListener('change', () => takeFiles(input.files, c));
      const pend = pendingUploads.get(c);
      const url = images[c]?.[0];
      return h(big ? 'label.dropzone' : 'label.dropzone.mini', {
        title: t('Drop an image here or click to choose one'),
        ondragover: (e) => { e.preventDefault(); e.currentTarget.classList.add('over'); },
        ondragleave: (e) => e.currentTarget.classList.remove('over'),
        ondrop: (e) => { e.preventDefault(); e.currentTarget.classList.remove('over'); takeFiles(e.dataTransfer.files, c); },
      },
      pend ? h('img', { src: URL.createObjectURL(pend), alt: '' }) : url ? h('img', { src: url, alt: c }) : h('span.dz-empty', {}, '＋'),
      big ? h('span.dz-hint', {}, pend ? t('Will be uploaded on save') : url ? t('Replace the image') : t('Add an image')) : h('code.dz-code', {}, c),
      input);
    };
    const drop = code ? dropzone(code, { big: true }) : h('label.dropzone', { onclick: () => toast(t('Enter the code first.'), 'error') }, h('span.dz-empty', {}, '＋'), h('span.dz-hint', {}, t('Add an image')));
    let codeBlock;
    if (shared) {
      const others = (first?.codes ?? []).filter((c) => c !== code);
      const setCodes = (main, rest) => {
        const oldOsm = osmFor(code);
        for (const l of Object.values(langs)) {
          l.code = main;
          l.codes = [...new Set([main, ...rest].filter(Boolean))];
        }
        const ts = d.osm.traffic_sign;
        if (main && (ts.length === 0 || (ts.length === 1 && ts[0] === oldOsm))) d.osm.traffic_sign = [osmFor(main)];
      };
      const suffix = code.includes(':') ? code.slice(code.indexOf(':') + 1) : code;
      const lk = Object.keys(langs)[0] ?? 'en';
      const codeInput = h('input', {
        type: 'text', value: suffix, class: 'mono', placeholder: 'B14', dataset: { path: sub(sub(sub(path, 'languages'), lk), 'code') },
        onchange: (e) => {
          const raw = e.target.value.trim();
          setCodes(raw === '' ? '' : raw.includes(':') ? raw : `${prefix()}:${raw}`, others);
          redraw();
        },
      });
      const othersList = [...others];
      codeBlock = h('div.code-fields', {},
        field('National code', h('div.prefixed', {}, h('span.prefix', {}, `${prefix()}:`), codeInput), { help: 'As written in the national regulations, e.g. B14.' }),
        field('Other codes (variants)', strList(othersList, {
          path: sub(sub(sub(path, 'languages'), lk), 'codes'), placeholder: `${prefix()}:…`, autocomplete: true,
          onchange: () => setCodes(code, othersList.map((c) => (c.includes(':') ? c : `${prefix()}:${c}`))),
        })));
    } else {
      codeBlock = h('div', {},
        h('p.muted.small', {}, t('Codes differ by language:')),
        mapEditor(langs, {
          path: sub(path, 'languages'), addLabel: 'Add a language', keyPlaceholder: 'Language code', keyPattern: LANG_KEY,
          newValue: () => ({ code, codes: code ? [code] : [], text: null, description: null }),
          renderValue: (o, k, p) => languageEditor(o, k, p),
        }));
    }
    const texts = shared ? h('div.texts', {}, Object.keys(langs).map((lk) => field(t('Text on the sign ({lang})', { lang: lk }),
      text(langs[lk], 'text', { path: sub(sub(path, 'languages'), lk), nullable: true, placeholder: 'Official name or wording' })))) : null;

    const more = h('details.more', {},
      h('summary', {}, t('More options')),
      h('div.stack', {},
        h('div.grid2', {},
          field('Country code', text(d, 'countryCode', { path, mono: true, onchange: () => state.recheckPanels?.() })),
          field('Left-hand traffic variant', bool(d, 'leftHandTrafficVariant', { path, optional: true }))),

        shared ? field('Languages', mapEditor(langs, {
          path: sub(path, 'languages'), inline: true, addLabel: 'Add a language', keyPlaceholder: 'Language code', keyPattern: LANG_KEY,
          suggestions: sugg.languages,
          newValue: () => ({ code, codes: code && first ? [...first.codes] : [], text: null, description: null }),
          onAdd: () => setTimeout(redraw, 0),
          renderValue: (o, k) => text(o[k], 'description', { path: sub(sub(path, 'languages'), k), nullable: true, placeholder: 'Description (optional)' }),
        }), { wide: true }) : null,
        h('h5', {}, t('Official meaning')),
        block((r4) => (d.description
          ? mapEditor(d.description, {
            path: sub(path, 'description'), addLabel: 'Add a language', keyPlaceholder: 'en', keyPattern: LANG_KEY,
            suggestions: ['en', ...Object.keys(d.languages ?? {})],
            newValue: () => '',
            renderValue: (o, k) => text(o, k, { path: sub(sub(path, 'description'), k), multiline: true, placeholder: t('Official meaning in this language') }),
          })
          : h('button.btn.small', { type: 'button', onclick: () => { d.description = {}; r4(); } }, `+ ${t('Add the official meaning')}`))),
        h('h5', {}, t('Parameters')),
        block((r2) => (d.parameters
          ? mapEditor(d.parameters, {
            path: sub(path, 'parameters'), addLabel: 'Add a parameter', keyPlaceholder: 'maxspeed', keyPattern: '^[a-z][a-z0-9_]{0,40}$',
            suggestions: ['maxspeed', 'minspeed', 'speed', 'weight', 'axleload', 'height', 'width', 'length', 'distance'],
            newValue: () => ({ description: null, type: 'number', unit: null, values: [] }),
            renderValue: (o, k, p) => parameterEditor(o, k, p),
          })
          : h('button.btn.small', { type: 'button', onclick: () => { d.parameters = {}; r2(); } }, `+ ${t('Add a parameter')}`))),
        field('OSM traffic_sign values', strList(d.osm.traffic_sign, { path: sub(sub(path, 'osm'), 'traffic_sign') }), { help: 'Filled in automatically from the code.' }),
        h('h5', {}, t('Sources')),
        block((r3) => (d.sources
          ? listEditor(d.sources, {
            path: sub(path, 'sources'), addLabel: 'Add a source', title: (s) => s.file || '—', collapsed: true,
            newItem: () => ({ file: '', url: null }),
            renderItem: (s, i, p) => h('div.grid2', {}, field('File', text(s, 'file', { path: p })), field('URL', text(s, 'url', { path: p, nullable: true }))),
          })
          : h('button.btn.small', { type: 'button', onclick: () => { d.sources = []; r3(); } }, `+ ${t('Add a source')}`)))));
    {
      // the codes follow the cards: names in their order, the first one the main code; with a language per code,
      // each language gets its codes (the first one its main code), in the order of the cards
      const textsBox = h('div.stack');
      const drawTexts = () => textsBox.replaceChildren(...Object.entries(langs).map(([lk, l]) => h('div.lang-texts', {},
        h('h6', {}, lk, cardState.perCode ? h('span.small.muted', {}, ` — ${l.codes.join(', ')}`) : null),
        h('div.grid2', {},
          field(t('Text on the sign ({lang})', { lang: lk }), text(l, 'text', { path: sub(sub(path, 'languages'), lk), nullable: true, placeholder: 'Official name or wording' })),
          field(t('Description ({lang})', { lang: lk }), text(l, 'description', { path: sub(sub(path, 'languages'), lk), nullable: true, placeholder: t('Description (optional)') }))))));
      const sync = () => {
        const named = cardState.cards.filter((c) => c.code);
        const names = [...new Set(named.map((c) => c.code))];
        const main = names[0] ?? '';
        const oldOsm = osmFor(mainCode(d));
        if (!cardState.perCode) {
          for (const l of Object.values(langs)) { l.code = main; l.codes = names; }
        } else {
          const by = new Map();
          for (const c of named) {
            const lk = c.lang || Object.keys(langs)[0] || 'en';
            if (!by.has(lk)) by.set(lk, []);
            if (!by.get(lk).includes(c.code)) by.get(lk).push(c.code);
          }
          const old = { ...langs };
          for (const k of Object.keys(langs)) delete langs[k];
          // the language of the main code first: it gives the main code of the national sign
          for (const [lk, cs] of by) langs[lk] = { code: cs[0], codes: cs, text: old[lk]?.text ?? null, description: old[lk]?.description ?? null };
        }
        const ts = d.osm.traffic_sign;
        if (main && (ts.length === 0 || (ts.length === 1 && ts[0] === oldOsm))) d.osm.traffic_sign = [osmFor(main)];
        drawTexts();
      };
      drawTexts();
      return [h('h5', {}, t('Images and codes')), cardsEditor(cardState, { prefix, onChange: sync, reference, languages: () => Object.keys(langs) }), textsBox, more];
    }
    return [h('div.variant-main', {}, drop, h('div.stack', {}, codeBlock, texts)), imagesSection(allCodes, { savedCodes, images, pendingUploads, takeFiles, redraw, reference }), more];
  }, 'section', { class: 'variant' });

  const signImg = () => images[mainCode(state.data)]?.[0] ?? here?.image ?? null;
  const errorsBox = h('div.errors-box');
  const comment = h('input', { type: 'text', maxlength: 500, placeholder: t('Summary of your change (optional)'), class: 'comment' });
  const saveBtn = h('button.btn.primary', { type: 'button' }, view.exists ? t('Save') : t('Add'));
  const removeBtn = view.exists ? h('button.btn.danger', {
    type: 'button',
    onclick: async () => {
      if (!(await confirmDialog(t('Remove {code} ({country}) from this sign?', { code: mainCode(view.data), country: pretty(jurKey) })))) return;
      try {
        await del(unitPath(reference, loc, jurKey), { version: view.version, comment: comment.value });
        toast(t('Removed.'));
        await close(true);
        onSaved?.(null);
      } catch (err) { toast(err.message, 'error'); }
    },
  }, t('Remove')) : null;

  const dirty = () => JSON.stringify(state.data) !== baseline || pendingUploads.size > 0 || Boolean(cardState && (cardState.removed.length || cardState.cards.some((c) => c.file || (c.orig && c.code !== c.orig))));
  const dlg = h('dialog.drawer', { 'aria-label': `${pretty(jurKey)} — ${reference}` },
    h('header.drawer-head', {},
      h('div', {},
        h('p.crumbs', {}, h('a', { href: signHref(reference) }, h('code', {}, reference)), ' · ', here ? locLabel(here) : loc),
        h('h2', {}, view.exists ? mainCode(view.data) : t('New national sign'), ' ', h('span.muted', {}, pretty(jurKey)))),
      h('button.btn.close', { type: 'button', 'aria-label': t('Close'), onclick: () => close() }, icon('close'))),
    !view.exists ? h('p.banner.info', {}, t('{country} has no national sign here yet. Fill in its code and save to add it.', { country: pretty(jurKey) })) : null,
    h('div.drawer-body', {},
      identity,
      h('section.variant', {}, h('h3', {}, t('Additional panels')),
        h('p.small.muted', {}, t('Each slot is one place around the sign (1 = closest); a slot may list several alternative panels. Every panel is checked: it must exist, belong to this country or the Convention, and the Convention’s list for this sign is shown.')),
        panelsEditor(state, view, sub(path, 'additional'), signImg()))),
    h('footer.drawer-foot', {},
      errorsBox,
      h('div.row', {}, comment, removeBtn, h('button.btn', { type: 'button', onclick: () => close() }, t('Cancel')), saveBtn),
      h('p.small.muted', {}, t('Ctrl+Enter to save'), ' · ', h('a', { href: signHref(reference, '/edit') }, t('Open the full editor')))));

  async function close(force = false) {
    if (!force && dirty() && !(await confirmDialog(t('You have unsaved changes. Leave anyway?')))) return;
    dlg.close();
    dlg.remove();
  }

  async function save() {
    errorsBox.replaceChildren();
    if (state.panelErrors) {
      errorsBox.replaceChildren(h('div.errors', { role: 'alert' }, t('{n} panel(s) cannot be added — fix them before saving.', { n: state.panelErrors })));
      return;
    }
    saveBtn.disabled = true;
    try {
      const r = await put(unitPath(reference, loc, jurKey), { version: view.version, data: state.data, comment: comment.value });
      for (const [code, file] of pendingUploads) {
        const fd = new FormData();
        fd.append('code', code);
        fd.append('file', file);
        try { await api('POST', '/api/v1/images', fd, { form: true }); } catch (err) { toast(`${code}: ${err.message}`, 'error'); }
      }
      pendingUploads.clear();
      if (cardState) {
        const errors = await imageOps(cardState.cards.filter((c) => c.code), cardState.removed);
        for (const e of errors) toast(e, 'error');
      }
      toast(t('Saved.'));
      await close(true);
      onSaved?.(r);
    } catch (err) {
      if (err instanceof ApiError && err.code === 'edit_conflict') {
        errorsBox.replaceChildren(h('div.errors', { role: 'alert' }, h('p', {}, err.message),
          h('button.btn', { type: 'button', onclick: async () => { await close(true); openUnitEditor(reference, loc, jurKey, { onSaved }); } }, t('Reload'))));
      } else if (err instanceof ApiError && err.details) {
        showErrors(errorsBox, err.details, dlg);
      } else toast(err.message, 'error');
    } finally {
      saveBtn.disabled = false;
    }
  }

  saveBtn.addEventListener('click', save);
  dlg.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      document.activeElement?.dispatchEvent(new Event('change', { bubbles: true }));
      save();
    }
  });
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  document.body.append(dlg);
  dlg.showModal();
  dlg.querySelector('.prefixed input, input')?.focus();
  return dlg;
}

/** Create a national sign: ask the country, then open the editor. */
export async function addUnit(reference, loc, existing, allCountries, opts) {
  const picked = await pickCountry(existing, allCountries);
  if (picked) await openUnitEditor(reference, loc, picked.key, { ...opts, countryCode: picked.countryCode });
}
