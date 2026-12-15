// Prints, as a JSON array, every distinct meaning text of full_database.json (the English name when it is a real
// one, and the English descriptions of the national signs): what embed-meanings.py turns into vectors.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { meanings } from '../server/routes/designs.js';

const file = process.argv[2] ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'full_database.json');
const texts = new Set();
for (const entry of JSON.parse(fs.readFileSync(file, 'utf8'))) for (const m of meanings(entry)) texts.add(m.text);
process.stdout.write(JSON.stringify([...texts]));
