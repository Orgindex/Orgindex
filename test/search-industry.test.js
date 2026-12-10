const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { industries } = require('../data/sni-2025.json');
const { resolveIndustryCodes } = require('../lib/search-industry');

const searchPath = require.resolve('../api/search');
const baselinePath = process.env.ORGINDEX_BASELINE_SEARCH && path.resolve(process.env.ORGINDEX_BASELINE_SEARCH);

function harness(filename = searchPath) {
  const calls = [];
  let pools = 0;
  let reply;
  const localRequire = createRequire(filename);
  class Pool {
    constructor() { pools++; }
    async query(sql, values) {
      calls.push({ sql, values });
      assert.ok(reply, 'Unexpected database call');
      return { rows: await reply(sql, values, calls.length) };
    }
  }
  const module = { exports: {} };
  const requireStub = name => name === 'pg' ? { Pool } : localRequire(name);
  // Execute the real handler with only pg and error logging replaced.
  vm.runInThisContext(`(function(require,module,console){${fs.readFileSync(filename, 'utf8')}\n})`, { filename })(
    requireStub, module, { error() {} },
  );
  return async (query, { method = 'GET', respond } = {}) => {
    calls.length = 0;
    pools = 0;
    reply = respond;
    let status = 200;
    let body;
    const headers = {};
    await module.exports({ query, method }, {
      setHeader(k, v) { headers[k] = v; },
      status(n) { status = n; return this; },
      json(value) { body = value; return this; },
      end() { return this; },
    });
    return { status, body, calls: [...calls], pools, headers };
  };
}

const words = [
  ['värmepumpar', '43221,43223'], ['värmepump', '43221,43223'],
  ['varmepump', '43221,43223'], ['värmepumpp', '43221,43223'],
  ['värmeupmp', '43221,43223'], ['värmepumpsinstallatör', '43221,43223'],
  ['bergvärme', '43221,43223'], ['elektriker', '43210'],
  ['elektrker', '43210'], ['elektirker', '43210'], ['elektrikerx', '43210'],
  ['elektrikxr', '43210'], ['elinstallatör', '43210'], ['elfirma', '43210'],
  ['bilverkstad', '95311,95312'], ['bilverksta', '95311,95312'],
  ['bilverkstäder', '95311,95312'], ['bilverkstader', '95311,95312'],
  ['bilmekaniker', '95311,95312'], ['bilservice', '95311,95312'],
  ['snickare', '43320'], ['snikare', '43320'], ['sncikare', '43320'],
  ['snickarfirma', '43320'], ['snickarfirmor', '43320'], ['byggsnickare', '43320'],
  ['byggfirma', '41000'], ['byggfirmor', '41000'], ['byggföretag', '41000'],
  ['vvs', '43221,43222,43223'], ['vvs-firma', '43221,43222,43223'],
  ['rörmokare', '43221'], ['rormokare', '43221'],
  ['kylservice', '43223'], ['kyltekniker', '43223'], ['ventilationsfirma', '43222'],
  ['ventilation', '43222'], ['varme- och sanitetsarbeten', '43221'],
  ['kyl och frysinstallationsarbeten', '43223'],
  ['målare', '43341'], ['malare', '43341'], ['målerifirma', '43341'],
  ['takläggare', '43411,43412'], ['golvläggare', '43330'],
  ['glasmastare', '43342'], ['murare', '43910'], ['markentreprenör', '43120'],
  ['fastighetsbolag', '68201,68202,68203,68209'],
  ['fastighetsföretag', '68201,68202,68203,68209'],
  ['fastighetsmäklare', '68310'], ['redovisning', '69201'],
  ['bokföringsbyrå', '69201'], ['städning', '81210'], ['städfirma', '81210'],
  ['stadfirma', '81210'], ['lokalvard', '81210'], ['hemstädning', '81210'],
  ['flyttfirma', '49420'], ['flyttfirmor', '49420'], ['frisör', '96210'],
  ['frisor', '96210'], ['frisörsalong', '96210'], ['barberare', '96210'],
  ['restaurang', '56110,56120'], ['restauranger', '56110,56120'],
  ['resturang', '56110,56120'], ['pizzeria', '56110'], ['café', '56110'],
  ['kafé', '56110'], ['mataffär', '47111,47112'], ['matbutik', '47111,47112'],
  ['bageri', '10710'], ['tandläkare', '86230'], ['tandklinik', '86230'],
  ['veterinär', '75000'], ['djurklinik', '75000'], ['sjukgymnast', '86950'],
  ['fysioterapeut', '86950'], ['trädgård', '81300'], ['tradgard', '81300'],
  ['trädgårdsfirma', '81300'], ['transport', '49410'], ['åkeri', '49410'],
  ['däckverkstad', '95313'], ['däckservce', '95313'],
  ['it-konsult', '62201'], ['it  konsult', '62201'],
  ['vitvaror', '27510,27520'], ['vitvaruindustri', '27510,27520'],
  ['advokat', '69101'], ['arkitekt', '71110'], ['revision', '69202'],
  ['skogsskötsel', '02102'],
];

