// Applies the proposals of tools/reclassify (changeset.json) to the database, as ordinary edits:
//   merge     OTHER → OTHER (the one with the lowest number): the national signs move over;
//   attach    OTHER → Convention sign: the national signs move into the design with the same labels;
//   describe  empty name and description fields filled with official national texts.
// A sign edited on the site since the proposals were made is left alone (its version no longer matches).
// A national sign landing where its country already has one is merged into it (codes, OSM tags, sources).
// An OTHER sign left without any country is deleted (soft, restorable), with "merged into …" in its history.
import { addRevision, now, storeSign, transaction } from './db.js';
import { pruneEmptyOtherDesigns } from './routes/units.js';
import { normalizeEntry, validateEntry } from './validation.js';
import { otherLetter, renumberOthers } from './renumber.js';

export const DESIGN_LABELS = ['shape', 'background_color', 'border_color', 'symbol_color', 'band', 'band_color', 'prohibition_bar', 'bar_continuity'];

function containers(entry) {
  return [...(entry.officialSign?.designs ?? []), ...(entry.relatedSigns ?? [])];
}

/** The container and key of the national sign that carries `code` in `entry`. */
function findUnit(entry, code) {
  for (const c of containers(entry)) {
    for (const [jur, data] of Object.entries(c.jurisdictions ?? {})) {
      if (Object.values(data.languages ?? {}).some((l) => l.code === code || l.codes?.includes(code))) return { c, jur, data };
    }
  }
  return null;
}

export const countries = (entry) => new Set(containers(entry).flatMap((c) => Object.values(c.jurisdictions ?? {}).map((j) => j.countryCode)));

/** Put `data` under `key` in design `d`; when the country already has a national sign there, merge into it. */
export function place(d, key, data) {
  d.jurisdictions ??= {};
  const existingKey = d.jurisdictions[key] ? key : Object.keys(d.jurisdictions).find((k) => d.jurisdictions[k].countryCode === data.countryCode);
  if (!existingKey) {
    d.jurisdictions[key] = data;
    return 'added';
  }
  mergeNational(d.jurisdictions[existingKey], data);
  return 'merged with the existing national sign';
}

/** Two different texts: both kept ("Stop / Halt"); the same or one missing: one. */
const both = (a, b) => (a && b && a !== b && !a.split(' / ').includes(b) ? `${a} / ${b}` : a ?? b ?? null);

/** Merge the national sign `data` into `into` (same country) without losing anything: every code, text,
 *  description, additional panel, parameter value, OSM tag and source of both stays. */
export function mergeNational(into, data) {
  for (const [lang, l] of Object.entries(data.languages ?? {})) {
    const target = into.languages[lang];
    if (!target) into.languages[lang] = l;
    else {
      target.codes = [...new Set([...target.codes, ...l.codes])];
      target.text = both(target.text, l.text);
      target.description = both(target.description, l.description);
    }
  }
  into.osm ??= { traffic_sign: [] };
  into.osm.traffic_sign = [...new Set([...(into.osm.traffic_sign ?? []), ...(data.osm?.traffic_sign ?? [])])];
  const files = new Set((into.sources ?? []).map((s) => s.file));
  into.sources = [...(into.sources ?? []), ...(data.sources ?? []).filter((s) => !files.has(s.file))];
  // parameters: the same name gets the values of both; a name only one of them has is added
  for (const [key, p] of Object.entries(data.parameters ?? {})) {
    into.parameters ??= {};
    const mine = into.parameters[key];
    if (!mine) into.parameters[key] = p;
    else {
      mine.values = [...new Set([...(mine.values ?? []), ...(p.values ?? [])])];
      mine.unit ??= p.unit ?? null;
      mine.description = both(mine.description, p.description);
    }
  }
  // additional panels: per position and slot, the admissible panels of both
  into.additional ??= { top: [], bottom: [] };
  for (const [pos, slots] of Object.entries(data.additional ?? {})) {
    into.additional[pos] ??= [];
    for (const slot of slots ?? []) {
      const same = into.additional[pos].find((s) => s.index === slot.index);
      if (same) same.reference = [...new Set([...same.reference, ...slot.reference])];
      else into.additional[pos].push(structuredClone(slot));
    }
    into.additional[pos].sort((a, b) => a.index - b.index);
  }
  into.description = { ...(data.description ?? {}), ...(into.description ?? {}) };
  for (const [lang, text] of Object.entries(data.description ?? {})) into.description[lang] = both(into.description[lang], text);
  if (!Object.values(into.description).some(Boolean)) delete into.description;
  if (data.leftHandTrafficVariant) into.leftHandTrafficVariant = true;
}

