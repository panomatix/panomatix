// Two dialogs of the sign page:
//   "Add a design": an unofficial design (a look some countries use that the Convention does not draw),
//   picked among the looks of the Convention signs of the same category or set by hand;
//   "Merge into a Convention sign" (OTHER signs, moderators): each national sign goes to a design of the
//   chosen sign, or to a new unofficial design with the look it has now, or stays.
import { del, get, patch, post, signPath } from '../api.js';
import { confirmDialog, flag, h, signHref, toast } from '../dom.js';
import { navigate } from '../app.js';
import { t } from '../i18n.js';
import { displayName } from './list.js';
import { mainCode, modal, pretty } from './unit.js';

const LABELS = ['shape', 'background_color', 'border_color', 'symbol_color', 'band', 'band_color', 'prohibition_bar', 'bar_continuity'];
const LOOK = ['shape', 'background_color', 'border_color'];

/** "triangle · white · border red · symbol black". */
/** Names of the look fields, for the forms. */
const LABEL_NAMES = { shape: 'Shape', background_color: 'Background colour', border_color: 'Border colour', symbol_color: 'Symbol colour', band: 'Band', band_color: 'Band colour', prohibition_bar: 'Prohibition bar', bar_continuity: 'Bar continuity' };

/** A value of the look vocabularies (square, dark blue, parallel_lines…) in the language of the page. */
export const lookWord = (v) => {
  if (v === null || v === undefined) return '';
  const k = `look:${v}`;
  const s = t(k);
  return s === k ? String(v).replace(/_/g, ' ') : s;
};

/** "Square · background white · border red", in the language of the page. */
export function lookText(l) {
  const shape = l.shape ? lookWord(l.shape).replace(/^./, (c) => c.toUpperCase()) : null;
  return [shape, l.background_color && t('background {c}', { c: lookWord(l.background_color) }), l.border_color && t('border {c}', { c: lookWord(l.border_color) }), l.symbol_color && t('symbol {c}', { c: lookWord(l.symbol_color) }),
    l.band && l.band !== 'none' ? `${lookWord(l.band)}${l.band_color ? ` (${lookWord(l.band_color)})` : ''}` : null,
    l.prohibition_bar ? `${lookWord(l.prohibition_bar)}${l.bar_continuity ? ` (${lookWord(l.bar_continuity)})` : ''}` : null]
    .filter(Boolean).join(' · ');
}

const sameLook = (a, b) => LOOK.every((k) => (a[k] ?? null) === (b[k] ?? null));

/** A design no version of the Convention draws: on a Convention sign, it says so. */
/** Design i of a Convention sign that the Convention does not draw: no official model shows its look (a sign
 *  without any official model: no Convention version given). `sign` is the sign as the API sends it. */
export const isUnofficial = (sign, i) => {
  if (!sign.data.reference.startsWith('VIENNA')) return false;
  const models = sign.vienna_images ?? [];
  if (models.length) return !models.some((im) => im.designs.includes(i));
  return !sign.data.officialSign.designs[i]?.versions?.length;
};

/** Indexes of the designs in the order they are shown (the server's: official first, then by look). */
export const orderOf = (sign) => sign.design_order ?? (sign.data.officialSign?.designs ?? []).map((_, i) => i);
/** The number design i is shown with. */
export const designNo = (sign, i) => orderOf(sign).indexOf(i) + 1 || i + 1;

// --- Add a design ------------------------------------------------------------------------------

export async function openAddDesignDialog(sign, voc) {
  const ref = sign.data.reference;
  const { items } = await get(`${signPath(ref)}/design-suggestions`);
  const selects = Object.fromEntries(LABELS.map((k) => {
    const values = k === 'band' ? voc.band : k === 'prohibition_bar' ? voc.prohibition_bar : k === 'bar_continuity' ? voc.bar_continuity : k === 'shape' ? voc.shape : voc.color;
    const sel = h('select', { name: k }, (values ?? []).map((v) => h('option', { value: v ?? '' }, v === null || v === undefined ? '—' : lookWord(v))));
    sel.value = k === 'band' ? 'none' : '';
    return [k, sel];
  }));
  const fillFrom = (labels) => { for (const k of LABELS) selects[k].value = labels[k] ?? (k === 'band' ? 'none' : ''); };
  const cards = h('div.loc-grid', {}, items.map((s) => h('button.loc-card', {
    type: 'button', title: s.signs.join(', '),
    onclick: (e) => {
      fillFrom(s.labels);
      cards.querySelectorAll('.loc-card').forEach((b) => b.classList.toggle('current', b === e.currentTarget));
    },
  },
  s.image ? h('img', { src: s.image, alt: '' }) : null,
  h('span.loc-props', {}, lookText(s.labels)),
  h('span.loc-count', {}, t('{n} Convention sign(s)', { n: s.count })))));
  const comment = h('input', { type: 'text', maxlength: 500, placeholder: t('Summary of your change (optional)') });
  const submit = async () => {
    const labels = Object.fromEntries(LABELS.map((k) => [k, selects[k].value || null]));
    if (!labels.shape || !labels.background_color) { toast(t('Give at least the shape and the background colour.'), 'error'); return; }
    try {
      const r = await post(`${signPath(ref)}/designs`, { version: sign.version, labels, comment: comment.value });
      toast(t('Design added. Add the countries that use it.'));
      close();
      navigate(`${signHref(ref)}?tab=${r.loc}`);
    } catch (err) { toast(err.message, 'error'); }
  };
  const { close } = modal('dialog.wide', t('Add a design'),
    h('p.muted', {}, t('An unofficial design: a look some countries use that the Convention does not draw. Add the countries afterwards.')),
    items.length ? [h('h4', {}, t('Looks of the Convention signs of this category')), cards] : null,
    h('h4', {}, t('Look')),
    h('div.design-form', {}, LABELS.map((k) => h('label', {}, h('span.small', {}, t(LABEL_NAMES[k] ?? k)), selects[k]))),
    h('div.row.end.modal-foot', {}, comment, h('button.btn.primary', { type: 'button', onclick: submit }, t('Add the design'))));
}

// --- Sign search ---------------------------------------------------------------------------------

/** A sign search that runs only when asked (the button, or Enter in the field) and shows the signs found
 *  with their picture; a click on one picks it. */
function signPicker({ value = '', exclude = null, onPick }) {
  const input = h('input', { type: 'search', value, placeholder: t('Reference or name, e.g. VIENNA:C-14.1'), autocomplete: 'off' });
  const results = h('div.sign-results');
  const note = (text) => results.replaceChildren(h('p.muted.small', {}, text));
  const run = async () => {
    const q = input.value.trim();
    if (q.length < 2) { note(t('Type at least 2 characters.')); return; }
    note(t('Searching…'));
    try {
      const r = await get(`/api/v1/signs?q=${encodeURIComponent(q)}&per_page=24`);
      const items = r.items.filter((it) => it.reference !== exclude);
      if (!items.length) { note(t('No sign found.')); return; }
      results.replaceChildren(
        ...items.map((it) => h('button.sign-result', {
          type: 'button', dataset: { ref: it.reference }, title: displayName(it.name),
          onclick: (e) => {
            input.value = it.reference;
            results.querySelectorAll('.sign-result').forEach((b) => b.classList.toggle('current', b === e.currentTarget));
            onPick(it.reference);
          },
        },
        it.thumbnail?.url ? h('img', { src: it.thumbnail.url, alt: '', loading: 'lazy' }) : h('span.noimg', {}, '—'),
        h('code.ref', {}, it.reference),
        h('span.sr-name', {}, displayName(it.name)),
        h('span.small.muted', {}, t('{n} countries', { n: it.countries ?? 0 })))),
        r.total > r.items.length ? h('p.muted.small.sr-more', {}, t('{n} signs found: the first {m} are shown, refine the search.', { n: r.total, m: r.items.length })) : null);
    } catch (err) { results.replaceChildren(h('p.error', {}, err.message)); }
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); run(); } });
  return { input, el: h('div.sign-picker', {}, h('div.row', {}, input, h('button.btn', { type: 'button', onclick: run }, t('Search'))), results) };
}