const places = [
  ['värmepumpar', 'Göteborg', '43221,43223'], ['värmepump', 'Lerum', '43221,43223'],
  ['varmepump', 'Malmö', '43221,43223'], ['elektrker', 'Göteborg', '43210'],
  ['bilverksta', 'Kungälv', '95311,95312'], ['BILVERKSTÄDER', 'Kungsbacka', '95311,95312'],
  ['sncikare', 'Mölndal', '43320'], ['snickarfirmor', 'Alingsås', '43320'],
  ['vvs-firma', 'Sundsvall', '43221,43222,43223'], ['kylservice', 'Göteborg', '43223'],
  ['frisor', 'Örebro', '96210'], ['pizzeria', 'Stockholm', '56110'],
  ['reSTurang', 'Luleå', '56110,56120'], ['it  konsult', 'Uppsala', '62201'],
  ['42.120', 'Göteborg', '42120'], ['fastighetsmäklare', 'Borås', '68310'],
  ['  VÄRMEPUMP  ', '  Västra Frölunda  ', '43221,43223'],
  ['stadfirma', 'Växjö', '81210'], ['däckservce', 'Partille', '95313'],
];

const noMatch = ['xyzomatchad', 'värmepumpxx', 'binverksta', 'åäå', '.', '99999', 'ovrig',
  'ylfirma', 'ita konsult', '%', '_'];

for (const [word, expected] of words) {
  test(`bransch ${word}`, () => {
    assert.deepEqual(resolveIndustryCodes(word), expected.split(','));
  });
}

const fixtureRows = [
  { orgnr: '5560000001', name: 'Fiktivt bolag A', source: 'test', revenue: 9e6 },
  { orgnr: '5560000002', name: 'Fiktivt bolag B', source: 'test', revenue: 4e6 },
  { orgnr: '5560000003', name: 'Fiktivt bolag C', source: 'test', revenue: 7e6 },
  { orgnr: '5560000004', name: 'Fiktivt bolag D', source: 'test', revenue: 2e6 },
];

for (const [word, city, expected] of places) {
  test(`bransch och ort ${word} / ${city}`, async () => {
    const run = harness();
    const [code] = expected.split(',');
    const dotCode = `${code.slice(0, 2)}.${code.slice(2)}`;
    const rows = [
      { ...fixtureRows[0], sni: dotCode, city: city.trim().toUpperCase() },
      { ...fixtureRows[1], sni: dotCode, city: 'Annan testort' },
      { ...fixtureRows[2], sni: '01110', city: city.trim() },
      { ...fixtureRows[3], sni: code, city: city.trim() },
    ];
    const result = await run({ industry: word, city }, { respond(sql, values) {
      assert.match(sql, /lower\(trim\(d.city\)\)=lower\(\$4\)/);
      assert.match(sql, /replace\(d.sni,'\.',''\)=ANY\(\$1::text\[\]\)/);
      assert.match(sql, /ORDER BY latest.net_revenue DESC NULLS LAST, c.orgnr LIMIT \$6/);
      assert.deepEqual(values, [expected.split(','), '', '', city.trim(), false, 100]);
      return rows.filter(r => values[0].includes(r.sni.replace('.', '')) &&
        r.city.trim().toLowerCase() === values[3].toLowerCase()).sort((a, b) => b.revenue - a.revenue)
        .map(({ orgnr, name, source, sni }) => ({ orgnr, name, source, sni }));
    }});
    assert.equal(result.status, 200);
    assert.equal(result.calls.length, 1);
    assert.deepEqual(result.body.companies.map(c => c.orgnr), ['5560000001', '5560000004']);
    assert.ok(result.body.companies.every(c => c.industry === industries[code]));
    assert.equal(result.body.coverage, `${word.trim().toLowerCase()} · ${city.trim()}`);
    assert.equal(result.body.suggested, false);
  });
}

for (const word of noMatch) {
  test(`ingen matchning eller databasfråga för ${word}`, async () => {
    assert.deepEqual(resolveIndustryCodes(word), []);
    const result = await harness()({ industry: word, city: 'Göteborg' });
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.companies, []);
    assert.deepEqual(result.calls, []);
    assert.equal(result.pools, 0);
  });
}

