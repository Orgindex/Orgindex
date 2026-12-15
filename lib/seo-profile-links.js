'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const zlib = require('node:zlib');
const { validate: validateReadyProfile } = require('./ready-profile-snapshot');
const orgPattern = /^\d{2}[2-9]\d{7}$/;
const escapeHtml = value => String(value).replace(/[&<>"']/g, char =>
 ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[char]);

// Same visible links for every visitor. The company name still opens the
// existing full profile; only a published canonical page gets a second link.
function relatedCompanyItem(id, name, canonicalPath) {
 if (typeof id !== 'string' || !orgPattern.test(id) ||
     typeof name !== 'string' || !name.trim()) return '';
 const canonical = canonicalPath === '/bolag/' + id ||
  canonicalPath === '/bolag/foretag/' + id ? canonicalPath : null;
 const full = '/foretag.html?orgnr=' + id;
 return '<li><a href="' + full + '"' + (canonical ? ' rel="nofollow"' : '') + '>' +
  escapeHtml(name) + '</a>' + (canonical ?
   ' · <a href="' + canonical + '" aria-label="' +
   escapeHtml('Bokslut och grunduppgifter – ' + name) + '">Bokslut och grunduppgifter</a>' : '') + '</li>';
}

// Read the assets already used by the sitemap routes, with no SQL.
// The static manifest must match actual copied files; extra IDs come from
// the exact compressed arrays served by company-seo-extra.js.
async function readPublishedRoutes(root, staticPages) {
 const routes = new Map();
 const xml = await fs.readFile(path.join(root, 'sitemap-bolag.xml'), 'utf8');
 const locs = Array.from(xml.matchAll(/<loc>(.*?)<\/loc>/gs), m => m[1]);
 if (!locs.length || locs.length > 50000) throw new Error('Invalid static sitemap size');
 function add(id, route) {
  if (!orgPattern.test(id) || routes.has(id)) throw new Error('Invalid or overlapping SEO sitemap ID: ' + id);
  routes.set(id, route);
 }
 for (const loc of locs) {
  const match = /^https:\/\/www\.orgindex\.se\/bolag\/(\d{10})$/.exec(loc);
  if (!match || !staticPages.has(match[1])) throw new Error('Static sitemap contains an unpublished URL: ' + loc);
  add(match[1], '/bolag/' + match[1]);
 }
 const index = await fs.readFile(path.join(root, 'sitemap-bolag-extra.xml'), 'utf8');
 const parts = Array.from(index.matchAll(/<loc>https:\/\/www\.orgindex\.se\/sitemap-bolag-extra-([1-9]\d*)\.xml<\/loc>/g), m => m[1]);
 if (!parts.length || parts.length !== Array.from(index.matchAll(/<loc>/g)).length ||
     new Set(parts).size !== parts.length) throw new Error('Invalid extra sitemap index');
 for (const part of parts) {
  const encoded = await fs.readFile(path.join(root, 'lib/orgindex-seo-extra-data', 'sitemap-' + part + '.b64'), 'utf8');
  const ids = JSON.parse(zlib.gunzipSync(Buffer.from(encoded, 'base64')).toString('utf8'));
  if (!Array.isArray(ids) || !ids.length || ids.length > 50000) throw new Error('Invalid extra sitemap size');
  for (const id of ids) {
   if (typeof id !== 'string') throw new Error('Invalid extra sitemap ID');
   add(id, '/bolag/foretag/' + id);
  }
 }
 // The reviewed, source-backed profiles share the existing public route.
 // The snapshot module serves a sitemap of exactly these keys.
 const ready = JSON.parse(await fs.readFile(path.join(root, 'lib/orgindex-ready-profiles.json'), 'utf8'));
 if (!Object.keys(ready).length || Object.keys(ready).length > 50000) throw new Error('Invalid ready sitemap size');
 for (const [id, profile] of Object.entries(ready)) {
  validateReadyProfile(profile, id);
  add(id, '/bolag/foretag/' + id);
 }
 return routes;
}
module.exports = { relatedCompanyItem, readPublishedRoutes };
