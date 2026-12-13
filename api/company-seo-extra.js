const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const host = 'https://www.orgindex.se';
const base = '/bolag/foretag/';
const orgPattern = /^5[0-9]{9}$/;
const root = path.join(__dirname, '../lib/orgindex-seo-extra-data');
const cache = new Map();
const fmt = new Intl.NumberFormat('sv-SE');
const esc = s => String(s).replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
})[c]);
const bucket = id => String(Number(id.slice(-3)) % 48).padStart(2, '0');

function load(key) {
  if (!cache.has(key)) {
    const encoded = fs.readFileSync(path.join(root, key + '.b64'), 'utf8');
    cache.set(key, JSON.parse(zlib.gunzipSync(Buffer.from(encoded, 'base64')).toString('utf8')));
  }
  return cache.get(key);
}

// Verified primary SNI 43.320, postal town Lerum, and public canonical SEO URLs.
// Keep the original pilot pair linked in both directions as the group expands.
const lerum43320 = Object.freeze([
  ["5564323292","Servicekompaniet i Lerum AB"],
  ["5566184486","MATS HUS I GÖTEBORG AB"],
  ["5568275670","Pictor & Penslarna AB"],
  ["5569209447","Almedals Bygg AB"],
  ["5569296469","Lerum Byggservice AB"],
  ["5569430720","Lerum Bygg och Snickerier AB"]
]);
const initialPeers = new Map([
  ['5569430720', '5569296469'],
  ['5569296469', '5569430720']
]);

function relatedSection(id) {
  const offset = lerum43320.findIndex(([orgnr]) => orgnr === id);
  if (offset < 0) return '';
  const preferred = initialPeers.get(id);
  const candidates = [...lerum43320.slice(offset + 1), ...lerum43320.slice(0, offset)];
  const first = candidates.find(([peer]) => peer === preferred);
  const chosen = first ? [first, ...candidates.filter(([peer]) => peer !== preferred)] : candidates;
  const items = chosen.slice(0, 4).map(([peer, name]) =>
    '<li><a href="' + base + peer + '">' + esc(name) + '</a></li>').join('');
  return '<section aria-labelledby="related-companies"><h2 id="related-companies">Företag i samma registrerade bransch och ort</h2>' +
    '<p>Byggnadssnickeriarbeten · Lerum</p><ul>' + items + '</ul></section>';
}

function companyPage(id, [name, city, date, revenue, profit]) {
  const title = esc(name);
  const cityLabel = city ? ' · Ort: ' + esc(city) : '';
  const description = esc(name + (city ? ' i ' + city : '') + ': organisationsnummer och verifierade bokslutsuppgifter.');
  return '<!doctype html><html lang="sv"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + title + ' – bokslut och organisationsnummer | Orgindex</title><meta name="description" content="' + description + '">' +
    '<meta name="robots" content="index,follow"><link rel="canonical" href="' + host + base + id + '">' +
    '<link rel="icon" href="/favicon.svg" type="image/svg+xml"></head><body><main><p><a href="/">Orgindex</a></p>' +
    '<h1>' + title + '</h1><p>Organisationsnummer: <strong>' + id.slice(0,6) + '-' + id.slice(6) + '</strong>' + cityLabel + '</p>' +
    '<h2>Verifierat bokslut</h2><p>Räkenskapsperioden slutade <time datetime="' + date + '">' + date + '</time>.</p>' +
    '<dl><dt>Nettoomsättning</dt><dd>' + fmt.format(BigInt(revenue)) + ' kr</dd><dt>Årets resultat</dt><dd>' + fmt.format(BigInt(profit)) + ' kr</dd></dl>' +
    '<p>Källa: Bolagsverket. Uppgifterna avser bolaget, inte koncernen.</p>' +
    '<p><a href="/foretag.html?orgnr=' + id + '">Se diagram och fler företagsuppgifter</a></p>' + relatedSection(id) + '</main></body></html>';
}

module.exports = (req, res) => {
  function send(status, mime, body, cacheable = false) {
    res.statusCode = status;
    res.setHeader('Content-Type', mime + '; charset=utf-8');
    if (cacheable) res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=86400, stale-while-revalidate=3600');
    else res.setHeader('Cache-Control', 'no-store');
    if (status !== 200) res.setHeader('X-Robots-Tag', 'noindex');
    res.end(req.method === 'HEAD' ? undefined : body);
  }
  const msg = (code, body) => send(code, 'text/plain', body);
  if (!['GET', 'HEAD'].includes(req.method)) {
    res.setHeader('Allow', 'GET, HEAD');
    return msg(405, 'Metoden stöds inte');
  }
  const id = req.query?.orgnr;
  const part = req.query?.part;
  try {
    if (id === undefined && typeof part === 'string' && /^[1-3]$/.test(part)) {
      const ids = load('sitemap-' + part);
      const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
        ids.map(id => '<url><loc>' + host + base + id + '</loc></url>').join('\n') + '\n</urlset>\n';
      return send(200, 'application/xml', xml, true);
    }
    if (part !== undefined || typeof id !== 'string' || !orgPattern.test(id)) return msg(404, 'Företagssidan hittades inte');
    const entries = load(bucket(id));
    if (!Object.hasOwn(entries, id)) return msg(404, 'Företagssidan hittades inte');
    return send(200, 'text/html', companyPage(id, entries[id]), true);
  } catch (error) {
    console.error('Orgindex SEO snapshot could not be served:', error.code || error.name);
    return msg(503, 'Sidan kunde inte öppnas just nu');
  }
};
