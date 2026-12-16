// End-to-end tests of the REST API on a throw-away database and image folder.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createApp } from '../server/app.js';
import { loadConfig } from '../server/config.js';
import { addRevision, now, openDatabase, storeSign, transaction } from '../server/db.js';
import { ImageIndex } from '../server/images.js';
import { hashPassword } from '../server/security.js';
import { restoreBackups, runBackup } from '../server/backup.js';
import { restoreSnapshot, toKeep } from '../server/snapshot.js';
import { DatabaseSync } from 'node:sqlite';
import zlib from 'node:zlib';
import { fetchMissingImages, missingImages } from '../server/fetch-images.js';
import { applyChangeset } from '../server/changeset.js';
import { renumberOthers } from '../server/renumber.js';
import { normalizeEntry, validateEntry } from '../server/validation.js';
import { jurisdictionsOf } from '../server/routes/designs.js';
import { applyGathering } from '../server/gathering.js';
import { applyMapping } from '../server/mapping.js';
import sharp from 'sharp';

const fixture = JSON.parse(fs.readFileSync(new URL('./fixture.json', import.meta.url), 'utf8'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pmx-test-'));
let server;
let base;
let db;
let config;
let app;
const mails = []; // messages the server "sent"

before(async () => {
  const imagesDir = path.join(tmp, 'images');
  fs.mkdirSync(path.join(imagesDir, 'be_belgium', 'b_priority_signs', 'vienna'), { recursive: true });
  fs.writeFileSync(path.join(imagesDir, 'be_belgium', 'b_priority_signs', 'vienna', 'BE-B1.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
  fs.mkdirSync(path.join(imagesDir, 'be_belgium', 'h_additional_panels', 'other'), { recursive: true });
  fs.writeFileSync(path.join(imagesDir, 'be_belgium', 'h_additional_panels', 'other', 'BE-M2.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="4"/>');
  const viennaDir = path.join(tmp, 'vienna');
  fs.mkdirSync(path.join(viennaDir, 'b_priority_signs'), { recursive: true });
  for (const f of ['B-01.1_inverted-triangle_white_red_none.svg', 'B-01.1_inverted-triangle_yellow_red_none.svg', 'B-01.1_circle_green_none_white.svg', 'B-01.1-old-name.svg']) fs.writeFileSync(path.join(viennaDir, 'b_priority_signs', f), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  db = openDatabase(path.join(tmp, 'test.sqlite3'));
  const ts = now();
  for (const e of fixture) {
    normalizeEntry(e);
    storeSign(db, e, { version: 1, userId: null, ts, insert: true });
    addRevision(db, { reference: e.reference, version: 1, action: 'import', entry: e, ts });
  }
  db.prepare('INSERT INTO users (email, display_name, password_hash, role, created_at) VALUES (?,?,?,?,?)')
    .run('mod@example.org', 'Moderator', await hashPassword('moderator-password-1'), 'moderator', ts);
  const wikidataFetch = async (id) => ({ entities: { [id]: id === 'Q999' ? { id, missing: '' } : { id, labels: { fr: { value: 'cédez le passage' }, en: { value: 'give way' } }, descriptions: { en: { value: 'traffic sign' } } } } });
  config = loadConfig({ database: ':unused:', apiRatePerSecond: 0, imageFetchPauseMs: 0, wikidataFetch, backupDir: path.join(tmp, 'backups'), imagesDir, viennaImagesDir: viennaDir, cookieSecure: false, loginLimit: 5, registerLimit: 50 });
  app = createApp({ config, db, mailer: { send: (m) => { mails.push(m); } } });
  server = http.createServer(app.handle);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server?.close();
  db?.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Minimal browser-like client: keeps the cookie and the CSRF token. */
class Client {
  cookie = '';
  csrf = null;
  async req(method, p, body, headers = {}) {
    const h = { ...headers };
    if (this.cookie) h.Cookie = this.cookie;
    if (this.csrf && method !== 'GET') h['X-CSRF-Token'] = this.csrf;
    let payload = body;
    if (body !== undefined && !(body instanceof FormData) && typeof body !== 'string') {
      h['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(base + p, { method, headers: h, body: payload });
    const set = res.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0];
    const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
    if (data?.csrf_token) this.csrf = data.csrf_token;
    return { status: res.status, data, headers: res.headers };
  }
}

/** The link token of the last email sent to an address. */
function lastToken(email) {
  const m = mails.findLast((x) => x.to === email);
  return m && /[?&]token=([\w-]+)/.exec(m.text)[1];
}

/** Sign up through the email link and leave the client signed in. */
async function signUp(c, email, display_name, password) {
  assert.equal((await c.req('POST', '/api/v1/auth/register', { email, display_name })).status, 202);
  return c.req('POST', '/api/v1/auth/set-password', { token: lastToken(email.toLowerCase()), password });
}

const sign = (c, ref) => c.req('GET', `/api/v1/signs/${encodeURIComponent(ref)}`);

describe('validation', () => {
  test('every fixture entry is valid and normalised with top/bottom slots', () => {
    for (const e of fixture) {
      assert.deepEqual(validateEntry(e), []);
      assert.ok(Array.isArray(e.officialSign.additional.top));
    }
  });
  test('rejects unknown keys, bad vocabulary and bad panel index', () => {
    const e = structuredClone(fixture[0]);
    e.extra = 1;
    e.officialSign.designs[0].shape = 'blob';
    e.officialSign.additional.top.push({ index: 0, reference: [] });
    const paths = validateEntry(e).map((x) => x.path);
    assert.ok(paths.includes('$'));
    assert.ok(paths.includes('$.officialSign.designs[0].shape'));
    assert.ok(paths.includes('$.officialSign.additional.top[0].index'));
  });
  test('VIENNA2006 signs use the plain A–H category (VIENNA-F merged into F)', () => {
    const e = structuredClone(fixture.find((x) => x.reference === 'VIENNA:C-14.1'));
    e.reference = 'VIENNA2006:C9';
    assert.deepEqual(validateEntry(e), []);
    e.category = 'VIENNA-C';
    assert.ok(validateEntry(e).length > 0);
  });
  test('semantic rules: category must match reference, code must be in codes', () => {
    const e = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    e.category = 'C';
    assert.match(validateEntry(e)[0].message, /category/);
    const f = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const lang = Object.values(Object.values(f.officialSign.designs[0].jurisdictions)[0].languages)[0];
    lang.code = 'zz:nope';
    assert.ok(validateEntry(f).some((x) => x.message.includes('`code`')));
  });
});

describe('accounts', () => {
  test('sign up by email link, me, logout', async () => {
    const c = new Client();
    const r = await c.req('POST', '/api/v1/auth/register', { email: 'Alice@Example.org', display_name: 'Alice', lang: 'fr' });
    assert.equal(r.status, 202);
    assert.equal(r.headers.get('set-cookie'), null); // not signed in yet
    const mail = mails.at(-1);
    assert.equal(mail.to, 'alice@example.org');
    assert.match(mail.subject, /Confirmez/);
    assert.match(mail.text, /http:\/\/127\.0\.0\.1:8080\/#\/set-password\?token=/);
    // the pending account cannot sign in
    assert.equal((await c.req('POST', '/api/v1/auth/login', { email: 'alice@example.org', password: '' })).status, 401);
    const token = lastToken('alice@example.org');
    const info = await c.req('POST', '/api/v1/auth/link', { token });
    assert.deepEqual(info.data, { purpose: 'verify', email: 'alice@example.org', display_name: 'Alice' });
    assert.equal((await c.req('POST', '/api/v1/auth/set-password', { token, password: 'short' })).data.error.code, 'weak_password');
    const s = await c.req('POST', '/api/v1/auth/set-password', { token, password: 'a long enough password' });
    assert.equal(s.status, 200);
    assert.equal(s.data.user.role, 'contributor');
    assert.match(s.headers.get('set-cookie'), /HttpOnly/);
    assert.ok(db.prepare('SELECT email_verified_at FROM users WHERE email=?').get('alice@example.org').email_verified_at);
    // the link works once
    assert.equal((await c.req('POST', '/api/v1/auth/set-password', { token, password: 'another long password' })).data.error.code, 'invalid_token');
    assert.equal((await c.req('GET', '/api/v1/auth/me')).data.user.display_name, 'Alice');
    assert.equal((await c.req('POST', '/api/v1/auth/logout')).status, 200);
    c.csrf = null;
    assert.equal((await c.req('GET', '/api/v1/auth/me')).data.user, null);
    assert.equal((await c.req('POST', '/api/v1/auth/login', { email: 'alice@example.org', password: 'a long enough password' })).status, 200);
  });
  test('signing up again with a known address does not reveal it, and mails the owner', async () => {
    const c = new Client();
    const r = await c.req('POST', '/api/v1/auth/register', { email: 'alice@example.org', display_name: 'Al' });
    assert.equal(r.status, 202);
    assert.match(mails.at(-1).subject, /Your Panomatix account/);
    assert.equal(db.prepare('SELECT display_name FROM users WHERE email=?').get('alice@example.org').display_name, 'Alice');
    assert.equal((await c.req('POST', '/api/v1/auth/register', { email: 'nope', display_name: 'Bob' })).data.error.code, 'invalid_email');
    assert.equal((await c.req('POST', '/api/v1/auth/link', { token: 'made-up' })).data.error.code, 'invalid_token');
  });
  test('forgotten password: reset link signs out other sessions', async () => {
    const other = new Client();
    await other.req('POST', '/api/v1/auth/login', { email: 'alice@example.org', password: 'a long enough password' });
    const c = new Client();
    const before = mails.length;
    assert.equal((await c.req('POST', '/api/v1/auth/forgot-password', { email: 'nobody@example.org' })).status, 202);
    assert.equal(mails.length, before); // unknown address: same answer, no mail
    assert.equal((await c.req('POST', '/api/v1/auth/forgot-password', { email: 'Alice@example.org' })).status, 202);
    assert.match(mails.at(-1).subject, /Reset/);
    const token = lastToken('alice@example.org');
    assert.equal((await c.req('POST', '/api/v1/auth/link', { token })).data.purpose, 'reset');
    assert.equal((await c.req('POST', '/api/v1/auth/set-password', { token, password: 'a brand new password' })).status, 200);
    assert.equal((await other.req('GET', '/api/v1/auth/me')).data.user, null);
    assert.equal((await c.req('POST', '/api/v1/auth/login', { email: 'alice@example.org', password: 'a long enough password' })).status, 401);
    assert.equal((await c.req('POST', '/api/v1/auth/login', { email: 'alice@example.org', password: 'a brand new password' })).status, 200);
    // an expired link is refused
    await c.req('POST', '/api/v1/auth/forgot-password', { email: 'alice@example.org' });
    db.prepare('UPDATE email_tokens SET expires_at = 0').run();
    assert.equal((await c.req('POST', '/api/v1/auth/link', { token: lastToken('alice@example.org') })).data.error.code, 'invalid_token');
    db.exec('DELETE FROM rate_events');
  });
  test('wrong password is rejected, then rate limited', async () => {
    const c = new Client();
    const codes = [];
    for (let i = 0; i < 7; i++) codes.push((await c.req('POST', '/api/v1/auth/login', { email: 'mod@example.org', password: 'wrong password!!' })).status);
    assert.deepEqual(codes.slice(0, 5), [401, 401, 401, 401, 401]);
    assert.equal(codes[6], 429);
    db.exec('DELETE FROM rate_events');
  });
  test('token mode returns a Bearer token usable without CSRF', async () => {
    const c = new Client();
    const r = await c.req('POST', '/api/v1/auth/login', { email: 'mod@example.org', password: 'moderator-password-1', mode: 'token' });
    assert.equal(r.status, 200);
    assert.ok(r.data.token);
    const me = await fetch(`${base}/api/v1/auth/me`, { headers: { Authorization: `Bearer ${r.data.token}` } }).then((x) => x.json());
    assert.equal(me.user.role, 'moderator');
  });
});

describe('signs', () => {
  test('list, search, filter by country', async () => {
    const c = new Client();
    const all = await c.req('GET', '/api/v1/signs');
    assert.equal(all.data.total, 3);
    const q = await c.req('GET', '/api/v1/signs?q=give%20way');
    assert.deepEqual(q.data.items.map((i) => i.reference), ['VIENNA:B-01.1']);
    const be = await c.req('GET', '/api/v1/signs?country=be&category=B');
    assert.equal(be.data.items[0].thumbnail.url, '/media/be_belgium/b_priority_signs/vienna/BE-B1.svg');
    assert.equal((await c.req('GET', '/api/v1/signs?per_page=999')).status, 400);
  });

  test('edit flow: CSRF, panel above the sign, conflict, history, revert', async () => {
    const c = new Client();
    await signUp(c, 'carol@example.org', 'Carol', 'carol long password');
    const s = (await sign(c, 'VIENNA:B-01.1')).data;
    const data = structuredClone(s.data);
    data.officialSign.additional.top = [{ index: 1, reference: ['VIENNA:H-03.1'] }];
    const jur = Object.values(data.officialSign.designs[0].jurisdictions)[0];
    jur.additional.bottom = [{ index: 1, reference: ['VIENNA:H-01.1'] }, { index: 2, reference: ['VIENNA:H-08.1'] }];

    const csrf = c.csrf;
    c.csrf = null;
    assert.equal((await c.req('PUT', '/api/v1/signs/VIENNA:B-01.1', { data, version: s.version })).data.error.code, 'csrf_failed');
    c.csrf = csrf;

    const ok = await c.req('PUT', '/api/v1/signs/VIENNA:B-01.1', { data, version: s.version, comment: 'panels' });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.version, 2);
    assert.deepEqual(ok.data.data.officialSign.additional.top, [{ index: 1, reference: ['VIENNA:H-03.1'] }]);

    const stale = await c.req('PUT', '/api/v1/signs/VIENNA:B-01.1', { data, version: 1 });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.error.current_version, 2);

    const bad = structuredClone(data);
    bad.officialSign.additional.top.push({ index: 1, reference: [] });
    const v = await c.req('PUT', '/api/v1/signs/VIENNA:B-01.1', { data: bad, version: 2 });
    assert.equal(v.status, 422);
    assert.ok(v.data.error.details.some((d) => d.message.includes('same index')));

    const renamed = { ...structuredClone(data), reference: 'VIENNA:B-01.9' };
    assert.equal((await c.req('PUT', '/api/v1/signs/VIENNA:B-01.1', { data: renamed, version: 2 })).data.error.code, 'reference_mismatch');

    const hist = await c.req('GET', '/api/v1/signs/VIENNA:B-01.1/revisions');
    assert.deepEqual(hist.data.revisions.map((r) => r.action), ['update', 'import']);

    assert.equal((await c.req('POST', '/api/v1/signs/VIENNA:B-01.1/revert', { version: 2, to_version: 1 })).status, 403);
    const m = new Client();
    await m.req('POST', '/api/v1/auth/login', { email: 'mod@example.org', password: 'moderator-password-1' });
    const rev = await m.req('POST', '/api/v1/signs/VIENNA:B-01.1/revert', { version: 2, to_version: 1 });
    assert.equal(rev.status, 200);
    assert.equal(rev.data.version, 3);
    assert.deepEqual(rev.data.data.officialSign.additional.top, []);
  });

  test('create, delete and restore', async () => {
    const c = new Client();
    await signUp(c, 'dave@example.org', 'Dave', 'dave long password');
    const entry = structuredClone(fixture.find((x) => x.reference === 'OTHER:A27'));
    entry.reference = 'OTHER:A27-test';
    const created = await c.req('POST', '/api/v1/signs', { data: entry, comment: 'new' });
    assert.equal(created.status, 201);
    assert.equal((await c.req('POST', '/api/v1/signs', { data: entry })).status, 409);
    assert.equal((await c.req('DELETE', '/api/v1/signs/OTHER:A27-test', { version: 1 })).status, 403);
    const m = new Client();
    await m.req('POST', '/api/v1/auth/login', { email: 'mod@example.org', password: 'moderator-password-1' });
    assert.equal((await m.req('DELETE', '/api/v1/signs/OTHER:A27-test', { version: 1, comment: 'test' })).data.deleted, true);
    assert.equal((await c.req('GET', '/api/v1/signs?q=a27-test')).data.total, 0);
    assert.equal((await m.req('POST', '/api/v1/signs/OTHER:A27-test/restore', { version: 2 })).data.deleted, false);
  });

  test('compare: matrix filtered by category and countries', async () => {
    const c = new Client();
    const r = await c.req('GET', '/api/v1/compare?category=B&countries=belgium,france,nowhere');
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.columns.map((x) => x.key), ['belgium', 'france']);
    const row = r.data.items.find((i) => i.reference === 'VIENNA:B-01.1');
    assert.deepEqual(row.cells.belgium.codes.slice(0, 1), ['be:B1']);
    assert.equal(row.cells.belgium.image, '/media/be_belgium/b_priority_signs/vienna/BE-B1.svg');
    assert.ok(row.cells.belgium.design_label.includes('inverted_triangle'));
    assert.equal((await c.req('GET', '/api/v1/compare?countries=a;b')).status, 400);
    const none = await c.req('GET', '/api/v1/compare?category=C&countries=belgium&kind=other');
    assert.equal(none.data.total, 0);
  });

  test('per-country editing: update, move to another design, new design, add, remove', async () => {
    const c = new Client();
    await signUp(c, 'frank@example.org', 'Frank', 'frank long password');
    const url = '/api/v1/signs/VIENNA%3AC-14.1/countries/';
    const v0 = (await c.req('GET', `${url}france`)).data;
    assert.equal(v0.variants.length, 1);
    assert.ok(v0.designs.length >= 2);
    assert.ok(v0.suggestions.languages.includes('fr'));

    // 1. change the text only
    const data = structuredClone(v0.variants[0].data);
    Object.values(data.languages)[0].text = 'Vitesse maximale';
    const from = v0.variants[0].design;
    let r = await c.req('PUT', `${url}france`, { version: v0.version, variants: [{ design: from, data }] });
    assert.equal(r.status, 200);
    assert.equal(Object.values(r.data.variants[0].data.languages)[0].text, 'Vitesse maximale');
    const others = (await sign(c, 'VIENNA:C-14.1')).data.data.officialSign.designs.map((d) => Object.keys(d.jurisdictions));
    assert.ok(others[from].includes('belgium') || others.flat().includes('belgium'), 'other countries untouched');

    // 2. move to another existing design
    const to = r.data.designs.find((d) => d.index !== from).index;
    r = await c.req('PUT', `${url}france`, { version: r.data.version, variants: [{ design: to, data }] });
    assert.deepEqual(r.data.variants.map((x) => x.design), [to]);

    // 3. two variants, one on a brand-new design
    r = await c.req('PUT', `${url}france`, { version: r.data.version, variants: [{ design: to, data }, { design: { new: { shape: 'circle', background_color: 'yellow', border_color: 'red', symbol_color: 'black' } }, data }] });
    assert.equal(r.status, 200);
    assert.equal(r.data.variants.length, 2);
    assert.equal(r.data.designs.at(-1).props.background_color, 'yellow');

    // 4. invalid data is refused with the full path
    const bad = structuredClone(data);
    Object.values(bad.languages)[0].code = 'fr:NOT-IN-CODES';
    const v = await c.req('PUT', `${url}france`, { version: r.data.version, variants: [{ design: to, data: bad }] });
    assert.equal(v.status, 422);
    assert.match(v.data.error.details[0].path, /jurisdictions\.france\.languages/);

    // 5. add a country that had no entry, then remove it
    const add = await c.req('PUT', `${url}atlantis`, { version: r.data.version, variants: [{ design: 0, data: { countryCode: 'at', languages: { en: { code: 'at:ZZ1', codes: ['at:ZZ1'], text: null, description: null } }, additional: { top: [], bottom: [] }, osm: { traffic_sign: ['AT:ZZ1'] } } }] });
    assert.equal(add.status, 200);
    assert.equal((await c.req('GET', '/api/v1/signs?q=at:zz1')).data.total, 1);
    const rm = await c.req('PUT', `${url}atlantis`, { version: add.data.version, variants: [] });
    assert.deepEqual(rm.data.variants, []);

    // 6. stale version
    assert.equal((await c.req('PUT', `${url}france`, { version: 1, variants: [] })).status, 409);
    // 7. visitors cannot write
    assert.equal((await new Client().req('PUT', `${url}france`, { version: rm.data.version, variants: [] })).status, 401);
  });

  test('export returns the full_database.json format', async () => {
    const r = await new Client().req('GET', '/api/v1/export');
    const arr = r.data;
    assert.ok(arr.length >= 3);
    assert.ok(arr.every((e) => validateEntry(e).length === 0));
  });

  test('form posts are refused (JSON only)', async () => {
    const r = await new Client().req('POST', '/api/v1/auth/login', 'email=a&password=b', { 'Content-Type': 'application/x-www-form-urlencoded' });
    assert.equal(r.status, 415);
  });
});

describe('images and static files', () => {
  test('upload: unsafe SVG refused, valid PNG filed under the sign category', async () => {
    const c = new Client();
    await signUp(c, 'erin@example.org', 'Erin', 'erin long password');
    const evil = new FormData();
    evil.append('code', 'be:B1');
    evil.append('file', new Blob(['<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>']), 'x.svg');
    assert.equal((await c.req('POST', '/api/v1/images', evil)).data.error.code, 'unsafe_svg');
    // a big photo is scaled down and converted to WebP, without its metadata
    const photo = await sharp({ create: { width: 3000, height: 2000, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 40 } } })
      .jpeg({ quality: 95 }).withExif({ IFD0: { Artist: 'someone' } }).toBuffer();
    const jpg = new FormData();
    jpg.append('code', 'be:B1');
    jpg.append('file', new Blob([photo]), 'x.jpg');
    const r = await c.req('POST', '/api/v1/images', jpg);
    assert.equal(r.status, 201);
    assert.equal(r.data.path, 'be_belgium/b_priority_signs/vienna/BE-B1.webp');
    assert.ok(r.data.bytes < r.data.original_bytes);
    const img = await fetch(base + r.data.url);
    assert.equal(img.headers.get('content-type'), 'image/webp');
    assert.match(img.headers.get('content-security-policy'), /sandbox/);
    const meta = await sharp(Buffer.from(await img.arrayBuffer())).metadata();
    assert.deepEqual([meta.width, meta.height, meta.exif], [2000, 1333, undefined]);
    // a truncated file is refused
    const broken = new FormData();
    broken.append('code', 'be:B1');
    broken.append('file', new Blob([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')]), 'x.png');
    assert.equal((await c.req('POST', '/api/v1/images', broken)).data.error.code, 'unsupported_image');
    // SVG: editor data and comments are dropped
    const svg = new FormData();
    svg.append('code', 'be:B1');
    svg.append('file', new Blob(['<?xml version="1.0"?>\n<!-- made with Inkscape -->\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" inkscape:version="1.3">\n  <metadata><x/></metadata>\n  <rect width="10" height="10" inkscape:label="r"/>\n</svg>\n']), 'x.svg');
    const rs = await c.req('POST', '/api/v1/images', svg);
    assert.equal(await (await fetch(base + rs.data.url)).text(), '<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>');
  });
  test('a code "sign+panel" without its own picture shows the two pictures stacked', async () => {
    const r = await new Client().req('GET', `/api/v1/images?code=${encodeURIComponent('be:B1+M2')}`);
    assert.deepEqual(r.data.images, ['/media/%40stack/be%3AB1%2BM2.svg']);
    const img = await fetch(base + r.data.images[0]);
    assert.equal(img.status, 200);
    assert.match(img.headers.get('content-security-policy'), /sandbox/);
    const body = await img.text();
    assert.equal(body.match(/<image /g).length, 2);
    assert.match(body, /data:image\/svg\+xml;base64,/);
    assert.equal((await new Client().req('GET', `/api/v1/images?code=${encodeURIComponent('be:B1+NOPE')}`)).data.images.length, 0);
  });
  test('pictures of a code: the last upload comes first, one can be hidden, shown again or made main', async () => {
    const c = new Client();
    assert.equal((await c.req('POST', '/api/v1/auth/login', { email: 'erin@example.org', password: 'erin long password' })).status, 200);
    const code = encodeURIComponent('be:B1');
    let all = (await c.req('GET', `/api/v1/images?code=${code}&all=1`)).data.all;
    assert.ok(all.length >= 3);
    assert.match(all[0].path, /BE-B1_upload\d+\.svg$/); // the SVG uploaded last replaced the picture shown
    const original = 'be_belgium/b_priority_signs/vienna/BE-B1.svg';
    assert.equal((await new Client().req('POST', '/api/v1/images/choice', { code: 'be:B1', path: original, action: 'main' })).status, 401);
    assert.equal((await c.req('POST', '/api/v1/images/choice', { code: 'be:B1', path: 'be_belgium/elsewhere.svg', action: 'main' })).status, 404);
    assert.equal((await c.req('POST', '/api/v1/images/choice', { code: 'be:B1', path: original, action: 'erase' })).status, 400);
    let r = await c.req('POST', '/api/v1/images/choice', { code: 'be:B1', path: original, action: 'main' });
    assert.equal(r.data.all[0].path, original);
    r = await c.req('POST', '/api/v1/images/choice', { code: 'be:B1', path: original, action: 'hide' });
    assert.ok(!r.data.images.some((u) => u.endsWith('/BE-B1.svg')));
    assert.ok(r.data.all.find((x) => x.path === original).hidden);
    assert.ok(!(await new Client().req('GET', `/api/v1/images?code=${code}`)).data.images.some((u) => u.endsWith('/BE-B1.svg')));
    r = await c.req('POST', '/api/v1/images/choice', { code: 'be:B1', path: original, action: 'show' });
    assert.ok(r.data.images.some((u) => u.endsWith('/BE-B1.svg')));
    all = r.data.all;
    assert.ok(all.every((x) => !x.hidden));
  });
  test('a picture transferred to another code: hidden for the first, the main one of the second', async () => {
    const c = new Client();
    assert.equal((await c.req('POST', '/api/v1/auth/login', { email: 'erin@example.org', password: 'erin long password' })).status, 200);
    const original = 'be_belgium/b_priority_signs/vienna/BE-B1.svg';
    assert.equal((await new Client().req('POST', '/api/v1/images/transfer', { path: original, from: 'be:B1', to: 'at:23' })).status, 401);
    assert.equal((await c.req('POST', '/api/v1/images/transfer', { path: original, from: 'be:B1', to: 'zz:none' })).status, 404);
    assert.equal((await c.req('POST', '/api/v1/images/transfer', { path: 'be_belgium/elsewhere.svg', from: 'be:B1', to: 'at:23' })).status, 404);
    const r = await c.req('POST', '/api/v1/images/transfer', { path: original, from: 'be:B1', to: 'at:23' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.ok(r.data.from.all.find((x) => x.path === original).hidden);
    assert.match(r.data.to.images[0], /BE-B1\.svg$/);
    assert.match((await new Client().req('GET', '/api/v1/images?code=at%3A23')).data.images[0], /BE-B1\.svg$/);
    // back as it was, for the next tests
    await c.req('POST', '/api/v1/images/choice', { code: 'be:B1', path: original, action: 'show' });
    await c.req('POST', '/api/v1/images/choice', { code: 'at:23', path: original, action: 'hide' });
  });
  test('a picture named exactly after the code wins over a code that only differs by its dots', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmx-img-'));
    fs.mkdirSync(path.join(dir, 'ru_russia', 'a'), { recursive: true });
    for (const f of ['RU-1.31.svg', 'RU-1.3.1.svg']) fs.writeFileSync(path.join(dir, 'ru_russia', 'a', f), '<svg/>');
    const idx = new ImageIndex(dir, new Set(['ru']));
    assert.deepEqual(idx.lookup('ru:1.31'), ['ru_russia/a/RU-1.31.svg']);
    assert.deepEqual(idx.lookup('ru:1.3.1'), ['ru_russia/a/RU-1.3.1.svg']);
    assert.deepEqual(idx.lookup('ru:1-31'), ['ru_russia/a/RU-1.3.1.svg', 'ru_russia/a/RU-1.31.svg']); // no exact name: the loose match
    fs.rmSync(dir, { recursive: true, force: true });
  });
  test('official Vienna models: listed on the sign, used as thumbnail, served sandboxed', async () => {
    const s = (await sign(new Client(), 'VIENNA:B-01.1')).data;
    // named after the design labels of full_database.json; files that do not follow the scheme are ignored
    assert.deepEqual(s.vienna_images.map((i) => i.name).sort(),
      ['B-01.1_circle_green_none_white.svg', 'B-01.1_inverted-triangle_white_red_none.svg', 'B-01.1_inverted-triangle_yellow_red_none.svg']);
    const byName = Object.fromEntries(s.vienna_images.map((i) => [i.name, i]));
    assert.deepEqual(byName['B-01.1_inverted-triangle_white_red_none.svg'].designs, [0]);
    assert.deepEqual(byName['B-01.1_inverted-triangle_yellow_red_none.svg'].designs, [1]);
    assert.deepEqual(byName['B-01.1_circle_green_none_white.svg'].designs, []);
    assert.equal(byName['B-01.1_inverted-triangle_yellow_red_none.svg'].labels.background_color, 'yellow');
    const list = (await new Client().req('GET', '/api/v1/signs?q=give%20way')).data;
    assert.equal(list.items[0].thumbnail.official, true);
    const img = await fetch(base + s.vienna_images[0].url);
    assert.equal(img.status, 200);
    assert.match(img.headers.get('content-security-policy'), /sandbox/);
    assert.equal((await fetch(`${base}/vienna-media/..%2F..%2Ftest.sqlite3`)).status, 404);
  });
  test('path traversal is impossible', async () => {
    for (const p of ['/media/..%2F..%2Ftest.sqlite3', '/media/%2e%2e/%2e%2e/etc/passwd.svg', '/..%2F..%2Fpackage.json']) {
      const r = await fetch(base + p);
      assert.notEqual(r.status, 200, p);
    }
  });
  test('front-end is served with a strict CSP', async () => {
    const r = await fetch(`${base}/`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
  });
});

describe('national signs (units) and additional panels', () => {
  const unit = (ref, loc, jur) => `/api/v1/signs/${encodeURIComponent(ref)}/units/${loc}/${jur}`;
  const be = (code) => ({ countryCode: 'be', languages: { fr: { code, codes: [code], text: null, description: null } }, additional: { top: [], bottom: [] }, osm: { traffic_sign: [] } });
  let c;

  test('read a unit: data, places it can go, Convention panels', async () => {
    c = new Client();
    await signUp(c, 'una@example.org', 'Una', 'una long password');
    const v = (await c.req('GET', unit('VIENNA:B-01.1', 'd0', 'belgium'))).data;
    assert.equal(v.exists, true);
    assert.equal(v.data.countryCode, 'be');
    assert.deepEqual(v.locations.map((l) => l.loc), ['d0', 'd1', 'r0']);
    assert.deepEqual(v.convention_panels.bottom[0].reference, ['VIENNA:H-01.1', 'VIENNA:H-08.1']);
    const empty = (await c.req('GET', unit('VIENNA:B-01.1', 'd1', 'belgium'))).data;
    assert.equal(empty.exists, false);
    assert.equal((await c.req('GET', unit('VIENNA:B-01.1', 'd9', 'belgium'))).status, 404);
    assert.equal((await c.req('GET', unit('VIENNA:B-01.1', 'x1', 'belgium'))).status, 400);
  });

  test('panels: list per country, checks, refused on save when invalid', async () => {
    const panel = structuredClone(fixture.find((x) => x.reference === 'OTHER:A27'));
    Object.assign(panel, { reference: 'OTHER:HTEST', category: 'OTHER-H', name: { en: 'Distance panel' } });
    panel.officialSign.designs[0].jurisdictions = { belgium: be('be:M2') };
    assert.equal((await c.req('POST', '/api/v1/signs', { data: panel })).status, 201);

    const list = (await c.req('GET', '/api/v1/panels?country=be')).data.items;
    assert.ok(list.some((p) => p.value === 'be:M2' && p.national));
    assert.ok(!(await c.req('GET', '/api/v1/panels?country=fr')).data.items.some((p) => p.value === 'be:M2'));

    const chk = (await c.req('POST', '/api/v1/panels/check', {
      reference: 'VIENNA:B-01.1', country_code: 'be', additional: { bottom: [{ index: 1, reference: ['be:M2', 'be:NOPE', 'fr:B14'] }] },
    })).data;
    assert.equal(chk.ok, false);
    assert.deepEqual(chk.checks.map((x) => x.level), ['warning', 'error', 'error']); // be:M2 not in the Convention's list for B-01.1
    assert.match(chk.checks[2].message, /another country/);

    const v = (await c.req('GET', unit('VIENNA:B-01.1', 'd0', 'belgium'))).data;
    const data = structuredClone(v.data);
    data.additional.bottom = [{ index: 1, reference: ['be:NOPE'] }];
    const bad = await c.req('PUT', unit('VIENNA:B-01.1', 'd0', 'belgium'), { version: v.version, data });
    assert.equal(bad.status, 422);
    assert.equal(bad.data.error.code, 'invalid_panels');
    assert.match(bad.data.error.details[0].path, /designs\[0\]\.jurisdictions\.belgium\.additional\.bottom\[0\]\.reference\[0\]/);

    data.additional.bottom = [{ index: 1, reference: ['be:M2'] }];
    const ok = await c.req('PUT', unit('VIENNA:B-01.1', 'd0', 'belgium'), { version: v.version, data });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.data.data.additional.bottom[0].reference, ['be:M2']);
    assert.equal(ok.data.panel_checks[0].level, 'warning');
    assert.equal((await c.req('PUT', unit('VIENNA:B-01.1', 'd0', 'belgium'), { version: v.version, data })).status, 409, 'stale version');
    assert.equal((await new Client().req('PUT', unit('VIENNA:B-01.1', 'd0', 'belgium'), { version: ok.data.version, data })).status, 401);
  });

  test('move a unit within the sign, to a related sign and to another sign; remove it', async () => {
    let v = (await c.req('GET', unit('VIENNA:B-01.1', 'd0', 'belgium'))).data;
    let r = await c.req('POST', `${unit('VIENNA:B-01.1', 'd0', 'belgium')}/move`, { version: v.version, to: { loc: 'd1' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.target.exists, true);
    assert.equal(r.data.target.data.additional.bottom[0].reference[0], 'be:M2', 'panels move with the sign');
    assert.equal((await c.req('GET', unit('VIENNA:B-01.1', 'd0', 'belgium'))).data.exists, false);
    assert.equal((await c.req('POST', `${unit('VIENNA:B-01.1', 'd1', 'belgium')}/move`, { version: r.data.version, to: { loc: 'd1' } })).status, 400);
    // a country already present at the target is refused
    assert.equal((await c.req('POST', `${unit('VIENNA:B-01.1', 'd1', 'belgium')}/move`, { version: r.data.version, to: { reference: 'VIENNA:C-14.1', loc: 'd0' } })).status, 409);

    // the related sign already has a Belgian sign
    assert.equal((await c.req('POST', `${unit('VIENNA:B-01.1', 'd1', 'belgium')}/move`, { version: r.data.version, to: { loc: 'r0' } })).status, 409);
    const nor = await c.req('POST', `${unit('VIENNA:B-01.1', 'd0', 'norway')}/move`, { version: r.data.version, to: { loc: 'r0' } });
    assert.equal(nor.status, 200);
    v = (await sign(c, 'VIENNA:B-01.1')).data;
    assert.ok(v.data.relatedSigns[0].jurisdictions.norway);
    assert.ok(!v.data.officialSign.designs[0].jurisdictions.norway);

    r = await c.req('POST', `${unit('VIENNA:B-01.1', 'd1', 'belgium')}/move`, { version: v.version, to: { reference: 'VIENNA:C-14.1', loc: 'd2' } });
    assert.equal(r.status, 200);
    assert.ok((await sign(c, 'VIENNA:C-14.1')).data.data.officialSign.designs[2].jurisdictions.belgium);
    assert.ok(!(await sign(c, 'VIENNA:B-01.1')).data.data.officialSign.designs[1].jurisdictions.belgium);
    const hist = (await c.req('GET', '/api/v1/signs/VIENNA%3AC-14.1/revisions')).data.revisions[0];
    assert.match(hist.comment, /moved from VIENNA:B-01\.1/);

    const t = (await sign(c, 'VIENNA:C-14.1')).data;
    const del = await c.req('DELETE', unit('VIENNA:C-14.1', 'd2', 'belgium'), { version: t.version });
    assert.equal(del.status, 200);
    assert.ok(!(await sign(c, 'VIENNA:C-14.1')).data.data.officialSign.designs[2].jurisdictions.belgium);
  });
});

describe('account deletion, robots and backups', () => {
  test('a robot filling the hidden field gets the usual answer and no email', async () => {
    const before = mails.length;
    const r = await new Client().req('POST', '/api/v1/auth/register', { email: 'bot@example.org', display_name: 'Bot', website: 'http://spam' });
    assert.equal(r.status, 202);
    assert.equal(mails.length, before);
    assert.equal(db.prepare('SELECT 1 FROM users WHERE email=?').get('bot@example.org'), undefined);
  });

  test('backups hold only the changes since the previous one, and restore them', async () => {
    const first = runBackup(db, config); // everything done by the tests so far
    assert.ok(first.file && first.revisions > 0);
    assert.equal(runBackup(db, config).file, null); // nothing new
    const c = new Client();
    await signUp(c, 'zoe@example.org', 'Zoe', 'zoe long password!');
    const s = (await sign(c, 'VIENNA:B-01.1')).data;
    s.data.name = { ...s.data.name, en: 'Give way (backup test)' };
    assert.equal((await c.req('PUT', '/api/v1/signs/VIENNA%3AB-01.1', { data: s.data, version: s.version })).status, 200);
    const second = runBackup(db, config);
    assert.deepEqual([second.revisions, second.users], [1, 1]);

    // a fresh database with only the imported signs gets the edit, its author and the uploads back
    const other = openDatabase(path.join(tmp, 'restored.sqlite3'));
    const ts = now();
    for (const e of fixture) {
      storeSign(other, e, { version: 1, userId: null, ts, insert: true });
      addRevision(other, { reference: e.reference, version: 1, action: 'import', entry: e, ts });
    }
    const files = fs.readdirSync(config.backupDir).map((f) => path.join(config.backupDir, f));
    const r = restoreBackups(other, config, files);
    assert.ok(r.revisions > 1 && r.users >= 1);
    const row = other.prepare('SELECT data, version FROM signs WHERE reference=?').get('VIENNA:B-01.1');
    assert.equal(JSON.parse(row.data).name.en, 'Give way (backup test)');
    assert.equal(row.version, s.version + 1);
    assert.equal(other.prepare('SELECT password_hash FROM users WHERE email=?').get('zoe@example.org').password_hash, '');
    assert.deepEqual(restoreBackups(other, config, files), { revisions: 0, images: 0, users: 0 }); // idempotent
    other.close();
  });

  test('deleting one\'s account keeps the edits without the name; the last admin cannot', async () => {
    const c = new Client();
    await c.req('POST', '/api/v1/auth/login', { email: 'zoe@example.org', password: 'zoe long password!' });
    const id = (await c.req('GET', '/api/v1/auth/me')).data.user.id;
    assert.equal((await c.req('DELETE', '/api/v1/auth/me', { password: 'wrong password' })).data.error.code, 'invalid_credentials');
    const r = await c.req('DELETE', '/api/v1/auth/me', { password: 'zoe long password!' });
    assert.equal(r.status, 200);
    assert.equal(db.prepare('SELECT 1 FROM users WHERE id=?').get(id), undefined);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM revisions WHERE user_id=?').get(id).n, 0);
    assert.ok(db.prepare("SELECT COUNT(*) AS n FROM revisions WHERE user_id IS NULL AND action='update'").get().n > 0);
    assert.equal((await c.req('GET', '/api/v1/auth/me')).data.user, null);
    // the only administrator
    db.prepare('INSERT INTO users (email, display_name, password_hash, role, created_at) VALUES (?,?,?,?,?)')
      .run('boss@example.org', 'Boss', await hashPassword('boss long password'), 'admin', now());
    const a = new Client();
    await a.req('POST', '/api/v1/auth/login', { email: 'boss@example.org', password: 'boss long password' });
    assert.equal((await a.req('DELETE', '/api/v1/auth/me', { password: 'boss long password' })).data.error.code, 'last_admin');
  });
});

describe('wikidata', () => {
  test('editors look an ID up and save it on the sign or a design', async () => {
    assert.equal((await new Client().req('GET', '/api/v1/wikidata/Q42')).status, 401); // not a public proxy
    const c = new Client();
    await signUp(c, 'wiki@example.org', 'Wiki', 'wiki long password');
    const r = await c.req('GET', '/api/v1/wikidata/q42?lang=fr');
    assert.deepEqual(r.data, { id: 'Q42', label: 'cédez le passage', description: 'traffic sign', url: 'https://www.wikidata.org/wiki/Q42' });
    assert.equal((await c.req('GET', '/api/v1/wikidata/Q999')).data.error.code, 'wikidata_not_found');
    assert.equal((await c.req('GET', '/api/v1/wikidata/hello')).data.error.code, 'invalid_wikidata');

    const s = (await sign(c, 'VIENNA:B-01.1')).data;
    const data = structuredClone(s.data);
    data.wikidata = 'Q42';
    data.officialSign.designs[0].wikidata = 'Q43';
    const put = await c.req('PUT', '/api/v1/signs/VIENNA%3AB-01.1', { data, version: s.version, comment: 'Wikidata (sign): Q42' });
    assert.equal(put.status, 200);
    const after = (await sign(c, 'VIENNA:B-01.1')).data.data;
    assert.deepEqual([after.wikidata, after.officialSign.designs[0].wikidata], ['Q42', 'Q43']);
    data.wikidata = 'Q12x';
    assert.equal((await c.req('PUT', '/api/v1/signs/VIENNA%3AB-01.1', { data, version: s.version + 1 })).status, 422); // schema: Q + digits
  });
});

describe('daily email cap', () => {
  test('once the cap is reached: same refusal for every address, no account created, forms warned', async () => {
    const c = new Client();
    assert.equal((await c.req('GET', '/api/v1/auth/mail-status')).data.available, true);
    const sentSoFar = db.prepare("SELECT COUNT(*) AS n FROM rate_events WHERE bucket='mail-day'").get().n;
    assert.ok(sentSoFar > 0); // every email sent by the earlier tests was counted
    const saved = config.mailDailyLimit;
    config.mailDailyLimit = sentSoFar;
    try {
      assert.equal((await c.req('GET', '/api/v1/auth/mail-status')).data.available, false);
      const before = mails.length;
      const r = await c.req('POST', '/api/v1/auth/register', { email: 'late@example.org', display_name: 'Late' });
      assert.equal(r.status, 503);
      assert.equal(r.data.error.code, 'mail_quota_reached');
      assert.equal(db.prepare('SELECT 1 FROM users WHERE email=?').get('late@example.org'), undefined);
      // known and unknown addresses get exactly the same answer
      const known = await c.req('POST', '/api/v1/auth/forgot-password', { email: 'alice@example.org' });
      const unknown = await c.req('POST', '/api/v1/auth/forgot-password', { email: 'nobody@example.org' });
      assert.deepEqual([known.status, known.data], [unknown.status, unknown.data]);
      assert.equal(mails.length, before);
    } finally {
      config.mailDailyLimit = saved;
    }
    assert.equal((await c.req('GET', '/api/v1/auth/mail-status')).data.available, true);
  });
});

describe('flags', () => {
  test('a country flag, its country\'s flag for a subdivision, 404 otherwise', async () => {
    const fr = await fetch(`${base}/flags/fr.svg`);
    assert.equal(fr.status, 200);
    assert.match(fr.headers.get('content-type'), /image\/svg\+xml/);
    assert.match(fr.headers.get('content-security-policy'), /sandbox/);
    const on = await (await fetch(`${base}/flags/ca-on.svg`)).text();
    assert.equal(on, await (await fetch(`${base}/flags/ca.svg`)).text());
    assert.equal((await fetch(`${base}/flags/zz.svg`)).status, 404);
    assert.equal((await fetch(`${base}/flags/..%2Fpackage.svg`)).status, 404);
  });
});

describe('pace of API clients', () => {
  test('scripts get one request per second; the site\'s own pages are not counted', async () => {
    const saved = config.apiRatePerSecond;
    config.apiRatePerSecond = 1;
    try {
      // a script (no Sec-Fetch-Site header), by IP
      assert.equal((await fetch(`${base}/api/v1/meta/vocabularies`)).status, 200);
      const second = await fetch(`${base}/api/v1/meta/vocabularies`);
      assert.equal(second.status, 429);
      assert.equal((await second.json()).error.code, 'too_many_requests');
      assert.equal(second.headers.get('retry-after'), '1');
      assert.equal(second.headers.get('ratelimit-policy'), '1;w=1');
      // the site's pages: the browser marks them same-origin
      const page = { headers: { 'Sec-Fetch-Site': 'same-origin' } };
      for (let i = 0; i < 5; i++) assert.equal((await fetch(`${base}/api/v1/meta/vocabularies`, page)).status, 200);
      // images and the front-end are not paced
      assert.equal((await fetch(`${base}/flags/fr.svg`)).status, 200);
      // a second later, the script may call again
      await new Promise((r) => setTimeout(r, 1050));
      assert.equal((await fetch(`${base}/api/v1/meta/vocabularies`)).status, 200);
    } finally {
      config.apiRatePerSecond = saved;
    }
  });
});

describe('missing pictures from Wikimedia', () => {
  test('downloads, checks, files and records them; failures wait before a retry', async () => {
    // a sign whose Belgian version has a Commons link but no picture yet
    const e = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    e.reference = 'OTHER:B9001';
    e.category = 'OTHER-B';
    e.officialSign.designs = [e.officialSign.designs[0]];
    const jur = Object.values(e.officialSign.designs[0].jurisdictions)[0];
    for (const l of Object.values(jur.languages)) { l.code = 'be:B901'; l.codes = ['be:B901']; }
    jur.sources = [{ file: 'x', url: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Belgian_road_sign_B901.svg' }];
    e.relatedSigns = [{ ...structuredClone(e.officialSign.designs[0]), reference: 'be:B902', name: { en: 'x' } }];
    const rel = Object.values(e.relatedSigns[0].jurisdictions)[0];
    for (const l of Object.values(rel.languages)) { l.code = 'be:B902'; l.codes = ['be:B902']; }
    rel.sources = [{ file: 'y', url: 'https://example.org/not-commons.svg' }];
    storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
    assert.deepEqual(missingImages(db, app.images).map((m) => m.code).filter((c) => c.startsWith('be:B90')), ['be:B901']); // only Commons links

    const realFetch = globalThis.fetch;
    const asked = [];
    globalThis.fetch = async (url, opts) => {
      if (!String(url).startsWith('https://upload.wikimedia.org/')) return realFetch(url, opts);
      asked.push({ url: String(url), ua: opts.headers['User-Agent'] });
      return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><!-- c --><rect width="10" height="10"/></svg>',
        { status: 200, headers: { 'content-type': 'image/svg+xml' } });
    };
    try {
      const r = await fetchMissingImages({ db, images: app.images, config });
      assert.ok(r.done >= 1);
      assert.match(asked[0].ua, /^Panomatix\//);
      const hit = app.images.lookup('be:B901');
      assert.equal(hit.length, 1);
      assert.match(hit[0], /^be_belgium\/.+\/other\/BE-B901\.svg$/);
      assert.equal(db.prepare("SELECT status FROM image_fetches WHERE code='be:B901'").get().status, 'ok');
      assert.ok(db.prepare("SELECT 1 FROM images WHERE code='be:B901'").get()); // carried by the backups
      // nothing left to do for it
      assert.ok(!missingImages(db, app.images).some((m) => m.code === 'be:B901'));
      // a failure is recorded and not retried before the delay
      globalThis.fetch = async () => new Response('nope', { status: 404 });
      e.reference = 'OTHER:B9003';
      for (const l of Object.values(jur.languages)) { l.code = 'be:B903'; l.codes = ['be:B903']; }
      e.relatedSigns = [];
      storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
      const r2 = await fetchMissingImages({ db, images: app.images, config });
      assert.equal(db.prepare("SELECT status FROM image_fetches WHERE code='be:B903'").get().status, 'failed');
      assert.ok(r2.failed >= 1);
      const r3 = await fetchMissingImages({ db, images: app.images, config });
      assert.equal(r3.done + r3.failed, 0);
    } finally {
      globalThis.fetch = realFetch;
      db.prepare("DELETE FROM signs WHERE reference IN ('OTHER:B9001','OTHER:B9003')").run();
    }
  });
});

describe('empty designs of signs outside the Convention', () => {
  test('the design an OTHER sign\'s last country leaves is removed; Convention designs stay', async () => {
    const c = new Client();
    await signUp(c, 'pruner@example.org', 'Pruner', 'pruner long password');
    const base0 = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const d0 = base0.officialSign.designs[0];
    const [jk, jur] = Object.entries(d0.jurisdictions)[0];
    const e = structuredClone(base0);
    e.reference = 'OTHER:B9100';
    e.category = 'OTHER-B';
    e.relatedSigns = [];
    // three designs, one country each
    e.officialSign.designs = [0, 1, 2].map((n) => ({ ...structuredClone(d0), jurisdictions: { [`${jk}${n}`]: structuredClone(jur) } }));
    storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
    const read = async () => (await sign(c, 'OTHER:B9100')).data;
    // removing the only country of design 1 removes design 1
    let s = await read();
    let r = await c.req('DELETE', `/api/v1/signs/OTHER%3AB9100/units/d1/${jk}1`, { version: s.version });
    assert.equal(r.status, 200);
    s = await read();
    assert.deepEqual(s.data.officialSign.designs.map((d) => Object.keys(d.jurisdictions)), [[`${jk}0`], [`${jk}2`]]);
    // moving design 0's only country into the last design: design 0 goes, the answer points at the new index
    r = await c.req('POST', `/api/v1/signs/OTHER%3AB9100/units/d0/${jk}0/move`, { version: s.version, to: { loc: 'd1' } });
    assert.equal(r.status, 200);
    assert.equal(r.data.loc, 'd0');
    s = await read();
    assert.deepEqual(s.data.officialSign.designs.map((d) => Object.keys(d.jurisdictions).sort()), [[`${jk}0`, `${jk}2`]]);
    const hist = (await c.req('GET', '/api/v1/signs/OTHER%3AB9100/revisions')).data;
    assert.ok(JSON.stringify(hist).includes('empty design 1 removed'));
    // a Convention design keeps living without any country
    const v = (await sign(c, 'VIENNA:B-01.1')).data;
    const vd = Object.keys(v.data.officialSign.designs[1]?.jurisdictions ?? {});
    if (vd.length === 1) {
      const rv = await c.req('DELETE', `/api/v1/signs/VIENNA%3AB-01.1/units/d1/${vd[0]}`, { version: v.version });
      assert.equal(rv.status, 200);
      assert.equal((await sign(c, 'VIENNA:B-01.1')).data.data.officialSign.designs.length, v.data.officialSign.designs.length);
    }
    db.prepare("DELETE FROM signs WHERE reference='OTHER:B9100'").run();
  });

  test('a move can create the design it goes to, only when it succeeds', async () => {
    const c = new Client();
    await signUp(c, 'creator@example.org', 'Creator', 'creator long password');
    const e = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const d0 = e.officialSign.designs[0];
    const jur = Object.values(d0.jurisdictions)[0];
    e.reference = 'OTHER:B9200';
    e.category = 'OTHER-B';
    e.relatedSigns = [];
    e.officialSign.designs = [{ ...structuredClone(d0), jurisdictions: { aland: { ...structuredClone(jur), countryCode: 'ax' }, borduria: { ...structuredClone(jur), countryCode: 'xa' }, syldavia: { ...structuredClone(jur), countryCode: 'xb' } } }];
    storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
    const read = async () => (await sign(c, 'OTHER:B9200')).data;
    const move = (body) => c.req('POST', '/api/v1/signs/OTHER%3AB9200/units/move', body);
    const same = { shape: d0.shape, background_color: d0.background_color, border_color: d0.border_color, symbol_color: d0.symbol_color, band: d0.band, band_color: d0.band_color, prohibition_bar: d0.prohibition_bar, bar_continuity: d0.bar_continuity };
    let s = await read();
    const body = (labels) => ({ version: s.version, from: 'd0', jurs: ['aland', 'borduria'], to: { loc: 'new', labels } });
    assert.equal((await move(body({ shape: 'diamond' }))).status, 400);
    assert.equal((await move(body(same))).status, 409);
    assert.equal((await move(body({ shape: 'nonsense', background_color: 'yellow' }))).status, 422);
    assert.equal((await read()).data.officialSign.designs.length, 1);
    let r = await move(body({ shape: 'diamond', background_color: 'yellow' }));
    assert.equal(r.status, 200);
    assert.equal(r.data.loc, 'd1');
    s = await read();
    assert.deepEqual(s.data.officialSign.designs.map((d) => Object.keys(d.jurisdictions).sort()), [['syldavia'], ['aland', 'borduria']]);
    assert.equal(s.data.officialSign.designs[1].shape, 'diamond');
    // one country, the design it leaves is emptied and removed: the answer gives the new design's place
    r = await c.req('POST', '/api/v1/signs/OTHER%3AB9200/units/d0/syldavia/move', { version: s.version, to: { loc: 'new', labels: { shape: 'circle', background_color: 'white' } } });
    assert.equal(r.status, 200);
    assert.equal(r.data.loc, 'd1');
    assert.equal(r.data.target.exists, true);
    assert.equal((await read()).data.officialSign.designs.length, 2);
    db.prepare("DELETE FROM signs WHERE reference='OTHER:B9200'").run();
  });
});

describe('reclassification changeset', () => {
  test('applies reviewed Vienna reference and design, rejecting stale or invalid destinations', () => {
    const isolated = openDatabase(':memory:');
    try {
      const target = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
      const source = structuredClone(target);
      source.reference = 'OTHER:B9300';
      source.category = 'OTHER-B';
      source.relatedSigns = [];
      const [jurKey, jur] = Object.entries(source.officialSign.designs[0].jurisdictions)[0];
      jur.languages = { fr: { code: 'fr:B9300', codes: ['fr:B9300'], text: null, description: null } };
      source.officialSign.designs = [{ ...source.officialSign.designs[0], jurisdictions: { [jurKey]: jur } }];
      target.officialSign.designs = [
        { ...target.officialSign.designs[0], jurisdictions: {} },
        { ...structuredClone(target.officialSign.designs[0]), jurisdictions: {} },
      ];
      for (const entry of [source, target]) {
        normalizeEntry(entry);
        storeSign(isolated, entry, { version: 1, userId: null, ts: now(), insert: true });
      }
      const changeset = {
        versions: { [source.reference]: 1, [target.reference]: 1 },
        ops: [{ id: 'a1', type: 'attach', auto: false, confidence: 0.9, from: source.reference,
          into: 'VIENNA:B-99.1', units: [{ code: 'fr:B9300', design: 0 }] }],
      };
      const run = (override) => applyChangeset(isolated, changeset, { approved: ['a1'], overrides: { a1: override } });
      assert.equal(run({ into: target.reference, design: 2 }).skipped.length, 1);
      isolated.prepare('UPDATE signs SET version=2 WHERE reference=?').run(target.reference);
      assert.equal(run({ into: target.reference, design: 1 }).skipped.length, 1);
      isolated.prepare('UPDATE signs SET version=1 WHERE reference=?').run(target.reference);
      assert.equal(run({ into: target.reference, design: 1 }).applied, 1);
      const saved = JSON.parse(isolated.prepare('SELECT data FROM signs WHERE reference=?').get(target.reference).data);
      assert.equal(saved.officialSign.designs[0].jurisdictions[jurKey], undefined);
      assert.equal(saved.officialSign.designs[1].jurisdictions[jurKey].languages.fr.code, 'fr:B9300');
    } finally {
      isolated.close();
    }
  });

  test('merges into the lowest OTHER, fills empty descriptions only, leaves signs edited meanwhile alone, then renumbers', () => {
    const db = openDatabase(':memory:');
    const tpl = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const d0 = tpl.officialSign.designs[0];
    const [, jur] = Object.entries(d0.jurisdictions)[0];
    const make = (ref, cc, key, code) => {
      const e = structuredClone(tpl);
      e.reference = ref;
      e.category = 'OTHER-B';
      e.relatedSigns = [];
      const j = structuredClone(jur);
      j.countryCode = cc;
      j.languages = { xx: { code, codes: [code], text: null, description: null } };
      j.languages = { [cc]: j.languages.xx };
      e.officialSign.designs = [{ ...structuredClone(d0), jurisdictions: { [key]: j } }];
      normalizeEntry(e);
      storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
    };
    make('OTHER:B9201', 'be', 'belgium', 'be:B951');
    make('OTHER:B9205', 'nl', 'netherlands', 'nl:B951');
    make('OTHER:B9209', 'lu', 'luxembourg', 'lu:B951');
    const labels = { shape: d0.shape, background_color: d0.background_color, border_color: d0.border_color };
    const changeset = {
      versions: { 'OTHER:B9201': 1, 'OTHER:B9205': 1, 'OTHER:B9209': 1 },
      ops: [
        { id: 'm1', type: 'merge', auto: true, confidence: 0.99, from: 'OTHER:B9205', into: 'OTHER:B9201', units: [{ code: 'nl:B951', design: 0, labels }] },
        { id: 'm2', type: 'merge', auto: true, confidence: 0.99, from: 'OTHER:B9209', into: 'OTHER:B9201', units: [{ code: 'lu:B951', design: 0, labels }] },
        { id: 'd1', type: 'describe', auto: true, confidence: 1, reference: 'OTHER:B9205', items: [{ code: 'nl:B951', native: { nl: 'Voorrangskruispunt' }, en: 'Priority crossroads' }] },
      ],
    };
    // someone edits OTHER:B9209 on the site in the meantime
    db.prepare("UPDATE signs SET version=2 WHERE reference='OTHER:B9209'").run();
    const r = applyChangeset(db, changeset);
    assert.equal(r.applied, 2);
    assert.deepEqual(r.skipped.map((x) => x.id), ['m2']);
    assert.deepEqual(r.deleted, ['OTHER:B9205']);
    // then numbered by countries: B9201 (2 countries) is B1, B9209 B2, the deleted B9205 B-deleted-1
    assert.equal(r.renumbered, 3);
    const target = JSON.parse(db.prepare("SELECT data FROM signs WHERE reference='OTHER:B1'").get().data);
    const nl = target.officialSign.designs[0].jurisdictions.netherlands;
    assert.equal(nl.languages.nl.description, 'Voorrangskruispunt'); // found by its code where it went
    assert.deepEqual(nl.description, { en: 'Priority crossroads' });
    assert.ok(target.legacyReferences.includes('OTHER:B-deleted-1'));
    assert.equal(db.prepare("SELECT deleted FROM signs WHERE reference='OTHER:B-deleted-1'").get().deleted, 1);
    assert.equal(db.prepare("SELECT version FROM signs WHERE reference='OTHER:B2'").get().version, 3);
    assert.equal(validateEntry(target).length, 0);
    // a second run of the same proposals changes nothing, and never overwrites a filled description
    const row = db.prepare("SELECT version FROM signs WHERE reference='OTHER:B1'").get();
    nl.languages.nl.description = 'Kept';
    storeSign(db, target, { version: row.version + 1, userId: null, ts: now(), insert: false });
    const r2 = applyChangeset(db, changeset);
    assert.equal(r2.deleted.length, 0);
    const again = JSON.parse(db.prepare("SELECT data FROM signs WHERE reference='OTHER:B1'").get().data);
    assert.equal(again.officialSign.designs[0].jurisdictions.netherlands.languages.nl.description, 'Kept');
    db.close();
  });
});

describe('order of the lists', () => {
  test('Convention signs first, then OTHER signs from the most countries to the fewest', async () => {
    const tpl = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const d0 = tpl.officialSign.designs[0];
    const make = (ref, n) => {
      const e = structuredClone(tpl);
      e.reference = ref;
      e.category = 'OTHER-B';
      e.relatedSigns = [];
      e.officialSign.designs = [{ ...structuredClone(d0), jurisdictions: Object.fromEntries(Object.entries(d0.jurisdictions).slice(0, n)) }];
      normalizeEntry(e);
      storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
    };
    make('OTHER:B9301', 1);
    make('OTHER:B9302', 3);
    make('OTHER:B9303', 2);
    const r = await new Client().req('GET', '/api/v1/signs?kind=other&q=B930');
    assert.deepEqual(r.data.items.map((i) => i.reference), ['OTHER:B9302', 'OTHER:B9303', 'OTHER:B9301']);
    const all = (await new Client().req('GET', '/api/v1/signs?kind=all&per_page=200')).data.items.map((i) => i.reference);
    assert.ok(all.indexOf('VIENNA:B-01.1') < all.indexOf('OTHER:B9302'));
    db.prepare("DELETE FROM signs WHERE reference IN ('OTHER:B9301','OTHER:B9302','OTHER:B9303')").run();
  });
});

describe('designs and merging of OTHER signs', () => {
  test('suggests the Convention looks of the category, adds an unofficial design, merges an OTHER into a Convention sign', async () => {
    const vienna = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const [d0, d1] = vienna.officialSign.designs;
    const e = structuredClone(vienna);
    Object.assign(e, { reference: 'OTHER:B9400', category: 'OTHER-B', relatedSigns: [], legacyReferences: [] });
    e.officialSign.designs = [
      { ...structuredClone(d0), versions: [], jurisdictions: { austria: structuredClone(d0.jurisdictions.austria) } },
      { ...structuredClone(d0), shape: 'circle', background_color: 'green', border_color: null, symbol_color: 'white', versions: [], jurisdictions: { bulgaria: structuredClone(d0.jurisdictions.bulgaria) } },
    ];
    e.officialSign.designs[0].jurisdictions.austria.languages = { de: { code: 'at:B9400', codes: ['at:B9400'], text: null, description: null } };
    normalizeEntry(e);
    storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
    const c = new Client();
    await signUp(c, 'merger@example.org', 'Merger', 'merger long password');

    // the looks of the Convention's B signs this OTHER does not have yet, with their official picture
    const sugg = (await c.req('GET', '/api/v1/signs/OTHER%3AB9400/design-suggestions')).data.items;
    const yellow = sugg.find((s) => s.labels.background_color === d1.background_color && s.labels.shape === d1.shape);
    assert.ok(yellow?.image?.includes('yellow'));
    assert.ok(!sugg.some((s) => s.labels.shape === d0.shape && s.labels.background_color === d0.background_color));

    // the closest designs of other signs: the Convention design it copies comes first, with why
    const close = (await c.req('GET', '/api/v1/signs/OTHER%3AB9400/designs/0/similar')).data.items;
    assert.ok(close.length > 0 && close.length <= 8);
    const twin = close.find((x) => x.reference === 'VIENNA:B-01.1' && x.design === 0);
    assert.ok(twin, 'the Convention design with the same look is proposed');
    assert.equal(twin.reasons.same_look, true);
    assert.equal(twin.reasons.close_name, true);
    assert.equal(close[0].reference, 'VIENNA:B-01.1');
    assert.ok(close.every((x, k) => k === 0 || close[k - 1].score >= x.score), 'sorted by score');
    assert.ok(!close.some((x) => x.reference === 'OTHER:B9400' && x.design === 0), 'not itself');
    assert.equal((await c.req('GET', '/api/v1/signs/OTHER%3AB9400/designs/9/similar')).status, 404);

    // an unofficial design: versions [], refused twice
    let s = (await sign(c, 'OTHER:B9400')).data;
    let r = await c.req('POST', '/api/v1/signs/OTHER%3AB9400/designs', { version: s.version, labels: yellow.labels });
    assert.equal(r.status, 201);
    assert.equal(r.data.loc, 'd2');
    r = await c.req('POST', '/api/v1/signs/OTHER%3AB9400/designs', { version: r.data.version, labels: yellow.labels });
    assert.equal(r.status, 409);
    s = (await sign(c, 'OTHER:B9400')).data;
    assert.deepEqual(s.data.officialSign.designs[2].versions, []);

    // merging is for moderators
    const assignments = [{ loc: 'd0', jur: 'austria', design: 0 }, { loc: 'd1', jur: 'bulgaria', design: 'new' }];
    const target = (await sign(c, 'VIENNA:B-01.1')).data;
    r = await c.req('POST', '/api/v1/signs/OTHER%3AB9400/merge', { version: s.version, into: 'VIENNA:B-01.1', assignments });
    assert.equal(r.status, 403);
    const m = new Client();
    await m.req('POST', '/api/v1/auth/login', { email: 'mod@example.org', password: 'moderator-password-1' });
    r = await m.req('POST', '/api/v1/signs/OTHER%3AB9400/merge', { version: s.version, into: 'VIENNA:B-01.1', into_version: target.version, assignments });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.deleted, true);
    assert.equal(r.data.moved, 2);
    const after = (await sign(m, 'VIENNA:B-01.1')).data.data;
    const designs = after.officialSign.designs;
    assert.equal(designs.length, target.data.officialSign.designs.length + 1);
    assert.ok(designs[0].jurisdictions.austria.languages.de.codes.includes('at:B9400'));
    const added = designs.at(-1);
    assert.equal(added.shape, 'circle');
    assert.deepEqual(added.versions, []);
    assert.deepEqual(Object.keys(added.jurisdictions), ['bulgaria']);
    // the emptied OTHER sign left the numbering of the B signs
    assert.match(r.data.from, /^OTHER:B-deleted-\d+$/);
    assert.ok(after.legacyReferences.includes(r.data.from));
    assert.equal((await sign(m, r.data.from)).data.deleted, true);
    // put the Convention sign back as it was for the other tests
    const v = (await sign(m, 'VIENNA:B-01.1')).data.version;
    assert.equal((await m.req('PUT', '/api/v1/signs/VIENNA%3AB-01.1', { version: v, data: target.data })).status, 200);
    db.prepare('DELETE FROM signs WHERE reference=?').run(r.data.from);
  });
});

describe('numbering of the OTHER signs', () => {
  test('by number of countries; deletions leave it, restorations come back; references, history and backups follow', async () => {
    const iso = openDatabase(':memory:');
    try {
      const tpl = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
      const d0 = tpl.officialSign.designs[0];
      const ts = now();
      const make = (ref, n, extra = {}) => {
        const e = { ...structuredClone(tpl), reference: ref, category: 'OTHER-C', relatedSigns: [], legacyReferences: [], ...extra };
        e.officialSign.designs = [{ ...structuredClone(d0), jurisdictions: Object.fromEntries(Object.entries(d0.jurisdictions).slice(0, n)) }];
        normalizeEntry(e);
        storeSign(iso, e, { version: 1, userId: null, ts, insert: true });
        addRevision(iso, { reference: ref, version: 1, action: 'create', entry: e, ts });
      };
      make('OTHER:C7', 1);
      make('OTHER:C3', 3);
      make('OTHER:C5', 2, { legacyReferences: ['OTHER:C7'] });
      const refs = () => iso.prepare("SELECT reference FROM signs WHERE reference LIKE 'OTHER:C%' ORDER BY reference").all().map((r) => r.reference);
      transaction(iso, () => renumberOthers(iso, ['C']));
      assert.deepEqual(refs(), ['OTHER:C1', 'OTHER:C2', 'OTHER:C3']);
      const c2 = JSON.parse(iso.prepare("SELECT data FROM signs WHERE reference='OTHER:C2'").get().data);
      assert.deepEqual(c2.legacyReferences, ['OTHER:C3']); // the old C7 is now C3
      assert.equal(iso.prepare("SELECT COUNT(*) AS n FROM revisions WHERE reference='OTHER:C1'").get().n, 1); // its history followed
      // deleting C1: it becomes C-deleted-1 and the others move up
      iso.prepare("UPDATE signs SET deleted=1 WHERE reference='OTHER:C1'").run();
      const moves = transaction(iso, () => renumberOthers(iso, ['C']));
      assert.equal(moves.get('OTHER:C1'), 'OTHER:C-deleted-1');
      assert.deepEqual(refs(), ['OTHER:C-deleted-1', 'OTHER:C1', 'OTHER:C2']);
      // restored, it takes its rank again
      iso.prepare("UPDATE signs SET deleted=0 WHERE reference='OTHER:C-deleted-1'").run();
      transaction(iso, () => renumberOthers(iso, ['C']));
      assert.deepEqual(refs(), ['OTHER:C1', 'OTHER:C2', 'OTHER:C3']);
      assert.equal(iso.prepare("SELECT COUNT(*) AS n FROM renumberings").get().n, 3);
      assert.equal(iso.prepare("SELECT COUNT(*) AS n FROM sign_codes WHERE reference NOT IN (SELECT reference FROM signs)").get().n, 0);
    } finally {
      iso.close();
    }
  });

  test('deleting an OTHER sign through the API renames it and answers with its new reference', async () => {
    const tpl = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const e = { ...structuredClone(tpl), reference: 'OTHER:SX1', category: 'OTHER-SD', relatedSigns: [] };
    normalizeEntry(e);
    storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
    const m = new Client();
    await m.req('POST', '/api/v1/auth/login', { email: 'mod@example.org', password: 'moderator-password-1' });
    const r = await m.req('DELETE', '/api/v1/signs/OTHER%3ASX1', { version: 1, comment: 'test' });
    assert.equal(r.status, 200);
    assert.equal(r.data.reference, 'OTHER:SX-deleted-1');
    const back = await m.req('POST', '/api/v1/signs/OTHER%3ASX-deleted-1/restore', { version: r.data.version });
    assert.equal(back.data.reference, 'OTHER:SX1');
    db.prepare("DELETE FROM signs WHERE reference='OTHER:SX1'").run();
  });
});

describe('deleting a design', () => {
  test('moves its national signs elsewhere or removes them; Convention designs are for moderators', async () => {
    const tpl = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const [d0, d1] = tpl.officialSign.designs;
    const e = { ...structuredClone(tpl), reference: 'OTHER:Q1', category: 'OTHER-B', relatedSigns: [], legacyReferences: [] };
    const one = (d, key) => ({ ...structuredClone(d), versions: [], jurisdictions: { [key]: structuredClone(d.jurisdictions[key]) } });
    e.officialSign.designs = [one(d0, 'austria'), one(d0, 'belgium'), one(d1, 'finland')];
    normalizeEntry(e);
    storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
    const c = new Client();
    await signUp(c, 'designer@example.org', 'Designer', 'designer long password');
    let s = (await sign(c, 'OTHER:Q1')).data;
    // design 1 (austria) goes; austria moves to design 2 (index 1 before, 0 after)
    let r = await c.req('DELETE', '/api/v1/signs/OTHER%3AQ1/designs/0', { version: s.version, national: 'move', to: 'd1' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    s = (await sign(c, 'OTHER:Q1')).data;
    assert.deepEqual(s.data.officialSign.designs.map((d) => Object.keys(d.jurisdictions).sort()), [['austria', 'belgium'], ['finland']]);
    // design 2 goes with finland
    r = await c.req('DELETE', '/api/v1/signs/OTHER%3AQ1/designs/1', { version: s.version, national: 'delete' });
    assert.equal(r.status, 200);
    s = (await sign(c, r.data.reference)).data;
    assert.deepEqual(s.data.officialSign.designs.map((d) => Object.keys(d.jurisdictions).sort()), [['austria', 'belgium']]);
    const hist = JSON.stringify((await c.req('GET', `/api/v1/signs/${encodeURIComponent(r.data.reference)}/revisions`)).data);
    assert.ok(hist.includes('Design 1 removed (1 national sign(s) moved to design 2)'), hist); // the numbers as they were shown
    const q1 = r.data.reference;
    // a design the Convention draws: not for contributors
    const v = (await sign(c, 'VIENNA:B-01.1')).data;
    assert.equal((await c.req('DELETE', '/api/v1/signs/VIENNA%3AB-01.1/designs/1', { version: v.version, national: 'move', to: 'd0' })).status, 403);
    // a design that no official model shows is open to contributors, even if Convention versions were given to it
    const b = JSON.parse(db.prepare('SELECT data FROM signs WHERE reference=?').get('VIENNA:B-01.1').data);
    b.officialSign.designs.push({ ...structuredClone(b.officialSign.designs[1]), shape: 'square', background_color: 'blue', jurisdictions: {} });
    db.prepare('UPDATE signs SET data=? WHERE reference=?').run(JSON.stringify(b), 'VIENNA:B-01.1');
    const w = (await sign(c, 'VIENNA:B-01.1')).data;
    assert.deepEqual(w.vienna_images.flatMap((im) => im.designs).includes(2), false);
    r = await c.req('DELETE', '/api/v1/signs/VIENNA%3AB-01.1/designs/2', { version: w.version, national: 'delete' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal((await sign(c, 'VIENNA:B-01.1')).data.data.officialSign.designs.length, 2);
    db.prepare('DELETE FROM signs WHERE reference=?').run(q1);
  });
});

describe('editing and merging designs', () => {
  test('a design changes its look or merges into another; Convention designs are for moderators', async () => {
    const tpl = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const [d0, d1] = tpl.officialSign.designs;
    const e = { ...structuredClone(tpl), reference: 'OTHER:Q2', category: 'OTHER-B', relatedSigns: [], legacyReferences: [] };
    // the look of d, a national sign taken from design 1 (it has every country)
    const one = (d, key) => ({ ...structuredClone(d), versions: [], jurisdictions: { [key]: structuredClone(d0.jurisdictions[key]) } });
    e.officialSign.designs = [one(d0, 'austria'), { ...one(d1, 'finland'), legacyReferences: ['OTHER:OLD1'] }, one(d1, 'belgium')];
    e.officialSign.designs[2].jurisdictions.austria = structuredClone(d0.jurisdictions.austria); // austria is on two designs
    normalizeEntry(e);
    storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
    const c = new Client();
    await signUp(c, 'restyler@example.org', 'Restyler', 'restyler long password');
    let s = (await sign(c, 'OTHER:Q2')).data;
    // design 3 has the look of design 2: changing it to its own look is refused, changing it to another is fine
    let r = await c.req('PATCH', '/api/v1/signs/OTHER%3AQ2/designs/2', { version: s.version, labels: { background_color: d1.background_color } });
    assert.equal(r.status, 400, JSON.stringify(r.data)); // nothing changed
    r = await c.req('PATCH', '/api/v1/signs/OTHER%3AQ2/designs/2', { version: s.version, labels: { ...d0, shape: d0.shape } });
    assert.equal(r.status, 409, JSON.stringify(r.data)); // design 1 already looks like that
    r = await c.req('PATCH', '/api/v1/signs/OTHER%3AQ2/designs/2', { version: s.version, labels: { background_color: 'blue' }, mirrored: true, notes: ['seen in Belgium', ' '] });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    s = (await sign(c, 'OTHER:Q2')).data;
    assert.equal(s.data.officialSign.designs[2].background_color, 'blue');
    assert.equal(s.data.officialSign.designs[2].mirrored, true);
    assert.deepEqual(s.data.officialSign.designs[2].notes, ['seen in Belgium']);
    // design 2 (finland) merges into design 3: its countries, legacy references and notes go with it
    r = await c.req('POST', '/api/v1/signs/OTHER%3AQ2/designs/1/merge', { version: s.version, into: 2 });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.loc, 'd1');
    s = (await sign(c, 'OTHER:Q2')).data;
    assert.equal(s.data.officialSign.designs.length, 2);
    assert.deepEqual(Object.keys(s.data.officialSign.designs[1].jurisdictions).sort(), ['austria', 'belgium', 'finland']);
    assert.ok(s.data.officialSign.designs[1].legacyReferences.includes('OTHER:OLD1'));
    // design 1 (austria) merges into design 2, where austria already is: one national sign stays
    r = await c.req('POST', '/api/v1/signs/OTHER%3AQ2/designs/0/merge', { version: s.version, into: 1 });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.merged, 1);
    s = (await sign(c, 'OTHER:Q2')).data;
    assert.deepEqual(s.data.officialSign.designs.map((d) => Object.keys(d.jurisdictions).sort()), [['austria', 'belgium', 'finland']]);
    const hist = JSON.stringify((await c.req('GET', '/api/v1/signs/OTHER%3AQ2/revisions')).data);
    // numbered as shown: white, then yellow, then blue
    assert.ok(hist.includes('Design 2 (inverted_triangle yellow red) merged into design 3'), hist);
    // merging a design into itself, or into one that does not exist
    assert.equal((await c.req('POST', '/api/v1/signs/OTHER%3AQ2/designs/0/merge', { version: s.version, into: 0 })).status, 400);
    assert.equal((await c.req('POST', '/api/v1/signs/OTHER%3AQ2/designs/0/merge', { version: s.version, into: 5 })).status, 400);
    // designs the Convention draws: not for contributors
    const v = (await sign(c, 'VIENNA:B-01.1')).data;
    assert.equal((await c.req('PATCH', '/api/v1/signs/VIENNA%3AB-01.1/designs/1', { version: v.version, labels: { background_color: 'blue' } })).status, 403);
    assert.equal((await c.req('POST', '/api/v1/signs/VIENNA%3AB-01.1/designs/1/merge', { version: v.version, into: 0 })).status, 403);
    db.prepare('DELETE FROM signs WHERE reference=?').run('OTHER:Q2');
  });
});

describe('grafting OTHER signs into a sign', () => {
  test('the analysis says which design each joins; the graft makes a new design when needed', async () => {
    const tpl = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const d0 = tpl.officialSign.designs[0];
    const make = (reference, jur, description, look = {}, category = 'OTHER-H') => {
      const e = { ...structuredClone(tpl), reference, category, name: { en: `${jur} sign ${reference}` }, relatedSigns: [], legacyReferences: [] };
      e.officialSign.designs = [{ ...structuredClone(d0), ...look, versions: [], jurisdictions: { [jur]: { ...structuredClone(d0.jurisdictions[jur]), countryCode: jur.slice(0, 2), description: { en: description } } } }];
      normalizeEntry(e);
      storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
    };
    make('OTHER:H9801', 'belgium', 'Steep hill downward warning');
    make('OTHER:H9802', 'austria', 'Steep hill downward warning'); // same look
    make('OTHER:H9803', 'norway', 'Steep hill downward warning', { background_color: 'blue', shape: 'circle', border_color: 'black' }); // another look: a new design
    make('OTHER:H9804', 'finland', 'Level crossing with barriers'); // another meaning
    make('OTHER:H9805', 'belgium', 'Steep hill downward warning'); // Belgium is already in H9801
    const c = new Client();
    const full = (await c.req('GET', '/api/v1/signs/OTHER%3AH9801/graft-analysis')).data;
    assert.ok(Array.isArray(full.merges) && Array.isArray(full.additions));
    const a = full.items;
    assert.deepEqual(a.map((x) => x.reference), ['OTHER:H9802', 'OTHER:H9803']);
    assert.equal(a[0].grade, 'sure');
    assert.equal(a[0].places[0].target.kind, 'same');
    assert.equal(a[1].places[0].target.design, 'new');
    // moderators only
    assert.equal((await c.req('POST', '/api/v1/signs/OTHER%3AH9801/graft', { version: 1, items: [] })).status, 401);
    const m = new Client();
    await m.req('POST', '/api/v1/auth/login', { email: 'mod@example.org', password: 'moderator-password-1' });
    db.exec('DELETE FROM rate_events'); // the suite signs in often
    assert.equal((await m.req('POST', '/api/v1/signs/OTHER%3AH9801/graft', { version: 1, items: [] })).status, 400);
    const pick = (x) => ({ from: x.reference, version: x.version, assignments: x.places.flatMap((p) => p.nationals.map((n) => ({ loc: p.loc, jur: n.jur, design: p.target.design }))) });
    const r = await m.req('POST', '/api/v1/signs/OTHER%3AH9801/graft', { version: 1, items: a.map(pick) });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.moved, 2);
    assert.equal(r.data.new_designs, 1);
    const g = (await c.req('GET', `/api/v1/signs/${encodeURIComponent(r.data.reference)}`)).data;
    assert.deepEqual(g.data.officialSign.designs.flatMap((d) => Object.keys(d.jurisdictions)).sort(), ['austria', 'belgium', 'norway']);
    assert.equal(g.data.officialSign.designs.length, 2);
    // two near-identical designs of the grafted sign are offered for merging (same look but the band)
    const after = (await c.req('GET', `/api/v1/signs/${encodeURIComponent(r.data.reference)}/graft-analysis`)).data;
    assert.ok(after.merges.every((m) => m.from !== m.into));
    const gone = r.data.grafted.map((x) => x.from);
    assert.equal(gone.length, 2);
    assert.ok(r.data.grafted.every((x) => x.deleted));
    db.prepare("UPDATE signs SET deleted=1 WHERE data LIKE '%sign OTHER:H98%'").run(); // out of the way of the next tests
  });
});

describe('reorganising the national signs of a category', () => {
  test('a national sign that fits another sign better is proposed and moved; empty designs are removed', async () => {
    const tpl = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const d0 = tpl.officialSign.designs[0];
    const unit = (jur, description) => ({ ...structuredClone(d0.jurisdictions[jur]), description: { en: description } });
    const make = (reference, name, units, empty = false) => {
      const e = { ...structuredClone(tpl), reference, category: 'OTHER-H', name: { en: name }, relatedSigns: [], legacyReferences: [] };
      e.officialSign.designs = [{ ...structuredClone(d0), versions: [], jurisdictions: units }];
      if (empty) e.officialSign.designs.push({ ...structuredClone(d0), background_color: 'blue', shape: 'circle', versions: [], jurisdictions: {} });
      normalizeEntry(e);
      storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
    };
    make('OTHER:H9811', 'Steep downhill gradient warning', { austria: unit('austria', 'Steep downhill gradient warning'), belgium: unit('belgium', 'Railway level crossing ahead warning') }, true);
    make('OTHER:H9812', 'Railway level crossing ahead warning', { norway: unit('norway', 'Railway level crossing ahead warning') });
    const m = new Client();
    await m.req('POST', '/api/v1/auth/login', { email: 'mod@example.org', password: 'moderator-password-1' });
    db.exec('DELETE FROM rate_events');
    // a design drawn by the Convention stays, even for a moderator
    const v = (await m.req('GET', '/api/v1/signs/VIENNA%3AB-01.1')).data;
    const gone = await m.req('DELETE', '/api/v1/signs/VIENNA%3AB-01.1/designs/0', { version: v.version, national: 'delete' });
    assert.equal(gone.status, 403, JSON.stringify(gone.data));
    assert.equal(gone.data.error.code, 'official_design');
    const r = (await m.req('GET', '/api/v1/signs/OTHER%3AH9811/reorganize-analysis')).data.items;
    assert.equal(r.length, 1, JSON.stringify(r));
    assert.equal(r[0].to.reference, 'OTHER:H9812');
    assert.deepEqual(r[0].items.map((x) => x.jur), ['belgium']);
    assert.equal(r[0].target.kind, 'same');
    const sign = (await m.req('GET', '/api/v1/signs/OTHER%3AH9811')).data;
    const mv = await m.req('POST', '/api/v1/signs/OTHER%3AH9811/units/move', { version: sign.version, from: r[0].loc, jurs: ['belgium'], to: { reference: 'OTHER:H9812', loc: `d${r[0].target.design}` } });
    assert.equal(mv.status, 200, JSON.stringify(mv.data));
    assert.equal((await m.req('GET', '/api/v1/signs/OTHER%3AH9811/reorganize-analysis')).data.items.length, 0);
    // filed by look: two national signs to two new looks, one to an existing design; one new design per look
    const s2 = (await m.req('GET', '/api/v1/signs/OTHER%3AH9811')).data;
    const jurs = Object.keys(s2.data.officialSign.designs[0].jurisdictions);
    make('OTHER:H9813', 'Steep downhill gradient warning bis', { austria: unit('austria', 'x'), finland: unit('finland', 'x'), norway: unit('norway', 'x') }, true);
    const s3 = (await m.req('GET', '/api/v1/signs/OTHER%3AH9813')).data;
    const ro = await m.req('POST', '/api/v1/signs/OTHER%3AH9813/reorganize', { version: s3.version, moves: [
      { loc: 'd0', jur: 'austria', design: 'new', labels: { shape: 'triangle', background_color: 'yellow', border_color: 'red' } },
      { loc: 'd0', jur: 'finland', design: 'new', labels: { shape: 'triangle', background_color: 'green' } },
      { loc: 'd0', jur: 'norway', design: 1 },
    ] });
    assert.equal(ro.status, 200, JSON.stringify(ro.data));
    assert.deepEqual([ro.data.moved, ro.data.new_designs], [3, 2]);
    const s4 = (await m.req('GET', '/api/v1/signs/OTHER%3AH9813')).data.data.officialSign.designs;
    assert.equal(s4.length, 3, 'the emptied design goes');
    assert.deepEqual(s4.map((d) => d.background_color).sort(), ['blue', 'green', 'yellow']);
    assert.ok(jurs.length >= 1);
    db.prepare("UPDATE signs SET deleted=1 WHERE data LIKE '%Railway level crossing ahead warning%' OR data LIKE '%Steep downhill gradient warning%'").run(); // H9813 included
  });
});

describe('pace of edits', () => {
  test('a contributor is slowed down after editLimit edits an hour; a moderator is not', async () => {
    const was = config.editLimit;
    config.editLimit = 2;
    try {
      db.prepare('INSERT INTO users (email, display_name, password_hash, role, created_at, email_verified_at) VALUES (?,?,?,?,?,?)')
        .run('pace@example.org', 'Pace', await hashPassword('contributor-password-1'), 'contributor', now(), now());
      const c = new Client();
      assert.equal((await c.req('POST', '/api/v1/auth/login', { email: 'pace@example.org', password: 'contributor-password-1' })).status, 200);
      const m = new Client();
      await m.req('POST', '/api/v1/auth/login', { email: 'mod@example.org', password: 'moderator-password-1' });
      db.exec('DELETE FROM rate_events');
      // an invalid sign: refused after the pace is counted
      const tries = async (who) => { const out = []; for (let i = 0; i < 4; i++) out.push((await who.req('POST', '/api/v1/signs', { data: {} })).status); return out; };
      assert.deepEqual(await tries(c), [422, 422, 429, 429]);
      assert.ok(!(await tries(m)).includes(429), 'no limit for a moderator');
    } finally {
      config.editLimit = was;
      db.exec('DELETE FROM rate_events');
    }
  });
});

describe('Excel export', () => {
  /** The files of a zip: name -> text (deflate or stored). */
  const unzip = async (buf) => {
    const zlib = await import('node:zlib');
    const out = {};
    for (let i = 0; i + 30 < buf.length && buf.readUInt32LE(i) === 0x04034b50;) {
      const method = buf.readUInt16LE(i + 8);
      const size = buf.readUInt32LE(i + 18);
      const nameLen = buf.readUInt16LE(i + 26);
      const extra = buf.readUInt16LE(i + 28);
      const name = buf.subarray(i + 30, i + 30 + nameLen).toString();
      const data = buf.subarray(i + 30 + nameLen + extra, i + 30 + nameLen + extra + size);
      out[name] = (method === 8 ? zlib.inflateRawSync(data) : data).toString();
      i += 30 + nameLen + extra + size;
    }
    return out;
  };
  test('a workbook in the chosen language, with the filters; text kept safe', async () => {
    const res = await fetch(`${base}/api/v1/export/xlsx?lang=fr&kind=vienna&category=B`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /spreadsheetml/);
    assert.match(res.headers.get('content-disposition'), /panomatix-vienna-B-\d{4}-\d{2}-\d{2}\.xlsx/);
    const files = await unzip(Buffer.from(await res.arrayBuffer()));
    for (const f of ['[Content_Types].xml', 'xl/workbook.xml', 'xl/styles.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet4.xml']) assert.ok(files[f], f);
    assert.match(files['xl/workbook.xml'], /name="Panneaux".*name="Panneaux nationaux".*name="Pays".*name="À propos"/s);
    const signs = files['xl/worksheets/sheet1.xml'];
    assert.match(signs, /VIENNA:B-01/);
    assert.doesNotMatch(signs, /VIENNA:A-/, 'the category filter');
    assert.match(signs, /<pane ySplit="1"/, 'the header row stays visible');
    assert.match(signs, /<autoFilter ref="A1:/);
    assert.match(files['xl/worksheets/sheet2.xml'], /<t xml:space="preserve">(triangle inversé|losange|carré|cercle|octogone)<\/t>/, 'looks in French');
    for (const xml of Object.values(files)) assert.doesNotMatch(xml, /[\u0000-\u0008]/);
    assert.equal((await fetch(`${base}/api/v1/export/xlsx?kind=nope`)).status, 400);
  });
});

describe('changing the category of an OTHER sign', () => {
  test('moderators only; it gets a number in the new letter, the old reference is kept, pointers follow', async () => {
    const tpl = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const d0 = tpl.officialSign.designs[0];
    const make = (reference, category, name, related = []) => {
      const e = { ...structuredClone(tpl), reference, category, name: { en: name }, relatedSigns: related, legacyReferences: [] };
      e.officialSign.designs = [{ ...structuredClone(d0), versions: [], jurisdictions: { austria: structuredClone(d0.jurisdictions.austria) } }];
      normalizeEntry(e);
      storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
    };
    make('OTHER:G9821', 'OTHER-G', 'Filed in the wrong category');
    const m = new Client();
    await m.req('POST', '/api/v1/auth/login', { email: 'mod@example.org', password: 'moderator-password-1' });
    db.exec('DELETE FROM rate_events');
    const s = (await m.req('GET', '/api/v1/signs/OTHER%3AG9821')).data;
    assert.equal((await m.req('POST', '/api/v1/signs/OTHER%3AG9821/category', { version: s.version, category: 'G' })).data.error.code, 'same_category');
    assert.equal((await m.req('POST', '/api/v1/signs/VIENNA%3AB-01.1/category', { version: 1, category: 'C' })).data.error.code, 'not_other');
    assert.equal((await new Client().req('POST', '/api/v1/signs/OTHER%3AG9821/category', { version: s.version, category: 'C' })).status, 401);
    const r = await m.req('POST', '/api/v1/signs/OTHER%3AG9821/category', { version: s.version, category: 'C', comment: 'inverted' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.reference, /^OTHER:C\d+$/);
    const moved = (await m.req('GET', `/api/v1/signs/${encodeURIComponent(r.data.reference)}`)).data;
    assert.equal(moved.data.category, 'OTHER-C');
    assert.equal(moved.data.name.en, 'Filed in the wrong category');
    assert.ok(moved.data.legacyReferences.includes(r.data.from), 'the old one, now archived, is kept');
    assert.ok(Object.keys(moved.data.officialSign.designs[0].jurisdictions).includes('austria'));
    assert.equal(db.prepare('SELECT deleted FROM signs WHERE reference=?').get(r.data.from).deleted, 1);
    db.prepare('UPDATE signs SET deleted=1 WHERE reference=?').run(r.data.reference);
  });
});

describe('near-identical OTHER signs', () => {
  test('found by look, countries and meaning; gathered into the classified one with the lowest number', async () => {
    const tpl = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const d0 = tpl.officialSign.designs[0];
    const make = (reference, jur, description, name, category = 'OTHER-H', look = {}) => {
      const e = { ...structuredClone(tpl), reference, category, name: { en: name }, relatedSigns: [], legacyReferences: [] };
      e.officialSign.designs = [{ ...structuredClone(d0), ...look, versions: [], jurisdictions: { [jur]: { ...structuredClone(d0.jurisdictions[jur]), description: { en: description } } } }];
      normalizeEntry(e);
      storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
    };
    make('OTHER:H9701', 'austria', 'Hairpin curve to the right', 'Austria sign X1');
    make('OTHER:H9702', 'belgium', 'Curve: hairpin, right.', 'Belgium sign X2');
    make('OTHER:H9703', 'norway', 'Hairpin curve to the left', 'Norway sign X3'); // another meaning
    make('OTHER:H9704', 'austria', 'Hairpin curve to the right', 'Austria sign X4'); // same country as H9701
    make('OTHER:SD9705', 'bulgaria', 'Hairpin curve (right)', 'Bulgaria sign X5', 'OTHER-SD'); // unclassified
    make('OTHER:C9706', 'norway', 'Hairpin curve right', 'Norway sign X6', 'OTHER-C'); // another category
    const yellow = { background_color: 'yellow' };
    make('OTHER:SD9707', 'denmark', 'alt=Hairpin curve right}}', 'Denmark sign X7', 'OTHER-SD', yellow); // unclassified, close look, wiki leftovers
    make('OTHER:H9710', 'germany', 'Hairpin curve right', 'Germany sign X10', 'OTHER-H', yellow); // classified, another look
    make('OTHER:H9709', 'finland', 'Regulatory road sign in Québec.', 'Finland sign X9'); // says only where it is used
    make('OTHER:SD9708', 'estonia', 'Regulatory road sign in Québec.', 'Estonia sign X8', 'OTHER-SD');
    const c = new Client();
    const refs = async (r) => (await c.req('GET', `/api/v1/signs/${encodeURIComponent(r)}/near-duplicates`)).data.items.map((x) => x.reference).sort();
    // a classified sign: its category, and the unclassified signs
    // (the same look for two classified signs; a close one is enough with an unclassified sign)
    assert.deepEqual(await refs('OTHER:H9702'), ['OTHER:H9701', 'OTHER:H9704', 'OTHER:SD9705', 'OTHER:SD9707']);
    // an unclassified sign: every category
    assert.deepEqual(await refs('OTHER:SD9705'), ['OTHER:C9706', 'OTHER:H9701', 'OTHER:H9702', 'OTHER:H9704', 'OTHER:H9710', 'OTHER:SD9707']);
    assert.deepEqual(await refs('OTHER:SD9708'), [], 'a text saying only where a sign is used means nothing');
    const close = (await c.req('GET', '/api/v1/signs/OTHER%3AH9702/near-duplicates')).data.items.find((x) => x.reference === 'OTHER:SD9707');
    assert.ok(close.look < 100 && close.look >= 60);
    assert.equal(close.score, 100);
    const first = (await c.req('GET', '/api/v1/signs/OTHER%3AH9702/near-duplicates')).data.items[0];
    assert.equal(first.score, 100);
    assert.equal((await c.req('GET', '/api/v1/signs/VIENNA%3AB-01.1/near-duplicates')).data.items.length, 0);

    // gathering is for moderators, within one category besides unclassified signs
    assert.equal((await c.req('POST', '/api/v1/signs/OTHER%3ASD9705/gather', { version: 1, signs: ['OTHER:H9701'] })).status, 401);
    const m = new Client();
    await m.req('POST', '/api/v1/auth/login', { email: 'mod@example.org', password: 'moderator-password-1' });
    assert.equal((await m.req('POST', '/api/v1/signs/OTHER%3AH9702/gather', { version: 1, signs: ['VIENNA:B-01.1'] })).status, 400);
    assert.equal((await m.req('POST', '/api/v1/signs/OTHER%3AH9702/gather', { version: 1, signs: [] })).status, 400);
    assert.equal((await m.req('POST', '/api/v1/signs/OTHER%3ASD9705/gather', { version: 1, signs: ['OTHER:H9701', 'OTHER:C9706'] })).data.error.code, 'other_category');
    // from the unclassified sign: everything joins the classified sign with the lowest number
    const r = await m.req('POST', '/api/v1/signs/OTHER%3ASD9705/gather', { version: 1, signs: ['OTHER:H9702', 'OTHER:H9701'] });
    assert.equal(r.status, 200);
    assert.deepEqual(r.data.gathered.sort(), ['OTHER:H9702', 'OTHER:SD9705']);
    assert.equal(r.data.deleted, true);
    const kept = (await c.req('GET', `/api/v1/signs/${encodeURIComponent(r.data.reference)}`)).data;
    assert.equal(kept.data.category, 'OTHER-H');
    assert.deepEqual(Object.keys(kept.data.officialSign.designs[0].jurisdictions).sort(), ['austria', 'belgium', 'bulgaria']);
    assert.equal(kept.data.officialSign.designs[0].jurisdictions.belgium.description.en, 'Curve: hairpin, right.');
    assert.equal(kept.data.officialSign.designs.length, 1, 'same look: same design');
    // over the whole database, for moderators (the gathering above renumbered the signs: found by name)
    assert.equal((await c.req('GET', '/api/v1/duplicates')).status, 401);
    const named = (list, name) => list.flatMap((x) => [x.into, ...x.members]).find((y) => y.name.en === name);
    const all = (await m.req('GET', '/api/v1/duplicates')).data.groups;
    const sd = named(all, 'Denmark sign X7');
    assert.ok(sd, 'the unclassified sign is proposed');
    const g = all.find((x) => x.members.includes(sd));
    assert.ok(g && g.into.category !== 'OTHER-SD', 'it joins a classified sign');
    assert.equal(sd.sure, false, 'a close look is not sure');
    const together = [g.into, ...g.members].map((x) => x.reference);
    assert.equal(new Set(together).size, together.length);
    assert.equal((await m.req('POST', '/api/v1/duplicates/gather', { groups: [{ signs: [g.into.reference, sd.reference] }, { signs: [sd.reference, 'OTHER:C9706'] }] })).status, 400, 'a sign in two groups');
    const done = await m.req('POST', '/api/v1/duplicates/gather', { groups: [{ signs: [g.into.reference, sd.reference] }] });
    assert.equal(done.status, 200);
    assert.equal(done.data.signs, 1);
    // the list is computed again once the signs changed
    const after = (await m.req('GET', '/api/v1/duplicates')).data.groups;
    assert.equal(named(after, 'Denmark sign X7'), undefined);
    const gone = db.prepare("SELECT reference FROM signs WHERE reference LIKE 'OTHER:%' AND (data LIKE '%airpin%' OR data LIKE '%Québec.%' AND data LIKE '%sign X%')").all().map((r) => r.reference);
    for (const ref of gone) for (const table of ['revisions', 'sign_codes', 'signs']) db.prepare(`DELETE FROM ${table} WHERE reference=?`).run(ref);
  });
});

describe('kinds of a sign', () => {
  test('a sign gets its own list of kinds; kinds removed leave its national signs with their paired values', async () => {
    const tpl = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const d0 = tpl.officialSign.designs[0];
    const str = (values) => ({ type: 'string', unit: null, values, description: null });
    const at = { ...structuredClone(d0.jurisdictions.austria), parameters: { road_class: str(['motorway', 'national']), road_type: str(['A', 'B']) } };
    const be = { ...structuredClone(d0.jurisdictions.belgium), parameters: { road_class: str(['national']) } };
    const e = { ...structuredClone(tpl), reference: 'OTHER:W3', category: 'OTHER-B', relatedSigns: [], legacyReferences: [] };
    e.officialSign.designs = [{ ...structuredClone(d0), versions: [], jurisdictions: { austria: at, belgium: be } }];
    normalizeEntry(e);
    storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
    const c = new Client();
    await signUp(c, 'kinds@example.org', 'Kinds', 'kinds long password');
    const url = '/api/v1/signs/OTHER%3AW3/kinds';
    const kind = (value, en) => ({ value, label: { en } });
    // a national sign gets kinds only once the sign has its list
    assert.equal((await c.req('PUT', '/api/v1/signs/OTHER%3AW3/units/d0/belgium/kinds', { version: 1, values: ['local'] })).status, 400);
    // bad lists are refused
    assert.equal((await c.req('PUT', url, { version: 1, kinds: { values: [kind('Motor way', 'x')] } })).status, 400);
    assert.equal((await c.req('PUT', url, { version: 1, kinds: { values: [kind('a', 'x'), kind('a', 'y')] } })).status, 400);
    assert.equal((await c.req('PUT', url, { version: 1, kinds: { values: [{ value: 'a', label: { en: ' ' } }] } })).status, 400);
    // 1. the list is made: its parameter and pairing are chosen then
    let r = await c.req('PUT', url, { version: 1, kinds: { parameter: 'road_class', pairedWith: 'road_type', label: { en: 'By road' }, values: [kind('motorway', 'Motorways'), kind('national', 'National roads')] } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.kinds, { parameter: 'road_class', pairedWith: 'road_type', label: { en: 'By road' }, values: [kind('motorway', 'Motorways'), kind('national', 'National roads')] });
    // 2. a kind added, one renamed, the order changed; the parameter cannot change any more
    r = await c.req('PUT', url, { version: r.data.version, kinds: { parameter: 'other', values: [kind('national', 'National'), kind('motorway', 'Motorways'), { value: 'local', label: { en: 'Local', fr: 'Locales', de: '' } }] } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.kinds.parameter, 'road_class');
    assert.equal(r.data.kinds.pairedWith, 'road_type');
    assert.deepEqual(r.data.kinds.values.map((v) => v.value), ['national', 'motorway', 'local']);
    assert.deepEqual(r.data.kinds.values[2].label, { en: 'Local', fr: 'Locales' });
    // 3. one national sign gets a kind; an unknown kind is refused
    let v = r.data.version;
    assert.equal((await c.req('PUT', '/api/v1/signs/OTHER%3AW3/units/d0/belgium/kinds', { version: v, values: ['ring'] })).status, 400);
    r = await c.req('PUT', '/api/v1/signs/OTHER%3AW3/units/d0/belgium/kinds', { version: v, values: ['national', 'local'] });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    let s = (await sign(c, 'OTHER:W3')).data;
    assert.deepEqual(s.data.officialSign.designs[0].jurisdictions.belgium.parameters.road_class.values, ['national', 'local']);
    // 4. motorway leaves the list: austria loses it with its paired road type A
    r = await c.req('PUT', url, { version: s.version, kinds: { values: [kind('national', 'National'), kind('local', 'Local')] } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    s = (await sign(c, 'OTHER:W3')).data;
    const p = s.data.officialSign.designs[0].jurisdictions.austria.parameters;
    assert.deepEqual(p.road_class.values, ['national']);
    assert.deepEqual(p.road_type.values, ['B']);
    const hist = JSON.stringify((await c.req('GET', '/api/v1/signs/OTHER%3AW3/revisions')).data);
    assert.ok(hist.includes('removed Motorways (from 1 national sign(s))'), hist);
    // 5. a national sign drops all its kinds: the parameter goes
    r = await c.req('PUT', '/api/v1/signs/OTHER%3AW3/units/d0/belgium/kinds', { version: s.version, values: [] });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    s = (await sign(c, 'OTHER:W3')).data;
    assert.equal(s.data.officialSign.designs[0].jurisdictions.belgium.parameters, undefined);
    // 6. no more grouping by kind: the national signs keep their values
    r = await c.req('PUT', url, { version: s.version, kinds: null });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.kinds, null);
    s = (await sign(c, 'OTHER:W3')).data;
    assert.equal(s.data.kinds, undefined);
    assert.deepEqual(s.data.officialSign.designs[0].jurisdictions.austria.parameters.road_class.values, ['national']);
    assert.equal((await c.req('PUT', url, { version: s.version, kinds: null })).status, 400);
    db.prepare("DELETE FROM signs WHERE reference='OTHER:W3'").run();
  });
});

describe('designs keep every national sign when merged or moved', () => {
  test('merging keeps codes, texts, parameters and panels of both; a design moves to another sign or to a new one', async () => {
    const tpl = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const [d0, d1] = tpl.officialSign.designs;
    const nat = (code, extra = {}) => ({
      countryCode: 'at', languages: { de: { code, codes: [code], text: null, description: null } },
      additional: { top: [], bottom: [] }, osm: { traffic_sign: [code.toUpperCase()] }, ...extra,
    });
    const make = (ref, designs) => {
      const e = { ...structuredClone(tpl), reference: ref, category: 'OTHER-B', relatedSigns: [], legacyReferences: [] };
      e.officialSign.designs = designs;
      normalizeEntry(e);
      storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
    };
    const look = (d, jurisdictions) => ({ ...structuredClone(d), versions: [], jurisdictions });
    make('OTHER:W1', [
      look(d0, { austria: nat('at:Q1', { parameters: { distance: { type: 'number', unit: 'm', values: [100], description: null } } }) }),
      look(d1, {
        austria: nat('at:Q2', {
          leftHandTrafficVariant: true,
          parameters: { distance: { type: 'number', unit: 'm', values: [200], description: null }, kind: { type: 'string', unit: null, values: ['x'], description: null } },
          additional: { top: [], bottom: [{ index: 1, reference: ['VIENNA:C-14.1'] }] },
        }),
        belgium: structuredClone(d0.jurisdictions.belgium),
      }),
    ]);
    // texts are set after normalisation: what each national sign says
    const row = db.prepare('SELECT data FROM signs WHERE reference=?').get('OTHER:W1');
    const w1 = JSON.parse(row.data);
    w1.officialSign.designs[0].jurisdictions.austria.languages.de.text = 'Halt';
    w1.officialSign.designs[1].jurisdictions.austria.languages.de.text = 'Stopp';
    db.prepare('UPDATE signs SET data=? WHERE reference=?').run(JSON.stringify(w1), 'OTHER:W1');
    make('OTHER:W2', [look(d0, { finland: structuredClone(d0.jurisdictions.finland) })]);

    const c = new Client();
    await signUp(c, 'keeper@example.org', 'Keeper', 'keeper long password');
    // 1. design 2 merges into design 1: austria is on both
    let s = (await sign(c, 'OTHER:W1')).data;
    let r = await c.req('POST', '/api/v1/signs/OTHER%3AW1/designs/1/merge', { version: s.version, into: 0 });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    s = (await sign(c, 'OTHER:W1')).data;
    const at = s.data.officialSign.designs[0].jurisdictions.austria;
    assert.deepEqual(at.languages.de.codes, ['at:Q1', 'at:Q2']);
    assert.equal(at.languages.de.text, 'Halt / Stopp');
    assert.deepEqual(at.osm.traffic_sign, ['AT:Q1', 'AT:Q2']);
    assert.deepEqual(at.parameters.distance.values, [100, 200]);
    assert.deepEqual(at.parameters.kind.values, ['x']);
    assert.deepEqual(at.additional.bottom, [{ index: 1, reference: ['VIENNA:C-14.1'] }]);
    assert.equal(at.leftHandTrafficVariant, true);
    assert.deepEqual(Object.keys(s.data.officialSign.designs[0].jurisdictions).sort(), ['austria', 'belgium']);

    // 2. the only design of Q4 moves into design 1 of Q3: Q4 is left empty, deleted, its reference kept by Q3
    const q4 = (await sign(c, 'OTHER:W2')).data;
    r = await c.req('POST', '/api/v1/signs/OTHER%3AW2/designs/0/move', { version: q4.version, to: 'OTHER:W1', into: 0 });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.deleted, true);
    const q3ref = r.data.reference;
    s = (await sign(c, q3ref)).data;
    assert.deepEqual(Object.keys(s.data.officialSign.designs[0].jurisdictions).sort(), ['austria', 'belgium', 'finland']);
    assert.ok(s.data.legacyReferences.some((x) => x.startsWith('OTHER:W')), JSON.stringify(s.data.legacyReferences));

    // 3. that design moves to a new sign of category F: every national sign goes with it
    r = await c.req('POST', `/api/v1/signs/${encodeURIComponent(q3ref)}/designs/0/move`, { version: s.version, to: { category: 'F' }, name: 'Moved sign' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.match(r.data.reference, /^OTHER:F\d+$/);
    const f = (await sign(c, r.data.reference)).data;
    assert.equal(f.data.category, 'OTHER-F');
    assert.equal(f.data.name.en, 'Moved sign');
    assert.deepEqual(Object.keys(f.data.officialSign.designs[0].jurisdictions).sort(), ['austria', 'belgium', 'finland']);
    assert.deepEqual(f.data.officialSign.designs[0].jurisdictions.austria.languages.de.codes, ['at:Q1', 'at:Q2']);
    // a design drawn by the Convention: only moderators move it
    const v = (await sign(c, 'VIENNA:B-01.1')).data;
    assert.equal((await c.req('POST', '/api/v1/signs/VIENNA%3AB-01.1/designs/1/move', { version: v.version, to: { category: 'F' } })).status, 403);
    assert.equal((await c.req('POST', '/api/v1/signs/VIENNA%3AB-01.1/designs/1/move', { version: v.version, to: { category: 'Z' } })).status, 400);
    db.prepare("DELETE FROM signs WHERE reference LIKE 'OTHER:W%' OR reference=?").run(r.data.reference);
  });
});

describe('moving one variant', () => {
  test('only that code moves, with its OSM tag; it joins the country already there', async () => {
    const tpl = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const d0 = tpl.officialSign.designs[0];
    const jur = structuredClone(d0.jurisdictions.austria);
    jur.languages = { de: { code: 'at:V1', codes: ['at:V1', 'at:V2', 'at:V3'], text: 'Eins', description: null } };
    jur.osm = { traffic_sign: ['AT:V1', 'AT:V2', 'AT:V3'] };
    const other = structuredClone(d0.jurisdictions.austria);
    other.languages = { de: { code: 'at:W1', codes: ['at:W1'], text: null, description: null } };
    other.osm = { traffic_sign: ['AT:W1'] };
    const e = { ...structuredClone(tpl), reference: 'OTHER:VV1', category: 'OTHER-B', relatedSigns: [], legacyReferences: [] };
    e.officialSign.designs = [{ ...structuredClone(d0), versions: [], jurisdictions: { austria: jur } }, { ...structuredClone(d0), versions: [], jurisdictions: { austria: other } }];
    normalizeEntry(e);
    storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
    const c = new Client();
    await signUp(c, 'variants@example.org', 'Variants', 'variants long password');
    const r = await c.req('POST', '/api/v1/signs/OTHER%3AVV1/units/d0/austria/move', { version: 1, to: { loc: 'd1' }, code: 'at:V2' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const s = (await sign(c, 'OTHER:VV1')).data.data;
    const [a, b] = s.officialSign.designs.map((d) => d.jurisdictions.austria);
    assert.deepEqual(a.languages.de.codes, ['at:V1', 'at:V3']);
    assert.equal(a.languages.de.code, 'at:V1');
    assert.deepEqual(a.osm.traffic_sign, ['AT:V1', 'AT:V3']);
    assert.deepEqual(b.languages.de.codes, ['at:W1', 'at:V2']);
    assert.deepEqual(b.osm.traffic_sign, ['AT:W1', 'AT:V2']);
    // the whole national sign still refuses a place the country already holds
    const again = await c.req('POST', '/api/v1/signs/OTHER%3AVV1/units/d0/austria/move', { version: r.data.version, to: { loc: 'd1' } });
    assert.equal(again.status, 409);
    db.prepare("DELETE FROM signs WHERE reference='OTHER:VV1'").run();
  });
});

describe('moving several countries', () => {
  test('they move together in one edit; a country already there joins its sign; the emptied design goes', async () => {
    const tpl = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const d0 = tpl.officialSign.designs[0];
    const unit = (cc, code) => ({ ...structuredClone(d0.jurisdictions.austria), countryCode: cc, languages: { en: { code, codes: [code], text: null, description: null } }, osm: { traffic_sign: [code.toUpperCase()] } });
    const e = { ...structuredClone(tpl), reference: 'OTHER:MM1', category: 'OTHER-B', relatedSigns: [], legacyReferences: [] };
    e.officialSign.designs = [
      { ...structuredClone(d0), versions: [], jurisdictions: { austria: unit('at', 'at:M1'), belgium: unit('be', 'be:M1'), chile: unit('cl', 'cl:M1') } },
      { ...structuredClone(d0), versions: [], shape: 'square', jurisdictions: { belgium: unit('be', 'be:M2') } },
    ];
    normalizeEntry(e);
    storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
    const c = new Client();
    await signUp(c, 'many@example.org', 'Many', 'many long password');
    assert.equal((await c.req('POST', '/api/v1/signs/OTHER%3AMM1/units/move', { version: 1, from: 'd0', jurs: [], to: { loc: 'd1' } })).status, 400);
    assert.equal((await c.req('POST', '/api/v1/signs/OTHER%3AMM1/units/move', { version: 1, from: 'd0', jurs: ['austria', 'nowhere'], to: { loc: 'd1' } })).status, 404);
    let r = await c.req('POST', '/api/v1/signs/OTHER%3AMM1/units/move', { version: 1, from: 'd0', jurs: ['austria', 'belgium'], to: { loc: 'd1' } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual([r.data.moved, r.data.merged, r.data.version], [2, 1, 2]);
    let s = (await sign(c, 'OTHER:MM1')).data.data;
    assert.deepEqual(Object.keys(s.officialSign.designs[0].jurisdictions), ['chile']);
    assert.deepEqual(s.officialSign.designs[1].jurisdictions.belgium.languages.en.codes, ['be:M2', 'be:M1']);
    assert.ok(s.officialSign.designs[1].jurisdictions.austria);
    // the last country leaves design 1: it is removed, the other one becomes design 1
    r = await c.req('POST', '/api/v1/signs/OTHER%3AMM1/units/move', { version: 2, from: 'd0', jurs: ['chile'], to: { loc: 'd1' } });
    assert.equal(r.data.loc, 'd0');
    s = (await sign(c, 'OTHER:MM1')).data.data;
    assert.equal(s.officialSign.designs.length, 1);
    assert.deepEqual(Object.keys(s.officialSign.designs[0].jurisdictions).sort(), ['austria', 'belgium', 'chile']);
    db.prepare("DELETE FROM signs WHERE reference='OTHER:MM1'").run();
  });
});

describe('pictures from a Wikipedia link', () => {
  test('a file page, an image viewer link or a thumbnail gives the original file, filed like an upload', async () => {
    const code = fixture.find((x) => x.reference === 'VIENNA:B-01.1').officialSign.designs[0].jurisdictions.austria.languages.de.code;
    const real = globalThis.fetch;
    const asked = [];
    globalThis.fetch = async (url, opts) => {
      const u = new URL(String(url));
      if (!/wikipedia\.org|wikimedia\.org/.test(u.host)) return real(url, opts);
      asked.push(u.host + u.pathname + (u.searchParams.get('titles') ? ` ${u.searchParams.get('titles')}` : ''));
      if (u.pathname === '/w/api.php') {
        const found = u.searchParams.get('titles') !== 'Fichier:Nothing.svg';
        return Response.json({ query: { pages: [found ? { imageinfo: [{ url: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Stop_sign.svg', size: 500, mime: 'image/svg+xml' }] } : { missing: true }] } });
      }
      return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>', { headers: { 'Content-Type': 'image/svg+xml' } });
    };
    try {
      const c = new Client();
      await signUp(c, 'wiki@example.org', 'Wiki', 'wiki long password');
      // the image viewer of an article: the file is looked up on that wiki
      let r = await c.req('POST', '/api/v1/images/from-url', { code, url: 'https://fr.wikipedia.org/wiki/Panneau#/media/Fichier:Stop_sign.svg' });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      assert.equal(r.data.source, 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Stop_sign.svg');
      assert.equal(r.data.images[0], r.data.url); // it becomes the main picture
      assert.ok(asked.includes('fr.wikipedia.org/w/api.php Fichier:Stop sign.svg'), asked.join('\n'));
      // a thumbnail: its original is downloaded directly
      asked.length = 0;
      r = await c.req('POST', '/api/v1/images/from-url', { code, url: 'https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Stop_sign.svg/120px-Stop_sign.svg.png' });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      assert.deepEqual(asked, ['upload.wikimedia.org/wikipedia/commons/a/ab/Stop_sign.svg']);
      // a thumbnail copied from a page today: it is served by thumb.wikimedia.org
      asked.length = 0;
      r = await c.req('POST', '/api/v1/images/from-url', { code, url: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/a/ab/Stop_sign.svg/960px-Stop_sign.svg.png?utm_source=x' });
      assert.equal(r.status, 201, JSON.stringify(r.data));
      assert.deepEqual(asked, ['upload.wikimedia.org/wikipedia/commons/a/ab/Stop_sign.svg']);
      // every picture taken for the code stays attached to it
      assert.ok(r.data.images.length >= 3, r.data.images.join(' '));
      // not an image, not Wikimedia, unknown code
      assert.equal((await c.req('POST', '/api/v1/images/from-url', { code, url: 'https://fr.wikipedia.org/wiki/Fichier:Nothing.svg' })).data.error.code, 'not_an_image');
      assert.equal((await c.req('POST', '/api/v1/images/from-url', { code, url: 'https://example.org/wiki/File:x.svg' })).data.error.code, 'invalid_url');
      assert.equal((await c.req('POST', '/api/v1/images/from-url', { code: 'zz:NOPE', url: 'https://commons.wikimedia.org/wiki/File:x.svg' })).status, 404);
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('full snapshots', () => {
  test('kept: the last 7 days, then one a week for 4 weeks, one a month for 6 months', () => {
    const names = [];
    for (let i = 0; i < 400; i += 1) {
      const d = new Date(Date.UTC(2026, 11, 14) - i * 86400000).toISOString().slice(0, 10);
      names.push(`panomatix-snapshot-${d}T03-00-00Z.sqlite3.gz`, `panomatix-snapshot-${d}T01-00-00Z.sqlite3.gz`);
    }
    const keep = [...toKeep(names)].sort().reverse();
    assert.equal(keep[0], 'panomatix-snapshot-2026-12-14T03-00-00Z.sqlite3.gz', 'the newest of each day');
    assert.ok(keep.slice(0, 7).every((n, i) => n.includes(new Date(Date.UTC(2026, 11, 14) - i * 86400000).toISOString().slice(0, 10))));
    assert.ok(keep.length >= 13 && keep.length <= 17, `${keep.length} kept`);
    assert.ok(keep.at(-1) > 'panomatix-snapshot-2026-06', 'nothing older than 6 months');
    assert.equal(toKeep(['notes.txt']).size, 0);
  });

  test('administrators only: a snapshot holds the database and the pictures, downloads and restores', async () => {
    db.prepare('INSERT INTO users (email, display_name, password_hash, role, created_at) VALUES (?,?,?,?,?)')
      .run('archivist@example.org', 'Archivist', await hashPassword('archivist long password'), 'admin', now());
    const anon = new Client();
    assert.equal((await anon.req('GET', '/api/v1/admin/backups')).status, 401);
    const m = new Client();
    await m.req('POST', '/api/v1/auth/login', { email: 'mod@example.org', password: 'moderator-password-1' });
    assert.equal((await m.req('GET', '/api/v1/admin/backups')).status, 403);
    assert.equal((await m.req('POST', '/api/v1/admin/backups', {})).status, 403);
    const a = new Client();
    await a.req('POST', '/api/v1/auth/login', { email: 'archivist@example.org', password: 'archivist long password' });

    // a picture added on the site, listed in `images`: the snapshot must carry it
    const rel = path.join('xx_test', 'other', 'XX-SNAP.svg');
    fs.mkdirSync(path.join(config.imagesDir, 'xx_test', 'other'), { recursive: true });
    fs.writeFileSync(path.join(config.imagesDir, rel), '<svg xmlns="http://www.w3.org/2000/svg" width="3" height="3"/>');
    db.prepare('INSERT INTO images (path, country_code, code, sha256, created_at) VALUES (?,?,?,?,?)').run(rel, 'xx', 'xx:SNAP', 'x', now());

    const r = await a.req('POST', '/api/v1/admin/backups', {});
    assert.equal(r.status, 200);
    assert.ok(r.data.snapshot.images >= 1);
    const list = (await a.req('GET', '/api/v1/admin/backups')).data;
    assert.equal(list.snapshots[0].name, r.data.snapshot.name);
    assert.equal(list.running, false);

    // download: the same bytes, a gzipped SQLite database with the pictures and no live session
    const res = await fetch(`${base}/api/v1/admin/backups/files/${r.data.snapshot.name}`, { headers: { Cookie: a.cookie } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition'), /attachment/);
    const gz = Buffer.from(await res.arrayBuffer());
    const file = path.join(tmp, 'downloaded.sqlite3.gz');
    fs.writeFileSync(file, gz);
    const raw = path.join(tmp, 'downloaded.sqlite3');
    fs.writeFileSync(raw, zlib.gunzipSync(gz));
    const copy = new DatabaseSync(raw, { readOnly: true });
    assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);
    assert.ok(copy.prepare('SELECT COUNT(*) AS n FROM signs').get().n > 0);
    assert.equal(String(copy.prepare('SELECT data FROM snapshot_files WHERE path=?').get(rel).data.length > 0), 'true');
    copy.close();
    assert.equal((await fetch(`${base}/api/v1/admin/backups/files/${r.data.snapshot.name}`)).status, 401);
    assert.equal((await a.req('GET', '/api/v1/admin/backups/files/..%2F..%2Fdata.sqlite3')).status, 404);

    // restore into another place: the database comes back, the missing pictures are written again
    const other = { ...config, database: path.join(tmp, 'restored', 'db.sqlite3'), imagesDir: path.join(tmp, 'restored', 'images') };
    fs.mkdirSync(path.dirname(other.database), { recursive: true });
    fs.writeFileSync(other.database, 'old');
    const done = await restoreSnapshot(other, file);
    assert.ok(done.images >= 1);
    assert.ok(fs.existsSync(path.join(other.imagesDir, rel)));
    assert.equal(fs.readFileSync(done.kept, 'utf8'), 'old', 'the previous database is kept');
    const back = new DatabaseSync(other.database, { readOnly: true });
    assert.equal(back.prepare('SELECT COUNT(*) AS n FROM signs').get().n, db.prepare('SELECT COUNT(*) AS n FROM signs').get().n);
    assert.equal(back.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='snapshot_files'").get().n, 0);
    back.close();
    await assert.rejects(restoreSnapshot(other, path.join(tmp, 'downloaded.sqlite3')), /not a Panomatix snapshot/);
  });
});

describe('gathering proposed by contributors', () => {
  test('any signed-in user proposes, a moderator confirms or refuses; the rules are checked on both sides', async () => {
    const tpl = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const d0 = tpl.officialSign.designs[0];
    const make = (reference, jur, description, name, category = 'OTHER-H') => {
      const e = { ...structuredClone(tpl), reference, category, name: { en: name }, relatedSigns: [], legacyReferences: [] };
      e.officialSign.designs = [{ ...structuredClone(d0), versions: [], jurisdictions: { [jur]: { ...structuredClone(d0.jurisdictions[jur]), description: { en: description } } } }];
      normalizeEntry(e);
      storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
    };
    make('OTHER:H9801', 'austria', 'Gap in the central reservation', 'Austria sign P1');
    make('OTHER:H9802', 'belgium', 'Gap in the central reservation.', 'Belgium sign P2');
    make('OTHER:H9803', 'norway', 'Gap in the central reservation', 'Norway sign P3');
    make('OTHER:H9804', 'estonia', 'Gap in the central reservation', 'Estonia sign P4');
    make('OTHER:H9805', 'latvia', 'Gap in the central reservation', 'Latvia sign P5');
    make('OTHER:H9806', 'poland', 'Gap in the central reservation', 'Poland sign P6');
    const pr = new Client();
    await signUp(pr, 'proposer@example.org', 'Proposer', 'proposer long password');
    const m = new Client();
    await m.req('POST', '/api/v1/auth/login', { email: 'mod@example.org', password: 'moderator-password-1' });
    const anon = new Client();

    // who may propose
    assert.equal((await anon.req('POST', '/api/v1/gather-proposals', { signs: ['OTHER:H9801', 'OTHER:H9802'] })).status, 401);
    assert.equal((await pr.req('POST', '/api/v1/gather-proposals', { signs: ['OTHER:H9801'] })).status, 400, 'at least two');
    assert.equal((await pr.req('POST', '/api/v1/gather-proposals', { signs: ['VIENNA:B-01.1', 'OTHER:H9801'] })).data.error.code, 'other_category', 'one category');
    const made = await pr.req('POST', '/api/v1/gather-proposals', { signs: ['OTHER:H9801', 'OTHER:H9802'], comment: 'same sign' });
    assert.equal(made.status, 201);
    assert.equal((await pr.req('POST', '/api/v1/gather-proposals', { signs: ['OTHER:H9802', 'OTHER:H9801'] })).data.error.code, 'already_proposed');

    // a contributor does not see or decide the list
    assert.equal((await pr.req('GET', '/api/v1/gather-proposals')).status, 403);
    assert.equal((await pr.req('POST', `/api/v1/gather-proposals/${made.data.id}/accept`, {})).status, 403);

    // the moderator sees it, with the proposer and the signs
    const list = (await m.req('GET', '/api/v1/gather-proposals')).data.items;
    const mine = list.find((x) => x.id === made.data.id);
    assert.equal(mine.proposed_by, 'Proposer');
    assert.equal(mine.comment, 'same sign');
    assert.deepEqual(mine.signs.map((x) => x.reference).sort(), ['OTHER:H9801', 'OTHER:H9802']);

    // accepted: gathered as gather does, the history names the proposer
    const ok = await m.req('POST', `/api/v1/gather-proposals/${made.data.id}/accept`, {});
    assert.equal(ok.status, 200);
    assert.equal(ok.data.status, 'accepted');
    assert.deepEqual(ok.data.gathered, ['OTHER:H9802']);
    assert.equal((await m.req('POST', `/api/v1/gather-proposals/${made.data.id}/accept`, {})).data.error.code, 'not_pending');
    assert.equal(db.prepare('SELECT comment FROM revisions WHERE reference=? ORDER BY id DESC LIMIT 1').get(ok.data.reference).comment.includes('Proposed by Proposer'), true);
    assert.ok(!(await m.req('GET', '/api/v1/gather-proposals')).data.items.some((x) => x.id === made.data.id));

    // the gathering renumbered the OTHER signs: found again by name
    const refOf = (name) => db.prepare("SELECT reference FROM signs WHERE json_extract(data, '$.name.en')=?").get(name).reference;

    // a proposal can be refused: nothing changes
    const second = await pr.req('POST', '/api/v1/gather-proposals', { signs: [refOf('Norway sign P3'), refOf('Estonia sign P4')] });
    assert.equal(second.status, 201);
    assert.equal((await m.req('POST', `/api/v1/gather-proposals/${second.data.id}/reject`, {})).data.status, 'rejected');
    assert.equal(db.prepare('SELECT deleted FROM signs WHERE reference=?').get(refOf('Estonia sign P4')).deleted, 0);

    // a sign deleted since the proposal refuses it at acceptance; the proposal stays pending
    const third = await pr.req('POST', '/api/v1/gather-proposals', { signs: [refOf('Latvia sign P5'), refOf('Poland sign P6')] });
    assert.equal(third.status, 201);
    const p6 = refOf('Poland sign P6');
    db.prepare('UPDATE signs SET deleted=1 WHERE reference=?').run(p6);
    assert.equal((await m.req('POST', `/api/v1/gather-proposals/${third.data.id}/accept`, {})).status, 409);
    assert.ok((await m.req('GET', '/api/v1/gather-proposals')).data.items.some((x) => x.id === third.data.id));
    db.prepare('UPDATE signs SET deleted=0 WHERE reference=?').run(p6);
    assert.equal((await m.req('POST', `/api/v1/gather-proposals/${third.data.id}/reject`, {})).status, 200);

    const gone = db.prepare("SELECT reference FROM signs WHERE json_extract(data, '$.name.en') LIKE '% sign P_'").all().map((r) => r.reference);
    for (const ref of gone) for (const table of ['revisions', 'sign_codes', 'signs']) db.prepare(`DELETE FROM ${table} WHERE reference=?`).run(ref);
  });
});


describe('pages for search engines', () => {
  test('a plain page per sign, category and country in four languages, robots.txt and the sitemaps', async () => {
    const get = async (p) => {
      const r = await fetch(base + p, { redirect: 'manual' });
      return { status: r.status, type: r.headers.get('content-type'), text: await r.text(), location: r.headers.get('location') };
    };
    const robots = await get('/robots.txt');
    assert.match(robots.text, /Disallow: \/api\//);
    assert.match(robots.text, /Sitemap: .*\/sitemap\.xml/);

    const sign = await get('/fr/signs/VIENNA:B-01.1');
    assert.equal(sign.status, 200);
    assert.match(sign.type, /text\/html/);
    assert.match(sign.text, /<html lang="fr">/);
    assert.match(sign.text, /<link rel="canonical" href="[^"]*\/fr\/signs\/VIENNA:B-01\.1">/);
    assert.match(sign.text, /hreflang="de" href="[^"]*\/de\/signs\/VIENNA:B-01\.1"/);
    assert.match(sign.text, /application\/ld\+json/);
    assert.match(sign.text, /href="\/#\/sign\/VIENNA%3AB-01\.1"/);
    assert.doesNotMatch(sign.text, /<script>/); // nothing inline to run: the CSP stays strict

    assert.equal((await get('/signs/category/B')).status, 200);
    const country = db.prepare('SELECT jurisdiction FROM sign_codes LIMIT 1').get().jurisdiction;
    assert.equal((await get(`/es/countries/${country}`)).status, 200);
    const index = await get('/de/signs/');
    assert.match(index.text, /Dataset/);
    assert.match(index.text, new RegExp(`/de/countries/${country}`));

    assert.equal((await get('/signs/VIENNA:NOPE')).status, 404);
    assert.match((await get('/signs/VIENNA:NOPE')).text, /noindex/);
    assert.equal((await get('/signs')).location, '/signs/');

    const sitemap = await get('/sitemap.xml');
    assert.match(sitemap.text, /\/sitemaps\/es\.xml/);
    const fr = await get('/sitemaps/fr.xml');
    assert.match(fr.text, /<loc>[^<]*\/fr\/signs\/VIENNA:B-01\.1<\/loc>/);
    assert.equal((await get('/sitemaps/xx.xml')).status, 404);

    // a hostile name stays text
    const hostile = db.prepare("SELECT reference, data FROM signs WHERE reference='VIENNA:B-01.1'").get();
    const entry = JSON.parse(hostile.data);
    db.prepare("UPDATE signs SET data=? WHERE reference='VIENNA:B-01.1'").run(JSON.stringify({ ...entry, name: { ...entry.name, es: '<img src=x onerror=alert(1)>' } }));
    try {
      const es = await get('/es/signs/VIENNA:B-01.1');
      assert.doesNotMatch(es.text, /<img src=x/);
      assert.match(es.text, /&lt;img src=x/);
    } finally {
      db.prepare("UPDATE signs SET data=? WHERE reference='VIENNA:B-01.1'").run(hostile.data);
    }
  });
});

describe('signs outside the Convention gathered into a Convention sign', () => {
  test('found from either side, proposed by a contributor, gathered into the design with the same (or closest) look', async () => {
    const before = db.prepare("SELECT data, version FROM signs WHERE reference='VIENNA:B-01.1'").get();
    const tpl = JSON.parse(before.data); // as the earlier tests left it
    const d0 = tpl.officialSign.designs[0];
    const make = (reference, jur, cc, description, name, category = 'OTHER-B', look = {}) => {
      const e = { ...structuredClone(tpl), reference, category, name: { en: name }, relatedSigns: [], legacyReferences: [] };
      const unit = { ...structuredClone(Object.values(d0.jurisdictions)[0]), countryCode: cc, description: { en: description } };
      unit.languages = { en: { code: `${cc}:G1`, codes: [`${cc}:G1`], text: null, description: null } };
      unit.osm = { traffic_sign: [] };
      e.officialSign.designs = [{ ...structuredClone(d0), ...look, versions: [], jurisdictions: { [jur]: unit } }];
      normalizeEntry(e);
      storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
    };
    const meaning = tpl.name.en; // the Convention sign's name, as the earlier tests left it
    const has = jurisdictionsOf(tpl);
    assert.ok(!has.has('kenya') && !has.has('peru') && has.has('austria'));
    make('OTHER:B9901', 'kenya', 'ke', meaning, 'Kenya sign G1');
    make('OTHER:SD9902', 'peru', 'pe', `${meaning}.`, 'Peru sign G2', 'OTHER-SD', { background_color: 'orange' }); // close look
    make('OTHER:B9903', 'austria', 'at', meaning, 'Austria sign G3'); // Austria already has B-01.1
    const c = new Client();
    const near = async (r) => (await c.req('GET', `/api/v1/signs/${encodeURIComponent(r)}/near-duplicates`)).data.items;
    // from the Convention sign: the OTHER signs that are most likely it (not one of a country it already has)
    assert.deepEqual((await near('VIENNA:B-01.1')).map((x) => x.reference).sort(), ['OTHER:B9901', 'OTHER:SD9902']);
    // from an OTHER sign: the Convention sign is proposed, marked as such
    const fromOther = (await near('OTHER:B9901')).find((x) => x.reference === 'VIENNA:B-01.1');
    assert.ok(fromOther?.convention);

    // a contributor proposes; two Convention signs cannot be gathered
    const pr = new Client();
    await signUp(pr, 'conventionist@example.org', 'Conventionist', 'conventionist long password');
    const other = db.prepare("SELECT reference FROM signs WHERE deleted=0 AND reference LIKE 'VIENNA:B-%' AND reference<>'VIENNA:B-01.1'").get()?.reference
      ?? db.prepare("SELECT reference FROM signs WHERE deleted=0 AND reference LIKE 'VIENNA:%' AND reference<>'VIENNA:B-01.1'").get().reference;
    assert.equal((await pr.req('POST', '/api/v1/gather-proposals', { signs: ['VIENNA:B-01.1', other, 'OTHER:B9901'] })).data.error.code, 'two_conventions');
    const made = await pr.req('POST', '/api/v1/gather-proposals', { signs: ['OTHER:B9901', 'VIENNA:B-01.1'] });
    assert.equal(made.status, 201);
    const m = new Client();
    await m.req('POST', '/api/v1/auth/login', { email: 'mod@example.org', password: 'moderator-password-1' });
    const accepted = await m.req('POST', `/api/v1/gather-proposals/${made.data.id}/accept`, {});
    assert.equal(accepted.status, 200);
    assert.equal(accepted.data.reference, 'VIENNA:B-01.1', 'the Convention sign receives, whatever the order');
    let sign = (await c.req('GET', '/api/v1/signs/VIENNA%3AB-01.1')).data;
    const designs = JSON.parse(before.data).officialSign.designs.length;
    assert.deepEqual(sign.data.name, JSON.parse(before.data).name, 'the general title stays the Convention one');
    assert.equal(sign.data.officialSign.designs.length, designs, 'same look: no new design');
    assert.ok(sign.data.officialSign.designs[0].jurisdictions.kenya);
    assert.ok(sign.data.legacyReferences.some((r) => /^OTHER:B-deleted-\d+$/.test(r)), 'the gathered sign, under its archived name');

    // a moderator gathers directly from the Convention sign; the close look joins the closest design
    const sd = db.prepare("SELECT reference FROM signs WHERE deleted=0 AND data LIKE '%Peru sign G2%'").get().reference;
    const r = await m.req('POST', '/api/v1/signs/VIENNA%3AB-01.1/gather', { version: sign.version, signs: [sd] });
    assert.equal(r.status, 200);
    assert.equal(r.data.reference, 'VIENNA:B-01.1');
    assert.equal(r.data.deleted, false);
    sign = (await c.req('GET', '/api/v1/signs/VIENNA%3AB-01.1')).data;
    assert.equal(sign.data.officialSign.designs.length, designs, 'close look: the closest design');
    assert.ok(sign.data.officialSign.designs.some((d) => d.jurisdictions.peru));
    assert.equal(db.prepare('SELECT deleted FROM signs WHERE reference=?').get(sd)?.deleted ?? 1, 1);

    // the moderators' list: a group around the Convention sign
    make('OTHER:B9904', 'peru_lima', 'pe', meaning, 'Lima sign G4');
    const groups = (await m.req('GET', '/api/v1/duplicates')).data.groups;
    const g = groups.find((x) => x.into.reference === 'VIENNA:B-01.1');
    assert.ok(g?.into.convention);
    assert.ok(g.members.some((x) => x.name.en === 'Lima sign G4'));
    assert.ok(!groups.some((x) => x.members.some((y) => y.reference.startsWith('VIENNA:'))), 'a Convention sign only receives');

    // back as it was for the other tests
    const gone = db.prepare("SELECT reference FROM signs WHERE data LIKE '% sign G_\"%'").all().map((x) => x.reference);
    for (const ref of gone) for (const table of ['revisions', 'sign_codes', 'signs']) db.prepare(`DELETE FROM ${table} WHERE reference=?`).run(ref);
    const v = db.prepare("SELECT version FROM signs WHERE reference='VIENNA:B-01.1'").get().version;
    storeSign(db, JSON.parse(before.data), { version: v + 1, userId: null, ts: now(), insert: false });
  });
});

describe('previous and next sign', () => {
  test('a sign gives its neighbours in the catalogue, on the API and on its plain page', async () => {
    const c = new Client();
    const list = db.prepare("SELECT reference FROM signs WHERE deleted=0 AND reference LIKE 'VIENNA:%' ORDER BY sort_key").all().map((r) => r.reference);
    assert.ok(list.length >= 2);
    const get = async (ref) => (await c.req('GET', `/api/v1/signs/${encodeURIComponent(ref)}`)).data.neighbours;
    assert.deepEqual(await get(list[0]), { previous: null, next: list[1] });
    assert.deepEqual(await get(list.at(-1)), { previous: list.at(-2), next: null });
    const html = await (await fetch(`${base}/fr/signs/${list[0]}`)).text();
    assert.match(html, /rel="next"/);
    assert.doesNotMatch(html, /rel="prev"/);
  });
});

describe('order of the designs', () => {
  test('Convention designs first, then by look, whatever the number of countries; data keeps its order', async () => {
    const before = db.prepare("SELECT data, version FROM signs WHERE reference='VIENNA:B-01.1'").get();
    const entry = JSON.parse(before.data);
    const base = entry.officialSign.designs[0];
    const unit = Object.values(base.jurisdictions)[0];
    const design = (background_color, versions, countries) => ({
      ...structuredClone(base), background_color, versions,
      jurisdictions: Object.fromEntries(countries.map((k) => [k, structuredClone(unit)])),
    });
    // 'orange' matches no official model: unofficial
    entry.officialSign.designs = [design('orange', [], ['a', 'b', 'c']), design('white', ['2006'], []), design('white', ['2006'], ['a']), design('yellow', ['2006'], ['a', 'b'])];
    storeSign(db, entry, { version: before.version + 1, userId: null, ts: now(), insert: false });
    try {
      const sign = (await new Client().req('GET', '/api/v1/signs/VIENNA%3AB-01.1')).data;
      assert.deepEqual(sign.design_order, [1, 2, 3, 0]); // white (even unused), white, yellow, then the unofficial one
      assert.equal(sign.data.officialSign.designs[0].background_color, 'orange', 'the data is not reordered');
    } finally {
      storeSign(db, JSON.parse(before.data), { version: before.version + 2, userId: null, ts: now(), insert: false });
    }
  });
});

describe('gathering plan (tools/gather)', () => {
  test('sure groups are gathered, likely ones wait for a moderator under their new numbers; a changed sign is left alone', () => {
    const tpl = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const d0 = tpl.officialSign.designs[0];
    const make = (reference, jur, cc) => {
      const e = { ...structuredClone(tpl), reference, category: 'OTHER-B', name: { en: reference }, relatedSigns: [], legacyReferences: [] };
      const unit = { countryCode: cc, languages: { en: { code: `${cc}:Z1`, codes: [`${cc}:Z1`], text: null, description: null } }, additional: { top: [], bottom: [] }, osm: { traffic_sign: [] } };
      e.officialSign.designs = [{ ...structuredClone(d0), versions: [], jurisdictions: { [jur]: unit } }];
      normalizeEntry(e);
      storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
      return { ref: reference, codes: [`${cc}:Z1`] };
    };
    const [a, b, c, d] = [make('OTHER:B9801', 'kenya', 'ke'), make('OTHER:B9802', 'ghana', 'gh'), make('OTHER:B9803', 'togo', 'tg'), make('OTHER:B9804', 'benin', 'bj')];
    const plan = {
      // the second group names a sign that is no longer what it was: left alone
      groups: [{ signs: [a, b], score: 0.99 }, { signs: [c, { ref: d.ref, codes: ['bj:Z2'] }], score: 0.99 }],
      proposals: [{ signs: [c, d], score: 0.7, why: ['arrows differ'] }],
    };
    const config = loadConfig({ imagesDir: os.tmpdir() + '/none', viennaImagesDir: os.tmpdir() + '/none' });
    const dry = applyGathering(db, config, plan, { dryRun: true });
    assert.deepEqual([dry.groups, dry.gathered, dry.skipped, dry.proposals], [1, 1, 1, 1]);
    assert.equal(db.prepare('SELECT deleted FROM signs WHERE reference=?').get('OTHER:B9802').deleted, 0, 'a dry run changes nothing');

    const r = applyGathering(db, config, plan);
    assert.deepEqual([r.groups, r.gathered, r.skipped, r.proposals], [1, 1, 1, 1]);
    const holder = (code) => db.prepare('SELECT reference FROM signs WHERE deleted=0 AND data LIKE ?').get(`%"${code}"%`).reference;
    assert.equal(holder('ke:Z1'), holder('gh:Z1'));
    const pending = db.prepare("SELECT * FROM gather_proposals WHERE status='pending' ORDER BY id DESC").get();
    assert.deepEqual(JSON.parse(pending.signs).sort(), [holder('tg:Z1'), holder('bj:Z1')].sort());
    assert.match(pending.comment, /arrows differ/);
    assert.equal(pending.proposed_by, null, 'proposed by the automatic comparison');

    // a later renumbering moves the proposal with its signs
    transaction(db, () => {
      db.prepare('UPDATE signs SET country_count=99 WHERE reference=?').run(holder('bj:Z1'));
      renumberOthers(db, ['B']);
    });
    assert.deepEqual(JSON.parse(db.prepare('SELECT signs FROM gather_proposals WHERE id=?').get(pending.id).signs).sort(), [holder('tg:Z1'), holder('bj:Z1')].sort());
  });
});

describe('validated picture proposals (tools/mapping)', () => {
  test('only approved or corrected items are imported: a picture on its code, a new code next to another', async () => {
    const dir = path.join(config.imagesDir, 'be_belgium', 'b_priority_signs', 'other');
    fs.mkdirSync(dir, { recursive: true });
    const svg = (w) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="10"/>`;
    const rel = (n) => `be_belgium/b_priority_signs/other/${n}`;
    for (const [n, w] of [['BE-B1_old.svg', 11], ['BE-B1bis.svg', 12], ['BE-B1ter.svg', 13], ['BE-B1q.svg', 14]]) fs.writeFileSync(path.join(dir, n), svg(w));
    // a national sign of the database as it is now (earlier tests moved some around)
    const { code: anchor, reference: ref } = db.prepare("SELECT c.code, c.reference FROM sign_codes c JOIN signs s ON s.reference=c.reference WHERE s.deleted=0 AND c.country_code='be' AND c.reference LIKE 'VIENNA:%' LIMIT 1").get();
    const before = db.prepare("SELECT version FROM signs WHERE reference=?").get(ref).version;
    const file = { format: 'panomatix-proposals/1', items: [
      { id: 'p1', type: 'picture', image: { path: rel('BE-B1_old.svg') }, proposal: { code: anchor }, status: 'approved' },
      { id: 'p2', type: 'unit', image: { path: rel('BE-B1bis.svg') }, proposal: { code: 'be:B1bis', with: anchor }, status: 'pending' },
      { id: 'p3', type: 'unit', image: { path: rel('BE-B1ter.svg') }, proposal: { code: 'be:B1x', with: 'zz:none' }, status: 'corrected', decision: { final: { code: 'be:B1ter', with: anchor } } },
      { id: 'p4', type: 'picture', image: { path: rel('BE-B1q.svg') }, proposal: { code: 'be:NOPE' }, status: 'approved' },
      { id: 'p5', type: 'picture', image: { path: rel('BE-B1q.svg'), sha256: 'x' }, proposal: { code: anchor }, status: 'rejected' },
    ] };
    const dry = applyMapping(db, config, file, { dryRun: true });
    assert.equal(dry.applied, 2, JSON.stringify(dry.outcomes));
    assert.equal(db.prepare("SELECT COUNT(*) n FROM images WHERE path LIKE '%/BE-B1_old.svg' OR path LIKE '%/BE-B1ter.svg'").get().n, 0, 'a dry run changes nothing');
    const r = applyMapping(db, config, file);
    assert.deepEqual([r.applied, r.pictures, r.units, r.skipped], [2, 1, 1, 1]);
    assert.match(r.outcomes.p4, /no sign has the code be:NOPE/);
    assert.equal(r.outcomes.p2, undefined, 'pending items are left alone');
    assert.equal(db.prepare('SELECT code FROM images WHERE path=?').get(rel('BE-B1_old.svg')).code, anchor);
    const after = db.prepare("SELECT version FROM signs WHERE reference=?").get(ref);
    assert.equal(after.version, before + 1);
    const holder = db.prepare('SELECT reference, jurisdiction FROM sign_codes WHERE code=?');
    assert.deepEqual(holder.get('be:B1ter'), holder.get(anchor), 'a variant of the Belgian sign there');
    // run twice: nothing new
    const again = applyMapping(db, config, file);
    assert.equal(again.units, 0);
    assert.equal(db.prepare("SELECT version FROM signs WHERE reference=?").get(ref).version, before + 1);
  });
});

describe('the To review page', () => {
  test('a batch of pictures: listed surest first, accepted (applied at once), corrected, refused, never twice', async () => {
    const m = new Client();
    await m.req('POST', '/api/v1/auth/login', { email: 'mod@example.org', password: 'moderator-password-1' });
    const pr = new Client();
    await signUp(pr, 'reviewer-contrib@example.org', 'Contrib', 'contributor long password');
    const dir = path.join(config.imagesDir, 'be_belgium', 'c_prohibitory', 'other');
    fs.mkdirSync(dir, { recursive: true });
    const rel = (n) => `be_belgium/c_prohibitory/other/${n}`;
    const shas = {};
    for (const [n, w] of [['BE-R1_old.svg', 21], ['BE-R1new.svg', 22], ['BE-R1x.svg', 23]]) {
      const raw = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="10"/>`;
      fs.writeFileSync(path.join(dir, n), raw);
      shas[n] = (await import('node:crypto')).createHash('sha256').update(raw).digest('hex');
    }
    const { code: anchor, reference: ref } = db.prepare("SELECT c.code, c.reference FROM sign_codes c JOIN signs s ON s.reference=c.reference WHERE s.deleted=0 AND c.country_code='be' AND c.reference LIKE 'VIENNA:%' LIMIT 1").get();
    const item = (n, proposal, extra = {}) => ({ id: `img-${n}`, image: { path: rel(n), sha256: shas[n], country: 'be' }, type: proposal.type, proposal, status: 'pending', confidence: 0.5, reason: 'test', alternatives: [], ...extra });
    const file = { format: 'panomatix-proposals/1', items: [
      item('BE-R1_old.svg', { type: 'picture', code: anchor }, { confidence: 0.97, auto: true }),
      item('BE-R1new.svg', { type: 'unit', code: 'be:R1new', with: 'zz:none' }),
      item('BE-R1x.svg', { type: 'picture', code: anchor }),
    ] };
    assert.equal((await pr.req('POST', '/api/v1/review/batches', { file })).status, 403, 'moderators only');
    let r = await m.req('POST', '/api/v1/review/batches', { file });
    assert.deepEqual([r.data.kind, r.data.added], ['picture', 3]);
    assert.equal((await m.req('POST', '/api/v1/review/batches', { file })).data.added, 0, 'a picture is proposed once');
    assert.equal((await m.req('POST', '/api/v1/review/batches', { file: { nope: 1 } })).data.error.code, 'unknown_batch');

    const list = (await m.req('GET', '/api/v1/review?kind=picture')).data;
    assert.equal(list.counts.picture, 3);
    const [first, ...rest] = list.items;
    assert.equal(first.file, 'BE-R1_old.svg', 'the surest first');
    assert.equal(first.proposal.target.reference, ref);
    const byFile = (f) => list.items.find((x) => x.file === f);
    assert.equal(byFile('BE-R1new.svg').proposal.target, null, 'its anchor is unknown');
    assert.ok(rest.length === 2);

    // accepted: the picture is attached to the code, the running site shows it
    r = await m.req('POST', `/api/v1/review/picture/${first.id}`, { action: 'accept' });
    assert.equal(r.status, 200);
    assert.equal(db.prepare('SELECT code FROM images WHERE path=?').get(rel('BE-R1_old.svg')).code, anchor);
    assert.ok((await m.req('GET', `/api/v1/images?code=${encodeURIComponent(anchor)}`)).data.images.some((u) => u.endsWith('BE-R1_old.svg')));
    assert.equal((await m.req('POST', `/api/v1/review/picture/${first.id}`, { action: 'accept' })).data.error.code, 'not_pending');

    // as proposed it does not fit: refused with why, it stays; corrected, it is added next to the anchor
    const unit = byFile('BE-R1new.svg');
    r = await m.req('POST', `/api/v1/review/picture/${unit.id}`, { action: 'accept' });
    assert.equal(r.data.error.code, 'does_not_fit');
    assert.match(r.data.error.message, /zz:none/);
    r = await m.req('POST', `/api/v1/review/picture/${unit.id}`, { action: 'accept', final: { type: 'unit', code: 'be:R1new', with: anchor } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.added, true);
    assert.equal((await m.req('GET', '/api/v1/review/lookup?code=be:R1new')).data.reference, ref);
    assert.match(db.prepare('SELECT comment FROM revisions WHERE reference=? ORDER BY id DESC LIMIT 1').get(ref).comment, /be:R1new: added/);

    // refused: nothing changes
    r = await m.req('POST', `/api/v1/review/picture/${byFile('BE-R1x.svg').id}`, { action: 'reject' });
    assert.equal(r.data.status, 'rejected');
    assert.equal(db.prepare('SELECT COUNT(*) n FROM images WHERE path=?').get(rel('BE-R1x.svg')).n, 0);
    assert.equal((await m.req('GET', '/api/v1/review?kind=picture')).data.counts.picture, 0);
  });

  test('gatherings: a plan of tools/gather is queued, not applied; one sign can be left out', async () => {
    const tpl = structuredClone(fixture.find((x) => x.reference === 'VIENNA:B-01.1'));
    const d0 = tpl.officialSign.designs[0];
    const jurs = Object.keys(d0.jurisdictions);
    const make = (reference, jur, name) => {
      const e = { ...structuredClone(tpl), reference, category: 'OTHER-H', name: { en: name }, relatedSigns: [], legacyReferences: [] };
      e.officialSign.designs = [{ ...structuredClone(d0), versions: [], jurisdictions: { [jur]: structuredClone(d0.jurisdictions[jur]) } }];
      normalizeEntry(e);
      storeSign(db, e, { version: 1, userId: null, ts: now(), insert: true });
      return { ref: reference, codes: Object.values(e.officialSign.designs[0].jurisdictions[jur].languages).flatMap((l) => l.codes) };
    };
    const a = make('OTHER:H9901', jurs[0], 'Review A');
    const b = make('OTHER:H9902', jurs[1], 'Review B');
    const c = make('OTHER:H9903', jurs[2], 'Review C');
    const m = new Client();
    await m.req('POST', '/api/v1/auth/login', { email: 'mod@example.org', password: 'moderator-password-1' });
    const plan = { groups: [{ signs: [a, b, c], score: 0.99 }], proposals: [{ signs: [a, { ref: 'OTHER:H1', codes: ['zz:gone'] }], score: 0.8, why: ['text'] }] };
    let r = await m.req('POST', '/api/v1/review/batches', { file: plan });
    assert.deepEqual([r.data.kind, r.data.added, r.data.skipped], ['gather', 1, 1]);
    assert.equal(db.prepare('SELECT deleted FROM signs WHERE reference=?').get('OTHER:H9902').deleted, 0, 'nothing applied');
    assert.equal((await m.req('POST', '/api/v1/review/batches', { file: plan })).data.added, 0, 'not twice');
    const item = (await m.req('GET', '/api/v1/review?kind=gather')).data.items.find((x) => x.signs.some((s) => s.reference === 'OTHER:H9901'));
    assert.equal(item.sure, true);
    assert.equal(item.automatic, true);
    assert.equal(item.signs.length, 3);
    // C left out, by its place in the proposal (still right after a renumbering)
    const before = (await m.req('GET', '/api/v1/review?kind=gather')).data;
    const left = item.signs.find((s) => !['OTHER:H9901', 'OTHER:H9902'].includes(s.reference));
    assert.ok(Number.isInteger(left.at));
    r = await m.req('POST', `/api/v1/review/gather/${item.id}`, { action: 'accept', leave: [left.at] });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const after = (await m.req('GET', '/api/v1/review?kind=gather')).data;
    assert.deepEqual([after.counts.gather, after.done.gather], [before.counts.gather - 1, before.done.gather + 1], 'left and done');
    assert.deepEqual(r.data.gathered, ['OTHER:H9902']);
    assert.equal(db.prepare("SELECT deleted FROM signs WHERE json_extract(data, '$.name.en')='Review C'").get().deleted, 0);
    assert.match(db.prepare('SELECT comment FROM revisions WHERE reference=? ORDER BY id DESC LIMIT 1').get(r.data.reference).comment, /automatic comparison/);
    // look for duplicates: whatever it finds is queued, nothing gathered
    r = await m.req('POST', '/api/v1/review/scan', {});
    assert.equal(r.status, 200);
    assert.ok(r.data.added <= r.data.found);
    for (const ref of ['OTHER:H9901', 'OTHER:H9902', 'OTHER:H9903']) db.prepare("UPDATE signs SET deleted=1 WHERE reference=?").run(ref);
    db.prepare("UPDATE signs SET deleted=1 WHERE json_extract(data, '$.name.en') LIKE 'Review %'").run();
  });
});
