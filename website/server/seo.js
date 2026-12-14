// Pages for search engines and for people without JavaScript: one plain HTML page per sign, per category
// and per country, in English, French, German and Spanish, plus robots.txt and the sitemaps.
// The interactive site lives behind "#/" URLs, which search engines do not index.
import { CATEGORY_NAMES } from './validation.js';
import { mediaUrl } from './images.js';
import { signNeighbours } from './db.js';
import { designOrder } from './design-order.js';
import { Router, send } from './http.js';
import { ApiError } from './security.js';

export const SEO_LANGS = ['en', 'fr', 'de', 'es'];
const PER_PAGE = 200;

const DICT = {
  fr: {
    'Road signs of the world': 'Les panneaux routiers du monde',
    Signs: 'Panneaux', 'Compare countries': 'Comparer les pays', 'Recent changes': 'Modifications récentes',
    'All signs': 'Tous les panneaux', Countries: 'Pays', Category: 'Catégorie', Country: 'Pays',
    'National code': 'Code national', 'Text on the sign': 'Texte du panneau', Picture: 'Image',
    'OpenStreetMap tag': 'Étiquette OpenStreetMap', 'Vienna Convention sign {ref}': 'Panneau {ref} de la Convention de Vienne',
    'Sign outside the Vienna Convention ({ref})': 'Panneau hors Convention de Vienne ({ref})',
    'National signs in {n} countries': 'Panneaux nationaux dans {n} pays',
    'Open in the interactive database': 'Ouvrir dans la base interactive',
    'Page {n} of {m}': 'Page {n} sur {m}', Previous: 'Précédente', Next: 'Suivante',
    'Road signs of {country}': 'Panneaux routiers : {country}',
    '{n} signs': '{n} panneaux',
    'Vienna Convention signs': 'Panneaux de la Convention de Vienne',
    'Signs outside the Convention': 'Panneaux hors Convention',
    '{name}: road sign {ref} in {n} countries': '{name} : panneau {ref} dans {n} pays',
    'The national versions of this road sign in {n} countries ({list}): codes, pictures and OpenStreetMap tags.': 'Les versions nationales de ce panneau routier dans {n} pays ({list}) : codes, images et étiquettes OpenStreetMap.',
    'The {n} road signs of {country} in Panomatix, with their national codes and their equivalent in the Vienna Convention.': 'Les {n} panneaux routiers de ce pays ({country}) dans Panomatix, avec leurs codes nationaux et leur équivalent dans la Convention de Vienne.',
    'Road signs, category {c}: {name}.': 'Panneaux routiers, catégorie {c} : {name}.',
    'Panomatix is a collaborative database of the road signs of the Vienna Convention on Road Signs and Signals and of their national equivalents: {signs} signs in {countries} countries, free to reuse (CC0) and open through an API.': 'Panomatix est une base collaborative des panneaux de la Convention de Vienne sur la signalisation routière et de leurs équivalents nationaux : {signs} panneaux dans {countries} pays, libres de réutilisation (CC0) et accessibles par une API.',
    'Road signs of the Vienna Convention and their national equivalents': 'Les panneaux de la Convention de Vienne et leurs équivalents nationaux',
    'A collaborative database of the road signs of the Vienna Convention on Road Signs and Signals and their national equivalents.': 'Une base collaborative des panneaux de la Convention de Vienne sur la signalisation routière et de leurs équivalents nationaux.',
    'Danger warning signs': 'Signaux d’avertissement de danger', 'Priority signs': 'Signaux de priorité',
    'Prohibitory and restrictive signs': 'Signaux d’interdiction ou de restriction', 'Mandatory signs': 'Signaux d’obligation',
    'Special regulation signs': 'Signaux de prescriptions particulières', 'Information, facilities or service signs': 'Signaux d’information, d’installations ou de services',
    'Other information signs (2006: Direction, position or indication signs)': 'Autres signaux d’information (2006 : signaux de direction, de position ou d’indication)',
    'Additional panels': 'Panneaux additionnels', 'Road numbers': 'Numéros de route', Unclassified: 'Non classés',
  },
  de: {
    'Road signs of the world': 'Die Verkehrszeichen der Welt',
    Signs: 'Zeichen', 'Compare countries': 'Länder vergleichen', 'Recent changes': 'Letzte Änderungen',
    'All signs': 'Alle Zeichen', Countries: 'Länder', Category: 'Kategorie', Country: 'Land',
    'National code': 'Nationaler Code', 'Text on the sign': 'Text des Zeichens', Picture: 'Bild',
    'OpenStreetMap tag': 'OpenStreetMap-Tag', 'Vienna Convention sign {ref}': 'Zeichen {ref} des Wiener Übereinkommens',
    'Sign outside the Vienna Convention ({ref})': 'Zeichen außerhalb des Wiener Übereinkommens ({ref})',
    'National signs in {n} countries': 'Nationale Zeichen in {n} Ländern',
    'Open in the interactive database': 'In der interaktiven Datenbank öffnen',
    'Page {n} of {m}': 'Seite {n} von {m}', Previous: 'Zurück', Next: 'Weiter',
    'Road signs of {country}': 'Verkehrszeichen: {country}',
    '{n} signs': '{n} Zeichen',
    'Vienna Convention signs': 'Zeichen des Wiener Übereinkommens',
    'Signs outside the Convention': 'Zeichen außerhalb des Übereinkommens',
    '{name}: road sign {ref} in {n} countries': '{name}: Verkehrszeichen {ref} in {n} Ländern',
    'The national versions of this road sign in {n} countries ({list}): codes, pictures and OpenStreetMap tags.': 'Die nationalen Fassungen dieses Verkehrszeichens in {n} Ländern ({list}): Codes, Bilder und OpenStreetMap-Tags.',
    'The {n} road signs of {country} in Panomatix, with their national codes and their equivalent in the Vienna Convention.': 'Die {n} Verkehrszeichen dieses Landes ({country}) in Panomatix, mit ihren nationalen Codes und ihrer Entsprechung im Wiener Übereinkommen.',
    'Road signs, category {c}: {name}.': 'Verkehrszeichen, Kategorie {c}: {name}.',
    'Panomatix is a collaborative database of the road signs of the Vienna Convention on Road Signs and Signals and of their national equivalents: {signs} signs in {countries} countries, free to reuse (CC0) and open through an API.': 'Panomatix ist eine gemeinschaftliche Datenbank der Verkehrszeichen des Wiener Übereinkommens über Straßenverkehrszeichen und ihrer nationalen Entsprechungen: {signs} Zeichen in {countries} Ländern, frei nutzbar (CC0) und über eine API zugänglich.',
    'Road signs of the Vienna Convention and their national equivalents': 'Die Zeichen des Wiener Übereinkommens und ihre nationalen Entsprechungen',
    'A collaborative database of the road signs of the Vienna Convention on Road Signs and Signals and their national equivalents.': 'Eine gemeinschaftliche Datenbank der Verkehrszeichen des Wiener Übereinkommens und ihrer nationalen Entsprechungen.',
    'Danger warning signs': 'Gefahrzeichen', 'Priority signs': 'Vorfahrtzeichen',
    'Prohibitory and restrictive signs': 'Verbots- und Beschränkungszeichen', 'Mandatory signs': 'Gebotszeichen',
    'Special regulation signs': 'Zeichen für besondere Regelungen', 'Information, facilities or service signs': 'Hinweis-, Einrichtungs- und Servicezeichen',
    'Other information signs (2006: Direction, position or indication signs)': 'Andere Hinweiszeichen (2006: Wegweiser, Standort- und Hinweiszeichen)',
    'Additional panels': 'Zusatzzeichen', 'Road numbers': 'Straßennummern', Unclassified: 'Nicht eingeordnet',
  },
  es: {
    'Road signs of the world': 'Las señales de tráfico del mundo',
    Signs: 'Señales', 'Compare countries': 'Comparar países', 'Recent changes': 'Cambios recientes',
    'All signs': 'Todas las señales', Countries: 'Países', Category: 'Categoría', Country: 'País',
    'National code': 'Código nacional', 'Text on the sign': 'Texto de la señal', Picture: 'Imagen',
    'OpenStreetMap tag': 'Etiqueta OpenStreetMap', 'Vienna Convention sign {ref}': 'Señal {ref} de la Convención de Viena',
    'Sign outside the Vienna Convention ({ref})': 'Señal fuera de la Convención de Viena ({ref})',
    'National signs in {n} countries': 'Señales nacionales en {n} países',
    'Open in the interactive database': 'Abrir en la base interactiva',
    'Page {n} of {m}': 'Página {n} de {m}', Previous: 'Anterior', Next: 'Siguiente',
    'Road signs of {country}': 'Señales de tráfico: {country}',
    '{n} signs': '{n} señales',
    'Vienna Convention signs': 'Señales de la Convención de Viena',
    'Signs outside the Convention': 'Señales fuera de la Convención',
    '{name}: road sign {ref} in {n} countries': '{name}: señal {ref} en {n} países',
    'The national versions of this road sign in {n} countries ({list}): codes, pictures and OpenStreetMap tags.': 'Las versiones nacionales de esta señal de tráfico en {n} países ({list}): códigos, imágenes y etiquetas de OpenStreetMap.',
    'The {n} road signs of {country} in Panomatix, with their national codes and their equivalent in the Vienna Convention.': 'Las {n} señales de tráfico de este país ({country}) en Panomatix, con sus códigos nacionales y su equivalente en la Convención de Viena.',
    'Road signs, category {c}: {name}.': 'Señales de tráfico, categoría {c}: {name}.',
    'Panomatix is a collaborative database of the road signs of the Vienna Convention on Road Signs and Signals and of their national equivalents: {signs} signs in {countries} countries, free to reuse (CC0) and open through an API.': 'Panomatix es una base colaborativa de las señales de la Convención de Viena sobre la señalización vial y de sus equivalentes nacionales: {signs} señales en {countries} países, de libre reutilización (CC0) y accesibles mediante una API.',
    'Road signs of the Vienna Convention and their national equivalents': 'Las señales de la Convención de Viena y sus equivalentes nacionales',
    'A collaborative database of the road signs of the Vienna Convention on Road Signs and Signals and their national equivalents.': 'Una base colaborativa de las señales de la Convención de Viena sobre la señalización vial y de sus equivalentes nacionales.',
    'Danger warning signs': 'Señales de advertencia de peligro', 'Priority signs': 'Señales de prioridad',
    'Prohibitory and restrictive signs': 'Señales de prohibición y restricción', 'Mandatory signs': 'Señales de obligación',
    'Special regulation signs': 'Señales de reglamentación especial', 'Information, facilities or service signs': 'Señales de información, instalaciones o servicios',
    'Other information signs (2006: Direction, position or indication signs)': 'Otras señales de información (2006: señales de dirección, posición o indicación)',
    'Additional panels': 'Paneles complementarios', 'Road numbers': 'Números de carretera', Unclassified: 'Sin clasificar',
  },
};

