const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');
const vm = require('node:vm');

const origin = 'http://orgindex.test';
const index = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
const candidatePath = require.resolve('../api/search.js');
const baselinePath = process.env.ORGINDEX_BASELINE_SEARCH && path.resolve(process.env.ORGINDEX_BASELINE_SEARCH);
const orgnr = i => String(5560000000 + i);
const make = (i, name, city, sni, revenue = i * 1e6) =>
  ({ orgnr: orgnr(i), name, city, sni, revenue, source: 'test' });
const rows = [
  make(1, 'Testpump Göteborg låg', 'Göteborg', '43.221'),
  make(2, 'Testpump Göteborg hög', 'Göteborg', '43223'),
  make(3, 'Testpump Lerum hög', 'Lerum', '43223', 50e6),
  make(4, 'Testpump Lerum låg', 'Lerum', '43221'),
  make(5, 'Testel Göteborg låg', 'Göteborg', '43.210'),
  make(6, 'Testel Göteborg hög', 'Göteborg', '43210'),
  make(7, 'Testbil Kungälv låg', 'Kungälv', '95.311'),
  make(8, 'Testbil Kungälv hög', 'Kungälv', '95312'),
  make(9, 'Annan bransch Göteborg', 'Göteborg', '01110'),
  make(10, 'Däck Kungälv', 'Kungälv', '95313'),
  ...Array.from({ length: 20 }, (_, i) => make(100 + i, 'Testel Borås ' + i, 'Borås', '43210')),
  ...Array.from({ length: 105 }, (_, i) => make(200 + i, 'Testel Stockholm ' + i, 'Stockholm', '43210')),
];

// Run the actual handler with deterministic test data and no database/network.
function handler(file, sqlLog) {
  const realRequire = createRequire(file);
  class Pool {
    async query(sql, values) {
      sqlLog.push({ sql, values });
      if (sql.includes('orgindex_company_details')) {
        const [codes, query, digits, city, noIndustry, limit] = values;
        assert.match(sql, /lower\(trim\(d.city\)\)=lower\(\$4\)/);
        assert.match(sql, /replace\(d.sni,'\.',''\)=ANY\(\$1::text\[\]\)/);
        assert.match(sql, /LIMIT \$6/);
        const result = rows.filter(r =>
          (!city || r.city.toLowerCase() === city.toLowerCase()) &&
          (noIndustry || codes.includes(r.sni.replace('.', ''))) &&
          (r.name.toLowerCase().includes(query.toLowerCase()) || r.orgnr === digits));
        if (sql.includes('ORDER BY latest.net_revenue DESC NULLS LAST')) {
          result.sort((a, b) => b.revenue - a.revenue || a.orgnr.localeCompare(b.orgnr));
        }
        return { rows: result.slice(0, limit).map(({ orgnr, name, source, sni }) => ({ orgnr, name, source, sni })) };
      }
      const [query, limit] = values;
      return { rows: rows.filter(r => r.name.toLowerCase().includes(query.toLowerCase()))
        .slice(0, limit).map(({ orgnr, name, source }) => ({ orgnr, name, source })) };
    }
  }
  const module = { exports: {} };
  new Function('require', 'module', fs.readFileSync(file, 'utf8'))(
    name => name === 'pg' ? { Pool } : realRequire(name), module);
  return module.exports;
}

// Execute the original form script from index.html, with a minimal DOM and fetch stub.
const script = index.match(/<script>(function showContact[\s\S]*?)<\/script>/)[1];

class Element {
  constructor() {
    this.children = [];
    this.style = {};
    this.handlers = {};
    this.textContent = '';
    this.value = '';
  }
  addEventListener(event, callback) { this.handlers[event] = callback; }
  append(...children) { this.children.push(...children); }
  insertBefore(child, before) {
    const index = this.children.indexOf(before);
    this.children.splice(index < 0 ? this.children.length : index, 0, child);
  }
  replaceChildren(...children) { this.children = children; }
  setAttribute() {}
  scrollIntoView() {}
  querySelector() { return this.button ||= new Element(); }
}

