// Kinds of a sign (entry.kinds): its own way to group its national signs besides the designs.
//   openKindsDialog: make, change (add, rename, reorder, remove) or drop the list of kinds of a sign;
//   openUnitKindsDialog: tick the kinds of one national sign.
import { put, signPath } from '../api.js';
import { confirmDialog, h, toast } from '../dom.js';
import { lang, t } from '../i18n.js';
import { icon } from '../icons.js';
import { modal, pretty } from './unit.js';

/** A label {en, fr…} in the language of the page; English, then any language, when missing. */
export const kindLabel = (label) => label?.[lang] ?? label?.en ?? Object.values(label ?? {})[0] ?? '';

/** The kinds a national sign has (values of the sign's kinds parameter, each once). */
export const kindsOf = (kinds, jur) => [...new Set((jur.parameters?.[kinds.parameter]?.values ?? []).map(String))];

function* nationalSigns(data) {
  for (const c of [...(data.officialSign?.designs ?? []), ...(data.relatedSigns ?? [])]) yield* Object.values(c.jurisdictions ?? {});
}

/** "Route nationale" -> "route_nationale": the value stored in the national signs. */
function slug(text, taken) {
  const base = text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 36) || 'kind';
  let v = /^[a-z0-9]/.test(base) ? base : `k_${base}`;
  for (let n = 2; taken.has(v); n += 1) v = `${base}_${n}`;
  return v;
}

/** Set the text of a label in the page's language (English too when the label has none yet). */
const withText = (label, text) => ({ ...(label ?? {}), [lang]: text, ...(label?.en || lang === 'en' ? {} : { en: text }) });

export function openKindsDialog(sign, { onSaved }) {
  const ref = sign.data.reference;
  const old = sign.data.kinds ?? null;
  const used = new Map(); // kind -> number of national signs that have it
  if (old) for (const jur of nationalSigns(sign.data)) for (const v of kindsOf(old, jur)) used.set(v, (used.get(v) ?? 0) + 1);
  const rows = (old?.values ?? []).map((v) => ({ value: v.value, label: v.label, input: null }));
  const title = h('input', { type: 'text', maxlength: 200, value: old?.label ? kindLabel(old.label) : '', placeholder: t('By kind') });
  const list = h('div.kind-list');
  const draw = () => {
    list.replaceChildren(...(rows.length ? rows.map((r, n) => {
      r.input ??= h('input', { type: 'text', maxlength: 200, value: kindLabel(r.label), placeholder: t('Name') });
      const count = used.get(r.value) ?? 0;
      return h('div.kind-row', {},
        r.input,
        h('code.small.muted', { title: t('Value stored in the national signs') }, r.value),
        h('span.small.muted', {}, t('{n} national sign(s)', { n: count })),
        h('button.btn.small', { type: 'button', title: t('Up'), disabled: n === 0, onclick: () => { [rows[n - 1], rows[n]] = [rows[n], rows[n - 1]]; draw(); } }, '↑'),
        h('button.btn.small', { type: 'button', title: t('Down'), disabled: n === rows.length - 1, onclick: () => { [rows[n + 1], rows[n]] = [rows[n], rows[n + 1]]; draw(); } }, '↓'),
        h('button.btn.small.danger', {
          type: 'button', title: t('Remove this kind'),
          onclick: async () => {
            if (count && !(await confirmDialog(t('Remove the kind “{k}”? {n} national sign(s) lose it.', { k: r.input.value || r.value, n: count })))) return;
            rows.splice(n, 1);
            draw();
          },
        }, icon('trash')));
    }) : [h('p.muted.small', {}, t('No kind yet: add the first one below.'))]));
  };
  const fresh = h('input', { type: 'text', maxlength: 200, placeholder: t('New kind, e.g. Motorway') });
  const addKind = () => {
    const text = fresh.value.trim();
    if (!text) return;
    rows.push({ value: slug(text, new Set(rows.map((r) => r.value))), label: withText(null, text), input: null });
    fresh.value = '';
    draw();
    fresh.focus();
  };
  fresh.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addKind(); } });
  const comment = h('input', { type: 'text', maxlength: 500, placeholder: t('Summary of your change (optional)') });
  const save = async (kinds) => {
    try {
      await put(`${signPath(ref)}/kinds`, { version: sign.version, kinds, comment: comment.value });
      toast(t('Saved'));
      close();
      onSaved();
    } catch (err) { toast(err.message, 'error'); }
  };
  const submit = () => {
    const values = rows.map((r) => {
      const text = r.input?.value.trim() || kindLabel(r.label);
      return { value: r.value, label: text === kindLabel(r.label) ? r.label : withText(r.label, text) };
    });
    const name = title.value.trim();
    const label = name ? (old?.label && name === kindLabel(old.label) ? old.label : withText(old?.label, name)) : null;
    save({ ...(label ? { label } : {}), values });
  };
  const drop = async () => {
    if (!(await confirmDialog(t('Stop grouping {ref} by kind? The national signs keep their values in their parameters.', { ref })))) return;
    save(null);
  };
  draw();
  const { close } = modal('dialog.wide', old ? t('Kinds of {ref}', { ref }) : t('Group {ref} by kind', { ref }),
    h('p.muted', {}, t('Kinds group the national signs of this sign besides its designs (e.g. motorway, national road… for road number plates). Each national sign then gets one or more kinds.')),
    h('label.stack', {}, h('span.small', {}, t('Name of the tab')), title),
    h('h4', {}, t('Kinds')),
    list,
    h('div.row', {}, fresh, h('button.btn', { type: 'button', onclick: addKind }, icon('plus'), t('Add'))),
    old ? h('p.small.muted', {}, t('Parameter of the national signs: {p}', { p: old.parameter }), old.pairedWith ? ` · ${t('paired with {p}', { p: old.pairedWith })}` : '') : null,
    h('div.row.end.modal-foot', {},
      old ? h('button.btn.danger', { type: 'button', onclick: drop }, t('Stop grouping by kind')) : null,
      comment,
      h('button.btn.primary', { type: 'button', onclick: submit }, t('Save'))));
}

/** Tick the kinds of one national sign. */
export function openUnitKindsDialog(sign, loc, jurKey, jur, { onSaved }) {
  const kinds = sign.data.kinds;
  const mine = new Set(kindsOf(kinds, jur));
  const boxes = kinds.values.map((v) => ({ value: v.value, box: h('input', { type: 'checkbox', checked: mine.has(v.value) }), label: kindLabel(v.label) }));
  const submit = async () => {
    try {
      await put(`${signPath(sign.data.reference)}/units/${loc}/${encodeURIComponent(jurKey)}/kinds`, { version: sign.version, values: boxes.filter((b) => b.box.checked).map((b) => b.value) });
      toast(t('Saved'));
      close();
      onSaved();
    } catch (err) { toast(err.message, 'error'); }
  };
  const { close } = modal('dialog', t('Kinds of {name}', { name: pretty(jurKey) }),
    h('div.stack', {}, boxes.map((b) => h('label.row', {}, b.box, ' ', b.label))),
    h('div.row.end.modal-foot', {}, h('button.btn.primary', { type: 'button', onclick: submit }, t('Save'))));
}