const tr = (lang, key, vars = {}) => (DICT[lang]?.[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ''));

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
/** JSON inside a <script> element: "<" never closes it. */
const jsonScript = (v) => JSON.stringify(v).replace(/</g, '\\u003c');

// --- URLs --------------------------------------------------------------------------------------------

const prefix = (lang) => (lang === 'en' ? '' : `/${lang}`);
const encRef = (ref) => encodeURIComponent(ref).replace(/%3A/gi, ':');
export const signPath = (lang, ref) => `${prefix(lang)}/signs/${encRef(ref)}`;
const categoryPath = (lang, c, page = 1) => `${prefix(lang)}/signs/category/${encodeURIComponent(c)}${page > 1 ? `?page=${page}` : ''}`;
const countryPath = (lang, jur) => `${prefix(lang)}/countries/${encodeURIComponent(jur)}`;
const indexPath = (lang) => `${prefix(lang)}/signs/`;
const appSignUrl = (ref) => `/#/sign/${encodeURIComponent(ref)}`;

// --- names -------------------------------------------------------------------------------------------

const regionNames = new Map();
function regionName(lang, cc) {
  if (!regionNames.has(lang)) regionNames.set(lang, new Intl.DisplayNames([lang], { type: 'region', fallback: 'none' }));
  try {
    return regionNames.get(lang).of(String(cc).toUpperCase()) ?? null;
  } catch {
    return null;
  }
}
const pretty = (key) => key.replace(/[_-]+/g, ' ').replace(/\b\p{L}/gu, (c) => c.toUpperCase());
const squash = (s) => String(s).normalize('NFD').replace(/[^a-z]/gi, '').toLowerCase();

