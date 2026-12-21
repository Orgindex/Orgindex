'use strict';

const { timingSafeEqual } = require('node:crypto');
const { evidence, phone, site, validOrg } = require('../lib/profile-queue-core');
const { extract, read } = require('../lib/profile-queue-source');
const { SELECT_CONTACTBOT_CANDIDATES, SAVE } = require('../lib/profile-queue-sql');
const { V10, connect } = require('../lib/profile-queue-service');
const { findPublishedContactCandidates, readPublishedIds } = require('../lib/profile-queue-published');

const SELECT_ONE = SELECT_CONTACTBOT_CANDIDATES.replace('ct.orgnr > $1', 'ct.orgnr = $1');
const CONTACT_PATH = /(?:kontakt|contact|kundservice|kundtjanst|customer.service|about|om[-_]oss|information|impressum)/i;
const PHONE_BATCH = 4;

function authorized(header, token) {
 if (typeof header !== 'string' || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return false;
 const actual = Buffer.from(header);
 const expected = Buffer.from('Bearer ' + token);
 return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function publicationSource(value, row) {
 const origin = site(row.website_url);
 const source = site(value);
 if (!origin || !source || source.hostname !== origin.hostname || value.length > 500) return null;
 const url = new URL(source.href);
 const known = row.website_origin === 'verified_site' && site(row.website_source_url)?.href === source.href;
 if (source.href === origin.href || known) return source.href;
 if (url.search || url.pathname !== source.href.slice(url.origin.length) || !CONTACT_PATH.test(url.pathname)) return null;
 return url.href;
}

async function verifySuggestion(proposal, row, reader = read) {
 const source = publicationSource(proposal.source, row);
 if (!source) return null;
 const result = extract(await reader(source), row.orgnr, source, row.website_url);
 if (!result || phone(result.phone) !== phone(proposal.phone)) return null;
 return evidence(row, result);
}

function validPosition(query) {
 return typeof query?.cursor === 'string' && /^\d{10}$/.test(query.cursor) &&
  ['preferred', 'other'].includes(query.pass);
}

function validProposal(body) {
 return body && validOrg(body.orgnr) && Boolean(phone(body.phone)) &&
  typeof body.source === 'string' && body.source.length <= 500 && ['preferred', 'other'].includes(body.pass);
}

function statusIds(query) {
 if (typeof query?.check !== 'string' || query.check.length > 1100) return null;
 const ids = [...new Set(query.check.split(','))];
 return ids.length <= 100 && ids.every(validOrg) ? ids : null;
}

async function annualFacts(client, ids) {
 if (!ids.length) return new Map();
 const { rows } = await client.query(`
  SELECT DISTINCT ON (orgnr) orgnr,period_end::text AS "periodEnd",
   net_revenue::text AS "netRevenue",net_profit::text AS "netProfit",source
  FROM orgindex_annual_accounts
  WHERE orgnr=ANY($1::text[]) AND reporting_scope='company' AND currency='SEK'
   AND source='Bolagsverket' AND net_revenue IS NOT NULL AND net_profit IS NOT NULL
  ORDER BY orgnr,period_end DESC,period_start DESC
 `, [ids]);
 return new Map(rows.map(({ orgnr, ...account }) => [orgnr, account]));
}

async function save(client, proof) {
 await client.query('BEGIN');
 try {
  await client.query("SET LOCAL lock_timeout='3s'");
  await client.query('SELECT pg_advisory_xact_lock(728495)');
  const updated = await client.query(SAVE, [
   proof.orgnr, proof.phone, proof.phoneUri, proof.website, proof.source, proof.previousPhone,
   proof.writePhone, proof.writeWebsite, proof.previousOrigin, proof.previousWebsite,
  ]);
  await client.query('COMMIT');
  return updated.rowCount === 1;
 } catch (error) {
  await client.query('ROLLBACK');
  throw error;
 }
}

async function handler(req, res) {
 res.setHeader('Cache-Control', 'no-store');
 if (process.env.VERCEL_ENV !== 'production' || !authorized(req.headers.authorization, process.env.ORGINDEX_CONTACTBOT_TOKEN)) {
  return res.status(401).json({ error: 'unauthorized' });
 }
 if (!['GET', 'POST'].includes(req.method)) {
  res.setHeader('Allow', 'GET, POST');
  return res.status(405).json({ error: 'method_not_allowed' });
 }
 const getting = req.method === 'GET';
 const checking = getting && req.query?.check !== undefined;
 const check = checking ? statusIds(req.query) : null;
 if (getting ? (checking ? !check : !validPosition(req.query)) : !validProposal(req.body)) {
  return res.status(400).json({ error: 'invalid_request' });
 }
 let client;
 try {
  client = await connect(V10);
  const enabled = await client.query('SELECT enabled FROM orgindex_profile_queue_state WHERE job=$1', [V10.job]);
  if (!enabled.rows[0]?.enabled) return res.status(503).json({ error: 'v10_not_running' });
  if (checking) {
   const { rows } = await client.query(
    'SELECT orgnr,status,verified_at AS "verifiedAt" FROM orgindex_profile_queue_journal WHERE orgnr=ANY($1::text[])', [check]);
   return res.status(200).json({ statuses: rows });
  }
  const ids = await readPublishedIds();
  if (getting) {
   const { cursor, pass } = req.query;
   const result = await findPublishedContactCandidates(ids, { cursor, pass }, async (after, preferred, limit) =>
    (await client.query(SELECT_CONTACTBOT_CANDIDATES, [after, preferred, limit])).rows, PHONE_BATCH);
   const accounts = await annualFacts(client, result.rows.map(row => row.orgnr));
   return res.status(200).json({
    companies: result.rows.map(row => ({
     orgnr: row.orgnr, name: row.name, website: row.website_url, expectedPhone: row.phone, pass,
     websiteSource: row.website_origin === 'verified_site' ? row.website_source_url : null,
     annualAccount: accounts.get(row.orgnr) ?? null,
    })),
    next: result.next,
    swept: result.exhausted && pass === 'other',
   });
  }
  const proposal = req.body;
  const eligible = await findPublishedContactCandidates(ids, { cursor: proposal.orgnr, pass: proposal.pass },
   async (_, preferred) => (await client.query(SELECT_ONE, [proposal.orgnr, preferred, 1])).rows, 1);
  const row = eligible.rows[0];
  if (!row) return res.status(200).json({ state: 'not_eligible' });
  let proof;
  try {
   proof = await verifySuggestion(proposal, row);
  } catch {
   return res.status(200).json({ state: 'source_unavailable' });
  }
  if (!proof) return res.status(200).json({ state: 'not_verified' });
  const saved = await save(client, proof);
  return res.status(200).json({ state: saved ? 'queued_for_public_verification' : 'unchanged' });
 } catch {
  return res.status(503).json({ error: 'temporarily_unavailable' });
 } finally {
  if (client) await client.end().catch(() => {});
 }
}

module.exports = handler;
module.exports.authorized = authorized;
module.exports.publicationSource = publicationSource;
module.exports.verifySuggestion = verifySuggestion;