test('SNI-koder, med och utan punkt, prefix samt ledande nolla', () => {
  assert.deepEqual(resolveIndustryCodes('43221'), ['43221']);
  assert.deepEqual(resolveIndustryCodes('43.22'), ['43221', '43222', '43223', '43229']);
  assert.deepEqual(resolveIndustryCodes('01.110'), ['01110']);
  assert.deepEqual(resolveIndustryCodes('95.31'), ['95311', '95312', '95313']);
  assert.ok(resolveIndustryCodes('43').length > 20);
});

const exactAliases = {
  elektriker:['43210'], snickare:['43320'], snikare:['43320'], byggfirma:['41000'], vvs:['43221','43222','43223'],
  värmepumpar:['43221','43223'], målare:['43341'], fastighetsbolag:['68201','68202','68203','68209'],
  bilverkstad:['95311','95312'], redovisning:['69201'], städning:['81210'],
  flyttfirma:['49420'], frisör:['96210'], restaurang:['56110','56120'], tandläkare:['86230'],
  trädgård:['81300'], transport:['49410'], vitvaror:['27510','27520'], vitvaruindustri:['27510','27520'],
};
const inventory = Object.entries(industries).map(([code, label]) => [code, label.toLocaleLowerCase('sv-SE')]);
const oldCodes = word => Object.hasOwn(exactAliases, word) ? exactAliases[word] : inventory
  .filter(([code, label]) => code.startsWith(word.replace('.', '')) || label.includes(word)).map(([code]) => code);

test('befintliga alias och matchningar i hela SNI-katalogen behåller exakt samma koder', t => {
  const selectors = new Set(Object.keys(exactAliases));
  for (const [code, label] of inventory) {
    selectors.add(label);
    selectors.add(label.split(' ')[0]);
    selectors.add(code);
    selectors.add(code.slice(0, 2) + '.' + code.slice(2));
    selectors.add(code.slice(0, 2));
    selectors.add(code.slice(0, 3));
    selectors.add(code.slice(0, 2) + '.' + code.slice(2, 4));
  }
  for (const word of selectors) assert.deepEqual(resolveIndustryCodes(word), oldCodes(word), word);
  t.diagnostic(`${selectors.size} befintliga väljare över ${inventory.length} SNI-rader`);
});

