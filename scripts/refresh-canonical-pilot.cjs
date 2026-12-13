'use strict';

const fs = require('node:fs/promises');
const {join} = require('node:path');
const {project} = require('../lib/canonical-company.cjs');
const output = join(__dirname, '../lib/orgindex-canonical-pilot/generated-preview.json');
const ids = Object.freeze(['5568257850','5593776528']);
const maxBytes = 64 * 1024;
const ttl = 6 * 60 * 60 * 1000;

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
  return project(JSON.parse(Buffer.concat(chunks).toString('utf8')), id);
}

async function refresh(fetcher = fetch, now = Date.now()) {
  const entries = await Promise.all(ids.map(async id => {
    try {
      return [id, {contactInfo:(await readProfile(id,fetcher)).contactInfo}];
    } catch (e) {
      // No previous contacts are reused; a failed refresh has no contact fields.
      console.warn('Canonical preview: contact refresh unavailable for ' + id + ' (' + e.name + ')');
      return null;
    }
  }));
  return {
    version:1,
    observedAt:new Date(now).toISOString(),
    contactExpiresAt:new Date(now+ttl).toISOString(),
    profiles:Object.fromEntries(entries.filter(Boolean)),
  };
}

if (require.main === module && process.env.VERCEL_ENV === 'preview') {
  refresh().then(async data => {
    await fs.writeFile(output+'.tmp',JSON.stringify(data)+'\n',{mode:0o600});
    await fs.rename(output+'.tmp',output);
    console.log('Canonical preview contact snapshots ready: '+Object.keys(data.profiles).length);
  }).catch(e => {
    console.error('Canonical preview snapshot packaging failed: '+e.name);
    process.exitCode = 1;
  });
}
module.exports = {readProfile, refresh};