// --- Closest designs ------------------------------------------------------------------------------

/** The designs, of any sign, closest to design i of ref (same look, national codes in common, close name),
 *  as cards with why each one is proposed; a click calls onChoose(reference, design). */
function suggestions(ref, i, { skipOwn = false, onChoose }) {
  const box = h('div.suggestions', {}, h('p.muted.small', {}, t('Looking for close designs…')));
  const reasons = (r) => [
    r.same_look ? t('same look') : t('look {p} % alike', { p: r.look }),
    r.shared_codes?.length ? t('codes in common: {codes}', { codes: r.shared_codes.join(', ') }) : null,
    r.close_name ? t('close name') : null,
    r.same_sign ? t('this sign') : null,
  ].filter(Boolean).join(' · ');
  get(`${signPath(ref)}/designs/${i}/similar`).then(({ items }) => {
    const list = items.filter((x) => !(skipOwn && x.reference === ref));
    if (!list.length) { box.replaceChildren(h('p.muted.small', {}, t('No close design found: search the sign below.'))); return; }
    box.replaceChildren(h('div.sug-grid', {}, list.map((x) => h('button.sug-card', {
      type: 'button', title: displayName(x.name),
      onclick: (e) => {
        box.querySelectorAll('.sug-card').forEach((b) => b.classList.toggle('current', b === e.currentTarget));
        onChoose(x.reference, x.design);
      },
    },
    x.image ? h('img', { src: x.image, alt: '', loading: 'lazy' }) : h('span.noimg', {}, '—'),
    h('span.sug-text', {},
      h('span', {}, h('code.ref', {}, x.reference), ' · ', t('Design {n}', { n: x.number ?? x.design + 1 })),
      h('span.sug-name', {}, displayName(x.name)),
      h('span.small.muted', {}, lookText(x.labels), ' · ', t('{n} countries', { n: x.countries })),
      h('span.small.sug-why', {}, reasons(x.reasons)))))));
  }).catch((err) => box.replaceChildren(h('p.error', {}, err.message)));
  return box;
}

// --- Merge an OTHER sign ------------------------------------------------------------------------

/** Every place of a sign holding national signs: its designs, then its related signs. */
function places(sign) {
  const data = sign.data;
  return [
    ...orderOf(sign).map((i) => ({ loc: `d${i}`, c: data.officialSign.designs[i], label: t('Design {n}', { n: designNo(sign, i) }) })),
    ...(data.relatedSigns ?? []).map((c, i) => ({ loc: `r${i}`, c, label: `${t('Related sign')} · ${displayName(c.name) || c.reference}` })),
  ].filter((p) => Object.keys(p.c.jurisdictions ?? {}).length);
}

export async function openMergeDialog(sign, { imageOf }) {
  const ref = sign.data.reference;
  const letter = sign.data.category.split('-').at(-1);
  const comment = h('input', { type: 'text', maxlength: 500, placeholder: t('Summary of your change (optional)') });
  const body = h('div.merge-body');
  const picker = signPicker({ value: /^[A-H]$/.test(letter) ? `VIENNA:${letter}-` : '', exclude: ref, onPick: () => show() });
  const search = picker.input;

  const show = async () => {
    const into = search.value.trim();
    if (!into || into === ref || into.endsWith('-')) return;
    let target;
    try { target = await get(signPath(into)); } catch (err) { body.replaceChildren(h('p.error', {}, err.message)); return; }
    if (target.deleted) { body.replaceChildren(h('p.error', {}, t('This sign has been deleted. Moderators can restore it.'))); return; }
    const designs = target.data.officialSign.designs;
    const official = target.vienna_images ?? [];
    const designImage = (d, i) => official.find((im) => im.designs.includes(i))?.url ?? imageOf(d.jurisdictions, target.images);
    const optionLabel = (d, i) => `${t('Design {n}', { n: designNo(target, i) })} — ${lookText(d)}${isUnofficial(target, i) ? ` (${t('unofficial')})` : ''}`;
    const options = (look) => [
      h('option', { value: '' }, t('Leave it here')),
      orderOf(target).map((i) => h('option', { value: String(i) }, optionLabel(designs[i], i))),
      h('option', { value: 'new' }, t('New unofficial design ({look})', { look })),
    ];
    const rows = [];
    const groups = places(sign).map((p) => {
      const look = lookText(p.c);
      const match = designs.findIndex((d) => sameLook(d, p.c));
      const initial = match >= 0 ? String(match) : 'new';
      const all = h('select', {}, options(look));
      all.value = initial;
      const mine = Object.entries(p.c.jurisdictions).sort((a, b) => pretty(a[0]).localeCompare(pretty(b[0]))).map(([jur, data]) => {
        const sel = h('select', {}, options(look));
        sel.value = initial;
        rows.push({ loc: p.loc, jur, sel });
        return h('tr', {},
          h('td', {}, flag(data.countryCode), ' ', pretty(jur)),
          h('td', {}, h('code', {}, mainCode(data) || '—')),
          h('td', {}, sel));
      });
      all.addEventListener('change', () => rows.filter((r) => r.loc === p.loc).forEach((r) => { r.sel.value = all.value; }));
      const img = imageOf(p.c.jurisdictions, sign.images);
      return h('section.merge-group', {},
        h('div.merge-head', {},
          img ? h('img', { src: img, alt: '' }) : null,
          h('div', {}, h('strong', {}, p.label), h('div.small.muted', {}, look)),
          h('label.small', {}, t('All of them'), ' ', all)),
        h('table.compact', {}, h('tbody', {}, mine)));
    });
    const submit = async () => {
      const assignments = rows.filter((r) => r.sel.value !== '').map((r) => ({ loc: r.loc, jur: r.jur, design: r.sel.value === 'new' ? 'new' : Number(r.sel.value) }));
      if (!assignments.length) { toast(t('Choose a design for at least one national sign.'), 'error'); return; }
      const leaves = assignments.length === rows.length;
      const ask = leaves
        ? t('Move the {n} national signs to {into}? {ref} will then be empty and deleted (it can be restored from its history).', { n: assignments.length, into, ref })
        : t('Move {n} of the {m} national signs to {into}?', { n: assignments.length, m: rows.length, into });
      if (!(await confirmDialog(ask))) return;
      try {
        const r = await post(`${signPath(ref)}/merge`, { version: sign.version, into, into_version: target.version, assignments, comment: comment.value });
        toast(r.deleted ? t('Merged: {ref} is deleted.', { ref }) : t('{n} national sign(s) moved.', { n: r.moved }));
        close();
        navigate(signHref(r.deleted ? r.reference : r.from ?? ref)); // stay unless emptied; OTHER numbers may have changed
      } catch (err) { toast(err.message, 'error'); }
    };
    body.replaceChildren(
      h('p', {}, h('a', { href: signHref(into) }, h('code.ref', {}, into)), ' — ', displayName(target.data.name)),
      h('div.loc-grid', {}, orderOf(target).map((i) => {
        const d = designs[i];
        return h('div.loc-card', {},
          designImage(d, i) ? h('img', { src: designImage(d, i), alt: '' }) : null,
          h('span.loc-label', {}, t('Design {n}', { n: designNo(target, i) }), isUnofficial(target, i) ? h('span.badge.warn', {}, t('unofficial')) : null),
          h('span.loc-props', {}, lookText(d)),
          h('span.loc-count', {}, t('{n} countries', { n: Object.keys(d.jurisdictions ?? {}).length })));
      })),
      h('h4', {}, t('Where each national sign goes')),
      ...groups,
      h('div.row.end.modal-foot', {}, comment, h('button.btn.primary', { type: 'button', onclick: submit }, t('Merge'))));
  };
  const { close } = modal('dialog.wide', t('Merge {ref} into another sign', { ref }),
    h('p.muted', {}, t('Choose the sign it is, then the design each country’s national sign belongs to. Codes, texts and panels move with them.')),
    picker.el,
    body);
}

