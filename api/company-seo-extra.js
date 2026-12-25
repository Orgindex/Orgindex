const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { relatedCompanyItem } = require('../lib/seo-profile-links');
const readyProfiles = require('../lib/ready-profile-snapshot');
const baseProfiles = require('../lib/base-profile-seo');
const hasPublished = require('../lib/seo-published-membership.cjs').reader(path.join(__dirname, '../lib/seo-published-membership.bin'));
const inPlaceProfiles = require('../lib/in-place-company-profiles');
const verifiedBatch = require('../lib/verified-profile-batch.cjs');
const { render } = require('../lib/canonical-company.cjs');
const { industries } = require('../data/sni-2025.json');

const host = 'https://www.orgindex.se';
const base = '/bolag/foretag/';
const orgPattern = /^5[0-9]{9}$/;
const root = path.join(__dirname, '../lib/orgindex-seo-extra-data');
const cache = new Map();
let staticIds;
let profileTemplate;
function isStaticProfile(id) {
  if (!staticIds) {
    const xml = fs.readFileSync(path.join(__dirname, '../sitemap-bolag.xml'), 'utf8');
    staticIds = new Set(Array.from(xml.matchAll(/<loc>https:\/\/www\.orgindex\.se\/bolag\/(\d{10})<\/loc>/g), m => m[1]));
  }
  return staticIds.has(id);
}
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

// Bounded snapshot generated from primary SCB industry + exact postal town,
// intersected with both published sitemap routes and checked against public canonical URLs.
// Static SEO pages can be destinations here; their own HTML is built separately.
const relatedLabels = Object.freeze({"43120":"Mark- och grundarbeten","43210":"Elinstallationer","43320":"Byggnadssnickeriarbeten"});
const relatedGroups = [
  ["43120","Gråbo",[["5566463039","ANNESJÖNS ENTREPRENAD AKTIEBOLAG",1],["5567758981","Gråbo Trädgårdstjänst Aktiebolag",1],["5593844698","Glarea AB",1],["5593937476","Greynest service AB",1]]],
  ["43120","Lerum",[["5566781752","Entreprenadteknik i Göteborg AB",0],["5567566012","Aspenäs Entreprenad AB",1],["5591399265","Lerums Schakt AB",1],["5591542633","Öxeryds Entreprenad AB",1],["5591984710","Nicoletti Entreprenad AB",1],["5593776528","Emjo Schakt AB",1]]],
  ["43210","Alingsås",[["5594395567","Optimus Ekonomi och elkonsult i Alingsås AB",0],["5561553370","ELEKTRO-VÄRME DAHLSTRÖM AB",1],["5591053433","Dan Karlsson el i väst AB",1],["5592938269","BEVAM EL och VA besiktningar AB",1],["5592960529","Närsbo Entreprenad AB",1],["5593543373","Eltrix AB",1]]],
  ["43210","Göteborg",[["5592378862","Göteborgs Eltjänst AB",0],["5594187329","TS El-service AB",0],["5560986456","Elektrotekniska Belysningsbyrån i Norden AB",1],["5562090851","EL-TEAM JOHANSSON OCH BJURSTRÖM AKTIEBOLAG",1],["5563005734","Westman El i Göteborg AB",1],["5563230936","FRÖLUNDA EL & TELE AKTIEBOLAG",1],["5563353324","GÖTEBORGS EL & RÖRJOUR AKTIEBOLAG",1],["5564332756","ELCAB INSTALLATION AKTIEBOLAG",1],["5564350964","NYBERG & KARLSONS ELEKTRISKA AKTIEBOLAG",1],["5566013826","HULTMANS EL AKTIEBOLAG",1],["5566685052","SPM Väst AB",1],["5567670871","El- & Styrbolaget i Partille AB",1],["5568693344","Wikenborg & Serrano Elinstallationer AB",1],["5569548091","Ernst Rosén Bredband AB",1],["5590660733","Effektbolagen i Väst AB",1],["5590799572","Lyckholms Elektriska AB",1]]],
  ["43210","Lerum",[["5566191044","PROTECH WEST AB",1],["5569225229","Lite Electric AB",1]]],
  ["43320","Floda",[["5568672553","Precise Kök & Bygg AB",1],["5590457270","Vippens Bygg AB",1]]],
  ["43320","Gråbo",[["5566788930","Martin Jendman Bygg & Inredning AB",0],["5569617409","SNP Bygg & Anläggning AB",1],["5591512461","D V E Bygg & Entreprenad i Gråbo AB",1],["5592409469","Elit Kök & Montage 82 AB",1],["5595086652","Moby Entreprenad AB",1]]],
  ["43320","Lerum",[["5564323292","Servicekompaniet i Lerum AB",1],["5566184486","MATS HUS I GÖTEBORG AB",1],["5568275670","Pictor & Penslarna AB",1],["5569209447","Almedals Bygg AB",1],["5569296469","Lerum Byggservice AB",1],["5569430720","Lerum Bygg och Snickerier AB",1]]]
];
const relatedById = new Map(relatedGroups.flatMap(group => group[2]
  .filter(([, , extra]) => extra === 1).map(([id]) => [id, group])));