/** Name of a jurisdiction ("austria", "canada_quebec"…) in the page language: "Quebec (Canada)" for a region. */
export function jurisdictionName(lang, key, cc) {
  const base = String(cc ?? '').split('-')[0];
  const en = base && regionName('en', base);
  const local = (base && regionName(lang, base)) ?? en;
  if (!local) return pretty(key);
  const k = squash(key);
  const e = squash(en);
  if (e && k.startsWith(e) && k.length > e.length) {
    const rest = key.replace(/^[^_]+_/, '');
    return `${pretty(rest)} (${local})`;
  }
  return local;
}

const nameOf = (entry, lang) => entry?.name?.[lang] || entry?.name?.en || Object.values(entry?.name ?? {}).find(Boolean) || '';
const descriptionOf = (entry, lang) => entry?.description?.[lang] || entry?.description?.en || '';
const descriptionLang = (entry, lang) => (entry?.description?.[lang] ? lang : 'en');
/** "OTHER-C" (a sign outside the Convention) belongs to category C. */
const baseCategory = (c) => String(c ?? '').replace(/^OTHER-/, '');
const categoryName = (lang, c) => tr(lang, CATEGORY_NAMES[baseCategory(c)] ?? c);
const shortRef = (ref) => ref.replace(/^(VIENNA2006|VIENNA|OTHER):/, '');
const isVienna = (ref) => ref.startsWith('VIENNA');
const realQid = (q) => (typeof q === 'string' && /^Q\d+$/.test(q) ? q : null);

function* jurisdictions(entry) {
  for (const d of [...(entry?.officialSign?.designs ?? []), ...(entry?.relatedSigns ?? [])]) {
    for (const [key, jur] of Object.entries(d.jurisdictions ?? {})) yield [key, jur];
  }
}

/** One row per jurisdiction: codes, text on the sign, first picture, OpenStreetMap tags. */
function nationalRows(ctx, entry, lang) {
  const rows = new Map();
  for (const [key, jur] of jurisdictions(entry)) {
    const row = rows.get(key) ?? { key, cc: jur.countryCode, codes: [], texts: [], image: null, osm: [] };
    for (const [l, v] of Object.entries(jur.languages ?? {})) {
      for (const c of v.codes ?? (v.code ? [v.code] : [])) if (!row.codes.includes(c)) row.codes.push(c);
      if (v.text && !row.texts.some((x) => x.text === v.text)) row.texts.push({ lang: l, text: v.text });
    }
    for (const tag of jur.osm?.traffic_sign ?? []) if (!row.osm.includes(tag)) row.osm.push(tag);
    if (!row.image) for (const c of row.codes) {
      const hit = ctx.images.lookup(c);
      if (hit.length) {
        row.image = mediaUrl(hit[0]);
        break;
      }
    }
    rows.set(key, row);
  }
  const collator = new Intl.Collator(lang);
  return [...rows.values()]
    .map((r) => ({ ...r, name: jurisdictionName(lang, r.key, r.cc) }))
    .sort((a, b) => collator.compare(a.name, b.name));
}

