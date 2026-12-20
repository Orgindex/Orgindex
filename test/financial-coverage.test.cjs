'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {render}=require('../lib/canonical-company.cjs');

const template=fs.readFileSync(require.resolve('../foretag.html'),'utf8');
const orgnr='5565919106';
const path='/bolag/foretag/'+orgnr;
const account=(periodEnd,netRevenue='1000000',netProfit='1000',periodStart=null)=>({periodStart,periodEnd,netRevenue,netProfit});

class Node {
 constructor(tag, text=''){this.tag=tag;this.textContent=text;this.children=[];this.attrs={};this.style={};}
 append(...children){this.children.push(...children);}
 replaceChildren(){this.children=[];}
 setAttribute(key,value){this.attrs[key]=value;}
 removeAttribute(key){delete this.attrs[key];}
 getAttribute(key){return this.attrs[key];}
 addEventListener(){}
 createTHead(){return this.add('thead');}
 createTBody(){return this.add('tbody');}
 insertRow(){return this.add('tr');}
 insertCell(){return this.add('td');}
 add(tag){const child=new Node(tag);this.append(child);return child;}
}
const collect=(node,tag)=>typeof node==='string'?[]:[...(node.tag===tag?[node]:[]),...node.children.flatMap(child=>collect(child,tag))];

function hydrate(accounts, serverHistory) {
 const ids=new Map();
 if (serverHistory) {
  const chart=new Node('financial-chart');
  chart.append(serverHistory);
  chart.querySelector=selector=>selector==='[data-company-account-history]' ? serverHistory : null;
  ids.set('financial-chart',chart);
 }
 const document={
  createElement:tag=>new Node(tag),
  createElementNS:(_,tag)=>new Node(tag),
  getElementById(id){if(!ids.has(id))ids.set(id,new Node(id));return ids.get(id);}
 };
 const context={document, accounts, showCompanyOverview:()=>{}};
 const showFinancial=template.slice(template.indexOf('function showFinancial('),template.indexOf('function exactOverviewAmount('));
 const financialBranch=template.slice(template.indexOf('const inMillions ='),template.indexOf('document.title=d.name+'));
 vm.runInNewContext(showFinancial+'\n'+financialBranch,context);
 return ids;
}

const cases=[
 ['Elcirkeln: 2025 only',[account('2025-12-31','8245427','-693136')],'1 bokslutsperiod visas (2025-12)'],
 ['young company: partial first year and one full year',[account('2025-12-31'),account('2024-12-31','792092','72879','2024-05-14')],'2 bokslutsperioder visas (2024-12–2025-12)'],
 ['interior gaps',[account('2025-12-31'),account('2022-12-31'),account('2021-12-31'),account('2020-12-31')],'4 bokslutsperioder visas (2020-12–2025-12)'],
 ['verified period older than ten calendar years',[account('2025-12-31'),account('2014-12-31')],'2 bokslutsperioder visas (2014-12–2025-12)'],
 ['two separate periods in one year',[account('2025-12-31'),account('2025-06-30')],'2 bokslutsperioder visas (2025-06–2025-12)'],
 ['zero is a reported amount',[account('2025-12-31'),account('2020-12-31','0')],'2 bokslutsperioder visas (2020-12–2025-12)']
];

for(const [name,accounts,summary] of cases){
 test(name,()=>{
  const {html,snapshot}=render(template,path,{orgnr,name,annualAccounts:accounts});
  assert.ok(html.includes('id="financial-coverage">'+summary));
  assert.equal(snapshot.annualAccounts.length,accounts.length);
  assert.ok(html.includes('rel="canonical" href="https://www.orgindex.se'+path+'"'));
  const serverRows=html.match(/<tbody>([\s\S]*?)<\/tbody>/)[1];
  for(const a of accounts)assert.ok(serverRows.includes('<th scope="row">'+a.periodEnd+'</th>'));
  const ids=hydrate(accounts), chart=ids.get('financial-chart'), coverage=ids.get('financial-coverage');
  assert.equal(coverage.hidden,false);
  assert.ok(coverage.textContent.startsWith(summary));
  const table=collect(chart,'tbody')[0];
  assert.deepEqual(table.children.map(row=>row.children[0].textContent),accounts.map(a=>a.periodEnd));
  if(name==='interior gaps')assert.ok(collect(chart,'dd').some(dd=>dd.textContent.includes('Saknas: 2023, 2024')));
  if(name==='zero is a reported amount')assert.equal(table.children[1].children[1].textContent,'0 Mkr');
 });
}
test('no account history means no coverage claim',()=>{
 const {html}=render(template,path,{orgnr,name:'Exempel AB'});
 assert.ok(html.includes('id="financial-coverage" hidden></p>'));
 assert.ok(html.includes('Bokslutsuppgifter saknas ännu'));
});
test('the chart keeps the complete server-rendered account table when JavaScript runs',()=>{
 const table=new Node('table');
 const ids=hydrate([account('2025-12-31')],table);
 assert.deepEqual(collect(ids.get('financial-chart'),'table'),[table]);
});
