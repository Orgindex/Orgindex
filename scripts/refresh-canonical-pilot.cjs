'use strict';

const fs = require('node:fs/promises');
const {join} = require('node:path');
const {project} = require('../lib/canonical-company.cjs');
const bundledContacts = require('../data/verified-company-contacts.json');
const output = join(__dirname, '../lib/orgindex-canonical-pilot/generated-preview.json');
const ids = Object.freeze(['5568257850','5593776528']);
const maxBytes = 64 * 1024;
const ttl = 6 * 60 * 60 * 1000;
const dayMs = 24 * 60 * 60 * 1000;
const maxEvidenceAge = 30 * dayMs;
const publicationCheck = 'preview-no-bundled-contact-and-dated-field-source';

function evidenceDay(value, now) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const ms = Date.parse(value + 'T00:00:00.000Z');
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0,10) !== value) return null;
  const day = Math.floor(now/dayMs)*dayMs;
  return ms <= day && day - ms <= maxEvidenceAge ? value : null;
}

function publishedContact(raw, id, now, fallback = bundledContacts) {
  // The ordinary API does not expose a contact-query success flag. A bundled
  // entry is therefore unsafe even when its returned data looks valid.
  if (Object.hasOwn(fallback, id) || !Array.isArray(raw?.annualAccounts)) return null;
  const c = project(raw,id).contactInfo;
  const entries = c.sources.filter(s => evidenceDay(s.checkedAt,now));
  const evidence = Object.fromEntries(['phone','website'].flatMap(field => {
    const dates = entries.filter(s=>s.fields.includes(field)).map(s=>s.checkedAt).sort();
    return dates.length ? [[field,dates[0]]] : [];
  }));
  const phone = evidence.phone && c.phone && c.phoneUrl;
  const website = evidence.website && c.website;
  const fields = {phone:Boolean(phone),website:Boolean(website)};
  return {
    contactInfo:{...c,phone:phone ? c.phone:null,phoneUrl:phone||null,website:website||null,
      sources:entries.flatMap(s=>{
        const used=s.fields.filter(f=>fields[f]);
        return used.length?[{...s,fields:used}]:[];
      })},
    fieldEvidenceDate:Object.fromEntries(Object.entries(evidence).filter(([f])=>fields[f])),
    publicationCheck,
  };
}

async function readProfile(id, fetcher = fetch) {
  const request = 'https://www.orgindex.se/api/company?' + new URLSearchParams({orgnr:id});
  const response = await fetcher(request, {redirect:'error', signal:AbortSignal.timeout(7000), headers:{Accept:'application/json'}});
  if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json') || !response.body ||
      Number(response.headers.get('content-length')) > maxBytes) throw Error('Profile response rejected');
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) throw Error('Profile response exceeds budget');
    chunks.push(chunk);
  }
  const raw = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if(raw?.orgnr !== id) throw Error('Profile mismatch');
  return raw;
}

async function refresh(fetcher = fetch, now = Date.now(), fallback = bundledContacts) {
  const entries = await Promise.all(ids.map(async id => {
    try {
      if (Object.hasOwn(fallback, id)) return null;
      const record = publishedContact(await readProfile(id,fetcher),id,now,fallback);
      return record ? [id,record] : null;
    } catch (e) {
      // No previous contacts are reused; a failed refresh has no contact fields.
      console.warn('Canonical preview: contact refresh unavailable for ' + id + ' (' + e.name + ')');
      return null;
    }
  }));
  return {
    version:2,
    observedAt:new Date(now).toISOString(),
    contactExpiresAt:new Date(now+ttl).toISOString(),
    profiles:Object.fromEntries(entries.filter(Boolean)),
  };
}

module.exports = {readProfile, refresh, publishedContact, publicationCheck};
if (require.main === module && process.env.VERCEL_ENV === 'preview') {
  // Lazy import prevents the reusable contact validator from creating a module cycle.
  const {refreshPreviewContacts} = require('./read-canonical-contact-pilot.cjs');
  const {Client} = require('pg');
  const start = () => refreshPreviewContacts(process.env, opts => new Client(opts)).then(data => {
    if (data) return data;
    throw Error('Preview database not configured');
  }).catch(() => {
    // Refuse to revive public-API or bundled contact data after a failed authority check.
    console.warn('Canonical preview: authoritative contact snapshot unavailable; no contacts rendered');
    return {version:3, profiles:{}};
  });
  start().then(async data => {
    await fs.writeFile(output+'.tmp',JSON.stringify(data)+'\n',{mode:0o600});
    await fs.rename(output+'.tmp',output);
    console.log('Canonical preview contact snapshots ready: '+Object.keys(data.profiles).length);
  }).catch(e => {
    console.error('Canonical preview snapshot packaging failed: '+e.name);
    process.exitCode = 1;
  });
}
