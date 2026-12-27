'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { findPublishedContactCandidates } = require('../lib/profile-queue-published');
const { matchesPublicProfile, verifyPublicPage } = require('../lib/profile-queue-public');
const { verifyPending, handoffQueue, HANDOFF, V10 } = require('../lib/profile-queue-service');

const orgnr = '5566894209';
const dynamic = 'https://www.orgindex.se/bolag/foretag/' + orgnr;
const legacy = 'https://www.orgindex.se/bolag/' + orgnr;
const expected = { orgnr, phone: '031123456', website: 'https://example.com/kontakt?a=1&b=2' };
const accounts = { periodEnd: '2025-03-31', netRevenue: '1000001', netProfit: '-2010' };
const profile = { orgnr, contactInfo: { phone: expected.phone, website: expected.website }, annualAccounts: [accounts] };
const html = `<link rel="canonical" href="${dynamic}">
<dd id="company-contact-phone"><a href="tel:+4631123456">031-123456</a></dd>
<dd id="company-contact-website"><a href="https://example.com/kontakt?a=1&amp;b=2">example.com</a></dd>
<div data-company-account-history><table><tbody><tr><th scope="row">2025-03-31</th><td>1 000 001</td><td>−2 010</td></tr></tbody></table></div>`;

test('requires matching public contacts, canonical and financial figures for one period', () => {
 assert.equal(matchesPublicProfile(html, dynamic, profile, expected), true);
 for (const changed of [
  html.replace(dynamic, legacy),
  html.replace('tel:+4631123456', 'tel:+4631123457'),
  html.replace('b=2', 'b=3'),
  html.replace('2025-03-31', '2025-12-31'),
  html.replace('−2 010', '−2 011'),
  '<meta name="robots" content="noindex">' + html,
 ]) assert.equal(matchesPublicProfile(changed, dynamic, profile, expected), false);
});

test('only follows the established legacy route on the same origin and rejects noindex headers', async () => {
 const fetcher = async url => url === dynamic
  ? new Response(null, { status: 308, headers: { Location: legacy } })
  : new Response(html.replace(dynamic, legacy), { headers: { 'Content-Type': 'text/html' } });
 assert.equal(await verifyPublicPage(profile, expected, fetcher), true);
 const requests = [];
 assert.equal(await verifyPublicPage(profile, expected, async url => {
  requests.push(url);
  return new Response(null, { status: 308, headers: { Location: 'https://elsewhere.example/' } });
 }), false);
 assert.deepEqual(requests, [dynamic]);
 assert.equal(await verifyPublicPage(profile, expected, async () => new Response(html, {
  headers: { 'Content-Type': 'text/html', 'X-Robots-Tag': 'noindex' },
 })), false);
});

test('database-first selection skips unpublished rows and preserves the remaining candidates', async () => {
 const published = ['5566898309', '5567100135'];
 const candidates = [orgnr, ...published].map(orgnr => ({ orgnr }));
 const load = async (after, preferred, limit) => {
  assert.equal(preferred, true);
  assert.equal(limit, 8);
  return candidates.filter(item => item.orgnr > after);
 };
 const first = await findPublishedContactCandidates(published, { cursor: '0000000000', pass: 'preferred' }, load, 1);
 assert.deepEqual(first.rows.map(row => row.orgnr), published.slice(0, 1));
 const next = await findPublishedContactCandidates(published, first.next, load, 1);
 assert.deepEqual(next.rows.map(row => row.orgnr), published.slice(1));
 const end = await findPublishedContactCandidates(published, next.next, load, 1);
 assert.equal(end.exhausted, true);
 assert.equal(end.next.pass, 'other');
});

test('V10 reschedules a profile whose API is complete when its page does not match', async () => {
 const actions = [];
 const client = {
  async query(sql, params) {
   if (sql.startsWith('\nWITH due')) return { rows: [{ orgnr, expected_phone: expected.phone, expected_website: expected.website }] };
   actions.push({sql,params});
   return { rows:[{orgnr,status:'saved'}], rowCount: 1 };
  },
 };
 assert.deepEqual(await verifyPending(client, V10, async () => profile, async () => false), { checked: 1, verified: 0 });
 assert.match(actions[0].sql, /next_attempt_at=CASE WHEN v.ok THEN NULL ELSE now\(\)\+interval '15 minutes' END/);
 assert.deepEqual(actions[0].params, [[orgnr],[expected.phone],[expected.website],[false]]);
});

test('V10 waits on the active V9 writer before attempting the atomic handoff', async () => {
 const calls = [];
 let lockBusy = false;
 const client = {
  async query(sql, params) {
   calls.push([sql, params]);
   if (lockBusy && sql === 'SELECT pg_advisory_xact_lock(728495)') {
    throw Object.assign(new Error('lock timeout'), { code: '55P03' });
   }
  },
 };
 await handoffQueue(client, V10.previousJob, V10.job);
 assert.deepEqual(calls.map(([sql]) => sql), [
  'BEGIN', "SET LOCAL statement_timeout = '20s'", "SET LOCAL lock_timeout = '15s'",
  'SELECT pg_advisory_xact_lock(728495)', HANDOFF, 'COMMIT',
 ]);
 assert.deepEqual(calls[4][1], ['profile-queue-v9', 'profile-queue-v10']);
 calls.length = 0;
 lockBusy = true;
 await handoffQueue(client, V10.previousJob, V10.job);
 assert.equal(calls.at(-1)[0], 'ROLLBACK');
 assert.equal(calls.some(([sql]) => sql === HANDOFF), false);
});

