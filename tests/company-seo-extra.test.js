'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const zlib = require('node:zlib');

const source = fs.readFileSync(path.join(__dirname, '../api/company-seo-extra.js'), 'utf8');
const id = '5561234567';
const entry = ['Testbolaget AB', 'Göteborg', '2025-12-31', '1200000', '120000'];
const encoded = JSON.stringify({[id]: entry});
const sitemap = JSON.stringify([id]);
const requests = [];

function handler() {
  const module = {exports: {}};
  const fakeFs = {readFileSync(filename) {
    requests.push(filename);
    const key = path.basename(filename);
    const raw = key.startsWith('sitemap-') ? sitemap : encoded;
    return zlib.gzipSync(raw).toString('base64');
  }};
  vm.runInNewContext(source, {
    module, require(name) {
      if (name === 'node:fs') return fakeFs;
      if (name === 'node:path') return path;
      if (name === 'node:zlib') return zlib;
      throw new Error('Unexpected dependency: ' + name);
    },
    __dirname: path.join(__dirname, '../api'),
    Intl, BigInt, Buffer, console, Object, String, Number,
  }, {filename: 'company-seo-extra.js'});
  return module.exports;
}
function invoke(fn, query, method = 'GET') {
  const headers = {};
  const res = {
    statusCode: 200,
    setHeader(k,v) {headers[k.toLowerCase()] = v;},
    end(body) {this.body = body;},
  };
  fn({query,method},res);
  return {status:res.statusCode,headers,body:res.body};
}

test('published SEO page keeps canonical, financial data and indexability', () => {
  const result = invoke(handler(), {orgnr:id});
  assert.equal(result.status,200);
  assert.match(result.body, /<meta name="robots" content="index,follow">/);
  assert.ok(result.body.includes('https://www.orgindex.se/bolag/foretag/' + id));
  assert.ok(result.body.includes('Testbolaget AB'));
  assert.ok(result.body.includes('Verifierat bokslut'));
  assert.ok(result.body.includes('Nettoomsättning'));
  assert.equal(result.headers['x-robots-tag'],undefined);
});
test('HEAD and invalid IDs do not expose body or indexable error pages', () => {
  const fn=handler();
  assert.equal(invoke(fn,{orgnr:id},'HEAD').body,undefined);
  const missing=invoke(fn,{orgnr:'123'},'GET');
  assert.equal(missing.status,404);
  assert.equal(missing.headers['x-robots-tag'],'noindex');
});
test('sitemap URLs use the published canonical route', () => {
  const result=invoke(handler(),{part:'1'});
  assert.equal(result.status,200);
  assert.ok(result.body.includes('https://www.orgindex.se/bolag/foretag/' + id));
});
test('no database dependency is loaded per request', () => {
  requests.length=0;
  invoke(handler(),{orgnr:id});
  assert.ok(requests.length > 0);
  assert.ok(requests.every(x=>x.endsWith('.b64')));
});