// --- Edit a design --------------------------------------------------------------------------------

/** The look fields, filled with `initial`: {grid, labels()}; labels() is null (and says why) without a
 *  shape and a background colour. */
export function lookForm(voc, initial = {}) {
  const selects = Object.fromEntries(LABELS.map((k) => {
    const values = k === 'band' ? voc.band : k === 'prohibition_bar' ? voc.prohibition_bar : k === 'bar_continuity' ? voc.bar_continuity : k === 'shape' ? voc.shape : voc.color;
    const sel = h('select', { name: k }, (values ?? []).map((v) => h('option', { value: v ?? '' }, v === null || v === undefined ? '—' : lookWord(v))));
    sel.value = initial[k] ?? (k === 'band' ? 'none' : '');
    return [k, sel];
  }));
  return {
    grid: h('div.design-form', {}, LABELS.map((k) => h('label', {}, h('span.small', {}, t(LABEL_NAMES[k] ?? k)), selects[k]))),
    labels: () => {
      const labels = Object.fromEntries(LABELS.map((k) => [k, selects[k].value || null]));
      if (labels.shape && labels.background_color) return labels;
      toast(t('Give at least the shape and the background colour.'), 'error');
      return null;
    },
  };
}

/** Change the look of design i, whether it is mirrored and its notes. */
export function openEditDesignDialog(sign, i, voc) {
  const ref = sign.data.reference;
  const d = sign.data.officialSign.designs[i];
  const selects = Object.fromEntries(LABELS.map((k) => {
    const values = k === 'band' ? voc.band : k === 'prohibition_bar' ? voc.prohibition_bar : k === 'bar_continuity' ? voc.bar_continuity : k === 'shape' ? voc.shape : voc.color;
    const sel = h('select', { name: k }, (values ?? []).map((v) => h('option', { value: v ?? '' }, v === null || v === undefined ? '—' : lookWord(v))));
    sel.value = d[k] ?? (k === 'band' ? 'none' : '');
    return [k, sel];
  }));
  const mirrored = h('input', { type: 'checkbox', checked: Boolean(d.mirrored) });
  const notes = h('textarea', { rows: 3, maxlength: 6000, placeholder: t('One note per line') }, (d.notes ?? []).join('\n'));
  const comment = h('input', { type: 'text', maxlength: 500, placeholder: t('Summary of your change (optional)') });
  const submit = async () => {
    const labels = Object.fromEntries(LABELS.map((k) => [k, selects[k].value || null]));
    if (!labels.shape || !labels.background_color) { toast(t('Give at least the shape and the background colour.'), 'error'); return; }
    try {
      await patch(`${signPath(ref)}/designs/${i}`, {
        version: sign.version, labels, mirrored: mirrored.checked,
        notes: notes.value.split('\n').map((n) => n.trim()).filter(Boolean), comment: comment.value,
      });
      toast(t('Saved'));
      close();
      navigate(`${signHref(ref)}?tab=d${i}`);
    } catch (err) { toast(err.message, 'error'); }
  };
  const { close } = modal('dialog.wide', t('Edit design {n}', { n: designNo(sign, i) }),
    ref.startsWith('VIENNA') && !isUnofficial(sign, i) ? h('p.banner', {}, t('The Convention draws this design: its official model is found by its look. Change it only to correct a mistake.')) : null,
    h('h4', {}, t('Look')),
    h('div.design-form', {}, LABELS.map((k) => h('label', {}, h('span.small', {}, t(LABEL_NAMES[k] ?? k)), selects[k]))),
    h('label.row', {}, mirrored, ' ', t('mirrored')),
    h('label.stack', {}, h('span.small', {}, t('Notes')), notes),
    h('div.row.end.modal-foot', {}, comment, h('button.btn.primary', { type: 'button', onclick: submit }, t('Save'))));
}

// --- Merge a design into another one of the same sign ----------------------------------------------

/** Merge design i into another design, of this sign or of another one: its countries join it, then it is
 *  removed from this sign (an OTHER sign left without any country is deleted, restorable). */
