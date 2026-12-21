'use strict';

const { complete, phone, site } = require('./profile-queue-core');

const origin = 'https://www.orgindex.se';
const format = new Intl.NumberFormat('sv-SE');
const entities = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" };

function contactHref(html, field) {
 const expression = new RegExp(`<dd\\b[^>]*\\bid="company-contact-${field}"[^>]*>\\s*<a\\s+href="([^"]+)"`, 'i');
 return html.match(expression)?.[1].replace(/&(amp|lt|gt|quot|#39);/g, (_, key) => entities[key]);
}

function matchesPublicProfile(html, url, profile, expected) {
 if (typeof html !== 'string' || !complete(profile, expected)) return false;
 const canonical = html.match(/<link\s+rel="canonical"\s+href="([^"]+)"\s*\/?\s*>/i)?.[1];
 if (canonical !== url || /<meta\s+name="robots"\s+content="[^"]*\bnoindex\b/i.test(html)) return false;
 const phoneHref = contactHref(html, 'phone');
 const websiteHref = contactHref(html, 'website');
 if (!phoneHref?.startsWith('tel:') || phone(phoneHref.slice(4)) !== phone(expected.phone) ||
     site(websiteHref)?.href !== site(expected.website)?.href) return false;

 const table = html.match(/<div\b[^>]*\bdata-company-account-history\b[^>]*>[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/i)?.[1];
 if (!table) return false;
 const rows = new Set([...table.matchAll(/<tr><th scope="row">(\d{4}-\d{2}-\d{2})<\/th><td>([^<]+)<\/td><td>([^<]+)<\/td>/g)]
  .map(([, end, revenue, profit]) => [end, revenue, profit].join('\0')));
 const valid = value => value !== null && value !== undefined && String(value).trim() !== '' && Number.isFinite(Number(value));
 const accounts = profile.annualAccounts.filter(account => /^\d{4}-\d{2}-\d{2}$/.test(account.periodEnd));
 const lastYear = Math.max(...accounts.map(account => Number(account.periodEnd.slice(0, 4))));
 return accounts.some(({ periodEnd, netRevenue, netProfit }) =>
  Number(periodEnd.slice(0, 4)) >= lastYear - 9 && valid(netRevenue) && valid(netProfit) &&
  rows.has([periodEnd, format.format(netRevenue), format.format(netProfit)].join('\0')));
}

async function verifyPublicPage(profile, expected, fetcher = fetch) {
 if (!complete(profile, expected)) return false;
 const dynamic = origin + '/bolag/foretag/' + expected.orgnr;
 const legacy = origin + '/bolag/' + expected.orgnr;
 const options = { headers: { Accept: 'text/html' }, redirect: 'manual', signal: AbortSignal.timeout(6000) };
 let response = await fetcher(dynamic, options);
 let url = dynamic;
 if (response.status === 404 || ([301, 302, 307, 308].includes(response.status) &&
    [legacy, '/bolag/' + expected.orgnr].includes(response.headers.get('location')))) {
  await response.body?.cancel();
  url = legacy;
  response = await fetcher(legacy, options);
 }
 if (!response.ok || !response.headers.get('content-type')?.toLowerCase().startsWith('text/html') ||
     /\bnoindex\b/i.test(response.headers.get('x-robots-tag') ?? '')) {
  await response.body?.cancel();
  return false;
 }
 return matchesPublicProfile(await response.text(), url, profile, expected);
}

module.exports = { matchesPublicProfile, verifyPublicPage };