/** A new design of an OTHER sign for a national sign that matches none of its designs: the labels of the
 *  design it came from (its other fields too when it came from a design, not from a related sign). */
export function newDesignFrom(labels, template) {
  const isDesign = template && Array.isArray(template.versions);
  const d = {
    shape: null, background_color: null, border_color: null, symbol_color: null,
    versions: [], legacyReferences: [], mirrored: false, wikidata: 'QXXXXXXX', toBeAdded: false,
    ...(isDesign ? structuredClone(template) : {}),
    jurisdictions: {},
  };
  // an empty label (band: null…) is left out: the schema only accepts its listed values
  for (const k of DESIGN_LABELS) if (labels?.[k] != null) d[k] = labels[k];
  return d;
}

/** Index of the design of `entry` with the same shape and colours, if any (`strict`: the symbol colour too). */
function designFor(entry, labels, strict = false) {
  const keys = ['shape', 'background_color', 'border_color', ...(strict ? ['symbol_color'] : [])];
  const i = (entry.officialSign?.designs ?? []).findIndex((d) => keys.every((k) => (d[k] ?? null) === (labels?.[k] ?? null)));
  return i >= 0 ? i : null;
}

export function applyChangeset(db, changeset, { approved = null, overrides = {}, dryRun = false, log = () => {} } = {}) {
  const ok = approved ? new Set(approved) : new Set(changeset.ops.filter((op) => op.auto).map((op) => op.id));
  const ops = changeset.ops.filter((op) => ok.has(op.id));
  // merges and attaches first, descriptions last (they find each national sign by its code, wherever it went)
  ops.sort((a, b) => (a.type === 'describe') - (b.type === 'describe'));
  const bumps = new Map(); // reference -> revisions written by this run
  const report = { applied: 0, skipped: [], deleted: [], redirected: 0, renumbered: 0 };
  const letters = new Set(); // OTHER letters whose numbering (by number of countries) changed
  // OTHER signs merged away during this run -> where they went. The proposals were made in pairs
  // (A ~ B, B ~ C): once B has gone into C, "A → B" means "A → C".
  const mergedInto = new Map();
  const resolve = (ref) => {
    const seen = new Set();
    while (mergedInto.has(ref) && !seen.has(ref)) { seen.add(ref); ref = mergedInto.get(ref); }
    return ref;
  };
  const getRow = (ref) => db.prepare('SELECT reference, version, deleted, data FROM signs WHERE reference=?').get(ref);
  const unchanged = (row) => {
    const base = changeset.versions?.[row.reference];
    return base == null || row.version === base + (bumps.get(row.reference) ?? 0);
  };
  const write = (row, entry, comment, ts, { deleted = false } = {}) => {
    normalizeEntry(entry);
    const errors = validateEntry(entry);
    if (errors.length) throw new Error(`${row.reference}: ${errors[0].path} ${errors[0].message}`);
    if (dryRun) return;
    storeSign(db, entry, { version: row.version + 1, userId: null, ts, deleted, insert: false });
    addRevision(db, { reference: row.reference, version: row.version + 1, action: deleted ? 'delete' : 'update', entry: deleted ? null : entry, comment, userId: null, ts });
    bumps.set(row.reference, (bumps.get(row.reference) ?? 0) + 1);
  };

  for (const original of ops) {
    let op = original;
    try {
      transaction(db, () => {
        const ts = now();
        const override = overrides[op.id];
        if (override !== undefined) {
          if (op.type !== 'attach' || typeof override?.into !== 'string' || !override.into.startsWith('VIENNA:')
              || !Number.isInteger(override.design) || override.design < 0
              || changeset.versions?.[override.into] == null) {
            throw new Error('invalid reviewed destination or missing destination version');
          }
          op = { ...op, into: override.into, units: op.units.map((unit) => ({ ...unit, design: override.design })) };
        }
        if (op.type === 'describe') {
          const done = new Map(); // reference -> {row, entry, n}
          for (const item of op.items) {
            const where = db.prepare('SELECT reference FROM sign_codes WHERE code=? LIMIT 1').get(item.code);
            if (!where) continue;
            const row = done.get(where.reference)?.row ?? getRow(where.reference);
            if (!row || row.deleted || !unchanged(row)) continue;
            const slot = done.get(where.reference) ?? { row, entry: JSON.parse(row.data), n: 0 };
            const unit = findUnit(slot.entry, item.code);
            if (!unit) continue;
            for (const [lang, text] of Object.entries(item.names ?? {})) {
              const l = unit.data.languages[lang];
              if (l && !l.text) { l.text = text.slice(0, 4000); slot.n += 1; }
            }
            for (const [lang, text] of Object.entries(item.native ?? {})) {
              const l = unit.data.languages[lang];
              if (l && !l.description) { l.description = text.slice(0, 4000); slot.n += 1; }
            }
            if (item.en && !unit.data.description?.en) {
              unit.data.description = { ...(unit.data.description ?? {}), en: item.en.slice(0, 4000) };
              slot.n += 1;
            }
            done.set(where.reference, slot);
          }
          for (const { row, entry, n } of done.values()) {
            if (n) write(row, entry, `${changeset.describeSource ?? 'Official national descriptions filled in'} (${n} field${n > 1 ? 's' : ''}${changeset.describeSource ? '' : '; Wikipedia catalogues / Wikimedia Commons'})`, ts);
          }
          report.applied += 1;
          return;
        }

        // merge / attach
        if (mergedInto.has(op.from)) throw new Error(`already merged into ${resolve(op.from)}`);
        const target = resolve(op.into);
        if (target !== op.into) {
          if (target === op.from) throw new Error(`${op.into} was merged into ${op.from}: nothing to do`);
          // the designs proposed belonged to the sign that has gone: look them up again in the final one
          op = { ...op, into: target, units: op.units.map((u) => ({ ...u, design: undefined })) };
          report.redirected += 1;
        }
        const from = getRow(op.from);
        const into = getRow(op.into);
        if (!from || !into || from.deleted || into.deleted) throw new Error('a sign is missing or deleted');
        if (!unchanged(from) || !unchanged(into)) throw new Error('edited on the site since the proposals were made');
        const src = JSON.parse(from.data);
        const dst = JSON.parse(into.data);
        if (override !== undefined && !dst.officialSign?.designs?.[override.design]) {
          throw new Error('reviewed design no longer exists');
        }
        // designs to add where missing, as unofficial ones (versions: []), in the order given
        for (const labels of op.newDesigns ?? []) {
          if (designFor(dst, labels, true) === null) (dst.officialSign.designs ??= []).push(newDesignFrom(labels, null));
        }
        const moved = [];
        for (const u of op.units) {
          const found = findUnit(src, u.code);
          if (!found) continue; // already moved by an earlier proposal
          if (u.design === undefined) u.design = designFor(dst, u.labels, Boolean(op.newDesigns));
          let d = Number.isInteger(u.design) ? dst.officialSign.designs[u.design] : null;
          if (!d) {
            if (!op.into.startsWith('OTHER:')) { log(`  ${u.code}: no design of the same shape and colours in ${op.into}: left where it is`); continue; }
            d = newDesignFrom(u.labels, Object.fromEntries(Object.entries(found.c).filter(([k]) => k !== 'jurisdictions')));
            dst.officialSign.designs.push(d);
            u.design = dst.officialSign.designs.length - 1;
          }
          delete found.c.jurisdictions[found.jur];
          const how = place(d, found.jur, found.data);
          moved.push(`${u.code} (${how})`);
        }
        if (!moved.length) throw new Error('nothing left to move');
        const why = op.why ?? `${op.type === 'merge' ? 'same sign' : 'Convention sign'}, similarity ${op.confidence}`;
        pruneEmptyOtherDesigns(src);
        const empty = op.from.startsWith('OTHER:') && countries(src).size === 0;
        // the reference of a sign merged away stays findable from where it went
        if ((op.type === 'merge' || empty) && !(dst.legacyReferences ?? []).includes(op.from)) dst.legacyReferences = [...(dst.legacyReferences ?? []), op.from];
        write(into, dst, `Reclassification: ${moved.join(', ')} from ${op.from} (${why})`, ts);
        write(from, src, `Reclassification: ${moved.length} national sign(s) moved to ${op.into} (${why})${empty ? '; no country left: merged into ' + op.into : ''}`, ts, { deleted: empty });
        if (empty) {
          report.deleted.push(op.from);
          mergedInto.set(op.from, op.into);
        }
        report.applied += 1;
        letters.add(otherLetter(op.from)).add(otherLetter(op.into));
        log(`${op.id} ${op.from} → ${op.into}: ${moved.join(', ')}${empty ? ` — ${op.from} deleted (merged)` : ''}`);
      });
    } catch (err) {
      report.skipped.push({ id: op.id, reason: err.message });
      log(`${op.id} skipped: ${err.message}`);
    }
  }
  // once at the end: the proposals name the signs by their numbers before the run
  if (!dryRun && letters.size) report.renumbered = transaction(db, () => renumberOthers(db, letters)).size;
  return report;
}
