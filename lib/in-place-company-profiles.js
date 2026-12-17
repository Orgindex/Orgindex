'use strict';
const fs = require('node:fs');
const path = require('node:path');
const ready = require('./ready-profile-snapshot');
const {render} = require('./canonical-company.cjs');
const profiles = require('./in-place-company-profiles.json');
const {peers} = require('./published-profile-pilot-links.cjs');
let template;
const cache = new Map();
const MAX_CACHED_PAGES = 64;
function page(id) {
  if (!Object.hasOwn(profiles, id)) return null;
  try {
    ready.validate(profiles[id], id);
    template ||= fs.readFileSync(path.join(__dirname, '../foretag.html'), 'utf8');
    if (!cache.has(id)) {
      const html = render(template, '/bolag/foretag/' + id, profiles[id], peers(id, profiles[id])).html;
      if (cache.size >= MAX_CACHED_PAGES) cache.delete(cache.keys().next().value);
      cache.set(id, html);
    }
    return cache.get(id);
  } catch {
    return null;
  }
}
module.exports = {page};

