'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const host = 'https://www.orgindex.se';
const base = '/bolag/foretag/';
const batchSize = 400000;
const partSize = 25000;
const pattern = /^5[0-9][2-9][0-9]{7}$/;
const moneyFormat = new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 20 });
const isoDate = /^\d{4}-\d{2}-\d{2}$/;
const escapeHtml = s => String(s).replace(/[&<>"']/g, c => ({
 '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
})[c]);
function validId(id) {
 return typeof id === 'string' && pattern.test(id) &&
 [...id].reduce((sum, digit, i) => {
  const x = Number(digit) * (i % 2 ? 1 : 2);
  return sum + Math.floor(x / 10) + x % 10;
 }, 0) % 10 === 0;
}
const eligibility = `
 c.source = 'SCB'
 AND c.orgnr ~ '^5[0-9][2-9][0-9]{7}$'
 AND nullif(btrim(c.name), '') IS NOT NULL
 AND nullif(btrim(d.city), '') IS NOT NULL
 AND replace(btrim(d.sni), '.', '') ~ '^[0-9]{5}$'
 AND replace(btrim(d.sni), '.', '') <> '00000'
 AND d.company_status IS DISTINCT FROM 9
`;
const eligibleSql = `
 WITH published AS (SELECT unnest($1::text[]) AS orgnr)
 SELECT c.orgnr
 FROM orgindex_companies c
 JOIN orgindex_company_details d USING(orgnr)
 LEFT JOIN published p USING(orgnr)
 WHERE p.orgnr IS NULL AND ${eligibility}
 ORDER BY c.orgnr
 LIMIT $2
`;
const lookupSql = `
 SELECT c.orgnr, c.name, d.city, d.address, d.postal_code, d.registration_date::text AS registration_date,
        replace(btrim(d.sni), '.', '') AS sni,
        accounts.period_end::text AS period_end, accounts.net_revenue::text AS net_revenue,
        accounts.profit_after_financial_items::text AS profit_after_financial_items,
        accounts.net_profit::text AS net_profit, accounts.total_assets::text AS total_assets,
        accounts.equity::text AS equity
 FROM orgindex_companies c JOIN orgindex_company_details d USING(orgnr)
 LEFT JOIN LATERAL (
   SELECT period_end, net_revenue, profit_after_financial_items, net_profit, total_assets, equity
   FROM orgindex_annual_accounts
   WHERE orgnr = c.orgnr AND reporting_scope = 'company' AND currency = 'SEK'
     AND (net_revenue IS NOT NULL OR profit_after_financial_items IS NOT NULL OR net_profit IS NOT NULL
          OR total_assets IS NOT NULL OR equity IS NOT NULL)
   ORDER BY period_end DESC, period_start DESC
   LIMIT 1
 ) accounts ON true
 WHERE c.orgnr = $1 AND ${eligibility}
 LIMIT 1
`;
async function selectIds(client, published, target = batchSize) {
 if (!Number.isInteger(target) || target < 1 || target > batchSize) throw new Error('Invalid base sitemap target');
 const { rows } = await client.query(eligibleSql, [[...published.keys()], Math.ceil(target * 1.2)]);
 const ids = [], seen = new Set(published.keys());
 for (const { orgnr } of rows) {
  if (!validId(orgnr) || seen.has(orgnr)) continue;
  seen.add(orgnr); ids.push(orgnr);
  if (ids.length === target) break;
 }
 if (ids.length !== target) throw new Error('Not enough eligible unique SCB companies for base sitemap: ' + ids.length);
 return ids;
}
function sitemapPart(ids) {
 return '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
  ids.map(id => '<url><loc>' + host + base + id + '</loc></url>').join('\n') + '\n</urlset>\n';
}
async function writeSitemaps(output, ids) {
 if (new Set(ids).size !== ids.length || !ids.every(validId)) throw new Error('Invalid base sitemap IDs');
 const parts = [];
 for (let i = 0; i < ids.length; i += partSize) {
  const filename = 'sitemap-bolag-base-' + (i / partSize + 1) + '.xml';
  await fs.writeFile(path.join(output, filename), sitemapPart(ids.slice(i, i + partSize)));
  parts.push(filename);
 }
 await fs.writeFile(path.join(output, 'sitemap-bolag-base.xml'),
  '<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
  parts.map(p => '<sitemap><loc>' + host + '/' + p + '</loc></sitemap>').join('\n') + '\n</sitemapindex>\n');
 return { profiles: ids.length, parts: parts.length };
}
let pool;
async function lookup(id) {
 if (!validId(id)) return null;
 const { Pool } = require('pg');
 pool ||= new Pool({ connectionString: process.env.DATABASE_URL, max: 2,
   connectionTimeoutMillis: 5000, idleTimeoutMillis: 10000, statement_timeout: 8000 });
 const { rows } = await pool.query(lookupSql, [id]);
 return rows[0] || null;
}
function financialSummary(company) {
 if (!isoDate.test(company.period_end ?? '')) return '';
 const facts = [
  ['Nettoomsättning', company.net_revenue],
  ['Resultat efter finansnetto', company.profit_after_financial_items],
  ['Årets resultat', company.net_profit],
  ['Summa tillgångar', company.total_assets],
  ['Eget kapital', company.equity],
 ].filter(([, value]) => /^-?\d+(?:\.\d+)?$/.test(value ?? ''));
 if (!facts.length) return '';
 const fields = facts.map(([label, amount]) => '<dt>' + label + '</dt><dd>' + moneyFormat.format(amount) + ' kr</dd>').join('');
 const date = company.period_end;
 return '<h2>Senaste tillgängliga bokslut</h2><p>Räkenskapsperioden slutade <time datetime="' + date + '">' + date + '</time>.</p>' +
  '<dl>' + fields + '</dl><p>Källa: Bolagsverket. Beloppen avser bolaget och anges i svenska kronor.</p>';
}
function page(id, company, industries) {
 if (!validId(id) || company.orgnr !== id) throw new Error('Invalid base company');
 const name = escapeHtml(company.name), city = escapeHtml(company.city);
 const code = escapeHtml(company.sni);
 const industry = escapeHtml(industries[company.sni] || 'SNI ' + company.sni);
 const address = company.address?.trim();
 const postal = address ? '<dt>Postadress</dt><dd>' + escapeHtml([address, [company.postal_code, company.city].filter(Boolean).join(' ')].join(', ')) + '</dd>' : '';
 const registration = isoDate.test(company.registration_date ?? '')
  ? '<dt>Registrerat</dt><dd><time datetime="' + company.registration_date + '">' + company.registration_date.slice(0, 4) + '</time></dd>'
  : '';
 const financial = financialSummary(company);
 const title = name + ' – organisationsnummer och företagsuppgifter | Orgindex';
 const description = escapeHtml(company.name + ' i ' + company.city + ': organisationsnummer, registrerad bransch' + (financial ? ' och senaste tillgängliga bokslut.' : '.'));
 return '<!doctype html><html lang="sv"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>' + title + '</title><meta name="description" content="' + description + '">' +
  '<meta name="robots" content="index,follow"><link rel="canonical" href="' + host + base + id + '">' +
  '<link rel="icon" href="/favicon.svg" type="image/svg+xml"></head><body><main><p><a href="/">Orgindex</a></p>' +
  '<h1>' + name + '</h1><dl><dt>Organisationsnummer</dt><dd>' + id.slice(0,6) + '-' + id.slice(6) +
  '</dd><dt>Ort</dt><dd>' + city + '</dd><dt>Registrerad bransch</dt><dd>' + industry + ' (' + code + ')</dd>' + postal + registration + '</dl>' +
  '<p>Källa: SCB. Uppgifter kan kompletteras när nya verifierade uppgifter finns.</p>' +
  financial +
  '<p><a href="/foretag.html?orgnr=' + id + '">Se full företagsprofil och tillgängliga bokslut</a></p></main></body></html>';
}
module.exports = { batchSize, validId, selectIds, writeSitemaps, lookup, page, eligibleSql, lookupSql, sitemapPart };