export function openMergeDesignDialog(sign, i, { imageOf }) {
  const ref = sign.data.reference;
  const designs = sign.data.officialSign.designs;
  const units = Object.entries(designs[i].jurisdictions ?? {});
  const left = designs.reduce((n, x, k) => n + (k === i ? 0 : Object.keys(x.jurisdictions ?? {}).length), 0)
    + (sign.data.relatedSigns ?? []).reduce((n, x) => n + Object.keys(x.jurisdictions ?? {}).length, 0);
  const emptied = ref.startsWith('OTHER:') && left === 0;
  let target = sign; // the sign whose designs are shown
  let chosen = null;
  const cards = h('div.loc-grid');
  const showCards = () => {
    const tRef = target.data.reference;
    const tDesigns = target.data.officialSign.designs;
    const official = target.vienna_images ?? [];
    const imageFor = (d, k) => official.find((im) => im.designs.includes(k))?.url ?? imageOf(d.jurisdictions, target.images);
    const own = tRef === ref;
    chosen = null;
    cards.replaceChildren(...orderOf(target).map((k) => [tDesigns[k], k]).map(([d, k]) => (own && k === i ? null : h('button.loc-card', {
      type: 'button', dataset: { design: k },
      onclick: (e) => {
        chosen = k;
        cards.querySelectorAll('.loc-card').forEach((b) => b.classList.toggle('current', b === e.currentTarget));
      },
    },
    imageFor(d, k) ? h('img', { src: imageFor(d, k), alt: '' }) : null,
    h('span.loc-label', {}, t('Design {n}', { n: designNo(target, k) }), isUnofficial(target, k) ? h('span.badge.warn', {}, t('unofficial')) : null),
    h('span.loc-props', {}, lookText(d)),
    h('span.loc-count', {}, t('{n} countries', { n: Object.keys(d.jurisdictions ?? {}).length }))))).filter(Boolean));
    if (!cards.children.length) cards.append(h('p.muted', {}, t('This sign has no other design.')));
    const same = tDesigns.findIndex((d, k) => !(own && k === i) && sameLook(d, designs[i]));
    if (same >= 0) { chosen = same; cards.querySelector(`[data-design="${same}"]`)?.classList.add('current'); }
  };
  // the sign: this one by default, or any other
  const picker = signPicker({ value: ref, onPick: () => pick() });
  const search = picker.input;
  const signLine = h('p.small');
  const pick = async () => {
    const r = search.value.trim();
    if (!r) return;
    try {
      const s = r === ref ? sign : await get(signPath(r));
      if (s.deleted) { toast(t('This sign has been deleted. Moderators can restore it.'), 'error'); return; }
      target = s;
    } catch (err) { toast(err.message, 'error'); return; }
    signLine.replaceChildren(h('a', { href: signHref(target.data.reference) }, h('code.ref', {}, target.data.reference)), ' — ', displayName(target.data.name),
      target.data.reference === ref ? ` (${t('this sign')})` : '');
    showCards();
  };
  const comment = h('input', { type: 'text', maxlength: 500, placeholder: t('Summary of your change (optional)') });
  const submit = async () => {
    if (chosen === null) { toast(t('Choose the design to merge into.'), 'error'); return; }
    const tRef = target.data.reference;
    const own = tRef === ref;
    const into = own ? t('design {m}', { m: designNo(target, chosen) }) : `${tRef} · ${t('design {m}', { m: designNo(target, chosen) })}`;
    const ask = t('Merge design {n} into {into}? Its {k} national sign(s) join it, then design {n} is removed from {ref}.', { n: designNo(sign, i), into, k: units.length, ref })
      + (!own && emptied ? ` ${t('{ref} will then be empty and deleted (it can be restored from its history).', { ref })}` : '');
    if (!(await confirmDialog(ask))) return;
    try {
      const r = own
        ? await post(`${signPath(ref)}/designs/${i}/merge`, { version: sign.version, into: chosen, comment: comment.value })
        : await post(`${signPath(ref)}/designs/${i}/move`, { version: sign.version, to: tRef, to_version: target.version, into: chosen, comment: comment.value });
      toast(t('Designs merged.'));
      close();
      // into another sign: stay on this one, unless it is now empty (deleted)
      navigate(own || r.deleted ? `${signHref(r.reference)}?tab=${r.loc}` : signHref(r.from ?? ref));
    } catch (err) { toast(err.message, 'error'); }
  };
  const proposed = suggestions(ref, i, {
    onChoose: async (r, k) => {
      search.value = r;
      await pick();
      if (target.data.reference !== r) return;
      chosen = k;
      cards.querySelectorAll('.loc-card').forEach((b) => b.classList.toggle('current', b.dataset.design === String(k)));
    },
  });
  const { close } = modal('dialog.wide', t('Merge design {n} into another design', { n: designNo(sign, i) }),
    h('p', {}, lookText(designs[i])),
    h('p.muted', {}, units.length
      ? t('Its {n} national sign(s) join the chosen design; a country already there keeps one national sign with everything of both.', { n: units.length })
      : t('No country uses this design.')),
    h('h4', {}, t('Closest designs')),
    proposed,
    h('h4', {}, t('Sign')),
    picker.el,
    signLine,
    h('h4', {}, t('Design')),
    cards,
    h('div.row.end.modal-foot', {}, comment, h('button.btn.primary', { type: 'button', onclick: submit }, t('Merge'))));
  pick();
}

// --- Move a design to another sign or category -----------------------------------------------------

/** Move design i, with all its national signs, to another sign (as a new design or into one of its designs)
 *  or to a new sign outside the Convention in a chosen category. */
export function openMoveDesignDialog(sign, i, voc, { imageOf }) {
  const ref = sign.data.reference;
  const designs = sign.data.officialSign.designs;
  const d = designs[i];
  const units = Object.keys(d.jurisdictions ?? {}).length;
  const left = designs.reduce((n, x, k) => n + (k === i ? 0 : Object.keys(x.jurisdictions ?? {}).length), 0)
    + (sign.data.relatedSigns ?? []).reduce((n, x) => n + Object.keys(x.jurisdictions ?? {}).length, 0);
  const emptied = ref.startsWith('OTHER:') && left === 0;
  const radio = (value, checked) => h('input', { type: 'radio', name: 'pmx-move-design', value, checked });
  const toSign = radio('sign', true);
  const toNew = radio('new', false);
  const comment = h('input', { type: 'text', maxlength: 500, placeholder: t('Summary of your change (optional)') });

  // an existing sign: search it, then choose the design its national signs join
  const picker = signPicker({ exclude: ref, onPick: () => { toSign.checked = true; showTarget(); } });
  const search = picker.input;
  const targetBox = h('div');
  let target = null;
  let into = 'new';
  const showTarget = async () => {
    const r = search.value.trim();
    target = null;
    if (!r || r === ref) { targetBox.replaceChildren(); return; }
    try { target = await get(signPath(r)); } catch (err) { targetBox.replaceChildren(h('p.error', {}, err.message)); return; }
    if (target.deleted) { target = null; targetBox.replaceChildren(h('p.error', {}, t('This sign has been deleted. Moderators can restore it.'))); return; }
    const tDesigns = target.data.officialSign.designs;
    const official = target.vienna_images ?? [];
    const same = tDesigns.findIndex((x) => sameLook(x, d));
    into = same >= 0 ? same : 'new';
    const card = (value, children) => h('button.loc-card', {
      type: 'button', dataset: { into: String(value) },
      class: String(value) === String(into) ? 'current' : '',
      onclick: (e) => {
        into = value;
        targetBox.querySelectorAll('.loc-card').forEach((b) => b.classList.toggle('current', b === e.currentTarget));
      },
    }, children);
    targetBox.replaceChildren(
      h('p', {}, h('a', { href: signHref(r) }, h('code.ref', {}, r)), ' — ', displayName(target.data.name)),
      h('h4', {}, t('Where its national signs go')),
      h('div.loc-grid', {},
        card('new', [h('span.loc-label', {}, t('As a new design')), h('span.loc-props', {}, lookText(d))]),
        orderOf(target).map((k) => {
          const x = tDesigns[k];
          const img = official.find((im) => im.designs.includes(k))?.url ?? imageOf(x.jurisdictions, target.images);
          return card(k, [img ? h('img', { src: img, alt: '' }) : null,
            h('span.loc-label', {}, t('Into design {n}', { n: designNo(target, k) })),
            h('span.loc-props', {}, lookText(x)),
            h('span.loc-count', {}, t('{n} countries', { n: Object.keys(x.jurisdictions ?? {}).length }))]);
        })));
  };

  // a new sign outside the Convention
  const letter = sign.data.category.split('-').at(-1);
  const category = h('select', {}, Object.entries(voc.categoryNames ?? {}).map(([k, name]) => h('option', { value: k }, `${k} — ${t(name)}`)));
  if (letter in (voc.categoryNames ?? {})) category.value = letter;
  const name = h('input', { type: 'text', maxlength: 300, value: sign.data.name?.en ?? '', placeholder: t('Name (English)') });
  for (const el of [search, category, name]) el.addEventListener('focus', () => { (el === search ? toSign : toNew).checked = true; });

  const submit = async () => {
    const body = { version: sign.version, comment: comment.value };
    let where;
    if (toNew.checked) {
      Object.assign(body, { to: { category: category.value }, name: name.value });
      where = t('a new sign of category {c}', { c: category.value });
    } else {
      if (!target) { toast(t('Choose the sign to move the design to.'), 'error'); return; }
      Object.assign(body, { to: target.data.reference, to_version: target.version, into });
      where = target.data.reference;
    }
    const ask = t('Move design {n} and its {k} national sign(s) to {where}?', { n: designNo(sign, i), k: units, where })
      + (emptied ? ` ${t('{ref} will then be empty and deleted (it can be restored from its history).', { ref })}` : '');
    if (!(await confirmDialog(ask))) return;
    try {
      const r = await post(`${signPath(ref)}/designs/${i}/move`, body);
      toast(t('Design moved.'));
      close();
      // stay on this sign (its OTHER number may have changed), unless it is now empty (deleted)
      navigate(r.deleted ? `${signHref(r.reference)}?tab=${r.loc}` : signHref(r.from ?? ref));
    } catch (err) { toast(err.message, 'error'); }
  };
  const { close } = modal('dialog.wide', t('Move design {n} to another sign', { n: designNo(sign, i) }),
    h('p', {}, lookText(d), ' · ', t('{n} national sign(s)', { n: units })),
    h('p.muted', {}, t('Every national sign of the design goes with it: codes, texts, panels and parameters. A country already in the design it joins keeps one national sign with everything of both.')),
    h('div.stack', {},
      h('label.row', {}, toSign, ' ', t('To an existing sign')),
      suggestions(ref, i, {
        skipOwn: true,
        onChoose: async (r, k) => {
          search.value = r;
          toSign.checked = true;
          await showTarget();
          if (target?.data.reference !== r) return;
          into = k;
          targetBox.querySelectorAll('.loc-card').forEach((b) => b.classList.toggle('current', b.dataset.into === String(k)));
        },
      }),
      picker.el,
      targetBox,
      h('label.row', {}, toNew, ' ', t('To a new sign outside the Convention')),
      h('div.row', {}, category, name)),
    h('div.row.end.modal-foot', {}, comment, h('button.btn.primary', { type: 'button', onclick: submit }, t('Move the design'))));
}

