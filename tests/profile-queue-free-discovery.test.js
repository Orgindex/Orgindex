const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const core = require('../lib/profile-queue-core');
const {resolveFreeWebsite} = require('../lib/profile-queue-source');
const {searchSerper} = require('../lib/profile-queue-discovery');

const company = {
 orgnr:'5569206310',name:'Testpower AB',website_url:null,
 phone:'08-1234567',phone_origin:'registry',phone_marketing_block_type:1
};
const homepage = 'https://testpower.se/';

test('exact organisation number on the official contact page fills only the missing website',async()=>{
 const visited=[];
 const result=await resolveFreeWebsite(company,async url=>{
  visited.push(url);
  return url===homepage?'<main>Testpower</main>':'<p>Org.nr: 556920-6310</p>';
 });
 assert.deepEqual(visited,[homepage,homepage+'kontakt/']);
 const verified=core.evidence(company,result);
 assert.equal(verified.website,homepage);
 assert.equal(verified.source,homepage+'kontakt/');
 assert.equal(verified.writeWebsite,true);
 assert.equal(verified.writePhone,false);
 assert.equal(verified.phone,company.phone);
});

test('a different or hidden organisation number does not verify a website',async()=>{
 for(const html of [
  '<p>Org.nr 559269-8475</p>',
  '<p>Org.nr 556920-6310</p><p>Org.nr 559269-8475</p>',
  '<script>Org.nr 556920-6310</script>',
  '<!-- Org.nr 556920-6310 -->'
 ]){
  assert.equal(await resolveFreeWebsite(company,async()=>html),null);
 }
});

test('a conflicting homepage stops the check even if the contact page would match',async()=>{
 let accesses=0;
 assert.equal(await resolveFreeWebsite(company,async()=>{
  accesses++;
  return accesses===1?'<p>Org.nr 559269-8475</p>':'<p>Org.nr 556920-6310</p>';
 }),null);
 assert.equal(accesses,1);
});

test('blocked numbers and an existing website are left alone',async()=>{
 const reader=()=>assert.fail('unexpected network request');
 assert.equal(await resolveFreeWebsite({...company,phone_marketing_block_type:2},reader),null);
 assert.equal(await resolveFreeWebsite({...company,website_url:homepage},reader),null);
});

test('a successful root response may prove the identity with a Swedish VAT number',async()=>{
 const result=await resolveFreeWebsite(company,async url=>{
  assert.equal(url,homepage);
  return '<p>VAT: SE556920631001</p>';
 });
 assert.equal(result.source,homepage);
});

test('a linked about page can supply the organisation number',async()=>{
 const result=await resolveFreeWebsite(company,async url=>{
  if(url===homepage)return '<nav><a href="/om-oss">Om oss</a></nav>';
  assert.equal(url,homepage+'om-oss');
  return '<p>Org.nr 556920-6310</p>';
 });
 assert.equal(result.source,homepage+'om-oss');
});

test('a company with both contacts missing can receive the verified pair',async()=>{
 const missing={...company,phone:null,phone_origin:null};
 const visited=[];
 const result=await resolveFreeWebsite(missing,async url=>{
  visited.push(url);
  if(url===homepage)return '<p>Org.nr 556920-6310</p>';
  return '<p>Org.nr 556920-6310</p><p><a href="tel:+4681234567">Växel</a></p>';
 });
 assert.deepEqual(visited,[homepage,homepage+'kontakt/']);
 const proof=core.evidence(missing,result);
 assert.equal(proof.website,homepage);
 assert.equal(proof.source,homepage+'kontakt/');
 assert.equal(proof.phoneUri,'tel:+4681234567');
 assert.equal(proof.writeWebsite,true);
 assert.equal(proof.writePhone,true);
});

test('known public contact links can be followed on a www-only site',async()=>{
 const missing={...company,phone:null,phone_origin:null};
 const www='https://www.testpower.se/';
 const contact=www+'sv/page/kontaktuppgifter';
 const visited=[];
 const result=await resolveFreeWebsite(missing,async url=>{
  visited.push(url);
  if(url===homepage)throw Object.assign(Error('name not found'),{code:'ENOTFOUND'});
  if(url===www)return '<a href="/om-oss">Om oss</a><a href="/sv/page/kontaktuppgifter">Kontaktuppgifter</a>';
  assert.equal(url,contact);
  return '<p>Org-nr: 556920-6310</p><p>Telefon: 08-1234567</p>';
 });
 assert.deepEqual(visited,[homepage,www,contact]);
 assert.equal(core.evidence(missing,result).source,contact);
});

