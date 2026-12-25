'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {
 basis, getRelated, groupSize, indexPath, isUsefulIndustry, moreLabel, normalizeCity, shardFor,
} = require('../related-companies');
const { industries } = require('../data/sni-2025.json');
const { relatedCompanyItem, readPublishedRoutes } = require('../lib/seo-profile-links');
const { validateRelatedRoutes } = require('../api/company-seo-extra');
const baseProfiles = require('../lib/base-profile-seo');
const verifiedBatch = require('../lib/verified-profile-batch.cjs');
const verifiedLinks = require('../lib/published-profile-pilot-links.cjs');
const { writePublishedIds } = require('../lib/profile-queue-published');
const { writeMembership } = require('../lib/seo-published-membership.cjs');

const root = path.join(__dirname, '..');
const staticFiles = [
 'index.html', 'foretag.html', 'related-companies.js', 'orgindex-analytics.js', 'favicon.ico', 'favicon.svg', 'robots.txt', 'sitemap.xml',
 'sitemap-bolag.xml', 'sitemap-bolag-extra.xml',
];
const seoFolders = ['seo-pilot-pages', 'seo-company-pages'];
const allowedCodes = Object.keys(industries).filter(code => /^\d{5}$/.test(code) && code !== '00000' &&
 isUsefulIndustry(industries[code]));
const allowed = new Set(allowedCodes);
const targetPublishedProfiles = 700000;
const maxRows = 350_000;
const maxShardBytes = 256 * 1024;
const maxIndexBytes = 32 * 1024 * 1024;

// One pass over SCB details. Rank within an exact SNI and post town, not per viewing company.
// Prefer companies with a published canonical page, and omit companies SCB marks as non-operating (9).
// Names are joined after shortlisting; annual accounts and contact tables are not queried.
const groupSql = `
 WITH preferred AS (
  SELECT DISTINCT orgnr FROM unnest($1::text[]) AS ids(orgnr)
 ), eligible AS (
  SELECT d.orgnr, replace(btrim(d.sni), '.', '') AS code,
         lower(regexp_replace(btrim(normalize(d.city, NFC)), ' +', ' ', 'g')) AS city,
         (p.orgnr IS NOT NULL) AS canonical
  FROM orgindex_company_details d LEFT JOIN preferred p USING (orgnr)
  WHERE replace(btrim(d.sni), '.', '') = ANY($2::text[])
    AND d.city IS NOT NULL AND char_length(btrim(d.city)) BETWEEN 1 AND 60
    AND d.company_status IS DISTINCT FROM 9
    AND d.orgnr ~ '^[0-9]{2}[2-9][0-9]{7}$'
 ), shortlist AS (
  SELECT *, row_number() OVER (PARTITION BY code, city ORDER BY canonical DESC, orgnr) AS rank
  FROM eligible
 )
 SELECT s.orgnr, s.code, s.city, s.canonical, left(btrim(c.name), 300) AS name
 FROM shortlist s JOIN orgindex_companies c USING (orgnr)
 WHERE s.rank <= $3
 ORDER BY s.code, s.city, s.rank
 LIMIT $4
`;

async function readSnapshot(client, published, preferred = published) {
 await client.query('BEGIN READ ONLY');
 try {
  await client.query("SET LOCAL statement_timeout = '35s'");
  await client.query("SET LOCAL idle_in_transaction_session_timeout = '45s'");
  await client.query("SET LOCAL work_mem = '12MB'");
  const candidates = await client.query(groupSql, [preferred, allowedCodes, groupSize, maxRows + 1]);
  if (candidates.rows.length === 0 || candidates.rows.length > maxRows) throw new Error('Invalid snapshot size');
  const profiles = await client.query(`
   SELECT orgnr, replace(btrim(sni), '.', '') AS code, btrim(city) AS city
   FROM orgindex_company_details WHERE orgnr = ANY($1::text[])
  `, [published]);
  await client.query('COMMIT');
  return { candidates: candidates.rows, profiles: profiles.rows };
 } catch (error) {
  await client.query('ROLLBACK').catch(() => {});
  throw error;
 }
}