function mainImage(ctx, ref, rows) {
  return ctx.vienna.main(ref) ?? rows.find((r) => r.image)?.image ?? null;
}

// --- page frame --------------------------------------------------------------------------------------

function page(ctx, { lang, path, alternates, title, description, image, body, jsonLd = [], noindex = false }) {
  const base = ctx.config.publicUrl;
  const head = [
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>${esc(title)}</title>`,
    `<meta name="description" content="${esc(description)}">`,
    noindex ? '<meta name="robots" content="noindex, follow">' : '',
    `<link rel="canonical" href="${esc(base + path)}">`,
    ...SEO_LANGS.map((l) => `<link rel="alternate" hreflang="${l}" href="${esc(base + alternates(l))}">`),
    `<link rel="alternate" hreflang="x-default" href="${esc(base + alternates('en'))}">`,
    `<meta property="og:site_name" content="Panomatix">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:title" content="${esc(title)}">`,
    `<meta property="og:description" content="${esc(description)}">`,
    `<meta property="og:url" content="${esc(base + path)}">`,
    `<meta property="og:locale" content="${{ en: 'en_GB', fr: 'fr_FR', de: 'de_DE', es: 'es_ES' }[lang]}">`,
    image ? `<meta property="og:image" content="${esc(base + image)}">` : '',
    `<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">`,
    `<link rel="icon" href="/logo.svg" type="image/svg+xml">`,
    `<link rel="stylesheet" href="/css/style.css">`,
    `<script src="/js/theme.js"></script>`,
    ...jsonLd.map((j) => `<script type="application/ld+json">${jsonScript(j)}</script>`),
  ].filter(Boolean).join('\n  ');
  const langs = SEO_LANGS.map((l) => (l === lang
    ? `<a href="${esc(alternates(l))}" aria-current="true" hreflang="${l}" lang="${l}">${esc({ en: 'English', fr: 'Français', de: 'Deutsch', es: 'Español' }[l])}</a>`
    : `<a href="${esc(alternates(l))}" hreflang="${l}" lang="${l}">${esc({ en: 'English', fr: 'Français', de: 'Deutsch', es: 'Español' }[l])}</a>`)).join('');
  const nav = (cls) => `<nav class="${cls}" aria-label="Main">
      <a href="${esc(indexPath(lang))}">${esc(tr(lang, 'Signs'))}</a>
      <a href="/#/compare">${esc(tr(lang, 'Compare countries'))}</a>
      <a href="/#/changes">${esc(tr(lang, 'Recent changes'))}</a>
      <a href="/#/api">API</a>
    </nav>`;
  return `<!doctype html>
<html lang="${lang}">
<head>
  ${head}
</head>
<body class="static-page">
  <a class="skip" href="#main">Skip to content</a>
  <div class="utilbar"><div class="util-inner">
    <span class="util-title">${esc(tr(lang, 'Road signs of the world'))}</span>
    <nav class="langs" aria-label="Language">${langs}</nav>
  </div></div>
  <header class="topbar">
    <a class="brand" href="/"><img src="/logo.svg" alt="" width="60" height="40"><span>Panomatix</span></a>
    ${nav('mainnav')}
  </header>
  <main id="main" tabindex="-1">
${body}
  </main>
  <footer class="sitefoot"><div class="foot-inner">
    <a class="brand" href="/"><img src="/logo.svg" alt="" width="48" height="32"><span>Panomatix</span></a>
    ${nav('')}
    <p>${esc(tr(lang, 'A collaborative database of the road signs of the Vienna Convention on Road Signs and Signals and their national equivalents.'))}</p>
  </div></footer>
</body>
</html>
`;
}

function sendHtml(ctx, html, status = 200) {
  ctx.res.setHeader('Content-Type', 'text/html; charset=utf-8');
  ctx.res.setHeader('Cache-Control', 'public, max-age=600');
  send(ctx, status, html);
}

const crumbs = (items) => `<nav class="crumbs" aria-label="Breadcrumb">${items.map(([href, label]) => (href ? `<a href="${esc(href)}">${esc(label)}</a>` : `<span>${esc(label)}</span>`)).join(' / ')}</nav>`;

function breadcrumbLd(ctx, items) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: items.filter(([href]) => href).map(([href, label], i) => ({ '@type': 'ListItem', position: i + 1, name: label, item: ctx.config.publicUrl + href })),
  };
}

function signList(lang, rows, { withCodes = false } = {}) {
  if (!rows.length) return '';
  return `<ul class="static-list">${rows.map((r) => `
      <li><a href="${esc(signPath(lang, r.reference))}">${r.image ? `<img src="${esc(r.image)}" alt="" width="48" height="48" loading="lazy">` : '<span class="static-noimg"></span>'}<span><span class="ref">${esc(shortRef(r.reference))}</span> ${esc(r.name)}${withCodes && r.codes?.length ? ` <span class="muted">· ${esc(r.codes.join(', '))}</span>` : ''}</span></a></li>`).join('')}
    </ul>`;
}

