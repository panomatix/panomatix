// /api/v1/signs/{ref}/units/{loc}/{jur} — one national sign: what ONE country shows under ONE design
// (loc "d0", "d1"…) or ONE related sign (loc "r0", "r1"…) of a sign.
//   GET     the unit (or an empty template when the country is not there yet), the places it can move to,
//           and the Convention's panels for the sign;
//   PUT     {version, data, comment}  create or replace the unit (panels are checked, errors refuse the save);
//   DELETE  {version, comment}        remove the unit;
//   POST …/move {version, to: {reference?, loc}, code?, comment}  move it to another design / related sign,
//           of the same sign or of another one; with `code`, only that variant moves (the others stay), and
//           joins the national sign the country may already have there.
// Both moves take `to.loc` "new" with `to.labels` (the look): a design is created there for what moves.
// /api/v1/panels?country=fr&q=   panels a national sign of that country can carry;
// POST /api/v1/panels/check {reference, country_code, additional}   ok / warning / error for each panel.
import { addRevision, now, storeSign, transaction } from '../db.js';
import { imagesForEntry, labelsKey, mediaUrl } from '../images.js';
import { readJson, send } from '../http.js';
import { availablePanels, checkPanels } from '../panels.js';
import { ApiError, rateLimit, requireUser } from '../security.js';
import { normalizeEntry, validateEntry } from '../validation.js';
import { suggestions } from './countries.js';
import { DESIGN_LABELS, newDesignFrom, place } from '../changeset.js';
import { designNumbers, designOrder } from '../design-order.js';

/** OSM tag of a national code: "fr:A1a" -> "FR:A1a". */
const osmTag = (code) => { const i = code.indexOf(':'); return i < 0 ? code : `${code.slice(0, i).toUpperCase()}${code.slice(i)}`; };

/** One variant (code) taken out of a national sign holding several: {part, rest}, or null when it is the only one. */
function splitVariant(data, code) {
  const all = [...new Set(Object.values(data.languages ?? {}).flatMap((l) => l.codes ?? []))];
  if (!all.includes(code)) throw new ApiError(404, 'not_found', `${code} is not a code of this national sign.`);
  if (all.length === 1) return null;
  const part = structuredClone(data);
  const rest = structuredClone(data);
  part.languages = Object.fromEntries(Object.entries(data.languages).filter(([, l]) => l.codes?.includes(code))
    .map(([lk, l]) => [lk, { ...l, code, codes: [code], text: l.code === code ? l.text : null, description: l.code === code ? l.description : null }]));
  for (const [lk, l] of Object.entries(rest.languages)) {
    l.codes = (l.codes ?? []).filter((c) => c !== code);
    if (!l.codes.length) delete rest.languages[lk];
    else if (l.code === code) l.code = l.codes[0];
  }
  const tag = osmTag(code);
  part.osm = { ...(data.osm ?? {}), traffic_sign: (data.osm?.traffic_sign ?? []).filter((x) => x === tag) };
  if (rest.osm) rest.osm.traffic_sign = (rest.osm.traffic_sign ?? []).filter((x) => x !== tag);
  return { part, rest };
}

const DESIGN_PROPS = ['shape', 'background_color', 'border_color', 'symbol_color', 'band', 'band_color', 'prohibition_bar', 'bar_continuity', 'model'];
const RELATED_PROPS = ['shape', 'background_color', 'border_color', 'symbol_color'];

function parseLoc(loc) {
  const m = /^([dr])(\d{1,4})$/.exec(loc ?? '');
  if (!m) throw new ApiError(400, 'invalid_location', 'The location must be d<n> (a design) or r<n> (a related sign).');
  return { kind: m[1] === 'd' ? 'design' : 'related', index: Number(m[2]) };
}

function checkJurKey(jur) {
  if (!/^[a-z0-9_]{2,60}$/.test(jur)) throw new ApiError(400, 'invalid_country', 'Invalid country key.');
}

/** The look labels of a design, as sent by a form. */
export const pickLabels = (d) => Object.fromEntries(DESIGN_LABELS.map((k) => {
  const v = typeof d[k] === 'string' && d[k] ? d[k] : null;
  return [k, k === 'band' ? (v ?? 'none') : v];
}));

/** Refuse a move target that is neither a location nor a complete new design. */
function checkTarget(to) {
  if (to.loc !== 'new') parseLoc(to.loc);
  else if (!to.labels?.shape || !to.labels?.background_color) throw new ApiError(400, 'invalid_design', 'Give at least the shape and the background colour.');
}

