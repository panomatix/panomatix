// Kinds of a sign: its own way to group its national signs besides the designs (e.g. motorway, national road…
// for route number plates). The list lives in the sign (`kinds`); each national sign gives its kinds as the
// values of the string parameter `kinds.parameter`.
//   PUT /api/v1/signs/{ref}/kinds {version, kinds: {label?, values: [{value, label}]} | null, comment}
//        set the list (add, rename, reorder, remove kinds); null stops grouping this sign by kind. A kind
//        removed from the list is removed from its national signs too.
//   PUT /api/v1/signs/{ref}/units/{loc}/{jur}/kinds {version, values: ["motorway", …], comment}
//        the kinds of one national sign (any of the sign's kinds; none: the parameter goes).
import { addRevision, now, storeSign, transaction } from '../db.js';
import { readJson, send } from '../http.js';
import { ApiError, rateLimit, requireUser } from '../security.js';
import { normalizeEntry, validateEntry } from '../validation.js';
import { cleanComment, container, loadRow, writable } from './units.js';

const KEY = /^[a-z][a-z0-9_]{0,40}$/;
const VALUE = /^[a-z0-9][a-z0-9_]{0,40}$/;
const LANG = /^[a-z]{2,3}(-[A-Za-z0-9]{1,8})?$/;

function* nationalSigns(entry) {
  for (const c of [...(entry.officialSign?.designs ?? []), ...(entry.relatedSigns ?? [])]) yield* Object.values(c.jurisdictions ?? {});
}

/** {en: "Motorways", fr: "Autoroutes"} with only non-empty texts, or null. */
function cleanLabel(label) {
  if (!label || typeof label !== 'object') return null;
  const out = {};
  for (const [lang, text] of Object.entries(label)) {
    if (LANG.test(lang) && typeof text === 'string' && text.trim()) out[lang] = text.trim().slice(0, 200);
  }
  return Object.keys(out).length ? out : null;
}

const name = (label) => label?.en ?? Object.values(label ?? {})[0] ?? '';

/** Keep only the kinds in `keep` among the values of a national sign (and the paired values at the same places). */
function keepKinds(jur, kinds, keep) {
  const p = jur.parameters?.[kinds.parameter];
  if (!p) return false;
  const values = p.values ?? [];
  const kept = values.map((v, k) => (keep.has(String(v)) ? k : -1)).filter((k) => k >= 0);
  if (kept.length === values.length) return false;
  const paired = kinds.pairedWith ? jur.parameters?.[kinds.pairedWith] : null;
  if (paired && (paired.values ?? []).length === values.length) paired.values = kept.map((k) => paired.values[k]);
  if (kept.length) p.values = kept.map((k) => values[k]);
  else delete jur.parameters[kinds.parameter];
  if (!Object.keys(jur.parameters).length) delete jur.parameters;
  return true;
}

function store(ctx, row, entry, { userId, comment }) {
  normalizeEntry(entry);
  const errors = validateEntry(entry);
  if (errors.length) throw new ApiError(422, 'validation_failed', `${row.reference} would not match the database schema.`, { details: errors });
  if (JSON.stringify(entry) === row.data) throw new ApiError(400, 'no_change', 'Nothing was changed.');
  const ts = now();
  storeSign(ctx.db, entry, { version: row.version + 1, userId, ts, insert: false });
  addRevision(ctx.db, { reference: row.reference, version: row.version + 1, action: 'update', entry, comment, userId, ts });
}

