// GET /api/v1/export/xlsx — the database as a clean Excel workbook, in a language (en, fr, de, es):
//   Signs           one row per sign: reference, category, name, description, countries, designs, link;
//   National signs  one row per national sign (a country's version of a sign, one per language): design and
//                   its look, country, codes, text, description, values, OSM tag, picture, link;
//   Countries       sign × country: the codes each country uses (as on the Compare countries page);
//   About           where it comes from, when, which filters, the licence.
// Same filters as the sign list and the comparison: q, category, kind (vienna|other|all), country, countries
// (comma separated jurisdictions). The workbook is kept until the database changes: asking again costs nothing.
import { iterCodes, LIST_ORDER } from '../db.js';
import { mediaUrl } from '../images.js';
import { ApiError } from '../security.js';
import { categoryName, jurisdictionName } from '../seo.js';
import { designOrder, isOfficialDesign } from '../design-order.js';
import { breathe, xlsx } from '../xlsx.js';

const LANGS = ['en', 'fr', 'de', 'es'];

const WORDS = {
  fr: {
    Signs: 'Panneaux', 'National signs': 'Panneaux nationaux', Countries: 'Pays', About: 'À propos',
    Reference: 'Référence', Kind: 'Type', Category: 'Catégorie', 'Category name': 'Nom de la catégorie', Name: 'Nom', 'Name (English)': 'Nom (anglais)',
    Description: 'Description', 'Number of countries': 'Nombre de pays', 'National signs (count)': 'Panneaux nationaux (nombre)', Designs: 'Designs', Link: 'Lien',
    'Vienna Convention': 'Convention de Vienne', 'Outside the Convention': 'Hors Convention',
    Design: 'Design', 'Official design': 'Design officiel', Shape: 'Forme', Background: 'Fond', Border: 'Bordure', Symbol: 'Symbole', Band: 'Bande', 'Prohibition bar': 'Barre d’interdiction',
    Country: 'Pays', 'Country code': 'Code pays', Jurisdiction: 'Juridiction', 'Main code': 'Code principal', 'Other codes': 'Autres codes', Language: 'Langue',
    'Text on the sign': 'Texte sur le panneau', 'National description': 'Description nationale', Values: 'Valeurs', 'OSM tag': 'Tag OSM', 'Additional panels': 'Panonceaux', Picture: 'Image',
    yes: 'oui', no: 'non', 'Sign name': 'Nom du panneau',
    Source: 'Source', 'Exported on': 'Exporté le', Filters: 'Filtres', none: 'aucun', Licence: 'Licence', Rows: 'Lignes', Search: 'Recherche',
    'Road signs of the Vienna Convention and their national equivalents': 'Panneaux de la Convention de Vienne et leurs équivalents nationaux',
    'Data under CC0 1.0 (public domain). Pictures from Wikimedia Commons keep their own licence.': 'Données sous CC0 1.0 (domaine public). Les images de Wikimedia Commons gardent leur propre licence.',
  },
  de: {
    Signs: 'Zeichen', 'National signs': 'Nationale Zeichen', Countries: 'Länder', About: 'Info',
    Reference: 'Referenz', Kind: 'Art', Category: 'Kategorie', 'Category name': 'Kategoriename', Name: 'Name', 'Name (English)': 'Name (Englisch)',
    Description: 'Beschreibung', 'Number of countries': 'Anzahl Länder', 'National signs (count)': 'Nationale Zeichen (Anzahl)', Designs: 'Designs', Link: 'Link',
    'Vienna Convention': 'Wiener Übereinkommen', 'Outside the Convention': 'Außerhalb des Übereinkommens',
    Design: 'Design', 'Official design': 'Offizielles Design', Shape: 'Form', Background: 'Hintergrund', Border: 'Rand', Symbol: 'Symbol', Band: 'Band', 'Prohibition bar': 'Verbotsbalken',
    Country: 'Land', 'Country code': 'Ländercode', Jurisdiction: 'Rechtsgebiet', 'Main code': 'Hauptcode', 'Other codes': 'Weitere Codes', Language: 'Sprache',
    'Text on the sign': 'Text auf dem Zeichen', 'National description': 'Nationale Beschreibung', Values: 'Werte', 'OSM tag': 'OSM-Tag', 'Additional panels': 'Zusatzzeichen', Picture: 'Bild',
    yes: 'ja', no: 'nein', 'Sign name': 'Name des Zeichens',
    Source: 'Quelle', 'Exported on': 'Exportiert am', Filters: 'Filter', none: 'keine', Licence: 'Lizenz', Rows: 'Zeilen', Search: 'Suche',
    'Road signs of the Vienna Convention and their national equivalents': 'Verkehrszeichen des Wiener Übereinkommens und ihre nationalen Entsprechungen',
    'Data under CC0 1.0 (public domain). Pictures from Wikimedia Commons keep their own licence.': 'Daten unter CC0 1.0 (gemeinfrei). Bilder von Wikimedia Commons behalten ihre eigene Lizenz.',
  },
  es: {
    Signs: 'Señales', 'National signs': 'Señales nacionales', Countries: 'Países', About: 'Acerca de',
    Reference: 'Referencia', Kind: 'Tipo', Category: 'Categoría', 'Category name': 'Nombre de la categoría', Name: 'Nombre', 'Name (English)': 'Nombre (inglés)',
    Description: 'Descripción', 'Number of countries': 'Número de países', 'National signs (count)': 'Señales nacionales (número)', Designs: 'Diseños', Link: 'Enlace',
    'Vienna Convention': 'Convención de Viena', 'Outside the Convention': 'Fuera de la Convención',
    Design: 'Diseño', 'Official design': 'Diseño oficial', Shape: 'Forma', Background: 'Fondo', Border: 'Borde', Symbol: 'Símbolo', Band: 'Banda', 'Prohibition bar': 'Barra de prohibición',
    Country: 'País', 'Country code': 'Código de país', Jurisdiction: 'Jurisdicción', 'Main code': 'Código principal', 'Other codes': 'Otros códigos', Language: 'Idioma',
    'Text on the sign': 'Texto en la señal', 'National description': 'Descripción nacional', Values: 'Valores', 'OSM tag': 'Etiqueta OSM', 'Additional panels': 'Paneles complementarios', Picture: 'Imagen',
    yes: 'sí', no: 'no', 'Sign name': 'Nombre de la señal',
    Source: 'Fuente', 'Exported on': 'Exportado el', Filters: 'Filtros', none: 'ninguno', Licence: 'Licencia', Rows: 'Filas', Search: 'Búsqueda',
    'Road signs of the Vienna Convention and their national equivalents': 'Señales de la Convención de Viena y sus equivalentes nacionales',
    'Data under CC0 1.0 (public domain). Pictures from Wikimedia Commons keep their own licence.': 'Datos bajo CC0 1.0 (dominio público). Las imágenes de Wikimedia Commons conservan su propia licencia.',
  },
};