const initialPeers = new Map([
  ['5569430720', '5569296469'],
  ['5569296469', '5569430720']
]);

function relatedPeers(id) {
  const match = relatedById.get(id);
  if (!match) return [];
  const [, , all] = match;
  const offset = all.findIndex(([orgnr]) => orgnr === id);
  const preferred = initialPeers.get(id);
  const peers = [...all.slice(offset + 1), ...all.slice(0, offset)];
  const first = peers.find(([peer]) => peer === preferred);
  const chosen = first ? [first, ...peers.filter(([peer]) => peer !== preferred)] : peers;
  return chosen.slice(0, 4).map(([peer, name, extra]) => [(extra === 1 ? base : '/bolag/') + peer, name]);
}

function relatedSection(id) {
  const match = relatedById.get(id);
  if (!match) return '';
  const [sni, town] = match;
  const items = relatedPeers(id).map(([route, name]) => relatedCompanyItem(route.slice(-10), name, route)).join('');
  return '<section aria-labelledby="related-companies"><h2 id="related-companies">Företag i samma registrerade bransch och ort</h2>' +
    '<p>' + esc(relatedLabels[sni]) + ' · ' + esc(town) + '</p><ul>' + items + '</ul></section>';
}

function companyPage(id, [name, city, date, revenue, profit]) {
  const title = esc(name);
  const cityLabel = city ? ' · Ort: ' + esc(city) : '';
  const description = esc(name + (city ? ' i ' + city : '') + ': organisationsnummer och verifierade bokslutsuppgifter.');
  return '<!doctype html><html lang="sv"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + title + ' – org.nr ' + id.slice(0,6) + '-' + id.slice(6) + ' | Orgindex</title><meta name="description" content="' + description + '">' +
    '<meta name="robots" content="index,follow"><link rel="canonical" href="' + host + base + id + '">' +
    '<link rel="icon" href="/favicon.svg" type="image/svg+xml"></head><body><main><p><a href="/">Orgindex</a></p>' +
    '<h1>' + title + '</h1><p>Organisationsnummer: <strong>' + id.slice(0,6) + '-' + id.slice(6) + '</strong>' + cityLabel + '</p>' +
    '<h2>Verifierat bokslut</h2><p>Räkenskapsperioden slutade <time datetime="' + date + '">' + date + '</time>.</p>' +
    '<dl><dt>Nettoomsättning</dt><dd>' + fmt.format(BigInt(revenue)) + ' kr</dd><dt>Årets resultat</dt><dd>' + fmt.format(BigInt(profit)) + ' kr</dd></dl>' +
    '<p>Källa: Bolagsverket. Uppgifterna avser bolaget, inte koncernen.</p>' +
    '<p><a href="/foretag.html?orgnr=' + id + '">Se diagram och fler företagsuppgifter</a></p>' + relatedSection(id) + '</main></body></html>';
}

function publishedProfile(id, [name, city, periodEnd, netRevenue, netProfit]) {
  return { orgnr: id, name, city, annualAccounts: [{ periodEnd, netRevenue, netProfit }] };
}