/** Where a move goes: {loc, ...container}. With `to.loc` "new", the design is added to `entry` first. */
function destination(entry, to) {
  if (to.loc !== 'new') return { loc: to.loc, ...container(entry, to.loc) };
  const design = newDesignFrom(pickLabels(to.labels), null);
  const designs = (entry.officialSign.designs ??= []);
  if (designs.some((d) => labelsKey(d) === labelsKey(design))) throw new ApiError(409, 'design_exists', 'This sign already has a design with this look.');
  const loc = `d${designs.push(design) - 1}`;
  return { loc, ...container(entry, loc) };
}

/** The object holding `jurisdictions` at a location, with the JSON path of its jurisdictions. */
export function container(entry, loc) {
  const { kind, index } = parseLoc(loc);
  const list = kind === 'design' ? entry.officialSign?.designs ?? [] : entry.relatedSigns ?? [];
  const c = list[index];
  if (!c) throw new ApiError(404, 'unknown_location', `${entry.reference} has no ${kind === 'design' ? 'design' : 'related sign'} ${index + 1}.`);
  c.jurisdictions ??= {};
  const path = kind === 'design' ? `$.officialSign.designs[${index}].jurisdictions` : `$.relatedSigns[${index}].jurisdictions`;
  return { c, kind, index, path };
}

/** Picture of the first country (alphabetical, as on the sign page) that has one. */
export function firstImage(ctx, jurs) {
  const pretty = (k) => k.replace(/_/g, ' ');
  for (const [, jur] of Object.entries(jurs ?? {}).sort((x, y) => pretty(x[0]).localeCompare(pretty(y[0])))) {
    for (const lang of Object.values(jur.languages ?? {})) {
      for (const code of lang.codes ?? []) {
        const hit = ctx.images.lookup(code);
        if (hit.length) return mediaUrl(hit[0]);
      }
    }
  }
  return null;
}

/** Every place of a sign a national sign can sit in. */
export function locations(ctx, reference, entry) {
  const official = ctx.vienna.get(reference, entry);
  const designs = designOrder(ctx, reference, entry).map((i, position) => ({ d: entry.officialSign.designs[i], i, number: position + 1 })).map(({ d, i, number }) => ({
    loc: `d${i}`, kind: 'design', label: `Design ${number}`, number,
    props: Object.fromEntries(DESIGN_PROPS.filter((p) => d[p] !== undefined && d[p] !== null && d[p] !== 'none').map((p) => [p, d[p]])),
    countries: Object.keys(d.jurisdictions ?? {}),
    image: official.find((im) => im.designs.includes(i))?.url ?? firstImage(ctx, d.jurisdictions),
  }));
  const related = (entry.relatedSigns ?? []).map((r, i) => ({
    loc: `r${i}`, kind: 'related', label: r.name?.en ?? r.reference, reference: r.reference,
    props: Object.fromEntries(RELATED_PROPS.filter((p) => r[p] !== undefined && r[p] !== null).map((p) => [p, r[p]])),
    countries: Object.keys(r.jurisdictions ?? {}),
    image: firstImage(ctx, r.jurisdictions),
  }));
  return [...designs, ...related];
}

const newUnit = (sugg) => ({
  countryCode: sugg.country_code ?? '',
  languages: { [sugg.languages[0] ?? 'en']: { code: '', codes: [], text: null, description: null } },
  additional: { top: [], bottom: [] },
  osm: { traffic_sign: [] },
});

function unitView(ctx, row, loc, jur) {
  const entry = JSON.parse(row.data);
  const { c } = container(entry, loc);
  const data = c.jurisdictions[jur] ?? null;
  const sugg = suggestions(ctx, jur);
  const codes = new Set(Object.values(data?.languages ?? {}).flatMap((l) => l.codes ?? []));
  const images = Object.fromEntries(Object.entries(imagesForEntry(ctx.images, entry)).filter(([code]) => codes.has(code)));
  return {
    reference: row.reference, version: row.version, deleted: Boolean(row.deleted), category: entry.category, name: entry.name ?? {},
    loc, jurisdiction: jur, exists: Boolean(data), data: data ?? newUnit(sugg), images, suggestions: sugg,
    locations: locations(ctx, row.reference, entry),
    convention_panels: entry.officialSign?.additional ?? {},
    panel_checks: data ? checkPanels(ctx, entry, data.countryCode, data.additional) : [],
  };
}

