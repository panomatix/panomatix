// API page: a guide (what the API is, how the data is organised, reading, signing in, editing, limits and
// errors, a full example) in the language of the site, then the reference of every endpoint (technical, English).
import { get } from '../api.js';
import { h } from '../dom.js';
import { t } from '../i18n.js';

const ENDPOINTS = [
  ['Accounts', [
    ['POST', '/api/v1/auth/register', '{email, display_name, lang?} → 202. Emails a link to choose the password (or, for a known address, a reset link). Same answer either way.'],
    ['POST', '/api/v1/auth/forgot-password', '{email, lang?} → 202. Emails a password reset link if the address has an account.'],
    ['GET', '/api/v1/auth/mail-status', '{available} — false once the daily email cap (PANOMATIX_MAIL_DAILY_LIMIT) is reached; register and forgot-password then answer 503 mail_quota_reached.'],
    ['POST', '/api/v1/auth/link', '{token} → {purpose: "verify"|"reset", email, display_name}, or 400 invalid_token.'],
    ['POST', '/api/v1/auth/set-password', '{token, password} — uses the emailed link once: sets the password, confirms the address, signs out other sessions and opens a cookie session.'],
    ['POST', '/api/v1/auth/login', '{email, password, mode?} — mode "cookie" (browser, returns csrf_token) or "token" (returns {token, token_type: "Bearer"} for scripts).'],
    ['POST', '/api/v1/auth/logout', 'Ends the current session.'],
    ['GET', '/api/v1/auth/me', 'Current user (or null) and CSRF token.'],
    ['PATCH', '/api/v1/auth/me', '{display_name}'],
    ['POST', '/api/v1/auth/password', '{current_password, new_password} — signs out every other session.'],
    ['DELETE', '/api/v1/auth/me', '{password} — deletes the account; its edits stay in the history without the name. 409 last_admin for the only administrator.'],
  ]],
  ['Signs', [
    ['GET', '/api/v1/signs', 'Search: q, category, country (code or jurisdiction key), kind (vienna|other), page, per_page (≤ 200) → {total, page, per_page, items}.'],
    ['GET', '/api/v1/signs/{reference}', 'Full entry: {reference, version, deleted, data, images: {code: [urls]}, vienna_images: [{url, designs}], …}.'],
    ['POST', '/api/v1/signs', '{data, comment?} — create. The entry must follow the schema.'],
    ['PUT', '/api/v1/signs/{reference}', '{data, version, comment?} — replace. 409 edit_conflict if version is not the current one.'],
    ['DELETE', '/api/v1/signs/{reference}', '{version, comment?} — moderators. Soft delete, recorded in history. A deleted OTHER sign is renamed and answers with its new reference.'],
    ['POST', '/api/v1/signs/{reference}/restore', '{version, comment?} — moderators.'],
    ['POST', '/api/v1/signs/{reference}/merge', '{version, into, into_version?, assignments: [{loc, jur, design: index | "new"}], comment?} — moderators. Moves national signs of an OTHER sign into another sign; an OTHER sign left empty is deleted.'],
    ['GET', '/api/v1/signs/{reference}/revisions', 'List of versions.'],
    ['GET', '/api/v1/signs/{reference}/revisions/{version}', 'Content of one version.'],
    ['POST', '/api/v1/signs/{reference}/revert', '{version, to_version, comment?} — moderators. Creates a new version.'],
    ['POST', '/api/v1/validate', '{data} → {valid, errors: [{path, message}], normalized}. No write.'],
    ['GET', '/api/v1/compare', 'Sign × country matrix: category, kind (vienna|other|all), countries (comma-separated jurisdiction keys), q, only_filled, page.'],
    ['GET', '/api/v1/changes', 'Recent changes: page, per_page, user.'],
    ['GET', '/api/v1/codes?q=', 'Autocomplete of national codes and references.'],
    ['GET', '/api/v1/export', 'Whole database in the full_database.json format.'],
    ['GET', '/api/v1/export/xlsx', '?lang=en|fr|de|es & the filters of /signs and /compare (q, category, kind, country, countries) — an Excel workbook: Signs, National signs (one row per country and language: design, codes, text, description, values, OSM tag, picture), Countries (sign × country codes), About.'],
  ]],
  ['Designs and kinds', [
    ['GET', '/api/v1/signs/{reference}/designs/{index}/similar', 'The designs, of the signs of the same category (Convention and outside), closest to this one: {items: [{reference, design, labels, score, reasons: {same_look, look, shared_codes, close_name, same_sign}}]}.'],
    ['GET', '/api/v1/signs/{reference}/near-duplicates', 'Signs most likely the same as this one: same category (any for an unclassified SD sign, and SD signs for a classified one), no country in common, the same meaning (English name or description), the same look (a close one with an SD sign). For an OTHER sign the Convention signs are searched too; for a Convention sign, the OTHER signs.'],
    ['GET', '/api/v1/signs/{reference}/graft-analysis', 'Every OTHER sign likely to belong in this sign (same meaning, no country in common, categories compatible), graded sure / likely / check; for each of its places, the design of this sign it would join (same look, close look) or "new".'],
    ['GET', '/api/v1/signs/{reference}/reorganize-analysis?scope=sign|category', 'National signs filed in a design of another look than their picture shows (shape, background colour read from the pixels), with the design they would join or a new one; for the whole category with scope=category (20 s at most). Also the national signs whose English description fits another sign of the category better (words only).'],
    ['POST', '/api/v1/signs/{reference}/reorganize', '{version, moves: [{loc, jur, design: index | "new", labels?}], comment?} — moderators. Files national signs of this sign in other designs; those leaving for the same new look share one new design; emptied designs of an OTHER sign go.'],
    ['POST', '/api/v1/signs/{ref}/category', '{category, version, comment?} — moderators. A sign outside the Convention filed under the wrong letter moves to the category A–H: it becomes a new OTHER sign of that letter (old reference kept as a legacy reference), the old one is deleted, both letters are renumbered.'],
    ['POST', '/api/v1/images/transfer', '{path, from, to} — signed in. A picture of the national code `from` goes to the code `to` (any design or sign): hidden for `from`, the main picture of `to`.'],
    ['POST', '/api/v1/signs/{reference}/graft', '{version, items: [{from, version?, assignments: [{loc, jur, design}]}], comment?} — moderators. Moves the national signs of each `from` into this sign, into the design given (an index) or a new design ("new"); a sign left without any country is deleted (restorable); the OTHER signs are renumbered once.'],
    ['POST', '/api/v1/signs/{reference}/gather', '{version, signs: [references], comment?} — moderators. Gathers near-identical signs into the Convention sign among them (at most one), else into the classified OTHER sign with the lowest number; the others are deleted (restorable).'],
    ['GET', '/api/v1/admin/backups', 'Administrators. Full snapshots and change backups kept on the server, the state of the last snapshot.'],
    ['POST', '/api/v1/admin/backups', 'Administrators. Write the changes since the last backup and a full snapshot now.'],
    ['GET', '/api/v1/admin/backups/files/{name}', 'Administrators. Download one backup file.'],
    ['POST', '/api/v1/gather-proposals', '{signs: [references], comment?} — any signed-in user. Proposes gathering near-identical signs (OTHER signs and at most one Convention sign); a moderator confirms or refuses it. One pending proposal per set of signs.'],
    ['GET', '/api/v1/gather-proposals', 'Moderators. The first 100 pending proposals (oldest first), with their signs, and their total number.'],
    ['POST', '/api/v1/gather-proposals/{id}/accept', 'Moderators. Gathers the signs as the proposal says; refused if a sign was deleted or changed since.'],
    ['POST', '/api/v1/gather-proposals/{id}/reject', 'Moderators. Closes the proposal; nothing changes.'],
    ['GET', '/api/v1/duplicates', 'Moderators. Every group of near-identical signs in the database, around the sign the others would join (a Convention sign when there is one); each member says why and whether it is sure.'],
    ['POST', '/api/v1/duplicates/gather', '{groups: [{signs: [references]}], comment?} — moderators. Gathers several groups in one go; the OTHER signs are renumbered once at the end.'],
    ['GET', '/api/v1/review?kind=all|gather|picture', 'Moderators. The To review queue: pending gatherings and picture proposals, surest first (200 at most), and how many of each kind.'],
    ['GET', '/api/v1/review/lookup?code=fr:A14', 'Moderators. The sign of a national code, with its picture.'],
    ['POST', '/api/v1/review/gather/{id}', '{action: "accept"|"reject", signs?} — moderators. Accepting gathers the signs at once (only `signs`, at least two, when given).'],
    ['POST', '/api/v1/review/picture/{id}', '{action: "accept"|"reject", final?: {type: "picture"|"unit", code, with?, main?}} — moderators. Accepting attaches the picture to its code, or adds the new code next to `with`; 409 does_not_fit with why, the proposal stays.'],
    ['POST', '/api/v1/review/batches', '{file} — moderators. Adds a batch to the queue: proposals.json of tools/mapping (a picture is proposed once) or plan.json of tools/gather (a set of signs already waiting or refused is not added again). Nothing is applied.'],
    ['POST', '/api/v1/review/scan', 'Moderators. Looks for duplicates over the database and adds the groups found to the queue.'],
    ['GET', '/api/v1/signs/{reference}/design-suggestions', 'Looks used by the Convention signs of the same category, with an official picture, most used first.'],
    ['POST', '/api/v1/signs/{reference}/designs', '{version, labels: {shape, background_color, …}, comment?} — add an unofficial design.'],
    ['PATCH', '/api/v1/signs/{reference}/designs/{index}', '{version, labels?, mirrored?, notes?, comment?} — change a design. 409 design_exists if another design already has that look.'],
    ['DELETE', '/api/v1/signs/{reference}/designs/{index}', '{version, national: "move"|"delete", to?: "d1"|"r0", comment?} — remove a design; its national signs move to `to` or go with it.'],
    ['POST', '/api/v1/signs/{reference}/designs/{index}/merge', '{version, into: index, comment?} — merge into another design of the same sign.'],
    ['POST', '/api/v1/signs/{reference}/designs/{index}/move', '{version, to: reference | {category}, to_version?, into?: index | "new", name?, comment?} — move to another sign (or a new OTHER sign of a category). → {reference, loc, from, deleted}.'],
    ['PUT', '/api/v1/signs/{reference}/kinds', '{version, kinds: {parameter?, pairedWith?, label?, values: [{value, label}]} | null, comment?} — the sign\'s list of kinds; a kind removed leaves its national signs; null stops grouping by kind.'],
    ['PUT', '/api/v1/signs/{reference}/units/{loc}/{country}/kinds', '{version, values: ["motorway", …], comment?} — the kinds of one national sign.'],
  ]],
  ['National signs and panels', [
    ['GET', '/api/v1/signs/{reference}/units/{loc}/{country}', 'One national sign: loc = d<n> (design n, from 0) or r<n> (related sign n). Returns its data (a template if absent), the places it can move to, the Convention panels and the panel checks.'],
    ['PUT', '/api/v1/signs/{reference}/units/{loc}/{country}', '{version, data, comment?} — create or replace that national sign only. 422 invalid_panels if a panel cannot be added.'],
    ['DELETE', '/api/v1/signs/{reference}/units/{loc}/{country}', '{version, comment?} — remove it.'],
    ['POST', '/api/v1/signs/{reference}/units/{loc}/{country}/move', '{version, to: {reference?, loc}, code?, comment?} — move it (or only its variant `code`) to another design or related sign, of this sign or another. 409 if the country is already there. `to: {reference?, loc: "new", labels}` creates a design with that look for it (409 `design_exists`).'],
    ['POST', '/api/v1/signs/{reference}/units/move', '{version, from: loc, jurs: [country…], to: {reference, loc}, comment?} — move several countries at once; a country already there joins its national sign; `to.loc` may be "new" with `to.labels`, as above.'],
    ['GET', '/api/v1/signs/{reference}/countries/{country}', 'Everything one country says about the sign, across designs.'],
    ['PUT', '/api/v1/signs/{reference}/countries/{country}', '{version, variants: [{design: index | {new: labels}, data}], comment?} — replace all of that country\'s variants at once.'],
    ['GET', '/api/v1/panels?country=fr&q=', 'Panels a national sign of that country can carry: its national panels (H / OTHER-H) and the Convention ones (H).'],
    ['POST', '/api/v1/panels/check', '{reference, country_code, additional} → {ok, checks: [{position, slot, reference, level: ok|warning|error, message}]}. No write.'],
  ]],
  ['Images', [
    ['GET', '/api/v1/images?code=fr:B14', 'Images of a national code (all=1 lists the hidden ones too).'],
    ['POST', '/api/v1/images', 'multipart/form-data: file (SVG, PNG, JPEG, GIF, WebP ≤ 20 MB) + code. Compressed (bitmaps → WebP, ≤ 2000 px, metadata removed), then filed next to the sign that owns the code. Returns {path, url, bytes, original_bytes}.'],
    ['POST', '/api/v1/images/from-url', '{code, url} — the picture of a code from a Wikipedia or Wikimedia Commons link (file page, image viewer #/media/…, or upload.wikimedia.org). The original file is downloaded, checked and filed like an upload; it becomes the main picture.'],
    ['POST', '/api/v1/images/choice', '{code, path, action: "hide"|"show"|"main"} — which pictures of a code are shown, and which comes first.'],
    ['GET', '/media/{path}', 'Image files.'],
    ['GET', '/vienna-media/{path}', 'Official models of the Convention.'],
  ]],
  ['Reference data', [
    ['GET', '/api/v1/meta/schema', 'JSON Schema (2020-12) of an entry — every field, closed vocabularies included.'],
    ['GET', '/api/v1/meta/vocabularies', 'Shapes, colours, bands, panel positions, categories…'],
    ['GET', '/api/v1/meta/countries', 'Jurisdictions and country codes in use.'],
    ['GET', '/api/v1/meta/stats', 'Counters.'],
    ['GET', '/api/v1/wikidata/{id}', 'Label and description of a Wikidata item (signed-in users).'],
    ['GET', '/api/v1/health', '{ok: true}'],
  ]],
  ['Administration', [
    ['GET', '/api/v1/users', 'Moderators.'],
    ['PATCH', '/api/v1/users/{id}', '{role?, is_active?} — role: administrators only.'],
    ['POST', '/api/v1/users/{id}/password', '{new_password} — administrators.'],
  ]],
];

