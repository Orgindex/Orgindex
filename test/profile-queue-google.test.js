const assert=require('node:assert/strict');
const {test}=require('node:test');
const {query,candidates,searchGoogle}=require('../lib/profile-queue-google');
test('query uses name and city',()=>assert.equal(query({name:'Exempel AB',city:'Lerum'}),'Exempel AB Lerum officiell hemsida'));
test('rejects directories and unsafe URLs',()=>assert.deepEqual(candidates({organic:[{link:'https://www.allabolag.se/a'},{link:'http://example.se'},{link:'https://example.se/contact'}]}),['https://example.se/']));
test('missing key makes no requests',async()=>assert.equal((await searchGoogle({name:'Test AB'},()=>{throw Error('unexpected')},'')).status,'not_configured'));
test('Google results remain unverified candidates',async()=>{const r=await searchGoogle({name:'Test AB'},async()=>({ok:true,text:async()=>JSON.stringify({organic:[{link:'https://test.se/about'}]})}),'test-key');assert.equal(r.status,'candidates_only');assert.deepEqual(r.urls,['https://test.se/'])});
