// Command-line tools:
//   node server/cli.js import [file] [--replace]   load full_database.json into the database
//   node server/cli.js export [file]               write the database back to full_database.json
//   node server/cli.js create-user <email> <display name> [contributor|moderator|admin]
//        (the password is read from the PANOMATIX_PASSWORD environment variable or prompted)
//   node server/cli.js backup                      write the changes since the last backup now
//   node server/cli.js restore <file>...           replay backups (oldest first) into the database
//   node server/cli.js snapshot                    write a full snapshot (database + pictures) now
//   node server/cli.js restore-snapshot <file>     put a snapshot back in place of the database (server stopped)
//   node server/cli.js fetch-images [--limit=N]    download missing sign pictures from their Wikimedia link
//   node server/cli.js complete-parameters [--dry-run]  give every national version of a sign with a value
//        (speed, width…) the parameter and unit its siblings have (values left to fill in)
//   node server/cli.js prune-designs [--dry-run]   remove the designs of OTHER signs that hold no country
//   node server/cli.js apply-changeset <changeset.json> [--approved=approved.json] [--dry-run]
//        apply the proposals of tools/reclassify (the automatic ones, or those ticked in the review page)
//   node server/cli.js apply-gathering <plan.json> [--dry-run]
//        gather the signs of a plan of tools/gather, and leave its likely ones to a moderator
//   node server/cli.js apply-mapping <proposals.json> [--dry-run] [--report=out.json]
//        attach the pictures validated in tools/mapping (approved or corrected items only)
//   node server/cli.js apply-catalogue <catalogue.json> [--dry-run]
//        add the national signs, names and descriptions of a catalogue (empty fields only)
//   node server/cli.js renumber-others [--dry-run]  number the OTHER signs of each letter by their number of
//        countries (OTHER:A1 = the most used); deleted ones become OTHER:A-deleted-N (the site does it by itself
//        after each deletion, restoration or merge)
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { REPO_DIR, loadConfig } from './config.js';
import { addRevision, now, openDatabase, storeSign, transaction } from './db.js';
import { ROLE_RANK, checkPasswordPolicy, hashPassword } from './security.js';
import { normalizeEntry, validateEntry } from './validation.js';
import { cleanEmail, cleanName } from './routes/auth.js';
import { restoreBackups, runBackup } from './backup.js';
import { restoreSnapshot, runSnapshot } from './snapshot.js';
import { fetchMissingImages, missingImages } from './fetch-images.js';
import { completeParameters } from './parameters.js';
import { pruneEmptyDesigns } from './prune-designs.js';
import { applyChangeset } from './changeset.js';
import { applyGathering } from './gathering.js';
import { applyMapping } from './mapping.js';
import { applyCatalogue } from './catalogue.js';
import { renumberOthers } from './renumber.js';
import { createApp } from './app.js';

const config = loadConfig();
const [cmd, ...args] = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith('--')));
const positional = args.filter((a) => !a.startsWith('--'));

function importJson(file) {
  const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(entries)) throw new Error('The file must contain a JSON array of signs.');
  const db = openDatabase(config.database);
  const existing = db.prepare('SELECT COUNT(*) AS n FROM signs').get().n;
  if (existing && !flags.has('--replace')) {
    console.error(`The database already holds ${existing} signs. Re-run with --replace to wipe them and their history.`);
    process.exit(1);
  }
  const seen = new Set();
  const problems = [];
  for (const e of entries) {
    normalizeEntry(e);
    const errs = validateEntry(e);
    if (errs.length) problems.push(`${e?.reference ?? '?'}: ${errs[0].path} ${errs[0].message}`);
    if (seen.has(e.reference)) problems.push(`${e.reference}: duplicate reference`);
    seen.add(e.reference);
  }
  if (problems.length) {
    console.error(`${problems.length} invalid entries, nothing imported:\n${problems.slice(0, 30).join('\n')}`);
    process.exit(1);
  }
  const ts = now();
  transaction(db, () => {
    db.exec('DELETE FROM sign_codes; DELETE FROM revisions; DELETE FROM signs;');
    for (const e of entries) {
      storeSign(db, e, { version: 1, userId: null, ts, insert: true });
      addRevision(db, { reference: e.reference, version: 1, action: 'import', entry: e, comment: `Imported from ${path.basename(file)}`, ts });
    }
  });
  console.log(`Imported ${entries.length} signs from ${file}.`);
}

function exportJson(file) {
  const db = openDatabase(config.database);
  const out = fs.openSync(`${file}.tmp`, 'w');
  fs.writeSync(out, '[\n');
  let n = 0;
  for (const { data } of db.prepare('SELECT data FROM signs WHERE deleted=0 ORDER BY position').iterate()) {
    const pretty = JSON.stringify(JSON.parse(data), null, 2).replace(/^/gm, '  ');
    fs.writeSync(out, `${n ? ',\n' : ''}${pretty}`);
    n += 1;
  }
  fs.writeSync(out, '\n]\n');
  fs.closeSync(out);
  fs.renameSync(`${file}.tmp`, file);
  console.log(`Exported ${n} signs to ${file}.`);
}