const ERRORS = [
  ['400', 'Bad request: a field is missing or wrong (e.g. missing_version, no_change).'],
  ['401', 'Not signed in, or the token has expired.'],
  ['403', 'Your role does not allow it (e.g. a design drawn by the Convention: moderators only).'],
  ['404', 'Unknown sign, design or national sign.'],
  ['409', 'edit_conflict: someone saved the sign since you read it. Read it again, then redo your change.'],
  ['422', 'The entry would not match the schema: details lists each problem with its path.'],
  ['429', 'Too many requests: wait for the time given by Retry-After, then retry.'],
];

const slug = (s) => s.toLowerCase().replace(/[^a-z]+/g, '-');

export async function viewApiDocs() {
  const stats = await get('/api/v1/meta/stats');
  const host = location.origin;
  const code = (s) => h('code', {}, s);
  const pre = (s) => h('pre.code', {}, s);
  const guide = [
    [t('What the API is for'), [
      h('p', {}, t('Everything the site shows and does goes through this API: you can use it to read the database, export it, or edit it from a script.')),
      h('ul', {},
        h('li', {}, t('Reading needs no account.')),
        h('li', {}, t('Editing needs an account, like on the site: each change is recorded in the history of the sign, under your name.')),
        h('li', {}, t('Requests and answers are JSON, over HTTPS, at {url}.', { url: `${host}/api/v1` }))),
    ]],
    [t('How the data is organised'), [
      h('ul', {},
        h('li', {}, t('A sign has a reference: {a} for a sign of the Vienna Convention, {b} for a sign outside it.', { a: 'VIENNA:B-01.1', b: 'OTHER:C12' })),
        h('li', {}, t('A sign has one or more designs (shape, colours…), numbered from 0: {loc} is the first one. Related signs are {r}.', { loc: 'd0', r: 'r0, r1…' })),
        h('li', {}, t('Under each design, each country has its national sign: its codes, texts, panels and parameters. A country is given by its key, e.g. {k}.', { k: 'france' })),
        h('li', {}, t('Every sign has a version number, which goes up by one at each change.'))),
      h('p', {}, t('The exact form of an entry is described by the schema: {url}.', { url: '/api/v1/meta/schema' })),
    ]],
    [t('Reading'), [
      h('p', {}, t('Search the signs, then read one:')),
      pre(`curl -s '${host}/api/v1/signs?q=stop&country=fr'
curl -s '${host}/api/v1/signs/VIENNA:B-01.1'`),
      h('p', {}, t('The whole database can also be downloaded at once: {url}.', { url: '/api/v1/export' })),
    ]],
    [t('Signing in from a script'), [
      h('p', {}, t('Sign in with your email and password and {mode}: the answer gives a token, to send in the {header} header of every request.', { mode: '"mode": "token"', header: 'Authorization' })),
      pre(`curl -s -X POST ${host}/api/v1/auth/login \\
  -H 'Content-Type: application/json' \\
  -d '{"email":"you@example.org","password":"…","mode":"token"}'
# → {"user": {…}, "token": "…", "token_type": "Bearer"}

curl -s ${host}/api/v1/auth/me -H 'Authorization: Bearer <token>'`),
      h('p.small.muted', {}, t('In a browser, the site uses a cookie instead, and sends the {h} header on every change.', { h: 'X-CSRF-Token' })),
    ]],
    [t('Editing'), [
      h('ol', {},
        h('li', {}, t('Read the sign: note its {v}.', { v: 'version' })),
        h('li', {}, t('Send your change with that version and, if you like, a comment that will show in the history.')),
        h('li', {}, t('If someone saved the sign in between, the answer is {c}: read it again and redo your change.', { c: '409 edit_conflict' }))),
      h('p', {}, t('To change a single national sign, there is no need to send the whole sign:')),
      pre(`curl -s -X PUT '${host}/api/v1/signs/VIENNA:B-01.1/units/d0/france' \\
  -H 'Authorization: Bearer <token>' -H 'Content-Type: application/json' \\
  -d '{"version": 12, "data": { … }, "comment": "Code fixed"}'`),
      h('p', {}, t('{url} checks an entry without saving anything.', { url: 'POST /api/v1/validate' })),
    ]],
    [t('Limits and errors'), [
      h('p', {}, h('strong', {}, t('One request per second.')), ' ',
        t('Scripts may send at most one request per second (per token, or per IP address without one). A faster request gets {c} with a {h} header: wait, then retry.', { c: '429 too_many_requests', h: 'Retry-After' })),
      h('p', {}, t('An error answers with a status code and {body}.', { body: '{"error": {"code", "message", "details?"}}' })),
      h('table.list.api', {}, h('tbody', {}, ERRORS.map(([s, d]) => h('tr', {}, h('td', {}, code(s)), h('td', {}, t(d)))))),
    ]],
    [t('A complete example'), [
      h('p', {}, t('In Python, with the requests library: read the French national sign of B-01.1, change its description and save it.')),
      pre(`import time, requests

API = "${host}/api/v1"
s = requests.Session()
token = s.post(f"{API}/auth/login", json={"email": "you@example.org", "password": "…", "mode": "token"}).json()["token"]
s.headers["Authorization"] = f"Bearer {token}"

time.sleep(1)  # one request per second
unit = s.get(f"{API}/signs/VIENNA:B-01.1/units/d0/france").json()
data = unit["data"]
data["languages"]["fr"]["description"] = "Le conducteur doit céder le passage."

time.sleep(1)
r = s.put(f"{API}/signs/VIENNA:B-01.1/units/d0/france",
          json={"version": unit["version"], "data": data, "comment": "Description of the sign"})
if r.status_code == 409:
    print("Someone edited the sign meanwhile: read it again.")
r.raise_for_status()`),
    ]],
  ];
  const toc = h('nav.api-toc', {}, h('strong', {}, t('Contents')), h('ol', {},
    guide.map(([title]) => h('li', {}, h('a', { href: '#/api', onclick: (e) => { e.preventDefault(); document.getElementById(`api-${slug(title)}`)?.scrollIntoView({ behavior: 'smooth' }); } }, title))),
    h('li', {}, h('a', { href: '#/api', onclick: (e) => { e.preventDefault(); document.getElementById('api-reference')?.scrollIntoView({ behavior: 'smooth' }); } }, t('All the endpoints')))));
  return h('section.page.apidocs', {},
    h('h1', {}, 'API'),
    h('p.lead', {}, t('The Panomatix database is open: read it, export it or improve it from your own programs.')),
    h('div.stats', {},
      [['Vienna signs', stats.vienna], ['National signs', stats.national], ['Contributors', stats.contributors], ['Edits so far', stats.edits]]
        .map(([label, n]) => h('div.stat', {}, h('strong', {}, n.toLocaleString()), h('span', {}, t(label))))),
    toc,
    guide.map(([title, body]) => h('section', { id: `api-${slug(title)}` }, h('h2', {}, title), body)),
    h('section', { id: 'api-reference' },
      h('h2', {}, t('All the endpoints')),
      h('p.small.muted', {}, t('Technical reference, in English. {ref} is a sign reference, {loc} a design (d0, d1…) or related sign (r0…), {country} a country key.', { ref: '{reference}', loc: '{loc}', country: '{country}' })),
      ENDPOINTS.map(([group, rows]) => h('section', {},
        h('h3', {}, group),
        h('table.list.api', {}, h('tbody', {}, rows.map(([m, p, d]) => h('tr', {},
          h('td', {}, h(`span.method.m-${m.toLowerCase()}`, {}, m)), h('td', {}, code(p)), h('td', {}, d))))))),
      h('p', {}, h('a', { href: '/api/v1/meta/schema', target: '_blank' }, 'sign.schema.json'))));
}
