// One order for the designs of every sign, wherever they are shown: the designs the Convention draws first,
// then the others; in each part, from the one most countries use to the least; designs no country uses last.
// Only the display follows it: the data keeps its order, so "d2" stays the same design in URLs and the API.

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
    .map((d, i) => ({ i, n: Object.keys(d.jurisdictions ?? {}).length, official: isOfficialDesign(ctx, reference, entry, i, models) }))
    .sort((a, b) => Number(!a.n) - Number(!b.n) || Number(b.official) - Number(a.official) || b.n - a.n || a.i - b.i)
    .map((x) => x.i);
}

/** index -> the number the design is shown with ("Design 1" is the first displayed). Take it before changing
 *  the entry, to name a design as the person saw it. */
export function designNumbers(ctx, reference, entry) {
  const order = designOrder(ctx, reference, entry);
  return (i) => order.indexOf(i) + 1 || i + 1;
}
