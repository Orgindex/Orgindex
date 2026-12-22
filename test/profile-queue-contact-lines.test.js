'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extract } = require('../lib/profile-queue-source');

const orgnr = '5560371683';
const website = 'https://example.com/';
const source = website + 'integritetspolicy/';
const phone = '+4631490990';
const contactPage = `
<p>Exempelföretaget, organisationsnummer 556037-1683.</p>
<header><a href="tel:+4631490990"><span>031-490990</span></a></header>
<div><strong>Adress:</strong> Exempelgatan 10<br>
<strong>E-post:</strong> <a href="mailto:info@example.com">info@example.com</a><br>
<strong>Telefon:</strong> <a href="tel:+4631490990">031-490990</a></div>`;

test('accepts a labelled company phone on the last line of a contact block', () => {
 assert.equal(extract(contactPage, orgnr, source, website)?.phone, phone);
});

test('rejects a conflicting or unlabelled phone in a multi-line block', () => {
 assert.equal(extract(contactPage.replace('>031-490990</a>', '>031-490991</a>'), orgnr, source, website), null);
 assert.equal(extract(contactPage.replace('<strong>Telefon:</strong>', ''), orgnr, source, website), null);
 assert.equal(extract(contactPage.replace('556037-1683', '556001-1248'), orgnr, source, website), null);
});