// --- Delete a design ------------------------------------------------------------------------------

/** Remove design i of a sign: its national signs move to another design / related sign, or go with it. */
export function openDeleteDesignDialog(sign, i) {
  const ref = sign.data.reference;
  const designs = sign.data.officialSign.designs;
  const units = Object.entries(designs[i].jurisdictions ?? {});
  const targets = [
    ...orderOf(sign).filter((k) => k !== i).map((k) => ({ loc: `d${k}`, label: `${t('Design {n}', { n: designNo(sign, k) })} — ${lookText(designs[k])}`, d: designs[k] })),
    ...(sign.data.relatedSigns ?? []).map((r, k) => ({ loc: `r${k}`, label: `${t('Related sign')} · ${displayName(r.name) || r.reference}` })),
  ];
  const same = targets.find((x) => x.d && sameLook(x.d, designs[i]));
  const to = h('select', {}, targets.map((x) => h('option', { value: x.loc }, x.label)));
  if (same) to.value = same.loc;
  const choice = (value, label, checked) => h('label.row', {}, h('input', { type: 'radio', name: 'pmx-del-design', value, checked }), ' ', label);
  const moveRadio = choice('move', t('Move them to'), Boolean(targets.length));
  const deleteRadio = choice('delete', t('Delete them with the design'), !targets.length);
  if (!targets.length) moveRadio.querySelector('input').disabled = true;
  to.addEventListener('focus', () => { moveRadio.querySelector('input').checked = true; });
  const comment = h('input', { type: 'text', maxlength: 500, placeholder: t('Summary of your change (optional)') });
  const submit = async () => {
    const national = deleteRadio.querySelector('input').checked ? 'delete' : 'move';
    if (units.length && national === 'delete'
      && !(await confirmDialog(t('Delete design {n} and its {m} national sign(s)?', { n: designNo(sign, i), m: units.length })))) return;
    try {
      const r = await del(`${signPath(ref)}/designs/${i}`, { version: sign.version, national, to: to.value, comment: comment.value });
      toast(t('Design deleted.'));
      close();
      // where the national signs went, counted after the removal
      const dest = units.length && national === 'move' ? to.value : null;
      const tab = dest?.startsWith('d') && Number(dest.slice(1)) > i ? `d${Number(dest.slice(1)) - 1}` : dest;
      navigate(`${signHref(r.reference)}${tab ? `?tab=${tab}` : ''}`);
    } catch (err) { toast(err.message, 'error'); }
  };
  const { close } = modal('dialog', t('Delete design {n}', { n: designNo(sign, i) }),
    h('p', {}, lookText(designs[i])),
    units.length
      ? [h('p', {}, t('This design holds {n} national sign(s): {list}', { n: units.length, list: units.map(([k]) => pretty(k)).join(', ') })),
        h('div.stack', {}, h('div.row', {}, moveRadio, to), deleteRadio)]
      : h('p.muted', {}, t('No country uses this design.')),
    h('div.row.end.modal-foot', {}, comment, h('button.btn.danger', { type: 'button', onclick: submit }, t('Delete the design'))));
}

// --- Gather near-identical OTHER signs ---------------------------------------------------------------

const otherNumber = (r) => Number(/(\d+)$/.exec(r)?.[1] ?? Infinity);

/** The signs of the same category that look like the same sign as this one (same look, no country in both,
 *  same meaning): tick them, and they all join the Convention sign among them, else the OTHER sign with the
 *  lowest number. */