/** Picture of a sign for a list: the official model, otherwise the first national picture. */
function listImage(ctx, ref, codes) {
  const official = ctx.vienna.main(ref);
  if (official) return official;
  for (const c of codes) {
    const hit = ctx.images.lookup(c);
    if (hit.length) return mediaUrl(hit[0]);
  }
  return null;
}

// --- pages -------------------------------------------------------------------------------------------

function signPage(ctx, lang, ref) {
  const row = ctx.db.prepare('SELECT reference, category, data, deleted, updated_at FROM signs WHERE reference=?').get(ref);
  if (!row || row.deleted) return notFound(ctx, lang);
  const entry = JSON.parse(row.data);
  // the picture of a country comes from its design shown first
  const designs = designOrder(ctx, ref, entry).map((i) => entry.officialSign.designs[i]);
  const rows = nationalRows(ctx, { ...entry, officialSign: { ...entry.officialSign, designs } }, lang);
  const name = nameOf(entry, lang) || shortRef(ref);
  const n = rows.length;
  const image = mainImage(ctx, ref, rows);
  const kindLine = isVienna(ref) ? tr(lang, 'Vienna Convention sign {ref}', { ref: shortRef(ref) }) : tr(lang, 'Sign outside the Vienna Convention ({ref})', { ref: shortRef(ref) });
  const own = descriptionOf(entry, lang);
  const list = rows.slice(0, 6).map((r) => r.name).join(', ') + (n > 6 ? '…' : '');
  const summary = tr(lang, 'The national versions of this road sign in {n} countries ({list}): codes, pictures and OpenStreetMap tags.', { n, list });
  const metaDescription = `${name} — ${kindLine}. ${summary}`.slice(0, 300);
  const title = `${tr(lang, '{name}: road sign {ref} in {n} countries', { name, ref: shortRef(ref), n })} | Panomatix`;
  const cat = baseCategory(row.category);
  const trail = [[indexPath(lang), tr(lang, 'Signs')], [categoryPath(lang, cat), `${cat} — ${categoryName(lang, cat)}`], [null, shortRef(ref)]];
  const qid = realQid(entry.wikidata);
  const table = n ? `
    <h2>${esc(tr(lang, 'National signs in {n} countries', { n }))}</h2>
    <div class="static-table-wrap"><table class="static-table">
      <thead><tr><th>${esc(tr(lang, 'Picture'))}</th><th>${esc(tr(lang, 'Country'))}</th><th>${esc(tr(lang, 'National code'))}</th><th>${esc(tr(lang, 'Text on the sign'))}</th><th>${esc(tr(lang, 'OpenStreetMap tag'))}</th></tr></thead>
      <tbody>${rows.map((r) => `
        <tr>
          <td>${r.image ? `<img src="${esc(r.image)}" alt="${esc(`${name} — ${r.name}`)}" width="56" height="56" loading="lazy">` : ''}</td>
          <td><a href="${esc(countryPath(lang, r.key))}">${esc(r.name)}</a></td>
          <td class="ref">${esc(r.codes.join(', '))}</td>
          <td>${r.texts.map((x) => `<span lang="${esc(x.lang)}">${esc(x.text)}</span>`).join('<br>')}</td>
          <td class="ref">${esc(r.osm.join(', '))}</td>
        </tr>`).join('')}
      </tbody>
    </table></div>` : '';
  const near = signNeighbours(ctx.db, ref);
  const arrow = (other, rel, mark, label) => (other ? `<a class="btn small icon-only" href="${esc(signPath(lang, other))}" rel="${rel}" title="${esc(`${label} (${other})`)}" aria-label="${esc(`${label} (${other})`)}">${mark}</a>` : '');
  const body = `
    <div class="crumbs-row">${crumbs(trail)}
      <div class="sign-arrows">${arrow(near.previous, 'prev', '&#8249;', tr(lang, 'Previous'))}${arrow(near.next, 'next', '&#8250;', tr(lang, 'Next'))}</div></div>
    <article class="static-sign">
      <div class="static-hero">
        ${image ? `<img class="static-hero-img" src="${esc(image)}" alt="${esc(name)}" width="200" height="200">` : ''}
        <div>
          <p class="muted">${esc(kindLine)} · ${esc(tr(lang, 'Category'))} <a href="${esc(categoryPath(lang, cat))}">${esc(cat)} — ${esc(categoryName(lang, cat))}</a></p>
          <h1>${esc(name)}</h1>
          ${own ? `<p lang="${descriptionLang(entry, lang)}">${esc(own)}</p>` : ''}
          <p>${esc(summary)}</p>
          ${qid ? `<p class="muted">Wikidata: <a href="https://www.wikidata.org/wiki/${qid}" rel="nofollow">${qid}</a></p>` : ''}
          <p><a class="btn primary" href="${esc(appSignUrl(ref))}">${esc(tr(lang, 'Open in the interactive database'))}</a></p>
        </div>
      </div>
      ${table}
    </article>`;
  const jsonLd = [
    {
      '@context': 'https://schema.org',
      '@type': 'DefinedTerm',
      name,
      termCode: shortRef(ref),
      description: own || summary,
      url: ctx.config.publicUrl + signPath(lang, ref),
      inDefinedTermSet: { '@type': 'DefinedTermSet', name: isVienna(ref) ? 'Vienna Convention on Road Signs and Signals' : 'Panomatix road signs', url: `${ctx.config.publicUrl}/signs/` },
      ...(image ? { image: ctx.config.publicUrl + image } : {}),
      ...(qid ? { sameAs: `https://www.wikidata.org/wiki/${qid}` } : {}),
    },
    breadcrumbLd(ctx, trail),
  ];
  sendHtml(ctx, page(ctx, { lang, path: signPath(lang, ref), alternates: (l) => signPath(l, ref), title, description: metaDescription, image, body, jsonLd }));
}