async function promptHidden(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  rl._writeToOutput = (s) => rl.output.write(s.startsWith(question) ? s : '');
  const answer = await new Promise((resolve) => rl.question(question, resolve));
  rl.close();
  process.stdout.write('\n');
  return answer;
}

async function createUser([emailArg, nameArg, role = 'contributor']) {
  if (!emailArg || !nameArg) throw new Error('Usage: create-user <email> <display name> [contributor|moderator|admin]');
  if (!(role in ROLE_RANK)) throw new Error('Role must be contributor, moderator or admin.');
  const email = cleanEmail(emailArg);
  const name = cleanName(nameArg);
  const password = process.env.PANOMATIX_PASSWORD ?? (await promptHidden('Password: '));
  checkPasswordPolicy(password, email);
  const db = openDatabase(config.database);
  const hash = await hashPassword(password);
  const row = db.prepare('SELECT id FROM users WHERE email=?').get(email);
  if (row) {
    db.prepare('UPDATE users SET display_name=?, password_hash=?, role=?, is_active=1, email_verified_at=COALESCE(email_verified_at, ?) WHERE id=?').run(name, hash, role, now(), row.id);
    console.log(`Updated ${email} (${role}).`);
  } else {
    db.prepare('INSERT INTO users (email, display_name, password_hash, role, created_at, email_verified_at) VALUES (?,?,?,?,?,?)').run(email, name, hash, role, now(), now());
    console.log(`Created ${email} (${role}).`);
  }
}