test('blandade storleksfilter och ort med respektive utan namn', async () => {
  const run = harness();
  const size = 'revenue-1-10,employees-1-5,employees-5-20,employees-1-5';
  for (const q of ['', 'Testbolag', '556000-0001']) {
    const result = await run({ industry: 'elektrker', city: 'Göteborg', q, size }, {
      respond(sql, values) {
        assert.match(sql, /LEFT JOIN LATERAL \(\s*SELECT net_revenue/);
        assert.match(sql, /LEFT JOIN LATERAL \(\s*SELECT employees/);
        assert.match(sql, /WHERE metric='revenue' AND latest.net_revenue >= minimum\s+AND \(maximum IS NULL OR latest.net_revenue < maximum\)/);
        assert.match(sql, /WHERE metric='employees' AND staff.employees >= minimum\s+AND \(maximum IS NULL OR staff.employees <= maximum\)/);
        assert.match(sql, /strpos\(lower\(c.name\),lower\(\$2\)\)>0 OR c.orgnr=\$3/);
        assert.equal(sql.includes('ORDER BY latest.net_revenue DESC NULLS LAST'), !q);
        assert.deepEqual(values.slice(0, 6), [['43210'], q, q.replace(/-/g, ''), 'Göteborg', false, 100]);
        assert.deepEqual(JSON.parse(values[6]), [
          { metric: 'revenue', minimum: 1e6, maximum: 10e6 },
          { metric: 'employees', minimum: 1, maximum: 5 },
          { metric: 'employees', minimum: 5, maximum: 20 },
        ]);
        return [];
      },
    });
    assert.equal(result.status, 200);
    assert.equal(result.calls.length, 1);
  }
});

test('ortsökning utan bransch och namn, med och utan storleksfilter', async () => {
  const run = harness();
  for (const size of ['', 'employees-50-plus']) {
    const result = await run({ city: 'Göteborg', size }, { respond(sql, values) {
      assert.doesNotMatch(sql, /SELECT net_revenue/);
      assert.equal(sql.includes('SELECT employees'), Boolean(size));
      assert.deepEqual(values.slice(0, 6), [[], '', '', 'Göteborg', true, 100]);
      return [];
    }});
    assert.equal(result.status, 200);
    assert.equal(result.calls.length, 1);
  }
});

test('namn-, organisationsnummer- och förslagssökning', async () => {
  const run = harness();
  for (const [query, expectedSql, values] of [
    [{ q: 'Fiktivt bolag' }, /lower\(name\) LIKE '%'/, ['Fiktivt bolag', 100]],
    [{ q: '556000-0001' }, /orgnr LIKE \$1/, ['5560000001', 100]],
    [{ q: 'Fiktivt bolag', suggest: '1' }, /lower\(name\) LIKE '%'/, ['Fiktivt bolag', 8]],
  ]) {
    const result = await run(query, { respond(sql, bound) {
      assert.match(sql, expectedSql);
      assert.deepEqual(bound, values);
      return [{ orgnr: '5560000001', name: 'Fiktivt bolag', source: 'test' }];
    }});
    assert.equal(result.status, 200);
    assert.equal(result.calls.length, 1);
    assert.equal(result.body.companies[0].orgnr, '5560000001');
  }
  const fallback = await run({q:'Fik.'}, { respond(sql, values, count) {
    if (count === 2) assert.deepEqual(values, ['fik', 100]);
    if (count === 3) {
      assert.match(sql, /word_similarity\(/);
      return [{ orgnr: '5560000001', name: 'Fiktivt bolag', source: 'test' }];
    }
    return [];
  }});
  assert.equal(fallback.body.suggested, true);
  assert.equal(fallback.calls.length, 3);
});

test('API-gränser, ogiltiga värden och databasfel behåller sin status', async () => {
  const run = harness();
  for (const query of [
    {}, { industry: 'x'.repeat(101) }, { industry: ['värmepump'] },
    { city: 'x'.repeat(101) }, { industry: 'bilverkstad', size: 'unknown' },
    { industry: 'bilverkstad', size: ['employees-1-5'] },
    { q: 'x'.repeat(101) }, { size: 'employees-1-5' },
  ]) {
    const response = await run(query);
    assert.equal(response.status, 400);
    assert.equal(response.calls.length, 0);
  }
  assert.equal((await run({ industry: 'värmepump' }, { method: 'POST' })).status, 405);
  const failure = await run({ industry: 'värmepump', city: 'Lerum' },
    { respond() { throw new Error('test'); } });
  assert.equal(failure.status, 503);
  assert.equal(failure.headers['Cache-Control'], 'no-store');
});

test('före/efter mot hämtad GitHub-version och identisk SQL', { skip: !baselinePath }, async t => {
  const before = harness(baselinePath);
  const after = harness();
  let same = 0, improved = 0;
  const results = [];
  for (const [word, expected] of words) {
    const request = { industry: word };
    const opts = { respond: () => [] };
    const old = await before(request, opts);
    const next = await after(request, opts);
    assert.equal(old.status, 200);
    assert.equal(next.status, 200);
    assert.equal(next.calls.length, 1);
    assert.deepEqual(next.calls[0].values[0], expected.split(','));
    if (old.calls.length) {
      same++;
      assert.deepEqual(next.calls, old.calls, word);
      assert.deepEqual(next.body, old.body, word);
    } else {
      improved++;
      assert.equal(next.calls[0].sql, (await before({ industry: 'värmepumpar' }, opts)).calls[0].sql);
    }
    results.push({ word, before: old.calls[0]?.values[0] || [], after: next.calls[0].values[0] });
  }
  const gatedCases = [
    { industry: 'bilverkstad', city: 'Göteborg', size: 'employees-5-20,revenue-10-25' },
    { industry: 'snickare', city: 'Lerum', q: 'Bygg' },
    { industry: '43.22', city: 'Lerum', q: '556000-0001' },
    { city: 'Lerum' }, { q: 'Fiktivt bolag', size: 'revenue-1-10' },
    { q: '556000-0001' }, { q: 'Fiktivt bolag' }, { q: 'Fiktivt bolag', suggest: '1' },
  ];
  for (const request of gatedCases) {
    const opts = { respond: () => [] };
    const old = await before(request, opts);
    const next = await after(request, opts);
    assert.deepEqual({ ...next, pools: undefined }, { ...old, pools: undefined });
  }
  t.diagnostic(`${words.length} branschord, ${same} oförändrade, ${improved} nya kodträffar, ${places.length} ortskombinationer och ${gatedCases.length} extra identiska API-svar och SQL-anrop`);
  if (process.env.ORGINDEX_TEST_RESULTS) fs.writeFileSync(process.env.ORGINDEX_TEST_RESULTS,
    JSON.stringify({ results, places, noMatch, same, improved, gated: gatedCases.length }, null, 2));
});