function legacyProfile(id, html) {
  const name = html.match(/<h1>([^<]+)<\/h1>/)?.[1];
  const city = html.match(/<\/strong> · Ort: ([^<]+)<\/p>/)?.[1] ?? '';
  const end = html.match(/Räkenskapsperioden slutade (\d{4}-\d{2}-\d{2})/)?.[1];
  const revenue = html.match(/<dt>Nettoomsättning<\/dt><dd>([^<]+)<\/dd>/)?.[1];
  const profit = html.match(/<dt>Årets resultat<\/dt><dd>([^<]+)<\/dd>/)?.[1];
  if (!name || !end || !revenue || !profit) return null;
  const entities = { '&amp;':'&', '&lt;':'<', '&gt;':'>', '&quot;':'"', '&#39;':"'" };
  const decode = value => value.replace(/&(?:amp|lt|gt|quot|#39);/g, match => entities[match]);
  const amount = value => value.replace(/\s*kr\s*$/, '').replace(/\s/g, '').replace('−', '-').replace(',', '.');
  const amounts = [amount(revenue), amount(profit)];
  if (!amounts.every(value => /^-?\d+(?:\.\d+)?$/.test(value))) return null;
  return publishedProfile(id, [decode(name), decode(city), end, ...amounts]);
}

function baseProfile(company) {
  return {
    orgnr: company.orgnr, name: company.name, city: company.city, source: 'SCB',
    address: company.address, postalCode: company.postal_code, registrationDate: company.registration_date,
    sni: company.sni, industryName: industries[company.sni] || 'SNI ' + company.sni,
    annualAccounts: company.period_end ? [{
      periodEnd: company.period_end, netRevenue: company.net_revenue, netProfit: company.net_profit,
      profitAfterFinancialItems: company.profit_after_financial_items, totalAssets: company.total_assets,
      equity: company.equity,
    }] : [],
  };
}

async function fullCompanyPage(id, route, published) {
  let company;
  try {
    company = await require('./company').loadDatabaseCompany(id);
  } catch (error) {
    console.error('Orgindex full SEO profile lookup failed:', error.code || error.name);
  }
  let profile = company ?? published;
  if (!profile) return null;
  const archived = published?.annualAccounts?.[0];
  if (company && archived) {
    const accounts = company.annualAccounts;
    const matches = accounts.filter(account => account.periodEnd === archived.periodEnd);
    if (matches.length === 0) profile = { ...company, annualAccounts: [...accounts, archived] };
    if (matches.length === 1) {
      const current = matches[0];
      const combined = { ...current, netRevenue: current.netRevenue ?? archived.netRevenue, netProfit: current.netProfit ?? archived.netProfit };
      profile = { ...company, annualAccounts: accounts.map(account => account === current ? combined : account) };
    }
  }
  try {
    profileTemplate ||= fs.readFileSync(path.join(__dirname, '../foretag.html'), 'utf8');
    const { html } = render(profileTemplate, route, profile, relatedPeers(id), { live: true });
    if (company) return html;
    const note = '<p class="source-note">Visar senast tillgängliga uppgifter. <a href="/foretag.html?orgnr=' +
      id + '" rel="nofollow">Hämta aktuella företagsuppgifter</a>.</p>';
    return html.replace('</main>', () => note + '</main>');
  } catch (error) {
    console.error('Orgindex full SEO profile could not be served:', error.code || error.name);
    return null;
  }
}

module.exports = async (req, res) => {
  function send(status, mime, body, cacheable = false) {
    res.statusCode = status;
    res.setHeader('Content-Type', mime + '; charset=utf-8');
    if (cacheable) res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=86400, stale-while-revalidate=3600');
    else res.setHeader('Cache-Control', 'no-store');
    if (status !== 200) res.setHeader('X-Robots-Tag', 'noindex');
    if (req.method === 'HEAD') return res.end();
    if (status === 200 && mime === 'text/html' && !body.includes('src="/orgindex-analytics.js"')) {
      body = body.replace(/<\/(?:body|html)>/, close => '<script defer src="/orgindex-analytics.js"></script>' + close);
    }
    res.end(body);
  }
  const msg = (code, body) => send(code, 'text/plain', body);
  if (!['GET', 'HEAD'].includes(req.method)) {
    res.setHeader('Allow', 'GET, HEAD');
    return msg(405, 'Metoden stöds inte');
  }
  const id = req.query?.orgnr;
  const part = req.query?.part;
  const ready = req.query?.ready;
  const legacy = req.query?.legacy;
  try {
    if (legacy !== undefined) {
      if (!['1', 'pilot'].includes(legacy) || part !== undefined || ready !== undefined ||
        typeof id !== 'string' || !orgPattern.test(id)) return msg(404, 'Företagssidan hittades inte');
      const directory = legacy === 'pilot' ? 'seo-pilot-pages' : 'seo-company-pages';
      const route = '/bolag/' + id;
      let original;
      try {
        original = fs.readFileSync(path.join(__dirname, '..', directory, id + '.html'), 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') return msg(404, 'Företagssidan hittades inte');
        throw error;
      }
      if (!original.includes('rel="canonical" href="' + host + route + '"')) return msg(404, 'Företagssidan hittades inte');
      const verified = verifiedBatch.page(route);
      const current = verified ?? await fullCompanyPage(id, route, legacyProfile(id, original));
      return send(200, 'text/html', current ?? original, true);
    }
    if (ready !== undefined) {
      if (ready !== '1' || id !== undefined || part !== undefined) return msg(404, 'Företagssidan hittades inte');
      return send(200, 'application/xml', readyProfiles.sitemap(), true);
    }
    if (id === undefined && typeof part === 'string' && /^[1-3]$/.test(part)) {
      const ids = load('sitemap-' + part);
      const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
        ids.map(id => '<url><loc>' + host + base + id + '</loc></url>').join('\n') + '\n</urlset>\n';
      return send(200, 'application/xml', xml, true);
    }
    if (part !== undefined || typeof id !== 'string' || !orgPattern.test(id)) return msg(404, 'Företagssidan hittades inte');
    if (readyProfiles.has(id)) return send(200, 'text/html', readyProfiles.page(id), true);
    const verifiedPage = verifiedBatch.page(base + id);
    if (verifiedPage) return send(200, 'text/html', verifiedPage, true);
    const entries = load(bucket(id));
    if (Object.hasOwn(entries, id)) {
      const upgraded = inPlaceProfiles.page(id);
      const current = upgraded ?? await fullCompanyPage(id, base + id, publishedProfile(id, entries[id]));
      return send(200, 'text/html', current ?? companyPage(id, entries[id]), true);
    }
    // Preserve the established canonical URL for existing static company pages.
    if (isStaticProfile(id)) {
      res.statusCode = 308;
      res.setHeader('Location', host + '/bolag/' + id);
      res.setHeader('Cache-Control', 'public, max-age=300, s-maxage=86400');
      return res.end();
    }
    if (!baseProfiles.validId(id)) return msg(404, 'Företagssidan hittades inte');
    const retained = hasPublished(id);
    const company = await baseProfiles.lookup(id, retained === true);
    if (!company) {
      // No source facts: do not make a thin or guessed 200. Only exact absence with a healthy
      // membership artifact and a nonmember is a permanent 404.
      return retained === false ? msg(404, 'Företagssidan hittades inte')
        : msg(503, 'Sidan kunde inte öppnas just nu');
    }
    const current = await fullCompanyPage(id, base + id, baseProfile(company));
    let html = current ?? baseProfiles.page(id, company, industries);
    if (retained === true && String(company.company_status) === '9') {
      // No assertion of legal activity, liquidation or bankruptcy from this SCB code alone.
      html = html.replace('</main>', () => '<p class="source-note">Registrerade företagsuppgifter visas. Aktuell verksamhetsstatus behöver verifieras.</p></main>');
    }
    return send(200, 'text/html', html, true);
  } catch (error) {
    console.error('Orgindex SEO snapshot could not be served:', error.code || error.name);
    return msg(503, 'Sidan kunde inte öppnas just nu');
  }
};

// Deployment build checks the hard-coded peer flags against the same manifests.
// If an archived/reclassified profile loses its canonical URL, update the group
// rather than deploying a broken canonical link.
module.exports.validateRelatedRoutes = function validateRelatedRoutes(routes) {
  for (const group of relatedGroups) {
    for (const [id, , extra] of group[2]) {
      if ((extra !== 0 && extra !== 1) || routes.get(id) !== (extra === 1 ? base : '/bolag/') + id) {
        throw new Error('Related SEO route no longer published: ' + id);
      }
    }
  }
};

