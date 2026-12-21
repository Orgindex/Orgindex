const test=require('node:test');
const assert=require('node:assert/strict');
const {resolveKnown,extract,publicV4}=require('../lib/profile-queue-source');
const {evidence,complete,runBatch}=require('../lib/profile-queue-core');
const row={orgnr:'5569579757',website_url:'https://www.ijakt.se/',website_origin:'verified_site',website_source_url:'https://www.ijakt.se/index.php/om-oss/om-ifiske-jighead',phone:null,phone_origin:null,phone_marketing_block_type:1,company_status:null};
const html='<p>Organisationsnummer: 556957-9757</p><a href="tel:01373330">Telefon: 01373330</a>';
const facts='<p>Företagsfakta</p><ul><li>Organisationsnummer: 556957-9757</li><li>Kontakt: e-post eller 013-73330</li></ul>';
const parse=x=>extract(x,row.orgnr,row.website_source_url,row.website_url);
test('verified evidence first',async()=>{const calls=[];const e=await resolveKnown(row,async u=>{calls.push(u);return u===row.website_source_url?html:''});assert.deepEqual(calls,[row.website_source_url]);assert.ok(evidence(row,e));});
test('other domains and unverified evidence not fetched',async()=>{for(const r of [{...row,website_source_url:'https://other.example/contact'},{...row,website_origin:'registry'}]){const calls=[];await resolveKnown(r,async u=>{calls.push(u);return ''});assert.equal(calls.length,7);assert.ok(calls.every(u=>u.startsWith(row.website_url)));assert.ok(!calls.includes(r.website_source_url));}});
test('known sites use a linked public contact page within the original request limit',async()=>{
 const company={...row,website_source_url:null};
 const firstParty=row.website_url+'kontakta-ijakt/';
 const linked=`<a href="https://other.example/kontakta-ijakt/">Kontakt</a>
  <a href="/kontakta-ijakt/?action=checkout">Kontakt</a>
  <a href="/kontakta-ijakt/">Kontakta iJakt</a><a href="/sv/contact/">Contact</a>`;
 const calls=[];
 const found=await resolveKnown(company,async url=>{
  calls.push(url);
  if(url===row.website_url)return linked;
  return url===firstParty?html:'';
 });
 assert.equal(found.source,firstParty);
 assert.deepEqual(calls,[row.website_url+'kontakt',row.website_url+'kontakta-oss',row.website_url,firstParty]);
 calls.length=0;
 await resolveKnown(company,async url=>{calls.push(url);return url===row.website_url?linked:''});
 assert.equal(calls.length,7);
 assert.equal(new Set(calls).size,7);
 assert.ok(calls.every(url=>url.startsWith(row.website_url)&&!url.includes('?')));
});
test('an exact company can corroborate an existing registry landline alongside unlabelled staff links',()=>{
 const company='<p>VAT: SE556957975701</p><a href="tel:01373330">013-73330</a><a href="tel:0701234567">Medarbetare</a>';
 const result=extract(company,row.orgnr,row.website_source_url,row.website_url,'013-73330');
 assert.equal(result.phone,'013-73330');
 assert.equal(extract(company,row.orgnr,row.website_source_url,row.website_url),null);
 assert.equal(extract(company+'<p>Växel: 031-7245428</p>',row.orgnr,row.website_source_url,row.website_url,'013-73330'),null);
 assert.equal(extract(company.replace('5569579757','5569592057'),row.orgnr,row.website_source_url,row.website_url,'013-73330'),null);
});
test('a labelled switchboard in the company facts works without a telephone link',()=>{
 const company='<p>Org.nr 556957–9757</p><dl><dt>Växel</dt><dd>013-73330</dd></dl>';
 assert.equal(parse(company).phone,'+461373330');
 assert.equal(parse(company+'<dl><dt>Växel</dt><dd>031-7245428</dd></dl>'),null);
});
test('spaced organisation numbers verify the same company and still detect other companies',()=>{
 for(const separator of [' – ', ' - ', '&nbsp;&ndash;&nbsp;', '&#xA0;&#8211;&#160;']){
  const company=`<p>Organisationsnummer</p><p>556957${separator}9757</p><p>Telefon: 013-73330</p>`;
  assert.equal(parse(company).phone,'+461373330');
  assert.equal(parse(company.replace('9757','2057')),null);
  assert.equal(parse(company+'<p>Org.nr 556959 – 2057</p>'),null);
 }
});
test('a multiline customer service section can corroborate an existing registry phone',()=>{
 const company='<p><strong>Kundtjänst<br /></strong>Telefon: 013-73330<br />E-post: info@example.se</p>'
  +'<p><strong>Organisationsnummer</strong><br />556957 – 9757</p><a href="tel:0701234567">Medarbetare</a>';
 const registered='013-73330';
 const check=page=>extract(page,row.orgnr,row.website_source_url,row.website_url,registered);
 assert.equal(check(company).phone,registered);
 assert.equal(parse(company),null);
 assert.equal(check(company.replace('Kundtjänst','Personlig kontakt')),null);
 assert.equal(check(company.replace('E-post:', 'Telefon: 031-7245428<br />E-post:')),null);
});
test('ambiguity, wrong orgnr, mobile and protected existing contacts rejected',()=>{assert.equal(parse(html.replace('556957-9757','556959-2057')),null);assert.equal(parse(html+'<a href="tel:0317245428">Telefon</a>'),null);assert.equal(parse(html.replaceAll('01373330','0701234567')),null);const e=parse(html);assert.equal(evidence({...row,phone_marketing_block_type:0},e),null);assert.equal(evidence({...row,phone:'0317245428',phone_origin:'verified_site'},e),null);assert.equal(evidence({...row,company_status:9},e),null);});
test('private IPs blocked',()=>{for(const ip of ['127.0.0.1','10.1.1.1','192.168.1.1','169.254.169.254','100.64.0.1','::1'])assert.equal(publicV4(ip),false);assert.equal(publicV4('8.8.8.8'),true)});
test('a matching registry number becomes verified without replacing an already verified number',()=>{
 const direct=parse(html);
 assert.equal(evidence({...row,phone:'013-73330',phone_origin:'registry'},direct).writePhone,true);
 assert.equal(evidence({...row,phone:'013-73330',phone_origin:'verified_site'},direct).writePhone,false);
 assert.equal(evidence({...row,phone:'013-73330',phone_origin:'registry'},{...direct,replacementProof:false}).writePhone,false);
});
test('business facts: one general landline only',()=>{assert.equal(parse(facts).phone,'013-73330');for(const invalid of [facts.replace('Företagsfakta','Kontaktperson'),facts.replace('013-73330','070-1234567'),facts.replace('e-post eller','031-7245428 eller'),facts+'<a href="tel:0317245428">Ring</a>',facts.replace('556957-9757','556959-2057')])assert.equal(parse(invalid),null);});
test('save and verify through mocked adapter',async()=>{const saved=[],verified=[];const r=await runBatch({cursor:'0000000000',pending:[]},{load:async()=>[row],resolve:async()=>parse(html),save:async x=>{saved.push(x);return {changed:true}},publicRead:async()=>({orgnr:row.orgnr,contactInfo:{phone:'01373330',website:row.website_url},annualAccounts:[{periodEnd:'2025-12-31',netRevenue:'13744379',netProfit:'5002559'}]}),recordVerified:async id=>{verified.push(id);return true}});assert.equal(r.saved,1);assert.equal(r.verified,1);assert.equal(r.pending.length,0);assert.equal(r.cursor,row.orgnr);assert.equal(saved.length,1);assert.deepEqual(verified,[row.orgnr]);});
test('missing financials cannot be complete',()=>{assert.equal(complete({orgnr:row.orgnr,contactInfo:{phone:'01373330',website:row.website_url},annualAccounts:[]},{...row,phone:'01373330',website:row.website_url}),false)});

