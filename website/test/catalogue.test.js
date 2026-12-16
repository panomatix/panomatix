import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../server/db.js';
import { applyCatalogue } from '../server/catalogue.js';

const item = (country, official, en) => ({ country, official, en, lang: 'sv', name: en, desc: null, jur: 'finland' });

test('a catalogue adds national signs without overwriting any, and can be applied twice', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'panomatix-catalogue-'));
  const db = openDatabase(path.join(tmp, 'db.sqlite3'));
  // Finland and Åland share the key "finland": both national signs must be kept
  const catalogue = { new: [{ letter: 'SD', name: 'Ferry', units: [item('fi', 'fi:F1', 'Ferry'), item('ax', 'ax:F1', 'Ferry')] }] };
  assert.equal(applyCatalogue(db, catalogue).created, 1);
  const again = applyCatalogue(db, catalogue);
  assert.equal(again.created, 0);
  const entry = JSON.parse(db.prepare('SELECT data FROM signs').get().data);
  const units = Object.values(entry.officialSign.designs[0].jurisdictions);
  assert.deepEqual(units.map((u) => u.countryCode).sort(), ['ax', 'fi']);
  // filling only touches empty fields
  const fill = { fills: [{ ...item('fi', 'fi:F1', 'Other text'), match: 'fi:F1', desc: 'Ett nytt fält' }] };
  assert.equal(applyCatalogue(db, fill).filled, 1);
  const after = JSON.parse(db.prepare('SELECT data FROM signs').get().data);
  const fi = Object.values(after.officialSign.designs[0].jurisdictions).find((u) => u.countryCode === 'fi');
  assert.equal(fi.languages.sv.text, 'Ferry');
  assert.equal(fi.languages.sv.description, 'Ett nytt fält');
  db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});
