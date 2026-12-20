const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { writePublishedIds, nextPage, position, advance, findPublishedCandidates } = require('../lib/profile-queue-published');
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

test('empty pages advance immediately until the next eligible candidate page', async () => {
 const first = { cursor: '0000000000', pass: 'other' };
 const seen = [];
 const result = await findPublishedCandidates(ids, first, async page => {
  seen.push(...page);
  return seen.length <= 512 ? [] : page.slice(4, 14).map(orgnr => ({ orgnr }));
 });
 assert.equal(result.pages, 2);
 assert.equal(result.checked, 526);
 assert.equal(result.next.cursor, ids[525]);
 assert.equal(nextPage(ids, result.next.cursor)[0], ids[526]);
 assert.equal(new Set(seen).size, seen.length);
});

test('a time-limited scan resumes without skipping pages or switching passes', async () => {
 let elapsed = 0;
 const first = { cursor: '0000000000', pass: 'preferred' };
 const result = await findPublishedCandidates(ids, first, async () => {
  elapsed += 4000;
  return [];
 }, () => elapsed);
 assert.equal(result.checked, 512);
 assert.deepEqual(result.next, { cursor: ids[511], pass: 'preferred' });
 const tail = await findPublishedCandidates(ids, result.next, async () => []);
 assert.equal(tail.checked, ids.length - 512);
 assert.equal(tail.exhausted, true);
 assert.equal(tail.next.pass, 'other');
});

test('an entirely empty scan respects the eight-page query cap', async () => {
 const many = Array.from({ length: 4500 }, (_, i) => String(5568000000 + i));
 const result = await findPublishedCandidates(many, { cursor: '0000000000', pass: 'preferred' }, async () => []);
 assert.equal(result.pages, 8);
 assert.equal(result.checked, 4096);
 assert.equal(result.next.cursor, many[4095]);
 assert.equal(result.exhausted, false);
});

test('a wider known-site scan preserves the cursor after the last selected firm', async () => {
 const many = Array.from({ length: 46000 }, (_, i) => String(5568000000 + i)).filter(validOrg);
 const first = { cursor: '0000000000', pass: 'other' };
 const result = await findPublishedCandidates(many, first, async (page, limit) => {
  assert.equal(page.length,2048);
  return page.slice(1024,1024+limit).map(orgnr=>({orgnr}));
 },Date.now,12,2048);
 assert.equal(result.checked,1036);
 assert.equal(nextPage(many,result.next.cursor)[0],many[1036]);
 assert.equal(result.pages,1);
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

test('a full production group retains the remaining candidates in its page', async () => {
 const ids = Array.from({ length: 300 }, (_, i) => String(5568000000 + i)).filter(validOrg);
 const load = async (page, limit) => page.slice(0, limit).map(orgnr => ({ orgnr }));
 const first = await findPublishedCandidates(
  ids, { cursor: '0000000000', pass: 'preferred' }, load, Date.now, 12,
 );
 assert.equal(first.checked, 12);
 assert.equal(first.next.cursor, ids[11]);
 const second = await findPublishedCandidates(ids, first.next, load, Date.now, 12);
 assert.deepEqual(second.rows.map(row => row.orgnr), ids.slice(12, 24));
});

test('website discovery accepts twelve companies in a single request', async () => {
 const ids = Array.from({ length: 300 }, (_, i) => String(5568000000 + i)).filter(validOrg);
 let calls = 0;
 const found = await discoverSites(ids.slice(0, 12).map(orgnr => ({
  orgnr, website_url: null,
 })), async url => {
  calls++;
  const query = new URL(url).searchParams.get('query');
  for (const id of ids.slice(0, 12)) assert.ok(query.includes(id));
  return { ok: true, text: async () => JSON.stringify({ results: { bindings: [] } }) };
 });
 assert.equal(calls, 1);
 assert.equal(found.size, 0);
 await assert.rejects(discoverSites(ids.slice(0, 13).map(orgnr => ({
  orgnr, website_url: null,
 }))), /discovery_limit/);
});
