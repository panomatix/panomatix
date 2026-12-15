// Applies the picture proposals of tools/mapping (proposals.json) that were validated by hand: only the items
// whose status is "approved" or "corrected" (with decision.final replacing the proposal). Two kinds:
//   picture  the picture shows a national code the database has: it is attached to that code (one more picture
//            of it; with final.main it becomes the one shown);
//   unit     the picture is a national sign the database lacks: its code is added next to the national sign
//            that carries final.with (same sign, same design), in the country's national sign there if it has
//            one (the code becomes a variant), then the picture is attached to it.
// Places are found by a national code, not by reference or design number: the file stays valid whatever the
// renumbering. A picture is attached to exactly one code (images.path is unique); a code may have several.
// Nothing is decided here: an item that no longer fits the database is skipped and reported.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { addRevision, now, storeSign, transaction } from './db.js';
import { IMAGE_EXT } from './images.js';
import { normalizeEntry, validateEntry } from './validation.js';
import { place } from './changeset.js';
import { renumberOthers } from './renumber.js';

export const MAPPING_FORMAT = 'panomatix-proposals/1';
const CODE_RE = /^[a-z]{2}(-[a-z0-9]{1,3})?:\S{1,300}$/;

const codesOfJur = (j) => Object.values(j.languages ?? {}).flatMap((l) => l.codes ?? []);

/** The design or related sign of `entry` holding national code `code`. */
function holderOf(entry, code) {
  const places = [...(entry.officialSign?.designs ?? []), ...(entry.relatedSigns ?? [])];
  return places.find((p) => Object.values(p.jurisdictions ?? {}).some((j) => codesOfJur(j).includes(code))) ?? null;
}

