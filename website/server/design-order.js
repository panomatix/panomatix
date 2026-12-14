// One order for the designs of every sign, wherever they are shown, by their look only: the same looks come in
// the same order on every sign, however many countries use them. The designs the Convention draws come first,
// then the others; each part by shape (the diamond of model B after the rest), background, border, symbol, bar.
// Only the display follows it: the data keeps its order, so "d2" stays the same design in URLs and the API.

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
