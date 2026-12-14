const test=require('node:test');
const assert=require('node:assert/strict');
const {resolveKnown,extract,publicV4}=require('../lib/profile-queue-source');
const {evidence,complete,runBatch}=require('../lib/profile-queue-core');
const row={orgnr:'5569579757',website_url:'https://www.ijakt.se/',website_origin:'verified_site',website_source_url:'https://www.ijakt.se/index.php/om-oss/om-ifiske-jighead',phone:null,phone_origin:null,phone_marketing_block_type:1,company_status:null};
const html='<p>Organisationsnummer: 556957-9757</p><a href="tel:01373330">Telefon: 01373330</a>';
const facts='<p>Företagsfakta</p><ul><li>Organisationsnummer: 556957-9757</li><li>Kontakt: e-post eller 013-73330</li></ul>';
const parse=x=>extract(x,row.orgnr,row.website_source_url,row.website_url);
test('verified evidence first',async()=>{const calls=[];const e=await resolveKnown(row,async u=>{calls.push(u);return u===row.website_source_url?html:''});assert.deepEqual(calls,[row.website_source_url]);assert.ok(evidence(row,e));});
test('other domains and unverified evidence not fetched',async()=>{for(const r of [{...row,website_source_url:'https://other.example/contact'},{...row,website_origin:'registry'}]){const calls=[];await resolveKnown(r,async u=>{calls.push(u);return ''});assert.equal(calls.length,3);assert.ok(calls.every(u=>u.startsWith(row.website_url)));assert.ok(!calls.includes(r.website_source_url));}});
test('ambiguity, wrong orgnr, mobile and protected existing contacts rejected',()=>{assert.equal(parse(html.replace('556957-9757','556959-2057')),null);assert.equal(parse(html+'<a href="tel:0317245428">Telefon</a>'),null);assert.equal(parse(html.replaceAll('01373330','0701234567')),null);const e=parse(html);assert.equal(evidence({...row,phone_marketing_block_type:0},e),null);assert.equal(evidence({...row,phone:'0317245428',phone_origin:'verified_site'},e),null);assert.equal(evidence({...row,company_status:9},e),null);});
test('private IPs blocked',()=>{for(const ip of ['127.0.0.1','10.1.1.1','192.168.1.1','169.254.169.254','100.64.0.1','::1'])assert.equal(publicV4(ip),false);assert.equal(publicV4('8.8.8.8'),true)});
test('business facts: one general landline only',()=>{assert.equal(parse(facts).phone,'013-73330');for(const invalid of [facts.replace('Företagsfakta','Kontaktperson'),facts.replace('013-73330','070-1234567'),facts.replace('e-post eller','031-7245428 eller'),facts+'<a href="tel:0317245428">Ring</a>',facts.replace('556957-9757','556959-2057')])assert.equal(parse(invalid),null);});
test('save and verify through mocked adapter',async()=>{const saved=[],verified=[];const r=await runBatch({cursor:'0000000000',pending:[]},{load:async()=>[row],resolve:async()=>parse(html),save:async x=>{saved.push(x);return {changed:true}},publicRead:async()=>({orgnr:row.orgnr,contactInfo:{phone:'01373330',website:row.website_url},annualAccounts:[{periodEnd:'2025-12-31',netRevenue:'13744379',netProfit:'5002559'}]}),recordVerified:async id=>{verified.push(id);return true}});assert.equal(r.saved,1);assert.equal(r.verified,1);assert.equal(r.pending.length,0);assert.equal(r.cursor,row.orgnr);assert.equal(saved.length,1);assert.deepEqual(verified,[row.orgnr]);});
test('missing financials cannot be complete',()=>{assert.equal(complete({orgnr:row.orgnr,contactInfo:{phone:'01373330',website:row.website_url},annualAccounts:[]},{...row,phone:'01373330',website:row.website_url}),false)});