export function openGatherDialog(sign, items, { propose = false } = {}) {
  const ref = sign.data.reference;
  const SD = 'OTHER-SD';
  const categoryOf = new Map([[ref, sign.data.category], ...items.map((x) => [x.reference, x.category])]);
  const letter = (c) => c.split('-').at(-1);
  const convention = (r) => r.startsWith('VIENNA:');
  const picked = new Set(items.filter((x) => x.score >= 90 && x.look >= 100).map((x) => x.reference));
  const target = h('p.banner');
  let blocked = false;
  // as the server does: the Convention sign keeps everything, else the classified sign with the lowest number
  // (an unclassified one only if all are)
  const showTarget = () => {
    const all = [ref, ...picked];
    const classified = [...new Set(all.map((r) => categoryOf.get(r)).filter((c) => c !== SD).map(letter))];
    const conventions = all.filter(convention);
    blocked = classified.length > 1 || conventions.length > 1;
    const rank = (r) => (convention(r) ? 0 : categoryOf.get(r) === SD ? 2 : 1);
    const into = [...all].sort((a, b) => rank(a) - rank(b) || otherNumber(a) - otherNumber(b))[0];
    target.classList.toggle('warn', blocked);
    target.replaceChildren(!picked.size ? t('Tick the signs that are the same as this one.')
      : conventions.length > 1 ? t('Tick one Convention sign at most: the others join it.')
      : blocked ? t('The ticked signs are in different categories ({list}): keep the ones of one category.', { list: classified.join(', ') })
      : propose ? t('Your proposal: the {n} signs go to a moderator, who confirms or refuses it.', { n: all.length })
      : [convention(into)
        ? t('The {n} signs join {into}, the Convention sign: their national signs go into its design with the same look; the others are deleted (they can be restored from their history).', { n: all.length, into })
        : t('The {n} signs join {into}, the one with the lowest number; the others are deleted (they can be restored from their history).', { n: all.length, into }),
        all.some((r) => categoryOf.get(r) === SD) && categoryOf.get(into) !== SD ? ` ${t('The unclassified signs are thus classified in {c}.', { c: letter(categoryOf.get(into)) })}` : ''].join(''));
  };
  const cards = items.map((x) => {
    const box = h('input', { type: 'checkbox', checked: picked.has(x.reference) });
    box.addEventListener('change', () => { if (box.checked) picked.add(x.reference); else picked.delete(x.reference); showTarget(); });
    return h('label.gather-card', {},
      box,
      x.image ? h('img', { src: x.image, alt: '', loading: 'lazy' }) : h('span.noimg', {}, '—'),
      h('span.sug-text', {},
        h('span', {}, h('a', { href: signHref(x.reference), target: '_blank' }, h('code.ref', {}, x.reference)), ' · ', t('{n} countries', { n: x.countries }),
          convention(x.reference) ? h('span.badge.ok', {}, t('Vienna Convention'))
            : letter(x.category) !== letter(sign.data.category) ? h('span.badge', {}, x.category === SD ? t('unclassified') : t('category {c}', { c: letter(x.category) })) : null),
        h('span.sug-name', {}, displayName(x.name)),
        h('span.small.muted', {}, lookText(x.labels)),
        h('span.small.sug-why', {}, x.score >= 100 ? t('same meaning') : t('meaning {p} % alike', { p: x.score }), ': « ', x.text, ' »',
          x.look < 100 ? ` · ${t('look {p} % alike', { p: x.look })}` : '')));
  });
  const comment = h('input', { type: 'text', maxlength: 500, placeholder: t('Summary of your change (optional)') });
  const submit = async () => {
    if (!picked.size || blocked) { toast(target.textContent, 'error'); return; }
    if (propose) {
      try {
        await post('/api/v1/gather-proposals', { signs: [ref, ...picked], comment: comment.value });
        toast(t('Sent to a moderator, who will confirm or refuse it.'));
        close();
      } catch (err) { toast(err.message, 'error'); }
      return;
    }
    if (!(await confirmDialog(target.textContent))) return;
    try {
      const r = await post(`${signPath(ref)}/gather`, { version: sign.version, signs: [...picked], comment: comment.value });
      toast(t('{n} sign(s) gathered into {ref}.', { n: r.gathered.length, ref: r.reference }));
      close();
      navigate(signHref(r.reference));
    } catch (err) { toast(err.message, 'error'); }
  };
  showTarget();
  const { close } = modal('dialog.wide', propose ? t('Propose a gathering') : t('Near-identical signs'),
    h('p.muted', {}, t('Signs of the same category with the same look, no country in common and the same meaning (name or description of their national signs). Check them before gathering.'),
      ' ', t('Unclassified signs (SD) are compared with every category.'),
      convention(ref) ? ` ${t('These signs outside the Convention are most likely this Convention sign: gathered, their national signs join it.')}` : ''),
    h('p.small', {}, t('This sign'), ': ', h('code.ref', {}, ref), ' — ', displayName(sign.data.name)),
    h('div.gather-list', {}, cards),
    target,
    h('div.row.end.modal-foot', {}, comment, h('button.btn.primary', { type: 'button', onclick: submit }, propose ? t('Send the proposal') : t('Gather'))));
}

// --- Graft the OTHER signs into this sign ------------------------------------------------------------

/** The analysis of the OTHER signs that are likely to belong in this sign (moderators): each is ticked or not,
 *  and each of its places goes to a design of this sign, a new design, or stays. */
