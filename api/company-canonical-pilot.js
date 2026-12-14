'use strict';

const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {render} = require('../lib/canonical-company.cjs');
const extra = require('./company-seo-extra');
const snapshots = Object.freeze({
  '5568257850': require('../lib/orgindex-canonical-pilot/5568257850.json'),
  '5566781752': require('../lib/orgindex-canonical-pilot/5566781752.json'),
  '5591542633': require('../lib/orgindex-canonical-pilot/5591542633.json'),
  '5593776528': require('../lib/orgindex-canonical-pilot/5593776528.json'),
});
const paths = Object.freeze({
  '5568257850': '/bolag/5568257850',
  '5593776528': '/bolag/foretag/5593776528',
  '5566781752': '/bolag/5566781752',
  '5591542633': '/bolag/foretag/5591542633',
});
let template;
const HOUR = 3600000;
const publicationCheck = 'neon-read-only-contact-v1';
const date = value => typeof value === 'string' ? Date.parse(value) : NaN;

function contactFor(snapshot, now, suppression = {}) {
  const expiry = date(snapshot.contactExpiresAt);
  const observed = date(snapshot.observedAt);
  const fresh = observed <= now && now < expiry && expiry - observed <= 6 * HOUR;
  // Expiry and removals are applied before any markup or embedded JSON is written.
  // Never recover missing contact data from an older snapshot, including sources.
  const c = snapshot.profile.contactInfo || {};
  const phone = fresh && suppression.phone !== true && c.phoneUrl && c.phone;
  const web = fresh && suppression.website !== true && c.website;
  return {
    ...c, phone: phone || null, phoneUrl: phone ? c.phoneUrl : null, website: web || null,
    sources: (c.sources || []).flatMap(s => {
      const fields = (s.fields || []).filter(f => f === 'phone' ? Boolean(phone) : f === 'website' && Boolean(web));
      return fields.length ? [{...s, fields}] : [];
    }),
  };
}

let generated;
function launchContact(id, now, suppression) {
  if (generated === undefined) {
    // Connector data is generated for this Preview build only and never committed.
    try {
      const file = readFileSync(join(__dirname,'../lib/orgindex-canonical-pilot/generated-preview.json'),'utf8');
      generated = Buffer.byteLength(file) <= 64 * 1024 ? JSON.parse(file) : null;
    } catch { generated = null; }
  }
  const record=generated?.version===3 && Object.hasOwn(generated.profiles || {},id) ? generated.profiles[id] : null;
  if (record?.publicationCheck !== publicationCheck) return {phone:null,phoneUrl:null,website:null,sources:[]};
  const dated = field => /^\d{4}-\d{2}-\d{2}$/.test(record.fieldEvidenceDate?.[field] || '');
  return contactFor({...generated,profile:record}, now, {
    phone:suppression.phone === true || !dated('phone'),
    website:suppression.website === true || !dated('website'),
  });
}

function readSuppression(env, id) {
  // A malformed flag fails closed for contact data; private flag contents are not reflected.
  if (!env.ORGINDEX_PILOT_CONTACT_SUPPRESSION) return {};
  try {
    const all = JSON.parse(env.ORGINDEX_PILOT_CONTACT_SUPPRESSION);
    if (!all || typeof all !== 'object' || Array.isArray(all)) throw Error('Invalid suppression');
    const flags = Object.hasOwn(all, id) ? all[id] : {};
    if (!flags || typeof flags !== 'object' || Array.isArray(flags) ||
        Object.entries(flags).some(([k,v])=>!['phone','website'].includes(k) || typeof v !== 'boolean')) throw Error('Invalid flags');
    return flags;
  } catch {
    return {phone:true,website:true};
  }
}

function handler(req, res, env = process.env, now = Date.now()) {
  const end = (status, type, body) => {
    res.statusCode = status;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', type + '; charset=utf-8');
    // This two-company pilot must never be directly indexable or active in production.
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    return res.end(req.method === 'HEAD' ? undefined : body);
  };
  if (!['GET','HEAD'].includes(req.method)) {
    res.setHeader('Allow', 'GET, HEAD');
    return end(405, 'text/plain', 'Metoden stöds inte');
  }
  const id = req.query?.pilot;
  if (typeof id !== 'string' || !Object.hasOwn(paths, id)) return end(404, 'text/plain', 'Sidan hittades inte');
  // Do not change any production route in this preview branch. If invoked there,
  // serve the corresponding pre-pilot implementation without a contact snapshot.
  if (env.VERCEL_ENV !== 'preview') {
    if (id === '5593776528' || id === '5591542633') return extra({method:req.method, query:{orgnr:id}}, res);
    try {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.end(req.method === 'HEAD' ? undefined : readFileSync(join(__dirname,id === '5566781752' ? '../seo-company-pages/5566781752.html' : '../seo-pilot-pages/5568257850.html'),'utf8'));
    } catch { return end(503,'text/plain','Sidan kunde inte öppnas just nu'); }
  }
  try {
    const snapshot = snapshots[id], route = paths[id];
    if (snapshot.version !== 1 || snapshot.route !== route) throw Error('Unexpected snapshot');
    template ||= readFileSync(join(__dirname,'../foretag.html'),'utf8');
    const d = {...snapshot.profile, contactInfo:launchContact(id, now, readSuppression(env,id))};
    const group = ['5593776528','5566781752','5591542633'];
    const exact = p => p?.sni?.replace(/\./g,'') === '43120' && p?.city?.trim().toLocaleLowerCase('sv-SE') === 'lerum' && p?.annualAccounts?.some(a=>a.netRevenue != null && a.netProfit != null);
    if (group.includes(id) && !exact(d)) throw Error('Ineligible exact-match preview');
    const peers = group.includes(id) ? group.filter(peer=>peer!==id && exact(snapshots[peer].profile)).map(peer=>[paths[peer],snapshots[peer].profile.name]) : [];
    return end(200, 'text/html', render(template, route, d, peers).html);
  } catch(error) {
    console.error('Orgindex canonical pilot unavailable:', error.name);
    return end(503, 'text/plain', 'Sidan kunde inte öppnas just nu');
  }
}
module.exports = (req,res) => handler(req,res);
module.exports.handler = handler;
module.exports.contactFor = contactFor;
