// One order for the designs of every sign, wherever they are shown, by their look only: the same looks come in
// the same order on every sign, however many countries use them. The designs the Convention draws come first,
// then the others; each part by shape (the diamond of model B after the rest), background, border, symbol, bar.
// Only the display follows it: the data keeps its order, so "d2" stays the same design in URLs and the API.

import { mediaUrl } from './images.js';

const SHAPES = ['triangle', 'inverted_triangle', 'octagon', 'circle', 'square', 'rectangle', 'arrow_rectangle', 'pentagon', 'hexagon', 'shield', 'cross', 'diamond'];
const COLOURS = ['white', 'yellow', 'orange', 'red', 'blue', 'dark blue', 'green', 'brown', 'black', 'grey', 'light grey', 'purple', 'dark'];
const SYMBOLS = ['black', 'dark blue', 'white', 'red', 'blue', 'yellow', 'orange', 'green', 'brown', 'grey', 'light grey', 'purple'];

// [design property, its values in order]; a value not listed, or not given, comes after them
const LOOK_ORDER = [
  ['shape', SHAPES],
  ['background_color', COLOURS],
  ['border_color', ['red', 'black', 'dark blue', ...COLOURS.filter((c) => !['red', 'black', 'dark blue'].includes(c))]],
  ['symbol_color', SYMBOLS],
  ['band', ['none', 'single_band', 'parallel_lines']],
  ['prohibition_bar', ['without_bar', 'with_bar']],
  ['bar_continuity', ['continuous', 'interrupted']],
];

const lookRank = (d) => LOOK_ORDER.map(([key, values]) => {
  const i = values.indexOf(d[key] ?? (key === 'band' ? 'none' : null));
  return i < 0 ? values.length : i;
});

/** Is design i of a Convention sign drawn by the Convention? It is when an official model shows its look; a sign
 *  without any official model falls back on the versions of the Convention given to the design. */
export function isOfficialDesign(ctx, reference, entry, i, models = null) {
  if (!reference.startsWith('VIENNA')) return false;
  const official = models ?? ctx.vienna.get(reference, entry);
  if (official.length) return official.some((im) => im.designs.includes(i));
  return Boolean(entry.officialSign?.designs?.[i]?.versions?.length);
}

/** Indexes of the designs of `entry`, in display order. */
export function designOrder(ctx, reference, entry) {
  const models = reference.startsWith('VIENNA') ? ctx.vienna.get(reference, entry) : [];
  return (entry.officialSign?.designs ?? [])
    .map((d, i) => ({ i, rank: [Number(!isOfficialDesign(ctx, reference, entry, i, models)), ...lookRank(d)] }))
    .sort((a, b) => a.rank.reduce((diff, v, k) => diff || v - b.rank[k], 0) || a.i - b.i)
    .map((x) => x.i);
}

/** index -> the number the design is shown with ("Design 1" is the first displayed). Take it before changing
 *  the entry, to name a design as the person saw it. */
export function designNumbers(ctx, reference, entry) {
  const order = designOrder(ctx, reference, entry);
  return (i) => order.indexOf(i) + 1 || i + 1;
}

/** The picture that stands for a sign (lists, headers): the one of the design shown first, its official model or
 *  else its first national sign (countries in alphabetical order, as on the sign page); a design without picture
 *  leaves it to the next one. With `country` (a country code or a jurisdiction), that country's own picture.
 *  {code, url, official, unit} where `unit` is the national sign shown (for its panels); null without any. */
export function coverPicture(ctx, reference, entry, { country = '' } = {}) {
  const models = reference.startsWith('VIENNA') ? ctx.vienna.get(reference, entry) : [];
  const national = (holder) => {
    const units = Object.entries(holder?.jurisdictions ?? {})
      .filter(([key, unit]) => !country || key === country || unit.countryCode === country)
      .sort((a, b) => a[0].replace(/_/g, ' ').localeCompare(b[0].replace(/_/g, ' ')));
    for (const [, unit] of units) {
      for (const lang of Object.values(unit.languages ?? {})) {
        for (const code of lang.codes ?? []) {
          const hit = ctx.images.lookup(code);
          if (hit.length) return { code, url: mediaUrl(hit[0]), official: false, unit };
        }
      }
    }
    return null;
  };
  const official = (url) => ({ code: reference, url, official: true, unit: null });
  for (const i of designOrder(ctx, reference, entry)) {
    const model = !country && models.find((im) => im.designs.includes(i));
    const picture = model ? official(model.url) : national(entry.officialSign.designs[i]);
    if (picture) return picture;
  }
  // no design has one: an official picture no design claims, or a related sign's
  const main = !country && reference.startsWith('VIENNA') && ctx.vienna.main(reference);
  if (main) return official(main);
  for (const related of entry.relatedSigns ?? []) {
    const picture = national(related);
    if (picture) return picture;
  }
  return null;
}