function categoryPage(ctx, lang, c, pageNo) {
  if (!CATEGORY_NAMES[c]) return notFound(ctx, lang);
  const { n: total } = ctx.db.prepare("SELECT COUNT(*) AS n FROM signs WHERE deleted=0 AND category IN (?, 'OTHER-' || ?)").get(c, c);
  const pages = Math.max(1, Math.ceil(total / PER_PAGE));
  if (pageNo > pages) return notFound(ctx, lang);
  const rows = ctx.db.prepare(`SELECT s.reference, s.data FROM signs s WHERE s.deleted=0 AND s.category IN (?, 'OTHER-' || ?)
    ORDER BY s.reference LIKE 'OTHER:%', CASE WHEN s.reference LIKE 'OTHER:%' THEN -s.country_count ELSE 0 END, s.sort_key LIMIT ? OFFSET ?`).all(c, c, PER_PAGE, (pageNo - 1) * PER_PAGE);
  const codesOf = ctx.db.prepare('SELECT code FROM sign_codes WHERE reference=?');
  const items = rows.map((r) => {
    const entry = JSON.parse(r.data);
    return { reference: r.reference, name: nameOf(entry, lang), image: listImage(ctx, r.reference, codesOf.all(r.reference).map((x) => x.code)) };
  });
  const vienna = items.filter((r) => isVienna(r.reference));
  const others = items.filter((r) => !isVienna(r.reference));
  const name = categoryName(lang, c);
  const title = `${c} — ${name} | Panomatix`;
  const description = `${tr(lang, 'Road signs, category {c}: {name}.', { c, name })} ${tr(lang, '{n} signs', { n: total })}.`;
  const trail = [[indexPath(lang), tr(lang, 'Signs')], [null, `${c} — ${name}`]];
  const pager = pages > 1 ? `<nav class="pager static-pager">
      ${pageNo > 1 ? `<a class="btn" href="${esc(categoryPath(lang, c, pageNo - 1))}" rel="prev">${esc(tr(lang, 'Previous'))}</a>` : ''}
      <span class="muted">${esc(tr(lang, 'Page {n} of {m}', { n: pageNo, m: pages }))}</span>
      ${pageNo < pages ? `<a class="btn" href="${esc(categoryPath(lang, c, pageNo + 1))}" rel="next">${esc(tr(lang, 'Next'))}</a>` : ''}
    </nav>` : '';
  const body = `
    ${crumbs(trail)}
    <h1>${esc(c)} — ${esc(name)}</h1>
    <p class="muted">${esc(tr(lang, '{n} signs', { n: total }))}</p>
    ${vienna.length ? `<h2>${esc(tr(lang, 'Vienna Convention signs'))}</h2>${signList(lang, vienna)}` : ''}
    ${others.length ? `<h2>${esc(tr(lang, 'Signs outside the Convention'))}</h2>${signList(lang, others)}` : ''}
    ${pager}`;
  sendHtml(ctx, page(ctx, {
    lang, path: categoryPath(lang, c, pageNo), alternates: (l) => categoryPath(l, c, pageNo), title, description,
    image: items.find((r) => r.image)?.image, body, jsonLd: [breadcrumbLd(ctx, trail)],
  }));
}

function countryPage(ctx, lang, jur) {
  const codes = ctx.db.prepare(`SELECT c.reference, c.code, c.country_code, s.data, s.category FROM sign_codes c JOIN signs s ON s.reference=c.reference AND s.deleted=0
    WHERE c.jurisdiction=? ORDER BY s.sort_key`).all(jur);
  if (!codes.length) return notFound(ctx, lang);
  const byRef = new Map();
  for (const r of codes) {
    const item = byRef.get(r.reference) ?? { reference: r.reference, category: r.category, name: nameOf(JSON.parse(r.data), lang), codes: [] };
    if (!item.codes.includes(r.code)) item.codes.push(r.code);
    byRef.set(r.reference, item);
  }
  const items = [...byRef.values()];
  for (const it of items) {
    for (const c of it.codes) {
      const hit = ctx.images.lookup(c);
      if (hit.length) {
        it.image = mediaUrl(hit[0]);
        break;
      }
    }
    it.image ??= ctx.vienna.main(it.reference) ?? null;
  }
  const counts = {};
  for (const r of codes) counts[r.country_code] = (counts[r.country_code] ?? 0) + 1;
  const country = jurisdictionName(lang, jur, Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0]);
  const title = `${tr(lang, 'Road signs of {country}', { country })} | Panomatix`;
  const description = tr(lang, 'The {n} road signs of {country} in Panomatix, with their national codes and their equivalent in the Vienna Convention.', { n: items.length, country });
  const trail = [[indexPath(lang), tr(lang, 'Signs')], [`${indexPath(lang)}#countries`, tr(lang, 'Countries')], [null, country]];
  const groups = Object.keys(CATEGORY_NAMES).map((c) => [c, items.filter((it) => baseCategory(it.category) === c)]).filter(([, l]) => l.length);
  const body = `
    ${crumbs(trail)}
    <h1>${esc(tr(lang, 'Road signs of {country}', { country }))}</h1>
    <p>${esc(description)}</p>
    ${groups.map(([c, l]) => `<h2>${esc(c)} — ${esc(categoryName(lang, c))}</h2>${signList(lang, l, { withCodes: true })}`).join('\n')}`;
  sendHtml(ctx, page(ctx, {
    lang, path: countryPath(lang, jur), alternates: (l) => countryPath(l, jur), title, description,
    image: items.find((r) => r.image)?.image, body, jsonLd: [breadcrumbLd(ctx, trail)],
  }));
}