// shapes and colours of the designs, as the site shows them
const LOOKS = {
 'fr': {
  'arrow rectangle': 'rectangle fléché',
  'circle': 'cercle',
  'cross': 'croix',
  'diamond': 'losange',
  'hexagon': 'hexagone',
  'inverted triangle': 'triangle inversé',
  'octagon': 'octogone',
  'pentagon': 'pentagone',
  'rectangle': 'rectangle',
  'shield': 'écusson',
  'square': 'carré',
  'triangle': 'triangle',
  'black': 'noir',
  'blue': 'bleu',
  'brown': 'marron',
  'dark': 'foncé',
  'dark blue': 'bleu foncé',
  'green': 'vert',
  'grey': 'gris',
  'light grey': 'gris clair',
  'dark grey': 'gris foncé',
  'orange': 'orange',
  'purple': 'violet',
  'red': 'rouge',
  'white': 'blanc',
  'yellow': 'jaune'
 },
 'de': {
  'arrow rectangle': 'Pfeilrechteck',
  'circle': 'Kreis',
  'cross': 'Kreuz',
  'diamond': 'Raute',
  'hexagon': 'Sechseck',
  'inverted triangle': 'umgekehrtes Dreieck',
  'octagon': 'Achteck',
  'pentagon': 'Fünfeck',
  'rectangle': 'Rechteck',
  'shield': 'Schild',
  'square': 'Quadrat',
  'triangle': 'Dreieck',
  'black': 'schwarz',
  'blue': 'blau',
  'brown': 'braun',
  'dark': 'dunkel',
  'dark blue': 'dunkelblau',
  'green': 'grün',
  'grey': 'grau',
  'light grey': 'hellgrau',
  'dark grey': 'dunkelgrau',
  'orange': 'orange',
  'purple': 'violett',
  'red': 'rot',
  'white': 'weiß',
  'yellow': 'gelb'
 },
 'es': {
  'arrow rectangle': 'rectángulo con flecha',
  'circle': 'círculo',
  'cross': 'cruz',
  'diamond': 'rombo',
  'hexagon': 'hexágono',
  'inverted triangle': 'triángulo invertido',
  'octagon': 'octágono',
  'pentagon': 'pentágono',
  'rectangle': 'rectángulo',
  'shield': 'escudo',
  'square': 'cuadrado',
  'triangle': 'triángulo',
  'black': 'negro',
  'blue': 'azul',
  'brown': 'marrón',
  'dark': 'oscuro',
  'dark blue': 'azul oscuro',
  'green': 'verde',
  'grey': 'gris',
  'light grey': 'gris claro',
  'dark grey': 'gris oscuro',
  'orange': 'naranja',
  'purple': 'morado',
  'red': 'rojo',
  'white': 'blanco',
  'yellow': 'amarillo'
 }
};