/** The language a country's national signs are written in (the most used key), e.g. "el" for gr. */
function languageOf(db, country) {
  const counts = new Map();
  const refs = db.prepare('SELECT DISTINCT reference FROM sign_codes WHERE country_code=? LIMIT 40').all(country);
  for (const { reference } of refs) {
    const entry = JSON.parse(db.prepare('SELECT data FROM signs WHERE reference=?').get(reference).data);
    for (const p of [...(entry.officialSign?.designs ?? []), ...(entry.relatedSigns ?? [])]) {
      for (const j of Object.values(p.jurisdictions ?? {})) {
        if (j.countryCode !== country) continue;
        for (const k of Object.keys(j.languages ?? {})) counts.set(k, (counts.get(k) ?? 0) + 1);
      }
    }
  }
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

/** What an item asks for: its proposal, or the decision that corrected it. */
export const finalOf = (item) => ({ ...(item.proposal ?? {}), ...(item.status === 'corrected' ? item.decision?.final ?? {} : {}) });

/** Apply one validated picture proposal (inside a transaction). `final`: {type, code, with?, main?, language?, jur?}.
 *  Returns {code, rel, added, reference, letters}; throws an Error saying why it does not fit any more. */
export function applyMappingItem(db, config, item, final, { userId = null, ts = now(), note = '' } = {}) {
  const root = path.resolve(config.imagesDir);
  const type = final.type ?? item.type;
  const rel = String(item.image?.path ?? '');
  const full = path.resolve(root, rel);
  if (!rel || !full.startsWith(root + path.sep) || !IMAGE_EXT.has(path.extname(full).toLowerCase())) throw new Error('invalid picture path');
  if (!fs.existsSync(full)) throw new Error(`${rel} is not on this server`);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
  if (item.image.sha256 && item.image.sha256 !== sha) throw new Error('the picture changed since it was proposed');
  const code = String(final.code ?? '').trim();
  if (!CODE_RE.test(code)) throw new Error(`invalid code "${code}"`);
  const taken = db.prepare('SELECT code FROM images WHERE path=?').get(rel);
  if (taken && taken.code !== code) throw new Error(`the picture is already attached to ${taken.code}`);
  const signOf = db.prepare('SELECT s.reference FROM sign_codes c JOIN signs s ON s.reference=c.reference WHERE c.code=? AND s.deleted=0 LIMIT 1');
  const letters = new Set();
  let added = false;
  let reference = signOf.get(code)?.reference ?? null;
  if (!reference) {
    if (type !== 'unit') throw new Error(`no sign has the code ${code}`);
    const anchor = String(final.with ?? '').trim();
    const at = anchor && signOf.get(anchor);
    if (!at) throw new Error(`no sign has the code ${anchor || '(none given)'} it should go with`);
    const row = db.prepare('SELECT * FROM signs WHERE reference=?').get(at.reference);
    const entry = JSON.parse(row.data);
    const holder = holderOf(entry, anchor);
    const country = code.slice(0, code.indexOf(':'));
    const lang = final.language || languageOf(db, country);
    if (!lang) throw new Error(`no language known for ${country}`);
    const jur = final.jur || db.prepare('SELECT jurisdiction, COUNT(*) n FROM sign_codes WHERE country_code=? GROUP BY jurisdiction ORDER BY n DESC LIMIT 1').get(country)?.jurisdiction;
    if (!jur) throw new Error(`no jurisdiction known for ${country}`);
    const hadCountry = Object.values(holder.jurisdictions ?? {}).some((j) => j.countryCode === country);
    place(holder, jur, {
      countryCode: country,
      languages: { [lang]: { code, codes: [code], text: final.text ?? null, description: null } },
      additional: { top: [], bottom: [] },
      osm: { traffic_sign: [] },
      sources: [{ file: path.basename(rel), url: item.image.source_url ?? null }],
    });
    normalizeEntry(entry);
    const errors = validateEntry(entry);
    if (errors.length) throw new Error(`${row.reference} would not match the schema (${errors[0].path} ${errors[0].message})`);
    storeSign(db, entry, { version: row.version + 1, userId, ts, insert: false });
    addRevision(db, { reference: row.reference, version: row.version + 1, action: 'update', entry, ts, userId,
      comment: `${code}: added with its picture, next to ${anchor}${hadCountry ? ' (a variant of the national sign there)' : ''} — picture proposal ${item.id}${note ? `: ${note}` : ''}`.slice(0, 500) });
    if (!hadCountry && row.reference.startsWith('OTHER:')) letters.add(entry.category.split('-').at(-1));
    added = true;
    reference = row.reference;
  }
  if (!taken) db.prepare('INSERT INTO images (path, country_code, code, sha256, uploaded_by, created_at) VALUES (?,?,?,?,?,?)').run(rel, code.slice(0, code.indexOf(':')), code, sha, userId, ts);
  if (final.main) db.prepare("INSERT INTO image_choices (code, path, action, user_id, created_at) VALUES (?,?,'main',?,?)").run(code, rel, userId, ts);
  return { code, rel, added, reference, letters };
}

export function applyMapping(db, config, file, { dryRun = false, log = () => {} } = {}) {
  if (file?.format !== MAPPING_FORMAT || !Array.isArray(file.items)) throw new Error(`Not a ${MAPPING_FORMAT} file.`);
  const result = { applied: 0, pictures: 0, units: 0, skipped: 0, outcomes: {} };
  const skip = (item, why) => { result.skipped += 1; result.outcomes[item.id] = `skipped: ${why}`; log(`✗ ${item.id}: ${why}`); };
  class DryRun extends Error {}
  try {
    transaction(db, () => {
      const ts = now();
      const letters = new Set();
      for (const item of file.items) {
        if (item.status !== 'approved' && item.status !== 'corrected') continue;
        db.exec('SAVEPOINT item');
        try {
          const r = applyMappingItem(db, config, item, finalOf(item), { ts, note: item.decision?.note ?? '' });
          db.exec('RELEASE item');
          r.letters.forEach((l) => letters.add(l));
          result.applied += 1;
          if (r.added) result.units += 1; else result.pictures += 1;
          result.outcomes[item.id] = r.added ? `imported: ${r.code} added` : `imported: picture of ${r.code}`;
          log(`✓ ${item.id}: ${result.outcomes[item.id].slice(10)} (${r.rel})`);
        } catch (err) {
          db.exec('ROLLBACK TO item; RELEASE item');
          skip(item, err.message);
        }
      }
      if (letters.size) renumberOthers(db, letters, { ts });
      if (dryRun) throw new DryRun();
    });
  } catch (err) {
    if (!(err instanceof DryRun)) throw err;
  }
  return result;
}