export function loadRow(ctx, reference) {
  const row = ctx.db.prepare('SELECT * FROM signs WHERE reference=?').get(reference);
  if (!row) throw new ApiError(404, 'not_found', `No sign ${reference}.`);
  return row;
}

export function writable(row, version) {
  if (row.deleted) throw new ApiError(409, 'deleted', 'This sign was deleted; a moderator must restore it first.');
  if (version !== undefined && row.version !== version) {
    throw new ApiError(409, 'edit_conflict', 'Someone else changed this sign since you opened it. Reload it and apply your changes again.', { current_version: row.version });
  }
}

/** A design of a sign outside the Convention (OTHER:…) is only a group of national signs: once no country is
 *  left in it, it goes. Convention designs are official and stay even without any country.
 *  Returns the indexes removed (in ascending order). */
export function pruneEmptyOtherDesigns(entry) {
  if (!entry.reference?.startsWith('OTHER:')) return [];
  const designs = entry.officialSign?.designs ?? [];
  const removed = designs.map((d, i) => (Object.keys(d.jurisdictions ?? {}).length ? -1 : i)).filter((i) => i >= 0);
  if (removed.length) entry.officialSign.designs = designs.filter((_, i) => !removed.includes(i));
  return removed;
}

/** "d3" after the designs at `removed` were dropped from the same sign. */
const shiftLoc = (loc, removed) => (loc.startsWith('d') ? `d${Number(loc.slice(1)) - removed.filter((i) => i < Number(loc.slice(1))).length}` : loc);

function save(ctx, row, entry, { userId, ts, comment }) {
  normalizeEntry(entry);
  const errors = validateEntry(entry);
  if (errors.length) throw new ApiError(422, 'validation_failed', 'The national sign does not match the database schema.', { details: errors });
  if (JSON.stringify(entry) === row.data) return false;
  storeSign(ctx.db, entry, { version: row.version + 1, userId, ts, insert: false });
  ctx.images.learnEntry(entry);
  addRevision(ctx.db, { reference: row.reference, version: row.version + 1, action: 'update', entry, userId, ts, comment });
  return true;
}

export function panelErrors(ctx, entry, data, path) {
  const errs = checkPanels(ctx, entry, data.countryCode, data.additional, `${path}.additional`).filter((x) => x.level === 'error');
  if (errs.length) {
    throw new ApiError(422, 'invalid_panels', 'Some additional panels cannot be added.', { details: errs.map((e) => ({ path: e.path, message: e.message })) });
  }
}

export const cleanComment = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 500) : '');