try {
  if (cmd === 'import') importJson(positional[0] ?? path.join(REPO_DIR, 'full_database.json'));
  else if (cmd === 'export') exportJson(positional[0] ?? path.join(REPO_DIR, 'full_database.json'));
  else if (cmd === 'create-user') await createUser(positional);
  else if (cmd === 'backup') {
    const b = runBackup(openDatabase(config.database), config);
    console.log(b.file ? `Backup written: ${b.file} (${b.revisions} revisions, ${b.images} images, ${b.users} accounts)` : 'Nothing changed since the last backup.');
  } else if (cmd === 'restore') {
    if (!positional.length) throw new Error('Usage: restore <backup file>...');
    const r = restoreBackups(openDatabase(config.database), config, positional);
    console.log(`Restored ${r.revisions} revisions, ${r.images} images, ${r.users} accounts. Re-run "npm run export" to update full_database.json.`);
  } else if (cmd === 'snapshot') {
    const r = await runSnapshot(openDatabase(config.database), config);
    console.log(`Snapshot written: ${r.file} (${Math.round(r.bytes / 1e6)} MB, ${r.images} pictures)`);
  } else if (cmd === 'restore-snapshot') {
    if (positional.length !== 1) throw new Error('Usage: restore-snapshot <snapshot file> (stop the server first)');
    const r = await restoreSnapshot(config, positional[0]);
    console.log(`Database restored from ${positional[0]}; ${r.images} missing pictures written back.${r.kept ? ` The previous database is kept as ${r.kept}.` : ''} Start the server again.`);
  } else if (cmd === 'fetch-images') {
    const db = openDatabase(config.database);
    const { images } = createApp({ config, db });
    const limitArg = args.find((a) => a.startsWith('--limit='));
    const limit = limitArg ? Number(limitArg.slice(8)) : Infinity;
    if (args.includes('--retry')) db.exec("DELETE FROM image_fetches WHERE status='failed'");
    const todo = missingImages(db, images).length;
    console.log(`${todo} national signs have a Wikimedia link but no picture. One request a second: about ${Math.ceil(Math.min(todo, limit) / 60)} min.`);
    const r = await fetchMissingImages({ db, images, config }, { limit, log: (line) => console.log(line) });
    console.log(`Done: ${r.done} added, ${r.failed} failed, ${r.left} left${r.stopped ? ` — ${r.stopped}` : ''}.`);
  } else if (cmd === 'complete-parameters') {
    const dryRun = flags.has('--dry-run');
    const r = completeParameters(openDatabase(config.database), { dryRun });
    for (const c of r.changes) console.log(`${c.reference}: ${c.added.join(', ')}`);
    console.log(`${dryRun ? 'Would complete' : 'Completed'} ${r.nationalSigns} national signs in ${r.signs} signs${dryRun ? ' (dry run, nothing saved)' : ', each saved as a new version'}.`);
  } else if (cmd === 'prune-designs') {
    const dryRun = flags.has('--dry-run');
    const changes = pruneEmptyDesigns(openDatabase(config.database), { dryRun });
    for (const c of changes) console.log(`${c.reference}: design ${c.removed.join(', ')} removed${c.left ? '' : ' (no design left)'}`);
    console.log(`${dryRun ? 'Would remove' : 'Removed'} empty designs in ${changes.length} OTHER signs${dryRun ? ' (dry run, nothing saved)' : ', each saved as a new version'}.`);
  } else if (cmd === 'apply-changeset') {
    if (!positional[0]) throw new Error('Usage: apply-changeset <changeset.json> [--approved=approved.json] [--dry-run]');
    const changeset = JSON.parse(fs.readFileSync(positional[0], 'utf8'));
    const approvedArg = args.find((a) => a.startsWith('--approved='));
    const review = approvedArg ? JSON.parse(fs.readFileSync(approvedArg.slice(11), 'utf8')) : null;
    const approved = review?.approved ?? null;
    const dryRun = flags.has('--dry-run');
    const r = applyChangeset(openDatabase(config.database), changeset, { approved, overrides: review?.overrides, dryRun, log: (l) => console.log(l) });
    console.log(`${dryRun ? 'Dry run: would apply' : 'Applied'} ${r.applied} proposals${approved ? ' (ticked in the review page)' : ' (automatic ones only)'}, ${r.skipped.length} skipped, ${r.deleted.length} OTHER signs merged away (${r.redirected} followed a sign merged earlier in the run), ${r.renumbered} OTHER signs renumbered.`);
  } else if (cmd === 'apply-gathering') {
    if (!positional[0]) throw new Error('Usage: apply-gathering <plan.json> [--dry-run]');
    const plan = JSON.parse(fs.readFileSync(positional[0], 'utf8'));
    const dryRun = flags.has('--dry-run');
    const r = applyGathering(openDatabase(config.database), config, plan, { dryRun, log: (l) => console.log(l) });
    console.log(`${dryRun ? 'Dry run: would gather' : 'Gathered'} ${r.gathered} signs into ${r.groups} (${r.skipped} groups skipped), ${r.proposals} proposals for a moderator, ${r.renumbered} OTHER signs renumbered.`);
  } else if (cmd === 'apply-mapping') {
    if (!positional[0]) throw new Error('Usage: apply-mapping <proposals.json> [--dry-run] [--report=out.json]');
    const file = JSON.parse(fs.readFileSync(positional[0], 'utf8'));
    const dryRun = flags.has('--dry-run');
    const r = applyMapping(openDatabase(config.database), config, file, { dryRun, log: (l) => console.log(l) });
    const reportArg = args.find((a) => a.startsWith('--report='));
    if (reportArg) fs.writeFileSync(reportArg.slice(9), JSON.stringify({ dryRun, outcomes: r.outcomes }, null, 1));
    console.log(`${dryRun ? 'Dry run: would import' : 'Imported'} ${r.applied} validated pictures (${r.pictures} on existing codes, ${r.units} new national codes), ${r.skipped} skipped.`);
  } else if (cmd === 'apply-catalogue') {
    if (!positional[0]) throw new Error('Usage: apply-catalogue <catalogue.json> [--dry-run]');
    const dryRun = flags.has('--dry-run');
    const r = applyCatalogue(openDatabase(config.database), JSON.parse(fs.readFileSync(positional[0], 'utf8')), { dryRun });
    console.log(`${dryRun ? 'Dry run: would fill' : 'Filled'} ${r.filled} national signs, add ${r.added} to existing signs, create ${r.created} OTHER signs holding ${r.unitsInNew}; ${r.renumbered} OTHER signs renumbered. Skipped: ${JSON.stringify(r.skipped)}`);
  } else if (cmd === 'renumber-others') {
    const dryRun = flags.has('--dry-run');
    const db = openDatabase(config.database);
    db.exec('BEGIN IMMEDIATE');
    const moves = renumberOthers(db, null, { record: !dryRun });
    db.exec(dryRun ? 'ROLLBACK' : 'COMMIT');
    const shown = [...moves].slice(0, 20).map(([a, b]) => `  ${a} → ${b}`);
    console.log([...shown, moves.size > 20 ? `  … ${moves.size - 20} more` : null].filter(Boolean).join('\n'));
    console.log(`${dryRun ? 'Dry run: would renumber' : 'Renumbered'} ${moves.size} OTHER signs.`);
  } else {
    console.log('Commands: import [file] [--replace] | export [file] | create-user <email> <name> [role] | backup | restore <file>... | snapshot | restore-snapshot <file> | fetch-images [--limit=N] [--retry] | complete-parameters [--dry-run] | prune-designs [--dry-run] | apply-changeset <file> [--approved=file] [--dry-run] | apply-gathering <plan.json> [--dry-run] | apply-mapping <proposals.json> [--dry-run] [--report=file] | apply-catalogue <file> [--dry-run] | renumber-others [--dry-run]');
    process.exit(cmd ? 1 : 0);
  }
} catch (err) {
  console.error(err.message ?? err);
  process.exit(1);
}
