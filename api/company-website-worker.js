const { QueueClient } = require('@vercel/queue');
const { Client } = require('pg');
const { isIP } = require('node:net');
const { publicHttpUrl } = require('../lib/company-contacts');

const queue = new QueueClient();
const topic = 'orgindex-swedish-company-websites';
const refreshDelaySeconds = 300;
const source = 'https://query.wikidata.org/sparql';
const query = 'SELECT ?item ?orgnr ?website WHERE { ?item wdt:P6460 ?orgnr; wdt:P856 ?website. FILTER(isIRI(?website)) }';

function candidates(bindings) {
  const byOrg = new Map();
  for (const row of bindings) {
    const orgnr = row.orgnr?.value?.replace(/-/g, '');
    const item = row.item?.value?.match(/^https?:\/\/www\.wikidata\.org\/entity\/(Q\d+)$/)?.[1];
    const website = publicHttpUrl(row.website?.value);
    if (!/^\d{10}$/.test(orgnr) || !item || !website || isIP(new URL(website).hostname)) continue;
    const match = { orgnr, website, item };
    const previous = byOrg.get(orgnr);
    if (!byOrg.has(orgnr)) byOrg.set(orgnr, match);
    else if (previous?.website !== website || previous?.item !== item) byOrg.set(orgnr, null);
  }
  return [...byOrg.values()].filter(Boolean);
}

const upsert = `
  INSERT INTO orgindex_company_contacts AS existing
    (orgnr, website_url, website_source_name, website_source_url, website_verified_at, website_origin, updated_at)
  SELECT company.orgnr, entry.website, 'Wikidata', 'https://www.wikidata.org/wiki/' || entry.item,
    now(), 'registry', now()
  FROM jsonb_to_recordset($1::jsonb) AS entry(orgnr text, website text, item text)
  JOIN orgindex_companies company USING (orgnr)
  WHERE EXISTS (
    SELECT 1 FROM orgindex_bv_bulk_records registry
    WHERE registry.orgnr = company.orgnr AND registry.source_record->>'registreringsland' = 'SE-LAND'
  )
  ON CONFLICT (orgnr) DO UPDATE SET
    website_url = excluded.website_url, website_source_name = excluded.website_source_name,
    website_source_url = excluded.website_source_url, website_verified_at = excluded.website_verified_at,
    website_origin = excluded.website_origin, updated_at = excluded.updated_at
  WHERE existing.website_url IS NULL
`;

async function refresh({ day }, metadata) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Invalid refresh date');
  const params = new URLSearchParams({ query, format: 'json' });
  const response = await fetch(source + '?' + params, {
    headers: { 'User-Agent': 'Orgindex/1.0 (https://orgindex.se)' },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error('Wikidata request failed: ' + response.status);
  const entries = candidates((await response.json()).results.bindings);
  const client = new Client({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000, statement_timeout: 20000 });
  try {
    await client.connect();
    const saved = await client.query(upsert, [JSON.stringify(entries)]);
    console.info(JSON.stringify({ source: 'Wikidata', candidates: entries.length, published: saved.rowCount }));
  } finally {
    await client.end();
  }
  await queue.send(topic, { day: new Date().toISOString().slice(0, 10) }, {
    idempotencyKey: 'next:' + metadata.messageId,
    delaySeconds: refreshDelaySeconds,
    retentionSeconds: 172800,
  });
  console.info(JSON.stringify({ source: 'Wikidata', nextCheckSeconds: refreshDelaySeconds }));
}

module.exports = queue.handleNodeCallback(refresh);
module.exports.candidates = candidates;
