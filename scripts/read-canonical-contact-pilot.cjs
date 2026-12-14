'use strict';

const {createHash} = require('node:crypto');
const {contactInfoFromRow} = require('../lib/company-contacts');
const {publishedContact} = require('./refresh-canonical-pilot.cjs');
const ids = Object.freeze(['5568257850', '5593776528']);
const allowed = new Set(ids);
const day = 864e5;
const previewBranchFingerprint = '6ccc3aaabae6cc79c31b980938fa92a3ff1fbce457623eeb9b7bb539f142ced3';

// Preview-only preflight. There is no fallback to packaged or cached contact data.
const contactQuery = `
  SELECT orgnr, phone, phone_uri, phone_source_name, phone_source_url,
    phone_verified_at, phone_origin, phone_marketing_block_type, website_url,
    website_source_name, website_source_url, website_verified_at, website_origin, scb_checked_at
  FROM public.orgindex_company_contacts
  WHERE orgnr = ANY($1::text[])
  LIMIT 3`;

function evidence(row, now) {
  const orgnr = row.orgnr;
  if (!allowed.has(orgnr)) throw Error('Unexpected organization');
  const contact = contactInfoFromRow(orgnr, {
    ...row, phone: row.phone_marketing_block_type === 1 ? row.phone : null,
  });
  // Reuse dated field eligibility, but never mix bundled addresses or contact values into this snapshot.
  const record = publishedContact({orgnr, name: 'Företag', annualAccounts: [], contactInfo: {
    phone: contact.phone, phoneUrl: contact.phoneUrl, website: contact.website, sources: contact.sources,
  }}, orgnr, now, {});
  return {...record, publicationCheck: 'neon-read-only-contact-v1'};
}

async function readCanonicalContacts(client, now = Date.now(), expectedBranch = null) {
  await client.query('BEGIN READ ONLY');
  try {
    await client.query("SET LOCAL statement_timeout = '4s'");
    if (expectedBranch !== null) {
      const identity = await client.query("SELECT current_setting('neon.branch_id', true) AS branch");
      if (identity.rows?.length !== 1 || typeof identity.rows[0].branch !== 'string' ||
          createHash('sha256').update(identity.rows[0].branch).digest('hex') !== expectedBranch) throw Error('Preview database identity mismatch');
    }
    const {rows} = await client.query(contactQuery, [ids]);
    if (!Array.isArray(rows) || rows.length > ids.length) throw Error('Unexpected contact snapshot size');
    const profiles = {};
    for (const row of rows) {
      if (!row || Object.hasOwn(profiles, row.orgnr)) throw Error('Repeated contact row');
      profiles[row.orgnr] = evidence(row, now);
    }
    await client.query('COMMIT');
    return {version: 3, observedAt: new Date(now).toISOString(),
      contactExpiresAt: new Date(now + day / 4).toISOString(), profiles};
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}
async function refreshPreviewContacts(env, makeClient, now = Date.now(), expectedBranch = previewBranchFingerprint) {
  if (env.VERCEL_ENV !== 'preview') return null;
  if (!env.DATABASE_URL) return null;
  const client = makeClient({connectionString:env.DATABASE_URL, connectionTimeoutMillis:4000, query_timeout:5000});
  try {
    await client.connect();
    return await readCanonicalContacts(client, now, expectedBranch);
  } finally {
    await client.end().catch(() => {});
  }
}
module.exports = {readCanonicalContacts, refreshPreviewContacts};
