# Panomatix website

Collaborative editor and REST API for `full_database.json`. Anyone can create an account (email, then a
password chosen from the confirmation link sent by email) and edit every field of a sign. Every change is versioned and can be reverted.

A sign page shows the sign and its ID (the rest behind **More information**), then its designs and its related
signs as tabs. Each tab lists the national signs as tiles with three actions: **Info**, **Move** (to another
design, related sign or sign — codes, texts and panels move along) and **Edit** (that national sign only: code,
image, texts, parameters, OSM tags, sources and its additional panels). Panels (*panonceaux*) are picked from
the country's own panels or the Convention's, and each one is checked: it must exist and belong to that country
or to the Convention (otherwise the save is refused); a panel outside category H, or not in the Convention's list
for the sign, is flagged as a warning. The full JSON editor stays available for everything else.

- **Back end:** Node.js ≥ 24.7 — `node:http`, `node:sqlite`, `node:crypto` (argon2id); three npm dependencies,
  all European: [Nodemailer](https://nodemailer.com) (Andris Reinman, Estonia; MIT-0) to send email,
  [sharp](https://sharp.pixelplumbing.com) (Lovell Fuller, UK; libvips; Apache-2.0) to compress images and
  [flag-icons](https://flagicons.lipis.dev) (Panayiotis Lipiridis, Greece; MIT) for the country flags, served by
  the site itself at `/flags/<code>.svg` (a region without a flag of its own, such as `ca-on`, gets its country's).
- **Front end:** plain HTML, CSS and JavaScript modules, no build step, served by the same process.
- **Interface languages:** English and French in full; German and Spanish partially (missing strings fall back to English).
  Add a language in [`public/js/i18n.js`](public/js/i18n.js).

## Run it

```sh
cd website
npm install                        # Nodemailer, sharp, flag-icons
npm run import                     # load ../full_database.json into data/panomatix.sqlite3 (≈ 5 s)
npm run create-user -- admin@example.org "Admin" admin   # prompts for the password
npm run dev                        # http://127.0.0.1:8080, plain-HTTP cookies allowed, emails printed on the console
npm test                           # API test suite
```

`npm start` runs in production mode: session cookies are `Secure`, so put it behind HTTPS, and set
`PANOMATIX_PUBLIC_URL` and `PANOMATIX_SMTP_URL` so the account emails are sent with the right links.

## Accounts by email

1. **Sign up** (`#/register`): display name + email. The account is created without a password and a link is
   emailed (valid 24 h). Signing up with an address that already has an account sends its owner a reset link
   instead; the page says the same thing in both cases, so it cannot be used to find out who is registered.
2. **The link** opens `#/set-password?token=…`: the user types the password twice; it confirms the address,
   sets the password and signs them in. A link works once; asking for a new one cancels the previous one.
3. **Forgot password** (`#/forgot-password`, linked from the sign-in page): same link, valid 1 h. Resetting
   signs out every other session.

The password page has a **Generate** button (32 random characters from the browser's cryptographic
generator, shown so it can be copied into a password manager) and warns not to reuse a password from
another site. **Delete my account** (account page, password required) erases the email, name and password;
the person's edits stay in the history without their name. The only administrator cannot delete themselves.

**Daily email cap.** Every email of the site counts toward `PANOMATIX_MAIL_DAILY_LIMIT` (300 per 24 h by
default, the quota of Brevo's free plan). Once reached, sign-up and *forgot password* answer `503
mail_quota_reached` until emails drop out of the 24-hour window, without creating an account; both forms say so
before anyone fills them in (`GET /api/v1/auth/mail-status`). The cap is checked before the address is looked up,
so a full quota never tells whether an address has an account. The server logs it once an hour while it lasts.

Against robots, the sign-up and reset forms carry a hidden *honeypot* field: a robot that fills it gets the
usual answer and nothing happens. Together with the email confirmation and the rate limits this is enough
for now; if spam accounts still appear, a self-hosted proof-of-work captcha (such as ALTCHA) is the next step
— no third-party captcha, which would track visitors.

Links are random 256-bit tokens stored hashed, like sessions, and always point to `PANOMATIX_PUBLIC_URL`
(never to the `Host` of the request). Emails are written in the interface language of the person asking
(English, French, German, Spanish). Sign-ups whose link is never opened are deleted after a week.

## Deploying

The production server runs Ubuntu with Nginx and Certbot; Panomatix gets its own Node.js 24 in
`/opt/node-24` (the system Node.js is left to other sites), a system user `panomatix`, the code in
`/opt/panomatix` (owned by root: the site cannot modify it) and its settings in `/etc/panomatix/app.env`.

1. DNS: an `A` record for the site's name pointing to the server.
2. Once, from this computer: `ssh -i ~/.ssh/key root@IP 'sh -s' < deploy/install-server.sh`
   (Node.js 24, user, clone, settings file, systemd unit, Nginx site, Let's Encrypt certificate;
   safe to re-run). Then put the SMTP account in `/etc/panomatix/app.env`.
3. Every update, from `website/`: `npm run deploy -- "Commit message"` (settings in the untracked
   `.env.deploy`). It runs the tests, commits, pushes the code to the server over SSH, ships the Node
   modules built here for the server's CPU when `package-lock.json` changed, backs up the changes,
   fast-forwards the code, restarts the service, pushes to GitHub and checks `/api/v1/health`.
   The server never contacts GitHub or npm after the first install.

Behind Nginx, `PANOMATIX_TRUST_PROXY=1` and `proxy_set_header X-Forwarded-For $remote_addr` go
together: the server only trusts the address added by the proxy.

## Data flow

```
full_database.json ──import──▶ SQLite (one JSON document per sign + every revision) ──export──▶ full_database.json
                                   ▲
                          REST API /api/v1 ◀── browser UI, scripts (Bearer token)
```

- `npm run import [file] [--replace]` validates **every** entry before loading anything.
- `npm run export [file]` writes the current state back in the same format and order (deleted signs left out).
  Export, review the diff in git, commit.
- `GET /api/v1/export` serves the same file over HTTP.
- `GET /api/v1/export/xlsx?lang=fr` gives an Excel workbook ("Download Excel" on the sign list and on Compare
  countries, with their filters): Signs, National signs (one row per country and language: design and its look,
  codes, text, description, values, OSM tag, picture), Countries (sign × country codes) and About. Coloured header
  row that stays visible, filters, links to the site. Written without any dependency (`server/xlsx.js`), a piece at
  a time so the site keeps answering, and kept until the database changes.

The structure of an entry is defined once, in [`sign.schema.json`](sign.schema.json) (JSON Schema 2020-12):
every key found in the database, its type and its closed vocabularies (shapes, colours, band, bar, model…).
Unknown keys are rejected. On top of it the server checks that the category matches the reference, that
`code` appears in `codes`, that panel slots have distinct indexes and that parameter values match their type.
On import, every panel container gets both `top` and `bottom` slots (empty when unused) so panels can be added
above as well as below; `left` and `right` are kept only when used.

## Images

- **Uploads are compressed** before being stored: bitmaps (PNG, JPEG, GIF, WebP) become WebP — lossless for
  drawings, quality 85 for photos — scaled down to 2000 px at most, with the EXIF orientation applied and
  the metadata (GPS position, camera…) removed; the original is kept when it is already smaller. SVGs lose
  their editor data, metadata and comments. Up to 20 MB are accepted before compression.
- **Sign + panel codes** (`fi:B5+H5`, `ca-on:Wa-30+Wa-30t`): when no picture shows the whole, the pictures
  of the parts are stacked one above the other (served as one SVG under `/media/@stack/<code>.svg`).

## Signs outside the Convention (OTHER)

They were grouped automatically. A design of an OTHER sign is only a group of national signs: when its last
country is removed or moved away, the design is removed in the same edit (Convention designs are official and
stay, even with no country). `npm run prune-designs [-- --dry-run]` removes those already empty. When several
OTHER pages describe the same sign, the one with the lowest number is the reference for its classification
(the page says so): the others are grouped into it.

## Kinds of a sign (grouping the national signs)

A sign page lists its national signs design by design. Any sign can also have its own list of **kinds**, to
group its national signs another way, as tabs above the designs ("By kind of road" / "By design"). On the sign
page, a contributor clicks "Group by kind" (or "Kinds" once the list exists): they can add, rename, reorder
and remove kinds, name the tab, or stop grouping by kind. Each national sign tile then gets a "Kinds" button
to tick its kinds.

The list lives in the sign (`kinds` in [`sign.schema.json`](sign.schema.json)):

```json
"kinds": { "parameter": "road_class",
           "pairedWith": "road_type",
           "label":  { "en": "By kind of road", "fr": "Par type de route" },
           "values": [ { "value": "motorway", "label": { "en": "Motorways", "fr": "Autoroutes" } }, … ] }
```

- Each national sign gives its kinds as the values of the string parameter `parameter` (`kind` for a list
  made on the site). A national sign with two kinds shows in both groups; one without a kind goes under
  "Kind not given". Empty kinds still show, so that one can fill them.
- `pairedWith` (optional): a parameter whose values go one by one with those of `parameter`, in the same order
  (`road_type: ["A", "N"]` with `road_class: ["motorway", "national"]`); each group shows only its own ("A"
  among motorways).
- A kind removed from the list leaves its national signs too (with its paired values). Stopping the grouping
  keeps the values in the national signs' parameters.
- API: `PUT /api/v1/signs/{ref}/kinds` `{version, kinds: {label, values} | null}` and
  `PUT /api/v1/signs/{ref}/units/{loc}/{jur}/kinds` `{version, values}`.

## Missing pictures from Wikimedia

Many national signs have no picture yet, but the database keeps the Wikimedia Commons link they were drawn from
(`sources[].url`, `upload.wikimedia.org`). `npm run fetch-images` downloads them: same checks, compression and
filing as a contributor's upload (`road_sign_images/<country>/<category>/<vienna|other>/<CC>-<code>.<ext>`),
recorded in the `images` table (so the weekly backup carries them). An SVG refused by the safety check (scripts,
entities…) is replaced by Commons' own PNG rendering of it.

- **On the server** it runs by itself every `PANOMATIX_IMAGE_FETCH_HOURS` (24 h), at most
  `PANOMATIX_IMAGE_FETCH_LIMIT` (500) pictures a run, in the background: a link added on the site is filled in
  within a day.
- **Here**, once, to put them in git: `npm run fetch-images` (`--limit=N` to try a few, `--retry` to try the
  failed ones again at once), then commit. A deployment that brings a picture the server already downloaded
  drops the server's copy when identical, or keeps it aside as `<name>.server-<date>`.
- Polite to Wikimedia: one request a second, an identifying User-Agent, a stop when asked to slow down; a failed
  link is retried after `PANOMATIX_IMAGE_FETCH_RETRY_DAYS` (30) days. Only `upload.wikimedia.org` is ever
  contacted. Commons pictures keep their licence (mostly public domain for road signs): the link stays in the data.

## Graft the OTHER signs into a sign (moderators)

On a sign page, **Analyse the OTHER signs** looks at every sign outside the Convention that could belong in this
sign (the same meaning, no country in common, compatible categories) and lists them as *same sign*, *likely* or
*to check*. For each national sign it proposes the design it would join: the one with the same look, a close one,
or a **new design** with its own look. Change any choice, tick the signs, **Graft**: one history entry per sign,
a sign left without any country is deleted (restorable), the OTHER signs are renumbered once.
API: `GET /api/v1/signs/{ref}/graft-analysis`, `POST /api/v1/signs/{ref}/graft`.
The same dialog lists **designs to merge** (two designs of the sign that look alike or share a national code)
and **designs to add** (looks the Convention signs of the category use and this sign does not have).

Two more buttons on a sign page (moderators): **Reorganise** reads the picture of each national sign (shape and
background colour, from the pixels with `sharp`, no model; `server/picture-look.js`, about 83 % right on the
background, 90 % on the shape; square or rectangle from the proportions; a blue sign with a white panel matches
either way round) and lists the ones filed in a design of another look: each goes to the design of the sign with its look,
or to a new design (one per look: several when needed), `POST /api/v1/signs/{ref}/reorganize`. **Analyse the whole
category** does it for every sign of the category (20 s at most; the readings are kept in memory). The same dialog
lists the national signs whose English description fits another sign of the category better (words only; moved with
`POST …/units/move`). **Empty designs**
(shown when there are some) proposes removing the designs no country uses and the Convention does not draw.

Meaning is compared by words, and by a small open language model for what the words miss (another language, other
words): `vectors/meaning-vectors.json` (5.6 MB, 8-bit vectors of the meaning texts) is made once on a computer
with `npm run meaning-vectors` (needs `pip install tokenizers onnxruntime numpy`; downloads
paraphrase-multilingual-MiniLM-L12-v2, ~120 MB, into `~/.cache/panomatix-embed`; only new texts are computed).
The server only reads the file, runs no model. A match found only by the vectors is always "to check": they do
not tell left from right, or with from without.

## To review (moderators)

One page, **To review** (`#/admin/review`), holds everything waiting for a human decision, one proposal at a time
(step-by-step guide in French: [GUIDE-MODERATION.md](GUIDE-MODERATION.md)):

- **gatherings**: signs that are most likely the same sign, proposed by a contributor from a sign page, found
  by **Look for duplicates** (the site compares the signs once, when asked), or added from a plan of `tools/gather`;
- **pictures**: pictures of `road_sign_images/` that no national sign uses, from `tools/mapping`: one more
  picture of a code, or a new code next to a national sign (of the Convention or not).

Batches are made on a computer (`tools/mapping/propose.py`, `tools/gather/gather.py`) and added with **Add a
batch** (`proposals.json` or `plan.json`): nothing is applied then. Each proposal shows its confidence and why;
**Accept** applies it at once (in the history of the signs), **Refuse** closes it, **Correct** changes the code
or the place, a gathering can leave a sign out. **Accept the sure ones** accepts the surest shown in one go.
Keys: A accept · X refuse · C correct · 1–6 another place · ← → move. A picture is proposed once (by its
SHA-256); a set of signs already waiting or refused is not proposed again. A picture added this way, uploaded
or taken from a link stays attached to its code (`images` table); a code may have several.

Without the page, from the command line: `npm run push-mapping [-- --dry-run]` (validated items of a local
`proposals.json`) and `node server/cli.js apply-gathering <plan.json> [--dry-run]` (gathers the sure groups
of a plan without review).

## Backups

Two kinds of backups, both in `backups/` on the server:

- **Full snapshots**, every day (`PANOMATIX_SNAPSHOT_HOURS`, 24): `backups/snapshots/panomatix-snapshot-<date>.sqlite3.gz`,
  one self-contained file with the whole database (signs, history, accounts with their password hashes) and the
  pictures added on the site (uploads and Wikimedia fetches, which git does not keep). Sessions and emailed links
  are left out. Kept: the last 7 days, then one a week for 4 weeks, then one a month for 6 months (about 17 files).
- **Changes**, `backups/panomatix-changes-<date>.json.gz`: only what changed since the previous one — new revisions
  (full snapshots of the signs), uploaded images with their content, the accounts involved (no password). Written at
  every deployment and at least every `PANOMATIX_BACKUP_DAYS` (7); a period with no change writes no file.

Administrators see both on the **Backups** page (`#/admin/backups`): state of the last snapshot, a **Back up now**
button, and every file to download. A snapshot holds email addresses and password hashes: keep it private.

**Keep a copy away from the server**: a backup on the same disk does not survive the disk. From your computer:

```sh
npm run pull-backups        # rsync of backups/ into ~/panomatix-backups (BACKUP_LOCAL_DIR in .env.deploy)
```

Restoring:

```sh
npm run snapshot                                   # a full snapshot now
# whole site, from a snapshot (stop the server first; the current database is kept beside it;
# on the server, run it as the service user: sudo -u panomatix …):
npm run restore-snapshot -- backups/snapshots/panomatix-snapshot-<date>.sqlite3.gz
# or rebuild from git and the changes:
npm run import -- --replace                        # the base from git…
npm run restore -- backups/*.json.gz               # …then every change, oldest first (safe to re-run)
```

Accounts restored from the changes have no password: their owners use **Forgot your password?** (a snapshot keeps
them as they were). Old backups still hold the email of accounts deleted since; delete the files you no longer need.

## Search engines

The interactive site lives behind `#/` addresses, which search engines do not index. The server therefore
also answers plain HTML pages (`server/seo.js`), in English, French, German and Spanish (`/signs/…`,
`/fr/signs/…`, `/de/…`, `/es/…`):

- `/signs/`: the categories and the countries, with a schema.org `Dataset` description (CC0, JSON export);
- `/signs/<reference>`: one page per sign: picture, description, every national sign (code, text, picture,
  OpenStreetMap tag) and a button to open it in the interactive site;
- `/signs/category/<letter>` (200 signs a page) and `/countries/<jurisdiction>`;
- `/robots.txt` and `/sitemap.xml` (one sitemap per language, rebuilt after each change).

Each page has its canonical address, its translations (`hreflang`), Open Graph tags and schema.org data.
After a first deployment, declare the site and `https://<domain>/sitemap.xml` in Google Search Console
and Bing Webmaster Tools (Bing also feeds Qwant and Ecosia).

## API

Full list on the site at `#/api`. Main points:

| | |
|---|---|
| Read | `GET /api/v1/signs?q=&category=&country=&kind=&page=`, `GET /api/v1/signs/{reference}` |
| Write | `POST /api/v1/signs`, `PUT /api/v1/signs/{reference}` with the `version` you edited (409 on concurrent edit) |
| One national sign | `GET`/`PUT`/`DELETE /api/v1/signs/{reference}/units/{loc}/{country}` (`loc` = `d0`, `d1`… for a design, `r0`… for a related sign), `POST …/move` `{version, to: {reference?, loc}}` (`loc: "new"` with `labels` creates the design) |
| Panels | `GET /api/v1/panels?country=fr&q=` (panels that country's signs can carry), `POST /api/v1/panels/check` (ok / warning / error per panel; errors refuse the save) |
| History | `GET …/revisions`, `GET …/revisions/{v}`, `POST …/revert` (moderators) |
| Check | `POST /api/v1/validate` — dry run, returns `[{path, message}]` |
| Images | `POST /api/v1/images` (multipart: `file`, `code`) — stored in `road_sign_images/<country>/<category>/<vienna|other>/` |
| Schema | `GET /api/v1/meta/schema`, `GET /api/v1/meta/vocabularies` |

Scripts sign in with `{"mode": "token"}` and send `Authorization: Bearer <token>`.

**One request per second.** API clients (scripts, bots, `curl`…) may send at most one request per second
(`PANOMATIX_API_RATE`), counted per token, or per IP address without one. A faster request gets `429
too_many_requests` with a `Retry-After` header: wait, then retry. The site's own pages are not counted (browsers
mark their requests `Sec-Fetch-Site: same-origin`).

## Security

- Passwords hashed with argon2id (m = 19 MiB, t = 2); ≥ 10 characters; login rate-limited per email and per IP.
- Sessions: random 256-bit tokens stored **hashed**, HttpOnly + SameSite=Lax cookie, 30 days; changing the
  password signs out other devices; disabling a user revokes their sessions.
- CSRF: every cookie-authenticated write must echo the per-session `X-CSRF-Token`, and write endpoints only
  accept `application/json`.
- Strict Content-Security-Policy (no inline script), `X-Frame-Options: DENY`, `nosniff`, HSTS in production.
- The UI never inserts user data as HTML. Uploaded images are type-checked by content, SVGs with scripts,
  event handlers, entities or external references are refused, and every image is served with a sandboxing CSP.
- Roles: **contributor** (create/edit, upload), **moderator** (delete/restore, revert, disable contributors),
  **admin** (roles, temporary passwords).

## Configuration (environment variables)

| Variable | Default | |
|---|---|---|
| `PANOMATIX_PORT` / `PANOMATIX_HOST` | `8080` / `127.0.0.1` | listen address |
| `PANOMATIX_DB` | `website/data/panomatix.sqlite3` | database file (back it up: `sqlite3 … ".backup x"`) |
| `PANOMATIX_IMAGES_DIR` | `../road_sign_images` | national sign images |
| `PANOMATIX_VIENNA_IMAGES_DIR` | `../vienna_convention_images` | official Vienna Convention illustrations, named after the design labels they show (`A-01.1_triangle_white_red_black.svg`) and shown on the matching design |
| `PANOMATIX_ENV` | `production` | `development` allows non-Secure cookies |
| `PANOMATIX_TRUST_PROXY` | `0` | `1` behind nginx/Caddy to read `X-Forwarded-For` |
| `PANOMATIX_REGISTRATION_OPEN` | `1` | `0` closes sign-ups |
| `PANOMATIX_PUBLIC_URL` | `http://<host>:<port>` | address of the site, used in the emailed links (e.g. `https://panomatix.example.org`) |
| `PANOMATIX_SMTP_URL` | — | mail server, e.g. `smtps://user:password@smtp.example.org:465`; unset: emails are printed on the console |
| `PANOMATIX_MAIL_FROM` | `Panomatix <no-reply@localhost>` | sender of the emails |
| `PANOMATIX_VERIFY_HOURS` / `PANOMATIX_RESET_HOURS` | `24` / `1` | validity of the sign-up and reset links |
| `PANOMATIX_MAIL_LIMIT` | `3` | emails per address per hour |
| `PANOMATIX_MAIL_DAILY_LIMIT` | `300` | emails of the whole site per 24 h, to stay under the mail provider's quota (Brevo free plan: 300/day); `0` = no cap |
| `PANOMATIX_IMAGE_FETCH_HOURS` / `_LIMIT` / `_RETRY_DAYS` | `24` / `500` / `30` | missing pictures fetched from Wikimedia: how often (`0` = off), how many per run, when to retry a failure |
| `PANOMATIX_API_RATE` | `1` | requests per second allowed to API clients (scripts), per token or IP; `0` = no limit |
| `PANOMATIX_BACKUP_DIR` / `PANOMATIX_BACKUP_DAYS` | `website/backups` / `7` | incremental backups; `0` days turns them off |
| `PANOMATIX_SNAPSHOT_HOURS` | `24` | full snapshot (database + pictures) every N hours, in `backups/snapshots/`; `0` turns them off |
| `PANOMATIX_MAX_IMAGE_BYTES` | `20971520` | largest upload, before compression |
| `PANOMATIX_SESSION_DAYS` / `PANOMATIX_TOKEN_DAYS` | `30` / `90` | |
| `PANOMATIX_LOGIN_LIMIT`, `_REGISTER_LIMIT`, `_UPLOAD_LIMIT`, `_EDIT_LIMIT` | `10`, `5`, `60`, `300` | rate limits |

Example reverse proxy (Caddy): `panomatix.example.org { reverse_proxy 127.0.0.1:8080 }` with
`PANOMATIX_TRUST_PROXY=1`.

## Not included yet

- One process only (SQLite + in-process image index): enough for a community site; scale-out would need a
  shared database.