test('network retry does not discard other parallel work; invalid IDs advance cursor',async()=>{
 const rows=[row,{...row,orgnr:'5569592057'},{...row,orgnr:'5569592058'}];
 const r=await runBatch({cursor:'0000000000',pending:[]},{load:async()=>rows,resolve:async x=>{if(x.orgnr===row.orgnr)throw Error('timeout');return {orgnr:x.orgnr,exactOrg:true,publicPrimary:true,website:x.website_url,source:x.website_source_url,phone:'0317245428'}},save:async()=>({changed:true}),publicRead:async()=>null,recordVerified:async()=>false});
 assert.deepEqual(r.receipts.map(x=>x.status),['retry','saved','invalid']);assert.equal(r.saved,1);assert.equal(r.cursor,'5569592058');
});
test('database save failure propagates for transaction rollback',async()=>{await assert.rejects(runBatch({cursor:'0000000000',pending:[]},{load:async()=>[row],resolve:async()=>parse(html),save:async()=>{throw Error('db failure')},publicRead:async()=>null,recordVerified:async()=>false}),/db failure/)});

// Explicit contact formats and conflicting display/URI regression cases.
for(const [label,html,want] of [["org dot + explicit tel","<p>Org. 556534-8793</p><a href=\"tel:069120580\">Tel. 0691-205 80</a>",true],["mismatched visible vs href","<p>Organisationsnummer: 556534-8793</p><a href=\"tel:069120580\">Telefon: 0317245428</a>",false],["same normalized visible vs href","<p>Organisationsnummer: 556534-8793</p><a href=\"tel:+4669120580\">Telefon: 0691-205 80</a>",true],["standalone switchboard","<p>Org. 556534-8793</p><p>Växel: 0691-205 80</p>",true],["plain explicit mobile held","<p>Org. 556534-8793</p><p>Växel: 0701234567</p>",false],["person-labelled block held","<p>Org. 556534-8793</p><p>Anna Andersson Växel: 0691-205 80</p>",false],["two switchboards held","<p>Org. 556534-8793</p><p>Växel: 0691-205 80</p><p>Växel: 0317245428</p>",false],["conflicting general phone held","<p>Org. 556534-8793</p><p>Växel: 0691-205 80</p><p>Telefon: 0317245428</p>",false],["same general and switchboard","<p>Org. 556534-8793</p><p>Växel: 0691-205 80</p><p>Telefon: 069120580</p>",true],["wrong org held","<p>Org. 556534-9757</p><p>Växel: 0691-205 80</p>",false],["multiple org held","<p>Org. 556534-8793</p><p>Org nr 556957-9757</p><p>Växel: 0691-205 80</p>",false],["multiple links held","<p>Organisationsnummer: 556534-8793</p><a href=\"tel:069120580\">Telefon</a><a href=\"tel:0317245428\">Kontakt</a>",false],["existing explicit link","<p>Organisationsnummer: 556534-8793</p><a href=\"tel:069120580\">Telefon: 069120580</a>",true],["conflict hold","<p>Org. 556534-8793</p><p>Bolaget är nedlagd</p><p>Växel: 0691-205 80</p>",false]])test(label,()=>{const e=extract(html,'5565348793','https://example.se/kontakt','https://example.se/');assert.equal(!!(e&&!e.conflict),want)});

// A duplicate correct tel link must not conceal a contradictory visible number.
test('contradictory duplicate href and labelled block held',()=>{
 const org='<p>Org. 556534-8793</p>';
 const good='<a href="tel:069120580">Telefon: 0691-205 80</a>';
 const parse=x=>extract(org+x,'5565348793','https://example.se/kontakt','https://example.se/');
 assert.ok(parse(good));
 assert.equal(parse(good+'<a href="tel:069120580">Telefon: 0317245428</a>'),null);
 assert.equal(parse(good+'<p>Telefon: <a href="tel:069120580">0317245428</a></p>'),null);
 assert.ok(parse('<p>Telefon: <a href="tel:069120580">0691-205 80</a></p>'));
});

