const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { SCB_SOURCE, normalisePhone, mergeScbPhone } = require('../lib/scb-contacts');
const { contactInfoFromRow } = require('../lib/company-contacts');

const ORGNR = '5594976671';
const OTHER_ORGNR = '5592162704';
const CHECKED_AT = '2026-11-29';
const fullCompany = overrides => ({ orgNr: ORGNR, namn: 'Testbolag AB', tel: '031-82 48 18', ...overrides });
const emptyContact = () => ({ phone: null, phoneUrl: null, website: null, sources: [], status: 'not_loaded' });
const websiteSource = { name: 'Företagets webbplats', url: 'https://verified.example/contact', checkedAt: '2026-11-28', fields: ['website'] };

test('shared phone normalization preserves importer semantics', () => {
  for (const [input, uri] of [
    ['031-82 48 18', 'tel:+4631824818'],
    [' +46 (0)31\u00a082 48 18 ', 'tel:+4631824818'],
    ['0046 (0)31 82 48 18', 'tel:+4631824818'],
    ['+44 20 7946 0958', 'tel:+442079460958'],
    ['11414', 'tel:11414'],
    ['31824818', 'tel:31824818'],
  ]) assert.equal(normalisePhone(input)?.phone_uri, uri);
  for (const input of [undefined, null, 31824818, '', '0', '000000', '+01234', '031/82 48 18', 'tel:031824818', '<a>031</a>', '031824818 ank 4']) {
    assert.equal(normalisePhone(input), null);
  }
});

test('a new SCB phone preserves local website and its provenance without mutating input', () => {
  const existing = { ...emptyContact(), website: 'https://verified.example/', sources: [websiteSource], status: 'available', postalAddress: 'Verified address' };
  const before = structuredClone(existing);
  const result = mergeScbPhone(ORGNR, fullCompany(), existing, CHECKED_AT);
  assert.deepEqual(existing, before);
  assert.equal(result.phone, '031-82 48 18');
  assert.equal(result.phoneUrl, 'tel:+4631824818');
  assert.equal(result.website, existing.website);
  assert.equal(result.postalAddress, existing.postalAddress);
  assert.deepEqual(result.sources, [websiteSource, { name: 'SCB', url: SCB_SOURCE, checkedAt: CHECKED_AT, fields: ['phone'] }]);
  assert.equal(result.status, 'available');
});

test('an existing local phone and every local source retain precedence', () => {
  const existing = {
    phone: '08-123 45 67', phoneUrl: 'tel:+4681234567', website: 'https://verified.example/',
    sources: [{ ...websiteSource, fields: ['phone', 'website'] }], status: 'available',
  };
  for (const tel of ['031-82 48 18', '', null, 'invalid']) {
    assert.strictEqual(mergeScbPhone(ORGNR, fullCompany({ tel }), existing, CHECKED_AT), existing);
  }
});

test('missing or invalid source phone remains absent after the SCB check', () => {
  for (const tel of [undefined, null, '', '000000', '031/824818', 31824818]) {
    const result = mergeScbPhone(ORGNR, fullCompany({ tel }), emptyContact(), CHECKED_AT);
    assert.deepEqual(result, { ...emptyContact(), status: 'checked' });
    const websiteOnly = { ...emptyContact(), website: 'https://verified.example/', sources: [websiteSource], status: 'available' };
    assert.deepEqual(mergeScbPhone(ORGNR, fullCompany({ tel }), websiteOnly, CHECKED_AT), websiteOnly);
  }
  assert.equal(mergeScbPhone(ORGNR, fullCompany({ tel: undefined, Tel: '031824818' }), emptyContact(), CHECKED_AT).phoneUrl, 'tel:+4631824818');
});

test('unverified source identity cannot add contacts or mark them checked', () => {
  const existing = emptyContact();
  for (const source of [null, [], fullCompany({ orgNr: OTHER_ORGNR }), fullCompany({ orgNr: '16' + ORGNR }), fullCompany({ orgNr: Number(ORGNR) }), fullCompany({ namn: null })]) {
    assert.strictEqual(mergeScbPhone(ORGNR, source, existing, CHECKED_AT), existing);
  }
});

const routePath = path.join(__dirname, '../api/company.js');
const routeSource = fs.readFileSync(routePath, 'utf8');
const requireFromRoute = createRequire(routePath);