export function registerUnitRoutes(router) {
  router.add('GET', '/api/v1/signs/:ref/units/:loc/:jur', (ctx) => {
    checkJurKey(ctx.params.jur);
    send(ctx, 200, unitView(ctx, loadRow(ctx, ctx.params.ref), ctx.params.loc, ctx.params.jur));
  });

  router.add('PUT', '/api/v1/signs/:ref/units/:loc/:jur', async (ctx) => {
    const user = requireUser(ctx);
    const { jur, loc } = ctx.params;
    checkJurKey(jur);
    const body = await readJson(ctx);
    rateLimit(ctx.db, `edit:${user.id}`, ctx.config.editLimit, 3600);
    if (!Number.isInteger(body.version)) throw new ApiError(400, 'missing_version', 'Send the `version` you edited, to detect concurrent edits.');
    if (!body.data || typeof body.data !== 'object' || Array.isArray(body.data)) throw new ApiError(400, 'invalid_data', '`data` must be the national sign object.');
    const ts = now();
    transaction(ctx.db, () => {
      const row = loadRow(ctx, ctx.params.ref);
      writable(row, body.version);
      const entry = JSON.parse(row.data);
      const { c, path } = container(entry, loc);
      const isNew = !c.jurisdictions[jur];
      c.jurisdictions[jur] = body.data;
      panelErrors(ctx, entry, body.data, `${path}.${jur}`);
      const code = Object.values(body.data.languages ?? {})[0]?.code ?? jur;
      save(ctx, row, entry, { userId: user.id, ts, comment: cleanComment(body.comment) || `${code}: ${isNew ? 'added' : 'updated'}` });
    });
    send(ctx, 200, unitView(ctx, loadRow(ctx, ctx.params.ref), loc, jur));
  });

  router.add('DELETE', '/api/v1/signs/:ref/units/:loc/:jur', async (ctx) => {
    const user = requireUser(ctx);
    const { jur, loc } = ctx.params;
    checkJurKey(jur);
    const body = await readJson(ctx);
    rateLimit(ctx.db, `edit:${user.id}`, ctx.config.editLimit, 3600);
    const ts = now();
    transaction(ctx.db, () => {
      const row = loadRow(ctx, ctx.params.ref);
      writable(row, body.version);
      const entry = JSON.parse(row.data);
      const { c } = container(entry, loc);
      const data = c.jurisdictions[jur];
      if (!data) throw new ApiError(404, 'not_found', `${jur} has no national sign there.`);
      const no = designNumbers(ctx, row.reference, entry);
      delete c.jurisdictions[jur];
      const code = Object.values(data.languages ?? {})[0]?.code ?? jur;
      const pruned = pruneEmptyOtherDesigns(entry);
      const note = pruned.length ? ` (empty design ${pruned.map((i) => no(i)).join(', ')} removed)` : '';
      save(ctx, row, entry, { userId: user.id, ts, comment: (cleanComment(body.comment) || `${code}: removed`) + note });
    });
    const row = loadRow(ctx, ctx.params.ref);
    send(ctx, 200, { reference: row.reference, version: row.version });
  });

  // Several countries at once: {version, from: loc, jurs: [...], to: {reference, loc}, comment}. A country
  // that already has a national sign there is merged into it (its codes become variants).
  router.add('POST', '/api/v1/signs/:ref/units/move', async (ctx) => {
    const user = requireUser(ctx);
    const body = await readJson(ctx);
    rateLimit(ctx.db, `edit:${user.id}`, ctx.config.editLimit, 3600);
    const loc = body.from;
    parseLoc(loc);
    const jurs = Array.isArray(body.jurs) ? [...new Set(body.jurs)] : [];
    if (!jurs.length || jurs.length > 500) throw new ApiError(400, 'invalid_selection', 'Select between 1 and 500 countries.');
    jurs.forEach(checkJurKey);
    const to = body.to ?? {};
    const targetRef = typeof to.reference === 'string' && to.reference ? to.reference : ctx.params.ref;
    checkTarget(to);
    if (targetRef === ctx.params.ref && to.loc === loc) throw new ApiError(400, 'same_location', 'The national signs are already there.');
    const ts = now();
    let result;
    transaction(ctx.db, () => {
      const row = loadRow(ctx, ctx.params.ref);
      writable(row, body.version);
      const entry = JSON.parse(row.data);
      const from = container(entry, loc);
      const same = targetRef === row.reference;
      const tRow = same ? row : loadRow(ctx, targetRef);
      if (!same) writable(tRow);
      const tEntry = same ? entry : JSON.parse(tRow.data);
      const no = designNumbers(ctx, row.reference, entry); // as before the move
      const dest = destination(tEntry, to);
      const tNo = designNumbers(ctx, tRow.reference, tEntry);
      const moved = [];
      let merged = 0;
      for (const jur of jurs) {
        const data = from.c.jurisdictions[jur];
        if (!data) throw new ApiError(404, 'not_found', `${jur} has no national sign there.`);
        delete from.c.jurisdictions[jur];
        if (place(dest.c, jur, data) !== 'added') merged += 1;
        const key = dest.c.jurisdictions[jur] ? jur : Object.keys(dest.c.jurisdictions).find((k) => dest.c.jurisdictions[k].countryCode === data.countryCode);
        panelErrors(ctx, tEntry, dest.c.jurisdictions[key], `${dest.path}.${key}`);
        moved.push(Object.values(data.languages ?? {})[0]?.code ?? jur);
      }
      const pruned = pruneEmptyOtherDesigns(entry);
      const where = `${same ? '' : `${targetRef} `}${dest.kind === 'design' ? `design ${tNo(dest.index)}${to.loc === 'new' ? ' (new)' : ''}` : `related sign ${dest.index + 1}`}`;
      const note = pruned.length ? ` (empty design ${pruned.map((i) => no(i)).join(', ')} removed)` : '';
      const list = moved.length > 12 ? `${moved.slice(0, 12).join(', ')} and ${moved.length - 12} more` : moved.join(', ');
      save(ctx, row, entry, { userId: user.id, ts, comment: (cleanComment(body.comment) || `${list}: moved to ${where}`) + note });
      if (!same) save(ctx, tRow, tEntry, { userId: user.id, ts, comment: cleanComment(body.comment) || `${list}: moved from ${row.reference}` });
      result = { reference: targetRef, loc: same ? shiftLoc(dest.loc, pruned) : dest.loc, moved: moved.length, merged };
    });
    send(ctx, 200, { ...result, version: loadRow(ctx, ctx.params.ref).version });
  });

  router.add('POST', '/api/v1/signs/:ref/units/:loc/:jur/move', async (ctx) => {
    const user = requireUser(ctx);
    const { jur, loc } = ctx.params;
    checkJurKey(jur);
    const body = await readJson(ctx);
    rateLimit(ctx.db, `edit:${user.id}`, ctx.config.editLimit, 3600);
    const to = body.to ?? {};
    const targetRef = typeof to.reference === 'string' && to.reference ? to.reference : ctx.params.ref;
    checkTarget(to);
    if (targetRef === ctx.params.ref && to.loc === loc) throw new ApiError(400, 'same_location', 'The national sign is already there.');
    const ts = now();
    let result;
    transaction(ctx.db, () => {
      const row = loadRow(ctx, ctx.params.ref);
      writable(row, body.version);
      const entry = JSON.parse(row.data);
      const from = container(entry, loc);
      const data = from.c.jurisdictions[jur];
      if (!data) throw new ApiError(404, 'not_found', `${jur} has no national sign there.`);
      const split = typeof body.code === 'string' && body.code ? splitVariant(data, body.code) : null;
      const code = split ? body.code : Object.values(data.languages ?? {})[0]?.code ?? jur;
      const same = targetRef === row.reference;
      const tRow = same ? row : loadRow(ctx, targetRef);
      if (!same) writable(tRow);
      const tEntry = same ? entry : JSON.parse(tRow.data);
      const no = designNumbers(ctx, row.reference, entry); // as before the move
      const dest = destination(tEntry, to);
      const tNo = designNumbers(ctx, tRow.reference, tEntry);
      if (split) {
        // one variant: the others stay; it joins the country's national sign there, if any
        from.c.jurisdictions[jur] = split.rest;
        place(dest.c, jur, split.part);
        panelErrors(ctx, tEntry, dest.c.jurisdictions[jur], `${dest.path}.${jur}`);
      } else {
        if (dest.c.jurisdictions[jur]) {
          throw new ApiError(409, 'already_there', `${jur} already has a national sign there: edit or remove it first.`);
        }
        delete from.c.jurisdictions[jur];
        dest.c.jurisdictions[jur] = data;
        panelErrors(ctx, tEntry, data, `${dest.path}.${jur}`);
      }
      // The design it leaves may now be empty (signs outside the Convention only).
      const pruned = pruneEmptyOtherDesigns(entry);
      const where = `${same ? '' : `${targetRef} `}${dest.kind === 'design' ? `design ${tNo(dest.index)}${to.loc === 'new' ? ' (new)' : ''}` : `related sign ${dest.index + 1}`}`;
      const note = pruned.length ? ` (empty design ${pruned.map((i) => no(i)).join(', ')} removed)` : '';
      const comment = (cleanComment(body.comment) || `${code}: ${split ? 'variant ' : ''}moved to ${where}`) + note;
      save(ctx, row, entry, { userId: user.id, ts, comment });
      if (!same) save(ctx, tRow, tEntry, { userId: user.id, ts, comment: cleanComment(body.comment) || `${code}: moved from ${row.reference}` });
      result = { reference: targetRef, loc: same ? shiftLoc(dest.loc, pruned) : dest.loc };
    });
    const row = loadRow(ctx, ctx.params.ref);
    send(ctx, 200, { ...result, version: row.version, target: unitView(ctx, loadRow(ctx, result.reference), result.loc, jur) });
  });

  router.add('GET', '/api/v1/panels', (ctx) => {
    const country = (ctx.query.get('country') ?? '').toLowerCase();
    if (country && !/^[a-z]{2}(-[a-z0-9]{1,3})?$/.test(country)) throw new ApiError(400, 'invalid_country', 'Give a country code such as fr.');
    const q = (ctx.query.get('q') ?? '').trim().slice(0, 100);
    send(ctx, 200, { items: availablePanels(ctx, country, q) });
  });

  router.add('POST', '/api/v1/panels/check', async (ctx) => {
    const body = await readJson(ctx);
    const row = loadRow(ctx, String(body.reference ?? ''));
    const additional = body.additional && typeof body.additional === 'object' ? body.additional : {};
    const checks = checkPanels(ctx, JSON.parse(row.data), body.country_code ?? null, additional);
    send(ctx, 200, { ok: !checks.some((c) => c.level === 'error'), checks });
  });
}
