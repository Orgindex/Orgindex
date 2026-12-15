const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { writePublishedIds, nextPage, position, advance } = require('../lib/profile-queue-published');
const { discoverSites, resolveWithDiscovery } = require('../lib/profile-queue-discovery');
const { validOrg, evidence } = require('../lib/profile-queue-core');

const orgnr = '5568090087';
const website = 'https://www.drynex.se/';
const row = { orgnr, website_url: null, phone: null, phone_origin: null, phone_marketing_block_type: 1 };
const ctx = { orgnr, website, source: website + 'kontakta-oss/', phone: '0313877700',
 exactOrg: true, publicPrimary: true, replacementProof: true };
const ids = Array.from({ length: 7200 }, (_, i) => String(5568000000 + i)).filter(validOrg);

test('build writes exact published IDs once in sorted order and rejects malformed IDs', async t => {
 const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'orgindex-queue-'));
 t.after(() => fs.rm(folder, { recursive: true, force: true }));
 const target = path.join(folder, 'published.json');
 await writePublishedIds([orgnr, ids[1], ids[0], orgnr], target);
 assert.deepEqual(JSON.parse(await fs.readFile(target, 'utf8')), [ids[0], ids[1], orgnr]);
 await assert.rejects(writePublishedIds(['invalid'], target));
});

test('initial deployment restarts at the first public ID and exhausts both passes', () => {
 const first = position({ cursor: '5591187439', receipt: { exhausted: false } });
 assert.deepEqual(first, { cursor: '0000000000', pass: 'preferred' });
 for (const pass of ['preferred', 'other']) {
  const firstPage = nextPage(ids, first.cursor);
  assert.equal(firstPage.length, 512);
  const next = advance(firstPage, [], pass);
  assert.deepEqual(position({ cursor: next.cursor, receipt: { publishedPass: next.pass } }), next);
  const tail = nextPage(ids, next.cursor);
  assert.deepEqual([...firstPage, ...tail], ids);
  const done = advance(nextPage(ids, tail.at(-1)), [], pass);
  assert.deepEqual(done, { cursor: first.cursor, pass: pass === 'preferred' ? 'other' : 'preferred' });
 }
});

test('a full batch does not skip candidates remaining in the same page', () => {
 const page = nextPage(ids, '0000000000');
 const rows = page.slice(4, 14).map(orgnr => ({ orgnr }));
 const next = advance(page, rows, 'preferred');
 assert.equal(nextPage(ids, next.cursor)[0], page[14]);
});

test('website discovery is only a lead and never bypasses existing publication protections', async () => {
 const binding = {
  orgnr: { value: orgnr }, website: { value: website }, item: { value: 'https://www.wikidata.org/entity/Q123' },
 };
 const found = await discoverSites([row], async () => ({
  ok: true, text: async () => JSON.stringify({ results: { bindings: [binding] } }),
 }));
 const result = await resolveWithDiscovery(row, found, async candidate => {
  assert.equal(candidate.website_url, website);
  return ctx;
 });
 assert.equal(evidence(row, result).writeWebsite, true);
 assert.equal(evidence(row, result).writePhone, true);
 assert.equal(evidence({ ...row, phone: ctx.phone, phone_origin: 'registry' }, result).writePhone, true);
 assert.equal(evidence({ ...row, phone_marketing_block_type: 0 }, result), null);
 assert.equal(evidence({ ...row, phone: '0313841234', phone_origin: 'verified_site' }, result), null);
 assert.equal(await resolveWithDiscovery(row, found, async () => ({ ...ctx, exactOrg: false })), null);
 assert.equal(await resolveWithDiscovery(row, new Map(), async () => assert.fail('Unexpected site request')), null);
});
