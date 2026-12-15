// The look of a national sign read from its picture, with no model: shape from the outline (the transparent
// part of the picture), colours from the pixels (border: the rim of the outline; background: what fills the
// inside; symbol: the next colour). Rough on purpose: used to spot a national sign filed in a design of another
// look, never to change anything by itself.
import sharp from 'sharp';

const N = 64;

function colourName(r, g, b) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const v = max / 255;
  const s = max ? (max - min) / max : 0;
  if (v < 0.28) return 'black';
  if (s < 0.18) return v > 0.82 ? 'white' : 'grey';
  let h;
  const d = max - min;
  if (max === r) h = ((g - b) / d + 6) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  if (h < 14 || h >= 340) return 'red';
  if (h < 40) return v < 0.65 ? 'brown' : 'orange';
  if (h < 70) return 'yellow';
  if (h < 170) return 'green';
  if (h < 260) return 'blue';
  return 'purple';
}

function shapeOf(mask) {
  let x0 = N; let x1 = -1; let y0 = N; let y1 = -1; let area = 0;
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) if (mask[y * N + x]) { area++; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  if (area < 60) return null;
  const w = x1 - x0 + 1;
  const h = y1 - y0 + 1;
  const width = (fy) => { // width of the mask at a fraction of the height, relative to the box
    const y = Math.min(y1, Math.max(y0, Math.round(y0 + fy * (h - 1))));
    let n = 0;
    for (let x = x0; x <= x1; x++) if (mask[y * N + x]) n++;
    return n / w;
  };
  const fill = area / (w * h);
  const w25 = width(0.25); const w50 = width(0.5); const w75 = width(0.75);
  if (fill < 0.62 && w25 < 0.65 && w75 > 0.62 && w50 > 0.4) return 'triangle';
  if (fill < 0.62 && w25 > 0.62 && w75 < 0.65 && w50 > 0.4) return 'inverted_triangle';
  if (fill < 0.62 && w50 > 0.8 && w25 < 0.75 && w75 < 0.75) return 'diamond';
  if (fill < 0.62) return null;
  const ratio = w / h;
  if (fill < 0.81 && ratio > 0.85 && ratio < 1.18) return 'circle';
  if (fill < 0.88 && ratio > 0.85 && ratio < 1.18) return 'octagon';
  return ratio > 0.85 && ratio < 1.18 ? 'square' : 'rectangle';
}

/** {shape, background_color, border_color, symbol_color} of the picture at `file` (null where unsure), or null
 *  when it cannot be read or is no sign on a transparent ground. */
export async function pictureLook(file) {
  let data;
  try {
    ({ data } = await sharp(file, { density: 96, limitInputPixels: 50_000_000 })
      .resize(N, N, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .ensureAlpha().raw().toBuffer({ resolveWithObject: true }));
  } catch { return null; }
  const mask = new Uint8Array(N * N);
  let inside = 0;
  for (let i = 0; i < N * N; i++) { mask[i] = data[i * 4 + 3] > 128 ? 1 : 0; inside += mask[i]; }
  if (inside > N * N * 0.97) return null; // opaque: the outline cannot be told
  const shape = shapeOf(mask);
  // layers from the outline inwards (by erosion), each with its dominant colour: the first run is the border, the
  // next different one the background, then the symbol
  const depth = new Uint8Array(N * N);
  let layer = mask;
  const MAXD = 14;
  for (let d = 1; d <= MAXD; d++) {
    const next = new Uint8Array(N * N);
    for (let y = 1; y < N - 1; y++) {
      for (let x = 1; x < N - 1; x++) {
        const i = y * N + x;
        if (layer[i] && layer[i - 1] && layer[i + 1] && layer[i - N] && layer[i + N] && layer[i - N - 1] && layer[i - N + 1] && layer[i + N - 1] && layer[i + N + 1]) { next[i] = 1; depth[i] = d; }
      }
    }
    layer = next;
  }
  const names = new Array(N * N);
  for (let i = 0; i < N * N; i++) {
    if (!mask[i]) continue;
    const a = data[i * 4 + 3] / 255;
    names[i] = colourName(data[i * 4] / a, data[i * 4 + 1] / a, data[i * 4 + 2] / a);
  }
  const dominant = (pred) => {
    const c = new Map();
    let total = 0;
    for (let i = 0; i < N * N; i++) if (mask[i] && pred(i)) { c.set(names[i], (c.get(names[i]) ?? 0) + 1); total++; }
    return { c: [...c.entries()].sort((x, y) => y[1] - x[1]), total };
  };
  // background: the colour that fills most of the sign; border: the other colour that most of the outer rim has
  // (not there for a sign with no border); symbol: the next colour of the inside
  // background: the colour of the middle of the sign, a dark symbol set aside (unless there is nothing else); a
  // triangle's middle sits low in its box
  let x0 = N; let x1 = 0; let y0 = N; let y1 = 0;
  for (let i = 0; i < N * N; i++) if (mask[i]) { const x = i % N; const y = Math.floor(i / N); x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  const cx = (x0 + x1) / 2; const cy = shape === 'triangle' ? y0 + (y1 - y0) * 0.66 : shape === 'inverted_triangle' ? y0 + (y1 - y0) * 0.34 : (y0 + y1) / 2;
  // narrower in a triangle or a diamond: their sides come close to the middle
  const narrow = ['triangle', 'inverted_triangle', 'diamond'].includes(shape) ? 0.12 : 0.28;
  const rx = (x1 - x0) * narrow; const ry = (y1 - y0) * narrow;
  const middle = dominant((i) => depth[i] >= 3 && Math.abs((i % N) - cx) <= rx && Math.abs(Math.floor(i / N) - cy) <= ry);
  if (middle.total < 12) return null;
  const light = middle.c.filter(([name]) => name !== 'black');
  const background = (light.length && light[0][1] / middle.total >= 0.1 ? light : middle.c)[0][0];
  const rim = dominant((i) => depth[i] <= 5 && names[i] !== background);
  const rimAll = dominant((i) => depth[i] <= 5);
  const border = rim.c.length && rim.c[0][1] / Math.max(1, rimAll.total) >= 0.2 ? rim.c[0][0] : null;
  const inner = dominant((i) => depth[i] > 5);
  const symbol = inner.c.find(([name, n]) => name !== background && name !== border && n / Math.max(1, inner.total) >= 0.05)?.[0] ?? null;
  return { shape, background_color: background, border_color: border, symbol_color: symbol };
}