async function runRoute(options = {}) {
  const queries = [];
  const requests = [];
  class FakePool {
    async query(sql, values) {
      queries.push({ sql, values });
      if (sql.includes('FROM public.orgindex_company_contacts')) return { rows: options.contactRow ? [options.contactRow] : [] };
      if (sql.includes('FROM orgindex_companies c')) {
        if (options.companyError) throw Object.assign(new Error('simulated lookup failure'), { code: 'TEST' });
        return { rows: options.companyRow ? [options.companyRow] : [] };
      }
      return { rows: [] };
    }
  }
  const sandbox = {
    module: { exports: {} },
    require: id => id === 'pg' ? { Pool: FakePool } : requireFromRoute(id),
    process: { env: { SCB_API_KEY: 'mock-only', DATABASE_URL: 'mock-only' } },
    console: { error() {} },
    AbortSignal,
    fetch: async (url, init) => {
      requests.push({ url, init });
      return { ok: true, status: 200, json: async () => options.source ?? fullCompany() };
    },
  };
  vm.runInNewContext(routeSource, sandbox, { filename: routePath });
  const res = {
    code: 200, headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return body; },
  };
  await sandbox.module.exports({ method: 'GET', query: { orgnr: ORGNR } }, res);
  assert.ok(queries.every(({ sql }) => /^\s*SELECT\b/.test(sql)), 'The company route must only read the database');
  assert.ok(requests.length <= 1, 'Contact fallback must reuse the single existing SCB request');
  return { ...res, body: JSON.parse(JSON.stringify(res.body)), queries, requests };
}

test('the actual API fallback returns the validated SCB phone and dated source', async () => {
  const out = await runRoute();
  assert.equal(out.code, 200);
  assert.equal(out.requests.length, 1);
  assert.equal(out.requests[0].url, 'https://apiafr.scb.se/v1/juridiskaenheter/16' + ORGNR + '/full');
  assert.equal(out.body.orgnr, ORGNR);
  assert.equal(out.body.contactInfo.phone, '031-82 48 18');
  assert.equal(out.body.contactInfo.phoneUrl, 'tel:+4631824818');
  assert.equal(out.body.contactInfo.website, null);
  assert.equal(out.body.contactInfo.status, 'available');
  assert.equal(out.body.contactInfo.sources.length, 1);
  assert.deepEqual(out.body.contactInfo.sources[0], {
    name: 'SCB', url: SCB_SOURCE, checkedAt: new Date().toISOString().slice(0, 10), fields: ['phone'],
  });
});

test('the API rejects a mismatched or invalid SCB company before returning its phone', async () => {
  for (const source of [fullCompany({ orgNr: OTHER_ORGNR }), fullCompany({ orgNr: '16' + ORGNR }), fullCompany({ namn: null })]) {
    const out = await runRoute({ source });
    assert.equal(out.code, 502);
    assert.equal(out.body.error, 'Svaret kunde inte verifieras');
    assert.equal(out.body.contactInfo, undefined);
  }
});

test('the API reports a completed SCB check without inventing a missing or invalid phone', async () => {
  for (const tel of ['', 'not a phone']) {
    const out = await runRoute({ source: fullCompany({ tel }) });
    assert.equal(out.code, 200);
    assert.deepEqual(out.body.contactInfo, { ...emptyContact(), status: 'checked' });
  }
});

function verifiedContactRow() {
  return {
    phone: '08-123 45 67', phone_uri: 'tel:+4681234567', phone_origin: 'verified_site',
    phone_source_name: websiteSource.name, phone_source_url: websiteSource.url, phone_verified_at: '2026-11-28T00:00:00Z',
    website_url: 'https://verified.example/', website_origin: 'verified_site',
    website_source_name: websiteSource.name, website_source_url: websiteSource.url, website_verified_at: '2026-11-28T00:00:00Z',
  };
}

test('a failed company lookup still preserves separately loaded verified local contacts', async () => {
  const contactRow = verifiedContactRow();
  const out = await runRoute({ companyError: true, contactRow });
  assert.equal(out.code, 200);
  assert.equal(out.requests.length, 1);
  assert.deepEqual(out.body.contactInfo, contactInfoFromRow(ORGNR, contactRow));
});

test('the existing database company path needs no SCB request and retains its contacts', async () => {
  const contactRow = verifiedContactRow();
  const out = await runRoute({ companyRow: { orgnr: ORGNR, name: 'Local company', source: 'SCB' }, contactRow });
  assert.equal(out.code, 200);
  assert.equal(out.requests.length, 0);
  assert.deepEqual(out.body.contactInfo, contactInfoFromRow(ORGNR, contactRow));
});
