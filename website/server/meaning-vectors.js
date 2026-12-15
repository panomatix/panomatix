// Meaning of two texts by the angle between their vectors (vectors/meaning-vectors.json, made on a computer by
// `npm run meaning-vectors`: no model runs on the server). Returns null when a text has no vector: the caller
// then compares words.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'vectors', 'meaning-vectors.json');
let table = null; // key -> Int8Array

function load() {
  table = new Map();
  try {
    const { vectors } = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    for (const [k, b64] of Object.entries(vectors)) {
      const b = Buffer.from(b64, 'base64');
      table.set(k, new Int8Array(b.buffer, b.byteOffset, b.length));
    }
  } catch { /* no file: words only */ }
}

const keyOf = (text) => crypto.createHash('sha1').update(text, 'utf8').digest('hex').slice(0, 12);

export const hasVectors = () => { if (!table) load(); return table.size > 0; };

/** Cosine of the two texts, -1 to 1, or null if one has no vector. */
export function textSimilarity(a, b) {
  if (!table) load();
  const x = table.get(keyOf(a));
  const y = table.get(keyOf(b));
  if (!x || !y) return null;
  let dot = 0;
  for (let i = 0; i < x.length; i++) dot += x[i] * y[i];
  return dot / (127 * 127);
}