function buildGroups(rows, routes) {
 const groups = Object.create(null);
 for (const { code, city, orgnr, name, canonical } of rows) {
  const place = normalizeCity(city);
  if (!allowed.has(code) || !/^[\p{L}\p{M}][\p{L}\p{M} .'-]{0,59}$/u.test(place) ||
      !/^\d{2}[2-9]\d{7}$/.test(orgnr) || typeof name !== 'string' || !name.trim()) continue;
  const key = code + '|' + place;
  const group = groups[key] ||= [];
  if (group.length < groupSize && !group.some(([id]) => id === orgnr)) {
   const route = routes?.get(orgnr);
   const family = route === '/bolag/foretag/' + orgnr ? 2
    : route === '/bolag/' + orgnr || (!routes && canonical) ? 1 : 0;
   group.push(family ? [orgnr, name, family] : [orgnr, name]);
  }
 }
 return groups;
}

const html = value => String(value).replace(/[&<>"']/g, char =>
 ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[char]);

function enrichSeoPage(source, profile, groups, routes) {
 const related = getRelated({
  orgnr: profile.orgnr, sni: profile.code, industryName: industries[profile.code],
 }, profile.city.toLocaleLowerCase('sv-SE').replace(/(^|[ -])\p{L}/gu, part => part.toLocaleUpperCase('sv-SE')), groups);
 if (!related?.peers.length || !source.includes('</main>')) return source;
 // This is plain HTML. Search engines do not need to fetch JavaScript to see the links.
 const list = related.peers.map(peer => relatedCompanyItem(peer.id, peer.name, routes.get(peer.id))).join('');
 const block = `<section aria-labelledby="related-companies-title"><h2 id="related-companies-title">Liknande företag i ${html(related.city)}</h2><p>${html(basis(related))}</p><ul>${list}</ul><p><a rel="nofollow" href="${html(related.href)}">${html(moreLabel(related.peers))}</a></p></section>`;
 return source.replace('</main>', () => block + '</main>');
}

async function copySite(source, output) {
 await fs.mkdir(output, { recursive: true });
 for (const name of [...staticFiles, ...seoFolders]) await fs.cp(path.join(source, name), path.join(output, name), { recursive: true });
 const pages = new Map();
 for (const folder of seoFolders) {
  for (const name of await fs.readdir(path.join(output, folder))) {
   if (!/^\d{2}[2-9]\d{7}\.html$/.test(name)) continue;
   const orgnr = name.slice(0, 10);
   const copies = pages.get(orgnr) || [];
   copies.push(path.join(output, folder, name));
   pages.set(orgnr, copies);
  }
 }
 return pages;
}

async function writeSnapshot(output, pages, snapshot, routes) {
 const groups = buildGroups(snapshot.candidates, routes);
 const count = Object.keys(groups).length;
 if (!count) throw new Error('No eligible groups');
 const shards = Array.from({length: 256}, () => Object.create(null));
 for (const [key, peers] of Object.entries(groups)) shards[parseInt(shardFor(key), 16)][key] = peers;
 const bodies = shards.map(groups => JSON.stringify({ version: 1, groups }));
 const sizes = bodies.map(body => Buffer.byteLength(body));
 if (Math.max(...sizes) > maxShardBytes || sizes.reduce((a,b) => a+b, 0) > maxIndexBytes) {
  throw new Error('Snapshot exceeds static size budget');
 }
 const dir = path.join(output, indexPath);
 await fs.mkdir(dir, {recursive:true});
 // Bounded writes, no staging data or secrets included in the output.
 for (const [i, body] of bodies.entries()) {
  await fs.writeFile(path.join(dir, i.toString(16).padStart(2, '0') + '.json'), body);
 }
 let enriched = 0;
 for (const profile of snapshot.profiles) {
  if (typeof profile.city !== 'string') continue;
  for (const file of pages.get(profile.orgnr) || []) {
   const original = await fs.readFile(file, 'utf8');
   const updated = enrichSeoPage(original, profile, groups, routes);
   if (original !== updated) {
    await fs.writeFile(file, updated);
    enriched++;
   }
  }
 }
 const publishedProfiles = pages.size;
 const profilesWithScb = new Set(snapshot.profiles.filter(p => typeof p.city === 'string').map(p => p.orgnr)).size;
 const coverage = { publishedProfiles, profilesWithScb, enrichedFiles: enriched };
 console.log('Related companies coverage ' + JSON.stringify(coverage));
 return { groups: count, enriched, publishedProfiles, profilesWithScb, bytes: sizes.reduce((a,b) => a+b, 0), largestShard: Math.max(...sizes) };
}

// Release #36 had 8,227 enriched files. Require 95% of that known-good coverage.
// Adjust on purpose when the older directory is replaced, not on transient outages.
const minProductionEnriched = Math.ceil(8_227 * 0.95);

async function main() {
 const requireSnapshot = process.env.VERCEL_ENV === 'production' ||
  process.env.REQUIRE_RELATED_SNAPSHOT === '1';
 const output = path.join(root, 'public');
 // Vercel publishes this directory only when the build exits successfully.
 const pages = await copySite(root, output);
 const routes = await readPublishedRoutes(root, pages);
 validateRelatedRoutes(routes);
 verifiedLinks.validatePublished(routes);
 if (!process.env.DATABASE_URL) {
  if (requireSnapshot) throw new Error('Production related-company snapshot requires DATABASE_URL');
  console.warn('Related companies: DATABASE_URL not configured; previewing base pages only.');
  return;
 }
 const { Client } = require('pg');
 const client = new Client({connectionString:process.env.DATABASE_URL,connectionTimeoutMillis:8000});
 let snapshot, baseIds;
 try {
  const previous = await baseProfiles.readPublicationSeed();
  await client.connect();
  await client.query('BEGIN READ ONLY');
  try {
   await client.query("SET LOCAL statement_timeout = '35s'");
   baseIds = await baseProfiles.selectIds(client, routes, Math.max(0, targetPublishedProfiles - routes.size), previous);
   await client.query('COMMIT');
  } catch (error) {
   await client.query('ROLLBACK').catch(() => {});
   throw error;
  }
  verifiedBatch.requireMembership(routes, baseIds);
  for (const id of baseIds) routes.set(id, '/bolag/foretag/' + id);
  snapshot = await readSnapshot(client, [...pages.keys()], [...routes.keys()]);
 } catch (error) {
  if (requireSnapshot) throw new Error('Required related-company snapshot unavailable (' + (error.code || error.name) + ')');
  console.warn('Related companies: snapshot unavailable (' + (error.code || error.name) + '); previewing base pages only.');
  return;
 } finally {
  await client.end().catch(() => {});
 }
 const baseStats = await baseProfiles.writeSitemaps(output, baseIds);
 const publishedIds = [...routes.keys()];
 await writePublishedIds(publishedIds);
 const retained = writeMembership(publishedIds, baseProfiles.validId, path.join(root, 'lib', 'seo-published-membership.bin'));
 console.log('SEO retained membership ' + JSON.stringify(retained));
 console.log('Base profile sitemap coverage ' + JSON.stringify(baseStats));
 console.log('Published company URLs: ' + routes.size);
 const stats = await writeSnapshot(output, pages, snapshot, routes);
 await fs.cp(path.join(output, indexPath), path.join(root, 'lib', 'related-company-index'), { recursive: true });
 if (requireSnapshot && stats.enriched < minProductionEnriched) {
  throw new Error(`Related-company coverage below release floor: ${stats.enriched} < ${minProductionEnriched}`);
 }
 const fullLegacy = await verifiedBatch.writeLegacy(output);
 console.log('Verified full legacy profiles in this presentation batch: ' + fullLegacy);
 console.log('Related companies snapshot ' + JSON.stringify(stats));
}

if (require.main === module) main().catch(error => {
 console.error('Related companies build failed: ' + (error.code || error.message));
 process.exitCode = 1;
});
module.exports = { buildGroups, copySite, enrichSeoPage, groupSql, readSnapshot, writeSnapshot };