function setup(variant, query = '') {
  const calls = [], sqlLog = [];
  const search = handler(variant, sqlLog);
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const fetch = async href => {
    const url = new URL(href, origin);
    assert.equal(url.origin, origin);
    if (url.pathname === '/api/search') {
      const query = Object.fromEntries(url.searchParams);
      calls.push({ endpoint: 'search', query });
      let status = 200, json;
      await search({ method: 'GET', query }, {
        status(n) { status = n; return this; },
        setHeader() {},
        json(body) { json = body; },
      });
      return { ok: status === 200, json: async () => json };
    }
    assert.equal(url.pathname, '/api/company');
    const id = url.searchParams.get('orgnr');
    calls.push({ endpoint: 'company', id });
    const { name, city } = rows.find(row => row.orgnr === id);
    return { ok: true, json: async () => ({ orgnr: id, name, city, address: 'Testgatan 1' }) };
  };
  vm.runInNewContext(script, {
    document: { getElementById: element, createElement: () => new Element() },
    window: { addEventListener() {} }, location: new URL(origin + '/' + query),
    URLSearchParams, fetch, FormData: class { getAll() { return []; } },
  });
  const form = element('search');
  return {
    calls, sqlLog, element,
    async submit() {
      await form.handlers.submit.call(form, { preventDefault() {} });
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

async function form(variant, industry, city, ids, codes, { viaURL = false } = {}) {
  const params = new URLSearchParams({ bransch: industry, ort: city });
  const { calls, sqlLog, element, submit } = setup(variant, viaURL ? '?' + params : '');
  if (viaURL) {
    assert.equal(element('industry').value, industry);
    assert.equal(element('city').value, city);
  } else {
    element('industry').value = industry;
    element('city').value = city;
  }
  await submit();
  assert.equal(element('resultat').hidden, false, element('status').textContent);
  const cards = element('company-list').children;
  assert.deepEqual(cards.map(card => new URL(card.children[0].children[0].href, origin).searchParams.get('orgnr')), ids);
  if (ids.length > 0) {
    const contact = ids.length <= 20 ? 'Postadress: Testgatan 1' : 'Öppna företagsprofilen för kontaktuppgifter.';
    assert.ok(cards.every(card => card.children.some(child => child.textContent.startsWith(contact))), 'contact display');
  }
  assert.deepEqual(calls.filter(c => c.endpoint === 'search').map(c => c.query), [{ q: '', industry, city, size: '' }]);
  assert.equal(calls.filter(c => c.endpoint === 'company').length, ids.length <= 20 ? ids.length : 0);
  assert.equal(sqlLog.length, codes.length ? 1 : 0);
  if (codes.length) assert.deepEqual(sqlLog[0].values, [codes, '', '', city, false, 100]);
  return { searchSql: sqlLog.length, profileRequests: calls.filter(c => c.endpoint === 'company').length };
}

const pump = ['43221', '43223'];
const car = ['95311', '95312'];
const electric = ['43210'];

for (const [industry, city, ids, codes, existed] of [
  ['Värmepumpar', 'Göteborg', [2, 1], pump, true],
  ['värmepump', 'Lerum', [3, 4], pump, false],
  ['varmepump', 'Göteborg', [2, 1], pump, false],
  ['elektrker', 'Göteborg', [6, 5], electric, false],
  ['bilverksta', 'Kungälv', [8, 7], car, false],
]) test(industry + ' / ' + city, async t => {
  const after = await form(candidatePath, industry, city, ids.map(orgnr), codes);
  if (baselinePath) {
    const before = await form(baselinePath, industry, city, existed ? ids.map(orgnr) : [], existed ? codes : []);
    t.diagnostic(JSON.stringify({ before, after }));
  }
});

test('länk förifyller bransch och ort och formuläret skickar värdena', async () => {
  await form(candidatePath, 'värmepump', 'Lerum', [3, 4].map(orgnr), pump, { viaURL: true });
});

test('20 träffar ger 20 befintliga detaljanrop', async () => {
  await form(candidatePath, 'elektrker', 'Borås',
    Array.from({ length: 20 }, (_, i) => orgnr(119 - i)), electric);
});

test('105 matchande testposter ger 100 sorterade resultat och inga detaljanrop', async () => {
  await form(candidatePath, 'elektrker', 'Stockholm',
    Array.from({ length: 100 }, (_, i) => orgnr(304 - i)), electric);
});

test('okänd bransch gör inget SQL- eller detaljanrop', async () => {
  await form(candidatePath, 'xyzomatchad', 'Lerum', [], []);
});

test('exakt organisationsnummer fungerar via sin gamla väg', async () => {
  const { calls, sqlLog, element, submit } = setup(candidatePath);
  element('query').value = orgnr(2);
  await submit();
  assert.equal(element('company-list').children[0].children[0].children[0].textContent, 'Testpump Göteborg hög');
  assert.deepEqual(calls, [{ endpoint: 'company', id: orgnr(2) }]);
  assert.equal(sqlLog.length, 0);
});