export function openGraftDialog(sign, items, { merges = [], additions = [] } = {}) {
  const ref = sign.data.reference;
  const designs = sign.data.officialSign?.designs ?? [];
  const picked = new Map(); // reference -> [{loc, nationals, sel}]
  const boxes = new Map();
  const summary = h('p.banner');
  const optionLabel = (i) => `${t('Design {n}', { n: designNo(sign, i) })} — ${lookText(designs[i])}${isUnofficial(sign, i) ? ` (${t('unofficial')})` : ''}`;
  const options = (labels) => [
    orderOf(sign).map((i) => h('option', { value: String(i) }, optionLabel(i))),
    h('option', { value: 'new' }, t('New design ({look})', { look: lookText(labels) })),
    h('option', { value: '' }, t('Leave it there')),
  ];
  const refresh = () => {
    const chosen = items.filter((x) => boxes.get(x.reference).checked);
    const fresh = chosen.reduce((n, x) => n + new Set(picked.get(x.reference).filter((r) => r.sel.value === 'new').map((r) => r.loc)).size, 0);
    summary.textContent = chosen.length
      ? t('{n} sign(s) will join {ref}{extra}.', { n: chosen.length, ref, extra: fresh ? ` ${t('({m} new design(s) are created)', { m: fresh })}` : '' })
      : t('Tick the signs to graft into this sign.');
  };
  const card = (x) => {
    const box = h('input', { type: 'checkbox', checked: x.grade === 'sure' });
    boxes.set(x.reference, box);
    box.addEventListener('change', refresh);
    const rows = x.places.map((p) => {
      const sel = h('select', {}, options(p.labels));
      sel.value = p.target.design === 'new' ? 'new' : String(p.target.design);
      sel.addEventListener('change', refresh);
      return { loc: p.loc, nationals: p.nationals, sel };
    });
    picked.set(x.reference, rows);
    return h('div.gather-card.graft-card', {},
      box,
      x.image ? h('img', { src: x.image, alt: '', loading: 'lazy' }) : h('span.noimg', {}, '—'),
      h('span.sug-text', {},
        h('span', {}, h('a', { href: signHref(x.reference), target: '_blank' }, h('code.ref', {}, x.reference)), ' · ', t('{n} countries', { n: x.countries }),
          x.category === 'OTHER-SD' ? h('span.badge', {}, t('unclassified')) : null),
        h('span.sug-name', {}, displayName(x.name)),
        h('span.small.sug-why', {}, x.score >= 100 ? t('same meaning') : t('meaning {p} % alike', { p: x.score }), ': « ', x.text, ' »', x.by === 'vectors' ? h('span.badge', { title: t('Found by a language model: it understands other words and languages, but not left from right or with from without. Check it.') }, t('language model')) : null),
        x.places.map((p, k) => h('span.graft-place', {},
          p.image ? h('img', { src: p.image, alt: '', loading: 'lazy' }) : null,
          h('span.small', {}, p.nationals.map((n) => n.code ?? n.jur).join(', '), ' · ', lookText(p.labels),
            p.target.kind === 'same' ? h('span.badge.ok', {}, t('same look')) : p.target.kind === 'close' ? h('span.badge', {}, t('close look ({p} %)', { p: p.target.look })) : h('span.badge.warn', {}, t('no such design'))),
          rows[k].sel))));
  };
  const sections = [['sure', t('Same sign')], ['likely', t('Likely the same sign')], ['check', t('To check: the meaning only looks alike')]]
    .map(([grade, title]) => {
      const list = items.filter((x) => x.grade === grade);
      return list.length ? h('section', {}, h('h3', {}, `${title} (${list.length})`), h('div.gather-list.graft-list', {}, list.map(card))) : null;
    });
  const comment = h('input', { type: 'text', maxlength: 500, placeholder: t('Summary of your change (optional)') });
  // one change of design at a time: the sign changes (its version), so the dialog closes and the page reloads
  const act = (run, done) => async () => {
    try { await run(); toast(done); close(); navigate(signHref(ref)); } catch (err) { toast(err.message, 'error'); }
  };
  const designCard = (d) => h('span.graft-design', {},
    d.image ? h('img', { src: d.image, alt: '', loading: 'lazy' }) : h('span.noimg', {}, '—'),
    h('span.small', {}, h('strong', {}, t('Design {n}', { n: d.number })), ' · ', t('{n} countries', { n: d.countries }), h('br'), lookText(d.labels)));
  const mergeSection = merges.length ? h('section', {}, h('h3', {}, `${t('Designs to merge')} (${merges.length})`),
    h('p.small.muted', {}, t('Two designs of this sign that look like the same one, or share a national code. The first joins the second; its countries go with it.')),
    merges.map((m) => h('div.gather-card.graft-card', {},
      designCard(m.designs[0]), h('span', {}, '→'), designCard(m.designs[1]),
      h('span.small.muted', {}, m.shared_codes.length ? t('shared codes: {c}', { c: m.shared_codes.join(', ') }) : t('look {p} % alike', { p: m.look })),
      h('button.btn', { type: 'button', onclick: act(() => post(`${signPath(ref)}/designs/${m.from}/merge`, { version: sign.version, into: m.into, comment: comment.value }), t('Designs merged.')) },
        t('Merge design {a} into design {b}', { a: m.designs[0].number, b: m.designs[1].number }))))) : null;
  const addSection = additions.length ? h('section', {}, h('h3', {}, `${t('Designs to add')} (${additions.length})`),
    h('p.small.muted', {}, t('Looks that other signs of this category use and this sign does not have yet.')),
    additions.map((a) => h('div.gather-card.graft-card', {},
      a.image ? h('img', { src: a.image, alt: '', loading: 'lazy' }) : h('span.noimg', {}, '—'),
      h('span.small', {}, lookText(a.labels), h('br'), t('used by {n} sign(s): {list}', { n: a.count, list: a.signs.join(', ') })),
      h('button.btn', { type: 'button', onclick: act(() => post(`${signPath(ref)}/designs`, { version: sign.version, labels: a.labels, comment: comment.value }), t('Design added.')) }, t('Add this design'))))) : null;
  const submit = async () => {
    const chosen = items.filter((x) => boxes.get(x.reference).checked).map((x) => ({
      from: x.reference, version: x.version,
      assignments: picked.get(x.reference).filter((r) => r.sel.value !== '')
        .flatMap((r) => r.nationals.map((n) => ({ loc: r.loc, jur: n.jur, design: r.sel.value === 'new' ? 'new' : Number(r.sel.value) }))),
    })).filter((x) => x.assignments.length);
    if (!chosen.length) { toast(t('Tick the signs to graft into this sign.'), 'error'); return; }
    if (!(await confirmDialog(`${summary.textContent} ${t('A sign left without any country is deleted (it can be restored from its history).')}`))) return;
    try {
      const r = await post(`${signPath(ref)}/graft`, { version: sign.version, items: chosen, comment: comment.value });
      toast(t('{n} national sign(s) grafted into {ref}.', { n: r.moved, ref: r.reference }));
      close();
      navigate(signHref(r.reference));
    } catch (err) { toast(err.message, 'error'); }
  };
  const { close } = modal('dialog.wide', t('Analyse the OTHER signs'),
    h('p.muted', {}, t('Signs outside the Convention that look like this one: the same meaning, no country in both. Each national sign goes to the design you choose, or to a new design; check the ones marked "to check".')),
    h('p.small', {}, t('This sign'), ': ', h('code.ref', {}, ref), ' — ', displayName(sign.data.name)),
    items.length ? sections : h('p.muted', {}, t('No sign to graft was found: nothing outside the Convention has the same meaning and no country in common.')),
    summary, mergeSection, addSection,
    h('div.row.end.modal-foot', {}, comment, items.length ? h('button.btn.primary', { type: 'button', onclick: submit }, t('Graft the ticked signs')) : null));
  refresh();
}

// --- Empty designs -----------------------------------------------------------------------------------

/** Indexes of the designs of a sign no country uses and the Convention does not draw: the ones to propose for
 *  removal. */
export const emptyDesigns = (sign) => (sign.data.officialSign?.designs ?? [])
  .map((d, i) => i)
  .filter((i) => !Object.keys(sign.data.officialSign.designs[i].jurisdictions ?? {}).length && (!sign.data.reference.startsWith('VIENNA') || isUnofficial(sign, i)));

/** Propose the removal of the designs no country uses (moderators): tick, delete. */
export function openEmptyDesignsDialog(sign) {
  const ref = sign.data.reference;
  const designs = sign.data.officialSign.designs;
  const list = emptyDesigns(sign);
  const boxes = list.map(() => h('input', { type: 'checkbox', checked: true }));
  const comment = h('input', { type: 'text', maxlength: 500, placeholder: t('Summary of your change (optional)') });
  const submit = async () => {
    const chosen = list.filter((_, k) => boxes[k].checked).sort((a, b) => b - a); // from the last: the others keep their index
    if (!chosen.length) { toast(t('Tick the designs to remove.'), 'error'); return; }
    if (!(await confirmDialog(t('Remove {n} empty design(s)? They can be restored from the history of the sign.', { n: chosen.length })))) return;
    try {
      let version = sign.version;
      for (const i of chosen) version = (await del(`${signPath(ref)}/designs/${i}`, { version, comment: comment.value })).version;
      toast(t('{n} design(s) removed.', { n: chosen.length }));
      close();
      navigate(signHref(ref));
    } catch (err) { toast(err.message, 'error'); }
  };
  const { close } = modal('dialog', t('Empty designs'),
    h('p.muted', {}, t('Designs no country uses and the Convention does not draw. Removing them leaves the other designs as they are.')),
    h('div.gather-list.graft-list', {}, list.map((i, k) => h('label.gather-card', {}, boxes[k],
      h('span.sug-text', {}, h('strong', {}, t('Design {n}', { n: designNo(sign, i) })), h('span.small.muted', {}, lookText(designs[i])))))),
    h('div.row.end.modal-foot', {}, comment, h('button.btn.primary', { type: 'button', onclick: submit }, t('Remove the ticked designs'))));
}

// --- Reorganise the national signs of the category -----------------------------------------------------

/** Reorganise (moderators): the national signs filed in a design of another look than their picture shows (this
 *  sign, or every sign of its category), each to the design of the sign with that look or to a new design (several
 *  new designs when several looks); and the national signs that fit another sign of the category better. */
