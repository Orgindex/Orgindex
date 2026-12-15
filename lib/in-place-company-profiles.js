'use strict';
const fs = require('node:fs');
const path = require('node:path');
const ready = require('./ready-profile-snapshot');
const {render} = require('./canonical-company.cjs');
const profiles = require('./in-place-company-profiles.json');
let template;
const cache = new Map();
function page(id) {
  if (!Object.hasOwn(profiles, id)) return null;
  try {
    ready.validate(profiles[id], id);
    template ||= fs.readFileSync(path.join(__dirname, '../foretag.html'), 'utf8');
    if (!cache.has(id)) cache.set(id, render(template, '/bolag/foretag/' + id, profiles[id]).html);
    return cache.get(id);
  } catch {
    return null;
  }
}
module.exports = {page};