/** [{category, n}] with the signs outside the Convention counted in their category. */
function categoryCounts(ctx) {
  const out = {};
  for (const r of ctx.db.prepare('SELECT category, COUNT(*) AS n FROM signs WHERE deleted=0 GROUP BY category').all()) {
    const c = baseCategory(r.category);
    out[c] = (out[c] ?? 0) + r.n;
  }
  return Object.entries(out).map(([category, n]) => ({ category, n }));
}

/** [{jurisdiction, cc, n}]: the country code most used by each jurisdiction. */
function countryRows(ctx) {
  const out = new Map();
  for (const r of ctx.db.prepare(`SELECT c.jurisdiction, c.country_code AS cc, COUNT(DISTINCT c.reference) AS n
    FROM sign_codes c JOIN signs s ON s.reference=c.reference AND s.deleted=0 GROUP BY c.jurisdiction, c.country_code`).all()) {
    const o = out.get(r.jurisdiction);
    if (!o) out.set(r.jurisdiction, { jurisdiction: r.jurisdiction, cc: r.cc, top: r.n });
    else if (r.n > o.top) Object.assign(o, { cc: r.cc, top: r.n });
  }
  const totals = ctx.db.prepare(`SELECT c.jurisdiction, COUNT(DISTINCT c.reference) AS n
    FROM sign_codes c JOIN signs s ON s.reference=c.reference AND s.deleted=0 GROUP BY c.jurisdiction`).all();
  for (const t of totals) out.get(t.jurisdiction).n = t.n;
  return [...out.values()];
}

function indexPage(ctx, lang) {
  const cats = categoryCounts(ctx);
  const counts = Object.fromEntries(cats.map((r) => [r.category, r.n]));
  const total = cats.reduce((a, r) => a + r.n, 0);
  const collator = new Intl.Collator(lang);
  const countries = countryRows(ctx).map((r) => ({ ...r, name: jurisdictionName(lang, r.jurisdiction, r.cc) })).sort((a, b) => collator.compare(a.name, b.name));
  const intro = tr(lang, 'Panomatix is a collaborative database of the road signs of the Vienna Convention on Road Signs and Signals and of their national equivalents: {signs} signs in {countries} countries, free to reuse (CC0) and open through an API.', {
    signs: total.toLocaleString(lang), countries: countries.length,
  });
  const title = `${tr(lang, 'Road signs of the Vienna Convention and their national equivalents')} | Panomatix`;
  const body = `
    <h1>${esc(tr(lang, 'Road signs of the Vienna Convention and their national equivalents'))}</h1>
    <p>${esc(intro)}</p>
    <h2>${esc(tr(lang, 'All signs'))}</h2>
    <ul class="static-cats">${Object.keys(CATEGORY_NAMES).filter((c) => counts[c]).map((c) => `
      <li><a href="${esc(categoryPath(lang, c))}"><span class="ref">${esc(c)}</span> ${esc(categoryName(lang, c))}</a> <span class="muted">${esc(tr(lang, '{n} signs', { n: counts[c] }))}</span></li>`).join('')}
    </ul>
    <h2 id="countries">${esc(tr(lang, 'Countries'))}</h2>
    <ul class="static-countries">${countries.map((r) => `
      <li><a href="${esc(countryPath(lang, r.jurisdiction))}">${esc(r.name)}</a> <span class="muted">${r.n}</span></li>`).join('')}
    </ul>`;
  const jsonLd = [{
    '@context': 'https://schema.org',
    '@type': 'Dataset',
    name: 'Panomatix — road signs of the world',
    description: tr('en', 'Panomatix is a collaborative database of the road signs of the Vienna Convention on Road Signs and Signals and of their national equivalents: {signs} signs in {countries} countries, free to reuse (CC0) and open through an API.', { signs: total, countries: countries.length }),
    url: ctx.config.publicUrl + indexPath('en'),
    license: 'https://creativecommons.org/publicdomain/zero/1.0/',
    isAccessibleForFree: true,
    keywords: ['road signs', 'traffic signs', 'Vienna Convention on Road Signs and Signals', 'UNECE', 'OpenStreetMap', 'Wikidata'],
    spatialCoverage: 'World',
    inLanguage: SEO_LANGS,
    distribution: [{ '@type': 'DataDownload', encodingFormat: 'application/json', contentUrl: `${ctx.config.publicUrl}/api/v1/export` }],
  }];
  sendHtml(ctx, page(ctx, { lang, path: indexPath(lang), alternates: indexPath, title, description: intro, body, jsonLd }));
}

