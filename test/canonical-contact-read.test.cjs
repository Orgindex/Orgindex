'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {readCanonicalContacts} = require('../scripts/read-canonical-contact-pilot.cjs');
const n = Date.parse('2026-12-14T01:00Z');
const id = '5593776528';
const row = {orgnr:id, phone:'0101234567', phone_uri:'tel:+46101234567',
  phone_source_name:'Officiell företagswebb', phone_source_url:'https://example.com/kontakt',
  phone_origin:'verified_site', phone_verified_at:'2026-12-13', phone_marketing_block_type:1,
  website_url:'https://example.com', website_source_name:'Officiell företagswebb',
  website_source_url:'https://example.com', website_verified_at:'2026-12-12', website_origin:'verified_site'};
function fake(rows) {
  const calls = [];
  return {calls, query:async (sql,args)=> {calls.push([sql,args]); if (sql.includes('WHERE orgnr')) {
    if (rows instanceof Error) throw rows;
    return {rows};
  } }};
}
test('snapshot uses one parameterized lookup for the two exact companies in a read-only transaction',async()=>{
  const db=fake([row]);const result=await readCanonicalContacts(db,n);
  assert.deepEqual(db.calls.map(([sql])=>sql.trim().split(/\s+/).slice(0,2).join(' ')),['BEGIN READ','SET LOCAL','SELECT orgnr,','COMMIT']);
  assert.deepEqual(db.calls[2][1],[['5568257850',id]]);
  assert.equal(result.profiles[id].contactInfo.phoneUrl,'tel:+46101234567');
  assert.equal(result.profiles[id].contactInfo.website,'https://example.com/');
  assert.equal(result.profiles[id].publicationCheck,'neon-read-only-contact-v1');
  assert.equal(Object.keys(result.profiles).length,1);
});
test('withdrawn or ambiguous phone is not republished; website remains independent',async()=>{
  for (const v of [null,2,3]) {
    const out=await readCanonicalContacts(fake([{...row,phone_marketing_block_type:v}]),n);
    assert.deepEqual(out.profiles[id].contactInfo.sources.flatMap(s=>s.fields),['website']);
    assert.equal(out.profiles[id].contactInfo.phoneUrl,null);
    assert.ok(out.profiles[id].contactInfo.website);
  }
  assert.deepEqual((await readCanonicalContacts(fake([]),n)).profiles,{});
});
test('failed lookup, unexpected id and duplicate roll back, no snapshot',async()=>{
  for (const rows of [new Error('timeout'),[{...row,orgnr:'9999999999'}],[row,row]]) {
    const db=fake(rows);
    await assert.rejects(readCanonicalContacts(db,n));
    assert.equal(db.calls.at(-1)[0],'ROLLBACK');
  }
});