const cache = new Map(); // key -> {stamp, buffer}

const local = (v, lang) => (v && typeof v === 'object' ? v[lang] || v.en || Object.values(v).find(Boolean) || '' : v || '');
const look = (v, lang) => { const k = v && v !== 'none' ? String(v).replace(/_/g, ' ') : ''; return LOOKS[lang]?.[k] ?? k; };

function values(params) {
  return Object.entries(params ?? {}).map(([k, p]) => {
    const vs = (p?.values ?? []).join(' / ');
    return vs ? `${k.replace(/_/g, ' ')}: ${vs}${p.unit ? ` ${p.unit}` : ''}` : '';
  }).filter(Boolean).join('; ');
}

function filtersOf(ctx) {
  const q = (ctx.query.get('q') ?? '').trim().toLowerCase().slice(0, 200);
  const category = ctx.query.get('category') ?? '';
  const kind = ctx.query.get('kind') || 'all';
  const country = (ctx.query.get('country') ?? '').toLowerCase();
  const countries = (ctx.query.get('countries') ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!['vienna', 'other', 'all'].includes(kind)) throw new ApiError(400, 'invalid_parameter', 'kind must be vienna, other or all.');
  if (countries.length > 300 || countries.some((c) => !/^[a-z0-9_-]{2,60}$/.test(c))) throw new ApiError(400, 'invalid_parameter', 'Invalid country list.');
  if (country && !/^[a-z0-9_-]{2,60}$/.test(country)) throw new ApiError(400, 'invalid_parameter', 'Invalid country.');
  return { q, category, kind, country, countries };
}