export function openReorganizeDialog(sign, data) {
  const ref = sign.data.reference;
  const comment = h('input', { type: 'text', maxlength: 500, placeholder: t('Summary of your change (optional)') });
  const lookShort = (l) => [lookWord(l.shape), lookWord(l.background_color)].filter(Boolean).join(' · ');
  const signBlock = (b) => {
    const rows = b.moves.map((m) => {
      const box = h('input', { type: 'checkbox', checked: true });
      const sel = h('select', {},
        b.designs.filter((d) => d.design !== m.from.design).map((d) => h('option', { value: String(d.design) }, `${t('Design {n}', { n: d.number })} — ${lookText(d.labels)}`)),
        h('option', { value: 'new' }, t('New design ({look})', { look: lookText(m.target.labels) })));
      sel.value = m.target.design === 'new' ? 'new' : String(m.target.design);
      return { m, box, sel, el: h('div.graft-place', {}, box,
        m.image ? h('img', { src: m.image, alt: '', loading: 'lazy' }) : null,
        h('span.small', {}, flag(m.country_code), ' ', h('code', {}, m.code ?? m.jur), ' · ',
          t('in design {n} ({look}), the picture shows: {read}', { n: m.from.number, look: lookShort(m.from.labels), read: lookShort(m.read) })),
        sel) };
    });
    const apply = async () => {
      const moves = rows.filter((r) => r.box.checked).map((r) => ({ loc: r.m.loc, jur: r.m.jur, design: r.sel.value === 'new' ? 'new' : Number(r.sel.value), labels: r.m.target.labels }));
      if (!moves.length) { toast(t('Tick at least one national sign.'), 'error'); return; }
      try {
        const r = await post(`${signPath(b.reference)}/reorganize`, { version: b.version, moves, comment: comment.value });
        toast(t('{n} national sign(s) filed in their design ({m} new design(s)).', { n: r.moved, m: r.new_designs }));
        close();
        navigate(signHref(b.reference));
      } catch (err) { toast(err.message, 'error'); }
    };
    return h('section.merge-group', {},
      h('div.merge-head', {}, h('div', {}, h('a', { href: signHref(b.reference), target: '_blank' }, h('code.ref', {}, b.reference)), ' — ', displayName(b.name))),
      rows.map((r) => r.el),
      h('div.row.end', {}, h('button.btn', { type: 'button', onclick: apply }, t('Move the ticked ones'))));
  };
  const looks = h('div');
  const showLooks = (signs, complete) => looks.replaceChildren(...[
    ...(signs.some((b) => b.moves.length) ? signs.filter((b) => b.moves.length).map(signBlock) : [h('p.muted', {}, t('Every national sign is in the design of its look.'))]),
    complete ? null : h('p.small.warn', {}, t('Time limit reached: the analysis stopped before the end of the category. Move these, then run it again.')),
  ].filter(Boolean));
  showLooks(data.signs ?? [], data.complete !== false);
  const wholeBtn = h('button.btn', { type: 'button', onclick: async () => {
    wholeBtn.disabled = true;
    looks.replaceChildren(h('p.muted', {}, t('Analysing every sign of the category…')));
    try { const r = await get(`${signPath(ref)}/reorganize-analysis?scope=category`); showLooks(r.signs, r.complete); } catch (err) { toast(err.message, 'error'); } finally { wholeBtn.disabled = false; }
  } }, t('Analyse the whole category'));
  const groups = (data.items ?? []).map((g) => {
    const boxes = g.items.map(() => h('input', { type: 'checkbox', checked: true }));
    const move = async () => {
      const jurs = g.items.filter((_, k) => boxes[k].checked).map((x) => x.jur);
      if (!jurs.length) { toast(t('Tick at least one national sign.'), 'error'); return; }
      const to = { reference: g.to.reference, loc: g.target.design === 'new' ? 'new' : `d${g.target.design}`, ...(g.target.design === 'new' ? { labels: g.labels } : {}) };
      if (!(await confirmDialog(t('Move {n} national sign(s) to {ref}?', { n: jurs.length, ref: g.to.reference })))) return;
      try {
        await post(`${signPath(ref)}/units/move`, { version: sign.version, from: g.loc, jurs, to });
        toast(t('{n} national sign(s) moved.', { n: jurs.length }));
        close();
        navigate(signHref(ref));
      } catch (err) { toast(err.message, 'error'); }
    };
    return h('div.gather-card.graft-card', {},
      g.from_image ? h('img', { src: g.from_image, alt: '', loading: 'lazy' }) : h('span.noimg', {}, '—'),
      h('span.sug-text', {},
        h('span', {}, t('To'), ' ', h('a', { href: signHref(g.to.reference), target: '_blank' }, h('code.ref', {}, g.to.reference)), ' — ', displayName(g.to.name)),
        h('span.small', {}, g.target.design === 'new' ? t('into a new design ({look})', { look: lookText(g.labels) })
          : t('into design {n} ({kind})', { n: g.target.number, kind: g.target.kind === 'same' ? t('same look') : t('close look ({p} %)', { p: g.target.look }) })),
        g.items.map((x, k) => h('label.graft-place', {}, boxes[k],
          h('span.small', {}, h('code', {}, x.code ?? x.jur), ' « ', x.text, ' » · ', t('fits here {a} %, there {b} %', { a: x.fit_here, b: x.fit_there })))),
        h('div.row.end', {}, h('button.btn', { type: 'button', onclick: move }, t('Move')))),
      g.to.image ? h('img', { src: g.to.image, alt: '', loading: 'lazy' }) : null);
  });
  const { close } = modal('dialog.wide', t('Reorganise the national signs'),
    h('p.small', {}, t('This sign'), ': ', h('code.ref', {}, ref), ' — ', displayName(sign.data.name)),
    h('h3', {}, t('In a design of another look')),
    h('p.muted', {}, t('The picture of each national sign is read (shape, background colour): one filed in a design of another look goes to the design with its look, or to a new design. The reading is rough: check the pictures.')),
    h('div.row', {}, wholeBtn),
    looks,
    groups.length ? [h('h3', {}, t('Fits another sign better')),
      h('p.muted', {}, t('National signs whose description says what another sign of this category means, and hardly what this one means. Check them: the comparison is by words.')),
      h('div.gather-list.graft-list', {}, groups)] : null,
    h('div.row.end.modal-foot', {}, comment));
}

/** Moderators: move a sign outside the Convention to another category (filed under the wrong letter). */
export function openCategoryDialog(s, categoryNames) {
  const ref = s.data.reference;
  const current = s.data.category.split('-').at(-1);
  const comment = h('input', { type: 'text', maxlength: 500, placeholder: t('Reason (optional)') });
  let busy = false;
  const choose = async (letter, btn) => {
    if (busy) return;
    busy = true;
    btn.disabled = true;
    try {
      const r = await post(`${signPath(ref)}/category`, { category: letter, version: s.version, comment: comment.value });
      close();
      toast(t('{from} is now {to}', { from: ref, to: r.reference }));
      navigate(signHref(r.reference));
    } catch (err) { toast(err.message, 'error'); btn.disabled = false; busy = false; }
  };
  const { close } = modal('dialog.category-dialog', t('Change category'),
    h('p.muted', {}, t('{ref} is in category {c}. Choose the right one: it gets a new number there and its old reference is kept.', { ref, c: `${current} — ${t(categoryNames[current] ?? '')}` })),
    h('div.category-choices', {}, ...Object.keys(categoryNames).filter((c) => /^[A-H]$/.test(c)).map((c) => h('button.btn', {
      type: 'button', disabled: c === current, onclick: (ev) => choose(c, ev.currentTarget),
    }, h('b', {}, c), ' — ', t(categoryNames[c])))),
    comment);
}
