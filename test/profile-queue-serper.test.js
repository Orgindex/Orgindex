const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const test = require('node:test');
const { evidence } = require('../lib/profile-queue-core');
const { resolveWithDiscovery, searchSerper } = require('../lib/profile-queue-discovery');
const { PROD, processStep } = require('../lib/profile-queue-service');
const { extract, resolveKnown } = require('../lib/profile-queue-source');
const { SAVE, SELECT_PUBLISHED } = require('../lib/profile-queue-sql');

const row = {
  orgnr: '5560160680',
  name: 'Exempelbolaget AB',
  city: 'Västerås',
  website_url: null,
  phone: null,
  phone_marketing_block_type: 1,
};
const website = 'https://exempelbolaget.se/';
const html = '<p>Organisationsnummer: 556016-0680</p><a href="tel:031123456">Växel</a>';
const verified = extract(html, row.orgnr, website, website);

test('Serper queries Swedish results and filters duplicate and directory domains', async () => {
  const found = await searchSerper(row, async (endpoint, request) => {
    assert.equal(endpoint, 'https://google.serper.dev/search');
    assert.equal(request.method, 'POST');
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers['X-API-KEY'], 'test-key');
    assert.deepEqual(JSON.parse(request.body), {
      q: '"Exempelbolaget AB" ("556016-0680" OR "5560160680" OR "Västerås")',
      gl: 'se', hl: 'sv', num: 6,
    });
    return Response.json({ organic: [
      { link: 'https://www.allabolag.se/organisation' },
      { link: 'http://example.org/' },
      { link: website },
      { link: 'https://www.exempelbolaget.se/kontakt' },
      { link: 'https://ettannatbolag.se/' },
    ] });
  }, 'test-key');
  assert.deepEqual(found, [website, 'https://ettannatbolag.se/']);
});

test('Serper only supplies candidates and requires first-party verification', async () => {
  assert.ok(verified);
  const found = await resolveWithDiscovery(row, new Map(), candidate =>
    resolveKnown(candidate, async url => url.startsWith(website) ? html : ''),
  async () => ['https://ettannatbolag.se/', website]);
  assert.equal(evidence(row, found).website, website);
  const rejected = await resolveWithDiscovery(row, new Map(), async () =>
    ({ ...verified, orgnr: '5567037485' }), async () => [website]);
  assert.equal(rejected, null);
});

test('a search result for a subpage can be verified on the same host homepage', async () => {
  const found = await resolveWithDiscovery(row, new Map(), candidate =>
    resolveKnown(candidate, async url => url === website ? html : ''),
  async () => [website + 'om-oss']);
  assert.equal(evidence(row, found).source, website);
});

test('verified existing discoveries bypass Serper and provider failures are retryable', async () => {
  assert.deepEqual(await resolveWithDiscovery(row, new Map([[row.orgnr, website]]),
    async () => verified, async () => assert.fail('Unexpected Serper request')), verified);
  assert.equal(await searchSerper(row, async () => assert.fail('Unexpected request'), ''), null);
  await assert.rejects(searchSerper(row, async () => new Response(null, { status: 429 }),
    'test-key'), /serper_http_429/);
});

test('the production queue uses Serper during a Wikidata outage without delaying its next step', async t => {
  const previous = process.env.SERPER_API_KEY;
  process.env.SERPER_API_KEY = 'test-key';
  t.after(() => {
    if (previous === undefined) delete process.env.SERPER_API_KEY;
    else process.env.SERPER_API_KEY = previous;
  });
  t.mock.method(fs, 'readFile', async () => JSON.stringify([row.orgnr]));
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.startsWith('https://query.wikidata.org/')) {
      return new Response(null, { status: 502 });
    }
    assert.equal(url, 'https://google.serper.dev/search');
    return Response.json({ organic: [{ link: website }] });
  });
  const state = { cursor: '0000000000', enabled: true, last_step: 0 };
  const saved = [];
  const client = {
    async query(sql, params) {
      if (sql === 'BEGIN' || sql === 'COMMIT') return {};
      if (sql.includes('pg_try_advisory_xact_lock')) return { rows: [{ locked: true }] };
      if (sql.startsWith('SELECT * FROM orgindex_profile_queue_state')) return { rows: [state] };
      if (sql === SELECT_PUBLISHED) return { rows: [row] };
      if (sql === SAVE) {
        saved.push(params);
        return { rowCount: 1 };
      }
      if (sql.startsWith('UPDATE orgindex_profile_queue_state SET cursor=')) {
        return { rows: [{ delay: params[4], receipt: JSON.parse(params[5]) }] };
      }
      assert.fail('Unexpected query');
    },
  };
  const cfg = { ...PROD, groupsPerStep: 1, groupSize: 1 };
  const run = await processStep(client, cfg, { job: cfg.job, step: 1 }, candidate =>
    resolveKnown(candidate, async url => url.startsWith(website) ? html : ''));
  assert.equal(saved.length, 1);
  assert.equal(saved[0][3], website);
  assert.equal(run.receipt.serperSearches, 1);
  assert.equal(run.receipt.serperCandidates, 1);
  assert.equal(run.receipt.saved, 1);
  assert.equal(run.receipt.errors.wikidata_http_502, 1);
  assert.equal(run.receipt.discoveryFailed, false);
  assert.equal(run.state.delay, PROD.delay);
});