async function build(ctx, lang, f) {
  const w = (k) => WORDS[lang]?.[k] ?? k;
  const base = ctx.config.publicUrl;
  const link = (ref) => ({ url: `${base}/#/sign/${encodeURIComponent(ref)}`, text: ref });
  const names = new Map();
  const countryName = (jk, cc) => {
    if (!names.has(jk)) names.set(jk, jurisdictionName(lang, jk, cc));
    return names.get(jk);
  };
  const where = ['s.deleted=0'];
  const args = [];
  if (f.category) { where.push('s.category=?'); args.push(f.category); }
  if (f.kind === 'vienna') where.push("s.reference LIKE 'VIENNA%'");
  else if (f.kind === 'other') where.push("s.reference LIKE 'OTHER:%'");
  // the chosen countries: only their national signs (and the signs they use)
  const wanted = new Set([...f.countries, ...(f.country ? [f.country] : [])]);
  const keep = (jk, jur) => !wanted.size || wanted.has(jk) || wanted.has(String(jur.countryCode ?? '').toLowerCase());
  if (wanted.size) {
    const list = [...wanted];
    where.push(`EXISTS (SELECT 1 FROM sign_codes c WHERE c.reference=s.reference AND (c.jurisdiction IN (${list.map(() => '?').join(',')}) OR c.country_code IN (${list.map(() => '?').join(',')})))`);
    args.push(...list, ...list);
  }
  for (const word of f.q.split(/\s+/).filter(Boolean).slice(0, 8)) {
    where.push("s.search_text LIKE ? ESCAPE '\\'");
    args.push(`%${word.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  }
  // the order once (references only), then the signs a few hundred at a time: the site keeps answering
  const refs = ctx.db.prepare(`SELECT s.reference FROM signs s WHERE ${where.join(' AND ')} ORDER BY ${LIST_ORDER}`).all(...args).map((r) => r.reference);
  async function* signRows() {
    for (let i = 0; i < refs.length; i += 200) {
      const chunk = refs.slice(i, i + 200);
      const got = new Map(ctx.db.prepare(`SELECT reference, category, data FROM signs WHERE reference IN (${chunk.map(() => '?').join(',')})`)
        .all(...chunk).map((r) => [r.reference, r]));
      for (const ref of chunk) if (got.has(ref)) yield got.get(ref);
      await breathe();
    }
  }

  const signs = [];
  const units = [];
  const matrix = new Map(); // reference -> {name, cells: Map(jur -> codes)}
  const columns = new Map(); // jur -> {cc, n}
  let work = 0;
  for await (const r of signRows()) {
    if (work > 1500) { work = 0; await breathe(); } // the site keeps answering
    const e = JSON.parse(r.data);
    const cat = r.category.replace(/^OTHER-/, '');
    const name = local(e.name, lang);
    const designs = e.officialSign?.designs ?? [];
    const order = designOrder(ctx, r.reference, e);
    const countries = new Set([...iterCodes(e)].map(([cc]) => cc));
    let count = 0;
    const cells = new Map();
    order.forEach((di, position) => {
      const d = designs[di];
      const official = r.reference.startsWith('VIENNA') && isOfficialDesign(ctx, r.reference, e, di);
      for (const [jk, jur] of Object.entries(d.jurisdictions ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
        if (!keep(jk, jur)) continue;
        const country = countryName(jk, jur.countryCode);
        const panels = Object.values(jur.additional ?? {}).reduce((n, slots) => n + (slots?.length ?? 0), 0);
        for (const [lk, l] of Object.entries(jur.languages ?? {})) {
          const codes = l.codes?.length ? l.codes : [l.code].filter(Boolean);
          const main = l.code ?? codes[0] ?? '';
          const pic = main ? ctx.images.lookup(main)[0] : null;
          count += 1;
          work += 1;
          units.push([
            link(r.reference), name, cat, position + 1, official ? w('yes') : w('no'),
            look(d.shape, lang), look(d.background_color, lang), look(d.border_color, lang), look(d.symbol_color, lang),
            country, jur.countryCode ?? '', jk, main, codes.filter((c) => c !== main).join(', '), lk,
            l.text ?? '', l.description ?? local(jur.description, lang), values(jur.parameters),
            (jur.osm?.traffic_sign ?? []).join('; '), panels || null, pic ? { url: `${base}${mediaUrl(pic)}`, text: pic.split('/').pop() } : null,
          ]);
          const all = cells.get(jk) ?? [];
          for (const c of codes) if (!all.includes(c)) all.push(c);
          cells.set(jk, all);
          if (!columns.has(jk)) columns.set(jk, { cc: jur.countryCode ?? '', name: country });
        }
      }
    });
    signs.push([
      link(r.reference), r.reference.startsWith('VIENNA') ? w('Vienna Convention') : w('Outside the Convention'), cat, categoryName(lang, cat),
      name, e.name?.en && lang !== 'en' ? e.name.en : null, local(e.description, lang),
      countries.size, count, designs.length,
    ]);
    if (cells.size) matrix.set(r.reference, { name, cells });
  }

  const jurs = [...columns.entries()].sort((a, b) => a[1].name.localeCompare(b[1].name, lang));
  const sheets = [
    {
      name: w('Signs'),
      columns: [
        { header: w('Reference'), width: 18, type: 'link' }, { header: w('Kind'), width: 20 }, { header: w('Category'), width: 10 },
        { header: w('Category name'), width: 30 }, { header: w('Name'), width: 40 },
        ...(lang === 'en' ? [] : [{ header: w('Name (English)'), width: 36 }]),
        { header: w('Description'), width: 60 }, { header: w('Number of countries'), width: 12, type: 'number' },
        { header: w('National signs (count)'), width: 12, type: 'number' }, { header: w('Designs'), width: 10, type: 'number' },
      ],
      rows: lang === 'en' ? signs.map((s) => [...s.slice(0, 5), ...s.slice(6)]) : signs,
    },
    {
      name: w('National signs'),
      columns: [
        { header: w('Reference'), width: 18, type: 'link' }, { header: w('Sign name'), width: 34 }, { header: w('Category'), width: 10 },
        { header: w('Design'), width: 9, type: 'number' }, { header: w('Official design'), width: 10 },
        { header: w('Shape'), width: 16 }, { header: w('Background'), width: 12 }, { header: w('Border'), width: 12 }, { header: w('Symbol'), width: 12 },
        { header: w('Country'), width: 24 }, { header: w('Country code'), width: 8 }, { header: w('Jurisdiction'), width: 18 },
        { header: w('Main code'), width: 18 }, { header: w('Other codes'), width: 22 }, { header: w('Language'), width: 9 },
        { header: w('Text on the sign'), width: 24 }, { header: w('National description'), width: 50 }, { header: w('Values'), width: 22 },
        { header: w('OSM tag'), width: 18 }, { header: w('Additional panels'), width: 10, type: 'number' }, { header: w('Picture'), width: 26, type: 'link' },
      ],
      rows: units,
      freezeColumns: 1,
    },
    {
      name: w('Countries'),
      columns: [
        { header: w('Reference'), width: 18, type: 'link' }, { header: w('Name'), width: 36 },
        ...jurs.map(([jk, c]) => ({ header: `${c.name}${c.cc ? ` (${c.cc})` : ''}`, width: Math.min(24, Math.max(10, c.name.length + 6)), key: jk })),
      ],
      rows: [...matrix.entries()].map(([ref, m]) => [link(ref), m.name, ...jurs.map(([jk]) => (m.cells.get(jk) ?? []).join(', ') || null)]),
      freezeColumns: 2,
    },
  ];
  const filters = [
    f.kind !== 'all' && `${w('Kind')}: ${f.kind === 'vienna' ? w('Vienna Convention') : w('Outside the Convention')}`,
    f.category && `${w('Category')}: ${f.category.replace(/^OTHER-/, '')} — ${categoryName(lang, f.category)}`,
    wanted.size && `${w('Countries')}: ${[...wanted].join(', ')}`,
    f.q && `${w('Search')}: ${f.q}`,
  ].filter(Boolean).join(' · ') || w('none');
  sheets.push({
    name: w('About'),
    filter: false,
    columns: [{ header: 'Panomatix', width: 24 }, { header: w('Road signs of the Vienna Convention and their national equivalents'), width: 90, type: 'wrap' }],
    rows: [
      [w('Source'), base],
      [w('Exported on'), new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC'],
      [w('Filters'), filters],
      [w('Signs'), String(signs.length)],
      [w('National signs'), String(units.length)],
      [w('Licence'), w('Data under CC0 1.0 (public domain). Pictures from Wikimedia Commons keep their own licence.')],
    ],
  });
  return xlsx(sheets, { title: `Panomatix — ${w('Road signs of the Vienna Convention and their national equivalents')}` });
}

export function registerExportXlsxRoutes(router) {
  router.add('GET', '/api/v1/export/xlsx', async (ctx) => {
    const lang = LANGS.includes(ctx.query.get('lang')) ? ctx.query.get('lang') : 'en';
    const f = filtersOf(ctx);
    const key = JSON.stringify([lang, f]);
    // changed since? the last edit and the pictures chosen
    const s = ctx.db.prepare('SELECT MAX(updated_at) AS u, COUNT(*) AS n FROM signs').get();
    const p = ctx.db.prepare('SELECT (SELECT COALESCE(MAX(id), 0) FROM images) AS i, (SELECT COALESCE(MAX(id), 0) FROM image_choices) AS c').get();
    const stamp = `${s.u}:${s.n}:${p.i}:${p.c}`;
    let hit = cache.get(key);
    if (!hit || hit.stamp !== stamp) {
      // the same workbook asked twice meanwhile: made once
      hit = { stamp, buffer: build(ctx, lang, f) };
      cache.delete(key);
      cache.set(key, hit);
      while (cache.size > 6) cache.delete(cache.keys().next().value);
      hit.buffer.catch(() => cache.delete(key));
    }
    const buffer = await hit.buffer;
    const part = [f.kind !== 'all' && f.kind, f.category && f.category.replace(/^OTHER-/, 'other-'), f.country, f.countries.length && (f.countries.length > 3 ? `${f.countries.length}-countries` : f.countries.join('-'))]
      .filter(Boolean).join('-').replace(/[^a-z0-9_-]/gi, '');
    const name = `panomatix${part ? `-${part}` : ''}-${new Date().toISOString().slice(0, 10)}.xlsx`;
    const { res } = ctx;
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('Content-Length', buffer.length);
    res.setHeader('Cache-Control', 'no-store');
    if (ctx.req.method === 'HEAD') return res.end();
    res.end(buffer);
  });
}