export function registerKindRoutes(router) {
  router.add('PUT', '/api/v1/signs/:ref/kinds', async (ctx) => {
    const user = requireUser(ctx);
    const body = await readJson(ctx);
    rateLimit(ctx.db, `edit:${user.id}`, ctx.config.editLimit, 3600);
    if (!Number.isInteger(body.version)) throw new ApiError(400, 'missing_version', 'Send the `version` you edited, to detect concurrent edits.');
    transaction(ctx.db, () => {
      const row = loadRow(ctx, ctx.params.ref);
      writable(row, body.version);
      const entry = JSON.parse(row.data);
      const old = entry.kinds ?? null;
      const note = cleanComment(body.comment);
      if (body.kinds === null) {
        if (!old) throw new ApiError(400, 'no_change', 'This sign is not grouped by kind.');
        delete entry.kinds;
        store(ctx, row, entry, { userId: user.id, comment: note || 'No more grouping by kind (the kinds stay in the national signs\' parameters)' });
        return;
      }
      const k = body.kinds && typeof body.kinds === 'object' ? body.kinds : {};
      // the parameter is chosen when the list is made, then kept: the national signs hold it
      const parameter = old?.parameter ?? (typeof k.parameter === 'string' && k.parameter ? k.parameter : 'kind');
      if (!KEY.test(parameter)) throw new ApiError(400, 'invalid_parameter', 'The parameter is a lowercase name such as kind or road_class.');
      const pairedWith = old ? old.pairedWith ?? null : (typeof k.pairedWith === 'string' && k.pairedWith ? k.pairedWith : null);
      if (pairedWith && (!KEY.test(pairedWith) || pairedWith === parameter)) throw new ApiError(400, 'invalid_parameter', 'pairedWith is another parameter name.');
      if (!Array.isArray(k.values) || k.values.length > 100) throw new ApiError(400, 'invalid_kinds', 'Give the kinds as a list (100 at most).');
      const seen = new Set();
      const values = k.values.map((v, n) => {
        const value = typeof v?.value === 'string' ? v.value : '';
        const label = cleanLabel(v?.label);
        if (!VALUE.test(value)) throw new ApiError(400, 'invalid_kinds', `Kind ${n + 1}: its value is lowercase letters, digits and _ (e.g. motorway).`);
        if (seen.has(value)) throw new ApiError(400, 'invalid_kinds', `The kind ${value} is given twice.`);
        if (!label) throw new ApiError(400, 'invalid_kinds', `The kind ${value} needs a name.`);
        seen.add(value);
        return { value, label };
      });
      const label = cleanLabel(k.label);
      entry.kinds = { parameter, ...(pairedWith ? { pairedWith } : {}), ...(label ? { label } : {}), values };
      // kinds taken off the list leave the national signs too
      const removed = (old?.values ?? []).filter((v) => !seen.has(v.value));
      let touched = 0;
      if (removed.length) for (const jur of nationalSigns(entry)) if (keepKinds(jur, entry.kinds, seen)) touched += 1;
      const added = values.filter((v) => !(old?.values ?? []).some((o) => o.value === v.value));
      const parts = [
        !old ? `grouped by kind (parameter ${parameter})` : null,
        added.length ? `added ${added.map((v) => name(v.label)).join(', ')}` : null,
        removed.length ? `removed ${removed.map((v) => name(v.label)).join(', ')}${touched ? ` (from ${touched} national sign(s))` : ''}` : null,
      ].filter(Boolean);
      store(ctx, row, entry, { userId: user.id, comment: note || `Kinds: ${parts.join('; ') || 'names or order changed'}` });
    });
    const row = loadRow(ctx, ctx.params.ref);
    send(ctx, 200, { reference: row.reference, version: row.version, kinds: JSON.parse(row.data).kinds ?? null });
  });

  router.add('PUT', '/api/v1/signs/:ref/units/:loc/:jur/kinds', async (ctx) => {
    const user = requireUser(ctx);
    const body = await readJson(ctx);
    rateLimit(ctx.db, `edit:${user.id}`, ctx.config.editLimit, 3600);
    if (!Number.isInteger(body.version)) throw new ApiError(400, 'missing_version', 'Send the `version` you edited, to detect concurrent edits.');
    if (!Array.isArray(body.values)) throw new ApiError(400, 'invalid_kinds', 'Give the kinds of the national sign as a list.');
    transaction(ctx.db, () => {
      const row = loadRow(ctx, ctx.params.ref);
      writable(row, body.version);
      const entry = JSON.parse(row.data);
      const kinds = entry.kinds;
      if (!kinds) throw new ApiError(400, 'no_kinds', 'This sign is not grouped by kind: make its list of kinds first.');
      const { c } = container(entry, ctx.params.loc);
      const jur = c.jurisdictions[ctx.params.jur];
      if (!jur) throw new ApiError(404, 'not_found', `${ctx.params.jur} has no national sign there.`);
      const known = new Set(kinds.values.map((v) => v.value));
      const wanted = [...new Set(body.values.map(String))];
      const unknown = wanted.filter((v) => !known.has(v));
      if (unknown.length) throw new ApiError(400, 'invalid_kinds', `Not a kind of this sign: ${unknown.join(', ')}.`);
      const before = (jur.parameters?.[kinds.parameter]?.values ?? []).map(String);
      if (!wanted.length) {
        keepKinds(jur, kinds, new Set());
      } else if (wanted.every((v) => before.includes(v))) {
        keepKinds(jur, kinds, new Set(wanted)); // only kinds taken away: the paired values follow
      } else {
        // a kind added: no paired value is known for it, the kinds are written as chosen
        jur.parameters ??= {};
        const p = jur.parameters[kinds.parameter];
        jur.parameters[kinds.parameter] = { type: 'string', unit: null, description: p?.description ?? 'Kinds of the sign (see its list of kinds)', values: [...before.filter((v) => wanted.includes(v)), ...wanted.filter((v) => !before.includes(v))] };
      }
      const code = Object.values(jur.languages ?? {})[0]?.code ?? ctx.params.jur;
      const names = wanted.map((v) => name(kinds.values.find((x) => x.value === v)?.label)).join(', ');
      store(ctx, row, entry, { userId: user.id, comment: cleanComment(body.comment) || `${code}: kinds ${names || 'none'}` });
    });
    const row = loadRow(ctx, ctx.params.ref);
    send(ctx, 200, { reference: row.reference, version: row.version });
  });
}
