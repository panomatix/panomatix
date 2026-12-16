// Applies a catalogue of national signs (names and descriptions collected from official or published sources)
// to the database, as ordinary edits:
//   fills  a national sign already there: empty name/description fields are filled, never overwritten; `alias`
//          adds the official code to its codes (first place when its code was only a descriptive name);
//   adds   a national sign joins a design of an existing sign where its country has none;
//   new    a sign outside the Convention, look unknown, for national signs that have no counterpart.
// A sign is found by national codes, so the file applies whatever the numbering of the OTHER signs.
// Every entry is validated; applying the same file twice changes nothing.
import { addRevision, now, storeSign, transaction } from './db.js';
import { renumberOthers } from './renumber.js';
import { CATEGORY_NAMES, normalizeEntry, validateEntry } from './validation.js';

const COMMENT = 'National signs and texts from official or published national sources';
const osmCode = (code) => `${code.slice(0, code.indexOf(':')).toUpperCase()}${code.slice(code.indexOf(':'))}`;

const nationalSign = (item) => ({
  countryCode: item.country,
  languages: { [item.lang]: { code: item.official, codes: [item.official], text: item.name ?? null, description: item.desc ?? null } },
  additional: { top: [], bottom: [] },
  osm: { traffic_sign: [osmCode(item.official)] },
  ...(item.en ? { description: { en: item.en } } : {}),
});

/** Fill the empty fields of a national sign; returns how many changed. */
function fill(data, item) {
  let n = 0;
  const l = data.languages[item.lang];
  if (l && !l.text && item.name) { l.text = item.name.slice(0, 4000); n += 1; }
  if (l && !l.description && item.desc) { l.description = item.desc; n += 1; }
  if (item.en && !data.description?.en) { data.description = { ...(data.description ?? {}), en: item.en }; n += 1; }
  const target = l ?? Object.values(data.languages)[0];
  if (item.alias && !Object.values(data.languages).some((x) => x.codes.includes(item.official))) {
    if (item.promote) { target.codes = [item.official, ...target.codes]; target.code = item.official; } else target.codes.push(item.official);
    n += 1;
  }
  return n;
}

/** The key of a new national sign: a region may share its country's key (ax and fi are both "finland"),
 *  never take the place of another one. */
function freeKey(jurisdictions, item) {
  if (!jurisdictions[item.jur] || jurisdictions[item.jur].countryCode === item.country) return item.jur;
  return `${item.jur}_${item.country.replace('-', '_')}`;
}

const placesOf = (e) => [...(e.officialSign?.designs ?? []), ...(e.relatedSigns ?? [])];

export function applyCatalogue(db, catalogue, { dryRun = false } = {}) {
  const report = { filled: 0, added: 0, created: 0, unitsInNew: 0, skipped: {}, renumbered: 0 };
  const skip = (why) => { report.skipped[why] = (report.skipped[why] ?? 0) + 1; };
  class DryRun extends Error {}
  try {
    transaction(db, () => {
      const ts = now();
      const byCode = db.prepare('SELECT DISTINCT c.reference, c.jurisdiction FROM sign_codes c JOIN signs s ON s.reference=c.reference WHERE c.code=? AND c.country_code=? AND s.deleted=0');
      const load = db.prepare('SELECT reference, version, data FROM signs WHERE reference=? AND deleted=0');
      const open = new Map(); // reference -> {version, entry, changed}
      const sign = (ref) => {
        if (!open.has(ref)) {
          const row = load.get(ref);
          open.set(ref, row ? { version: row.version, entry: JSON.parse(row.data), changed: false } : null);
        }
        return open.get(ref);
      };
      const unitOf = (entry, jur, code) => placesOf(entry).map((p) => p.jurisdictions?.[jur])
        .find((u) => u && Object.values(u.languages).some((l) => l.codes.includes(code)));
      // the code index also lists the codes quoted as additional panels: keep the national sign itself
      const carrier = (code, country) => {
        for (const hit of byCode.all(code, country)) {
          const s = sign(hit.reference);
          const data = s && unitOf(s.entry, hit.jurisdiction, code);
          if (data) return { s, data };
        }
        return null;
      };

      for (const item of catalogue.fills ?? []) {
        const found = carrier(item.match, item.country);
        if (!found) { skip('national sign not found'); continue; }
        if (fill(found.data, item)) { found.s.changed = true; report.filled += 1; }
      }
      for (const item of catalogue.adds ?? []) {
        if (carrier(item.official, item.country)) { skip('code already there'); continue; }
        // the sign proposed, found by its reference (Convention) or by one of its national codes (OTHER)
        let ref = item.ref;
        if (ref.startsWith('OTHER:')) {
          ref = item.codes.map((c) => db.prepare('SELECT reference FROM sign_codes WHERE code=? LIMIT 1').get(c)?.reference).find(Boolean);
        }
        const s = ref && sign(ref);
        const design = s?.entry.officialSign?.designs?.[item.design];
        if (!design) { skip('sign or design not found'); continue; }
        design.jurisdictions ??= {};
        if (Object.values(design.jurisdictions).some((u) => u.countryCode === item.country)) { skip('country already in the design'); continue; }
        design.jurisdictions[freeKey(design.jurisdictions, item)] = nationalSign(item);
        s.changed = true;
        report.added += 1;
      }
      const write = (entry, version, insert) => {
        normalizeEntry(entry);
        const errors = validateEntry(entry);
        if (errors.length) throw new Error(`${entry.reference}: ${errors[0].path} ${errors[0].message}`);
        storeSign(db, entry, { version, userId: null, ts, insert });
        addRevision(db, { reference: entry.reference, version, action: insert ? 'create' : 'update', entry, comment: COMMENT, ts });
      };
      for (const [ref, s] of open) if (s?.changed) write({ ...s.entry, reference: ref }, s.version + 1, false);

      const next = new Map();
      const number = (letter) => {
        if (!next.has(letter)) {
          const refs = db.prepare('SELECT reference FROM signs WHERE reference LIKE ?').all(`OTHER:${letter}%`);
          next.set(letter, Math.max(0, ...refs.map((r) => Number(r.reference.slice(6 + letter.length)) || 0)));
        }
        next.set(letter, next.get(letter) + 1);
        return next.get(letter);
      };
      for (const item of catalogue.new ?? []) {
        const units = item.units.filter((u) => !carrier(u.official, u.country));
        if (!units.length) { skip('code already there'); continue; }
        const jurisdictions = {};
        for (const u of units) jurisdictions[freeKey(jurisdictions, u)] = nationalSign(u);
        const category = `OTHER-${item.letter}`;
        write({
          reference: `OTHER:${item.letter}${number(item.letter)}`,
          category,
          categoryName: CATEGORY_NAMES[category] ?? CATEGORY_NAMES[item.letter] ?? category,
          legacyReferences: [],
          wikidata: 'QXXXXXXX',
          name: { en: item.name },
          description: { en: item.name },
          note: 'National sign without a Vienna 2023 equivalent.',
          officialSign: {
            designs: [{ shape: null, background_color: null, border_color: null, symbol_color: null, versions: [], legacyReferences: [], mirrored: false, wikidata: 'QXXXXXXX', toBeAdded: true, jurisdictions }],
            additional: { top: [], bottom: [] },
          },
          relatedSigns: [],
        }, 1, true);
        report.created += 1;
        report.unitsInNew += units.length;
      }
      report.renumbered = renumberOthers(db, ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'S', 'SD'], { ts }).size;
      if (dryRun) throw new DryRun();
    });
  } catch (err) {
    if (!(err instanceof DryRun)) throw err;
  }
  return report;
}