function notFound(ctx, lang) {
  const body = `<h1>404</h1><p><a href="${esc(indexPath(lang))}">${esc(tr(lang, 'All signs'))}</a></p>`;
  const html = page(ctx, { lang, path: indexPath(lang), alternates: indexPath, title: 'Panomatix — 404', description: '', body, noindex: true });
  ctx.res.setHeader('Content-Type', 'text/html; charset=utf-8');
  send(ctx, 404, html);
}

// --- robots.txt and sitemaps ------------------------------------------------------------------------

function robots(ctx) {
  ctx.res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  ctx.res.setHeader('Cache-Control', 'public, max-age=3600');
  send(ctx, 200, `User-agent: *\nAllow: /\nDisallow: /api/\n\nSitemap: ${ctx.config.publicUrl}/sitemap.xml\n`);
}

let sitemapCache = { key: null, files: null };

/** Every page, one sitemap per language: a sign page lists its translations. Rebuilt after each change. */
function sitemaps(ctx) {
  const stamp = ctx.db.prepare("SELECT (SELECT MAX(rowid) FROM revisions) || '/' || (SELECT COUNT(*) FROM signs WHERE deleted=0) AS k").get().k;
  if (sitemapCache.key === stamp) return sitemapCache.files;
  const base = ctx.config.publicUrl;
  const day = (ts) => (ts ? new Date(ts * 1000).toISOString().slice(0, 10) : null);
  const pages = [{ path: indexPath, lastmod: null }];
  for (const r of categoryCounts(ctx)) {
    if (!CATEGORY_NAMES[r.category]) continue;
    for (let p = 1; p <= Math.ceil(r.n / PER_PAGE); p++) pages.push({ path: (l) => categoryPath(l, r.category, p), lastmod: null });
  }
  for (const r of countryRows(ctx)) pages.push({ path: (l) => countryPath(l, r.jurisdiction), lastmod: null });
  for (const r of ctx.db.prepare('SELECT reference, updated_at FROM signs WHERE deleted=0 ORDER BY sort_key').iterate()) {
    pages.push({ path: (l) => signPath(l, r.reference), lastmod: day(r.updated_at) });
  }
  const xmlEsc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const files = {};
  for (const lang of SEO_LANGS) {
    const urls = pages.map((p) => `<url><loc>${xmlEsc(base + p.path(lang))}</loc>${p.lastmod ? `<lastmod>${p.lastmod}</lastmod>` : ''}${
      SEO_LANGS.map((l) => `<xhtml:link rel="alternate" hreflang="${l}" href="${xmlEsc(base + p.path(l))}"/>`).join('')}</url>`);
    files[lang] = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls.join('\n')}\n</urlset>\n`;
  }
  files.index = `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${
    SEO_LANGS.map((l) => `<sitemap><loc>${base}/sitemaps/${l}.xml</loc></sitemap>`).join('\n')}\n</sitemapindex>\n`;
  sitemapCache = { key: stamp, files };
  return files;
}

function sendXml(ctx, xml) {
  ctx.res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  ctx.res.setHeader('Cache-Control', 'public, max-age=3600');
  send(ctx, 200, xml);
}

// --- routing -----------------------------------------------------------------------------------------

const router = new Router();
router.add('GET', '/robots.txt', (ctx) => robots(ctx));
router.add('GET', '/sitemap.xml', (ctx) => sendXml(ctx, sitemaps(ctx).index));
router.add('GET', '/sitemaps/:file', (ctx) => {
  const lang = ctx.params.file.replace(/\.xml$/, '');
  if (!SEO_LANGS.includes(lang) || !ctx.params.file.endsWith('.xml')) throw new ApiError(404, 'not_found', 'Not found.');
  sendXml(ctx, sitemaps(ctx)[lang]);
});
for (const lang of SEO_LANGS) {
  const p = prefix(lang);
  router.add('GET', `${p}/signs/`, (ctx) => indexPage(ctx, lang));
  router.add('GET', `${p}/signs`, (ctx) => send(ctx, 301, '', { Location: indexPath(lang) }));
  router.add('GET', `${p}/signs/category/:c`, (ctx) => {
    const n = Number(ctx.query.get('page') ?? 1);
    if (!Number.isInteger(n) || n < 1) return notFound(ctx, lang);
    return categoryPage(ctx, lang, ctx.params.c, n);
  });
  router.add('GET', `${p}/signs/:ref`, (ctx) => signPage(ctx, lang, ctx.params.ref));
  router.add('GET', `${p}/countries/:jur`, (ctx) => countryPage(ctx, lang, ctx.params.jur));
  if (p) router.add('GET', `${p}/`, (ctx) => send(ctx, 302, '', { Location: indexPath(lang) }));
}

/** Answers the request when it is one of these pages; false otherwise. */
export function handleSeo(ctx) {
  const m = router.match(ctx.req.method, ctx.url.pathname);
  if (!m) return false;
  ctx.params = m.params;
  m.handler(ctx);
  return true;
}