test('bounded first-party contact navigation rejects unsafe and ambiguous links',()=>{
 const {contactLinks}=require('../lib/profile-queue-source');
 const base='https://example.se/';
 assert.deepEqual(contactLinks('<a href="/sida/kontakta-oss">Kontakta oss</a>',base),['https://example.se/sida/kontakta-oss']);
 assert.deepEqual(contactLinks('<a href="/en/contact"><span>Contact us</span></a>',base),['https://example.se/en/contact']);
 assert.deepEqual(contactLinks('<a href="https://www.example.se/kontakt">Kontakt</a>',base),['https://www.example.se/kontakt']);
 for(const href of ['https://evil.se/kontakt','//127.0.0.1/contact','http://example.se/contact','https://example.se:8443/contact','/contact?redirect=https://evil.se'])assert.deepEqual(contactLinks('<a href="'+href+'">Kontakt</a>',base),[]);
 for(const x of ['<!--<a href="/kontakt">Kontakt</a>-->','<a data-href="/kontakt">Kontakt</a>','<a href="/one">Kontaktperson</a>','<a href="/one">Kontakt</a><a href="/two">Contact</a><a href="/three">Kundservice</a>'])assert.deepEqual(contactLinks(x,base),[]);
});
test('resolver uses actual contact navigation, still requires exact orgnr and caps page requests',async()=>{
 const r={...row,website_url:'https://example.se/',website_source_url:'https://example.se/'};
 const calls=[];const nav='<a href="/sida/kontakta-oss">Kontakta oss</a>';
 const result=await resolveKnown(r,async u=>{calls.push(u);return u===r.website_url?nav:u.endsWith('/sida/kontakta-oss')?html:''});
 assert.deepEqual(calls,[r.website_url,'https://example.se/sida/kontakta-oss']);assert.ok(evidence(r,result));
 const misses=[];assert.equal(await resolveKnown(r,async u=>{misses.push(u);return u===r.website_url?nav:html.replace('556957-9757','556959-2057')}),null);assert.ok(misses.length<=4);
});

// Actual href attributes and mixed link/plain-text ambiguity.
for(const [label,html,want] of [["data-href","<p>Org. 556534-8793</p><a data-href=\"tel:069120580\">Telefon</a>",false],["quoted fake href","<p>Org. 556534-8793</p><a title=' href=\"tel:069120580\"'>Telefon</a>",false],["duplicate href","<p>Org. 556534-8793</p><a href=\"tel:069120580\" href=\"tel:0317245428\">Telefon</a>",false],["contradicting standalone switchboard","<p>Org. 556534-8793</p><a href=\"tel:069120580\">Telefon</a><p>Växel: 0317245428</p>",false],["same standalone switchboard","<p>Org. 556534-8793</p><a href=\"tel:069120580\">Telefon</a><p>Växel: 0691-205 80</p>",true],["valid","<p>Org. 556534-8793</p><a href=\"tel:069120580\">Telefon</a>",true],["other attribute before real href","<p>Org. 556534-8793</p><a title=\"Kontakt\" href=\"tel:069120580\">Telefon</a>",true],["no link, plain switchboard","<p>Org. 556534-8793</p><p>Växel: 0691-205 80</p>",true],["wrong org","<p>Org. 556534-9757</p><a href=\"tel:069120580\">Telefon</a>",false],["contradictory visible","<p>Org. 556534-8793</p><a href=\"tel:069120580\">Telefon: 0317245428</a>",false],["labelled block","<p>Org. 556534-8793</p><p>Telefon: <a href=\"tel:069120580\">0691-205 80</a></p>",true],["unrelated person mobile","<p>Org. 556534-8793</p><a href=\"tel:069120580\">Telefon</a><p>Anna: 0701234567</p>",true],["conflict","<p>Org. 556534-8793</p><p>Bolaget är nedlagd</p><a href=\"tel:069120580\">Telefon</a>",false]])test(label,()=>{const e=extract(html,'5565348793','https://example.se/kontakt','https://example.se/');assert.equal(!!(e&&!e.conflict),want)});
