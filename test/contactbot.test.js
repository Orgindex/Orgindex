'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { authorized, publicationSource, verifySuggestion } = require('../api/contactbot');

const token = 'a'.repeat(64);
const row = { orgnr: '5569206310', website_url: 'https://testbolaget.se/', website_origin: 'verified_site',
 phone_marketing_block_type: 1, phone: null, phone_origin: null };
const source = 'https://testbolaget.se/kontakt/';
const html = '<p>Organisationsnummer: 556920-6310</p><a href="tel:+4631123456">Växel</a>';

test('bridge requires its dedicated bearer credential', () => {
 assert.equal(authorized('Bearer ' + token, token), true);
 assert.equal(authorized('Bearer ' + 'b'.repeat(64), token), false);
 assert.equal(authorized('Bearer ' + token, undefined), false);
});

test('bridge only reads approved public contact paths on the known company host', () => {
 assert.equal(publicationSource(source, row), source);
 for (const candidate of ['https://other.example/kontakt/', source + '?logout=1',
  'https://testbolaget.se/admin', 'https://testbolaget.se/kontakt/../admin']) {
  assert.equal(publicationSource(candidate, row), null);
 }
});

test('bridge confirms the same company and phone using the original publisher', async () => {
 const suggestion = { orgnr: row.orgnr, phone: '031123456', source };
 const proof = await verifySuggestion(suggestion, row, async url => {
  assert.equal(url, source);
  return html;
 });
 assert.equal(proof.phoneUri, 'tel:+4631123456');
 assert.equal(await verifySuggestion({ ...suggestion, phone: '031123457' }, row, async () => html), null);
 assert.equal(await verifySuggestion(suggestion, row, async () => html.replace('556920-6310', '556920-6328')), null);
});
