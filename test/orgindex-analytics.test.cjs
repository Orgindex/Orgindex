'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { test } = require('node:test');
const { runInNewContext } = require('node:vm');

const loader = fs.readFileSync(require.resolve('../orgindex-analytics.js'), 'utf8');
const tracker = '/_vercel/insights/script.js';

function simulate(url, { embedded = false, existing = [] } = {}) {
 const location = new URL(url);
 const window = {};
 window.self = window;
 window.top = embedded ? {} : window;
 const scripts = existing.map(src => ({ src }));
 const loaded = [];
 const document = {
  scripts,
  createElement: () => ({}),
  head: { appendChild(script) { scripts.push(script); loaded.push(script.src); } },
 };
 const context = { window, document, location, URL };
 runInNewContext(loader,context);
 runInNewContext(loader,context);
 return loaded;
}

test('one automatic pageview loader per top-level public document', () => {
 for (const host of ['www.orgindex.se','orgindex.se','orgindex.vercel.app']) {
  assert.deepEqual(simulate('https://' + host + '/bolag/foretag/5592487341'),[tracker]);
 }
 assert.deepEqual(simulate('https://www.orgindex.se/',{existing:['https://www.orgindex.se'+tracker+'?v=1']}),[]);
});

test('the loader skips embedded profiles, preview and local development', () => {
 assert.deepEqual(simulate('https://www.orgindex.se/foretag.html?embed=1',{embedded:true}),[]);
 assert.deepEqual(simulate('https://orgindex-git-preview-orgindex.vercel.app/'),[]);
 assert.deepEqual(simulate('http://localhost:3000/'),[]);
});

test('home and direct profiles contain only the shared loader', () => {
 for (const filename of ['../index.html','../foretag.html']) {
  const html = fs.readFileSync(require.resolve(filename),'utf8');
  assert.equal((html.match(/src="\/orgindex-analytics\.js"/g) ?? []).length,1);
  assert.ok(!html.includes(tracker));
 }
});