test('network retry does not discard other parallel work; invalid IDs advance cursor',async()=>{
 const rows=[row,{...row,orgnr:'5569592057'},{...row,orgnr:'5569592058'}];
 const r=await runBatch({cursor:'0000000000',pending:[]},{load:async()=>rows,resolve:async x=>{if(x.orgnr===row.orgnr)throw Error('timeout');return {orgnr:x.orgnr,exactOrg:true,publicPrimary:true,website:x.website_url,source:x.website_source_url,phone:'0317245428'}},save:async()=>({changed:true}),publicRead:async()=>null,recordVerified:async()=>false});
 assert.deepEqual(r.receipts.map(x=>x.status),['retry','saved','invalid']);assert.equal(r.saved,1);assert.equal(r.cursor,'5569592058');
});
test('database save failure propagates for transaction rollback',async()=>{await assert.rejects(runBatch({cursor:'0000000000',pending:[]},{load:async()=>[row],resolve:async()=>parse(html),save:async()=>{throw Error('db failure')},publicRead:async()=>null,recordVerified:async()=>false}),/db failure/)});

test('explicit switchboard text and phone link agree before accepting the page',()=>{
 const org='<p>Org. 556957-9757</p>';
 const labelled='<p><strong>Växel:</strong> <a href="tel:01373330">013-73330</a></p>';
 assert.equal(parse(org+labelled).phone,'01373330');
 assert.equal(parse(org+'<p>Växel: 013-73330</p>').phone,'013-73330');
 assert.equal(parse(org+labelled+'<p>Telefon: 013-73330</p>').phone,'01373330');
 for(const conflict of [
  '<a href="tel:01373330">Telefon: 0317245428</a>',
  '<p>Växel: <a href="tel:01373330">031-7245428</a></p>',
  '<a href="tel:01373330xxx">Telefon: 0317245428</a>',
  '<p>Telefon: 031-7245428</p>',
  '<p>Växel: 031-7245428</p>'
 ]) assert.equal(parse(org+labelled+conflict),null,conflict);
});