test('contact navigation stays on the checked host and rejects action URLs',async()=>{
 const visited=[];
 const result=await resolveFreeWebsite(company,async url=>{
  visited.push(url);
  return url===homepage?
   '<a href="https://other.example/kontakt">Kontakt</a><a href="/kontakt?logout=1">Kontakt</a>'+
   '<!-- <a href="/kontaktuppgifter">Kontakt</a> -->':
   '<p>Org.nr 556920-6310</p>';
 });
 assert.deepEqual(visited,[homepage,homepage+'kontakt/']);
 assert.equal(result.source,homepage+'kontakt/');
});

test('the free lookup cannot fill both fields from split, ambiguous or personal evidence',async()=>{
 const missing={...company,phone:null,phone_origin:null};
 const identity='<p>Org.nr 556920-6310</p>';
 for(const html of [
  '<a href="tel:+4681234567">Växel</a>',
  identity+'<a href="tel:+46701234567">Växel</a>',
  identity+'<a href="tel:+4681234567">Växel</a><a href="tel:+4687654321">Telefon</a>',
  identity+'<a href="tel:+4681234567">Anna</a>',
  identity
 ]){
  assert.equal(await resolveFreeWebsite(missing,async url=>url===homepage?identity:html),null);
 }
 assert.equal(await resolveFreeWebsite({...missing,phone_marketing_block_type:2},()=>{
  assert.fail('unexpected network request');
 }),null);
});

test('Serper credit errors retain their own classification',async()=>{
 await assert.rejects(searchSerper(company,async()=>({
  ok:false,status:400,text:async()=>JSON.stringify({message:'Not enough credits'})
 }),'test-key'),/serper_credit_pause/);
 await assert.rejects(searchSerper(company,()=>assert.fail('credit cooldown was ignored'),'test-key'),/serper_credit_pause/);
});

test('a credit error keeps normal scheduling and the next step saves verified free evidence',async()=>{
 let state={cursor:'0000000000',last_step:0,enabled:true,receipt:{}};
 let paidCalls=0;
 let saved;
 let delay;
 const dependencies={
  pg:{Client:class{}},
  '@vercel/queue':{QueueClient:class{}},
  './profile-queue-core':core,
  './profile-queue-public':require('../lib/profile-queue-public'),
  './profile-queue-source':{
   resolveKnown:async()=>null,
   resolveFreeWebsite:async row=>resolveFreeWebsite(row,async()=>'<p>Org.nr 556920-6310</p>')
  },
  './profile-queue-sql':{SELECT_PUBLISHED:'WHERE ct.phone_marketing_block_type=1',SAVE:'SAVE',HOLD:'HOLD',RETRY:'RETRY'},
  './profile-queue-discovery':{
   discoverSites:async()=>new Map(),
   resolveWithDiscovery:async (row,discovered,resolver,search)=>search(row),
   searchSerper:async()=>{paidCalls++;throw Error('serper_credit_pause')}
  },
  './profile-queue-published':{
   readPublishedIds:async()=>[],
   position:()=>({cursor:'0000000000',pass:'preferred'}),
   findPublishedCandidates:async()=>({
    rows:[company],checked:1,pages:1,exhausted:false,next:{cursor:company.orgnr,pass:'preferred'}
   })
  }
 };
 const source=fs.readFileSync(require.resolve('../lib/profile-queue-service'),'utf8');
 const exported={exports:{}};
 vm.runInNewContext(source,{
  require:name=>dependencies[name],module:exported,process:{env:{SERPER_API_KEY:'test-key'}}
 });
 const {PROD,processStep}=exported.exports;
 const cfg={...PROD,groupsPerStep:1};
 const client={query:async (sql,args)=>{
  if(sql.includes('pg_try_advisory_xact_lock'))return {rows:[{locked:true}]};
  if(sql.includes('FOR UPDATE'))return {rows:[state]};
  if(sql.startsWith('UPDATE orgindex_profile_queue_state')){
   delay=args[4];
   state={cursor:args[1],last_step:args[2],enabled:args[3],receipt:JSON.parse(args[5])};
   return {rows:[state]};
  }
  if(sql==='SAVE'){saved=args;return {rowCount:1}}
  assert.ok(['BEGIN','COMMIT','RETRY'].includes(sql),sql);
  return {rows:[]};
 }};
 const first=await processStep(client,cfg,{job:cfg.job,step:1});
 assert.equal(first.receipt.discoveryFailed,false);
 assert.equal(first.receipt.errors.serper_credits,1);
 assert.equal(delay,cfg.delay);
 assert.ok(first.receipt.serperResumeAt>Date.now());
 assert.equal(first.receipt.saved,0);
 const second=await processStep(client,cfg,{job:cfg.job,step:2});
 assert.equal(second.receipt.freeWebsiteMatches,1);
 assert.equal(second.receipt.saved,1);
 assert.equal(paidCalls,1);
 assert.deepEqual(Array.from(saved).slice(3,8),[homepage,homepage,company.phone,false,true]);
});
